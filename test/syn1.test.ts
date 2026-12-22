// SYN1 (#265, decision 0080): Ibis+ chain ergonomics — plan equivalence (§3.1 rule 7),
// edge cases, role/evidence preservation, and execution on ClickHouse.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ChdfError,
  asc,
  canonicalize,
  connect,
  count,
  desc,
  law,
  lit,
  loadPlan,
  param,
  planHash,
  rank,
  rowNumber,
  t,
  tableRef,
} from "../src/index.ts";
import { fixture, NOW } from "../dogfood/fixture.ts";
import { db } from "../dogfood/model.ts";
import { issuesWithStatus } from "../dogfood/queries.ts";
import { load } from "../dogfood/report.ts";
import { COMMITTED, committed } from "../tools/pull.ts";

const orders = tableRef("syn1", "orders", {
  order_id: t.UInt32,
  sym: t.Hint("AAPL", "SPY", "QQQ"),
  side: t.Enum("BUY", "SELL"),
  qty: t.UInt32,
  px: t.Float64,
  ts: t.DateTime64(3, "UTC"),
  note: t.Nullable(t.String),
});

const symbols = tableRef("syn1", "symbols", {
  ticker: t.String,
  sector: t.String,
  sym: t.String, // intentionally collides with left key name `sym` when mapped!
  px: t.Float64, // intentionally collides with left non-key column `px`
});

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof ChdfError) return err.code;
    throw err;
  }
  return "no error";
};

test("SYN1: record-shorthand filter expands to core eq/isIn ANDed with identical planHash and skips undefined", () => {
  const short = orders.filter({ sym: "SPY", side: ["BUY", "SELL"], qty: 100 });
  const explicit = orders.filter((r) => [r.sym.eq("SPY"), r.side.isIn(["BUY", "SELL"]), r.qty.eq(100)]);
  assert.equal(planHash(short.toIR()), planHash(explicit.toIR()));
  assert.equal(canonicalize(short.toIR()), canonicalize(explicit.toIR()));

  // Placeholder values bind through eq with full domain/optional semantics (S25, S26).
  const withParam = orders.filter({ sym: param("s"), side: param.optional("side") });
  const explicitParam = orders.filter((r) => [r.sym.eq(param("s")), r.side.eq(param.optional("side"))]);
  assert.equal(planHash(withParam.toIR()), planHash(explicitParam.toIR()));

  // Undefined entries are skipped; empty record is a no-op returning the same frame.
  const skipped = orders.filter({ sym: "SPY", side: undefined });
  assert.equal(planHash(skipped.toIR()), planHash(orders.filter((r) => r.sym.eq("SPY")).toIR()));
  assert.equal(orders.filter({}), orders);
  assert.equal(orders.filter({ sym: undefined }), orders);

  // Mixing record shorthand with predicates and callbacks in variadic filter(...).
  const mixed = orders.filter({ side: "BUY" }, (r) => r.qty.gt(10), orders.c.px.lt(500));
  const mixedExp = orders.filter((r) => [r.side.eq("BUY"), r.qty.gt(10), r.px.lt(500)]);
  assert.equal(planHash(mixed.toIR()), planHash(mixedExp.toIR()));

  // Refusals: unknown column, NULL literal (S5), invalid enum value (S25), __proto__ (#51).
  assert.equal(codeOf(() => orders.filter({ bogus: 1 } as never)), "E-NAME");
  assert.equal(codeOf(() => orders.filter({ note: null } as never)), "E-TYPE");
  assert.equal(codeOf(() => orders.filter({ side: "HOLD" } as never)), "E-VALUE");
  assert.equal(codeOf(() => orders.filter({ __proto__: orders.c.qty } as never)), "E-NAME");
});

