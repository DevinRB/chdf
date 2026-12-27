// R2: checkCausal() and law.causal() (spec §8.2, §8.3, §5.5; #236).
// Each of the six checks of §8.2 has passing and failing fixtures, plus knownAt across joins
// where the joined output drops knownAt (#187, #208), annotated vs inferred roles (§8.1, §8.5),
// every opaque node kind (fn, aggFn, sql, expr, view, rawQuery), assumedLag + A-ASSUMED-LAG,
// law.causal() proved/refused/assumed, catalog.frame(plan) parity, dogfood checks, and L10 purity.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import {
  aggFn,
  catalog,
  ChdfError,
  count,
  denseRank,
  desc,
  expr,
  fn,
  law,
  loadPlan,
  param,
  parseSource,
  rank,
  rowNumber,
  sql,
  subquery,
  t,
  tableRef,
  toLocal,
  toSource,
  type CatalogSnapshot,
  type Roles,
} from "../src/index.ts";
import { causalChecks } from "../dogfood/report.ts";
import { snapshotOf, table } from "./snapshots.ts";

const tradesBase = tableRef("market", "trades", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  known_at: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
  px: t.Float64,
  qty: t.UInt32,
});

const quotesBase = tableRef("market", "quotes", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  known_at: t.DateTime64(3, "UTC"),
  seq: t.UInt64,
  bid: t.Float64,
  ask: t.Float64,
});

const trades = tradesBase.withRoles({
  entityKeys: ["sym"],
  eventTime: "ts",
  tieBreakSeq: "seq",
  knownAt: { column: "known_at" },
});

const quotes = quotesBase.withRoles({
  entityKeys: ["sym"],
  eventTime: "ts",
  tieBreakSeq: "seq",
  knownAt: { column: "known_at" },
});

const code = (fnCall: () => unknown): string => {
  try {
    fnCall();
  } catch (err) {
    if (err instanceof ChdfError) return err.code;
    throw err;
  }
  return "no error";
};

test("§8.2 check 1 [fixture]: windows and ordered kernels do not read forward", () => {
  // Backward shift, ascending cum, ascending roll({ rows }), backward asofJoin, ascending rowNumber are causal.
  const okShift = trades.assign((r) => ({ prev: r.px.shift(1, { by: "sym", orderBy: ["ts", "seq"] }) }));
  assert.equal(okShift.checkCausal().ok, true);
  assert.equal(okShift.checkCausal().violations.length, 0);

  const okCum = trades.assign((r) => ({ total: r.qty.sum().cum({ by: "sym", orderBy: ["ts", "seq"] }) }));
  assert.equal(okCum.checkCausal().ok, true);

  const okRollRows = trades.assign((r) => ({ r3: r.px.mean().roll({ rows: 3, by: "sym", orderBy: ["ts", "seq"] }) }));
  assert.equal(okRollRows.checkCausal().ok, true);

  const okRowNum = trades.assign({ rn: rowNumber({ orderBy: ["ts", "seq"] }).over({ by: "sym" }) });
  assert.equal(okRowNum.checkCausal().ok, true);

  // Forward shift (n < 0) violates check 1.
  const fwdShift = trades.assign((r) => ({ next: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }) }));
  const cFwdShift = fwdShift.checkCausal();
  assert.equal(cFwdShift.ok, false);
  assert.ok(cFwdShift.violations.some((v) => /shift\(-1\)/.test(v.reason)));

  // Positive shift on descending order violates check 1.
  const descShift = trades.assign((r) => ({ next: r.px.shift(1, { by: "sym", orderBy: [desc("ts"), "seq"] }) }));
  assert.equal(descShift.checkCausal().ok, false);

  // cum() on descending order or non-time column violates check 1.
  const descCum = trades.assign((r) => ({ s: r.qty.sum().cum({ by: "sym", orderBy: [desc("ts"), "seq"] }) }));
  assert.equal(descCum.checkCausal().ok, false);
  const priceCum = trades.expect(law.unique("sym", "px"), { assume: true }).assign((r) => ({ s: r.qty.sum().cum({ by: "sym", orderBy: "px" }) }));
  assert.equal(priceCum.checkCausal().ok, false);

  // roll({ rows }) on descending order violates check 1.
  const descRoll = trades.assign((r) => ({ s: r.qty.sum().roll({ rows: 3, by: "sym", orderBy: [desc("ts"), "seq"] }) }));
  assert.equal(descRoll.checkCausal().ok, false);

  // Forward asofJoin violates check 1.
  const fwdAsof = tradesBase.asofJoin(quotesBase, { on: "sym", time: ["ts", "ts"], direction: "forward", tieBreak: "seq" });
  const cFwdAsof = fwdAsof.checkCausal();
  assert.equal(cFwdAsof.ok, false);
  assert.ok(cFwdAsof.violations.some((v) => /forward/i.test(v.reason)));

  // Descending rank / non-time rank under over() violates check 1.
  const descRank = trades.assign({ rk: rank({ orderBy: [desc("px")] }).over({ by: "sym" }) });
  assert.equal(descRank.checkCausal().ok, false);
});

test("§8.2 check 2 [fixture]: joined input's knownAt <= left.asOf, including across joins whose output drops knownAt (#187, #208) and preserving across backward asofJoin (#525)", () => {
  // Backward asofJoin on [known_at, known_at] satisfies right.knownAt <= left.asOf and preserves knownAt (#525).
  const goodAsof = trades.asofJoin(quotes, { on: "sym", time: ["known_at", "known_at"], tieBreak: "seq" });
  assert.deepEqual(goodAsof.roles().roles.knownAt, { column: "known_at" });
  const cGoodAsof = goodAsof.checkCausal();
  assert.equal(cGoodAsof.ok, true);
  assert.ok(cGoodAsof.assumptions.some((a) => a.includes('knownAt: "known_at"')));

  // Multi-hop backward asofJoin keeps knownAt without needing explicit re-declaration or { asOf }.
  const quotes2 = quotesBase.withRoles({ eventTime: "ts", knownAt: { column: "known_at" } });
  const chainedAsof = goodAsof.asofJoin(quotes2, { on: "sym", time: ["known_at", "known_at"], tieBreak: "seq", suffix: "_q2" });
  assert.deepEqual(chainedAsof.roles().roles.knownAt, { column: "known_at" });
  assert.equal(chainedAsof.checkCausal().ok, true);

  // Backward asofJoin matching eventTime ["ts", "ts"] ignores right.knownAt -> drops knownAt and reports violation!
  const badAsof = trades.asofJoin(quotes, { on: "sym", time: ["ts", "ts"], tieBreak: "seq" });
  assert.equal(badAsof.roles().roles.knownAt, undefined);
  const cBadAsof = badAsof.checkCausal();
  assert.equal(cBadAsof.ok, false);
  assert.ok(cBadAsof.violations.some((v) => /right\.knownAt/.test(v.reason)));

  // Regular join enforcing r.known_at <= l.known_at passes (and drops knownAt without knownAt: "later"); without the predicate it fails.
  const goodJoin = trades.join(quotes, { on: "sym", where: (l, r) => r.known_at.le(l.known_at) });
  assert.equal(goodJoin.roles().roles.knownAt, undefined);
  assert.equal(goodJoin.checkCausal().ok, true);

  const badJoin = trades.join(quotes, { on: "sym" });
  const cBadJoin = badJoin.checkCausal();
  assert.equal(cBadJoin.ok, false);
  assert.ok(cBadJoin.violations.some((v) => /right\.knownAt <= left\.asOf/.test(v.reason)));

  // Chained join AFTER first join dropped knownAt (#187, #208): checkCausal still checks the second join!
  const chainedBad = goodJoin.join(quotes2, { on: "sym", suffix: "_q2" });
  assert.equal(chainedBad.checkCausal().ok, false);

  const chainedGood = goodJoin.join(quotes2, { on: "sym", where: (l, r) => r.known_at.le(l.known_at), suffix: "_q2" });
  // Explicit asOf names the left decision time column since goodJoin dropped knownAt (eventTime is still "ts").
  assert.equal(chainedGood.checkCausal({ asOf: "known_at" }).ok, true);
  // Unknown asOf column raises E-NAME.
  assert.equal(code(() => goodJoin.checkCausal({ asOf: "no_such_col" as never })), "E-NAME");
});

test("§8.2 check 3 [fixture]: every de-duplication (latestBy) is bounded by asOf / knownAt", () => {
  // Unbounded latestBy violates check 3.
  const unbounded = quotes.latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  const cUnbounded = unbounded.checkCausal();
  assert.equal(cUnbounded.ok, false);
  assert.ok(cUnbounded.violations.some((v) => /latestBy/.test(v.reason)));

  // Bounded by knownAt <= literal/param before latestBy passes check 3!
  const bounded = quotes
    .filter((r) => r.known_at.le("2026-01-01T12:00:00.000Z"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  const cBounded = bounded.checkCausal();
  assert.equal(cBounded.ok, true);
  assert.ok(cBounded.assumptions.some((a) => a.includes("bounded before latestBy")));

  // Bounded by a required parameter also passes; optional parameter does not guarantee a bound!
  const boundedParam = quotes
    .filter((r) => r.known_at.le(param("cutoff")))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(boundedParam.checkCausal().ok, true);

  const optParam = quotes
    .filter((r) => r.known_at.le(param.optional("cutoff")))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(optParam.checkCausal().ok, false);

  // Source table declared with collapsed knownAt fails check 3 immediately.
  const collapsed = quotesBase.withRoles({ eventTime: "ts", knownAt: { column: "known_at", collapsed: true } });
  assert.equal(collapsed.checkCausal().ok, false);
});

test("§8.2 check 4 [fixture]: a bucket used as a join or as-of key is keyed on its end or knownAt, not its start label", () => {
  const trEvent = tradesBase.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });
  const qtEvent = quotesBase.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });

  // Left-labelled resample bucket (`label: "left"`): bucket column is the START of the bar -> violation when used as key!
  const leftBars = qtEvent.resample("1m", { on: "ts", by: ["sym"], label: "left" }).agg((r) => ({ avg_bid: r.bid.mean() }));
  const badAsof = trEvent.asofJoin(leftBars, { on: "sym", time: ["ts", "ts"], tieBreak: "unique" });
  const cBad = badAsof.checkCausal();
  assert.equal(cBad.ok, false);
  assert.ok(cBad.violations.some((v) => /left-labelled bucket/.test(v.reason)));

  // Right-labelled resample bucket (`label: "right"`): bucket column IS the bucket end & knownAt -> causal!
  const rightBars = qtEvent.resample("1m", { on: "ts", by: ["sym"], label: "right" }).agg((r) => ({ avg_bid: r.bid.mean() }));
  const goodAsof = trEvent.asofJoin(rightBars, { on: "sym", time: ["ts", "ts"], tieBreak: "unique" });
  const cGood = goodAsof.checkCausal();
  assert.equal(cGood.ok, true);
  assert.ok(cGood.assumptions.some((a) => a.includes('validInterval: "ts" (right, 1m)')));

  // Explicit [start, end] validInterval: keying on start fails, keying on end passes.
  const intervals = tableRef("market", "bars", { sym: t.String, bar_start: t.DateTime64(3, "UTC"), bar_end: t.DateTime64(3, "UTC"), vwap: t.Float64 })
    .withRoles({ validInterval: ["bar_start", "bar_end"], knownAt: { column: "bar_end" } });
  assert.equal(trEvent.asofJoin(intervals, { on: "sym", time: ["ts", "bar_start"], tieBreak: "unique" }).checkCausal().ok, false);
  assert.equal(trEvent.asofJoin(intervals, { on: "sym", time: ["ts", "bar_end"], tieBreak: "unique" }).checkCausal().ok, true);
});

