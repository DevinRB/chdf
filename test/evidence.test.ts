// Uniqueness evidence, total order, expect() laws, and ledger tests
// (issue #29; spec §8.3, §8.4; L7, S1, S10; decisions/0049).

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ledger, Roles, TableRoles } from "../spec/contracts.ts";
import { ChdfError, canonicalize, catalog, count, cumeDist, denseRank, law, loadPlan, nthValue, ntile, percentRank, planHash, rank, rowNumber, subquery, t, tableRef, toLocal, toSource } from "../src/index.ts";
import { approximateColumns } from "../src/evidence.ts";
import { sourceColsOf } from "../src/frame.ts";
import { fromRows } from "../src/io.ts";
import { seal } from "../src/seal.ts";
import { snapshot, tablesOf } from "./roles.ts";
import { snapshotOf } from "./snapshots.ts";

const NONE: TableRoles = { inferred: {}, annotated: {} };
/** Returns catalog-backed trades and quotes frames with the given roles. */
const tables = (annotated: Roles = {}, inferred: Roles = {}, quotes: TableRoles = NONE): { trades: any; quotes: any } => tablesOf({ trades: { inferred, annotated }, quotes }) as never;
const SEQUENCED: Roles = { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" };

/** Captures a thrown ChdfError, or returns undefined if the call succeeds. */
function refusal(run: () => unknown): ChdfError | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, String(error));
    return error;
  }
  return undefined;
}
/** Compiles a frame and returns either the ChdfError code or "SQL". */
const compiled = (frame: { sql(): unknown }): string => refusal(() => frame.sql())?.code ?? "SQL";
const read = (frame: { toIR(): unknown }): unknown => loadPlan(canonicalize(frame.toIR() as never), { mode: "safe" });

// ---- L7, S1: total order enforcement -----------------------------------------------------------

test("L7 [fixture]: order-dependent operations require a total order and fail with E-ORDER before lowering checks", () => {
  const { trades } = tables(SEQUENCED);
  // Default order (eventTime + tieBreakSeq) plus groupBy entityKeys uniquely identifies rows.
  assert.equal(compiled(trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "SQL");
  // Builder writes default orderBy into the IR plan (§8.5, decision 0058).
  assert.deepEqual(trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() })).toIR().root.measures[0][1].options.orderBy, [{ expr: { kind: "col", name: "ts" }, dir: "asc", nulls: "last" }, { expr: { kind: "col", name: "seq" }, dir: "asc", nulls: "last" }]);
  // Without grouping by sym, (ts, seq) is not unique across symbols -> E-ORDER with missing key hint.
  const across = refusal(() => trades.agg((r: any) => ({ f: r.px.first() })).sql())!;
  assert.equal(across.code, "E-ORDER");
  assert.match(across.message, /^E-ORDER: first\("px"\) requires a total row order, but orderBy "ts", "seq" \(from the frame's eventTime and tieBreakSeq\) does not cover any unique key set/);

  // Each order-dependent aggregation compiles under a total order and fails under a partial order.
  const cases: [string, (r: any) => unknown, (r: any) => unknown][] = [
    ["last", (r) => r.px.last(), (r) => r.px.last({ orderBy: "ts" })],
    ["ewm", (r) => r.px.ewm({ halflife: { rows: 3 }, orderBy: ["ts", "seq"] }), (r) => r.px.ewm({ halflife: "1h", orderBy: "ts" })],
  ];
  for (const [kernel, total, partial] of cases) {
    assert.equal(compiled(trades.groupBy("sym").agg((r: any) => ({ m: total(r) }))), "SQL", kernel);
    assert.equal(compiled(trades.groupBy("sym").agg((r: any) => ({ m: partial(r) }))), "E-ORDER", kernel);
  }
  // Diagnostic suggests adding the missing key column to partition or order.
  assert.match(across.message, /Add "sym" to the partition or orderBy to cover a unique key set\.$/);
  // Ordering by computed expressions alone covers no column key set.
  assert.match(refusal(() => trades.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: [r.qty.add(1)] }) })).sql())!.message, /its expression-only orderBy \(which references no columns\) does not cover any unique key set|partition "sym" and its expression-only orderBy \(which references no columns\) do not cover any unique key set/);
  // Time bucketing coarsens `ts`, so bucketing on `ts` does not partition by exact `ts`.
  const grouped = tables().trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  assert.equal(refusal(() => grouped.resample("1h", { on: "ts" }).agg((r: any) => ({ f: r.q.first({ orderBy: "sym" }) })).ledger())?.code, "E-ORDER");
  assert.equal(refusal(() => grouped.resample("1h", { on: "ts", by: "sym" }).agg((r: any) => ({ f: r.q.first({ orderBy: "ts" }) })).ledger())?.code, undefined);
  // shift(), cum(), and row-based roll() require total order within their partition (#232, #254, #255).
  for (const [what, make, total] of [
    ["shift", (r: any, by: unknown) => r.px.shift(1, { by }), "SQL"],
    ["cum", (r: any, by: unknown) => r.qty.sum().cum({ by }), "SQL"],
    ["roll over rows", (r: any, by: unknown) => r.qty.sum().roll({ rows: 3, by }), "SQL"],
  ] as const) {
    assert.equal(compiled(trades.select((r: any) => ({ v: make(r, "sym") }))), total, what);
    assert.equal(compiled(trades.select((r: any) => ({ v: make(r, []) }))), "E-ORDER", what);
  }
  // Ranks (decision 0073): rowNumber needs total order; rank/denseRank only need any order because ties share ranks.
  assert.equal(compiled(trades.select(() => ({ v: rowNumber({ orderBy: "ts" }).over({ by: "sym" }) }))), "E-ORDER");
  assert.equal(compiled(trades.select(() => ({ v: rowNumber().over({ by: "sym" }) }))), "SQL");
  assert.equal(compiled(trades.select(() => ({ v: rank({ orderBy: "px" }).over() }))), "SQL");
  assert.equal(compiled(trades.select(() => ({ v: denseRank({ orderBy: "px" }).over({ by: "sym" }) }))), "SQL");
  assert.equal(compiled(tables().trades.select(() => ({ v: rank().over() }))), "E-ORDER");
  // Windowed first() inherits default orderBy and checks partition uniqueness; time-based roll() needs no row order.
  assert.equal(compiled(trades.select((r: any) => ({ v: r.px.first().over({ by: "sym" }) }))), "SQL");
  assert.deepEqual(trades.select((r: any) => ({ v: r.px.first().over({ by: "sym" }) })).toIR().root.exprs[0][1].body.options.orderBy.map((key: any) => key.expr.name), ["ts", "seq"]);
  assert.equal(compiled(trades.select((r: any) => ({ v: r.px.first().over() }))), "E-ORDER");
  assert.equal(compiled(trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h", on: "ts", by: [] }) }))), "SQL");
  assert.equal(compiled(trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h", by: [] }) }))), "SQL");
  assert.deepEqual(trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h" }) })).toIR().root.exprs[0][1].scope.frame.on, { kind: "col", name: "ts" });
  // Ordered windows (`cum`, `roll`) default `by` to `entityKeys` when omitted, with `by: []` opting out; `over()` stays unpartitioned (decision 0090).
  assert.equal(compiled(trades.select((r: any) => ({ v: r.qty.sum().cum() }))), "SQL");
  assert.deepEqual(trades.select((r: any) => ({ v: r.qty.sum().cum() })).toIR().root.exprs[0][1].scope.by, [{ kind: "col", name: "sym" }]);
  assert.equal(compiled(trades.select((r: any) => ({ v: r.qty.sum().roll({ rows: 3 }) }))), "SQL");
  assert.deepEqual(trades.select((r: any) => ({ v: r.qty.sum().roll({ rows: 3 }) })).toIR().root.exprs[0][1].scope.by, [{ kind: "col", name: "sym" }]);
  assert.deepEqual(trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h" }) })).toIR().root.exprs[0][1].scope.by, [{ kind: "col", name: "sym" }]);
  assert.deepEqual(trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h", by: [] }) })).toIR().root.exprs[0][1].scope.by, []);
  assert.deepEqual(trades.select((r: any) => ({ v: r.qty.sum().over() })).toIR().root.exprs[0][1].scope.by, []);
  assert.equal(refusal(() => tables().trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h" }) })))?.code, "E-ROLE");
});

test("S1 [fixture]: missing or non-total order produces consistent E-ORDER across builders, loaded plans, and catalogs", () => {
  const plain = tables().trades;
  const none = refusal(() => plain.agg((r: any) => ({ f: r.px.first() })).sql())!;
  assert.equal(none.message, 'E-ORDER: first("px") requires an explicit row order, but no orderBy was given and the frame has no eventTime role (S1). Pass orderBy, or declare eventTime and tieBreakSeq roles.');
  // Loaded plans resolve uniqueness evidence against the target catalog's roles.
  const plan = tables(SEQUENCED).trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }));
  const over = (roles: TableRoles): string => refusal(() => (catalog(snapshot(roles, NONE)) as any).frame(read(plan)).sql())?.code ?? "SQL";
  assert.deepEqual([over({ inferred: {}, annotated: SEQUENCED }), over(NONE)], ["SQL", "E-ORDER"]);
  // Hand-edited plan missing explicit orderBy fails E-ORDER even on a catalog with eventTime (§8.5).
  const bare = JSON.parse(canonicalize(plan.toIR() as never));
  delete bare.root.measures[0][1].options.orderBy;
  const unordered = refusal(() => (catalog(snapshot({ inferred: {}, annotated: SEQUENCED }, NONE)) as any).frame(loadPlan(JSON.stringify(bare), { mode: "safe" })).sql())!;
  assert.equal(unordered.message, "E-ORDER: first() in this plan has no orderBy (builders materialize eventTime and tieBreakSeq into the plan; S1, spec §8.5). Pass orderBy explicitly, or rebuild the plan using frame builders.");
  // Builder chain and loaded plan produce identical E-ORDER messages.
  const chain = tables(SEQUENCED).trades.agg((r: any) => ({ f: r.px.first() }));
  assert.equal(refusal(() => (catalog(snapshot({ inferred: {}, annotated: SEQUENCED }, NONE)) as any).frame(read(chain)).sql())?.message, refusal(() => chain.sql())?.message);
  // ledger() performs the same order checks as sql().
  assert.equal(refusal(() => chain.ledger())?.code, "E-ORDER");
  // Building stays pure and serializes to valid IR even when compiling will fail E-ORDER.
  assert.equal(typeof chain.toIR(), "object");
});

// ---- §8.4: uniqueness evidence ------------------------------------------------------------------

test("§8.4: annotated tieBreakSeq/uniqueOrder provide uniqueness evidence while inferred roles never do", () => {
  const ledger = (frame: any): Ledger => frame.ledger();
  const keyed = tables(SEQUENCED).trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }));
  assert.deepEqual(ledger(keyed), { laws: [], entries: [{ verdict: "assumed", source: "role", what: 'tieBreakSeq "seq": assumes rows are unique on entityKeys "sym", eventTime "ts" and tieBreakSeq "seq"', verb: 1 }] });
  const unique = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).trades.select((r: any) => ({ d: r.px.shift(1, { by: "sym" }) }));
  assert.deepEqual(ledger(unique).entries, [{ verdict: "assumed", source: "uniqueOrder", what: 'uniqueOrder: assumes rows are unique on entityKeys "sym" and eventTime "ts"', verb: 1 }]);
  // Inferred roles supply default ordering (§8.5) but never uniqueness evidence.
  const guessed = tables({ tieBreakSeq: "seq" }, { eventTime: "ts", entityKeys: ["sym"] }).trades;
  assert.equal(compiled(guessed.groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "E-ORDER");
  assert.equal(compiled(guessed.withRoles({ eventTime: "ts", entityKeys: ["sym"] }).groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "SQL");
  // Algebraically proven uniqueness (groupBy keys) adds no assumption to the ledger.
  const proved = tables().trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() })).select((r: any) => ({ d: r.q.shift(1, { by: "sym", orderBy: "ts" }) }));
  assert.deepEqual(ledger(proved), { laws: [], entries: [] });
  // union() drops uniqueness evidence because rows can repeat across branches.
  const { trades } = tables(SEQUENCED);
  assert.equal(refusal(() => trades.union(trades).groupBy("sym").agg((r: any) => ({ f: r.px.first() })).ledger())?.code, "E-ORDER");
});

