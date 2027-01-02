// Issue #26: full contract builder surface as IR plan nodes.
//
// Each builder validates its inputs, constructs the specified IR node, computes
// the resulting schema, and stays pure and immutable. Unlowered nodes throw
// E-CAPABILITY when sql() is called. These tests verify plan construction,
// canonical round-tripping through loadPlan (L11), schema agreement between
// builders and loader, and L1/L2/L10 invariants. Shared browser-runnable
// fixtures live in test/builders.ts (invoked via tools/browsers.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as chdf from "../src/index.ts";
import { ChdfError, ago, count, law, lit, loadPlan, now, param, sql, t, tableRef, when, type AnyFrame } from "../src/index.ts";
import * as sealedEntry from "../src/sealed.ts";
import * as sealEntry from "../src/seal.ts";
import { syncMockConnection } from "../src/connect.ts";
import { createDirectTransport } from "../src/transport.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl } from "../src/result.ts";
import { parseDtype } from "../src/dtype.ts";
import { BINARY, BUILTINS, KERNELS, NOW, UNARY, closed } from "../src/expr.ts";
import { TABLES } from "../src/load.ts";
import { compile } from "../src/bind.ts";
import { sourceKey, type Col } from "../src/sql.ts";
import { coverage, isBuilt } from "../dogfood/coverage.ts";
import { model, other, probe, snapshot, uses } from "../dogfood/uses.ts";
import { surface, takes as takesOf } from "../tools/surface.ts";
import { checkL1, checkL2, checkL10, controls, frames, more, odd, withoutEffects } from "./builders.ts";
import { snapshotOf, table as snapshotTable } from "./snapshots.ts";

const canonicalize = chdf.canonicalize as unknown as (plan: unknown) => string;
const planHash = chdf.planHash as unknown as (plan: unknown) => string;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rt = { readonly text: string; readonly nullable: boolean; readonly kind: string; readonly hint?: readonly string[] };
/** Helpers exposing internal builder metadata not present on public contract types. */
const cols = (frame: AnyFrame): readonly Col[] => (frame as unknown as { cols: readonly Col[] }).cols;
const typeOf = (rt: Rt): string => (rt.nullable ? `Nullable(${rt.text})` : rt.text);
const schema = (frame: AnyFrame): string[] => cols(frame).map((col) => `${col.name}: ${typeOf(col.rt)}`);
const inside = (expr: unknown): { rt: Rt; grain: string; node: { kind: string } } => expr as never;
const typed = (expr: unknown): string => `${inside(expr).grain} ${typeOf(inside(expr).rt)}`;
const bytes = (frame: AnyFrame): string => canonicalize(frame.toIR());

/** Returns the ChdfError code thrown by attempt(), or "no error" if it succeeds. */
function code(attempt: () => unknown): string {
  try {
    attempt();
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "no error";
}
/** Returns compiled SQL text or the ChdfError prefix before " is specified". */
function compiled(attempt: () => { sql: string }): string {
  try {
    return attempt().sql;
  } catch (error) {
    if (error instanceof ChdfError) return error.message.split(" is specified")[0]!;
    throw error;
  }
}
const sqlOf = (frame: AnyFrame): string => compiled(() => (frame as unknown as { sql(): { sql: string } }).sql());

// ---- laws ----------------------------------------------------------------------------

test("L1 [fixture]: built frames and expressions are non-thenable and make no network requests", async () => {
  assert.ok(Object.keys(frames).length > 100, "covers every built member and option combination");
  assert.deepEqual(await checkL1(), []);
});

test("L2 [fixture]: builder namespaces and join row proxies are frozen null-prototype objects with own data properties", () => {
  assert.deepEqual(checkL2(), []);
});

test("L2 [fixture]: column order follows cols rather than Object.keys(c) across every verb", () => {
  // JS puts array-index keys ("2024") first in Object.keys(c), while cols preserves declaration order.
  const wide = odd();
  assert.equal(Object.keys(wide.c)[0], "2024");
  assert.equal(cols(wide)[0]!.name, "then");
  assert.deepEqual(cols(wide.nanToNull()).map((col) => col.name), cols(wide).map((col) => col.name));
});

test("L10 [fixture]: builder surface succeeds when fetch, clocks, randomness, timers, and storage throw", () => {
  const found = checkL10();
  assert.deepEqual(found.wrong, []);
  assert.deepEqual(found.unguarded, [], "all forbidden globals were successfully trapped");
  assert.deepEqual(found.caught, Object.keys(controls), "every control trap triggered as expected");
  assert.deepEqual(found.caught, ["fetch", "Date.now", "new Date()", "Math.random", "setTimeout", "setInterval", "localStorage", "sessionStorage", "indexedDB"]);
});

test("L10 [fixture]: builder surface succeeds in a process with ambient IO, clock, and timer globals removed", () => {
  const run = (...args: string[]): { status: number | null; out: { gone: boolean; frames: number; caught: string[]; wrong: string[] } } => {
    const child = spawnSync(process.execPath, ["test/removed.ts", ...args], { encoding: "utf8" });
    assert.match(child.stdout, /^\{.*\}\n$/, child.stderr);
    return { status: child.status, out: JSON.parse(child.stdout) as never };
  };
  const clean = run();
  assert.equal(clean.out.gone, true, "fetch, timers, storage, Date.now, and Math.random must be undefined");
  assert.deepEqual(clean.out.wrong, []);
  assert.equal(clean.status, 0);
  assert.equal(clean.out.frames, Object.keys(frames).length);
  assert.deepEqual(clean.out.caught, Object.keys(controls));
  // Positive control: adding a timer call causes the subprocess check to fail.
  const control = run("--control");
  assert.equal(control.status, 1);
  assert.deepEqual(control.out.wrong, ["the control: ReferenceError: setTimeout is not defined"]);
});

test("L10 [fixture]: #452 synchronous transport, connection, sealed, and stream() creation paths do not touch crypto.getRandomValues, clocks, RNG, or network", () => {
  const { touched, unguarded } = withoutEffects(() => {
    const tbl = tableRef("shop", "orders", { id: t.UInt32, tenant: t.String });
    const q = tbl.filter((r) => r.tenant.eq(param("tenant"))).select("id");
    const sealed = sealEntry.seal({ q }, { target: "endpoints" });
    const verified = sealedEntry.verifyManifest(sealed.manifest);
    sealedEntry.bindSealedParams(verified.queries[0]!, { tenant: "acme" });
    sealedEntry.createEndpointTransport({ manifest: verified, url: "https://sealed.example.invalid" });
    const client = sealedEntry.createSealedClient(verified, { url: "https://sealed.example.invalid" });
    client.call("q", { tenant: "acme" });
    sealedEntry.createSealedHandler(sealed.serverArtifact, { url: "https://ch.internal.invalid" });
    createDirectTransport({ url: "http://127.0.0.1:8123" });

    const conn = syncMockConnection(snapshot);
    const attached = conn.attach(probe.select("n"));
    attached.sql();
    conn.inline([{ a: 1 }], { a: t.UInt32 }).sql();
    conn.view("probe.v", { k: 1 }).sql();
    conn.query(sql`SELECT 1`).sql();
    // Creating a stream iterator is synchronous; query_id randomness happens only when iterating (Promise).
    attached.stream();
  });
  assert.deepEqual(unguarded, []);
  assert.deepEqual(touched, []);
});


// ---- builder and loader agreement ----------------------------------------------------

const everyNode = (value: unknown, visit: (node: Record<string, Json>, key: string) => void, key = ""): void => {
  if (Array.isArray(value)) value.forEach((item) => everyNode(item, visit, key));
  else if (value !== null && typeof value === "object") {
    visit(value as Record<string, Json>, key);
    for (const [name, inner] of Object.entries(value)) everyNode(inner, visit, name);
  }
};

const sources = new Map<string, readonly Col[]>(([
  ["probe.probe", cols(probe)],
  ["probe.other", cols(other)],
  ["probe.third", cols(uses["tableRef"]!())],
  ["probe.listed", cols(model.db.probe.listed)],
  ["probe.dynamic", cols(tableRef("probe", "dynamic"))],
  ["x.y", cols(tableRef("x", "y", { then: t.String, constructor: t.String, ["__proto__"]: t.String, c: t.String, filter: t.Float64, join: t.String, "http.route": t.String, "2024": t.UInt8, is: t.String }))],
  ["_temporary_and_external_tables.ext_4daefb934737", cols(tableRef("_temporary_and_external_tables", "ext_4daefb934737", { n: t.Int32, tag: t.String }))],
] as const).map(([name, columns]) => [sourceKey(...(name.split(".") as [string, string])), columns]));

test("L11 [fixture]: every built plan round-trips through loadPlan frozen with identical bytes, planHash, and SQL compilation", () => {
  for (const [name, make] of Object.entries(frames)) {
    const frame = make();
    const plan = frame.toIR();
    const text = canonicalize(plan);
    // Safe mode allows allowlisted ClickHouse functions and rejects raw SQL fragments (L11).
    const named: string[] = [];
    let raw = false;
    everyNode(plan, (node) => ((node["kind"] === "call" || node["kind"] === "aggCall") && node["fn"] !== "tuple" && named.push(node["fn"] as string), (raw ||= node["kind"] === "raw" || node["kind"] === "rawQuery")));
    for (const mode of ["safe", "trusted"] as const) {
      if (mode === "safe" && raw) {
        assert.throws(() => loadPlan(text, { mode, allowFunctions: named }), /^ChdfError: E-IR: Invalid plan: raw SQL fragments are forbidden in safe mode/, name);
        continue;
      }
      if (mode === "safe" && named.length) assert.throws(() => loadPlan(text, { mode, allowFunctions: named.slice(1) }), /is not in allowFunctions/, name);
      const back = loadPlan(text, { mode, allowFunctions: named });
      assert.equal(canonicalize(back), text, name);
      assert.equal(planHash(back), planHash(plan), name);
      everyNode(back, (node) => assert.ok(Object.isFrozen(node), name));
      assert.equal(compiled(() => compile(back.root as never, sources, new Map())), sqlOf(frame), name);
    }
    everyNode(plan, (node) => assert.ok(Object.isFrozen(node), `${name}: built plan is deeply frozen`));
    assert.equal(bytes(make()), text, `${name}: rebuilding yields identical canonical bytes (L15)`);
  }
});

/** Collects every node kind, field, operator, kernel, builtin signature, and sub-shape emitted by test plans. */
function census(): { fields: Map<string, Set<string>>; ops: Set<string>; kernels: Map<string, Set<string>>; builtins: Map<string, Set<string>>; shapes: Map<string, Set<string>> } {
  const fields = new Map<string, Set<string>>();
  const ops = new Set<string>();
  const kernels = new Map<string, Set<string>>();
  const builtins = new Map<string, Set<string>>();
  const shapes = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, key: string, names: readonly string[]): void => void names.forEach((name) => into.set(key, (into.get(key) ?? new Set()).add(name)));
  for (const make of Object.values(frames)) {
    everyNode(JSON.parse(bytes(make())), (node, key) => {
      if (typeof node["kind"] === "string") add(fields, key === "law" ? `law:${node["kind"]}` : node["kind"], Object.keys(node));
      else if (["bucket", "fill", "roles", "knownAt", "labels", "validate"].includes(key)) add(shapes, key, Object.keys(node));
      if ((node["kind"] === "unary" || node["kind"] === "bin") && typeof node["op"] === "string") ops.add(node["op"]);
      if (typeof node["kernel"] === "string") add(kernels, node["kernel"], [`${(node["args"] as Json[]).length}`, ...Object.keys(node["options"] as object)]);
      if (node["kind"] === "builtin") {
        // Record post-receiver argument count, argument kinds/types, and option keys.
        const given = (node["args"] as { kind: string; type?: string }[]).slice(1);
        add(builtins, node["name"] as string, [`${given.length} after the receiver`, ...given.map((arg, i) => `${i + 1}: ${arg.kind === "lit" ? `lit ${arg.type}` : arg.kind}`), ...Object.keys(node["options"] as object)]);
      }
    });
  }
  return { fields, ops, kernels, builtins, shapes };
}

test("loadPlan schema tables match the exact node kinds, fields, operators, kernels, builtins, and option shapes emitted by builders", () => {
  const seen = census();
  const sorted = (names: Iterable<string>): string[] => [...names].sort();
  // Every loader node kind and field (required and optional) appears in the builder suite.
  // TABLES[3] holds law kinds (which include "in", distinct from EXPR "in"); namespace them as `law:<kind>`.
  const lawTable = Object.fromEntries(Object.entries(TABLES[3]!).map(([k, v]) => [`law:${k}`, v]));
  const rows = Object.assign({}, TABLES[0], TABLES[1], TABLES[2], lawTable, TABLES[4]) as Record<string, { f: object; o?: object }>;
  assert.equal(Object.keys(rows).length, TABLES.reduce((n, table) => n + Object.keys(table).length, 0), "no node kind appears in two non-law tables");
  for (const [kind, shape] of Object.entries(rows)) {
    assert.deepEqual(sorted(seen.fields.get(kind) ?? []), sorted([...Object.keys(shape.f), ...Object.keys(shape.o ?? {})]), `node kind ${kind}`);
  }
  // No unexpected node kinds appear; fixed/calendar durations and time/rows window frames are value sub-shapes.
  assert.deepEqual(sorted(seen.fields.keys()), sorted([...Object.keys(rows), "fixed", "calendar", "time", "rows"]));
  assert.deepEqual(sorted(seen.fields.get("fixed")!), ["kind", "ns"]);
  assert.deepEqual(sorted(seen.fields.get("calendar")!), ["kind", "months"]);
  assert.deepEqual(sorted(seen.fields.get("time")!), ["closed", "following", "kind", "length", "on"]);
  assert.deepEqual(sorted(seen.fields.get("rows")!), ["following", "kind", "n", "orderBy"]);
  // Operators and kernels match expr.ts tables in both directions.
  assert.deepEqual(sorted(seen.ops), sorted([...UNARY, ...BINARY]));
  for (const [kernel, row] of Object.entries(KERNELS)) {
    const [args, ...options] = row.split(" ");
    const seenSet = seen.kernels.get(kernel) ?? new Set<string>();
    const optNames = options.map((option) => option.replace("!", ""));
    if (args!.endsWith("+")) {
      const minArgs = Number(args!.slice(0, -1));
      const counts = [...seenSet].filter((entry) => /^\d+$/.test(entry)).map(Number);
      assert.ok(counts.some((n) => n === minArgs) && counts.some((n) => n > minArgs), `kernel ${kernel} exercises both single and tuple keys`);
      for (const n of counts) assert.ok(n >= minArgs, `kernel ${kernel} arg count ${n} < ${minArgs}`);
      assert.deepEqual(sorted([...seenSet].filter((entry) => !/^\d+$/.test(entry))), sorted(optNames), `kernel ${kernel} options`);
    } else {
      const expected = new Set([args!, ...optNames]);
      if (kernel === "count") expected.add("0");
      assert.deepEqual(sorted(seenSet), sorted(expected), `kernel ${kernel} args and options`);
    }
  }
  assert.deepEqual(sorted(seen.kernels.keys()), sorted(Object.keys(KERNELS)));
  // Built-ins match expr.ts BUILTINS definitions (decisions/0037, 0107).
  for (const [name, row] of Object.entries(BUILTINS) as [string, { args: readonly string[]; options: readonly string[] }][]) {
    const least = row.args.filter((token) => !token.endsWith("?")).length;
    const kinds = row.args.map((token, i) => {
      const plain = token.replace("?", "");
      return `${i + 1}: ${plain === "fn" ? "lambda" : plain === "expr" || plain === "expr..." ? "expr" : plain === "lit" ? "lit" : `lit ${plain}`}`;
    });
    // Collapse element-typed literals to "lit" and arbitrary/variadic expression slots to "expr".
    const variadic = row.args[row.args.length - 1]?.replace("?", "") === "expr...";
    const seenHere = new Set(
      [...(seen.builtins.get(name) ?? [])].map((entry) => {
        const after = /^(\d+) after the receiver$/.exec(entry);
        if (variadic && after && Number(after[1]) > row.args.length) return `${row.args.length} after the receiver`;
        return entry.replace(/^(\d+): .*$/, (whole, at: string) => {
          const idx = Number(at) - 1;
          const tok = (variadic && idx >= row.args.length ? "expr..." : row.args[idx])?.replace("?", "");
          if (tok === "expr" || tok === "expr...") return `${variadic && idx >= row.args.length ? row.args.length : at}: expr`;
          if (tok === "lit" && /^\d+: lit /.test(whole)) return `${at}: lit`;
          return whole;
        });
      }),
    );
    const expected = new Set([`${least} after the receiver`, `${row.args.length} after the receiver`, ...kinds, ...row.options.map((option) => option.replace("!", ""))]);
    assert.deepEqual(sorted(seenHere), sorted(expected), `builtin ${name} args and options`);
  }
  assert.deepEqual(sorted(seen.builtins.keys()), sorted(Object.keys(BUILTINS)));
  // Non-node option records match their contract interfaces.
  const contracts = surface().interfaces;
  assert.deepEqual(sorted(seen.shapes.get("roles")!), sorted(contracts["Roles"]!));
  assert.deepEqual(sorted(seen.shapes.get("bucket")!), sorted(contracts["Bucket"]!));
  assert.deepEqual(sorted(seen.shapes.get("labels")!), sorted(contracts["LabelSource"]!));
  assert.deepEqual(sorted(seen.shapes.get("fill")!), ["policy", "stalenessCap"]);
  assert.deepEqual(sorted(seen.shapes.get("knownAt")!), ["collapsed", "column"]);
  assert.deepEqual(sorted(seen.shapes.get("validate")!), ["statusAs", "valid"]);
});

test("view, inline, rawQuery, and connect plans are supported, and safe mode rejects rawQuery (L11)", () => {
  const read = new Set(Object.keys(Object.assign({}, TABLES[0], TABLES[1])));
  for (const kind of ["view", "inline", "rawQuery"]) {
    assert.equal(read.has(kind), true, kind);
  }
  assert.throws(() => loadPlan({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } }, { mode: "safe" }), /E-IR/);
  assert.doesNotThrow(() => loadPlan({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } }, { mode: "trusted" }));
  assert.equal(code(() => (model as unknown as { frame(plan: unknown): unknown }).frame({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } })), "E-IR");
  assert.equal((model.db.probe.listed.toIR().root as { kind: string }).kind, "scan");

  // Builders added by issue #114 (decisions/0037) construct valid nodes.
  assert.equal(code(() => probe.c.n.mod(2)), "no error");
  assert.equal(code(() => probe.c.n.sum().roll({ rows: 2 })), "no error");
  assert.equal(code(() => probe.c.n.pctChange()), "no error");
  assert.equal(code(() => probe.last("1h", { on: "ts" })), "no error");
  assert.equal(code(() => probe.cached("1m")), "no error");
});

test("issue #114: extra arguments and unknown options are rejected across all 30 built-in and rolling members", () => {
  const r = probe.c;
  const any = <T>(value: T): Record<string, (...args: unknown[]) => unknown> => value as never;
  const dynamic = (value: unknown): Record<string, (...args: unknown[]) => unknown> => value as never;
  const cases: Record<string, () => unknown> = {
    "mod: extra argument": () => any(r.n).mod!(2, 3),
    "pctChange: extra argument": () => any(r.x).pctChange!(1, {}, 2),
    "pctChange: unknown option": () => any(r.x).pctChange!(1, { window: "1h" }),
    "roll: extra argument": () => any(r.n.sum()).roll!({ rows: 2 }, {}),
    "roll: closed option with rows": () => any(r.n.sum()).roll!({ rows: 2, closed: "both" }),
    "roll: orderBy option with time window": () => any(r.n.sum()).roll!({ window: "1h", on: "ts", orderBy: "ts" }),
    "roll: on option with rows": () => any(r.n.sum()).roll!({ rows: 2, on: "ts" }),
    "roll: unknown option": () => any(r.n.sum()).roll!({ rows: 2, min_periods: 1 }),
    "roll: non-object options": () => any(r.n.sum()).roll!("1h"),
    "roll: non-time column for window": () => r.n.sum().roll({ window: "1h", on: r.s }),
    "roll: expression instead of column for window": () => r.n.sum().roll({ window: "1h", on: r.ts.plus("1s") }),
    "str.len: extra argument": () => dynamic(r.s.str).len!(1),
    "str.lower: extra argument": () => dynamic(r.s.str).lower!("tr"),
    "str.upper: extra argument": () => dynamic(r.s.str).upper!("tr"),
    "str.slice: extra argument": () => dynamic(r.s.str).slice!(1, 2, 3),
    "str.contains: extra argument": () => dynamic(r.s.str).contains!("a", { caseless: true }),
    "str.startsWith: extra argument": () => dynamic(r.s.str).startsWith!("a", 1),
    "str.endsWith: extra argument": () => dynamic(r.s.str).endsWith!("a", 1),
    "str.like: extra argument": () => dynamic(r.s.str).like!("a%", "\\"),
    "bytes.len: extra argument": () => dynamic(r.s.bytes).len!(1),
    "bytes.slice: extra argument": () => dynamic(r.s.bytes).slice!(1, 2, 3),
    "dt.floor: extra argument": () => dynamic(r.ts.dt).floor!("1h", {}, 1),
    "dt.floor: unknown option": () => dynamic(r.ts.dt).floor!("1h", { origin: "2026-01-01" }),
    "dt.year: unknown option": () => dynamic(r.ts.dt).year!({ zone: "UTC" }),
    "dt.month: extra argument": () => dynamic(r.ts.dt).month!({}, 1),
    "dt.day: non-object options": () => dynamic(r.ts.dt).day!("UTC"),
    "dt.hour: unknown option": () => dynamic(r.ts.dt).hour!({ tz: "UTC", dst: false }),
    "dt.minute: unexpected tz option": () => dynamic(r.ts.dt).minute!({ tz: "Asia/Kolkata" }),
    "dt.second: unexpected tz option": () => dynamic(r.ts.dt).second!({ tz: "Asia/Kolkata" }),
    "arr.len: extra argument": () => dynamic(r.a.arr).len!(1),
    "arr.at: extra argument": () => dynamic(r.a.arr).at!(1, 2),
    "arr.contains: extra argument": () => dynamic(r.a.arr).contains!(1, 2),
    "arr.map: extra argument": () => dynamic(r.a.arr).map!((x: typeof r.n) => x, 1),
    "arr.filter: extra argument": () => dynamic(r.a.arr).filter!((x: typeof r.n) => x.gt(1), 1),
    "keys: extra argument": () => any(r.m).keys!(1),
    "plus: extra argument": () => any(r.ts).plus!("1h", "UTC"),
    "minus: extra argument": () => any(r.d).minus!("1d", 1),
    "last: extra argument": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).last!("1h", { on: "ts" }, 1),
    "last: unknown option": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).last!("1h", { on: "ts", closed: "both" }),
    "cached: extra argument": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).cached!("1m", {}, 1),
    "cached: unknown option": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).cached!("1m", { ttl: "1h" }),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(cases).map(([what, attempt]) => [what, code(attempt)])), Object.fromEntries(Object.keys(cases).map((what) => [what, "E-TYPE"])));
  // Date columns are lowered via day-scaled RANGE (decision 0087).
  assert.equal(code(() => r.n.sum().roll({ window: "1d", on: r.d })), "no error");
  // Valid rolling window configurations continue to build cleanly.
  assert.equal(code(() => r.n.sum().roll({ window: "1h", on: r.ts, closed: "both", by: "s", minPeriods: 1, support: "perLeaf" })), "no error");
  assert.equal(code(() => r.n.sum().roll({ rows: 2, orderBy: "ts", by: "s", minPeriods: 1, support: "perLeaf" })), "no error");
});

