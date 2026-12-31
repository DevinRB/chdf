// M4 Security Suite (§14, §12.2, §12.3; L8, L11), CLI `info`/`describe` (#48),
// and Dogfood Sealed Status Page verification (compiler-free `chdf/sealed`).

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as esbuild from "esbuild";
import { ChdfError, canonicalize, catalog, connect, loadPlan, param, parseSource, sql, t, tableRef, toSource } from "../src/index.ts";
import { runCli } from "../src/cli.ts";
import { seal } from "../src/seal.ts";
import { bindSealedParams, createEndpointTransport, createSealedClient, createSealedHandler, signManifestAsync, verifyManifest } from "../src/sealed.ts";
import {
  decodePermalink,
  encodePermalink,
  evaluateSafeOffline,
  executeSafeLive,
} from "../demo/src/sandbox.ts";
import { fixture, NOW } from "../dogfood/fixture.ts";
import { questions } from "../dogfood/queries.ts";
import { ask, load as loadDogfood } from "../dogfood/report.ts";
import { SEALED_STATUS_SECTIONS, renderSealedStatusPage } from "../dogfood/sealed-page.ts";
import { queries as sealedStatusQueries, parameterOptions as sealedStatusOpts } from "../dogfood/sealed-status.ts";

let sharedDogfoodEngine: ReturnType<typeof loadDogfood> | undefined;
function getDogfoodEngine(): ReturnType<typeof loadDogfood> {
  if (!sharedDogfoodEngine) sharedDogfoodEngine = loadDogfood(fixture, { profile: {}, reset: false });
  return sharedDogfoodEngine;
}

const HOSTILE_STRINGS: readonly string[] = [
  "'; DROP TABLE secret_orders; --",
  "' OR '1'='1",
  "acme' UNION ALL SELECT 999, 'pwn', 0 --",
  "{_chdf_set_tenant:UInt8}",
  "a\\b\\'c\\0d\ne\tf",
  "line1\r\nSELECT 1",
  "`backtick`\"double\"",
  "Élan_ωmega_日本語",
  "",
];

async function refusalAsync(fn: () => Promise<unknown>): Promise<ChdfError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, String(err));
    return err;
  }
  assert.fail("Expected ChdfError");
}

function refusalSync(fn: () => unknown): ChdfError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ChdfError, String(err));
    return err;
  }
  assert.fail("Expected ChdfError");
}

test("L8, L11 [fixture]: malicious permalinks (raw SQL, unallowlisted calls, prototype pollution, depth/node bombs, forged fields) are rejected in safe mode (§12.3, §14)", () => {
  const safeIR = { mode: "safe" as const };
  const maliciousJson: readonly [string, unknown][] = [
    ["raw expression node", { irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [["x", { kind: "raw", parts: ["1; DROP TABLE t"] }]], source: { kind: "scan", database: "db", table: "t", final: false } } }],
    ["rawQuery root node", { irVersion: "0.5.0", root: { kind: "rawQuery", parts: ["SELECT * FROM system.users"] } }],
    ["unallowlisted scalar call", { irVersion: "0.5.0", root: { kind: "project", mode: "select", exprs: [["x", { kind: "call", name: "url", args: [{ kind: "lit", type: "String", value: "http://169.254.169.254" }] }]], source: { kind: "scan", database: "db", table: "t", final: false } } }],
    ["unallowlisted aggregate call", { irVersion: "0.5.0", root: { kind: "aggregate", keys: [], bucket: null, measures: [["x", { kind: "aggCall", name: "uniqExact", args: [{ kind: "col", name: "a" }] }]], source: { kind: "scan", database: "db", table: "t", final: false } } }],
    ["forged unknown node kind", { irVersion: "0.5.0", root: { kind: "execSql", sql: "DROP TABLE t" } }],
    ["forged extra derived field on scan", { irVersion: "0.5.0", root: { kind: "scan", database: "db", table: "t", final: false, sql: "SELECT 1" } }],
    ["prototype pollution __proto__ key", JSON.parse('{"irVersion":"0.5.0","root":{"kind":"scan","database":"db","table":"t","final":false},"__proto__":{"polluted":true}}')],
    ["prototype pollution constructor key", JSON.parse('{"irVersion":"0.5.0","root":{"kind":"scan","database":"db","table":"t","final":false,"constructor":"bad"}}')],
  ];
  for (const [label, payload] of maliciousJson) {
    assert.equal(refusalSync(() => loadPlan(payload, safeIR)).code, "E-IR", label);
  }

  // Deeply nested and oversized plans fail with E-IR (L11, L13).
  let deep: Record<string, unknown> = { kind: "scan", database: "db", table: "t", final: false };
  for (let i = 0; i < 80; i++) deep = { kind: "limit", source: deep, n: 10, offset: 0 };
  assert.equal(refusalSync(() => loadPlan({ irVersion: "0.5.0", root: deep }, { mode: "safe", maxDepth: 64 })).code, "E-IR");
  assert.equal(refusalSync(() => loadPlan({ irVersion: "0.5.0", root: deep }, { mode: "safe", maxNodes: 50 })).code, "E-IR");

  // Canonical source safe mode rejects raw SQL, unallowlisted fn.*, and JS eval attempts.
  const maliciousSources = [
    "chdf 0.5.0\nscan(db, t).select(x: sql('1; DROP TABLE t'))",
    "chdf 0.5.0\nrawQuery('SELECT * FROM system.users')",
    "chdf 0.5.0\nscan(db, t).select(x: fn.url('http://169.254.169.254':String))",
    "chdf 0.5.0\nprocess.exit(1)",
    "chdf 0.5.0\n(() => fetch('https://evil.invalid'))()",
  ];
  for (const text of maliciousSources) {
    assert.equal(refusalSync(() => parseSource(text, safeIR)).code, "E-IR", text);
  }
});

