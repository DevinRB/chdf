// Tests for `@chdf/chdf/packs/otel` (§3.2, §5.6; #49, decision 0114).
// Runs against embedded ClickHouse by default, and against live ClickHouse servers when
// `CHDF_ENGINE_URL` is set (26.8 baseline and latest).

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { canonicalize, loadPlan, planHash, t, tableRef } from "../src/index.ts";
import {
  apdex,
  correlateLogs,
  errorSpans,
  logRoles,
  logSummary,
  otel,
  redMetrics,
  rootSpans,
  serviceDependencies,
  sloSummary,
  slowSpans,
  traceRoles,
  traceSummary,
  withDurationMs,
} from "../src/packs/otel.ts";

const DB = "otel_pack_test";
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

before(() => {
  db = new Engine();
  db.create(DB);

  db.exec(`CREATE TABLE ${DB}.otel_traces (
    Timestamp DateTime64(9, 'UTC'),
    TraceId String,
    SpanId String,
    ParentSpanId String,
    ServiceName LowCardinality(String),
    SpanName LowCardinality(String),
    Duration Int64,
    StatusCode LowCardinality(String)
  ) ENGINE = Memory`);

  // Two traces:
  // t1: gateway (root, 120ms, OK) -> api (80ms, OK) -> db (30ms, OK)
  //                               -> auth (15ms, OK)
  // t2: gateway (root, 600ms, ERROR) -> api (550ms, ERROR) -> db (500ms, ERROR)
  //                                  -> api-internal-self (10ms, OK, self-call from api)
  db.exec(`INSERT INTO ${DB}.otel_traces VALUES
    ('2026-10-05 14:30:05.000000000', 't1', 's1', '',   'gateway', 'GET /orders',  120000000, 'STATUS_CODE_OK'),
    ('2026-10-05 14:30:05.010000000', 't1', 's2', 's1', 'api',     'listOrders',    80000000, 'STATUS_CODE_OK'),
    ('2026-10-05 14:30:05.020000000', 't1', 's3', 's2', 'db',      'SELECT orders', 30000000, 'STATUS_CODE_OK'),
    ('2026-10-05 14:30:05.005000000', 't1', 's4', 's1', 'auth',    'verifyToken',   15000000, 'STATUS_CODE_OK'),
    ('2026-10-05 14:30:20.000000000', 't2', 's5', '',   'gateway', 'POST /orders', 600000000, 'STATUS_CODE_ERROR'),
    ('2026-10-05 14:30:20.010000000', 't2', 's6', 's5', 'api',     'createOrder',  550000000, 'STATUS_CODE_ERROR'),
    ('2026-10-05 14:30:20.020000000', 't2', 's7', 's6', 'db',      'INSERT order', 500000000, 'STATUS_CODE_ERROR'),
    ('2026-10-05 14:30:20.030000000', 't2', 's8', 's6', 'api',     'validate',      10000000, 'STATUS_CODE_OK')`);

  db.exec(`CREATE TABLE ${DB}.otel_logs (
    Timestamp DateTime64(9, 'UTC'),
    TraceId String,
    SpanId String,
    ServiceName LowCardinality(String),
    SeverityText LowCardinality(String),
    SeverityNumber Int32,
    Body String
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.otel_logs VALUES
    ('2026-10-05 14:30:05.015000000', 't1', 's2', 'api', 'INFO',  9,  'fetched orders'),
    ('2026-10-05 14:30:20.015000000', 't2', 's6', 'api', 'WARN',  13, 'retrying db write'),
    ('2026-10-05 14:30:20.025000000', 't2', 's7', 'db',  'ERROR', 17, 'deadlock detected'),
    ('2026-10-05 14:30:20.026000000', 't2', 's7', 'db',  'FATAL', 21, 'tx aborted'),
    ('2026-10-05 14:31:05.000000000', 't3', 's9', 'api', 'INFO',  9,  'health ok')`);
});

