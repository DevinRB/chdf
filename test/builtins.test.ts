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
import { ChdfError, canonicalize, catalog, lit, loadPlan, parseSource, t, tableRef, toLocal, toSource } from "../src/index.ts";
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
  "str.startsWith": { build: (r) => r.s.str.startsWith("a"), keyCol: "s", expectedKeyEffect: "prefix", refSupported: true },
  "str.endsWith": { build: (r) => r.s.str.endsWith("a"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.like": { build: (r) => r.s.str.like("a%"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.concat": { build: (r) => r.s.str.concat("-", r.s2), refSupported: true },
  "str.replace": { build: (r) => r.s.str.replace("a", "z"), refSupported: true },
  "str.trim": { build: (r) => r.s.str.trim(), refSupported: true },
  "str.trimLeft": { build: (r) => r.s.str.trimLeft(), refSupported: true },
  "str.trimRight": { build: (r) => r.s.str.trimRight(), refSupported: true },
  "str.split": { build: (r) => r.s.str.split(","), refSupported: true },
  "str.match": { build: (r) => r.s.str.match("^a"), keyCol: "s", expectedKeyEffect: "wrapped", refSupported: true },
  "str.extract": { build: (r) => r.s.str.extract("(a)"), refSupported: true },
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
  jsonPath: { build: (r) => r.j.jsonPath("k", t.Int64), refSupported: false },
  tupleAt: { build: (r) => r.tup.tupleAt(1), refSupported: false },
  keys: { build: (r) => r.mp.keys(), refSupported: true },
  plus: { build: (r) => r.ts.plus("1h"), refSupported: true },
  minus: { build: (r) => r.ts.minus("1h"), refSupported: true },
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
  arr2: t.Array(t.Array(t.Int64)),
  j: t.String,
  tup: t.Tuple(t.Int64, t.String),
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
      const pred = name === "dt.floor" || name === "dt.year"
        ? tsFrame.filter((r) => tc.build(r).eq(name === "dt.year" ? 2025 : lit("2025-01-01T00:00:00Z", t.DateTime64(3, "UTC"))))
        : sFrame.filter((r) => tc.build(r));
      const codes = pred.advise().map((a) => a.code);
      if (tc.expectedKeyEffect === "wrapped") {
        assert.ok(codes.includes("A-KEY-WRAPPED"), `${name} should trigger A-KEY-WRAPPED`);
      } else {
        assert.ok(!codes.includes("A-KEY-WRAPPED") && !codes.includes("A-KEY-FILTER"), `${name} should prune sorting key without A-KEY-WRAPPED/A-KEY-FILTER (got ${codes.join(",")})`);
      }
    }
  }
});

test("L5, S19 [fixture]: every built-in matches its registry local support in toLocal() (34 supported, 31 explicitly refused)", () => {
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
  assert.equal(supportedCount, 34);
  assert.equal(unsupportedCount, 31);
});

test("L3, S3 [fixture]: reference interpreter handles all 63 modeled built-ins and cleanly refuses jsonPath/tupleAt", () => {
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
    arr2: schema.arr2,
    j: schema.j,
    mp: schema.mp,
  });
  const tupFrame = tableRef("db", "tbl_tup", { tup: schema.tup });
  const tables = new Map([
    ["db.tbl", { columns: modeledCols, rows: [modeledRow] }],
    ["db.tbl_tup", { columns: [{ name: "tup", type: "Tuple(Int64, String)" }], rows: [['["7","ok"]']] }],
  ]);

  let refSupported = 0;
  let refUnsupported = 0;
  for (const name of Object.keys(registry) as Builtin[]) {
    const tc = CASES[name];
    const targetFrame = name === "tupleAt" ? (tupFrame as unknown as typeof modeledFrame) : modeledFrame;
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
  assert.equal(refSupported, 63);
  assert.equal(refUnsupported, 2);
});