test("§8.2 check 5 [fixture]: no whole-sample aggregate feeds a row-level output", () => {
  // over() with a reduction computes across the entire partition including future rows -> violation!
  const overMean = trades.assign((r) => ({ avg_px: r.px.mean().over({ by: "sym" }) }));
  const cOver = overMean.checkCausal();
  assert.equal(cOver.ok, false);
  assert.ok(cOver.violations.some((v) => /over\(\) feeds a whole-partition aggregate/.test(v.reason)));

  // Joining a whole-sample groupBy aggregate back onto a row-level frame -> violation!
  const stats = trades.groupBy("sym").agg((r) => ({ global_mean: r.px.mean() }));
  const joinedStats = trades.join(stats, { on: "sym" });
  const cJoined = joinedStats.checkCausal();
  assert.equal(cJoined.ok, false);
  assert.ok(cJoined.violations.some((v) => /whole-sample aggregate/.test(v.reason)));

  // A standalone summary aggregate (not joined to row-level) is NOT a check-5 violation.
  assert.equal(stats.checkCausal().ok, true);

  // Decision 0127: same-timestamp cross-sectional .over({ by }) partitioned on annotated eventTime/knownAt/asOf
  // reads zero future rows under granularity: "time" (both aggregates and arbitrary-order ranks).
  const csSum = trades.assign((r) => ({ share: r.px.div(r.px.sum().over({ by: ["ts"] })) }));
  const cCsSum = csSum.checkCausal();
  assert.equal(cCsSum.ok, true, `same-timestamp over({ by: ['ts'] }) sum must be causal: ${JSON.stringify(cCsSum.violations)}`);
  assert.ok(cCsSum.assumptions.some((a) => a.includes('eventTime: "ts"')));
  assert.equal(csSum.expect(law.causal()).ledger().laws[0]!.verdict, "proved");

  const csKnownAt = trades.assign((r) => ({ total_ka: r.qty.sum().over({ by: ["known_at"] }) }));
  assert.equal(csKnownAt.checkCausal().ok, true);

  const csRank = trades.assign({ rk: rank({ orderBy: [desc("px"), "sym"] }).over({ by: ["ts"] }) });
  assert.equal(csRank.checkCausal().ok, true, "same-timestamp cross-sectional rank(desc(px)).over({ by: ['ts'] }) must be causal");
  assert.equal(csRank.expect(law.causal()).ledger().laws[0]!.verdict, "proved");

  // Cross-sectional .over() on left-labelled resampled bars (same bar grid, zero future bars) is also causal.
  const leftBarsCs = trades
    .resample("1m", { on: "ts", by: ["sym"], label: "left" })
    .agg((r) => ({ close: r.px.last() }))
    .assign((r) => ({ bar_share: r.close.div(r.close.sum().over({ by: ["ts"] })) }));
  assert.equal(leftBarsCs.checkCausal().ok, true, "same-bar cross-sectional over({ by: ['ts'] }) on resampled bars must be causal");

  // Unannotated time column (no eventTime/knownAt/asOf) must NOT certify over({ by: ["ts"] }).
  const unannotatedOver = tradesBase.assign((r) => ({ s: r.px.sum().over({ by: ["ts"] }) }));
  assert.equal(unannotatedOver.checkCausal().ok, false, "unannotated time column cannot certify over({ by })");
  assert.equal(unannotatedOver.checkCausal({ asOf: "ts" }).ok, true, "explicit asOf certifies same-timestamp over({ by })");

  // Under granularity: "sequence", same-timestamp cross-sectional over({ by: ["ts"] }) is still rejected (S17 peers).
  const cCsSeq = csSum.checkCausal({ granularity: "sequence" });
  assert.equal(cCsSeq.ok, false);
  assert.ok(cCsSeq.violations.some((v) => /same-timestamp peers/.test(v.reason)));
  assert.equal(csRank.checkCausal({ granularity: "sequence" }).ok, false);
});

test("§8.2 check 6 [fixture]: granularity 'sequence' rejects time-range frames (roll({ window })) in favour of row frames on a total order", () => {
  const rollingTime = trades.assign((r) => ({ r_sum: r.qty.sum().roll({ window: "5m", on: "ts", by: "sym" }) }));
  // Under granularity "time" (default), time-range roll({ window }) passes!
  assert.equal(rollingTime.checkCausal({ granularity: "time" }).ok, true);
  // Under granularity "sequence", time-range roll({ window }) is rejected (peers included, S17).
  const cSeq = rollingTime.checkCausal({ granularity: "sequence" });
  assert.equal(cSeq.ok, false);
  assert.equal(cSeq.granularity, "sequence");
  assert.ok(cSeq.violations.some((v) => /time-range frame/.test(v.reason)));

  // Row frame roll({ rows }) on total order passes under BOTH "time" and "sequence"!
  const rollingRows = trades.assign((r) => ({ r_sum: r.qty.sum().roll({ rows: 5, by: "sym", orderBy: ["ts", "seq"] }) }));
  assert.equal(rollingRows.checkCausal({ granularity: "sequence" }).ok, true);
});

test("§8.2, §5.5 [fixture]: every opaque node (fn, aggFn, sql, expr with fn) is listed in opaque[] and sets ok: false", () => {
  const withFn = trades.assign((r) => ({ d: fn.toMonday!(r.ts).as(t.Date) }));
  const cFn = withFn.checkCausal();
  assert.equal(cFn.ok, false);
  assert.equal(cFn.violations.length, 0);
  assert.equal(cFn.opaque.length, 1);

  const withAggFn = trades.groupBy("sym").agg((r) => ({ x: aggFn.anyHeavy!(r.px).as(t.Float64) }));
  const cAggFn = withAggFn.checkCausal();
  assert.equal(cAggFn.ok, false);
  assert.equal(cAggFn.opaque.length, 1);

  const withSql = trades.assign((r) => ({ x: sql`${r.px} + 1`.as(t.Float64) }));
  const cSql = withSql.checkCausal();
  assert.equal(cSql.ok, false);
  assert.equal(cSql.opaque.length, 1);

  const withExprFn = trades.assign({ x: expr`fn.toMonday(ts)`.as(t.Date) });
  const cExpr = withExprFn.checkCausal();
  assert.equal(cExpr.ok, false);
  assert.equal(cExpr.opaque.length, 1);
});

test("§8.2, §8.5 [fixture]: inferred roles never satisfy checkCausal or count as assumptions; assumedLag records assumption and emits A-ASSUMED-LAG", () => {
  const snap: CatalogSnapshot = snapshotOf([
    {
      ...table("m", "l", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["px", "Float64"]]),
      roles: { inferred: { eventTime: "ts", entityKeys: ["sym"] }, annotated: {} },
    },
    {
      ...table("m", "r", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["known_at", "DateTime64(3, 'UTC')"], ["bid", "Float64"]]),
      roles: { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: "known_at" } } },
    },
  ]);

  // Left only has INFERRED eventTime: it does NOT satisfy right's annotated knownAt!
  const cat = catalog(snap);
  const inferredJoin = cat.db["m"]!["l"]!.asofJoin(cat.db["m"]!["r"]!, { on: "sym", time: ["ts", "known_at"], tieBreak: "unique" });
  const cInf = inferredJoin.checkCausal();
  assert.equal(cInf.ok, false);
  assert.ok(cInf.violations.some((v) => /no annotated eventTime/.test(v.reason)));

  // Once left's eventTime is ANNOTATED, the same join passes!
  const annCat = cat.annotate([{ database: "m", table: "l", roles: { eventTime: "ts" } as Roles }]);
  const annJoin = annCat.db["m"]!["l"]!.asofJoin(annCat.db["m"]!["r"]!, { on: "sym", time: ["ts", "known_at"], tieBreak: "unique" });
  assert.equal(annJoin.checkCausal().ok, true);

  // assumedLag: with lag 5m, join enforcing r.ts + 5m <= l.ts passes with assumedLag recorded and emits A-ASSUMED-LAG under law.causal().
  const laggedR = quotesBase.withRoles({ eventTime: "ts", assumedLag: { kind: "fixed", ns: "300000000000" } });
  const tr = tradesBase.withRoles({ eventTime: "ts" });
  assert.equal(tr.asofJoin(laggedR, { on: "sym", time: ["ts", "ts"], tieBreak: "unique" }).checkCausal().ok, false);
  const lagBounded = tr.join(laggedR, { on: "sym", where: (l, r) => r.ts.plus("5m").le(l.ts) }).expect(law.causal());
  const cLag = lagBounded.checkCausal();
  assert.equal(cLag.ok, true);
  assert.ok(cLag.assumptions.some((a) => a.includes("assumedLag: 5m")));
  assert.ok(lagBounded.advise().some((n) => n.code === "A-ASSUMED-LAG"), "law.causal() resting on assumedLag raises A-ASSUMED-LAG");
});

test("§8.3 [fixture]: law.causal() is proved when checkCausal passes, refuses E-LAW on violation or opaque node, allows { assume: true }, and agrees on loaded plans", () => {
  const okChain = trades.assign((r) => ({ total: r.qty.sum().cum({ by: "sym", orderBy: ["ts", "seq"] }) })).expect(law.causal());
  assert.equal(okChain.ledger().laws[0]!.verdict, "proved");
  assert.equal(okChain.sql().checks.length, 0);

  // Loaded plan via catalog.frame() proves identically.
  const loaded = loadPlan(JSON.parse(JSON.stringify(okChain.toIR())), { mode: "safe" });
  const snap: CatalogSnapshot = snapshotOf([
    table("market", "trades", [
      ["sym", "String"],
      ["ts", "DateTime64(3, 'UTC')"],
      ["known_at", "DateTime64(3, 'UTC')"],
      ["seq", "UInt64"],
      ["px", "Float64"],
      ["qty", "UInt32"],
    ]),
  ]);
  const fromPlan = catalog(snap).frame(loaded);
  assert.equal(fromPlan.checkCausal().ok, true);
  assert.equal(fromPlan.ledger().laws[0]!.verdict, "proved");

  // Violation refuses E-LAW (including under { check: true }); { assume: true } records assumed in ledger.
  const rollingTime = trades.assign((r) => ({ r_sum: r.qty.sum().roll({ window: "5m", on: "ts", by: "sym" }) }));
  assert.equal(code(() => rollingTime.expect(law.causal({ granularity: "sequence" })).sql()), "E-LAW");
  assert.equal(code(() => rollingTime.expect(law.causal({ granularity: "sequence" }), { check: true }).sql()), "E-LAW");
  const assumed = rollingTime.expect(law.causal({ granularity: "sequence" }), { assume: true });
  assert.equal(assumed.ledger().laws[0]!.verdict, "assumed");
  assert.ok(assumed.ledger().entries.some((e) => e.source === "law" && e.what === 'causal("sequence")'));
  assert.equal(code(() => assumed.sql()), "no error");

  // Opaque node (sql fragment and fn.*) also refuses law.causal() with E-LAW.
  const opaqueSql = trades.assign((r) => ({ x: sql`${r.px} + 1`.as(t.Float64) }));
  assert.equal(code(() => opaqueSql.expect(law.causal()).sql()), "E-LAW");
  const opaqueFn = trades.assign((r) => ({ d: fn.toMonday!(r.ts).as(t.Date) }));
  assert.equal(code(() => opaqueFn.expect(law.causal()).ledger()), "E-LAW");
});

test("§8.2 [fixture]: dogfood report checks causality on its own time-dependent questions", () => {
  const checked = causalChecks();
  const byId = new Map(checked.map((c) => [c.id, c]));
  assert.equal(byId.get("ci-time-to-date")?.cert.ok, true);
  assert.equal(byId.get("ci-last-three")?.cert.ok, true);
  assert.equal(byId.get("ci-trend")?.cert.ok, true);
  assert.equal(byId.get("merge-ci")?.cert.ok, true);
  // slow-days uses mean().over() (check 5), ci-latest uses unbounded latestBy() (check 3), opened-weeks uses fn.toMonday (opaque).
  assert.equal(byId.get("slow-days")?.cert.ok, false);
  assert.equal(byId.get("ci-latest")?.cert.ok, false);
  assert.equal(byId.get("opened-weeks")?.cert.ok, false);
  assert.ok((byId.get("opened-weeks")?.cert.opaque.length ?? 0) > 0);
});