test("§8.4: uniqueness evidence propagates through key-preserving verbs and resets on row-duplicating or mutating verbs", () => {
  const plain = tables().trades;
  const grouped = plain.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  const holds = (frame: any, ...keys: [string, ...string[]]): string => refusal(() => frame.expect(law.unique(...keys)).ledger())?.code ?? "proved";
  assert.equal(holds(grouped, "sym", "ts"), "proved");
  assert.equal(holds(grouped, "sym", "ts", "q"), "proved");
  assert.equal(holds(grouped, "sym"), "E-LAW");
  // Preserved across filter, sortBy, limit, rename, pass-through select, and non-key assign.
  assert.equal(holds(grouped.filter((r: any) => r.q.gt(1)).sortBy("ts").limit(3), "sym", "ts"), "proved");
  assert.equal(holds(grouped.rename({ sym: "s" }), "s", "ts"), "proved");
  assert.equal(holds(grouped.select((r: any) => ({ at: r.ts, s: r.sym })), "s", "at"), "proved");
  assert.equal(holds(grouped.assign((r: any) => ({ q: r.q.mul(2) })), "sym", "ts"), "proved");
  // Lost when a key column is dropped, overwritten with a non-injective expression, or altered by nanToNull().
  assert.equal(holds(grouped.drop("ts"), "sym"), "E-LAW");
  assert.equal(holds(grouped.assign((r: any) => ({ ts: r.ts })).assign((r: any) => ({ sym: r.sym.str.lower() })), "sym", "ts"), "E-LAW");
  assert.equal(holds(plain.groupBy("px").agg((r: any) => ({ q: r.qty.sum() })).nanToNull(), "px"), "E-LAW");
  // distinct, valueCounts, distinctValues, and latestBy establish new unique key sets.
  assert.equal(holds(plain.distinct(), ...(plain.cols.map((c: any) => c.name) as [string])), "proved");
  assert.equal(holds(plain.valueCounts("sym"), "value"), "proved");
  assert.equal(holds(plain.distinctValues("ts"), "value"), "proved");
  assert.equal(holds(plain.latestBy({ key: "sym", orderBy: "ts" }), "sym"), "proved");
  // union() can duplicate rows, dropping uniqueness proof.
  assert.equal(holds(grouped.union(grouped), "sym", "ts"), "E-LAW");
  // semiJoin, antiJoin, and asofJoin preserve left-side row uniqueness; inner/left joins depend on expect/validate.
  const { trades, quotes } = tables();
  const left = trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  for (const [how, kept] of [[{ how: "semi" }, "proved"], [{ how: "anti" }, "proved"], [{ expect: "m:1" }, "E-LAW"], [{ expect: "1:1", validate: true }, "E-LAW"], [{ expect: "1:m" }, "E-LAW"], [{}, "E-LAW"]] as const) {
    assert.equal(holds(left.join(quotes, { on: "sym", suffix: "_q", ...how }), "sym", "ts"), kept, JSON.stringify(how));
  }
  assert.equal(holds(left.asofJoin(quotes, { on: ["sym"], time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" }), "sym", "ts"), "proved");
  // Unvalidated m:1 join supplies assumed uniqueness evidence and records joinExpect in the ledger.
  const joined = left.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" }).groupBy("sym").agg((r: any) => ({ f: r.q.first({ orderBy: "ts" }) }));
  assert.deepEqual(joined.ledger().entries.map((entry: { source: string }) => entry.source), ["joinExpect"]);
  assert.deepEqual(left.join(quotes, { on: "sym", expect: "m:1", validate: true, suffix: "_q" }).expect(law.unique("sym", "ts"), { check: true }).ledger().laws.map((one: { verdict: string }) => one.verdict), ["checked"]);
});

test("S7 [fixture]: (decision 0194, #594) validate: true grants right checked strength for m:1/m:m/1:1 (not 1:m) and left checked strength for full joins expecting 1:1/1:m", () => {
  const { trades, quotes } = tables();
  const left = trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  const orderOf = (frame: any): string => {
    const err = refusal(() => frame.groupBy("sym").agg((r: any) => ({ f: r.q.first({ orderBy: "ts" }) })).sql());
    return err ? err.code : "SQL";
  };
  // Inner/left joins: validate: true preserves left uniqueness strength as "checked" (satisfies E-ORDER) for m:1, m:m, and 1:1, NOT for 1:m.
  assert.equal(orderOf(left.join(quotes, { on: "sym", expect: "m:1", validate: true, suffix: "_q" })), "SQL");
  assert.equal(orderOf(left.join(quotes, { on: "sym", expect: "m:m", validate: true, suffix: "_q" })), "SQL");
  assert.equal(orderOf(left.join(quotes, { on: "sym", expect: "1:1", validate: true, suffix: "_q" })), "SQL");
  assert.equal(orderOf(left.join(quotes, { on: "sym", expect: "1:m", validate: true, suffix: "_q" })), "E-ORDER");

  // Full joins: validate: true yields checked key uniqueness on 1:1 (both sides checked), not on 1:m (right unchecked) or m:1 (left unchecked).
  const full11 = trades.select("sym", "qty").join(quotes.select("sym", "bid"), { on: "sym", how: "full", expect: "1:1", validate: true });
  assert.equal(refusal(() => full11.sortBy("sym").limit(1).sql()), undefined);
  assert.equal(refusal(() => full11.groupBy().agg((r: any) => ({ f: r.qty.first({ orderBy: "sym" }) })).sql()), undefined);
  const full1m = trades.select("sym", "qty").join(quotes.select("sym", "bid"), { on: "sym", how: "full", expect: "1:m", validate: true });
  assert.equal(refusal(() => full1m.groupBy().agg((r: any) => ({ f: r.qty.first({ orderBy: "sym" }) })).sql())?.code, "E-ORDER");
  const fullm1 = trades.select("sym", "qty").join(quotes.select("sym", "bid"), { on: "sym", how: "full", expect: "m:1", validate: true });
  assert.equal(refusal(() => fullm1.groupBy().agg((r: any) => ({ f: r.qty.first({ orderBy: "sym" }) })).sql())?.code, "E-ORDER");

  // Ledger: 1:1 with validate: true has zero unchecked assumptions; 1:m with validate: true still records a right-side role assumption when right relies on one.
  const roleRight = tables({}, {}, { inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } }).quotes;
  assert.deepEqual(trades.join(roleRight, { on: "sym", expect: "1:1", validate: true, suffix: "_q" }).ledger().entries, []);
  const oneToManyRoleEntries = trades.join(roleRight, { on: "sym", expect: "1:m", validate: true, suffix: "_q" }).ledger().entries;
  assert.ok(oneToManyRoleEntries.some((e: { source: string }) => e.source === "uniqueKeys"), JSON.stringify(oneToManyRoleEntries));

  // checkCausal: left join with expect: "1:m", validate: true is NOT left-row-preserving, so right-side knownAt violations cannot be scoped to right columns via allowLookahead.
  const timed = tables({ eventTime: "ts" }, {}, { inferred: {}, annotated: { knownAt: { column: "ts" } } });
  const causal1m = timed.trades.select("sym", "ts", "qty").leftJoin(timed.quotes.select("sym", "ts", "bid"), { on: "sym", expect: "1:m", validate: true, suffix: "_q" });
  const causal11 = timed.trades.select("sym", "ts", "qty").leftJoin(timed.quotes.select("sym", "ts", "bid"), { on: "sym", expect: "1:1", validate: true, suffix: "_q" });
  assert.equal(causal1m.checkCausal({ allowLookahead: ["ts_q", "bid"] }).ok, false);
  assert.equal(causal11.checkCausal({ allowLookahead: ["ts_q", "bid"] }).ok, true);
});

// ---- §8.3: expect() laws ------------------------------------------------------------------------

test("§8.3: expect() proves, checks, or assumes laws (failing with E-LAW otherwise) without altering query SQL", () => {
  const plain = tables().trades;
  const ledger = (frame: any): Ledger => frame.ledger();
  assert.deepEqual(ledger(plain.expect(law.notNull("qty"))), { laws: [{ law: { kind: "notNull", columns: ["qty"] }, verdict: "proved" }], entries: [] });
  assert.equal(refusal(() => plain.expect(law.notNull("note")).ledger())?.message, 'E-LAW: Law notNull("note") is not proved: "note" can be NULL. Pass { check: true } to verify it at runtime, or { assume: true } to rely on it unverified (recorded in the ledger).');
  assert.match(refusal(() => plain.expect(law.unique("sym")).sql())!.message, /^E-LAW: Law unique\("sym"\) is not proved: no uniqueness proof covers these keys \(aggregation, distinct\(\), or latestBy\(\) establish uniqueness; joins or unions that can duplicate rows lose it\)\./);
  // Assumed laws record an entry in the ledger at the declaring verb index.
  assert.deepEqual(ledger(plain.filter((r: any) => r.qty.gt(1)).expect(law.unique("sym", "ts"), { assume: true })), {
    laws: [{ law: { kind: "unique", keys: ["sym", "ts"] }, verdict: "assumed" }],
    entries: [{ verdict: "assumed", source: "law", what: 'unique("sym", "ts")', verb: 2 }],
  });
  // Checked laws mark `pending: true` offline and attach the duplicate-check query in `sql().checks` (W4).
  const checked = plain.expect(law.unique("sym"), { check: true });
  assert.deepEqual(ledger(checked).laws, [{ law: { kind: "unique", keys: ["sym"] }, verdict: "checked", pending: true }]);
  const checkedSql = checked.sql();
  assert.equal(checkedSql.checks.length, 1);
  assert.deepEqual(checkedSql.checks[0]!.law, { kind: "unique", keys: ["sym"] });
  assert.match(checkedSql.checks[0]!.sql, /GROUP BY _chdf_chk\.`sym` HAVING count\(\) > 1 LIMIT 1/);
  assert.deepEqual(checkedSql.ledger.laws, [{ law: { kind: "unique", keys: ["sym"] }, verdict: "checked", pending: true }]);
  // Loaded plans with checked laws emit identical ledgers and check queries.
  const fromData = (catalog(snapshot(NONE, NONE)) as any).frame(read(checked));
  assert.deepEqual(ledger(fromData), ledger(checked));
  assert.deepEqual(fromData.sql().checks, checkedSql.checks);
  // Proved laws upgrade assume/check options to `proved` with no runtime check query.
  const proved = plain.expect(law.notNull("qty"), { assume: true }).expect(law.notNull("qty"), { check: true });
  assert.deepEqual(ledger(proved).laws.map((one) => one.verdict), ["proved", "proved"]);
  assert.deepEqual(proved.sql().checks, []);
  // Causal law delegates to checkCausal() (§8.2, R2 #236): causal frames prove it, non-causal frames fail E-LAW unless assumed.
  assert.deepEqual(ledger(plain.expect(law.causal())).laws, [{ law: { kind: "causal", granularity: "time" }, verdict: "proved" }]);
  assert.equal(plain.expect(law.causal()).sql().sql, plain.sql().sql);
  const nonCausal = plain.assign((r: any) => ({ m: r.px.mean().over() }));
  assert.equal(refusal(() => nonCausal.expect(law.causal()).sql())?.code, "E-LAW");
  assert.equal(refusal(() => nonCausal.expect(law.causal(), { check: true }).sql())?.code, "E-LAW");
  assert.deepEqual(ledger(nonCausal.expect(law.causal(), { assume: true })).laws, [{ law: { kind: "causal", granularity: "time" }, verdict: "assumed" }]);
  // Laws never alter the main query SQL; assumed uniqueness satisfies downstream order checks.
  assert.equal(plain.expect(law.notNull("qty")).expect(law.unique("sym", "ts"), { assume: true }).sql().sql, plain.sql().sql);
  assert.equal(compiled(plain.expect(law.unique("sym", "ts"), { assume: true }).groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) }))), "SQL");
  assert.equal(compiled(plain.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) }))), "E-ORDER");
});

// ---- assumption ledger --------------------------------------------------------------------------