const traces = tableRef(DB, "otel_traces", {
  Timestamp: t.DateTime64(9, "UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ParentSpanId: t.String,
  ServiceName: t.LowCardinality(t.String),
  SpanName: t.LowCardinality(t.String),
  Duration: t.Int64,
  StatusCode: t.LowCardinality(t.String),
});

const logs = tableRef(DB, "otel_logs", {
  Timestamp: t.DateTime64(9, "UTC"),
  TraceId: t.String,
  SpanId: t.String,
  ServiceName: t.LowCardinality(t.String),
  SeverityText: t.LowCardinality(t.String),
  SeverityNumber: t.Int32,
  Body: t.String,
});

test("L12 [fixture]: otel.traceRoles, logRoles, withDurationMs, rootSpans, errorSpans, and slowSpans behave accurately on ClickHouse", () => {
  // 1. Roles enforce nonAdditive protection on Duration and declare unique (TraceId, SpanId) for L7 total order
  const roled = traces.withRoles(traceRoles());
  assert.equal(roled.roles().roles.eventTime, "Timestamp");
  assert.deepEqual(roled.roles().roles.entityKeys, ["TraceId", "SpanId"]);
  assert.equal(roled.roles().roles.uniqueKeys, true);
  assert.throws(() => roled.groupBy("ServiceName").agg((r) => ({ total: r.Duration.sum() })).sql(), /E-ROLE/);
  assert.equal(logs.withRoles(logRoles()).roles().roles.eventTime, "Timestamp");

  // 2. withDurationMs + rootSpans + errorSpans
  const roots = db.run(roled.pipe(rootSpans()).pipe(withDurationMs()).sortBy("SpanId"));
  assert.deepEqual(
    roots.map((r) => ({ SpanId: r.SpanId, ms: num(r.duration_ms) })),
    [
      { SpanId: "s1", ms: 120 },
      { SpanId: "s5", ms: 600 },
    ],
  );

  const errs = db.run(roled.pipe(errorSpans()).sortBy("SpanId"));
  assert.deepEqual(
    errs.map((r) => r.SpanId),
    ["s5", "s6", "s7"],
  );

  // 3. slowSpans with perService top-1 cap (uses traceRoles uniqueKeys for L7 total order) and global limit
  const topPerSvc = db.run(roled.pipe(slowSpans({ thresholdMs: 25, perService: 1 })).sortBy("ServiceName"));
  assert.deepEqual(
    topPerSvc.map((r) => ({ svc: r.ServiceName, span: r.SpanId, ms: num(r.duration_ms) })),
    [
      { svc: "api", span: "s6", ms: 550 },
      { svc: "db", span: "s7", ms: 500 },
      { svc: "gateway", span: "s5", ms: 600 },
    ],
  );

  const top2 = db.run(roled.pipe(slowSpans({ thresholdMs: 100, limit: 2 })));
  assert.deepEqual(
    top2.map((r) => r.SpanId),
    ["s5", "s6"],
  );
  assert.equal(otel.traceRoles, traceRoles);
});

test("§5.6 [fixture]: otel.redMetrics, apdex, and sloSummary match exact metrics on ClickHouse", () => {
  // 1. RED metrics over 1-minute buckets by ServiceName
  const red = db.run(traces.pipe(redMetrics({ every: "1m" })).sortBy("ServiceName"));
  assert.equal(red.length, 4);
  const bySvc = Object.fromEntries(red.map((r) => [r.ServiceName!, r]));

  assert.equal(num(bySvc["gateway"]!.requests), 2);
  closeTo(bySvc["gateway"]!.rps, 2 / 60, 1e-9, "gateway rps");
  assert.equal(num(bySvc["gateway"]!.errors), 1);
  closeTo(bySvc["gateway"]!.error_rate, 0.5, 1e-9, "gateway error_rate");
  closeTo(bySvc["gateway"]!.avg_ms, 360, 1e-9, "gateway avg_ms");

  assert.equal(num(bySvc["api"]!.requests), 3);
  assert.equal(num(bySvc["api"]!.errors), 1);
  closeTo(bySvc["api"]!.error_rate, 1 / 3, 1e-9, "api error_rate");

  // 2. Apdex aggregate (T = 100ms: satisfied <= 100ms & OK, tolerated (100, 400] & OK, frustrated > 400ms or ERROR)
  // gateway: s1=120ms OK (tolerated), s5=600ms ERR (frustrated) -> (0 + 0.5*1) / 2 = 0.25
  // api: s2=80ms OK (satisfied), s8=10ms OK (satisfied), s6=550ms ERR (frustrated) -> (2 + 0) / 3 = 2/3
  // auth: s4=15ms OK (satisfied) -> 1.0
  // db: s3=30ms OK (satisfied), s7=500ms ERR (frustrated) -> 0.5
  const apdexRows = db.run(
    traces
      .groupBy("ServiceName")
      .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) }))
      .sortBy("ServiceName"),
  );
  const apdexBySvc = Object.fromEntries(apdexRows.map((r) => [r.ServiceName!, r.score]));
  closeTo(apdexBySvc["api"], 2 / 3, 1e-9, "apdex(api)");
  closeTo(apdexBySvc["auth"], 1.0, 1e-9, "apdex(auth)");
  closeTo(apdexBySvc["db"], 0.5, 1e-9, "apdex(db)");
  closeTo(apdexBySvc["gateway"], 0.25, 1e-9, "apdex(gateway)");

  // 3. SLO summary with objective 0.90 (budget 0.10) and maxLatencyMs 100
  // api: 2 good (s2=80ms OK, s8=10ms OK), 1 bad (s6 ERR) -> sli=2/3, badRatio=1/3, burn_rate=(1/3)/0.10 = 10/3
  // gateway: 0 good (s1=120ms > 100ms, s5 ERR), 2 bad -> sli=0, burn_rate=10, remaining=-9
  const sloRows = db.run(traces.pipe(sloSummary({ objective: 0.9, maxLatencyMs: 100 })).sortBy("ServiceName"));
  const sloBySvc = Object.fromEntries(sloRows.map((r) => [r.ServiceName!, r]));
  assert.equal(num(sloBySvc["api"]!.good), 2);
  assert.equal(num(sloBySvc["api"]!.bad), 1);
  closeTo(sloBySvc["api"]!.sli, 2 / 3, 1e-9, "api sli");
  closeTo(sloBySvc["api"]!.burn_rate, (1 / 3) / 0.1, 1e-9, "api burn_rate");
  closeTo(sloBySvc["gateway"]!.sli, 0, 1e-9, "gateway sli");
  closeTo(sloBySvc["gateway"]!.error_budget_remaining, -9, 1e-9, "gateway error_budget_remaining");
});

