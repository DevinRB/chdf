// Deterministic VitePress documentation generator (`L19`).
//
// Reads live repository sources (`package.json`, `spec/data/*.json`, `dist/*.d.ts`,
// `LAWS.md`, `src/cli.ts`, `docs/*.md`, `SECURITY.md`, `GOVERNANCE.md`, `CHANGELOG.md`)
// and emits Markdown pages + `sidebar.json` into `site/generated/`.
//
// Usage:
//   node site/generate.ts

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "ts-floor";
import { runCli } from "../src/cli.ts";
import { count, desc, param, t, tableRef } from "../src/index.ts";
import { buildDist } from "../tools/build.ts";

const SITE_DIR = import.meta.dirname;
const ROOT = resolve(SITE_DIR, "..");
const GENERATED = resolve(SITE_DIR, "generated");

interface PackageJson {
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly exports: Readonly<
    Record<string, { readonly types: string; readonly import: string; readonly default?: string; readonly require?: string }>
  >;
}

interface ErrorsFile {
  readonly source?: string;
  readonly codes: Readonly<Record<string, { readonly when: string; readonly fix: string }>>;
}

interface RulesFile {
  readonly laws: readonly { readonly id: string; readonly forAll: string; readonly holds: string }[];
  readonly rules: readonly { readonly id: string; readonly rule: string }[];
}

interface DocEntry {
  readonly summary: string;
  readonly signature?: string;
  readonly example?: string;
}

interface DocsFile {
  readonly constructors: Readonly<Record<string, DocEntry>>;
  readonly verbs: Readonly<Record<string, DocEntry>>;
  readonly terminals: Readonly<Record<string, DocEntry>>;
  readonly operators: Readonly<Record<string, DocEntry>>;
  readonly builtins: Readonly<Record<string, DocEntry>>;
  readonly helpers: Readonly<Record<string, DocEntry>>;
}

interface PackDocsFile {
  readonly packs: Readonly<Record<string, { readonly summary: string; readonly signature: string; readonly example?: string }>>;
}

interface SignaturesFile {
  readonly version: string;
  readonly constructors: Readonly<Record<string, string>>;
  readonly verbs: Readonly<Record<string, string>>;
  readonly terminals: Readonly<Record<string, string>>;
  readonly operators: Readonly<Record<string, string>>;
  readonly example: readonly string[];
}

interface VerbsFile {
  readonly verbs: readonly {
    readonly name: string;
    readonly schema: string;
    readonly order: string;
    readonly notes: string;
    readonly clocks: string;
    readonly measures: string;
  }[];
  readonly propagation: readonly {
    readonly name: string;
    readonly clocks: string;
    readonly measures: string;
  }[];
}

export interface SubpathSpec {
  readonly exportKey: string;
  readonly importPath: string;
  readonly slug: string;
  readonly dtsPath: string;
  readonly stability: "Stable" | "Experimental";
  readonly runtime: string;
  readonly role: string;
  readonly budgetLabel: string;
  readonly summary: string;
}

const PACK_META: Readonly<
  Record<
    string,
    {
      readonly title: string;
      readonly subtitle: string;
      readonly intro: string;
    }
  >
> = {
  qf: {
    title: "Quantitative Finance (qf)",
    subtitle: "@chdf/chdf/packs/qf",
    intro:
      "Closed-form Black-Scholes pricing & 1st/2nd/3rd-order Greeks, safeguarded Newton-Raphson solvers (IV, YTM, Z-spread, Merton KMV), volatility & drawdown analytics, credit models, risk-parity portfolio construction, and scenario stress grids.",
  },
  macro: {
    title: "Macro-Fundamentals & Regimes (macro)",
    subtitle: "@chdf/chdf/packs/macro",
    intro:
      "Bitemporal point-in-time vintage alignment, macro surprise z-scores, 4-quadrant growth/inflation regime attribution, sovereign debt dynamics, BIS debt-service ratios, breakeven inflation, FedWatch probabilities, and FX carry/translation.",
  },
  futures: {
    title: "Futures Curves & Spreads (futures)",
    subtitle: "@chdf/chdf/packs/futures",
    intro:
      "Term structure, roll & convenience yield, causal continuous returns, Panama display shifts, CME commodity spreads (crack, crush, oilshare, cattle, spark, dark), SOFR & Treasury basis/CTD analytics, seasonal z-scores, and CFTC COT positioning.",
  },
  otel: {
    title: "OpenTelemetry Traces & Logs (otel)",
    subtitle: "@chdf/chdf/packs/otel",
    intro:
      "RED metrics, latency quantiles, slow/error span queries, SLO error budgets & Apdex, trace summaries, service dependency call graphs, and trace-correlated log diagnostics over ClickHouse OpenTelemetry schemas.",
  },
  analytics: {
    title: "Product & Event Analytics (analytics)",
    subtitle: "@chdf/chdf/packs/analytics",
    intro:
      "Multi-step windowFunnel conversion funnels, N-period cohort retention matrices, causal inactivity-gap sessionization, DAU/WAU/MAU stickiness ratios, marketing attribution, and two-sample proportion / Welch t-test A/B analysis.",
  },
  genai: {
    title: "GenAI & LLM Telemetry (genai)",
    subtitle: "@chdf/chdf/packs/genai",
    intro:
      "OTel GenAI SpanAttributes extraction, token usage & cache-hit ratios, causal backward-asofJoin pricing/cost attribution, TTFT/TPS latency metrics, evaluation score summaries, and agent trace tree rollups.",
  },
  ops: {
    title: "ClickHouse Operational Diagnostics (ops)",
    subtitle: "@chdf/chdf/packs/ops",
    intro:
      "Operational health and query diagnostics over system.query_log, system.parts, system.columns, system.mutations, and system.merges — also powering `chdf top` and `chdf audit`.",
  },
};

const SUBPATH_META: Readonly<
  Record<
    string,
    {
      readonly stability: "Stable" | "Experimental";
      readonly runtime: string;
      readonly role: string;
      readonly budgetKey?: string;
      readonly defaultSize?: string;
      readonly summary: string;
    }
  >
> = {
  ".": {
    stability: "Stable",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Core DSL, SQL compiler, Arrow/LZ4, Semantic Layer v2, toLocal",
    budgetKey: "core.typical.gzip",
    summary:
      "Core typed query DSL (`Frame`, `Expr`, `Agg`), SQL compiler, `connect()`, `ArrowStream` + LZ4/Zstd codec, Semantic Layer v2 (`createModel`, `summarize`, `rollup`, `fromRequest`), `toLocal`, `toSource`/`parseSource`, `ts`, `exact`, and causal/role verification.",
  },
  "./sealed": {
    stability: "Stable",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Compiler-free sealed client & Web-Fetch gateway",
    budgetKey: "sealed.gzip",
    summary:
      "Compiler-free, Arrow-free, Node-free runtime for verified `1.0` / `1.1` (and migrated `0.5`) manifests, HMAC-SHA256 / Ed25519 signature checks (`verifyKey` / `publicKey`), parameter binding, sealed client (`assumeThrowOverflow`), and zero-dependency Web-Fetch server gateway (`createSealedHandler` with `cors`, `cacheableGet`, `maxResponseBytes`).",
  },
  "./arrow": {
    stability: "Stable",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Standalone ArrowStream codec + LZ4/Zstd for sealed",
    budgetKey: "arrow.gzip",
    summary:
      "Standalone `ArrowStream` codec (`@uwdata/flechette`) with framing checks and pure-TS LZ4 & Zstd decompression for opting `@chdf/chdf/sealed` into Arrow without pulling the compiler.",
  },
  "./seal": {
    stability: "Stable",
    runtime: "Node 22.18+, Edge, Browsers",
    role: "Build-time sealing & AggregatingMergeTree MV synthesis",
    defaultSize: "build-time",
    summary:
      "Build-time sealing (`seal`, `pruneHashes`, `sealedTypesOf`) emitting `1.0` / `1.1` manifests, single or multi-target (`targets`) artifacts (`handlers`, `endpoints`, `views`, `direct`, `mv`), and detached `signature` / `endpointsSignature`, plus offline `AggregatingMergeTree` + `MATERIALIZED VIEW` synthesis (`synthesizeMv`).",
  },
  "./guide": {
    stability: "Stable",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Programmatic DSL reference (guide, help, searchDocs)",
    budgetKey: "guide.gzip",
    summary: "Programmatic DSL reference (`guide`, `help`, `functionDocs`, `lookupDoc`, `searchDocs`) rendered from `spec/data/` with zero bytes in core `@chdf/chdf`.",
  },
  "./guide/packs": {
    stability: "Stable",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Registers all 7 domain packs into guide() & help()",
    defaultSize: "optional catalog",
    summary: "Optional pack documentation catalog registering all 7 domain packs (`qf`, `macro`, `futures`, `otel`, `analytics`, `genai`, `ops`) into `@chdf/chdf/guide`.",
  },
  "./packs/qf": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Black-Scholes Greeks, IV/YTM solvers, vol, credit, portfolio",
    budgetKey: "packs.qf.gzip",
    summary: PACK_META.qf!.intro,
  },
  "./packs/macro": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Bitemporal vintages, macro regimes, debt dynamics, FedWatch, FX",
    budgetKey: "packs.macro.gzip",
    summary: PACK_META.macro!.intro,
  },
  "./packs/futures": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Term structure, roll yield, CME spreads, SOFR/CTD basis, COT",
    budgetKey: "packs.futures.gzip",
    summary: PACK_META.futures!.intro,
  },
  "./packs/otel": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "RED metrics, latency quantiles, SLO budgets, dependency maps",
    budgetKey: "packs.otel.gzip",
    summary: PACK_META.otel!.intro,
  },
  "./packs/analytics": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "windowFunnel, cohort retention, sessionize, DAU/MAU, A/B tests",
    budgetKey: "packs.analytics.gzip",
    summary: PACK_META.analytics!.intro,
  },
  "./packs/genai": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "GenAI span attrs, token usage, asofJoin cost, TTFT/TPS, traces",
    budgetKey: "packs.genai.gzip",
    summary: PACK_META.genai!.intro,
  },
  "./packs/ops": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Diagnostics over system.query_log, parts, mutations & merges",
    budgetKey: "packs.ops.gzip",
    summary: PACK_META.ops!.intro,
  },
  "./ts-plugin": {
    stability: "Experimental",
    runtime: "Node 22.18+ (`tsserver` 5.x/6.x)",
    role: "TypeScript LS plugin for schema cards, completions & Quick Fixes",
    defaultSize: "IDE plugin",
    summary:
      "TypeScript Language Service plugin (ESM & CJS) providing schema-card hovers, `expr`/`where` completions, diagnostics, `Cmd+.` Quick Fixes, semantic tokens, inlay hints, and live-reloading `catalog.json` function docs.",
  },
  "./chdb": {
    stability: "Experimental",
    runtime: "Node 22.18+ (optional peer `chdb`)",
    role: "Embedded in-process ClickHouse transport via optional peer chdb",
    defaultSize: "optional peer",
    summary: "Embedded in-process ClickHouse transport (`createChdbTransport`, `connectLocal` with `.loadTable()`, `.file()`, `.s3()`, `.sqlite()`, `.exec()`, `.refresh()`) via optional peer dependency `chdb` for zero-server local analytics.",
  },
  "./sources": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "L8-safe file, url, s3, sqlite, postgres, iceberg & delta builders",
    defaultSize: "optional subpath",
    summary: "L8-safe, schema-discovering external file, object-storage, and federated database builders (`file`, `url`, `s3`, `r2`, `s3Tables`, `catalogTable`, `icebergS3`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, `*Expr`, `openSource`, `describeSource`, `snapshotFromSource`).",
  },
  "./io": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Pure synchronous CSV, TSV, JSON, NDJSON, Arrow & JSON Schema I/O",
    defaultSize: "optional subpath",
    summary: "Pure synchronous (`L10`) client-side Table I/O (`fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`, `fromRows`, `fromArrow`, `toCsv`, `toTsv`, `toJson`, `toNdjson`, `toMarkdown`, `toSerializableRows`, `toJsonSchema`) for `toLocal()`, lossless export, and JSON Schema emission.",
  },
  "./mcp": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Guardrailed MCP JSON-RPC 2.0 server & OpenAI/Anthropic/Gemini tool adapters",
    defaultSize: "optional subpath",
    summary: "Zero-dependency MCP JSON-RPC 2.0 server (`createMcpServer`, `serveMcpStdio`, `createMcpHandler`) and LLM function-calling adapters (`toLlmTools`, `executeLlmToolCall`) with RequestPolicy, causal checks, scan budgets, redaction, and safe-by-default IR execution (`chdf mcp`).",
  },
  "./ddl": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Schema-as-code DDL definitions, migrations & local catalog seeding",
    defaultSize: "optional subpath",
    summary: "Zero-dependency schema-as-code DDL builders (`defineTable`, `snapshotFromTables`), L8-quoted migration planner (`planMigration`), Cloud-to-local engine mapper (`mapToLocalEngine`, `snapshotToDdl`), and sequential catalog seeder (`seedCatalog`, `executeDdlStatements`) paired with `chdf migrate` and `chdf seed`.",
  },
  "./react": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Zero-dependency React / TanStack Query / SWR / Suspense adapters",
    defaultSize: "optional subpath",
    summary: "Pure structural descriptor factories compatible with `@tanstack/react-query` v5, SWR, and React 19 `use()` (`sealedQueryKey`, `sealedQueryOptions`, `sealedInfiniteQueryOptions`, `createSealedResource`) with zero React runtime dependency.",
  },
};

