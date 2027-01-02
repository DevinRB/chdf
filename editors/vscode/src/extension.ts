// VS Code / Cursor / Windsurf / OpenVSX companion extension entry point for chdf (#368).
//
// Zero-config activation:
// - Configures the bundled `chdf-ts-plugin` inside VS Code's TypeScript extension (`typescript.configurePlugin`)
//   so schema-card hovers, `expr`/`where` completions, Go-to-Definition, Quick Fixes, semantic tokens,
//   and optional inlay hints work even on VS Code's bundled TypeScript without editing `tsconfig.json`.
// - Shows a catalog freshness status bar item (`catalog.json` auto-watched).
// - Provides `Preview SQL` CodeLens + live side-by-side SQL Preview webview (updated on save).
// - Provides Command Palette actions for `chdf pull`, `chdf doctor`, and `chdf guide`.

import { randomBytes } from "node:crypto";
import type { Disposable, ExtensionContext, TextDocument, VscodeApi, WebviewPanel } from "./vscode.d.ts";
import {
  buildCliCommand,
  compileChainPreview,
  detectShellKind,
  findChdfChains,
  inspectCatalogFile,
  renderOfflineGuide,
  renderRowsPreviewHtml,
  renderSqlPreviewHtml,
  runChainPreview,
  workspaceUsesChdf,
} from "./core.ts";

const TS_PLUGIN_ID = "chdf-ts-plugin";
const TS_EXTENSION_ID = "vscode.typescript-language-features";

interface ChdfTsPluginOptions {
  readonly catalog: string;
  readonly disableHoverSimplification: boolean;
  readonly disableFormulaDiagnostics: boolean;
  readonly inlayHints: boolean;
}