test("§8.3: ledger records all unproved assumptions (laws, roles, unvalidated joinExpect, tieBreak, and as())", () => {
  const { trades, quotes } = tables();
  assert.deepEqual(trades.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" }).ledger().entries, [{ verdict: "assumed", source: "joinExpect", what: 'Join on "sym" assumes m:1 cardinality without runtime validation.', verb: 1 }]);
  // Default m:m join cardinality makes no assumption.
  assert.deepEqual(trades.join(quotes, { on: "sym", suffix: "_q" }).ledger(), { laws: [], entries: [] });
  assert.deepEqual(trades.asofJoin(quotes, { on: ["sym"], time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" }).ledger().entries.map((entry: { source: string }) => entry.source), ["tieBreak"]);
  assert.deepEqual(trades.select((r: any) => ({ id: r.sym.as(t.UUID) })).ledger().entries, [{ verdict: "assumed", source: "as", what: 'Expression for "id" asserts type UUID via .as() without verification.', verb: 1 }]);
  // Right-side join branch assumptions appear after left-chain entries without a left-chain verb index.
  const laws = trades.expect(law.unique("sym"), { assume: true });
  const both = laws.join(quotes.expect(law.unique("sym"), { assume: true }), { on: "sym", expect: "1:1", suffix: "_q" }).ledger();
  assert.deepEqual(both.entries, [
    { verdict: "assumed", source: "law", what: 'unique("sym")', verb: 1 },
    { verdict: "assumed", source: "joinExpect", what: 'Join on "sym" assumes 1:1 cardinality without runtime validation.', verb: 2 },
    { verdict: "assumed", source: "law", what: 'unique("sym")' },
  ]);
  // as() assumptions are tracked across select, join where, and latestBy orderBy.
  assert.deepEqual(trades.select((r: any) => ({ a: r.sym.as(t.UUID), b: r.venue.as(t.UUID) })).ledger().entries.map((entry: { what: string }) => entry.what), ['Expression for "a" asserts type UUID via .as() without verification.', 'Expression for "b" asserts type UUID via .as() without verification.']);
  assert.equal(trades.join(quotes, { on: "sym", where: (l: any, r: any) => l.px.as(t.Float64).gt(r.px), suffix: "_q" }).ledger().entries[0].source, "as");
  assert.equal(trades.latestBy({ key: "sym", orderBy: [trades.c.px.as(t.Float64)] }).ledger().entries[0].source, "as");
  assert.deepEqual(both.laws, [{ law: { kind: "unique", keys: ["sym"] }, verdict: "assumed" }, { law: { kind: "unique", keys: ["sym"] }, verdict: "assumed" }]);
});

test("§8.3: ledger() matches across builder chains, loaded plans, sql(), and JSON round-trips", () => {
  const roles: TableRoles = { inferred: {}, annotated: SEQUENCED };
  const { trades } = tables(SEQUENCED);
  const frames: Record<string, any> = {
    "proved law": trades.groupBy("sym").agg((r: any) => ({ n: r.qty.sum() })).expect(law.unique("sym")),
    "merged assumed and proved laws": trades.expect(law.notNull("qty")).expect(law.unique("sym", "ts", "seq"), { assume: true }).filter((r: any) => r.qty.gt(1)),
    "no assumptions": trades.select("sym", "qty"),
  };
  for (const [what, frame] of Object.entries(frames)) {
    const ledger = frame.ledger();
    assert.deepEqual(JSON.parse(JSON.stringify(ledger)), ledger, `${what}: JSON round-trip`);
    assert.deepEqual(frame.sql().ledger, ledger, `${what}: sql().ledger`);
    assert.deepEqual((catalog(snapshot(roles, NONE)) as any).frame(read(frame)).ledger(), ledger, `${what}: loaded via catalog.frame`);
    assert.ok(Object.isFrozen(ledger) && Object.isFrozen(ledger.laws) && Object.isFrozen(ledger.entries), what);
  }
});

test("S10 [fixture]: latestBy() raises A-NONUNIQUE-ORDER without uniqueness evidence and records role assumptions in ledger (#232)", () => {
  const plain = tables().trades;
  const sequenced = tables(SEQUENCED).trades;
  const uniqueOrd = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).trades;

  // Without uniqueness evidence: compiles deterministically (with fallback tie-break) and raises A-NONUNIQUE-ORDER.
  const noEvidence = plain.latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(compiled(noEvidence), "SQL");
  assert.deepEqual(noEvidence.advise().map((a: { code: string }) => a.code), ["A-NONUNIQUE-ORDER"]);
  assert.deepEqual(noEvidence.ledger().entries, []);

  // With annotated tieBreakSeq covering (key, orderBy): no A-NONUNIQUE-ORDER, and the ledger records the role assumption.
  const byRole = sequenced.latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(compiled(byRole), "SQL");
  assert.deepEqual(byRole.advise(), []);
  assert.deepEqual(byRole.ledger().entries, [
    { verdict: "assumed", source: "role", what: 'tieBreakSeq "seq": assumes rows are unique on entityKeys "sym", eventTime "ts" and tieBreakSeq "seq"', verb: 1 },
  ]);

  // Partial order missing tieBreakSeq still lacks evidence -> A-NONUNIQUE-ORDER.
  const partialRole = sequenced.latestBy({ key: "sym", orderBy: ["ts"] });
  assert.deepEqual(partialRole.advise().map((a: { code: string }) => a.code), ["A-NONUNIQUE-ORDER"]);

  // Annotated uniqueOrder covering (key, orderBy): no advisory, recorded in ledger.
  const byUniqueOrder = uniqueOrd.latestBy({ key: "sym", orderBy: ["ts"] });
  assert.deepEqual(byUniqueOrder.advise(), []);
  assert.equal(byUniqueOrder.ledger().entries[0].source, "uniqueOrder");

  // Algebraically proven uniqueness (groupBy key): no advisory, no ledger assumption.
  const proven = plain.groupBy(["sym", "ts"]).agg((r: any) => ({ qty: r.qty.sum() })).latestBy({ key: "sym", orderBy: "ts" });
  assert.deepEqual(proven.advise(), []);
  assert.deepEqual(proven.ledger().entries, []);

  // §8.5: shift(), diff(), pctChange() write default entityKeys into `by` when omitted, and leave explicit `by: []` empty.
  const defaulted = sequenced.assign((r: any) => ({ d: r.px.shift(1), df: r.px.diff(), pc: r.px.pctChange() }));
  const defNode = (defaulted.toIR().root as any).exprs[0][1];
  assert.deepEqual(defNode.by, [{ kind: "col", name: "sym" }]);
  assert.deepEqual(defNode.orderBy.map((k: any) => k.expr.name), ["ts", "seq"]);
  assert.equal(compiled(defaulted), "SQL");

  const cleared = sequenced.assign((r: any) => ({ d: r.px.shift(1, { by: [] }) }));
  const clrNode = (cleared.toIR().root as any).exprs[0][1];
  assert.deepEqual(clrNode.by, []);
  assert.deepEqual(clrNode.orderBy.map((k: any) => k.expr.name), ["ts", "seq"]);
  assert.equal(compiled(cleared), "E-ORDER");
});

test("S1, S7, S10, S20 [fixture]: annotated uniqueKeys supplies uniqueness evidence without eventTime and never activates on inferred entityKeys (#195, decision 0108)", () => {
  const { trades } = tables();
  // Right side with annotated entityKeys + uniqueKeys (no eventTime needed).
  const keyedQuotes = tables({}, {}, { inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } }).quotes;
  const joined = trades.leftJoin(keyedQuotes, { on: "sym", suffix: "_q" });
  assert.equal(compiled(joined), "SQL");
  assert.deepEqual(joined.advise(), [], "uniqueKeys eliminates A-FANOUT without expect: m:1");
  assert.deepEqual(joined.ledger().entries, [
    { verdict: "assumed", source: "uniqueKeys", what: 'uniqueKeys: assumes rows are unique on entityKeys "sym"', verb: 1 },
  ]);

  // Mapped-key join renames right key before join and preserves uniqueKeys evidence cleanly.
  const mappedQuotes = tables({}, {}, { inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } }).quotes;
  const mapped = trades.leftJoin(mappedQuotes, { on: { venue: "sym" }, suffix: "_q" });
  assert.deepEqual(mapped.advise(), []);
  assert.equal(mapped.ledger().entries[0].source, "uniqueKeys");
  assert.match(mapped.ledger().entries[0].what, /"venue"/);

  // Order-dependent windows, latestBy, asofJoin, and limitBy accept uniqueKeys covering (partition + orderBy).
  const keyedTrades = tables({ entityKeys: ["sym"], uniqueKeys: true }).trades;
  const shifted = keyedTrades.assign((r: any) => ({ prev: r.px.shift(1, { orderBy: "sym" }) }));
  assert.equal(compiled(shifted), "SQL");
  assert.equal(shifted.ledger().entries[0].source, "uniqueKeys");
  const latest = keyedTrades.latestBy({ key: "venue", orderBy: "sym" });
  assert.deepEqual(latest.advise(), []);
  assert.equal(latest.ledger().entries[0].source, "uniqueKeys");
  const asof = trades.asofJoin(keyedQuotes, { on: ["sym"], time: ["ts", "ts"], tieBreak: ["seq"], suffix: "_q" });
  assert.deepEqual(asof.advise(), []);
  assert.equal(asof.ledger().entries[0].source, "uniqueKeys");
  const lb = keyedTrades.sortBy("sym").limitBy(1, { by: "venue" });
  assert.equal(compiled(lb), "SQL");

  // §8.5: inferred entityKeys + annotated uniqueKeys does NOT qualify as uniqueness evidence.
  const inferredQuotes = (catalog(snapshot(NONE, { inferred: { entityKeys: ["sym"] }, annotated: { uniqueKeys: true } })) as any).db.m.quotes;
  const inferredJoin = trades.leftJoin(inferredQuotes, { on: "sym", suffix: "_q" });
  assert.deepEqual(inferredJoin.advise().map((a: { code: string }) => a.code), ["A-FANOUT"]);
  assert.deepEqual(inferredJoin.ledger().entries, []);
});

test("L7, S1 [fixture]: first()/last() without orderBy compile to anyOrNull() when partition + pinned columns cover a unique key set (§8.4, #380)", () => {
  const { trades } = tables();
  // 1) Assumed law.unique("sym") + groupBy("sym") + last() without orderBy or eventTime.
  const assumedGrouped = trades
    .withRoles({ dimensions: [["sym", { enabled: true }]], measures: [["qty", { kind: "additive" }], ["px", { kind: "nonAdditive" }]] })
    .expect(law.unique("sym"), { assume: true })
    .groupBy("sym")
    .agg((r: any) => ({ qty: r.qty.sum(), px: r.px.last() }));
  assert.equal(compiled(assumedGrouped), "SQL");
  assert.match(assumedGrouped.sql().sql, /\banyOrNull\(_chdf_0\.`px`\) AS `px`/);
  assert.equal(assumedGrouped.ledger().entries[0]?.source, "law");

  // 2) Annotated uniqueKeys on entityKeys ("sym") works identically (including loaded IR against catalog).
  const keyedTrades = tables({ entityKeys: ["sym"], uniqueKeys: true }).trades;
  const keyedGrouped = keyedTrades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }));
  assert.equal(compiled(keyedGrouped), "SQL");
  assert.equal(keyedGrouped.ledger().entries[0]?.source, "uniqueKeys");
  const reloaded = (catalog(snapshot({ inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } }, NONE)) as any).frame(read(keyedGrouped));
  assert.equal(reloaded.sql().sql, keyedGrouped.sql().sql);

  // 3) Proved uniqueness from an earlier groupBy("sym") compiles first()/last() without orderBy and leaves an empty ledger.
  const provedGrouped = trades
    .groupBy("sym")
    .agg((r: any) => ({ px: r.px.max() }))
    .groupBy("sym")
    .agg((r: any) => ({ px: r.px.last() }));
  assert.equal(compiled(provedGrouped), "SQL");
  assert.deepEqual(provedGrouped.ledger(), { laws: [], entries: [] });

  // 4) Windowed first()/last().over({ by }) without orderBy also compiles when partition is unique.
  const windowed = keyedTrades.select((r: any) => ({ sym: r.sym, px: r.px.last().over({ by: "sym" }) }));
  assert.equal(compiled(windowed), "SQL");
  assert.match(windowed.sql().sql, /\banyOrNull\(_chdf_0\.`px`\) OVER \(PARTITION BY _chdf_0\.`sym`\)/);
  assert.equal((catalog(snapshot({ inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } }, NONE)) as any).frame(read(windowed)).sql().sql, windowed.sql().sql);

  // 5) Pinned constant column satisfies remaining key in law.unique("sym", "ts") so groupBy("ts") + last() compiles.
  const pinnedGrouped = trades
    .expect(law.unique("sym", "ts"), { assume: true })
    .filter((r: any) => r.sym.eq("AAPL"))
    .groupBy("ts")
    .agg((r: any) => ({ px: r.px.last() }));
  assert.equal(compiled(pinnedGrouped), "SQL");
  assert.match(pinnedGrouped.sql().sql, /\banyOrNull\(_chdf_0\.`px`\) AS `px`/);
});

