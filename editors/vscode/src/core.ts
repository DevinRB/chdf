// Pure, host-independent helpers for the chdf VS Code / OpenVSX companion extension (#368).
// Kept free of `vscode` imports so every helper is directly unit-tested in Node.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatSql } from "../../../src/format.ts";
import "../../../src/guide-packs.ts";
import { help, searchDocs } from "../../../src/guide.ts";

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

export interface PreviewParam {
  readonly name: string;
  readonly type?: string;
  readonly value: unknown;
}

export interface PreviewUnboundParam {
  readonly name: string;
  readonly type: string;
  readonly required?: boolean;
  readonly many?: boolean;
}

export interface SqlPreviewResult {
  readonly ok: boolean;
  readonly symbol: string;
  readonly fileName: string;
  readonly sql?: string;
  readonly params?: readonly PreviewParam[] | Readonly<Record<string, unknown>>;
  readonly unbound?: readonly PreviewUnboundParam[];
  readonly planHash?: string;
  readonly advisories?: readonly { readonly code: string; readonly message: string }[];
  readonly error?: string;
  readonly suggestion?: string;
}

export interface CompilePreviewOptions {
  readonly nodeBinary?: string;
  readonly cwd?: string;
  readonly catalog?: string;
}

export interface NodeInvocation {
  readonly command: string;
  readonly env: NodeJS.ProcessEnv;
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

/** Return true when the workspace or active document uses chdf (gates eager status bar display). */
export function workspaceUsesChdf(
  workspaceRoot: string,
  activeDocText?: string,
  configuredCatalog?: string,
): boolean {
  if (configuredCatalog?.trim()) return true;
  if (inspectCatalogFile(workspaceRoot, configuredCatalog)) return true;
  if (activeDocText && /['"]@chdf\/chdf(?:\/[^'"]*)?['"]/.test(activeDocText)) return true;
  const pkgPath = resolve(workspaceRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        readonly name?: unknown;
        readonly dependencies?: Record<string, unknown>;
        readonly devDependencies?: Record<string, unknown>;
        readonly peerDependencies?: Record<string, unknown>;
        readonly optionalDependencies?: Record<string, unknown>;
      };
      if (pkg.name === "@chdf/chdf") return true;
      for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
        if (deps && typeof deps === "object" && "@chdf/chdf" in deps) return true;
      }
    } catch {
      // ignore malformed package.json
    }
  }
  return false;
}

function findNodeOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const pathVal = env.PATH ?? env.Path ?? "";
  if (!pathVal) return null;
  const candidates = platform === "win32" ? ["node.exe", "node.cmd"] : ["node"];
  for (const dir of pathVal.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const bin of candidates) {
      const full = join(trimmed, bin);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/**
 * Resolve a Node.js executable and environment suitable for spawning preview subprocesses:
 * 1. Explicit `configuredPath` (`chdf.nodePath`) when set,
 * 2. `node` on `PATH` when running inside VS Code's Electron host (`process.versions.electron`),
 * 3. `process.execPath` with `ELECTRON_RUN_AS_NODE=1` fallback inside Electron (or plain `process.execPath` under Node).
 */
export function resolveNodeInvocation(
  configuredPath?: string,
  ctx?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly versions?: Readonly<Record<string, string | undefined>>;
    readonly execPath?: string;
    readonly platform?: NodeJS.Platform;
  },
): NodeInvocation {
  const env: NodeJS.ProcessEnv = { ...(ctx?.env ?? process.env) };
  const trimmed = configuredPath?.trim();
  if (trimmed) {
    return { command: trimmed, env };
  }
  const versions = ctx?.versions ?? (process.versions as Readonly<Record<string, string | undefined>>);
  const execPath = ctx?.execPath ?? process.execPath;
  const platform = ctx?.platform ?? process.platform;
  if (versions.electron) {
    const onPath = findNodeOnPath(env, platform);
    if (onPath) return { command: onPath, env };
    return { command: execPath, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
  }
  return { command: execPath, env };
}

export interface RowsPreviewColumn {
  readonly name: string;
  readonly typeText: string;
  readonly rightAligned: boolean;
}

export interface RowsPreviewResult {
  readonly ok: boolean;
  readonly symbol: string;
  readonly fileName: string;
  readonly mode?: "table" | "local" | "attached" | "remote" | "chdb";
  readonly limit: number;
  readonly columns?: readonly RowsPreviewColumn[];
  readonly rows?: readonly (readonly (string | null)[])[];
  readonly numRows?: number;
  readonly totalRows?: number;
  readonly complete?: boolean | "unknown";
  readonly cache?: string;
  readonly elapsedMs?: number;
  readonly rowsRead?: string;
  readonly bytesRead?: string;
  readonly sql?: string;
  readonly params?: readonly PreviewParam[] | Readonly<Record<string, unknown>>;
  readonly unbound?: readonly PreviewUnboundParam[];
  readonly planHash?: string;
  readonly advisories?: readonly { readonly code: string; readonly message: string }[];
  readonly error?: string;
  readonly suggestion?: string;
}

export interface RunPreviewOptions {
  readonly limit?: number;
  readonly url?: string;
  readonly useLocalChdb?: boolean;
  readonly nodeBinary?: string;
  readonly cwd?: string;
  readonly catalog?: string;
}

const PACK_FRAME_FNS = [
  // qf
  "withBsGreeks", "solveRoot", "impliedVol", "executionVsMid", "drawdown", "realizedVol",
  "volRegime", "parkinsonVol", "bondYtm", "zSpread", "mertonInvert", "volTargetWeights",
  "portfolioReturns", "rollingBeta", "cvar", "maxDrawdownDuration", "stressGrid",
  "rollingSharpe", "rollingSortino", "portfolioExposure", "brinsonAttribution", "periodReturns",
  // macro
  "vintageAsOf", "periodEndSnapshot", "macroSurprise", "regimeAttribution", "maturityWall", "convertCurrency",
  // futures
  "continuousReturns", "panamaAdjust", "cheapestToDeliver", "seasonalZScore", "cotIndex",
  // otel
  "withDurationMs", "rootSpans", "errorSpans", "slowSpans", "redMetrics", "sloSummary", "burnRateAlert",
  "traceSummary", "serviceDependencies", "logSummary", "correlateLogs",
  "counterRate", "histogramQuantiles",
  // analytics
  "funnel", "retention", "sessionize", "dauMau", "attribution", "abTest",
  "userPaths", "cohortLtv",
  // genai
  "withGenAiAttrs", "tokenUsage", "costAttribution", "latencyMetrics", "evalSummary", "agentTraceTree",
  "retrievalMetrics", "conversationSummary",
  // ops
  "queryLogSummary", "slowQueries", "fullScanQueries", "partHealth", "columnCompression",
  "stuckMutations", "activeMerges", "refreshableViewHealth",
  "replicaHealth", "diskCacheHealth", "dictionaryHealth", "liveQueries", "queryErrors", "sealedQueryStats",
] as const;

const PACK_FRAME_FN_SET = new Set<string>(PACK_FRAME_FNS);
const TS_FRAME_FNS = ["rollingStats", "ohlcv", "returns", "zscore", "vwap", "lagFeatures", "ewma"] as const;

const CHDF_CHAIN_HINT = new RegExp(
  `(?:\\b(?:tableRef\\s*\\(|defineTable\\s*\\(|fromStandardSchema\\s*\\(|createModel\\s*\\(|db\\.[A-Za-z_]\\w*\\.[A-Za-z_]\\w*|summarize\\s*\\(|rollup\\s*\\(|fromRequest\\s*\\(|toLocal\\s*\\(|externalTable\\s*\\(|parquetToLocal\\s*\\(|openIcebergTable\\s*\\(|(?:spatialJoin|nearestNeighbors|geoCrosswalk|spatialAccessibility|weightedCentroid|hotspotsGetisOrd|mvtTileQuery)\\s*\\(|from(?:Csv|Tsv|Json|Ndjson|Rows|Arrow)\\s*\\(|(?:openSource|frameFromSource|file|sqlite|url|s3|r2|s3Tables|catalogTable|postgres|mysql|iceberg|icebergS3|deltaLake)\\s*\\(|ts\\.(?:${TS_FRAME_FNS.join("|")})\\s*\\(|(?:${PACK_FRAME_FNS.join("|")})\\s*\\()|\\.(?:filter|qualify|select|selectMatching|drop|dropMatching|rename|renameWith|assign|assignEach|fillNull|dropNull|cast|explode|unpivot|sortBy|after|limit|limitBy|topN|distinct|distinctValues|valueCounts|countBy|nanToNull|last|groupBy|agg|nest|withTotals|withRollup|withCube|pivot|resample|join|leftJoin|fullJoin|crossJoin|semiJoin|antiJoin|asofJoin|joinLocal|union|unionByName|dedup|latestBy|pipe|final|sample|tap|untyped|typed|bind|cached|expect|withRoles|roll|cum|over|insertInto|loadTable)\\s*\\()`,
);

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Collect locally aliased direct-mode pack imports (e.g. `import { funnel as myFunnel } from "@chdf/chdf/packs/analytics"` or `import { ts as tsPack } from "@chdf/chdf"`). */
function extractAliasedPackHint(sourceText: string): RegExp | null {
  const fnAliases = new Set<string>();
  const tsAliases = new Set<string>();
  const importRe = /import\s+\{([^}]+)\}\s+from\s+["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(sourceText)) !== null) {
    const body = m[1]!;
    const spec = m[2]!;
    const isPack = /(?:@chdf\/chdf\/packs\/|(?:^|\/)packs\/)(?:qf|macro|futures|otel|analytics|genai|ops)(?:\.[cm]?[jt]s)?$/.test(spec);
    const isCore = /^@chdf\/chdf$/.test(spec) || /\/src\/index\.ts$/.test(spec) || /\/dist\/index\.js$/.test(spec);
    if (!isPack && !isCore) continue;
    for (const part of body.split(",")) {
      const cleaned = part.replace(/^\s*type\s+/, "").trim();
      const aliasMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      if (!aliasMatch) continue;
      const orig = aliasMatch[1]!;
      const local = aliasMatch[2]!;
      if (isPack && PACK_FRAME_FN_SET.has(orig)) fnAliases.add(local);
      if (isCore && orig === "ts") tsAliases.add(local);
    }
  }
  const parts: string[] = [];
  if (fnAliases.size) parts.push(`\\b(?:${[...fnAliases].map(escapeRegExp).join("|")})\\s*\\(`);
  if (tsAliases.size) parts.push(`\\b(?:${[...tsAliases].map(escapeRegExp).join("|")})\\.(?:${TS_FRAME_FNS.join("|")})\\s*\\(`);
  return parts.length ? new RegExp(parts.join("|")) : null;
}

