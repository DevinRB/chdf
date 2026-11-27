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
import * as chdf from "../src/index.ts";
import { ChdfError, ago, count, law, lit, loadPlan, param, t, tableRef, when, type AnyFrame } from "../src/index.ts";
import { BINARY, KERNELS, UNARY } from "../src/expr.ts";
import { TABLES } from "../src/load.ts";
import { compile } from "../src/bind.ts";
import { sourceKey, type Col } from "../src/sql.ts";
import { model, other, probe, uses } from "../dogfood/uses.ts";
import { surface } from "../tools/surface.ts";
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
  ["x.y", cols(tableRef("x", "y", { then: t.String, constructor: t.String, ["__proto__"]: t.String, c: t.String, filter: t.Float64, join: t.String, "http.route": t.String, "2024": t.UInt8, is: t.String }))],
] as const).map(([name, columns]) => [sourceKey(...(name.split(".") as [string, string])), columns]));

test("L11 [fixture]: every plan a builder makes is a permalink: it loads from its bytes as the same plan, frozen, with the same hash, and compiles or refuses as the built one does", () => {
  for (const [name, make] of Object.entries(frames)) {
    const frame = make();
    const plan = frame.toIR();
    const text = canonicalize(plan);
    for (const mode of ["safe", "trusted"] as const) {
      const back = loadPlan(text, { mode });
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
function census(): { fields: Map<string, Set<string>>; ops: Set<string>; kernels: Map<string, Set<string>>; shapes: Map<string, Set<string>> } {
  const fields = new Map<string, Set<string>>();
  const ops = new Set<string>();
  const kernels = new Map<string, Set<string>>();
  const shapes = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, key: string, names: readonly string[]): void => void names.forEach((name) => into.set(key, (into.get(key) ?? new Set()).add(name)));
  for (const make of Object.values(frames)) {
    everyNode(JSON.parse(bytes(make())), (node, key) => {
      if (typeof node["kind"] === "string") add(fields, node["kind"], Object.keys(node));
      else if (["bucket", "fill", "roles", "knownAt", "labels", "validate"].includes(key)) add(shapes, key, Object.keys(node));
      if (typeof node["op"] === "string") ops.add(node["op"]);
      if (typeof node["kernel"] === "string") add(kernels, node["kernel"], [`${(node["args"] as Json[]).length}`, ...Object.keys(node["options"] as object)]);
    });
  }
  return { fields, ops, kernels, shapes };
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
  // And nothing a builder made has no row: `fixed` and `calendar` are lengths of time, not nodes.
  assert.deepEqual(sorted(seen.fields.keys()), sorted([...Object.keys(rows), "fixed", "calendar"]));
  assert.deepEqual(sorted(seen.fields.get("fixed")!), ["kind", "ns"]);
  assert.deepEqual(sorted(seen.fields.get("calendar")!), ["kind", "months"]);
  // The operators and kernels are one table (expr.ts), which the loader imports: what is in it is built, and what is built is in it.
  assert.deepEqual(sorted(seen.ops), sorted([...UNARY, ...BINARY]));
  for (const [kernel, row] of Object.entries(KERNELS)) {
    const [args, ...options] = row.split(" ");
    const expected = new Set([args!, ...options.map((option) => option.replace("!", ""))]);
    if (kernel === "count") expected.add("0");
    assert.deepEqual(sorted(seen.kernels.get(kernel) ?? []), sorted(expected), `the kernel ${kernel}: its arguments and every option it may carry`);
  }
  assert.deepEqual(sorted(seen.kernels.keys()), sorted(Object.keys(KERNELS)));
  // The parts that are not nodes are held to the contracts' own interfaces.
  const contracts = surface().interfaces;
  assert.deepEqual(sorted(seen.shapes.get("roles")!), sorted(contracts["Roles"]!));
  assert.deepEqual(sorted(seen.shapes.get("bucket")!), sorted(contracts["Bucket"]!));
  assert.deepEqual(sorted(seen.shapes.get("labels")!), sorted(contracts["LabelSource"]!));
  assert.deepEqual(sorted(seen.shapes.get("fill")!), ["policy", "stalenessCap"]);
  assert.deepEqual(sorted(seen.shapes.get("knownAt")!), ["collapsed", "column"]);
  assert.deepEqual(sorted(seen.shapes.get("validate")!), ["statusAs", "valid"]);
});

test("what the loader does not read has no builder: the contracts name it, and it refuses by name", () => {
  const read = new Set(Object.keys(Object.assign({}, TABLES[0], TABLES[1])));
  for (const kind of ["view", "inline", "rawQuery", "decimalDiv", "call", "lambda", "var", "aggCall", "raw"]) {
    assert.equal(read.has(kind), false, kind);
    assert.throws(() => loadPlan({ irVersion: "0.5.0", root: { kind } }, { mode: "trusted" }), /E-IR/);
  }
  // What would build one of them refuses by name, so no plan can hold one.
  const library = chdf as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["expr", "sql", "connect"]) assert.equal(code(() => library[name]!()), "E-CAPABILITY", name);
  // `catalog` is built, and the frames it makes are scans. A frame over a plan reads the plan as `loadPlan` does, which reads no such node.
  assert.equal(code(() => (model as unknown as { frame(plan: unknown): unknown }).frame({ irVersion: "0.5.0", root: { kind: "rawQuery" } })), "E-IR");
  assert.equal((model.db.probe.listed.toIR().root as { kind: string }).kind, "scan");
  assert.equal(code(() => (chdf.fn as unknown as Record<string, () => unknown>)["sleep"]!()), "E-CAPABILITY");
  assert.equal(code(() => (chdf.aggFn as unknown as Record<string, () => unknown>)["groupArray"]!()), "E-CAPABILITY");
  // And the operators that wait: `mod` for its result type (O-17), `roll` for the default of `minPeriods`.
  assert.equal(code(() => probe.c.n.mod(2)), "E-CAPABILITY");
  assert.equal(code(() => probe.c.n.sum().roll({ rows: 2 })), "E-CAPABILITY");
  assert.equal(code(() => probe.c.n.pctChange()), "E-CAPABILITY");
  assert.equal(code(() => probe.last("1h", { on: "ts" })), "E-CAPABILITY");
  assert.equal(code(() => probe.cached("1m")), "E-CAPABILITY");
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
    ["MOD_OR_NULL, which nothing builds yet", plan(uses["NumericOps.floordiv"]!, (text) => text.replace('"INT_DIV_OR_NULL"', '"MOD_OR_NULL"'))],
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
  const late = tableRef("x", "late", { at: t.Nullable(t.DateTime("UTC")), k: t.String, v: t.Float64, plain: t.DateTime64(3) });
  assert.deepEqual(schema(late.resample("5m", { on: "at", by: ["k"] }).agg((r) => ({ v: r.v.sum(), n: count() }))), ["at: DateTime('UTC')", "k: String", "v: Float64", "n: UInt64"]);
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
    "ago": "row ",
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
  assert.equal(code(() => (deep.join(deep, { on: "n", how: "semi" }) as unknown as { sql(): unknown }).sql()), "E-CAPABILITY");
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
    "resample: a Date, whose bucket type waits for the lowering": ["E-CAPABILITY", () => probe.resample("1d", { on: "d", tz: "UTC" })],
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
    "wavg: of a decimal, whose type waits for S13": ["E-CAPABILITY", () => tableRef("x", "dec", { p: t.Decimal(18, 4), w: t.UInt8 }).c.p.wavg(probe.c.n)],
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
    "ago: beside a literal, which it cannot type": ["E-TYPE", () => ago("1h").lt("2026-01-01T00:00:00Z" as never)],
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
  };
  assert.deepEqual(Object.fromEntries(Object.entries(refusals).map(([what, [, attempt]]) => [what, code(attempt)])), Object.fromEntries(Object.entries(refusals).map(([what, [wanted]]) => [what, wanted])));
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
  const waiting: Record<string, AnyFrame> = {
    "Compiling join()": probe.join(other, { on: "n" }),
    "Compiling asofJoin()": probe.asofJoin(other, { time: ["ts", "ts"], tieBreak: "unique" }),
    "Compiling union()": probe.union(probe),
    "Compiling latestBy()": probe.latestBy({ key: "s", orderBy: "ts" }),
    "Compiling expect()": probe.expect(law.notNull("n")),
    "Compiling withRoles()": probe.withRoles({ eventTime: "ts" }),
    "Compiling resample()": probe.resample("5m", { on: "ts" }).agg(() => ({ n: count() })),
    "Compiling ago()": probe.filter((r) => r.ts.ge(ago("1h"))),
    "Compiling when() and fillNull()": probe.select((r) => ({ v: r.q.fillNull(0) })),
    "Compiling as()": probe.select((r) => ({ v: r.s.as(t.UUID) })),
    "Compiling at()": probe.select((r) => ({ v: r.m.at("k") })),
    "Compiling shift()": probe.select((r) => ({ v: r.n.diff() })),
    "Compiling cum()": probe.select((r) => ({ v: r.n.sum().cum() })),
    "Compiling over()": probe.select((r) => ({ v: r.n.sum().over() })),
    "Compiling isNaN()": probe.filter((r) => r.x.isNaN()),
    "Compiling nanToNull()": probe.nanToNull(),
    "Compiling floordiv()": probe.select((r) => ({ v: r.n.floordiv(2) })),
    "Compiling std()": probe.agg((r) => ({ v: r.x.std() })),
    "Compiling first()": probe.agg((r) => ({ v: r.s.first() })),
    "Compiling ewm()": probe.agg((r) => ({ v: r.x.ewm({ halflife: "1h" }) })),
    "Compiling nunique({ approx })": probe.agg((r) => ({ v: r.s.nunique({ approx: true }) })),
    "Compiling quantile({ approx })": probe.agg((r) => ({ v: r.x.median({ approx: true }) })),
    "Compiling sum({ minCount })": probe.agg((r) => ({ v: r.n.sumOrNull() })),
    "Compiling distinct() on a reduction": probe.agg((r) => ({ v: r.s.count().distinct() })),
    "Compiling a cast to Float32 from Float64": probe.select((r) => ({ v: r.x.cast(t.Float32) })),
    "Compiling a cast to UInt64 from String": probe.select((r) => ({ v: r.s.cast(t.UInt64) })),
    "Compiling a cast to UInt16 from UInt32": probe.select((r) => ({ v: r.n.cast(t.UInt16) })),
  };
  for (const [refusal, frame] of Object.entries(waiting)) {
    assert.equal(sqlOf(frame), `E-CAPABILITY: ${refusal}`);
    // Deep in a chain it is the same, and the verbs that do compile do not hide it.
    assert.equal(sqlOf((frame as typeof probe).limit(5).distinct()), `E-CAPABILITY: ${refusal}`);
  }
  let compile = 0;
  for (const [name, make] of Object.entries(frames)) {
    const text = sqlOf(make());
    assert.match(text, /^(SELECT |E-CAPABILITY: Compiling )/, name);
    if (text.startsWith("SELECT ")) compile++;
  }
  assert.ok(compile >= 45, `${compile} of the plans here compile`);
  // A reference taken from one side of a join means nothing outside the join, and is not read as a plain column.
  let side: unknown;
  probe.join(other, { on: "n", where: (l, r) => ((side = l.b), l.x.lt(r.x)) });
  assert.equal(sqlOf(probe.filter(side as never)), "E-CAPABILITY: Compiling a reference to one side of a join");
});

test("the one cast that has a lowering is the one widen() writes: the next size up, pinned on the engine in the type table", () => {
  const widened = probe.select((r) => ({ v: r.n.widen() }));
  const cast = probe.select((r) => ({ v: r.n.cast(t.UInt64) }));
  assert.equal(bytes(cast), bytes(widened));
  assert.equal(sqlOf(cast), "SELECT toUInt64(_chdf_0.`n`) AS `v` FROM `probe`.`probe` AS _chdf_0");
  assert.equal(sqlOf(probe.select((r) => ({ v: r.x.cast(t.Float64) }))), "SELECT toFloat64(_chdf_0.`x`) AS `v` FROM `probe`.`probe` AS _chdf_0");
});
