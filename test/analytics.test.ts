// Tests for `@chdf/chdf/packs/analytics` (§3.2, §5.6; #422, decision 0138).
// Verifies every export end-to-end against embedded ClickHouse (`chdb`) under default and JIT settings.

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { canonicalize, ChdfError, connect, loadPlan, planHash, rollup, t, tableRef, toLocal, type ColType, type CountCol, type Frame, type LocalFrame, type Table, type TBool, type TFloat, type TStr, type TTime } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  abTest,
  analytics,
  attribution,
  cohortLtv,
  dauMau,
  eventRoles,
  funnel,
  retention,
  sessionize,
  userPaths,
} from "../src/packs/analytics.ts";

const DB = "analytics_pack_test";
let db: Engine;

function num(v: string | null | undefined, label = ""): number {
  const n = Number(v);
  assert.ok(v !== null && v !== undefined && Number.isFinite(n), `${label}: expected finite number, got ${String(v)}`);
  return n;
}

function closeTo(actual: string | null | undefined, expected: number, tol = 1e-9, label = ""): void {
  const n = num(actual, label);
  const err = Math.abs(n - expected);
  assert.ok(err <= tol * Math.max(1, Math.abs(expected)), `${label}: expected ${expected} ± ${tol}, got ${n} (|err| = ${err})`);
}

function boolVal(v: string | null | undefined): boolean {
  return v === "true" || v === "1";
}

/** Reference complementary error function erfc(x) for analytical A/B test checks. */
function refErfc(x: number): number {
  // Abramowitz & Stegun 7.1.26 (max error < 1.5e-7)
  const a = Math.abs(x);
  const tVal = 1 / (1 + 0.3275911 * a);
  const poly =
    tVal * (0.254829592 + tVal * (-0.284496736 + tVal * (1.421413741 + tVal * (-1.453152027 + tVal * 1.061405429))));
  const res = poly * Math.exp(-a * a);
  return x >= 0 ? res : 2 - res;
}

const RUN_SESSIONS: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }];

before(() => {
  db = new Engine();
  db.create(DB);

  // 1. Funnel events (DateTime + DateTime64 + Date)
  db.exec(`CREATE TABLE ${DB}.funnel_events (
    user_id String,
    timestamp DateTime('UTC'),
    ts64 DateTime64(3, 'UTC'),
    day Date,
    event String,
    channel String,
    amount Float64
  ) ENGINE = Memory`);

  // Channel 'organic':
  //   u1: view(00:00:00.100) -> cart(00:00:00.500) -> buy(00:10:00.000) [all 3 within 1h, strictly increasing ms]
  //   u2: view(00:00:00.000) -> other(00:01:00.000) -> cart(00:02:00.000) [default=2, strict_order=1]
  //   u3: view(00:00:00.000) -> cart(00:00:00.000) [same ts: default=2, strict_increase=1]
  //   u4: view(00:00:00.000) -> cart(02:00:00.000) [outside 1h window -> stage=1]
  // Channel 'paid':
  //   u5: view(00:00) -> cart(00:01) -> cart(00:02) -> buy(00:05)
  //       [strict_deduplication stops at repeated middle step 'cart' -> stage=2; default/strict_increase=3]
  //   u6: view(00:00) -> cart(00:05) -> buy(00:15) [stage=3]
  db.exec(`INSERT INTO ${DB}.funnel_events VALUES
    ('u1', '2026-01-01 00:00:00', '2026-01-01 00:00:00.100', '2026-01-01', 'view',  'organic', 0),
    ('u1', '2026-01-01 00:00:01', '2026-01-01 00:00:00.500', '2026-01-01', 'cart',  'organic', 0),
    ('u1', '2026-01-01 00:10:00', '2026-01-01 00:10:00.000', '2026-01-01', 'buy',   'organic', 120),
    ('u2', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', '2026-01-01', 'view',  'organic', 0),
    ('u2', '2026-01-01 00:01:00', '2026-01-01 00:01:00.000', '2026-01-01', 'other', 'organic', 0),
    ('u2', '2026-01-01 00:02:00', '2026-01-01 00:02:00.000', '2026-01-01', 'cart',  'organic', 0),
    ('u3', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', '2026-01-01', 'view',  'organic', 0),
    ('u3', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', '2026-01-01', 'cart',  'organic', 0),
    ('u4', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', '2026-01-01', 'view',  'organic', 0),
    ('u4', '2026-01-01 02:00:00', '2026-01-01 02:00:00.000', '2026-01-02', 'cart',  'organic', 0),
    ('u5', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', '2026-01-01', 'view',  'paid',    0),
    ('u5', '2026-01-01 00:01:00', '2026-01-01 00:01:00.000', '2026-01-01', 'cart',  'paid',    0),
    ('u5', '2026-01-01 00:02:00', '2026-01-01 00:02:00.000', '2026-01-01', 'cart',  'paid',    0),
    ('u5', '2026-01-01 00:05:00', '2026-01-01 00:05:00.000', '2026-01-01', 'buy',   'paid',    50),
    ('u6', '2026-01-01 00:00:00', '2026-01-01 00:00:00.000', '2026-01-01', 'view',  'paid',    0),
    ('u6', '2026-01-01 00:05:00', '2026-01-01 00:05:00.000', '2026-01-01', 'cart',  'paid',    0),
    ('u6', '2026-01-01 00:15:00', '2026-01-01 00:15:00.000', '2026-01-01', 'buy',   'paid',    200)`);

  // 2. Cohort retention events
  db.exec(`CREATE TABLE ${DB}.ret_events (
    user_id String,
    timestamp DateTime('UTC'),
    event String,
    plan String
  ) ENGINE = Memory`);

  // Cohort 2026-01-01 (3 signup users: u1, u2, u3):
  //   u1: signup Day 0, active Day 0 (twice!), active Day 1 (twice!), active Day 2
  //   u2: signup Day 0, active Day 0, active Day 2
  //   u3: signup Day 0, NEVER active (no 'active' event at all -> must stay in cohort_size=3, contribute 0 not NULL)
  // Cohort 2026-01-02 (2 signup users: u4, u5):
  //   u4: signup Day 1, active Day 1, active Day 2
  //   u5: signup Day 1, active Day 1
  db.exec(`INSERT INTO ${DB}.ret_events VALUES
    ('u1', '2026-01-01 09:00:00', 'signup', 'pro'),
    ('u1', '2026-01-01 10:00:00', 'active', 'pro'),
    ('u1', '2026-01-01 15:00:00', 'active', 'pro'),
    ('u1', '2026-01-02 08:00:00', 'active', 'pro'),
    ('u1', '2026-01-02 20:00:00', 'active', 'pro'),
    ('u1', '2026-01-03 11:00:00', 'active', 'pro'),
    ('u2', '2026-01-01 11:00:00', 'signup', 'pro'),
    ('u2', '2026-01-01 12:00:00', 'active', 'pro'),
    ('u2', '2026-01-03 09:00:00', 'active', 'pro'),
    ('u3', '2026-01-01 14:00:00', 'signup', 'pro'),
    ('u4', '2026-01-02 09:00:00', 'signup', 'free'),
    ('u4', '2026-01-02 10:00:00', 'active', 'free'),
    ('u4', '2026-01-03 10:00:00', 'active', 'free'),
    ('u5', '2026-01-02 11:00:00', 'signup', 'free'),
    ('u5', '2026-01-02 12:00:00', 'active', 'free')`);

  // 3. Sessionization events
  db.exec(`CREATE TABLE ${DB}.sess_events (
    user_id String,
    timestamp DateTime('UTC'),
    event String
  ) ENGINE = Memory`);

  // u1: 10:00 (s1), 10:15 (s1, +15m <= 30m), 10:45 (s1, +30m == 30m -> SAME session!),
  //     11:15:01 (s2, +30m01s > 30m -> NEW session!), 11:25:01 (s2, +10m)
  // u2: 12:00 (s1), 13:00 (s2, +60m > 30m)
  db.exec(`INSERT INTO ${DB}.sess_events VALUES
    ('u1', '2026-01-01 10:00:00', 'open'),
    ('u1', '2026-01-01 10:15:00', 'click'),
    ('u1', '2026-01-01 10:45:00', 'scroll'),
    ('u1', '2026-01-01 11:15:01', 'open'),
    ('u1', '2026-01-01 11:25:01', 'buy'),
    ('u2', '2026-01-01 12:00:00', 'open'),
    ('u2', '2026-01-01 13:00:00', 'open')`);

  // 4. DAU / WAU / MAU stickiness events
  db.exec(`CREATE TABLE ${DB}.active_events (
    user_id String,
    timestamp DateTime('UTC'),
    platform String
  ) ENGINE = Memory`);

  // Exact day boundaries:
  // Jan 01: u1 (2x), u2 -> DAU=2, WAU=2, MAU=2
  // Jan 02: u1          -> DAU=1, WAU=2 (u1,u2), MAU=2
  // Jan 08: u3          -> DAU=1, WAU=2 (u1 on Jan 2 = 6d ago < 7; u2 on Jan 1 = 7d ago OUT!), MAU=3 (u1,u2,u3)
  // Jan 31: u1          -> DAU=1, WAU=1 (u1), MAU=2 (u1 on Jan 2/31, u3 on Jan 8; u2 on Jan 1 = 30d ago OUT!)
  db.exec(`INSERT INTO ${DB}.active_events VALUES
    ('u1', '2026-01-01 09:00:00', 'ios'),
    ('u1', '2026-01-01 18:00:00', 'ios'),
    ('u2', '2026-01-01 12:00:00', 'ios'),
    ('u1', '2026-01-02 10:00:00', 'ios'),
    ('u3', '2026-01-08 10:00:00', 'ios'),
    ('u1', '2026-01-31 10:00:00', 'ios')`);

  // 5. Marketing attribution touches & conversions
  db.exec(`CREATE TABLE ${DB}.touches (
    user_id String,
    timestamp DateTime('UTC'),
    channel String
  ) ENGINE = Memory`);

  db.exec(`CREATE TABLE ${DB}.conversions (
    user_id String,
    timestamp DateTime('UTC'),
    revenue Float64,
    region String
  ) ENGINE = Memory`);

  // u1:
  //   touch 'search' @ Jan 01 00:00 (14d before conv1 -> 2 half-lives when halfLife=7d -> w=0.25)
  //   touch 'email'  @ Jan 08 00:00 ( 7d before conv1 -> 1 half-life  when halfLife=7d -> w=0.50)
  //   touch 'direct' @ Jan 15 00:00 ( 0d before conv1 -> 0 half-lives when halfLife=7d -> w=1.00)
  //   touch 'future' @ Jan 20 00:00 (POST-conversion! MUST NEVER LEAK!)
  //   conv1 @ Jan 15 00:00, revenue=175.0, region='US'
  //   -> time_decay sum_w = 1.75: search=25, email=50, direct=100!
  // u2:
  //   touch 'stale'  @ Dec 01 00:00 (45d before conv -> OUTSIDE 30d window!)
  //   touch 'social' @ Jan 10 00:00 (5d before conv -> INSIDE 30d window)
  //   conv2 @ Jan 15 00:00, revenue=100.0, region='US'
  // u3:
  //   touch 'stale'  @ Nov 01 00:00 (75d before conv -> OUTSIDE 30d window -> unattributed!)
  //   conv3 @ Jan 15 00:00, revenue=50.0, region='EU'
  db.exec(`INSERT INTO ${DB}.touches VALUES
    ('u1', '2026-01-01 00:00:00', 'search'),
    ('u1', '2026-01-08 00:00:00', 'email'),
    ('u1', '2026-01-15 00:00:00', 'direct'),
    ('u1', '2026-01-20 00:00:00', 'future_leak'),
    ('u2', '2025-12-01 00:00:00', 'stale_old'),
    ('u2', '2026-01-10 00:00:00', 'social'),
    ('u3', '2025-11-01 00:00:00', 'stale_old')`);

  db.exec(`INSERT INTO ${DB}.conversions VALUES
    ('u1', '2026-01-15 00:00:00', 175.0, 'US'),
    ('u2', '2026-01-15 00:00:00', 100.0, 'US'),
    ('u3', '2026-01-15 00:00:00',  50.0, 'EU')`);

  // 6. A/B test experiment table (proportion + continuous)
  db.exec(`CREATE TABLE ${DB}.ab_exp (
    variant String,
    converted Bool,
    conv_u8 UInt8,
    spend Float64,
    segment String
  ) ENGINE = Memory`);

  // control:   n=100, 20 conversions (rate=0.20)
  // winner:    n=100, 40 conversions (rate=0.40) -> lift=0.20, se=sqrt(0.2*0.8/100 + 0.4*0.6/100)=sqrt(0.004)=0.06324555..., z=3.16227766..., p~0.001565 (significant!)
  // flat:      n=100, 22 conversions (rate=0.22) -> lift=0.02, se=sqrt(0.0016+0.001716)=0.05758472..., z=0.347314..., p~0.728 (NOT significant!)
  const abValues: string[] = [];
  for (let i = 0; i < 100; i++) {
    const c = i < 20 ? 1 : 0;
    const spend = 10 + (i % 5); // mean = 12, sample var = 200/99 = 2.020202...
    abValues.push(`('control', ${c === 1 ? "true" : "false"}, ${c}, ${spend}, 'all')`);
  }
  for (let i = 0; i < 100; i++) {
    const c = i < 40 ? 1 : 0;
    const spend = 15 + (i % 5); // mean = 17, sample var = 200/99 = 2.020202...
    abValues.push(`('winner', ${c === 1 ? "true" : "false"}, ${c}, ${spend}, 'all')`);
  }
  for (let i = 0; i < 100; i++) {
    const c = i < 22 ? 1 : 0;
    const spend = 10.1 + (i % 5); // mean = 12.1
    abValues.push(`('flat', ${c === 1 ? "true" : "false"}, ${c}, ${spend}, 'all')`);
  }
  db.exec(`INSERT INTO ${DB}.ab_exp VALUES ${abValues.join(",")}`);
});

