// Semantic roles propagation and validation (issue #29; spec §8, §8.1; L12; decisions/0047).
//
//   - L12 property: for every row in spec/data/verbs.json, frame.roles() matches the oracle in test/roles.ts
//     and reports every dropped role once at the verb that dropped it.
//   - E-ROLE: invalid measure aggregations fail when built and when loading serialized plans.
//   - Serialized IR plans recover builder-chain roles via rolesOf() and catalog.frame().
//   - Catalog role overlays and annotate() are immutable and validated against table schemas.
//   - withRoles() annotations do not affect generated SQL.

import assert from "node:assert/strict";
import { test } from "node:test";
import verbs from "../spec/data/verbs.json" with { type: "json" };
import type { CatalogSnapshot, FrameRoles, RoleOverlayInput, Roles, TableRoles } from "../spec/contracts.ts";
import { ChdfError, canonicalize, catalog, count, desc, expr, lit, loadPlan, param, planHash, rolesOf, t, tableRef, toSource, where, windowFunnel } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import { toLocal } from "../src/local.ts";
import { parseOverlay } from "../src/pull.ts";
import type { Fr } from "../src/frame.ts";
import { hashOf } from "../src/plan.ts";
import { applySteps, generateCase, rng, tableOf } from "./generate.ts";
import { ROW_OF, QUOTES, TRADES, drawCase, shrink, snapshot, tablesOf, violates } from "./roles.ts";
import { snapshotOf, table } from "./snapshots.ts";

/**
 * Every mutant of experiments/A7 is found within 700 of these cases. `CHDF_ROLES_CASES` asks for more, never for fewer:
 * the property also counts what its cases reach, and holds each count to a floor that this many cases clear.
 */
const CASES = Math.max(2500, Number(process.env["CHDF_ROLES_CASES"] ?? 0));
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
// A plan with a server call or a fragment is one this program wrote, and read back trusted: safe mode refuses what it holds (L11).
const read = (text: string): any => loadPlan(text, { mode: /"kind":"(raw|rawQuery|call|aggCall)"/.test(text) ? "trusted" : "safe" });
/** The trades with these roles annotated, as a catalog gives them. */
const trades = (annotated: Roles, inferred: Roles = {}): any => tablesOf({ trades: { inferred, annotated }, quotes: NONE }).trades;
const dropped = (roles: FrameRoles): string[] => roles.dropped.map((drop) => `${drop.role}${drop.column === undefined ? "" : ` ${drop.column}`} @${drop.verb}`);

// ---- L12 -------------------------------------------------------------------------------------------

/** Every time verb row of verbs.json is now exercised by the L12/time property (decision 0085). */
const TIME: readonly string[] = [];
/** Verb rows not yet implemented; verified below so newly implemented verbs are added to the generator. */
const NOT_BUILT: Readonly<Record<string, () => unknown>> = {};

