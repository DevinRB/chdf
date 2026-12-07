// Pure, host-independent helpers for the chdf VS Code / OpenVSX companion extension (#368).
// Kept free of `vscode` imports so every helper is directly unit-tested in Node.

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface CatalogSummary {
  readonly path: string;
  readonly tables: number;
  readonly dictionaries: number;
  readonly serverVersion: string;
  readonly pulledAt: string;
  readonly catalogVersion: string;
  readonly statusText: string;
  readonly tooltip: string;
}

export interface DetectedChain {
  readonly name: string;
  readonly line: number;
  readonly character: number;
}

export interface SqlPreviewResult {
  readonly ok: boolean;
  readonly symbol: string;
  readonly fileName: string;
  readonly sql?: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly planHash?: string;
  readonly advisories?: readonly { readonly code: string; readonly message: string }[];
  readonly error?: string;
  readonly suggestion?: string;
}

/** Locate and summarize a workspace `catalog.json` snapshot for the VS Code status bar. */
export function inspectCatalogFile(workspaceRoot: string, configuredPath?: string): CatalogSummary | null {
  const trimmed = configuredPath?.trim();
  const target = trimmed
    ? isAbsolute(trimmed)
      ? trimmed
      : resolve(workspaceRoot, trimmed)
    : resolve(workspaceRoot, "catalog.json");
  if (!existsSync(target)) return null;
  try {
    const raw = JSON.parse(readFileSync(target, "utf8")) as {
      readonly tables?: readonly unknown[];
      readonly dictionaries?: readonly unknown[];
      readonly serverVersion?: string;
      readonly pulledAt?: string;
      readonly catalogVersion?: string;
    };
    if (!Array.isArray(raw.tables) || typeof raw.catalogVersion !== "string") return null;
    const tables = raw.tables.length;
    const dictionaries = Array.isArray(raw.dictionaries) ? raw.dictionaries.length : 0;
    const serverVersion = raw.serverVersion ?? "unknown";
    const pulledAt = raw.pulledAt ?? "";
    const shortDate = pulledAt ? pulledAt.slice(0, 10) : "unknown date";
    const shortVer = raw.catalogVersion.slice(0, 8);
    const statusText = `$(database) chdf: ${tables} table${tables === 1 ? "" : "s"} · ${shortDate}`;
    const tooltip = [
      `chdf Catalog (${shortVer})`,
      `Path: ${target}`,
      `Tables: ${tables}${dictionaries ? `, Dictionaries: ${dictionaries}` : ""}`,
      `ClickHouse: ${serverVersion}`,
      pulledAt ? `Pulled: ${pulledAt}` : "",
      "Click to pull a fresh catalog snapshot.",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      path: target,
      tables,
      dictionaries,
      serverVersion,
      pulledAt,
      catalogVersion: raw.catalogVersion,
      statusText,
      tooltip,
    };
  } catch {
    return null;
  }
}