test("§8.4 [fixture]: groupBy() preserves upstream unique key subsets and pinned constant columns satisfy totalOrder / limit / limitBy / join (#381)", () => {
  const { trades, quotes } = tables();
  const nonUnique = (frame: { advise(): readonly { code: string }[] }) => frame.advise().filter((a) => a.code === "A-NONUNIQUE-ORDER");

  // Upstream law.unique("sym") survives groupBy(["sym", "ts"]) when "sym" remains a bare group key.
  const groupedSubset = trades
    .expect(law.unique("sym"), { assume: true })
    .groupBy(["sym", "ts"])
    .agg((r: any) => ({ q: r.qty.sum() }))
    .sortBy("sym")
    .limit(13);
  assert.deepEqual(nonUnique(groupedSubset), []);

  // Upstream proved uniqueness survives renamed bare group keys too, while bucketed resample does not preserve non-bucket uniqueness.
  const provedSubset = trades
    .groupBy("sym")
    .agg((r: any) => ({ q: r.qty.sum(), ts: r.ts.max() }))
    .groupBy((r: any) => ({ s: r.sym, ts: r.ts }))
    .agg((r: any) => ({ q: r.q.sum() }))
    .expect(law.unique("s"));
  assert.equal(provedSubset.ledger().laws[0]?.verdict, "proved");

  // Pinned constant column via filter(eq) makes remaining key unique for sortBy().limit() and limitBy().
  const filteredSort = trades
    .expect(law.unique("sym", "ts"), { assume: true })
    .filter((r: any) => r.sym.eq("AAPL"))
    .sortBy("ts")
    .limit(13);
  assert.deepEqual(nonUnique(filteredSort), []);

  const filteredLimitBy = trades
    .expect(law.unique("sym", "ts", "seq"), { assume: true })
    .filter((r: any) => r.sym.eq("AAPL"))
    .sortBy("seq")
    .limitBy(2, { by: "ts" });
  assert.deepEqual(nonUnique(filteredLimitBy), []);

  // Keyless agg() (at most 1 output row) followed by limit() does not raise A-NONUNIQUE-ORDER.
  const keylessLimit = trades.agg((r: any) => ({ q: r.qty.sum() })).limit(1);
  assert.deepEqual(nonUnique(keylessLimit), []);

  // Pinned column on right side of join eliminates A-FANOUT when join key + pinned column cover unique key.
  const pinnedRight = quotes.expect(law.unique("sym", "ts"), { assume: true }).filter((r: any) => r.ts.eq("2026-01-01T00:00:00Z"));
  assert.deepEqual(trades.leftJoin(pinnedRight, { on: "sym", suffix: "_q" }).advise().filter((a: { code: string }) => a.code === "A-FANOUT"), []);
});

test("L7 [fixture]: subquery() accepts ungrouped agg(), limit(0|1), and pinned unique keys while refusing multi-row subplans with E-LAW (§8.4, #495)", () => {
  const { trades } = tables(SEQUENCED);
  assert.equal(compiled(trades.filter((r: any) => r.px.eq(subquery(trades.agg((x: any) => ({ m: x.px.max() })))))), "SQL");
  assert.equal(compiled(trades.filter((r: any) => r.sym.eq(subquery(trades.sortBy("ts", "seq").select("sym").limit(1))))), "SQL");
  assert.equal(compiled(trades.filter((r: any) => r.sym.eq(subquery(trades.select("sym").limit(0))))), "SQL");
  assert.equal(
    compiled(
      trades.filter((r: any) =>
        r.px.eq(
          subquery(
            trades
              .groupBy(["sym", "ts"])
              .agg((x: any) => ({ m: x.px.max() }))
              .filter((x: any) => [x.sym.eq("AAPL"), x.ts.eq("2026-01-01T00:00:00Z")])
              .select("m"),
          ),
        ),
      ),
    ),
    "SQL",
  );
  assert.equal(
    compiled(trades.filter((r: any) => r.sym.eq(subquery(trades.select("sym").distinct().filter((x: any) => x.sym.eq("AAPL")))))),
    "SQL",
  );

  // Unproved multi-row, limit(2), grouped agg, partially pinned, or assumed-only unique key subplans fail with E-LAW.
  assert.equal(compiled(trades.filter((r: any) => r.px.eq(subquery(trades.select("px"))))), "E-LAW");
  assert.equal(compiled(trades.filter((r: any) => r.px.eq(subquery(trades.sortBy("ts", "seq").select("px").limit(2))))), "E-LAW");
  assert.equal(compiled(trades.filter((r: any) => r.px.eq(subquery(trades.groupBy("sym").agg((x: any) => ({ m: x.px.max() })).select("m"))))), "E-LAW");
  assert.equal(compiled(trades.filter((r: any) => r.px.eq(subquery(trades.groupBy(["sym", "ts"]).agg((x: any) => ({ m: x.px.max() })).filter((x: any) => x.sym.eq("AAPL")).select("m"))))), "E-LAW");
  assert.equal(compiled(trades.filter((r: any) => r.px.eq(subquery(trades.expect(law.unique("sym"), { assume: true }).filter((x: any) => x.sym.eq("AAPL")).select("px"))))), "E-LAW");

  // 2-column frames fail with E-TYPE.
  assert.equal(refusal(() => subquery(trades.select("sym", "px") as never))?.code, "E-TYPE");

  // Unproved assumption inside an otherwise valid subquery propagates into the outer ledger.
  const assumed = trades.filter((r: any) =>
    r.px.eq(subquery(trades.expect(law.unique("sym"), { assume: true }).agg((x: any) => ({ m: x.px.max() })))),
  );
  assert.ok(assumed.ledger().entries.some((e: { verdict: string }) => e.verdict === "assumed"));
});