test("§8.2, §8.3, L15 [fixture]: allowLookahead exempts intentional hindsight columns while catching leakage into non-exempt columns via taint propagation (decision 0099)", () => {
  // Counterfactual analysis: causal features (ma5, signal) alongside intentional oracle/regret columns.
  const counterfactual = trades
    .assign((r) => ({
      ma5: r.px.mean().roll({ rows: 5, by: "sym", orderBy: ["ts", "seq"] }),
      nextPx: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }),
      bestFuturePx: r.px.max().over({ by: "sym" }),
    }))
    .assign((r) => ({
      signal: r.px.gt(r.ma5),
      optimalAction: r.nextPx.gt(r.px),
      regret: r.nextPx.sub(r.px),
    }));

  // Without allowLookahead, checkCausal fails and law.causal refuses E-LAW with allowLookahead suggestion.
  assert.equal(counterfactual.checkCausal().ok, false);
  assert.throws(
    () => counterfactual.expect(law.causal()).sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-LAW" && /allowLookahead/.test(err.suggestion ?? ""),
  );

  // Listing all hindsight columns passes checkCausal and records canonically sorted allowLookahead in assumptions.
  const cert = counterfactual.checkCausal({ allowLookahead: ["regret", "nextPx", "bestFuturePx", "optimalAction"] });
  assert.equal(cert.ok, true);
  assert.equal(cert.violations.length, 0);
  assert.ok(cert.assumptions.includes('allowLookahead: ["bestFuturePx", "nextPx", "optimalAction", "regret"]'));

  // Missing any derived hindsight column fails with an explicit taint violation naming the leaking column.
  const missingDerived = counterfactual.checkCausal({ allowLookahead: ["nextPx", "bestFuturePx", "optimalAction"] });
  assert.equal(missingDerived.ok, false);
  assert.ok(missingDerived.violations.some((v) => /Column "regret" \(not in allowLookahead\) depends on look-ahead column "nextPx"/.test(v.reason)));

  // Accidental leakage from nextPx into a non-exempt decision column (`signal`) is caught immediately.
  const leakySignal = trades
    .assign((r) => ({
      ma5: r.px.mean().roll({ rows: 5, by: "sym", orderBy: ["ts", "seq"] }),
      nextPx: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }),
    }))
    .assign((r) => ({
      signal: r.nextPx.gt(r.ma5),
      regret: r.nextPx.sub(r.px),
    }));
  const leakyCert = leakySignal.checkCausal({ allowLookahead: ["nextPx", "regret"] });
  assert.equal(leakyCert.ok, false);
  assert.ok(leakyCert.violations.some((v) => /Column "signal" \(not in allowLookahead\) depends on look-ahead column "nextPx"/.test(v.reason)));
  assert.equal(code(() => leakySignal.expect(law.causal({ allowLookahead: ["nextPx", "regret"] })).sql()), "E-LAW");

  // Multi-hop taint chain still catches leakage even when intermediate columns are dropped.
  const multiHop = trades
    .assign((r) => ({ nextPx: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }) }))
    .assign((r) => ({ mid: r.nextPx.add(1) }))
    .assign((r) => ({ signal: r.mid.mul(2), regret: r.nextPx.sub(r.px) }))
    .select("sym", "ts", "px", "signal", "regret");
  const multiCert = multiHop.checkCausal({ allowLookahead: ["regret"] });
  assert.equal(multiCert.ok, false);
  assert.ok(multiCert.violations.some((v) => /Column "signal" \(not in allowLookahead\) depends on look-ahead column "mid"/.test(v.reason)));

  // Dropping intermediate look-ahead column (`nextPx`) when only exempt `regret` depends on it passes cleanly.
  const droppedIntermediate = counterfactual.select("sym", "ts", "px", "ma5", "signal", "regret");
  assert.equal(droppedIntermediate.checkCausal({ allowLookahead: ["regret"] }).ok, true);

  // Overwriting a tainted column cleanly clears its taint; rename preserves taint under the new name.
  const overwritten = trades
    .assign((r) => ({ x: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }) }))
    .assign((r) => ({ x: r.px.add(1) }));
  assert.equal(overwritten.checkCausal().ok, true);

  const renamed = trades
    .assign((r) => ({ nextPx: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }) }))
    .rename({ nextPx: "futurePx" });
  assert.equal(renamed.checkCausal({ allowLookahead: ["futurePx"] }).ok, true);
  assert.equal(renamed.checkCausal().ok, false);

  // law.causal({ allowLookahead }) proves, sorts canonically for L15 planHash equality, audits in ledger(), and round-trips IR/source.
  const lawA = counterfactual.expect(law.causal({ allowLookahead: ["regret", "nextPx", "bestFuturePx", "optimalAction"] }));
  const lawB = counterfactual.expect(law.causal({ allowLookahead: ["bestFuturePx", "nextPx", "optimalAction", "regret"] }));
  assert.equal(lawA.sql().planHash, lawB.sql().planHash);
  const led = lawA.ledger();
  assert.deepEqual(led.laws, [
    {
      law: { kind: "causal", granularity: "time", allowLookahead: ["bestFuturePx", "nextPx", "optimalAction", "regret"] },
      verdict: "proved",
    },
  ]);
  assert.ok(
    led.entries.some((e) => e.verdict === "assumed" && e.source === "law" && e.what.includes('allowLookahead: ["bestFuturePx", "nextPx", "optimalAction", "regret"]')),
    "ledger records allowLookahead exemption as an assumed entry",
  );

  // Canonical IR + canonical source round-trip preserves proof and ledger on catalog.frame().
  const irJson = JSON.stringify(lawA.toIR());
  const srcText = toSource(lawA.toIR());
  assert.deepEqual(parseSource(srcText, { mode: "safe" }), loadPlan(irJson, { mode: "safe" }));
  const snap: CatalogSnapshot = snapshotOf([
    table("market", "trades", [
      ["sym", "String"],
      ["ts", "DateTime64(3, 'UTC')"],
      ["known_at", "DateTime64(3, 'UTC')"],
      ["seq", "UInt64"],
      ["px", "Float64"],
      ["qty", "UInt32"],
    ]),
  ]);
  const fromPlan = catalog(snap).frame(loadPlan(irJson, { mode: "safe" }));
  assert.deepEqual(fromPlan.ledger(), led);
});

test("§8.2 [fixture]: allowLookahead works across causal aggregations and left-preserving joins, and refuses row-selecting/partitioning leakage (decision 0099)", () => {
  // Aggregated backtest: causal group keys + exempt hindsight summary measures (including tainted agg.where).
  const backtest = trades
    .assign((r) => ({
      signal: r.px.gt(r.px.mean().roll({ rows: 5, by: "sym", orderBy: ["ts", "seq"] })),
      nextPx: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }),
    }))
    .groupBy(["sym", "signal"])
    .agg((r) => ({
      n: count(),
      avgNextPx: r.nextPx.mean(),
      avgRegret: r.nextPx.sub(r.px).mean(),
      winningEntryPx: r.px.mean().where(r.nextPx.gt(r.px)),
    }));
  assert.equal(backtest.checkCausal({ allowLookahead: ["avgNextPx", "avgRegret", "winningEntryPx"] }).ok, true);
  assert.equal(backtest.checkCausal({ allowLookahead: ["avgNextPx", "avgRegret"] }).ok, false);
  assert.equal(backtest.expect(law.causal({ allowLookahead: ["avgNextPx", "avgRegret", "winningEntryPx"] })).ledger().laws[0]!.verdict, "proved");

  // Grouping by a tainted column affects every group & measure -> refused even with allowLookahead (needs whole-frame { assume: true }).
  const badGroup = trades
    .assign((r) => ({ futureUp: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }).gt(r.px) }))
    .groupBy(["sym", "futureUp"])
    .agg((r) => ({ avgPx: r.px.mean() }));
  const cBadGroup = badGroup.checkCausal({ allowLookahead: ["futureUp", "avgPx"] });
  assert.equal(cBadGroup.ok, false);
  assert.ok(cBadGroup.violations.some((v) => /groupBy\(\) key "futureUp" depends on look-ahead/.test(v.reason)));
  assert.equal(badGroup.expect(law.causal(), { assume: true }).ledger().laws[0]!.verdict, "assumed");

  // Filtering, distinct, limit after sorting by tainted column, and limitBy on tainted column cannot be column-exempted.
  const withNext = trades
    .assign((r) => ({ nextPx: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }) }))
    .assign((r) => ({ regret: r.nextPx.sub(r.px) }));

  const filtered = withNext.filter((r) => r.regret.gt(0));
  const cFilt = filtered.checkCausal({ allowLookahead: ["nextPx", "regret"] });
  assert.equal(cFilt.ok, false);
  assert.ok(cFilt.violations.some((v) => /filter\(\) depends on look-ahead column "regret"/.test(v.reason)));

  const deduped = withNext.distinct();
  assert.equal(deduped.checkCausal({ allowLookahead: ["nextPx", "regret"] }).ok, false);

  // Pure display sortBy(desc("regret")) without limit passes when regret is allowed; adding limit() selects rows by future value -> rejected!
  assert.equal(withNext.sortBy(desc("regret")).checkCausal({ allowLookahead: ["nextPx", "regret"] }).ok, true);
  assert.equal(withNext.sortBy(desc("ts")).limit(10).checkCausal({ allowLookahead: ["nextPx", "regret"] }).ok, true);
  const topRegret = withNext.sortBy(desc("regret")).limit(10);
  const cTop = topRegret.checkCausal({ allowLookahead: ["nextPx", "regret"] });
  assert.equal(cTop.ok, false);
  assert.ok(cTop.violations.some((v) => /limit\(\) after sorting by look-ahead column "regret"/.test(v.reason)));

  // Left forward asofJoin (markout analysis) taints only added right columns; inner forward asofJoin drops rows -> rejected!
  const markout = trades
    .assign((r) => ({ ma5: r.px.mean().roll({ rows: 5, by: "sym", orderBy: ["ts", "seq"] }) }))
    .asofJoin(quotes, {
      how: "left",
      on: "sym",
      time: ["ts", "ts"],
      direction: "forward",
      tolerance: "5m",
      tieBreak: "seq",
      suffix: "_fwd",
    })
    .assign((r) => ({ markout: r.bid.sub(r.px) }))
    .select("sym", "ts", "px", "ma5", "markout");
  assert.equal(markout.checkCausal({ allowLookahead: ["markout"] }).ok, true);
  assert.equal(markout.checkCausal().ok, false);

  const innerFwd = trades
    .asofJoin(quotes, { how: "inner", on: "sym", time: ["ts", "ts"], direction: "forward", tieBreak: "seq", suffix: "_fwd" })
    .select("sym", "ts", "px", "bid");
  assert.equal(innerFwd.checkCausal({ allowLookahead: ["bid"] }).ok, false);

  // Left unique whole-sample benchmark join taints only added right columns; inner join is rejected!
  const bench = trades.groupBy("sym").agg((r) => ({ periodHigh: r.px.max() }));
  const leftBench = trades
    .join(bench, { how: "left", on: "sym" })
    .assign((r) => ({ missedUpside: r.periodHigh.sub(r.px) }));
  assert.equal(leftBench.checkCausal({ allowLookahead: ["periodHigh", "missedUpside"] }).ok, true);
  assert.equal(leftBench.checkCausal({ allowLookahead: ["periodHigh"] }).ok, false);

  const innerBench = trades.join(bench, { how: "inner", on: "sym" });
  assert.equal(innerBench.checkCausal({ allowLookahead: ["periodHigh"] }).ok, false);

  // Left asofJoin ignoring right.knownAt (restated vs as-reported) taints only right columns.
  const restated = trades
    .asofJoin(quotes, { how: "left", on: "sym", time: ["ts", "ts"], tieBreak: "seq", suffix: "_q" })
    .select("sym", "ts", "px", "bid");
  assert.equal(restated.checkCausal({ allowLookahead: ["bid"] }).ok, true);
  assert.equal(restated.checkCausal().ok, false);

  // Opaque nodes (fn.*, sql) inside an allowLookahead column still report opaque[] and set ok: false.
  const opaqueInAllowed = trades.assign((r) => ({ nextDay: fn.toMonday!(r.ts).as(t.Date) }));
  const cOpaque = opaqueInAllowed.checkCausal({ allowLookahead: ["nextDay"] });
  assert.equal(cOpaque.ok, false);
  assert.equal(cOpaque.opaque.length, 1);
});