test("§5.6 [fixture]: otel.traceSummary and serviceDependencies reconstruct trace rollups and call graph on ClickHouse", () => {
  // 1. traceSummary
  const tsRows = db.run(traces.pipe(traceSummary()).sortBy("TraceId"));
  assert.equal(tsRows.length, 2);
  assert.equal(tsRows[0]!.TraceId, "t1");
  assert.equal(num(tsRows[0]!.span_count), 4);
  assert.equal(num(tsRows[0]!.error_spans), 0);
  assert.equal(num(tsRows[0]!.services), 4);
  closeTo(tsRows[0]!.max_span_ms, 120);
  closeTo(tsRows[0]!.total_span_ms, 245);
  assert.equal(boolVal(tsRows[0]!.has_error), false);

  assert.equal(tsRows[1]!.TraceId, "t2");
  assert.equal(num(tsRows[1]!.span_count), 4);
  assert.equal(num(tsRows[1]!.error_spans), 3);
  assert.equal(num(tsRows[1]!.services), 3);
  closeTo(tsRows[1]!.max_span_ms, 600);
  assert.equal(boolVal(tsRows[1]!.has_error), true);

  // 2. serviceDependencies (excluding self-calls by default -> drops api -> api s8)
  const deps = db.run(serviceDependencies(traces).sortBy("caller", "callee"));
  assert.deepEqual(
    deps.map((r) => ({
      caller: r.caller,
      callee: r.callee,
      calls: num(r.calls),
      errors: num(r.errors),
      avg_ms: num(r.avg_ms),
    })),
    [
      { caller: "api", callee: "db", calls: 2, errors: 1, avg_ms: 265 },
      { caller: "gateway", callee: "api", calls: 2, errors: 1, avg_ms: 315 },
      { caller: "gateway", callee: "auth", calls: 1, errors: 0, avg_ms: 15 },
    ],
  );

  // 3. serviceDependencies with includeSelfCalls: true includes api -> api
  const depsWithSelf = db.run(serviceDependencies(traces, { includeSelfCalls: true }).sortBy("caller", "callee"));
  assert.equal(depsWithSelf.length, 4);
  assert.equal(depsWithSelf[0]!.caller, "api");
  assert.equal(depsWithSelf[0]!.callee, "api");
  assert.equal(num(depsWithSelf[0]!.calls), 1);
});

