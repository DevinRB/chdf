// Issue #26: the whole builder surface of the contracts, as plan nodes.
//
// What a builder owes: it checks what it is handed, makes the node the contracts
// name, works out the schema of the result, and is pure and immutable. What it
// does not owe is SQL: a node with no lowering yet refuses in `sql()`, by name.
// So these tests are about plans. Each plan loads back from its bytes as itself
// (L11), the loader reads exactly what the builders write and nothing more, and
// L1, L2 and L10 hold over all of it. test/builders.ts holds the plans and the
// checks of the three laws, in a form a browser can run (tools/browsers.ts).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import * as chdf from "../src/index.ts";
import { ChdfError, ago, count, law, lit, loadPlan, param, sql, t, tableRef, when, type AnyFrame } from "../src/index.ts";
import * as sourceEntry from "../src/source.ts";
import * as modelEntry from "../src/model.ts";
import * as sealedEntry from "../src/sealed.ts";
import * as sealEntry from "../src/seal.ts";
import * as localEntry from "../src/local.ts";
import { syncMockConnection } from "../src/connect.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl } from "../src/result.ts";
import { BINARY, BUILTINS, KERNELS, NOW, UNARY, closed } from "../src/expr.ts";
import { TABLES } from "../src/load.ts";
import { compile } from "../src/bind.ts";
import { sourceKey, type Col } from "../src/sql.ts";
import { coverage } from "../dogfood/coverage.ts";
import { model, other, probe, snapshot, uses } from "../dogfood/uses.ts";
import { surface, takes as takesOf } from "../tools/surface.ts";
import { checkL1, checkL2, checkL10, controls, frames, more, odd } from "./builders.ts";

const canonicalize = chdf.canonicalize as unknown as (plan: unknown) => string;
const planHash = chdf.planHash as unknown as (plan: unknown) => string;
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rt = { readonly text: string; readonly nullable: boolean; readonly kind: string; readonly hint?: readonly string[] };
/** A frame and an expression as the implementation makes them: what a builder worked out, which the public types do not show. */
const cols = (frame: AnyFrame): readonly Col[] => (frame as unknown as { cols: readonly Col[] }).cols;
const typeOf = (rt: Rt): string => (rt.nullable ? `Nullable(${rt.text})` : rt.text);
const schema = (frame: AnyFrame): string[] => cols(frame).map((col) => `${col.name}: ${typeOf(col.rt)}`);
const inside = (expr: unknown): { rt: Rt; grain: string; node: { kind: string } } => expr as never;
const typed = (expr: unknown): string => `${inside(expr).grain} ${typeOf(inside(expr).rt)}`;
const bytes = (frame: AnyFrame): string => canonicalize(frame.toIR());

/** The code a call refuses with, or what it returned. */
function code(attempt: () => unknown): string {
  try {
    attempt();
  } catch (error) {
    if (error instanceof ChdfError) return error.code;
    throw error;
  }
  return "no error";
}
/** `sql()` as text, or the refusal. */
function compiled(attempt: () => { sql: string }): string {
  try {
    return attempt().sql;
  } catch (error) {
    if (error instanceof ChdfError) return error.message.split(" is specified")[0]!;
    throw error;
  }
}
const sqlOf = (frame: AnyFrame): string => compiled(() => (frame as unknown as { sql(): { sql: string } }).sql());

// ---- the laws ------------------------------------------------------------------------

test("L1 [fixture]: nothing a builder makes is thenable, awaiting it yields it, and building makes no request", async () => {
  assert.ok(Object.keys(frames).length > 100, "every use of a built member, and every option of the new ones");
  assert.deepEqual(await checkL1(), []);
});

test("L2 [fixture]: every namespace a builder makes, and each row a join hands its callback, is frozen, has no prototype and holds its columns as data", () => {
  assert.deepEqual(checkL2(), []);
});

test("L2 [fixture]: the order of the columns is cols, never the keys of c, through every verb", () => {
  // checkL2 holds each verb to its order on a table whose integer-like column is not first. This is the premise.
  const wide = odd();
  assert.equal(Object.keys(wide.c)[0], "2024");
  assert.equal(cols(wide)[0]!.name, "then");
  assert.deepEqual(cols(wide.nanToNull()).map((col) => col.name), cols(wide).map((col) => col.name));
});

test("L10 [fixture]: the whole builder surface runs with fetch, Date.now, Math.random, the timers and storage replaced by traps, and a builder that needs one is caught", () => {
  const found = checkL10();
  assert.deepEqual(found.wrong, []);
  assert.deepEqual(found.unguarded, [], "every forbidden name could be replaced in this runtime");
  assert.deepEqual(found.caught, Object.keys(controls), "each control touches one forbidden thing, and each was seen");
  assert.deepEqual(found.caught, ["fetch", "Date.now", "new Date()", "Math.random", "setTimeout", "setInterval", "localStorage", "sessionStorage", "indexedDB"]);
});

test("L10 [fixture]: the same in a process where they do not exist, removed before the library is loaded", () => {
  const run = (...args: string[]): { status: number | null; out: { gone: boolean; frames: number; caught: string[]; wrong: string[] } } => {
    const child = spawnSync(process.execPath, ["test/removed.ts", ...args], { encoding: "utf8" });
    assert.match(child.stdout, /^\{.*\}\n$/, child.stderr);
    return { status: child.status, out: JSON.parse(child.stdout) as never };
  };
  const clean = run();
  assert.equal(clean.out.gone, true, "fetch, the timers, storage, Date.now and Math.random are undefined there");
  assert.deepEqual(clean.out.wrong, []);
  assert.equal(clean.status, 0);
  assert.equal(clean.out.frames, Object.keys(frames).length);
  assert.deepEqual(clean.out.caught, Object.keys(controls));
  // The check can fail: one more builder, which sets a timer, and the same process says so.
  const control = run("--control");
  assert.equal(control.status, 1);
  assert.deepEqual(control.out.wrong, ["the control: ReferenceError: setTimeout is not defined"]);
});

// ---- builder and loader, in step -----------------------------------------------------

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
] as const).map(([name, columns]) => [sourceKey(...(name.split(".") as [string, string])), columns]));

test("L11 [fixture]: every plan a builder makes is a permalink: it loads from its bytes as the same plan, frozen, with the same hash, and compiles or refuses as the built one does", () => {
  for (const [name, make] of Object.entries(frames)) {
    const frame = make();
    const plan = frame.toIR();
    const text = canonicalize(plan);
    // Safe mode reads a server function its caller allows, and no raw fragment (L11).
    const named: string[] = [];
    let raw = false;
    everyNode(plan, (node) => ((node["kind"] === "call" || node["kind"] === "aggCall") && named.push(node["fn"] as string), (raw ||= node["kind"] === "raw" || node["kind"] === "rawQuery")));
    for (const mode of ["safe", "trusted"] as const) {
      if (mode === "safe" && raw) {
        assert.throws(() => loadPlan(text, { mode, allowFunctions: named }), /^ChdfError: E-IR: The plan was refused: a raw sql fragment, which safe mode refuses/, name);
        continue;
      }
      if (mode === "safe" && named.length) assert.throws(() => loadPlan(text, { mode, allowFunctions: named.slice(1) }), /which is not in allowFunctions/, name);
      const back = loadPlan(text, { mode, allowFunctions: named });
      assert.equal(canonicalize(back), text, name);
      assert.equal(planHash(back), planHash(plan), name);
      everyNode(back, (node) => assert.ok(Object.isFrozen(node), name));
      assert.equal(compiled(() => compile(back.root as never, sources, new Map())), sqlOf(frame), name);
    }
    everyNode(plan, (node) => assert.ok(Object.isFrozen(node), `${name}: the built plan is frozen too`));
    assert.equal(bytes(make()), text, `${name}: built twice, the same bytes (L15)`);
  }
});

/** Everything the plans here carry: each kind with the fields seen on it, and each operator, kernel and option. */
function census(): { fields: Map<string, Set<string>>; ops: Set<string>; kernels: Map<string, Set<string>>; builtins: Map<string, Set<string>>; shapes: Map<string, Set<string>> } {
  const fields = new Map<string, Set<string>>();
  const ops = new Set<string>();
  const kernels = new Map<string, Set<string>>();
  const builtins = new Map<string, Set<string>>();
  const shapes = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, key: string, names: readonly string[]): void => void names.forEach((name) => into.set(key, (into.get(key) ?? new Set()).add(name)));
  for (const make of Object.values(frames)) {
    everyNode(JSON.parse(bytes(make())), (node, key) => {
      if (typeof node["kind"] === "string") add(fields, node["kind"], Object.keys(node));
      else if (["bucket", "fill", "roles", "knownAt", "labels", "validate"].includes(key)) add(shapes, key, Object.keys(node));
      if (typeof node["op"] === "string") ops.add(node["op"]);
      if (typeof node["kernel"] === "string") add(kernels, node["kernel"], [`${(node["args"] as Json[]).length}`, ...Object.keys(node["options"] as object)]);
      if (node["kind"] === "builtin") {
        // The count of its arguments, the kind and the type of each after the receiver, and its options.
        const given = (node["args"] as { kind: string; type?: string }[]).slice(1);
        add(builtins, node["name"] as string, [`${given.length} after the receiver`, ...given.map((arg, i) => `${i + 1}: ${arg.kind === "lit" ? `lit ${arg.type}` : arg.kind}`), ...Object.keys(node["options"] as object)]);
      }
    });
  }
  return { fields, ops, kernels, builtins, shapes };
}

test("the loader reads what the builders write and nothing else: every kind, every field, every operator, every kernel and every option, in both directions", () => {
  const seen = census();
  const sorted = (names: Iterable<string>): string[] => [...names].sort();
  // Every node kind the loader has a row for is one a builder made here, with every field of that row, required or not.
  const rows = Object.assign({}, ...TABLES) as Record<string, { f: object; o?: object }>;
  assert.equal(Object.keys(rows).length, TABLES.reduce((n, table) => n + Object.keys(table).length, 0), "no kind is in two tables");
  for (const [kind, shape] of Object.entries(rows)) {
    assert.deepEqual(sorted(seen.fields.get(kind) ?? []), sorted([...Object.keys(shape.f), ...Object.keys(shape.o ?? {})]), `the ${kind} node`);
  }
  // And nothing a builder made has no row: `fixed` and `calendar` are lengths of time, and `time` and `rows` the frames of a window, not nodes.
  assert.deepEqual(sorted(seen.fields.keys()), sorted([...Object.keys(rows), "fixed", "calendar", "time", "rows"]));
  assert.deepEqual(sorted(seen.fields.get("fixed")!), ["kind", "ns"]);
  assert.deepEqual(sorted(seen.fields.get("calendar")!), ["kind", "months"]);
  assert.deepEqual(sorted(seen.fields.get("time")!), ["closed", "kind", "length", "on"]);
  assert.deepEqual(sorted(seen.fields.get("rows")!), ["kind", "n", "orderBy"]);
  // The operators and kernels are one table (expr.ts), which the loader imports: what is in it is built, and what is built is in it.
  assert.deepEqual(sorted(seen.ops), sorted([...UNARY, ...BINARY]));
  for (const [kernel, row] of Object.entries(KERNELS)) {
    const [args, ...options] = row.split(" ");
    const expected = new Set([args!, ...options.map((option) => option.replace("!", ""))]);
    if (kernel === "count") expected.add("0");
    assert.deepEqual(sorted(seen.kernels.get(kernel) ?? []), sorted(expected), `the kernel ${kernel}: its arguments and every option it may carry`);
  }
  assert.deepEqual(sorted(seen.kernels.keys()), sorted(Object.keys(KERNELS)));
  // The built-ins likewise (decisions/0037): every name, every count of arguments it may hold, the kind and the type of
  // each argument as the builder's table gives it, and every option.
  for (const [name, row] of Object.entries(BUILTINS) as [string, { args: readonly string[]; options: readonly string[] }][]) {
    const least = row.args.filter((token) => !token.endsWith("?")).length;
    const kinds = row.args.map((token, i) => {
      const plain = token.replace("?", "");
      return `${i + 1}: ${plain === "fn" ? "lambda" : plain === "lit" ? "lit" : `lit ${plain}`}`;
    });
    // Where the type is the element's (`lit`), any literal type is the table's: the plans here have arrays of several.
    const seenHere = new Set([...(seen.builtins.get(name) ?? [])].map((entry) => entry.replace(/^(\d+): lit .*$/, (whole, at: string) => (row.args[Number(at) - 1]?.replace("?", "") === "lit" ? `${at}: lit` : whole))));
    // The text a `search` looks for is a parameter, or the lower case of one or of a literal, as well (spec §5.1).
    const searched = name === "str.startsWith" || name === "str.contains" ? ["1: param", "1: builtin"] : [];
    const expected = new Set([`${least} after the receiver`, `${row.args.length} after the receiver`, ...kinds, ...searched, ...row.options.map((option) => option.replace("!", ""))]);
    assert.deepEqual(sorted(seenHere), sorted(expected), `the built-in ${name}: its arguments, their kinds and types, and every option it may carry`);
  }
  assert.deepEqual(sorted(seen.builtins.keys()), sorted(Object.keys(BUILTINS)));
  // The parts that are not nodes are held to the contracts' own interfaces.
  const contracts = surface().interfaces;
  assert.deepEqual(sorted(seen.shapes.get("roles")!), sorted(contracts["Roles"]!));
  assert.deepEqual(sorted(seen.shapes.get("bucket")!), sorted(contracts["Bucket"]!));
  assert.deepEqual(sorted(seen.shapes.get("labels")!), sorted(contracts["LabelSource"]!));
  assert.deepEqual(sorted(seen.shapes.get("fill")!), ["policy", "stalenessCap"]);
  assert.deepEqual(sorted(seen.shapes.get("knownAt")!), ["collapsed", "column"]);
  assert.deepEqual(sorted(seen.shapes.get("validate")!), ["statusAs", "valid"]);
});

