// Tests for the zero-config VS Code / OpenVSX companion extension (`editors/vscode/`, #368):
// verifies manifest, TextMate formula injection grammar, pure core helpers (catalog status,
// chain detection, SQL preview subprocess compilation, HTML rendering, CLI commands), esbuild
// bundle + bundled tsserver plugin staging, and extension activation against a stub VS Code host.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { buildVscodeExtension } from "../editors/vscode/build.ts";
import {
  buildCliCommand,
  compileChainPreview,
  findChdfChains,
  formatPreviewSql,
  inspectCatalogFile,
  renderOfflineGuide,
  renderRowsPreviewHtml,
  renderSqlPreviewHtml,
  resolveNodeInvocation,
  runChainPreview,
  workspaceUsesChdf,
} from "../editors/vscode/src/core.ts";
import type { Disposable, ExtensionContext, VscodeApi } from "../editors/vscode/src/vscode.d.ts";

const ROOT = resolve(import.meta.dirname, "..");
const EXT_ROOT = resolve(ROOT, "editors/vscode");

test("decision 0119 (#368) [fixture]: VS Code extension manifest and TextMate formula injection grammar are valid and match expr/where syntax", () => {
  const rootPkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")) as { readonly version: string };
  const pkg = JSON.parse(readFileSync(resolve(EXT_ROOT, "package.json"), "utf8")) as {
    readonly version: string;
    readonly main: string;
    readonly scripts: Record<string, string>;
    readonly contributes: {
      readonly typescriptServerPlugins: readonly { readonly name: string; readonly enableForWorkspaceTypeScriptVersions: boolean }[];
      readonly grammars: readonly { readonly scopeName: string; readonly path: string; readonly injectTo: readonly string[] }[];
      readonly commands: readonly { readonly command: string }[];
      readonly configuration: { readonly properties: Record<string, unknown> };
    };
  };

  assert.equal(pkg.version, rootPkg.version, "editors/vscode/package.json version must stay synced with root package.json");
  assert.equal(pkg.main, "./dist/extension.cjs");
  assert.ok(pkg.scripts.package && !pkg.scripts.package.includes("--no-dependencies"), "package script must include bundled chdf-ts-plugin");
  assert.equal(pkg.contributes.typescriptServerPlugins[0]?.name, "chdf-ts-plugin");
  assert.equal(pkg.contributes.typescriptServerPlugins[0]?.enableForWorkspaceTypeScriptVersions, true);
  assert.deepEqual(
    pkg.contributes.commands.map((c) => c.command).sort(),
    ["chdf.doctor", "chdf.guide", "chdf.previewRows", "chdf.previewSql", "chdf.pullCatalog"],
  );
  for (const key of [
    "chdf.catalog",
    "chdf.inlayHints",
    "chdf.hoverSimplification",
    "chdf.formulaDiagnostics",
    "chdf.codeLens",
    "chdf.previewUrl",
    "chdf.previewRowsLimit",
    "chdf.previewLocalChdb",
    "chdf.nodePath",
  ]) {
    assert.ok(key in pkg.contributes.configuration.properties, `expected setting ${key}`);
  }

  // Validate TextMate injection grammar JSON and every regex pattern
  const grammar = JSON.parse(readFileSync(resolve(EXT_ROOT, pkg.contributes.grammars[0]!.path), "utf8")) as {
    readonly scopeName: string;
    readonly injectionSelector: string;
    readonly repository: Record<string, { readonly begin?: string; readonly end?: string; readonly match?: string; readonly patterns?: readonly { readonly match?: string }[] }>;
  };
  assert.equal(grammar.scopeName, "chdf.formula.injection");
  assert.match(grammar.injectionSelector, /source\.ts/);

  for (const [ruleName, rule] of Object.entries(grammar.repository)) {
    for (const pat of [rule.begin, rule.end, rule.match, ...(rule.patterns ?? []).map((p) => p.match)]) {
      if (!pat) continue;
      assert.doesNotThrow(() => new RegExp(pat), `invalid regex in grammar rule ${ruleName}: ${pat}`);
    }
  }

  const beginRe = new RegExp(grammar.repository["chdf-formula-template"]!.begin!);
  assert.ok(beginRe.test("where`price > 10`"));
  assert.ok(beginRe.test("expr`sum(price)`"));
  const builtinRe = new RegExp(grammar.repository["builtin-dotted"]!.match!);
  assert.ok(builtinRe.test("str.lower(symbol)"));
  assert.ok(builtinRe.test("dt.floor(ts)"));
  assert.ok(builtinRe.test("fn.cityHash64(symbol)"));
  const bareBuiltinRe = new RegExp(grammar.repository["builtin-bare"]!.match!);
  for (const call of ["ln(x)", "exp(x)", "sqrt(x)", "erf(x)", "erfc(x)", "round(x, 2)", "keys(m)", "plus(d, '1d')", "minus(d, '1d')"]) {
    assert.ok(bareBuiltinRe.test(call), `expected builtin-bare to match ${call}`);
  }
  const aggRe = new RegExp(grammar.repository["reduction-call"]!.match!);
  assert.ok(aggRe.test("quantile(price, 0.95)"));
  assert.ok(aggRe.test("ewm(price, 0.5)"), "ewm is a valid formula reduction since #539");
  assert.ok(aggRe.test("rowNumber(score)"));
  assert.ok(!aggRe.test("price_sum"));
  assert.ok(!aggRe.test("bogusAgg(price, 0.5)"), "bogusAgg is not a valid formula reduction");
});

