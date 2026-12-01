// Uniqueness evidence, total order, laws and the ledger (issue #29; spec §8.3, §8.4; L7; S1; decisions/0049).
//
//   - L7, S1: what depends on the order of rows compiles only where its partition and its order cover a key set with
//     uniqueness evidence; otherwise E-ORDER, before anything that has no lowering refuses by name.
//   - §8.4: where evidence comes from (the algebra, annotated roles, laws), what keeps it and what loses it, and that an
//     inferred role is never evidence.
//   - §8.3: a law stated with expect is proved, or checked, or assumed, or it is E-LAW; and it writes no SQL.
//   - The ledger: every law with its verdict and everything relied on without proof, the same from a chain, from a plan as
//     data and from sql(), and the same after a round trip through JSON.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Ledger, Roles, TableRoles } from "../spec/contracts.ts";
import { ChdfError, canonicalize, catalog, denseRank, law, loadPlan, rank, rowNumber, t } from "../src/index.ts";
import { snapshot, tablesOf } from "./roles.ts";

const NONE: TableRoles = { inferred: {}, annotated: {} };
/** The trades and the quotes of test/roles.ts, as a catalog gives them, with these roles. */
const tables = (annotated: Roles = {}, inferred: Roles = {}, quotes: TableRoles = NONE): { trades: any; quotes: any } => tablesOf({ trades: { inferred, annotated }, quotes }) as never;
const SEQUENCED: Roles = { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" };

/** The refusal of a call, or nothing: its code and message. */
function refusal(run: () => unknown): ChdfError | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, String(error));
    return error;
  }
  return undefined;
}
/** What compiling a frame meets: its code, or SQL. An order that is total compiles where its operation has a lowering, and meets the lowering where it has none. */
const compiled = (frame: { sql(): unknown }): string => refusal(() => frame.sql())?.code ?? "SQL";
const read = (frame: { toIR(): unknown }): unknown => loadPlan(canonicalize(frame.toIR() as never), { mode: "safe" });

// ---- L7, S1: a total order ------------------------------------------------------------------------

