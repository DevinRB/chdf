// Join binding and SQL compilation (issue #33; spec S6-S9, §8.1, §8.4; decisions/0050).
//
//   - S7: joins without right-side uniqueness evidence emit A-FANOUT, and SQL never emits ANY.
//   - §8.4, §8.1: unique right-side join keys prevent left-side row duplication, preserving left key sets,
//     additive measures, and tieBreakSeq.
//   - S9: output column names and right-side collision suffixes match SQL.
//   - Unsupported join forms fail with E-CAPABILITY in pass 1.
//
// Live SQL execution is tested in test/engine.test.ts and differential tests in test/reference.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Roles, TableRoles, TypeSpec } from "../spec/contracts.ts";
import { ChdfError, count, law, t, tableRef } from "../src/index.ts";
import { tablesOf } from "./roles.ts";

const NONE: TableRoles = { inferred: {}, annotated: {} };
const tables = (trades: Roles = {}, quotes: Roles = {}): { trades: any; quotes: any } => tablesOf({ trades: { inferred: {}, annotated: trades }, quotes: { inferred: {}, annotated: quotes } }) as never;
const fanout = (frame: { advise(): readonly { code: string; message: string }[] }): string[] => frame.advise().filter((one) => one.code === "A-FANOUT").map((one) => one.message);
function refusal(run: () => unknown): ChdfError | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, String(error));
    return error;
  }
  return undefined;
}