test("decision 0119 (#368) [fixture]: VS Code extension core helpers inspect catalogs, detect chdf chains, render SQL preview HTML, and compile queries in an isolated subprocess", async () => {
  // 1. inspectCatalogFile against committed dogfood/catalog.json
  const summary = inspectCatalogFile(ROOT, "dogfood/catalog.json");
  assert.ok(summary);
  assert.ok(summary.tables > 0);
  assert.match(summary.statusText, /\$\(database\) chdf: \d+ table/);
  assert.match(summary.tooltip, /ClickHouse:/);
  assert.equal(inspectCatalogFile(ROOT, "nonexistent_catalog.json"), null);

  // 2. findChdfChains detects exported and column-0 top-level const chdf chains (Frame, LocalFrame, Table I/O),
  //    while ignoring plain exports and indented function/block-scoped const declarations
  const sampleSrc = [
    'import { count, t, tableRef, toLocal } from "@chdf/chdf";',
    'import { fromCsv } from "@chdf/chdf/io";',
    "export const VERSION = 1;",
    'export const trades = tableRef("market", "trades", { symbol: t.String, price: t.Float64 });',
    'const topQ = trades.filter((r) => r.price.gt(10));',
    'const on = trades.limit(5);',
    'function inside() {',
    '  const nested = trades.filter((r) => r.price.gt(0));',
    '\tconst tabbed = trades.limit(1);',
    '  return nested ?? tabbed;',
    '}',
    'export const topSymbols = trades.groupBy("symbol").agg((r) => ({ n: count(), avg: r.price.mean() }));',
    'export const localCsv = fromCsv("a,b\\n1,2");',
    'export const filtered = toLocal(localCsv).filter((r) => r.a.gt(0));',
  ].join("\n");
  const chains = findChdfChains(sampleSrc);
  assert.deepEqual(
    chains.map((c) => c.name),
    ["trades", "topQ", "on", "topSymbols", "localCsv", "filtered"],
  );
  assert.equal(chains.find((c) => c.name === "on")?.character, "const ".length);

  // 3. buildCliCommand formats --url, --local, and --file cleanly with scoped npx @chdf/chdf
  assert.equal(
    buildCliCommand("pull", { target: "https://play.clickhouse.com", out: "catalog.json", types: "catalog.d.ts" }),
    "npx @chdf/chdf pull --url https://play.clickhouse.com --out catalog.json --types catalog.d.ts",
  );
  assert.equal(buildCliCommand("pull", { file: "./trades.parquet", out: "catalog.json" }), "npx @chdf/chdf pull --file ./trades.parquet --out catalog.json");
  assert.equal(buildCliCommand("doctor", { local: true }), "npx @chdf/chdf doctor --local");

  // 4. compileChainPreview and runChainPreview evaluate real temporary chdf modules in an isolated subprocess
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-test-"));
  try {
    const queryFile = join(tmpDir, "queries.ts");
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const ioPath = resolve(ROOT, "src/io.ts").replace(/\\/g, "/");
    writeFileSync(
      queryFile,
      [
        `import { count, desc, t, tableRef, toLocal } from ${JSON.stringify(indexPath)};`,
        `import { fromCsv } from ${JSON.stringify(ioPath)};`,
        'const trades = tableRef("market", "trades", { symbol: t.String, price: t.Float64 });',
        'export const bySymbol = trades.filter((r) => r.price.gt(10)).groupBy("symbol").agg((r) => ({ n: count(), avg: r.price.mean() }));',
        'export const rawTbl = fromCsv("symbol,price\\nAAPL,185.5\\nMSFT,420.25\\nNVDA,\\n");',
        'export const topLocal = toLocal(rawTbl).sortBy(desc("price"));',
      ].join("\n"),
      "utf8",
    );

    const preview = await compileChainPreview(queryFile, "bySymbol");
    assert.equal(preview.ok, true, `expected preview ok, got error: ${preview.error}`);
    assert.equal(preview.symbol, "bySymbol");
    assert.match(preview.sql ?? "", /SELECT .*FROM `market`\.`trades`/);
    assert.ok(preview.planHash && preview.planHash.length >= 16);

    const formatted = formatPreviewSql(preview.sql!);
    assert.ok(formatted.includes("\nFROM "));
    const html = renderSqlPreviewHtml(preview, { nonce: "testnonce" });
    assert.ok(html.includes("bySymbol") && /SELECT\s/.test(html) && html.includes("Bound Parameters") && html.includes('data-action="previewRows"'));

    const errHtml = renderSqlPreviewHtml({ ok: false, symbol: "bad", fileName: queryFile, error: "E-NAME: <oops>", suggestion: "Check column" });
    assert.ok(errHtml.includes("&lt;oops&gt;") && errHtml.includes("Check column"));

    // 5. runChainPreview on LocalFrame (in-memory, zero network)
    const localRows = await runChainPreview(queryFile, "topLocal", { limit: 10 });
    assert.equal(localRows.ok, true, `expected localRows ok, got error: ${localRows.error}`);
    assert.equal(localRows.mode, "local");
    assert.equal(localRows.columns?.length, 2);
    assert.equal(localRows.columns?.[1]?.rightAligned, true);
    assert.equal(localRows.rows?.length, 3);
    assert.equal(localRows.rows?.[0]?.[0], "MSFT");
    assert.equal(localRows.rows?.[2]?.[1], null);

    const rowsHtml = renderRowsPreviewHtml(localRows, { nonce: "n2" });
    assert.ok(rowsHtml.includes("topLocal") && rowsHtml.includes("MSFT") && rowsHtml.includes('<span class="null">NULL</span>') && rowsHtml.includes("col-type"));

    // 6. runChainPreview on Table with truncation sets complete=false and renders warning banner
    const slicedTbl = await runChainPreview(queryFile, "rawTbl", { limit: 2 });
    assert.equal(slicedTbl.ok, true);
    assert.equal(slicedTbl.mode, "table");
    assert.equal(slicedTbl.numRows, 2);
    assert.equal(slicedTbl.totalRows, 3);
    assert.equal(slicedTbl.complete, false);
    assert.ok(renderRowsPreviewHtml(slicedTbl).includes("WARNING: INCOMPLETE RESULT"));

    // 7. runChainPreview on detached Frame with useLocalChdb=false preserves compiled SQL alongside guidance
    const det = await runChainPreview(queryFile, "bySymbol", { limit: 5, useLocalChdb: false });
    assert.equal(det.ok, false);
    assert.match(det.sql ?? "", /SELECT .*FROM `market`\.`trades`/);
    assert.match(det.error ?? "", /offline/i);
    assert.ok(renderRowsPreviewHtml(det).includes("Compiled SQL"));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("decision 0119 (#368) [fixture]: editors/vscode builds extension.cjs + bundled chdf-ts-plugin and activates cleanly against a stub VS Code host", async () => {
  const built = await buildVscodeExtension();
  const req = createRequire(import.meta.url);

  // Staged Apache-2.0 files and versioned tsserver plugin manifest exist for VSIX packaging
  const stagedPluginPkg = JSON.parse(readFileSync(resolve(EXT_ROOT, "node_modules/chdf-ts-plugin/package.json"), "utf8")) as {
    readonly name: string;
    readonly version: string;
    readonly main: string;
  };
  assert.equal(stagedPluginPkg.name, "chdf-ts-plugin");
  assert.equal(stagedPluginPkg.version, built.version);
  assert.equal(stagedPluginPkg.main, "./index.cjs");
  assert.ok(readFileSync(resolve(EXT_ROOT, "LICENSE"), "utf8").includes("Apache License"));
  assert.ok(readFileSync(resolve(EXT_ROOT, "NOTICE"), "utf8").includes("chdf"));

  // Bundled tsserver plugin loads cleanly via CJS require()
  const tsPluginInit = req(built.pluginPath) as unknown;
  assert.equal(typeof tsPluginInit, "function", "bundled chdf-ts-plugin must export init function");

  // Extension host bundle loads and activates cleanly
  const extMod = req(built.extensionPath) as {
    activate(ctx: ExtensionContext, vscodeOverride?: VscodeApi): void;
    deactivate(): void;
  };
  assert.equal(typeof extMod.activate, "function");

  const registeredCommands = new Set<string>();
  const configuredPlugins: { id: string; config: unknown }[] = [];
  let statusBarText = "";
  let lensProvider: { provideCodeLenses(doc: { fileName: string; getText(): string }): unknown[] } | undefined;
  const noopDisposable: Disposable = { dispose() {} };

  const stubVscode: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: 2 },
    Range: class {
      readonly start;
      readonly end;
      constructor(sl: number, sc: number, el: number, ec: number) {
        this.start = { line: sl, character: sc };
        this.end = { line: el, character: ec };
      }
    },
    CodeLens: class {
      readonly range;
      readonly command;
      constructor(range: any, command?: any) {
        this.range = range;
        this.command = command;
      }
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: ROOT, toString: () => `file://${ROOT}` }, name: "chdf" }],
      getConfiguration: () => ({
        get: <T>(section: string, def?: T): T =>
          (section === "catalog" ? "dogfood/catalog.json" : section === "inlayHints" ? true : def) as T,
      }),
      onDidChangeConfiguration: () => noopDisposable,
      onDidSaveTextDocument: () => noopDisposable,
      createFileSystemWatcher: () => ({
        ...noopDisposable,
        onDidChange: () => noopDisposable,
        onDidCreate: () => noopDisposable,
        onDidDelete: () => noopDisposable,
      }),
    },
    window: {
      createStatusBarItem: () => ({
        ...noopDisposable,
        get text() {
          return statusBarText;
        },
        set text(v: string) {
          statusBarText = v;
        },
        show() {},
        hide() {},
      }),
      createOutputChannel: () => ({ ...noopDisposable, clear() {}, appendLine() {}, show() {} }),
      createTerminal: () => ({ ...noopDisposable, show() {}, sendText() {} }),
      createWebviewPanel: () => ({
        ...noopDisposable,
        title: "",
        webview: { html: "" },
        reveal() {},
        onDidDispose: () => noopDisposable,
      }),
      showInputBox: async () => undefined,
      showQuickPick: async () => undefined,
      showInformationMessage: () => {},
      showWarningMessage: () => {},
    },
    commands: {
      registerCommand: (cmd) => {
        registeredCommands.add(cmd);
        return noopDisposable;
      },
    },
    languages: {
      registerCodeLensProvider: (_sel, prov) => {
        lensProvider = prov as never;
        return noopDisposable;
      },
    },
    extensions: {
      getExtension: () => ({
        isActive: true,
        activate: async () => undefined,
        exports: {
          getAPI: () => ({
            configurePlugin: (id, config) => {
              configuredPlugins.push({ id, config });
            },
          }),
        },
      }),
    },
  };

  const ctx: ExtensionContext = { subscriptions: [] };
  extMod.activate(ctx, stubVscode);
  await Promise.resolve();

  assert.deepEqual([...registeredCommands].sort(), ["chdf.doctor", "chdf.guide", "chdf.previewRows", "chdf.previewSql", "chdf.pullCatalog"]);
  assert.equal(configuredPlugins.length, 1);
  assert.equal(configuredPlugins[0]!.id, "chdf-ts-plugin");
  assert.deepEqual(configuredPlugins[0]!.config, {
    catalog: "dogfood/catalog.json",
    disableHoverSimplification: false,
    disableFormulaDiagnostics: false,
    inlayHints: true,
  });
  assert.match(statusBarText, /\$\(database\) chdf: \d+ table/);
  assert.ok(lensProvider);
  const lenses = lensProvider.provideCodeLenses({
    fileName: "q.ts",
    getText: () => 'export const q = tableRef("db", "t", { id: t.Int32 }).filter((r) => r.id.gt(0));',
  }) as readonly { readonly command?: { readonly command: string } }[];
  assert.equal(lenses.length, 2);
  assert.deepEqual(
    lenses.map((l) => l.command?.command),
    ["chdf.previewSql", "chdf.previewRows"],
  );
});