test("view, inline, rawQuery and connect are built, and safe mode refuses rawQuery (L11)", () => {
  const read = new Set(Object.keys(Object.assign({}, TABLES[0], TABLES[1])));
  for (const kind of ["view", "inline", "rawQuery"]) {
    assert.equal(read.has(kind), true, kind);
  }
  assert.throws(() => loadPlan({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } }, { mode: "safe" }), /E-IR/);
  assert.doesNotThrow(() => loadPlan({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } }, { mode: "trusted" }));
  assert.equal(code(() => (model as unknown as { frame(plan: unknown): unknown }).frame({ irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT 1"] } })), "E-IR");
  assert.equal((model.db.probe.listed.toIR().root as { kind: string }).kind, "scan");

  // What issue #114 ruled builds (decisions/0037), and what it ruled still refuses by name: each waits for a role
  // (A7), for the instant a date begins at, or for the fixture of S19.
  assert.equal(code(() => probe.c.n.mod(2)), "no error");
  assert.equal(code(() => probe.c.n.sum().roll({ rows: 2 })), "no error");
  assert.equal(code(() => probe.c.n.pctChange()), "no error");
  assert.equal(code(() => probe.last("1h", { on: "ts" })), "no error");
  assert.equal(code(() => probe.cached("1m")), "no error");
});

test("issue #114: an argument or an option a member does not take is refused, never dropped, for each of the 30 members; and a window runs over a time column (review findings 6 and 7)", () => {
  const r = probe.c;
  const any = <T>(value: T): Record<string, (...args: unknown[]) => unknown> => value as never;
  const dynamic = (value: unknown): Record<string, (...args: unknown[]) => unknown> => value as never;
  const cases: Record<string, () => unknown> = {
    "mod: two divisors": () => any(r.n).mod!(2, 3),
    "pctChange: a third argument": () => any(r.x).pctChange!(1, {}, 2),
    "pctChange: an option it does not take": () => any(r.x).pctChange!(1, { window: "1h" }),
    "roll: a second argument": () => any(r.n.sum()).roll!({ rows: 2 }, {}),
    "roll: closed, with rows": () => any(r.n.sum()).roll!({ rows: 2, closed: "both" }),
    "roll: orderBy, with a window": () => any(r.n.sum()).roll!({ window: "1h", on: "ts", orderBy: "ts" }),
    "roll: on, with rows": () => any(r.n.sum()).roll!({ rows: 2, on: "ts" }),
    "roll: an option nobody takes": () => any(r.n.sum()).roll!({ rows: 2, min_periods: 1 }),
    "roll: options that are not a record": () => any(r.n.sum()).roll!("1h"),
    "roll: over a column that is not a time": () => r.n.sum().roll({ window: "1h", on: r.s }),
    "roll: over an expression": () => r.n.sum().roll({ window: "1h", on: r.ts.plus("1s") }),
    "str.len: an argument": () => dynamic(r.s.str).len!(1),
    "str.lower: an argument": () => dynamic(r.s.str).lower!("tr"),
    "str.upper: an argument": () => dynamic(r.s.str).upper!("tr"),
    "str.slice: a third argument": () => dynamic(r.s.str).slice!(1, 2, 3),
    "str.contains: a second argument": () => dynamic(r.s.str).contains!("a", { caseless: true }),
    "str.startsWith: a second argument": () => dynamic(r.s.str).startsWith!("a", 1),
    "str.endsWith: a second argument": () => dynamic(r.s.str).endsWith!("a", 1),
    "str.like: a second argument": () => dynamic(r.s.str).like!("a%", "\\"),
    "bytes.len: an argument": () => dynamic(r.s.bytes).len!(1),
    "bytes.slice: a third argument": () => dynamic(r.s.bytes).slice!(1, 2, 3),
    "dt.floor: a third argument": () => dynamic(r.ts.dt).floor!("1h", {}, 1),
    "dt.floor: an option it does not take": () => dynamic(r.ts.dt).floor!("1h", { origin: "2026-01-01" }),
    "dt.year: an option it does not take": () => dynamic(r.ts.dt).year!({ zone: "UTC" }),
    "dt.month: a second argument": () => dynamic(r.ts.dt).month!({}, 1),
    "dt.day: options that are not a record": () => dynamic(r.ts.dt).day!("UTC"),
    "dt.hour: an option it does not take": () => dynamic(r.ts.dt).hour!({ tz: "UTC", dst: false }),
    "dt.minute: a zone, from an untyped caller": () => dynamic(r.ts.dt).minute!({ tz: "Asia/Kolkata" }),
    "dt.second: a zone, from an untyped caller": () => dynamic(r.ts.dt).second!({ tz: "Asia/Kolkata" }),
    "arr.len: an argument": () => dynamic(r.a.arr).len!(1),
    "arr.at: a second argument": () => dynamic(r.a.arr).at!(1, 2),
    "arr.contains: a second argument": () => dynamic(r.a.arr).contains!(1, 2),
    "arr.map: a second argument": () => dynamic(r.a.arr).map!((x: typeof r.n) => x, 1),
    "arr.filter: a second argument": () => dynamic(r.a.arr).filter!((x: typeof r.n) => x.gt(1), 1),
    "keys: an argument": () => any(r.m).keys!(1),
    "plus: a second argument": () => any(r.ts).plus!("1h", "UTC"),
    "minus: a second argument": () => any(r.d).minus!("1d", 1),
    "last: a third argument": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).last!("1h", { on: "ts" }, 1),
    "last: an option it does not take": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).last!("1h", { on: "ts", closed: "both" }),
    "cached: a third argument": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).cached!("1m", {}, 1),
    "cached: an option it does not take": () => (probe as unknown as Record<string, (...args: unknown[]) => unknown>).cached!("1m", { ttl: "1h" }),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(cases).map(([what, attempt]) => [what, code(attempt)])), Object.fromEntries(Object.keys(cases).map((what) => [what, "E-TYPE"])));
  // A Date column is now lowered via day-scaled RANGE (decision 0087).
  assert.equal(code(() => r.n.sum().roll({ window: "1d", on: r.d })), "no error");
  // What each member takes still builds.
  assert.equal(code(() => r.n.sum().roll({ window: "1h", on: r.ts, closed: "both", by: "s", minPeriods: 1, support: "perLeaf" })), "no error");
  assert.equal(code(() => r.n.sum().roll({ rows: 2, orderBy: "ts", by: "s", minPeriods: 1, support: "perLeaf" })), "no error");
});