test("L8, L11 [fixture]: seal target security controls — count disclosure warnings, manifest tamper rejection, endpoint transport shape lock, and hostile parameter fuzzing (§12.2, §14)", async () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    tenant: t.String,
    status: t.Enum("open", "closed"),
    note: t.String,
  });
  const baseQuery = orders
    .filter((r) => [r.tenant.eq("acme"), r.status.eq(param.optional("status")), r.note.str.contains(param.optional("q"))])
    .select("id", "status", "note")
    .sortBy("id");
  const countOpts = orders.filter((r) => r.tenant.eq("acme")).valueCounts("status").limit(10);
  const distinctOpts = orders.filter((r) => r.tenant.eq("acme")).distinctValues("status").limit(10);

  // 1. Count-disclosure warnings on public targets (`endpoints`, `handlers`) for valueCounts, silent for distinctValues.
  for (const target of ["endpoints", "handlers"] as const) {
    const withCounts = seal({ orders: baseQuery }, { target, parameterOptions: { orders: { status: countOpts } } });
    assert.ok(withCounts.warnings.some((w) => /count/i.test(w) && /distinctValues/.test(w)), `${target} must warn on valueCounts`);
    const acknowledged = seal({ orders: baseQuery }, { target, parameterOptions: { orders: { status: countOpts } }, acknowledgeCountDisclosure: true });
    assert.equal(acknowledged.warnings.length, 0);
    const countFree = seal({ orders: baseQuery }, { target, parameterOptions: { orders: { status: distinctOpts } } });
    assert.equal(countFree.warnings.length, 0, `${target} distinctValues must emit zero warnings`);
  }

  // 2. Direct target warns on publicOrigin and detects every manifest tamper (L8/L11).
  const direct = seal({ orders: baseQuery }, { target: "direct", publicOrigin: true });
  assert.ok(direct.warnings.some((w) => /direct/i.test(w) && /public/i.test(w)));
  const entry = direct.manifest.queries[0]!;
  assert.ok("sql" in entry);
  assert.equal(
    refusalSync(() => verifyManifest({ ...direct.manifest, queries: [{ ...entry, sql: `${entry.sql} OR 1=1` }] })).code,
    "E-IR",
  );
  assert.equal(
    refusalSync(() => verifyManifest({ ...direct.manifest, queries: [{ ...entry, hash: "0".repeat(64) }] })).code,
    "E-IR",
  );

  // 3. Endpoints target transport refuses CompiledQuery (ad-hoc SQL) and unknown hashes, and never sends SQL on wire.
  const ep = seal({ orders: baseQuery }, { target: "endpoints", parameterOptions: { orders: { status: distinctOpts } } });
  const seenUrls: string[] = [];
  const epTransport = createEndpointTransport({
    manifest: ep.manifest,
    url: "https://sealed.example.invalid",
    fetch: async (input) => {
      seenUrls.push(String(input));
      return new Response(new Uint8Array([0]), { status: 200 });
    },
  });
  const adHocCompiled = orders.limit(1).sql();
  assert.equal((await refusalAsync(() => epTransport.execute({ queryId: "ad-hoc", query: adHocCompiled, small: true }))).code, "E-CAPABILITY");
  assert.equal(
    (await refusalAsync(() => epTransport.execute({ queryId: "bad-hash", query: { hash: "f".repeat(64), params: [] }, small: true }))).code,
    "E-NAME",
  );
  assert.equal(seenUrls.length, 0, "rejected ad-hoc / unknown-hash calls must never hit network");

  // 4. Hostile strings fuzz through bindSealedParams without corrupting parameter names/flags or bypassing closed Enum domains.
  const epEntry = ep.manifest.queries.find((q) => q.alias === "orders")!;
  for (const hostile of HOSTILE_STRINGS) {
    const call = bindSealedParams(epEntry, { q: hostile });
    assert.equal(call.hash, epEntry.hash);
    assert.equal(call.params.find((p) => p.name === "q")?.value, hostile);
    assert.equal(call.params.find((p) => p.name === "status"), undefined);
    assert.equal(refusalSync(() => bindSealedParams(epEntry, { status: hostile })).code, "E-VALUE");
  }
  // Author-baked `tenant = 'acme'` is never exposed as a caller parameter.
  assert.equal(epEntry.parameters.some((p) => p.name === "tenant"), false);
  assert.equal(refusalSync(() => bindSealedParams(epEntry, { tenant: "other" })).code, "E-PARAM");

  // 5. Raw SQL refused by seal() unless allowRaw: true.
  const rawFrame = orders.select((r) => ({ x: sql`${r.id} + 1`.as(t.UInt32) }));
  assert.equal(refusalSync(() => seal({ raw: rawFrame }, { target: "handlers" })).code, "E-IR");
});