const CHDF_CHAIN_HINT =
  /\b(?:tableRef\s*\(|db\.[A-Za-z_]\w*\.[A-Za-z_]\w*|summarize\s*\(|rollup\s*\(|fromRequest\s*\(|\.(?:filter|select|assign|groupBy|agg|resample|sortBy|join|leftJoin|asofJoin|latestBy|limitBy)\s*\()/;

/**
 * Scan a TypeScript or JavaScript source file for exported `chdf` query declarations
 * suitable for CodeLens `Preview SQL` actions.
 */
export function findChdfChains(sourceText: string): DetectedChain[] {
  const lines = sourceText.split(/\r?\n/);
  const found: DetectedChain[] = [];
  const declRe = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = declRe.exec(line);
    if (!m) continue;
    const name = m[1]!;
    // Collect lines belonging to this declaration (stop after a trailing `;` or before the next top-level declaration).
    const stmtLines: string[] = [line];
    if (!/;\s*(?:\/\/.*)?$/.test(line)) {
      for (let j = i + 1; j < Math.min(lines.length, i + 16); j++) {
        const next = lines[j]!;
        if (/^(?:export\s|const\s|let\s|var\s|function\s|class\s)/.test(next)) break;
        stmtLines.push(next);
        if (/;\s*(?:\/\/.*)?$/.test(next)) break;
      }
    }
    if (!CHDF_CHAIN_HINT.test(stmtLines.join("\n"))) continue;
    found.push({ name, line: i, character: line.indexOf(name) });
  }
  return found;
}

/** Build a safe shell command line for the VS Code integrated terminal. */
export function buildCliCommand(
  action: "pull" | "doctor",
  opts: { readonly target?: string; readonly out?: string; readonly types?: string; readonly local?: boolean; readonly file?: string },
): string {
  const quoteArg = (v: string): string => (/^[A-Za-z0-9_./:@=-]+$/.test(v) ? v : JSON.stringify(v));
  const parts = ["npx", "chdf", action];
  if (opts.file) {
    parts.push("--file", quoteArg(opts.file));
  } else if (opts.local || !opts.target) {
    parts.push("--local");
  } else {
    parts.push("--url", quoteArg(opts.target));
  }
  if (action === "pull") {
    if (opts.out) parts.push("--out", quoteArg(opts.out));
    if (opts.types) parts.push("--types", quoteArg(opts.types));
  }
  return parts.join(" ");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Lightweight clause line-breaker so single-line canonical SQL (`L15`) reads cleanly in the preview pane. */
export function formatPreviewSql(sql: string): string {
  return sql
    .replace(/\s+(FROM|WHERE|GROUP BY|HAVING|ORDER BY|LIMIT|SETTINGS|LEFT JOIN|INNER JOIN|FULL JOIN|ASOF JOIN|UNION ALL)\b/g, "\n$1")
    .replace(/\s+(AND)\s+\(/g, "\n  AND (");
}

/** Render a theme-aware VS Code Webview HTML document for a compiled SQL preview result. */
export function renderSqlPreviewHtml(result: SqlPreviewResult): string {
  const title = `${result.symbol} — chdf SQL Preview`;
  const style = `
    body { font-family: var(--vscode-font-family, system-ui, sans-serif); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); padding: 14px 18px; line-height: 1.5; }
    h2 { margin: 0 0 8px; font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 10px; }
    .meta { font-size: 12px; opacity: 0.78; margin-bottom: 12px; font-family: var(--vscode-editor-font-family, monospace); }
    pre { background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.12)); padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-family: var(--vscode-editor-font-family, monospace); font-size: 13px; white-space: pre-wrap; }
    table { border-collapse: collapse; width: 100%; margin-top: 10px; font-size: 12px; font-family: var(--vscode-editor-font-family, monospace); }
    th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); }
    .adv { margin-top: 10px; padding: 8px 10px; border-left: 3px solid var(--vscode-editorWarning-foreground, #d97706); background: rgba(217,119,6,0.08); font-size: 12px; }
    .err { padding: 10px 12px; border-left: 3px solid var(--vscode-editorError-foreground, #ef4444); background: rgba(239,68,68,0.1); font-size: 13px; }
    .fix { margin-top: 6px; opacity: 0.85; font-size: 12px; }
  `;

  if (!result.ok) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${style}</style></head><body>
      <h2>${escapeHtml(result.symbol)}</h2>
      <div class="meta">${escapeHtml(result.fileName)}</div>
      <div class="err"><strong>Compilation failed:</strong> ${escapeHtml(result.error ?? "Unknown error")}${result.suggestion ? `<div class="fix">Fix: ${escapeHtml(result.suggestion)}</div>` : ""}</div>
    </body></html>`;
  }

  const paramEntries = Object.entries(result.params ?? {});
  const paramsHtml = paramEntries.length
    ? `<h3>Bound Parameters (${paramEntries.length})</h3><table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>${paramEntries
        .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(typeof v === "string" ? v : JSON.stringify(v))}</td></tr>`)
        .join("")}</tbody></table>`
    : `<div class="meta">No bound parameters.</div>`;

  const advHtml = (result.advisories ?? [])
    .map((a) => `<div class="adv"><strong>${escapeHtml(a.code)}</strong>: ${escapeHtml(a.message)}</div>`)
    .join("");

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>${style}</style></head><body>
    <h2>${escapeHtml(result.symbol)}</h2>
    <div class="meta">${escapeHtml(result.fileName)}${result.planHash ? ` · planHash ${escapeHtml(result.planHash.slice(0, 12))}` : ""}</div>
    <pre>${escapeHtml(formatPreviewSql(result.sql ?? ""))}</pre>
    ${paramsHtml}
    ${advHtml}
  </body></html>`;
}

/**
 * Compile an exported chdf query from `filePath` in an isolated Node subprocess (`--input-type=module`)
 * so user module errors never crash the VS Code extension host.
 */
export function compileChainPreview(
  filePath: string,
  symbolName?: string,
  nodeBinary: string = process.execPath,
): Promise<SqlPreviewResult> {
  const fileUrl = pathToFileURL(resolve(filePath)).href;
  const script = `
const mod = await import(${JSON.stringify(fileUrl)});
const wanted = ${JSON.stringify(symbolName ?? "")};
const isFrame = (v) => v !== null && typeof v === "object" && typeof v.sql === "function" && typeof v.toIR === "function";
let name = wanted;
let target = wanted ? mod[wanted] : undefined;
if (!isFrame(target)) {
  for (const [k, v] of Object.entries(mod)) {
    if (isFrame(v)) { name = k; target = v; break; }
  }
}
if (!isFrame(target)) {
  console.log(JSON.stringify({ ok: false, symbol: name || "(none)", fileName: ${JSON.stringify(filePath)}, error: "No exported chdf Frame found in this file. Export a Frame (e.g. export const q = ...) to preview its compiled SQL." }));
  process.exit(0);
}
try {
  const compiled = target.sql();
  const advisories = typeof target.advise === "function" ? target.advise().map((a) => ({ code: a.code, message: a.message })) : [];
  const params = {};
  for (const [k, v] of Object.entries(compiled.params ?? {})) {
    params[k] = typeof v === "bigint" ? v.toString() : v;
  }
  console.log(JSON.stringify({
    ok: true,
    symbol: name,
    fileName: ${JSON.stringify(filePath)},
    sql: compiled.sql,
    params,
    planHash: compiled.planHash,
    advisories,
  }));
} catch (err) {
  console.log(JSON.stringify({
    ok: false,
    symbol: name,
    fileName: ${JSON.stringify(filePath)},
    error: err instanceof Error ? err.message : String(err),
    suggestion: err && typeof err === "object" && typeof err.suggestion === "string" ? err.suggestion : undefined,
  }));
}
`;
  return new Promise((resolvePromise) => {
    execFile(nodeBinary, ["--input-type=module", "-e", script], { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      const line = stdout.trim().split(/\r?\n/).pop() ?? "";
      if (line.startsWith("{")) {
        try {
          resolvePromise(JSON.parse(line) as SqlPreviewResult);
          return;
        } catch {
          // fall through to generic error
        }
      }
      resolvePromise({
        ok: false,
        symbol: symbolName ?? "(query)",
        fileName: filePath,
        error: (stderr || err?.message || "Failed to evaluate query module.").trim(),
      });
    });
  });
}
