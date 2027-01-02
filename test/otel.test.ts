// Tests for `@chdf/chdf/packs/otel` (§3.2, §5.6; #49, decision 0114).
// Runs against embedded ClickHouse by default, and against live ClickHouse servers when
// `CHDF_ENGINE_URL` is set (26.8 baseline and latest).

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { canonicalize, ChdfError, loadPlan, parseSource, planHash, t, tableRef, toLocal, toSource, type ColType, type CountCol, type Frame, type LocalFrame, type TBool, type TFloat, type TInt, type TStr, type TTime } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  apdex,
  burnRateAlert,
  correlateLogs,
  counterRate,
  errorSpans,
  histogramQuantiles,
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

test("§5.6, L1 [fixture]: packs/otel rejects unknown/null options (#413), non-Frame arguments (#412), bad apdex expressions, and runs sloSummary({ by: [] }) on LocalFrame", () => {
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

  // 1. All 13 otel exports reject unknown/misspelled option keys with E-TYPE and spelling suggestions (#413)
  expectErr(() => traceRoles({ timestamp: "Timestamp" } as never), "E-TYPE", /time/);
  expectErr(() => logRoles({ timestamp: "Timestamp" } as never), "E-TYPE", /time/);
  expectErr(() => withDurationMs({ bogusOption: 1 } as never), "E-TYPE", /duration/);
  expectErr(() => rootSpans({ parent_span_id: "ParentSpanId" } as never), "E-TYPE", /parentSpanId/);
  expectErr(() => errorSpans({ error_code: "ERR" } as never), "E-TYPE", /errorCode/);
  expectErr(() => slowSpans({ thresholdMs: 100, bogusOption: 1 } as never), "E-TYPE", /thresholdMs/);
  expectErr(() => redMetrics({ every: "1m", bucket_as: "b" } as never), "E-TYPE", /bucketAs/);
  expectErr(() => apdex({ duration: traces.c.Duration, targetMs: 100, target_ms: 50 } as never), "E-TYPE", /targetMs/);
  expectErr(() => sloSummary({ max_latency_ms: 100 } as never), "E-TYPE", /maxLatencyMs/);
  expectErr(() => traceSummary({ trace_id: "TraceId" } as never), "E-TYPE", /traceId/);
  expectErr(() => serviceDependencies(traces, { include_self_calls: true } as never), "E-TYPE", /includeSelfCalls/);
  expectErr(() => logSummary({ severity_text: "SeverityText" } as never), "E-TYPE", /severityText/);
  expectErr(() => correlateLogs(traces, logs, { by_span: true } as never), "E-TYPE", /bySpan/);

  // Null options rejected cleanly across all 13 exports (zero raw TypeError)
  for (const call of [
    () => traceRoles(null as never),
    () => logRoles(null as never),
    () => withDurationMs(null as never),
    () => rootSpans(null as never),
    () => errorSpans(null as never),
    () => slowSpans(null as never),
    () => slowSpans(undefined as never),
    () => redMetrics(null as never),
    () => apdex(null as never),
    () => apdex(undefined as never),
    () => sloSummary(null as never),
    () => traceSummary(null as never),
    () => serviceDependencies(traces, null as never),
    () => logSummary(null as never),
    () => correlateLogs(traces, logs, null as never),
  ]) {
    expectErr(call, "E-TYPE");
  }

  // 2. Direct Frame-taking exports reject non-Frame args with E-TYPE (#412, decision 0190, decision 0228)
  const badFrames: unknown[] = [undefined, null, 123, "traces", {}, []];
  for (const bad of badFrames) {
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      expectErr(() => serviceDependencies(bad as never), "E-TYPE", /Frame/);
    }
    expectErr(() => serviceDependencies(bad as never, {}), "E-TYPE", /Frame/);
    expectErr(() => correlateLogs(bad as never, logs), "E-TYPE", /Frame/);
    if (bad !== undefined && !(typeof bad === "object" && bad !== null && !Array.isArray(bad))) {
      expectErr(() => correlateLogs(traces, bad as never), "E-TYPE", /Frame/);
    }
    expectErr(() => correlateLogs(traces, bad as never, {}), "E-TYPE", /Frame/);
  }

  // 3. All returned FrameFn closures (including curried serviceDependencies/correlateLogs) reject non-Frame args with E-TYPE (#412, decision 0190, decision 0228)
  const frameFns = [
    withDurationMs(),
    rootSpans(),
    errorSpans(),
    slowSpans({ thresholdMs: 50 }),
    redMetrics({ every: "1m" }),
    sloSummary({ objective: 0.99 }),
    traceSummary(),
    serviceDependencies(),
    serviceDependencies({}),
    logSummary({ every: "1m" }),
    correlateLogs(logs),
    correlateLogs(logs, {}),
  ];
  for (const fn of frameFns) {
    for (const bad of badFrames) {
      expectErr(() => (fn as (f: unknown) => unknown)(bad), "E-TYPE", /Frame/);
    }
  }

  // 4. apdex() validates duration expression, optional status expression, and errorCode string
  expectErr(() => apdex({ duration: "Duration" as never, targetMs: 100 }), "E-TYPE", /duration/);
  expectErr(() => apdex({ duration: null as never, targetMs: 100 }), "E-TYPE", /duration/);
  expectErr(() => apdex({ duration: traces.c.ServiceName as never, targetMs: 100 }), "E-TYPE", /numeric/);
  expectErr(() => apdex({ duration: traces.c.Duration, status: "StatusCode" as never, targetMs: 100 }), "E-TYPE", /status/);
  expectErr(() => apdex({ duration: traces.c.Duration, status: null as never, targetMs: 100 }), "E-TYPE", /status/);
  expectErr(() => apdex({ duration: traces.c.Duration, targetMs: 100, errorCode: 500 as never }), "E-TYPE", /errorCode/);

  // 5. sloSummary({ by: [] }) works cleanly on both ClickHouse Frame and LocalFrame
  const wholeRows = db.run(traces.pipe(sloSummary({ by: [], objective: 0.9 })));
  assert.equal(wholeRows.length, 1);
  assert.equal(num(wholeRows[0]!.total), 8);
  assert.equal(num(wholeRows[0]!.good), 5);

  const localSpans = fromRows(
    [
      { ServiceName: "api", Duration: 50_000_000n, StatusCode: "STATUS_CODE_OK" },
      { ServiceName: "api", Duration: 250_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    ],
    { columns: { ServiceName: t.String, Duration: t.Int64, StatusCode: t.String } },
  );
  const localSlo = toLocal(localSpans).pipe(sloSummary({ by: [], objective: 0.9 })).collect();
  assert.equal(localSlo.numRows, 1);
  assert.equal(localSlo.col("total").get(0), 2n);
  assert.equal(localSlo.col("good").get(0), 1n);
  assert.equal(localSlo.col("sli").get(0), 0.5);
});