test("issue #154: every built callable member rejects extra arguments and unknown options with E-TYPE while accepting undefined and empty option objects", () => {
  const r = probe.c;
  const lib = chdf as unknown as Record<string, unknown>;
  type Receiver = () => unknown;
  // Valid call table covering every built callable member discovered via coverage() and takesOf().
  // Newly built members must be added here or the test fails.
  const plan = probe.limit(1).toIR();
  const roledProbe = probe.withRoles({ measures: [["n", { kind: "additive" }]] });
  const semModel = chdf.createModel({ probe: { listed: roledProbe } }, { probe: { listed: { measures: { rows: count() } } } });
  const sealedLib = sealedEntry as unknown as Record<string, unknown>;
  const sealLib = sealEntry as unknown as Record<string, unknown>;
  const sealedQueryFrame = probe.filter((row) => row.s.eq(param("s"))).select("n", "s");
  const sealedSample = sealEntry.seal(
    { by_s: sealedQueryFrame },
    { target: "handlers", parameterOptions: { by_s: { s: probe.distinctValues("s").limit(5) } } },
  );
  const sealedEntrySample = sealedSample.manifest.queries.find((q) => q.alias === "by_s")!;
  const sealedClientSample = sealedEntry.createSealedClient(sealedSample.manifest, {
    url: "https://example.invalid",
    fetch: (async () => new Response(new Uint8Array([0]), { status: 200 })) as typeof globalThis.fetch,
  });
  const sampleReq = { from: "listed", by: ["s"], measures: ["rows"] };
  const calls: Record<string, readonly [Receiver, ...unknown[]]> = {
    count: [() => lib],
    windowFunnel: [() => lib, "1h", r.ts, r.b, r.n.gt(1)],
    window: [() => lib, { by: "s", orderBy: "n" }],
    "WindowSpec.rowNumber": [() => chdf.window({ by: "s", orderBy: "n" })],
    "WindowSpec.rank": [() => chdf.window({ by: "s", orderBy: "n" })],
    "WindowSpec.denseRank": [() => chdf.window({ by: "s", orderBy: "n" })],
    "WindowSpec.ntile": [() => chdf.window({ by: "s", orderBy: "n" }), 4],
    "WindowSpec.percentRank": [() => chdf.window({ by: "s", orderBy: "n" })],
    "WindowSpec.cumeDist": [() => chdf.window({ by: "s", orderBy: "n" })],
    "WindowSpec.nthValue": [() => chdf.window({ by: "s", orderBy: "n" }), r.s, 1],
    rowNumber: [() => lib, { orderBy: "n" }],
    rank: [() => lib, { orderBy: ["s"] }],
    denseRank: [() => lib, { orderBy: [{ by: "s", dir: "desc" }] }],
    ntile: [() => lib, 4, { orderBy: "n" }],
    percentRank: [() => lib, { orderBy: "n" }],
    cumeDist: [() => lib, { orderBy: "n" }],
    nthValue: [() => lib, r.s, 1, { orderBy: "n" }],
    coalesce: [() => lib, r.q, 0],
    greatest: [() => lib, r.n, 1],
    least: [() => lib, r.n, 1],
    asc: [() => lib, "n", { nulls: "first" }],
    desc: [() => lib, "n", { nulls: "last" }],
    lit: [() => lib, 1.5, t.Float64],
    param: [() => lib, "n", t.UInt32],
    ago: [() => lib, "1h"],
    agoDate: [() => lib, "7d", { tz: "UTC" }],
    now: [() => lib],
    all: [() => lib, r.b, r.n.gt(1)],
    any: [() => lib, r.b, r.n.gt(1)],
    concat: [() => lib, r.s, "-", r.n],
    concatWs: [() => lib, "-", r.s, r.n],
    when: [() => lib, [[r.n.gt(1), r.s]], "few"],
    subquery: [() => lib, probe.agg((row) => ({ m: row.n.max() }))],
    dictGet: [() => lib, "probe.labels", "label", model.db.probe.listed.c.n, { orNull: true }],
    catalog: [() => lib, snapshot],
    tableRef: [() => lib, "probe", "third", { n: t.UInt8 }],
    loadPlan: [() => lib, canonicalize(plan), { mode: "safe" }],
    sql: [() => lib, ((strings: TemplateStringsArray, ..._: unknown[]) => strings)`${1} + ${2}`, 1, 2],
    expr: [() => lib, ((strings: TemplateStringsArray, ..._: unknown[]) => strings)`${1} + ${2}`, 1, 2],
    where: [() => lib, ((strings: TemplateStringsArray, ..._: unknown[]) => strings)`${1} = ${2}`, 1, 2],
    canonicalize: [() => lib, plan],
    toSource: [() => lib, plan],
    parseSource: [() => lib, chdf.toSource(plan), { mode: "safe" }],
    planHash: [() => lib, plan],
    rolesOf: [() => lib, model.db.probe.listed.limit(1).toIR(), snapshot],
    migrateManifest: [() => sealedLib, sealedSample.manifest],
    verifyManifest: [() => sealedLib, sealedSample.manifest],
    canonicalManifestPayload: [() => sealedLib, sealedSample.manifest],
    signManifest: [() => sealedLib, sealedSample.manifest, { key: "test-secret" }],
    verifyManifestSignature: [() => sealedLib, sealedSample.manifest, sealedEntry.signManifest(sealedSample.manifest, { key: "test-secret" }), { key: "test-secret" }],
    signManifestAsync: [() => sealedLib, sealedSample.manifest, { key: "test-secret" }],
    verifyManifestSignatureAsync: [() => sealedLib, sealedSample.manifest, sealedEntry.signManifest(sealedSample.manifest, { key: "test-secret" }), { key: "test-secret" }],
    bindSealedParams: [() => sealedLib, sealedEntrySample, { s: "a" }],
    createEndpointTransport: [() => sealedLib, { manifest: sealedSample.manifest, url: "https://example.invalid" }],
    createSealedClient: [() => sealedLib, sealedSample.manifest, { url: "https://example.invalid" }],
    createSealedHandler: [() => sealedLib, [], { url: "https://example.invalid" }],
    seal: [() => sealLib, { by_s: sealedQueryFrame }, { target: "handlers" }],
    pruneHashes: [() => sealLib, [sealedSample.manifest], []],
    synthesizeMv: [() => sealLib, probe.groupBy("s").agg((r) => ({ total: r.n.sum() }))],
    synthesizeBackfill: [() => sealLib, probe, { database: "probe", table: "listed_copy" }, { partitionColumn: "s", partitions: ["a"] }],
    sealedTypesOf: [() => sealLib, sealedSample.manifest, "SealedQueries", "@chdf/chdf", { docs: true }],
    "SealedClient.call": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.run": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.one": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.maybeOne": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.scalar": [() => sealedClientSample, "by_s", { s: "a" }, { column: "n" }],
    "SealedClient.stream": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.options": [() => sealedClientSample, "by_s", "s"],
    "SealedClient.paramSchema": [() => sealedClientSample, "by_s"],
    createModel: [() => lib, model],
    summarize: [() => lib, probe, { by: "s", measures: { rows: count() } }],
    rollup: [() => lib, roledProbe, { by: "s" }],
    validateRequest: [() => lib, semModel, sampleReq],
    safeValidateRequest: [() => lib, semModel, sampleReq],
    fromRequest: [() => lib, semModel, sampleReq],
    fromStandardSchema: [() => lib, {
      "~standard": {
        version: 1,
        vendor: "probe",
        validate: (v: unknown) => ({ value: v }),
        jsonSchema: {
          input: () => ({ type: "object", properties: { id: { type: "integer" } }, required: ["id"] }),
          output: () => ({ type: "object", properties: { id: { type: "integer" } }, required: ["id"] }),
        },
      },
    }],
    semanticOverlay: [() => lib, { probe: { listed: roledProbe } }, { probe: { listed: { measures: { rows: count() } } } }],
    "SemanticModel.summarize": [() => semModel, "listed", { by: "s", measures: ["rows"] }],
    "SemanticModel.rollup": [() => semModel, "listed", { by: "s" }],
    "SemanticModel.request": [() => semModel, sampleReq],
    "SemanticModel.validateRequest": [() => semModel, sampleReq],
    "SemanticModel.safeValidateRequest": [() => semModel, sampleReq],
    "SemanticModel.toJsonSchema": [() => semModel],
    "SemanticModel.requestSchema": [() => semModel],
    "SemanticModel.describe": [() => semModel],
    "SemanticModel.toOverlay": [() => semModel],
    "SemanticTable.select": [() => semModel.db.probe.listed, "s", "n"],
    "SemanticTable.summarize": [() => semModel.db.probe.listed, { by: "s", measures: ["rows"] }],
    "SemanticTable.rollup": [() => semModel.db.probe.listed, { by: "s" }],
    "TypeSpecs.Decimal": [() => t, 18, 4],
    "TypeSpecs.FixedString": [() => t, 8],
    "TypeSpecs.DateTime": [() => t, "UTC"],
    "TypeSpecs.DateTime64": [() => t, 3, "UTC"],
    "TypeSpecs.Enum": [() => t, "a", "b", "c"],
    "TypeSpecs.Enum8": [() => t, "a", "b"],
    "TypeSpecs.Enum16": [() => t, "a", "b"],
    "TypeSpecs.Hint": [() => t, "a", "b"],
    "TypeSpecs.Brand": [() => t, "fund_id"],
    "TypeSpecs.Nullable": [() => t, t.UInt8],
    "TypeSpecs.LowCardinality": [() => t, t.String],
    "TypeSpecs.Array": [() => t, t.UInt8],
    "TypeSpecs.Map": [() => t, t.String, t.UInt8],
    "TypeSpecs.Tuple": [() => t, t.UInt32, t.String],
    "TypeSpecs.opaque": [() => t, "Point"],
    "CoreOps.eq": [() => r.n, 1],
    "CoreOps.eqNullSafe": [() => r.q, null],
    "CoreOps.ne": [() => r.s, "x"],
    "CoreOps.isIn": [() => r.e, ["up"]],
    "CoreOps.notIn": [() => r.e, ["up"]],
    "CoreOps.isNull": [() => r.q],
    "CoreOps.notNull": [() => r.q],
    "CoreOps.fillNull": [() => r.q, 0],
    "CoreOps.nullIf": [() => r.n, 0],
    "CoreOps.mapValues": [() => r.s, { a: "alpha" }, "other"],
    "CoreOps.coalesce": [() => r.q, 0, 1],
    "CoreOps.cast": [() => r.n, t.Float64],
    "CoreOps.tryCast": [() => r.s, t.Float64],
    "CoreOps.as": [() => r.s, t.UUID],
    "OrderOps.lt": [() => r.n, 1],
    "OrderOps.le": [() => r.n, 1],
    "OrderOps.gt": [() => r.n, 1],
    "OrderOps.ge": [() => r.n, 1],
    "OrderOps.between": [() => r.n, 1, 9, { minExclusive: true }],
    "OrderOps.clamp": [() => r.x, 0, 100],
    "OrderOps.greatest": [() => r.n, 1, 2],
    "OrderOps.least": [() => r.n, 1, 2],
    "SortOps.asc": [() => r.n, { nulls: "first" }],
    "SortOps.desc": [() => r.n, { nulls: "last" }],
    "NumericOps.add": [() => r.n, 1],
    "NumericOps.sub": [() => r.n, 1],
    "NumericOps.rsub": [() => r.n, 1],
    "NumericOps.mul": [() => r.n, r.n],
    "NumericOps.div": [() => r.n, 2],
    "NumericOps.rdiv": [() => r.n, 2],
    "NumericOps.divOrNull": [() => r.n, 2],
    "NumericOps.divOrZero": [() => r.n, 2],
    "NumericOps.floordiv": [() => r.n, 2],
    "NumericOps.mod": [() => r.n, 3],
    "NumericOps.pow": [() => r.n, 2],
    "NumericOps.neg": [() => r.n],
    "NumericOps.abs": [() => r.x],
    "NumericOps.widen": [() => r.n],
    "NumericOps.round": [() => r.x, 2],
    "NumericOps.floor": [() => r.x],
    "NumericOps.ceil": [() => r.x],
    "NumericOps.sign": [() => r.x],
    "NumericOps.ln": [() => r.x],
    "NumericOps.log2": [() => r.x],
    "NumericOps.log10": [() => r.x],
    "NumericOps.exp": [() => r.x],
    "NumericOps.sqrt": [() => r.x],
    "NumericOps.erf": [() => r.x],
    "NumericOps.erfc": [() => r.x],
    "FloatOps.isNaN": [() => r.x],
    "FloatOps.nanToNull": [() => r.x],
    "FloatOps.isFinite": [() => r.x],
    "FloatOps.isInfinite": [() => r.x],
    "FloatOps.finiteOrNull": [() => r.x],
    "BoolOps.and": [() => r.b, r.n.gt(1)],
    "BoolOps.or": [() => r.b, r.n.gt(1)],
    "BoolOps.not": [() => r.b],
    "CommonKernels.count": [() => r.q],
    "CommonKernels.nunique": [() => r.s, { approx: true }],
    "CommonKernels.first": [() => r.s, { orderBy: "ts" }],
    "CommonKernels.last": [() => r.s, { orderBy: ["ts", { by: "n", dir: "desc", nulls: "first" }] }],
    "CommonKernels.argMax": [() => r.s, r.n.desc(), r.ts.asc()],
    "CommonKernels.argMin": [() => r.s, r.b.asc(), r.n.desc()],
    "CommonKernels.groupArray": [() => r.s],
    "CommonKernels.groupUniqArray": [() => r.s],
    "CommonKernels.topK": [() => r.s, 3, { loadFactor: 4 }],
    "CommonKernels.any": [() => r.s],
    "CommonKernels.anyLast": [() => r.s],
    "StringKernels.stringAgg": [() => r.s, ","],
    "CommonKernels.shift": [() => r.n, 1, chdf.window({ by: "s", orderBy: "ts" }), { default: 0 }],
    "CommonKernels.lag": [() => r.n, 1, chdf.window({ by: "s", orderBy: "ts" }), { default: 0 }],
    "CommonKernels.lead": [() => r.n, 1, chdf.window({ by: "s", orderBy: "ts" }), { default: 0 }],
    "OrderKernels.min": [() => r.ts],
    "OrderKernels.max": [() => r.s],
    "NumericKernels.sum": [() => r.n, { minCount: 2 }],
    "NumericKernels.sumOrNull": [() => r.n],
    "NumericKernels.mean": [() => r.n],
    "NumericKernels.median": [() => r.x, { approx: true }],
    "NumericKernels.quantile": [() => r.x, 0.95, { approx: true }],
    "NumericKernels.quantiles": [() => r.x, [0.5, 0.9], { approx: true }],
    "NumericKernels.std": [() => r.x, { ddof: 0 }],
    "NumericKernels.var": [() => r.x, { ddof: 1 }],
    "NumericKernels.cov": [() => r.x, r.n, { ddof: 0 }],
    "NumericKernels.corr": [() => r.x, r.n],
    "NumericKernels.wavg": [() => r.x, r.n],
    "NumericKernels.ewm": [() => r.x, { halflife: "1h", orderBy: "ts" }],
    "NumericKernels.diff": [() => r.n, 1, { orderBy: "ts" }],
    "NumericKernels.pctChange": [() => r.x, 1, { by: "s", orderBy: "ts" }],
    "BoolKernels.sum": [() => r.b],
    "BoolKernels.mean": [() => r.b],
    "AggOps.where": [() => r.n.sum(), r.b],
    "AggOps.distinct": [() => r.s.count()],
    "AggOps.roll": [() => r.n.sum(), { window: "1h", on: "ts", by: "s" }],
    "AggOps.cum": [() => r.n.sum(), { by: "s", orderBy: "ts", support: "perLeaf" }],
    "AggOps.over": [() => r.x.mean(), { by: ["s", r.e], support: "perLeaf" }],
    "StringAccessors.unbrand": [() => r.s],
    "StringAccessors.matches": [() => r.s, "^a"],
    "StringAccessors.str.len": [() => r.s],
    "StringAccessors.str.lower": [() => r.s],
    "StringAccessors.str.upper": [() => r.s],
    "StringAccessors.str.slice": [() => r.s, 2, 3],
    "StringAccessors.str.contains": [() => r.s, "ab"],
    "StringAccessors.str.icontains": [() => r.s, "ab"],
    "StringAccessors.str.startsWith": [() => r.s, "a"],
    "StringAccessors.str.endsWith": [() => r.s, "z"],
    "StringAccessors.str.like": [() => r.s, "a_%"],
    "StringAccessors.str.ilike": [() => r.s, "a_%"],
    "StringAccessors.str.concat": [() => r.s, "-", "ok"],
    "StringAccessors.str.replace": [() => r.s, "a", "b"],
    "StringAccessors.str.replaceOne": [() => r.s, "a", "b"],
    "StringAccessors.str.trim": [() => r.s],
    "StringAccessors.str.trimLeft": [() => r.s],
    "StringAccessors.str.trimRight": [() => r.s],
    "StringAccessors.str.split": [() => r.s, ","],
    "StringAccessors.str.match": [() => r.s, "^a"],
    "StringAccessors.str.extract": [() => r.s, "(\\w+)"],
    "StringAccessors.str.extractAll": [() => r.s, "(\\w+)"],
    "StringAccessors.str.replaceRegex": [() => r.s, "[^a-z]", ""],
    "StringAccessors.str.padLeft": [() => r.s, 4, "0"],
    "StringAccessors.str.padRight": [() => r.s, 4, " "],
    "StringAccessors.str.position": [() => r.s, "a"],
    "StringAccessors.bytes.len": [() => r.s],
    "StringAccessors.bytes.slice": [() => r.s, 1, 2],
    "StringAccessors.dt.parse": [() => r.s, { format: "%Y-%m-%d", tz: "UTC" }],
    "TimeAccessors.inRange": [() => r.ts, "2026-01-01T00:00:00Z", ago("1h")],
    "TimeAccessors.plus": [() => r.ts, "5ms"],
    "TimeAccessors.minus": [() => r.ts, "1mo"],
    "TimeAccessors.lastDayOfMonth": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.isEndOfMonth": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.addMonths": [() => r.ts, -1, { tz: "UTC" }],
    "TimeAccessors.addDays": [() => r.ts, 7, { tz: "UTC" }],
    "TimeAccessors.addYears": [() => r.ts, 1, { tz: "UTC" }],
    "TimeAccessors.addWeeks": [() => r.ts, 2, { tz: "UTC" }],
    "TimeAccessors.startOfWeek": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.startOfMonth": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.startOfQuarter": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.startOfYear": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.endOfMonth": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.endOfWeek": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.endOfQuarter": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.endOfYear": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.floor": [() => r.ts, "1d", { tz: "Europe/Paris" }],
    "TimeAccessors.dt.diff": [() => r.ts, now(), "mo", { tz: "UTC" }],
    "TimeAccessors.dt.year": [() => r.ts, { tz: "Europe/Paris" }],
    "TimeAccessors.dt.month": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.day": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.dayOfWeek": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.week": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.quarter": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.hour": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.minute": [() => r.ts],
    "TimeAccessors.dt.second": [() => r.ts],
    "TimeAccessors.dt.format": [() => r.ts, "%Y-%m-%d", { tz: "UTC" }],
    "TimeAccessors.dt.toUnixTimestamp": [() => r.ts, "ms"],
    "TimeAccessors.dt.endOfMonth": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.endOfWeek": [() => r.ts, { tz: "UTC" }],
    "DateAccessors.plus": [() => r.d, "3d"],
    "DateAccessors.minus": [() => r.d, "1mo"],
    "DateAccessors.lastDayOfMonth": [() => r.d],
    "DateAccessors.isEndOfMonth": [() => r.d],
    "DateAccessors.addMonths": [() => r.d, -1],
    "DateAccessors.addDays": [() => r.d, -35],
    "DateAccessors.addYears": [() => r.d, 1],
    "DateAccessors.addWeeks": [() => r.d, 2],
    "DateAccessors.startOfWeek": [() => r.d],
    "DateAccessors.startOfMonth": [() => r.d],
    "DateAccessors.startOfQuarter": [() => r.d],
    "DateAccessors.startOfYear": [() => r.d],
    "DateAccessors.endOfMonth": [() => r.d],
    "DateAccessors.endOfWeek": [() => r.d],
    "DateAccessors.endOfQuarter": [() => r.d],
    "DateAccessors.endOfYear": [() => r.d],
    "DateAccessors.dt.year": [() => r.d],
    "DateAccessors.dt.month": [() => r.d],
    "DateAccessors.dt.day": [() => r.d],
    "DateAccessors.dt.dayOfWeek": [() => r.d],
    "DateAccessors.dt.week": [() => r.d],
    "DateAccessors.dt.quarter": [() => r.d],
    "DateAccessors.dt.format": [() => r.d, "%Y-%m-%d"],
    "DateAccessors.dt.toUnixTimestamp": [() => r.d, "s"],
    "DateAccessors.dt.endOfMonth": [() => r.d],
    "DateAccessors.dt.endOfWeek": [() => r.d],
    "DateAccessors.dt.floor": [() => r.d, "1w", { tz: "Europe/Paris" }],
    "DateAccessors.dt.floorDate": [() => r.d, "1w"],
    "DateAccessors.dt.diff": [() => r.d, "2026-01-01", "d"],
    "MapAccessors.at": [() => r.m, "key"],
    "MapAccessors.keys": [() => r.m],
    "MapAccessors.map.at": [() => r.m, "key"],
    "MapAccessors.map.keys": [() => r.m],
    "MapAccessors.map.values": [() => r.m],
    "MapAccessors.map.contains": [() => r.m, "key"],
    "MapAccessors.map.len": [() => r.m],
    "ArrayAccessors.arr.len": [() => r.a],
    "ArrayAccessors.arr.at": [() => r.a, -1],
    "ArrayAccessors.arr.contains": [() => r.a, 3],
    "ArrayAccessors.arr.map": [() => r.a, (item: typeof r.n) => item.mul(2)],
    "ArrayAccessors.arr.filter": [() => r.a, (item: typeof r.n) => item.gt(1)],
    "ArrayAccessors.arr.exists": [() => r.a, (item: typeof r.n) => item.gt(1)],
    "ArrayAccessors.arr.all": [() => r.a, (item: typeof r.n) => item.ge(0)],
    "ArrayAccessors.arr.distinct": [() => r.a],
    "ArrayAccessors.arr.sort": [() => r.a, { dir: "desc" }],
    "ArrayAccessors.arr.flatten": [() => r.aa],
    "ArrayAccessors.arr.sum": [() => r.a],
    "ArrayAccessors.arr.join": [() => r.as, ","],
    "ArrayAccessors.arr.reverse": [() => r.a],
    "ArrayAccessors.arr.slice": [() => r.a, 1, 2],
    "ArrayAccessors.arr.indexOf": [() => r.a, 1],
    "ArrayAccessors.arr.min": [() => r.a],
    "ArrayAccessors.arr.max": [() => r.a],
    "JsonAccessors.jsonPath": [() => r.j, "user.age", t.Int64],
    "JsonAccessors.jsonHas": [() => r.j, "user.age"],
    "JsonAccessors.jsonKeys": [() => r.j, "user"],
    "TupleAccessors.tupleAt": [() => r.tup, 2],
    "TupleAccessors.tupleField": [() => r.tup, "label"],
    "law.unique": [() => law, "n", "s"],
    "law.notNull": [() => law, "n", "s"],
    "law.between": [() => law, "n", 0, 10, { minExclusive: true, maxExclusive: true }],
    "law.in": [() => law, "s", ["a", "b"]],
    "law.matches": [() => law, "s", "^a"],
    "law.causal": [() => law, { granularity: "sequence" }],
    "ParamBuilder.optional": [() => param, "n", t.UInt32],
    "Grouped.agg": [() => probe.groupBy("s"), () => ({ rows: count() }), { totals: true }],
    "Grouped.count": [() => probe.groupBy("s"), "rows"],
    "Grouped.withTotals": [() => probe.groupBy("s")],
    "Grouped.withRollup": [() => probe.groupBy("s")],
    "Grouped.withCube": [() => probe.groupBy("s")],
    "Resampled.agg": [() => probe.resample("5m", { on: "ts" }), () => ({ rows: count() })],
    "Frame.col": [() => probe, "n"],
    "Frame.filter": [() => probe, r.b, (row: typeof r) => row.n.gt(1), [r.x.gt(0)]],
    "Frame.qualify": [() => probe, (row: typeof r) => row.n.gt(1), r.b],
    "Frame.select": [() => probe, "n", "s", "x"],
    "Frame.selectMatching": [() => probe, /^s/],
    "Frame.drop": [() => probe, "a", "m"],
    "Frame.dropMatching": [() => probe, /^a/],
    "Frame.rename": [() => probe, { n: "count" }],
    "Frame.renameWith": [() => probe, { prefix: "p_" }],
    "Frame.assign": [() => probe, (row: typeof r) => ({ twice: row.n.mul(2) })],
    "Frame.assignEach": [() => probe, ["n"], (col: typeof r.n) => col.add(1)],
    "Frame.fillNull": [() => probe, { q: 0 }],
    "Frame.dropNull": [() => probe, "q", "s"],
    "Frame.cast": [() => probe, { n: t.Int64 }],
    "Frame.explode": [() => probe, "a", { as: "el", outer: true }],
    "Frame.unpivot": [() => probe, { columns: ["x", "q"], nameAs: "metric", valueAs: "val" }],
    "Frame.sortBy": [() => probe, "s", { by: "n", dir: "desc", nulls: "first" }, r.x],
    "Frame.limit": [() => probe, 10, { offset: 5 }],
    "Frame.limitBy": [() => probe, 10, { by: "n", offset: 5 }],
    "Frame.topN": [() => probe, 5, "n", { by: "s", ties: false }],
    "Frame.distinct": [() => probe],
    "Frame.distinctValues": [() => probe, "s", { dropNull: true }],
    "Frame.valueCounts": [() => probe, "s", { order: "value", dropNull: true }],
    "Frame.countBy": [() => probe, "s", "e"],
    "Frame.nanToNull": [() => probe],
    "Frame.last": [() => probe, "7d", { on: "ts" }],
    "Frame.groupBy": [() => probe, ["s", "e"], { dropNull: true }],
    "Frame.agg": [() => probe, (row: typeof r) => ({ total: row.n.sum() })],
    "Frame.withTotals": [() => probe.groupBy("s").agg(() => ({ rows: count() }))],
    "Frame.pivot": [() => probe, { by: "s", on: "e", values: ["up", "down"], agg: () => count(), total: true }],
    "Frame.resample": [() => probe, "1mo", { on: "ts", by: ["s"], tz: "UTC", label: "right", fill: { policy: "locf", stalenessCap: "1d" } }],
    "Frame.join": [() => probe, other, { on: "n", how: "left", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), suffix: "_o", nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.leftJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), suffix: "_o", nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.fullJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), suffix: "_o", nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.crossJoin": [() => probe, other, { where: (left: typeof r, right: typeof r) => left.x.lt(right.x), suffix: "_o", select: ["y"] }],
    "Frame.semiJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.antiJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.asofJoin": [() => probe, other, { on: "n", time: ["ts", "ts"], how: "inner", direction: "backward", allowExact: true, tolerance: "1h", tieBreak: "seq", validateMatch: { valid: (right: typeof r) => right.x.gt(0), as: "status" }, suffix: "_o" }],
    "Frame.union": [() => probe, probe.limit(1), probe.limit(2)],
    "Frame.unionByName": [() => probe, probe.select("n", "s").limit(1), { allowMissing: true }],
    "Frame.dedup": [() => probe, "s", "n", { orderBy: "ts" }],
    "Frame.latestBy": [() => probe, { key: "s", orderBy: "ts" }],
    "Frame.pipe": [() => probe, (frame: AnyFrame) => frame],
    "Frame.final": [() => probe],
    "Frame.sample": [() => probe, 0.25, { offset: 0.5 }],
    "Frame.tap": [() => probe, (_frame: AnyFrame) => {}],
    "Frame.untyped": [() => probe],
    "Frame.typed": [() => probe],
    "Frame.cached": [() => probe, "1m", { quantize: "1s" }],
    "Frame.bind": [() => probe.filter((row) => row.n.gt(param("least"))), { least: 1 }],
    "Frame.expect": [() => probe, law.unique("n"), { assume: true }],
    "Frame.withRoles": [() => probe, { entityKeys: ["s"], eventTime: "ts" }],
    "Frame.checkCausal": [() => probe, { asOf: "ts", granularity: "sequence" }],
    "Frame.sql": [() => probe.limit(1)],
    "Frame.insertInto": [() => probe, probe, {}],
    "Frame.toIR": [() => probe],
    "Frame.advise": [() => probe],
    "Frame.roles": [() => probe],
    "Frame.ledger": [() => probe],
    "Frame.info": [() => probe],
    "Frame.schema": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.estimate": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.explain": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.values": [() => syncMockConnection(snapshot).attach(probe), "s"],
    "Frame.describe": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.collect": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.head": [() => syncMockConnection(snapshot).attach(probe), 5],
    "Frame.show": [() => syncMockConnection(snapshot).attach(probe), 5],
    "Frame.one": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.maybeOne": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.scalar": [() => syncMockConnection(snapshot).attach(probe), "n"],
    "Frame.exists": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.count": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.stream": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.toArrow": [() => syncMockConnection(snapshot).attach(probe)],
    "TableHandle.open": [() => model.table("probe", "listed")],
    "Catalog.table": [() => model, "probe", "listed"],
    "Catalog.frame": [() => model, model.db.probe.listed.limit(1).toIR()],
    "Catalog.annotate": [() => model, [{ database: "probe", table: "listed", roles: { appendOnly: true } }]],
    "Catalog.info": [() => model],
    connect: [() => chdf, "http://127.0.0.1:8123", { transport: { kind: "mock", probe: async () => ({ capabilities: syncMockConnection(snapshot).capabilities, catalog: snapshot }), execute: async () => { throw new Error("unused"); } } }],
    connectFromEnv: [() => chdf, { url: "http://127.0.0.1:8123", transport: { kind: "mock", probe: async () => ({ capabilities: syncMockConnection(snapshot).capabilities, catalog: snapshot }), execute: async () => { throw new Error("unused"); } } }],
    "Connection.table": [() => syncMockConnection(snapshot), "probe", "listed"],
    "Connection.attach": [() => syncMockConnection(snapshot), probe],
    "Connection.view": [() => syncMockConnection(snapshot), "probe.active", { x: 1 }],
    "Connection.query": [() => syncMockConnection(snapshot), sql`SELECT 1`],
    "Connection.inline": [() => syncMockConnection(snapshot), [{ a: 1 }], { a: t.Int32 }],
    "Connection.insert": [() => syncMockConnection(snapshot), "probe.listed", [{ s: "a", n: 1 }]],
    "Connection.exec": [() => syncMockConnection(snapshot), { sql: "SELECT 1" }],
    "Connection.observe": [() => syncMockConnection(snapshot), []],
    "Connection.doctor": [() => syncMockConnection(snapshot)],
    "Connection.disconnect": [() => syncMockConnection(snapshot)],
    "CacheHandle.stats": [() => syncMockConnection(snapshot).cache],
    "CacheHandle.invalidate": [() => syncMockConnection(snapshot).cache, { alias: "a" }],
    "CacheHandle.clear": [() => syncMockConnection(snapshot).cache],
    "Table.col": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), "n"],
    "Table.rows": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.at": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), 0],
    "Table.first": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.last": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.one": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.maybeOne": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.map": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), (row: any) => row.n],
    "Table.filter": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), (row: any) => row.n === 1],
    "Table.slice": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), 0, 1],
    "Table.head": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), 1],
    "Table.toLocal": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.toObjects": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.toArrays": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.toSerializableRows": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { bigintAsString: "unsafe" }],
    "Table.toJson": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { pretty: true }],
    "Table.toCsv": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { delimiter: "," }],
    "Table.toNdjson": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { bigintAsString: "always" }],
    "Table.toMarkdown": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { maxRows: 5 }],
    "Table.toString": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { maxRows: 5, maxColWidth: 20 }],
    "Table.toArrow": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.detach": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Column.get": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("n"), 0],
    "Column.toFloat64Array": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("n"), { allowPrecisionLoss: false }],
    "Column.toArray": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("n")],
    "DecimalValue.toString": [() => new DecimalValueImpl(1234n, 2)],
    "DecimalValue.toJSON": [() => new DecimalValueImpl(1234n, 2), ""],
    "DecimalValue.toNumber": [() => new DecimalValueImpl(1234n, 2)],
    "DecimalValue.toFixed": [() => new DecimalValueImpl(1234n, 2), 2],
    "InstantValue.toISOString": [() => new InstantValueImpl(1_700_000_000_000n, 3, "UTC")],
    "InstantValue.toDate": [() => new InstantValueImpl(1_700_000_000_000n, 3, "UTC")],
    "InstantValue.toJSON": [() => new InstantValueImpl(1_700_000_000_000n, 3, "UTC"), ""],
    "DateValue.toISOString": [() => new DateValueImpl(20_000)],
    "DateValue.toDate": [() => new DateValueImpl(20_000)],
    "DateValue.toJSON": [() => new DateValueImpl(20_000), ""],
    "DynamicAccessors.inRange": [() => tableRef("probe", "dynamic").col("ts"), "2026-01-01T00:00:00Z", ago("1h")],
    "DynamicAccessors.at": [() => tableRef("probe", "dynamic").col("m"), "k"],
    "DynamicAccessors.tupleAt": [() => tableRef("probe", "dynamic").col("tup"), 1],
    "DynamicAccessors.tupleField": [() => tableRef("probe", "dynamic").col("tup"), "label"],
    "DynamicAccessors.lastDayOfMonth": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.isEndOfMonth": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.addMonths": [() => tableRef("probe", "dynamic").col("d"), -1],
    "DynamicAccessors.addDays": [() => tableRef("probe", "dynamic").col("d"), 7],
    "DynamicAccessors.startOfQuarter": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.addYears": [() => tableRef("probe", "dynamic").col("d"), 1],
    "DynamicAccessors.addWeeks": [() => tableRef("probe", "dynamic").col("d"), 2],
    "DynamicAccessors.startOfWeek": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.startOfMonth": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.startOfYear": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.endOfMonth": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.endOfWeek": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.endOfQuarter": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "DynamicAccessors.endOfYear": [() => tableRef("probe", "dynamic").col("d"), { tz: "UTC" }],
    "Builders.planOf": [() => chdf.build, probe],
    "Builders.exprOf": [() => chdf.build, probe.c.n],
    "Builders.frame": [() => chdf.build, chdf.build.planOf(probe), probe],
    "Builders.row": [() => chdf.build, chdf.build.exprOf(probe.c.n), t.UInt32],
    "Builders.agg": [() => chdf.build, chdf.build.exprOf(probe.c.n.sum()), t.UInt64],
    "Builders.ident": [() => chdf.build, "n"],
    "Builders.fnName": [() => chdf.build, "abs"],
    "ts.ohlcv": [() => chdf.ts, probe, { on: "ts", every: "5m", price: "x", size: "n", by: "s" }],
    "ts.rollingStats": [() => chdf.ts, probe, { value: "x", window: "1h", on: "ts", by: "s" }],
    "ts.returns": [() => chdf.ts, probe, { value: "x", by: "s", orderBy: "ts" }],
    "ts.zscore": [() => chdf.ts, probe, { value: "x", window: "1h", on: "ts", by: "s" }],
    "ts.vwap": [() => chdf.ts, probe, { price: "x", size: "n", by: "s", orderBy: "ts" }],
    "ts.lagFeatures": [() => chdf.ts, probe, { value: "x", lags: [1, 2], by: "s", orderBy: "ts" }],
    "ts.ewma": [() => chdf.ts, probe, { value: "x", rows: 3, by: "s", on: "ts" }],
    "exact.wavg": [() => chdf.exact, r.n, r.n],
    "exact.var": [() => chdf.exact, r.n, { ddof: 0 }],
    "exact.std": [() => chdf.exact, r.n, { ddof: 1 }],
    "exact.cov": [() => chdf.exact, r.n, r.n, { ddof: 1 }],
    toLocal: [() => lib, [{ n: 1 }], { n: t.Int32 }],
    "LocalFrame.col": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n"],
    "LocalFrame.filter": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { n: 1 }, { m: 2 }],
    "LocalFrame.qualify": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), (row: any) => row.n.gt(0), { n: 1 }],
    "LocalFrame.select": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalFrame.selectMatching": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), /^n/],
    "LocalFrame.drop": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }, { info: { name: "k", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([3]) }, readValue: () => 3 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "m", "k"],
    "LocalFrame.dropMatching": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), /^m/],
    "LocalFrame.rename": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { n: "n2" }],
    "LocalFrame.renameWith": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { prefix: "p_" }],
    "LocalFrame.assign": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), (row: any) => ({ doubled: row.n.mul(2) })],
    "LocalFrame.assignEach": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), ["n"], (col: any) => col.add(1)],
    "LocalFrame.fillNull": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Nullable(Int32)", dtype: { kind: "nullable", inner: { kind: "int", bits: 32, signed: true } } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { n: 0 }],
    "LocalFrame.dropNull": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalFrame.cast": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { n: t.Int64 }],
    "LocalFrame.explode": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "a", typeText: "Array(Int32)", dtype: { kind: "array", item: { kind: "int", bits: 32, signed: true } } }, length: 1, nullCount: 0, storage: { kind: "nested" }, readValue: () => [1, 2] }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "a", { as: "el", outer: true }],
    "LocalFrame.unpivot": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { columns: ["n", "m"], nameAs: "metric", valueAs: "val" }],
    "LocalFrame.sample": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 0.5, { offset: 0.25 }],
    "LocalFrame.distinct": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.sortBy": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalFrame.limit": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1, { offset: 0 }],
    "LocalFrame.limitBy": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1, { by: "n", offset: 0 }],
    "LocalFrame.topN": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1, "n", { by: "m", ties: false }],
    "LocalFrame.head": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1],
    "LocalFrame.show": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1],
    "LocalFrame.countBy": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalFrame.groupBy": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalGrouped.agg": [() => (chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never) as any).groupBy("n"), () => ({ rows: count() }), { totals: true }],
    "LocalGrouped.count": [() => (chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never) as any).groupBy("n"), "rows"],
    "LocalGrouped.withTotals": [() => (chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never) as any).groupBy("n")],
    "LocalGrouped.withRollup": [() => (chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never) as any).groupBy("n")],
    "LocalGrouped.withCube": [() => (chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never) as any).groupBy("n")],
    "LocalFrame.agg": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { total: chdf.count() }],
    "LocalFrame.withTotals": [() => (chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never) as any).groupBy("n").agg(() => ({ rows: count() }))],
    "LocalFrame.pivot": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { by: "n", on: "m", values: [2], agg: () => count(), total: true }],
    "LocalFrame.join": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { on: "n", how: "full" }],
    "LocalFrame.leftJoin": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { on: "n" }],
    "LocalFrame.fullJoin": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { on: "n" }],
    "LocalFrame.crossJoin": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { suffix: "_r" }],
    "LocalFrame.semiJoin": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { on: "n" }],
    "LocalFrame.antiJoin": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { on: "n" }],
    "LocalFrame.asofJoin": [
      () =>
        chdf.toLocal(
          new TableImpl(
            1,
            [
              { info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 },
              { info: { name: "ts", typeText: "Date", dtype: { kind: "date", wide: false } }, length: 1, nullCount: 0, storage: { kind: "uint16", values: new Uint16Array([20_000]) }, readValue: () => new DateValueImpl(20_000) },
            ],
            { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } },
          ) as never,
        ),
      new TableImpl(
        1,
        [
          { info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 },
          { info: { name: "ts", typeText: "Date", dtype: { kind: "date", wide: false } }, length: 1, nullCount: 0, storage: { kind: "uint16", values: new Uint16Array([20_000]) }, readValue: () => new DateValueImpl(20_000) },
          { info: { name: "v", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 },
        ],
        { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } },
      ),
      { on: "n", time: ["ts", "ts"], tieBreak: "unique" },
    ],
    "LocalFrame.union": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "LocalFrame.unionByName": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), new TableImpl(1, [{ info: { name: "n", typeText: "Int64", dtype: { kind: "int", bits: 64, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int64", values: new BigInt64Array([1n]) }, readValue: () => 1n }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { allowMissing: true }],
    "LocalFrame.dedup": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", { orderBy: "n" }],
    "LocalFrame.latestBy": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { key: "n", orderBy: ["n"] }],
    "LocalFrame.expect": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), law.between("n", 0, 10), { assume: true }],
    "LocalFrame.pipe": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), (f: any) => f],
    "LocalFrame.tap": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), (_f: any) => {}],
    "LocalFrame.untyped": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.typed": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.info": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.ledger": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.describe": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { columns: ["n"], top: 3 }],
    "LocalFrame.one": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.maybeOne": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.scalar": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", { strict: true }],
    "LocalFrame.exists": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.count": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.collect": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.toArrow": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.distinctValues": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "s", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([97]) }, readValue: () => "a" }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "s", { search: "a", dropNull: true }],
    "LocalFrame.valueCounts": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "s", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([97]) }, readValue: () => "a" }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "s", { order: "value", dropNull: true }],
    "LocalFrame.nanToNull": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.last": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "ts", typeText: "Date", dtype: { kind: "date", wide: false } }, length: 1, nullCount: 0, storage: { kind: "uint16", values: new Uint16Array([20_000]) }, readValue: () => new DateValueImpl(20_000) }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "7d", { on: "ts", tz: "UTC", now: "2026-01-10T00:00:00Z" }],
    "LocalFrame.resample": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "ts", typeText: "Date", dtype: { kind: "date", wide: false } }, length: 1, nullCount: 0, storage: { kind: "uint16", values: new Uint16Array([20_000]) }, readValue: () => new DateValueImpl(20_000) }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "1mo", { on: "ts", by: ["n"], tz: "UTC", label: "right", fill: { policy: "locf", stalenessCap: "1d" } }],
    "LocalFrame.bind": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never).filter((row: any) => row.n.eq(param("x"))), { x: 1 }],
    "LocalFrame.withRoles": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { entityKeys: ["n"] }],
    "LocalFrame.roles": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.advise": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
    "LocalFrame.checkCausal": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { granularity: "time" }],
    "LocalFrame.values": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "s", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([97]) }, readValue: () => "a" }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "s", { search: "a", limit: 10, counts: true }],
    formatSql: [() => lib, "SELECT 1", { indent: 2 }],
    "TypeSpec.toString": [() => t.Int64],
    "Frame.toString": [() => probe],
    "CompiledQuery.format": [() => probe.limit(1).sql(), { indent: 2 }],
    "CompiledQuery.toString": [() => probe.limit(1).sql()],
    "Table.tail": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), 1],
    "Table.show": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { maxRows: 5 }],
    "Table.toHtml": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), { maxRows: 5 }],
    "LocalFrame.tail": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1, {}],
    "SemanticModel.withDerivedMeasures": [() => semModel, "listed", (m: Record<string, any>) => ({ doubled: m["rows"]!.mul(2) })],
    encodeCursor: [() => lib, { ts: 1n }],
    decodeCursor: [() => lib, chdf.encodeCursor({ ts: 1n })],
    "Frame.after": [() => probe.sortBy("ts", "n"), { ts: param.optional("after_ts", t.DateTime64(3, "UTC")), n: param.optional("after_n", t.UInt32) }],
    "Table.nextCursor": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), ["n"]],
    "LocalFrame.after": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never).sortBy("n"), { n: 1 }],
    externalTable: [() => lib, "meta", [{ n: 1, tag: "a" }], { n: t.Int32, tag: t.String }],
    "Frame.joinLocal": [() => probe, [{ n: 1, tag: "a" }], "n", { how: "left" }],
    "LocalFrame.joinLocal": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), [{ n: 1, tag: "a" }], "n", { how: "left" }],
    "Frame.nest": [() => probe, "items", { by: "s", select: ["n", "x"] }],
    "LocalFrame.nest": [() => chdf.toLocal(new TableImpl(1, [{ info: { name: "s", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "nested" }, readValue: () => "a" }, { info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "items", { by: "s", select: ["n"] }],
    camelCasePlugin: [() => lib, {}],
    tenantRlsPlugin: [() => lib, { column: "tenant_id", value: "acme" }],
    "Connection.withPlugin": [() => syncMockConnection(snapshot), chdf.camelCasePlugin()],
    "ColsNamespace.all": [() => chdf.cols],
    "ColsNamespace.numeric": [() => chdf.cols],
    "ColsNamespace.string": [() => chdf.cols],
    "ColsNamespace.temporal": [() => chdf.cols],
    "ColsNamespace.measures": [() => chdf.cols],
    "ColsNamespace.dimensions": [() => chdf.cols],
    "ColsNamespace.byType": [() => chdf.cols, "int", "float"],
    "ColsNamespace.matching": [() => chdf.cols, /^n/],
    "ColsNamespace.exclude": [() => chdf.cols, "n", "s"],
    "ColsNamespace.prefix": [() => chdf.cols, "rev_"],
    "ColsNamespace.suffix": [() => chdf.cols, "_id"],
    "Column.getBytes": [() => new TableImpl(1, [{ info: { name: "s", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([97]) }, readValue: () => "a" }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("s"), 0],
    "Column.toBytes": [() => new TableImpl(1, [{ info: { name: "s", typeText: "String", dtype: { kind: "string" } }, length: 1, nullCount: 0, storage: { kind: "utf8", offsets: new Int32Array([0, 1]), bytes: new Uint8Array([97]) }, readValue: () => "a" }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("s")],
    "GeoBuilders.point": [() => chdf.geo, -122.4, 37.7],
    "GeoBuilders.lon": [() => chdf.geo, chdf.geo.point(-122.4, 37.7)],
    "GeoBuilders.lat": [() => chdf.geo, chdf.geo.point(-122.4, 37.7)],
    "GeoBuilders.toH3": [() => chdf.geo, -122.4, 37.7, 7],
    "GeoBuilders.h3IsValid": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.h3Res": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.h3Parent": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7), 5],
    "GeoBuilders.h3Children": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7), 8],
    "GeoBuilders.h3KRing": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7), 1],
    "GeoBuilders.h3Distance": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7), chdf.geo.toH3(-122.41, 37.71, 7)],
    "GeoBuilders.h3AreaM2": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.h3ToGeo": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.h3ToBoundary": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.h3IsPentagon": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.h3Line": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7), chdf.geo.toH3(-122.41, 37.71, 7)],
    "GeoBuilders.h3PointDistM": [() => chdf.geo, -122.4, 37.7, -122.41, 37.71],
    "GeoBuilders.h3ToString": [() => chdf.geo, chdf.geo.toH3(-122.4, 37.7, 7)],
    "GeoBuilders.stringToH3": [() => chdf.geo, "872830828ffffff"],
    "GeoBuilders.h3PolygonToCells": [() => chdf.geo, chdf.geo.readWktPolygon("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"), 7, "center"],
    "GeoBuilders.geohashEncode": [() => chdf.geo, -122.4, 37.7, 7],
    "GeoBuilders.geohashDecode": [() => chdf.geo, "9q8yyk8"],
    "GeoBuilders.geohashesInBox": [() => chdf.geo, -122.5, 37.6, -122.3, 37.8, 5],
    "GeoBuilders.distanceM": [() => chdf.geo, -122.4, 37.7, -122.41, 37.71],
    "GeoBuilders.greatCircleM": [() => chdf.geo, -122.4, 37.7, -122.41, 37.71],
    "GeoBuilders.greatCircleAngle": [() => chdf.geo, -122.4, 37.7, -122.41, 37.71],
    "GeoBuilders.haversineM": [() => chdf.geo, -122.4, 37.7, -122.41, 37.71],
    "GeoBuilders.pointInPolygon": [() => chdf.geo, chdf.geo.point(0.5, 0.5), chdf.geo.readWktPolygon("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))")],
    "GeoBuilders.polygonAreaCartesian": [() => chdf.geo, chdf.geo.readWktPolygon("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))")],
    "GeoBuilders.polygonsIntersectionCartesian": [() => chdf.geo, chdf.geo.readWktPolygon("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"), chdf.geo.readWktPolygon("POLYGON((0.5 0.5, 1.5 0.5, 1.5 1.5, 0.5 1.5, 0.5 0.5))")],
    "GeoBuilders.polygonsUnionCartesian": [() => chdf.geo, chdf.geo.readWktPolygon("POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"), chdf.geo.readWktPolygon("POLYGON((0.5 0.5, 1.5 0.5, 1.5 1.5, 0.5 1.5, 0.5 0.5))")],
    "GeoBuilders.wkb": [() => chdf.geo, chdf.geo.point(-122.4, 37.7)],
    "GeoBuilders.wkt": [() => chdf.geo, chdf.geo.point(-122.4, 37.7)],
    "GeoBuilders.readWktPoint": [() => chdf.geo, "POINT(-122.4 37.7)"],
    "GeoBuilders.readWktRing": [() => chdf.geo, "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"],
    "GeoBuilders.readWktLineString": [() => chdf.geo, "LINESTRING(0 0, 1 1)"],
    "GeoBuilders.readWktPolygon": [() => chdf.geo, "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))"],
    "GeoBuilders.readWktMultiPolygon": [() => chdf.geo, "MULTIPOLYGON(((0 0, 1 0, 1 1, 0 1, 0 0)))"],
    "GeoBuilders.readWkbPoint": [() => chdf.geo, ""],
    "GeoBuilders.readWkbRing": [() => chdf.geo, ""],
    "GeoBuilders.readWkbLineString": [() => chdf.geo, ""],
    "GeoBuilders.readWkbPolygon": [() => chdf.geo, ""],
    "GeoBuilders.readWkbMultiPolygon": [() => chdf.geo, ""],
    "GeoBuilders.mvtBbox": [() => chdf.geo, 10, 163, 395],
    "GeoBuilders.mvtEncodeGeom": [() => chdf.geo, chdf.geo.point(-122.4, 37.7), 10, 163, 395, 4096, 64, true],
  };
  // chdf/guide lives in its own zero-runtime-dependency entry point (decisions 0022, 0100).
  const apart = new Set([
    "guide (chdf/guide)",
    "functionDocs (chdf/guide)",
    "lookupDoc (chdf/guide)",
    "searchDocs (chdf/guide)",
    "help (chdf/guide)",
  ]);
  const bareName = (name: string): string => name.replace(/ \([^)]+\)$/, "");
  const contracts = takesOf();
  const walked = coverage().members.filter((m) => isBuilt(m.status) && !apart.has(m.name) && contracts.has(bareName(m.name)));
  assert.ok(walked.length > 140, `built callable member count: ${walked.length}`);
  assert.deepEqual(walked.filter((m) => !(bareName(m.name) in calls)).map((m) => bareName(m.name)), [], "every built member has a sample call");
  assert.deepEqual(Object.keys(calls).filter((name) => !walked.some((m) => bareName(m.name) === name)), [], "every sample call belongs to a built member");

  const call = (name: string, args: readonly unknown[]): unknown => {
    const [receiver] = calls[name]!;
    const path = name.includes(".") ? name.split(".").slice(1) : [name];
    let at = receiver() as Record<string, unknown>;
    for (const key of path.slice(0, -1)) at = at[key] as Record<string, unknown>;
    const ret = (at[path[path.length - 1]!] as (...args: unknown[]) => unknown).apply(at, [...args]);
    if (ret instanceof Promise) ret.catch(() => {});
    return ret;
  };
  const message = (attempt: () => unknown): string => {
    try {
      attempt();
    } catch (error) {
      if (error instanceof ChdfError) return error.message;
      throw error;
    }
    return "no error";
  };
  const found: Record<string, string> = {};
  const expected: Record<string, string> = {};
  for (const member of walked) {
    const name = bareName(member.name);
    const { most, options } = contracts.get(name)!;
    const args = calls[name]!.slice(1);
    found[`${name}: valid call`] = code(() => call(name, args));
    expected[`${name}: valid call`] = "no error";
    if (most === Infinity) {
      // Variadic member: sample call passes multiple arguments.
      assert.ok(args.length >= 2, `${name} is variadic and called with >= 2 args`);
      continue;
    }
    // Extra argument beyond maximum contract arity fails with E-TYPE.
    const padded = Array.from({ length: most }, (_, i) => args[i]);
    const extra = message(() => call(name, [...padded, 1]));
    found[`${name}: extra argument`] = extra.replace(/^(E-TYPE: \S+(?: with a function)? takes (?:at most \d+ arguments?|no argument)), and was given \d+\..*$/s, "$1");
    expected[`${name}: extra argument`] = `E-TYPE: ${extra.split(" ")[1]} takes ${most ? `at most ${most} argument${most > 1 ? "s" : ""}` : "no argument"}`;
    if (!options) continue;
    // Unknown option key fails with E-TYPE listing the allowed keys.
    const last = most - 1;
    const unknown = [...padded.slice(0, last), { ...(padded[last] as object | undefined), zzUnknown: 1 }];
    const said = message(() => call(name, unknown));
    const named = /takes no option "zzUnknown": it takes ([^.]*)\./.exec(said)?.[1]?.split(", ");
    found[`${name}: unknown option`] = said.startsWith("E-TYPE") && named ? `E-TYPE, it takes ${[...named].sort().join(" ")}` : said;
    expected[`${name}: unknown option`] = `E-TYPE, it takes ${[...options.keys].sort().join(" ")}`;
    if (!options.optional) continue;
    // Optional options parameter accepts undefined and {} equivalently to omitting it.
    for (const [what, value] of [["undefined", undefined], ["{}", {}]] as const) {
      const without = code(() => call(name, padded.slice(0, last)));
      found[`${name}: options ${what}`] = code(() => call(name, [...padded.slice(0, last), value]));
      expected[`${name}: options ${what}`] = without;
    }
  }
  assert.deepEqual(found, expected);

  // Nested option records, tuple entries, and callback-overload arity checks.
  const nested: Record<string, () => unknown> = {
    "sortBy: unknown sort key option": () => probe.sortBy({ by: "s", direction: "desc" } as never),
    "first: unknown orderBy option": () => r.n.first({ orderBy: [{ by: "ts", order: "desc" }] } as never),
    "shift: unknown orderBy option": () => r.n.shift(1, { orderBy: { by: "ts", nullsFirst: true } } as never),
    "latestBy: unknown orderBy option": () => probe.latestBy({ key: "s", orderBy: { by: "ts", desc: true } } as never),
    "resample: unknown fill option": () => probe.resample("5m", { on: "ts", fill: { policy: "locf", cap: "1h" } as never }),
    "asofJoin: unknown validateMatch option": () => probe.asofJoin(other, { on: "n", time: ["ts", "ts"], tieBreak: "seq", validateMatch: { valid: (right: typeof other.c) => right.x.gt(0), as: "status", strict: true } as never }),
    "ewm: unknown halflife option": () => r.x.ewm({ halflife: { rows: 3, adjust: false } as never, orderBy: "ts" }),
    "when: branch tuple with extra element": () => when([[r.n.gt(1), r.s, "and more"] as never], "few"),
    "select: callback overload with trailing column name": () => (probe as unknown as { select(...args: unknown[]): unknown }).select((row: typeof r) => ({ v: row.n }), "n"),
    "limit: non-object options": () => (probe as unknown as { limit(...args: unknown[]): unknown }).limit(5, 10),
    "shift: expression passed as options": () => (r.n as unknown as { shift(...args: unknown[]): unknown }).shift(1, r.s),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(nested).map(([what, attempt]) => [what, code(attempt)])), Object.fromEntries(Object.keys(nested).map((what) => [what, "E-TYPE"])));
  // Specific examples from issue #154 produce clear diagnostics naming allowed arguments/options.
  assert.match(message(() => (r.n as unknown as { add(...args: unknown[]): unknown }).add(1, 2)), /^E-TYPE: add takes at most 1 argument, and was given 2\./);
  assert.match(message(() => r.n.sum().over({ partitionBy: "sym" } as never)), /^E-TYPE: over takes no option "partitionBy": it takes by, support\./);
  assert.match(message(() => (probe as unknown as { limit(...args: unknown[]): unknown }).limit(5, { foo: 1 })), /^E-TYPE: limit takes no option "foo": it takes offset\./);
  // Explicit undefined option values and omitted optional arguments continue to work.
  assert.equal(code(() => probe.sortBy({ by: "s", dir: undefined, nulls: undefined })), "no error");
  assert.equal(code(() => probe.limit(5, { offset: undefined })), "no error");
  assert.equal(code(() => when([[r.n.gt(1), r.s]])), "no error");
  // Plain-object checks accept cross-realm objects and null-prototype objects, while rejecting class instances, arrays, and Dates.
  const foreign = runInNewContext("({ offset: 2 })") as { offset: number };
  assert.notEqual(Object.getPrototypeOf(foreign), Object.prototype);
  const bare = Object.assign(Object.create(null) as { offset: number }, { offset: 2 });
  for (const options of [foreign, bare]) assert.deepEqual(probe.limit(5, options).toIR(), probe.limit(5, { offset: 2 }).toIR());
  assert.match(message(() => probe.limit(5, runInNewContext("({ foo: 1 })") as never)), /^E-TYPE: limit takes no option "foo": it takes offset\./);
  for (const options of [new (class Options { offset = 2; })(), [2], new Date(0)]) assert.equal(code(() => probe.limit(5, options as never)), "E-TYPE");
});