test("L12, L12/time [property]: generated role propagations match spec/data/verbs.json and report every dropped role once at the dropping verb", () => {
  const rows = [...verbs.verbs.map((row) => row.name), ...verbs.propagation.map((row) => row.name)];
  // The oracle was written against these words. When a cell of the table changes, update test/roles.ts first, then re-pin this hash.
  assert.equal(hashOf([...verbs.verbs, ...verbs.propagation].map((row) => [row.name, row.clocks, row.measures])), "4d99a44d4b6941b23c938d6b8144878d", "spec/data/verbs.json role effects changed: update the oracle in test/roles.ts before re-pinning this hash");

  const reached: Record<string, number> = {};
  // What the cases held. Each is a way a rule can show, and a generator that stops reaching one fails below.
  const seen = {
    steps: 0,
    "a join that keeps the later knownAt": 0,
    "a role lost": 0,
    "roles all kept": 0,
    "a pick that folded": 0,
    "a pick a filter held": 0,
    "a union with an inferred role": 0,
    "a union of a role inferred and the same annotated": 0,
    "a sum of an inferred measure": 0,
    "a plan read back": 0,
  };
  const refusals: Record<string, number> = {};
  /** What pass 1 has no lowering for yet, among the plans the chains wrote. */
  const waiting = new Set<string>();
  const lostRoles = new Set<string>();
  const keptRoles = new Set<string>();
  for (let seed = 1; seed <= CASES; seed++) {
    const c = drawCase(rng(seed));
    let made: Fr | undefined;
    const wrong = violates(c, (step, before, after, refused, frame) => {
      reached[ROW_OF[step.verb]] = (reached[ROW_OF[step.verb]] ?? 0) + 1;
      if (step.verb === "final") reached["FINAL"] = (reached["FINAL"] ?? 0) + 1;
      // A server function's output and a fragment's are the rows `fn.*` and `sql` of verbs.json, wherever a projection makes one.
      if (step.verb === "assign" || step.verb === "selectAs") for (const [, v] of step.exprs) for (const row of ["fn" in v ? "fn.*" : "raw" in v ? "sql" : ""].filter(Boolean)) reached[row] = (reached[row] ?? 0) + 1;
      seen.steps++;
      made = frame;
      if (!after) {
        // Which refusal: the sum of a level, each roll-up of a ratio, a join that keeps the later knownAt of sides that cannot, a
        // declaration with no event time, a default with none.
        const kind = /join\(\{ (?:knownAt|recordedAt): "later" \}\)/.exec(refused!.message)?.[0] ?? /sums /.exec(refused!.message)?.[0] ?? /cannot apply (\w+)\(\)/.exec(refused!.message)?.[1] ?? /Inconsistent roles|no eventTime role/.exec(refused!.message)![0];
        return void (refusals[kind] = (refusals[kind] ?? 0) + 1);
      }
      const lost = after.dropped.slice(before.dropped.length);
      seen[lost.length ? "a role lost" : "roles all kept"]++;
      for (const drop of lost) lostRoles.add(drop.role);
      if (lost.length) for (const key of Object.keys(after.roles)) keptRoles.add(key);
      // A `knownAt` that was not folded before the pick: folded by it, or held by a filter.
      if (step.verb === "latestBy" && before.roles.knownAt && !before.roles.knownAt.collapsed) seen[after.roles.knownAt?.collapsed ? "a pick that folded" : "a pick a filter held"]++;
      if (step.verb === "union" && after.inferred.length) seen["a union with an inferred role"]++;
      if (step.verb === "join" && step.knownAt && after.roles.knownAt) seen["a join that keeps the later knownAt"]++;
      // A role one input has by inference and another by annotation: the chain's, or the table's as it is among the others.
      const guessed = (key: string): boolean => before.inferred.includes(key as "eventTime") || (step.verb === "union" && step.others.some((other) => !Object.keys(other).length) && key in c.trades.inferred && !(key in c.trades.annotated));
      if (step.verb === "union" && (["eventTime", "entityKeys"] as const).some((key) => key in after.roles && !after.inferred.includes(key) && guessed(key))) seen["a union of a role inferred and the same annotated"]++;
      if ((step.verb === "groupBy" || step.verb === "agg") && after.inferred.includes("measures")) seen["a sum of an inferred measure"]++;
    });
    if (wrong !== undefined) {
      const least = shrink(c, (candidate) => violates(candidate) !== undefined);
      assert.fail(`seed ${seed}: ${wrong}\n  minimal failing case: ${violates(least)}\n  ${JSON.stringify(least)}`);
    }
    // Reload the plan as data and verify pass 1 reconstructs identical roles.
    if (!made) continue;
    try {
      const again = (catalog(snapshot(c.trades, c.quotes)) as unknown as { frame(plan: unknown): { roles(): FrameRoles } }).frame(read(bytes(made))).roles();
      assert.deepEqual(again, made.roles(), `seed ${seed}: loaded plan roles differed from builder chain roles\n  ${JSON.stringify(c)}`);
      seen["a plan read back"]++;
    } catch (error) {
      // Not every plan a chain writes is one pass 1 takes: unlowered nodes throw E-CAPABILITY, and whole-plan
      // parameter, law, and ordering checks throw E-PARAM, E-LAW, E-ORDER, or S25 errors.
      if (!(error instanceof ChdfError && (error.code === "E-CAPABILITY" || error.code === "E-PARAM" || error.code === "E-LAW" || error.code === "E-ORDER" || / \(S25\)\. /.test(error.message)))) throw error;
      const named = /^E-CAPABILITY: Compiling (.+) is specified but not implemented yet\./.exec(error.message)?.[1];
      if (named !== undefined) waiting.add(named);
    }
  }

  // Every row is exercised, many times: all but the one the second row of the law covers, and the unbuilt ones.
  for (const row of rows) {
    if (TIME.includes(row)) continue;
    const absent = NOT_BUILT[row];
    if (absent) assert.equal(refusal(absent)?.code === undefined, false, `${row} is now implemented: add it to the generator and remove from NOT_BUILT`);
    else assert.ok((reached[row] ?? 0) >= CASES / 60, `${row}: ${reached[row] ?? 0} steps of ${seen.steps}`);
  }
  assert.deepEqual(Object.keys(reached).filter((row) => !rows.includes(row)), [], "generator emitted a verb row missing from spec/data/verbs.json");
  // Nodes pass 1 does not yet lower; once lowered, remove from NOT_LOWERED so loaded-plan role checks apply.
  const NOT_LOWERED = ["ewm()", "first()", "last()"];
  assert.deepEqual([...waiting].filter((name) => !NOT_LOWERED.includes(name)), [], "pass 1 rejected an unexpected unlowered node not in NOT_LOWERED");
  // And every outcome: each role lost somewhere and kept somewhere, each refusal, a fold and a pick a filter held, standing through a union and a sum.
  for (const [outcome, n] of Object.entries(seen)) assert.ok(n >= CASES / 250, `${outcome}: ${n} of ${seen.steps} steps`);
  const ROLES = ["appendOnly", "assumedLag", "dimensions", "entityKeys", "eventTime", "knownAt", "lateness", "measures", "recordedAt", "tieBreakSeq", "uniqueKeys", "uniqueOrder", "validInterval"];
  assert.deepEqual([[...lostRoles].sort(), [...keptRoles].sort()], [ROLES, ROLES]);
  assert.deepEqual(Object.keys(refusals).sort(), ["Inconsistent roles", "ewm", "join({ knownAt: \"later\" })", "join({ recordedAt: \"later\" })", "mean", "no eventTime role", "sum", "sums ", "wavg"]);
  for (const [kind, n] of Object.entries(refusals)) assert.ok(n >= CASES / 1000, `refused for ${kind}: ${n}`);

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

test("§8, §8.5: table roles merge annotated overrides over inferred roles per column and report which roles remain inferred", () => {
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

test("§8.1: roles persist across select/rename/drop while referenced columns survive and record verb index and reason when dropped", () => {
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

test("§8.1: assign preserves roles on pass-through/nanToNull columns, drops roles on overwritten columns, and derives additive measures for matching-unit sums/differences", () => {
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

test("§8.1: distinct drops additive measures while preserving snapshot and ratio measures", () => {
  const frame = trades(DECLARED);
  const once = frame.distinct().roles();
  assert.deepEqual(once.dropped, ["qty", "fee"].map((column) => ({ role: "measures", column, verb: 1, reason: "distinct() collapses duplicate rows, invalidating additive aggregation." })));
  // The columns are there still, and the ratio of one to the other is true of each row: it stays, and so does a level.
  assert.deepEqual(once.roles, { ...frame.roles().roles, measures: [["bal", { kind: "snapshot", entityKey: ["acct"] }], ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }]] });
  // The verbs that are a distinct of one column: its values do not add up to the column either.
  assert.deepEqual(frame.distinctValues("qty").roles().roles, { appendOnly: true });
  assert.deepEqual(dropped(frame.select("qty", "bal", "acct").distinct().roles()).filter((line) => line.endsWith("@2")), ["measures qty @2"]);
  // Said again after it, the measure is the caller's claim that no two rows were equal.
  assert.deepEqual(frame.distinct().withRoles({ measures: [["qty", { kind: "additive", unit: "shares" }]] }).roles().roles.measures!.at(-1), ["qty", { kind: "additive", unit: "shares" }]);
});

test("§8.1: aggregations preserve group-key clocks/dimensions, max-derived eventTime/knownAt, and compatible measure reductions", () => {
  const frame = trades(DECLARED);
  const byKey = frame.groupBy(["sym", "ts", "venue"]).agg((r: any) => ({ shares: r.qty.sum(), both: r.qty.add(r.fee).sum(), known: r.t2.max(), n: count(), top: r.qty.max() })).roles();
  assert.deepEqual(byKey.roles, {
    entityKeys: ["sym"],
    eventTime: "ts",
    knownAt: { column: "known" },
    measures: [["shares", { kind: "additive", unit: "shares" }], ["both", { kind: "additive", unit: "shares" }], ["n", { kind: "additive" }]],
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
  assert.deepEqual(frame.valueCounts("sym").roles().roles, { entityKeys: ["value"], measures: [["count", { kind: "additive" }]], dimensions: [["value", {}]] });
  assert.deepEqual(frame.distinctValues("ts").roles().roles, { eventTime: "value", lateness: hour, appendOnly: true });
});

test("§8.1: invalid measure aggregations (snapshot sum across time, ratio sum/mean/ewm/mismatched wavg) fail with E-ROLE in agg and windows", () => {
  const frame = trades(DECLARED);
  const refused = (measure: (r: any) => unknown): string | undefined => refusal(() => frame.groupBy("acct").agg((r: any) => ({ m: measure(r) })))?.message;
  assert.equal(refused((r) => r.bal.sum()), 'E-ROLE: Measure "m" sums snapshot column "bal": snapshots can only be summed at a single instant (with eventTime in the group keys). Aggregate the column according to its measure role: sum additive measures, take first, last, or mean of snapshots, and aggregate a ratio\'s numerator and denominator separately.');
  // At one instant, the event time a group key, a level summed across its entities is a total, and carries no role (decision 0057).
  const total = frame.groupBy(["ts"]).agg((r: any) => ({ total: r.bal.sum() }));
  assert.equal(total.roles().roles.measures, undefined);
  assert.ok(total.roles().dropped.some((drop: { role: string; column?: string }) => drop.role === "measures" && drop.column === "bal"));
  assert.match(refusal(() => frame.groupBy(["acct"]).agg((r: any) => ({ total: r.bal.sum() })))!.message, /^E-ROLE/);
  assert.match(refused((r) => r.bal.sum().where(r.qty.gt(1)))!, /^E-ROLE/);
  for (const kernel of ["sum", "mean"]) assert.match(refused((r) => r.px[kernel]())!, new RegExp(`^E-ROLE: Measure "m" cannot apply ${kernel}\\(\\) to ratio column "px" \\("fee" / "qty"\\)\\.`));
  assert.match(refused((r) => r.px.ewm({ halflife: "1h" }))!, /^E-ROLE/);
  assert.match(refused((r) => r.px.wavg(r.fee))!, /^E-ROLE/);
  // Weighted by its denominator the average of a ratio is its numerator's sum over its denominator's.
  for (const allowed of [(r: any) => r.px.wavg(r.qty), (r: any) => r.px.max(), (r: any) => r.px.min(), (r: any) => r.px.median(), (r: any) => r.px.count(), (r: any) => r.px.std(), (r: any) => r.bal.mean(), (r: any) => r.bal.max(), (r: any) => r.bal.std(), (r: any) => r.qty.sum(), (r: any) => r.qty.mean()]) {
    assert.equal(refused(allowed), undefined);
  }
  // With NaN made NULL the column is the column still: what is refused of it is refused, and what it carries it carries.
  assert.match(refused((r) => r.px.nanToNull().sum())!, /^E-ROLE: Measure "m" cannot apply sum\(\) to ratio column "px" \("fee" \/ "qty"\)\./);
  assert.match(refused((r) => r.bal.nanToNull().sum())!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  assert.match(refused((r) => r.px.wavg(r.bal.nanToNull()))!, /^E-ROLE: Measure "m" cannot apply wavg\(\) to ratio column "px"/);
  assert.equal(refused((r) => r.px.nanToNull().wavg(r.qty)), undefined);
  assert.deepEqual(frame.groupBy("acct").agg((r: any) => ({ level: r.bal.nanToNull().mean() })).roles().roles.measures, [["level", { kind: "snapshot", entityKey: ["acct"] }]]);
  // A value computed from one is a new value, with no role to misuse; and so is the column once it is assigned one.
  assert.equal(refused((r) => r.bal.mul(2).sum()), undefined);
  assert.equal(refusal(() => frame.assign((r: any) => ({ bal: r.bal.add(1) })).agg((r: any) => ({ m: r.bal.sum() }))), undefined);
  // A plan as data meets the same refusal where it is given to a catalog whose table says what the column is.
  const model = catalog(snapshot({ inferred: {}, annotated: DECLARED }, NONE)) as unknown as { frame(plan: unknown): unknown };
  const plain = tableRef("m", "trades", { acct: t.String, bal: t.Float64 }).groupBy("acct").agg((r) => ({ total: r.bal.sum() }));
  assert.equal(plain.sql().sql.startsWith("SELECT "), true);
  assert.equal(refusal(() => model.frame(read(bytes(plain))))?.code, "E-ROLE");

  // E-ROLE inside composite measures and inside every window scope (over, cum, roll; T3 #231, decision 0090).
  assert.match(refused((r) => r.bal.sum().add(1))!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  assert.match(refused((r) => r.px.mean().mul(2))!, /^E-ROLE: Measure "m" cannot apply mean\(\) to ratio column "px"/);
  const winRefused = (build: (r: any) => unknown): string | undefined => refusal(() => frame.assign((r: any) => ({ m: build(r) })))?.message;
  // Snapshot sum is refused under cum(), roll({ rows }), roll({ window }), over(), and over({ by: "sym" })...
  assert.match(winRefused((r) => r.bal.sum().over())!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  assert.match(winRefused((r) => r.bal.sum().over({ by: "sym" }))!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  assert.match(winRefused((r) => r.bal.sum().cum())!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  assert.match(winRefused((r) => r.bal.sum().roll({ rows: 3 }))!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  assert.match(winRefused((r) => r.bal.sum().roll({ window: "1h", on: "ts" }))!, /^E-ROLE: Measure "m" sums snapshot column "bal"/);
  // ...but admitted at one instant under over({ by: "ts" }) where ts is eventTime, and mean/first/last are admitted everywhere.
  assert.equal(winRefused((r) => r.bal.sum().over({ by: "ts" })), undefined);
  assert.equal(winRefused((r) => r.bal.mean().roll({ window: "1h", on: "ts" })), undefined);
  // Ratio sum, mean, ewm, and mis-weighted wavg are refused under every window scope; denominator-weighted wavg and min/max are admitted.
  assert.match(winRefused((r) => r.px.sum().over({ by: "sym" }))!, /^E-ROLE: Measure "m" cannot apply sum\(\) to ratio column "px"/);
  assert.match(winRefused((r) => r.px.mean().cum())!, /^E-ROLE: Measure "m" cannot apply mean\(\) to ratio column "px"/);
  assert.match(winRefused((r) => r.px.mean().roll({ rows: 3 }))!, /^E-ROLE: Measure "m" cannot apply mean\(\) to ratio column "px"/);
  assert.match(winRefused((r) => r.px.ewm({ halflife: "1h" }).roll({ window: "1h", on: "ts" }))!, /^E-ROLE: Measure "m" cannot apply ewm\(\) to ratio column "px"/);
  assert.match(winRefused((r) => r.px.wavg(r.bal).over({ by: "sym" }))!, /^E-ROLE: Measure "m" cannot apply wavg\(\) to ratio column "px"/);
  assert.equal(winRefused((r) => r.px.wavg(r.qty).over({ by: "sym" })), undefined);
  assert.equal(winRefused((r) => r.px.min().roll({ rows: 3 })), undefined);
  // Loaded plan with a windowed snapshot sum meets the same E-ROLE refusal against the catalog.
  const plainWin = tableRef("m", "trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), seq: t.UInt64, bal: t.Float64 }).assign((r) => ({ total: r.bal.sum().cum({ by: "sym", orderBy: ["ts", "seq"] }) }));
  assert.equal(refusal(() => model.frame(read(bytes(plainWin))))?.code, "E-ROLE");
});

test("§8.1: join, union, limit, and latestBy propagate clocks, measures, dimensions, and knownAt collapse rules", () => {
  const tables = (left: Roles, right: Roles): { trades: any; quotes: any } => tablesOf({ trades: { inferred: {}, annotated: left }, quotes: { inferred: {}, annotated: right } });
  const QUOTED: Roles = { entityKeys: ["sym"], eventTime: "ts", knownAt: { column: "t2" }, measures: [["size", { kind: "additive" }], ["px", { kind: "additive", unit: "usd" }]], dimensions: [["src", {}], ["sym", { values: ["A"] }]], appendOnly: true };
  const { trades: left, quotes } = tables(DECLARED, QUOTED);
  const joined = left.join(quotes, { on: "sym", how: "left", suffix: "_q" }).roles();
  // A key is the left's column, with the left's role, and the right side's dimension follows the left's.
  assert.deepEqual(joined.roles.dimensions, [["sym", {}], ["venue", { values: ["XNAS", "XNYS"] }], ["src", {}]]);
  // Nothing says how many rows of one side a row of the other meets, so a row of either can be there several times and be
  // counted each time: what added up no longer does. A level and a ratio are true of each copy.
  assert.deepEqual(joined.roles.measures, [["bal", { kind: "snapshot", entityKey: ["acct"] }], ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }]]);
  const counted = (expect: string): unknown => left.join(quotes, { on: "sym", expect, suffix: "_q" }).roles().roles.measures.filter(([, measure]: [string, { kind: string }]) => measure.kind === "additive");
  const [qty, fee, size, quoted] = [["qty", { kind: "additive", unit: "shares" }], ["fee", { kind: "additive", unit: "shares" }], ["size", { kind: "additive" }], ["px_q", { kind: "additive", unit: "usd" }]];
  // The side that cannot repeat keeps its own: both in a 1:1 join, where the right side's `px` is `px_q` (S9).
  assert.deepEqual([counted("1:1"), counted("m:1"), counted("1:m"), counted("m:m")], [[qty, fee, size, quoted], [qty, fee], [size, quoted], []]);
  assert.deepEqual(joined.dropped.filter((drop: { role: string }) => drop.role === "measures").map((drop: { column: string; reason: string }) => [drop.column, drop.reason]), [
    ...["qty", "fee"].map((column) => [column, "Join may duplicate left-side rows, invalidating additive aggregation."]),
    ...["size", "px"].map((column) => [column, "Join may duplicate right-side rows, invalidating additive aggregation."]),
  ]);
  // A left row can be there twice, so nothing tells its copies apart: neither `uniqueOrder` nor the tie-break (§8.4).
  assert.deepEqual([joined.roles.eventTime, joined.roles.entityKeys, joined.roles.knownAt, joined.roles.tieBreakSeq, joined.roles.uniqueOrder, joined.roles.appendOnly], ["ts", ["sym"], undefined, undefined, undefined, undefined]);
  // The left side's first, then the right side's, each named as its own side names it: both have a `knownAt` on a column called t2.
  assert.deepEqual(dropped(joined).filter((line) => !line.startsWith("measures")), ["knownAt t2 @1", "lateness @1", "tieBreakSeq seq @1", "uniqueOrder @1", "appendOnly @1", "entityKeys sym @1", "eventTime ts @1", "knownAt t2 @1", "dimensions sym @1"]);
  assert.deepEqual(joined.dropped.filter((drop: { role: string }) => drop.role === "knownAt").map((drop: { reason: string }) => drop.reason), [
    "Both sides declare row availability; the joined row is available at the later of the two timestamps, which neither single column represents.",
    "Right-side clock roles are not carried across a join (only left-side clocks are kept).",
  ]);
  // A key is the left side's column: the right side's dimension of it, with a list the left's values were never held to, is not the result's.
  assert.equal(joined.dropped.at(-1).reason, 'Right-side join key "sym" is replaced by the left-side column.');
  const bare = tables({ eventTime: "ts" }, QUOTED).trades.join(quotes, { on: "sym", how: "left", suffix: "_q" }).roles().roles;
  assert.deepEqual(bare.dimensions, [["src", {}]]);
  // A join that cannot repeat a left row keeps what tells rows apart, and an inner join of two append-only sides is append-only.
  const one = left.join(quotes, { on: "sym", expect: "m:1", suffix: "_q" }).roles().roles;
  assert.deepEqual([one.tieBreakSeq, one.uniqueOrder, one.appendOnly], ["seq", true, true]);
  // A semi join has rows of its left side, each once, and a row is there once a match is known: with a `knownAt` on both
  // sides no column says when. An anti join's rows have nothing beside them, and were there from when they were known.
  // No join keeps `lateness`: a row of the right side that arrives adds to the rows of any event time, or changes them.
  const { lateness: _late, ...late } = left.roles().roles;
  const { knownAt: _known, ...unknown } = late;
  const { appendOnly: _append, ...changing } = late;
  assert.deepEqual(left.join(quotes, { on: "sym", how: "semi" }).roles().roles, unknown);
  assert.deepEqual(left.join(tables(DECLARED, { eventTime: "ts", appendOnly: true }).quotes, { on: "sym", how: "semi" }).roles().roles, late);
  assert.deepEqual(left.join(quotes, { on: "sym", how: "anti" }).roles().roles, changing);
  // `assumedLag` stands in for a `knownAt`, on either side: where both sides say when a row is known, neither says it of the joined row.
  const lagged: Roles = { eventTime: "ts", assumedLag: hour };
  const known = (l: Roles, r: Roles): unknown => {
    const both = tables(l, r);
    const { knownAt, assumedLag } = both.trades.join(both.quotes, { on: "sym", expect: "m:1", suffix: "_q" }).roles().roles;
    return [knownAt, assumedLag];
  };
  assert.deepEqual([known(lagged, { knownAt: { column: "t2" } }), known({ knownAt: { column: "t2" } }, lagged), known(lagged, lagged), known(lagged, { eventTime: "ts" }), known({ knownAt: { column: "t2" } }, {})], [
    [undefined, undefined],
    [undefined, undefined],
    [undefined, undefined],
    [undefined, hour],
    [{ column: "t2" }, undefined],
  ]);
  // What either side folded is folded in what is joined of them: a pick of the latest quotes, and quotes declared folded.
  const latest = tables(DECLARED, {}).quotes.latestBy({ key: "sym", orderBy: "ts" });
  assert.deepEqual(left.join(latest, { on: "sym", expect: "m:1", suffix: "_q" }).roles().roles.knownAt, { column: "t2", collapsed: true });
  const stale = tables(DECLARED, { knownAt: { column: "t2", collapsed: true } });
  assert.deepEqual(stale.trades.join(stale.quotes, { on: "sym", how: "anti" }).roles().roles.knownAt, { column: "t2", collapsed: true });
  assert.deepEqual(tables({}, {}).trades.join(latest, { on: "sym", suffix: "_q" }).withRoles({ knownAt: { column: "t2" } }).roles().roles, { knownAt: { column: "t2", collapsed: true } });
  const asof = left.asofJoin(quotes, { on: "sym", time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" }).roles().roles;
  assert.deepEqual([asof.tieBreakSeq, asof.uniqueOrder, asof.appendOnly, asof.knownAt], ["seq", true, undefined, undefined]);
  // It gives a left row one match at most, and a right row to any number of left rows: the left side's measures add up still.
  assert.deepEqual(asof.measures.filter(([, measure]: [string, { kind: string }]) => measure.kind === "additive"), [qty, fee]);

  // A union: what every input has, and the same. Two inputs can each hold a row.
  const other = left.withRoles({ eventTime: "t3", tieBreakSeq: "seq", lateness: hour, uniqueOrder: true, measures: [["qty", { kind: "additive", unit: "usd" }]] });
  const united = left.union(other).roles();
  assert.deepEqual(united.roles, { entityKeys: ["sym"], knownAt: { column: "t2" }, measures: DECLARED.measures!.filter(([column]) => column !== "qty"), dimensions: DECLARED.dimensions, appendOnly: true });
  assert.deepEqual(dropped(united), ["eventTime ts @1", "tieBreakSeq seq @1", "measures qty @1", "uniqueOrder @1", "lateness @1"]);
  // Inputs that agree on everything still lose what tells rows apart, and nothing else.
  assert.deepEqual(dropped(left.union(left, left).roles()), ["tieBreakSeq seq @1", "uniqueOrder @1"]);
  // A role rests on inference alone where it does in every input.
  const guessed = tables({}, {}).trades;
  const half = tablesOf({ trades: { inferred: { eventTime: "ts", entityKeys: ["sym"] }, annotated: {} }, quotes: NONE }).trades as any;
  assert.deepEqual([half.union(half).roles().inferred, half.union(half.withRoles({ eventTime: "ts" })).roles().inferred, guessed.union(guessed).roles().inferred], [["entityKeys", "eventTime"], ["entityKeys"], []]);

  // The latest row of a key is replaced whenever a later one arrives, and a limit lets a row go: neither result is
  // append-only, and the rows of an event time do not stop changing a while after it.
  assert.deepEqual([dropped(left.latestBy({ key: "sym", orderBy: "ts" }).roles()), dropped(left.limit(3).roles())], [["lateness @1", "appendOnly @1"], ["lateness @1", "appendOnly @1"]]);
  assert.equal(left.limit(3).roles().dropped[0].reason, "limit()/limitBy() can evict existing rows as new rows arrive.");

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
  // What a row decides holds nothing, however it is reached: the value of another row is not the same for every row.
  assert.deepEqual(pick(left.filter((r: any) => r.t2.le(r.t3.shift(1, { orderBy: "seq" })))), { column: "t2", collapsed: true });
  // Folded stays folded, whatever is filtered after: it is the frame that is folded, so a `knownAt` declared later is too.
  const folded = left.latestBy({ key: "sym", orderBy: "ts" });
  assert.deepEqual(pick(folded.filter((r: any) => r.t2.le("2026-01-01T00:00:00Z"))), { column: "t2", collapsed: true });
  assert.deepEqual([folded.withRoles({ knownAt: { column: "t2" } }).roles().roles.knownAt, folded.withRoles({ knownAt: { column: "t3" } }).roles().roles.knownAt], [{ column: "t2", collapsed: true }, { column: "t3", collapsed: true }]);
  const plain = tableRef("m", "t", { k: t.String, at: t.DateTime64(3, "UTC") });
  assert.deepEqual(plain.latestBy({ key: "k", orderBy: "at" }).withRoles({ knownAt: { column: "at" } }).roles().roles, { knownAt: { column: "at", collapsed: true } });
  // A filter that holds a column BEFORE withRoles() propagates via boundedCols, so latestBy() preserves un-collapsed clocks and downstream joins stay un-poisoned (#525).
  assert.deepEqual(plain.filter((r) => r.at.le("2026-01-01T00:00:00Z")).withRoles({ knownAt: { column: "at" } }).latestBy({ key: "k", orderBy: "at" }).roles().roles, { knownAt: { column: "at" } });
  const biPlain = tableRef("m", "bi", { k: t.String, at: t.DateTime64(3, "UTC"), rec_ts: t.DateTime64(3, "UTC") });
  const biDedup = biPlain
    .filter((r) => [r.at.le("2026-01-01T00:00:00Z"), r.rec_ts.le("2026-01-01T00:00:00Z")])
    .rename({ rec_ts: "rec" })
    .withRoles({ knownAt: { column: "at" }, recordedAt: { column: "rec" } })
    .latestBy({ key: "k", orderBy: ["at", "rec"] });
  assert.deepEqual(biDedup.roles().roles, { knownAt: { column: "at" }, recordedAt: { column: "rec" } });
  assert.equal(biDedup.join(plain.withRoles({ knownAt: { column: "at" }, recordedAt: { column: "at" } }), { on: "k", knownAt: "later", recordedAt: "later" }).roles().roles.recordedAt?.collapsed, undefined);
  assert.deepEqual(plain.withRoles({ knownAt: { column: "at" } }).filter((r) => r.at.le("2026-01-01T00:00:00Z")).latestBy({ key: "k", orderBy: "at" }).roles().roles, { knownAt: { column: "at" } });
  // A union of a folded frame and one that is not is folded.
  assert.deepEqual(left.union(left.latestBy({ key: "sym", orderBy: "ts" })).roles().roles.knownAt, { column: "t2", collapsed: true });
});

test("§8.1: withRoles replaces specified roles per column and clears dependent roles when eventTime or entityKeys change", () => {
  const frame = trades(DECLARED);
  const again = frame.withRoles({ eventTime: "t3", lateness: hour, measures: [["qty", { kind: "snapshot", entityKey: ["sym"] }]], dimensions: [["venue", { enabled: false }]], appendOnly: false }).roles();
  assert.deepEqual([again.roles.eventTime, again.roles.lateness, again.roles.tieBreakSeq, again.roles.uniqueOrder, again.roles.appendOnly], ["t3", hour, undefined, undefined, undefined]);
  assert.deepEqual([again.roles.measures!.find(([column]: readonly [string, unknown]) => column === "qty")![1], again.roles.dimensions], [{ kind: "snapshot", entityKey: ["sym"] }, [["sym", {}]]]);
  assert.deepEqual(dropped(again), ["tieBreakSeq seq @1", "uniqueOrder @1"]);
  // The same event time said again takes nothing with it, and other entity keys take `uniqueOrder`.
  assert.deepEqual(frame.withRoles({ eventTime: "ts" }).roles().dropped, []);
  assert.deepEqual(dropped(frame.withRoles({ entityKeys: ["sym", "venue"] }).roles()), ["tieBreakSeq seq @1", "uniqueOrder @1"]);
  assert.deepEqual(frame.withRoles({ entityKeys: ["sym", "venue"], tieBreakSeq: "seq", uniqueOrder: true }).roles().dropped, []);
  // What is about the event time needs one.
  const bare = tableRef("m", "t", { ts: t.DateTime64(3, "UTC"), seq: t.UInt64 });
  assert.match(refusal(() => bare.withRoles({ tieBreakSeq: "seq" }))!.message, /^E-TYPE: Inconsistent roles: tieBreakSeq requires eventTime, but no eventTime role is declared\. Declare an eventTime role alongside it\./);
  assert.equal(refusal(() => bare.withRoles({ eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true })), undefined);
});

test("§8.1, §8.5: last() defaults to the frame's eventTime role and fails with E-ROLE when no eventTime is present", () => {
  const frame = trades({}, { eventTime: "ts" });
  assert.equal(bytes(frame.last("1h")), bytes(frame.last("1h", { on: "ts" })));
  // The role as the frame has it where the verb is called: under its new name after a rename, and gone after a drop.
  assert.equal(bytes(frame.rename({ ts: "at" }).last("1h")), bytes(frame.rename({ ts: "at" }).last("1h", { on: "at" })));
  assert.equal(
    refusal(() => frame.drop("ts").last("1h"))?.message,
    'E-ROLE: last() requires a time column, but no { on } option was passed and the frame has no eventTime role (eventTime "ts" was dropped at verb 1: "ts" is dropped). Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).',
  );
  for (const none of [trades({}), tableRef("m", "t", { ts: t.DateTime64(3, "UTC") })]) {
    assert.equal(refusal(() => none.last("1h"))?.message, "E-ROLE: last() requires a time column, but no { on } option was passed and the frame has no eventTime role. Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).");
  }
});

test("§8.1, L12/time: resample sets eventTime, validInterval, and bucket-end knownAt when the input has no knownAt (decision 0085)", () => {
  const step5m = { kind: "fixed", ns: "300000000000" } as const;
  const step1h = { kind: "fixed", ns: "3600000000000" } as const;
  const frame = trades(DECLARED);
  const made = frame.resample("5m", { on: "ts", by: ["sym"] }).agg((r: any) => ({ shares: r.qty.sum(), known: r.t2.max() })).roles();
  assert.deepEqual(made.roles, {
    entityKeys: ["sym"],
    eventTime: "ts",
    validInterval: { column: "ts", step: step5m, label: "left" },
    knownAt: { column: "known" },
    measures: [["shares", { kind: "additive", unit: "shares" }]],
    dimensions: [["sym", {}]],
  });
  // What was about the time of a row is not about the label of its bucket.
  assert.deepEqual(dropped(made).filter((line) => /lateness|uniqueOrder|tieBreakSeq/.test(line)), ["tieBreakSeq seq @1", "lateness @1", "uniqueOrder @1"]);
  // When input had a knownAt that was not aggregated with max(), knownAt is dropped rather than faked as bucket end.
  const noMax = frame.resample("5m", { on: "ts", by: ["sym"] }).agg((r: any) => ({ shares: r.qty.sum() })).roles();
  assert.equal(noMax.roles.knownAt, undefined);
  assert.ok(dropped(noMax).includes("knownAt t2 @1"));
  // A frame with no knownAt or assumedLag gets bucket end as knownAt: { column, offset } for left, { column } for right.
  const plainLeft = tableRef("m", "t", { ts: t.DateTime64(3, "UTC") }).resample("1h", { on: "ts" }).agg(() => ({ n: count() })).roles();
  assert.deepEqual(plainLeft.roles, {
    eventTime: "ts",
    validInterval: { column: "ts", step: step1h, label: "left" },
    knownAt: { column: "ts", offset: step1h },
    measures: [["n", { kind: "additive" }]],
  });
  const plainRight = tableRef("m", "t", { ts: t.DateTime64(3, "UTC") }).resample("1h", { on: "ts", label: "right" }).agg(() => ({ n: count() })).roles();
  assert.deepEqual(plainRight.roles, {
    eventTime: "ts",
    validInterval: { column: "ts", step: step1h, label: "right" },
    knownAt: { column: "ts" },
    measures: [["n", { kind: "additive" }]],
  });
  // Downstream rename/drop follow validInterval and knownAt.offset; join({ knownAt: "later" }) refuses offset knownAt.
  const renamed = tableRef("m", "t", { ts: t.DateTime64(3, "UTC"), sym: t.String }).resample("1h", { on: "ts", by: ["sym"] }).agg(() => ({ n: count() })).rename({ ts: "bar" });
  assert.deepEqual(renamed.roles().roles, {
    eventTime: "bar",
    validInterval: { column: "bar", step: step1h, label: "left" },
    knownAt: { column: "bar", offset: step1h },
    measures: [["n", { kind: "additive" }]],
  });
  const rightSide = trades({ knownAt: { column: "t2" } });
  assert.equal(refusal(() => trades({}).resample("1h", { on: "ts", by: ["sym"] }).agg(() => ({ n: count() })).join(rightSide, { on: "sym", knownAt: "later" }))?.code, "E-ROLE");
  // Right-labelled resample has a plain instant column as knownAt, so join({ knownAt: "later" }) accepts it.
  assert.equal(refusal(() => trades({}).resample("1h", { on: "ts", by: ["sym"], label: "right" }).agg(() => ({ n: count() })).join(rightSide, { on: "sym", knownAt: "later" })), undefined);
});

// ---- a plan as data, and a catalog with roles declared -------------------------------------------------

test("§8.1: rolesOf() and catalog.frame() recover the exact builder-chain roles from serialized IR plans", () => {
  const roles: TableRoles = { inferred: { dimensions: [["venue", {}]] }, annotated: DECLARED };
  const snap = snapshot(roles, NONE);
  const table = tablesOf({ trades: roles, quotes: NONE }).trades as any;
  const chains: Record<string, any> = {
    table,
    "a filter, a projection and a rename": table.filter((r: any) => r.qty.gt(1)).select("sym", "ts", "qty", "fee", "t2").assign((r: any) => ({ total: r.qty.add(r.fee) })).rename({ ts: "at" }).drop("fee"),
    "an aggregation": table.groupBy(["sym", "ts"]).agg((r: any) => ({ shares: r.qty.sum(), known: r.t2.max() })).sortBy("sym").limit(5),
    "a declaration in the chain": table.select("sym", "ts", "seq", "qty").withRoles({ eventTime: "ts", tieBreakSeq: "seq", measures: [["qty", { kind: "additive", unit: "lots" }]] }).sortBy("ts"),
    "distinct rows": table.select("sym", "qty", "bal", "acct").distinct(),
    "value counts": table.valueCounts("venue"),
  };
  const model = catalog(snap) as unknown as { frame(plan: unknown): { roles(): FrameRoles } };
  for (const [what, frame] of Object.entries(chains)) {
    const plan = read(bytes(frame));
    assert.deepEqual(rolesOf(plan, snap), frame.roles(), what);
    assert.deepEqual(model.frame(plan).roles(), frame.roles(), what);
  }
  // A plan as data may give a group key another name than its column's, which no builder writes: the key has the
  // column's roles under the name it has, and a column that is two keys has them under the first.
  const grouped = JSON.parse(bytes(table.groupBy(["sym", "ts"]).agg((r: any) => ({ shares: r.qty.sum() }))));
  const keyed = (keys: Record<string, string>): FrameRoles => {
    grouped.root.keys = Object.entries(keys).map(([name, column]) => [name, { kind: "col", name: column }]);
    const plan = read(canonicalize(grouped));
    assert.deepEqual(model.frame(plan).roles(), rolesOf(plan, snap));
    return rolesOf(plan, snap);
  };
  const shares: Roles["measures"] = [["shares", { kind: "additive", unit: "shares" }]];
  const other = keyed({ k: "sym", at: "ts", sym: "venue" });
  assert.deepEqual(other.roles, { entityKeys: ["k"], eventTime: "at", measures: shares, dimensions: [["sym", { values: ["XNAS", "XNYS"] }], ["k", {}]], lateness: hour, uniqueOrder: true });
  assert.deepEqual(dropped(other), ["tieBreakSeq seq @1", "knownAt t2 @1", "appendOnly @1", "measures fee @1", "measures bal @1", "measures px @1"]);
  const twice = keyed({ k: "sym", k2: "sym", day: "ts" });
  assert.deepEqual(twice.roles, { entityKeys: ["k"], eventTime: "day", measures: shares, dimensions: [["k", {}]], lateness: hour, uniqueOrder: true });
  assert.equal(dropped(twice).includes("dimensions venue @1"), true);
  // The same plan over a snapshot that says nothing of its table has what the plan itself declares, plus synthesized inferred additive roles for count()/sum().
  const bare = snapshot(NONE, NONE);
  assert.deepEqual(rolesOf(read(bytes(chains["an aggregation"])), bare), { roles: { measures: [["shares", { kind: "additive" }]] }, inferred: ["measures"], dropped: [] });
  assert.deepEqual(rolesOf(read(bytes(chains["a declaration in the chain"])), bare).roles, { eventTime: "ts", tieBreakSeq: "seq", measures: [["qty", { kind: "additive", unit: "lots" }]] });
  // It takes a plan and a snapshot, and what is neither is refused as each is anywhere.
  assert.equal(refusal(() => (rolesOf as any)(table.toIR(), {}))?.code, "E-IR");
  assert.equal(refusal(() => (rolesOf as any)({}, snap))?.code, "E-IR");
  assert.equal(refusal(() => (rolesOf as any)(table.toIR(), snap, 1))?.code, "E-TYPE");
});

test("§8: catalog({ roles }) and catalog.annotate() layer validated role overlays immutably over snapshot roles", () => {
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

  // Validated against table schemas: table/column existence and role consistency.
  const refused = (overlays: unknown): string => refusal(() => plain.annotate(overlays))!.message.split(". ")[0]!;
  assert.equal(refused([{ database: "m", table: "fills", roles: { appendOnly: true } }]), 'E-NAME: Cannot apply role overlay: table "fills" not found in database "m"');
  assert.equal(refused([{ database: "m", table: "trades", roles: { eventTime: "when" } }]), 'E-NAME: Invalid roles for m.trades: role references missing column "when"');
  assert.equal(refused([{ database: "m", table: "quotes", roles: { uniqueOrder: true } }]), "E-TYPE: Invalid roles for m.quotes: uniqueOrder requires eventTime, but no eventTime role is declared");
  assert.match(refused([{ database: "m", table: "trades", roles: { eventTime: 7 } }]), /^E-TYPE: Invalid catalog role overlays/);
  assert.match(refused([{ database: "m", table: "trades", roles: {} }]), /^E-TYPE: Invalid catalog role overlays/);
  for (const notAList of [undefined, null, {}, "roles", 7]) assert.match(refused(notAList), /^E-TYPE: Invalid catalog role overlays: expected an array, got /);
  // An overlay is read as data from outside is: a field too many, one too few, or one that is not plain data, and it is refused whole.
  let ran = 0;
  const hostile = [
    [{ database: "m", table: "trades", roles: { appendOnly: true }, sql: "SELECT 1" }],
    [{ database: "m", table: "trades" }],
    [{ database: 7, table: "trades", roles: { appendOnly: true } }],
    [{ table: "trades", roles: { appendOnly: true }, get database() { ran++; return "m"; } }],
    [{ database: "m", table: "trades", roles: { ["__proto__"]: { eventTime: "ts" } } }],
  ];
  for (const overlays of hostile) assert.match(refused(overlays), /^E-TYPE: Invalid catalog role overlays: /);
  assert.equal(ran, 0);
  assert.equal(refusal(() => load({ roles: {} }))?.code, "E-TYPE");
  assert.equal(refusal(() => (plain.annotate as any)([], 1))?.code, "E-TYPE");
  // With nothing to declare it is the catalog again.
  assert.deepEqual(plain.annotate([]).db.m.trades.roles(), plain.db.m.trades.roles());
});

test("§8: catalog() rejects snapshots with invalid, inconsistent, duplicate, or disallowed inferred roles", () => {
  const load = (roles: TableRoles): unknown => catalog(snapshot(roles, NONE));
  assert.match(refusal(() => load({ inferred: { eventTime: "when" }, annotated: {} }))!.message, /^E-IR: Invalid catalog snapshot: table "trades": role references missing column "when"\./);
  assert.match(refusal(() => load({ inferred: {}, annotated: { measures: [["px", { kind: "ratio", numerator: "fee", denominator: "gone" }]] } }))!.message, /role references missing column "gone"/);
  assert.match(refusal(() => load({ inferred: {}, annotated: { lateness: hour } }))!.message, /^E-IR: Invalid catalog snapshot: table "trades": lateness requires eventTime, but no eventTime role is declared\./);
  assert.equal(refusal(() => load({ inferred: { eventTime: "ts" }, annotated: { lateness: hour } })), undefined);
  // What only a person can say of the data is not inferred (§8.5), whoever wrote the snapshot.
  for (const [inferred, what] of [[{ knownAt: { column: "t2" } }, "knownAt"], [{ eventTime: "ts", uniqueOrder: true }, "uniqueOrder"], [{ measures: [["bal", { kind: "snapshot", entityKey: ["acct"] }]] }, "ratio or snapshot measure"]] as const) {
    assert.equal(refusal(() => load({ inferred: inferred as Roles, annotated: {} }))!.message.startsWith(`E-IR: Invalid catalog snapshot: table "trades" has inferred role ${what}, which cannot be inferred.`), true);
  }
  assert.equal(refusal(() => load({ inferred: { eventTime: "ts", entityKeys: ["sym"], measures: [["qty", { kind: "additive" }]], dimensions: [["sym", {}]] }, annotated: {} })), undefined);
  // A column has one measure and one dimension: of two, neither is the one meant. In a snapshot, an overlay and a declaration alike.
  const two: Roles = { measures: [["qty", { kind: "additive" }], ["qty", { kind: "additive", unit: "lots" }]] };
  assert.match(refusal(() => load({ inferred: {}, annotated: two }))!.message, /^E-IR: Invalid catalog snapshot: duplicate column "qty" in measures\./);
  assert.match(refusal(() => (catalog(snapshot(NONE, NONE)) as any).annotate([{ database: "m", table: "trades", roles: two }]))!.message, /^E-TYPE: Invalid catalog role overlays: duplicate column "qty" in measures\./);
  assert.equal(refusal(() => trades({}).withRoles({ dimensions: [["sym", {}], ["sym", { values: ["a"] }]] }))!.message, 'E-TYPE: Invalid roles declaration: duplicate column "sym" in dimensions. Pass a valid Roles object referencing columns present in the frame.');
});

// ---- a declaration writes no SQL -------------------------------------------------------------------------

test("§8.1 [property]: inserting withRoles() anywhere in a generated plan leaves compiled SQL, parameters, and settings unchanged", () => {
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
  assert.deepEqual([TRADES.length, QUOTES.length], [13, 8]);
});

test("CORE 0015 (§8, §8.1): nonAdditive rejects sum/mean/ewm/wavg and allows min/max/first/last/count/nunique", () => {
  const f = tableRef("m", "bonds", { id: t.String, ts: t.DateTime64(3, "UTC"), spread: t.Float64, wt: t.Float64, seq: t.UInt64 })
    .withRoles({
      eventTime: "ts",
      tieBreakSeq: "seq",
      entityKeys: ["id"],
      measures: [["spread", { kind: "nonAdditive", reason: "credit spread", unit: "bps" }]],
    });

  for (const [label, run] of [
    ["sum", () => f.agg((r) => ({ x: r.spread.sum() }))],
    ["mean", () => f.agg((r) => ({ x: r.spread.mean() }))],
    ["ewm", () => f.agg((r) => ({ x: r.spread.ewm({ halflife: "1d" }) }))],
    ["wavg", () => f.agg((r) => ({ x: r.spread.wavg(r.wt) }))],
    ["groupBy sum", () => f.groupBy("id").agg((r) => ({ x: r.spread.sum() }))],
    ["window sum", () => f.select((r) => ({ x: r.spread.sum().over({ by: "id" }) }))],
  ] as const) {
    const err = refusal(run);
    assert.equal(err?.code, "E-ROLE", label);
    assert.match(err!.message, /non-additive \(credit spread\)/, label);
  }

  assert.doesNotThrow(() => f.groupBy("id").agg((r) => ({ lo: r.spread.min(), hi: r.spread.max(), f0: r.spread.first(), f1: r.spread.last(), n: r.spread.count(), u: r.spread.nunique() })));
  assert.doesNotThrow(() => f.distinct());
  assert.doesNotThrow(() => f.join(f, { on: "id", expect: "1:1" }));
  assert.match(
    refusal(() => catalog(snapshot({ inferred: { measures: [["spread", { kind: "nonAdditive" }]] }, annotated: {} }, NONE)))!.message,
    /has inferred role non-additive measure, which cannot be inferred/,
  );
});

test("CORE 0015 (§8, §8.1): companion columns (currencyColumn, unitColumn, qualifiedBy) propagate and enforce grouping or single-value pinning; unitMultiplier checks additive combinations", () => {
  const base = tableRef("m", "flows", {
    entity: t.String,
    ccy: t.String,
    uom: t.String,
    basis: t.String,
    amt: t.Float64,
    fee: t.Float64,
    feeB: t.Float64,
    nav: t.Float64,
    w: t.Float64,
  }).withRoles({
    entityKeys: ["entity"],
    measures: [
      ["amt", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 }],
      ["fee", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 }],
      ["feeB", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1000 }],
      ["nav", { kind: "snapshot", entityKey: ["entity"], currency: "USD", qualifiedBy: ["basis"] }],
    ],
  });

  // 1. Companion columns propagate across select, assign, rename, and join, and drop measure when dropped.
  assert.deepEqual(base.select("entity", "ccy", "uom", "basis", "amt").roles().roles.measures, [["amt", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 }]]);
  const renamed = base.rename({ ccy: "curr", basis: "accounting" });
  assert.deepEqual(renamed.roles().roles.measures?.find(([k]) => k === "amt")?.[1], { kind: "additive", currencyColumn: "curr", unitColumn: "uom", qualifiedBy: ["accounting"], unitMultiplier: 1 });
  assert.equal(base.drop("ccy").roles().roles.measures?.find(([k]) => k === "amt"), undefined);
  assert.ok(base.drop("ccy").roles().dropped.some((d) => d.role === "measures" && d.column === "amt"));

  const joined = base.join(base.select("entity", "ccy", "uom", "basis", "amt"), { on: "entity", expect: "1:1", suffix: "_r" });
  const rMeasure = joined.roles().roles.measures?.find(([k]) => k === "amt_r")?.[1];
  assert.deepEqual(rMeasure, { kind: "additive", currencyColumn: "ccy_r", unitColumn: "uom_r", qualifiedBy: ["basis_r"], unitMultiplier: 1 });

  // 2. unitMultiplier compatibility in additive combinations.
  const sameScale = base.assign((r) => ({ net: r.amt.add(r.fee) }));
  assert.deepEqual(sameScale.roles().roles.measures?.find(([k]) => k === "net")?.[1], { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 });
  const diffScale = base.assign((r) => ({ mixed: r.amt.add(r.feeB) }));
  assert.equal(diffScale.roles().roles.measures?.find(([k]) => k === "mixed"), undefined);

  // 3. Ungrouped and unpinned companion column throws E-ROLE on value aggregations, including windows & composite sums.
  for (const [label, bad] of [
    ["agg sum", () => base.agg((r) => ({ total: r.amt.sum() }))],
    ["groupBy entity", () => base.groupBy("entity").agg((r) => ({ total: r.amt.sum() }))],
    ["missing basis", () => base.groupBy(["entity", "ccy", "uom"]).agg((r) => ({ total: r.amt.sum() }))],
    ["composite sum", () => base.groupBy("entity").agg((r) => ({ total: r.amt.add(r.fee).sum() }))],
    ["snapshot last", () => base.groupBy("entity").agg((r) => ({ endNav: r.nav.last({ orderBy: "entity" }) }))],
    ["window sum", () => base.select((r) => ({ w: r.amt.sum().over({ by: "entity" }) }))],
    ["OR filter", () => base.filter((r) => r.ccy.eq("USD").or(r.ccy.eq("EUR"))).groupBy(["entity", "uom", "basis"]).agg((r) => ({ total: r.amt.sum() }))],
    ["optional param", () => base.filter((r) => [r.ccy.eq(param.optional("c")), r.uom.eq("units"), r.basis.eq("GAAP")]).groupBy("entity").agg((r) => ({ total: r.amt.sum() }))],
  ] as const) {
    assert.equal(refusal(bad)?.code, "E-ROLE", label);
  }

  // 4. Grouping by all companions OR pinning them via upstream eq (literal or required param) passes and cleans carried measure.
  const grouped = base.groupBy(["entity", "ccy", "uom", "basis"]).agg((r) => ({ total: r.amt.sum(), endNav: r.nav.last({ orderBy: "entity" }) }));
  assert.deepEqual(grouped.roles().roles.measures, [
    ["total", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 }],
    ["endNav", { kind: "snapshot", entityKey: ["entity"], currency: "USD", qualifiedBy: ["basis"] }],
  ]);

  const pinnedLit = base.filter((r) => [r.ccy.eq("USD"), r.uom.eq("units"), r.basis.eq("GAAP")]).groupBy("entity").agg((r) => ({ total: r.amt.sum(), endNav: r.nav.last({ orderBy: "entity" }) }));
  assert.deepEqual(pinnedLit.roles().roles.measures, [
    ["total", { kind: "additive", unitMultiplier: 1 }],
    ["endNav", { kind: "snapshot", entityKey: ["entity"], currency: "USD" }],
  ]);

  const pinnedParam = base.filter((r) => [r.ccy.eq(param("c")), r.uom.eq("units"), r.basis.eq("GAAP")]).agg((r) => ({ total: r.amt.sum() }));
  assert.deepEqual(pinnedParam.roles().roles.measures, [["total", { kind: "additive", unitMultiplier: 1 }]]);

  // 5. Filter before withRoles also tracks pinned columns (step fast-path preserved).
  const filterFirst = tableRef("m", "raw", { entity: t.String, ccy: t.String, amt: t.Float64 })
    .filter((r) => r.ccy.eq("USD"))
    .withRoles({ measures: [["amt", { kind: "additive", currencyColumn: "ccy" }]] })
    .groupBy("entity")
    .agg((r) => ({ total: r.amt.sum() }));
  assert.deepEqual(filterFirst.roles().roles.measures, [["total", { kind: "additive" }]]);

  // 6. count/nunique do not combine values, so companions are not required, and windows with companions in `by` pass.
  assert.doesNotThrow(() => base.groupBy("entity").agg((r) => ({ n: r.amt.count(), u: r.amt.nunique() })));
  assert.doesNotThrow(() => base.select((r) => ({ w: r.amt.sum().over({ by: ["entity", "ccy", "uom", "basis"] }) })));
});

test("§8.1, §8.3 [fixture]: withRoles({ measures: [[col, { kind: 'none' }]] }) retracts measure guards for exploratory overrides and records an assumed ledger entry (decision 0099)", () => {
  const guarded = tableRef("m", "portfolio", {
    entity: t.String,
    ts: t.DateTime64(3, "UTC"),
    ccy: t.String,
    bal: t.Float64,
    spread: t.Float64,
    px: t.Float64,
    fee: t.Float64,
    qty: t.Float64,
    amt: t.Float64,
  }).withRoles({
    entityKeys: ["entity"],
    eventTime: "ts",
    measures: [
      ["bal", { kind: "snapshot", entityKey: ["entity"] }],
      ["spread", { kind: "nonAdditive", reason: "credit spread" }],
      ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }],
      ["amt", { kind: "additive", currencyColumn: "ccy" }],
    ],
  });

  // Before retraction, all four throw E-ROLE on invalid aggregations.
  assert.equal(refusal(() => guarded.agg((r) => ({ s: r.bal.sum() })))?.code, "E-ROLE");
  assert.equal(refusal(() => guarded.agg((r) => ({ m: r.spread.mean() })))?.code, "E-ROLE");
  assert.equal(refusal(() => guarded.agg((r) => ({ m: r.px.mean() })))?.code, "E-ROLE");
  assert.equal(refusal(() => guarded.agg((r) => ({ s: r.amt.sum() })))?.code, "E-ROLE");

  // Retracting via { kind: "none" } clears those measure roles without recording drops, unlocks diagnostic aggs,
  // and records an explicit `assumed` ledger entry for each cleared measure.
  const cleared = guarded.withRoles({
    measures: [
      ["bal", { kind: "none" }],
      ["spread", { kind: "none" }],
      ["px", { kind: "none" }],
      ["amt", { kind: "none" }],
    ],
  });
  assert.equal(cleared.roles().roles.measures, undefined);
  assert.equal(cleared.roles().dropped.length, 0);
  const agg = cleared.agg((r) => ({
    rawBal: r.bal.sum(),
    rawSpread: r.spread.mean(),
    rawPx: r.px.mean(),
    rawAmt: r.amt.sum(),
  }));
  assert.doesNotThrow(() => agg.sql());
  const entries = agg.ledger().entries;
  for (const col of ["bal", "spread", "px", "amt"]) {
    assert.ok(
      entries.some((e) => e.verdict === "assumed" && e.source === "role" && e.what.includes(`cleared measure role on ${JSON.stringify(col)} (kind: "none")`)),
      `ledger records retraction on ${col}`,
    );
  }

  // Round-trips identically through serialized IR and catalog.frame().
  const snap = snapshot(NONE, NONE);
  const plain = tableRef("m", "trades", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    t2: t.DateTime64(3, "UTC"),
    t3: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    qty: t.Float64,
    fee: t.Float64,
    px: t.Float64,
    bal: t.Float64,
    acct: t.String,
    venue: t.String,
  })
    .withRoles({ measures: [["bal", { kind: "snapshot", entityKey: ["acct"] }]] })
    .withRoles({ measures: [["bal", { kind: "none" }]] })
    .agg((r) => ({ total: r.bal.sum() }));
  const reloaded = (catalog(snap) as unknown as { frame(plan: unknown): { ledger(): unknown; sql(): { sql: string } } }).frame(
    loadPlan(JSON.parse(JSON.stringify(plain.toIR())), { mode: "safe" }),
  );
  assert.deepEqual(reloaded.ledger(), plain.ledger());
  assert.equal(reloaded.sql().sql, plain.sql().sql);

  // { kind: "none" } is never allowed as an inferred role in a catalog snapshot.
  assert.match(
    refusal(() => catalog(snapshot({ inferred: { measures: [["bal", { kind: "none" }]] }, annotated: {} }, NONE)))!.message,
    /has inferred role cleared measure, which cannot be inferred/,
  );
});

test("L12 [fixture]: uniqueKeys requires entityKeys, survives dropping eventTime, drops on entityKeys loss/duplication, and is never inferred (#195, decision 0108)", () => {
  // Declaring uniqueKeys without entityKeys fails with E-TYPE.
  assert.equal(refusal(() => trades({}).withRoles({ uniqueKeys: true }))?.code, "E-TYPE");
  assert.match(refusal(() => trades({}).withRoles({ uniqueKeys: true }))!.message, /uniqueKeys requires entityKeys/);

  // Works without eventTime; survives dropping eventTime while uniqueOrder drops.
  const both = trades({ entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true, uniqueKeys: true });
  const noTime = both.drop("ts");
  assert.deepEqual(noTime.roles().roles, { entityKeys: ["sym"], uniqueKeys: true });
  assert.ok(noTime.roles().dropped.some((d: { role: string }) => d.role === "uniqueOrder"));
  assert.ok(!noTime.roles().dropped.some((d: { role: string }) => d.role === "uniqueKeys"));

  // Drops when entityKeys are dropped or replaced via withRoles.
  const noKey = both.drop("sym");
  assert.equal(noKey.roles().roles.uniqueKeys, undefined);
  assert.ok(noKey.roles().dropped.some((d: { role: string }) => d.role === "uniqueKeys"));
  const movedKey = both.withRoles({ entityKeys: ["venue"] });
  assert.equal(movedKey.roles().roles.uniqueKeys, undefined);
  assert.ok(movedKey.roles().dropped.some((d: { role: string }) => d.role === "uniqueKeys"));

  // Retracting uniqueKeys: false removes it cleanly with no drop recorded.
  const retracted = both.withRoles({ uniqueKeys: false });
  assert.equal(retracted.roles().roles.uniqueKeys, undefined);
  assert.deepEqual(retracted.roles().dropped, []);

  // Survives rename, distinct, groupBy covering entityKeys, and non-duplicating join; drops on duplicating join, full join, and union.
  assert.deepEqual(both.rename({ sym: "ticker" }).roles().roles.entityKeys, ["ticker"]);
  assert.equal(both.rename({ sym: "ticker" }).roles().roles.uniqueKeys, true);
  assert.equal(both.distinct().roles().roles.uniqueKeys, true);
  assert.equal(both.groupBy("sym").agg((r: any) => ({ n: r.qty.count() })).roles().roles.uniqueKeys, true);
  assert.equal(both.groupBy("venue").agg((r: any) => ({ n: r.qty.count() })).roles().roles.uniqueKeys, undefined);

  const rightPlain = tablesOf({ trades: NONE, quotes: NONE }).quotes;
  const rightUnique = tablesOf({ trades: NONE, quotes: { inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } } }).quotes;
  assert.equal(both.leftJoin(rightUnique, { on: "sym", suffix: "_q" }).roles().roles.uniqueKeys, true);
  assert.equal(both.leftJoin(rightPlain, { on: "sym", suffix: "_q" }).roles().roles.uniqueKeys, undefined);
  assert.equal(both.join(rightUnique, { on: "sym", how: "full", suffix: "_q" }).roles().roles.uniqueKeys, undefined);
  assert.equal(both.union(both).roles().roles.uniqueKeys, undefined);

  // Never allowed as an inferred role in a catalog snapshot (§8.5).
  assert.match(
    refusal(() => catalog(snapshot({ inferred: { entityKeys: ["sym"], uniqueKeys: true }, annotated: {} }, NONE)))!.message,
    /has inferred role uniqueKeys, which cannot be inferred/,
  );
});

test("L12 [fixture]: §8.1 columnOf unwraps cast() so casting cannot bypass E-ROLE on snapshot, nonAdditive, ratio, or companion columns (#389)", () => {
  const guarded = tableRef("m", "ledger", {
    acct: t.String,
    ts: t.DateTime64(3, "UTC"),
    ccy: t.String,
    uom: t.String,
    bal: t.Decimal(18, 2),
    spread: t.Float64,
    px: t.Float64,
    fee: t.Decimal(18, 2),
    qty: t.Decimal(18, 2),
    amt: t.Decimal(18, 2),
  }).withRoles({
    entityKeys: ["acct"],
    eventTime: "ts",
    measures: [
      ["bal", { kind: "snapshot", entityKey: ["acct"], currencyColumn: "ccy" }],
      ["spread", { kind: "nonAdditive", reason: "credit spread" }],
      ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }],
      ["amt", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom" }],
      ["fee", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom" }],
    ],
  });

  // Direct cast() inside agg() or window() MUST still throw E-ROLE.
  for (const [label, run] of [
    ["snapshot cast Float64 sum", () => guarded.groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.cast(t.Float64).sum() }))],
    ["snapshot cast Nullable(Float64) sum", () => guarded.groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.cast(t.Nullable(t.Float64)).sum() }))],
    ["snapshot cast Decimal sum", () => guarded.groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.cast(t.Decimal(38, 2)).sum() }))],
    ["snapshot cast + nanToNull sum", () => guarded.groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.cast(t.Float64).nanToNull().sum() }))],
    ["snapshot nanToNull + cast sum", () => guarded.groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.cast(t.Float64).nanToNull().cast(t.Float32).sum() }))],
    ["snapshot cast window over", () => guarded.assign((r) => ({ s: r.bal.cast(t.Float64).sum().over({ by: ["acct", "ccy"] }) }))],
    ["snapshot 2-step assign cast then sum", () => guarded.assign((r) => ({ bal: r.bal.cast(t.Float64) })).groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.sum() }))],
    ["snapshot 2-step select cast then sum", () => guarded.select((r) => ({ acct: r.acct, ccy: r.ccy, bal: r.bal.cast(t.Float64) })).groupBy(["acct", "ccy"]).agg((r) => ({ s: r.bal.sum() }))],
    ["nonAdditive cast sum", () => guarded.agg((r) => ({ s: r.spread.cast(t.Float64).sum() }))],
    ["nonAdditive cast mean", () => guarded.agg((r) => ({ m: r.spread.cast(t.Float64).mean() }))],
    ["nonAdditive cast wavg", () => guarded.agg((r) => ({ w: r.spread.cast(t.Float64).wavg(r.qty.cast(t.Float64)) }))],
    ["ratio cast sum", () => guarded.agg((r) => ({ s: r.px.cast(t.Float64).sum() }))],
    ["ratio cast mean", () => guarded.agg((r) => ({ m: r.px.cast(t.Float64).mean() }))],
    ["ratio cast wrong wavg", () => guarded.agg((r) => ({ w: r.px.cast(t.Float64).wavg(r.fee.cast(t.Float64)) }))],
    ["currencyColumn cast sum", () => guarded.groupBy("acct").agg((r) => ({ s: r.amt.cast(t.Float64).sum() }))],
    ["currencyColumn cast String max", () => guarded.groupBy("acct").agg((r) => ({ s: r.amt.cast(t.String).max() }))],
    ["currencyColumn cast add sum", () => guarded.groupBy("acct").agg((r) => ({ s: r.amt.cast(t.Float64).add(r.fee.cast(t.Float64)).sum() }))],
    ["currencyColumn add cast sum", () => guarded.groupBy("acct").agg((r) => ({ s: r.amt.add(r.fee).cast(t.Float64).sum() }))],
    ["currencyColumn 2-step assign cast sum", () => guarded.assign((r) => ({ amt: r.amt.cast(t.Float64) })).groupBy("acct").agg((r) => ({ s: r.amt.sum() }))],
    ["currencyColumn window cast sum", () => guarded.assign((r) => ({ w: r.amt.cast(t.Float64).sum().over({ by: "acct" }) }))],
    ["snapshot date-truncated groupBy does not satisfy eventTime", () => guarded.groupBy((r) => ({ d: r.ts.cast(t.Date), ccy: r.ccy })).agg((r) => ({ s: r.bal.sum() }))],
  ] as const) {
    assert.equal(refusal(run)?.code, "E-ROLE", label);
  }

  // Valid casts still succeed when governance rules are respected:
  assert.doesNotThrow(() => guarded.agg((r) => ({ w: r.px.cast(t.Float64).wavg(r.qty.cast(t.Float64)) })));
  assert.doesNotThrow(() => guarded.groupBy(["ts", "ccy"]).agg((r) => ({ s: r.bal.cast(t.Float64).sum() })));
  const groupedAmt = guarded.groupBy(["ccy", "uom"]).agg((r) => ({ total: r.amt.cast(t.Float64).sum() }));
  assert.deepEqual(groupedAmt.roles().roles.measures, [["total", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom" }]]);
});

test("L12, L8, L11 [fixture]: identifier schemes validate inputs, load via catalog overlays and parseOverlay, propagate through cast/rename/nanToNull/groupBy/join/union, and drop on transforms or conflicts (#496)", () => {
  const mkSnap = (leftRoles: TableRoles, rightRoles: TableRoles) =>
    snapshotOf([
      {
        ...table("erp", "orders", [
          ["account_no", "String"],
          ["order_id", "UInt64"],
          ["legacy_id", "Float64"],
          ["ts", "DateTime64(3, 'UTC')"],
        ]),
        roles: leftRoles,
      },
      {
        ...table("erp", "invoices", [
          ["account_no", "String"],
          ["supplier_ref", "String"],
          ["invoice_id", "UInt64"],
          ["ts", "DateTime64(3, 'UTC')"],
        ]),
        roles: rightRoles,
      },
    ]);

  // 1. Validation across withRoles, catalog(), parseOverlay(), and loadPlan:
  const baseFrame = catalog(mkSnap(NONE, NONE)).db["erp"]!["orders"]! as any;
  for (const [label, bad] of [
    ["empty scheme", { identifiers: [["account_no", { scheme: "" }]] }],
    ["whitespace scheme", { identifiers: [["account_no", { scheme: "   " }]] }],
    ["empty role object", { identifiers: [["account_no", {}]] }],
    ["both scheme and enabled: false", { identifiers: [["account_no", { scheme: "acct", enabled: false }]] }],
    ["enabled: true", { identifiers: [["account_no", { enabled: true }]] }],
    ["duplicate column", { identifiers: [["account_no", { scheme: "a" }], ["account_no", { scheme: "b" }]] }],
  ] as const) {
    assert.equal(refusal(() => baseFrame.withRoles(bad))?.code, "E-TYPE", label);
  }
  assert.equal(refusal(() => baseFrame.withRoles({ identifiers: [["no_such_col", { scheme: "acct" }]] }))?.code, "E-NAME");
  const dupRoles: Roles = { identifiers: [["account_no", { scheme: "a" }], ["account_no", { scheme: "b" }]] };
  assert.equal(refusal(() => catalog(mkSnap({ inferred: {}, annotated: dupRoles }, NONE)))?.code, "E-IR");
  assert.equal(refusal(() => catalog(mkSnap(NONE, NONE), { roles: [{ database: "erp", table: "orders", roles: dupRoles }] }))?.code, "E-TYPE");
  assert.equal(refusal(() => catalog(mkSnap({ inferred: { concordance: true }, annotated: {} }, NONE)))?.code, "E-IR");
  assert.equal(refusal(() => catalog(mkSnap({ inferred: { identifiers: [["account_no", { enabled: false }]] }, annotated: {} }, NONE)))?.code, "E-IR");
  assert.deepEqual(
    (catalog(mkSnap({ inferred: { identifiers: [["account_no", { scheme: "acct" }]] }, annotated: {} }, NONE)).db["erp"]!["orders"]! as any).roles().roles.identifiers,
    [["account_no", { scheme: "acct" }]],
  );

  // 2. parseOverlay (`chdf pull --overlay`) + catalog({ roles }) + retraction `{ enabled: false }`:
  const parsedOverlay = parseOverlay({
    schema_version: "core-chdf-overlay/v1",
    annotations: [
      {
        database: "erp",
        table: "orders",
        roles: { identifiers: [["account_no", { scheme: "account" }], ["order_id", { scheme: "order" }]] },
      },
    ],
  });
  assert.deepEqual(parsedOverlay.annotations?.[0]?.roles.identifiers, [
    ["account_no", { scheme: "account" }],
    ["order_id", { scheme: "order" }],
  ]);
  const catWithOverlay = catalog(mkSnap(NONE, NONE), {
    roles: [
      ...(parsedOverlay.annotations ?? []),
      {
        database: "erp",
        table: "invoices",
        roles: { identifiers: [["account_no", { scheme: "supplier" }], ["invoice_id", { scheme: "invoice" }]] },
      },
    ],
  });
  const orders = catWithOverlay.db["erp"]!["orders"]! as any;
  const invoices = catWithOverlay.db["erp"]!["invoices"]! as any;
  assert.deepEqual(orders.roles().roles.identifiers, [
    ["account_no", { scheme: "account" }],
    ["order_id", { scheme: "order" }],
  ]);
  assert.deepEqual(
    orders.withRoles({ identifiers: [["order_id", { enabled: false }]] }).roles().roles.identifiers,
    [["account_no", { scheme: "account" }]],
  );

  // 3. Project (cast, rename, nanToNull, select, drop), arithmetic/string transforms, and groupBy:
  const viaCast = orders
    .withRoles({ identifiers: [["legacy_id", { scheme: "legacy" }]] })
    .select((r: any) => ({
      acct_str: r.account_no.cast(t.String),
      ord_str: r.order_id.cast(t.String),
      leg_clean: r.legacy_id.nanToNull().cast(t.String),
      ts: r.ts,
    }))
    .rename({ acct_str: "acct_key" });
  assert.deepEqual(viaCast.roles().roles.identifiers, [
    ["acct_key", { scheme: "account" }],
    ["ord_str", { scheme: "order" }],
    ["leg_clean", { scheme: "legacy" }],
  ]);

  const castedInAssign = orders.assign((r: any) => ({ order_id: r.order_id.cast(t.String) }));
  assert.deepEqual(castedInAssign.roles().roles.identifiers, [
    ["account_no", { scheme: "account" }],
    ["order_id", { scheme: "order" }],
  ]);

  const mutated = orders.assign((r: any) => ({
    account_no: r.account_no.str.concat("-x"),
    order_id: r.order_id.add(1),
  }));
  assert.equal(mutated.roles().roles.identifiers, undefined);
  assert.deepEqual(
    mutated.roles().dropped.filter((d: { role: string }) => d.role === "identifiers").map((d: { column?: string }) => d.column),
    ["account_no", "order_id"],
  );

  const grouped = orders.groupBy("account_no").agg(() => ({ n: count() }));
  assert.deepEqual(grouped.roles().roles.identifiers, [["account_no", { scheme: "account" }]]);
  assert.deepEqual(
    grouped.roles().dropped.filter((d: { role: string }) => d.role === "identifiers").map((d: { column?: string }) => d.column),
    ["order_id"],
  );

  // 4. Join, asofJoin, Pass 2 canSemi safety, and union propagation:
  const diffJoined = orders.join(invoices, { on: "account_no", suffix: "_inv" });
  assert.deepEqual(diffJoined.roles().roles.identifiers, [
    ["order_id", { scheme: "order" }],
    ["invoice_id", { scheme: "invoice" }],
  ]);
  assert.ok(
    diffJoined.roles().dropped.some((d: { role: string; column?: string; reason: string }) => d.role === "identifiers" && d.column === "account_no" && /differing identifier schemes/.test(d.reason)),
  );
  // Inner join with identifiers on right must compile cleanly with Pass 2 (canSemi guarded so confirm() matches):
  assert.doesNotThrow(() => diffJoined.select("order_id", "invoice_id").sql());

  const sameJoined = orders.join(
    invoices.withRoles({ identifiers: [["account_no", { scheme: "account" }]] }),
    { on: "account_no", expect: "1:1", suffix: "_inv" },
  );
  assert.deepEqual(sameJoined.roles().roles.identifiers, [
    ["account_no", { scheme: "account" }],
    ["order_id", { scheme: "order" }],
    ["invoice_id", { scheme: "invoice" }],
  ]);

  const fullConflict = orders.join(invoices, { on: "account_no", how: "full", suffix: "_inv" });
  assert.deepEqual(fullConflict.roles().roles.identifiers, [
    ["order_id", { scheme: "order" }],
    ["invoice_id", { scheme: "invoice" }],
  ]);
  assert.ok(fullConflict.roles().dropped.some((d: { role: string; column?: string }) => d.role === "identifiers" && d.column === "account_no"));

  const asofConflict = orders.asofJoin(invoices, { on: "account_no", time: ["ts", "ts"], tieBreak: "unique", suffix: "_inv" });
  assert.deepEqual(asofConflict.roles().roles.identifiers, [
    ["order_id", { scheme: "order" }],
    ["invoice_id", { scheme: "invoice" }],
  ]);

  const leftBranch = orders.select("account_no", "ts");
  const sameRightBranch = invoices.withRoles({ identifiers: [["account_no", { scheme: "account" }]] }).select("account_no", "ts");
  const diffRightBranch = invoices.select("account_no", "ts");
  assert.deepEqual(leftBranch.union(sameRightBranch).roles().roles.identifiers, [["account_no", { scheme: "account" }]]);
  const unionDiff = leftBranch.union(diffRightBranch);
  assert.equal(unionDiff.roles().roles.identifiers, undefined);
  assert.ok(unionDiff.roles().dropped.some((d: { role: string; column?: string }) => d.role === "identifiers" && d.column === "account_no"));

  // IR round-trip via loadPlan preserves identifiers roles & drops:
  const roundTripSnap = mkSnap(
    { inferred: {}, annotated: parsedOverlay.annotations![0]!.roles },
    { inferred: {}, annotated: { identifiers: [["account_no", { scheme: "supplier" }], ["invoice_id", { scheme: "invoice" }]] } },
  );
  const reloaded = rolesOf(read(bytes(diffJoined)), roundTripSnap);
  assert.deepEqual(reloaded.roles.identifiers, diffJoined.roles().roles.identifiers);
});

test("L12 [fixture]: (§8.1) Roles.recordedAt propagates through verbs, folds on unbounded latestBy/FINAL, and composes via join({ recordedAt: 'later' })", () => {
  const { trades: baseL, quotes: baseR } = tablesOf({
    trades: { inferred: {}, annotated: { ...DECLARED, recordedAt: { column: "t3" } } },
    quotes: { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: "t2" }, recordedAt: { column: "t2" } } },
  });
  const l = baseL as any;
  const q = baseR as any;

  assert.deepEqual(l.roles().roles.recordedAt, { column: "t3" });
  assert.deepEqual(l.select("sym", "ts", "t3").roles().roles.recordedAt, { column: "t3" });
  assert.deepEqual(l.rename({ t3: "ingested_at" }).roles().roles.recordedAt, { column: "ingested_at" });
  assert.deepEqual(l.groupBy(["sym", "t3"]).agg((r: any) => ({ qty: r.qty.sum() })).roles().roles.recordedAt, { column: "t3" });
  assert.deepEqual(l.groupBy("sym").agg((r: any) => ({ rec: r.t3.max() })).roles().roles.recordedAt, { column: "rec" });
  assert.deepEqual(l.resample("1h", { on: "ts" }).agg((r: any) => ({ rec: r.t3.max() })).roles().roles.recordedAt, { column: "rec" });

  // Dropping or overwriting the recordedAt column drops the role with a reason at the dropping verb.
  const droppedCol = l.drop("t3").roles();
  assert.equal(droppedCol.roles.recordedAt, undefined);
  assert.ok(droppedCol.dropped.some((d: { role: string; column?: string; reason: string }) => d.role === "recordedAt" && d.column === "t3" && d.reason.length > 0));
  const overwritten = l.assign((r: any) => ({ t3: r.ts })).roles();
  assert.equal(overwritten.roles.recordedAt, undefined);
  assert.ok(overwritten.dropped.some((d: { role: string; column?: string }) => d.role === "recordedAt" && d.column === "t3"));

  // latestBy() and FINAL collapse recordedAt unless preceded by an upper-bound filter on recordedAt.
  assert.deepEqual(l.latestBy({ key: "sym", orderBy: ["ts", "seq"] }).roles().roles.recordedAt, { column: "t3", collapsed: true });
  assert.deepEqual(l.filter((r: any) => r.t3.le("2026-01-01T00:00:00Z")).latestBy({ key: "sym", orderBy: ["ts", "seq"] }).roles().roles.recordedAt, { column: "t3" });
  assert.deepEqual(l.final().roles().roles.recordedAt, { column: "t3", collapsed: true });
  // Bound before FINAL isn't allowed on direct scan; union merges collapsed state if either side is collapsed.
  assert.deepEqual(l.union(l.latestBy({ key: "sym", orderBy: ["ts", "seq"] })).roles().roles.recordedAt, { column: "t3", collapsed: true });

  // join without recordedAt: "later" drops recordedAt when both sides carry it; with recordedAt: "later" it stays on left column.
  const noOpt = l.join(q, { on: "sym", expect: "m:1", suffix: "_q" }).roles();
  assert.equal(noOpt.roles.recordedAt, undefined);
  assert.ok(noOpt.dropped.some((d: { role: string }) => d.role === "recordedAt"));

  for (const how of ["inner", "left"] as const) {
    const withBoth = l.join(q, { on: "sym", how, knownAt: "later", recordedAt: "later", suffix: "_q" }).roles();
    assert.deepEqual(withBoth.roles.knownAt, { column: "t2" });
    assert.deepEqual(withBoth.roles.recordedAt, { column: "t3" });
  }

  // Same left column sharing knownAt and recordedAt keeps both roles under { knownAt: "later", recordedAt: "later" }.
  const sameLeft = tablesOf({
    trades: { inferred: {}, annotated: { ...DECLARED, knownAt: { column: "t2" }, recordedAt: { column: "t2" } } },
    quotes: { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: "t2" }, recordedAt: { column: "t2" } } },
  }).trades as any;
  const sameJoined = sameLeft.leftJoin(q, { on: "sym", knownAt: "later", recordedAt: "later", suffix: "_q" }).roles();
  assert.deepEqual(sameJoined.roles.knownAt, { column: "t2" });
  assert.deepEqual(sameJoined.roles.recordedAt, { column: "t2" });

  // Anti join keeps left's recordedAt; semi/full refuse { recordedAt: "later" }; missing side refuses E-ROLE; mismatched types refuse E-TYPE.
  assert.deepEqual(l.join(q, { on: "sym", how: "anti", suffix: "_q" }).roles().roles.recordedAt, { column: "t3" });
  assert.equal(refusal(() => l.join(q, { on: "sym", how: "semi", recordedAt: "later" }))?.code, "E-ROLE");
  assert.equal(refusal(() => l.join(q, { on: "sym", how: "full", recordedAt: "later" }))?.code, "E-ROLE");
  const noRecQ = tablesOf({ trades: { inferred: {}, annotated: DECLARED }, quotes: NONE }).quotes as any;
  assert.equal(refusal(() => l.join(noRecQ, { on: "sym", recordedAt: "later" }))?.code, "E-ROLE");

  const nullableLeft = l.assign((r: any) => ({ nr: r.t3.cast(t.Nullable(t.DateTime64(3, "UTC"))) })).withRoles({ recordedAt: { column: "nr" } });
  const promotedNullable = nullableLeft.join(q, { on: "sym", recordedAt: "later" });
  assert.deepEqual(promotedNullable.roles().roles.recordedAt, { column: "nr" });
  assert.equal(promotedNullable.cols.find((c: any) => c.name === "nr")!.rt.nullable, true);
  // Incompatible temporal kinds or differing timezones stay refused with E-TYPE.
  const nyLeft = l.assign((r: any) => ({ ny: r.t3.cast(t.DateTime64(3, "America/New_York")) })).withRoles({ recordedAt: { column: "ny" } });
  assert.equal(refusal(() => nyLeft.join(q, { on: "sym", recordedAt: "later" }))?.code, "E-TYPE");
  const dateLeft = l.assign((r: any) => ({ d: r.ts.cast(t.Date) })).withRoles({ recordedAt: { column: "d" } });
  assert.equal(refusal(() => dateLeft.join(q, { on: "sym", recordedAt: "later" }))?.code, "E-TYPE");

  // Reloaded plan via catalog.frame() matches builder roles.
  const built = l.join(q, { on: "sym", how: "left", recordedAt: "later", suffix: "_q" });
  const snap = snapshot({ inferred: {}, annotated: { ...DECLARED, recordedAt: { column: "t3" } } }, { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: "t2" }, recordedAt: { column: "t2" } } });
  assert.deepEqual((catalog(snap) as any).frame(read(bytes(built))).roles(), built.roles());
});