test("SYN1: direct record overloads on select, assign, agg, groupBy().agg(), and resample().agg() match callback plans", () => {
  // select({ alias: "col" }) and mixed expressions
  const selShort = orders.select({ id: "order_id", symbol: "sym", notional: orders.c.px.mul(orders.c.qty) });
  const selCb = orders.select((r) => ({ id: r.order_id, symbol: r.sym, notional: r.px.mul(r.qty) }));
  assert.equal(planHash(selShort.toIR()), planHash(selCb.toIR()));
  assert.equal(canonicalize(selShort.toIR()), canonicalize(selCb.toIR()));

  // assign({ ... })
  const asgShort = orders.assign({ one: lit(1, t.Int32), notional: orders.c.px.mul(orders.c.qty) });
  const asgCb = orders.assign((r) => ({ one: lit(1, t.Int32), notional: r.px.mul(r.qty) }));
  assert.equal(planHash(asgShort.toIR()), planHash(asgCb.toIR()));

  // Frame.agg({ ... })
  const aggShort = orders.agg({ n: count(), total_qty: orders.c.qty.sum() });
  const aggCb = orders.agg((r) => ({ n: count(), total_qty: r.qty.sum() }));
  assert.equal(planHash(aggShort.toIR()), planHash(aggCb.toIR()));

  // Grouped.agg({ ... })
  const grpShort = orders.groupBy("sym").agg({ n: count(), max_px: orders.c.px.max() });
  const grpCb = orders.groupBy("sym").agg((r) => ({ n: count(), max_px: r.px.max() }));
  assert.equal(planHash(grpShort.toIR()), planHash(grpCb.toIR()));

  // Resampled.agg({ ... })
  const resShort = orders.resample("5m", { on: "ts", by: ["sym"] }).agg({ n: count() });
  const resCb = orders.resample("5m", { on: "ts", by: ["sym"] }).agg(() => ({ n: count() }));
  assert.equal(planHash(resShort.toIR()), planHash(resCb.toIR()));

  // Mixed record + column-name select (decision 0188) matches callback select.
  const selMixed = orders.select({ id: "order_id" }, "sym");
  const selMixedCb = orders.select((r) => ({ id: r.order_id, sym: r.sym }));
  assert.equal(planHash(selMixed.toIR()), planHash(selMixedCb.toIR()));
  assert.equal(canonicalize(selMixed.toIR()), canonicalize(selMixedCb.toIR()));

  // Refusals: empty select record, extra arg on callback select, non-record / Ex / __proto__.
  assert.equal(codeOf(() => orders.select({} as never)), "E-TYPE");
  assert.equal(codeOf(() => (orders as unknown as { select(...a: unknown[]): unknown }).select((r: { order_id: unknown }) => ({ id: r.order_id }), "sym")), "E-TYPE");
  assert.equal(codeOf(() => orders.select({ id: "nope" } as never)), "E-NAME");
  assert.equal(codeOf(() => orders.assign(orders.c.qty as never)), "E-TYPE");
  assert.equal(codeOf(() => orders.assign({ __proto__: orders.c.qty } as never)), "E-NAME");
  assert.equal(codeOf(() => orders.agg(count() as never)), "E-TYPE");
  assert.equal(codeOf(() => orders.select({ __proto__: orders.c.order_id } as never)), "E-NAME");
});

