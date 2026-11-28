// Roles (issue #29; spec §8, §8.1; L12; decisions/0047): what the columns of a frame mean, from a table of a
// catalog through every verb, and what a verb could not keep.
//
//   - L12, as a property: for every row of spec/data/verbs.json, over generated roles and generated calls,
//     `frame.roles()` is what the oracle of test/roles.ts makes of the row, every role that was not kept is
//     reported as dropped at the verb that could not keep it, and nothing that was kept is.
//   - `E-ROLE`: a measure aggregated against its kind does not build, and does not compile from a plan as data.
//   - A plan as data has the roles of the chain that wrote it (`rolesOf`, `catalog.frame`).
//   - Roles declared beside a snapshot and by `annotate` are a catalog of their own, and are held to its tables.
//   - A declaration of roles writes no SQL: a plan with one anywhere in it compiles to the SQL of the plan without.

import assert from "node:assert/strict";
import { test } from "node:test";
import verbs from "../spec/data/verbs.json" with { type: "json" };
import type { CatalogSnapshot, FrameRoles, Roles, TableRoles } from "../spec/contracts.ts";
import { ChdfError, canonicalize, catalog, count, fn, loadPlan, rolesOf, sql as rawSql, t, tableRef } from "../src/index.ts";
import { hashOf } from "../src/plan.ts";
import { applySteps, generateCase, rng, tableOf } from "./generate.ts";
import { ROW_OF, QUOTES, TRADES, drawCase, shrink, snapshot, tablesOf, violates } from "./roles.ts";

/** Every mutant of experiments/A7 is found within 1 600 of these cases. */
const CASES = Number(process.env["CHDF_ROLES_CASES"] ?? 2500);
const NONE: TableRoles = { inferred: {}, annotated: {} };
const hour = { kind: "fixed", ns: "3600000000000" } as const;

function refusal(run: () => unknown): { code: string; message: string } | undefined {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ChdfError, `threw something that is not a ChdfError: ${String(error)}`);
    return { code: error.code, message: error.message };
  }
  return undefined;
}
/** A plan as its canonical bytes, and read back from them. */
const bytes = (frame: { toIR(): unknown }): string => canonicalize(frame.toIR() as never);
const read = (text: string): any => loadPlan(text, { mode: "safe" });
/** The trades with these roles annotated, as a catalog gives them. */
const trades = (annotated: Roles, inferred: Roles = {}): any => tablesOf({ trades: { inferred, annotated }, quotes: NONE }).trades;
const dropped = (roles: FrameRoles): string[] => roles.dropped.map((drop) => `${drop.role}${drop.column === undefined ? "" : ` ${drop.column}`} @${drop.verb}`);

// ---- L12 -------------------------------------------------------------------------------------------

/** The rows whose check is the second row of the law, `L12/time`, due with the lowering that gives a bucket an end (M2). */
const TIME = ["resample().agg()"];
/** The rows nothing builds yet. Each is held to that below: the day one is built, this test fails until its row is exercised. */
const NOT_BUILT: Readonly<Record<string, () => unknown>> = {
  // A scan with FINAL is not a plan this version loads.
  FINAL: () => read(bytes(tableRef("m", "t", { x: t.UInt8 })).replace('"final":false', '"final":true')),
  "fn.*": () => (fn as unknown as Record<string, () => unknown>)["abs"]!(),
  sql: () => (rawSql as unknown as (text: string) => unknown)("1"),
};

