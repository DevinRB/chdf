// Tests for @chdf/chdf/ddl (schema-as-code, migrations, Cloud-to-local seeding) and chdf migrate/seed CLI
// (spec §3.2, §4.1, §4.6; L1, L2, L8, L10; decision 0239, #716).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CatalogSnapshot } from "../spec/contracts.ts";
import { connectLocal } from "../src/chdb.ts";
import { runCli, type CliIo } from "../src/cli.ts";
import { connectImpl as connect, connectionSnapshot } from "../src/connect.ts";
import {
  defineTable,
  executeDdlStatements,
  json,
  mapToLocalEngine,
  planMigration,
  seedCatalog,
  snapshotFromTables,
  snapshotToDdl,
} from "../src/ddl.ts";
import { formatDtype, parseDtype } from "../src/dtype.ts";
import { catalog, specOf } from "../src/catalog.ts";
import { ChdfError, count, sql, t } from "../src/index.ts";
import { Fr, isFrame } from "../src/frame.ts";
import { fromDdl, snapshotOf, type Row } from "../src/pull.ts";

const CH_URL = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";

function captureIo(): { readonly io: CliIo; readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    },
  };
}

function assertChdfCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ChdfError, `expected ChdfError(${code}), got ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

async function isClickHouseReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/ping`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function execHttpRaw(url: string, statement: string): Promise<void> {
  const res = await fetch(`${url.replace(/\/+$/, "")}/`, {
    method: "POST",
    body: statement,
  });
  if (!res.ok) {
    throw new Error(`ClickHouse HTTP ${res.status}: ${await res.text()}`);
  }
  await res.text();
}

test("L1, L2, L10 [fixture]: defineTable returns a frozen non-thenable Frame with null-prototype column namespace and compiles queries", () => {
  const trades = defineTable({
    database: "market",
    name: "trades",
    columns: {
      ts: t.DateTime64(3, "UTC"),
      sym: t.LowCardinality(t.String),
      price: t.Float64,
      qty: t.UInt32,
    },
    engine: { name: "ReplacingMergeTree", version: "ts" },
    orderBy: ["sym", "ts"],
    roles: {
      entityKeys: ["sym"],
      eventTime: "ts",
      measures: { price: { kind: "nonAdditive" }, qty: { kind: "additive" } },
    },
    tableComment: "Equity trades",
  });

  // L1: not thenable; is a genuine Frame/Fr subclass.
  assert.equal(trades instanceof Fr, true);
  assert.equal(isFrame(trades), true);
  assert.equal("then" in (trades as unknown as Record<string, unknown>), false);
  assert.equal(Object.isFrozen(trades), true);

  // L2: column namespace is frozen null-prototype object.
  assert.equal(Object.getPrototypeOf(trades.c), null);
  assert.equal(Object.isFrozen(trades.c), true);
  assert.deepEqual(Object.keys(trades.c).sort(), ["price", "qty", "sym", "ts"]);

  // Queryable as a full Frame.
  const compiled = trades
    .filter((r) => r.qty.gt(0))
    .groupBy("sym")
    .agg((r) => ({ n: count(), vol: r.qty.sum() }))
    .sql();
  assert.match(compiled.sql, /FROM `market`\.`trades`/);
  assert.match(compiled.sql, /GROUP BY/);

  // Preserves roles in both Frame and TableInfo.
  assert.deepEqual(trades.roles().roles.entityKeys, ["sym"]);
  assert.equal(trades.roles().roles.eventTime, "ts");
  const info = trades.toTableInfo();
  assert.equal(info.database, "market");
  assert.equal(info.table, "trades");
  assert.equal(info.engine, "ReplacingMergeTree");
  assert.deepEqual(info.sortingKey, ["sym", "ts"]);
  assert.deepEqual(info.primaryKey, ["sym", "ts"]);
  assert.equal(info.comment, "Equity trades");
  assert.deepEqual(info.roles.annotated.entityKeys, ["sym"]);
});

