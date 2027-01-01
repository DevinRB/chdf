// Wave F5 tests (ADR 0247, #750): dual execution via externalTable() and frame.joinLocal()
// covering unit/L8/L10/E-BUDGET/seal() checks, toLocal() parity, embedded chdb zero-IPC
// registerArrowTable + temp-table fallback, and live ClickHouse (including readonly=1/2 users).

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import {
  ChdfError,
  connect,
  externalTable,
  t,
  tableRef,
  toLocal,
  type Connection,
  type ExternalTablePart,
} from "../src/index.ts";
import { connectLocal, type ChdbModuleLike } from "../src/chdb.ts";
import { DecimalValueImpl, InstantValueImpl, DateValueImpl } from "../src/result.ts";
import { seal } from "../src/seal.ts";
import { encodeHttpRequest } from "../src/wire.ts";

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

function tableToRows(tbl: { readonly numRows: number; readonly columns: readonly { readonly name: string }[]; col(name: string): { get(i: number): unknown } }): Record<string, unknown>[] {
  const cols = tbl.columns.map((c) => [c.name, tbl.col(c.name)] as const);
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < tbl.numRows; r++) {
    const obj: Record<string, unknown> = {};
    for (const [name, col] of cols) obj[name] = col.get(r);
    rows.push(obj);
  }
  return rows;
}

const ordersRef = tableRef("analytics.orders", {
  id: t.Int32,
  sym: t.String,
  qty: t.Int32,
  ts: t.DateTime64(3, "UTC"),
});