test("SYN1: asc/desc helpers, SortOps methods, and sortBy callbacks expand identically in sortBy and orderBy", () => {
  const s1 = orders.sortBy(desc("px", { nulls: "first" }), asc("order_id"));
  const s2 = orders.sortBy((r) => [r.px.desc({ nulls: "first" }), r.order_id.asc()]);
  const s3 = orders.sortBy({ by: "px", dir: "desc", nulls: "first" }, { by: "order_id", dir: "asc" });
  assert.equal(planHash(s1.toIR()), planHash(s3.toIR()));
  assert.equal(planHash(s2.toIR()), planHash(s3.toIR()));
  assert.equal(canonicalize(s1.toIR()), canonicalize(s3.toIR()));
  assert.equal(canonicalize(s2.toIR()), canonicalize(s3.toIR()));

  // Single-item callback in sortBy
  const single = orders.sortBy((r) => r.ts.desc());
  assert.equal(planHash(single.toIR()), planHash(orders.sortBy({ by: "ts", dir: "desc" }).toIR()));

  // Expression target in top-level desc(...)
  const exprSort = orders.sortBy(desc(orders.c.px.mul(orders.c.qty)));
  assert.equal(planHash(exprSort.toIR()), planHash(orders.sortBy((r) => r.px.mul(r.qty).desc()).toIR()));

  // Inside orderBy of reductions, ranks, and latestBy
  const aggOrder = orders.groupBy("sym").agg((r) => ({
    latest_px: r.px.last({ orderBy: [r.ts.desc(), r.order_id.asc()] }),
    first_px: r.px.first({ orderBy: desc("ts") }),
  }));
  const aggOrderExp = orders.groupBy("sym").agg((r) => ({
    latest_px: r.px.last({ orderBy: [{ by: r.ts, dir: "desc" }, { by: r.order_id, dir: "asc" }] }),
    first_px: r.px.first({ orderBy: [{ by: "ts", dir: "desc" }] }),
  }));
  assert.equal(planHash(aggOrder.toIR()), planHash(aggOrderExp.toIR()));

  const rankOrder = orders.assign({ rn: rowNumber({ orderBy: [desc("px"), asc("order_id")] }).over({ by: "sym" }), rk: rank({ orderBy: desc("px") }).over() });
  const rankOrderExp = orders.assign({ rn: rowNumber({ orderBy: [{ by: "px", dir: "desc" }, "order_id"] }).over({ by: "sym" }), rk: rank({ orderBy: [{ by: "px", dir: "desc" }] }).over() });
  assert.equal(planHash(rankOrder.toIR()), planHash(rankOrderExp.toIR()));

  const latOrder = orders.latestBy({ key: "sym", orderBy: [desc("ts"), asc("order_id")] });
  const latOrderExp = orders.latestBy({ key: "sym", orderBy: [{ by: "ts", dir: "desc" }, "order_id"] });
  assert.equal(planHash(latOrder.toIR()), planHash(latOrderExp.toIR()));

  // Reduction cannot be sorted with .desc() / .asc()
  assert.equal(codeOf(() => (orders.c.px.sum() as unknown as { desc(): unknown }).desc()), "E-COMBO");
  assert.equal(codeOf(() => desc(orders.c.px.sum() as never)), "E-COMBO");
  assert.equal(codeOf(() => desc("px", { nulls: "middle" as never })), "E-TYPE");
  assert.equal(codeOf(() => asc("sym", { collate: "en" })), "no error");
  assert.equal(codeOf(() => orders.sortBy(asc("px", { collate: "en" }))), "E-TYPE");
});

