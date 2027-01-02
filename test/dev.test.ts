// Tests for Wave F6 (GitHub Issue #751, ADR 0248):
// - MV deploy latency guard (`checkMvLatencyGuard`)
// - SQLMesh-style MV virtual data environments (`planMvVde`)
// - Structured `log_comment` (with boolean opt-out & PII/secret stripping) & `ops.sealedQueryStats()`
// - Local watch loop & localhost proxy (`src/dev.ts` / `chdf dev`)
// - `chdf top --sealed` and binary `chdf run --arrow` / `--format arrow`
//
// Live ClickHouse tests activate when `CHDF_ENGINE_URL` is set (verified against 26.8.51.4 & 26.12.3.7).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { walkArrowStream } from "../src/arrow.ts";
import { connectImpl as connect } from "../src/connect.ts";
import { runCli } from "../src/cli.ts";
import {
  checkMvLatencyGuard as ddlCheckMvLatencyGuard,
  executeDdlStatements,
  planMvVde as ddlPlanMvVde,
} from "../src/ddl.ts";
import { splitSqlStatements, startDevServer } from "../src/dev.ts";
import { ChdfError } from "../src/errors.ts";
import { fromArrow } from "../src/io.ts";
import { count, t, tableRef } from "../src/index.ts";
import { ops, sealedQueryStats } from "../src/packs/ops.ts";
import { checkMvLatencyGuard, planMvVde, seal, synthesizeMv } from "../src/seal.ts";
import { createSealedClient, createSealedHandler } from "../src/sealed.ts";
import { sha256Hex } from "../src/sha256.ts";

const ENGINE_URL = process.env["CHDF_ENGINE_URL"]?.trim();
const makeDb = (prefix: string): string => `${prefix}_${process.pid}_${Math.random().toString(16).slice(2, 8)}`;