test("S7 [fixture]: inner and left joins raise A-FANOUT without right-side uniqueness evidence, semi/anti joins never raise it, and SQL always uses ALL rather than ANY", () => {
  const { trades, quotes } = tables();
  // Nothing says sym tells the quotes apart: a trade can be there once for each quote of its symbol.
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", suffix: "_q" })), ["Right-side join keys sym have no uniqueness evidence, so left-side rows may be duplicated on fan-out (S7)."]);
  assert.equal(trades.join(quotes, { on: "sym", suffix: "_q" }).advise().find((one: { code: string }) => one.code === "A-FANOUT").suggestion, "Declare the join's expected cardinality with expect, or provide uniqueness evidence for the right side's join keys.");
  assert.equal(fanout(trades.join(quotes, { on: "sym", how: "left", suffix: "_q" })).length, 1);
  // A stated 1:m says the left side's keys are unique, and nothing of the right side's; so does m:m, which is the default.
  assert.equal(fanout(trades.join(quotes, { on: "sym", expect: "1:m", suffix: "_q" })).length, 1);
  assert.equal(fanout(trades.join(quotes, { on: "sym", expect: "m:m", suffix: "_q" })).length, 1);
  // A semi or an anti join repeats no row, and is not advised (decision 0051).
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", how: "semi" })), []);
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", how: "anti" })), []);
  // Evidence, each kind (§8.4): stated, proved by a grouping on the keys or a distinct beneath, a law of the right side, and its roles.
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" })), []);
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", expect: "1:1", suffix: "_q" })), []);
  assert.deepEqual(fanout(trades.join(quotes.groupBy("sym").agg(() => ({ n: count() })), { on: "sym" })), []);
  assert.deepEqual(fanout(trades.join(quotes.select("sym").distinct(), { on: "sym" })), []);
  assert.deepEqual(fanout(trades.join(quotes.expect(law.unique("sym"), { assume: true }), { on: "sym", suffix: "_q" })), []);
  // A key set the right side proves of more columns than the join's keys is no evidence for them.
  assert.equal(fanout(trades.join(quotes.groupBy(["sym", "src"]).agg(() => ({ n: count() })), { on: "sym" })).length, 1);
  const unique = tables({}, { entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).quotes;
  assert.deepEqual(fanout(tables().trades.join(unique, { on: ["sym", "ts"], suffix: "_q" })), []);
  assert.equal(fanout(tables().trades.join(unique, { on: "sym", suffix: "_q" })).length, 1);
  // A validation checks the right side's keys, whatever the join expects (§8.4).
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", validate: true, suffix: "_q" })), []);
  // NULL-safe, only what the algebra proves counts: it takes NULL as one value (S5), where an assumption says nothing of NULLs.
  assert.equal(fanout(trades.join(quotes.expect(law.unique("sym"), { assume: true }), { on: "sym", nullsEqual: true, suffix: "_q" })).length, 1);
  assert.deepEqual(fanout(trades.join(quotes.groupBy("sym").agg(() => ({ n: count() })), { on: "sym", nullsEqual: true })), []);
  // An inferred role is never evidence (§8.5).
  const inferred = tablesOf({ trades: NONE, quotes: { inferred: { entityKeys: ["sym"], eventTime: "ts" }, annotated: { uniqueOrder: true } } }).quotes as any;
  assert.equal(fanout(tables().trades.join(inferred, { on: ["sym", "ts"], suffix: "_q" })).length, 1);
  // Every join is written ALL, whatever join_default_strictness says: none is ANY (S7).
  for (const how of ["inner", "left", "semi", "anti"] as const) {
    const { sql } = trades.join(quotes, { on: "sym", how, suffix: "_q" }).sql();
    assert.match(sql, / ALL (INNER|LEFT) JOIN /, how);
    assert.doesNotMatch(sql, /\bANY\b|\bSEMI\b|\bANTI\b/, how);
  }
});

test("§8.4 [fixture]: a join with unique right-side keys preserves left-side uniqueness at the weaker of the two evidence levels", () => {
  const { trades, quotes } = tables();
  const left = trades.groupBy("sym").agg(() => ({ n: count() }));
  const byKey = quotes.groupBy("sym").agg(() => ({ m: count() }));
  const verdict = (frame: { ledger(): { laws: readonly { verdict: string }[] } }): string | undefined => frame.ledger().laws[0]?.verdict;
  // Both proved: the law is proved.
  assert.equal(verdict(left.join(byKey, { on: "sym", how: "left" }).expect(law.unique("sym"))), "proved");
  // Without evidence on the right a row of the left can be there twice, and the law is not proved.
  assert.equal(refusal(() => left.join(quotes, { on: "sym", suffix: "_q" }).expect(law.unique("sym")).ledger())?.code, "E-LAW");
  // The right side's roles are evidence, assumed: the law stated with { assume: true } stands, and the ledger says what it relied on.
  const ordered = tables({}, { entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).quotes;
  const joined = left.join(ordered.select("sym", "ts", "bid"), { on: ["sym"], how: "left" });
  assert.equal(refusal(() => joined.expect(law.unique("sym")).ledger())?.code, "E-LAW");
  const keyed = tables().trades.groupBy(["sym", "ts"]).agg(() => ({ n: count() })).join(ordered.select("sym", "ts", "bid"), { on: ["sym", "ts"], how: "left" });
  // Proved on the left, assumed on the right: not proved, so the law stands only as an assumption.
  assert.equal(refusal(() => keyed.expect(law.unique("sym", "ts")).ledger())?.code, "E-LAW");
  const ledger = keyed.expect(law.unique("sym", "ts"), { assume: true }).ledger();
  assert.equal(ledger.laws[0].verdict, "assumed");
  assert.ok(ledger.entries.some((entry: { source: string; what: string }) => entry.source === "uniqueOrder" && /assumes rows are unique on entityKeys "sym" and eventTime "ts"/.test(entry.what)), JSON.stringify(ledger.entries));
});

test("§8.1 [fixture]: a join with unique right-side keys preserves left-side additive measures and tieBreakSeq unless nullsEqual allows NULL fanout", () => {
  const declared: Roles = { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", measures: [["qty", { kind: "additive" }]] };
  const { trades } = tables(declared);
  const plain = tables(declared).quotes;
  const unique = tables(declared, { entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).quotes;
  // Without evidence: the left side can repeat, so qty no longer adds up, and seq no longer tells rows apart.
  const repeated = trades.join(plain, { on: ["sym", "ts"], suffix: "_q" }).roles();
  assert.deepEqual([repeated.roles.measures ?? [], repeated.roles.tieBreakSeq], [[], undefined]);
  // With it: each left row meets one right row at most, whether the right side's roles say so, it proves it, or the join validates it.
  const once = trades.join(unique, { on: ["sym", "ts"], suffix: "_q" }).roles();
  assert.deepEqual([once.roles.measures, once.roles.tieBreakSeq], [[["qty", { kind: "additive" }]], "seq"]);
  const grouped = trades.join(plain.groupBy(["sym", "ts"]).agg(() => ({ n: count() })), { on: ["sym", "ts"] }).roles();
  assert.deepEqual([grouped.roles.measures, grouped.roles.tieBreakSeq], [[["qty", { kind: "additive" }]], "seq"]);
  const validated = trades.join(plain, { on: ["sym", "ts"], validate: true, suffix: "_q" }).roles();
  assert.deepEqual([validated.roles.measures, validated.roles.tieBreakSeq], [[["qty", { kind: "additive" }]], "seq"]);
  // NULL-safe, the right side's roles say nothing of its NULL keys, every one of which meets every NULL key of the left.
  const nullSafe = trades.join(unique, { on: ["sym", "ts"], nullsEqual: true, suffix: "_q" }).roles();
  assert.deepEqual([nullSafe.roles.measures ?? [], nullSafe.roles.tieBreakSeq], [[], undefined]);
});

test("S9 [fixture]: join keys output once using left-side names and colliding non-key right-side columns take the configured suffix", () => {
  const l = tableRef("db", "l", { k: t.UInt32, a: t.String, b: t.Float64 });
  const r = tableRef("db", "r", { k: t.UInt32, a: t.String, c: t.Nullable(t.UInt8) });
  assert.deepEqual(Object.keys(l.join(r, { on: "k" }).c), ["k", "a", "b", "a_right", "c"]);
  assert.match(l.join(r, { on: "k", how: "left", suffix: "_r" }).sql().sql, /^SELECT _chdf_\d+\.`_chdf_l0` AS `k`, _chdf_\d+\.`_chdf_l1` AS `a`, _chdf_\d+\.`_chdf_l2` AS `b`, if\(_chdf_\d+\.`_chdf_seen` = 1, _chdf_\d+\.`_chdf_r1`, NULL\) AS `a_r`, if\(_chdf_\d+\.`_chdf_seen` = 1, _chdf_\d+\.`_chdf_r2`, NULL\) AS `c` FROM /);
});

test("S6, S27 [fixture]: unsupported join key pairs and right-side composites fail with E-CAPABILITY in pass 1 without emitting SQL", () => {
  const l = tableRef("db", "l", { k: t.UInt32, s: t.Int128, d: t.Decimal(76, 2), x: t.UInt8, fx: t.String, e: t.Enum("open", "paid"), ip: t.IPv4 });
  const r = tableRef("db", "r", { k: t.UInt64, s: t.Float64, d: t.Decimal(9, 4), y: t.UInt8, fx: t.FixedString(3), e: t.Enum("paid", "open"), ip: t.IPv6 });
  const message = (run: () => unknown): string | undefined => refusal(run)?.message;
  // Two-sided where on left, semi, anti, and full joins now lowers via single-pass windows (decision 0094).
  for (const how of ["left", "semi", "anti", "full"] as const) {
    const sql = l.join(r, { on: "k", how, where: (ll: any, rr: any) => ll.x.lt(rr.y) }).sql().sql;
    assert.match(sql, /row_number\(\) OVER \(\)/, how);
    assert.doesNotMatch(sql, /\bFULL\b|\bANY\b/, how);
    if (how !== "semi") assert.match(sql, /max\([^)]+\) OVER \(PARTITION BY /, how);
  }
  // A11c / #222 join key pairs now compile cleanly: Int128/Float64, String/FixedString, Enum/Enum, IPv4/IPv6.
  for (const key of ["s", "fx", "e", "ip"] as const) {
    assert.match(l.join(r, { on: key }).sql().sql, / ALL INNER JOIN /, key);
  }
  // Permanently refused key pairs (decision 0094): Decimal256 mixed scale, Array/Map/Tuple keys, UInt256 with signed int.
  assert.match(message(() => l.join(r, { on: "d" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "d", which is Decimal\(76, 2\) on the left and Decimal\(9, 4\) on the right/);
  const listed = tableRef("db", "a", { k: t.Array(t.Float64) });
  assert.match(message(() => listed.join(listed, { on: "k" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "k", which is Array\(Float64\) is specified but not implemented yet\. A server joins an array/);
  // Array, Map, Tuple, and JSON columns stay non-nullable with ClickHouse empty/type-default values on outer joins (S8, decision 0178).
  const arrays = tableRef("db", "r", { k: t.UInt32, tags: t.Array(t.String), m: t.Map(t.String, t.UInt8) });
  assert.match(l.join(arrays, { on: "k", how: "left" }).sql().sql, /defaultValueOfTypeName\('Array\(String\)'\).*defaultValueOfTypeName\('Map\(String, UInt8\)'\)/);
  assert.match(l.join(arrays.select("k"), { on: "k", how: "left" }).sql().sql, / ALL LEFT JOIN /);
  assert.match(l.join(arrays, { on: "k" }).sql().sql, / ALL INNER JOIN /);
  // A validation emits a duplicate-count check query on the right side's join keys (W4).
  const validatedSql = l.join(r, { on: "k", validate: true }).sql();
  assert.equal(validatedSql.checks.length, 1);
  assert.deepEqual(validatedSql.checks[0]!.law, { kind: "unique", keys: ["k"] });
  assert.match(validatedSql.checks[0]!.sql, /GROUP BY _chdf_chk\.`k` HAVING count\(\) > 1 LIMIT 1/);
  // An unsigned integer of 256 bits has no type with a signed one.
  assert.match(message(() => tableRef("db", "a", { k: t.UInt256 }).join(tableRef("db", "b", { k: t.Int8 }), { on: "k" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "k", which is UInt256 on the left and Int8 on the right/);
  // J4 full join: Array/Map/Tuple/JSON succeed with empty defaults; opaque stays refused; Int64+Float64 key and knownAt: "later" stay refused.
  assert.match(arrays.join(l, { on: "k", how: "full" }).sql().sql, /defaultValueOfTypeName\('Array\(String\)'\)/);
  assert.match(l.join(arrays, { on: "k", how: "full" }).sql().sql, /defaultValueOfTypeName\('Array\(String\)'\)/);
  const opaqueSide = tableRef("db", "op", { k: t.UInt32, state: t.opaque("AggregateFunction(uniq, String)") });
  assert.match(message(() => l.join(opaqueSide, { on: "k", how: "left" }).sql())!, /^E-CAPABILITY: Compiling a left join that carries AggregateFunction\(uniq, String\) from its right side/);
  assert.match(message(() => opaqueSide.join(l, { on: "k", how: "full" }).sql())!, /^E-CAPABILITY: Compiling a full join that carries AggregateFunction\(uniq, String\) from its left side/);
  const opaqueAsofL = tableRef("db", "ol", { k: t.UInt32, ts: t.DateTime("UTC") });
  const opaqueAsofR = tableRef("db", "oa", { k: t.UInt32, ts: t.DateTime("UTC"), state: t.opaque("AggregateFunction(uniq, String)") });
  assert.match(message(() => opaqueAsofL.asofJoin(opaqueAsofR, { on: "k", time: ["ts", "ts"], tieBreak: "unique" }).sql())!, /^E-CAPABILITY: Compiling a left as-of join that carries AggregateFunction\(uniq, String\)/);
  assert.match(message(() => tableRef("db", "a", { k: t.Int64 }).join(tableRef("db", "b", { k: t.Float64 }), { on: "k", how: "full" }).sql())!, /^E-CAPABILITY: .*full join/);
  assert.match(message(() => l.join(r, { on: "k", how: "full", knownAt: "later" }).sql())!, /^E-ROLE: /);
});

test("V1, J4, S1, S7, §8.4 [fixture]: limitBy(1) proves uniqueness on by, unordered limit/limitBy raises A-NONUNIQUE-ORDER, and full join proves key uniqueness when both sides are unique", () => {
  const { trades, quotes } = tables({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });
  const nonUnique = (frame: { advise(): readonly { code: string }[] }) => frame.advise().filter((a) => a.code === "A-NONUNIQUE-ORDER");
  // Unordered or partially ordered limit / limitBy raises A-NONUNIQUE-ORDER; total order suppresses it.
  assert.equal(nonUnique(trades.limit(5)).length, 1);
  assert.equal(nonUnique(trades.sortBy("ts").limit(5)).length, 1);
  assert.equal(nonUnique(trades.sortBy("sym", "ts", "seq").limit(5)).length, 0);
  assert.equal(nonUnique(trades.limitBy(2, { by: "sym" })).length, 1);
  assert.equal(nonUnique(trades.sortBy("ts").limitBy(2, { by: "sym" })).length, 1);
  assert.equal(nonUnique(trades.sortBy("ts", "seq").limitBy(2, { by: "sym" })).length, 0);
  // limitBy(1, { by }) proves uniqueness on `by`; limitBy(2) does not.
  assert.equal(trades.sortBy("ts", "seq").limitBy(1, { by: "sym" }).expect(law.unique("sym")).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => trades.sortBy("ts", "seq").limitBy(2, { by: "sym" }).expect(law.unique("sym")).ledger())?.code, "E-LAW");
  // Full join: raises A-FANOUT unless both sides have uniqueness evidence (or expect: "1:1"); proves uniqueness on `on` when both sides prove it.
  const scalarTrades = trades.drop("tags");
  const uLeft = trades.groupBy("sym").agg(() => ({ n: count() }));
  const uRight = quotes.groupBy("sym").agg(() => ({ m: count() }));
  assert.equal(fanout(scalarTrades.join(quotes, { on: "sym", how: "full", suffix: "_q" })).length, 1);
  assert.equal(fanout(scalarTrades.join(uRight, { on: "sym", how: "full" })).length, 1);
  assert.equal(fanout(uLeft.join(quotes, { on: "sym", how: "full" })).length, 1);
  assert.equal(fanout(uLeft.join(uRight, { on: "sym", how: "full" })).length, 0);
  assert.equal(uLeft.join(uRight, { on: "sym", how: "full" }).expect(law.unique("sym")).ledger().laws[0]?.verdict, "proved");
  // Full join SQL uses CTEs + ALL LEFT JOIN + UNION ALL, never FULL JOIN or ANY.
  const fullSql = uLeft.join(uRight, { on: "sym", how: "full" }).sql().sql;
  assert.match(fullSql, /\bWITH _chdf_fl\d+ AS \(/);
  assert.match(fullSql, /\bALL LEFT JOIN\b.*\bUNION ALL\b.*\bALL LEFT JOIN\b/);
  assert.doesNotMatch(fullSql, /\bFULL\b|\bANY\b/);
});

/**
 * The ON of a join's SQL with each column a side computes for it (`_chdf_lk0`…) written out where ON reads it, and each side's key
 * as l or r: what the server compares, wherever it is computed.
 */
function written(sql: string): string {
  let text = / ON (.*)$/.exec(sql)![1]!;
  for (const [, name] of text.matchAll(/_chdf_\d+\.`(_chdf_[lr]k\d+)`/g)) {
    // The expression a side's SELECT names so: back from its alias to the comma or the SELECT that begins it, outside any bracket.
    const end = sql.indexOf(` AS \`${name}\``);
    let depth = 0;
    let at = end - 1;
    for (; at >= 0; at--) {
      const c = sql[at]!;
      if (c === ")") depth++;
      else if (c === "(") depth--;
      if (depth === 0 && (sql.startsWith(", ", at - 1) || sql.startsWith("SELECT ", at - 6))) break;
    }
    text = text.replace(new RegExp(`_chdf_\\d+\\.\`${name}\``), sql.slice(at + 1, end).trim());
  }
  return text.replace(/_chdf_\d+\.`_chdf_([lr])0`/g, "$1").replace(/_chdf_0\.`k`/g, "l").replace(/_chdf_1\.`k`/g, "r");
}

test("S6, S27 [fixture]: mixed-type join keys normalize to a shared representation whose equality matches eq()", () => {
  const on = (left: TypeSpec<any, boolean>, right: TypeSpec<any, boolean>, nullsEqual = false): string => written(tableRef("db", "l", { k: left }).join(tableRef("db", "r", { k: right }), { on: "k", nullsEqual }).sql().sql);
  // Two integers, each brought to one type that holds both.
  assert.equal(on(t.UInt32, t.UInt64), "(toUInt64(l) = r)");
  assert.equal(on(t.UInt64, t.Int8), "(toInt128(l) = toInt128(r))");
  // A float as the integer it is, and NULL where it is none: NaN, an infinity, a fraction, past the type.
  assert.equal(on(t.Int64, t.Float64), "(l = accurateCastOrNull(r, 'Int64'))");
  assert.equal(on(t.Float32, t.UInt8), "(accurateCastOrNull(l, 'UInt8') = r)");
  // A decimal as the integer it is, in a type that holds both, where it is a whole number.
  assert.equal(on(t.Decimal(9, 2), t.Int64), "(if(trunc(l) = l, toInt64(l), NULL) = r)");
  assert.equal(on(t.UInt64, t.Decimal(18, 4)), "(toInt128(l) = if(trunc(r) = r, toInt128(r), NULL))");
  // Decimals of other places, each of at most 38 digits, as decimals of 76 at the more places of the two.
  assert.equal(on(t.Decimal(9, 2), t.Decimal(38, 10)), "(toDecimal256(l, toUInt8(10)) = toDecimal256(r, toUInt8(10)))");
  // An Enum by its label, two Enums by label, String/FixedString & Enum/FixedString with trailing NUL trimmed, IPv4 as IPv6, a Date as a Date32, and a time at the finer precision.
  assert.equal(on(t.Enum("open", "paid"), t.String), "(toString(l) = r)");
  assert.equal(on(t.Enum("open", "paid"), t.Enum("paid", "open")), "(toString(l) = toString(r))");
  assert.equal(on(t.Enum("open", "paid"), t.FixedString(4)), "(trimRight(toString(l), char(0)) = toString(r))");
  assert.equal(on(t.String, t.FixedString(3)), "(trimRight(l, char(0)) = toString(r))");
  assert.equal(on(t.FixedString(3), t.FixedString(5)), "(toString(l) = toString(r))");
  assert.equal(on(t.IPv4, t.IPv6), "(toIPv6(l) = r)");
  assert.match(on(t.Int128, t.Float64), /^\(l = arrayMap\(_chdf_x -> arrayMap\(_chdf_u -> .*, \[toFloat64\(r\)\]\)\[1\]\)$/);
  assert.equal(on(t.Date32, t.Date), "(l = toDate32(r))");
  assert.equal(on(t.DateTime("UTC"), t.DateTime64(6, "Asia/Tokyo")), "(toDecimal128(toUInt32(l), toUInt8(6)) = toDecimal128(r, toUInt8(6)))");
  assert.equal(on(t.DateTime64(0, "UTC"), t.DateTime("Asia/Tokyo")), "(toDecimal128(l, toUInt8(0)) = toDecimal128(toUInt32(r), toUInt8(0)))");
  // NULL-safe, one more key tells a value that meets nothing from NULL: 1 for a value or NULL, 0 and 2 for one that meets nothing on
  // the left and the right. A side that has none reads its column of 1s.
  assert.equal(on(t.Float64, t.Float64, true), "isNotDistinctFrom(if(isNaN(l), NULL, l + 0), if(isNaN(r), NULL, r + 0)) AND (if(isNaN(l), 0, 1) = if(isNaN(r), 2, 1))");
  assert.match(on(t.Int32, t.Float64, true), /^isNotDistinctFrom\(l, accurateCastOrNull\(r, 'Int32'\)\) AND \(_chdf_\d+\.`_chdf_seen` = if\(\(isNotNull\(r\) AND isNull\(accurateCastOrNull\(r, 'Int32'\)\)\), 2, 1\)\)$/);
  assert.match(on(t.Decimal(9, 2), t.Int32, true), /^isNotDistinctFrom\(if\(trunc\(l\) = l, toInt32\(l\), NULL\), r\) AND \(if\(\(trunc\(l\) != l\), 0, 1\) = _chdf_\d+\.`_chdf_seen`\)$/);
  // A key of one type with nothing that meets nothing takes no more.
  assert.equal(on(t.Int32, t.Int32, true), "isNotDistinctFrom(l, r)");
});

test("S6 [fixture]: left-side where predicates on left/semi/anti joins lower to an extra join key while right-side predicates filter the right input", () => {
  const l = tableRef("db", "l", { k: t.UInt32, x: t.Nullable(t.UInt8) });
  const r = tableRef("db", "r", { k: t.UInt32, y: t.UInt8 });
  for (const how of ["left", "semi", "anti"] as const) {
    const { sql } = l.join(r, { on: "k", how, where: (ll: any, rr: any) => [ll.x.gt(1), rr.y.lt(5)] }).sql();
    assert.match(written(sql), /^\(l = r\) AND \(toUInt8\(ifNull\(\(_chdf_0\.`x` > \{_chdf_p\d:UInt8\}\), 0\)\) = _chdf_\d+\.`_chdf_seen`\)( WHERE .*)?$/, how);
    assert.match(sql, /WHERE \(_chdf_\d+\.`y` < \{_chdf_p\d:UInt8\}\)/, how);
  }
});

test("S7 [fixture]: (decision 0194, #594) validate: true checks right for m:1/m:m, left for 1:m, and both sides for 1:1 (including mapped keys, A-FANOUT, roles, and canSemi)", () => {
  const customers = tableRef("db", "customers", { cid: t.UInt32, credit: t.Float64 }).withRoles({ measures: [["credit", { kind: "additive" }]] });
  const ord = tableRef("db", "ord", { oid: t.UInt32, cid: t.UInt32, amt: t.Float64 }).withRoles({ measures: [["amt", { kind: "additive" }]] });
  const ordMapped = tableRef("db", "ord_mapped", { oid: t.UInt32, cust_id: t.UInt32, amt: t.Float64 });

  // m:1 and m:m (default): check right only, suppress A-FANOUT, keep left additive role / drop right additive role.
  for (const expect of ["m:1", "m:m"] as const) {
    const j = ord.join(customers, { on: "cid", expect, validate: true });
    const compiled = j.sql();
    assert.equal(compiled.checks.length, 1, expect);
    assert.match(compiled.checks[0]!.sql, /`db`\.`customers`/, expect);
    assert.doesNotMatch(compiled.checks[0]!.sql, /`db`\.`ord`/, expect);
    assert.deepEqual(fanout(j), [], expect);
    assert.deepEqual(j.roles().roles.measures, [["amt", { kind: "additive" }]], expect);
  }

  // 1:m: check left only, emit A-FANOUT when right lacks uniqueness evidence, drop left additive role / keep right additive role.
  const oneToMany = customers.join(ord, { on: "cid", expect: "1:m", validate: true });
  const oneToManySql = oneToMany.sql();
  assert.equal(oneToManySql.checks.length, 1);
  assert.match(oneToManySql.checks[0]!.sql, /`db`\.`customers`/);
  assert.doesNotMatch(oneToManySql.checks[0]!.sql, /`db`\.`ord`/);
  assert.equal(fanout(oneToMany).length, 1);
  assert.deepEqual(oneToMany.roles().roles.measures, [["amt", { kind: "additive" }]]);
  // When right already has uniqueness evidence, 1:m suppresses A-FANOUT while still validating left.
  const oneToManyUniqueRight = customers.join(ord.groupBy("cid").agg((r) => ({ amt: r.amt.sum() })), { on: "cid", expect: "1:m", validate: true });
  assert.deepEqual(fanout(oneToManyUniqueRight), []);
  assert.equal(oneToManyUniqueRight.sql().checks.length, 1);
  assert.match(oneToManyUniqueRight.sql().checks[0]!.sql, /`db`\.`customers`/);

  // 1:1: check both left and right, suppress A-FANOUT, keep both left and right additive roles.
  const oneToOne = customers.join(ord, { on: "cid", expect: "1:1", validate: true });
  const oneToOneSql = oneToOne.sql();
  assert.equal(oneToOneSql.checks.length, 2);
  assert.match(oneToOneSql.checks[0]!.sql, /`db`\.`customers`/);
  assert.match(oneToOneSql.checks[1]!.sql, /`db`\.`ord`/);
  assert.deepEqual(fanout(oneToOne), []);
  assert.deepEqual(oneToOne.roles().roles.measures, [
    ["credit", { kind: "additive" }],
    ["amt", { kind: "additive" }],
  ]);

  // Mapped keys: left check uses left key name, right check uses renamed right key over original right column.
  const mappedOneToOne = customers.join(ordMapped, { on: { cid: "cust_id" }, expect: "1:1", validate: true }).sql();
  assert.equal(mappedOneToOne.checks.length, 2);
  assert.match(mappedOneToOne.checks[0]!.sql, /`db`\.`customers`/);
  assert.match(mappedOneToOne.checks[0]!.sql, /GROUP BY _chdf_chk\.`cid` HAVING count\(\) > 1 LIMIT 1/);
  assert.match(mappedOneToOne.checks[1]!.sql, /`db`\.`ord_mapped`/);
  assert.match(mappedOneToOne.checks[1]!.sql, /`cust_id` AS `cid`/);
  assert.match(mappedOneToOne.checks[1]!.sql, /GROUP BY _chdf_chk\.`cid` HAVING count\(\) > 1 LIMIT 1/);

  // canSemi rewrite: inner 1:m validate: true must NOT rewrite to semi join when right side lacks uniqueness evidence.
  // (semi joins lower to ALL INNER JOIN (SELECT DISTINCT ...); plain inner joins have no SELECT DISTINCT.)
  const plainL = tableRef("db", "pl", { cid: t.UInt32, x: t.UInt32 });
  const plainR = tableRef("db", "pr", { cid: t.UInt32, y: t.UInt32 });
  const semiCheck1m = plainL.join(plainR, { on: "cid", how: "inner", expect: "1:m", validate: true }).select("cid", "x").sql();
  assert.match(semiCheck1m.sql, / ALL INNER JOIN /);
  assert.doesNotMatch(semiCheck1m.sql, /SELECT DISTINCT/);
  assert.equal(semiCheck1m.checks.length, 1);
  assert.match(semiCheck1m.checks[0]!.sql, /`db`\.`pl`/);
  const semiCheck11 = plainL.join(plainR, { on: "cid", how: "inner", expect: "1:1", validate: true }).select("cid", "x").sql();
  assert.match(semiCheck11.sql, / ALL INNER JOIN \(SELECT DISTINCT /);
  assert.equal(semiCheck11.checks.length, 2);
});

test("S7 [fixture]: (decision 0200, #601) compiled checks carry frozen join side/keys only for join validate: true", () => {
  const customers = tableRef("db", "customers", { cid: t.UInt32, credit: t.Float64 });
  const ord = tableRef("db", "ord", { oid: t.UInt32, cid: t.UInt32, amt: t.Float64 });
  const ordMapped = tableRef("db", "ord_mapped", { oid: t.UInt32, cust_id: t.UInt32, amt: t.Float64 });

  // m:1 and m:m: right side only.
  for (const expect of ["m:1", "m:m"] as const) {
    const chk = ord.join(customers, { on: "cid", expect, validate: true }).sql().checks[0]!;
    assert.deepEqual(chk.join, { side: "right", keys: ["cid"] });
    assert.ok(Object.isFrozen(chk.join) && Object.isFrozen(chk.join!.keys));
  }

  // 1:m: left side only.
  const leftChk = customers.join(ord, { on: "cid", expect: "1:m", validate: true }).sql().checks[0]!;
  assert.deepEqual(leftChk.join, { side: "left", keys: ["cid"] });

  // 1:1: both left and right sides.
  const both = customers.join(ord, { on: "cid", expect: "1:1", validate: true }).sql().checks;
  assert.deepEqual(both.map((c) => c.join), [
    { side: "left", keys: ["cid"] },
    { side: "right", keys: ["cid"] },
  ]);

  // Mapped keys: records the normalized join key name used in GROUP BY.
  const mapped = customers.join(ordMapped, { on: { cid: "cust_id" }, expect: "1:1", validate: true }).sql().checks;
  assert.deepEqual(mapped.map((c) => c.join), [
    { side: "left", keys: ["cid"] },
    { side: "right", keys: ["cid"] },
  ]);

  // Composite join keys preserve order.
  const cL = tableRef("db", "cl", { a: t.UInt32, b: t.UInt32 });
  const cR = tableRef("db", "cr", { a: t.UInt32, b: t.UInt32 });
  const comp = cL.join(cR, { on: ["a", "b"], expect: "m:1", validate: true }).sql().checks[0]!;
  assert.deepEqual(comp.join, { side: "right", keys: ["a", "b"] });

  // Non-join expect(..., { check: true }) omits `join`.
  const expChk = ord.expect(law.unique("oid"), { check: true }).sql().checks[0]!;
  assert.equal("join" in expChk, false);
});

test("S7 [fixture]: A-FANOUT detects left-side fan-out on full joins and unvalidated 1:m joins (#624)", () => {
  const { trades, quotes } = tables();
  const uLeft = trades.groupBy("sym").agg(() => ({ n: count() }));
  const uRight = quotes.groupBy("sym").agg(() => ({ m: count() }));
  const roleLeft = tables({ entityKeys: ["sym"], uniqueKeys: true }).trades;

  // Full join with unique right but non-unique left emits left-side A-FANOUT.
  const fullLeftFanout = fanout(trades.fullJoin(uRight, { on: "sym" }));
  assert.equal(fullLeftFanout.length, 1);
  assert.match(fullLeftFanout[0]!, /Left-side join keys sym/);

  // Full join with expect: "m:1" still emits left-side A-FANOUT when left lacks uniqueness evidence.
  const fullM1 = fanout(trades.fullJoin(quotes, { on: "sym", expect: "m:1", suffix: "_q" }));
  assert.equal(fullM1.length, 1);
  assert.match(fullM1[0]!, /Left-side join keys sym/);
  // When left has uniqueness evidence (proved or annotated uniqueKeys), full m:1 is silent.
  assert.deepEqual(fanout(uLeft.fullJoin(quotes, { on: "sym", expect: "m:1" })), []);
  assert.deepEqual(fanout(roleLeft.fullJoin(quotes, { on: "sym", expect: "m:1", suffix: "_q" })), []);

  // Full join with neither side unique emits a single combined A-FANOUT mentioning both sides.
  const fullBoth = fanout(trades.fullJoin(quotes, { on: "sym", suffix: "_q" }));
  assert.equal(fullBoth.length, 1);
  assert.match(fullBoth[0]!, /either side/);

  // Full join with both sides unique, or expect: "1:1" (with or without validate), is silent.
  assert.deepEqual(fanout(uLeft.fullJoin(uRight, { on: "sym" })), []);
  assert.deepEqual(fanout(trades.fullJoin(quotes, { on: "sym", expect: "1:1", suffix: "_q" })), []);
  assert.deepEqual(fanout(trades.fullJoin(quotes, { on: "sym", expect: "1:1", validate: true, suffix: "_q" })), []);

  // Full join with validate: true and default expect: "m:m" only validates right, so unproved left still warns.
  const fullValMM = fanout(trades.fullJoin(quotes, { on: "sym", validate: true, suffix: "_q" }));
  assert.equal(fullValMM.length, 1);
  assert.match(fullValMM[0]!, /Left-side join keys sym/);

  // Unvalidated 1:m join with unique right but non-unique left emits left-side A-FANOUT on inner, left, and full joins.
  for (const how of ["inner", "left", "full"] as const) {
    const msgs = fanout(trades.join(uRight, { on: "sym", how, expect: "1:m" }));
    assert.equal(msgs.length, 1, how);
    assert.match(msgs[0]!, /Left-side join keys sym/, how);
    // Proved left uniqueness, annotated uniqueKeys, or validate: true clears left-side A-FANOUT.
    assert.deepEqual(fanout(uLeft.join(uRight, { on: "sym", how, expect: "1:m" })), [], `${how} proved left`);
    assert.deepEqual(fanout(roleLeft.join(uRight, { on: "sym", how, expect: "1:m" })), [], `${how} role left`);
    assert.deepEqual(fanout(trades.join(uRight, { on: "sym", how, expect: "1:m", validate: true })), [], `${how} validated left`);
  }

  // Unvalidated 1:m join with neither side unique emits a single combined A-FANOUT.
  const oneToManyNeither = fanout(trades.join(quotes, { on: "sym", expect: "1:m", suffix: "_q" }));
  assert.equal(oneToManyNeither.length, 1);
  assert.match(oneToManyNeither[0]!, /either side/);

  // With nullsEqual: true, assumed left uniqueness is insufficient on 1:m / full joins (only proved uniqueness suffices).
  assert.equal(fanout(roleLeft.join(uRight, { on: "sym", expect: "1:m", nullsEqual: true })).length, 1);
  assert.deepEqual(fanout(uLeft.join(uRight, { on: "sym", expect: "1:m", nullsEqual: true })), []);
  assert.equal(fanout(roleLeft.fullJoin(uRight, { on: "sym", nullsEqual: true })).length, 1);
  assert.deepEqual(fanout(uLeft.fullJoin(uRight, { on: "sym", nullsEqual: true })), []);

  // Control: inner/left m:m (default) with unique right still stays silent (standard fact-to-dim lookup).
  assert.deepEqual(fanout(trades.join(uRight, { on: "sym" })), []);
  assert.deepEqual(fanout(trades.leftJoin(uRight, { on: "sym" })), []);
});