test("L8, L10 [fixture]: defineTable emits valid DDL for all 7 engines, physical options, codecs, skip indexes, projections, constraints, and TTL", () => {
  const baseCols = {
    ts: t.DateTime64(3),
    sym: t.String,
    val: t.Float64,
    qty: t.UInt64,
    ver: t.UInt64,
    sign: t.Int8,
    deleted: t.UInt8,
  };

  const mergeTbl = defineTable({
    database: "eng",
    name: "mt",
    columns: baseCols,
    engine: "MergeTree",
    orderBy: ["sym", "ts"],
    primaryKey: "sym",
    partitionBy: "toYYYYMM(ts)",
    sampleBy: "sym",
    ttl: "toDateTime(ts) + INTERVAL 90 DAY",
    codecs: { ts: "Delta, ZSTD(3)", sym: "ZSTD(1)" },
    defaults: {
      qty: "1",
      val: { kind: "MATERIALIZED", expression: "toFloat64(qty) * 2.0" },
    },
    comments: { sym: "Ticker symbol", val: "Derived value" },
    constraints: [
      { name: "c_qty", kind: "check", expression: "qty >= 0" },
      { name: "a_sym", kind: "assume", expression: "notEmpty(sym)" },
    ],
    indexes: [
      { name: "idx_ts", expression: "ts", type: "minmax", granularity: 4 },
      { name: "idx_sym", expression: "sym", type: "bloom_filter(0.01)", granularity: 2 },
      { name: "idx_tok", expression: "sym", type: "tokenbf_v1(32768, 3, 0)" },
      { name: "idx_ng", expression: "sym", type: "ngrambf_v1(4, 512, 2, 0)" },
      { name: "idx_set", expression: "val", type: "set(100)" },
      { name: "idx_txt", expression: "sym", type: "text(tokenizer = 'splitByNonAlpha')" },
    ],
    projections: [
      { name: "p_by_ts", orderBy: ["ts", "sym"] },
      { name: "p_agg", select: "sym, sum(qty)", groupBy: ["sym"], orderBy: ["sym"] },
    ],
    settings: { index_granularity: 8192, allow_nullable_key: false },
    tableComment: "Full MergeTree table",
  });
  const mtDdl = mergeTbl.toDDL();
  assert.match(mtDdl, /CREATE TABLE IF NOT EXISTS `eng`\.`mt`/);
  assert.match(mtDdl, /ENGINE = MergeTree\(\)/);
  assert.match(mtDdl, /PARTITION BY toYYYYMM\(`ts`\)/);
  assert.match(mtDdl, /PRIMARY KEY `sym`/);
  assert.match(mtDdl, /ORDER BY \(`sym`, `ts`\)/);
  assert.match(mtDdl, /SAMPLE BY `sym`/);
  assert.match(mtDdl, /TTL toDateTime\(ts\) \+ INTERVAL 90 DAY/);
  assert.match(mtDdl, /CODEC\(Delta, ZSTD\(3\)\)/);
  assert.match(mtDdl, /DEFAULT 1/);
  assert.match(mtDdl, /MATERIALIZED toFloat64\(qty\) \* 2\.0/);
  assert.match(mtDdl, /COMMENT 'Ticker symbol'/);
  assert.match(mtDdl, /CONSTRAINT `c_qty` CHECK \(qty >= 0\)/);
  assert.match(mtDdl, /CONSTRAINT `a_sym` ASSUME \(notEmpty\(sym\)\)/);
  assert.match(mtDdl, /INDEX `idx_ts` `ts` TYPE minmax GRANULARITY 4/);
  assert.match(mtDdl, /INDEX `idx_sym` `sym` TYPE bloom_filter\(0\.01\) GRANULARITY 2/);
  assert.match(mtDdl, /INDEX `idx_txt` `sym` TYPE text\(tokenizer = 'splitByNonAlpha'\)/);
  assert.match(mtDdl, /PROJECTION `p_by_ts` \(SELECT \* ORDER BY `ts`, `sym`\)/);
  assert.match(mtDdl, /PROJECTION `p_agg` \(SELECT sym, sum\(qty\) GROUP BY `sym` ORDER BY `sym`\)/);
  assert.match(mtDdl, /SETTINGS allow_nullable_key = 0, index_granularity = 8192/);
  assert.match(mtDdl, /COMMENT 'Full MergeTree table'/);

  // ifNotExists: false and onCluster
  const clusterDdl = mergeTbl.toDDL({ ifNotExists: false, onCluster: "prod_cluster" });
  assert.match(clusterDdl, /^CREATE TABLE `eng`\.`mt` ON CLUSTER `prod_cluster`/);

  // Remaining 6 engines
  assert.match(
    defineTable({ database: "eng", name: "rmt", columns: baseCols, engine: { name: "ReplacingMergeTree", version: "ver", isDeleted: "deleted" }, orderBy: "sym" }).toDDL(),
    /ENGINE = ReplacingMergeTree\(`ver`, `deleted`\)/,
  );
  assert.match(
    defineTable({ database: "eng", name: "smt", columns: baseCols, engine: { name: "SummingMergeTree", columns: ["qty", "val"] }, orderBy: "sym" }).toDDL(),
    /ENGINE = SummingMergeTree\(\(`qty`, `val`\)\)/,
  );
  assert.match(
    defineTable({ database: "eng", name: "amt", columns: baseCols, engine: "AggregatingMergeTree", orderBy: "sym" }).toDDL(),
    /ENGINE = AggregatingMergeTree\(\)/,
  );
  assert.match(
    defineTable({ database: "eng", name: "cmt", columns: baseCols, engine: { name: "CollapsingMergeTree", sign: "sign" }, orderBy: "sym" }).toDDL(),
    /ENGINE = CollapsingMergeTree\(`sign`\)/,
  );
  assert.match(
    defineTable({ database: "eng", name: "vcmt", columns: baseCols, engine: { name: "VersionedCollapsingMergeTree", sign: "sign", version: "ver" }, orderBy: "sym" }).toDDL(),
    /ENGINE = VersionedCollapsingMergeTree\(`sign`, `ver`\)/,
  );
  const memDdl = defineTable({ database: "eng", name: "mem", columns: { id: t.UInt32 }, engine: "Memory" }).toDDL();
  assert.match(memDdl, /ENGINE = Memory$/);
  assert.doesNotMatch(memDdl, /ORDER BY/);
});

