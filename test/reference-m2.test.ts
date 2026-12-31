// M2 differential suites against the reference interpreter (spec §14, "Property-based"),
// split into their own database-isolated file (`ref_m2`) so they run concurrently with
// `test/reference.test.ts` and `test/reference-mutants.test.ts` on both embedded chdb and
// live ClickHouse HTTP servers.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { ChdfError, desc, law, rowNumber, t, tableRef } from "../src/index.ts";
import { Lab, asofSample, exprSample, limitBySample, orderedRowSample, resampleSample, rollTimeSample, temporalSample, unionSample, type Verdict } from "./differential.ts";
import { frameOf, show, shrink, sizeOf, type Case } from "./generate.ts";
import { interpret, type Table as RefTable } from "./reference.ts";
import { mapFaults } from "./sourcemap.ts";

const CASES = Number(process.env["CHDF_REFERENCE_CASES"] ?? 250);
const DB = "ref_m2";
const lab = new Lab(new Engine(), { database: DB });

/** Whether a case fails, for the shrinker: a candidate that is no longer a plan does not. */
const fails = (verdict: (c: Case) => Verdict) => (c: Case): boolean => {
  try {
    // A required parameter left without its bind is not a plan to run either.
    if (frameOf(c, DB).sql().unbound.some((p) => p.required)) return false;
  } catch (error) {
    if (error instanceof ChdfError || error instanceof TypeError) return false;
    throw error;
  }
  return verdict(c).kind === "disagree";
};

/** A failing case as a report: shrunk, with what differs and the SQL that was sent. */
function report(seed: number | string, c: Case, verdict: (c: Case) => Verdict): string {
  const least = shrink(c, fails(verdict));
  const said = verdict(least);
  const { verbs, rows, columns } = sizeOf(least);
  return `seed ${seed}, shrunk to ${verbs} verbs over ${rows} rows of ${columns} columns:\n${show(least)}\n${said.kind === "disagree" ? `${said.what}\n${said.sql}` : said.kind}`;
}

const sampleOf = (fn: (seed: number) => Case | undefined): readonly (readonly [number, Case])[] =>
  Array.from({ length: CASES }, (_, i) => [i + 1, fn(i + 1)] as const).filter((pair): pair is readonly [number, Case] => pair[1] !== undefined);

