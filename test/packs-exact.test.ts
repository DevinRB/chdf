// P1: chdf/packs/exact — exact Int256 integer statistics as an optional import (§3.2, §17; S11, S12, S14; decision 0043, #176).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canonicalize,
  ChdfError,
  loadPlan,
  planHash,
  t,
  tableRef,
  type Agg,
  type TFloat,
} from "../src/index.ts";
import { cov, exact, std, var as exactVar, wavg } from "../src/packs/exact.ts";
import { parseSource, toSource } from "../src/source.ts";
import { engine } from "./fixture.ts";

type ExactType<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>(): void => {};

/** Exact BigInt rational `num / den` rounded once to Float64 (matching IEEE-754 double of exact ratio). */
function exactRatio(num: bigint, den: bigint): number {
  if (den === 0n) return num === 0n ? Number.NaN : num > 0n ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  // Scale numerator/denominator by a power of 2 so integer division captures >= 64 significant bits before Number().
  const sign = (num < 0n) !== (den < 0n) ? -1 : 1;
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  if (a === 0n) return 0;
  const shift = 80;
  const q = (a << BigInt(shift)) / b;
  return sign * (Number(q) / 2 ** shift);
}

/** BigInt oracle for wavg, var, std, cov over <=64-bit integer samples. */
function oracleWavg(pairs: readonly (readonly [bigint | null, bigint | null])[]): number | null {
  const valid = pairs.filter((p): p is readonly [bigint, bigint] => p[0] !== null && p[1] !== null);
  if (!valid.length) return null;
  let num = 0n;
  let den = 0n;
  for (const [x, w] of valid) {
    num += x * w;
    den += w;
  }
  return exactRatio(num, den);
}

function oracleVar(values: readonly (bigint | null)[], ddof: 0 | 1 = 1): number | null {
  const valid = values.filter((v): v is bigint => v !== null);
  const n = BigInt(valid.length);
  if (n < BigInt(ddof + 1)) return null;
  let s1 = 0n;
  let s2 = 0n;
  for (const x of valid) {
    s1 += x;
    s2 += x * x;
  }
  const num = n * s2 - s1 * s1;
  const den = ddof === 0 ? n * n : n * (n - BigInt(ddof));
  return exactRatio(num, den);
}

function oracleCov(pairs: readonly (readonly [bigint | null, bigint | null])[], ddof: 0 | 1 = 1): number | null {
  const valid = pairs.filter((p): p is readonly [bigint, bigint] => p[0] !== null && p[1] !== null);
  const n = BigInt(valid.length);
  if (n < BigInt(ddof + 1)) return null;
  let sx = 0n;
  let sy = 0n;
  let sxy = 0n;
  for (const [x, y] of valid) {
    sx += x;
    sy += y;
    sxy += x * y;
  }
  const num = n * sxy - sx * sy;
  const den = ddof === 0 ? n * n : n * (n - BigInt(ddof));
  return exactRatio(num, den);
}

function parseEngineFloat(actual: unknown): number | null {
  if (actual === null || actual === undefined) return null;
  if (typeof actual === "number") return actual;
  const s = String(actual).toLowerCase();
  if (s === "nan") return Number.NaN;
  if (s === "inf" || s === "+inf" || s === "infinity") return Number.POSITIVE_INFINITY;
  if (s === "-inf" || s === "-infinity") return Number.NEGATIVE_INFINITY;
  return Number(s);
}

function sameFloat(actual: unknown, expected: number | null, label: string): void {
  const a = parseEngineFloat(actual);
  if (expected === null) {
    assert.equal(a, null, `${label}: expected NULL, got ${String(actual)}`);
    return;
  }
  assert.equal(typeof a, "number", `${label}: expected number, got ${typeof actual} (${String(actual)})`);
  if (Number.isNaN(expected)) {
    assert.ok(Number.isNaN(a), `${label}: expected NaN, got ${a}`);
    return;
  }
  if (!Number.isFinite(expected)) {
    assert.equal(a, expected, `${label}: expected ${expected}, got ${a}`);
    return;
  }
  const tol = Math.max(1e-15, Math.abs(expected) * 1e-14);
  assert.ok(Math.abs(a! - expected) <= tol, `${label}: actual=${a}, expected=${expected} (diff=${Math.abs(a! - expected)})`);
}

function code(fn: () => unknown): string {
  try {
    fn();
    return "no error";
  } catch (e) {
    assert.ok(e instanceof ChdfError, `expected ChdfError, got ${String(e)}`);
    return e.code;
  }
}

