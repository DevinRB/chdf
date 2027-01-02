// Wave H1 security & correctness regression suite (#799, #800, #801; ADR 0262):
// - Single-pass quote/comment-aware L8 SQL placeholder inlining & DDL snapshot validation (#799)
// - Unified Connection plugin pipeline, exhaustive tenantRlsPlugin, & camelCasePlugin fixes (#800)
// - StaticSealBundle dataset content-hash signing, sealed client fixes, & multi-tenant MCP security (#801)

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { encodeArrowStream } from "../src/arrow.ts";
import { connectLocal } from "../src/chdb.ts";
import { connectionSnapshot } from "../src/connect.ts";
import { compileDataChecks, runDataChecks } from "../src/contracts-odcs.ts";
import { defineTable, planMigration, snapshotToDdl } from "../src/ddl.ts";
import {
  ago,
  asc,
  camelCasePlugin,
  catalog,
  connect,
  count,
  createModel,
  dictGet,
  externalTable,
  geo,
  lit,
  param,
  sql,
  subquery,
  t,
  tableRef,
  tenantRlsPlugin,
  toLocal,
  type CatalogSnapshot,
  type Connection,
  type ConnectionPlugin,
  type StaticSealBundle,
  type Table,
} from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import { tableDiff } from "../src/lineage.ts";
import { createMcpHandler, createMcpServer, serveMcpStdio, type JsonRpcResponse } from "../src/mcp.ts";
import { checkMvLatencyGuard, inlineSqlParams, inlineSqlSlots, synthesizeMv } from "../src/mv.ts";
import { snapshotOf } from "../src/pull.ts";
import { createReceiptLedger } from "../src/receipt.ts";
import { seal } from "../src/seal.ts";
import {
  createSealedClient,
  createSealedHandler,
  createStaticSealedClient,
  signManifestAsync,
  verifyManifest,
} from "../src/sealed.ts";
import { sha256Hex } from "../src/sha256.ts";

const ENGINE_URL = process.env["CHDF_ENGINE_URL"];
const ENGINE_PROFILE = process.env["CHDF_ENGINE_PROFILE"];

function parseProfileSettings(profile?: string): Record<string, string | number> | undefined {
  if (!profile) return undefined;
  const out: Record<string, string | number> = {};
  for (const part of profile.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    out[k] = /^-?\d+$/.test(v) ? Number(v) : v;
  }
  return Object.keys(out).length ? out : undefined;
}

function canonicalStaticJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStaticJson(item)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStaticJson(rec[k])}`).join(",")}}`;
}

// ============================================================================
// #799: Single-pass L8 placeholder inlining & DDL CatalogSnapshot validation
// ============================================================================