/**
 * Scan a TypeScript or JavaScript source file for exported declarations or top-level (column-0)
 * `const` `chdf` query chains suitable for CodeLens `Preview SQL` / `Preview Rows` actions.
 */
export function findChdfChains(sourceText: string): DetectedChain[] {
  const lines = sourceText.split(/\r?\n/);
  const found: DetectedChain[] = [];
  const aliasedHint = extractAliasedPackHint(sourceText);
  const declRe =
    /^(?:export\s+(?:(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*)|(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\((.*))|const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.*))$/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = declRe.exec(line);
    if (!m) continue;
    const name = m[1] ?? m[3] ?? m[5]!;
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
    const stmt = stmtLines.join("\n");
    if (!CHDF_CHAIN_HINT.test(stmt) && !(aliasedHint && aliasedHint.test(stmt))) continue;
    const kwMatch = /^(?:export\s+)?(?:(?:async\s+)?function|const|let|var)\s+/.exec(line);
    const character = kwMatch ? kwMatch[0].length : line.indexOf(name);
    found.push({ name, line: i, character });
  }
  return found;
}

export type CliShell = "posix" | "powershell" | "cmd";

/** Infer target terminal shell flavor from a VS Code shell executable path (`vscode.env.shell`). */
export function detectShellKind(shellPath?: string, platform: NodeJS.Platform = process.platform): CliShell {
  const raw = (shellPath ?? "").trim().toLowerCase();
  if (raw) {
    if (/(?:^|[\\/])cmd(?:\.exe)?$/.test(raw)) return "cmd";
    if (/(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/.test(raw)) return "powershell";
    if (/(?:^|[\\/])(?:bash|zsh|sh|fish|dash|ksh|ash)(?:\.exe)?$/.test(raw)) return "posix";
  }
  return platform === "win32" ? "powershell" : "posix";
}

/**
 * Quote a CLI argument safely for `posix` (`'...'`), `powershell` (`'...'`), or `cmd` (`"..."`
 * with `%`/`!` variable expansion neutralized), rejecting control characters (`CR`/`LF`/`NUL`).
 */
export function quoteArg(v: string, shell: CliShell = process.platform === "win32" ? "powershell" : "posix"): string {
  if (/[\r\n\0]/.test(v)) {
    throw new Error("CLI argument contains disallowed control characters (CR, LF, or NUL).");
  }
  if (/^[A-Za-z0-9_./:@=-]+$/.test(v)) return v;
  if (shell === "powershell") {
    return `'${v.replace(/'/g, "''")}'`;
  }
  if (shell === "cmd") {
    const escaped = v
      .replace(/(\\*)"/g, '$1$1""')
      .replace(/(\\+)$/, "$1$1")
      .replace(/%/g, '"^%"')
      .replace(/!/g, '"^!"');
    return `"${escaped}"`;
  }
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** Build a safe shell command line for the VS Code integrated terminal. */
export function buildCliCommand(
  action: "pull" | "doctor",
  opts: {
    readonly target?: string;
    readonly out?: string;
    readonly types?: string;
    readonly catalog?: string;
    readonly local?: boolean;
    readonly file?: string;
    readonly shell?: CliShell;
  },
): string {
  const quote = (v: string): string => quoteArg(v, opts.shell);
  const parts = ["npx", "@chdf/chdf", action];
  if (opts.file) {
    parts.push("--file", quote(opts.file));
  } else if (opts.local || !opts.target) {
    parts.push("--local");
  } else {
    parts.push("--url", quote(opts.target));
  }
  if (action === "pull") {
    const configuredCatalog = opts.catalog?.trim();
    const outVal = opts.out ?? (configuredCatalog || undefined);
    const derivedTypes =
      !opts.types && configuredCatalog
        ? configuredCatalog.endsWith(".json")
          ? `${configuredCatalog.slice(0, -5)}.d.ts`
          : `${configuredCatalog}.d.ts`
        : undefined;
    const typesVal = opts.types ?? derivedTypes;
    if (outVal) parts.push("--out", quote(outVal));
    if (typesVal) parts.push("--types", quote(typesVal));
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

/** Lexer-aware ClickHouse SQL formatter (`src/format.ts`) safe around string literals and quoted identifiers. */
export function formatPreviewSql(sql: string): string {
  return formatSql(sql);
}

/**
 * Render the bundled `@chdf/chdf/guide` + `@chdf/chdf/guide/packs` reference 100% offline.
 * - Empty topic: full DSL guide (core + all 7 domain packs)
 * - `?query` or `/query`: keyword search across core + pack docs
 * - Any symbol, verb, or pack wildcard (`wavg`, `asofJoin`, `analytics.*`, `qf.bsGreeks`): `help(topic)`
 */
export function renderOfflineGuide(topic?: string): string {
  const trimmed = topic?.trim() ?? "";
  if (!trimmed) return help().trimEnd();
  if (trimmed.startsWith("?") || trimmed.startsWith("/")) {
    const q = trimmed.slice(1).trim();
    if (!q) return help().trimEnd();
    const hits = searchDocs(q);
    return hits.length
      ? hits.map((h) => `${h.name} (${h.category}) — ${h.summary}`).join("\n")
      : `No chdf functions matched "${q}".`;
  }
  return help(trimmed);
}

const PREVIEW_STYLE = `
  body { font-family: var(--vscode-font-family, system-ui, sans-serif); color: var(--vscode-editor-foreground); background: var(--vscode-editor-background); padding: 14px 18px; line-height: 1.5; }
  .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
  h2 { margin: 0; font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
  h3 { margin: 14px 0 6px; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; opacity: 0.78; }
  .badge { font-size: 11px; font-weight: 500; padding: 1px 7px; border-radius: 10px; background: var(--vscode-badge-background, rgba(127,127,127,0.2)); color: var(--vscode-badge-foreground, inherit); }
  .actions { display: flex; gap: 6px; }
  button { cursor: pointer; font-size: 12px; padding: 4px 10px; border-radius: 4px; border: 1px solid var(--vscode-button-border, transparent); background: var(--vscode-button-secondaryBackground, rgba(127,127,127,0.2)); color: var(--vscode-button-secondaryForeground, inherit); }
  button.primary { background: var(--vscode-button-background, #0e639c); color: var(--vscode-button-foreground, #fff); }
  button:hover { opacity: 0.9; }
  .meta { font-size: 12px; opacity: 0.78; margin-bottom: 12px; font-family: var(--vscode-editor-font-family, monospace); }
  pre { background: var(--vscode-textBlockQuote-background, rgba(127,127,127,0.12)); padding: 12px 14px; border-radius: 6px; overflow-x: auto; font-family: var(--vscode-editor-font-family, monospace); font-size: 13px; white-space: pre-wrap; }
  .table-wrap { overflow: auto; max-height: 62vh; border: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.25)); border-radius: 6px; margin-top: 8px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; font-family: var(--vscode-editor-font-family, monospace); }
  th, td { text-align: left; padding: 5px 10px; border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.2)); white-space: nowrap; }
  thead th { position: sticky; top: 0; background: var(--vscode-editorWidget-background, var(--vscode-editor-background)); border-bottom: 1px solid var(--vscode-panel-border, rgba(127,127,127,0.4)); z-index: 1; vertical-align: bottom; }
  .col-type { display: block; font-size: 10px; font-weight: 400; opacity: 0.65; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .null { font-style: italic; opacity: 0.5; }
  .warn { margin: 8px 0; padding: 8px 10px; border-left: 3px solid var(--vscode-editorWarning-foreground, #d97706); background: rgba(217,119,6,0.12); font-size: 12px; }
  .adv { margin-top: 10px; padding: 8px 10px; border-left: 3px solid var(--vscode-editorWarning-foreground, #d97706); background: rgba(217,119,6,0.08); font-size: 12px; }
  .err { padding: 10px 12px; border-left: 3px solid var(--vscode-editorError-foreground, #ef4444); background: rgba(239,68,68,0.1); font-size: 13px; margin-top: 8px; }
  .fix { margin-top: 6px; opacity: 0.85; font-size: 12px; }
  .footer { margin-top: 8px; font-size: 12px; opacity: 0.78; font-family: var(--vscode-editor-font-family, monospace); }
  details { margin-top: 14px; }
  summary { cursor: pointer; font-size: 12px; font-weight: 600; opacity: 0.85; }
`;

function renderToolbarScript(nonce?: string): { readonly csp: string; readonly script: string } {
  if (!nonce) return { csp: "", script: "" };
  const safeNonce = escapeHtml(nonce);
  return {
    csp: `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${safeNonce}';">`,
    script: `<script nonce="${safeNonce}">
      const vscodeApi = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
      for (const btn of document.querySelectorAll("button[data-action]")) {
        btn.addEventListener("click", () => {
          if (vscodeApi) vscodeApi.postMessage({ type: btn.getAttribute("data-action") });
        });
      }
    </script>`,
  };
}

function fmtParamValue(v: unknown): string {
  if (v === null) return "NULL";
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "bigint") return v.toString();
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  } catch {
    return String(v);
  }
}

function renderParamsAndAdvisories(
  params?: readonly PreviewParam[] | Readonly<Record<string, unknown>>,
  advisories?: readonly { readonly code: string; readonly message: string }[],
  unbound?: readonly PreviewUnboundParam[],
): string {
  const paramRows: readonly PreviewParam[] = Array.isArray(params)
    ? params
    : params && typeof params === "object"
      ? Object.entries(params).map(([name, value]) => ({ name, value }))
      : [];
  const paramsHtml = paramRows.length
    ? `<h3>Bound Parameters (${paramRows.length})</h3><table><thead><tr><th>Name</th><th>Type</th><th>Value</th></tr></thead><tbody>${paramRows
        .map(
          (p) =>
            `<tr><td>${escapeHtml(p.name)}</td><td>${escapeHtml(p.type ?? "")}</td><td>${escapeHtml(fmtParamValue(p.value))}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : `<div class="meta">No bound parameters.</div>`;

  const unboundHtml =
    unbound && unbound.length
      ? `<h3>Unbound Parameters (${unbound.length})</h3><table><thead><tr><th>Name</th><th>Type</th><th>Required</th></tr></thead><tbody>${unbound
          .map(
            (u) =>
              `<tr><td>${escapeHtml(u.name)}</td><td>${escapeHtml(u.type)}${u.many ? "[]" : ""}</td><td>${u.required === false ? "optional" : "required"}</td></tr>`,
          )
          .join("")}</tbody></table>`
      : "";

  const advHtml = (advisories ?? [])
    .map((a) => `<div class="adv"><strong>${escapeHtml(a.code)}</strong>: ${escapeHtml(a.message)}</div>`)
    .join("");
  return `${paramsHtml}${unboundHtml}${advHtml}`;
}

/** Render a theme-aware VS Code Webview HTML document for a compiled SQL preview result. */
export function renderSqlPreviewHtml(result: SqlPreviewResult, opts?: { readonly nonce?: string }): string {
  const title = `${result.symbol} — chdf SQL Preview`;
  const { csp, script } = renderToolbarScript(opts?.nonce);
  const actionsHtml = opts?.nonce
    ? `<div class="actions"><button class="primary" data-action="previewRows">Preview Rows</button></div>`
    : "";

  if (!result.ok) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8">${csp}<title>${escapeHtml(title)}</title><style>${PREVIEW_STYLE}</style></head><body>
      <div class="header"><h2>${escapeHtml(result.symbol)}</h2>${actionsHtml}</div>
      <div class="meta">${escapeHtml(result.fileName)}</div>
      <div class="err"><strong>Compilation failed:</strong> ${escapeHtml(result.error ?? "Unknown error")}${result.suggestion ? `<div class="fix">Fix: ${escapeHtml(result.suggestion)}</div>` : ""}</div>
      ${script}
    </body></html>`;
  }

  return `<!DOCTYPE html><html><head><meta charset="utf-8">${csp}<title>${escapeHtml(title)}</title><style>${PREVIEW_STYLE}</style></head><body>
    <div class="header"><h2>${escapeHtml(result.symbol)} <span class="badge">SQL</span></h2>${actionsHtml}</div>
    <div class="meta">${escapeHtml(result.fileName)}${result.planHash ? ` · planHash ${escapeHtml(result.planHash.slice(0, 12))}` : ""}</div>
    <pre>${escapeHtml(formatPreviewSql(result.sql ?? ""))}</pre>
    ${renderParamsAndAdvisories(result.params, result.advisories, result.unbound)}
    ${script}
  </body></html>`;
}

/** Render a theme-aware VS Code Webview HTML document for executed result rows alongside optional SQL details. */
export function renderRowsPreviewHtml(result: RowsPreviewResult, opts?: { readonly nonce?: string }): string {
  const title = `${result.symbol} — chdf Result Preview`;
  const { csp, script } = renderToolbarScript(opts?.nonce);
  const actionsHtml = opts?.nonce
    ? `<div class="actions"><button class="primary" data-action="previewRows">Refresh Rows</button><button data-action="previewSql">SQL Only</button></div>`
    : "";
  const modeBadge = result.mode ? ` <span class="badge">${escapeHtml(result.mode)}</span>` : "";

  const sqlDetailsHtml = result.sql
    ? `<details${result.ok ? "" : " open"}><summary>Compiled SQL${result.planHash ? ` · planHash ${escapeHtml(result.planHash.slice(0, 12))}` : ""}</summary><pre>${escapeHtml(formatPreviewSql(result.sql))}</pre>${renderParamsAndAdvisories(result.params, result.advisories, result.unbound)}</details>`
    : "";

  if (!result.ok) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8">${csp}<title>${escapeHtml(title)}</title><style>${PREVIEW_STYLE}</style></head><body>
      <div class="header"><h2>${escapeHtml(result.symbol)}${modeBadge}</h2>${actionsHtml}</div>
      <div class="meta">${escapeHtml(result.fileName)}</div>
      <div class="err"><strong>Preview failed:</strong> ${escapeHtml(result.error ?? "Unknown error")}${result.suggestion ? `<div class="fix">Fix: ${escapeHtml(result.suggestion)}</div>` : ""}</div>
      ${sqlDetailsHtml}
      ${script}
    </body></html>`;
  }

  const cols = result.columns ?? [];
  const rows = result.rows ?? [];
  const warnHtml =
    result.complete === false
      ? `<div class="warn"><strong>WARNING: INCOMPLETE RESULT</strong> — truncated at ${rows.length} row${rows.length === 1 ? "" : "s"} (more rows exist; limit ${result.limit}).</div>`
      : result.complete === "unknown"
        ? `<div class="warn"><strong>WARNING: COMPLETENESS UNKNOWN</strong> — server overflow mode(s) may have truncated this result.</div>`
        : "";

  const truncCell = (s: string, max = 80): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);
  const headHtml = cols
    .map(
      (c) =>
        `<th class="${c.rightAligned ? "num" : ""}">${escapeHtml(c.name)}<span class="col-type">${escapeHtml(c.typeText)}</span></th>`,
    )
    .join("");
  const bodyHtml = rows.length
    ? rows
        .map(
          (r) =>
            `<tr>${r
              .map((cell, ci) => {
                const cls = cols[ci]?.rightAligned ? "num" : "";
                if (cell === null) return `<td class="${cls}"><span class="null">NULL</span></td>`;
                const shown = truncCell(cell);
                const tip = shown !== cell ? ` title="${escapeHtml(cell)}"` : "";
                return `<td class="${cls}"${tip}>${escapeHtml(shown)}</td>`;
              })
              .join("")}</tr>`,
        )
        .join("")
    : `<tr><td colspan="${Math.max(1, cols.length)}" class="null">(0 rows)</td></tr>`;

  const footerParts: string[] = [
    `${rows.length} row${rows.length === 1 ? "" : "s"}${result.totalRows !== undefined && result.totalRows > rows.length ? ` of ${result.totalRows}` : ""} × ${cols.length} col${cols.length === 1 ? "" : "s"}`,
    result.complete === true ? "complete" : result.complete === false ? "incomplete (limit)" : "completeness unknown",
  ];
  if (result.cache && result.cache !== "none") footerParts.push(`cache: ${result.cache}`);
  if (result.elapsedMs !== undefined) footerParts.push(`${result.elapsedMs < 100 ? result.elapsedMs.toFixed(1) : Math.round(result.elapsedMs)} ms`);
  if (result.rowsRead) footerParts.push(`${result.rowsRead} rows read`);
  if (result.bytesRead) footerParts.push(result.bytesRead);

  return `<!DOCTYPE html><html><head><meta charset="utf-8">${csp}<title>${escapeHtml(title)}</title><style>${PREVIEW_STYLE}</style></head><body>
    <div class="header"><h2>${escapeHtml(result.symbol)}${modeBadge}</h2>${actionsHtml}</div>
    <div class="meta">${escapeHtml(result.fileName)}</div>
    ${warnHtml}
    <div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>
    <div class="footer">${escapeHtml(footerParts.join(" · "))}</div>
    ${sqlDetailsHtml}
    ${script}
  </body></html>`;
}

const NODE_TS_VERSION_GUARD = (filePath: string, symbolName: string, extraJsonFields = ""): string => `
const __isTs = /\\.(?:m?ts|tsx)$/i.test(${JSON.stringify(filePath)});
if (__isTs) {
  const [__maj = 0, __min = 0] = (process.versions.node || "0.0").split(".").map(Number);
  if (__maj < 22 || (__maj === 22 && __min < 18)) {
    console.log(JSON.stringify({
      ok: false,
      symbol: ${JSON.stringify(symbolName || "(query)")},
      fileName: ${JSON.stringify(filePath)},${extraJsonFields}
      error: "Node.js " + process.versions.node + " cannot import TypeScript files directly (requires Node.js >= 22.18).",
      suggestion: "Install Node.js >= 22.18 or set chdf.nodePath in VS Code settings to a Node >= 22.18 binary.",
    }));
    process.exit(0);
  }
}
`;

const SERIALIZE_PARAMS_SNIPPET = `
const serializeParamVal = (v) => {
  if (typeof v === "bigint") return v.toString();
  if (Array.isArray(v)) return v.map(serializeParamVal);
  return v;
};
const serializeParams = (raw) =>
  Array.isArray(raw)
    ? raw.map((p) => ({ name: p.name, type: p.type, value: serializeParamVal(p.value) }))
    : Object.entries(raw ?? {}).map(([k, v]) => ({ name: k, value: serializeParamVal(v) }));
const serializeUnbound = (raw) =>
  Array.isArray(raw)
    ? raw.map((u) => ({ name: u.name, type: u.type, required: Boolean(u.required), ...(u.many ? { many: true } : {}) }))
    : [];
`;

function enrichSubprocessError(filePath: string, rawErr: string): { readonly error: string; readonly suggestion?: string } {
  const isTs = /\.(?:m?ts|tsx)$/i.test(filePath);
  if (isTs && /ERR_UNKNOWN_FILE_EXTENSION|Unknown file extension|SyntaxError/i.test(rawErr)) {
    return {
      error: rawErr,
      suggestion: "Running TypeScript files natively requires Node.js >= 22.18. Install Node >= 22.18 or set chdf.nodePath in VS Code settings.",
    };
  }
  return { error: rawErr };
}

function resolveCatalogPathForPreview(cwd: string, fileDir: string, configuredCatalog?: string): string | undefined {
  const trimmed = configuredCatalog?.trim();
  if (trimmed) {
    const resolved = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
    return existsSync(resolved) ? resolved : undefined;
  }
  const inCwd = resolve(cwd, "catalog.json");
  if (existsSync(inCwd)) return inCwd;
  const inFileDir = resolve(fileDir, "catalog.json");
  if (existsSync(inFileDir)) return inFileDir;
  return undefined;
}

function findLocalChdfEntry(startDir: string): string | undefined {
  let cur = resolve(startDir);
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(cur, "src/index.ts");
    const pkgPath = resolve(cur, "package.json");
    if (existsSync(candidate) && existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { readonly name?: unknown };
        if (pkg.name === "@chdf/chdf") return pathToFileURL(candidate).href;
      } catch {
        // ignore
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

const VALID_JS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const JS_RESERVED_WORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
  "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import",
  "in", "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield",
]);

function isSafeJsIdentifier(name: string): boolean {
  return VALID_JS_IDENT.test(name) && !JS_RESERVED_WORDS.has(name);
}

export function isExportedTopLevelBinding(sourceText: string, symbolName: string): boolean {
  if (!symbolName || !isSafeJsIdentifier(symbolName)) return false;
  const sym = escapeRegExp(symbolName);
  if (
    new RegExp(
      `^[ \\t]*export\\s+(?:declare\\s+)?(?:const|let|var|(?:async\\s+)?function|class)\\s+${sym}\\b`,
      "m",
    ).test(sourceText)
  ) {
    return true;
  }
  const exportBlocks = sourceText.matchAll(/^[ \t]*export\s*\{([^}]*)\}/gm);
  for (const match of exportBlocks) {
    const body = match[1] ?? "";
    for (const part of body.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || /^type\s+/.test(trimmed)) continue;
      const asMatch = /^[A-Za-z_$][A-Za-z0-9_$]*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
      const exportedName = asMatch ? asMatch[1] : trimmed;
      if (exportedName === symbolName) return true;
    }
  }
  return false;
}

