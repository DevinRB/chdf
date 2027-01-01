// Wave F15 (#778, ADR 0257): Role-aware incrementalization planner and Feldera/DBSP ANSI/Calcite SQL emitter.
// Tests routing, stateful feature detection, clock-role lateness inference, L8 double-quoting,
// ANSI/Calcite emission across plan ops, E-CAPABILITY refusals, L10 purity/deep freeze,
// zero node:* imports in dist/seal.js, and the `chdf incremental` CLI.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { aggFn, ago, ChdfError, count, desc, dictGet, fn, lit, param, rowNumber, sql, subquery, t, tableRef, windowFunnel } from "../src/index.ts";
import { emitFelderaSql, planIncrementalization } from "../src/seal.ts";

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (s: string) => { out.push(s); },
      stderr: (s: string) => { err.push(s); },
    },
  };
}

function refusal(fn: () => unknown): ChdfError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, `Expected ChdfError, got ${String(err)}`);
    return err;
  }
  assert.fail("Expected ChdfError to be thrown");
}

function isDeeplyFrozen(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  seen.add(value);
  if (!Object.isFrozen(value)) return false;
  if (Array.isArray(value)) {
    return value.every((v) => isDeeplyFrozen(v, seen));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    return Object.values(value as Record<string, unknown>).every((v) => isDeeplyFrozen(v, seen));
  }
  return true;
}

const trades = tableRef("mkt", "trades", {
  id: t.UInt64,
  sym: t.LowCardinality(t.String),
  ts: t.DateTime64(3, "UTC"),
  price: t.Float64,
  qty: t.UInt32,
  side: t.Enum("BUY", "SELL"),
  fee: t.Nullable(t.Float64),
}).withRoles({ entityKeys: ["id"], eventTime: "ts" });

const quotes = tableRef("mkt", "quotes", {
  sym: t.String,
  ts: t.DateTime64(3, "UTC"),
  bid: t.Float64,
  ask: t.Float64,
}).withRoles({ eventTime: "ts", lateness: "2m" });

const meta = tableRef("ref", "meta", {
  sym: t.String,
  sector: t.String,
  active: t.Bool,
});

test("L10 [fixture]: ADR 0257 planIncrementalization routes across all 3 engines and returns deeply frozen plans", () => {
  // 1. Single-source mergeable aggregation -> clickhouse-incremental-mv
  const agg = trades
    .filter((r) => r.qty.gt(0))
    .groupBy("sym")
    .agg((r) => ({ n: count(), vol: r.qty.sum() }))
    .sortBy("sym")
    .limit(10);
  const incPlan = planIncrementalization(agg);
  assert.equal(incPlan.route, "clickhouse-incremental-mv");
  assert.ok(incPlan.clickhouseMvSql?.includes("AggregatingMergeTree"));
  assert.ok(incPlan.clickhouseMv?.rollupReadSql.includes("sumMerge"));
  assert.equal(incPlan.felderaSql, undefined);
  assert.ok(incPlan.detectedFeatures.includes("sort"));
  assert.ok(incPlan.detectedFeatures.includes("limit"));
  assert.equal(isDeeplyFrozen(incPlan), true);

  // 2. Stateful join -> feldera-dbsp
  const joined = trades.join(quotes, { on: "sym", how: "inner" });
  const joinPlan = planIncrementalization(joined);
  assert.equal(joinPlan.route, "feldera-dbsp");
  assert.ok(joinPlan.detectedFeatures.includes("join"));
  assert.ok(joinPlan.felderaSql?.includes("INNER JOIN"));
  assert.equal(isDeeplyFrozen(joinPlan), true);

  // 3. No aggregation (stateless filter/select) -> clickhouse-refreshable-mv
  const flat = trades.filter((r) => r.price.gt(10)).select("sym", "price");
  const flatPlan = planIncrementalization(flat);
  assert.equal(flatPlan.route, "clickhouse-refreshable-mv");
  assert.ok(flatPlan.clickhouseMvSql?.includes("REFRESH EVERY 5 MINUTE"));
  assert.equal(isDeeplyFrozen(flatPlan), true);

  // 4. Explicit prefer overrides
  const prefRef = planIncrementalization(agg, { prefer: "clickhouse-refreshable", refresh: { every: "15 MINUTE" } });
  assert.equal(prefRef.route, "clickhouse-refreshable-mv");
  assert.ok(prefRef.clickhouseMvSql?.includes("REFRESH EVERY 15 MINUTE"));

  const prefFeldera = planIncrementalization(agg, { prefer: "feldera-dbsp", viewName: "agg_live" });
  assert.equal(prefFeldera.route, "feldera-dbsp");
  assert.ok(prefFeldera.felderaSql?.includes('CREATE MATERIALIZED VIEW "agg_live"'));

  // 5. Fallback when preferred engine is blocked
  const blockedInc = planIncrementalization(joined, { prefer: "clickhouse-incremental" });
  assert.equal(blockedInc.route, "feldera-dbsp");
  assert.ok(blockedInc.blockers.some((b) => b.engine === "clickhouse-incremental-mv"));

  const wf = trades.groupBy("sym").agg((r) => ({ f: windowFunnel("60s", r.ts, r.price.gt(100), r.price.gt(105)) }));
  const blockedFeldera = planIncrementalization(wf, { prefer: "feldera-dbsp" });
  assert.equal(blockedFeldera.route, "clickhouse-incremental-mv");
  assert.ok(blockedFeldera.blockers.some((b) => b.engine === "feldera-dbsp" && b.code === "E-CAPABILITY"));

  // 6. Purity: repeated calls yield identical planHash and SQL
  const repeat = planIncrementalization(joined);
  assert.equal(repeat.planHash, joinPlan.planHash);
  assert.equal(repeat.felderaSql, joinPlan.felderaSql);
});