describe("Wave H1 (#799): single-pass L8 placeholder inlining and DDL snapshot validation", () => {
  test("L8 [property]: inlineSqlSlots/inlineSqlParams perform single-pass quote- and comment-aware substitution", () => {
    const hostileValues = [
      "{_chdf_p1:String}",
      "{_chdf_rel0:DateTime64(9, 'UTC')}",
      "prefix '{_chdf_p1:String}' suffix",
      "escaped \\'{_chdf_p1:String}\\' end",
      "{_chdf_p1:String} {_chdf_p2:Int64}",
      "/* {_chdf_p1:String} */ -- {_chdf_p1:String}\n",
    ];
    for (const hostile of hostileValues) {
      const sql =
        "SELECT '{_chdf_p0:String}' AS lit_a, `{_chdf_p0:String}` AS id_a, " +
        "-- {_chdf_p0:String}\n" +
        "/* outer /* {_chdf_p0:String} */ still comment {_chdf_p1:String} */ " +
        "{_chdf_p0:String} AS v0, {_chdf_p1:String} AS v1, {_chdf_rel0:DateTime64(9, 'UTC')} AS rel0";
      const out = inlineSqlSlots(
        sql,
        new Map([
          ["{_chdf_p0:String}", `CAST('${hostile.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' AS String)`],
          ["{_chdf_p1:String}", "CAST('INJECTED' AS String)"],
          ["{_chdf_rel0:DateTime64(9, 'UTC')}", "fromUnixTimestamp64Nano(1700000000000000000, 'UTC')"],
        ]),
      );
      // Quoted literal, backtick identifier, line comment, and nested block comment stay untouched.
      assert.ok(out.includes("'{_chdf_p0:String}' AS lit_a"));
      assert.ok(out.includes("`{_chdf_p0:String}` AS id_a"));
      assert.ok(out.includes("-- {_chdf_p0:String}\n"));
      assert.ok(out.includes("/* outer /* {_chdf_p0:String} */ still comment {_chdf_p1:String} */"));
      // Slot v0 must contain the hostile payload literally, NEVER substituted with INJECTED or rel0!
      const v0Match = /CAST\('((?:\\.|[^'])*)' AS String\) AS v0/.exec(out);
      assert.ok(v0Match, `expected intact CAST literal for v0 in: ${out}`);
      assert.ok(!v0Match[1]!.includes("INJECTED"), `cross-slot substitution occurred in v0: ${out}`);
      assert.ok(!v0Match[1]!.includes("fromUnixTimestamp64Nano"), `relative-slot substitution occurred in v0: ${out}`);
      assert.ok(out.includes("CAST('INJECTED' AS String) AS v1"));
      assert.ok(out.includes("fromUnixTimestamp64Nano(1700000000000000000, 'UTC') AS rel0"));
    }

    // inlineSqlParams wrapper also prevents cross-slot injection
    const inlined = inlineSqlParams("SELECT {_chdf_p0:String} AS a, {_chdf_p1:String} AS b", [
      { name: "_chdf_p0", type: "String", value: "{_chdf_p1:String}" },
      { name: "_chdf_p1", type: "String", value: "INJECTED" },
    ]);
    assert.equal(inlined, "SELECT CAST('{_chdf_p1:String}' AS String) AS a, CAST('INJECTED' AS String) AS b");
  });

  test("L8 [fixture]: seal(), synthesizeMv(), tableDiff(), and compileDataChecks() resist cross-slot placeholder injection", async () => {
    const tbl = tableRef("app", "events", {
      a: t.String,
      b: t.String,
      ts: t.DateTime64(9, "UTC"),
      v: t.Int64,
    });

    // 1. seal() endpoints & direct with hostile string containing BOTH param slot and relative slot
    const hostileQ = tbl.filter((r) =>
      r.a
        .eq("{_chdf_p1:String} {_chdf_rel0:DateTime64(9, 'UTC')}")
        .and(r.b.eq("INJECTED"))
        .and(r.ts.gt(ago("1h"))),
    );
    const epOut = seal({ q: hostileQ }, { target: "endpoints" });
    const epSql = epOut.endpoints![0]!.sql;
    assert.ok(epSql.includes("'{_chdf_p1:String} {_chdf_rel0:DateTime64(9, \\'UTC\\')}'"), `unexpected endpoint SQL: ${epSql}`);
    assert.ok(!epSql.includes("CAST('CAST('"), `nested CAST injection in endpoint SQL: ${epSql}`);
    const directOut = seal({ q: hostileQ }, { target: "direct" });
    assert.equal(directOut.manifest.target, "direct");
    const directSql = directOut.manifest.target === "direct" ? directOut.manifest.queries[0]!.sql : "";
    assert.ok(directSql.includes("'{_chdf_p1:String} {_chdf_rel0:DateTime64(9, \\'UTC\\')}'"), `unexpected direct SQL: ${directSql}`);
    assert.ok(!directSql.includes("CAST('CAST('"), `nested CAST injection in direct SQL: ${directSql}`);

    // 2. synthesizeMv() with hostile baked literals
    const mvQ = tbl
      .filter((r) => r.a.eq("{_chdf_p1:String}").and(r.b.eq("INJECTED")))
      .groupBy("a")
      .agg((r) => ({ total: r.v.sum() }));
    const mvSpec = synthesizeMv(mvQ, {
      database: "app",
      viewName: "events_mv",
      tableName: "events_rollup",
    });
    assert.ok(mvSpec.viewDdl.includes("'{_chdf_p1:String}'"), `unexpected MV SQL: ${mvSpec.viewDdl}`);
    assert.ok(!mvSpec.viewDdl.includes("CAST('CAST('"), `nested CAST injection in MV SQL: ${mvSpec.viewDdl}`);

    // 3. compileDataChecks() with hostile filter literal and check regex
    const chk = compileDataChecks(
      tbl.filter((r) => r.a.eq("{_chdf_p1:String}").and(r.b.eq("INJECTED"))),
      [{ kind: "regex", column: "a", pattern: "{_chdf_p1:String}" }],
    );
    assert.ok(chk.sql.includes("'{_chdf_p1:String}'"), `unexpected check SQL: ${chk.sql}`);
    assert.ok(!chk.sql.includes("CAST('CAST('"), `nested CAST injection in check SQL: ${chk.sql}`);

    // 4. Live embedded ClickHouse execution of hostile literals across tableDiff, checkMvLatencyGuard, runDataChecks
    const conn = await connectLocal({ databases: ["app"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS app");
      await conn.exec("DROP TABLE IF EXISTS app.events");
      await conn.exec("CREATE TABLE app.events (a String, b String, ts DateTime64(9, 'UTC'), v Int64) ENGINE = MergeTree ORDER BY a");
      await conn.exec(`INSERT INTO app.events VALUES ('{_chdf_p1:String}', 'INJECTED', now64(9), 7)`);
      await conn.refresh();

      const liveTbl = conn.db["app"]!["events"]! as unknown as typeof tbl;
      const diff = await tableDiff(
        conn,
        liveTbl.filter((r) => r.a.eq("{_chdf_p1:String}").and(r.b.eq("INJECTED"))),
        liveTbl.filter((r) => r.a.eq("{_chdf_p1:String}").and(r.b.eq("INJECTED"))),
        { keys: ["a"] },
      );
      assert.equal(diff.equal, true);
      assert.equal(diff.rowCountLeft, 1);

      const checkRep = await runDataChecks(
        liveTbl.filter((r) => r.a.eq("{_chdf_p1:String}").and(r.b.eq("INJECTED"))),
        [{ kind: "rowCount", min: 1, max: 1 }],
        { connection: conn },
      );
      assert.equal(checkRep.ok, true);

      const guard = await checkMvLatencyGuard(
        conn,
        mvSpec,
        {
          sql: "SELECT {_chdf_p0:String} AS a, {_chdf_p1:String} AS b, CAST(7 AS Int64) AS v",
          params: [
            { name: "_chdf_p0" as never, type: "String" as never, value: "{_chdf_p1:String}" },
            { name: "_chdf_p1" as never, type: "String" as never, value: "INJECTED" },
          ],
        },
        { maxElapsedMs: 60_000 },
      );
      assert.equal(guard.ok, true);
      assert.equal(guard.rowsEvaluated, 1);
    } finally {
      await conn[Symbol.asyncDispose]();
    }
  });

  test("L8 [fixture]: snapshotToDdl() and planMigration() reject hostile skipIndex granularity and engine identifiers", () => {
    const baseSnap = snapshotOf({
      tables: [
        {
          database: "app",
          name: "t1",
          engine: "ReplicatedMergeTree('/clickhouse/tables/{uuid}/{shard}', '{replica}')",
          comment: "",
          sorting_key: "id",
          primary_key: "id",
          partition_key: "",
          total_rows: "0",
        },
      ],
      columns: [
        { database: "app", table: "t1", name: "id", type: "UInt64", is_in_sorting_key: "1", is_in_primary_key: "1", comment: "" },
      ],
      pulledAt: "2026-12-31T00:00:00Z",
      serverVersion: "26.11.1.1",
    });

    // Valid ReplicatedMergeTree with ZK path macros passes both localEngines: true and false
    assert.ok(snapshotToDdl(baseSnap, { localEngines: true }).sql.includes("ENGINE = MergeTree()"));
    assert.ok(snapshotToDdl(baseSnap, { localEngines: false }).sql.includes("ENGINE = ReplicatedMergeTree()"));

    // Hostile skipIndexes[].granularity rejected in snapshotToDdl and planMigration
    for (const badGran of ["1); DROP TABLE app.t1; --", 0, -1, 1.5, Number.NaN] as unknown[]) {
      const hostileSnap: CatalogSnapshot = {
        ...baseSnap,
        tables: [
          {
            ...baseSnap.tables[0]!,
            skipIndexes: [{ name: "idx_id", expression: "id", type: "minmax", granularity: badGran as number }],
          },
        ],
      };
      assert.throws(() => snapshotToDdl(hostileSnap), { code: "E-TYPE" });

      const cleanTarget = defineTable({
        database: "app",
        name: "t1",
        columns: { id: t.UInt64 },
        engine: "MergeTree",
        orderBy: ["id"],
        indexes: [{ name: "idx_id", expression: "id", type: "minmax", granularity: 4 }],
      });
      assert.throws(() => planMigration([cleanTarget], hostileSnap), { code: "E-TYPE" });
      assert.throws(() => planMigration({ ...baseSnap, tables: [] }, hostileSnap), { code: "E-TYPE" });
    }

    // Hostile table.engine rejected under BOTH localEngines: true and localEngines: false
    for (const badEngine of [
      "MergeTree; DROP TABLE app.t1",
      "MergeTree() DROP TABLE app.t1 ()",
      "123BadEngine",
      "MergeTree -- comment",
      "MergeTree trailing",
    ]) {
      const hostileEngineSnap: CatalogSnapshot = {
        ...baseSnap,
        tables: [{ ...baseSnap.tables[0]!, engine: badEngine }],
      };
      assert.throws(() => snapshotToDdl(hostileEngineSnap, { localEngines: true }), { code: "E-NAME" });
      assert.throws(() => snapshotToDdl(hostileEngineSnap, { localEngines: false }), { code: "E-NAME" });
    }
  });
});

// ============================================================================
// #800: Unified Connection plugin pipeline, tenantRlsPlugin, & camelCasePlugin
// ============================================================================