test("§8.1, L12 [fixture]: Roles.concordance survives row-preserving transforms and semi/anti joins, clears on duplicating joins and aggregations, and survives matching union (#513)", () => {
  const mkConcSnap = () =>
    snapshotOf([
      { ...table("fin", "bridge", [["fund_id", "String"], ["entity_id", "String"], ["raw_code", "String"]]), roles: { inferred: {}, annotated: { concordance: true, identifiers: [["fund_id", { scheme: "fund" }]] } } },
      { ...table("fin", "funds", [["fund_id", "String"], ["nav", "Float64"]]), roles: { inferred: {}, annotated: { identifiers: [["fund_id", { scheme: "fund" }]] } } },
    ]);
  const cat = catalog(mkConcSnap());
  const bridge = cat.db["fin"]!["bridge"]! as unknown as Fr;
  const funds = cat.db["fin"]!["funds"]! as unknown as Fr;

  assert.equal(bridge.roles().roles.concordance, true);
  assert.equal(bridge.filter((r: any) => r.fund_id.ne("")).select("fund_id", "raw_code").rename({ raw_code: "code" }).assign((r: any) => ({ k: r.code })).roles().roles.concordance, true);
  assert.equal(bridge.semiJoin(funds, { on: "fund_id" }).roles().roles.concordance, true);
  assert.equal(bridge.antiJoin(funds, { on: "fund_id" }).roles().roles.concordance, true);

  // Inner/left join with a non-concordance table clears concordance; union keeps only when all branches carry it; agg drops it:
  const inner = bridge.join(funds, { on: "fund_id", expect: "m:1" });
  assert.equal(inner.roles().roles.concordance, undefined);
  assert.ok(inner.roles().dropped.some((d: { role: string }) => d.role === "concordance"));

  const agg = bridge.groupBy("fund_id").agg(() => ({ rows: count() }));
  assert.equal(agg.roles().roles.concordance, undefined);
  assert.ok(agg.roles().dropped.some((d: { role: string }) => d.role === "concordance"));

  const fConc = funds.withRoles({ concordance: true });
  assert.equal(funds.select("fund_id").union(fConc.select("fund_id")).roles().roles.concordance, undefined);
  assert.equal(fConc.select("fund_id").union(bridge.select("fund_id")).roles().roles.concordance, true);

  // Round-trip overlay & IR loadPlan preserve concordance: true:
  const overlay = parseOverlay(JSON.stringify({ annotations: [{ database: "fin", table: "funds", roles: { concordance: true } }] }));
  assert.equal(overlay.annotations![0]!.roles.concordance, true);
  const loaded = rolesOf(read(bytes(fConc)), mkConcSnap());
  assert.equal(loaded.roles.concordance, true);
});

