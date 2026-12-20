// Unit and integration tests for Playground exports, build freshness, provenance/law formatting,
// inline subquery cache skipping, explode plan step formatting, and doc/spec alignment (issue #527).

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { findStaleDistReason } from "../demo/build.ts";
import {
  formatClockRole,
  formatDomainSummary,
  formatDurationLabel,
  formatFrameSourceSummary,
  formatLawText,
  formatRmvSourceSummary,
  labelForPlanNode,
} from "../demo/src/format.ts";
import { createDevToolsRepl, decodeCodePermalink, encodeCodePermalink, evaluateOffline, executeLiveCode } from "../demo/src/sandbox.ts";
import type { Ident, ParamName, TypeText } from "../spec/contracts.ts";
import { versionOf } from "../src/catalog.ts";
import { buildConnection } from "../src/connect.ts";
import { formatFrameSummary, type FrameLike } from "../src/format.ts";
import { cacheOf } from "../src/frame.ts";
import { catalog, t, tableRef, type FrameSourceInfo } from "../src/index.ts";
import { defaultCapabilities } from "../src/probe.ts";

const ROOT = resolve(import.meta.dirname, "..");

const REQUIRED_DIST_DTS = [
  "contracts.d.ts",
  "index.d.ts",
  "arrow.d.ts",
  "io.d.ts",
  "packs/qf.d.ts",
  "packs/otel.d.ts",
  "packs/macro.d.ts",
  "packs/futures.d.ts",
  "packs/analytics.d.ts",
  "packs/genai.d.ts",
  "packs/ops.d.ts",
  "seal.d.ts",
  "sealed.d.ts",
  "guide.d.ts",
  "guide/packs.d.ts",
] as const;

function makeTestCatalog() {
  const baseCols = [
    {
      name: "sym",
      position: 1,
      typeText: "LowCardinality(String)",
      dtype: { kind: "lowCardinality" as const, inner: { kind: "string" as const } },
      keys: { sorting: true, primary: true, partition: false, sampling: false },
      domain: {},
    },
    {
      name: "ts",
      position: 2,
      typeText: "DateTime64(3, 'UTC')",
      dtype: { kind: "datetime64" as const, precision: 3 as const, timezone: "UTC" },
      keys: { sorting: true, primary: true, partition: false, sampling: false },
      domain: {},
    },
    {
      name: "known_ts",
      position: 3,
      typeText: "DateTime64(3, 'UTC')",
      dtype: { kind: "datetime64" as const, precision: 3 as const, timezone: "UTC" },
      keys: { sorting: false, primary: false, partition: false, sampling: false },
      domain: {},
    },
    {
      name: "rec_ts",
      position: 4,
      typeText: "DateTime64(3, 'UTC')",
      dtype: { kind: "datetime64" as const, precision: 3 as const, timezone: "UTC" },
      keys: { sorting: false, primary: false, partition: false, sampling: false },
      domain: {},
    },
    {
      name: "price",
      position: 5,
      typeText: "Float64",
      dtype: { kind: "float" as const, bits: 64 as const },
      keys: { sorting: false, primary: false, partition: false, sampling: false },
      domain: {},
    },
    {
      name: "note",
      position: 6,
      typeText: "Nullable(String)",
      dtype: { kind: "nullable" as const, inner: { kind: "string" as const } },
      keys: { sorting: false, primary: false, partition: false, sampling: false },
      domain: {},
    },
  ];
  const rawTables = [
    {
      database: "default",
      table: "quotes",
      engine: "MergeTree",
      sortingKey: ["sym", "ts"],
      primaryKey: ["sym", "ts"],
      columns: baseCols,
      constraints: [],
      roles: {
        inferred: {},
        annotated: {
          entityKeys: ["sym"],
          eventTime: "ts",
          knownAt: { column: "known_ts" },
          recordedAt: { column: "rec_ts" },
        },
      },
      rmvSourceView: {
        database: "default",
        view: "quotes_rmv",
        cadence: "EVERY 5 MINUTE",
        append: true,
        sources: [{ database: "default", table: "raw_quotes" }],
      },
    },
  ];
  const snap = {
    snapshotVersion: "0.5" as const,
    serverVersion: "26.11.6.4",
    pulledAt: "2026-12-17T00:00:00Z",
    catalogVersion: versionOf(rawTables),
    tables: rawTables,
    dictionaries: [],
  };
  return { snap, cat: catalog(snap) };
}

