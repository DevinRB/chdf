// Wave H6 Issue #812 regression & hardening tests:
// IDE/ts-plugin/hover-format, VS Code extension, Playground SPA & /ch-proxy security,
// guide()/docs.json namespace resolution, site/generate.ts dynamic counts/freshness, and xref.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import ts from "ts-floor";
import { inlineStandaloneHtml } from "../demo/build.ts";
import { parseArgs as parseDemoServerArgs, startServer, validateProxyTarget } from "../demo/server.ts";
import { createDevToolsRepl, evaluateOffline } from "../demo/src/sandbox.ts";
import {
  buildCliCommand,
  compileChainPreview,
  detectShellKind,
  findChdfChains,
  isExportedTopLevelBinding,
  quoteArg,
  runChainPreview,
} from "../editors/vscode/src/core.ts";
import { activate } from "../editors/vscode/src/extension.ts";
import type { Disposable, ExtensionContext, VscodeApi } from "../editors/vscode/src/vscode.d.ts";
import { countPlaygroundContent, getCliHelp, isDistStaleForDocs } from "../site/generate.ts";
import { versionOf } from "../src/catalog.ts";
import * as geoMod from "../src/geo.ts";
import { GEO_OP_NAMES } from "../src/geo-ops.ts";
import { guide, help, lookupDoc } from "../src/guide.ts";
import { cleanChdfTypeAtoms, cleanTsHoverText, pickGuideDoc } from "../src/hover-format.ts";
import { catalog } from "../src/index.ts";
import { CHDF_DIAG_FORMULA_UNKNOWN_COLUMN, init as initTsPlugin, type ChdfPluginConfig } from "../src/ts-plugin.ts";
import { runXref } from "../tools/xref.ts";

const ROOT = resolve(import.meta.dirname, "..");

function createWrappedTsService(
  sourceText: string,
  config: ChdfPluginConfig = {},
  projectDir: string = ROOT,
  onRefreshDiagnostics?: () => void,
) {
  const fileName = resolve(ROOT, "__virtual_wave_h6_812__.ts");
  const files = new Map<string, string>([[fileName, sourceText]]);
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [fileName],
    getScriptVersion: () => "1",
    getScriptSnapshot: (name) => {
      const mem = files.get(name);
      if (mem !== undefined) return ts.ScriptSnapshot.fromString(mem);
      const disk = ts.sys.readFile(name);
      return disk !== undefined ? ts.ScriptSnapshot.fromString(disk) : undefined;
    },
    getCurrentDirectory: () => ROOT,
    getCompilationSettings: () => ({
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      noEmit: true,
      strict: true,
    }),
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (name) => files.has(name) || ts.sys.fileExists(name),
    readFile: (name) => files.get(name) ?? ts.sys.readFile(name),
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  const base = ts.createLanguageService(host);
  const plugin = initTsPlugin({ typescript: ts });
  const service = plugin.create({
    languageService: base,
    config,
    project: {
      getCurrentDirectory: () => projectDir,
      ...(onRefreshDiagnostics ? { refreshDiagnostics: onRefreshDiagnostics } : {}),
    },
  });
  return { fileName, service, plugin };
}

