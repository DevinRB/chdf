// Tests for `@chdf/chdf/packs/ops` (§3.2, §5.6; #424, decision 0140).
// Verifies every export end-to-end against embedded ClickHouse (`chdb`) under default and JIT settings,
// including live queries against real ClickHouse `system.parts` and `system.columns`.

import assert from "node:assert/strict";
import { before, test } from "node:test";
import { Engine } from "../dogfood/engine.ts";
import { canonicalize, ChdfError, connect, loadPlan, planHash, rollup, t, tableRef, toLocal, wireParams, type ColType, type CountCol, type Frame, type LocalFrame, type Table, type TBool, type TFloat, type TInt, type TStr, type TTime } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  activeMerges,
  columnCompression,
  dictionaryHealth,
  diskCacheHealth,
  fullScanQueries,
  liveQueries,
  ops,
  partHealth,
  queryErrors,
  queryLogSummary,
  refreshableViewHealth,
  replicaHealth,
  sealedQueryStats,
  slowQueries,
  stuckMutations,
} from "../src/packs/ops.ts";

const DB = "ops_pack_test";
let db: Engine;

const RUN_SESSIONS: readonly Record<string, string | number>[] = [{}, { min_count_to_compile_expression: 0 }];
const FIXED_NOW = "2026-10-15T12:00:00Z";

function num(v: string | null | undefined, label = ""): number {
  const n = Number(v);
  assert.ok(v !== null && v !== undefined && Number.isFinite(n), `${label}: expected finite number, got ${String(v)}`);
  return n;
}

function closeTo(actual: string | null | undefined, expected: number, tol = 1e-6, label = ""): void {
  const n = num(actual, label);
  const err = Math.abs(n - expected);
  assert.ok(err <= tol * Math.max(1, Math.abs(expected)), `${label}: expected ${expected} ± ${tol}, got ${n} (|err| = ${err})`);
}

function boolVal(v: string | null | undefined): boolean {
  return v === "true" || v === "1";
}

function verifySafePlan(frame: { toIR(): unknown }): void {
  const plan = frame.toIR();
  const safe = loadPlan(canonicalize(plan as never), { mode: "safe" });
  assert.equal(planHash(safe), planHash(plan as never), "plan must round-trip cleanly in safe mode (L11)");
}

function measureOf(frame: { roles(): { roles: { measures?: readonly (readonly [string, { kind: string; unit?: string; currency?: string }])[] } } }, col: string) {
  return frame.roles().roles.measures?.find(([name]) => name === col)?.[1];
}

before(() => {
  db = new Engine();
  db.create(DB);

  // 1. Synthetic system.query_log table with exact ClickHouse column types
  db.exec(`CREATE TABLE ${DB}.query_log (
    type Enum8('QueryStart' = 1, 'QueryFinish' = 2, 'ExceptionBeforeStart' = 3, 'ExceptionWhileProcessing' = 4),
    event_time DateTime('UTC'),
    query_id String,
    normalized_query_hash UInt64,
    query_duration_ms UInt64,
    read_rows UInt64,
    read_bytes UInt64,
    result_rows UInt64,
    memory_usage UInt64,
    user String,
    log_comment String,
    exception_code Int32,
    query String
  ) ENGINE = Memory`);

  // FIXED_NOW = 2026-10-15 12:00:00
  db.exec(`INSERT INTO ${DB}.query_log VALUES
    ('QueryStart',  '2026-10-15 11:50:00', 'q0', 1001, 0,    0,       0,        0,      0,         'alice', 'chdf:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 'SELECT * FROM t'),
    ('QueryFinish', '2026-10-15 11:50:00', 'q1', 1001, 2000, 1000000, 80000000, 50,     500000000, 'alice', 'chdf:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa tag', 0, 'SELECT * FROM big WHERE x = 1'),
    ('QueryFinish', '2026-10-15 11:55:00', 'q2', 1001, 4000, 2000000, 160000000, 100,   700000000, 'alice', 'chdf:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 'SELECT * FROM big WHERE x = 2'),
    ('QueryFinish', '2026-10-15 11:30:00', 'q3', 2002, 500,  500000,  40000000, 0,      100000000, 'bob',   'chdf:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 0, 'SELECT * FROM big WHERE y = 9'),
    ('QueryFinish', '2026-10-15 11:40:00', 'q4', 3003, 120,  200000,  10000000, 100000, 50000000,  'carol', 'adhoc', 0, 'SELECT * FROM small'),
    ('ExceptionWhileProcessing', '2026-10-15 11:58:00', 'q5', 2002, 300, 1000, 8000, 0, 20000000, 'bob', 'chdf:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 241, 'SELECT * FROM oom'),
    ('QueryFinish', '2026-10-14 01:00:00', 'q6', 1001, 9999, 9000000, 900000000, 10,    900000000, 'alice', 'chdf:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 0, 'SELECT old')`);

  // 2. Synthetic system.parts table
  db.exec(`CREATE TABLE ${DB}.parts (
    database String,
    table String,
    active UInt8,
    rows UInt64,
    bytes_on_disk UInt64,
    data_uncompressed_bytes UInt64,
    part_type String
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.parts VALUES
    ('analytics', 'events', 1, 100000, 1000000, 5000000, 'Wide'),
    ('analytics', 'events', 1, 200000, 2000000, 10000000, 'Wide'),
    ('analytics', 'events', 1, 30000,  500000,  2500000, 'Compact'),
    ('analytics', 'events', 0, 99999,  999999,  9999999, 'Compact'),
    ('analytics', 'small',  1, 1000,   10000,   40000,   'Compact'),
    ('billing',   'ledger', 1, 500000, 5000000, 20000000, 'Wide')`);

  // 3. Synthetic system.columns table
  db.exec(`CREATE TABLE ${DB}.columns (
    database String,
    table String,
    name String,
    type String,
    data_compressed_bytes UInt64,
    data_uncompressed_bytes UInt64
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.columns VALUES
    ('analytics', 'events', 'payload', 'String', 750000, 3000000),
    ('analytics', 'events', 'user_id', 'UInt64', 250000, 500000),
    ('billing',   'ledger', 'amount',  'Decimal(18, 4)', 400000, 1600000)`);

  // 4. Synthetic system.mutations table
  db.exec(`CREATE TABLE ${DB}.mutations (
    database String,
    table String,
    mutation_id String,
    command String,
    create_time DateTime('UTC'),
    parts_to_do Int64,
    is_done UInt8,
    latest_fail_reason String
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.mutations VALUES
    ('analytics', 'events', 'm_done', 'DELETE WHERE x = 0', '2026-10-15 10:00:00', 0,  1, ''),
    ('analytics', 'events', 'm_fail', 'UPDATE y = 1 WHERE z = 2', '2026-10-15 11:00:00', 12, 0, 'Code: 241. MEMORY_LIMIT_EXCEEDED'),
    ('billing',   'ledger', 'm_run',  'DELETE WHERE old = 1', '2026-10-15 11:50:00', 4,  0, '')`);

  // 5. Synthetic system.merges table
  db.exec(`CREATE TABLE ${DB}.merges (
    database String,
    table String,
    elapsed Float64,
    progress Float64,
    num_parts UInt64,
    total_size_bytes_compressed UInt64,
    memory_usage UInt64,
    is_mutation UInt8
  ) ENGINE = Memory`);

  db.exec(`INSERT INTO ${DB}.merges VALUES
    ('analytics', 'events', 42.5, 0.75, 16, 120000000, 64000000, 0),
    ('billing',   'ledger', 120.0, 0.25, 4,  30000000,  16000000, 1)`);

  // 6. Real Wide MergeTree table so system.parts and system.columns have live per-column compressed bytes in chdb!
  db.exec(`CREATE TABLE ${DB}.live_mt (id UInt64, payload String) ENGINE = MergeTree ORDER BY id SETTINGS min_bytes_for_wide_part = 0`);
  db.exec(`INSERT INTO ${DB}.live_mt VALUES (1, 'hello world'), (2, 'clickhouse ops pack')`);
  db.exec(`INSERT INTO ${DB}.live_mt VALUES (3, 'second part')`);
});

const qlogFrame = () =>
  tableRef(DB, "query_log", {
    type: t.Enum("QueryStart", "QueryFinish", "ExceptionBeforeStart", "ExceptionWhileProcessing"),
    event_time: t.DateTime("UTC"),
    query_id: t.String,
    normalized_query_hash: t.UInt64,
    query_duration_ms: t.UInt64,
    read_rows: t.UInt64,
    read_bytes: t.UInt64,
    result_rows: t.UInt64,
    memory_usage: t.UInt64,
    user: t.String,
    log_comment: t.String,
    exception_code: t.Int32,
    query: t.String,
  });

const partsFrame = () =>
  tableRef(DB, "parts", {
    database: t.String,
    table: t.String,
    active: t.UInt8,
    rows: t.UInt64,
    bytes_on_disk: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
    part_type: t.String,
  });

const colsFrame = () =>
  tableRef(DB, "columns", {
    database: t.String,
    table: t.String,
    name: t.String,
    type: t.String,
    data_compressed_bytes: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
  });

const mutsFrame = () =>
  tableRef(DB, "mutations", {
    database: t.String,
    table: t.String,
    mutation_id: t.String,
    command: t.String,
    create_time: t.DateTime("UTC"),
    parts_to_do: t.Int64,
    is_done: t.UInt8,
    latest_fail_reason: t.String,
  });

const mergesFrame = () =>
  tableRef(DB, "merges", {
    database: t.String,
    table: t.String,
    elapsed: t.Float64,
    progress: t.Float64,
    num_parts: t.UInt64,
    total_size_bytes_compressed: t.UInt64,
    memory_usage: t.UInt64,
    is_mutation: t.UInt8,
  });