test("L7 [fixture]: an order-dependent operation compiles only where its order is total, and an order that is not total is E-ORDER before anything refuses by name", () => {
  const { trades } = tables(SEQUENCED);
  // The event time and the tie-break are the order where none is given, and with the entity keys they tell rows apart.
  assert.equal(compiled(trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "SQL");
  // The builder wrote them into the plan (§8.5, decision 0058).
  assert.deepEqual(trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() })).toIR().root.measures[0][1].options.orderBy, [{ expr: { kind: "col", name: "ts" }, dir: "asc", nulls: "last" }, { expr: { kind: "col", name: "seq" }, dir: "asc", nulls: "last" }]);
  // Across symbols the same time and tie-break can come twice: E-ORDER, and it says what is missing.
  const across = refusal(() => trades.agg((r: any) => ({ f: r.px.first() })).sql())!;
  assert.equal(across.code, "E-ORDER");
  assert.match(across.message, /^E-ORDER: The first of "px" depends on the order of rows, and its order by "ts", "seq", the frame's event time and tie-break, covers no key set with uniqueness evidence/);

  // Each operation that depends on the order of rows, in a partition that the keys cover and in one they do not.
  const cases: [string, (r: any) => unknown, (r: any) => unknown][] = [
    ["last", (r) => r.px.last(), (r) => r.px.last({ orderBy: "ts" })],
    ["ewm", (r) => r.px.ewm({ halflife: { rows: 3 }, orderBy: ["ts", "seq"] }), (r) => r.px.ewm({ halflife: "1h", orderBy: "ts" })],
  ];
  for (const [kernel, total, partial] of cases) {
    assert.equal(compiled(trades.groupBy("sym").agg((r: any) => ({ m: total(r) }))), "SQL", kernel);
    assert.equal(compiled(trades.groupBy("sym").agg((r: any) => ({ m: partial(r) }))), "E-ORDER", kernel);
  }
  // What would make it total is said: the column of the nearest key set that the partition and the order lack.
  assert.match(across.message, /Add "sym" to the partition or to the order: with them it covers a key set that tells rows apart\.$/);
  // An order by expressions alone names no column, and covers nothing.
  assert.match(refusal(() => trades.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: [r.qty.add(1)] }) })).sql())!.message, /its order, by expressions alone, which name no column, covers no key set|its partition by "sym" and its order, by expressions alone, which name no column, cover no key set/);
  // A bucket is coarser than the column it rounds: it bounds no partition by that column (a resample has no lowering yet; ledger() says what compiling will).
  const grouped = tables().trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  assert.equal(refusal(() => grouped.resample("1h", { on: "ts" }).agg((r: any) => ({ f: r.q.first({ orderBy: "sym" }) })).ledger())?.code, "E-ORDER");
  assert.equal(refusal(() => grouped.resample("1h", { on: "ts", by: "sym" }).agg((r: any) => ({ f: r.q.first({ orderBy: "ts" }) })).ledger())?.code, undefined);
  // A shift, a running total and a window of rows, by their partition and their order: all three compile (#232, #254, #255).
  for (const [what, make, total] of [
    ["shift", (r: any, by: unknown) => r.px.shift(1, { by }), "SQL"],
    ["cum", (r: any, by: unknown) => r.qty.sum().cum({ by }), "SQL"],
    ["roll over rows", (r: any, by: unknown) => r.qty.sum().roll({ rows: 3, by }), "SQL"],
  ] as const) {
    assert.equal(compiled(trades.select((r: any) => ({ v: make(r, "sym") }))), total, what);
    assert.equal(compiled(trades.select((r: any) => ({ v: make(r, []) }))), "E-ORDER", what);
  }
  // A rank (decision 0073): rowNumber needs a total order, and rank and denseRank only an order, since rows that tie share a place.
  assert.equal(compiled(trades.select(() => ({ v: rowNumber({ orderBy: "ts" }).over({ by: "sym" }) }))), "E-ORDER");
  assert.equal(compiled(trades.select(() => ({ v: rowNumber().over({ by: "sym" }) }))), "SQL");
  assert.equal(compiled(trades.select(() => ({ v: rank({ orderBy: "px" }).over() }))), "SQL");
  assert.equal(compiled(trades.select(() => ({ v: denseRank({ orderBy: "px" }).over({ by: "sym" }) }))), "SQL");
  assert.equal(compiled(tables().trades.select(() => ({ v: rank().over() }))), "E-ORDER");
  // A reduction in a window is evaluated in the window's partition, which compiles under over (#253), and its order is written by
  // the projection that takes it, as an aggregation writes it (§8.5); a window over time has no order of rows to need.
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
  assert.equal(refusal(() => tables().trades.select((r: any) => ({ v: r.qty.sum().roll({ window: "1h" }) })))?.code, "E-TYPE");
});

test("S1 [fixture]: with no orderBy and no event time there is no order at all, and an order that is not total is the same refusal through the builders, as a plan, and from a catalog", () => {
  const plain = tables().trades;
  const none = refusal(() => plain.agg((r: any) => ({ f: r.px.first() })).sql())!;
  assert.equal(none.message, "E-ORDER: The first of \"px\" depends on the order of rows, and has none: no orderBy is given and the frame has no event time (S1). Pass orderBy, or declare eventTime with tieBreakSeq.");
  // A plan as data is held to the catalog it is given to: its roles decide, and so the same plan can compile over one and not another.
  const plan = tables(SEQUENCED).trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }));
  const over = (roles: TableRoles): string => refusal(() => (catalog(snapshot(roles, NONE)) as any).frame(read(plan)).sql())?.code ?? "SQL";
  assert.deepEqual([over({ inferred: {}, annotated: SEQUENCED }), over(NONE)], ["SQL", "E-ORDER"]);
  // The plan names its order, which the builder wrote in (§8.5). One that names none, which no builder writes, is refused, whatever
  // the catalog's roles: a role writes no SQL, so they do not supply one.
  const bare = JSON.parse(canonicalize(plan.toIR() as never));
  delete bare.root.measures[0][1].options.orderBy;
  const unordered = refusal(() => (catalog(snapshot({ inferred: {}, annotated: SEQUENCED }, NONE)) as any).frame(loadPlan(JSON.stringify(bare), { mode: "safe" })).sql())!;
  assert.equal(unordered.message, "E-ORDER: first() in this plan names no order: a builder writes the frame's event time and tie-break into the plan, and this plan was not written that way (S1, spec §8.5). Give it orderBy, or build the chain again: the builder writes the order in.");
  // The chain and the plan it wrote say the same, with the same words.
  const chain = tables(SEQUENCED).trades.agg((r: any) => ({ f: r.px.first() }));
  assert.equal(refusal(() => (catalog(snapshot({ inferred: {}, annotated: SEQUENCED }, NONE)) as any).frame(read(chain)).sql())?.message, refusal(() => chain.sql())?.message);
  // ledger() refuses what compiling refuses.
  assert.equal(refusal(() => chain.ledger())?.code, "E-ORDER");
  // Building is not compiling: the chain builds, and the plan it writes loads.
  assert.equal(typeof chain.toIR(), "object");
});