test("L13 [fixture]: deeply nested lambda expressions (20,000 levels) compile and round-trip without overflowing the stack", () => {
  const r = probe.c;
  const DEEP = 20_000;
  const big = { mode: "safe" as const, maxNodes: 1_000_000, maxDepth: 1_000_000 };
  const loadsAsItself = (frame: AnyFrame, what: string): void => {
    const plan = frame.toIR();
    const back = loadPlan(canonicalize(plan), big);
    assert.equal(canonicalize(back), canonicalize(plan), what);
    assert.equal(planHash(back), planHash(plan), what);
  };
  // Deep expression chain above a lambda.
  let above: typeof r.n = r.a.arr.map((x) => x.add(1)).arr.len().widen() as never;
  for (let i = 0; i < DEEP; i++) above = above.add(1) as never;
  loadsAsItself(probe.select(() => ({ v: above })), "lambda at bottom of deep chain");
  // Deep expression chain inside a lambda body.
  const inside = probe.select((row) => ({
    v: row.a.arr.map((x) => {
      let e = x.widen().widen().widen();
      for (let i = 0; i < DEEP; i++) e = e.add(1) as never;
      return e;
    }),
  }));
  loadsAsItself(inside, "deep chain inside lambda body");
  // Deep outer expression referenced from a lambda lifted into another lambda.
  let deepColumn: typeof r.n = r.n.widen() as never;
  for (let i = 0; i < DEEP; i++) deepColumn = deepColumn.add(1) as never;
  const lifted = r.a.arr.filter((x) => x.widen().widen().widen().lt(deepColumn as never));
  loadsAsItself(probe.select((row) => ({ v: row.a.arr.map((y) => lifted.arr.len().add(y.widen().widen().widen() as never)) })), "deep lambda lifted into another lambda");
  // Default loader limits reject oversized plans cleanly with E-IR instead of RangeError.
  assert.equal(code(() => loadPlan(canonicalize(probe.select(() => ({ v: above })).toIR()), { mode: "safe" })), "E-IR");
});

test("issue #114: arr.map and arr.filter callbacks reject reductions, windows, and shifts with E-COMBO, and loaded plans reject them with E-IR", () => {
  const r = probe.c;
  const refused: Record<string, () => unknown> = {
    "window over element reduction": () => r.a.arr.map((x) => x.sum().over() as never),
    "window over row count": () => r.a.arr.map(() => count().over() as never),
    "shift of element": () => r.a.arr.map((x) => x.shift(1)),
    "window partitioned by element": () => r.a.arr.map((x) => r.n.sum().over({ by: x })),
    "pre-built cumulative window used inside callback": () => {
      const running = r.n.sum().cum();
      return r.a.arr.map((x) => x.widen().widen().add(running as never));
    },
    "diff() inside filter callback": () => r.a.arr.filter(() => r.x.diff().gt(0)),
    "rolling window inside callback": () => r.a.arr.map(() => r.n.sum().roll({ rows: 2 })),
    "bare reduction inside callback": () => r.a.arr.map((x) => x.sum() as never),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(refused).map(([what, attempt]) => [what, code(attempt)])), Object.fromEntries(Object.keys(refused).map((what) => [what, "E-COMBO"])));
  // Referencing outer row columns inside a lambda remains allowed.
  assert.equal(code(() => probe.select((row) => ({ v: row.a.arr.map((x) => x.widen().add(row.n.widen().widen() as never)) }))), "no error");
  // Raw IR containing agg, window, or shift nodes inside a lambda fails with E-IR in both modes.
  const plain = JSON.parse(bytes(probe.select((row) => ({ v: row.a.arr.map((x) => x.add(1)) })))) as { root: { exprs: [string, { args: [Json, { body: Json }] }][] } };
  const sum = { kind: "agg", kernel: "sum", args: [{ kind: "col", name: "n" }], options: {}, where: null, distinct: false };
  for (const [what, body] of [
    ["agg node", sum],
    ["window node", { kind: "window", body: sum, scope: { kind: "over", by: [], support: "joint" } }],
    ["shift node", { kind: "shift", arg: { kind: "var", name: "v0" }, n: 1, by: [], orderBy: [] }],
    ["nested shift node", { kind: "bin", op: "ADD", lhs: { kind: "var", name: "v0" }, rhs: { kind: "shift", arg: { kind: "col", name: "n" }, n: 1, by: [], orderBy: [] } }],
  ] as const) {
    const forged = structuredClone(plain);
    forged.root.exprs[0]![1].args[1].body = body as never;
    for (const mode of ["safe", "trusted"] as const) assert.equal(code(() => loadPlan(forged, { mode })), "E-IR", `${what}, ${mode}`);
  }
});

test("issue #114: floordiv arity, unknown array element types, and receiver-specific validation error messages", () => {
  const r = probe.c;
  assert.equal(code(() => (r.n as unknown as { floordiv(a: number, b: number): unknown }).floordiv(3, 99)), "E-TYPE");
  // Mapping to a raw SQL fragment produces an array with unknown element type text (""), whereas ago() resolves to DateTime64(9, 'UTC') (decision 0068).
  const unknown = r.a.arr.map(() => sql`1`);
  assert.equal(inside(unknown).rt.text, "");
  assert.equal(inside(unknown).rt.kind, "array");
  assert.equal(inside(r.a.arr.map(() => ago("1h"))).rt.text, "Array(DateTime64(9, 'UTC'))");
  // Receiver-specific E-TYPE error messages.
  const message = (attempt: () => unknown): string => {
    try {
      attempt();
    } catch (error) {
      if (error instanceof ChdfError) return error.message;
      throw error;
    }
    return "no error";
  };
  assert.match(message(() => r.a.arr.contains(r.s as never)), /^E-TYPE: arr\.contains\(\) value must be comparable with UInt8, not String\./);
  assert.match(message(() => r.a.arr.map((x) => r.m.at(x as never))), /^E-TYPE: at\(\) key must be comparable with String, not UInt8\./);
  assert.match(message(() => (r.d.dt as unknown as { year(options: object): unknown }).year({ foo: 1 })), /^E-TYPE: dt\.year takes no argument, and was given 1\./);
  assert.doesNotMatch(message(() => (r.d.dt as unknown as { year(options: object): unknown }).year({ foo: 1 })), /it takes tz/);
  assert.match(message(() => (r.d.dt as unknown as { year(options?: unknown): unknown }).year(undefined)), /^E-TYPE: dt\.year takes no argument, and was given 1\./);
  assert.match(message(() => (r.d.dt as unknown as { month(options?: unknown): unknown }).month({})), /^E-TYPE: dt\.month takes no argument, and was given 1\./);
  assert.match(message(() => (r.d.dt as unknown as { day(options?: unknown): unknown }).day({ tz: "UTC" })), /^E-TYPE: dt\.day takes no argument, and was given 1\./);
  assert.match(message(() => r.ts.dt.year({ foo: 1 } as never)), /^E-TYPE: dt\.year takes no option "foo": it takes tz\./);
  // #158: BoolKernels.sum takes no options and Bool has no sumOrNull; match/ignoreCase require search; dropNull/order validate.
  assert.match(message(() => (r.b as unknown as { sum(o: unknown): unknown }).sum({ minCount: 1 })), /^E-TYPE: sum takes no argument, and was given 1\./);
  assert.match(message(() => (r.b as unknown as { sum(o?: unknown): unknown }).sum(undefined)), /^E-TYPE: sum takes no argument, and was given 1\./);
  assert.match(message(() => (r.b as unknown as { sumOrNull(): unknown }).sumOrNull()), /^E-TYPE: sumOrNull\(\) requires a numeric column, not Bool\./);
  assert.match(message(() => probe.distinctValues("s", { match: "contains" } as never)), /^E-TYPE: distinctValues\(\{ match \}\) only applies alongside search\./);
  assert.match(message(() => probe.valueCounts("s", { ignoreCase: false } as never)), /^E-TYPE: valueCounts\(\{ ignoreCase \}\) only applies alongside search\./);
  assert.match(message(() => probe.distinctValues("s", { dropNull: "yes" as never })), /^E-TYPE: distinctValues\(\{ dropNull \}\) takes true or false\./);
  assert.match(message(() => probe.valueCounts("s", { dropNull: 1 as never })), /^E-TYPE: valueCounts\(\{ dropNull \}\) takes true or false\./);
  assert.match(message(() => probe.valueCounts("s", { order: "asc" as never })), /^E-TYPE: valueCounts\(\{ order \}\)/);
});

test("issue #114, #423: collate clauses, Date last/resample/dt.floor, and eventTime roll() build cleanly (decision 0139)", () => {
  const refused = (attempt: () => unknown): string => {
    try {
      attempt();
    } catch (error) {
      if (error instanceof ChdfError && error.code === "E-CAPABILITY") return error.message.split(" is specified")[0]!;
      throw error;
    }
    return "no error";
  };
  assert.deepEqual(
    {
      "last on a Date": refused(() => probe.last("1d", { on: "d" })),
      "resample on a Date": refused(() => probe.resample("1d", { on: "d", tz: "UTC" })),
      "dt.floor on a Date": refused(() => probe.c.d.dt.floor("1d")),
      "roll over time without on": refused(() => probe.c.n.sum().roll({ window: "1h" })),
      "sortBy with collate": refused(() => probe.sortBy({ by: "s", collate: "en" })),
      "orderBy with collate": refused(() => probe.c.n.first({ orderBy: [{ by: "s", collate: "en" }] })),
    },
    {
      "last on a Date": "no error",
      "resample on a Date": "no error",
      "dt.floor on a Date": "no error",
      "roll over time without on": "no error",
      "sortBy with collate": "no error",
      "orderBy with collate": "no error",
    },
  );
  // roll({ window }) without `on` defaults to the frame's eventTime role (§8.5), or fails with E-ROLE when unset (decision 0215).
  assert.equal(code(() => probe.select((r) => ({ v: r.n.sum().roll({ window: "1h" }) }))), "E-ROLE");
  const withEvent = probe.withRoles({ eventTime: "ts" }).select((r) => ({ v: r.n.sum().roll({ window: "1h" }) }));
  assert.deepEqual((withEvent.toIR().root as any).exprs[0][1].scope.frame.on, { kind: "col", name: "ts" });
});

const OTHER: Json[] = [null, true, 7, "seven", [], [7], {}, { kind: "scan" }];
const jsonType = (value: Json): string => (value === null ? "null" : Array.isArray(value) ? "list" : typeof value);
/** IR fields that validly accept null. */
const NULLABLE = new Set(["bucket", "otherwise", "where", "tolerance", "validate"]);
const outcome = (plan: unknown): string => code(() => loadPlan(plan, { mode: "safe" }));

test("L11 [fixture]: forged plans with extra fields, missing required fields, or wrong value types fail with E-IR", () => {
  const nonLawRows = Object.assign({}, TABLES[0], TABLES[1], TABLES[2], TABLES[4]) as Record<string, { f: object; o?: object }>;
  const lawRows = TABLES[3] as Record<string, { f: object; o?: object }>;
  let tried = 0;
  const loaded: string[] = [];
  for (const [name, make] of Object.entries(more)) {
    const honest = JSON.parse(bytes(make())) as Json;
    const places: { path: (string | number)[]; value: Json }[] = [];
    const visit = (value: Json, path: (string | number)[]): void => {
      places.push({ path, value });
      if (Array.isArray(value)) value.forEach((item, i) => visit(item, [...path, i]));
      else if (value !== null && typeof value === "object") for (const key of Object.keys(value)) visit(value[key]!, [...path, key]);
    };
    visit(honest, []);
    const forged = (path: readonly (string | number)[], change: (parent: Record<string | number, Json>, key: string | number) => void): Json => {
      const plan = JSON.parse(JSON.stringify(honest)) as Json;
      const parent = path.slice(0, -1).reduce<Json>((at, key) => (at as Record<string | number, Json>)[key]!, plan) as Record<string | number, Json>;
      change(parent, path.at(-1)!);
      return plan;
    };
    const expect = (what: string, plan: Json, wanted = "E-IR"): void => {
      tried++;
      if (outcome(plan) !== wanted) loaded.push(`${name}: ${what}: got ${outcome(plan)}, expected ${wanted}`);
    };
    for (const { path, value } of places) {
      const where = path.join(".") || "root";
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        for (const extra of ["extra", "hash", "kind_", "0"]) expect(`extra field ${extra} at ${where}`, forged([...path, extra], (parent, key) => (parent[key] = 1)));
        // Required fields fail when deleted; optional fields still load cleanly when deleted (unless coupled to another field).
        const isLaw = path.at(-1) === "law";
        const row = typeof value["kind"] === "string" ? (isLaw ? lawRows[value["kind"]] : nonLawRows[value["kind"]]) : undefined;
        if (row) {
          for (const field of Object.keys(row.f)) expect(`${where} missing required field ${field}`, forged([...path, field], (parent, key) => delete parent[key]));
          for (const field of Object.keys(row.o ?? {})) {
            if (!(field in value) || value["kind"] === "param") continue;
            const coupledBetween =
              isLaw &&
              value["kind"] === "between" &&
              ((field === "min" && (Boolean(value["minExclusive"]) || !("max" in value))) ||
                (field === "max" && (Boolean(value["maxExclusive"]) || !("min" in value))));
            expect(`${where} missing optional field ${field}`, forged([...path, field], (parent, key) => delete parent[key]), coupledBetween ? "E-IR" : "no error");
          }
        }
      }
      if (path.length === 0) continue;
      for (const wrong of OTHER) {
        if (jsonType(wrong) === jsonType(value)) continue;
        if (wrong === null && NULLABLE.has(String(path.at(-1)))) continue;
        // law.between min/max validly accept both numbers and strings; law.in values validly accept booleans, numbers, or strings.
        if (path.at(-2) === "law" && (path.at(-1) === "min" || path.at(-1) === "max") && (typeof wrong === "number" || typeof wrong === "string")) continue;
        if (path.at(-3) === "law" && path.at(-2) === "values" && (typeof wrong === "boolean" || typeof wrong === "number" || typeof wrong === "string")) continue;
        // windowFunnel options.window validly accepts both FixedDuration objects and positive integers.
        if (path.at(-2) === "options" && path.at(-1) === "window" && typeof wrong === "number") continue;
        expect(`${JSON.stringify(wrong)} at ${where}`, forged(path, (parent, key) => (parent[key] = wrong)));
      }
    }
  }
  assert.deepEqual(loaded, []);
  assert.ok(tried > 5000, `${tried} forged plans tested`);
});

test("L11 [fixture]: loadPlan enforces canonical spelling and non-empty invariants across all builder node types", () => {
  const plan = (make: () => AnyFrame, change: (text: string) => string): unknown => JSON.parse(change(bytes(make()))) as unknown;
  const refused: [string, unknown][] = [
    ["zero-length duration", plan(more["buckets of a day on a column with a zone"]!, (text) => text.replace('"ns":"86400000000000"', '"ns":"0"'))],
    ["duration with leading zero", plan(more["buckets of a day on a column with a zone"]!, (text) => text.replace('"ns":"86400000000000"', '"ns":"086400000000000"'))],
    ["numeric instead of string ns", plan(more["buckets of a day on a column with a zone"]!, (text) => text.replace('"ns":"86400000000000"', '"ns":86400000000000'))],
    ["fixed duration with months field", plan(more["buckets of a quarter"]!, (text) => text.replace('"kind":"calendar"', '"kind":"fixed"'))],
    ["calendar tolerance in asofJoin", plan(more["an as-of join with everything said"]!, (text) => text.replace('{"kind":"fixed","ns":"300000000000"}', '{"kind":"calendar","months":1}'))],
    ["zero-row ewm halflife", plan(more["reductions with every option left out"]!, (text) => text.replace('"rows":10', '"rows":0'))],
    ["SQL injection in bucket tz", plan(more["buckets of a quarter"]!, (text) => text.replace('"tz":"UTC"', `"tz":"UTC') --"`))],
    ["stalenessCap with fill policy none", plan(uses["Resampled.agg"]!, (text) => text.replace('"policy":"locf"', '"policy":"none"'))],
    ["unsorted laws array", plan(more["three laws on one node"]!, (text) => text.replace(/"laws":\[(\{.*?\}),(\{"atLeast":"checked".*?\}),/, '"laws":[$2,$1,'))],
    ["duplicate law in expect", plan(uses["law.notNull"]!, (text) => text.replace(/"laws":\[(.*)\],"source"/, '"laws":[$1,$1],"source"'))],
    ["empty laws array in expect", plan(uses["law.notNull"]!, (text) => text.replace(/"laws":\[.*\],"source"/, '"laws":[],"source"'))],
    ["notNull law with empty columns", plan(uses["law.notNull"]!, (text) => text.replace('"columns":["n"]', '"columns":[]'))],
    ["nested expect node", { irVersion: "0.5.0", root: { ...(JSON.parse(bytes(uses["law.notNull"]!())) as { root: object }).root, source: (JSON.parse(bytes(uses["law.causal"]!())) as { root: object }).root } }],
    ["empty roles object", plan(uses["Frame.withRoles"]!, (text) => text.replace(/"roles":\{.*?\},"source"/, '"roles":{},"source"'))],
    ["unknown role key", plan(uses["Frame.withRoles"]!, (text) => text.replace('"eventTime":"ts"', '"eventTime":"ts","primaryKey":["n"]'))],
    ["empty eventTime column name", plan(uses["Frame.withRoles"]!, (text) => text.replace('"eventTime":"ts"', '"eventTime":""'))],
    ["unknown measure kind", plan(more["every role"]!, (text) => text.replace('"kind":"snapshot"', '"kind":"semiadditive"'))],
    ["join with empty on keys", plan(more["a semi join"]!, (text) => text.replace('"on":["n"]', '"on":[]'))],
    ["unknown join kind", plan(more["a semi join"]!, (text) => text.replace('"how":"semi"', '"how":"cross"'))],
    ["semi asofJoin", plan(uses["Frame.asofJoin"]!, (text) => text.replace('"how":"left"', '"how":"semi"'))],
    ["asofJoin with empty tieBreak", plan(uses["Frame.asofJoin"]!, (text) => text.replace(/"tieBreak":\[.*?\],"time"/, '"tieBreak":[],"time"'))],
    ["asofJoin with invalid tieBreak string", plan(more["an as-of join with everything said"]!, (text) => text.replace('"tieBreak":"unique"', '"tieBreak":"any"'))],
    ["asofJoin statusAs with reserved prefix", plan(more["an as-of join with everything said"]!, (text) => text.replace('"statusAs":"status"', '"statusAs":"_chdf_seen"'))],
    ["union with single input", { irVersion: "0.5.0", root: { kind: "union", inputs: [probe.toIR().root] } }],
    ["union with zero inputs", { irVersion: "0.5.0", root: { kind: "union", inputs: [] } }],
    ["latestBy with empty key", plan(uses["Frame.latestBy"]!, (text) => text.replace(/"key":\[.*?\],"kind"/, '"key":[],"kind"'))],
    ["case with empty branches", plan(uses["when"]!, (text) => text.replace(/"branches":\[.*\],"kind":"case"/, '"branches":[],"kind":"case"'))],
    ["invalid join column side", plan(uses["Frame.join"]!, (text) => text.replace('"side":"left"', '"side":"outer"'))],
    ["invalid window support value", plan(uses["AggOps.over"]!, (text) => text.replace('"support":"perLeaf"', '"support":"any"'))],
    ["invalid window scope kind", plan(uses["AggOps.over"]!, (text) => text.replace('"kind":"over"', '"kind":"roll"'))],
    ["fractional shift offset", plan(uses["CommonKernels.shift"]!, (text) => text.replace('"n":1', '"n":0.5'))],
    ["var without ddof", plan(uses["NumericKernels.var"]!, (text) => text.replace('"ddof":0', ""))],
    ["var with ddof 2", plan(uses["NumericKernels.var"]!, (text) => text.replace('"ddof":0', '"ddof":2'))],
    ["mean with ddof option", plan(uses["NumericKernels.mean"]!, (text) => text.replace('"options":{}', '"options":{"ddof":1}'))],
    ["cov with one argument", plan(uses["NumericKernels.cov"]!, (text) => text.replace(/"args":\[(\{.*?\}),\{.*?\}\]/, '"args":[$1]'))],
    ["sum with approx option", plan(uses["NumericKernels.sum"]!, (text) => text.replace('"minCount":2', '"approx":true'))],
    ["explicit approx: false on nunique", plan(uses["CommonKernels.nunique"]!, (text) => text.replace('"approx":true', '"approx":false'))],
    ["wavg with orderBy option", plan(uses["NumericKernels.wavg"]!, (text) => text.replace('"options":{}', '"options":{"orderBy":[]}'))],
    ["ewm missing halflife", plan(uses["NumericKernels.ewm"]!, (text) => text.replace(/"halflife":\{.*?\},/, ""))],
    ["SQL injection in as() type", plan(uses["CoreOps.as"]!, (text) => text.replace('"type":"UUID"', '"type":"UUID) --"'))],
    ["SQL injection in cast() target", plan(uses["CoreOps.cast"]!, (text) => text.replace('"to":"Nullable(Float64)"', '"to":"Float64; DROP TABLE t"'))],
    ["calendar duration in relativeTime", plan(uses["ago"]!, (text) => text.replace('{"kind":"fixed","ns":"3600000000000"}', '{"kind":"calendar","months":1}'))],
    ["unknown unary operator", plan(uses["FloatOps.isNaN"]!, (text) => text.replace('"IS_NAN"', '"IS_INF"'))],
    ["ClickHouse-spelled binary operator", plan(uses["NumericOps.mod"]!, (text) => text.replace('"MOD_OR_NULL"', '"MODULO_OR_NULL"'))],
  ];
  for (const [what, forged] of refused) {
    assert.notEqual(canonicalize(forged), "", what);
    assert.equal(outcome(forged), "E-IR", what);
  }
  // Confirm every replacement actually mutated the original plan.
  const originals = new Set(Object.values(frames).map((make) => bytes(make())));
  for (const [what, forged] of refused) assert.equal(originals.has(JSON.stringify(forged)) || originals.has(canonicalize(forged)), false, `${what}: mutation was a no-op`);
});

// ---- derived schemas, types, and canonicalization -------------------------------------

test("join and asofJoin merge keys, apply suffixes, mark left-join right columns nullable, and type validateMatch as a closed Enum (S9)", () => {
  const left = ["n: UInt32", "x: Float64", "q: Nullable(Float64)", "b: Bool", "s: String", "e: Enum8('up' = 1, 'down' = 2)", "ts: DateTime64(3, 'UTC')", "d: Date", "m: Map(String, UInt8)", "a: Array(UInt8)", "as: Array(String)", "aa: Array(Array(UInt8))", "j: JSON", "tup: Tuple(id UInt32, label String)"];
  assert.deepEqual(schema(probe), left);
  assert.deepEqual(schema(probe.join(other, { on: "n" })), [...left, "ts_right: DateTime64(3, 'UTC')", "seq: UInt64", "x_right: Float64", "y: String"]);
  assert.deepEqual(schema(probe.join(other, { on: "n", how: "left", suffix: "2" })), [...left, "ts2: Nullable(DateTime64(3, 'UTC'))", "seq: Nullable(UInt64)", "x2: Nullable(Float64)", "y: Nullable(String)"]);
  assert.deepEqual(schema(probe.join(other, { on: ["n", "ts", "x"] })), [...left, "seq: UInt64", "y: String"]);
  assert.deepEqual(schema(probe.join(other, { on: "n", how: "semi" })), left);
  assert.deepEqual(schema(probe.join(other, { on: "n", how: "anti" })), left);
  // asofJoin keeps both time columns and defaults to how: "left".
  assert.deepEqual(schema(probe.asofJoin(other, { on: "n", time: ["ts", "ts"], tieBreak: "seq" })).slice(left.length), ["ts_right: Nullable(DateTime64(3, 'UTC'))", "seq: Nullable(UInt64)", "x_right: Nullable(Float64)", "y: Nullable(String)"]);
  const audited = probe.asofJoin(other, { time: ["ts", "ts"], how: "inner", tieBreak: "unique", validateMatch: { valid: (r) => r.x.gt(0), as: "match" } });
  assert.deepEqual(schema(audited).slice(left.length), ["n_right: UInt32", "ts_right: DateTime64(3, 'UTC')", "seq: UInt64", "x_right: Float64", "y: String", "match: Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)"]);
  assert.equal(typeof audited.c.match.is.unmatched.and, "function", "status column exposes closed Enum .is helpers");
  // Join condition columns record side ("left"/"right"); asofJoin tieBreak references the right side (spec §5.1).
  const node = (probe.join(other, { on: "n", where: (l, r) => l.x.lt(r.x) }).toIR().root as unknown as { where: { lhs: object; rhs: object }[] }).where[0]!;
  assert.deepEqual([node.lhs, node.rhs], [{ kind: "col", name: "x", side: "left" }, { kind: "col", name: "x", side: "right" }]);
  const asof = probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: ["seq"] }).toIR().root as unknown as { tieBreak: object[]; time: string[]; on: string[] };
  assert.deepEqual(asof.tieBreak, [{ expr: { kind: "col", name: "seq", side: "right" }, dir: "asc", nulls: "last" }]);
  assert.deepEqual([asof.time, asof.on], [["ts", "ts"], []]);
});

test("resample places the non-null bucket column first, preserves key and measure types, and requires a timezone for day+ steps (spec §5.2, S15, S16)", () => {
  const late = tableRef("x", "late", { at: t.Nullable(t.DateTime("UTC")), k: t.String, v: t.Float64, plain: t.DateTime64(3), d: t.Date, nd: t.Nullable(t.Date32) });
  assert.deepEqual(schema(late.resample("5m", { on: "at", by: ["k"] }).agg((r) => ({ v: r.v.sum(), n: count() }))), ["at: DateTime('UTC')", "k: String", "v: Float64", "n: UInt64"]);
  // Date/Date32 buckets lift to DateTime64(stepPrecision, tz ?? "UTC"), never Nullable (decision 0085).
  assert.deepEqual(schema(late.resample("1w", { on: "d" }).agg(() => ({ n: count() }))), ["d: DateTime64(0, 'UTC')", "n: UInt64"]);
  assert.deepEqual(schema(late.resample("500ms", { on: "nd", tz: "America/New_York" }).agg(() => ({ n: count() }))), ["nd: DateTime64(1, 'America/New_York')", "n: UInt64"]);
  assert.deepEqual(schema(late.resample("5ms", { on: "nd", tz: "America/New_York" }).agg(() => ({ n: count() }))), ["nd: DateTime64(3, 'America/New_York')", "n: UInt64"]);
  assert.deepEqual(schema(late.select((r) => ({ f: r.d.dt.floor("1w"), nf: r.nd.dt.floor("1d", { tz: "Asia/Tokyo" }) }))), ["f: DateTime64(0, 'UTC')", "nf: Nullable(DateTime64(0, 'Asia/Tokyo'))"]);
  // Fill policies shape measure output types: linear -> Float64, stalenessCap -> Nullable (decision 0085).
  assert.deepEqual(schema(late.resample("5m", { on: "at", fill: "linear" }).agg((r) => ({ v: r.v.sum(), n: count() }))), ["at: DateTime('UTC')", "v: Float64", "n: Float64"]);
  assert.deepEqual(schema(late.resample("5m", { on: "at", fill: { policy: "locf", stalenessCap: "15m" } }).agg((r) => ({ v: r.v.sum(), n: count() }))), ["at: DateTime('UTC')", "v: Nullable(Float64)", "n: Nullable(UInt64)"]);
  assert.deepEqual(schema(late.resample("5m", { on: "at", fill: { policy: "linear", stalenessCap: "15m" } }).agg(() => ({ n: count() }))), ["at: DateTime('UTC')", "n: Nullable(Float64)"]);
  const node = late.resample([1, "week"], { on: "at", tz: "Asia/Tokyo" }).agg(() => ({ n: count() })).toIR().root as unknown as { bucket: object; keys: unknown[]; dropNullKeys: boolean };
  assert.deepEqual(node.bucket, { on: { kind: "col", name: "at" }, every: { kind: "fixed", ns: "604800000000000" }, tz: "Asia/Tokyo", label: "left", fill: { policy: "none" } });
  assert.deepEqual([node.keys, node.dropNullKeys], [[], false]);
  // Day-or-larger steps require a timezone from the column or explicit tz option (S15).
  assert.equal(code(() => late.resample("1d", { on: "plain" })), "E-TYPE");
  assert.equal(code(() => late.resample("1mo", { on: "plain" })), "E-TYPE");
  assert.equal(code(() => late.resample("23h", { on: "plain" })), "no error");
  assert.equal(code(() => late.resample("1d", { on: "plain", tz: "UTC" })), "no error");
  assert.equal(code(() => late.resample("1y", { on: "at" })), "no error");
});