test("§8.2, §8.3 [fixture]: allowLookahead validates column names, rejects duplicates/non-arrays, normalizes empty list, and enforces canonical IR in loadPlan", () => {
  assert.equal(code(() => trades.checkCausal({ allowLookahead: ["no_such_col" as never] })), "E-NAME");
  assert.equal(code(() => trades.expect(law.causal({ allowLookahead: ["no_such_col" as never] }))), "E-NAME");
  assert.equal(code(() => trades.checkCausal({ allowLookahead: ["px", "px"] })), "E-DUPCOL");
  assert.equal(code(() => law.causal({ allowLookahead: ["px", "px"] })), "E-DUPCOL");
  assert.equal(code(() => trades.checkCausal({ allowLookahead: "px" as never })), "E-TYPE");
  assert.equal(code(() => law.causal({ allowLookahead: "px" as never })), "E-TYPE");

  // Empty allowLookahead normalizes to omitted (single canonical IR spelling, L15).
  assert.equal(trades.expect(law.causal({ allowLookahead: [] })).sql().planHash, trades.expect(law.causal()).sql().planHash);

  // loadPlan rejects empty, unsorted, or duplicate allowLookahead arrays in serialized IR.
  const baseIr = JSON.parse(JSON.stringify(trades.expect(law.causal({ allowLookahead: ["px", "qty"] })).toIR())) as {
    irVersion: string;
    root: { laws: { law: { allowLookahead?: string[] } }[] };
  };
  for (const bad of [[], ["qty", "px"], ["px", "px"]]) {
    const mutated = JSON.parse(JSON.stringify(baseIr));
    mutated.root.laws[0].law.allowLookahead = bad;
    assert.equal(code(() => loadPlan(mutated, { mode: "safe" })), "E-IR");
  }
});

test("R2, §8.1, §8.2 [fixture]: explode() propagates causal taint and checkCausal() detects lookahead windows inside filter() and sortBy() (decision 0139)", () => {
  // 1. Causal window inside filter() (backward/running or partition rowNumber on eventTime) vs lookahead window inside filter() and sortBy().
  const lookaheadFilter = trades.filter((r) => r.px.mean().over({ by: r.sym }).gt(100));
  const cFilter = lookaheadFilter.checkCausal();
  assert.equal(cFilter.ok, false, "unbounded partition window in filter() reads future rows");
  assert.ok(cFilter.violations.length >= 1, JSON.stringify(cFilter.violations));

  const lookaheadShiftFilter = trades.filter((r) => r.px.shift(-1, { by: r.sym, orderBy: ["ts", "seq"] }).gt(100));
  const cShiftFilter = lookaheadShiftFilter.checkCausal();
  assert.equal(cShiftFilter.ok, false, "negative shift in filter() reads future rows");
  assert.ok(cShiftFilter.violations.length >= 1);

  const causalShiftFilter = trades.filter((r) => r.px.shift(1, { by: r.sym, orderBy: ["ts", "seq"] }).gt(100));
  assert.equal(causalShiftFilter.checkCausal().ok, true, "positive lag shift in filter() is causal");

  const lookaheadSort = trades.sortBy((r) => desc(r.px.sum().over({ by: r.sym })));
  const cSort = lookaheadSort.checkCausal();
  assert.equal(cSort.ok, false, "unbounded partition window in sortBy() reads future rows");
  assert.ok(cSort.violations.length >= 1);

  // 2. explode() preserves causal cleanliness on non-tainted arrays, drops uniqueness roles, and propagates taint from tainted array columns.
  const tagged = tableRef("market", "tagged_c3", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    px: t.Float64,
    tags: t.Array(t.String),
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq" });

  const explodedClean = tagged.explode("tags", { as: "tag" });
  assert.equal(explodedClean.checkCausal().ok, true);
  assert.equal(explodedClean.roles().roles.tieBreakSeq, undefined, "explode drops tieBreakSeq uniqueness role");

  const taintedExplode = tagged
    .assign((r) => ({ futTags: r.tags.shift(-1, { by: r.sym, orderBy: ["ts", "seq"] }) }))
    .explode("futTags", { as: "ft" });
  assert.equal(taintedExplode.checkCausal().ok, false, "explode of lookahead-tainted array stays non-causal");
});

test("R2, §8.2 [fixture]: checkCausal inspects subquery() subplans and flags whole-sample leakage (#495)", () => {
  const tCausal = tradesBase.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "known_at" } });
  const leakFilter = tCausal.filter((r) => r.px.gt(subquery(tCausal.agg((x) => ({ m: x.px.mean() })))));
  const res = leakFilter.checkCausal();
  assert.equal(res.ok, false);
  assert.ok(res.violations.length >= 1, JSON.stringify(res.violations));
});

test("L11, L15 [fixture]: (§8.2, §8.3, decision 0159) dual-clock checkCausal() and law.causal() enforce strict vs allowBackfill vintagePolicy, recordedAsOf, collapsed snapshots, and audited ledger assumptions", async () => {
  const { seal } = await import("../src/seal.ts");
  const { lit } = await import("../src/index.ts");

  const dcLeft = tableRef("market", "dc_causal_l", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    known_at: t.DateTime64(3, "UTC"),
    rec_at: t.DateTime64(3, "UTC"),
    decision_rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    px: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "known_at" },
    recordedAt: { column: "rec_at" },
  });

  const dcRight = tableRef("market", "dc_causal_r", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_known: t.DateTime64(3, "UTC"),
    r_rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    bid: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "r_known" },
    recordedAt: { column: "r_rec" },
  });

  // 1. Under "strict" (default), bounding knownAt alone is NOT enough when right also declares recordedAt:
  //    join bounding r_known <= known_at (but not r_rec <= rec_at) fails "strict".
  const knownOnlyJoin = dcLeft.join(dcRight, {
    on: "sym",
    how: "left",
    where: (l, r) => r.r_known.le(l.known_at),
    suffix: "_q",
  });
  const cKnownOnly = knownOnlyJoin.checkCausal();
  assert.equal(cKnownOnly.ok, false);
  assert.ok(cKnownOnly.violations.some((v) => /right\.recordedAt.*<= left\.recordedAsOf/i.test(v.reason)));

  // Bounding BOTH r_known <= known_at AND r_rec <= rec_at in join({ where }) satisfies "strict".
  const bothJoin = dcLeft.join(dcRight, {
    on: "sym",
    how: "left",
    where: (l, r) => [r.r_known.le(l.known_at), r.r_rec.le(l.rec_at)],
    suffix: "_q",
  });
  assert.equal(bothJoin.checkCausal().ok, true);

  // Explicit recordedAsOf overrides the comparison target on left: r_rec <= decision_rec passes strict.
  const explicitRecJoin = dcLeft.join(dcRight, {
    on: "sym",
    how: "left",
    where: (l, r) => [r.r_known.le(l.known_at), r.r_rec.le(l.decision_rec)],
    suffix: "_q",
  });
  assert.equal(explicitRecJoin.checkCausal().ok, false);
  assert.equal(explicitRecJoin.checkCausal({ recordedAsOf: "decision_rec" }).ok, true);
  assert.equal(explicitRecJoin.expect(law.causal({ recordedAsOf: "decision_rec" })).ledger().laws[0]!.verdict, "proved");

  // 2. asofJoin(): pair recordedAt, cutoff recordedAt, backward time on recordedAt, and wrong-left/optional-cutoff refusals.
  assert.equal(dcLeft.asofJoin(dcRight, { on: "sym", time: ["known_at", "r_known"], tieBreak: "seq", suffix: "_q" }).checkCausal().ok, false);
  const asofPair = dcLeft.asofJoin(dcRight, {
    on: "sym",
    time: ["known_at", "r_known"],
    tieBreak: "seq",
    recordedAt: ["rec_at", "r_rec"],
    suffix: "_q",
  });
  const cAsofPair = asofPair.checkCausal();
  assert.equal(cAsofPair.ok, true);
  assert.ok(cAsofPair.assumptions.some((a) => a.includes('recordedAt: "r_rec" <= "rec_at" (guarded by asofJoin)')));

  const asofCutoff = dcLeft.asofJoin(dcRight, {
    on: "sym",
    time: ["known_at", "r_known"],
    tieBreak: "seq",
    recordedAt: { right: "r_rec", cutoff: lit("2026-01-01T12:00:00Z", t.DateTime64(3, "UTC")), allowExact: true },
    suffix: "_q",
  });
  assert.equal(asofCutoff.checkCausal().ok, true);
  assert.ok(asofCutoff.checkCausal().assumptions.some((a) => a.includes("bounded by asofJoin cutoff")));

  // Backward asofJoin where `time` itself aligns left rec_at and right r_rec also guards r_rec <= rec_at when r_known is absent.
  const dcRightRecOnly = tableRef("market", "dc_causal_rec_only", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    r_rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    bid: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", recordedAt: { column: "r_rec" } });
  assert.equal(
    dcLeft.asofJoin(dcRightRecOnly, { on: "sym", time: ["rec_at", "r_rec"], direction: "backward", tieBreak: "seq", suffix: "_q" }).checkCausal().ok,
    true,
  );

  // Wrong left recordedAt column fails under strict default, passes when recordedAsOf matches it.
  const wrongRecLeft = dcLeft.asofJoin(dcRight, {
    on: "sym",
    time: ["known_at", "r_known"],
    tieBreak: "seq",
    recordedAt: ["ts", "r_rec"],
    suffix: "_q",
  });
  assert.equal(wrongRecLeft.checkCausal().ok, false);
  assert.equal(wrongRecLeft.checkCausal({ recordedAsOf: "ts" }).ok, true);

  const { param } = await import("../src/index.ts");
  assert.throws(
    () => dcLeft.asofJoin(dcRight, { on: "sym", time: ["ts", "r_known"], tieBreak: "seq", recordedAt: { right: "r_rec", cutoff: param.optional("c") as never, allowExact: true }, suffix: "_q" }),
    { code: "E-PARAM" },
  );
  assert.equal(
    dcLeft.asofJoin(dcRight, { on: "sym", time: ["known_at", "r_known"], tieBreak: "seq", recordedAt: { right: "r_rec", cutoff: param("c", t.DateTime64(3, "UTC")), allowExact: true }, suffix: "_q" }).checkCausal().ok,
    true,
  );

  // 3. Collapsed recordedAt on scan, latestBy, FINAL, withRoles, and union fails "strict" and passes "allowBackfill".
  const snapCollapsed: CatalogSnapshot = snapshotOf([
    {
      ...table("market", "dc_snap", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["known_at", "DateTime64(3, 'UTC')"], ["rec_at", "DateTime64(3, 'UTC')"], ["px", "Float64"]]),
      roles: { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: "known_at" }, recordedAt: { column: "rec_at", collapsed: true } } },
    },
    {
      ...table("market", "dc_snap_rec", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["rec_at", "DateTime64(3, 'UTC')"], ["px", "Float64"]]),
      roles: { inferred: {}, annotated: { eventTime: "ts", recordedAt: { column: "rec_at" } } },
    },
  ]);
  const catCollapsed = catalog(snapCollapsed);
  const collapsedScan = catCollapsed.db["market"]!["dc_snap"]!;
  assert.equal(collapsedScan.checkCausal().ok, false);
  assert.equal(collapsedScan.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);

  const latestUnboundedRec = dcLeft.filter((r) => r.known_at.le("2026-01-01T00:00:00Z")).latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(latestUnboundedRec.checkCausal().ok, false);
  assert.equal(latestUnboundedRec.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);

  const latestBoundedBoth = dcLeft.filter((r) => r.known_at.le("2026-01-01T00:00:00Z").and(r.rec_at.le("2026-01-01T00:00:00Z"))).latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(latestBoundedBoth.checkCausal().ok, true);

  const recOnlyFinal = catCollapsed.db["market"]!["dc_snap_rec"]!.final();
  assert.equal(recOnlyFinal.checkCausal().ok, false);
  assert.equal(recOnlyFinal.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);
  assert.equal(collapsedScan.final().checkCausal({ vintagePolicy: "allowBackfill" }).ok, false, "FINAL also collapses knownAt");
  assert.equal(dcLeft.withRoles({ recordedAt: { column: "rec_at", collapsed: true } }).checkCausal().ok, false);

  // 4. allowBackfill STILL enforces knownAt <= asOf (never waives knownAt look-ahead or collapsed knownAt!),
  //    while auditing recordedAt backfill in both CausalCertificate.assumptions and frame.ledger() (source: "vintagePolicy").
  const brokenKnownOkRec = dcLeft.asofJoin(dcRight, {
    on: "sym",
    time: ["ts", "ts"],
    tieBreak: "seq",
    recordedAt: ["rec_at", "r_rec"],
    suffix: "_q",
  });
  assert.equal(brokenKnownOkRec.checkCausal({ vintagePolicy: "allowBackfill" }).ok, false, "allowBackfill never excuses knownAt leakage");
  assert.equal(dcLeft.withRoles({ knownAt: { column: "known_at", collapsed: true } }).checkCausal({ vintagePolicy: "allowBackfill" }).ok, false);

  const backfill = knownOnlyJoin.expect(law.causal({ vintagePolicy: "allowBackfill" }));
  const certBackfill = knownOnlyJoin.checkCausal({ vintagePolicy: "allowBackfill" });
  assert.equal(certBackfill.ok, true);
  assert.ok(certBackfill.assumptions.some((a) => /vintagePolicy: "allowBackfill"/.test(a)));
  assert.ok(certBackfill.assumptions.some((a) => /backfill permitted by vintagePolicy "allowBackfill"/.test(a)));

  const ledger = backfill.ledger();
  assert.equal(ledger.laws[0]!.verdict, "proved");
  assert.ok(ledger.entries.some((e) => e.verdict === "assumed" && e.source === "vintagePolicy" && /allows historical backfill/.test(e.what)));

  // Loaded plan via catalog.frame() + seal() preserve vintagePolicy ledger audit entry identically (L11, L15).
  const snapPair: CatalogSnapshot = snapshotOf([
    {
      ...table("market", "dc_causal_l", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["known_at", "DateTime64(3, 'UTC')"], ["rec_at", "DateTime64(3, 'UTC')"], ["decision_rec", "DateTime64(3, 'UTC')"], ["seq", "UInt64"], ["px", "Float64"]]),
      roles: { inferred: {}, annotated: { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "known_at" }, recordedAt: { column: "rec_at" } } },
    },
    {
      ...table("market", "dc_causal_r", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["r_known", "DateTime64(3, 'UTC')"], ["r_rec", "DateTime64(3, 'UTC')"], ["seq", "UInt64"], ["bid", "Float64"]]),
      roles: { inferred: {}, annotated: { entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "r_known" }, recordedAt: { column: "r_rec" } } },
    },
  ]);
  const reloaded = catalog(snapPair).frame(loadPlan(JSON.parse(JSON.stringify(backfill.toIR())), { mode: "safe" }));
  assert.deepEqual(reloaded.checkCausal({ vintagePolicy: "allowBackfill" }), backfill.checkCausal({ vintagePolicy: "allowBackfill" }));
  assert.deepEqual(reloaded.ledger(), ledger);
  const sealed = seal({ backfillQ: backfill as never }, { target: "endpoints" });
  const sealedEntry = sealed.manifest.queries[0]!;
  assert.ok(sealedEntry.governance!.ledger.entries.some((e) => e.source === "vintagePolicy" && e.verdict === "assumed"));

  // 5. Validation & canonical omission of default vintagePolicy: "strict".
  assert.equal(code(() => dcLeft.checkCausal({ recordedAsOf: "no_such" as never })), "E-NAME");
  assert.equal(code(() => dcLeft.checkCausal({ recordedAsOf: "px" })), "E-TYPE");
  assert.equal(code(() => dcLeft.expect(law.causal({ recordedAsOf: "px" }))), "E-TYPE");
  assert.equal(dcLeft.expect(law.causal({ vintagePolicy: "strict" })).sql().planHash, dcLeft.expect(law.causal()).sql().planHash);
  const taintedAsOf = dcLeft.assign((r) => ({ futRec: r.rec_at.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }) })).checkCausal({ recordedAsOf: "futRec" });
  assert.equal(taintedAsOf.ok, false);
  assert.ok(taintedAsOf.violations.some((v) => /recordedAsOf column "futRec"/.test(v.reason)));
});