// ---- §8.4: evidence ---------------------------------------------------------------------------------

test("§8.4: an annotated tieBreakSeq or uniqueOrder is evidence, an inferred role never is, and the ledger says which assumption an order rested on", () => {
  const ledger = (frame: any): Ledger => frame.ledger();
  const keyed = tables(SEQUENCED).trades.groupBy("sym").agg((r: any) => ({ f: r.px.first() }));
  assert.deepEqual(ledger(keyed), { laws: [], entries: [{ verdict: "assumed", source: "role", what: 'tieBreakSeq "seq": no two rows share the entity keys "sym", the event time "ts" and the tie-break "seq"', verb: 1 }] });
  const unique = tables({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true }).trades.select((r: any) => ({ d: r.px.shift(1, { by: "sym" }) }));
  assert.deepEqual(ledger(unique).entries, [{ verdict: "assumed", source: "uniqueOrder", what: 'uniqueOrder: no two rows share the entity keys "sym" and the event time "ts"', verb: 1 }]);
  // An inferred event time is the default order (§8.5), and not evidence: the same chain is E-ORDER.
  const guessed = tables({ tieBreakSeq: "seq" }, { eventTime: "ts", entityKeys: ["sym"] }).trades;
  assert.equal(compiled(guessed.groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "E-ORDER");
  assert.equal(compiled(guessed.withRoles({ eventTime: "ts", entityKeys: ["sym"] }).groupBy("sym").agg((r: any) => ({ f: r.px.first() }))), "SQL");
  // What the algebra proves needs no assumption: a group is one row.
  const proved = tables().trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() })).select((r: any) => ({ d: r.q.shift(1, { by: "sym", orderBy: "ts" }) }));
  assert.deepEqual(ledger(proved), { laws: [], entries: [] });
  // Roles that go lose what they stood for: a union cannot tell its rows apart. A union has no lowering yet, which pass 1 says
  // first; ledger() says what compiling it will.
  const { trades } = tables(SEQUENCED);
  assert.equal(refusal(() => trades.union(trades).groupBy("sym").agg((r: any) => ({ f: r.px.first() })).ledger())?.code, "E-ORDER");
});