test("L8 [fixture]: live ClickHouse per-target security enforcement (§12.2, §14) — views SQL SECURITY DEFINER least-privilege RBAC (O-4), handlers strict shape-lock gateway, direct readonly, and hostile parameter execution", async () => {
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    const ping = await fetch(`${liveUrl}/?query=SELECT+1`);
    reachable = ping.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const suffix = `${process.pid}_${Date.now() % 100_000}`;
  const srcDb = `chdf_sec_src_${suffix}`;
  const viewDb = `chdf_sec_vw_${suffix}`;
  const readerUser = `chdf_sec_reader_${suffix}`;
  const readerPass = "ChdfSec_2026!";

  const execHttp = async (statement: string, auth?: { user: string; pass: string }): Promise<{ ok: boolean; status: number; text: string }> => {
    const headers: Record<string, string> = auth ? { "X-ClickHouse-User": auth.user, "X-ClickHouse-Key": auth.pass } : {};
    const res = await fetch(liveUrl, { method: "POST", headers, body: statement });
    return { ok: res.ok, status: res.status, text: await res.text() };
  };
  const mustExec = async (statement: string): Promise<void> => {
    const r = await execHttp(statement);
    if (!r.ok) throw new Error(`ClickHouse HTTP ${r.status} for ${statement}: ${r.text}`);
  };

  try {
    await mustExec(`DROP USER IF EXISTS ${readerUser}`);
    await mustExec(`DROP DATABASE IF EXISTS ${srcDb}`);
    await mustExec(`DROP DATABASE IF EXISTS ${viewDb}`);
    await mustExec(`CREATE DATABASE ${srcDb}`);
    await mustExec(`CREATE DATABASE ${viewDb}`);
    await mustExec(`CREATE TABLE ${srcDb}.secret_orders (
      id UInt32,
      tenant String,
      status Enum8('open' = 1, 'closed' = 2),
      note String
    ) ENGINE = Memory`);
    await mustExec(`INSERT INTO ${srcDb}.secret_orders VALUES
      (1, 'acme', 'open', 'normal order'),
      (2, 'acme', 'closed', 'archived'),
      (3, 'beta_secret', 'open', 'top secret competitor row'),
      (4, 'acme', 'open', 'contains ''; DROP TABLE secret_orders; -- literal')`);

    const orders = tableRef(srcDb, "secret_orders", {
      id: t.UInt32,
      tenant: t.String,
      status: t.Enum("open", "closed"),
      note: t.String,
    });
    const acmeOrders = orders
      .filter((r) => [r.tenant.eq("acme"), r.status.eq(param.optional("status")), r.note.str.contains(param.optional("q"))])
      .select("id", "status", "note")
      .sortBy("id");
    const statusOpts = orders.filter((r) => r.tenant.eq("acme")).distinctValues("status").limit(10);

    // 1. Target `views`: SQL SECURITY DEFINER + least-privilege RBAC user with SELECT ONLY on sealed views (O-4).
    const viewsSealed = seal(
      { acme_orders: acmeOrders },
      { target: "views", viewDatabase: viewDb, viewDefiner: "default", readerRole: readerUser, parameterOptions: { acme_orders: { status: statusOpts } } },
    );
    await mustExec(`CREATE USER ${readerUser} IDENTIFIED WITH plaintext_password BY '${readerPass}' SETTINGS readonly = 1`);
    for (const rawStmt of viewsSealed.serverArtifact.split(";\n")) {
      const trimmed = rawStmt.replace(/^--.*$/gm, "").trim();
      if (!trimmed) continue;
      await mustExec(trimmed);
    }

    const readerAuth = { headers: { user: readerUser, key: readerPass } };
    const viewsClient = createSealedClient(viewsSealed.manifest, { url: liveUrl, auth: readerAuth });
    const plainRows = (tbl: { rows(): IterableIterator<Record<string, unknown>> }) => [...tbl.rows()].map((r) => ({ ...r }));

    // Least-privilege reader CAN execute sealed SQL SECURITY DEFINER views & options, seeing ONLY `acme` rows.
    const allAcme = plainRows(await viewsClient.run("acme_orders"));
    assert.deepEqual(allAcme.map((r) => r["id"]), [1, 2, 4]);
    assert.deepEqual(plainRows(await viewsClient.run("acme_orders", { status: "open" })).map((r) => r["id"]), [1, 4]);
    assert.deepEqual(plainRows(await viewsClient.options("acme_orders", "status")), [{ value: "open" }, { value: "closed" }]);

    // Hostile injection strings passed through sealed view params never leak `beta_secret` rows or break SQL (L8).
    for (const hostile of HOSTILE_STRINGS) {
      const rows = plainRows(await viewsClient.run("acme_orders", { q: hostile }));
      assert.ok(rows.every((r) => r["id"] !== 3), `beta_secret leaked on payload ${JSON.stringify(hostile)}`);
    }
    // Exact literal match on row 4 proves SQL-looking strings travel strictly as data.
    assert.deepEqual(
      plainRows(await viewsClient.run("acme_orders", { q: "'; DROP TABLE secret_orders; --" })).map((r) => r["id"]),
      [4],
    );

    // Under the SAME reader credentials: direct table SELECT and DDL MUST be denied by ClickHouse!
    const directRead = await execHttp(`SELECT * FROM ${srcDb}.secret_orders`, { user: readerUser, pass: readerPass });
    assert.equal(directRead.ok, false);
    assert.match(directRead.text, /Code: 497\b|ACCESS_DENIED/);
    const directDrop = await execHttp(`DROP TABLE ${srcDb}.secret_orders`, { user: readerUser, pass: readerPass });
    assert.equal(directDrop.ok, false);
    assert.match(directDrop.text, /Code: (497|164)\b|ACCESS_DENIED|READONLY/);

    // 2. Target `handlers`: strict predefined_query_handler gateway (dynamic SQL disabled, POST /q/<hash> only).
    const handlersSealed = seal(
      { acme_orders: acmeOrders },
      { target: "handlers", parameterOptions: { acme_orders: { status: statusOpts } } },
    );
    const routeSql = new Map<string, string>();
    for (const m of handlersSealed.serverArtifact.matchAll(/<url>([^<]+)<\/url>[\s\S]*?<query><!\[CDATA\[([\s\S]*?)\]\]><\/query>/g)) {
      routeSql.set(m[1]!, m[2]!);
    }
    let sawWireSql = false;
    const gw = createServer(async (req, res) => {
      const parsed = new URL(req.url!, "http://127.0.0.1");
      if (req.method !== "POST") { res.writeHead(405); res.end("Method Not Allowed"); return; }
      const mapped = routeSql.get(parsed.pathname);
      if (!mapped) { res.writeHead(404); res.end("Dynamic SQL disabled"); return; }
      if (/param_/.test(parsed.search) === false && /SELECT|FROM/i.test(parsed.search)) sawWireSql = true;
      const chRes = await fetch(`${liveUrl}/${parsed.search}`, { method: "POST", body: mapped });
      const body = new Uint8Array(await chRes.arrayBuffer());
      res.writeHead(chRes.status, { "content-type": "application/octet-stream" });
      res.end(body);
    });
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
    try {
      const gwUrl = `http://127.0.0.1:${(gw.address() as { port: number }).port}`;
      // Ad-hoc SQL against the handler listener is rejected with 404 (default dynamic handler disabled).
      const adHoc = await fetch(`${gwUrl}/?query=SELECT+1`, { method: "POST", body: `SELECT * FROM ${srcDb}.secret_orders` });
      assert.equal(adHoc.status, 404);
      const unknownRoute = await fetch(`${gwUrl}/q/${"0".repeat(64)}`, { method: "POST" });
      assert.equal(unknownRoute.status, 404);

      const hClient = createSealedClient(handlersSealed.manifest, { url: gwUrl });
      assert.deepEqual(plainRows(await hClient.run("acme_orders", { status: "open" })).map((r) => r["id"]), [1, 4]);
      assert.deepEqual(
        plainRows(await hClient.run("acme_orders", { q: "'; DROP TABLE secret_orders; --" })).map((r) => r["id"]),
        [4],
      );
      assert.equal(sawWireSql, false);
    } finally {
      await new Promise<void>((r) => gw.close(() => r()));
    }
  } finally {
    await execHttp(`DROP USER IF EXISTS ${readerUser}`);
    await execHttp(`DROP DATABASE IF EXISTS ${srcDb}`);
    await execHttp(`DROP DATABASE IF EXISTS ${viewDb}`);
  }
});

