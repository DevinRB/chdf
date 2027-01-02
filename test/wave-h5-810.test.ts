// Comprehensive regression & parity tests for Wave H5 Issue #810.
// Covers all 13 items across ts, otel, ops, macro, genai, qf, analytics, futures,
// systemic tieBreakSeq propagation across 17+ ordered call sites, static schema nullability,
// missing withRoles() annotations, and an executable 143-entry spec/data/pack-docs.json smoke test.
// Every behavioral fix is verified for BOTH ClickHouse (chdb) AND LocalFrame parity.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import {
  asc,
  canonicalize,
  ChdfError,
  law,
  lit,
  loadPlan,
  planHash,
  t,
  tableRef,
  toLocal,
  when,
  type ColType,
  type CountCol,
  type Frame,
  type LocalFrame,
  type TFloat,
  type TInt,
  type TStr,
  type TTime,
  type Transport,
  type TransportRequest,
  type TransportResponse,
} from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import { analytics } from "../src/packs/analytics.ts";
import { futures } from "../src/packs/futures.ts";
import { genai } from "../src/packs/genai.ts";
import { macro } from "../src/packs/macro.ts";
import {
  ops,
  type DictionaryHealthSchema,
  type DiskCacheHealthSchema,
  type LiveQueriesSchema,
  type QueryErrorsSchema,
  type ReplicaHealthSchema,
} from "../src/packs/ops.ts";
import { otel, type BurnRateAlertSchema } from "../src/packs/otel.ts";
import { qf } from "../src/packs/qf.ts";
import { ts } from "../src/packs/ts.ts";

const DB = "wave_h5_810_test";
const FIXED_NOW = "2026-06-15T12:00:00.000Z";
let db: Engine;

function num(v: unknown, label = ""): number {
  assert.ok(v !== null && v !== undefined, `${label}: expected number, got ${String(v)}`);
  const n = typeof v === "bigint" ? Number(v) : Number(v);
  assert.ok(Number.isFinite(n), `${label}: expected finite number, got ${String(v)}`);
  return n;
}

function closeTo(actual: unknown, expected: number, tol = 1e-6, label = ""): void {
  const n = num(actual, label);
  assert.ok(Math.abs(n - expected) <= tol, `${label}: expected ${expected} ± ${tol}, got ${n}`);
}

function boolVal(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "1" || v === 1 || v === 1n) return true;
  if (v === "false" || v === "0" || v === 0 || v === 0n) return false;
  throw new Error(`Expected boolean-like value, got ${String(v)}`);
}

function measureOf(frame: Frame<any> | LocalFrame<any>, col: string) {
  return frame.roles().roles.measures?.find(([k]) => k === col)?.[1];
}

function verifySafePlan(frame: Frame<any>): void {
  const ir = frame.toIR();
  const roundTripped = loadPlan(canonicalize(ir), { mode: "safe", allowFunctions: [] });
  assert.equal(planHash(roundTripped), planHash(ir), "plan must round-trip safe loadPlan with zero allowFunctions");
}

/** Encode scalar rows in ClickHouse RowBinaryWithNamesAndTypes format for Transport testing. */
function encodeRowBinary(
  cols: readonly { name: string; type: string }[],
  rows: readonly Record<string, unknown>[],
): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const pushVar = (n: number) => {
    const out: number[] = [];
    let v = n;
    do {
      let b = v & 0x7f;
      v = Math.floor(v / 128);
      if (v > 0) b |= 0x80;
      out.push(b);
    } while (v > 0);
    parts.push(new Uint8Array(out));
  };
  const pushStr = (s: string) => {
    const b = enc.encode(s);
    pushVar(b.byteLength);
    parts.push(b);
  };
  const pushVal = (ty: string, val: unknown) => {
    if (ty.startsWith("LowCardinality(") && ty.endsWith(")")) {
      pushVal(ty.slice(15, -1), val);
      return;
    }
    if (ty.startsWith("Nullable(") && ty.endsWith(")")) {
      if (val === null || val === undefined) {
        parts.push(new Uint8Array([1]));
        return;
      }
      parts.push(new Uint8Array([0]));
      pushVal(ty.slice(9, -1), val);
      return;
    }
    if (ty === "String") {
      pushStr(String(val));
      return;
    }
    const buf = new ArrayBuffer(8);
    const dv = new DataView(buf);
    if (ty === "UInt64") {
      dv.setBigUint64(0, BigInt(val as number | bigint), true);
      parts.push(new Uint8Array(buf));
    } else if (ty === "Int64") {
      dv.setBigInt64(0, BigInt(val as number | bigint), true);
      parts.push(new Uint8Array(buf));
    } else if (ty === "Float64") {
      dv.setFloat64(0, Number(val), true);
      parts.push(new Uint8Array(buf));
    } else if (ty === "UInt32") {
      dv.setUint32(0, Number(val), true);
      parts.push(new Uint8Array(buf, 0, 4));
    } else if (ty === "UInt8" || ty === "Bool") {
      parts.push(new Uint8Array([Number(val)]));
    } else {
      throw new Error(`Unsupported test RowBinary type ${ty}`);
    }
  };
  pushVar(cols.length);
  for (const c of cols) pushStr(c.name);
  for (const c of cols) pushStr(c.type);
  for (const r of rows) {
    for (const c of cols) pushVal(c.type, r[c.name]);
  }
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.byteLength;
  }
  return merged;
}

before(() => {
  db = new Engine();
  db.exec(`CREATE DATABASE IF NOT EXISTS ${DB}`);
});

// ===========================================================================
// Item 1: ts pack — ewma orderBy, log returns Inf/NaN guard, withTieBreak [asc()]
// ===========================================================================