test("L12 [property]: for every row of verbs.json, over generated roles and calls, a frame's roles are what the row gives, and every role that was not kept is reported as dropped, once, at the verb that could not keep it", () => {
  const rows = [...verbs.verbs.map((row) => row.name), ...verbs.propagation.map((row) => row.name)];
  // The oracle was written against these words. When a cell of the table changes, read the oracle against it, and then pin the new hash.
  assert.equal(hashOf([...verbs.verbs, ...verbs.propagation].map((row) => [row.name, row.clocks, row.measures])), "0864ef799272f3bc90081c647a305a5a", "the role effects of spec/data/verbs.json changed: hold the oracle of test/roles.ts to the new text first");

  const reached: Record<string, number> = {};
  // What the cases held: a refusal, a role lost, roles all kept, an inferred role carried, and a pick of the latest row that folded or was held.
  const seen = { refused: 0, lost: 0, kept: 0, inferred: 0, folded: 0, held: 0, steps: 0 };
  const lostRoles = new Set<string>();
  for (let seed = 1; seed <= CASES; seed++) {
    const c = drawCase(rng(seed));
    const wrong = violates(c, (step, before, after) => {
      reached[ROW_OF[step.verb]] = (reached[ROW_OF[step.verb]] ?? 0) + 1;
      seen.steps++;
      if (!after) return void seen.refused++;
      if (after.dropped.length > before.dropped.length) seen.lost++;
      else if (Object.keys(after.roles).length) seen.kept++;
      for (const drop of after.dropped.slice(before.dropped.length)) lostRoles.add(drop.role);
      if (after.inferred.length) seen.inferred++;
      // A `knownAt` that was not folded before the pick: folded by it, or held by a filter.
      if (step.verb === "latestBy" && before.roles.knownAt && !before.roles.knownAt.collapsed) seen[after.roles.knownAt?.collapsed ? "folded" : "held"]++;
    });
    if (wrong !== undefined) {
      const least = shrink(c, (candidate) => violates(candidate) !== undefined);
      assert.fail(`seed ${seed}: ${wrong}\n  the least case that fails: ${violates(least)}\n  ${JSON.stringify(least)}`);
    }
  }

  // Every row is exercised, many times: all but the one the second row of the law covers, and the three nothing builds.
  for (const row of rows) {
    if (TIME.includes(row)) continue;
    const absent = NOT_BUILT[row];
    if (absent) assert.equal(refusal(absent)?.code === undefined, false, `${row} is built now: draw it, and hold it to its row`);
    else assert.ok((reached[row] ?? 0) >= CASES / 60, `${row}: ${reached[row] ?? 0} steps of ${seen.steps}`);
  }
  assert.deepEqual(Object.keys(reached).filter((row) => !rows.includes(row)), [], "a step of the generator names a row verbs.json does not have");
  // And every outcome: a role lost and a role kept, of every kind; an inferred one carried; E-ROLE; a fold, and one a filter prevented.
  for (const [outcome, n] of Object.entries(seen)) assert.ok(n >= CASES / 60, `${outcome}: ${n} of ${seen.steps} steps`);
  assert.deepEqual([...lostRoles].sort(), ["appendOnly", "assumedLag", "dimensions", "entityKeys", "eventTime", "knownAt", "lateness", "measures", "tieBreakSeq", "uniqueOrder", "validInterval"]);

  // The shrinker finds the part that matters: a property that fails on any union shrinks to a union alone, over tables with no role.
  let united = drawCase(rng(1));
  for (let seed = 2; !(united.steps.length > 1 && united.steps.some((step) => step.verb === "union")); seed++) united = drawCase(rng(seed));
  const least = shrink(united, (c) => c.steps.some((step) => step.verb === "union"));
  assert.deepEqual([least.steps.map((step) => step.verb), least.trades, least.quotes], [["union"], NONE, NONE]);
});

// ---- the rules, one case each ------------------------------------------------------------------------

const DECLARED: Roles = {
  entityKeys: ["sym"],
  eventTime: "ts",
  tieBreakSeq: "seq",
  knownAt: { column: "t2" },
  measures: [["qty", { kind: "additive", unit: "shares" }], ["fee", { kind: "additive", unit: "shares" }], ["bal", { kind: "snapshot", entityKey: ["acct"] }], ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }]],
  dimensions: [["sym", {}], ["venue", { values: ["XNAS", "XNYS"] }]],
  lateness: hour,
  appendOnly: true,
  uniqueOrder: true,
};

test("§8, §8.5: a table's roles are its annotated ones over its inferred ones, a measure and a dimension column by column, and roles() says which rest on inference alone", () => {
  const frame = trades({ eventTime: "t2", dimensions: [["venue", { enabled: false }], ["sym", { values: ["A"] }]] }, { eventTime: "ts", entityKeys: ["sym"], dimensions: [["sym", {}], ["venue", {}], ["acct", {}]], measures: [["qty", { kind: "additive" }]] });
  assert.deepEqual(frame.roles(), {
    roles: { entityKeys: ["sym"], eventTime: "t2", measures: [["qty", { kind: "additive" }]], dimensions: [["sym", { values: ["A"] }], ["acct", {}]] },
    // The dimensions are one inferred and one annotated: the list does not rest on inference alone.
    inferred: ["entityKeys", "measures"],
    dropped: [],
  });
  // A table nothing says anything of, and a tableRef, have none.
  assert.deepEqual([trades({}).roles(), tableRef("m", "t", { x: t.UInt8 }).roles()], [{ roles: {}, inferred: [], dropped: [] }, { roles: {}, inferred: [], dropped: [] }]);
  // Frozen all the way down, and the same value each time it is asked for.
  const roles = frame.roles();
  assert.ok(Object.isFrozen(roles) && Object.isFrozen(roles.roles) && Object.isFrozen(roles.roles.measures) && Object.isFrozen(roles.dropped));
  assert.deepEqual(frame.roles(), roles);
});