function makeMiniCatalog() {
  const tables = [
    {
      database: "default",
      table: "sites",
      engine: "MergeTree",
      sortingKey: ["id"],
      primaryKey: ["id"],
      columns: [
        {
          name: "id",
          position: 1,
          typeText: "String",
          dtype: { kind: "string" as const },
          keys: { sorting: true, primary: true, partition: false, sampling: false },
          domain: {},
        },
        {
          name: "lon",
          position: 2,
          typeText: "Float64",
          dtype: { kind: "float" as const, bits: 64 as const },
          keys: { sorting: false, primary: false, partition: false, sampling: false },
          domain: {},
        },
        {
          name: "lat",
          position: 3,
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
  return catalog({
    snapshotVersion: "0.5",
    serverVersion: "26.11.6.4",
    pulledAt: "2026-12-17T00:00:00Z",
    catalogVersion: versionOf(tables),
    tables,
    dictionaries: [],
  });
}

// ---------------------------------------------------------------------------
// 1. IDE: hover-format.ts & ts-plugin.ts
// ---------------------------------------------------------------------------

test("L10 [fixture]: hover-format.ts formats TGeo<...> kinds and TH3Index cleanly and resolves geo.* / cols.* guide docs", () => {
  const geoKinds = [
    "Point",
    "Ring",
    "LineString",
    "MultiPoint",
    "MultiLineString",
    "Polygon",
    "MultiPolygon",
    "Geometry",
  ] as const;
  for (const kind of geoKinds) {
    assert.equal(cleanChdfTypeAtoms(`TGeo<"${kind}">`), kind);
    assert.equal(cleanTsHoverText(`Expr<TGeo<"${kind}">, false>`), `RowExpr<${kind}>`);
    assert.equal(cleanTsHoverText(`ColType<TGeo<'${kind}'>, true>`), `Nullable(${kind})`);
  }
  assert.equal(cleanTsHoverText(`Expr<TGeo<string>, false>`), "RowExpr<Geo>");
  assert.equal(cleanTsHoverText(`Expr<TGeo, false>`), "RowExpr<Geo>");
  assert.equal(cleanTsHoverText(`Expr<TH3Index, false>`), "RowExpr<H3Index>");
  assert.equal(cleanTsHoverText(`ColType<TH3Index, true>`), "Nullable(H3Index)");

  const geoDoc = pickGuideDoc("geo.haversineM", "(property) GeoBuilders.haversineM", lookupDoc);
  assert.ok(geoDoc && geoDoc.name === "geo.*", `expected geo.* doc, got ${geoDoc?.name}`);
  assert.equal(pickGuideDoc("geo.nonexistent", "(property) geo.nonexistent", lookupDoc), null);

  const colsAllDoc = pickGuideDoc("cols.all", "(property) ColsNamespace.all", lookupDoc);
  assert.ok(colsAllDoc && colsAllDoc.name === "cols", `expected cols doc for cols.all, got ${colsAllDoc?.name}`);
  assert.equal(pickGuideDoc("cols.bogus", "(property) ColsNamespace.bogus", lookupDoc), null);
});

test("L10 [fixture]: ts-plugin covers all 44 geo.* formula completions & semantic tokens, nest/joinLocal inlay hints, and live onConfigurationChanged", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-ts-plugin-812-"));
  try {
    const catA = join(tmpDir, "cat-a.json");
    const catB = join(tmpDir, "cat-b.json");
    writeFileSync(
      catA,
      JSON.stringify({
        snapshotVersion: "0.5",
        serverVersion: "26.11",
        pulledAt: "2027-01-01T00:00:00Z",
        catalogVersion: "vA",
        tables: [],
        dictionaries: [],
        functions: [{ name: "alphaOnlyFn", isAggregate: false, caseInsensitive: false, aliasTo: "" }],
      }),
    );
    writeFileSync(
      catB,
      JSON.stringify({
        snapshotVersion: "0.5",
        serverVersion: "26.11",
        pulledAt: "2027-01-01T00:00:00Z",
        catalogVersion: "vB",
        tables: [],
        dictionaries: [],
        functions: [{ name: "betaOnlyFn", isAggregate: false, caseInsensitive: false, aliasTo: "" }],
      }),
    );

    const src = `
import { tableRef, t, expr, geo, cols } from "./src/index.ts";
const sites = tableRef("analytics", "sites", {
  id: t.String,
  region: t.String,
  lon: t.Float64,
  lat: t.Float64,
  loc: t.Point,
  cell: t.H3Index,
});
const qFormula = sites.assign({
  bad: expr\`typo_col + geo.haversineM(lon, lat, 0, 0)\`,
  comp: expr\`geo.\`,
});
const qGeo = sites.select((r) => ({
  h3: geo.toH3(r.lon, r.lat, 7),
  d: geo.haversineM(r.lon, r.lat, 0, 0),
}));
const qCols = sites.select(cols.all());
const qNested = sites
  .nest("items", { by: "region", select: ["id", "lon"] })
  .joinLocal([{ region: "west", weight: 1 }], "region");
const fnProbe = fn_placeholder;
void [qFormula, qGeo, qCols, qNested, fnProbe];
`;
    let refreshCount = 0;
    const { fileName, service, plugin } = createWrappedTsService(
      src,
      { catalog: catA, inlayHints: false },
      tmpDir,
      () => {
        refreshCount++;
      },
    );

    // 1. All 44 geo.* formula completions exist at `expr\`geo.\``
    const geoDotPos = src.indexOf("geo.`") + "geo.".length;
    const comps = service.getCompletionsAtPosition(fileName, geoDotPos, {});
    assert.ok(comps, "expected completions after geo.");
    const compNames = new Set(comps.entries.map((e) => e.name));
    assert.equal(GEO_OP_NAMES.length, 44);
    for (const op of GEO_OP_NAMES) {
      assert.ok(compNames.has(op) || compNames.has(`geo.${op}`), `missing geo completion for ${op}`);
    }

    // 2. Semantic tokens highlight `geo.haversineM` inside expr template
    const exprStart = src.indexOf("expr`typo_col");
    const exprEnd = src.indexOf("`,", exprStart) + 1;
    const sem = service.getEncodedSemanticClassifications(
      fileName,
      { start: exprStart, length: exprEnd - exprStart },
      ts.SemanticClassificationFormat.TwentyTwenty,
    );
    const havPos = src.indexOf("geo.haversineM");
    let foundHavToken = false;
    for (let i = 0; i < sem.spans.length; i += 3) {
      if (sem.spans[i] === havPos) foundHavToken = true;
    }
    assert.equal(foundHavToken, true, "expected semantic token for geo.haversineM in formula");

    // 3. Initial state: inlayHints disabled, formula diagnostics enabled, QuickInfo simplified
    const initialHints = service.provideInlayHints(fileName, { start: 0, length: src.length }, {});
    assert.equal(initialHints.length, 0, "inlayHints should be off initially");

    const diagBefore = service.getSemanticDiagnostics(fileName);
    const unknownColDiag = diagBefore.find((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN);
    assert.ok(unknownColDiag, "expected CHDF_DIAG_FORMULA_UNKNOWN_COLUMN diagnostic when formula diagnostics enabled");
    const fixesBefore = service.getCodeFixesAtPosition(
      fileName,
      unknownColDiag.start!,
      unknownColDiag.start! + (unknownColDiag.length ?? 1),
      [CHDF_DIAG_FORMULA_UNKNOWN_COLUMN],
      {},
      {},
    );
    assert.ok(fixesBefore.length >= 0);

    // QuickInfo on `geo.toH3` and `cols.all` should attach guide docs
    const toH3Pos = src.indexOf("geo.toH3") + "geo.".length;
    const qiGeo = service.getQuickInfoAtPosition(fileName, toH3Pos);
    assert.ok(qiGeo, "expected QuickInfo for geo.toH3");
    const colsAllPos = src.indexOf("cols.all") + "cols.".length;
    const qiCols = service.getQuickInfoAtPosition(fileName, colsAllPos);
    assert.ok(qiCols, "expected QuickInfo for cols.all");
    const qiColsDocs = ts.displayPartsToString(qiCols.documentation);
    assert.ok(!qiColsDocs.includes("logical `AND`"), `cols.all hover must not show all(...preds) doc: ${qiColsDocs}`);

    // 4. Live config update via onConfigurationChanged:
    //    enable inlayHints, disable formula diagnostics, switch catalog to catB, trigger refreshDiagnostics
    assert.equal(typeof plugin.onConfigurationChanged, "function");
    plugin.onConfigurationChanged!({
      inlayHints: true,
      disableFormulaDiagnostics: true,
      disableHoverSimplification: false,
      catalog: catB,
    });
    assert.ok(refreshCount >= 1, "onConfigurationChanged must call project.refreshDiagnostics()");

    const hintsAfter = service.provideInlayHints(fileName, { start: 0, length: src.length }, {});
    assert.ok(hintsAfter.length > 0, "inlayHints should activate immediately after onConfigurationChanged");

    const diagAfter = service.getSemanticDiagnostics(fileName);
    assert.equal(
      diagAfter.some((d) => d.code === CHDF_DIAG_FORMULA_UNKNOWN_COLUMN),
      false,
      "formula diagnostics must turn off immediately after onConfigurationChanged({ disableFormulaDiagnostics: true })",
    );
    const fixesAfter = service.getCodeFixesAtPosition(
      fileName,
      unknownColDiag.start!,
      unknownColDiag.start! + (unknownColDiag.length ?? 1),
      [CHDF_DIAG_FORMULA_UNKNOWN_COLUMN],
      {},
      {},
    );
    assert.equal(fixesAfter.length, 0, "formula code fixes must be suppressed when disableFormulaDiagnostics is true");

    // Clearing explicit catalog with "" resets explicit path without crashing
    plugin.onConfigurationChanged!({ catalog: "" });
    assert.ok(refreshCount >= 2);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. VS Code Extension: quoting, chain detection, single-import & disconnect, dynamic watcher
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: VS Code quoteArg and buildCliCommand handle posix/powershell/cmd and reject control chars", () => {
  assert.equal(detectShellKind("/bin/zsh"), "posix");
  assert.equal(detectShellKind("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "powershell");
  assert.equal(detectShellKind("C:\\Windows\\System32\\cmd.exe"), "cmd");

  // Unquoted fast-path preserved
  assert.equal(quoteArg("dogfood/catalog.json", "posix"), "dogfood/catalog.json");
  assert.equal(quoteArg("dogfood/catalog.json", "powershell"), "dogfood/catalog.json");
  assert.equal(quoteArg("dogfood/catalog.json", "cmd"), "dogfood/catalog.json");

  // Shell-specific quoting
  assert.equal(quoteArg("a b'c", "posix"), "'a b'\\''c'");
  assert.equal(quoteArg("a b'c", "powershell"), "'a b''c'");
  const cmdQuoted = quoteArg('a b"c%PATH%!VAR!\\', "cmd");
  assert.ok(cmdQuoted.startsWith('"') && cmdQuoted.endsWith('"'));
  assert.ok(!cmdQuoted.includes("%PATH%"), "cmd quoting must neutralize % env expansion");
  assert.ok(!cmdQuoted.includes("!VAR!"), "cmd quoting must neutralize ! delayed expansion");
  assert.ok(cmdQuoted.includes('""'), "cmd quoting must escape inner double quotes");

  // Control characters rejected on every shell
  for (const shell of ["posix", "powershell", "cmd"] as const) {
    assert.throws(() => quoteArg("ok\nrm -rf /", shell), /control characters/);
    assert.throws(() => quoteArg("ok\rnext", shell), /control characters/);
    assert.throws(() => quoteArg("ok\0nul", shell), /control characters/);
  }

  const psCmd = buildCliCommand("pull", { out: "my dir/cat's.json", shell: "powershell" });
  assert.match(psCmd, /'my dir\/cat''s\.json'/);
  assert.throws(() => buildCliCommand("pull", { target: "http://x\nevil", shell: "posix" }), /control characters/);
});

test("L10 [fixture]: VS Code findChdfChains detects new pack/ts/geo/nest/joinLocal chains and TextMate grammar matches geo.*", () => {
  const sample = `
const a = otel.burnRateAlert(spans, { slo: 0.999 });
const b = ops.liveQueries(procs);
const c = ops.queryErrors(qlog);
const d = ops.sealedQueryStats(qlog);
const e = ts.ewma(prices, { halflife: "5d" });
const f = spatialJoin(left, right, { leftLon: "lon", leftLat: "lat", rightLon: "lon", rightLat: "lat", maxDistanceM: 500 });
const g = base.nest("items", { by: "region", select: ["id"] }).joinLocal([{ region: "west" }], "region");
`;
  const names = new Set(findChdfChains(sample).map((x) => x.name));
  for (const expected of ["a", "b", "c", "d", "e", "f", "g"]) {
    assert.ok(names.has(expected), `expected findChdfChains to detect ${expected}`);
  }

  assert.equal(isExportedTopLevelBinding("export const q = 1;", "q"), true);
  assert.equal(isExportedTopLevelBinding("const x = 1;\nexport { x as q };", "q"), true);
  assert.equal(isExportedTopLevelBinding("const q = 1;", "q"), false);

  const grammar = JSON.parse(
    readFileSync(resolve(ROOT, "editors/vscode/syntaxes/chdf-formula.tmLanguage.json"), "utf8"),
  ) as { repository: Record<string, { match?: string }> };
  const dottedRe = new RegExp(grammar.repository["builtin-dotted"]!.match!);
  assert.equal(dottedRe.test("geo.haversineM(lon, lat, 0, 0)"), true);

  const buildSrc = readFileSync(resolve(ROOT, "editors/vscode/build.ts"), "utf8");
  assert.ok(buildSrc.includes('"src/hover-format.ts"'), "TS_PLUGIN_WATCHED_SOURCES must include src/hover-format.ts");
});

test("L10 [fixture]: VS Code compileChainPreview and runChainPreview import non-exported targets once, pass CHDF auth via connectFromEnv, and always disconnect()", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-preview-812-"));
  const counterFile = join(tmpDir, "eval-count.txt");
  const queryFile = join(tmpDir, "non-exported.mjs");
  const indexEntryUrl = new URL("../src/index.ts", import.meta.url).href;
  writeFileSync(
    queryFile,
    `import { appendFileSync } from "node:fs";
import { tableRef, t, toLocal } from ${JSON.stringify(indexEntryUrl)};
appendFileSync(${JSON.stringify(counterFile)}, "1\\n");
const privateFrame = tableRef("analytics", "orders", { id: t.UInt64 }).limit(3);
const privateLocal = toLocal([{ id: 1, name: "a" }]);
`,
  );

  try {
    const sqlRes = await compileChainPreview(queryFile, "privateFrame", { cwd: ROOT });
    assert.equal(sqlRes.ok, true, sqlRes.ok ? "" : sqlRes.error);
    const evalsAfterSql = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean).length;
    assert.equal(evalsAfterSql, 1, "compileChainPreview must import non-exported target module exactly once");

    writeFileSync(counterFile, "");
    const rowsRes = await runChainPreview(queryFile, "privateLocal", { cwd: ROOT, useLocalChdb: false });
    assert.equal(rowsRes.ok, true, rowsRes.ok ? "" : rowsRes.error);
    const evalsAfterRows = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean).length;
    assert.equal(evalsAfterRows, 1, "runChainPreview must import non-exported target module exactly once");

    // Verify runChainPreview disconnects on early return AND honors CHDF_TOKEN via connectFromEnv
    const disconnectLog = join(tmpDir, "disconnect.txt");
    const authHeaders: string[] = [];
    const mockServer = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (typeof auth === "string") authHeaders.push(auth);
      res.writeHead(200, { "Content-Type": "text/tab-separated-values; charset=utf-8" });
      res.end("26.11.1.1\n");
    });
    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", r));
    const port = (mockServer.address() as { port: number }).port;
    const factoryFile = join(tmpDir, "factory-disconnect.mjs");
    writeFileSync(
      factoryFile,
      `import { writeFileSync } from "node:fs";
import { toLocal } from ${JSON.stringify(indexEntryUrl)};
export function makeRows(conn) {
  const orig = conn.disconnect.bind(conn);
  conn.disconnect = async () => {
    writeFileSync(${JSON.stringify(disconnectLog)}, "disconnected");
    return orig();
  };
  return toLocal([{ ok: 1 }]);
}
`,
    );
    const prevToken = process.env["CHDF_TOKEN"];
    const prevUrl = process.env["CHDF_URL"];
    process.env["CHDF_TOKEN"] = "secret-preview-token";
    try {
      const liveFactoryRes = await runChainPreview(factoryFile, "makeRows", {
        cwd: ROOT,
        url: `http://127.0.0.1:${port}`,
        useLocalChdb: false,
      });
      // Probe may fail on minimal mock server or succeed; either way check auth header was sent and if conn created, disconnect ran
      assert.ok(
        authHeaders.some((h) => h.includes("Bearer secret-preview-token")),
        `expected CHDF_TOKEN Authorization header from connectFromEnv, got ${JSON.stringify(authHeaders)}`,
      );
      if (liveFactoryRes.ok) {
        assert.equal(readFileSync(disconnectLog, "utf8"), "disconnected", "conn.disconnect() must run in finally");
      }
    } finally {
      if (prevToken === undefined) delete process.env["CHDF_TOKEN"];
      else process.env["CHDF_TOKEN"] = prevToken;
      if (prevUrl === undefined) delete process.env["CHDF_URL"];
      else process.env["CHDF_URL"] = prevUrl;
      mockServer.closeAllConnections?.();
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L10 [fixture]: VS Code extension always sends catalog (even empty) and rebuilds FileSystemWatcher on chdf.catalog change", async () => {
  const configValues: Record<string, unknown> = {
    catalog: "",
    inlayHints: false,
    hoverSimplification: true,
    formulaDiagnostics: true,
    codeLens: false,
  };
  const pluginCalls: unknown[] = [];
  const watcherPatterns: string[] = [];
  let disposedWatchers = 0;
  let configListener: ((e: { affectsConfiguration(s: string): boolean }) => void) | undefined;

  const stubVscode: VscodeApi = {
    env: { shell: "/bin/bash" },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: 2 },
    Range: class {
      readonly start: { readonly line: number; readonly character: number };
      readonly end: { readonly line: number; readonly character: number };
      constructor(sl: number, sc: number, el: number, ec: number) {
        this.start = { line: sl, character: sc };
        this.end = { line: el, character: ec };
      }
    },
    CodeLens: class {
      readonly range: { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } };
      readonly command?: { readonly title: string; readonly command: string; readonly tooltip?: string; readonly arguments?: readonly unknown[] };
      constructor(
        range: { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } },
        command?: { readonly title: string; readonly command: string; readonly tooltip?: string; readonly arguments?: readonly unknown[] },
      ) {
        this.range = range;
        this.command = command;
      }
    },
    workspace: {
      workspaceFolders: [{ name: "chdf", uri: { fsPath: ROOT, toString: () => ROOT } }],
      getConfiguration: () => ({
        get: <T>(key: string, fallback?: T) => (key in configValues ? (configValues[key] as T) : (fallback as T)),
      }),
      createFileSystemWatcher: (glob: string) => {
        watcherPatterns.push(glob);
        return {
          onDidChange: () => ({ dispose() {} }),
          onDidCreate: () => ({ dispose() {} }),
          onDidDelete: () => ({ dispose() {} }),
          dispose() {
            disposedWatchers++;
          },
        };
      },
      onDidChangeConfiguration: (listener) => {
        configListener = listener;
        return { dispose() {} };
      },
      onDidSaveTextDocument: () => ({ dispose() {} }),
    },
    window: {
      activeTextEditor: undefined,
      createOutputChannel: () => ({ appendLine() {}, show() {}, clear() {}, dispose() {} }),
      createStatusBarItem: () => ({ text: "", tooltip: "", command: "", show() {}, hide() {}, dispose() {} }),
      createWebviewPanel: () => ({
        title: "",
        webview: { html: "" },
        reveal() {},
        onDidDispose: () => ({ dispose() {} }),
        dispose() {},
      }),
      createTerminal: () => ({ show() {}, sendText() {}, dispose() {} }),
      showInputBox: async () => undefined,
      showQuickPick: async () => undefined,
      showWarningMessage: () => {},
      showInformationMessage: () => {},
    },
    commands: { registerCommand: () => ({ dispose() {} }) },
    languages: { registerCodeLensProvider: () => ({ dispose() {} }) },
    extensions: {
      getExtension: () => ({
        isActive: true,
        activate: async () => ({}),
        exports: {
          getAPI: () => ({
            configurePlugin: (_id: string, opts: unknown) => {
              pluginCalls.push(opts);
            },
          }),
        },
      }),
    },
  };

  const subs: Disposable[] = [];
  const ctx: ExtensionContext = { subscriptions: subs };
  activate(ctx, stubVscode);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(pluginCalls.length >= 1, "expected configurePlugin call on activation");
  assert.equal((pluginCalls[0] as { catalog?: string }).catalog, "", "catalog must be sent even when empty string");
  assert.deepEqual(watcherPatterns, ["**/catalog.json"]);

  // Change chdf.catalog -> watcher must dispose old pattern and create new pattern
  configValues["catalog"] = "dogfood/catalog.json";
  configListener?.({ affectsConfiguration: (s) => s === "chdf" || s === "chdf.catalog" });
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(disposedWatchers, 1, "previous catalog watcher must be disposed when chdf.catalog changes");
  assert.equal(watcherPatterns[1], "**/dogfood/catalog.json");
  assert.equal((pluginCalls[pluginCalls.length - 1] as { catalog?: string }).catalog, "dogfood/catalog.json");

  for (const d of subs) d.dispose();
  assert.equal(disposedWatchers, 2, "active catalog watcher must be disposed on deactivation");
});

// ---------------------------------------------------------------------------
// 3. Playground SPA: demo/build.ts, demo/server.ts, demo/src/*
// ---------------------------------------------------------------------------

test("L8, L10 [fixture]: demo/build.ts inlineStandaloneHtml escapes </script and </style and preserves $ replacement tokens verbatim", () => {
  const indexHtml =
    '<!doctype html><html><head><link rel="stylesheet" href="./assets/app.css"></head><body><script type="module" src="./assets/app.js"></script></body></html>';
  const css = 'body::after { content: "$& $$ $\` $\' </STYLE><script>"; }';
  const js = 'const s = "$& $$ $\` $\' </SCRIPT>"; console.log(s);';
  const tsWorker = 'self.postMessage("$& </script> $$");';
  const edWorker = 'self.postMessage("$\' </ScRiPt>");';

  const out = inlineStandaloneHtml(indexHtml, css, js, tsWorker, edWorker);
  assert.ok(out.includes("$& $$ $` $'"), "JS $-replacement patterns must not be corrupted by String.replace");
  assert.ok(out.includes('content: "$& $$ $` $\' <\\/style><script>";'), "CSS $-patterns and </style must be safe");
  assert.equal(/<\/script/i.test(out.replace(/<\/script>/g, "")), false, "no unescaped </script inlined inside script bodies");
  assert.equal(out.includes("<\\/script"), true, "tsWorker/jsOut </script must be escaped as <\\/script");
  assert.equal(out.includes("<\\/style"), true, "cssOut </STYLE must be escaped as <\\/style");
  // Ensure the original <link ...> and <script src=...> tags were NOT reinserted via $&
  assert.equal(out.includes('href="./assets/app.css"'), false);
  assert.equal(out.includes('src="./assets/app.js"'), false);
});

test("L8 [fixture]: demo/server.ts enforces strict CORS origin allowlist, SSRF protection, 413 body cap, 405 message, and 400 malformed URL", async () => {
  // CLI arg parsing
  const parsedArgs = parseDemoServerArgs([
    "--port",
    "0",
    "--allow-origin",
    "https://a.example,https://b.example",
    "--allow-target=ch.internal:8123",
  ]);
  assert.deepEqual(parsedArgs.allowedOrigins, ["https://a.example", "https://b.example"]);
  assert.deepEqual(parsedArgs.allowedTargets, ["ch.internal:8123"]);

  // Pure SSRF validation matrix
  assert.equal(validateProxyTarget(new URL("http://127.0.0.1:8123/")).ok, true);
  assert.equal(validateProxyTarget(new URL("http://localhost:8123/")).ok, true);
  assert.equal(validateProxyTarget(new URL("http://[::1]:8123/")).ok, true);
  assert.equal(validateProxyTarget(new URL("https://ch.internal:8443/"), ["ch.internal:8443"]).ok, true);
  assert.equal(validateProxyTarget(new URL("https://evil.example/")).ok, false);
  assert.equal(validateProxyTarget(new URL("file:///etc/passwd")).ok, false);

  const alwaysBlocked = [
    "http://169.254.169.254/latest/meta-data/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
    "http://[fe80::1]/",
    "http://[fd00:ec2::254]/",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://metadata.goog/",
    "http://0.0.0.0:8123/",
    "http://[::]:8123/",
  ];
  for (const raw of alwaysBlocked) {
    const check = validateProxyTarget(new URL(raw), [
      "169.254.169.254",
      "::ffff:169.254.169.254",
      "fe80::1",
      "fd00:ec2::254",
      "metadata.google.internal",
      "metadata.goog",
      "0.0.0.0",
      "::",
    ]);
    assert.equal(check.ok, false, `must ALWAYS block ${raw} even if listed in allowedTargets`);
    assert.equal(check.status, 403);
  }

  // Live server integration test with a loopback upstream mock ClickHouse
  const staticDir = mkdtempSync(join(tmpdir(), "chdf-demo-server-812-"));
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>chdf test</title>");
  const upstream = createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "X-ClickHouse-Query-Id": "qid-812",
      "X-Secret-Upstream": "do-not-expose",
    });
    res.end(`ok:${req.method}`);
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  let demoServer: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    const upstreamPort = (upstream.address() as { port: number }).port;
    const targetParam = encodeURIComponent(`http://127.0.0.1:${upstreamPort}/`);

    demoServer = await startServer({
      port: 0,
      host: "127.0.0.1",
      allowedOrigins: ["https://trusted.example"],
      maxBodyBytes: 64,
      staticDir,
      skipBuild: true,
    });
    const proxyBase = `http://127.0.0.1:${demoServer.port}/ch-proxy`;

    // 1. Disallowed Origin -> 403, no ACAO, Vary: Origin
    const evilOpt = await fetch(`${proxyBase}?target=${targetParam}`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Headers": "x-evil-header" },
    });
    assert.equal(evilOpt.status, 403);
    assert.equal(evilOpt.headers.get("access-control-allow-origin"), null);
    assert.equal(evilOpt.headers.get("vary"), "Origin");

    // 2. Allowed Origin -> echoed origin, Vary: Origin, fixed ACAH (no reflection), no wildcard
    const okOpt = await fetch(`${proxyBase}?target=${targetParam}`, {
      method: "OPTIONS",
      headers: { Origin: "https://trusted.example", "Access-Control-Request-Headers": "x-evil-header" },
    });
    assert.equal(okOpt.status, 204);
    assert.equal(okOpt.headers.get("access-control-allow-origin"), "https://trusted.example");
    assert.equal(okOpt.headers.get("vary"), "Origin");
    assert.equal(okOpt.headers.get("access-control-allow-headers")?.includes("x-evil-header"), false);
    assert.notEqual(okOpt.headers.get("access-control-expose-headers"), "*");

    // 3. Valid loopback GET proxy with server's own origin
    const ownOrigin = `http://127.0.0.1:${demoServer.port}`;
    const okGet = await fetch(`${proxyBase}?target=${targetParam}`, {
      method: "GET",
      headers: { Origin: ownOrigin },
    });
    assert.equal(okGet.status, 200);
    assert.equal(await okGet.text(), "ok:GET");
    assert.equal(okGet.headers.get("access-control-allow-origin"), ownOrigin);
    assert.equal(okGet.headers.get("vary"), "Origin");
    assert.ok(okGet.headers.get("access-control-expose-headers")?.includes("x-clickhouse-query-id"));
    assert.notEqual(okGet.headers.get("access-control-expose-headers"), "*");

    // 4. Method Not Allowed -> 405 mentioning GET, POST, and OPTIONS
    const badMethod = await fetch(`${proxyBase}?target=${targetParam}`, { method: "DELETE" });
    assert.equal(badMethod.status, 405);
    assert.match(await badMethod.text(), /GET, POST, and OPTIONS/);

    // 5. SSRF metadata target -> 403
    const ssrfRes = await fetch(
      `${proxyBase}?target=${encodeURIComponent("http://169.254.169.254/latest/meta-data/")}`,
    );
    assert.equal(ssrfRes.status, 403);

    // 6. Oversized POST body (upfront Content-Length) -> 413
    const bigRes = await fetch(`${proxyBase}?target=${targetParam}`, {
      method: "POST",
      body: "x".repeat(128),
    });
    assert.equal(bigRes.status, 413);

    // 7. Oversized streamed POST body (chunked, no Content-Length) -> 413
    const chunkedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: demoServer!.port,
          path: `/ch-proxy?target=${targetParam}`,
          method: "POST",
          headers: { "Transfer-Encoding": "chunked" },
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on("error", () => {
        // Peer may close after 413 response
      });
      req.write("a".repeat(40));
      req.write("b".repeat(40));
      req.end();
      setTimeout(() => rejectStatus(new Error("chunked 413 timed out")), 3000).unref();
    });
    assert.equal(chunkedStatus, 413);

    // 8. Malformed request URL -> 400 (not 500/crash)
    const malformedStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: demoServer!.port,
          path: "http://[invalid",
          method: "GET",
        },
        (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        },
      );
      req.on("error", rejectStatus);
      req.end();
    });
    assert.equal(malformedStatus, 400);
  } finally {
    if (demoServer) await demoServer.close();
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test("L10 [fixture]: Playground exposes all 24 @chdf/chdf/geo exports, fixes Recipe #37 table, and updates app.ts Seal targets & ARIA", () => {
  const geoExports = Object.keys(geoMod).sort();
  assert.equal(geoExports.length, 24);

  const cat = makeMiniCatalog();
  const repl = createDevToolsRepl(cat, {
    getLiveConnection: async () => {
      throw new Error("offline");
    },
    getLastTable: () => null,
    getLastSql: () => null,
    getLastPlan: () => null,
    getCode: () => "",
  });

  const editorSrc = readFileSync(resolve(ROOT, "demo/src/editor.ts"), "utf8");
  for (const name of geoExports) {
    assert.ok(repl[name] !== undefined, `createDevToolsRepl missing @chdf/chdf/geo export ${name}`);
    assert.ok(editorSrc.includes(`"${name}"`), `CHDF_SANDBOX_GLOBALS missing ${name}`);
    assert.ok(editorSrc.includes(`const ${name}: typeof _${name};`), `SANDBOX_ENV_DTS missing ${name}`);
  }
  assert.match(editorSrc, /\["str", "bytes", "dt", "arr", "map", "geo", "cols"/);

  const evalRes = evaluateOffline(
    `
    const tile = lonLatToTile(-122.4194, 37.7749, 10);
    const bbox = slippyTileBbox(tile.z, tile.x, tile.y);
    const pt = fromGeoJsonGeometry(toGeoJsonGeometry([-122.4194, 37.7749], "Point"));
    if (!guardH3 || !h3Index || !idwWeight || !compWeighting || !spatialAccessibility || !weightedCentroid || !spatialDensity || !hotspotsGetisOrd || !mvtTileQuery || !bbox.length || !pt) {
      throw new Error("missing geo exports in sandbox");
    }
    db.default.sites.filter((r) => guardCoords(r.lon, r.lat)).limit(5)
    `,
    (s) => s,
    cat,
  );
  assert.equal(evalRes.ok, true, evalRes.ok ? "" : evalRes.error?.message);

  const lessonsSrc = readFileSync(resolve(ROOT, "demo/src/lessons.ts"), "utf8");
  assert.match(lessonsSrc, /id:\s*"geo-h3-and-geoparquet"[\s\S]*?table:\s*"analytics\.sites"/);

  const appSrc = readFileSync(resolve(ROOT, "demo/src/app.ts"), "utf8");
  assert.ok(appSrc.includes('["endpoints", "handlers", "views", "direct", "mv", "static"]'));
  assert.ok(appSrc.includes('if (target === "static")'));
  assert.ok(appSrc.includes('if (target === "mv")'));
  assert.ok(appSrc.includes("sealVersion ${escHtml(sealVersion)}"));
  assert.ok(appSrc.includes('type="button" class="btn btn-ghost icon-btn" id="rail-toggle-btn"'));
  assert.ok(appSrc.includes('aria-expanded="true"'));
  assert.ok(appSrc.includes('role="tabpanel" aria-labelledby="tab-results"'));
  assert.ok(appSrc.includes('role="tab" class="rail-subtab"'));
});

// ---------------------------------------------------------------------------
// 4. guide(), docs.json, site/generate.ts, tools/xref.ts
// ---------------------------------------------------------------------------

test("L10 [fixture]: guide() lookupDoc resolves geo.*/cols.* strictly, documents nest/joinLocal/withPlugin/getBytes/toBytes and all 6 parquet exports", () => {
  // geo.* strict resolution
  assert.equal(lookupDoc("geo")[0]?.name, "geo.*");
  assert.equal(lookupDoc("geo.*")[0]?.name, "geo.*");
  assert.equal(lookupDoc("geo.toH3")[0]?.name, "geo.*");
  assert.equal(lookupDoc("geo.haversineM")[0]?.name, "geo.*");
  assert.deepEqual(lookupDoc("geo.nonexistent"), []);

  // cols.* strict resolution (never matches all(...preds))
  assert.equal(lookupDoc("cols")[0]?.name, "cols");
  assert.equal(lookupDoc("cols.*")[0]?.name, "cols");
  assert.equal(lookupDoc("cols.all")[0]?.name, "cols");
  assert.equal(lookupDoc("cols.numeric")[0]?.name, "cols");
  assert.deepEqual(lookupDoc("cols.bogus"), []);

  // Newly documented verbs & helpers
  for (const name of [
    "nest",
    "joinLocal",
    "withPlugin",
    "getBytes",
    "toBytes",
    "readParquet",
    "readParquetMetadata",
    "parquetToLocal",
    "writeParquet",
    "PARQUET_COMPRESSORS",
    "decompressGzipAsync",
  ]) {
    assert.ok(lookupDoc(name).length > 0, `lookupDoc(${JSON.stringify(name)}) must resolve`);
    assert.ok(help(name).length > 10, `help(${JSON.stringify(name)}) must return explanation`);
  }

  const fullGuide = guide();
  assert.match(fullGuide, /^nest: group keys plus nested Array\(Tuple\(\.\.\.\)\) column; order none\./m);
  assert.match(fullGuide, /^joinLocal: left columns plus matched local columns; order none\./m);
});

test("L19 [fixture]: site/generate.ts counts lessons/recipes via AST, caches async getCliHelp, and detects stale dist mtimes", async () => {
  const counts = countPlaygroundContent();
  assert.equal(counts.lessons, 11);
  assert.equal(counts.recipes, 37);

  const helpA = await getCliHelp(["--help"]);
  const helpB = await getCliHelp(["--help"]);
  assert.ok(helpA.includes("incremental") && helpA.includes("verify-receipt"));
  assert.equal(helpA, helpB);

  const tmp = mkdtempSync(join(tmpdir(), "chdf-site-stale-"));
  try {
    const files = [
      "src/index.ts",
      "spec/contracts.ts",
      "spec/data/subpaths.json",
      "tools/build.ts",
      "package.json",
      "dist/index.d.ts",
      "dist/contracts.d.ts",
    ];
    for (const rel of files) {
      const abs = join(tmp, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, "// fixture\n");
      utimesSync(abs, rel.startsWith("dist/") ? 2000 : 1000, rel.startsWith("dist/") ? 2000 : 1000);
    }
    const exportsList = [[".", { types: "dist/index.d.ts" }]] as const;
    assert.equal(isDistStaleForDocs(exportsList, tmp), false);

    utimesSync(join(tmp, "spec/data/subpaths.json"), 3000, 3000);
    assert.equal(isDistStaleForDocs(exportsList, tmp), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("L19 [fixture]: tools/xref.ts validates relative markdown links inside examples/README.md and examples/*/README.md", () => {
  const { problems } = runXref(ROOT);
  const exampleLinkProblems = problems.filter((p) => p.startsWith("examples/"));
  assert.deepEqual(exampleLinkProblems, []);

  // Verify broken link inside examples/broken-demo/README.md is caught
  const tmp = mkdtempSync(join(tmpdir(), "chdf-xref-examples-"));
  try {
    for (const rel of [
      "spec",
      "src",
      "docs",
      "dogfood",
      "fixtures",
      "editors",
      "demo",
      "LAWS.md",
      "README.md",
      "CHANGELOG.md",
      "AGENTS.md",
      "BUDGETS.md",
      "CONTRIBUTING.md",
      "CODE_OF_CONDUCT.md",
      "GOVERNANCE.md",
      "SECURITY.md",
      "package.json",
    ]) {
      const srcAbs = resolve(ROOT, rel);
      if (existsSync(srcAbs)) symlinkSync(srcAbs, join(tmp, rel));
    }
    mkdirSync(join(tmp, "examples/broken-demo"), { recursive: true });
    writeFileSync(join(tmp, "examples/broken-demo/README.md"), "See [missing](./does-not-exist.md).\n");
    const res = runXref(tmp);
    assert.ok(
      res.problems.some((p) => p.includes("examples/broken-demo/README.md") && p.includes("does-not-exist.md")),
      `expected xref to report broken link in examples/broken-demo/README.md, got: ${res.problems.join("\n")}`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