test("§5.6, L8, L9, L11, L12 [fixture]: ops.queryLogSummary groups by hash/chdf/user with window, chdfOnly, error rates, and role guards", () => {
  // 1. Default by hash with 2h window (excludes old q6 and QueryStart q0 and Exception q5)
  const byHash = qlogFrame().pipe(queryLogSummary({ window: "2h" }));
  verifySafePlan(byHash);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(byHash, session, {}, {}, FIXED_NOW);
    assert.equal(rows.length, 3);
    // Top cost is hash 1001: 2 executions, total_duration=6000ms, p50=3000ms, total_read_rows=3000000, avg=1500000
    assert.equal(rows[0]!["normalized_query_hash"], "1001");
    assert.equal(rows[0]!["executions"], "2");
    closeTo(rows[0]!["total_duration_ms"], 6000);
    closeTo(rows[0]!["p50_ms"], 3000);
    closeTo(rows[0]!["total_read_rows"], 3000000);
    closeTo(rows[0]!["avg_read_rows"], 1500000);
    closeTo(rows[0]!["peak_memory_bytes"], 700000000);
    assert.equal(rows[0]!["error_count"], "0");
    closeTo(rows[0]!["error_rate"], 0);
  }

  // 2. Group by extracted chdf_plan_hash with chdfOnly + includeErrors
  const byChdf = qlogFrame().pipe(
    queryLogSummary({ window: "2h", by: "chdf", chdfOnly: true, includeErrors: true }),
  );
  verifySafePlan(byChdf);
  const chdfRows = db.run(byChdf, {}, {}, {}, FIXED_NOW);
  assert.equal(chdfRows.length, 2);
  assert.equal(chdfRows[0]!["chdf_plan_hash"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(chdfRows[0]!["executions"], "2");
  assert.equal(chdfRows[1]!["chdf_plan_hash"], "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.equal(chdfRows[1]!["executions"], "2");
  assert.equal(chdfRows[1]!["error_count"], "1");
  closeTo(chdfRows[1]!["error_rate"], 0.5);

  // 3. Roles: p95_ms / peak_memory_bytes are nonAdditive, avg_read_rows / error_rate are ratios
  assert.equal(measureOf(byHash, "p95_ms")?.kind, "nonAdditive");
  assert.equal(measureOf(byHash, "peak_memory_bytes")?.kind, "nonAdditive");
  assert.equal(measureOf(byHash, "avg_read_rows")?.kind, "ratio");
  assert.throws(
    () => byHash.pipe(rollup({ by: [], columns: ["p95_ms"] })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
  );
  assert.equal(ops.queryLogSummary, queryLogSummary);
});

test("§5.6, L9, L11 [fixture]: ops.slowQueries filters by thresholdMs / minReadRows / minMemoryBytes and sorts slowest-first", () => {
  const slow = qlogFrame().pipe(slowQueries({ thresholdMs: 1000, window: "2h" }));
  verifySafePlan(slow);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(slow, session, {}, {}, FIXED_NOW);
    assert.deepEqual(
      rows.map((r) => r["query_id"]),
      ["q2", "q1"],
    );
    assert.ok("event_time" in rows[0]! && "query" in rows[0]! && "log_comment" in rows[0]!);
  }

  // minReadRows filter alone (without triggering default thresholdMs=1000)
  const heavyRead = qlogFrame().pipe(slowQueries({ minReadRows: 500_000, window: "2h" }));
  const heavyRows = db.run(heavyRead, {}, {}, {}, FIXED_NOW);
  assert.deepEqual(
    heavyRows.map((r) => r["query_id"]),
    ["q2", "q1", "q3"],
  );
  assert.equal(ops.slowQueries, slowQueries);
});

test("§5.6, L9, L11, L12 [fixture]: ops.fullScanQueries detects low-selectivity scans with zero-guarded selectivity and scan_ratio", () => {
  const scans = qlogFrame().pipe(fullScanQueries({ minReadRows: 100_000, maxSelectivity: 0.01, window: "2h" }));
  verifySafePlan(scans);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(scans, session, {}, {}, FIXED_NOW);
    // q4 has selectivity 0.5 (excluded); q2 (2M rows), q1 (1M rows), q3 (500k rows, 0 result -> zero-guarded scan_ratio=500000)
    assert.deepEqual(
      rows.map((r) => r["query_id"]),
      ["q2", "q1", "q3"],
    );
    closeTo(rows[0]!["selectivity"], 100 / 2_000_000, 1e-9);
    closeTo(rows[0]!["scan_ratio"], 20_000, 1e-6);
    closeTo(rows[2]!["selectivity"], 0, 1e-9);
    closeTo(rows[2]!["scan_ratio"], 500_000, 1e-6);
  }

  assert.equal(measureOf(scans, "selectivity")?.kind, "nonAdditive");
  assert.equal(measureOf(scans, "scan_ratio")?.kind, "nonAdditive");
  assert.throws(
    () => scans.pipe(rollup({ by: [], columns: ["selectivity"] })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
  );
  assert.equal(ops.fullScanQueries, fullScanQueries);
});

test("§5.6, L9, L11, L12 [fixture]: ops.partHealth audits active parts on synthetic and real chdb system.parts with explosion warnings", () => {
  const health = partsFrame().pipe(partHealth({ warnParts: 3 }));
  verifySafePlan(health);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(health, session);
    assert.equal(rows.length, 3);
    // analytics.events: 3 active parts (inactive row excluded), 330k rows, 3.5M disk, 17.5M uncomp -> ratio 5.0, warning=true
    assert.equal(rows[0]!["database"], "analytics");
    assert.equal(rows[0]!["table"], "events");
    assert.equal(rows[0]!["active_parts"], "3");
    assert.equal(rows[0]!["total_rows"], "330000");
    assert.equal(rows[0]!["compact_parts"], "1");
    assert.equal(rows[0]!["wide_parts"], "2");
    closeTo(rows[0]!["compression_ratio"], 5.0, 1e-6);
    closeTo(rows[0]!["avg_rows_per_part"], 110000, 1e-6);
    assert.equal(boolVal(rows[0]!["part_explosion_warning"]), true);

    assert.equal(rows[1]!["table"], "ledger");
    assert.equal(boolVal(rows[1]!["part_explosion_warning"]), false);
  }

  assert.equal(measureOf(health, "compression_ratio")?.kind, "nonAdditive");
  assert.throws(
    () => health.pipe(rollup({ by: ["database"], columns: ["compression_ratio"] })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-ROLE",
  );

  // Live query against REAL ClickHouse system.parts in embedded chdb!
  const realParts = tableRef("system", "parts", {
    database: t.String,
    table: t.String,
    active: t.UInt8,
    rows: t.UInt64,
    bytes_on_disk: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
    part_type: t.String,
  }).pipe(partHealth({ database: DB, warnParts: 2 }));
  const liveRows = db.run(realParts);
  assert.equal(liveRows.length, 1);
  assert.equal(liveRows[0]!["table"], "live_mt");
  assert.ok(num(liveRows[0]!["active_parts"]) >= 1);
  assert.equal(liveRows[0]!["total_rows"], "3");
  assert.equal(ops.partHealth, partHealth);
});

test("§5.6, L9, L11, L12 [fixture]: ops.columnCompression computes compression_ratio and pct_of_table_bytes via .over() on synthetic and real system.columns", () => {
  const comp = colsFrame().pipe(columnCompression());
  verifySafePlan(comp);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(comp, session);
    assert.equal(rows.length, 3);
    // Sorted by data_compressed_bytes desc: payload (750k, 75% of analytics.events), amount (400k, 100% of billing.ledger), user_id (250k, 25%)
    assert.equal(rows[0]!["name"], "payload");
    closeTo(rows[0]!["compression_ratio"], 4.0, 1e-6);
    closeTo(rows[0]!["pct_of_table_bytes"], 0.75, 1e-6);

    assert.equal(rows[1]!["name"], "amount");
    closeTo(rows[1]!["compression_ratio"], 4.0, 1e-6);
    closeTo(rows[1]!["pct_of_table_bytes"], 1.0, 1e-6);

    assert.equal(rows[2]!["name"], "user_id");
    closeTo(rows[2]!["compression_ratio"], 2.0, 1e-6);
    closeTo(rows[2]!["pct_of_table_bytes"], 0.25, 1e-6);
  }

  assert.equal(measureOf(comp, "compression_ratio")?.kind, "nonAdditive");
  assert.equal(measureOf(comp, "pct_of_table_bytes")?.kind, "nonAdditive");

  // Live query against REAL ClickHouse system.columns in embedded chdb!
  const realCols = tableRef("system", "columns", {
    database: t.String,
    table: t.String,
    name: t.String,
    type: t.String,
    data_compressed_bytes: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
  }).pipe(columnCompression({ database: DB, table: "live_mt" }));
  const liveColRows = db.run(realCols);
  assert.equal(liveColRows.length, 2);
  const sumPct = liveColRows.reduce((s, r) => s + num(r["pct_of_table_bytes"]), 0);
  closeTo(String(sumPct), 1.0, 1e-6);
  assert.equal(ops.columnCompression, columnCompression);
});

test("§5.6, L9, L11, L12 [fixture]: ops.stuckMutations filters is_done=0, computes deterministic age_seconds, and sorts by parts_to_do desc", () => {
  const muts = mutsFrame().pipe(stuckMutations());
  verifySafePlan(muts);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(muts, session, {}, {}, FIXED_NOW);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!["mutation_id"], "m_fail");
    assert.equal(rows[0]!["parts_to_do"], "12");
    closeTo(rows[0]!["age_seconds"], 3600, 1e-6);
    assert.match(rows[0]!["latest_fail_reason"]!, /MEMORY_LIMIT_EXCEEDED/);

    assert.equal(rows[1]!["mutation_id"], "m_run");
    assert.equal(rows[1]!["parts_to_do"], "4");
    closeTo(rows[1]!["age_seconds"], 600, 1e-6);
  }

  const failedOnly = mutsFrame().pipe(stuckMutations({ onlyFailed: true, minAgeSeconds: 1800 }));
  const failedRows = db.run(failedOnly, {}, {}, {}, FIXED_NOW);
  assert.deepEqual(
    failedRows.map((r) => r["mutation_id"]),
    ["m_fail"],
  );
  assert.equal(measureOf(muts, "age_seconds")?.kind, "nonAdditive");
  assert.equal(ops.stuckMutations, stuckMutations);
});