test("issue #154: every member that is built refuses one argument more than its contract takes, and an option its contract does not name, with E-TYPE naming what it takes; and still takes what its contract gives it, an option given as undefined and a record with no keys among them", () => {
  const r = probe.c;
  const lib = chdf as unknown as Record<string, unknown>;
  type Receiver = () => unknown;
  // A valid call of each member: what it is called on, then its arguments. The members come from what the contracts
  // specify and the library builds (`npm run surface`, which proves each by its use in dogfood/uses.ts), so a member
  // built later is walked too, and fails here until it has a row.
  const plan = probe.limit(1).toIR();
  const roledProbe = probe.withRoles({ measures: [["n", { kind: "additive" }]] });
  const semModel = modelEntry.createModel({ probe: { listed: roledProbe } }, { probe: { listed: { measures: { rows: count() } } } });
  const semLib = modelEntry as unknown as Record<string, unknown>;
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
    rowNumber: [() => lib, { orderBy: "n" }],
    rank: [() => lib, { orderBy: ["s"] }],
    denseRank: [() => lib, { orderBy: [{ by: "s", dir: "desc" }] }],
    asc: [() => lib, "n", { nulls: "first" }],
    desc: [() => lib, "n", { nulls: "last" }],
    lit: [() => lib, 1.5, t.Float64],
    param: [() => lib, "n", t.UInt32],
    ago: [() => lib, "1h"],
    when: [() => lib, [[r.n.gt(1), r.s]], "few"],
    catalog: [() => lib, snapshot],
    tableRef: [() => lib, "probe", "third", { n: t.UInt8 }],
    loadPlan: [() => lib, canonicalize(plan), { mode: "safe" }],
    sql: [() => lib, ((strings: TemplateStringsArray, ..._: unknown[]) => strings)`${1} + ${2}`, 1, 2],
    expr: [() => lib, ((strings: TemplateStringsArray, ..._: unknown[]) => strings)`${1} + ${2}`, 1, 2],
    where: [() => lib, ((strings: TemplateStringsArray, ..._: unknown[]) => strings)`${1} = ${2}`, 1, 2],
    canonicalize: [() => lib, plan],
    toSource: [() => sourceEntry as unknown as Record<string, unknown>, plan],
    parseSource: [() => sourceEntry as unknown as Record<string, unknown>, sourceEntry.toSource(plan), { mode: "safe" }],
    planHash: [() => lib, plan],
    rolesOf: [() => lib, model.db.probe.listed.limit(1).toIR(), snapshot],
    verifyManifest: [() => sealedLib, sealedSample.manifest],
    bindSealedParams: [() => sealedLib, sealedEntrySample, { s: "a" }],
    createEndpointTransport: [() => sealedLib, { manifest: sealedSample.manifest, url: "https://example.invalid" }],
    createSealedClient: [() => sealedLib, sealedSample.manifest, { url: "https://example.invalid" }],
    seal: [() => sealLib, { by_s: sealedQueryFrame }, { target: "handlers" }],
    pruneHashes: [() => sealLib, [sealedSample.manifest], []],
    "SealedClient.call": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.run": [() => sealedClientSample, "by_s", { s: "a" }],
    "SealedClient.options": [() => sealedClientSample, "by_s", "s"],
    createModel: [() => semLib, model],
    summarize: [() => semLib, probe, { by: "s", measures: { rows: count() } }],
    rollup: [() => semLib, roledProbe, { by: "s" }],
    validateRequest: [() => semLib, semModel, sampleReq],
    fromRequest: [() => semLib, semModel, sampleReq],
    semanticOverlay: [() => semLib, { probe: { listed: roledProbe } }, { probe: { listed: { measures: { rows: count() } } } }],
    "SemanticModel.summarize": [() => semModel, "listed", { by: "s", measures: ["rows"] }],
    "SemanticModel.rollup": [() => semModel, "listed", { by: "s" }],
    "SemanticModel.request": [() => semModel, sampleReq],
    "SemanticModel.validateRequest": [() => semModel, sampleReq],
    "SemanticModel.describe": [() => semModel],
    "SemanticModel.toOverlay": [() => semModel],
    "SemanticTable.summarize": [() => semModel.db.probe.listed, { by: "s", measures: ["rows"] }],
    "SemanticTable.rollup": [() => semModel.db.probe.listed, { by: "s" }],
    "TypeSpecs.Decimal": [() => t, 18, 4],
    "TypeSpecs.FixedString": [() => t, 8],
    "TypeSpecs.DateTime": [() => t, "UTC"],
    "TypeSpecs.DateTime64": [() => t, 3, "UTC"],
    "TypeSpecs.Enum": [() => t, "a", "b", "c"],
    "TypeSpecs.Hint": [() => t, "a", "b"],
    "TypeSpecs.Nullable": [() => t, t.UInt8],
    "TypeSpecs.LowCardinality": [() => t, t.String],
    "TypeSpecs.Array": [() => t, t.UInt8],
    "TypeSpecs.Map": [() => t, t.String, t.UInt8],
    "TypeSpecs.opaque": [() => t, "Point"],
    "CoreOps.eq": [() => r.n, 1],
    "CoreOps.ne": [() => r.s, "x"],
    "CoreOps.isIn": [() => r.e, ["up"]],
    "CoreOps.isNull": [() => r.q],
    "CoreOps.notNull": [() => r.q],
    "CoreOps.fillNull": [() => r.q, 0],
    "CoreOps.cast": [() => r.n, t.Float64],
    "CoreOps.as": [() => r.s, t.UUID],
    "OrderOps.lt": [() => r.n, 1],
    "OrderOps.le": [() => r.n, 1],
    "OrderOps.gt": [() => r.n, 1],
    "OrderOps.ge": [() => r.n, 1],
    "OrderOps.between": [() => r.n, 1, 9],
    "SortOps.asc": [() => r.n, { nulls: "first" }],
    "SortOps.desc": [() => r.n, { nulls: "last" }],
    "NumericOps.add": [() => r.n, 1],
    "NumericOps.sub": [() => r.n, 1],
    "NumericOps.mul": [() => r.n, r.n],
    "NumericOps.div": [() => r.n, 2],
    "NumericOps.floordiv": [() => r.n, 2],
    "NumericOps.mod": [() => r.n, 3],
    "NumericOps.pow": [() => r.n, 2],
    "NumericOps.neg": [() => r.n],
    "NumericOps.abs": [() => r.x],
    "NumericOps.widen": [() => r.n],
    "FloatOps.isNaN": [() => r.x],
    "FloatOps.nanToNull": [() => r.x],
    "BoolOps.and": [() => r.b, r.n.gt(1)],
    "BoolOps.or": [() => r.b, r.n.gt(1)],
    "BoolOps.not": [() => r.b],
    "CommonKernels.count": [() => r.q],
    "CommonKernels.nunique": [() => r.s, { approx: true }],
    "CommonKernels.first": [() => r.s, { orderBy: "ts" }],
    "CommonKernels.last": [() => r.s, { orderBy: ["ts", { by: "n", dir: "desc", nulls: "first" }] }],
    "CommonKernels.shift": [() => r.n, 1, { by: "s", orderBy: "ts" }],
    "OrderKernels.min": [() => r.ts],
    "OrderKernels.max": [() => r.s],
    "NumericKernels.sum": [() => r.n, { minCount: 2 }],
    "NumericKernels.sumOrNull": [() => r.n],
    "NumericKernels.mean": [() => r.n],
    "NumericKernels.median": [() => r.x, { approx: true }],
    "NumericKernels.quantile": [() => r.x, 0.95, { approx: true }],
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
    "StringAccessors.str.len": [() => r.s],
    "StringAccessors.str.lower": [() => r.s],
    "StringAccessors.str.upper": [() => r.s],
    "StringAccessors.str.slice": [() => r.s, 2, 3],
    "StringAccessors.str.contains": [() => r.s, "ab"],
    "StringAccessors.str.startsWith": [() => r.s, "a"],
    "StringAccessors.str.endsWith": [() => r.s, "z"],
    "StringAccessors.str.like": [() => r.s, "a_%"],
    "StringAccessors.bytes.len": [() => r.s],
    "StringAccessors.bytes.slice": [() => r.s, 1, 2],
    "TimeAccessors.inRange": [() => r.ts, "2026-01-01T00:00:00Z", ago("1h")],
    "TimeAccessors.plus": [() => r.ts, "5ms"],
    "TimeAccessors.minus": [() => r.ts, "1mo"],
    "TimeAccessors.dt.floor": [() => r.ts, "1d", { tz: "Europe/Paris" }],
    "TimeAccessors.dt.year": [() => r.ts, { tz: "Europe/Paris" }],
    "TimeAccessors.dt.month": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.day": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.hour": [() => r.ts, { tz: "UTC" }],
    "TimeAccessors.dt.minute": [() => r.ts],
    "TimeAccessors.dt.second": [() => r.ts],
    "DateAccessors.plus": [() => r.d, "3d"],
    "DateAccessors.minus": [() => r.d, "1mo"],
    "DateAccessors.dt.year": [() => r.d],
    "DateAccessors.dt.month": [() => r.d],
    "DateAccessors.dt.day": [() => r.d],
    "DateAccessors.dt.floor": [() => r.d, "1w", { tz: "Europe/Paris" }],
    "MapAccessors.at": [() => r.m, "key"],
    "MapAccessors.keys": [() => r.m],
    "ArrayAccessors.arr.len": [() => r.a],
    "ArrayAccessors.arr.at": [() => r.a, -1],
    "ArrayAccessors.arr.contains": [() => r.a, 3],
    "ArrayAccessors.arr.map": [() => r.a, (item: typeof r.n) => item.mul(2)],
    "ArrayAccessors.arr.filter": [() => r.a, (item: typeof r.n) => item.gt(1)],
    "law.unique": [() => law, "n", "s"],
    "law.notNull": [() => law, "n", "s"],
    "law.causal": [() => law, { granularity: "sequence" }],
    "ParamBuilder.optional": [() => param, "n", t.UInt32],
    "Grouped.agg": [() => probe.groupBy("s"), () => ({ rows: count() })],
    "Resampled.agg": [() => probe.resample("5m", { on: "ts" }), () => ({ rows: count() })],
    "Frame.col": [() => probe, "n"],
    "Frame.filter": [() => probe, r.b, (row: typeof r) => row.n.gt(1), [r.x.gt(0)]],
    "Frame.select": [() => probe, "n", "s", "x"],
    "Frame.drop": [() => probe, "a", "m"],
    "Frame.rename": [() => probe, { n: "count" }],
    "Frame.assign": [() => probe, (row: typeof r) => ({ twice: row.n.mul(2) })],
    "Frame.sortBy": [() => probe, "s", { by: "n", dir: "desc", nulls: "first" }, r.x],
    "Frame.limit": [() => probe, 10, { offset: 5 }],
    "Frame.limitBy": [() => probe, 10, { by: "n", offset: 5 }],
    "Frame.distinct": [() => probe],
    "Frame.distinctValues": [() => probe, "s", { dropNull: true }],
    "Frame.valueCounts": [() => probe, "s", { order: "value", dropNull: true }],
    "Frame.nanToNull": [() => probe],
    "Frame.last": [() => probe, "7d", { on: "ts" }],
    "Frame.groupBy": [() => probe, ["s", "e"], { dropNull: true }],
    "Frame.agg": [() => probe, (row: typeof r) => ({ total: row.n.sum() })],
    "Frame.resample": [() => probe, "1mo", { on: "ts", by: ["s"], tz: "UTC", label: "right", fill: { policy: "locf", stalenessCap: "1d" } }],
    "Frame.join": [() => probe, other, { on: "n", how: "left", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), suffix: "_o", nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.leftJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), suffix: "_o", nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.semiJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.antiJoin": [() => probe, other, { on: "n", where: (left: typeof r, right: typeof r) => left.x.lt(right.x), nullsEqual: false, expect: "m:1", validate: false }],
    "Frame.asofJoin": [() => probe, other, { on: "n", time: ["ts", "ts"], how: "inner", direction: "backward", allowExact: true, tolerance: "1h", tieBreak: "seq", validateMatch: { valid: (right: typeof r) => right.x.gt(0), as: "status" }, suffix: "_o" }],
    "Frame.union": [() => probe, probe.limit(1), probe.limit(2)],
    "Frame.latestBy": [() => probe, { key: "s", orderBy: "ts" }],
    "Frame.pipe": [() => probe, (frame: AnyFrame) => frame],
    "Frame.untyped": [() => probe],
    "Frame.typed": [() => probe],
    "Frame.cached": [() => probe, "1m", { quantize: "1s" }],
    "Frame.bind": [() => probe.filter((row) => row.n.gt(param("least"))), { least: 1 }],
    "Frame.expect": [() => probe, law.unique("n"), { assume: true }],
    "Frame.withRoles": [() => probe, { entityKeys: ["s"], eventTime: "ts" }],
    "Frame.checkCausal": [() => probe, { asOf: "ts", granularity: "sequence" }],
    "Frame.sql": [() => probe.limit(1)],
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
    "Frame.scalar": [() => syncMockConnection(snapshot).attach(probe), "n"],
    "Frame.stream": [() => syncMockConnection(snapshot).attach(probe)],
    "Frame.toArrow": [() => syncMockConnection(snapshot).attach(probe)],
    "TableHandle.open": [() => model.table("probe", "listed")],
    "Catalog.table": [() => model, "probe", "listed"],
    "Catalog.frame": [() => model, model.db.probe.listed.limit(1).toIR()],
    "Catalog.annotate": [() => model, [{ database: "probe", table: "listed", roles: { appendOnly: true } }]],
    "Catalog.info": [() => model],
    connect: [() => chdf, { url: "http://127.0.0.1:8123", transport: { kind: "mock", probe: async () => ({ capabilities: syncMockConnection(snapshot).capabilities, catalog: snapshot }), execute: async () => { throw new Error("unused"); } } }],
    "Connection.attach": [() => syncMockConnection(snapshot), probe],
    "Connection.view": [() => syncMockConnection(snapshot), "probe.active", { x: 1 }],
    "Connection.query": [() => syncMockConnection(snapshot), sql`SELECT 1`],
    "Connection.inline": [() => syncMockConnection(snapshot), [{ a: 1 }], { a: t.Int32 }],
    "Connection.observe": [() => syncMockConnection(snapshot), []],
    "Connection.doctor": [() => syncMockConnection(snapshot)],
    "Connection.disconnect": [() => syncMockConnection(snapshot)],
    "Table.col": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }), "n"],
    "Table.rows": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.toArrow": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Table.detach": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "Column.get": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("n"), 0],
    "Column.toFloat64Array": [() => new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }).col("n"), { allowPrecisionLoss: false }],
    "DecimalValue.toString": [() => new DecimalValueImpl(1234n, 2)],
    "InstantValue.toISOString": [() => new InstantValueImpl(1_700_000_000_000n, 3, "UTC")],
    "DateValue.toISOString": [() => new DateValueImpl(20_000)],
    "DynamicAccessors.inRange": [() => tableRef("probe", "dynamic").col("ts"), "2026-01-01T00:00:00Z", ago("1h")],
    "DynamicAccessors.at": [() => tableRef("probe", "dynamic").col("m"), "k"],
    "Builders.planOf": [() => chdf.build, probe],
    "Builders.exprOf": [() => chdf.build, probe.c.n],
    "Builders.frame": [() => chdf.build, chdf.build.planOf(probe), probe],
    "Builders.row": [() => chdf.build, chdf.build.exprOf(probe.c.n), t.UInt32],
    "Builders.agg": [() => chdf.build, chdf.build.exprOf(probe.c.n.sum()), t.UInt64],
    "Builders.ident": [() => chdf.build, "n"],
    "Builders.fnName": [() => chdf.build, "abs"],
    toLocal: [() => localEntry as unknown as Record<string, unknown>, new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } })],
    "LocalFrame.filter": [() => localEntry.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), { n: 1 }, { m: 2 }],
    "LocalFrame.select": [() => localEntry.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalFrame.sortBy": [() => localEntry.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }, { info: { name: "m", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([2]) }, readValue: () => 2 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n", "m"],
    "LocalFrame.head": [() => localEntry.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), 1],
    "LocalFrame.groupBy": [() => localEntry.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never), "n"],
    "LocalFrame.collect": [() => localEntry.toLocal(new TableImpl(1, [{ info: { name: "n", typeText: "Int32", dtype: { kind: "int", bits: 32, signed: true } }, length: 1, nullCount: 0, storage: { kind: "int32", values: new Int32Array([1]) }, readValue: () => 1 }], { queryId: "q", planHash: "h", complete: true, order: "arbitrary", approximate: [], cache: "none", advice: [], ledger: { laws: [], entries: [] } }) as never)],
  };
  // `guide()` belongs to the entry point chdf/guide, which imports no code (decision 0022): it takes no argument and
  // has no option to drop, and is the one built member this does not hold.
  const apart = new Set(["guide (chdf/guide)"]);
  const bareName = (name: string): string => name.replace(/ \([^)]+\)$/, "");
  const contracts = takesOf();
  const walked = coverage().members.filter((m) => m.status === "built" && !apart.has(m.name) && contracts.has(bareName(m.name)));
  assert.ok(walked.length > 140, `every callable member that is built: ${walked.length}`);
  assert.deepEqual(walked.filter((m) => !(bareName(m.name) in calls)).map((m) => bareName(m.name)), [], "each built member has a call here");
  assert.deepEqual(Object.keys(calls).filter((name) => !walked.some((m) => bareName(m.name) === name)), [], "each call here is of a built member");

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
    found[`${name}: as its contract shows`] = code(() => call(name, args));
    expected[`${name}: as its contract shows`] = "no error";
    if (most === Infinity) {
      // Variadic by its contract: it keeps taking many.
      assert.ok(args.length >= 2, `${name} takes many, and is called here with many`);
      continue;
    }
    // One argument too many: the arguments it takes, each left out where it may be, and one more.
    const padded = Array.from({ length: most }, (_, i) => args[i]);
    const extra = message(() => call(name, [...padded, 1]));
    found[`${name}: one argument too many`] = extra.replace(/^(E-TYPE: \S+(?: with a function)? takes (?:at most \d+ arguments?|no argument)), and was given \d+\..*$/s, "$1");
    expected[`${name}: one argument too many`] = `E-TYPE: ${extra.split(" ")[1]} takes ${most ? `at most ${most} argument${most > 1 ? "s" : ""}` : "no argument"}`;
    if (!options) continue;
    // One unknown option, beside what a valid call gives: refused, naming the options its contract gives it.
    const last = most - 1;
    const unknown = [...padded.slice(0, last), { ...(padded[last] as object | undefined), zzUnknown: 1 }];
    const said = message(() => call(name, unknown));
    const named = /takes no option "zzUnknown": it takes ([^.]*)\./.exec(said)?.[1]?.split(", ");
    found[`${name}: an unknown option`] = said.startsWith("E-TYPE") && named ? `E-TYPE, it takes ${[...named].sort().join(" ")}` : said;
    expected[`${name}: an unknown option`] = `E-TYPE, it takes ${[...options.keys].sort().join(" ")}`;
    if (!options.optional) continue;
    // An option given as undefined, and a record with no keys, are no options.
    for (const [what, value] of [["undefined", undefined], ["{}", {}]] as const) {
      const without = code(() => call(name, padded.slice(0, last)));
      found[`${name}: options ${what}`] = code(() => call(name, [...padded.slice(0, last), value]));
      expected[`${name}: options ${what}`] = without;
    }
  }
  assert.deepEqual(found, expected);

  // What the walk does not reach: a record inside a record, a pair of when, and the form of select with a function.
  const nested: Record<string, () => unknown> = {
    "a sort key's record, in sortBy": () => probe.sortBy({ by: "s", direction: "desc" } as never),
    "a sort key's record, in an orderBy": () => r.n.first({ orderBy: [{ by: "ts", order: "desc" }] } as never),
    "a sort key's record, in shift": () => r.n.shift(1, { orderBy: { by: "ts", nullsFirst: true } } as never),
    "a sort key's record, in latestBy": () => probe.latestBy({ key: "s", orderBy: { by: "ts", desc: true } } as never),
    "resample's fill": () => probe.resample("5m", { on: "ts", fill: { policy: "locf", cap: "1h" } as never }),
    "asofJoin's validateMatch": () => probe.asofJoin(other, { on: "n", time: ["ts", "ts"], tieBreak: "seq", validateMatch: { valid: (right: typeof other.c) => right.x.gt(0), as: "status", strict: true } as never }),
    "ewm's halflife in rows": () => r.x.ewm({ halflife: { rows: 3, adjust: false } as never, orderBy: "ts" }),
    "a branch of when with a third entry": () => when([[r.n.gt(1), r.s, "and more"] as never], "few"),
    "select with a function, and a name": () => (probe as unknown as { select(...args: unknown[]): unknown }).select((row: typeof r) => ({ v: row.n }), "n"),
    "options that are not a record": () => (probe as unknown as { limit(...args: unknown[]): unknown }).limit(5, 10),
    "options that are an expression": () => (r.n as unknown as { shift(...args: unknown[]): unknown }).shift(1, r.s),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(nested).map(([what, attempt]) => [what, code(attempt)])), Object.fromEntries(Object.keys(nested).map((what) => [what, "E-TYPE"])));
  // The issue's own examples, each a wrong query before: now each is refused, and names what it takes.
  assert.match(message(() => (r.n as unknown as { add(...args: unknown[]): unknown }).add(1, 2)), /^E-TYPE: add takes at most 1 argument, and was given 2\./);
  assert.match(message(() => r.n.sum().over({ partitionBy: "sym" } as never)), /^E-TYPE: over takes no option "partitionBy": it takes by, support\./);
  assert.match(message(() => (probe as unknown as { limit(...args: unknown[]): unknown }).limit(5, { foo: 1 })), /^E-TYPE: limit takes no option "foo": it takes offset\./);
  // What its record holds with an undefined in it, and what a sort key's record leaves out, still builds.
  assert.equal(code(() => probe.sortBy({ by: "s", dir: undefined, nulls: undefined })), "no error");
  assert.equal(code(() => probe.limit(5, { offset: undefined })), "no error");
  assert.equal(code(() => when([[r.n.gt(1), r.s]])), "no error");
  // A record is told by the shape of its prototype chain, not by identity with this realm's Object.prototype: one made in
  // another realm (an iframe, a vm context) or with no prototype is a record, and builds the same plan. A class instance,
  // an array and a Date are not.
  const foreign = runInNewContext("({ offset: 2 })") as { offset: number };
  assert.notEqual(Object.getPrototypeOf(foreign), Object.prototype);
  const bare = Object.assign(Object.create(null) as { offset: number }, { offset: 2 });
  for (const options of [foreign, bare]) assert.deepEqual(probe.limit(5, options).toIR(), probe.limit(5, { offset: 2 }).toIR());
  assert.match(message(() => probe.limit(5, runInNewContext("({ foo: 1 })") as never)), /^E-TYPE: limit takes no option "foo": it takes offset\./);
  for (const options of [new (class Options { offset = 2; })(), [2], new Date(0)]) assert.equal(code(() => probe.limit(5, options as never)), "E-TYPE");
});

test("L13 [fixture]: a lambda in a deep expression costs no stack: 20 000 deep below it, above it, or inside its function, each closes, and loads back as itself where the limits allow (second review, finding 1)", () => {
  const r = probe.c;
  const DEEP = 20_000;
  const big = { mode: "safe" as const, maxNodes: 1_000_000, maxDepth: 1_000_000 };
  const loadsAsItself = (frame: AnyFrame, what: string): void => {
    const plan = frame.toIR();
    const back = loadPlan(canonicalize(plan), big);
    assert.equal(canonicalize(back), canonicalize(plan), what);
    assert.equal(planHash(back), planHash(plan), what);
  };
  // The lambda at the bottom of the chain, and the depth above it.
  let above: typeof r.n = r.a.arr.map((x) => x.add(1)).arr.len().widen() as never;
  for (let i = 0; i < DEEP; i++) above = above.add(1) as never;
  loadsAsItself(probe.select(() => ({ v: above })), "a lambda at the bottom of a deep expression");
  // The depth below it: a deep expression of the element, inside its function.
  const inside = probe.select((row) => ({
    v: row.a.arr.map((x) => {
      let e = x.widen().widen().widen();
      for (let i = 0; i < DEEP; i++) e = e.add(1) as never;
      return e;
    }),
  }));
  loadsAsItself(inside, "the depth inside a lambda's function");
  // A lambda at the top of a deep expression, lifted into another lambda's function.
  let deepColumn: typeof r.n = r.n.widen() as never;
  for (let i = 0; i < DEEP; i++) deepColumn = deepColumn.add(1) as never;
  const lifted = r.a.arr.filter((x) => x.widen().widen().widen().lt(deepColumn as never));
  loadsAsItself(probe.select((row) => ({ v: row.a.arr.map((y) => lifted.arr.len().add(y.widen().widen().widen() as never)) })), "a deep lambda lifted into another");
  // Under the loader's own limits such a plan is refused as too big, by name, and nothing throws a RangeError.
  assert.equal(code(() => loadPlan(canonicalize(probe.select(() => ({ v: above })).toIR()), { mode: "safe" })), "E-IR");
});