test("L8 [fixture]: defineTable quotes hostile identifiers and rejects unknown columns and injection fragments", () => {
  const hostile = defineTable({
    database: "db`evil",
    name: "order table",
    columns: {
      "select": t.UInt32,
      "col`with;semi": t.String,
      "it's a col": t.Float64,
    },
    engine: "MergeTree",
    orderBy: ["select", "col`with;semi"],
    comments: { "col`with;semi": "has 'quotes' and \\slash" },
    tableComment: "table 'comment'",
  });
  const ddl = hostile.toDDL();
  assert.match(ddl, /CREATE TABLE IF NOT EXISTS `db\\`evil`\.`order table`/);
  assert.match(ddl, /`select` UInt32/);
  assert.match(ddl, /`col\\`with;semi` String COMMENT 'has \\'quotes\\' and \\\\slash'/);
  assert.match(ddl, /`it's a col` Float64/);
  assert.match(ddl, /ORDER BY \(`select`, `col\\`with;semi`\)/);
  assert.match(ddl, /COMMENT 'table \\'comment\\''/);

  // E-NAME on invalid column references
  const cols = { ts: t.DateTime64(3), sym: t.String };
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: ["missing_col"] }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", primaryKey: ["bad"] }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", sampleBy: "bad" }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", partitionBy: "bad" }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", codecs: { nope: "ZSTD" } as never }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", defaults: { nope: "1" } as never }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", comments: { nope: "hi" } as never }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", engine: { name: "CollapsingMergeTree", sign: "missing" } }), "E-NAME");

  // Injection defense on raw SQL fragments and settings keys
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", defaults: { sym: "'x'; DROP TABLE d.t" } }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", codecs: { sym: "ZSTD); DROP TABLE d.t --" } }), "E-TYPE");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", settings: { "bad-key;": 1 } }), "E-NAME");
  assertChdfCode(() => defineTable({ database: "d", name: "t", columns: cols, orderBy: "sym", engine: "CollapsingMergeTree" }), "E-TYPE");
});

test("L8, L10 [fixture]: planMigration emits additive DDL, blocks destructive changes by default, and surfaces non-ALTERable advisories", () => {
  const prevEvents = defineTable({
    database: "app",
    name: "events",
    columns: {
      id: t.UInt32,
      sym: t.String,
      tag: t.String,
      score: t.Float32,
      legacy: t.String,
      status: t.Enum("open", "closed"),
    },
    engine: "MergeTree",
    orderBy: ["id"],
    constraints: [{ name: "c_old", expression: "id > 0" }],
    indexes: [{ name: "idx_old", expression: "sym", type: "bloom_filter" }],
    projections: [{ name: "p_old", orderBy: ["sym"] }],
  });
  const droppedTbl = defineTable({
    database: "app",
    name: "obsolete",
    columns: { x: t.UInt8 },
    engine: "Memory",
  });

  const nextEvents = defineTable({
    database: "app",
    name: "events",
    columns: {
      id: t.UInt64, // safe widening (key column)
      sym: t.String,
      tag: t.Nullable(t.String), // safe widening on non-key column
      score: t.Float64, // safe widening
      status: t.Enum("open", "closed", "pending"), // additive enum
      note: t.String, // added column
    },
    engine: "ReplacingMergeTree", // non-ALTERable advisory
    orderBy: ["id", "sym"], // non-ALTERable advisory
    comments: { note: "Added note" },
    defaults: { note: "''" },
    constraints: [{ name: "c_new", expression: "id >= 0" }],
    indexes: [{ name: "idx_new", expression: "id", type: "minmax", granularity: 2 }],
    projections: [{ name: "p_new", orderBy: ["id"] }],
  });
  const addedTbl = defineTable({
    database: "billing",
    name: "invoices",
    columns: { inv_id: t.UInt64, amt: t.Decimal(18, 2) },
    engine: "MergeTree",
    orderBy: "inv_id",
  });

  // Identical snapshots produce zero changes.
  const noOp = planMigration([prevEvents], [prevEvents]);
  assert.equal(noOp.hasChanges, false);
  assert.deepEqual(noOp.statements, []);
  assert.deepEqual(noOp.blocked, []);

  // Safe default mode: additive emitted, destructive blocked!
  const safePlan = planMigration([prevEvents, droppedTbl], [nextEvents, addedTbl]);
  assert.equal(safePlan.hasChanges, true);
  assert.equal(safePlan.hasDestructive, true);
  assert.ok(safePlan.statements.some((s) => s.includes("CREATE DATABASE IF NOT EXISTS `billing`")));
  assert.ok(safePlan.statements.some((s) => s.includes("CREATE TABLE IF NOT EXISTS `billing`.`invoices`")));
  assert.ok(safePlan.statements.some((s) => s.includes("ALTER TABLE `app`.`events` ADD COLUMN `note` String DEFAULT '' COMMENT 'Added note'")));
  assert.ok(safePlan.statements.some((s) => s.includes("ALTER TABLE `app`.`events` MODIFY COLUMN `id` UInt64")));
  assert.ok(safePlan.statements.some((s) => s.includes("ALTER TABLE `app`.`events` MODIFY COLUMN `tag` Nullable(String)")));
  assert.ok(safePlan.statements.some((s) => s.includes("ALTER TABLE `app`.`events` MODIFY COLUMN `score` Float64")));
  assert.ok(safePlan.statements.some((s) => s.includes("ALTER TABLE `app`.`events` MODIFY COLUMN `status` Enum8")));
  assert.ok(safePlan.statements.some((s) => s.includes("ADD CONSTRAINT `c_new` CHECK (id >= 0)")));
  assert.ok(safePlan.statements.some((s) => s.includes("ADD INDEX `idx_new` `id` TYPE minmax GRANULARITY 2")));
  assert.ok(safePlan.statements.some((s) => s.includes("ADD PROJECTION `p_new` (SELECT * ORDER BY `id`)")));
  // Destructive SQL must NOT be emitted when allowDestructive is false.
  assert.ok(!safePlan.statements.some((s) => s.includes("DROP ")));
  assert.ok(safePlan.blocked.some((b) => b.kind === "drop_table" && b.target === "app.obsolete"));
  assert.ok(safePlan.blocked.some((b) => b.kind === "drop_column" && b.target === "app.events.legacy"));
  assert.ok(safePlan.blocked.some((b) => b.kind === "drop_constraint" && b.target === "app.events.c_old"));
  assert.ok(safePlan.blocked.some((b) => b.kind === "drop_index" && b.target === "app.events.idx_old"));
  assert.ok(safePlan.blocked.some((b) => b.kind === "drop_projection" && b.target === "app.events.p_old"));
  // Non-ALTERable advisories
  assert.ok(safePlan.advisories.some((a) => a.kind === "engine_change"));
  assert.ok(safePlan.advisories.some((a) => a.kind === "sorting_key_change"));

  // Destructive mode emits DROPs.
  const fullPlan = planMigration([prevEvents, droppedTbl], [nextEvents, addedTbl], { allowDestructive: true });
  assert.equal(fullPlan.blocked.length, 0);
  assert.ok(fullPlan.statements.some((s) => s.includes("DROP TABLE IF EXISTS `app`.`obsolete`")));
  assert.ok(fullPlan.statements.some((s) => s.includes("DROP COLUMN IF EXISTS `legacy`")));
  assert.ok(fullPlan.statements.some((s) => s.includes("DROP CONSTRAINT IF EXISTS `c_old`")));
  assert.ok(fullPlan.statements.some((s) => s.includes("DROP INDEX IF EXISTS `idx_old`")));
  assert.ok(fullPlan.statements.some((s) => s.includes("DROP PROJECTION IF EXISTS `p_old`")));

  // Narrowing column change & key column becoming Nullable are blocked by default.
  const narrowPrev = snapshotFromTables([
    defineTable({ database: "d", name: "x", columns: { k: t.UInt64, n: t.Nullable(t.Int64) }, orderBy: "k" }),
  ]);
  const narrowNext = snapshotFromTables([
    defineTable({ database: "d", name: "x", columns: { k: t.Nullable(t.UInt64), n: t.Int32 }, orderBy: "k" }),
  ]);
  const narrowPlan = planMigration(narrowPrev, narrowNext);
  assert.equal(narrowPlan.statements.length, 0);
  assert.equal(narrowPlan.blocked.length, 2);
  assert.ok(narrowPlan.blocked.some((b) => b.target === "d.x.k" && b.kind === "narrowing_column"));
  assert.ok(narrowPlan.blocked.some((b) => b.target === "d.x.n" && b.kind === "narrowing_column"));
});

test("L8, L10 [fixture]: snapshotToDdl maps Cloud, Replicated, and Distributed engines to local equivalents and skips views/dictionaries", () => {
  assert.equal(mapToLocalEngine("SharedMergeTree"), "MergeTree");
  assert.equal(mapToLocalEngine("SharedReplacingMergeTree"), "ReplacingMergeTree");
  assert.equal(mapToLocalEngine("SharedSummingMergeTree"), "SummingMergeTree");
  assert.equal(mapToLocalEngine("SharedAggregatingMergeTree"), "AggregatingMergeTree");
  assert.equal(mapToLocalEngine("ReplicatedMergeTree('/clickhouse/tables/{shard}/t', '{replica}')"), "MergeTree");
  assert.equal(mapToLocalEngine("ReplicatedReplacingMergeTree('/zk', '{r}', ver)"), "ReplacingMergeTree");
  assert.equal(mapToLocalEngine("ReplicatedSummingMergeTree('/zk', '{r}')"), "SummingMergeTree");
  assert.equal(mapToLocalEngine("ReplicatedAggregatingMergeTree('/zk', '{r}')"), "AggregatingMergeTree");
  assert.equal(mapToLocalEngine("ReplicatedCollapsingMergeTree('/zk', '{r}', sign)"), "CollapsingMergeTree");
  assert.equal(mapToLocalEngine("ReplicatedVersionedCollapsingMergeTree('/zk', '{r}', sign, ver)"), "VersionedCollapsingMergeTree");
  assert.equal(mapToLocalEngine("Distributed('cluster', 'db', 'tbl', rand())"), "MergeTree");
  assert.equal(mapToLocalEngine("Memory"), "Memory");

  const cloudSnap = snapshotOf({
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-31T00:00:00Z",
    tables: [
      {
        database: "prod",
        name: "events",
        engine: "SharedReplacingMergeTree",
        comment: "Cloud events",
        sorting_key: "sym, ts",
        primary_key: "sym",
        partition_key: "toYYYYMM(ts)",
        sampling_key: "",
        definition: "CREATE TABLE prod.events (sym LowCardinality(String), ts DateTime64(3), qty UInt32) ENGINE = SharedReplacingMergeTree ORDER BY (sym, ts)",
      },
      {
        database: "prod",
        name: "dist_trades",
        engine: "Distributed",
        comment: "",
        sorting_key: "sym",
        primary_key: "sym",
        partition_key: "",
        sampling_key: "",
        definition: "CREATE TABLE prod.dist_trades (sym String, price Float64) ENGINE = Distributed('c', 'prod', 'trades')",
      },
      {
        database: "prod",
        name: "summary_v",
        engine: "View",
        comment: "",
        sorting_key: "",
        primary_key: "",
        partition_key: "",
        sampling_key: "",
        definition: "CREATE VIEW prod.summary_v AS SELECT sym FROM prod.events",
      },
      {
        database: "prod",
        name: "sym_dict",
        engine: "Dictionary",
        comment: "",
        sorting_key: "",
        primary_key: "",
        partition_key: "",
        sampling_key: "",
        definition: "CREATE DICTIONARY prod.sym_dict (sym String, label String) PRIMARY KEY sym SOURCE(NULL()) LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(0)",
      },
    ],
    columns: [
      { database: "prod", table: "events", name: "sym", ordinal: "1", type: "LowCardinality(String)", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
      { database: "prod", table: "events", name: "ts", ordinal: "2", type: "DateTime64(3)", comment: "", default_kind: "", sorting: "1", primary: "0", partition: "1", sampling: "0" },
      { database: "prod", table: "events", name: "qty", ordinal: "3", type: "UInt32", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
      { database: "prod", table: "dist_trades", name: "sym", ordinal: "1", type: "String", comment: "", default_kind: "", sorting: "1", primary: "1", partition: "0", sampling: "0" },
      { database: "prod", table: "dist_trades", name: "price", ordinal: "2", type: "Float64", comment: "", default_kind: "", sorting: "0", primary: "0", partition: "0", sampling: "0" },
    ],
    stats: false,
  });

  const ddlPlan = snapshotToDdl(cloudSnap, { localEngines: true, targetDatabase: "local_twin" });
  assert.deepEqual(ddlPlan.databases, ["local_twin"]);
  assert.deepEqual(ddlPlan.tables, ["local_twin.dist_trades", "local_twin.events"]);
  assert.match(ddlPlan.sql, /CREATE DATABASE IF NOT EXISTS `local_twin`/);
  assert.match(ddlPlan.sql, /CREATE TABLE IF NOT EXISTS `local_twin`\.`events`[\s\S]*ENGINE = ReplacingMergeTree\(\)/);
  assert.match(ddlPlan.sql, /CREATE TABLE IF NOT EXISTS `local_twin`\.`dist_trades`[\s\S]*ENGINE = MergeTree\(\)/);
  assert.ok(ddlPlan.skipped.some((s) => s.name === "local_twin.sym_dict"));
  assert.ok(ddlPlan.dictionaries.includes("local_twin.sym_dict"));
});

test("L8, L10 [fixture]: seedCatalog dryRun returns plan without executing and rejects unsupported connection objects", async () => {
  const tbl = defineTable({
    database: "s",
    name: "t",
    columns: { a: t.UInt32 },
    orderBy: "a",
  });
  const snap = snapshotFromTables([tbl]);
  const dry = await seedCatalog({}, snap, { dryRun: true });
  assert.equal(dry.executed, 0);
  assert.equal(dry.statements.length, 2);

  await assert.rejects(() => seedCatalog({}, snap), (err: unknown) => {
    assert.ok(err instanceof ChdfError && err.code === "E-CAPABILITY");
    return true;
  });
});

test("L8 [fixture]: live round-trip on embedded chdb (seedCatalog -> insert -> typed query -> planMigration -> ALTER -> zero drift)", async () => {
  const v1 = defineTable({
    database: "ddl_rt",
    name: "orders",
    columns: {
      id: t.UInt32,
      sym: t.String,
      qty: t.UInt32,
    },
    engine: "MergeTree",
    orderBy: ["sym", "id"],
  });
  const v1Snap = snapshotFromTables([v1]);
  // Simulate a pulled Cloud snapshot to verify Shared* -> local MergeTree conversion live!
  const cloudV1Snap: CatalogSnapshot = {
    ...v1Snap,
    tables: v1Snap.tables.map((tb) => ({ ...tb, engine: "SharedMergeTree" })),
  };

  const localConn = await connectLocal({ database: "default" });
  try {
    const seeded = await seedCatalog(localConn, cloudV1Snap);
    assert.equal(seeded.executed, 2);
    assert.deepEqual(seeded.tables, ["ddl_rt.orders"]);

    await localConn.exec(
      "INSERT INTO `ddl_rt`.`orders` (`id`, `sym`, `qty`) VALUES (1, 'SPY', 10), (2, 'QQQ', 25)",
    );

    const attached = localConn.attach(v1);
    const result = await attached
      .filter((r) => r.qty.ge(10))
      .groupBy("sym")
      .agg((r) => ({ totalQty: r.qty.sum() }))
      .sortBy("sym")
      .collect();
    assert.equal(result.numRows, 2);
    assert.deepEqual([...result.rows()].map((r) => [r.sym, Number(r.totalQty)]), [
      ["QQQ", 25],
      ["SPY", 10],
    ]);

    // Evolve schema to v2 (widen qty UInt32 -> UInt64, add note column, add skip index & constraint)
    const v2 = defineTable({
      database: "ddl_rt",
      name: "orders",
      columns: {
        id: t.UInt32,
        sym: t.String,
        qty: t.UInt64,
        note: t.String,
      },
      engine: "MergeTree",
      orderBy: ["sym", "id"],
      constraints: [{ name: "c_qty_pos", expression: "qty > 0" }],
      indexes: [{ name: "idx_id", expression: "id", type: "minmax", granularity: 1 }],
    });
    const v2Snap = snapshotFromTables([v2]);
    const mig = planMigration(v1Snap, v2Snap);
    assert.equal(mig.blocked.length, 0);
    assert.equal(mig.advisories.length, 0);
    const applied = await executeDdlStatements(localConn, mig.statements);
    assert.equal(applied, mig.statements.length);

    // Re-pull metadata from system.tables & system.columns in the same chdb session and verify zero migration drift!
    const checkTables = await localConn
      .query(sql`SELECT database, name, engine, comment, sorting_key, primary_key, partition_key, sampling_key, create_table_query AS definition FROM system.tables WHERE database = 'ddl_rt' ORDER BY name`)
      .collect();
    const checkCols = await localConn
      .query(sql`SELECT database, table, name, toString(position) AS ordinal, type, comment, default_kind, toString(is_in_sorting_key) AS sorting, toString(is_in_primary_key) AS \`primary\`, toString(is_in_partition_key) AS \`partition\`, toString(is_in_sampling_key) AS sampling FROM system.columns WHERE database = 'ddl_rt' ORDER BY table, position`)
      .collect();
    const repulledSnap = snapshotOf({
      serverVersion: "chdb",
      pulledAt: "1970-01-01T00:00:00Z",
      tables: [...checkTables.rows()] as unknown as readonly Row[],
      columns: [...checkCols.rows()] as unknown as readonly Row[],
      stats: false,
    });

    const drift = planMigration(repulledSnap, v2Snap);
    assert.equal(drift.hasChanges, false, `Expected zero drift on chdb, got:\n${drift.sql}\nblocked=${JSON.stringify(drift.blocked)}\nadvisories=${JSON.stringify(drift.advisories)}`);
  } finally {
    await localConn.disconnect();
  }
});