const funnelEvents = tableRef(DB, "funnel_events", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  ts64: t.DateTime64(3, "UTC"),
  day: t.Date,
  event: t.String,
  channel: t.String,
  amount: t.Float64,
});

const retEvents = tableRef(DB, "ret_events", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  event: t.String,
  plan: t.String,
});

const sessEvents = tableRef(DB, "sess_events", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  event: t.String,
});

const activeEvents = tableRef(DB, "active_events", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  platform: t.String,
});

const touchesTbl = tableRef(DB, "touches", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  channel: t.String,
});

const convsTbl = tableRef(DB, "conversions", {
  user_id: t.String,
  timestamp: t.DateTime("UTC"),
  revenue: t.Float64,
  region: t.String,
});

const abTbl = tableRef(DB, "ab_exp", {
  variant: t.String,
  converted: t.Bool,
  conv_u8: t.UInt8,
  spend: t.Float64,
  segment: t.String,
});

test("L12 [fixture]: analytics.eventRoles declares eventTime, entityKeys, dimensions, additive measures, and nonAdditive guards", () => {
  const roled = funnelEvents.withRoles(
    eventRoles({
      time: "timestamp",
      entity: "user_id",
      event: "event",
      channel: "channel",
      measure: "amount",
      currency: "USD",
    }),
  );
  const info = roled.roles().roles;
  assert.equal(info.eventTime, "timestamp");
  assert.deepEqual(info.entityKeys, ["user_id"]);
  assert.deepEqual(
    (info.dimensions ?? []).map(([c]) => c),
    ["event", "channel"],
  );
  assert.equal(info.measures?.length, 1);
  assert.equal(info.measures?.[0]?.[0], "amount");
  assert.equal(info.measures?.[0]?.[1].kind, "additive");

  // rollup() sums additive revenue cleanly
  const rolled = db.run(roled.pipe(rollup({ by: ["channel"] })).sortBy("channel"));
  assert.equal(rolled.length, 2);
  closeTo(rolled[0]!.amount, 120, 1e-9, "organic revenue");
  closeTo(rolled[1]!.amount, 250, 1e-9, "paid revenue");

  // nonAdditive guard blocks .sum() / .mean() with E-ROLE
  const nonAdd = funnelEvents.withRoles(eventRoles({ nonAdditive: "amount" }));
  assert.throws(() => nonAdd.groupBy("channel").agg((r) => ({ s: r.amount.sum() })).sql(), /E-ROLE/);
  assert.equal(analytics.eventRoles, eventRoles);
});

test("§5.6, L8, L9, L11, L12 [fixture]: analytics.funnel executes ClickHouse windowFunnel across modes, timestamp types, named/predicate steps, and role guards", () => {
  // 1. Default mode grouped by channel with named + predicate steps
  const qDefault = funnelEvents.pipe(
    funnel({
      steps: [
        { name: "view", match: "view" },
        { name: "cart", match: "cart" },
        { name: "buy", match: (r) => r.event!.eq("buy").and(r.amount!.gt(0)) },
      ],
      window: "1h",
      by: "channel",
    }),
  );
  assert.ok(qDefault.sql().sql.includes("windowFunnel("), "must lower to native ClickHouse windowFunnel");

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qDefault, session);
    assert.equal(rows.length, 2);
    // organic: u1(3), u2(2), u3(2), u4(1) -> view=4, cart=3, buy=1
    assert.equal(rows[0]!.channel, "organic");
    assert.equal(num(rows[0]!.view_users), 4);
    assert.equal(num(rows[0]!.cart_users), 3);
    assert.equal(num(rows[0]!.buy_users), 1);
    closeTo(rows[0]!.view_rate, 1.0);
    closeTo(rows[0]!.cart_rate, 0.75);
    closeTo(rows[0]!.buy_rate, 0.25);
    closeTo(rows[0]!.cart_conv, 0.75);
    closeTo(rows[0]!.cart_dropoff, 0.25);
    closeTo(rows[0]!.buy_conv, 1 / 3);
    closeTo(rows[0]!.buy_dropoff, 2 / 3);

    // paid: u5(3), u6(3) -> view=2, cart=2, buy=2
    assert.equal(rows[1]!.channel, "paid");
    assert.equal(num(rows[1]!.view_users), 2);
    assert.equal(num(rows[1]!.cart_users), 2);
    assert.equal(num(rows[1]!.buy_users), 2);
    closeTo(rows[1]!.buy_rate, 1.0);
    closeTo(rows[1]!.buy_dropoff, 0.0);
  }

  // 2. strict_order: u2 has 'other' between view and cart -> organic cart_users drops from 3 to 2
  const strictOrderRows = db.run(
    funnelEvents.pipe(funnel({ steps: ["view", "cart", "buy"], window: "1h", by: "channel", mode: "strict_order" })),
  );
  assert.equal(num(strictOrderRows[0]!.step_2_users), 2, "strict_order drops u2 (intervening 'other')");

  // 3. strict_deduplication: u5 has repeated middle step 'cart' -> paid reaches step 2 (2 users) but drops step 3 from 2 to 1
  const strictDedupRows = db.run(
    funnelEvents.pipe(funnel({ steps: ["view", "cart", "buy"], window: "1h", by: "channel", mode: "strict_deduplication" })),
  );
  assert.equal(num(strictDedupRows[1]!.step_2_users), 2, "strict_deduplication reaches cart before duplicate");
  assert.equal(num(strictDedupRows[1]!.step_3_users), 1, "strict_deduplication drops u5 before buy due to duplicate cart");

  // 4. strict_increase on DateTime64(3): u1 (00:00:00.100 -> 00:00:00.500) PASSES, u3 (00:00:00.000 -> 00:00:00.000) DROPS!
  const strictInc64 = db.run(
    funnelEvents.pipe(
      funnel({ steps: ["view", "cart", "buy"], window: "1h", time: "ts64", by: "channel", mode: "strict_increase" }),
    ),
  );
  // organic: u1(3, sub-second strictly increasing!), u2(2), u3(1, equal ts dropped), u4(1) -> step_2=2, step_3=1
  assert.equal(num(strictInc64[0]!.step_2_users), 2, "strict_increase on DateTime64 preserves u1 sub-second order and drops u3");
  assert.equal(num(strictInc64[0]!.step_3_users), 1);

  // 5. Whole-table funnel (no `by`) and Date timestamp column
  const whole = db.run(funnelEvents.pipe(funnel({ steps: ["view", "cart", "buy"], window: "1h" })));
  assert.equal(whole.length, 1);
  assert.equal(num(whole[0]!.step_1_users), 6);
  assert.equal(num(whole[0]!.step_2_users), 5);
  assert.equal(num(whole[0]!.step_3_users), 3);

  const byDate = db.run(funnelEvents.pipe(funnel({ steps: ["view", "cart"], window: "12h", time: "day" })));
  assert.equal(byDate.length, 1);
  assert.equal(num(byDate[0]!.step_1_users), 6);
  assert.equal(num(byDate[0]!.step_2_users), 5, "u4 cart is next day (24h > 12h), other 5 are same day (0s <= 12h)");

  // 6. Roles guard conversion rates & drop-off from naive averaging (L12), while rollup() recomputes exact ratio!
  assert.throws(() => qDefault.agg((r) => ({ bad: r.buy_rate!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qDefault.agg((r) => ({ bad: r.buy_dropoff!.mean() })).sql(), /E-ROLE/);
  const rolledFunnel = db.run(qDefault.pipe(rollup({ columns: ["view_users", "buy_users", "buy_rate"] })));
  // Total across organic (1/4) + paid (2/2) = 3/6 = 0.5 (NOT naive average (0.25+1.0)/2 = 0.625!)
  closeTo(rolledFunnel[0]!.buy_rate, 0.5, 1e-9, "rollup recomputes sum(buy_users)/sum(view_users) = 0.5");

  // 7. L11 safe mode succeeds with zero allowFunctions and ledger() records zero assumptions (H-35, decision 0223)
  const planJson = canonicalize(qDefault.toIR());
  const safeLoaded = loadPlan(planJson, { mode: "safe" });
  assert.equal(planHash(safeLoaded), planHash(qDefault.toIR()));
  assert.deepEqual(qDefault.ledger().entries, []);
});

test("§5.6, L9, L11, L12 [fixture]: analytics.retention computes exact cohort matrix with deduplicated multi-event buckets, zero non-returners, and ratio roles", () => {
  const qRet = retEvents.pipe(
    retention({
      periods: 3,
      every: "1d",
      startEvent: "signup",
      returnEvent: "active",
    }),
  );

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qRet, session);
    assert.equal(rows.length, 2);

    // Cohort 2026-01-01: u1, u2, u3 -> cohort_size=3
    //   p0 = 2 (u1 counted ONCE despite 2 events, u2=1, u3=0) -> r0 = 2/3
    //   p1 = 1 (u1 counted ONCE despite 2 events) -> r1 = 1/3
    //   p2 = 2 (u1, u2) -> r2 = 2/3
    //   p3 = 0 (NOT NULL!) -> r3 = 0.0
    assert.equal(num(rows[0]!.cohort_size), 3);
    assert.equal(num(rows[0]!.p0), 2);
    assert.equal(num(rows[0]!.p1), 1);
    assert.equal(num(rows[0]!.p2), 2);
    assert.equal(num(rows[0]!.p3), 0);
    closeTo(rows[0]!.r0, 2 / 3);
    closeTo(rows[0]!.r1, 1 / 3);
    closeTo(rows[0]!.r2, 2 / 3);
    closeTo(rows[0]!.r3, 0.0);

    // Cohort 2026-01-02: u4, u5 -> cohort_size=2
    //   p0 = 2, p1 = 1 (u4), p2 = 0, p3 = 0
    assert.equal(num(rows[1]!.cohort_size), 2);
    assert.equal(num(rows[1]!.p0), 2);
    assert.equal(num(rows[1]!.p1), 1);
    assert.equal(num(rows[1]!.p2), 0);
    assert.equal(num(rows[1]!.p3), 0);
    closeTo(rows[1]!.r0, 1.0);
    closeTo(rows[1]!.r1, 0.5);
    closeTo(rows[1]!.r2, 0.0);
    closeTo(rows[1]!.r3, 0.0);
  }

  // Grouped by `plan` + predicate returnEvent + default all-events startEvent
  const byPlan = db.run(
    retEvents.pipe(
      retention({
        periods: 2,
        every: "1d",
        by: "plan",
        startEvent: (r) => r.event!.eq("signup"),
        returnEvent: (r) => r.event!.eq("active"),
      }),
    ),
  );
  assert.equal(byPlan.length, 2);
  assert.equal(byPlan[0]!.plan, "free");
  assert.equal(num(byPlan[0]!.cohort_size), 2);
  assert.equal(byPlan[1]!.plan, "pro");
  assert.equal(num(byPlan[1]!.cohort_size), 3);

  // Roles guard r1 from naive averaging; rollup computes weighted cohort retention (1+1)/(3+2) = 0.4
  assert.throws(() => qRet.agg((r) => ({ bad: r.r1!.mean() })).sql(), /E-ROLE/);
  const rolledRet = db.run(qRet.pipe(rollup({ columns: ["cohort_size", "p1", "r1"] })));
  closeTo(rolledRet[0]!.r1, 2 / 5, 1e-9, "rollup weighted r1 = (1+1)/(3+2) = 0.4");

  // 100% pure core IR (safe mode with zero allowFunctions)
  const loaded = loadPlan(canonicalize(qRet.toIR()), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(qRet.toIR()));
});