test("issue #114: the function of arr.map or arr.filter returns no reduction, scope or shift, which range over the rows of a frame; and a loaded plan holding one in a lambda is E-IR (second review, finding 2)", () => {
  const r = probe.c;
  const refused: Record<string, () => unknown> = {
    "a scope of the element's reduction": () => r.a.arr.map((x) => x.sum().over() as never),
    "a scope of the count of rows": () => r.a.arr.map(() => count().over() as never),
    "a shift of the element": () => r.a.arr.map((x) => x.shift(1)),
    "a scope partitioned by the element": () => r.a.arr.map((x) => r.n.sum().over({ by: x })),
    "a cum, built outside and used inside": () => {
      const running = r.n.sum().cum();
      return r.a.arr.map((x) => x.widen().widen().add(running as never));
    },
    "a difference, which is a shift": () => r.a.arr.filter(() => r.x.diff().gt(0)),
    "a rolling window": () => r.a.arr.map(() => r.n.sum().roll({ rows: 2 })),
    "a reduction alone, which a row expression refuses": () => r.a.arr.map((x) => x.sum() as never),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(refused).map(([what, attempt]) => [what, code(attempt)])), Object.fromEntries(Object.keys(refused).map((what) => [what, "E-COMBO"])));
  // A column of the row used inside the function stays as it is.
  assert.equal(code(() => probe.select((row) => ({ v: row.a.arr.map((x) => x.widen().add(row.n.widen().widen() as never)) }))), "no error");
  // As data: a lambda's body holding a reduction, a scope or a shift is E-IR in both modes.
  const plain = JSON.parse(bytes(probe.select((row) => ({ v: row.a.arr.map((x) => x.add(1)) })))) as { root: { exprs: [string, { args: [Json, { body: Json }] }][] } };
  const sum = { kind: "agg", kernel: "sum", args: [{ kind: "col", name: "n" }], options: {}, where: null, distinct: false };
  for (const [what, body] of [
    ["a reduction", sum],
    ["a scope", { kind: "window", body: sum, scope: { kind: "over", by: [], support: "joint" } }],
    ["a shift", { kind: "shift", arg: { kind: "var", name: "v0" }, n: 1, by: [], orderBy: [] }],
    ["a shift deep in the body", { kind: "bin", op: "ADD", lhs: { kind: "var", name: "v0" }, rhs: { kind: "shift", arg: { kind: "col", name: "n" }, n: 1, by: [], orderBy: [] } }],
  ] as const) {
    const forged = structuredClone(plain);
    forged.root.exprs[0]![1].args[1].body = body as never;
    for (const mode of ["safe", "trusted"] as const) assert.equal(code(() => loadPlan(forged, { mode })), "E-IR", `${what}, ${mode}`);
  }
});

test("issue #114: what the second review found: floordiv refuses an argument more, an element of no known type is unknown, and a message says what the receiver takes (findings 4, 5 and 6)", () => {
  const r = probe.c;
  assert.equal(code(() => (r.n as unknown as { floordiv(a: number, b: number): unknown }).floordiv(3, 99)), "E-TYPE");
  // An element of no known type, a fragment of SQL, makes an array of unknown type: not "Array()". A relative time has a type now,
  // DateTime64(9, 'UTC') (decision 0068), and an array of it is an array of that.
  const unknown = r.a.arr.map(() => sql`1`);
  assert.equal(inside(unknown).rt.text, "");
  assert.equal(inside(unknown).rt.kind, "array");
  assert.equal(inside(r.a.arr.map(() => ago("1h"))).rt.text, "Array(DateTime64(9, 'UTC'))");
  // Messages that say what is wrong.
  const message = (attempt: () => unknown): string => {
    try {
      attempt();
    } catch (error) {
      if (error instanceof ChdfError) return error.message;
      throw error;
    }
    return "no error";
  };
  assert.match(message(() => r.a.arr.contains(r.n as never)), /^E-TYPE: arr\.contains takes a value here, not an expression\./);
  assert.match(message(() => r.a.arr.map((x) => r.m.at(x as never))), /^E-TYPE: at takes a key, a value, and not an expression\./);
  assert.match(message(() => (r.d.dt as unknown as { year(options: object): unknown }).year({ foo: 1 })), /^E-TYPE: dt\.year takes no argument, and was given 1\./);
  assert.doesNotMatch(message(() => (r.d.dt as unknown as { year(options: object): unknown }).year({ foo: 1 })), /it takes tz/);
  assert.match(message(() => (r.d.dt as unknown as { year(options?: unknown): unknown }).year(undefined)), /^E-TYPE: dt\.year takes no argument, and was given 1\./);
  assert.match(message(() => (r.d.dt as unknown as { month(options?: unknown): unknown }).month({})), /^E-TYPE: dt\.month takes no argument, and was given 1\./);
  assert.match(message(() => (r.d.dt as unknown as { day(options?: unknown): unknown }).day({ tz: "UTC" })), /^E-TYPE: dt\.day takes no argument, and was given 1\./);
  assert.match(message(() => r.ts.dt.year({ foo: 1 } as never)), /^E-TYPE: dt\.year takes no option "foo": it takes tz\./);
  // #158: BoolKernels.sum takes no options (no minCount) and Bool has no sumOrNull; match/ignoreCase require search; dropNull/order validate.
  assert.match(message(() => (r.b as unknown as { sum(o: unknown): unknown }).sum({ minCount: 1 })), /^E-TYPE: sum takes no argument, and was given 1\./);
  assert.match(message(() => (r.b as unknown as { sum(o?: unknown): unknown }).sum(undefined)), /^E-TYPE: sum takes no argument, and was given 1\./);
  assert.match(message(() => (r.b as unknown as { sumOrNull(): unknown }).sumOrNull()), /^E-TYPE: sumOrNull applies to a number, not Bool\./);
  assert.match(message(() => probe.distinctValues("s", { match: "contains" } as never)), /^E-TYPE: distinctValues\(\{ match \}\) only applies alongside search\./);
  assert.match(message(() => probe.valueCounts("s", { ignoreCase: false } as never)), /^E-TYPE: valueCounts\(\{ ignoreCase \}\) only applies alongside search\./);
  assert.match(message(() => probe.distinctValues("s", { dropNull: "yes" as never })), /^E-TYPE: distinctValues\(\{ dropNull \}\) takes true or false\./);
  assert.match(message(() => probe.valueCounts("s", { dropNull: 1 as never })), /^E-TYPE: valueCounts\(\{ dropNull \}\) takes true or false\./);
  assert.match(message(() => probe.valueCounts("s", { order: "asc" as never })), /^E-TYPE: valueCounts\(\{ order \}\)/);
});

test("issue #114: what it ruled refuses by name does, each with its name: roll over time without on, a sort key's collate; last (#249), resample and dt.floor (#230) on a Date are built", () => {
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
      "a sort key's collate": refused(() => probe.sortBy({ by: "s", collate: "en" })),
      "a collate in a reduction's order": refused(() => probe.c.n.first({ orderBy: [{ by: "s", collate: "en" }] })),
    },
    {
      "last on a Date": "no error",
      "resample on a Date": "no error",
      "dt.floor on a Date": "no error",
      "roll over time without on": "no error",
      "a sort key's collate": "E-CAPABILITY: A sort key with collate",
      "a collate in a reduction's order": "E-CAPABILITY: A sort key with collate",
    },
  );
  // roll over time without on resolves to eventTime at the verb (§8.5), or refuses E-TYPE without an eventTime role.
  assert.equal(code(() => probe.select((r) => ({ v: r.n.sum().roll({ window: "1h" }) }))), "E-TYPE");
  const withEvent = probe.withRoles({ eventTime: "ts" }).select((r) => ({ v: r.n.sum().roll({ window: "1h" }) }));
  assert.deepEqual((withEvent.toIR().root as any).exprs[0][1].scope.frame.on, { kind: "col", name: "ts" });
});

const OTHER: Json[] = [null, true, 7, "seven", [], [7], {}, { kind: "scan" }];
const jsonType = (value: Json): string => (value === null ? "null" : Array.isArray(value) ? "list" : typeof value);
/** Places that hold a node or null: there, null is a plan. */
const NULLABLE = new Set(["bucket", "otherwise", "where", "tolerance", "validate"]);
const outcome = (plan: unknown): string => code(() => loadPlan(plan, { mode: "safe" }));

test("L11 [fixture]: the nodes issue #26 added are as closed as the rest: a field too many, a required field gone or a value of another type is E-IR", () => {
  const rows = Object.assign({}, ...TABLES) as Record<string, { f: object; o?: object }>;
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
      if (outcome(plan) !== wanted) loaded.push(`${name}: ${what}: ${outcome(plan)}, not ${wanted}`);
    };
    for (const { path, value } of places) {
      const where = path.join(".") || "the plan";
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        for (const extra of ["extra", "hash", "kind_", "0"]) expect(`a field named ${extra} in ${where}`, forged([...path, extra], (parent, key) => (parent[key] = 1)));
        // A node with a row in the loader's table: each field it must have, gone; each it may have, gone and still a plan.
        const row = typeof value["kind"] === "string" ? rows[value["kind"]] : undefined;
        if (row) {
          for (const field of Object.keys(row.f)) expect(`${where} without ${field}`, forged([...path, field], (parent, key) => delete parent[key]));
          for (const field of Object.keys(row.o ?? {})) {
            // Roles are the one node that needs something and no one thing.
            if (field in value && !(value["kind"] === "param")) expect(`${where} without ${field}, which it may leave out`, forged([...path, field], (parent, key) => delete parent[key]), "no error");
          }
        }
      }
      if (path.length === 0) continue;
      for (const wrong of OTHER) {
        if (jsonType(wrong) === jsonType(value)) continue;
        if (wrong === null && NULLABLE.has(String(path.at(-1)))) continue;
        expect(`${JSON.stringify(wrong)} at ${where}`, forged(path, (parent, key) => (parent[key] = wrong)));
      }
    }
  }
  assert.deepEqual(loaded, []);
  assert.ok(tried > 5000, `${tried} forged plans`);
});

test("L11 [fixture]: what a loaded plan may say in the new nodes is what a builder could have written: one spelling, and nothing empty", () => {
  const plan = (make: () => AnyFrame, change: (text: string) => string): unknown => JSON.parse(change(bytes(make()))) as unknown;
  const refused: [string, unknown][] = [
    ["a length of no time", plan(more["buckets of a day on a column with a zone"]!, (text) => text.replace('"ns":"86400000000000"', '"ns":"0"'))],
    ["a length with a leading zero", plan(more["buckets of a day on a column with a zone"]!, (text) => text.replace('"ns":"86400000000000"', '"ns":"086400000000000"'))],
    ["a length as a number", plan(more["buckets of a day on a column with a zone"]!, (text) => text.replace('"ns":"86400000000000"', '"ns":86400000000000'))],
    ["a fixed length in months", plan(more["buckets of a quarter"]!, (text) => text.replace('"kind":"calendar"', '"kind":"fixed"'))],
    ["a calendar tolerance", plan(more["an as-of join with everything said"]!, (text) => text.replace('{"kind":"fixed","ns":"300000000000"}', '{"kind":"calendar","months":1}'))],
    ["a halflife of no rows", plan(more["reductions with every option left out"]!, (text) => text.replace('"rows":10', '"rows":0'))],
    ["a time zone that ends the bucket", plan(more["buckets of a quarter"]!, (text) => text.replace('"tz":"UTC"', `"tz":"UTC') --"`))],
    ["a staleness cap with nothing to fill", plan(uses["Resampled.agg"]!, (text) => text.replace('"policy":"locf"', '"policy":"none"'))],
    ["laws out of order", plan(more["three laws on one node"]!, (text) => text.replace(/"laws":\[(\{.*?\}),(\{"atLeast":"checked".*?\}),/, '"laws":[$2,$1,'))],
    ["the same law twice", plan(uses["law.notNull"]!, (text) => text.replace(/"laws":\[(.*)\],"source"/, '"laws":[$1,$1],"source"'))],
    ["an expect with no law", plan(uses["law.notNull"]!, (text) => text.replace(/"laws":\[.*\],"source"/, '"laws":[],"source"'))],
    ["a law about no column", plan(uses["law.notNull"]!, (text) => text.replace('"columns":["n"]', '"columns":[]'))],
    ["an expect on an expect", { irVersion: "0.5.0", root: { ...(JSON.parse(bytes(uses["law.notNull"]!())) as { root: object }).root, source: (JSON.parse(bytes(uses["law.causal"]!())) as { root: object }).root } }],
    ["roles with nothing in them", plan(uses["Frame.withRoles"]!, (text) => text.replace(/"roles":\{.*?\},"source"/, '"roles":{},"source"'))],
    ["a role this version does not know", plan(uses["Frame.withRoles"]!, (text) => text.replace('"eventTime":"ts"', '"eventTime":"ts","primaryKey":["n"]'))],
    ["a role column that is not a name", plan(uses["Frame.withRoles"]!, (text) => text.replace('"eventTime":"ts"', '"eventTime":""'))],
    ["a measure of an unknown kind", plan(more["every role"]!, (text) => text.replace('"kind":"snapshot"', '"kind":"semiadditive"'))],
    ["a join on nothing", plan(more["a semi join"]!, (text) => text.replace('"on":["n"]', '"on":[]'))],
    ["a join of an unknown kind", plan(more["a semi join"]!, (text) => text.replace('"how":"semi"', '"how":"cross"'))],
    ["an as-of join that is a semi join", plan(uses["Frame.asofJoin"]!, (text) => text.replace('"how":"left"', '"how":"semi"'))],
    ["a tie-break of nothing", plan(uses["Frame.asofJoin"]!, (text) => text.replace(/"tieBreak":\[.*?\],"time"/, '"tieBreak":[],"time"'))],
    ["a tie-break that asserts something else", plan(more["an as-of join with everything said"]!, (text) => text.replace('"tieBreak":"unique"', '"tieBreak":"any"'))],
    ["a status column with a reserved name", plan(more["an as-of join with everything said"]!, (text) => text.replace('"statusAs":"status"', '"statusAs":"_chdf_seen"'))],
    ["a union of one", { irVersion: "0.5.0", root: { kind: "union", inputs: [probe.toIR().root] } }],
    ["a union of none", { irVersion: "0.5.0", root: { kind: "union", inputs: [] } }],
    ["a latest row by nothing", plan(uses["Frame.latestBy"]!, (text) => text.replace(/"key":\[.*?\],"kind"/, '"key":[],"kind"'))],
    ["a case with no branch", plan(uses["when"]!, (text) => text.replace(/"branches":\[.*\],"kind":"case"/, '"branches":[],"kind":"case"'))],
    ["a side that is neither", plan(uses["Frame.join"]!, (text) => text.replace('"side":"left"', '"side":"outer"'))],
    ["a sample that is neither", plan(uses["AggOps.over"]!, (text) => text.replace('"support":"perLeaf"', '"support":"any"'))],
    ["a scope this version does not read", plan(uses["AggOps.over"]!, (text) => text.replace('"kind":"over"', '"kind":"roll"'))],
    ["a shift by half a row", plan(uses["CommonKernels.shift"]!, (text) => text.replace('"n":1', '"n":0.5'))],
    ["a variance with no ddof", plan(uses["NumericKernels.var"]!, (text) => text.replace('"ddof":0', ""))],
    ["a variance with ddof 2", plan(uses["NumericKernels.var"]!, (text) => text.replace('"ddof":0', '"ddof":2'))],
    ["a mean with a ddof", plan(uses["NumericKernels.mean"]!, (text) => text.replace('"options":{}', '"options":{"ddof":1}'))],
    ["a covariance of one thing", plan(uses["NumericKernels.cov"]!, (text) => text.replace(/"args":\[(\{.*?\}),\{.*?\}\]/, '"args":[$1]'))],
    ["an approximate sum", plan(uses["NumericKernels.sum"]!, (text) => text.replace('"minCount":2', '"approx":true'))],
    ["approx: false, which a builder leaves out", plan(uses["CommonKernels.nunique"]!, (text) => text.replace('"approx":true', '"approx":false'))],
    ["a weighted mean with an order", plan(uses["NumericKernels.wavg"]!, (text) => text.replace('"options":{}', '"options":{"orderBy":[]}'))],
    ["an ewm with no halflife", plan(uses["NumericKernels.ewm"]!, (text) => text.replace(/"halflife":\{.*?\},/, ""))],
    ["a stated type that is not a type", plan(uses["CoreOps.as"]!, (text) => text.replace('"type":"UUID"', '"type":"UUID) --"'))],
    ["a cast to something that is not a type", plan(uses["CoreOps.cast"]!, (text) => text.replace('"to":"Nullable(Float64)"', '"to":"Float64; DROP TABLE t"'))],
    ["a relative time of a month", plan(uses["ago"]!, (text) => text.replace('{"kind":"fixed","ns":"3600000000000"}', '{"kind":"calendar","months":1}'))],
    ["a unary operator the contracts lack", plan(uses["FloatOps.isNaN"]!, (text) => text.replace('"IS_NAN"', '"IS_INF"'))],
    ["an operator spelt as the server's", plan(uses["NumericOps.mod"]!, (text) => text.replace('"MOD_OR_NULL"', '"MODULO_OR_NULL"'))],
  ];
  for (const [what, forged] of refused) {
    assert.notEqual(canonicalize(forged), "", what);
    assert.equal(outcome(forged), "E-IR", what);
  }
  // Each forgery changed the plan it started from: none is a replace that found nothing.
  const originals = new Set(Object.values(frames).map((make) => bytes(make())));
  for (const [what, forged] of refused) assert.equal(originals.has(JSON.stringify(forged)) || originals.has(canonicalize(forged)), false, `${what}: the forgery is the honest plan`);
});

// ---- what each builder works out -------------------------------------------------------

test("join and asofJoin: keys merge, a right name the left has takes the suffix, a left join makes the right nullable, and a status column is a closed Enum (S9)", () => {
  const left = ["n: UInt32", "x: Float64", "q: Nullable(Float64)", "b: Bool", "s: String", "e: Enum8('up' = 1, 'down' = 2)", "ts: DateTime64(3, 'UTC')", "d: Date", "m: Map(String, UInt8)", "a: Array(UInt8)"];
  assert.deepEqual(schema(probe), left);
  assert.deepEqual(schema(probe.join(other, { on: "n" })), [...left, "ts_right: DateTime64(3, 'UTC')", "seq: UInt64", "x_right: Float64", "y: String"]);
  assert.deepEqual(schema(probe.join(other, { on: "n", how: "left", suffix: "2" })), [...left, "ts2: Nullable(DateTime64(3, 'UTC'))", "seq: Nullable(UInt64)", "x2: Nullable(Float64)", "y: Nullable(String)"]);
  assert.deepEqual(schema(probe.join(other, { on: ["n", "ts", "x"] })), [...left, "seq: UInt64", "y: String"]);
  assert.deepEqual(schema(probe.join(other, { on: "n", how: "semi" })), left);
  assert.deepEqual(schema(probe.join(other, { on: "n", how: "anti" })), left);
  // An as-of join keeps both time columns, and is a left join unless it says otherwise.
  assert.deepEqual(schema(probe.asofJoin(other, { on: "n", time: ["ts", "ts"], tieBreak: "seq" })).slice(left.length), ["ts_right: Nullable(DateTime64(3, 'UTC'))", "seq: Nullable(UInt64)", "x_right: Nullable(Float64)", "y: Nullable(String)"]);
  const audited = probe.asofJoin(other, { time: ["ts", "ts"], how: "inner", tieBreak: "unique", validateMatch: { valid: (r) => r.x.gt(0), as: "match" } });
  assert.deepEqual(schema(audited).slice(left.length), ["n_right: UInt32", "ts_right: DateTime64(3, 'UTC')", "seq: UInt64", "x_right: Float64", "y: String", "match: Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)"]);
  assert.equal(typeof audited.c.match.is.unmatched.and, "function", "the status column knows its labels");
  // A reference taken from a side carries it (spec §5.1), and the tie-break and the validation are of the right side.
  const node = (probe.join(other, { on: "n", where: (l, r) => l.x.lt(r.x) }).toIR().root as unknown as { where: { lhs: object; rhs: object }[] }).where[0]!;
  assert.deepEqual([node.lhs, node.rhs], [{ kind: "col", name: "x", side: "left" }, { kind: "col", name: "x", side: "right" }]);
  // A Date beside a DateTime is no time pair (S27): which instant the date begins at needs a zone. It is in the refusals below.
  const asof = probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: ["seq"] }).toIR().root as unknown as { tieBreak: object[]; time: string[]; on: string[] };
  assert.deepEqual(asof.tieBreak, [{ expr: { kind: "col", name: "seq", side: "right" }, dir: "asc", nulls: "last" }]);
  assert.deepEqual([asof.time, asof.on], [["ts", "ts"], []]);
});

