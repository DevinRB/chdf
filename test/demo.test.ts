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
  cleanTsHoverText,
  formatClockRole,
  formatDomainSummary,
  formatDurationLabel,
  formatFrameSourceSummary,
  formatLawText,
  formatRmvSourceSummary,
  labelForPlanNode,
  simplifyTypeSignature,
} from "../demo/src/format.ts";
import {
  createDevToolsRepl,
  decodeCodePermalink,
  encodeCodePermalink,
  evaluateOffline,
  executeLiveCode,
  formatCatalogTypesDts,
  formatUploadedTypesDts,
  seal,
} from "../demo/src/sandbox.ts";
import { fromCsv } from "../src/io.ts";
import type { Ident, ParamName, TypeText } from "../spec/contracts.ts";
import { versionOf } from "../src/catalog.ts";
import { buildConnection } from "../src/connect.ts";
import { formatFrameSummary, type FrameLike } from "../src/format.ts";
import { cacheOf } from "../src/frame.ts";
import { catalog, t, tableRef, type FrameSourceInfo } from "../src/index.ts";
import { defaultCapabilities } from "../src/probe.ts";

const ROOT = resolve(import.meta.dirname, "..");

const SUBPATHS_DEMO_DTS = (
  JSON.parse(readFileSync(join(import.meta.dirname, "..", "spec", "data", "subpaths.json"), "utf8")) as {
    readonly subpaths: readonly { readonly distDts: string; readonly demo: boolean }[];
  }
).subpaths
  .filter((sp) => sp.demo)
  .map((sp) => sp.distDts.replace(/^dist\//, ""));

const REQUIRED_DIST_DTS: readonly string[] = ["contracts.d.ts", ...SUBPATHS_DEMO_DTS];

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
        lib: ["ES2022"],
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

test("§12.2, L1, L10 [fixture]: Playground seal() supports v1.1 approximate, multi-target, endpointsSignature, and allowUnsafeStaticKeys; sandbox/Monaco syncs core/io/source exports and one/maybeOne/count/exists/20-row show capture (#626, decision 0217)", async () => {
  const { cat } = makeTestCatalog();
  const quotes = cat.db["default"]!["quotes"]!;

  // 1. Browser seal() is core src/seal.ts: v1.1 + approximate + multi-target + endpointsSignature + allowUnsafeStaticKeys
  const approxQ = quotes
    .groupBy("sym")
    .agg((r) => ({ med: r.price!.median({ approx: true }), approxSyms: r.sym!.nunique({ approx: true }) }));
  const sealedApprox = seal({ approxQ }, { target: "endpoints" });
  assert.equal(sealedApprox.manifest.sealVersion, "1.1");
  assert.deepEqual(sealedApprox.manifest.queries[0]!.approximate, ["med", "approxSyms"]);

  const multi = seal(
    { approxQ },
    { targets: ["endpoints", "views"], signKey: "demo-test-secret", signKeyId: "k1" },
  );
  assert.ok(multi.outputs?.endpoints && multi.outputs?.views, "multi-target seal() must emit outputs for every target");
  assert.ok(multi.signature && multi.endpointsSignature, "multi-target seal() with signKey must emit both signature and endpointsSignature");
  assert.equal(multi.endpointsSignature.keyId, "k1");

  const s3StaticEval = evaluateOffline(
    `seal({ q: s3({ url: "https://bucket.s3.amazonaws.com/a.parquet", auth: { kind: "staticKeys", accessKeyId: "AK", secretAccessKey: "SK" }, columns: { id: t.UInt64 } }) }, { target: "endpoints", allowRaw: true })`,
    (s) => s,
    cat,
  );
  assert.equal(s3StaticEval.ok, false);
  assert.equal(s3StaticEval.error?.code, "E-IR");
  assert.match(s3StaticEval.error?.message ?? "", /allowUnsafeStaticKeys/);

  const s3StaticAllowed = evaluateOffline(
    `seal({ q: s3({ url: "https://bucket.s3.amazonaws.com/a.parquet", auth: { kind: "staticKeys", accessKeyId: "AK", secretAccessKey: "SK" }, columns: { id: t.UInt64 } }) }, { target: "endpoints", allowRaw: true, allowUnsafeStaticKeys: true })`,
    (s) => s,
    cat,
  );
  assert.equal(s3StaticAllowed.ok, true, s3StaticAllowed.error?.message);

  // 2. Newly synced core, io, and source exports exist in editor.ts, SANDBOX_ENV_DTS, DevTools REPL, and sandbox bindings
  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  const envDts = extractSandboxEnvDts();
  const newlySynced = [
    "agoDate",
    "all",
    "any",
    "concat",
    "concatWs",
    "safeValidateRequest",
    "windowFunnel",
    "toSerializableRows",
    "toMarkdown",
    "file",
    "url",
    "sqlite",
    "postgres",
    "mysql",
    "iceberg",
    "deltaLake",
    "fileExpr",
    "urlExpr",
    "sqliteExpr",
    "postgresExpr",
    "mysqlExpr",
    "icebergExpr",
    "deltaLakeExpr",
    "s3",
    "r2",
    "s3Tables",
    "catalogTable",
    "icebergS3",
  ] as const;

  const repl = createDevToolsRepl(cat, {
    getLiveConnection: async () => {
      throw new Error("no live connection");
    },
    getLastTable: () => null,
    getLastSql: () => null,
    getLastPlan: () => null,
    getCode: () => "",
  });

  for (const name of newlySynced) {
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS should list ${name}`);
    assert.match(envDts, new RegExp(`\\b${name}\\b`), `SANDBOX_ENV_DTS should declare ${name}`);
    assert.ok(repl[name] !== undefined, `createDevToolsRepl should expose ${name}`);
  }

  const globalsOffline = evaluateOffline(
    `
      const tbl = fromRows([{ id: 1n, a: "x", b: "y" }], { columns: { id: t.UInt64, a: t.String, b: t.String } });
      const ser = toSerializableRows(tbl);
      const md = toMarkdown(tbl);
      if (ser.length !== 1 || !md.includes("| id |")) throw new Error("io helpers failed");
      const src1 = file("trades.parquet", { columns: { id: t.UInt64 } });
      const src2 = url("https://example.invalid/data.parquet", { columns: { id: t.UInt64 } });
      const src3 = sqlite("app.db", "users", { columns: { id: t.UInt64 } });
      const src4 = postgres({ namedCollection: "pg", table: "orders", columns: { id: t.UInt64 } });
      const src5 = mysql({ namedCollection: "my", table: "orders", columns: { id: t.UInt64 } });
      const src6 = iceberg({ namedCollection: "ic", columns: { id: t.UInt64 } });
      const src7 = deltaLake({ namedCollection: "dl", columns: { id: t.UInt64 } });
      if (!src1 || !src2 || !src3 || !src4 || !src5 || !src6 || !src7) throw new Error("source helpers failed");
      db.default.quotes
        .filter((r) => all(r.price.gt(0), any(r.sym.eq("AAPL"), r.sym.eq("MSFT")), r.ts.ge(ago("7d"))))
        .assign((r) => ({
          tag: concat(r.sym, ":", "ok"),
          joined: concatWs("-", r.sym, "v1"),
          cutoffDay: agoDate("7d"),
        }))
        .groupBy("sym", "tag", "joined", "cutoffDay")
        .agg((r) => ({ funnel: windowFunnel("1h", r.ts, r.price.gt(10), r.price.gt(20)) }))
    `,
    (s) => s,
    cat,
  );
  assert.equal(globalsOffline.ok, true, globalsOffline.error?.message);
  assert.match(globalsOffline.rawSql ?? "", /windowFunnel\(/);
  assert.match(globalsOffline.rawSql ?? "", /concat\(/i);
  assert.match(globalsOffline.rawSql ?? "", /arrayStringConcat\(/i);

  // 3. Offline terminal capture: show() defaults to 20 (LIMIT 21), head() stays 10 (LIMIT 11), one/maybeOne -> LIMIT 2, count -> count(), exists -> SELECT 1 AS `_chdf_exists`
  const headCap = evaluateOffline(`db.default.quotes.head()`, (s) => s, cat);
  assert.equal(headCap.ok, true, headCap.error?.message);
  assert.match(headCap.rawSql ?? "", /LIMIT 11\b/);

  const showCap = evaluateOffline(`db.default.quotes.show()`, (s) => s, cat);
  assert.equal(showCap.ok, true, showCap.error?.message);
  assert.match(showCap.rawSql ?? "", /LIMIT 21\b/);

  const oneCap = evaluateOffline(`db.default.quotes.one()`, (s) => s, cat);
  assert.equal(oneCap.ok, true, oneCap.error?.message);
  assert.equal(oneCap.action?.kind === "terminal" ? oneCap.action.method : undefined, "one");
  assert.match(oneCap.rawSql ?? "", /LIMIT 2\b/);

  const maybeOneCap = evaluateOffline(`db.default.quotes.maybeOne()`, (s) => s, cat);
  assert.equal(maybeOneCap.ok, true, maybeOneCap.error?.message);
  assert.equal(maybeOneCap.action?.kind === "terminal" ? maybeOneCap.action.method : undefined, "maybeOne");
  assert.match(maybeOneCap.rawSql ?? "", /LIMIT 2\b/);

  const countCap = evaluateOffline(`db.default.quotes.count()`, (s) => s, cat);
  assert.equal(countCap.ok, true, countCap.error?.message);
  assert.equal(countCap.action?.kind === "terminal" ? countCap.action.method : undefined, "count");
  assert.match(countCap.rawSql ?? "", /count\(\) AS `n`/);

  const existsCap = evaluateOffline(`db.default.quotes.exists()`, (s) => s, cat);
  assert.equal(existsCap.ok, true, existsCap.error?.message);
  assert.equal(existsCap.action?.kind === "terminal" ? existsCap.action.method : undefined, "exists");
  assert.match(existsCap.rawSql ?? "", /^SELECT 1 AS `_chdf_exists` FROM \(.*\) AS `_chdf_e` LIMIT 1$/);

  // 4. Monaco virtual workspace TypeScript check for newly synced globals, Table serialization, and LocalFrame parity methods
  const genLibsPath = resolve(ROOT, "demo/src/generated-libs.ts");
  if (existsSync(genLibsPath)) {
    const { EXTRA_LIBS } = (await import(pathToFileURL(genLibsPath).href)) as {
      readonly EXTRA_LIBS: Readonly<Record<string, string>>;
    };
    const userCode = `
      const localTbl = fromRows([{ id: 1n, name: "a", score: 10 }], { columns: { id: t.UInt64, name: t.String, score: t.Int32 } });
      const _ser = localTbl.toSerializableRows();
      const _json = localTbl.toJson();
      const _csv = localTbl.toCsv();
      const _ndjson = localTbl.toNdjson();
      const _serFn = toSerializableRows(localTbl);
      const _mdFn = toMarkdown(localTbl);
      const lf = toLocal(localTbl)
        .withRoles({ entityKeys: ["id"] })
        .filter((r) => all(r.score.gt(param("minScore", t.Int32)), any(r.name.eq("a"), r.name.eq("b"))))
        .assign((r) => ({ tag: concat(r.name, "!"), joined: concatWs("-", r.name, "x"), d: agoDate("7d") }))
        .bind({ minScore: 0 });
      const _roles = lf.roles();
      const _vals = lf.values("name");
      const _adv = lf.advise();
      const _cc = lf.checkCausal();
      const _f = file("a.parquet", { columns: { id: t.UInt64 } });
      const _u = url("https://example.invalid/a.parquet", { columns: { id: t.UInt64 } });
      const _sq = sqlite("app.db", "users", { columns: { id: t.UInt64 } });
      const _pg = postgres({ namedCollection: "pg", table: "orders", columns: { id: t.UInt64 } });
      const _my = mysql({ namedCollection: "my", table: "orders", columns: { id: t.UInt64 } });
      const _ic = iceberg({ namedCollection: "ic", columns: { id: t.UInt64 } });
      const _dl = deltaLake({ namedCollection: "dl", columns: { id: t.UInt64 } });
      const _svr = safeValidateRequest;
      const _wf = db.default.stock.groupBy("symbol").agg((r) => ({ f: windowFunnel("1d", r.date, r.price.gt(10), r.price.gt(20)) }));
      const _win = window({ by: "symbol", orderBy: "date" });
      const _winFrame = db.default.stock.assign((r) => ({ rn: _win.rowNumber(), prev: r.price.lag(1, _win) }));
      const _mv = synthesizeMv(db.default.stock.groupBy("symbol").agg((r) => ({ total: r.price.sum() })));
      const _mdl = createModel(conn, {
        default: {
          uk_price_paid: {
            measures: { sales: count() },
            dimensions: (r) => ({ saleYear: r.date.dt.year() }),
          },
        },
      });
      const _sum = _mdl.db.default.uk_price_paid.summarize({ by: ["saleYear", "type"], measures: ["sales"] });
      void [_ser, _json, _csv, _ndjson, _serFn, _mdFn, _roles, _vals, _adv, _cc, _f, _u, _sq, _pg, _my, _ic, _dl, _svr, _wf, _winFrame, _mv, _sum];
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
        lib: ["ES2022"],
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
      "Monaco virtual workspace should compile newly synced globals, Table serialization, and LocalFrame parity methods with 0 errors",
    );
  }
});

test("§4.1, §4.3, §5.7, §12.5, L1, L10 [fixture]: Playground scalar({ strict: true }), window()/synthesizeMv() globals, lazy LocalFrame preview, and Monaco createModel/hover sync (#670: H-38, H-39, M-33, M-34)", async () => {
  const { snap, cat } = makeTestCatalog();

  // ---- H-38: scalar({ strict: true }) offline LIMIT 2 + live single-options forwarding ----
  const offScalarDefault = evaluateOffline(`db.default.quotes.select("price").scalar()`, (s) => s, cat);
  assert.equal(offScalarDefault.ok, true, offScalarDefault.error?.message);
  assert.match(offScalarDefault.rawSql ?? "", /LIMIT 1\b/);

  const offScalarStrict = evaluateOffline(`db.default.quotes.select("price").scalar({ strict: true })`, (s) => s, cat);
  assert.equal(offScalarStrict.ok, true, offScalarStrict.error?.message);
  assert.match(offScalarStrict.rawSql ?? "", /LIMIT 2\b/);

  const offScalarColStrict = evaluateOffline(`db.default.quotes.scalar("price", { strict: true })`, (s) => s, cat);
  assert.equal(offScalarColStrict.ok, true, offScalarColStrict.error?.message);
  assert.match(offScalarColStrict.rawSql ?? "", /LIMIT 2\b/);

  const offScalarStrictFalse = evaluateOffline(`db.default.quotes.select("price").scalar({ strict: false })`, (s) => s, cat);
  assert.equal(offScalarStrictFalse.ok, true, offScalarStrictFalse.error?.message);
  assert.match(offScalarStrictFalse.rawSql ?? "", /LIMIT 1\b/);

  const encodePriceRowBinary = (vals: readonly number[]): Uint8Array => {
    const nameBytes = Buffer.from("price", "utf8");
    const typeBytes = Buffer.from("Float64", "utf8");
    const header = Uint8Array.from([1, nameBytes.length, ...nameBytes, typeBytes.length, ...typeBytes]);
    const data = new Uint8Array(vals.length * 8);
    const view = new DataView(data.buffer);
    vals.forEach((v, i) => view.setFloat64(i * 8, v, true));
    const out = new Uint8Array(header.length + data.length);
    out.set(header, 0);
    out.set(data, header.length);
    return out;
  };

  let mockRows: readonly number[] = [42.5];
  const capturedSqls: string[] = [];
  const rbCaps = defaultCapabilities({ codec: "row_binary" });
  const mockLiveConn = buildConnection(
    snap,
    rbCaps,
    {
      kind: "mock",
      probe: async () => ({ capabilities: rbCaps }),
      execute: async (req) => {
        if ("sql" in req.query) capturedSqls.push(req.query.sql);
        const payload = encodePriceRowBinary(mockRows);
        return {
          codec: "row_binary" as const,
          batches: (async function* () {
            yield payload;
          })(),
        };
      },
    },
    { endpoint: "mock://localhost" },
  );

  // Live scalar({ strict: true }) with 1 row must succeed (never crash with E-TYPE double options)
  const liveStrict1 = await executeLiveCode(
    `db.default.quotes.select("price").scalar({ strict: true })`,
    (s) => s,
    mockLiveConn,
    { budget: { maxResultRows: 100 } },
  );
  assert.equal(liveStrict1.ok, true, liveStrict1.error?.message);
  assert.equal(liveStrict1.kind, "scalar");
  assert.equal(liveStrict1.scalar, 42.5);
  assert.match(capturedSqls.at(-1) ?? "", /LIMIT 2\b/);

  // Live scalar("price", { strict: true }) with 1 row must also succeed
  const liveColStrict1 = await executeLiveCode(
    `db.default.quotes.scalar("price", { strict: true })`,
    (s) => s,
    mockLiveConn,
    { budget: { maxResultRows: 100 } },
  );
  assert.equal(liveColStrict1.ok, true, liveColStrict1.error?.message);
  assert.equal(liveColStrict1.kind, "scalar");
  assert.equal(liveColStrict1.scalar, 42.5);

  // Live scalar({ strict: true }) with >1 row must enforce strict E-LAW
  mockRows = [42.5, 99.0];
  const liveStrict2 = await executeLiveCode(
    `db.default.quotes.select("price").scalar({ strict: true })`,
    (s) => s,
    mockLiveConn,
  );
  assert.equal(liveStrict2.ok, false);
  assert.equal(liveStrict2.error?.code, "E-LAW");

  // ---- H-39: window() (WindowSpec) & synthesizeMv() exposed, browser window still shadowed ----
  const winOff = evaluateOffline(
    `
      if (typeof window !== "function" || "document" in window || "location" in window) {
        throw new Error("window should be chdf WindowSpec builder, not browser Window");
      }
      const w = window({ by: "sym", orderBy: "ts" });
      db.default.quotes
        .withRoles({ uniqueOrder: true })
        .assign((r) => ({ rn: w.rowNumber(), prev: r.price.lag(1, w) }))
    `,
    (s) => s,
    cat,
  );
  assert.equal(winOff.ok, true, winOff.error?.message);
  assert.match(winOff.rawSql ?? "", /row_number\(\)\s+OVER\s*\(PARTITION BY (?:\w+\.)?`sym` ORDER BY (?:\w+\.)?`ts`/i);
  assert.match(winOff.rawSql ?? "", /lagInFrame\(/i);

  const mvOff = evaluateOffline(
    `synthesizeMv(db.default.quotes.groupBy("sym").agg((r) => ({ total: r.price.sum() })))`,
    (s) => s,
    cat,
  );
  assert.equal(mvOff.ok, true, mvOff.error?.message);
  assert.equal(mvOff.action?.kind, "value");
  assert.match(mvOff.consoleText ?? "", /AggregatingMergeTree/);
  assert.match(mvOff.consoleText ?? "", /CREATE MATERIALIZED VIEW/);

  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  const envDts = extractSandboxEnvDts();
  const repl = createDevToolsRepl(cat, {
    getLiveConnection: async () => {
      throw new Error("no live connection");
    },
    getLastTable: () => null,
    getLastSql: () => null,
    getLastPlan: () => null,
    getCode: () => "",
  });
  for (const name of ["window", "synthesizeMv"] as const) {
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS must include ${name}`);
    assert.match(envDts, new RegExp(`const\\s+${name}\\s*:\\s*typeof\\s+_${name}`), `SANDBOX_ENV_DTS must declare ${name}`);
    assert.equal(typeof repl[name], "function", `createDevToolsRepl must expose ${name}`);
  }

  // ---- M-33: lazy LocalFrame renders cleanly in both offline and live modes ----
  const localLazyOff = evaluateOffline(
    `toLocal([{ sym: "AAPL", price: 180 }, { sym: "MSFT", price: 420 }]).filter((r) => r.price.gt(200))`,
    (s) => s,
    cat,
  );
  assert.equal(localLazyOff.ok, true, localLazyOff.error?.message);
  assert.equal(localLazyOff.action?.kind, "local");
  if (localLazyOff.action?.kind === "local") {
    assert.equal(localLazyOff.action.table.numRows, 1);
    assert.deepEqual(localLazyOff.action.table.toObjects(), [{ sym: "MSFT", price: 420 }]);
  }
  assert.match(localLazyOff.consoleText ?? "", /MSFT/);
  assert.ok(!(localLazyOff.consoleText ?? "").includes('"rt"'), "offline LocalFrame must not dump raw internal AST JSON");
  assert.deepEqual(
    localLazyOff.info?.fields.map((f) => f.name),
    ["sym", "price"],
  );

  // Lazy LocalFrame with unbound param degrades cleanly to summary (never dumps raw internal AST JSON)
  const localUnboundOff = evaluateOffline(
    `toLocal([{ sym: "AAPL", price: 180 }]).filter((r) => r.price.gt(param("minPrice", t.Float64)))`,
    (s) => s,
    cat,
  );
  assert.equal(localUnboundOff.ok, true, localUnboundOff.error?.message);
  assert.match(localUnboundOff.consoleText ?? "", /LocalFrame \(/);
  assert.match(localUnboundOff.consoleText ?? "", /E-UNBOUND/);
  assert.ok(!(localUnboundOff.consoleText ?? "").includes('"rt"'));

  const localLazyLive = await executeLiveCode(
    `toLocal([{ sym: "AAPL", price: 180 }, { sym: "MSFT", price: 420 }]).filter((r) => r.price.gt(200))`,
    (s) => s,
    mockLiveConn,
  );
  assert.equal(localLazyLive.ok, true, localLazyLive.error?.message);
  assert.equal(localLazyLive.kind, "table", "live lazy LocalFrame must render as kind: 'table', not 'scalar'");
  assert.equal(localLazyLive.table?.numRows, 1);
  assert.deepEqual(localLazyLive.rows, [{ sym: "MSFT", price: 420 }]);
  assert.deepEqual(
    localLazyLive.columns.map((c) => c.name),
    ["sym", "price"],
  );

  // ---- M-34: SANDBOX_ENV_DTS uses live typeof _createModel + hover simplification matches ts-plugin ----
  assert.match(envDts, /createModel as _createModel/);
  assert.match(envDts, /const createModel:\s*typeof _createModel;/);
  assert.match(envDts, /const defineModel:\s*typeof _createModel;/);
  assert.ok(!envDts.includes("function createModel<"), "SANDBOX_ENV_DTS must not hardcode stale pre-#578 createModel overloads");

  assert.equal(cleanTsHoverText('ColType<TStr<string, "OrderId">, false>'), 'String<"OrderId">');
  assert.equal(cleanTsHoverText("ColType<TStr<string>, false>"), "String");
  assert.equal(
    simplifyTypeSignature("const lf: LocalFrame<{ sym: String; price: Float64 }>"),
    "lf: LocalFrame",
  );
  assert.equal(
    simplifyTypeSignature("const tbl: Table<{ sym: String }>"),
    "tbl: Table",
  );
  assert.equal(
    simplifyTypeSignature("function realizedVol<F extends FrameLike<S>, S extends Schema>(frame: F): SameFrame<F, { rv: Float64 }>"),
    "realizedVol(frame: F): Frame",
  );
  assert.equal(
    simplifyTypeSignature("const big: Frame<{ a: Int32; b: String; ... 14 more ..."),
    "big: Frame",
  );
  assert.equal(
    simplifyTypeSignature("const s: SchemaOfSpec<{ id: UInt64 }>"),
    "s: Schema",
  );
  assert.equal(
    simplifyTypeSignature("(property) town: RowExpr<String>"),
    "town: String",
  );

  // ---- #676 Item #30: demo/src/format.ts delegates directly to shared src/hover-format.ts ----
  assert.equal(
    simplifyTypeSignature(cleanTsHoverText('(property) price: CoreOps<"row", TFloat, false> & NumericOps<"row", TFloat, false> & SortOps')),
    "price: Float64",
  );
  const dualCurriedRaw =
    '(alias) const attribution: { <F extends FrameLike, R extends MatchingFrame<F>>(touches: F, conversions: R, opts?: AttributionOptions): SameFrame<F, PackAssign<SchemaOfFrame<F>, {}>>; <R extends FrameLike>(conversions: R, opts?: AttributionOptions): AttributionFn<R>; }';
  const simplifiedDual = simplifyTypeSignature(dualCurriedRaw);
  assert.ok(!simplifiedDual.includes("<F extends FrameLike"), `expected call-sig type params stripped, got: ${simplifiedDual}`);
  assert.ok(!simplifiedDual.includes("PackAssign<"), `expected PackAssign collapsed, got: ${simplifiedDual}`);
  assert.match(simplifiedDual, /Frame/);

  // Guard against re-duplicating hover simplifier logic in demo/src/format.ts or src/ts-plugin.ts
  const demoFormatSrc = readFileSync(resolve(ROOT, "demo/src/format.ts"), "utf8");
  const tsPluginSrc = readFileSync(resolve(ROOT, "src/ts-plugin.ts"), "utf8");
  assert.match(demoFormatSrc, /from "\.\.\/\.\.\/src\/hover-format\.ts"/);
  assert.match(tsPluginSrc, /from "\.\/hover-format\.ts"/);
  assert.ok(!demoFormatSrc.includes("function replaceBalancedGeneric("), "demo/src/format.ts must not duplicate replaceBalancedGeneric");
  assert.ok(!tsPluginSrc.includes("function replaceBalancedGeneric("), "src/ts-plugin.ts must not duplicate replaceBalancedGeneric");
});

test("§4.6, §12.2, L1, L10 [fixture]: dynamic catalog snapshot sync, uploaded/uploadedFrame ambient types & sandbox bindings, and sealed/chdb example hygiene (#705)", async () => {
  // 1. Uploaded CSV table -> ambient .d.ts with escaped JSDoc filename + exact column types
  const csvTable = fromCsv("sym,px,note\nAAPL,190.5,ok\nMSFT,420.25,\n");
  const uploadedDts = formatUploadedTypesDts(csvTable, "bad*/name\nfile.csv");
  assert.match(uploadedDts, /const uploaded: Table<UploadedCatalog\["local"\]\["uploaded"\]>;/);
  assert.match(uploadedDts, /const uploadedFrame: LocalFrame<UploadedCatalog\["local"\]\["uploaded"\]>;/);
  assert.match(uploadedDts, /readonly sym: ColType<TStr, false>;/);
  assert.match(uploadedDts, /readonly px: ColType<TFloat, false>;/);
  assert.match(uploadedDts, /bad\*\\\/name file\.csv/);
  assert.ok(!uploadedDts.includes("bad*/name"), "JSDoc comment terminator must be escaped in uploaded.d.ts");

  // 2. Sandbox binds uploaded/uploadedFrame only when uploadedTable is provided
  const { cat, snap } = makeTestCatalog();
  const offlineWithout = evaluateOffline(`uploadedFrame.limit(1)`, (s) => s, cat);
  assert.equal(offlineWithout.ok, false, "uploadedFrame must not exist before a file is uploaded");

  const offlineWith = evaluateOffline(
    `uploadedFrame.filter((r) => r.px.gt(200)).select("sym", "px")`,
    (s) => s,
    cat,
    undefined,
    csvTable,
  );
  assert.equal(offlineWith.ok, true, offlineWith.ok ? "" : offlineWith.error?.message);
  assert.equal(offlineWith.action?.kind, "local");
  if (offlineWith.action?.kind === "local") {
    assert.deepEqual(offlineWith.action.table.toObjects(), [{ sym: "MSFT", px: 420.25 }]);
  }

  const offlineRawTable = evaluateOffline(`uploaded`, (s) => s, cat, undefined, csvTable);
  assert.equal(offlineRawTable.ok, true, offlineRawTable.ok ? "" : offlineRawTable.error?.message);
  assert.equal(offlineRawTable.action?.kind, "local");
  if (offlineRawTable.action?.kind === "local") {
    assert.equal(offlineRawTable.action.table.numRows, 2);
  }

  const mockConn = buildConnection(
    snap,
    defaultCapabilities(),
    {
      kind: "mock",
      probe: async () => ({ capabilities: defaultCapabilities() }),
      execute: async () => {
        throw new Error("no network expected for uploadedFrame");
      },
    },
    { endpoint: "mock://local" },
  );
  const liveWithUploaded = await executeLiveCode(
    `uploadedFrame.filter((r) => r.px.gt(200)).select("sym", "px")`,
    (s) => s,
    mockConn,
    { uploadedTable: csvTable },
  );
  assert.equal(liveWithUploaded.ok, true, liveWithUploaded.ok ? "" : liveWithUploaded.error?.message);
  assert.equal(liveWithUploaded.kind, "table");
  assert.deepEqual(liveWithUploaded.rows, [{ sym: "MSFT", px: 420.25 }]);

  // 3. Dynamic custom-server catalog snapshot DTS generation (non-default database)
  const customTables = [
    {
      database: "analytics",
      table: "custom_events",
      engine: "MergeTree",
      sortingKey: ["tenant_id", "ts"],
      primaryKey: ["tenant_id", "ts"],
      rows: "1234",
      columns: [
        {
          name: "tenant_id",
          position: 1,
          typeText: "String",
          dtype: { kind: "string" as const },
          keys: { sorting: true, primary: true, partition: false, sampling: false },
          domain: {},
        },
        {
          name: "amount",
          position: 2,
          typeText: "Float64",
          dtype: { kind: "float" as const, bits: 64 as const },
          keys: { sorting: false, primary: false, partition: false, sampling: false },
          domain: {},
        },
      ],
      constraints: [],
      roles: { inferred: {}, annotated: {} },
    },
  ];
  const customSnap = {
    snapshotVersion: "0.5" as const,
    serverVersion: "26.8.1.1",
    pulledAt: "2026-12-31T00:00:00Z",
    catalogVersion: versionOf(customTables),
    tables: customTables,
    dictionaries: [],
  };
  const customDts = formatCatalogTypesDts(customSnap);
  assert.match(customDts, /export type Playground = \{/);
  assert.match(customDts, /\banalytics: \{/);
  assert.match(customDts, /\bcustom_events: \{/);
  assert.match(customDts, /readonly tenant_id: ColType<TStr, false>;/);
  assert.match(customDts, /readonly amount: ColType<TFloat, false>;/);

  // 4. Verify virtual Monaco TS compilation switches cleanly between custom snapshot + uploaded file and restored Playground
  const genLibsPath = resolve(ROOT, "demo/src/generated-libs.ts");
  if (existsSync(genLibsPath)) {
    const { EXTRA_LIBS } = (await import(pathToFileURL(genLibsPath).href)) as {
      readonly EXTRA_LIBS: Readonly<Record<string, string>>;
    };
    const envDts = extractSandboxEnvDts();
    const ts = (await import("ts-floor")).default;

    const checkVirtual = (catalogDts: string, extraUploadedDts: string | null, code: string): readonly string[] => {
      const files = new Map<string, string>();
      for (const [uri, content] of Object.entries(EXTRA_LIBS)) {
        files.set(uri.replace(/^file:\/\//, "/virtual"), content);
      }
      files.set("/virtual/playground.catalog.d.ts", catalogDts);
      files.set("/virtual/env.d.ts", envDts);
      if (extraUploadedDts) files.set("/virtual/uploaded.d.ts", extraUploadedDts);
      files.set("/virtual/user.ts", code);
      const dirs = new Set<string>([
        "/",
        "/virtual",
        "/virtual/node_modules",
        "/virtual/node_modules/chdf",
        "/virtual/node_modules/chdf/packs",
        "/virtual/node_modules/chdf/guide",
      ]);
      const parsed = ts.convertCompilerOptionsFromJson(
        {
          target: "ES2022",
          lib: ["ES2022"],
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
      const defaultHost = ts.createCompilerHost(parsed.options, true);
      const host = {
        ...defaultHost,
        fileExists: (fileName: string) => files.has(fileName) || defaultHost.fileExists(fileName),
        directoryExists: (dirName: string) => dirs.has(dirName) || defaultHost.directoryExists?.(dirName) || false,
        readFile: (fileName: string) => files.get(fileName) ?? defaultHost.readFile(fileName),
        getSourceFile: (fileName: string, lang: Parameters<typeof ts.createSourceFile>[2]) => {
          const text = files.get(fileName);
          if (text !== undefined) return ts.createSourceFile(fileName, text, lang, true);
          return defaultHost.getSourceFile(fileName, lang);
        },
      };
      const roots = [
        "/virtual/env.d.ts",
        ...(extraUploadedDts ? ["/virtual/uploaded.d.ts"] : []),
        "/virtual/user.ts",
      ];
      const prog = ts.createProgram(roots, parsed.options, host);
      return [
        ...ts.getPreEmitDiagnostics(prog, prog.getSourceFile("/virtual/env.d.ts")),
        ...(extraUploadedDts ? ts.getPreEmitDiagnostics(prog, prog.getSourceFile("/virtual/uploaded.d.ts")) : []),
        ...ts.getPreEmitDiagnostics(prog, prog.getSourceFile("/virtual/user.ts")),
      ].map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
    };

    const customDiags = checkVirtual(
      customDts,
      uploadedDts,
      `
      const _q = db.analytics.custom_events.filter((r) => r.amount.gt(10)).select("tenant_id", "amount");
      const _u = uploadedFrame.filter((r) => r.px.gt(200)).select("sym", "px");
      const _rawCols = uploaded.columns;
      const _bad = uploadedFrame.select("does_not_exist");
      `,
    );
    assert.equal(customDiags.length, 1, `Expected exactly 1 diagnostic for does_not_exist, got: ${customDiags.join("; ")}`);
    assert.match(customDiags[0]!, /does_not_exist|TS2769: No overload matches this call.*ColSelector/);

    const restoredOk = checkVirtual(
      EXTRA_LIBS["file:///playground.catalog.d.ts"]!,
      null,
      `const _ok = db.default.uk_price_paid.select("town", "price");`,
    );
    assert.deepEqual(restoredOk, [], `Expected restored Playground catalog to compile cleanly, got: ${restoredOk.join("; ")}`);
  }

  // 5. Wiring checks in app.ts, editor.ts, and modernized examples
  const appSrc = readFileSync(resolve(ROOT, "demo/src/app.ts"), "utf8");
  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  assert.match(editorSrc, /setCatalogTypes\(dts: string \| null\): void/);
  assert.match(editorSrc, /setUploadedTypes\(dts: string \| null\): void/);
  assert.match(appSrc, /connectionSnapshot\(conn\)/);
  assert.match(appSrc, /setCatalogTypes\(/);
  assert.match(appSrc, /setUploadedTypes\(/);
  assert.match(appSrc, /query-uploaded-btn/);
  assert.match(appSrc, /clear-uploaded-btn/);

  const chdbEx = readFileSync(resolve(ROOT, "examples/chdb-parquet/index.ts"), "utf8");
  assert.ok(!chdbEx.includes("${c.dtype}"), "chdb-parquet example must not interpolate c.dtype");
  assert.match(chdbEx, /\$\{c\.typeText\}/);

  const sealEx = readFileSync(resolve(ROOT, "examples/nextjs-sealed-gateway/seal.ts"), "utf8");
  const clientEx = readFileSync(resolve(ROOT, "examples/nextjs-sealed-gateway/client.ts"), "utf8");
  const grafanaEx = readFileSync(resolve(ROOT, "examples/grafana-and-dbt/grafana-proxy.ts"), "utf8");
  assert.match(sealEx, /serverParams:\s*\["tenant_id"\]/);
  assert.match(sealEx, /sealedTypesOf\(/);
  assert.match(clientEx, /createSealedClient<SealedQueries>/);
  assert.ok(!/\btenant_id\s*:/.test(clientEx), "client.ts must not pass tenant_id");
  assert.ok(!/\btenantId\b/.test(clientEx), "client.ts must not require tenantId");
  assert.match(grafanaEx, /createSealedClient<SealedQueries>/);
  assert.ok(!grafanaEx.includes("resolved-server-side"), "grafana-proxy.ts must not pass dummy tenant_id");
});

test("L1, L8, L10 [fixture]: Playground exposes formatSql, encodeCursor/decodeCursor, fromDdl, fromStandardSchema, defineTable, auto-hydrated io types, and Wave E3 recipes (#736)", async () => {
  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  const envDts = extractSandboxEnvDts();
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

  const waveE3Globals = [
    "formatSql",
    "encodeCursor",
    "decodeCursor",
    "fromDdl",
    "fromStandardSchema",
    "defineTable",
  ] as const;

  for (const name of waveE3Globals) {
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS must include ${name}`);
    assert.match(envDts, new RegExp(`const\\s+${name}\\s*:\\s*typeof\\s+_${name}`), `SANDBOX_ENV_DTS must declare ${name}`);
    assert.equal(typeof repl[name], "function", `createDevToolsRepl must expose ${name}`);
  }

  // Verify offline execution of all 6 new sandbox globals (zero network, browser-safe)
  const offlineGlobals = evaluateOffline(
    `
      const tok = encodeCursor({ sym: "AAPL", price: 185.5 });
      const dec = decodeCursor(tok);
      if (dec.sym !== "AAPL" || dec.price !== 185.5) throw new Error("cursor round-trip failed");
      const ddlSnap = fromDdl("CREATE TABLE app.events (id UInt64, kind String) ENGINE = MergeTree ORDER BY id;");
      if (ddlSnap.tables.length !== 1) throw new Error("fromDdl failed");
      const stdFrame = fromStandardSchema("app", "users", {
        type: "object",
        properties: { id: { type: "integer" }, role: { enum: ["admin", "user"] } },
        required: ["id", "role"],
      });
      const defTbl = defineTable({
        database: "app",
        name: "metrics",
        columns: { ts: t.DateTime("UTC"), name: t.String, val: t.Float64 },
        engine: "MergeTree",
        orderBy: ["name", "ts"],
      });
      const pretty = formatSql(defTbl.select("name", "val").sql().sql);
      if (!pretty.includes("\\nFROM") || !defTbl.toDDL().includes("CREATE TABLE")) {
        throw new Error("formatSql / defineTable failed");
      }
      void stdFrame.sql();
      db.default.quotes.select("sym", "price").sortBy("sym", "price").after(tok).limit(5)
    `,
    (s) => s,
    cat,
  );
  assert.equal(offlineGlobals.ok, true, offlineGlobals.ok ? "" : (offlineGlobals.error?.message ?? "compile failed"));
  assert.match(offlineGlobals.rawSql ?? "", /LIMIT 5\b/);

  // Verify all 5 new Wave E3 recipes in demo/src/lessons.ts compile cleanly offline
  const playgroundSnap = JSON.parse(readFileSync(resolve(ROOT, "demo/catalog/playground.catalog.json"), "utf8"));
  const playgroundCat = catalog(playgroundSnap);
  const lessonsSrc = readFileSync(resolve(ROOT, "demo/src/lessons.ts"), "utf8");
  const extractRecipeCode = (id: string): string => {
    const re = new RegExp(`id:\\s*"${id}"[\\s\\S]*?code:\\s*\`([\\s\\S]*?)\`,`);
    const m = re.exec(lessonsSrc);
    assert.ok(m?.[1], `Recipe ${id} must exist in demo/src/lessons.ts`);
    return m[1].replace(/\\([`$\\])/g, "$1");
  };

  for (const id of [
    "zero-schema-auto-hydration",
    "keyset-cursor-pagination",
    "otel-counter-rate",
    "genai-conversation-summary",
    "analytics-user-paths",
  ] as const) {
    const code = extractRecipeCode(id);
    const out = evaluateOffline(code, (s) => s, playgroundCat);
    assert.equal(out.ok, true, `Recipe ${id} failed offline compile: ${out.error?.message}`);
  }

  // Verify Monaco virtual workspace type-checks all 6 new globals, Wave E1 auto-hydrated io.d.ts, and all 5 recipes with 0 errors
  const genLibsPath = resolve(ROOT, "demo/src/generated-libs.ts");
  if (existsSync(genLibsPath)) {
    const { EXTRA_LIBS } = (await import(pathToFileURL(genLibsPath).href)) as {
      readonly EXTRA_LIBS: Readonly<Record<string, string>>;
    };
    assert.ok("file:///node_modules/chdf/ddl.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/ddl.d.ts");

    const userCode = `
      const _autoRows = fromRows([{ ticker: "AAPL", shares: 40, tags: ["tech"] }]);
      const _autoCsv = fromCsv("ticker,price\\nAAPL,195.5");
      const _joined = toLocal(_autoRows).leftJoin(toLocal(_autoCsv), { on: "ticker" }).assign((r) => ({
        n: r.shares.mul(2),
        tc: r.tags.arr.len(),
      }));
      const _cur = encodeCursor({ score: 800, id: 39_500_000 });
      const _dec = decodeCursor(_cur);
      const _paged = db.default.hackernews.select("id", "score").sortBy(desc("score"), "id").after(_cur).limit(10);
      const _pretty: string = formatSql(_paged.sql().sql);
      const _snap = fromDdl("CREATE TABLE app.t (id UInt64) ENGINE = MergeTree ORDER BY id;");
      const _std = fromStandardSchema("app", "u", { type: "object", properties: { id: { type: "integer" } }, required: ["id"] });
      const _def = defineTable({ database: "app", name: "m", columns: { id: t.UInt64, v: t.Float64 }, orderBy: "id" });
      const _ddl: string = _def.toDDL();
      const _q = _def.filter((r) => r.v.gt(0));
      void [_joined, _dec, _pretty, _snap, _std, _ddl, _q];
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
        lib: ["ES2022"],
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
      "Monaco virtual workspace must type-check Wave E3 globals and auto-hydrated io types with 0 errors",
    );
  }
});

test("L1, L8, L10 [fixture]: Playground exposes Wave D1-D4 ddl/seal/mcp/react helpers, DevTools bindings, 0 node:* bundle imports, and 2 new offline recipes (30 total)", async () => {
  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  const envDts = extractSandboxEnvDts();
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

  const waveDGlobals = [
    "planMigration",
    "snapshotToDdl",
    "snapshotFromTables",
    "mapToLocalEngine",
    "synthesizeBackfill",
    "createMcpServer",
    "toLlmTools",
    "sealedQueryKey",
    "sealedQueryOptions",
    "sealedInfiniteQueryOptions",
    "createSealedResource",
  ] as const;

  for (const name of waveDGlobals) {
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS must include ${name}`);
    assert.match(envDts, new RegExp(`const\\s+${name}\\s*:\\s*typeof\\s+_${name}`), `SANDBOX_ENV_DTS must declare ${name}`);
    assert.equal(typeof repl[name], "function", `createDevToolsRepl must expose ${name}`);
  }

  // Verify offline execution of all 11 newly exposed browser-safe helpers (0 network)
  const offlineCheck = evaluateOffline(
    `
      const t1 = defineTable({ database: "app", name: "t", engine: "MergeTree", orderBy: "id", columns: { id: t.UInt64, day: t.Date, v: t.Float64 } });
      const t2 = defineTable({ database: "app", name: "t", engine: "MergeTree", orderBy: "id", columns: { id: t.UInt64, day: t.Date, v: t.Float64, tag: t.String } });
      const mig = planMigration([t1], [t2]);
      const snap = snapshotFromTables([t2]);
      const ddlPlan = snapshotToDdl(snap, { localEngines: true });
      const localEng = mapToLocalEngine("SharedReplacingMergeTree");
      const bf = synthesizeBackfill(t2.groupBy("day").agg((r) => ({ s: r.v.sum() })), "app.daily", {
        partitionColumn: "day",
        partitionBy: "toYYYYMM(day)",
        partitions: [202601],
        mode: "insert",
      });
      const srv = createMcpServer({ catalog: snap, allowSafePlans: false });
      const tools = toLlmTools({ catalog: snap }, { provider: "openai" });
      const qk = sealedQueryKey("daily", { day: "2026-01-01" });
      const stubClient = { run: async () => fromRows([{ ok: 1 }]) };
      const qo = sealedQueryOptions(stubClient, "daily");
      const iqo = sealedInfiniteQueryOptions(stubClient, "daily", {
        cursorKeys: ["day"],
        mapCursorParams: () => undefined,
      });
      const res = createSealedResource(stubClient, "daily");
      if (
        !mig.hasChanges ||
        !ddlPlan.sql.includes("CREATE TABLE") ||
        localEng !== "ReplacingMergeTree" ||
        bf.steps.length !== 1 ||
        srv.listTools().length === 0 ||
        tools.length === 0 ||
        qk[0] !== "chdf" ||
        typeof qo.queryFn !== "function" ||
        typeof iqo.getNextPageParam !== "function" ||
        typeof res.read !== "function"
      ) {
        throw new Error("Wave D1-D4 sandbox helpers check failed");
      }
      toLocal(fromRows([{ ok: 1, eng: localEng, tools: tools.length }]))
    `,
    (s) => s,
    cat,
  );
  assert.equal(offlineCheck.ok, true, offlineCheck.ok ? "" : (offlineCheck.error?.message ?? "offline compile failed"));
  assert.equal(offlineCheck.action?.kind, "local");

  // Verify the 2 newly appended offline recipes compile & execute cleanly with 0 network (bringing RECIPES to 30)
  const playgroundSnap = JSON.parse(readFileSync(resolve(ROOT, "demo/catalog/playground.catalog.json"), "utf8"));
  const playgroundCat = catalog(playgroundSnap);
  const lessonsSrc = readFileSync(resolve(ROOT, "demo/src/lessons.ts"), "utf8");
  const recipesIdx = lessonsSrc.indexOf("export const RECIPES:");
  assert.ok(recipesIdx > 0, "RECIPES export must exist in demo/src/lessons.ts");
  const recipeIds = [...lessonsSrc.slice(recipesIdx).matchAll(/^\s{4}id:\s*"([^"]+)",/gm)].map((m) => m[1]!);
  assert.equal(recipeIds.length, 37, `expected 37 standalone recipes, got ${recipeIds.length}`);
  assert.deepEqual(recipeIds.slice(-9, -7), ["schema-ddl-and-migrations", "guardrailed-mcp-llm-tools"]);
  assert.deepEqual(recipeIds.slice(-7), [
    "parquet-and-cols-nest",
    "dual-exec-join-local",
    "odcs-contracts-and-ossie",
    "audience-view-and-mosaic",
    "cryptographic-receipts",
    "incremental-feldera-dbsp",
    "geo-h3-and-geoparquet",
  ]);

  const extractRecipeCode = (id: string): string => {
    const re = new RegExp(`id:\\s*"${id}"[\\s\\S]*?code:\\s*\`((?:\\\\.|[^\`\\\\])*)\`,`);
    const m = re.exec(lessonsSrc);
    assert.ok(m?.[1], `Recipe ${id} must exist in demo/src/lessons.ts`);
    return m[1].replace(/\\([`$\\])/g, "$1");
  };

  for (const id of ["schema-ddl-and-migrations", "guardrailed-mcp-llm-tools"] as const) {
    const code = extractRecipeCode(id);
    // Strip `as const` when evaluating raw JS without TS transpiler in Node unit test.
    const jsCode = code.replace(/\s+as\s+const\b/g, "");
    const out = evaluateOffline(jsCode, (s) => s, playgroundCat);
    assert.equal(out.ok, true, `Recipe ${id} failed offline compile: ${out.error?.message}`);
    assert.equal(out.action?.kind, "local", `Recipe ${id} must return a local Table with 0 network`);
    if (out.action?.kind === "local") {
      assert.ok(out.action.table.numRows >= 1, `Recipe ${id} must produce at least 1 row`);
    }
  }

  // Verify Wave F4-F11 and Wave G3/G4 newly exposed globals and synchronous offline recipes
  const waveFGlobals = [
    "toAiTools",
    "cols",
    "externalTable",
    "camelCasePlugin",
    "tenantRlsPlugin",
    "lineageOf",
    "planDiff",
    "writeParquet",
    "readParquet",
    "readParquetMetadata",
    "parquetToLocal",
    "createHybridPreaggConnector",
    "requestToSearchParams",
    "searchParamsToRequest",
    "toOssie",
    "fromOssie",
    "toOdcs",
    "fromOdcs",
    "compileDataChecks",
    "defineAudienceView",
    "renderAudienceHtml",
    "openIcebergTable",
    "adaptiveExecute",
    "hashPayload",
    "createReceipt",
    "verifyReceipt",
    "verifyReceiptChain",
    "createReceiptLedger",
    "planIncrementalization",
    "emitFelderaSql",
    "geo",
    "guardCoords",
    "safeToH3",
    "spatialJoin",
    "nearestNeighbors",
    "geoCrosswalk",
    "distanceDecay",
    "parseWkb",
    "toWkb",
    "parseWkt",
    "toWkt",
    "geoBboxFilter",
  ] as const;
  for (const name of waveFGlobals) {
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS must include ${name}`);
    assert.match(envDts, new RegExp(`const\\s+${name}\\s*:\\s*typeof\\s+_${name}`), `SANDBOX_ENV_DTS must declare ${name}`);
    assert.ok(name in repl, `createDevToolsRepl must expose ${name}`);
  }
  for (const id of ["parquet-and-cols-nest", "dual-exec-join-local", "odcs-contracts-and-ossie", "audience-view-and-mosaic", "cryptographic-receipts", "incremental-feldera-dbsp", "geo-h3-and-geoparquet"] as const) {
    const code = extractRecipeCode(id);
    const jsCode = id === "geo-h3-and-geoparquet" ? code.replace(/\s+as\s+const\b/g, "") : code;
    const out = evaluateOffline(jsCode, (s) => s, playgroundCat);
    assert.equal(out.ok, true, `Recipe ${id} failed offline compile: ${out.error?.message}`);
    if (id === "dual-exec-join-local") {
      assert.equal(out.action?.kind, "frame", `Recipe ${id} returns a Frame that compiles SQL offline with 0 network`);
    } else {
      assert.equal(out.action?.kind, "local", `Recipe ${id} must return a local Table with 0 network`);
      if (out.action?.kind === "local") {
        assert.ok(out.action.table.numRows >= 1, `Recipe ${id} must produce at least 1 row`);
      }
    }
  }

  // Verify 0 `node:*` imports in built browser bundle when present
  const builtAppJsPath = resolve(ROOT, "demo/dist/assets/app.js");
  if (existsSync(builtAppJsPath)) {
    const builtJs = readFileSync(builtAppJsPath, "utf8");
    assert.doesNotMatch(builtJs, /from\s*["']node:|require\(\s*["']node:/, "demo/dist/assets/app.js must contain 0 node:* imports");
  }

  // Verify Monaco virtual workspace type-checks all newly exposed helpers + recipes with 0 errors
  const genLibsPath = resolve(ROOT, "demo/src/generated-libs.ts");
  if (existsSync(genLibsPath)) {
    const { EXTRA_LIBS } = (await import(pathToFileURL(genLibsPath).href)) as {
      readonly EXTRA_LIBS: Readonly<Record<string, string>>;
    };
    assert.ok("file:///node_modules/chdf/mcp.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/mcp.d.ts");
    assert.ok("file:///node_modules/chdf/react.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/react.d.ts");
    assert.ok("file:///node_modules/chdf/ossie.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/ossie.d.ts");
    assert.ok("file:///node_modules/chdf/contracts-odcs.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/contracts-odcs.d.ts");
    assert.ok("file:///node_modules/chdf/lake.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/lake.d.ts");
    assert.ok("file:///node_modules/chdf/audience.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/audience.d.ts");
    assert.ok("file:///node_modules/chdf/receipt.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/receipt.d.ts");
    assert.ok("file:///node_modules/chdf/geo.d.ts" in EXTRA_LIBS, "EXTRA_LIBS must include chdf/geo.d.ts");

    const ddlRecipeCode = extractRecipeCode("schema-ddl-and-migrations");
    const mcpRecipeCode = extractRecipeCode("guardrailed-mcp-llm-tools");
    const f1RecipeCode = extractRecipeCode("parquet-and-cols-nest");
    const f2RecipeCode = extractRecipeCode("dual-exec-join-local");
    const f3RecipeCode = extractRecipeCode("odcs-contracts-and-ossie");
    const f4RecipeCode = extractRecipeCode("audience-view-and-mosaic");
    const f5RecipeCode = extractRecipeCode("cryptographic-receipts");
    const f6RecipeCode = extractRecipeCode("incremental-feldera-dbsp");
    const g3RecipeCode = extractRecipeCode("geo-h3-and-geoparquet");
    const userCode = `
      const _runDdlRecipe = () => {\n${ddlRecipeCode}\n};
      const _runMcpRecipe = () => {\n${mcpRecipeCode}\n};
      const _runF1 = () => {\n${f1RecipeCode}\n};
      const _runF2 = () => {\n${f2RecipeCode}\n};
      const _runF3 = () => {\n${f3RecipeCode}\n};
      const _runF4 = () => {\n${f4RecipeCode}\n};
      const _runF5 = () => {\n${f5RecipeCode}\n};
      const _runF6 = () => {\n${f6RecipeCode}\n};
      const _runG3 = () => {\n${g3RecipeCode}\n};
      const _t = defineTable({ database: "app", name: "t", orderBy: "id", columns: { id: t.UInt64, day: t.Date, v: t.Float64 } });
      const _snap = snapshotFromTables([_t]);
      const _ddl = snapshotToDdl(_snap, { localEngines: true });
      const _eng: string = mapToLocalEngine("SharedMergeTree");
      const _bf = synthesizeBackfill(_t.groupBy("day").agg((r) => ({ s: r.v.sum() })), "app.daily", {
        partitionColumn: "day",
        partitionBy: "toYYYYMM(day)",
        partitions: [202601],
      });
      const _qk = sealedQueryKey("q", { id: 1n });
      const _stub = { run: async () => fromRows([{ id: 1 }]) };
      const _qo = sealedQueryOptions(_stub, "q");
      const _iqo = sealedInfiniteQueryOptions(_stub, "q", { cursorKeys: ["id"], mapCursorParams: () => undefined });
      const _res = createSealedResource(_stub, "q");
      void [_runDdlRecipe, _runMcpRecipe, _runF1, _runF2, _runF3, _runF4, _runF5, _runF6, _runG3, _ddl, _eng, _bf, _qk, _qo, _iqo, _res];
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
        lib: ["ES2022"],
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
      "Monaco virtual workspace must type-check Wave D1-D4 and Wave F4-F15 globals and all 8 new recipes with 0 errors",
    );
  }
});