describe("Wave F5: externalTable() & joinLocal() unit / security / seal", () => {
  test("L1, L2, L10, L15 [fixture]: externalTable is pure, non-thenable, frozen null-proto .c, deterministic", () => {
    const rows = [
      { sym: "AAPL", rate: 1.25 },
      { sym: "MSFT", rate: 0.9 },
    ];
    const ext1 = externalTable("fx_rates", rows);
    const ext2 = externalTable("fx_rates", rows);
    assert.equal("then" in ext1, false);
    assert.equal(Object.getPrototypeOf(ext1.c), null);
    assert.equal(Object.isFrozen(ext1.c), true);

    const j1 = ordersRef.joinLocal(rows, "sym");
    const j2 = ordersRef.joinLocal(rows, "sym");
    assert.equal(j1.sql().sql, j2.sql().sql);
    assert.equal(j1.sql().planHash, j2.sql().planHash);
    assert.match(j1.sql().sql, /FROM `analytics`\.`orders`.*FROM `ext_[0-9a-f]{12}`/s);
    assert.equal(j1.sql().sql.includes("`_temporary_and_external_tables`.`"), false);
    assert.equal(j1.sql().sql.includes("`chdf_ext`.`"), false);

    // Same name, different payloads => distinct planHash (no cache collision).
    const c1 = ordersRef.join(ext1, { on: "sym" }).sql();
    const c2 = ordersRef.join(externalTable("fx_rates", [{ sym: "AAPL", rate: 2.5 }]), { on: "sym" }).sql();
    assert.notEqual(c1.planHash, c2.planHash);

    // Conflicting same-name different-payload external tables in one query throw E-NAME.
    const conflict = externalTable("dup_ext", [{ sym: "AAPL", tag: "a" }])
      .join(externalTable("dup_ext", [{ sym: "AAPL", tag: "b" }]), { on: "sym" });
    assert.throws(() => conflict.sql(), (err: unknown) => err instanceof ChdfError && err.code === "E-NAME");

    // Self-join of identical external table deduplicates to a single multipart attachment.
    const selfJoin = ext1.join(ext2, { on: "sym" }).sql();
    assert.equal(selfJoin.externalTables?.length, 1);
  });

  test("L8 [fixture]: rejects hostile external table names, reserved HTTP field names, and invalid column names", async () => {
    for (const badName of [
      "",
      "123bad",
      "a;b",
      "a`b",
      "a b",
      "default.fx",
      "query",
      "query_id",
      "database",
      "readonly",
      "param_x",
      "fx_structure",
      "fx_format",
      "fx_types",
      "__proto__",
      "constructor",
      "x".repeat(65),
    ]) {
      assert.throws(
        () => externalTable(badName, [{ id: 1 }]),
        (err: unknown) => err instanceof ChdfError && err.code === "E-NAME",
        `expected E-NAME for ${JSON.stringify(badName)}`,
      );
    }
    await assert.rejects(
      () => encodeHttpRequest({
        baseUrl: new URL("http://127.0.0.1:8123"),
        sql: "SELECT 1",
        externalTables: [{ name: "bad_format", structure: "`id` Int32", format: "JSONEachRow", body: new Uint8Array(), rowCount: 0, hash: "0".repeat(32) }],
      }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-NAME",
    );
    assert.throws(
      () => externalTable("ok_name", [], undefined),
      (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
    );
    // Empty rows with explicit schema succeed and serialize 0 bytes.
    const empty = externalTable("empty_ext", [], { id: t.Int32, label: t.Nullable(t.String) });
    const compiled = ordersRef.join(empty, { on: "id", how: "left" }).sql();
    assert.equal(compiled.externalTables?.[0]?.rowCount, 0);
    assert.equal(compiled.externalTables?.[0]?.body.byteLength, 0);
    assert.equal(compiled.externalTables?.[0]?.structure, "`id` Int32, `label` Nullable(String)");
  });

  test("E-BUDGET [fixture]: enforces maxExternalRows and maxExternalBytes in externalTable, joinLocal, and wire encoding", async () => {
    const rows = [
      { id: 1, text: "abcdefghij" },
      { id: 2, text: "klmnopqrst" },
    ];
    assert.throws(
      () => externalTable("cap_rows", rows, { maxExternalRows: 1 }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
    );
    assert.throws(
      () => externalTable("cap_bytes", rows, { maxExternalBytes: 10 }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
    );
    assert.throws(
      () => ordersRef.joinLocal(rows, "id", { maxExternalRows: 1 }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
    );
    const compiled = ordersRef.joinLocal(rows, "id").sql();
    const parts = compiled.externalTables as readonly ExternalTablePart[];
    await assert.rejects(
      () => encodeHttpRequest({
        baseUrl: new URL("http://127.0.0.1:8123"),
        sql: compiled.wireSql,
        externalTables: parts,
        maxExternalBytes: 10,
      }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
    );
    await assert.rejects(
      () => encodeHttpRequest({
        baseUrl: new URL("http://127.0.0.1:8123"),
        sql: compiled.wireSql,
        externalTables: parts,
        maxExternalRows: 1,
      }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
    );
  });

  test("L8/wire [fixture]: encodeHttpRequest emits multipart/form-data external table parts with zero content-type override", async () => {
    const ext = externalTable("meta", [{ id: 1, note: "a'b\nc" }], { id: t.Int32, note: t.String });
    const compiled = ordersRef.join(ext, { on: "id", how: "inner" }).sql();
    const req = await encodeHttpRequest({
      baseUrl: new URL("http://127.0.0.1:8123"),
      sql: `${compiled.wireSql}\nFORMAT JSONEachRow`,
      queryId: "q-ext-1",
      externalTables: compiled.externalTables,
    });
    assert.equal(req.multipart, true);
    assert.equal(req.headers["content-type"], undefined);
    assert.equal(req.url, "http://127.0.0.1:8123/?query_id=q-ext-1");
    assert.ok(req.body instanceof FormData);
    assert.equal(req.body.get("meta_structure"), "`id` Int32, `note` String");
    assert.equal(req.body.get("meta_format"), "JSONEachRow");
    const file = req.body.get("meta");
    assert.ok(file instanceof Blob);
    assert.equal(await file.text(), '{"id":1,"note":"a\'b\\nc"}\n');
  });

  test("L11 [fixture]: seal() refuses plans referencing externalTable payloads with E-CAPABILITY", () => {
    const joined = ordersRef.joinLocal([{ sym: "AAPL", sector: "Tech" }], "sym");
    assert.throws(
      () => seal({ joined }, { target: "handlers" }),
      (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
    );
  });

  test("L10 [fixture]: joinLocal supports how/kind dispatch including semi, anti, full, cross, and asof", () => {
    const quotes = externalTable("quotes", [{ sym: "AAPL", ts: new Date("2026-06-01T00:00:00Z"), bid: 189.5 }], {
      sym: t.String,
      ts: t.DateTime64(3, "UTC"),
      bid: t.Float64,
    });
    assert.match(ordersRef.joinLocal(quotes, "sym", { how: "semi" }).sql().sql, /ALL INNER JOIN \(SELECT DISTINCT/i);
    assert.match(ordersRef.joinLocal(quotes, "sym", { kind: "anti" }).sql().sql, /ALL LEFT JOIN.*_chdf_seen/is);
    assert.match(ordersRef.joinLocal(quotes, "sym", { how: "full" }).sql().sql, /UNION ALL.*_chdf_seen/is);
    assert.match(ordersRef.joinLocal(quotes, "sym", { kind: "asof", time: "ts", tieBreak: "unique" }).sql().sql, /ASOF LEFT JOIN/i);
  });
});

describe("Wave F5: toLocal() parity", () => {
  const leftRows = [
    { id: 1, sym: "AAPL", qty: 10, ts: new Date("2026-06-01T10:00:05.000Z") },
    { id: 2, sym: "MSFT", qty: 5, ts: new Date("2026-06-01T10:00:10.000Z") },
    { id: 3, sym: "GOOG", qty: 2, ts: new Date("2026-06-01T10:00:20.000Z") },
  ];
  const leftSchema = { id: t.Int32, sym: t.String, qty: t.Int32, ts: t.DateTime64(3, "UTC") };
  const rightRows = [
    { sym: "AAPL", sector: "Tech", ts: new Date("2026-06-01T10:00:00.000Z"), bid: 190.25 },
    { sym: "AAPL", sector: "Tech", ts: new Date("2026-06-01T10:00:04.000Z"), bid: 190.5 },
    { sym: "MSFT", sector: "Cloud", ts: new Date("2026-06-01T10:00:08.000Z"), bid: 420.0 },
  ];
  const rightSchema = { sym: t.String, sector: t.String, ts: t.DateTime64(3, "UTC"), bid: t.Float64 };

  test("S6, S7, S8, S20 [fixture]: toLocal(ext) and LocalFrame join/semi/anti/asof/joinLocal parity", () => {
    const ext = externalTable("r_ext", rightRows, rightSchema);
    const localExt = toLocal(ext);
    assert.equal(localExt.count(), 3n);

    const lf = toLocal(leftRows, leftSchema);
    // joinLocal default ("left")
    const lj = tableToRows(lf.joinLocal([{ sym: "AAPL", tier: 1 }, { sym: "MSFT", tier: 2 }], "sym").sortBy("id").collect());
    assert.deepEqual(lj.map((r) => [r["id"], r["tier"]]), [[1, 1], [2, 2], [3, null]]);

    // join with externalTable directly
    const ij = tableToRows(lf.join(ext, { on: "sym", how: "inner" }).sortBy("id", "bid").collect());
    assert.deepEqual(ij.map((r) => [r["id"], r["bid"]]), [[1, 190.25], [1, 190.5], [2, 420]]);

    // semiJoin / antiJoin with externalTable and joinLocal
    const semi = tableToRows(lf.semiJoin(ext, { on: "sym" }).sortBy("id").collect());
    assert.deepEqual(semi.map((r) => r["sym"]), ["AAPL", "MSFT"]);
    const anti = tableToRows(lf.joinLocal(ext, "sym", { kind: "anti" }).sortBy("id").collect());
    assert.deepEqual(anti.map((r) => r["sym"]), ["GOOG"]);

    // asofJoin with externalTable and joinLocal
    const asof = tableToRows(lf.joinLocal(ext, "sym", { kind: "asof", time: "ts", how: "left", tieBreak: "unique" }).sortBy("id").collect());
    assert.deepEqual(asof.map((r) => [r["id"], r["bid"]]), [[1, 190.5], [2, 420], [3, null]]);
  });
});

describe("Wave F5: embedded chdb zero-IPC registerArrowTable & temp-table fallback", () => {
  test("S6, S7, S8, S20 [fixture]: connectLocal() uses registerArrowTable for primitive single-scan and falls back cleanly for rich/empty/multi-scan", async () => {
    const chdb = await import("chdb");
    const arrowCalls: string[] = [];
    const spyModule: ChdbModuleLike = {
      Session: chdb.Session as unknown as ChdbModuleLike["Session"],
      registerArrowTable(name, cols, opts) {
        arrowCalls.push(name);
        return chdb.registerArrowTable(name, cols as never, opts as never);
      },
    };
    const conn = await connectLocal({ chdbModule: spyModule });
    try {
      const orders = await conn.loadTable("orders", [
        { id: 1, sym: "AAPL", qty: 10 },
        { id: 2, sym: "MSFT", qty: 5 },
        { id: 3, sym: "GOOG", qty: 2 },
      ], { columns: { id: t.Int32, sym: t.String, qty: t.Int32 } });

      // 1. Primitive single-scan => zero-IPC registerArrowTable path
      const meta = externalTable("meta_arrow", [
        { sym: "AAPL", big: 9007199254740993n, note: "a'b\nc café" },
        { sym: "MSFT", big: -5n, note: null },
      ], { sym: t.String, big: t.Int64, note: t.Nullable(t.String) });
      const resArrow = tableToRows(await orders.join(meta, { on: "sym", how: "left" }).sortBy("id").collect());
      assert.equal(arrowCalls.includes("meta_arrow"), true, "expected chdb.registerArrowTable to be called");
      assert.deepEqual(resArrow.map((r) => [r["id"], r["big"], r["note"]]), [
        [1, 9007199254740993n, "a'b\nc café"],
        [2, -5n, null],
        [3, null, null],
      ]);

      // 2. semiJoin & antiJoin via registerArrowTable
      const semi = tableToRows(await orders.semiJoin(meta, { on: "sym" }).sortBy("id").collect());
      assert.deepEqual(semi.map((r) => r["sym"]), ["AAPL", "MSFT"]);
      const anti = tableToRows(await orders.antiJoin(meta, { on: "sym" }).sortBy("id").collect());
      assert.deepEqual(anti.map((r) => r["sym"]), ["GOOG"]);

      // 3. Streaming path works and cleans up
      const streamed: unknown[] = [];
      for await (const batch of orders.join(meta, { on: "sym", how: "inner" }).sortBy("id").stream()) {
        for (let i = 0; i < batch.numRows; i++) streamed.push(batch.col("sym").get(i));
      }
      assert.deepEqual(streamed, ["AAPL", "MSFT"]);

      // 4. Rich types (Decimal, Date32, DateTime64) => temp-table JSONEachRow fallback
      const beforeFallback = arrowCalls.length;
      const ticks = await conn.loadTable("ticks", [
        { sym: "AAPL", ts: new Date("2026-06-01T10:00:05.000Z") },
        { sym: "AAPL", ts: new Date("2026-06-01T10:00:15.000Z") },
      ], { columns: { sym: t.String, ts: t.DateTime64(3, "UTC") } });
      const quotes = externalTable("quotes_rich", [
        { sym: "AAPL", ts: new Date("2026-06-01T10:00:00.000Z"), px: new DecimalValueImpl(1902500n, 4), d: new DateValueImpl(20605) },
        { sym: "AAPL", ts: new Date("2026-06-01T10:00:10.000Z"), px: new DecimalValueImpl(1915000n, 4), d: new DateValueImpl(20605) },
      ], { sym: t.String, ts: t.DateTime64(3, "UTC"), px: t.Decimal(18, 4), d: t.Date32 });
      const asof = tableToRows(await ticks.joinLocal(quotes, "sym", { kind: "asof", time: "ts", how: "left", tieBreak: "unique" }).sortBy("ts").collect());
      assert.equal(arrowCalls.length, beforeFallback, "expected rich-type external table to use temp-table fallback");
      assert.deepEqual(asof.map((r) => String(r["px"])), ["190.2500", "191.5000"]);

      // 5. Empty external table => temp-table fallback (0 rows)
      const empty = externalTable("empty_local", [], { sym: t.String });
      const emptyRes = tableToRows(await orders.semiJoin(empty, { on: "sym" }).collect());
      assert.deepEqual(emptyRes, []);

      // 6. Self-join (multi-scan of same external table) => temp-table fallback (not single-pass arrowstream)
      const dup = externalTable("dup_chdb", [{ id: 1, v: "x" }, { id: 2, v: "y" }]);
      const selfRes = tableToRows(await conn.attach(dup.join(dup, { on: "id", how: "inner" })).sortBy("id").collect());
      assert.equal(selfRes.length, 2);

      // 7. Full parity with toLocal() on leftJoin + hostile strings
      const chdbJoin = tableToRows(await orders.joinLocal([
        { sym: "AAPL", note: "q'\"\\n\t\\N 🚀" },
      ], "sym", { how: "left" }).sortBy("id").collect());
      const localOrders = toLocal([
        { id: 1, sym: "AAPL", qty: 10 },
        { id: 2, sym: "MSFT", qty: 5 },
        { id: 3, sym: "GOOG", qty: 2 },
      ], { id: t.Int32, sym: t.String, qty: t.Int32 });
      const jsJoin = tableToRows(localOrders.joinLocal([
        { sym: "AAPL", note: "q'\"\\n\t\\N 🚀" },
      ], "sym", { how: "left" }).sortBy("id").collect());
      assert.deepEqual(chdbJoin, jsJoin);
    } finally {
      await conn.disconnect();
    }
  });
});

describe("Wave F5: live ClickHouse HTTP multipart external tables", { skip: !ENGINE_URL }, () => {
  const runId = randomUUID().replaceAll("-", "").slice(0, 10);
  const dbName = `chdf_f5_${runId}`;
  const roUser = `chdf_f5_ro_${runId}`;
  const roPass = `ro_pw_${runId}`;
  const profileSettings = parseProfileSettings(ENGINE_PROFILE);
  let adminConn!: Connection;
  let roConn!: Connection;
  let ro2Conn!: Connection;

  const adminExec = async (sqlText: string): Promise<void> => {
    const res = await fetch(`${ENGINE_URL}/`, { method: "POST", body: sqlText });
    if (!res.ok) throw new Error(`Admin SQL failed (${res.status}): ${await res.text()}`);
  };

  before(async () => {
    await adminExec(`CREATE DATABASE ${dbName}`);
    await adminExec(`CREATE TABLE ${dbName}.orders (id Int32, sym String, qty Int32, ts DateTime64(3, 'UTC')) ENGINE = MergeTree ORDER BY id`);
    await adminExec(
      `INSERT INTO ${dbName}.orders VALUES ` +
      `(1, 'AAPL', 10, '2026-06-01 10:00:05.000'), ` +
      `(2, 'MSFT', 5, '2026-06-01 10:00:10.000'), ` +
      `(3, 'GOOG', 2, '2026-06-01 10:00:20.000')`,
    );
    await adminExec(`CREATE USER ${roUser} IDENTIFIED WITH plaintext_password BY '${roPass}' SETTINGS readonly = 1`);
    await adminExec(`GRANT SELECT ON ${dbName}.* TO ${roUser}`);

    adminConn = await connect({
      url: ENGINE_URL!,
      database: dbName,
      databases: [dbName],
      ...(profileSettings ? { settings: profileSettings } : {}),
    });
    roConn = await connect({
      url: ENGINE_URL!,
      database: dbName,
      databases: [dbName],
      auth: { basic: { user: roUser, password: roPass } },
    });
    const ro2Fetch: typeof globalThis.fetch = (input, init) => {
      const u = new URL(String(input));
      if (!u.searchParams.has("readonly")) u.searchParams.set("readonly", "2");
      return globalThis.fetch(u, init);
    };
    ro2Conn = await connect({
      url: ENGINE_URL!,
      database: dbName,
      databases: [dbName],
      fetch: ro2Fetch,
      ...(profileSettings ? { settings: profileSettings } : {}),
    });
  });

  after(async () => {
    await adminExec(`DROP USER IF EXISTS ${roUser}`).catch(() => {});
    await adminExec(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
  });

  test("L8, S6, S7, S8, S20 [fixture]: join/semiJoin/antiJoin/asofJoin + hostile values + Int64/Decimal/Date32/DateTime64 on readonly=1, readonly=2, and admin", async () => {
    const richExt = externalTable("fx_rich", [
      {
        sym: "AAPL",
        big: 9007199254740993n,
        dec: new DecimalValueImpl(1234500n, 4),
        d32: new DateValueImpl(20605),
        ts: new InstantValueImpl(BigInt(Date.parse("2026-06-01T10:00:04.000Z")), 3, "UTC"),
        note: "a'b\"c\\d\ne\tf\r\\N café 🚀",
        tag: null,
      },
      {
        sym: "MSFT",
        big: -9223372036854775808n,
        dec: new DecimalValueImpl(-1n, 4),
        d32: new DateValueImpl(-7305),
        ts: new InstantValueImpl(BigInt(Date.parse("2026-06-01T10:00:08.000Z")), 3, "UTC"),
        note: "plain",
        tag: "ok",
      },
    ], {
      sym: t.String,
      big: t.Int64,
      dec: t.Decimal(18, 4),
      d32: t.Date32,
      ts: t.DateTime64(3, "UTC"),
      note: t.String,
      tag: t.Nullable(t.String),
    });

    for (const [label, conn] of [["admin", adminConn], ["readonly=1", roConn], ["readonly=2", ro2Conn]] as const) {
      const orders = conn.db[dbName]!["orders"]!;

      // left join (round-trips Int64, Decimal, Date32, DateTime64, Nullable, hostile strings)
      const left = tableToRows(await orders.join(richExt, { on: "sym", how: "left" }).sortBy("id").collect());
      assert.equal(left.length, 3, label);
      assert.equal(left[0]!["big"], 9007199254740993n, label);
      assert.equal(String(left[0]!["dec"]), "123.4500", label);
      assert.equal(String(left[0]!["d32"]), "2026-06-01", label);
      assert.equal(left[0]!["note"], "a'b\"c\\d\ne\tf\r\\N café 🚀", label);
      assert.equal(left[0]!["tag"], null, label);
      assert.equal(left[1]!["big"], -9223372036854775808n, label);
      assert.equal(String(left[1]!["dec"]), "-0.0001", label);
      assert.equal(left[1]!["tag"], "ok", label);
      assert.equal(left[2]!["tag"], null, label);

      // semiJoin / antiJoin
      const semi = tableToRows(await orders.semiJoin(richExt, { on: "sym" }).sortBy("id").collect());
      assert.deepEqual(semi.map((r) => r["sym"]), ["AAPL", "MSFT"], label);
      const anti = tableToRows(await orders.antiJoin(richExt, { on: "sym" }).sortBy("id").collect());
      assert.deepEqual(anti.map((r) => r["sym"]), ["GOOG"], label);

      // asofJoin via joinLocal
      const asof = tableToRows(await orders.joinLocal(richExt, "sym", { kind: "asof", time: "ts", how: "left", tieBreak: "unique" }).sortBy("id").collect());
      assert.deepEqual(asof.map((r) => [r["id"], r["tag"]]), [[1, null], [2, "ok"], [3, null]], label);
      assert.equal(String(asof[0]!["dec"]), "123.4500", label);

      // Empty external table on readonly server
      const empty = externalTable("empty_srv", [], { sym: t.String });
      const emptyRows = tableToRows(await orders.semiJoin(empty, { on: "sym" }).collect());
      assert.deepEqual(emptyRows, [], label);

      // Runtime validate check forwarding with external table
      const validated = tableToRows(await orders.joinLocal([{ sym: "AAPL", tier: 1 }, { sym: "MSFT", tier: 2 }], "sym", { how: "inner", expect: "1:1", validate: true }).sortBy("id").collect());
      assert.deepEqual(validated.map((r) => [r["id"], r["tier"]]), [[1, 1], [2, 2]], label);
    }

    // Confirm readonly=1 really cannot execute CREATE TABLE DDL (proving zero DDL was needed!).
    const ddlRes = await fetch(`${ENGINE_URL}/`, {
      method: "POST",
      headers: { authorization: `Basic ${Buffer.from(`${roUser}:${roPass}`).toString("base64")}` },
      body: `CREATE TABLE ${dbName}.should_fail (id Int32) ENGINE = Memory`,
    });
    assert.ok(ddlRes.status >= 400, "readonly=1 user must be denied CREATE TABLE DDL");

    // Verify E-BUDGET enforcement on connect({ maxExternalRows }).
    const cappedConn = await connect({ url: ENGINE_URL!, database: dbName, databases: [dbName], maxExternalRows: 1 });
    const cappedOrders = cappedConn.db[dbName]!["orders"]!;
    await assert.rejects(
      () => cappedOrders.join(richExt, { on: "sym" }).collect(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
    );
  });
});