test("resample: the bucket keeps the name of `on`, is never NULL and comes first, then the keys, then the reductions (spec §5.2, S16)", () => {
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
  // A step of a day or more needs a zone from somewhere (S15): the column's, or the option.
  assert.equal(code(() => late.resample("1d", { on: "plain" })), "E-TYPE");
  assert.equal(code(() => late.resample("1mo", { on: "plain" })), "E-TYPE");
  assert.equal(code(() => late.resample("23h", { on: "plain" })), "no error");
  assert.equal(code(() => late.resample("1d", { on: "plain", tz: "UTC" })), "no error");
  assert.equal(code(() => late.resample("1y", { on: "at" })), "no error");
});

test("nanToNull, withRoles, expect, union and latestBy: the schema each leaves", () => {
  const floats = tableRef("x", "f", { a: t.Float64, n: t.UInt8, b: t.Nullable(t.Float32), s: t.String });
  assert.deepEqual(schema(floats.nanToNull()), ["a: Nullable(Float64)", "n: UInt8", "b: Nullable(Float32)", "s: String"]);
  assert.deepEqual((floats.nanToNull().toIR().root as unknown as { exprs: unknown[] }).exprs, [
    ["a", { kind: "unary", op: "NAN_TO_NULL", arg: { kind: "col", name: "a" } }],
    ["b", { kind: "unary", op: "NAN_TO_NULL", arg: { kind: "col", name: "b" } }],
  ]);
  // Declared values of a dimension become the suggestions of its string column, and of no other kind of column.
  const declared = floats.withRoles({ dimensions: [["s", { values: ["new", "filled"] }], ["n", { values: ["1"] }]] });
  assert.deepEqual(schema(declared), schema(floats));
  assert.equal(typeof (declared.c.s as unknown as { is: Record<string, { and?: unknown }> }).is["filled"]!.and, "function");
  assert.deepEqual(Object.keys((declared.c.s as unknown as { values: object }).values), ["new", "filled"]);
  assert.equal((declared.c.n as unknown as { is?: unknown }).is, undefined);
  assert.equal((floats.c.s as unknown as { is?: unknown }).is, undefined);
  assert.equal(code(() => declared.filter((r) => r.s.eq("anything else"))), "no error", "suggestions complete and never restrict (spec §4.2)");
  assert.deepEqual(schema(floats.expect(law.notNull("a")).union(floats).latestBy({ key: "s", orderBy: "n" })), schema(floats));
});

test("expressions and reductions: the type and the grain each builder gives", () => {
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

test("one spelling: a default written out, sugar and another way to write a length are the same plan (spec §3.1 rules 4 and 7)", () => {
  const same: Record<string, (() => AnyFrame)[]> = {
    "a step": [() => probe.resample("5m", { on: "ts" }).agg(() => ({ n: count() })), () => probe.resample([5, "minute"], { on: "ts", label: "left", fill: "none" }).agg(() => ({ n: count() })), () => probe.resample("300s", { on: "ts", by: [] }).agg(() => ({ n: count() }))],
    "a fill": [() => probe.resample("5m", { on: "ts", fill: "locf" }).agg(() => ({ n: count() })), () => probe.resample("5m", { on: "ts", fill: { policy: "locf" } }).agg(() => ({ n: count() }))],
    "a join": [() => probe.join(other, { on: "n" }), () => probe.join(other, { on: ["n"], how: "inner", suffix: "_right", nullsEqual: false, expect: "m:m", validate: false, where: () => [] })],
    "an as-of join": [
      () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "seq" }),
      () => probe.asofJoin(other, { on: [], time: ["ts", "ts"], how: "left", direction: "backward", allowExact: true, tieBreak: ["seq"], suffix: "_right" }),
    ],
    "laws, in whatever order they were stated": [
      () => probe.expect(law.unique("n")).expect(law.notNull("s"), { check: true }).expect(law.causal()),
      () => probe.expect(law.causal({ granularity: "time" })).expect(law.unique("n")).expect(law.notNull("s"), { check: true }).expect(law.unique("n")),
    ],
    "roles, in whatever order their fields were written": [() => probe.withRoles({ eventTime: "ts", entityKeys: ["s"] }), () => probe.withRoles({ entityKeys: ["s"], eventTime: "ts" })],
    "a sample statistic": [() => probe.agg((r) => ({ v: r.x.std(), c: r.x.cov(r.n) })), () => probe.agg((r) => ({ v: r.x.std({ ddof: 1 }), c: r.x.cov(r.n, { ddof: 1 }) }))],
    "a sum that may be NULL": [() => probe.agg((r) => ({ v: r.n.sumOrNull() })), () => probe.agg((r) => ({ v: r.n.sum({ minCount: 1 }) }))],
    "a median": [() => probe.agg((r) => ({ v: r.x.median({ approx: true }) })), () => probe.agg((r) => ({ v: r.x.quantile(0.5, { approx: true }) }))],
    "a halflife": [() => probe.agg((r) => ({ v: r.x.ewm({ halflife: "90m" }) })), () => probe.agg((r) => ({ v: r.x.ewm({ halflife: [1.5, "hour"] }) }))],
    "a shift": [() => probe.assign((r) => ({ v: r.n.shift() })), () => probe.assign((r) => ({ v: r.n.shift(1, {}) })), () => probe.assign((r) => ({ v: r.n.shift(1, { by: [], orderBy: [] }) }))],
    "a difference": [() => probe.assign((r) => ({ v: r.n.diff(2, { by: "s", orderBy: "ts" }) })), () => probe.assign((r) => ({ v: r.n.sub(r.n.shift(2, { by: ["s"], orderBy: [{ by: r.ts, dir: "asc", nulls: "last" }] })) }))],
    "a scope": [() => probe.assign((r) => ({ v: r.n.sum().over({ by: "s" }), w: r.n.sum().cum() })), () => probe.assign((r) => ({ v: r.n.sum().over({ by: [r.s], support: "joint" }), w: r.n.sum().cum({ by: [], support: "joint" }) }))],
    "a fill of NULL": [() => probe.select((r) => ({ v: r.q.fillNull(0) })), () => probe.select((r) => ({ v: when([[r.q.isNull(), lit(0, t.Float64)]], r.q) }))],
    "NaN to NULL in every float": [() => probe.nanToNull(), () => probe.assign((r) => ({ x: r.x.nanToNull(), q: r.q.nanToNull() }))],
    "a relative time": [() => probe.filter((r) => r.ts.ge(ago("90m"))), () => probe.filter((r) => r.ts.ge(ago([1.5, "hour"])))],
    "the latest": [() => probe.latestBy({ key: "s", orderBy: "ts" }), () => probe.latestBy({ key: ["s"], orderBy: [{ by: probe.c.ts, dir: "asc", nulls: "last" }] })],
  };
  const texts = new Set<string>();
  for (const [what, ways] of Object.entries(same)) {
    const [first, ...rest] = ways.map((make) => bytes(make()));
    for (const text of rest) assert.equal(text, first, what);
    assert.equal(new Set(ways.map((make) => planHash(make().toIR()))).size, 1, what);
    texts.add(first!);
  }
  assert.equal(texts.size, Object.keys(same).length, "and each case is a different plan from the others");
  // What is a different plan stays one: order is in the plan (rule 2).
  assert.notEqual(bytes(probe.join(other, { on: ["n", "ts"] })), bytes(probe.join(other, { on: ["ts", "n"] })));
  assert.notEqual(bytes(probe.expect(law.unique("n", "s"))), bytes(probe.expect(law.unique("s", "n"))));
  assert.notEqual(bytes(probe.expect(law.unique("n"))), bytes(probe.expect(law.unique("n"), { assume: true })));
});