test("§8.1: a role lives while every column it names remains, and a drop says which role, of which column, at which verb, and why", () => {
  const frame = trades(DECLARED);
  // `select` of names: what is not selected goes, a ratio with its numerator, and what is about the event time with the event time.
  const some = frame.select("sym", "t2", "px", "qty");
  assert.deepEqual(some.roles().roles, { entityKeys: ["sym"], knownAt: { column: "t2" }, measures: [["qty", { kind: "additive", unit: "shares" }]], dimensions: [["sym", {}]], appendOnly: true });
  assert.deepEqual(dropped(some.roles()), ["eventTime ts @1", "tieBreakSeq seq @1", "measures fee @1", "measures bal @1", "measures px @1", "dimensions venue @1", "lateness @1", "uniqueOrder @1"]);
  assert.deepEqual(some.roles().dropped[4], { role: "measures", column: "px", verb: 1, reason: '"fee" is not selected.' });
  // Under another name a column keeps what it had: `rename`, and a `select` whose output is the column and nothing else.
  const renamed = frame.rename({ ts: "at", sym: "symbol", qty: "size" }).roles();
  assert.deepEqual([renamed.roles.eventTime, renamed.roles.entityKeys, renamed.roles.measures!.find(([column]: readonly [string, unknown]) => column === "px"), renamed.dropped], ["at", ["symbol"], ["px", { kind: "ratio", numerator: "fee", denominator: "size" }], []]);
  const moved = frame.select((r: any) => ({ at: r.ts, ts: r.t2, s: r.sym, twice: r.sym, sym2: r.sym })).roles().roles;
  assert.deepEqual([moved.eventTime, moved.knownAt, moved.entityKeys, moved.dimensions], ["at", { column: "ts" }, ["s"], [["s", {}]]]);
  // Drops add up along a chain, each at its own verb, the scan being 0.
  const chain = frame.filter((r: any) => r.qty.gt(1)).drop("seq").sortBy("ts").drop("ts");
  assert.deepEqual(dropped(chain.roles()), ["tieBreakSeq seq @2", "eventTime ts @4", "lateness @4", "uniqueOrder @4"]);
});

test("§8.1: assign keeps a column it gives its own value, or its own value with NaN made NULL; a new value takes the column's roles, and a sum or a difference of additive measures of one unit is one", () => {
  const frame = trades(DECLARED);
  const kept = frame.assign((r: any) => ({ qty: r.qty, bal: r.bal.nanToNull(), total: r.qty.add(r.fee), net: r.qty.sub(r.fee), scaled: r.qty.mul(2) })).roles();
  assert.deepEqual(kept.dropped, []);
  assert.deepEqual(kept.roles.measures!.slice(4), [["total", { kind: "additive", unit: "shares" }], ["net", { kind: "additive", unit: "shares" }]]);
  assert.deepEqual(frame.nanToNull().roles(), { ...frame.roles() });
  // A column given a new value has none of its roles, and a role that names it goes too: the ratio of fee to qty, when qty is another quantity.
  const replaced = frame.assign((r: any) => ({ qty: r.qty.mul(2), ts: r.t2 })).roles();
  assert.deepEqual(dropped(replaced), ["eventTime ts @1", "measures qty @1", "measures px @1", "tieBreakSeq seq @1", "lateness @1", "uniqueOrder @1"]);
  // A column that was an additive measure and is assigned the sum of two of its unit is one still, and lost nothing.
  assert.deepEqual(dropped(frame.select("qty", "fee").assign((r: any) => ({ qty: r.qty.add(r.fee) })).roles()).filter((line) => line.endsWith("@2")), []);
  // Two units do not add.
  const mixed = trades({ measures: [["qty", { kind: "additive", unit: "shares" }], ["fee", { kind: "additive", unit: "usd" }]] }).assign((r: any) => ({ both: r.qty.add(r.fee) }));
  assert.equal(mixed.roles().roles.measures.length, 2);
});