test("nanToNull, withRoles, expect, union, and latestBy preserve and derive expected output schemas", () => {
  const floats = tableRef("x", "f", { a: t.Float64, n: t.UInt8, b: t.Nullable(t.Float32), s: t.String });
  assert.deepEqual(schema(floats.nanToNull()), ["a: Nullable(Float64)", "n: UInt8", "b: Nullable(Float32)", "s: String"]);
  assert.deepEqual((floats.nanToNull().toIR().root as unknown as { exprs: unknown[] }).exprs, [
    ["a", { kind: "unary", op: "NAN_TO_NULL", arg: { kind: "col", name: "a" } }],
    ["b", { kind: "unary", op: "NAN_TO_NULL", arg: { kind: "col", name: "b" } }],
  ]);
  // Declared dimension values populate .is/.values suggestions on String columns only.
  const declared = floats.withRoles({ dimensions: [["s", { values: ["new", "filled"] }], ["n", { values: ["1"] }]] });
  assert.deepEqual(schema(declared), schema(floats));
  assert.equal(typeof (declared.c.s as unknown as { is: Record<string, { and?: unknown }> }).is["filled"]!.and, "function");
  assert.deepEqual(Object.keys((declared.c.s as unknown as { values: object }).values), ["new", "filled"]);
  assert.equal((declared.c.n as unknown as { is?: unknown }).is, undefined);
  assert.equal((floats.c.s as unknown as { is?: unknown }).is, undefined);
  assert.equal(code(() => declared.filter((r) => r.s.eq("anything else"))), "no error", "declared dimension values advise without rejecting (spec §4.2)");
  assert.deepEqual(schema(floats.expect(law.notNull("a")).union(floats).latestBy({ key: "s", orderBy: "n" })), schema(floats));
});

test("expression and reduction builders compute expected output types and grains", () => {
  const r = probe.c;
  const found = Object.fromEntries(
    Object.entries({
      "q.fillNull(0)": r.q.fillNull(0),
      "q.fillNull(q)": r.q.fillNull(r.q),
      "n.cast(Float64)": r.n.cast(t.Float64),
      "q.cast(Float32)": r.q.cast(t.Float32),
      "n.cast(Nullable(String))": r.n.cast(t.Nullable(t.String)),
      "s.as(UUID)": r.s.as(t.UUID),
      "n.floordiv(2)": r.n.floordiv(2),
      "x.floordiv(n)": r.x.floordiv(r.n),
      "x.isNaN()": r.x.isNaN(),
      "q.isNaN()": r.q.isNaN(),
      "x.nanToNull()": r.x.nanToNull(),
      "m.at(key)": r.m.at("key"),
      "s.first()": r.s.first(),
      "n.last()": r.n.last({ orderBy: "ts" }),
      "n.shift()": r.n.shift(),
      "n.diff()": r.n.diff(),
      "x.diff(2)": r.x.diff(2),
      "n.sum(minCount)": r.n.sum({ minCount: 1 }),
      "n.sumOrNull()": r.n.sumOrNull(),
      "n.sum()": r.n.sum(),
      "s.nunique(approx)": r.s.nunique({ approx: true }),
      "x.median(approx)": r.x.median({ approx: true }),
      "x.std()": r.x.std(),
      "n.var()": r.n.var(),
      "x.cov(n)": r.x.cov(r.n),
      "x.corr(n)": r.x.corr(r.n),
      "x.wavg(n)": r.x.wavg(r.n),
      "x.ewm()": r.x.ewm({ halflife: "1h" }),
      "count().distinct()": r.s.count().distinct(),
      "n.sum().cum()": r.n.sum().cum(),
      "x.mean().over()": r.x.mean().over(),
      "beta.over()": r.x.cov(r.n).div(r.n.var()).over({ by: "s" }),
      "when": when([[r.b, r.n]]),
      "when otherwise": when([[r.b, r.n]], 0),
      "when otherwise q": when([[r.b, r.x]], r.q),
      "ago": ago("1h"),
    }).map(([name, expr]) => [name, typed(expr)]),
  );
  assert.deepEqual(found, {
    "q.fillNull(0)": "row Float64",
    "q.fillNull(q)": "row Nullable(Float64)",
    "n.cast(Float64)": "row Float64",
    "q.cast(Float32)": "row Nullable(Float32)",
    "n.cast(Nullable(String))": "row Nullable(String)",
    "s.as(UUID)": "row UUID",
    "n.floordiv(2)": "row Nullable(UInt32)",
    "x.floordiv(n)": "row Nullable(Float64)",
    "x.isNaN()": "row Bool",
    "q.isNaN()": "row Nullable(Bool)",
    "x.nanToNull()": "row Nullable(Float64)",
    "m.at(key)": "row Nullable(UInt8)",
    "s.first()": "agg Nullable(String)",
    "n.last()": "agg Nullable(UInt32)",
    "n.shift()": "row Nullable(UInt32)",
    "n.diff()": "row Nullable(Int64)",
    "x.diff(2)": "row Nullable(Float64)",
    "n.sum(minCount)": "agg Nullable(UInt64)",
    "n.sumOrNull()": "agg Nullable(UInt64)",
    "n.sum()": "agg UInt64",
    "s.nunique(approx)": "agg UInt64",
    "x.median(approx)": "agg Nullable(Float64)",
    "x.std()": "agg Nullable(Float64)",
    "n.var()": "agg Nullable(Float64)",
    "x.cov(n)": "agg Nullable(Float64)",
    "x.corr(n)": "agg Nullable(Float64)",
    "x.wavg(n)": "agg Nullable(Float64)",
    "x.ewm()": "agg Nullable(Float64)",
    "count().distinct()": "agg UInt64",
    "n.sum().cum()": "row UInt64",
    "x.mean().over()": "row Nullable(Float64)",
    "beta.over()": "row Nullable(Float64)",
    "when": "row Nullable(UInt32)",
    "when otherwise": "row UInt32",
    "when otherwise q": "row Nullable(Float64)",
    "ago": "row DateTime64(9, 'UTC')",
  });
});

test("canonical normalization: explicit defaults, shorthand syntax, and equivalent durations produce identical plans and hashes (spec §3.1)", () => {
  const same: Record<string, (() => AnyFrame)[]> = {
    "resample step": [() => probe.resample("5m", { on: "ts" }).agg(() => ({ n: count() })), () => probe.resample([5, "minute"], { on: "ts", label: "left", fill: "none" }).agg(() => ({ n: count() })), () => probe.resample("300s", { on: "ts", by: [] }).agg(() => ({ n: count() }))],
    "resample fill": [() => probe.resample("5m", { on: "ts", fill: "locf" }).agg(() => ({ n: count() })), () => probe.resample("5m", { on: "ts", fill: { policy: "locf" } }).agg(() => ({ n: count() }))],
    "join defaults": [() => probe.join(other, { on: "n" }), () => probe.join(other, { on: ["n"], how: "inner", suffix: "_right", nullsEqual: false, expect: "m:m", validate: false, where: () => [] })],
    "asofJoin defaults": [
      () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "seq" }),
      () => probe.asofJoin(other, { on: [], time: ["ts", "ts"], how: "left", direction: "backward", allowExact: true, tieBreak: ["seq"], suffix: "_right" }),
    ],
    "expect laws ordering and dedup": [
      () => probe.expect(law.unique("n")).expect(law.notNull("s"), { check: true }).expect(law.causal()),
      () => probe.expect(law.causal({ granularity: "time" })).expect(law.unique("n")).expect(law.notNull("s"), { check: true }).expect(law.unique("n")),
    ],
    "withRoles field order": [() => probe.withRoles({ eventTime: "ts", entityKeys: ["s"] }), () => probe.withRoles({ entityKeys: ["s"], eventTime: "ts" })],
    "sample statistic ddof default": [() => probe.agg((r) => ({ v: r.x.std(), c: r.x.cov(r.n) })), () => probe.agg((r) => ({ v: r.x.std({ ddof: 1 }), c: r.x.cov(r.n, { ddof: 1 }) }))],
    "sumOrNull vs sum(minCount: 1)": [() => probe.agg((r) => ({ v: r.n.sumOrNull() })), () => probe.agg((r) => ({ v: r.n.sum({ minCount: 1 }) }))],
    "median vs quantile(0.5)": [() => probe.agg((r) => ({ v: r.x.median({ approx: true }) })), () => probe.agg((r) => ({ v: r.x.quantile(0.5, { approx: true }) }))],
    "ewm equivalent halflife": [() => probe.agg((r) => ({ v: r.x.ewm({ halflife: "90m" }) })), () => probe.agg((r) => ({ v: r.x.ewm({ halflife: [1.5, "hour"] }) }))],
    "shift defaults": [() => probe.assign((r) => ({ v: r.n.shift() })), () => probe.assign((r) => ({ v: r.n.shift(1, {}) })), () => probe.assign((r) => ({ v: r.n.shift(1, { by: [], orderBy: [] }) }))],
    "diff vs explicit sub/shift": [() => probe.assign((r) => ({ v: r.n.diff(2, { by: "s", orderBy: "ts" }) })), () => probe.assign((r) => ({ v: r.n.sub(r.n.shift(2, { by: ["s"], orderBy: [{ by: r.ts, dir: "asc", nulls: "last" }] })) }))],
    "window scope defaults": [() => probe.assign((r) => ({ v: r.n.sum().over({ by: "s" }), w: r.n.sum().cum() })), () => probe.assign((r) => ({ v: r.n.sum().over({ by: [r.s], support: "joint" }), w: r.n.sum().cum({ by: [], support: "joint" }) }))],
    "fillNull vs when(isNull)": [() => probe.select((r) => ({ v: r.q.fillNull(0) })), () => probe.select((r) => ({ v: when([[r.q.isNull(), lit(0, t.Float64)]], r.q) }))],
    "frame nanToNull vs assign": [() => probe.nanToNull(), () => probe.assign((r) => ({ x: r.x.nanToNull(), q: r.q.nanToNull() }))],
    "ago equivalent duration": [() => probe.filter((r) => r.ts.ge(ago("90m"))), () => probe.filter((r) => r.ts.ge(ago([1.5, "hour"])))],
    "latestBy defaults": [() => probe.latestBy({ key: "s", orderBy: "ts" }), () => probe.latestBy({ key: ["s"], orderBy: [{ by: probe.c.ts, dir: "asc", nulls: "first" }] })],
  };
  const texts = new Set<string>();
  for (const [what, ways] of Object.entries(same)) {
    const [first, ...rest] = ways.map((make) => bytes(make()));
    for (const text of rest) assert.equal(text, first, what);
    assert.equal(new Set(ways.map((make) => planHash(make().toIR()))).size, 1, what);
    texts.add(first!);
  }
  assert.equal(texts.size, Object.keys(same).length, "all canonical equivalence groups stay distinct from each other");
  // Semantically distinct key orders and law enforcement modes remain distinct plans (rule 2).
  assert.notEqual(bytes(probe.join(other, { on: ["n", "ts"] })), bytes(probe.join(other, { on: ["ts", "n"] })));
  assert.notEqual(bytes(probe.expect(law.unique("n", "s"))), bytes(probe.expect(law.unique("s", "n"))));
  assert.notEqual(bytes(probe.expect(law.unique("n"))), bytes(probe.expect(law.unique("n"), { assume: true })));
});

test("planHash incorporates both inputs of joins and unions and handles 20,000-node chains without stack overflow", () => {
  const left = probe.filter((r) => r.b);
  const one = left.join(other, { on: "n" });
  const two = left.join(other.filter((r) => r.seq.gt(1)), { on: "n" });
  assert.notEqual(planHash(one.toIR()), planHash(two.toIR()));
  assert.equal(planHash(one.toIR()), planHash(probe.filter((r) => r.b).join(other, { on: "n" }).toIR()));
  assert.notEqual(planHash(probe.union(left).toIR()), planHash(left.union(probe).toIR()));
  assert.equal(planHash(probe.union(left).limit(1).toIR()), planHash(loadPlan(bytes(probe.union(left).limit(1)), { mode: "safe" })));
  // Deep chains on both sides of a join hash and compile iteratively without exhausting the call stack.
  let deep = probe.select("n", "x");
  for (let i = 0; i < 20_000; i++) deep = deep.filter((r) => r.n.gt(i));
  assert.equal(planHash(deep.join(deep, { on: "n", how: "semi" }).toIR()).length, 32);
  assert.match((deep.join(deep, { on: "n", how: "semi" }) as unknown as { sql(): { sql: string } }).sql().sql, /^SELECT .* ALL INNER JOIN \(SELECT DISTINCT /);
});

// ---- builder validation errors ---------------------------------------------------------

test("builder argument and option validation rejects invalid inputs immediately with the expected error code", () => {
  const r = probe.c;
  const narrow = tableRef("x", "narrow", { s: t.UInt8, d: t.Date, plain: t.DateTime64(3) });
  const refusals: Record<string, [code: string, attempt: () => unknown]> = {
    "join: non-frame right argument": ["E-TYPE", () => probe.join({} as never, { on: "n" as never })],
    "join: empty on array": ["E-TYPE", () => probe.join(other, { on: [] })],
    "join: missing options": ["E-TYPE", () => (probe as unknown as { join(right: unknown): unknown }).join(other)],
    "join: key missing on left": ["E-NAME", () => probe.join(other, { on: "seq" as never })],
    "join: key missing on right": ["E-NAME", () => probe.join(other, { on: "s" as never })],
    "join: duplicate join key": ["E-DUPCOL", () => probe.join(other, { on: ["n", "n"] })],
    "join: incompatible key types": ["E-TYPE", () => probe.join(narrow, { on: "s" as never })],
    "join: unknown join kind": ["E-TYPE", () => probe.join(other, { on: "n", how: "outer" as never })],
    "join: empty suffix causing column collision (S9)": ["E-DUPCOL", () => probe.join(other, { on: "n", suffix: "" })],
    "join: non-string suffix": ["E-TYPE", () => probe.join(other, { on: "n", suffix: 2 as never })],
    "join: non-boolean where predicate": ["E-TYPE", () => probe.join(other, { on: "n", where: (l) => l.x as never })],
    "join: aggregate expression in where": ["E-COMBO", () => probe.join(other, { on: "n", where: (l) => l.b.sum() as never })],
    "join: non-function where argument": ["E-TYPE", () => probe.join(other, { on: "n", where: r.b as never })],
    "join: unknown expect cardinality": ["E-TYPE", () => probe.join(other, { on: "n", expect: "1:n" as never })],
    "join: non-boolean validate flag": ["E-TYPE", () => probe.join(other, { on: "n", validate: "yes" as never })],
    "join: conflicting bindings for shared parameter": ["E-PARAM", () => probe.filter((row) => row.n.gt(param("p"))).bind({ p: 1 }).join(other.filter((row) => row.n.gt(param("p"))).bind({ p: 2 }), { on: "n" })],
    "asofJoin: missing tieBreak": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"] } as never)],
    "asofJoin: tieBreak missing on right": ["E-NAME", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "s" as never })],
    "asofJoin: missing time pair without eventTime role": ["E-ROLE", () => probe.asofJoin(other, { tieBreak: "unique" })],
    "asofJoin: invalid time tuple length": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts"] as never, tieBreak: "unique" })],
    "asofJoin: non-time column in time pair": ["E-TYPE", () => probe.asofJoin(other, { time: ["s" as never, "ts"], tieBreak: "unique" })],
    "asofJoin: right time column missing": ["E-NAME", () => probe.asofJoin(other, { time: ["ts", "d" as never], tieBreak: "unique" })],
    "asofJoin: Date paired with DateTime (S27)": ["E-TYPE", () => probe.asofJoin(other, { time: ["d", "ts"], tieBreak: ["seq"] })],
    "asofJoin: calendar duration tolerance": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", tolerance: "1mo" as never })],
    "asofJoin: semi join kind": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", how: "semi" as never })],
    "asofJoin: reserved prefix in validateMatch.as": ["E-NAME", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (row) => row.x.gt(0), as: "_chdf_seen" } })],
    "asofJoin: validateMatch.as collides with output column": ["E-DUPCOL", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (row) => row.x.gt(0), as: "seq" } })],
    "asofJoin: non-boolean validateMatch.valid": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (row) => row.x as never, as: "status" } })],
    "union: mismatched column sets": ["E-TYPE", () => probe.union(other as never)],
    "union: same names with different types": ["E-TYPE", () => probe.select("n").union(probe.select((row) => ({ n: row.x })) as never)],
    "union: mismatched nullability": ["E-TYPE", () => probe.select("x").union(probe.select((row) => ({ x: row.q })) as never)],
    "union: non-frame argument": ["E-TYPE", () => probe.union({} as never)],
    "latestBy: empty key": ["E-TYPE", () => probe.latestBy({ key: [], orderBy: "ts" })],
    "latestBy: unknown key column": ["E-NAME", () => probe.latestBy({ key: "z" as never, orderBy: "ts" })],
    "latestBy: empty orderBy": ["E-TYPE", () => probe.latestBy({ key: "s", orderBy: [] })],
    "latestBy: unknown orderBy column": ["E-NAME", () => probe.latestBy({ key: "s", orderBy: "z" })],
    "latestBy: aggregate expression in orderBy": ["E-COMBO", () => probe.latestBy({ key: "s", orderBy: r.n.sum() as never })],
    "resample: invalid duration string": ["E-TYPE", () => probe.resample("5 minutes" as never, { on: "ts" })],
    "resample: zero duration": ["E-TYPE", () => probe.resample("0s", { on: "ts" })],
    "resample: unknown time column": ["E-NAME", () => probe.resample("5m", { on: "z" as never })],
    "resample: non-time column": ["E-TYPE", () => probe.resample("5m", { on: "s" as never })],
    "resample: non-numeric measure with zero fill": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: "zero" }).agg((row) => ({ s: row.s.max() }))],
    "resample: non-numeric measure with linear fill": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: "linear" }).agg((row) => ({ s: row.s.max() }))],
    "resample: invalid timezone string": ["E-TYPE", () => probe.resample("5m", { on: "ts", tz: "UTC'); --" })],
    "resample: bucket column repeated in by": ["E-DUPCOL", () => probe.resample("5m", { on: "ts", by: ["ts"] }).agg(() => ({ n: count() }))],
    "resample: measure colliding with bucket column": ["E-DUPCOL", () => probe.resample("5m", { on: "ts" }).agg(() => ({ ts: count() }))],
    "resample: unknown fill policy": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: "back" as never })],
    "resample: stalenessCap with fill policy none": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: { policy: "none", stalenessCap: "1h" } as never })],
    "resample: calendar duration stalenessCap": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: { policy: "locf", stalenessCap: "1mo" as never } })],
    "resample: invalid label side": ["E-TYPE", () => probe.resample("5m", { on: "ts", label: "centre" as never })],
    "resample: non-aggregate measure": ["E-COMBO", () => probe.resample("5m", { on: "ts" }).agg((row) => ({ n: row.n as never }))],
    "expect: non-law argument": ["E-TYPE", () => probe.expect({} as never)],
    "expect: unknown law kind": ["E-TYPE", () => probe.expect({ law: { kind: "sorted", keys: ["n"] } } as never)],
    "expect: unknown column": ["E-NAME", () => probe.expect(law.unique("z" as never))],
    "expect: law with empty columns": ["E-TYPE", () => probe.expect({ law: { kind: "notNull", columns: [] } } as never)],
    "expect: both check and assume": ["E-TYPE", () => probe.expect(law.notNull("n"), { check: true, assume: true } as never)],
    "law.unique: missing columns": ["E-TYPE", () => (law.unique as unknown as () => unknown)()],
    "law.causal: invalid granularity": ["E-TYPE", () => law.causal({ granularity: "row" as never })],
    "withRoles: empty roles object": ["E-TYPE", () => probe.withRoles({})],
    "withRoles: non-object argument": ["E-TYPE", () => probe.withRoles("ts" as never)],
    "withRoles: unknown role key": ["E-TYPE", () => probe.withRoles({ primaryKey: ["n"] } as never)],
    "withRoles: unknown eventTime column": ["E-NAME", () => probe.withRoles({ eventTime: "z" as never })],
    "withRoles: unknown dimension column": ["E-NAME", () => probe.withRoles({ dimensions: [["z" as never, {}]] })],
    "withRoles: unknown ratio denominator": ["E-NAME", () => probe.withRoles({ measures: [["x", { kind: "ratio", numerator: "x", denominator: "z" as never }]] })],
    "withRoles: unknown measure kind": ["E-TYPE", () => probe.withRoles({ measures: [["x", { kind: "ordinal" } as never]] })],
    "withRoles: non-canonical assumedLag": ["E-TYPE", () => probe.withRoles({ assumedLag: "1h" as never })],
    "nanToNull: integer receiver": ["E-TYPE", () => (r.n as unknown as { nanToNull(): unknown }).nanToNull()],
    "isNaN: string receiver": ["E-TYPE", () => (r.s as unknown as { isNaN(): unknown }).isNaN()],
    "fillNull: mismatched fallback type": ["E-TYPE", () => r.q.fillNull(r.s as never)],
    "fillNull: out-of-range fallback literal": ["E-TYPE", () => r.n.fillNull(-1)],
    "fillNull: null fallback": ["E-TYPE", () => r.q.fillNull(null as never)],
    "cast: string instead of TypeSpec": ["E-TYPE", () => r.n.cast("Float64" as never)],
    "as: invalid TypeSpec": ["E-TYPE", () => r.n.as({} as never)],
    "floordiv: string divisor": ["E-TYPE", () => r.n.floordiv(r.s as never)],
    "at: array receiver": ["E-TYPE", () => (r.a as unknown as { at(key: string): unknown }).at("k")],
    "at: wrong key type": ["E-TYPE", () => r.m.at(1 as never)],
    "shift: fractional offset": ["E-TYPE", () => r.n.shift(0.5)],
    "shift: aggregate receiver": ["E-COMBO", () => (r.n.sum() as unknown as { shift(): unknown }).shift()],
    "shift: aggregate orderBy": ["E-COMBO", () => r.n.shift(1, { orderBy: r.n.sum() as never })],
    "first: invalid collate name (L8)": ["E-TYPE", () => r.n.first({ orderBy: [{ by: "s", collate: "en'; DROP TABLE x;--" }] })],
    "sortBy: collate on non-String key": ["E-TYPE", () => probe.sortBy({ by: "n", collate: "en" })],
    "orderBy: invalid direction": ["E-TYPE", () => r.n.first({ orderBy: [{ by: "s", dir: "down" as never }] })],
    "sum: negative minCount": ["E-TYPE", () => r.n.sum({ minCount: -1 })],
    "std: string receiver": ["E-TYPE", () => (r.s as unknown as { std(): unknown }).std()],
    "std: invalid ddof": ["E-TYPE", () => r.x.std({ ddof: 2 as never })],
    "cov: string second argument": ["E-TYPE", () => r.x.cov(r.s as never)],
    "cov: missing second argument": ["E-TYPE", () => (r.x as unknown as { cov(): unknown }).cov()],
    "cov: aggregate second argument": ["E-COMBO", () => r.x.cov(r.n.sum() as never)],
    "cov: aggregate receiver": ["E-COMBO", () => (r.x.sum() as unknown as { cov(other: unknown): unknown }).cov(r.n)],
    // Issue #32 (decisions/0045): Decimal wavg requires Decimal or integer weights.
    "wavg: Decimal weighted by Float64 (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(18, 4), w: t.UInt8 }).c.p.wavg(r.x)],
    "wavg: Decimal under distinct()": ["E-CAPABILITY", () => tableRef("x", "dec", { p: t.Decimal(18, 4), w: t.UInt8 }).agg((d) => ({ v: d.p.wavg(d.w).distinct() }))],
    "wavg: Decimal scale sum exceeding 38 (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(38, 20), w: t.Decimal(38, 20) }).agg((d) => ({ v: d.p.wavg(d.w) }))],
    "mul: Decimal scale sum exceeding 38 (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(38, 20) }).select((d) => ({ v: d.p.mul(d.p) }))],
    "mul: Decimal scale sum exceeding 76 (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(76, 40) }).select((d) => ({ v: d.p.mul(d.p) }))],
    "add: fractional JS number with Decimal (S23)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(18, 4) }).select((d) => ({ v: d.p.add(1.5) }))],
    "ewm: missing halflife": ["E-TYPE", () => r.x.ewm({} as never)],
    "ewm: calendar duration halflife": ["E-TYPE", () => r.x.ewm({ halflife: "1mo" as never })],
    "ewm: zero-row halflife": ["E-TYPE", () => r.x.ewm({ halflife: { rows: 0 } })],
    "distinct: on row expression": ["E-COMBO", () => (r.n as unknown as { distinct(): unknown }).distinct()],
    "distinct: on composite aggregate": ["E-COMBO", () => (r.n.sum().add(r.n.sum()) as unknown as { distinct(): unknown }).distinct()],
    "over: on row expression": ["E-COMBO", () => (r.n as unknown as { over(): unknown }).over()],
    "over: nested window": ["E-COMBO", () => (r.n.sum().over() as unknown as { over(): unknown }).over()],
    "over: invalid support value": ["E-TYPE", () => r.n.sum().over({ support: "any" as never })],
    "window mixed with aggregate (spec §5.3)": ["E-COMBO", () => r.n.sum().over().add(r.n.sum() as never)],
    "window used as aggregate measure": ["E-COMBO", () => probe.agg((row) => ({ v: row.n.sum().over() as never }))],
    "when: empty branches": ["E-TYPE", () => when([])],
    "when: non-array branches": ["E-TYPE", () => when(r.b as never)],
    "when: mismatched branch result types": ["E-TYPE", () => when([[r.b, r.n], [r.b, r.s as never]])],
    "when: lossy Int64 + Float64 branches": ["E-TYPE", () => when([[r.b, lit(1n, t.Int64)], [r.b, r.x as never]])],
    "when: lossy Decimal + Float64 branches": ["E-TYPE", () => when([[r.b, tableRef("x", "dec", { p: t.Decimal(18, 4) }).c.p], [r.b, r.x as never]])],
    "when: all-null branches and otherwise": ["E-TYPE", () => when([[r.b, null as never]], null as never)],
    "when: all-untyped-param branches": ["E-PARAM", () => when([[r.b, param("a") as never]], param("b") as never)],
    "when: empty-array-only branches": ["E-TYPE", () => when([[r.b, [] as never]], [] as never)],
    "when: nullable Array branch (S8)": ["E-TYPE", () => when([[r.b, null as never]], tableRef("x", "a", { tags: t.Array(t.String) }).c.tags)],
    "when: mismatched otherwise type": ["E-TYPE", () => when([[r.b, r.n]], r.s as never)],
    "when: non-boolean branch condition": ["E-TYPE", () => when([[r.n as never, r.n]])],
    "when: aggregate expression in branch": ["E-COMBO", () => when([[r.b, r.n.sum() as never]])],
    "ago: calendar duration": ["E-TYPE", () => ago("1mo" as never)],
    "ago: missing argument": ["E-TYPE", () => (ago as unknown as () => unknown)()],
    "ago: compared to Date (S27)": ["E-TYPE", () => r.d.inRange(ago("7d") as never, "2026-10-05")],
    "Date compared to DateTime (S27)": ["E-TYPE", () => r.d.le(r.ts as never)],
    "NaN in equality comparison (S27)": ["E-TYPE", () => r.x.eq(NaN)],
    "NaN in between bound (S27)": ["E-TYPE", () => r.q.between(0, NaN)],
    "NaN in isIn list (S27)": ["E-TYPE", () => r.x.isIn([1, NaN])],
    "NaN literal on left of ne (S27)": ["E-TYPE", () => lit(NaN, t.Float64).ne(r.x)],
    "NaN bound to scalar param (S27)": ["E-TYPE", () => probe.filter((row) => row.x.lt(param("p"))).bind({ p: NaN }).sql()],
    "NaN bound to array param (S27)": ["E-TYPE", () => probe.filter((row) => row.x.isIn(param("p"))).bind({ p: [NaN] }).sql()],
    "lt on Enum": ["E-TYPE", () => (r.e as unknown as { lt(other: unknown): unknown }).lt("up")],
    "min on Enum (S2)": ["E-TYPE", () => (r.e as unknown as { min(): unknown }).min()],
    "max on Bool": ["E-TYPE", () => (r.b as unknown as { max(): unknown }).max()],
    "lt on UUID (S2)": ["E-TYPE", () => (tableRef("x", "ids", { u: t.UUID }).c.u as unknown as { lt(other: unknown): unknown }).lt("61f0c404-5cb3-11e7-907b-a6006ad3dba0")],
    "max on IPv6 (S2)": ["E-TYPE", () => (tableRef("x", "ips", { ip: t.IPv6 }).c.ip as unknown as { max(): unknown }).max()],
    "Decimal compared to Float64 (S27)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(18, 4), f: t.Float64 }).c.p.eq(probe.c.x as never)],
    "ago: zero duration": ["E-TYPE", () => ago("0s")],
    // Issue #114 (decisions/0037).
    "mod: mismatched integer width (S14)": ["E-TYPE", () => r.n.mod(r.n.widen() as never)],
    "mod: integer divided by Float64": ["E-TYPE", () => r.n.mod(r.x as never)],
    "floordiv: mismatched integer width (S14)": ["E-TYPE", () => r.n.floordiv(r.n.add(1) as never)],
    "mod: fractional literal on integer (S23)": ["E-TYPE", () => r.n.mod(1.5)],
    "mod: string divisor": ["E-TYPE", () => r.x.mod(r.s as never)],
    "pctChange: string receiver": ["E-TYPE", () => (r.s as unknown as { pctChange(): unknown }).pctChange()],
    "roll: both window and rows": ["E-TYPE", () => r.n.sum().roll({ window: "1h", on: "ts", rows: 2 } as never)],
    "roll: empty options": ["E-TYPE", () => r.n.sum().roll({} as never)],
    "roll: zero rows": ["E-TYPE", () => r.n.sum().roll({ rows: 0 })],
    "roll: calendar duration window": ["E-TYPE", () => r.n.sum().roll({ window: "1mo" as never, on: "ts" })],
    "roll: negative minPeriods": ["E-TYPE", () => r.n.sum().roll({ rows: 2, minPeriods: -1 })],
    "roll: invalid closed option": ["E-TYPE", () => r.n.sum().roll({ window: "1h", on: "ts", closed: "left" as never })],
    "roll: on row expression": ["E-COMBO", () => (r.n as unknown as { roll(options: unknown): unknown }).roll({ rows: 2 })],
    "str.slice: 0 start index": ["E-TYPE", () => r.s.str.slice(0)],
    "str.slice: negative length": ["E-TYPE", () => r.s.str.slice(1, -1)],
    "str.slice: fractional start": ["E-TYPE", () => r.s.str.slice(1.5)],
    "bytes.slice: 0 start index": ["E-TYPE", () => r.s.bytes.slice(0, 1)],
    "str.contains: non-string pattern": ["E-TYPE", () => r.s.str.contains(1 as never)],
    "str: on integer column": ["E-TYPE", () => (r.n as unknown as { str: { len(): unknown } }).str.len()],
    "str: on aggregate expression": ["E-COMBO", () => (r.s.max() as unknown as { str: { len(): unknown } }).str.len()],
    "dt.year: timezone-less DateTime without tz (S15)": ["E-TYPE", () => narrow.c.plain.dt.year()],
    "dt.hour: invalid timezone": ["E-TYPE", () => r.ts.dt.hour({ tz: "UTC'); --" })],
    // Untyped callers are rejected at runtime for Date-only restrictions (decisions/0037).
    "dt.year: tz option on Date": ["E-TYPE", () => (r.d.dt as unknown as { year(options: object): unknown }).year({ tz: "UTC" })],
    "dt.hour: on Date": ["E-TYPE", () => (r.d.dt as unknown as { hour(): unknown }).hour()],
    "dt.minute: on Date": ["E-TYPE", () => (r.d.dt as unknown as { minute(): unknown }).minute()],
    "dt.second: on Date": ["E-TYPE", () => (r.d.dt as unknown as { second(): unknown }).second()],
    "dt.floor: day step on timezone-less DateTime (S15)": ["E-TYPE", () => narrow.c.plain.dt.floor("1d")],
    "dt.floor: invalid duration": ["E-TYPE", () => r.ts.dt.floor("hourly" as never)],
    "dt: on string column": ["E-TYPE", () => (r.s as unknown as { dt: { year(): unknown } }).dt.year()],
    "plus: calendar duration on timezone-less DateTime (S15)": ["E-TYPE", () => narrow.c.plain.plus("1mo")],
    "plus: sub-day duration on Date": ["E-TYPE", () => r.d.plus("1h")],
    "minus: non-whole-day duration on Date": ["E-TYPE", () => r.d.minus("36h")],
    "plus: non-duration argument": ["E-TYPE", () => r.ts.plus(5 as never)],
    "plus: on integer column": ["E-TYPE", () => (r.n as unknown as { plus(length: string): unknown }).plus("1h")],
    "arr.at: fractional index": ["E-TYPE", () => r.a.arr.at(0.5)],
    "arr.contains: out-of-range element literal": ["E-TYPE", () => r.a.arr.contains(256)],
    "arr.map: non-function callback": ["E-TYPE", () => r.a.arr.map(1 as never)],
    "arr.map: callback returning aggregate": ["E-COMBO", () => r.a.arr.map((item) => item.sum() as never)],
    "arr.filter: callback returning non-boolean": ["E-TYPE", () => r.a.arr.filter((item) => item as never)],
    "arr: on map column": ["E-TYPE", () => (r.m as unknown as { arr: { len(): unknown } }).arr.len()],
    "keys: on array column": ["E-TYPE", () => (r.a as unknown as { keys(): unknown }).keys()],
    "last: calendar duration": ["E-TYPE", () => probe.last("1mo" as never, { on: "ts" })],
    "last: unknown column": ["E-NAME", () => probe.last("1h", { on: "z" as never })],
    "last: non-time column": ["E-TYPE", () => probe.last("1h", { on: "s" as never })],
    "cached: calendar ttl": ["E-TYPE", () => probe.cached("1mo" as never)],
    "cached: missing ttl": ["E-TYPE", () => (probe as unknown as { cached(): unknown }).cached()],
    "cached: calendar quantize grid": ["E-TYPE", () => probe.cached("1m", { quantize: "1mo" as never })],
  };
  assert.deepEqual(Object.fromEntries(Object.entries(refusals).map(([what, [, attempt]]) => [what, code(attempt)])), Object.fromEntries(Object.entries(refusals).map(([what, [wanted]]) => [what, wanted])));
});

