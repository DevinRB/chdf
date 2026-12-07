// VS Code / Cursor / Windsurf / OpenVSX companion extension entry point for chdf (#368).
//
// Zero-config activation:
// - Configures the bundled `chdf-ts-plugin` inside VS Code's TypeScript extension (`typescript.configurePlugin`)
//   so schema-card hovers, `expr`/`where` completions, Go-to-Definition, Quick Fixes, semantic tokens,
//   and optional inlay hints work even on VS Code's bundled TypeScript without editing `tsconfig.json`.
// - Shows a catalog freshness status bar item (`catalog.json` auto-watched).
// - Provides `Preview SQL` CodeLens + live side-by-side SQL Preview webview (updated on save).
// - Provides Command Palette actions for `chdf pull`, `chdf doctor`, and `chdf guide`.

import { execFile } from "node:child_process";
import type { ExtensionContext, TextDocument, VscodeApi, WebviewPanel } from "./vscode.d.ts";
import { buildCliCommand, compileChainPreview, findChdfChains, inspectCatalogFile, renderSqlPreviewHtml } from "./core.ts";

const TS_PLUGIN_ID = "chdf-ts-plugin";
const TS_EXTENSION_ID = "vscode.typescript-language-features";

interface ChdfTsPluginOptions {
  readonly catalog?: string;
  readonly disableHoverSimplification: boolean;
  readonly disableFormulaDiagnostics: boolean;
  readonly inlayHints: boolean;
}

function readPluginOptions(vscode: VscodeApi): ChdfTsPluginOptions {
  const cfg = vscode.workspace.getConfiguration("chdf");
  const catalog = cfg.get<string>("catalog", "").trim();
  return {
    ...(catalog ? { catalog } : {}),
    disableHoverSimplification: !cfg.get<boolean>("hoverSimplification", true),
    disableFormulaDiagnostics: !cfg.get<boolean>("formulaDiagnostics", true),
    inlayHints: cfg.get<boolean>("inlayHints", false),
  };
}

async function syncTypeScriptPluginConfig(vscode: VscodeApi): Promise<void> {
  const tsExt = vscode.extensions.getExtension(TS_EXTENSION_ID);
  if (!tsExt) return;
  if (!tsExt.isActive) {
    try {
      await tsExt.activate();
    } catch {
      return;
    }
  }
  const api = tsExt.exports?.getAPI?.(0);
  if (!api || typeof api.configurePlugin !== "function") return;
  api.configurePlugin(TS_PLUGIN_ID, readPluginOptions(vscode));
}

