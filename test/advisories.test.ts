// Comprehensive coverage of all 18 spec §13 AdvisoryCode values, including A-INT-WRAP (S14),
// A-EXACT-LARGE, A-WIDE-STRING, A-RIGHT-UNFILTERED, A-SCHEME-MISMATCH, and A-VIEW-SCAN positive/negative controls and invariants.

import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import {
  canonicalize,
  catalog,
  connect,
  count,
  law,
  lit,
  loadPlan,
  param,
  planHash,
  subquery,
  t,
  tableRef,
  toLocal,
  when,
  type AdvisoryCode,
  type Plan,
} from "../src/index.ts";
import { syncMockConnection } from "../src/connect.ts";
import { fromRows } from "../src/io.ts";
import { defaultCapabilities } from "../src/probe.ts";
import { seal } from "../src/seal.ts";
import { panamaAdjust } from "../src/packs/futures.ts";
import { snapshotOf, table } from "./snapshots.ts";

const ALL_ADVISORY_CODES: readonly AdvisoryCode[] = [
  "A-KEY-FILTER",
  "A-KEY-WRAPPED",
  "A-WIDE-STRING",
  "A-EXACT-LARGE",
  "A-RIGHT-UNFILTERED",
  "A-FINAL-LARGE",
  "A-FANOUT",
  "A-INT-WRAP",
  "A-NONUNIQUE-ORDER",
  "A-ASSUMED-LAG",
  "A-VALUE-OUTSIDE",
  "A-CTE-RESCAN",
  "A-EWM-LARGE",
  "A-LC-REDUNDANT-KEY",
  "A-MODEL-ASSUMPTION",
  "A-NONCAUSAL",
  "A-SCHEME-MISMATCH",
  "A-VIEW-SCAN",
];

type Row = Record<string, any>;
interface FrameLike {
  advise(): readonly { readonly code: AdvisoryCode; readonly message: string; readonly suggestion?: string }[];
  sql(): { readonly sql: string; readonly params: readonly unknown[]; readonly planHash: string };
  toIR(): Plan;
  [key: string]: any;
}

const codesOf = (f: FrameLike): AdvisoryCode[] => f.advise().map((a) => a.code);

test("S14 [fixture]: advise() emits A-INT-WRAP for 64-bit integer +, -, *, and sum(), and clears with widen() or narrower/non-wrapping types (#457)", () => {
  const nums = tableRef("mkt", "nums", {
    a64: t.Int64,
    b64: t.Int64,
    u64: t.UInt64,
    v64: t.UInt64,
    a32: t.Int32,
    b32: t.Int32,
    u32: t.UInt32,
    f64: t.Float64,
    dec: t.Decimal(18, 4),
    sym: t.String,
  }) as unknown as Row;

  // Positive cases: 64-bit signed/unsigned +, -, *, and integer sum (aggregate, filtered, and windowed).
  for (const [label, q] of [
    ["Int64 add", nums.select((r: Row) => ({ x: r.a64.add(r.b64) }))],
    ["Int64 add literal", nums.select((r: Row) => ({ x: r.a64.add(1) }))],
    ["Int64 sub", nums.select((r: Row) => ({ x: r.a64.sub(r.b64) }))],
    ["Int64 mul", nums.select((r: Row) => ({ x: r.a64.mul(r.b64) }))],
    ["UInt64 add", nums.select((r: Row) => ({ x: r.u64.add(r.v64) }))],
    ["UInt64 sub", nums.select((r: Row) => ({ x: r.u64.sub(r.v64) }))],
    ["UInt64 mul", nums.select((r: Row) => ({ x: r.u64.mul(r.v64) }))],
    ["Int64 sum()", nums.agg((r: Row) => ({ s: r.a64.sum() }))],
    ["UInt64 sum()", nums.groupBy("sym").agg((r: Row) => ({ s: r.u64.sum() }))],
    ["Int64 sum().where()", nums.agg((r: Row) => ({ s: r.a64.sum().where(r.b64.gt(0)) }))],
    ["Int64 sum().over()", nums.select((r: Row) => ({ s: r.a64.sum().over({ by: r.sym }) }))],
    ["promoted Int32*Int32 + 1 (Int64 + lit)", nums.select((r: Row) => ({ x: r.a32.mul(r.b32).add(1) }))],
  ] as const) {
    const adv = (q as FrameLike).advise();
    assert.ok(
      adv.some((a) => a.code === "A-INT-WRAP" && Boolean(a.suggestion?.includes("widen"))),
      `expected A-INT-WRAP with widen() suggestion for ${label}, got ${JSON.stringify(adv)}`,
    );
  }

  // Negative controls: widen() on an operand, <=32-bit ops/sum, Float64/Decimal mixed ops, division/mean.
  for (const [label, q] of [
    ["widen() lhs Int64 add", nums.select((r: Row) => ({ x: r.a64.widen().add(r.b64) }))],
    ["widen() rhs Int64 mul", nums.select((r: Row) => ({ x: r.a64.mul(r.b64.widen()) }))],
    ["widen() UInt64 sub", nums.select((r: Row) => ({ x: r.u64.widen().sub(r.v64) }))],
    ["widen() Int64 sum()", nums.agg((r: Row) => ({ s: r.a64.widen().sum() }))],
    ["widen() UInt64 sum()", nums.agg((r: Row) => ({ s: r.u64.widen().sum() }))],
    ["Int32 add (widens to Int64)", nums.select((r: Row) => ({ x: r.a32.add(r.b32) }))],
    ["Int32 mul (widens to Int64)", nums.select((r: Row) => ({ x: r.a32.mul(r.b32) }))],
    ["UInt32 sum() (widens to UInt64)", nums.agg((r: Row) => ({ s: r.u32.sum() }))],
    ["Int64 + Float64", nums.select((r: Row) => ({ x: r.a64.add(r.f64) }))],
    ["Int64 + Decimal", nums.select((r: Row) => ({ x: r.a64.add(r.dec) }))],
    ["Int64 div / floordiv / mod / mean", nums.agg((r: Row) => ({ m: r.a64.mean(), n: count() }))],
    ["Int64 floordiv & mod", nums.select((r: Row) => ({ d: r.a64.floordiv(2), m: r.a64.mod(2), q: r.a64.div(2) }))],
  ] as const) {
    assert.deepEqual(
      codesOf(q as FrameLike).filter((c) => c === "A-INT-WRAP"),
      [],
      `unexpected A-INT-WRAP for ${label}`,
    );
  }
});

test("§13 [fixture]: advise() emits A-EXACT-LARGE for exact nunique(), median(), and quantile() over >100k estimated rows, and clears with approx or limit (#457)", () => {
  const mkSnap = () =>
    snapshotOf([
      { ...table("mkt", "big_events", [["sym", "LowCardinality(String)"], ["px", "Float64"]]), rows: "250000" },
      { ...table("mkt", "small_events", [["sym", "LowCardinality(String)"], ["px", "Float64"]]), rows: "5000" },
      table("mkt", "unknown_events", [["sym", "LowCardinality(String)"], ["px", "Float64"]]),
    ]);
  const cat = catalog(mkSnap()) as unknown as { table(db: string, tbl: string): Row };
  const big = cat.table("mkt", "big_events");
  const small = cat.table("mkt", "small_events");
  const unknown = cat.table("mkt", "unknown_events");

  // Positive cases: aggregate and windowed exact nunique(), median(), quantile().
  for (const [label, q] of [
    ["exact nunique()", big.agg((r: Row) => ({ u: r.sym.nunique() }))],
    ["exact median()", big.agg((r: Row) => ({ m: r.px.median() }))],
    ["exact quantile(0.95)", big.agg((r: Row) => ({ q: r.px.quantile(0.95) }))],
    ["windowed exact quantile()", big.select((r: Row) => ({ q: r.px.quantile(0.9).over({ by: r.sym }) }))],
    ["windowed exact nunique()", big.select((r: Row) => ({ u: r.sym.nunique().over() }))],
  ] as const) {
    const adv = (q as FrameLike).advise();
    assert.ok(
      adv.some((a) => a.code === "A-EXACT-LARGE" && Boolean(a.suggestion?.includes("approx"))),
      `expected A-EXACT-LARGE for ${label}, got ${JSON.stringify(adv)}`,
    );
  }

  // Negative controls: approx: true, <= 100k limit, small table, unknown row count, non-exact reductions.
  for (const [label, q] of [
    ["approx nunique()", big.agg((r: Row) => ({ u: r.sym.nunique({ approx: true }) }))],
    ["approx median()", big.agg((r: Row) => ({ m: r.px.median({ approx: true }) }))],
    ["approx quantile()", big.agg((r: Row) => ({ q: r.px.quantile(0.95, { approx: true }) }))],
    ["windowed approx quantile()", big.select((r: Row) => ({ q: r.px.quantile(0.5, { approx: true }).over({ by: r.sym }) }))],
    ["limit-bounded exact nunique()", big.limit(1000).agg((r: Row) => ({ u: r.sym.nunique() }))],
    ["small table exact nunique()", small.agg((r: Row) => ({ u: r.sym.nunique() }))],
    ["small table exact median()", small.agg((r: Row) => ({ m: r.px.median() }))],
    ["unknown-rows exact quantile()", unknown.agg((r: Row) => ({ q: r.px.quantile(0.5) }))],
    ["sum/count on big table", big.agg((r: Row) => ({ s: r.px.sum(), n: count() }))],
  ] as const) {
    assert.deepEqual(
      codesOf(q as FrameLike).filter((c) => c === "A-EXACT-LARGE"),
      [],
      `unexpected A-EXACT-LARGE for ${label}`,
    );
  }
});

