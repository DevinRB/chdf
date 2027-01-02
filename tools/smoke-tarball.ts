// End-to-end smoke test for the packed `@chdf/chdf` npm release tarball.
//
// Verifies in an isolated temporary ESM project (with `--offline` and zero network/runtime deps):
//   1. All subpath exports in `package.json` resolve and export non-empty runtime values.
//   2. Core DSL compile/bind (`sql()`), source round-trip (`toSource`/`parseSource`), local execution
//      (`toLocal` + `@chdf/chdf/io`), Arrow IPC (`@chdf/chdf/arrow`), sealing + Web-Fetch handler
//      (`@chdf/chdf/seal` + `@chdf/chdf/sealed`), docs (`@chdf/chdf/guide` + `@chdf/chdf/guide/packs`),
//      all 7 domain packs, `@chdf/chdf/sources`, `@chdf/chdf/chdb` optional-peer guard, and
//      `@chdf/chdf/ts-plugin` (both ESM and CJS plugin factories).
//   3. Installed CLI (`npx --no-install chdf --help`, `--version`, `guide wavg`).
//
// Usage:
//   node tools/smoke-tarball.ts [--pack-out <dir>] [--tarball-dir <dir>] [--tarball <file>] [--skip-build]

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const IS_WIN = process.platform === "win32";

function findNpmScript(binName: "npm-cli.js" | "npx-cli.js"): string | undefined {
  const execDir = dirname(process.execPath);
  const candidates = [
    join(execDir, "node_modules", "npm", "bin", binName),
    join(execDir, "..", "lib", "node_modules", "npm", "bin", binName),
  ];
  return candidates.find((p) => existsSync(p));
}