export function activate(context: ExtensionContext, vscodeOverride?: VscodeApi): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const vscode: VscodeApi = vscodeOverride ?? (require("vscode") as VscodeApi);

  // 1. Forward VS Code settings to bundled `chdf-ts-plugin` inside tsserver.
  void syncTypeScriptPluginConfig(vscode);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("chdf")) {
        void syncTypeScriptPluginConfig(vscode);
        refreshStatusBar();
      }
    }),
  );

  // 2. Catalog freshness status bar item (auto-refreshed on `catalog.json` edits).
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = "chdf.pullCatalog";
  context.subscriptions.push(statusBar);

  const refreshStatusBar = (): void => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      statusBar.hide();
      return;
    }
    const configured = vscode.workspace.getConfiguration("chdf").get<string>("catalog", "");
    const summary = inspectCatalogFile(folder.uri.fsPath, configured);
    if (!summary) {
      statusBar.text = "$(database) chdf: no catalog";
      statusBar.tooltip = "No catalog.json found. Click to run `chdf pull`.";
      statusBar.show();
      return;
    }
    statusBar.text = summary.statusText;
    statusBar.tooltip = summary.tooltip;
    statusBar.show();
  };
  refreshStatusBar();

  const watcher = vscode.workspace.createFileSystemWatcher("**/catalog.json");
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(refreshStatusBar),
    watcher.onDidCreate(refreshStatusBar),
    watcher.onDidDelete(refreshStatusBar),
  );

  // 3. Live side-by-side SQL Preview Webview + CodeLens.
  let previewPanel: WebviewPanel | undefined;
  let previewTarget: { readonly filePath: string; readonly symbolName?: string } | undefined;

  const updatePreview = async (filePath: string, symbolName?: string): Promise<void> => {
    previewTarget = { filePath, ...(symbolName ? { symbolName } : {}) };
    if (!previewPanel) {
      previewPanel = vscode.window.createWebviewPanel(
        "chdfSqlPreview",
        "chdf SQL Preview",
        vscode.ViewColumn.Beside,
        { enableScripts: false },
      );
      previewPanel.onDidDispose(() => {
        previewPanel = undefined;
      });
    } else {
      previewPanel.reveal(vscode.ViewColumn.Beside, true);
    }
    const result = await compileChainPreview(filePath, symbolName);
    if (previewPanel) {
      previewPanel.title = `${result.symbol} — chdf SQL`;
      previewPanel.webview.html = renderSqlPreviewHtml(result);
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc: TextDocument) => {
      if (previewPanel && previewTarget && doc.fileName === previewTarget.filePath) {
        void updatePreview(previewTarget.filePath, previewTarget.symbolName);
      }
    }),
  );

  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider(
      [
        { language: "typescript" },
        { language: "typescriptreact" },
        { language: "javascript" },
        { language: "javascriptreact" },
      ],
      {
        provideCodeLenses(document: TextDocument) {
          if (!vscode.workspace.getConfiguration("chdf").get<boolean>("codeLens", true)) return [];
          const chains = findChdfChains(document.getText());
          return chains.map(
            (ch) =>
              new vscode.CodeLens(new vscode.Range(ch.line, ch.character, ch.line, ch.character + ch.name.length), {
                title: "$(play) Preview SQL",
                tooltip: `Compile ${ch.name} and preview its ClickHouse SQL side-by-side`,
                command: "chdf.previewSql",
                arguments: [document.fileName, ch.name],
              }),
          );
        },
      },
    ),
  );

  // 4. Commands: Preview SQL, Pull Catalog, Doctor, Guide.
  const outputChannel = vscode.window.createOutputChannel("chdf");
  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.previewSql", async (fileArg?: unknown, symbolArg?: unknown) => {
      const filePath = typeof fileArg === "string" ? fileArg : vscode.window.activeTextEditor?.document.fileName;
      if (!filePath) {
        vscode.window.showWarningMessage("Open a TypeScript or JavaScript file containing an exported chdf query.");
        return;
      }
      await updatePreview(filePath, typeof symbolArg === "string" ? symbolArg : undefined);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.pullCatalog", async () => {
      const target = await vscode.window.showInputBox({
        prompt: "ClickHouse URL (leave empty to use embedded local chdb, or enter a local file path)",
        placeHolder: "https://play.clickhouse.com",
      });
      if (target === undefined) return;
      const trimmed = target.trim();
      const isUrl = /^https?:\/\//i.test(trimmed);
      const cmd = buildCliCommand("pull", {
        ...(isUrl ? { target: trimmed } : trimmed ? { file: trimmed } : { local: true }),
        out: "catalog.json",
        types: "catalog.d.ts",
      });
      const term = vscode.window.createTerminal("chdf");
      term.show(false);
      term.sendText(cmd);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.doctor", async () => {
      const target = await vscode.window.showInputBox({
        prompt: "ClickHouse URL to probe (leave empty for embedded local chdb)",
        placeHolder: "http://127.0.0.1:8123",
      });
      if (target === undefined) return;
      const trimmed = target.trim();
      const cmd = buildCliCommand("doctor", trimmed ? { target: trimmed } : { local: true });
      const term = vscode.window.createTerminal("chdf");
      term.show(false);
      term.sendText(cmd);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.guide", async () => {
      const topic = await vscode.window.showInputBox({
        prompt: "chdf function or verb to explain (leave empty for full DSL guide)",
        placeHolder: "wavg, asofJoin, fromCsv, ...",
      });
      if (topic === undefined) return;
      const args = ["chdf", "guide", ...(topic.trim() ? [topic.trim()] : [])];
      const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      execFile("npx", args, { cwd, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
        outputChannel.clear();
        outputChannel.appendLine(stdout || stderr || (err ? err.message : "No output."));
        outputChannel.show(true);
      });
    }),
  );
}

export function deactivate(): void {
  // All subscriptions are disposed automatically by VS Code.
}