test("§4.2, §8.3, L7 [fixture]: law.between() and law.matches() prove only via upstream filters (never CHECKs), enforce { check: true }, and record { assume: true } (#513)", () => {
  const snap = snapshotOf([
    {
      database: "fin",
      table: "positions",
      engine: "MergeTree",
      sortingKey: ["fund_id"],
      primaryKey: ["fund_id"],
      constraints: [],
      columns: [
        { name: "fund_id", position: 1, typeText: "String", dtype: { kind: "string" }, keys: { sorting: true, primary: true, partition: false, sampling: false }, domain: { pattern: { standing: "declared", regex: "^fund:[a-z0-9_.-]+$", sources: ["constraint"] } } },
        { name: "rate", position: 2, typeText: "Float64", dtype: { kind: "float", bits: 64 }, keys: { sorting: false, primary: false, partition: false, sampling: false }, domain: { range: { standing: "declared", min: "0", max: "0.25", minExclusive: true } } },
      ],
      roles: { inferred: { identifiers: [["fund_id", { scheme: "fund" }]] }, annotated: {} },
    },
  ]);
  const pos = (catalog(snap).db as any).fin.positions;

  // Declared CHECK domain does NOT prove law.between / law.matches without an upstream filter (§4.2):
  assert.equal(compiled(pos.expect(law.between("rate", 0, 0.25, { minExclusive: true }))), "E-LAW");
  assert.equal(compiled(pos.expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"))), "E-LAW");

  // Filter strictly inside or equal to required bounds proves law.between statically:
  const provedBounds = pos
    .filter((r: any) => r.rate.gt(0).and(r.rate.le(0.25)))
    .expect(law.between("rate", 0, 0.25, { minExclusive: true }));
  assert.equal(compiled(provedBounds), "SQL");
  assert.deepEqual(provedBounds.ledger().laws.map((l: { verdict: string }) => l.verdict), ["proved"]);
  assert.deepEqual(provedBounds.ledger().entries, []);

  // Inclusive filter >= 0 does NOT prove strict > 0 (minExclusive: true):
  assert.equal(compiled(pos.filter((r: any) => r.rate.ge(0).and(r.rate.le(0.25))).expect(law.between("rate", 0, 0.25, { minExclusive: true }))), "E-LAW");
  // Tighter lower bound (0.01 >= 0.01) DOES prove > 0:
  assert.equal(compiled(pos.filter((r: any) => r.rate.ge(0.01).and(r.rate.lt(0.2))).expect(law.between("rate", 0, 0.25, { minExclusive: true }))), "SQL");

  // col.matches(pat) filter proves matching law.matches(col, pat), preserved across rename/select, cleared on overwrite assign:
  const provedMatch = pos.filter((r: any) => r.fund_id.matches("^fund:[a-z0-9_.-]+$")).select("fund_id", "rate").rename({ fund_id: "fid" }).expect(law.matches("fid", "^fund:[a-z0-9_.-]+$"));
  assert.equal(compiled(provedMatch), "SQL");
  assert.equal(compiled(pos.filter((r: any) => r.fund_id.matches("^fund:[a-z0-9_.-]+$")).assign((r: any) => ({ fund_id: r.fund_id.str.lower() })).expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"))), "E-LAW");

  // { check: true } compiles parameterized check query; { assume: true } records ledger assumption:
  const checked = pos
    .expect(law.between("rate", 0, 0.25, { minExclusive: true }), { check: true })
    .expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"), { check: true });
  const sqlRes = checked.sql();
  assert.equal(sqlRes.checks.length, 2);
  assert.ok(sqlRes.checks[0]!.sql.includes("match(_chdf_chk.`fund_id`") && !sqlRes.checks[0]!.sql.includes("^fund:"));
  assert.ok(sqlRes.checks[1]!.sql.includes("_chdf_chk.`rate` >") && !sqlRes.checks[1]!.sql.includes("0.25"));
  assert.deepEqual(checked.ledger().laws.map((l: { verdict: string }) => l.verdict), ["checked", "checked"]);

  const assumed = pos
    .expect(law.between("rate", 0, 0.25, { minExclusive: true }), { assume: true })
    .expect(law.matches("fund_id", "^fund:[a-z0-9_.-]+$"), { assume: true });
  assert.equal(compiled(assumed), "SQL");
  assert.equal(assumed.ledger().entries.length, 2);
  assert.ok(assumed.ledger().entries.every((e: { verdict: string; source: string }) => e.verdict === "assumed" && e.source === "law"));
});

test("S10 [fixture]: argMax()/argMin() emit A-NONUNIQUE-ORDER without uniqueness evidence and record role assumptions in ledger() (#521)", () => {
  const { trades } = tables();
  const sequenced = tables(SEQUENCED).trades;
  const nonUnique = (frame: { advise(): readonly { code: string; message?: string }[] }) =>
    frame.advise().filter((a) => a.code === "A-NONUNIQUE-ORDER");

  // 1. Without uniqueness evidence across groupBy().agg(), agg(), window over/cum/roll, and resample(): raises A-NONUNIQUE-ORDER.
  const aggUnproved = trades.groupBy("sym").agg((r: any) => ({ px: r.px.argMax(r.ts) }));
  assert.equal(compiled(aggUnproved), "SQL");
  assert.equal(nonUnique(aggUnproved).length, 1);
  assert.match(nonUnique(aggUnproved)[0]!.message ?? "", /argMax\("px"\).*within "sym".*\(S10\)/);

  const wholeUnproved = trades.agg((r: any) => ({ px: r.px.argMin(r.ts) }));
  assert.equal(nonUnique(wholeUnproved).length, 1);
  assert.match(nonUnique(wholeUnproved)[0]!.message ?? "", /argMin\("px"\) key "ts" has no uniqueness proof/);

  const overUnproved = trades.select((r: any) => ({ sym: r.sym, px: r.px.argMax(r.ts).over({ by: r.sym }) }));
  assert.equal(nonUnique(overUnproved).length, 1);

  const resampleUnproved = trades.resample("1h", { on: "ts", by: "sym" }).agg((r: any) => ({ px: r.px.argMax(r.ts) }));
  assert.equal(nonUnique(resampleUnproved).length, 1);

  // 2. Partial key missing tieBreakSeq still lacks evidence -> A-NONUNIQUE-ORDER and no tieBreakSeq ledger entry.
  const partialRole = sequenced.groupBy("sym").agg((r: any) => ({ px: r.px.argMax(r.ts) }));
  assert.equal(nonUnique(partialRole).length, 1);
  assert.equal(partialRole.ledger().entries.length, 0);

  // 3. Covering annotated tieBreakSeq in groupBy().agg(), .over({ by }), and resample().agg() clears A-NONUNIQUE-ORDER and records role in ledger().
  const roleAgg = sequenced.groupBy("sym").agg((r: any) => ({ px: r.px.argMax([r.ts, r.seq]) }));
  assert.deepEqual(nonUnique(roleAgg), []);
  assert.equal(roleAgg.ledger().entries.length, 1);
  assert.equal(roleAgg.ledger().entries[0]?.source, "role");
  assert.match(roleAgg.ledger().entries[0]?.what ?? "", /tieBreakSeq/);

  const roleOver = sequenced.select((r: any) => ({ sym: r.sym, px: r.px.argMin([r.ts, r.seq]).over({ by: r.sym }) }));
  assert.deepEqual(nonUnique(roleOver), []);
  assert.equal(roleOver.ledger().entries[0]?.source, "role");

  const roleCum = sequenced.assign((r: any) => ({ px: r.px.argMax([r.ts, r.seq]).cum({ by: r.sym, orderBy: ["ts", "seq"] }) }));
  assert.deepEqual(nonUnique(roleCum), []);
  assert.equal(roleCum.ledger().entries.length, 1);

  const roleResample = sequenced.resample("1h", { on: "ts", by: "sym" }).agg((r: any) => ({ px: r.px.argMax([r.ts, r.seq]) }));
  assert.deepEqual(nonUnique(roleResample), []);
  assert.equal(roleResample.ledger().entries[0]?.source, "role");

  // 4. Reloaded IR against matching catalog preserves identical SQL, zero A-NONUNIQUE-ORDER, and tieBreakSeq ledger entry.
  const seqCat = catalog(snapshot({ inferred: {}, annotated: SEQUENCED }, NONE)) as any;
  const reloaded = seqCat.frame(read(roleAgg));
  assert.equal(reloaded.sql().sql, roleAgg.sql().sql);
  assert.deepEqual(nonUnique(reloaded), []);
  assert.deepEqual(reloaded.ledger(), roleAgg.ledger());

  // 5. uniqueKeys, uniqueOrder, expect(law.unique), pinned filter + remaining key, and atMostOneRow all satisfy S10 without A-NONUNIQUE-ORDER.
  const uniqueKeyed = tables({ entityKeys: ["sym"], uniqueKeys: true }).trades;
  assert.deepEqual(nonUnique(uniqueKeyed.select((r: any) => ({ sym: r.sym, px: r.px.argMax(r.ts).over({ by: r.sym }) }))), []);
  assert.equal(uniqueKeyed.select((r: any) => ({ sym: r.sym, px: r.px.argMax(r.ts).over({ by: r.sym }) })).ledger().entries[0]?.source, "uniqueKeys");

  const ordered = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).trades;
  assert.deepEqual(nonUnique(ordered.groupBy("sym").agg((r: any) => ({ px: r.px.argMax(r.ts) }))), []);

  const lawAssumed = trades.expect(law.unique("sym", "ts"), { assume: true }).groupBy("sym").agg((r: any) => ({ px: r.px.argMax(r.ts) }));
  assert.deepEqual(nonUnique(lawAssumed), []);

  const pinned = trades.expect(law.unique("sym", "ts"), { assume: true }).filter((r: any) => r.sym.eq("AAPL")).agg((r: any) => ({ px: r.px.argMin(r.ts) }));
  assert.deepEqual(nonUnique(pinned), []);

  const oneRowAgg = trades.agg((r: any) => ({ px: r.px.max() })).agg((r: any) => ({ px: r.px.argMax(r.px) }));
  assert.deepEqual(nonUnique(oneRowAgg), []);

  const orderedLimit1 = sequenced.sortBy("sym", "ts", "seq").limit(1).agg((r: any) => ({ px: r.px.argMax(r.ts) }));
  assert.deepEqual(nonUnique(orderedLimit1), []);

  // 6. Windowed argMax()/argMin() inside filter() and sortBy() also audit S10 and record role assumptions.
  const filterUnproved = trades.filter((r: any) => r.px.eq(r.px.argMax(r.ts).over({ by: r.sym })));
  assert.equal(nonUnique(filterUnproved).length, 1);
  const filterRole = sequenced.filter((r: any) => r.px.eq(r.px.argMax([r.ts, r.seq]).over({ by: r.sym })));
  assert.deepEqual(nonUnique(filterRole), []);
  assert.equal(filterRole.ledger().entries[0]?.source, "role");

  const sortUnproved = trades.sortBy((r: any) => r.px.argMin(r.ts).over({ by: r.sym }));
  assert.equal(nonUnique(sortUnproved).length, 1);
  const sortRole = sequenced.sortBy((r: any) => r.px.argMin([r.ts, r.seq]).over({ by: r.sym }));
  assert.deepEqual(nonUnique(sortRole), []);
  assert.equal(sortRole.ledger().entries[0]?.source, "role");
});

test("L7, S10 [fixture]: extended law.between, law.in, filter-proved law.notNull, and sort-key argMax/argMin evidence (#539)", () => {
  const f = tableRef("ev", "e539", {
    id: t.Int64,
    sym: t.String,
    opt: t.Nullable(t.Int64),
    opt2: t.Nullable(t.String),
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    b: t.Bool,
    e: t.Enum("A", "B", "C"),
  });

  // 1. Extended law.between (Date, Date32, DateTime64, bigint, String, and one-sided min/max)
  const provedBetween = f
    .filter((r) => [
      r.d.ge("2025-01-01"),
      r.d.le("2025-12-31"),
      r.d32.gt("2024-01-01"),
      r.ts.ge("2025-01-01T00:00:00Z"),
      r.ts.lt("2026-01-01T00:00:00Z"),
      r.id.ge(10n),
      r.id.le(9007199254740995n),
      r.sym.ge("A"),
      r.sym.le("M"),
    ])
    .expect(law.between("d", "2025-01-01", "2025-12-31"))
    .expect(law.between("d32", { min: "2024-01-01", minExclusive: true }))
    .expect(law.between("ts", "2025-01-01T00:00:00Z", "2026-01-01T00:00:00Z", { maxExclusive: true }))
    .expect(law.between("id", { min: 10n }))
    .expect(law.between("id", { max: 9007199254740995n }))
    .expect(law.between("sym", "A", "Z"));
  assert.equal(provedBetween.ledger().laws.every((l) => l.verdict === "proved"), true);
  assert.equal(provedBetween.sql().checks.length, 0);

  // Unproved one-sided / typed between fails with E-LAW unless checked or assumed
  assert.throws(() => f.expect(law.between("id", { min: 0n })).sql(), (err: unknown) => err instanceof ChdfError && err.code === "E-LAW");
  assert.throws(() => f.expect(law.between("d", "2025-01-01", "2025-12-31")).sql(), (err: unknown) => err instanceof ChdfError && err.code === "E-LAW");
  const checkedBetween = f
    .expect(law.between("d", { min: "2025-01-01" }), { check: true })
    .expect(law.between("id", { max: 9007199254740995n }), { check: true })
    .expect(law.between("sym", { min: "A", max: "Z" }), { assume: true });
  assert.equal(checkedBetween.sql().checks.length, 2);
  assert.deepEqual(checkedBetween.ledger().laws.map((l) => l.verdict), ["assumed", "checked", "checked"]);

  // 2. law.in proved via filter, closed Enum/Bool domains, checked, assumed, and refused when unproved
  const provedIn = f
    .filter((r) => [r.sym.isIn(["AAPL", "MSFT"]), r.id.eq(42n)])
    .expect(law.in("sym", ["AAPL", "MSFT", "NVDA"]))
    .expect(law.in("id", [42n, 99n]))
    .expect(law.in("e", ["A", "B", "C"]))
    .expect(law.in("b", [true, false]));
  assert.equal(provedIn.ledger().laws.every((l) => l.verdict === "proved"), true);
  assert.throws(() => f.expect(law.in("e", ["A", "EXTRA"])), (err: unknown) => err instanceof ChdfError && err.code === "E-VALUE");
  assert.throws(() => f.expect(law.in("sym", ["AAPL"])).sql(), (err: unknown) => err instanceof ChdfError && err.code === "E-LAW");
  assert.throws(() => f.expect(law.in("e", ["A", "B"])).sql(), (err: unknown) => err instanceof ChdfError && err.code === "E-LAW");
  const checkedIn = f.expect(law.in("sym", ["AAPL", "MSFT"]), { check: true });
  assert.equal(checkedIn.sql().checks.length, 1);
  assert.equal(checkedIn.ledger().laws[0]?.verdict, "checked");

  // 3. Filter-proved law.notNull: positive proofs and soundness clearances (OR, outer join, union)
  const nnFilter = f.filter((r) => r.opt.notNull()).expect(law.notNull("opt"));
  assert.equal(nnFilter.ledger().laws[0]?.verdict, "proved");
  assert.equal(f.filter((r) => r.opt.gt(0)).expect(law.notNull("opt")).ledger().laws[0]?.verdict, "proved");
  assert.equal(f.filter((r) => r.opt2.matches("^ok")).expect(law.notNull("opt2")).ledger().laws[0]?.verdict, "proved");
  assert.equal(f.filter((r) => r.opt.isIn([1n, 2n])).expect(law.notNull("opt")).ledger().laws[0]?.verdict, "proved");
  assert.equal(f.filter((r) => r.opt.notNull()).rename({ opt: "opt_r" }).expect(law.notNull("opt_r")).ledger().laws[0]?.verdict, "proved");
  assert.equal(
    f.filter((r) => r.opt.eq(1n).or(r.opt.eq(2n))).expect(law.notNull("opt")).ledger().laws[0]?.verdict,
    "proved",
  );
  // Soundness: OR with an unproven branch does NOT prove notNull
  assert.throws(
    () => f.filter((r) => r.opt.notNull().or(r.id.gt(0))).expect(law.notNull("opt")).sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
  );
  // Soundness: leftJoin clears right-side filter-proved notNull
  const rhs = tableRef("ev", "r539", { id: t.Int64, r_opt: t.Nullable(t.Int64) }).filter((r) => r.r_opt.notNull());
  assert.throws(
    () => f.leftJoin(rhs, { on: "id", expect: "m:1" }).expect(law.notNull("r_opt")).sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-LAW",
  );
  // Soundness: union only preserves notNull when EVERY branch proves it
  const nnA = f.filter((r) => r.opt.notNull()).select("opt");
  const nnB = f.select("opt");
  assert.throws(() => nnA.union(nnB).expect(law.notNull("opt")).sql(), (err: unknown) => err instanceof ChdfError && err.code === "E-LAW");
  assert.equal(nnA.union(nnA).expect(law.notNull("opt")).ledger().laws[0]?.verdict, "proved");

  // 4. Sort-key argMax/argMin S10 uniqueness evidence
  const seq = f.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "id" });
  assert.equal(seq.groupBy("sym").agg((r) => ({ p: r.px.argMax(r.ts.desc()) })).advise().some((a) => a.code === "A-NONUNIQUE-ORDER"), true);
  assert.equal(seq.groupBy("sym").agg((r) => ({ p: r.px.argMax(r.ts.desc(), r.id.asc()) })).advise().some((a) => a.code === "A-NONUNIQUE-ORDER"), false);
  assert.equal(seq.groupBy("sym").agg((r) => ({ p: r.px.argMin([r.ts.asc({ nulls: "first" }), r.id.desc()]) })).advise().some((a) => a.code === "A-NONUNIQUE-ORDER"), false);
});

test("L11 [fixture]: (decision 0191, #577) multi-law expect() (array and variadic) and dynamic law.in() match chained expect() identically in IR, hash, source, ledger, and checks", () => {
  const f = tableRef("ev", "t577", {
    id: t.Int64,
    sym: t.String,
    qty: t.UInt32,
    opt: t.Nullable(t.Int64),
  });

  // Dynamic string[] and number[] arrays work without `as const` or tuple casts.
  const allowedSyms: string[] = ["AAPL", "MSFT"];
  const allowedQtys: number[] = [1, 10, 100];
  const filtered = f.filter((r) => [r.sym.isIn(allowedSyms), r.qty.isIn(allowedQtys), r.opt.notNull()]);

  const lawA = law.in("sym", allowedSyms);
  const lawB = law.in("qty", allowedQtys);
  const lawC = law.notNull("opt");

  const chained = filtered.expect(lawA).expect(lawB).expect(lawC);
  const arrayForm = filtered.expect([lawA, lawB, lawC]);
  const variadicForm = filtered.expect(lawA, lawB, lawC);

  assert.equal(canonicalize(arrayForm.toIR()), canonicalize(chained.toIR()));
  assert.equal(canonicalize(variadicForm.toIR()), canonicalize(chained.toIR()));
  assert.equal(planHash(arrayForm.toIR()), planHash(chained.toIR()));
  assert.equal(planHash(variadicForm.toIR()), planHash(chained.toIR()));
  assert.equal(toSource(arrayForm.toIR()), toSource(chained.toIR()));
  assert.equal(toSource(variadicForm.toIR()), toSource(chained.toIR()));
  assert.deepEqual(arrayForm.ledger(), chained.ledger());
  assert.deepEqual(variadicForm.ledger(), chained.ledger());
  assert.equal(variadicForm.ledger().laws.length, 3);
  assert.equal(variadicForm.ledger().laws.every((l) => l.verdict === "proved"), true);

  // Shared trailing ExpectOptions (`{ check: true }` and `{ assume: true }`) match chained calls.
  const checkChained = f.expect(law.unique("id"), { check: true }).expect(law.notNull("opt"), { check: true });
  const checkArray = f.expect([law.unique("id"), law.notNull("opt")], { check: true });
  const checkVar = f.expect(law.unique("id"), law.notNull("opt"), { check: true });
  assert.equal(canonicalize(checkArray.toIR()), canonicalize(checkChained.toIR()));
  assert.equal(canonicalize(checkVar.toIR()), canonicalize(checkChained.toIR()));
  assert.deepEqual(checkArray.sql().checks, checkChained.sql().checks);
  assert.deepEqual(checkVar.sql().checks, checkChained.sql().checks);
  assert.equal(checkVar.sql().checks.length, 2);

  const assumeChained = f.expect(law.unique("id"), { assume: true }).expect(law.notNull("opt"), { assume: true });
  const assumeArray = f.expect([law.unique("id"), law.notNull("opt")], { assume: true });
  const assumeVar = f.expect(law.unique("id"), law.notNull("opt"), { assume: true });
  assert.equal(canonicalize(assumeArray.toIR()), canonicalize(assumeChained.toIR()));
  assert.equal(canonicalize(assumeVar.toIR()), canonicalize(assumeChained.toIR()));
  assert.deepEqual(assumeVar.ledger(), assumeChained.ledger());

  // Runtime validation for empty law.in() arrays and malformed expect() calls.
  const emptyList: string[] = [];
  assert.equal(refusal(() => law.in("sym", emptyList))?.code, "E-TYPE");
  assert.equal(refusal(() => (f.expect as any)())?.code, "E-TYPE");
  assert.equal(refusal(() => f.expect([]))?.code, "E-TYPE");
  assert.equal(refusal(() => (f.expect as any)([law.notNull("sym")], { assume: true }, "extra"))?.code, "E-TYPE");
  assert.equal(refusal(() => (f.expect as any)(law.notNull("sym"), { unknownOpt: true }))?.code, "E-TYPE");
  assert.equal(refusal(() => (f.expect as any)(law.notNull("sym"), law.unique("id"), { unknownOpt: true }))?.code, "E-TYPE");
  assert.equal(refusal(() => (f.expect as any)(law.notNull("sym"), { check: true, assume: true }))?.code, "E-TYPE");
  assert.equal(refusal(() => (f.expect as any)(law.notNull("sym"), { assume: true }, law.unique("id")))?.code, "E-TYPE");
});

test("S1, L7 [fixture]: (decision 0203, #611) ntile/nthValue require total order & record ledger assumptions while percentRank/cumeDist require an order and accept partial order", () => {
  const { trades: plain } = tables();
  const { trades: sequenced } = tables(SEQUENCED);
  const { trades: uniqueOrd } = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true });
  const catalogSnap = snapshot(NONE, NONE);

  // 1. Missing orderBy (and no eventTime role) fails with E-ORDER for ALL four kernels in BOTH ledger() and sql().
  const missingCases: readonly [string, (f: any) => any][] = [
    ["ntile", (f) => f.select((r: any) => ({ sym: r.sym, v: ntile(4).over({ by: "sym" }) }))],
    ["nthValue", (f) => f.select((r: any) => ({ sym: r.sym, v: nthValue(r.px, 2).over({ by: "sym" }) }))],
    ["percentRank", (f) => f.select((r: any) => ({ sym: r.sym, v: percentRank().over({ by: "sym" }) }))],
    ["cumeDist", (f) => f.select((r: any) => ({ sym: r.sym, v: cumeDist().over({ by: "sym" }) }))],
  ];
  for (const [label, buildFrame] of missingCases) {
    const f = buildFrame(plain);
    assert.equal(refusal(() => f.ledger())?.code, "E-ORDER", `${label} missing orderBy must fail ledger() with E-ORDER`);
    assert.equal(refusal(() => f.sql())?.code, "E-ORDER", `${label} missing orderBy must fail sql() with E-ORDER`);
    // External loaded plans enforce the exact same E-ORDER check.
    assert.equal(refusal(() => (catalog(catalogSnap) as any).frame(read(f)).sql())?.code, "E-ORDER", `${label} missing orderBy on loadPlan must fail with E-ORDER`);
  }

  // 2. Non-unique orderBy: ntile & nthValue fail E-ORDER (tie-dependent, S1); percentRank & cumeDist succeed (tie-invariant, partial order suffices).
  for (const [label, buildFrame] of [
    ["ntile", (f: any) => f.select((r: any) => ({ sym: r.sym, v: ntile(4, { orderBy: "ts" }).over({ by: "sym" }) }))],
    ["nthValue", (f: any) => f.select((r: any) => ({ sym: r.sym, v: nthValue(r.px, 2, { orderBy: "ts" }).over({ by: "sym" }) }))],
  ] as const) {
    const nonUnique = buildFrame(plain);
    const err = refusal(() => nonUnique.sql());
    assert.equal(err?.code, "E-ORDER", `${label} non-unique orderBy must fail sql() with E-ORDER`);
    assert.equal(refusal(() => nonUnique.ledger())?.code, "E-ORDER", `${label} non-unique orderBy must fail ledger() with E-ORDER`);
    // Same refusal on sequenced table when tieBreakSeq ("seq") is omitted from orderBy.
    const seqPartial = buildFrame(sequenced);
    const seqErr = refusal(() => seqPartial.sql());
    assert.equal(seqErr?.code, "E-ORDER", `${label} omitting tieBreakSeq must fail E-ORDER`);
    assert.match(seqErr!.message, /seq/, `${label} error should hint missing tieBreakSeq column`);
    // Loaded external plan enforces the same non-unique refusal.
    assert.equal(refusal(() => (catalog(catalogSnap) as any).frame(read(nonUnique)).sql())?.code, "E-ORDER", `${label} non-unique orderBy on loadPlan must fail E-ORDER`);
  }

  for (const [label, buildFrame] of [
    ["percentRank", (f: any) => f.select((r: any) => ({ sym: r.sym, v: percentRank({ orderBy: "ts" }).over({ by: "sym" }) }))],
    ["cumeDist", (f: any) => f.select((r: any) => ({ sym: r.sym, v: cumeDist({ orderBy: "ts" }).over({ by: "sym" }) }))],
  ] as const) {
    const partial = buildFrame(plain);
    assert.equal(compiled(partial), "SQL", `${label} partial order should compile`);
    assert.deepEqual(partial.ledger().entries, [], `${label} partial order should require no uniqueness assumption`);
    const loaded = (catalog(catalogSnap) as any).frame(read(partial));
    assert.equal(compiled(loaded), "SQL", `${label} partial order on loadPlan should compile`);
  }

  // 3. Total order via tieBreakSeq / uniqueOrder / proved / checked / assumed succeeds for ntile & nthValue and records role assumptions in ledger().
  for (const [label, makeDefault, makeExplicit] of [
    [
      "ntile",
      (f: any) => f.select((r: any) => ({ sym: r.sym, v: ntile(4).over({ by: "sym" }) })),
      (f: any) => f.select((r: any) => ({ sym: r.sym, v: ntile(4, { orderBy: "ts" }).over({ by: "sym" }) })),
    ],
    [
      "nthValue",
      (f: any) => f.select((r: any) => ({ sym: r.sym, v: nthValue(r.px, 2).over({ by: "sym" }) })),
      (f: any) => f.select((r: any) => ({ sym: r.sym, v: nthValue(r.px, 2, { orderBy: "ts" }).over({ by: "sym" }) })),
    ],
  ] as const) {
    // tieBreakSeq role assumption recorded in ledger()
    const viaSeq = makeDefault(sequenced);
    assert.equal(compiled(viaSeq), "SQL", `${label} with tieBreakSeq should compile`);
    assert.equal(viaSeq.ledger().entries.length, 1, `${label} should record one role assumption`);
    assert.equal(viaSeq.ledger().entries[0].source, "role");
    assert.match(viaSeq.ledger().entries[0].what, /tieBreakSeq/);

    // uniqueOrder role assumption recorded in ledger()
    const viaUniqueOrd = makeExplicit(uniqueOrd);
    assert.equal(compiled(viaUniqueOrd), "SQL", `${label} with uniqueOrder should compile`);
    assert.equal(viaUniqueOrd.ledger().entries.length, 1, `${label} should record one uniqueOrder assumption`);
    assert.equal(viaUniqueOrd.ledger().entries[0].source, "uniqueOrder");

    // Proved uniqueness (after groupBy) compiles with zero assumptions
    const proved = makeExplicit(plain.groupBy(["sym", "ts"]).agg((r: any) => ({ px: r.px.sum() })));
    assert.equal(compiled(proved), "SQL", `${label} on proved unique frame should compile`);
    assert.deepEqual(proved.ledger().entries, [], `${label} on proved unique frame needs zero assumptions`);

    // Checked uniqueness via expect(law.unique(...), { check: true }) compiles and attaches check query
    const checked = makeExplicit(plain.expect(law.unique("sym", "ts"), { check: true }));
    assert.equal(compiled(checked), "SQL", `${label} with checked uniqueness should compile`);
    assert.equal(checked.sql().checks.length, 1, `${label} with checked uniqueness keeps runtime check`);

    // Assumed uniqueness via expect(law.unique(...), { assume: true }) compiles and records law assumption
    const assumed = makeExplicit(plain.expect(law.unique("sym", "ts"), { assume: true }));
    assert.equal(compiled(assumed), "SQL", `${label} with assumed uniqueness should compile`);
    assert.deepEqual(
      assumed.ledger().entries.map((e: { source: string }) => e.source),
      ["law"],
      `${label} with assumed uniqueness records law entry in ledger()`,
    );
  }
});