test("L8 [fixture]: live round-trip on ClickHouse 26.8 server (seedCatalog -> insert -> typed query -> planMigration -> ALTER -> zero drift)", async (tCtx) => {
  if (!(await isClickHouseReachable(CH_URL))) {
    tCtx.skip(`ClickHouse server not reachable at ${CH_URL}`);
    return;
  }
  const db = `tmp_ddl_rt_${process.pid}_${Date.now()}`;
  const v1 = defineTable({
    database: db,
    name: "trades",
    columns: {
      id: t.UInt32,
      sym: t.String,
      qty: t.UInt32,
    },
    engine: "MergeTree",
    orderBy: ["sym", "id"],
  });
  const v1CloudSnap: CatalogSnapshot = {
    ...snapshotFromTables([v1]),
    tables: snapshotFromTables([v1]).tables.map((tb) => ({ ...tb, engine: "ReplicatedMergeTree" })),
  };

  let conn: Awaited<ReturnType<typeof connect>> | undefined;
  let verifyConn: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    conn = await connect({ url: CH_URL, database: "default" });
    const seeded = await seedCatalog(conn, v1CloudSnap);
    assert.equal(seeded.executed, 2);

    await execHttpRaw(CH_URL, `INSERT INTO \`${db}\`.\`trades\` (\`id\`, \`sym\`, \`qty\`) VALUES (1, 'AAPL', 100), (2, 'MSFT', 50)`);

    const result = await conn.attach(v1)
      .groupBy("sym")
      .agg((r) => ({ totalQty: r.qty.sum() }))
      .sortBy("sym")
      .collect();
    assert.deepEqual([...result.rows()].map((r) => [r.sym, Number(r.totalQty)]), [
      ["AAPL", 100],
      ["MSFT", 50],
    ]);

    const v2 = defineTable({
      database: db,
      name: "trades",
      columns: {
        id: t.UInt32,
        sym: t.String,
        qty: t.UInt64,
        venue: t.String,
      },
      engine: "MergeTree",
      orderBy: ["sym", "id"],
      constraints: [{ name: "c_qty_nn", expression: "qty >= 0" }],
      indexes: [{ name: "idx_id_mm", expression: "id", type: "minmax", granularity: 1 }],
    });
    const v2Snap = snapshotFromTables([v2]);
    const mig = planMigration(snapshotFromTables([v1]), v2Snap);
    assert.equal(mig.blocked.length, 0);
    assert.equal(mig.advisories.length, 0);
    const applied = await executeDdlStatements(conn, mig.statements);
    assert.equal(applied, mig.statements.length);

    verifyConn = await connect({ url: CH_URL, databases: [db] });
    const repulled = connectionSnapshot(verifyConn);
    assert.ok(repulled, "verifyConn must expose introspected snapshot");
    const drift = planMigration(repulled, v2Snap);
    assert.equal(drift.hasChanges, false, `Expected zero drift on CH 26.8, got:\n${drift.sql}\nblocked=${JSON.stringify(drift.blocked)}\nadvisories=${JSON.stringify(drift.advisories)}`);
  } finally {
    if (verifyConn) await verifyConn.disconnect().catch(() => {});
    if (conn) await conn.disconnect().catch(() => {});
    await execHttpRaw(CH_URL, `DROP DATABASE IF EXISTS \`${db}\``).catch(() => {});
  }
});