test("the plan hash of a join or a union is a hash of both its inputs, and is remembered node by node", () => {
  const left = probe.filter((r) => r.b);
  const one = left.join(other, { on: "n" });
  const two = left.join(other.filter((r) => r.seq.gt(1)), { on: "n" });
  assert.notEqual(planHash(one.toIR()), planHash(two.toIR()));
  assert.equal(planHash(one.toIR()), planHash(probe.filter((r) => r.b).join(other, { on: "n" }).toIR()));
  assert.notEqual(planHash(probe.union(left).toIR()), planHash(left.union(probe).toIR()));
  assert.equal(planHash(probe.union(left).limit(1).toIR()), planHash(loadPlan(bytes(probe.union(left).limit(1)), { mode: "safe" })));
  // A long chain on each side of a join costs no stack.
  let deep = probe.select("n", "x");
  for (let i = 0; i < 20_000; i++) deep = deep.filter((r) => r.n.gt(i));
  assert.equal(planHash(deep.join(deep, { on: "n", how: "semi" }).toIR()).length, 32);
  // And compiling one: pass 1 and the printer read the left side as the chain it is on, and the right side as a chain of its own.
  assert.match((deep.join(deep, { on: "n", how: "semi" }) as unknown as { sql(): { sql: string } }).sql().sql, /^SELECT .* ALL INNER JOIN \(SELECT DISTINCT /);
});

// ---- what a builder refuses ------------------------------------------------------------

test("what a builder is handed is checked where it is built: each mistake has its code", () => {
  const r = probe.c;
  const narrow = tableRef("x", "narrow", { s: t.UInt8, d: t.Date, plain: t.DateTime64(3) });
  const refusals: Record<string, [code: string, attempt: () => unknown]> = {
    "join: not a frame": ["E-TYPE", () => probe.join({} as never, { on: "n" as never })],
    "join: no key": ["E-TYPE", () => probe.join(other, { on: [] })],
    "join: no options": ["E-TYPE", () => (probe as unknown as { join(right: unknown): unknown }).join(other)],
    "join: a key the left lacks": ["E-NAME", () => probe.join(other, { on: "seq" as never })],
    "join: a key the right lacks": ["E-NAME", () => probe.join(other, { on: "s" as never })],
    "join: the same key twice": ["E-DUPCOL", () => probe.join(other, { on: ["n", "n"] })],
    "join: keys of two kinds": ["E-TYPE", () => probe.join(narrow, { on: "s" as never })],
    "join: an unknown kind of join": ["E-TYPE", () => probe.join(other, { on: "n", how: "outer" as never })],
    "join: a name that still occurs twice (S9)": ["E-DUPCOL", () => probe.join(other, { on: "n", suffix: "" })],
    "join: a suffix that is not text": ["E-TYPE", () => probe.join(other, { on: "n", suffix: 2 as never })],
    "join: a condition that is not a boolean": ["E-TYPE", () => probe.join(other, { on: "n", where: (l) => l.x as never })],
    "join: a condition that is a reduction": ["E-COMBO", () => probe.join(other, { on: "n", where: (l) => l.b.sum() as never })],
    "join: where that is not a function": ["E-TYPE", () => probe.join(other, { on: "n", where: r.b as never })],
    "join: an unknown cardinality": ["E-TYPE", () => probe.join(other, { on: "n", expect: "1:n" as never })],
    "join: a flag that is not one": ["E-TYPE", () => probe.join(other, { on: "n", validate: "yes" as never })],
    "join: one parameter bound two ways": ["E-PARAM", () => probe.filter((row) => row.n.gt(param("p"))).bind({ p: 1 }).join(other.filter((row) => row.n.gt(param("p"))).bind({ p: 2 }), { on: "n" })],
    "asofJoin: no tie-break": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"] } as never)],
    "asofJoin: a tie-break the right lacks": ["E-NAME", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "s" as never })],
    "asofJoin: no time": ["E-TYPE", () => probe.asofJoin(other, { tieBreak: "unique" } as never)],
    "asofJoin: a time that is no time": ["E-TYPE", () => probe.asofJoin(other, { time: ["s" as never, "ts"], tieBreak: "unique" })],
    "asofJoin: a time the right lacks": ["E-NAME", () => probe.asofJoin(other, { time: ["ts", "d" as never], tieBreak: "unique" })],
    "asofJoin: a Date beside a DateTime (S27)": ["E-TYPE", () => probe.asofJoin(other, { time: ["d", "ts"], tieBreak: ["seq"] })],
    "asofJoin: a tolerance in months": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", tolerance: "1mo" as never })],
    "asofJoin: a semi join": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", how: "semi" as never })],
    "asofJoin: a status with a reserved name": ["E-NAME", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (row) => row.x.gt(0), as: "_chdf_seen" } })],
    "asofJoin: a status named as a column is": ["E-DUPCOL", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (row) => row.x.gt(0), as: "seq" } })],
    "asofJoin: a validation that is not a predicate": ["E-TYPE", () => probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique", validateMatch: { valid: (row) => row.x as never, as: "status" } })],
    "union: other columns": ["E-TYPE", () => probe.union(other as never)],
    "union: the same names, another type": ["E-TYPE", () => probe.select("n").union(probe.select((row) => ({ n: row.x })) as never)],
    "union: the same type, nullable": ["E-TYPE", () => probe.select("x").union(probe.select((row) => ({ x: row.q })) as never)],
    "union: not a frame": ["E-TYPE", () => probe.union({} as never)],
    "latestBy: no key": ["E-TYPE", () => probe.latestBy({ key: [], orderBy: "ts" })],
    "latestBy: a key it lacks": ["E-NAME", () => probe.latestBy({ key: "z" as never, orderBy: "ts" })],
    "latestBy: no order": ["E-TYPE", () => probe.latestBy({ key: "s", orderBy: [] })],
    "latestBy: an order by a column it lacks": ["E-NAME", () => probe.latestBy({ key: "s", orderBy: "z" })],
    "latestBy: an order by a reduction": ["E-COMBO", () => probe.latestBy({ key: "s", orderBy: r.n.sum() as never })],
    "resample: not a duration": ["E-TYPE", () => probe.resample("5 minutes" as never, { on: "ts" })],
    "resample: no length": ["E-TYPE", () => probe.resample("0s", { on: "ts" })],
    "resample: a column it lacks": ["E-NAME", () => probe.resample("5m", { on: "z" as never })],
    "resample: a column that is no time": ["E-TYPE", () => probe.resample("5m", { on: "s" as never })],
    "resample: a non-numeric measure under fill zero": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: "zero" }).agg((row) => ({ s: row.s.max() }))],
    "resample: a non-numeric measure under fill linear": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: "linear" }).agg((row) => ({ s: row.s.max() }))],
    "resample: a zone that is not one": ["E-TYPE", () => probe.resample("5m", { on: "ts", tz: "UTC'); --" })],
    "resample: the bucket as a key too": ["E-DUPCOL", () => probe.resample("5m", { on: "ts", by: ["ts"] }).agg(() => ({ n: count() }))],
    "resample: a measure named as the bucket is": ["E-DUPCOL", () => probe.resample("5m", { on: "ts" }).agg(() => ({ ts: count() }))],
    "resample: an unknown fill": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: "back" as never })],
    "resample: a cap with nothing to fill": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: { policy: "none", stalenessCap: "1h" } as never })],
    "resample: a cap in months": ["E-TYPE", () => probe.resample("5m", { on: "ts", fill: { policy: "locf", stalenessCap: "1mo" as never } })],
    "resample: a label that is neither": ["E-TYPE", () => probe.resample("5m", { on: "ts", label: "centre" as never })],
    "resample: a measure that is not a reduction": ["E-COMBO", () => probe.resample("5m", { on: "ts" }).agg((row) => ({ n: row.n as never }))],
    "expect: not a law": ["E-TYPE", () => probe.expect({} as never)],
    "expect: a law of another kind": ["E-TYPE", () => probe.expect({ law: { kind: "sorted", keys: ["n"] } } as never)],
    "expect: a column it lacks": ["E-NAME", () => probe.expect(law.unique("z" as never))],
    "expect: a law about no column": ["E-TYPE", () => probe.expect({ law: { kind: "notNull", columns: [] } } as never)],
    "expect: checked and assumed at once": ["E-TYPE", () => probe.expect(law.notNull("n"), { check: true, assume: true } as never)],
    "law: no column": ["E-TYPE", () => (law.unique as unknown as () => unknown)()],
    "law: an unknown granularity": ["E-TYPE", () => law.causal({ granularity: "row" as never })],
    "withRoles: nothing": ["E-TYPE", () => probe.withRoles({})],
    "withRoles: not roles": ["E-TYPE", () => probe.withRoles("ts" as never)],
    "withRoles: a role the contracts lack": ["E-TYPE", () => probe.withRoles({ primaryKey: ["n"] } as never)],
    "withRoles: a column it lacks": ["E-NAME", () => probe.withRoles({ eventTime: "z" })],
    "withRoles: a dimension it lacks": ["E-NAME", () => probe.withRoles({ dimensions: [["z" as never, {}]] })],
    "withRoles: a ratio of a column it lacks": ["E-NAME", () => probe.withRoles({ measures: [["x", { kind: "ratio", numerator: "x", denominator: "z" }]] })],
    "withRoles: a measure of an unknown kind": ["E-TYPE", () => probe.withRoles({ measures: [["x", { kind: "ordinal" } as never]] })],
    "withRoles: a lag that is not a canonical length": ["E-TYPE", () => probe.withRoles({ assumedLag: "1h" as never })],
    "nanToNull: on a float only": ["E-TYPE", () => (r.n as unknown as { nanToNull(): unknown }).nanToNull()],
    "isNaN: on a float only": ["E-TYPE", () => (r.s as unknown as { isNaN(): unknown }).isNaN()],
    "fillNull: a value of another type": ["E-TYPE", () => r.q.fillNull(r.n as never)],
    "fillNull: a value the type cannot hold": ["E-TYPE", () => r.n.fillNull(-1)],
    "fillNull: NULL": ["E-TYPE", () => r.q.fillNull(null as never)],
    "cast: not a type": ["E-TYPE", () => r.n.cast("Float64" as never)],
    "as: not a type": ["E-TYPE", () => r.n.as({} as never)],
    "floordiv: by text": ["E-TYPE", () => r.n.floordiv(r.s as never)],
    "at: not a map": ["E-TYPE", () => (r.a as unknown as { at(key: string): unknown }).at("k")],
    "at: a key of another type": ["E-TYPE", () => r.m.at(1 as never)],
    "shift: half a row": ["E-TYPE", () => r.n.shift(0.5)],
    "shift: of a reduction": ["E-COMBO", () => (r.n.sum() as unknown as { shift(): unknown }).shift()],
    "shift: ordered by a reduction": ["E-COMBO", () => r.n.shift(1, { orderBy: r.n.sum() as never })],
    "a sort key with a collation, whose names have no grammar yet": ["E-CAPABILITY", () => r.n.first({ orderBy: [{ by: "s", collate: "en" }] })],
    "sortBy: with a collation": ["E-CAPABILITY", () => probe.sortBy({ by: "s", collate: "en" })],
    "an unknown sort direction": ["E-TYPE", () => r.n.first({ orderBy: [{ by: "s", dir: "down" as never }] })],
    "sum: a negative minCount": ["E-TYPE", () => r.n.sum({ minCount: -1 })],
    "std: of text": ["E-TYPE", () => (r.s as unknown as { std(): unknown }).std()],
    "std: ddof 2": ["E-TYPE", () => r.x.std({ ddof: 2 as never })],
    "cov: with text": ["E-TYPE", () => r.x.cov(r.s as never)],
    "cov: with nothing": ["E-TYPE", () => (r.x as unknown as { cov(): unknown }).cov()],
    "cov: with a reduction": ["E-COMBO", () => r.x.cov(r.n.sum() as never)],
    "cov: of a reduction": ["E-COMBO", () => (r.x.sum() as unknown as { cov(other: unknown): unknown }).cov(r.n)],
    // Issue #32 (decisions/0045): a decimal's wavg stays a decimal, beside a decimal or an integer weight.
    "wavg: of a decimal by a float, one side to cast (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(18, 4), w: t.UInt8 }).c.p.wavg(r.x)],
    "wavg: of a decimal under distinct, which has no lowering": ["E-CAPABILITY", () => tableRef("x", "dec", { p: t.Decimal(18, 4), w: t.UInt8 }).agg((d) => ({ v: d.p.wavg(d.w).distinct() }))],
    "wavg: of a decimal by one whose places, with its own, are past 38 digits (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(38, 20), w: t.Decimal(38, 20) }).agg((d) => ({ v: d.p.wavg(d.w) }))],
    "mul: two decimals whose places together are past 38 digits (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(38, 20) }).select((d) => ({ v: d.p.mul(d.p) }))],
    "mul: past 76 digits, where widen() has nothing more to give (S13)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(76, 40) }).select((d) => ({ v: d.p.mul(d.p) }))],
    "add: a fraction as a JavaScript number beside a decimal (S23)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(18, 4) }).select((d) => ({ v: d.p.add(1.5) }))],
    "ewm: no halflife": ["E-TYPE", () => r.x.ewm({} as never)],
    "ewm: a halflife in months": ["E-TYPE", () => r.x.ewm({ halflife: "1mo" as never })],
    "ewm: a halflife of no rows": ["E-TYPE", () => r.x.ewm({ halflife: { rows: 0 } })],
    "distinct: on a row expression": ["E-COMBO", () => (r.n as unknown as { distinct(): unknown }).distinct()],
    "distinct: on a composite": ["E-COMBO", () => (r.n.sum().add(r.n.sum()) as unknown as { distinct(): unknown }).distinct()],
    "over: with nothing to scope": ["E-COMBO", () => (r.n as unknown as { over(): unknown }).over()],
    "over: scoped twice": ["E-COMBO", () => (r.n.sum().over() as unknown as { over(): unknown }).over()],
    "over: an unknown sample": ["E-TYPE", () => r.n.sum().over({ support: "any" as never })],
    "a scoped reduction beside an unscoped one (spec §5.3)": ["E-COMBO", () => r.n.sum().over().add(r.n.sum() as never)],
    "a scoped reduction as a measure": ["E-COMBO", () => probe.agg((row) => ({ v: row.n.sum().over() as never }))],
    "when: no branch": ["E-TYPE", () => when([])],
    "when: not a list": ["E-TYPE", () => when(r.b as never)],
    "when: branches of two types": ["E-TYPE", () => when([[r.b, r.n], [r.b, r.x as never]])],
    "when: otherwise of another type": ["E-TYPE", () => when([[r.b, r.n]], r.s as never)],
    "when: a condition that is not a boolean": ["E-TYPE", () => when([[r.n as never, r.n]])],
    "when: a reduction": ["E-COMBO", () => when([[r.b, r.n.sum() as never]])],
    "ago: a month": ["E-TYPE", () => ago("1mo" as never)],
    "ago: nothing": ["E-TYPE", () => (ago as unknown as () => unknown)()],
    "ago: beside a Date, which is not an instant (S27)": ["E-TYPE", () => r.d.inRange(ago("7d") as never, "2026-10-05")],
    "a Date beside a DateTime (S27)": ["E-TYPE", () => r.d.le(r.ts as never)],
    "NaN in a comparison (S27)": ["E-TYPE", () => r.x.eq(NaN)],
    "NaN as a bound of between (S27)": ["E-TYPE", () => r.q.between(0, NaN)],
    "NaN in a list (S27)": ["E-TYPE", () => r.x.isIn([1, NaN])],
    "NaN written on the left of a comparison (S27)": ["E-TYPE", () => lit(NaN, t.Float64).ne(r.x)],
    "NaN bound in a comparison (S27)": ["E-TYPE", () => probe.filter((row) => row.x.lt(param("p"))).bind({ p: NaN }).sql()],
    "NaN bound in a list (S27)": ["E-TYPE", () => probe.filter((row) => row.x.isIn(param("p"))).bind({ p: [NaN] }).sql()],
    "lt on an Enum": ["E-TYPE", () => (r.e as unknown as { lt(other: unknown): unknown }).lt("up")],
    "min of an Enum (S2)": ["E-TYPE", () => (r.e as unknown as { min(): unknown }).min()],
    "max of a Bool": ["E-TYPE", () => (r.b as unknown as { max(): unknown }).max()],
    "lt on a UUID (S2)": ["E-TYPE", () => (tableRef("x", "ids", { u: t.UUID }).c.u as unknown as { lt(other: unknown): unknown }).lt("61f0c404-5cb3-11e7-907b-a6006ad3dba0")],
    "max of an address (S2)": ["E-TYPE", () => (tableRef("x", "ips", { ip: t.IPv6 }).c.ip as unknown as { max(): unknown }).max()],
    "a decimal beside a float (S27)": ["E-TYPE", () => tableRef("x", "dec", { p: t.Decimal(18, 4), f: t.Float64 }).c.p.eq(probe.c.x as never)],
    "ago: of no length, which only last writes": ["E-TYPE", () => ago("0s")],
    // Issue #114 (decisions/0037).
    "mod: by another integer type (S14)": ["E-TYPE", () => r.n.mod(r.n.widen() as never)],
    "mod: by a float, beside an integer": ["E-TYPE", () => r.n.mod(r.x as never)],
    "floordiv: by another integer type (S14)": ["E-TYPE", () => r.n.floordiv(r.n.add(1) as never)],
    "mod: by a fraction, beside an integer (S23)": ["E-TYPE", () => r.n.mod(1.5)],
    "mod: by text": ["E-TYPE", () => r.x.mod(r.s as never)],
    "pctChange: of text": ["E-TYPE", () => (r.s as unknown as { pctChange(): unknown }).pctChange()],
    "roll: both a window and rows": ["E-TYPE", () => r.n.sum().roll({ window: "1h", on: "ts", rows: 2 } as never)],
    "roll: neither": ["E-TYPE", () => r.n.sum().roll({} as never)],
    "roll: no rows": ["E-TYPE", () => r.n.sum().roll({ rows: 0 })],
    "roll: a window in months": ["E-TYPE", () => r.n.sum().roll({ window: "1mo" as never, on: "ts" })],
    "roll: a negative minPeriods": ["E-TYPE", () => r.n.sum().roll({ rows: 2, minPeriods: -1 })],
    "roll: a closure that is neither": ["E-TYPE", () => r.n.sum().roll({ window: "1h", on: "ts", closed: "left" as never })],
    "roll: of a row expression": ["E-COMBO", () => (r.n as unknown as { roll(options: unknown): unknown }).roll({ rows: 2 })],
    "str.slice: from 0, where positions count from 1": ["E-TYPE", () => r.s.str.slice(0)],
    "str.slice: a negative length": ["E-TYPE", () => r.s.str.slice(1, -1)],
    "str.slice: half a character": ["E-TYPE", () => r.s.str.slice(1.5)],
    "bytes.slice: from 0": ["E-TYPE", () => r.s.bytes.slice(0, 1)],
    "str.contains: a number": ["E-TYPE", () => r.s.str.contains(1 as never)],
    "str: of a number": ["E-TYPE", () => (r.n as unknown as { str: { len(): unknown } }).str.len()],
    "str: of a reduction": ["E-COMBO", () => (r.s.max() as unknown as { str: { len(): unknown } }).str.len()],
    "dt.year: a time with no zone, and none given (S15)": ["E-TYPE", () => narrow.c.plain.dt.year()],
    "dt.hour: a zone that is not one": ["E-TYPE", () => r.ts.dt.hour({ tz: "UTC'); --" })],
    // The static types refuse these on a Date (decisions/0037); an untyped caller is refused where it calls.
    "dt.year: a zone given for a Date": ["E-TYPE", () => (r.d.dt as unknown as { year(options: object): unknown }).year({ tz: "UTC" })],
    "dt.hour: of a Date, which has no time of day": ["E-TYPE", () => (r.d.dt as unknown as { hour(): unknown }).hour()],
    "dt.minute: of a Date": ["E-TYPE", () => (r.d.dt as unknown as { minute(): unknown }).minute()],
    "dt.second: of a Date": ["E-TYPE", () => (r.d.dt as unknown as { second(): unknown }).second()],
    "dt.floor: a day on a time with no zone (S15)": ["E-TYPE", () => narrow.c.plain.dt.floor("1d")],
    "dt.floor: not a duration": ["E-TYPE", () => r.ts.dt.floor("hourly" as never)],
    "dt: of text": ["E-TYPE", () => (r.s as unknown as { dt: { year(): unknown } }).dt.year()],
    "plus: a calendar length on a time with no zone (S15)": ["E-TYPE", () => narrow.c.plain.plus("1mo")],
    "plus: an hour on a Date": ["E-TYPE", () => r.d.plus("1h")],
    "minus: a day and a half on a Date": ["E-TYPE", () => r.d.minus("36h")],
    "plus: not a duration": ["E-TYPE", () => r.ts.plus(5 as never)],
    "plus: of a number": ["E-TYPE", () => (r.n as unknown as { plus(length: string): unknown }).plus("1h")],
    "arr.at: half a position": ["E-TYPE", () => r.a.arr.at(0.5)],
    "arr.contains: a value the element cannot hold": ["E-TYPE", () => r.a.arr.contains(256)],
    "arr.map: not a function": ["E-TYPE", () => r.a.arr.map(1 as never)],
    "arr.map: a function that returns a reduction": ["E-COMBO", () => r.a.arr.map((item) => item.sum() as never)],
    "arr.filter: a function that returns a number": ["E-TYPE", () => r.a.arr.filter((item) => item as never)],
    "arr: of a map": ["E-TYPE", () => (r.m as unknown as { arr: { len(): unknown } }).arr.len()],
    "keys: of an array": ["E-TYPE", () => (r.a as unknown as { keys(): unknown }).keys()],
    "last: a month": ["E-TYPE", () => probe.last("1mo" as never, { on: "ts" })],
    "last: a column it lacks": ["E-NAME", () => probe.last("1h", { on: "z" as never })],
    "last: a column that is no time": ["E-TYPE", () => probe.last("1h", { on: "s" as never })],
    "cached: a ttl of a month": ["E-TYPE", () => probe.cached("1mo" as never)],
    "cached: no ttl": ["E-TYPE", () => (probe as unknown as { cached(): unknown }).cached()],
    "cached: a grid of a month": ["E-TYPE", () => probe.cached("1m", { quantize: "1mo" as never })],
  };
  assert.deepEqual(Object.fromEntries(Object.entries(refusals).map(([what, [, attempt]]) => [what, code(attempt)])), Object.fromEntries(Object.entries(refusals).map(([what, [wanted]]) => [what, wanted])));
});