function needsNonExportedWrapper(absFile: string, symbolName?: string): boolean {
  if (!symbolName || !isSafeJsIdentifier(symbolName) || !existsSync(absFile)) return false;
  try {
    const sourceText = readFileSync(absFile, "utf8");
    if (isExportedTopLevelBinding(sourceText, symbolName)) return false;
    if (findChdfChains(sourceText).some((c) => c.name === symbolName)) return true;
    return new RegExp(`^[ \\t]*(?:const|let|var|(?:async\\s+)?function)\\s+${escapeRegExp(symbolName)}\\b`, "m").test(
      sourceText,
    );
  } catch {
    return false;
  }
}

function makePreviewSiblingPath(absFile: string): string {
  const ext = extname(absFile) || ".mjs";
  return join(
    dirname(absFile),
    `.chdf-preview-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}${ext}`,
  );
}

const PREVIEW_MODULE_LOADER_SNIPPET = (
  absFile: string,
  fileUrl: string,
  tempSiblingPath: string,
  preferWrapper: boolean,
): string => `
const __preferWrapper = ${JSON.stringify(preferWrapper)};
const __tempSiblingPath = ${JSON.stringify(tempSiblingPath)};
const __loadPreviewModule = async (sym) => {
  if (__preferWrapper && __tempSiblingPath && sym && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(sym)) {
    const origSrc = __readFileSync(${JSON.stringify(absFile)}, "utf8");
    const wrappedSrc = origSrc + "\\nexport { " + sym + " as __chdf_preview_target__ };\\n";
    __writeFileSync(__tempSiblingPath, wrappedSrc, "utf8");
    try {
      const tmpMod = await import(__pathToFileURL(__tempSiblingPath).href);
      const found = Object.prototype.hasOwnProperty.call(tmpMod, "__chdf_preview_target__");
      return {
        mod: tmpMod,
        wantedResolved: found,
        target: found ? tmpMod.__chdf_preview_target__ : undefined,
      };
    } finally {
      try { __unlinkSync(__tempSiblingPath); } catch {}
    }
  }
  const mod = await import(${JSON.stringify(fileUrl)});
  const wantedResolved = Boolean(sym && Object.prototype.hasOwnProperty.call(mod, sym));
  return {
    mod,
    wantedResolved,
    target: wantedResolved ? mod[sym] : undefined,
  };
};
`;

