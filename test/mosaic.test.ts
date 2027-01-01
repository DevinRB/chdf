// Wave F7 tests (issue #752, ADR 0249):
// @chdf/chdf/mosaic hybrid pre-agg connector (Measure.kind safety), TanStack DB descriptors,
// static bundle sealing (`target: "static"` + createStaticSealedClient), URL state serialization,
// zero-CDN Tufte-slate Explore UI handler (CSP/XSS), and startExploreServer / chdf explore|studio.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { decodeArrowStream, encodeArrowStream } from "../src/arrow.ts";
import { runCli } from "../src/cli.ts";
import { startExploreServer } from "../src/explore.ts";
import { catalog, createModel, t, tableRef, type CatalogSnapshot, type Table } from "../src/index.ts";
import { fromRows } from "../src/io.ts";
import {
  createExploreHandler,
  createHybridPreaggConnector,
  requestToSearchParams,
  searchParamsToRequest,
  type MosaicArrowTableLike,
} from "../src/mosaic.ts";
import { sealedCollectionOptions, semanticCollectionOptions } from "../src/react.ts";
import { seal } from "../src/seal.ts";
import {
  createEndpointTransport,
  createStaticSealedClient,
  verifyManifest,
  type StaticSealBundle,
} from "../src/sealed.ts";
import { connectLocal } from "../src/chdb.ts";
import { defineTable, executeDdlStatements, snapshotFromTables } from "../src/ddl.ts";

const makeTempDir = (): string => mkdtempSync(join(tmpdir(), "chdf-f7-"));

const SALES_ROWS = [
  { day: "2026-01-01", region: "us", product: "pro", revenue: 100, orders: 10, converted: 2, visitors: 20, balance: 500, uniq_users: 8 },
  { day: "2026-01-01", region: "eu", product: "pro", revenue: 200, orders: 20, converted: 1, visitors: 10, balance: 700, uniq_users: 9 },
  { day: "2026-01-02", region: "us", product: "starter", revenue: 50, orders: 5, converted: 18, visitors: 90, balance: 620, uniq_users: 40 },
  { day: "2026-01-02", region: "eu", product: "starter", revenue: 150, orders: 15, converted: 3, visitors: 30, balance: 810, uniq_users: 12 },
] as const;

const SALES_SNAPSHOT: CatalogSnapshot = snapshotFromTables([
  defineTable({
    database: "analytics",
    name: "sales",
    columns: { day: t.String, region: t.String, revenue: t.Float64, orders: t.Int64 },
    engine: "MergeTree",
    orderBy: ["day", "region"],
  }),
]);