test("§8.1, L12 [fixture]: argMax/argMin admit additive, ratio, snapshot, and nonAdditive measures without E-ROLE and preserve snapshot roles on entityKey groups (#511)", () => {
  const frame = trades({
    entityKeys: ["sym", "acct"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    measures: [
      ["qty", { kind: "additive", unit: "shares" }],
      ["fee", { kind: "additive", unit: "usd" }],
      ["bal", { kind: "snapshot", entityKey: ["acct"] }],
      ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }],
      ["tags", { kind: "nonAdditive" }],
    ],
  });

  // All 4 measure kinds admit argMax/argMin without E-ROLE; snapshot preserves role when grouped by entityKey.
  const keptSnap = (frame as any).groupBy("acct").agg((r: any) => ({
    q: r.qty.argMax(r.ts),
    b: r.bal.argMax([r.ts, r.seq]).where(r.bal.gt(0)),
    p: r.px.argMin(r.ts),
    rt: r.tags.argMax(r.ts),
  }));
  assert.deepEqual(keptSnap.roles().roles.measures, [["b", { kind: "snapshot", entityKey: ["acct"] }]]);

  // Without entityKey in group keys, snapshot measure is dropped cleanly with reason rather than throwing E-ROLE.
  const droppedSnap = (frame as any).groupBy("sym").agg((r: any) => ({ b: r.bal.argMax(r.ts) }));
  assert.equal(droppedSnap.roles().roles.measures, undefined);
  assert.ok(droppedSnap.roles().dropped.some((d: { role: string; column?: string }) => d.role === "measures" && d.column === "bal"));
});