test("§13 [fixture]: advise() emits A-WIDE-STRING on unbounded wide String scans without key pruning or scan limit (#457)", () => {
  const keyedRaw = table("mkt", "keyed_logs", [
    ["ts", "DateTime('UTC')"],
    ["id", "UInt32"],
    ["tag", "LowCardinality(String)"],
    ["code", "FixedString(8)"],
    ["msg", "String"],
    ["note", "Nullable(String)"],
  ]);
  const keyedTbl = {
    ...keyedRaw,
    rows: "250000",
    sortingKey: ["ts"],
    primaryKey: ["ts"],
    columns: keyedRaw.columns.map((c) => (c.name === "ts" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
  };
  const unkeyedTbl = {
    ...table("mkt", "plain_logs", [
      ["id", "UInt32"],
      ["tag", "LowCardinality(String)"],
      ["msg", "String"],
    ]),
    rows: "250000",
  };
  const smallTbl = { ...keyedTbl, table: "small_logs", rows: "5000" };
  const unknownTbl = { ...keyedRaw, table: "unknown_logs" };

  const cat = catalog(snapshotOf([keyedTbl, unkeyedTbl, smallTbl, unknownTbl])) as unknown as { table(db: string, tbl: string): Row };
  const keyed = cat.table("mkt", "keyed_logs");
  const unkeyed = cat.table("mkt", "plain_logs");
  const small = cat.table("mkt", "small_logs");
  const unknown = cat.table("mkt", "unknown_logs");

  // Positive cases: reading/filtering/sorting wide String (or Nullable(String)) without key filter or scan-level limit.
  for (const [label, q] of [
    ["bare keyed scan reading String", keyed],
    ["select wide String without key filter", keyed.select("id", "msg")],
    ["select Nullable(String) without key filter", keyed.select("id", "note")],
    ["str.contains filter on keyed table without key filter", keyed.filter((r: Row) => r.msg.str.contains("err")).select("id")],
    ["groupBy wide String without key filter on keyed table", keyed.groupBy("msg").agg(() => ({ n: count() }))],
    ["unkeyed select wide String", unkeyed.select("id", "msg")],
    ["unkeyed str.contains filter", unkeyed.filter((r: Row) => r.msg.str.contains("panic")).select("id")],
    ["unkeyed sortBy wide String", unkeyed.sortBy("msg").select("id")],
    ["unkeyed agg measure on wide String", unkeyed.agg((r: Row) => ({ u: r.msg.nunique({ approx: true }) }))],
    ["limit AFTER string filter still scans wide String", unkeyed.filter((r: Row) => r.msg.str.contains("panic")).select("id").limit(50)],
    ["limit AFTER sort on wide String still scans wide String", unkeyed.sortBy("msg").select("id").limit(50)],
  ] as const) {
    const adv = (q as FrameLike).advise();
    assert.ok(
      adv.some((a) => a.code === "A-WIDE-STRING" && Boolean(a.suggestion?.includes("key column"))),
      `expected A-WIDE-STRING for ${label}, got ${JSON.stringify(adv)}`,
    );
  }

  // Negative controls: key-pruned scan, Pass-2 pushed key filter, unused String pruned by select, LowCardinality/FixedString only, scan-level limit, small/unknown tables.
  for (const [label, q] of [
    ["key filter clears A-WIDE-STRING", keyed.filter((r: Row) => r.ts.ge("2026-01-01T00:00:00Z")).select("id", "msg")],
    ["key filter + str.contains clears A-WIDE-STRING", keyed.filter((r: Row) => r.ts.ge("2026-01-01T00:00:00Z").and(r.msg.str.contains("err")))],
    ["Pass-2 pushed key filter clears A-WIDE-STRING", keyed.assign((r: Row) => ({ next_id: r.id.add(1) })).filter((r: Row) => r.ts.ge("2026-01-01T00:00:00Z")).select("next_id", "msg")],
    ["unused String pruned by select", keyed.select("id", "ts")],
    ["LowCardinality & FixedString only", keyed.select("id", "tag", "code")],
    ["scan-level limit bounds keyed select", keyed.select("id", "msg").limit(100)],
    ["scan-level limit bounds unkeyed select", unkeyed.select("id", "msg").limit(100)],
    ["small table (<= 8192 rows)", small.select("id", "msg")],
    ["unknown row estimate", unknown.select("id", "msg")],
    ["unkeyed groupBy(tag) / groupBy(msg) without filter/nonGroup usage", unkeyed.groupBy("msg").agg(() => ({ n: count() }))],
  ] as const) {
    assert.deepEqual(
      codesOf(q as FrameLike).filter((c) => c === "A-WIDE-STRING"),
      [],
      `unexpected A-WIDE-STRING for ${label}`,
    );
  }
});

test("§13 [fixture]: advise() emits A-RIGHT-UNFILTERED for unfiltered multi-granule right join/asofJoin inputs and respects Pass 2 pushdown & limit (#457)", () => {
  const mkJoinTables = () => {
    const leftTbl = table("mkt", "orders", [["id", "UInt32"], ["sym", "LowCardinality(String)"], ["ts", "DateTime64(3, 'UTC')"], ["px", "Float64"]]);
    const bigRightTbl = {
      ...table("mkt", "big_quotes", [["id", "UInt32"], ["sym", "LowCardinality(String)"], ["ts", "DateTime64(3, 'UTC')"], ["bid", "Float64"], ["active", "Bool"]]),
      rows: "250000",
      roles: { inferred: {}, annotated: { entityKeys: ["sym"], uniqueKeys: true } },
    };
    const bigAsofTbl = {
      ...table("mkt", "big_asof", [["sym", "LowCardinality(String)"], ["ts", "DateTime64(3, 'UTC')"], ["bid", "Float64"]]),
      rows: "250000",
      roles: { inferred: {}, annotated: { entityKeys: ["sym"], eventTime: "ts", uniqueOrder: true } },
    };
    const smallRightTbl = { ...bigRightTbl, table: "small_quotes", rows: "5000" };
    const unknownRightTbl = table("mkt", "unknown_quotes", [["id", "UInt32"], ["sym", "LowCardinality(String)"], ["bid", "Float64"]]);
    return catalog(snapshotOf([leftTbl, bigRightTbl, bigAsofTbl, smallRightTbl, unknownRightTbl])) as unknown as { table(db: string, tbl: string): Row };
  };

  const cat = mkJoinTables();
  const orders = cat.table("mkt", "orders");
  const bigRight = cat.table("mkt", "big_quotes");
  const bigAsof = cat.table("mkt", "big_asof");
  const smallRight = cat.table("mkt", "small_quotes");
  const unknownRight = cat.table("mkt", "unknown_quotes");

  // Positive cases: unfiltered multi-granule right inputs on join, leftJoin, asofJoin, projected right, and omitted/unbound optional filter.
  const optRight = bigRight.filter((r: Row) => r.active.eq(param.optional("act")));
  for (const [label, q] of [
    ["inner join unfiltered big right", orders.join(bigRight, { on: "id", expect: "m:1", suffix: "_q" })],
    ["left join unfiltered big right", orders.leftJoin(bigRight, { on: "id", expect: "m:1", suffix: "_q" })],
    ["asofJoin unfiltered big right", orders.asofJoin(bigAsof, { on: "sym", time: ["ts", "ts"], tieBreak: "unique", suffix: "_q" })],
    ["projected unfiltered big right", orders.leftJoin(bigRight.select("id", "bid"), { on: "id", expect: "m:1", suffix: "_q" })],
    ["unbound optional right filter", orders.leftJoin(optRight, { on: "id", expect: "m:1", suffix: "_q" })],
    ["omitted optional right filter", orders.leftJoin(optRight.bind({ act: undefined }), { on: "id", expect: "m:1", suffix: "_q" })],
  ] as const) {
    const adv = (q as FrameLike).advise();
    assert.ok(
      adv.some((a) => a.code === "A-RIGHT-UNFILTERED" && Boolean(a.suggestion?.includes("Filter"))),
      `expected A-RIGHT-UNFILTERED for ${label}, got ${JSON.stringify(adv)}`,
    );
  }

  // Negative controls: direct right filter, Pass-2 pushed right filter on inner join, bound optional filter, limit <= 8192, small/unknown right.
  for (const [label, q] of [
    ["filtered big right", orders.leftJoin(bigRight.filter((r: Row) => r.active.eq(true)), { on: "id", expect: "m:1", suffix: "_q" })],
    ["filter -> project big right", orders.leftJoin(bigRight.filter((r: Row) => r.active.eq(true)).select("id", "bid"), { on: "id", expect: "m:1", suffix: "_q" })],
    ["Pass-2 pushed right filter after inner join", orders.join(bigRight, { on: "id", expect: "m:1", suffix: "_q" }).filter((r: Row) => r.active.eq(true))],
    ["bound optional right filter", orders.leftJoin(optRight.bind({ act: true }), { on: "id", expect: "m:1", suffix: "_q" })],
    ["limit-bounded big right", orders.leftJoin(bigRight.limit(100), { on: "id", expect: "m:1", suffix: "_q" })],
    ["scalar agg right (1 row)", orders.assign(() => ({ k: lit(1, t.UInt8) })).leftJoin(bigRight.agg(() => ({ n: count() })).assign(() => ({ k: lit(1, t.UInt8) })), { on: "k", expect: "m:1", suffix: "_q" })],
    ["small table right (<= 8192 rows)", orders.leftJoin(smallRight, { on: "id", expect: "m:1", suffix: "_q" })],
    ["unknown-rows right", orders.leftJoin(unknownRight, { on: "id", expect: "m:1", suffix: "_q" })],
  ] as const) {
    assert.deepEqual(
      codesOf(q as FrameLike).filter((c) => c === "A-RIGHT-UNFILTERED"),
      [],
      `unexpected A-RIGHT-UNFILTERED for ${label}`,
    );
  }
});

test("L14, S14 [fixture]: §13 advise() never alters SQL/planHash, round-trips through loadPlan + catalog.frame(), blocks seal({ failOnAdvisory: true }), and emits all 16 AdvisoryCode values (#457)", () => {
  const snap = snapshotOf([
    {
      ...table("mkt", "full_tbl", [
        ["k_lc", "LowCardinality(String)"],
        ["ts", "DateTime64(3, 'UTC')"],
        ["seq", "UInt64"],
        ["msg", "String"],
        ["px", "Float64"],
      ]),
      rows: "250000",
      sortingKey: ["k_lc", "ts"],
      primaryKey: ["k_lc", "ts"],
      columns: [
        ...table("mkt", "full_tbl", [
          ["k_lc", "LowCardinality(String)"],
          ["ts", "DateTime64(3, 'UTC')"],
          ["seq", "UInt64"],
          ["msg", "String"],
          ["px", "Float64"],
        ]).columns.map((c, idx) => (idx <= 1 ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
      ],
      roles: { inferred: {}, annotated: { eventTime: "ts", assumedLag: { kind: "fixed", ns: "300000000000" } } },
    },
    {
      ...table("mkt", "hint_tbl", [
        ["tier", "String", ["gold", "silver"]],
        ["k", "Int64"],
        ["ts", "DateTime64(3, 'UTC')"],
        ["px", "Float64"],
      ]),
      rows: "250000",
    },
    { ...table("mkt", "rmt_tbl", [["id", "Int64"], ["v", "Int64"]]), engine: "ReplacingMergeTree", rows: "250000" },
  ]);

  const cat = catalog(snap) as unknown as { frame(p: unknown): FrameLike; table(db: string, tbl: string): Row };
  const full = cat.table("mkt", "full_tbl");
  const hint = cat.table("mkt", "hint_tbl");
  const rmt = cat.table("mkt", "rmt_tbl");

  // Round-trip + immutability + seal({ failOnAdvisory: true }) for all 4 new advisories.
  const fourQueries: readonly [AdvisoryCode, FrameLike][] = [
    ["A-INT-WRAP", hint.select((r: Row) => ({ x: r.k.add(1) }))],
    ["A-EXACT-LARGE", hint.agg((r: Row) => ({ u: r.tier.nunique() }))],
    ["A-WIDE-STRING", full.select("k_lc", "msg")],
    ["A-RIGHT-UNFILTERED", full.filter((r: Row) => r.k_lc.eq("A")).leftJoin(hint, { on: "ts", expect: "m:1", suffix: "_h" })],
  ];
  for (const [expected, q] of fourQueries) {
    const before = q.sql();
    const adv = q.advise();
    assert.ok(adv.some((a) => a.code === expected), `expected ${expected}`);
    assert.deepEqual(q.sql(), before, `${expected}: advise() must not alter sql/params/planHash`);
    const reloaded = cat.frame(loadPlan(canonicalize(q.toIR()), { mode: "safe" }));
    assert.deepEqual(codesOf(reloaded), codesOf(q), `${expected}: loaded plan preserves advisories`);
    assert.equal(planHash(reloaded.toIR()), before.planHash);
    assert.throws(
      () => seal({ q: q as never }, { target: "handlers", failOnAdvisory: true }),
      (err: unknown) => err instanceof Error && "code" in err && (err as { code: string }).code === "E-LAW",
    );
  }

  // Trigger all 17 AdvisoryCode values across realistic frames and assert exact full coverage of spec §13.
  const futBars = tableRef("mkt", "fut", {
    root: t.String,
    date: t.Date,
    contract: t.String,
    close: t.Float64,
    prev_close: t.Float64,
  }).expect(law.unique("root", "date"), { assume: true });

  const observed = new Set<AdvisoryCode>();
  const sampleQueries: readonly FrameLike[] = [
    full.select("k_lc", "msg"), // A-KEY-FILTER, A-WIDE-STRING
    full.filter((r: Row) => r.k_lc.str.lower().eq("a")), // A-KEY-WRAPPED
    full.filter((r: Row) => [r.k_lc.eq("A"), r.k_lc.le("Z")]), // A-LC-REDUNDANT-KEY
    hint.agg((r: Row) => ({ u: r.tier.nunique(), s: r.k.sum() })), // A-EXACT-LARGE, A-INT-WRAP
    full.filter((r: Row) => r.k_lc.eq("A")).leftJoin(hint, { on: "ts", suffix: "_h" }), // A-RIGHT-UNFILTERED, A-FANOUT
    rmt.final(), // A-FINAL-LARGE
    full.latestBy({ key: "k_lc", orderBy: "ts" }), // A-NONUNIQUE-ORDER
    full.groupBy("k_lc").agg((r: Row) => ({ p: r.px.argMax(r.ts) })), // A-NONUNIQUE-ORDER (argMax S10)
    full.expect(law.causal()), // A-ASSUMED-LAG
    hint.filter((r: Row) => r.tier.eq("platinum")), // A-VALUE-OUTSIDE
    hint.leftJoin(hint, { on: "k", expect: "1:1", suffix: "_r" }), // A-CTE-RESCAN
    full.expect(law.unique("ts"), { assume: true }).agg((r: Row) => ({ e: r.px.ewm({ halflife: "1h", orderBy: "ts" }) })), // A-EWM-LARGE
    futBars.pipe(
      panamaAdjust({
        close: "close",
        contract: "contract",
        prevContractClose: "prev_close",
        by: "root",
        orderBy: "date",
      }),
    ) as unknown as FrameLike, // A-MODEL-ASSUMPTION, A-NONCAUSAL
    full
      .withRoles({ identifiers: [["k_lc", { scheme: "acct" }], ["msg", { scheme: "order" }]] })
      .filter((r: Row) => r.k_lc.cast(t.String).eq(r.msg)), // A-SCHEME-MISMATCH
    (catalog(snapshotOf([{ ...table("adv", "plain_v", [["k", "String"]]), engine: "View", isView: true, viewKind: "view" }])).db as Record<string, Record<string, FrameLike>>)["adv"]!["plain_v"]!, // A-VIEW-SCAN
  ];
  for (const q of sampleQueries) for (const a of q.advise()) observed.add(a.code);
  assert.deepEqual([...observed].sort(), [...ALL_ADVISORY_CODES].sort());
});

test("§8.1, §13, L11, L12 [fixture]: advise() emits A-SCHEME-MISMATCH on conflicting join/asofJoin keys, eq/ne comparisons (unwrapping cast/nanToNull), and union columns, stays silent otherwise, and surfaces in seal governance (#496)", () => {
  const cat = catalog(
    snapshotOf([
      {
        ...table("erp", "orders", [
          ["account_no", "String"],
          ["legacy_ref", "String"],
          ["num_id", "UInt64"],
          ["f_id", "Float64"],
          ["ts", "DateTime64(3, 'UTC')"],
        ]),
        roles: {
          inferred: {},
          annotated: { identifiers: [["account_no", { scheme: "account" }]] },
        },
      },
      {
        ...table("erp", "invoices", [
          ["account_no", "String"],
          ["supplier_ref", "String"],
          ["num_str", "String"],
          ["ts", "DateTime64(3, 'UTC')"],
        ]),
        roles: {
          inferred: {},
          annotated: { identifiers: [["supplier_ref", { scheme: "supplier" }]] },
        },
      },
    ]),
  );

  const ordersBase = cat.db["erp"]!["orders"]!;
  const invoicesBase = cat.db["erp"]!["invoices"]!;
  const orders = ordersBase.withRoles({
    identifiers: [
      ["legacy_ref", { scheme: "legacy" }],
      ["num_id", { scheme: "account" }],
      ["f_id", { scheme: "legacy" }],
    ],
  });
  const invoices = invoicesBase.withRoles({
    identifiers: [
      ["account_no", { scheme: "supplier" }],
      ["num_str", { scheme: "supplier" }],
    ],
  });

  const mismatches = (f: FrameLike) => f.advise().filter((a) => a.code === "A-SCHEME-MISMATCH");

  // 1. Join & asofJoin equi-keys (same column name and mapped-key sugar `{ left: "right" }`):
  assert.equal(mismatches(orders.join(invoices, { on: "account_no", expect: "1:1" })).length, 1);
  assert.equal(mismatches(orders.leftJoin(invoices, { on: { account_no: "supplier_ref" }, expect: "1:1" })).length, 1);
  assert.equal(mismatches(orders.semiJoin(invoices, { on: "account_no" })).length, 1);
  assert.equal(mismatches(orders.antiJoin(invoices, { on: "account_no" })).length, 1);
  assert.equal(mismatches(orders.join(invoices, { on: "account_no", how: "full", expect: "1:1" })).length, 1);
  assert.equal(
    mismatches(orders.asofJoin(invoices, { on: "account_no", time: ["ts", "ts"], tieBreak: "unique" })).length,
    1,
  );

  // Matching schemes or concordance stay silent; branded vs unbranded raises A-SCHEME-MISMATCH (ADR 0161):
  const invoicesSame = invoicesBase.withRoles({ identifiers: [["supplier_ref", { scheme: "account" }]] });
  assert.equal(mismatches(orders.join(invoicesSame, { on: { account_no: "supplier_ref" }, expect: "1:1" })).length, 0);
  assert.equal(mismatches(orders.join(invoicesBase, { on: "account_no", expect: "1:1" })).length, 1);
  assert.equal(mismatches(orders.join(invoicesBase.withRoles({ concordance: true }), { on: "account_no", expect: "1:1" })).length, 0);

  // 2. EQ / NEQ binary comparisons (filter, select/assign, and cross-side join.where), unwrapping cast & nanToNull:
  assert.equal(mismatches(orders.filter((r: Row) => r.account_no.eq(r.legacy_ref))).length, 1);
  assert.equal(mismatches(orders.assign((r: Row) => ({ diff: r.num_id.cast(t.String).ne(r.legacy_ref) }))).length, 1);
  assert.equal(mismatches(orders.filter((r: Row) => r.f_id.nanToNull().cast(t.String).eq(r.account_no))).length, 1);
  assert.equal(
    mismatches(orders.join(invoices, { on: { account_no: "account_no" }, where: (l: Row, r: Row) => l.num_id.cast(t.String).eq(r.num_str), expect: "1:1" })).length,
    2, // once for join key account_no, once for where l.num_id.cast(String) == r.num_str
  );

  // Same scheme, both retracted, concordance, or non-column comparisons stay silent; branded vs unbranded column warns (ADR 0161):
  assert.equal(mismatches(orders.filter((r: Row) => r.num_id.cast(t.String).eq(r.account_no))).length, 0);
  assert.equal(
    mismatches(orders.withRoles({ identifiers: [["legacy_ref", { enabled: false }]] }).filter((r: Row) => r.account_no.eq(r.legacy_ref))).length,
    1,
  );
  assert.equal(
    mismatches(orders.withRoles({ identifiers: [["account_no", { enabled: false }], ["legacy_ref", { enabled: false }]] }).filter((r: Row) => r.account_no.eq(r.legacy_ref))).length,
    0,
  );
  assert.equal(
    mismatches(orders.withRoles({ concordance: true }).filter((r: Row) => r.account_no.eq(r.legacy_ref))).length,
    0,
  );
  assert.equal(
    mismatches(orders.assign((r: Row) => ({ legacy_ref: r.legacy_ref.str.concat("-v2") })).filter((r: Row) => r.account_no.eq(r.legacy_ref))).length,
    1,
  );
  assert.equal(
    mismatches(orders.filter((r: Row) => r.account_no.eq(r.legacy_ref.str.concat("-v2")))).length,
    0,
  );
  assert.equal(mismatches(orders.filter((r: Row) => r.account_no.eq("acct:123"))).length, 0);

  // 3. Union across branches (including reordered columns) with differing schemes or branded vs unbranded:
  const b1 = orders.select("account_no", "ts");
  const b2 = invoices.select("supplier_ref", "ts").rename({ supplier_ref: "account_no" });
  const b2Reordered = invoices.select("ts", "supplier_ref").rename({ supplier_ref: "account_no" });
  assert.equal(mismatches(b1.union(b2)).length, 1);
  assert.equal(mismatches(b1.union(b2Reordered)).length, 1);
  assert.equal(mismatches(b1.union(invoicesBase.select("account_no", "ts"))).length, 1);
  assert.equal(
    mismatches((b1.assign((r: Row) => ({ account_no: r.account_no.unbrand() })) as FrameLike).union(invoicesBase.select("account_no", "ts"))).length,
    0,
  );
  assert.equal(mismatches(b1.union(invoicesBase.select("account_no", "ts").withRoles({ concordance: true }))).length, 0);

  // 4. Advisories never alter SQL/params/planHash, round-trip via loadPlan, and populate seal governance:
  const sample = orders.join(invoices, { on: { account_no: "supplier_ref" }, expect: "1:1" });
  const unannotated = ordersBase.join(invoicesBase, { on: { account_no: "supplier_ref" }, expect: "1:1" });
  const beforeAdvice = sample.sql();
  assert.ok(sample.advise().some((a) => a.code === "A-SCHEME-MISMATCH"));
  assert.deepEqual(sample.sql(), beforeAdvice);
  assert.deepEqual(
    { sql: beforeAdvice.sql, params: beforeAdvice.params, settings: beforeAdvice.settings },
    { sql: unannotated.sql().sql, params: unannotated.sql().params, settings: unannotated.sql().settings },
  );
  const reloaded = cat.frame(loadPlan(canonicalize(sample.toIR()), { mode: "safe" }));
  assert.deepEqual(codesOf(reloaded), codesOf(sample));
  assert.throws(
    () => seal({ q: sample as never }, { target: "handlers", failOnAdvisory: true }),
    (err: unknown) => err instanceof Error && "code" in err && (err as { code: string }).code === "E-LAW",
  );
  const sealed = seal({ q: sample as never }, { target: "handlers", catalog: cat as never });
  const gov = sealed.manifest.queries[0]!.governance!;
  assert.ok(gov.advisories.some((a) => a.code === "A-SCHEME-MISMATCH"));
  assert.deepEqual(gov.roles.identifiers, sample.roles().roles.identifiers);
  assert.deepEqual(gov.roles.identifiers, [
    ["legacy_ref", { scheme: "legacy" }],
    ["num_id", { scheme: "account" }],
    ["f_id", { scheme: "legacy" }],
    ["account_no_right", { scheme: "supplier" }],
    ["num_str", { scheme: "supplier" }],
  ]);
});

test("§8.4, §13 [fixture]: scalar subquery() preserves MergeTree key pruning (no A-KEY-FILTER) while walking subplans for advisories (#495)", () => {
  const snap = snapshotOf([
    {
      ...table("mkt", "acct_adv", [["account_no", "String"], ["period", "UInt32"], ["balance", "Int64"]]),
      engine: "MergeTree",
      sortingKey: ["period", "account_no"],
      primaryKey: ["period", "account_no"],
      rows: "250000",
    },
    {
      ...table("mkt", "periods_ref", [["period", "UInt32"]]),
      engine: "MergeTree",
      sortingKey: ["period"],
      primaryKey: ["period"],
      rows: "100",
    },
  ]);
  const cat = catalog(snap) as unknown as { table(db: string, t: string): any };
  const tbl = cat.table("mkt", "acct_adv");
  const periodsRef = cat.table("mkt", "periods_ref");
  const qRef = tbl
    .filter((r: any) => [
      r.period.eq(subquery(periodsRef.agg((x: any) => ({ m: x.period.max() })))),
      r.account_no.eq(param("n")),
    ])
    .select("account_no", "period", "balance");
  assert.deepEqual(
    codesOf(qRef as FrameLike).filter((c) => c === "A-KEY-FILTER"),
    [],
  );

  const qSelfFiltered = tbl
    .filter((r: any) => [
      r.period.eq(subquery(tbl.filter((x: any) => x.period.ge(202001)).agg((x: any) => ({ m: x.period.max() })))),
      r.account_no.eq(param("n")),
    ])
    .select("account_no", "period", "balance");
  assert.deepEqual(
    codesOf(qSelfFiltered as FrameLike).filter((c) => c === "A-KEY-FILTER"),
    [],
  );

  // Advisories inside the subquery's own plan still surface on the enclosing frame.
  const badSub = tbl.filter((r: any) => r.balance.gt(0)).agg((r: any) => ({ u: r.account_no.nunique() }));
  const withInnerAdv = tbl.filter((r: any) => r.period.eq(subquery(badSub)));
  assert.ok(codesOf(withInnerAdv as FrameLike).includes("A-EXACT-LARGE"));
});

test("§4.2, S25, L14 [fixture]: advise() emits A-VALUE-OUTSIDE on exclusive numeric/decimal range bounds and regex patterns for literals and bound parameters without altering SQL (#513)", () => {
  const snap = snapshotOf([
    {
      ...table("fin", "loans", [
        ["fund_pretium_id", "String"],
        ["rate_f", "Float64"],
        ["rate_d", "Decimal(10, 4)"],
        ["term_d", "Int32"],
      ]),
      columns: [
        {
          name: "fund_pretium_id",
          position: 1,
          typeText: "String",
          dtype: { kind: "string" },
          keys: { sorting: true, primary: true, partition: false, sampling: false },
          domain: { pattern: { standing: "declared", regex: "^fund:[a-z0-9_.-]+$", sources: ["constraint"] } },
        },
        {
          name: "rate_f",
          position: 2,
          typeText: "Float64",
          dtype: { kind: "float", bits: 64 },
          keys: { sorting: false, primary: false, partition: false, sampling: false },
          domain: { range: { standing: "declared", min: "0", max: "0.25", minExclusive: true } },
        },
        {
          name: "rate_d",
          position: 3,
          typeText: "Decimal(10, 4)",
          dtype: { kind: "decimal", precision: 10, scale: 4 },
          keys: { sorting: false, primary: false, partition: false, sampling: false },
          domain: { range: { standing: "declared", min: "0", max: "0.25", minExclusive: true } },
        },
        {
          name: "term_d",
          position: 4,
          typeText: "Int32",
          dtype: { kind: "int", bits: 32, signed: true },
          keys: { sorting: false, primary: false, partition: false, sampling: false },
          domain: { range: { standing: "declared", min: "1", max: "360" } },
        },
        {
          name: "re2_only",
          position: 5,
          typeText: "String",
          dtype: { kind: "string" },
          keys: { sorting: false, primary: false, partition: false, sampling: false },
          domain: { pattern: { standing: "declared", regex: "(?P<prefix>a+)[", sources: ["constraint"] } },
        },
      ],
    },
  ]);
  const loans = (catalog(snap).db["fin"]!["loans"]! as unknown) as {
    filter(fn: (r: any) => unknown): any;
  };
  const outside = (f: any) => f.advise().filter((a: { code: string }) => a.code === "A-VALUE-OUTSIDE");

  // Exclusive lower bound 0 rejects eq(0), eq(-1), lte(0), lt(0), and huge out-of-range rate 103801.68; accepts 0.25 and gt(0):
  assert.equal(outside(loans.filter((r) => r.rate_f.eq(0))).length, 1);
  assert.equal(outside(loans.filter((r) => r.rate_f.eq(103801.68))).length, 1);
  assert.equal(outside(loans.filter((r) => r.rate_f.le(0))).length, 1);
  assert.equal(outside(loans.filter((r) => r.rate_f.gt(0.25))).length, 1);
  assert.equal(outside(loans.filter((r) => r.rate_f.gt(0).and(r.rate_f.le(0.25)))).length, 0);
  assert.equal(outside(loans.filter((r) => r.rate_f.eq(0.25))).length, 0);

  // Decimal(10, 4) checks exact decimal range bounds on literals and bound parameters:
  assert.equal(outside(loans.filter((r) => r.rate_d.eq(0))).length, 1);
  assert.equal(outside(loans.filter((r) => r.rate_d.eq("103801.68"))).length, 1);
  assert.equal(outside(loans.filter((r) => r.rate_d.eq("0.125"))).length, 0);
  const pRate = loans.filter((r) => r.rate_d.eq(param("p")));
  assert.equal(outside(pRate.bind({ p: "0" })).length, 1);
  assert.equal(outside(pRate.bind({ p: "103801.68" })).length, 1);
  assert.equal(outside(pRate.bind({ p: "0.25" })).length, 0);
  // Arithmetic scaling factor (e.g. mul(100)) is NOT compared against domain range:
  assert.equal(outside(loans.filter((r) => r.rate_f.mul(100).gt(1))).length, 0);

  // Integer inclusive range & isIn() list checks:
  assert.equal(outside(loans.filter((r) => r.term_d.isIn([12, 500]))).length, 1);
  assert.equal(outside(loans.filter((r) => r.term_d.eq(1))).length, 0);

  // Pattern domain checks literals, isIn, and bound parameters, and skips unsupported RE2 syntax safely:
  assert.equal(outside(loans.filter((r) => r.fund_pretium_id.eq("raw_code"))).length, 1);
  assert.equal(outside(loans.filter((r) => r.fund_pretium_id.eq("fund:alpha-1"))).length, 0);
  assert.equal(outside(loans.filter((r) => r.fund_pretium_id.eq(param("id"))).bind({ id: "bad" })).length, 1);
  assert.equal(outside(loans.filter((r) => r.fund_pretium_id.eq(param("id"))).bind({ id: "fund:alpha_2" })).length, 0);
  assert.equal(outside(loans.filter((r) => r.re2_only.eq("anything"))).length, 0);
});

test("§8.1, §13, L11, L12 [fixture]: explicit unbrand() suppresses A-SCHEME-MISMATCH while cast(t.String) preserves it, and isIn()/union() close scheme blind spots (#530)", () => {
  const snap = snapshotOf([
    {
      ...table("erp", "ids_530", [
        ["fund_id", "String"],
        ["acct_id", "String"],
        ["raw_id", "String"],
      ]),
      roles: {
        inferred: {},
        annotated: {
          identifiers: [
            ["fund_id", { scheme: "fund" }],
            ["acct_id", { scheme: "account" }],
          ],
        },
      },
    },
  ]);
  const cat = catalog(snap);
  const tbl = cat.db["erp"]!["ids_530"]! as unknown as FrameLike;
  const mismatches = (f: FrameLike) => f.advise().filter((a) => a.code === "A-SCHEME-MISMATCH");

  // Intentional cast(t.String) still triggers A-SCHEME-MISMATCH and suggests unbrand():
  const castCmp = tbl.filter((r: Row) => r.fund_id.cast(t.String).eq(r.raw_id));
  const castAdvice = mismatches(castCmp);
  assert.equal(castAdvice.length, 1);
  assert.match(castAdvice[0]!.suggestion ?? "", /unbrand\(\)/);

  // Explicit unbrand() drops #schemeTarget cleanly (including behind cast()) and lowers as identity SQL:
  const unbrandCmp = tbl.filter((r: Row) => r.fund_id.unbrand().eq(r.raw_id));
  assert.equal(mismatches(unbrandCmp).length, 0);
  assert.equal(mismatches(tbl.filter((r: Row) => r.fund_id.unbrand().cast(t.String).eq(r.acct_id))).length, 0);
  const baseSql = tbl.filter((r: Row) => r.fund_id.eq(r.raw_id)).sql();
  assert.deepEqual({ sql: unbrandCmp.sql().sql, params: unbrandCmp.sql().params }, { sql: baseSql.sql, params: baseSql.params });

  // Literals & list parameters in isIn() remain silent:
  assert.equal(mismatches(tbl.filter((r: Row) => r.fund_id.isIn(["F-1", "F-2"]))).length, 0);
  assert.equal(mismatches(tbl.filter((r: Row) => r.fund_id.isIn(param("ids"))).bind({ ids: ["F-1"] })).length, 0);

  // IR isIn() comparing column expressions emits A-SCHEME-MISMATCH unless unbranded or concordance:
  const rawPlan = tbl.filter((r: Row) => r.fund_id.eq(r.acct_id)).toIR() as {
    root: { kind: string; source: Plan["root"]; predicates: unknown[] };
  };
  const makeInPlan = (arg: unknown, values: unknown[]): Plan => ({
    ...(tbl.toIR() as Plan),
    root: {
      kind: "filter",
      source: rawPlan.root.source,
      predicates: [{ kind: "in", arg, values }],
    } as Plan["root"],
  });
  const colNode = (name: string) => ({ kind: "col", name });
  const inConflict = (cat as unknown as { frame(p: Plan): FrameLike }).frame(makeInPlan(colNode("fund_id"), [colNode("acct_id")]));
  assert.equal(inConflict.advise().filter((a) => a.code === "A-SCHEME-MISMATCH").length, 1);

  const inBrandedVsRaw = (cat as unknown as { frame(p: Plan): FrameLike }).frame(makeInPlan(colNode("fund_id"), [colNode("raw_id")]));
  assert.equal(inBrandedVsRaw.advise().filter((a) => a.code === "A-SCHEME-MISMATCH").length, 1);

  const inUnbranded = (cat as unknown as { frame(p: Plan): FrameLike }).frame(
    makeInPlan({ kind: "builtin", name: "unbrand", args: [colNode("fund_id")], options: {} }, [colNode("raw_id")]),
  );
  assert.equal(inUnbranded.advise().filter((a) => a.code === "A-SCHEME-MISMATCH").length, 0);
});

test("§13, L11 [fixture]: advise() emits A-VIEW-SCAN on plain, parameterized, and stacked views (recommending catalog RMV/MV targets) without false positives on RMV target tables, and final() rejects views (#530)", () => {
  const snap = snapshotOf([
    {
      ...table("core", "holdings_raw", [
        ["as_of_date", "Date32"],
        ["fund_id", "String"],
        ["nav", "Float64"],
      ]),
      engine: "MergeTree",
      rows: "500000",
      sortingKey: ["as_of_date", "fund_id"],
      primaryKey: ["as_of_date", "fund_id"],
    },
    {
      ...table("core", "holdings_daily_mat", [
        ["as_of_date", "Date32"],
        ["fund_id", "String"],
        ["nav", "Float64"],
      ]),
      engine: "ReplacingMergeTree",
      rows: "500000",
      sortingKey: ["as_of_date", "fund_id"],
      primaryKey: ["as_of_date", "fund_id"],
      rmvSourceView: {
        database: "core",
        view: "holdings_daily_rmv",
        cadence: "EVERY 1 HOUR",
        sources: [{ database: "core", table: "holdings_raw" }],
      },
    },
    {
      ...table("core", "v_holdings", [
        ["as_of_date", "Date32"],
        ["fund_id", "String"],
        ["nav", "Float64"],
      ]),
      engine: "View",
      isView: true,
      viewKind: "view",
      viewMeta: {
        sources: [{ database: "core", table: "holdings_raw" }],
      },
    },
    {
      ...table("core", "v_holdings_stacked", [
        ["as_of_date", "Date32"],
        ["fund_id", "String"],
        ["nav", "Float64"],
      ]),
      engine: "View",
      isView: true,
      viewKind: "view",
      viewMeta: {
        sources: [{ database: "core", table: "v_holdings" }],
      },
    },
    {
      ...table("core", "v_holdings_param", [
        ["as_of_date", "Date32"],
        ["nav", "Float64"],
      ]),
      engine: "ParameterizedView",
      isView: true,
      viewKind: "view",
      viewMeta: {
        sources: [{ database: "core", table: "holdings_raw" }],
      },
    },
    {
      ...table("core", "holdings_daily_rmv", [
        ["as_of_date", "Date32"],
        ["fund_id", "String"],
        ["nav", "Float64"],
      ]),
      engine: "MaterializedView",
      isView: true,
      viewKind: "refreshable",
      viewMeta: {
        target: { database: "core", table: "holdings_daily_mat" },
        sources: [{ database: "core", table: "holdings_raw" }],
        refresh: { mode: "every", interval: "1 HOUR" },
      },
    },
  ]);

  const cat = catalog(snap);
  const plainView = cat.db["core"]!["v_holdings"]! as unknown as FrameLike;
  const stackedView = cat.db["core"]!["v_holdings_stacked"]! as unknown as FrameLike;
  const matTarget = cat.db["core"]!["holdings_daily_mat"]! as unknown as FrameLike;
  const rmvView = cat.db["core"]!["holdings_daily_rmv"]! as unknown as FrameLike;

  // 1. Plain view emits A-VIEW-SCAN with RMV target suggestion and no bogus A-KEY-FILTER:
  const plainAdv = plainView.advise();
  assert.deepEqual(plainAdv.map((a) => a.code), ["A-VIEW-SCAN"]);
  assert.match(plainAdv[0]!.message, /core\.v_holdings/);
  assert.match(plainAdv[0]!.suggestion ?? "", /core\.holdings_daily_mat/);
  assert.match(plainAdv[0]!.suggestion ?? "", /EVERY 1 HOUR/);

  // 2. Stacked view notes upstream view and ClickHouse Code: 572 risk, plus RMV target:
  const stackedAdv = stackedView.advise();
  assert.deepEqual(stackedAdv.map((a) => a.code), ["A-VIEW-SCAN"]);
  assert.match(stackedAdv[0]!.message, /Stacked view core\.v_holdings_stacked/);
  assert.match(stackedAdv[0]!.message, /core\.v_holdings/);
  assert.match(stackedAdv[0]!.message, /572/);
  assert.match(stackedAdv[0]!.suggestion ?? "", /core\.holdings_daily_mat/);

  // 3. Parameterized view (node.kind === "view") emits A-VIEW-SCAN whether cataloged or uncataloged:
  const conn = syncMockConnection(snap);
  const paramCatalogedAdv = conn.view("core.v_holdings_param", { as_of: "2026-01-01" }).advise();
  assert.deepEqual(paramCatalogedAdv.map((a) => a.code), ["A-VIEW-SCAN"]);
  assert.match(paramCatalogedAdv[0]!.suggestion ?? "", /core\.holdings_daily_mat/);
  const paramUncatalogedAdv = conn.view("core.ad_hoc_pv", { k: 1 }).advise();
  assert.deepEqual(paramUncatalogedAdv.map((a) => a.code), ["A-VIEW-SCAN"]);

  // 4. Materialized storage target table (rmvSourceView) NEVER emits A-VIEW-SCAN, and supports .final():
  const matPrunedCodes = codesOf(matTarget.final().filter((r: Row) => r.as_of_date.ge(lit("2026-01-01", t.Date32))));
  assert.equal(matPrunedCodes.includes("A-VIEW-SCAN"), false);
  assert.ok(matPrunedCodes.includes("A-FINAL-LARGE"));

  // 5. .final() rejects all views (isView === true) via builder and loadPlan, while preserving tableRef.final():
  assert.throws(() => (plainView as unknown as { final(): unknown }).final(), (e: unknown) => (e as { code?: string }).code === "E-TYPE");
  assert.throws(() => (rmvView as unknown as { final(): unknown }).final(), (e: unknown) => (e as { code?: string }).code === "E-TYPE");
  const rawFinalPlan = (matTarget as unknown as { final(): { toIR(): Plan } }).final().toIR();
  const viewFinalPlan: Plan = {
    ...rawFinalPlan,
    root: { ...(rawFinalPlan.root as { kind: "scan"; final: true }), database: "core", table: "v_holdings" } as Plan["root"],
  };
  assert.throws(() => (cat as unknown as { frame(p: Plan): FrameLike }).frame(viewFinalPlan), (e: unknown) => (e as { code?: string }).code === "E-TYPE");
  assert.doesNotThrow(() => tableRef("core", "unannotated_rmt", { id: t.UInt64 }).final().sql());
});

test("§13 [fixture]: keyColOf() ignores non-monotonic hash/modulo sorting keys and monotonic builtins clear A-KEY-WRAPPED (#530)", () => {
  const mkTable = (tblName: string, sortingKey: string[]) =>
    catalog(
      snapshotOf([
        {
          ...table("mkt", tblName, [
            ["user_id", "String"],
            ["ts", "DateTime('UTC')"],
            ["d", "Date32"],
            ["n", "Int64"],
            ["note", "String"],
          ]),
          engine: "MergeTree",
          rows: "500000",
          sortingKey,
          primaryKey: sortingKey,
        },
      ]),
    ).db["mkt"]![tblName]! as unknown as FrameLike;

  for (const exprKey of [
    "sipHash64(user_id)",
    "cityHash64(user_id)",
    "xxHash64(user_id)",
    "farmHash64(user_id)",
    "MD5(user_id)",
    "SHA256(user_id)",
    "murmurHash2_32(user_id)",
    "murmurHash3_32(user_id)",
    "halfMD5(user_id)",
    "modulo(n, 64)",
    "n % 64",
  ]) {
    const tbl = mkTable(`hash_${exprKey.replace(/[^a-zA-Z0-9]/g, "_")}`, [exprKey]);
    const eqAdv = codesOf(tbl.filter((r: Row) => r.user_id.eq("u1").and(r.n.eq(1))).select("note"));
    // Must not falsely assume user_id/n equality prunes granules (A-WIDE-STRING remains, no bogus A-KEY-WRAPPED):
    assert.ok(eqAdv.includes("A-WIDE-STRING"), `expected A-WIDE-STRING for ${exprKey}, got ${eqAdv.join(",")}`);
    assert.equal(eqAdv.includes("A-KEY-WRAPPED"), false, `unexpected A-KEY-WRAPPED for ${exprKey}`);
  }

  // Direct string key with unbrand() does NOT emit A-KEY-WRAPPED:
  const brandedKey = mkTable("branded_key", ["user_id"]).withRoles({ identifiers: [["user_id", { scheme: "uid" }]] });
  const unbrandCodes = codesOf(brandedKey.filter((r: Row) => r.user_id.unbrand().eq("u1")));
  assert.deepEqual(unbrandCodes, []);

  // Bucket-floor modulo and monotonic date expressions still extract sorting keys and prune cleanly:
  const bucketed = mkTable("bucketed", ["n - (n % 60000)"]);
  assert.deepEqual(codesOf(bucketed.filter((r: Row) => r.n.ge(0))), []);
  const dateKeyed = mkTable("date_keyed", ["d"]);
  assert.deepEqual(codesOf(dateKeyed.filter((r: Row) => r.d.addDays(-35).ge(lit("2026-01-01", t.Date32)))), []);
  assert.deepEqual(codesOf(dateKeyed.filter((r: Row) => r.d.startOfQuarter().ge(lit("2026-01-01", t.Date32)))), []);
  assert.deepEqual(codesOf(dateKeyed.filter((r: Row) => r.d.plus("1d").ge(lit("2026-01-01", t.Date32)))), []);
  assert.deepEqual(codesOf(dateKeyed.filter((r: Row) => r.d.minus("1d").ge(lit("2026-01-01", t.Date32)))), []);
});

test("decision 0191 (#577) [fixture]: advise().text formats clean human-readable summaries while staying non-enumerable on the frozen AdvisoryList", () => {
  const nums = tableRef("mkt", "adv_text_577", {
    a64: t.Int64,
    b64: t.Int64,
    x: t.Float64,
  });

  // Empty advisory list: clean text, deepEqual [], JSON [], non-enumerable .text, util.inspect matches .text.
  const empty = nums.select("x").advise();
  assert.equal(Array.isArray(empty), true);
  assert.equal(Object.isFrozen(empty), true);
  assert.deepEqual(empty, []);
  assert.equal(JSON.stringify(empty), "[]");
  assert.deepEqual(Object.keys(empty), []);
  const desc = Object.getOwnPropertyDescriptor(empty, "text");
  assert.ok(desc);
  assert.equal(desc.enumerable, false);
  assert.equal(desc.writable, false);
  assert.equal(desc.configurable, false);
  assert.equal(empty.text, "No advisories.");
  assert.equal(inspect(empty), empty.text);

  // Non-empty advisory list includes count, code, message, and suggestion, while staying non-enumerable.
  const wrapped = nums.select((r) => ({ s: r.a64.add(r.b64) })).advise();
  assert.ok(wrapped.length >= 1);
  assert.equal(Array.isArray(wrapped), true);
  assert.equal(Object.isFrozen(wrapped), true);
  assert.ok(!Object.keys(wrapped).includes("text"));
  assert.equal(JSON.parse(JSON.stringify(wrapped)).length, wrapped.length);
  assert.match(wrapped.text, new RegExp(`^Advisories \\(${wrapped.length}\\):`));
  assert.ok(wrapped.text.includes("[A-INT-WRAP]"), wrapped.text);
  assert.ok(wrapped.text.includes("suggestion: "), wrapped.text);
  assert.equal(inspect(wrapped), wrapped.text);
});

test("L13, L15 [fixture]: advise() detects A-EWM-LARGE and A-EXACT-LARGE in wrapped window expressions across select, assign, qualify, filter, sortBy, and agg (#624)", () => {
  const bigTbl = {
    ...table("mkt", "ticks_624", [
      ["sym", "LowCardinality(String)"],
      ["ts", "DateTime64(3, 'UTC')"],
      ["px", "Float64"],
    ]),
    rows: "250000",
  };
  const smallTbl = { ...bigTbl, table: "small_ticks_624", rows: "5000" };
  const cat = catalog(snapshotOf([bigTbl, smallTbl])) as unknown as {
    table(db: string, tbl: string): Row;
    frame(p: Plan): FrameLike;
  };
  const big = cat.table("mkt", "ticks_624").expect(law.unique("sym", "ts"), { assume: true }).expect(law.unique("ts"), { assume: true });
  const small = cat.table("mkt", "small_ticks_624").expect(law.unique("sym", "ts"), { assume: true }).expect(law.unique("ts"), { assume: true });

  const exactCodes = (f: FrameLike) => codesOf(f).filter((c) => c === "A-EXACT-LARGE");
  const ewmCodes = (f: FrameLike) => codesOf(f).filter((c) => c === "A-EWM-LARGE");

  // Wrapped A-EXACT-LARGE in assign/select, qualify, filter, sortBy, and agg.
  for (const [label, q] of [
    ["assign wrapped sub quantile", big.assign((r: Row) => ({ diff: r.px.sub(r.px.quantile(0.95).over()) }))],
    ["select wrapped when quantile", big.select((r: Row) => ({ v: when([[r.px.gt(0), r.px.quantile(0.95).over({ by: r.sym })]], 0) }))],
    ["assign wrapped nunique", big.assign((r: Row) => ({ n: r.sym.nunique().over().add(1) }))],
    ["qualify wrapped quantile", big.qualify((r: Row) => r.px.gt(r.px.quantile(0.95).over({ by: r.sym })))],
    ["filter wrapped quantile", big.filter((r: Row) => r.px.gt(r.px.quantile(0.95).over()))],
    ["sortBy wrapped quantile", big.sortBy((r: Row) => r.px.sub(r.px.quantile(0.95).over({ by: r.sym })))],
    ["agg wrapped quantile", big.agg((r: Row) => ({ spread: r.px.max().sub(r.px.quantile(0.95)) }))],
  ] as const) {
    assert.deepEqual(exactCodes(q as FrameLike), ["A-EXACT-LARGE"], label);
    const reloaded = cat.frame(loadPlan(canonicalize((q as FrameLike).toIR()), { mode: "safe" }));
    assert.deepEqual(exactCodes(reloaded), ["A-EXACT-LARGE"], `${label} round-trip`);
  }

  // Deduplication: multiple wrapped exact windows in one stage emit a single A-EXACT-LARGE.
  const multiExact = big.assign((r: Row) => ({
    a: r.px.sub(r.px.quantile(0.95).over()),
    b: r.px.add(r.px.quantile(0.99).over({ by: r.sym })),
  }));
  assert.deepEqual(exactCodes(multiExact), ["A-EXACT-LARGE"]);

  // Approx window before exact window in the same expression still flags the exact window; approx-only stays silent.
  const mixedExact = big.assign((r: Row) => ({
    d: r.px.quantile(0.95, { approx: true }).over().sub(r.px.quantile(0.99).over()),
  }));
  assert.deepEqual(exactCodes(mixedExact), ["A-EXACT-LARGE"]);
  assert.deepEqual(exactCodes(big.assign((r: Row) => ({ d: r.px.sub(r.px.quantile(0.95, { approx: true }).over()) }))), []);

  // Omitted optional qualify predicate containing exact window clears A-EXACT-LARGE; bound keeps it.
  const optQual = big.qualify((r: Row) => r.px.quantile(0.95).over().gt(param.optional("cut")));
  assert.deepEqual(exactCodes(optQual), ["A-EXACT-LARGE"]);
  assert.deepEqual(exactCodes(optQual.bind({ cut: undefined })), []);
  assert.deepEqual(exactCodes(optQual.bind({ cut: 10 })), ["A-EXACT-LARGE"]);

  // Wrapped A-EWM-LARGE in assign/select, qualify, filter, sortBy, and agg.
  for (const [label, q] of [
    ["assign wrapped when unpartitioned ewm", small.assign((r: Row) => ({ e: when([[r.px.gt(0), r.px.ewm({ halflife: "1h", orderBy: r.ts }).over()]], 0) }))],
    ["select wrapped sub unpartitioned ewm", small.select((r: Row) => ({ e: r.px.sub(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over()) }))],
    ["qualify wrapped unpartitioned ewm", small.qualify((r: Row) => r.px.gt(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over()))],
    ["filter wrapped partitioned large ewm", big.filter((r: Row) => r.px.gt(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over({ by: r.sym })))],
    ["sortBy wrapped unpartitioned ewm", small.sortBy((r: Row) => r.px.sub(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over()))],
    ["agg wrapped unpartitioned ewm", small.agg((r: Row) => ({ e: when([[count().gt(0), r.px.ewm({ halflife: "1h", orderBy: r.ts })]], 0) }))],
  ] as const) {
    assert.deepEqual(ewmCodes(q as FrameLike), ["A-EWM-LARGE"], label);
    const reloaded = cat.frame(loadPlan(canonicalize((q as FrameLike).toIR()), { mode: "safe" }));
    assert.deepEqual(ewmCodes(reloaded), ["A-EWM-LARGE"], `${label} round-trip`);
  }

  // Partitioned ewm on small table is silent; partitioned + unpartitioned in same expression catches the unpartitioned one once.
  assert.deepEqual(
    ewmCodes(small.assign((r: Row) => ({ e: r.px.sub(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over({ by: r.sym })) }))),
    [],
  );
  assert.deepEqual(
    ewmCodes(
      small.assign((r: Row) => ({
        e: r.px.ewm({ halflife: "1h", orderBy: r.ts }).over({ by: r.sym }).add(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over()),
      })),
    ),
    ["A-EWM-LARGE"],
  );
  // Deduplication: two unpartitioned wrapped ewms in one stage emit a single A-EWM-LARGE.
  assert.deepEqual(
    ewmCodes(
      small.assign((r: Row) => ({
        a: r.px.sub(r.px.ewm({ halflife: "1h", orderBy: r.ts }).over()),
        b: r.px.add(r.px.ewm({ halflife: "2h", orderBy: r.ts }).over()),
      })),
    ),
    ["A-EWM-LARGE"],
  );
});

test("L15 [fixture]: withTotals() does not emit false A-CTE-RESCAN while preserving L15 round-trip and genuine rescan detection (#624)", () => {
  const cat = catalog(
    snapshotOf([
      table("mkt", "orders_wt_624", [
        ["sym", "String"],
        ["side", "Enum8('BUY' = 1, 'SELL' = 2)"],
        ["qty", "UInt32"],
        ["price", "Float64"],
        ["sub", "Nullable(String)"],
      ]),
    ]),
  ) as unknown as { table(db: string, tbl: string): Row; frame(p: Plan): FrameLike };
  const tbl = cat.table("mkt", "orders_wt_624");
  const filtered = tbl.filter((r: Row) => r.qty.gt(10));
  const rescanCodes = (f: FrameLike) => codesOf(f).filter((c) => c === "A-CTE-RESCAN");

  const forms: readonly [string, FrameLike][] = [
    ["groupBy().agg().withTotals()", filtered.groupBy("sym").agg((r: Row) => ({ total: r.qty.sum() })).withTotals()],
    ["groupBy().withTotals().agg()", filtered.groupBy("sym").withTotals().agg((r: Row) => ({ total: r.qty.sum() }))],
    ["groupBy({ dropNull }).withTotals().count()", filtered.groupBy("sub", { dropNull: true }).withTotals().count("n")],
    ["groupBy().agg().sortBy().withTotals()", filtered.groupBy("sym").agg((r: Row) => ({ total: r.qty.sum() })).sortBy("sym").withTotals()],
    ["countBy().withTotals()", filtered.countBy("sym").withTotals()],
    ["pivot().sortBy().withTotals()", filtered.pivot({ by: "sym", on: "side", total: true }).sortBy("sym").withTotals()],
    ["flag name collision __chdf_is_total", filtered.groupBy("sym").withTotals().agg(() => ({ __chdf_is_total: count() }))],
  ];
  for (const [label, q] of forms) {
    assert.deepEqual(rescanCodes(q), [], label);
    const ir = q.toIR();
    const bytes = canonicalize(ir);
    const reloaded = cat.frame(loadPlan(bytes, { mode: "safe" }));
    assert.equal(planHash(reloaded.toIR()), planHash(ir), `${label} L15 planHash`);
    assert.deepEqual(reloaded.sql(), q.sql(), `${label} L15 sql`);
    assert.deepEqual(rescanCodes(reloaded), [], `${label} loaded advise`);
  }

  // Genuine repeated subplan inside withTotals() or reusing the withTotals() frame itself STILL triggers A-CTE-RESCAN once.
  const dupBase = filtered.union(filtered);
  assert.deepEqual(rescanCodes(dupBase.groupBy("sym").withTotals().count("n")), ["A-CTE-RESCAN"]);
  const selfJoined = tbl.join(tbl, { on: "sym", suffix: "_r", expect: "m:m" });
  assert.deepEqual(rescanCodes(selfJoined.groupBy("sym").withTotals().count("n")), ["A-CTE-RESCAN"]);
  const wt = filtered.groupBy("sym").withTotals().count("n");
  assert.deepEqual(rescanCodes(wt.union(wt)), ["A-CTE-RESCAN"]);
});

test("L15 [fixture]: unsorted capped limit(n) and head(n) suppress A-KEY-FILTER while sorted, filtered, aggregated, or uncapped scans keep it (#624)", async () => {
  const base = table("mkt", "keyed_cap_624", [
    ["sym", "String"],
    ["ts", "DateTime('UTC')"],
    ["px", "Float64"],
    ["note", "String"],
  ]);
  const snap = snapshotOf([
    {
      ...base,
      rows: "500000",
      sortingKey: ["sym", "ts"],
      primaryKey: ["sym", "ts"],
      columns: base.columns.map((c) =>
        c.name === "sym" || c.name === "ts" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c,
      ),
    },
  ]);
  const cat = catalog(snap) as unknown as { table(db: string, tbl: string): Row };
  const big = cat.table("mkt", "keyed_cap_624");
  const keyAndWide = (f: FrameLike) => codesOf(f).filter((c) => c === "A-KEY-FILTER" || c === "A-WIDE-STRING");

  // Unsorted capped preview queries suppress both A-KEY-FILTER and A-WIDE-STRING.
  assert.deepEqual(keyAndWide(big.limit(10)), []);
  assert.deepEqual(keyAndWide(big.select("sym", "px").limit(10)), []);
  assert.deepEqual(keyAndWide(big.limit(10).select("sym", "px")), []);
  assert.deepEqual(keyAndWide(big.limit(8192)), []);
  assert.deepEqual(keyAndWide(big.limit(10, { offset: 100 })), []);

  // Uncapped, large-limit, large-offset, sorted, filtered, aggregated, distinct, windowed, or limitBy queries still emit A-KEY-FILTER.
  for (const [label, q] of [
    ["bare scan", big],
    ["limit > granule", big.limit(8193)],
    ["limit + offset > granule", big.limit(10, { offset: 8190 })],
    ["sortBy + limit", big.sortBy("px").limit(10)],
    ["non-key filter + limit", big.filter((r: Row) => r.px.gt(10)).limit(10)],
    ["aggregate + limit", big.groupBy("px").agg(() => ({ n: count() })).limit(10)],
    ["window + limit", big.assign((r: Row) => ({ s: r.px.sum().over() })).limit(10)],
    ["distinct + limit", big.distinct().limit(10)],
    ["limitBy", big.limitBy(10, { by: "px" })],
  ] as const) {
    assert.ok(
      codesOf(q as FrameLike).includes("A-KEY-FILTER"),
      `expected A-KEY-FILTER for ${label}, got ${JSON.stringify(codesOf(q as FrameLike))}`,
    );
  }

  // Live head(10) preview suppresses A-KEY-FILTER and A-WIDE-STRING in meta.advice without adding A-NONUNIQUE-ORDER,
  // while sortBy().head(10) still emits A-KEY-FILTER.
  const enc = new TextEncoder();
  const strBytes = (s: string): Uint8Array => {
    const b = enc.encode(s);
    const out = new Uint8Array(1 + b.length);
    out[0] = b.length;
    out.set(b, 1);
    return out;
  };
  const parts = [
    new Uint8Array([4]),
    ...["sym", "ts", "px", "note"].map(strBytes),
    ...["String", "DateTime('UTC')", "Float64", "String"].map(strBytes),
  ];
  const payload = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    payload.set(p, off);
    off += p.length;
  }
  const conn = await connect({
    url: "http://mock.invalid",
    snapshot: snap,
    transport: {
      kind: "mock",
      probe: async () => ({
        capabilities: defaultCapabilities({ codec: "row_binary" }),
        catalog: snap,
      }),
      execute: async () => ({
        codec: "row_binary",
        batches: (async function* () {
          yield payload;
        })(),
      }),
    } as never,
  });
  try {
    const liveBig = (conn.db as Record<string, Record<string, Row>>)["mkt"]!["keyed_cap_624"]!;
    const headTbl = await liveBig.head(10);
    assert.deepEqual(
      headTbl.meta.advice.map((a: { code: string }) => a.code).filter((c: string) => c === "A-KEY-FILTER" || c === "A-WIDE-STRING" || c === "A-NONUNIQUE-ORDER"),
      [],
    );
    const sortedHeadTbl = await liveBig.sortBy("px").head(10);
    assert.ok(sortedHeadTbl.meta.advice.some((a: { code: string }) => a.code === "A-KEY-FILTER"));
  } finally {
    await conn.disconnect();
  }
});

test("L15 [fixture]: isMonotonicKey() and prunesKey() recognize lossless widening casts, eqNullSafe, and isIn(frame) while flagging lossy/narrowing casts (#624)", () => {
  const mkKeyed = (name: string, keyType: string, extraCols: readonly (readonly [string, string])[] = []) => {
    const base = table("mkt", name, [["k", keyType], ["v", "Float64"], ["note", "String"], ...extraCols]);
    return {
      ...base,
      rows: "500000",
      sortingKey: ["k"],
      primaryKey: ["k"],
      columns: base.columns.map((c) => (c.name === "k" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
    };
  };
  const snap = snapshotOf([
    mkKeyed("k_i32", "Int32"),
    mkKeyed("k_u16", "UInt16"),
    mkKeyed("k_i64", "Int64"),
    mkKeyed("k_f32", "Float32"),
    mkKeyed("k_f64", "Float64"),
    mkKeyed("k_date", "Date"),
    mkKeyed("k_dt_utc", "DateTime('UTC')"),
    mkKeyed("k_dt_unz", "DateTime"),
    mkKeyed("k_ni32", "Nullable(Int32)"),
    mkKeyed("k_str", "String"),
    { ...table("mkt", "ref_ids", [["id32", "Int32"], ["id64", "Int64"], ["sym", "String"]]), rows: "50" },
    { ...table("mkt", "big_ref", [["sym", "String"], ["v", "Float64"]]), rows: "250000" },
  ]);
  const cat = catalog(snap) as unknown as { table(db: string, tbl: string): Row; frame(p: Plan): FrameLike };
  const refIds = cat.table("mkt", "ref_ids");
  const bigRef = cat.table("mkt", "big_ref");
  const keyCodes = (f: FrameLike) => codesOf(f).filter((c) => c === "A-KEY-FILTER" || c === "A-KEY-WRAPPED");

  const ki32 = cat.table("mkt", "k_i32");
  const ku16 = cat.table("mkt", "k_u16");
  const ki64 = cat.table("mkt", "k_i64");
  const kf32 = cat.table("mkt", "k_f32");
  const kf64 = cat.table("mkt", "k_f64");
  const kDate = cat.table("mkt", "k_date");
  const kDtUtc = cat.table("mkt", "k_dt_utc");
  const kDtUnz = cat.table("mkt", "k_dt_unz");
  const kNi32 = cat.table("mkt", "k_ni32");
  const kStr = cat.table("mkt", "k_str");

  // 1. Lossless widening casts prune without A-KEY-FILTER or A-KEY-WRAPPED (including through rename and chained casts).
  for (const [label, q] of [
    ["Int32 -> Int64", ki32.filter((r: Row) => r.k.cast(t.Int64).eq(42))],
    ["Int32 widen()", ki32.filter((r: Row) => r.k.widen().ge(42))],
    ["Int32 -> Int32 identity", ki32.filter((r: Row) => r.k.cast(t.Int32).eq(42))],
    ["Int32 -> Nullable(Int64)", ki32.filter((r: Row) => r.k.cast(t.Nullable(t.Int64)).eq(42))],
    ["Int32 -> Float64 (lossless)", ki32.filter((r: Row) => r.k.cast(t.Float64).ge(10))],
    ["UInt16 -> UInt64", ku16.filter((r: Row) => r.k.cast(t.UInt64).eq(42))],
    ["UInt16 -> Int32 -> Int64", ku16.filter((r: Row) => r.k.cast(t.Int32).cast(t.Int64).ge(10))],
    ["Float32 -> Float64", kf32.filter((r: Row) => r.k.cast(t.Float64).ge(1.5))],
    ["Date -> Date32", kDate.filter((r: Row) => r.k.cast(t.Date32).ge(lit("2026-01-01", t.Date32)))],
    ["DateTime('UTC') -> Date32", kDtUtc.filter((r: Row) => r.k.cast(t.Date32).ge(lit("2026-01-01", t.Date32)))],
    ["DateTime('UTC') -> DateTime('America/New_York')", kDtUtc.filter((r: Row) => r.k.cast(t.DateTime("America/New_York")).ge("2026-01-01T00:00:00Z"))],
    ["DateTime (zoneless) -> DateTime64(3)", kDtUnz.filter((r: Row) => r.k.cast(t.DateTime64(3)).ge("2026-01-01T00:00:00Z"))],
    ["dt.year() -> Int64", kDtUtc.filter((r: Row) => r.k.dt.year().cast(t.Int64).eq(2026))],
    ["rename then widening cast", ki32.rename({ k: "id" }).filter((r: Row) => r.id.cast(t.Int64).eq(42))],
    ["Nullable(Int32) single-step widen", kNi32.filter((r: Row) => r.k.cast(t.Int64).eq(42))],
  ] as const) {
    assert.deepEqual(keyCodes(q as FrameLike), [], label);
    const reloaded = cat.frame(loadPlan(canonicalize((q as FrameLike).toIR()), { mode: "safe" }));
    assert.deepEqual(keyCodes(reloaded), [], `${label} round-trip`);
  }

  // Non-monotonic, narrowing, signedness-flipping, lossy, or 3-arg DateTime64 casts STILL emit A-KEY-WRAPPED.
  for (const [label, q] of [
    ["Int64 -> Int32 (narrowing)", ki64.filter((r: Row) => r.k.cast(t.Int32).eq(42))],
    ["Int32 -> UInt64 (signed -> unsigned)", ki32.filter((r: Row) => r.k.cast(t.UInt64).eq(42))],
    ["Float64 -> Float32 (narrowing)", kf64.filter((r: Row) => r.k.cast(t.Float32).ge(1.5))],
    ["Int64 -> Float64 (lossy > 2^53)", ki64.filter((r: Row) => r.k.cast(t.Float64).ge(10))],
    ["Int32 -> String", ki32.filter((r: Row) => r.k.cast(t.String).eq("42"))],
    ["DateTime('UTC') -> DateTime64(3, 'UTC') (3-arg toDateTime64 does not prune in ClickHouse 26.11)", kDtUtc.filter((r: Row) => r.k.cast(t.DateTime64(3, "UTC")).ge("2026-01-01T00:00:00Z"))],
  ] as const) {
    assert.deepEqual(keyCodes(q as FrameLike), ["A-KEY-WRAPPED"], label);
  }

  // 2. eqNullSafe prunes keys on non-null literals/params/subqueries and IS_NULL, while flagging wrapped keys.
  assert.deepEqual(keyCodes(ki32.filter((r: Row) => r.k.eqNullSafe(42))), []);
  assert.deepEqual(keyCodes(ki32.filter((r: Row) => r.k.eqNullSafe(param("id")))), []);
  assert.deepEqual(keyCodes(ki32.filter((r: Row) => r.k.cast(t.Int64).eqNullSafe(42))), []);
  assert.deepEqual(keyCodes(kNi32.filter((r: Row) => r.k.eqNullSafe(42))), []);
  assert.deepEqual(keyCodes(kNi32.filter((r: Row) => r.k.eqNullSafe(null))), []);
  assert.deepEqual(keyCodes(ki32.filter((r: Row) => r.k.eqNullSafe(subquery(refIds.agg((x: Row) => ({ m: x.id32.max() })))))), []);
  // Optional param with eqNullSafe: unbound/omitted still emits A-KEY-FILTER; bound clears it.
  const optNs = ki32.filter((r: Row) => r.k.eqNullSafe(param.optional("id")));
  assert.deepEqual(keyCodes(optNs), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(optNs.bind({ id: undefined })), ["A-KEY-FILTER"]);
  assert.deepEqual(keyCodes(optNs.bind({ id: 42 })), []);
  // Wrapped key in eqNullSafe still emits A-KEY-WRAPPED.
  assert.deepEqual(keyCodes(kStr.filter((r: Row) => r.k.str.lower().eqNullSafe("aapl"))), ["A-KEY-WRAPPED"]);

  // 3. isIn(frame) (inSubquery) prunes keys (bare and widened), flags wrapped keys, and still checks inner subplan.
  assert.deepEqual(keyCodes(ki32.filter((r: Row) => r.k.isIn(refIds.select("id32")))), []);
  assert.deepEqual(keyCodes(ki32.filter((r: Row) => r.k.cast(t.Int64).isIn(refIds.select("id64")))), []);
  assert.deepEqual(keyCodes(kStr.filter((r: Row) => r.k.isIn(refIds.select("sym")))), []);
  assert.deepEqual(keyCodes(kStr.filter((r: Row) => r.k.str.lower().isIn(refIds.select("sym")))), ["A-KEY-WRAPPED"]);
  // Advisories inside the isIn(frame) subplan still surface.
  const subExact = bigRef.groupBy("sym").agg((r: Row) => ({ q: r.v.quantile(0.95) })).select("sym");
  const withSubIn = kStr.filter((r: Row) => r.k.isIn(subExact));
  assert.deepEqual(keyCodes(withSubIn), []);
  assert.ok(codesOf(withSubIn).includes("A-EXACT-LARGE"));
});

test("S1, L15 [fixture]: A-NONUNIQUE-ORDER messages and suggestions are tailored to unsorted vs sorted limit(), dedup(), and limitBy() (#623)", () => {
  const tbl = tableRef("m", "orders", {
    id: t.UInt64,
    ts: t.DateTime("UTC"),
    sym: t.String,
  });
  const nonUnique = (f: { advise(): Iterable<{ readonly code: string; readonly message: string; readonly suggestion?: string }> }) =>
    [...f.advise()].filter((a) => a.code === "A-NONUNIQUE-ORDER");

  // Unsorted limit(): mentions limit() and missing sortBy(), suggests .sortBy(...) / .topN(...) rather than tieBreakSeq.
  const limUnsorted = nonUnique(tbl.limit(5));
  assert.equal(limUnsorted.length, 1);
  assert.match(limUnsorted[0]!.message, /limit\(\) has no preceding sortBy\(\)/);
  assert.match(limUnsorted[0]!.suggestion ?? "", /\.sortBy\(/);
  assert.doesNotMatch(limUnsorted[0]!.suggestion ?? "", /tieBreakSeq/);

  // Unsorted dedup(): mentions dedup() and missing sortBy(), suggests .sortBy(...) or .latestBy({ key, orderBy }).
  const dedupUnsorted = nonUnique(tbl.dedup("id"));
  assert.equal(dedupUnsorted.length, 1);
  assert.match(dedupUnsorted[0]!.message, /dedup\(\).*has no preceding sortBy\(\)/);
  assert.match(dedupUnsorted[0]!.suggestion ?? "", /\.sortBy\(/);
  assert.match(dedupUnsorted[0]!.suggestion ?? "", /\.latestBy\(/);
  assert.doesNotMatch(dedupUnsorted[0]!.suggestion ?? "", /tieBreakSeq/);

  // Unsorted limitBy(2, { by }): mentions limitBy() and missing sortBy(), suggests .sortBy(...) / .topN(...).
  const lbUnsorted = nonUnique(tbl.limitBy(2, { by: "sym" }));
  assert.equal(lbUnsorted.length, 1);
  assert.match(lbUnsorted[0]!.message, /limitBy\(\) within sym has no preceding sortBy\(\)/);
  assert.match(lbUnsorted[0]!.suggestion ?? "", /\.sortBy\(/);
  assert.doesNotMatch(lbUnsorted[0]!.suggestion ?? "", /tieBreakSeq/);

  // Sorted but non-total limit(), dedup(), and limitBy() explain tied rows and suggest adding a unique tie-breaking key to .sortBy(...).
  const limSorted = nonUnique(tbl.sortBy("ts").limit(5));
  assert.equal(limSorted.length, 1);
  assert.match(limSorted[0]!.message, /Order before limit\(\) is not proved total/);
  assert.match(limSorted[0]!.suggestion ?? "", /tie-breaking key to \.sortBy\(/);

  const dedupSorted = nonUnique(tbl.sortBy("ts").dedup("sym"));
  assert.equal(dedupSorted.length, 1);
  assert.match(dedupSorted[0]!.message, /Order before dedup\(\).*is not proved total within sym/);
  assert.match(dedupSorted[0]!.suggestion ?? "", /tie-breaking key to \.sortBy\(/);

  const lbSorted = nonUnique(tbl.sortBy("ts").limitBy(2, { by: "sym" }));
  assert.equal(lbSorted.length, 1);
  assert.match(lbSorted[0]!.message, /Order before limitBy\(\) is not proved total within sym/);
  assert.match(lbSorted[0]!.suggestion ?? "", /tie-breaking key to \.sortBy\(/);
});

test("S1, S20, L12 [fixture]: asofJoin recordedAt cutoff clears A-RIGHT-UNFILTERED/A-KEY-FILTER and static advisor fixes M-20 (#663, M-18, M-20)", () => {
  // 1. M-18: asofJoin({ recordedAt: { right, cutoff } }) synthesizes a right-side WHERE filter.
  const mkKeyed = (name: string, sortingKey: readonly string[], rows = "250000") => {
    const raw = table("mkt", name, [
      ["sym", "LowCardinality(String)"],
      ["ts", "DateTime('UTC')"],
      ["rec_at", "DateTime('UTC')"],
      ["px", "Float64"],
    ]);
    return {
      ...raw,
      rows,
      sortingKey: [...sortingKey],
      primaryKey: [...sortingKey],
      columns: raw.columns.map((c) => (sortingKey.includes(c.name) ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
    };
  };
  const snap = snapshotOf([
    mkKeyed("l_trades", ["sym", "ts"], "5000"),
    mkKeyed("r_by_rec", ["rec_at", "sym"]),
    mkKeyed("r_by_sym", ["sym", "rec_at"]),
    mkKeyed("b_mid", ["sym", "ts"], "5000"),
    mkKeyed("key_str", ["sym", "ts"]),
    mkKeyed("key_ts_sym", ["ts", "sym"]),
  ]);
  const cat = catalog(snap) as unknown as { table(db: string, tbl: string): Row };
  const lTrades = cat.table("mkt", "l_trades");
  const rByRec = cat.table("mkt", "r_by_rec");
  const rBySym = cat.table("mkt", "r_by_sym");
  const bMid = cat.table("mkt", "b_mid");

  // Cutoff on leading sorting key `rec_at` clears BOTH A-RIGHT-UNFILTERED and A-KEY-FILTER (both allowExact true/false and through rename).
  for (const [label, q] of [
    ["cutoff allowExact=true", lTrades.asofJoin(rByRec, { on: "sym", time: "ts", tieBreak: "unique", recordedAt: { right: "rec_at", cutoff: "2026-01-15T00:00:00Z" } })],
    ["cutoff allowExact=false", lTrades.asofJoin(rByRec, { on: "sym", time: "ts", tieBreak: "unique", recordedAt: { right: "rec_at", cutoff: "2026-01-15T00:00:00Z", allowExact: false } })],
    ["cutoff through rename", lTrades.asofJoin(rByRec.rename({ rec_at: "r_rec" }), { on: "sym", time: "ts", tieBreak: "unique", recordedAt: { right: "r_rec", cutoff: "2026-01-15T00:00:00Z" } })],
  ] as const) {
    const codes = codesOf(q as FrameLike);
    assert.equal(codes.includes("A-RIGHT-UNFILTERED"), false, `${label}: must not emit A-RIGHT-UNFILTERED`);
    assert.equal(codes.includes("A-KEY-FILTER"), false, `${label}: must not emit A-KEY-FILTER`);
  }

  // Cutoff on non-leading key `rec_at` (ORDER BY sym, rec_at): clears A-RIGHT-UNFILTERED, still flags A-KEY-FILTER on `sym`.
  const nonLeadCodes = codesOf(
    lTrades.asofJoin(rBySym, { on: "sym", time: "ts", tieBreak: "unique", recordedAt: { right: "rec_at", cutoff: "2026-01-15T00:00:00Z" } }) as FrameLike,
  );
  assert.equal(nonLeadCodes.includes("A-RIGHT-UNFILTERED"), false);
  assert.equal(nonLeadCodes.includes("A-KEY-FILTER"), true);

  // Column-to-column bitemporal recordedAt (no constant cutoff) still flags A-RIGHT-UNFILTERED and A-KEY-FILTER.
  const bitempCodes = codesOf(
    lTrades.asofJoin(rByRec, { on: "sym", time: "ts", tieBreak: "unique", recordedAt: { left: "rec_at", right: "rec_at" } }) as FrameLike,
  );
  assert.equal(bitempCodes.includes("A-RIGHT-UNFILTERED"), true);
  assert.equal(bitempCodes.includes("A-KEY-FILTER"), true);

  // Nested join whose right branch is an asofJoin with recordedAt cutoff does not falsely flag r_by_rec as unfiltered.
  const nestedCodes = codesOf(
    lTrades.join(
      bMid.asofJoin(rByRec, { on: "sym", time: "ts", tieBreak: "unique", recordedAt: { right: "rec_at", cutoff: "2026-01-15T00:00:00Z" } }),
      { on: "sym", suffix: "_m" },
    ) as FrameLike,
  );
  assert.equal(nestedCodes.includes("A-RIGHT-UNFILTERED"), false);

  // 2. M-20 (#3): A-SCHEME-MISMATCH must not fire on a column missing from another unionByName branch.
  const uA = tableRef("m", "ua", { id: t.Int32, cusip: t.String }).withRoles({ identifiers: [["cusip", { scheme: "CUSIP" }]] });
  const uB = tableRef("m", "ub", { id: t.Int32 });
  const uC = tableRef("m", "uc", { id: t.Int32, cusip: t.String });
  const uD = tableRef("m", "ud", { id: t.Int32, cusip: t.String }).withRoles({ identifiers: [["cusip", { scheme: "ISIN" }]] });
  assert.deepEqual(codesOf(uA.unionByName(uB) as unknown as FrameLike).filter((c) => c === "A-SCHEME-MISMATCH"), []);
  assert.deepEqual(codesOf(uA.unionByName(uC) as unknown as FrameLike).filter((c) => c === "A-SCHEME-MISMATCH"), ["A-SCHEME-MISMATCH"]);
  assert.deepEqual(codesOf(uA.unionByName(uB, uD) as unknown as FrameLike).filter((c) => c === "A-SCHEME-MISMATCH"), ["A-SCHEME-MISMATCH"]);
  // LocalFrame parity for M-20 (#3).
  const luA = toLocal(fromRows([{ id: 1, cusip: "037833100" }], { columns: { id: t.Int32, cusip: t.String } })).withRoles({ identifiers: [["cusip", { scheme: "CUSIP" }]] });
  const luB = toLocal(fromRows([{ id: 2 }], { columns: { id: t.Int32 } }));
  const luC = toLocal(fromRows([{ id: 3, cusip: "raw" }], { columns: { id: t.Int32, cusip: t.String } }));
  assert.deepEqual(luA.unionByName(luB).advise().filter((a) => a.code === "A-SCHEME-MISMATCH"), []);
  assert.deepEqual(luA.unionByName(luC).advise().map((a) => a.code).filter((c) => c === "A-SCHEME-MISMATCH"), ["A-SCHEME-MISMATCH"]);

  // 3. M-20 (#4): A-KEY-WRAPPED detects wrapped keys inside prefix builtins like str.lower().str.startsWith(...).
  const keyStr = cat.table("mkt", "key_str");
  const keyTsSym = cat.table("mkt", "key_ts_sym");
  assert.deepEqual(codesOf(keyStr.filter((r: Row) => r.sym.str.lower().str.startsWith("aa")) as FrameLike).filter((c) => c === "A-KEY-WRAPPED"), ["A-KEY-WRAPPED"]);
  assert.deepEqual(codesOf(keyStr.filter((r: Row) => r.sym.str.trim().str.startsWith("AA")) as FrameLike).filter((c) => c === "A-KEY-WRAPPED"), ["A-KEY-WRAPPED"]);
  assert.deepEqual(
    codesOf(keyTsSym.filter((r: Row) => [r.ts.ge("2026-01-01T00:00:00Z"), r.sym.str.lower().str.startsWith("aa")]) as FrameLike).filter((c) => c === "A-KEY-WRAPPED"),
    ["A-KEY-WRAPPED"],
  );
  // Positive control: bare startsWith still prunes cleanly with no A-KEY-WRAPPED and no A-KEY-FILTER.
  assert.deepEqual(
    codesOf(keyStr.filter((r: Row) => r.sym.str.startsWith("AA")) as FrameLike).filter((c) => c === "A-KEY-WRAPPED" || c === "A-KEY-FILTER"),
    [],
  );

  // 4. M-20 (#5): keyless agg() produces 1 row, so downstream exact nunique()/quantile() must not fire A-EXACT-LARGE.
  const afterKeyless = rByRec.agg((r: Row) => ({ total: r.px.sum() })).agg((r: Row) => ({ u: r.total.nunique(), q: r.total.quantile(0.5) }));
  assert.deepEqual(codesOf(afterKeyless as FrameLike).filter((c) => c === "A-EXACT-LARGE"), []);
  const afterKeylessWin = rByRec.agg((r: Row) => ({ total: r.px.sum() })).select((r: Row) => ({ q: r.total.quantile(0.5).over() }));
  assert.deepEqual(codesOf(afterKeylessWin as FrameLike).filter((c) => c === "A-EXACT-LARGE"), []);
  // Negative control: direct exact agg or grouped agg followed by exact agg on >100k table still fires A-EXACT-LARGE.
  assert.deepEqual(codesOf(rByRec.agg((r: Row) => ({ u: r.sym.nunique() })) as FrameLike).filter((c) => c === "A-EXACT-LARGE"), ["A-EXACT-LARGE"]);
  assert.deepEqual(
    codesOf(rByRec.groupBy("sym").agg((r: Row) => ({ s: r.px.sum() })).agg((r: Row) => ({ u: r.s.nunique() })) as FrameLike).filter((c) => c === "A-EXACT-LARGE"),
    ["A-EXACT-LARGE"],
  );

  // 5. M-20 (#6): dedup() over an already-unique frame must not emit A-NONUNIQUE-ORDER.
  const base = tableRef("m", "dedup_u", { id: t.UInt64, sym: t.String, ts: t.DateTime("UTC"), px: t.Float64 });
  const nonUnique = (f: { advise(): readonly { readonly code: string }[] }) => f.advise().filter((a) => a.code === "A-NONUNIQUE-ORDER");
  assert.deepEqual(nonUnique(base.groupBy("sym").agg((r) => ({ px: r.px.max() })).dedup("sym")), []);
  assert.deepEqual(nonUnique(base.groupBy("sym").agg((r) => ({ px: r.px.max() })).dedup("sym", "px")), []);
  assert.deepEqual(nonUnique(base.agg((r) => ({ px: r.px.max() })).dedup("px")), []);
  assert.deepEqual(nonUnique(base.withRoles({ entityKeys: ["sym"], uniqueKeys: true }).dedup("sym")), []);
  // Negative controls: non-unique dedup keys still advise A-NONUNIQUE-ORDER.
  assert.equal(nonUnique(base.dedup("sym")).length, 1);
  assert.equal(nonUnique(base.groupBy("sym", "ts").agg((r) => ({ px: r.px.max() })).dedup("sym")).length, 1);
  // LocalFrame parity for M-20 (#6).
  const localBase = toLocal(fromRows([{ sym: "AAPL", px: 10 }, { sym: "MSFT", px: 20 }], { columns: { sym: t.String, px: t.Float64 } }));
  assert.deepEqual(nonUnique(localBase.groupBy("sym").agg((r) => ({ px: r.px.max() })).dedup("sym")), []);
  assert.equal(nonUnique(localBase.dedup("sym")).length, 1);
});

test("L11, L12, L13 [fixture]: advise() attributes branch paths and deduplicates across join, asofJoin, union, semiJoin, antiJoin, crossJoin, withTotals, subqueries, loadPlan, and LocalFrame (#674, decision 0226)", () => {
  const mkLarge = (name: string) => {
    const raw = table("m674", name, [
      ["sym", "LowCardinality(String)"],
      ["ts", "DateTime('UTC')"],
      ["big", "Int64"],
      ["px", "Float64"],
    ]);
    return {
      ...raw,
      rows: "250000",
      sortingKey: ["sym", "ts"],
      primaryKey: ["sym", "ts"],
      columns: raw.columns.map((c) => (c.name === "sym" || c.name === "ts" ? { ...c, keys: { ...c.keys, sorting: true, primary: true } } : c)),
    };
  };
  const snap = snapshotOf([mkLarge("left_t"), mkLarge("right_t"), mkLarge("third_t")]);
  const cat = catalog(snap) as any;
  const L = cat.table("m674", "left_t");
  const R = cat.table("m674", "right_t");
  const T = cat.table("m674", "third_t");

  // 1. Single-branch linear plan omits `path` and keeps `.text` clean without branch parenthetical.
  const linearAdv = L.select("sym", "px").advise();
  const linearKf = linearAdv.find((a: any) => a.code === "A-KEY-FILTER");
  assert.ok(linearKf);
  assert.equal(linearKf.path, undefined);
  assert.doesNotMatch(linearAdv.text, /\[A-KEY-FILTER\] \(/);

  // 2. join() attributes left/right branch paths and formats them in `.text`.
  const joined = L.join(R, { on: "sym", suffix: "_r" });
  const jAdv = joined.advise();
  const jKf = jAdv.filter((a: any) => a.code === "A-KEY-FILTER");
  assert.equal(jKf.length, 2, `expected 2 attributed A-KEY-FILTER advisories, got ${JSON.stringify(jKf)}`);
  assert.deepEqual(jKf.map((a: any) => a.path?.[0]).sort(), ["left", "right"]);
  const jRightUnf = jAdv.find((a: any) => a.code === "A-RIGHT-UNFILTERED");
  assert.ok(jRightUnf);
  assert.deepEqual(jRightUnf.path, ["right"]);
  assert.match(jAdv.text, /\[A-KEY-FILTER\] \(left\)/);
  assert.match(jAdv.text, /\[A-KEY-FILTER\] \(right\)/);
  assert.match(jAdv.text, /\[A-RIGHT-UNFILTERED\] \(right\)/);

  // 3. Nested joins attribute deeper branch paths (`right.right`, etc.).
  const nestedJoin = L.filter((r: any) => r.sym.eq("AAPL")).join(
    R.filter((r: any) => r.sym.eq("AAPL")).join(T, { on: "sym", suffix: "_t" }),
    { on: "sym", suffix: "_r" },
  );
  const njAdv = nestedJoin.advise();
  const njKf = njAdv.find((a: any) => a.code === "A-KEY-FILTER");
  assert.ok(njKf);
  assert.equal(njKf.path?.[0], "right");
  assert.equal(njKf.path?.[1], "right");
  assert.match(njAdv.text, /\[A-KEY-FILTER\] \(right\.right\)/);

  // 4. asofJoin, semiJoin, antiJoin, crossJoin attribute branch paths cleanly.
  for (const [label, q] of [
    ["asofJoin", L.asofJoin(R, { on: "sym", time: "ts", tieBreak: "unique", suffix: "_r" })],
    ["semiJoin", L.semiJoin(R, { on: "sym" })],
    ["antiJoin", L.antiJoin(R, { on: "sym" })],
    ["crossJoin", L.select("sym").crossJoin(R.select("px"))],
  ] as const) {
    const adv = q.advise();
    const kfs = adv.filter((a: any) => a.code === "A-KEY-FILTER");
    assert.equal(kfs.length, 2, `${label}: expected both left & right A-KEY-FILTER`);
    assert.deepEqual(kfs.map((a: any) => a.path?.[0]).sort(), ["left", "right"], `${label}: branch attribution`);
  }

  // 5. union() attributes `inputs[0]` / `inputs[1]` and keeps distinct branch advisories while deduplicating identical ones.
  const unioned = L.select("sym", "px").union(R.select("sym", "px"));
  const uAdv = unioned.advise();
  const uKf = uAdv.filter((a: any) => a.code === "A-KEY-FILTER");
  assert.equal(uKf.length, 2);
  assert.deepEqual(uKf.map((a: any) => a.path?.slice(0, 2)), [["inputs", 0], ["inputs", 1]]);
  assert.match(uAdv.text, /\[A-KEY-FILTER\] \(inputs\[0\]\.source\)/);
  assert.match(uAdv.text, /\[A-KEY-FILTER\] \(inputs\[1\]\.source\)/);

  // 6. Synthetic withTotals() union is transparent: single-table withTotals() emits no fake `inputs[0]` path and deduplicates!
  const withTot = L.groupBy("sym").withTotals().agg((r: any) => ({ total_big: r.big.sum() }));
  const wtAdv = withTot.advise();
  const wtKf = wtAdv.filter((a: any) => a.code === "A-KEY-FILTER");
  assert.equal(wtKf.length, 1, `withTotals() should deduplicate A-KEY-FILTER across detail/total branches: ${JSON.stringify(wtKf)}`);
  assert.equal(wtKf[0]!.path, undefined, "single-table withTotals() must omit synthetic inputs[0] path");
  const wtWrap = wtAdv.filter((a: any) => a.code === "A-INT-WRAP");
  assert.equal(wtWrap.length, 1, `withTotals() should deduplicate A-INT-WRAP across detail/total branches: ${JSON.stringify(wtWrap)}`);

  // 7. Subquery (`isIn` / `subquery`) attributes subquery branch path cleanly.
  const withSub = L.filter((r: any) => [r.sym.eq("AAPL"), r.sym.isIn(R.select("sym"))]);
  const subAdv = withSub.advise();
  const subKf = subAdv.find((a: any) => a.code === "A-KEY-FILTER");
  assert.ok(subKf, "expected A-KEY-FILTER from unfiltered isIn subquery");
  assert.ok(subKf.path && subKf.path.includes("plan"), `expected 'plan' step in subquery path, got ${JSON.stringify(subKf.path)}`);

  // 8. Self-join with shared subplan emits A-CTE-RESCAN and deduplicates identical shared-origin A-INT-WRAP across branches,
  // while distinct branches with identical A-INT-WRAP warnings stay separately attributed to left & right.
  const shared = L.select((r: any) => ({ sym: r.sym, doubled: r.big.add(r.big) }));
  const selfJoined = shared.join(shared, { on: "sym", suffix: "_2" });
  const sjAdv = selfJoined.advise();
  assert.ok(sjAdv.some((a: any) => a.code === "A-CTE-RESCAN"));
  assert.equal(sjAdv.filter((a: any) => a.code === "A-INT-WRAP").length, 1, "shared subplan A-INT-WRAP deduplicates across branches");

  const distinctWraps = L.select((r: any) => ({ sym: r.sym, d: r.big.add(r.big) })).join(
    R.select((r: any) => ({ sym: r.sym, d: r.big.add(r.big) })),
    { on: "sym", suffix: "_r" },
  );
  const dwWraps = distinctWraps.advise().filter((a: any) => a.code === "A-INT-WRAP");
  assert.equal(dwWraps.length, 2, "distinct left & right branches keep separate attributed A-INT-WRAP advisories");
  assert.deepEqual(dwWraps.map((a: any) => a.path?.[0]).sort(), ["left", "right"]);

  // 9. L12 parity: loadPlan(canonicalize(q.toIR())) produces identical advisories (including paths and `.text`)!
  for (const [label, q] of [
    ["join", joined],
    ["nestedJoin", nestedJoin],
    ["union", unioned],
    ["withTotals", withTot],
    ["subquery", withSub],
    ["selfJoin", selfJoined],
    ["distinctWraps", distinctWraps],
  ] as const) {
    const reloaded = cat.frame(loadPlan(canonicalize(q.toIR()), { mode: "safe" }));
    assert.deepEqual(reloaded.advise(), q.advise(), `${label}: loadPlan advise() parity`);
    assert.equal(reloaded.advise().text, q.advise().text, `${label}: loadPlan advise().text parity`);
  }

  // 10. LocalFrame parity: branch attribution & dedup across join, union, and withTotals.
  const localL = toLocal(
    fromRows([{ sym: "AAPL", big: 10n, id_code: "A" }], { columns: { sym: t.String, big: t.Int64, id_code: t.String } }),
  ).withRoles({ identifiers: [["id_code", { scheme: "CUSIP" }]] });
  const localR = toLocal(
    fromRows([{ sym: "AAPL", big: 20n, id_code: "B" }], { columns: { sym: t.String, big: t.Int64, id_code: t.String } }),
  );
  const localJoin = localL.assign((r) => ({ d: r.big.add(1n) })).join(localR.assign((r) => ({ d2: r.big.add(2n) })), { on: "sym", suffix: "_r" });
  const ljWraps = localJoin.advise().filter((a) => a.code === "A-INT-WRAP");
  assert.equal(ljWraps.length, 2);
  assert.deepEqual(ljWraps.map((a) => a.path?.[0]).sort(), ["left", "right"]);
  assert.match(localJoin.advise().text, /\[A-INT-WRAP\] \(left(?:\.|\))/);
  assert.match(localJoin.advise().text, /\[A-INT-WRAP\] \(right(?:\.|\))/);

  const localUnion = localL.select((r) => ({ s: r.big.add(1n) })).union(localR.select((r) => ({ s: r.big.add(2n) })));
  const luWraps = localUnion.advise().filter((a) => a.code === "A-INT-WRAP");
  assert.equal(luWraps.length, 2);
  assert.deepEqual(luWraps.map((a) => a.path?.slice(0, 2)), [["inputs", 0], ["inputs", 1]]);

  const localWt = localL.groupBy("sym").withTotals().agg((r) => ({ s: r.big.sum() }));
  const lwtWraps = localWt.advise().filter((a) => a.code === "A-INT-WRAP");
  assert.equal(lwtWraps.length, 1);
  assert.equal(lwtWraps[0]!.path, undefined);
});

test("§4.5, §13 [fixture]: (decision 0225, #673) internal discovery bound-limit suppresses A-NONUNIQUE-ORDER while user .limit() preserves it", async () => {
  const { boundLimitFrame } = await import("../src/frame.ts");
  const ev = tableRef("m", "events", { sym: t.String, px: t.Float64 });

  // Internal bound-limit used by values() / describe() emits zero A-NONUNIQUE-ORDER.
  const bounded = boundLimitFrame(ev as never, 100_000) as unknown as FrameLike;
  assert.equal(codesOf(bounded).includes("A-NONUNIQUE-ORDER"), false);
  // Downstream aggregation over the internal bound-limit (matching values() shape) also emits zero A-NONUNIQUE-ORDER.
  const valuesShape = (bounded as any).groupBy("sym").agg((r: any) => ({ n: count(), p: r.px.max() })) as FrameLike;
  assert.equal(codesOf(valuesShape).includes("A-NONUNIQUE-ORDER"), false);

  // Explicit user .limit() without unique sortBy STILL emits A-NONUNIQUE-ORDER (both directly and under an internal bound-limit).
  const userLimited = ev.limit(10);
  assert.equal(codesOf(userLimited as unknown as FrameLike).includes("A-NONUNIQUE-ORDER"), true);
  const userThenBounded = boundLimitFrame(userLimited as never, 100_000) as unknown as FrameLike;
  assert.equal(codesOf(userThenBounded).includes("A-NONUNIQUE-ORDER"), true);
});

test("L12, §8.1 [fixture]: (decision 0230, #704) withTotals() suppresses spurious A-SCHEME-MISMATCH and synthetic inputs paths, and qf.realizedVol aggregates with max()", async () => {
  const qf = await import("../src/packs/qf.ts");

  // 1. Branded identifier group key: withTotals() emits zero bogus A-SCHEME-MISMATCH on Frame and LocalFrame.
  const branded = tableRef("m704", "orders", {
    cust_id: t.String,
    amount: t.Float64,
  }).withRoles({
    identifiers: [["cust_id", { scheme: "crm" }]],
  });
  const brandedWt = branded.groupBy("cust_id").withTotals().agg((r) => ({ total: r.amount.sum(), n: count() }));
  assert.deepEqual(
    brandedWt.advise().filter((a) => a.code === "A-SCHEME-MISMATCH"),
    [],
    "Frame withTotals() must not warn A-SCHEME-MISMATCH against its own NULL grand-total branch",
  );
  const brandedWtAfter = branded.groupBy("cust_id").agg((r) => ({ total: r.amount.sum(), n: count() })).withTotals();
  assert.deepEqual(
    brandedWtAfter.advise().filter((a) => a.code === "A-SCHEME-MISMATCH"),
    [],
    "GroupedFrame.withTotals() must not warn A-SCHEME-MISMATCH against its own NULL grand-total branch",
  );

  const localBranded = toLocal(
    fromRows(
      [{ cust_id: "c1", amount: 10 }, { cust_id: "c2", amount: 20 }],
      { columns: { cust_id: t.String, amount: t.Float64 } },
    ),
  ).withRoles({ identifiers: [["cust_id", { scheme: "crm" }]] });
  const localWt = localBranded.groupBy("cust_id").withTotals().agg((r) => ({ total: r.amount.sum(), n: count() }));
  assert.deepEqual(
    localWt.advise().filter((a) => a.code === "A-SCHEME-MISMATCH"),
    [],
    "LocalFrame withTotals() must not warn A-SCHEME-MISMATCH against its own NULL grand-total branch",
  );

  // Real user union combining branded and unbranded columns STILL emits A-SCHEME-MISMATCH.
  const unbranded = tableRef("m704", "other_orders", { cust_id: t.String, amount: t.Float64 });
  assert.ok(
    branded.union(unbranded).advise().some((a) => a.code === "A-SCHEME-MISMATCH"),
    "user union() with branded vs unbranded identifier must still emit A-SCHEME-MISMATCH",
  );

  // 2. Schemaless withTotals() (byName: true) does not leak synthetic ["inputs", ...] path segments in advise().
  const raw = tableRef("m704", "raw_events", {
    roles: { identifiers: [["cust_id", { scheme: "crm" }]] },
  });
  const rawWt = raw
    .filter(() => raw.col("cust_id").eq(raw.col("other_id")))
    .groupBy("cust_id")
    .agg(() => ({ total: raw.col("v").sum(), n: count() }))
    .withTotals();
  const rawAdv = rawWt.advise();
  assert.equal(rawAdv.some((a) => a.code === "A-SCHEME-MISMATCH" && a.message.includes("Union column")), false);
  for (const adv of rawAdv) {
    assert.equal(adv.path?.includes("inputs") ?? false, false, `schemaless withTotals() leaked synthetic union path: ${JSON.stringify(adv)}`);
  }

  // 3. Local schemaless/dynamic-like parity: LocalFrame withTotals() over Int64 sum emits no synthetic "inputs" path.
  const rawLocal = toLocal(
    fromRows(
      [{ cust_id: "c1", other_id: "c2", v: 1n }],
      { columns: { cust_id: t.String, other_id: t.String, v: t.Int64 } },
    ),
  ).withRoles({ identifiers: [["cust_id", { scheme: "crm" }]] });
  const rawLocalWt = rawLocal
    .filter((r) => r.cust_id.eq(r.other_id))
    .groupBy("cust_id")
    .agg((r) => ({ total: r.v.sum(), n: count() }))
    .withTotals();
  for (const adv of rawLocalWt.advise()) {
    assert.equal(adv.path?.includes("inputs") ?? false, false, `LocalFrame withTotals() leaked synthetic union path: ${JSON.stringify(adv)}`);
  }

  // 4. Smoke check for tools/bench.ts makeQfFrame() fix: qf.realizedVol aggregates cleanly with max().
  const bars = tableRef("mkt", "bars", {
    symbol: t.LowCardinality(t.String),
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    ret: t.Float64,
  });
  const qfFrame = bars
    .expect(law.unique("symbol", "ts"), { assume: true })
    .pipe(qf.realizedVol({ price: "px", by: ["symbol"], orderBy: "ts", rows: 20 }))
    .groupBy("symbol")
    .agg((r) => ({
      sharpe: qf.sharpe({ returns: r.ret }),
      max_vol: r.realized_vol.max(),
      n: count(),
    }));
  assert.doesNotThrow(() => qfFrame.sql());
});