test("§8.4: evidence is kept by the verbs that keep a row once and its columns, and lost by those that can repeat a row or change a column", () => {
  const plain = tables().trades;
  const grouped = plain.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  const holds = (frame: any, ...keys: [string, ...string[]]): string => refusal(() => frame.expect(law.unique(...keys)).ledger())?.code ?? "proved";
  assert.equal(holds(grouped, "sym", "ts"), "proved");
  assert.equal(holds(grouped, "sym", "ts", "q"), "proved");
  assert.equal(holds(grouped, "sym"), "E-LAW");
  // Kept where each column remains, under the name it has now.
  assert.equal(holds(grouped.filter((r: any) => r.q.gt(1)).sortBy("ts").limit(3), "sym", "ts"), "proved");
  assert.equal(holds(grouped.rename({ sym: "s" }), "s", "ts"), "proved");
  assert.equal(holds(grouped.select((r: any) => ({ at: r.ts, s: r.sym })), "s", "at"), "proved");
  assert.equal(holds(grouped.assign((r: any) => ({ q: r.q.mul(2) })), "sym", "ts"), "proved");
  // Lost where a column goes or is given another value. NaN made NULL is not the column: two NaNs and a NULL become one value.
  assert.equal(holds(grouped.drop("ts"), "sym"), "E-LAW");
  assert.equal(holds(grouped.assign((r: any) => ({ ts: r.ts })).assign((r: any) => ({ sym: r.sym.str.lower() })), "sym", "ts"), "E-LAW");
  assert.equal(holds(plain.groupBy("px").agg((r: any) => ({ q: r.qty.sum() })).nanToNull(), "px"), "E-LAW");
  // distinct, valueCounts, distinctValues and the latest row of a key make their own.
  assert.equal(holds(plain.distinct(), ...(plain.cols.map((c: any) => c.name) as [string])), "proved");
  assert.equal(holds(plain.valueCounts("sym"), "value"), "proved");
  assert.equal(holds(plain.distinctValues("ts"), "value"), "proved");
  assert.equal(holds(plain.latestBy({ key: "sym", orderBy: "ts" }), "sym"), "proved");
  // A union of two frames whose rows are each unique can hold a row twice.
  assert.equal(holds(grouped.union(grouped), "sym", "ts"), "E-LAW");
  // A semi or an anti join and an as-of join give a left row once by what they are. A join that expects 1:1 or m:1 says so,
  // and a left row is once only as surely as that: the set is assumed, or checked where the join validates it. One that
  // expects neither can repeat a row.
  const { trades, quotes } = tables();
  const left = trades.groupBy(["sym", "ts"]).agg((r: any) => ({ q: r.qty.sum() }));
  for (const [how, kept] of [[{ how: "semi" }, "proved"], [{ how: "anti" }, "proved"], [{ expect: "m:1" }, "E-LAW"], [{ expect: "1:1", validate: true }, "E-LAW"], [{ expect: "1:m" }, "E-LAW"], [{}, "E-LAW"]] as const) {
    assert.equal(holds(left.join(quotes, { on: "sym", suffix: "_q", ...how }), "sym", "ts"), kept, JSON.stringify(how));
  }
  assert.equal(holds(left.asofJoin(quotes, { on: ["sym"], time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" }), "sym", "ts"), "proved");
  // As evidence for an order the assumed set serves, and the order rests on the join's expect, which the ledger lists.
  const joined = left.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" }).groupBy("sym").agg((r: any) => ({ f: r.q.first({ orderBy: "ts" }) }));
  assert.deepEqual(joined.ledger().entries.map((entry: { source: string }) => entry.source), ["joinExpect"]);
  assert.deepEqual(left.join(quotes, { on: "sym", expect: "m:1", validate: true, suffix: "_q" }).expect(law.unique("sym", "ts"), { check: true }).ledger().laws.map((one: { verdict: string }) => one.verdict), ["checked"]);
});

// ---- §8.3: laws -------------------------------------------------------------------------------------

test("§8.3: a law is proved, or checked, or assumed, or it is E-LAW; a proved one beats what its author accepted; and none writes SQL", () => {
  const plain = tables().trades;
  const ledger = (frame: any): Ledger => frame.ledger();
  assert.deepEqual(ledger(plain.expect(law.notNull("qty"))), { laws: [{ law: { kind: "notNull", columns: ["qty"] }, verdict: "proved" }], entries: [] });
  assert.equal(refusal(() => plain.expect(law.notNull("note")).ledger())?.message, 'E-LAW: The law notNull("note") is not proved: the type of "note" can hold NULL. State it with { check: true } to have a query check it when the plan runs, or with { assume: true } to rely on it unverified, which the ledger records.');
  assert.match(refusal(() => plain.expect(law.unique("sym")).sql())!.message, /^E-LAW: The law unique\("sym"\) is not proved: nothing proves a key set among those keys unique here \(an aggregation, distinct or the pick of the latest row proves one, and a join or a union that can repeat a row loses it\)\./);
  // Assumed: in the ledger, at the verb that stated it.
  assert.deepEqual(ledger(plain.filter((r: any) => r.qty.gt(1)).expect(law.unique("sym", "ts"), { assume: true })), {
    laws: [{ law: { kind: "unique", keys: ["sym", "ts"] }, verdict: "assumed" }],
    entries: [{ verdict: "assumed", source: "law", what: 'unique("sym", "ts")', verb: 2 }],
  });
  // Checked: offline ledger keeps `pending: true`, and `sql().checks` carries the duplicate-count query (W4).
  const checked = plain.expect(law.unique("sym"), { check: true });
  assert.deepEqual(ledger(checked).laws, [{ law: { kind: "unique", keys: ["sym"] }, verdict: "checked", pending: true }]);
  const checkedSql = checked.sql();
  assert.equal(checkedSql.checks.length, 1);
  assert.deepEqual(checkedSql.checks[0]!.law, { kind: "unique", keys: ["sym"] });
  assert.match(checkedSql.checks[0]!.sql, /GROUP BY _chdf_chk\.`sym` HAVING count\(\) > 1 LIMIT 1/);
  assert.deepEqual(checkedSql.ledger.laws, [{ law: { kind: "unique", keys: ["sym"] }, verdict: "checked", pending: true }]);
  // A plan as data with such a law compiles identically and emits the same check query.
  const fromData = (catalog(snapshot(NONE, NONE)) as any).frame(read(checked));
  assert.deepEqual(ledger(fromData), ledger(checked));
  assert.deepEqual(fromData.sql().checks, checkedSql.checks);
  // What is proved is proved, whatever its author would have accepted: no check to run, and nothing assumed.
  const proved = plain.expect(law.notNull("qty"), { assume: true }).expect(law.notNull("qty"), { check: true });
  assert.deepEqual(ledger(proved).laws.map((one) => one.verdict), ["proved", "proved"]);
  assert.deepEqual(proved.sql().checks, []);
  // The causal law is proved by checkCausal() (§8.2, R2 #236): clean frames prove it, non-causal frames refuse E-LAW unless assumed.
  assert.deepEqual(ledger(plain.expect(law.causal())).laws, [{ law: { kind: "causal", granularity: "time" }, verdict: "proved" }]);
  assert.equal(plain.expect(law.causal()).sql().sql, plain.sql().sql);
  const nonCausal = plain.assign((r: any) => ({ m: r.px.mean().over() }));
  assert.equal(refusal(() => nonCausal.expect(law.causal()).sql())?.code, "E-LAW");
  assert.equal(refusal(() => nonCausal.expect(law.causal(), { check: true }).sql())?.code, "E-LAW");
  assert.deepEqual(ledger(nonCausal.expect(law.causal(), { assume: true })).laws, [{ law: { kind: "causal", granularity: "time" }, verdict: "assumed" }]);
  // No law writes SQL, and an assumed uniqueness is evidence for an order later in the chain.
  assert.equal(plain.expect(law.notNull("qty")).expect(law.unique("sym", "ts"), { assume: true }).sql().sql, plain.sql().sql);
  assert.equal(compiled(plain.expect(law.unique("sym", "ts"), { assume: true }).groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) }))), "SQL");
  assert.equal(compiled(plain.groupBy("sym").agg((r: any) => ({ f: r.px.first({ orderBy: "ts" }) }))), "E-ORDER");
});