test("§8.1, L12, S15, S20 [fixture]: filter-before-withRoles propagation, multi-hop bitemporal asofJoin preservation, and compatible precision/nullability later promotion (#525)", () => {
  // Filter-before-withRoles across rename/select/assign preserves un-collapsed clocks on latestBy and clears downstream join poison;
  // filtering AFTER latestBy stays collapsed.
  const plain = tableRef("m", "p525", {
    sym: t.String,
    seq: t.UInt64,
    ts: t.DateTime("UTC"),
    rec: t.DateTime64(3, "UTC"),
  });
  const okChain = plain
    .filter((r) => [r.ts.le("2026-01-01T00:00:00Z"), r.rec.cast(t.Nullable(t.DateTime64(6, "UTC"))).le("2026-01-01T00:00:00Z")])
    .select("sym", "seq", "ts", "rec")
    .assign((r) => ({ alias_rec: r.rec.cast(t.DateTime64(6, "UTC")) }))
    .withRoles({ eventTime: "ts", knownAt: { column: "ts" }, recordedAt: { column: "alias_rec" } })
    .latestBy({ key: "sym", orderBy: "seq" });
  assert.deepEqual(okChain.roles().roles.knownAt, { column: "ts" });
  assert.deepEqual(okChain.roles().roles.recordedAt, { column: "alias_rec" });

  const collapsedLate = plain
    .latestBy({ key: "sym", orderBy: "seq" })
    .filter((r) => r.ts.le("2026-01-01T00:00:00Z"))
    .withRoles({ knownAt: { column: "ts" }, recordedAt: { column: "rec" } });
  assert.equal(collapsedLate.roles().roles.knownAt?.collapsed, true);
  assert.equal(collapsedLate.roles().roles.recordedAt?.collapsed, true);

  // Backward asofJoin preserves both knownAt and recordedAt across multi-hop chains when enforcing right <= left;
  // forward direction, event-time time pairs, right assumedLag, and cutoff-only recordedAt drop as before.
  const lSide = tableRef("m", "l525", { sym: t.String, ts: t.DateTime("UTC"), ka: t.DateTime("UTC"), rec: t.DateTime64(3, "UTC") })
    .withRoles({ eventTime: "ts", knownAt: { column: "ka" }, recordedAt: { column: "rec" } });
  const rSide = tableRef("m", "r525", { sym: t.String, ts: t.DateTime("UTC"), r_ka: t.DateTime64(3, "UTC"), r_rec: t.DateTime64(6, "UTC") })
    .withRoles({ eventTime: "ts", knownAt: { column: "r_ka" }, recordedAt: { column: "r_rec" } });

  const keptBoth = lSide.asofJoin(rSide, { on: "sym", time: ["ka", "r_ka"], recordedAt: ["rec", "r_rec"], tieBreak: "unique" });
  assert.deepEqual(keptBoth.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(keptBoth.roles().roles.recordedAt, { column: "rec" });
  assert.equal(keptBoth.roles().dropped.some((d: { role: string; column?: string }) => (d.role === "knownAt" && d.column === "ka") || (d.role === "recordedAt" && d.column === "rec")), false);

  const keptByTimeRec = lSide
    .withRoles({ recordedAt: { column: "ka" } })
    .asofJoin(rSide.withRoles({ recordedAt: { column: "r_ka" } }), { on: "sym", time: ["ka", "r_ka"], tieBreak: "unique" });
  assert.deepEqual(keptByTimeRec.roles().roles.recordedAt, { column: "ka" });

  const fwdDropped = lSide.asofJoin(rSide, { on: "sym", time: ["ka", "r_ka"], direction: "forward", tieBreak: "unique" });
  assert.equal(fwdDropped.roles().roles.knownAt, undefined);
  assert.equal(fwdDropped.roles().roles.recordedAt, undefined);

  const cutoffDropped = lSide.asofJoin(rSide, {
    on: "sym",
    time: ["ka", "r_ka"],
    recordedAt: { right: "r_rec", cutoff: "2026-01-01T00:00:00Z" },
    tieBreak: "unique",
  });
  assert.deepEqual(cutoffDropped.roles().roles.knownAt, { column: "ka" });
  assert.equal(cutoffDropped.roles().roles.recordedAt, undefined);

  const lagDropped = lSide.asofJoin(rSide.withRoles({ assumedLag: { kind: "fixed", ns: "300000000000" } }), { on: "sym", time: ["ka", "r_ka"], tieBreak: "unique" });
  assert.equal(lagDropped.roles().roles.knownAt, undefined);

  // Mixed compatible temporal precisions/nullability in join({ knownAt: "later", recordedAt: "later" }):
  const mixedDt = lSide.join(rSide, { on: "sym", knownAt: "later", recordedAt: "later", suffix: "_r" });
  assert.deepEqual(mixedDt.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(mixedDt.roles().roles.recordedAt, { column: "rec" });
  assert.equal(mixedDt.info().fields.find((f) => f.name === "ka")!.typeText, "DateTime64(3, 'UTC')");
  assert.equal(mixedDt.info().fields.find((f) => f.name === "rec")!.typeText, "DateTime64(6, 'UTC')");

  const lDate = tableRef("m", "ld525", { sym: t.String, d: t.Date }).withRoles({ knownAt: { column: "d" } });
  const rDate32 = tableRef("m", "rd525", { sym: t.String, d: t.Nullable(t.Date32) }).withRoles({ knownAt: { column: "d" } });
  const mixedDate = lDate.join(rDate32, { on: "sym", knownAt: "later", suffix: "_r" });
  assert.equal(mixedDate.info().fields.find((f) => f.name === "d")!.typeText, "Nullable(Date32)");
  assert.equal(mixedDate.info().fields.find((f) => f.name === "d")!.nullable, true);
});

test("§8.1, L12 [fixture]: unbrand() explicitly drops identifier schemes in select()/assign() while cast(t.String) preserves them (#530)", () => {
  const tbl = tableRef("erp", "ids", { id: t.String, raw: t.String }).withRoles({
    identifiers: [["id", { scheme: "account" }]],
  }) as unknown as Fr;

  const castAssignKept = tbl.assign((r: any) => ({ id: r.id.cast(t.String) }));
  assert.deepEqual(castAssignKept.roles().roles.identifiers, [["id", { scheme: "account" }]]);
  const castSelectKept = tbl.select((r: any) => ({ id_cast: r.id.cast(t.String) }));
  assert.deepEqual(castSelectKept.roles().roles.identifiers, [["id_cast", { scheme: "account" }]]);

  const unbranded = tbl.assign((r: any) => ({ id: r.id.unbrand(), unbranded_copy: r.id.unbrand() }));
  assert.equal(unbranded.roles().roles.identifiers, undefined);
  assert.ok(unbranded.roles().dropped.some((d: { role: string; column?: string }) => d.role === "identifiers" && d.column === "id"));

  const selectedUnbrand = tbl.select((r: any) => ({ id: r.id.unbrand(), raw: r.raw }));
  assert.equal(selectedUnbrand.roles().roles.identifiers, undefined);
});

test("L11, L12 [fixture]: (decision 0191, #577) ergonomic Roles inputs normalize to canonical IR identically across withRoles, catalog({ roles }), annotate(), and parseOverlay()", () => {
  const base = tableRef("m", "trades", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    ingested_at: t.DateTime64(3, "UTC"),
    recorded_at: t.DateTime64(3, "UTC"),
    qty: t.UInt32,
    px: t.Float64,
    venue: t.String,
    cusip: t.String,
  });

  const verbose = base.withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    knownAt: { column: "ingested_at" },
    recordedAt: { column: "recorded_at", offset: { kind: "fixed", ns: "60000000000" } },
    assumedLag: { kind: "fixed", ns: "900000000000" },
    lateness: { kind: "fixed", ns: "30000000000" },
    validInterval: { column: "ts", step: { kind: "fixed", ns: "300000000000" }, label: "left" },
    measures: [
      ["qty", { kind: "additive", unit: "shares" }],
      ["px", { kind: "nonAdditive", reason: "unit price" }],
    ],
    dimensions: [
      ["venue", { values: ["NYSE", "NASDAQ"] }],
    ],
    identifiers: [
      ["cusip", { scheme: "cusip" }],
      ["sym", { scheme: "ticker" }],
    ],
  });

  const ergonomic = base.withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    knownAt: "ingested_at",
    recordedAt: { column: "recorded_at", offset: "1m" },
    assumedLag: "15m",
    lateness: [30, "second"],
    validInterval: { column: "ts", step: "5m", label: "left" },
    measures: {
      qty: { kind: "additive", unit: "shares" },
      px: { kind: "nonAdditive", reason: "unit price" },
    },
    dimensions: {
      venue: { values: ["NYSE", "NASDAQ"] },
    },
    identifiers: {
      cusip: "cusip",
      sym: { scheme: "ticker" },
    },
  });

  // Byte-for-byte identical canonical IR, planHash, toSource(), SQL, and propagated roles().
  assert.equal(canonicalize(ergonomic.toIR()), canonicalize(verbose.toIR()));
  assert.equal(planHash(ergonomic.toIR()), planHash(verbose.toIR()));
  assert.equal(toSource(ergonomic.toIR()), toSource(verbose.toIR()));
  assert.deepEqual(ergonomic.sql(), verbose.sql());
  assert.deepEqual(ergonomic.roles(), verbose.roles());
  // Bare scheme string also works in tuple-array form.
  const tupleBareScheme = base.withRoles({ identifiers: [["cusip", "cusip"], ["sym", { scheme: "ticker" }]] });
  const tupleVerboseScheme = base.withRoles({ identifiers: [["cusip", { scheme: "cusip" }], ["sym", { scheme: "ticker" }]] });
  assert.equal(canonicalize(tupleBareScheme.toIR()), canonicalize(tupleVerboseScheme.toIR()));

  // Bare string for recordedAt and calendar step for validInterval also normalize cleanly.
  const calErg = base.withRoles({
    eventTime: "ts",
    recordedAt: "recorded_at",
    validInterval: { column: "ts", step: "1mo", label: "right" },
  });
  const calVerb = base.withRoles({
    eventTime: "ts",
    recordedAt: { column: "recorded_at" },
    validInterval: { column: "ts", step: { kind: "calendar", months: 1 }, label: "right" },
  });
  assert.equal(canonicalize(calErg.toIR()), canonicalize(calVerb.toIR()));

  // catalog({ roles }), Catalog.annotate(), and parseOverlay() accept the same ergonomic forms.
  const snap = snapshot(NONE, NONE);
  const ergonomicOverlays: readonly RoleOverlayInput[] = [
    {
      database: "m",
      table: "trades",
      roles: {
        eventTime: "ts",
        knownAt: "t2",
        recordedAt: { column: "t2", offset: "1m" },
        assumedLag: "15m",
        lateness: [1, "hour"],
        measures: { qty: { kind: "additive" } },
        dimensions: { sym: { values: ["AAPL", "MSFT"] } },
        identifiers: { sym: "ticker" },
      },
    },
  ];
  const canonicalOverlays: readonly { database: string; table: string; roles: Roles }[] = [
    {
      database: "m",
      table: "trades",
      roles: {
        eventTime: "ts",
        knownAt: { column: "t2" },
        recordedAt: { column: "t2", offset: { kind: "fixed", ns: "60000000000" } },
        assumedLag: { kind: "fixed", ns: "900000000000" },
        lateness: { kind: "fixed", ns: "3600000000000" },
        measures: [["qty", { kind: "additive" }]],
        dimensions: [["sym", { values: ["AAPL", "MSFT"] }]],
        identifiers: [["sym", { scheme: "ticker" }]],
      },
    },
  ];
  const catErg = catalog(snap, { roles: ergonomicOverlays }) as any;
  const catCan = catalog(snap, { roles: canonicalOverlays }) as any;
  assert.deepEqual(catErg.db.m.trades.roles(), catCan.db.m.trades.roles());
  const annErg = (catalog(snap) as any).annotate(ergonomicOverlays);
  assert.deepEqual(annErg.db.m.trades.roles(), catCan.db.m.trades.roles());
  assert.deepEqual(parseOverlay(JSON.stringify({ annotations: ergonomicOverlays })), { annotations: canonicalOverlays });

  // loadPlan() stays strictly canonical IR (never silently accepts ergonomic shorthands over the wire).
  const rawPlan = JSON.parse(canonicalize(verbose.toIR())) as { root: { roles: Record<string, unknown> } };
  for (const [label, patch] of [
    ["string assumedLag", { assumedLag: "15m" }],
    ["bare string knownAt", { knownAt: "ingested_at" }],
    ["record-map measures", { measures: { qty: { kind: "additive" } } }],
    ["record-map dimensions", { dimensions: { venue: { values: ["NYSE"] } } }],
    ["record-map identifiers", { identifiers: { cusip: "cusip" } }],
    ["bare scheme string in tuple identifiers", { identifiers: [["cusip", "cusip"]] }],
  ] as const) {
    const mutated = structuredClone(rawPlan);
    Object.assign(mutated.root.roles, patch);
    assert.equal(refusal(() => loadPlan(JSON.stringify(mutated), { mode: "safe" }))?.code, "E-IR", `loadPlan must reject ${label}`);
  }

  // Invalid ergonomic inputs and hostile getters / prototype keys fail cleanly without executing getters.
  assert.equal(refusal(() => base.withRoles({ eventTime: "ts", assumedLag: "1mo" as never }))?.code, "E-TYPE");
  assert.equal(refusal(() => base.withRoles({ eventTime: "ts", lateness: "1y" as never }))?.code, "E-TYPE");
  assert.equal(refusal(() => base.withRoles({ eventTime: "ts", assumedLag: "not-a-dur" as never }))?.code, "E-TYPE");
  assert.equal(refusal(() => base.withRoles({ identifiers: { cusip: "" } }))?.code, "E-TYPE");
  assert.equal(refusal(() => base.withRoles({ knownAt: "missing_col" as never }))?.code, "E-NAME");
  assert.equal(refusal(() => base.withRoles({ measures: { missing_col: { kind: "additive" } } as never }))?.code, "E-NAME");

  let getterRan = 0;
  const hostileMeasures = {};
  Object.defineProperty(hostileMeasures, "qty", { enumerable: true, get() { getterRan++; return { kind: "additive" }; } });
  const hostileClock = {};
  Object.defineProperty(hostileClock, "column", { enumerable: true, get() { getterRan++; return "ts"; } });
  for (const badRoles of [
    { measures: hostileMeasures },
    { knownAt: hostileClock },
    JSON.parse('{"__proto__":{"eventTime":"ts"}}'),
    { measures: new Map([["qty", { kind: "additive" }]]) },
  ]) {
    assert.equal(refusal(() => base.withRoles(badRoles as never))?.code, "E-TYPE");
  }
  assert.equal(getterRan, 0, "hostile getters must never execute during role normalization");

  // L2: own "__proto__" keys in JSON record maps never pollute Object.prototype: refused as missing column on `base`,
  // and normalized identically to tuple form on a table that actually has a column named "__proto__".
  assert.equal(refusal(() => base.withRoles({ measures: JSON.parse('{"__proto__":{"kind":"additive"}}') } as never))?.code, "E-NAME");
  assert.equal(refusal(() => base.withRoles({ dimensions: JSON.parse('{"__proto__":{}}') } as never))?.code, "E-NAME");
  assert.equal(refusal(() => base.withRoles({ identifiers: JSON.parse('{"__proto__":"cusip"}') } as never))?.code, "E-NAME");
  const weirdCol = tableRef("m", "weird_proto", { ["__proto__"]: t.UInt32 });
  assert.equal(
    canonicalize(weirdCol.withRoles({ measures: JSON.parse('{"__proto__":{"kind":"additive"}}') } as never).toIR()),
    canonicalize(weirdCol.withRoles({ measures: [["__proto__", { kind: "additive" }]] }).toIR()),
  );
});