test("§5.6, L10, L11, S1 [fixture]: (#810 Item 1) ts.ewma honors orderBy without eventTime or when eventTime != on; ts.returns(log) guards ±Inf/NaN; withTieBreak appends tieBreakSeq to 1-element [asc()] on chdb and LocalFrame", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.ts_items`);
  db.exec(`
    CREATE TABLE ${DB}.ts_items (
      sym String,
      dt Date,
      alt_dt Date,
      seq UInt32,
      px Float64
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.ts_items VALUES
      ('A', '2026-01-01', '2026-01-04', 1, 100.0),
      ('A', '2026-01-01', '2026-01-03', 2, 120.0),
      ('A', '2026-01-02', '2026-01-02', 1, inf),
      ('A', '2026-01-03', '2026-01-01', 1, 150.0),
      ('A', '2026-01-04', '2026-01-05', 1, nan)
  `);

  const chRef = tableRef(DB, "ts_items", {
    sym: t.String,
    dt: t.Date,
    alt_dt: t.Date,
    seq: t.UInt32,
    px: t.Float64,
  });
  const localBase = toLocal(
    fromRows(
      [
        { sym: "A", dt: "2026-01-01", alt_dt: "2026-01-04", seq: 1, px: 100 },
        { sym: "A", dt: "2026-01-01", alt_dt: "2026-01-03", seq: 2, px: 120 },
        { sym: "A", dt: "2026-01-02", alt_dt: "2026-01-02", seq: 1, px: Number.POSITIVE_INFINITY },
        { sym: "A", dt: "2026-01-03", alt_dt: "2026-01-01", seq: 1, px: 150 },
        { sym: "A", dt: "2026-01-04", alt_dt: "2026-01-05", seq: 1, px: Number.NaN },
      ],
      { columns: { sym: t.String, dt: t.Date, alt_dt: t.Date, seq: t.UInt32, px: t.Float64 } },
    ),
  );

  // 1a. ts.returns({ kind: "log" }) with tieBreakSeq + [asc("dt")] guards +Inf and NaN to NULL
  const chRoled = chRef.withRoles({ entityKeys: ["sym"], eventTime: "dt", tieBreakSeq: "seq", uniqueOrder: true });
  const locRoled = localBase.withRoles({ entityKeys: ["sym"], eventTime: "dt", tieBreakSeq: "seq", uniqueOrder: true });

  const chLog = chRoled.pipe(ts.returns({ value: "px", kind: "log", orderBy: [asc("dt")], as: "px_ret" })).sortBy("dt", "seq");
  const locLog = locRoled.pipe(ts.returns({ value: "px", kind: "log", orderBy: [asc("dt")], as: "px_ret" })).sortBy("dt", "seq").collect().toObjects();
  verifySafePlan(chLog);
  const chLogRows = db.run(chLog);
  assert.equal(chLogRows.length, 5);
  assert.equal(locLog.length, 5);

  // Row 0 (100): null; Row 1 (120, tied dt, seq=2): ln(120/100); Row 2 (+Inf): null; Row 3 (150 after +Inf): null; Row 4 (NaN): null
  assert.equal(chLogRows[0]!["px_ret"], null);
  assert.equal(locLog[0]!["px_ret"], null);
  closeTo(chLogRows[1]!["px_ret"], Math.log(1.2), 1e-9, "chdb log ret with [asc('dt')] + tieBreakSeq");
  closeTo(locLog[1]!["px_ret"], Math.log(1.2), 1e-9, "local log ret with [asc('dt')] + tieBreakSeq");
  for (const idx of [2, 3, 4]) {
    assert.equal(chLogRows[idx]!["px_ret"], null, `chdb row ${idx} must be NULL (not NaN/Inf)`);
    assert.equal(locLog[idx]!["px_ret"], null, `local row ${idx} must be NULL (not NaN/Inf)`);
  }

  // 1b. ts.ewma on unannotated frame (no eventTime role) with explicit orderBy, and on frame where eventTime !== on
  const cleanRows = [
    { sym: "A", dt: "2026-01-01T00:00:00.000Z", alt_dt: "2026-01-03T00:00:00.000Z", seq: 1, px: 10 },
    { sym: "A", dt: "2026-01-02T00:00:00.000Z", alt_dt: "2026-01-02T00:00:00.000Z", seq: 1, px: 20 },
    { sym: "A", dt: "2026-01-03T00:00:00.000Z", alt_dt: "2026-01-01T00:00:00.000Z", seq: 1, px: 30 },
  ];
  db.exec(`DROP TABLE IF EXISTS ${DB}.ts_ewma_tbl`);
  db.exec(`CREATE TABLE ${DB}.ts_ewma_tbl (sym String, dt DateTime64(3, 'UTC'), alt_dt DateTime64(3, 'UTC'), seq UInt32, px Float64) ENGINE = Memory`);
  db.exec(`
    INSERT INTO ${DB}.ts_ewma_tbl VALUES
      ('A', toDateTime64('2026-01-01 00:00:00.000', 3, 'UTC'), toDateTime64('2026-01-03 00:00:00.000', 3, 'UTC'), 1, 10),
      ('A', toDateTime64('2026-01-02 00:00:00.000', 3, 'UTC'), toDateTime64('2026-01-02 00:00:00.000', 3, 'UTC'), 1, 20),
      ('A', toDateTime64('2026-01-03 00:00:00.000', 3, 'UTC'), toDateTime64('2026-01-01 00:00:00.000', 3, 'UTC'), 1, 30)
  `);
  const ewSchema = { sym: t.String, dt: t.DateTime64(3, "UTC"), alt_dt: t.DateTime64(3, "UTC"), seq: t.UInt32, px: t.Float64 };
  const chEwRef = tableRef(DB, "ts_ewma_tbl", ewSchema).expect(law.unique("sym", "alt_dt"), { assume: true });
  const locEw = toLocal(fromRows(cleanRows, { columns: ewSchema })).expect(law.unique("sym", "alt_dt"), { assume: true });

  // No eventTime role at all; orderBy: "alt_dt" (reversed vs dt!) with duration halflife "1d"
  const chEw1 = chEwRef.pipe(ts.ewma({ value: "px", halflife: "1d", by: "sym", orderBy: "alt_dt", as: "px_ewma" })).sortBy("alt_dt");
  const locEw1 = locEw.pipe(ts.ewma({ value: "px", halflife: "1d", by: "sym", orderBy: "alt_dt", as: "px_ewma" })).sortBy("alt_dt").collect().toObjects();
  const chEw1Rows = db.run(chEw1);
  // First by alt_dt is 2026-01-01 (px=30), then 20, then 10
  closeTo(chEw1Rows[0]!["px_ewma"], 30, 1e-6, "chdb ewma no eventTime row 0");
  closeTo(locEw1[0]!["px_ewma"], 30, 1e-6, "local ewma no eventTime row 0");
  closeTo(chEw1Rows[2]!["px_ewma"], locEw1[2]!["px_ewma"] as number, 1e-6, "chdb/local ewma parity");
  assert.ok(num(chEw1Rows[0]!["px_ewma"]) > num(chEw1Rows[2]!["px_ewma"]), "ewma ordered by alt_dt starts at 30 and decays");

  // With eventTime: "dt" but explicit on: "alt_dt"
  const chEw2 = chEwRef
    .withRoles({ eventTime: "dt", entityKeys: ["sym"], uniqueOrder: true })
    .pipe(ts.ewma({ value: "px", halflife: "1d", on: "alt_dt", as: "px_ewma" }))
    .sortBy("alt_dt");
  const locEw2 = locEw
    .withRoles({ eventTime: "dt", entityKeys: ["sym"], uniqueOrder: true })
    .pipe(ts.ewma({ value: "px", halflife: "1d", on: "alt_dt", as: "px_ewma" }))
    .sortBy("alt_dt")
    .collect()
    .toObjects();
  const chEw2Rows = db.run(chEw2);
  closeTo(chEw2Rows[0]!["px_ewma"], 30, 1e-6, "chdb ewma on != eventTime");
  closeTo(locEw2[0]!["px_ewma"], 30, 1e-6, "local ewma on != eventTime");
  closeTo(chEw2Rows[2]!["px_ewma"], locEw2[2]!["px_ewma"] as number, 1e-6, "chdb/local ewma on != eventTime parity");

  // Row-based halflife (`rows: 1`) on unannotated frame
  const chEwRows = db.run(chEwRef.pipe(ts.ewma({ value: "px", rows: 1, by: "sym", orderBy: "alt_dt", as: "px_ewma" })).sortBy("alt_dt"));
  const locEwRows = locEw.pipe(ts.ewma({ value: "px", rows: 1, by: "sym", orderBy: "alt_dt", as: "px_ewma" })).sortBy("alt_dt").collect().toObjects();
  closeTo(chEwRows[0]!["px_ewma"], 30, 1e-6, "chdb ewma rows:1 row 0");
  closeTo(chEwRows[2]!["px_ewma"], locEwRows[2]!["px_ewma"] as number, 1e-6, "chdb/local ewma rows:1 parity");
});

// ===========================================================================
// Items 2 & 10: otel pack — traceSummary, counterRate, burnRateAlert, histogramQuantiles
// ===========================================================================

test("§5.6, L11, L12, S1 [fixture]: (#810 Items 2 & 10) otel.traceSummary handles Float64 fractional durations and pre-1970/post-2106 timestamps; counterRate handles Date & NULL reset; burnRateAlert prefers ServiceName and ignores NULL Duration on OK spans; histogramQuantiles uses formatPctLabel", () => {
  // 2a. traceSummary: Float64 fractional durations (ns/us/ms/s) + pre-1970 & post-2106 timestamps
  db.exec(`DROP TABLE IF EXISTS ${DB}.otel_ts_ext`);
  db.exec(`
    CREATE TABLE ${DB}.otel_ts_ext (
      TraceId String,
      SpanId String,
      ParentSpanId String,
      ServiceName String,
      SpanName String,
      Timestamp DateTime64(3, 'UTC'),
      Duration Float64,
      StatusCode String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.otel_ts_ext VALUES
      ('t_pre',  's1', '', 'legacy', 'init', toDateTime64('1965-03-15 12:00:00.000', 3, 'UTC'), 1250.5, 'OK'),
      ('t_post', 's2', '', 'future', 'run',  toDateTime64('2120-07-04 08:30:00.000', 3, 'UTC'), 2500.75, 'OK'),
      ('t_nan',  's3', '', 'edge',   'nan',  toDateTime64('2026-01-01 00:00:00.000', 3, 'UTC'), nan, 'OK')
  `);
  const chTraceRef = tableRef(DB, "otel_ts_ext", {
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    Timestamp: t.DateTime64(3, "UTC"),
    Duration: t.Float64,
    StatusCode: t.String,
  });
  const locTrace = toLocal(
    fromRows(
      [
        { TraceId: "t_pre", SpanId: "s1", ParentSpanId: "", ServiceName: "legacy", SpanName: "init", Timestamp: "1965-03-15T12:00:00.000Z", Duration: 1250.5, StatusCode: "OK" },
        { TraceId: "t_post", SpanId: "s2", ParentSpanId: "", ServiceName: "future", SpanName: "run", Timestamp: "2120-07-04T08:30:00.000Z", Duration: 2500.75, StatusCode: "OK" },
        { TraceId: "t_nan", SpanId: "s3", ParentSpanId: "", ServiceName: "edge", SpanName: "nan", Timestamp: "2026-01-01T00:00:00.000Z", Duration: Number.NaN, StatusCode: "OK" },
      ],
      {
        columns: {
          TraceId: t.String,
          SpanId: t.String,
          ParentSpanId: t.String,
          ServiceName: t.String,
          SpanName: t.String,
          Timestamp: t.DateTime64(3, "UTC"),
          Duration: t.Float64,
          StatusCode: t.String,
        },
      },
    ),
  );

  for (const unit of ["ns", "us", "ms", "s"] as const) {
    const chPlan = chTraceRef.pipe(otel.traceSummary({ durationUnit: unit })).sortBy("TraceId");
    verifySafePlan(chPlan);
    const chRows = db.run(chPlan);
    const locRows = locTrace.pipe(otel.traceSummary({ durationUnit: unit })).sortBy("TraceId").collect().toObjects();
    assert.equal(chRows.length, 3);
    assert.equal(locRows.length, 3);
    if (unit === "ms") {
      // t_post (index 1): 2120-07-04 08:30:02.501Z; t_pre (index 2): 1965-03-15 12:00:01.251Z
      const chPost = String(chRows[1]!["trace_end"]);
      const chPre = String(chRows[2]!["trace_end"]);
      assert.ok(chPost.startsWith("2120-07-04"), `chdb post-2106 trace_end wrapped: ${chPost}`);
      assert.ok(chPre.startsWith("1965-03-15"), `chdb pre-1970 trace_end wrapped: ${chPre}`);
      const locPost = (locRows[1]!["trace_end"] as unknown as { toISOString(): string }).toISOString();
      const locPre = (locRows[2]!["trace_end"] as unknown as { toISOString(): string }).toISOString();
      assert.ok(locPost.startsWith("2120-07-04T08:30:02.50"), `local post-2106 trace_end: ${locPost}`);
      assert.ok(locPre.startsWith("1965-03-15T12:00:01.25"), `local pre-1970 trace_end: ${locPre}`);
    }
  }

  // 2b. counterRate: Date column dt_s = days * 86400 AND NULL value sample with start_time change
  db.exec(`DROP TABLE IF EXISTS ${DB}.otel_cr_date`);
  db.exec(`
    CREATE TABLE ${DB}.otel_cr_date (
      service String,
      day Date,
      start_time Date,
      value Nullable(Float64)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.otel_cr_date VALUES
      ('api', '2026-01-01', '2026-01-01', 100.0),
      ('api', '2026-01-02', '2026-01-01', 96400.0),
      ('api', '2026-01-03', '2026-01-03', NULL),
      ('api', '2026-01-04', '2026-01-03', 50.0)
  `);
  const chCrRef = tableRef(DB, "otel_cr_date", {
    service: t.String,
    day: t.Date,
    start_time: t.Date,
    value: t.Nullable(t.Float64),
  }).withRoles({ entityKeys: ["service"], eventTime: "day", uniqueOrder: true });
  const locCr = toLocal(
    fromRows(
      [
        { service: "api", day: "2026-01-01", start_time: "2026-01-01", value: 100 },
        { service: "api", day: "2026-01-02", start_time: "2026-01-01", value: 96400 },
        { service: "api", day: "2026-01-03", start_time: "2026-01-03", value: null },
        { service: "api", day: "2026-01-04", start_time: "2026-01-03", value: 50 },
      ],
      { columns: { service: t.String, day: t.Date, start_time: t.Date, value: t.Nullable(t.Float64) } },
    ),
  ).withRoles({ entityKeys: ["service"], eventTime: "day", uniqueOrder: true });

  const chCr = chCrRef.pipe(otel.counterRate({ by: "service", startTimeCol: "start_time" })).sortBy("day");
  const locCrRows = locCr.pipe(otel.counterRate({ by: "service", startTimeCol: "start_time" })).sortBy("day").collect().toObjects();
  const chCrRows = db.run(chCr);
  closeTo(chCrRows[1]!["dt_s"], 86400, 1e-6, "chdb Date counterRate dt_s");
  closeTo(locCrRows[1]!["dt_s"], 86400, 1e-6, "local Date counterRate dt_s");
  closeTo(chCrRows[1]!["increase"], 96300, 1e-6, "chdb Date counterRate increase");
  closeTo(locCrRows[1]!["increase"], 96300, 1e-6, "local Date counterRate increase");
  // Row 2 has NULL value + changed start_time -> MUST NOT be marked as reset, increase & rate MUST be NULL
  assert.equal(boolVal(chCrRows[2]!["is_reset"]), false, "chdb NULL sample must not be is_reset=true");
  assert.equal(boolVal(locCrRows[2]!["is_reset"]), false, "local NULL sample must not be is_reset=true");
  assert.equal(chCrRows[2]!["increase"], null);
  assert.equal(locCrRows[2]!["increase"], null);
  assert.equal(chCrRows[2]!["rate"], null);
  assert.equal(locCrRows[2]!["rate"], null);

  // 2c. burnRateAlert: ServiceName preferred over single entityKeys (traceRoles), NULL Duration on OK span NOT bad, by validated, CountCol types
  db.exec(`DROP TABLE IF EXISTS ${DB}.otel_burn`);
  db.exec(`
    CREATE TABLE ${DB}.otel_burn (
      TraceId String,
      SpanId String,
      ServiceName String,
      Timestamp DateTime64(3, 'UTC'),
      Duration Nullable(Float64),
      StatusCode String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.otel_burn VALUES
      ('tr1', 'sp1', 'checkout', toDateTime64('2026-06-15 11:58:00.000', 3, 'UTC'), NULL, 'OK'),
      ('tr2', 'sp2', 'checkout', toDateTime64('2026-06-15 11:59:00.000', 3, 'UTC'), 100000000, 'OK'),
      ('tr3', 'sp3', 'checkout', toDateTime64('2026-06-15 11:59:30.000', 3, 'UTC'), 600000000, 'OK'),
      ('tr4', 'sp4', 'checkout', toDateTime64('2026-06-15 11:59:45.000', 3, 'UTC'), NULL, 'STATUS_CODE_ERROR')
  `);
  const chBurnRef = tableRef(DB, "otel_burn", {
    TraceId: t.String,
    SpanId: t.String,
    ServiceName: t.String,
    Timestamp: t.DateTime64(3, "UTC"),
    Duration: t.Nullable(t.Float64),
    StatusCode: t.String,
  }).withRoles({ entityKeys: ["TraceId"], eventTime: "Timestamp" });
  const locBurn = toLocal(
    fromRows(
      [
        { TraceId: "tr1", SpanId: "sp1", ServiceName: "checkout", Timestamp: "2026-06-15T11:58:00.000Z", Duration: null, StatusCode: "OK" },
        { TraceId: "tr2", SpanId: "sp2", ServiceName: "checkout", Timestamp: "2026-06-15T11:59:00.000Z", Duration: 100_000_000, StatusCode: "OK" },
        { TraceId: "tr3", SpanId: "sp3", ServiceName: "checkout", Timestamp: "2026-06-15T11:59:30.000Z", Duration: 600_000_000, StatusCode: "OK" },
        { TraceId: "tr4", SpanId: "sp4", ServiceName: "checkout", Timestamp: "2026-06-15T11:59:45.000Z", Duration: null, StatusCode: "STATUS_CODE_ERROR" },
      ],
      {
        columns: {
          TraceId: t.String,
          SpanId: t.String,
          ServiceName: t.String,
          Timestamp: t.DateTime64(3, "UTC"),
          Duration: t.Nullable(t.Float64),
          StatusCode: t.String,
        },
      },
    ),
  ).withRoles({ entityKeys: ["TraceId"], eventTime: "Timestamp" });

  const chBurn = chBurnRef.pipe(otel.burnRateAlert({ maxLatencyMs: 500, objective: 0.99 }));
  const locBurnRows = locBurn.pipe(otel.burnRateAlert({ maxLatencyMs: 500, objective: 0.99 })).collect({ now: FIXED_NOW }).toObjects();
  const chBurnRows = db.run(chBurn, {}, {}, {}, FIXED_NOW);
  // Grouped by ServiceName ("checkout", 1 row), NOT TraceId (4 rows)!
  assert.equal(chBurnRows.length, 1);
  assert.equal(locBurnRows.length, 1);
  assert.equal(chBurnRows[0]!["ServiceName"], "checkout");
  assert.equal(locBurnRows[0]!["ServiceName"], "checkout");
  // Bad spans: sp3 (600ms > 500ms) + sp4 (ERROR) = 2. sp1 (NULL Duration, OK) MUST NOT be bad!
  assert.equal(num(chBurnRows[0]!["long_bad"]), 2);
  assert.equal(num(locBurnRows[0]!["long_bad"]), 2);
  assert.equal(num(chBurnRows[0]!["short_bad"]), 2);
  assert.equal(num(locBurnRows[0]!["short_bad"]), 2);
  // Static type verification: long_bad & short_bad are CountCol (UInt64), ServiceName preferred over SingleEK
  type _BurnCheck = BurnRateAlertSchema<
    { readonly TraceId: ColType<TStr, false>; readonly ServiceName: ColType<TStr, false>; readonly Timestamp: ColType<TTime, false>; readonly StatusCode: ColType<TStr, false> },
    undefined,
    undefined,
    "TraceId"
  >;
  const _assertBurnSchema: _BurnCheck["long_bad"] extends CountCol ? (_BurnCheck["ServiceName"] extends ColType<TStr, false> ? true : never) : never = true;
  assert.equal(_assertBurnSchema, true);
  // Missing by column throws E-NAME
  assert.throws(
    () => chBurnRef.pipe(otel.burnRateAlert({ by: "does_not_exist" })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );

  // 2d. histogramQuantiles uses formatPctLabel (0.9995 -> p99_95, 0.999 -> p99_9)
  const histLoc = toLocal(
    fromRows(
      [{ service: "api", explicit_bounds: [10, 100], bucket_counts: [50, 50, 0] }],
      { columns: { service: t.String, explicit_bounds: t.Array(t.Float64), bucket_counts: t.Array(t.UInt64) } },
    ),
  );
  const hqRows = histLoc.pipe(otel.histogramQuantiles({ quantiles: [0.999, 0.9995], by: "service" })).collect().toObjects();
  assert.ok("p99_9" in hqRows[0]! && "p99_95" in hqRows[0]!, "histogramQuantiles must use formatPctLabel naming");
});

// ===========================================================================
// Items 3, 11, 13: ops pack — sealedQueryStats, queryErrors, dictionaryHealth, schemas, roles
// ===========================================================================

test("§5.6, L8, L10, L12 [fixture]: (#810 Items 3, 11, 13) ops.sealedQueryStats supports chdb bytes() and Transport RowBinary/JSON; queryErrors honors opts.window & NULL remote; dictionaryHealth validates temporal; static schemas preserve nullability; roles attached", async () => {
  // 3a. sealedQueryStats: chdb.Session-like { bytes(): Uint8Array } (empty & populated) and raw Uint8Array
  const enc = new TextEncoder();
  const sampleJson = JSON.stringify({
    data: [
      {
        query_id: "q_orders",
        hash: "abc123",
        requests: "42",
        rps: 0.011667,
        p50_ms: 12.5,
        p95_ms: 48.2,
        p99_ms: 91.0,
        total_read_rows: "100000",
        total_read_bytes: "5000000",
        errors: "1",
      },
    ],
  });
  const chdbEmpty = {
    async queryAsync() {
      return { bytes: () => new Uint8Array(0) };
    },
  };
  const emptyRes = await ops.sealedQueryStats(chdbEmpty);
  assert.deepEqual(emptyRes.rows, []);

  let capturedBind: Record<string, unknown> | undefined;
  const chdbSession = {
    async queryAsync() {
      return { bytes: () => enc.encode(sampleJson) };
    },
    async queryBindAsync(_sql: string, params: Record<string, unknown>) {
      capturedBind = params;
      return enc.encode(sampleJson);
    },
  };
  const popRes = await ops.sealedQueryStats(chdbSession);
  assert.equal(popRes.rows.length, 1);
  assert.equal(popRes.rows[0]!.queryId, "q_orders");
  assert.equal(popRes.rows[0]!.requests, 42);
  assert.equal(popRes.rows[0]!.errors, 1);

  const boundRes = await ops.sealedQueryStats(chdbSession, { queryId: "q'orders", hash: "abc123" });
  assert.equal(boundRes.rows.length, 1);
  assert.equal(capturedBind?.["chdf_query_id"], "q'orders");
  assert.equal(capturedBind?.["chdf_hash"], "abc123");

  // 3b. sealedQueryStats: Transport.execute returning RowBinaryWithNamesAndTypes (including Nullable & LowCardinality)
  const rbBytes = encodeRowBinary(
    [
      { name: "query_id", type: "LowCardinality(String)" },
      { name: "hash", type: "String" },
      { name: "requests", type: "UInt64" },
      { name: "rps", type: "Float64" },
      { name: "p50_ms", type: "Nullable(Float64)" },
      { name: "p95_ms", type: "Float64" },
      { name: "p99_ms", type: "Float64" },
      { name: "total_read_rows", type: "UInt64" },
      { name: "total_read_bytes", type: "UInt64" },
      { name: "errors", type: "UInt64" },
    ],
    [
      {
        query_id: "q_rb",
        hash: "h_rb",
        requests: 99n,
        rps: 1.5,
        p50_ms: 8.25,
        p95_ms: 21.5,
        p99_ms: 55.0,
        total_read_rows: 12345n,
        total_read_bytes: 987654n,
        errors: 2n,
      },
    ],
  );
  let capturedTransportReq: TransportRequest | undefined;
  const rbTransport = {
    async execute(req: TransportRequest): Promise<TransportResponse> {
      capturedTransportReq = req;
      async function* gen() {
        yield rbBytes.subarray(0, 17);
        yield rbBytes.subarray(17);
      }
      return { codec: "row_binary", batches: gen() };
    },
  } as unknown as Transport;
  const rbRes = await ops.sealedQueryStats(rbTransport, { queryId: "q_rb", hash: "h_rb" });
  assert.equal(rbRes.rows.length, 1);
  assert.equal(rbRes.rows[0]!.queryId, "q_rb");
  assert.equal(rbRes.rows[0]!.requests, 99);
  closeTo(rbRes.rows[0]!.p50Ms, 8.25, 1e-9);
  assert.equal(rbRes.rows[0]!.totalReadBytes, 987654);
  assert.equal(rbRes.rows[0]!.errors, 2);
  assert.equal((capturedTransportReq!.query as { params: readonly { name: string; value: unknown }[] }).params.length, 2);

  // Also test Transport returning JSONCompact
  const jcTransport = {
    async execute(): Promise<TransportResponse> {
      const payload = enc.encode(
        JSON.stringify({
          meta: [
            { name: "query_id" }, { name: "hash" }, { name: "requests" }, { name: "rps" },
            { name: "p50_ms" }, { name: "p95_ms" }, { name: "p99_ms" },
            { name: "total_read_rows" }, { name: "total_read_bytes" }, { name: "errors" },
          ],
          data: [["q_jc", "h_jc", 7, 0.1, 1, 2, 3, 100, 200, 0]],
        }),
      );
      async function* gen() { yield payload; }
      return { codec: "json_compact", batches: gen() };
    },
  } as unknown as Transport;
  const jcRes = await ops.sealedQueryStats(jcTransport);
  assert.equal(jcRes.rows[0]!.queryId, "q_jc");
  assert.equal(jcRes.rows[0]!.requests, 7);

  // 3c. ops.queryErrors: honors opts.window in is_recent, future timestamps not recent, NULL remote preserved when includeRemote: false
  db.exec(`DROP TABLE IF EXISTS ${DB}.ops_errs`);
  db.exec(`
    CREATE TABLE ${DB}.ops_errs (
      name String,
      code Int32,
      value UInt64,
      last_error_time DateTime('UTC'),
      last_error_message String,
      remote Nullable(UInt8)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.ops_errs VALUES
      ('ERR_RECENT', 1, 5, '2026-06-15 11:55:00', 'recent', 0),
      ('ERR_NULL_REM', 2, 4, '2026-06-15 11:50:00', 'null remote', NULL),
      ('ERR_FUTURE', 3, 3, '2026-06-15 12:10:00', 'clock skew future', 0),
      ('ERR_REMOTE', 4, 2, '2026-06-15 11:55:00', 'remote err', 1),
      ('ERR_OLD', 5, 1, '2026-06-15 10:00:00', '2h ago', 0)
  `);
  const chErrRef = tableRef(DB, "ops_errs", {
    name: t.String,
    code: t.Int32,
    value: t.UInt64,
    last_error_time: t.DateTime("UTC"),
    last_error_message: t.String,
    remote: t.Nullable(t.UInt8),
  });
  const locErr = toLocal(
    fromRows(
      [
        { name: "ERR_RECENT", code: 1, value: 5, last_error_time: "2026-06-15T11:55:00Z", last_error_message: "recent", remote: 0 },
        { name: "ERR_NULL_REM", code: 2, value: 4, last_error_time: "2026-06-15T11:50:00Z", last_error_message: "null remote", remote: null },
        { name: "ERR_FUTURE", code: 3, value: 3, last_error_time: "2026-06-15T12:10:00Z", last_error_message: "clock skew future", remote: 0 },
        { name: "ERR_REMOTE", code: 4, value: 2, last_error_time: "2026-06-15T11:55:00Z", last_error_message: "remote err", remote: 1 },
        { name: "ERR_OLD", code: 5, value: 1, last_error_time: "2026-06-15T10:00:00Z", last_error_message: "2h ago", remote: 0 },
      ],
      {
        columns: {
          name: t.String,
          code: t.Int32,
          value: t.UInt64,
          last_error_time: t.DateTime("UTC"),
          last_error_message: t.String,
          remote: t.Nullable(t.UInt8),
        },
      },
    ),
  );

  const chQe = chErrRef.pipe(ops.queryErrors({ window: "15m", includeRemote: false }));
  const chQeRows = db.run(chQe, {}, {}, {}, FIXED_NOW);
  const locQeRows = locErr.pipe(ops.queryErrors({ window: "15m", includeRemote: false })).collect({ now: FIXED_NOW }).toObjects();
  assert.deepEqual(
    chQeRows.map((r) => [r["name"], boolVal(r["is_recent"])]),
    [
      ["ERR_RECENT", true],
      ["ERR_NULL_REM", true],
      ["ERR_FUTURE", false],
    ],
  );
  assert.deepEqual(
    locQeRows.map((r) => [r["name"], boolVal(r["is_recent"])]),
    [
      ["ERR_RECENT", true],
      ["ERR_NULL_REM", true],
      ["ERR_FUTURE", false],
    ],
  );

  // 3d. ops.dictionaryHealth rejects non-temporal lastUpdateCol
  const badDict = tableRef(DB, "bad_dict", {
    database: t.String,
    name: t.String,
    status: t.String,
    bytes_allocated: t.UInt64,
    element_count: t.UInt64,
    last_exception: t.String,
    last_successful_update_time: t.String,
  });
  assert.throws(
    () => badDict.pipe(ops.dictionaryHealth()),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 3e. Static schema nullability preservation across 5 ops schemas
  type NullRep = ReplicaHealthSchema<{
    readonly database: ColType<TStr, false>;
    readonly table: ColType<TStr, false>;
    readonly total_replicas: ColType<TInt<32, false>, true>;
    readonly active_replicas: ColType<TInt<32, false>, true>;
    readonly queue_size: ColType<TInt<32, false>, true>;
    readonly absolute_delay: ColType<TInt<32, false>, false>;
    readonly future_parts: ColType<TInt<32, false>, true>;
  }>;
  type NullDisk = DiskCacheHealthSchema<{
    readonly name: ColType<TStr, false>;
    readonly free_space: ColType<TInt<64, false>, true>;
    readonly total_space: ColType<TInt<64, false>, false>;
    readonly unreserved_space: ColType<TInt<64, false>, true>;
  }>;
  type NullDict = DictionaryHealthSchema<{
    readonly database: ColType<TStr, false>;
    readonly name: ColType<TStr, false>;
    readonly status: ColType<TStr, true>;
    readonly bytes_allocated: ColType<TInt<64, false>, true>;
    readonly element_count: ColType<TInt<64, false>, false>;
    readonly last_exception: ColType<TStr, true>;
    readonly load_factor: ColType<TFloat, true>;
  }>;
  type NullLive = LiveQueriesSchema<{
    readonly query_id: ColType<TStr, false>;
    readonly user: ColType<TStr, false>;
    readonly query: ColType<TStr, false>;
    readonly elapsed: ColType<TFloat, true>;
    readonly read_rows: ColType<TInt<64, false>, false>;
    readonly read_bytes: ColType<TInt<64, false>, false>;
    readonly memory_usage: ColType<TInt<64, true>, true>;
    readonly peak_memory_usage: ColType<TInt<64, true>, false>;
  }>;
  type NullErr = QueryErrorsSchema<{
    readonly name: ColType<TStr, false>;
    readonly code: ColType<TInt<32, true>, true>;
    readonly value: ColType<TInt<64, false>, true>;
    readonly last_error_time: ColType<TTime, false>;
    readonly last_error_message: ColType<TStr, false>;
  }>;
  const _nullChecks: [
    NullRep["total_replicas"]["nullable"],
    NullRep["replica_ratio"]["nullable"],
    NullRep["absolute_delay"]["nullable"],
    NullRep["future_parts"]["nullable"],
    NullDisk["used_space"]["nullable"],
    NullDisk["total_space"]["nullable"],
    NullDict["allocated_mib"]["nullable"],
    NullDict["element_count"]["nullable"],
    NullLive["elapsed"]["nullable"],
    NullLive["read_rows"]["nullable"],
    NullErr["code"]["nullable"],
    NullErr["count"]["nullable"],
  ] = [true, true, false, true, true, false, true, false, true, false, true, true];
  assert.equal(_nullChecks.length, 12);

  // 3f. Missing withRoles() annotations verified on slowQueries, replicaHealth, diskCacheHealth, dictionaryHealth
  const qlRef = tableRef(DB, "ql", {
    event_time: t.DateTime("UTC"),
    type: t.String,
    query_id: t.String,
    user: t.String,
    query_duration_ms: t.UInt64,
    read_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.Int64,
    log_comment: t.String,
    query: t.String,
  });
  const sq = qlRef.pipe(ops.slowQueries());
  assert.equal(sq.roles().roles.eventTime, "event_time");
  assert.equal(measureOf(sq, "query_duration_ms")?.kind, "nonAdditive");
  assert.equal(measureOf(sq, "read_rows")?.kind, "additive");
  assert.equal(measureOf(sq, "read_bytes")?.kind, "additive");
  assert.equal(measureOf(sq, "memory_usage")?.kind, "nonAdditive");

  const repRef = tableRef(DB, "rep", {
    database: t.String, table: t.String, is_readonly: t.UInt8, is_session_expired: t.UInt8,
    queue_size: t.UInt32, absolute_delay: t.UInt64, total_replicas: t.UInt8, active_replicas: t.UInt8,
    future_parts: t.UInt32, parts_to_check: t.UInt32, inserts_in_queue: t.UInt32, merges_in_queue: t.UInt32,
  });
  const rh = repRef.pipe(ops.replicaHealth());
  for (const col of ["future_parts", "parts_to_check", "inserts_in_queue", "merges_in_queue"]) {
    assert.equal(measureOf(rh, col)?.kind, "additive", `replicaHealth ${col} must be additive`);
  }

  const diskRef = tableRef(DB, "dsk", {
    name: t.String, free_space: t.UInt64, total_space: t.UInt64,
    unreserved_space: t.UInt64, keep_free_space: t.UInt64, cache_hits: t.UInt64, cache_misses: t.UInt64,
  });
  const dch = diskRef.pipe(ops.diskCacheHealth());
  assert.equal(measureOf(dch, "unreserved_space")?.kind, "additive");
  assert.equal(measureOf(dch, "unreserved_ratio")?.kind, "nonAdditive");
  assert.equal(measureOf(dch, "keep_free_space")?.kind, "additive");
  assert.equal(measureOf(dch, "cache_hits")?.kind, "additive");
  assert.equal(measureOf(dch, "cache_misses")?.kind, "additive");

  const dictRef = tableRef(DB, "dct", {
    database: t.String, name: t.String, status: t.String, bytes_allocated: t.UInt64,
    element_count: t.UInt64, last_exception: t.String, load_factor: t.Float64, loading_duration: t.Float64,
  });
  const dh = dictRef.pipe(ops.dictionaryHealth());
  assert.equal(measureOf(dh, "load_factor")?.kind, "nonAdditive");
  assert.equal(measureOf(dh, "loading_duration")?.kind, "nonAdditive");
});

// ===========================================================================
// Items 4 & 13: macro pack — periodEndSnapshot (no by, exact roles, tieBreakSeq) & convertCurrency
// ===========================================================================

test("§5.6, L11, L12 [fixture]: (#810 Items 4 & 13) macro.periodEndSnapshot works without by in mode=last, attaches roles in mode=exact, honors tieBreakSeq; convertCurrency tags return measures nonAdditive and honors fx tieBreakSeq", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.macro_pes`);
  db.exec(`CREATE TABLE ${DB}.macro_pes (dt Date, seq UInt32, val Float64) ENGINE = Memory`);
  db.exec(`
    INSERT INTO ${DB}.macro_pes VALUES
      ('2026-01-30', 1, 10.0),
      ('2026-01-30', 2, 11.5),
      ('2026-01-31', 1, 12.0),
      ('2026-02-27', 1, 20.0),
      ('2026-02-27', 2, 22.0)
  `);
  const chPesRef = tableRef(DB, "macro_pes", { dt: t.Date, seq: t.UInt32, val: t.Float64 })
    .withRoles({ eventTime: "dt", tieBreakSeq: "seq" });
  const locPes = toLocal(
    fromRows(
      [
        { dt: "2026-01-30", seq: 1, val: 10.0 },
        { dt: "2026-01-30", seq: 2, val: 11.5 },
        { dt: "2026-01-31", seq: 1, val: 12.0 },
        { dt: "2026-02-27", seq: 1, val: 20.0 },
        { dt: "2026-02-27", seq: 2, val: 22.0 },
      ],
      { columns: { dt: t.Date, seq: t.UInt32, val: t.Float64 } },
    ),
  ).withRoles({ eventTime: "dt", tieBreakSeq: "seq" });

  // mode: "last" WITHOUT `by` (previously crashed incoherent(roles) due to uniqueKeys without entityKeys!)
  const chLast = chPesRef.pipe(macro.periodEndSnapshot({ on: "dt", period: "month", mode: "last" }));
  verifySafePlan(chLast);
  assert.equal(chLast.roles().roles.eventTime, "period_end");
  assert.equal(chLast.roles().roles.uniqueOrder, true);
  const chLastRows = db.run(chLast);
  const locLastRows = locPes.pipe(macro.periodEndSnapshot({ on: "dt", period: "month", mode: "last" })).collect().toObjects();
  assert.equal(chLastRows.length, 2);
  assert.equal(locLastRows.length, 2);
  closeTo(chLastRows[0]!["val"], 12.0, 1e-9, "chdb Jan last");
  closeTo(locLastRows[0]!["val"], 12.0, 1e-9, "local Jan last");
  // Feb tied on 2026-02-27 -> tieBreakSeq picks seq=2 (22.0)
  closeTo(chLastRows[1]!["val"], 22.0, 1e-9, "chdb Feb last tieBreakSeq");
  closeTo(locLastRows[1]!["val"], 22.0, 1e-9, "local Feb last tieBreakSeq");

  // mode: "exact" attaches eventTime role
  const chExact = chPesRef.pipe(macro.periodEndSnapshot({ on: "dt", period: "month", mode: "exact" }));
  assert.equal(chExact.roles().roles.eventTime, "period_end");
  assert.equal(db.run(chExact).length, 1);

  // convertCurrency return measures tagged nonAdditive + fxRates tieBreakSeq
  const posRef = tableRef(DB, "cc_pos", { dt: t.Date, ccy: t.String, mv: t.Float64, loc_ret: t.Float64 })
    .withRoles({ eventTime: "dt" });
  const fxRef = tableRef(DB, "cc_fx", { dt: t.Date, seq: t.UInt32, ccy: t.String, spot: t.Float64, carry: t.Float64 })
    .withRoles({ eventTime: "dt", tieBreakSeq: "seq" });
  const ccPlan = posRef.pipe(
    macro.convertCurrency(fxRef, {
      value: "mv",
      baseCurrency: "USD",
      currency: "ccy",
      localReturn: "loc_ret",
      carryRate: "carry",
    }),
  );
  for (const col of ["local_return", "fx_return", "unhedged_return", "hedged_return"]) {
    assert.equal(measureOf(ccPlan, col)?.kind, "nonAdditive", `convertCurrency ${col} must be nonAdditive`);
  }
  assert.ok(ccPlan.sql().sql.includes("`seq`"), "convertCurrency must include fxRates tieBreakSeq in fx_return ordering");
});

// ===========================================================================
// Item 5: genai pack — retrievalMetrics, conversationSummary, costAttribution, agentTraceTree, withGenAiAttrs
// ===========================================================================

test("§5.6, L11, L12, S1 [fixture]: (#810 Item 5) genai.retrievalMetrics tz/NULL/validation, conversationSummary final-turn error + tieBreakSeq, costAttribution role, agentTraceTree FixedString/zero-root, withGenAiAttrs partial flat materialization", () => {
  // 5a. retrievalMetrics: non-UTC tz preserved, NULL hit excluded from denominator, sub-day Date & non-positive every rejected
  db.exec(`DROP TABLE IF EXISTS ${DB}.rag_tz`);
  db.exec(`
    CREATE TABLE ${DB}.rag_tz (
      Timestamp DateTime64(3, 'America/New_York'),
      retrieval_latency_ms Float64,
      chunks_retrieved UInt32,
      context_tokens UInt32,
      hit Nullable(Bool)
    ) ENGINE = Memory
  `);
  // 2026-01-16T02:00:00Z is 2026-01-15 21:00 EST (America/New_York)!
  // If UTC overrode America/New_York, row 1 and row 2 would land in DIFFERENT days; preserving America/New_York puts both in 2026-01-15!
  db.exec(`
    INSERT INTO ${DB}.rag_tz VALUES
      (toDateTime64('2026-01-15 15:00:00.000', 3, 'UTC'), 10.0, 4, 200, true),
      (toDateTime64('2026-01-16 02:00:00.000', 3, 'UTC'), 20.0, 4, 200, NULL),
      (toDateTime64('2026-01-16 03:00:00.000', 3, 'UTC'), 30.0, 4, 200, false)
  `);
  const chRagRef = tableRef(DB, "rag_tz", {
    Timestamp: t.DateTime64(3, "America/New_York"),
    retrieval_latency_ms: t.Float64,
    chunks_retrieved: t.UInt32,
    context_tokens: t.UInt32,
    hit: t.Nullable(t.Bool),
  });
  const locRag = toLocal(
    fromRows(
      [
        { Timestamp: "2026-01-15T15:00:00.000Z", retrieval_latency_ms: 10, chunks_retrieved: 4, context_tokens: 200, hit: true },
        { Timestamp: "2026-01-16T02:00:00.000Z", retrieval_latency_ms: 20, chunks_retrieved: 4, context_tokens: 200, hit: null },
        { Timestamp: "2026-01-16T03:00:00.000Z", retrieval_latency_ms: 30, chunks_retrieved: 4, context_tokens: 200, hit: false },
      ],
      {
        columns: {
          Timestamp: t.DateTime64(3, "America/New_York"),
          retrieval_latency_ms: t.Float64,
          chunks_retrieved: t.UInt32,
          context_tokens: t.UInt32,
          hit: t.Nullable(t.Bool),
        },
      },
    ),
  );
  const chRag = chRagRef.pipe(genai.retrievalMetrics({ every: "1d" }));
  const chRagRows = db.run(chRag);
  const locRagRows = locRag.pipe(genai.retrievalMetrics({ every: "1d" })).collect().toObjects();
  assert.equal(chRagRows.length, 1, "America/New_York column timezone must group all 3 rows into 2026-01-15 EST");
  assert.equal(locRagRows.length, 1);
  // hit = [true, null, false] -> 1 / 2 = 0.5 (NULL excluded from denominator!)
  closeTo(chRagRows[0]!["hit_rate"], 0.5, 1e-9, "chdb retrievalMetrics NULL hit excluded");
  closeTo(locRagRows[0]!["hit_rate"], 0.5, 1e-9, "local retrievalMetrics NULL hit excluded");

  // Validation: non-positive every & sub-day Date rejected
  assert.throws(
    () => chRagRef.pipe(genai.retrievalMetrics({ every: "0s" })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  const dateRag = tableRef(DB, "rag_date", {
    Timestamp: t.Date,
    retrieval_latency_ms: t.Float64,
    chunks_retrieved: t.UInt32,
    context_tokens: t.UInt32,
  });
  assert.throws(
    () => dateRag.pipe(genai.retrievalMetrics({ every: "1h" })),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 5b. conversationSummary: final-turn ended_with_error + tieBreakSeq
  db.exec(`DROP TABLE IF EXISTS ${DB}.conv_turns`);
  db.exec(`
    CREATE TABLE ${DB}.conv_turns (
      session_id String,
      timestamp DateTime('UTC'),
      seq UInt32,
      total_tokens UInt32,
      status String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.conv_turns VALUES
      ('s_recovered', '2026-06-01 10:00:00', 1, 100, 'ERROR'),
      ('s_recovered', '2026-06-01 10:00:00', 2, 250, 'OK'),
      ('s_failed',    '2026-06-01 10:00:00', 1, 100, 'OK'),
      ('s_failed',    '2026-06-01 10:00:00', 2, 300, 'ERROR')
  `);
  const chConvRef = tableRef(DB, "conv_turns", {
    session_id: t.String,
    timestamp: t.DateTime("UTC"),
    seq: t.UInt32,
    total_tokens: t.UInt32,
    status: t.String,
  }).withRoles({ eventTime: "timestamp", tieBreakSeq: "seq" });
  const locConv = toLocal(
    fromRows(
      [
        { session_id: "s_recovered", timestamp: "2026-06-01T10:00:00Z", seq: 1, total_tokens: 100, status: "ERROR" },
        { session_id: "s_recovered", timestamp: "2026-06-01T10:00:00Z", seq: 2, total_tokens: 250, status: "OK" },
        { session_id: "s_failed", timestamp: "2026-06-01T10:00:00Z", seq: 1, total_tokens: 100, status: "OK" },
        { session_id: "s_failed", timestamp: "2026-06-01T10:00:00Z", seq: 2, total_tokens: 300, status: "ERROR" },
      ],
      { columns: { session_id: t.String, timestamp: t.DateTime("UTC"), seq: t.UInt32, total_tokens: t.UInt32, status: t.String } },
    ),
  ).withRoles({ eventTime: "timestamp", tieBreakSeq: "seq" });

  const chConvRows = db.run(chConvRef.pipe(genai.conversationSummary()).sortBy("session_id"));
  const locConvRows = locConv.pipe(genai.conversationSummary()).sortBy("session_id").collect().toObjects();
  // s_failed (idx 0): ended_with_error = true, last_turn_tokens = 300
  // s_recovered (idx 1): ended_with_error = false (earlier turn failed, final turn OK!), last_turn_tokens = 250
  assert.equal(boolVal(chConvRows[0]!["ended_with_error"]), true);
  assert.equal(boolVal(locConvRows[0]!["ended_with_error"]), true);
  assert.equal(boolVal(chConvRows[1]!["ended_with_error"]), false);
  assert.equal(boolVal(locConvRows[1]!["ended_with_error"]), false);
  closeTo(chConvRows[1]!["last_turn_tokens"], 250, 1e-9);
  closeTo(locConvRows[1]!["last_turn_tokens"], 250, 1e-9);

  // 5c. agentTraceTree: FixedString(16) NUL-padded SpanId/ParentSpanId and "0000000000000000" root
  db.exec(`DROP TABLE IF EXISTS ${DB}.agent_fs16`);
  db.exec(`
    CREATE TABLE ${DB}.agent_fs16 (
      TraceId String,
      SpanId FixedString(16),
      ParentSpanId FixedString(16),
      Timestamp DateTime64(3, 'UTC'),
      Duration UInt64,
      SpanName String
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.agent_fs16 VALUES
      ('tr1', 'root_span', '0000000000000000', toDateTime64('2026-06-01 00:00:00.000', 3, 'UTC'), 10000000, 'chat'),
      ('tr1', 'child_1',   'root_span',        toDateTime64('2026-06-01 00:00:01.000', 3, 'UTC'), 5000000,  'execute_tool'),
      ('tr1', 'grand_1',   'child_1',          toDateTime64('2026-06-01 00:00:02.000', 3, 'UTC'), 2000000,  'chat')
  `);
  const chTreeRef = tableRef(DB, "agent_fs16", {
    TraceId: t.String,
    SpanId: t.FixedString(16),
    ParentSpanId: t.FixedString(16),
    Timestamp: t.DateTime64(3, "UTC"),
    Duration: t.UInt64,
    SpanName: t.String,
  });
  const locTree = toLocal(
    fromRows(
      [
        { TraceId: "tr1", SpanId: "root_span\0\0\0\0\0\0\0", ParentSpanId: "0000000000000000", Timestamp: "2026-06-01T00:00:00.000Z", Duration: 10_000_000, SpanName: "chat" },
        { TraceId: "tr1", SpanId: "child_1\0\0\0\0\0\0\0\0\0", ParentSpanId: "root_span\0\0\0\0\0\0\0", Timestamp: "2026-06-01T00:00:01.000Z", Duration: 5_000_000, SpanName: "execute_tool" },
        { TraceId: "tr1", SpanId: "grand_1\0\0\0\0\0\0\0\0\0", ParentSpanId: "child_1\0\0\0\0\0\0\0\0\0", Timestamp: "2026-06-01T00:00:02.000Z", Duration: 2_000_000, SpanName: "chat" },
      ],
      {
        columns: {
          TraceId: t.String,
          SpanId: t.String,
          ParentSpanId: t.String,
          Timestamp: t.DateTime64(3, "UTC"),
          Duration: t.UInt64,
          SpanName: t.String,
        },
      },
    ),
  );
  const chTreeRows = db.run(chTreeRef.pipe(genai.agentTraceTree({ operation: "SpanName" })));
  const locTreeRows = locTree.pipe(genai.agentTraceTree({ operation: "SpanName" })).collect().toObjects();
  assert.equal(num(chTreeRows[0]!["max_depth"]), 2, "chdb FixedString(16) + zero-root depth must be 2");
  assert.equal(num(locTreeRows[0]!["max_depth"]), 2, "local FixedString(16) + zero-root depth must be 2");
  assert.equal(chTreeRows[0]!["root_operation"], "chat");
  assert.equal(locTreeRows[0]!["root_operation"], "chat");

  // 5d. withGenAiAttrs: partial flat table materializes missing cols as typed NULLs on both chdb & LocalFrame
  db.exec(`DROP TABLE IF EXISTS ${DB}.partial_flat`);
  db.exec(`CREATE TABLE ${DB}.partial_flat (model String, input_tokens Int64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.partial_flat VALUES ('gpt-4o', 500)`);
  const chPartRef = tableRef(DB, "partial_flat", { model: t.String, input_tokens: t.Int64 });
  const locPart = toLocal(fromRows([{ model: "gpt-4o", input_tokens: 500 }], { columns: { model: t.String, input_tokens: t.Int64 } }));
  const chPartRows = db.run(chPartRef.pipe(genai.withGenAiAttrs()));
  const locPartRows = locPart.pipe(genai.withGenAiAttrs()).collect().toObjects();
  const locPartRow = locPartRows[0]! as unknown as Record<string, unknown>;
  for (const col of ["system", "operation", "output_tokens", "cached_tokens", "finish_reasons", "ttft_ms"]) {
    assert.equal(chPartRows[0]![col], null, `chdb partial flat must materialize ${col}=null`);
    assert.equal(locPartRow[col], null, `local partial flat must materialize ${col}=null`);
  }
});

// ===========================================================================
// Items 6 & 13: qf pack — impliedVol, zSpread, periodReturns, diff/grad, withBsGreeks, stressGrid
// ===========================================================================

test("§5.6, L11, L12, S1 [fixture]: (#810 Items 6 & 13) qf.impliedVol & zSpread guard Nullable/NaN/Inf/non-positive inputs; qf.diff propagates NULL; qf.periodReturns/withBsGreeks/stressGrid attach roles", () => {
  // 6a. impliedVol: Nullable/non-positive/NaN/Inf inputs -> non-null Bool iv_converged = false, iv = null
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_iv_edge`);
  db.exec(`
    CREATE TABLE ${DB}.qf_iv_edge (
      id UInt32,
      px Nullable(Float64),
      S Nullable(Float64),
      K Nullable(Float64),
      r Nullable(Float64),
      T Nullable(Float64)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.qf_iv_edge VALUES
      (1, 10.450583572185565, 100.0, 100.0, 0.05, 1.0),
      (2, NULL,               100.0, 100.0, 0.05, 1.0),
      (3, 10.0,               -5.0,  100.0, 0.05, 1.0),
      (4, 10.0,               100.0, 100.0, nan,  1.0),
      (5, 10.0,               100.0, 100.0, 0.05, inf),
      (6, 0.0,                100.0, 100.0, 0.05, 1.0)
  `);
  const chIvRef = tableRef(DB, "qf_iv_edge", {
    id: t.UInt32,
    px: t.Nullable(t.Float64),
    S: t.Nullable(t.Float64),
    K: t.Nullable(t.Float64),
    r: t.Nullable(t.Float64),
    T: t.Nullable(t.Float64),
  });
  const locIv = toLocal(
    fromRows(
      [
        { id: 1, px: 10.450583572185565, S: 100, K: 100, r: 0.05, T: 1 },
        { id: 2, px: null, S: 100, K: 100, r: 0.05, T: 1 },
        { id: 3, px: 10, S: -5, K: 100, r: 0.05, T: 1 },
        { id: 4, px: 10, S: 100, K: 100, r: Number.NaN, T: 1 },
        { id: 5, px: 10, S: 100, K: 100, r: 0.05, T: Number.POSITIVE_INFINITY },
        { id: 6, px: 0, S: 100, K: 100, r: 0.05, T: 1 },
      ],
      { columns: { id: t.UInt32, px: t.Nullable(t.Float64), S: t.Nullable(t.Float64), K: t.Nullable(t.Float64), r: t.Nullable(t.Float64), T: t.Nullable(t.Float64) } },
    ),
  );
  const chIvPlan = chIvRef.pipe(qf.impliedVol({ price: "px", spot: "S", strike: "K", rate: "r", time: "T", iterations: 6 })).sortBy("id");
  verifySafePlan(chIvPlan);
  const chIvRows = db.run(chIvPlan);
  const locIvRows = locIv.pipe(qf.impliedVol({ price: "px", spot: "S", strike: "K", rate: "r", time: "T", iterations: 6 })).sortBy("id").collect().toObjects();
  assert.equal(boolVal(chIvRows[0]!["iv_converged"]), true);
  assert.equal(boolVal(locIvRows[0]!["iv_converged"]), true);
  closeTo(chIvRows[0]!["iv"], 0.2, 1e-6);
  closeTo(locIvRows[0]!["iv"], 0.2, 1e-6);
  for (let i = 1; i < 6; i++) {
    assert.equal(chIvRows[i]!["iv"], null, `chdb row ${i + 1} iv must be null`);
    assert.equal(locIvRows[i]!["iv"], null, `local row ${i + 1} iv must be null`);
    assert.equal(boolVal(chIvRows[i]!["iv_converged"]), false, `chdb row ${i + 1} iv_converged must be false (not null)`);
    assert.equal(boolVal(locIvRows[i]!["iv_converged"]), false, `local row ${i + 1} iv_converged must be false (not null)`);
  }

  // 6b. zSpread (fixed-bond mode): NULL / NaN / +Inf zeroRate yields { z_spread: null, z_spread_converged: false }
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_zs_edge`);
  db.exec(`
    CREATE TABLE ${DB}.qf_zs_edge (
      id UInt32,
      px Float64,
      c Float64,
      T Float64,
      z0 Nullable(Float64)
    ) ENGINE = Memory
  `);
  db.exec(`
    INSERT INTO ${DB}.qf_zs_edge VALUES
      (1, 100.0, 0.05, 5.0, 0.03),
      (2, 100.0, 0.05, 5.0, NULL),
      (3, 100.0, 0.05, 5.0, nan),
      (4, 100.0, 0.05, 5.0, inf)
  `);
  const chZsRef = tableRef(DB, "qf_zs_edge", { id: t.UInt32, px: t.Float64, c: t.Float64, T: t.Float64, z0: t.Nullable(t.Float64) });
  const locZs = toLocal(
    fromRows(
      [
        { id: 1, px: 100, c: 0.05, T: 5, z0: 0.03 },
        { id: 2, px: 100, c: 0.05, T: 5, z0: null },
        { id: 3, px: 100, c: 0.05, T: 5, z0: Number.NaN },
        { id: 4, px: 100, c: 0.05, T: 5, z0: Number.POSITIVE_INFINITY },
      ],
      { columns: { id: t.UInt32, px: t.Float64, c: t.Float64, T: t.Float64, z0: t.Nullable(t.Float64) } },
    ),
  );
  const chZsRows = db.run(chZsRef.pipe(qf.zSpread({ price: "px", couponRate: "c", maturity: "T", zeroRate: "z0", iterations: 6 })).sortBy("id"));
  const locZsRows = locZs.pipe(qf.zSpread({ price: "px", couponRate: "c", maturity: "T", zeroRate: "z0", iterations: 6 })).sortBy("id").collect().toObjects();
  assert.equal(boolVal(chZsRows[0]!["z_spread_converged"]), true);
  assert.equal(boolVal(locZsRows[0]!["z_spread_converged"]), true);
  closeTo(chZsRows[0]!["z_spread"], 0.02, 1e-6);
  closeTo(locZsRows[0]!["z_spread"], 0.02, 1e-6);
  for (let i = 1; i < 4; i++) {
    assert.equal(chZsRows[i]!["z_spread"], null, `chdb zSpread row ${i + 1} must be null`);
    assert.equal(locZsRows[i]!["z_spread"], null, `local zSpread row ${i + 1} must be null`);
    assert.equal(boolVal(chZsRows[i]!["z_spread_converged"]), false, `chdb zSpread row ${i + 1} converged must be false`);
    assert.equal(boolVal(locZsRows[i]!["z_spread_converged"]), false, `local zSpread row ${i + 1} converged must be false`);
  }

  // 6c. qf.diff & qf.grad: NULL literal and omitted when() otherwise branch propagate NULL (not 0)
  db.exec(`DROP TABLE IF EXISTS ${DB}.qf_diff_null`);
  db.exec(`CREATE TABLE ${DB}.qf_diff_null (id UInt32, x Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qf_diff_null VALUES (1, 3.0), (2, -2.0)`);
  const chDiffRef = tableRef(DB, "qf_diff_null", { id: t.UInt32, x: t.Float64 });
  const locDiff = toLocal(fromRows([{ id: 1, x: 3 }, { id: 2, x: -2 }], { columns: { id: t.UInt32, x: t.Float64 } }));
  const addDerivs = <F extends Frame<any> | LocalFrame<any>>(f: F): F =>
    f.assign((r: any) => ({
      d_null_lit: qf.diff(lit(null, t.Nullable(t.Float64)) as any, r.x),
      d_null_mul: qf.diff(r.x.mul(lit(null, t.Nullable(t.Float64))) as any, r.x),
      d_when_omit: qf.diff(when([[r.x.gt(0), r.x.mul(r.x)]]) as any, r.x),
    })) as F;
  const chDiffRows = db.run(addDerivs(chDiffRef).sortBy("id"));
  const locDiffRows = addDerivs(locDiff).sortBy("id").collect().toObjects() as unknown as readonly Record<string, unknown>[];
  assert.equal(chDiffRows[0]!["d_null_lit"], null);
  assert.equal(locDiffRows[0]!["d_null_lit"], null);
  assert.equal(chDiffRows[0]!["d_null_mul"], null);
  assert.equal(locDiffRows[0]!["d_null_mul"], null);
  closeTo(chDiffRows[0]!["d_when_omit"], 6.0, 1e-9, "chdb when branch x=3 -> d(x^2)/dx = 6");
  closeTo(locDiffRows[0]!["d_when_omit"], 6.0, 1e-9, "local when branch x=3 -> d(x^2)/dx = 6");
  assert.equal(chDiffRows[1]!["d_when_omit"], null, "chdb omitted otherwise branch must be NULL, not 0");
  assert.equal(locDiffRows[1]!["d_when_omit"], null, "local omitted otherwise branch must be NULL, not 0");

  // 6d. Roles on qf.periodReturns, qf.withBsGreeks, and qf.stressGrid
  const prRef = tableRef(DB, "pr_roles", { dt: t.Date, nav: t.Float64 });
  const prPlan = prRef.pipe(qf.periodReturns({ on: "dt", price: "nav", period: "month" }));
  assert.equal(measureOf(prPlan, "period_return")?.kind, "nonAdditive");

  const bsRef = tableRef(DB, "bs_roles", { spot: t.Float64, strike: t.Float64, vol: t.Float64, time: t.Float64 });
  const bsPlan = bsRef.pipe(qf.withBsGreeks({ spot: "spot", strike: "strike", rate: 0.05, vol: "vol", time: "time" }));
  for (const g of ["price", "delta", "gamma", "vega", "theta", "rho", "vanna", "volga", "charm", "speed"]) {
    assert.equal(measureOf(bsPlan, g)?.kind, "nonAdditive", `withBsGreeks ${g} must be nonAdditive`);
  }

  const holdRef = tableRef(DB, "sg_hold", { book: t.String, mv: t.Float64, dv01: t.Float64 });
  const scenRef = tableRef(DB, "sg_scen", { scenario: t.String, rate_bps: t.Float64 });
  const sgPlan = holdRef.pipe(qf.stressGrid(scenRef, { marketValue: "mv", dv01: "dv01", by: "book" }));
  for (const p of ["rate_pnl", "credit_pnl", "equity_pnl", "vol_pnl", "fx_pnl", "total_pnl"]) {
    assert.equal(measureOf(sgPlan, p)?.kind, "additive", `stressGrid ${p} must be additive`);
  }
});

// ===========================================================================
// Items 7 & 12: analytics.userPaths, analytics.cohortLtv, analytics.abTest, futures.continuousReturns
// ===========================================================================

test("§5.6, L11, S1 [fixture]: (#810 Items 7 & 12) analytics.userPaths works unannotated + NULL ts/event + share before minCount; cohortLtv deduplicates entity in by; abTest ignores NaN/Inf; futures.continuousReturns non-null roll_flag", () => {
  // 7a. analytics.userPaths: unannotated frame (zero E-ORDER!), NULL timestamp dropped, NULL vs "null" distinct, share before minCount
  db.exec(`DROP TABLE IF EXISTS ${DB}.ana_up`);
  db.exec(`CREATE TABLE ${DB}.ana_up (user_id String, ts Nullable(DateTime('UTC')), event Nullable(String)) ENGINE = Memory`);
  db.exec(`
    INSERT INTO ${DB}.ana_up VALUES
      ('u1', '2026-01-01 10:00:00', 'view'),
      ('u1', '2026-01-01 10:01:00', NULL),
      ('u1', '2026-01-01 10:02:00', 'buy'),
      ('u2', '2026-01-01 10:00:00', 'view'),
      ('u2', '2026-01-01 10:01:00', NULL),
      ('u2', '2026-01-01 10:02:00', 'buy'),
      ('u3', '2026-01-01 10:00:00', 'view'),
      ('u3', '2026-01-01 10:01:00', 'null'),
      ('u3', '2026-01-01 10:02:00', 'buy'),
      ('u4', '2026-01-01 10:00:00', 'solo'),
      ('u4', NULL,                  'dropped_null_ts')
  `);
  const chUpRef = tableRef(DB, "ana_up", { user_id: t.String, ts: t.Nullable(t.DateTime("UTC")), event: t.Nullable(t.String) });
  const locUp = toLocal(
    fromRows(
      [
        { user_id: "u1", ts: "2026-01-01T10:00:00Z", event: "view" },
        { user_id: "u1", ts: "2026-01-01T10:01:00Z", event: null },
        { user_id: "u1", ts: "2026-01-01T10:02:00Z", event: "buy" },
        { user_id: "u2", ts: "2026-01-01T10:00:00Z", event: "view" },
        { user_id: "u2", ts: "2026-01-01T10:01:00Z", event: null },
        { user_id: "u2", ts: "2026-01-01T10:02:00Z", event: "buy" },
        { user_id: "u3", ts: "2026-01-01T10:00:00Z", event: "view" },
        { user_id: "u3", ts: "2026-01-01T10:01:00Z", event: "null" },
        { user_id: "u3", ts: "2026-01-01T10:02:00Z", event: "buy" },
        { user_id: "u4", ts: "2026-01-01T10:00:00Z", event: "solo" },
        { user_id: "u4", ts: null, event: "dropped_null_ts" },
      ],
      { columns: { user_id: t.String, ts: t.Nullable(t.DateTime("UTC")), event: t.Nullable(t.String) } },
    ),
  );
  // minCount: 1 verifies NULL vs "null" distinctness and NULL ts dropped
  const chUpAll = chUpRef.pipe(analytics.userPaths({ maxSteps: 3, minCount: 1 }));
  verifySafePlan(chUpAll);
  const chUpAllRows = db.run(chUpAll);
  const locUpAllRows = locUp.pipe(analytics.userPaths({ maxSteps: 3, minCount: 1 })).collect().toObjects();
  assert.deepEqual(chUpAllRows.map((r) => r["path"]), ["view -> <null> -> buy", "solo", "view -> null -> buy"]);
  assert.deepEqual(locUpAllRows.map((r) => r["path"]), ["view -> <null> -> buy", "solo", "view -> null -> buy"]);

  // minCount: 2 keeps only "view -> <null> -> buy" (2 / 4 = 0.5 share, NOT 2 / 2 = 1.0!)
  const chUpFilt = db.run(chUpRef.pipe(analytics.userPaths({ maxSteps: 3, minCount: 2 })));
  const locUpFilt = locUp.pipe(analytics.userPaths({ maxSteps: 3, minCount: 2 })).collect().toObjects();
  assert.equal(chUpFilt.length, 1);
  assert.equal(locUpFilt.length, 1);
  closeTo(chUpFilt[0]!["share"], 0.5, 1e-9, "chdb userPaths share computed before minCount");
  closeTo(locUpFilt[0]!["share"], 0.5, 1e-9, "local userPaths share computed before minCount");

  // 7b. analytics.cohortLtv: by includes entity -> zero E-DUPCOL
  db.exec(`DROP TABLE IF EXISTS ${DB}.ana_cltv`);
  db.exec(`CREATE TABLE ${DB}.ana_cltv (user_id String, ts Date, cohort_dt Date, revenue Float64) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ana_cltv VALUES ('u1', '2026-01-10', '2026-01-01', 50), ('u1', '2026-02-10', '2026-01-01', 30)`);
  const chCltvRef = tableRef(DB, "ana_cltv", { user_id: t.String, ts: t.Date, cohort_dt: t.Date, revenue: t.Float64 });
  const locCltv = toLocal(
    fromRows(
      [
        { user_id: "u1", ts: "2026-01-10", cohort_dt: "2026-01-01", revenue: 50 },
        { user_id: "u1", ts: "2026-02-10", cohort_dt: "2026-01-01", revenue: 30 },
      ],
      { columns: { user_id: t.String, ts: t.Date, cohort_dt: t.Date, revenue: t.Float64 } },
    ),
  );
  for (const cohortTime of [undefined, "cohort_dt"] as const) {
    const chCltvRows = db.run(chCltvRef.pipe(analytics.cohortLtv({ entity: "user_id", by: "user_id", unit: "month", ...(cohortTime ? { cohortTime } : {}) })));
    const locCltvRows = locCltv.pipe(analytics.cohortLtv({ entity: "user_id", by: "user_id", unit: "month", ...(cohortTime ? { cohortTime } : {}) })).collect().toObjects();
    assert.equal(chCltvRows.length, 2);
    assert.equal(locCltvRows.length, 2);
    closeTo(chCltvRows[1]!["ltv"], 80, 1e-9);
    closeTo(locCltvRows[1]!["ltv"], 80, 1e-9);
  }

  // 7c. analytics.abTest: NaN/Inf ignored in BOTH numeric proportion mode and continuous Welch mode
  db.exec(`DROP TABLE IF EXISTS ${DB}.ana_ab`);
  db.exec(`CREATE TABLE ${DB}.ana_ab (variant String, conv Float64, rev Float64) ENGINE = Memory`);
  db.exec(`
    INSERT INTO ${DB}.ana_ab VALUES
      ('control', 1.0, 10.0), ('control', 0.0, 20.0), ('control', nan, nan), ('control', inf, inf),
      ('treat',   1.0, 30.0), ('treat',   1.0, 40.0), ('treat',   -inf, -inf)
  `);
  const chAbRef = tableRef(DB, "ana_ab", { variant: t.String, conv: t.Float64, rev: t.Float64 });
  const locAb = toLocal(
    fromRows(
      [
        { variant: "control", conv: 1, rev: 10 },
        { variant: "control", conv: 0, rev: 20 },
        { variant: "control", conv: Number.NaN, rev: Number.NaN },
        { variant: "control", conv: Number.POSITIVE_INFINITY, rev: Number.POSITIVE_INFINITY },
        { variant: "treat", conv: 1, rev: 30 },
        { variant: "treat", conv: 1, rev: 40 },
        { variant: "treat", conv: Number.NEGATIVE_INFINITY, rev: Number.NEGATIVE_INFINITY },
      ],
      { columns: { variant: t.String, conv: t.Float64, rev: t.Float64 } },
    ),
  );
  const chProp = db.run(chAbRef.pipe(analytics.abTest({ converted: "conv" })));
  const locProp = locAb.pipe(analytics.abTest({ converted: "conv" })).collect().toObjects();
  assert.equal(num(chProp[0]!["n"]), 2);
  assert.equal(num(locProp[0]!["n"]), 2);
  closeTo(chProp[0]!["rate"], 0.5, 1e-9);
  closeTo(locProp[0]!["rate"], 0.5, 1e-9);
  assert.equal(num(chProp[1]!["n"]), 2);
  assert.equal(num(locProp[1]!["n"]), 2);
  closeTo(chProp[1]!["rate"], 1.0, 1e-9);
  closeTo(locProp[1]!["rate"], 1.0, 1e-9);

  const chCont = db.run(chAbRef.pipe(analytics.abTest({ metric: "rev" })));
  const locCont = locAb.pipe(analytics.abTest({ metric: "rev" })).collect().toObjects();
  assert.equal(num(chCont[0]!["n"]), 2);
  assert.equal(num(locCont[0]!["n"]), 2);
  closeTo(chCont[0]!["mean"], 15, 1e-9);
  closeTo(locCont[0]!["mean"], 15, 1e-9);
  closeTo(chCont[1]!["mean"], 35, 1e-9);
  closeTo(locCont[1]!["mean"], 35, 1e-9);

  // 12. futures.continuousReturns: Nullable(String) contract with NULL emits roll_flag: false (never null)
  db.exec(`DROP TABLE IF EXISTS ${DB}.fut_null_c`);
  db.exec(`CREATE TABLE ${DB}.fut_null_c (dt Date, contract Nullable(String), close Float64) ENGINE = Memory`);
  db.exec(`
    INSERT INTO ${DB}.fut_null_c VALUES
      ('2026-01-01', 'CLH26', 70.0),
      ('2026-01-02', NULL,    71.0),
      ('2026-01-03', 'CLJ26', 72.0)
  `);
  const chFutRef = tableRef(DB, "fut_null_c", { dt: t.Date, contract: t.Nullable(t.String), close: t.Float64 })
    .withRoles({ eventTime: "dt", uniqueOrder: true });
  const locFut = toLocal(
    fromRows(
      [
        { dt: "2026-01-01", contract: "CLH26", close: 70 },
        { dt: "2026-01-02", contract: null, close: 71 },
        { dt: "2026-01-03", contract: "CLJ26", close: 72 },
      ],
      { columns: { dt: t.Date, contract: t.Nullable(t.String), close: t.Float64 } },
    ),
  ).withRoles({ eventTime: "dt", uniqueOrder: true });
  const chFutRows = db.run(chFutRef.pipe(futures.continuousReturns({ close: "close", contract: "contract", orderBy: "dt" })).sortBy("dt"));
  const locFutRows = locFut.pipe(futures.continuousReturns({ close: "close", contract: "contract", orderBy: "dt" })).sortBy("dt").collect().toObjects();
  for (let i = 0; i < 3; i++) {
    assert.equal(boolVal(chFutRows[i]!["roll_flag"]), false, `chdb row ${i} roll_flag must be false (never null)`);
    assert.equal(boolVal(locFutRows[i]!["roll_flag"]), false, `local row ${i} roll_flag must be false (never null)`);
  }
});

// ===========================================================================
// Item 8: Systemic tieBreakSeq propagation across ALL 17+ ordered pack call sites
// ===========================================================================

test("§5.6, L11, S2 [fixture]: (#810 Item 8) Systemic tieBreakSeq propagation appends tieBreakSeq across all 17+ ordered pack call sites for both { on } and { orderBy: [asc()] } on chdb and LocalFrame", () => {
  db.exec(`DROP TABLE IF EXISTS ${DB}.tb_panel`);
  db.exec(`
    CREATE TABLE ${DB}.tb_panel (
      sym String,
      dt Date,
      seq UInt32,
      season UInt32,
      contract String,
      close Float64,
      prev_close Float64,
      high Float64,
      low Float64,
      ret Float64,
      mkt Float64,
      weight Float64,
      long_pos Float64,
      short_pos Float64,
      oi Float64,
      actual Float64,
      expected Float64
    ) ENGINE = Memory
  `);
  // Tied timestamps on 2026-01-01 (seq 1, 2) and 2026-01-02 (seq 1, 2) inserted intentionally OUT OF SEQ ORDER
  // so that ignoring tieBreakSeq would be non-deterministic or fail E-ORDER!
  const rawRows = [
    { sym: "A", dt: "2026-01-01", seq: 2, season: 1, contract: "F1", close: 110, prev_close: 108, high: 112, low: 106, ret: 0.10, mkt: 0.05, weight: 0.6, long_pos: 120, short_pos: 40, oi: 200, actual: 2.5, expected: 2.0 },
    { sym: "A", dt: "2026-01-01", seq: 1, season: 1, contract: "F1", close: 100, prev_close: 100, high: 105, low: 98,  ret: 0.02, mkt: 0.01, weight: 0.5, long_pos: 100, short_pos: 50, oi: 200, actual: 2.1, expected: 2.0 },
    { sym: "A", dt: "2026-01-02", seq: 2, season: 1, contract: "F2", close: 105, prev_close: 104, high: 108, low: 101, ret: -0.04, mkt: -0.02, weight: 0.4, long_pos: 90,  short_pos: 60, oi: 200, actual: 1.8, expected: 2.0 },
    { sym: "A", dt: "2026-01-02", seq: 1, season: 1, contract: "F1", close: 120, prev_close: 115, high: 125, low: 115, ret: 0.09, mkt: 0.04, weight: 0.7, long_pos: 150, short_pos: 30, oi: 200, actual: 2.9, expected: 2.0 },
    { sym: "A", dt: "2026-01-03", seq: 1, season: 1, contract: "F2", close: 130, prev_close: 128, high: 135, low: 125, ret: 0.08, mkt: 0.03, weight: 0.5, long_pos: 160, short_pos: 20, oi: 200, actual: 3.1, expected: 2.0 },
  ];
  const insertVals = rawRows
    .map(
      (r) =>
        `('${r.sym}','${r.dt}',${r.seq},${r.season},'${r.contract}',${r.close},${r.prev_close},${r.high},${r.low},${r.ret},${r.mkt},${r.weight},${r.long_pos},${r.short_pos},${r.oi},${r.actual},${r.expected})`,
    )
    .join(",");
  db.exec(`INSERT INTO ${DB}.tb_panel VALUES ${insertVals}`);

  const cols = {
    sym: t.String, dt: t.Date, seq: t.UInt32, season: t.UInt32, contract: t.String,
    close: t.Float64, prev_close: t.Float64, high: t.Float64, low: t.Float64,
    ret: t.Float64, mkt: t.Float64, weight: t.Float64, long_pos: t.Float64,
    short_pos: t.Float64, oi: t.Float64, actual: t.Float64, expected: t.Float64,
  };
  const rolesCfg = { entityKeys: ["sym"] as const, eventTime: "dt" as const, tieBreakSeq: "seq" as const, uniqueOrder: true as const };
  const chF = tableRef(DB, "tb_panel", cols).withRoles(rolesCfg);
  const locF = toLocal(fromRows(rawRows, { columns: cols })).withRoles(rolesCfg);

  const cases: { name: string; build: (f: typeof chF) => any; checkCol: string; sortCols?: string[] }[] = [
    { name: "futures.continuousReturns(on)", build: (f) => f.pipe(futures.continuousReturns({ close: "close", contract: "contract", on: "dt" })), checkCol: "return" },
    { name: "futures.continuousReturns(orderBy:[asc])", build: (f) => f.pipe(futures.continuousReturns({ close: "close", contract: "contract", orderBy: [asc("dt")] })), checkCol: "return" },
    { name: "futures.panamaAdjust(on)", build: (f) => f.pipe(futures.panamaAdjust({ close: "close", contract: "contract", prevContractClose: "prev_close", on: "dt" })), checkCol: "panama_close" },
    { name: "futures.seasonalZScore(on)", build: (f) => f.pipe(futures.seasonalZScore({ value: "close", seasonKey: "season", on: "dt", years: 3, minPeriods: 2 })), checkCol: "seasonal_z" },
    { name: "futures.cotIndex(orderBy:[asc])", build: (f) => f.pipe(futures.cotIndex({ long: "long_pos", short: "short_pos", openInterest: "oi", orderBy: [asc("dt")], rows: 3, minPeriods: 2 })), checkCol: "cot_index" },
    { name: "qf.drawdown(on)", build: (f) => f.pipe(qf.drawdown({ value: "close", on: "dt" })), checkCol: "drawdown" },
    { name: "qf.realizedVol(orderBy:[asc])", build: (f) => f.pipe(qf.realizedVol({ price: "close", orderBy: [asc("dt")], rows: 3, minPeriods: 2 })), checkCol: "realized_vol" },
    { name: "qf.volRegime(on)", build: (f) => f.pipe(qf.volRegime({ price: "close", on: "dt", rows: 3, step: 2, minPeriods: 2 })), checkCol: "rv_daily" },
    { name: "qf.parkinsonVol(orderBy:[asc])", build: (f) => f.pipe(qf.parkinsonVol({ high: "high", low: "low", orderBy: [asc("dt")], rows: 3, minPeriods: 2 })), checkCol: "parkinson_vol" },
    { name: "qf.volTargetWeights(returns,on)", build: (f) => f.pipe(qf.volTargetWeights({ returns: "ret", on: "dt", rows: 3, minPeriods: 2 })), checkCol: "weight" },
    { name: "qf.rollingBeta(on)", build: (f) => f.pipe(qf.rollingBeta({ assetReturn: "ret", factorReturn: "mkt", on: "dt", rows: 3, minPeriods: 2 })), checkCol: "beta" },
    { name: "qf.rollingSharpe(orderBy:[asc])", build: (f) => f.pipe(qf.rollingSharpe({ returns: "ret", orderBy: [asc("dt")], rows: 3, minPeriods: 2 })), checkCol: "rolling_sharpe" },
    { name: "qf.rollingSortino(on)", build: (f) => f.pipe(qf.rollingSortino({ returns: "ret", on: "dt", rows: 3, minPeriods: 2 })), checkCol: "rolling_sortino" },
    { name: "qf.maxDrawdownDuration(on)", build: (f) => f.pipe(qf.maxDrawdownDuration({ value: "close", on: "dt" })), checkCol: "underwater_bars" },
    { name: "qf.portfolioReturns(on)", build: (f) => f.pipe(qf.portfolioReturns({ returns: "ret", weight: "weight", asset: "sym", by: [], on: "dt" })), checkCol: "net_return", sortCols: ["dt"] },
    { name: "qf.periodReturns(price)", build: (f) => f.pipe(qf.periodReturns({ on: "dt", price: "close", period: "month" })), checkCol: "obs", sortCols: ["period_end"] },
    { name: "macro.macroSurprise(orderBy:[asc])", build: (f) => f.pipe(macro.macroSurprise({ actual: "actual", expected: "expected", orderBy: [asc("dt")], rows: 3, minPeriods: 2 })), checkCol: "surprise_z" },
  ];

  for (const tc of cases) {
    const chBuilt = tc.build(chF);
    const sortBy = tc.sortCols ?? ["dt", "seq"];
    const chPlan = chBuilt.sortBy(...sortBy);
    // Verify SQL actually mentions `seq` (tieBreakSeq propagated into ORDER BY / argMax!)
    assert.ok(chBuilt.sql().sql.includes("`seq`"), `${tc.name}: generated SQL must propagate tieBreakSeq column \`seq\``);
    const chRows = db.run(chPlan);
    const locRows = tc.build(locF as unknown as typeof chF).sortBy(...sortBy).collect().toObjects();
    assert.equal(chRows.length, locRows.length, `${tc.name}: row count parity`);
    for (let i = 0; i < chRows.length; i++) {
      const a = chRows[i]![tc.checkCol];
      const b = locRows[i]![tc.checkCol];
      if (a === null || b === null) {
        assert.equal(a, b, `${tc.name} row ${i} ${tc.checkCol} null parity`);
      } else {
        closeTo(a, num(b), 1e-6, `${tc.name} row ${i} ${tc.checkCol} parity`);
      }
    }
  }
});

// ===========================================================================
// Item 9: Executable 143-entry spec/data/pack-docs.json smoke test
// ===========================================================================

test("L17, L20 [fixture]: (#810 Item 9) every single example in spec/data/pack-docs.json executes cleanly against real pack exports and typed fixtures", async () => {
  const packDocs = JSON.parse(readFileSync(new URL("../spec/data/pack-docs.json", import.meta.url), "utf8")) as {
    packs: Record<string, { summary: string; signature: string; example: string }>;
  };
  const entries = Object.entries(packDocs.packs);
  assert.ok(entries.length >= 143, `Expected >= 143 pack-docs entries, got ${entries.length}`);

  // Typed tableRef fixtures matching every variable name referenced across all 143 examples
  const f = (name: string, schema: Record<string, any>) => tableRef("docs_smoke", name, schema);
  const opts = f("opts", {
    spot: t.Float64, strike: t.Float64, iv: t.Float64, t: t.Float64, mid: t.Float64,
    vega: t.Float64, v90: t.Float64, atm: t.Float64, k: t.Float64,
  });
  const df = f("df", {
    y: t.Float64, dt: t.Date, country: t.String, gdp_yoy: t.Float64, cpi_yoy: t.Float64,
    quadrant: t.String, ret: t.Float64,
  }).withRoles({ eventTime: "dt" });
  const trades = f("trades", { sym: t.String, ts: t.DateTime64(3, "UTC"), side: t.String, px: t.Float64 })
    .withRoles({ eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true });
  const quotes = f("quotes", { sym: t.String, ts: t.DateTime64(3, "UTC"), bid: t.Float64, ask: t.Float64 })
    .withRoles({ eventTime: "ts", entityKeys: ["sym"], uniqueOrder: true });
  const bars = f("bars", {
    acct: t.String, sym: t.String, fund: t.String, dt: t.Date, nav: t.Float64,
    close: t.Float64, high: t.Float64, low: t.Float64,
  }).withRoles({ eventTime: "dt", uniqueOrder: true });
  const rets = f("rets", {
    fund: t.String, sym: t.String, desk: t.String, asset: t.String, dt: t.Date,
    ret: t.Float64, r: t.Float64, mkt: t.Float64, dd: t.Float64, bm: t.Float64, mu: t.Float64, vol: t.Float64,
  }).withRoles({ eventTime: "dt", uniqueOrder: true });
  const vol = f("vol", { v1: t.Float64, v2: t.Float64, iv: t.Float64, rv: t.Float64 });
  const ev = f("ev", { iv: t.Float64, base_iv: t.Float64 });
  const greeks = f("greeks", {
    s: t.Float64, ds: t.Float64, v: t.Float64, dv: t.Float64, dt: t.Float64,
    delta: t.Float64, gamma: t.Float64, vega: t.Float64, theta: t.Float64,
  });
  const strat = f("strat", { mu: t.Float64, vol: t.Float64 });
  const bonds = f("bonds", {
    cpn: t.Float64, ytm: t.Float64, mat: t.Float64, px: t.Float64,
    y: t.Float64, repo: t.Float64, md: t.Float64, ry: t.Float64, sd: t.Float64, oas: t.Float64, z: t.Float64,
  });
  const curve = f("curve", {
    r1: t.Float64, r2: t.Float64, y2: t.Float64, y5: t.Float64, y10: t.Float64,
    ust: t.Float64, tips: t.Float64, i5: t.Float64, i10: t.Float64,
  });
  const cds = f("cds", { cds: t.Float64, asw: t.Float64 });
  const firms = f("firms", { a: t.Float64, d: t.Float64, v: t.Float64, eq: t.Float64, ev: t.Float64 });
  const px = f("px", { sym: t.String, dt: t.Date, close: t.Float64 })
    .withRoles({ eventTime: "dt", entityKeys: ["sym"], uniqueOrder: true });
  const pos = f("pos", { sym: t.String, dt: t.Date, ret: t.Float64, w: t.Float64, mv: t.Float64, ccy: t.String })
    .withRoles({ eventTime: "dt", uniqueOrder: true });
  const nav = f("nav", { fund: t.String, dt: t.Date, nav: t.Float64 })
    .withRoles({ eventTime: "dt", entityKeys: ["fund"], uniqueOrder: true });
  const holdings = f("holdings", { book: t.String, mv: t.Float64, dv01: t.Float64 });
  const scenarios = f("scenarios", { scenario: t.String, rate_bps: t.Float64 });
  const sec = f("sec", { sector: t.String, wp: t.Float64, wb: t.Float64, rp: t.Float64, rb: t.Float64 });
  const obs = f("obs", { series: t.String, dt: t.DateTime("UTC"), val: t.Float64 })
    .withRoles({ eventTime: "dt", entityKeys: ["series"] });
  const vintages = f("vintages", { series: t.String, period_date: t.Date, pub_at: t.DateTime("UTC"), rec_at: t.DateTime("UTC"), val: t.Float64 })
    .withRoles({ eventTime: "pub_at", entityKeys: ["series"], uniqueOrder: true });
  const bs = f("bs", { dt: t.Date, rec_at: t.DateTime("UTC"), co: t.String, debt: t.Float64, ebitda: t.Float64 });
  const rel = f("rel", { ind: t.String, dt: t.Date, act: t.Float64, cons: t.Float64 })
    .withRoles({ eventTime: "dt", entityKeys: ["ind"], uniqueOrder: true });
  const sov = f("sov", { debt_gdp: t.Float64, rate: t.Float64, ngdp: t.Float64 });
  const hh = f("hh", { dti: t.Float64, rate: t.Float64 });
  const debt = f("debt", { yr: t.String, amt: t.Float64, cpn: t.Float64 });
  const co = f("co", { ebitda: t.Float64, int: t.Float64, debt: t.Float64 });
  const rates = f("rates", { nom: t.Float64, cpi: t.Float64 });
  const ff = f("ff", { px: t.Float64, effr: t.Float64 });
  const fx = f("fx", {
    dt: t.Date, ccy: t.String, spot: t.Float64, f_cpi: t.Float64, d_cpi: t.Float64,
    r_dom: t.Float64, r_for: t.Float64, fwd: t.Float64,
  }).withRoles({ eventTime: "dt", entityKeys: ["ccy"], uniqueOrder: true });
  const fut = f("fut", {
    dt: t.Date, px: t.Float64, prev_px: t.Float64, mmy: t.String,
    f1: t.Float64, f2: t.Float64, f3: t.Float64, spot_r: t.Float64, roll_r: t.Float64,
  }).withRoles({ eventTime: "dt", uniqueOrder: true });
  const cmd = f("cmd", { dt: t.Date, spot: t.Float64, f1: t.Float64, cash: t.Float64, fut: t.Float64, px: t.Float64, woy: t.UInt32 })
    .withRoles({ eventTime: "dt", uniqueOrder: true });
  const ref = f("ref", { wti: t.Float64, rbob: t.Float64, ulsd: t.Float64 });
  const ag = f("ag", { zs: t.Float64, zm: t.Float64, zl: t.Float64 });
  const liv = f("liv", { le: t.Float64, gf: t.Float64, zc: t.Float64 });
  const pwr = f("pwr", { pjm: t.Float64, hh: t.Float64, de: t.Float64, api2: t.Float64, eua: t.Float64 });
  const ir = f("ir", { sr3: t.Float64 });
  const tb = f("tb", { date: t.Date, ty: t.String, cusip: t.String, px: t.Float64, f: t.Float64, cf: t.Float64, d: t.Float64, repo: t.Float64 })
    .withRoles({ eventTime: "date" });
  const cot = f("cot", { mkt: t.String, dt: t.Date, long: t.Float64, short: t.Float64, oi: t.Float64 })
    .withRoles({ eventTime: "dt", entityKeys: ["mkt"], uniqueOrder: true });
  const spans = f("spans", {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ParentSpanId: t.String,
    ServiceName: t.String,
    SpanName: t.String,
    SpanKind: t.String,
    Duration: t.Int64,
    StatusCode: t.String,
    SpanAttributes: t.Map(t.String, t.String),
    model: t.String,
    in_tok: t.Int64,
    input_tokens: t.Int64,
    output_tokens: t.Int64,
    cached_tokens: t.Int64,
    usd: t.Float64,
    ttft_ms: t.Float64,
    operation: t.String,
  });
  const logs = f("logs", {
    Timestamp: t.DateTime64(9, "UTC"),
    TraceId: t.String,
    SpanId: t.String,
    ServiceName: t.String,
    SeverityText: t.String,
    SeverityNumber: t.Int32,
  });
  const metrics = f("metrics", {
    timestamp: t.DateTime64(3, "UTC"),
    service: t.String,
    start_time: t.DateTime64(3, "UTC"),
    value: t.Float64,
  }).withRoles({ eventTime: "timestamp", entityKeys: ["service"], uniqueOrder: true });
  const hist = f("hist", { service: t.String, bounds: t.Array(t.Float64), bucket_counts: t.Array(t.UInt64), counts: t.Array(t.UInt64) });
  const events = f("events", {
    ts: t.DateTime64(3, "UTC"),
    user_id: t.String,
    uid: t.String,
    event: t.String,
    ev: t.String,
    platform: t.String,
  }).withRoles({ eventTime: "ts", entityKeys: ["user_id"], uniqueOrder: true });
  const touches = f("touches", { user_id: t.String, ts: t.DateTime64(3, "UTC"), channel: t.String })
    .withRoles({ eventTime: "ts", entityKeys: ["user_id"], uniqueOrder: true });
  const convs = f("convs", { user_id: t.String, ts: t.DateTime64(3, "UTC"), value: t.Float64 })
    .withRoles({ eventTime: "ts", entityKeys: ["user_id"], uniqueOrder: true });
  const exp = f("exp", { arm: t.String, revenue: t.Float64 });
  const orders = f("orders", { user_id: t.String, ts: t.DateTime64(3, "UTC"), revenue: t.Float64 });
  const pricing = f("pricing", {
    model: t.String, effective_at: t.DateTime64(3, "UTC"),
    input_per_1m: t.Float64, output_per_1m: t.Float64, cache_read_per_1m: t.Float64,
  }).withRoles({ eventTime: "effective_at", entityKeys: ["model"], uniqueOrder: true });
  const evals = f("evals", { model: t.String, score: t.Float64 });
  const rag = f("rag", { index_name: t.String, retrieval_latency_ms: t.Float64, chunks_retrieved: t.UInt32, context_tokens: t.UInt32 });
  const turns = f("turns", { session_id: t.String, timestamp: t.DateTime64(3, "UTC"), total_tokens: t.UInt32, status: t.String });
  const qlog = f("qlog", {
    event_date: t.Date, event_time: t.DateTime("UTC"), type: t.String, is_initial_query: t.UInt8,
    query_id: t.String, normalized_query_hash: t.UInt64, user: t.String,
    query_duration_ms: t.UInt64, read_rows: t.UInt64, read_bytes: t.UInt64,
    result_rows: t.UInt64, memory_usage: t.Int64, exception_code: t.Int32,
    log_comment: t.String, query: t.String,
  });
  const parts = f("parts", {
    database: t.String, table: t.String, active: t.UInt8, rows: t.UInt64,
    bytes_on_disk: t.UInt64, data_uncompressed_bytes: t.UInt64, part_type: t.String,
  });
  const cols = f("cols", {
    database: t.String, table: t.String, name: t.String, type: t.String,
    data_compressed_bytes: t.UInt64, data_uncompressed_bytes: t.UInt64,
  });
  const muts = f("muts", {
    database: t.String, table: t.String, mutation_id: t.String, create_time: t.DateTime("UTC"),
    parts_to_do: t.Int64, is_done: t.UInt8, latest_fail_reason: t.String, command: t.String,
  });
  const merges = f("merges", {
    database: t.String, table: t.String, elapsed: t.Float64, progress: t.Float64,
    num_parts: t.UInt64, total_size_bytes_compressed: t.UInt64, memory_usage: t.UInt64, is_mutation: t.UInt8,
  });
  const refreshes = f("refreshes", {
    database: t.String, view: t.String, status: t.String, last_refresh_result: t.String,
    last_success_time: t.DateTime("UTC"), last_success_duration_ms: t.UInt64,
    next_refresh_time: t.DateTime("UTC"), exception: t.String, retry: t.UInt64, progress: t.Float64,
  });
  const replicas = f("replicas", {
    database: t.String, table: t.String, is_readonly: t.UInt8, is_session_expired: t.UInt8,
    queue_size: t.UInt32, absolute_delay: t.UInt64, total_replicas: t.UInt8, active_replicas: t.UInt8,
  });
  const disks = f("disks", { name: t.String, free_space: t.UInt64, total_space: t.UInt64 });
  const dicts = f("dicts", {
    database: t.String, name: t.String, status: t.String,
    bytes_allocated: t.UInt64, element_count: t.UInt64, last_exception: t.String,
  });
  const procs = f("procs", {
    query_id: t.String, user: t.String, query: t.String, elapsed: t.Float64,
    read_rows: t.UInt64, read_bytes: t.UInt64, memory_usage: t.Int64, peak_memory_usage: t.Int64,
    is_cancelled: t.UInt8, is_internal: t.UInt8,
  });
  const errs = f("errs", {
    name: t.String, code: t.Int32, value: t.UInt64,
    last_error_time: t.DateTime("UTC"), last_error_message: t.String, remote: t.UInt8,
  });
  const conn = {
    async queryAsync() {
      return JSON.stringify({ data: [] });
    },
  };

  // Bound row expression proxy `r` for standalone Expr examples (`qf.diff`, `qf.grad`, `qf.normPdf`, `qf.normCdf`, `qf.bsPrice`, `qf.bsGreeks`)
  let boundRow!: Record<string, unknown>;
  f("expr_row", { spot: t.Float64, vol: t.Float64, rate: t.Float64, z: t.Float64, d1: t.Float64, t: t.Float64 }).assign((row) => {
    boundRow = row as unknown as Record<string, unknown>;
    return { _dummy: row["spot"]! };
  });

  const env: Record<string, unknown> = {
    qf, macro, futures, otel, analytics, genai, ops, r: boundRow, conn,
    opts, df, trades, quotes, bars, rets, vol, ev, greeks, strat, bonds, curve,
    cds, firms, px, pos, nav, holdings, scenarios, sec, obs, vintages, bs, rel,
    sov, hh, debt, co, rates, ff, fx, fut, cmd, ref, ag, liv, pwr, ir, tb, cot,
    spans, logs, metrics, hist, events, touches, convs, exp, orders, pricing,
    evals, rag, turns, qlog, parts, cols, muts, merges, refreshes, replicas,
    disks, dicts, procs, errs,
  };
  const argNames = Object.keys(env);
  const argVals = Object.values(env);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<unknown>;

  const failures: string[] = [];
  for (const [key, entry] of entries) {
    try {
      const fn = new AsyncFunction(...argNames, `return (${entry.example});`);
      const res = await fn(...argVals);
      assert.ok(res !== undefined && res !== null, `${key}: example returned null/undefined`);
      // If result is a Frame, verify it compiles cleanly to SQL!
      if (typeof (res as { sql?: unknown }).sql === "function") {
        const compiled = (res as Frame<any>).sql();
        assert.ok(compiled.sql.length > 0, `${key}: compiled SQL must be non-empty`);
      }
    } catch (err) {
      failures.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  assert.deepEqual(failures, [], `Broken pack-docs.json examples:\n${failures.join("\n")}`);
});