test("issue #114: the members it ruled: the node each writes, the type it gives, and its grain (decisions/0037)", () => {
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
  // A built-in is a node of its own, named by chdf's name: the receiver and every value given in `args`, each value a
  // literal of the type the ruling gives it, and what is not an expression in `options`.
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.s.str.slice(2, 3) }))), { kind: "builtin", name: "str.slice", args: [col("s"), lit("Int64", "2"), lit("Int64", "3")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.s.str.contains("é") }))), { kind: "builtin", name: "str.contains", args: [col("s"), lit("String", "é")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.a.arr.at(-1) }))), { kind: "builtin", name: "arr.at", args: [col("a"), lit("Int64", "-1")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.a.arr.contains(3) }))), { kind: "builtin", name: "arr.contains", args: [col("a"), lit("UInt8", "3")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.ts.dt.floor("1d", { tz: "UTC" }) }))), { kind: "builtin", name: "dt.floor", args: [col("ts")], options: { every: { kind: "fixed", ns: "86400000000000" }, tz: "UTC" } });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.ts.dt.year() }))), { kind: "builtin", name: "dt.year", args: [col("ts")], options: {} });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.d.plus("1q") }))), { kind: "builtin", name: "plus", args: [col("d")], options: { length: { kind: "calendar", months: 3 } } });
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.m.keys() }))), { kind: "builtin", name: "keys", args: [col("m")], options: {} });
  // mod and floordiv: the binary operators of the contracts.
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.n.mod(3) }))), { kind: "bin", op: "MOD_OR_NULL", lhs: col("n"), rhs: lit("UInt32", "3") });
  // pctChange: (x − prev) / prev, with the nodes there are (row 3).
  const prev = { kind: "shift", arg: col("x"), n: 1, by: [], orderBy: [] };
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.x.pctChange() }))), { kind: "bin", op: "DIV", lhs: { kind: "bin", op: "SUB", lhs: col("x"), rhs: prev }, rhs: prev });
  // roll: minPeriods is 0 unless given, and always written (row 2); closed is right unless given.
  const sum = { kind: "agg", kernel: "sum", args: [col("n")], options: {}, where: null, distinct: false };
  assert.deepEqual(exprOf(probe.select((row) => ({ v: row.n.sum().roll({ window: "1h", on: "ts" }) }))), {
    kind: "window",
    body: sum,
    scope: { kind: "roll", by: [], frame: { kind: "time", on: col("ts"), length: { kind: "fixed", ns: "3600000000000" }, closed: "right" }, minPeriods: 0, support: "joint" },
  });
  assert.deepEqual((exprOf(probe.select((row) => ({ v: row.n.sum().roll({ rows: 5 }) }))) as { scope: unknown }).scope, { kind: "roll", by: [], frame: { kind: "rows", orderBy: [], n: 5 }, minPeriods: 0, support: "joint" });
});

test("issue #114, row 1: last(back) is the filter now − back ≤ t < now, with a relative time of no length above, and writes no node of its own (decisions/0037, row 1)", () => {
  const last = JSON.parse(bytes(probe.last("1h", { on: "ts" }))) as { root: { kind: string; predicates: unknown[] } };
  const relative = (ns: string): Json => ({ kind: "relativeTime", back: { kind: "fixed", ns } });
  assert.deepEqual(last.root.predicates, [{ kind: "bin", op: "AND", lhs: { kind: "bin", op: "GTE", lhs: { kind: "col", name: "ts" }, rhs: relative("3600000000000") }, rhs: { kind: "bin", op: "LT", lhs: { kind: "col", name: "ts" }, rhs: relative("0") } }]);
  // The same plan as inRange between two relative times, one of which only last can write: sugar, one spelling.
  assert.equal(bytes(probe.last("60m", { on: "ts" })), bytes(probe.filter((r) => r.ts.inRange(ago("1h"), NOW as never))));
  // The loader reads a relative time of no length, and no other length of none (L11).
  assert.equal(outcome(JSON.parse(bytes(probe.last("1h", { on: "ts" })))), "no error");
  assert.equal(outcome(JSON.parse(bytes(probe.filter((r) => r.ts.ge(ago("1h")))).replace('"3600000000000"', '"0"'))), "no error");
  for (const [what, make, from] of [
    ["a window", more["windows with everything said"]!, '"ns":"5400000000000"'],
    ["a grid", uses["Frame.cached"]!, '"ns":"60000000000"'],
    ["a step", uses["Frame.resample"]!, '"ns":"300000000000"'],
    ["a length to move by", uses["TimeAccessors.plus"]!, '"ns":"5000000"'],
  ] as const) {
    const text = bytes(make());
    assert.ok(text.includes(from), what);
    assert.equal(outcome(JSON.parse(text.replace(from, '"ns":"0"'))), "E-IR", `${what} of no length`);
  }
});

test("issue #114, row 5: a cached frame's plan carries its grid: quantize, or the smaller of the ttl and the outermost fixed step, or the ttl; and a frame without cached has none (decisions/0037, row 5)", () => {
  const grid = (frame: AnyFrame): unknown => (frame.toIR() as { quantize?: unknown }).quantize;
  const fixed = (ns: string): Json => ({ kind: "fixed", ns });
  const buckets = (every: "5m" | "1mo") => probe.resample(every, { on: "ts", tz: "UTC" }).agg(() => ({ rows: count() }));
  assert.equal(grid(probe), undefined);
  assert.equal(grid(buckets("5m")), undefined);
  assert.deepEqual(grid(probe.cached("1m")), fixed("60000000000"), "no resample: the ttl");
  assert.deepEqual(grid(probe.cached("10m").resample("5m", { on: "ts" }).agg(() => ({ rows: count() }))), fixed("300000000000"), "the step is smaller");
  assert.deepEqual(grid(buckets("5m").cached("1m")), fixed("60000000000"), "the ttl is smaller, and cached may come after the resample");
  assert.deepEqual(grid(buckets("1mo").cached("1h")), fixed("3600000000000"), "a calendar step has no fixed length: the ttl");
  assert.deepEqual(grid(buckets("5m").cached("1h", { quantize: "1s" })), fixed("1000000000"), "quantize wins");
  // The outermost resample, the one nearest the root.
  const twice = probe.resample("1m", { on: "ts" }).agg((r) => ({ n: r.n.sum() })).resample("1h", { on: "ts" }).agg((r) => ({ n: r.n.sum() }));
  assert.deepEqual(grid(twice.cached("1d")), fixed("3600000000000"));
  // Beside the plan, as bindings: it travels through the verbs after it, a later call replaces it, and a join brings the other side's.
  assert.deepEqual(grid(probe.cached("1m").filter((r) => r.b).limit(5)), fixed("60000000000"));
  assert.deepEqual(grid(probe.cached("1m").cached("2m")), fixed("120000000000"));
  assert.deepEqual(grid(probe.join(other.cached("1m"), { on: "n" })), fixed("60000000000"));
  assert.deepEqual(grid(probe.cached("2m").join(other.cached("1m"), { on: "n" })), fixed("120000000000"));
  assert.equal(probe.cached("1m").c, probe.c, "it keeps the namespace (spec §5.1)");
  // The plan as data says it, so it loads as itself, and a frame made of it keeps it.
  const plan = probe.cached("1m").toIR();
  assert.equal(canonicalize(loadPlan(canonicalize(plan), { mode: "safe" })), canonicalize(plan));
  assert.notEqual(planHash(plan), planHash(probe.toIR()), "the grid is under the hash");
  const kept = (model as unknown as { frame(plan: unknown): AnyFrame }).frame({ ...model.db.probe.listed.cached("90s").toIR() });
  assert.deepEqual(grid(kept), fixed("90000000000"));
  assert.equal((model.db.probe.listed.cached("90s") as unknown as { sql(): { planHash: string } }).sql().planHash, planHash(model.db.probe.listed.cached("90s").toIR()), "sql() reports the hash of the finished plan");
});