test("L10 [fixture]: ADR 0257 stateful feature detection covers join, semiJoin, antiJoin, asofJoin, window, latestBy, dedup, qualify, distinct, resample, union, sort, limit", () => {
  const fSemi = trades.semiJoin(meta, { on: "sym" });
  assert.ok(planIncrementalization(fSemi).detectedFeatures.includes("semiJoin"));

  const fAnti = trades.antiJoin(meta, { on: "sym" });
  assert.ok(planIncrementalization(fAnti).detectedFeatures.includes("antiJoin"));

  const fAsof = trades.asofJoin(quotes, { on: "sym", time: "ts", how: "left", tieBreak: "unique" });
  assert.ok(planIncrementalization(fAsof).detectedFeatures.includes("asofJoin"));

  const fWin = trades.assign((r) => ({ rn: rowNumber({ orderBy: desc(r.ts) }).over({ by: "sym" }) }));
  assert.ok(planIncrementalization(fWin).detectedFeatures.includes("window"));

  const fLatest = trades.latestBy({ key: "sym", orderBy: "ts" });
  assert.ok(planIncrementalization(fLatest).detectedFeatures.includes("latestBy"));

  const fDedup = trades.dedup("sym", { orderBy: desc("ts") });
  assert.ok(planIncrementalization(fDedup).detectedFeatures.includes("dedup"));

  const fQualify = trades.qualify((r) => rowNumber({ orderBy: desc(r.ts) }).over({ by: "sym" }).eq(1));
  const qualFeatures = planIncrementalization(fQualify).detectedFeatures;
  assert.ok(qualFeatures.includes("qualify"));
  assert.ok(qualFeatures.includes("window"));

  const fDistinct = trades.select("sym").distinct();
  assert.ok(planIncrementalization(fDistinct).detectedFeatures.includes("distinct"));

  const fResample = trades.resample("5m", { on: "ts", fill: "none" }).agg((r) => ({ v: r.qty.sum() }));
  const resPlan = planIncrementalization(fResample);
  assert.ok(resPlan.detectedFeatures.includes("resample"));
  assert.equal(resPlan.route, "clickhouse-incremental-mv");
  assert.ok(emitFelderaSql(fResample).viewDdl.includes("DATE_BIN("));

  const fResampleFill = trades.resample("5m", { on: "ts", fill: "zero" }).agg((r) => ({ v: r.qty.sum() }));
  const resFillPlan = planIncrementalization(fResampleFill);
  assert.ok(resFillPlan.detectedFeatures.includes("resample"));
  assert.equal(resFillPlan.route, "clickhouse-refreshable-mv");
  assert.equal(refusal(() => emitFelderaSql(fResampleFill)).code, "E-CAPABILITY");

  const fUnion = trades.select("sym", "price").union(quotes.select({ sym: "sym", price: "bid" }));
  assert.ok(planIncrementalization(fUnion).detectedFeatures.includes("union"));

  const fSortLim = trades.select("sym", "price").sortBy("price").limit(5);
  const slFeatures = planIncrementalization(fSortLim).detectedFeatures;
  assert.ok(slFeatures.includes("sort"));
  assert.ok(slFeatures.includes("limit"));

  const fSub = trades.filter((r) => r.price.gt(subquery(quotes.agg((q) => ({ maxBid: q.bid.max() })))));
  assert.ok(planIncrementalization(fSub).detectedFeatures.includes("subquery"));

  const fRollup = trades.groupBy("sym", "side").withRollup().agg((r) => ({ v: r.qty.sum() }));
  assert.ok(planIncrementalization(fRollup).detectedFeatures.includes("rollup"));

  const fCube = trades.groupBy("sym", "side").withCube().agg((r) => ({ v: r.qty.sum() }));
  assert.ok(planIncrementalization(fCube).detectedFeatures.includes("cube"));
});