test("decision 0119 (#416) [fixture]: VS Code extension resolves Node cleanly under Electron, guards Node < 22.18, renders BoundParam[]/unbound, formats Date/Instant/Decimal cells, detects expanded chains, and gates status bar", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-416-"));
  try {
    // 1. resolveNodeInvocation: explicit nodePath, Electron PATH preference, Electron fallback with ELECTRON_RUN_AS_NODE=1
    const explicit = resolveNodeInvocation("/custom/bin/node", {
      env: { PATH: "" },
      versions: { electron: "30.0.0", node: "20.18.0" },
      execPath: "/Applications/Code.app/Electron",
    });
    assert.equal(explicit.command, "/custom/bin/node");

    const fakeBinDir = join(tmpDir, "bin");
    const fakeNode = join(fakeBinDir, "node");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(fakeNode, 0o755);

    const electronWithPath = resolveNodeInvocation("", {
      env: { PATH: fakeBinDir },
      versions: { electron: "30.0.0", node: "20.18.0" },
      execPath: "/Applications/Code.app/Electron",
      platform: "linux",
    });
    assert.equal(electronWithPath.command, fakeNode);
    assert.equal(electronWithPath.env.ELECTRON_RUN_AS_NODE, undefined);

    const electronFallback = resolveNodeInvocation("", {
      env: { PATH: join(tmpDir, "empty-path") },
      versions: { electron: "30.0.0", node: "20.18.0" },
      execPath: "/Applications/Code.app/Electron",
      platform: "linux",
    });
    assert.equal(electronFallback.command, "/Applications/Code.app/Electron");
    assert.equal(electronFallback.env.ELECTRON_RUN_AS_NODE, "1");

    const plainNode = resolveNodeInvocation("", {
      env: { PATH: "" },
      versions: { node: "22.18.0" },
      execPath: "/usr/local/bin/node",
    });
    assert.equal(plainNode.command, "/usr/local/bin/node");
    assert.equal(plainNode.env.ELECTRON_RUN_AS_NODE, undefined);

    // 2. Expanded CHDF_CHAIN_HINT detects tap, pipe, roll, cum, distinct, union, and @chdf/chdf/sources openers
    const expandedSrc = [
      "export const a = base.tap(() => {});",
      "export const b = base.pipe((f) => f);",
      "export const c = base.roll({ window: '7d' });",
      "export const d = base.cum({ orderBy: 'ts' });",
      "export const e = base.distinct();",
      "export const f = base.union(other);",
      "export const g = file(conn, './data.parquet');",
      "export const h = sqlite(conn, './app.db', 'users');",
      "export const i = url(conn, 'https://example.com/a.csv');",
      "export const j = s3(conn, { url: 'https://s3.example/a.parquet' });",
      "export const k = postgres(conn, { namedCollection: 'pg', table: 't' });",
      "export const l = mysql(conn, { namedCollection: 'my', table: 't' });",
      "export const m = iceberg(conn, { namedCollection: 'ice' });",
      "export const n = deltaLake(conn, { url: 'https://s3.example/delta' });",
      "export const plain = 42;",
    ].join("\n");
    assert.deepEqual(
      findChdfChains(expandedSrc).map((x) => x.name),
      ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n"],
    );

    // 3. BoundParam[] array + unbound params + cwd + Date/Instant/Decimal formatting in preview subprocesses
    const dataSubdir = join(tmpDir, "work");
    mkdirSync(dataSubdir, { recursive: true });
    writeFileSync(join(dataSubdir, "marker.txt"), "ok", "utf8");

    const queryFile = join(tmpDir, "typed-preview.ts");
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const ioPath = resolve(ROOT, "src/io.ts").replace(/\\/g, "/");
    writeFileSync(
      queryFile,
      [
        `import { existsSync } from "node:fs";`,
        `import { param, t, tableRef } from ${JSON.stringify(indexPath)};`,
        `import { fromRows } from ${JSON.stringify(ioPath)};`,
        `if (!existsSync("marker.txt")) throw new Error("cwd was not passed to preview subprocess");`,
        `const minPx = param("minPx", t.Float64);`,
        `const trades = tableRef("market", "trades", { symbol: t.String, price: t.Float64 });`,
        `export const parameterized = trades.filter((r) => r.price.gt(10).and(r.price.ge(minPx)));`,
        `export const richTable = fromRows(`,
        `  [{ day: "2025-01-01", at: "2025-01-01T00:00:00.000Z", amt: "123.45", tags: [1, 2] }],`,
        `  { columns: { day: t.Date32, at: t.DateTime64(3, "UTC"), amt: t.Decimal(10, 2), tags: t.Array(t.Int32) } },`,
        `);`,
      ].join("\n"),
      "utf8",
    );

    const compiled = await compileChainPreview(queryFile, "parameterized", { cwd: dataSubdir });
    assert.equal(compiled.ok, true, `expected ok, got: ${compiled.error}`);
    assert.ok(Array.isArray(compiled.params), "compiled.params must serialize as BoundParam[] array");
    assert.equal(compiled.params.length, 1);
    assert.equal(compiled.params[0]?.type, "Float64");
    assert.equal(compiled.params[0]?.value, "10");
    assert.ok(Array.isArray(compiled.unbound) && compiled.unbound.length === 1);
    assert.equal(compiled.unbound[0]?.name, "minPx");
    assert.equal(compiled.unbound[0]?.type, "Float64");

    const sqlHtml = renderSqlPreviewHtml(compiled);
    assert.ok(sqlHtml.includes("<th>Name</th><th>Type</th><th>Value</th>"));
    assert.ok(sqlHtml.includes("Float64") && sqlHtml.includes("10"));
    assert.ok(sqlHtml.includes("Unbound Parameters (1)") && sqlHtml.includes("minPx"));

    // Backward compat: plain Record params still render cleanly
    const legacyHtml = renderSqlPreviewHtml({
      ok: true,
      symbol: "legacy",
      fileName: queryFile,
      sql: "SELECT 1",
      params: { p0: "hello" },
    });
    assert.ok(legacyHtml.includes("Bound Parameters (1)") && legacyHtml.includes("p0") && legacyHtml.includes("hello"));

    // DateValue / InstantValue / DecimalValue format as human strings, NOT raw JSON objects
    const richRows = await runChainPreview(queryFile, "richTable", { cwd: dataSubdir, limit: 5 });
    assert.equal(richRows.ok, true, `expected richRows ok, got: ${richRows.error}`);
    assert.deepEqual(richRows.rows?.[0], ["2025-01-01", "2025-01-01T00:00:00.000Z", "123.45", "[1,2]"]);

    // 4. Node < 22.18 guard surfaces actionable error for .ts files
    const oldNodeShim = join(tmpDir, "old-node.sh");
    writeFileSync(
      oldNodeShim,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --input-type=module -e 'Object.defineProperty(process.versions, "node", { value: "20.18.0" });\n'"$3"\n`,
      "utf8",
    );
    chmodSync(oldNodeShim, 0o755);
    const oldNodeRes = await compileChainPreview(queryFile, "parameterized", { nodeBinary: oldNodeShim, cwd: dataSubdir });
    assert.equal(oldNodeRes.ok, false);
    assert.match(oldNodeRes.error ?? "", /22\.18/);
    assert.match(oldNodeRes.suggestion ?? "", /chdf\.nodePath/);

    // 5. Gate eager status bar activation when workspace does not use chdf
    const plainWs = join(tmpDir, "non-chdf-workspace");
    mkdirSync(plainWs, { recursive: true });
    writeFileSync(join(plainWs, "package.json"), JSON.stringify({ name: "other-app", dependencies: { lodash: "^4.0.0" } }), "utf8");
    assert.equal(workspaceUsesChdf(plainWs, "export const x = 1;"), false);
    assert.equal(workspaceUsesChdf(plainWs, 'import { tableRef } from "@chdf/chdf";'), true);

    const chdfWs = join(tmpDir, "chdf-dep-workspace");
    mkdirSync(chdfWs, { recursive: true });
    writeFileSync(join(chdfWs, "package.json"), JSON.stringify({ name: "analytics-app", dependencies: { "@chdf/chdf": "^0.2.0" } }), "utf8");
    assert.equal(workspaceUsesChdf(chdfWs, ""), true);

    // Verify activate() hides status bar in non-chdf workspace
    const built = await buildVscodeExtension();
    const req = createRequire(import.meta.url);
    const extMod = req(built.extensionPath) as { activate(ctx: ExtensionContext, vscodeOverride?: VscodeApi): void };
    let shown = false;
    let hidden = false;
    const noopDisposable: Disposable = { dispose() {} };
    const stubNonChdf: VscodeApi = {
      StatusBarAlignment: { Left: 1, Right: 2 },
      ViewColumn: { Beside: 2 },
      Range: class {
        readonly start;
        readonly end;
        constructor(sl: number, sc: number, el: number, ec: number) {
          this.start = { line: sl, character: sc };
          this.end = { line: el, character: ec };
        }
      },
      CodeLens: class {
        readonly range;
        readonly command;
        constructor(range: any, command?: any) {
          this.range = range;
          this.command = command;
        }
      },
      workspace: {
        workspaceFolders: [{ uri: { fsPath: plainWs, toString: () => `file://${plainWs}` }, name: "plain" }],
        getConfiguration: () => ({ get: <T>(_section: string, def?: T): T => def as T }),
        onDidChangeConfiguration: () => noopDisposable,
        onDidSaveTextDocument: () => noopDisposable,
        createFileSystemWatcher: () => ({
          ...noopDisposable,
          onDidChange: () => noopDisposable,
          onDidCreate: () => noopDisposable,
          onDidDelete: () => noopDisposable,
        }),
      },
      window: {
        createStatusBarItem: () => ({
          ...noopDisposable,
          text: "",
          show() { shown = true; },
          hide() { hidden = true; },
        }),
        createOutputChannel: () => ({ ...noopDisposable, clear() {}, appendLine() {}, show() {} }),
        createTerminal: () => ({ ...noopDisposable, show() {}, sendText() {} }),
        createWebviewPanel: () => ({ ...noopDisposable, title: "", webview: { html: "" }, reveal() {}, onDidDispose: () => noopDisposable }),
        showInputBox: async () => undefined,
        showQuickPick: async () => undefined,
        showInformationMessage: () => {},
        showWarningMessage: () => {},
      },
      commands: { registerCommand: () => noopDisposable },
      languages: { registerCodeLensProvider: () => noopDisposable },
      extensions: { getExtension: () => undefined },
    };
    extMod.activate({ subscriptions: [] }, stubNonChdf);
    assert.equal(shown, false, "status bar should not show in workspaces that do not use chdf");
    assert.equal(hidden, true, "status bar should be hidden in non-chdf workspaces");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("decision 0119, 0136, 0139 (#439, H4) [fixture]: TextMate grammar, CHDF_CHAIN_HINT, formatPreviewSql, and README cover null/jsonPath/tupleAt/final/explode/ARRAY JOIN/nodePath", () => {
  // 1. TextMate grammar covers null keyword and isNull/notNull/fillNull/jsonPath/tupleAt
  const grammar = JSON.parse(readFileSync(resolve(EXT_ROOT, "syntaxes/chdf-formula.tmLanguage.json"), "utf8")) as {
    readonly repository: Record<string, { readonly match?: string; readonly patterns?: readonly { readonly name?: string; readonly match?: string }[] }>;
  };
  const bareBuiltinRe = new RegExp(grammar.repository["builtin-bare"]!.match!);
  for (const call of ["isNull(x)", "notNull(x)", "fillNull(x, 0)", "jsonPath(j, 'a', t)", "tupleAt(p, 1)"]) {
    assert.ok(bareBuiltinRe.test(call), `expected builtin-bare to match ${call}`);
  }
  const nullRule = grammar.repository["keywords"]!.patterns?.find((p) => p.name === "constant.language.null.chdf");
  assert.ok(nullRule?.match, "expected constant.language.null.chdf rule in TextMate grammar");
  assert.ok(new RegExp(nullRule.match).test("null"));
  assert.ok(!new RegExp(nullRule.match).test("nullable"));

  // 2. CHDF_CHAIN_HINT detects .final() and .explode()
  const chains = findChdfChains([
    "export const deduped = base.final();",
    'export const unnested = base.explode("tags", { as: "tag", outer: true });',
  ].join("\n"));
  assert.deepEqual(chains.map((c) => c.name), ["deduped", "unnested"]);

  // 3. formatPreviewSql breaks ARRAY JOIN and LEFT ARRAY JOIN onto new lines
  assert.ok(
    formatPreviewSql("SELECT _chdf_0.`tag` FROM `analytics`.`events` AS _chdf_0 ARRAY JOIN _chdf_0.`tags` AS `tag` WHERE 1").includes("\nARRAY JOIN "),
  );
  assert.ok(
    formatPreviewSql("SELECT _chdf_0.`tag` FROM `analytics`.`events` AS _chdf_0 LEFT ARRAY JOIN _chdf_0.`tags` AS `tag`").includes("\nLEFT ARRAY JOIN "),
  );

  // 4. editors/vscode/README.md documents chdf.nodePath
  const extReadme = readFileSync(resolve(EXT_ROOT, "README.md"), "utf8");
  assert.ok(extReadme.includes("`chdf.nodePath`"), "editors/vscode/README.md must document chdf.nodePath");
});

test("decision 0119 (#446, Wave D3) [fixture]: Marketplace metadata, 128x128 PNG icon, offline chdf.guide bundle, lexer-aware formatPreviewSql, and gated release.yml publish", async () => {
  // 1. Marketplace & OpenVSX metadata in editors/vscode/package.json
  const pkg = JSON.parse(readFileSync(resolve(EXT_ROOT, "package.json"), "utf8")) as {
    readonly icon?: string;
    readonly homepage?: string;
    readonly bugs?: { readonly url?: string };
    readonly qna?: string;
    readonly galleryBanner?: { readonly color?: string; readonly theme?: string };
    readonly keywords?: readonly string[];
  };
  assert.equal(pkg.icon, "icon.png");
  assert.match(pkg.homepage ?? "", /^https:\/\/github\.com\/DevinRB\/chdf/);
  assert.match(pkg.bugs?.url ?? "", /^https:\/\/github\.com\/DevinRB\/chdf\/issues/);
  assert.match(pkg.qna ?? "", /^https:\/\/github\.com\/DevinRB\/chdf\/issues/);
  assert.equal(pkg.galleryBanner?.color, "#1c2026");
  assert.equal(pkg.galleryBanner?.theme, "dark");
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length > 0 && pkg.keywords.length <= 5, "VS Code Marketplace allows at most 5 keywords");

  // 2. Valid 128x128 PNG icon & extension CHANGELOG.md
  const iconBytes = readFileSync(resolve(EXT_ROOT, "icon.png"));
  assert.deepEqual([...iconBytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "icon.png must have valid PNG signature");
  assert.equal(iconBytes.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(iconBytes.readUInt32BE(16), 128, "icon.png width must be 128");
  assert.equal(iconBytes.readUInt32BE(20), 128, "icon.png height must be 128");
  const extChangelog = readFileSync(resolve(EXT_ROOT, "CHANGELOG.md"), "utf8");
  assert.ok(/^## \[/m.test(extChangelog) && extChangelog.includes("0.2.0-beta.0"));

  // 3. Lexer-aware formatPreviewSql never breaks SQL keywords inside string literals or quoted identifiers
  const literalSql =
    "SELECT 'SELECT a FROM b WHERE c ARRAY JOIN d ORDER BY e LIMIT 1' AS `FROM`, `x` FROM `db`.`tbl` WHERE `msg` != 'GROUP BY x HAVING 1' AND `x` > 0";
  const formatted = formatPreviewSql(literalSql);
  assert.ok(
    formatted.includes("'SELECT a FROM b WHERE c ARRAY JOIN d ORDER BY e LIMIT 1'"),
    `string literal must stay intact, got:\n${formatted}`,
  );
  assert.ok(formatted.includes("'GROUP BY x HAVING 1'"), `second string literal must stay intact, got:\n${formatted}`);
  assert.ok(formatted.includes("AS `FROM`"), "backtick-quoted FROM identifier must stay on SELECT line");
  assert.ok(formatted.includes("\nFROM `db`.`tbl`"), "real FROM clause must break onto new line");
  assert.ok(formatted.includes("\nWHERE "), "real WHERE clause must break onto new line");

  // 4. Pure offline renderOfflineGuide covers core + all 7 domain packs, wildcards, and ?search
  const fullGuide = renderOfflineGuide("");
  assert.ok(
    fullGuide.includes("asofJoin") &&
      fullGuide.includes("@chdf/chdf/packs/qf") &&
      fullGuide.includes("@chdf/chdf/packs/analytics") &&
      fullGuide.includes("@chdf/chdf/packs/genai") &&
      fullGuide.includes("@chdf/chdf/packs/ops"),
  );
  assert.match(renderOfflineGuide("analytics.funnel"), /analytics\.funnel/);
  assert.match(renderOfflineGuide("genai.tokenUsage"), /genai\.tokenUsage/);
  assert.match(renderOfflineGuide("ops.slowQueries"), /ops\.slowQueries/);
  assert.match(renderOfflineGuide("analytics.*"), /analytics\.retention/);
  assert.match(renderOfflineGuide("?funnel"), /analytics\.funnel/);
  assert.match(renderOfflineGuide("?definitely_nonexistent_chdf_symbol_xyz"), /No chdf functions matched/);

  // 5. Built extension.cjs executes chdf.guide 100% offline against stub VS Code host (zero npx)
  const built = await buildVscodeExtension();
  const req = createRequire(import.meta.url);
  const extMod = req(built.extensionPath) as { activate(ctx: ExtensionContext, vscodeOverride?: VscodeApi): void };
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const outputLines: string[] = [];
  let outputCleared = false;
  let outputShown = false;
  const noopDisposable: Disposable = { dispose() {} };
  const stubHost: VscodeApi = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: 2 },
    Range: class {
      readonly start;
      readonly end;
      constructor(sl: number, sc: number, el: number, ec: number) {
        this.start = { line: sl, character: sc };
        this.end = { line: el, character: ec };
      }
    },
    CodeLens: class {
      readonly range;
      readonly command;
      constructor(range: any, command?: any) {
        this.range = range;
        this.command = command;
      }
    },
    workspace: {
      workspaceFolders: undefined,
      getConfiguration: () => ({ get: <T>(_section: string, def?: T): T => def as T }),
      onDidChangeConfiguration: () => noopDisposable,
      onDidSaveTextDocument: () => noopDisposable,
      createFileSystemWatcher: () => ({
        ...noopDisposable,
        onDidChange: () => noopDisposable,
        onDidCreate: () => noopDisposable,
        onDidDelete: () => noopDisposable,
      }),
    },
    window: {
      createStatusBarItem: () => ({ ...noopDisposable, text: "", show() {}, hide() {} }),
      createOutputChannel: () => ({
        ...noopDisposable,
        clear() { outputCleared = true; outputLines.length = 0; },
        appendLine(v: string) { outputLines.push(v); },
        show() { outputShown = true; },
      }),
      createTerminal: () => ({ ...noopDisposable, show() {}, sendText() {} }),
      createWebviewPanel: () => ({ ...noopDisposable, title: "", webview: { html: "" }, reveal() {}, onDidDispose: () => noopDisposable }),
      showInputBox: async () => "qf.bsGreeks",
      showQuickPick: async () => undefined,
      showInformationMessage: () => {},
      showWarningMessage: () => {},
    },
    commands: {
      registerCommand: (cmd, cb) => {
        handlers.set(cmd, cb);
        return noopDisposable;
      },
    },
    languages: { registerCodeLensProvider: () => noopDisposable },
    extensions: { getExtension: () => undefined },
  };

  extMod.activate({ subscriptions: [] }, stubHost);
  const guideCmd = handlers.get("chdf.guide");
  assert.ok(guideCmd, "chdf.guide command must be registered");
  await guideCmd();
  assert.equal(outputCleared, true);
  assert.equal(outputShown, true);
  assert.match(outputLines.join("\n"), /qf\.bsGreeks/, "bundled chdf.guide must render pack docs offline");

  // 6. release.yml verifies icon.png, changelog.md, & readme.md in VSIX and gates Marketplace/OpenVSX publish on secrets
  const releaseYml = readFileSync(resolve(ROOT, ".github/workflows/release.yml"), "utf8");
  assert.ok(releaseYml.includes('"extension/icon.png"'));
  assert.ok(releaseYml.includes('"extension/changelog.md"'));
  assert.ok(releaseYml.includes('"extension/readme.md"'));
  assert.ok(releaseYml.includes("secrets.VSCE_PAT"));
  assert.ok(releaseYml.includes("secrets.OVSX_PAT"));
  assert.ok(releaseYml.includes("environment: npm-release"));
  assert.match(releaseYml, /@vscode\/vsce@\d+\.\d+\.\d+\s+package/);
  assert.match(releaseYml, /@vscode\/vsce@\d+\.\d+\.\d+\s+publish/);
  assert.match(releaseYml, /\bovsx@\d+\.\d+\.\d+\s+publish/);
});

test("decision 0119, 0176 (#538) [fixture]: VS Code tmLanguage covers all bare built-ins + argMax/argMin, preview supports factories & CompiledQuery, and buildCliCommand respects catalog", async () => {
  // 1. tmLanguage grammar matches all 13 newly added bare built-ins + argMax/argMin
  const grammar = JSON.parse(
    readFileSync(resolve(ROOT, "editors/vscode/syntaxes/chdf-formula.tmLanguage.json"), "utf8"),
  ) as { repository: { "builtin-bare": { match: string }; "reduction-call": { match: string } } };
  const bareRe = new RegExp(grammar.repository["builtin-bare"].match);
  for (const fnName of [
    "lastDayOfMonth", "isEndOfMonth", "addMonths", "addDays", "startOfQuarter",
    "floor", "ceil", "sign", "log2", "log10", "coalesce", "greatest", "least",
  ]) {
    assert.ok(bareRe.test(`${fnName}(x)`), `tmLanguage builtin-bare must match ${fnName}()`);
  }
  const redRe = new RegExp(grammar.repository["reduction-call"].match);
  assert.ok(redRe.test("argMax(x, y)"), "tmLanguage reduction-call must match argMax()");
  assert.ok(redRe.test("argMin(x, y)"), "tmLanguage reduction-call must match argMin()");

  // 2. buildCliCommand respects catalog setting cleanly
  assert.equal(
    buildCliCommand("pull", { target: "https://play.clickhouse.com", catalog: "schema/prod.json" }),
    "npx @chdf/chdf pull --url https://play.clickhouse.com --out schema/prod.json --types schema/prod.d.ts",
  );
  assert.equal(
    buildCliCommand("pull", { local: true, catalog: "custom/my.json", types: "custom/types.d.ts" }),
    "npx @chdf/chdf pull --local --out custom/my.json --types custom/types.d.ts",
  );

  // 3. findChdfChains detects insertInto() and exported factory functions
  const src = [
    "export const load = orders.insertInto(dst);",
    "export function byCat(cat: any) { return cat.db.shop.orders.filter((r) => r.qty.gt(0)); }",
  ].join("\n");
  assert.deepEqual(findChdfChains(src).map((c) => c.name), ["load", "byCat"]);

  // 4. compileChainPreview & runChainPreview support factory exports `(cat) => Frame` and `CompiledQuery` (`insertInto()`)
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-538-"));
  try {
    const catPath = join(tmpDir, "my-catalog.json");
    writeFileSync(catPath, readFileSync(resolve(ROOT, "dogfood/catalog.json"), "utf8"), "utf8");
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const ioPath = resolve(ROOT, "src/io.ts").replace(/\\/g, "/");
    const qFile = join(tmpDir, "factory-and-insert.ts");
    writeFileSync(
      qFile,
      [
        `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
        `import { fromRows } from ${JSON.stringify(ioPath)};`,
        `const src = tableRef("shop", "src", { id: t.UInt64, qty: t.UInt32 });`,
        `const dst = tableRef("shop", "dst", { id: t.UInt64, qty: t.UInt32 });`,
        `export const loadDst = src.filter((r) => r.qty.gt(0)).insertInto(dst);`,
        `export const fromFactory = (cat: any) => cat.db.chdf.issues.select("number", "title");`,
        `export const localFactory = () => fromRows([{ k: "a", v: 1 }], { columns: { k: t.String, v: t.Int32 } });`,
      ].join("\n"),
      "utf8",
    );

    const insRes = await compileChainPreview(qFile, "loadDst", { cwd: tmpDir });
    assert.equal(insRes.ok, true, `expected insertInto CompiledQuery preview ok, got: ${insRes.error}`);
    assert.match(insRes.sql ?? "", /INSERT INTO `shop`\.`dst`/);

    const insRows = await runChainPreview(qFile, "loadDst", { cwd: tmpDir });
    assert.equal(insRows.ok, false);
    assert.match(insRows.error ?? "", /CompiledQuery/);
    assert.match(insRows.sql ?? "", /INSERT INTO/);

    const facSql = await compileChainPreview(qFile, "fromFactory", { cwd: tmpDir, catalog: "my-catalog.json" });
    assert.equal(facSql.ok, true, `expected factory preview ok, got: ${facSql.error}`);
    assert.match(facSql.sql ?? "", /FROM `chdf`\.`issues`/);

    const facRows = await runChainPreview(qFile, "localFactory", { cwd: tmpDir, catalog: "my-catalog.json" });
    assert.equal(facRows.ok, true, `expected localFactory rows ok, got: ${facRows.error}`);
    assert.deepEqual(facRows.rows, [["a", "1"]]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("decision 0119 (#671, M-30, M-31) [fixture]: VS Code CHDF_CHAIN_HINT covers direct-mode packs, 0.4.0 sources & verbs, and previews handle LocalFrame & cross-module Frames", async () => {
  // 1. M-30: direct-mode pack imports/calls (namespace, named, aliased), 0.4.0 object-storage sources, and all 0.4.0 verbs
  const m30Src = [
    'import { funnel as myFunnel } from "@chdf/chdf/packs/analytics";',
    'import { ts as tsPack } from "@chdf/chdf";',
    // Direct-mode packs (namespace, named, aliased)
    'export const pNs = analytics.funnel(events, { steps: ["visit", "buy"], window: "7d" });',
    'export const pNamed = drawdown(bars, { value: "nav" });',
    'export const pAliased = myFunnel(events, { steps: ["a", "b"], window: "1d" });',
    'export const pTsNs = ts.rollingStats(bars, { value: "close", rows: 5 });',
    'export const pTsAlias = tsPack.returns(bars, { value: "close" });',
    'export const pOtel = otel.redMetrics(spans, { every: "5m" });',
    'export const pOps = slowQueries(qlog, { thresholdMs: 500 });',
    // Role presets are NOT Frame chains
    'export const rolePresetOnly = otel.traceRoles();',
    // 0.4.0 object-storage sources
    'export const srcR2 = r2({ accountId: "acct", bucket: "lake", key: "a.parquet" });',
    'export const srcS3T = s3Tables({ database: "cat", namespace: "ns", table: "t" });',
    'export const srcCat = catalogTable({ database: "cat", namespace: "ns", table: "t" });',
    'export const srcIceS3 = icebergS3({ namedCollection: "ice" });',
    'export const srcFrom = frameFromSource(desc);',
    // Previously missing verbs (0.4.0 + full Frame surface)
    'export const vQualify = base.qualify((r) => r.x.gt(0));',
    'export const vSelectMatch = base.selectMatching(/^px_/);',
    'export const vDrop = base.drop("tmp");',
    'export const vDropMatch = base.dropMatching(/^tmp_/);',
    'export const vRename = base.rename({ a: "b" });',
    'export const vRenameWith = base.renameWith({ prefix: "t_" });',
    'export const vAssignEach = base.assignEach(["a"], (c) => c);',
    'export const vFillNull = base.fillNull({ a: 0 });',
    'export const vDropNull = base.dropNull("a");',
    'export const vCast = base.cast({ a: t.Float64 });',
    'export const vUnpivot = base.unpivot({ columns: ["a", "b"] });',
    'export const vLimit = base.limit(10);',
    'export const vTopN = base.topN(5, desc("a"));',
    'export const vDistVals = base.distinctValues("a");',
    'export const vValCounts = base.valueCounts("a");',
    'export const vCountBy = base.countBy("a");',
    'export const vNanToNull = base.nanToNull();',
    'export const vLast = base.last("7d");',
    'export const vTotals = grouped.withTotals();',
    'export const vRollup = grouped.withRollup();',
    'export const vCube = grouped.withCube();',
    'export const vPivot = base.pivot({ by: "a", on: "b" });',
    'export const vFullJoin = base.fullJoin(other, { on: "id" });',
    'export const vCrossJoin = base.crossJoin(other);',
    'export const vSemiJoin = base.semiJoin(other, { on: "id" });',
    'export const vAntiJoin = base.antiJoin(other, { on: "id" });',
    'export const vUnionByName = base.unionByName(other);',
    'export const vDedup = base.dedup("id");',
    'export const vSample = base.sample(0.1);',
    'export const vUntyped = base.untyped();',
    'export const vTyped = base.typed();',
    'export const vBind = base.bind({ x: 1 });',
    'export const vCached = base.cached("5m");',
    'export const vExpect = base.expect(law.unique("id"));',
    'export const vRoles = base.withRoles({ eventTime: "ts" });',
    'export const vOver = base.over({ by: "sym" });',
  ].join("\n");
  const detected = findChdfChains(m30Src).map((c) => c.name);
  assert.ok(!detected.includes("rolePresetOnly"), "non-Frame role presets must not be detected as query chains");
  assert.deepEqual(detected, [
    "pNs", "pNamed", "pAliased", "pTsNs", "pTsAlias", "pOtel", "pOps",
    "srcR2", "srcS3T", "srcCat", "srcIceS3", "srcFrom",
    "vQualify", "vSelectMatch", "vDrop", "vDropMatch", "vRename", "vRenameWith",
    "vAssignEach", "vFillNull", "vDropNull", "vCast", "vUnpivot", "vLimit", "vTopN",
    "vDistVals", "vValCounts", "vCountBy", "vNanToNull", "vLast", "vTotals",
    "vRollup", "vCube", "vPivot", "vFullJoin", "vCrossJoin", "vSemiJoin", "vAntiJoin",
    "vUnionByName", "vDedup", "vSample", "vUntyped", "vTyped", "vBind", "vCached",
    "vExpect", "vRoles", "vOver",
  ]);

  // 2. M-31: compileChainPreview gives clear actionable message on LocalFrame/Table (never silently picks another export or claims "No exported...")
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-671-"));
  try {
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const indexUrl = new URL(`file://${indexPath}`).href;
    const sourcesPath = resolve(ROOT, "src/sources.ts").replace(/\\/g, "/");
    const sourcesUrl = new URL(`file://${sourcesPath}`).href;

    const localOnlyFile = join(tmpDir, "local-only.ts");
    writeFileSync(
      localOnlyFile,
      [
        `import { toLocal } from ${JSON.stringify(indexPath)};`,
        `export const localQ = toLocal([{ sym: "AAPL", px: 190.5 }]).filter((r) => r.px.gt(100));`,
        `export const localTbl = localQ.collect();`,
        `export const localFactory = () => toLocal([{ sym: "MSFT", px: 420 }]);`,
      ].join("\n"),
      "utf8",
    );

    const mixedFile = join(tmpDir, "mixed.ts");
    writeFileSync(
      mixedFile,
      [
        `import { t, tableRef, toLocal } from ${JSON.stringify(indexPath)};`,
        `export const remoteQ = tableRef("market", "trades", { sym: t.String, px: t.Float64 });`,
        `export const localQ = toLocal([{ sym: "AAPL", px: 190.5 }]);`,
      ].join("\n"),
      "utf8",
    );

    const localCompile = await compileChainPreview(localOnlyFile, "localQ", { cwd: tmpDir });
    assert.equal(localCompile.ok, false);
    assert.equal(localCompile.symbol, "localQ");
    assert.match(localCompile.error ?? "", /LocalFrame/i);
    assert.doesNotMatch(localCompile.error ?? "", /No exported chdf/i);
    assert.match(localCompile.suggestion ?? "", /Preview Rows/i);

    const localDefaultCompile = await compileChainPreview(localOnlyFile, undefined, { cwd: tmpDir });
    assert.equal(localDefaultCompile.ok, false);
    assert.match(localDefaultCompile.error ?? "", /LocalFrame/i);

    const tblCompile = await compileChainPreview(localOnlyFile, "localTbl", { cwd: tmpDir });
    assert.equal(tblCompile.ok, false);
    assert.match(tblCompile.error ?? "", /materialized Table/i);
    assert.match(tblCompile.suggestion ?? "", /Preview Rows/i);

    const facCompile = await compileChainPreview(localOnlyFile, "localFactory", { cwd: tmpDir });
    assert.equal(facCompile.ok, false);
    assert.match(facCompile.error ?? "", /LocalFrame/i);

    // Mixed file: requesting compileChainPreview on localQ must report LocalFrame, NOT silently compile remoteQ
    const mixedLocalCompile = await compileChainPreview(mixedFile, "localQ", { cwd: tmpDir });
    assert.equal(mixedLocalCompile.ok, false);
    assert.equal(mixedLocalCompile.symbol, "localQ");
    assert.match(mixedLocalCompile.error ?? "", /LocalFrame/i);

    // 3. M-31: runChainPreview bridges true cross-module Frame instances cleanly (no "E-TYPE: attach() takes a Frame")
    const csvFile = join(tmpDir, "sample.csv");
    writeFileSync(csvFile, "sym,px\nAAPL,190.5\nMSFT,420.25\n", "utf8");

    const crossFile = join(tmpDir, "cross-module.ts");
    writeFileSync(
      crossFile,
      [
        `import { param, t, tableRef } from ${JSON.stringify(`${indexUrl}?cross_instance=1`)};`,
        `import { file } from ${JSON.stringify(`${sourcesUrl}?cross_instance=1`)};`,
        `export const crossNumbers = tableRef("system", "numbers", { number: t.UInt64 })`,
        `  .filter((r) => r.number.lt(param("n", t.UInt64)))`,
        `  .bind({ n: 4n });`,
        `export const crossCsvFile = file(${JSON.stringify(csvFile)}, { format: "CSVWithNames" });`,
      ].join("\n"),
      "utf8",
    );

    const crossNumRes = await runChainPreview(crossFile, "crossNumbers", { limit: 10, cwd: tmpDir, useLocalChdb: true });
    assert.equal(crossNumRes.ok, true, `expected cross-module Frame preview ok, got: ${crossNumRes.error}`);
    assert.equal(crossNumRes.mode, "chdb");
    assert.deepEqual(crossNumRes.rows, [["0"], ["1"], ["2"], ["3"]]);

    const crossFileRes = await runChainPreview(crossFile, "crossCsvFile", { limit: 10, cwd: tmpDir, useLocalChdb: true });
    assert.equal(crossFileRes.ok, true, `expected cross-module file() preview ok, got: ${crossFileRes.error}`);
    assert.equal(crossFileRes.mode, "chdb");
    assert.deepEqual(crossFileRes.rows, [["AAPL", "190.5"], ["MSFT", "420.25"]]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L8, L10 [fixture]: VS Code preview compiles and executes non-exported top-level const chains without mutating files, cleans up sibling temp files, and detects Wave D4 pack functions (#736)", async () => {
  // 1. All 9 Wave D4 pack frame functions + .after() + defineTable() + fromStandardSchema() detected by findChdfChains
  const d4Src = [
    'import { counterRate as myCounterRate } from "@chdf/chdf/packs/otel";',
    'const pReplica = ops.replicaHealth(replicas);',
    'const pDisk = ops.diskCacheHealth(disks);',
    'const pDict = dictionaryHealth(dicts);',
    'const pCounter = otel.counterRate(metrics);',
    'const pCounterAlias = myCounterRate(metrics);',
    'const pHist = histogramQuantiles(hist);',
    'const pConv = genai.conversationSummary(spans);',
    'const pRetr = retrievalMetrics(ragSpans);',
    'const pPaths = analytics.userPaths(events);',
    'const pLtv = cohortLtv(orders);',
    'const pAfter = base.sortBy("id").after(cursor);',
    'const pDdl = defineTable({ database: "app", name: "t", columns: { id: t.UInt64 } });',
    'const pStd = fromStandardSchema("app", "t", schema);',
  ].join("\n");
  assert.deepEqual(
    findChdfChains(d4Src).map((c) => c.name),
    [
      "pReplica",
      "pDisk",
      "pDict",
      "pCounter",
      "pCounterAlias",
      "pHist",
      "pConv",
      "pRetr",
      "pPaths",
      "pLtv",
      "pAfter",
      "pDdl",
      "pStd",
    ],
  );

  // 2. Non-exported top-level const chains (Frame, LocalFrame, relative imports, mixed with exports, and error cleanup)
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-736-"));
  try {
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    const ioPath = resolve(ROOT, "src/io.ts").replace(/\\/g, "/");
    const helperFile = join(tmpDir, "helper.ts");
    writeFileSync(
      helperFile,
      [
        `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
        `export const sharedTrades = tableRef("market", "trades", { symbol: t.String, price: t.Float64 });`,
        `export const MIN_PRICE = 25;`,
      ].join("\n"),
      "utf8",
    );

    const queryFile = join(tmpDir, "non-exported.ts");
    const originalSource = [
      `import { count, desc, t, tableRef, toLocal } from ${JSON.stringify(indexPath)};`,
      `import { fromCsv } from ${JSON.stringify(ioPath)};`,
      `import { MIN_PRICE, sharedTrades } from "./helper.ts";`,
      `export const exportedOther = sharedTrades.select("symbol").limit(1);`,
      `const privateRemote = sharedTrades.filter((r) => r.price.gt(MIN_PRICE)).groupBy("symbol").agg((r) => ({ n: count(), hi: r.price.max() }));`,
      `const privateLocal = toLocal(fromCsv("symbol,price\\nAAPL,185.5\\nMSFT,420.25\\n")).sortBy(desc("price"));`,
      `const privateChdb = tableRef("system", "numbers", { number: t.UInt64 }).filter((r) => r.number.lt(3n)).select("number");`,
      `const privateCompileErr = tableRef("market", "dec", { d: t.Decimal(10, 2) }).select((r) => ({ q: r.d.floordiv(2) }));`,
      `// trailing comment without final newline`,
    ].join("\n");
    writeFileSync(queryFile, originalSource, "utf8");

    const assertCleanDir = () => {
      assert.equal(readFileSync(queryFile, "utf8"), originalSource, "original source file must never be mutated");
      const leftover = readdirSync(tmpDir).filter((f) => f.startsWith(".chdf-preview-"));
      assert.deepEqual(leftover, [], `expected zero leftover temp files, found: ${leftover.join(", ")}`);
    };

    // 2a. compileChainPreview succeeds on non-exported top-level const with relative import (does NOT fall back to exportedOther)
    const sqlRes = await compileChainPreview(queryFile, "privateRemote", { cwd: tmpDir });
    assert.equal(sqlRes.ok, true, `expected privateRemote SQL preview ok, got: ${sqlRes.error}`);
    assert.equal(sqlRes.symbol, "privateRemote");
    assert.match(sqlRes.sql ?? "", /GROUP BY/i);
    assert.match(sqlRes.sql ?? "", /FROM `market`\.`trades`/);
    assert.ok(sqlRes.planHash && sqlRes.planHash.length >= 16);
    assertCleanDir();

    // 2b. runChainPreview succeeds on non-exported LocalFrame (in-memory, zero network)
    const localRes = await runChainPreview(queryFile, "privateLocal", { cwd: tmpDir, limit: 10 });
    assert.equal(localRes.ok, true, `expected privateLocal rows preview ok, got: ${localRes.error}`);
    assert.equal(localRes.symbol, "privateLocal");
    assert.equal(localRes.mode, "local");
    assert.deepEqual(localRes.rows, [["MSFT", "420.25"], ["AAPL", "185.5"]]);
    assertCleanDir();

    // 2c. compileChainPreview on non-exported LocalFrame gives clear LocalFrame guidance instead of silently picking exportedOther
    const localCompile = await compileChainPreview(queryFile, "privateLocal", { cwd: tmpDir });
    assert.equal(localCompile.ok, false);
    assert.equal(localCompile.symbol, "privateLocal");
    assert.match(localCompile.error ?? "", /LocalFrame/i);
    assertCleanDir();

    // 2d. runChainPreview executes non-exported Frame against local chdb
    const chdbRes = await runChainPreview(queryFile, "privateChdb", { cwd: tmpDir, limit: 10, useLocalChdb: true });
    assert.equal(chdbRes.ok, true, `expected privateChdb rows preview ok, got: ${chdbRes.error}`);
    assert.equal(chdbRes.symbol, "privateChdb");
    assert.equal(chdbRes.mode, "chdb");
    assert.deepEqual(chdbRes.rows, [["0"], ["1"], ["2"]]);
    assertCleanDir();

    // 2e. Compile-time error in non-exported const returns clean error AND leaves no temp files behind
    const brokenRes = await compileChainPreview(queryFile, "privateCompileErr", { cwd: tmpDir });
    assert.equal(brokenRes.ok, false);
    assert.equal(brokenRes.symbol, "privateCompileErr");
    assert.match(brokenRes.error ?? "", /floordiv|E-CAPABILITY/i);
    assertCleanDir();

    // 2e-ii. Import-time throw inside temp wrapper also cleans up sibling temp file in finally
    const brokenImportFile = join(tmpDir, "broken-import.ts");
    const brokenImportSrc = [
      `import { t, tableRef } from ${JSON.stringify(indexPath)};`,
      `const onlyOnSecondImport = (() => { if (import.meta.url.includes(".chdf-preview-")) throw new Error("boom-on-wrapper"); return tableRef("m", "t", { x: t.Int32 }); })();`,
    ].join("\n");
    writeFileSync(brokenImportFile, brokenImportSrc, "utf8");
    const brokenImportRes = await compileChainPreview(brokenImportFile, "onlyOnSecondImport", { cwd: tmpDir });
    assert.equal(brokenImportRes.ok, false);
    assert.match(brokenImportRes.error ?? "", /boom-on-wrapper/);
    assert.equal(readFileSync(brokenImportFile, "utf8"), brokenImportSrc, "broken file must remain unmodified");
    assertCleanDir();

    // 2f. Invalid/injected symbolName is rejected cleanly without writing a temp sibling file
    const injectedRes = await compileChainPreview(queryFile, "x; process.exit(99)", { cwd: tmpDir });
    assert.equal(injectedRes.ok, true);
    assert.equal(injectedRes.symbol, "exportedOther", "invalid identifier must not trigger non-exported temp wrapper");
    assertCleanDir();

    // 2g. Non-exported-only file (zero exports at all) works for both compileChainPreview and runChainPreview
    const zeroExportFile = join(tmpDir, "no-exports.ts");
    const zeroExportSrc = [
      `import { t, tableRef, toLocal } from ${JSON.stringify(indexPath)};`,
      `const onlyFrame = tableRef("analytics", "events", { id: t.UInt64 }).filter((r) => r.id.gt(0n));`,
      `const onlyLocal = toLocal([{ k: "ok", n: 7 }]);`,
    ].join("\n");
    writeFileSync(zeroExportFile, zeroExportSrc, "utf8");

    const zeSql = await compileChainPreview(zeroExportFile, "onlyFrame", { cwd: tmpDir });
    assert.equal(zeSql.ok, true, `expected zero-export compileChainPreview ok, got: ${zeSql.error}`);
    assert.equal(zeSql.symbol, "onlyFrame");
    assert.match(zeSql.sql ?? "", /FROM `analytics`\.`events`/);

    const zeRows = await runChainPreview(zeroExportFile, "onlyLocal", { cwd: tmpDir });
    assert.equal(zeRows.ok, true, `expected zero-export runChainPreview ok, got: ${zeRows.error}`);
    assert.equal(zeRows.symbol, "onlyLocal");
    assert.equal(zeRows.mode, "local");
    assert.deepEqual(zeRows.rows, [["ok", "7"]]);

    assert.equal(readFileSync(zeroExportFile, "utf8"), zeroExportSrc, "zero-export file must remain unmodified");
    assert.deepEqual(readdirSync(tmpDir).filter((f) => f.startsWith(".chdf-preview-")), []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