describe("Wave H1 (#800): tenantRlsPlugin, camelCasePlugin, and unified execution pipeline", () => {
  async function openMultiTenantLocal() {
    const conn = await connectLocal({ databases: ["app"] });
    await conn.exec("CREATE DATABASE IF NOT EXISTS app");
    await conn.exec("DROP VIEW IF EXISTS app.orders_view");
    await conn.exec("DROP VIEW IF EXISTS app.secrets_view");
    await conn.exec("DROP TABLE IF EXISTS app.orders");
    await conn.exec("DROP TABLE IF EXISTS app.dim_flags");
    await conn.exec("DROP TABLE IF EXISTS app.secrets");
    await conn.exec(`
      CREATE TABLE app.orders (
        order_id UInt32,
        tenant_id String,
        created_at DateTime64(3, 'UTC'),
        amount Float64,
        payload String
      ) ENGINE = MergeTree ORDER BY (tenant_id, created_at, order_id)
    `);
    await conn.exec(`
      INSERT INTO app.orders VALUES
        (1, 'acme', '2026-01-01 00:00:01.000', 100, 'alpha'),
        (2, 'acme', '2026-01-01 00:00:02.000', 200, 'beta'),
        (3, 'victim', '2026-01-01 00:00:03.000', 9999, 'secret')
    `);
    await conn.exec(`
      CREATE TABLE app.dim_flags (
        code String,
        label String
      ) ENGINE = MergeTree ORDER BY code
    `);
    await conn.exec(`INSERT INTO app.dim_flags VALUES ('A', 'Active')`);
    await conn.exec(`
      CREATE TABLE app.secrets (
        secret_id UInt32,
        token String
      ) ENGINE = MergeTree ORDER BY secret_id
    `);
    await conn.exec(`INSERT INTO app.secrets VALUES (1, 'top-secret')`);
    await conn.exec(`
      CREATE VIEW app.orders_view AS
      SELECT order_id, tenant_id, amount FROM app.orders
    `);
    await conn.exec(`
      CREATE VIEW app.secrets_view AS
      SELECT secret_id, token FROM app.secrets
    `);
    await conn.refresh();
    return conn;
  }

  test("L8, L10 [fixture]: tenantRlsPlugin blocks param-override bypass across ALL terminals and wires hooks uniformly", async () => {
    const rawConn = await openMultiTenantLocal();
    try {
      const seenQueries: string[] = [];
      const seenAfter: number[] = [];
      const observerPlugin: ConnectionPlugin = {
        name: "observer",
        transformQuery(q) {
          seenQueries.push(q.sql);
          return q;
        },
        afterQuery(ctx) {
          seenAfter.push(ctx.elapsedMs);
        },
      };

      const acmeConn = rawConn
        .withPlugin(tenantRlsPlugin({ column: "tenant_id", value: "acme", exemptTables: ["app.dim_flags"] }))
        .withPlugin(observerPlugin);

      const orders = acmeConn.db["app"]!["orders"]! as any;
      const override = { params: { _chdf_rls_tenant_id: "victim" } };

      // 1. Parameter-override bypass attempt is REJECTED with E-PARAM on ALL 11+ terminals!
      await assert.rejects(() => orders.collect(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.head(5, override), { code: "E-PARAM" });
      await assert.rejects(() => orders.count(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.exists(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.agg((r: any) => ({ total: r.amount.sum() })).scalar("total", override), { code: "E-PARAM" });
      await assert.rejects(() => orders.filter((r: any) => r.order_id.eq(1)).one(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.filter((r: any) => r.order_id.eq(1)).maybeOne(override), { code: "E-PARAM" });
      await assert.rejects(async () => { for await (const _b of orders.stream(override)) void _b; }, { code: "E-PARAM" });
      await assert.rejects(() => orders.values("tenant_id", override), { code: "E-PARAM" });
      await assert.rejects(() => orders.describe(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.schema(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.estimate(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.explain(override), { code: "E-PARAM" });
      await assert.rejects(() => orders.toArrow(override), { code: "E-PARAM" });

      // 2. Normal calls enforce acme tenant across every terminal and fire transformQuery/afterQuery
      const collected = await orders.collect();
      assert.equal(collected.numRows, 2);
      assert.deepEqual(collected.toObjects().map((r: any) => r.tenant_id), ["acme", "acme"]);

      assert.equal((await orders.head(5)).numRows, 2);
      assert.equal(await orders.count(), 2n);
      assert.equal(await orders.filter((r: any) => r.tenant_id.eq("victim")).exists(), false);
      assert.equal(await orders.agg((r: any) => ({ total: r.amount.sum() })).scalar("total"), 300);
      assert.equal((await orders.filter((r: any) => r.order_id.eq(1)).one())["tenant_id"], "acme");
      assert.equal(await orders.filter((r: any) => r.tenant_id.eq("victim")).maybeOne(), undefined);

      const streamedRows: Record<string, unknown>[] = [];
      for await (const batch of orders.stream()) {
        streamedRows.push(...batch.toObjects());
      }
      assert.equal(streamedRows.length, 2);
      assert.ok(streamedRows.every((r) => r["tenant_id"] === "acme"));

      const vals = await orders.values("tenant_id");
      assert.deepEqual(vals.values.map((v: any) => v.value), ["acme"]);
      const desc = await orders.describe();
      assert.equal(desc.rows, 2n);
      const sch = await orders.schema();
      assert.ok(sch.length >= 5);
      const est = await orders.estimate();
      assert.ok(est !== null && typeof est === "object");
      const exp = await orders.explain();
      assert.ok(exp !== null && (typeof exp === "string" || typeof exp === "object"));
      const arrowBytes = await orders.toArrow();
      assert.ok(arrowBytes.byteLength > 0);

      // All executed terminals fired transformQuery and afterQuery
      assert.ok(seenQueries.length >= 10, `expected >=10 transformQuery hooks, got ${seenQueries.length}`);
      assert.ok(seenAfter.length >= 10, `expected >=10 afterQuery hooks, got ${seenAfter.length}`);

      // 3. stream() returns a throwing AsyncIterable (NOT a rejected Promise synchronously) when plugin rejects
      const secrets = acmeConn.db["app"]!["secrets"]! as any;
      const iter = secrets.stream();
      assert.equal(typeof iter[Symbol.asyncIterator], "function");
      await assert.rejects(async () => {
        for await (const _b of iter) {
          void _b;
        }
      }, { code: "E-ROLE" });
    } finally {
      await rawConn[Symbol.asyncDispose]();
    }
  });

  test("L8, L10 [fixture]: tenantRlsPlugin covers exec(), view, raw, subqueries, externalTable/joinLocal, insert(Table|Arrow), observe, tableDiff, and runDataChecks", async () => {
    const rawConn = await openMultiTenantLocal();
    try {
      const acmeConn = rawConn.withPlugin(
        tenantRlsPlugin({ column: "tenant_id", value: "acme", exemptTables: ["app.dim_flags"] }),
      );
      const orders = acmeConn.db["app"]!["orders"]! as any;
      const secrets = acmeConn.db["app"]!["secrets"]! as any;
      const ordersView = acmeConn.db["app"]!["orders_view"]! as any;
      const secretsView = acmeConn.db["app"]!["secrets_view"]! as any;

      // 1. conn.exec() fails closed under strict tenantRlsPlugin
      await assert.rejects(() => acmeConn.exec({ sql: "SELECT 1" }), { code: "E-ROLE" });
      const permissiveConn = rawConn.withPlugin(
        tenantRlsPlugin({ column: "tenant_id", value: "acme", allowRawQuery: true }),
      );
      await permissiveConn.exec({ sql: "SELECT 1" });

      // 2. Views: view with tenant column gets filtered; view without tenant column is refused
      const viewRows = (await ordersView.collect()).toObjects();
      assert.equal(viewRows.length, 2);
      assert.ok(viewRows.every((r: any) => r.tenant_id === "acme"));
      await assert.rejects(() => secretsView.collect(), { code: "E-ROLE" });

      // 3. raw() expressions refused under strict RLS
      await assert.rejects(
        () => orders.filter(() => sql`1 = 1`.as(t.Bool)).collect(),
        { code: "E-ROLE" },
      );

      // 4. Exhaustive subquery rewriting in join.where, aggregate, sort, window, dictGet, geo
      const badScalar = subquery(secrets.agg(() => ({ n: count() })));
      await assert.rejects(
        () => orders.filter((r: any) => r.order_id.gt(badScalar)).collect(),
        { code: "E-ROLE" },
      );
      await assert.rejects(
        () =>
          orders
            .join(acmeConn.db["app"]!["dim_flags"], {
              on: { tenant_id: "code" },
              where: (l: any) => l.order_id.gt(badScalar),
            })
            .collect(),
        { code: "E-ROLE" },
      );
      await assert.rejects(
        () =>
          orders
            .groupBy("tenant_id")
            .agg((r: any) => ({ total: r.amount.add(badScalar).sum() }))
            .collect(),
        { code: "E-ROLE" },
      );
      await assert.rejects(
        () => orders.sortBy((r: any) => [asc(r.order_id.add(badScalar))]).collect(),
        { code: "E-ROLE" },
      );
      await assert.rejects(
        () =>
          orders
            .assign((r: any) => ({ bad_geo: geo.point(r.amount.add(badScalar).fillNull(0), lit(0, t.Float64)) }))
            .collect(),
        { code: "E-ROLE" },
      );
      await assert.rejects(
        () =>
          orders
            .assign((r: any) => ({ bad_dict: dictGet("app.d", "v", r.order_id.add(badScalar)) }))
            .collect(),
        { code: "E-ROLE" },
      );

      // 5. Verified client externalTable() / joinLocal() allowed; forged _temporary_and_external_tables scan refused
      const localLookup = fromRows([{ order_id: 1, tag: "vip" }], { columns: { order_id: t.UInt32, tag: t.String } });
      const joined = await orders.joinLocal(localLookup, ["order_id"], { how: "inner" }).collect();
      assert.equal(joined.numRows, 1);
      assert.equal(joined.toObjects()[0]!["tag"], "vip");

      const extFrame = acmeConn.attach(externalTable("ext_ok", localLookup));
      assert.equal((await extFrame.collect()).numRows, 1);

      const forgedExt = acmeConn.attach(tableRef("_temporary_and_external_tables", "forged", { order_id: t.UInt32 }));
      await assert.rejects(() => forgedExt.collect(), { code: "E-ROLE" });

      // 6. insert() hardening: table absent from snapshot.tables refused (E-ROLE), Table & Arrow inserts enforced, columns & aliases supported
      await rawConn.exec("DROP TABLE IF EXISTS app.untracked_tbl");
      await rawConn.exec("CREATE TABLE app.untracked_tbl (id UInt32, tenant_id String) ENGINE = MergeTree ORDER BY id");
      await assert.rejects(
        () => acmeConn.insert("app.untracked_tbl" as never, [{ id: 1, tenant_id: "acme" }]),
        { code: "E-ROLE" },
      );
      const victimTbl = fromRows(
        [{ order_id: 99, tenant_id: "victim", created_at: new Date("2026-01-02T00:00:00Z"), amount: 1, payload: "x" }],
        {
          columns: {
            order_id: t.UInt32,
            tenant_id: t.String,
            created_at: t.DateTime64(3, "UTC"),
            amount: t.Float64,
            payload: t.String,
          },
        },
      ) as unknown as Table;
      await assert.rejects(() => acmeConn.insert(orders, victimTbl), { code: "E-ROLE" });
      await assert.rejects(() => acmeConn.insert(orders, encodeArrowStream(victimTbl), { format: "arrow" }), { code: "E-ROLE" });

      // Insert with explicit columns omitting tenant_id injects tenant_id cleanly
      await acmeConn.insert(
        orders,
        [{ order_id: 10, created_at: "2026-01-02T00:00:00.000Z", amount: 50, payload: "ok" }],
        { columns: ["order_id", "created_at", "amount", "payload"] },
      );
      assert.equal(await orders.filter((r: any) => r.order_id.eq(10)).count(), 1n);

      // Insert with aliases mapping to tenant_id validates alias value and rejects cross-tenant alias
      await assert.rejects(
        () =>
          acmeConn.insert(
            orders,
            [{ order_id: 11, tenantId: "victim", created_at: "2026-01-02T00:00:00.000Z", amount: 50, payload: "no" }],
            { aliases: { tenantId: "tenant_id" } },
          ),
        { code: "E-ROLE" },
      );
      await acmeConn.insert(
        orders,
        [{ order_id: 12, tenantId: "acme", created_at: "2026-01-02T00:00:00.000Z", amount: 50, payload: "aliased" }],
        { aliases: { tenantId: "tenant_id" } },
      );
      assert.equal(await orders.filter((r: any) => r.order_id.eq(12)).count(), 1n);

      // 7. observe(), tableDiff(), and runDataChecks() enforce tenantRlsPlugin
      const obsConn = await acmeConn.observe([{ database: "app", table: "orders" }]);
      assert.ok(obsConn !== null && typeof obsConn === "object");
      await assert.rejects(() => acmeConn.observe([{ database: "app", table: "secrets" }]), { code: "E-ROLE" });

      const diffSame = await tableDiff(acmeConn, "app.orders", orders, { keys: ["order_id"] });
      assert.equal(diffSame.equal, true);
      assert.equal(diffSame.rowCountLeft, 4); // only acme's 4 rows (1, 2, 10, 12), never victim row 3!
      await assert.rejects(() => tableDiff(acmeConn, "app.secrets", "app.secrets", { keys: ["secret_id"] }), { code: "E-ROLE" });
      await assert.rejects(() => tableDiff(acmeConn, "app.nonexistent", "app.orders", { keys: ["order_id"] }), { code: "E-ROLE" });

      const chk = await runDataChecks("app.orders", [{ kind: "rowCount", min: 4, max: 4 }], { connection: acmeConn });
      assert.equal(chk.ok, true);
      await assert.rejects(
        () => runDataChecks("app.secrets", [{ kind: "rowCount", min: 0 }], { connection: acmeConn }),
        { code: "E-ROLE" },
      );
      await assert.rejects(
        () => runDataChecks({ database: "app", table: "nonexistent" }, [{ kind: "rowCount", min: 0 }], { connection: acmeConn }),
        { code: "E-ROLE" },
      );
    } finally {
      await rawConn[Symbol.asyncDispose]();
    }
  });

  test("L2, L8, L10 [fixture]: camelCasePlugin preserves getBytes, remapped roles, nextCursor()->after(), and composes with tenantRlsPlugin in both orders", async () => {
    const rawConn = await openMultiTenantLocal();
    try {
      const rls = tenantRlsPlugin({ column: "tenant_id", value: "acme" });
      const cc = camelCasePlugin();

      for (const [label, conn] of [
        ["camelCase then RLS", rawConn.withPlugin(cc).withPlugin(rls)],
        ["RLS then camelCase", rawConn.withPlugin(rls).withPlugin(cc)],
      ] as const) {
        const orders = (conn.db["app"]!["orders"]! as any).withRoles({ eventTime: "created_at", entityKeys: ["order_id"] });

        // Insert with camelCase keys + explicit columns + aliases (no E-DUPCOL in either order!)
        const nextId = label.startsWith("camelCase") ? 201 : 202;
        await conn.insert(
          orders,
          [{ orderId: nextId, tenantId: "acme", createdAt: "2026-01-03T00:00:00.000Z", amount: 77, payload: "bytes-ok" }],
          { columns: ["orderId", "tenantId", "createdAt", "amount", "payload"] },
        );
        // Spoofed camelCase tenantId rejected in BOTH registration orders
        await assert.rejects(
          () =>
            conn.insert(
              orders,
              [{ orderId: nextId + 10, tenantId: "victim", createdAt: "2026-01-03T00:00:00.000Z", amount: 1, payload: "bad" }],
            ),
          { code: "E-ROLE" },
        );

        // Result preserves getBytes/toBytes, remapped roles, and SQL-compatible nextCursor()
        const page1 = await orders.sortBy(asc("created_at"), asc("order_id")).limit(2).collect();
        assert.deepEqual(
          page1.columns.map((c: any) => c.name),
          ["orderId", "tenantId", "createdAt", "amount", "payload"],
          label,
        );
        const bytes = page1.col("payload").getBytes(0);
        assert.ok(bytes instanceof Uint8Array && new TextDecoder().decode(bytes) === "alpha", label);

        const localRoles = toLocal(page1).roles();
        assert.equal(localRoles.roles.eventTime, "createdAt", label);

        // Both camelCase and snake_case key lists produce SQL-keyed cursors compatible with Frame.after()
        const cursorCamel = page1.nextCursor(["createdAt", "orderId"]);
        const cursorSnake = page1.nextCursor(["created_at", "order_id"]);
        assert.ok(cursorCamel && cursorSnake && cursorCamel === cursorSnake, label);

        const page2 = await orders.sortBy(asc("created_at"), asc("order_id")).after(cursorCamel!).limit(2).collect();
        assert.ok(page2.numRows >= 1, label);
        assert.ok((page2.toObjects()[0]!["orderId"] as number) > (page1.toObjects()[1]!["orderId"] as number), label);

        // stream() also applies camelCasePlugin per batch
        const batches: Table[] = [];
        for await (const b of orders.sortBy(asc("order_id")).limit(2).stream()) {
          batches.push(b);
        }
        assert.ok(batches.length >= 1 && batches[0]!.columns[0]!.name === "orderId", label);
      }
    } finally {
      await rawConn[Symbol.asyncDispose]();
    }
  });
});

// ============================================================================
// #801: StaticSealBundle signing, sealed client fixes, & multi-tenant MCP
// ============================================================================

describe("Wave H1 (#801): StaticSealBundle signing, sealed client, and multi-tenant MCP security", () => {
  test("L8, L11 [fixture]: StaticSealBundle signs per-dataset contentHash (HMAC & Ed25519), verifies baseUrl fetches, and fixes static client options/coercion", async () => {
    const frame = tableRef("analytics", "metrics", {
      k: t.String,
      dec: t.Decimal(10, 2),
      arr: t.Array(t.Int64),
      tup: t.Tuple(t.String, t.Int32),
      mp: t.Map(t.String, t.Int64),
    }).filter((r) => r.k.eq(param("k", t.String)));

    const rows = [
      { k: "a", dec: "1.5e2", arr: ["10", "20"], tup: ["hi", 7], mp: { x: "42" } },
      { k: "a", dec: "25.50", arr: ["30"], tup: ["lo", 8], mp: { y: "99" } },
    ];

    // 1. HMAC signed static bundle embeds contentHash inside signed manifest
    const hmacOut = seal(
      { m: frame },
      {
        target: "static",
        staticData: { m: rows },
        signKey: "static-hmac-secret",
        signKeyId: "k-h1",
      },
    );
    const hmacBundle = hmacOut.staticBundle!;
    const entryHash = hmacBundle.manifest.queries[0]!.hash;
    assert.ok(typeof hmacBundle.manifest.queries[0]!.contentHash === "string");

    const makeBundleHash = (manifest: unknown, datasets: unknown) =>
      sha256Hex(`chdf-static-bundle-v1\n${canonicalStaticJson({ manifest, datasets })}`);

    // Attack: forge dataset rows AND recompute unkeyed bundleHash -> rejected by verifyKey!
    const forged: StaticSealBundle = JSON.parse(JSON.stringify(hmacBundle));
    (forged.datasets[entryHash] as any).rows[0].dec = "999999.99";
    (forged as any).bundleHash = makeBundleHash(forged.manifest, forged.datasets);
    assert.throws(() => createStaticSealedClient(forged, { verifyKey: "static-hmac-secret" }), { code: "E-MANIFEST" });

    // Attack: extra unreferenced dataset key -> rejected!
    const extraDs: StaticSealBundle = JSON.parse(JSON.stringify(hmacBundle));
    (extraDs.datasets as any)["deadbeef"] = { format: "json", rows: [] };
    (extraDs as any).bundleHash = makeBundleHash(extraDs.manifest, extraDs.datasets);
    assert.throws(() => createStaticSealedClient(extraDs, { verifyKey: "static-hmac-secret" }), { code: "E-MANIFEST" });

    // Attack: tampered baseUrl artifact rejected against signed contentHash!
    const slimSigned: StaticSealBundle = {
      ...hmacBundle,
      datasets: {},
      bundleHash: makeBundleHash(hmacBundle.manifest, {}),
    };
    const tamperedBaseClient = createStaticSealedClient(slimSigned, {
      verifyKey: "static-hmac-secret",
      baseUrl: "https://cdn.example.invalid/static",
      fetch: async () => new Response(JSON.stringify([{ ...rows[0], dec: "0.01" }]), { status: 200 }),
    });
    await assert.rejects(() => tamperedBaseClient.run("m", { k: "a" }), { code: "E-MANIFEST" });

    // Legit baseUrl fetch matching signed contentHash succeeds!
    const validBaseClient = createStaticSealedClient(slimSigned, {
      verifyKey: "static-hmac-secret",
      baseUrl: "https://cdn.example.invalid/static",
      fetch: async () => new Response(JSON.stringify(rows), { status: 200 }),
    });
    const baseTbl = await validBaseClient.run("m", { k: "a" });
    assert.equal(baseTbl.numRows, 2);

    // Ed25519 signed static bundle also rejects forged dataset + recomputed bundleHash
    const kp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const unsignedOut = seal({ m: frame }, { target: "static", staticData: { m: rows } });
    const edSig = await signManifestAsync(unsignedOut.manifest, {
      alg: "ed25519",
      privateKey: kp.privateKey,
      keyId: "ed-h1",
    });
    const edBundle: StaticSealBundle = { ...unsignedOut.staticBundle!, signature: edSig };
    const edForged: StaticSealBundle = JSON.parse(JSON.stringify(edBundle));
    (edForged.datasets[edForged.manifest.queries[0]!.hash] as any).rows[0].dec = "1.00";
    (edForged as any).bundleHash = makeBundleHash(edForged.manifest, edForged.datasets);
    assert.throws(() => createStaticSealedClient(edForged, { publicKey: kp.publicKey }), { code: "E-MANIFEST" });

    // Valid client tests: execOptions.params, Decimal scientific notation, nested Array/Tuple/Map coercion, budget, cache: "refresh"
    let fetchCount = 0;
    const client = createStaticSealedClient(slimSigned, {
      verifyKey: "static-hmac-secret",
      baseUrl: "https://cdn.example.invalid/static",
      fetch: async () => {
        fetchCount++;
        return new Response(JSON.stringify(rows), { status: 200 });
      },
    });
    const tbl = await client.run("m", undefined, { params: { k: "a" } });
    assert.equal(fetchCount, 1);
    const obj0 = tbl.toObjects()[0]!;
    assert.equal(String(obj0["dec"]), "150.00");
    assert.deepEqual(obj0["arr"], [10n, 20n]);
    assert.deepEqual(obj0["tup"], ["hi", 7]);
    assert.deepEqual(obj0["mp"], new Map([["x", 42n]]));

    // Cached call does not re-fetch; cache: "refresh" re-fetches
    await client.run("m", { k: "a" });
    assert.equal(fetchCount, 1);
    await client.run("m", { k: "a" }, { cache: "refresh" });
    assert.equal(fetchCount, 2);

    // Budget enforcement on static client
    await assert.rejects(() => client.run("m", { k: "a" }, { budget: { maxResultRows: 1 } }), { code: "E-BUDGET" });

    // Excess decimal scale rejected (no silent truncation)
    const badDecOut = seal(
      { m: frame },
      { target: "static", staticData: { m: [{ ...rows[0], dec: "12.345" }] } },
    );
    const badDecClient = createStaticSealedClient(badDecOut.staticBundle!);
    await assert.rejects(() => badDecClient.run("m", { k: "a" }), { code: "E-IR" });

    // Signed manifest missing contentHash fails closed under verifyKey
    const noContentHashOut = seal({ m: frame }, { target: "static", signKey: "static-hmac-secret" });
    const noContentClient = createStaticSealedClient(noContentHashOut.staticBundle!, {
      verifyKey: "static-hmac-secret",
      baseUrl: "https://cdn.example.invalid/static",
      fetch: async () => new Response(JSON.stringify(rows), { status: 200 }),
    });
    await assert.rejects(() => noContentClient.run("m", { k: "a" }), { code: "E-MANIFEST" });

    // verifyManifest accepts valid contentHash and rejects non-hex contentHash
    assert.equal(verifyManifest(hmacBundle.manifest, { signature: hmacOut.signature, verifyKey: "static-hmac-secret" }).target, "static");
    const badHashManifest = JSON.parse(JSON.stringify(hmacBundle.manifest));
    badHashManifest.queries[0].contentHash = "not-a-hex-digest";
    assert.throws(() => verifyManifest(badHashManifest), { code: "E-IR" });
  });

  test("L8, L11 [fixture]: createSealedClient isolates cache by dynamic auth token/headers and parses nested 2D wire arrays", async () => {
    const q = tableRef("app", "t", {
      v: t.Int32,
      mat: t.Array(t.Array(t.Int32)),
    })
      .filter((r) => r.mat.eq(param("mat", t.Array(t.Array(t.Int32)))))
      .select("v");

    const ep = seal({ q }, { target: "endpoints" });
    const handler = createSealedHandler(ep.serverArtifact, {
      url: "https://ch.invalid",
      fetch: async (input) => {
        const url = new URL(String(input));
        assert.equal(url.searchParams.get("param_mat"), "[[1,2],[3,4]]");
        return new Response(new Uint8Array([42, 0, 0, 0]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      },
    });
    // Exercise parseWireArray via GET query param for Array(Array(Int32))
    const resp = await handler(
      new Request(`https://api.invalid/q/${ep.manifest.queries[0]!.hash}?mat=${encodeURIComponent("[[1,2],[3,4]]")}`),
    );
    assert.equal(resp.status, 200);

    // Dynamic auth.token cache isolation on TTL-cached SealedClient
    const simpleQ = tableRef("app", "t", { v: t.Int32 }).select("v");
    const rawDirect = seal({ q: simpleQ }, { target: "direct" });
    assert.equal(rawDirect.manifest.target, "direct");
    const cachedManifest =
      rawDirect.manifest.target === "direct"
        ? { ...rawDirect.manifest, queries: [{ ...rawDirect.manifest.queries[0]!, cacheTtlSeconds: 60 }] }
        : rawDirect.manifest;
    let activeToken = "tenant-A-token";
    let fetchCalls = 0;
    const client = createSealedClient(cachedManifest, {
      url: "https://ch.invalid",
      auth: { token: () => activeToken },
      fetch: async (_url, init) => {
        fetchCalls++;
        const authHdr = new Headers(init?.headers).get("authorization") ?? "";
        const val = authHdr.includes("tenant-A-token") ? 1 : 2;
        const payload = encodeArrowStream(fromRows([{ v: val }], { columns: { v: t.Int32 } }) as unknown as Table);
        return new Response(Buffer.from(payload), {
          status: 200,
          headers: { "content-type": "application/vnd.apache.arrow.stream" },
        });
      },
    });
    assert.equal(await client.scalar("q"), 1);
    assert.equal(await client.scalar("q"), 1); // same token -> cache hit
    assert.equal(fetchCalls, 1);

    activeToken = "tenant-B-token";
    assert.equal(await client.scalar("q"), 2); // rotated token -> cache miss!
    assert.equal(fetchCalls, 2);
    await client[Symbol.asyncDispose]();
  });

  test("L8, L11, L12, L6 [fixture]: multi-tenant MCP isolates receipts, enforces serverParams/requiredFilters/maxLimit/redactColumns, isolates audit errors, and reports exact L6 completeness", async () => {
    const conn = await connectLocal({ databases: ["analytics"] });
    try {
      await conn.exec("CREATE DATABASE IF NOT EXISTS analytics");
      await conn.exec("DROP TABLE IF EXISTS analytics.trades");
      await conn.exec("DROP TABLE IF EXISTS analytics.users");
      await conn.exec(`
        CREATE TABLE analytics.trades (
          symbol String,
          tenant_id String,
          ts DateTime64(3, 'UTC'),
          price Float64,
          trader_email String
        ) ENGINE = MergeTree ORDER BY (tenant_id, symbol, ts)
      `);
      await conn.exec(`
        INSERT INTO analytics.trades VALUES
          ('AAPL', 'tA', '2026-12-01 10:00:00.000', 100, 'a1@example.com'),
          ('MSFT', 'tA', '2026-12-01 10:01:00.000', 200, 'a2@example.com'),
          ('NVDA', 'tA', '2026-12-01 10:02:00.000', 300, 'a3@example.com'),
          ('GOOG', 'tB', '2026-12-01 10:03:00.000', 400, 'b1@example.com')
      `);
      await conn.exec(`
        CREATE TABLE analytics.users (
          symbol String,
          owner_email String
        ) ENGINE = MergeTree ORDER BY symbol
      `);
      await conn.exec(`INSERT INTO analytics.users VALUES ('AAPL', 'ceo@aapl.invalid'), ('MSFT', 'ceo@msft.invalid')`);
      await conn.refresh();

      const snap = connectionSnapshot(conn as unknown as Connection)!;
      const cat = catalog(snap);
      const model = createModel(cat as any, {
        analytics: {
          trades: {
            roles: { eventTime: "ts", entityKeys: ["symbol"] },
            relations: {
              owner: { to: "analytics.users", on: ["symbol"], cardinality: "m:1" },
            },
            dimensions: {
              symbol: (r: any) => r.symbol,
              tenant_id: (r: any) => r.tenant_id,
              trader_email: (r: any) => r.trader_email,
            },
            measures: {
              avg_price: (r: any) => r.price.mean(),
            },
          },
          users: {
            roles: { entityKeys: ["symbol"], uniqueKeys: true },
            dimensions: {
              symbol: (r: any) => r.symbol,
              owner_email: (r: any) => r.owner_email,
            },
            measures: {},
          },
        },
      });

      // 1. Per-tenant receipt isolation on createMcpHandler + malformed URI safety
      const handler = createMcpHandler({
        conn,
        model,
        receipts: {},
        authorize: (req) => {
          const tok = req.headers.get("authorization");
          if (tok === "Bearer A") return { tenantId: "tA", policy: { maxWindow: "1d", requiredFilters: { "analytics.trades": [{ col: "tenant_id", op: "eq", value: "tA" }] } } };
          if (tok === "Bearer B") return { tenantId: "tB", policy: { maxWindow: "7d", requiredFilters: { "analytics.trades": [{ col: "tenant_id", op: "eq", value: "tB" }] } } };
          return new Response("unauthorized", { status: 401 });
        },
        policy: { maxWindow: "3d" },
      });

      const rpcPost = async (token: string, body: unknown): Promise<JsonRpcResponse> => {
        const res = await handler(
          new Request("https://mcp.invalid/mcp", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
        return (await res.json()) as JsonRpcResponse;
      };

      // Tenant A runs an audited data tool; Tenant B reads chdf://receipts/chain -> MUST NOT see Tenant A's receipt!
      const qA = await rpcPost("A", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "query_semantic_model", arguments: { request: { from: "analytics.trades", by: ["symbol"], measures: ["avg_price"] } } },
      });
      assert.equal((qA.result as any)?.isError, undefined, JSON.stringify(qA));
      const chainB = await rpcPost("B", { jsonrpc: "2.0", id: 2, method: "resources/read", params: { uri: "chdf://receipts/chain" } });
      const parsedB = JSON.parse(((chainB.result as any).contents[0] as any).text);
      assert.equal(parsedB.receipts.length, 0);

      const chainA = await rpcPost("A", { jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri: "chdf://receipts/chain" } });
      const parsedA = JSON.parse(((chainA.result as any).contents[0] as any).text);
      assert.equal(parsedA.receipts.length, 1);

      // Malformed percent-encoding in URI returns JSON-RPC error instead of crashing with raw URIError
      const badUri = await rpcPost("A", { jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "chdf://models/%E0%A4%A" } });
      assert.ok(badUri.error !== undefined);

      // 2. requiredFilters & maxLimit enforced fail-closed across sample_column_values, profile_table, query_safe_plan
      const rlsServer = createMcpServer({
        conn,
        model,
        allowSafePlans: true,
        maxRows: 10,
        policy: {
          maxLimit: 2,
          maxWindow: "7d",
          requiredFilters: [{ col: "tenant_id", op: "eq", value: "tA" }],
        },
        redactColumns: ["analytics.trades.trader_email", "analytics.users.owner_email"],
      });
      // Global requiredFilters ("*") blocks raw table sampling/profiling/safe-plan bypasses
      assert.equal((await rlsServer.callTool("sample_column_values", { table: "analytics.trades", column: "symbol" })).isError, true);
      assert.equal((await rlsServer.callTool("profile_table", { table: "analytics.trades" })).isError, true);
      const rawPlan = (conn.db["analytics"]!["trades"]! as any).select("symbol", "price").toIR();
      assert.equal((await rlsServer.callTool("query_safe_plan", { plan: rawPlan })).isError, true);

      // query_semantic_model honors global requiredFilters, maxLimit (with exact +1 L6 truncated!), AND joined redactColumns
      const semRes = await rlsServer.callTool("query_semantic_model", {
        request: {
          from: "analytics.trades",
          by: ["symbol", "trader_email", "owner.owner_email"],
          measures: ["avg_price"],
          orderBy: [{ by: "symbol", dir: "asc" }],
        },
      });
      assert.equal(semRes.isError, undefined, JSON.stringify(semRes));
      const semContent = semRes.structuredContent!;
      assert.equal((semContent["rows"] as unknown[]).length, 2); // capped by maxLimit=2 on 3 tA rows
      assert.equal(semContent["truncated"], true);
      assert.equal(semContent["complete"], false);
      const r0 = (semContent["rows"] as Record<string, unknown>[])[0]!;
      assert.equal(r0["trader_email"], "[REDACTED]");
      assert.equal(r0["owner.owner_email"], "[REDACTED]");

      // Exact-limit query (3 rows with maxRows=3 => truncated: false!)
      const exactServer = createMcpServer({
        conn,
        model,
        maxRows: 3,
        policy: { requiredFilters: { "analytics.trades": [{ col: "tenant_id", op: "eq", value: "tA" }] } },
      });
      const exactRes = await exactServer.callTool("query_semantic_model", {
        request: {
          from: "analytics.trades",
          by: ["symbol"],
          measures: ["avg_price"],
        },
      });
      assert.equal(exactRes.isError, undefined);
      assert.equal((exactRes.structuredContent!["rows"] as unknown[]).length, 3);
      assert.equal(exactRes.structuredContent!["truncated"], false);
      assert.equal(exactRes.structuredContent!["complete"], true);

      // 3. run_sealed_query: passes serverParams (not rawParams) to sealedClient, fails closed on serverOnly, redacts opaque source
      const sealedQ = (conn.db["analytics"]!["trades"]! as any)
        .filter((r: any) => r.tenant_id.eq(param("tenant", t.String)))
        .select("symbol", "trader_email");
      const epWithServerOnly = seal({ q: sealedQ }, { target: "endpoints", serverParams: ["tenant"] });
      const epPublic = seal({ q: sealedQ }, { target: "endpoints" });
      let receivedParams: Record<string, unknown> | undefined;
      const fakeSealedClient = {
        manifest: epPublic.manifest,
        queries: ["q"],
        async run(_alias: string, params?: Record<string, unknown>) {
          receivedParams = params;
          return fromRows(
            [
              { symbol: "AAPL", trader_email: "a1@example.com" },
              { symbol: "MSFT", trader_email: "a2@example.com" },
              { symbol: "NVDA", trader_email: "a3@example.com" },
            ],
            { columns: { symbol: t.String, trader_email: t.String } },
          ) as unknown as Table;
        },
        async scalar() { return null; },
        async *stream() {},
        cache: { clear() {}, stats() { return { hits: 0, misses: 0, size: 0 }; } },
        async [Symbol.asyncDispose]() {},
      };

      const sealedMcp = createMcpServer({
        manifest: epPublic.manifest,
        sealedClient: fakeSealedClient as any,
        serverParams: { tenant: "tA" },
        redactColumns: ["analytics.trades.trader_email"],
        maxRows: 2,
      });
      // Client spoof of server-owned param is rejected with E-PARAM; clean call passes serverParams to sealedClient!
      const spoofRes = await sealedMcp.callTool("run_sealed_query", { query: "q", params: { tenant: "EVIL" } });
      assert.equal(spoofRes.isError, true);
      assert.equal(spoofRes.structuredContent?.["code"], "E-PARAM");
      const sr = await sealedMcp.callTool("run_sealed_query", { query: "q" });
      assert.equal(sr.isError, undefined, JSON.stringify(sr));
      assert.equal(receivedParams?.["tenant"], "tA"); // serverParams forwarded to sealedClient!
      assert.equal((sr.structuredContent!["rows"] as unknown[]).length, 2);
      assert.equal(sr.structuredContent!["truncated"], true);
      assert.equal((sr.structuredContent!["rows"] as Record<string, unknown>[])[0]!["trader_email"], "[REDACTED]");

      // Fail closed when manifest declares serverOnly params over sealedClient
      const serverOnlyMcp = createMcpServer({
        manifest: epWithServerOnly.manifest,
        sealedClient: { ...fakeSealedClient, manifest: epWithServerOnly.manifest } as any,
        serverParams: { tenant: "tA" },
      });
      const soRes = await serverOnlyMcp.callTool("run_sealed_query", { query: "q" });
      assert.equal(soRes.isError, true);
      assert.equal(soRes.structuredContent?.["code"], "E-ROLE");

      // 4. callTool isolates throwing audit ledger on ALLOW (no bogus REFUSE!) and on REFUSE (no unhandled throw)
      const recordedDecisions: string[] = [];
      const baseLedger = createReceiptLedger();
      const flakyLedger = {
        ...baseLedger,
        async appendAsync(receipt: any) {
          recordedDecisions.push(receipt.decision);
          throw new Error("disk full");
        },
      };
      const auditedServer = createMcpServer({
        conn,
        model,
        receipts: { ledger: flakyLedger as any },
      });
      const allowWithBrokenAudit = await auditedServer.callTool("query_semantic_model", {
        request: {
          from: "analytics.trades",
          by: ["symbol"],
          measures: ["avg_price"],
        },
      });
      assert.equal(allowWithBrokenAudit.isError, true); // fails closed cleanly without unhandled throw
      assert.deepEqual(recordedDecisions, ["ALLOW"]); // MUST NOT record a follow-up bogus REFUSE!

      const refuseWithBrokenAudit = await auditedServer.callTool("query_semantic_model", {
        request: {
          from: "analytics.does_not_exist",
          by: ["symbol"],
          measures: ["avg_price"],
        },
      });
      assert.equal(refuseWithBrokenAudit.isError, true);
      assert.deepEqual(recordedDecisions, ["ALLOW", "REFUSE"]);

      // 5. serveMcpStdio queue recovers cleanly after a line error
      const input = new PassThrough();
      const output = new PassThrough();
      let outBuf = "";
      output.on("data", (c) => { outBuf += String(c); });
      const stdioDone = serveMcpStdio({ input, output, conn, model });
      input.write("not valid json\n");
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping" })}\n`);
      input.end();
      await stdioDone;
      const lines = outBuf.trim().split("\n").map((l) => JSON.parse(l) as JsonRpcResponse);
      assert.equal(lines.length, 2);
      assert.equal(lines[0]!.error?.code, -32700);
      assert.equal(lines[1]!.id, 99);
      assert.equal(lines[1]!.error, undefined);
    } finally {
      await conn[Symbol.asyncDispose]();
    }
  });
});

// ============================================================================
// Live ClickHouse server verification (baseline 26.8 & latest, default & JIT)
// ============================================================================

describe("Wave H1: live ClickHouse server verification", { skip: !ENGINE_URL }, () => {
  test("L8, L10 [fixture]: hostile L8 inlining and tenantRlsPlugin + camelCasePlugin end-to-end on live ClickHouse", async () => {
    const dbName = `chdf_h1_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const settings = parseProfileSettings(ENGINE_PROFILE);
    const conn: Connection = await connect({
      url: ENGINE_URL!,
      ...(settings ? { settings } : {}),
    });
    try {
      await conn.exec({ sql: `CREATE DATABASE IF NOT EXISTS \`${dbName}\`` });
      await conn.exec({
        sql: `
        CREATE TABLE \`${dbName}\`.orders (
          order_id UInt32,
          tenant_id String,
          created_at DateTime64(3, 'UTC'),
          note String
        ) ENGINE = MergeTree ORDER BY (tenant_id, created_at, order_id)
      `,
      });
      const freshConn = await connect({
        url: ENGINE_URL!,
        databases: [dbName],
        ...(settings ? { settings } : {}),
      });
      try {
        const scoped = freshConn
          .withPlugin(camelCasePlugin())
          .withPlugin(tenantRlsPlugin({ column: "tenant_id", value: "acme" }));
        const orders = scoped.db[dbName]!["orders"]! as any;

        await scoped.insert(orders, [
          { orderId: 1, tenantId: "acme", createdAt: "2026-01-01T00:00:01.000Z", note: "{_chdf_p1:String}" },
          { orderId: 2, tenantId: "acme", createdAt: "2026-01-01T00:00:02.000Z", note: "INJECTED" },
        ]);
        // Direct raw insert of a victim row on unscoped conn
        await freshConn.insert(freshConn.db[dbName]!["orders"]! as any, [
          { order_id: 3, tenant_id: "victim", created_at: "2026-01-01T00:00:03.000Z", note: "secret" },
        ]);

        // Param override attempt across collect/count/stream rejected with E-PARAM
        const override = { params: { _chdf_rls_tenant_id: "victim" } };
        await assert.rejects(() => orders.count(override), { code: "E-PARAM" });
        await assert.rejects(() => orders.collect(override), { code: "E-PARAM" });

        assert.equal(await orders.count(), 2n);
        const page1 = await orders.sortBy(asc("created_at"), asc("order_id")).limit(1).collect();
        assert.equal(page1.numRows, 1);
        assert.equal(page1.toObjects()[0]!["note"], "{_chdf_p1:String}");
        const cur = page1.nextCursor(["createdAt", "orderId"]);
        assert.ok(cur);
        const page2 = await orders.sortBy(asc("created_at"), asc("order_id")).after(cur!).limit(5).collect();
        assert.equal(page2.numRows, 1);
        assert.equal(page2.toObjects()[0]!["orderId"], 2);

        // Hostile literal tableDiff & runDataChecks against live ClickHouse
        const qHostile = orders.filter((r: any) => r.note.eq("{_chdf_p1:String}").or(r.note.eq("INJECTED")));
        const diff = await tableDiff(scoped, qHostile, `${dbName}.orders`, { keys: ["order_id"] });
        assert.equal(diff.equal, true);
        assert.equal(diff.rowCountLeft, 2);

        const chk = await runDataChecks(qHostile, [{ kind: "rowCount", min: 2, max: 2 }], { connection: scoped });
        assert.equal(chk.ok, true);
      } finally {
        await freshConn[Symbol.asyncDispose]();
      }
    } finally {
      await conn.exec({ sql: `DROP DATABASE IF EXISTS \`${dbName}\`` });
      await conn[Symbol.asyncDispose]();
    }
  });
});