test("SYN1: leftJoin, semiJoin, antiJoin and mapped-key joins expand to core nodes, preserve S9/roles/where, and handle collisions", () => {
  const rightSame = tableRef("syn1", "right_same", { sym: t.String, sector: t.String, px: t.Float64 });

  // Convenience join verbs produce identical plans and roles to join(..., { how }).
  assert.equal(planHash(orders.leftJoin(rightSame, { on: "sym", expect: "m:1" }).toIR()), planHash(orders.join(rightSame, { on: "sym", how: "left", expect: "m:1" }).toIR()));
  assert.equal(planHash(orders.semiJoin(rightSame, { on: "sym" }).toIR()), planHash(orders.join(rightSame, { on: "sym", how: "semi" }).toIR()));
  assert.equal(planHash(orders.antiJoin(rightSame, { on: "sym" }).toIR()), planHash(orders.join(rightSame, { on: "sym", how: "anti" }).toIR()));
  assert.deepEqual(orders.leftJoin(rightSame, { on: "sym" }).roles(), orders.join(rightSame, { on: "sym", how: "left" }).roles());

  // Identity map { sym: "sym" } emits zero extra rename node.
  const idMap = orders.leftJoin(rightSame, { on: { sym: "sym" }, expect: "m:1" });
  assert.equal(planHash(idMap.toIR()), planHash(orders.leftJoin(rightSame, { on: "sym", expect: "m:1" }).toIR()));

  // Mapped key with colliding non-key right column (`symbols` has both key `ticker` and non-key `sym` + `px`).
  const mappedLeft = orders.leftJoin(symbols, {
    on: { sym: "ticker" },
    suffix: "_ref",
    expect: "m:1",
    where: (l) => l.px.gt(0),
  });
  assert.deepEqual(Object.keys(mappedLeft.c), ["order_id", "sym", "side", "qty", "px", "ts", "note", "sector", "sym_ref", "px_ref"]);
  const bytesLeft = canonicalize(mappedLeft.toIR());
  assert.equal(canonicalize(loadPlan(bytesLeft, { mode: "safe" })), bytesLeft);
  assert.match(mappedLeft.sql().sql, /LEFT JOIN/);

  // Two-sided `where` with remapped right-side key (`r.ticker`) and colliding column (`r.sym`) compiles on inner join.
  const mappedInner = orders.join(symbols, {
    on: { sym: "ticker" },
    suffix: "_ref",
    expect: "m:1",
    where: (l, r) => l.px.lt(r.px).and(r.ticker.ne("")).and(r.sym.ne("BAD")),
  });
  assert.deepEqual(Object.keys(mappedInner.c), ["order_id", "sym", "side", "qty", "px", "ts", "note", "sector", "sym_ref", "px_ref"]);
  const bytes = canonicalize(mappedInner.toIR());
  assert.equal(canonicalize(loadPlan(bytes, { mode: "safe" })), bytes);
  assert.match(mappedInner.sql().sql, /INNER JOIN/);

  // Uniqueness proof on right key carries through mapped-key rename, avoiding A-FANOUT.
  const uniqueRight = symbols.expect(law.unique("ticker"), { assume: true });
  const joinedUnique = orders.leftJoin(uniqueRight, { on: { sym: "ticker" } });
  assert.equal(joinedUnique.advise().some((a) => a.code === "A-FANOUT"), false);

  // Swapped key names { a: "b", b: "a" } expand cleanly via simultaneous rename.
  const a = tableRef("syn1", "a", { x: t.UInt32, y: t.UInt32 });
  const b = tableRef("syn1", "b", { x: t.UInt32, y: t.UInt32, z: t.String });
  const swapped = a.join(b, { on: { x: "y", y: "x" } });
  assert.deepEqual(Object.keys(swapped.c), ["x", "y", "z"]);
  assert.ok(swapped.sql().sql.includes("JOIN"));

  // Collision into an already-existing suffixed column on left throws E-DUPCOL (S9).
  const leftWithSuffix = tableRef("syn1", "ls", { sym: t.String, sym_right: t.String });
  assert.equal(codeOf(() => leftWithSuffix.leftJoin(symbols, { on: { sym: "ticker" } })), "E-DUPCOL");

  // Semi/anti join with colliding right column still works cleanly (no right cols in output).
  const antiColliding = orders.antiJoin(symbols, { on: { sym: "ticker" }, where: (l, r) => l.px.lt(r.px) });
  assert.deepEqual(Object.keys(antiColliding.c), Object.keys(orders.c));

  // Refusals: empty map, unknown left/right key, duplicate right key, incompatible types (S27).
  assert.equal(codeOf(() => orders.join(symbols, { on: {} as never })), "E-TYPE");
  assert.equal(codeOf(() => orders.join(symbols, { on: { nope: "ticker" } as never })), "E-NAME");
  assert.equal(codeOf(() => orders.join(symbols, { on: { sym: "nope" } as never })), "E-NAME");
  assert.equal(codeOf(() => orders.join(symbols, { on: { sym: "ticker", side: "ticker" } as never })), "E-DUPCOL");
  assert.equal(codeOf(() => orders.join(symbols, { on: { qty: "ticker" } as never })), "E-TYPE");
});

test("SYN1: computed groupBy keys write directly to core aggregate node and preserve roles and Pass 1 replay", () => {
  const byExpr = orders
    .groupBy((r) => ({ bucket: r.qty.floordiv(10), side: r.side }))
    .agg({ n: count(), total: orders.c.qty.sum() });
  assert.deepEqual(Object.keys(byExpr.c), ["bucket", "side", "n", "total"]);
  const ir = byExpr.toIR();
  assert.equal(ir.root.kind, "aggregate");
  // Round-trip through canonical JSON + loadPlan (L11) and compile SQL cleanly.
  const bytes = canonicalize(ir);
  assert.equal(canonicalize(loadPlan(bytes, { mode: "safe" })), bytes);
  assert.match(byExpr.sql().sql, /GROUP BY/);

  // Direct object form on groupBy produces identical planHash.
  const byObj = orders.groupBy({ bucket: orders.c.qty.floordiv(10), side: orders.c.side }).agg({ n: count(), total: orders.c.qty.sum() });
  assert.equal(planHash(byObj.toIR()), planHash(ir));

  // Roles: snapshot summed with eventTime among computed group keys is admitted, and without it refused (E-ROLE).
  const snap = orders.withRoles({ eventTime: "ts", measures: [["px", { kind: "snapshot", entityKey: ["sym"] }]] });
  const atInstant = snap.groupBy((r) => ({ ts: r.ts, bucket: r.qty.floordiv(10) })).agg((r) => ({ total_px: r.px.sum() }));
  assert.ok(atInstant.sql().sql.includes("GROUP BY"));
  assert.equal(codeOf(() => snap.groupBy((r) => ({ bucket: r.qty.floordiv(10) })).agg((r) => ({ total_px: r.px.sum() }))), "E-ROLE");

  // Refusals: reduction inside group key (E-COMBO), __proto__ (#51).
  assert.equal(codeOf(() => orders.groupBy((r) => ({ bad: r.qty.sum() as never }))), "E-COMBO");
  assert.equal(codeOf(() => orders.groupBy({ __proto__: orders.c.qty } as never)), "E-NAME");
});