test("P1 (#176) [fixture]: chdf/packs/exact expands to pure core nodes and round-trips via loadPlan & chdf/source with exact types", () => {
  const nums = tableRef("m", "nums", {
    g: t.String,
    x: t.Int64,
    y: t.Nullable(t.Int32),
    w: t.Int64,
  });

  // Static type assertions: all four return Agg<TFloat, true>.
  assertType<ExactType<ReturnType<typeof exact.wavg>, Agg<TFloat, true>>>();
  assertType<ExactType<ReturnType<typeof exact.var>, Agg<TFloat, true>>>();
  assertType<ExactType<ReturnType<typeof exact.std>, Agg<TFloat, true>>>();
  assertType<ExactType<ReturnType<typeof exact.cov>, Agg<TFloat, true>>>();
  assert.equal(exact.wavg, wavg);
  assert.equal(exact.var, exactVar);
  assert.equal(exact.std, std);
  assert.equal(exact.cov, cov);
  assert.ok(Object.isFrozen(exact));

  const q = nums.groupBy("g").agg((r) => ({
    wa: exact.wavg(r.x, r.w),
    v1: exact.var(r.x),
    v0: exact.var(r.y, { ddof: 0 }),
    s1: exact.std(r.x),
    c1: exact.cov(r.x, r.y),
    c0: exact.cov(r.x, r.y, { ddof: 0 }),
  }));

  const plan = q.toIR();
  const bytes = canonicalize(plan);
  const reloaded = loadPlan(bytes, { mode: "safe" });
  assert.equal(planHash(reloaded), planHash(plan));
  const src = toSource(plan);
  const reparsed = parseSource(src, { mode: "safe" });
  assert.equal(planHash(reparsed), planHash(plan));

  // Compiled SQL uses Int256 exact sums with zero custom nodes.
  const compiled = q.sql();
  assert.ok(compiled.sql.includes("Int256"), compiled.sql);
});

test("P1 (#176) [fixture]: chdf/packs/exact refuses unsupported types (>64-bit ints, floats, decimals, non-row) and invalid options with E-TYPE", () => {
  const tbl = tableRef("m", "wide", {
    i64: t.Int64,
    i128: t.Int128,
    u128: t.UInt128,
    i256: t.Int256,
    u256: t.UInt256,
    f64: t.Float64,
    dec: t.Decimal(18, 4),
    s: t.String,
  });

  // Integers > 64 bits, floats, decimals (S13), strings, and Agg inputs refuse clearly with E-TYPE.
  assert.equal(code(() => exact.var(tbl.c.i128 as never)), "E-TYPE");
  assert.equal(code(() => exact.var(tbl.c.u128 as never)), "E-TYPE");
  assert.equal(code(() => exact.std(tbl.c.i256 as never)), "E-TYPE");
  assert.equal(code(() => exact.cov(tbl.c.i64, tbl.c.u256 as never)), "E-TYPE");
  assert.equal(code(() => exact.wavg(tbl.c.f64 as never, tbl.c.i64)), "E-TYPE");
  assert.equal(code(() => exact.wavg(tbl.c.dec as never, tbl.c.i64)), "E-TYPE");
  assert.equal(code(() => exact.var(tbl.c.s as never)), "E-TYPE");
  assert.equal(code(() => exact.var(tbl.c.i64.sum() as never)), "E-TYPE");

  // Invalid ddof or unknown option.
  assert.equal(code(() => exact.var(tbl.c.i64, { ddof: 2 as never })), "E-TYPE");
  assert.equal(code(() => exact.var(tbl.c.i64, { ddof: -1 as never })), "E-TYPE");
  assert.equal(code(() => exact.std(tbl.c.i64, { approx: true } as never)), "E-TYPE");
  assert.equal(code(() => exact.cov(tbl.c.i64, tbl.c.i64, "bad" as never)), "E-TYPE");
});