test("§8.1: an aggregation keeps a clock and a dimension on a group key, the event time and knownAt as the max of their column, and a measure as the reduction that carries it", () => {
  const frame = trades(DECLARED);
  const byKey = frame.groupBy(["sym", "ts", "venue"]).agg((r: any) => ({ shares: r.qty.sum(), both: r.qty.add(r.fee).sum(), known: r.t2.max(), n: count(), top: r.qty.max() })).roles();
  assert.deepEqual(byKey.roles, {
    entityKeys: ["sym"],
    eventTime: "ts",
    knownAt: { column: "known" },
    measures: [["shares", { kind: "additive", unit: "shares" }], ["both", { kind: "additive", unit: "shares" }]],
    dimensions: [["sym", {}], ["venue", { values: ["XNAS", "XNYS"] }]],
    lateness: hour,
    uniqueOrder: true,
  });
  assert.deepEqual(dropped(byKey), ["tieBreakSeq seq @1", "appendOnly @1", "measures bal @1", "measures px @1"]);
  // With no key the group has all happened at its last event, and what is about the event time of a row is not about that.
  const whole = frame.agg((r: any) => ({ last: r.ts.max(), first: r.ts.min() })).roles();
  assert.deepEqual([whole.roles, dropped(whole).includes("lateness @1"), dropped(whole).includes("uniqueOrder @1")], [{ eventTime: "last" }, true, true]);
  // A snapshot stays one under mean, first and last where its entity key is among the keys, and is nothing else otherwise.
  const levels = frame.groupBy("acct").agg((r: any) => ({ mean: r.bal.mean(), first: r.bal.first(), top: r.bal.max() })).roles().roles;
  assert.deepEqual(levels, { measures: [["mean", { kind: "snapshot", entityKey: ["acct"] }], ["first", { kind: "snapshot", entityKey: ["acct"] }]] });
  assert.deepEqual(frame.groupBy("sym").agg((r: any) => ({ mean: r.bal.mean() })).roles().roles.measures, undefined);
  // The verbs that are an aggregation or a distinct of one column: `value` is that column.
  assert.deepEqual(frame.valueCounts("sym").roles().roles, { entityKeys: ["value"], dimensions: [["value", {}]] });
  assert.deepEqual(frame.distinctValues("ts").roles().roles, { eventTime: "value", lateness: hour, appendOnly: true });
});

test("§8.1: E-ROLE: the sum of a snapshot, and the sum, mean and ewm of a ratio and its wavg by anything but its denominator, do not build; what picks or counts a value does", () => {
  const frame = trades(DECLARED);
  const refused = (measure: (r: any) => unknown): string | undefined => refusal(() => frame.groupBy("acct").agg((r: any) => ({ m: measure(r) })))?.message;
  assert.equal(refused((r) => r.bal.sum()), 'E-ROLE: The measure "m" sums "bal", which is a snapshot: a level is not added up. Aggregate the column as its measure allows: sum an additive, take first, last or mean of a snapshot, and aggregate a ratio\'s numerator and denominator separately.');
  assert.match(refused((r) => r.bal.sum().where(r.qty.gt(1)))!, /^E-ROLE/);
  for (const kernel of ["sum", "mean"]) assert.match(refused((r) => r.px[kernel]())!, new RegExp(`^E-ROLE: The measure "m" takes the ${kernel} of "px", which is the ratio of "fee" to "qty"\\.`));
  assert.match(refused((r) => r.px.ewm({ halflife: "1h" }))!, /^E-ROLE/);
  assert.match(refused((r) => r.px.wavg(r.fee))!, /^E-ROLE/);
  // Weighted by its denominator the average of a ratio is its numerator's sum over its denominator's.
  for (const allowed of [(r: any) => r.px.wavg(r.qty), (r: any) => r.px.max(), (r: any) => r.px.min(), (r: any) => r.px.median(), (r: any) => r.px.count(), (r: any) => r.px.std(), (r: any) => r.bal.mean(), (r: any) => r.bal.max(), (r: any) => r.bal.std(), (r: any) => r.qty.sum(), (r: any) => r.qty.mean()]) {
    assert.equal(refused(allowed), undefined);
  }
  // A value computed from one is a new value, with no role to misuse; and so is the column once it is assigned one.
  assert.equal(refused((r) => r.bal.mul(2).sum()), undefined);
  assert.equal(refusal(() => frame.assign((r: any) => ({ bal: r.bal.add(1) })).agg((r: any) => ({ m: r.bal.sum() }))), undefined);
  // A plan as data meets the same refusal where it is given to a catalog whose table says what the column is.
  const model = catalog(snapshot({ inferred: {}, annotated: DECLARED }, NONE)) as unknown as { frame(plan: unknown): unknown };
  const plain = tableRef("m", "trades", { acct: t.String, bal: t.Float64 }).groupBy("acct").agg((r) => ({ total: r.bal.sum() }));
  assert.equal(plain.sql().sql.startsWith("SELECT "), true);
  assert.equal(refusal(() => model.frame(read(bytes(plain))))?.code, "E-ROLE");
});