function parseBudgetBytes(budgetsMd: string): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const line of budgetsMd.split("\n")) {
    const m = /^\|\s*`([^`]+)`\s*\|\s*([\d\s]+)\s*B\s*\|/.exec(line);
    if (!m) continue;
    const bytes = Number(m[2]!.replace(/\s+/g, ""));
    if (Number.isFinite(bytes) && bytes > 0) {
      out.set(m[1]!, bytes);
    }
  }
  return out;
}

function formatKb(bytes: number | undefined, fallback = "—"): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return fallback;
  return `${(bytes / 1000).toFixed(1)} kB`;
}

function readServerVersionsLabel(): string {
  try {
    const support = readJson<{
      readonly servers?: readonly { readonly id: string; readonly versions?: readonly string[] }[];
    }>("test/support.json");
    const shortVer = (v: string | undefined): string | undefined => {
      if (!v) return undefined;
      const m = /^(\d+\.\d+)/.exec(v);
      return m?.[1];
    };
    const baseline = shortVer(support.servers?.find((s) => s.id === "baseline")?.versions?.[0]);
    const newest = shortVer(support.servers?.find((s) => s.id === "newest")?.versions?.[0]);
    if (baseline && newest) return `${baseline} & ${newest}`;
    return baseline ?? newest ?? "26.8+";
  } catch {
    return "26.8+";
  }
}

function escHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const SPECIMEN_SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "GROUP", "BY", "ORDER", "LIMIT",
  "AS", "AND", "OR", "NOT", "IN", "ASC", "DESC", "NULLS", "FIRST", "LAST",
]);

function tintSpecimenSql(sqlText: string): string {
  let out = "";
  let i = 0;
  const n = sqlText.length;
  while (i < n) {
    const ch = sqlText[i]!;
    if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      let quote: string | null = null;
      while (j < n && depth > 0) {
        const c = sqlText[j]!;
        if (quote !== null) {
          if (c === "\\") j++;
          else if (c === quote) quote = null;
        } else if (c === "'") {
          quote = "'";
        } else if (c === "{") {
          depth++;
        } else if (c === "}") {
          depth--;
        }
        j++;
      }
      const raw = sqlText.slice(i, j);
      out += depth === 0 && raw.includes(":") ? `<span class="sql-param">${escHtml(raw)}</span>` : escHtml(raw);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sqlText[j] === "\\") {
          j += 2;
          continue;
        }
        if (sqlText[j] === "'") {
          j++;
          if (sqlText[j] === "'") {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out += `<span class="sql-str">${escHtml(sqlText.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < n) {
        if (sqlText[j] === "`") {
          j++;
          if (sqlText[j] === "`") {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out += `<span class="sql-ident">${escHtml(sqlText.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(sqlText[j]!)) j++;
      const word = sqlText.slice(i, j);
      out += SPECIMEN_SQL_KEYWORDS.has(word) ? `<span class="sql-kw">${escHtml(word)}</span>` : escHtml(word);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(sqlText[j]!)) j++;
      out += `<span class="sql-num">${escHtml(sqlText.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    out += escHtml(ch);
    i++;
  }
  return out;
}

const SPECIMEN_TS_KEYWORDS = new Set([
  "import", "from", "const", "let", "await", "async", "return", "true", "false", "undefined",
]);

function tintSpecimenTs(tsText: string): string {
  let out = "";
  let i = 0;
  const n = tsText.length;
  while (i < n) {
    const ch = tsText[i]!;
    if (ch === "/" && tsText[i + 1] === "/") {
      let j = i + 2;
      while (j < n && tsText[j] !== "\n") j++;
      out += `<span class="code-comment">${escHtml(tsText.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (tsText[j] === "\\") {
          j += 2;
          continue;
        }
        if (tsText[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      out += `<span class="sql-str">${escHtml(tsText.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(tsText[j]!)) j++;
      const word = tsText.slice(i, j);
      out += SPECIMEN_TS_KEYWORDS.has(word) ? `<span class="sql-kw">${escHtml(word)}</span>` : escHtml(word);
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(tsText[j]!)) j++;
      out += `<span class="sql-num">${escHtml(tsText.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    out += escHtml(ch);
    i++;
  }
  return out;
}

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(ROOT, relPath), "utf8")) as T;
}

function writePage(relPath: string, content: string): void {
  const full = resolve(GENERATED, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content.endsWith("\n") ? content : `${content}\n`, "utf8");
}

/** Escape Vue template characters outside backtick inline code spans (for raw prose / JSDoc). */
function escapeVueProse(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let ticks = 0;
      while (text[i + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const end = text.indexOf(fence, i + ticks);
      if (end !== -1) {
        out += text.slice(i, end + ticks);
        i = end + ticks;
        continue;
      }
      out += fence;
      i += ticks;
      continue;
    }
    if (text[i] === "{" && text[i + 1] === "{") {
      out += "&#123;&#123;";
      i += 2;
      continue;
    }
    if (text[i] === "}" && text[i + 1] === "}") {
      out += "&#125;&#125;";
      i += 2;
      continue;
    }
    if (text[i] === "<") {
      out += "&lt;";
      i++;
      continue;
    }
    if (text[i] === ">") {
      out += "&gt;";
      i++;
      continue;
    }
    if (text.startsWith("_chdf_", i)) {
      out += "\\_chdf\\_";
      i += 6;
      continue;
    }
    out += text[i++];
  }
  return out;
}

function escapeTableCell(text: string): string {
  return escapeVueProse(text).replaceAll("|", "\\|").replace(/\r?\n+/g, " ");
}

function slugForExport(exportKey: string): string {
  if (exportKey === ".") return "chdf";
  return exportKey.slice(2).replaceAll("/", "-");
}

function importNameForExport(exportKey: string): string {
  return exportKey === "." ? "@chdf/chdf" : `@chdf/chdf/${exportKey.slice(2)}`;
}

const SITE_DOC_ROUTE: Readonly<Record<string, string>> = {
  "docs/object-storage-and-iceberg.md": "/guide/object-storage-and-iceberg",
  "docs/ide.md": "/guide/ide",
  "docs/semver.md": "/guide/semver",
  "docs/limitations.md": "/guide/limitations",
  "SECURITY.md": "/guide/security",
  "GOVERNANCE.md": "/guide/governance",
  "CHANGELOG.md": "/guide/changelog",
  "LAWS.md": "/guide/laws",
  "spec/data/errors.json": "/errors/",
  "README.md": "/",
  "examples/README.md": "/examples/",
  "examples": "/examples/",
  "examples/object-storage": "/examples/object-storage",
  "examples/node-quickstart": "/examples/node-quickstart",
  "examples/nextjs-sealed-gateway": "/examples/nextjs-sealed-gateway",
  "examples/cloudflare-worker": "/examples/cloudflare-worker",
  "examples/chdb-parquet": "/examples/chdb-parquet",
  "examples/arrow-python": "/examples/arrow-python",
  "examples/grafana-and-dbt": "/examples/grafana-and-dbt",
  "examples/grafana-and-dbt/README.md": "/examples/grafana-and-dbt",
};

function mapRepoTarget(rawTarget: string, repoSourceFile: string): string {
  if (/^(?:https?:|mailto:|data:|#)/i.test(rawTarget)) {
    return rawTarget;
  }
  const hashIdx = rawTarget.indexOf("#");
  const pathPart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;
  const hashPart = hashIdx >= 0 ? rawTarget.slice(hashIdx) : "";
  if (!pathPart) return rawTarget;

  const absTarget = resolve(dirname(resolve(ROOT, repoSourceFile)), pathPart);
  const relFromRoot = relative(ROOT, absTarget).replaceAll("\\", "/");

  if (relFromRoot === "README.md" && hashPart === "#entry-points-and-cli") {
    return "/api/";
  }
  if (relFromRoot in SITE_DOC_ROUTE) {
    return `${SITE_DOC_ROUTE[relFromRoot]}${hashPart}`;
  }

  const isDir = existsSync(absTarget) && statSync(absTarget).isDirectory();
  const kind = isDir ? "tree" : "blob";
  const cleanRel = relFromRoot.replace(/\/+$/, "");
  return `https://github.com/DevinRB/chdf/${kind}/main/${cleanRel}${hashPart}`;
}

function consumeInlineCode(line: string, start: number): number {
  let ticks = 0;
  while (line[start + ticks] === "`") ticks++;
  const fence = "`".repeat(ticks);
  const end = line.indexOf(fence, start + ticks);
  return end !== -1 ? end + ticks : start + ticks;
}

/**
 * Rewrite relative markdown links in copied repository Markdown files and
 * harden HTML `<code>` tags & `{{ }}` against Vue SFC template parsing.
 */
function adaptRepoMarkdown(rawMd: string, repoSourceFile: string): string {
  const lines = rawMd.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^ {0,3}[`~]+\s*$/.test(line)) {
        inFence = false;
      }
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    let rebuilt = "";
    let i = 0;
    while (i < line.length) {
      if (line[i] === "`") {
        const next = consumeInlineCode(line, i);
        rebuilt += line.slice(i, next);
        i = next;
        continue;
      }
      if (line[i] === "[" && (i === 0 || line[i - 1] !== "\\")) {
        // Scan ahead to find matching `]` (skipping inline code spans inside label).
        let j = i + 1;
        let depth = 1;
        while (j < line.length && depth > 0) {
          if (line[j] === "`") {
            j = consumeInlineCode(line, j);
          } else if (line[j] === "\\" && j + 1 < line.length) {
            j += 2;
          } else if (line[j] === "[") {
            depth++;
            j++;
          } else if (line[j] === "]") {
            depth--;
            j++;
          } else {
            j++;
          }
        }
        if (depth === 0 && line[j] === "(") {
          const closeParen = line.indexOf(")", j + 1);
          if (closeParen !== -1) {
            const inner = line.slice(j + 1, closeParen);
            const targetMatch = /^([^\s]+)(\s+"[^"]*")?$/.exec(inner.trim());
            if (targetMatch) {
              const label = line.slice(i + 1, j - 1);
              const mapped = mapRepoTarget(targetMatch[1]!, repoSourceFile);
              const title = targetMatch[2] ?? "";
              rebuilt += `[${label}](${mapped}${title})`;
              i = closeParen + 1;
              continue;
            }
          }
        }
      }
      if (line[i] === "{" && line[i + 1] === "{") {
        rebuilt += "&#123;&#123;";
        i += 2;
        continue;
      }
      if (line[i] === "}" && line[i + 1] === "}") {
        rebuilt += "&#125;&#125;";
        i += 2;
        continue;
      }
      if (line.startsWith("<code>", i)) {
        rebuilt += "<code v-pre>";
        i += 6;
        continue;
      }
      rebuilt += line[i++];
    }
    out.push(rebuilt);
  }
  return out.join("\n");
}

function getCliHelp(args: readonly string[]): string {
  const lines: string[] = [];
  void runCli(args, {
    stdout: (t) => lines.push(t),
    stderr: (t) => lines.push(t),
  });
  return lines.join("\n").trimEnd();
}

interface ExtractedSymbol {
  readonly name: string;
  readonly kind: "value" | "interface" | "type";
  readonly jsdoc: string;
  readonly code: string;
}

function stripLeadingComments(raw: string): string {
  return raw.replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/.*\r?\n\s*)*/, "").trim();
}

function extractDeclarationText(node: ts.Node, sf: ts.SourceFile): string {
  const raw = sf.text.slice(node.getStart(sf, false), node.getEnd());
  return stripLeadingComments(raw);
}

function jsdocForSymbol(sym: ts.Symbol, checker: ts.TypeChecker): string {
  const parts: string[] = [];
  const doc = ts.displayPartsToString(sym.getDocumentationComment(checker)).trim();
  if (doc) parts.push(doc);
  const tags = sym.getJsDocTags(checker);
  for (const tag of tags) {
    if (tag.name === "deprecated") {
      const txt = ts.displayPartsToString(tag.text).trim();
      parts.push(`**Deprecated:** ${txt || "Deprecated."}`);
    }
  }
  return parts.join("\n\n");
}

function extractModuleApi(
  dtsAbsPath: string,
  program: ts.Program,
  checker: ts.TypeChecker,
  contractsExports: ReadonlyMap<string, ts.Symbol>,
  contractsSf: ts.SourceFile,
): {
  readonly values: readonly ExtractedSymbol[];
  readonly interfaces: readonly ExtractedSymbol[];
  readonly types: readonly ExtractedSymbol[];
} {
  const sf = program.getSourceFile(dtsAbsPath);
  if (!sf) throw new Error(`TypeScript program failed to load ${dtsAbsPath}`);
  const modSym = checker.getSymbolAtLocation(sf);
  if (!modSym) throw new Error(`Missing module symbol for ${dtsAbsPath}`);

  const isIndex = dtsAbsPath.endsWith("/dist/index.d.ts") || dtsAbsPath.endsWith("\\dist\\index.d.ts");
  const exports = checker.getExportsOfModule(modSym);

  const values: ExtractedSymbol[] = [];
  const interfaces: ExtractedSymbol[] = [];
  const types: ExtractedSymbol[] = [];
  const seen = new Set<string>();

  for (const exp of exports) {
    if (exp.name === "brand") continue;
    if (seen.has(exp.name)) continue;
    seen.add(exp.name);

    const target = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
    const decls = target.getDeclarations() ?? [];

    // Check if declared in this file as a runtime value (e.g. `export declare const foo: typeof C.foo`).
    const localDecls = decls.filter((d) => d.getSourceFile() === sf);
    const localValueDecl = localDecls.find(
      (d) =>
        ts.isVariableDeclaration(d) ||
        ts.isFunctionDeclaration(d) ||
        ts.isClassDeclaration(d) ||
        ts.isEnumDeclaration(d),
    );

    if (localValueDecl) {
      let jsdoc = jsdocForSymbol(target, checker);
      let code = "";

      if (ts.isVariableDeclaration(localValueDecl)) {
        const stmt = localValueDecl.parent.parent;
        code = extractDeclarationText(stmt, sf);
        // Resolve `typeof C.foo` against contracts.d.ts to pick up rich JSDoc + full signature.
        if (localValueDecl.type && ts.isTypeQueryNode(localValueDecl.type)) {
          const exprName = localValueDecl.type.exprName;
          const refName = ts.isQualifiedName(exprName) ? exprName.right.text : exprName.text;
          const cSym = contractsExports.get(refName);
          if (cSym) {
            const cDoc = jsdocForSymbol(cSym, checker);
            if (!jsdoc && cDoc) jsdoc = cDoc;
            const cDecls = (cSym.getDeclarations() ?? []).filter((d) => d.getSourceFile() === contractsSf);
            if (cDecls.length > 0) {
              code = cDecls
                .map((d) => {
                  if (ts.isVariableDeclaration(d)) return extractDeclarationText(d.parent.parent, contractsSf);
                  return extractDeclarationText(d, contractsSf);
                })
                .join("\n");
            }
          }
        } else if (localValueDecl.type && ts.isTypeReferenceNode(localValueDecl.type)) {
          const tName = localValueDecl.type.typeName;
          const refName = ts.isQualifiedName(tName) ? tName.right.text : tName.text;
          const cSym = contractsExports.get(refName);
          if (cSym) {
            const cDoc = jsdocForSymbol(cSym, checker);
            if (!jsdoc && cDoc) jsdoc = cDoc;
          }
        }
      } else {
        // Function overloads may have multiple declarations in the same file.
        const fnDecls = localDecls.filter((d) => ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d));
        code = fnDecls.map((d) => extractDeclarationText(d, sf)).join("\n");
      }

      if (!code) code = `export declare const ${exp.name}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(target, sf))};`;
      values.push({ name: exp.name, kind: "value", jsdoc, code });
      continue;
    }

    // For `dist/index.d.ts`, `export type * from "./contracts.js"` re-exports contracts value declarations
    // (such as `declare function ...`) as type-only exports if not bound to a runtime export in `index.d.ts`.
    const primaryDecl = decls[0];
    if (!primaryDecl) continue;
    const declSf = primaryDecl.getSourceFile();
    const isIface = decls.some((d) => ts.isInterfaceDeclaration(d));
    const isTypeAlias = decls.some((d) => ts.isTypeAliasDeclaration(d));
    const isFnOrVar = decls.some((d) => ts.isFunctionDeclaration(d) || ts.isVariableDeclaration(d));

    // Skip non-exported type-re-exported functions from contracts on index.d.ts unless actually exported as values.
    if (isIndex && isFnOrVar && !isIface && !isTypeAlias) {
      continue;
    }

    const jsdoc = jsdocForSymbol(target, checker);
    const code = decls
      .map((d) => {
        if (ts.isVariableDeclaration(d)) return extractDeclarationText(d.parent.parent, d.getSourceFile());
        return extractDeclarationText(d, d.getSourceFile());
      })
      .join("\n");

    if (isIface) {
      interfaces.push({ name: exp.name, kind: "interface", jsdoc, code: code || `export interface ${exp.name} {}` });
    } else if (isTypeAlias) {
      types.push({ name: exp.name, kind: "type", jsdoc, code: code || `export type ${exp.name} = unknown;` });
    } else if (declSf === sf) {
      values.push({ name: exp.name, kind: "value", jsdoc, code });
    }
  }

  values.sort((a, b) => a.name.localeCompare(b.name));
  interfaces.sort((a, b) => a.name.localeCompare(b.name));
  types.sort((a, b) => a.name.localeCompare(b.name));
  return { values, interfaces, types };
}

function renderSymbolSection(sym: ExtractedSymbol, extraDoc?: DocEntry): string {
  const lines: string[] = [`### \`${sym.name}\``, ""];
  if (extraDoc?.summary) {
    lines.push(escapeVueProse(extraDoc.summary), "");
  }
  if (sym.jsdoc && (!extraDoc?.summary || !sym.jsdoc.includes(extraDoc.summary))) {
    lines.push(escapeVueProse(sym.jsdoc), "");
  }
  lines.push("```ts", sym.code, "```", "");
  if (extraDoc?.example) {
    lines.push("**Example:**", "", "```ts", extraDoc.example, "```", "");
  }
  return lines.join("\n");
}

function renderDocTable(entries: Readonly<Record<string, DocEntry>>, sigs?: Readonly<Record<string, string>>): string {
  const lines = ["| Symbol | Signature | Summary |", "| :-- | :-- | :-- |"];
  for (const [name, entry] of Object.entries(entries)) {
    const sig = sigs?.[name] ?? entry.signature ?? name;
    lines.push(`| \`${name}\` | \`${sig.replaceAll("`", "\\`").replaceAll("|", "\\|")}\` | ${escapeTableCell(entry.summary)} |`);
  }
  return lines.join("\n");
}

export async function generateDocs(): Promise<{
  readonly subpaths: readonly SubpathSpec[];
  readonly errorCodes: readonly string[];
  readonly packNames: readonly string[];
  readonly filesWritten: number;
}> {
  const pkg = readJson<PackageJson>("package.json");
  const exportEntries = Object.entries(pkg.exports);

  // Ensure built dist/*.d.ts files exist before generating API reference.
  const missingDts = exportEntries.some(([, target]) => !existsSync(resolve(ROOT, target.types))) || !existsSync(resolve(ROOT, "dist/contracts.d.ts"));
  if (missingDts) {
    await buildDist();
  }

  const budgetsMd = readFileSync(resolve(ROOT, "BUDGETS.md"), "utf8");
  const budgetBytes = parseBudgetBytes(budgetsMd);
  const coreTypicalKb = formatKb(budgetBytes.get("core.typical.gzip"), "305.4 kB");
  const coreFullKb = formatKb(budgetBytes.get("core.gzip"), "448.6 kB");
  const sealedKb = formatKb(budgetBytes.get("sealed.gzip"), "49.4 kB");
  const serverVersionsLabel = readServerVersionsLabel();
  const surfaceMembers = readFileSync(resolve(ROOT, "dogfood/golden/surface.txt"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean).length;
  const runtimeDeps = Object.keys(pkg.dependencies ?? {}).length;

  const subpaths: SubpathSpec[] = exportEntries.map(([exportKey, target]) => {
    const meta = SUBPATH_META[exportKey];
    if (!meta) {
      throw new Error(`site/generate.ts: unmapped package.json export ${JSON.stringify(exportKey)}. Add it to SUBPATH_META.`);
    }
    const budgetLabel =
      exportKey === "."
        ? `${coreTypicalKb} typical / ${coreFullKb} full`
        : meta.budgetKey
          ? formatKb(budgetBytes.get(meta.budgetKey), meta.defaultSize ?? "optional")
          : meta.defaultSize ?? "optional";
    return {
      exportKey,
      importPath: importNameForExport(exportKey),
      slug: slugForExport(exportKey),
      dtsPath: target.types,
      stability: meta.stability,
      runtime: meta.runtime,
      role: meta.role,
      budgetLabel,
      summary: meta.summary,
    };
  });

  const errorsFile = readJson<ErrorsFile>("spec/data/errors.json");
  const fixesFile = readJson<Readonly<Record<string, string>>>("spec/data/fixes.json");
  const rulesFile = readJson<RulesFile>("spec/data/rules.json");
  const docsFile = readJson<DocsFile>("spec/data/docs.json");
  const packDocsFile = readJson<PackDocsFile>("spec/data/pack-docs.json");
  const signaturesFile = readJson<SignaturesFile>("spec/data/signatures.json");
  const verbsFile = readJson<VerbsFile>("spec/data/verbs.json");
  const lawsMd = readFileSync(resolve(ROOT, "LAWS.md"), "utf8");

  // Reset generated directory cleanly for determinism.
  rmSync(GENERATED, { recursive: true, force: true });
  mkdirSync(GENERATED, { recursive: true });
  let filesWritten = 0;
  const write = (relPath: string, content: string): void => {
    writePage(relPath, content);
    filesWritten++;
  };

  // Build flat docs lookup for enriching runtime exports on API pages.
  const flatDocs = new Map<string, DocEntry>();
  for (const group of [docsFile.constructors, docsFile.verbs, docsFile.terminals, docsFile.operators, docsFile.builtins, docsFile.helpers]) {
    for (const [k, v] of Object.entries(group)) {
      flatDocs.set(k, v);
    }
  }
  for (const [k, v] of Object.entries(packDocsFile.packs)) {
    flatDocs.set(k, v);
  }

  // ---- 1. Home (`index.md`) -------------------------------------------------
  const readmeQuickstart = /## 5-minute quickstart[\s\S]*?(```ts\n[\s\S]*?```)/.exec(readFileSync(resolve(ROOT, "README.md"), "utf8"))?.[1] ?? "";

  const specimenPrices = tableRef("default", "uk_price_paid", {
    town: t.LowCardinality(t.String),
    type: t.Enum("other", "terraced", "semi-detached", "detached", "flat"),
    date: t.Date,
    price: t.UInt32,
  });
  const specimenChain = specimenPrices
    .filter((r) => [r.date.ge(param("since")), r.type.eq("detached"), r.town.isIn(param.optional("towns"))])
    .groupBy("town")
    .agg((r) => ({ sales: count(), medianPrice: r.price.quantile(0.5) }))
    .sortBy(desc("sales"))
    .limit(10);
  const specimenCompiled = specimenChain.bind({ since: "2024-01-01", towns: undefined }).sql();
  const specimenCausal = specimenChain.checkCausal();

  const specimenTs = [
    `// npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts`,
    `import { connectCatalog } from "./catalog.ts";`,
    ``,
    `const ch = await connectCatalog({ url: "https://play.clickhouse.com" });`,
    `const compiled = ch.db.default.uk_price_paid`,
    `  .filter((r) => [`,
    `    r.date.ge(param("since")),          // Date`,
    `    r.type.eq("detached"),              // Enum8 checked statically`,
    `    r.town.isIn(param.optional("towns")),`,
    `  ])`,
    `  .groupBy("town")`,
    `  .agg((r) => ({`,
    `    sales: count(),`,
    `    medianPrice: r.price.quantile(0.5),`,
    `  }))`,
    `  .sortBy(desc("sales"))`,
    `  .limit(10)`,
    `  .bind({ since: "2024-01-01", towns: undefined })`,
    `  .sql();`,
    `console.log(compiled.format());`,
  ].join("\n");

  const specimenTelemetry = [
    `${surfaceMembers} / ${surfaceMembers} contract members`,
    `${runtimeDeps} runtime deps`,
    `${coreTypicalKb} typical · ${sealedKb} sealed`,
    `${Object.keys(errorsFile.codes).length} error & advisory codes`,
    `ClickHouse ${serverVersionsLabel}`,
  ];

  const specimenPlaygroundCode = [
    `db.default.uk_price_paid`,
    `  .filter((r) => [`,
    `    r.date.ge(param("since")),`,
    `    r.type.eq("detached"),`,
    `    r.town.isIn(param.optional("towns")),`,
    `  ])`,
    `  .groupBy("town")`,
    `  .agg((r) => ({`,
    `    sales: count(),`,
    `    medianPrice: r.price.quantile(0.5),`,
    `  }))`,
    `  .sortBy(desc("sales"))`,
    `  .limit(10)`,
    `  .bind({ since: "2024-01-01", towns: undefined });`,
  ].join("\n");
  const specimenCodeToken = Buffer.from(specimenPlaygroundCode, "utf8").toString("base64url");

  const specimenPayload = {
    eyebrow: "3 lines from ClickHouse schema → One deterministic SELECT",
    tryLabel: "Open in Playground →",
    tryHref: `/play/#code=${specimenCodeToken}`,
    leftLabel: "Auto-hydrated TypeScript chain",
    rightLabel: "compiled.format() ClickHouse SQL",
    tsHtml: tintSpecimenTs(specimenTs),
    sqlHtml: tintSpecimenSql(specimenCompiled.format()),
    guarantees: [
      "Zero-ceremony catalog.ts",
      "L8 parameterized",
      "S25/S26 typed & optional params",
      "EXPLAIN ESTIMATE guarded",
      `checkCausal() ${specimenCausal.ok ? "✓" : "⚠"}`,
      `sealed ${sealedKb}`,
    ],
  };

  const homeEntryRows = subpaths
    .map((sp) => `| [\`${sp.importPath}\`](/api/${sp.slug}) | ${escapeTableCell(sp.role)} | ${sp.runtime} | ${sp.budgetLabel} |`)
    .join("\n");

  write(
    "index.md",
    `---
layout: home
title: chdf — Typed analytics over ClickHouse
hero:
  name: chdf
  text: Typed analytics over ClickHouse
  tagline: Hydrate ClickHouse schemas into one catalog.ts (or slice arrays, CSV, and local files in 1 line) — with compile-time causal checks, formatted SQL, Arrow streaming, and sealed browser bundles.
  actions:
    - theme: brand
      text: 5-Minute Quickstart
      link: /guide/quickstart
    - theme: alt
      text: Open Playground →
      link: /play/
      target: _self
    - theme: alt
      text: API Reference
      link: /api/
telemetry: ${JSON.stringify(specimenTelemetry)}
specimen: ${JSON.stringify(specimenPayload)}
features:
  - title: 3-Line Schema Hydration (catalog.ts)
    details: npx @chdf/chdf pull --module catalog.ts generates types, snapshot, db, and connectCatalog() in one file — with EXPLAIN ESTIMATE scan budgets (E-BUDGET) before reading data parts.
  - title: 1-Line Zero-Schema Data Hydration
    details: "Slice typed rows via toLocal([{ price: 185.5, qty: 10 }]), parse CSV/JSON/Arrow with fromCsv(), or run npx @chdf/chdf query --file trades.csv directly in the terminal."
  - title: Compile-Time Causality & Role Algebra
    details: Catch look-ahead leakage (checkCausal), unproved join fan-out (A-FANOUT), and ratio-averaging bugs (rollup) at compile time instead of shipping plausible wrong numbers.
  - title: Sealed Production & 7 Domain Packs
    details: Freeze reviewed chains into @chdf/chdf/sealed (~${sealedKb} gzipped, zero SQL or compiler), plus optional packs for qf, macro, futures, otel, analytics, genai, and ops.
---

## Entry Points & Bundle Footprint

All \`${surfaceMembers} / ${surfaceMembers}\` contract members ship with zero runtime dependencies across \`${subpaths.length}\` entry points (gzipped sizes pinned in \`BUDGETS.md\`).

| Entry Point | Role | Runtime | Gzipped |
| :-- | :-- | :-- | --: |
${homeEntryRows}

## Install & Run in Seconds

\`\`\`bash
npm install @chdf/chdf
npx @chdf/chdf init --url https://play.clickhouse.com --user play --pull
\`\`\`

${readmeQuickstart}

- Browse all [${subpaths.length} subpath API references](/api/) generated from \`dist/*.d.ts\`
- Explore runnable [Examples & Integration Guides](/examples/) (Node.js, Next.js, Cloudflare Workers, \`chdb\`, Arrow + Python, Grafana, \`dbt\`)
- Explore all [${Object.keys(errorsFile.codes).length} error & advisory codes](/errors/) with stable per-code URLs
- Launch the [Interactive Playground](/chdf/play/){target=_self} directly in your browser (zero install)
`,
  );

  // ---- 2. Guides ------------------------------------------------------------
  write(
    "guide/quickstart.md",
    `# 5-Minute Quickstart

Go from zero to typed ClickHouse query results against the public [ClickHouse Playground](https://play.clickhouse.com) or embedded [chDB](/api/chdb).

## 1. Install \`@chdf/chdf\`

Requires **Node.js 22.18+** (native TypeScript execution supported out of the box) or any modern TypeScript toolchain (\`>= 5.0\` through TypeScript 7 \`tsgo\`).

\`\`\`bash
npm install @chdf/chdf
\`\`\`

## 2. Scaffold or Pull Your Catalog

Use \`chdf init\` to scaffold \`catalog.ts\`, \`chdf.example.ts\`, and \`tsconfig.json\` (when absent; pass \`--pull\` to pull live, or run \`chdf pull --module catalog.ts\` directly):

\`\`\`bash
npx @chdf/chdf init
# Or pull a single self-contained catalog module directly:
npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts
\`\`\`

## 3. Compile Offline & Execute Typed Queries (\`query.ts\`)

${readmeQuickstart}

Run directly with Node 22.18+:

\`\`\`bash
node query.ts
\`\`\`

## 4. Try Local Embedded Analytics (Zero Server)

Install the optional \`chdb\` peer dependency to run ClickHouse queries in-process over local Parquet, CSV, JSON, Arrow, or SQLite files:

\`\`\`bash
npm install chdb
\`\`\`

\`\`\`ts
import { connectLocal } from "@chdf/chdf/chdb";
import { file } from "@chdf/chdf/sources";

const ch = await connectLocal();
try {
  const trades = await file(ch, "./trades.parquet");
  const summary = await trades.groupBy("symbol").agg((r) => ({ n: r.symbol.count() })).collect();
  console.table([...summary.rows()]);
} finally {
  await ch.disconnect();
}
\`\`\`

## CommonJS & ESM

All \`@chdf/chdf\` subpath entry points are shipped as pure ESM modules with zero top-level \`await\` and expose a \`"default"\` export condition alongside \`"import"\` and \`"types"\`.

- **Node.js \`>= 22.18\` CommonJS:** Direct \`require("@chdf/chdf")\`, \`require("@chdf/chdf/sealed")\`, and all other subpath \`require()\` calls work out of the box without \`ERR_REQUIRE_ESM\`.
- **TypeScript CommonJS consumers:** Static \`import\` / \`require("@chdf/chdf")\` typechecks in CJS under TypeScript \`>= 5.8\` (and TypeScript 7.0) with \`moduleResolution: "nodenext"\`. Under TypeScript \`< 5.8\` with \`moduleResolution: "node16"\` / \`"nodenext"\`, or for universal compatibility across all CJS tooling, load entry points dynamically with \`await import("@chdf/chdf")\`.

## Next Steps

- Query [S3, Cloudflare R2, Amazon S3 Tables, and Apache Iceberg](/guide/object-storage-and-iceberg) in place
- Follow the [ClickHouse Cloud & Bitemporal Finance Cookbook](/guide/cloud-bitemporal-cookbook)
- Migrate existing queries with the [Raw SQL & \`@clickhouse/client\` Migration Guide](/guide/migration-from-sql)
- Browse CI-typechecked [Examples & Integration Guides](/examples/) (Next.js App Router, Cloudflare Workers, \`chdb\` Parquet, Arrow + Python, Grafana, \`dbt\`)
- Understand [Core Concepts](/guide/concepts) (Frames, Semantic Layer v2, Causal Checks, Sealed Queries, MV Synthesis)
- Explore the [CLI Reference](/guide/cli) (\`init\`, \`pull\`, \`diff\`, \`check\`, \`seal\`, \`top\`, \`audit\`, \`run\`, \`explain\`, \`head\`, \`describe\`)
- Configure IDE IntelliSense via [IDE & TypeScript 7 Support](/guide/ide)
- Try chains live in the [Interactive Playground](/chdf/play/){target=_self}
`,
  );

  write(
    "guide/concepts.md",
    `# Core Concepts

## 1. Frames & Explicit Execution (\`L1\`)

Every \`Frame\` is immutable and lazy: calling \`.filter()\`, \`.assign()\`, \`.groupBy()\`, or even \`await frame\` performs **zero network requests** (\`L1\`). Execution happens only when you invoke an async terminal (\`.collect()\`, \`.head()\`, \`.show()\`, \`.scalar()\`, \`.stream()\`, \`.toArrow()\`).

- **Offline SQL inspection:** \`.sql()\` is a pure function (\`L15\`) of the plan, catalog snapshot, parameter bindings, capability set, codec, \`now\` timestamp, and compiler version — returning a single deterministic line of ClickHouse SQL alongside typed parameters (\`L8\`).
- **Materialized \`Table\` serialization:** Call \`table.toSerializableRows()\`, \`table.toJson()\`, \`table.toCsv()\`, \`table.toNdjson()\`, \`table.toMarkdown()\`, or \`table.toArrow()\` directly on any \`Table\` without importing \`@chdf/chdf/io\`.
- **In-memory local execution:** Wrap any materialized \`Table\` (from ClickHouse or \`@chdf/chdf/io\`) or plain JS row array with \`toLocal(table, { now? })\` or \`toLocal(rows, schema?, { now? })\` to run \`.c\`/\`.col()\`, \`filter\`, \`qualify\`, \`select\`/\`selectMatching\`, \`drop\`/\`dropMatching\`, \`rename\`/\`renameWith\`, \`assign\`/\`assignEach\`, \`fillNull\`, \`dropNull\`, \`cast\`, \`explode\`, \`unpivot\`, \`sample\`, \`distinct\`, \`distinctValues\`, \`valueCounts\`, \`countBy\`, \`nanToNull\`, \`sortBy\`, \`limit\`/\`limitBy\`/\`topN\`, \`dedup\`, \`last\`, \`withRoles\`, \`roles\`, \`bind\` (\`param()\`/\`param.optional()\`), \`advise\`, \`checkCausal\`, \`info\`, \`values\`, \`describe\`, \`head\` (default \`10\`), \`show\` (default \`20\`), \`one\`, \`maybeOne\`, \`scalar\`, \`exists\`, \`count\`, \`toArrow\`, \`union\`, \`unionByName\`, \`latestBy\`, \`ledger\`, \`expect\` (\`unique\`, \`notNull\`, \`between\`, \`in\`, \`matches\`, \`causal\`), \`agg\` / \`groupBy\` (\`.agg()\`/\`.count()\`/\`.withTotals()\`/\`.withRollup()\`/\`.withCube()\`), \`pivot\`, \`resample().agg()\`, \`quantiles\`, \`topK\`, \`windowFunnel\`, windows (\`over\`, \`shift\`, \`cum\`, \`roll\`) including \`ewm\`, all \`101\` core built-ins, \`Map.at\`, \`relativeTime\` (with explicit \`{ now }\` per \`L10\`), \`join\`/\`leftJoin\`/\`fullJoin\`/\`crossJoin\`/\`semiJoin\`/\`antiJoin\` (\`expect\`/\`validate\`/\`where\`), and \`asofJoin\` with zero network traffic.

## 2. Expressions, Formulas & Parameters

- **Typed accessors:** Column references on \`r\` expose ClickHouse-type-checked methods (\`r.price.mul(r.qty)\`, \`r.date.dt.year()\`, \`r.tags.arr.exists(...)\`, \`r.payload.jsonPath(...)\`).
- **Analytical reductions:** Exact or approximate multi-level \`quantiles([0.5, 0.95, 0.99])\` (returning \`Array(Float64)\`), \`topK(k)\` (returning \`Array(T)\`), and \`windowFunnel(window, ts, ...conditions)\` (or \`{ window, on?, conditions, mode? }\`) work across ClickHouse SQL, formula templates, and \`LocalFrame\`.
- **Formula templates:** Use \`expr\\\`sum(price) / count()\\\`\` and \`where\\\`type = 'detached' and price >= \${minPrice}\\\`\` for concise SQL-like expressions validated by \`@chdf/chdf/ts-plugin\`.
- **Typed & optional parameters (\`S25\`, \`S26\`):** \`param("name")\` inherits the type and closed enum domain of the column it meets. \`param.optional("name")\` drops its enclosing predicate cleanly when omitted (\`undefined\`), while \`null\` is never treated as omission.

## 3. Semantic Layer v2 & Multi-Tenant RLS

Promote shared dimensions, measures, and relations with \`createModel()\`, then query safely with \`summarize()\`, \`rollup()\`, \`validateRequest()\`, \`safeValidateRequest()\`, and \`fromRequest()\`:

- **Ratio-safe \`rollup()\`:** \`ratio\` measures store numerator and denominator roles so re-aggregating computes \`sum(num) / sum(den)\` rather than averaging averages.
- **Row-Level Security (\`requiredFilters\`):** \`RequestPolicy\` enforces non-overridable server-side \`requiredFilters\`, separate \`allowFilterDimensions\` / \`allowGroupDimensions\`, \`requireTimeRange\` / \`maxWindow\`, and complexity caps before compiling SQL.
- **Portable overlays (\`semanticOverlay()\`):** Export TypeScript definitions as \`TableSemanticsOverlay[]\` for \`chdf pull --overlay\` (accepted directly or wrapped in a \`core-chdf-overlay/v1\` envelope).

## 4. Roles, Laws & Proof Ledger (\`L12\`, \`checkCausal\`)

\`chdf\` tracks clock roles (\`eventTime\`, \`knownAt\`, \`recordedAt\`, \`entityKeys\`, \`tieBreakSeq\`), identifier/concordance schemes (\`withRoles({ identifiers, concordance })\`), and measure additivity (\`additive\`, \`nonAdditive\`, \`ratio\`, \`snapshot\`, \`none\`) through every verb (\`L12\`):

- **Role-defaulted ergonomics:** Declared roles automatically fill omitted options — \`latestBy()\` defaults \`key\` from \`entityKeys\` and \`orderBy\` from \`[eventTime, tieBreakSeq]\`, \`resample(every)\` defaults \`on\` from \`eventTime\`, and \`asofJoin(right, opts?)\` defaults \`time\` from \`eventTime\` (or accepts a shared single-string \`time: "ts"\`) and \`tieBreak\` from \`tieBreakSeq\` / \`uniqueOrder\` / \`uniqueKeys\`.
- **Look-ahead & vintage detection:** \`checkCausal()\` and \`.expect(law.causal())\` reject forward shifts (\`shift(-1)\`), forward \`asofJoin\`, post-event \`knownAt\` leakage, and point-in-time \`recordedAt\` violations (\`recordedAsOf\`, \`vintagePolicy\`) unless explicitly overridden with \`allowLookahead\`.
- **Proof & assumption ledger:** \`.expect(law.unique(...))\`, \`law.notNull(...)\`, \`law.between(...)\`, \`law.matches(...)\`, and \`.ledger()\` record static proofs, runtime checks, declared \`CHECK\` domain bounds/patterns, and explicit modeling assumptions (\`A-MODEL-ASSUMPTION\`, \`A-NONCAUSAL\`), enforceable via \`chdf check --require-causal --no-assumptions\`.

## 5. Sealed Queries (\`@chdf/chdf/seal\` & \`@chdf/chdf/sealed\`)

Freeze reviewed queries at build time with \`seal()\` / \`chdf seal\` targeting one or multiple targets (\`targets: ["endpoints", "mv"]\`, plus \`handlers\`, \`views\`, \`direct\`):

- Emits \`sealVersion: "1.0"\` or \`"1.1"\` (when queries carry approximate reductions), optional detached HMAC-SHA256 \`signature\` (\`manifest.sig\`) and \`endpointsSignature\` (\`endpoints.sig\`), or Ed25519 signatures via \`signManifestAsync()\` / \`chdf seal --sign-ed25519-env\`.
- Browser bundles import only [\`@chdf/chdf/sealed\`](/api/sealed) (~${sealedKb} gzipped, zero SQL generator, zero compiler, zero Arrow codec by default), with \`createSealedClient()\` supporting \`verifyKey\` / Ed25519 \`publicKey\` and \`assumeThrowOverflow\` for L6 \`meta.complete\`.
- \`createSealedHandler()\` provides a zero-dependency Web-Fetch gateway with \`authorize()\` tenant parameter injection, built-in \`cors\`, \`cacheableGet\` (\`"buffer"\` capped by \`maxResponseBytes\`, default 16 MiB, or \`"wait"\`), \`maxBodyBytes\` limits, sanitized errors, and HMAC-SHA256 / Ed25519 \`endpoints.sig\` verification.

## 6. Offline Materialized View Synthesis (\`synthesizeMv\`)

\`synthesizeMv()\` in [\`@chdf/chdf/seal\`](/api/seal) (and \`chdf seal --target mv\`) converts aggregation queries and \`createModel().summarize()\` frames into offline ClickHouse DDL:

- \`mv.sql\`: \`CREATE TABLE ... ENGINE = AggregatingMergeTree()\`, \`CREATE MATERIALIZED VIEW ... TO ...\`, and commented backfill \`INSERT INTO ... SELECT\`.
- \`mv-reads.sql\`: L9-normalized \`...Merge()\` queries matching \`Frame.sql()\` semantics (empty \`sum = 0\`, ratio division post-merge, \`ddof\` guards).
- \`mv-catalog.json\`: ready-to-load \`CatalogSnapshot\` for querying the synthesized rollup table in \`chdf\`.
- **View & Refreshable MV lineage:** \`CatalogSnapshot\` captures \`viewKind\` (\`"view" | "materialized" | "refreshable" | "live" | "window"\`), \`viewMeta\`, and \`rmvSourceView\` cadence/source dependencies, surfaced offline via \`frame.info().sources\`.
`,
  );

  // CLI Reference extracted live from `src/cli.ts`
  const cliCommands = ["init", "pull", "diff", "info", "describe", "head", "run", "explain", "top", "audit", "check", "seal", "doctor", "guide"] as const;
  const globalHelp = getCliHelp(["--help"]);
  const cmdSections = cliCommands.map((cmd) => {
    const usage = getCliHelp([cmd, "--help"]);
    return `## \`chdf ${cmd}\`\n\n\`\`\`text\n${usage}\n\`\`\`\n`;
  });
  write(
    "guide/cli.md",
    `# CLI Reference

Run via installed binary \`chdf <command>\` or \`npx @chdf/chdf <command>\`. Output captured directly from \`src/cli.ts\`.

## Global Usage

\`\`\`text
${globalHelp}
\`\`\`

${cmdSections.join("\n")}
`,
  );

  // Laws & Semantic Rules page
  const parsedLawsRows = lawsMd
    .split("\n")
    .filter((l) => /^\| L\d+/.test(l))
    .map((line) => {
      const cells = line.replace(/^\|\s*/, "").replace(/\s*\|\s*$/, "").split(/\s+\|\s+/);
      return { id: cells[0]!, evidence: cells[3]!, check: cells[4]!, due: cells[5]! };
    });
  const lawMetaMap = new Map(parsedLawsRows.map((r) => [r.id, r]));
  const lawRowsMd = rulesFile.laws
    .map((l) => {
      const meta = lawMetaMap.get(l.id);
      return `| \`${l.id}\` | ${escapeTableCell(l.forAll)} | ${escapeTableCell(l.holds)} | ${meta ? escapeTableCell(meta.evidence) : ""} | ${meta ? escapeTableCell(meta.due) : ""} |`;
    })
    .join("\n");
  const ruleRowsMd = rulesFile.rules.map((r) => `| \`${r.id}\` | ${escapeTableCell(r.rule)} |`).join("\n");

  write(
    "guide/laws.md",
    `# Laws & Semantic Rules

Authoritative invariants from [\`LAWS.md\`](https://github.com/DevinRB/chdf/blob/main/LAWS.md) and \`spec/data/rules.json\`.

## Project Laws (\`L1\`–\`L20\`)

| ID | For all … | … it holds that | Evidence | Due |
| :-- | :-- | :-- | :-- | :-- |
${lawRowsMd}

## Semantic Rules (\`S1\`–\`S27\`)

| ID | Rule |
| :-- | :-- |
${ruleRowsMd}
`,
  );

  // Wrapped repository markdown docs
  write("guide/object-storage-and-iceberg.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "docs/object-storage-and-iceberg.md"), "utf8"), "docs/object-storage-and-iceberg.md"));
  write("guide/ide.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "docs/ide.md"), "utf8"), "docs/ide.md"));
  write("guide/semver.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "docs/semver.md"), "utf8"), "docs/semver.md"));
  write("guide/limitations.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "docs/limitations.md"), "utf8"), "docs/limitations.md"));
  write("guide/security.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "SECURITY.md"), "utf8"), "SECURITY.md"));
  write("guide/governance.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "GOVERNANCE.md"), "utf8"), "GOVERNANCE.md"));
  write("guide/changelog.md", adaptRepoMarkdown(readFileSync(resolve(ROOT, "CHANGELOG.md"), "utf8"), "CHANGELOG.md"));

  // ---- 3. TypeScript Program for dist/*.d.ts --------------------------------
  const dtsFiles = [resolve(ROOT, "dist/contracts.d.ts"), ...subpaths.map((s) => resolve(ROOT, s.dtsPath))];
  const program = ts.createProgram(dtsFiles, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const contractsSf = program.getSourceFile(resolve(ROOT, "dist/contracts.d.ts"))!;
  const contractsSym = checker.getSymbolAtLocation(contractsSf)!;
  const contractsExports = new Map<string, ts.Symbol>(checker.getExportsOfModule(contractsSym).map((s) => [s.name, s]));

  const extractedBySlug = new Map<string, ReturnType<typeof extractModuleApi>>();
  for (const sp of subpaths) {
    extractedBySlug.set(
      sp.slug,
      extractModuleApi(resolve(ROOT, sp.dtsPath), program, checker, contractsExports, contractsSf),
    );
  }

  // ---- 4. Domain Packs (`/packs/`) ------------------------------------------
  const packNames = Object.keys(PACK_META);
  const packCountByNs = new Map<string, number>();

  for (const ns of packNames) {
    const meta = PACK_META[ns]!;
    const entries = Object.entries(packDocsFile.packs).filter(([k]) => k.startsWith(`${ns}.`));
    packCountByNs.set(ns, entries.length);

    const apiExtracted = extractedBySlug.get(`packs-${ns}`);
    const apiByMember = new Map<string, ExtractedSymbol>();
    if (apiExtracted) {
      for (const sym of apiExtracted.values) {
        apiByMember.set(sym.name, sym);
      }
    }

    const helperSections = entries
      .map(([qualifiedName, entry]) => {
        const bareName = qualifiedName.slice(ns.length + 1);
        const apiSym = apiByMember.get(bareName);
        const lines: string[] = [`## \`${qualifiedName}\``, ""];
        lines.push(escapeVueProse(entry.summary), "");
        if (apiSym?.jsdoc && !apiSym.jsdoc.includes(entry.summary)) {
          lines.push(escapeVueProse(apiSym.jsdoc), "");
        }
        lines.push(`- **Signature:** \`${qualifiedName}${entry.signature}\``);
        if (apiSym) {
          lines.push("", "```ts", apiSym.code, "```");
        }
        if (entry.example) {
          lines.push("", "**Example:**", "", "```ts", entry.example, "```");
        }
        lines.push("");
        return lines.join("\n");
      })
      .join("\n");

    write(
      `packs/${ns}.md`,
      `# ${meta.title}

\`import { ${ns} } from "${meta.subtitle}";\`

> **Stability:** \`0.x\`-style experimental at \`1.0.0\` (see [SemVer Policy](/guide/semver)).

${meta.intro}

- **Exported helpers (${entries.length}):** ${entries.map(([k]) => `\`${k}\``).join(", ")}
- **Calling modes:** Frame transforms accept either direct calls (\`${ns}.fn(frame, opts)\` or tree-shakable named \`import { fn } from "${meta.subtitle}"\`) or curried \`.pipe()\` (\`frame.pipe(${ns}.fn(opts))\`).
- **Type declarations:** [${meta.subtitle} API Reference](/api/packs-${ns})

\`\`\`ts
import { ${ns} } from "${meta.subtitle}";
import "@chdf/chdf/guide/packs"; // optional: registers ${ns}.* in help() / searchDocs()
\`\`\`

---

${helperSections}
`,
    );
  }

  const packIndexRows = packNames
    .map((ns) => {
      const meta = PACK_META[ns]!;
      const count = packCountByNs.get(ns) ?? 0;
      return `| [\`${meta.subtitle}\`](/packs/${ns}) | ${count} | ${escapeTableCell(meta.intro)} |`;
    })
    .join("\n");

  write(
    "packs/index.md",
    `# Domain Packs

All 7 optional domain analytics packs live under dedicated \`@chdf/chdf/packs/*\` subpaths, adding **0 B** to core \`@chdf/chdf\`.

> **Stability:** Domain packs are classified as \`0.x\`-style experimental at \`1.0.0\` in [SemVer Policy](/guide/semver).

| Package | Helpers | Scope |
| :-- | --: | :-- |
${packIndexRows}

## Dual-Mode Calling (Direct & \`.pipe()\`)

Every single-frame transform across all 7 domain packs (and core \`ts.*\` helpers) supports both **direct** and **curried \`.pipe()\`** calls, with full schema inference on both \`Frame\` and \`LocalFrame\`:

\`\`\`ts
import { qf, drawdown } from "@chdf/chdf/packs/qf";

// Direct call (namespace or tree-shakable named import):
const direct = drawdown(bars, { value: "nav", by: "acct", orderBy: "dt" });

// Curried pipeline call:
const piped = bars.pipe(qf.drawdown({ value: "nav", by: "acct", orderBy: "dt" }));
\`\`\`

## Loading Pack Docs in REPL / CLI

Import [\`@chdf/chdf/guide/packs\`](/api/guide-packs) (or run \`chdf guide\`) to register all ${Object.keys(packDocsFile.packs).length} pack helpers into \`help()\` and \`searchDocs()\`:

\`\`\`ts
import "@chdf/chdf/guide/packs";
import { help, searchDocs } from "@chdf/chdf/guide";

console.log(help("qf.bsGreeks"));
console.log(searchDocs("windowFunnel"));
\`\`\`
`,
  );

  // ---- 5. Generated API Reference (`/api/`) ---------------------------------
  write(
    "api/dsl.md",
    `# Core DSL Quick Reference

Generated from \`spec/data/docs.json\`, \`spec/data/signatures.json\`, and \`spec/data/verbs.json\` (\`v${signaturesFile.version}\`).

## Constructors & Builders

${renderDocTable(docsFile.constructors, signaturesFile.constructors)}

## Frame Verbs

${renderDocTable(docsFile.verbs, signaturesFile.verbs)}

### Role Propagation (\`L12\`)

| Verb | Schema | Order | Clocks | Measures |
| :-- | :-- | :-- | :-- | :-- |
${verbsFile.verbs.map((v) => `| \`${v.name}\` | ${escapeTableCell(v.schema)} | ${escapeTableCell(v.order)} | ${escapeTableCell(v.clocks)} | ${escapeTableCell(v.measures)} |`).join("\n")}

## Execution & Inspection Terminals

${renderDocTable(docsFile.terminals, signaturesFile.terminals)}

## Column & Aggregate Operators

${renderDocTable(docsFile.operators, signaturesFile.operators)}

## Built-in Column Accessors

${renderDocTable(docsFile.builtins)}

## Folded & Subpath Toolkit Helpers

${renderDocTable(docsFile.helpers)}
`,
  );

  for (const sp of subpaths) {
    const api = extractedBySlug.get(sp.slug)!;
    const isPack = sp.exportKey.startsWith("./packs/");
    const packNs = isPack ? sp.exportKey.slice("./packs/".length) : undefined;

    const NAMESPACE_DOC_KEY: Readonly<Record<string, string>> = {
      t: "t.*",
      law: "law.*",
      build: "build.*",
      fn: "fn.* / aggFn.*",
      aggFn: "fn.* / aggFn.*",
    };

    const lookupDocForSymbol = (symName: string): DocEntry | undefined => {
      if (packNs) {
        return flatDocs.get(`${packNs}.${symName}`) ?? flatDocs.get(symName);
      }
      if (sp.slug === "chdf") {
        return flatDocs.get(symName) ?? (NAMESPACE_DOC_KEY[symName] ? flatDocs.get(NAMESPACE_DOC_KEY[symName]!) : undefined);
      }
      return flatDocs.get(symName);
    };

    const parts: string[] = [
      `# \`${sp.importPath}\``,
      "",
      `> **Stability:** ${sp.stability} ([SemVer Policy](/guide/semver)) · **Runtime:** ${sp.runtime} · **Source:** \`${sp.dtsPath}\``,
      "",
      escapeVueProse(sp.summary),
      "",
    ];

    if (packNs) {
      parts.push(`See also the [\`${PACK_META[packNs]!.title}\` Guide](/packs/${packNs}) with domain examples.`, "");
    }

    parts.push(
      `Summary: **${api.values.length}** runtime exports · **${api.interfaces.length}** interfaces · **${api.types.length}** type aliases.`,
      "",
    );

    if (api.values.length > 0) {
      parts.push("## Runtime Exports", "");
      for (const sym of api.values) {
        parts.push(renderSymbolSection(sym, lookupDocForSymbol(sym.name)));
      }
    }
    if (api.interfaces.length > 0) {
      parts.push("## Interfaces", "");
      for (const sym of api.interfaces) {
        parts.push(renderSymbolSection(sym));
      }
    }
    if (api.types.length > 0) {
      parts.push("## Type Aliases", "");
      for (const sym of api.types) {
        parts.push(renderSymbolSection(sym));
      }
    }

    write(`api/${sp.slug}.md`, parts.join("\n"));
  }

  const subpathTableRows = subpaths
    .map((sp) => {
      const api = extractedBySlug.get(sp.slug)!;
      const total = api.values.length + api.interfaces.length + api.types.length;
      return `| [\`${sp.importPath}\`](/api/${sp.slug}) | ${sp.stability} | ${sp.runtime} | ${total} | \`${sp.dtsPath}\` |`;
    })
    .join("\n");

  write(
    "api/index.md",
    `# API Reference

Generated directly from built TypeScript declarations (\`dist/*.d.ts\`) and \`package.json\` exports (**${subpaths.length}** entry points, \`@chdf/chdf@${pkg.version}\`).

- Also browse the [Core DSL Quick Reference](/api/dsl) (every verb, operator, built-in, and terminal with plain-English summaries).

| Entry Point | Stability (1.0) | Runtime | Exported Symbols | Declarations |
| :-- | :-- | :-- | --: | :-- |
${subpathTableRows}

## Loading in CommonJS

On Node.js \`>= 22.18\`, every subpath entry point can be loaded directly via \`require("@chdf/chdf")\` / \`require("@chdf/chdf/sealed")\` (all ESM bundles contain zero top-level \`await\` and export a \`"default"\` condition). For TypeScript \`< 5.8\` with \`moduleResolution: "node16"\` / \`"nodenext"\` or older runtimes, use \`await import("@chdf/chdf")\`.
`,
  );

  // ---- 6. Stable Per-Error-Code Pages (`/errors/` + `/errors/<CODE>`) -------
  const allCodes = Object.entries(errorsFile.codes);
  for (const [code, entry] of allCodes) {
    if (fixesFile[code] !== entry.fix) {
      throw new Error(`fixes.json mismatch for ${code}`);
    }
  }
  const errorEntries = allCodes.filter(([c]) => c.startsWith("E-"));
  const advisoryEntries = allCodes.filter(([c]) => c.startsWith("A-"));

  for (const [code, entry] of allCodes) {
    const isError = code.startsWith("E-");
    const kindLabel = isError ? "Error Code" : "Advisory Code";
    const behaviorNote = isError
      ? `Throws \`ChdfError\` with \`err.code === "${code}"\`, \`err.message\`, \`err.suggestion\`, and optional structured metadata (\`verb\`, \`path\`, \`expression\`, \`server\`, \`httpStatus\`, \`retryable\`, \`estimate\`).`
      : `Non-fatal diagnostic emitted in \`frame.advise()\`, \`CompiledQuery.checks\`, \`chdf check\`, and \`chdf seal\`. Pass \`--fail-on-advisory\` in CI to promote advisories to failures.`;

    const relatedRules = [...new Set([...(entry.when.match(/\b(?:[LS]\d+)\b/g) ?? [])])];
    const relatedSection =
      relatedRules.length > 0
        ? `\n## Related Laws & Rules\n\n${relatedRules.map((id) => `- [\`${id}\`](/guide/laws)`).join("\n")}\n`
        : "";

    write(
      `errors/${code}.md`,
      `# \`${code}\`

> **Kind:** ${kindLabel} · **Stable URL:** \`https://devinrb.github.io/chdf/errors/${code}\`

## Trigger Condition

${escapeVueProse(entry.when)}

## Recommended Fix

${escapeVueProse(fixesFile[code]!)}

## Diagnostics & Handling

${behaviorNote}
${relatedSection}
---

- [All Error & Advisory Codes](/errors/)
`,
    );
  }

  write(
    "errors/index.md",
    `# Error & Advisory Codes

Every \`ErrorCode\` (\`E-*\`) and \`AdvisoryCode\` (\`A-*\`) in \`spec/data/errors.json\` has a dedicated, stable documentation URL at \`https://devinrb.github.io/chdf/errors/<CODE>\`.

- **Error codes (\`${errorEntries.length}\`):** Stop compilation or execution by raising \`ChdfError\`.
- **Advisory codes (\`${advisoryEntries.length}\`):** Non-fatal warnings surfaced via \`frame.advise()\`, \`sql().checks\`, \`chdf check\`, and \`chdf seal\`.

## Errors (\`E-*\`)

| Code | Triggered When | Recommended Fix |
| :-- | :-- | :-- |
${errorEntries.map(([code, e]) => `| [\`${code}\`](/errors/${code}) | ${escapeTableCell(e.when)} | ${escapeTableCell(e.fix)} |`).join("\n")}

## Advisories (\`A-*\`)

| Code | Triggered When | Recommended Fix |
| :-- | :-- | :-- |
${advisoryEntries.map(([code, e]) => `| [\`${code}\`](/errors/${code}) | ${escapeTableCell(e.when)} | ${escapeTableCell(e.fix)} |`).join("\n")}
`,
  );

  // ---- 7. Examples & Integrations -----------------------------------------
  const readExample = (rel: string): string => readFileSync(resolve(ROOT, "examples", rel), "utf8").trimEnd();
  write(
    "examples/index.md",
    adaptRepoMarkdown(readExample("README.md"), "examples/README.md"),
  );

  write(
    "examples/node-quickstart.md",
    `# Node.js Quickstart (\`play.clickhouse.com\`)

Typed query compilation against offline \`catalog.json\` + \`catalog.d.ts\` and live execution against [ClickHouse Playground](https://play.clickhouse.com).

## \`examples/node-quickstart/index.ts\`

\`\`\`ts
${readExample("node-quickstart/index.ts")}
\`\`\`

- Generate \`catalog.json\` (+ default \`catalog.d.ts\`) or a single-file \`catalog.ts\` via \`npx @chdf/chdf pull --out catalog.json\`, \`npx @chdf/chdf pull --module catalog.ts\`, or \`npx @chdf/chdf init\`.
- Source directory: [\`examples/node-quickstart/\`](https://github.com/DevinRB/chdf/tree/main/examples/node-quickstart).
`,
  );

  write(
    "examples/nextjs-sealed-gateway.md",
    `# Next.js App Router Sealed Gateway

Deploy a compiler-free, non-spoofable multi-tenant ClickHouse gateway in Next.js App Router (\`@chdf/chdf/seal\` at build time, \`@chdf/chdf/sealed\` at runtime).

## 1. Build-Time Seal Script (\`seal.ts\`)

\`\`\`ts
${readExample("nextjs-sealed-gateway/seal.ts")}
\`\`\`

## 2. Next.js Route Handler (\`route.ts\`)

\`\`\`ts
${readExample("nextjs-sealed-gateway/route.ts")}
\`\`\`

## 3. Browser / Client Caller (\`client.ts\`)

\`\`\`ts
${readExample("nextjs-sealed-gateway/client.ts")}
\`\`\`

- Source directory: [\`examples/nextjs-sealed-gateway/\`](https://github.com/DevinRB/chdf/tree/main/examples/nextjs-sealed-gateway).
`,
  );

  write(
    "examples/cloudflare-worker.md",
    `# Cloudflare Worker Sealed Gateway

Host \`createSealedHandler()\` on Cloudflare Workers using only \`@chdf/chdf/sealed\` — zero SQL compiler, zero Arrow codec, zero Node.js polyfills.

## \`examples/cloudflare-worker/worker.ts\`

\`\`\`ts
${readExample("cloudflare-worker/worker.ts")}
\`\`\`

## \`examples/cloudflare-worker/wrangler.toml\`

\`\`\`toml
${readExample("cloudflare-worker/wrangler.toml")}
\`\`\`

- Source directory: [\`examples/cloudflare-worker/\`](https://github.com/DevinRB/chdf/tree/main/examples/cloudflare-worker).
`,
  );

  write(
    "examples/chdb-parquet.md",
    `# Embedded \`chdb\` over Local Parquet

Run ClickHouse queries in-process over local Parquet files with \`@chdf/chdf/chdb\` and \`@chdf/chdf/sources\`.

## \`examples/chdb-parquet/index.ts\`

\`\`\`ts
${readExample("chdb-parquet/index.ts")}
\`\`\`

- Source directory: [\`examples/chdb-parquet/\`](https://github.com/DevinRB/chdf/tree/main/examples/chdb-parquet).
`,
  );

  write(
    "examples/arrow-python.md",
    `# Apache Arrow IPC to Python (\`pyarrow\` / \`polars\` / \`pandas\`)

Export any materialized \`chdf\` \`Table\` via \`table.toArrow()\` (Arrow IPC Stream) and load it zero-copy in Python.

## 1. TypeScript Arrow Export (\`export-arrow.ts\`)

\`\`\`ts
${readExample("arrow-python/export-arrow.ts")}
\`\`\`

## 2. Python Consumer (\`analyze.py\`)

\`\`\`python
${readExample("arrow-python/analyze.py")}
\`\`\`

- Source directory: [\`examples/arrow-python/\`](https://github.com/DevinRB/chdf/tree/main/examples/arrow-python).
`,
  );

  write(
    "examples/grafana-and-dbt.md",
    `${adaptRepoMarkdown(readExample("grafana-and-dbt/README.md"), "examples/grafana-and-dbt/README.md")}

## Grafana JSON Route Adapter (\`grafana-proxy.ts\`)

\`\`\`ts
${readExample("grafana-and-dbt/grafana-proxy.ts")}
\`\`\`

## Grafana Infinity Query Template (\`grafana-infinity-query.json\`)

\`\`\`json
${readExample("grafana-and-dbt/grafana-infinity-query.json")}
\`\`\`

## \`dbt\` Materialized View Synthesis & Ratio-Safe Rollup (\`mv-synthesis.ts\`)

\`\`\`ts
${readExample("grafana-and-dbt/mv-synthesis.ts")}
\`\`\`
`,
  );

  write(
    "examples/object-storage.md",
    `# S3, Cloudflare R2, Amazon S3 Tables & Iceberg

Offline runnable examples using \`@chdf/chdf/sources\` — every file compiles SQL via \`.sql()\` with zero cloud credentials required and is typechecked in CI.

See the full guide: [Connecting to S3, Cloudflare R2, S3 Tables, and Iceberg](/guide/object-storage-and-iceberg).

## Amazon S3 Parquet (Hive Partitioning & Virtual Columns)

[Open in Playground](/chdf/play/#lesson=s3-parquet-hive){target=_self}

\`\`\`ts
${readExample("object-storage/s3-parquet.ts")}
\`\`\`

## Cloudflare R2 Parquet

[Open in Playground](/chdf/play/#lesson=r2-parquet){target=_self}

\`\`\`ts
${readExample("object-storage/r2-parquet.ts")}
\`\`\`

## Amazon S3 Tables (\`DataLakeCatalog\`)

\`\`\`ts
${readExample("object-storage/s3-tables.ts")}
\`\`\`

## Apache Iceberg on S3 (Time Travel)

[Open in Playground](/chdf/play/#lesson=iceberg-s3-timetravel){target=_self}

\`\`\`ts
${readExample("object-storage/iceberg-s3-timetravel.ts")}
\`\`\`
`,
  );

  // ---- 7b. Cookbooks (#540) -------------------------------------------------
  write(
    "guide/cloud-bitemporal-cookbook.md",
    `# ClickHouse Cloud & Bitemporal Finance Cookbook

End-to-end patterns for ClickHouse Cloud observability, dual-clock bitemporal finance, calendar boundaries, and branded identifier safety — all compiled to single, setting-independent SQL.

[Open the interactive Bitemporal Finance Showcase in the Playground](/chdf/play/#lesson=bitemporal-finance-showcase){target=_self}

## 1. Dual-Clock Bitemporal Ledger (\`recordedAt\` + \`vintagePolicy\`)

Declare both \`eventTime\` and \`recordedAt\` roles on your table so \`chdf\` tracks point-in-time causality and lets you audit restatements cleanly:

\`\`\`ts
import { law, tableRef, t } from "@chdf/chdf";

const Cusip = t.Brand("CUSIP");

const positions = tableRef("finance", "positions", {
  cusip: Cusip,
  desk: t.String,
  effective_date: t.Date,
  recorded_at: t.DateTime64(3, "UTC"),
  notional: t.Decimal(18, 2),
  coupon_bps: t.Float64,
}).withRoles({
  eventTime: "effective_date",
  recordedAt: { column: "recorded_at" },
});

const q = positions
  .expect(law.between("coupon_bps", 0, 2500), { check: true })
  .expect(law.in("desk", ["RATES", "CREDIT", "MACRO"]), { check: true })
  .assign((r) => ({
    month_end: r.effective_date.lastDayOfMonth(),
    next_quarter: r.effective_date.addMonths(3),
    quarter_start: r.effective_date.startOfQuarter(),
    bounded_coupon: r.coupon_bps.clamp(0, 2500),
  }))
  .groupBy(["desk", "month_end"])
  .agg((r) => ({
    latest_notional: r.notional.argMax(r.recorded_at.asc(), r.bounded_coupon.desc()),
    earliest_notional: r.notional.argMin(r.recorded_at),
    total_notional: r.notional.sum(),
    names: r.cusip.nunique(),
  }));
\`\`\`

When joining across branded identifier schemes (for example \`CUSIP\` vs \`ISIN\`), mark the mapping table with \`.withRoles({ concordance: true })\` so \`chdf\` verifies the identifier bridge explicitly rather than silently mixing schemes (or call \`r.cusip.unbrand()\` when deliberately crossing schemes).

## 2. Macro Vintages (\`macro.vintageAsOf\`)

Use \`@chdf/chdf/packs/macro\` to align macro releases to a base series with point-in-time \`publishedAt\` and \`recordedAt\` guards (zero look-ahead bias):

\`\`\`ts
import { macro } from "@chdf/chdf/packs/macro";

const asOfSnapshot = macro.vintageAsOf(positions, releasesFrame, {
  by: "series_id",
  asOf: "effective_date",
  publishedAt: "published_at",
  periodDate: "obs_date",
  recordedAt: "recorded_at",
  vintagePolicy: "strict",
});
\`\`\`

## 3. ClickHouse Cloud Observability & Refreshable Views (\`@chdf/chdf/packs/ops\`)

Inspect ClickHouse Cloud query budgets, scan ratios, and Refreshable Materialized View health directly from \`system.query_log\` and \`system.view_refreshes\` (and inspect pulled View/RMV lineage metadata via \`frame.info()\`, including \`rmvSourceView\`):

\`\`\`ts
import { ops } from "@chdf/chdf/packs/ops";

// Direct or curried .pipe() calling both work with full type inference:
const summary = ops.queryLogSummary(conn.db.system.query_log, { window: "1h", initialOnly: true });
const rmvHealth = conn.db.system.view_refreshes.pipe(
  ops.refreshableViewHealth({ onlyUnhealthy: false }),
);
\`\`\`

All \`ops\` recipes respect \`readonly = 1\` ClickHouse Cloud roles automatically via capability probing.
`,
  );

  write(
    "guide/migration-from-sql.md",
    `# Migrating from Raw SQL & \`@clickhouse/client\`

A side-by-side guide for moving existing \`@clickhouse/client\` queries into \`@chdf/chdf\` without changing your ClickHouse cluster or schema.

[Try live TypeScript chains in the Interactive Playground](/chdf/play/){target=_self}

## 1. \`JSONEachRow\` String Queries → Typed \`RowBinary\` / \`ArrowStream\`

**Before (\`@clickhouse/client\`):**

\`\`\`ts
const rs = await client.query({
  query: \`SELECT town, avg(price) AS avg_price FROM uk_price_paid WHERE town = '\${town}' GROUP BY town\`,
  format: "JSONEachRow",
});
const rows = await rs.json(); // untyped any[], vulnerable to SQL injection
\`\`\`

**After (\`@chdf/chdf\`):**

\`\`\`ts
import { param, t } from "@chdf/chdf";

const townParam = param("town", t.String);
const q = conn.db.default.uk_price_paid
  .filter((r) => r.town.eq(townParam))
  .groupBy("town")
  .agg((r) => ({ avg_price: r.price.mean() }));

// Typed rows, zero string interpolation (L8), RowBinary / ArrowStream wire transport
const table = await q.bind({ town: "LONDON" }).collect();
\`\`\`

## 2. Manual \`argMax\` / \`ASOF JOIN\` Deduplication → \`latestBy()\` & \`asofJoin()\`

- Replace hand-written \`argMax(price, ts)\` + \`GROUP BY symbol\` boilerplate with \`.latestBy({ key: "symbol", orderBy: "ts" })\` (or zero-arg \`.latestBy()\` when \`entityKeys\` and \`eventTime\` roles are declared) or \`.agg((r) => ({ last: r.price.argMax(r.ts) }))\`.
- Replace \`ASOF JOIN\` queries with \`.asofJoin(quotes, { on: "symbol", time: "ts", direction: "backward", tieBreak: "seq" })\` (or omit \`time\` / \`tieBreak\` when \`eventTime\` and \`tieBreakSeq\` / \`uniqueOrder\` / \`uniqueKeys\` roles are declared) — \`chdf\` automatically enforces nullability, guards against \`join_use_nulls = 0\` silent defaults (S8), and tracks causal roles.

## 3. Post-Query JavaScript Loops → Push-Down Expressions & \`toLocal()\`

- Replace \`.map()\` / \`.filter()\` loops on fetched rows with \`.assign(...)\`, \`.filter(...)\`, \`.qualify(...)\`, and \`.dedup(...)\` so ClickHouse executes them in vectorized C++ before sending bytes over the wire.
- For small in-memory DataFrames or unit tests without a ClickHouse server, pass plain JS row arrays directly to \`toLocal(rows, schema?, { now? })\` (or pass a fetched \`Table\` / \`fromRows(...)\` to \`toLocal(table)\`) and run the exact same chain idioms in memory.

## 4. Production Endpoints → \`seal()\`

Instead of exposing ad-hoc SQL builders in an API route, seal your named queries at build time with \`seal({ topTowns: q }, { target: "handlers" })\` (or \`target: "endpoints"\`) and execute them through \`@chdf/chdf/sealed\` with zero compiler bundle weight at runtime.
`,
  );

  // ---- 8. Sidebar JSON ----------------------------------------------------
  const sidebar = [
    {
      text: "Guide",
      items: [
        { text: "5-Minute Quickstart", link: "/guide/quickstart" },
        { text: "Object Storage & Iceberg", link: "/guide/object-storage-and-iceberg" },
        { text: "Cloud & Bitemporal Cookbook", link: "/guide/cloud-bitemporal-cookbook" },
        { text: "Migrating from Raw SQL", link: "/guide/migration-from-sql" },
        { text: "Core Concepts", link: "/guide/concepts" },
        { text: "CLI Reference", link: "/guide/cli" },
        { text: "Laws & Semantic Rules", link: "/guide/laws" },
        { text: "IDE & TypeScript 7", link: "/guide/ide" },
        { text: "SemVer & Deprecation", link: "/guide/semver" },
        { text: "Known Limitations", link: "/guide/limitations" },
        { text: "Security Policy", link: "/guide/security" },
        { text: "Governance", link: "/guide/governance" },
        { text: "Changelog", link: "/guide/changelog" },
      ],
    },
    {
      text: "Examples & Integrations",
      collapsed: false,
      items: [
        { text: "Overview", link: "/examples/" },
        { text: "Node.js Quickstart", link: "/examples/node-quickstart" },
        { text: "S3, R2, S3 Tables & Iceberg", link: "/examples/object-storage" },
        { text: "Next.js Sealed Gateway", link: "/examples/nextjs-sealed-gateway" },
        { text: "Cloudflare Worker", link: "/examples/cloudflare-worker" },
        { text: "Embedded chDB & Parquet", link: "/examples/chdb-parquet" },
        { text: "Arrow IPC to Python", link: "/examples/arrow-python" },
        { text: "Grafana & dbt", link: "/examples/grafana-and-dbt" },
      ],
    },
    {
      text: "Domain Packs",
      collapsed: false,
      items: [
        { text: "Overview", link: "/packs/" },
        ...packNames.map((ns) => ({ text: PACK_META[ns]!.title, link: `/packs/${ns}` })),
      ],
    },
    {
      text: "API Reference",
      collapsed: false,
      items: [
        { text: `Overview (${subpaths.length} Subpaths)`, link: "/api/" },
        { text: "Core DSL Quick Reference", link: "/api/dsl" },
        ...subpaths.map((sp) => ({ text: sp.importPath, link: `/api/${sp.slug}` })),
      ],
    },
    {
      text: "Error & Advisory Codes",
      collapsed: true,
      items: [
        { text: "All Codes", link: "/errors/" },
        {
          text: `Errors (${errorEntries.length})`,
          collapsed: true,
          items: errorEntries.map(([code]) => ({ text: code, link: `/errors/${code}` })),
        },
        {
          text: `Advisories (${advisoryEntries.length})`,
          collapsed: true,
          items: advisoryEntries.map(([code]) => ({ text: code, link: `/errors/${code}` })),
        },
      ],
    },
  ];
  writePage("sidebar.json", JSON.stringify(sidebar, null, 2));

  return {
    subpaths,
    errorCodes: allCodes.map(([code]) => code),
    packNames,
    filesWritten,
  };
}

if (import.meta.main) {
  const t0 = performance.now();
  const res = await generateDocs();
  console.log(
    `Generated ${res.filesWritten} docs files (${res.subpaths.length} API subpaths, ${res.packNames.length} packs, ${res.errorCodes.length} error/advisory pages) in ${Math.round(performance.now() - t0)} ms.`,
  );
}