test("§3.2, §4.4, §4.5 [fixture]: chdf CLI `info` and `describe` inspect snapshots and live ClickHouse tables in text and JSON (#48)", async () => {
  const capture = async (argv: readonly string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, { stdout: (s) => out.push(s), stderr: (s) => err.push(s) });
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  };

  // Offline `chdf info --snapshot` (catalog summary, specific table, unqualified table, and --json).
  const snapPath = "dogfood/catalog.json";
  const catText = await capture(["info", "--snapshot", snapPath]);
  assert.equal(catText.code, 0, catText.stderr);
  assert.match(catText.stdout, /Catalog \(\d+ table\(s\), 1 dictionary\(ies\)\)/);
  assert.match(catText.stdout, /chdf\.issues/);
  assert.match(catText.stdout, /chdf\.needs/);
  assert.match(catText.stdout, /chdf\.pulls/);

  const tblText = await capture(["info", "--snapshot", snapPath, "--table", "chdf.issues"]);
  assert.equal(tblText.code, 0, tblText.stderr);
  assert.match(tblText.stdout, /chdf\.issues \(\d+ column\(s\)\)/);
  assert.match(tblText.stdout, /milestone/);
  assert.match(tblText.stdout, /state/);
  assert.match(tblText.stdout, /dropped/);

  const tblJson = await capture(["info", "--snapshot", snapPath, "--json", "issues"]);
  assert.equal(tblJson.code, 0, tblJson.stderr);
  const parsedInfo = JSON.parse(tblJson.stdout) as { fields: readonly { name: string }[] };
  assert.ok(parsedInfo.fields.some((f) => f.name === "number"));

  // Argument validation errors return exit code 1 with clear diagnostics.
  assert.equal((await capture(["info"])).code, 1);
  assert.equal((await capture(["info", "--snapshot", snapPath, "--table", "chdf.missing"])).code, 1);
  assert.equal((await capture(["describe"])).code, 1);
  assert.equal((await capture(["describe", "--url", "http://127.0.0.1:8123"])).code, 1);
  assert.equal((await capture(["describe", "--url", "http://127.0.0.1:8123", "--table", "db.t", "--top", "-1"])).code, 1);
  assert.equal((await capture(["describe", "--url", "http://127.0.0.1:8123", "--table", "db.t", "--scan", "all"])).code, 1);

  // Live ClickHouse `chdf info --url` and `chdf describe --url` when reachable.
  const liveUrl = process.env["CHDF_ENGINE_URL"] ?? "http://127.0.0.1:28123";
  let reachable = false;
  try {
    reachable = (await fetch(`${liveUrl}/?query=SELECT+1`)).ok;
  } catch {
    reachable = false;
  }
  if (!reachable) return;

  const dbName = `chdf_cli_desc_${process.pid}`;
  const execHttp = async (s: string) => {
    const r = await fetch(liveUrl, { method: "POST", body: s });
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
  };
  try {
    await execHttp(`DROP DATABASE IF EXISTS ${dbName}`);
    await execHttp(`CREATE DATABASE ${dbName}`);
    await execHttp(`CREATE TABLE ${dbName}.metrics (ts DateTime64(3, 'UTC'), env String, latency Float64) ENGINE = MergeTree ORDER BY ts`);
    await execHttp(`INSERT INTO ${dbName}.metrics VALUES
      ('2026-12-01 00:00:00.000', 'prod', 12.5),
      ('2026-12-02 00:00:00.000', 'prod', 25.0),
      ('2026-12-03 00:00:00.000', 'staging', 5.0)`);

    const liveInfo = await capture(["info", "--url", liveUrl, "--db", dbName, "--table", `${dbName}.metrics`]);
    assert.equal(liveInfo.code, 0, liveInfo.stderr);
    assert.match(liveInfo.stdout, /metrics \(3 column\(s\)\)/);
    assert.match(liveInfo.stdout, /latency/);

    const liveDesc = await capture(["describe", "--url", liveUrl, "--table", `${dbName}.metrics`, "--columns", "env,latency", "--exact", "--top", "2"]);
    assert.equal(liveDesc.code, 0, liveDesc.stderr);
    assert.match(liveDesc.stdout, /3 row\(s\)/);
    assert.match(liveDesc.stdout, /prod\(2\)/);

    const liveDescJson = await capture(["describe", "--url", liveUrl, "--table", `${dbName}.metrics`, "--columns", "latency", "--json"]);
    assert.equal(liveDescJson.code, 0, liveDescJson.stderr);
    const prof = JSON.parse(liveDescJson.stdout) as { rows: string; columns: readonly { column: string; min: string; max: string }[] };
    assert.equal(prof.rows, "3");
    assert.equal(prof.columns[0]?.column, "latency");
    assert.equal(prof.columns[0]?.min, "5");
    assert.equal(prof.columns[0]?.max, "25");
  } finally {
    await execHttp(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("§12.2 [fixture]: Dogfood sealed status page — chdf check/seal work on dogfood/sealed-status.ts, dogfood/sealed-page.ts bundles with ZERO compiler bytes, and sealed execution matches compiled dogfood/report.ts row-for-row (#48)", async () => {
  // 1. Verify compiler-free isolation of `dogfood/sealed-page.ts` via esbuild metafile.
  const built = await esbuild.build({
    entryPoints: ["dogfood/sealed-page.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    metafile: true,
  });
  const inputs = Object.keys(built.metafile!.inputs);
  for (const forbidden of ["src/sql.ts", "src/bind.ts", "src/frame.ts", "src/expr.ts", "src/seal.ts", "src/load.ts", "src/catalog.ts"]) {
    assert.ok(!inputs.some((p) => p.endsWith(forbidden)), `sealed-page.ts must not bundle ${forbidden}`);
  }

  // 2. Run `chdf check` and `chdf seal --target handlers` via the real CLI.
  const dir = mkdtempSync(join(tmpdir(), "chdf-dogfood-seal-"));
  try {
    const logs: string[] = [];
    const errs: string[] = [];
    const io = { stdout: (s: string) => logs.push(s), stderr: (s: string) => errs.push(s) };
    assert.equal(await runCli(["check", "dogfood/sealed-status.ts", "--now", NOW], io), 0, errs.join("\n"));
    assert.match(logs.join("\n"), /Checked 18 query\(ies\): 18 ok, 0 failed/);

    logs.length = 0;
    errs.length = 0;
    assert.equal(await runCli(["seal", "dogfood/sealed-status.ts", "--target", "handlers", "--out", dir], io), 0, errs.join("\n"));
    // Count-free distinctValues parameterOptions produces ZERO warnings on public `handlers` target.
    assert.equal(errs.length, 0, `unexpected seal warnings: ${errs.join("\n")}`);

    const manifest = verifyManifest(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
    const handlersXml = readFileSync(join(dir, "handlers.xml"), "utf8");
    const routeSql = new Map<string, string>();
    for (const m of handlersXml.matchAll(/<url>([^<]+)<\/url>[\s\S]*?<query><!\[CDATA\[([\s\S]*?)\]\]><\/query>/g)) {
      routeSql.set(m[1]!, m[2]!);
    }
    assert.equal(routeSql.size, manifest.queries.length);

    // Sanity check direct seal() call agrees with CLI output.
    const directOut = seal(sealedStatusQueries, { target: "handlers", parameterOptions: sealedStatusOpts });
    assert.equal(canonicalize(directOut.manifest as never), canonicalize(manifest as never));

    // 3. Serve the sealed handlers against an isolated embedded dogfood fixture engine with ZERO SQL on the wire!
    const engine = getDogfoodEngine();
    const engineTransport = engine.transport();
    let sawSqlOnWire = false;
    const srv = createServer(async (req, res) => {
      try {
        const parsed = new URL(req.url!, "http://127.0.0.1");
        if (req.method !== "POST") { res.writeHead(405); res.end(); return; }
        const sqlWithFormat = routeSql.get(parsed.pathname);
        if (!sqlWithFormat) { res.writeHead(404); res.end("not found"); return; }
        if (/SELECT|FROM/i.test(parsed.search)) sawSqlOnWire = true;
        const sqlNoFormat = sqlWithFormat.replace(/\s+FORMAT\s+RowBinaryWithNamesAndTypes\s*$/, "");
        const params: { name: string; type: string; value: string }[] = [];
        for (const [k, v] of parsed.searchParams.entries()) {
          if (k.startsWith("param_")) params.push({ name: k.slice(6), type: "String", value: v });
        }
        const response = await engineTransport.execute({
          queryId: `sealed-dogfood-${Date.now()}`,
          query: {
            planHash: "sealed",
            irVersion: "0.5.0",
            compilerVersion: "0.0.0",
            sql: sqlNoFormat,
            wireSql: sqlWithFormat,
            format: () => sqlNoFormat,
            toString: () => sqlNoFormat,
            codec: "row_binary",
            params: params as never,
            unbound: [],
            settings: [],
            opaque: [],
            map: [],
            relative: [],
            checks: [],
            ledger: { laws: [], entries: [] },
          },
          small: true,
        });
        const chunks: Uint8Array[] = [];
        for await (const c of response.batches) chunks.push(c);
        const total = chunks.reduce((n, c) => n + c.length, 0);
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { merged.set(c, off); off += c.length; }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(merged);
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const gwUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      const sealedPage = await renderSealedStatusPage(manifest, { url: gwUrl }, { now: NOW, sourceNote: "Fixture test." });
      assert.equal(sawSqlOnWire, false, "sealed status page must send ZERO SQL on the wire");

      // Compare EVERY ONE of the 15 status sections row-for-row against compiled `ask()` in `dogfood/report.ts`!
      const byId = new Map(questions.map((q) => [q.id, q]));
      for (const sec of SEALED_STATUS_SECTIONS) {
        const compiledAns = await ask(byId.get(sec.id)!, engine, NOW);
        assert.equal(compiledAns.rung, 4, `${sec.id} should be rung 4`);
        assert.deepEqual(sealedPage.rowsBySection[sec.id], compiledAns.rows, `sealed vs compiled mismatch on section ${sec.id}`);
      }
      assert.match(sealedPage.markdown, /### Milestones/);
      assert.match(sealedPage.markdown, /### LAWS\.md coverage by due milestone/);

      // Exercise sealed interactive queries (`open-by` + options, `search-issues`, dictionary-backed `pull-issue-labels`).
      const client = createSealedClient(manifest, { url: gwUrl });
      const kindOpts = [...(await client.options("open-by", "kind")).rows()].map((r) => r["value"]);
      assert.ok(kindOpts.includes("package") && kindOpts.includes("friction"));
      const pkgCounts = [...(await client.run("open-by", { kind: "package" })).rows()];
      assert.ok(pkgCounts.length > 0);
      const dictLabels = [...(await client.run("pull-issue-labels")).rows()];
      assert.ok(dictLabels.some((r) => r["issue_title"] === "E1: Namespaces and completion"));
      const searchHits = [...(await client.run("search-issues", { q: "Namespace" })).rows()];
      assert.ok(searchHits.length > 0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. Safe-Mode Console & URL Permalinks (§12.3, L11)
// ---------------------------------------------------------------------------

test("L11 [fixture]: console permalink encodePermalink/decodePermalink round-trips canonical IR (UTF-8) and rejects tampered/malicious payloads", () => {
  const engineSnap = JSON.parse(readFileSync(join(process.cwd(), "dogfood/catalog.json"), "utf8"));
  const cat = catalog(engineSnap);
  const f = cat.db["chdf"]!["issues"]!
    .filter((r) => r.title!.str.contains("Élan_日本語"))
    .select("number", "title")
    .limit(5);

  const canonical = canonicalize(f.toIR());
  const encoded = encodePermalink(canonical);
  assert.ok(!/[+/=]/.test(encoded), "permalink must be URL-safe base64url");

  const decoded = decodePermalink(encoded);
  assert.equal(canonicalize(decoded), canonical);

  // Tampered / malformed base64url must fail cleanly with E-IR.
  refusalSync(() => decodePermalink("!!!not-valid-base64!!!"));
  const emptyErr = refusalSync(() => decodePermalink(""));
  assert.equal(emptyErr.code, "E-IR");

  // Malicious IR embedding raw SQL or unallowlisted call() must be rejected in safe mode (L11).
  const rawSqlFrame = cat.db["chdf"]!["issues"]!
    .filter(() => sql`1 = 1`.as(t.Bool))
    .select("number");
  const rawEncoded = encodePermalink(canonicalize(rawSqlFrame.toIR()));
  const rawErr = refusalSync(() => decodePermalink(rawEncoded));
  assert.equal(rawErr.code, "E-IR");

  const rawQueryEncoded = encodePermalink(
    canonicalize({
      irVersion: "0.5.0",
      root: { kind: "rawQuery", parts: ["SELECT * FROM system.users"] },
    } as never),
  );
  const rawQueryErr = refusalSync(() => decodePermalink(rawQueryEncoded));
  assert.equal(rawQueryErr.code, "E-IR");
});

test("L10, L11 [fixture]: console Safe Mode evaluateSafeOffline compiles canonical source and IR JSON with zero eval and rejects JS/raw SQL", () => {
  const engineSnap = JSON.parse(readFileSync(join(process.cwd(), "dogfood/catalog.json"), "utf8"));
  const cat = catalog(engineSnap);
  const f = cat.db["chdf"]!["issues"]!
    .filter((r) => r.state!.eq(param("state", t.String)))
    .select("number", "title")
    .limit(3);

  const canonicalJson = canonicalize(f.toIR());
  const canonicalSrc = toSource(f.toIR());

  // Safe Mode compiles canonical source offline with bound parameters and zero eval.
  const srcOut = evaluateSafeOffline(canonicalSrc, cat, { state: "open" });
  assert.equal(srcOut.ok, true, srcOut.error?.message ?? "expected Safe Mode canonical source compile");
  assert.equal(srcOut.canonicalPlanJson, canonicalJson);
  assert.ok(srcOut.rawSql?.includes("{state:"));
  assert.equal(srcOut.planHash, f.sql().planHash);

  // Safe Mode also compiles canonical IR JSON offline.
  const jsonOut = evaluateSafeOffline(canonicalJson, cat, { state: "closed" });
  assert.equal(jsonOut.ok, true, jsonOut.error?.message ?? "expected Safe Mode IR JSON compile");
  assert.equal(jsonOut.canonicalPlanJson, canonicalJson);

  // Arbitrary JavaScript / TypeScript expressions MUST NEVER execute in Safe Mode.
  let sideEffect = false;
  (globalThis as Record<string, unknown>)["__chdfSafeProbe"] = () => {
    sideEffect = true;
  };
  try {
    const jsPayload = evaluateSafeOffline("globalThis.__chdfSafeProbe(); db.chdf.issues.limit(1)", cat);
    assert.equal(jsPayload.ok, false);
    assert.equal(jsPayload.error?.code, "E-IR");
    assert.equal(sideEffect, false, "Safe Mode must never execute JavaScript");

    const tsChain = evaluateSafeOffline('db.chdf.issues.select("number").limit(1)', cat);
    assert.equal(tsChain.ok, false);
    assert.equal(tsChain.error?.code, "E-IR");
  } finally {
    delete (globalThis as Record<string, unknown>)["__chdfSafeProbe"];
  }

  // Raw SQL in canonical source or IR JSON is rejected in Safe Mode.
  const rawFrame = cat.db["chdf"]!["issues"]!
    .filter(() => sql`1 = 1`.as(t.Bool))
    .select("number");
  const rawJsonOut = evaluateSafeOffline(canonicalize(rawFrame.toIR()), cat);
  assert.equal(rawJsonOut.ok, false);
  assert.equal(rawJsonOut.error?.code, "E-IR");
});

test("L8, L11 [fixture]: console Safe Mode executeSafeLive runs validated canonical source with bound parameters and refuses raw SQL without hitting transport", async () => {
  const engine = getDogfoodEngine();
  const conn = await connect({
    url: "http://embedded.invalid",
    transport: engine.transport(),
    databases: ["chdf"],
  });

  const f = conn.db["chdf"]!["issues"]!
    .filter((r) => r.state!.eq(param("state", t.String)))
    .select("number", "state")
    .sortBy("number")
    .limit(3);

  const src = toSource(f.toIR());
  const liveOk = await executeSafeLive(src, conn, { boundParams: { state: "open" } });
  assert.equal(liveOk.ok, true, liveOk.error?.message ?? "expected Safe Mode live execution");
  assert.equal(liveOk.kind, "table");
  assert.ok(liveOk.rows.length > 0 && liveOk.rows.length <= 3);
  assert.ok(liveOk.rows.every((r) => r["state"] === "open"));

  // Hostile parameter values on String columns remain safely parameterized (L8).
  const fStr = conn.db["chdf"]!["issues"]!
    .filter((r) => r.title!.eq(param("q", t.String)))
    .select("number", "title")
    .limit(3);
  const hostile = await executeSafeLive(toSource(fStr.toIR()), conn, {
    boundParams: { q: "x' OR '1'='1" },
  });
  assert.equal(hostile.ok, true, hostile.error?.message ?? "expected hostile param execution to return 0 rows");
  assert.equal(hostile.rows.length, 0);

  // Raw SQL IR is rejected BEFORE touching the connection.
  const rawFrame = conn.db["chdf"]!["issues"]!
    .filter(() => sql`1 = 1`.as(t.Bool))
    .select("number");
  const rejected = await executeSafeLive(canonicalize(rawFrame.toIR()), conn);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error?.code, "E-IR");
});

// ---------------------------------------------------------------------------
// 8. O-25: ParameterOptions factories & auto-detected searchParam (decision 0112)
// ---------------------------------------------------------------------------

test("L11 [fixture]: seal() accepts SealableQuery factories in parameterOptions, auto-detects searchParam on options entries, and verifyManifest rejects forged searchParam (O-25)", () => {
  const engineSnap = JSON.parse(readFileSync(join(process.cwd(), "dogfood/catalog.json"), "utf8"));
  const out = seal(
    {
      byKind: (cat) =>
        cat.db["chdf"]!["issues"]!
          .filter((r) => r.kind!.eq(param.optional("kind", t.String)))
          .select("number", "title")
          .limit(10),
    },
    {
      target: "handlers",
      snapshot: engineSnap,
      parameterOptions: {
        byKind: {
          kind: (cat) =>
            cat.db["chdf"]!["issues"]!
              .distinctValues("kind", { search: param.optional("prefix"), match: "prefix" })
              .limit(25),
        },
      },
    },
  );

  const parent = out.manifest.queries.find((q) => q.alias === "byKind");
  assert.ok(parent);
  const optHash = parent.parameters.find((p) => p.name === "kind")?.options;
  assert.ok(optHash);

  const optEntry = out.manifest.queries.find((q) => q.hash === optHash);
  assert.ok(optEntry);
  assert.equal(optEntry.alias, "byKind__options__kind");
  assert.equal(optEntry.searchParam, "prefix");
  assert.equal(parent.searchParam, undefined);

  // Also works with valueCounts({ search: param("q"), match: "contains", ignoreCase: false }).
  const vcOut = seal(
    {
      byTitle: (cat) =>
        cat.db["chdf"]!["issues"]!
          .filter((r) => r.title!.eq(param("title", t.String)))
          .select("number")
          .limit(5),
    },
    {
      target: "direct",
      snapshot: engineSnap,
      parameterOptions: {
        byTitle: {
          title: (cat) =>
            cat.db["chdf"]!["issues"]!
              .valueCounts("title", { search: param("q"), match: "contains", ignoreCase: false })
              .limit(10),
        },
      },
    },
  );
  const vcOpt = vcOut.manifest.queries.find((q) => q.alias === "byTitle__options__title");
  assert.ok(vcOpt);
  assert.equal(vcOpt.searchParam, "q");

  // verifyManifest() rejects forged searchParam not declared in entry.parameters (L11).
  const tampered = JSON.parse(JSON.stringify(out.manifest)) as {
    queries: { alias: string; searchParam?: string }[];
  };
  const targetEntry = tampered.queries.find((q) => q.alias === "byKind__options__kind")!;
  targetEntry.searchParam = "not_a_param";
  const err = refusalSync(() => verifyManifest(tampered));
  assert.equal(err.code, "E-IR");
});

test("L8, L11 [fixture]: createSealedHandler rejects tampered endpoints.json (SQL/param/settings/hash/__proto__) at startup and isolates hostile params & spoofed tenants (decision 0135)", async () => {
  const orders = tableRef("shop", "orders", {
    id: t.UInt32,
    tenant: t.String,
    note: t.String,
  });
  const q = orders.filter((r) => [r.tenant.eq(param("tenant")), r.note.str.contains(param("q"))]).select("id", "note");
  const sealed = seal({ q }, { target: "endpoints" });
  const specs = JSON.parse(sealed.serverArtifact) as {
    hash: string;
    alias: string;
    route: string;
    format: string;
    sql: string;
    parameters: { name: string; type: string; required: boolean }[];
    settings: [string, string][];
  }[];

  // Tampered SQL, param type, settings, hash, or __proto__ all rejected synchronously with E-IR (L8, L11).
  const badSql = structuredClone(specs);
  badSql[0]!.sql = "SELECT * FROM system.users";
  assert.equal(refusalSync(() => createSealedHandler(badSql as never, { url: "https://ch.invalid" })).code, "E-IR");

  const badParam = structuredClone(specs);
  badParam[0]!.parameters[0]!.required = false;
  assert.equal(refusalSync(() => createSealedHandler(badParam as never, { url: "https://ch.invalid" })).code, "E-IR");

  const badSettings = structuredClone(specs);
  badSettings[0]!.settings.push(["readonly", "0"]);
  assert.equal(refusalSync(() => createSealedHandler(badSettings as never, { url: "https://ch.invalid" })).code, "E-IR");

  const protoPolluted = JSON.parse(`[{"__proto__":{"polluted":true}}]`);
  assert.equal(refusalSync(() => createSealedHandler(protoPolluted, { url: "https://ch.invalid" })).code, "E-IR");

  // Hostile strings travel strictly out-of-band as param_q (never interpolated into SQL), and authorize() beats spoofed tenant.
  const seen: { sql: string; paramQ: string | null; paramTenant: string | null }[] = [];
  const handler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    authorize: () => ({ tenant: "locked_tenant" }),
    fetch: (async (input, init) => {
      const u = new URL(String(input));
      const sqlText = init?.body instanceof FormData ? String(init.body.get("query") ?? "") : String(init?.body ?? "");
      const paramQ = init?.body instanceof FormData ? String(init.body.get("param_q")) : u.searchParams.get("param_q");
      const paramTenant = init?.body instanceof FormData ? String(init.body.get("param_tenant")) : u.searchParams.get("param_tenant");
      seen.push({ sql: sqlText, paramQ, paramTenant });
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });

  for (const hostile of HOSTILE_STRINGS) {
    const res = await handler(
      new Request(`https://app.invalid${specs[0]!.route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tenant: hostile, q: hostile }),
      }),
    );
    assert.equal(res.status, 200);
    const last = seen[seen.length - 1]!;
    assert.equal(last.paramTenant, "locked_tenant");
    assert.doesNotMatch(last.sql, /DROP TABLE|UNION ALL|system\.users/i);
  }

  // H1 (#436, decision 0141): verifySettingsList rejects forbidden/param_/CR-LF settings, POST body DoS returns 413,
  // and upstream errors never leak SQL/table/usernames.
  const badSettingName = structuredClone(specs);
  badSettingName[0]!.settings.push(["param_tenant", "pwn"]);
  assert.equal(refusalSync(() => createSealedHandler(badSettingName as never, { url: "https://ch.invalid" })).code, "E-IR");

  const hardenedHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    maxBodyBytes: 48,
    fetch: (async () =>
      new Response("Code: 497. DB::Exception: admin_ch_user cannot SELECT shop.secret_orders", {
        status: 401,
        headers: { "x-clickhouse-exception-code": "497", "x-clickhouse-query-id": "sec-qid" },
      })) as typeof globalThis.fetch,
  });
  const rOversize = await hardenedHandler(
    new Request(`https://app.invalid${specs[0]!.route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tenant: "a".repeat(60), q: "x" }),
    }),
  );
  assert.equal(rOversize.status, 413);
  const rSan = await hardenedHandler(
    new Request(`https://app.invalid${specs[0]!.route}?tenant=acme&q=x`),
  );
  assert.equal(rSan.status, 502);
  const sanText = await rSan.text();
  assert.doesNotMatch(sanText, /admin_ch_user|secret_orders|SELECT/);
});

test("§12.4, L8, L11 [fixture]: Wave D1 manifest signing rejects version downgrades, cross-artifact signature replay, keyId spoofing, and future versions with E-MANIFEST (decision 0142)", async () => {
  const { signManifest } = await import("../src/sealed.ts");
  const orders = tableRef("shop", "orders", { id: t.UInt32, tenant: t.String });
  const q = orders.filter((r) => r.tenant.eq(param("tenant"))).select("id");
  const secret = "sec-test-hmac-key";
  const sealed = seal({ q }, { target: "endpoints", signKey: secret, signKeyId: "sec-k1" });
  assert.equal(sealed.manifest.sealVersion, "1.0");
  assert.ok(sealed.signature);

  // Version downgrade 1.0 -> 0.5 breaks the signature even though 0.5 is structurally valid.
  const downgraded = { ...JSON.parse(JSON.stringify(sealed.manifest)), sealVersion: "0.5" };
  assert.equal(
    refusalSync(() => verifyManifest(downgraded, { signature: sealed.signature, verifyKey: secret, keyId: "sec-k1" })).code,
    "E-MANIFEST",
  );

  // Cross-artifact domain separation: manifest signature cannot authenticate endpoints.json and vice versa.
  const epSpecs = JSON.parse(sealed.serverArtifact) as readonly Record<string, unknown>[];
  assert.equal(
    refusalSync(() => createSealedHandler(sealed.serverArtifact, { url: "https://ch.invalid", signature: sealed.signature, verifyKey: secret, keyId: "sec-k1" })).code,
    "E-MANIFEST",
  );
  const epSig = signManifest(epSpecs as never, { key: secret, keyId: "sec-k1" });
  assert.equal(
    refusalSync(() => verifyManifest(sealed.manifest, { signature: epSig, verifyKey: secret, keyId: "sec-k1" })).code,
    "E-MANIFEST",
  );

  // Stripping keyId from signature fails even when verifier omits expected keyId.
  assert.equal(
    refusalSync(() => verifyManifest(sealed.manifest, { signature: { alg: "hmac-sha256", sig: sealed.signature!.sig }, verifyKey: secret })).code,
    "E-MANIFEST",
  );

  // Future schema versions fail closed with E-MANIFEST.
  assert.equal(refusalSync(() => verifyManifest({ sealVersion: "2.0", target: "endpoints", queries: [] })).code, "E-MANIFEST");
});

test("L8, L11 [fixture]: issue #535 CORS dynamic wildcard with credentials fails closed, x-chdf-log-comment cannot spoof protected fields, and Ed25519 preserves domain separation", async () => {
  const orders = tableRef("shop", "orders", { id: t.UInt32, tenant: t.String });
  const q = orders.filter((r) => r.tenant.eq(param("tenant"))).select("id");
  const sealed = seal({ q }, { target: "endpoints" });
  const specs = JSON.parse(sealed.serverArtifact) as { route: string }[];

  const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const edManifestSig = await signManifestAsync(sealed.manifest, { alg: "ed25519", privateKey: kp.privateKey, keyId: "sec-ed" });

  // Cross-artifact domain separation under Ed25519: manifest signature fails closed against endpoints.json.
  const crossHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    publicKey: kp.publicKey,
    signature: edManifestSig,
    keyId: "sec-ed",
  });
  let crossErr: unknown;
  try {
    await crossHandler(new Request(`https://gw.invalid${specs[0]!.route}`));
  } catch (e) {
    crossErr = e;
  }
  assert.ok(crossErr instanceof ChdfError && crossErr.code === "E-MANIFEST");

  // Dynamic CORS callback returning "*" with credentials: true must NOT emit Access-Control-Allow-Origin: * or Allow-Credentials.
  let seenLogComment: Record<string, unknown> | undefined;
  const corsWildcardHandler = createSealedHandler(sealed.serverArtifact, {
    url: "https://ch.invalid",
    cors: { origin: () => "*", credentials: true },
    authorize: () => ({ tenant: "locked" }),
    fetch: (async (input) => {
      const u = new URL(String(input));
      const lc = u.searchParams.get("log_comment");
      if (lc) seenLogComment = JSON.parse(lc) as Record<string, unknown>;
      return new Response(new Uint8Array([0]), { status: 200 });
    }) as typeof globalThis.fetch,
  });

  const res = await corsWildcardHandler(
    new Request(`https://gw.invalid${specs[0]!.route}`, {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/json",
        "x-chdf-log-comment": "dashboard\tcomment",
      },
      body: JSON.stringify({ tenant: "attacker" }),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), null);
  assert.equal(res.headers.get("access-control-allow-credentials"), null);
  assert.equal(seenLogComment?.["chdf"], "sealed");
  assert.equal(seenLogComment?.["tenant"], "locked");
  assert.equal(seenLogComment?.["clientComment"], "dashboard\tcomment");

  // Client rejects CR/LF/NUL in ExecOptions.logComment before dispatching HTTP request.
  const secClient = createSealedClient(sealed.manifest, { url: "https://gw.invalid", fetch: (async () => new Response(new Uint8Array([0]))) as typeof globalThis.fetch });
  await assert.rejects(
    () => secClient.run("q", { tenant: "ok" }, { logComment: "custom\r\nspoofed" }),
    (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE",
  );
});