test("§5.6 [fixture]: otel.logSummary and correlateLogs aggregate severities and attach log counts without duplicating spans", () => {
  // 1. logSummary (default SeverityNumber thresholds: WARN >= 13, ERROR >= 17)
  const logRows = db.run(logs.pipe(logSummary({ every: "1m" })).sortBy("bucket", "ServiceName"));
  assert.equal(logRows.length, 3);
  // 14:30 api: 1 INFO, 1 WARN -> total 2, error 0, warn 1
  assert.equal(logRows[0]!.ServiceName, "api");
  assert.equal(num(logRows[0]!.total_logs), 2);
  assert.equal(num(logRows[0]!.error_logs), 0);
  assert.equal(num(logRows[0]!.warn_logs), 1);
  // 14:30 db: 1 ERROR, 1 FATAL -> total 2, error 2, warn 0
  assert.equal(logRows[1]!.ServiceName, "db");
  assert.equal(num(logRows[1]!.total_logs), 2);
  assert.equal(num(logRows[1]!.error_logs), 2);
  assert.equal(num(logRows[1]!.warn_logs), 0);
  // 14:31 api: 1 INFO
  assert.equal(logRows[2]!.ServiceName, "api");
  assert.equal(num(logRows[2]!.total_logs), 1);

  // 2. correlateLogs by TraceId onto rootSpans (zero row explosion, 0 defaults)
  const byTrace = db.run(correlateLogs(traces.pipe(rootSpans()), logs).sortBy("TraceId"));
  assert.equal(byTrace.length, 2);
  assert.equal(byTrace[0]!.TraceId, "t1");
  assert.equal(num(byTrace[0]!.log_count), 1);
  assert.equal(num(byTrace[0]!.error_log_count), 0);
  assert.equal(byTrace[1]!.TraceId, "t2");
  assert.equal(num(byTrace[1]!.log_count), 3);
  assert.equal(num(byTrace[1]!.error_log_count), 2);
  assert.equal(num(byTrace[1]!.warn_log_count), 1);

  // 3. correlateLogs by (TraceId, SpanId) attaches exact per-span log counts with 0 for spans without logs
  const bySpan = db.run(correlateLogs(traces, logs, { bySpan: true }).sortBy("SpanId"));
  assert.equal(bySpan.length, 8);
  const bySpanId = Object.fromEntries(bySpan.map((r) => [r.SpanId!, r]));
  assert.equal(num(bySpanId["s1"]!.log_count), 0);
  assert.equal(num(bySpanId["s2"]!.log_count), 1);
  assert.equal(num(bySpanId["s6"]!.warn_log_count), 1);
  assert.equal(num(bySpanId["s7"]!.error_log_count), 2);
});

test("L1, L10, L11 [fixture]: every packs/otel transform expands to 100% pure core IR and passes loadPlan safe mode with zero allowFunctions", () => {
  const plans = [
    traces.pipe(rootSpans()).pipe(withDurationMs()).toIR(),
    traces.pipe(errorSpans()).toIR(),
    traces.pipe(slowSpans({ thresholdMs: 50, perService: 2, limit: 10 })).toIR(),
    traces.pipe(redMetrics({ every: "5m" })).toIR(),
    traces.groupBy("ServiceName").agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) })).toIR(),
    traces.pipe(sloSummary({ objective: 0.99, maxLatencyMs: 250 })).toIR(),
    traces.pipe(traceSummary()).toIR(),
    serviceDependencies(traces).toIR(),
    logs.pipe(logSummary({ every: "5m" })).toIR(),
    correlateLogs(traces, logs, { bySpan: true }).toIR(),
  ];

  for (const plan of plans) {
    const loaded = loadPlan(canonicalize(plan), { mode: "safe" });
    assert.equal(planHash(loaded), planHash(plan));
  }
});
