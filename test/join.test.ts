// A join in pass 1 and in the printer (issue #33; spec S6 to S9, §8.1, §8.4; decisions/0050).
//
//   - S7: a join whose right side has no uniqueness evidence for its keys is advised so (A-FANOUT), and ANY is never written.
//   - §8.4, §8.1: where the right side's keys tell its rows apart, the join repeats no row of its left side: the left side's key
//     sets stand, and so do its additive measures and what tells its rows apart.
//   - S9: the names of the result, as the SQL gives them.
//   - What has no lowering yet refuses by name, in pass 1.
//
// What the SQL means is pinned on the engine in test/engine.test.ts, and held to the reference interpreter over generated joins in
// test/reference.test.ts.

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

test("S7 [fixture]: an inner or left join whose right side's keys have no uniqueness evidence raises A-FANOUT, one whose keys have it and a semi or an anti join raise none; ANY is never written", () => {
  const { trades, quotes } = tables();
  // Nothing says sym tells the quotes apart: a trade can be there once for each quote of its symbol.
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", suffix: "_q" })), ["Nothing says the keys sym tell the rows of the right side apart, so a row of the left side can be there once for each that it meets (S7)."]);
  assert.equal(trades.join(quotes, { on: "sym", suffix: "_q" }).advise().find((one: { code: string }) => one.code === "A-FANOUT").suggestion, "State the join's cardinality with expect, or give the right side's keys uniqueness evidence.");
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

test("§8.4 [fixture]: where the right side's keys tell its rows apart, the join repeats no row of its left side, and the left side's key sets stand, as surely as the weaker of the two", () => {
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
  assert.ok(ledger.entries.some((entry: { source: string; what: string }) => entry.source === "uniqueOrder" && /no two rows share the entity keys "sym" and the event time "ts"/.test(entry.what)), JSON.stringify(ledger.entries));
});

test("§8.1 [fixture]: where the right side's keys tell its rows apart, the left side keeps its additive measures and what tells its rows apart", () => {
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

test("S9 [fixture]: the keys are one column, the left side's; another name both sides have takes the suffix on the right; the SQL names each so", () => {
  const l = tableRef("db", "l", { k: t.UInt32, a: t.String, b: t.Float64 });
  const r = tableRef("db", "r", { k: t.UInt32, a: t.String, c: t.Nullable(t.UInt8) });
  assert.deepEqual(Object.keys(l.join(r, { on: "k" }).c), ["k", "a", "b", "a_right", "c"]);
  assert.match(l.join(r, { on: "k", how: "left", suffix: "_r" }).sql().sql, /^SELECT _chdf_\d+\.`_chdf_l0` AS `k`, _chdf_\d+\.`_chdf_l1` AS `a`, _chdf_\d+\.`_chdf_l2` AS `b`, if\(_chdf_\d+\.`_chdf_seen` = 1, _chdf_\d+\.`_chdf_r1`, NULL\) AS `a_r`, if\(_chdf_\d+\.`_chdf_seen` = 1, _chdf_\d+\.`_chdf_r2`, NULL\) AS `c` FROM /);
});

test("S6, S27 [fixture]: what a join has no lowering for yet refuses by name in pass 1, and no SQL is written", () => {
  const l = tableRef("db", "l", { k: t.UInt32, s: t.Int128, d: t.Decimal(76, 2), x: t.UInt8, fx: t.String, e: t.Enum("open", "paid"), ip: t.IPv4 });
  const r = tableRef("db", "r", { k: t.UInt64, s: t.Float64, d: t.Decimal(9, 4), y: t.UInt8, fx: t.FixedString(3), e: t.Enum("paid", "open"), ip: t.IPv6 });
  const message = (run: () => unknown): string | undefined => refusal(run)?.message;
  // A condition on both sides of a join that keeps the rows of its left side.
  assert.match(message(() => l.join(r, { on: "k", how: "left", where: (ll: any, rr: any) => ll.x.lt(rr.y) }).sql())!, /^E-CAPABILITY: Compiling a condition on both sides of a left join/);
  assert.match(message(() => l.join(r, { on: "k", how: "semi", where: (ll: any, rr: any) => ll.x.lt(rr.y) }).sql())!, /^E-CAPABILITY: Compiling a condition on both sides of a semi join/);
  // Keys of two types with no lowering: an integer of more than 64 bits beside a float, which 26.8 brings to it inexactly; a decimal
  // of more than 38 digits beside one of other places (§17); a String beside a FixedString (#221); two Enums of other labels and an
  // IPv4 beside an IPv6 (#222).
  assert.match(message(() => l.join(r, { on: "s" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "s", which is Int128 on the left and Float64 on the right/);
  assert.match(message(() => l.join(r, { on: "d" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "d", which is Decimal\(76, 2\) on the left and Decimal\(9, 4\) on the right/);
  assert.match(message(() => l.join(r, { on: "fx" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "fx", which is String on the left and FixedString\(3\) on the right is specified but not implemented yet\. Whether a FixedString meets the text it pads is the owner's to rule/);
  for (const key of ["e", "ip"] as const) assert.match(message(() => l.join(r, { on: key }).sql())!, new RegExp(`^E-CAPABILITY: Compiling a join on the key "${key}", which is `));
  // An array, a map or a tuple as a key, which a server joins by its bits where eq compares what it holds: [0] is [-0] (S27).
  const listed = tableRef("db", "a", { k: t.Array(t.Float64) });
  assert.match(message(() => listed.join(listed, { on: "k" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "k", which is Array\(Float64\) is specified but not implemented yet\. A server joins an array/);
  // An array, a map or a tuple from the right side of a left join, which the server cannot make NULL (#194).
  const arrays = tableRef("db", "r", { k: t.UInt32, tags: t.Array(t.String), m: t.Map(t.String, t.UInt8) });
  assert.match(message(() => l.join(arrays, { on: "k", how: "left" }).sql())!, /^E-CAPABILITY: Compiling a left join that carries Array\(String\) from its right side, as the column "tags"/);
  assert.match(l.join(arrays.select("k"), { on: "k", how: "left" }).sql().sql, / ALL LEFT JOIN /);
  assert.match(l.join(arrays, { on: "k" }).sql().sql, / ALL INNER JOIN /);
  // A validation emits a duplicate-count check query on the right side's join keys (W4).
  const validatedSql = l.join(r, { on: "k", validate: true }).sql();
  assert.equal(validatedSql.checks.length, 1);
  assert.deepEqual(validatedSql.checks[0]!.law, { kind: "unique", keys: ["k"] });
  assert.match(validatedSql.checks[0]!.sql, /GROUP BY _chdf_chk\.`k` HAVING count\(\) > 1 LIMIT 1/);
  // An unsigned integer of 256 bits has no type with a signed one.
  assert.match(message(() => tableRef("db", "a", { k: t.UInt256 }).join(tableRef("db", "b", { k: t.Int8 }), { on: "k" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "k", which is UInt256 on the left and Int8 on the right/);
  // J4 full join refusals: left-side Array/Map, Int64+Float64 key, two-sided where, knownAt: "later".
  assert.match(message(() => arrays.join(l, { on: "k", how: "full" }).sql())!, /^E-CAPABILITY: Compiling a full join that carries Array\(String\) from its left side/);
  assert.match(message(() => l.join(arrays, { on: "k", how: "full" }).sql())!, /^E-CAPABILITY: Compiling a full join that carries Array\(String\) from its right side/);
  assert.match(message(() => tableRef("db", "a", { k: t.Int64 }).join(tableRef("db", "b", { k: t.Float64 }), { on: "k", how: "full" }).sql())!, /^E-CAPABILITY: .*full join/);
  assert.match(message(() => l.join(r, { on: "k", how: "full", where: (ll: any, rr: any) => ll.x.lt(rr.y) }).sql())!, /^E-CAPABILITY: Compiling a condition on both sides of a full join/);
  assert.match(message(() => l.join(r, { on: "k", how: "full", knownAt: "later" }).sql())!, /^E-ROLE: /);
});

test("V1, J4, S1, S7, §8.4 [fixture]: limitBy(1) proves uniqueness on by, unordered limit/limitBy raises A-NONUNIQUE-ORDER, and full join proves uniqueness on on when both sides are unique", () => {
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
  // Full join: raises A-FANOUT unless right side has uniqueness evidence; proves uniqueness on `on` when both sides prove it.
  assert.equal(fanout(trades.join(quotes, { on: "sym", how: "full", suffix: "_q" })).length, 1);
  assert.equal(fanout(trades.join(quotes.groupBy("sym").agg(() => ({ n: count() })), { on: "sym", how: "full" })).length, 0);
  const uLeft = trades.groupBy("sym").agg(() => ({ n: count() }));
  const uRight = quotes.groupBy("sym").agg(() => ({ m: count() }));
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

test("S6, S27 [fixture]: keys of two types are each written as a key both share, which the server compares by its bits as eq compares the two", () => {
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
  // An Enum by its label, a Date as a Date32, and a time as its seconds since the epoch at the finer precision of the two.
  assert.equal(on(t.Enum("open", "paid"), t.String), "(toString(l) = r)");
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

test("S6 [fixture]: a condition on the left side of a left, semi or anti join is one more key, 1 where it holds, computed in the left side, beside the right side's column of 1s; one on the right side filters it", () => {
  const l = tableRef("db", "l", { k: t.UInt32, x: t.Nullable(t.UInt8) });
  const r = tableRef("db", "r", { k: t.UInt32, y: t.UInt8 });
  for (const how of ["left", "semi", "anti"] as const) {
    const { sql } = l.join(r, { on: "k", how, where: (ll: any, rr: any) => [ll.x.gt(1), rr.y.lt(5)] }).sql();
    assert.match(written(sql), /^\(l = r\) AND \(toUInt8\(ifNull\(\(_chdf_0\.`x` > \{_chdf_p\d:UInt8\}\), 0\)\) = _chdf_\d+\.`_chdf_seen`\)( WHERE .*)?$/, how);
    assert.match(sql, /WHERE \(_chdf_\d+\.`y` < \{_chdf_p\d:UInt8\}\)/, how);
  }
});
