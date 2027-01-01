// End-to-end tests for @chdf/chdf/chdb (#360) and @chdf/chdf/sources (#361, decision 0120):
// exercises embedded local ClickHouse, real Parquet/CSV/TSV/NDJSON/Arrow/gzip/SQLite files,
// cross-file joins, L8 escaping & secret redaction, snapshotFromSource -> typesOf(), and CLI --local/--file.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { connectLocal, createChdbTransport } from "../src/chdb.ts";
import { runCli } from "../src/cli.ts";
import { ago, ChdfError, count, param, sql, t, tableRef } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import { typesOf } from "../src/pull.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/result.ts";
import {
  deltaLake,
  deltaLakeExpr,
  detectFileFormat,
  file,
  fileExpr,
  iceberg,
  icebergExpr,
  mysql,
  mysqlExpr,
  postgres,
  postgresExpr,
  s3,
  s3Expr,
  snapshotFromSource,
  sqlite,
  sqliteExpr,
  url,
  urlExpr,
} from "../src/sources.ts";

test("decision 0120, L8 [fixture]: source expression builders detect formats/compression, escape safely, reject NUL/invalid identifiers, and redact secrets (#361)", () => {
  assert.deepEqual(detectFileFormat("/data/trades.parquet"), { format: "Parquet" });
  assert.deepEqual(detectFileFormat("/data/events.csv.gz"), { format: "CSVWithNames", compression: "gzip" });
  assert.deepEqual(detectFileFormat("https://example.com/logs.ndjson.zst?token=1"), { format: "JSONEachRow", compression: "zstd" });
  assert.deepEqual(detectFileFormat("/tmp/frame.arrow"), { format: "Arrow" });
  assert.deepEqual(detectFileFormat("/tmp/data.tsv"), { format: "TabSeparatedWithNames" });
  assert.deepEqual(detectFileFormat("/tmp/data.orc"), { format: "ORC" });
  assert.deepEqual(detectFileFormat("/tmp/data.avro"), { format: "Avro" });

  // L8 quote escaping on paths containing single quotes
  const quoted = fileExpr("/tmp/o'hare/trades.parquet");
  assert.equal(quoted.sql, "file('/tmp/o\\'hare/trades.parquet', 'Parquet')");

  // S3 with namedCollection vs inline credentials (secrets redacted in displaySql)
  assert.equal(
    s3Expr({ namedCollection: "lake_creds", url: "https://s3.example/a.parquet", format: "Parquet" }).sql,
    "s3(lake_creds, url = 'https://s3.example/a.parquet', format = 'Parquet')",
  );
  const s3Inline = s3Expr({
    url: "https://s3.example/a.parquet",
    accessKeyId: "AKIA_KEY",
    secretAccessKey: "SUPER_SECRET_123",
  });
  assert.match(s3Inline.sql, /'SUPER_SECRET_123'/);
  assert.ok(!s3Inline.displaySql.includes("SUPER_SECRET_123"), "displaySql must redact secretAccessKey");
  assert.ok(s3Inline.displaySql.includes("'***'"));
  assert.equal(
    s3Expr({ url: "https://s3.example/public.parquet", nosign: true }).sql,
    "s3('https://s3.example/public.parquet', NOSIGN, 'Parquet')",
  );

  // URL, SQLite, PostgreSQL, MySQL, Iceberg, Delta Lake
  assert.equal(
    urlExpr("https://example.com/data.csv.gz").sql,
    "url('https://example.com/data.csv.gz', 'CSVWithNames', 'auto', 'gzip')",
  );
  assert.equal(sqliteExpr("/tmp/app.db", "users").sql, "sqlite('/tmp/app.db', 'users')");

  const pgNamed = postgresExpr({ namedCollection: "pg_prod", table: "accounts", schema: "billing" });
  assert.equal(pgNamed.sql, "postgresql(pg_prod, table = 'accounts', schema = 'billing')");
  const pgInline = postgresExpr({ host: "127.0.0.1:5432", database: "app", table: "users", user: "ro", password: "pg_secret_pw" });
  assert.ok(!pgInline.displaySql.includes("pg_secret_pw"), "postgres displaySql must redact password");

  const myInline = mysqlExpr({ host: "127.0.0.1:3306", database: "shop", table: "orders", user: "ro", password: "my_secret_pw" });
  assert.equal(myInline.sql, "mysql('127.0.0.1:3306', 'shop', 'orders', 'ro', 'my_secret_pw')");
  assert.ok(!myInline.displaySql.includes("my_secret_pw"));

  assert.equal(
    icebergExpr({ namedCollection: "iceberg_wh", format: "Parquet" }).sql,
    "iceberg(iceberg_wh, format = 'Parquet')",
  );
  const delta = deltaLakeExpr({ url: "https://s3.example/delta/events", accessKeyId: "AK", secretAccessKey: "SK_999" });
  assert.equal(delta.sql, "deltaLake('https://s3.example/delta/events', 'AK', 'SK_999')");
  assert.ok(!delta.displaySql.includes("SK_999"));

  // L8 rejections: NUL bytes, bad identifiers, non-HTTP URLs
  assert.throws(() => fileExpr("/tmp/bad\0.parquet"), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(() => fileExpr("/tmp/a.csv", { format: "CSV; DROP TABLE x" }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(() => s3Expr({ namedCollection: "bad;drop" }), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
  assert.throws(() => urlExpr("file:///etc/passwd"), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});

test("decision 0120 (#360, #361) [fixture]: connectLocal + file() + sqlite() read Parquet, CSV, TSV, NDJSON, Arrow, gzip, and SQLite with auto-schema, cross-file joins, describe, and CLI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-sources-"));
  try {
    const csvPath = join(dir, "trades.csv");
    const csvGzPath = join(dir, "trades.csv.gz");
    const tsvPath = join(dir, "regions.tsv");
    const ndjsonPath = join(dir, "events.ndjson");
    const parquetPath = join(dir, "trades.parquet");
    const arrowPath = join(dir, "trades.arrow");
    const sqlitePath = join(dir, "accounts.db");

    const csvText = [
      "id,symbol,account_id,price,qty",
      "1,AAPL,10,185.5,100",
      "2,MSFT,20,420.0,50",
      "3,AAPL,10,190.0,200",
      "4,GOOG,30,175.25,80",
    ].join("\n") + "\n";
    writeFileSync(csvPath, csvText, "utf8");
    writeFileSync(csvGzPath, gzipSync(Buffer.from(csvText, "utf8")));

    writeFileSync(
      tsvPath,
      "symbol\tsector\nAAPL\tHardware\nMSFT\tCloud\nGOOG\tSearch\n",
      "utf8",
    );
    writeFileSync(
      ndjsonPath,
      [
        JSON.stringify({ id: 1, tag: "open" }),
        JSON.stringify({ id: 2, tag: "fill" }),
        JSON.stringify({ id: 3, tag: "close" }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Create a real SQLite database file using python3's built-in sqlite3 module.
    execFileSync(
      "python3",
      [
        "-c",
        `import sqlite3, sys; con = sqlite3.connect(sys.argv[1]); cur = con.cursor(); cur.execute("CREATE TABLE accounts (account_id INTEGER PRIMARY KEY, desk TEXT, tier TEXT)"); cur.executemany("INSERT INTO accounts VALUES (?, ?, ?)", [(10, "Equities", "prime"), (20, "Tech", "core"), (30, "Macro", "prime")]); con.commit(); con.close()`,
        sqlitePath,
      ],
    );

    // 1. Connect to embedded local ClickHouse via @chdf/chdf/chdb and generate real Parquet & Arrow files.
    const transport = createChdbTransport();
    try {
      await transport.exec(
        `INSERT INTO FUNCTION file('${parquetPath.replace(/'/g, "\\'")}', 'Parquet') SELECT * FROM file('${csvPath.replace(/'/g, "\\'")}', 'CSVWithNames')`,
      );
      await transport.exec(
        `INSERT INTO FUNCTION file('${arrowPath.replace(/'/g, "\\'")}', 'Arrow') SELECT * FROM file('${csvPath.replace(/'/g, "\\'")}', 'CSVWithNames')`,
      );
    } finally {
      await transport.close();
    }

    const conn = await connectLocal();
    try {
      // Doctor & capabilities on embedded chdb
      const doc = conn.doctor();
      assert.ok(doc.capabilities.serverVersion.length > 0);
      assert.ok(doc.text.includes("ClickHouse"));

      // 2. Auto-schema discovery across Parquet, CSV, gzipped CSV, TSV, NDJSON, Arrow, and SQLite
      const pq = await file(conn, parquetPath);
      assert.deepEqual(pq.info().fields.map((f) => f.name), ["id", "symbol", "account_id", "price", "qty"]);

      const csvFrame = await file(conn, csvPath);
      const csvGzFrame = await file(conn, csvGzPath);
      const tsvFrame = await file(conn, tsvPath);
      const ndjsonFrame = await file(conn, ndjsonPath);
      const arrowFrame = await file(conn, arrowPath);
      const sqlFrame = await sqlite(conn, sqlitePath, "accounts");

      // Verify every format collects cleanly with exact row counts
      assert.equal((await pq.collect()).numRows, 4);
      assert.equal((await csvFrame.collect()).numRows, 4);
      assert.equal((await csvGzFrame.collect()).numRows, 4);
      assert.equal((await tsvFrame.collect()).numRows, 3);
      assert.equal((await ndjsonFrame.collect()).numRows, 3);
      assert.equal((await arrowFrame.collect()).numRows, 4);
      assert.equal((await sqlFrame.collect()).numRows, 3);

      // 3. Federated cross-file join in ONE ClickHouse SELECT: Parquet + TSV + SQLite!
      const joined = await pq
        .leftJoin(tsvFrame, { on: "symbol" })
        .leftJoin(sqlFrame, { on: "account_id" })
        .filter((r) => r.price!.gt(180))
        .groupBy("desk")
        .agg((r) => ({
          trades: count(),
          notional: r.price!.mul(r.qty!).sum(),
        }))
        .sortBy("desk")
        .collect();
      assert.deepEqual(
        [...joined.rows()].map((row) => ({ desk: row["desk"], trades: row["trades"], notional: Number(row["notional"]) })),
        [
          { desk: "Equities", trades: 2n, notional: 56550 },
          { desk: "Tech", trades: 1n, notional: 21000 },
        ],
      );

      // 4. Explicit static schema spec works with zero DESCRIBE round-trip
      const typedCsv = await file(conn, csvPath, {
        columns: { id: t.Int64, symbol: t.String, account_id: t.Int64, price: t.Float64, qty: t.Int64 },
      });
      const highCount = await typedCsv.filter((r) => r.price.ge(190)).agg(() => ({ n: count() })).scalar();
      assert.equal(highCount, 2n);

      // 5. Discovery terminals (values + describe) and Arrow export work on file sources
      const vals = await pq.values("symbol", { limit: 10 });
      assert.equal(vals.values.length, 3);
      const prof = await pq.describe({ columns: ["price", "symbol"] });
      assert.equal(prof.rows, 4n);
      assert.equal(prof.columns.length, 2);
      assert.ok((await pq.toArrow()).byteLength > 0);

      // 6. snapshotFromSource -> typesOf() emits valid .d.ts autocomplete catalog directly from Parquet
      const snap = await snapshotFromSource(conn, fileExpr(parquetPath), { table: "trades" });
      assert.equal(snap.tables.length, 1);
      assert.equal(snap.tables[0]!.columns.length, 5);
      const dts = typesOf(snap, "LocalTrades", "@chdf/chdf", { docs: true });
      assert.match(dts, /export type LocalTrades = \{/);
      assert.match(dts, /readonly symbol:/);
    } finally {
      await conn.disconnect();
    }

    // 7. CLI integration: doctor --local, info --file, describe --file, pull --file --types
    const runCaptured = async (argv: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runCli(argv, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const docCli = await runCaptured(["doctor", "--local"]);
    assert.equal(docCli.code, 0, docCli.stderr);
    assert.match(docCli.stdout, /ClickHouse/);

    const infoCli = await runCaptured(["info", "--file", parquetPath]);
    assert.equal(infoCli.code, 0, infoCli.stderr);
    assert.match(infoCli.stdout, /symbol/);
    assert.match(infoCli.stdout, /price/);

    const descCli = await runCaptured(["describe", "--file", csvPath, "--columns", "price,symbol"]);
    assert.equal(descCli.code, 0, descCli.stderr);
    assert.match(descCli.stdout, /price/);

    const outJson = join(dir, "local-catalog.json");
    const outDts = join(dir, "local-catalog.d.ts");
    const pullCli = await runCaptured(["pull", "--file", parquetPath, "--out", outJson, "--types", outDts]);
    assert.equal(pullCli.code, 0, pullCli.stderr);
    assert.match(readFileSync(outDts, "utf8"), /readonly symbol:/);

    const sqliteInfoCli = await runCaptured(["info", "--file", sqlitePath, "--sqlite-table", "accounts"]);
    assert.equal(sqliteInfoCli.code, 0, sqliteInfoCli.stderr);
    assert.match(sqliteInfoCli.stdout, /desk/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision 0120, L8 (#417) [fixture]: urlExpr/s3Expr preserve structure & compression on extensionless URLs, disconnect() closes persistent chdb sessions, concurrent :memory: queries serialize, and non-Node runtimes fail with E-CAPABILITY", async () => {
  // 1. Extensionless urlExpr & s3Expr emit 'auto' format when structure or compression is provided
  assert.equal(
    urlExpr("https://example.com/export", { structure: "id Int64, name String" }).sql,
    "url('https://example.com/export', 'auto', 'id Int64, name String')",
  );
  assert.equal(
    urlExpr("https://example.com/export", { compression: "gzip" }).sql,
    "url('https://example.com/export', 'auto', 'auto', 'gzip')",
  );
  assert.equal(
    urlExpr("https://example.com/export", { structure: "id Int64", compression: "zstd" }).sql,
    "url('https://example.com/export', 'auto', 'id Int64', 'zstd')",
  );
  assert.equal(
    s3Expr({ url: "https://s3.example/export", nosign: true, structure: "id Int64", compression: "gzip" }).sql,
    "s3('https://s3.example/export', NOSIGN, 'auto', 'id Int64', 'gzip')",
  );
  assert.equal(
    s3Expr({ url: "https://s3.example/export", compression: "zstd" }).sql,
    "s3('https://s3.example/export', 'auto', 'auto', 'zstd')",
  );

  // 2. conn.disconnect() calls transport.close() -> session.cleanup() for persistent connectLocal({ path })
  let cleanupCount = 0;
  const encStr = (s: string): number[] => {
    const b = [...new TextEncoder().encode(s)];
    return [b.length, ...b];
  };
  const probeBytes = new Uint8Array([
    3, // 3 columns
    ...encStr("server_version"), ...encStr("server_timezone"), ...encStr("settings_list"),
    ...encStr("String"), ...encStr("String"), ...encStr("Array(Tuple(String, String, UInt8))"),
    ...encStr("26.8.1.1"), ...encStr("UTC"), 0, // 0 settings
  ]);
  const trackingMod = {
    Session: class {
      query() {
        return "";
      }
      async queryAsync() {
        return { bytes: () => probeBytes, elapsed: 0.001, rowsRead: 1, bytesRead: probeBytes.byteLength };
      }
      async queryBindAsync() {
        return { bytes: () => probeBytes, elapsed: 0.001, rowsRead: 1, bytesRead: probeBytes.byteLength };
      }
      cleanup() {
        cleanupCount++;
      }
    },
  };
  const { versionOf } = await import("../src/catalog.ts");
  const persistentConn = await connectLocal({
    path: "/tmp/unused-mock-path",
    chdbModule: trackingMod,
    snapshot: {
      snapshotVersion: "0.5",
      catalogVersion: versionOf([]),
      serverVersion: "26.8.1.1",
      pulledAt: "2026-01-01T00:00:00Z",
      tables: [],
      dictionaries: [],
    },
  });
  assert.equal(cleanupCount, 0);
  await persistentConn.disconnect();
  assert.equal(cleanupCount, 1, "conn.disconnect() must close chdb transport and call session.cleanup()");

  // 3. Concurrent queries across two shared :memory: transports serialize cleanly through sharedMemoryChain
  const t1 = createChdbTransport();
  const t2 = createChdbTransport();
  try {
    const [p1, p2] = await Promise.all([t1.probe(), t2.probe()]);
    assert.equal(p1.capabilities.serverVersion, p2.capabilities.serverVersion);
  } finally {
    await Promise.all([t1.close(), t2.close()]);
  }

  // 4. Non-Node runtime detection in loadChdb() fails with clear E-CAPABILITY message
  const origDesc = Object.getOwnPropertyDescriptor(process, "versions");
  assert.ok(origDesc);
  Object.defineProperty(process, "versions", { value: {}, configurable: true });
  try {
    const nonNodeTransport = createChdbTransport();
    await assert.rejects(
      () => nonNodeTransport.probe(),
      (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY" && /Node\.js native bindings/i.test(err.message),
    );
  } finally {
    Object.defineProperty(process, "versions", origDesc);
  }
});

test("L8 [fixture]: Wave G2 chDB async parameterized exec(), multi-chunk Arrow streaming, and sources namedCollection advisories (§12.6)", async () => {
  // 1. Sources emit clear namedCollection advisories when inline credentials are used, and omit them for namedCollection / nosign / non-secret headers.
  assert.match(
    s3Expr({ url: "https://s3.example/a.parquet", accessKeyId: "AK", secretAccessKey: "SK" }).advisory ?? "",
    /namedCollection/,
  );
  assert.equal(
    s3Expr({ namedCollection: "lake_creds", url: "https://s3.example/a.parquet" }).advisory,
    undefined,
  );
  assert.equal(
    s3Expr({ url: "https://s3.example/pub.parquet", nosign: true }).advisory,
    undefined,
  );
  assert.match(
    postgresExpr({ host: "127.0.0.1:5432", database: "app", table: "t", user: "u", password: "pw" }).advisory ?? "",
    /namedCollection/,
  );
  assert.equal(postgresExpr({ namedCollection: "pg_prod", table: "t" }).advisory, undefined);
  assert.match(
    mysqlExpr({ host: "127.0.0.1:3306", database: "app", table: "t", user: "u", password: "pw" }).advisory ?? "",
    /namedCollection/,
  );
  assert.equal(mysqlExpr({ namedCollection: "my_prod", table: "t" }).advisory, undefined);
  assert.match(
    icebergExpr({ url: "https://s3.example/ice", accessKeyId: "AK", secretAccessKey: "SK" }).advisory ?? "",
    /namedCollection/,
  );
  assert.match(
    deltaLakeExpr({ url: "https://s3.example/delta", accessKeyId: "AK", secretAccessKey: "SK" }).advisory ?? "",
    /namedCollection/,
  );
  assert.match(
    urlExpr("https://example.com/a.parquet", { headers: { Authorization: "Bearer sec" } }).advisory ?? "",
    /namedCollection/,
  );
  assert.equal(urlExpr("https://example.com/a.parquet", { headers: { Accept: "application/octet-stream" } }).advisory, undefined);

  // 2. Embedded chDB async parameterized exec() binds hostile strings/bigints/arrays without interpolation, and rejects invalid param keys.
  const tr = createChdbTransport();
  try {
    await tr.exec("CREATE DATABASE IF NOT EXISTS g2_db");
    await tr.exec("DROP TABLE IF EXISTS g2_db.items");
    await tr.exec(
      "CREATE TABLE g2_db.items (id UInt64, label String, tags Array(String)) ENGINE = MergeTree ORDER BY id",
    );
    const hostile = "o'hare'); DROP TABLE g2_db.items; --";
    await tr.exec(
      "INSERT INTO g2_db.items VALUES ({id:UInt64}, {label:String}, {tags:Array(String)})",
      { id: 9007199254740995n, label: hostile, tags: ["alpha", "o'beta"] },
    );
    await assert.rejects(
      () => tr.exec("SELECT 1", { "bad;name": "x" }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM",
    );

    // Verify parameterized insert + incremental multi-chunk Arrow streaming (150k rows) & early break cancellation.
    const conn = await connectLocal({ databases: ["g2_db", "system"] });
    try {
      const readBack = await conn.db.g2_db!.items!.collect();
      assert.equal(readBack.numRows, 1);
      assert.equal(readBack.col("id").get(0), 9007199254740995n);
      assert.equal(readBack.col("label").get(0), "o'hare'); DROP TABLE g2_db.items; --");

      const nums = conn.db.system!.numbers!.limit(150_000).select("number");
      let batches = 0;
      let totalRows = 0;
      for await (const batch of nums.stream()) {
        batches++;
        totalRows += batch.numRows;
      }
      assert.ok(batches >= 2, `expected multi-chunk chdb streaming (>=2 batches), got ${batches}`);
      assert.equal(totalRows, 150_000);

      // Early break cancels stream cleanly and releases session lock for subsequent queries.
      let earlyBatches = 0;
      for await (const _batch of nums.stream()) {
        earlyBatches++;
        break;
      }
      assert.equal(earlyBatches, 1);
      const after = await conn.db.system!.numbers!.limit(3).collect();
      assert.equal(after.numRows, 3);
    } finally {
      await conn.disconnect();
    }
    await tr.exec("DROP DATABASE IF EXISTS g2_db");
  } finally {
    await tr.close();
  }
});

test("L5, L8, L10 [fixture]: connectLocal().exec(), isolated :memory: sessions, widened settings, and non-masking cleanup (#534)", async () => {
  // 1. Two concurrent :memory: connectLocal() instances stay isolated on default database, tables, and settings.
  const c1 = await connectLocal({
    settings: { max_result_rows: 10, max_threads: 1, allow_experimental_analyzer: true },
  });
  const c2 = await connectLocal({
    settings: { max_result_rows: 5 },
  });
  try {
    await c1.exec("CREATE TABLE iso_tbl (id UInt32, label String) ENGINE = Memory");
    await c1.exec("INSERT INTO iso_tbl SELECT {id:UInt32}, {label:String}", { id: 7, label: "seven" });
    await c1.exec("INSERT INTO iso_tbl SELECT {id:UInt32}, {label:String}", { id: 8, label: "eight" });

    // Table created in c1 is visible in c1 via query(), and invisible in c2's default database!
    const c1Row = await c1.query(sql`SELECT id, label FROM iso_tbl WHERE id = 7`).one();
    assert.deepEqual(c1Row, { id: 7, label: "seven" });

    const c2Tables = await c2.query(sql`SELECT count() AS cnt FROM system.tables WHERE database = currentDatabase() AND name = 'iso_tbl'`).scalar();
    assert.equal(Number(c2Tables), 0);

    // c2 can create its own same-named table with different schema without collision.
    await c2.exec("CREATE TABLE iso_tbl (k String) ENGINE = Memory");
    await c2.exec("INSERT INTO iso_tbl SELECT {k:String}", { k: "isolated" });
    assert.equal(await c2.query(sql`SELECT k FROM iso_tbl`).scalar("k", { strict: true }), "isolated");
    assert.equal(Number(await c1.query(sql`SELECT count() AS cnt FROM iso_tbl`).scalar()), 2);

    // annotate() and observe() preserve .exec() on LocalConnection.
    const annotated = c1.annotate([]);
    assert.equal(typeof annotated.exec, "function");
    await annotated.exec("INSERT INTO iso_tbl SELECT {id:UInt32}, {label:String}", { id: 9, label: "nine" });
    assert.equal(Number(await c1.query(sql`SELECT count() AS cnt FROM iso_tbl`).scalar()), 3);

    const observed = await annotated.observe([]);
    assert.equal(typeof observed.exec, "function");
    await observed.exec("INSERT INTO iso_tbl SELECT {id:UInt32}, {label:String}", { id: 10, label: "ten" });
    assert.equal(Number(await c1.query(sql`SELECT count() AS cnt FROM iso_tbl`).scalar()), 4);
  } finally {
    await c1.disconnect();
    await c2.disconnect();
  }

  // After c1/c2 disconnect, exec() rejects cleanly and a fresh sequential connectLocal() starts clean.
  await assert.rejects(
    () => c1.exec("SELECT 1"),
    (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE",
  );
  const c3 = await connectLocal();
  try {
    const leaked = await c3.query(sql`SELECT count() AS cnt FROM system.tables WHERE database = currentDatabase() AND name = 'iso_tbl'`).scalar();
    assert.equal(Number(leaked), 0);
  } finally {
    await c3.disconnect();
  }

  // 2. Explicit database option in connectLocal() creates/uses that database.
  const hostTr = createChdbTransport();
  try {
    await hostTr.exec("CREATE DATABASE IF NOT EXISTS chdb_opt_534");
    const dbConn = await connectLocal({ database: "chdb_opt_534", settings: { max_threads: 1 } });
    try {
      const curDb = await dbConn.query(sql`SELECT currentDatabase() AS db`).scalar("db", { strict: true });
      assert.equal(curDb, "chdb_opt_534");
    } finally {
      await dbConn.disconnect();
    }
    await hostTr.exec("DROP DATABASE IF EXISTS chdb_opt_534");
  } finally {
    await hostTr.close();
  }

  // 3. Cleanup SET ... = DEFAULT failure in finally never masks the upstream query error!
  let failSetDefault = false;
  const maskingMockMod = {
    Session: class MockSession {
      query(sqlText: string): string {
        if (sqlText.startsWith("SET ") && sqlText.includes("= DEFAULT") && failSetDefault) {
          throw new Error("cleanup SET DEFAULT crashed");
        }
        return "";
      }
      queryAsync(sqlText: string): Promise<{ bytes(): Uint8Array; readonly elapsed: number; readonly rowsRead: number; readonly bytesRead: number }> {
        if (sqlText.includes("boom_query")) {
          failSetDefault = true;
          return Promise.reject(new Error("Code: 47. DB::Exception: UNKNOWN_IDENTIFIER boom_query"));
        }
        return Promise.resolve({ bytes: () => new Uint8Array(0), elapsed: 0, rowsRead: 0, bytesRead: 0 });
      }
      queryBindAsync(): Promise<{ bytes(): Uint8Array; readonly elapsed: number; readonly rowsRead: number; readonly bytesRead: number }> {
        return Promise.resolve({ bytes: () => new Uint8Array(0), elapsed: 0, rowsRead: 0, bytesRead: 0 });
      }
      cleanup(): void {}
    },
  };
  const maskTr = createChdbTransport({
    path: "/tmp/unused-mask-534",
    settings: { max_threads: 2 },
    chdbModule: maskingMockMod,
  });
  await assert.rejects(
    () =>
      maskTr.execute({
        query: {
          sql: "SELECT boom_query",
          params: [],
          unbound: [],
          map: [],
          codec: "row_binary",
          settings: [["max_rows_to_read", "10"]],
        } as never,
        queryId: "mask-test-1",
        small: true,
      }),
    (e: unknown) => e instanceof ChdfError && /UNKNOWN_IDENTIFIER boom_query|boom_query/i.test(e.message) && !/cleanup SET DEFAULT/.test(e.message),
  );
  await assert.rejects(
    () => maskTr.exec("SELECT boom_query"),
    (e: unknown) => e instanceof ChdfError && /boom_query/.test(e.message) && !/cleanup SET DEFAULT/.test(e.message),
  );
  await maskTr.close();
});

test("L8, L10 [fixture]: (decision 0185, #579) symmetric offline source overloads and LocalConnection.file/s3/sqlite convenience helpers", async () => {
  // 1. Offline 1-arg/2-arg overloads return pure synchronous Frames (not Promises, L10) across all sources
  const fOff = file("/data/trades.parquet", { columns: { id: t.UInt64, price: t.Float64 } });
  const uOff = url("https://example.com/events.csv.gz", { columns: { id: t.UInt64, event: t.String } });
  const sqOff = sqlite("/data/app.db", "users", { columns: { id: t.UInt64, name: t.String } });
  const pgOff = postgres({ namedCollection: "pg_prod", table: "orders", schema: "billing", columns: { id: t.UInt64, total: t.Float64 } });
  const myOff = mysql({ namedCollection: "mysql_prod", table: "events", columns: { id: t.UInt64, kind: t.String } });
  const icOff = iceberg({ namedCollection: "lake_iceberg", columns: { id: t.UInt64, ts: t.DateTime("UTC") } });
  const dlOff = deltaLake({ namedCollection: "lake_delta", columns: { id: t.UInt64, score: t.Float64 } });
  const s3Off = s3("https://bucket.s3.amazonaws.com/data.parquet", { auth: { kind: "nosign" }, columns: { id: t.UInt64 } });

  for (const frame of [fOff, uOff, sqOff, pgOff, myOff, icOff, dlOff, s3Off]) {
    assert.equal(typeof (frame as unknown as PromiseLike<unknown>).then, "undefined", "offline source helper must be synchronous (L10)");
  }
  assert.match(fOff.filter((r) => r.price.gt(5)).sql().sql, /FROM file\('\/data\/trades\.parquet', 'Parquet'\)/);
  assert.match(uOff.sql().sql, /FROM url\('https:\/\/example\.com\/events\.csv\.gz', 'CSVWithNames', 'auto', 'gzip'\)/);
  assert.match(sqOff.sql().sql, /FROM sqlite\('\/data\/app\.db', 'users'\)/);
  assert.match(pgOff.sql().sql, /FROM postgresql\(pg_prod, table = 'orders', schema = 'billing'\)/);
  assert.match(myOff.sql().sql, /FROM mysql\(mysql_prod, table = 'events'\)/);
  assert.match(icOff.sql().sql, /FROM iceberg\(lake_iceberg\)/);
  assert.match(dlOff.sql().sql, /FROM deltaLake\(lake_delta\)/);
  assert.match(s3Off.sql().sql, /FROM s3\('https:\/\/bucket\.s3\.amazonaws\.com\/data\.parquet', NOSIGN, 'Parquet'\)/);

  // Offline cross-source join compiles cleanly with zero connection
  const joinedSql = fOff.join(sqOff, { on: "id" }).select("id", "name", "price").sql().sql;
  assert.match(joinedSql, /file\('\/data\/trades\.parquet'/);
  assert.match(joinedSql, /sqlite\('\/data\/app\.db', 'users'\)/);

  // 2. LocalConnection.file(), .s3(), and .sqlite() end-to-end against embedded chdb
  const dir = mkdtempSync(join(tmpdir(), "chdf-local-helpers-"));
  try {
    const csvPath = join(dir, "trades.csv");
    const sqlitePath = join(dir, "accounts.db");
    writeFileSync(csvPath, "id,account_id,amount\n1,10,120.5\n2,20,80.0\n3,10,29.5\n", "utf8");
    execFileSync("python3", [
      "-c",
      `import sqlite3, sys; con = sqlite3.connect(sys.argv[1]); cur = con.cursor(); cur.execute("CREATE TABLE accounts (account_id INTEGER PRIMARY KEY, desk TEXT)"); cur.executemany("INSERT INTO accounts VALUES (?, ?)", [(10, "Equities"), (20, "Tech")]); con.commit(); con.close()`,
      sqlitePath,
    ]);

    const ch = await connectLocal();
    try {
      const trades = await ch.file(csvPath);
      const accounts = await ch.sqlite(sqlitePath, "accounts");
      const byDesk = await trades
        .join(accounts, { on: "account_id" })
        .groupBy("desk")
        .agg((r) => ({ total: r.amount!.sum(), n: count() }))
        .sortBy("desk")
        .collect();
      assert.deepEqual(
        [...byDesk.rows()].map((r) => ({ ...r })),
        [
          { desk: "Equities", total: 150, n: 2n },
          { desk: "Tech", total: 80, n: 1n },
        ],
      );

      // ch.s3() with URL shorthand + explicit columns attaches without network DESCRIBE
      const s3Frame = await ch.s3("https://bucket.s3.amazonaws.com/events.parquet", {
        auth: { kind: "nosign" },
        columns: { id: t.UInt64, amount: t.Float64 },
      });
      assert.match(s3Frame.sql().sql, /FROM s3\('https:\/\/bucket\.s3\.amazonaws\.com\/events\.parquet', NOSIGN, 'Parquet'\)/);

      // Helpers are preserved through annotate()
      const annotated = ch.annotate([]);
      assert.equal(typeof annotated.file, "function");
      assert.equal(typeof annotated.s3, "function");
      assert.equal(typeof annotated.sqlite, "function");
      const tradesAnnotated = await annotated.file(csvPath, { columns: { id: t.Int64, account_id: t.Int64, amount: t.Float64 } });
      assert.equal(await tradesAnnotated.agg(() => ({ n: count() })).scalar(), 3n);
    } finally {
      await ch.disconnect();
    }

    // Disconnected LocalConnection rejects .file(), .s3(), and .sqlite() with E-OFFLINE
    await assert.rejects(
      () => ch.file(csvPath),
      (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE",
    );
    await assert.rejects(
      () => ch.s3("https://bucket.s3.amazonaws.com/a.parquet", { columns: { id: t.UInt64 } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE",
    );
    await assert.rejects(
      () => ch.sqlite(sqlitePath, "accounts"),
      (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2, L8, L10 [fixture]: connectLocal(path) shorthand, Symbol.asyncDispose, LocalConnection.refresh(), and LocalConnection.loadTable() (#575, decision 0186)", async () => {
  // 1. ChdbTransport[Symbol.asyncDispose]() closes the transport cleanly.
  const tr = createChdbTransport();
  await tr.exec("CREATE TABLE tmp_dispose_probe (id Int32) ENGINE = Memory");
  await tr[Symbol.asyncDispose]();
  await assert.rejects(
    () => tr.exec("SELECT 1"),
    (e: unknown) => e instanceof ChdfError && e.code === "E-CAPABILITY",
  );

  // 2. connectLocal(":memory:") shorthand + refresh() + loadTable() + Symbol.asyncDispose
  const conn = await connectLocal(":memory:");
  try {
    const verBefore = conn.catalogVersion;
    assert.equal(Object.getPrototypeOf(conn.db), null);
    assert.equal(Object.isFrozen(conn.db), true);
    assert.equal(conn.info().tables.some((tb) => tb.table === "raw_events"), false);

    // exec() creates a table; before refresh() it is not in conn.db; after refresh() it is live and L2-frozen!
    await conn.exec("CREATE TABLE raw_events (id Int32, label String) ENGINE = Memory");
    await conn.exec("INSERT INTO raw_events VALUES (1, 'a'), (2, 'b')");
    assert.equal(conn.info().tables.some((tb) => tb.table === "raw_events"), false);

    await conn.refresh();
    const dbName = Object.keys(conn.db)[0]!;
    assert.ok(dbName, "expected database key in conn.db after refresh()");
    assert.notEqual(conn.catalogVersion, verBefore);
    assert.equal(Object.getPrototypeOf(conn.db), null);
    assert.equal(Object.isFrozen(conn.db), true);
    assert.equal("raw_events" in (conn.db as Record<string, Record<string, unknown>>)[dbName]!, true);
    assert.equal(conn.info().tables.some((tb) => tb.table === "raw_events"), true);
    const rawFrame = (conn.db as unknown as Record<string, Record<string, import("../spec/contracts.ts").AnyFrame>>)[dbName]!["raw_events"]!;
    assert.equal(await rawFrame.count(), 2n);

    // Dropping a table + refresh() removes it from conn.db
    await conn.exec("DROP TABLE raw_events");
    await conn.refresh();
    const afterDropDb = (conn.db as Record<string, Record<string, unknown>>)[dbName];
    assert.equal(afterDropDb !== undefined && "raw_events" in afterDropDb, false);
    assert.equal(conn.info().tables.some((tb) => tb.table === "raw_events"), false);

    // 3. loadTable() from JS rows with inferred schema
    const tradesFrame = await conn.loadTable("trades", [
      { id: 1, sym: "AAPL", px: 185.5, active: true, note: "open" },
      { id: 2, sym: "MSFT", px: 420.0, active: false, note: null },
    ]);
    assert.equal(await tradesFrame.exists(), true);
    assert.equal(await tradesFrame.count(), 2n);
    const loadedRows = (await tradesFrame.sortBy("id").collect()).toObjects();
    assert.deepEqual(loadedRows, [
      { id: 1, sym: "AAPL", px: 185.5, active: true, note: "open" },
      { id: 2, sym: "MSFT", px: 420.0, active: false, note: null },
    ]);
    // Also exposed via conn.db after automatic refresh()
    assert.equal("trades" in (conn.db as Record<string, Record<string, unknown>>)[dbName]!, true);

    // replace: false rejects existing table; replace: true replaces it
    await assert.rejects(
      () => conn.loadTable("trades", [{ id: 9, sym: "X", px: 1.0, active: true, note: null }], { replace: false }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-SERVER",
    );
    // Bad row fails BEFORE dropping existing table!
    await assert.rejects(
      () => conn.loadTable("trades", [{ id: "not-an-int" as never }], { columns: { id: t.Int32 }, replace: true }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    assert.equal(await tradesFrame.count(), 2n, "failed loadTable() must not drop existing table");

    const replaced = await conn.loadTable(
      "trades",
      [{ id: 10, sym: "NVDA", px: 900.0, active: true, note: "replaced" }],
      { replace: true },
    );
    assert.equal(await replaced.count(), 1n);

    // 4. loadTable() from a fetched/in-memory Table with exact Decimal/Date/DateTime64/Nullable/Array/Map & hostile strings (L8)
    const srcTbl = fromRows(
      [
        {
          id: 1n,
          amt: "123.45",
          day: "2025-06-15",
          ts: "2025-06-15T12:34:56.789Z",
          txt: "O'Brien'; DROP TABLE trades; --\n\t\\",
          tags: ["alpha", "beta"],
          opt: null,
        },
        {
          id: 2n,
          amt: "-0.50",
          day: "2025-06-16",
          ts: "2025-06-16T00:00:00.000Z",
          txt: "plain",
          tags: [],
          opt: "present",
        },
      ],
      {
        columns: {
          id: t.Int64,
          amt: t.Decimal(18, 2),
          day: t.Date32,
          ts: t.DateTime64(3, "UTC"),
          txt: t.String,
          tags: t.Array(t.String),
          opt: t.Nullable(t.String),
        },
      },
    );
    const hostileName = "dx`575; DROP TABLE trades";
    const copiedFrame = await conn.loadTable(hostileName, srcTbl);
    const roundTripped = await copiedFrame.sortBy("id").collect();
    assert.equal(roundTripped.numRows, 2);
    assert.equal(roundTripped.first()!.id, 1n);
    assert.equal(String(roundTripped.first()!.amt), "123.45");
    assert.equal(String(roundTripped.first()!.day), "2025-06-15");
    assert.equal(String(roundTripped.first()!.ts), "2025-06-15T12:34:56.789Z");
    assert.equal(roundTripped.first()!.txt, "O'Brien'; DROP TABLE trades; --\n\t\\");
    assert.deepEqual(roundTripped.first()!.tags, ["alpha", "beta"]);
    assert.equal(roundTripped.first()!.opt, null);
    // Original trades table was NOT touched by SQL injection attempts in table name or string values!
    assert.equal(await replaced.count(), 1n);

    // 5. Batching (>1000 rows) inserts every row cleanly
    const manyRows = Array.from({ length: 1250 }, (_, i) => ({ idx: i, tag: `row_${i}` }));
    const bigFrame = await conn.loadTable("many_rows", manyRows);
    assert.equal(await bigFrame.count(), 1250n);
    assert.equal((await bigFrame.filter((r) => r.idx.eq(1249)).one()).tag, "row_1249");

    // Empty rows with explicit columns creates empty table
    const emptyLoaded = await conn.loadTable("empty_tbl", [], { columns: { k: t.Int32, v: t.String } });
    assert.equal(await emptyLoaded.exists(), false);
    assert.equal(await emptyLoaded.count(), 0n);
  } finally {
    await conn[Symbol.asyncDispose]();
  }
  await assert.rejects(() => conn.refresh(), (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE");

  // 6. Persistent path shorthand connectLocal(dir) persists across sessions
  const persistDir = mkdtempSync(join(tmpdir(), "chdf-local-shorthand-"));
  try {
    const cWrite = await connectLocal(persistDir);
    await cWrite.exec("CREATE TABLE persisted_t (n Int32) ENGINE = MergeTree ORDER BY n");
    await cWrite.exec("INSERT INTO persisted_t VALUES (7), (11)");
    await cWrite[Symbol.asyncDispose]();

    const cRead = await connectLocal(persistDir);
    try {
      const db0 = Object.keys(cRead.db)[0]!;
      const f = (cRead.db as unknown as Record<string, Record<string, import("../spec/contracts.ts").AnyFrame>>)[db0]!["persisted_t"]!;
      assert.equal(await f.count(), 2n);
    } finally {
      await cRead[Symbol.asyncDispose]();
    }
  } finally {
    rmSync(persistDir, { recursive: true, force: true });
  }
});

test("L2, L8, L10 [fixture]: (#618) connectLocal ensures requested databases, loadTable targets configured DB, and refresh/loadTable preserve cache, observations, persistentCache, and now", async () => {
  // 1. connectLocal({ database }) auto-creates non-existent database (including L8 backtick-containing names)
  const dbConn = await connectLocal({ database: "analytics_618" });
  try {
    assert.equal(
      await dbConn.query(sql`SELECT currentDatabase() AS db`).scalar("db", { strict: true }),
      "analytics_618",
    );
    const loaded = await dbConn.loadTable("events", [
      { id: 1, tag: "a" },
      { id: 2, tag: "b" },
    ]);
    assert.equal(await loaded.count(), 2n);
    assert.ok("analytics_618" in (dbConn.db as Record<string, unknown>));
    assert.ok("events" in (dbConn.db as Record<string, Record<string, unknown>>)["analytics_618"]!);
  } finally {
    await dbConn.disconnect();
  }

  const trickyDb = "an`alytics_618";
  const trickyConn = await connectLocal({ database: trickyDb });
  try {
    assert.equal(
      await trickyConn.query(sql`SELECT currentDatabase() AS db`).scalar("db", { strict: true }),
      trickyDb,
    );
    const loaded = await trickyConn.loadTable("items", [{ k: 42 }]);
    assert.equal(await loaded.count(), 1n);
  } finally {
    await trickyConn.disconnect();
  }

  // 2. connectLocal({ databases: ["db_a_618", "db_b_618"] }) ensures both exist and loadTable targets databases[0] (not "default")
  const dbsConn = await connectLocal({ databases: ["db_a_618", "db_b_618"] });
  try {
    const f1 = await dbsConn.loadTable("metrics", [{ id: 1, v: 10 }, { id: 2, v: 20 }]);
    assert.equal(await f1.count(), 2n);
    assert.ok("metrics" in (dbsConn.db as Record<string, Record<string, unknown>>)["db_a_618"]!);
    assert.equal("default" in (dbsConn.db as Record<string, unknown>), false);

    // Explicit loadTable({ database }) overrides databases[0]
    const f2 = await dbsConn.loadTable("staging_tbl", [{ id: 9 }], { database: "db_b_618" });
    assert.equal(await f2.count(), 1n);
    assert.ok("staging_tbl" in (dbsConn.db as Record<string, Record<string, unknown>>)["db_b_618"]!);

    // Explicit loadTable({ database }) on an uncreated database creates it cleanly
    const f3 = await dbsConn.loadTable("extra_tbl", [{ id: 7 }], { database: "on_demand_618" });
    assert.equal(await f3.count(), 1n);
  } finally {
    await dbsConn.disconnect();
  }

  // 3. When both { database } and { databases } are passed, loadTable prefers { database } over databases[0]
  const bothConn = await connectLocal({ database: "pri_618", databases: ["sec_618", "pri_618"] });
  try {
    const fPri = await bothConn.loadTable("orders", [{ id: 1 }]);
    assert.equal(await fPri.count(), 1n);
    assert.ok("orders" in (bothConn.db as Record<string, Record<string, unknown>>)["pri_618"]!);
  } finally {
    await bothConn.disconnect();
  }

  // 4. refresh() and loadTable() preserve shared conn.cache handle, persistentCache, observations, now clock, budget, and onEvent
  const seenEvents: string[] = [];
  const fixedNow = "2026-06-15T12:00:00.000Z";
  const richConn = await connectLocal({
    database: "refresh_618",
    cache: { memoryBytes: 1024 * 1024, persistent: true, identity: "test-618" },
    budget: { maxResultRows: 100 },
    onEvent: (ev: import("../spec/contracts.ts").QueryEvent) => seenEvents.push(ev.type),
    now: () => fixedNow,
  } as never);
  try {
    const savedCache = richConn.cache;
    assert.equal(savedCache.stats().persistentEnabled, true);

    await richConn.loadTable("t1", [
      { id: 1, kind: "alpha", ts: "2026-06-15T11:30:00.000Z" },
      { id: 2, kind: "beta", ts: "2026-06-15T09:00:00.000Z" },
    ], {
      columns: { id: t.Int32, kind: t.String, ts: t.DateTime64(3, "UTC") },
    });
    assert.equal(richConn.cache, savedCache, "loadTable() must preserve the exact conn.cache handle");
    assert.equal(savedCache.stats().persistentEnabled, true);

    // Custom now clock works before and after refresh() / loadTable()
    const getT1 = (c: typeof richConn) =>
      (c.db as unknown as Record<string, Record<string, import("../spec/contracts.ts").Frame>>)["refresh_618"]!["t1"]!;

    const recentBefore = await getT1(richConn).filter((r: any) => r.ts.ge(ago("1h"))).collect();
    assert.deepEqual(recentBefore.col("id").toArray(), [1]);

    // Populate cache entry and verify hit tracking on savedCache
    const c1 = await getT1(richConn).cached("5m").collect();
    assert.equal(c1.numRows, 2);
    const c2 = await getT1(richConn).cached("5m").collect();
    assert.equal(c2.meta.cache, "memory");
    assert.equal(savedCache.stats().hits, 1);
    assert.equal(savedCache.stats().entries, 1);

    // Observe t1, then load a second table t2 and call refresh()
    const observed = await richConn.observe([{ database: "refresh_618", table: "t1" }]);
    assert.equal(observed.cache, savedCache);
    assert.ok(observed.info().tables.find((tb) => tb.table === "t1")?.observedAt);

    await observed.loadTable("t2", [{ id: 10, label: "new" }]);
    assert.equal(observed.cache, savedCache, "loadTable() on observed LocalConnection must preserve savedCache");
    assert.equal(savedCache.stats().entries, 0, "loadTable() must clear stale cache entries on the shared cache");
    assert.equal(savedCache.stats().persistentEnabled, true);
    // t1 observation survives adding t2
    assert.ok(observed.info().tables.find((tb) => tb.table === "t1")?.observedAt);
    assert.equal(
      getT1(observed).info().fields.find((f) => f.name === "kind")?.domain.list?.standing,
      "observed",
    );

    // Subsequent refresh() preserves t1 observation, now clock, cache handle, and onEvent
    const eventsBefore = seenEvents.length;
    await observed.refresh();
    assert.equal(observed.cache, savedCache, "refresh() must preserve the exact conn.cache handle");
    assert.ok(observed.info().tables.find((tb) => tb.table === "t1")?.observedAt);

    const recentAfter = await getT1(observed).filter((r: any) => r.ts.ge(ago("1h"))).cached("5m").collect();
    assert.deepEqual(recentAfter.col("id").toArray(), [1], "now clock must survive refresh() and loadTable()");
    assert.ok(seenEvents.length > eventsBefore, "onEvent hook must survive refresh()");
    assert.equal(savedCache.stats().entries, 1, "post-refresh queries must populate the original savedCache");

    const recentHit = await getT1(observed).filter((r: any) => r.ts.ge(ago("1h"))).cached("5m").collect();
    assert.equal(recentHit.meta.cache, "memory");
    assert.equal(savedCache.stats().hits, 2);

    // Clearing the savedCache handle clears the active connection's cache
    savedCache.clear();
    assert.equal(observed.cache.stats().entries, 0);

    // Replacing t1 via loadTable({ replace: true }) drops stale observations for t1 and returns updated rows (not cached old data)
    await observed.loadTable("t1", [{ id: 99, kind: "gamma", ts: "2026-06-15T11:45:00.000Z" }], {
      columns: { id: t.Int32, kind: t.String, ts: t.DateTime64(3, "UTC") },
      replace: true,
    });
    assert.equal(observed.cache, savedCache);
    assert.equal(observed.info().tables.find((tb) => tb.table === "t1")?.observedAt, undefined);
    const updatedRows = await getT1(observed).filter((r: any) => r.ts.ge(ago("1h"))).collect();
    assert.deepEqual(updatedRows.col("id").toArray(), [99]);
  } finally {
    await richConn.disconnect();
  }
});

test("L8, L10 [fixture]: LocalConnection exposes r2, url, postgres, mysql, iceberg, icebergS3, and deltaLake source openers with E-OFFLINE after disconnect (#626, decision 0217)", async () => {
  const conn = await connectLocal();
  const cols = { id: t.UInt64, name: t.String } as const;
  try {
    const r2Frame = await conn.r2({
      accountId: "acct123",
      bucket: "lake",
      key: "events/*.parquet",
      auth: { kind: "nosign" },
      columns: cols,
      includeVirtualColumns: true,
    });
    assert.match(r2Frame.sql().sql, /s3\('https:\/\/acct123\.r2\.cloudflarestorage\.com\/lake\/events\/\*\.parquet', NOSIGN, 'Parquet'\)/);
    assert.ok(r2Frame.info().fields.some((f) => f.name === "_path"));

    const urlFrame = await conn.url("https://example.invalid/data.parquet", { columns: cols });
    assert.match(urlFrame.sql().sql, /url\('https:\/\/example\.invalid\/data\.parquet', 'Parquet'\)/);

    const pgFrame = await conn.postgres({ namedCollection: "pg_ro", table: "accounts", schema: "public", columns: cols });
    assert.match(pgFrame.sql().sql, /postgresql\(pg_ro, table = 'accounts', schema = 'public'\)/);

    const myFrame = await conn.mysql({ namedCollection: "my_ro", table: "orders", columns: cols });
    assert.match(myFrame.sql().sql, /mysql\(my_ro, table = 'orders'\)/);

    const iceFrame = await conn.iceberg({ namedCollection: "ice_wh", format: "Parquet", columns: cols });
    assert.match(iceFrame.sql().sql, /iceberg\(ice_wh, format = 'Parquet'\)/);

    const iceS3Frame = await conn.icebergS3({
      url: "https://bucket.s3.amazonaws.com/ice/events",
      auth: { kind: "nosign" },
      columns: cols,
    });
    assert.match(iceS3Frame.sql().sql, /icebergS3\('https:\/\/bucket\.s3\.amazonaws\.com\/ice\/events', NOSIGN\)/);

    const deltaFrame = await conn.deltaLake({ namedCollection: "delta_wh", columns: cols });
    assert.match(deltaFrame.sql().sql, /deltaLake\(delta_wh\)/);
  } finally {
    await conn.disconnect();
  }

  // All 7 new source openers must fail with E-OFFLINE after disconnect()
  for (const fn of [
    () => conn.r2({ accountId: "a", bucket: "b", key: "c.parquet", auth: { kind: "nosign" }, columns: cols }),
    () => conn.url("https://example.invalid/c.parquet", { columns: cols }),
    () => conn.postgres({ namedCollection: "pg_ro", table: "t", columns: cols }),
    () => conn.mysql({ namedCollection: "my_ro", table: "t", columns: cols }),
    () => conn.iceberg({ namedCollection: "ice_wh", columns: cols }),
    () => conn.icebergS3({ url: "https://bucket.s3.amazonaws.com/ice", auth: { kind: "nosign" }, columns: cols }),
    () => conn.deltaLake({ namedCollection: "delta_wh", columns: cols }),
  ]) {
    await assert.rejects(fn, (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE");
  }
});

test("L8, L10 [fixture]: M-03 chdb.loadTable() reads sparse rows with prototype keys via Object.hasOwn and supports named/unnamed Tuple columns (#656)", async () => {
  const conn = await connectLocal(":memory:");
  try {
    // 1. Inferred schema with sparse rows having "toString", "constructor", "valueOf", "hasOwnProperty"
    type SparseProtoRow = {
      readonly id: number;
      readonly toString?: string;
      readonly constructor?: number;
      readonly valueOf?: boolean;
      readonly hasOwnProperty?: string;
    };
    const fInferred = await conn.loadTable<SparseProtoRow>("proto_inferred", [
      { id: 1, toString: "alpha", constructor: 42, valueOf: true, hasOwnProperty: "own" },
      { id: 2 } as SparseProtoRow,
    ]);
    const tInferred = await fInferred.sortBy("id").collect();
    assert.deepEqual(tInferred.col("toString").toArray(), ["alpha", null]);
    assert.deepEqual(tInferred.col("constructor").toArray(), [42, null]);
    assert.deepEqual(tInferred.col("valueOf").toArray(), [true, null]);
    assert.deepEqual(tInferred.col("hasOwnProperty").toArray(), ["own", null]);

    // 2. Explicit schema with sparse prototype keys
    const fExplicit = await conn.loadTable(
      "proto_explicit",
      [{ id: 1 } as never, { id: 2, toString: "beta", constructor: 7 }],
      { columns: { id: t.Int32, toString: t.Nullable(t.String), constructor: t.Nullable(t.Int32) } },
    );
    const tExplicit = await fExplicit.sortBy("id").collect();
    assert.deepEqual(tExplicit.col("toString").toArray(), [null, "beta"]);
    assert.deepEqual(tExplicit.col("constructor").toArray(), [null, 7]);

    // Missing non-nullable prototype-named column fails with E-TYPE ("not Nullable")
    await assert.rejects(
      () => conn.loadTable("proto_bad", [{ id: 1 } as never], { columns: { id: t.Int32, toString: t.String } }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE" && /not Nullable/.test(e.message),
    );

    // 3. Named and unnamed tuples (including sparse nullable prototype-named tuple field)
    const fTuples = await conn.loadTable(
      "tup_loaded",
      [
        { id: 1, u: [10, "x"] as const, n: { constructor: 100, toString: "ok" } },
        { id: 2, u: [20, null] as const, n: { constructor: 200 } as unknown as { readonly constructor: number; readonly toString: string | null } },
        { id: 3, u: [30, "z"] as const, n: [300, null] as const },
      ],
      {
        columns: {
          id: t.Int32,
          u: t.Tuple(t.Int32, t.Nullable(t.String)),
          n: t.Tuple({ constructor: t.Int32, toString: t.Nullable(t.String) }),
        },
      },
    );
    const tTuples = await fTuples.sortBy("id").collect();
    assert.deepEqual(tTuples.col("u").toArray(), [[10, "x"], [20, null], [30, "z"]]);
    assert.deepEqual(tTuples.col("n").toArray(), [[100, "ok"], [200, null], [300, null]]);
  } finally {
    await conn.disconnect();
  }
});

test("L8, S8 [fixture]: (#655 H-08, H-09) live file()/url() includeVirtualColumns: true and Parquet/NDJSON Tuple struct discovery with tupleAt(), tupleField(), and outer joins", async () => {
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "chdf-655-"));
  const httpProc = spawn(
    process.execPath,
    [
      "-e",
      `const http = require("node:http");
const body = "id,label\\n1,http_a\\n2,http_b\\n";
const srv = http.createServer((_req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/csv",
    "Content-Length": String(Buffer.byteLength(body)),
    "Last-Modified": "Sun, 27 Dec 2026 00:00:00 GMT",
  });
  res.end(body);
});
srv.listen(0, "127.0.0.1", () => console.log(srv.address().port));`,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const httpPort = await new Promise<number>((resolve, reject) => {
    let buf = "";
    httpProc.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) resolve(Number(buf.slice(0, nl).trim()));
    });
    httpProc.once("error", reject);
    httpProc.once("exit", (code) => reject(new Error(`helper http server exited early (${code})`)));
  });

  try {
    const csvPath = join(dir, "orders.csv");
    const clashCsvPath = join(dir, "clash.csv");
    const pqStructPath = join(dir, "structs.parquet");
    const ndjsonStructPath = join(dir, "nested.ndjson");

    writeFileSync(csvPath, "id,amount\n1,10.5\n2,25.0\n", "utf8");
    writeFileSync(clashCsvPath, "id,_file\n1,user_col\n", "utf8");
    writeFileSync(
      ndjsonStructPath,
      [
        JSON.stringify({ id: 1, meta: { env: "prod", retries: 3 }, tags: [{ k: "tier", v: 1 }] }),
        JSON.stringify({ id: 2, meta: null, tags: [] }),
      ].join("\n") + "\n",
      "utf8",
    );

    const conn = await connectLocal();
    try {
      // Write a real Parquet file exercising named Tuple, unnamed Tuple (`1`/`2`), nested Tuple,
      // Array(Tuple), Map(String, Tuple), and hyphen/space-named Tuple (`a-b`, `c d`).
      await conn.exec(`
        INSERT INTO FUNCTION file('${pqStructPath.replace(/'/g, "\\'")}', 'Parquet')
        SELECT
          toInt64(1) AS id,
          CAST((10, 'north') AS Tuple(x Int64, region String)) AS named_pair,
          CAST((100, 'u') AS Tuple(Int64, String)) AS unnamed_pair,
          CAST(('outer', (7, 2.5)) AS Tuple(lbl String, inner Tuple(a Int32, b Float64))) AS nested_struct,
          [CAST((1, 'a') AS Tuple(k Int32, v String)), CAST((2, 'b') AS Tuple(k Int32, v String))] AS arr_tuples,
          map('m1', CAST((42, 'z') AS Tuple(score Int32, tag String))) AS map_tuples,
          CAST((9, 'dash') AS Tuple(\`a-b\` Int32, \`c d\` String)) AS special_named
      `);

      // ---- H-08: includeVirtualColumns: true on file() (auto-discovered and explicit columns) ----
      const fileVirtAuto = await file(conn, csvPath, { includeVirtualColumns: true });
      const fileVirtRows = [...(await fileVirtAuto.sortBy("id").collect()).rows()];
      assert.equal(fileVirtRows.length, 2);
      assert.equal(fileVirtRows[0]!["_file"], "orders.csv");
      assert.equal(fileVirtRows[0]!["_path"], csvPath);
      assert.ok(BigInt(fileVirtRows[0]!["_size"] as bigint) > 0n);
      assert.ok(fileVirtRows[0]!["_time"] !== null);
      assert.equal(typeof fileVirtRows[0]!["_etag"], "string");

      const fileVirtFiltered = await fileVirtAuto
        .filter((r) => r._file!.eq("orders.csv"))
        .select("id", "_file", "_size")
        .sortBy("id")
        .collect();
      assert.equal(fileVirtFiltered.numRows, 2);

      // Explicit columns + includeVirtualColumns: true via LocalConnection.file()
      const fileVirtTyped = await conn.file(csvPath, {
        columns: { id: t.Int64, amount: t.Float64 },
        includeVirtualColumns: true,
      });
      const virtAgg = await fileVirtTyped
        .groupBy("_file")
        .agg((r) => ({ rows: count(), total: r.amount.sum(), max_size: r._size.max() }))
        .one();
      assert.equal(virtAgg._file, "orders.csv");
      assert.equal(virtAgg.rows, 2n);
      assert.equal(virtAgg.total, 35.5);
      assert.ok((virtAgg.max_size ?? 0n) > 0n);

      // Column-name clash: real CSV column named `_file` is preserved without duplicate projection
      const clashFrame = await file(conn, clashCsvPath, { includeVirtualColumns: true });
      assert.ok(!clashFrame.sql().sql.includes("`_file`, `_size`"), "existing _file column must not be duplicated in inner SELECT");
      const clashRow = await clashFrame.one();
      assert.equal(clashRow["_file"], "user_col");
      assert.equal(clashRow["_path"], clashCsvPath);

      // Live url() with includeVirtualColumns: true
      const urlVirt = await url(conn, `http://127.0.0.1:${httpPort}/feed.csv`, { includeVirtualColumns: true });
      const urlRows = [...(await urlVirt.sortBy("id").collect()).rows()];
      assert.equal(urlRows.length, 2);
      assert.equal(urlRows[0]!["_file"], "feed.csv");
      assert.equal(urlRows[0]!["_path"], "/feed.csv");
      assert.ok(BigInt(urlRows[0]!["_size"] as bigint) > 0n);

      // ---- H-09: Parquet struct / Tuple discovery preserves Tuple RType instead of opaque ----
      const pqStructs = await file(conn, pqStructPath);
      const fieldType = (name: string) => pqStructs.info().fields.find((f) => f.name === name)?.typeText;
      assert.match(fieldType("named_pair") ?? "", /^Tuple\(/);
      assert.match(fieldType("unnamed_pair") ?? "", /^Tuple\(/);
      assert.match(fieldType("nested_struct") ?? "", /^Tuple\(/);
      assert.match(fieldType("arr_tuples") ?? "", /^Array\(Tuple\(/);
      assert.match(fieldType("map_tuples") ?? "", /^Map\(String, Tuple\(/);
      assert.match(fieldType("special_named") ?? "", /^Tuple\(/);

      // tupleAt() and tupleField() on named, unnamed, nested, and backtick-named Tuples + keys() on Map(String, Tuple)
      const extracted = await pqStructs
        .select((r) => ({
          id: r.id!,
          x: r.named_pair!.tupleField("x"),
          region: r.named_pair!.tupleField("region"),
          u1: r.unnamed_pair!.tupleAt(1),
          u2: r.unnamed_pair!.tupleAt(2),
          nested_a: r.nested_struct!.tupleField("inner").tupleField("a"),
          nested_b: r.nested_struct!.tupleField("inner").tupleAt(2),
          map_keys: r.map_tuples!.map.keys(),
          special_ab: r.special_named!.tupleField("a-b"),
          special_cd: r.special_named!.tupleField("c d"),
        }))
        .one();
      assert.deepEqual(
        { ...extracted },
        {
          id: 1n,
          x: 10n,
          region: "north",
          u1: 100n,
          u2: "u",
          nested_a: 7,
          nested_b: 2.5,
          map_keys: ["m1"],
          special_ab: 9,
          special_cd: "dash",
        },
      );

      // explode() on discovered Array(Tuple(k Int32, v String)) preserves Tuple fields
      const explodedArr = await pqStructs
        .explode("arr_tuples")
        .select((r) => ({
          id: r.id!,
          k: r.arr_tuples!.tupleField("k"),
          v: r.arr_tuples!.tupleField("v"),
        }))
        .sortBy("k")
        .collect();
      assert.deepEqual(
        [...explodedArr.rows()].map((row) => ({ ...row })),
        [
          { id: 1n, k: 1, v: "a" },
          { id: 1n, k: 2, v: "b" },
        ],
      );

      // Outer join (leftJoin) against discovered Parquet Tuple/Array(Tuple)/Map(String, Tuple) succeeds under S8
      const ids = await conn.loadTable("probe_ids_655", [{ id: 1n }, { id: 2n }], { columns: { id: t.Int64 } });
      const leftJoined = await ids
        .leftJoin(pqStructs, { on: "id" })
        .select((r) => ({
          id: r.id,
          x: r.named_pair!.tupleField("x"),
          u1: r.unnamed_pair!.tupleAt(1),
          nested_lbl: r.nested_struct!.tupleField("lbl"),
          special_ab: r.special_named!.tupleField("a-b"),
          arr_tuples: r.arr_tuples!,
          map_tuples: r.map_tuples!,
        }))
        .sortBy("id")
        .collect();
      assert.equal(leftJoined.numRows, 2);
      const joinRows = [...leftJoined.rows()];
      assert.equal(joinRows[0]!["x"], 10n);
      assert.equal(joinRows[0]!["u1"], 100n);
      assert.equal(joinRows[0]!["nested_lbl"], "outer");
      assert.equal(joinRows[0]!["special_ab"], 9);
      assert.equal(joinRows[1]!["x"], 0n);
      assert.equal(joinRows[1]!["u1"], 0n);
      assert.equal(joinRows[1]!["nested_lbl"], "");
      assert.equal(joinRows[1]!["special_ab"], 0);
      assert.deepEqual(joinRows[1]!["arr_tuples"], []);

      // NDJSON with Nullable(Tuple(...)) and Array(Nullable(Tuple(...)))
      const ndStructs = await file(conn, ndjsonStructPath);
      const ndRows = await ndStructs
        .select((r) => ({
          id: r.id!,
          env: r.meta!.tupleField("env"),
          retries: r.meta!.tupleAt(2),
        }))
        .sortBy("id")
        .collect();
      assert.deepEqual(
        [...ndRows.rows()].map((row) => ({ ...row })),
        [
          { id: 1n, env: "prod", retries: 3n },
          { id: 2n, env: null, retries: null },
        ],
      );

      // Outer join on NDJSON Nullable(Tuple(...)) & Array(Nullable(Tuple(...)))
      const ndJoined = await ids
        .leftJoin(ndStructs, { on: "id" })
        .select((r) => ({
          id: r.id,
          env: r.meta!.tupleField("env"),
          tags: r.tags!,
        }))
        .sortBy("id")
        .collect();
      assert.equal(ndJoined.numRows, 2);
      assert.equal([...ndJoined.rows()][0]!["env"], "prod");
    } finally {
      await conn.disconnect();
    }
  } finally {
    httpProc.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L4, L8, S15 [fixture]: connectLocal() executes query.wireSql for Variant/Point/Dynamic/JSON/nested JSON across collect/head/stream/describe/explain and binds Date params in exec() (#652)", async () => {
  const conn = await connectLocal({ database: "w1a_652_chdb" });
  try {
    await conn.exec(`CREATE TABLE items (
      id UInt32,
      doc JSON,
      docs Array(JSON),
      mp Map(String, JSON),
      tup Tuple(Int32, JSON),
      ntup Tuple(k Int32, v JSON),
      pt Point,
      vr Variant(String, Int64),
      dy Dynamic,
      ts DateTime64(3, 'UTC'),
      ts0 DateTime('UTC'),
      d Date,
      amt Decimal(10, 2)
    ) ENGINE = Memory`);

    // M-04: Date (with ms, whole seconds, pre-epoch), DateValue, InstantValue, and DecimalValue bind cleanly in exec().
    await conn.exec(
      `INSERT INTO items VALUES (1, '{"a":1,"b":"hi"}', ['{"x":1}', '{}'], map('k1', '{"m":10}'), (10, '{"t":1}'), (10, '{"t":1}'), (1.5, 2.5), CAST('hello', 'Variant(String, Int64)'), CAST('dyn1', 'Dynamic'), {ts:DateTime64(3, 'UTC')}, {ts0:DateTime('UTC')}, {d:Date}, {amt:Decimal(10, 2)})`,
      {
        ts: new Date("2026-01-15T12:34:56.789Z"),
        ts0: new Date("2026-01-15T12:34:56.000Z"),
        d: new DateValueImpl(20468),
        amt: new DecimalValueImpl(1250n, 2),
      },
    );
    await conn.exec(
      `INSERT INTO items VALUES (2, '{}', [], map(), (20, '{}'), (20, '{}'), (0.0, 0.0), CAST(toInt64(42), 'Variant(String, Int64)'), CAST(toInt64(9), 'Dynamic'), {ts:DateTime64(3, 'UTC')}, {ts0:DateTime('UTC')}, {d:Date}, {amt:Decimal(10, 2)})`,
      {
        ts: new Date("1969-12-31T23:59:59.500Z"),
        ts0: new InstantValueImpl(1768480496n, 0, "UTC"),
        d: "2026-01-16",
        amt: "-3.75",
      },
    );
    // Invalid Date rejects cleanly with E-TYPE.
    await assert.rejects(
      () => conn.exec("SELECT {ts:DateTime64(3, 'UTC')}", { ts: new Date("invalid") }),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );

    await conn.refresh();
    const f = conn.db.w1a_652_chdb!.items!.sortBy("id");

    // H-07 + H-01: ArrowStream collect, RowBinary head, and ArrowStream stream() all use wireSql with zero schemaDrift and L4 parity.
    const arrowTbl = await f.collect();
    assert.equal(arrowTbl.meta.schemaDrift, undefined);
    assert.equal(arrowTbl.numRows, 2);
    assert.equal(arrowTbl.col("doc").get(0), '{"a":1,"b":"hi"}');
    assert.equal(arrowTbl.col("doc").get(1), "{}");
    assert.deepEqual(arrowTbl.col("docs").get(0), ['{"x":1}', "{}"]);
    assert.deepEqual(arrowTbl.col("docs").get(1), []);
    assert.equal((arrowTbl.col("mp").get(0) as Map<string, string>).get("k1"), '{"m":10}');
    assert.deepEqual(arrowTbl.col("tup").get(0), [10, '{"t":1}']);
    assert.deepEqual(arrowTbl.col("ntup").get(0), [10, '{"t":1}']);
    assert.deepEqual(arrowTbl.col("pt").get(0), [1.5, 2.5]);
    assert.equal(arrowTbl.col("vr").get(0), "hello");
    assert.equal(arrowTbl.col("vr").get(1), "42");
    assert.equal(arrowTbl.col("dy").get(0), "dyn1");
    assert.equal(arrowTbl.col("dy").get(1), "9");
    assert.equal((arrowTbl.col("ts").get(0) as { toISOString(): string }).toISOString(), "2026-01-15T12:34:56.789Z");
    assert.equal((arrowTbl.col("ts").get(1) as { toISOString(): string }).toISOString(), "1969-12-31T23:59:59.500Z");
    assert.equal((arrowTbl.col("ts0").get(0) as { toISOString(): string }).toISOString(), "2026-01-15T12:34:56Z");
    assert.equal((arrowTbl.col("d").get(0) as { toISOString(): string }).toISOString(), "2026-01-15");
    assert.equal(String(arrowTbl.col("amt").get(0)), "12.50");
    assert.equal(String(arrowTbl.col("amt").get(1)), "-3.75");

    const rbTbl = await f.head(10);
    assert.equal(rbTbl.meta.schemaDrift, undefined);
    assert.deepEqual(
      rbTbl.columns.map((c) => [c.name, c.typeText]),
      arrowTbl.columns.map((c) => [c.name, c.typeText]),
    );
    assert.deepEqual(rbTbl.toObjects(), arrowTbl.toObjects());

    const streamed: Record<string, unknown>[] = [];
    for await (const batch of f.stream()) streamed.push(...batch.toObjects());
    assert.deepEqual(streamed, arrowTbl.toObjects());

    // explain(), schema(), and describe() stay intact alongside wireSql execution.
    assert.ok((await f.explain()).length > 0);
    const sch = await f.schema();
    assert.equal(sch.find((c) => c.name === "doc")?.typeText, "JSON");
    assert.equal(sch.find((c) => c.name === "vr")?.typeText, "Variant(Int64, String)");
    const prof = await f.describe();
    const docSum = prof.columns.find((c) => c.column === "doc");
    assert.equal(docSum?.typeText, "JSON");
    assert.equal(docSum?.distinct.count, 2n);
    assert.ok(docSum?.top.some((entry) => entry.value === '{"a":1,"b":"hi"}' && entry.count === "1"));

    // H-06: Nested array query params round-trip cleanly through connectLocal().
    const nRef = tableRef("w1a_652_chdb", "items", { id: t.UInt32 });
    const nested = await conn.attach(nRef)
      .filter((r) => r.id.eq(1))
      .select(() => ({
        i2: param("i2", t.Array(t.Array(t.Int32))),
        s2: param("s2", t.Array(t.Array(t.String))),
        d2: param("d2", t.Array(t.Array(t.Date))),
        i3: param("i3", t.Array(t.Array(t.Array(t.Nullable(t.Int32))))),
      }))
      .bind({
        i2: [[1, 2], [3], []],
        s2: [["a", "b'c"], ["d"]],
        d2: [["2026-01-15"], ["1970-01-01"]],
        i3: [[[1, null], []], [[3]]],
      } as unknown as Record<string, never>)
      .collect();
    assert.deepEqual(nested.col("i2").get(0), [[1, 2], [3], []]);
    assert.deepEqual(nested.col("s2").get(0), [["a", "b'c"], ["d"]]);
    assert.deepEqual((nested.col("d2").get(0) as readonly (readonly { toISOString(): string }[])[]).map((r) => r.map((d) => d.toISOString())), [["2026-01-15"], ["1970-01-01"]]);
    assert.deepEqual(nested.col("i3").get(0), [[[1, null], []], [[3]]]);
  } finally {
    await conn.disconnect();
  }
});

test("L2, L8 [fixture]: (decision 0225, #673) connectLocal() exposes conn.database and supports unqualified conn.table(\"orders\") across memory, persisted, explicit database, and multi-database modes", async () => {
  // 1. Default :memory: mode gets isolated default database and resolves unqualified conn.table("orders") after loadTable / exec + refresh / annotate.
  const memConn = await connectLocal();
  try {
    assert.ok(typeof memConn.database === "string" && /^chdf_mem_\d+$/.test(memConn.database), `unexpected memory db: ${String(memConn.database)}`);
    await memConn.loadTable("orders", [{ id: 1, sym: "AAPL" }, { id: 2, sym: "MSFT" }], { columns: { id: t.Int32, sym: t.String } });
    const fOrders = memConn.table("orders");
    assert.equal(fOrders, memConn.table(`${memConn.database}.orders`));
    assert.equal(fOrders, memConn.table(memConn.database, "orders"));
    const rows = await (await fOrders.open()).sortBy("id").collect();
    assert.deepEqual(rows.toObjects(), [{ id: 1, sym: "AAPL" }, { id: 2, sym: "MSFT" }]);

    await memConn.exec("CREATE TABLE raw_t (k String, v Int32) ENGINE = Memory");
    await memConn.exec("INSERT INTO raw_t VALUES ('x', 10)");
    await memConn.refresh();
    assert.equal(await (await memConn.table("raw_t").open()).scalar("v"), 10);

    const ann = memConn.annotate([]);
    assert.equal(ann.database, memConn.database);
    assert.equal(await (await ann.table("raw_t").open()).scalar("k"), "x");
  } finally {
    await memConn.disconnect();
  }

  // 2. Persisted file-backed directory defaults conn.database to "default".
  const persistDir = mkdtempSync(join(tmpdir(), "chdf-673-persist-"));
  try {
    const fileConn = await connectLocal(persistDir);
    try {
      assert.equal(fileConn.database, "default");
      await fileConn.loadTable("items", [{ id: 7 }], { columns: { id: t.Int32 } });
      assert.equal(await (await fileConn.table("items").open()).scalar("id"), 7);
    } finally {
      await fileConn.disconnect();
    }
  } finally {
    rmSync(persistDir, { recursive: true, force: true });
  }

  // 3. Explicit { database } option exposes that database across refresh() and annotate().
  const customConn = await connectLocal({ database: "w6b_673_custom" });
  try {
    assert.equal(customConn.database, "w6b_673_custom");
    await customConn.loadTable("metrics", [{ id: 42 }], { columns: { id: t.Int32 } });
    assert.equal(await (await customConn.table("metrics").open()).scalar("id"), 42);
    await customConn.refresh();
    assert.equal(customConn.database, "w6b_673_custom");
    assert.equal(await (await customConn.annotate([]).table("metrics").open()).scalar("id"), 42);
  } finally {
    await customConn.disconnect();
  }

  // 4. Multi-database { databases: [...] } leaves conn.database undefined and refuses unqualified conn.table() with E-NAME.
  const multiConn = await connectLocal({ databases: ["default"] });
  try {
    assert.equal(multiConn.database, undefined);
    assert.throws(
      () => multiConn.table("orders"),
      (e: unknown) => e instanceof ChdfError && e.code === "E-NAME" && /connect\(\{ database \}\)/.test(e.suggestion),
    );
  } finally {
    await multiConn.disconnect();
  }
});

test("L8, L11 [fixture]: #715 connectLocal() supports insert() (rows, Table, AsyncIterable, ArrowStream bytes, Enum/schema validation, cache invalidation) and exec(CompiledQuery | { sql, params })", async () => {
  const { encodeArrowStream } = await import("../src/arrow.ts");
  const conn = await connectLocal({ database: "w715_chdb_writes" });
  try {
    // 1. Legacy string exec() remains untouched.
    await conn.exec("CREATE TABLE orders (id Int32, side Enum8('buy' = 1, 'sell' = 2), note Nullable(String)) ENGINE = MergeTree ORDER BY id");
    await conn.exec("CREATE TABLE orders_copy (id Int32, side Enum8('buy' = 1, 'sell' = 2), note Nullable(String)) ENGINE = MergeTree ORDER BY id");
    await conn.refresh();

    // 2. Seed cache on orders.
    const ordersRef = await conn.table("orders").open();
    const copyRef = await conn.table("orders_copy").open();
    const cachedCount = ordersRef.agg((r) => ({ n: r.id!.count() })).cached("1m");
    assert.equal(String((await cachedCount.scalar("n"))), "0");
    assert.ok(conn.cache.stats().entries >= 1);

    // 3. insert() rows -> invalidates client cache!
    const r1 = await conn.insert("orders", [
      { id: 1, side: "buy", note: "first" },
      { id: 2, side: "sell", note: null },
    ]);
    assert.equal(r1.format, "json");
    assert.equal(r1.rowsWritten, 2n);
    assert.equal(conn.cache.stats().entries, 0, "insert() must evict client cache entry");
    assert.equal(String(await cachedCount.scalar("n", { settings: { use_query_cache: 0 } })), "2");

    // 4. insert() Table & ArrowStream Uint8Array & AsyncIterable
    const tbl = await ordersRef.filter((r) => r.id!.eq(1)).collect();
    await conn.insert("orders_copy", tbl);
    const arrowBytes = encodeArrowStream(tbl);
    await conn.insert("orders_copy", arrowBytes);
    async function* gen() {
      yield [{ id: 3, side: "buy", note: "streamed" }];
    }
    await conn.insert("orders_copy", gen());
    assert.equal(String(await copyRef.count()), "3");

    // 5. Validation rejections before write.
    await assert.rejects(() => conn.insert("orders", [{ id: 9, side: "bad" }] as never), (e: unknown) => e instanceof ChdfError && e.code === "E-VALUE");
    await assert.rejects(() => conn.insert("orders", [{ id: 9, side: "buy", extra: 1 }] as never), (e: unknown) => e instanceof ChdfError && e.code === "E-NAME");
    await assert.rejects(() => conn.insert("orders", [{ id: null, side: "buy" }] as never), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

    // 6. exec(CompiledQuery) from frame.insertInto() and exec({ sql, params })
    const insCompiled = ordersRef.filter((r) => r.id!.eq(2)).insertInto(copyRef);
    const execRes = await conn.exec(insCompiled);
    assert.deepEqual(execRes.invalidatedTables, ["w715_chdb_writes.orders_copy"]);
    assert.equal(String(await copyRef.count()), "4");

    await conn.exec({
      sql: "INSERT INTO `w715_chdb_writes`.`orders_copy` (`id`, `side`, `note`) VALUES ({id:Int32}, {side:String}, {note:Nullable(String)})",
      params: { id: 99, side: "sell", note: "param'd" },
    });
    assert.equal(String(await copyRef.count()), "5");
  } finally {
    await conn.exec("DROP DATABASE IF EXISTS w715_chdb_writes").catch(() => {});
    await conn.disconnect();
  }
});

test("L8 [fixture]: (#734, decision 0241) localConn.seedCatalog() creates local MergeTree tables from a Cloud/Replicated snapshot, refreshes ch.db immediately, and supports insert() + typed queries", async () => {
  const { defineTable, snapshotFromTables } = await import("../src/ddl.ts");
  const ordersDef = defineTable({
    database: "prod_seed_734",
    name: "orders",
    columns: {
      id: t.UInt32,
      sym: t.String,
      qty: t.UInt32,
      price: t.Float64,
    },
    engine: "MergeTree",
    orderBy: ["sym", "id"],
  });
  const baseSnap = snapshotFromTables([ordersDef]);
  const prodCloudSnapshot = {
    ...baseSnap,
    tables: baseSnap.tables.map((tb) => ({ ...tb, engine: "SharedReplacingMergeTree" })),
  };

  const ch = await connectLocal();
  try {
    // 1. dryRun plans DDL without mutating chdb or ch.db
    const dry = await ch.seedCatalog(prodCloudSnapshot, { dryRun: true });
    assert.equal(dry.executed, 0);
    assert.deepEqual(dry.tables, ["prod_seed_734.orders"]);
    assert.ok(dry.statements.some((s) => /ENGINE = ReplacingMergeTree/.test(s)));
    assert.equal((ch.db as Record<string, unknown>)["prod_seed_734"], undefined, "dryRun must not mutate ch.db");

    // 2. Live seedCatalog() creates local MergeTree tables and refreshes ch.db automatically
    const seeded = await ch.seedCatalog(prodCloudSnapshot);
    assert.equal(seeded.executed, 2);
    assert.deepEqual(seeded.databases, ["prod_seed_734"]);
    assert.deepEqual(seeded.tables, ["prod_seed_734.orders"]);

    const seededDb = (ch.db as Record<string, Record<string, ReturnType<typeof tableRef>>>)["prod_seed_734"];
    assert.ok(seededDb?.["orders"], "seeded table must be immediately visible on ch.db after seedCatalog()");

    // 3. Immediate insert() + typed query via ch.db without manual refresh()
    const ins = await ch.insert(seededDb["orders"]!, [
      { id: 1, sym: "AAPL", qty: 10, price: 185.5 },
      { id: 2, sym: "MSFT", qty: 20, price: 420.0 },
      { id: 3, sym: "AAPL", qty: 5, price: 190.0 },
    ]);
    assert.equal(ins.rowsWritten, 3n);

    const agg = await seededDb["orders"]!
      .groupBy("sym")
      .agg((r) => ({ trades: count(), shares: r["qty"]!.sum() }))
      .sortBy("sym")
      .collect();
    assert.deepEqual(
      [...agg.rows()].map((row) => [row["sym"], Number(row["trades"]), Number(row["shares"])]),
      [
        ["AAPL", 2, 15],
        ["MSFT", 1, 20],
      ],
    );

    // 4. targetDatabase override seeds into a custom local database and refreshes ch.db
    const devSeeded = await ch.seedCatalog(prodCloudSnapshot, { targetDatabase: "dev_seed_734" });
    assert.equal(devSeeded.executed, 2);
    assert.deepEqual(devSeeded.databases, ["dev_seed_734"]);
    assert.deepEqual(devSeeded.tables, ["dev_seed_734.orders"]);
    const devTable = (ch.db as Record<string, Record<string, unknown>>)["dev_seed_734"]?.["orders"];
    assert.ok(devTable, "targetDatabase table must appear on ch.db immediately");

    // 5. Validation errors: unknown option (sync via takes()) and invalid snapshot
    assert.throws(
      () => ch.seedCatalog(prodCloudSnapshot, { bogusOption: true } as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
    await assert.rejects(
      () => ch.seedCatalog(null as never),
      (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
    );
  } finally {
    await ch.exec("DROP DATABASE IF EXISTS prod_seed_734").catch(() => {});
    await ch.exec("DROP DATABASE IF EXISTS dev_seed_734").catch(() => {});
    await ch.disconnect();
  }

  // 6. Calling seedCatalog() after disconnect throws E-OFFLINE
  await assert.rejects(
    () => ch.seedCatalog(prodCloudSnapshot),
    (e: unknown) => e instanceof ChdfError && e.code === "E-OFFLINE",
  );
});