/**
 * Compile an exported or top-level `const` chdf query from `filePath` in an isolated Node subprocess (`--input-type=module`)
 * so user module errors never crash the VS Code extension host.
 * Supports `Frame`, `CompiledQuery` (e.g. `insertInto()`), and factory exports `(cat) => Frame | CompiledQuery`.
 */
export function compileChainPreview(
  filePath: string,
  symbolName?: string,
  nodeBinaryOrOpts?: string | CompilePreviewOptions,
): Promise<SqlPreviewResult> {
  const opts: CompilePreviewOptions =
    typeof nodeBinaryOrOpts === "string" ? { nodeBinary: nodeBinaryOrOpts } : (nodeBinaryOrOpts ?? {});
  const invocation = resolveNodeInvocation(opts.nodeBinary);
  const absFile = resolve(filePath);
  const fileUrl = pathToFileURL(absFile).href;
  const cwd = opts.cwd ?? dirname(absFile);
  const catalogPath = resolveCatalogPathForPreview(cwd, dirname(absFile), opts.catalog);
  const fallbackChdfUrl = findLocalChdfEntry(cwd) ?? findLocalChdfEntry(process.cwd()) ?? "";
  const preferWrapper = needsNonExportedWrapper(absFile, symbolName);
  const tempSiblingPath = preferWrapper ? makePreviewSiblingPath(absFile) : "";
  const script = `
${NODE_TS_VERSION_GUARD(filePath, symbolName ?? "")}
${SERIALIZE_PARAMS_SNIPPET}
import { readFileSync as __readFileSync, unlinkSync as __unlinkSync, writeFileSync as __writeFileSync } from "node:fs";
import { createRequire as __createRequire } from "node:module";
import { pathToFileURL as __pathToFileURL } from "node:url";
const wanted = ${JSON.stringify(symbolName ?? "")};
const catalogPath = ${JSON.stringify(catalogPath ?? "")};
const fallbackChdfUrl = ${JSON.stringify(fallbackChdfUrl)};
${PREVIEW_MODULE_LOADER_SNIPPET(absFile, fileUrl, tempSiblingPath, preferWrapper)}
const __loaded = await __loadPreviewModule(wanted);
const mod = __loaded.mod;
const isTable = (v) => v !== null && typeof v === "object" && typeof v.col === "function" && Array.isArray(v.columns) && typeof v.numRows === "number";
const isFrame = (v) => v !== null && typeof v === "object" && typeof v.sql === "function" && typeof v.toIR === "function";
const isCompiled = (v) => v !== null && typeof v === "object" && typeof v.sql === "string" && typeof v.planHash === "string" && Array.isArray(v.params);
const isLocalFrame = (v) => v !== null && typeof v === "object" && !isFrame(v) && typeof v.head === "function" && typeof v.collect === "function";
const isCompileTarget = (v) => isFrame(v) || isCompiled(v) || typeof v === "function";
const loadChdf = async () => {
  const candidates = [];
  try {
    const req = __createRequire(${JSON.stringify(fileUrl)});
    candidates.push(__pathToFileURL(req.resolve("@chdf/chdf")).href);
  } catch {}
  candidates.push("@chdf/chdf");
  if (fallbackChdfUrl) candidates.push(fallbackChdfUrl);
  let lastErr;
  for (const spec of [...new Set(candidates)]) {
    try { return await import(spec); } catch (err) { lastErr = err; }
  }
  throw lastErr;
};
const reportNonSqlTarget = (sym, val) => {
  if (isLocalFrame(val)) {
    console.log(JSON.stringify({
      ok: false,
      symbol: sym || "(none)",
      fileName: ${JSON.stringify(filePath)},
      error: "Exported value is a LocalFrame (in-memory execution), which does not compile to ClickHouse SQL.",
      suggestion: "Use 'Preview Rows' to execute this LocalFrame in memory.",
    }));
    process.exit(0);
  }
  if (isTable(val)) {
    console.log(JSON.stringify({
      ok: false,
      symbol: sym || "(none)",
      fileName: ${JSON.stringify(filePath)},
      error: "Exported value is a materialized Table, which does not compile to ClickHouse SQL.",
      suggestion: "Use 'Preview Rows' to inspect this Table's rows.",
    }));
    process.exit(0);
  }
};
let name = wanted;
let target = __loaded.target;
const wantedResolved = __loaded.wantedResolved;
if (wanted && wantedResolved) {
  reportNonSqlTarget(wanted, target);
}
if (!isCompileTarget(target)) {
  for (const [k, v] of Object.entries(mod)) {
    if (k === "parameterOptions" || k === "__chdf_preview_target__") continue;
    if (isCompileTarget(v)) { name = k; target = v; break; }
  }
}
if (!isCompileTarget(target)) {
  for (const [k, v] of Object.entries(mod)) {
    if (k === "parameterOptions" || k === "__chdf_preview_target__") continue;
    if (isLocalFrame(v) || isTable(v)) reportNonSqlTarget(k, v);
  }
  console.log(JSON.stringify({ ok: false, symbol: name || "(none)", fileName: ${JSON.stringify(filePath)}, error: "No exported chdf Frame, CompiledQuery, or query factory found in this file." }));
  process.exit(0);
}
try {
  if (typeof target === "function") {
    if (catalogPath) {
      const chdfMod = await loadChdf();
      const snap = JSON.parse(__readFileSync(catalogPath, "utf8"));
      target = await target(chdfMod.catalog(snap));
    } else {
      try {
        target = await target();
      } catch (factoryErr) {
        console.log(JSON.stringify({
          ok: false,
          symbol: name,
          fileName: ${JSON.stringify(filePath)},
          error: "Exported query factory requires a catalog snapshot: " + (factoryErr instanceof Error ? factoryErr.message : String(factoryErr)),
          suggestion: "Run 'chdf pull' to generate catalog.json or set chdf.catalog in VS Code settings.",
        }));
        process.exit(0);
      }
    }
  }
  reportNonSqlTarget(name, target);
  if (isCompiled(target)) {
    const params = serializeParams(target.params);
    const unbound = serializeUnbound(target.unbound);
    console.log(JSON.stringify({
      ok: true,
      symbol: name,
      fileName: ${JSON.stringify(filePath)},
      sql: target.sql,
      params,
      ...(unbound.length ? { unbound } : {}),
      planHash: target.planHash,
      advisories: [],
    }));
    process.exit(0);
  }
  if (!isFrame(target)) {
    console.log(JSON.stringify({ ok: false, symbol: name || "(none)", fileName: ${JSON.stringify(filePath)}, error: "Export did not produce a chdf Frame or CompiledQuery." }));
    process.exit(0);
  }
  const compiled = target.sql();
  const advisories = typeof target.advise === "function" ? target.advise().map((a) => ({ code: a.code, message: a.message })) : [];
  const params = serializeParams(compiled.params);
  const unbound = serializeUnbound(compiled.unbound);
  console.log(JSON.stringify({
    ok: true,
    symbol: name,
    fileName: ${JSON.stringify(filePath)},
    sql: compiled.sql,
    params,
    ...(unbound.length ? { unbound } : {}),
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
    execFile(
      invocation.command,
      ["--input-type=module", "-e", script],
      { cwd, env: invocation.env, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (tempSiblingPath) {
          try {
            rmSync(tempSiblingPath, { force: true });
          } catch {
            // ignore cleanup errors
          }
        }
        const line = stdout.trim().split(/\r?\n/).pop() ?? "";
        if (line.startsWith("{")) {
          try {
            resolvePromise(JSON.parse(line) as SqlPreviewResult);
            return;
          } catch {
            // fall through to generic error
          }
        }
        const detail = enrichSubprocessError(filePath, (stderr || err?.message || "Failed to evaluate query module.").trim());
        resolvePromise({
          ok: false,
          symbol: symbolName ?? "(query)",
          fileName: filePath,
          error: detail.error,
          ...(detail.suggestion ? { suggestion: detail.suggestion } : {}),
        });
      },
    );
  });
}

/**
 * Execute an exported or top-level `const` `Table`, `LocalFrame`, `Frame`, or query factory `(cat) => Frame` from `filePath`
 * in an isolated Node subprocess and return up to `limit` formatted rows plus ClickHouse types and telemetry.
 */
export function runChainPreview(
  filePath: string,
  symbolName?: string,
  opts?: RunPreviewOptions,
): Promise<RowsPreviewResult> {
  const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 20)));
  const invocation = resolveNodeInvocation(opts?.nodeBinary);
  const previewUrl = (opts?.url ?? "").trim();
  const useLocalChdb = opts?.useLocalChdb !== false;
  const absFile = resolve(filePath);
  const fileUrl = pathToFileURL(absFile).href;
  const cwd = opts?.cwd ?? dirname(absFile);
  const catalogPath = resolveCatalogPathForPreview(cwd, dirname(absFile), opts?.catalog);
  const fallbackChdfUrl = findLocalChdfEntry(cwd) ?? findLocalChdfEntry(process.cwd()) ?? "";
  const fallbackChdbUrl = fallbackChdfUrl ? fallbackChdfUrl.replace(/\/src\/index\.ts$/, "/src/chdb.ts") : "";
  const preferWrapper = needsNonExportedWrapper(absFile, symbolName);
  const tempSiblingPath = preferWrapper ? makePreviewSiblingPath(absFile) : "";

  const script = `
${NODE_TS_VERSION_GUARD(filePath, symbolName ?? "", `\n      limit: ${JSON.stringify(limit)},`)}
${SERIALIZE_PARAMS_SNIPPET}
import { readFileSync as __readFileSync, unlinkSync as __unlinkSync, writeFileSync as __writeFileSync } from "node:fs";
import { createRequire as __createRequire } from "node:module";
import { pathToFileURL as __pathToFileURL } from "node:url";
const wanted = ${JSON.stringify(symbolName ?? "")};
const limit = ${JSON.stringify(limit)};
const previewUrl = ${JSON.stringify(previewUrl)} || (process.env.CHDF_URL || "").trim();
const useLocalChdb = ${JSON.stringify(useLocalChdb)};
const catalogPath = ${JSON.stringify(catalogPath ?? "")};
const fallbackChdfUrl = ${JSON.stringify(fallbackChdfUrl)};
const fallbackChdbUrl = ${JSON.stringify(fallbackChdbUrl)};
${PREVIEW_MODULE_LOADER_SNIPPET(absFile, fileUrl, tempSiblingPath, preferWrapper)}
const __loaded = await __loadPreviewModule(wanted);
const mod = __loaded.mod;
const isTable = (v) => v !== null && typeof v === "object" && typeof v.col === "function" && Array.isArray(v.columns) && typeof v.numRows === "number";
const isFrame = (v) => v !== null && typeof v === "object" && typeof v.sql === "function" && typeof v.toIR === "function";
const isCompiled = (v) => v !== null && typeof v === "object" && typeof v.sql === "string" && typeof v.planHash === "string" && Array.isArray(v.params);
const isLocalFrame = (v) => v !== null && typeof v === "object" && !isFrame(v) && typeof v.head === "function" && typeof v.collect === "function";
const isPreviewable = (v) => isTable(v) || isLocalFrame(v) || isFrame(v) || isCompiled(v) || typeof v === "function";

const candidatePairs = (() => {
  const pairs = [];
  const seen = new Set();
  const push = (indexSpec, chdbSpec) => {
    if (!indexSpec || seen.has(indexSpec)) return;
    seen.add(indexSpec);
    pairs.push({ indexSpec, chdbSpec });
  };
  try {
    const req = __createRequire(${JSON.stringify(fileUrl)});
    const idx = __pathToFileURL(req.resolve("@chdf/chdf")).href;
    let chdb = "@chdf/chdf/chdb";
    try { chdb = __pathToFileURL(req.resolve("@chdf/chdf/chdb")).href; } catch {}
    push(idx, chdb);
  } catch {}
  push("@chdf/chdf", "@chdf/chdf/chdb");
  if (fallbackChdfUrl) push(fallbackChdfUrl, fallbackChdbUrl || "@chdf/chdf/chdb");
  return pairs;
})();

const loadModulePair = async (frame) => {
  let firstLoaded = null;
  let lastErr;
  for (const pair of candidatePairs) {
    try {
      const chdfMod = await import(pair.indexSpec);
      if (!firstLoaded) firstLoaded = { chdfMod, chdbSpec: pair.chdbSpec };
      if (!frame) return firstLoaded;
      if (chdfMod.build && typeof chdfMod.build.planOf === "function") {
        try {
          chdfMod.build.planOf(frame);
          return { chdfMod, chdbSpec: pair.chdbSpec };
        } catch {}
      }
    } catch (err) {
      lastErr = err;
    }
  }
  if (firstLoaded) return firstLoaded;
  throw lastErr ?? new Error("Could not load @chdf/chdf.");
};

const connectRemote = async (chdfMod, url) => {
  if (typeof chdfMod.connectFromEnv === "function") {
    return await chdfMod.connectFromEnv({ url });
  }
  const envToken = process.env.CHDF_TOKEN;
  const envKey = process.env.CHDF_KEY;
  const envUser = process.env.CHDF_USER;
  const envPassword = process.env.CHDF_PASSWORD;
  const envDatabase = (process.env.CHDF_DATABASE || "").trim();
  let auth;
  if (envToken) auth = { token: envToken };
  else if (envKey) auth = { headers: { user: envUser || "default", key: envKey } };
  else if (envUser || envPassword) auth = { user: envUser || "default", password: envPassword || "" };
  return await chdfMod.connect({
    url,
    ...(auth ? { auth } : {}),
    ...(envDatabase ? { database: envDatabase } : {}),
  });
};

const loadChdbFromPair = async (pair) => {
  const specs = [pair?.chdbSpec, "@chdf/chdf/chdb", fallbackChdbUrl].filter(Boolean);
  let lastErr;
  for (const spec of [...new Set(specs)]) {
    try { return await import(spec); } catch (err) { lastErr = err; }
  }
  throw lastErr ?? new Error("Could not load @chdf/chdf/chdb.");
};

const unwrapTypeWrapper = (t) => {
  let cur = String(t || "").trim();
  for (;;) {
    const m = /^(?:LowCardinality|Nullable)\\((.*)\\)$/.exec(cur);
    if (!m) return cur;
    cur = m[1].trim();
  }
};

const parseChArrayItems = (text) => {
  const s = text.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const out = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\\s/.test(inner[i])) i++;
    if (i >= inner.length) break;
    if (inner[i] === "'") {
      i++;
      let val = "";
      while (i < inner.length) {
        if (inner[i] === "\\\\" && i + 1 < inner.length) {
          const esc = inner[i + 1];
          val += esc === "n" ? "\\n" : esc === "r" ? "\\r" : esc === "t" ? "\\t" : esc;
          i += 2;
        } else if (inner[i] === "'" && inner[i + 1] === "'") {
          val += "'";
          i += 2;
        } else if (inner[i] === "'") {
          i++;
          break;
        } else {
          val += inner[i++];
        }
      }
      out.push(val);
    } else if (inner[i] === "[") {
      const start = i;
      let depth = 0;
      let inStr = false;
      while (i < inner.length) {
        const ch = inner[i];
        if (inStr) {
          if (ch === "\\\\") i += 2;
          else if (ch === "'") { inStr = false; i++; }
          else i++;
        } else {
          if (ch === "'") { inStr = true; i++; }
          else if (ch === "[") { depth++; i++; }
          else if (ch === "]") { depth--; i++; if (depth === 0) break; }
          else i++;
        }
      }
      out.push(inner.slice(start, i));
    } else {
      const start = i;
      while (i < inner.length && inner[i] !== ",") i++;
      out.push(inner.slice(start, i).trim());
    }
    while (i < inner.length && /\\s/.test(inner[i])) i++;
    if (inner[i] === ",") i++;
  }
  return out;
};