test("L12 [fixture]: (decision 0189, #571) crossJoin role propagation and role-defaulted mapped asofJoin", () => {
  const left = tableRef("m", "l571", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    qty: t.Float64,
    px: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    uniqueOrder: true,
    appendOnly: true,
    measures: [["qty", { kind: "additive" }], ["px", { kind: "nonAdditive" }]],
    identifiers: [["sym", { scheme: "ticker" }]],
  });
  const right = tableRef("m", "r571", {
    scen: t.String,
    shock: t.Float64,
    r_add: t.Float64,
  }).withRoles({
    entityKeys: ["scen"],
    uniqueKeys: true,
    appendOnly: true,
    measures: [["r_add", { kind: "additive" }], ["shock", { kind: "nonAdditive" }]],
    identifiers: [["scen", { scheme: "scenario_id" }]],
  });

  // crossJoin duplicates both sides -> drops uniqueOrder/uniqueKeys and additive measures from both sides,
  // keeps appendOnly when both sides are appendOnly, preserves nonAdditive measures and identifier schemes.
  const crossed = left.crossJoin(right);
  const cRoles = crossed.roles().roles;
  assert.equal(cRoles.appendOnly, true);
  assert.equal(cRoles.uniqueOrder, undefined);
  assert.equal(cRoles.uniqueKeys, undefined);
  assert.equal(cRoles.eventTime, "ts");
  assert.deepEqual(cRoles.measures, [["px", { kind: "nonAdditive" }], ["shock", { kind: "nonAdditive" }]]);
  assert.deepEqual(cRoles.identifiers, [["sym", { scheme: "ticker" }], ["scen", { scheme: "scenario_id" }]]);

  // crossJoin with non-appendOnly right drops appendOnly.
  const notAppend = left.crossJoin(tableRef("m", "r571b", { scen: t.String }));
  assert.equal(notAppend.roles().roles.appendOnly, undefined);

  // crossJoin against a proved atMostOneRow right side (keyless agg) does NOT duplicate left rows -> keeps uniqueOrder & left additive measures!
  const scalarRight = right.agg((r) => ({ total_shock: r.shock.max() }));
  const crossedScalar = left.crossJoin(scalarRight);
  assert.equal(crossedScalar.roles().roles.uniqueOrder, true);
  assert.ok(crossedScalar.roles().roles.measures?.some(([c, m]) => c === "qty" && m.kind === "additive"));

  // mapped-key asofJoin with role-defaulted tieBreak preserves left knownAt when time compares both knownAt columns
  const lKa = tableRef("m", "lka571", { sym: t.String, ts: t.DateTime("UTC") }).withRoles({ eventTime: "ts", knownAt: { column: "ts" } });
  const rKa = tableRef("m", "rka571", { ticker: t.String, eff: t.DateTime("UTC"), seq: t.UInt64, val: t.Float64 }).withRoles({
    eventTime: "eff",
    knownAt: { column: "eff" },
    tieBreakSeq: "seq",
  });
  const mappedAsof = lKa.asofJoin(rKa, { on: { sym: "ticker" }, time: ["ts", "eff"], select: ["val"] });
  assert.deepEqual(mappedAsof.roles().roles.knownAt, { column: "ts" });
  assert.deepEqual(mappedAsof.info().fields.map((f) => f.name), ["sym", "ts", "val"]);
});

test("L12 [fixture]: (decision 0193, #580) sample preserves all roles; unpivot drops unpivoted roles, uniqueness, and additive measures; withRollup/withCube validate input measures and drop group-key clocks & output measures", () => {
  const base = tableRef("m", "w580_roles", {
    sym: t.String,
    ccy: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    qty: t.Float64,
    bid: t.Float64,
    ask: t.Float64,
    bal: t.Float64,
    amt: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    uniqueOrder: true,
    knownAt: { column: "ts" },
    appendOnly: true,
    measures: [
      ["qty", { kind: "additive" }],
      ["bid", { kind: "nonAdditive" }],
      ["bal", { kind: "snapshot", entityKey: ["sym"] }],
      ["amt", { kind: "additive", currencyColumn: "ccy" }],
    ],
    identifiers: [["sym", { scheme: "ticker" }]],
  });

  // 1. sample() keeps every role unchanged
  assert.deepEqual(base.sample(0.25).roles(), base.roles());

  // 2. unpivot() drops roles on unpivoted columns, drops uniqueness & additive measures, preserves non-additive & other clocks
  const melted = base.unpivot({ columns: ["bid", "ask"], nameAs: "side", valueAs: "px" });
  const mRoles = melted.roles().roles;
  assert.equal(mRoles.eventTime, "ts");
  assert.deepEqual(mRoles.entityKeys, ["sym"]);
  assert.equal(mRoles.tieBreakSeq, undefined);
  assert.equal(mRoles.uniqueOrder, undefined);
  assert.equal(mRoles.measures?.find(([c]) => c === "qty"), undefined);
  assert.equal(mRoles.measures?.find(([c]) => c === "bid"), undefined);
  assert.deepEqual(mRoles.measures?.find(([c]) => c === "bal")?.[1], { kind: "snapshot", entityKey: ["sym"] });
  assert.deepEqual(mRoles.identifiers, [["sym", { scheme: "ticker" }]]);

  // 3. withRollup() / withCube() reject unpinned snapshot sum and unpinned companion-currency sum even when eventTime/ccy is a group key
  assert.equal(refusal(() => base.groupBy("sym", "ts").withRollup().agg((r) => ({ s: r.bal.sum() })))?.code, "E-ROLE");
  assert.equal(refusal(() => base.groupBy("sym", "ccy").withCube().agg((r) => ({ s: r.amt.sum() })))?.code, "E-ROLE");
  // Upstream single-value pinning satisfies the check cleanly, while output measures & group-key clocks are dropped and max(knownAt) survives
  const pinnedRollup = base
    .filter((r) => [r.ccy.eq("USD"), r.ts.eq("2026-01-01T00:00:00Z")])
    .groupBy("sym", "ccy")
    .withRollup()
    .agg((r) => ({ total_amt: r.amt.sum(), total_bal: r.bal.sum(), latest_ts: r.ts.max() }));
  const pr = pinnedRollup.roles().roles;
  assert.equal(pr.entityKeys, undefined);
  assert.equal(pr.measures, undefined);
  assert.equal(pr.eventTime, "latest_ts");
  assert.deepEqual(pr.knownAt, { column: "latest_ts" });
});

test("L12 [fixture]: (decision 0201, #597) A-ROLE-DERIVED advises on single-measure derived expressions without breaking existing chains", () => {
  const balances = tableRef("demo", "balances", {
    acct: t.String,
    ccy: t.String,
    day: t.Date,
    bal: t.Float64,
    price: t.Float64,
    size: t.Float64,
  }).withRoles({
    measures: [
      ["bal", { kind: "snapshot", entityKey: ["acct"], currencyColumn: "ccy" }],
      ["price", { kind: "nonAdditive", reason: "unit price" }],
    ],
    eventTime: "day",
  });

  // Bare column still throws E-ROLE.
  assert.equal(refusal(() => balances.agg((r) => ({ x: r.bal.sum() })))?.code, "E-ROLE");
  assert.equal(refusal(() => balances.agg((r) => ({ x: r.price.sum() })))?.code, "E-ROLE");

  // bal.div(1000).sum() compiles (ruling preserved) and emits A-ROLE-DERIVED naming bal, snapshot, and/or currencyColumn.
  const balDiv = balances.agg((r) => ({ x: r.bal.div(1000).sum() }));
  const balDivAdv = balDiv.advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.ok(balDivAdv.length >= 1, "expected A-ROLE-DERIVED on bal.div(1000).sum()");
  assert.match(balDivAdv[0]!.message, /"bal"/);
  assert.match(balDivAdv[0]!.message, /snapshot/);

  // Grouping by day removes snapshot-instant violation, leaving currencyColumn violation.
  const balByDayAdv = balances.groupBy("day").agg((r) => ({ x: r.bal.div(1000).sum() })).advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.equal(balByDayAdv.length, 1);
  assert.match(balByDayAdv[0]!.message, /"ccy"/);

  // Grouping by both day and ccy satisfies all role guards -> silent.
  assert.equal(
    balances.groupBy("day", "ccy").agg((r) => ({ x: r.bal.div(1000).sum() })).advise().filter((a) => a.code === "A-ROLE-DERIVED").length,
    0,
  );

  // max(bal * 1000) without grouping/pinning ccy emits A-ROLE-DERIVED for companion column.
  const maxAdv = balances.agg((r) => ({ x: r.bal.mul(1000).max() })).advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.equal(maxAdv.length, 1);
  assert.match(maxAdv[0]!.message, /"ccy"/);

  // Windowed sum(bal / 1000) emits A-ROLE-DERIVED.
  const winAdv = balances.assign((r) => ({ x: r.bal.div(1000).sum().over({ by: "acct" }) })).advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.ok(winAdv.length >= 1, "expected A-ROLE-DERIVED on windowed bal.div(1000).sum()");
  assert.match(winAdv[0]!.message, /"bal"/);

  // All nonAdditive derived forms from #597 compile and emit A-ROLE-DERIVED.
  for (const [label, frame] of [
    ["mul", balances.agg((r) => ({ x: r.price.mul(100).sum() }))],
    ["neg", balances.agg((r) => ({ x: r.price.neg().sum() }))],
    ["abs", balances.agg((r) => ({ x: r.price.abs().sum() }))],
    ["round", balances.agg((r) => ({ x: r.price.round().sum() }))],
    ["fillNull", balances.agg((r) => ({ x: r.price.fillNull(0).sum() }))],
    ["formula", balances.agg({ x: expr`sum(price * 100)` })],
  ] as const) {
    const found = frame.advise().filter((a) => a.code === "A-ROLE-DERIVED");
    assert.equal(found.length, 1, `expected A-ROLE-DERIVED for ${label}`);
    assert.match(found[0]!.message, /"price"/);
    assert.match(found[0]!.message, /non-additive/);
  }

  // Multi-column expression (price * size) and post-assign() derived column stay silent.
  assert.equal(
    balances.agg((r) => ({ notional: r.price.mul(r.size).sum() })).advise().filter((a) => a.code === "A-ROLE-DERIVED").length,
    0,
  );
  assert.equal(
    balances.assign((r) => ({ cents: r.price.mul(100) })).agg((r) => ({ x: r.cents.sum() })).advise().filter((a) => a.code === "A-ROLE-DERIVED").length,
    0,
  );
});

test("L12, S1 [fixture]: withRoles() uniqueKeys/missing-column diagnostics and missing-eventTime E-ROLE consistency (#623)", () => {
  const tbl = tableRef("m", "events", {
    ts: t.DateTime64(3, "UTC"),
    sym: t.String,
    seq: t.UInt64,
    qty: t.Float64,
    ok: t.Bool,
  });

  // Item 1a: uniqueKeys: true without entityKeys suggests entityKeys, NOT eventTime!
  assert.throws(
    () => tbl.withRoles({ uniqueKeys: true }),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /uniqueKeys requires entityKeys/);
      assert.match(err.suggestion, /entityKeys/);
      assert.doesNotMatch(err.suggestion, /eventTime/);
      return true;
    },
  );
  // Same for catalog.annotate()
  const cat = catalog(snapshot(NONE, NONE));
  assert.throws(
    () => cat.annotate([{ database: "m", table: "quotes", roles: { uniqueKeys: true } }]),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /uniqueKeys requires entityKeys/);
      assert.match(err.suggestion, /entityKeys/);
      assert.doesNotMatch(err.suggestion, /eventTime/);
      return true;
    },
  );
  // catalog.annotate() missing column gives nearest() suggestion when close
  assert.throws(
    () => cat.annotate([{ database: "m", table: "trades", roles: { eventTime: "t2x" } }]),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-NAME");
      assert.match(err.message, /"t2x"/);
      assert.match(err.suggestion, /Did you mean "t2"\?/);
      return true;
    },
  );

  // Item 1b: withRoles() referencing nonexistent columns across every role field names the missing column, lists available columns, and suggests nearest()
  for (const [label, roles, missing, near] of [
    ["eventTime", { eventTime: "ts1" }, "ts1", "ts"],
    ["entityKeys", { entityKeys: ["sym1"] }, "sym1", "sym"],
    ["tieBreakSeq", { eventTime: "ts", tieBreakSeq: "seq1" }, "seq1", "seq"],
    ["measures", { measures: { qty1: { kind: "additive" } } }, "qty1", "qty"],
    ["dimensions", { dimensions: { sym1: {} } }, "sym1", "sym"],
    ["identifiers", { identifiers: { sym1: "ticker" } }, "sym1", "sym"],
    ["knownAt", { knownAt: "ts1" }, "ts1", "ts"],
    ["recordedAt", { recordedAt: "ts1" }, "ts1", "ts"],
    ["validInterval", { validInterval: ["ts", "ts1"] }, "ts1", "ts"],
    ["far-away missing name", { eventTime: "completely_absent" }, "completely_absent", undefined],
  ] as const) {
    assert.throws(
      () => tbl.withRoles(roles as never),
      (err) => {
        assert.ok(err instanceof ChdfError, label);
        assert.equal(err.code, "E-NAME", label);
        assert.match(err.message, new RegExp(JSON.stringify(missing)), label);
        assert.match(err.message, /Available columns:/, label);
        if (near !== undefined) {
          assert.equal(err.suggestion, `Did you mean ${JSON.stringify(near)}?`, label);
        }
        return true;
      },
      label,
    );
  }

  // Item 5: Missing eventTime clock role throws E-ROLE consistently across last(), resample(), roll({ window }), and windowFunnel()
  for (const [label, run] of [
    ["last()", () => tbl.last("1h")],
    ["resample()", () => tbl.resample("1h").agg(() => ({ n: count() }))],
    ["roll({ window })", () => tbl.select((r) => ({ s: r.qty.sum().roll({ window: "1h" }) }))],
    ["windowFunnel()", () => tbl.agg((r) => ({ wf: windowFunnel({ window: "1h", conditions: [r.ok] }) }))],
  ] as const) {
    assert.throws(
      run,
      (err) => {
        assert.ok(err instanceof ChdfError, label);
        assert.equal(err.code, "E-ROLE", label);
        assert.match(err.message, /no eventTime role/, label);
        assert.equal(err.suggestion, "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).", label);
        return true;
      },
      label,
    );
  }

  // Order-dependent operations without orderBy / eventTime continue to throw E-ORDER per S1
  for (const [label, run] of [
    ["first()", () => tbl.agg((r) => ({ f: r.qty.first() })).sql()],
    ["cum()", () => tbl.assign((r) => ({ c: r.qty.sum().cum() })).sql()],
    ["shift()", () => tbl.assign((r) => ({ p: r.qty.shift(1) })).sql()],
  ] as const) {
    assert.equal(refusal(run)?.code, "E-ORDER", label);
  }
});