test("R2, §8.2 [fixture]: argMax/argMin are causally transparent in groupBy, roll/cum, and unbounded over() (#511)", () => {
  const tCausal = tradesBase.withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "known_at" } });

  // Group aggregation, cum(), and backward roll() are causal and non-opaque.
  const grp = tCausal.groupBy(["sym", "ts"]).agg((r) => ({ mx: r.px.argMax(r.seq), mn: r.px.argMin([r.ts, r.seq]) }));
  assert.equal(grp.checkCausal().ok, true);
  assert.equal(grp.checkCausal().opaque.length, 0);

  const running = tCausal.assign((r) => ({
    mx: r.px.argMax(r.seq).cum({ by: r.sym, orderBy: ["ts", "seq"] }),
    mn: r.px.argMin([r.ts, r.seq]).roll({ by: r.sym, on: r.ts, window: "1h" }),
  }));
  assert.equal(running.checkCausal().ok, true);
  assert.equal(running.checkCausal().opaque.length, 0);

  // Unbounded partition .over() leaks future observations even through argMax/argMin.
  const lookahead = tCausal.assign((r) => ({ mx: r.px.argMax(r.seq).over({ by: r.sym }) }));
  const leakRes = lookahead.checkCausal();
  assert.equal(leakRes.ok, false);
  assert.equal(leakRes.opaque.length, 0);
  assert.ok(leakRes.violations.length >= 1);
});

test("L11, L12, L15, S20 [fixture]: filter-before-withRoles, multi-hop bitemporal asofJoin clock preservation, and safe temporal casts in where/filter pass checkCausal() and law.causal() (#525)", () => {
  const rawTrades = tableRef("m", "raw_t", {
    sym: t.String,
    seq: t.UInt64,
    ts: t.DateTime64(3, "UTC"),
    ka_ts: t.DateTime("UTC"),
    rec_ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
  });
  const quotes3 = tableRef("m", "q3", {
    sym: t.String,
    seq: t.UInt64,
    ts: t.DateTime("UTC"),
    q_ka: t.DateTime("UTC"),
    q_rec: t.DateTime("UTC"),
    bid: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "q_ka" }, recordedAt: { column: "q_rec" } });
  const quotes6 = tableRef("m", "q6", {
    sym: t.String,
    seq: t.UInt64,
    ts: t.DateTime64(6, "UTC"),
    q2_ka: t.DateTime64(6, "UTC"),
    q2_rec: t.DateTime64(6, "UTC"),
    ask: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "q2_ka" }, recordedAt: { column: "q2_rec" } });

  // Seam 1: Filter-before-withRoles (including rename + temporal cast + latestBy) clears lookahead and does NOT poison downstream joins with collapsed: true.
  const deduped = rawTrades
    .filter((r) => [
      r.ka_ts.cast(t.Nullable(t.DateTime64(3, "UTC"))).le("2026-01-01T12:00:00Z"),
      r.rec_ts.le("2026-01-01T12:00:00Z"),
    ])
    .rename({ rec_ts: "rec" })
    .withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "ka_ts" }, recordedAt: { column: "rec" } })
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(deduped.roles().roles.knownAt, { column: "ka_ts" });
  assert.deepEqual(deduped.roles().roles.recordedAt, { column: "rec" });
  assert.equal(deduped.checkCausal().ok, true);

  // Seam 2: Multi-hop backward asofJoin preserves both knownAt and recordedAt across hops without losing clocks.
  const hop1 = deduped.asofJoin(quotes3, {
    on: "sym",
    time: ["ka_ts", "q_ka"],
    recordedAt: ["rec", "q_rec"],
    tieBreak: "seq",
  });
  assert.deepEqual(hop1.roles().roles.knownAt, { column: "ka_ts" });
  assert.deepEqual(hop1.roles().roles.recordedAt, { column: "rec" });

  const hop2 = hop1.asofJoin(quotes6, {
    on: "sym",
    time: ["ka_ts", "q2_ka"],
    recordedAt: ["rec", "q2_rec"],
    tieBreak: "seq",
    suffix: "_q2",
  });
  assert.deepEqual(hop2.roles().roles.knownAt, { column: "ka_ts" });
  assert.deepEqual(hop2.roles().roles.recordedAt, { column: "rec" });
  const cHop2 = hop2.expect(law.causal()).checkCausal();
  assert.equal(cHop2.ok, true);
  assert.equal(cHop2.violations.length, 0);

  // Seam 3: Widening temporal .cast() inside join({ where }) passes provesJoinBound for both knownAt and recordedAt.
  const castBound = deduped.join(quotes3, {
    on: "sym",
    where: (l, r) => [
      r.q_ka.cast(t.DateTime64(3, "UTC")).le(l.ka_ts),
      r.q_rec.cast(t.Nullable(t.DateTime64(3, "UTC"))).le(l.rec),
    ],
  });
  assert.equal(castBound.checkCausal().ok, true);

  // Precision-narrowing casts or time->date truncation must NOT satisfy causal proofs.
  const narrowedBound = deduped.join(quotes6, {
    on: "sym",
    where: (l, r) => [
      r.q2_ka.cast(t.DateTime("UTC")).le(l.ka_ts),
      r.q2_rec.cast(t.DateTime64(3, "UTC")).le(l.rec),
    ],
  });
  const cNarrow = narrowedBound.checkCausal();
  assert.equal(cNarrow.ok, false);
  assert.ok(cNarrow.violations.length >= 1);

  // Joining with knownAt: "later" against an unbounded right clock clears boundedCols before latestBy (sync with roles.ts).
  const unboundedQ = tableRef("m", "uq525", { sym: t.String, q_ka: t.DateTime("UTC") }).withRoles({ knownAt: { column: "q_ka" } });
  const clearedByLater = rawTrades
    .filter((r) => r.ka_ts.le("2026-01-01T12:00:00Z"))
    .withRoles({ eventTime: "ts", knownAt: { column: "ka_ts" } })
    .join(unboundedQ, { on: "sym", how: "inner", knownAt: "later", where: (l, r) => r.q_ka.le(l.ka_ts), suffix: "_uq" })
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(clearedByLater.roles().roles.knownAt?.collapsed, true);
  assert.equal(clearedByLater.checkCausal().ok, false);

  // Narrowing temporal casts in assign() must not carry boundedCols into latestBy.
  const narrowedAssign = rawTrades
    .filter((r) => r.rec_ts.le("2026-01-01T12:00:00Z"))
    .assign((r) => ({ bad_rec: r.rec_ts.cast(t.DateTime("UTC")) }))
    .withRoles({ eventTime: "ts", knownAt: { column: "ka_ts" }, recordedAt: { column: "bad_rec" } })
    .filter((r) => r.ka_ts.le("2026-01-01T12:00:00Z"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(narrowedAssign.checkCausal().ok, false);
});