test("S11, S19, S27 [property]: on generated tables with strings, floats, arrays, maps and casts, every A18 expression lowering and approximate reduction agrees with the reference interpreter (#240)", () => {
  const exprs = sampleOf(exprSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "str.len": /lengthUTF8\(/,
    "str.upper": /upperUTF8\(/,
    "str.slice": /substringUTF8\(/,
    "str.endsWith": /endsWith\(/,
    "str.like": /like\(/,
    "str.concat": /\bconcat\(/,
    "round": /\broundBankers\(/,
    "bytes.len or arr.len": /length\(/,
    "bytes.slice": /substring\(/,
    "arr.at": /arrayElementOrNull\(/,
    "arr.contains": /has\(/,
    "arr.map": /arrayMap\(/,
    "arr.filter": /arrayFilter\(/,
    "map.at": /mapContains\(/,
    "map.keys": /mapKeys\(/,
    "when": /multiIf\(/,
    "fillNull": /ifNull\(/,
    "isNaN": /isNaN\(/,
    "cast": /(accurateCast|toFloat32|toString)\(/,
    "approx nunique": /\buniq(If)?\(/,
    "approx quantile": /\bquantileOrNull\(/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of exprs) {
    const sql = lab.compile(c).compiled.sql;
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the A18 exprs`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: exprs.length, open: 0, disagree: 0 });
  assert.ok(exprs.length * 2 >= CASES, `${exprs.length} of ${CASES} A18 expression cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no A18 expression case held ${what}: ${JSON.stringify(held)}`);
  console.log(`A18 expressions compared: ${exprs.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S15 [property]: on generated tables of dates and zoned times, dt.year..second, dt.floor, dt.diff, now(), plus and minus agree with the reference interpreter (#239)", () => {
  const temporals = sampleOf(temporalSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "toYear": /\btoYear\(/,
    "toMonth": /\btoMonth\(/,
    "toDayOfMonth": /\btoDayOfMonth\(/,
    "toHour": /\btoHour\(/,
    "toMinute": /\btoMinute\(/,
    "toSecond": /\btoSecond\(/,
    "floor sub-day": /\bpositiveModulo\(/,
    "floor day/cal": /\btoDate32\(/,
    "dt.diff": /\btoFloat64\(/,
    "now": /_chdf_now:/,
    "add/sub days": /\b(plus|minus)\([^;\n]*?\btoIntervalDay\(/,
    "add/sub months": /\b(addMonths|subtractMonths|toIntervalMonth)\(/,
    "add/sub seconds": /\b(plus|minus)\([^;\n]*?\btoIntervalSecond\(/,
    "add/sub sub-second": /\b(plus|minus)\([^;\n]*?\btoInterval(Millisecond|Microsecond|Nanosecond)\(/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of temporals) {
    const sql = lab.compile(c).compiled.sql;
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the T5 temporals`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: temporals.length, open: 0, disagree: 0 });
  assert.ok(temporals.length * 2 >= CASES, `${temporals.length} of ${CASES} T5 temporal cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T5 temporal case held ${what}: ${JSON.stringify(held)}`);
  console.log(`T5 temporals compared: ${temporals.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S15/buckets, S16 [property]: on generated tables of dates and times, resample() with left/right labels, zero/locf/linear fills, stalenessCap, and by keys agrees with the reference interpreter (#230)", () => {
  const resamples = sampleOf(resampleSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "direct group (fill none)": /^(?!.*WITH FILL).* GROUP BY /s,
    "single-scan WITH FILL (filled)": /\bWITH FILL STEP 1\b/,
    "monotonic toStartOfInterval": /\btoStartOfInterval\(/,
    "INTERPOLATE presence flag": /\bINTERPOLATE \(_chdf_[ab]\d+ AS toUInt8\(0\)\)/,
    "locf/linear argMaxIf": /\bargMaxIf\(tuple\(/,
    "linear argMinIf": /\bargMinIf\(tuple\(/,
    "stalenessCap guard": /\bmaxIf\(/,
    "date bucket cast": /\btoDateTime64\(toDate32\(/,
    "calendar step": /\baddMonths\(/,
    "by-partitioned WITH FILL": /\bORDER BY _chdf_[ab]\d+ ASC NULLS LAST, (?:_chdf_k|_chdf_[ab]\d+) ASC WITH FILL STEP 1\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of resamples) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} resample source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the resamples`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: resamples.length, open: 0, disagree: 0 });
  assert.ok(resamples.length * 2 >= CASES, `${resamples.length} of ${CASES} T2 resample cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T2 resample case held ${what}: ${JSON.stringify(held)}`);
  console.log(`T2 resamples compared: ${resamples.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S1, S10 [property]: on generated tables, shift(), diff(), pctChange(), and latestBy() agree with the reference interpreter (#232)", () => {
  const orderedRows = sampleOf(orderedRowSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "lagInFrame": /\blagInFrame\(/,
    "leadInFrame": /\bleadInFrame\(/,
    "shift PARTITION BY": /\bOVER \(PARTITION BY /,
    "shift unpartitioned": /\bOVER \(ORDER BY /,
    "pctChange div": / \/ toFloat64\(/,
    "latestBy argMax": /\bargMax\(tuple\(/,
    "latestBy argMin": /\bargMin\(tuple\(/,
    "latestBy tupleElement": /\btupleElement\(/,
    "argMaxOrNull": /\bargMaxOrNull\(/,
    "argMinOrNull": /\bargMinOrNull\(/,
    "argMaxOrNullIf": /\bargMaxOrNullIf\(/,
    "argMinOrNullIf": /\bargMinOrNullIf\(/,
    "argMax tuple": /\bargMaxOrNull(?:If)?\([^,]+, tuple\(/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  let advised = 0;
  let uniquePick = 0;
  for (const [seed, c] of orderedRows) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} ordered-row source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    if (c.steps.some((s) => s.verb === "latestBy")) {
      if (frame.advise().some((a) => a.code === "A-NONUNIQUE-ORDER")) advised++;
      else uniquePick++;
    }
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the ordered-rows`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: orderedRows.length, open: 0, disagree: 0 });
  assert.ok(orderedRows.length * 2 >= CASES, `${orderedRows.length} of ${CASES} T4 ordered-row cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T4 ordered-row case held ${what}: ${JSON.stringify(held)}`);
  assert.ok(advised >= 1 && uniquePick >= 1, `latestBy advice split: advised=${advised}, unique=${uniquePick}`);
  console.log(`T4 ordered-rows compared: ${orderedRows.length} of ${CASES}; advised=${advised}, unique=${uniquePick}; ${JSON.stringify(held)}`);
});

test("S17 [property]: on generated tables of dates and times, roll() over time with closed right/both, Nullable times, by partitions, minPeriods, and joint/perLeaf agrees with the reference interpreter (#259)", () => {
  const rollTimes = sampleOf(rollTimeSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "RANGE frame": /\bASC NULLS LAST RANGE BETWEEN \d+ PRECEDING AND CURRENT ROW\)/,
    "DateTime64 ticks": /\breinterpretAsInt64\(/,
    "DateTime ticks": /\btoInt64\(toUInt32\(/,
    "Date ticks": /\btoInt32\(/,
    "Nullable isolation": /\bisNull\(/,
    "minPeriods guard": / >= [123]\)/,
    "widened scan pushdown": /\bWHERE\b[\s\S]+\) AS _chdf_1 WHERE\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of rollTimes) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} roll.time source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the roll-times`, c, (x) => lab.check(x)));
    if (shapes["widened scan pushdown"]!.test(compiled.sql)) {
      const unopt = lab.check(c, undefined, { rewrites: false });
      if (unopt.kind === "disagree") assert.fail(report(`${seed} of the roll-times (rewrites: false)`, c, (x) => lab.check(x, undefined, { rewrites: false })));
    }
  }
  assert.deepEqual(verdicts, { agree: rollTimes.length, open: 0, disagree: 0 });
  assert.ok(rollTimes.length * 2 >= CASES, `${rollTimes.length} of ${CASES} T3e roll-time cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no T3e roll-time case held ${what}: ${JSON.stringify(held)}`);
  console.log(`T3e roll-times compared: ${rollTimes.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("§5.2 [property]: on generated tables, union() of 2–3 frames with reordered columns, constant -0/0 floats (#181), branch ORDER/LIMIT/DISTINCT/agg, nested unions, and column pruning agrees with the reference interpreter (#234)", () => {
  const unions = sampleOf(unionSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "UNION ALL": /\bUNION ALL\b/,
    "materialize float": /\bmaterialize\(/,
    "3-way or nested": /\bUNION ALL\b.*\bUNION ALL\b/,
    "branch LIMIT": /\bLIMIT \d+\)\s*UNION ALL/,
    "branch DISTINCT": /\bSELECT DISTINCT\b.*\bUNION ALL\b/,
    "branch GROUP BY": /\bGROUP BY\b.*\bUNION ALL\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of unions) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} union source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the unions`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: unions.length, open: 0, disagree: 0 });
  assert.ok(unions.length * 2 >= CASES, `${unions.length} of ${CASES} J3 union cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no J3 union case held ${what}: ${JSON.stringify(held)}`);
  console.log(`J3 unions compared: ${unions.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S20 [property]: on generated tables, asofJoin() across left/inner, backward/forward, allowExact, tolerance + scan pushdown, S10 tieBreak, validateMatch, empty on, Nullable/float keys, and Date/DateTime/DateTime64 agrees with the reference interpreter (#233)", () => {
  const asofs = sampleOf(asofSample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "backward argMaxIf": /\bargMaxIf\(/,
    "forward argMinIf": /\bargMinIf\(/,
    "S10 dedup argMax": /\bargMax\(tuple\(/,
    "allowExact false": /_chdf_s` DESC\b/,
    "validateMatch enum": /Enum8\('valid' = 1, 'invalid' = 2, 'unmatched' = 3\)/,
    "empty on": /\bOVER \(ORDER BY\b/,
    "partitioned on": /\bOVER \(PARTITION BY\b/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of asofs) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} asofJoin source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the asofs`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: asofs.length, open: 0, disagree: 0 });
  assert.ok(asofs.length * 2 >= CASES, `${asofs.length} of ${CASES} J2 asofJoin cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no J2 asofJoin case held ${what}: ${JSON.stringify(held)}`);
  console.log(`J2 asofJoins compared: ${asofs.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("§5.2, S5 [property]: on generated tables, limitBy() across single/multi by, offset, n=0..3, Nullable and float (-0/0/NaN) keys, and downstream limit/filter/agg agrees with the reference interpreter (#243)", () => {
  const limitBys = sampleOf(limitBySample);
  const verdicts = { agree: 0, open: 0, disagree: 0 };
  const shapes: Readonly<Record<string, RegExp>> = {
    "LIMIT n BY": /\bLIMIT \d+ BY /,
    "LIMIT n OFFSET m BY": /\bLIMIT \d+ OFFSET \d+ BY /,
    "S5 float key": /\bLIMIT \d+(?: OFFSET \d+)? BY [^;]*if\(isNaN\(/,
    "LIMIT BY then LIMIT": /\bLIMIT \d+(?: OFFSET \d+)? BY .*\bLIMIT \d+(?: OFFSET \d+)?$/,
  };
  const held: Record<string, number> = Object.fromEntries(Object.keys(shapes).map((what) => [what, 0]));
  for (const [seed, c] of limitBys) {
    const { frame, compiled } = lab.compile(c);
    const faults = mapFaults(compiled, frame.toIR());
    assert.deepEqual(faults, [], `seed ${seed} limitBy source map faults:\n${faults.join("\n")}\n${compiled.sql}`);
    for (const [what, shape] of Object.entries(shapes)) if (shape.test(compiled.sql)) held[what]!++;
    const verdict = lab.check(c);
    verdicts[verdict.kind]++;
    if (verdict.kind === "disagree") assert.fail(report(`${seed} of the limitBys`, c, (x) => lab.check(x)));
  }
  assert.deepEqual(verdicts, { agree: limitBys.length, open: 0, disagree: 0 });
  assert.ok(limitBys.length * 2 >= CASES, `${limitBys.length} of ${CASES} V1 limitBy cases were compared`);
  for (const [what, n] of Object.entries(held)) assert.ok(n >= 1, `no V1 limitBy case held ${what}: ${JSON.stringify(held)}`);
  console.log(`V1 limitBys compared: ${limitBys.length} of ${CASES}; ${JSON.stringify(held)}`);
});

test("S8, S10 [fixture]: interpret() matches expected semantics for non-scalar Array/Map/Tuple/JSON outer joins, unionByName(), dedup(), and qualify() (#533, decision 0178)", () => {
  const ts1 = String(Date.parse("2026-01-01T00:05:00.000Z"));
  const ts0 = String(Date.parse("2026-01-01T00:04:00.000Z"));
  const tsOld = String(Date.parse("2026-01-01T00:01:00.000Z"));

  const lTable: RefTable = {
    columns: [
      { name: "k", type: "UInt32" },
      { name: "ts", type: "DateTime64(3, 'UTC')" },
      { name: "lx", type: "Int32" },
      { name: "ltags", type: "Array(String)" },
      { name: "ldoc", type: "JSON" },
    ],
    rows: [
      ["1", ts1, "10", '["a"]', '{"side":"l1"}'],
      ["2", ts1, "20", '["b"]', '{"side":"l2"}'],
    ],
  };
  const rTable: RefTable = {
    columns: [
      { name: "k", type: "UInt32" },
      { name: "ts", type: "DateTime64(3, 'UTC')" },
      { name: "seq", type: "UInt32" },
      { name: "rx", type: "Int32" },
      { name: "tags", type: "Array(Nullable(String))" },
      { name: "meta", type: "Map(String, Float64)" },
      { name: "pair", type: "Tuple(Nullable(Int32), Enum8('a' = 1, 'b' = 2))" },
      { name: "doc", type: "JSON" },
    ],
    rows: [
      ["1", ts0, "1", "5", '["t1",null]', '[["q","0.5"]]', '[null,"b"]', '{"p":1}'],
      ["1", ts0, "2", "15", '["t2"]', '[["w","2.5"]]', '[7,"b"]', '{"p":2}'],
      ["3", tsOld, "1", "30", '["t3"]', '[["q","1"]]', '[9,"a"]', '{"p":3}'],
    ],
  };
  const uATable: RefTable = {
    columns: [
      { name: "id", type: "Int32" },
      { name: "s", type: "String" },
      { name: "arr", type: "Array(Int32)" },
      { name: "only_a", type: "UInt16" },
      { name: "doc", type: "JSON" },
    ],
    rows: [
      ["1", "hi", '["1","2"]', "7", '{"k":1}'],
    ],
  };
  const uBTable: RefTable = {
    columns: [
      { name: "arr", type: "Array(Nullable(Int64))" },
      { name: "s", type: "Nullable(String)" },
      { name: "id", type: "Int64" },
      { name: "only_b", type: "Tuple(Int32, String)" },
    ],
    rows: [
      ['["10",null]', null, "9007199254740993", '["4","ok"]'],
    ],
  };

  const tables = new Map<string, RefTable>([
    [`${DB}.j_left`, lTable],
    [`${DB}.j_right`, rTable],
    [`${DB}.u_a`, uATable],
    [`${DB}.u_b`, uBTable],
  ]);

  const lRef = tableRef(DB, "j_left", { k: t.UInt32, ts: t.DateTime64(3, "UTC"), lx: t.Int32, ltags: t.Array(t.String), ldoc: t.JSON });
  const rRef = tableRef(DB, "j_right", {
    k: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt32,
    rx: t.Int32,
    tags: t.Array(t.Nullable(t.String)),
    meta: t.Map(t.String, t.Float64),
    pair: t.Tuple(t.Nullable(t.Int32), t.Enum8("a", "b")),
    doc: t.JSON,
  });
  const uA = tableRef(DB, "u_a", { id: t.Int32, s: t.String, arr: t.Array(t.Int32), only_a: t.UInt16, doc: t.JSON });
  const uB = tableRef(DB, "u_b", { arr: t.Array(t.Nullable(t.Int64)), s: t.Nullable(t.String), id: t.Int64, only_b: t.Tuple(t.Int32, t.String) });

  const pick = (ans: ReturnType<typeof interpret>, cols: string[]) => {
    const idxs = cols.map((c) => ans.columns.findIndex((col) => col.name === c));
    return ans.rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[idxs[i]!]])));
  };

  // 1. leftJoin, fullJoin, and left asofJoin keep non-scalar columns non-nullable with empty/type defaults.
  const rDedup = rRef.sortBy(desc("seq")).dedup("k");
  const ljAns = interpret(lRef.leftJoin(rDedup, { on: "k", suffix: "_r" }).sortBy("k").toIR(), tables);
  assert.deepEqual(
    ljAns.columns.filter((c) => ["tags", "meta", "pair", "doc", "rx"].includes(c.name)).map((c) => [c.name, c.type.nullable]),
    [["rx", true], ["tags", false], ["meta", false], ["pair", false], ["doc", false]],
  );
  assert.deepEqual(pick(ljAns, ["k", "rx", "tags", "meta", "pair", "doc"]), [
    { k: 1n, rx: 15n, tags: ["t2"], meta: [["w", 2.5]], pair: [7n, "b"], doc: '{"p":2}' },
    { k: 2n, rx: null, tags: [], meta: [], pair: [null, "a"], doc: "{}" },
  ]);

  const fjAns = interpret(lRef.join(rDedup, { on: "k", how: "full", suffix: "_r" }).sortBy("k").toIR(), tables);
  assert.deepEqual(pick(fjAns, ["k", "lx", "ltags", "ldoc", "rx", "tags", "meta", "pair", "doc"]), [
    { k: 1n, lx: 10n, ltags: ["a"], ldoc: '{"side":"l1"}', rx: 15n, tags: ["t2"], meta: [["w", 2.5]], pair: [7n, "b"], doc: '{"p":2}' },
    { k: 2n, lx: 20n, ltags: ["b"], ldoc: '{"side":"l2"}', rx: null, tags: [], meta: [], pair: [null, "a"], doc: "{}" },
    { k: 3n, lx: null, ltags: [], ldoc: "{}", rx: 30n, tags: ["t3"], meta: [["q", 1]], pair: [9n, "a"], doc: '{"p":3}' },
  ]);

  const afAns = interpret(lRef.asofJoin(rRef, { on: "k", time: ["ts", "ts"], tieBreak: "seq", suffix: "_r" }).sortBy("k").toIR(), tables);
  assert.deepEqual(pick(afAns, ["k", "rx", "tags", "meta", "pair", "doc"]), [
    { k: 1n, rx: 15n, tags: ["t2"], meta: [["w", 2.5]], pair: [7n, "b"], doc: '{"p":2}' },
    { k: 2n, rx: null, tags: [], meta: [], pair: [null, "a"], doc: "{}" },
  ]);

  // 2. unionByName() reorders, widens, and fills missing scalar NULL + non-scalar empty/type defaults.
  const uAns = interpret(uA.unionByName(uB).sortBy("id").toIR(), tables);
  assert.deepEqual(pick(uAns, ["id", "s", "arr", "only_a", "doc", "only_b"]), [
    { id: 1n, s: "hi", arr: [1n, 2n], only_a: 7n, doc: '{"k":1}', only_b: [0n, ""] },
    { id: 9007199254740993n, s: null, arr: [10n, null], only_a: null, doc: "{}", only_b: [4n, "ok"] },
  ]);

  // 3. qualify() filters by window predicate without leaking internal helper columns.
  const qAns = interpret(
    rRef.expect(law.unique("k", "seq"), { assume: true }).qualify((r) => rowNumber({ orderBy: [desc("seq")] }).over({ by: r.k }).eq(1), (r) => r.rx.gt(0)).select("k", "seq", "rx").sortBy("k").toIR(),
    tables,
  );
  assert.deepEqual(pick(qAns, ["k", "seq", "rx"]), [
    { k: 1n, seq: 2n, rx: 15n },
    { k: 3n, seq: 1n, rx: 30n },
  ]);
});

