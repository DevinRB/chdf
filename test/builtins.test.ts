// Registry completeness & multi-layer consistency tests for `src/builtins.ts` (M5 / Wave F3 #457).
// Verifies every `Builtin` in `spec/contracts.ts` & `spec/data/functions.json` is wired consistently
// across `expr.ts`, `bind.ts`, `sql.ts`, `local.ts`, `source.ts`, and `test/reference.ts`.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Builtin } from "../spec/contracts.ts";
import { missingLowerings } from "../src/bind.ts";
import {
  BUILTIN_BIND,
  BUILTIN_INFER,
  BUILTIN_LOCAL,
  BUILTIN_SQL,
  BUILTINS,
  LAMBDAS,
  buildBuiltinRegistry,
  hasBuiltin,
  isExpensiveBuiltin,
} from "../src/builtins.ts";
import { fromRows } from "../src/io.ts";
import { ChdfError, canonicalize, catalog, concatWs, lit, loadPlan, param, parseSource, t, tableRef, toLocal, toSource } from "../src/index.ts";
import type { Plan } from "../src/plan.ts";
import { t as tImpl, type RType } from "../src/types.ts";
import { interpret } from "./reference.ts";
import { snapshotOf, table } from "./snapshots.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

interface BuiltinCase {
  readonly build: (r: Row) => any;
  readonly keyCol?: string;
  readonly expectedKeyEffect?: "monotonic" | "prefix" | "wrapped";
  readonly refSupported: boolean;
}