function runNpm(args: readonly string[], cwd: string): string {
  const cli = findNpmScript("npm-cli.js");
  if (cli) {
    return execFileSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  if (IS_WIN) {
    return execFileSync("cmd.exe", ["/d", "/c", "npm", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return execFileSync("npm", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runNpx(args: readonly string[], cwd: string): string {
  const cli = findNpmScript("npx-cli.js");
  if (cli) {
    return execFileSync(process.execPath, [cli, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  if (IS_WIN) {
    return execFileSync("cmd.exe", ["/d", "/c", "npx", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return execFileSync("npx", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  const val = process.argv[idx + 1];
  if (!val || val.startsWith("--")) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

const packOutArg = parseArg("--pack-out");
const tarballArg = parseArg("--tarball");
const tarballDirArg = parseArg("--tarball-dir");
const skipBuild = process.argv.includes("--skip-build");

const rootPkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
  readonly name: string;
  readonly version: string;
  readonly exports: Readonly<Record<string, unknown>>;
};
const subpathsManifest = JSON.parse(readFileSync(join(ROOT, "spec", "data", "subpaths.json"), "utf8")) as {
  readonly subpaths: readonly { readonly subpath: string }[];
};
const expectedExportKeys = subpathsManifest.subpaths.map((s) => s.subpath).sort();
const exportKeys = Object.keys(rootPkg.exports).sort();
assert.deepEqual(exportKeys, expectedExportKeys, "package.json exports must match spec/data/subpaths.json");

const work = mkdtempSync(join(realpathSync(tmpdir()), "chdf-smoke-tarball-"));
try {
  let tgzPath: string;
  if (tarballArg) {
    tgzPath = resolve(tarballArg);
    assert.ok(existsSync(tgzPath), `Tarball not found: ${tgzPath}`);
  } else if (tarballDirArg) {
    const dir = resolve(tarballDirArg);
    const tgzFiles = readdirSync(dir).filter((f) => f.endsWith(".tgz")).sort();
    assert.equal(tgzFiles.length, 1, `Expected 1 .tgz in ${dir}, found ${tgzFiles.length}: ${tgzFiles.join(", ")}`);
    tgzPath = join(dir, tgzFiles[0]!);
  } else {
    const packDir = join(work, "pack");
    mkdirSync(packDir, { recursive: true });
    const packArgs = ["pack", ...(skipBuild ? ["--ignore-scripts"] : []), "--pack-destination", packDir];
    const packStdout = runNpm(packArgs, ROOT).trim();
    const tgzName = packStdout.split(/\r?\n/).at(-1)?.trim();
    assert.ok(tgzName && tgzName.endsWith(".tgz"), `Unexpected npm pack output:\n${packStdout}`);
    tgzPath = join(packDir, tgzName);
    if (packOutArg) {
      const outDir = resolve(packOutArg);
      mkdirSync(outDir, { recursive: true });
      const copied = join(outDir, tgzName);
      copyFileSync(tgzPath, copied);
      tgzPath = copied;
    }
  }

  const consumer = join(work, "consumer");
  const npmCache = join(work, "npm-cache");
  mkdirSync(consumer, { recursive: true });
  mkdirSync(npmCache, { recursive: true });

  writeFileSync(
    join(consumer, "package.json"),
    `${JSON.stringify({ name: "chdf-tarball-smoke", private: true, type: "module" }, null, 2)}\n`,
    "utf8",
  );

  runNpm(["install", "--no-audit", "--no-fund", "--offline", "--cache", npmCache, tgzPath], consumer);

  const installedPkg = JSON.parse(
    readFileSync(join(consumer, "node_modules", "@chdf", "chdf", "package.json"), "utf8"),
  ) as {
    readonly name: string;
    readonly version: string;
    readonly dependencies?: Record<string, string>;
    readonly exports: Record<string, unknown>;
  };
  assert.equal(installedPkg.name, "@chdf/chdf");
  assert.equal(installedPkg.version, rootPkg.version);
  assert.equal(Object.keys(installedPkg.dependencies ?? {}).length, 0, "Installed package must have zero runtime dependencies");
  assert.deepEqual(Object.keys(installedPkg.exports).sort(), exportKeys);

  const subpaths = exportKeys.map((k) => (k === "." ? "@chdf/chdf" : `@chdf/chdf/${k.slice(2)}`));

  writeFileSync(
    join(consumer, "smoke.mjs"),
    `import assert from "node:assert/strict";
import { createRequire } from "node:module";

const subpaths = ${JSON.stringify(subpaths)};
const loaded = new Map();
for (const spec of subpaths) {
  const mod = await import(spec);
  const keys = Object.keys(mod);
  assert.ok(keys.length > 0, \`Subpath \${spec} must have non-empty runtime exports\`);
  loaded.set(spec, mod);
}

// 1. Core DSL compile, bind, source round-trip, and local execution
const chdf = loaded.get("@chdf/chdf");
const io = loaded.get("@chdf/chdf/io");
const trades = chdf.tableRef("market", "trades", {
  symbol: chdf.t.LowCardinality(chdf.t.String),
  price: chdf.t.Float64,
  qty: chdf.t.UInt32,
});
const frame = trades
  .filter((r) => r.symbol.eq(chdf.param("sym")))
  .groupBy("symbol")
  .agg((r) => ({ n: chdf.count(), total: r.price.mul(r.qty).sum() }));
const compiled = frame.bind({ sym: "SPY" }).sql();
assert.ok(compiled.sql.includes("SELECT") && compiled.sql.includes("{sym:String}"), compiled.sql);
const src = chdf.toSource(frame.toIR());
const reparsed = chdf.parseSource(src, { mode: "safe" });
assert.equal(chdf.planHash(reparsed), chdf.planHash(frame.toIR()));

const tbl = io.fromCsv("sym,px\\nSPY,500\\nQQQ,400\\n");
const filtered = chdf.toLocal(tbl).filter((r) => r.px.gt(450)).collect();
assert.equal(filtered.numRows, 1);

// 2. Arrow codec round-trip
const arrow = loaded.get("@chdf/chdf/arrow");
const ipc = arrow.encodeArrowStream(filtered);
const decoded = arrow.decodeArrowStream(ipc, filtered.meta);
assert.equal(decoded.numRows, 1);

// 3. Seal & Sealed runtime handler
const sealMod = loaded.get("@chdf/chdf/seal");
const sealed = loaded.get("@chdf/chdf/sealed");
const out = sealMod.seal(
  { q: frame },
  { target: "endpoints", signKey: "smoke-key", signKeyId: "k1" },
);
const manifest = sealed.verifyManifest(out.manifest, {
  signature: out.signature,
  verifyKey: "smoke-key",
  keyId: "k1",
});
const handler = sealed.createSealedHandler(out.serverArtifact, {
  url: "https://ch.example.invalid",
  fetch: async () => new Response(new Uint8Array([0]), { status: 200 }),
});
const compiledSchema = io.toJsonSchema(frame.sql());
const sealedSchema = io.toJsonSchema(manifest.queries[0]);
assert.equal(compiledSchema.parameters.properties.sym.type, "string");
assert.deepEqual(sealedSchema.row.required, ["symbol", "n", "total"]);
const miss = await handler(new Request("https://app.example.invalid/unknown", { method: "POST" }));
assert.equal(miss.status, 404);
const hit = await handler(new Request("https://app.example.invalid" + manifest.queries[0].route + "?sym=SPY", { method: "GET" }));
assert.equal(hit.status, 200);

// 4. Guide & pack docs
const guideMod = loaded.get("@chdf/chdf/guide");
assert.ok(guideMod.guide().length > 100);
assert.ok(guideMod.help("wavg").includes("Weighted average"));
assert.ok(guideMod.help("qf.bsGreeks").includes("bsGreeks"));

// 5. All 7 domain packs
assert.equal(typeof loaded.get("@chdf/chdf/packs/qf").qf.bsGreeks, "function");
assert.equal(typeof loaded.get("@chdf/chdf/packs/otel").otel.redMetrics, "function");
assert.equal(typeof loaded.get("@chdf/chdf/packs/macro").macro.macroQuadrant, "function");
assert.equal(typeof loaded.get("@chdf/chdf/packs/futures").futures.rollYield, "function");
assert.equal(typeof loaded.get("@chdf/chdf/packs/analytics").analytics.funnel, "function");
assert.equal(typeof loaded.get("@chdf/chdf/packs/genai").genai.tokenUsage, "function");
assert.equal(typeof loaded.get("@chdf/chdf/packs/ops").ops.queryLogSummary, "function");

// 6. Sources descriptor
const sources = loaded.get("@chdf/chdf/sources");
const desc = sources.fileExpr("events.parquet");
assert.equal(desc.kind, "file");
assert.equal(desc.format, "Parquet");

// 7. chdb optional peer guard
const chdbMod = loaded.get("@chdf/chdf/chdb");
const transport = chdbMod.createChdbTransport();
assert.equal(transport.kind, "direct");
assert.equal(typeof transport.probe, "function");
assert.equal(typeof transport.execute, "function");
assert.equal(typeof transport.exec, "function");
assert.equal(typeof transport.close, "function");
await transport.close();
let chdbOutcome = "absent";
try {
  const conn = await chdbMod.connectLocal();
  chdbOutcome = "connected";
  await conn.close?.();
} catch (err) {
  assert.ok(err instanceof chdf.ChdfError, \`Expected ChdfError when chdb peer is absent, got \${String(err)}\`);
  assert.equal(err.code, "E-CAPABILITY");
  assert.match(err.message, /chdb/i);
}

// 8. ts-plugin ESM & CJS factories
const tsPluginEsm = loaded.get("@chdf/chdf/ts-plugin");
assert.equal(typeof tsPluginEsm.default, "function");
assert.equal(typeof tsPluginEsm.init, "function");
assert.equal(tsPluginEsm.default, tsPluginEsm.init);
assert.equal(typeof tsPluginEsm.default({ typescript: {} }).create, "function");

const require = createRequire(import.meta.url);
const tsPluginCjs = require("@chdf/chdf/ts-plugin");
assert.equal(typeof tsPluginCjs, "function");
assert.equal(typeof tsPluginCjs.init, "function");
assert.equal(typeof tsPluginCjs({ typescript: {} }).create, "function");

// 9. MCP server & LLM tool adapters
const mcpMod = loaded.get("@chdf/chdf/mcp");
const mcpSrv = mcpMod.createMcpServer();
const initRes = await mcpSrv.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
assert.equal(initRes.result.protocolVersion, "2025-03-26");
const listedTools = await mcpSrv.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
assert.ok(listedTools.result.tools.some((tool) => tool.name === "search_chdf_guide"));
assert.ok(!listedTools.result.tools.some((tool) => tool.name === "query_safe_plan"));
const llmTools = mcpMod.toLlmTools({ model: undefined }, { provider: "openai" });
assert.ok(Array.isArray(llmTools) && llmTools.length > 0);

// 9b. Pure-JS Parquet subpath
const parquetMod = loaded.get("@chdf/chdf/parquet");
assert.equal(typeof parquetMod.readParquet, "function");

// 10. Schema-as-code DDL, migrations & catalog seeding
const ddlMod = loaded.get("@chdf/chdf/ddl");
const defTbl = ddlMod.defineTable({
  database: "smoke",
  name: "events",
  columns: { ts: chdf.t.DateTime64(3), sym: chdf.t.String },
  engine: "ReplacingMergeTree",
  orderBy: ["sym", "ts"],
});
assert.ok(defTbl.toDDL().includes("CREATE TABLE IF NOT EXISTS"));
assert.equal(ddlMod.mapToLocalEngine("SharedReplacingMergeTree"), "ReplacingMergeTree");
const snapTbl = ddlMod.snapshotFromTables([defTbl]);
assert.equal(ddlMod.planMigration(snapTbl, snapTbl).hasChanges, false);

// 11. Zero-dependency React / TanStack Query / SWR adapters
const reactMod = loaded.get("@chdf/chdf/react");
assert.deepEqual(reactMod.sealedQueryKey("q", { tenant: "acme" }), ["chdf", "sealed", "q", { tenant: "acme" }]);
const reactRes = reactMod.createSealedResource({ run: async () => { throw new Error("lazy"); } }, "q");
assert.equal(reactRes.status(), "pending");

// 12. Zero-dependency Mosaic connector, URL state & Explore handler
const mosaicMod = loaded.get("@chdf/chdf/mosaic");
assert.equal(typeof mosaicMod.createHybridPreaggConnector, "function");
assert.equal(typeof mosaicMod.requestToSearchParams, "function");
assert.equal(typeof mosaicMod.searchParamsToRequest, "function");
assert.equal(typeof mosaicMod.createExploreHandler, "function");
const mConn = mosaicMod.createHybridPreaggConnector([{ sym: "SPY", px: 500, num: 100, den: 2 }], {
  dimensions: ["sym"],
  measures: { px: "additive", rate: { kind: "ratio", numerator: "num", denominator: "den" } },
});
const mRows = await mConn.query({ type: "json", groupBy: ["sym"], measures: ["px", "rate"] });
assert.equal(Array.isArray(mRows) && mRows.length === 1 && mRows[0].rate === 50, true);
const mSp = mosaicMod.requestToSearchParams({ from: "events", by: ["sym"], limit: 10 });
const mReq = mosaicMod.searchParamsToRequest(mSp);
assert.equal(mReq.from, "events");
assert.equal(mReq.limit, 10);
const mExploreRes = await mosaicMod.createExploreHandler([{ sym: "SPY", px: 500 }], { title: "Smoke Explore" })(
  new Request("https://app.example.invalid/"),
);
assert.equal(mExploreRes.status, 200);
assert.ok((await mExploreRes.text()).includes("Smoke Explore"));

// 13. Apache Ossie / OSI converter subpath
const ossieMod = loaded.get("@chdf/chdf/ossie");
assert.equal(typeof ossieMod.fromOssie, "function");
assert.equal(typeof ossieMod.toOssie, "function");
const ossieDoc = ossieMod.toOssie([{ database: "smoke", table: "orders", roles: { eventTime: "ts" } }]);
assert.equal(ossieMod.fromOssie(ossieDoc).datasets[0].table, "orders");

// 14. ODCS v3.2 data contracts & vectorized checks subpath
const contractsMod = loaded.get("@chdf/chdf/contracts");
assert.equal(typeof contractsMod.fromOdcs, "function");
assert.equal(typeof contractsMod.toOdcs, "function");
const odcsDoc = contractsMod.toOdcs(defTbl);
assert.equal(contractsMod.fromOdcs(odcsDoc).apiVersion, "v3.2.0");

// 15. Provenance-linked audience views & <chdf-explore> Web Component subpath
const audienceMod = loaded.get("@chdf/chdf/audience");
assert.equal(typeof audienceMod.defineAudienceView, "function");
assert.equal(typeof audienceMod.renderAudienceHtml, "function");
assert.equal(typeof audienceMod.defineChdfExploreElement, "function");
const audView = audienceMod.defineAudienceView({ title: "Smoke", sections: [{ body: "Rev {{metric:q.rev}}" }] });
assert.ok(audienceMod.renderAudienceHtml(audView, { q: [{ rev: 42 }] }).includes("chdf-provenance"));

// 16. Pure-JS Apache Iceberg edge lakehouse subpath
const lakeMod = loaded.get("@chdf/chdf/lake");
assert.equal(typeof lakeMod.openIcebergTable, "function");
assert.equal(typeof lakeMod.adaptiveExecute, "function");

// 17. Cryptographic analytical receipts subpath
const receiptMod = loaded.get("@chdf/chdf/receipt");
assert.equal(typeof receiptMod.createReceipt, "function");
assert.equal(typeof receiptMod.verifyReceiptChain, "function");
const smokeLedger = receiptMod.createReceiptLedger({ key: "smoke-key" });
smokeLedger.append({ payload: { q: "smoke" }, issuedAt: "2027-01-01T00:00:00.000Z", decision: "ALLOW", tool: "run_sealed_query" });
assert.equal(smokeLedger.verify().ok, true);

// 18. Spatial analytics, H3 & WKB/WKT codecs subpath
const geoMod = loaded.get("@chdf/chdf/geo");
const geoPt = { type: "Point", coordinates: [-122.4194, 37.7749] };
const geoEwkb = geoMod.toWkb(geoPt, { srid: 4326 });
const geoDecoded = geoMod.parseWkb(geoEwkb);
assert.equal(geoDecoded.srid, 4326);
assert.equal(geoDecoded.geometry.type, "Point");
assert.equal(geoMod.parseWkt(geoMod.toWkt(geoPt)).type, "Point");
const geoTile = geoMod.lonLatToTile(-122.4194, 37.7749, 10);
assert.equal(geoTile.z, 10);
assert.ok(geoMod.slippyTileBbox(geoTile.z, geoTile.x, geoTile.y).length === 4);

console.log(JSON.stringify({ subpaths: subpaths.length, chdbOutcome, sqlOk: true, tsPluginOk: true }));
`,
    "utf8",
  );

  const esmOut = execFileSync(process.execPath, [join(consumer, "smoke.mjs")], {
    cwd: consumer,
    encoding: "utf8",
  }).trim();
  const parsed = JSON.parse(esmOut) as { readonly subpaths: number; readonly chdbOutcome: string };
  assert.equal(parsed.subpaths, exportKeys.length);

  // Also test CJS loading (`require()` and `await import()`) across all subpaths in standalone `.cjs` files.
  writeFileSync(
    join(consumer, "smoke-plugin.cjs"),
    `const assert = require("node:assert/strict");
const plugin = require("@chdf/chdf/ts-plugin");
assert.equal(typeof plugin, "function");
assert.equal(typeof plugin.init, "function");
assert.equal(typeof plugin({ typescript: {} }).create, "function");
`,
    "utf8",
  );
  execFileSync(process.execPath, [join(consumer, "smoke-plugin.cjs")], { cwd: consumer, encoding: "utf8" });

  writeFileSync(
    join(consumer, "smoke-cjs.cjs"),
    `const assert = require("node:assert/strict");

const subpaths = ${JSON.stringify(subpaths)};
const requiredMods = new Map();
for (const spec of subpaths) {
  const mod = require(spec);
  const keys = Object.keys(mod);
  assert.ok(keys.length > 0 || typeof mod === "function", \`CJS require(\${spec}) must have non-empty exports\`);
  requiredMods.set(spec, mod);
}

// Real API calls via require("@chdf/chdf"), require("@chdf/chdf/sealed"), and every subpath
const chdf = require("@chdf/chdf");
const io = require("@chdf/chdf/io");
const arrow = require("@chdf/chdf/arrow");
const sealMod = require("@chdf/chdf/seal");
const sealed = require("@chdf/chdf/sealed");
const guideMod = require("@chdf/chdf/guide");
require("@chdf/chdf/guide/packs");
const sources = require("@chdf/chdf/sources");
const chdbMod = require("@chdf/chdf/chdb");
const mcpMod = require("@chdf/chdf/mcp");
const ddlMod = require("@chdf/chdf/ddl");
const reactMod = require("@chdf/chdf/react");
const mosaicMod = require("@chdf/chdf/mosaic");
const geoMod = require("@chdf/chdf/geo");
const tsPlugin = require("@chdf/chdf/ts-plugin");

const trades = chdf.tableRef("market", "trades", {
  symbol: chdf.t.LowCardinality(chdf.t.String),
  price: chdf.t.Float64,
  qty: chdf.t.UInt32,
});
const frame = trades
  .filter((r) => r.symbol.eq(chdf.param("sym")))
  .groupBy("symbol")
  .agg((r) => ({ n: chdf.count(), total: r.price.mul(r.qty).sum() }));
const compiled = frame.bind({ sym: "SPY" }).sql();
assert.ok(compiled.sql.includes("SELECT") && compiled.sql.includes("{sym:String}"), compiled.sql);
const reparsed = chdf.parseSource(chdf.toSource(frame.toIR()), { mode: "safe" });
assert.equal(chdf.planHash(reparsed), chdf.planHash(frame.toIR()));

const tbl = io.fromCsv("sym,px\\nSPY,500\\nQQQ,400\\n");
const filtered = chdf.toLocal(tbl).filter((r) => r.px.gt(450)).collect();
assert.equal(filtered.numRows, 1);
const ipc = arrow.encodeArrowStream(filtered);
const decoded = arrow.decodeArrowStream(ipc, filtered.meta);
assert.equal(decoded.numRows, 1);

const out = sealMod.seal(
  { q: frame },
  { target: "endpoints", signKey: "cjs-smoke-key", signKeyId: "k1" },
);
const manifest = sealed.verifyManifest(out.manifest, {
  signature: out.signature,
  verifyKey: "cjs-smoke-key",
  keyId: "k1",
});
const client = sealed.createSealedClient(manifest, { url: "https://ch.example.invalid" });
const sealedCall = client.call("q", { sym: "SPY" });
assert.equal(sealedCall.hash, manifest.queries[0].hash);
const handler = sealed.createSealedHandler(out.serverArtifact, {
  url: "https://ch.example.invalid",
  fetch: async () => new Response(new Uint8Array([0]), { status: 200 }),
});
const compiledSchema = io.toJsonSchema(frame.sql());
const sealedSchema = io.toJsonSchema(manifest.queries[0]);
assert.equal(compiledSchema.parameters.properties.sym.type, "string");
assert.deepEqual(sealedSchema.row.required, ["symbol", "n", "total"]);

assert.ok(guideMod.guide().length > 100);
assert.ok(guideMod.help("wavg").includes("Weighted average"));
assert.ok(guideMod.help("qf.bsGreeks").includes("bsGreeks"));
assert.equal(typeof require("@chdf/chdf/packs/qf").qf.bsGreeks, "function");
assert.equal(typeof require("@chdf/chdf/packs/otel").otel.redMetrics, "function");
assert.equal(typeof require("@chdf/chdf/packs/macro").macro.macroQuadrant, "function");
assert.equal(typeof require("@chdf/chdf/packs/futures").futures.rollYield, "function");
assert.equal(typeof require("@chdf/chdf/packs/analytics").analytics.funnel, "function");
assert.equal(typeof require("@chdf/chdf/packs/genai").genai.tokenUsage, "function");
assert.equal(typeof require("@chdf/chdf/packs/ops").ops.queryLogSummary, "function");
assert.equal(sources.fileExpr("events.parquet").format, "Parquet");
assert.equal(typeof mcpMod.createMcpServer, "function");
assert.equal(typeof mcpMod.createMcpHandler, "function");
assert.equal(typeof mcpMod.serveMcpStdio, "function");
assert.equal(typeof mcpMod.toLlmTools, "function");
assert.equal(typeof mcpMod.executeLlmToolCall, "function");
assert.equal(typeof ddlMod.defineTable, "function");
assert.equal(typeof ddlMod.snapshotFromTables, "function");
assert.equal(typeof ddlMod.mapToLocalEngine, "function");
assert.equal(typeof ddlMod.snapshotToDdl, "function");
assert.equal(typeof ddlMod.planMigration, "function");
assert.equal(typeof ddlMod.executeDdlStatements, "function");
assert.equal(typeof ddlMod.seedCatalog, "function");
assert.equal(typeof reactMod.sealedQueryKey, "function");
assert.equal(typeof reactMod.sealedQueryOptions, "function");
assert.equal(typeof reactMod.sealedInfiniteQueryOptions, "function");
assert.equal(typeof reactMod.createSealedResource, "function");
assert.equal(typeof tsPlugin, "function");
assert.equal(typeof tsPlugin({ typescript: {} }).create, "function");

// Mosaic & Geo functional assertions in CJS
const cjsGeoPt = { type: "Point", coordinates: [-122.4194, 37.7749] };
const cjsGeoEwkb = geoMod.toWkb(cjsGeoPt, { srid: 4326 });
assert.equal(geoMod.parseWkb(cjsGeoEwkb).srid, 4326);
assert.equal(geoMod.parseWkt(geoMod.toWkt(cjsGeoPt)).type, "Point");
assert.equal(geoMod.lonLatToTile(-122.4194, 37.7749, 10).z, 10);
const cjsSp = mosaicMod.requestToSearchParams({ from: "events", by: ["sym"], limit: 5 });
assert.equal(mosaicMod.searchParamsToRequest(cjsSp).limit, 5);

async function main() {
  const miss = await handler(new Request("https://app.example.invalid/unknown", { method: "POST" }));
  assert.equal(miss.status, 404);
  const hit = await handler(new Request("https://app.example.invalid" + manifest.queries[0].route + "?sym=SPY", { method: "GET" }));
  assert.equal(hit.status, 200);

  const cjsMosaic = mosaicMod.createHybridPreaggConnector([{ sym: "SPY", px: 500, num: 100, den: 2 }], {
    dimensions: ["sym"],
    measures: { px: "additive", rate: { kind: "ratio", numerator: "num", denominator: "den" } },
  });
  const cjsMosaicRows = await cjsMosaic.query({ type: "json", groupBy: ["sym"], measures: ["px", "rate"] });
  assert.equal(Array.isArray(cjsMosaicRows) && cjsMosaicRows.length === 1 && cjsMosaicRows[0].rate === 50, true);
  const cjsExplore = await mosaicMod.createExploreHandler([{ sym: "SPY", px: 500 }], { title: "CJS Explore" })(
    new Request("https://app.example.invalid/"),
  );
  assert.equal(cjsExplore.status, 200);

  const transport = chdbMod.createChdbTransport();
  await transport.close();
  try {
    const conn = await chdbMod.connectLocal();
    await conn.close?.();
  } catch (err) {
    assert.ok(err instanceof chdf.ChdfError, \`Expected ChdfError in CJS, got \${String(err)}\`);
    assert.equal(err.code, "E-CAPABILITY");
  }

  // Dynamic await import(...) from CJS across all subpaths shares the same runtime module graph
  for (const spec of subpaths) {
    const esmMod = await import(spec);
    assert.ok(Object.keys(esmMod).length > 0, \`CJS await import(\${spec}) must be non-empty\`);
  }
  const esmChdf = await import("@chdf/chdf");
  const esmSealed = await import("@chdf/chdf/sealed");
  assert.equal(esmChdf.tableRef, chdf.tableRef);
  assert.equal(esmChdf.ChdfError, chdf.ChdfError);
  assert.equal(esmSealed.createSealedClient, sealed.createSealedClient);

  console.log(JSON.stringify({ cjsSubpaths: requiredMods.size, cjsRequireOk: true, cjsImportOk: true }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`,
    "utf8",
  );
  const cjsOut = execFileSync(process.execPath, [join(consumer, "smoke-cjs.cjs")], { cwd: consumer, encoding: "utf8" }).trim();
  const cjsParsed = JSON.parse(cjsOut) as { readonly cjsSubpaths: number };
  assert.equal(cjsParsed.cjsSubpaths, exportKeys.length);

  // CLI checks via `npx --no-install chdf` from the installed package.
  const helpOut = runNpx(["--no-install", "chdf", "--help"], consumer);
  assert.match(helpOut, /chdf/i);
  assert.match(helpOut, /\binit\b/);
  assert.match(helpOut, /\bpull\b/);
  assert.match(helpOut, /\bseal\b/);

  const verOut = runNpx(["--no-install", "chdf", "--version"], consumer).trim();
  assert.equal(verOut, `chdf ${rootPkg.version}`);

  const initDryOut = runNpx(["--no-install", "chdf", "init", "--dir", "starter", "--dry-run"], consumer);
  assert.match(initDryOut, /Dry run \(no files written\)/);

  const guideOut = runNpx(["--no-install", "chdf", "guide", "wavg"], consumer);
  assert.match(guideOut, /Weighted average/);

  console.log(
    `Tarball smoke passed on ${process.platform}/${process.arch}: ${parsed.subpaths} subpaths (ESM + CJS require/import), ts-plugin (ESM+CJS), chdb (${parsed.chdbOutcome}), CLI (${verOut}).`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