test("L7 [fixture]: (decision 0214, #620) inner join preserves right-side uniqueness when left is unique on join keys, and 1:1 join derives join-key uniqueness", () => {
  const left = tableRef("ev", "jl", { lid: t.Int32, k: t.String }).sortBy("lid").dedup("k");
  const right = tableRef("ev", "jr", { rid: t.Int32, k: t.String }).sortBy("rid").dedup("rid");
  const rightUniqK = tableRef("ev", "jrk", { rid: t.Int32, k: t.String }).sortBy("rid").dedup("k");

  // 1:m inner join (left proved unique on k, right proved unique on rid) preserves right's unique(rid)
  const oneToMany = left.join(right, { on: "k", expect: "1:m" });
  assert.equal(oneToMany.expect(law.unique("rid")).ledger().laws[0]?.verdict, "proved");
  // leftJoin does NOT preserve right's unique(rid) because unmatched left rows emit duplicate NULL/default right keys
  assert.equal(refusal(() => left.leftJoin(right, { on: "k", expect: "1:m" }).expect(law.unique("rid")).sql())?.code, "E-LAW");

  // 1:1 inner/left join derives unique(k) when both sides are proved unique on k (and k is non-nullable)
  const oneToOne = left.join(rightUniqK, { on: "k", expect: "1:1" });
  assert.equal(oneToOne.expect(law.unique("k")).ledger().laws[0]?.verdict, "proved");
});