test("§5.6, L9, L11, L12 [fixture]: ops.activeMerges projects system.merges sorted by elapsed desc with onlyMutations filter", () => {
  const merges = mergesFrame().pipe(activeMerges());
  verifySafePlan(merges);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(merges, session);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!["table"], "ledger");
    closeTo(rows[0]!["elapsed"], 120.0);
    closeTo(rows[0]!["progress"], 0.25);
    assert.equal(rows[1]!["table"], "events");
    closeTo(rows[1]!["elapsed"], 42.5);
  }

  const mutMerges = mergesFrame().pipe(activeMerges({ onlyMutations: true, minElapsed: 60 }));
  const mutRows = db.run(mutMerges);
  assert.deepEqual(
    mutRows.map((r) => r["table"]),
    ["ledger"],
  );
  assert.equal(measureOf(merges, "elapsed")?.kind, "nonAdditive");
  assert.equal(measureOf(merges, "progress")?.kind, "nonAdditive");
  assert.equal(ops.activeMerges, activeMerges);
});

test("§5.6, L1 [fixture]: packs/ops enforces strict takes() allowlists, frame/column validation, LocalFrame guards, and zero raw TypeErrors on fuzz inputs", () => {
  const local = toLocal(fromRows([{ database: "d", table: "t", active: 1 }]));
  const badValues: readonly unknown[] = [null, undefined, 42, "str", true, [], {}];

  const unknownKeyCalls: readonly (() => unknown)[] = [
    () => queryLogSummary({ bogus: 1 } as never),
    () => slowQueries({ bogus: 1 } as never),
    () => fullScanQueries({ bogus: 1 } as never),
    () => partHealth({ bogus: 1 } as never),
    () => columnCompression({ bogus: 1 } as never),
    () => stuckMutations({ bogus: 1 } as never),
    () => activeMerges({ bogus: 1 } as never),
  ];
  for (const fn of unknownKeyCalls) {
    assert.throws(fn, (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  }

  const frameFns = [
    queryLogSummary(),
    slowQueries(),
    fullScanQueries(),
    partHealth(),
    columnCompression(),
    stuckMutations(),
    activeMerges(),
  ];
  for (const fn of frameFns) {
    for (const bad of badValues) {
      assert.throws(
        () => (fn as (f: unknown) => unknown)(bad),
        (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
      );
    }
    try {
      (fn as (f: unknown) => unknown)(local);
    } catch (err) {
      assert.ok(err instanceof ChdfError && err.code !== "E-UNSUPPORTED-LOCAL", `unexpected E-UNSUPPORTED-LOCAL: ${err}`);
    }
  }

  assert.throws(
    () => queryLogSummary({ sortBy: "invalid" as never }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => fullScanQueries({ maxSelectivity: 1.5 }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => partHealth({ warnParts: 0 }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => partsFrame().pipe(partHealth({ rowsCol: "database" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => partsFrame().pipe(partHealth({ rowsCol: "nonexistent" })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-NAME",
  );
});

test("§5.6, L9, L11, L12 [fixture]: H3 P0-9 ops.columnCompression auto-detects real ClickHouse system.parts_columns, filters active=1, and aggregates distinct per-column bytes", () => {
  // 1. Live query against REAL ClickHouse system.parts_columns on 2-column Wide MergeTree table (live_mt)
  const realPartsCols = tableRef("system", "parts_columns", {
    database: t.String,
    table: t.String,
    name: t.String,
    active: t.UInt8,
    column: t.String,
    type: t.String,
    column_data_compressed_bytes: t.UInt64,
    column_data_uncompressed_bytes: t.UInt64,
    data_compressed_bytes: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
  }).pipe(columnCompression({ database: DB, table: "live_mt" }));

  verifySafePlan(realPartsCols);
  for (const session of RUN_SESSIONS) {
    const rows = db.run(realPartsCols, session);
    assert.equal(rows.length, 2, "must emit 2 distinct columns (id, payload), not part names");
    const colSet = new Set(rows.map((r) => r["column"]));
    assert.deepEqual(colSet, new Set(["id", "payload"]));
    const byCol = new Map(rows.map((r) => [r["column"]!, r]));
    const idBytes = num(byCol.get("id")!["data_compressed_bytes"]);
    const payloadBytes = num(byCol.get("payload")!["data_compressed_bytes"]);
    assert.ok(idBytes > 0 && payloadBytes > 0, "both columns must have positive compressed bytes");
    assert.notEqual(idBytes, payloadBytes, "distinct columns must report distinct per-column bytes, not repeated whole-part bytes");
    const sumPct = rows.reduce((s, r) => s + num(r["pct_of_table_bytes"]), 0);
    closeTo(String(sumPct), 1.0, 1e-6);
  }

  // 2. Synthetic system.parts_columns verifying active = 0 parts are excluded and active parts sum cleanly
  db.exec(`CREATE TABLE ${DB}.parts_cols_syn (
    database String,
    table String,
    name String,
    active UInt8,
    column String,
    type String,
    column_data_compressed_bytes UInt64,
    column_data_uncompressed_bytes UInt64,
    data_compressed_bytes UInt64,
    data_uncompressed_bytes UInt64
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.parts_cols_syn VALUES
    ('d', 't', 'all_1_1_0', 1, 'id',      'UInt64', 100, 400,  500, 2000),
    ('d', 't', 'all_1_1_0', 1, 'payload', 'String', 400, 1600, 500, 2000),
    ('d', 't', 'all_2_2_0', 1, 'id',      'UInt64', 100, 400,  500, 2000),
    ('d', 't', 'all_2_2_0', 1, 'payload', 'String', 400, 1600, 500, 2000),
    ('d', 't', 'all_0_0_0', 0, 'id',      'UInt64', 9999, 9999, 99999, 99999)`);

  const synPartsCols = tableRef(DB, "parts_cols_syn", {
    database: t.String,
    table: t.String,
    name: t.String,
    active: t.UInt8,
    column: t.String,
    type: t.String,
    column_data_compressed_bytes: t.UInt64,
    column_data_uncompressed_bytes: t.UInt64,
    data_compressed_bytes: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
  }).pipe(columnCompression());
  const synRows = db.run(synPartsCols);
  assert.equal(synRows.length, 2);
  assert.equal(synRows[0]!["column"], "payload");
  assert.equal(synRows[0]!["data_compressed_bytes"], "800");
  closeTo(synRows[0]!["pct_of_table_bytes"], 0.8, 1e-6);
  assert.equal(synRows[1]!["column"], "id");
  assert.equal(synRows[1]!["data_compressed_bytes"], "200");
  closeTo(synRows[1]!["pct_of_table_bytes"], 0.2, 1e-6);
});

test("§5.6, L8, L9, L11 [fixture]: H3 P1 ops.queryLogSummary({ by: 'chdf' }) extracts first whitespace-delimited token after 'chdf:' without leaking user comments", () => {
  db.exec(`CREATE TABLE ${DB}.qlog_comments (
    type String,
    event_time DateTime('UTC'),
    normalized_query_hash UInt64,
    query_duration_ms UInt64,
    read_rows UInt64,
    read_bytes UInt64,
    memory_usage UInt64,
    user String,
    log_comment String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.qlog_comments VALUES
    ('QueryFinish', '2026-10-15 11:55:00', 1, 100, 10, 100, 1000, 'a', 'chdf:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa req=1'),
    ('QueryFinish', '2026-10-15 11:55:00', 2, 200, 10, 100, 1000, 'a', 'chdf:cli req=1'),
    ('QueryFinish', '2026-10-15 11:55:00', 2, 300, 10, 100, 1000, 'a', 'chdf:cli\treq=2'),
    ('QueryFinish', '2026-10-15 11:55:00', 3, 50,  10, 100, 1000, 'a', 'chdf:'),
    ('QueryFinish', '2026-10-15 11:55:00', 4, 50,  10, 100, 1000, 'a', 'chdf: tag'),
    ('QueryFinish', '2026-10-15 11:55:00', 5, 50,  10, 100, 1000, 'a', 'adhoc')`);

  const q = tableRef(DB, "qlog_comments", {
    type: t.String,
    event_time: t.DateTime("UTC"),
    normalized_query_hash: t.UInt64,
    query_duration_ms: t.UInt64,
    read_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.UInt64,
    user: t.String,
    log_comment: t.String,
  }).pipe(queryLogSummary({ by: "chdf" }));

  verifySafePlan(q);
  for (const session of RUN_SESSIONS) {
    const rows = db.run(q, session);
    assert.equal(rows.length, 3);
    const byHash = new Map(rows.map((r) => [r["chdf_plan_hash"], r]));
    assert.equal(byHash.get("cli")!["executions"], "2");
    closeTo(byHash.get("cli")!["total_duration_ms"], 500);
    assert.equal(byHash.get("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")!["executions"], "1");
    // 'chdf:', 'chdf: tag', and 'adhoc' all map to NULL
    assert.equal(byHash.get(null)!["executions"], "3");
  }
});

test("§5.6, L8, L9, L11, L12 [fixture]: ops filters is_initial_query=1 by default, prunes event_date PK with window, supports quantiles/approx, and resolves roles", () => {
  db.exec(`CREATE TABLE ${DB}.qlog_pk (
    type Enum8('QueryStart' = 1, 'QueryFinish' = 2, 'ExceptionBeforeStart' = 3, 'ExceptionWhileProcessing' = 4),
    event_date Date,
    event_time DateTime('UTC'),
    is_initial_query UInt8,
    query_id String,
    normalized_query_hash UInt64,
    query_duration_ms UInt64,
    read_rows UInt64,
    result_rows UInt64,
    read_bytes UInt64,
    memory_usage UInt64,
    user String,
    log_comment String,
    query String
  ) ENGINE = MergeTree() ORDER BY (type, event_date, event_time)`);

  db.exec(`INSERT INTO ${DB}.qlog_pk VALUES
    ('QueryFinish', '2026-10-01', '2026-10-01 10:00:00', 1, 'old1', 700, 9999, 500000, 1, 5000000, 1024, 'alice', '', 'SELECT old'),
    ('QueryFinish', '2026-10-15', '2026-10-15 11:30:00', 1, 'cur_init', 700, 1200, 200000, 10, 2000000, 2048, 'alice', '', 'SELECT cur'),
    ('QueryFinish', '2026-10-15', '2026-10-15 11:35:00', 0, 'cur_shard', 700, 5000, 900000, 1, 9000000, 4096, 'alice', '', 'SELECT cur shard')`);

  const qlogPk = tableRef(DB, "qlog_pk", {
    type: t.String,
    event_date: t.Date,
    event_time: t.DateTime("UTC"),
    is_initial_query: t.UInt8,
    query_id: t.String,
    normalized_query_hash: t.UInt64,
    query_duration_ms: t.UInt64,
    read_rows: t.UInt64,
    result_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.UInt64,
    user: t.String,
    log_comment: t.String,
    query: t.String,
  });

  // 1. Default initialOnly: true filters out is_initial_query=0, and window emits event_date PK pruning
  const qSummary = qlogPk.pipe(queryLogSummary({ window: "2h", quantiles: [0.5, 0.99], approx: true }));
  verifySafePlan(qSummary);
  const compiledRes = qSummary.sql({ now: FIXED_NOW });
  const compiled = compiledRes.sql;
  assert.match(compiled, /`event_date` >= /);
  assert.match(compiled, /`event_time` >= /);
  assert.match(compiled, /`is_initial_query`, 'Int64'\) = /);
  assert.match(compiled, /quantileOrNull\(/);
  assert.doesNotMatch(compiled, /quantileExactOrNull\(/);

  for (const session of RUN_SESSIONS) {
    const rows = db.run(qSummary, session, {}, {}, FIXED_NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!["executions"], "1");
    closeTo(rows[0]!["total_duration_ms"], 1200);
    assert.ok("p50_ms" in rows[0]! && "p99_ms" in rows[0]!);
  }
  // Measure role attached to custom quantile column
  assert.throws(() => qSummary.agg((r) => ({ bad: r.p99_ms!.mean() })).sql(), /E-ROLE/);

  // EXPLAIN indexes=1 verifies MergeTree primary key pruning activates on event_date + event_time
  const explainRows = db.query(`EXPLAIN indexes = 1 ${compiled}`, wireParams(compiledRes as never));
  const explainText = JSON.stringify(explainRows);
  assert.match(explainText, /PrimaryKey/i);

  // initialOnly: false includes shard query (executions=2, total_duration_ms=6200)
  const qAll = db.run(qlogPk.pipe(queryLogSummary({ window: "2h", initialOnly: false })), {}, {}, {}, FIXED_NOW);
  assert.equal(qAll[0]!["executions"], "2");
  closeTo(qAll[0]!["total_duration_ms"], 6200);

  // 2. slowQueries & fullScanQueries apply initialOnly and event_date PK pruning
  const slowRows = db.run(qlogPk.pipe(slowQueries({ window: "2h", thresholdMs: 1000 })), {}, {}, {}, FIXED_NOW);
  assert.deepEqual(slowRows.map((r) => r.query_id), ["cur_init"]);
  const scanRows = db.run(qlogPk.pipe(fullScanQueries({ window: "2h", minReadRows: 100_000, maxSelectivity: 0.01 })), {}, {}, {}, FIXED_NOW);
  assert.deepEqual(scanRows.map((r) => r.query_id), ["cur_init"]);

  // 3. Role-defaulted time/user + sortBy/quantiles validation
  const roled = qlogPk
    .select((r) => ({
      type: r.type,
      logged_at: r.event_time,
      actor: r.user,
      normalized_query_hash: r.normalized_query_hash,
      query_duration_ms: r.query_duration_ms,
      read_rows: r.read_rows,
      read_bytes: r.read_bytes,
      memory_usage: r.memory_usage,
      log_comment: r.log_comment,
    }))
    .withRoles({ eventTime: "logged_at", entityKeys: ["actor"] });
  const byActor = db.run(roled.pipe(queryLogSummary({ window: "2h", by: "user" })), {}, {}, {}, FIXED_NOW);
  assert.equal(byActor[0]!["actor"], "alice");
  assert.throws(
    () => qlogPk.pipe(queryLogSummary({ sortBy: "p95_ms", quantiles: [0.5, 0.99] })),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

test("§5.6 [fixture]: packs/ops static output schemas resolve queryLogSummary, slowQueries, fullScanQueries, partHealth, columnCompression, stuckMutations, and activeMerges with compile-time E-NAME (#459)", () => {
  type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
  type SchemaOf<F> = F extends Frame<infer S> ? S : never;
  const assertType = <_T extends true>(): void => {};

  const qlogTbl = tableRef(DB, "ops_static_qlog", {
    type: t.String,
    ts: t.DateTime("UTC"),
    event_time: t.DateTime("UTC"),
    query_id: t.String,
    user: t.String,
    normalized_query_hash: t.UInt64,
    query_duration_ms: t.Float64,
    read_rows: t.UInt64,
    result_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.UInt64,
    log_comment: t.String,
    query: t.String,
  });
  const partsTbl = tableRef(DB, "ops_static_parts", {
    database: t.String,
    table: t.String,
    active: t.UInt8,
    rows: t.UInt64,
    bytes_on_disk: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
    part_type: t.String,
  });
  const colsTbl = tableRef(DB, "ops_static_cols", {
    database: t.String,
    table: t.String,
    name: t.String,
    type: t.String,
    data_compressed_bytes: t.UInt64,
    data_uncompressed_bytes: t.UInt64,
  });
  const partsColsTbl = tableRef(DB, "ops_static_pcols", {
    database: t.String,
    table: t.String,
    column: t.String,
    type: t.String,
    active: t.UInt8,
    column_data_compressed_bytes: t.UInt64,
    column_data_uncompressed_bytes: t.UInt64,
  });
  const mutsTbl = tableRef(DB, "ops_static_muts", {
    database: t.String,
    table: t.String,
    mutation_id: t.String,
    command: t.String,
    create_time: t.DateTime("UTC"),
    parts_to_do: t.Int64,
    is_done: t.UInt8,
    latest_fail_reason: t.String,
  });
  const mergesTbl = tableRef(DB, "ops_static_merges", {
    database: t.String,
    table: t.String,
    elapsed: t.Float64,
    progress: t.Float64,
    num_parts: t.UInt64,
    total_size_bytes_compressed: t.UInt64,
    memory_usage: t.UInt64,
    is_mutation: t.UInt8,
  });

  const qlF = qlogTbl.pipe(queryLogSummary({ quantiles: [0.5, 0.99] }));
  type QlS = SchemaOf<typeof qlF>;
  assertType<Exact<QlS["normalized_query_hash"], ColType<TInt<64, false>, false>>>();
  assertType<Exact<QlS["executions"], CountCol>>();
  assertType<Exact<QlS["p50_ms"], ColType<TFloat, true>>>();
  assertType<Exact<QlS["p99_ms"], ColType<TFloat, true>>>();
  assertType<Exact<QlS["error_rate"], ColType<TFloat, false>>>();
  // @ts-expect-error p95_ms was omitted from quantiles: [0.5, 0.99]
  const _badQl = (): unknown => qlF.c.p95_ms;
  assert.equal(typeof _badQl, "function");

  const chdfF = qlogTbl.pipe(queryLogSummary({ by: "chdf" }));
  type ChdfS = SchemaOf<typeof chdfF>;
  assertType<Exact<ChdfS["chdf_plan_hash"], ColType<TStr, true>>>();
  // @ts-expect-error normalized_query_hash is absent when grouping by "chdf"
  const _badChdf = (): unknown => chdfF.c.normalized_query_hash;
  assert.equal(typeof _badChdf, "function");

  const slowF = qlogTbl.pipe(slowQueries({ time: "ts" }));
  type SlowS = SchemaOf<typeof slowF>;
  assertType<Exact<SlowS["event_time"], ColType<TTime, false>>>();
  assertType<Exact<SlowS["query_duration_ms"], ColType<TFloat, false>>>();
  // @ts-expect-error selectivity only belongs to fullScanQueries
  const _badSlow = (): unknown => slowF.c.selectivity;
  assert.equal(typeof _badSlow, "function");

  const scanF = qlogTbl.pipe(fullScanQueries({ time: "ts" }));
  type ScanS = SchemaOf<typeof scanF>;
  assertType<Exact<ScanS["selectivity"], ColType<TFloat, false>>>();
  assertType<Exact<ScanS["scan_ratio"], ColType<TFloat, false>>>();

  const phF = partsTbl.pipe(partHealth());
  type PhS = SchemaOf<typeof phF>;
  assertType<Exact<PhS["active_parts"], CountCol>>();
  assertType<Exact<PhS["total_rows"], ColType<TInt<64, false>, false>>>();
  assertType<Exact<PhS["part_explosion_warning"], ColType<TBool, false>>>();

  const ccColsF = colsTbl.pipe(columnCompression());
  type CcColsS = SchemaOf<typeof ccColsF>;
  assertType<Exact<CcColsS["name"], ColType<TStr, false>>>();
  // @ts-expect-error system.columns emits name, not column
  const _badCc1 = (): unknown => ccColsF.c.column;
  assert.equal(typeof _badCc1, "function");

  const ccPartsF = partsColsTbl.pipe(columnCompression());
  type CcPartsS = SchemaOf<typeof ccPartsF>;
  assertType<Exact<CcPartsS["column"], ColType<TStr, false>>>();
  // @ts-expect-error system.parts_columns auto-detects column instead of name
  const _badCc2 = (): unknown => ccPartsF.c.name;
  assert.equal(typeof _badCc2, "function");

  const mutF = mutsTbl.pipe(stuckMutations());
  type MutS = SchemaOf<typeof mutF>;
  assertType<Exact<MutS["age_seconds"], ColType<TFloat, false>>>();

  const mrgF = mergesTbl.pipe(activeMerges());
  type MrgS = SchemaOf<typeof mrgF>;
  assertType<Exact<MrgS["elapsed"], ColType<TFloat, false>>>();
});

function assertOpsParity(chRows: readonly Record<string, string | null>[], localTbl: Table, label: string): void {
  assert.equal(localTbl.numRows, chRows.length, `${label}: row count mismatch`);
  for (let r = 0; r < chRows.length; r++) {
    const cr = chRows[r]!;
    for (const col of localTbl.columns) {
      const lv = localTbl.col(col.name).get(r);
      const rv = cr[col.name];
      if (lv === null) {
        assert.equal(rv, null, `${label} row ${r} col ${col.name}`);
      } else {
        assert.notEqual(rv, null, `${label} row ${r} col ${col.name}: unexpected ClickHouse null`);
        if (typeof lv === "number") {
          const rn = Number(rv);
          assert.ok(Math.abs(lv - rn) <= 1e-6 * Math.max(1, Math.abs(rn)), `${label} row ${r} col ${col.name}: ${lv} vs ${rn}`);
        } else if (typeof lv === "bigint") {
          assert.equal(lv.toString(), rv, `${label} row ${r} col ${col.name}`);
        } else if (typeof lv === "boolean") {
          assert.equal(lv, rv === "true" || rv === "1", `${label} row ${r} col ${col.name}`);
        } else if (typeof (lv as { toISOString?: () => string }).toISOString === "function") {
          const lIso = (lv as { toISOString: () => string }).toISOString().replace(/\.000Z$/, "Z");
          const rIso = String(rv).replace(" ", "T").replace(/\.000Z?$/, "") + (String(rv).endsWith("Z") ? "" : "Z");
          assert.equal(lIso, rIso, `${label} row ${r} col ${col.name}`);
        } else {
          assert.equal(String(lv), String(rv), `${label} row ${r} col ${col.name}`);
        }
      }
    }
  }
}

test("§5.6, §5.7, L9, L10 [fixture]: all 7 ops functions produce identical results on toLocal(..., { now }) and ClickHouse", async () => {
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [qlogData, partsData, colsData, mutsData, mergesData] = await Promise.all([
      conn.attach(qlogFrame()).collect(),
      conn.attach(partsFrame()).collect(),
      conn.attach(colsFrame()).collect(),
      conn.attach(mutsFrame()).collect(),
      conn.attach(mergesFrame()).collect(),
    ]);
    const qlogLoc = toLocal(qlogData, { now: FIXED_NOW }) as never as ReturnType<typeof qlogFrame>;
    const partsLoc = toLocal(partsData) as never as ReturnType<typeof partsFrame>;
    const colsLoc = toLocal(colsData) as never as ReturnType<typeof colsFrame>;
    const mutsLoc = toLocal(mutsData, { now: FIXED_NOW }) as never as ReturnType<typeof mutsFrame>;
    const mergesLoc = toLocal(mergesData) as never as ReturnType<typeof mergesFrame>;

    const cases: readonly [string, { readonly toIR: () => unknown }, { collect(): Table }][] = [
      ["ops.queryLogSummary(hash)", qlogFrame().pipe(queryLogSummary({ window: "2h" })), qlogLoc.pipe(queryLogSummary({ window: "2h" })) as never],
      ["ops.queryLogSummary(chdf)", qlogFrame().pipe(queryLogSummary({ by: "chdf", chdfOnly: true })), qlogLoc.pipe(queryLogSummary({ by: "chdf", chdfOnly: true })) as never],
      ["ops.slowQueries", qlogFrame().pipe(slowQueries({ thresholdMs: 200, window: "2h" })), qlogLoc.pipe(slowQueries({ thresholdMs: 200, window: "2h" })) as never],
      ["ops.fullScanQueries", qlogFrame().pipe(fullScanQueries({ window: "2h" })), qlogLoc.pipe(fullScanQueries({ window: "2h" })) as never],
      ["ops.partHealth", partsFrame().pipe(partHealth()), partsLoc.pipe(partHealth()) as never],
      ["ops.columnCompression", colsFrame().pipe(columnCompression()), colsLoc.pipe(columnCompression()) as never],
      ["ops.stuckMutations", mutsFrame().pipe(stuckMutations()), mutsLoc.pipe(stuckMutations()) as never],
      ["ops.activeMerges", mergesFrame().pipe(activeMerges()), mergesLoc.pipe(activeMerges()) as never],
    ];
    for (const [label, chPlan, locPlan] of cases) {
      assertOpsParity(db.run(chPlan as never, {}, {}, {}, FIXED_NOW), locPlan.collect(), label);
    }
  } finally {
    await conn.disconnect();
  }
});

test("§5.6, L8, L9, L10, L11, L12 [fixture]: #537 queryLogSummary uses str.extract (>64-char hashes, zero 66-branch CASE) and ops.refreshableViewHealth audits system.view_refreshes on ClickHouse and LocalFrame", async () => {
  // 1. queryLogSummary({ by: "chdf" }) uses extract() instead of 66-branch CASE and preserves >64-char plan hashes
  const longHash = "a".repeat(80);
  db.exec(`DROP TABLE IF EXISTS ${DB}.ops_long_hash_qlog`);
  db.exec(`CREATE TABLE ${DB}.ops_long_hash_qlog (
    type String,
    event_time DateTime('UTC'),
    normalized_query_hash UInt64,
    query_duration_ms UInt64,
    read_rows UInt64,
    read_bytes UInt64,
    memory_usage UInt64,
    user String,
    log_comment String
  ) ENGINE = Memory`);
  db.exec(`INSERT INTO ${DB}.ops_long_hash_qlog VALUES
    ('QueryFinish', '2026-10-05 11:00:00', 1, 10, 100, 1000, 500, 'u1', 'chdf:${longHash} trailing comment'),
    ('QueryFinish', '2026-10-05 11:01:00', 2, 20, 200, 2000, 600, 'u1', 'not_chdf:abc'),
    ('QueryFinish', '2026-10-05 11:02:00', 3, 30, 300, 3000, 700, 'u1', 'chdf:   blank')`);
  const longTbl = tableRef(DB, "ops_long_hash_qlog", {
    type: t.String,
    event_time: t.DateTime("UTC"),
    normalized_query_hash: t.UInt64,
    query_duration_ms: t.UInt64,
    read_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.UInt64,
    user: t.String,
    log_comment: t.String,
  });
  const qChdf = longTbl.pipe(queryLogSummary({ by: "chdf" }));
  const chdfSql = qChdf.sql().sql;
  assert.match(chdfSql, /extract\(/, "queryLogSummary({ by: 'chdf' }) must lower via ClickHouse extract()");
  assert.ok(chdfSql.length < 2500, `expected concise SQL without 66-branch CASE, got ${chdfSql.length} chars`);
  const longRows = db.run(qChdf);
  assert.ok(
    longRows.some((r) => r.chdf_plan_hash === longHash),
    "80-char chdf plan hash must not be truncated at 64 chars",
  );
  assert.ok(
    longRows.some((r) => r.chdf_plan_hash === null && Number(r.executions) === 2),
    "non-chdf and whitespace-only chdf comments must map to NULL",
  );

  // 2. ops.refreshableViewHealth() over system.view_refreshes-shaped table (matching ClickHouse 26.8 & latest schema)
  db.exec(`DROP TABLE IF EXISTS ${DB}.ops_view_refreshes`);
  db.exec(`CREATE TABLE ${DB}.ops_view_refreshes (
    database String,
    view String,
    status String,
    last_success_time Nullable(DateTime('UTC')),
    last_success_duration_ms Nullable(UInt64),
    next_refresh_time Nullable(DateTime('UTC')),
    exception String,
    retry UInt64,
    progress Nullable(Float64)
  ) ENGINE = Memory`);
  // FIXED_NOW is 2026-10-15T12:00:00Z
  db.exec(`INSERT INTO ${DB}.ops_view_refreshes VALUES
    ('analytics', 'mv_healthy', 'Scheduled', '2026-10-15 11:55:00', 420, '2026-10-15 12:05:00', '', 0, NULL),
    ('analytics', 'mv_overdue', 'Scheduled', '2026-10-15 11:00:00', 800, '2026-10-15 11:50:00', '', 0, NULL),
    ('analytics', 'mv_failed', 'Scheduled', '2026-10-15 10:00:00', 300, '2026-10-15 12:10:00', 'Code: 60. Table missing', 3, 0.25),
    ('analytics', 'mv_disabled', 'Disabled', NULL, NULL, '2026-10-15 11:00:00', '', 0, NULL),
    ('other_db', 'mv_missing_dep', 'MissingDependencies', NULL, NULL, NULL, '', 0, NULL)`);
  const rmvTbl = tableRef(DB, "ops_view_refreshes", {
    database: t.String,
    view: t.String,
    status: t.String,
    last_success_time: t.Nullable(t.DateTime("UTC")),
    last_success_duration_ms: t.Nullable(t.UInt64),
    next_refresh_time: t.Nullable(t.DateTime("UTC")),
    exception: t.String,
    retry: t.UInt64,
    progress: t.Nullable(t.Float64),
  });

  const qAll = rmvTbl.pipe(refreshableViewHealth());
  assert.equal(planHash(loadPlan(canonicalize(qAll.toIR()), { mode: "safe" })), planHash(qAll.toIR()));
  const rowsAll = db.run(qAll, {}, {}, {}, FIXED_NOW);
  assert.equal(rowsAll.length, 5);
  const byView = Object.fromEntries(rowsAll.map((r) => [String(r.view), r]));

  assert.equal(byView["mv_healthy"]!.last_refresh_result, "Finished");
  assert.equal(Number(byView["mv_healthy"]!.last_success_age_s), 300);
  assert.equal(Number(byView["mv_healthy"]!.overdue_seconds), 0);
  assert.equal(boolVal(byView["mv_healthy"]!.is_overdue), false);
  assert.equal(boolVal(byView["mv_healthy"]!.is_unhealthy), false);

  assert.equal(Number(byView["mv_overdue"]!.overdue_seconds), 600);
  assert.equal(boolVal(byView["mv_overdue"]!.is_overdue), true);
  assert.equal(boolVal(byView["mv_overdue"]!.is_unhealthy), true);

  assert.equal(byView["mv_failed"]!.last_refresh_result, "Error");
  assert.equal(Number(byView["mv_failed"]!.retry), 3);
  assert.equal(boolVal(byView["mv_failed"]!.is_overdue), false);
  assert.equal(boolVal(byView["mv_failed"]!.is_unhealthy), true);

  assert.equal(byView["mv_disabled"]!.last_refresh_result, "Unknown");
  assert.equal(byView["mv_disabled"]!.last_success_age_s, null);
  assert.equal(boolVal(byView["mv_disabled"]!.is_overdue), false, "Disabled views must not be flagged overdue");
  assert.equal(boolVal(byView["mv_disabled"]!.is_unhealthy), false);

  assert.equal(boolVal(byView["mv_missing_dep"]!.is_unhealthy), true);

  // Filters: onlyUnhealthy, onlyFailed, overdueGraceSeconds, database, maxAgeSeconds
  const unhealthy = db.run(rmvTbl.pipe(refreshableViewHealth({ onlyUnhealthy: true })), {}, {}, {}, FIXED_NOW);
  assert.deepEqual(
    unhealthy.map((r) => r.view).sort(),
    ["mv_failed", "mv_missing_dep", "mv_overdue"],
  );
  const failed = db.run(rmvTbl.pipe(refreshableViewHealth({ onlyFailed: true })), {}, {}, {}, FIXED_NOW);
  assert.deepEqual(failed.map((r) => r.view), ["mv_failed"]);
  const withGrace = db.run(
    rmvTbl.pipe(refreshableViewHealth({ database: "analytics", overdueGraceSeconds: 900, onlyUnhealthy: true })),
    {},
    {},
    {},
    FIXED_NOW,
  );
  assert.deepEqual(withGrace.map((r) => r.view), ["mv_failed"], "900s grace suppresses 600s overdue view");

  // Non-additive measure role guards (L12)
  assert.throws(() => qAll.agg((r) => ({ bad: r.last_success_age_s.sum() })), /E-ROLE/);
  assert.throws(() => qAll.agg((r) => ({ bad: r.overdue_seconds.mean() })), /E-ROLE/);
  assert.throws(() => qAll.agg((r) => ({ bad: r.progress.mean() })), /E-ROLE/);

  // Real system.view_refreshes query compiles and runs cleanly on ClickHouse
  const realRmv = tableRef("system", "view_refreshes", {
    database: t.String,
    view: t.String,
    status: t.String,
    last_success_time: t.Nullable(t.DateTime("UTC")),
    last_success_duration_ms: t.Nullable(t.UInt64),
    next_refresh_time: t.Nullable(t.DateTime("UTC")),
    exception: t.String,
    retry: t.UInt64,
    progress: t.Nullable(t.Float64),
  });
  const realRows = db.run(realRmv.pipe(refreshableViewHealth()), {}, {}, {}, FIXED_NOW);
  assert.ok(Array.isArray(realRows));

  // LocalFrame parity
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const rmvData = await conn.attach(rmvTbl).collect();
    const rmvLoc = toLocal(rmvData, { now: FIXED_NOW }) as never as typeof rmvTbl;
    assertOpsParity(
      rowsAll,
      rmvLoc.pipe(refreshableViewHealth()).collect() as unknown as Table,
      "ops.refreshableViewHealth",
    );
    assertOpsParity(
      unhealthy,
      rmvLoc.pipe(refreshableViewHealth({ onlyUnhealthy: true })).collect() as unknown as Table,
      "ops.refreshableViewHealth(onlyUnhealthy)",
    );
  } finally {
    await conn.disconnect();
    db.exec(`DROP TABLE IF EXISTS ${DB}.ops_long_hash_qlog`);
    db.exec(`DROP TABLE IF EXISTS ${DB}.ops_view_refreshes`);
  }
  assert.equal(ops.refreshableViewHealth, refreshableViewHealth);
});

test("§5.6, L9, L11 [fixture]: (decision 0190, #573) ops uniform on time-column alias matches time/createTimeCol and rejects passing both", () => {
  assert.equal(
    planHash(qlogFrame().pipe(queryLogSummary({ on: "event_time", window: "2h" })).toIR()),
    planHash(qlogFrame().pipe(queryLogSummary({ time: "event_time", window: "2h" })).toIR()),
  );
  assert.equal(
    planHash(qlogFrame().pipe(slowQueries({ on: "event_time", window: "2h" })).toIR()),
    planHash(qlogFrame().pipe(slowQueries({ time: "event_time", window: "2h" })).toIR()),
  );
  assert.equal(
    planHash(qlogFrame().pipe(fullScanQueries({ on: "event_time", window: "2h" })).toIR()),
    planHash(qlogFrame().pipe(fullScanQueries({ time: "event_time", window: "2h" })).toIR()),
  );
  assert.equal(
    planHash(mutsFrame().pipe(stuckMutations({ on: "create_time" })).toIR()),
    planHash(mutsFrame().pipe(stuckMutations({ createTimeCol: "create_time" })).toIR()),
  );
  assert.deepEqual(
    db.run(qlogFrame().pipe(queryLogSummary({ on: "event_time", window: "2h" })), {}, {}, {}, FIXED_NOW),
    db.run(qlogFrame().pipe(queryLogSummary({ time: "event_time", window: "2h" })), {}, {}, {}, FIXED_NOW),
  );
  assert.deepEqual(
    db.run(mutsFrame().pipe(stuckMutations({ on: "create_time" })), {}, {}, {}, FIXED_NOW),
    db.run(mutsFrame().pipe(stuckMutations({ createTimeCol: "create_time" })), {}, {}, {}, FIXED_NOW),
  );

  for (const call of [
    () => queryLogSummary({ on: "event_time", time: "event_time" } as never),
    () => slowQueries({ on: "event_time", time: "event_time" } as never),
    () => fullScanQueries({ on: "event_time", time: "event_time" } as never),
    () => stuckMutations({ on: "create_time", createTimeCol: "create_time" } as never),
  ]) {
    assert.throws(call, (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  }
});

test("§5.6, L1, L10 [fixture]: dual-mode ops transforms match pipe SQL, preserve Frame/LocalFrame types, and reject invalid arguments (#628, decision 0220)", async () => {
  const ql = qlogFrame();
  const prt = partsFrame();
  const col = colsFrame();
  const mut = mutsFrame();
  const mrg = mergesFrame();
  const rmv = tableRef(DB, "ops628_rmv", {
    database: t.String,
    view: t.String,
    status: t.String,
    last_refresh_result: t.String,
    last_success_time: t.Nullable(t.DateTime("UTC")),
    last_success_duration_ms: t.Nullable(t.UInt64),
    next_refresh_time: t.Nullable(t.DateTime("UTC")),
    exception: t.String,
    retry: t.UInt64,
    progress: t.Nullable(t.Float64),
  });

  const pairs = [
    [queryLogSummary(ql), ql.pipe(queryLogSummary())],
    [queryLogSummary(ql, { window: "2h", by: "user" }), ql.pipe(queryLogSummary({ window: "2h", by: "user" }))],
    [slowQueries(ql), ql.pipe(slowQueries())],
    [slowQueries(ql, { thresholdMs: 500, limit: 5 }), ql.pipe(slowQueries({ thresholdMs: 500, limit: 5 }))],
    [fullScanQueries(ql), ql.pipe(fullScanQueries())],
    [fullScanQueries(ql, { minReadRows: 1000 }), ql.pipe(fullScanQueries({ minReadRows: 1000 }))],
    [partHealth(prt), prt.pipe(partHealth())],
    [partHealth(prt, { warnParts: 2 }), prt.pipe(partHealth({ warnParts: 2 }))],
    [columnCompression(col), col.pipe(columnCompression())],
    [columnCompression(col, { minBytes: 1000 }), col.pipe(columnCompression({ minBytes: 1000 }))],
    [stuckMutations(mut), mut.pipe(stuckMutations())],
    [stuckMutations(mut, { onlyFailed: true }), mut.pipe(stuckMutations({ onlyFailed: true }))],
    [activeMerges(mrg), mrg.pipe(activeMerges())],
    [activeMerges(mrg, { onlyMutations: true }), mrg.pipe(activeMerges({ onlyMutations: true }))],
    [refreshableViewHealth(rmv), rmv.pipe(refreshableViewHealth())],
    [refreshableViewHealth(rmv, { onlyUnhealthy: true }), rmv.pipe(refreshableViewHealth({ onlyUnhealthy: true }))],
  ] as const;

  for (const [direct, piped] of pairs) {
    assert.deepEqual(direct.sql({ now: FIXED_NOW }), piped.sql({ now: FIXED_NOW }));
    assert.equal(planHash(direct.toIR()), planHash(piped.toIR()));
  }

  // LocalFrame preservation & execution parity across all 8 ops transforms
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: db.transport() });
  try {
    const [qlData, prtData, colData, mutData, mrgData] = await Promise.all([
      conn.attach(ql).collect(),
      conn.attach(prt).collect(),
      conn.attach(col).collect(),
      conn.attach(mut).collect(),
      conn.attach(mrg).collect(),
    ]);
    const locQl = toLocal(qlData, { now: FIXED_NOW });
    const locPrt = toLocal(prtData, { now: FIXED_NOW });
    const locCol = toLocal(colData, { now: FIXED_NOW });
    const locMut = toLocal(mutData, { now: FIXED_NOW });
    const locMrg = toLocal(mrgData, { now: FIXED_NOW });
    const locRmv = toLocal(
      fromRows(
        [
          {
            database: "analytics",
            view: "v_ok",
            status: "Scheduled",
            last_refresh_result: "Finished",
            last_success_time: "2026-10-15T11:55:00Z",
            last_success_duration_ms: 120n,
            next_refresh_time: "2026-10-15T12:05:00Z",
            exception: "",
            retry: 0n,
            progress: 1,
          },
        ],
        {
          columns: {
            database: t.String,
            view: t.String,
            status: t.String,
            last_refresh_result: t.String,
            last_success_time: t.Nullable(t.DateTime("UTC")),
            last_success_duration_ms: t.Nullable(t.UInt64),
            next_refresh_time: t.Nullable(t.DateTime("UTC")),
            exception: t.String,
            retry: t.UInt64,
            progress: t.Nullable(t.Float64),
          },
        },
      ),
      { now: FIXED_NOW },
    );

    const lQl: LocalFrame<any> = queryLogSummary(locQl, { window: "2h" });
    const lSlow: LocalFrame<any> = slowQueries(locQl, { window: "2h" });
    const lScan: LocalFrame<any> = fullScanQueries(locQl, { window: "2h" });
    const lPrt: LocalFrame<any> = partHealth(locPrt);
    const lCol: LocalFrame<any> = columnCompression(locCol);
    const lMut: LocalFrame<any> = stuckMutations(locMut);
    const lMrg: LocalFrame<any> = activeMerges(locMrg);
    const lRmv: LocalFrame<any> = refreshableViewHealth(locRmv);

    assert.deepEqual(lQl.collect().toObjects(), locQl.pipe(queryLogSummary({ window: "2h" })).collect().toObjects());
    assert.deepEqual(lSlow.collect().toObjects(), locQl.pipe(slowQueries({ window: "2h" })).collect().toObjects());
    assert.deepEqual(lScan.collect().toObjects(), locQl.pipe(fullScanQueries({ window: "2h" })).collect().toObjects());
    assert.deepEqual(lPrt.collect().toObjects(), locPrt.pipe(partHealth()).collect().toObjects());
    assert.deepEqual(lCol.collect().toObjects(), locCol.pipe(columnCompression()).collect().toObjects());
    assert.deepEqual(lMut.collect().toObjects(), locMut.pipe(stuckMutations()).collect().toObjects());
    assert.deepEqual(lMrg.collect().toObjects(), locMrg.pipe(activeMerges()).collect().toObjects());
    assert.deepEqual(lRmv.collect().toObjects(), locRmv.pipe(refreshableViewHealth()).collect().toObjects());
  } finally {
    await conn.disconnect();
  }

  // Invalid arguments reject cleanly with E-TYPE
  for (const fn of [queryLogSummary, slowQueries, fullScanQueries, partHealth, columnCompression, stuckMutations, activeMerges, refreshableViewHealth] as const) {
    assert.throws(() => (fn as (...args: unknown[]) => unknown)(42, {}), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
    assert.throws(() => (fn as (...args: unknown[]) => unknown)(ql, { bogus: 1 }), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
    assert.throws(() => (fn as (...args: unknown[]) => unknown)(ql, {}, "extra"), (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE");
  }
});





test("L10, L15 [fixture]: (#717) ops.replicaHealth, ops.diskCacheHealth, and ops.dictionaryHealth work dual-mode, safe-mode, and on LocalFrame", () => {
  const replicas = fromRows(
    [
      { database: "prod", table: "ok_tbl", is_readonly: 0, is_session_expired: 0, queue_size: 2, absolute_delay: 0, total_replicas: 3, active_replicas: 3 },
      { database: "prod", table: "lag_tbl", is_readonly: 0, is_session_expired: 0, queue_size: 200, absolute_delay: 600, total_replicas: 3, active_replicas: 2 },
    ],
    {
      columns: {
        database: t.String,
        table: t.String,
        is_readonly: t.UInt8,
        is_session_expired: t.UInt8,
        queue_size: t.UInt32,
        absolute_delay: t.UInt32,
        total_replicas: t.UInt8,
        active_replicas: t.UInt8,
      },
    },
  );
  const repRows = replicaHealth(toLocal(replicas), { maxDelaySeconds: 300, maxQueueSize: 100 }).collect().toObjects();
  assert.equal(repRows[0]!["table"], "lag_tbl");
  assert.equal(repRows[0]!["is_unhealthy"], true);
  assert.equal(repRows[0]!["is_degraded"], true);
  assert.equal(repRows[0]!["is_lagging"], true);
  assert.equal(repRows[0]!["is_queue_high"], true);
  assert.equal(repRows[1]!["is_unhealthy"], false);
  assert.equal(toLocal(replicas).pipe(ops.replicaHealth({ onlyUnhealthy: true })).collect().numRows, 1);

  const disks = fromRows(
    [
      { name: "default", free_space: 500, total_space: 1000, cache_hits: 80, cache_misses: 20 },
      { name: "cold", free_space: 50, total_space: 1000, cache_hits: 10, cache_misses: 90 },
    ],
    { columns: { name: t.String, free_space: t.UInt64, total_space: t.UInt64, cache_hits: t.UInt64, cache_misses: t.UInt64 } },
  );
  const dskRows = diskCacheHealth(toLocal(disks), { minFreeRatio: 0.15 }).collect().toObjects();
  assert.equal(dskRows[0]!["name"], "cold");
  assert.equal(dskRows[0]!["is_low_space"], true);
  assert.equal(dskRows[0]!["cache_hit_ratio"], 0.1);
  assert.equal(dskRows[1]!["is_low_space"], false);
  assert.equal(dskRows[1]!["cache_hit_ratio"], 0.8);

  const dicts = fromRows(
    [
      { database: "default", name: "good_dict", status: "LOADED", bytes_allocated: 1_048_576, element_count: 1024, last_exception: "" },
      { database: "default", name: "bad_dict", status: "FAILED", bytes_allocated: 0, element_count: 0, last_exception: "boom" },
    ],
    { columns: { database: t.String, name: t.String, status: t.String, bytes_allocated: t.UInt64, element_count: t.UInt64, last_exception: t.String } },
  );
  const dctRows = dictionaryHealth(toLocal(dicts)).collect().toObjects();
  assert.equal(dctRows[0]!["name"], "bad_dict");
  assert.equal(dctRows[0]!["is_unhealthy"], true);
  assert.equal(dctRows[0]!["has_exception"], true);
  assert.equal(dctRows[1]!["allocated_mib"], 1);
  assert.equal(dctRows[1]!["avg_bytes_per_element"], 1024);
  assert.equal(dctRows[1]!["is_unhealthy"], false);

  // Safe-mode IR round-trip (empty allowFunctions)
  const rRef = tableRef("system", "replicas", { database: t.String, table: t.String, is_readonly: t.UInt8, is_session_expired: t.UInt8, queue_size: t.UInt32, absolute_delay: t.UInt32, total_replicas: t.UInt8, active_replicas: t.UInt8 });
  const dRef = tableRef("system", "disks", { name: t.String, free_space: t.UInt64, total_space: t.UInt64, cache_hits: t.UInt64, cache_misses: t.UInt64 });
  const xRef = tableRef("system", "dictionaries", { database: t.String, name: t.String, status: t.String, bytes_allocated: t.UInt64, element_count: t.UInt64, last_exception: t.String });
  for (const p of [rRef.pipe(replicaHealth()), dRef.pipe(diskCacheHealth()), xRef.pipe(dictionaryHealth())]) {
    assert.equal(planHash(loadPlan(p.toIR(), { mode: "safe", allowFunctions: [] })), planHash(p.toIR()));
  }
  assert.throws(() => diskCacheHealth(dRef, { minFreeRatio: 2 }), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("L12 [fixture]: (Wave E2, #735) ops queryLogSummary({ by: 'user' }) resolves single entityKeys statically", () => {
  const qlBase = tableRef(DB, "ops735_ql", {
    type: t.String,
    event_time: t.DateTime("UTC"),
    normalized_query_hash: t.UInt64,
    query_duration_ms: t.UInt64,
    read_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.UInt64,
    actor: t.String,
    db_user: t.String,
    user: t.String,
    log_comment: t.String,
  });
  const qlRoled = qlBase.withRoles({ entityKeys: ["actor"], eventTime: "event_time" });

  const qRole = queryLogSummary(qlRoled, { by: "user" }).select("actor", "executions").sortBy("actor");
  // @ts-expect-error single entityKey 'actor' takes precedence over 'user'
  assert.throws(() => queryLogSummary(qlRoled, { by: "user" }).sortBy("user"), /E-NAME/);
  assert.equal(
    planHash(queryLogSummary(qlRoled, { by: "user" }).toIR()),
    planHash(queryLogSummary(qlRoled, { by: "user", user: "actor" }).toIR()),
  );
  assert.ok(qRole.sql().sql.includes("actor"));

  const qOverride = queryLogSummary(qlRoled, { by: "user", user: "db_user" }).sortBy("db_user");
  // @ts-expect-error explicit user: 'db_user' replaces entityKeys column 'actor'
  assert.throws(() => qOverride.sortBy("actor"), /E-NAME/);
  assert.ok(qOverride.sql().sql.includes("db_user"));

  const qPlain = queryLogSummary(qlBase, { by: "user" }).sortBy("user");
  // @ts-expect-error unannotated frame defaults to 'user', not 'actor'
  assert.throws(() => qPlain.sortBy("actor"), /E-NAME/);
  assert.ok(qPlain.sql().sql.includes("user"));
});

test("§5.6, L8, L10, L12, L15 [fixture]: (#791, ADR 0261) ops health bug fixes, static schemas, liveQueries, queryErrors, live system tables, and parameterized sealedQueryStats", async () => {
  assert.equal(ops.liveQueries, liveQueries);
  assert.equal(ops.queryErrors, queryErrors);

  // 1. dictionaryHealth: epoch-0 last_successful_update_time is NOT flagged stale; LOADED_AND_RELOADING is healthy
  const dicts = toLocal(
    fromRows(
      [
        { database: "d", name: "lazy", status: "LOADED", bytes_allocated: 100, element_count: 10, last_exception: "", last_successful_update_time: "1970-01-01T00:00:00Z" },
        { database: "d", name: "reloading", status: "LOADED_AND_RELOADING", bytes_allocated: 200, element_count: 20, last_exception: "", last_successful_update_time: "2026-10-15T11:59:30Z" },
      ],
      {
        columns: {
          database: t.String,
          name: t.String,
          status: t.String,
          bytes_allocated: t.UInt64,
          element_count: t.UInt64,
          last_exception: t.String,
          last_successful_update_time: t.DateTime("UTC"),
        },
      },
    ),
    { now: FIXED_NOW },
  );
  const dctOut = dictionaryHealth(dicts, { staleAfterSeconds: 60 }).sortBy("name").collect().toObjects();
  assert.equal(dctOut[0]!["name"], "lazy");
  assert.equal(dctOut[0]!["last_update_age_s"], null);
  assert.equal(dctOut[0]!["is_stale"], false);
  assert.equal(dctOut[0]!["is_unhealthy"], false);
  assert.equal(dctOut[1]!["name"], "reloading");
  assert.equal(dctOut[1]!["is_loaded"], true);
  assert.equal(dctOut[1]!["is_stale"], false);
  assert.equal(dctOut[1]!["is_unhealthy"], false);

  // 2. diskCacheHealth: total_space = 0 emits NULL ratios and is_low_space = false
  const disks = toLocal(
    fromRows(
      [{ name: "virtual", free_space: 0, total_space: 0 }],
      { columns: { name: t.String, free_space: t.UInt64, total_space: t.UInt64 } },
    ),
  );
  const dskOut = diskCacheHealth(disks).collect().toObjects();
  assert.equal(dskOut[0]!["free_ratio"], null);
  assert.equal(dskOut[0]!["used_ratio"], null);
  assert.equal(dskOut[0]!["is_low_space"], false);

  // 3. replicaHealth: non-empty zookeeper_exception triggers is_unhealthy; non-numeric queue_size fails E-TYPE
  const reps = toLocal(
    fromRows(
      [{ database: "d", table: "zk_bad", is_readonly: 0, is_session_expired: 0, queue_size: 0, absolute_delay: 0, total_replicas: 2, active_replicas: 2, zookeeper_exception: "KeeperException" }],
      {
        columns: {
          database: t.String,
          table: t.String,
          is_readonly: t.UInt8,
          is_session_expired: t.UInt8,
          queue_size: t.UInt32,
          absolute_delay: t.UInt32,
          total_replicas: t.UInt8,
          active_replicas: t.UInt8,
          zookeeper_exception: t.String,
        },
      },
    ),
  );
  const repOut = replicaHealth(reps).collect().toObjects();
  assert.equal(repOut[0]!["is_unhealthy"], true);
  assert.throws(
    () =>
      replicaHealth(
        tableRef("system", "replicas", {
          database: t.String,
          table: t.String,
          is_readonly: t.UInt8,
          is_session_expired: t.UInt8,
          queue_size: t.String,
          absolute_delay: t.UInt32,
          total_replicas: t.UInt8,
          active_replicas: t.UInt8,
        }),
      ),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );

  // 4. ops.liveQueries & ops.queryErrors on LocalFrame, safe-mode IR, and live ClickHouse system tables
  const procsLocal = toLocal(
    fromRows(
      [
        { query_id: "q_fast", user: "default", query: "SELECT 1", elapsed: 0.2, read_rows: 1, read_bytes: 8, memory_usage: 1024, peak_memory_usage: 2048, is_cancelled: 0, is_internal: 0 },
        { query_id: "q_slow", user: "analyst", query: "SELECT count() FROM big", elapsed: 25.0, read_rows: 1000, read_bytes: 8000, memory_usage: 4096, peak_memory_usage: 8192, is_cancelled: 0, is_internal: 0 },
        { query_id: "q_int", user: "system", query: "MERGE", elapsed: 99.0, read_rows: 1000, read_bytes: 8000, memory_usage: 4096, peak_memory_usage: 8192, is_cancelled: 0, is_internal: 1 },
      ],
      {
        columns: {
          query_id: t.String,
          user: t.String,
          query: t.String,
          elapsed: t.Float64,
          read_rows: t.UInt64,
          read_bytes: t.UInt64,
          memory_usage: t.Int64,
          peak_memory_usage: t.Int64,
          is_cancelled: t.UInt8,
          is_internal: t.UInt8,
        },
      },
    ),
  );
  const lqOut = liveQueries(procsLocal, { onlyWarnings: true }).collect().toObjects();
  assert.equal(lqOut.length, 1);
  assert.equal(lqOut[0]!["query_id"], "q_slow");
  assert.equal(lqOut[0]!["is_slow"], true);
  assert.equal(lqOut[0]!["is_warning"], true);

  const errsLocal = toLocal(
    fromRows(
      [
        { name: "UNKNOWN_IDENTIFIER", code: 47, value: 12, last_error_time: "2026-10-15T11:30:00Z", last_error_message: "missing col", remote: 0 },
        { name: "OLD_ERR", code: 60, value: 5, last_error_time: "2026-10-01T00:00:00Z", last_error_message: "old", remote: 1 },
      ],
      {
        columns: {
          name: t.String,
          code: t.Int32,
          value: t.UInt64,
          last_error_time: t.DateTime("UTC"),
          last_error_message: t.String,
          remote: t.UInt8,
        },
      },
    ),
    { now: FIXED_NOW },
  );
  const qeOut = queryErrors(errsLocal, { window: "2h", includeRemote: false }).collect().toObjects();
  assert.equal(qeOut.length, 1);
  assert.equal(qeOut[0]!["name"], "UNKNOWN_IDENTIFIER");
  assert.equal(qeOut[0]!["is_recent"], true);
  assert.equal(qeOut[0]!["is_remote"], false);

  // Live ClickHouse system.processes & system.errors (common 26.8/26.12 columns)
  const liveProcsRef = tableRef("system", "processes", {
    query_id: t.String,
    user: t.String,
    query: t.String,
    elapsed: t.Float64,
    read_rows: t.UInt64,
    read_bytes: t.UInt64,
    memory_usage: t.Int64,
    peak_memory_usage: t.Int64,
    is_cancelled: t.UInt8,
    is_internal: t.UInt8,
    current_database: t.String,
    client_name: t.String,
    normalized_query_hash: t.UInt64,
  });
  const liveErrsRef = tableRef("system", "errors", {
    name: t.String,
    code: t.Int32,
    value: t.UInt64,
    last_error_time: t.DateTime("UTC"),
    last_error_message: t.String,
    remote: t.UInt8,
  });
  const liveLq = liveQueries(liveProcsRef);
  const liveQe = queryErrors(liveErrsRef);
  assert.equal(planHash(loadPlan(canonicalize(liveLq.toIR()), { mode: "safe", allowFunctions: [] })), planHash(liveLq.toIR()));
  assert.equal(planHash(loadPlan(canonicalize(liveQe.toIR()), { mode: "safe", allowFunctions: [] })), planHash(liveQe.toIR()));
  for (const session of RUN_SESSIONS) {
    assert.ok(Array.isArray(db.run(liveLq, session)));
    assert.ok(Array.isArray(db.run(liveQe, session, {}, {}, FIXED_NOW)));
  }

  // 5. sealedQueryStats Connection path uses rawSql parameterized binds (zero literal interpolation)
  let capturedRaw: { node?: unknown } | undefined;
  const fakeConn = {
    db: "default",
    query(rawExpr: unknown) {
      capturedRaw = rawExpr as { node?: unknown };
      return {
        async collect() {
          return fromRows([], {
            columns: {
              query_id: t.String,
              hash: t.String,
              requests: t.UInt64,
              rps: t.Float64,
              p50_ms: t.Float64,
              p95_ms: t.Float64,
              p99_ms: t.Float64,
              total_read_rows: t.UInt64,
              total_read_bytes: t.UInt64,
              errors: t.UInt64,
            },
          });
        },
      };
    },
  };
  await sealedQueryStats(fakeConn, { queryId: "q'inject", hash: "h\"123" });
  const rawJson = JSON.stringify(capturedRaw?.node ?? {});
  assert.ok(rawJson.includes("q'inject"), "rawSql node must carry value separately");
  assert.doesNotMatch(rawJson, /'q\\'inject'|'q'inject'/, "must never wrap filter in single quotes");
  const fakeParts = (capturedRaw?.node as { parts?: readonly unknown[] })?.parts ?? [];
  const litParts = fakeParts.filter((p) => typeof p === "object" && p !== null && (p as { kind?: string }).kind === "lit");
  assert.equal(litParts.length, 2, "must emit 2 separate typed lit IR nodes for L8 parameterization");
});