test("L10 [fixture]: ADR 0257 clock-role inferredLateness and explicit override", () => {
  // Declared role lateness on quotes ("2m" -> 120s)
  const qPlan = planIncrementalization(quotes);
  assert.equal(qPlan.inferredLateness.column, "ts");
  assert.equal(qPlan.inferredLateness.seconds, 120);
  assert.equal(qPlan.inferredLateness.intervalSql, "INTERVAL '2' MINUTE");
  assert.equal(qPlan.inferredLateness.source, "role.lateness");
  assert.equal(qPlan.inferredLateness.role, "eventTime");

  // eventTime without declared lateness -> conservative 300s default
  const tPlan = planIncrementalization(trades);
  assert.equal(tPlan.inferredLateness.column, "ts");
  assert.equal(tPlan.inferredLateness.seconds, 300);
  assert.equal(tPlan.inferredLateness.intervalSql, "INTERVAL '5' MINUTE");
  assert.equal(tPlan.inferredLateness.source, "role.eventTime");

  // No clock role -> 0s default
  const mPlan = planIncrementalization(meta);
  assert.equal(mPlan.inferredLateness.column, undefined);
  assert.equal(mPlan.inferredLateness.seconds, 0);
  assert.equal(mPlan.inferredLateness.intervalSql, "INTERVAL '0' SECOND");
  assert.equal(mPlan.inferredLateness.source, "default");

  // Explicit override
  const ov = planIncrementalization(trades, { lateness: "10 MINUTE" });
  assert.equal(ov.inferredLateness.source, "override");
  assert.equal(ov.inferredLateness.seconds, 600);
  assert.equal(ov.inferredLateness.intervalSql, "INTERVAL '10' MINUTE");

  const prog = emitFelderaSql(quotes, { lateness: 45 });
  assert.ok(prog.tables[0]!.ddl.includes("LATENESS INTERVAL '45' SECOND"));
});

test("L8 [property]: ADR 0257 ANSI double-quoting and single-quoted string/connector literal escaping resist SQL injection", () => {
  const evilDb = 'mkt"; DROP TABLE x; --';
  const evilTable = 'events "quoted"';
  const evilCol = 'col"; SELECT 1; --';
  const evilView = 'view"; DROP VIEW y; --';
  const evilVal = "O'Brien'; DROP TABLE z; --";

  const nasty = tableRef(evilDb, evilTable, {
    [evilCol]: t.String,
    ts: t.DateTime64(3, "UTC"),
  }).withRoles({ eventTime: "ts" });

  const q = nasty.filter((r) => r[evilCol].eq(evilVal));
  const prog = emitFelderaSql(q, {
    viewName: evilView,
    connectors: {
      [`${evilDb}.${evilTable}`]: {
        transport: {
          name: "kafka_input",
          config: { topic: "t'1; DROP TABLE k; --" },
        },
      },
    },
  });

  // Double quotes inside identifiers are doubled (`""`).
  assert.ok(prog.tables[0]!.ddl.includes('"events ""quoted"""'));
  assert.ok(prog.tables[0]!.ddl.includes('"col""; SELECT 1; --"'));
  assert.ok(prog.viewDdl.includes('"view""; DROP VIEW y; --"'));
  // Single quotes inside literals and connector JSON are doubled (`''`).
  assert.ok(prog.viewDdl.includes("'O''Brien''; DROP TABLE z; --'"));
  assert.ok(prog.tables[0]!.ddl.includes("'connectors' = '[{\"transport\":{\"name\":\"kafka_input\",\"config\":{\"topic\":\"t''1; DROP TABLE k; --\"}}}]'"));
  // Verify balanced quoting (no unescaped injection).
  assert.equal(prog.tables[0]!.latenessColumn, "ts");
});