test("L8, L10 [fixture]: chdf migrate and chdf seed CLI commands handle help, dry-run, JSON, DDL input, destructive gating, and errors", async () => {
  const work = mkdtempSync(join(tmpdir(), "chdf-ddl-cli-"));
  try {
    const prevSnap = snapshotFromTables([
      defineTable({ database: "cli_db", name: "items", columns: { id: t.UInt32, old_col: t.String }, orderBy: "id" }),
    ]);
    const nextDdl = [
      "CREATE TABLE cli_db.items (",
      "  id UInt64,",
      "  label String",
      ") ENGINE = SharedMergeTree()",
      "ORDER BY id;",
    ].join("\n");
    const prevPath = join(work, "prev.json");
    const nextSqlPath = join(work, "next.sql");
    const cloudPath = join(work, "cloud.json");
    writeFileSync(prevPath, JSON.stringify(prevSnap, null, 2));
    writeFileSync(nextSqlPath, nextDdl);
    writeFileSync(cloudPath, JSON.stringify(fromDdl(nextDdl), null, 2));

    // Help listings
    const helpRes = captureIo();
    assert.equal(await runCli(["--help"], helpRes.io), 0);
    assert.match(helpRes.out.join("\n"), /\bmigrate\b/);
    assert.match(helpRes.out.join("\n"), /\bseed\b/);

    const migHelp = captureIo();
    assert.equal(await runCli(["migrate", "--help"], migHelp.io), 0);
    assert.match(migHelp.out.join("\n"), /--allow-destructive/);

    const seedHelp = captureIo();
    assert.equal(await runCli(["seed", "--help"], seedHelp.io), 0);
    assert.match(seedHelp.out.join("\n"), /--dry-run/);

    // chdf migrate (safe default blocks DROP COLUMN)
    const migSafe = captureIo();
    assert.equal(await runCli(["migrate", "--from", prevPath, "--to", nextSqlPath], migSafe.io), 0, migSafe.err.join("\n"));
    const safeSql = migSafe.out.join("\n");
    assert.match(safeSql, /ADD COLUMN `label` String/);
    assert.match(safeSql, /MODIFY COLUMN `id` UInt64/);
    assert.doesNotMatch(safeSql, /DROP COLUMN/);
    assert.match(migSafe.err.join("\n"), /Blocked 1 destructive change/);

    // chdf migrate --allow-destructive --json
    const migJson = captureIo();
    assert.equal(await runCli(["migrate", "--from", prevPath, "--to", nextSqlPath, "--allow-destructive", "--json"], migJson.io), 0, migJson.err.join("\n"));
    const parsedMig = JSON.parse(migJson.out.join("\n")) as { readonly blocked: unknown[]; readonly statements: string[] };
    assert.equal(parsedMig.blocked.length, 0);
    assert.ok(parsedMig.statements.some((s) => s.includes("DROP COLUMN IF EXISTS `old_col`")));

    // chdf seed --dry-run (text + json)
    const seedDry = captureIo();
    assert.equal(await runCli(["seed", "--catalog", cloudPath, "--database", "dev_twin", "--dry-run"], seedDry.io), 0, seedDry.err.join("\n"));
    const drySql = seedDry.out.join("\n");
    assert.match(drySql, /CREATE DATABASE IF NOT EXISTS `dev_twin`/);
    assert.match(drySql, /ENGINE = MergeTree\(\)/);
    assert.doesNotMatch(drySql, /SharedMergeTree/);

    const seedDryJson = captureIo();
    assert.equal(await runCli(["seed", "--catalog", cloudPath, "--dry-run", "--json"], seedDryJson.io), 0, seedDryJson.err.join("\n"));
    const parsedSeed = JSON.parse(seedDryJson.out.join("\n")) as { readonly dryRun: boolean; readonly executed: number; readonly tables: string[] };
    assert.equal(parsedSeed.dryRun, true);
    assert.equal(parsedSeed.executed, 0);
    assert.deepEqual(parsedSeed.tables, ["cli_db.items"]);

    // Error paths
    const errMig = captureIo();
    assert.equal(await runCli(["migrate", "--from", prevPath], errMig.io), 1);
    const errSeed = captureIo();
    assert.equal(await runCli(["seed", "--catalog", cloudPath], errSeed.io), 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("§6.1, L8, L10 [fixture]: JSON(SHARED ...) parseDtype/formatDtype, json() helper, catalog specOf(), and defineTable().toDDL() (ADR 0245)", () => {
  // 1. parseDtype & formatDtype round-trip
  const plain = parseDtype("JSON");
  assert.deepEqual(plain, { kind: "json" });
  assert.equal(formatDtype(plain), "JSON");

  const sharedParsed = parseDtype("JSON(max_dynamic_paths=16, SHARED a UInt64, `meta.tag` LowCardinality(String))");
  assert.equal(sharedParsed.kind, "json");
  assert.equal(formatDtype(sharedParsed), "JSON(max_dynamic_paths=16, SHARED a UInt64, `meta.tag` LowCardinality(String))");
  assert.deepEqual(sharedParsed.kind === "json" ? sharedParsed.shared : [], [
    { path: "a", dtype: { kind: "int", bits: 64, signed: false } },
    { path: "meta.tag", dtype: { kind: "lowCardinality", inner: { kind: "string" } } },
  ]);

  // formatDtype emits canonical JSON(SHARED ...) when text is omitted
  assert.equal(
    formatDtype({
      kind: "json",
      shared: [
        { path: "a", dtype: { kind: "int", bits: 64, signed: false } },
        { path: "meta.tag", dtype: { kind: "string" } },
      ],
    }),
    "JSON(SHARED a UInt64, `meta.tag` String)",
  );

  // specOf handles json.shared without text
  const s = specOf({ kind: "json", shared: [{ path: "a", dtype: { kind: "int", bits: 64, signed: false } }] });
  assert.equal(s?.text, "JSON(SHARED a UInt64)");

  // 2. json() helper & defineTable().toDDL()
  assert.equal(json().text, "JSON");
  const typedJson = json({
    maxDynamicPaths: 16,
    maxDynamicTypes: 8,
    shared: { a: t.UInt64, "meta.tag": t.LowCardinality(t.String) },
  });
  assert.equal(typedJson.text, "JSON(max_dynamic_paths=16, max_dynamic_types=8, SHARED a UInt64, `meta.tag` LowCardinality(String))");

  const tbl = defineTable({
    database: "app",
    name: "docs",
    engine: "MergeTree",
    orderBy: ["id"],
    columns: { id: t.UInt64, payload: typedJson },
  });
  assert.match(tbl.toDDL(), /`payload` JSON\(max_dynamic_paths=16, max_dynamic_types=8, SHARED a UInt64, `meta\.tag` LowCardinality\(String\)\)/);

  // 3. Catalog validation accepts json.shared and rejects hostile json() paths
  const snap = snapshotFromTables([tbl], { pulledAt: "2027-01-01T00:00:00Z" });
  const col = snap.tables[0]!.columns.find((c) => c.name === "payload")!;
  assert.equal(col.dtype.kind, "json");
  assert.ok(col.dtype.kind === "json" && col.dtype.shared?.length === 2);
  catalog(snap);

  assert.throws(
    () => json({ shared: { "bad; DROP TABLE x": t.String } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-NAME",
  );
  assert.throws(
    () => json({ maxDynamicPaths: -1 }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
  assert.throws(
    () => json({ shared: { a: "String" as unknown as typeof t.String } }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});