test("L10 [fixture]: (#752) @chdf/chdf/mosaic has zero @uwdata/mosaic-core, node:*, or static Arrow imports", () => {
  const src = readFileSync(resolve("src/mosaic.ts"), "utf8");
  assert.doesNotMatch(src, /from\s+["']@uwdata\/mosaic/);
  assert.doesNotMatch(src, /from\s+["']@uwdata\/flechette/);
  assert.doesNotMatch(src, /from\s+["']node:/);
  assert.doesNotMatch(src, /from\s+["']\.\/arrow\.ts["']/);

  const sealedSrc = readFileSync(resolve("src/sealed.ts"), "utf8");
  assert.doesNotMatch(sealedSrc, /from\s+["']node:/);
  assert.doesNotMatch(sealedSrc, /from\s+["']\.\/(?:sql|expr|bind|frame|load|catalog|arrow|local|model)\.ts["']/);
});

test("L8, L10 [fixture]: (#752) createHybridPreaggConnector hydrates once and enforces Measure.kind re-aggregation safety", async () => {
  let remoteCalls = 0;
  const fakeSealed = {
    manifest: { sealVersion: "1.0", target: "static", queries: [] },
    call: () => ({}),
    async run(id: string): Promise<Table> {
      assert.equal(id, "cube");
      remoteCalls++;
      return fromRows(SALES_ROWS as unknown as Record<string, unknown>[]) as unknown as Table;
    },
  };

  const connector = createHybridPreaggConnector(fakeSealed as never, {
    queryId: "cube",
    dimensions: ["day", "region", "product"],
    timeColumn: "day",
    measures: {
      revenue: { kind: "additive" },
      cvr: { kind: "ratio", numerator: "converted", denominator: "visitors", scale: 100 },
      balance: { kind: "snapshot", entityKey: ["region"] },
      uniq_users: { kind: "nonAdditive", reason: "distinct count" },
      broken_ratio: { kind: "ratio", numerator: "missing_num", denominator: "visitors" },
    },
  });

  // First query hydrates remotely once; subsequent brush queries run locally.
  const overall = (await connector.query({
    type: "json",
    measures: ["revenue", "cvr", { name: "latest_balance", column: "balance", agg: "last" }, { name: "peak_users", column: "uniq_users", agg: "max" }],
  })) as Record<string, unknown>[];
  assert.equal(overall.length, 1);
  assert.equal(overall[0]!["revenue"], 500);
  // Ratio MUST be (2+1+18+3)/(20+10+90+30)*100 = 24/150*100 = 16, NOT average of individual rates (10+10+20+10)/4 = 12.5!
  assert.equal(overall[0]!["cvr"], 16);
  assert.equal(overall[0]!["peak_users"], 40);
  assert.equal(remoteCalls, 1);

  // Brush filter across regions runs locally without extra remote queries.
  const byRegion = (await connector.query({
    type: "json",
    filter: { region: "us" },
    groupBy: ["product"],
    measures: ["revenue", "cvr"],
    orderBy: [{ by: "revenue", dir: "desc" }],
  })) as Record<string, unknown>[];
  assert.deepEqual(
    byRegion.map((r) => [r["product"], r["revenue"], r["cvr"]]),
    [["pro", 100, 10], ["starter", 50, 20]],
  );
  assert.equal(remoteCalls, 1);

  // Verify stats track 1 remote query vs multiple local queries.
  const st = connector.stats();
  assert.equal(st.remoteQueries, 1);
  assert.equal(st.localQueries, 2);
  assert.equal(st.cubeRows, 4);
  assert.equal(st.hydrated, true);

  // Ratio with zero denominator returns null safely.
  const emptyRatio = (await connector.query({
    type: "json",
    filter: [{ col: "region", op: "eq", value: "apac" }],
    measures: ["cvr"],
  })) as Record<string, unknown>[];
  assert.equal(emptyRatio[0]!["cvr"], null);

  // Missing ratio numerator/denominator throws E-ROLE.
  await assert.rejects(
    () => connector.query({ type: "json", measures: ["broken_ratio"] }),
    { code: "E-ROLE" },
  );

  // Snapshot summed across multiple time bins throws E-ROLE, single time bin succeeds.
  await assert.rejects(
    () => connector.query({ type: "json", measures: [{ name: "balance", agg: "sum" }] }),
    { code: "E-ROLE" },
  );
  const singleDaySnap = (await connector.query({
    type: "json",
    filter: { day: "2026-01-02" },
    measures: [{ name: "balance", agg: "sum" }],
  })) as Record<string, unknown>[];
  assert.equal(singleDaySnap[0]!["balance"], 1430);

  // Non-additive measure forbids sum/mean/avg with E-ROLE, permits min/max/count.
  await assert.rejects(
    () => connector.query({ type: "json", measures: [{ name: "uniq_users", agg: "sum" }] }),
    { code: "E-ROLE" },
  );
  await assert.rejects(
    () => connector.query({ type: "json", measures: [{ name: "uniq_users", agg: "mean" }] }),
    { code: "E-ROLE" },
  );

  // SQL read-only parser works for simple SELECT and blocks mutating/injected SQL.
  const sqlRows = (await connector.query({
    type: "json",
    sql: "SELECT region, sum(revenue) AS rev FROM sales WHERE product = 'pro' GROUP BY region ORDER BY rev DESC LIMIT 10",
  })) as Record<string, unknown>[];
  assert.deepEqual(sqlRows, [{ region: "eu", rev: 200 }, { region: "us", rev: 100 }]);
  await assert.rejects(() => connector.query({ type: "exec", sql: "DROP TABLE sales" }), { code: "E-LAW" });
  await assert.rejects(() => connector.query({ type: "json", sql: "SELECT * FROM sales; DROP TABLE sales" }), { code: "E-IR" });
  await assert.rejects(() => connector.query({ type: "json", sql: "SELECT * FROM sales -- comment" }), { code: "E-IR" });
  await assert.rejects(() => connector.query({ type: "json", sql: "SELECT * FROM (SELECT * FROM sales)" }), { code: "E-CAPABILITY" });

  // Arrow outputs (both structural table and IPC bytes).
  const tblLike = (await connector.query({
    type: "arrow",
    arrowFormat: "table",
    groupBy: ["region"],
    measures: ["revenue"],
  })) as MosaicArrowTableLike;
  assert.equal(tblLike.numRows, 2);
  assert.equal(tblLike.numCols, 2);

  const ipcBytes = (await connector.query({
    type: "arrow",
    groupBy: ["region"],
    measures: ["revenue"],
  })) as Uint8Array;
  assert.ok(ipcBytes instanceof Uint8Array && ipcBytes.byteLength > 0);
  const decoded = decodeArrowStream(ipcBytes, {
    queryId: "t",
    planHash: "p",
    complete: true,
    order: "arbitrary",
    approximate: [],
    cache: "none",
    advice: [],
    ledger: { laws: [], entries: [] },
  });
  assert.equal(decoded.numRows, 2);
});

test("L8 [fixture]: (#752) createHybridPreaggConnector works against embedded connectLocal() via connectionTransport()", async () => {
  const conn = await connectLocal({ path: ":memory:" });
  try {
    await executeDdlStatements(conn, [
      "CREATE TABLE t_mosaic (day String, sym String, qty Float64, num Float64, den Float64) ENGINE = Memory",
      "INSERT INTO t_mosaic VALUES ('2026-01-01', 'SPY', 10, 2, 10), ('2026-01-01', 'QQQ', 20, 8, 10)",
    ]);
    const connector = createHybridPreaggConnector(conn, {
      table: "t_mosaic",
      dimensions: ["day", "sym"],
      measures: {
        qty: { kind: "additive" },
        rate: { kind: "ratio", numerator: "num", denominator: "den", scale: 100 },
      },
    });
    const rows = (await connector.query({
      type: "json",
      measures: ["qty", "rate"],
    })) as Record<string, unknown>[];
    assert.equal(rows[0]!["qty"], 30);
    assert.equal(rows[0]!["rate"], 50);
    assert.equal(connector.stats().remoteQueries, 1);

    const brush = (await connector.query({
      type: "json",
      filter: { sym: "SPY" },
      measures: ["qty", "rate"],
    })) as Record<string, unknown>[];
    assert.equal(brush[0]!["qty"], 10);
    assert.equal(brush[0]!["rate"], 20);
    assert.equal(connector.stats().remoteQueries, 1);
    assert.equal(connector.stats().localQueries, 2);
  } finally {
    await conn.disconnect();
  }
});

test("L10 [fixture]: (#752) TanStack DB sealedCollectionOptions and semanticCollectionOptions are zero-dep and lazy", async () => {
  const page1 = fromRows(
    [{ id: 1n, sym: "SPY" }, { id: 2n, sym: "QQQ" }],
    { columns: { id: t.Int64, sym: t.String } },
  ) as unknown as Table;
  const page2 = fromRows(
    [{ id: 3n, sym: "IWM" }],
    { columns: { id: t.Int64, sym: t.String } },
  ) as unknown as Table;
  let calls = 0;
  const runner = {
    manifest: {
      queries: [{ alias: "orders", hash: "0".repeat(64), columns: [{ name: "id", type: "Int64" }, { name: "sym", type: "String" }] }],
    },
    async run(_id: string, params?: Readonly<Record<string, unknown>>) {
      calls++;
      return params?.["after"] ? page2 : page1;
    },
  };

  const colOpts = sealedCollectionOptions<{ id: bigint; sym: string }>(runner, "orders", {
    getKey: "id",
    cursorKeys: ["id"],
    mapCursorParams: (cursor) => (cursor ? { after: cursor } : undefined),
    maxPages: 2,
  }, { staleTime: 5_000 });
  assert.equal(colOpts.id, "orders");
  assert.equal(colOpts["staleTime"], 5_000);
  assert.equal(colOpts.getKey({ id: 42n, sym: "AAPL" }), "42");
  assert.equal(calls, 0, "must not run I/O at construction time (L10)");
  assert.equal(colOpts.schema.source, "sealed");
  assert.equal(colOpts.schema.columns.length, 2);

  const fetched = await colOpts.queryFn();
  assert.equal(fetched.length, 2);
  assert.equal(calls, 1);

  const events: string[] = [];
  const written: unknown[] = [];
  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => { resolveReady = r; });
  const stop = colOpts.sync({
    begin: () => events.push("begin"),
    truncate: () => events.push("truncate"),
    write: (msg) => { written.push(msg.value); },
    commit: () => events.push("commit"),
    markReady: () => { events.push("ready"); resolveReady(); },
  });
  await ready;
  stop();
  assert.deepEqual(events, ["begin", "truncate", "commit", "ready"]);
  assert.equal(written.length, 3, "incremental cursor sync loads both pages");

  // Semantic collection descriptor over real createModel().
  const cat = catalog(SALES_SNAPSHOT);
  const model = createModel(cat, {
    analytics: {
      sales: {
        dimensions: { day: (r: any) => r.day, region: (r: any) => r.region },
        measures: { total_rev: { expr: (r: any) => r.revenue.sum(), role: { kind: "additive" } } },
      },
    },
  });
  const semOpts = semanticCollectionOptions(
    {
      describe: () => model.describe(),
      execute: async () => fromRows([{ region: "us", total_rev: 150 }]) as unknown as Table,
    },
    {
      id: "sales_by_region",
      request: { from: "analytics.sales", by: ["region"], measures: ["total_rev"] },
      getKey: "region",
    },
  );
  assert.equal(semOpts.id, "sales_by_region");
  assert.equal(semOpts.schema.source, "semantic");
  assert.equal(semOpts.schema.measures?.[0]?.roleKind, "additive");
  assert.equal((await semOpts.queryFn()).length, 1);
  assert.throws(() => sealedCollectionOptions(runner, "orders", {}, { queryFn: () => [] }), { code: "E-TYPE" });
});

test("L8, L10, L11 [fixture]: (#752) seal({ target: 'static' }), chdf seal --target static, and createStaticSealedClient()", async () => {
  const frame = tableRef("analytics", "sales", { day: t.String, region: t.String, revenue: t.Float64 })
    .groupBy("region")
    .agg((r) => ({ total_rev: r.revenue.sum() }));

  // Refuses serverOnly params on target "static".
  assert.throws(
    () => seal({ q: frame.filter((r) => r.region.eq(t.String ? ("us" as never) : ("" as never))) }, { target: "static", serverParams: ["tenant"] }),
    { code: "E-CAPABILITY" },
  );

  // Seal JSON static bundle with HMAC signature.
  const out = seal(
    { by_region: frame },
    {
      target: "static",
      staticData: { by_region: [{ region: "us", total_rev: 150 }, { region: "eu", total_rev: 350 }] },
      signKey: "static-secret",
      signKeyId: "k-static",
      now: "2026-01-01T00:00:00Z",
    },
  );
  assert.equal(out.manifest.target, "static");
  assert.ok(out.staticBundle);
  const entry = out.manifest.queries[0]!;
  assert.ok(!("sql" in entry), "static manifest must not leak raw SQL");

  // createEndpointTransport rejects static manifests.
  assert.throws(() => createEndpointTransport({ manifest: out.manifest, url: "https://example.invalid" }), { code: "E-CAPABILITY" });

  // Path traversal rejected in verifyManifest().
  const badManifest = JSON.parse(JSON.stringify(out.manifest));
  badManifest.queries[0].artifact = "../secret.json";
  assert.throws(() => verifyManifest(badManifest), { code: "E-IR" });

  // Tampered bundleHash rejected.
  const tampered: StaticSealBundle = JSON.parse(JSON.stringify(out.staticBundle));
  (tampered.datasets[entry.hash] as unknown as { rows: { total_rev: number }[] }).rows[0]!.total_rev = 999999;
  assert.throws(() => createStaticSealedClient(tampered), { code: "E-MANIFEST" });

  // Wrong HMAC key rejected.
  assert.throws(
    () => createStaticSealedClient(out.staticBundle!, { verifyKey: "wrong-key" }),
    { code: "E-MANIFEST" },
  );

  // Valid client serves embedded rows with zero server.
  const client = createStaticSealedClient(JSON.stringify(out.staticBundle), {
    verifyKey: "static-secret",
    keyId: "k-static",
  });
  const tbl = await client.run("by_region");
  assert.equal(tbl.numRows, 2);
  assert.equal(tbl.toObjects()[0]!["region"], "us");
  assert.equal(await client.scalar("by_region", { column: "total_rev" }), 150);
  const streamed: Table[] = [];
  for await (const b of client.stream("by_region")) streamed.push(b);
  assert.equal(streamed.length, 1);
  assert.ok(client.cache.stats().misses >= 1);
  await client[Symbol.asyncDispose]();

  // Arrow static bundle round-trip (via codec registered by src/arrow.ts import).
  const arrowTbl = fromRows(
    [{ region: "us", total_rev: 150 }],
    { columns: { region: t.String, total_rev: t.Float64 } },
  ) as unknown as Table;
  const arrowBytes = encodeArrowStream(arrowTbl);
  const arrowOut = seal(
    { by_region: frame },
    { target: "static", staticFormat: "arrow", staticData: { by_region: arrowBytes } },
  );
  const arrowClient = createStaticSealedClient(arrowOut.staticBundle!);
  const arrowBack = await arrowClient.run("by_region");
  assert.equal(arrowBack.numRows, 1);
  assert.equal(arrowBack.toObjects()[0]!["total_rev"], 150);

  // Variant-strict static bundle prevents leaking unrequested parameter combinations (L11).
  const dir = makeTempDir();
  try {
    const modPath = join(dir, "queries.mjs");
    const dataPath = join(dir, "data.json");
    const outDir = join(dir, "dist-static");
    writeFileSync(
      modPath,
      `import { tableRef, t } from ${JSON.stringify(resolve("src/index.ts"))};\n` +
        `export const by_region = tableRef("analytics", "sales", { region: t.String, revenue: t.Float64 }).groupBy("region").agg((r) => ({ total_rev: r.revenue.sum() }));\n`,
    );
    writeFileSync(dataPath, JSON.stringify({ by_region: [{ region: "us", total_rev: 150 }] }));
    let stdout = "";
    let stderr = "";
    const code = await runCli(
      ["seal", modPath, "--target", "static", "--static-data", dataPath, "--out", outDir, "--json"],
      {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      },
    );
    assert.equal(code, 0, stderr);
    const parsed = JSON.parse(stdout) as { ok: boolean; targets: string[] };
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.targets, ["static"]);
    assert.equal(existsSync(join(outDir, "manifest.json")), true);
    assert.equal(existsSync(join(outDir, "static-bundle.json")), true);
    const diskBundle = readFileSync(join(outDir, "static-bundle.json"), "utf8");
    const diskClient = createStaticSealedClient(diskBundle);
    assert.equal((await diskClient.run("by_region")).numRows, 1);

    // Lazy fetch fallback via baseUrl when dataset omitted from bundle.
    const slimOut = seal({ by_region: frame }, { target: "static" });
    const slimBundle = slimOut.staticBundle!;
    const lazyClient = createStaticSealedClient(slimBundle, {
      baseUrl: "https://static.example.invalid/sealed",
      fetch: async (url) => {
        assert.ok(String(url).includes(`/data/${slimBundle.manifest.queries[0]!.hash}.json`));
        return new Response(JSON.stringify([{ region: "eu", total_rev: 350 }]), { status: 200 });
      },
    });
    assert.equal((await lazyClient.run("by_region")).toObjects()[0]!["region"], "eu");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L8, L10, L11 [fixture]: (#752) requestToSearchParams and searchParamsToRequest round-trip safely and enforce policies", () => {
  const req = {
    from: "analytics.sales",
    by: ["region", "product"],
    measures: ["revenue"],
    where: [{ col: "region", op: "eq" as const, value: "us" }],
    orderBy: [{ by: "revenue", dir: "desc" as const }],
    limit: 25,
    offset: 5,
    totals: true,
  };
  const sp = requestToSearchParams(req);
  const back = searchParamsToRequest(sp);
  assert.deepEqual(back, req);

  // Deterministic sorted keys.
  const keys = [...sp.keys()];
  assert.deepEqual(keys, [...keys].sort());

  // Injection & malformed inputs rejected.
  assert.throws(() => searchParamsToRequest("from=events;DROP%20TABLE%20x"), { code: "E-TYPE" });
  assert.throws(() => searchParamsToRequest("from=events&where=%7Bbad"), { code: "E-IR" });
  assert.throws(() => searchParamsToRequest("from=events&where=%5B%7B%22col%22%3A%22x%22%2C%22op%22%3A%22eval%22%7D%5D"), { code: "E-IR" });
  assert.throws(() => searchParamsToRequest(JSON.parse('{"from":"events","__proto__":"bad"}')), { code: "E-TYPE" });
  assert.throws(() => requestToSearchParams({ from: "events", limit: Number.NaN }), { code: "E-TYPE" });
  assert.throws(() => searchParamsToRequest("from=events&limit=500", undefined, { maxLimit: 100 }), { code: "E-BUDGET" });

  // Delegates to validateRequest(model, raw, policy) when SemanticModel is supplied.
  const model = createModel(catalog(SALES_SNAPSHOT), {
    analytics: {
      sales: {
        dimensions: { day: (r: any) => r.day, region: (r: any) => r.region },
        measures: { total_rev: { expr: (r: any) => r.revenue.sum(), role: { kind: "additive" } } },
      },
    },
  });
  const validated = searchParamsToRequest("from=analytics.sales&by=region&measures=total_rev&limit=10", model, { maxLimit: 50 });
  assert.equal(validated.from, "analytics.sales");
  assert.throws(
    () => searchParamsToRequest("from=analytics.sales&by=region&measures=total_rev&limit=100", model, { maxLimit: 50 }),
    { code: "E-BUDGET" },
  );
});

test("L8, L10 [fixture]: (#752) createExploreHandler serves zero-CDN CSP-safe Tufte-slate HTML, escapes XSS, and honors Measure.kind", async () => {
  const xssTitle = `Sales <script>alert(1)</script> & "Friends"`;
  const xssRow = {
    day: "2026-01-01",
    region: `</script><img src=x onerror=alert(2)>`,
    revenue: 100,
    converted: 10,
    visitors: 50,
  };
  const handler = createExploreHandler(
    {
      tables: [
        {
          name: "sales",
          rows: [xssRow, { day: "2026-01-02", region: "eu", revenue: 200, converted: 30, visitors: 150 }],
          dimensions: ["day", "region"],
          measures: [
            { name: "revenue", column: "revenue", kind: "additive" },
            { name: "cvr", kind: "ratio", numerator: "converted", denominator: "visitors", scale: 100 },
          ],
          timeColumn: "day",
        },
      ],
      ops: {
        tables: [{ database: "analytics", table: "sales", engine: "MergeTree", columns: 5, sortingKey: ["day", "region"] }],
        migrations: { statements: ["ALTER TABLE analytics.sales ADD COLUMN note String"] },
      },
    },
    { title: xssTitle },
  );

  const htmlRes = await handler(new Request("https://explore.example.invalid/"));
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get("content-security-policy") ?? "";
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(htmlRes.headers.get("x-frame-options"), "DENY");
  assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");

  const html = await htmlRes.text();
  // Zero external CDN script/link/img URLs.
  assert.doesNotMatch(html, /<(?:script|link|img)[^>]+(?:src|href)=["']https?:/i);
  assert.doesNotMatch(html, /@import\s+url\(["']?https?:/i);
  // Strict XSS escaping.
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(!html.includes("<img src=x onerror=alert(2)>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  // Verify CSP script hash matches exact inline script body.
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch);
  const expectedHash = createHash("sha256").update(scriptMatch[1]!).digest("base64");
  assert.ok(csp.includes(`'sha256-${expectedHash}'`));

  // Verify KPI API recomputes ratio (40/200 * 100 = 20) instead of summing/averaging.
  const kpiRes = await handler(new Request("https://explore.example.invalid/api/kpis?from=sales"));
  assert.equal(kpiRes.status, 200);
  const kpiData = (await kpiRes.json()) as { ok: boolean; kpis: { name: string; kind: string; value: number; sparklineSvg: string }[] };
  assert.equal(kpiData.ok, true);
  assert.equal(kpiData.kpis.find((k) => k.name === "revenue")?.value, 300);
  assert.equal(kpiData.kpis.find((k) => k.name === "cvr")?.value, 20);
  assert.ok(kpiData.kpis[0]!.sparklineSvg.startsWith("<svg "));

  // Verify facets, query, ops, invalid param 400, and POST 405.
  const qRes = await handler(new Request("https://explore.example.invalid/api/query?from=sales&where=%5B%7B%22col%22%3A%22region%22%2C%22op%22%3A%22eq%22%2C%22value%22%3A%22eu%22%7D%5D"));
  const qJson = (await qRes.json()) as { ok: boolean; rows: unknown[]; total: number };
  assert.equal(qJson.ok, true);
  assert.equal(qJson.total, 1);

  const fRes = await handler(new Request("https://explore.example.invalid/api/facets?from=sales"));
  const fJson = (await fRes.json()) as { ok: boolean; facets: Record<string, unknown[]> };
  assert.equal(fJson.ok, true);
  assert.equal(fJson.facets["region"]!.length, 2);

  const opsRes = await handler(new Request("https://explore.example.invalid/api/ops"));
  const opsJson = (await opsRes.json()) as { ok: boolean; ops: { migrations: { statements: string[] } } };
  assert.equal(opsJson.ops.migrations.statements.length, 1);

  assert.equal((await handler(new Request("https://explore.example.invalid/api/query?from=sales;DROP"))).status, 400);
  assert.equal((await handler(new Request("https://explore.example.invalid/", { method: "POST" }))).status, 405);
});

test("L10 [fixture]: (#752) startExploreServer, chdf explore, and chdf studio serve bundles and ops metadata cleanly", async () => {
  const dir = makeTempDir();
  try {
    const frame = tableRef("analytics", "sales", { day: t.String, region: t.String, revenue: t.Float64 }).select("day", "region", "revenue");
    const bundled = seal(
      { sales: frame },
      { target: "static", staticData: { sales: SALES_ROWS.map(({ day, region, revenue }) => ({ day, region, revenue })) } },
    );
    const bundlePath = join(dir, "static-bundle.json");
    const snapPath = join(dir, "catalog.json");
    const ddlPath = join(dir, "migrate.sql");
    writeFileSync(bundlePath, JSON.stringify(bundled.staticBundle));
    writeFileSync(snapPath, JSON.stringify(SALES_SNAPSHOT));
    writeFileSync(ddlPath, "ALTER TABLE analytics.sales ADD COLUMN tag String;\n");

    const handle = await startExploreServer({
      mode: "studio",
      bundle: bundlePath,
      snapshot: snapPath,
      ddl: ddlPath,
      port: 0,
    });
    try {
      assert.equal(handle.initialTab, "ops");
      const metaRes = await fetch(`${handle.url}/api/meta`);
      assert.equal(metaRes.status, 200);
      const meta = (await metaRes.json()) as { ok: boolean; initialTab: string; ops: { tables: unknown[]; migrations: { statements: string[] } } };
      assert.equal(meta.initialTab, "ops");
      assert.equal(meta.ops.tables.length, 1);
      assert.equal(meta.ops.migrations.statements.length, 1);

      const qRes = await fetch(`${handle.url}/api/query?from=sales`);
      const qJson = (await qRes.json()) as { ok: boolean; total: number };
      assert.equal(qJson.total, 4);
    } finally {
      await handle.close();
    }

    // Verify CLI help and AbortSignal shutdown for both `explore` and `studio`.
    let out = "";
    assert.equal(await runCli(["explore", "--help"], { stdout: (s) => { out += s; }, stderr: () => {} }), 0);
    assert.match(out, /chdf explore/);

    const ac = new AbortController();
    const runPromise = runCli(["studio", "--port", "0", "--bundle", bundlePath], {
      signal: ac.signal,
      stdout: (s) => {
        if (s.includes("listening at")) ac.abort();
      },
      stderr: () => {},
    });
    assert.equal(await runPromise, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
