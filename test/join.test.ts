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
import type { Roles, TableRoles } from "../spec/contracts.ts";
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

test("S7 [fixture]: a join whose right side's keys have no uniqueness evidence raises A-FANOUT, and one whose keys have it raises none; ANY is never written", () => {
  const { trades, quotes } = tables();
  // Nothing says sym tells the quotes apart: a trade can be there once for each quote of its symbol.
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", suffix: "_q" })), ["Nothing says the keys sym tell the rows of the right side apart, so a row of the left side can be there once for each that it meets (S7)."]);
  assert.equal(trades.join(quotes, { on: "sym", suffix: "_q" }).advise().find((one: { code: string }) => one.code === "A-FANOUT").suggestion, "State the join's cardinality with expect, or give the right side's keys uniqueness evidence.");
  assert.equal(fanout(trades.join(quotes, { on: "sym", how: "left", suffix: "_q" })).length, 1);
  // A stated 1:m says the left side's keys are unique, and nothing of the right side's; so does m:m, which is the default.
  assert.equal(fanout(trades.join(quotes, { on: "sym", expect: "1:m", suffix: "_q" })).length, 1);
  assert.equal(fanout(trades.join(quotes, { on: "sym", expect: "m:m", suffix: "_q" })).length, 1);
  // A semi or an anti join repeats nothing, and the advice says so (decision 0050).
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", how: "semi" })), ["Nothing says the keys sym tell the rows of the right side apart; a semi join gives each row of the left side once whatever they are (S7)."]);
  assert.deepEqual(fanout(trades.join(quotes, { on: "sym", how: "anti" })), ["Nothing says the keys sym tell the rows of the right side apart; an anti join gives each row of the left side once whatever they are (S7)."]);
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
  const l = tableRef("db", "l", { k: t.UInt32, s: t.Int64, f: t.Float64, d: t.Decimal(9, 2), x: t.UInt8 });
  const r = tableRef("db", "r", { k: t.UInt64, s: t.Float64, f: t.Float64, d: t.Int32, y: t.UInt8 });
  const message = (run: () => unknown): string | undefined => refusal(run)?.message;
  // A condition on the left side of a join that keeps the rows of its left side.
  assert.match(message(() => l.join(r, { on: "k", how: "left", where: (ll: any) => ll.x.gt(1) }).sql())!, /^E-CAPABILITY: Compiling a condition on the left side of a left join/);
  assert.match(message(() => l.join(r, { on: "k", how: "semi", where: (ll: any, rr: any) => ll.x.lt(rr.y) }).sql())!, /^E-CAPABILITY: Compiling a condition on the left side of a semi join/);
  // Keys of two types that are not two integers.
  assert.match(message(() => l.join(r, { on: "s" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "s", which is Int64 on the left and Float64 on the right/);
  assert.match(message(() => l.join(r, { on: "d" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "d", which is Decimal\(9, 2\) on the left and Int32 on the right/);
  // An array, a map or a tuple as a key, which a server joins by its bits where eq compares what it holds: [0] is [-0] (S27).
  const listed = tableRef("db", "a", { k: t.Array(t.Float64) });
  assert.match(message(() => listed.join(listed, { on: "k" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "k", which is Array\(Float64\) is specified but not implemented yet\. A server joins an array/);
  // An array, a map or a tuple from the right side of a left join, which the server cannot make NULL (#194).
  const arrays = tableRef("db", "r", { k: t.UInt32, tags: t.Array(t.String), m: t.Map(t.String, t.UInt8) });
  assert.match(message(() => l.join(arrays, { on: "k", how: "left" }).sql())!, /^E-CAPABILITY: Compiling a left join that carries Array\(String\) from its right side, as the column "tags"/);
  assert.match(l.join(arrays.select("k"), { on: "k", how: "left" }).sql().sql, / ALL LEFT JOIN /);
  assert.match(l.join(arrays, { on: "k" }).sql().sql, / ALL INNER JOIN /);
  // NULL-safe float keys, and a validation, which is a query of its own.
  assert.match(message(() => l.join(r, { on: "f", nullsEqual: true }).sql())!, /^E-CAPABILITY: Compiling join\(\{ nullsEqual: true \}\) on the float key "f"/);
  assert.match(message(() => l.join(r, { on: "k", validate: true }).sql())!, /^E-CAPABILITY: Compiling join\(\{ validate: true \}\)/);
  // Two integers of other widths are built: each is brought to one type that holds both.
  assert.match(l.join(r, { on: "k" }).sql().sql, / ON \(toUInt64\(_chdf_\d+\.`_chdf_l0`\) = _chdf_\d+\.`_chdf_r0`\)$/);
  assert.match(tableRef("db", "a", { k: t.UInt64 }).join(tableRef("db", "b", { k: t.Int8 }), { on: "k" }).sql().sql, / ON \(toInt128\(_chdf_\d+\.`_chdf_l0`\) = toInt128\(_chdf_\d+\.`_chdf_r0`\)\)$/);
  assert.match(message(() => tableRef("db", "a", { k: t.UInt256 }).join(tableRef("db", "b", { k: t.Int8 }), { on: "k" }).sql())!, /^E-CAPABILITY: Compiling a join on the key "k", which is UInt256 on the left and Int8 on the right/);
});