const CASES: Record<Builtin, BuiltinCase> = {
  "str.len": { build: (r) => r.s.str.len(), refSupported: true },
  "str.lower": { build: (r) => r.s.str.lower(), refSupported: true },
  "str.upper": { build: (r) => r.s.str.upper(), refSupported: true },
  "str.slice": { build: (r) => r.s.str.slice(1, 2), refSupported: true },
  "str.contains": { build: (r) => r.s.str.contains("a"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.icontains": { build: (r) => r.s.str.icontains("A"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.startsWith": { build: (r) => r.s.str.startsWith("a"), keyCol: "s", expectedKeyEffect: "prefix", refSupported: true },
  "str.endsWith": { build: (r) => r.s.str.endsWith("a"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.like": { build: (r) => r.s.str.like("a%"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.ilike": { build: (r) => r.s.str.ilike("A%"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.concat": { build: (r) => r.s.str.concat("-", r.s2), refSupported: true },
  "str.concatWs": { build: (r) => concatWs("-", r.s, r.s2), refSupported: true },
  "str.replace": { build: (r) => r.s.str.replace("a", "z"), refSupported: true },
  "str.replaceOne": { build: (r) => r.s.str.replaceOne("a", "z"), refSupported: true },
  "str.trim": { build: (r) => r.s.str.trim(), refSupported: true },
  "str.trimLeft": { build: (r) => r.s.str.trimLeft(), refSupported: true },
  "str.trimRight": { build: (r) => r.s.str.trimRight(), refSupported: true },
  "str.split": { build: (r) => r.s.str.split(","), refSupported: true },
  "str.match": { build: (r) => r.s.str.match("^a"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.extract": { build: (r) => r.s.str.extract("(a)"), refSupported: true },
  "str.extractAll": { build: (r) => r.s.str.extractAll("([a-z])"), refSupported: true },
  "str.replaceRegex": { build: (r) => r.s.str.replaceRegex("[^a-z]", ""), refSupported: true },
  "str.padLeft": { build: (r) => r.s.str.padLeft(4, "0"), refSupported: true },
  "str.padRight": { build: (r) => r.s.str.padRight(4, "_"), refSupported: true },
  "str.position": { build: (r) => r.s.str.position("b"), refSupported: true },
  "bytes.len": { build: (r) => r.s.bytes.len(), refSupported: true },
  "bytes.slice": { build: (r) => r.s.bytes.slice(1, 2), refSupported: true },
  "dt.floor": { build: (r) => r.ts.dt.floor("1h"), keyCol: "ts", expectedKeyEffect: "monotonic", refSupported: true },
  "dt.floorDate": { build: (r) => r.d.dt.floorDate("1mo"), refSupported: true },
  "dt.diff": { build: (r) => r.ts.dt.diff(r.ts2, "s"), refSupported: true },
  "dt.year": { build: (r) => r.ts.dt.year(), keyCol: "ts", expectedKeyEffect: "monotonic", refSupported: true },
  "dt.month": { build: (r) => r.ts.dt.month(), refSupported: true },
  "dt.day": { build: (r) => r.ts.dt.day(), refSupported: true },
  "dt.hour": { build: (r) => r.ts.dt.hour(), refSupported: true },
  "dt.minute": { build: (r) => r.ts.dt.minute(), refSupported: true },
  "dt.second": { build: (r) => r.ts.dt.second(), refSupported: true },
  "dt.dayOfWeek": { build: (r) => r.ts.dt.dayOfWeek(), refSupported: true },
  "dt.week": { build: (r) => r.ts.dt.week(), refSupported: true },
  "dt.quarter": { build: (r) => r.ts.dt.quarter(), refSupported: true },
  "dt.format": { build: (r) => r.ts.dt.format("%Y-%m-%d"), refSupported: true },
  "dt.parse": { build: (r) => r.s.dt.parse({ tz: "UTC" }), refSupported: true },
  "dt.toUnixTimestamp": { build: (r) => r.ts.dt.toUnixTimestamp("ms"), refSupported: true },
  "arr.len": { build: (r) => r.arr.arr.len(), refSupported: true },
  "arr.at": { build: (r) => r.arr.arr.at(1), refSupported: true },
  "arr.contains": { build: (r) => r.arr.arr.contains(2), refSupported: true },
  "arr.map": { build: (r) => r.arr.arr.map((v: any) => v.add(1)), refSupported: true },
  "arr.filter": { build: (r) => r.arr.arr.filter((v: any) => v.gt(1)), refSupported: true },
  "arr.exists": { build: (r) => r.arr.arr.exists((v: any) => v.gt(1)), refSupported: true },
  "arr.all": { build: (r) => r.arr.arr.all((v: any) => v.gt(0)), refSupported: true },
  "arr.distinct": { build: (r) => r.arr.arr.distinct(), refSupported: true },
  "arr.sort": { build: (r) => r.arr.arr.sort(), refSupported: true },
  "arr.flatten": { build: (r) => r.arr2.arr.flatten(), refSupported: true },
  "arr.sum": { build: (r) => r.arr.arr.sum(), refSupported: true },
  "arr.join": { build: (r) => r.arrStr.arr.join(","), refSupported: true },
  "arr.reverse": { build: (r) => r.arr.arr.reverse(), refSupported: true },
  "arr.slice": { build: (r) => r.arr.arr.slice(1, 2), refSupported: true },
  "arr.indexOf": { build: (r) => r.arr.arr.indexOf(2), refSupported: true },
  "arr.min": { build: (r) => r.arr.arr.min(), refSupported: true },
  "arr.max": { build: (r) => r.arr.arr.max(), refSupported: true },
  "map.values": { build: (r) => r.mp.map.values(), refSupported: true },
  "map.contains": { build: (r) => r.mp.map.contains("a"), refSupported: true },
  "map.len": { build: (r) => r.mp.map.len(), refSupported: true },
  jsonPath: { build: (r) => r.j.jsonPath("k", t.Int64), refSupported: false },
  jsonHas: { build: (r) => r.j.jsonHas("k"), refSupported: true },
  jsonKeys: { build: (r) => r.j.jsonKeys(), refSupported: true },
  tupleAt: { build: (r) => r.tup.tupleAt(1), refSupported: false },
  tupleField: { build: (r) => r.tup.tupleField("a"), refSupported: true },
  keys: { build: (r) => r.mp.keys(), refSupported: true },
  plus: { build: (r) => r.ts.plus("1h"), keyCol: "ts", expectedKeyEffect: "monotonic", refSupported: true },
  minus: { build: (r) => r.ts.minus("1h"), keyCol: "ts", expectedKeyEffect: "monotonic", refSupported: true },
  lastDayOfMonth: { build: (r) => r.ts.lastDayOfMonth({ tz: "UTC" }), refSupported: true },
  isEndOfMonth: { build: (r) => r.ts.isEndOfMonth({ tz: "UTC" }), refSupported: true },
  addMonths: { build: (r) => r.ts.addMonths(-1), refSupported: true },
  addDays: { build: (r) => r.ts.addDays(7), keyCol: "ts", expectedKeyEffect: "monotonic", refSupported: true },
  startOfQuarter: { build: (r) => r.ts.startOfQuarter({ tz: "UTC" }), keyCol: "ts", expectedKeyEffect: "monotonic", refSupported: true },
  startOfMonth: { build: (r) => r.ts.startOfMonth({ tz: "UTC" }), refSupported: true },
  startOfYear: { build: (r) => r.ts.startOfYear({ tz: "UTC" }), refSupported: true },
  startOfWeek: { build: (r) => r.ts.startOfWeek({ tz: "UTC" }), refSupported: true },
  endOfWeek: { build: (r) => r.ts.endOfWeek({ tz: "UTC" }), refSupported: true },
  endOfQuarter: { build: (r) => r.ts.endOfQuarter({ tz: "UTC" }), refSupported: true },
  endOfYear: { build: (r) => r.ts.endOfYear({ tz: "UTC" }), refSupported: true },
  addYears: { build: (r) => r.ts.addYears(1, { tz: "UTC" }), refSupported: true },
  addWeeks: { build: (r) => r.ts.addWeeks(-2, { tz: "UTC" }), refSupported: true },
  round: { build: (r) => r.x.round(2), refSupported: true },
  floor: { build: (r) => r.x.floor(), refSupported: true },
  ceil: { build: (r) => r.x.ceil(), refSupported: true },
  sign: { build: (r) => r.x.sign(), refSupported: true },
  ln: { build: (r) => r.x.ln(), refSupported: true },
  log2: { build: (r) => r.x.log2(), refSupported: true },
  log10: { build: (r) => r.x.log10(), refSupported: true },
  exp: { build: (r) => r.x.exp(), refSupported: true },
  sqrt: { build: (r) => r.x.sqrt(), refSupported: true },
  erf: { build: (r) => r.x.erf(), refSupported: true },
  erfc: { build: (r) => r.x.erfc(), refSupported: true },
  coalesce: { build: (r) => r.x.coalesce(1.5, 0), refSupported: true },
  greatest: { build: (r) => r.x.greatest(1.5, 0), refSupported: true },
  least: { build: (r) => r.x.least(1.5, 0), refSupported: true },
  nullIf: { build: (r) => r.x.nullIf(0), refSupported: true },
  clamp: { build: (r) => r.x.clamp(0, 1), refSupported: true },
  tryCast: { build: (r) => r.s.tryCast(t.Float64), refSupported: true },
  unbrand: { build: (r) => r.s.unbrand(), keyCol: "s", expectedKeyEffect: "monotonic", refSupported: true },
};

function contractBuiltins(): string[] {
  const text = readFileSync("spec/contracts.ts", "utf8");
  const block = /export type Builtin =\s*([\s\S]*?);/.exec(text)?.[1] ?? "";
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
}

function functionsJsonBuiltins(): string[] {
  const data = JSON.parse(readFileSync("spec/data/functions.json", "utf8")) as { functions: Record<string, unknown> };
  return Object.keys(data.functions);
}

const schema = {
  s: t.String,
  s2: t.String,
  d: t.Date,
  ts: t.DateTime64(3, "UTC"),
  ts2: t.DateTime64(3, "UTC"),
  n: t.Int64,
  x: t.Float64,
  arr: t.Array(t.Int64),
  arrStr: t.Array(t.String),
  arr2: t.Array(t.Array(t.Int64)),
  j: t.String,
  tup: t.Tuple({ a: t.Int64, b: t.String }),
  mp: t.Map(t.String, t.Int64),
};

test("L11, L15, S19 [fixture]: built-in registry is complete and aligned in exact order with spec/contracts.ts and spec/data/functions.json", () => {
  const registry = buildBuiltinRegistry();
  const fromContracts = contractBuiltins();
  const fromJson = functionsJsonBuiltins();
  const keys = Object.keys(registry) as Builtin[];

  assert.deepEqual(keys, fromContracts, "registry keys must match spec/contracts.ts Builtin order");
  assert.deepEqual(keys, fromJson, "registry keys must match spec/data/functions.json order");
  assert.deepEqual(Object.keys(BUILTINS), keys);
  assert.deepEqual(Object.keys(BUILTIN_INFER), keys);
  assert.deepEqual(Object.keys(BUILTIN_BIND), keys);
  assert.deepEqual(Object.keys(BUILTIN_SQL), keys);
  assert.deepEqual(Object.keys(BUILTIN_LOCAL), keys);
  assert.deepEqual(Object.keys(CASES), keys);

  for (const name of keys) {
    assert.equal(hasBuiltin(name), true);
    const entry = registry[name];
    assert.equal(entry.name, name);
    assert.equal(entry.lowered, true);
    assert.ok(Array.isArray(entry.args));
    assert.ok(Array.isArray(entry.options));
    assert.equal(entry.localSupported, entry.local.supported);
    if (!entry.local.supported) {
      assert.ok(entry.localUnsupportedReason && entry.local.reason.length > 0, `${name} must document unsupported reason`);
    }
  }
  assert.equal(hasBuiltin("not.a.builtin"), false);
  assert.deepEqual(LAMBDAS, ["arr.map", "arr.filter", "arr.exists", "arr.all"]);
});

test("L8, L11, L13, L15 [fixture]: every built-in compiles through expr, canonical/loadPlan, bind, source, and sql lowerings", () => {
  const registry = buildBuiltinRegistry();
  const frame = tableRef("db", "tbl", schema);

  const baseS = table("db", "keyed_s", [["s", "String"], ["n", "Int64"]]);
  const sTbl = {
    ...baseS,
    rows: "250000",
    sortingKey: ["s"],
    primaryKey: ["s"],
    columns: baseS.columns.map((c) => (c.name === "s" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
  };
  const baseTs = table("db", "keyed_ts", [["ts", "DateTime64(3, 'UTC')"], ["n", "Int64"]]);
  const tsTbl = {
    ...baseTs,
    rows: "250000",
    sortingKey: ["ts"],
    primaryKey: ["ts"],
    columns: baseTs.columns.map((c) => (c.name === "ts" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
  };
  const fullCat = catalog(
    snapshotOf([
      table("db", "tbl", Object.entries(schema).map(([c, spec]) => [c, (spec as { readonly text: string }).text] as const)),
      sTbl,
      tsTbl,
    ]),
  );
  const sFrame = fullCat.table("db", "keyed_s") as unknown as {
    filter(fn: (r: Row) => any): { advise(): { code: string }[] };
  };
  const tsFrame = fullCat.table("db", "keyed_ts") as unknown as {
    filter(fn: (r: Row) => any): { advise(): { code: string }[] };
  };

  for (const name of Object.keys(registry) as Builtin[]) {
    const tc = CASES[name];
    const built = frame.assign((r) => ({ out: tc.build(r) }));
    const ir = built.toIR();

    // expr -> canonicalize -> loadPlan round-trip (L11)
    assert.deepEqual(missingLowerings(ir), [], `${name} has missing lowering`);
    assert.ok(built.sql().sql.includes("`out`"), `${name} failed built.sql()`);

    const canonical = canonicalize(ir);
    const reloaded = loadPlan(canonical, { mode: "safe" });
    const sqlOut = fullCat.frame(reloaded).sql();
    assert.ok(sqlOut.sql.includes("`out`"), `${name} failed SQL lowering`);

    // Canonical source print + parse round-trip preserves registry name
    const srcText = toSource(ir);
    const parsed = parseSource(srcText, { mode: "safe" });
    assert.ok(parsed.root, `${name} failed source round-trip`);

    // L13 expensive marker check: referencing output twice compiles cleanly
    if (registry[name].expensive) {
      assert.equal(isExpensiveBuiltin(name), true);
      const twice = frame.assign((r) => ({ a: tc.build(r), b: tc.build(r) }));
      assert.ok(twice.sql().sql.length > 0, `${name} failed duplicated L13 lowering`);
    } else {
      assert.equal(isExpensiveBuiltin(name), false);
    }

    // Sorting-key pruning/wrapping advisory consistency
    if (tc.keyCol && tc.expectedKeyEffect) {
      assert.equal(registry[name].keyEffect, tc.expectedKeyEffect);
      const pred = tc.keyCol === "ts"
        ? tsFrame.filter((r) => tc.build(r).eq(
            name === "dt.year" ? 2025
              : name === "startOfQuarter" ? lit("2025-01-01", t.Date32)
              : lit("2025-01-01T00:00:00Z", t.DateTime64(3, "UTC")),
          ))
        : sFrame.filter((r) => (name === "unbrand" ? tc.build(r).eq("ok") : tc.build(r)));
      const codes = pred.advise().map((a) => a.code);
      if (tc.expectedKeyEffect === "wrapped") {
        assert.ok(codes.includes("A-KEY-WRAPPED"), `${name} should trigger A-KEY-WRAPPED`);
      } else {
        assert.ok(!codes.includes("A-KEY-WRAPPED") && !codes.includes("A-KEY-FILTER"), `${name} should prune sorting key without A-KEY-WRAPPED/A-KEY-FILTER (got ${codes.join(",")})`);
      }
    }
  }
});

test("L5, S19 [fixture]: every built-in matches its registry local support in toLocal() (all 101 supported)", () => {
  const registry = buildBuiltinRegistry();
  const tbl = fromRows(
    [
      {
        s: "ab",
        s2: "c",
        d: "2025-03-14",
        ts: new Date("2025-03-14T15:09:26.123Z"),
        ts2: new Date("2025-03-14T14:09:26.123Z"),
        n: 2n,
        x: 0.5,
        arr: [3n, 1n, 2n],
        arrStr: ["x", "y"],
        arr2: [[1n, 2n], [3n]],
        j: '{"k":42}',
        tup: [7n, "ok"],
        mp: new Map([["a", 1n]]),
      },
    ],
    { columns: schema },
  );

  let supportedCount = 0;
  let unsupportedCount = 0;
  const local = toLocal(tbl);

  for (const name of Object.keys(registry) as Builtin[]) {
    const entry = registry[name];
    const tc = CASES[name];
    if (entry.local.supported) {
      supportedCount++;
      const res = local.assign((r) => ({ out: tc.build(r) })).collect();
      assert.equal([...res.rows()].length, 1, `${name} failed in toLocal`);
      // Verify `infer` rule on concrete column types agrees with local result column.
      const tblFrame = tableRef("db", "tbl", schema);
      const compiled = tblFrame.assign((r) => ({ out: tc.build(r) })).toIR();
      const step = compiled.root as { exprs: readonly (readonly [string, any])[] };
      const builtinNode = step.exprs.at(-1)![1];
      const cols = tblFrame.c as unknown as Record<string, { rt: RType }>;
      const specs = tImpl as unknown as Record<string, { rt: RType }>;
      const inferSub = (n: any, vars?: ReadonlyMap<string, RType>): RType => {
        if (n.kind === "col") return cols[n.name]!.rt;
        if (n.kind === "var") return vars?.get(n.name) ?? tImpl.Int64.rt;
        if (n.kind === "lit") return specs[n.type]?.rt ?? tImpl.String.rt;
        if (n.kind === "bin" && n.op === "ADD") return tImpl.Int64.rt;
        return tImpl.Int64.rt;
      };
      const expectedRt = entry.infer(
        inferSub(builtinNode.args[0]),
        builtinNode,
        { expr: inferSub },
      );
      if (expectedRt.text && expectedRt.kind !== "any") {
        const outCol = res.columns.find((c) => c.name === "out");
        assert.ok(outCol, `${name} missing output column`);
        const expectedText = expectedRt.nullable && !/^(Array|Map|Tuple)\(/.test(expectedRt.text)
          ? `Nullable(${expectedRt.text})`
          : expectedRt.text;
        assert.equal(outCol.typeText, expectedText, `${name} local column typeText mismatch`);
      }
    } else {
      unsupportedCount++;
      assert.throws(
        () => local.assign((r) => ({ out: tc.build(r) })),
        (err: unknown) => err instanceof ChdfError && err.code === "E-UNSUPPORTED-LOCAL",
        `${name} expected E-UNSUPPORTED-LOCAL`,
      );
    }
  }
  assert.equal(supportedCount, 101);
  assert.equal(unsupportedCount, 0);
});

test("L3, S3 [fixture]: reference interpreter handles all 99 modeled built-ins and cleanly refuses jsonPath/tupleAt", () => {
  const registry = buildBuiltinRegistry();
  const modeledCols = [
    { name: "s", type: "String" },
    { name: "s2", type: "String" },
    { name: "d", type: "Date" },
    { name: "ts", type: "DateTime64(3, 'UTC')" },
    { name: "ts2", type: "DateTime64(3, 'UTC')" },
    { name: "n", type: "Int64" },
    { name: "x", type: "Float64" },
    { name: "arr", type: "Array(Int64)" },
    { name: "arrStr", type: "Array(String)" },
    { name: "arr2", type: "Array(Array(Int64))" },
    { name: "j", type: "String" },
    { name: "mp", type: "Map(String, Int64)" },
  ];
  const modeledRow: readonly (string | null)[] = [
    "ab",
    "c",
    "20161",
    "1741964966123000000",
    "1741961366123000000",
    "2",
    "0.5",
    '["3","1","2"]',
    '["x","y"]',
    '[["1","2"],["3"]]',
    '{"k":42}',
    '[["a","1"]]',
  ];
  const modeledFrame = tableRef("db", "tbl", {
    s: schema.s,
    s2: schema.s2,
    d: schema.d,
    ts: schema.ts,
    ts2: schema.ts2,
    n: schema.n,
    x: schema.x,
    arr: schema.arr,
    arrStr: schema.arrStr,
    arr2: schema.arr2,
    j: schema.j,
    mp: schema.mp,
  });
  const tupFrame = tableRef("db", "tbl_tup", { tup: schema.tup });
  const tables = new Map([
    ["db.tbl", { columns: modeledCols, rows: [modeledRow] }],
    ["db.tbl_tup", { columns: [{ name: "tup", type: "Tuple(a Int64, b String)" }], rows: [['["7","ok"]']] }],
  ]);

  let refSupported = 0;
  let refUnsupported = 0;
  for (const name of Object.keys(registry) as Builtin[]) {
    const tc = CASES[name];
    const targetFrame = name === "tupleAt" || name === "tupleField" ? (tupFrame as unknown as typeof modeledFrame) : modeledFrame;
    const plan = JSON.parse(canonicalize(targetFrame.assign((r) => ({ out: tc.build(r) })).toIR())) as Plan;
    if (tc.refSupported) {
      refSupported++;
      const ans = interpret(plan, tables);
      assert.equal(ans.failure, undefined, `${name} failed in reference interpreter: ${ans.failure?.why}`);
      assert.equal(ans.rows.length, 1, `${name} returned wrong row count in reference interpreter`);
    } else {
      refUnsupported++;
      assert.throws(() => interpret(plan, tables), /does not (?:know|model)/, `${name} expected reference interpreter refusal`);
    }
  }
  assert.equal(refSupported, 99);
  assert.equal(refUnsupported, 2);
});

test("S19, S25, L3 [fixture]: str.replaceRegex matches ClickHouse across backreferences, escapes, empty patterns, UTF-8, FixedString, and refusals in toLocal() and reference", () => {
  const cols = { id: t.UInt8, s: t.String, ns: t.Nullable(t.String), fs: t.FixedString(4) };
  const frame = tableRef("db", "rx_tbl", cols);
  const tbl = fromRows(
    [
      { id: 1, s: "Acme Corp #1!", ns: "k=42, v=7", fs: "ab\0\0" },
      { id: 2, s: "a\nb  éé 😀a😀", ns: null, fs: "xy\0\0" },
      { id: 3, s: "foo bar baz", ns: "x=1", fs: "ab\0\0" },
    ],
    { columns: cols },
  );
  const refTables = new Map([
    ["db.rx_tbl", {
      columns: [
        { name: "id", type: "UInt8" },
        { name: "s", type: "String" },
        { name: "ns", type: "Nullable(String)" },
        { name: "fs", type: "FixedString(4)" },
      ],
      rows: [
        ["1", "Acme Corp #1!", "k=42, v=7", "ab\0\0"],
        ["2", "a\nb  éé 😀a😀", null, "xy\0\0"],
        ["3", "foo bar baz", "x=1", "ab\0\0"],
      ],
    }],
  ]);
  const runBoth = (build: (f: any) => any) => {
    const built = build(frame);
    const localRows = [...build(toLocal(tbl)).collect().rows()].map((r: any) => ({ ...r }));
    const refAns = interpret(JSON.parse(canonicalize(built.toIR())), refTables);
    assert.equal(refAns.failure, undefined);
    const refRows = refAns.rows.map((r) => ({
      id: Number(r[0]),
      norm: r[1],
      groups: r[2],
      optGroup: r[3],
      escapes: r[4],
      dollarLit: r[5],
      emptyPat: r[6],
      dotNl: r[7],
      emojiDot: r[8],
      fsNul: r[9],
    }));
    assert.deepEqual(localRows, refRows);
    return localRows;
  };

  const rows = runBoth((f) =>
    f
      .assign((r: any) => ({
        norm: r.s.str.upper().str.replaceRegex("[^A-Z0-9]", ""),
        groups: r.ns.str.replaceRegex("([a-z])=([0-9]+)", "[\\2:\\1:\\0:\\10]"),
        optGroup: r.s.str.replaceRegex("(foo)|(bar)", "<\\1:\\2>"),
        escapes: r.s.str.replaceRegex("(foo)", "\\\\1-\\x-\\"),
        dollarLit: r.s.str.replaceRegex("foo", "$& $1 $$"),
        emptyPat: r.s.str.replaceRegex("", "\\2"),
        dotNl: r.s.str.replaceRegex("a.b", "X"),
        emojiDot: r.s.str.replaceRegex(".", "x"),
        fsNul: r.fs.str.replaceRegex("\\x00", "_"),
      }))
      .select("id", "norm", "groups", "optGroup", "escapes", "dollarLit", "emptyPat", "dotNl", "emojiDot", "fsNul")
      .sortBy("id"),
  );
  assert.deepEqual(rows, [
    {
      id: 1,
      norm: "ACMECORP1",
      groups: "[42:k:k=42:k0], [7:v:v=7:v0]",
      optGroup: "Acme Corp #1!",
      escapes: "Acme Corp #1!",
      dollarLit: "Acme Corp #1!",
      emptyPat: "Acme Corp #1!",
      dotNl: "Acme Corp #1!",
      emojiDot: "xxxxxxxxxxxxx",
      fsNul: "ab__",
    },
    {
      id: 2,
      norm: "ABA",
      groups: null,
      optGroup: "a\nb  éé 😀a😀",
      escapes: "a\nb  éé 😀a😀",
      dollarLit: "a\nb  éé 😀a😀",
      emptyPat: "a\nb  éé 😀a😀",
      dotNl: "X  éé 😀a😀",
      emojiDot: "xxxxxxxxxxx",
      fsNul: "xy__",
    },
    {
      id: 3,
      norm: "FOOBARBAZ",
      groups: "[1:x:x=1:x0]",
      optGroup: "<foo:> <:bar> baz",
      escapes: "\\1-x-\\ bar baz",
      dollarLit: "$& $1 $$ bar baz",
      emptyPat: "foo bar baz",
      dotNl: "foo bar baz",
      emojiDot: "xxxxxxxxxxx",
      fsNul: "ab__",
    },
  ]);

  // Parameterized str.replaceRegex compiles and matches reference interpreter when bound.
  const paramPlan = JSON.parse(
    canonicalize(
      frame
        .select((r) => ({ id: r.id, norm: r.s.str.upper().str.replaceRegex(param("pat"), param("rep")) }))
        .sortBy("id")
        .toIR(),
    ),
  );
  const paramRef = interpret(paramPlan, refTables, new Map([["pat", "[^A-Z0-9]"], ["rep", ""]]));
  assert.equal(paramRef.failure, undefined);
  assert.deepEqual(paramRef.rows, [[1n, "ACMECORP1"], [2n, "ABA"], [3n, "FOOBARBAZ"]]);

  // Refusals: invalid regex and out-of-range substitution (even when non-matching) fail in both toLocal() and reference.
  const zzzTables = new Map([["db.rx_tbl", { columns: [{ name: "id", type: "UInt8" }, { name: "s", type: "String" }, { name: "ns", type: "Nullable(String)" }, { name: "fs", type: "FixedString(4)" }], rows: [["1", "zzz", "zzz", "abcd"]] }]]);
  for (const [pat, rep] of [["[", "x"], ["(a)", "\\2"]] as const) {
    assert.throws(
      () => toLocal(tbl).assign((r) => ({ bad: r.s.str.replaceRegex(pat, rep) })).select("bad").collect(),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    const badPlan = JSON.parse(canonicalize(frame.select((r) => ({ bad: r.s.str.replaceRegex(pat, rep) })).toIR()));
    const badRef = interpret(badPlan, zzzTables);
    assert.equal(badRef.failure?.code, 36);
  }

  // Builder-time type checks (decision 0184): String expressions are accepted; non-String expressions/parameters fail with E-TYPE.
  assert.doesNotThrow(() => frame.select((r) => ({ ok: r.s.str.replaceRegex(r.s, r.ns) })));
  assert.throws(() => frame.select((r) => ({ bad: r.s.str.replaceRegex(r.id as never, "") })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => frame.select((r) => ({ bad: r.s.str.replaceRegex("a", r.id as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => frame.select((r) => ({ bad: r.s.str.replaceRegex(param("n", t.Int64) as never, "") })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => frame.select((r) => ({ bad: r.s.str.replaceRegex("a", param("n", t.Int64) as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("S8, L8, L11 [fixture]: #659 H-18 map.values() preserves Nullable values, H-19 Nullable(Tuple) tupleAt/tupleField keeps Array/Map non-nullable and compiles insertInto(), and M-10 jsonPath(Tuple/Map) avoids invalid CAST", () => {
  // H-18: map.values() on Map(String, Nullable(Int32)) preserves Array(Nullable(Int32)) across info(), sql(), IR, and reference
  const mapFrame = tableRef("db", "m_null", {
    id: t.UInt8,
    m: t.Map(t.String, t.Nullable(t.Int32)),
  });
  const qMapVals = mapFrame.select((r) => ({ id: r.id, vals: r.m.map.values() })).sortBy("id");
  const valsField = qMapVals.info().fields.find((f) => f.name === "vals");
  assert.equal(valsField?.typeText, "Array(Nullable(Int32))");
  assert.equal(valsField?.nullable, false);
  const mapPlan = JSON.parse(canonicalize(qMapVals.toIR()));
  const mapRef = interpret(
    mapPlan,
    new Map([
      [
        "db.m_null",
        {
          columns: [{ name: "id", type: "UInt8" }, { name: "m", type: "Map(String, Nullable(Int32))" }],
          rows: [
            ["1", [["a", "10"], ["b", null]]],
            ["2", []],
          ] as unknown as readonly (readonly (string | null)[])[],
        },
      ],
    ]),
  );
  assert.equal(mapRef.failure, undefined);
  assert.deepEqual(mapRef.rows, [[1n, [10n, null]], [2n, []]]);

  // H-19: tupleAt() / tupleField() on Nullable(Tuple(Array, Map, Scalar)) keep Array/Map non-nullable and compile insertInto()
  const tupFrame = tableRef("db", "t_null", {
    grp: t.String,
    ok: t.Bool,
    pos: t.Tuple(t.Array(t.Int32), t.Map(t.String, t.Int32), t.Int32),
    named: t.Tuple({ tags: t.Array(t.String), meta: t.Map(t.String, t.Nullable(t.Int32)), score: t.Int32 }),
  });
  const qTup = tupFrame
    .groupBy("grp")
    .agg((r) => ({ p: r.pos.any().where(r.ok), n: r.named.any().where(r.ok) }))
    .select((r) => ({
      grp: r.grp,
      a: r.p.tupleAt(1),
      m: r.p.tupleAt(2),
      s: r.p.tupleAt(3),
      tags: r.n.tupleField("tags"),
      meta: r.n.tupleField("meta"),
      score: r.n.tupleField("score"),
    }));
  const tupFields = Object.fromEntries(qTup.info().fields.map((f) => [f.name, f]));
  assert.equal(tupFields["a"]?.typeText, "Array(Int32)");
  assert.equal(tupFields["a"]?.nullable, false);
  assert.equal(tupFields["m"]?.typeText, "Map(String, Int32)");
  assert.equal(tupFields["m"]?.nullable, false);
  assert.equal(tupFields["s"]?.typeText, "Nullable(Int32)");
  assert.equal(tupFields["s"]?.nullable, true);
  assert.equal(tupFields["tags"]?.typeText, "Array(String)");
  assert.equal(tupFields["tags"]?.nullable, false);
  assert.equal(tupFields["meta"]?.typeText, "Map(String, Nullable(Int32))");
  assert.equal(tupFields["meta"]?.nullable, false);
  assert.equal(tupFields["score"]?.typeText, "Nullable(Int32)");
  assert.equal(tupFields["score"]?.nullable, true);

  const targetRef = tableRef("db", "t_target", {
    grp: t.String,
    a: t.Array(t.Int32),
    m: t.Map(t.String, t.Int32),
    s: t.Nullable(t.Int32),
    tags: t.Array(t.String),
    meta: t.Map(t.String, t.Nullable(t.Int32)),
    score: t.Nullable(t.Int32),
  });
  const ins = qTup.insertInto(targetRef);
  assert.match(ins.sql, /^INSERT INTO `db`\.`t_target`/);
  assert.equal(ins.sql.includes("Nullable(Array"), false);
  assert.equal(ins.sql.includes("Nullable(Map"), false);

  // M-10: jsonPath(path, t.Tuple(...)) and t.Map(...) on JSON / Nullable(JSON) / Nullable(String) avoid invalid CAST
  const jsonFrame = tableRef("db", "j_tbl", {
    grp: t.String,
    ok: t.Bool,
    j: t.JSON,
    ns: t.Nullable(t.String),
  });
  const qJson = jsonFrame
    .groupBy("grp")
    .agg((r) => ({ nj: r.j.any().where(r.ok), j0: r.j.any(), ns0: r.ns.any() }))
    .select((r) => ({
      named_nj: r.nj.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
      pos_nj: r.nj.jsonPath("arr", t.Tuple(t.Int32, t.String)),
      map_nj: r.nj.jsonPath("m", t.Map(t.String, t.Int32)),
      named_ns: r.ns0.jsonPath("p", t.Tuple({ a: t.Int32, b: t.String })),
    }));
  const jSql = qJson.sql().sql;
  assert.equal(jSql.includes("CAST('{}' AS Tuple"), false, `must not emit CAST('{}' AS Tuple): ${jSql}`);
  assert.equal(jSql.includes("toJSONString("), true, `expected JSONExtract(toJSONString(...)): ${jSql}`);
  assert.equal(jSql.includes("defaultValueOfTypeName("), true, `expected defaultValueOfTypeName for Nullable Tuple fallback: ${jSql}`);
  assert.equal(planRoundTripOk(qJson), true);

  function planRoundTripOk(f: { toIR(): Parameters<typeof canonicalize>[0] }): boolean {
    const c = canonicalize(f.toIR());
    const r = loadPlan(c, { mode: "safe" });
    return canonicalize(r) === c;
  }
});