const parseWireBoundValue = (rawVal, typeText) => {
  if (rawVal === null || rawVal === undefined) return rawVal;
  const rawType = String(typeText || "").trim();
  if (/^Nullable\\(/.test(rawType) && (rawVal === "\\\\N" || rawVal === "NULL")) return null;
  const base = unwrapTypeWrapper(rawType);
  const arrMatch = /^Array\\((.*)\\)$/.exec(base);
  if (arrMatch) {
    if (Array.isArray(rawVal)) return rawVal.map((item) => parseWireBoundValue(item, arrMatch[1]));
    if (typeof rawVal === "string") {
      return parseChArrayItems(rawVal).map((item) => parseWireBoundValue(item, arrMatch[1]));
    }
    return rawVal;
  }
  if (base === "Bool") {
    if (typeof rawVal === "boolean") return rawVal;
    return rawVal === "1" || rawVal === "true";
  }
  if (/^U?Int(?:8|16|32)$/.test(base) || /^Float(?:32|64)$/.test(base)) {
    const n = Number(rawVal);
    return Number.isNaN(n) ? rawVal : n;
  }
  if (/^U?Int(?:64|128|256)$/.test(base)) {
    if (typeof rawVal === "bigint") return rawVal;
    try { return BigInt(String(rawVal)); } catch { return rawVal; }
  }
  return rawVal;
};

const collectPlanMetadata = (root) => {
  const scans = [];
  const seenScans = new Set();
  const params = new Map();
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node.kind === "scan" && typeof node.database === "string" && typeof node.table === "string") {
      const key = node.database + "." + node.table;
      if (!seenScans.has(key)) {
        seenScans.add(key);
        scans.push({ database: node.database, table: node.table });
      }
    } else if (node.kind === "param" && typeof node.name === "string") {
      const prev = params.get(node.name);
      params.set(node.name, { optional: Boolean(prev?.optional || node.optional) });
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(root);
  return { scans, params };
};

const attachAndHead = async (activeConn, frame, chdfMod, compiled) => {
  try {
    return await activeConn.attach(frame).head(limit);
  } catch (attachErr) {
    const isCrossModule =
      attachErr &&
      typeof attachErr === "object" &&
      attachErr.code === "E-TYPE" &&
      typeof attachErr.message === "string" &&
      attachErr.message.includes("attach() takes a Frame");
    if (!isCrossModule) throw attachErr;
  }
  const ir = frame.toIR();
  const plan = chdfMod.loadPlan(ir, { mode: "trusted" });
  const { scans, params: planParams } = collectPlanMetadata(plan.root);
  let bridged;
  try {
    bridged = activeConn.frame(plan);
  } catch (frameErr) {
    if (!scans.length || typeof chdfMod.tableRef !== "function" || !chdfMod.build || typeof chdfMod.build.frame !== "function") {
      throw frameErr;
    }
    let seed = chdfMod.tableRef(scans[0].database, scans[0].table);
    for (let i = 1; i < scans.length; i++) {
      seed = seed.crossJoin(chdfMod.tableRef(scans[i].database, scans[i].table));
    }
    bridged = activeConn.attach(chdfMod.build.frame(plan.root, seed));
  }
  if (planParams.size > 0) {
    const unboundNames = new Set((compiled.unbound ?? []).map((u) => u.name));
    const compiledByName = new Map();
    for (const p of Array.isArray(compiled.params) ? compiled.params : []) {
      compiledByName.set(p.name, p);
    }
    const bindings = {};
    let hasBindings = false;
    for (const [pName, meta] of planParams) {
      if (unboundNames.has(pName)) continue;
      const hit = compiledByName.get(pName);
      if (hit) {
        bindings[pName] = parseWireBoundValue(hit.value, hit.type);
        hasBindings = true;
      } else if (meta.optional) {
        bindings[pName] = undefined;
        hasBindings = true;
      }
    }
    if (hasBindings) bridged = bridged.bind(bindings);
  }
  return await bridged.head(limit);
};

let name = wanted;
let target = __loaded.target;
if (!isPreviewable(target)) {
  for (const [k, v] of Object.entries(mod)) {
    if (k === "parameterOptions" || k === "__chdf_preview_target__") continue;
    if (isPreviewable(v)) { name = k; target = v; break; }
  }
}
if (!isPreviewable(target)) {
  console.log(JSON.stringify({
    ok: false,
    symbol: name || "(none)",
    fileName: ${JSON.stringify(filePath)},
    limit,
    error: "No exported chdf Frame, LocalFrame, Table, CompiledQuery, or query factory found in this file.",
  }));
  process.exit(0);
}

const formatCount = (n) => {
  const num = Number(n);
  if (!Number.isFinite(num)) return String(n);
  const abs = Math.abs(num);
  if (abs < 1000) return String(n);
  const units = ["", "K", "M", "B", "T"];
  let val = abs, idx = 0;
  while (val >= 1000 && idx < units.length - 1) { val /= 1000; idx++; }
  return (num < 0 ? "-" : "") + val.toFixed(1).replace(/\\.0$/, "") + units[idx];
};
const formatBytes = (b) => {
  const num = Number(b);
  if (!Number.isFinite(num)) return String(b);
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = Math.abs(num), idx = 0;
  while (val >= 1024 && idx < units.length - 1) { val /= 1024; idx++; }
  return (num < 0 ? "-" : "") + (val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\\.0$/, "")) + " " + units[idx];
};
const isNumType = (t) => /^(?:Nullable\\()?(?:LowCardinality\\()?(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Decimal)/.test(t || "");
const fmtCell = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    if (typeof v.toISOString === "function") return v.toISOString();
    if (typeof v.text === "string") return v.text;
    if (
      !Array.isArray(v) &&
      !ArrayBuffer.isView(v) &&
      !(v instanceof Map) &&
      !(v instanceof Set) &&
      typeof v.toString === "function" &&
      v.toString !== Object.prototype.toString
    ) {
      return v.toString();
    }
  }
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  } catch {
    return String(v);
  }
};
const extractTable = (table, mode, extra = {}) => {
  const totalRows = table.numRows;
  const shown = Math.min(totalRows, limit);
  const columns = table.columns.map((c) => ({
    name: c.name,
    typeText: c.typeText || "",
    rightAligned: isNumType(c.typeText),
  }));
  const colObjs = table.columns.map((c) => table.col(c.name));
  const rows = [];
  for (let r = 0; r < shown; r++) {
    rows.push(colObjs.map((col) => fmtCell(col.get(r))));
  }
  const meta = table.meta || {};
  const stats = meta.stats || {};
  return {
    ok: true,
    symbol: name,
    fileName: ${JSON.stringify(filePath)},
    mode,
    limit,
    columns,
    rows,
    numRows: shown,
    totalRows,
    complete: totalRows > shown ? false : (meta.complete ?? true),
    ...(meta.cache && meta.cache !== "none" ? { cache: meta.cache } : {}),
    ...(stats.elapsedMs !== undefined ? { elapsedMs: stats.elapsedMs } : {}),
    ...(stats.rowsRead !== undefined ? { rowsRead: formatCount(stats.rowsRead) } : {}),
    ...(stats.bytesRead !== undefined ? { bytesRead: formatBytes(stats.bytesRead) } : {}),
    ...extra,
  };
};