test("S9, L7 [fixture]: join and asofJoin uniqueness and domain proofs map right columns without colliding onto existing _right columns (#663, H-20)", () => {
  const left = tableRef("ev", "h20_l", { id: t.Int32, ts: t.DateTime("UTC"), x: t.String })
    .sortBy("id")
    .dedup("id");
  const rightRaw = tableRef("ev", "h20_r", {
    id: t.Int32,
    ts: t.DateTime("UTC"),
    code: t.Nullable(t.Int32),
    code_right: t.Nullable(t.Int32),
  });
  const rightFiltered = rightRaw
    .filter((r) => r.code.between(10, 20))
    .sortBy("id", "ts")
    .dedup("code");

  // Inner join: right has BOTH `code` and `code_right`, left has neither -> proofs stay on `code`, NOT `code_right`.
  const inner = left.join(rightFiltered, { on: "id" });
  assert.equal(inner.expect(law.unique("code")).ledger().laws[0]?.verdict, "proved");
  assert.equal(inner.expect(law.between("code", 10, 20)).ledger().laws[0]?.verdict, "proved");
  assert.equal(inner.expect(law.notNull("code")).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => inner.expect(law.unique("code_right")).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => inner.expect(law.between("code_right", 10, 20)).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => inner.expect(law.notNull("code_right")).ledger())?.code, "E-LAW");

  // Left join: `code` keeps bounds (notNull stripped by outer join), `code_right` gets no proof.
  const leftJ = left.leftJoin(rightFiltered, { on: "id" });
  assert.equal(leftJ.expect(law.between("code", 10, 20)).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => leftJ.expect(law.notNull("code")).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => leftJ.expect(law.between("code_right", 10, 20)).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => leftJ.expect(law.notNull("code_right")).ledger())?.code, "E-LAW");

  // asofJoin (inner & left): `code` keeps its domain proofs; `code_right` gets none.
  const asofInner = left.asofJoin(rightFiltered, { on: "id", time: "ts", how: "inner", tieBreak: "unique" });
  assert.equal(asofInner.expect(law.between("code", 10, 20)).ledger().laws[0]?.verdict, "proved");
  assert.equal(asofInner.expect(law.notNull("code")).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => asofInner.expect(law.between("code_right", 10, 20)).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => asofInner.expect(law.notNull("code_right")).ledger())?.code, "E-LAW");

  const asofLeft = left.asofJoin(rightFiltered, { on: "id", time: "ts", how: "left", tieBreak: "unique" });
  assert.equal(asofLeft.expect(law.between("code", 10, 20)).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => asofLeft.expect(law.between("code_right", 10, 20)).ledger())?.code, "E-LAW");

  // asofJoin validateMatch statusAs literally named `code_right`: does not steal `code`'s domain proof.
  const rightSingle = tableRef("ev", "h20_rs", { id: t.Int32, ts: t.DateTime("UTC"), code: t.String })
    .filter((r) => r.code.eq("valid"));
  const asofStatus = left.asofJoin(rightSingle, {
    on: "id",
    time: "ts",
    how: "inner",
    tieBreak: "unique",
    validateMatch: { valid: (r) => r.code.eq("valid"), as: "code_right" },
  });
  assert.equal(asofStatus.expect(law.in("code", ["valid"])).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => asofStatus.expect(law.in("code_right", ["valid"])).ledger())?.code, "E-LAW");

  // Positive control: when left DOES have `code`, right's `code` really maps to `code_right`.
  const leftWithCode = tableRef("ev", "h20_lc", { id: t.Int32, code: t.Nullable(t.Int32) })
    .sortBy("id")
    .dedup("id");
  const rightOnlyCode = tableRef("ev", "h20_rc", { id: t.Int32, code: t.Nullable(t.Int32) })
    .filter((r) => r.code.between(10, 20))
    .sortBy("id")
    .dedup("code");
  const collided = leftWithCode.join(rightOnlyCode, { on: "id" });
  assert.equal(collided.expect(law.unique("code_right")).ledger().laws[0]?.verdict, "proved");
  assert.equal(collided.expect(law.between("code_right", 10, 20)).ledger().laws[0]?.verdict, "proved");
  assert.equal(collided.expect(law.notNull("code_right")).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => collided.expect(law.unique("code")).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => collided.expect(law.between("code", 10, 20)).ledger())?.code, "E-LAW");
  assert.equal(refusal(() => collided.expect(law.notNull("code")).ledger())?.code, "E-LAW");

  // LocalFrame parity for H-20.
  const localL = toLocal(
    fromRows([{ id: 1, x: "a" }], { columns: { id: t.Int32, x: t.String } }),
  ).sortBy("id").dedup("id");
  const localR = toLocal(
    fromRows([{ id: 1, code: 15, code_right: null }], { columns: { id: t.Int32, code: t.Nullable(t.Int32), code_right: t.Nullable(t.Int32) } }),
  ).filter((r) => r.code.between(10, 20)).sortBy("id").dedup("code");
  const localInner = localL.join(localR, { on: "id" });
  assert.equal(localInner.expect(law.unique("code")).ledger().laws[0]?.verdict, "proved");
  assert.equal(localInner.expect(law.between("code", 10, 20)).ledger().laws[0]?.verdict, "proved");
  assert.equal(refusal(() => localInner.expect(law.unique("code_right")))?.code, "E-LAW");
  assert.equal(refusal(() => localInner.expect(law.between("code_right", 10, 20)))?.code, "E-LAW");
  assert.equal(refusal(() => localInner.expect(law.notNull("code_right")))?.code, "E-LAW");
});

test("S1, S7, L7 [fixture]: ledger().entries records left-side assumed uniqueKeys/uniqueOrder in fullJoin, innerJoin, leftJoin, sortBy().limit(), limit(), and limitBy() (#663, H-28)", () => {
  const keyedTrades = tables({ entityKeys: ["sym"], uniqueKeys: true }).trades;
  const ordTrades = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).trades;
  const seqTrades = tables(SEQUENCED).trades;
  const { trades: plainTrades, quotes: plainQuotes } = tables();
  const rightUniqSym = plainQuotes.groupBy("sym").agg((r: any) => ({ bid: r.bid.max() }));
  const rightUniqSymTs = plainQuotes.groupBy(["sym", "ts"]).agg((r: any) => ({ bid: r.bid.max() }));
  const rightUniqSeq = plainQuotes.groupBy(["sym", "seq"]).agg((r: any) => ({ bid: r.bid.max() }));

  // 1. fullJoin: left-side uniqueKeys and uniqueOrder recorded in ledger().entries (both when right is unique and when right is not).
  const fullKeyed = keyedTrades.select("sym", "px").fullJoin(rightUniqSym, { on: "sym" });
  assert.ok(fullKeyed.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));
  assert.deepEqual(fullKeyed.advise().filter((a: { code: string }) => a.code === "A-FANOUT"), []);
  const fullKeyedUniqRightMissing = keyedTrades.select("sym", "px").fullJoin(plainQuotes.select("sym", "bid"), { on: "sym" });
  assert.ok(fullKeyedUniqRightMissing.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));
  const fullOrd = ordTrades.select("sym", "ts", "px").fullJoin(rightUniqSymTs, { on: ["sym", "ts"] });
  assert.ok(fullOrd.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueOrder"));

  // 2. innerJoin: left-side uniqueKeys/uniqueOrder used to derive right-side or join-key uniqueness recorded in ledger().entries.
  const innerRightKey = keyedTrades.select("sym", "px").join(rightUniqSeq, { on: "sym" });
  assert.ok(innerRightKey.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));
  assert.ok(innerRightKey.sortBy("sym", "seq").limit(5).ledger().entries.some((e: { source: string }) => e.source === "uniqueKeys"));
  const innerOrd = ordTrades.select("sym", "ts", "px").join(rightUniqSymTs, { on: ["sym", "ts"] });
  assert.ok(innerOrd.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueOrder"));
  // Negative control: innerJoin where right has no uniqueness & expect is m:m does not rely on left uniqueKeys.
  const innerUnused = keyedTrades.select("sym", "px").join(plainQuotes.select("sym", "bid"), { on: "sym" });
  assert.deepEqual(innerUnused.ledger().entries, []);

  // 3. leftJoin: deriving join-key uniqueness from left uniqueKeys records uniqueKeys so downstream order verbs never see an empty ledger.
  const leftDerives = keyedTrades.select("sym", "px").leftJoin(rightUniqSym, { on: "sym" });
  assert.ok(leftDerives.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));
  const leftDownstream = leftDerives.agg((r: any) => ({ f: r.px.first({ orderBy: "sym" }) }));
  assert.equal(compiled(leftDownstream), "SQL");
  assert.ok(leftDownstream.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));

  // 4. sortBy().limit(), pinned limit(), and limitBy()/dedup() record assumed uniqueKeys/uniqueOrder/tieBreakSeq.
  const sortLimKey = keyedTrades.sortBy("sym").limit(5);
  assert.deepEqual(sortLimKey.advise().filter((a: { code: string }) => a.code === "A-NONUNIQUE-ORDER"), []);
  assert.ok(sortLimKey.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));

  const sortLimOrd = ordTrades.sortBy("sym", "ts").limit(5);
  assert.deepEqual(sortLimOrd.advise().filter((a: { code: string }) => a.code === "A-NONUNIQUE-ORDER"), []);
  assert.ok(sortLimOrd.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueOrder"));

  const sortLimSeq = seqTrades.sortBy("sym", "ts", "seq").limit(5);
  assert.ok(sortLimSeq.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "role"));

  const pinnedLim = keyedTrades.filter((r: any) => r.sym.eq("AAPL")).limit(1);
  assert.deepEqual(pinnedLim.advise().filter((a: { code: string }) => a.code === "A-NONUNIQUE-ORDER"), []);
  assert.ok(pinnedLim.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));

  const ordDedup = ordTrades.sortBy("ts").dedup("sym");
  assert.deepEqual(ordDedup.advise().filter((a: { code: string }) => a.code === "A-NONUNIQUE-ORDER"), []);
  assert.ok(ordDedup.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueOrder"));

  const roleAlreadyUniqueDedup = keyedTrades.dedup("sym");
  assert.deepEqual(roleAlreadyUniqueDedup.advise().filter((a: { code: string }) => a.code === "A-NONUNIQUE-ORDER"), []);
  assert.ok(roleAlreadyUniqueDedup.ledger().entries.some((e: { source: string; verdict: string }) => e.verdict === "assumed" && e.source === "uniqueKeys"));

  // Proved unique frames record zero assumptions.
  const provedSortLim = plainTrades.groupBy("sym").agg((r: any) => ({ qty: r.qty.sum() })).sortBy("sym").limit(5);
  assert.deepEqual(provedSortLim.ledger().entries, []);
  const provedDedup = plainTrades.groupBy("sym").agg((r: any) => ({ qty: r.qty.sum() })).dedup("sym");
  assert.deepEqual(provedDedup.ledger().entries, []);

  // Loaded IR round-trip preserves ledger entries identically.
  const keyCat = catalog(snapshot({ inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } }, NONE)) as any;
  assert.deepEqual(keyCat.frame(read(sortLimKey)).ledger(), sortLimKey.ledger());
  assert.deepEqual(keyCat.frame(read(fullKeyed)).ledger(), fullKeyed.ledger());
  assert.deepEqual(keyCat.frame(read(innerRightKey)).ledger(), innerRightKey.ledger());
});