test("SYN1 [fixture]: live ClickHouse execution of all SYN1 ergonomics over dogfood tables and mapped-key joins", async () => {
  const engine = load(fixture);
  const snapshot = committed(COMMITTED.dogfood);
  const conn = await connect({ url: "http://embedded.invalid", transport: engine.transport(), snapshot });
  try {
    // 1. Mapped-key leftJoin + record filter + select rename + callback sortBy
    const { issues, pulls } = db.chdf;
    const mappedClosing = pulls
      .filter({ state: "open" }, (r) => r.closes.notNull())
      .leftJoin(issuesWithStatus().select("number", "status", "milestone"), { on: { closes: "number" }, expect: "m:1" })
      .select({ pull: "number", title: "title", issue: "closes", status: "status", milestone: "milestone" })
      .sortBy((r) => [r.pull.asc()]);
    const tb1 = await conn.attach(mappedClosing as never).collect();
    assert.deepEqual(
      [...tb1.rows()].map((r: any) => [r.pull, r.issue, r.status, r.milestone]),
      [
        [14, 3, "doing", "M0"],
        [23, 4, "ready", "M0"],
      ],
    );

    // 2. Mapped-key antiJoin with array-shorthand filter + desc sort
    const unclaimed = issuesWithStatus()
      .filter({ state: "open", status: ["ready", "doing"] }, (r) => r.milestone.ne(""))
      .antiJoin(pulls.filter({ state: "open" }, (r) => r.closes.notNull()), { on: { number: "closes" } })
      .select({ issue: "number", status: "status" })
      .sortBy(desc("issue"));
    const tb2 = await conn.attach(unclaimed as never).collect();
    const issueNums = [...tb2.rows()].map((r: any) => r.issue);
    assert.equal(issueNums.includes(3), false, "#3 has open PR #14");
    assert.equal(issueNums.includes(4), false, "#4 has open PR #23");
    assert.equal(issueNums.includes(17), true, "#17 is doing with no open PR");
    // Descending order verified
    for (let i = 1; i < issueNums.length; i++) assert.ok(issueNums[i - 1] > issueNums[i]);

    // 3. Computed groupBy + direct object agg + desc() sort on ClickHouse
    const byDecade = issues
      .filter({ state: "open" })
      .groupBy((r) => ({ bucket: r.number.floordiv(10) }))
      .agg({ n: count() })
      .sortBy(desc("n"), asc("bucket"));
    const tb3 = await conn.attach(byDecade as never).collect();
    assert.ok(tb3.numRows >= 2);
    assert.equal(tb3.meta.complete, true);

    // 4. Colliding non-key column + mapped key + where remapping on real ClickHouse
    engine.create("syn1");
    engine.exec("CREATE TABLE syn1.l (k UInt32, v String, p Float64) ENGINE = Memory");
    engine.exec("CREATE TABLE syn1.r (rk UInt32, k String, p Float64) ENGINE = Memory");
    engine.load("syn1.l", [
      { k: 1, v: "a", p: 10 },
      { k: 2, v: "b", p: 50 },
    ]);
    engine.load("syn1.r", [
      { rk: 1, k: "tag1", p: 20 },
      { rk: 2, k: "tag2", p: 30 },
    ]);
    const lt = tableRef("syn1", "l", { k: t.UInt32, v: t.String, p: t.Float64 });
    const rt = tableRef("syn1", "r", { rk: t.UInt32, k: t.String, p: t.Float64 });
    const q = lt
      .join(rt, { on: { k: "rk" }, suffix: "_r", where: (l, r) => l.p.lt(r.p).and(r.k.ne("")) })
      .sortBy(asc("k"));
    const res = engine.run(q, {}, {}, {}, NOW);
    assert.deepEqual(res, [{ k: "1", v: "a", p: "10", k_r: "tag1", p_r: "20" }]);
  } finally {
    await conn.disconnect();
  }
});