// ---------------------------------------------------------------------------
// 1. MV Deploy Latency Guard (`checkMvLatencyGuard`)
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: checkMvLatencyGuard re-exports match across seal/ddl, enforces max_threads, and validates limits/SQL", async () => {
  assert.equal(checkMvLatencyGuard, ddlCheckMvLatencyGuard);
  assert.equal(planMvVde, ddlPlanMvVde);

  const seenQueries: string[] = [];
  const fakeConn = {
    async queryAsync(sql: string, opts?: { readonly format?: string }) {
      seenQueries.push(`${opts?.format ?? ""}:${sql}`);
      return JSON.stringify({ data: [{ a: 1 }, { a: 2 }] });
    },
  };

  // Override caller-supplied max_threads: 16 with guard limit maxThreads: 2 (default).
  const okRes = await checkMvLatencyGuard(
    fakeConn,
    {
      viewSelectSql: "SELECT sym, count() AS n FROM `default`.`events` GROUP BY sym;",
      targetTable: "default.events_mv",
      settings: { max_threads: 16, max_execution_time: 5 },
    },
    [{ sym: "AAPL" }, { sym: "MSFT" }],
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.maxRows, 2000);
  assert.equal(okRes.maxElapsedMs, 1000);
  assert.equal(okRes.maxThreads, 2);
  assert.equal(okRes.rowsEvaluated, 2);
  assert.deepEqual(okRes.violations, []);
  assert.match(seenQueries[0]!, /max_threads = 2/);
  assert.doesNotMatch(seenQueries[0]!, /max_threads = 16/);
  assert.match(seenQueries[0]!, /max_execution_time = 5/);

  // Violation returned non-destructively unless throwOnViolation: true.
  const tooMany = await checkMvLatencyGuard(
    fakeConn,
    { viewSelectSql: "SELECT 1 AS a" },
    [{ a: 1 }, { a: 2 }, { a: 3 }],
    { maxRows: 2 },
  );
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.rowsEvaluated, 3);
  assert.ok(tooMany.violations.some((v) => /exceeds maxRows/.test(v)));

  await assert.rejects(
    () => checkMvLatencyGuard(fakeConn, { viewSelectSql: "SELECT 1 AS a" }, [{ a: 1 }, { a: 2 }, { a: 3 }], { maxRows: 2, throwOnViolation: true }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-BUDGET",
  );

  // Elapsed latency violation via slow fake session.
  const slowConn = {
    async queryAsync() {
      await new Promise((r) => setTimeout(r, 25));
      return { data: [{ a: 1 }] };
    },
  };
  const slowRes = await checkMvLatencyGuard(slowConn, { viewSelectSql: "SELECT 1 AS a" }, "SELECT 1 AS a", { maxElapsedMs: 5 });
  assert.equal(slowRes.ok, false);
  assert.ok(slowRes.violations.some((v) => /exceeds maxElapsedMs/.test(v)));

  // MvSynthesisResult input extracts SELECT body from viewDdl.
  const src = tableRef("analytics", "ticks", { sym: t.String, price: t.Float64 });
  const mv = synthesizeMv(src.groupBy("sym").agg((r) => ({ n: count(), total: r.price.sum() })));
  const fromMv = await checkMvLatencyGuard(fakeConn, mv, [{ sym: "AAPL", price: 10 }], { maxThreads: 3 });
  assert.equal(fromMv.ok, true);
  assert.equal(fromMv.maxThreads, 3);
  assert.match(seenQueries.at(-1)!, /max_threads = 3/);
  assert.match(seenQueries.at(-1)!, /countState/);

  // Rejects multi-statement SQL, DDL, invalid/reserved settings (L8), and non-executable objects.
  await assert.rejects(
    () => checkMvLatencyGuard(fakeConn, { viewSelectSql: "DROP TABLE foo" }, []),
    (err: unknown) => err instanceof ChdfError && err.code === "E-IR",
  );
  await assert.rejects(
    () => checkMvLatencyGuard(fakeConn, { viewSelectSql: "SELECT 1; SELECT 2" }, []),
    (err: unknown) => err instanceof ChdfError && err.code === "E-IR",
  );
  await assert.rejects(
    () => checkMvLatencyGuard(fakeConn, { viewSelectSql: "SELECT 1", settings: { readonly: 0 } }, []),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  await assert.rejects(
    () => checkMvLatencyGuard({}, { viewSelectSql: "SELECT 1" }, []),
    (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
  );
});

// ---------------------------------------------------------------------------
// 2. SQLMesh-Style MV Virtual Data Environments (`planMvVde`)
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: planMvVde emits deterministic mv_<name>__<hash8> DDL, promote view, rollback, and safe cleanup SQL", () => {
  const ticks = tableRef("shop", "orders", { region: t.String, amount: t.Float64 });
  const agg = ticks.groupBy("region").agg((r) => ({ n: count(), total: r.amount.sum() }));
  const prevHash = "deadbeef12345678";
  const oldHash = "cafebabe87654321";

  const vde = planMvVde(agg, {
    name: "regional_sales",
    alias: "sales_live",
    previousHash: prevHash,
    retireHashes: [oldHash, oldHash],
  });
  const vde2 = planMvVde(agg, {
    name: "regional_sales",
    alias: "sales_live",
    previousHash: prevHash,
    retireHashes: [oldHash],
  });

  // L10 determinism: identical inputs produce byte-identical plans.
  assert.deepEqual(vde, vde2);
  assert.equal(vde.hash8, vde.hash.slice(0, 8));
  assert.equal(vde.versionedView, `mv_regional_sales__${vde.hash8}`);
  assert.equal(vde.versionedTable, `mv_regional_sales__${vde.hash8}_target`);
  assert.equal(vde.versionedReadView, `mv_regional_sales__${vde.hash8}_read`);
  assert.match(vde.tableDdl, new RegExp(`\`mv_regional_sales__${vde.hash8}_target\``));
  assert.match(vde.viewDdl, new RegExp(`\`mv_regional_sales__${vde.hash8}\``));
  assert.match(vde.readViewDdl, new RegExp(`^CREATE OR REPLACE VIEW \`shop\`\\.\`mv_regional_sales__${vde.hash8}_read\` AS\\n`));
  assert.ok(vde.readViewDdl.includes(vde.fqVersionedTable));
  assert.equal(vde.promoteSql, `CREATE OR REPLACE VIEW \`shop\`.\`sales_live\` AS\nSELECT * FROM ${vde.fqVersionedReadView}`);
  assert.ok(vde.rollbackSql);
  assert.equal(vde.rollbackSql, "CREATE OR REPLACE VIEW `shop`.`sales_live` AS\nSELECT * FROM `shop`.`mv_regional_sales__deadbeef_read`");
  assert.equal(vde.cleanupSql.length, 3);
  assert.equal(vde.cleanupSql[0], "DROP VIEW IF EXISTS `shop`.`mv_regional_sales__cafebabe_read`");
  assert.equal(vde.cleanupSql[1], "DROP VIEW IF EXISTS `shop`.`mv_regional_sales__cafebabe`");
  assert.equal(vde.cleanupSql[2], "DROP TABLE IF EXISTS `shop`.`mv_regional_sales__cafebabe_target`");
  assert.equal(vde.statements.length, 4);

  // Refuses retiring the active hash, setting previousHash === active hash, and invalid hash strings (L8).
  assert.throws(
    () => planMvVde(agg, { name: "regional_sales", retireHashes: [vde.hash8] }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-IR",
  );
  assert.throws(
    () => planMvVde(agg, { name: "regional_sales", previousHash: vde.hash }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-IR",
  );
  assert.throws(
    () => planMvVde(agg, { name: "regional_sales", previousHash: "not-a-hash; DROP" }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

// ---------------------------------------------------------------------------
// 3. Structured `log_comment` (with boolean opt-out) & `ops.sealedQueryStats()`
// ---------------------------------------------------------------------------

test("L8, L11 [fixture]: createSealedHandler tags queryId/endpoint/hash JSON by default, supports logComment: false opt-out, and strips secrets/PII", async () => {
  const f = tableRef("d", "t", { k: t.String }).select("k");
  const sealed = seal({ salesByRegion: f }, { target: "endpoints" });
  const ep = sealed.endpoints![0]!;
  const rb = Uint8Array.from([1, 1, ...Buffer.from("k"), 6, ...Buffer.from("String"), 2, ...Buffer.from("ok")]);
  const seenComments: (string | null)[] = [];

  const mockFetch = (async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    seenComments.push(u.searchParams.get("log_comment"));
    return new Response(rb, { status: 200 });
  }) as typeof globalThis.fetch;

  // Default: structured JSON with chdf, queryId, endpoint, hash.
  const hDefault = createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", fetch: mockFetch });
  const r1 = await hDefault(new Request(`https://app.invalid${ep.route}`));
  assert.equal(r1.status, 200);
  const lc1 = JSON.parse(seenComments[0]!) as Record<string, unknown>;
  assert.equal(lc1["chdf"], "sealed");
  assert.equal(lc1["queryId"], "salesByRegion");
  assert.equal(lc1["endpoint"], "salesByRegion");
  assert.equal(lc1["hash"], ep.hash);

  // logComment: false opts out cleanly.
  const hOptOut = createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", fetch: mockFetch, logComment: false });
  const r2 = await hOptOut(new Request(`https://app.invalid${ep.route}`));
  assert.equal(r2.status, 200);
  assert.equal(seenComments[1], null);

  // logComment: false preserves user-supplied endpoint.settings.log_comment.
  const customSettings = [["log_comment", "user-pinned"]] as const;
  const customHash = sha256Hex(
    JSON.stringify({ sql: ep.sql, parameters: ep.parameters, settings: customSettings }),
  );
  const customSpec = [{ ...ep, hash: customHash, route: `/q/${customHash}`, settings: customSettings }];
  const hPreserve = createSealedHandler(customSpec, { url: "https://ch.invalid", fetch: mockFetch, logComment: false });
  const r3 = await hPreserve(new Request(`https://app.invalid/q/${customHash}`));
  assert.equal(r3.status, 200);
  assert.equal(seenComments[2], "user-pinned");

  // Customizer cannot spoof queryId/chdf/endpoint/hash or leak PII/secrets.
  const hCustom = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    fetch: mockFetch,
    logComment: () => ({
      chdf: "spoof",
      queryId: "spoof",
      endpoint: "spoof",
      hash: "spoof",
      email: "user@example.com",
      ssn: "123-45-6789",
      apiKey: "secret",
      routeTag: "dash",
    }),
  });
  const r4 = await hCustom(new Request(`https://app.invalid${ep.route}`));
  assert.equal(r4.status, 200);
  const lc4 = JSON.parse(seenComments[3]!) as Record<string, unknown>;
  assert.equal(lc4["chdf"], "sealed");
  assert.equal(lc4["queryId"], "salesByRegion");
  assert.equal(lc4["endpoint"], "salesByRegion");
  assert.equal(lc4["hash"], ep.hash);
  assert.equal(lc4["email"], undefined);
  assert.equal(lc4["ssn"], undefined);
  assert.equal(lc4["apiKey"], undefined);
  assert.equal(lc4["routeTag"], "dash");

  // Invalid logComment type fails E-TYPE.
  assert.throws(
    () => createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", logComment: 123 as never }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
});

test("L8, L10 [fixture]: ops.sealedQueryStats builds safe SQL over system.query_log and normalizes rows", async () => {
  assert.equal(ops.sealedQueryStats, sealedQueryStats);
  let capturedSql = "";
  let capturedParams: Record<string, unknown> | undefined;
  const mockSession = {
    async queryBindAsync(sql: string, params: Record<string, unknown>) {
      capturedSql = sql;
      capturedParams = params;
      return {
        data: [
          {
            query_id: "salesByRegion",
            hash: "abc123",
            requests: "4",
            rps: 0.001111,
            p50_ms: 12.5,
            p95_ms: 42,
            p99_ms: 88,
            total_read_rows: "500",
            total_read_bytes: "16000",
            errors: "1",
          },
        ],
      };
    },
  };
  const res = await sealedQueryStats(mockSession, { window: "1h", limit: 15, queryId: "sales'ByRegion" });
  assert.equal(res.windowSeconds, 3600);
  assert.match(capturedSql, /JSONExtractString\(`log_comment`, 'chdf'\) = 'sealed'/);
  assert.match(capturedSql, /\{chdf_query_id:String\}/);
  assert.doesNotMatch(capturedSql, /sales/);
  assert.deepEqual(capturedParams, { chdf_query_id: "sales'ByRegion" });
  assert.match(capturedSql, /LIMIT 15$/);
  assert.deepEqual(res.rows[0], {
    queryId: "salesByRegion",
    hash: "abc123",
    requests: 4,
    rps: 0.001111,
    p50Ms: 12.5,
    p95Ms: 42,
    p99Ms: 88,
    totalReadRows: 500,
    totalReadBytes: 16000,
    errors: 1,
  });

  // Raw session lacking bind methods must refuse string filters (L8).
  await assert.rejects(
    () => sealedQueryStats({ async queryAsync() { return { data: [] }; } }, { queryId: "x" }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
  );
  // Lone UTF-16 surrogates are rejected with E-TYPE (L8).
  await assert.rejects(
    () => sealedQueryStats(mockSession, { queryId: "\uD800" }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  await assert.rejects(
    () => sealedQueryStats({}),
    (err: unknown) => err instanceof ChdfError && err.code === "E-CAPABILITY",
  );
});

// ---------------------------------------------------------------------------
// 4. `src/dev.ts` (`startDevServer`, `splitSqlStatements`) & CLI (`dev`, `top --sealed`, `run --arrow`)
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: splitSqlStatements respects quotes, escaped quotes, backticks, and comments", () => {
  const stmts = splitSqlStatements(`
    -- leading comment; ignored
    CREATE TABLE \`a;b\` (x String DEFAULT 'it''s;fine') ENGINE = Memory;
    /* block comment; also ignored */
    INSERT INTO \`a;b\` VALUES ('hello\\';world');
    ;
  `);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0]!, /CREATE TABLE `a;b`/);
  assert.match(stmts[1]!, /INSERT INTO `a;b`/);
});

test("L8 [fixture]: startDevServer boots embedded connectLocal(), serves sealed /q/*, /health, /__chdf/status, /mcp, MV guards, hot-reloads on edit, and closes cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-dev-test-"));
  try {
    const ddlFile = join(dir, "schema.sql");
    const queriesFile = join(dir, "queries.mjs");
    writeFileSync(
      ddlFile,
      [
        "CREATE DATABASE IF NOT EXISTS devshop;",
        "CREATE TABLE IF NOT EXISTS devshop.orders (id UInt32, sym String, amount Float64) ENGINE = MergeTree ORDER BY id;",
        "TRUNCATE TABLE devshop.orders;",
        "INSERT INTO devshop.orders VALUES (1, 'AAPL', 100.5), (2, 'AAPL', 49.5), (3, 'MSFT', 200.0);",
      ].join("\n"),
      "utf8",
    );

    const srcUrl = resolve(process.cwd(), "src/index.ts");
    const sealUrl = resolve(process.cwd(), "src/seal.ts");
    writeFileSync(
      queriesFile,
      `import { tableRef, t, count } from ${JSON.stringify(srcUrl)};
import { synthesizeMv } from ${JSON.stringify(sealUrl)};
const orders = tableRef("devshop", "orders", { id: t.UInt32, sym: t.String, amount: t.Float64 });
export const totalsBySym = orders.groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() })).sortBy("sym");
export const mvSpecs = {
  totalsGuard: { spec: synthesizeMv(orders.groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() }))), sampleRows: [{ id: 1, sym: "AAPL", amount: 10 }] },
};
`,
      "utf8",
    );

    const handle = await startDevServer({
      port: 0,
      host: "127.0.0.1",
      ddl: ddlFile,
      queries: queriesFile,
      mcp: true,
      guard: true,
      watch: true,
      watchDebounceMs: 40,
    });
    try {
      assert.equal(handle.mode, "local");
      assert.ok(handle.port > 0);

      // /health, /ping, /__chdf/status, /__chdf/manifest
      const health = await (await fetch(`${handle.url}/health`)).json() as { ok: boolean; mode: string; queries: number };
      assert.equal(health.ok, true);
      assert.equal(health.mode, "local");
      assert.equal(health.queries, 1);
      assert.equal((await (await fetch(`${handle.url}/ping`)).text()).trim(), "Ok.");

      const status = await (await fetch(`${handle.url}/__chdf/status`)).json() as {
        ok: boolean;
        reloadCount: number;
        mvGuards: { name: string; ok: boolean; maxThreads: number }[];
      };
      assert.equal(status.ok, true);
      assert.equal(status.reloadCount, 1);
      assert.equal(status.mvGuards.length, 1);
      assert.equal(status.mvGuards[0]!.ok, true, JSON.stringify(status.mvGuards[0]));
      assert.equal(status.mvGuards[0]!.maxThreads, 2);

      // Query sealed endpoint using createSealedClient
      const manifest = await (await fetch(`${handle.url}/__chdf/manifest`)).json();
      const client = createSealedClient(manifest, { url: handle.url });
      const tbl = await client.run("totalsBySym");
      assert.equal(tbl.numRows, 2);
      assert.deepEqual([...tbl.col("sym").toArray()], ["AAPL", "MSFT"]);
      assert.deepEqual([...tbl.col("total").toArray()], [150, 200]);

      // /mcp endpoint responds to JSON-RPC initialize
      const mcpResp = await fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
        }),
      });
      assert.equal(mcpResp.status, 200);
      const mcpJson = await mcpResp.json() as { result?: { serverInfo?: { name?: string } } };
      assert.ok(mcpJson.result?.serverInfo?.name);

      // Invalid reload keeps serving previous valid sealed handler & records lastError
      writeFileSync(queriesFile, "export const broken = ;;;\n", "utf8");
      const badStatus = await handle.reload();
      assert.equal(badStatus.ok, false);
      assert.ok(badStatus.lastError);
      const stillWorks = await client.run("totalsBySym");
      assert.equal(stillWorks.numRows, 2);

      // Automatic debounced fs.watch reload on valid update
      writeFileSync(
        queriesFile,
        `import { tableRef, t, count } from ${JSON.stringify(srcUrl)};
const orders = tableRef("devshop", "orders", { id: t.UInt32, sym: t.String, amount: t.Float64 });
export const rowCount = orders.agg(() => ({ n: count() }));
`,
        "utf8",
      );
      let reloaded = false;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 50));
        const st = handle.status();
        if (st.ok && st.queries.some((q) => q.alias === "rowCount")) {
          reloaded = true;
          break;
        }
      }
      assert.equal(reloaded, true, "expected debounced fs.watch to reload rowCount");
    } finally {
      await handle.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L5, L10 [fixture]: chdf run --arrow and --format arrow emit raw binary ArrowStream bytes to stdout with zero extra text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-arrow-cli-"));
  try {
    const modPath = join(dir, "sample.mjs");
    const ioUrl = resolve(process.cwd(), "src/io.ts");
    const idxUrl = resolve(process.cwd(), "src/index.ts");
    writeFileSync(
      modPath,
      `import { fromRows } from ${JSON.stringify(ioUrl)};
import { t } from ${JSON.stringify(idxUrl)};
export const data = fromRows(
  [{ id: 1, sym: "AAPL", price: 185.25 }, { id: 2, sym: "NVDA", price: 140.5 }],
  { columns: { id: t.Int32, sym: t.String, price: t.Float64 } },
);
`,
      "utf8",
    );

    // In-process runCli with stdoutBytes
    for (const flagArgs of [["--arrow"], ["--format", "arrow"]] as const) {
      const textOut: string[] = [];
      const errOut: string[] = [];
      const byteChunks: Uint8Array[] = [];
      const code = await runCli(["run", modPath, "data", ...flagArgs], {
        stdout: (s) => textOut.push(s),
        stdoutBytes: (b) => byteChunks.push(b),
        stderr: (s) => errOut.push(s),
      });
      assert.equal(code, 0, errOut.join("\n"));
      assert.deepEqual(textOut, [], "binary stdout must receive zero banner/log lines");
      assert.deepEqual(errOut, []);
      const combined = Buffer.concat(byteChunks.map((c) => Buffer.from(c)));
      const walk = walkArrowStream(combined);
      assert.equal(walk.end, "eos");
      const decoded = fromArrow(combined);
      assert.equal(decoded.numRows, 2);
      assert.deepEqual([...decoded.col("sym").toArray()], ["AAPL", "NVDA"]);
      assert.deepEqual([...decoded.col("price").toArray()], [185.25, 140.5]);
    }

    // Real subprocess stdout verification (zero trailing newline or banner bytes)
    const rawStdout = execFileSync(process.execPath, [resolve(process.cwd(), "src/cli.ts"), "run", modPath, "data", "--arrow"], {
      cwd: process.cwd(),
      encoding: "buffer",
    });
    assert.equal(walkArrowStream(rawStdout).end, "eos");
    const subDecoded = fromArrow(rawStdout);
    assert.equal(subDecoded.numRows, 2);
    assert.deepEqual([...subDecoded.col("sym").toArray()], ["AAPL", "NVDA"]);

    // chdf dev starts and stops cleanly via AbortSignal
    const ctrl = new AbortController();
    const logs: string[] = [];
    const devPromise = runCli(["dev", "--port", "0", "--no-watch"], {
      signal: ctrl.signal,
      stdout: (s) => logs.push(s),
      stderr: (s) => logs.push(s),
    });
    setTimeout(() => ctrl.abort(), 150);
    const devCode = await devPromise;
    assert.equal(devCode, 0);
    assert.ok(logs.some((l) => l.includes("chdf dev listening")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Live ClickHouse Verification (ch268 26.8.51.4 & chnew 26.12.3.7)
// ---------------------------------------------------------------------------

test(
  "L8, L10 [fixture]: Wave F6 live verification of checkMvLatencyGuard, planMvVde (create/promote/rollback/cleanup), log_comment + sealedQueryStats, chdf top --sealed, and proxy mode",
  { skip: !ENGINE_URL },
  async () => {
    const db = makeDb("chdf_f6");
    const conn = await connect({ url: ENGINE_URL! });
    try {
      await executeDdlStatements(conn, [
        `CREATE DATABASE IF NOT EXISTS \`${db}\``,
        `CREATE TABLE \`${db}\`.events (ts DateTime, sym String, amount Float64) ENGINE = MergeTree ORDER BY (sym, ts)`,
      ]);

      // --- 1. planMvVde() live create, populate, promote, query view, V2, rollback, cleanup ---
      const ev = tableRef(db, "events", { ts: t.DateTime(), sym: t.String, amount: t.Float64 });
      const v1Frame = ev.groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() }));
      const v2Frame = ev.filter((r) => r.amount.gt(0)).groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() }));

      const vde1 = planMvVde(v1Frame, { name: "sales_env", alias: "sales_view", database: db });
      await executeDdlStatements(conn, vde1.statements);

      // Insert rows after V1 MV is installed (includes negative adjustment row).
      await conn.exec({
        sql: `INSERT INTO \`${db}\`.events VALUES ('2027-01-01 00:00:00', 'AAPL', 100), ('2027-01-01 00:01:00', 'AAPL', -10), ('2027-01-01 00:02:00', 'MSFT', 50)`,
      });

      const readView = async (): Promise<Record<string, number>> => {
        const opened = await conn.table(db, "sales_view").open();
        const res = await opened.sortBy("sym").collect();
        const out: Record<string, number> = {};
        const syms = res.col("sym").toArray();
        const totals = res.col("total").toArray();
        for (let i = 0; i < res.numRows; i++) out[String(syms[i])] = Number(totals[i]);
        return out;
      };

      assert.deepEqual(await readView(), { AAPL: 90, MSFT: 50 });

      // Deploy V2 referencing V1 via previousHash, backfill V2 target from existing rows, promote V2.
      const vde2 = planMvVde(v2Frame, {
        name: "sales_env",
        alias: "sales_view",
        database: db,
        previousHash: vde1.hash,
      });
      await executeDdlStatements(conn, [vde2.tableDdl, vde2.viewDdl, vde2.readViewDdl, vde2.mv.backfillSql, vde2.promoteSql]);
      assert.deepEqual(await readView(), { AAPL: 100, MSFT: 50 });

      // Atomic rollback to V1!
      assert.ok(vde2.rollbackSql);
      await executeDdlStatements(conn, [vde2.rollbackSql]);
      assert.deepEqual(await readView(), { AAPL: 90, MSFT: 50 });

      // Cleanup V2 retired artifacts safely.
      const vde1Cleanup = planMvVde(v1Frame, { name: "sales_env", database: db, retireHashes: [vde2.hash] });
      await executeDdlStatements(conn, vde1Cleanup.cleanupSql);

      // --- 2. checkMvLatencyGuard() live ---
      const mvSpec = synthesizeMv(v1Frame);
      const guardOk = await checkMvLatencyGuard(conn, mvSpec, [{ sym: "AAPL", amount: 1 }], { maxRows: 50, maxElapsedMs: 5000, maxThreads: 2 });
      assert.equal(guardOk.ok, true);
      assert.equal(guardOk.maxThreads, 2);

      const guardProbe = await checkMvLatencyGuard(conn, mvSpec, `SELECT sym, amount FROM \`${db}\`.events`, { maxRows: 10, maxElapsedMs: 5000, maxThreads: 1 });
      assert.equal(guardProbe.ok, true);
      assert.equal(guardProbe.rowsEvaluated, 2);

      // --- 3. Structured log_comment + live system.query_log + sealedQueryStats() + chdf top --sealed ---
      const uniqueAlias = `f6_sealed_${Date.now()}`;
      const sealed = seal({ [uniqueAlias]: ev.groupBy("sym").agg((r) => ({ n: count(), total: r.amount.sum() })).sortBy("sym") }, { target: "endpoints" });
      const ep = sealed.endpoints![0]!;
      const handler = createSealedHandler(sealed.serverArtifact, { url: ENGINE_URL! });
      const client = createSealedClient(sealed.manifest, {
        url: "http://gw.invalid",
        fetch: ((u, init) => handler(new Request(u, init))) as typeof globalThis.fetch,
      });
      for (let i = 0; i < 2; i++) {
        const tbl = await client.run(uniqueAlias);
        assert.equal(tbl.numRows, 2);
      }

      // Also exercise logComment: false opt-out against live ClickHouse
      const optOutHandler = createSealedHandler(sealed.serverArtifact, { url: ENGINE_URL!, logComment: false });
      const optOutClient = createSealedClient(sealed.manifest, {
        url: "http://gw.invalid",
        fetch: ((u, init) => optOutHandler(new Request(u, init))) as typeof globalThis.fetch,
      });
      assert.equal((await optOutClient.run(uniqueAlias)).numRows, 2);

      await conn.exec({ sql: "SYSTEM FLUSH LOGS" });
      const stats = await sealedQueryStats(conn, { window: "10m", queryId: uniqueAlias, approx: false });
      assert.equal(stats.rows.length, 1);
      assert.equal(stats.rows[0]!.queryId, uniqueAlias);
      assert.equal(stats.rows[0]!.hash, ep.hash);
      assert.equal(stats.rows[0]!.requests, 2, "only the 2 tagged requests (not logComment: false) should be counted");
      assert.ok(stats.rows[0]!.rps > 0);
      assert.ok(stats.rows[0]!.totalReadRows >= 6);
      assert.equal(stats.rows[0]!.errors, 0);

      // chdf top --sealed (--json and text table)
      const jsonOut: string[] = [];
      const errOut: string[] = [];
      const jsonCode = await runCli(["top", "--url", ENGINE_URL!, "--sealed", "--window", "10m", "--limit", "20", "--json"], {
        stdout: (s) => jsonOut.push(s),
        stderr: (s) => errOut.push(s),
      });
      assert.equal(jsonCode, 0, errOut.join("\n"));
      const parsedTop = JSON.parse(jsonOut.join("\n")) as { rows: { queryId: string; requests: number }[] };
      assert.ok(parsedTop.rows.some((r) => r.queryId === uniqueAlias && r.requests === 2));

      const textOut: string[] = [];
      const textCode = await runCli(["top", "--url", ENGINE_URL!, "--sealed", "--window", "10m", "--limit", "20"], {
        stdout: (s) => textOut.push(s),
        stderr: (s) => errOut.push(s),
      });
      assert.equal(textCode, 0, errOut.join("\n"));
      assert.ok(textOut.join("\n").includes(uniqueAlias));

      // --- 4. startDevServer proxy mode against live ClickHouse ---
      const proxy = await startDevServer({ url: ENGINE_URL!, port: 0, host: "127.0.0.1", watch: false });
      try {
        assert.equal(proxy.mode, "proxy");
        assert.equal((await (await fetch(`${proxy.url}/ping`)).text()).trim(), "Ok.");
      } finally {
        await proxy.close();
      }
    } finally {
      await executeDdlStatements(conn, [`DROP DATABASE IF EXISTS \`${db}\``]).catch(() => {});
      await conn.disconnect();
    }
  },
);