test("L6, S11 [fixture]: approximateColumns() accurately attributes approximation across join, semiJoin, antiJoin, asofJoin, unpivot, and explode (#663, M-19)", () => {
  const approxOf = (f: any): readonly string[] => {
    const a2 = approximateColumns(f.node, f.cols);
    const a3 = approximateColumns(f.node, f.cols, sourceColsOf(f));
    assert.deepEqual(a2, a3, "2-arg and 3-arg approximateColumns must agree");
    const sealed = seal({ q: f }, { target: "handlers" });
    assert.deepEqual(sealed.manifest.queries[0]!.approximate ?? [], a3, "seal() manifest approximate must match");
    return a3;
  };

  const leftBase = tableRef("ap", "l", { id: t.Int32, ts: t.DateTime("UTC"), metric: t.UInt64, other: t.Int32 });
  const rightSrc = tableRef("ap", "r", { id: t.Int32, ts: t.DateTime("UTC"), x: t.Float64, y: t.String });
  const rightApproxSame = rightSrc.groupBy("id").agg((r) => ({ metric: r.y.nunique({ approx: true }) }));

  // 1. Join collision: right's approximate `metric` becomes `metric_right`; left's exact `metric` is NOT tainted.
  const joined = leftBase.join(rightApproxSame, { on: "id" });
  assert.deepEqual(approxOf(joined), ["metric_right"]);
  assert.deepEqual(approxOf(joined.select("id", "metric")), []);

  // 2. Join where right has BOTH approx `code` and exact `code_right` (left has neither): ONLY `code` is approximate.
  const leftNoCode = tableRef("ap", "l2", { id: t.Int32, other: t.Int32 });
  const rightBothCodes = rightSrc.groupBy("id").agg((r) => ({
    code: r.y.nunique({ approx: true }),
    code_right: count(),
  }));
  assert.deepEqual(approxOf(leftNoCode.join(rightBothCodes, { on: "id" })), ["code"]);

  // 3. semiJoin / antiJoin keep ONLY left-side approximate columns.
  assert.deepEqual(approxOf(leftBase.semiJoin(rightApproxSame, { on: "id" })), []);
  assert.deepEqual(approxOf(leftBase.antiJoin(rightApproxSame, { on: "id" })), []);
  const leftApprox = rightSrc.groupBy("id").agg((r) => ({ l_approx: r.y.nunique({ approx: true }), exact_c: count() }));
  assert.deepEqual(approxOf(leftApprox.semiJoin(rightApproxSame, { on: "id" })), ["l_approx"]);
  assert.deepEqual(approxOf(leftApprox.antiJoin(rightApproxSame, { on: "id" })), ["l_approx"]);

  // 4. fullJoin merges join keys: approximate right join key taints merged key, non-key still remaps accurately.
  const leftFull = tableRef("ap", "lf", { k: t.UInt64, metric: t.UInt64 });
  const rightFull = rightSrc.groupBy("id").agg((r) => ({ k: r.y.nunique({ approx: true }), metric: r.y.nunique({ approx: true }) }));
  assert.deepEqual(approxOf(leftFull.fullJoin(rightFull, { on: "k" })), ["k", "metric_right"]);

  // 5. asofJoin remaps colliding right approx column without tainting left's exact column.
  const rightAsof = rightSrc.groupBy("id", "ts").agg((r) => ({ metric: r.y.nunique({ approx: true }) }));
  assert.deepEqual(approxOf(leftBase.asofJoin(rightAsof, { on: "id", time: "ts" })), ["metric_right"]);

  // 6. unpivot propagates approximation from any melted approx column to `valueAs`, never to `nameAs`, keeping untouched approx cols.
  const aggWide = rightSrc.groupBy("id").agg((r) => ({
    exact_a: r.x.mean(),
    exact_b: r.x.max(),
    approx_q: r.x.quantile(0.95, { approx: true }),
    keep_approx: r.y.nunique({ approx: true }),
  }));
  assert.deepEqual(
    approxOf(aggWide.unpivot({ columns: ["exact_a", "approx_q"], nameAs: "metric_name", valueAs: "metric_val" })),
    ["keep_approx", "metric_val"],
  );
  assert.deepEqual(
    approxOf(aggWide.unpivot({ columns: ["exact_a", "exact_b"], nameAs: "metric_name", valueAs: "metric_val" })),
    ["approx_q", "keep_approx"],
  );

  // 7. explode propagates approximation from approximate array column to `as` and preserves unaffected columns.
  const aggArr = rightSrc.groupBy("id").agg((r) => ({
    qs: r.x.quantiles([0.5, 0.9], { approx: true }),
    exact_arr: r.x.quantiles([0.5, 0.9]),
    keep_approx: r.y.nunique({ approx: true }),
  }));
  assert.deepEqual(approxOf(aggArr.explode("qs", { as: "q" })), ["qs", "keep_approx", "q"]);
  assert.deepEqual(approxOf(aggArr.explode("qs", { as: "q" }).drop("qs")), ["keep_approx", "q"]);
  assert.deepEqual(approxOf(aggArr.explode("qs")), ["qs", "keep_approx"]);
  assert.deepEqual(approxOf(aggArr.explode("exact_arr", { as: "eq" })), ["qs", "keep_approx"]);
});

test("S10, S20, L7 [fixture]: asofJoin() defaults tieBreak to unique from algebraically proved uniqueness and emits zero assumed ledger entries (#663, L-07)", () => {
  const { trades, quotes } = tables();
  const provedGrouped = quotes.groupBy(["sym", "ts"]).agg((r: any) => ({ bid: r.bid.max() }));
  const provedDedup = quotes.select("sym", "ts", "bid").distinct().sortBy("sym", "ts", "bid").dedup("sym", "ts");
  const provedLatest = quotes.select("sym", "ts", "bid").distinct().latestBy({ key: ["sym", "ts"], orderBy: "bid" });
  const provedResampled = quotes.resample("1m", { on: "ts", by: "sym" }).agg((r: any) => ({ bid: r.bid.max() }));
  const provedPinned = quotes.filter((r: any) => r.sym.eq("AAPL")).groupBy(["sym", "ts"]).agg((r: any) => ({ bid: r.bid.max() }));

  // Omitted tieBreak defaults to "unique" with zero assumed ledger entries and zero A-NONUNIQUE-ORDER.
  for (const [label, rightFrame, opts] of [
    ["groupBy(sym, ts)", provedGrouped, { on: "sym", time: "ts", suffix: "_q" }],
    ["dedup(sym, ts)", provedDedup, { on: "sym", time: "ts", suffix: "_q" }],
    ["latestBy(sym, ts)", provedLatest, { on: "sym", time: "ts", suffix: "_q" }],
    ["resample(1m, by: sym)", provedResampled, { on: "sym", time: "ts", suffix: "_q" }],
    ["pinned sym + groupBy", provedPinned, { time: "ts", suffix: "_q" }],
  ] as const) {
    const joined = trades.asofJoin(rightFrame, opts);
    assert.equal((joined.toIR().root as any).tieBreak, "unique", `${label}: defaults tieBreak to "unique"`);
    assert.equal(compiled(joined), "SQL", `${label}: compiles`);
    assert.deepEqual(joined.advise().filter((a: { code: string }) => a.code === "A-NONUNIQUE-ORDER"), [], `${label}: no A-NONUNIQUE-ORDER`);
    assert.deepEqual(joined.ledger().entries, [], `${label}: zero assumed ledger entries`);
    assert.doesNotThrow(() => seal({ q: joined }, { target: "handlers", noAssumptions: true }), `${label}: passes seal({ noAssumptions: true })`);
    const reloaded = (catalog(snapshot(NONE, NONE)) as any).frame(read(joined));
    assert.deepEqual(reloaded.ledger().entries, [], `${label}: reloaded IR keeps zero assumptions`);
  }

  // Explicit tieBreak: "unique" on proved or checked right frame logs zero assumed tieBreak entries.
  const explicitProved = trades.asofJoin(provedGrouped, { on: "sym", time: "ts", tieBreak: "unique", suffix: "_q" });
  assert.deepEqual(explicitProved.ledger().entries, []);
  const checkedRight = quotes.expect(law.unique("sym", "ts"), { check: true });
  const explicitChecked = trades.asofJoin(checkedRight, { on: "sym", time: "ts", tieBreak: "unique", suffix: "_q" });
  assert.deepEqual(explicitChecked.ledger().entries, []);

  // Unproved right frame with explicit tieBreak: "unique" or role-only uniqueOrder STILL records assumed tieBreak entry.
  const unprovedExplicit = trades.asofJoin(quotes, { on: "sym", time: "ts", tieBreak: "unique", suffix: "_q" });
  assert.deepEqual(unprovedExplicit.ledger().entries.map((e: { source: string }) => e.source), ["tieBreak"]);
  const roleOrdQuotes = tables({}, {}, { inferred: {}, annotated: { entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true } }).quotes;
  const roleDefaulted = trades.asofJoin(roleOrdQuotes, { on: "sym", time: "ts", suffix: "_q" });
  assert.deepEqual(roleDefaulted.ledger().entries.map((e: { source: string }) => e.source), ["tieBreak"]);

  // LocalFrame parity for L-07.
  const localT = toLocal(
    fromRows([{ sym: "AAPL", ts: new Date("2026-01-01T00:01:00Z"), px: 100 }], { columns: { sym: t.String, ts: t.DateTime("UTC"), px: t.Float64 } }),
  );
  const localQ = toLocal(
    fromRows([{ sym: "AAPL", ts: new Date("2026-01-01T00:00:00Z"), bid: 99 }], { columns: { sym: t.String, ts: t.DateTime("UTC"), bid: t.Float64 } }),
  ).groupBy("sym", "ts").agg((r) => ({ bid: r.bid.max() }));
  const localAsof = localT.asofJoin(localQ, { on: "sym", time: "ts", suffix: "_q" });
  assert.deepEqual(localAsof.ledger().entries, []);
  assert.deepEqual(localAsof.advise().filter((a) => a.code === "A-NONUNIQUE-ORDER"), []);
});

test("S1, L7, L12 [fixture]: lossless temporal cast() preserves uniqueness evidence and E-ORDER surfaces upstream RoleDrop causes across Frame and LocalFrame (#674, decision 0226)", () => {
  const { trades } = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true });

  // 1. Lossless temporal cast preserves uniqueOrder & uniqueness evidence for total-order operations.
  const widened = trades.cast({ ts: t.DateTime64(6, "UTC") });
  assert.equal(compiled(widened.groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "SQL");
  const reloadedWidened = (catalog(snapshot({ inferred: {}, annotated: { entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true } }, NONE)) as any).frame(
    read(widened.groupBy("sym").agg((r: any) => ({ f: r.px.first() }))),
  );
  assert.equal(compiled(reloadedWidened), "SQL");

  // 2. Lossy temporal cast drops eventTime/uniqueOrder -> downstream order-dependent agg fails with E-ORDER naming the RoleDrop!
  const lossyCast = trades.cast({ ts: t.Date32 });
  const lossyErr = refusal(() => lossyCast.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) })).sql())!;
  assert.equal(lossyErr.code, "E-ORDER");
  assert.match(lossyErr.message, /was dropped at verb \d+:/);
  assert.match(lossyErr.message, /uniqueOrder|eventTime/);

  // 3. Dropping tieBreakSeq via drop("seq") or duplicating join surfaces the upstream RoleDrop in E-ORDER.
  const { trades: seqTrades, quotes } = tables(SEQUENCED);
  const droppedSeq = seqTrades.drop("seq");
  const seqErr = refusal(() => droppedSeq.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) })).sql())!;
  assert.equal(seqErr.code, "E-ORDER");
  assert.match(seqErr.message, /tieBreakSeq "seq" was dropped at verb \d+:/);

  const dupJoined = seqTrades.join(quotes, { on: "sym", suffix: "_q" });
  const dupErr = refusal(() => dupJoined.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: ["ts", "seq"] }) })).sql())!;
  assert.equal(dupErr.code, "E-ORDER");
  assert.match(dupErr.message, /tieBreakSeq "seq" was dropped at verb \d+:/);

  // 4. Never-declared frame fails with E-ORDER without a spurious "was dropped" note.
  const { trades: plainTrades } = tables({});
  const plainErr = refusal(() => plainTrades.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) })).sql())!;
  assert.equal(plainErr.code, "E-ORDER");
  assert.doesNotMatch(plainErr.message, /was dropped at verb/);

  // 5. LocalFrame parity for lossless temporal cast uniqueness and E-ORDER RoleDrop cause.
  const localT = toLocal(
    fromRows(
      [
        { sym: "AAPL", ts: new Date("2026-01-01T00:00:00Z"), seq: 1n, px: 100 },
        { sym: "AAPL", ts: new Date("2026-01-01T00:01:00Z"), seq: 2n, px: 105 },
      ],
      { columns: { sym: t.String, ts: t.DateTime("UTC"), seq: t.UInt64, px: t.Float64 } },
    ),
  ).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });

  assert.doesNotThrow(() => localT.cast({ ts: t.DateTime64(3, "UTC") }).groupBy("sym").agg((r) => ({ f: r.px.first() })).collect());
  const localErr = refusal(() => localT.drop("seq").groupBy("sym").agg((r) => ({ f: r.px.first({ orderBy: "ts" }) })).collect())!;
  assert.equal(localErr.code, "E-ORDER");
  assert.match(localErr.message, /tieBreakSeq "seq" was dropped at verb \d+:/);
});
