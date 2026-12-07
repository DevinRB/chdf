// Tests for the zero-config VS Code / OpenVSX companion extension (`editors/vscode/`, #368):
// verifies manifest, TextMate formula injection grammar, pure core helpers (catalog status,
// chain detection, SQL preview subprocess compilation, HTML rendering, CLI commands), esbuild
// bundle + bundled tsserver plugin staging, and extension activation against a stub VS Code host.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  renderSqlPreviewHtml,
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
    ["chdf.doctor", "chdf.guide", "chdf.previewSql", "chdf.pullCatalog"],
  );
  for (const key of ["chdf.catalog", "chdf.inlayHints", "chdf.hoverSimplification", "chdf.formulaDiagnostics", "chdf.codeLens"]) {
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
  const aggRe = new RegExp(grammar.repository["reduction-call"]!.match!);
  assert.ok(aggRe.test("quantile(price, 0.95)"));
  assert.ok(!aggRe.test("price_sum"));
});

test("decision 0119 (#368) [fixture]: VS Code extension core helpers inspect catalogs, detect chdf chains, render SQL preview HTML, and compile queries in an isolated subprocess", async () => {
  // 1. inspectCatalogFile against committed dogfood/catalog.json
  const summary = inspectCatalogFile(ROOT, "dogfood/catalog.json");
  assert.ok(summary);
  assert.ok(summary.tables > 0);
  assert.match(summary.statusText, /\$\(database\) chdf: \d+ table/);
  assert.match(summary.tooltip, /ClickHouse:/);
  assert.equal(inspectCatalogFile(ROOT, "nonexistent_catalog.json"), null);

  // 2. findChdfChains detects exported chdf chains and ignores plain non-chdf exports
  const sampleSrc = [
    'import { count, t, tableRef } from "@chdf/chdf";',
    "export const VERSION = 1;",
    'export const trades = tableRef("market", "trades", { symbol: t.String, price: t.Float64 });',
    'export const topSymbols = trades.groupBy("symbol").agg((r) => ({ n: count(), avg: r.price.mean() }));',
  ].join("\n");
  const chains = findChdfChains(sampleSrc);
  assert.deepEqual(
    chains.map((c) => c.name),
    ["trades", "topSymbols"],
  );

  // 3. buildCliCommand formats --url, --local, and --file cleanly
  assert.equal(
    buildCliCommand("pull", { target: "https://play.clickhouse.com", out: "catalog.json", types: "catalog.d.ts" }),
    "npx chdf pull --url https://play.clickhouse.com --out catalog.json --types catalog.d.ts",
  );
  assert.equal(buildCliCommand("pull", { file: "./trades.parquet", out: "catalog.json" }), "npx chdf pull --file ./trades.parquet --out catalog.json");
  assert.equal(buildCliCommand("doctor", { local: true }), "npx chdf doctor --local");

  // 4. compileChainPreview evaluates a real temporary chdf module in an isolated Node subprocess
  const tmpDir = mkdtempSync(join(tmpdir(), "chdf-vscode-test-"));
  try {
    const queryFile = join(tmpDir, "queries.ts");
    const indexPath = resolve(ROOT, "src/index.ts").replace(/\\/g, "/");
    writeFileSync(
      queryFile,
      [
        `import { count, t, tableRef } from ${JSON.stringify(indexPath)};`,
        'const trades = tableRef("market", "trades", { symbol: t.String, price: t.Float64 });',
        'export const bySymbol = trades.filter((r) => r.price.gt(10)).groupBy("symbol").agg((r) => ({ n: count(), avg: r.price.mean() }));',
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
    const html = renderSqlPreviewHtml(preview);
    assert.ok(html.includes("bySymbol") && html.includes("SELECT ") && html.includes("Bound Parameters"));

    const errHtml = renderSqlPreviewHtml({ ok: false, symbol: "bad", fileName: queryFile, error: "E-NAME: <oops>", suggestion: "Check column" });
    assert.ok(errHtml.includes("&lt;oops&gt;") && errHtml.includes("Check column"));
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

  assert.deepEqual([...registeredCommands].sort(), ["chdf.doctor", "chdf.guide", "chdf.previewSql", "chdf.pullCatalog"]);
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
  });
  assert.equal(lenses.length, 1);
});