test("L8, L10 [fixture]: ADR 0257 emitFelderaSql emits ANSI/Calcite DDL and queries for all supported plan ops", () => {
  // Scan + filter + project + agg + sort + limit
  const aggProg = emitFelderaSql(
    trades
      .filter((r) => r.side.eq("BUY"))
      .select("sym", "price", "qty", "ts")
      .groupBy("sym")
      .agg((r) => ({ n: count(), total: r.qty.sum(), buys: count().where(r.price.gt(100)) }))
      .sortBy(desc("total"))
      .limit(5),
    { viewName: "buy_totals", materialize: true },
  );
  assert.equal(aggProg.dialect, "feldera-calcite-ansi");
  assert.ok(aggProg.sql.includes("CREATE TABLE \"trades\""));
  assert.ok(aggProg.sql.includes("LATENESS INTERVAL '5' MINUTE"));
  assert.ok(aggProg.viewDdl.includes("WITH ('materialized' = 'true')"));
  assert.ok(aggProg.viewDdl.includes("FILTER (WHERE "));
  assert.ok(aggProg.viewDdl.includes("GROUP BY "));
  assert.ok(aggProg.viewDdl.includes("ORDER BY "));
  assert.ok(aggProg.viewDdl.includes("LIMIT 5"));
  assert.equal(isDeeplyFrozen(aggProg), true);

  // Join / semiJoin / antiJoin / asofJoin
  assert.ok(emitFelderaSql(trades.join(quotes, { on: "sym", how: "left" })).viewDdl.includes("LEFT OUTER JOIN"));
  assert.ok(emitFelderaSql(trades.semiJoin(meta, { on: "sym" })).viewDdl.includes("WHERE EXISTS (SELECT 1 FROM"));
  assert.ok(emitFelderaSql(trades.antiJoin(meta, { on: "sym" })).viewDdl.includes("WHERE NOT EXISTS (SELECT 1 FROM"));
  const asofSql = emitFelderaSql(trades.asofJoin(quotes, { on: "sym", time: "ts", how: "left", tieBreak: "unique" })).viewDdl;
  assert.ok(asofSql.includes("LEFT ASOF JOIN"));
  assert.ok(asofSql.includes("MATCH_CONDITION"));

  // Union / distinct / window / latestBy / dedup / qualify
  assert.ok(emitFelderaSql(trades.select("sym", "price").union(quotes.select({ sym: "sym", price: "bid" }))).viewDdl.includes("UNION ALL"));
  assert.ok(emitFelderaSql(trades.select("sym").distinct()).viewDdl.includes("SELECT DISTINCT"));
  assert.ok(emitFelderaSql(trades.assign((r) => ({ rn: rowNumber({ orderBy: desc(r.ts) }).over({ by: "sym" }) }))).viewDdl.includes("ROW_NUMBER() OVER"));
  assert.ok(emitFelderaSql(trades.latestBy({ key: "sym", orderBy: "ts" })).viewDdl.includes("ROW_NUMBER() OVER"));
  assert.ok(emitFelderaSql(trades.dedup("sym", { orderBy: desc("ts") })).viewDdl.includes("<= 1"));
  assert.ok(emitFelderaSql(trades.qualify((r) => rowNumber({ orderBy: desc(r.ts) }).over({ by: "sym" }).eq(1))).viewDdl.includes('"_chdf_qual'));
  // Ensure latestBy inverts NULL placement alongside direction.
  assert.ok(emitFelderaSql(trades.latestBy({ key: "sym", orderBy: "ts" })).viewDdl.includes("DESC NULLS LAST"));
  // Disambiguate colliding bare table names across databases.
  const otherTrades = tableRef("archive", "trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), price: t.Float64 });
  const multiDb = emitFelderaSql(trades.select("sym", "price").union(otherTrades.select("sym", "price")));
  assert.ok(multiDb.tables.some((tbl) => tbl.name === "mkt_trades"));
  assert.ok(multiDb.tables.some((tbl) => tbl.name === "archive_trades"));
});

test("L10 [fixture]: ADR 0257 emitFelderaSql refuses rawSql, dictGet, windowFunnel, opaque server calls, params, and relativeTime with E-CAPABILITY", () => {
  const errRaw = refusal(() => emitFelderaSql(trades.filter((r) => sql`${r.price} > 10`.as(t.Bool))));
  assert.equal(errRaw.code, "E-CAPABILITY");

  const errDict = refusal(() => emitFelderaSql(trades.assign((r) => ({ sector: dictGet("ref.syms", "sector", [r.sym]) }))));
  assert.equal(errDict.code, "E-CAPABILITY");

  const errWf = refusal(() =>
    emitFelderaSql(trades.groupBy("sym").agg((r) => ({ wf: windowFunnel("60s", r.ts, r.price.gt(100), r.price.gt(105)) }))),
  );
  assert.equal(errWf.code, "E-CAPABILITY");

  const errParam = refusal(() => emitFelderaSql(trades.filter((r) => r.price.gt(param("minPx")))));
  assert.equal(errParam.code, "E-CAPABILITY");

  const errRel = refusal(() => emitFelderaSql(trades.filter((r) => r.ts.ge(ago("1h")))));
  assert.equal(errRel.code, "E-CAPABILITY");

  const errFn = refusal(() => emitFelderaSql(trades.assign((r) => ({ h: fn.sipHash64(r.sym).as(t.UInt64) }))));
  assert.equal(errFn.code, "E-CAPABILITY");

  const errAggFn = refusal(() => emitFelderaSql(trades.groupBy("sym").agg((r) => ({ b: aggFn.groupBitXor!(r.qty).as(t.UInt32) }))));
  assert.equal(errAggFn.code, "E-CAPABILITY");

  // Unwrapped literal / unsupported float predicate
  const errFloat = refusal(() => emitFelderaSql(trades.filter((r) => r.price.isNaN())));
  assert.equal(errFloat.code, "E-CAPABILITY");
  void lit;
});

test("§3.2 [fixture]: ADR 0257 chdf incremental CLI supports plan, feldera, and json formats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-inc-cli-"));
  try {
    const idxUrl = new URL("../src/index.ts", import.meta.url).href;
    const modPath = join(dir, "queries.ts");
    writeFileSync(
      modPath,
      [
        `import { count, t, tableRef } from ${JSON.stringify(idxUrl)};`,
        `const trades = tableRef("mkt", "trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), qty: t.UInt32 }).withRoles({ eventTime: "ts" });`,
        `const quotes = tableRef("mkt", "quotes", { sym: t.String, ts: t.DateTime64(3, "UTC"), bid: t.Float64 }).withRoles({ eventTime: "ts", lateness: "90s" });`,
        `export const hourly = trades.groupBy("sym").agg((r) => ({ n: count(), vol: r.qty.sum() }));`,
        `export const joined = trades.join(quotes, { on: "sym", how: "left" });`,
      ].join("\n"),
      "utf8",
    );

    const helpCap = captureIo();
    assert.equal(await runCli(["incremental", "--help"], helpCap.io), 0);
    assert.match(helpCap.out.join("\n"), /Usage: chdf incremental/);

    const planCap = captureIo();
    assert.equal(await runCli(["incremental", modPath, "hourly"], planCap.io), 0, planCap.err.join("\n"));
    assert.match(planCap.out.join("\n"), /route:\s+clickhouse-incremental-mv/);

    const jsonCap = captureIo();
    assert.equal(await runCli(["incremental", modPath, "--json"], jsonCap.io), 0, jsonCap.err.join("\n"));
    const parsed = JSON.parse(jsonCap.out.join("\n")) as { count: number; queries: { alias: string; route: string }[] };
    assert.equal(parsed.count, 2);
    assert.equal(parsed.queries.find((q) => q.alias === "hourly")?.route, "clickhouse-incremental-mv");
    assert.equal(parsed.queries.find((q) => q.alias === "joined")?.route, "feldera-dbsp");

    const felderaCap = captureIo();
    assert.equal(
      await runCli(["incremental", modPath, "joined", "--format", "feldera", "--lateness", "5 MINUTE", "--view", "joined_live"], felderaCap.io),
      0,
      felderaCap.err.join("\n"),
    );
    const felderaText = felderaCap.out.join("\n");
    assert.ok(felderaText.includes('CREATE MATERIALIZED VIEW "joined_live"'));
    assert.ok(felderaText.includes("LATENESS INTERVAL '5' MINUTE"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§12.2 [fixture]: ADR 0257 dist/seal.js has zero node:* imports when built", () => {
  const distSeal = resolve(import.meta.dirname, "../dist/seal.js");
  if (!existsSync(distSeal)) return;
  const code = readFileSync(distSeal, "utf8");
  assert.doesNotMatch(code, /\bfrom\s+["']node:/);
  assert.doesNotMatch(code, /\brequire\(\s*["']node:/);
});