test("§8.1: a join has the clocks of its left side and the measures and dimensions of each; a union what every input agrees on; latestBy folds revisions unless a filter held them to an instant", () => {
  const tables = (left: Roles, right: Roles): { trades: any; quotes: any } => tablesOf({ trades: { inferred: {}, annotated: left }, quotes: { inferred: {}, annotated: right } });
  const QUOTED: Roles = { entityKeys: ["sym"], eventTime: "ts", knownAt: { column: "t2" }, measures: [["size", { kind: "additive" }], ["px", { kind: "additive", unit: "usd" }]], dimensions: [["src", {}], ["sym", { values: ["A"] }]], appendOnly: true };
  const { trades: left, quotes } = tables(DECLARED, QUOTED);
  const joined = left.join(quotes, { on: "sym", how: "left", suffix: "_q" }).roles();
  // The right side's `px` is `px_q` in the result, and a key is the left's column, with the left's role.
  assert.deepEqual(joined.roles.measures.slice(4), [["size", { kind: "additive" }], ["px_q", { kind: "additive", unit: "usd" }]]);
  assert.deepEqual(joined.roles.dimensions, [["sym", {}], ["venue", { values: ["XNAS", "XNYS"] }], ["src", {}]]);
  assert.deepEqual([joined.roles.eventTime, joined.roles.entityKeys, joined.roles.knownAt, joined.roles.uniqueOrder, joined.roles.appendOnly], ["ts", ["sym"], undefined, undefined, undefined]);
  assert.deepEqual(dropped(joined), ["knownAt t2 @1", "uniqueOrder @1", "appendOnly @1", "entityKeys sym @1", "eventTime ts @1", "knownAt t2 @1"]);
  // A join that cannot repeat a left row keeps `uniqueOrder`, and an inner join of two append-only sides is append-only.
  const one = left.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" }).roles().roles;
  assert.deepEqual([one.uniqueOrder, one.appendOnly], [true, true]);
  assert.deepEqual(left.join(quotes, { on: "sym", how: "semi" }).roles().roles, left.roles().roles);
  const asof = left.asofJoin(quotes, { on: "sym", time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" }).roles().roles;
  assert.deepEqual([asof.uniqueOrder, asof.appendOnly, asof.knownAt], [true, undefined, undefined]);

  // A union: what every input has, and the same. Two inputs can each hold a row.
  const other = left.withRoles({ eventTime: "t3", tieBreakSeq: "seq", lateness: hour, uniqueOrder: true, measures: [["qty", { kind: "additive", unit: "usd" }]] });
  const united = left.union(other).roles();
  assert.deepEqual(united.roles, { entityKeys: ["sym"], knownAt: { column: "t2" }, measures: DECLARED.measures!.filter(([column]) => column !== "qty"), dimensions: DECLARED.dimensions, appendOnly: true });
  assert.deepEqual(dropped(united), ["eventTime ts @1", "measures qty @1", "uniqueOrder @1", "tieBreakSeq seq @1", "lateness @1"]);

  // `latestBy`, and the filter that holds what it folds to an instant.
  const pick = (frame: any): unknown => frame.latestBy({ key: "sym", orderBy: ["ts", "seq"] }).roles().roles.knownAt;
  assert.deepEqual(pick(left), { column: "t2", collapsed: true });
  for (const held of [(r: any) => r.t2.le("2026-01-01T00:00:00Z"), (r: any) => r.t2.lt("2026-01-01T00:00:00Z").and(r.qty.gt(1)), (r: any) => r.t2.inRange("2025-01-01T00:00:00Z", "2026-01-01T00:00:00Z")]) {
    assert.deepEqual(pick(left.filter(held)), { column: "t2" });
  }
  assert.deepEqual(pick(left.last("1d", { on: "t2" })), { column: "t2" });
  // A bound that a row decides, one that may be left out, one on another column and one under an `or` hold nothing.
  for (const loose of [(r: any) => r.t2.le(r.ts), (r: any) => r.t2.ge("2026-01-01T00:00:00Z"), (r: any) => r.ts.le("2026-01-01T00:00:00Z"), (r: any) => r.t2.le("2026-01-01T00:00:00Z").or(r.qty.gt(1))]) {
    assert.deepEqual(pick(left.filter(loose)), { column: "t2", collapsed: true });
  }
  // Folded stays folded, whatever is filtered after.
  assert.deepEqual(pick(left.latestBy({ key: "sym", orderBy: "ts" }).filter((r: any) => r.t2.le("2026-01-01T00:00:00Z"))), { column: "t2", collapsed: true });
});

test("§8.1: withRoles replaces the roles it names, a measure and a dimension by its column, and what was declared of an earlier event time goes unless it is said again", () => {
  const frame = trades(DECLARED);
  const again = frame.withRoles({ eventTime: "t3", lateness: hour, measures: [["qty", { kind: "snapshot", entityKey: ["sym"] }]], dimensions: [["venue", { enabled: false }]], appendOnly: false }).roles();
  assert.deepEqual([again.roles.eventTime, again.roles.lateness, again.roles.tieBreakSeq, again.roles.uniqueOrder, again.roles.appendOnly], ["t3", hour, undefined, undefined, undefined]);
  assert.deepEqual([again.roles.measures!.find(([column]: readonly [string, unknown]) => column === "qty")![1], again.roles.dimensions], [{ kind: "snapshot", entityKey: ["sym"] }, [["sym", {}]]]);
  assert.deepEqual(dropped(again), ["tieBreakSeq seq @1", "uniqueOrder @1"]);
  // The same event time said again takes nothing with it, and other entity keys take `uniqueOrder`.
  assert.deepEqual(frame.withRoles({ eventTime: "ts" }).roles().dropped, []);
  assert.deepEqual(dropped(frame.withRoles({ entityKeys: ["sym", "venue"] }).roles()), ["uniqueOrder @1"]);
  // What is about the event time needs one.
  const bare = tableRef("m", "t", { ts: t.DateTime64(3, "UTC"), seq: t.UInt64 });
  assert.match(refusal(() => bare.withRoles({ tieBreakSeq: "seq" }))!.message, /^E-TYPE: These roles do not hold together: tieBreakSeq is about the event time, and no eventTime is declared\. Declare eventTime with it\./);
  assert.equal(refusal(() => bare.withRoles({ eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true })), undefined);
});

test("§8.1, §8.5: last() without on takes the event-time role and writes the column into the plan; with no event time it says what to do", () => {
  const frame = trades({}, { eventTime: "ts" });
  assert.equal(bytes(frame.last("1h")), bytes(frame.last("1h", { on: "ts" })));
  // The role as the frame has it where the verb is called: under its new name after a rename, and gone after a drop.
  assert.equal(bytes(frame.rename({ ts: "at" }).last("1h")), bytes(frame.rename({ ts: "at" }).last("1h", { on: "at" })));
  for (const none of [frame.drop("ts"), trades({}), tableRef("m", "t", { ts: t.DateTime64(3, "UTC") })]) {
    assert.equal(refusal(() => none.last("1h"))?.message, "E-TYPE: last needs a time column, and this frame has no event time. Pass { on }, or declare the eventTime role.");
  }
});

test("§8.1, until M2: a resample makes its bucket the event time of the result; the interval of a bucket and its end have no column until the lowering writes one (L12/time)", () => {
  const frame = trades(DECLARED);
  const made = frame.resample("5m", { on: "ts", by: ["sym"] }).agg((r: any) => ({ shares: r.qty.sum(), known: r.t2.max() })).roles();
  assert.deepEqual(made.roles, { entityKeys: ["sym"], eventTime: "ts", knownAt: { column: "known" }, measures: [["shares", { kind: "additive", unit: "shares" }]], dimensions: [["sym", {}]] });
  // What was about the time of a row is not about the label of its bucket.
  assert.deepEqual(dropped(made).filter((line) => /lateness|uniqueOrder|tieBreakSeq/.test(line)), ["tieBreakSeq seq @1", "lateness @1", "uniqueOrder @1"]);
  // A bucket on a column that was not the event time is the event time all the same, and of a frame with no roles too.
  assert.equal(frame.resample("5m", { on: "t3" }).agg(() => ({ n: count() })).roles().roles.eventTime, "t3");
  assert.deepEqual(tableRef("m", "t", { ts: t.DateTime64(3, "UTC") }).resample("1h", { on: "ts" }).agg(() => ({ n: count() })).roles().roles, { eventTime: "ts" });
});

// ---- a plan as data, and a catalog with roles declared -------------------------------------------------

test("§8.1: a plan as data has the roles of the chain that wrote it: rolesOf, and catalog.frame, over every node pass 1 takes", () => {
  const roles: TableRoles = { inferred: { dimensions: [["venue", {}]] }, annotated: DECLARED };
  const snap = snapshot(roles, NONE);
  const table = tablesOf({ trades: roles, quotes: NONE }).trades as any;
  const chains: Record<string, any> = {
    table,
    "a filter, a projection and a rename": table.filter((r: any) => r.qty.gt(1)).select("sym", "ts", "qty", "fee", "t2").assign((r: any) => ({ total: r.qty.add(r.fee) })).rename({ ts: "at" }).drop("fee"),
    "an aggregation": table.groupBy(["sym", "ts"]).agg((r: any) => ({ shares: r.qty.sum(), known: r.t2.max() })).sortBy("sym").limit(5),
    "a declaration in the chain": table.select("sym", "ts", "seq", "qty").withRoles({ eventTime: "ts", tieBreakSeq: "seq", measures: [["qty", { kind: "additive", unit: "lots" }]] }).distinct(),
    "value counts": table.valueCounts("venue"),
  };
  const model = catalog(snap) as unknown as { frame(plan: unknown): { roles(): FrameRoles } };
  for (const [what, frame] of Object.entries(chains)) {
    const plan = read(bytes(frame));
    assert.deepEqual(rolesOf(plan, snap), frame.roles(), what);
    assert.deepEqual(model.frame(plan).roles(), frame.roles(), what);
  }
  // The same plan over a snapshot that says nothing of its table has what the plan itself declares, and no more.
  const bare = snapshot(NONE, NONE);
  assert.deepEqual(rolesOf(read(bytes(chains["an aggregation"])), bare), { roles: {}, inferred: [], dropped: [] });
  assert.deepEqual(rolesOf(read(bytes(chains["a declaration in the chain"])), bare).roles, { eventTime: "ts", tieBreakSeq: "seq", measures: [["qty", { kind: "additive", unit: "lots" }]] });
  // It takes a plan and a snapshot, and what is neither is refused as each is anywhere.
  assert.equal(refusal(() => (rolesOf as any)(table.toIR(), {}))?.code, "E-IR");
  assert.equal(refusal(() => (rolesOf as any)({}, snap))?.code, "E-IR");
  assert.equal(refusal(() => (rolesOf as any)(table.toIR(), snap, 1))?.code, "E-TYPE");
});

test("§8: roles declared beside a snapshot, and by annotate, make a catalog of their own: over the snapshot's, held to its tables, and the catalog they were declared on is as it was", () => {
  const snap = snapshot({ inferred: { eventTime: "ts", dimensions: [["sym", {}]] }, annotated: { entityKeys: ["sym"] } }, NONE);
  type Model = { db: { m: { trades: any; quotes: any } }; annotate(overlays: unknown): Model; catalogVersion: string };
  const load = (options?: unknown): Model => (catalog as unknown as (snapshot: CatalogSnapshot, options?: unknown) => Model)(snap, options);
  const plain = load();
  const declared = load({ roles: [{ database: "m", table: "trades", roles: { tieBreakSeq: "seq", measures: [["qty", { kind: "additive" }]] } }] });
  assert.deepEqual(declared.db.m.trades.roles(), { roles: { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", measures: [["qty", { kind: "additive" }]], dimensions: [["sym", {}]] }, inferred: ["eventTime", "dimensions"], dropped: [] });
  // `annotate` is the same, later: one overlay after another, each over what was there.
  const more = plain.annotate([{ database: "m", table: "trades", roles: { tieBreakSeq: "seq", measures: [["qty", { kind: "additive" }]] } }]);
  assert.deepEqual(more.db.m.trades.roles(), declared.db.m.trades.roles());
  const again = more.annotate([{ database: "m", table: "trades", roles: { eventTime: "t2" } }, { database: "m", table: "quotes", roles: { appendOnly: true } }]);
  assert.deepEqual([again.db.m.trades.roles().roles.eventTime, again.db.m.trades.roles().inferred, again.db.m.quotes.roles().roles], ["t2", ["dimensions"], { appendOnly: true }]);
  // Another event time takes what was declared of the earlier one, here as in a chain, and says so.
  assert.deepEqual(dropped(again.db.m.trades.roles()), ["tieBreakSeq seq @0"]);
  // Each catalog keeps its own: the first has what the snapshot said, the second what it was given, and they are one version.
  assert.deepEqual([plain.db.m.trades.roles().roles.tieBreakSeq, more.db.m.trades.roles().roles.eventTime, plain.db.m.quotes.roles().roles], [undefined, "ts", {}]);
  assert.deepEqual([more.catalogVersion, again.catalogVersion], [plain.catalogVersion, plain.catalogVersion]);
  assert.ok(Object.isFrozen(more) && Object.isFrozen(more.db) && Object.isFrozen(more.db.m) && !("then" in more.db.m.trades));
  // A frame of the catalog with roles compiles to what the one without compiles to: roles are not in the SQL.
  assert.equal(more.db.m.trades.groupBy("sym").agg((r: any) => ({ n: r.qty.sum() })).sql().sql, plain.db.m.trades.groupBy("sym").agg((r: any) => ({ n: r.qty.sum() })).sql().sql);

  // Held to the tables: a table, a column and a shape the catalog has, and roles that hold together.
  const refused = (overlays: unknown): string => refusal(() => plain.annotate(overlays))!.message.split(". ")[0]!;
  assert.equal(refused([{ database: "m", table: "fills", roles: { appendOnly: true } }]), 'E-NAME: The catalog has no table "fills" in "m" to declare roles for');
  assert.equal(refused([{ database: "m", table: "trades", roles: { eventTime: "when" } }]), 'E-NAME: The roles declared for m.trades do not fit it: a role on the column "when", which the table does not have');
  assert.equal(refused([{ database: "m", table: "quotes", roles: { uniqueOrder: true } }]), "E-TYPE: The roles declared for m.quotes do not fit it: uniqueOrder is about the event time, and no eventTime is declared");
  assert.match(refused([{ database: "m", table: "trades", roles: { eventTime: 7 } }]), /^E-TYPE: These are not roles/);
  assert.match(refused([{ database: "m", table: "trades", roles: {} }]), /^E-TYPE: These are not roles/);
  for (const notAList of [undefined, null, {}, "roles", 7]) assert.match(refused(notAList), /^E-TYPE: These are not roles for the tables of a catalog: .* where a list belongs$/);
  // An overlay is read as data from outside is: a field too many, one too few, or one that is not plain data, and it is refused whole.
  let ran = 0;
  const hostile = [
    [{ database: "m", table: "trades", roles: { appendOnly: true }, sql: "SELECT 1" }],
    [{ database: "m", table: "trades" }],
    [{ database: 7, table: "trades", roles: { appendOnly: true } }],
    [{ table: "trades", roles: { appendOnly: true }, get database() { ran++; return "m"; } }],
    [{ database: "m", table: "trades", roles: { ["__proto__"]: { eventTime: "ts" } } }],
  ];
  for (const overlays of hostile) assert.match(refused(overlays), /^E-TYPE: These are not roles for the tables of a catalog: /);
  assert.equal(ran, 0);
  assert.equal(refusal(() => load({ roles: {} }))?.code, "E-TYPE");
  assert.equal(refusal(() => (plain.annotate as any)([], 1))?.code, "E-TYPE");
  // With nothing to declare it is the catalog again.
  assert.deepEqual(plain.annotate([]).db.m.trades.roles(), plain.db.m.trades.roles());
});

test("§8: a snapshot whose roles name a column its table does not have, or do not hold together, is refused whole", () => {
  const load = (roles: TableRoles): unknown => catalog(snapshot(roles, NONE));
  assert.match(refusal(() => load({ inferred: { eventTime: "when" }, annotated: {} }))!.message, /^E-IR: The snapshot was refused: the table "trades" with a role on the column "when", which the table does not have\./);
  assert.match(refusal(() => load({ inferred: {}, annotated: { measures: [["px", { kind: "ratio", numerator: "fee", denominator: "gone" }]] } }))!.message, /a role on the column "gone"/);
  assert.match(refusal(() => load({ inferred: {}, annotated: { lateness: hour } }))!.message, /^E-IR: The snapshot was refused: the table "trades" with lateness is about the event time, and no eventTime is declared\./);
  assert.equal(refusal(() => load({ inferred: { eventTime: "ts" }, annotated: { lateness: hour } })), undefined);
});

// ---- a declaration writes no SQL -------------------------------------------------------------------------

test("§8.1 [property]: a declaration of roles anywhere in a generated plan changes no SQL, no parameter and no schema, and the plan with it loads back as itself", () => {
  let placed = 0;
  for (let seed = 1; seed <= 120; seed++) {
    const c = generateCase(seed);
    const table = tableOf(c);
    const want = applySteps(table, c.steps).sql();
    for (let at = 0; at <= c.steps.length; at++) {
      const before = applySteps(table, c.steps.slice(0, at)) as any;
      // Roles that refuse nothing after them: clocks, a dimension and an additive measure, on the columns the frame has there.
      const names: string[] = before.cols.map((col: { name: string }) => col.name);
      const time = before.cols.find((col: { rt: { kind: string } }) => col.rt.kind === "time")?.name;
      const number = before.cols.find((col: { rt: { kind: string } }) => col.rt.kind === "int" || col.rt.kind === "float")?.name;
      const roles: Roles = { entityKeys: [names[0]!], dimensions: [[names.at(-1)!, {}]], appendOnly: true, ...(time ? { eventTime: time, uniqueOrder: true } : {}), ...(number ? { measures: [[number, { kind: "additive" }]] } : {}) };
      const declared = before.withRoles(roles);
      const got = (applySteps(declared, c.steps.slice(at)) as any).sql();
      assert.equal(got.sql, want.sql, `seed ${seed}, a declaration after ${at} of ${c.steps.length} steps`);
      assert.deepEqual([got.params, got.unbound, got.settings], [want.params, want.unbound, want.settings]);
      const plan = bytes(applySteps(declared, c.steps.slice(at)));
      assert.equal(canonicalize(read(plan)), plan);
      placed++;
    }
  }
  assert.ok(placed > 400, `${placed} declarations placed`);
  // The roles a declaration holds are data: a measure has a kind and a length of time has one, and neither is a node of the plan.
  const frame = tableRef("m", "t", { ts: t.DateTime64(3, "UTC"), x: t.UInt8 });
  const declared = frame.withRoles({ eventTime: "ts", lateness: hour, assumedLag: hour, measures: [["x", { kind: "additive" }]] });
  assert.equal(declared.filter((r) => r.x.gt(1)).sql().sql, frame.filter((r) => r.x.gt(1)).sql().sql);
  assert.deepEqual([TRADES.length, QUOTES.length], [12, 8]);
});