test("§5.6, L8, L9, L11, L12 [fixture]: otel matches Error and STATUS_CODE_ERROR, filters SpanKind entry spans by default, exposes quantiles/approx, resolves roles, and attaches measure roles", () => {
  db.exec(`CREATE TABLE ${DB}.otel_rich_spans (
    ts DateTime64(9, 'UTC'),
    tid String,
    sid String,
    psid String,
    svc LowCardinality(String),
    SpanKind LowCardinality(String),
    dur Int64,
    StatusCode LowCardinality(String)
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.otel_rich_spans VALUES
    ('2026-10-05 10:00:00.000000000', 't1', 's1', '',   'api', 'Server',             100000000, 'STATUS_CODE_OK'),
    ('2026-10-05 10:00:10.000000000', 't2', 's2', '',   'api', 'SPAN_KIND_SERVER',   200000000, 'Error'),
    ('2026-10-05 10:00:20.000000000', 't3', 's3', '',   'api', 'SPAN_KIND_CONSUMER', 300000000, 'STATUS_CODE_ERROR'),
    ('2026-10-05 10:00:30.000000000', 't1', 's4', 's1', 'api', 'Client',             900000000, 'Error'),
    ('2026-10-05 10:00:40.000000000', 't5', 's5', '',   'api', 'Internal',           800000000, 'STATUS_CODE_OK')`);

  const richSpans = tableRef(DB, "otel_rich_spans", {
    ts: t.DateTime64(9, "UTC"),
    tid: t.String,
    sid: t.String,
    psid: t.String,
    svc: t.String,
    SpanKind: t.String,
    dur: t.Int64,
    StatusCode: t.String,
  }).withRoles(traceRoles({ time: "ts", traceId: "tid", spanId: "sid", duration: "dur" }));

  // 1. Default errorCode matches BOTH "STATUS_CODE_ERROR" and "Error"
  const errs = db.run(richSpans.pipe(errorSpans()).sortBy("sid"));
  assert.deepEqual(errs.map((r) => r.sid), ["s2", "s3", "s4"]);

  const apdexRows = db.run(
    richSpans
      .filter((r) => r.SpanKind.isIn(["Server", "SPAN_KIND_SERVER", "SPAN_KIND_CONSUMER"]))
      .agg((r) => ({ score: apdex({ duration: r.dur, targetMs: 150, status: r.StatusCode }) })),
  );
  // s1=100ms OK (satisfied=1), s2=Error (frustrated=0), s3=STATUS_CODE_ERROR (frustrated=0) -> 1/3
  closeTo(apdexRows[0]!.score, 1 / 3, 1e-6);

  // 2. redMetrics defaults SpanKind to entry spans (s1, s2, s3), skips Client/Internal, uses custom quantiles/approx + role time
  const qRedDefault = richSpans.pipe(
    redMetrics({
      by: ["svc"],
      duration: "dur",
      spanKindCol: "SpanKind",
      quantiles: [0.5, 0.9, 0.999],
      approx: true,
    }),
  );
  const compiledRed = qRedDefault.sql().sql;
  assert.match(compiledRed, /quantileOrNull\(/);
  assert.doesNotMatch(compiledRed, /quantileExactOrNull\(/);
  const loadedRed = loadPlan(canonicalize(qRedDefault.toIR()), { mode: "safe" });
  assert.equal(planHash(loadedRed), planHash(qRedDefault.toIR()));
  const redRows = db.run(qRedDefault);
  assert.equal(redRows.length, 1);
  assert.equal(num(redRows[0]!.requests), 3);
  assert.equal(num(redRows[0]!.errors), 2);
  closeTo(redRows[0]!.error_rate, 2 / 3);
  assert.ok("p50_ms" in redRows[0]! && "p90_ms" in redRows[0]! && "p99_9_ms" in redRows[0]!);

  // SpanKind: "all" includes Client and Internal
  const redAllRows = db.run(richSpans.pipe(redMetrics({ by: ["svc"], duration: "dur", spanKind: "all" })));
  assert.equal(num(redAllRows[0]!.requests), 5);
  assert.equal(num(redAllRows[0]!.errors), 3);

  // 3. sloSummary respects entry SpanKind default, multi-errorCode, optional quantiles, and spanKind: "all"
  const qSloEntry = richSpans.pipe(
    sloSummary({ by: ["svc"], duration: "dur", objective: 0.99, quantiles: [0.5, 0.95], approx: true }),
  );
  const sloEntry = db.run(qSloEntry);
  assert.equal(num(sloEntry[0]!.total), 3);
  assert.equal(num(sloEntry[0]!.good), 1);
  assert.equal(num(sloEntry[0]!.bad), 2);
  closeTo(sloEntry[0]!.sli, 1 / 3);
  assert.ok("p50_ms" in sloEntry[0]! && "p95_ms" in sloEntry[0]!);

  const sloAll = db.run(richSpans.pipe(sloSummary({ by: ["svc"], duration: "dur", spanKind: "all" })));
  assert.equal(num(sloAll[0]!.total), 5);
  assert.equal(num(sloAll[0]!.good), 2);

  // 4. Role-defaulted traceId/spanId/time on traceSummary + serviceDependencies quantiles/approx
  const trRows = db.run(richSpans.pipe(traceSummary({ service: "svc", duration: "dur" })).sortBy("tid"));
  assert.equal(trRows.length, 4);
  const t2 = trRows.find((r) => r.tid === "t2")!;
  assert.equal(boolVal(t2.has_error), true);
  assert.equal(num(t2.error_spans), 1);

  const depRows = db.run(
    serviceDependencies(richSpans, { parentSpanId: "psid", service: "svc", duration: "dur", includeSelfCalls: true, quantiles: [0.5, 0.95], approx: true }),
  );
  assert.equal(depRows.length, 1);
  assert.equal(num(depRows[0]!.errors), 1);
  assert.ok("p50_ms" in depRows[0]! && "p95_ms" in depRows[0]!);

  // 5. Measure roles prevent summing/averaging percentiles, ratios, rates, and burn_rate (L12)
  assert.throws(() => qRedDefault.agg((r) => ({ bad: r.p90_ms!.sum() })).sql(), /E-ROLE/);
  assert.throws(() => qRedDefault.agg((r) => ({ bad: r.error_rate!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qRedDefault.agg((r) => ({ bad: r.rps!.sum() })).sql(), /E-ROLE/);
  assert.throws(() => qSloEntry.agg((r) => ({ bad: r.sli!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => qSloEntry.agg((r) => ({ bad: r.burn_rate!.sum() })).sql(), /E-ROLE/);
  assert.throws(() => qSloEntry.agg((r) => ({ bad: r.p95_ms!.mean() })).sql(), /E-ROLE/);
  assert.throws(() => richSpans.pipe(withDurationMs({ duration: "dur" })).agg((r) => ({ bad: r.duration_ms!.sum() })).sql(), /E-ROLE/);

  // 6. Invalid options fail cleanly with E-TYPE / E-NAME
  assert.throws(() => richSpans.pipe(redMetrics({ by: ["svc"], duration: "dur", quantiles: [] })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => richSpans.pipe(redMetrics({ by: ["svc"], duration: "dur", spanKind: [] })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => richSpans.pipe(redMetrics({ by: ["svc"], duration: "dur", spanKindCol: "MissingKind" })), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
});

test("§5.6 [fixture]: otel durationUnit aliases, conflict E-TYPE, and static output schemas enforce compile-time E-NAME (#459)", () => {
  type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  type SchemaOf<F> = F extends Frame<infer S> ? S : never;
  const assertType = <_T extends true>(): void => {};

  const spansTbl = tableRef(DB, "otel_static_spans", {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanKind: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  });
  const logsTbl = tableRef(DB, "otel_static_logs", {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ServiceName: t.String,
    SeverityText: t.String,
    SeverityNumber: t.Int32,
  });

  // durationUnit alias matches unit across withDurationMs and apdex, and passing both fails with E-TYPE
  assert.equal(
    planHash(spansTbl.pipe(withDurationMs({ durationUnit: "us" })).toIR()),
    planHash(spansTbl.pipe(withDurationMs({ unit: "us" })).toIR()),
  );
  assert.throws(
    () => spansTbl.pipe(withDurationMs({ durationUnit: "us", unit: "us" } as never)),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  const apdexCanon = spansTbl.groupBy("ServiceName").agg((r) => ({ s: apdex({ duration: r.Duration, targetMs: 100, durationUnit: "us" }) })).sql().sql;
  const apdexAlias = spansTbl.groupBy("ServiceName").agg((r) => ({ s: apdex({ duration: r.Duration, targetMs: 100, unit: "us" }) })).sql().sql;
  assert.equal(apdexCanon, apdexAlias);
  assert.throws(
    () => spansTbl.groupBy("ServiceName").agg((r) => ({ s: apdex({ duration: r.Duration, targetMs: 100, durationUnit: "ns", unit: "ns" } as never) })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // Static output schemas preserve types and fail compile-time E-NAME on absent columns
  const durF = spansTbl.pipe(withDurationMs());
  type DurS = SchemaOf<typeof durF>;
  assertType<Exact<DurS["ServiceName"], ColType<TStr, false>>>();
  assertType<Exact<DurS["duration_ms"], ColType<TFloat, true>>>();

  const redF = spansTbl.pipe(redMetrics({ every: "5m", quantiles: [0.5, 0.99] }));
  type RedS = SchemaOf<typeof redF>;
  assertType<Exact<RedS["bucket"], ColType<TTime, false>>>();
  assertType<Exact<RedS["ServiceName"], ColType<TStr, false>>>();
  assertType<Exact<RedS["requests"], CountCol>>();
  assertType<Exact<RedS["rps"], ColType<TFloat, false>>>();
  assertType<Exact<RedS["p50_ms"], ColType<TFloat, true>>>();
  assertType<Exact<RedS["p99_ms"], ColType<TFloat, true>>>();
  // @ts-expect-error p95_ms was not requested in quantiles: [0.5, 0.99]
  const _badRed = (): unknown => redF.c.p95_ms;
  assert.equal(typeof _badRed, "function");

  const sloF = spansTbl.pipe(sloSummary({ maxLatencyMs: 100, quantiles: [0.95] }));
  type SloS = SchemaOf<typeof sloF>;
  assertType<Exact<SloS["sli"], ColType<TFloat, false>>>();
  assertType<Exact<SloS["burn_rate"], ColType<TFloat, false>>>();
  assertType<Exact<SloS["p95_ms"], ColType<TFloat, true>>>();

  const trF = spansTbl.pipe(traceSummary());
  type TrS = SchemaOf<typeof trF>;
  assertType<Exact<TrS["TraceId"], ColType<TStr, false>>>();
  assertType<Exact<TrS["span_count"], CountCol>>();
  assertType<Exact<TrS["services"], CountCol>>();
  assertType<Exact<TrS["has_error"], ColType<TBool, false>>>();

  const depF = serviceDependencies(spansTbl, { quantiles: [0.5, 0.99] });
  type DepS = SchemaOf<typeof depF>;
  assertType<Exact<DepS["caller"], ColType<TStr, false>>>();
  assertType<Exact<DepS["callee"], ColType<TStr, false>>>();
  assertType<Exact<DepS["p99_ms"], ColType<TFloat, true>>>();

  const logF = logsTbl.pipe(logSummary({ bucketAs: "minute" }));
  type LogS = SchemaOf<typeof logF>;
  assertType<Exact<LogS["minute"], ColType<TTime, false>>>();
  assertType<Exact<LogS["total_logs"], CountCol>>();

  const corrF = correlateLogs(spansTbl, logsTbl);
  type CorrS = SchemaOf<typeof corrF>;
  assertType<Exact<CorrS["ServiceName"], ColType<TStr, false>>>();
  assertType<Exact<CorrS["log_count"], ColType<TInt<64, false>, false>>>();
  // @ts-expect-error absent column rejected on CorrelateLogsSchema
  const _badCorr = (): unknown => corrF.c.missing_log_col;
  assert.equal(typeof _badCorr, "function");
});

test("§5.6, L9, L11 [fixture]: #537 otel.traceSummary deterministically selects earliest root span via argMin on ClickHouse and LocalFrame", () => {
  const qTrace = traces.pipe(traceSummary()).sortBy("TraceId");
  assert.match(qTrace.sql().sql, /argMinOrNull\(/, "otel.traceSummary must lower root selection via argMinOrNull");
  assert.equal(planHash(loadPlan(canonicalize(qTrace.toIR()), { mode: "safe" })), planHash(qTrace.toIR()));
  const rows = db.run(qTrace);
  assert.equal(rows[0]!.TraceId, "t1");
  assert.equal(rows[0]!.root_service, "gateway");
  assert.equal(rows[0]!.root_span_name, "GET /orders");
  assert.equal(rows[1]!.TraceId, "t2");
  assert.equal(rows[1]!.root_service, "gateway");
  assert.equal(rows[1]!.root_span_name, "POST /orders");

  // Multi-root & orphan-trace tie-break via argMin on LocalFrame
  const localSpans = toLocal(
    fromRows([
      { Timestamp: new Date("2026-10-05T10:00:01Z"), TraceId: "m1", SpanId: "s1", ParentSpanId: "", ServiceName: "z-edge", SpanName: "POST /entry", Duration: 100_000_000n, StatusCode: "STATUS_CODE_OK" },
      { Timestamp: new Date("2026-10-05T10:00:05Z"), TraceId: "m1", SpanId: "s2", ParentSpanId: "", ServiceName: "a-late", SpanName: "GET /late", Duration: 100_000_000n, StatusCode: "STATUS_CODE_OK" },
      { Timestamp: new Date("2026-10-05T10:00:00Z"), TraceId: "m1", SpanId: "s3", ParentSpanId: "s1", ServiceName: "a-child", SpanName: "SELECT 1", Duration: 50_000_000n, StatusCode: "STATUS_CODE_OK" },
      { Timestamp: new Date("2026-10-05T10:00:02Z"), TraceId: "m2", SpanId: "s4", ParentSpanId: "missing", ServiceName: "z-first", SpanName: "rpc.call", Duration: 50_000_000n, StatusCode: "STATUS_CODE_OK" },
      { Timestamp: new Date("2026-10-05T10:00:04Z"), TraceId: "m2", SpanId: "s5", ParentSpanId: "missing", ServiceName: "a-second", SpanName: "rpc.next", Duration: 50_000_000n, StatusCode: "STATUS_CODE_OK" },
    ]),
  );
  const locRows = [...localSpans.pipe(traceSummary()).sortBy("TraceId").collect()] as readonly Record<string, unknown>[];
  assert.equal(locRows[0]!["root_service"], "z-edge", "earliest root wins over later root and earlier child");
  assert.equal(locRows[0]!["root_span_name"], "POST /entry");
  assert.equal(locRows[1]!["root_service"], "z-first", "earliest span wins when trace has no root span");
  assert.equal(locRows[1]!["root_span_name"], "rpc.call");
});

test("§5.6, L9, L11, L12 [fixture]: (decision 0190, #573) otel curried serviceDependencies, uniform on alias, and slowSpans qualify parity", () => {
  // 1. Curried serviceDependencies(opts?) matches direct serviceDependencies(traces, opts?) on ClickHouse and LocalFrame
  const direct = serviceDependencies(traces);
  const piped = traces.pipe(serviceDependencies());
  assert.equal(planHash(piped.toIR()), planHash(direct.toIR()));
  const savedFn = serviceDependencies({ quantiles: [0.5, 0.99] });
  const pipedOpts = traces.pipe(savedFn);
  assert.equal(planHash(pipedOpts.toIR()), planHash(serviceDependencies(traces, { quantiles: [0.5, 0.99] }).toIR()));
  assert.deepEqual(db.run(piped), db.run(direct));
  assert.deepEqual(db.run(pipedOpts), db.run(serviceDependencies(traces, { quantiles: [0.5, 0.99] })));

  // Eager unknown-option validation on curried serviceDependencies
  assert.throws(
    () => serviceDependencies({ unknownOpt: true } as never),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // LocalFrame parity for curried serviceDependencies
  const localSpans = toLocal(
    fromRows([
      { Timestamp: new Date("2026-10-05T10:00:00Z"), TraceId: "t1", SpanId: "s1", ParentSpanId: "", ServiceName: "gateway", SpanName: "GET /", Duration: 80_000_000n, StatusCode: "STATUS_CODE_OK" },
      { Timestamp: new Date("2026-10-05T10:00:00.010Z"), TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "payments", SpanName: "POST /pay", Duration: 40_000_000n, StatusCode: "STATUS_CODE_OK" },
      { Timestamp: new Date("2026-10-05T10:00:01Z"), TraceId: "t2", SpanId: "s3", ParentSpanId: "", ServiceName: "gateway", SpanName: "GET /", Duration: 120_000_000n, StatusCode: "STATUS_CODE_ERROR" },
      { Timestamp: new Date("2026-10-05T10:00:01.010Z"), TraceId: "t2", SpanId: "s4", ParentSpanId: "s3", ServiceName: "payments", SpanName: "POST /pay", Duration: 90_000_000n, StatusCode: "STATUS_CODE_ERROR" },
    ]),
  );
  const locPiped = [...localSpans.pipe(serviceDependencies()).collect()] as readonly Record<string, unknown>[];
  assert.equal(locPiped.length, 1);
  assert.equal(locPiped[0]!["caller"], "gateway");
  assert.equal(locPiped[0]!["callee"], "payments");
  assert.equal(Number(locPiped[0]!["calls"]), 2);
  assert.equal(Number(locPiped[0]!["errors"]), 1);

  // 2. Uniform `on` time-column alias matches `time` and rejects simultaneous `on` + `time`
  assert.deepEqual(traceRoles({ on: "ts" }), traceRoles({ time: "ts" }));
  assert.deepEqual(logRoles({ on: "ts" }), logRoles({ time: "ts" }));
  assert.equal(
    planHash(traces.pipe(redMetrics({ on: "Timestamp", every: "1m", by: ["ServiceName"] })).toIR()),
    planHash(traces.pipe(redMetrics({ time: "Timestamp", every: "1m", by: ["ServiceName"] })).toIR()),
  );
  assert.equal(
    planHash(traces.pipe(traceSummary({ on: "Timestamp" })).toIR()),
    planHash(traces.pipe(traceSummary({ time: "Timestamp" })).toIR()),
  );
  assert.equal(
    planHash(logs.pipe(logSummary({ on: "Timestamp", every: "1m" })).toIR()),
    planHash(logs.pipe(logSummary({ time: "Timestamp", every: "1m" })).toIR()),
  );
  for (const call of [
    () => traceRoles({ on: "Timestamp", time: "Timestamp" } as never),
    () => logRoles({ on: "Timestamp", time: "Timestamp" } as never),
    () => redMetrics({ on: "Timestamp", time: "Timestamp" } as never),
    () => traceSummary({ on: "Timestamp", time: "Timestamp" } as never),
    () => logSummary({ on: "Timestamp", time: "Timestamp" } as never),
  ]) {
    assert.throws(call, (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }

  // 3. slowSpans per-service limit lowers via qualify(rowNumber) cleanly on ClickHouse and LocalFrame
  const qSlow = traces.withRoles(traceRoles()).pipe(slowSpans({ thresholdMs: 1, perService: 1 })).sortBy("ServiceName");
  assert.equal(planHash(loadPlan(canonicalize(qSlow.toIR()), { mode: "safe" })), planHash(qSlow.toIR()));
  const slowRows = db.run(qSlow);
  assert.ok(slowRows.length >= 1);
  const locSlow = [...localSpans.withRoles(traceRoles()).pipe(slowSpans({ thresholdMs: 1, perService: 1 })).sortBy("ServiceName").collect()] as readonly Record<string, unknown>[];
  assert.equal(locSlow.length, 2);
  assert.equal(locSlow[0]!["ServiceName"], "gateway");
  assert.equal(Number(locSlow[0]!["duration_ms"]), 120);
  assert.equal(locSlow[1]!["ServiceName"], "payments");
  assert.equal(Number(locSlow[1]!["duration_ms"]), 90);
});

test("S4 [fixture]: (#618) otel.apdex returns null instead of NaN on empty input across ClickHouse and LocalFrame", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.otel_empty_618`);
  db.exec(`CREATE TABLE ${DB}.otel_empty_618 (
    ServiceName LowCardinality(String),
    Duration Int64,
    StatusCode LowCardinality(String)
  ) ENGINE = Memory`);

  const emptyRef = tableRef(DB, "otel_empty_618", {
    ServiceName: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
  });

  // 1. Ungrouped apdex on empty ClickHouse table returns [{ score: null }] (not NaN)
  const emptyAgg = emptyRef.agg((r) => ({
    score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }),
  }));
  const chEmptyRows = db.run(emptyAgg);
  assert.equal(chEmptyRows.length, 1);
  assert.equal(chEmptyRows[0]!.score, null, `expected null on empty ClickHouse table, got ${String(chEmptyRows[0]!.score)}`);

  // Filtered-to-empty non-empty table also returns [{ score: null }]
  const chFilteredEmpty = db.run(
    traces
      .filter((r) => r.Duration.lt(0))
      .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) })),
  );
  assert.equal(chFilteredEmpty.length, 1);
  assert.equal(chFilteredEmpty[0]!.score, null);

  // Grouped apdex on empty ClickHouse table returns 0 rows
  const chEmptyGrouped = db.run(
    emptyRef
      .groupBy("ServiceName")
      .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) })),
  );
  assert.equal(chEmptyGrouped.length, 0);

  // 2. LocalFrame parity: empty input returns null (never NaN), non-empty matches exact Apdex scores
  const emptyLocal = toLocal(
    fromRows([], {
      columns: { ServiceName: t.String, Duration: t.Int64, StatusCode: t.String },
    }),
  );
  const localEmptyRes = emptyLocal
    .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) }))
    .collect();
  assert.equal(localEmptyRes.numRows, 1);
  assert.equal(localEmptyRes.col("score").get(0), null);

  const nonEmptyLocal = toLocal(
    fromRows(
      [
        { ServiceName: "api", Duration: 50_000_000n, StatusCode: "STATUS_CODE_OK" },
        { ServiceName: "api", Duration: 200_000_000n, StatusCode: "STATUS_CODE_OK" },
        { ServiceName: "api", Duration: 600_000_000n, StatusCode: "STATUS_CODE_ERROR" },
      ],
      { columns: { ServiceName: t.String, Duration: t.Int64, StatusCode: t.String } },
    ),
  );
  const localFilteredEmpty = nonEmptyLocal
    .filter((r) => r.Duration.lt(0))
    .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) }))
    .collect();
  assert.equal(localFilteredEmpty.numRows, 1);
  assert.equal(localFilteredEmpty.col("score").get(0), null);

  const localScore = nonEmptyLocal
    .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) }))
    .collect()
    .col("score")
    .get(0);
  // 1 satisfied (50ms OK) + 0.5 * 1 tolerated (200ms OK) + 0 frustrated (600ms ERR) = 1.5 / 3 = 0.5
  assert.equal(localScore, 0.5);

  // 3. IR safe-mode and canonical source round-trip preserve planHash
  const ir = emptyAgg.toIR();
  assert.equal(planHash(loadPlan(canonicalize(ir), { mode: "safe" })), planHash(ir));
  assert.equal(planHash(parseSource(toSource(ir), { mode: "safe" })), planHash(ir));
});

test("§5.6, L1, L10 [fixture]: dual-mode otel transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", () => {
  const roled = traces.withRoles(traceRoles());

  const tracePairs = [
    [withDurationMs(roled), roled.pipe(withDurationMs())],
    [withDurationMs(roled, { as: "dur_ms" }), roled.pipe(withDurationMs({ as: "dur_ms" }))],
    [rootSpans(roled), roled.pipe(rootSpans())],
    [rootSpans(roled, { parentSpanId: "ParentSpanId" }), roled.pipe(rootSpans({ parentSpanId: "ParentSpanId" }))],
    [errorSpans(roled), roled.pipe(errorSpans())],
    [errorSpans(roled, { errorCode: "STATUS_CODE_ERROR" }), roled.pipe(errorSpans({ errorCode: "STATUS_CODE_ERROR" }))],
    [slowSpans(roled, { thresholdMs: 50, limit: 3 }), roled.pipe(slowSpans({ thresholdMs: 50, limit: 3 }))],
    [redMetrics(roled), roled.pipe(redMetrics())],
    [redMetrics(roled, { every: "1m" }), roled.pipe(redMetrics({ every: "1m" }))],
    [sloSummary(roled), roled.pipe(sloSummary())],
    [sloSummary(roled, { objective: 0.9, maxLatencyMs: 100 }), roled.pipe(sloSummary({ objective: 0.9, maxLatencyMs: 100 }))],
    [traceSummary(roled), roled.pipe(traceSummary())],
    [serviceDependencies(roled), roled.pipe(serviceDependencies())],
    [serviceDependencies(roled, { includeSelfCalls: true }), roled.pipe(serviceDependencies({ includeSelfCalls: true }))],
    [logSummary(logs), logs.pipe(logSummary())],
    [logSummary(logs, { every: "1m" }), logs.pipe(logSummary({ every: "1m" }))],
  ] as const;

  for (const [direct, piped] of tracePairs) {
    assert.deepEqual(direct.sql(), piped.sql());
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across all 9 transforms
  const locTraces = toLocal(
    fromRows(
      [
        { Timestamp: "2026-10-05T14:30:05.000000000Z", TraceId: "t1", SpanId: "s1", ParentSpanId: "", ServiceName: "gw", SpanName: "GET", Duration: 120_000_000n, StatusCode: "STATUS_CODE_OK" },
        { Timestamp: "2026-10-05T14:30:05.010000000Z", TraceId: "t1", SpanId: "s2", ParentSpanId: "s1", ServiceName: "api", SpanName: "list", Duration: 80_000_000n, StatusCode: "STATUS_CODE_ERROR" },
      ],
      {
        columns: {
          Timestamp: t.DateTime64(9, "UTC"),
          TraceId: t.String,
          SpanId: t.String,
          ParentSpanId: t.String,
          ServiceName: t.String,
          SpanName: t.String,
          Duration: t.Int64,
          StatusCode: t.String,
        },
      },
    ),
  ).withRoles(traceRoles());

  const locLogs = toLocal(
    fromRows(
      [
        { Timestamp: "2026-10-05T14:30:05.015000000Z", TraceId: "t1", SpanId: "s2", ServiceName: "api", SeverityText: "ERROR", SeverityNumber: 17, Body: "boom" },
      ],
      {
        columns: {
          Timestamp: t.DateTime64(9, "UTC"),
          TraceId: t.String,
          SpanId: t.String,
          ServiceName: t.String,
          SeverityText: t.String,
          SeverityNumber: t.Int32,
          Body: t.String,
        },
      },
    ),
  );

  const lDur: LocalFrame<any> = withDurationMs(locTraces);
  const lRoot: LocalFrame<any> = rootSpans(locTraces);
  const lErr: LocalFrame<any> = errorSpans(locTraces);
  const lSlow: LocalFrame<any> = slowSpans(locTraces, { thresholdMs: 50 });
  const lRed: LocalFrame<any> = redMetrics(locTraces, { every: "1m" });
  const lSlo: LocalFrame<any> = sloSummary(locTraces, { objective: 0.9, maxLatencyMs: 100 });
  const lTrace: LocalFrame<any> = traceSummary(locTraces);
  const lDeps: LocalFrame<any> = serviceDependencies(locTraces);
  const lLog: LocalFrame<any> = logSummary(locLogs);

  assert.deepEqual(lDur.collect().toObjects(), locTraces.pipe(withDurationMs()).collect().toObjects());
  assert.deepEqual(lRoot.collect().toObjects(), locTraces.pipe(rootSpans()).collect().toObjects());
  assert.deepEqual(lErr.collect().toObjects(), locTraces.pipe(errorSpans()).collect().toObjects());
  assert.deepEqual(lSlow.collect().toObjects(), locTraces.pipe(slowSpans({ thresholdMs: 50 })).collect().toObjects());
  assert.deepEqual(lRed.sortBy("ServiceName").collect().toObjects(), locTraces.pipe(redMetrics({ every: "1m" })).sortBy("ServiceName").collect().toObjects());
  assert.deepEqual(lSlo.sortBy("ServiceName").collect().toObjects(), locTraces.pipe(sloSummary({ objective: 0.9, maxLatencyMs: 100 })).sortBy("ServiceName").collect().toObjects());
  assert.deepEqual(lTrace.collect().toObjects(), locTraces.pipe(traceSummary()).collect().toObjects());
  assert.deepEqual(lDeps.collect().toObjects(), locTraces.pipe(serviceDependencies()).collect().toObjects());
  assert.deepEqual(lLog.collect().toObjects(), locLogs.pipe(logSummary()).collect().toObjects());

  // Invalid arguments reject cleanly with E-TYPE
  for (const fn of [withDurationMs, rootSpans, errorSpans, slowSpans, redMetrics, sloSummary, traceSummary, serviceDependencies, logSummary] as const) {
    assert.throws(() => (fn as (...a: unknown[]) => unknown)(42, {}), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fn as (...a: unknown[]) => unknown)(roled, { bogus: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
    assert.throws(() => (fn as (...a: unknown[]) => unknown)(roled, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }
  assert.throws(() => (slowSpans as (...a: unknown[]) => unknown)(roled), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("§5.6, §5.7, S15, L9, L11 [fixture]: (#669, decision 0223) otel sloSummary/apdex treat NULL StatusCode as non-error (H-36), redMetrics/logSummary route every: 1d through floorExpr on unzoned DateTime64(9) (M-27), and correlateLogs preserves LocalFrame types (H-37)", () => {
  // 1. H-36: Nullable(String) StatusCode with NULL spans must be treated as non-error (matching redMetrics & errorSpans)
  db.exec(`DROP TABLE IF EXISTS ${DB}.otel_null_status`);
  db.exec(`CREATE TABLE ${DB}.otel_null_status (
    Timestamp DateTime64(9),
    TraceId String,
    SpanId String,
    ServiceName String,
    SpanKind String,
    Duration Int64,
    StatusCode Nullable(String)
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.otel_null_status VALUES
    ('2026-01-10 00:05:00.000000000', 't1', 's1', 'api', 'SPAN_KIND_SERVER',  50000000, NULL),
    ('2026-01-10 01:10:00.000000000', 't2', 's2', 'api', 'SPAN_KIND_SERVER', 200000000, NULL),
    ('2026-01-10 02:15:00.000000000', 't3', 's3', 'api', 'SPAN_KIND_SERVER',  40000000, 'STATUS_CODE_OK'),
    ('2026-01-10 03:20:00.000000000', 't4', 's4', 'api', 'SPAN_KIND_SERVER',  30000000, 'STATUS_CODE_ERROR'),
    ('2026-01-11 00:01:00.000000000', 't5', 's5', 'api', 'SPAN_KIND_SERVER',  60000000, 'Error')
  `);
  db.exec(`DROP TABLE IF EXISTS ${DB}.otel_unzoned_logs`);
  db.exec(`CREATE TABLE ${DB}.otel_unzoned_logs (
    Timestamp DateTime64(9),
    TraceId String,
    SpanId String,
    ServiceName String,
    SeverityNumber Int32
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.otel_unzoned_logs VALUES
    ('2026-01-10 00:05:00.000000000', 't1', 's1', 'api', 9),
    ('2026-01-10 12:00:00.000000000', 't1', 's1', 'api', 17),
    ('2026-01-11 08:00:00.000000000', 't5', 's5', 'api', 13)
  `);

  const nullTbl = tableRef(DB, "otel_null_status", {
    Timestamp: t.DateTime64(9),
    TraceId: t.String,
    SpanId: t.String,
    ServiceName: t.String,
    SpanKind: t.String,
    Duration: t.Int64,
    StatusCode: t.Nullable(t.String),
  });
  const unzonedLogs = tableRef(DB, "otel_unzoned_logs", {
    Timestamp: t.DateTime64(9),
    TraceId: t.String,
    SpanId: t.String,
    ServiceName: t.String,
    SeverityNumber: t.Int32,
  });

  // 5 spans total: 2 NULL status (50ms, 200ms), 1 OK (40ms), 2 errors (30ms, 60ms) -> 3 non-error, 2 error
  const sloNoLat = db.run(nullTbl.pipe(sloSummary({ objective: 0.9 })));
  assert.equal(sloNoLat.length, 1);
  assert.equal(num(sloNoLat[0]!.total), 5);
  assert.equal(num(sloNoLat[0]!.good), 3, "NULL StatusCode spans must count as good, matching redMetrics/errorSpans");
  assert.equal(num(sloNoLat[0]!.bad), 2);
  closeTo(sloNoLat[0]!.sli, 0.6);

  // With maxLatencyMs: 100 -> s1 (50ms, NULL) + s3 (40ms, OK) = 2 good; s2 (200ms, NULL) + s4/s5 (errors) = 3 bad
  const sloWithLat = db.run(nullTbl.pipe(sloSummary({ objective: 0.9, maxLatencyMs: 100 })));
  assert.equal(num(sloWithLat[0]!.good), 2);
  assert.equal(num(sloWithLat[0]!.bad), 3);

  // Apdex targetMs=100: s1 (50ms, NULL) satisfied, s2 (200ms, NULL) tolerated (<=400ms), s3 (40ms, OK) satisfied, s4/s5 error -> (2 + 0.5*1)/5 = 0.5
  const apdexRows = db.run(
    nullTbl.groupBy("ServiceName").agg((r) => ({
      score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }),
    })),
  );
  closeTo(apdexRows[0]!.score, 0.5);

  // Parity with LocalFrame
  const locNull = toLocal(
    fromRows(
      [
        { Timestamp: "2026-01-10T00:05:00.000000000Z", TraceId: "t1", SpanId: "s1", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", Duration: 50_000_000n, StatusCode: null },
        { Timestamp: "2026-01-10T01:10:00.000000000Z", TraceId: "t2", SpanId: "s2", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", Duration: 200_000_000n, StatusCode: null },
        { Timestamp: "2026-01-10T02:15:00.000000000Z", TraceId: "t3", SpanId: "s3", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", Duration: 40_000_000n, StatusCode: "STATUS_CODE_OK" },
        { Timestamp: "2026-01-10T03:20:00.000000000Z", TraceId: "t4", SpanId: "s4", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", Duration: 30_000_000n, StatusCode: "STATUS_CODE_ERROR" },
        { Timestamp: "2026-01-11T00:01:00.000000000Z", TraceId: "t5", SpanId: "s5", ServiceName: "api", SpanKind: "SPAN_KIND_SERVER", Duration: 60_000_000n, StatusCode: "Error" },
      ],
      {
        columns: {
          Timestamp: t.DateTime64(9),
          TraceId: t.String,
          SpanId: t.String,
          ServiceName: t.String,
          SpanKind: t.String,
          Duration: t.Int64,
          StatusCode: t.Nullable(t.String),
        },
      },
    ),
  );
  const locSlo = sloSummary(locNull, { objective: 0.9 }).collect().toObjects();
  assert.equal(locSlo[0]!.good, 3n);
  assert.equal(locSlo[0]!.bad, 2n);
  closeTo(String(locSlo[0]!.sli), 0.6);
  const locSloLat = sloSummary(locNull, { objective: 0.9, maxLatencyMs: 100 }).collect().toObjects();
  assert.equal(locSloLat[0]!.good, 2n);
  assert.equal(locSloLat[0]!.bad, 3n);
  const locApdex = locNull
    .groupBy("ServiceName")
    .agg((r) => ({ score: apdex({ duration: r.Duration, status: r.StatusCode, targetMs: 100 }) }))
    .collect()
    .toObjects();
  closeTo(String(locApdex[0]!.score), 0.5);

  // 2. M-27: redMetrics({ every: "1d" }) and logSummary({ every: "1d" }) work cleanly on unzoned DateTime64(9) via floorExpr()
  const redDaily = db.run(nullTbl.pipe(redMetrics({ every: "1d" })).sortBy("bucket"));
  assert.equal(redDaily.length, 2);
  assert.equal(num(redDaily[0]!.requests), 4);
  assert.equal(num(redDaily[0]!.errors), 1);
  assert.equal(num(redDaily[1]!.requests), 1);
  assert.equal(num(redDaily[1]!.errors), 1);

  const locRedDaily = redMetrics(locNull, { every: "1d" }).sortBy("bucket").collect().toObjects();
  assert.equal(locRedDaily.length, 2);
  assert.equal(locRedDaily[0]!.requests, 4n);
  assert.equal(locRedDaily[0]!.errors, 1n);
  assert.equal(locRedDaily[1]!.requests, 1n);
  assert.equal(locRedDaily[1]!.errors, 1n);

  const logDaily = db.run(unzonedLogs.pipe(logSummary({ every: "1d" })).sortBy("bucket"));
  assert.equal(logDaily.length, 2);
  assert.equal(num(logDaily[0]!.total_logs), 2);
  assert.equal(num(logDaily[0]!.error_logs), 1);
  assert.equal(num(logDaily[1]!.total_logs), 1);
  assert.equal(num(logDaily[1]!.warn_logs), 1);

  const locUnzonedLogs = toLocal(
    fromRows(
      [
        { Timestamp: "2026-01-10T00:05:00.000000000Z", TraceId: "t1", SpanId: "s1", ServiceName: "api", SeverityNumber: 9 },
        { Timestamp: "2026-01-10T12:00:00.000000000Z", TraceId: "t1", SpanId: "s1", ServiceName: "api", SeverityNumber: 17 },
        { Timestamp: "2026-01-11T08:00:00.000000000Z", TraceId: "t5", SpanId: "s5", ServiceName: "api", SeverityNumber: 13 },
      ],
      {
        columns: {
          Timestamp: t.DateTime64(9),
          TraceId: t.String,
          SpanId: t.String,
          ServiceName: t.String,
          SeverityNumber: t.Int32,
        },
      },
    ),
  );
  const locLogDaily = logSummary(locUnzonedLogs, { every: "1d" }).sortBy("bucket").collect().toObjects();
  assert.equal(locLogDaily.length, 2);
  assert.equal(locLogDaily[0]!.total_logs, 2n);
  assert.equal(locLogDaily[0]!.error_logs, 1n);
  assert.equal(locLogDaily[1]!.total_logs, 1n);
  assert.equal(locLogDaily[1]!.warn_logs, 1n);

  // Non-positive every rejected eagerly with E-TYPE
  assert.throws(() => redMetrics({ every: "0s" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => logSummary({ every: "0s" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 3. H-37: correlateLogs accepts LocalFrame pairs cleanly and preserves LocalFrame<CorrelateLogsSchema<...>>
  const locCorr = correlateLogs(locNull, locUnzonedLogs);
  type LocCorrFrame = typeof locCorr;
  type LocCorrSchema = LocCorrFrame extends LocalFrame<infer S> ? S : never;
  const _checkLocCorrType: LocalFrame<LocCorrSchema> = locCorr;
  void _checkLocCorrType;
  const locCorrRows = locCorr.sortBy("SpanId").collect().toObjects();
  assert.equal(locCorrRows.length, 5);
  assert.equal(locCorrRows[0]!.log_count, 2n);
  assert.equal(locCorrRows[0]!.error_log_count, 1n);
  assert.equal(locCorrRows[4]!.warn_log_count, 1n);

  // @ts-expect-error cannot mix server Frame spans with LocalFrame logs
  const _badCorrMix1 = (): unknown => correlateLogs(nullTbl, locUnzonedLogs);
  // @ts-expect-error cannot mix LocalFrame spans with server Frame logs
  const _badCorrMix2 = (): unknown => correlateLogs(locNull, unzonedLogs);
  assert.equal(typeof _badCorrMix1, "function");
  assert.equal(typeof _badCorrMix2, "function");
});

test("§5.6, L1, L10 [fixture]: (#676, decision 0228) otel.correlateLogs supports curried spans.pipe(correlateLogs(logs, opts?)) on Frame and LocalFrame", () => {
  const srvSpans = tableRef(DB, "otel676_spans", {
    TraceId: t.String,
    SpanId: t.String,
    ServiceName: t.String,
  });
  const srvLogs = tableRef(DB, "otel676_logs", {
    TraceId: t.String,
    SpanId: t.String,
    SeverityNumber: t.UInt8,
  });

  const directDefault = correlateLogs(srvSpans, srvLogs);
  const pipedDefault = srvSpans.pipe(correlateLogs(srvLogs));
  assert.deepEqual(directDefault.sql(), pipedDefault.sql());
  assert.equal(planHash(directDefault.toIR()), planHash(pipedDefault.toIR()));

  const directBySpan = correlateLogs(srvSpans, srvLogs, { bySpan: true });
  const pipedBySpan = srvSpans.pipe(correlateLogs(srvLogs, { bySpan: true }));
  assert.deepEqual(directBySpan.sql(), pipedBySpan.sql());
  assert.equal(planHash(directBySpan.toIR()), planHash(pipedBySpan.toIR()));

  const locSpans = toLocal(
    fromRows(
      [
        { TraceId: "t1", SpanId: "s1", ServiceName: "api" },
        { TraceId: "t1", SpanId: "s2", ServiceName: "db" },
      ],
      { columns: { TraceId: t.String, SpanId: t.String, ServiceName: t.String } },
    ),
  );
  const locLogs = toLocal(
    fromRows(
      [
        { TraceId: "t1", SpanId: "s1", SeverityNumber: 17 },
        { TraceId: "t1", SpanId: "s2", SeverityNumber: 13 },
      ],
      { columns: { TraceId: t.String, SpanId: t.String, SeverityNumber: t.UInt8 } },
    ),
  );

  const locPiped = locSpans.pipe(correlateLogs(locLogs));
  const locPipedSpan = locSpans.pipe(correlateLogs(locLogs, { bySpan: true }));
  const _checkLocPiped: LocalFrame<any> = locPiped;
  const _checkLocPipedSpan: LocalFrame<any> = locPipedSpan;
  void _checkLocPiped;
  void _checkLocPipedSpan;
  assert.deepEqual(correlateLogs(locSpans, locLogs).sortBy("SpanId").collect().toObjects(), locPiped.sortBy("SpanId").collect().toObjects());
  assert.deepEqual(
    correlateLogs(locSpans, locLogs, { bySpan: true }).sortBy("SpanId").collect().toObjects(),
    locPipedSpan.sortBy("SpanId").collect().toObjects(),
  );

  // @ts-expect-error cannot pipe server Frame spans into LocalFrame curried correlateLogs
  const _badCurriedMix = (): unknown => srvSpans.pipe(correlateLogs(locLogs, { bySpan: true }));
  assert.equal(typeof _badCurriedMix, "function");

  // Runtime validation in curried mode: non-Frame, unknown options, bad bySpan, extra args
  assert.throws(() => (correlateLogs as (...a: unknown[]) => unknown)(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (correlateLogs as (...a: unknown[]) => unknown)(42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (correlateLogs as (...a: unknown[]) => unknown)(srvLogs, { bogus: 1 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (correlateLogs as (...a: unknown[]) => unknown)(srvLogs, { bySpan: "yes" }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (correlateLogs as (...a: unknown[]) => unknown)(srvLogs, 42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (correlateLogs as (...a: unknown[]) => unknown)(srvSpans, srvLogs, {}, "extra"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (correlateLogs(srvLogs) as (...a: unknown[]) => unknown)(42), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});







test("L10, L15 [fixture]: (#717) otel.counterRate and otel.histogramQuantiles work dual-mode, safe-mode, and on LocalFrame", () => {
  const counters = fromRows(
    [
      { service: "api", timestamp: "2026-01-01T00:00:00.000Z", value: 100 },
      { service: "api", timestamp: "2026-01-01T00:00:10.000Z", value: 150 },
      { service: "api", timestamp: "2026-01-01T00:00:20.000Z", value: 20 },
    ],
    { columns: { service: t.String, timestamp: t.DateTime64(3, "UTC"), value: t.Float64 } },
  );
  const crTbl = counterRate(
    toLocal(counters).withRoles({ entityKeys: ["service"], eventTime: "timestamp", uniqueOrder: true }),
    { by: "service", per: "second" },
  ).sortBy("timestamp").collect();
  assert.deepEqual(
    crTbl.toObjects().map((r) => [r["increase"], r["rate"], r["is_reset"]]),
    [
      [null, null, false],
      [50, 5, false],
      [20, 2, true],
    ],
  );
  assert.deepEqual(
    toLocal(counters)
      .withRoles({ entityKeys: ["service"], eventTime: "timestamp", uniqueOrder: true })
      .pipe(otel.counterRate({ by: "service", per: "minute" }))
      .sortBy("timestamp")
      .collect()
      .toObjects()
      .map((r) => r["rate"]),
    [null, 300, 120],
  );

  // Safe-mode IR round-trip (empty allowFunctions)
  const crRef = tableRef("otel", "counters", { service: t.String, timestamp: t.DateTime64(3, "UTC"), value: t.Float64 })
    .withRoles({ entityKeys: ["service"], eventTime: "timestamp", uniqueOrder: true });
  const crPlan = crRef.pipe(counterRate({ by: "service" }));
  assert.equal(planHash(loadPlan(crPlan.toIR(), { mode: "safe", allowFunctions: [] })), planHash(crPlan.toIR()));
  assert.equal(crPlan.roles().roles.measures?.find(([k]) => k === "increase")?.[1].kind, "additive");
  assert.equal(crPlan.roles().roles.measures?.find(([k]) => k === "rate")?.[1].kind, "nonAdditive");

  // Histogram quantiles: wide static bounds (linear + exponential) and long le/count format
  const wide = fromRows(
    [{ service: "api", explicit_bounds: [10, 50, 100], bucket_counts: [2, 6, 2, 0] }],
    { columns: { service: t.String, explicit_bounds: t.Array(t.Float64), bucket_counts: t.Array(t.UInt64) } },
  );
  const hqLin = histogramQuantiles(toLocal(wide), { bounds: [10, 50, 100], by: "service", quantiles: [0.5, 0.9] }).collect().one();
  assert.equal(hqLin["count"], 10);
  assert.equal(hqLin["p50"], 30);
  assert.equal(hqLin["p90"], 75);

  const hqExp = histogramQuantiles(toLocal(wide), { bounds: [10, 50, 100], mode: "exponential", minBound: 1, by: "service", quantiles: [0.5] }).collect().one();
  assert.ok(Math.abs(Number(hqExp["p50"]) - Math.sqrt(10 * 50)) < 1e-6);

  const long = fromRows(
    [
      { service: "api", le: 10, count: 2 },
      { service: "api", le: 50, count: 6 },
      { service: "api", le: 100, count: 2 },
    ],
    { columns: { service: t.String, le: t.Float64, count: t.Float64 } },
  );
  const hqLong = toLocal(long).pipe(otel.histogramQuantiles({ le: "le", countCol: "count", by: "service", quantiles: [0.5, 0.9] })).collect().one();
  assert.equal(hqLong["count"], 10);
  assert.equal(hqLong["p50"], 30);
  assert.equal(hqLong["p90"], 75);

  const histRef = tableRef("otel", "hist", { service: t.String, explicit_bounds: t.Array(t.Float64), bucket_counts: t.Array(t.UInt64) });
  const hqPlan = histRef.pipe(histogramQuantiles({ bounds: [10, 50, 100], by: "service" }));
  assert.equal(planHash(loadPlan(hqPlan.toIR(), { mode: "safe", allowFunctions: [] })), planHash(hqPlan.toIR()));
  assert.throws(() => counterRate(crRef, { per: "day" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => histogramQuantiles(histRef, { bounds: [50, 10] }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => histogramQuantiles(histRef, { mode: "cubic" as never }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L12 [fixture]: (Wave E2, #735) otel role-defaulted transforms preserve single entityKeys statically and drop them on by: []", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.o735_spans`);
  db.exec(`DROP TABLE IF EXISTS ${DB}.o735_logs`);
  db.exec(`CREATE TABLE ${DB}.o735_spans (Timestamp DateTime64(3, 'UTC'), svc String, env String, tid String, Duration Int64, StatusCode String) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.o735_spans VALUES
    ('2026-10-05 14:30:05.000', 'api', 'prod', 't1', 50000000, 'STATUS_CODE_OK'),
    ('2026-10-05 14:30:10.000', 'api', 'prod', 't1', 150000000, 'STATUS_CODE_ERROR'),
    ('2026-10-05 14:30:12.000', 'worker', 'staging', 't2', 20000000, 'STATUS_CODE_OK')`);
  db.exec(`CREATE TABLE ${DB}.o735_logs (Timestamp DateTime64(3, 'UTC'), svc String, env String, SeverityNumber Int32) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.o735_logs VALUES
    ('2026-10-05 14:30:05.000', 'api', 'prod', 17),
    ('2026-10-05 14:30:12.000', 'worker', 'staging', 9)`);

  try {
    const spansCustom = tableRef(DB, "o735_spans", {
      Timestamp: t.DateTime64(3, "UTC"),
      svc: t.String,
      env: t.String,
      tid: t.String,
      Duration: t.Int64,
      StatusCode: t.String,
    }).withRoles({ entityKeys: ["svc"], eventTime: "Timestamp" });

    // 1. otel.redMetrics: single entityKeys resolves svc statically; by: [] drops it; explicit by / service overrides
    const redRole = redMetrics(spansCustom, { every: "1m" }).select("bucket", "svc", "requests").sortBy("svc");
    assert.equal(db.run(redRole).length, 2);
    assert.equal(
      planHash(redMetrics(spansCustom, { every: "1m" }).toIR()),
      planHash(redMetrics(spansCustom, { every: "1m", service: "svc" }).toIR()),
    );
    const redEmpty = redMetrics(spansCustom, { every: "1m", by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'svc'
    assert.throws(() => redEmpty.sortBy("svc"), /E-NAME/);
    assert.equal(db.run(redEmpty).length, 1);
    const redEnv = redMetrics(spansCustom, { every: "1m", by: "env" }).sortBy("env");
    // @ts-expect-error explicit by: 'env' replaces entityKeys column 'svc'
    assert.throws(() => redEnv.sortBy("svc"), /E-NAME/);
    assert.equal(db.run(redEnv).length, 2);

    // 2. otel.sloSummary: single entityKeys resolves svc statically; by: [] drops it; explicit by overrides
    const sloRole = sloSummary(spansCustom).select("svc", "sli", "total").sortBy("svc");
    assert.equal(db.run(sloRole).length, 2);
    const sloEmpty = sloSummary(spansCustom, { by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'svc'
    assert.throws(() => sloEmpty.sortBy("svc"), /E-NAME/);
    assert.equal(db.run(sloEmpty).length, 1);
    const sloEnv = sloSummary(spansCustom, { by: "env" }).sortBy("env");
    // @ts-expect-error explicit by: 'env' replaces entityKeys column 'svc'
    assert.throws(() => sloEnv.sortBy("svc"), /E-NAME/);
    assert.equal(db.run(sloEnv).length, 2);

    // 3. Single entityKeys beats ServiceName when both exist; multi-column entityKeys falls back to ServiceName
    const spansBoth = tableRef(DB, "o735_both", {
      Timestamp: t.DateTime64(3, "UTC"),
      svc: t.String,
      ServiceName: t.String,
      TraceId: t.String,
      SpanId: t.String,
      Duration: t.Int64,
      StatusCode: t.String,
    });
    const redSingleOverride = redMetrics(spansBoth.withRoles({ entityKeys: ["svc"] })).sortBy("svc");
    // @ts-expect-error single entityKey 'svc' takes precedence over 'ServiceName'
    assert.throws(() => redSingleOverride.sortBy("ServiceName"), /E-NAME/);
    const redMultiFallback = redMetrics(spansBoth.withRoles({ entityKeys: ["TraceId", "SpanId"] })).sortBy("ServiceName");
    // @ts-expect-error multi-column entityKeys falls back to 'ServiceName', not 'TraceId'
    assert.throws(() => redMultiFallback.sortBy("TraceId"), /E-NAME/);
    const redPlain = redMetrics(spansBoth).sortBy("ServiceName");
    // @ts-expect-error unannotated frame defaults to 'ServiceName', not 'svc'
    assert.throws(() => redPlain.sortBy("svc"), /E-NAME/);

    // 4. otel.logSummary: single entityKeys resolves svc statically; by: [] drops it; explicit by overrides
    const logsCustom = tableRef(DB, "o735_logs", {
      Timestamp: t.DateTime64(3, "UTC"),
      svc: t.String,
      env: t.String,
      SeverityNumber: t.Int32,
    }).withRoles({ entityKeys: ["svc"], eventTime: "Timestamp" });
    const logRole = logSummary(logsCustom, { every: "1m" }).select("bucket", "svc", "total_logs").sortBy("svc");
    assert.equal(db.run(logRole).length, 2);
    const logEmpty = logSummary(logsCustom, { every: "1m", by: [] });
    // @ts-expect-error explicit by: [] drops entityKeys column 'svc'
    assert.throws(() => logEmpty.sortBy("svc"), /E-NAME/);
    assert.equal(db.run(logEmpty).length, 1);
    const logEnv = logSummary(logsCustom, { every: "1m", by: "env" }).sortBy("env");
    // @ts-expect-error explicit by: 'env' replaces entityKeys column 'svc'
    assert.throws(() => logEnv.sortBy("svc"), /E-NAME/);
    assert.equal(db.run(logEnv).length, 2);

    // 5. otel.traceSummary: single entityKeys resolves traceIdCol statically; explicit traceId overrides
    const spansTid = tableRef(DB, "o735_spans", {
      Timestamp: t.DateTime64(3, "UTC"),
      svc: t.String,
      env: t.String,
      tid: t.String,
      Duration: t.Int64,
      StatusCode: t.String,
    }).withRoles({ entityKeys: ["tid"], eventTime: "Timestamp" });
    const tsRole = traceSummary(spansTid, { service: "svc" }).select("tid", "span_count").sortBy("tid");
    assert.equal(db.run(tsRole).length, 2);
    const tsOverride = traceSummary(spansTid, { traceId: "env", service: "svc" }).sortBy("env");
    // @ts-expect-error explicit traceId: 'env' replaces entityKeys column 'tid'
    assert.throws(() => tsOverride.sortBy("tid"), /E-NAME/);
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.o735_spans`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.o735_logs`);
  }
});

test("§5.6, S1, S3, L9, L12 [fixture]: (#791, ADR 0261) otel histogramQuantiles (+Inf/cumulative/drift), counterRate (ns/startTimeCol/tieBreakSeq), traceSummary (trace_end/zero-parent), requireCol, and burnRateAlert", () => {
  // 1. histogramQuantiles long mode: +Inf clamping (never Infinity/NaN) + cumulative mode
  const infHist = toLocal(
    fromRows(
      [
        { svc: "api", le: 10, count: 10 },
        { svc: "api", le: 50, count: 20 },
        { svc: "api", le: Number.POSITIVE_INFINITY, count: 70 },
      ],
      { columns: { svc: t.String, le: t.Float64, count: t.Float64 } },
    ),
  );
  const infOut = histogramQuantiles(infHist, { le: "le", countCol: "count", by: "svc", quantiles: [0.5, 0.95] }).collect().toObjects();
  assert.ok(Number.isFinite(Number(infOut[0]!["p50"])), `expected finite p50, got ${String(infOut[0]!["p50"])}`);
  assert.equal(Number(infOut[0]!["p50"]), 50);
  assert.equal(Number(infOut[0]!["p95"]), 50);

  const cumHist = toLocal(
    fromRows(
      [
        { svc: "api", le: 10, count: 5 },
        { svc: "api", le: 50, count: 10 },
        { svc: "api", le: 100, count: 20 },
      ],
      { columns: { svc: t.String, le: t.Float64, count: t.Float64 } },
    ),
  );
  const cumOut = histogramQuantiles(cumHist, { le: "le", countCol: "count", cumulative: true, by: "svc", quantiles: [0.5] }).collect().toObjects();
  assert.equal(Number(cumOut[0]!["count"]), 20);
  assert.equal(Number(cumOut[0]!["p50"]), 50);

  // 2. histogramQuantiles wide-array mode: drifted explicit_bounds across rows yield NULL instead of silently merging via max()
  const driftHist = toLocal(
    fromRows(
      [
        { svc: "api", explicit_bounds: [10, 50], bucket_counts: [2, 3, 1] },
        { svc: "api", explicit_bounds: [10, 100], bucket_counts: [1, 4, 1] },
      ],
      { columns: { svc: t.String, explicit_bounds: t.Array(t.Float64), bucket_counts: t.Array(t.Float64) } },
    ),
  );
  const driftOut = histogramQuantiles(driftHist, { by: "svc", quantiles: [0.5] }).collect().toObjects();
  assert.equal(driftOut[0]!["p50"], null);

  // 3. counterRate: sub-millisecond ns dt_s precision, startTimeCol reset detection when cur >= prev, and tieBreakSeq
  const crData = toLocal(
    fromRows(
      [
        { svc: "api", ts: "2026-01-01T00:00:00.000000000Z", seq: 1n, start_ts: "2026-01-01T00:00:00Z", value: 100 },
        { svc: "api", ts: "2026-01-01T00:00:00.000500000Z", seq: 2n, start_ts: "2026-01-01T00:00:00Z", value: 105 },
        { svc: "api", ts: "2026-01-01T00:00:01.000500000Z", seq: 3n, start_ts: "2026-01-01T00:00:01Z", value: 200 },
      ],
      { columns: { svc: t.String, ts: t.DateTime64(9, "UTC"), seq: t.UInt64, start_ts: t.String, value: t.Float64 } },
    ),
  ).withRoles({ entityKeys: ["svc"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });
  const crOut = counterRate(crData, { startTimeCol: "start_ts" }).sortBy("seq").collect().toObjects();
  assert.equal(crOut[0]!["is_reset"], false);
  assert.ok(Math.abs(Number(crOut[1]!["dt_s"]) - 0.0005) < 1e-9, `expected 0.0005s, got ${String(crOut[1]!["dt_s"])}`);
  assert.equal(crOut[2]!["is_reset"], true, "startTimeCol change must flag reset even when cur >= prev");
  assert.equal(Number(crOut[2]!["increase"]), 200);

  // 4. traceSummary trace_end = max(Timestamp + Duration) + zero-hex & NUL-padded FixedString ParentSpanId
  db.exec(`DROP TABLE IF EXISTS ${DB}.o791_spans`);
  db.exec(`CREATE TABLE ${DB}.o791_spans (
    Timestamp DateTime64(3, 'UTC'),
    TraceId String,
    SpanId String,
    ParentSpanId FixedString(16),
    ServiceName String,
    SpanKind String,
    Duration Int64,
    StatusCode String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.o791_spans VALUES
    ('2026-01-01 00:00:00.000', 't1', 's1', '0000000000000000', 'api', 'SPAN_KIND_SERVER', 1750000000, 'OK'),
    ('2026-01-01 00:00:00.200', 't1', 's2', 's1',               'db',  'SPAN_KIND_CLIENT',  500000000, 'OK')`);
  try {
    const spRef = tableRef(DB, "o791_spans", {
      Timestamp: t.DateTime64(3, "UTC"),
      TraceId: t.String,
      SpanId: t.String,
      ParentSpanId: t.FixedString(16),
      ServiceName: t.String,
      SpanKind: t.String,
      Duration: t.Int64,
      StatusCode: t.String,
    });
    assert.equal(db.run(rootSpans(spRef)).length, 1);
    const tsRows = db.run(traceSummary(spRef));
    assert.equal(tsRows.length, 1);
    assert.equal(tsRows[0]!["root_service"], "api");
    assert.equal(String(tsRows[0]!["trace_end"]), "2026-01-01 00:00:01.750");

    // 5. Upfront E-NAME validation on span helpers
    assert.throws(() => withDurationMs(spRef, { duration: "missing_dur" }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
    assert.throws(() => rootSpans(spRef, { parentSpanId: "missing_parent" }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
    assert.throws(() => errorSpans(spRef, { status: "missing_status" }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
    assert.throws(() => slowSpans(spRef, { thresholdMs: 10, duration: "missing_dur" }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");

    // 6. otel.burnRateAlert: dual-mode, safe-mode IR, static schema, roles, ClickHouse & LocalFrame execution
    const brPipe = spRef.pipe(burnRateAlert({ objective: 0.99, longWindow: "1h", shortWindow: "5m", burnThreshold: 10 }));
    const brDirect = burnRateAlert(spRef, { objective: 0.99, longWindow: "1h", shortWindow: "5m", burnThreshold: 10 });
    assert.equal(planHash(brPipe.toIR()), planHash(brDirect.toIR()));
    assert.equal(planHash(loadPlan(canonicalize(brPipe.toIR()), { mode: "safe", allowFunctions: [] })), planHash(brPipe.toIR()));
    assert.equal(otel.burnRateAlert, burnRateAlert);
    assert.ok((brPipe.roles().roles.measures ?? []).length > 0);

    const locSpans = toLocal(
      fromRows(
        [
          { Timestamp: "2026-01-01T00:50:00.000Z", ServiceName: "hot", SpanKind: "SPAN_KIND_SERVER", StatusCode: "Error" },
          { Timestamp: "2026-01-01T00:57:00.000Z", ServiceName: "hot", SpanKind: "SPAN_KIND_SERVER", StatusCode: "Error" },
          { Timestamp: "2026-01-01T00:57:00.000Z", ServiceName: "hot", SpanKind: "SPAN_KIND_SERVER", StatusCode: "OK" },
          { Timestamp: "2026-01-01T00:50:00.000Z", ServiceName: "ok", SpanKind: "SPAN_KIND_SERVER", StatusCode: "OK" },
        ],
        { columns: { Timestamp: t.DateTime64(3, "UTC"), ServiceName: t.String, SpanKind: t.String, StatusCode: t.String } },
      ),
      { now: "2026-01-01T01:00:00.000Z" },
    );
    const brOut = burnRateAlert(locSpans, { objective: 0.99, longWindow: "1h", shortWindow: "5m", burnThreshold: 10 })
      .sortBy("ServiceName")
      .collect()
      .toObjects();
    assert.equal(brOut.length, 2);
    assert.equal(brOut[0]!["ServiceName"], "hot");
    assert.equal(brOut[0]!["is_burning"], true);
    assert.equal(brOut[1]!["ServiceName"], "ok");
    assert.equal(brOut[1]!["is_burning"], false);
  } finally {
    db.exec(`DROP TABLE IF EXISTS ${DB}.o791_spans`);
  }
});