test("decision 0191 (#577) [fixture]: checkCausal().text renders readable summaries and surfaces inferred-eventTime hints without treating inferred roles as assumptions", () => {
  // 1. Passing causal check includes OK header, assumptions, and matches util.inspect().
  const okCert = trades.assign((r) => ({ prev: r.px.shift(1, { by: "sym", orderBy: ["ts", "seq"] }) })).checkCausal();
  assert.equal(okCert.ok, true);
  assert.equal(typeof okCert.text, "string");
  assert.match(okCert.text, /^Causal: OK \(granularity: /);
  assert.ok(okCert.text.includes("Assumptions:"), okCert.text);
  assert.equal(inspect(okCert), okCert.text);

  // 2. Failing causal check with both violations and opaque nodes formats both sections cleanly.
  const badCert = trades
    .assign((r) => ({
      next_px: r.px.shift(-1, { by: "sym", orderBy: ["ts", "seq"] }),
      raw_px: fn.abs!(r.px),
    }))
    .checkCausal();
  assert.equal(badCert.ok, false);
  assert.match(badCert.text, /^Causal: FAILED \(granularity: /);
  assert.ok(badCert.text.includes("Violations:"), badCert.text);
  assert.ok(badCert.text.includes("Opaque ("), badCert.text);
  assert.equal(inspect(badCert), badCert.text);

  // 3. Inferred eventTime emits an actionable Hint in .text (and in Check 2 violations) without counting as an assumption (§8.5).
  const snap: CatalogSnapshot = snapshotOf([
    {
      ...table("m", "inf_l", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["px", "Float64"]]),
      roles: { inferred: { eventTime: "ts", entityKeys: ["sym"] }, annotated: {} },
    },
    {
      ...table("m", "inf_r", [["sym", "String"], ["ts", "DateTime64(3, 'UTC')"], ["known_at", "DateTime64(3, 'UTC')"], ["bid", "Float64"]]),
      roles: { inferred: {}, annotated: { eventTime: "ts", knownAt: { column: "known_at" } } },
    },
  ]);
  const cat = catalog(snap);
  const infLeft = cat.db["m"]!["inf_l"]!;
  const annRight = cat.db["m"]!["inf_r"]!;

  // Bare scan with inferred eventTime: ok stays true, assumptions stay empty (§8.5), .text surfaces the hint.
  const scanCert = infLeft.checkCausal();
  assert.equal(scanCert.ok, true);
  assert.deepEqual(scanCert.assumptions, []);
  assert.ok(scanCert.text.includes("Hint:") && scanCert.text.includes('withRoles({ eventTime: "ts" })'), scanCert.text);

  // Join against annotated right side: fails Check 2, preserves /no annotated eventTime/, and mentions inferred "ts".
  const joinCert = infLeft.asofJoin(annRight, { on: "sym", time: ["ts", "known_at"], tieBreak: "unique" }).checkCausal();
  assert.equal(joinCert.ok, false);
  assert.ok(joinCert.violations.some((v) => /no annotated eventTime/.test(v.reason) && v.reason.includes("inferred")));
  assert.ok(joinCert.text.includes("Hint:") && joinCert.text.includes('withRoles({ eventTime: "ts" })'), joinCert.text);

  // Annotating eventTime or passing { asOf } clears the inferred-eventTime hint.
  const annotatedScanCert = infLeft.withRoles({ eventTime: "ts" }).checkCausal();
  assert.equal(annotatedScanCert.ok, true);
  assert.equal(annotatedScanCert.text.includes("Hint:"), false, annotatedScanCert.text);

  const explicitAsOfCert = infLeft.checkCausal({ asOf: "ts" });
  assert.equal(explicitAsOfCert.ok, true);
  assert.equal(explicitAsOfCert.text.includes("Hint:"), false, explicitAsOfCert.text);
});

test("L12 [fixture]: (decision 0189, #571) checkCausal() accepts lag (with default), flags lead (with default) as lookahead, and checks crossJoin clock bounds", () => {
  const trades = tableRef("m", "t571", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    seq: t.UInt64,
    px: t.Float64,
    opt_px: t.Nullable(t.Float64),
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "ts" } });

  // lag() is causal (both without default and with out-of-bounds default on non-nullable & nullable columns)
  const causalLag = trades.assign((r) => ({
    prev_px: r.px.lag(1, { by: "sym", orderBy: ["ts", "seq"], default: 0 }),
    prev_opt: r.opt_px.lag(1, { by: "sym", orderBy: ["ts", "seq"], default: 0 }),
  }));
  assert.equal(causalLag.checkCausal().ok, true);

  // lead() is non-causal lookahead (with and without default, on non-nullable & nullable columns)
  const lookaheadLead = trades.assign((r) => ({
    next_px: r.px.lead(1, { by: "sym", orderBy: ["ts", "seq"] }),
  }));
  assert.equal(lookaheadLead.checkCausal().ok, false);
  assert.ok(lookaheadLead.checkCausal().violations.length >= 1);

  const lookaheadLeadDef = trades.assign((r) => ({
    next_opt: r.opt_px.lead(1, { by: "sym", orderBy: ["ts", "seq"], default: 0 }),
  }));
  assert.equal(lookaheadLeadDef.checkCausal().ok, false);
  assert.ok(lookaheadLeadDef.checkCausal().violations.length >= 1);

  // crossJoin against a table with knownAt: causal when where proves right.knownAt <= left.knownAt, violation when unbounded!
  const events = tableRef("m", "e571", {
    ev_ts: t.DateTime("UTC"),
    val: t.Float64,
  }).withRoles({ eventTime: "ev_ts", knownAt: { column: "ev_ts" } });

  const boundedCross = trades.crossJoin(events, { where: (l, r) => r.ev_ts.le(l.ts) });
  assert.equal(boundedCross.checkCausal().ok, true);

  const unboundedCross = trades.crossJoin(events);
  assert.equal(unboundedCross.checkCausal().ok, false);
  assert.ok(unboundedCross.checkCausal().violations.length >= 1);

  // crossJoin against a static unclocked scenario table is causal
  const scenarios = tableRef("m", "sc571", { scen: t.String, shock: t.Float64 });
  assert.equal(trades.crossJoin(scenarios).checkCausal().ok, true);
});

test("L11, L12 [fixture]: (decision 0193, #580) checkCausal() flags centered/forward roll({ following }) unless allowLookahead, propagates unpivot taint, and treats withRollup/withCube as wholeSample", () => {
  const trades = tableRef("m", "t580", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    seq: t.UInt64,
    px: t.Float64,
    bid: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "ts" } });

  // Trailing roll({ preceding: 2, following: 0 }) is causal (rows & time)
  const trailingRows = trades.assign((r) => ({
    ma: r.px.mean().roll({ preceding: 2, following: 0, by: "sym", orderBy: ["ts", "seq"] }),
  }));
  assert.equal(trailingRows.checkCausal().ok, true);

  const trailingTime = trades.assign((r) => ({
    ma: r.px.mean().roll({ preceding: "1h", following: "0ns", on: "ts", by: "sym" }),
  }));
  assert.equal(trailingTime.checkCausal().ok, true);

  // Centered and forward-looking roll({ following > 0 }) are flagged as non-causal lookahead (rows & time)
  const centeredRows = trades.assign((r) => ({
    ma: r.px.mean().roll({ preceding: 2, following: 2, by: "sym", orderBy: ["ts", "seq"] }),
  }));
  const c1 = centeredRows.checkCausal();
  assert.equal(c1.ok, false);
  assert.ok(c1.violations.some((v) => v.reason.includes("following") || v.reason.includes("look")));
  assert.equal(centeredRows.checkCausal({ allowLookahead: ["ma"] }).ok, true);

  const forwardRows = trades.assign((r) => ({
    fwd: r.px.mean().roll({ preceding: 0, following: 3, by: "sym", orderBy: ["ts", "seq"] }),
  }));
  assert.equal(forwardRows.checkCausal().ok, false);
  assert.equal(forwardRows.checkCausal({ allowLookahead: ["fwd"] }).ok, true);

  const centeredTime = trades.assign((r) => ({
    tma: r.px.mean().roll({ preceding: "1h", following: "30m", on: "ts", by: "sym" }),
  }));
  assert.equal(centeredTime.checkCausal().ok, false);
  assert.equal(centeredTime.checkCausal({ allowLookahead: ["tma"] }).ok, true);

  // unpivot propagates lookahead taint from any unpivoted column to valueAs (and preserves causal when inputs are clean)
  const cleanUnpivot = trades.unpivot({ columns: ["px", "bid"], nameAs: "side", valueAs: "val" });
  assert.equal(cleanUnpivot.checkCausal().ok, true);

  const taintedUnpivot = centeredRows
    .assign((r) => ({ ma_clean: r.ma.fillNull(0) }))
    .unpivot({ columns: ["px", "ma_clean"], nameAs: "metric", valueAs: "val" });
  assert.equal(taintedUnpivot.checkCausal().ok, false);
  assert.equal(taintedUnpivot.checkCausal({ allowLookahead: ["ma", "val"] }).ok, true);

  // withRollup / withCube summarize across the whole sample (wholeSample semantics, matching aggregate)
  const rollAgg = trades.groupBy("sym", "ts").withRollup().agg((r) => ({ total: r.px.sum() }));
  assert.equal(rollAgg.checkCausal().ok, true);
  const cubeAgg = trades.groupBy("sym", "ts").withCube().agg((r) => ({ total: r.px.sum() }));
  assert.equal(cubeAgg.checkCausal().ok, true);
  const badRollAgg = centeredRows.groupBy("sym").withRollup().agg((r) => ({ mx: r.ma.max() }));
  assert.equal(badRollAgg.checkCausal().ok, false);

  // sample() preserves causal validity on a clean table
  assert.equal(trades.sample(0.5).checkCausal().ok, true);
});