test("§5.6, L9, L11, L12 [fixture]: analytics.sessionize is 100% causal (checkCausal().ok === true) and produces exact session IDs and summaries", () => {
  const qTagged = sessEvents.pipe(sessionize({ gap: "30m" }));
  const causal = qTagged.checkCausal();
  assert.equal(causal.ok, true, `expected sessionize to be 100% causal, got: ${JSON.stringify(causal)}`);
  assert.deepEqual(causal.violations, []);
  assert.deepEqual(causal.opaque, []);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qTagged.sortBy("user_id", "timestamp"), session);
    assert.deepEqual(
      rows.map((r) => ({ u: r.user_id, ev: r.event, num: num(r.session_num), id: r.session_id })),
      [
        { u: "u1", ev: "open",   num: 1, id: "u1:1" },
        { u: "u1", ev: "click",  num: 1, id: "u1:1" },
        { u: "u1", ev: "scroll", num: 1, id: "u1:1" }, // exact 30m gap stays in session 1
        { u: "u1", ev: "open",   num: 2, id: "u1:2" }, // 30m01s > 30m starts session 2
        { u: "u1", ev: "buy",    num: 2, id: "u1:2" },
        { u: "u2", ev: "open",   num: 1, id: "u2:1" },
        { u: "u2", ev: "open",   num: 2, id: "u2:2" },
      ],
    );
  }

  // summarize: true produces per-session start, end, duration_s, event_count
  const qSum = sessEvents.pipe(sessionize({ gap: "30m", summarize: true }));
  assert.equal(qSum.checkCausal().ok, true);
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qSum, session);
    assert.equal(rows.length, 4);
    assert.equal(rows[0]!.session_id, "u1:1");
    assert.equal(num(rows[0]!.event_count), 3);
    closeTo(rows[0]!.duration_s, 2700, 1e-9, "u1:1 duration 45m = 2700s");
    assert.equal(rows[1]!.session_id, "u1:2");
    assert.equal(num(rows[1]!.event_count), 2);
    closeTo(rows[1]!.duration_s, 600, 1e-9, "u1:2 duration 10m = 600s");
    assert.equal(rows[2]!.session_id, "u2:1");
    assert.equal(num(rows[2]!.event_count), 1);
    closeTo(rows[2]!.duration_s, 0, 1e-9, "single-event session duration = 0s");
  }

  // Pure core IR (safe mode with zero allowFunctions)
  assert.equal(planHash(loadPlan(canonicalize(qTagged.toIR()), { mode: "safe" })), planHash(qTagged.toIR()));
  assert.equal(planHash(loadPlan(canonicalize(qSum.toIR()), { mode: "safe" })), planHash(qSum.toIR()));
});

test("§5.6, L9, L11, L12 [fixture]: analytics.dauMau computes exact DAU/WAU/MAU stickiness, supports approx HLL and by, and guards all outputs as nonAdditive", () => {
  const qExact = activeEvents.pipe(dauMau());

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qExact, session);
    assert.equal(rows.length, 4);
    // Jan 01: DAU=2, WAU=2, MAU=2
    assert.equal(num(rows[0]!.dau), 2);
    assert.equal(num(rows[0]!.wau), 2);
    assert.equal(num(rows[0]!.mau), 2);
    closeTo(rows[0]!.dau_wau_ratio, 1.0);
    closeTo(rows[0]!.dau_mau_ratio, 1.0);
    // Jan 02: DAU=1, WAU=2, MAU=2
    assert.equal(num(rows[1]!.dau), 1);
    assert.equal(num(rows[1]!.wau), 2);
    assert.equal(num(rows[1]!.mau), 2);
    closeTo(rows[1]!.dau_wau_ratio, 0.5);
    closeTo(rows[1]!.dau_mau_ratio, 0.5);
    // Jan 08: DAU=1, WAU=2 (u1 Jan 2 = 6d ago; u2 Jan 1 = 7d ago OUT), MAU=3
    assert.equal(num(rows[2]!.dau), 1);
    assert.equal(num(rows[2]!.wau), 2);
    assert.equal(num(rows[2]!.mau), 3);
    closeTo(rows[2]!.dau_wau_ratio, 0.5);
    closeTo(rows[2]!.dau_mau_ratio, 1 / 3);
    // Jan 31: DAU=1, WAU=1, MAU=2 (u2 Jan 1 = 30d ago OUT)
    assert.equal(num(rows[3]!.dau), 1);
    assert.equal(num(rows[3]!.wau), 1);
    assert.equal(num(rows[3]!.mau), 2);
    closeTo(rows[3]!.dau_wau_ratio, 1.0);
    closeTo(rows[3]!.dau_mau_ratio, 0.5);
  }

  // Grouped by platform + approx: true uses ClickHouse uniq() (HLL)
  const qApprox = activeEvents.pipe(dauMau({ by: "platform", approx: true }));
  assert.ok(qApprox.sql().sql.includes("uniq(") && !qApprox.sql().sql.includes("uniqExact("), "approx: true lowers to uniq()");
  const approxRows = db.run(qApprox);
  assert.equal(approxRows.length, 4);
  assert.equal(approxRows[0]!.platform, "ios");
  assert.equal(num(approxRows[2]!.mau), 3);

  // All outputs tagged nonAdditive -> .sum() and .mean() fail with E-ROLE
  assert.throws(() => qExact.agg((r) => ({ bad: r.dau!.sum() })).sql(), /E-ROLE/);
  assert.throws(() => qExact.agg((r) => ({ bad: r.mau!.sum() })).sql(), /E-ROLE/);
  assert.throws(() => qExact.agg((r) => ({ bad: r.dau_mau_ratio!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qExact.agg((r) => ({ bad: r.dau_wau_ratio!.mean() })).sql(), /E-ROLE/);

  // Pure core IR
  assert.equal(planHash(loadPlan(canonicalize(qExact.toIR()), { mode: "safe" })), planHash(qExact.toIR()));
});

test("§5.6, L9, L11, L12 [fixture]: analytics.attribution verifies causal last_touch (asofJoin), first_touch, and 100%-normalized time_decay on ClickHouse", () => {
  // 1. last_touch (causal backward asofJoin — zero post-conversion leakage, passes checkCausal())
  const qLast = attribution(touchesTbl, convsTbl, { model: "last_touch", window: "30d", value: "revenue" });
  const causal = qLast.checkCausal();
  assert.equal(causal.ok, true, `last_touch attribution must be causal, got: ${JSON.stringify(causal)}`);
  assert.deepEqual(causal.violations, []);
  assert.deepEqual(causal.opaque, []);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qLast, session);
    // u1 -> direct (175), u2 -> social (100), u3 -> outside 30d window (excluded); future_leak NEVER matched!
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.channel, "direct");
    closeTo(rows[0]!.attributed_conversions, 1.0);
    closeTo(rows[0]!.attributed_value, 175.0);
    closeTo(rows[0]!.conversion_share, 0.5);
    assert.equal(rows[1]!.channel, "social");
    closeTo(rows[1]!.attributed_conversions, 1.0);
    closeTo(rows[1]!.attributed_value, 100.0);
    closeTo(rows[1]!.conversion_share, 0.5);
  }

  // 2. first_touch (earliest touch within 30d window: u1 -> search 175, u2 -> social 100)
  const qFirst = attribution(touchesTbl, convsTbl, { model: "first_touch", window: "30d", value: "revenue", by: "region" });
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qFirst, session);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.region, "US");
    assert.equal(rows[0]!.channel, "search");
    closeTo(rows[0]!.attributed_conversions, 1.0);
    closeTo(rows[0]!.attributed_value, 175.0);
    assert.equal(rows[1]!.channel, "social");
    closeTo(rows[1]!.attributed_conversions, 1.0);
    closeTo(rows[1]!.attributed_value, 100.0);
  }

  // 3. time_decay (halfLife=7d: u1 weights 0.25, 0.50, 1.00 -> sum=1.75 -> search=25, email=50, direct=100; u2 -> social=100)
  const qDecay = attribution(touchesTbl, convsTbl, { model: "time_decay", window: "30d", halfLife: "7d", value: "revenue" });
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qDecay, session);
    const byCh = Object.fromEntries(rows.map((r) => [r.channel!, r]));
    assert.equal(rows.length, 4);
    assert.equal(byCh["future_leak"], undefined, "post-conversion touch must never receive credit");
    assert.equal(byCh["stale_old"], undefined, "touch outside window must never receive credit");
    closeTo(byCh["direct"]!.attributed_conversions, 1.0 / 1.75, 1e-9, "direct conv credit");
    closeTo(byCh["direct"]!.attributed_value, 100.0, 1e-9, "direct value credit");
    closeTo(byCh["email"]!.attributed_conversions, 0.5 / 1.75, 1e-9, "email conv credit");
    closeTo(byCh["email"]!.attributed_value, 50.0, 1e-9, "email value credit");
    closeTo(byCh["search"]!.attributed_conversions, 0.25 / 1.75, 1e-9, "search conv credit");
    closeTo(byCh["search"]!.attributed_value, 25.0, 1e-9, "search value credit");
    closeTo(byCh["social"]!.attributed_conversions, 1.0, 1e-9, "social conv credit");
    closeTo(byCh["social"]!.attributed_value, 100.0, 1e-9, "social value credit");

    // Credit conservation: sums to exactly 2.0 conversions and 275.0 revenue
    const totConv = rows.reduce((acc, r) => acc + num(r.attributed_conversions), 0);
    const totVal = rows.reduce((acc, r) => acc + num(r.attributed_value), 0);
    assert.ok(Math.abs(totConv - 2.0) < 1e-9, `expected total attributed_conversions = 2.0, got ${totConv}`);
    assert.ok(Math.abs(totVal - 275.0) < 1e-9, `expected total attributed_value = 275.0, got ${totVal}`);
  }

  // Roles guard conversion_share as nonAdditive
  assert.throws(() => qLast.agg((r) => ({ bad: r.conversion_share!.mean() })).sql(), /E-ROLE/);

  // Pure core IR across all 3 models
  for (const f of [qLast, qFirst, qDecay]) {
    assert.equal(planHash(loadPlan(canonicalize(f.toIR()), { mode: "safe" })), planHash(f.toIR()));
  }
});