function readPluginOptions(vscode: VscodeApi): ChdfTsPluginOptions {
  const cfg = vscode.workspace.getConfiguration("chdf");
  const catalog = cfg.get<string>("catalog", "").trim();
  return {
    catalog,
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

  // 1. Catalog freshness status bar item (auto-refreshed on configured catalog edits).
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
      const activeText = vscode.window.activeTextEditor?.document.getText();
      if (!workspaceUsesChdf(folder.uri.fsPath, activeText, configured)) {
        statusBar.hide();
        return;
      }
      statusBar.text = "$(database) chdf: no catalog";
      statusBar.tooltip = "No catalog.json found. Click to run `chdf pull`.";
      statusBar.show();
      return;
    }
    statusBar.text = summary.statusText;
    statusBar.tooltip = summary.tooltip;
    statusBar.show();
  };

  let catalogWatchPattern = "";
  let catalogWatcherDisposables: Disposable[] = [];
  const disposeCatalogWatcher = (): void => {
    for (const d of catalogWatcherDisposables) {
      try {
        d.dispose();
      } catch {
        // ignore disposal errors
      }
    }
    catalogWatcherDisposables = [];
  };
  const resolveCatalogWatchPattern = (): string => {
    const configured = vscode.workspace.getConfiguration("chdf").get<string>("catalog", "").trim();
    if (!configured) return "**/catalog.json";
    const posixPath = configured.replaceAll("\\", "/").replace(/^\.\//, "");
    if (posixPath.startsWith("/") || /^[A-Za-z]:\//.test(posixPath)) return posixPath;
    return `**/${posixPath}`;
  };
  const rebuildCatalogWatcher = (): void => {
    const nextPattern = resolveCatalogWatchPattern();
    if (nextPattern === catalogWatchPattern && catalogWatcherDisposables.length > 0) return;
    disposeCatalogWatcher();
    catalogWatchPattern = nextPattern;
    const watcher = vscode.workspace.createFileSystemWatcher(nextPattern);
    catalogWatcherDisposables = [
      watcher,
      watcher.onDidChange(refreshStatusBar),
      watcher.onDidCreate(refreshStatusBar),
      watcher.onDidDelete(refreshStatusBar),
    ];
  };

  // 2. Forward VS Code settings to bundled `chdf-ts-plugin` inside tsserver.
  void syncTypeScriptPluginConfig(vscode);
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("chdf")) {
        void syncTypeScriptPluginConfig(vscode);
        rebuildCatalogWatcher();
        refreshStatusBar();
      }
    }),
  );

  refreshStatusBar();
  rebuildCatalogWatcher();
  context.subscriptions.push({ dispose: disposeCatalogWatcher });

  const editorWatcher = vscode.window.onDidChangeActiveTextEditor?.(refreshStatusBar);
  if (editorWatcher) context.subscriptions.push(editorWatcher);

  // 3. Live side-by-side SQL & Result-Row Preview Webview + CodeLens.
  let previewPanel: WebviewPanel | undefined;
  let previewTarget: { readonly filePath: string; readonly symbolName?: string; readonly mode: "sql" | "rows" } | undefined;
  let previewSeq = 0;

  const ensurePreviewPanel = (): WebviewPanel => {
    if (!previewPanel) {
      previewPanel = vscode.window.createWebviewPanel(
        "chdfSqlPreview",
        "chdf Preview",
        vscode.ViewColumn.Beside,
        { enableScripts: true },
      );
      previewPanel.webview.onDidReceiveMessage?.((msg: unknown) => {
        if (!previewTarget || !msg || typeof msg !== "object") return;
        const type = (msg as { readonly type?: unknown }).type;
        if (type === "previewRows") {
          void updateRowsPreview(previewTarget.filePath, previewTarget.symbolName);
        } else if (type === "previewSql") {
          void updateSqlPreview(previewTarget.filePath, previewTarget.symbolName);
        }
      });
      previewPanel.onDidDispose(() => {
        previewPanel = undefined;
      });
    } else {
      previewPanel.reveal(vscode.ViewColumn.Beside, true);
    }
    return previewPanel;
  };

  const updateSqlPreview = async (filePath: string, symbolName?: string): Promise<void> => {
    const seq = ++previewSeq;
    previewTarget = { filePath, ...(symbolName ? { symbolName } : {}), mode: "sql" };
    const panel = ensurePreviewPanel();
    const cfg = vscode.workspace.getConfiguration("chdf");
    const nodeBinary = cfg.get<string>("nodePath", "").trim();
    const catalog = cfg.get<string>("catalog", "").trim();
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const result = await compileChainPreview(filePath, symbolName, {
      ...(nodeBinary ? { nodeBinary } : {}),
      ...(catalog ? { catalog } : {}),
      ...(cwd ? { cwd } : {}),
    });
    if (seq === previewSeq && previewPanel === panel) {
      const nonce = randomBytes(16).toString("hex");
      panel.title = `${result.symbol} — chdf SQL`;
      panel.webview.html = renderSqlPreviewHtml(result, { nonce });
    }
  };

  const updateRowsPreview = async (filePath: string, symbolName?: string): Promise<void> => {
    const seq = ++previewSeq;
    previewTarget = { filePath, ...(symbolName ? { symbolName } : {}), mode: "rows" };
    const panel = ensurePreviewPanel();
    const cfg = vscode.workspace.getConfiguration("chdf");
    const limit = cfg.get<number>("previewRowsLimit", 20);
    const url = cfg.get<string>("previewUrl", "").trim();
    const useLocalChdb = cfg.get<boolean>("previewLocalChdb", true);
    const nodeBinary = cfg.get<string>("nodePath", "").trim();
    const catalog = cfg.get<string>("catalog", "").trim();
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const result = await runChainPreview(filePath, symbolName, {
      limit,
      ...(url ? { url } : {}),
      useLocalChdb,
      ...(nodeBinary ? { nodeBinary } : {}),
      ...(catalog ? { catalog } : {}),
      ...(cwd ? { cwd } : {}),
    });
    if (seq === previewSeq && previewPanel === panel) {
      const nonce = randomBytes(16).toString("hex");
      panel.title = `${result.symbol} — chdf Rows`;
      panel.webview.html = renderRowsPreviewHtml(result, { nonce });
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc: TextDocument) => {
      // Auto-refresh pure offline SQL previews on save; never auto-execute remote queries (L1).
      if (previewPanel && previewTarget && previewTarget.mode === "sql" && doc.fileName === previewTarget.filePath) {
        void updateSqlPreview(previewTarget.filePath, previewTarget.symbolName);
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
          return chains.flatMap((ch) => {
            const range = new vscode.Range(ch.line, ch.character, ch.line, ch.character + ch.name.length);
            return [
              new vscode.CodeLens(range, {
                title: "$(code) Preview SQL",
                tooltip: `Compile ${ch.name} offline and preview its ClickHouse SQL side-by-side`,
                command: "chdf.previewSql",
                arguments: [document.fileName, ch.name],
              }),
              new vscode.CodeLens(range, {
                title: "$(table) Preview Rows",
                tooltip: `Execute ${ch.name}.head() and preview result rows side-by-side`,
                command: "chdf.previewRows",
                arguments: [document.fileName, ch.name],
              }),
            ];
          });
        },
      },
    ),
  );

  // 4. Commands: Preview SQL, Preview Rows, Pull Catalog, Doctor, Guide.
  const outputChannel = vscode.window.createOutputChannel("chdf");
  context.subscriptions.push(outputChannel);

  const runCliInTerminal = (
    action: "pull" | "doctor",
    opts: Parameters<typeof buildCliCommand>[1],
  ): void => {
    try {
      const shell = detectShellKind(vscode.env?.shell);
      const cmd = buildCliCommand(action, { ...opts, shell });
      const term = vscode.window.createTerminal("chdf");
      term.show(false);
      term.sendText(cmd);
    } catch (err) {
      vscode.window.showWarningMessage(
        `chdf ${action} cancelled: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.previewSql", async (fileArg?: unknown, symbolArg?: unknown) => {
      const filePath = typeof fileArg === "string" ? fileArg : vscode.window.activeTextEditor?.document.fileName;
      if (!filePath) {
        vscode.window.showWarningMessage("Open a TypeScript or JavaScript file containing an exported chdf query.");
        return;
      }
      await updateSqlPreview(filePath, typeof symbolArg === "string" ? symbolArg : undefined);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.previewRows", async (fileArg?: unknown, symbolArg?: unknown) => {
      const filePath = typeof fileArg === "string" ? fileArg : vscode.window.activeTextEditor?.document.fileName;
      if (!filePath) {
        vscode.window.showWarningMessage("Open a TypeScript or JavaScript file containing an exported chdf query, LocalFrame, or Table.");
        return;
      }
      await updateRowsPreview(filePath, typeof symbolArg === "string" ? symbolArg : undefined);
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
      const configuredCatalog = vscode.workspace.getConfiguration("chdf").get<string>("catalog", "").trim();
      runCliInTerminal("pull", {
        ...(isUrl ? { target: trimmed } : trimmed ? { file: trimmed } : { local: true }),
        ...(configuredCatalog ? { catalog: configuredCatalog } : { out: "catalog.json", types: "catalog.d.ts" }),
      });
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
      runCliInTerminal("doctor", trimmed ? { target: trimmed } : { local: true });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("chdf.guide", async () => {
      const topic = await vscode.window.showInputBox({
        prompt: "chdf function, pack wildcard, or ?search (leave empty for full offline DSL guide)",
        placeHolder: "wavg, asofJoin, analytics.*, ?funnel, ...",
      });
      if (topic === undefined) return;
      outputChannel.clear();
      outputChannel.appendLine(renderOfflineGuide(topic));
      outputChannel.show(true);
    }),
  );
}

export function deactivate(): void {
  // All subscriptions are disposed automatically by VS Code.
}