test("L11 [fixture]: a lambda's variables are named by their level, the same chain gives the same plan, and a variable used outside its lambda is refused (decisions/0037, row 6b)", () => {
  const r = probe.c;
  const lambdas: string[] = [];
  const visit = (frame: AnyFrame): string[] => {
    lambdas.length = 0;
    everyNode(JSON.parse(bytes(frame)), (node) => void (node["kind"] === "lambda" && lambdas.push(`${(node["params"] as string[]).join()}`)));
    return [...lambdas];
  };
  // Nested: the inner goes on counting. Side by side: each starts from the same number.
  const nested = probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => y.add(x))) }));
  assert.deepEqual(visit(nested), ["v0", "v1"]);
  const sideBySide = probe.select((row) => ({ v: row.a.arr.map((x) => x.add(1)), w: row.a.arr.filter((x) => x.gt(1)) }));
  assert.deepEqual(visit(sideBySide), ["v0", "v0"]);
  assert.equal(bytes(nested), bytes(probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => y.add(x))) }))));
  // A map of a map inside a map: the third level.
  assert.deepEqual(visit(probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => row.a.arr.filter((z) => z.gt(x).and(z.gt(y))).arr.len())) }))), ["v0", "v1", "v2"]);
  // Leaked by a closure into another lambda, or out of its own, a variable is refused where that lambda closes.
  let leaked: unknown;
  r.a.arr.map((x) => ((leaked = x), x));
  assert.equal(code(() => r.a.arr.map(() => leaked as never)), "E-TYPE");
  assert.equal(code(() => r.a.arr.map((x) => r.a.arr.map(() => leaked as never).arr.len().add(x.widen()))), "E-TYPE");
  // The names follow where a lambda stands in the plan, not when it was built: a lambda built outside a function and used
  // inside one, and one built inside a function and used outside every one, each load as themselves (decision 0025).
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
  assert.deepEqual(loads(lifted), ["v0", "v1", "v0"], "the lifted lambda is v1 inside the other, and v0 alone");
  let inside: unknown;
  r.a.arr.map((x) => ((inside = r.a.arr.map((y) => y.add(1))), x));
  assert.deepEqual(loads(probe.select(() => ({ w: inside as typeof r.a }))), ["v0"]);
  // What a verb wrote, read back out of its plan and closed again, is the same node: a renamed lambda binds the
  // variable nodes its body holds, so naming it again finds each of them bound and changes nothing.
  for (const frame of [lifted, probe.select(() => ({ w: inside as typeof r.a }))]) {
    for (const [, written] of (frame.toIR().root as unknown as { exprs: [string, never][] }).exprs) assert.equal(closed(written, "again"), written);
  }
  // Three deep, with the innermost lifted out of the two around it, and the same chain built twice.
  const deep = () =>
    probe.select((row) => {
      const inner = row.a.arr.filter((z) => z.gt(1));
      return { v: row.a.arr.map((x) => row.a.arr.map((y) => inner.arr.map((z) => z.add(x).add(y)).arr.len()).arr.len()) };
    });
  // The filter lifted out stands inside the two maps, so it binds v2; the map over it stands beside it, not inside it, and binds v2 too.
  assert.deepEqual(loads(deep()).sort(), ["v0", "v1", "v2", "v2"]);
  // Lifted out of three: a map built alone, then used in the function of a map inside the function of another.
  const third = probe.c.a.arr.map((z) => z.mul(3));
  assert.deepEqual(loads(probe.select((row) => ({ v: row.a.arr.map((x) => row.a.arr.map((y) => third.arr.len().add(x).add(y)).arr.len()) }))).sort(), ["v0", "v1", "v2"]);
  assert.equal(bytes(deep()), bytes(deep()), "the same chain gives the same plan (rule 5)");
  // A variable used outside the function that binds it is E-TYPE where the expression is handed to a verb or to another
  // lambda's function, and is never a plan that fails to load nor a capture by a variable of the same name.
  let escaped: unknown;
  r.a.arr.map((x) => ((escaped = x), x));
  assert.equal(code(() => probe.select(() => ({ w: escaped as typeof r.n }))), "E-TYPE", "into a verb");
  assert.equal(code(() => probe.filter(() => (escaped as typeof r.n).gt(1))), "E-TYPE", "into a filter");
  assert.equal(code(() => probe.select((row) => ({ v: row.a.arr.map(() => escaped as typeof r.n) }))), "E-TYPE", "into a sibling lambda at the same level, whose own variable has its name");
  assert.equal(code(() => probe.select((row) => ({ v: row.a.arr.map((x) => (other.filter((o) => o.n.gt(x.widen().widen())), x)) }))), "E-TYPE", "into an unrelated frame's verb called from inside the function");
  assert.equal(code(() => probe.sortBy(escaped as typeof r.n)), "E-TYPE", "into a sort key");
  assert.equal(code(() => probe.agg(() => ({ m: (escaped as typeof r.n).max() }))), "E-TYPE", "into a measure");
  // The loader holds a lambda to exactly those names, and a variable to one in scope (L11).
  const text = bytes(nested);
  assert.equal(outcome(JSON.parse(text)), "no error");
  for (const [what, change] of [
    ["the outer lambda named from 1", (t: string) => t.replace('"params":["v0"]', '"params":["v1"]')],
    ["the inner lambda named as the outer", (t: string) => t.replace('"params":["v1"]', '"params":["v0"]').replace('"name":"v1"', '"name":"v0"')],
    ["a variable named otherwise", (t: string) => t.replace(/"name":"v1"/g, '"name":"item"').replace('"params":["v1"]', '"params":["item"]')],
    ["a variable with a leading zero", (t: string) => t.replace('{"kind":"var","name":"v0"}', '{"kind":"var","name":"v00"}')],
    ["a variable of a lambda not in scope", (t: string) => t.replace('{"kind":"var","name":"v1"}', '{"kind":"var","name":"v2"}')],
    ["a lambda of two variables where one is bound", (t: string) => t.replace('"params":["v0"]', '"params":["v0","v1"]')],
    ["a lambda of none", (t: string) => t.replace('"params":["v0"]', '"params":[]')],
  ] as const) {
    const forged = change(text);
    assert.notEqual(forged, text, what);
    assert.equal(outcome(JSON.parse(forged)), "E-IR", what);
  }
  // A lambda stands only as the function of arr.map and arr.filter, and a variable only inside one.
  const plain = JSON.parse(bytes(probe.select((row) => ({ v: row.n })))) as { root: { exprs: [string, Json][] } };
  const lambda = { kind: "lambda", params: ["v0"], body: { kind: "var", name: "v0" } };
  for (const [what, expr] of [
    ["a lambda where a column belongs", lambda],
    ["a variable where a column belongs", { kind: "var", name: "v0" }],
    ["a lambda as the index of arr.at", { kind: "builtin", name: "arr.at", args: [{ kind: "col", name: "a" }, lambda], options: {} }],
    ["arr.map with no lambda", { kind: "builtin", name: "arr.map", args: [{ kind: "col", name: "a" }, { kind: "col", name: "a" }], options: {} }],
    ["arr.map with its lambda first", { kind: "builtin", name: "arr.map", args: [lambda, { kind: "col", name: "a" }], options: {} }],
    ["a lambda in the receiver of arr.map", { kind: "builtin", name: "arr.map", args: [{ kind: "builtin", name: "arr.map", args: [lambda, lambda], options: {} }, lambda], options: {} }],
    ["a built-in this version does not know", { kind: "builtin", name: "str.reverse", args: [{ kind: "col", name: "s" }], options: {} }],
    ["a built-in named as the server names it", { kind: "builtin", name: "lowerUTF8", args: [{ kind: "col", name: "s" }], options: {} }],
    ["str.slice with no start", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }], options: {} }],
    ["str.len with an argument", { kind: "builtin", name: "str.len", args: [{ kind: "col", name: "s" }, { kind: "col", name: "s" }], options: {} }],
    ["dt.floor with no step", { kind: "builtin", name: "dt.floor", args: [{ kind: "col", name: "ts" }], options: {} }],
    ["dt.minute with a zone", { kind: "builtin", name: "dt.minute", args: [{ kind: "col", name: "ts" }], options: { tz: "UTC" } }],
    ["plus with no length", { kind: "builtin", name: "plus", args: [{ kind: "col", name: "ts" }], options: {} }],
    ["plus of no length", { kind: "builtin", name: "plus", args: [{ kind: "col", name: "ts" }], options: { length: { kind: "fixed", ns: "0" } } }],
    ["a zone that ends the type", { kind: "builtin", name: "dt.hour", args: [{ kind: "col", name: "ts" }], options: { tz: "UTC') --" } }],
    ["a built-in with no receiver", { kind: "builtin", name: "keys", args: [], options: {} }],
    // An argument is what the builder writes there: a literal, of the type the builder's table fixes (finding 3 of the review).
    ["str.slice from a column", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "col", name: "n" }], options: {} }],
    ["str.slice from an Int8", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "Int8", value: "1" }], options: {} }],
    ["str.slice from text", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "String", value: "1" }], options: {} }],
    ["str.slice of a length that is a column", { kind: "builtin", name: "str.slice", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "Int64", value: "1" }, { kind: "col", name: "n" }], options: {} }],
    ["str.contains a column", { kind: "builtin", name: "str.contains", args: [{ kind: "col", name: "s" }, { kind: "col", name: "s" }], options: {} }],
    ["str.contains a number", { kind: "builtin", name: "str.contains", args: [{ kind: "col", name: "s" }, { kind: "lit", type: "Int64", value: "1" }], options: {} }],
    ["str.like a parameter", { kind: "builtin", name: "str.like", args: [{ kind: "col", name: "s" }, { kind: "param", name: "p", type: "String" }], options: {} }],
    ["arr.at a column", { kind: "builtin", name: "arr.at", args: [{ kind: "col", name: "a" }, { kind: "col", name: "n" }], options: {} }],
    ["arr.at a UInt8", { kind: "builtin", name: "arr.at", args: [{ kind: "col", name: "a" }, { kind: "lit", type: "UInt8", value: "1" }], options: {} }],
    ["arr.contains a column", { kind: "builtin", name: "arr.contains", args: [{ kind: "col", name: "a" }, { kind: "col", name: "n" }], options: {} }],
    ["arr.map with a lambda of two variables", { kind: "builtin", name: "arr.map", args: [{ kind: "col", name: "a" }, { kind: "lambda", params: ["v0", "v1"], body: { kind: "var", name: "v0" } }], options: {} }],
  ] as const) {
    plain.root.exprs[0]![1] = expr as Json;
    assert.equal(outcome(plain), "E-IR", what);
  }
});

test("issue #51: a key written __proto__ in an object literal is refused by name where it can be seen, and never drops a column silently", () => {
  // As a plain key it sets the prototype of the record and adds no key. The value is an object here, so that is visible.
  assert.equal(code(() => tableRef("x", "y", { __proto__: t.String, n: t.UInt8 } as never)), "E-NAME");
  assert.equal(code(() => probe.assign((r) => ({ __proto__: r.n }) as never)), "E-NAME");
  assert.equal(code(() => probe.select((r) => ({ __proto__: r.n, m: r.n }) as never)), "E-NAME");
  assert.equal(code(() => probe.agg((r) => ({ __proto__: r.n.sum() }) as never)), "E-NAME");
  assert.equal(code(() => probe.filter((r) => r.n.isIn(param("p"))).bind({ __proto__: [1, 2] } as never)), "E-NAME");
  assert.match(String((() => { try { probe.assign((r) => ({ __proto__: r.n }) as never); } catch (error) { return error; } return ""; })()), /E-NAME: assign takes a plain record.*__proto__.*Write the key as \["__proto__"\]\./);
  // Written as a computed key it is a column like any other, and a record with no prototype is a record.
  assert.deepEqual(cols(tableRef("x", "y", { ["__proto__"]: t.String, n: t.UInt8 })).map((col) => col.name), ["__proto__", "n"]);
  const added = probe.select("n").assign((r) => ({ ["__proto__"]: r.n.add(1) }));
  assert.deepEqual(schema(added), ["n: UInt32", "__proto__: UInt64"]);
  assert.equal(typeof (added.c as unknown as Record<string, { eq: unknown }>)["__proto__"]!.eq, "function");
  assert.deepEqual(schema(probe.select(() => Object.assign(Object.create(null) as object, { only: probe.c.n }) as { only: typeof probe.c.n })), ["only: UInt32"]);
  // Where the value is not an object the language leaves no trace: `{ __proto__: "x" }` is `{}` exactly. That cannot be
  // refused from inside a function that takes a record, and the contracts name no other form for `rename` or `bind`.
  assert.equal(probe.rename({ __proto__: "gone" } as never), probe, "rename({ __proto__: text }) is rename({}): the one case that cannot be seen");
  assert.deepEqual(schema(tableRef("x", "y", { ["__proto__"]: t.String }).rename({ ["__proto__"]: "x" } as never)), ["x: String"]);
  assert.deepEqual(schema(probe.select("n").rename({ n: "__proto__" })), ["__proto__: UInt32"]);
});

// ---- what is built and has no lowering yet -----------------------------------------------

test("sql() on a plan with a node that has no lowering refuses by name, and never returns SQL: for every such plan here", () => {
  // What depends on the order of rows is held to the frame's order first (S1): here the order is total, so what refuses is the lowering.
  const ordered = probe.withRoles({ eventTime: "ts", tieBreakSeq: "n" });
  const waiting: Record<string, AnyFrame> = {
    "Compiling roll() over time with a window wider than 2,147,483,646 ticks of DateTime64(9, 'UTC')": tableRef("x", "ns", { ts: t.DateTime64(9, "UTC"), n: t.Int32 }).select((r) => ({ v: r.n.sum().roll({ window: "10s", on: "ts" }) })),
    // A window or shift is over the rows of a projection's stage (#232, #253): elsewhere it waits to be staged.
    "Compiling a window in a filter": probe.filter((r) => r.n.gt(r.n.sum().over() as never)),
    "Compiling a window in an aggregation": probe.agg((r) => ({ v: (r.n.sum().over() as any).max() })),
    "Compiling a window in a reduction over a window": probe.select((r) => ({ v: (r.n.sum().over() as any).sum().over() })),
    "Compiling a shift in a filter": ordered.filter((r) => r.n.gt(r.n.shift(1) as never)),
    "Compiling a shift in an aggregation": ordered.agg((r) => ({ v: (r.n.shift(1) as any).max() })),
    "Compiling a shift in a reduction over a window": ordered.select((r) => ({ v: (r.n.shift(1) as any).sum().over() })),
    "Compiling shift() on Array(Int32)": tableRef("x", "arr", { a: t.Array(t.Int32), seq: t.Int32 }).expect(law.unique("seq"), { assume: true }).select((r) => ({ v: r.a.shift(1, { orderBy: "seq" }) })),
    // The whole quotient of a decimal waits for the owner (decisions/0045 point 7): of an integer and of a float it is lowered.
    "Compiling floordiv() of a Decimal": probe.select((r) => ({ v: lit("1.5", t.Decimal(9, 2)).floordiv(r.n) })),
    "Compiling mod() of a Decimal": probe.select((r) => ({ v: lit("1.5", t.Decimal(9, 2)).mod(2) })),
    // A key against the first key's direction is turned over, which a text cannot be (#210, #232).
    "Compiling first() over an order whose keys go in both directions, with String against the first key's direction": ordered.agg((r) => ({ v: r.s.first({ orderBy: [{ by: "ts" }, { by: "s", dir: "desc" }] }) })),
    "Compiling ewm() over an order whose keys go in both directions, with String against the first key's direction": ordered.agg((r) => ({ v: r.x.ewm({ halflife: "1h", orderBy: [{ by: "ts", dir: "desc" }, "s"] }) })),
    "Compiling latestBy() over an order whose keys go in both directions, with String against the first key's direction": probe.latestBy({ key: "n", orderBy: [{ by: "ts" }, { by: "s", dir: "desc" }] }),
    // Casts to non-scalar / FixedString / LowCardinality targets stay refused by name (A18).
    "Compiling a cast to FixedString(4) from String": probe.select((r) => ({ v: r.s.cast(t.FixedString(4)) })),
    "Compiling a cast to Array(UInt8) from UInt32": probe.select((r) => ({ v: r.n.cast(t.Array(t.UInt8)) })),
  };
  // A law that is proved, or assumed, writes no SQL (spec §8.3).
  assert.equal(sqlOf(probe.expect(law.notNull("n")).expect(law.unique("s"), { assume: true })), sqlOf(probe));
  for (const [refusal, frame] of Object.entries(waiting)) {
    assert.equal(sqlOf(frame), `E-CAPABILITY: ${refusal}`);
    // Deep in a chain it is the same, and the verbs that do compile do not hide it.
    assert.equal(sqlOf((frame as typeof probe).limit(5).distinct()), `E-CAPABILITY: ${refusal}`);
  }
  let compile = 0;
  for (const [name, make] of Object.entries(frames)) {
    const text = sqlOf(make());
    assert.match(text, /^(SELECT |WITH |E-CAPABILITY: Compiling )/, name);
    if (text.startsWith("SELECT ") || text.startsWith("WITH ")) compile++;
  }
  assert.ok(compile >= 45, `${compile} of the plans here compile`);
  // A reference taken from one side of a join means nothing outside the join, and is not read as a plain column.
  let side: unknown;
  probe.join(other, { on: "n", where: (l, r) => ((side = l.b), l.x.lt(r.x)) });
  assert.match(sqlOf(probe.filter(side as never)), /^E-NAME: The reference to "b" was taken from one side of a join/);
});

test("the one cast that has a lowering is the one widen() writes: the next size up, pinned on the engine in the type table", () => {
  const widened = probe.select((r) => ({ v: r.n.widen() }));
  const cast = probe.select((r) => ({ v: r.n.cast(t.UInt64) }));
  assert.equal(bytes(cast), bytes(widened));
  assert.equal(sqlOf(cast), "SELECT toUInt64(_chdf_0.`n`) AS `v` FROM `probe`.`probe` AS _chdf_0");
  assert.equal(sqlOf(probe.select((r) => ({ v: r.x.cast(t.Float64) }))), "SELECT toFloat64(_chdf_0.`x`) AS `v` FROM `probe`.`probe` AS _chdf_0");
});