async function runLivePreview() {
  let conn;
  let activePair;
  try {
    if (typeof target === "function") {
      if (previewUrl) {
        activePair = await loadModulePair();
        conn = await connectRemote(activePair.chdfMod, previewUrl);
        target = await target(conn);
      } else if (catalogPath) {
        activePair = await loadModulePair();
        const snap = JSON.parse(__readFileSync(catalogPath, "utf8"));
        target = await target(activePair.chdfMod.catalog(snap));
      } else if (useLocalChdb) {
        try {
          activePair = await loadModulePair();
          const chdbMod = await loadChdbFromPair(activePair);
          conn = await chdbMod.connectLocal();
          target = await target(conn);
        } catch {
          target = await target();
        }
      } else {
        target = await target();
      }
    }

    if (isTable(target)) {
      console.log(JSON.stringify(extractTable(target, "table")));
      return;
    }
    if (isLocalFrame(target)) {
      const table = target.head(limit);
      console.log(JSON.stringify(extractTable(table, "local")));
      return;
    }
    if (isCompiled(target)) {
      const params = serializeParams(target.params);
      const unbound = serializeUnbound(target.unbound);
      console.log(JSON.stringify({
        ok: false,
        symbol: name,
        fileName: ${JSON.stringify(filePath)},
        limit,
        sql: target.sql,
        params,
        ...(unbound.length ? { unbound } : {}),
        planHash: target.planHash,
        advisories: [],
        error: "Exported value is a CompiledQuery (e.g. from insertInto() or sql()), which cannot preview rows.",
        suggestion: "Use 'Preview SQL' to inspect the compiled statement.",
      }));
      return;
    }
    if (!isFrame(target)) {
      console.log(JSON.stringify({
        ok: false,
        symbol: name || "(none)",
        fileName: ${JSON.stringify(filePath)},
        limit,
        error: "Export did not produce a chdf Frame, LocalFrame, or Table.",
      }));
      return;
    }

    const compiled = target.sql();
    const advisories = typeof target.advise === "function" ? target.advise().map((a) => ({ code: a.code, message: a.message })) : [];
    const params = serializeParams(compiled.params);
    const unbound = serializeUnbound(compiled.unbound);
    const sqlExtra = { sql: compiled.sql, params, ...(unbound.length ? { unbound } : {}), planHash: compiled.planHash, advisories };

    const tryDirect = !previewUrl || Boolean(conn);
    if (tryDirect) {
      try {
        const table = await target.head(limit);
        console.log(JSON.stringify(extractTable(table, conn ? (previewUrl ? "remote" : "chdb") : "attached", sqlExtra)));
        return;
      } catch (err) {
        if (!(err && typeof err === "object" && (err.code === "E-OFFLINE" || err.code === "E-DETACHED"))) throw err;
      }
    }

    if (previewUrl) {
      if (!conn) {
        activePair = await loadModulePair(target);
        conn = await connectRemote(activePair.chdfMod, previewUrl);
      } else if (!activePair) {
        activePair = await loadModulePair(target);
      }
      const table = await attachAndHead(conn, target, activePair.chdfMod, compiled);
      console.log(JSON.stringify(extractTable(table, "remote", sqlExtra)));
      return;
    }
    if (useLocalChdb) {
      try {
        if (!conn) {
          activePair = await loadModulePair(target);
          const chdbMod = await loadChdbFromPair(activePair);
          conn = await chdbMod.connectLocal();
        } else if (!activePair) {
          activePair = await loadModulePair(target);
        }
        const table = await attachAndHead(conn, target, activePair.chdfMod, compiled);
        console.log(JSON.stringify(extractTable(table, "chdb", sqlExtra)));
        return;
      } catch (localErr) {
        console.log(JSON.stringify({
          ok: false,
          symbol: name,
          fileName: ${JSON.stringify(filePath)},
          limit,
          ...sqlExtra,
          error: "Exported Frame is offline and could not execute locally: " + (localErr instanceof Error ? localErr.message : String(localErr)),
          suggestion: "Attach the frame via connect(), set chdf.previewUrl (or CHDF_URL), or install optional peer dependency chdb.",
        }));
        return;
      }
    }
    console.log(JSON.stringify({
      ok: false,
      symbol: name,
      fileName: ${JSON.stringify(filePath)},
      limit,
      ...sqlExtra,
      error: "Exported Frame is offline and needs a ClickHouse connection to preview rows.",
      suggestion: "Attach the frame via connect(), or configure chdf.previewUrl (or CHDF_URL).",
    }));
  } catch (err) {
    console.log(JSON.stringify({
      ok: false,
      symbol: name,
      fileName: ${JSON.stringify(filePath)},
      limit,
      error: err instanceof Error ? err.message : String(err),
      suggestion: err && typeof err === "object" && typeof err.suggestion === "string" ? err.suggestion : undefined,
    }));
  } finally {
    if (conn && typeof conn.disconnect === "function") await conn.disconnect();
  }
}
await runLivePreview();
`;

  return new Promise((resolvePromise) => {
    execFile(
      invocation.command,
      ["--input-type=module", "-e", script],
      { cwd, env: invocation.env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (tempSiblingPath) {
          try {
            rmSync(tempSiblingPath, { force: true });
          } catch {
            // ignore cleanup errors
          }
        }
        const line = stdout.trim().split(/\r?\n/).pop() ?? "";
        if (line.startsWith("{")) {
          try {
            resolvePromise(JSON.parse(line) as RowsPreviewResult);
            return;
          } catch {
            // fall through to generic error
          }
        }
        const detail = enrichSubprocessError(filePath, (stderr || err?.message || "Failed to execute query module.").trim());
        resolvePromise({
          ok: false,
          symbol: symbolName ?? "(query)",
          fileName: filePath,
          limit,
          error: detail.error,
          ...(detail.suggestion ? { suggestion: detail.suggestion } : {}),
        });
      },
    );
  });
}