function extractSandboxEnvDts(): string {
  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  const startMarker = "export const SANDBOX_ENV_DTS = `";
  const start = editorSrc.indexOf(startMarker);
  assert.ok(start >= 0, "SANDBOX_ENV_DTS must exist in demo/src/editor.ts");
  const bodyStart = start + startMarker.length;
  const end = editorSrc.indexOf("\n`;\n", bodyStart);
  assert.ok(end > bodyStart, "SANDBOX_ENV_DTS closing backtick must exist");
  return editorSrc
    .slice(bodyStart, end)
    .replace(/\\`/g, "`")
    .replace(/\\\$/g, "$");
}

test("§3.2, §4.4, §5.1, §8.3, L1 [fixture]: Playground editor env, globals, sandbox bindings, and DevTools REPL expose all 9 missing exports + build/wireParams/ChdfError", async () => {
  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  const envDts = extractSandboxEnvDts();

  const expectedGlobals = [
    "subquery",
    "toJsonSchema",
    "ntile",
    "percentRank",
    "cumeDist",
    "nthValue",
    "coalesce",
    "greatest",
    "least",
    "build",
    "wireParams",
    "ChdfError",
    "semanticOverlay",
    "createSealedHandler",
  ] as const;

  for (const name of expectedGlobals) {
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS should list ${name}`);
    assert.match(envDts, new RegExp(`\\b${name}\\b`), `SANDBOX_ENV_DTS should declare ${name}`);
  }

  const { cat } = makeTestCatalog();
  const repl = createDevToolsRepl(cat, {
    getLiveConnection: async () => {
      throw new Error("no live connection in offline test");
    },
    getLastTable: () => null,
    getLastSql: () => null,
    getLastPlan: () => null,
    getCode: () => "",
  });

  for (const name of expectedGlobals) {
    assert.ok(repl[name] !== undefined, `createDevToolsRepl should expose ${name}`);
  }

  const offlineOut = evaluateOffline(
    `
      const avgPrice = subquery(db.default.quotes.agg((r) => ({ p: r.price.mean() })));
      const f = db.default.quotes
        .withRoles({ uniqueOrder: true })
        .filter((r) => coalesce(r.note, "ok").ne("skip"))
        .assign((r) => ({
          bucket: ntile(4, { orderBy: "ts" }).over({ by: "sym" }),
          pr: percentRank({ orderBy: "ts" }).over({ by: "sym" }),
          cd: cumeDist({ orderBy: "ts" }).over({ by: "sym" }),
          firstNote: nthValue(r.note, 1, { orderBy: "ts" }).over({ by: "sym" }),
          hi: greatest(r.price, lit(1, t.Float64)),
          lo: least(r.price, lit(100, t.Float64)),
          aboveMean: r.price.gt(avgPrice),
        }));
      const compiled = f.sql();
      const wire = wireParams(compiled);
      const schema = toJsonSchema(compiled);
      if (!wire || !schema || !schema.row || !build.ident("sym") || ChdfError.name !== "ChdfError") {
        throw new Error("missing sandbox exports");
      }
      f
    `,
    (s) => s,
    cat,
  );
  assert.equal(offlineOut.ok, true, offlineOut.ok ? "" : (offlineOut.error?.message ?? "compile error"));
  if (offlineOut.ok) {
    assert.ok(offlineOut.rawSql !== undefined);
    assert.match(offlineOut.rawSql, /ntile\(/i);
    assert.match(offlineOut.rawSql, /percent_rank\(\)/i);
    assert.match(offlineOut.rawSql, /cume_dist\(\)/i);
    assert.match(offlineOut.rawSql, /nth_value\(/i);
    assert.match(offlineOut.rawSql, /coalesce\(/i);
    assert.match(offlineOut.rawSql, /greatest\(/i);
    assert.match(offlineOut.rawSql, /least\(/i);
  }

  // If demo/build.ts has already generated demo/src/generated-libs.ts, verify Monaco's exact
  // virtual workspace compiles user code referencing every newly wired API with 0 TS errors.
  const genLibsPath = resolve(ROOT, "demo/src/generated-libs.ts");
  if (existsSync(genLibsPath)) {
    const { EXTRA_LIBS } = (await import(pathToFileURL(genLibsPath).href)) as {
      readonly EXTRA_LIBS: Readonly<Record<string, string>>;
    };
    const userCode = `
      const sub = subquery(db.default.uk_price_paid.agg((r) => ({ p: r.price.mean() })));
      const q = db.default.uk_price_paid
        .filter((r) => coalesce(r.postcode1, "SW1").ne(""))
        .assign((r) => ({
          b: ntile(4, { orderBy: ["date", "postcode1", "postcode2"] }).over({ by: "county" }),
          pr: percentRank({ orderBy: "date" }).over({ by: "county" }),
          cd: cumeDist({ orderBy: "date" }).over({ by: "county" }),
          nv: nthValue(r.price, 1, { orderBy: "date" }).over({ by: "county" }),
          hi: greatest(r.price, lit(100, t.UInt32)),
          lo: least(r.price, lit(1000000, t.UInt32)),
          eom: r.date.lastDayOfMonth(),
          gtMean: r.price.gt(sub),
        }))
        .groupBy("county")
        .agg((r) => ({ topPrice: r.price.argMax(r.date), lowPrice: r.price.argMin(r.date) }))
        .expect(law.between("topPrice", 0, 1e9))
        .expect(law.matches("county", "^[A-Z ]+$"));
      const _compiled = q.sql();
      const _wp = wireParams(_compiled);
      const _js = toJsonSchema(_compiled);
      const _b = build.ident("county");
      const _errCheck = (x: unknown): boolean => x instanceof ChdfError;
      const _brand = t.Brand("BrandId");
      const _sem = semanticOverlay;
      const _sh = createSealedHandler;
      const _viewKind: string | undefined = conn.info().tables[0]?.viewKind;
      const _rmv: string | undefined = conn.info().tables[0]?.rmvSourceView?.view;
    `;

    const files = new Map<string, string>();
    const dirs = new Set<string>([
      "/",
      "/virtual",
      "/virtual/node_modules",
      "/virtual/node_modules/chdf",
      "/virtual/node_modules/chdf/packs",
      "/virtual/node_modules/chdf/guide",
    ]);
    for (const [uri, content] of Object.entries(EXTRA_LIBS)) {
      files.set(uri.replace(/^file:\/\//, "/virtual"), content);
    }
    files.set("/virtual/env.d.ts", envDts);
    files.set("/virtual/user.ts", userCode);

    const ts = (await import("ts-floor")).default;
    const parsed = ts.convertCompilerOptionsFromJson(
      {
        target: "ES2022",
        lib: ["ES2022", "DOM"],
        module: "ESNext",
        moduleResolution: "Node",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
        baseUrl: "/virtual",
        paths: {
          chdf: ["/virtual/node_modules/chdf/index.d.ts"],
          "chdf/*": ["/virtual/node_modules/chdf/*.d.ts"],
        },
      },
      "/virtual",
    );
    assert.deepEqual(parsed.errors, []);
    const defaultHost = ts.createCompilerHost(parsed.options, true);
    const host = {
      ...defaultHost,
      fileExists: (p: string) => files.has(p) || defaultHost.fileExists(p),
      directoryExists: (d: string) => dirs.has(d) || defaultHost.directoryExists?.(d) || false,
      readFile: (p: string) => files.get(p) ?? defaultHost.readFile(p),
      getSourceFile: (p: string, lang: Parameters<typeof ts.createSourceFile>[2]) => {
        const text = files.get(p);
        if (text !== undefined) return ts.createSourceFile(p, text, lang, true);
        return defaultHost.getSourceFile(p, lang);
      },
    };
    const program = ts.createProgram(["/virtual/env.d.ts", "/virtual/user.ts"], parsed.options, host);
    const diags = [
      ...ts.getPreEmitDiagnostics(program, program.getSourceFile("/virtual/env.d.ts")),
      ...ts.getPreEmitDiagnostics(program, program.getSourceFile("/virtual/user.ts")),
    ];
    assert.deepEqual(
      diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
      [],
      "Monaco SANDBOX_ENV_DTS + newly exposed APIs must compile with zero semantic diagnostics",
    );
  }
});

test("§3.2 [fixture]: demo/build.ts findStaleDistReason detects missing or stale dist declarations across src, spec/contracts.ts, and BUDGETS.md", () => {
  const dir = mkdtempSync(join(tmpdir(), "chdf-demo-stale-"));
  try {
    const srcFile = join(dir, "src/index.ts");
    const contractsFile = join(dir, "spec/contracts.ts");
    const buildTool = join(dir, "tools/build.ts");
    const pkgFile = join(dir, "package.json");
    const budgetsFile = join(dir, "BUDGETS.md");
    const distDir = join(dir, "dist");

    for (const p of [srcFile, contractsFile, buildTool, pkgFile, budgetsFile]) {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, "// fixture\n");
      utimesSync(p, 1000, 1000);
    }

    assert.match(findStaleDistReason(dir, distDir) ?? "", /dist\/ declarations missing/);

    for (const rel of REQUIRED_DIST_DTS) {
      const dtsPath = join(distDir, rel);
      mkdirSync(dirname(dtsPath), { recursive: true });
      writeFileSync(dtsPath, "export {};\n");
      utimesSync(dtsPath, 2000, 2000);
    }
    assert.equal(findStaleDistReason(dir, distDir), null);

    utimesSync(contractsFile, 3000, 3000);
    assert.match(findStaleDistReason(dir, distDir) ?? "", /spec\/contracts\.ts is newer/);

    utimesSync(contractsFile, 1000, 1000);
    utimesSync(budgetsFile, 3000, 3000);
    assert.match(findStaleDistReason(dir, distDir) ?? "", /BUDGETS\.md is newer/);

    utimesSync(budgetsFile, 1000, 1000);
    utimesSync(srcFile, 3000, 3000);
    assert.match(findStaleDistReason(dir, distDir) ?? "", /src\/index\.ts is newer/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("§4.1, §4.4, §8.1, §8.2, §8.3, L12 [fixture]: Playground format helpers render valid law.causal syntax, all PlanNodes, domains, clock roles, and RMV sources", () => {
  const id = (s: string) => s as Ident;
  const pn = (s: string) => s as ParamName;
  const tt = (s: string) => s as TypeText;

  assert.equal(
    formatLawText({ kind: "causal", granularity: "time" }),
    'law.causal({ granularity: "time" })',
  );
  assert.equal(
    formatLawText({
      kind: "causal",
      granularity: "sequence",
      allowLookahead: [id("target")],
      recordedAsOf: id("rec_ts"),
      vintagePolicy: "allowBackfill",
    }),
    'law.causal({ granularity: "sequence", allowLookahead: ["target"], recordedAsOf: "rec_ts", vintagePolicy: "allowBackfill" })',
  );
  assert.equal(formatLawText({ kind: "between", column: id("price"), min: 0, max: 100, minExclusive: true }), 'law.between("price", 0, 100, { minExclusive: true })');
  assert.equal(formatLawText({ kind: "matches", column: id("code"), pattern: "^[A-Z]+$" }), 'law.matches("code", "^[A-Z]+$")');

  assert.equal(labelForPlanNode({ kind: "view", database: id("default"), name: id("v_sales"), args: [] }), "view(default.v_sales)");
  assert.equal(labelForPlanNode({ kind: "inline", param: pn("p0"), columns: [[id("a"), tt("Int32")], [id("b"), tt("String")]] }), "inline(2 cols)");
  assert.equal(labelForPlanNode({ kind: "rawQuery", parts: [] }), "query(...)");
  assert.equal(
    labelForPlanNode({
      kind: "explode",
      source: { kind: "scan", database: id("default"), table: id("t"), final: false },
      column: id("tags"),
      as: id("tag"),
      outer: false,
    }),
    "explode(tags)",
  );
  assert.equal(
    labelForPlanNode({
      kind: "explode",
      source: { kind: "scan", database: id("default"), table: id("t"), final: false },
      column: id("tags"),
      as: id("tag"),
      outer: true,
    }),
    "explode(tags, outer)",
  );

  assert.equal(formatDurationLabel({ kind: "fixed", ns: "0" }), "0s");
  assert.equal(formatDurationLabel({ kind: "fixed", ns: "300000000000" }), "5m");
  assert.equal(formatDurationLabel({ kind: "calendar", months: 3 }), "1q");
  assert.equal(
    formatClockRole({ column: "bucket", offset: { kind: "fixed", ns: "3600000000000" }, collapsed: true }),
    "bucket + 1h (collapsed)",
  );

  assert.equal(formatDomainSummary({}), "open");
  assert.equal(
    formatDomainSummary({
      range: { standing: "declared", min: "0", minExclusive: true },
      pattern: { standing: "declared", regex: "^[A-Z]{2}$", sources: ["constraint"] },
    }),
    "declared range: (0, +inf] · declared pattern: /^[A-Z]{2}$/",
  );

  const srcInfo: FrameSourceInfo = {
    database: "warehouse",
    table: "hourly_agg",
    engine: "MergeTree",
    rmvSourceView: {
      database: "warehouse",
      view: "hourly_rmv",
      cadence: "EVERY 1 HOUR",
      append: true,
      sources: [{ database: "warehouse", table: "events_view" }],
    },
  };
  assert.equal(
    formatRmvSourceSummary(srcInfo.rmvSourceView!),
    "rmv warehouse.hourly_rmv · EVERY 1 HOUR · append · from warehouse.events_view",
  );
  assert.equal(
    formatFrameSourceSummary(srcInfo),
    "warehouse.hourly_agg · MergeTree · rmv warehouse.hourly_rmv · EVERY 1 HOUR · append · from warehouse.events_view",
  );
  assert.equal(
    formatFrameSourceSummary({ database: "warehouse", table: "v", engine: "View", isView: true, viewKind: "refreshable" }),
    "warehouse.v · View (refreshable view)",
  );
});

test("§8.2, §8.3, §11.2, L12 [fixture]: compileFrameDetails forwards recordedAsOf + vintagePolicy and executeLiveCode bypasses cache on inline subqueries", async () => {
  const { snap, cat } = makeTestCatalog();

  const offlineOut = evaluateOffline(
    `
      db.default.quotes
        .expect(law.causal({ granularity: "sequence", recordedAsOf: "rec_ts", vintagePolicy: "allowBackfill" }))
    `,
    (s) => s,
    cat,
  );
  assert.equal(offlineOut.ok, true, offlineOut.ok ? "" : (offlineOut.error?.message ?? "compile error"));
  if (offlineOut.ok) {
    assert.ok(offlineOut.causal !== undefined);
    assert.equal(offlineOut.causal.ok, true);
    assert.equal(offlineOut.causal.granularity, "sequence");
    assert.ok(
      offlineOut.causal.assumptions.some((a) => a.includes("allowBackfill")) &&
        offlineOut.causal.assumptions.some((a) => a.includes("rec_ts")),
      `expected allowBackfill + rec_ts assumptions in ${JSON.stringify(offlineOut.causal.assumptions)}`,
    );
    assert.equal(offlineOut.info?.sources?.[0]?.rmvSourceView?.view, "quotes_rmv");
  }

  const attachedCaches: unknown[] = [];
  const baseConn = buildConnection(
    snap,
    defaultCapabilities(),
    {
      kind: "mock",
      probe: async () => ({ capabilities: defaultCapabilities() }),
      execute: async () => {
        throw new Error("sentinel transport abort after attach");
      },
    },
    { endpoint: "mock://localhost" },
  );
  const trackingConn = Object.freeze({
    ...baseConn,
    attach(frame: Parameters<typeof baseConn.attach>[0]) {
      attachedCaches.push(cacheOf(frame as unknown as Parameters<typeof cacheOf>[0]));
      return baseConn.attach(frame);
    },
  });

  await executeLiveCode(
    `db.default.quotes.limit(2).collect()`,
    (s) => s,
    trackingConn as unknown as typeof baseConn,
    { useCache: true },
  );
  await executeLiveCode(
    `
      const allowList = conn.inline([{ sym: "AAPL" }], { sym: t.String }).agg((x) => ({ top: x.sym.max() }));
      db.default.quotes.filter((r) => r.sym.eq(subquery(allowList))).collect()
    `,
    (s) => s,
    trackingConn as unknown as typeof baseConn,
    { useCache: true },
  );

  assert.equal(attachedCaches.length, 2);
  assert.notEqual(attachedCaches[0], undefined, "plain server scan should receive client cache TTL");
  assert.equal(attachedCaches[1], undefined, "subquery containing inline() must bypass client cache TTL");
});

test("§5.2 [fixture]: formatFrameSummary terminates cleanly on explode() frames", () => {
  const events = tableRef("default", "events", { id: t.UInt64, tags: t.Array(t.String) });
  const innerSummary = formatFrameSummary(events.explode("tags") as unknown as FrameLike);
  const outerSummary = formatFrameSummary(events.explode("tags", { as: "tag", outer: true }) as unknown as FrameLike);
  assert.match(innerSummary, /explode\(tags\)/);
  assert.match(outerSummary, /explode\(tags, outer\)/);
});

test("§3.2, §4.3, §5.7, §8.1 [fixture]: docs.json withRoles example compiles cleanly and E-UNSUPPORTED-LOCAL docs align with spec §5.7", () => {
  const docs = JSON.parse(readFileSync(resolve(ROOT, "spec/data/docs.json"), "utf8")) as {
    readonly verbs: {
      readonly withRoles: { readonly example: string };
      readonly expect: { readonly summary: string };
    };
    readonly helpers: {
      readonly toLocal: { readonly summary: string };
    };
  };
  const base = tableRef("default", "orders", {
    sales: t.Float64,
    volume: t.Float64,
    avgPrice: t.Float64,
  });
  const fn = new Function("f", `return f${docs.verbs.withRoles.example}`) as (f: typeof base) => typeof base;
  const annotated = fn(base);
  assert.deepEqual(annotated.roles().roles.measures, [
    ["avgPrice", { kind: "ratio", numerator: "sales", denominator: "volume" }],
  ]);
  assert.match(annotated.sql().sql, /SELECT/);

  assert.match(docs.verbs.expect.summary, /law\.between/);
  assert.match(docs.verbs.expect.summary, /law\.matches/);
  assert.match(docs.helpers.toLocal.summary, /expect/);
  assert.match(docs.helpers.toLocal.summary, /asofJoin/);
});


test("L11 [fixture]: (§12.3) #code= permalink codec round-trips UTF-8 safely, rejects invalid tokens, and bitemporal-finance-showcase compiles offline (#540)", () => {
  const sample = `// Bitemporal UTF-8 comment — €100\nconst x = 1;`;
  const encoded = encodeCodePermalink(sample);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.equal(decodeCodePermalink(encoded), sample);

  assert.throws(
    () => decodeCodePermalink("not valid base64!"),
    (e: unknown) => typeof e === "object" && e !== null && (e as { code?: string }).code === "E-IR",
  );

  // Read demo/src/lessons.ts as text so test/demo.test.ts never depends on gitignored demo/src/generated-libs.ts.
  const lessonsSrc = readFileSync(join(ROOT, "demo/src/lessons.ts"), "utf8");
  const match = /id:\s*"bitemporal-finance-showcase"[\s\S]*?code:\s*`([\s\S]*?)`,/.exec(lessonsSrc);
  const rawCode = match?.[1];
  assert.ok(rawCode, "bitemporal-finance-showcase recipe must exist in demo/src/lessons.ts");
  const recipeCode = rawCode.replace(/\\`/g, "`").replace(/\\\$/g, "$");
  const { cat } = makeTestCatalog();
  const out = evaluateOffline(recipeCode, (code) => code, cat);
  assert.equal(out.ok, true, out.error?.message ?? "expected bitemporal-finance-showcase to compile offline");
  assert.ok(
    out.sql && /argMax/i.test(out.sql) && /argMin/i.test(out.sql) && /replaceRegexpAll|replaceRegexpOne/i.test(out.sql),
    `Expected argMax/argMin/replaceRegexp in compiled SQL:\n${out.sql}`,
  );
});