test("L12, L12/time [fixture]: dedup/limitBy mark unbounded knownAt/recordedAt collapsed and lossy Date32/narrowing temporal casts do not clear collapsed (#662)", () => {
  const bi = tableRef("m", "bi662", {
    sym: t.String,
    seq: t.UInt64,
    ts: t.DateTime64(3, "UTC"),
    ka: t.DateTime64(3, "UTC"),
    rec: t.DateTime64(3, "UTC"),
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "ka" },
    recordedAt: { column: "rec" },
  });

  // 1. Unbounded dedup(..., { orderBy }) and limitBy(1) mark both knownAt and recordedAt collapsed.
  const dUnbounded = bi.dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(dUnbounded.roles().roles.knownAt, { column: "ka", collapsed: true });
  assert.deepEqual(dUnbounded.roles().roles.recordedAt, { column: "rec", collapsed: true });

  const lbUnbounded = bi.sortBy(desc("ts"), desc("seq")).limitBy(1, { by: "sym" });
  assert.deepEqual(lbUnbounded.roles().roles.knownAt, { column: "ka", collapsed: true });
  assert.deepEqual(lbUnbounded.roles().roles.recordedAt, { column: "rec", collapsed: true });

  // 2. Bounding ka alone keeps ka un-collapsed while rec stays collapsed; bounding both keeps both un-collapsed.
  const dKaOnly = bi.filter((r) => r.ka.le("2026-01-01T12:00:00Z")).dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(dKaOnly.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(dKaOnly.roles().roles.recordedAt, { column: "rec", collapsed: true });

  const dBoth = bi
    .filter((r) => [r.ka.le("2026-01-01T12:00:00Z"), r.rec.le("2026-01-01T12:00:00Z")])
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(dBoth.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(dBoth.roles().roles.recordedAt, { column: "rec" });

  // 3. Lossy Date32 casts in filter(), select(), assign(), and groupBy() must NOT satisfy bounded/boundedCols or clear collapsed: true.
  const lossyFilter = bi
    .select("sym", "seq", "ts", "ka", "rec")
    .filter((r) => [r.ka.cast(t.Date32).le("2026-01-01"), r.rec.cast(t.Date32).le("2026-01-01")])
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(lossyFilter.roles().roles.knownAt, { column: "ka", collapsed: true });
  assert.deepEqual(lossyFilter.roles().roles.recordedAt, { column: "rec", collapsed: true });

  const lossyAssign = bi
    .filter((r) => [r.ka.le("2026-01-01T12:00:00Z"), r.rec.le("2026-01-01T12:00:00Z")])
    .assign((r) => ({ ka_day: r.ka.cast(t.Date32), rec_day: r.rec.cast(t.Date32) }))
    .withRoles({ knownAt: { column: "ka_day" }, recordedAt: { column: "rec_day" } })
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(lossyAssign.roles().roles.knownAt, { column: "ka_day", collapsed: true });
  assert.deepEqual(lossyAssign.roles().roles.recordedAt, { column: "rec_day", collapsed: true });

  const lossyGroup = bi
    .filter((r) => r.ka.le("2026-01-01T12:00:00Z"))
    .groupBy((r) => ({ sym: r.sym, ts: r.ts, ka_day: r.ka.cast(t.Date32) }))
    .agg(() => ({ n: count() }))
    .withRoles({ eventTime: "ts", knownAt: { column: "ka_day" } })
    .latestBy({ key: "sym", orderBy: "ts" });
  assert.deepEqual(lossyGroup.roles().roles.knownAt, { column: "ka_day", collapsed: true });

  // 4. Lossless widening cast after select() still qualifies as bounded and keeps collapsed undefined.
  const safeWiden = bi
    .select("sym", "seq", "ts", "ka", "rec")
    .filter((r) => [
      r.ka.cast(t.Nullable(t.DateTime64(6, "UTC"))).le("2026-01-01T12:00:00Z"),
      r.rec.cast(t.DateTime64(6, "UTC")).le("2026-01-01T12:00:00Z"),
    ])
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(safeWiden.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(safeWiden.roles().roles.recordedAt, { column: "rec" });
});

test("L11, L12 [fixture]: (#661) qualify/filter/sortBy window expressions enforce E-ROLE and A-ROLE-DERIVED (H-21), withTotals drops additive roles with RoleDrop (H-22), and project(select/assign) remaps or clears additive companion columns (M-15)", () => {
  const guarded = tableRef("m", "ledger661", {
    acct: t.String,
    ts: t.DateTime64(3, "UTC"),
    ccy: t.String,
    uom: t.String,
    basis: t.String,
    bal: t.Float64,
    spread: t.Float64,
    px: t.Float64,
    fee: t.Float64,
    qty: t.Float64,
    amt: t.Float64,
  }).withRoles({
    entityKeys: ["acct"],
    eventTime: "ts",
    knownAt: { column: "ts" },
    measures: [
      ["bal", { kind: "snapshot", entityKey: ["acct"], currencyColumn: "ccy" }],
      ["spread", { kind: "nonAdditive", reason: "credit spread" }],
      ["px", { kind: "ratio", numerator: "fee", denominator: "qty" }],
      ["amt", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 }],
      ["fee", { kind: "additive", currencyColumn: "ccy", unitColumn: "uom", qualifiedBy: ["basis"], unitMultiplier: 1 }],
      ["qty", { kind: "additive" }],
    ],
  });

  // ---- H-21: qualify(), filter(), and sortBy() window expressions enforce E-ROLE ----
  for (const [label, run] of [
    ["qualify nonAdditive sum", () => guarded.qualify((r) => r.spread.sum().over({ by: "acct" }).gt(0))],
    ["filter nonAdditive mean", () => guarded.filter((r) => r.spread.mean().over({ by: "acct" }).gt(0))],
    ["sortBy nonAdditive sum", () => guarded.sortBy((r) => r.spread.sum().over({ by: "acct" }))],
    ["sortBy nonAdditive cum mean", () => guarded.sortBy((r) => r.spread.mean().cum({ by: "acct", orderBy: "ts" }))],
    ["qualify formula nonAdditive sum", () => guarded.qualify(where`sum(spread).over(acct) > 0`)],
    ["qualify snapshot sum without eventTime", () => guarded.qualify((r) => r.bal.sum().over({ by: ["acct", "ccy"] }).gt(0))],
    ["filter snapshot sum unpartitioned", () => guarded.filter((r) => r.bal.sum().over().gt(0))],
    ["sortBy snapshot sum without eventTime", () => guarded.sortBy((r) => r.bal.sum().over({ by: ["acct", "ccy"] }))],
    ["sortBy snapshot roll sum", () => guarded.sortBy((r) => r.bal.sum().roll({ rows: 3, by: ["acct", "ccy"], orderBy: "ts" }))],
    ["qualify ratio mean", () => guarded.qualify((r) => r.px.mean().over({ by: "acct" }).gt(0))],
    ["sortBy ratio sum", () => guarded.sortBy((r) => r.px.sum().over({ by: "acct" }))],
    ["qualify ungrouped currencyColumn", () => guarded.qualify((r) => r.amt.sum().over({ by: "acct" }).gt(0))],
    ["filter ungrouped currencyColumn", () => guarded.filter((r) => r.amt.sum().over({ by: "acct" }).gt(0))],
    ["sortBy ungrouped currencyColumn", () => guarded.sortBy((r) => r.amt.sum().over({ by: "acct" }))],
    ["sortBy cum ungrouped currencyColumn", () => guarded.sortBy((r) => r.amt.sum().cum({ by: "acct", orderBy: "ts" }))],
    // S18: a plain predicate in the SAME qualify()/filter() does NOT pin companions for the window evaluated before it.
    [
      "qualify same-filter pin does not rescue window",
      () => guarded.qualify((r) => [r.ccy.eq("USD"), r.uom.eq("sh"), r.basis.eq("GAAP"), r.amt.sum().over({ by: "acct" }).gt(0)]),
    ],
  ] as const) {
    assert.equal(refusal(run)?.code, "E-ROLE", label);
  }

  // Valid windowed qualify()/filter()/sortBy() succeed when roles & companions are satisfied:
  assert.doesNotThrow(() => guarded.qualify((r) => r.bal.sum().over({ by: ["ts", "ccy"] }).gt(0)));
  assert.doesNotThrow(() => guarded.sortBy((r) => r.bal.sum().over({ by: ["ts", "ccy"] })));
  assert.doesNotThrow(() => guarded.qualify((r) => r.px.wavg(r.qty).over({ by: "acct" }).gt(0)));
  assert.doesNotThrow(() =>
    guarded
      .filter((r) => [r.ccy.eq("USD"), r.uom.eq("sh"), r.basis.eq("GAAP")])
      .qualify((r) => r.amt.sum().over({ by: "acct" }).gt(0)),
  );
  assert.doesNotThrow(() => guarded.qualify((r) => r.amt.sum().over({ by: ["acct", "ccy", "uom", "basis"] }).gt(0)));
  assert.doesNotThrow(() => guarded.sortBy((r) => r.amt.sum().cum({ by: ["acct", "ccy", "uom", "basis"], orderBy: "ts" })));

  // H-21: A-ROLE-DERIVED in qualify(), filter(), and sortBy()
  const qualAdv = guarded.qualify((r) => r.spread.mul(100).sum().over({ by: "acct" }).gt(0)).advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.equal(qualAdv.length, 1);
  assert.match(qualAdv[0]!.message, /"spread"/);
  assert.match(qualAdv[0]!.message, /non-additive/);

  const filtAdv = guarded.filter((r) => r.bal.div(1000).sum().over({ by: "acct" }).gt(0)).advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.equal(filtAdv.length, 1);
  assert.match(filtAdv[0]!.message, /"bal"/);
  assert.match(filtAdv[0]!.message, /snapshot/);

  const sortAdv = guarded.sortBy((r) => r.amt.mul(10).sum().over({ by: "acct" })).advise().filter((a) => a.code === "A-ROLE-DERIVED");
  assert.equal(sortAdv.length, 1);
  assert.match(sortAdv[0]!.message, /"ccy"/);

  // Clean derived windows with all role/companion constraints satisfied emit zero A-ROLE-DERIVED:
  assert.equal(
    guarded.sortBy((r) => r.amt.mul(10).sum().over({ by: ["acct", "ccy", "uom", "basis"] })).advise().filter((a) => a.code === "A-ROLE-DERIVED").length,
    0,
  );

  // H-21: Serialized IR loadPlan() enforces E-ROLE on filter & sort window nodes when catalog declares measure roles (L11).
  const plainLedger = tableRef("m", "ledger661", {
    acct: t.String,
    ts: t.DateTime64(3, "UTC"),
    ccy: t.String,
    spread: t.Float64,
  });
  const roledSnap = snapshotOf([
    {
      ...table("m", "ledger661", [
        ["acct", "String"],
        ["ts", "DateTime64(3, 'UTC')"],
        ["ccy", "String"],
        ["spread", "Float64"],
      ]),
      roles: { inferred: {}, annotated: { measures: [["spread", { kind: "nonAdditive", reason: "credit spread" }]] } },
    },
  ]);
  const roledCat = catalog(roledSnap) as unknown as { frame(plan: unknown): { roles(): FrameRoles; advise(): readonly { code: string }[] } };
  const badFilterPlan = loadPlan(canonicalize(plainLedger.qualify((r) => r.spread.sum().over({ by: "acct" }).gt(0)).toIR()), { mode: "safe" });
  const badSortPlan = loadPlan(canonicalize(plainLedger.sortBy((r) => r.spread.sum().over({ by: "acct" })).toIR()), { mode: "safe" });
  assert.equal(refusal(() => roledCat.frame(badFilterPlan))?.code, "E-ROLE");
  assert.equal(refusal(() => roledCat.frame(badSortPlan))?.code, "E-ROLE");
  const derivedSortPlan = loadPlan(canonicalize(plainLedger.sortBy((r) => r.spread.mul(10).sum().over({ by: "acct" })).toIR()), { mode: "safe" });
  assert.ok(roledCat.frame(derivedSortPlan).advise().some((a) => a.code === "A-ROLE-DERIVED"));

  // H-21: LocalFrame parity for E-ROLE and A-ROLE-DERIVED in qualify()/filter()/sortBy()
  const localGuarded = toLocal(
    fromRows(
      [{ acct: "A", ccy: "USD", spread: 1.5, qty: 10 }],
      { columns: { acct: t.String, ccy: t.String, spread: t.Float64, qty: t.Float64 } },
    ),
  ).withRoles({
    measures: [
      ["spread", { kind: "nonAdditive", reason: "credit spread" }],
      ["qty", { kind: "additive" }],
    ],
  });
  assert.equal(refusal(() => localGuarded.qualify((r) => r.spread.sum().over({ by: "acct" }).gt(0)))?.code, "E-ROLE");
  assert.equal(refusal(() => localGuarded.sortBy((r) => r.spread.sum().over({ by: "acct" })))?.code, "E-ROLE");
  assert.ok(localGuarded.qualify((r) => r.spread.mul(2).sum().over({ by: "acct" }).gt(0)).advise().some((a) => a.code === "A-ROLE-DERIVED"));
  assert.ok(localGuarded.sortBy((r) => r.spread.mul(2).sum().over({ by: "acct" })).advise().some((a) => a.code === "A-ROLE-DERIVED"));

  // H-21: Subquery inside filter(isIn) is not falsely checked against outer frame's measure roles.
  const otherSpread = tableRef("m", "other661", { acct: t.String, spread: t.Float64 });
  assert.doesNotThrow(() =>
    guarded.filter((r) => r.acct.isIn(otherSpread.qualify((o) => o.spread.sum().over({ by: "acct" }).gt(0)).select("acct"))),
  );

  // ---- H-22: withTotals() drops additive measure roles with RoleDrop (and preserves agreed clocks) ----
  const wt1 = guarded.groupBy("acct").withTotals().agg((r) => ({ total_qty: r.qty.sum(), latest_ts: r.ts.max() }));
  assert.equal(wt1.roles().roles.measures, undefined, "groupBy().withTotals().agg() must drop additive measure roles");
  assert.equal(wt1.roles().roles.eventTime, "latest_ts", "max(eventTime) survives withTotals()");
  assert.deepEqual(wt1.roles().roles.knownAt, { column: "latest_ts" }, "max(knownAt) survives withTotals()");
  const wt1Drop = wt1.roles().dropped.find((d) => d.role === "measures" && d.column === "total_qty");
  assert.ok(wt1Drop, "expected RoleDrop for total_qty on withTotals()");
  assert.match(wt1Drop!.reason, /withTotals\(\)/);

  const wt2 = guarded.groupBy("acct").agg((r) => ({ total_qty: r.qty.sum() })).withTotals();
  assert.equal(wt2.roles().roles.measures, undefined, "groupedFrame.withTotals() must drop additive measure roles");
  assert.ok(wt2.roles().dropped.some((d) => d.role === "measures" && d.column === "total_qty"));

  // Companion-guarded measure under withTotals() requires upstream pinning, then drops additive role on output:
  assert.equal(
    refusal(() => guarded.groupBy("acct", "ccy", "uom", "basis").withTotals().agg((r) => ({ total_amt: r.amt.sum() })))?.code,
    "E-ROLE",
  );
  const wtPinned = guarded
    .filter((r) => [r.ccy.eq("USD"), r.uom.eq("sh"), r.basis.eq("GAAP")])
    .groupBy("acct")
    .withTotals()
    .agg((r) => ({ total_amt: r.amt.sum() }));
  assert.equal(wtPinned.roles().roles.measures, undefined);
  assert.ok(wtPinned.roles().dropped.some((d) => d.role === "measures" && d.column === "total_amt"));

  // LocalFrame.withTotals() parity:
  const localWt = localGuarded.groupBy("acct").withTotals().agg((r) => ({ total_qty: r.qty.sum() }));
  assert.equal(localWt.roles().roles.measures, undefined);
  assert.ok(localWt.roles().dropped.some((d) => d.role === "measures" && d.column === "total_qty"));

  // ---- M-15: project(select/assign) additive a + b clears dropped companions and rewrites renamed companions ----
  // 1. select dropping companion columns clears the measure role (no dangling currencyColumn/unitColumn/qualifiedBy) and reports drops.
  const dropComp = guarded.select((r) => ({ total: r.amt.add(r.fee) }));
  assert.equal(dropComp.roles().roles.measures, undefined, "select({ total: a + b }) without companions must not keep dangling companion refs");
  assert.ok(dropComp.roles().dropped.some((d) => d.role === "measures" && d.column === "amt"));
  assert.ok(dropComp.roles().dropped.some((d) => d.role === "measures" && d.column === "fee"));

  // 2. select overwriting amt while dropping companions also clears role and preserves amt's RoleDrop.
  const dropCompOverwrite = guarded.select((r) => ({ amt: r.amt.add(r.fee) }));
  assert.equal(dropCompOverwrite.roles().roles.measures, undefined);
  assert.ok(dropCompOverwrite.roles().dropped.some((d) => d.role === "measures" && d.column === "amt"));

  // 3. select keeping amt/fee while dropping companions drops all three roles cleanly.
  const keepValsDropComp = guarded.select((r) => ({ amt: r.amt, fee: r.fee, total: r.amt.add(r.fee) }));
  assert.equal(keepValsDropComp.roles().roles.measures, undefined);
  assert.ok(keepValsDropComp.roles().dropped.some((d) => d.role === "measures" && d.column === "amt"));
  assert.ok(keepValsDropComp.roles().dropped.some((d) => d.role === "measures" && d.column === "fee"));

  // 4. select renaming companion columns rewrites currencyColumn, unitColumn, and qualifiedBy to the new names!
  const renamedComp = guarded.select((r) => ({ curr: r.ccy, unit_col: r.uom, acct_basis: r.basis, total: r.amt.add(r.fee) }));
  assert.deepEqual(renamedComp.roles().roles.measures, [
    ["total", { kind: "additive", currencyColumn: "curr", unitColumn: "unit_col", qualifiedBy: ["acct_basis"], unitMultiplier: 1 }],
  ]);
  const badRenamedAgg = refusal(() => renamedComp.agg((r) => ({ s: r.total.sum() })));
  assert.equal(badRenamedAgg?.code, "E-ROLE");
  assert.match(badRenamedAgg!.message, /"curr"/);
  assert.doesNotThrow(() => renamedComp.groupBy(["curr", "unit_col", "acct_basis"]).agg((r) => ({ s: r.total.sum() })));

  // 5. select renaming companions while reassigning amt preserves amt without spurious drop for amt.
  const renamedOverwrite = guarded.select((r) => ({ curr: r.ccy, unit_col: r.uom, acct_basis: r.basis, amt: r.amt.add(r.fee) }));
  assert.deepEqual(renamedOverwrite.roles().roles.measures, [
    ["amt", { kind: "additive", currencyColumn: "curr", unitColumn: "unit_col", qualifiedBy: ["acct_basis"], unitMultiplier: 1 }],
  ]);
  assert.equal(renamedOverwrite.roles().dropped.some((d) => d.role === "measures" && d.column === "amt"), false);
  assert.ok(renamedOverwrite.roles().dropped.some((d) => d.role === "measures" && d.column === "fee"));

  // 6. assign overwriting a companion column clears additive role on a + b (no dangling/stale companion reference).
  const assignOverwriteComp = guarded.assign((r) => ({ ccy: lit("EUR", t.String), total: r.amt.add(r.fee) }));
  assert.equal(assignOverwriteComp.roles().roles.measures?.find(([c]) => c === "total"), undefined);
  assert.equal(assignOverwriteComp.roles().roles.measures?.find(([c]) => c === "amt"), undefined);
  assert.ok(assignOverwriteComp.roles().dropped.some((d) => d.role === "measures" && d.column === "amt"));

  // 7. Upstream filter pinning + select renaming companions preserves pinned tracking and companion rewriting together.
  const pinnedRenamed = guarded
    .filter((r) => [r.ccy.eq("USD"), r.uom.eq("sh"), r.basis.eq("GAAP")])
    .select((r) => ({ curr: r.ccy, unit_col: r.uom, acct_basis: r.basis, total: r.amt.add(r.fee) }))
    .agg((r) => ({ grand: r.total.sum() }));
  assert.deepEqual(pinnedRenamed.roles().roles.measures, [["grand", { kind: "additive", unitMultiplier: 1 }]]);
});

test("§8.1, L11, L12 [fixture]: lossless temporal cast() preserves clock roles, tieBreakSeq, uniqueOrder, validInterval, assumedLag, and lateness across Frame, loadPlan, and LocalFrame while lossy casts drop them (#674, decision 0226)", () => {
  const snap = snapshotOf([
    {
      ...table("m674", "events", [
        ["sym", "String"],
        ["d", "Date"],
        ["ts", "DateTime('UTC')"],
        ["ka", "DateTime64(3, 'UTC')"],
        ["rec", "LowCardinality(Date)"],
        ["seq", "UInt64"],
        ["px", "Float64"],
      ]),
      roles: {
        inferred: {},
        annotated: {
          entityKeys: ["sym"],
          eventTime: "ts",
          tieBreakSeq: "seq",
          uniqueOrder: true,
          knownAt: { column: "ka" },
          recordedAt: { column: "rec" },
          assumedLag: { kind: "fixed", ns: "60000000000" },
          lateness: { kind: "fixed", ns: "300000000000" },
        },
      },
    },
  ]);
  const cat = catalog(snap) as any;
  const ev = cat.db.m674.events as any;

  // 1. Lossless widening casts preserve all clock roles, tieBreakSeq, uniqueOrder, assumedLag, and lateness with zero drops.
  const widened = ev
    .cast({
      ts: t.DateTime64(3, "UTC"),
      ka: t.Nullable(t.DateTime64(6, "UTC")),
      rec: t.Date32,
    })
    .assign((r: any) => ({ ts: r.ts.cast(t.DateTime64(6, "UTC")) }));
  assert.equal(widened.roles().roles.eventTime, "ts");
  assert.equal(widened.roles().roles.tieBreakSeq, "seq");
  assert.equal(widened.roles().roles.uniqueOrder, true);
  assert.deepEqual(widened.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(widened.roles().roles.recordedAt, { column: "rec" });
  assert.deepEqual(widened.roles().roles.assumedLag, { kind: "fixed", ns: "60000000000" });
  assert.deepEqual(widened.roles().roles.lateness, { kind: "fixed", ns: "300000000000" });
  assert.deepEqual(widened.roles().dropped, []);
  // Downstream role-defaulted last() works without explicit { on } after lossless cast.
  assert.doesNotThrow(() => widened.last("1h").sql({ now: "2026-01-02T00:00:00Z" }));

  // Date -> Date32 direct cast preserves eventTime & uniqueOrder; resampled DateTime -> DateTime64(3) preserves eventTime & validInterval.
  const dailyBase = tableRef("m674", "daily", { sym: t.String, d: t.Date, px: t.Float64 })
    .withRoles({ entityKeys: ["sym"], eventTime: "d", uniqueOrder: true });
  const dailyDate32 = dailyBase.select((r) => ({ sym: r.sym, d32: r.d.cast(t.Date32), px: r.px }));
  assert.equal(dailyDate32.roles().roles.eventTime, "d32");
  assert.equal(dailyDate32.roles().roles.uniqueOrder, true);
  const resampled = dailyBase
    .resample("1d", { on: "d", by: "sym" })
    .agg((r) => ({ px: r.px.mean() }))
    .select((r) => ({ sym: r.sym, d64: r.d.cast(t.DateTime64(3, "UTC")), px: r.px }));
  assert.equal(resampled.roles().roles.eventTime, "d64");
  assert.deepEqual(resampled.roles().roles.validInterval, { column: "d64", step: { kind: "fixed", ns: "86400000000000" }, label: "left" });

  // L12 parity: loadPlan(q.toIR()) recovers exact same roles as builder.
  const reloadedWidened = cat.frame(read(bytes(widened)));
  assert.deepEqual(reloadedWidened.roles(), widened.roles());

  // 2. Lossy casts MUST drop clock roles and dependent tieBreakSeq/uniqueOrder/assumedLag/lateness with RoleDrop entries.
  const lossyCases: readonly [string, any, "eventTime" | "knownAt" | "recordedAt", boolean][] = [
    ["DateTime64(3) -> DateTime", ev.cast({ ka: t.DateTime("UTC") }), "knownAt", false],
    ["DateTime64(3) -> DateTime64(0)", ev.cast({ ka: t.DateTime64(0, "UTC") }), "knownAt", false],
    ["DateTime -> Date32", ev.cast({ ts: t.Date32 }), "eventTime", true],
    ["DateTime -> Date", ev.cast({ ts: t.Date }), "eventTime", false],
    ["DateTime -> String", ev.cast({ ts: t.String }), "eventTime", true],
    ["Date32 -> Date", ev.cast({ rec: t.Date32 }).cast({ rec: t.Date }), "recordedAt", false],
    ["Nullable -> non-Nullable", ev.cast({ ka: t.Nullable(t.DateTime64(3, "UTC")) }).cast({ ka: t.DateTime64(3, "UTC") }), "knownAt", true],
  ];
  for (const [label, q, droppedRole, sqlValid] of lossyCases) {
    const r = q.roles();
    if (droppedRole === "eventTime") {
      assert.equal(r.roles.eventTime, undefined, `${label}: must drop eventTime`);
      assert.equal(r.roles.tieBreakSeq, undefined, `${label}: must drop tieBreakSeq`);
      assert.equal(r.roles.uniqueOrder, undefined, `${label}: must drop uniqueOrder`);
      assert.ok(r.dropped.some((d: any) => d.role === "eventTime"), `${label}: must record eventTime RoleDrop`);
    } else if (droppedRole === "recordedAt") {
      assert.equal(r.roles.recordedAt, undefined, `${label}: must drop recordedAt`);
      assert.ok(r.dropped.some((d: any) => d.role === "recordedAt"), `${label}: must record recordedAt RoleDrop`);
    } else {
      assert.equal(r.roles.knownAt, undefined, `${label}: must drop knownAt`);
      assert.ok(r.dropped.some((d: any) => d.role === "knownAt"), `${label}: must record knownAt RoleDrop`);
    }
    if (sqlValid) {
      assert.deepEqual(cat.frame(read(bytes(q))).roles(), r, `${label}: loadPlan parity`);
      assert.deepEqual(rolesOf(read(bytes(q)), snap), r, `${label}: loadPlan rolesOf parity`);
    }
  }

  // 3. LocalFrame parity for lossless vs lossy temporal casts.
  const localEv = toLocal(
    fromRows(
      [{ sym: "AAPL", ts: new Date("2026-01-01T00:00:00Z"), ka: new Date("2026-01-01T00:01:00Z"), seq: 1n, px: 100 }],
      { columns: { sym: t.String, ts: t.DateTime("UTC"), ka: t.DateTime64(3, "UTC"), seq: t.UInt64, px: t.Float64 } },
    ),
  ).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true, knownAt: { column: "ka" } });
  const localWidened = localEv.cast({ ts: t.DateTime64(6, "UTC"), ka: t.Nullable(t.DateTime64(6, "UTC")) });
  assert.equal(localWidened.roles().roles.eventTime, "ts");
  assert.equal(localWidened.roles().roles.tieBreakSeq, "seq");
  assert.equal(localWidened.roles().roles.uniqueOrder, true);
  assert.deepEqual(localWidened.roles().roles.knownAt, { column: "ka" });
  const localLossy = localEv.cast({ ts: t.Date32 });
  assert.equal(localLossy.roles().roles.eventTime, undefined);
  assert.ok(localLossy.roles().dropped.some((d) => d.role === "eventTime"));
});