test("issue #114: built-in, rolling, mod, and pctChange builders emit expected IR nodes, types, and grains (decisions/0037)", () => {
  const r = probe.c;
  const plain = tableRef("x", "p", { at: t.DateTime(), d32: t.Date32, at9: t.Nullable(t.DateTime64(9, "Asia/Tokyo")) }).c;
  const found = Object.fromEntries(
    Object.entries({
      "n.mod(3)": r.n.mod(3),
      "x.mod(n)": r.x.mod(r.n),
      "x.pctChange()": r.x.pctChange(),
      "n.pctChange()": r.n.pctChange(),
      "n.sum().roll(rows)": r.n.sum().roll({ rows: 2 }),
      "x.mean().roll(time)": r.x.mean().roll({ window: "1h", on: "ts" }),
      "s.str.len()": r.s.str.len(),
      "s.str.upper()": r.s.str.upper(),
      "s.str.slice(1)": r.s.str.slice(1),
      "s.str.like()": r.s.str.like("a%"),
      "s.bytes.len()": r.s.bytes.len(),
      "ts.dt.floor(1h)": r.ts.dt.floor("1h"),
      "at9.dt.floor(1d)": plain.at9.dt.floor("1d"),
      "ts.dt.year()": r.ts.dt.year(),
      "d.dt.year()": r.d.dt.year(),
      "at.dt.minute()": plain.at.dt.minute(),
      "at.dt.hour(tz)": plain.at.dt.hour({ tz: "UTC" }),
      "at.plus(1s)": plain.at.plus("1s"),
      "at.plus(5ms)": plain.at.plus("5ms"),
      "at.plus(1.5s)": plain.at.plus("1.5s"),
      "ts.plus(1ns)": r.ts.plus("1ns"),
      "ts.minus(1mo)": r.ts.minus("1mo"),
      "at9.plus(1y)": plain.at9.plus("1y"),
      "d.plus(3d)": r.d.plus("3d"),
      "d32.minus(1q)": plain.d32.minus("1q"),
      "a.arr.len()": r.a.arr.len(),
      "a.arr.at(1)": r.a.arr.at(1),
      "a.arr.contains(1)": r.a.arr.contains(1),
      "a.arr.map(add)": r.a.arr.map((item) => item.add(1)),
      "a.arr.map(fillNull)": r.a.arr.map((item) => when([[item.gt(1), item]])),
      "a.arr.filter()": r.a.arr.filter((item) => item.gt(1)),
      "m.keys()": r.m.keys(),
    }).map(([name, expr]) => [name, typed(expr)]),
  );
  assert.deepEqual(found, {
    "n.mod(3)": "row Nullable(UInt32)",
    "x.mod(n)": "row Nullable(Float64)",
    "x.pctChange()": "row Nullable(Float64)",
    "n.pctChange()": "row Nullable(Float64)",
    "n.sum().roll(rows)": "row Nullable(UInt64)",
    "x.mean().roll(time)": "row Nullable(Float64)",
    "s.str.len()": "row UInt64",
    "s.str.upper()": "row String",
    "s.str.slice(1)": "row String",
    "s.str.like()": "row Bool",
    "s.bytes.len()": "row UInt64",
    "ts.dt.floor(1h)": "row DateTime64(3, 'UTC')",
    "at9.dt.floor(1d)": "row Nullable(DateTime64(9, 'Asia/Tokyo'))",
    "ts.dt.year()": "row UInt16",
    "d.dt.year()": "row UInt16",
    "at.dt.minute()": "row UInt8",
    "at.dt.hour(tz)": "row UInt8",
    "at.plus(1s)": "row DateTime",
    "at.plus(5ms)": "row DateTime64(3)",
    "at.plus(1.5s)": "row DateTime64(1)",
    "ts.plus(1ns)": "row DateTime64(9, 'UTC')",
    "ts.minus(1mo)": "row DateTime64(3, 'UTC')",
    "at9.plus(1y)": "row Nullable(DateTime64(9, 'Asia/Tokyo'))",
    "d.plus(3d)": "row Date",
    "d32.minus(1q)": "row Date32",
    "a.arr.len()": "row UInt64",
    "a.arr.at(1)": "row Nullable(UInt8)",
    "a.arr.contains(1)": "row Bool",
    "a.arr.map(add)": "row Array(UInt16)",
    "a.arr.map(fillNull)": "row Array(Nullable(UInt8))",
    "a.arr.filter()": "row Array(UInt8)",
    "m.keys()": "row Array(String)",
  });
  const exprOf = (frame: AnyFrame): unknown => (JSON.parse(bytes(frame)) as { root: { exprs: [string, unknown][] } }).root.exprs[0]![1];
  const col = (name: string): Json => ({ kind: "col", name });
  const lit = (type: string, value: string): Json => ({ kind: "lit", type, value });
  // Built-ins serialize with chdf's logical name, receiver + literal args in `args`, and structured options in `options`.
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.s.str.slice(2, 3) }))), { kind: "builtin", name: "str.slice", args: [col("s"), lit("Int64", "2"), lit("Int64", "3")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.s.str.contains("é") }))), { kind: "builtin", name: "str.contains", args: [col("s"), lit("String", "é")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.a.arr.at(-1) }))), { kind: "builtin", name: "arr.at", args: [col("a"), lit("Int64", "-1")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.a.arr.contains(3) }))), { kind: "builtin", name: "arr.contains", args: [col("a"), lit("UInt8", "3")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.ts.dt.floor("1d", { tz: "UTC" }) }))), { kind: "builtin", name: "dt.floor", args: [col("ts")], options: { every: { kind: "fixed", ns: "86400000000000" }, tz: "UTC" } });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.ts.dt.year() }))), { kind: "builtin", name: "dt.year", args: [col("ts")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.d.plus("1q") }))), { kind: "builtin", name: "plus", args: [col("d")], options: { length: { kind: "calendar", months: 3 } } });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.m.keys() }))), { kind: "builtin", name: "keys", args: [col("m")], options: {} });
  // mod lowers to the MOD_OR_NULL binary operator.
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.n.mod(3) }))), { kind: "bin", op: "MOD_OR_NULL", lhs: col("n"), rhs: lit("UInt32", "3") });
  // pctChange desugars to (x - shift(x)) / shift(x).
  const prev = { kind: "shift", arg: col("x"), n: 1, by: [], orderBy: [] };
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.x.pctChange() }))), { kind: "bin", op: "DIV", lhs: { kind: "bin", op: "SUB", lhs: col("x"), rhs: prev }, rhs: prev });
  // roll defaults minPeriods to 0 and closed to "right".
  const sum = { kind: "agg", kernel: "sum", args: [col("n")], options: {}, where: null, distinct: false };
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.n.sum().roll({ window: "1h", on: "ts" }) }))), {
    kind: "window",
    body: sum,
    scope: { kind: "roll", by: [], frame: { kind: "time", on: col("ts"), length: { kind: "fixed", ns: "3600000000000" }, closed: "right" }, minPeriods: 0, support: "joint" },
  });
  assert.deepEqual((exprOf(probe.select((row) => ({ v: row.n.sum().roll({ rows: 5 }) }))) as { scope: unknown }).scope, { kind: "roll", by: [], frame: { kind: "rows", orderBy: [], n: 5 }, minPeriods: 0, support: "joint" });
});

test("issue #114: last() desugars to a half-open relativeTime filter and allows zero duration only in relativeTime (decisions/0037)", () => {
  const last = JSON.parse(bytes(probe.last("1h", { on: "ts" }))) as { root: { kind: string; predicates: unknown[] } };
  const relative = (ns: string): Json => ({ kind: "relativeTime", back: { kind: "fixed", ns } });
  assert.deepEqual(last.root.predicates, [{ kind: "bin", op: "AND", lhs: { kind: "bin", op: "GTE", lhs: { kind: "col", name: "ts" }, rhs: relative("3600000000000") }, rhs: { kind: "bin", op: "LT", lhs: { kind: "col", name: "ts" }, rhs: relative("0") } }]);
  // Equivalent to inRange(ago("1h"), NOW).
  assert.equal(bytes(probe.last("60m", { on: "ts" })), bytes(probe.filter((r) => r.ts.inRange(ago("1h"), NOW as never))));
  // loadPlan permits zero duration in relativeTime only, rejecting zero in windows, grids, steps, and plus (L11).
  assert.equal(outcome(JSON.parse(bytes(probe.last("1h", { on: "ts" })))), "no error");
  assert.equal(outcome(JSON.parse(bytes(probe.filter((r) => r.ts.ge(ago("1h")))).replace('"3600000000000"', '"0"'))), "no error");
  for (const [what, make, from] of [
    ["rolling window", more["windows with everything said"]!, '"ns":"5400000000000"'],
    ["cached quantize grid", uses["Frame.cached"]!, '"ns":"60000000000"'],
    ["resample step", uses["Frame.resample"]!, '"ns":"300000000000"'],
    ["plus offset", uses["TimeAccessors.plus"]!, '"ns":"5000000"'],
  ] as const) {
    const text = bytes(make());
    assert.ok(text.includes(from), what);
    assert.equal(outcome(JSON.parse(text.replace(from, '"ns":"0"'))), "E-IR", `zero duration in ${what}`);
  }
});

test("issue #114: cached() records the effective quantize grid on the plan and preserves it across downstream verbs and joins (decisions/0037)", () => {
  const grid = (frame: AnyFrame): unknown => (frame.toIR() as { quantize?: unknown }).quantize;
  const fixed = (ns: string): Json => ({ kind: "fixed", ns });
  const buckets = (every: "5m" | "1mo") => probe.resample(every, { on: "ts", tz: "UTC" }).agg(() => ({ rows: count() }));
  assert.equal(grid(probe), undefined);
  assert.equal(grid(buckets("5m")), undefined);
  assert.deepEqual(grid(probe.cached("1m")), fixed("60000000000"), "without resample, defaults to ttl");
  assert.deepEqual(grid(probe.cached("10m").resample("5m", { on: "ts" }).agg(() => ({ rows: count() }))), fixed("300000000000"), "smaller resample step wins over ttl");
  assert.deepEqual(grid(buckets("5m").cached("1m")), fixed("60000000000"), "smaller ttl wins even when cached() comes after resample()");
  assert.deepEqual(grid(buckets("1mo").cached("1h")), fixed("3600000000000"), "calendar step falls back to ttl");
  assert.deepEqual(grid(buckets("5m").cached("1h", { quantize: "1s" })), fixed("1000000000"), "explicit quantize overrides step and ttl");
  // Outermost resample determines the step when resamples are nested.
  const twice = probe.resample("1m", { on: "ts" }).agg((r) => ({ n: r.n.sum() })).resample("1h", { on: "ts" }).agg((r) => ({ n: r.n.sum() }));
  assert.deepEqual(grid(twice.cached("1d")), fixed("3600000000000"));
  // Quantize propagates through downstream verbs, later cached() overrides earlier, and joins inherit right-side caching.
  assert.deepEqual(grid(probe.cached("1m").filter((r) => r.b).limit(5)), fixed("60000000000"));
  assert.deepEqual(grid(probe.cached("1m").cached("2m")), fixed("120000000000"));
  assert.deepEqual(grid(probe.join(other.cached("1m"), { on: "n" })), fixed("60000000000"));
  assert.deepEqual(grid(probe.cached("2m").join(other.cached("1m"), { on: "n" })), fixed("120000000000"));
  assert.equal(probe.cached("1m").c, probe.c, "preserves column namespace identity (spec §5.1)");
  // Quantize round-trips through loadPlan, enters planHash, and survives catalog.frame().
  const plan = probe.cached("1m").toIR();
  assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan));
  assert.notEqual(planHash(plan), planHash(probe.toIR()), "quantize is included in planHash");
  const kept = (model as unknown as { frame(plan: unknown): AnyFrame }).frame({ ...model.db.probe.listed.cached("90s").toIR() });
  assert.deepEqual(grid(kept), fixed("90000000000"));
  assert.equal((model.db.probe.listed.cached("90s") as unknown as { sql(): { planHash: string } }).sql().planHash, planHash(model.db.probe.listed.cached("90s").toIR()), "sql().planHash matches final planHash");
});

test("L11 [fixture]: lambda parameters use deterministic depth-indexed names, reject escaped variables, and enforce scope in loadPlan (decisions/0037)", () => {
  const r = probe.c;
  const lambdas: string[] = [];
  const visit = (frame: AnyFrame): string[] => {
    lambdas.length = 0;
    everyNode(JSON.parse(bytes(frame)), (node) => void (node["kind"] === "lambda" && lambdas.push(`${(node["params"] as string[]).join()}`)));
    return [...lambdas];
  };
  // Nested lambdas increment depth (v0, v1); sibling lambdas both start at v0.
  const nested = probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => y.add(x))) }));
  assert.deepEqual(visit(nested), ["v0", "v1"]);
  const sideBySide = probe.select((row) => ({ v: row.a.arr.map((x) => x.add(1)), w: row.a.arr.filter((x) => x.gt(1)) }));
  assert.deepEqual(visit(sideBySide), ["v0", "v0"]);
  assert.equal(bytes(nested), bytes(probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => y.add(x))) }))));
  // Three levels of nesting produce v0, v1, v2.
  assert.deepEqual(visit(probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => row.a.arr.filter((z) => z.gt(x).and(z.gt(y))).arr.len())) }))), ["v0", "v1", "v2"]);
  // Escaped lambda variables fail with E-TYPE when used in another lambda.
  let leaked: unknown;
  r.a.arr.map((x) => ((leaked = x), x));
  assert.equal(code(() => r.a.arr.map(() => leaked as never)), "E-TYPE");
  assert.equal(code(() => r.a.arr.map((x) => r.a.arr.map(() => leaked as never).arr.len().add(x.widen()))), "E-TYPE");
  // Parameter names depend on final AST nesting depth, not construction order (decision 0025).
  const loads = (frame: AnyFrame): string[] => {
    const plan = frame.toIR();
    const back = loadPlan(canonicalize(plan), { mode: "safe" });
    assert.equal(canonicalize(back), canonicalize(plan));
    assert.equal(planHash(back), planHash(plan));
    return visit(frame);
  };
  const lifted = probe.select((row) => {
    const doubled = row.a.arr.map((y) => y.mul(2));
    return { v: row.a.arr.map((x) => x.add(doubled.arr.len())), w: doubled };
  });
  assert.deepEqual(loads(lifted), ["v0", "v1", "v0"], "lifted lambda becomes v1 when nested and stays v0 standalone");
  let inside: unknown;
  r.a.arr.map((x) => ((inside = r.a.arr.map((y) => y.add(1))), x));
  assert.deepEqual(loads(probe.select(() => ({ w: inside as typeof r.a }))), ["v0"]);
  // Re-running closed() on already-closed IR nodes is a no-op returning the same reference.
  for (const frame of [lifted, probe.select(() => ({ w: inside as typeof r.a }))]) {
    for (const [, written] of (frame.toIR().root as unknown as { exprs: [string, never][] }).exprs) assert.equal(closed(written, "again"), written);
  }
  // Three levels deep with lifted inner lambdas stays deterministic across rebuilds.
  const deep = () =>
    probe.select((row) => {
      const inner = row.a.arr.filter((z) => z.gt(1));
      return { v: row.a.arr.map((x) => row.a.arr.map((y) => inner.arr.map((z) => z.add(x).add(y)).arr.len()).arr.len()) };
    });
  assert.deepEqual(loads(deep()).sort(), ["v0", "v1", "v2", "v2"]);
  const third = probe.c.a.arr.map((z) => z.mul(3));
  assert.deepEqual(loads(probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => third.arr.len().add(x).add(y)).arr.len()) }))).sort(), ["v0", "v1", "v2"]);
  assert.equal(bytes(deep()), bytes(deep()), "rebuilding produces identical canonical bytes (rule 5)");
  // Escaped lambda variables fail with E-TYPE in every verb position and never silently capture another lambda's variable.
  let escaped: unknown;
  r.a.arr.map((x) => ((escaped = x), x));
  assert.equal(code(() => probe.select(() => ({ w: escaped as typeof r.n }))), "E-TYPE", "escaped into select");
  assert.equal(code(() => probe.filter(() => (escaped as typeof r.n).gt(1))), "E-TYPE", "escaped into filter");
  assert.equal(code(() => probe.select((row) => ({ v: row.a.arr.map(() => escaped as typeof r.n) }))), "E-TYPE", "escaped into sibling lambda with same depth name");
  assert.equal(code(() => probe.select((row) => ({ v: row.a.arr.map((x) => (other.filter((o) => o.n.gt(x.widen().widen())), x)) }))), "E-TYPE", "escaped into unrelated frame verb");
  assert.equal(code(() => probe.sortBy(escaped as typeof r.n)), "E-TYPE", "escaped into sortBy");
  assert.equal(code(() => probe.agg(() => ({ m: (escaped as typeof r.n).max() }))), "E-TYPE", "escaped into agg");
  // loadPlan enforces exact depth-indexed parameter naming and lexical scope (L11).
  const text = bytes(nested);
  assert.equal(outcome(JSON.parse(text)), "no error");
  for (const [what, change] of [
    ["outer lambda starting at v1", (t: string) => t.replace('"params":["v0"]', '"params":["v1"]')],
    ["inner lambda reusing v0", (t: string) => t.replace('"params":["v1"]', '"params":["v0"]').replace('"name":"v1"', '"name":"v0"')],
    ["non-canonical variable name", (t: string) => t.replace(/"name":"v1"/g, '"name":"item"').replace('"params":["v1"]', '"params":["item"]')],
    ["variable with leading zero", (t: string) => t.replace('{"kind":"var","name":"v0"}', '{"kind":"var","name":"v00"}')],
    ["out-of-scope variable v2", (t: string) => t.replace('{"kind":"var","name":"v1"}', '{"kind":"var","name":"v2"}')],
    ["two-parameter lambda", (t: string) => t.replace('"params":["v0"]', '"params":["v0","v1"]')],
    ["zero-parameter lambda", (t: string) => t.replace('"params":["v0"]', '"params":[]')],
  ] as const) {
    const forged = change(text);
    assert.notEqual(forged, text, what);
    assert.equal(outcome(JSON.parse(forged)), "E-IR", what);
  }
  // Lambdas are valid only as callbacks of arr.map/arr.filter; built-ins validate exact argument counts, kinds, and types.
  const plain = JSON.parse(bytes(probe.select((row) => ({ v: row.n })))) as { root: { exprs: [string, Json][] } };
  const lambda = { kind: "lambda", params: ["v0"], body: { kind: "var", name: "v0" } };
  for (const [what, expr] of [
    ["top-level lambda expression", lambda],
    ["free variable outside lambda", { kind: "var", name: "v0" }],
    ["lambda passed to arr.at", { kind: "builtin", name: "arr.at", args: [{ kind: "col", name: "a" }, lambda], options: {} }],
    ["arr.map without lambda", { kind: "builtin", name: "arr.map", args: [{ kind: "col", name: "a" }, { kind: "col", name: "a" }], options: {} }],
    ["arr.map with lambda as receiver", { kind: "builtin", name: "arr.map", args: [lambda, { kind: "col", name: "a" }], options: {} }],
    ["nested lambda as receiver", { kind: "builtin", name: "arr.map", args: [{ kind: "builtin", name: "arr.map", args: [lambda, lambda], options: {} }, lambda], options: {} }],
    ["unknown builtin name", { kind: "builtin", name: "str.reverse", args: [{ kind: "col", name: "s" }], options: {} }],
    ["ClickHouse function name used as builtin", { kind: "builtin", name: "lowerUTF8", args: [{ kind: "col", name: "s" }], options: {} }],
    ["str.slice missing start", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }], options: {} }],
    ["str.len with extra argument", { kind: "builtin", name: "str.len", args: [{ kind: "col", name: "s" }, { kind: "col", name: "s" }], options: {} }],
    ["dt.floor missing step option", { kind: "builtin", name: "dt.floor", args: [{ kind: "col", name: "ts" }], options: {} }],
    ["dt.minute with disallowed tz option", { kind: "builtin", name: "dt.minute", args: [{ kind: "col", name: "ts" }], options: { tz: "UTC" } }],
    ["plus missing length option", { kind: "builtin", name: "plus", args: [{ kind: "col", name: "ts" }], options: {} }],
    ["plus with zero length", { kind: "builtin", name: "plus", args: [{ kind: "col", name: "ts" }], options: { length: { kind: "fixed", ns: "0" } } }],
    ["SQL injection in dt.hour tz", { kind: "builtin", name: "dt.hour", args: [{ kind: "col", name: "ts" }], options: { tz: "UTC') --" } }],
    ["builtin missing receiver", { kind: "builtin", name: "keys", args: [], options: {} }],
    // Built-in arguments must match the exact literal types declared in BUILTINS.
    ["str.slice with column start", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "col", name: "n" }], options: {} }],
    ["str.slice with Int8 start", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "Int8", value: "1" }], options: {} }],
    ["str.slice with String start", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "String", value: "1" }], options: {} }],
    ["str.slice with column length", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "Int64", value: "1" }, { kind: "col", name: "n" }], options: {} }],
    ["str.split with column separator", { kind: "builtin", name: "str.split", args: [{ kind: "col", name: "s" }, { kind: "col", name: "s" }], options: {} }],
    ["str.split with Int64 separator", { kind: "builtin", name: "str.split", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "Int64", value: "1" }], options: {} }],
    ["str.extract with Int64 parameter pattern", { kind: "builtin", name: "str.extract", args: [{ kind: "col", name: "s" }, { kind: "param", name: "p", type: "Int64" }], options: {} }],
    ["str.extractAll with Int64 parameter pattern", { kind: "builtin", name: "str.extractAll", args: [{ kind: "col", name: "s" }, { kind: "param", name: "p", type: "Int64" }], options: {} }],
    ["arr.at missing index", { kind: "builtin", name: "arr.at", args: [{ kind: "col", name: "a" }], options: {} }],
    ["arr.sum with extra argument", { kind: "builtin", name: "arr.sum", args: [{ kind: "col", name: "a" }, { kind: "lit", type: "Int64", value: "1" }], options: {} }],
    ["str.concatWs with column separator", { kind: "builtin", name: "str.concatWs", args: [{ kind: "col", name: "s" }, { kind: "col", name: "s" }], options: {} }],
    ["arr.map with two-parameter lambda", { kind: "builtin", name: "arr.map", args: [{ kind: "col", name: "a" }, { kind: "lambda", params: ["v0", "v1"], body: { kind: "var", name: "v0" } }], options: {} }],
  ] as const) {
    plain.root.exprs[0]![1] = expr as Json;
    assert.equal(outcome(plain), "E-IR", what);
  }
});

test("issue #51: plain __proto__ object literal keys throw E-NAME instead of silently dropping columns, while computed [\"__proto__\"] keys work", () => {
  // Plain `{ __proto__: obj }` sets the object's prototype instead of creating an own property; builders detect this and throw E-NAME.
  assert.equal(code(() => tableRef("x", "y", { __proto__: t.String, n: t.UInt8 } as never)), "E-NAME");
  assert.equal(code(() => probe.assign((r) => ({ __proto__: r.n }) as never)), "E-NAME");
  assert.equal(code(() => probe.select((r) => ({ __proto__: r.n, m: r.n }) as never)), "E-NAME");
  assert.equal(code(() => probe.agg((r) => ({ __proto__: r.n.sum() }) as never)), "E-NAME");
  assert.equal(code(() => probe.filter((r) => r.n.isIn(param("p"))).bind({ __proto__: [1, 2] } as never)), "E-NAME");
  assert.match(String((() => { try { probe.assign((r) => ({ __proto__: r.n }) as never); } catch (error) { return error; } return ""; })()), /E-NAME: assign requires a plain object without a custom prototype.*__proto__.*\{ \["__proto__"\]: \.\.\. \}\./);
  // Computed `["__proto__"]` keys and null-prototype records work as normal column names.
  assert.deepEqual(cols(tableRef("x", "y", { ["__proto__"]: t.String, n: t.UInt8 })).map((col) => col.name), ["__proto__", "n"]);
  const added = probe.select("n").assign((r) => ({ ["__proto__"]: r.n.add(1) }));
  assert.deepEqual(schema(added), ["n: UInt32", "__proto__: UInt64"]);
  assert.equal(typeof (added.c as unknown as Record<string, { eq: unknown }>)["__proto__"]!.eq, "function");
  assert.deepEqual(schema(probe.select(() => Object.assign(Object.create(null) as object, { only: probe.c.n }) as { only: typeof probe.c.n })), ["only: UInt32"]);
  // In JS, `{ __proto__: "x" }` is indistinguishable from `{}` at runtime when the value is a primitive.
  assert.equal(probe.rename({ __proto__: "gone" } as never), probe, "primitive __proto__ property is dropped by JS before rename() runs");
  assert.deepEqual(schema(tableRef("x", "y", { ["__proto__"]: t.String }).rename({ ["__proto__"]: "x" } as never)), ["x: String"]);
  assert.deepEqual(schema(probe.select("n").rename({ n: "__proto__" })), ["__proto__: UInt32"]);
});

// ---- unlowered nodes -------------------------------------------------------------------

test("sql() rejects every unlowered plan node with E-CAPABILITY instead of emitting partial SQL", () => {
  // Supply a total order so S1 passes and the unlowered capability check is what triggers.
  const ordered = probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" });
  const waiting: Record<string, AnyFrame> = {
    "Compiling roll() over time with a window wider than 2,147,483,646 ticks of DateTime64(9, 'UTC')": tableRef("x", "ns", { ts: t.DateTime64(9, "UTC"), n: t.Int32 }).select((r) => ({ v: r.n.sum().roll({ window: "10s", on: "ts" }) })),
    // Windows and shifts inside aggregations or nested windows remain unlowered (filter/sortBy auto-stage, decision 0139).
    "Compiling a window in an aggregation": probe.agg((r) => ({ v: (r.n.sum().over() as any).max() })),
    "Compiling a window in a reduction over a window": probe.select((r) => ({ v: (r.n.sum().over() as any).sum().over() })),
    "Compiling a shift in an aggregation": ordered.agg((r) => ({ v: (r.n.shift(1) as any).max() })),
    "Compiling a shift in a reduction over a window": ordered.select((r) => ({ v: (r.n.shift(1) as any).sum().over() })),
    "Compiling shift() on Array(Int32)": tableRef("x", "arr", { a: t.Array(t.Int32), seq: t.Int32 }).expect(law.unique("seq"), { assume: true }).select((r) => ({ v: r.a.shift(1, { orderBy: "seq" }) })),
    // Decimal floordiv and mod remain unlowered pending owner decision (decisions/0045 point 7).
    "Compiling floordiv() of a Decimal": probe.select((r) => ({ v: lit("1.5", t.Decimal(9, 2)).floordiv(r.n) })),
    "Compiling mod() of a Decimal": probe.select((r) => ({ v: lit("1.5", t.Decimal(9, 2)).mod(2) })),
    // Mixed-direction orderBy cannot invert String keys (#210, #232).
    "Compiling first() with mixed sort directions (column of type String opposes the first key's direction)": ordered.agg((r) => ({ v: r.s.first({ orderBy: [{ by: "ts" }, { by: "s", dir: "desc" }] }) })),
    "Compiling ewm() with mixed sort directions (column of type String opposes the first key's direction)": ordered.agg((r) => ({ v: r.x.ewm({ halflife: "1h", orderBy: [{ by: "ts", dir: "desc" }, "s"] }) })),
    "Compiling latestBy() with mixed sort directions in orderBy (column of type String opposes the first key's direction)": probe.latestBy({ key: "n", orderBy: [{ by: "ts" }, { by: "s", dir: "desc" }] }),
    // Casts to non-scalar, FixedString, or LowCardinality targets remain rejected (A18).
    "Compiling a cast to FixedString(4) from String": probe.select((r) => ({ v: r.s.cast(t.FixedString(4)) })),
    "Compiling a cast to Array(UInt8) from UInt32": probe.select((r) => ({ v: r.n.cast(t.Array(t.UInt8)) })),
  };
  // Proved or assumed expect() laws emit no SQL changes (spec §8.3).
  assert.equal(sqlOf(probe.expect(law.notNull("n")).expect(law.unique("s"), { assume: true })), sqlOf(probe));
  for (const [refusal, frame] of Object.entries(waiting)) {
    assert.equal(sqlOf(frame), `E-CAPABILITY: ${refusal}`);
    // Wrapping in downstream verbs preserves the underlying E-CAPABILITY error.
    assert.equal(sqlOf((frame as typeof probe).limit(5).distinct()), `E-CAPABILITY: ${refusal}`);
  }
  let compile = 0;
  for (const [name, make] of Object.entries(frames)) {
    const text = sqlOf(make());
    assert.match(text, /^(SELECT |WITH |E-CAPABILITY: Compiling )/, name);
    if (text.startsWith("SELECT ") || text.startsWith("WITH ")) compile++;
  }
  assert.ok(compile >= 45, `${compile} fixture plans compile to SQL`);
  // Join-side column references fail with E-NAME if leaked outside the join condition.
  let side: unknown;
  probe.join(other, { on: "n", where: (l, r) => ((side = l.b), l.x.lt(r.x)) });
  assert.match(sqlOf(probe.filter(side as never)), /^E-NAME: Join-sided column reference "b" can only be used inside that join's where predicate/);
});

test("widen() and matching cast() produce identical IR and emit ClickHouse type conversion calls", () => {
  const widened = probe.select((r) => ({ v: r.n.widen() }));
  const cast = probe.select((r) => ({ v: r.n.cast(t.UInt64) }));
  assert.equal(bytes(cast), bytes(widened));
  assert.equal(sqlOf(cast), "SELECT toUInt64(_chdf_0.`n`) AS `v` FROM `probe`.`probe` AS _chdf_0");
  assert.equal(sqlOf(probe.select((r) => ({ v: r.x.cast(t.Float64) }))), "SELECT toFloat64(_chdf_0.`x`) AS `v` FROM `probe`.`probe` AS _chdf_0");
});

test("L15 [fixture]: t.Enum, t.Enum8, and t.Enum16 accept numbered records, canonicalize by ascending code, and validate bounds (#211, decision 0108)", () => {
  const e1 = t.Enum({ b: 1, a: 2, c: -3 }) as unknown as { text: string; rt: { labels: readonly string[] } };
  const e2 = t.Enum({ c: -3, b: 1, a: 2 }) as unknown as { text: string; rt: { labels: readonly string[] } };
  assert.equal(e1.text, "Enum8('c' = -3, 'b' = 1, 'a' = 2)");
  assert.deepEqual(e1.rt.labels, ["c", "b", "a"]);
  assert.equal(e2.text, e1.text);
  // Identical IR and planHash regardless of JS object key insertion order (L15).
  const f1 = tableRef("m", "t", { e: t.Enum({ b: 1, a: 2, c: -3 }) }).filter((r) => r.e.eq("a"));
  const f2 = tableRef("m", "t", { e: t.Enum({ c: -3, b: 1, a: 2 }) }).filter((r) => r.e.eq("a"));
  assert.equal(bytes(f1), bytes(f2));
  assert.equal(planHash(f1.toIR()), planHash(f2.toIR()));
  assert.equal(planHash(loadPlan(bytes(f1), { mode: "safe" })), planHash(f1.toIR()));

  // Width selection & explicit Enum8 / Enum16 constructors.
  assert.equal((t.Enum({ lo: -128, hi: 127 }) as unknown as { text: string }).text, "Enum8('lo' = -128, 'hi' = 127)");
  assert.equal((t.Enum({ lo: -129, hi: 128 }) as unknown as { text: string }).text, "Enum16('lo' = -129, 'hi' = 128)");
  assert.equal((t.Enum8("x", "y") as unknown as { text: string }).text, "Enum8('x' = 1, 'y' = 2)");
  assert.equal((t.Enum16("x", "y") as unknown as { text: string }).text, "Enum16('x' = 1, 'y' = 2)");
  assert.equal((t.Enum16({ min: -32768, max: 32767 }) as unknown as { text: string }).text, "Enum16('min' = -32768, 'max' = 32767)");

  // Null-prototype record accepted.
  const nullProto = Object.assign(Object.create(null), { z: 0, a: -1 }) as Record<string, number>;
  assert.equal((t.Enum8(nullProto) as unknown as { text: string }).text, "Enum8('a' = -1, 'z' = 0)");

  // Validation errors (E-TYPE).
  assert.throws(() => t.Enum(), /E-TYPE: An Enum needs at least one label/);
  assert.throws(() => t.Enum({}), /E-TYPE: An Enum needs at least one label/);
  assert.throws(() => t.Enum8({}), /E-TYPE: An Enum needs at least one label/);
  assert.throws(() => t.Enum16({}), /E-TYPE: An Enum needs at least one label/);
  assert.throws(() => (t.Enum as (...a: unknown[]) => unknown)({ a: 1 }, "b"), /E-TYPE: An Enum record takes a single object argument/);
  assert.throws(() => (t.Enum as (a: unknown) => unknown)(new Date()), /E-TYPE: An Enum map must be a plain object/);
  assert.throws(() => t.Enum({ a: 1, b: 1 }), /E-TYPE: Enum numeric codes must be distinct/);
  assert.throws(() => t.Enum({ a: 1.5 }), /E-TYPE: An Enum value must be an integer/);
  assert.throws(() => t.Enum({ a: Number.NaN }), /E-TYPE: An Enum value must be an integer/);
  assert.throws(() => t.Enum8({ a: 128 }), /E-TYPE: An Enum value must be an integer from -128 to 127/);
  assert.throws(() => t.Enum8({ a: -129 }), /E-TYPE: An Enum value must be an integer from -128 to 127/);
  assert.throws(() => t.Enum16({ a: 32768 }), /E-TYPE: An Enum value must be an integer from -32768 to 32767/);
  assert.throws(() => t.Enum16({ a: -32769 }), /E-TYPE: An Enum value must be an integer from -32768 to 32767/);
  assert.throws(() => t.Enum8(...Array.from({ length: 128 }, (_, i) => `v${i}`)), /E-TYPE: An Enum value must be an integer from -128 to 127/);
  assert.throws(() => t.Enum("a", "a"), /E-TYPE: Enum labels must be distinct/);
});

test("S25, S26, L8 [fixture]: str.contains, str.startsWith, str.endsWith, and str.like accept String parameters (required or optional) and refuse invalid arguments without [object Object] (#155, decision 0110)", () => {
  const req = probe.filter((r) => [
    r.s.str.contains(param("q")),
    r.s.str.startsWith(param("pre")),
    r.s.str.endsWith(param("suf")),
    r.s.str.like(param("pat")),
  ]);
  const reqCompiled = req.sql();
  assert.deepEqual(
    reqCompiled.unbound.map((p) => [p.name, p.type, p.required]),
    [["q", "String", true], ["pre", "String", true], ["suf", "String", true], ["pat", "String", true]],
  );
  assert.equal(
    / WHERE (.*)$/.exec(reqCompiled.sql)?.[1],
    "(position(_chdf_0.`s`, {q:String}) > 0) AND startsWith(_chdf_0.`s`, {pre:String}) AND endsWith(_chdf_0.`s`, {suf:String}) AND like(_chdf_0.`s`, {pat:String})",
  );
  // Canonical source & loadPlan round-trip cleanly in safe mode (L11).
  assert.equal(planHash(loadPlan(bytes(req), { mode: "safe" })), planHash(req.toIR()));
  assert.equal(planHash(chdf.parseSource(chdf.toSource(req.toIR()), { mode: "safe" })), planHash(req.toIR()));

  // Optional parameters drop omitted criteria and emit S26 presence flags when left unbound.
  const opt = probe.filter((r) => [
    r.s.str.contains(param.optional("q")),
    r.s.str.startsWith(param.optional("pre")),
    r.s.str.endsWith(param.optional("suf")),
    r.s.str.like(param.optional("pat")),
  ]);
  const flagged = opt.sql();
  assert.match(flagged.sql, /\{_chdf_set_q:UInt8\} = 0 OR \(position\(_chdf_0\.`s`, \{q:String\}\) > 0\)/);
  assert.match(flagged.sql, /\{_chdf_set_suf:UInt8\} = 0 OR endsWith\(_chdf_0\.`s`, \{suf:String\}\)/);
  assert.match(flagged.sql, /\{_chdf_set_pat:UInt8\} = 0 OR like\(_chdf_0\.`s`, \{pat:String\}\)/);
  const partial = opt.bind({ q: undefined, pre: "ab", suf: undefined, pat: "%z" }).sql();
  assert.match(partial.sql, /WHERE startsWith\(_chdf_0\.`s`, \{pre:String\}\) AND like\(_chdf_0\.`s`, \{pat:String\}\)$/);
  const allOmitted = opt.bind({ q: undefined, pre: undefined, suf: undefined, pat: undefined }).sql();
  assert.doesNotMatch(allOmitted.sql, /\bWHERE\b/);

  // Typed String parameter works at runtime; non-String typed params, non-String exprs, const-only split exprs, and objects fail clearly without [object Object].
  assert.equal(planHash(probe.filter((r) => r.s.str.like(param("p", t.String) as never)).toIR()), planHash(probe.filter((r) => r.s.str.like(param("p"))).toIR()));
  assert.throws(() => probe.filter((r) => r.s.str.contains(param("n", t.Int64) as never)), /E-TYPE: str\.contains expects a string, String parameter, or String expression, not param\("n", Int64\)/);
  assert.doesNotThrow(() => probe.filter((r) => r.s.str.like(r.s)));
  assert.throws(() => probe.filter((r) => r.s.str.like(r.n as never)), /E-TYPE: str\.like\(\) expects string arguments, not UInt32/);
  assert.throws(() => probe.select((r) => ({ parts: r.s.str.split(r.s as never) })), /E-TYPE: str\.split requires a string literal or String parameter here, not an expression/);
  assert.throws(() => probe.filter((r) => r.s.str.endsWith({} as never)), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && !err.message.includes("[object Object]"));
  // Placeholder.toString() avoids [object Object] even in literal-only positions like str.slice().
  assert.throws(() => probe.select((r) => ({ x: r.s.str.slice(param("k") as never) })), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && err.message.includes('param("k")') && !err.message.includes("[object Object]"));

  // Schemaless tableRef supports parameterized string matchers too.
  const rawTbl = tableRef("db", "raw");
  const dyn = rawTbl.filter(rawTbl.col("col").str.endsWith(param("suf"))).bind({ suf: ".ts" }).sql();
  assert.match(dyn.sql, /WHERE endsWith\(_chdf_0\.`col`, \{suf:String\}\)$/);
});

test("L2 [fixture]: misspelt columns in plain JS verb callbacks throw E-NAME with column list and suggestion while frame.c stays plain frozen data (#55, decision 0110)", () => {
  const trades = tableRef("market", "trades", { symbol: t.String, price: t.Float64, qty: t.UInt32 });
  // L2: frame.c has null prototype, is frozen, and contains only own data properties (no proxy, no getter).
  assert.equal(Object.getPrototypeOf(trades.c), null);
  assert.equal(Object.isFrozen(trades.c), true);
  for (const key of Object.keys(trades.c)) {
    const desc = Object.getOwnPropertyDescriptor(trades.c, key);
    assert.ok(desc && "value" in desc && !desc.get && !desc.set, `L2 data property check for ${key}`);
  }

  // Single-frame verb callbacks (filter, select, assign, agg, sortBy) + destructuring.
  for (const [what, fn] of [
    ["filter", () => trades.filter((r: any) => r.prise.gt(1))],
    ["filter destructured", () => trades.filter(({ prise }: any) => prise.gt(1))],
    ["select", () => trades.select((r: any) => ({ p: r.prise.mul(2) }))],
    ["assign", () => trades.assign((r: any) => ({ v: r.symbl.str.upper() }))],
    ["agg", () => trades.agg((r: any) => ({ total: r.qyt.sum() }))],
    ["sortBy", () => trades.sortBy((r: any) => r.prise.desc())],
  ] as const) {
    let caught: unknown;
    try { fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof ChdfError, `${what} should throw ChdfError`);
    assert.equal(caught.code, "E-NAME", what);
    assert.match(caught.message, /Available columns: symbol, price, qty\./, what);
    assert.ok(caught.suggestion?.startsWith("Did you mean "), `${what}: ${caught.suggestion}`);
    assert.ok(caught.cause instanceof TypeError, `${what} should attach original TypeError cause`);
  }

  // Two-frame join callback diagnoses both left and right typos against the right namespace.
  const quotes = tableRef("market", "quotes", { symbol: t.String, bid: t.Float64, ask: t.Float64 });
  assert.throws(
    () => trades.join(quotes, { on: "symbol", where: (l: any, r: any) => l.prise.lt(r.bid) }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.message.includes('"prise"') && err.suggestion === 'Did you mean "price"?',
  );
  assert.throws(
    () => trades.join(quotes, { on: "symbol", where: (l: any, r: any) => r.bdi.gt(l.price) }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.message.includes('"bdi"') && err.suggestion === 'Did you mean "bid"?',
  );

  // Schemaless frame gives actionable E-NAME pointing to col() / tableRef schema.
  assert.throws(
    () => tableRef("db", "raw").filter((r: any) => r.price.gt(1)),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME" && err.message.includes("no known schema") && err.suggestion?.includes('col("price")'),
  );

  // Unrelated TypeErrors (e.g. typo on an Expr method or local undefined) rethrow untouched as TypeError.
  assert.throws(() => trades.filter((r: any) => r.price.gtt(1)), (err: unknown) => err instanceof TypeError && !(err instanceof ChdfError));
  assert.throws(() => trades.filter(() => (undefined as any).foo), (err: unknown) => err instanceof TypeError && !(err instanceof ChdfError));
});

test("L1, L10, L12 [fixture]: Frame.tap() inspects intermediate frames synchronously and returns exact this (decision 0133)", () => {
  const base = tableRef("market", "bars", {
    symbol: t.String,
    ts: t.DateTime64(3, "UTC"),
    price: t.Float64,
    qty: t.UInt32,
  })
    .withRoles({ entityKeys: ["symbol"], eventTime: "ts", uniqueOrder: true, measures: [["qty", { kind: "additive" }]] })
    .assign((r) => ({ cum_qty: r.qty.sum().cum({ by: "symbol" }) }));

  const beforeHash = planHash(base.toIR());
  const beforeSql = base.sql().sql;
  let seenRef: unknown;
  let seenCols: readonly string[] = [];
  let seenCausal = false;
  let seenEventTime: string | undefined;
  let seenSql = "";

  const after = base.tap((f) => {
    seenRef = f;
    seenCols = f.info().fields.map((col) => col.name);
    seenCausal = f.checkCausal().ok;
    seenEventTime = f.roles().roles.eventTime;
    seenSql = f.sql().sql;
  });

  // Identity return, zero plan mutation, zero role mutation, L1 non-thenable.
  assert.equal(after, base);
  assert.equal(seenRef, base);
  assert.equal("then" in after, false);
  assert.equal(planHash(after.toIR()), beforeHash);
  assert.equal(after.sql().sql, beforeSql);
  assert.equal(seenSql, beforeSql);
  assert.deepEqual(seenCols, ["symbol", "ts", "price", "qty", "cum_qty"]);
  assert.equal(seenCausal, true);
  assert.equal(seenEventTime, "ts");

  // Non-function input or excess arguments fail with E-TYPE.
  assert.throws(() => base.tap("not-a-fn" as never), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  assert.throws(() => base.tap(null as never), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  assert.throws(() => (base as any).tap(() => {}, "extra"), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
});

test("S15, S25, S26, L8, L11 [fixture]: calendar and period-end date primitives build, serialize cleanly, infer params, advise pruning, and enforce S15 (#510)", () => {
  const cal = tableRef("market", "cal_builder", {
    as_of_date: t.Date32,
    d: t.Date,
    nd: t.Nullable(t.Date),
    ts: t.DateTime64(3, "America/New_York"),
    nts: t.Nullable(t.DateTime("UTC")),
    unzoned: t.DateTime(),
    offset: t.Int32,
    noff: t.Nullable(t.Int32),
    wide128: t.Int128,
  });

  const q = cal
    .filter((r) => r.as_of_date.ge(lit("2026-03-31", t.Date32).addMonths(-1)))
    .filter((r) => r.d.isEndOfMonth())
    .select((r) => ({
      ldmD: r.d.lastDayOfMonth(),
      ldmD32: r.as_of_date.lastDayOfMonth(),
      ldmTs: r.ts.lastDayOfMonth(),
      ldmTz: r.ts.lastDayOfMonth({ tz: "UTC" }),
      eomD32: r.as_of_date.isEndOfMonth(),
      eomNull: r.nts.isEndOfMonth(),
      soqD: r.d.startOfQuarter(),
      soqD32: r.as_of_date.startOfQuarter(),
      soqNullTs: r.nts.startOfQuarter({ tz: "Europe/Paris" }),
      amLit: r.as_of_date.addMonths(-1n),
      amParam: r.as_of_date.addMonths(param("months")),
      adParam: r.d.addDays(param("days", t.Int64)),
      amCol: r.ts.addMonths(r.offset),
      adNullCol: r.as_of_date.addDays(r.noff),
    }));

  // Schema & nullability checks.
  assert.deepEqual(schema(q), [
    "ldmD: Date",
    "ldmD32: Date32",
    "ldmTs: Date32",
    "ldmTz: Date32",
    "eomD32: Bool",
    "eomNull: Nullable(Bool)",
    "soqD: Date",
    "soqD32: Date32",
    "soqNullTs: Nullable(Date32)",
    "amLit: Date32",
    "amParam: Date32",
    "adParam: Date",
    "amCol: DateTime64(3, 'America/New_York')",
    "adNullCol: Nullable(Date32)",
  ]);

  // Parameter inference + safe loadPlan + canonical source round-trip.
  const bound = q.bind({ months: -1, days: -35 });
  const compiledSql = bound.sql();
  assert.deepEqual(compiledSql.params.find((p) => p.name === "months"), { name: "months", type: "Int64", value: "-1" });
  assert.deepEqual(compiledSql.params.find((p) => p.name === "days"), { name: "days", type: "Int64", value: "-35" });

  const ir = q.toIR();
  const loaded = loadPlan(JSON.parse(canonicalize(ir)), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(ir));

  const src = chdf.toSource(ir);
  const parsed = chdf.parseSource(src, { mode: "safe" });
  assert.equal(planHash(parsed), planHash(ir));
  assert.equal(chdf.build.frame(parsed.root, q).bind({ months: -1, days: -35 }).sql().sql, compiledSql.sql);

  // advise() recognizes key pruning on Date32 with constant addMonths RHS (no A-KEY-WRAPPED).
  const advFrame = tableRef("market", "cal_keyed", { as_of_date: t.Date32, v: t.Int32 })
    .filter((r) => r.as_of_date.ge(lit("2026-03-31", t.Date32).addMonths(-1)));
  const rolesCal = advFrame.roles();
  assert.ok(rolesCal);
  assert.equal(advFrame.advise().some((a) => a.code === "A-KEY-WRAPPED"), false);

  // S15 & type validation refusals.
  assert.equal(code(() => cal.select((r) => ({ bad: r.unzoned.lastDayOfMonth() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.unzoned.isEndOfMonth() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.unzoned.startOfQuarter() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.unzoned.addMonths(1) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.unzoned.addDays(1) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: (r.d as any).lastDayOfMonth({ tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: (r.d as any).isEndOfMonth({ tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: (r.d as any).startOfQuarter({ tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.d.addMonths(1.5) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.d.addDays(Number.NaN) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.d.addMonths(r.wide128) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.d.addDays(r.wide128) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ bad: r.d.addMonths(r.offset.sum() as never) }))), "E-COMBO");
  assert.equal(code(() => cal.agg((r) => ({ bad: (r.d.max() as any).lastDayOfMonth() }))), "E-COMBO");
  const untypedCal = tableRef("db", "untyped");
  assert.equal(code(() => untypedCal.select(() => ({ bad: untypedCal.col("d").lastDayOfMonth() })).sql()), "E-TYPE");
  assert.equal(code(() => untypedCal.select(() => ({ bad: untypedCal.col("d").isEndOfMonth() })).sql()), "E-TYPE");
  assert.equal(code(() => untypedCal.select(() => ({ bad: untypedCal.col("d").startOfQuarter() })).sql()), "E-TYPE");
  assert.equal(code(() => untypedCal.select(() => ({ bad: untypedCal.col("d").addMonths(1) })).sql()), "E-TYPE");
  assert.equal(code(() => untypedCal.select(() => ({ bad: untypedCal.col("d").addDays(1) })).sql()), "E-TYPE");
  // S26: param.optional in addMonths/addDays works inside filter predicates and refuses in select projections.
  assert.equal(code(() => cal.select((r) => ({ bad: r.d.addMonths(param.optional("m")) })).sql()), "E-PARAM");
  const optFilter = cal.filter((r) => r.as_of_date.ge(lit("2026-03-31", t.Date32).addMonths(param.optional("m"))));
  assert.equal(optFilter.bind({ m: -1 }).sql().params.find((p) => p.name === "m")?.value, "-1");
  assert.equal(optFilter.bind({ m: undefined }).sql().sql.includes("_chdf_p"), false);
});

test("§5.3, L11, L15 [fixture]: argMax/argMin builders validate keys, normalize single-item tuples, reject distinct(), and compose with .where() and windows (#511)", () => {
  const quotes = tableRef("market", "quotes_builders_511", {
    sym: t.String,
    series_id: t.String,
    as_of_date: t.Date32,
    ingested_at: t.DateTime64(3, "UTC"),
    ltv: t.Float64,
    rate: t.Decimal(18, 4),
    tags: t.Array(t.String),
    meta: t.Map(t.String, t.Int32),
    pair: t.Tuple(t.Int32, t.String),
    payload: t.JSON,
  });

  // Single-element [k] tuple normalizes identically to scalar argMax(k) (L15).
  assert.equal(
    planHash(quotes.groupBy("sym").agg((r) => ({ x: r.ltv.argMax(r.as_of_date) })).toIR()),
    planHash(quotes.groupBy("sym").agg((r) => ({ x: r.ltv.argMax([r.as_of_date]) })).toIR()),
  );

  // Output type: scalars become Nullable; Array/Map remain non-nullable; Decimal keeps precision/scale.
  const built = quotes.groupBy("sym").agg((r) => ({
    s_ltv: r.ltv.argMax(r.as_of_date).where(r.ltv.gt(0)),
    s_rate: r.rate.argMin([r.series_id.eq("DGS10"), r.ingested_at]),
    s_tags: r.tags.argMax(r.ingested_at),
    s_meta: r.meta.argMin(r.ingested_at),
    s_pair: r.pair.argMax(r.ingested_at),
    s_payload: r.payload.argMin(r.ingested_at),
  }));
  const cols = new Map(
    (built as unknown as { cols: readonly { name: string; rt: { text: string; nullable: boolean } }[] }).cols.map((c) => [c.name, c.rt]),
  );
  assert.deepEqual([cols.get("s_ltv")?.text, cols.get("s_ltv")?.nullable], ["Float64", true]);
  assert.deepEqual([cols.get("s_rate")?.text, cols.get("s_rate")?.nullable], ["Decimal(18, 4)", true]);
  assert.deepEqual([cols.get("s_tags")?.text, cols.get("s_tags")?.nullable], ["Array(String)", false]);
  assert.deepEqual([cols.get("s_meta")?.text, cols.get("s_meta")?.nullable], ["Map(String, Int32)", false]);
  assert.deepEqual([cols.get("s_pair")?.text, cols.get("s_pair")?.nullable], ["Tuple(Int32, String)", true]);
  assert.deepEqual([cols.get("s_payload")?.text, cols.get("s_payload")?.nullable], ["JSON", true]);
  assert.equal(code(() => quotes.assign((r) => ({ bad: r.tags.argMax(r.ingested_at).roll({ rows: 2, orderBy: [r.sym, r.ingested_at] }) })).sql()), "E-CAPABILITY");

  // Dynamic untyped accessors work cleanly.
  const dyn = tableRef("market", "dyn_511");
  const dynPlan = dyn.groupBy("sym").agg(() => ({
    mx: dyn.col("val").argMax([dyn.col("flag"), dyn.col("ts")]).where(dyn.col("flag")),
  }));
  assert.equal((dynPlan.toIR().root as unknown as { measures: unknown[] }).measures.length, 1);

  // Window composability (.over, .cum, .roll) succeeds at build.
  assert.doesNotThrow(() =>
    quotes.assign((r) => ({
      o: r.ltv.argMax(r.ingested_at).over({ by: r.sym }),
      c: r.ltv.argMin([r.as_of_date, r.ingested_at]).cum({ by: r.sym, orderBy: ["ingested_at"] }),
      rl: r.ltv.argMax(r.ingested_at).roll({ by: r.sym, on: r.ingested_at, window: "1d" }),
    })),
  );

  // Validation failures: missing by, extra arg, empty array, non-expr, agg key, non-comparable keys, distinct().
  assert.equal(code(() => quotes.agg((r) => ({ x: (r.ltv as any).argMax() }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: (r.ltv as any).argMax(r.as_of_date, r.ingested_at) }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: (r.ltv as any).argMax([]) }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: (r.ltv as any).argMin("as_of_date") }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMax(r.as_of_date.max() as any) }))), "E-COMBO");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMax([r.as_of_date, r.ingested_at.max() as any]) }))), "E-COMBO");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMax(r.tags as any) }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMin(r.meta as any) }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMax(r.pair as any) }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMin([r.as_of_date, r.payload as any]) }))), "E-TYPE");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMax(r.as_of_date).distinct() }))), "E-COMBO");
  assert.equal(code(() => quotes.agg((r) => ({ x: r.ltv.argMin(r.as_of_date).distinct() }))), "E-COMBO");
});