// ---- the ledger ---------------------------------------------------------------------------------------

test("§8.3: the ledger lists what a plan relied on without proof: assumed laws and roles, a join's expect with nothing to validate it, an as-of join's tieBreak, and a stated type", () => {
  const { trades, quotes } = tables();
  assert.deepEqual(trades.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" }).ledger().entries, [{ verdict: "assumed", source: "joinExpect", what: 'The join on "sym" expects m:1, and nothing validates it.', verb: 1 }]);
  // What is stated of nothing, the default m:m, claims nothing.
  assert.deepEqual(trades.join(quotes, { on: "sym", suffix: "_q" }).ledger(), { laws: [], entries: [] });
  assert.deepEqual(trades.asofJoin(quotes, { on: ["sym"], time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" }).ledger().entries.map((entry: { source: string }) => entry.source), ["tieBreak"]);
  assert.deepEqual(trades.select((r: any) => ({ id: r.sym.as(t.UUID) })).ledger().entries, [{ verdict: "assumed", source: "as", what: 'An expression of "id" is taken to be UUID.', verb: 1 }]);
  // What the other side of a join relied on is a claim about that frame: listed after this chain's, without a place on it.
  const laws = trades.expect(law.unique("sym"), { assume: true });
  const both = laws.join(quotes.expect(law.unique("sym"), { assume: true }), { on: "sym", expect: "1:1", suffix: "_q" }).ledger();
  assert.deepEqual(both.entries, [
    { verdict: "assumed", source: "law", what: 'unique("sym")', verb: 1 },
    { verdict: "assumed", source: "joinExpect", what: 'The join on "sym" expects 1:1, and nothing validates it.', verb: 2 },
    { verdict: "assumed", source: "law", what: 'unique("sym")' },
  ]);
  // A stated type, wherever a verb holds an expression, named by the output it makes; one relied on twice by a chain is listed once.
  assert.deepEqual(trades.select((r: any) => ({ a: r.sym.as(t.UUID), b: r.venue.as(t.UUID) })).ledger().entries.map((entry: { what: string }) => entry.what), ['An expression of "a" is taken to be UUID.', 'An expression of "b" is taken to be UUID.']);
  assert.equal(trades.join(quotes, { on: "sym", where: (l: any, r: any) => l.px.as(t.Float64).gt(r.px), suffix: "_q" }).ledger().entries[0].source, "as");
  assert.equal(trades.latestBy({ key: "sym", orderBy: [trades.c.px.as(t.Float64)] }).ledger().entries[0].source, "as");
  assert.deepEqual(both.laws, [{ law: { kind: "unique", keys: ["sym"] }, verdict: "assumed" }, { law: { kind: "unique", keys: ["sym"] }, verdict: "assumed" }]);
});

test("§8.3: the ledger is one from a chain, from the plan it wrote, and from sql(), and it survives a round trip through JSON", () => {
  const roles: TableRoles = { inferred: {}, annotated: SEQUENCED };
  const { trades } = tables(SEQUENCED);
  const frames: Record<string, any> = {
    "a proved law": trades.groupBy("sym").agg((r: any) => ({ n: r.qty.sum() })).expect(law.unique("sym")),
    "an assumed law and a proved one, merged into one node": trades.expect(law.notNull("qty")).expect(law.unique("sym", "ts", "seq"), { assume: true }).filter((r: any) => r.qty.gt(1)),
    "nothing relied on": trades.select("sym", "qty"),
  };
  for (const [what, frame] of Object.entries(frames)) {
    const ledger = frame.ledger();
    assert.deepEqual(JSON.parse(JSON.stringify(ledger)), ledger, `${what}: through JSON`);
    assert.deepEqual(frame.sql().ledger, ledger, `${what}: sql()`);
    assert.deepEqual((catalog(snapshot(roles, NONE)) as any).frame(read(frame)).ledger(), ledger, `${what}: the plan, from a catalog`);
    assert.ok(Object.isFrozen(ledger) && Object.isFrozen(ledger.laws) && Object.isFrozen(ledger.entries), what);
  }
});

test("S10 [fixture]: latestBy() raises A-NONUNIQUE-ORDER without uniqueness evidence, omits it when proven or role-assumed, and records role assumptions in the ledger (#232)", () => {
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
    { verdict: "assumed", source: "role", what: 'tieBreakSeq "seq": no two rows share the entity keys "sym", the event time "ts" and the tie-break "seq"', verb: 1 },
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