test("§8.1, L12 [fixture]: E-ROLE diagnostics surface upstream RoleDrop verb index and reason across Frame and LocalFrame (#674, decision 0226)", () => {
  const base = tableRef("m674", "t_drop", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    ka: t.DateTime64(3, "UTC"),
    rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    bal: t.Float64,
    px: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "ka" },
    recordedAt: { column: "rec" },
    measures: [["bal", { kind: "snapshot", entityKey: ["sym"] }]],
  });
  const right = tableRef("m674", "r_drop", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    ka: t.DateTime64(3, "UTC"),
    rec: t.DateTime64(3, "UTC"),
  }).withRoles({ eventTime: "ts", knownAt: { column: "ka" }, recordedAt: { column: "rec" } });

  const expectDropNote = (label: string, fn: () => unknown, roleRe: RegExp) => {
    const err = refusal(fn);
    assert.equal(err?.code, "E-ROLE", `${label}: expected E-ROLE, got ${err?.code}`);
    assert.match(err!.message, roleRe, `${label}: message should surface upstream RoleDrop: ${err!.message}`);
    assert.match(err!.message, /was dropped at verb \d+:/, `${label}: message should include verb index: ${err!.message}`);
  };

  expectDropNote("last() after drop(ts)", () => base.drop("ts").last("1h"), /eventTime "ts"/);
  expectDropNote("resample() after lossy cast(ts -> Date32)", () => base.cast({ ts: t.Date32 }).resample("1h"), /eventTime "ts"/);
  expectDropNote("latestBy() after drop(sym)", () => base.drop("sym").latestBy(), /entityKeys "sym"/);
  expectDropNote("latestBy({ key }) after drop(ts)", () => base.drop("ts").latestBy({ key: "sym" }), /eventTime "ts"/);
  expectDropNote("asofJoin() after drop(ts)", () => base.drop("ts").asofJoin(right, { on: "sym" }), /eventTime "ts"/);
  expectDropNote("join({ knownAt: 'later' }) after drop(ka)", () => base.drop("ka").join(right, { on: "sym", knownAt: "later" }), /knownAt "ka"/);
  expectDropNote("join({ recordedAt: 'later' }) after drop(rec)", () => base.drop("rec").join(right, { on: "sym", recordedAt: "later" }), /recordedAt "rec"/);
  expectDropNote("roll({ window }) after drop(ts)", () => base.drop("ts").assign((r) => ({ s: r.px.sum().roll({ window: "1h" }) })), /eventTime "ts"/);
  expectDropNote("windowFunnel() after drop(ts)", () => base.drop("ts").agg((r) => ({ wf: windowFunnel({ window: "1h", conditions: [r.px.gt(0), r.px.gt(1)] }) })), /eventTime "ts"/);
  expectDropNote("snapshot sum() after drop(ts)", () => base.drop("ts").groupBy("sym").agg((r) => ({ s: r.bal.sum() })).sql(), /eventTime "ts"/);

  // Never-declared frame MUST NOT invent a bogus "was dropped" parenthetical.
  const plain = tableRef("m674", "plain", { sym: t.String, px: t.Float64 });
  const plainErr = refusal(() => plain.last("1h"));
  assert.equal(plainErr?.code, "E-ROLE");
  assert.doesNotMatch(plainErr!.message, /was dropped at verb/);

  // LocalFrame parity for upstream RoleDrop surfacing in E-ROLE.
  const localBase = toLocal(
    fromRows(
      [{ sym: "AAPL", ts: new Date("2026-01-01T00:00:00Z"), ka: new Date("2026-01-01T00:01:00Z"), seq: 1n, px: 100 }],
      { columns: { sym: t.String, ts: t.DateTime64(3, "UTC"), ka: t.DateTime64(3, "UTC"), seq: t.UInt64, px: t.Float64 } },
    ),
  ).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "ka" } });
  const localRight = toLocal(
    fromRows(
      [{ sym: "AAPL", ts: new Date("2026-01-01T00:00:00Z"), ka: new Date("2026-01-01T00:02:00Z") }],
      { columns: { sym: t.String, ts: t.DateTime64(3, "UTC"), ka: t.DateTime64(3, "UTC") } },
    ),
  ).withRoles({ eventTime: "ts", knownAt: { column: "ka" } });

  expectDropNote("LocalFrame.last after drop(ts)", () => localBase.drop("ts").last("1h"), /eventTime "ts"/);
  expectDropNote("LocalFrame.resample after lossy cast", () => localBase.cast({ ts: t.Date32 }).resample("1h"), /eventTime "ts"/);
  expectDropNote("LocalFrame.latestBy after drop(sym)", () => localBase.drop("sym").latestBy(), /entityKeys "sym"/);
  expectDropNote("LocalFrame.asofJoin after drop(ts)", () => localBase.drop("ts").asofJoin(localRight, { on: "sym" }), /eventTime "ts"/);
  expectDropNote("LocalFrame.join({ knownAt: 'later' }) after drop(ka)", () => localBase.drop("ka").join(localRight, { on: "sym", knownAt: "later" }), /knownAt "ka"/);
});

test("L12 [fixture]: (decision 0230, #704) non-distinct count() and plain numeric sum() synthesize inferred additive roles while preserving qualifiers and safety drops", () => {
  const raw = tableRef("m704", "orders", {
    region: t.String,
    ts: t.DateTime("UTC"),
    amount: t.Float64,
    qty: t.Int32,
    ccy_amt: t.Float64,
    bal: t.Float64,
    unit_px: t.Float64,
  });
  const roled = raw.withRoles({
    eventTime: "ts",
    measures: [
      ["ccy_amt", { kind: "additive", currency: "USD" }],
      ["bal", { kind: "snapshot", entityKey: ["region"] }],
      ["unit_px", { kind: "nonAdditive", reason: "unit price" }],
    ],
  });

  // 1. Plain unannotated count(), count(col), count().where(), sum(), and sum().where() synthesize inferred additive.
  const agg = raw.groupBy("region").agg((r) => ({
    n: count(),
    n_amt: r.amount.count(),
    n_pos: count().where(r.amount.gt(0)),
    total: r.amount.sum(),
    pos_total: r.amount.sum().where(r.amount.gt(0)),
    avg_amt: r.amount.mean(),
    s_or_null: r.amount.sumOrNull(),
    s_min2: r.amount.sum({ minCount: 2 }),
    uniq_amt: r.amount.nunique(),
  }));
  assert.deepEqual(agg.roles(), {
    roles: {
      measures: [
        ["n", { kind: "additive" }],
        ["n_amt", { kind: "additive" }],
        ["n_pos", { kind: "additive" }],
        ["total", { kind: "additive" }],
        ["pos_total", { kind: "additive" }],
      ],
    },
    inferred: ["measures"],
    dropped: [],
  });

  // 2. Preserves declared currency/unit; does NOT synthesize for snapshot single-instant or withRollup()/withCube().
  const withQual = roled.groupBy("region").agg((r) => ({
    usd_total: r.ccy_amt.sum(),
    n: count(),
  }));
  assert.deepEqual(withQual.roles().roles.measures, [
    ["usd_total", { kind: "additive", currency: "USD" }],
    ["n", { kind: "additive" }],
  ]);
  assert.deepEqual(withQual.roles().inferred, [], "mixed declared + inferred measures do not report inferred standing");

  const snapInstant = roled.groupBy("ts").agg((r) => ({ total_bal: r.bal.sum() }));
  assert.equal(snapInstant.roles().roles.measures, undefined, "single-instant snapshot sum stays unroled (decision 0057)");

  assert.equal(refusal(() => roled.groupBy("region").agg((r) => ({ bad: r.unit_px.sum() })))?.code, "E-ROLE");

  const withRoll = raw.groupBy("region").withRollup().agg((r) => ({ n: count(), total: r.amount.sum() }));
  assert.equal(withRoll.roles().roles.measures, undefined);

  // Mismatched-unit additive + additive sum must NOT synthesize an un-united additive role.
  const mismatched = raw
    .withRoles({
      measures: [
        ["amount", { kind: "additive", unit: "usd" }],
        ["qty", { kind: "additive", unit: "shares" }],
      ],
    })
    .groupBy("region")
    .agg((r) => ({ mixed: r.amount.add(r.qty).sum() }));
  assert.equal(mismatched.roles().roles.measures, undefined);

  // 3. Downstream safety drops: withTotals(), distinct(), and 1:m join all drop synthesized additive roles.
  const wt = agg.withTotals();
  assert.equal(wt.roles().roles.measures, undefined);
  assert.ok(wt.roles().dropped.some((d) => d.role === "measures" && d.column === "n"));
  assert.ok(wt.roles().dropped.some((d) => d.role === "measures" && d.column === "total"));

  const dist = agg.distinct();
  assert.equal(dist.roles().roles.measures, undefined);
  assert.ok(dist.roles().dropped.some((d) => d.role === "measures" && d.column === "n"));

  const fanout = agg.join(tableRef("m704", "dim", { region: t.String, tag: t.String }), { on: "region", expect: "1:m" });
  assert.equal(fanout.roles().roles.measures, undefined);
  assert.ok(fanout.roles().dropped.some((d) => d.role === "measures" && d.column === "total"));

  // 4. LocalFrame parity for synthesized roles & withTotals() drop.
  const localRaw = toLocal(
    fromRows(
      [{ region: "US", amount: 10 }, { region: "EU", amount: 20 }],
      { columns: { region: t.String, amount: t.Float64 } },
    ),
  );
  const localAgg = localRaw.groupBy("region").agg((r) => ({ n: count(), total: r.amount.sum(), avg: r.amount.mean() }));
  assert.deepEqual(localAgg.roles().roles.measures, [
    ["n", { kind: "additive" }],
    ["total", { kind: "additive" }],
  ]);
  assert.deepEqual(localAgg.roles().inferred, ["measures"]);
  assert.equal(localAgg.withTotals().roles().roles.measures, undefined);

  // 5. Serialized IR round-trip parity (L11/L15).
  const snap = snapshotOf([
    table("m704", "orders", [
      ["region", "String"],
      ["ts", "DateTime('UTC')"],
      ["amount", "Float64"],
      ["qty", "Int32"],
      ["ccy_amt", "Float64"],
      ["bal", "Float64"],
      ["unit_px", "Float64"],
    ]),
  ]);
  assert.deepEqual(rolesOf(read(bytes(agg)), snap), agg.roles());
});

test("L11, L12 [fixture]: (decision 0241, #734) Frame.after() works after join(), aligns builder verb indices with reloaded IR, and tracks descending knownAt bounds", () => {
  const { trades: left, quotes } = tablesOf({
    trades: { inferred: {}, annotated: DECLARED },
    quotes: { inferred: {}, annotated: { eventTime: "ts" } },
  });
  // Previously crashed inside #make(sortNode.source) when sortNode.source was a join node.
  const joinedAfter = (left as any)
    .join(quotes, { on: "sym", expect: "m:1", suffix: "_q" })
    .sortBy("ts")
    .after({ ts: "2026-01-01T00:00:00Z" })
    .drop("ts");
  const snap = snapshot({ inferred: {}, annotated: DECLARED }, { inferred: {}, annotated: { eventTime: "ts" } });
  const reloaded = (catalog(snap) as unknown as { frame(plan: unknown): { roles(): FrameRoles } }).frame(read(bytes(joinedAfter))).roles();
  assert.deepEqual(reloaded, joinedAfter.roles());
  assert.ok(joinedAfter.roles().dropped.some((d: { role: string; verb: number }) => d.role === "eventTime" && d.verb === 4));

  // Ascending after() does not upper-bound knownAt (latestBy folds); descending single-key after() does upper-bound non-nullable knownAt.
  const ascPick = (left as any).sortBy("t2").after({ t2: "2026-01-01T00:00:00Z" }).latestBy({ key: "sym", orderBy: "seq" });
  const descPick = (left as any).sortBy(desc("t2")).after({ t2: "2026-01-01T00:00:00Z" }).latestBy({ key: "sym", orderBy: "seq" });
  assert.deepEqual(ascPick.roles().roles.knownAt, { column: "t2", collapsed: true });
  assert.deepEqual(descPick.roles().roles.knownAt, { column: "t2" });
  assert.deepEqual(rolesOf(read(bytes(ascPick)), snap), ascPick.roles());
  assert.deepEqual(rolesOf(read(bytes(descPick)), snap), descPick.roles());
});