test("P1 (#176) [fixture]: exact.wavg, exact.var, exact.std, and exact.cov match BigInt oracle on all E19 inputs (past 2^53, cancelling weights, Int32 near top, UInt64 ends, NULLs, empty/1-row)", () => {
  const dbName = "chdf_exact_test";
  const db = engine();
  db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  db.exec(`CREATE DATABASE ${dbName}`);
  try {
    // 1. E19 Int32 values near 2^31 - 1, one apart: Float64 varPop gives 0.22222224871317545; exact is 2/9 = 0.2222222222222222.
    db.exec(`CREATE TABLE ${dbName}.near_top (g String, x Int32, y Int32, w Int32) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.near_top VALUES
      ('a', 2147483647, 2147483647, 1),
      ('a', 2147483647, 2147483646, 2),
      ('a', 2147483646, 2147483646, 3),
      ('one', 2147483647, 2147483646, 5)`);

    const nearTop = tableRef(dbName, "near_top", { g: t.String, x: t.Int32, y: t.Int32, w: t.Int32 });
    const qNear = nearTop.groupBy("g").agg((r) => ({
      v0: exact.var(r.x, { ddof: 0 }),
      v1: exact.var(r.x, { ddof: 1 }),
      s0: exact.std(r.x, { ddof: 0 }),
      s1: exact.std(r.x, { ddof: 1 }),
      c0: exact.cov(r.x, r.y, { ddof: 0 }),
      c1: exact.cov(r.x, r.y, { ddof: 1 }),
      wa: exact.wavg(r.x, r.w),
    })).sortBy("g");
    const nearRows = db.run(qNear);
    const aRow = nearRows[0]!;
    const xs = [2147483647n, 2147483647n, 2147483646n];
    const ys = [2147483647n, 2147483646n, 2147483646n];
    const ws = [1n, 2n, 3n];
    sameFloat(aRow["v0"], oracleVar(xs, 0), "near_top var0");
    assert.equal(parseEngineFloat(aRow["v0"]), 2 / 9, "must be exact 2/9, not Float64's 0.22222224871317545");
    sameFloat(aRow["v1"], oracleVar(xs, 1), "near_top var1");
    assert.equal(parseEngineFloat(aRow["v1"]), 1 / 3);
    sameFloat(aRow["s0"], Math.sqrt(oracleVar(xs, 0)!), "near_top std0");
    sameFloat(aRow["s1"], Math.sqrt(oracleVar(xs, 1)!), "near_top std1");
    sameFloat(aRow["c0"], oracleCov(xs.map((x, i) => [x, ys[i]!] as const), 0), "near_top cov0");
    sameFloat(aRow["c1"], oracleCov(xs.map((x, i) => [x, ys[i]!] as const), 1), "near_top cov1");
    sameFloat(aRow["wa"], oracleWavg(xs.map((x, i) => [x, ws[i]!] as const)), "near_top wavg");

    // 1-row group: ddof=1 is NULL, ddof=0 is 0, wavg is x.
    const oneRow = nearRows[1]!;
    assert.equal(parseEngineFloat(oneRow["v0"]), 0);
    assert.equal(oneRow["v1"], null);
    assert.equal(parseEngineFloat(oneRow["s0"]), 0);
    assert.equal(oneRow["s1"], null);
    assert.equal(parseEngineFloat(oneRow["c0"]), 0);
    assert.equal(oneRow["c1"], null);
    assert.equal(parseEngineFloat(oneRow["wa"]), 2147483647);

    // 2. E19 Int64 past 2^53 & cancelling weights past 2^53 (plus Nullable joint sample S21).
    db.exec(`CREATE TABLE ${dbName}.big64 (g String, x Nullable(Int64), y Nullable(Int64), w Nullable(Int64)) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.big64 VALUES
      ('past53', 9007199254740992, 9007199254740992, 1),
      ('past53', 9007199254740993, 9007199254740995, 1),
      ('past53', 9007199254740994, 9007199254740998, 1),
      ('past53', NULL,             9007199254740999, 100),
      ('past53', 9007199254740999, NULL,             NULL),
      ('cancel', 100,              10,               9007199254740993),
      ('cancel', 200,              20,               1),
      ('cancel', 100,              10,               -9007199254740993),
      ('zero_w', 42,               7,                9007199254740993),
      ('zero_w', 40,               7,                -9007199254740993),
      ('all_null', NULL,           NULL,             NULL)`);

    const big64 = tableRef(dbName, "big64", {
      g: t.String,
      x: t.Nullable(t.Int64),
      y: t.Nullable(t.Int64),
      w: t.Nullable(t.Int64),
    });
    const qBig = big64.groupBy("g").agg((r) => ({
      v0: exact.var(r.x, { ddof: 0 }),
      v1: exact.var(r.x, { ddof: 1 }),
      s1: exact.std(r.x, { ddof: 1 }),
      c1: exact.cov(r.x, r.y, { ddof: 1 }),
      wa: exact.wavg(r.x, r.w),
    })).sortBy("g");
    const byG = new Map(db.run(qBig).map((r) => [String(r["g"]), r]));

    // past53: x has 4 non-nulls [2^53, 2^53+1, 2^53+2, 2^53+7]; joint (x,y) and (x,w) have 3 non-nulls!
    const p53 = byG.get("past53")!;
    const p53X: (bigint | null)[] = [9007199254740992n, 9007199254740993n, 9007199254740994n, null, 9007199254740999n];
    const p53XY: (readonly [bigint | null, bigint | null])[] = [
      [9007199254740992n, 9007199254740992n],
      [9007199254740993n, 9007199254740995n],
      [9007199254740994n, 9007199254740998n],
      [null, 9007199254740999n],
      [9007199254740999n, null],
    ];
    const p53XW: (readonly [bigint | null, bigint | null])[] = [
      [9007199254740992n, 1n],
      [9007199254740993n, 1n],
      [9007199254740994n, 1n],
      [null, 100n],
      [9007199254740999n, null],
    ];
    sameFloat(p53["v0"], oracleVar(p53X, 0), "past53 var0");
    sameFloat(p53["v1"], oracleVar(p53X, 1), "past53 var1");
    sameFloat(p53["s1"], Math.sqrt(oracleVar(p53X, 1)!), "past53 std1");
    sameFloat(p53["c1"], oracleCov(p53XY, 1), "past53 cov1");
    assert.equal(parseEngineFloat(p53["c1"]), 3, "exact sample cov of [0,1,2] and [0,3,6] past 2^53 is 3");
    sameFloat(p53["wa"], oracleWavg(p53XW), "past53 wavg");

    // cancel: weights [2^53+1, 1, -(2^53+1)] sum to exact 1, numerator = 200 -> exact wavg = 200 (Float64 loses the 1 and gives -Inf/NaN!).
    const cancel = byG.get("cancel")!;
    assert.equal(parseEngineFloat(cancel["wa"]), 200);

    // zero_w: positive numerator (2 * (2^53+1)) / 0 -> +Infinity.
    const zeroW = byG.get("zero_w")!;
    assert.equal(parseEngineFloat(zeroW["wa"]), Number.POSITIVE_INFINITY);

    // all_null: every exact stat is NULL (S4).
    const allNull = byG.get("all_null")!;
    assert.deepEqual([allNull["v0"], allNull["v1"], allNull["s1"], allNull["c1"], allNull["wa"]], [null, null, null, null, null]);

    // 3. UInt64 near 2^64 - 1 (maximum 64-bit unsigned integer values).
    db.exec(`CREATE TABLE ${dbName}.u64_top (x UInt64, y UInt64, w UInt64) ENGINE = Memory`);
    db.exec(`INSERT INTO ${dbName}.u64_top VALUES
      (18446744073709551615, 18446744073709551615, 18446744073709551615),
      (18446744073709551614, 18446744073709551613, 18446744073709551615),
      (18446744073709551613, 18446744073709551611, 18446744073709551615)`);

    const u64 = tableRef(dbName, "u64_top", { x: t.UInt64, y: t.UInt64, w: t.UInt64 });
    const uRow = db.run(
      u64.agg((r) => ({
        v1: exact.var(r.x),
        s1: exact.std(r.x),
        c1: exact.cov(r.x, r.y),
        wa: exact.wavg(r.x, r.w),
      })),
    )[0]!;
    assert.equal(parseEngineFloat(uRow["v1"]), 1, "exact sample var of [2^64-1, 2^64-2, 2^64-3] is 1");
    assert.equal(parseEngineFloat(uRow["s1"]), 1);
    assert.equal(parseEngineFloat(uRow["c1"]), 2, "exact sample cov of step-1 and step-2 sequences at UInt64 max is 2");
    sameFloat(
      uRow["wa"],
      oracleWavg([
        [18446744073709551615n, 18446744073709551615n],
        [18446744073709551614n, 18446744073709551615n],
        [18446744073709551613n, 18446744073709551615n],
      ]),
      "u64_top wavg",
    );

    // 4. Empty table -> every exact stat is NULL (S4).
    const emptyRow = db.run(
      u64.filter((r) => r.x.eq(0)).agg((r) => ({
        v0: exact.var(r.x, { ddof: 0 }),
        v1: exact.var(r.x, { ddof: 1 }),
        s1: exact.std(r.x),
        c1: exact.cov(r.x, r.y),
        wa: exact.wavg(r.x, r.w),
      })),
    )[0]!;
    assert.deepEqual([emptyRow["v0"], emptyRow["v1"], emptyRow["s1"], emptyRow["c1"], emptyRow["wa"]], [null, null, null, null, null]);
  } finally {
    db.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});