test("L12, L12/time, S10, S20 [fixture]: dedup(..., { orderBy }) and limitBy() enforce Check 3 revision-folding bounds and collapsed knownAt/recordedAt tracking across Frame, LocalFrame, and loaded IR (#662)", () => {
  // 1. Unbounded dedup(..., { orderBy }), bare dedup(), limitBy(1), limitBy(2), and topN({ by }) fail Check 3 and mark knownAt collapsed.
  const dedupOrd = quotes.dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(dedupOrd.roles().roles.knownAt, { column: "known_at", collapsed: true });
  const cDedupOrd = dedupOrd.checkCausal();
  assert.equal(cDedupOrd.ok, false);
  assert.ok(cDedupOrd.violations.some((v) => /limitBy\(1\)\s*\/\s*dedup\(\)/i.test(v.reason)));
  assert.equal(code(() => dedupOrd.expect(law.causal()).sql()), "E-LAW");

  const dedupBare = quotes.dedup("sym");
  assert.deepEqual(dedupBare.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(dedupBare.checkCausal().ok, false);

  const lim1 = quotes.sortBy(desc("ts"), desc("seq")).limitBy(1, { by: "sym" });
  assert.deepEqual(lim1.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(lim1.checkCausal().ok, false);

  const lim2 = quotes.sortBy(desc("ts"), desc("seq")).limitBy(2, { by: "sym" });
  assert.deepEqual(lim2.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(lim2.checkCausal().ok, false);

  const top2 = quotes.topN(2, [desc("ts"), desc("seq")], { by: "sym" });
  assert.deepEqual(top2.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(top2.checkCausal().ok, false);

  // 2. Bounding knownAt before dedup/limitBy keeps knownAt un-collapsed and passes Check 3; optional param does NOT qualify.
  const boundedDedup = quotes
    .filter((r) => r.known_at.le("2026-01-01T12:00:00.000Z"))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(boundedDedup.roles().roles.knownAt, { column: "known_at" });
  assert.equal(boundedDedup.checkCausal().ok, true);
  assert.equal(boundedDedup.expect(law.causal()).ledger().laws[0]!.verdict, "proved");

  const boundedParamDedup = quotes
    .filter((r) => r.known_at.le(param("cutoff")))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(boundedParamDedup.roles().roles.knownAt, { column: "known_at" });
  assert.equal(boundedParamDedup.checkCausal().ok, true);

  const optParamDedup = quotes
    .filter((r) => r.known_at.le(param.optional("cutoff")))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(optParamDedup.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(optParamDedup.checkCausal().ok, false);

  // 3. Filtering AFTER unbounded dedup cannot clear collapsed: true or pass checkCausal().
  const lateFilter = dedupOrd.filter((r) => r.known_at.le("2026-01-01T12:00:00.000Z"));
  assert.deepEqual(lateFilter.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(lateFilter.checkCausal().ok, false);

  // 4. Dual-clock recordedAt enforcement on dedup/limitBy matches latestBy (strict vs allowBackfill).
  const dc = tableRef("market", "dc662", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    known_at: t.DateTime64(3, "UTC"),
    rec_at: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    px: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "known_at" },
    recordedAt: { column: "rec_at" },
  });

  const dcKnownOnly = dc
    .filter((r) => r.known_at.le("2026-01-01T12:00:00.000Z"))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(dcKnownOnly.roles().roles.knownAt, { column: "known_at" });
  assert.deepEqual(dcKnownOnly.roles().roles.recordedAt, { column: "rec_at", collapsed: true });
  assert.equal(dcKnownOnly.checkCausal().ok, false);
  assert.equal(dcKnownOnly.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);

  const dcBoth = dc
    .filter((r) => [r.known_at.le("2026-01-01T12:00:00.000Z"), r.rec_at.le("2026-01-01T12:00:00.000Z")])
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(dcBoth.roles().roles.knownAt, { column: "known_at" });
  assert.deepEqual(dcBoth.roles().roles.recordedAt, { column: "rec_at" });
  assert.equal(dcBoth.checkCausal().ok, true);

  // 5. Unroled table dedup folds lazily so later withRoles({ knownAt }) sees collapsed: true; downstream join inherits collapsed: true.
  const plain = tableRef("market", "plain662", { k: t.String, at: t.DateTime64(3, "UTC"), seq: t.UInt64 });
  const lateRole = plain.dedup("k", { orderBy: desc("at"), tieBreak: desc("seq") }).withRoles({ knownAt: { column: "at" } });
  assert.deepEqual(lateRole.roles().roles.knownAt, { column: "at", collapsed: true });
  assert.equal(lateRole.checkCausal().ok, false);

  const joinedCollapsed = trades.asofJoin(dedupOrd, { on: "sym", time: ["known_at", "known_at"], tieBreak: "seq", suffix: "_q" });
  assert.deepEqual(joinedCollapsed.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(joinedCollapsed.checkCausal().ok, false);

  // 6. Reloaded IR via catalog.frame(loadPlan(...)) and LocalFrame agree identically.
  const snap: CatalogSnapshot = snapshotOf([
    table("market", "quotes", [
      ["sym", "String"],
      ["ts", "DateTime64(3, 'UTC')"],
      ["known_at", "DateTime64(3, 'UTC')"],
      ["seq", "UInt64"],
      ["bid", "Float64"],
      ["ask", "Float64"],
    ]),
  ]);
  const reloadedUnbounded = catalog(snap).frame(loadPlan(JSON.parse(JSON.stringify(dedupOrd.toIR())), { mode: "safe" }));
  assert.deepEqual(reloadedUnbounded.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(reloadedUnbounded.checkCausal().ok, false);
  const reloadedBounded = catalog(snap).frame(loadPlan(JSON.parse(JSON.stringify(boundedDedup.toIR())), { mode: "safe" }));
  assert.deepEqual(reloadedBounded.roles().roles.knownAt, { column: "known_at" });
  assert.equal(reloadedBounded.checkCausal().ok, true);

  const localQuotes = toLocal(
    [
      {
        sym: "AAPL",
        ts: new Date("2026-01-01T10:00:00Z"),
        known_at: new Date("2026-01-01T10:01:00Z"),
        seq: 1n,
        bid: 100,
      },
    ],
    {
      sym: t.String,
      ts: t.DateTime64(3, "UTC"),
      known_at: t.DateTime64(3, "UTC"),
      seq: t.UInt64,
      bid: t.Float64,
    },
  ).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "known_at" } });
  const localUnbounded = localQuotes.dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(localUnbounded.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(localUnbounded.checkCausal().ok, false);
  const localBounded = localQuotes
    .filter((r) => r.known_at.le("2026-01-01T12:00:00.000Z"))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(localBounded.roles().roles.knownAt, { column: "known_at" });
  assert.equal(localBounded.checkCausal().ok, true);
});

test("L11, L12, L12/time, S15, S20 [fixture]: checkCausal() blocks non-bare orderBy expressions, lossy Date32/Date casts after select(), and explicitAsOf/explicitRecordedAsOf bypasses in latestBy/dedup (#662)", () => {
  // --- H-24(a): Non-bare expression orderBy must fail causal verification ---
  const nonBareCases: readonly (readonly [string, { checkCausal(): { readonly ok: boolean } }])[] = [
    ["shift neg unix ts", trades.assign((r) => ({ x: r.px.shift(1, { by: "sym", orderBy: [r.ts.dt.toUnixTimestamp().neg(), r.seq] }) }))],
    ["shift price+0", trades.assign((r) => ({ x: r.px.shift(1, { by: "sym", orderBy: [r.px.add(0), r.seq] }) }))],
    ["cum neg unix ts", trades.assign((r) => ({ x: r.qty.sum().cum({ by: "sym", orderBy: [r.ts.dt.toUnixTimestamp().neg(), r.seq] }) }))],
    ["cum price+0", trades.assign((r) => ({ x: r.qty.sum().cum({ by: "sym", orderBy: [r.px.add(0), r.seq] }) }))],
    ["roll rows neg unix ts", trades.assign((r) => ({ x: r.px.mean().roll({ rows: 3, by: "sym", orderBy: [r.ts.dt.toUnixTimestamp().neg(), r.seq] }) }))],
    ["rowNumber neg unix ts", trades.assign((r) => ({ x: rowNumber({ orderBy: [r.ts.dt.toUnixTimestamp().neg(), r.seq] }).over({ by: "sym" }) }))],
    ["rank price+0", trades.assign((r) => ({ x: rank({ orderBy: [r.px.add(0)] }).over({ by: "sym" }) }))],
    ["denseRank neg unix ts", trades.assign((r) => ({ x: denseRank({ orderBy: [r.ts.dt.toUnixTimestamp().neg()] }).over({ by: "sym" }) }))],
    ["unannotated shift neg unix ts", tradesBase.assign((r) => ({ x: r.px.shift(1, { by: "sym", orderBy: [r.ts.dt.toUnixTimestamp().neg(), r.seq] }) }))],
    ["unannotated cum price+0", tradesBase.assign((r) => ({ x: r.qty.sum().cum({ by: "sym", orderBy: [r.px.add(0), r.seq] }) }))],
    ["roll rows price+0", trades.assign((r) => ({ x: r.px.mean().roll({ rows: 3, by: "sym", orderBy: [r.px.add(0), r.seq] }) }))],
    ["lag neg unix ts", trades.assign((r) => ({ x: r.px.lag(1, { by: "sym", orderBy: [r.ts.dt.toUnixTimestamp().neg(), r.seq] }) }))],
  ];
  for (const [label, frame] of nonBareCases) {
    assert.equal(frame.checkCausal().ok, false, `non-bare orderBy (${label}) must fail checkCausal()`);
  }

  // Positive control: lossless widening cast on bare time column remains causal (even after select()).
  const safeWidenedOrder = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .assign((r) => ({ x: r.px.shift(1, { by: "sym", orderBy: [r.ts.cast(t.DateTime64(6, "UTC")), r.seq] }) }));
  assert.equal(safeWidenedOrder.checkCausal().ok, true);

  // --- H-24(b): Lossy Date32 / Date / narrowing casts after select() must never clear collapsed: true or pass ok: true ---
  const date32FilterAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .filter((r) => r.known_at.cast(t.Date32).le("2026-01-01"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(date32FilterAfterSelect.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(date32FilterAfterSelect.checkCausal().ok, false);

  const date32DedupAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .filter((r) => r.known_at.cast(t.Date32).le("2026-01-01"))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.deepEqual(date32DedupAfterSelect.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(date32DedupAfterSelect.checkCausal().ok, false);

  const doubleCastAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .filter((r) => r.known_at.cast(t.Date32).cast(t.DateTime64(3, "UTC")).le("2026-01-01T00:00:00Z"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(doubleCastAfterSelect.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(doubleCastAfterSelect.checkCausal().ok, false);

  const date32JoinAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .join(quotes.select("sym", "ts", "known_at", "seq", "bid"), {
      on: "sym",
      where: (l, r) => r.known_at.cast(t.Date32).le(l.known_at.cast(t.Date32)),
    });
  assert.equal(date32JoinAfterSelect.checkCausal().ok, false);

  const date32SelectCast = trades
    .filter((r) => r.known_at.le("2026-01-01T12:00:00Z"))
    .select((r) => ({ sym: r.sym, ts: r.ts, seq: r.seq, known_at: r.known_at.cast(t.Date32) }))
    .withRoles({ eventTime: "ts", knownAt: { column: "known_at" } })
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(date32SelectCast.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(date32SelectCast.checkCausal().ok, false);

  const date32OverAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .assign((r) => ({ day_avg: r.px.mean().over({ by: [r.ts.cast(t.Date32)] }) }));
  assert.equal(date32OverAfterSelect.checkCausal().ok, false);

  const date32ShiftOrderAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .assign((r) => ({ prev: r.px.shift(1, { by: "sym", orderBy: [r.ts.cast(t.Date32), r.seq] }) }));
  assert.equal(date32ShiftOrderAfterSelect.checkCausal().ok, false);

  // Schemaless (unknown `any` column rt) Date32 cast must fail closed too.
  const schemaless = tableRef("market", "untyped662").withRoles({ eventTime: "ts", knownAt: { column: "known_at" } });
  const schemalessDate32 = schemaless
    .filter(schemaless.col("known_at").cast(t.Date32).le("2026-01-01"))
    .latestBy({ key: "sym", orderBy: "ts" });
  assert.deepEqual(schemalessDate32.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(schemalessDate32.checkCausal().ok, false);

  // Dual-clock recordedAt Date32 cast after select() must also stay collapsed and fail checkCausal().
  const dcDate32Rec = tableRef("market", "dc_rec_date32_662", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    known_at: t.DateTime64(3, "UTC"),
    rec_at: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
  })
    .withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "known_at" }, recordedAt: { column: "rec_at" } })
    .select("sym", "ts", "known_at", "rec_at", "seq")
    .filter((r) => [r.known_at.le("2026-01-01T12:00:00Z"), r.rec_at.cast(t.Date32).le("2026-01-01")])
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(dcDate32Rec.roles().roles.knownAt, { column: "known_at" });
  assert.deepEqual(dcDate32Rec.roles().roles.recordedAt, { column: "rec_at", collapsed: true });
  assert.equal(dcDate32Rec.checkCausal().ok, false);

  // Positive controls: lossless widening DateTime64(3)->Nullable(DateTime64(6)) and Date->Date32 after select() still pass.
  const safeWidenedFilterAfterSelect = trades
    .select("sym", "ts", "known_at", "seq", "px")
    .filter((r) => r.known_at.cast(t.Nullable(t.DateTime64(6, "UTC"))).le("2026-01-01T12:00:00Z"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(safeWidenedFilterAfterSelect.roles().roles.knownAt, { column: "known_at" });
  assert.equal(safeWidenedFilterAfterSelect.checkCausal().ok, true);

  const dailyTable = tableRef("market", "daily662", { sym: t.String, d: t.Date, ka: t.Date, px: t.Float64 })
    .withRoles({ entityKeys: ["sym"], eventTime: "d", knownAt: { column: "ka" } });
  const safeDateWidening = dailyTable
    .select("sym", "d", "ka", "px")
    .filter((r) => r.ka.cast(t.Date32).le("2026-01-01"))
    .latestBy({ key: "sym", orderBy: "d" });
  assert.deepEqual(safeDateWidening.roles().roles.knownAt, { column: "ka" });
  assert.equal(safeDateWidening.checkCausal().ok, true);

  // --- H-24(c): explicitAsOf / explicitRecordedAsOf must not bypass unbounded knownAt / recordedAt in latestBy / dedup ---
  const unboundedKnownBoundedTs = quotes
    .filter((r) => r.ts.le("2026-01-01T12:00:00Z"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(unboundedKnownBoundedTs.roles().roles.knownAt, { column: "known_at", collapsed: true });
  assert.equal(unboundedKnownBoundedTs.checkCausal().ok, false);
  assert.equal(unboundedKnownBoundedTs.checkCausal({ asOf: "ts" }).ok, false);

  const unboundedKnownDedup = quotes
    .filter((r) => r.ts.le("2026-01-01T12:00:00Z"))
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.equal(unboundedKnownDedup.checkCausal({ asOf: "ts" }).ok, false);

  const dc = tableRef("market", "dc662_h24c", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    known_at: t.DateTime64(3, "UTC"),
    rec_at: t.DateTime64(3, "UTC"),
    decision_rec: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    px: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "known_at" },
    recordedAt: { column: "rec_at" },
  });

  // recordedAt ("rec_at") is unbounded even though decision_rec and ts are bounded -> explicit recordedAsOf MUST NOT bless latestBy or dedup!
  const unboundedRecLatest = dc
    .filter((r) => [r.known_at.le("2026-01-01T12:00:00Z"), r.decision_rec.le("2026-01-01T12:00:00Z"), r.ts.le("2026-01-01T12:00:00Z")])
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.deepEqual(unboundedRecLatest.roles().roles.recordedAt, { column: "rec_at", collapsed: true });
  assert.equal(unboundedRecLatest.checkCausal().ok, false);
  assert.equal(unboundedRecLatest.checkCausal({ recordedAsOf: "decision_rec" }).ok, false);
  assert.equal(unboundedRecLatest.checkCausal({ asOf: "ts", recordedAsOf: "ts" }).ok, false);
  assert.equal(code(() => unboundedRecLatest.expect(law.causal({ recordedAsOf: "decision_rec" })).sql()), "E-LAW");

  const unboundedRecDedup = dc
    .filter((r) => [r.known_at.le("2026-01-01T12:00:00Z"), r.decision_rec.le("2026-01-01T12:00:00Z")])
    .dedup("sym", { orderBy: desc("ts"), tieBreak: desc("seq") });
  assert.equal(unboundedRecDedup.checkCausal({ recordedAsOf: "decision_rec" }).ok, false);

  // Positive controls: when knownAt is absent, explicit asOf still works; when both knownAt and recordedAt ARE bounded, passing recordedAsOf still passes.
  const noKnownAtBounded = quotesBase
    .filter((r) => r.known_at.le("2026-01-01T12:00:00Z"))
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(noKnownAtBounded.checkCausal({ asOf: "known_at" }).ok, true);

  const bothBoundedWithExplicitOpts = dc
    .filter((r) => [r.known_at.le("2026-01-01T12:00:00Z"), r.rec_at.le("2026-01-01T12:00:00Z")])
    .latestBy({ key: "sym", orderBy: ["ts", "seq"] });
  assert.equal(bothBoundedWithExplicitOpts.checkCausal({ asOf: "ts", recordedAsOf: "decision_rec" }).ok, true);
});

test("§8.2, L11, L12 [fixture]: (#661) withTotals() and union() preserve wholeSample tracking in checkCausal() (H-22)", async () => {
  const { createModel } = await import("../src/model.ts");
  const trades = tableRef("m", "t661_causal", {
    sym: t.String,
    ts: t.DateTime("UTC"),
    seq: t.UInt64,
    qty: t.Float64,
  }).withRoles({
    entityKeys: ["sym"],
    eventTime: "ts",
    tieBreakSeq: "seq",
    knownAt: { column: "ts" },
    measures: [["qty", { kind: "additive" }]],
  });

  // 1. withTotals() grouped by eventTime combines a time-grouped detail branch (wholeSample=false)
  // with an ungrouped grand-total branch (wholeSample=true). The output is a whole-sample summary:
  // valid on its own (matching withRollup/withCube), but joining or embedding it into a row-level frame leaks future rows!
  const totalsByTs = trades.groupBy("sym", "ts").withTotals().agg((r) => ({ total_qty: r.qty.sum() }));
  assert.equal(totalsByTs.checkCausal().ok, true, "withTotals() summary is causally valid on its own");

  const leakedJoin = trades.join(totalsByTs, { on: "sym", suffix: "_tot" });
  const leakedRes = leakedJoin.checkCausal();
  assert.equal(leakedRes.ok, false, "joining withTotals() onto a row-level frame must fail checkCausal()");
  assert.ok(leakedRes.violations.some((v) => /whole-sample/.test(v.reason)), JSON.stringify(leakedRes.violations));

  const reverseJoin = totalsByTs.join(trades, { on: "sym", suffix: "_r" });
  assert.equal(reverseJoin.checkCausal().ok, false, "joining a row-level frame onto withTotals() must fail checkCausal()");

  const leakedIn = trades.filter((r) => r.sym.isIn(totalsByTs.filter((w) => w.total_qty.gt(100)).select("sym")));
  const inRes = leakedIn.checkCausal();
  assert.equal(inRes.ok, false, "isIn(withTotals()) inside a row-level frame must fail checkCausal()");
  assert.ok(inRes.violations.some((v) => /whole-sample/.test(v.reason)), JSON.stringify(inRes.violations));

  // 2. summarize({ every, totals: true }) also mixes a bucketed branch (wholeSample=false) with an ungrouped grand-total branch.
  const model = createModel(
    { m: { t661_causal: trades } },
    { m: { t661_causal: { measures: { total_qty: (r) => r.qty.sum() } } } },
  );
  const sumTotals = model.db.m.t661_causal.summarize({ by: ["sym"], every: "1h", measures: ["total_qty"], totals: true });
  assert.equal(sumTotals.checkCausal().ok, true);
  assert.equal(trades.join(sumTotals, { on: "sym", suffix: "_s" }).checkCausal().ok, false);

  // 3. union() of two row-level frames stays row-level (wholeSample=false): downstream over() is still caught as non-causal.
  const rowUnion = trades.union(trades);
  assert.equal(rowUnion.checkCausal().ok, true);
  assert.equal(rowUnion.assign((r) => ({ tot: r.qty.sum().over({ by: "sym" }) })).checkCausal().ok, false);
});

test("§8.1, §8.2, L11, L12 [fixture]: lossless temporal cast() preserves clock roles and checkCausal() certificates across Frame, loadPlan, and LocalFrame while lossy cast drops them (#674, decision 0226)", () => {
  const snap = snapshotOf([
    {
      ...table("m674", "orders", [
        ["sym", "String"],
        ["ts", "DateTime('UTC')"],
        ["ka", "DateTime('UTC')"],
        ["rec", "Date"],
        ["seq", "UInt64"],
        ["px", "Float64"],
      ]),
      roles: {
        inferred: {},
        annotated: {
          entityKeys: ["sym"],
          eventTime: "ts",
          tieBreakSeq: "seq",
          knownAt: { column: "ka" },
          recordedAt: { column: "rec" },
        },
      },
    },
    {
      ...table("m674", "quotes", [
        ["sym", "String"],
        ["ts", "DateTime64(3, 'UTC')"],
        ["ka", "DateTime64(3, 'UTC')"],
        ["seq", "UInt64"],
        ["bid", "Float64"],
      ]),
      roles: {
        inferred: {},
        annotated: {
          entityKeys: ["sym"],
          eventTime: "ts",
          tieBreakSeq: "seq",
          knownAt: { column: "ka" },
        },
      },
    },
  ]);
  const cat = catalog(snap) as any;
  const orders = cat.db.m674.orders as any;
  const quotes = cat.db.m674.quotes as any;

  // Lossless casts keep eventTime, knownAt, recordedAt, and tieBreakSeq intact for causal asofJoin & latestBy.
  const castedOrders = orders.cast({ ts: t.DateTime64(3, "UTC"), ka: t.DateTime64(3, "UTC"), rec: t.Date32 });
  const causalJoined = castedOrders.asofJoin(quotes, { on: "sym", time: ["ka", "ka"], tieBreak: ["seq"], suffix: "_q" });
  assert.equal(causalJoined.roles().roles.eventTime, "ts");
  assert.deepEqual(causalJoined.roles().roles.knownAt, { column: "ka" });
  assert.deepEqual(causalJoined.roles().roles.recordedAt, { column: "rec" });
  assert.equal(causalJoined.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);

  // Reloaded IR plan matches builder causality certificate identically (L12).
  const reloaded = cat.frame(loadPlan(JSON.stringify(causalJoined.toIR()), { mode: "safe" }));
  assert.equal(reloaded.checkCausal({ vintagePolicy: "allowBackfill" }).ok, true);
  assert.deepEqual(reloaded.roles(), causalJoined.roles());

  // Bounded latestBy after lossless widening cast passes checkCausal() on both Frame and LocalFrame.
  const boundedLatest = castedOrders
    .filter((r: any) => [r.ka.le("2026-01-01T12:00:00Z"), r.rec.le("2026-01-01")])
    .latestBy();
  assert.equal(boundedLatest.checkCausal().ok, true);

  const localOrders = toLocal(
    [{ sym: "AAPL", ts: "2026-01-01T00:00:00Z", ka: "2026-01-01T00:01:00Z", seq: 1n, px: 100 }],
    { sym: t.String, ts: t.DateTime("UTC"), ka: t.DateTime("UTC"), seq: t.UInt64, px: t.Float64 },
  )
    .withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", knownAt: { column: "ka" } })
    .cast({ ts: t.DateTime64(3, "UTC"), ka: t.DateTime64(6, "UTC") })
    .filter((r) => r.ka.le("2026-01-01T12:00:00Z"))
    .latestBy();
  assert.equal(localOrders.roles().roles.eventTime, "ts");
  assert.deepEqual(localOrders.roles().roles.knownAt, { column: "ka" });
  assert.equal(localOrders.checkCausal().ok, true);

  // Lossy precision-narrowing cast drops eventTime and knownAt while remaining DateTime64-comparable, causing checkCausal() to fail.
  const lossyLeft = castedOrders.cast({ ts: t.DateTime64(0, "UTC"), ka: t.DateTime64(0, "UTC") });
  assert.equal(lossyLeft.roles().roles.eventTime, undefined);
  assert.equal(lossyLeft.roles().roles.knownAt, undefined);
  const lossyJoined = lossyLeft.asofJoin(quotes, { on: "sym", time: ["ts", "ka"], tieBreak: ["seq"], suffix: "_q" });
  assert.equal(lossyJoined.checkCausal({ vintagePolicy: "allowBackfill" }).ok, false);
});