test("S15, S27 [fixture]: (#529) calendar primitives, { tz } on addMonths/addDays/addYears/addWeeks, calendar dt.diff, and safe temporal casts", async () => {
  const cal = tableRef("market", "cal_529_b", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime("America/New_York"),
    ts2: t.DateTime64(3, "Europe/London"),
    nts: t.Nullable(t.DateTime64(3, "UTC")),
    unz: t.DateTime(),
    unz64: t.DateTime64(3),
    n: t.Int32,
    nn: t.Nullable(t.Int64),
    wide128: t.Int128,
  });

  const q = cal.select((r) => ({
    sowD: r.d.startOfWeek(),
    somD: r.d.startOfMonth(),
    soyD: r.d.startOfYear(),
    eoqD: r.d.endOfQuarter(),
    eoyD: r.d.endOfYear(),
    ayD: r.d.addYears(1),
    awD: r.d.addWeeks(-2),
    sowD32: r.d32.startOfWeek(),
    somD32: r.d32.startOfMonth(),
    soyD32: r.d32.startOfYear(),
    eoqD32: r.d32.endOfQuarter(),
    eoyD32: r.d32.endOfYear(),
    sowTs: r.ts.startOfWeek({ tz: "UTC" }),
    somTs: r.ts.startOfMonth(),
    soyTs: r.ts.startOfYear({ tz: "UTC" }),
    eoqTs: r.ts.endOfQuarter(),
    eoyTs: r.ts.endOfYear({ tz: "UTC" }),
    ayTs: r.ts.addYears(r.nn),
    awTs: r.ts.addWeeks(r.n, { tz: "UTC" }),
    amUnz: r.unz.addMonths(1, { tz: "UTC" }),
    adUnz: r.unz64.addDays(-3, { tz: "America/New_York" }),
    ayUnz: r.unz.addYears(2, { tz: "UTC" }),
    awUnz: r.unz64.addWeeks(-1, { tz: "UTC" }),
    diffMoD: r.d.dt.diff(r.d32, "mo"),
    diffQTz: r.ts.dt.diff(r.ts2, "q", { tz: "UTC" }),
    diffYUnz: r.unz.dt.diff(r.unz64, "y", { tz: "America/New_York" }),
    castD32: r.d.cast(t.Date32),
    castTsD32: r.ts2.cast(t.Date32),
    castNtsD32: r.nts.cast(t.Date32),
    castDDt64: r.d.cast(t.DateTime64(3, "UTC")),
  }));

  const cols = new Map(
    (q as unknown as { cols: readonly { name: string; rt: { text: string; nullable: boolean } }[] }).cols.map((c) => [
      c.name,
      c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text,
    ]),
  );
  assert.equal(cols.get("sowD"), "Date32");
  assert.equal(cols.get("somD"), "Date");
  assert.equal(cols.get("soyD"), "Date");
  assert.equal(cols.get("eoqD"), "Date32");
  assert.equal(cols.get("eoyD"), "Date32");
  assert.equal(cols.get("ayD"), "Date");
  assert.equal(cols.get("awD"), "Date");
  assert.equal(cols.get("sowD32"), "Date32");
  assert.equal(cols.get("somD32"), "Date32");
  assert.equal(cols.get("soyD32"), "Date32");
  assert.equal(cols.get("eoqD32"), "Date32");
  assert.equal(cols.get("eoyD32"), "Date32");
  assert.equal(cols.get("sowTs"), "Date32");
  assert.equal(cols.get("somTs"), "Date32");
  assert.equal(cols.get("soyTs"), "Date32");
  assert.equal(cols.get("eoqTs"), "Date32");
  assert.equal(cols.get("eoyTs"), "Date32");
  assert.equal(cols.get("ayTs"), "Nullable(DateTime('America/New_York'))");
  assert.equal(cols.get("awTs"), "DateTime('America/New_York')");
  assert.equal(cols.get("amUnz"), "DateTime");
  assert.equal(cols.get("adUnz"), "DateTime64(3)");
  assert.equal(cols.get("ayUnz"), "DateTime");
  assert.equal(cols.get("awUnz"), "DateTime64(3)");
  assert.equal(cols.get("diffMoD"), "Float64");
  assert.equal(cols.get("diffQTz"), "Float64");
  assert.equal(cols.get("diffYUnz"), "Float64");
  assert.equal(cols.get("castNtsD32"), "Nullable(Date32)");

  const code = (fn: () => unknown): string => {
    try {
      fn();
      return "ok";
    } catch (e) {
      return e instanceof ChdfError ? e.code : String(e);
    }
  };

  // S15 refusals: unzoned timestamps require { tz }; calendar dt.diff with mismatched/missing zones requires { tz }; fixed units & Date reject { tz }.
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.startOfWeek() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.startOfMonth() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.startOfYear() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.endOfQuarter() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.endOfYear() }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.addYears(1) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz64.addWeeks(1) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.ts.dt.diff(r.ts2, "mo") }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.dt.diff(r.unz64, "y") }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: (r.ts.dt as any).diff(r.ts, "h", { tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: (r.d as any).startOfWeek({ tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: (r.d as any).addYears(1, { tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: (r.d.dt as any).diff(r.d, "mo", { tz: "UTC" }) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.d.addYears(1.5) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.d.addWeeks(r.wide128) }))), "E-TYPE");
  assert.equal(code(() => cal.select((r) => ({ x: r.d.addYears(r.n.sum() as never) }))), "E-COMBO");

  // Refused temporal casts fail cleanly with E-CAPABILITY at SQL compilation.
  assert.equal(code(() => cal.select((r) => ({ x: r.d32.cast(t.Date) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => cal.select((r) => ({ x: r.unz.cast(t.Date32) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => cal.select((r) => ({ x: r.d.cast(t.DateTime()) })).sql()), "E-CAPABILITY");
});

test("L1, L2, L8, L11, L12, S5, S8, S16 [fixture]: #569 composition sugar desugars with zero new IR, preserves proofs/roles, and rejects invalid inputs (decision 0188)", () => {
  // 1. fillNull
  assert.equal(bytes(probe.fillNull({ q: 0 })), bytes(probe.assign((r) => ({ q: r.q.fillNull(0) }))));
  assert.equal(bytes(probe.fillNull((r) => ({ q: r.x }))), bytes(probe.assign((r) => ({ q: r.q.fillNull(r.x) }))));
  assert.equal(probe.fillNull({}), probe);
  assert.equal(cols(probe.fillNull({ q: 0 })).find((c) => c.name === "q")?.rt.nullable, false);
  assert.equal(cols(probe.fillNull((r) => ({ q: r.q }))).find((c) => c.name === "q")?.rt.nullable, true);
  assert.equal(code(() => probe.fillNull({ missing: 0 } as never)), "E-NAME");
  assert.equal(code(() => probe.fillNull({ q: "bad" } as never)), "E-TYPE");
  assert.equal(code(() => probe.fillNull([1] as never)), "E-TYPE");

  // 2. dropNull + law.notNull proof
  assert.equal(bytes(probe.dropNull("q")), bytes(probe.filter((r) => r.q.notNull())));
  assert.equal(bytes(probe.dropNull()), bytes(probe.filter((r) => r.q.notNull())));
  const noNulls = probe.select("n", "s");
  assert.equal(noNulls.dropNull(), noNulls);
  const provedNotNull = probe.dropNull("q").expect(law.notNull("q"));
  assert.equal(provedNotNull.ledger().laws[0]?.verdict, "proved");
  assert.equal(code(() => tableRef("probe", "dynamic").dropNull()), "E-TYPE");
  assert.equal(code(() => probe.dropNull("missing" as never)), "E-NAME");

  // 3. cast
  assert.equal(
    bytes(probe.cast({ n: t.Float64, q: t.String })),
    bytes(probe.assign((r) => ({ n: r.n.cast(t.Float64), q: r.q.cast(t.String) }))),
  );
  assert.equal(probe.cast({}), probe);
  assert.equal(code(() => probe.cast({ n: "Float64" } as never)), "E-TYPE");
  assert.equal(code(() => probe.cast({ missing: t.String } as never)), "E-NAME");

  // 4. assignEach
  const seenNames: string[] = [];
  const eachArr = probe.assignEach(["n", "x"], (c, name) => {
    seenNames.push(name);
    return c.cast(t.Float64);
  });
  assert.deepEqual(seenNames, ["n", "x"]);
  assert.equal(bytes(eachArr), bytes(probe.assign((r) => ({ n: r.n.cast(t.Float64), x: r.x.cast(t.Float64) }))));
  assert.equal(bytes(probe.assignEach(/^q$/, (c) => c.fillNull(0))), bytes(probe.fillNull({ q: 0 })));
  assert.equal(probe.assignEach(/^zz_none$/, (c) => c), probe);
  assert.equal(code(() => tableRef("probe", "dynamic").assignEach(/^a/, (c) => c)), "E-TYPE");
  assert.equal(code(() => probe.assignEach(["missing"] as never, (c) => c)), "E-NAME");
  assert.equal(code(() => probe.assignEach(["n"], 123 as never)), "E-TYPE");

  // 5. countBy, Grouped.count, variadic/mixed groupBy
  assert.equal(bytes(probe.groupBy("s").count()), bytes(probe.groupBy("s").agg(() => ({ count: count() }))));
  assert.equal(bytes(probe.groupBy("s").count("n_rows")), bytes(probe.groupBy("s").agg(() => ({ n_rows: count() }))));
  assert.equal(bytes(probe.groupBy("s", "e").count()), bytes(probe.groupBy(["s", "e"]).count()));
  assert.equal(
    bytes(probe.groupBy("s", { day: (r) => r.ts.dt.floor("1d") }, { dropNull: true }).count("rows")),
    bytes(probe.groupBy((r) => ({ s: r.s, day: r.ts.dt.floor("1d") }), { dropNull: true }).agg(() => ({ rows: count() }))),
  );
  assert.equal(
    bytes(probe.countBy("s", "e", { as: "rows", sort: false, dropNull: true })),
    bytes(probe.groupBy(["s", "e"], { dropNull: true }).agg(() => ({ rows: count() }))),
  );
  assert.equal(
    bytes(probe.countBy("s")),
    bytes(probe.groupBy("s").agg(() => ({ count: count() })).sortBy({ by: "count", dir: "desc" }, "s")),
  );
  assert.equal(code(() => (probe as any).countBy()), "E-TYPE");
  assert.equal(code(() => probe.countBy("s", { sort: "yes" } as never)), "E-TYPE");
  assert.equal(code(() => probe.groupBy("s", "s" as never).count()), "E-DUPCOL");

  // 6. topN
  assert.equal(bytes(probe.topN(3, "n")), bytes(probe.sortBy("n").limit(3)));
  assert.equal(bytes(probe.topN(3, [{ by: "n", dir: "desc" }, "s"], { by: "e" })), bytes(probe.sortBy({ by: "n", dir: "desc" }, "s").limitBy(3, { by: "e" })));
  const topTies = probe.topN(2, { by: "n", dir: "desc" }, { by: "s", ties: true });
  assert.equal((topTies.toIR().root as { kind: string }).kind, "filter");
  assert.equal(code(() => probe.topN(-1, "n")), "E-TYPE");
  assert.equal(code(() => probe.topN(2, [] as never)), "E-TYPE");
  assert.equal(code(() => probe.topN(2, "n", { ties: "yes" } as never)), "E-TYPE");

  // 7. Mixed select & selectMatching
  const mixSel = probe.select("s", { doubled: (r) => r.n.mul(2), alias_x: "x" }, "e");
  assert.deepEqual(cols(mixSel).map((c) => c.name), ["s", "doubled", "alias_x", "e"]);
  assert.equal(
    bytes(mixSel),
    bytes(probe.select((r) => ({ s: r.s, doubled: r.n.mul(2), alias_x: r.x, e: r.e }))),
  );
  assert.equal(code(() => (probe as any).select((r: typeof probe.c) => ({ n: r.n }), "s")), "E-TYPE");
  const sm = probe.selectMatching(/^(s|e)$/);
  assert.deepEqual(cols(sm).map((c) => c.name), ["s", "e"]);
  assert.equal(bytes(sm), bytes(probe.select("s", "e")));
  assert.equal(code(() => probe.selectMatching(/^zz_nothing$/)), "E-TYPE");
  assert.equal(code(() => tableRef("probe", "dynamic").selectMatching(/^a/)), "E-TYPE");
  assert.equal(code(() => probe.selectMatching("s" as never)), "E-TYPE");

  // 8. withTotals & pivot
  const wt1 = probe.groupBy("s").withTotals().agg((r) => ({ total: r.n.sum() }));
  const wt2 = probe.groupBy("s").agg((r) => ({ total: r.n.sum() }), { totals: true });
  const wt3 = probe.groupBy("s").agg((r) => ({ total: r.n.sum() })).withTotals();
  assert.equal(bytes(wt1), bytes(wt2));
  assert.equal(bytes(wt2), bytes(wt3));
  assert.equal(code(() => probe.withTotals()), "E-TYPE");
  assert.equal(code(() => probe.agg(() => ({ rows: count() })).withTotals()), "E-TYPE");
  assert.equal(code(() => probe.groupBy("s").agg({}).withTotals()), "E-TYPE");
  assert.equal(code(() => probe.groupBy("a").withTotals().count()), "E-TYPE");
  assert.equal(code(() => probe.groupBy("s").agg(() => ({ rows: count() })).sortBy((r) => r.rows.sum().over()).withTotals()), "E-TYPE");

  const pivAuto = probe.pivot({ by: "s", on: "e", total: true });
  assert.deepEqual(cols(pivAuto).map((c) => c.name), ["s", "up", "down", "total"]);
  assert.equal(code(() => probe.pivot({ by: "s", on: "s" } as never)), "E-TYPE");
  assert.equal(code(() => probe.pivot({ on: "e", values: [] })), "E-TYPE");
  assert.equal(code(() => probe.pivot({ on: "a" as never, values: ["x"] })), "E-TYPE");
  assert.equal(code(() => probe.pivot({ on: "e", agg: (r) => r.n as never })), "E-COMBO");
  assert.equal(code(() => probe.pivot({ on: "e", agg: () => sql`count()`.as(t.UInt64) as never })), "E-COMBO");
  assert.equal(code(() => probe.pivot({ on: "e", agg: () => chdf.rank({ orderBy: "n" }) as never })), "E-COMBO");
  assert.equal(code(() => probe.pivot({ by: "s", on: "e", total: "up" })), "E-DUPCOL");

  // 9. Role-defaulted resample.on
  const timed = probe.withRoles({ eventTime: "ts" });
  assert.equal(
    bytes(timed.resample("1d").agg(() => ({ rows: count() }))),
    bytes(timed.resample("1d", { on: "ts" }).agg(() => ({ rows: count() }))),
  );
  assert.equal(code(() => probe.resample("1d").agg(() => ({ rows: count() }))), "E-ROLE");
});

test("L10, L11 [fixture]: (decision 0191, #577) tableRef() supports \"db.table\" shorthand and inline { roles } matching .withRoles() identically", () => {
  const code = (fn: () => unknown): string => {
    try {
      fn();
      return "ok";
    } catch (e) {
      return e instanceof ChdfError ? e.code : String(e);
    }
  };
  const spec = {
    ts: t.DateTime64(3, "UTC"),
    ingested_at: t.DateTime64(3, "UTC"),
    sym: t.String,
    amount: t.Float64,
    venue: t.String,
  };
  const inlineRoles = {
    eventTime: "ts" as const,
    knownAt: "ingested_at" as const,
    assumedLag: "15m" as const,
    measures: { amount: { kind: "additive" as const, currency: "USD" } },
    dimensions: { venue: { values: ["NYSE", "NASDAQ"] as const } },
    identifiers: { sym: "ticker" as const },
  };

  // Shorthand without roles matches 3-arg tableRef identically.
  const shortPlain = tableRef("analytics.events", spec);
  const longPlain = tableRef("analytics", "events", spec);
  assert.equal(bytes(shortPlain), bytes(longPlain));
  assert.equal(planHash(shortPlain.toIR()), planHash(longPlain.toIR()));
  assert.deepEqual(shortPlain.sql(), longPlain.sql());

  // Inline { roles } on both shorthand and 4-arg overloads matches .withRoles(roles) identically.
  const chained = longPlain.withRoles(inlineRoles);
  const shortWithRoles = tableRef("analytics.events", spec, { roles: inlineRoles });
  const longWithRoles = tableRef("analytics", "events", spec, { roles: inlineRoles });
  assert.equal(bytes(shortWithRoles), bytes(chained));
  assert.equal(bytes(longWithRoles), bytes(chained));
  assert.equal(planHash(shortWithRoles.toIR()), planHash(chained.toIR()));
  assert.equal(planHash(longWithRoles.toIR()), planHash(chained.toIR()));
  assert.equal(chdf.toSource(shortWithRoles.toIR()), chdf.toSource(chained.toIR()));
  assert.deepEqual(shortWithRoles.roles(), chained.roles());
  assert.deepEqual(longWithRoles.roles(), chained.roles());

  // Untyped (dynamic) shorthand with and without inline { roles }.
  const dynShort = tableRef("analytics.events");
  const dynLong = tableRef("analytics", "events");
  assert.equal(bytes(dynShort), bytes(dynLong));
  const dynShortRoles = tableRef("analytics.events", { roles: { appendOnly: true } });
  const dynLongRoles = tableRef("analytics", "events", { roles: { appendOnly: true } });
  const dynChained = dynLong.withRoles({ appendOnly: true });
  assert.equal(bytes(dynShortRoles), bytes(dynChained));
  assert.equal(bytes(dynLongRoles), bytes(dynChained));

  // Column literally named "roles" is recognized as a column spec, not TableRefOptions.
  const hasRolesCol = tableRef("analytics.users", { roles: t.String });
  assert.deepEqual(schema(hasRolesCol), ["roles: String"]);
  assert.deepEqual(hasRolesCol.roles().roles, {});
  const hasRolesColWithOpts = tableRef("analytics.users", { roles: t.String }, { roles: { dimensions: { roles: { values: ["admin", "viewer"] } } } });
  assert.deepEqual(schema(hasRolesColWithOpts), ["roles: String"]);
  assert.deepEqual(hasRolesColWithOpts.roles().roles.dimensions, [["roles", { values: ["admin", "viewer"] }]]);

  // t.Brand() columns compose with inline { roles } cleanly.
  const branded = tableRef(
    "analytics.orders",
    { cusip: t.Brand("cusip"), ts: t.DateTime64(3, "UTC") },
    { roles: { eventTime: "ts", knownAt: "ts" } },
  );
  const brandedChained = tableRef("analytics", "orders", { cusip: t.Brand("cusip"), ts: t.DateTime64(3, "UTC") })
    .withRoles({ eventTime: "ts", knownAt: "ts" });
  assert.equal(bytes(branded), bytes(brandedChained));
  assert.deepEqual(branded.roles().roles.identifiers, [["cusip", { scheme: "cusip" }]]);
  assert.equal(branded.roles().roles.eventTime, "ts");

  // Undefined / empty options match omitting options.
  assert.equal(bytes(tableRef("analytics.events", spec, undefined)), bytes(shortPlain));
  assert.equal(bytes(tableRef("analytics.events", spec, {})), bytes(shortPlain));
  assert.equal(bytes(tableRef("analytics", "events", spec, {})), bytes(longPlain));

  // Malformed qualified names, unknown option keys, extra args, and invalid inline roles fail clearly.
  for (const bad of ["events", ".events", "analytics.", "a.b.c", ""]) {
    assert.equal(code(() => (tableRef as any)(bad)), "E-NAME", `tableRef(${JSON.stringify(bad)})`);
    assert.equal(code(() => (tableRef as any)(bad, spec)), "E-NAME", `tableRef(${JSON.stringify(bad)}, spec)`);
  }
  assert.equal(code(() => (tableRef as any)("analytics.events", spec, { badOpt: 1 })), "E-TYPE");
  assert.equal(code(() => (tableRef as any)("analytics", "events", spec, { badOpt: 1 })), "E-TYPE");
  assert.equal(code(() => (tableRef as any)("analytics", "events", spec, {}, "extra")), "E-TYPE");
  assert.equal(code(() => tableRef("analytics.events", spec, { roles: { eventTime: "missing_ts" as never } })), "E-NAME");
});

test("L1, L2, L8, L11, L15, S8, S9 [fixture]: (decision 0189, #571) window(), single-call rankings, lag/lead + default, mapped asofJoin, fullJoin, crossJoin, and inline join select", () => {
  const bytes = (frame: AnyFrame): string => canonicalize(frame.toIR());
  const code = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof ChdfError, `expected ChdfError, got ${String(error)}`);
      return error.code;
    }
    assert.fail("expected ChdfError");
  };

  const ordered = probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" });

  // 1. Reusable window() spec: frozen, non-thenable, own-data-only spread, identical IR to manual .over()/.cum()/.roll()
  const w = chdf.window({ by: "s", orderBy: ["ts", "n"] });
  assert.ok(Object.isFrozen(w));
  assert.equal("then" in w, false);
  assert.deepEqual(Object.keys(w), ["by", "orderBy"]);
  assert.deepEqual({ ...w, default: 0 }, { by: "s", orderBy: ["ts", "n"], default: 0 });
  const wRoll = chdf.window({ by: "s", orderBy: ["ts", "n"], rows: 3, minPeriods: 2 });
  assert.ok(Object.isFrozen(wRoll));
  assert.equal(code(() => chdf.window({ rows: 3, window: "5m" } as never)), "E-TYPE");
  assert.equal(code(() => chdf.window({ rows: 0 })), "E-TYPE");
  assert.equal(code(() => chdf.window({ window: "1mo" } as never)), "E-TYPE");
  assert.equal(code(() => chdf.window({ by: "s", minPeriods: 2 } as never)), "E-TYPE");

  // .over(w), .cum(w), .roll(w), .over(wRoll)
  assert.equal(
    bytes(ordered.assign((r) => ({ v: r.n.sum().over(w) }))),
    bytes(ordered.assign((r) => ({ v: r.n.sum().over({ by: "s" }) }))),
  );
  assert.equal(
    bytes(ordered.assign((r) => ({ v: r.n.sum().cum(w) }))),
    bytes(ordered.assign((r) => ({ v: r.n.sum().cum({ by: "s", orderBy: ["ts", "n"] }) }))),
  );
  assert.equal(
    bytes(ordered.assign((r) => ({ v: r.x.mean().over(wRoll) }))),
    bytes(ordered.assign((r) => ({ v: r.x.mean().roll({ by: "s", orderBy: ["ts", "n"], rows: 3, minPeriods: 2 }) }))),
  );
  assert.equal(
    bytes(ordered.assign((r) => ({ v: r.x.mean().roll(wRoll) }))),
    bytes(ordered.assign((r) => ({ v: r.x.mean().over(wRoll) }))),
  );
  assert.equal(code(() => probe.c.n.sum().roll(w as never)), "E-TYPE");
  assert.equal(code(() => probe.c.n.sum().cum(wRoll as never)), "E-TYPE");
  assert.equal(code(() => wRoll.rowNumber()), "E-COMBO");

  // Bound w.* rankings & single-call rankings match .over() IR byte-for-byte
  assert.equal(
    bytes(ordered.assign(() => ({ rn: w.rowNumber(), rk: w.rank(), dr: w.denseRank(), nt: w.ntile(4), pr: w.percentRank(), cd: w.cumeDist() }))),
    bytes(ordered.assign(() => ({
      rn: chdf.rowNumber({ by: "s", orderBy: ["ts", "n"] }),
      rk: chdf.rank({ by: "s", orderBy: ["ts", "n"] }),
      dr: chdf.denseRank({ by: "s", orderBy: ["ts", "n"] }),
      nt: chdf.ntile(4, { by: "s", orderBy: ["ts", "n"] }),
      pr: chdf.percentRank({ by: "s", orderBy: ["ts", "n"] }),
      cd: chdf.cumeDist({ by: "s", orderBy: ["ts", "n"] }),
    }))),
  );
  assert.equal(
    bytes(ordered.assign((r) => ({ nv: w.nthValue(r.n, 2) }))),
    bytes(ordered.assign((r) => ({ nv: chdf.nthValue(r.n, 2, { by: "s", orderBy: ["ts", "n"] }) }))),
  );
  assert.equal(
    bytes(ordered.assign((r) => ({ nv: chdf.nthValue(r.n, 2, w) }))),
    bytes(ordered.assign((r) => ({ nv: chdf.nthValue(r.n, 2, { orderBy: ["ts", "n"] }).over({ by: "s" }) }))),
  );
  // Explicit orderBy on ranking takes precedence over w.orderBy
  assert.equal(
    bytes(ordered.assign(() => ({ rk: chdf.rank({ orderBy: "x" }).over(w) }))),
    bytes(ordered.assign(() => ({ rk: chdf.rank({ orderBy: "x" }).over({ by: "s" }) }))),
  );
  // WindowSpec with orderBy only (no by) also produces unpartitioned single-call Expr
  const wNoBy = chdf.window({ orderBy: ["ts", "n"] });
  assert.equal(
    bytes(ordered.assign(() => ({ rk: wNoBy.rank() }))),
    bytes(ordered.assign(() => ({ rk: chdf.rank({ orderBy: ["ts", "n"] }).over() }))),
  );

  // 2. lag / lead + out-of-bounds default option
  assert.equal(
    bytes(ordered.assign((r) => ({ a: r.n.lag(), b: r.n.lag(2, w), c: r.n.lead(), d: r.n.lead(2, w) }))),
    bytes(ordered.assign((r) => ({ a: r.n.shift(1), b: r.n.shift(2, { by: "s", orderBy: ["ts", "n"] }), c: r.n.shift(-1), d: r.n.shift(-2, { by: "s", orderBy: ["ts", "n"] }) }))),
  );
  assert.equal(code(() => probe.c.n.lag(-1)), "E-TYPE");
  assert.equal(code(() => probe.c.n.lead(-1)), "E-TYPE");
  assert.equal(code(() => probe.c.n.lag(1.5)), "E-TYPE");
  assert.equal(code(() => probe.c.n.lead(1.5)), "E-TYPE");
  assert.equal(code(() => probe.c.n.lag(1, wRoll as never)), "E-TYPE");
  // Non-nullable receiver + non-nullable default compiles to non-nullable column; nullable receiver stays nullable
  const withDefs = ordered.assign((r) => ({
    n_def: r.n.lag(1, { ...w, default: 0 }),
    q_def: r.q.lag(1, { ...w, default: 0 }),
    n_null_def: r.n.lag(1, { ...w, default: null }),
  }));
  const defCols = withDefs.info().fields;
  assert.equal(defCols.find((f) => f.name === "n_def")?.nullable, false);
  assert.equal(defCols.find((f) => f.name === "q_def")?.nullable, true);
  assert.equal(defCols.find((f) => f.name === "n_null_def")?.nullable, true);
  // Zero-shift lag/lead equals shift(0) with matching default handling
  assert.equal(
    bytes(ordered.assign((r) => ({ same: r.n.lag(0, { ...w, default: 99 }) }))),
    bytes(ordered.assign((r) => ({ same: r.n.shift(0, { by: "s", orderBy: ["ts", "n"], default: 99 }) }))),
  );
  assert.equal(
    bytes(ordered.assign((r) => ({ same: r.n.lead(0, w) }))),
    bytes(ordered.assign((r) => ({ same: r.n.shift(0, { by: "s", orderBy: ["ts", "n"] }) }))),
  );

  // 3. asofJoin mapped & mixed keys + role-defaulted tieBreak
  const otherRenamed = tableRef("probe", "other_m", { rn_key: t.UInt32, ts2: t.DateTime64(3, "UTC"), seq: t.UInt64, y: t.String });
  const asofMapped = probe.asofJoin(otherRenamed, { on: { n: "rn_key" }, time: ["ts", "ts2"], tieBreak: "seq" });
  assert.ok(asofMapped.info().fields.some((f) => f.name === "n"));
  assert.ok(!asofMapped.info().fields.some((f) => f.name === "rn_key"));
  assert.ok(asofMapped.info().fields.some((f) => f.name === "y"));
  // Mixed JoinOn array on both join() and asofJoin()
  const otherMixed = tableRef("probe", "other_mix", { n: t.UInt32, s2: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, y: t.String });
  const jMixed = probe.leftJoin(otherMixed, { on: ["n", { s: "s2" }], select: ["y"] });
  assert.ok(jMixed.info().fields.some((f) => f.name === "y"));
  assert.ok(!jMixed.info().fields.some((f) => f.name === "s2"));
  assert.ok(!jMixed.info().fields.some((f) => f.name === "seq"));
  const asofMixed = probe.asofJoin(otherMixed, { on: ["n", { s: "s2" }], time: ["ts", "ts"], tieBreak: "seq", select: { ry: "y" } });
  assert.ok(asofMixed.info().fields.some((f) => f.name === "ry"));
  assert.ok(!asofMixed.info().fields.some((f) => f.name === "y"));
  // Role-defaulted tieBreak: tieBreakSeq, uniqueOrder, uniqueKeys, and E-TYPE when unroled
  const rTieSeq = other.withRoles({ eventTime: "ts", tieBreakSeq: "seq" });
  assert.equal(
    bytes(probe.asofJoin(rTieSeq, { on: "n", time: ["ts", "ts"] })),
    bytes(probe.asofJoin(rTieSeq, { on: "n", time: ["ts", "ts"], tieBreak: "seq" })),
  );
  const rUniqOrd = other.withRoles({ entityKeys: ["n"], eventTime: "ts", uniqueOrder: true });
  assert.equal(
    bytes(probe.asofJoin(rUniqOrd, { on: "n", time: ["ts", "ts"] })),
    bytes(probe.asofJoin(rUniqOrd, { on: "n", time: ["ts", "ts"], tieBreak: "unique" })),
  );
  const rUniqKeys = other.withRoles({ entityKeys: ["n"], uniqueKeys: true });
  assert.equal(
    bytes(probe.asofJoin(rUniqKeys, { on: "n", time: ["ts", "ts"] })),
    bytes(probe.asofJoin(rUniqKeys, { on: "n", time: ["ts", "ts"], tieBreak: "unique" })),
  );
  // Role mismatch (entityKeys not covered by on) must still throw E-TYPE
  assert.equal(code(() => probe.asofJoin(other.withRoles({ entityKeys: ["n", "y"], eventTime: "ts", uniqueOrder: true }), { on: "n", time: ["ts", "ts"] })), "E-TYPE");
  assert.equal(code(() => probe.asofJoin(other, { on: "n", time: ["ts", "ts"] })), "E-TYPE");

  // 4. fullJoin, crossJoin, and inline { select }
  assert.equal(
    bytes(probe.fullJoin(other, { on: "n", suffix: "_o" })),
    bytes(probe.join(other, { on: "n", how: "full", suffix: "_o" })),
  );
  const cjBare = probe.crossJoin(other, { where: (l, r) => l.x.lt(r.x), suffix: "_r" });
  const cjBarePlan = cjBare.toIR();
  assert.equal(cjBarePlan.root.kind, "join");
  assert.equal((cjBarePlan.root as { how: string }).how, "cross");
  assert.deepEqual((cjBarePlan.root as { on: readonly string[] }).on, []);
  const cj = probe.crossJoin(other, { where: (l, r) => l.x.lt(r.x), suffix: "_r", select: ["y"] });
  const cjPlan = cj.toIR();
  assert.equal(cjPlan.root.kind, "project");
  assert.equal((cjPlan.root as { source: { kind: string; how: string } }).source.kind, "join");
  assert.equal((cjPlan.root as { source: { kind: string; how: string } }).source.how, "cross");
  assert.ok(cj.info().fields.some((f) => f.name === "y"));
  assert.ok(!cj.info().fields.some((f) => f.name === "x_r"));
  // Canonical bytes + toSource/parseSource round-trip for crossJoin
  const cjSrc = chdf.toSource(cjBarePlan);
  const cjParsed = chdf.parseSource(cjSrc, { mode: "safe" });
  assert.equal(canonicalize(cjParsed), canonicalize(cjBarePlan));
  assert.equal(canonicalize(loadPlan(canonicalize(cjBarePlan), { mode: "safe" })), canonicalize(cjBarePlan));
  // Inline select validation errors
  assert.equal(code(() => probe.leftJoin(other, { on: "n", select: ["missing"] as never })), "E-NAME");
  assert.equal(code(() => probe.crossJoin(other, { select: [] })), "E-TYPE");
  assert.equal(code(() => probe.crossJoin(other, { select: { dup: "y", dup2: "missing" } as never })), "E-NAME");
  // loadPlan rejects cross join with non-empty on or forbidden options
  assert.equal(
    code(() => loadPlan(canonicalize(cjBarePlan).replace('"on":[]', '"on":["n"]'), { mode: "safe" })),
    "E-IR",
  );
});

test("L1, L2, L10, L11 [fixture]: (decision 0193, #580) builders validate centered/forward roll, sample, quantiles, topK, windowFunnel, unpivot, withRollup, and withCube", () => {
  const tbl = tableRef("probe", "w580_b", {
    sym: t.String,
    venue: t.String,
    ts: t.DateTime64(3, "UTC"),
    id: t.UInt64,
    px: t.Float64,
    bid: t.Int32,
    ask: t.Nullable(t.Float64),
    tags: t.Array(t.String),
    flag: t.Bool,
  });

  // 1. Centered & forward roll() canonicalization & validations
  // roll({ preceding: 2, following: 0 }) canonicalizes identically to roll({ rows: 3 })!
  const rTrailing = tbl.assign((r) => ({ ma: r.px.mean().roll({ rows: 3, by: "sym", orderBy: ["ts", "id"] }) }));
  const rPrecZero = tbl.assign((r) => ({ ma: r.px.mean().roll({ preceding: 2, following: 0, by: "sym", orderBy: ["ts", "id"] }) }));
  assert.equal(bytes(rTrailing), bytes(rPrecZero));
  assert.equal(planHash(rTrailing.toIR()), planHash(rPrecZero.toIR()));

  // Time roll({ preceding: "1h", following: "0ns" }) canonicalizes identically to roll({ window: "1h" })!
  const tTrailing = tbl.assign((r) => ({ ma: r.px.mean().roll({ window: "1h", on: "ts", by: "sym" }) }));
  const tPrecZero = tbl.assign((r) => ({ ma: r.px.mean().roll({ preceding: "1h", following: "0ns", on: "ts", by: "sym" }) }));
  assert.equal(bytes(tTrailing), bytes(tPrecZero));

  // Reusable window({ preceding, following }) works through .roll(w) and .over(w)
  const wCentered = chdf.window({ preceding: 1, following: 2, by: "sym", orderBy: ["ts", "id"] });
  assert.equal(wCentered.preceding, 1);
  assert.equal(wCentered.following, 2);
  const byRoll = tbl.assign((r) => ({ ma: r.px.mean().roll(wCentered) }));
  const byOver = tbl.assign((r) => ({ ma: r.px.mean().over(wCentered) }));
  assert.equal(bytes(byRoll), bytes(byOver));

  // Row-based roll({ preceding: 0, following: 0 }) is a 1-row window identical to roll({ rows: 1 }); zero-span time roll rejects with E-TYPE
  assert.equal(
    bytes(tbl.assign((r) => ({ ma: r.px.mean().roll({ preceding: 0, following: 0, orderBy: ["ts", "id"] }) }))),
    bytes(tbl.assign((r) => ({ ma: r.px.mean().roll({ rows: 1, orderBy: ["ts", "id"] }) }))),
  );
  assert.equal(code(() => tbl.c.px.mean().roll({ preceding: "0ns", following: "0ns", on: "ts" })), "E-TYPE");
  assert.equal(code(() => tbl.c.px.mean().roll({ rows: 3, preceding: 2, orderBy: "ts" } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.px.mean().roll({ rows: 3, following: 1, orderBy: "ts" } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.px.mean().roll({ preceding: -1, following: 1, orderBy: "ts" })), "E-TYPE");
  assert.equal(code(() => tbl.c.px.mean().roll({ preceding: "1h", following: 2, on: "ts" } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.px.mean().roll({ preceding: "1mo" as never, following: "1h", on: "ts" })), "E-TYPE");
  assert.equal(code(() => tbl.c.px.mean().roll({ window: "1h", following: "30m", on: "ts" } as never)), "E-TYPE");

  // 2. Frame.sample() validations + A-SAMPLE-NO-KEY advisory + View refusal
  assert.equal(bytes(tbl.sample(0.1)), bytes(tbl.sample(0.1, {})));
  assert.equal(code(() => tbl.sample(0)), "E-TYPE");
  assert.equal(code(() => tbl.sample(-0.5)), "E-TYPE");
  assert.equal(code(() => tbl.sample(1.5)), "E-TYPE");
  assert.equal(code(() => tbl.sample(0.5, { offset: 1 })), "E-TYPE");
  assert.equal(code(() => tbl.sample(0.5, { offset: -0.1 })), "E-TYPE");
  assert.equal(code(() => tbl.sample(100, { offset: -1 })), "E-TYPE");
  assert.equal(code(() => tbl.filter((r) => r.flag).sample(0.5)), "E-TYPE");
  assert.equal(code(() => tbl.sample(0.5).sample(0.5)), "E-TYPE");
  // final().sample(), sample().final(), and withRoles().sample() / sample().withRoles() produce identical canonical IR!
  assert.equal(bytes(tbl.final().sample(0.25)), bytes(tbl.sample(0.25).final()));
  assert.equal(bytes(tbl.withRoles({ eventTime: "ts" }).sample(0.25)), bytes(tbl.sample(0.25).withRoles({ eventTime: "ts" })));

  // Snapshot with no samplingKey emits A-SAMPLE-NO-KEY; snapshot with samplingKey does not
  const noKeyAdvice = model.db.probe.listed.sample(0.1).advise();
  assert.ok(noKeyAdvice.some((a) => a.code === "A-SAMPLE-NO-KEY"), noKeyAdvice.text);

  const sampledMt = chdf.catalog(
    snapshotOf([{ ...snapshot.tables[0]!, engine: "MergeTree", sortingKey: ["n"], primaryKey: ["n"], samplingKey: "n" }]),
  );
  assert.ok(!(sampledMt.db as any).probe.listed.sample(0.1).advise().some((a: { code: string }) => a.code === "A-SAMPLE-NO-KEY"));
  const viewCat = chdf.catalog(snapshotOf([{ ...snapshot.tables[0]!, engine: "View", isView: true, viewKind: "view" }]));
  assert.equal(code(() => (viewCat.db as any).probe.listed.sample(0.1)), "E-TYPE");

  // 3. quantiles(), topK(), windowFunnel() validations & types
  const aggFrame = tbl.groupBy("sym").agg((r) => ({
    qs: r.px.quantiles([0.5, 0.9]),
    tk: r.ask.topK(3, { loadFactor: 4 }),
    wf: chdf.windowFunnel("1h", r.ts, r.flag, r.px.gt(0)),
  }));
  assert.deepEqual(schema(aggFrame), ["sym: String", "qs: Array(Float64)", "tk: Array(Float64)", "wf: UInt8"]);
  // Event-time default on windowFunnel({ window, conditions })
  const wfRole = tbl.withRoles({ eventTime: "ts" }).agg((r) => ({
    wf: chdf.windowFunnel({ window: "1h", conditions: [r.flag] }),
  }));
  assert.deepEqual(schema(wfRole), ["wf: UInt8"]);
  assert.equal(code(() => tbl.agg((r) => ({ wf: chdf.windowFunnel({ window: "1h", conditions: [r.flag] }) }))), "E-ROLE");

  assert.equal(code(() => tbl.c.px.quantiles([])), "E-TYPE");
  assert.equal(code(() => tbl.c.px.quantiles([1.5])), "E-TYPE");
  assert.equal(code(() => tbl.c.px.quantiles([-0.1])), "E-TYPE");
  assert.equal(code(() => (tbl.c.sym as any).quantiles([0.5])), "E-TYPE");
  assert.equal(code(() => tbl.c.sym.topK(0)), "E-TYPE");
  assert.equal(code(() => tbl.c.sym.topK(2.5)), "E-TYPE");
  assert.equal(code(() => tbl.c.sym.topK(2, { loadFactor: 0 })), "E-TYPE");
  assert.equal(code(() => tbl.agg((r) => ({ bad: r.sym.topK(2).distinct() })).sql()), "E-COMBO");
  assert.equal(code(() => tbl.agg((r) => ({ bad: chdf.windowFunnel("1h", r.ts, r.flag).distinct() })).sql()), "E-COMBO");
  assert.equal(code(() => tbl.agg((r) => ({ bad: (chdf.windowFunnel as any)("1h", r.ts) }))), "E-TYPE");
  assert.equal(code(() => tbl.agg((r) => ({ bad: chdf.windowFunnel("1h", r.id, r.flag) }))), "E-TYPE");
  assert.equal(code(() => tbl.agg((r) => ({ bad: chdf.windowFunnel(10, r.ts, r.flag) }))), "E-TYPE");
  assert.equal(code(() => tbl.agg((r) => ({ bad: chdf.windowFunnel({ window: "1h", on: r.ts, conditions: [r.flag], mode: "bad" as never }) }))), "E-TYPE");
  assert.equal(code(() => tbl.select((r) => ({ bad: r.px.quantiles([0.5]).roll({ rows: 2, orderBy: "id" }) })).sql()), "E-CAPABILITY");
  assert.equal(code(() => tbl.select((r) => ({ bad: r.sym.topK(2).roll({ rows: 2, orderBy: "id" }) })).sql()), "E-CAPABILITY");

  // 4. Frame.unpivot() schema widening & validations
  assert.deepEqual(
    schema(tbl.unpivot({ columns: ["px", "bid"] })),
    ["sym: String", "venue: String", "ts: DateTime64(3, 'UTC')", "id: UInt64", "ask: Nullable(Float64)", "tags: Array(String)", "flag: Bool", "name: String", "value: Float64"],
  );
  assert.deepEqual(
    schema(tbl.unpivot({ columns: ["px", "ask"], nameAs: "metric", valueAs: "val" })),
    ["sym: String", "venue: String", "ts: DateTime64(3, 'UTC')", "id: UInt64", "bid: Int32", "tags: Array(String)", "flag: Bool", "metric: String", "val: Nullable(Float64)"],
  );
  assert.equal(code(() => tbl.unpivot({ columns: [] })), "E-TYPE");
  assert.equal(code(() => tbl.unpivot({ columns: ["px", "px"] })), "E-DUPCOL");
  assert.equal(code(() => tbl.unpivot({ columns: ["px", "sym"] })), "E-TYPE");
  assert.equal(code(() => tbl.unpivot({ columns: ["px", "bid"], nameAs: "sym" })), "E-DUPCOL");
  assert.equal(code(() => tbl.unpivot({ columns: ["px", "bid"], nameAs: "x", valueAs: "x" })), "E-DUPCOL");
  assert.equal(code(() => tbl.unpivot({ columns: ["px", "bid"], nameAs: "_chdf_x" })), "E-NAME");

  // 5. Grouped.withRollup() & Grouped.withCube() schema & validations
  const rollF = tbl.groupBy("sym", "venue").withRollup().agg((r) => ({ n: count(), total: r.px.sum() }));
  assert.deepEqual(schema(rollF), ["sym: Nullable(String)", "venue: Nullable(String)", "n: UInt64", "total: Float64"]);
  const cubeF = tbl.groupBy("sym", "venue").withCube().count("rows");
  assert.deepEqual(schema(cubeF), ["sym: Nullable(String)", "venue: Nullable(String)", "rows: UInt64"]);
  assert.equal(code(() => tbl.groupBy("sym").withRollup().withCube()), "E-TYPE");
  assert.equal(code(() => tbl.groupBy("sym").withRollup().withTotals()), "E-TYPE");
  assert.equal(code(() => tbl.groupBy("sym").withTotals().withCube()), "E-TYPE");
  assert.equal(code(() => tbl.groupBy("sym").withRollup().agg(() => ({ n: count() }), { totals: true })), "E-TYPE");
  assert.equal(code(() => tbl.groupBy("tags").withRollup()), "E-TYPE");
  assert.equal(code(() => tbl.groupBy("tags").withCube()), "E-TYPE");
});

test("L8, L10, L11, S8, S9, S15 [fixture]: (#613) tableRef({ roles }).final()/insertInto(), insertInto(sample) refusal, pivot Date & dictGet, mapped join select right keys, and arrayCol filter map", () => {
  const bytes = (frame: AnyFrame): string => canonicalize(frame.toIR());
  const code = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof ChdfError, `expected ChdfError, got ${String(error)}`);
      return error.code;
    }
    assert.fail("expected ChdfError");
  };

  // 1. tableRef(..., { roles }).final() and insertInto(tableRef(..., { roles })) unwrap annotate; insertInto(sample) fails
  const baseSpec = {
    id: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    v: t.Int32,
  };
  const plain = tableRef("probe.t613", baseSpec);
  const roled = tableRef("probe.t613", baseSpec, { roles: { eventTime: "ts", knownAt: { column: "ts" } } });

  assert.equal(bytes(roled.final()), bytes(plain.final().withRoles({ eventTime: "ts", knownAt: { column: "ts" } })));
  assert.equal(bytes(roled.final()), bytes(roled.final().final()));
  assert.deepEqual(roled.final().roles(), plain.final().withRoles({ eventTime: "ts", knownAt: { column: "ts" } }).roles());
  assert.equal(roled.final().roles().roles.knownAt?.collapsed, true);
  assert.equal(bytes(roled.final().sample(0.25)), bytes(roled.sample(0.25).final()));
  assert.equal(bytes(roled.final().sample(0.25)), bytes(plain.final().sample(0.25).withRoles({ eventTime: "ts", knownAt: { column: "ts" } })));
  // Multi-annotate unwrap and post-verb refusal
  assert.equal(
    bytes(roled.withRoles({ entityKeys: ["id"] }).final()),
    bytes(plain.final().withRoles({ eventTime: "ts", knownAt: { column: "ts" } }).withRoles({ entityKeys: ["id"] })),
  );
  assert.equal(code(() => roled.filter((r) => r.v.gt(0)).withRoles({ entityKeys: ["id"] }).final()), "E-TYPE");
  // View wrapped with withRoles still rejects .final()
  const viewCat = chdf.catalog(snapshotOf([{ ...snapshot.tables[0]!, engine: "View", isView: true, viewKind: "view" }]));
  assert.equal(code(() => (viewCat.db as any).probe.listed.withRoles({ entityKeys: ["n"] }).final()), "E-TYPE");
  // insertInto accepts tableRef(..., { roles }) and rejects sample() / final()
  assert.equal(plain.insertInto(roled).sql, plain.insertInto(plain).sql);
  assert.equal(code(() => plain.insertInto(plain.sample(0.5))), "E-TYPE");
  assert.equal(code(() => plain.insertInto(roled.sample(0.5))), "E-TYPE");
  assert.equal(code(() => plain.insertInto(roled.final())), "E-TYPE");

  // 2. pivot() Date literal handling & restrictAgg() walking dictGet
  const pTbl = tableRef("probe.piv613", {
    grp: t.String,
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime("UTC"),
    ts64: t.DateTime64(3, "UTC"),
    v: t.Int32,
    key: t.UInt32,
    fb: t.String,
  });
  const d1 = new Date("2025-01-01T00:00:00Z");
  const d2 = new Date("2025-01-02T00:00:00Z");
  assert.equal(
    bytes(pTbl.pivot({ by: "grp", on: "d", values: [d1, d2], agg: (r) => r.v.sum() })),
    bytes(pTbl.pivot({ by: "grp", on: "d", values: ["2025-01-01", "2025-01-02"], agg: (r) => r.v.sum() })),
  );
  assert.equal(
    bytes(pTbl.pivot({ by: "grp", on: "d32", values: [new Date("1950-06-15T00:00:00Z"), d1], agg: (r) => r.v.sum() })),
    bytes(pTbl.pivot({ by: "grp", on: "d32", values: ["1950-06-15", "2025-01-01"], agg: (r) => r.v.sum() })),
  );
  // Pre-1970 UTC midnight Date fails range check on Date (1970..2149)
  assert.equal(code(() => pTbl.pivot({ by: "grp", on: "d", values: [new Date("1950-06-15T00:00:00Z")] })), "E-TYPE");
  // Non-midnight UTC Date fails S15 on Date / Date32; invalid Date fails with E-TYPE (not RangeError)
  assert.equal(code(() => pTbl.pivot({ by: "grp", on: "d", values: [new Date("2025-01-01T12:30:00Z")] })), "E-TYPE");
  assert.equal(code(() => pTbl.pivot({ by: "grp", on: "d32", values: [new Date("2025-01-01T00:00:00.500Z")] })), "E-TYPE");
  assert.equal(code(() => pTbl.pivot({ by: "grp", on: "d", values: [new Date(NaN)] })), "E-TYPE");
  assert.equal(code(() => pTbl.pivot({ by: "grp", on: "ts", values: [new Date(NaN)] })), "E-TYPE");
  // DateTime / DateTime64 pivot with Date values still succeeds
  const dtPiv = pTbl.pivot({ by: "grp", on: "ts", values: [new Date("2025-01-01T12:30:00Z")], agg: (r) => r.v.sum() });
  assert.deepEqual(schema(dtPiv), ["grp: String", "2025-01-01T12:30:00.000Z: Int64"]);

  // restrictAgg() walks dictGet keys AND default!
  const dictPiv = pTbl.pivot({
    by: "grp",
    on: "d",
    values: ["2025-01-01", "2025-01-02"],
    agg: (r) => chdf.dictGet("probe.labels", "name", r.key.argMax(r.ts), { default: r.fb.any() }).as(t.String),
  });
  const dictPivRoot = dictPiv.toIR().root as { kind: string; measures: readonly (readonly [string, any])[] };
  assert.equal(dictPivRoot.kind, "aggregate");
  for (const [, exprNode] of dictPivRoot.measures) {
    assert.equal(exprNode.kind, "as");
    assert.equal(exprNode.arg.kind, "dictGet");
    assert.equal(exprNode.arg.keys[0].kind, "agg");
    assert.notEqual(exprNode.arg.keys[0].where, null, "dictGet key agg must be restricted by pivot predicate");
    assert.equal(exprNode.arg.default.kind, "agg");
    assert.notEqual(exprNode.arg.default.where, null, "dictGet default agg must be restricted by pivot predicate");
  }

  // 3. Mapped-key & same-named join({ select }) keeping explicitly selected right keys
  const orders = tableRef("probe.ord613", { order_id: t.UInt32, user_id: t.UInt32, ts: t.DateTime64(3, "UTC") });
  const users = tableRef("probe.usr613", { id: t.UInt32, name: t.String, r_ts: t.DateTime64(3, "UTC"), seq: t.UInt64 });

  const jMappedInner = orders.join(users, { on: { user_id: "id" }, select: ["id", "name"] });
  assert.deepEqual(schema(jMappedInner), ["order_id: UInt32", "user_id: UInt32", "ts: DateTime64(3, 'UTC')", "id: UInt32", "name: String"]);
  const jMappedLeft = orders.leftJoin(users, { on: { user_id: "id" }, select: ["id", "name"] });
  assert.deepEqual(schema(jMappedLeft), ["order_id: UInt32", "user_id: UInt32", "ts: DateTime64(3, 'UTC')", "id: Nullable(UInt32)", "name: Nullable(String)"]);
  const jMappedSingle = orders.leftJoin(users, { on: { user_id: "id" }, select: "id" });
  assert.deepEqual(schema(jMappedSingle), ["order_id: UInt32", "user_id: UInt32", "ts: DateTime64(3, 'UTC')", "id: Nullable(UInt32)"]);
  const jMappedFull = orders.fullJoin(users, { on: { user_id: "id" }, select: { id: "id", uname: "name" } });
  assert.deepEqual(schema(jMappedFull), ["order_id: Nullable(UInt32)", "user_id: UInt32", "ts: Nullable(DateTime64(3, 'UTC'))", "id: Nullable(UInt32)", "uname: Nullable(String)"]);
  // Same-named key in select follows suffix / E-DUPCOL rules
  const leftId = tableRef("probe.lid613", { id: t.UInt32, x: t.Int32 });
  const jSame = leftId.leftJoin(users, { on: "id", select: ["id", "name"] });
  assert.deepEqual(schema(jSame), ["id: UInt32", "x: Int32", "id_right: Nullable(UInt32)", "name: Nullable(String)"]);
  const jSameSuf = leftId.join(users, { on: "id", suffix: "_r", select: ["id", "name"] });
  assert.deepEqual(schema(jSameSuf), ["id: UInt32", "x: Int32", "id_r: UInt32", "name: String"]);
  const leftCollide = tableRef("probe.lcol613", { id: t.UInt32, id_right: t.UInt32 });
  assert.equal(code(() => leftCollide.join(users, { on: "id", select: ["id", "name"] })), "E-DUPCOL");
  // Mapped-key where left also happens to have a non-key column with right key's name
  const leftHasId = tableRef("probe.lhasid613", { user_id: t.UInt32, id: t.UInt32 });
  const jMappedCollide = leftHasId.leftJoin(users, { on: { user_id: "id" }, select: ["id", "name"] });
  assert.deepEqual(schema(jMappedCollide), ["user_id: UInt32", "id: UInt32", "id_right: Nullable(UInt32)", "name: Nullable(String)"]);
  // asofJoin mapped key in select
  const jAsof = orders.asofJoin(users, { on: { user_id: "id" }, time: ["ts", "r_ts"], tieBreak: "seq", select: ["id", "name"] });
  assert.deepEqual(schema(jAsof), ["order_id: UInt32", "user_id: UInt32", "ts: DateTime64(3, 'UTC')", "id: Nullable(UInt32)", "name: Nullable(String)"]);
  // Schemaless left renames internal __jsel_id back to "id" without leaking internal names
  const dynRoot = tableRef("probe.dyn613").leftJoin(users, { on: { user_id: "id" }, select: ["id", "name"] }).toIR().root as { kind: string; pairs?: readonly (readonly [string, string])[] };
  assert.equal(dynRoot.kind, "rename");
  assert.deepEqual(dynRoot.pairs, [["__jsel_id", "id"]]);

  // 4. filter({ arrayCol: [...] }) equality vs list-of-arrays isIn
  const arrTbl = tableRef("probe.arr613", {
    id: t.UInt32,
    tags: t.Array(t.String),
    ntags: t.Array(t.Nullable(t.String)),
  });
  assert.equal(bytes(arrTbl.filter({ tags: ["a", "b"] })), bytes(arrTbl.filter((r) => r.tags.eq(["a", "b"]))));
  assert.equal(bytes(arrTbl.filter({ tags: [] })), bytes(arrTbl.filter((r) => r.tags.eq([]))));
  assert.equal(bytes(arrTbl.filter({ tags: [["a", "b"], ["c"]] })), bytes(arrTbl.filter((r) => r.tags.isIn([["a", "b"], ["c"]]))));
  assert.equal(bytes(arrTbl.filter({ ntags: ["a", null] })), bytes(arrTbl.filter((r) => r.ntags.eq(["a", null]))));
  assert.equal(code(() => arrTbl.filter({ tags: [1, 2] as never })), "E-TYPE");
  assert.equal(code(() => arrTbl.filter({ tags: "a" as never })), "E-TYPE");
});

test("S3 [fixture]: Frame.filter({ col: null }) preserves S3 with actionable callback hint (#625)", () => {
  const tbl = tableRef("probe.null625", {
    id: t.UInt32,
    note: t.Nullable(t.String),
    "weird col": t.Nullable(t.String),
  });
  // Identifier column: E-TYPE with direct .filter((r) => r.note.isNull()) suggestion
  assert.throws(
    () => tbl.filter({ note: null as never }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /NULL is tested with isNull\(\), never compared/);
      assert.match(err.message, /S3/);
      assert.equal(err.suggestion, "Use a callback predicate: .filter((r) => r.note.isNull()).");
      return true;
    },
  );
  // Non-identifier column: bracket notation in suggestion
  assert.throws(
    () => tbl.filter({ "weird col": null as never }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.equal(err.suggestion, 'Use a callback predicate: .filter((r) => r["weird col"].isNull()).');
      return true;
    },
  );
  // Unknown column still fails with E-NAME before null check
  assert.equal(code(() => tbl.filter({ missing: null } as never)), "E-NAME");
  // undefined continues to be skipped as a no-op
  assert.equal(bytes(tbl.filter({ note: undefined })), bytes(tbl));
  // Schemaless frame also emits the filter-map-specific S3 hint
  const dyn = tableRef("probe.dyn625");
  assert.throws(
    () => dyn.filter({ note: null as never }),
    (err) => err instanceof ChdfError && err.code === "E-TYPE" && err.suggestion === "Use a callback predicate: .filter((r) => r.note.isNull()).",
  );
});

test("S10, S20 [fixture]: role-defaulted asofJoin({ time }) & latestBy(), single-string time, and variadic dedup (#627)", () => {
  const orders = tableRef("t627.orders", {
    sym: t.String,
    venue: t.String,
    ts: t.DateTime64(3, "UTC"),
    d: t.Date,
    seq: t.UInt64,
    px: t.Float64,
  });
  const quotes = tableRef("t627.quotes", {
    sym: t.String,
    ticker: t.String,
    ts: t.DateTime64(3, "UTC"),
    qts: t.DateTime64(3, "UTC"),
    qseq: t.UInt64,
    bid: t.Float64,
  });
  const rOrders = orders.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });
  const rQuotes = quotes.withRoles({ entityKeys: ["sym"], eventTime: "qts", tieBreakSeq: "qseq" });

  // 1. asofJoin: role-defaulted time, omitted options, single-string shared time, mapped keys + inline select
  const asofRoleTime = rOrders.asofJoin(rQuotes, { on: "sym", select: ["bid"] });
  const asofExplicit = rOrders.asofJoin(rQuotes, { on: "sym", time: ["ts", "qts"], tieBreak: "qseq", select: ["bid"] });
  assert.equal(bytes(asofRoleTime), bytes(asofExplicit));

  // Omitted options entirely (pure temporal asofJoin when both sides have eventTime and right has tieBreakSeq)
  assert.equal(
    bytes(rOrders.asofJoin(rQuotes)),
    bytes(rOrders.asofJoin(rQuotes, { time: ["ts", "qts"], tieBreak: "qseq" })),
  );
  assert.equal(bytes(rOrders.asofJoin(rQuotes, undefined)), bytes(rOrders.asofJoin(rQuotes, {})));

  // Role-defaulted time + uniqueOrder tieBreak default + mapped on + select
  const rQuotesUniq = quotes.withRoles({ entityKeys: ["ticker"], eventTime: "qts", uniqueOrder: true });
  assert.equal(
    bytes(rOrders.asofJoin(rQuotesUniq, { on: { sym: "ticker" }, select: ["bid"] })),
    bytes(rOrders.asofJoin(rQuotesUniq, { on: { sym: "ticker" }, time: ["ts", "qts"], tieBreak: "unique", select: ["bid"] })),
  );

  // Single-string shared time: "ts" desugars identically to ["ts", "ts"]
  const asofSingleStr = orders.asofJoin(quotes, { on: "sym", time: "ts", tieBreak: "qseq" });
  assert.equal(bytes(asofSingleStr), bytes(orders.asofJoin(quotes, { on: "sym", time: ["ts", "ts"], tieBreak: "qseq" })));

  // toSource() / parseSource() / loadPlan() round-trip on canonical nodes
  for (const frame of [asofRoleTime, asofSingleStr]) {
    const plan = frame.toIR();
    const src = chdf.toSource(plan);
    assert.equal(canonicalize(chdf.parseSource(src, { mode: "safe" })), canonicalize(plan));
    assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan));
  }

  // Inferred eventTime / entityKeys / tieBreakSeq from catalog works as defaults without fabricating uniqueness evidence
  const cat = chdf.catalog(
    snapshotOf([
      {
        ...snapshotTable("t627", "l_inf", [
          ["sym", "String"],
          ["ts", "DateTime64(3, 'UTC')"],
          ["seq", "UInt64"],
        ]),
        engine: "MergeTree",
        sortingKey: ["sym", "ts"],
        roles: { inferred: { entityKeys: ["sym"], eventTime: "ts" }, annotated: {} },
      },
      {
        ...snapshotTable("t627", "r_inf", [
          ["sym", "String"],
          ["qts", "DateTime64(3, 'UTC')"],
          ["qseq", "UInt64"],
          ["bid", "Float64"],
        ]),
        engine: "ReplacingMergeTree",
        sortingKey: ["sym", "qts"],
        roles: { inferred: { entityKeys: ["sym"], eventTime: "qts", tieBreakSeq: "qseq" }, annotated: {} },
      },
    ]),
  );
  const infL = cat.db["t627"]!["l_inf"]!;
  const infR = cat.db["t627"]!["r_inf"]!;
  assert.equal(
    bytes(infL.asofJoin(infR, { on: "sym" })),
    bytes(infL.asofJoin(infR, { on: "sym", time: ["ts", "qts"], tieBreak: "qseq" })),
  );
  // Inferred tieBreakSeq does NOT silence A-NONUNIQUE-ORDER (§8.5)
  assert.ok(infL.asofJoin(infR, { on: "sym" }).advise().some((a) => a.code === "A-NONUNIQUE-ORDER"));

  // asofJoin rejections: missing eventTime -> E-ROLE naming side(s); invalid explicit time -> E-TYPE / E-NAME
  assert.throws(
    () => orders.asofJoin(quotes, { on: "sym", tieBreak: "qseq" }),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /neither the left nor the right frame/.test(err.message),
  );
  assert.throws(
    () => orders.asofJoin(rQuotes, { on: "sym" }),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /the left frame has no eventTime role/.test(err.message),
  );
  assert.throws(
    () => rOrders.asofJoin(quotes, { on: "sym", tieBreak: "qseq" }),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /the right frame has no eventTime role/.test(err.message),
  );
  assert.equal(code(() => orders.withRoles({ eventTime: "d" }).asofJoin(rQuotes, { on: "sym" })), "E-TYPE");
  assert.equal(code(() => orders.asofJoin(quotes, { on: "sym", time: [] as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(code(() => orders.asofJoin(quotes, { on: "sym", time: ["ts"] as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(code(() => orders.asofJoin(quotes, { on: "sym", time: ["ts", "ts", "ts"] as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(code(() => orders.asofJoin(quotes, { on: "sym", time: 123 as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(code(() => orders.asofJoin(quotes, { on: "sym", time: "sym" as never, tieBreak: "qseq" })), "E-TYPE");
  assert.equal(code(() => orders.asofJoin(quotes, { on: "sym", time: "qts" as never, tieBreak: "qseq" })), "E-NAME");

  // 2. latestBy: 0 args, {}, undefined, { key } only, { orderBy } only
  const latestAll = rOrders.latestBy();
  assert.equal(bytes(latestAll), bytes(rOrders.latestBy({ key: ["sym"], orderBy: ["ts", "seq"] })));
  assert.equal(bytes(rOrders.latestBy({})), bytes(latestAll));
  assert.equal(bytes(rOrders.latestBy(undefined)), bytes(latestAll));
  // Without tieBreakSeq: defaults orderBy to [eventTime] alone
  const rOrdersNoSeq = orders.withRoles({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true });
  assert.equal(bytes(rOrdersNoSeq.latestBy()), bytes(rOrdersNoSeq.latestBy({ key: ["sym"], orderBy: ["ts"] })));
  // { key } only -> orderBy defaults from [eventTime, tieBreakSeq]
  assert.equal(
    bytes(orders.withRoles({ eventTime: "ts", tieBreakSeq: "seq" }).latestBy({ key: ["sym", "venue"] })),
    bytes(orders.withRoles({ eventTime: "ts", tieBreakSeq: "seq" }).latestBy({ key: ["sym", "venue"], orderBy: ["ts", "seq"] })),
  );
  // { orderBy } only -> key defaults from entityKeys
  assert.equal(
    bytes(orders.withRoles({ entityKeys: ["sym", "venue"] }).latestBy({ orderBy: chdf.desc("ts") })),
    bytes(orders.withRoles({ entityKeys: ["sym", "venue"] }).latestBy({ key: ["sym", "venue"], orderBy: chdf.desc("ts") })),
  );
  // S10 proof & advisories: annotated tieBreakSeq / uniqueOrder silent; inferred still advises A-NONUNIQUE-ORDER
  assert.equal(latestAll.advise().filter((a) => a.code === "A-NONUNIQUE-ORDER").length, 0);
  assert.equal(rOrdersNoSeq.latestBy().advise().filter((a) => a.code === "A-NONUNIQUE-ORDER").length, 0);
  assert.doesNotThrow(() => latestAll.expect(law.unique("sym")).sql());
  assert.equal(bytes(infR.latestBy()), bytes(infR.latestBy({ key: ["sym"], orderBy: ["qts", "qseq"] })));
  assert.ok(infR.latestBy().advise().some((a) => a.code === "A-NONUNIQUE-ORDER"));
  // Round-trip
  assert.equal(canonicalize(chdf.parseSource(chdf.toSource(latestAll.toIR()), { mode: "safe" })), canonicalize(latestAll.toIR()));

  // latestBy rejections
  assert.throws(
    () => orders.latestBy(),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /no entityKeys role/.test(err.message),
  );
  assert.throws(
    () => orders.withRoles({ entityKeys: ["sym"] }).latestBy(),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /no eventTime role/.test(err.message),
  );
  assert.throws(
    () => orders.withRoles({ eventTime: "ts" }).latestBy(),
    (err) => err instanceof ChdfError && err.code === "E-ROLE" && /no entityKeys role/.test(err.message),
  );
  assert.equal(code(() => rOrders.latestBy({ key: [] })), "E-TYPE");
  assert.equal(code(() => rOrders.latestBy({ orderBy: [] })), "E-TYPE");

  // 3. Variadic dedup("a", "b", { orderBy, tieBreak })
  const d1 = orders.dedup("sym", "venue", { orderBy: chdf.desc("ts"), tieBreak: chdf.desc("seq") });
  const dManual = orders.sortBy(chdf.desc("ts"), chdf.desc("seq")).limitBy(1, { by: ["sym", "venue"] });
  assert.equal(bytes(d1), bytes(dManual));
  assert.equal(bytes(orders.dedup(["sym", "venue"], { orderBy: [chdf.desc("ts"), chdf.desc("seq")] })), bytes(dManual));
  assert.equal(bytes(orders.dedup("sym", "venue", { orderBy: (row) => row.ts.desc(), tieBreak: (row) => row.seq.desc() })), bytes(dManual));
  assert.equal(bytes(orders.dedup("sym", "venue")), bytes(orders.limitBy(1, { by: ["sym", "venue"] })));
  assert.equal(bytes(orders.dedup("sym", "venue", {})), bytes(orders.limitBy(1, { by: ["sym", "venue"] })));
  assert.equal(bytes(orders.dedup("sym", "venue", undefined as never)), bytes(orders.limitBy(1, { by: ["sym", "venue"] })));
  assert.equal(bytes(orders.dedup("sym", { orderBy: chdf.desc("ts") })), bytes(orders.sortBy(chdf.desc("ts")).limitBy(1, { by: ["sym"] })));
  // Uniqueness proof & advisories + round-trip
  assert.doesNotThrow(() => d1.expect(law.unique("sym", "venue")).sql());
  assert.ok(orders.dedup("sym", "venue", { orderBy: chdf.desc("ts") }).advise().some((a) => a.code === "A-NONUNIQUE-ORDER"));
  assert.equal(
    rOrders.dedup("sym", "venue", { orderBy: chdf.desc("ts"), tieBreak: chdf.desc("seq") }).advise().filter((a) => a.code === "A-NONUNIQUE-ORDER").length,
    0,
  );
  assert.equal(canonicalize(chdf.parseSource(chdf.toSource(d1.toIR()), { mode: "safe" })), canonicalize(d1.toIR()));
  assert.equal(canonicalize(loadPlan(canonicalize(d1.toIR()), { mode: "safe" })), canonicalize(d1.toIR()));

  // dedup rejections
  assert.equal(code(() => (orders as any).dedup()), "E-TYPE");
  assert.equal(code(() => orders.dedup([])), "E-TYPE");
  assert.equal(code(() => orders.dedup("sym", "sym")), "E-DUPCOL");
  assert.equal(code(() => orders.dedup(["sym", "sym"])), "E-DUPCOL");
  assert.equal(code(() => orders.dedup("sym", { tieBreak: chdf.desc("seq") })), "E-TYPE");
  assert.equal(code(() => orders.dedup("sym", { orderBy: [] })), "E-TYPE");
  assert.equal(code(() => orders.dedup("sym", { orderBy: chdf.desc("ts"), tieBreak: [] })), "E-TYPE");
  assert.throws(
    () => orders.dedup("sym", { order: "ts" } as never),
    (err) => err instanceof ChdfError && err.code === "E-TYPE" && /Did you mean "orderBy"\?/.test(err.suggestion),
  );
  assert.equal(code(() => (orders as any).dedup({ orderBy: "ts" })), "E-TYPE");
  assert.equal(code(() => (orders as any).dedup("sym", { orderBy: "ts" }, "venue")), "E-TYPE");
  assert.equal(code(() => (orders as any).dedup(["sym"], "venue")), "E-TYPE");
  assert.equal(code(() => (orders as any).dedup("sym", 123)), "E-TYPE");
  assert.equal(code(() => orders.dedup("missing" as never)), "E-NAME");
  assert.equal(code(() => orders.dedup("sym", { orderBy: "missing" as never })), "E-NAME");
  assert.equal(code(() => orders.dedup("sym", { orderBy: (row) => row.px.sum() as never })), "E-COMBO");
});

test("L8, L11, S1, S23, S25 [fixture]: shift/lag/lead support (n, WindowSpec, { default }), { window, default }, untyped param(), and lossless numeric widening (#629, decision 0219)", () => {
  const tbl = tableRef("d219", "nums", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    i32: t.Int32,
    opt_i32: t.Nullable(t.Int32),
    i64: t.Int64,
    u64: t.UInt64,
    f64: t.Float64,
    opt_f64: t.Nullable(t.Float64),
    dec: t.Decimal(18, 4),
    lc: t.LowCardinality(t.String),
  }).expect(law.unique("sym", "ts", "seq"), { assume: true });
  const w = chdf.window({ by: "sym", orderBy: ["ts", "seq"] });
  const wRoll = chdf.window({ by: "sym", orderBy: ["ts", "seq"], rows: 3 });

  // 1. 3-arg (n, w, { default }), 2-arg { window: w, default }, and explicit { by, orderBy, default } produce byte-identical IR
  assert.equal(
    bytes(tbl.assign((r) => ({ a: r.i32.shift(1, w, { default: 0 }), b: r.i32.lag(2, w, { default: 0 }), c: r.i32.lead(1, w, { default: 0 }) }))),
    bytes(tbl.assign((r) => ({
      a: r.i32.shift(1, { by: "sym", orderBy: ["ts", "seq"], default: 0 }),
      b: r.i32.lag(2, { by: "sym", orderBy: ["ts", "seq"], default: 0 }),
      c: r.i32.lead(1, { by: "sym", orderBy: ["ts", "seq"], default: 0 }),
    }))),
  );
  assert.equal(
    bytes(tbl.assign((r) => ({ a: r.i32.lag(1, { window: w, default: 0 }), b: r.i32.lead(1, { window: w, default: 0 }) }))),
    bytes(tbl.assign((r) => ({ a: r.i32.lag(1, w, { default: 0 }), b: r.i32.lead(1, w, { default: 0 }) }))),
  );

  // 2. Untyped param() binds to stripped receiver type on both non-nullable and nullable columns (S25)
  const withParams = tbl.assign((r) => ({
    p_i32: r.i32.lag(1, w, { default: param("d_i32") }),
    p_opt: r.opt_i32.lag(1, w, { default: param("d_opt") }),
    p_lc: r.lc.lead(1, w, { default: param("d_lc") }),
  }));
  assert.deepEqual(
    withParams.sql().unbound.map((p) => [p.name, p.type]),
    [["d_i32", "Int32"], ["d_opt", "Int32"], ["d_lc", "String"]],
  );
  assert.equal(code(() => withParams.bind({ d_i32: "bad" as never }).sql()), "E-TYPE");

  // 3. Lossless numeric widening produces exact output types and canonical SQL casts
  const widened = tbl.assign((r) => ({
    i32_i64: r.i32.lag(1, w, { default: r.i64 }),
    i32_f64: r.i32.shift(1, w, { default: r.f64 }),
    f64_i32: r.f64.lead(1, w, { default: r.i32 }),
    i64_u64: r.i64.lag(1, w, { default: r.u64 }),
    dec_i32: r.dec.lag(1, w, { default: r.i32 }),
    opt_i32_i64: r.opt_i32.lag(1, w, { default: r.i64 }),
    i32_opt_f64: r.i32.lag(1, w, { default: r.opt_f64 }),
  }));
  assert.deepEqual(
    schema(widened).slice(-7),
    [
      "i32_i64: Int64",
      "i32_f64: Float64",
      "f64_i32: Float64",
      "i64_u64: Int128",
      "dec_i32: Decimal(18, 4)",
      "opt_i32_i64: Nullable(Int64)",
      "i32_opt_f64: Nullable(Float64)",
    ],
  );
  // Compiles cleanly with zero errors
  assert.match(widened.sql().sql, /ifNull\(/);

  // 4. Negative rejections (E-TYPE)
  assert.equal(code(() => tbl.c.i32.shift(1, wRoll as never, { default: 0 })), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, { window: wRoll as never, default: 0 })), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, { window: w, by: "sym", default: 0 } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, { window: w, orderBy: "ts", default: 0 } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, { window: "not-a-spec" as never, default: 0 })), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, w, { by: "sym" } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, { by: "sym" } as never, { default: 0 } as never)), "E-TYPE");
  // Lossy numeric pairs and non-numeric mismatches remain rejected (E-TYPE)
  assert.equal(code(() => tbl.c.i64.lag(1, w, { default: tbl.c.f64 as never })), "E-TYPE");
  assert.equal(code(() => tbl.c.f64.lag(1, w, { default: tbl.c.i64 as never })), "E-TYPE");
  assert.equal(code(() => tbl.c.dec.lag(1, w, { default: tbl.c.f64 as never })), "E-TYPE");
  assert.equal(code(() => tbl.c.i64.lag(1, w, { default: 1.5 })), "E-TYPE");
  assert.equal(code(() => tbl.c.i32.lag(1, w, { default: "bad" as never })), "E-TYPE");
});

test("S3, S23, S27, L10 [fixture]: (#658) Tuple(Nullable) nullability, composite NaN comparison refusal, when() composite literals & clean mismatch errors, and parseDtype keyword-named Tuples", () => {
  const tbl = tableRef("m", "t658", {
    id: t.Int32,
    i32: t.Int32,
    i64: t.Int64,
    f64: t.Float64,
    str: t.String,
    nt: t.Tuple(t.Nullable(t.Int32), t.String),
    nested: t.Tuple(t.Tuple(t.Nullable(t.Int32), t.String), t.Int32),
    arrInTup: t.Tuple(t.Array(t.Nullable(t.Int32)), t.String),
    named: t.Tuple({ a: t.Nullable(t.Int32), b: t.String }),
    af64: t.Array(t.Float64),
    af32: t.Array(t.Float32),
    anf64: t.Array(t.Nullable(t.Float64)),
    aaf64: t.Array(t.Array(t.Float64)),
    tf64: t.Tuple(t.Float64, t.String),
    tnf64: t.Tuple(t.Nullable(t.Float64), t.String),
    ntf64: t.Tuple({ x: t.Float64, s: t.String }),
    mf64: t.Map(t.String, t.Float64),
    mnf64: t.Map(t.String, t.Nullable(t.Float64)),
  });

  // 1. H-13: Tuple(Nullable) eq/ne/isIn/notIn produce Nullable(Bool); eqNullSafe and empty isIn([]) stay Bool; Array(Nullable) inside Tuple stays Bool
  const h13 = tbl.select((r) => ({
    nt_eq: r.nt.eq([null, "a"]),
    nt_ne: r.nt.ne([null, "a"]),
    nt_ns: r.nt.eqNullSafe([null, "a"]),
    nt_in: r.nt.isIn([[null, "a"], [1, "a"]]),
    nt_notin: r.nt.notIn([[null, "a"]]),
    nt_empty: r.nt.isIn([]),
    nt_param: r.nt.isIn(param("ps")),
    nested_eq: r.nested.eq([[null, "a"], 1]),
    nested_ns: r.nested.eqNullSafe([[null, "a"], 1]),
    arr_tup_eq: r.arrInTup.eq([[null, 1], "a"]),
  }));
  assert.deepEqual(schema(h13), [
    "nt_eq: Nullable(Bool)",
    "nt_ne: Nullable(Bool)",
    "nt_ns: Bool",
    "nt_in: Nullable(Bool)",
    "nt_notin: Nullable(Bool)",
    "nt_empty: Bool",
    "nt_param: Nullable(Bool)",
    "nested_eq: Nullable(Bool)",
    "nested_ns: Bool",
    "arr_tup_eq: Bool",
  ]);

  // 2. H-17: Composite literals containing NaN fail E-TYPE in all comparison ops (S27), while non-comparison lit([NaN]) remains valid (S3)
  assert.doesNotThrow(() => lit([NaN], t.Array(t.Float64)));
  const nanCases: [string, () => unknown][] = [
    ["Array(Float64) eq", () => tbl.c.af64.eq([NaN])],
    ["Array(Float64) ne", () => tbl.c.af64.ne([1, NaN])],
    ["Array(Float64) eqNullSafe", () => tbl.c.af64.eqNullSafe([NaN])],
    ["Array(Float64) isIn", () => tbl.c.af64.isIn([[1], [NaN]])],
    ["Array(Float64) notIn", () => tbl.c.af64.notIn([[NaN]])],
    ["Array(Float32) eq", () => tbl.c.af32.eq([NaN])],
    ["Array(Nullable(Float64)) eq", () => tbl.c.anf64.eq([null, NaN])],
    ["Array(Array(Float64)) eq", () => tbl.c.aaf64.eq([[1], [NaN]])],
    ["Tuple(Float64, String) eq", () => tbl.c.tf64.eq([NaN, "a"])],
    ["Tuple(Float64, String) eqNullSafe", () => tbl.c.tf64.eqNullSafe([NaN, "a"])],
    ["Tuple(Float64, String) isIn", () => tbl.c.tf64.isIn([[1, "a"], [NaN, "b"]])],
    ["Tuple(Nullable(Float64), String) eq", () => tbl.c.tnf64.eq([NaN, "a"])],
    ["named Tuple eq", () => tbl.c.ntf64.eq({ x: NaN, s: "a" })],
    ["named Tuple isIn", () => tbl.c.ntf64.isIn([{ x: NaN, s: "a" }])],
    ["Map(String, Float64) eq Map", () => tbl.c.mf64.eq(new Map([["k", NaN]]))],
    ["Map(String, Float64) eq obj", () => tbl.c.mf64.eq({ k: NaN })],
    ["Map(String, Float64) isIn", () => tbl.c.mf64.isIn([{ k: 1 }, { k: NaN }])],
    ["Map(String, Nullable(Float64)) eq", () => tbl.c.mnf64.eq({ k: NaN })],
  ];
  for (const [label, attempt] of nanCases) {
    assert.throws(
      attempt,
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion),
      label,
    );
  }

  // 3. M-09: when() accepts bare JS Tuple, named Tuple, Map, and plain-object Map literals matching spec/contracts.ts
  const whenOk = tbl.select((r) => ({
    w_tup_else: when(r.id.eq(1), r.nt, [null, "fallback"]),
    w_tup_then: when(r.id.eq(1), [10, "hi"], r.nt),
    w_tup_multi: when([[r.id.eq(1), [1, "a"]], [r.id.eq(2), r.nt]], [null, "z"]),
    w_named_obj: when(r.id.eq(1), r.named, { a: null, b: "fallback" }),
    w_named_arr: when(r.id.eq(1), r.named, [42, "arr"]),
    w_map_inst: when(r.id.eq(1), r.mf64, new Map([["k", 1.5]])),
    w_map_obj: when(r.id.eq(1), r.mf64, { k: 2.5 }),
    w_map_then: when(r.id.eq(1), new Map([["k", 3.5]]), r.mf64),
  }));
  assert.deepEqual(schema(whenOk), [
    "w_tup_else: Tuple(Nullable(Int32), String)",
    "w_tup_then: Tuple(Nullable(Int32), String)",
    "w_tup_multi: Tuple(Nullable(Int32), String)",
    "w_named_obj: Tuple(a Nullable(Int32), b String)",
    "w_named_arr: Tuple(a Nullable(Int32), b String)",
    "w_map_inst: Map(String, Float64)",
    "w_map_obj: Map(String, Float64)",
    "w_map_then: Map(String, Float64)",
  ]);
  // Malformed composite literals in when() still fail with E-TYPE
  assert.equal(code(() => when(tbl.c.id.eq(1), tbl.c.nt, [1] as never)), "E-TYPE");
  assert.equal(code(() => when(tbl.c.id.eq(1), tbl.c.named, { bad: 1 } as never)), "E-TYPE");
  assert.equal(code(() => when(tbl.c.id.eq(1), tbl.c.mf64, [1, 2] as never)), "E-TYPE");

  // 4. L-04: when() branch type mismatch never duplicates message text or leaks join-key phrasing
  let nonNumErr: ChdfError | undefined;
  try {
    when(tbl.c.id.eq(1), tbl.c.i32, tbl.c.str as never);
  } catch (e) {
    nonNumErr = e as ChdfError;
  }
  assert.ok(nonNumErr instanceof ChdfError && nonNumErr.code === "E-TYPE");
  assert.equal(nonNumErr.message.split("All when() branches must have the same type").length - 1, 1);
  assert.doesNotMatch(nonNumErr.suggestion, /All when\(\) branches must have the same type/);
  assert.doesNotMatch(nonNumErr.suggestion, /Join keys/i);

  let numErr: ChdfError | undefined;
  try {
    when(tbl.c.id.eq(1), tbl.c.i64, tbl.c.f64 as never);
  } catch (e) {
    numErr = e as ChdfError;
  }
  assert.ok(numErr instanceof ChdfError && numErr.code === "E-TYPE");
  assert.equal(numErr.message.split("All when() branches must have the same type").length - 1, 1);
  assert.doesNotMatch(numErr.suggestion, /All when\(\) branches must have the same type/);
  assert.doesNotMatch(numErr.suggestion, /Join keys/i);
  assert.match(numErr.suggestion, /when\(\)/);

  // 5. M-11: parseDtype() parses named Tuple fields matching ClickHouse type keywords without breaking unnamed tuples
  assert.deepEqual(parseDtype("Tuple(Date Date, String String, Int32 Int32, Array Array(Int32))"), {
    kind: "tuple",
    elements: [
      { name: "Date", dtype: { kind: "date", wide: false } },
      { name: "String", dtype: { kind: "string" } },
      { name: "Int32", dtype: { kind: "int", bits: 32, signed: true } },
      { name: "Array", dtype: { kind: "array", item: { kind: "int", bits: 32, signed: true } } },
    ],
  });
  assert.deepEqual(parseDtype("Tuple(\n    Date Date,\n    String String\n)"), {
    kind: "tuple",
    elements: [
      { name: "Date", dtype: { kind: "date", wide: false } },
      { name: "String", dtype: { kind: "string" } },
    ],
  });
  assert.deepEqual(parseDtype("Tuple(`Date` Date, `String` String)"), {
    kind: "tuple",
    elements: [
      { name: "Date", dtype: { kind: "date", wide: false } },
      { name: "String", dtype: { kind: "string" } },
    ],
  });
  assert.deepEqual(parseDtype("Tuple(Date, String)"), {
    kind: "tuple",
    elements: [
      { dtype: { kind: "date", wide: false } },
      { dtype: { kind: "string" } },
    ],
  });
  assert.deepEqual(parseDtype("Tuple(Nullable(Int32), LowCardinality(String), Decimal(18, 4), DateTime64(3, 'UTC'))"), {
    kind: "tuple",
    elements: [
      { dtype: { kind: "nullable", inner: { kind: "int", bits: 32, signed: true } } },
      { dtype: { kind: "lowCardinality", inner: { kind: "string" } } },
      { dtype: { kind: "decimal", precision: 18, scale: 4 } },
      { dtype: { kind: "datetime64", precision: 3, timezone: "UTC" } },
    ],
  });
});

test("L8, L10, L11, L12, S25, S26, S27 [fixture]: (#672, decision 0224) diff/pctChange { window }, isIn([lit(...)]), insertInto({ params }), schemaless withTotals(), expect-unwrapped final()/sample(), and Tuple unionColType/when reconciliation", () => {
  const tbl = tableRef("m", "t672", {
    id: t.Int32,
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    ni: t.Nullable(t.Int32),
    dec: t.Decimal(10, 2),
    fs: t.FixedString(4),
    ip4: t.IPv4,
    e: t.Enum8("a", "b"),
    tup: t.Tuple(t.Int32, t.String),
    ntup: t.Tuple({ a: t.Int32, b: t.String }),
    arr: t.Array(t.Int32),
  }, { roles: { eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true } });

  // 1. diff() and pctChange() support { window: w } including specs with support: "perLeaf"
  const wSup = chdf.window({ by: "sym", orderBy: ["ts", "id"], support: "perLeaf" });
  const wRoll = chdf.window({ by: "sym", orderBy: "ts", rows: 3 });
  const diffDirect = tbl.select((r) => ({ d: r.px.diff(1, wSup), p: r.px.pctChange(2, wSup) }));
  const diffOpt = tbl.select((r) => ({ d: r.px.diff(1, { window: wSup }), p: r.px.pctChange(2, { window: wSup }) }));
  assert.equal(planHash(diffDirect.toIR()), planHash(diffOpt.toIR()));
  assert.equal(code(() => tbl.c.px.diff(1, { window: wRoll as never })), "E-TYPE");
  assert.equal(code(() => tbl.c.px.pctChange(1, { window: wRoll as never })), "E-TYPE");
  assert.equal(code(() => tbl.c.px.diff(1, { window: wSup, by: "sym" } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.px.pctChange(1, { window: wSup, orderBy: "ts" } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.px.diff(1, { window: wSup, default: 0 } as never)), "E-TYPE");
  assert.equal(code(() => tbl.c.px.pctChange(1, { window: "bad" as never })), "E-TYPE");
  assert.equal(code(() => tbl.c.px.shift(1, { ...wSup, default: 0 } as never)), "E-TYPE");

  // 2. col.isIn([lit(...)]) and notIn([lit(...)]) accept LitExpr & relativeTime and validate S25/S27
  const litIn = tbl.select((r) => ({
    i_in: r.id.isIn([lit(1, t.Int32), lit(2n, t.Int64), 3]),
    i_not: r.id.notIn([lit(1, t.Int32)]),
    dec_in: r.dec.isIn([lit(2, t.Int32), lit("1.50", t.Decimal(10, 2))]),
    fs_in: r.fs.isIn([lit("ab", t.String), lit("cdef", t.FixedString(4))]),
    ip_in: r.ip4.isIn([lit("::ffff:1.2.3.4", t.IPv6), "5.6.7.8"]),
    flt_in: r.px.isIn([lit(0, t.Int32), lit(1.5, t.Float64)]),
    e_in: r.e.isIn([lit("a", t.Enum8("z", "a")), lit("b", t.String)]),
    tup_null_item: r.tup.isIn([lit([1, null], t.Tuple(t.Int32, t.Nullable(t.String)))]),
    ts_rel: r.ts.isIn([ago("1h"), now()]),
  }));
  assert.deepEqual(schema(litIn), [
    "i_in: Bool",
    "i_not: Bool",
    "dec_in: Bool",
    "fs_in: Bool",
    "ip_in: Bool",
    "flt_in: Bool",
    "e_in: Bool",
    "tup_null_item: Nullable(Bool)",
    "ts_rel: Bool",
  ]);
  // Filter shorthand accepts [lit(...)] including Array columns
  const filterLit = tbl.filter({ id: [lit(1, t.Int32), 2], arr: [lit([1, 2], t.Array(t.Int32))] });
  assert.equal(planHash(loadPlan(filterLit.toIR(), { mode: "safe" })), planHash(filterLit.toIR()));
  assert.equal(planHash(chdf.parseSource(chdf.toSource(litIn.toIR()), { mode: "safe" })), planHash(litIn.toIR()));
  // Negative checks: null LitExpr, NaN LitExpr, wrong type, out-of-domain Enum, param inside array, column Ex
  assert.equal(code(() => tbl.c.id.isIn([lit(null, t.Int32) as never])), "E-TYPE");
  assert.equal(code(() => tbl.c.px.isIn([lit(NaN, t.Float64)])), "E-TYPE");
  assert.equal(code(() => tbl.c.id.isIn([lit("bad", t.String) as never])), "E-TYPE");
  assert.equal(code(() => tbl.c.dec.isIn([lit(1.5, t.Float64) as never])), "E-TYPE");
  assert.equal(code(() => tbl.c.e.isIn([lit("z", t.String)])), "E-VALUE");
  assert.equal(code(() => tbl.c.e.isIn([lit("z", t.Enum8("a", "z"))])), "E-VALUE");
  assert.equal(code(() => tbl.c.id.isIn([param("p") as never])), "E-PARAM");
  assert.equal(code(() => tbl.c.id.isIn([param("p", t.Int32) as never])), "E-PARAM");
  assert.equal(code(() => tbl.c.id.isIn([tbl.c.id as never])), "E-TYPE");
  assert.equal(code(() => tbl.c.id.isIn([tbl.c.id.add(1) as never])), "E-TYPE");

  // 4. insertInto({ params }) matches .bind(params).insertInto() and validates S26
  const tgt = tableRef("m", "tgt672", { id: t.Int32, sym: t.String });
  const qParam = tbl
    .filter((r) => r.id.ge(param("minId")).and(r.sym.eq(param.optional("onlySym"))))
    .select("id", "sym");
  const insInline = qParam.insertInto(tgt, { params: { minId: 5, onlySym: undefined } });
  const insBound = qParam.bind({ minId: 5, onlySym: undefined }).insertInto(tgt);
  assert.equal(insInline.sql, insBound.sql);
  assert.deepEqual(insInline.params, insBound.params);
  assert.deepEqual(insInline.unbound, []);
  // Inline params override prior .bind()
  const insOverride = qParam.bind({ minId: 1 }).insertInto(tgt, { params: { minId: 9, onlySym: "AAPL" } });
  assert.equal(insOverride.params.find((p) => p.name === "minId")?.value, "9");
  assert.equal(insOverride.params.find((p) => p.name === "onlySym")?.value, "AAPL");
  assert.equal(code(() => qParam.insertInto(tgt, { params: { minId: 1, typo: "x" } })), "E-PARAM");
  assert.equal(code(() => qParam.insertInto(tgt, { params: { minId: 1.5 } })), "E-TYPE");

  // 5. Schemaless tableRef().groupBy().agg().withTotals() compiles & round-trips through loadPlan + source
  const raw = tableRef("m", "raw672");
  const rawWt1 = raw.groupBy("k").agg({ n: count(), total: raw.col("v").sum() }).withTotals();
  const rawWt2 = raw.groupBy("k").withTotals().count("rows");
  const rawWt3 = raw.groupBy("k").agg({ n: count() }).sortBy("k").withTotals();
  for (const f of [rawWt1, rawWt2, rawWt3]) {
    assert.equal(planHash(loadPlan(f.toIR(), { mode: "safe" })), planHash(f.toIR()));
    assert.equal(planHash(chdf.parseSource(chdf.toSource(f.toIR()), { mode: "safe" })), planHash(f.toIR()));
    assert.match(f.sql().sql, /UNION ALL/);
  }

  // 6. sample() and final() unwrap expect() and withRoles() in any order
  const f1 = tbl.expect(law.notNull("id")).final();
  const f2 = tbl.expect(law.notNull("id")).withRoles({ entityKeys: ["sym"] }).final();
  const f3 = tbl.withRoles({ entityKeys: ["sym"] }).expect(law.notNull("id")).final();
  const s1 = tbl.expect(law.notNull("id")).sample(0.25);
  const s2 = tbl.expect(law.notNull("id")).withRoles({ entityKeys: ["sym"] }).sample(0.25, { offset: 0.5 });
  const s3 = tbl.withRoles({ entityKeys: ["sym"] }).expect(law.notNull("id")).sample(0.25);
  for (const f of [f1, f2, f3, s1, s2, s3]) {
    assert.equal(planHash(loadPlan(f.toIR(), { mode: "safe" })), planHash(f.toIR()));
    assert.equal(planHash(chdf.parseSource(chdf.toSource(f.toIR()), { mode: "safe" })), planHash(f.toIR()));
  }
  assert.match(f1.sql().sql, /\bFINAL\b/);
  assert.match(s1.sql().sql, /\bSAMPLE 0\.25\b/);
  assert.match(s2.sql().sql, /\bSAMPLE 0\.25 OFFSET 0\.5\b/);
  // Still refuses after non-transparent verbs even if wrapped in expect()
  assert.equal(code(() => tbl.filter((r) => r.id.gt(0)).expect(law.notNull("id")).final()), "E-TYPE");
  assert.equal(code(() => tbl.filter((r) => r.id.gt(0)).expect(law.notNull("id")).sample(0.5)), "E-TYPE");

  // 7. unionColType() recurses into Tuple & when() reconciles named/unnamed Tuple branches
  const uA = tbl.select((r) => ({
    pair: r.ntup,
    nested: lit([1, { k: "a", v: 2 }], t.Tuple(t.Int32, t.Tuple({ k: t.String, v: t.Int16 }))),
    sameNamed: r.ntup,
    diffNamed: r.ntup,
  }));
  const uB = tbl.select(() => ({
    pair: lit([10n, null], t.Tuple(t.Int64, t.Nullable(t.String))),
    nested: lit([2n, [null, 3]], t.Tuple(t.Int64, t.Tuple(t.Nullable(t.String), t.Int32))),
    sameNamed: lit({ a: 2n, b: "z" }, t.Tuple({ a: t.Int64, b: t.String })),
    diffNamed: lit({ x: 2, y: "z" }, t.Tuple({ x: t.Int32, y: t.String })),
  }));
  const merged = uA.unionByName(uB);
  assert.deepEqual(schema(merged), [
    "pair: Tuple(Int64, Nullable(String))",
    "nested: Tuple(Int64, Tuple(Nullable(String), Int32))",
    "sameNamed: Tuple(a Int64, b String)",
    "diffNamed: Tuple(Int32, String)",
  ]);
  assert.equal(planHash(loadPlan(merged.toIR(), { mode: "safe" })), planHash(merged.toIR()));
  // Mismatched arity or incompatible Tuple elements still reject with E-TYPE
  const uBadArity = tbl.select(() => ({ pair: lit([1, "a", 2], t.Tuple(t.Int32, t.String, t.Int32)) }));
  const uBadElem = tbl.select(() => ({ pair: lit([1.5, "a"], t.Tuple(t.Float64, t.String)) }));
  assert.equal(code(() => uA.select("pair").unionByName(uBadArity)), "E-TYPE");
  assert.equal(code(() => tbl.select((r) => ({ pair: lit([1n, "a"], t.Tuple(t.Int64, t.String)) })).unionByName(uBadElem)), "E-TYPE");

  const wTuples = tbl.select((r) => ({
    mixed_fwd: when(r.id.eq(1), r.ntup, lit([9n, null], t.Tuple(t.Int64, t.Nullable(t.String)))),
    mixed_rev: when(r.id.eq(1), lit([9n, null], t.Tuple(t.Int64, t.Nullable(t.String))), r.ntup),
    same_names: when(r.id.eq(1), r.ntup, lit({ a: 9n, b: "y" }, t.Tuple({ a: t.Int64, b: t.String }))),
    diff_names: when(r.id.eq(1), r.ntup, lit({ x: 9, y: "y" }, t.Tuple({ x: t.Int32, y: t.String }))),
  }));
  assert.deepEqual(schema(wTuples), [
    "mixed_fwd: Tuple(Int64, Nullable(String))",
    "mixed_rev: Tuple(Int64, Nullable(String))",
    "same_names: Tuple(a Int64, b String)",
    "diff_names: Tuple(Int32, String)",
  ]);
  assert.equal(planHash(loadPlan(wTuples.toIR(), { mode: "safe" })), planHash(wTuples.toIR()));
  assert.equal(code(() => tbl.select((r) => ({ bad: when(r.id.eq(1), r.ntup, lit([1, "a", 2], t.Tuple(t.Int32, t.String, t.Int32)) as never) }))), "E-TYPE");
});