test("§5.6, L9, L11, L12 [fixture]: analytics.abTest verifies exact proportion and continuous Welch z-scores, erfc p-values, CIs, and nonAdditive roles", () => {
  // 1. Conversion proportion z-test (Bool column)
  const qProp = abTbl.pipe(abTest({ variant: "variant", control: "control", converted: "converted", alpha: 0.05 }));
  assert.ok(qProp.sql().sql.includes("erfc(") && qProp.sql().sql.includes("sqrt("), "uses core sqrt() and erfc()");

  const seWinner = Math.sqrt((0.4 * 0.6) / 100 + (0.2 * 0.8) / 100);
  const pPoolWinner = (40 + 20) / (100 + 100);
  const sePoolWinner = Math.sqrt(pPoolWinner * (1 - pPoolWinner) * (1 / 100 + 1 / 100));
  const zWinner = 0.2 / sePoolWinner;
  const pWinner = refErfc(Math.abs(zWinner) / Math.SQRT2);
  const zCrit95 = 1.959963984540054;

  const seFlat = Math.sqrt((0.22 * 0.78) / 100 + (0.2 * 0.8) / 100);
  const pPoolFlat = (22 + 20) / (100 + 100);
  const sePoolFlat = Math.sqrt(pPoolFlat * (1 - pPoolFlat) * (1 / 100 + 1 / 100));
  const zFlat = 0.02 / sePoolFlat;
  const pFlat = refErfc(Math.abs(zFlat) / Math.SQRT2);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qProp, session);
    const byV = Object.fromEntries(rows.map((r) => [r.variant!, r]));
    assert.equal(rows.length, 3);

    // control arm
    assert.equal(num(byV["control"]!.n), 100);
    assert.equal(num(byV["control"]!.conversions), 20);
    closeTo(byV["control"]!.rate, 0.2);
    closeTo(byV["control"]!.lift, 0.0);
    closeTo(byV["control"]!.z_score, 0.0);
    closeTo(byV["control"]!.p_value, 1.0);
    assert.equal(boolVal(byV["control"]!.significant), false);

    // winner arm (statistically significant)
    assert.equal(num(byV["winner"]!.conversions), 40);
    closeTo(byV["winner"]!.rate, 0.4);
    closeTo(byV["winner"]!.control_rate, 0.2);
    closeTo(byV["winner"]!.lift, 0.2);
    closeTo(byV["winner"]!.relative_lift, 1.0);
    closeTo(byV["winner"]!.se, seWinner, 1e-9, "winner se");
    closeTo(byV["winner"]!.z_score, zWinner, 1e-9, "winner z_score");
    closeTo(byV["winner"]!.p_value, pWinner, 1e-6, "winner p_value");
    closeTo(byV["winner"]!.ci_low, 0.2 - zCrit95 * seWinner, 1e-7, "winner ci_low");
    closeTo(byV["winner"]!.ci_high, 0.2 + zCrit95 * seWinner, 1e-7, "winner ci_high");
    assert.equal(boolVal(byV["winner"]!.significant), true);

    // flat arm (not statistically significant)
    closeTo(byV["flat"]!.lift, 0.02);
    closeTo(byV["flat"]!.se, seFlat, 1e-9, "flat se");
    closeTo(byV["flat"]!.z_score, zFlat, 1e-9, "flat z_score");
    closeTo(byV["flat"]!.p_value, pFlat, 1e-6, "flat p_value");
    assert.equal(boolVal(byV["flat"]!.significant), false);
  }

  // Also works with numeric 0/1 converted column
  const qPropU8 = abTbl.pipe(abTest({ converted: "conv_u8" }));
  const u8Rows = db.run(qPropU8);
  const u8Win = u8Rows.find((r) => r.variant === "winner")!;
  closeTo(u8Win.z_score, zWinner, 1e-9, "UInt8 converted matches Bool converted");

  // 2. Continuous metric Welch z-test with `by` stratification
  const qCont = abTbl.pipe(abTest({ variant: "variant", control: "control", metric: "spend", by: "segment", alpha: 0.05 }));
  const sampleVar = 200 / 99; // variance of 20 repeats of [0,1,2,3,4] with ddof=1
  const seCont = Math.sqrt(sampleVar / 100 + sampleVar / 100);
  const zContWin = 5.0 / seCont;
  const zContFlat = 0.1 / seCont;

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qCont, session);
    const byV = Object.fromEntries(rows.map((r) => [r.variant!, r]));
    assert.equal(rows.length, 3);
    assert.equal(byV["winner"]!.segment, "all");
    closeTo(byV["control"]!.mean, 12.0);
    closeTo(byV["winner"]!.mean, 17.0);
    closeTo(byV["winner"]!.variance, sampleVar, 1e-9, "sample variance ddof=1");
    closeTo(byV["winner"]!.lift, 5.0);
    closeTo(byV["winner"]!.se, seCont, 1e-9, "continuous Welch se");
    closeTo(byV["winner"]!.z_score, zContWin, 1e-9, "continuous winner z");
    assert.equal(boolVal(byV["winner"]!.significant), true);

    closeTo(byV["flat"]!.lift, 0.1);
    closeTo(byV["flat"]!.z_score, zContFlat, 1e-9, "continuous flat z");
    assert.equal(boolVal(byV["flat"]!.significant), false);
  }

  // 3. Roles guard statistical outputs as nonAdditive / ratio (zero naive averaging!)
  assert.throws(() => qProp.agg((r) => ({ bad: r.rate!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qProp.agg((r) => ({ bad: r.lift!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qProp.agg((r) => ({ bad: r.z_score!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qProp.agg((r) => ({ bad: r.p_value!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qCont.agg((r) => ({ bad: r.mean!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qCont.agg((r) => ({ bad: r.p_value!.sum() })).sql(), /E-ROLE/);

  // 4. Pure core IR (zero fn.* escape hatches -> safe mode passes with zero allowFunctions)
  assert.equal(planHash(loadPlan(canonicalize(qProp.toIR()), { mode: "safe" })), planHash(qProp.toIR()));
  assert.equal(planHash(loadPlan(canonicalize(qCont.toIR()), { mode: "safe" })), planHash(qCont.toIR()));
});

test("§5.6, L1 [fixture]: packs/analytics enforces strict takes() allowlists, frame/column validation, LocalFrame guards, and zero raw TypeErrors on fuzz inputs", () => {
  const expectErr = (fn: () => unknown, expectedCode: string, pattern?: RegExp): void => {
    assert.throws(fn, (err: unknown) => {
      assert.ok(err instanceof ChdfError, `expected ChdfError, got ${String(err)}`);
      assert.equal(err.code, expectedCode, `expected ${expectedCode}, got ${err.code}: ${err.message}`);
      if (pattern) {
        const full = `${err.message} ${err.suggestion ?? ""}`;
        assert.match(full, pattern);
      }
      return true;
    });
  };

  // 1. All 7 exports reject unknown/misspelled option keys with E-TYPE + spelling suggestions
  expectErr(() => eventRoles({ timestamp: "timestamp" } as never), "E-TYPE", /time/);
  expectErr(() => funnel({ steps: ["a", "b"], window: "1h", window_s: 3600 } as never), "E-TYPE", /window/);
  expectErr(() => retention({ periods: 7, start_event: "signup" } as never), "E-TYPE", /startEvent/);
  expectErr(() => sessionize({ session_id_col: "sid" } as never), "E-TYPE", /sessionIdCol/);
  expectErr(() => dauMau({ approximate: true } as never), "E-TYPE", /approx/);
  expectErr(() => attribution(touchesTbl, convsTbl, { half_life: "7d" } as never), "E-TYPE", /halfLife/);
  expectErr(() => abTest({ metricCol: "spend" } as never), "E-TYPE", /metric/);

  // 2. Domain & option invariant checks
  expectErr(() => funnel({ steps: ["only_one"], window: "1h" }), "E-TYPE", /at least 2/);
  expectErr(() => funnel({ steps: [{ name: "dup", match: "a" }, { name: "dup", match: "b" }], window: "1h" }), "E-TYPE", /duplicate/);
  expectErr(() => funnel({ steps: ["a", "b"], window: "1h", mode: "bogus" as never }), "E-TYPE", /strict_order/);
  expectErr(() => retention({ periods: 0 }), "E-TYPE", /between 1/);
  expectErr(() => retention({ periods: 100 }), "E-TYPE", /between 1/);
  expectErr(() => sessionize({ sessionIdCol: "sid", sessionNumCol: "sid" }), "E-TYPE", /must differ/);
  expectErr(() => attribution(touchesTbl, convsTbl, { model: "linear" as never }), "E-TYPE", /time_decay/);
  expectErr(() => abTest({ converted: "converted", metric: "spend" }), "E-TYPE", /both/);
  expectErr(() => abTest({ alpha: 1.5 }), "E-TYPE", /between 0 and 1/);
  expectErr(() => abTest({ alpha: 0 }), "E-TYPE", /between 0 and 1/);
  expectErr(() => eventRoles({ entity: [] }), "E-TYPE", /at least one/);
  expectErr(() => eventRoles({ measure: "x", nonAdditive: "x" }), "E-TYPE", /more than once/);

  // 3. Missing column checks fail cleanly with E-NAME + suggestions
  expectErr(() => funnelEvents.pipe(funnel({ steps: ["view", "buy"], window: "1h", entity: "user_idd" })), "E-NAME", /user_id/);
  expectErr(() => retEvents.pipe(retention({ periods: 2, time: "timestmp" })), "E-NAME", /timestamp/);
  expectErr(() => sessEvents.pipe(sessionize({ entity: "usr_id" })), "E-NAME", /user_id/);
  expectErr(() => activeEvents.pipe(dauMau({ time: "ts" })), "E-NAME", /timestamp/);
  expectErr(() => attribution(touchesTbl, convsTbl, { value: "rev" }), "E-NAME", /revenue/);
  expectErr(() => abTbl.pipe(abTest({ metric: "spnd" })), "E-NAME", /spend/);

  // 4. Non-numeric column rejected with E-TYPE
  expectErr(() => attribution(touchesTbl, convsTbl, { value: "region" }), "E-TYPE", /numeric/);
  expectErr(() => abTbl.pipe(abTest({ metric: "variant" })), "E-TYPE", /numeric/);
  expectErr(() => abTbl.pipe(abTest({ converted: "variant" })), "E-TYPE", /Bool or numeric/);

  // 5. Non-Frame and LocalFrame rejections across all Frame-taking exports and returned FrameFns
  const localFrame = toLocal(
    fromRows([{ user_id: "u1", timestamp: "2026-01-01", event: "view" }], {
      columns: { user_id: t.String, timestamp: t.String, event: t.String },
    }),
  );
  const badFrames: unknown[] = [undefined, null, 0, 42, "events", {}, []];
  const funnelFn = funnel({ steps: ["view", "buy"], window: "1h" });
  const localEnabledFns = [
    retention({ periods: 3 }),
    sessionize({ gap: "30m" }),
    dauMau(),
    abTest(),
    attribution(convsTbl),
    attribution(convsTbl, {}),
  ];
  for (const fn of [funnelFn, ...localEnabledFns]) {
    for (const bad of badFrames) {
      expectErr(() => (fn as (f: unknown) => unknown)(bad), "E-TYPE", /Frame/);
    }
  }
  // funnel now supports LocalFrame and still validates temporal timestamp dtype offline (H-35, decision 0223)
  expectErr(() => (funnelFn as (f: unknown) => unknown)(localFrame), "E-TYPE", /Date, DateTime/);
  for (const bad of badFrames) {
    expectErr(() => attribution(bad as never, convsTbl), "E-TYPE", /Frame/);
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      expectErr(() => attribution(touchesTbl, bad as never), "E-TYPE", /Frame/);
    }
    expectErr(() => attribution(touchesTbl, bad as never, {}), "E-TYPE", /Frame/);
  }

  // 6. Fuzz inputs across all 7 exports: zero raw TypeError / RangeError / ReferenceError ever!
  const fuzzVals: unknown[] = [null, undefined, 0, -1, NaN, Infinity, "", "bad", true, false, [], {}, { unknownKey: 1 }];
  for (const v of fuzzVals) {
    const calls: (() => unknown)[] = [
      () => eventRoles(v as never),
      () => funnel(v as never),
      () => retention(v as never),
      () => sessionize(v as never),
      () => dauMau(v as never),
      () => attribution(v as never, v as never, v as never),
      () => attribution(touchesTbl, convsTbl, v as never),
      () => abTest(v as never),
    ];
    for (const call of calls) {
      try {
        call();
      } catch (err) {
        assert.ok(
          err instanceof ChdfError,
          `Expected ChdfError on fuzz input ${JSON.stringify(v)}, got ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`,
        );
      }
    }
  }
});

test("§5.6, L9, L11 [fixture]: H3 P0-10 analytics.{retention, dauMau, attribution} preserve NULL rows in nullable by grouping columns under join_use_nulls=0 and 1", () => {
  db.exec(`CREATE TABLE ${DB}.null_by_events (
    user_id String,
    timestamp DateTime('UTC'),
    event String,
    grp Nullable(String)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.null_by_events VALUES
    ('u1', '2026-01-01 09:00:00', 'signup', NULL),
    ('u1', '2026-01-01 10:00:00', 'active', NULL),
    ('u1', '2026-01-02 10:00:00', 'active', NULL),
    ('u2', '2026-01-01 09:00:00', 'signup', 'pro'),
    ('u2', '2026-01-01 10:00:00', 'active', 'pro')`);

  const nullByTbl = tableRef(DB, "null_by_events", {
    user_id: t.String,
    timestamp: t.DateTime("UTC"),
    event: t.String,
    grp: t.Nullable(t.String),
  });

  db.exec(`CREATE TABLE ${DB}.null_by_touches (
    user_id String,
    timestamp DateTime('UTC'),
    channel String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.null_by_touches VALUES
    ('u1', '2026-01-01 00:00:00', 'search'),
    ('u2', '2026-01-01 00:00:00', 'direct')`);

  db.exec(`CREATE TABLE ${DB}.null_by_convs (
    user_id String,
    timestamp DateTime('UTC'),
    revenue Float64,
    region Nullable(String)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.null_by_convs VALUES
    ('u1', '2026-01-02 00:00:00', 100.0, NULL),
    ('u2', '2026-01-02 00:00:00',  50.0, NULL)`);

  const nbT = tableRef(DB, "null_by_touches", { user_id: t.String, timestamp: t.DateTime("UTC"), channel: t.String });
  const nbC = tableRef(DB, "null_by_convs", {
    user_id: t.String,
    timestamp: t.DateTime("UTC"),
    revenue: t.Float64,
    region: t.Nullable(t.String),
  });

  const sessions: readonly Record<string, string | number>[] = [
    { join_use_nulls: 0 },
    { join_use_nulls: 1 },
    { min_count_to_compile_expression: 0 },
  ];

  // 1. retention with nullable by
  const qRet = nullByTbl.pipe(retention({ periods: 1, by: "grp", startEvent: "signup", returnEvent: "active" }));
  for (const session of sessions) {
    const rows = db.run(qRet, session);
    const nullRow = rows.find((r) => r.grp === null);
    assert.ok(nullRow, `retention must preserve grp=NULL cohort under ${JSON.stringify(session)}`);
    assert.equal(num(nullRow.cohort_size), 1);
    assert.equal(num(nullRow.p0), 1);
    assert.equal(num(nullRow.p1), 1);
    closeTo(nullRow.r0, 1.0);
    closeTo(nullRow.r1, 1.0);
  }

  // 2. dauMau with nullable by
  const qDau = nullByTbl.pipe(dauMau({ by: "grp" }));
  for (const session of sessions) {
    const rows = db.run(qDau, session);
    const nullRows = rows.filter((r) => r.grp === null);
    assert.equal(nullRows.length, 2, `dauMau must preserve grp=NULL rows under ${JSON.stringify(session)}`);
    assert.equal(num(nullRows[0]!.dau), 1);
    assert.equal(num(nullRows[1]!.wau), 1);
    assert.equal(num(nullRows[1]!.mau), 1);
  }

  // 3. attribution (last_touch, first_touch, time_decay) with nullable by
  for (const model of ["last_touch", "first_touch", "time_decay"] as const) {
    const qAttr = attribution(nbT, nbC, { model, value: "revenue", by: "region" });
    if (model === "last_touch") assert.equal(qAttr.checkCausal().ok, true);
    for (const session of sessions) {
      const rows = db.run(qAttr, session);
      assert.equal(rows.length, 2, `attribution(${model}) must preserve region=NULL rows under ${JSON.stringify(session)}`);
      for (const r of rows) {
        assert.equal(r.region, null);
        closeTo(r.conversion_share, 0.5, 1e-9, `attribution(${model}) region=NULL conversion_share`);
      }
    }
  }
});

test("§5.6, L9, L11 [fixture]: H3 P1 analytics.dauMau rounds day diffs across DST spring-forward (America/New_York 2026-03-08)", () => {
  db.exec(`CREATE TABLE ${DB}.dst_events (
    user_id String,
    timestamp DateTime('America/New_York')
  ) ENGINE = Memory`);
  // 2026-03-08 is America/New_York spring-forward (23-hour day).
  // 2026-03-02 -> 2026-03-09 is 7 calendar days (6.95833 elapsed days) -> u1 MUST NOT be in 2026-03-09 WAU!
  db.exec(`INSERT INTO ${DB}.dst_events VALUES
    ('u1', '2026-03-02 10:00:00'),
    ('u2', '2026-03-09 10:00:00')`);

  const dstTbl = tableRef(DB, "dst_events", {
    user_id: t.String,
    timestamp: t.DateTime("America/New_York"),
  });

  const q = dstTbl.pipe(dauMau({ tz: "America/New_York" }));
  for (const session of RUN_SESSIONS) {
    const rows = db.run(q, session);
    assert.equal(rows.length, 2);
    // 2026-03-09: DAU=1 (u2), WAU=1 (u1 is 7 calendar days prior -> OUT!), MAU=2 (u1, u2)
    assert.equal(num(rows[1]!.dau), 1);
    assert.equal(num(rows[1]!.wau), 1, "23-hour DST spring-forward day must not stretch WAU to 8 calendar days");
    assert.equal(num(rows[1]!.mau), 2);
  }
});

test("§5.6, L9, L11 [fixture]: H3 P1 analytics.sessionize isolates NULL timestamps, handles duplicate timestamps deterministically, and never fabricates uniqueOrder: true", () => {
  db.exec(`CREATE TABLE ${DB}.sess_edge (
    user_id String,
    timestamp Nullable(DateTime('UTC')),
    seq Int64,
    event String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.sess_edge VALUES
    ('u1', '2026-01-01 10:00:00', 1, 'a'),
    ('u1', '2026-01-01 10:00:00', 2, 'b'),
    ('u1', '2026-01-01 11:00:00', 3, 'c'),
    ('u1', NULL,                  4, 'null_ts'),
    ('u2', NULL,                  5, 'only_null')`);

  const edgeTbl = tableRef(DB, "sess_edge", {
    user_id: t.String,
    timestamp: t.Nullable(t.DateTime("UTC")),
    seq: t.Int64,
    event: t.String,
  });

  const qTagged = edgeTbl.pipe(sessionize({ gap: "30m", tieBreak: "seq" }));
  assert.equal(qTagged.checkCausal().ok, true);
  assert.equal(qTagged.roles().roles.uniqueOrder, undefined, "sessionize must NEVER fabricate uniqueOrder: true");
  assert.equal(qTagged.ledger().entries.length, 0, "sessionize without declared uniqueOrder must add zero assumed ledger entries");
  assert.throws(
    () => qTagged.assign((r) => ({ prev_ev: r.event.shift(1, { by: "user_id", orderBy: "timestamp" }) })).sql(),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ORDER",
    "downstream shift() must still require total order instead of trusting fabricated uniqueOrder: true",
  );

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qTagged.sortBy("user_id", "timestamp", "seq"), session);
    assert.equal(rows.length, 3, "NULL timestamp rows must be excluded");
    assert.deepEqual(
      rows.map((r) => ({ ev: r.event, num: num(r.session_num), id: r.session_id })),
      [
        { ev: "a", num: 1, id: "u1:1" },
        { ev: "b", num: 1, id: "u1:1" },
        { ev: "c", num: 2, id: "u1:2" },
      ],
    );
  }

  const qSum = edgeTbl.pipe(sessionize({ gap: "30m", summarize: true }));
  assert.equal(qSum.checkCausal().ok, true);
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qSum, session);
    assert.equal(rows.length, 2, "NULL timestamp user u2 must not spawn bogus session_start: null");
    assert.equal(rows[0]!.session_id, "u1:1");
    assert.equal(num(rows[0]!.event_count), 2);
    assert.equal(rows[1]!.session_id, "u1:2");
    assert.equal(num(rows[1]!.event_count), 1);
  }

  // tieBreak column validated via requireCol
  assert.throws(
    () => edgeTbl.pipe(sessionize({ tieBreak: "missing_seq" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME",
  );
});

test("§5.6, L9, L11 [fixture]: H3 P1 analytics.abTest uses pooled SE for 0% vs 100% proportion z-test and guards NULL variant significant", () => {
  db.exec(`CREATE TABLE ${DB}.ab_edge (
    variant Nullable(String),
    converted UInt8,
    spend Float64
  ) ENGINE = Memory`);
  const vals: string[] = [];
  for (let i = 0; i < 100; i++) vals.push(`('control', 0, ${10 + (i % 2)})`);
  for (let i = 0; i < 100; i++) vals.push(`('perfect', 1, ${20 + (i % 2)})`);
  for (let i = 0; i < 100; i++) vals.push(`('zero',    0, ${10 + (i % 2)})`);
  for (let i = 0; i < 100; i++) vals.push(`(NULL,      ${i < 50 ? 1 : 0}, ${25 + (i % 2)})`);
  db.exec(`INSERT INTO ${DB}.ab_edge VALUES ${vals.join(",")}`);

  const edgeAb = tableRef(DB, "ab_edge", {
    variant: t.Nullable(t.String),
    converted: t.UInt8,
    spend: t.Float64,
  });

  // 1. Proportion mode
  const qProp = edgeAb.pipe(abTest({ converted: "converted" }));
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qProp, session);
    const byV = new Map(rows.map((r) => [r.variant, r]));

    // 100/100 vs 0/100: p_pool = 0.5, se_pool = sqrt(0.5*0.5*(0.02)) = sqrt(0.005), z = 1 / sqrt(0.005) = 14.14213562...
    const perf = byV.get("perfect")!;
    closeTo(perf.se, 0.0, 1e-9, "unpooled Wald se is 0 for 0% vs 100%");
    closeTo(perf.z_score, 1.0 / Math.sqrt(0.005), 1e-9, "pooled z_score is finite and huge for 0% vs 100%");
    assert.ok(num(perf.p_value) < 1e-40, `expected tiny p_value, got ${perf.p_value}`);
    assert.equal(boolVal(perf.significant), true);

    // 0/100 vs 0/100: se = 0, z_score = 0, p_value = 1, significant = false
    const zero = byV.get("zero")!;
    closeTo(zero.se, 0.0);
    closeTo(zero.z_score, 0.0);
    closeTo(zero.p_value, 1.0);
    assert.equal(boolVal(zero.significant), false);

    // NULL variant (50/100 vs 0/100): significant must be non-null true (NEVER null!)
    const nullArm = byV.get(null)!;
    assert.notEqual(nullArm.significant, null);
    assert.equal(boolVal(nullArm.significant), true);
  }

  // 2. Continuous mode NULL variant guard
  const qCont = edgeAb.pipe(abTest({ metric: "spend" }));
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qCont, session);
    const nullArm = rows.find((r) => r.variant === null)!;
    assert.notEqual(nullArm.significant, null);
    assert.equal(boolVal(nullArm.significant), true);
  }
});

test("§5.6, L9, L11 [fixture]: H3 P2 retention filters NULL timestamps, attribution time_decay avoids Float64 underflow, and funnel validates temporal time dtype", () => {
  // 1. retention filters NULL timestamps (no bogus cohort: null row)
  db.exec(`CREATE TABLE ${DB}.ret_null_ts (
    user_id String,
    timestamp Nullable(DateTime('UTC')),
    event String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ret_null_ts VALUES
    ('u1', '2026-01-01 10:00:00', 'signup'),
    ('u2', NULL,                  'signup')`);
  const retNull = tableRef(DB, "ret_null_ts", {
    user_id: t.String,
    timestamp: t.Nullable(t.DateTime("UTC")),
    event: t.String,
  }).pipe(retention({ periods: 1 }));
  const retRows = db.run(retNull);
  assert.equal(retRows.length, 1);
  assert.notEqual(retRows[0]!.cohort, null);
  assert.equal(num(retRows[0]!.cohort_size), 1);

  // 2. attribution time_decay with extreme age/halfLife (window: 365d, halfLife: 1h) never underflows to 0.0
  db.exec(`CREATE TABLE ${DB}.decay_t (
    user_id String,
    timestamp DateTime('UTC'),
    channel String
  ) ENGINE = Memory`);
  db.exec(`CREATE TABLE ${DB}.decay_c (
    user_id String,
    timestamp DateTime('UTC'),
    revenue Float64
  ) ENGINE = Memory`);
  // Touches 365d (8760h) and 365d - 1h (8759h) before conversion: raw exp(-8759*ln2) underflows Float64 to 0!
  // Max-exponent shift preserves exact 2:1 ratio -> recent=2/3, older=1/3.
  db.exec(`INSERT INTO ${DB}.decay_t VALUES
    ('u1', '2025-01-01 00:00:00', 'older'),
    ('u1', '2025-01-01 01:00:00', 'recent')`);
  db.exec(`INSERT INTO ${DB}.decay_c VALUES
    ('u1', '2026-01-01 00:00:00', 300.0)`);

  const qDecay = attribution(
    tableRef(DB, "decay_t", { user_id: t.String, timestamp: t.DateTime("UTC"), channel: t.String }),
    tableRef(DB, "decay_c", { user_id: t.String, timestamp: t.DateTime("UTC"), revenue: t.Float64 }),
    { model: "time_decay", window: "365d", halfLife: "1h", value: "revenue" },
  );
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qDecay, session);
    const byCh = Object.fromEntries(rows.map((r) => [r.channel!, r]));
    closeTo(byCh["recent"]!.attributed_conversions, 2 / 3, 1e-9);
    closeTo(byCh["recent"]!.attributed_value, 200.0, 1e-9);
    closeTo(byCh["older"]!.attributed_conversions, 1 / 3, 1e-9);
    closeTo(byCh["older"]!.attributed_value, 100.0, 1e-9);
  }

  // 3. funnel validates temporal time dtype offline (E-TYPE on String or Float64)
  assert.throws(
    () => funnelEvents.pipe(funnel({ steps: ["view", "buy"], window: "1h", time: "event" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => funnelEvents.pipe(funnel({ steps: ["view", "buy"], window: "1h", time: "amount" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

test("§5.6, L9, L11, L12 [fixture]: analytics.retention supports calendar durations (1mo, 1q), weekStart alignment across DST, and role-defaulted entity/time", () => {
  // 1. Calendar "1mo" and "1q" cohorts across variable-length months (Dec 31d, Jan 31d, Feb 28d)
  db.exec(`CREATE TABLE ${DB}.ret_cal (
    account_id String,
    occurred_at DateTime('America/New_York'),
    event String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ret_cal VALUES
    ('a1', '2025-12-31 10:00:00', 'signup'),
    ('a1', '2026-01-31 10:00:00', 'active'),
    ('a1', '2026-02-28 10:00:00', 'active'),
    ('a2', '2025-12-05 10:00:00', 'signup'),
    ('a2', '2026-02-01 10:00:00', 'active'),
    ('a3', '2026-01-15 10:00:00', 'signup'),
    ('a3', '2026-04-02 10:00:00', 'active')`);

  const calTbl = tableRef(DB, "ret_cal", {
    account_id: t.String,
    occurred_at: t.DateTime("America/New_York"),
    event: t.String,
  }).withRoles(eventRoles({ time: "occurred_at", entity: "account_id", event: "event" }));

  // Role defaults time="occurred_at", entity="account_id" automatically!
  const qMonthly = calTbl.pipe(retention({ periods: 2, every: "1mo", startEvent: "signup", returnEvent: "active" }));
  assert.equal(planHash(loadPlan(canonicalize(qMonthly.toIR()), { mode: "safe" })), planHash(qMonthly.toIR()));
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qMonthly, session);
    assert.equal(rows.length, 2);
    // Dec cohort (a1, a2): size=2, p0=0, p1=1 (a1 in Jan), p2=2 (a1 & a2 in Feb)
    assert.equal(num(rows[0]!.cohort_size), 2);
    assert.equal(num(rows[0]!.p0), 0);
    assert.equal(num(rows[0]!.p1), 1);
    assert.equal(num(rows[0]!.p2), 2);
    // Jan cohort (a3): size=1, p1=0, p2=0
    assert.equal(num(rows[1]!.cohort_size), 1);
    assert.equal(num(rows[1]!.p2), 0);
  }

  const qQuarter = db.run(calTbl.pipe(retention({ periods: 1, every: "1q", startEvent: "signup", returnEvent: "active" })));
  // Q1-2026 (a3): returned in Q2-2026 -> p1 = 1
  const q1Row = qQuarter[1]!;
  assert.equal(num(q1Row.cohort_size), 1);
  assert.equal(num(q1Row.p1), 1);

  // 2. Week-aligned "1w" retention across 2026-03-08 America/New_York spring-forward DST
  db.exec(`CREATE TABLE ${DB}.ret_dst_week (
    user_id String,
    timestamp DateTime('America/New_York'),
    event String
  ) ENGINE = Memory`);
  // 2026-03-02 = Mon (before DST), 2026-03-08 = Sun (DST spring-forward 2am->3am), 2026-03-09 = Mon (after DST)
  db.exec(`INSERT INTO ${DB}.ret_dst_week VALUES
    ('u1', '2026-03-02 09:00:00', 'signup'),
    ('u1', '2026-03-08 23:00:00', 'active'),
    ('u1', '2026-03-09 00:30:00', 'active')`);

  const weekTbl = tableRef(DB, "ret_dst_week", {
    user_id: t.String,
    timestamp: t.DateTime("America/New_York"),
    event: t.String,
  });

  // Default weekStart: "monday": Mon Mar 2 + Sun Mar 8 share week cohort 2026-03-02 (p0=1), Mon Mar 9 is p1=1!
  const monRows = db.run(weekTbl.pipe(retention({ periods: 1, every: "1w", tz: "America/New_York", startEvent: "signup", returnEvent: "active" })));
  assert.equal(monRows.length, 1);
  assert.match(monRows[0]!.cohort!, /^2026-03-02/);
  assert.equal(num(monRows[0]!.p0), 1);
  assert.equal(num(monRows[0]!.p1), 1);

  // weekStart: "sunday": Mon Mar 2 is in Sun Mar 1 week, while Sun Mar 8 & Mon Mar 9 are in Sun Mar 8 week (p1=1, p0=0)!
  const sunRows = db.run(weekTbl.pipe(retention({ periods: 1, every: "1w", weekStart: "sunday", tz: "America/New_York", startEvent: "signup", returnEvent: "active" })));
  assert.equal(sunRows.length, 1);
  assert.match(sunRows[0]!.cohort!, /^2026-03-01/);
  assert.equal(num(sunRows[0]!.p0), 0);
  assert.equal(num(sunRows[0]!.p1), 1);

  // weekStart: "epoch": Thursday alignment -> 2026-02-26 (Mon Mar 2), 2026-03-05 (Sun Mar 8 & Mon Mar 9)
  const epRows = db.run(weekTbl.pipe(retention({ periods: 1, every: "1w", weekStart: "epoch", tz: "America/New_York", startEvent: "signup", returnEvent: "active" })));
  assert.match(epRows[0]!.cohort!, /^2026-02-26/);
  assert.equal(num(epRows[0]!.p1), 1);
});

test("§5.6, L9, L11, L12 [fixture]: analytics.abTest Welch continuous mode uses Student-t critical value and p-value for small-n", () => {
  db.exec(`CREATE TABLE ${DB}.ab_small (
    variant String,
    metric Float64
  ) ENGINE = Memory`);
  // control:    [10, 12, 14, 16] -> n=4, mean=13, var=20/3
  // borderline: [14, 16, 18, 20] -> n=4, mean=17, var=20/3 -> lift=4, se=sqrt(10/3)=1.825742, t=2.19089, df=6
  //   Normal zCrit(0.975)=1.96 would flag p=0.0285 < 0.05 (false positive!), while exact Student-t df=6 has tCrit=2.4469, p=0.0710 > 0.05!
  // clear_win:  [20, 22, 24, 26] -> n=4, mean=23, var=20/3 -> lift=10, t=5.4772, df=6 -> p < 0.002 (significant!)
  db.exec(`INSERT INTO ${DB}.ab_small VALUES
    ('control', 10), ('control', 12), ('control', 14), ('control', 16),
    ('borderline', 14), ('borderline', 16), ('borderline', 18), ('borderline', 20),
    ('clear_win', 20), ('clear_win', 22), ('clear_win', 24), ('clear_win', 26)`);

  const smallTbl = tableRef(DB, "ab_small", { variant: t.String, metric: t.Float64 });
  const qSmall = smallTbl.pipe(abTest({ metric: "metric", alpha: 0.05 }));
  assert.equal(planHash(loadPlan(canonicalize(qSmall.toIR()), { mode: "safe" })), planHash(qSmall.toIR()));

  const se = Math.sqrt(10 / 3);
  const tCritDf6 = 2.4469118511449692;
  for (const session of RUN_SESSIONS) {
    const rows = db.run(qSmall, session);
    const byV = Object.fromEntries(rows.map((r) => [r.variant!, r]));

    const b = byV["borderline"]!;
    closeTo(b.lift, 4.0);
    closeTo(b.se, se, 1e-6);
    closeTo(b.z_score, 4.0 / se, 1e-6);
    closeTo(b.ci_low, 4.0 - se * tCritDf6, 1e-4, "df=6 Student-t CI lower bound spans zero");
    closeTo(b.ci_high, 4.0 + se * tCritDf6, 1e-4, "df=6 Student-t CI upper bound");
    closeTo(b.p_value, 0.07102, 5e-4, "df=6 Student-t two-sided p-value");
    assert.equal(boolVal(b.significant), false, "small-n t=2.19 at df=6 must NOT reject at alpha=0.05");

    const w = byV["clear_win"]!;
    closeTo(w.p_value, 0.00155, 5e-4, "df=6 significant Student-t p-value");
    assert.equal(boolVal(w.significant), true);
    assert.ok(num(w.ci_low) > 0);
  }
});

test("§5.6 [fixture]: packs/analytics static output schemas for funnel, retention, dauMau, attribution, and abTest enforce compile-time E-NAME (#459)", () => {
  type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  type SchemaOf<F> = F extends Frame<infer S> ? S : never;
  const assertType = <_T extends true>(): void => {};

  const evTbl = tableRef(DB, "ana_static_ev", {
    user_id: t.String,
    timestamp: t.DateTime("UTC"),
    event: t.String,
    country: t.String,
  });
  const touchesTbl = tableRef(DB, "ana_static_touches", {
    user_id: t.String,
    timestamp: t.DateTime("UTC"),
    channel: t.String,
  });
  const convsTbl = tableRef(DB, "ana_static_convs", {
    user_id: t.String,
    timestamp: t.DateTime("UTC"),
    region: t.String,
    rev: t.Float64,
  });
  const abTbl = tableRef(DB, "ana_static_ab", {
    arm: t.String,
    converted: t.UInt8,
    rev: t.Float64,
  });

  const fnlF = evTbl.pipe(
    funnel({
      steps: [
        { name: "view", match: "view" },
        { name: "buy", match: "buy" },
      ],
      window: "1h",
      by: "country",
    }),
  );
  type FnlS = SchemaOf<typeof fnlF>;
  assertType<Exact<FnlS["country"], ColType<TStr, false>>>();
  assertType<Exact<FnlS["view_users"], CountCol>>();
  assertType<Exact<FnlS["buy_conv"], ColType<TFloat, false>>>();
  // @ts-expect-error named steps emit view_users, not step_1_users
  const _badFnl = (): unknown => fnlF.c.step_1_users;
  assert.equal(typeof _badFnl, "function");

  const retF = evTbl.pipe(retention({ periods: 2, by: "country" }));
  type RetS = SchemaOf<typeof retF>;
  assertType<Exact<RetS["cohort"], ColType<TTime, true>>>();
  assertType<Exact<RetS["cohort_size"], CountCol>>();
  assertType<Exact<RetS["p2"], CountCol>>();
  assertType<Exact<RetS["r2"], ColType<TFloat, false>>>();
  // @ts-expect-error periods: 2 emits p0..p2 only (not p3)
  const _badRet = (): unknown => retF.c.p3;
  assert.equal(typeof _badRet, "function");

  const dmF = evTbl.pipe(dauMau({ by: ["country"] }));
  type DmS = SchemaOf<typeof dmF>;
  assertType<Exact<DmS["country"], ColType<TStr, false>>>();
  assertType<Exact<DmS["day"], ColType<TTime, false>>>();
  assertType<Exact<DmS["dau"], CountCol>>();
  assertType<Exact<DmS["dau_mau_ratio"], ColType<TFloat, false>>>();

  const attrF = attribution(touchesTbl, convsTbl, { by: "region", value: "rev" });
  type AttrS = SchemaOf<typeof attrF>;
  assertType<Exact<AttrS["region"], ColType<TStr, false>>>();
  assertType<Exact<AttrS["channel"], ColType<TStr, false>>>();
  assertType<Exact<AttrS["attributed_conversions"], ColType<TFloat, false>>>();
  assertType<Exact<AttrS["conversion_share"], ColType<TFloat, true>>>();

  const abProp = abTbl.pipe(abTest({ variant: "arm" }));
  type AbPropS = SchemaOf<typeof abProp>;
  assertType<Exact<AbPropS["arm"], ColType<TStr, false>>>();
  assertType<Exact<AbPropS["conversions"], CountCol>>();
  assertType<Exact<AbPropS["rate"], ColType<TFloat, false>>>();
  assertType<Exact<AbPropS["significant"], ColType<TBool, false>>>();
  // @ts-expect-error proportion mode has no continuous mean column
  const _badAbProp = (): unknown => abProp.c.mean;
  assert.equal(typeof _badAbProp, "function");

  const abCont = abTbl.pipe(abTest({ variant: "arm", metric: "rev" }));
  type AbContS = SchemaOf<typeof abCont>;
  assertType<Exact<AbContS["mean"], ColType<TFloat, true>>>();
  assertType<Exact<AbContS["variance"], ColType<TFloat, true>>>();
  assertType<Exact<AbContS["control_mean"], ColType<TFloat, true>>>();
  // @ts-expect-error continuous mode has no conversions column
  const _badAbCont = (): unknown => abCont.c.conversions;
  assert.equal(typeof _badAbCont, "function");
});

function assertAnalyticsParity(remoteTbl: Table, localTbl: Table, label: string): void {
  assert.deepEqual(
    localTbl.columns.map((c) => c.name),
    remoteTbl.columns.map((c) => c.name),
    `${label}: column names mismatch`,
  );
  assert.equal(localTbl.numRows, remoteTbl.numRows, `${label}: row count mismatch`);
  for (let r = 0; r < remoteTbl.numRows; r++) {
    for (const col of remoteTbl.columns) {
      const rv = remoteTbl.col(col.name).get(r);
      const lv = localTbl.col(col.name).get(r);
      if (rv === null || lv === null) {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      } else if (typeof rv === "number" && typeof lv === "number") {
        assert.ok(Math.abs(lv - rv) <= 1e-6 * Math.max(1, Math.abs(rv)), `${label} row ${r} col ${col.name}: ${lv} vs ${rv}`);
      } else if (typeof (rv as { toISOString?: () => string }).toISOString === "function") {
        assert.equal(
          (lv as { toISOString?: () => string }).toISOString?.(),
          (rv as { toISOString: () => string }).toISOString(),
          `${label} row ${r} col ${col.name}`,
        );
      } else {
        assert.equal(lv, rv, `${label} row ${r} col ${col.name}`);
      }
    }
  }
}

test("§5.6, §5.7, L9, L11 [fixture]: analytics.funnel, retention, sessionize, dauMau, attribution, and abTest produce identical results on toLocal() and ClickHouse (H-35, H-37, decision 0223)", async () => {
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [funnelData, retData, sessData, activeData, touchesData, convsData, abData] = await Promise.all([
      conn.attach(funnelEvents).collect(),
      conn.attach(retEvents).collect(),
      conn.attach(sessEvents).collect(),
      conn.attach(activeEvents).collect(),
      conn.attach(touchesTbl).collect(),
      conn.attach(convsTbl).collect(),
      conn.attach(abTbl).collect(),
    ]);

    const funnelLoc = toLocal(funnelData);
    const checkFunnel = async (label: string, remote: Frame<any>, local: LocalFrame<any>): Promise<void> => {
      assertAnalyticsParity(
        await conn.attach(remote).collect(),
        local.collect() as unknown as Table,
        `analytics.funnel(${label})`,
      );
    };
    await checkFunnel(
      "default+pred",
      funnelEvents.pipe(
        funnel({
          steps: [
            { name: "view", match: "view" },
            { name: "cart", match: "cart" },
            { name: "buy", match: (r) => r.event!.eq("buy").and(r.amount!.gt(0)) },
          ],
          window: "1h",
          by: "channel",
        }),
      ),
      funnel(funnelLoc, {
        steps: [
          { name: "view", match: "view" },
          { name: "cart", match: "cart" },
          { name: "buy", match: (r) => r.event!.eq("buy").and(r.amount!.gt(0)) },
        ],
        window: "1h",
        by: "channel",
      }),
    );
    const fStrictOrder = { steps: ["view", "cart", "buy"], window: "1h", by: "channel", mode: "strict_order" } as const;
    await checkFunnel("strict_order", funnelEvents.pipe(funnel(fStrictOrder)), funnel(funnelLoc, fStrictOrder));
    const fStrictDedup = { steps: ["view", "cart", "buy"], window: "1h", by: "channel", mode: "strict_deduplication" } as const;
    await checkFunnel("strict_deduplication", funnelEvents.pipe(funnel(fStrictDedup)), funnel(funnelLoc, fStrictDedup));
    const fStrictInc = { steps: ["view", "cart", "buy"], window: "1h", time: "ts64", by: "channel", mode: "strict_increase" } as const;
    await checkFunnel("strict_increase(ts64)", funnelEvents.pipe(funnel(fStrictInc)), funnel(funnelLoc, fStrictInc));
    const fWhole = { steps: ["view", "cart", "buy"], window: "1h" } as const;
    await checkFunnel("whole", funnelEvents.pipe(funnel(fWhole)), funnel(funnelLoc, fWhole));
    const fDate = { steps: ["view", "cart"], window: "12h", time: "day" } as const;
    await checkFunnel("date+12h", funnelEvents.pipe(funnel(fDate)), funnel(funnelLoc, fDate));

    const retLoc = toLocal(retData) as never as typeof retEvents;
    assertAnalyticsParity(
      await conn.attach(retEvents.pipe(retention({ periods: 3, by: "plan" }))).collect(),
      retLoc.pipe(retention({ periods: 3, by: "plan" })).collect() as unknown as Table,
      "analytics.retention",
    );

    const sessLoc = toLocal(sessData) as never as typeof sessEvents;
    assertAnalyticsParity(
      await conn.attach(sessEvents.pipe(sessionize({ gap: "30m" })).sortBy("user_id", "timestamp", "event")).collect(),
      sessLoc.pipe(sessionize({ gap: "30m" })).sortBy("user_id", "timestamp", "event").collect() as unknown as Table,
      "analytics.sessionize(raw)",
    );
    assertAnalyticsParity(
      await conn.attach(sessEvents.pipe(sessionize({ gap: "30m", summarize: true }))).collect(),
      sessLoc.pipe(sessionize({ gap: "30m", summarize: true })).collect() as unknown as Table,
      "analytics.sessionize(summarize)",
    );

    const activeLoc = toLocal(activeData) as never as typeof activeEvents;
    assertAnalyticsParity(
      await conn.attach(activeEvents.pipe(dauMau({ by: "platform" }))).collect(),
      activeLoc.pipe(dauMau({ by: "platform" })).collect() as unknown as Table,
      "analytics.dauMau",
    );

    const touchesLoc = toLocal(touchesData);
    const convsLoc = toLocal(convsData);
    for (const model of ["last_touch", "first_touch", "time_decay"] as const) {
      const opts = { model, halfLife: "1d", by: "region", value: "revenue" } as const;
      const localAttr = attribution(touchesLoc, convsLoc, opts);
      const _typedLocalAttr: LocalFrame<any> = localAttr;
      void _typedLocalAttr;
      assertAnalyticsParity(
        await conn.attach(attribution(touchesTbl, convsTbl, opts)).collect(),
        localAttr.collect() as unknown as Table,
        `analytics.attribution(${model})`,
      );
    }
    const _rejectMixedAttr = () => {
      // @ts-expect-error H-37: attribution rejects mixing server Frame and LocalFrame
      attribution(touchesTbl, convsLoc, { model: "last_touch" });
      // @ts-expect-error H-37: attribution rejects mixing LocalFrame and server Frame
      attribution(touchesLoc, convsTbl, { model: "last_touch" });
    };
    assert.equal(typeof _rejectMixedAttr, "function");

    const abLoc = toLocal(abData) as never as typeof abTbl;
    assertAnalyticsParity(
      await conn.attach(abTbl.pipe(abTest({ variant: "variant" }))).collect(),
      abLoc.pipe(abTest({ variant: "variant" })).collect() as unknown as Table,
      "analytics.abTest(proportion)",
    );
    assertAnalyticsParity(
      await conn.attach(abTbl.pipe(abTest({ variant: "variant", metric: "spend" }))).collect(),
      abLoc.pipe(abTest({ variant: "variant", metric: "spend" })).collect() as unknown as Table,
      "analytics.abTest(continuous)",
    );
  } finally {
    await conn.disconnect();
  }
});

test("§5.6, L9, L11, L12 [fixture]: #537 attribution eliminates self-joins with argMin/over() (zero A-CTE-RESCAN) and abTest retracts arbitrary nonAdditive reasons", () => {
  // 1. first_touch uses single-pass argMinOrNull + window OVER() for conversion_share (no self-join, no A-CTE-RESCAN)
  const qFirst = attribution(touchesTbl, convsTbl, { model: "first_touch", window: "30d", value: "revenue" });
  const sqlFirst = qFirst.sql().sql;
  assert.match(sqlFirst, /argMinOrNull\(/, "first_touch must lower via argMinOrNull");
  assert.match(sqlFirst, /OVER\s*\(/, "conversion_share must lower via window OVER()");
  assert.equal(
    qFirst.advise().some((a) => a.code === "A-CTE-RESCAN"),
    false,
    "first_touch attribution must not emit A-CTE-RESCAN",
  );
  // Last-touch conversion_share also uses window OVER() with zero self-leftJoin and stays causal
  const qLast = attribution(touchesTbl, convsTbl, { model: "last_touch", window: "30d", value: "revenue" });
  assert.match(qLast.sql().sql, /OVER\s*\(/, "last_touch conversion_share must lower via window OVER()");
  assert.equal(qLast.checkCausal().ok, true);

  // 2. abTest retracts ANY nonAdditive measure role on the chosen continuous metric (not just hardcoded English reasons)
  const customRoled = abTbl.withRoles({
    measures: [["spend", { kind: "nonAdditive", reason: "Arbitrary domain-specific per-user score reason." }]],
  });
  const qCustomAb = customRoled.pipe(abTest({ variant: "variant", metric: "spend" }));
  assert.equal(planHash(loadPlan(canonicalize(qCustomAb.toIR()), { mode: "safe" })), planHash(qCustomAb.toIR()));
  const rows = db.run(qCustomAb);
  assert.equal(rows.length, 3);
  const tr = rows.find((r) => r.variant === "winner")!;
  assert.ok(Number(tr.lift) > 0, "winner lift computed cleanly after general nonAdditive role retraction");
});

test("§5.6, L9, L11, L12 [fixture]: (decision 0190, #573) analytics uniform on alias, mutual exclusion with time, and abTest abs() parity", () => {
  // 1. Uniform `on` alias matches `time` across eventRoles, funnel, retention, sessionize, and dauMau
  assert.deepEqual(eventRoles({ on: "ts" }), eventRoles({ time: "ts" }));
  assert.equal(
    planHash(retEvents.pipe(funnel({ on: "timestamp", steps: [{ name: "a", match: "signup" }, { name: "b", match: "active" }], window: "1d" })).toIR()),
    planHash(retEvents.pipe(funnel({ time: "timestamp", steps: [{ name: "a", match: "signup" }, { name: "b", match: "active" }], window: "1d" })).toIR()),
  );
  assert.equal(
    planHash(retEvents.pipe(retention({ on: "timestamp", startEvent: "signup", returnEvent: "active", every: "1d", periods: 3 })).toIR()),
    planHash(retEvents.pipe(retention({ time: "timestamp", startEvent: "signup", returnEvent: "active", every: "1d", periods: 3 })).toIR()),
  );
  assert.equal(
    planHash(sessEvents.pipe(sessionize({ on: "timestamp", gap: "30m" })).toIR()),
    planHash(sessEvents.pipe(sessionize({ time: "timestamp", gap: "30m" })).toIR()),
  );
  assert.equal(
    planHash(activeEvents.pipe(dauMau({ on: "timestamp" })).toIR()),
    planHash(activeEvents.pipe(dauMau({ time: "timestamp" })).toIR()),
  );
  assert.deepEqual(
    db.run(activeEvents.pipe(dauMau({ on: "timestamp" }))),
    db.run(activeEvents.pipe(dauMau({ time: "timestamp" }))),
  );

  // 2. Passing both `on` and `time` simultaneously throws E-TYPE
  for (const call of [
    () => eventRoles({ on: "timestamp", time: "timestamp" } as never),
    () => funnel({ on: "timestamp", time: "timestamp", steps: [{ name: "a", match: "x" }, { name: "b", match: "y" }], window: "1h" } as never),
    () => retention({ on: "timestamp", time: "timestamp", startEvent: "a", returnEvent: "b", every: "1d", periods: 2 } as never),
    () => sessionize({ on: "timestamp", time: "timestamp", gap: "30m" } as never),
    () => dauMau({ on: "timestamp", time: "timestamp" } as never),
  ]) {
    assert.throws(call, (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }

  // 3. abTest lowers two-sided p-value with abs(z) cleanly in safe mode and SQL
  const qProp = abTbl.pipe(abTest({ variant: "variant" }));
  assert.match(qProp.sql().sql, /\babs\(/i, "abTest must lower |z| via abs()");
  assert.equal(planHash(loadPlan(canonicalize(qProp.toIR()), { mode: "safe" })), planHash(qProp.toIR()));
  assert.equal(db.run(qProp).length, 3);
});

test("§5.6, L1, L10 [fixture]: dual-mode analytics transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220, 0223)", () => {
  const fOpts = { steps: [{ name: "view", match: "view" }, { name: "buy", match: "buy" }], window: "1h" } as const;
  const rOpts = { startEvent: "signup", returnEvent: "active", every: "1d", periods: 3 } as const;
  const sOpts = { gap: "30m" } as const;
  const abPropOpts = { variant: "variant" } as const;
  const abContOpts = { variant: "variant", metric: "spend" } as const;

  const pairs = [
    [funnel(funnelEvents, fOpts), funnelEvents.pipe(funnel(fOpts))],
    [retention(retEvents, rOpts), retEvents.pipe(retention(rOpts))],
    [sessionize(sessEvents), sessEvents.pipe(sessionize())],
    [sessionize(sessEvents, sOpts), sessEvents.pipe(sessionize(sOpts))],
    [dauMau(activeEvents), activeEvents.pipe(dauMau())],
    [dauMau(activeEvents, { on: "timestamp" }), activeEvents.pipe(dauMau({ on: "timestamp" }))],
    [abTest(abTbl), abTbl.pipe(abTest())],
    [abTest(abTbl, abPropOpts), abTbl.pipe(abTest(abPropOpts))],
    [abTest(abTbl, abContOpts), abTbl.pipe(abTest(abContOpts))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across all 5 dual-mode transforms (including native funnel, H-35)
  const locEv = toLocal(
    fromRows(
      [
        { user_id: "u1", timestamp: "2026-01-01T00:00:00Z", event: "signup" },
        { user_id: "u1", timestamp: "2026-01-02T00:00:00Z", event: "active" },
        { user_id: "u1", timestamp: "2026-01-02T01:00:00Z", event: "active" },
      ],
      { columns: { user_id: t.String, timestamp: t.DateTime("UTC"), event: t.String } },
    ),
  );
  const locFunEv = toLocal(
    fromRows(
      [
        { user_id: "u1", timestamp: "2026-01-01T00:00:00Z", event: "view" },
        { user_id: "u1", timestamp: "2026-01-01T00:15:00Z", event: "buy" },
        { user_id: "u2", timestamp: "2026-01-01T00:00:00Z", event: "view" },
      ],
      { columns: { user_id: t.String, timestamp: t.DateTime("UTC"), event: t.String } },
    ),
  );
  const locAb = toLocal(
    fromRows(
      [
        { variant: "control", converted: true, spend: 10 },
        { variant: "control", converted: false, spend: 12 },
        { variant: "winner", converted: true, spend: 20 },
        { variant: "winner", converted: true, spend: 22 },
      ],
      { columns: { variant: t.String, converted: t.Bool, spend: t.Float64 } },
    ),
  );

  const lFun: LocalFrame<any> = funnel(locFunEv, fOpts);
  const lRet: LocalFrame<any> = retention(locEv, rOpts);
  const lSess: LocalFrame<any> = sessionize(locEv, sOpts);
  const lDau: LocalFrame<any> = dauMau(locEv);
  const lAbProp: LocalFrame<any> = abTest(locAb);
  const lAbCont: LocalFrame<any> = abTest(locAb, abContOpts);

  const lFunRows = lFun.collect().toObjects();
  assert.deepEqual(lFunRows, locFunEv.pipe(funnel(fOpts)).collect().toObjects());
  assert.equal(Number(lFunRows[0]!.view_users), 2);
  assert.equal(Number(lFunRows[0]!.buy_users), 1);
  assert.deepEqual(lRet.collect().toObjects(), locEv.pipe(retention(rOpts)).collect().toObjects());
  assert.deepEqual(lSess.collect().toObjects(), locEv.pipe(sessionize(sOpts)).collect().toObjects());
  assert.deepEqual(lDau.collect().toObjects(), locEv.pipe(dauMau()).collect().toObjects());
  assert.deepEqual(lAbProp.collect().toObjects(), locAb.pipe(abTest()).collect().toObjects());
  assert.deepEqual(lAbCont.collect().toObjects(), locAb.pipe(abTest(abContOpts)).collect().toObjects());

  // Invalid arguments reject with E-TYPE
  for (const fn of [funnel, retention, sessionize, dauMau, abTest] as const) {
    assert.throws(() => (fn as (...a: unknown[]) => unknown)(42, {}), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fn as (...a: unknown[]) => unknown)(retEvents, { bogus: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fn as (...a: unknown[]) => unknown)(retEvents, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }
  assert.throws(() => (funnel as (...a: unknown[]) => unknown)(funnelEvents), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (retention as (...a: unknown[]) => unknown)(retEvents), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("§5.6, L1, L10 [fixture]: (#676, decision 0228) analytics.attribution supports curried touches.pipe(attribution(conversions, opts?)) on Frame and LocalFrame", () => {
  const srvTouches = tableRef(DB, "ana676_t", { user_id: t.String, timestamp: t.DateTime("UTC"), channel: t.String });
  const srvConvs = tableRef(DB, "ana676_c", { user_id: t.String, timestamp: t.DateTime("UTC"), rev: t.Float64 });
  const opts = { model: "time_decay", window: "14d", halfLife: "3d", value: "rev" } as const;

  const directDefault = attribution(srvTouches, srvConvs);
  const pipedDefault = srvTouches.pipe(attribution(srvConvs));
  assert.deepEqual(directDefault.sql(), pipedDefault.sql());
  assert.equal(planHash(directDefault.toIR()), planHash(pipedDefault.toIR()));

  const directOpts = attribution(srvTouches, srvConvs, opts);
  const pipedOpts = srvTouches.pipe(attribution(srvConvs, opts));
  assert.deepEqual(directOpts.sql(), pipedOpts.sql());
  assert.equal(planHash(directOpts.toIR()), planHash(pipedOpts.toIR()));

  const locTouches = toLocal(
    fromRows(
      [
        { user_id: "u1", timestamp: "2026-01-01T00:00:00Z", channel: "seo" },
        { user_id: "u1", timestamp: "2026-01-04T00:00:00Z", channel: "paid" },
      ],
      { columns: { user_id: t.String, timestamp: t.DateTime("UTC"), channel: t.String } },
    ),
  );
  const locConvs = toLocal(
    fromRows([{ user_id: "u1", timestamp: "2026-01-05T00:00:00Z", rev: 100 }], {
      columns: { user_id: t.String, timestamp: t.DateTime("UTC"), rev: t.Float64 },
    }),
  );

  const locPipedDefault = locTouches.pipe(attribution(locConvs));
  const locPipedOpts = locTouches.pipe(attribution(locConvs, opts));
  const _checkLocPipedDefault: LocalFrame<any> = locPipedDefault;
  const _checkLocPipedOpts: LocalFrame<any> = locPipedOpts;
  void _checkLocPipedDefault;
  void _checkLocPipedOpts;
  assert.deepEqual(attribution(locTouches, locConvs).collect().toObjects(), locPipedDefault.collect().toObjects());
  assert.deepEqual(attribution(locTouches, locConvs, opts).collect().toObjects(), locPipedOpts.collect().toObjects());

  // @ts-expect-error cannot pipe server Frame touches into LocalFrame curried attribution
  const _badCurriedMix = (): unknown => srvTouches.pipe(attribution(locConvs, opts));
  assert.equal(typeof _badCurriedMix, "function");

  // Runtime validation in curried mode: non-Frame, unknown options, bad model/window/halfLife, extra args
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(srvConvs, { bogus: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(srvConvs, { model: "linear" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(srvConvs, { window: "0s" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(srvConvs, { halfLife: "0s" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(srvConvs, 42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution as (...a: unknown[]) => unknown)(srvTouches, srvConvs, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (attribution(srvConvs) as (...a: unknown[]) => unknown)(42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});






test("L10, L15 [fixture]: (#717) analytics.userPaths and analytics.cohortLtv work dual-mode, safe-mode, and on LocalFrame", () => {
  const events = fromRows(
    [
      { user_id: "u1", ts: "2026-01-01T00:00:00.000Z", event: "home" },
      { user_id: "u1", ts: "2026-01-01T00:01:00.000Z", event: "search" },
      { user_id: "u1", ts: "2026-01-01T00:02:00.000Z", event: "buy" },
      { user_id: "u2", ts: "2026-01-01T00:00:00.000Z", event: "home" },
      { user_id: "u2", ts: "2026-01-01T00:01:00.000Z", event: "search" },
      { user_id: "u2", ts: "2026-01-01T00:02:00.000Z", event: "buy" },
      { user_id: "u3", ts: "2026-01-01T00:00:00.000Z", event: "home" },
      { user_id: "u3", ts: "2026-01-01T00:01:00.000Z", event: "exit" },
    ],
    { columns: { user_id: t.String, ts: t.DateTime64(3, "UTC"), event: t.String } },
  );
  const paths = userPaths(
    toLocal(events).withRoles({ entityKeys: ["user_id"], eventTime: "ts", uniqueOrder: true }),
    { maxSteps: 3, topN: 5 },
  ).collect().toObjects();
  assert.equal(paths.length, 2);
  assert.equal(paths[0]!["path"], "home -> search -> buy");
  assert.equal(paths[0]!["entity_count"], 2n);
  assert.ok(Math.abs(Number(paths[0]!["share"]) - 2 / 3) < 1e-9);
  assert.equal(paths[1]!["path"], "home -> exit");
  assert.equal(paths[1]!["entity_count"], 1n);

  const evRef = tableRef("analytics", "events", { user_id: t.String, ts: t.DateTime64(3, "UTC"), event: t.String })
    .withRoles({ entityKeys: ["user_id"], eventTime: "ts", uniqueOrder: true });
  const upPlan = evRef.pipe(analytics.userPaths({ maxSteps: 3, topN: 5 }));
  assert.equal(planHash(loadPlan(upPlan.toIR(), { mode: "safe", allowFunctions: [] })), planHash(upPlan.toIR()));

  const orders = fromRows(
    [
      { user_id: "u1", ts: "2026-01-05T00:00:00.000Z", revenue: 10 },
      { user_id: "u1", ts: "2026-02-05T00:00:00.000Z", revenue: 30 },
      { user_id: "u2", ts: "2026-01-10T00:00:00.000Z", revenue: 20 },
    ],
    { columns: { user_id: t.String, ts: t.DateTime64(3, "UTC"), revenue: t.Float64 } },
  );
  const ltvRows = cohortLtv(toLocal(orders), { unit: "month", maxAge: 2 }).collect().toObjects();
  assert.equal(ltvRows.length, 2);
  assert.equal(ltvRows[0]!["age"], 0);
  assert.equal(ltvRows[0]!["cohort_size"], 2);
  assert.equal(ltvRows[0]!["period_value"], 30);
  assert.equal(ltvRows[0]!["cumulative_value"], 30);
  assert.equal(ltvRows[0]!["ltv"], 15);
  assert.equal(ltvRows[1]!["age"], 1);
  assert.equal(ltvRows[1]!["period_value"], 30);
  assert.equal(ltvRows[1]!["cumulative_value"], 60);
  assert.equal(ltvRows[1]!["ltv"], 30);

  const ordRef = tableRef("analytics", "orders", { user_id: t.String, ts: t.DateTime64(3, "UTC"), revenue: t.Float64 });
  const ltvPlan = ordRef.pipe(analytics.cohortLtv({ unit: "month", maxAge: 6 }));
  assert.equal(planHash(loadPlan(ltvPlan.toIR(), { mode: "safe", allowFunctions: [] })), planHash(ltvPlan.toIR()));
  assert.equal(ltvPlan.roles().roles.measures?.find(([k]) => k === "ltv")?.[1].kind, "nonAdditive");
  assert.equal(ltvPlan.roles().roles.measures?.find(([k]) => k === "period_value")?.[1].kind, "additive");
  assert.throws(() => userPaths(evRef, { maxSteps: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => cohortLtv(ordRef, { unit: "year" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L12 [fixture]: (Wave E2, #735) analytics sessionize(summarize: true) preserves entityKeys statically and respects explicit entity/by", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.a735_ev`);
  db.exec(`CREATE TABLE ${DB}.a735_ev (account_id String, tenant_id String, ts DateTime64(3, 'UTC'), event String) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.a735_ev VALUES
    ('a1', 't1', '2026-01-01 00:00:00.000', 'view'),
    ('a1', 't1', '2026-01-01 00:10:00.000', 'click'),
    ('a1', 't1', '2026-01-01 02:00:00.000', 'buy'),
    ('a2', 't2', '2026-01-01 00:05:00.000', 'view')`);

  try {
    const evBase = tableRef(DB, "a735_ev", {
      account_id: t.String,
      tenant_id: t.String,
      ts: t.DateTime64(3, "UTC"),
      event: t.String,
    });
    const evSingle = evBase.withRoles({ entityKeys: ["account_id"], eventTime: "ts" });
    const evMulti = evBase.withRoles({ entityKeys: ["tenant_id", "account_id"], eventTime: "ts" });

    // 1. Single entityKeys propagated statically into sessionize({ summarize: true })
    const sumSingle = sessionize(evSingle, { gap: "30m", summarize: true })
      .select("account_id", "session_num", "session_id", "event_count")
      .sortBy("account_id", "session_num");
    // @ts-expect-error non-entity column 'tenant_id' is not in summarized output when by is omitted
    assert.throws(() => sessionize(evSingle, { gap: "30m", summarize: true }).sortBy("tenant_id"), /E-NAME/);
    assert.equal(db.run(sumSingle).length, 3);

    // 2. Explicit entity overrides entityKeys statically
    const sumOverride = sessionize(evSingle, { gap: "30m", entity: "tenant_id", summarize: true }).sortBy("tenant_id", "session_num");
    // @ts-expect-error explicit entity: 'tenant_id' replaces entityKeys column 'account_id'
    assert.throws(() => sumOverride.sortBy("account_id"), /E-NAME/);
    assert.equal(db.run(sumOverride).length, 3);

    // 3. Explicit by adds extra partition key alongside inherited entityKeys
    const sumWithBy = sessionize(evSingle, { gap: "30m", by: "tenant_id", summarize: true })
      .select("tenant_id", "account_id", "session_num", "event_count")
      .sortBy("tenant_id", "account_id", "session_num");
    assert.equal(db.run(sumWithBy).length, 3);

    // 4. Multi-column entityKeys propagated statically
    const sumMulti = sessionize(evMulti, { gap: "30m", summarize: true })
      .select("tenant_id", "account_id", "session_num", "event_count")
      .sortBy("tenant_id", "account_id", "session_num");
    assert.equal(db.run(sumMulti).length, 3);

    // 5. Unannotated standard frame defaults statically to user_id
    const plainEv = tableRef(DB, "a735_plain", { user_id: t.String, timestamp: t.DateTime("UTC"), event: t.String });
    const sumPlain = sessionize(plainEv, { gap: "30m", summarize: true }).select("user_id", "session_num", "event_count");
    // @ts-expect-error unannotated frame does not expose unrelated column 'event' in summarized output
    assert.throws(() => sessionize(plainEv, { gap: "30m", summarize: true }).sortBy("event"), /E-NAME/);
    assert.ok(sumPlain.sql().sql.includes("GROUP BY"));
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.a735_ev`);
  }
});

test("§5.6, S1, L9 [fixture]: (#791, ADR 0261) analytics.userPaths preserves genuine NULL middle steps and cohortLtv handles Date cohortTime", () => {
  const events = toLocal(
    fromRows(
      [
        { user_id: "u1", ts: "2026-01-01T10:00:00Z", event: "view" },
        { user_id: "u1", ts: "2026-01-01T10:01:00Z", event: null },
        { user_id: "u1", ts: "2026-01-01T10:02:00Z", event: "buy" },
        { user_id: "u2", ts: "2026-01-01T10:00:00Z", event: "view" },
      ],
      {
        columns: {
          user_id: t.String,
          ts: t.DateTime("UTC"),
          event: t.Nullable(t.String),
        },
      },
    ),
  ).withRoles({ entityKeys: ["user_id"], eventTime: "ts", uniqueOrder: true });
  const paths = userPaths(events, { maxSteps: 3, topN: 10, minCount: 1 }).collect().toObjects();
  assert.deepEqual(
    paths.map((r) => r["path"]).sort(),
    ["view", "view -> <null> -> buy"],
  );

  const orders = toLocal(
    fromRows(
      [
        { user_id: "u1", cohort_day: "2026-01-15", ts: "2026-01-15T10:00:00Z", rev: 50 },
        { user_id: "u1", cohort_day: "2026-01-15", ts: "2026-02-20T10:00:00Z", rev: 70 },
      ],
      {
        columns: {
          user_id: t.String,
          cohort_day: t.Date,
          ts: t.DateTime("UTC"),
          rev: t.Float64,
        },
      },
    ),
  );
  const ltv = cohortLtv(orders, { value: "rev", cohortTime: "cohort_day", unit: "month", maxAge: 2 })
    .sortBy("age")
    .collect()
    .toObjects();
  assert.ok(ltv.length >= 2);
  assert.equal(Number(ltv[0]!["cumulative_value"]), 50);
  assert.equal(Number(ltv[ltv.length - 1]!["cumulative_value"]), 120);
});
