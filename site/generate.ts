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
import { registerPackDocs } from "../src/guide-packs.ts";
import { getPackDocs, setPackDocs } from "../src/guide-registry.ts";
import { guide } from "../src/guide.ts";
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
      "RED metrics, latency quantiles, slow/error span queries, SLO error budgets & Apdex, trace summaries, service dependency call graphs, trace-correlated logs, cumulative `counterRate`, and `histogramQuantiles` over ClickHouse OpenTelemetry schemas.",
  },
  analytics: {
    title: "Product & Event Analytics (analytics)",
    subtitle: "@chdf/chdf/packs/analytics",
    intro:
      "Multi-step windowFunnel conversion funnels, N-period cohort retention matrices, causal inactivity-gap sessionization, DAU/WAU/MAU stickiness ratios, marketing attribution, two-sample proportion / Welch t-test A/B analysis, `userPaths`, and `cohortLtv`.",
  },
  genai: {
    title: "GenAI & LLM Telemetry (genai)",
    subtitle: "@chdf/chdf/packs/genai",
    intro:
      "OTel GenAI SpanAttributes extraction, token usage & cache-hit ratios, causal backward-asofJoin pricing/cost attribution, TTFT/TPS latency metrics, evaluation score summaries, agent trace tree rollups, `retrievalMetrics`, and `conversationSummary`.",
  },
  ops: {
    title: "ClickHouse Operational Diagnostics (ops)",
    subtitle: "@chdf/chdf/packs/ops",
    intro:
      "Operational health and query diagnostics over system.query_log, system.parts, system.columns, system.mutations, system.merges, system.replicas (`replicaHealth`), disk caches (`diskCacheHealth`), and dictionaries (`dictionaryHealth`) — also powering `chdf top` and `chdf audit`.",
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
      "Core typed query DSL (`Frame`, `Expr`, `Agg`, `.after(cursor)`, `encodeCursor`/`decodeCursor`), SQL compiler (`compiled.format()`), `connect()` (with `.insert()` & `.exec()`), `ArrowStream` + LZ4/Zstd codec, Semantic Layer v2 (`createModel`, `summarize`, `rollup`, `fromRequest`), `toLocal`, `toSource`/`parseSource`, `ts`, `exact`, and causal/role verification.",
  },
  "./sealed": {
    stability: "Stable",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Compiler-free sealed client, cursors & JSON/NDJSON Web-Fetch gateway",
    budgetKey: "sealed.gzip",
    summary:
      "Compiler-free, Arrow-free, Node-free runtime for verified `1.0` / `1.1` (and migrated `0.5`) manifests, HMAC-SHA256 / Ed25519 signature checks (`verifyKey` / `publicKey`), lossless `encodeCursor`/`decodeCursor`, incremental `RowBinary` `SealedClient.stream()`, and zero-dependency Web-Fetch server gateway (`createSealedHandler` with JSON/NDJSON REST negotiation, `cors`, `cacheableGet`, `maxResponseBytes`).",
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
    role: "Build-time sealing, Incremental/Refreshable MVs & Backfills",
    defaultSize: "build-time",
    summary:
      "Build-time sealing (`seal`, `pruneHashes`, `sealedTypesOf`) emitting `1.0` / `1.1` manifests, single or multi-target (`targets`) artifacts (`handlers`, `endpoints`, `views`, `direct`, `mv`), and detached `signature` / `endpointsSignature`, plus offline incremental `AggregatingMergeTree` & Refreshable `MergeTree` MV synthesis (`synthesizeMv`) and partition-chunked backfill plans (`synthesizeBackfill`).",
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
    role: "RED metrics, latency quantiles, SLO budgets, counterRate & histograms",
    budgetKey: "packs.otel.gzip",
    summary: PACK_META.otel!.intro,
  },
  "./packs/analytics": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "windowFunnel, cohort retention, sessionize, DAU/MAU, userPaths & cohortLtv",
    budgetKey: "packs.analytics.gzip",
    summary: PACK_META.analytics!.intro,
  },
  "./packs/genai": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "GenAI span attrs, token usage, cost, TTFT/TPS, retrieval & conversations",
    budgetKey: "packs.genai.gzip",
    summary: PACK_META.genai!.intro,
  },
  "./packs/ops": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "Diagnostics over query_log, parts, mutations, replicas, caches & dicts",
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
    summary: "Embedded in-process ClickHouse transport (`createChdbTransport`, `connectLocal` with `.loadTable()`, `.seedCatalog()`, `.file()`, `.s3()`, `.sqlite()`, `.insert()`, `.exec()`, `.refresh()`) via optional peer dependency `chdb` for zero-server local analytics.",
  },
  "./sources": {
    stability: "Experimental",
    runtime: "Node 22.18+, Browsers, Edge",
    role: "L8-safe file, url, s3, sqlite, iceberg, fromDdl & fromStandardSchema",
    defaultSize: "optional subpath",
    summary: "L8-safe, schema-discovering external file, object-storage, and federated database builders (`file`, `url`, `s3`, `r2`, `s3Tables`, `catalogTable`, `icebergS3`, `sqlite`, `postgres`, `mysql`, `iceberg`, `deltaLake`, `*Expr`, `openSource`, `describeSource`, `snapshotFromSource`), plus offline schema hydration (`fromDdl`, `fromStandardSchema`, `moduleOf`, `typesOf`, `typesDirOf`).",
  },
  "./io": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Pure synchronous CSV, TSV, JSON, NDJSON, Arrow & JSON Schema I/O",
    defaultSize: "optional subpath",
    summary: "Pure synchronous (`L10`) client-side Table I/O (`fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`, `fromRows`, `fromArrow`, `toCsv`, `toTsv`, `toJson`, `toNdjson`, `toMarkdown`, `toSerializableRows`, `toJsonSchema`) with static type inference for `toLocal()`, lossless export, and JSON Schema emission.",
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
  "./parquet": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Zero-dependency Parquet reader/writer + HTTP Range pruning",
    defaultSize: "optional (~63 kB gz)",
    summary: "Pure-JS Parquet reader and writer (`readParquet`, `readParquetMetadata`, `parquetToLocal`, `writeParquet`) supporting HTTP Range pruning with `HEAD` 403 fallback, Web `DecompressionStream(\"gzip\")` async pass, LZ4/Zstd via shared codec, and zero runtime dependencies.",
  },
  "./mosaic": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Mosaic hybrid pre-agg connector, URL state & zero-CDN Explore UI",
    defaultSize: "optional subpath",
    summary: "Zero-dependency structural `@uwdata/mosaic-core` connector and hybrid pre-aggregated cube (`createHybridPreaggConnector`, honoring `Measure.kind`), pure URL state serialization (`requestToSearchParams`, `searchParamsToRequest`), and zero-CDN CSP-safe Tufte-slate Explore UI handler (`createExploreHandler`).",
  },
  "./ossie": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Bidirectional Apache Ossie / OSI semantic model converter",
    defaultSize: "optional subpath",
    summary: "Zero-dependency, pure synchronous bidirectional Apache Ossie / Open Semantic Interchange (`fromOssie`, `toOssie`) converter mapping datasets, dimensions, time dimensions, measure roles, relationships, and metadata.",
  },
  "./contracts": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "ODCS v3.2 data contracts & single-SELECT vectorized checks",
    defaultSize: "optional subpath",
    summary: "Zero-dependency Open Data Contract Standard v3.2 converter (`fromOdcs`, `toOdcs`) and single-`SELECT` vectorized data checks (`compileDataChecks`, `runDataChecks`: null-rate, uniqueness, range, regex, `quantileTDigest`, `welchTTest`, `mannWhitneyUTest`).",
  },
  "./audience": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Provenance-linked HTML reports & <chdf-explore> Web Component",
    defaultSize: "optional subpath",
    summary: "Zero-dependency audience views (`defineAudienceView`, `renderAudienceHtml`) emitting zero-CDN, CSP-strict Tufte-slate HTML with clickable provenance drawers, plus SSR-safe `<chdf-explore>` Shadow-DOM Custom Element (`defineChdfExploreElement`).",
  },
  "./lake": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Pure-JS Apache Iceberg v1–v3 reader & adaptive ClickHouse escalation",
    defaultSize: "optional subpath",
    summary: "Pure-JS edge/browser Apache Iceberg v1–v3 engine (`openIcebergTable`, `adaptiveExecute`) over HTTP Range with REST catalog + WebCrypto SigV4 auth, time travel, manifest/partition/row-group pruning, and transparent ClickHouse `icebergS3()`/`s3Tables()` escalation.",
  },
  "./receipt": {
    stability: "Experimental",
    runtime: "Browsers, Edge, Node 22.18+",
    role: "Cryptographic analytical receipts & hash-chained audit ledger",
    defaultSize: "optional subpath",
    summary: "Pure-TS, zero-dependency cryptographic analytical receipts (`createReceipt`, `verifyReceipt`, `verifyReceiptChain`, `createReceiptLedger`, WebCrypto Ed25519 async variants, and canonical JSON hashing) paired with opt-in MCP audit receipts (`chdf://receipts/chain`) and `chdf verify-receipt`.",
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
  "examples/mcp-analytics-agent": "/examples/mcp-analytics-agent",
  "examples/mcp-analytics-agent/README.md": "/examples/mcp-analytics-agent",
  "examples/ddl-and-writes": "/examples/ddl-and-writes",
  "examples/ddl-and-writes/README.md": "/examples/ddl-and-writes",
  "examples/react-sealed-cursors": "/examples/react-sealed-cursors",
  "examples/react-sealed-cursors/README.md": "/examples/react-sealed-cursors",
  "examples/edge-lakehouse-parquet": "/examples/edge-lakehouse-parquet",
  "examples/edge-lakehouse-parquet/README.md": "/examples/edge-lakehouse-parquet",
  "examples/audience-and-mcp-apps": "/examples/audience-and-mcp-apps",
  "examples/audience-and-mcp-apps/README.md": "/examples/audience-and-mcp-apps",
  "examples/receipts-and-incremental": "/examples/receipts-and-incremental",
  "examples/receipts-and-incremental/README.md": "/examples/receipts-and-incremental",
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
  const coreTypicalKb = formatKb(budgetBytes.get("core.typical.gzip"), "324.2 kB");
  const coreFullKb = formatKb(budgetBytes.get("core.gzip"), "498.5 kB");
  const sealedKb = formatKb(budgetBytes.get("sealed.gzip"), "57.5 kB");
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
- Read the [Narrative Guides](/guide/concepts) covering [Auto-Hydration](/guide/auto-hydration), [Guardrailed AI & MCP Apps](/guide/mcp-and-ai), [Writes & Refreshable MVs](/guide/writes-and-materialized-views), [Schema-as-Code DDL](/guide/ddl-and-migrations), [Sealed REST, Streaming & React](/guide/sealed-rest-streaming-react), and [Lakehouse, Contracts & Audience Views](/guide/lakehouse-and-audience)
- Explore runnable [Examples & Integration Guides](/examples/) (Node.js, MCP Agents, DDL & Writes, React Sealed Cursors, Next.js, Cloudflare Workers, \`chdb\`, Arrow + Python, Grafana, \`dbt\`, Edge Lakehouse & Parquet, Audience Views & MCP Apps)
- Explore all [${Object.keys(errorsFile.codes).length} error & advisory codes](/errors/) with stable per-code URLs
- Give AI coding agents a concise index via [\`llms.txt\`](/chdf/llms.txt){target=_self} or the complete single-read reference [\`llms-full.txt\`](/chdf/llms-full.txt){target=_self}
- Launch the [Interactive Playground](/chdf/play/){target=_self} directly in your browser (zero install)
`,
  );

  // ---- 2. Guides ------------------------------------------------------------
  write(
    "guide/quickstart.md",
    `# 5-Minute Quickstart

Go from zero to typed ClickHouse query results against the public [ClickHouse Playground](https://play.clickhouse.com), embedded [chDB](/api/chdb), or pure in-memory arrays and CSV files.

## 1. Install \`@chdf/chdf\`

Requires **Node.js 22.18+** (native TypeScript execution supported out of the box) or any modern TypeScript toolchain (\`>= 5.0\` through TypeScript 7 \`tsgo\`).

\`\`\`bash
npm install @chdf/chdf
\`\`\`

## 2. Scaffold or Pull Your Catalog

Use \`npx @chdf/chdf init\` to scaffold \`catalog.ts\`, \`chdf.example.ts\`, and \`tsconfig.json\` (when absent; pass \`--pull\` to pull live, or run \`npx @chdf/chdf pull --module catalog.ts\` directly):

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

## 4. Try Local Embedded Analytics & Zero-Schema Hydration

Slice plain arrays or CSV/JSON strings in memory with zero server, or install the optional \`chdb\` peer dependency to auto-DESCRIBE local Parquet, CSV, JSON, Arrow, or SQLite files in-process:

\`\`\`bash
npm install chdb
\`\`\`

\`\`\`ts
import { count, desc } from "@chdf/chdf";
import { connectLocal } from "@chdf/chdf/chdb";
import { fromRows } from "@chdf/chdf/io";

const ch = await connectLocal();
try {
  // Auto-DESCRIBE a local Parquet file with zero manual schema:
  const trades = await ch.file("./trades.parquet");
  const query = trades
    .groupBy("symbol")
    .agg((r) => ({ trades: count(), volume: r.qty!.sum() }))
    .sortBy(desc("volume"));

  console.log(query.sql().format());
  (await query.collect()).show();

  // Or hydrate inline JS rows directly into an in-memory chdb table:
  const sample = await ch.loadTable("sample", fromRows([{ symbol: "SPY", price: 580.25 }]));
  (await sample.collect()).show();
} finally {
  await ch.disconnect();
}
\`\`\`

You can also evaluate one-liners or open an interactive session directly from your terminal:

\`\`\`bash
npx @chdf/chdf query --file trades.csv "df.filter(r => r.price.gt(10)).limit(10)"
npx @chdf/chdf repl --local
\`\`\`

## CommonJS & ESM

All \`@chdf/chdf\` subpath entry points are shipped as pure ESM modules with zero top-level \`await\` and expose a \`"default"\` export condition alongside \`"import"\` and \`"types"\`.

- **Node.js \`>= 22.18\` CommonJS:** Direct \`require("@chdf/chdf")\`, \`require("@chdf/chdf/sealed")\`, and all other subpath \`require()\` calls work out of the box without \`ERR_REQUIRE_ESM\`.
- **TypeScript CommonJS consumers:** Static \`import\` / \`require("@chdf/chdf")\` typechecks in CJS under TypeScript \`>= 5.8\` (and TypeScript 7.0) with \`moduleResolution: "nodenext"\`. Under TypeScript \`< 5.8\` with \`moduleResolution: "node16"\` / \`"nodenext"\`, or for universal compatibility across all CJS tooling, load entry points dynamically with \`await import("@chdf/chdf")\`.

## Next Steps

- Prototype without boilerplate in [Zero-Schema Auto-Hydration & Local Prototyping](/guide/auto-hydration)
- Expose your catalog safely to LLMs in [Guardrailed AI & MCP Analytics](/guide/mcp-and-ai)
- Ingest rows, synthesize Refreshable MVs, and plan backfills in [Typed Writes, Refreshable MVs & Backfills](/guide/writes-and-materialized-views)
- Manage tables as code in [Schema-as-Code DDL, Migrations & Seeding](/guide/ddl-and-migrations)
- Ship JSON/NDJSON REST APIs, cursors, streaming, and React apps in [Sealed JSON/NDJSON REST, Streaming, Cursors & React](/guide/sealed-rest-streaming-react)
- Query [S3, Cloudflare R2, Amazon S3 Tables, and Apache Iceberg](/guide/object-storage-and-iceberg) in place (or on the edge via \`@chdf/chdf/lake\`)
- Explore [Edge Lakehouse, Dual Execution, Contracts & Audience Views](/guide/lakehouse-and-audience)
- Follow the [ClickHouse Cloud & Bitemporal Finance Cookbook](/guide/cloud-bitemporal-cookbook)
- Migrate existing queries with the [Raw SQL & \`@clickhouse/client\` Migration Guide](/guide/migration-from-sql)
- Browse CI-typechecked [Examples & Integration Guides](/examples/) (Node.js, MCP Agents, DDL & Writes, React Sealed Cursors, Next.js App Router, Cloudflare Workers, \`chdb\` Parquet, Arrow + Python, Grafana, \`dbt\`, Edge Lakehouse & Parquet, Audience Views & MCP Apps)
- Understand [Core Concepts](/guide/concepts) (Frames, Semantic Layer v2, Causal Checks, Sealed Queries, Writes, DDL, MCP Apps, and React)
- Explore the [CLI Reference](/guide/cli) (\`init\`, \`eval\`, \`pull\`, \`diff\`, \`migrate\`, \`seed\`, \`seal\`, \`check\`, \`doctor\`, \`info\`, \`describe\`, \`head\`, \`run\`, \`query\`, \`repl\`, \`dev\`, \`explore\`, \`studio\`, \`audience\`, \`mcp\`, \`explain\`, \`top\`, \`audit\`, \`guide\`)
- Configure IDE IntelliSense via [IDE & TypeScript 7 Support](/guide/ide)
- Try chains live in the [Interactive Playground](/chdf/play/){target=_self}
`,
  );

  write(
    "guide/concepts.md",
    `# Core Concepts

## 1. Frames, Explicit Execution (\`L1\`) & Zero-Schema Auto-Hydration

Every \`Frame\` is immutable and lazy: calling \`.filter()\`, \`.assign()\`, \`.groupBy()\`, or even \`await frame\` performs **zero network requests** (\`L1\`). Execution happens only when you invoke an async terminal (\`.collect()\`, \`.head()\`, \`.show()\`, \`.scalar()\`, \`.stream()\`, \`.toArrow()\`).

- **Single-file schema hydration:** Run \`npx @chdf/chdf pull --url ... --module catalog.ts\` (or \`moduleOf()\` in [\`@chdf/chdf/sources\`](/api/sources)) to emit one self-contained \`catalog.ts\` exporting static types, \`snapshot\`, \`db\`, and \`connectCatalog()\`. Parse DDL offline with \`fromDdl()\` or derive typed frames from Zod / Valibot / JSON Schema via \`fromStandardSchema()\`.
- **Zero-schema local prototyping:** Infer static schemas directly from plain arrays, CSV/TSV headers, JSON, or validated Arrow IPC via [\`@chdf/chdf/io\`](/api/io) (\`fromRows\`, \`fromCsv\`, \`fromTsv\`, \`fromJson\`, \`fromNdjson\`, \`fromArrow({ columns })\`), auto-DESCRIBE local files with \`ch.file(...)\` or seed local twins via \`localConn.seedCatalog()\` in [\`@chdf/chdf/chdb\`](/api/chdb). See [Zero-Schema Auto-Hydration](/guide/auto-hydration).
- **Offline SQL inspection & formatted output:** \`.sql()\` is a pure function (\`L15\`) of the plan, catalog snapshot, parameter bindings, capability set, codec, \`now\` timestamp, and compiler version — returning a single deterministic line in \`compiled.sql\`, pretty-printed via \`compiled.format()\` alongside typed parameters (\`L8\`).
- **Materialized \`Table\` display & serialization:** Call \`table.show()\`, \`table.toSerializableRows()\`, \`table.toJson()\`, \`table.toCsv()\`, \`table.toNdjson()\`, \`table.toMarkdown()\`, \`table.toHtml()\`, \`table.nextCursor()\`, or \`table.toArrow()\` directly on any \`Table\` without importing \`@chdf/chdf/io\`.
- **In-memory local execution:** Wrap any materialized \`Table\` (from ClickHouse or \`@chdf/chdf/io\`) or plain JS row array with \`toLocal(table, { now? })\` or \`toLocal(rows, schema?, { now? })\` to run \`.c\`/\`.col()\`, \`filter\`, \`qualify\`, \`select\`/\`selectMatching\`, \`drop\`/\`dropMatching\`, \`rename\`/\`renameWith\`, \`assign\`/\`assignEach\`, \`fillNull\`, \`dropNull\`, \`cast\`, \`explode\`, \`unpivot\`, \`sample\`, \`distinct\`, \`distinctValues\`, \`valueCounts\`, \`countBy\`, \`nanToNull\`, \`sortBy\`, \`after\`, \`limit\`/\`limitBy\`/\`topN\`, \`dedup\`, \`last\`, \`withRoles\`, \`roles\`, \`bind\` (\`param()\`/\`param.optional()\`), \`advise\`, \`checkCausal\`, \`info\`, \`values\`, \`describe\`, \`head\` (default \`10\`), \`show\` (default \`20\`), \`one\`, \`maybeOne\`, \`scalar\`, \`exists\`, \`count\`, \`toArrow\`, \`union\`, \`unionByName\`, \`latestBy\`, \`ledger\`, \`expect\` (\`unique\`, \`notNull\`, \`between\`, \`in\`, \`matches\`, \`causal\`), \`agg\` / \`groupBy\` (\`.agg()\`/\`.count()\`/\`.withTotals()\`/\`.withRollup()\`/\`.withCube()\`), \`pivot\`, \`resample().agg()\`, \`quantiles\`, \`topK\`, \`windowFunnel\`, windows (\`over\`, \`shift\`, \`cum\`, \`roll\`) including \`ewm\`, all \`101\` core built-ins, \`Map.at\`, \`relativeTime\` (with explicit \`{ now }\` per \`L10\`), \`join\`/\`leftJoin\`/\`fullJoin\`/\`crossJoin\`/\`semiJoin\`/\`antiJoin\` (\`expect\`/\`validate\`/\`where\`), and \`asofJoin\` with zero network traffic.

## 2. Expressions, Formulas, Parameters & Keyset Cursors

- **Typed accessors:** Column references on \`r\` expose ClickHouse-type-checked methods (\`r.price.mul(r.qty)\`, \`r.date.dt.year()\`, \`r.tags.arr.exists(...)\`, \`r.payload.jsonPath(...)\`).
- **Analytical reductions:** Exact or approximate multi-level \`quantiles([0.5, 0.95, 0.99])\` (returning \`Array(Float64)\`), \`topK(k)\` (returning \`Array(T)\`), and \`windowFunnel(window, ts, ...conditions)\` (or \`{ window, on?, conditions, mode? }\`) work across ClickHouse SQL, formula templates, and \`LocalFrame\`.
- **Formula templates:** Use \`expr\\\`sum(price) / count()\\\`\` and \`where\\\`type = 'detached' and price >= \${minPrice}\\\`\` for concise SQL-like expressions validated by [\`@chdf/chdf/ts-plugin\`](/api/ts-plugin).
- **Typed & optional parameters (\`S25\`, \`S26\`):** \`param("name")\` inherits the type and closed enum domain of the column it meets. \`param.optional("name")\` drops its enclosing predicate cleanly when omitted (\`undefined\`), while \`null\` is never treated as omission.
- **Parameterized keyset pagination (\`.after(cursor)\`):** Call \`.sortBy(...).after(cursor)\` with a base64url cursor token from \`table.nextCursor(keys)\` / \`encodeCursor()\` or with \`param.optional()\` slots so keyset pagination compiles to S2-safe filter + sort SQL and seals cleanly in \`chdf seal\`.

## 3. Semantic Layer v2, Multi-Tenant RLS & Guardrailed AI / MCP

Promote shared dimensions, measures, and relations with \`createModel()\`, then query safely with \`summarize()\`, \`rollup()\`, \`validateRequest()\`, \`safeValidateRequest()\`, and \`fromRequest()\`:

- **Ratio-safe \`rollup()\`:** \`ratio\` measures store numerator and denominator roles so re-aggregating computes \`sum(num) / sum(den)\` rather than averaging averages.
- **Row-Level Security (\`requiredFilters\`):** \`RequestPolicy\` enforces non-overridable server-side \`requiredFilters\`, separate \`allowFilterDimensions\` / \`allowGroupDimensions\`, \`requireTimeRange\` / \`maxWindow\`, and complexity caps (\`maxGroupBy\`, \`maxLimit\`, \`maxHops\`, \`maxWhereClauses\`) before compiling SQL.
- **Portable overlays (\`semanticOverlay()\`):** Export TypeScript definitions as \`TableSemanticsOverlay[]\` for \`npx @chdf/chdf pull --overlay\` (accepted directly or wrapped in a \`core-chdf-overlay/v1\` envelope).
- **Guardrailed AI & MCP (\`@chdf/chdf/mcp\`):** Serve your catalog, semantic models, and sealed manifests over MCP JSON-RPC 2.0 (\`createMcpServer\`, \`serveMcpStdio\`, \`createMcpHandler\`, \`npx @chdf/chdf mcp\`) or emit OpenAI / Anthropic / Gemini tool definitions (\`toLlmTools\`, \`executeLlmToolCall\`) with \`RequestPolicy\`, \`maxScanRows\`, \`requireCausal\`, \`redactColumns\`, and disabled-by-default \`query_safe_plan\`. See [Guardrailed AI & MCP Analytics](/guide/mcp-and-ai).

## 4. Roles, Laws & Proof Ledger (\`L12\`, \`checkCausal\`)

\`chdf\` tracks clock roles (\`eventTime\`, \`knownAt\`, \`recordedAt\`, \`entityKeys\`, \`tieBreakSeq\`), identifier/concordance schemes (\`withRoles({ identifiers, concordance })\`), and measure additivity (\`additive\`, \`nonAdditive\`, \`ratio\`, \`snapshot\`, \`none\`) through every verb (\`L12\`):

- **Role-defaulted ergonomics:** Declared roles automatically fill omitted options — \`latestBy()\` defaults \`key\` from \`entityKeys\` and \`orderBy\` from \`[eventTime, tieBreakSeq]\`, \`resample(every)\` defaults \`on\` from \`eventTime\`, and \`asofJoin(right, opts?)\` defaults \`time\` from \`eventTime\` (or accepts a shared single-string \`time: "ts"\`) and \`tieBreak\` from \`tieBreakSeq\` / \`uniqueOrder\` / \`uniqueKeys\`.
- **Look-ahead & vintage detection:** \`checkCausal()\` and \`.expect(law.causal())\` reject forward shifts (\`shift(-1)\`), forward \`asofJoin\`, post-event \`knownAt\` leakage, and point-in-time \`recordedAt\` violations (\`recordedAsOf\`, \`vintagePolicy\`) unless explicitly overridden with \`allowLookahead\`.
- **Proof & assumption ledger:** \`.expect(law.unique(...))\`, \`law.notNull(...)\`, \`law.between(...)\`, \`law.matches(...)\`, and \`.ledger()\` record static proofs, runtime checks, declared \`CHECK\` domain bounds/patterns, and explicit modeling assumptions (\`A-MODEL-ASSUMPTION\`, \`A-NONCAUSAL\`), enforceable via \`npx @chdf/chdf check --require-causal --no-assumptions\`.

## 5. Sealed Queries, JSON/NDJSON REST, Streaming & React

Freeze reviewed queries at build time with \`seal()\` / \`npx @chdf/chdf seal\` targeting one or multiple targets (\`targets: ["endpoints", "mv"]\`, plus \`handlers\`, \`views\`, \`direct\`):

- Emits \`sealVersion: "1.0"\` or \`"1.1"\` (when queries carry approximate reductions), optional detached HMAC-SHA256 \`signature\` (\`manifest.sig\`) and \`endpointsSignature\` (\`endpoints.sig\`), or Ed25519 signatures via \`signManifestAsync()\` / \`npx @chdf/chdf seal --sign-ed25519-env\`.
- Browser and Edge bundles import only [\`@chdf/chdf/sealed\`](/api/sealed) (~${sealedKb} gzipped, zero SQL generator, zero compiler, zero Arrow codec by default; opt into Arrow via [\`@chdf/chdf/arrow\`](/api/arrow)), with \`createSealedClient()\` supporting incremental chunked \`RowBinary\` \`.stream()\`, \`verifyKey\` / Ed25519 \`publicKey\`, and \`assumeThrowOverflow\` for L6 \`meta.complete\`.
- \`createSealedHandler()\` provides a zero-dependency Web-Fetch gateway with \`authorize()\` tenant parameter injection, lossless **JSON** (\`Accept: application/json\`) and streaming **NDJSON** (\`Accept: application/x-ndjson\`) REST negotiation with \`Vary: Accept\`, built-in \`cors\`, \`cacheableGet\` (\`"buffer"\` capped by \`maxResponseBytes\`, default 16 MiB, or \`"wait"\`), bounded response \`cache\`, \`maxBodyBytes\`, and HMAC-SHA256 / Ed25519 \`endpoints.sig\` verification.
- [\`@chdf/chdf/react\`](/api/react) supplies zero-dependency structural factories (\`sealedQueryKey\`, \`sealedQueryOptions\`, \`sealedInfiniteQueryOptions\`, \`createSealedResource\`) for TanStack Query v5, SWR, and React 19 \`use()\`. See [Sealed JSON/NDJSON REST, Streaming, Cursors & React](/guide/sealed-rest-streaming-react).

## 6. Typed Writes, Materialized Views, Backfills & Schema-as-Code DDL

- **Typed writes (\`Connection.insert\`, \`frame.insertInto\`, \`Connection.exec\`):** Stream validated rows, \`Table\`s, \`AsyncIterable\`s, or raw \`ArrowStream\` bytes via \`conn.insert()\` (HTTP \`ArrowStream\` / \`JSONEachRow\` / \`chdb\`, zero auto-retry, automatic \`conn.cache\` invalidation) and execute compiled \`frame.insertInto(target)\` or parameterized \`{ sql, params }\` statements via \`conn.exec()\`.
- **Incremental & Refreshable MVs + Backfills (\`@chdf/chdf/seal\`):** \`synthesizeMv()\` converts aggregation queries into incremental \`AggregatingMergeTree\` \`*State\`/\`*Merge\` rollups, or accepts \`{ mode: "refreshable", refresh: { every | after, ... } }\` for arbitrary joins, windows, \`asofJoin\`, and domain-pack frames. Pair with \`synthesizeBackfill()\` for deterministic partition-chunked \`INSERT\` or atomic \`REPLACE PARTITION\` scripts. See [Typed Writes, Refreshable MVs & Backfills](/guide/writes-and-materialized-views).
- **Schema-as-Code DDL, Migrations & Seeding (\`@chdf/chdf/ddl\`):** Declare tables once with \`defineTable()\` (simultaneously a typed \`Frame\` and validated DDL), diff schemas with \`planMigration()\` (destructive drops blocked by default), convert Cloud \`Shared*\`/\`Replicated*\` snapshots via \`snapshotToDdl()\`, and stand up local twins via \`seedCatalog()\` / \`localConn.seedCatalog()\` or \`npx @chdf/chdf migrate\` and \`npx @chdf/chdf seed\`. See [Schema-as-Code DDL, Migrations & Seeding](/guide/ddl-and-migrations).

## 7. Optional Domain Packs & Introspection Tooling

- **7 Domain Analytics Packs (\`@chdf/chdf/packs/*\`):** Tree-shakable, dual-mode (direct & \`.pipe()\`) transforms for [\`qf\`](/packs/qf), [\`macro\`](/packs/macro), [\`futures\`](/packs/futures), [\`otel\`](/packs/otel) (including \`counterRate\` & \`histogramQuantiles\`), [\`analytics\`](/packs/analytics) (including \`userPaths\` & \`cohortLtv\`), [\`genai\`](/packs/genai) (including \`retrievalMetrics\` & \`conversationSummary\`), and [\`ops\`](/packs/ops) (including \`replicaHealth\`, \`diskCacheHealth\` & \`dictionaryHealth\`).
- **Programmatic Reference & IDE Plugin:** Load [\`@chdf/chdf/guide\`](/api/guide) and [\`@chdf/chdf/guide/packs\`](/api/guide-packs) for offline \`guide()\` / \`help()\` / \`searchDocs()\`, and enable [\`@chdf/chdf/ts-plugin\`](/api/ts-plugin) (or the VS Code extension) for formula IntelliSense and schema-card hovers.
`,
  );

  write(
    "guide/auto-hydration.md",
    `# Zero-Schema Auto-Hydration & Local Prototyping

Go from raw files, JavaScript arrays, DDL files, or existing Zod/Valibot/JSON Schemas to typed, checkable ClickHouse analytics without writing boilerplate \`tableRef()\` schemas by hand.

## 1. Single-File Schema Hydration (\`catalog.ts\`)

Instead of maintaining separate \`catalog.json\` and \`catalog.d.ts\` files, pull your ClickHouse schema into one self-contained TypeScript module using \`--module\`:

\`\`\`bash
npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts
\`\`\`

The generated \`catalog.ts\` exports static table types, the frozen \`snapshot\`, an offline \`db\` namespace, and a typed \`connectCatalog()\` helper:

\`\`\`ts
import { count, desc } from "@chdf/chdf";
import { connectCatalog, db } from "./catalog.ts";

const query = db.default.uk_price_paid
  .filter((r) => [r.date.ge("2024-01-01"), r.type.eq("detached")])
  .groupBy("town")
  .agg((r) => ({ sales: count(), medianPrice: r.price.quantile(0.5) }))
  .sortBy(desc("sales"))
  .limit(10);

// Inspect formatted SQL purely offline (zero I/O, L15):
console.log(query.sql().format());

const ch = await connectCatalog({
  url: "https://play.clickhouse.com",
  auth: { basic: { user: "play", password: "" } },
});
try {
  const table = await ch.attach(query).collect();
  table.show();
} finally {
  await ch.disconnect();
}
\`\`\`

Programmatically, [\`@chdf/chdf/sources\`](/api/sources) exports \`moduleOf()\`, \`typesOf()\`, and \`typesDirOf()\` to emit these artifacts from any \`CatalogSnapshot\`.

## 2. Static Auto-Hydration from Arrays, CSV, JSON & Arrow (\`@chdf/chdf/io\`)

[\`@chdf/chdf/io\`](/api/io) infers column names and scalar/array/map/JSON ClickHouse types statically at compile time with zero manual \`t.*\` declarations:

\`\`\`ts
import { count, desc, t, toLocal } from "@chdf/chdf";
import { fromArrow, fromCsv, fromJson, fromRows } from "@chdf/chdf/io";

// 1. Plain JS objects -> typed Table<InferredInlineSchema<Row>>
const trades = fromRows([
  { symbol: "AAPL", price: 228.4, qty: 120, tags: ["tech", "mega"] },
  { symbol: "MSFT", price: 441.5, qty: 80, tags: ["tech", "cloud"] },
]);
toLocal(trades).filter((r) => r.qty.ge(100)).sortBy(desc("price")).show();

// 2. Literal CSV / TSV strings -> autocompleted header column names (up to 32 columns)
const csvTable = fromCsv("type,sales\\ndetached,250\\nflat,90");
toLocal(csvTable)
  .groupBy("type")
  .agg((r) => ({ n: count(), total: r.sales.sum() }))
  .show();

// 3. JSON arrays or strings -> direct hydration
const jsonTable = fromJson([{ town: "LONDON", sales: 1420 }]);

// 4. Validate & reconcile Arrow IPC bytes against an explicit schema contract:
const ipcBytes = trades.toArrow();
const validated = fromArrow(ipcBytes, {
  columns: { symbol: t.String, price: t.Float64, qty: t.Float64 },
});
validated.show();
\`\`\`

## 3. Offline DDL & Standard Schema Hydration (\`@chdf/chdf/sources\`)

When you already have ClickHouse \`CREATE TABLE\` DDL or application validators (Standard JSON Schema v1, plain JSON Schema, Zod, or Valibot), hydrate typed frames with zero network calls and zero extra runtime dependencies:

\`\`\`ts
import { catalog } from "@chdf/chdf";
import { fromDdl, fromStandardSchema } from "@chdf/chdf/sources";

// Parse ClickHouse DDL purely offline into a CatalogSnapshot:
const snap = fromDdl(\`
  CREATE TABLE analytics.events (
    event_id UInt64,
    ts DateTime64(3, 'UTC'),
    kind LowCardinality(String)
  ) ENGINE = MergeTree() ORDER BY (ts, event_id);
\`);
const db = catalog(snap).db;

// Or derive a typed Frame directly from JSON Schema / Standard Schema v1 / Zod / Valibot:
const usersFrame = fromStandardSchema("app", "users", {
  type: "object",
  properties: {
    id: { type: "integer" },
    email: { type: "string" },
    active: { type: "boolean" },
  },
  required: ["id", "email", "active"],
});
console.log(usersFrame.limit(5).sql().format());
\`\`\`

You can also pull a catalog snapshot directly from a DDL file via \`npx @chdf/chdf pull --ddl schema.sql --module catalog.ts\`.

## 4. Embedded \`chdb\` Auto-DESCRIBE & Local Twins (\`@chdf/chdf/chdb\`)

With optional peer \`chdb\` installed (\`npm install chdb\`), \`connectLocal()\` opens local Parquet, CSV, JSON, Arrow, and SQLite files with automatic \`DESCRIBE TABLE\` schema discovery, loads in-memory rows, and stands up empty schema-identical local twins from any pulled Cloud snapshot:

\`\`\`ts
import { connectLocal } from "@chdf/chdf/chdb";
import { fromDdl } from "@chdf/chdf/sources";

const ch = await connectLocal();
try {
  // Zero-schema auto-DESCRIBE over local Parquet:
  const parquetFrame = await ch.file("./trades.parquet");
  console.log(parquetFrame.limit(5).sql().format());
  (await parquetFrame.limit(5).collect()).show();

  // Stand up local MergeTree twins from a pulled snapshot (Shared*/Replicated* auto-mapped):
  const snap = fromDdl("CREATE TABLE dev.metrics (ts DateTime, v Float64) ENGINE = SharedMergeTree ORDER BY ts");
  await ch.seedCatalog(snap);
  await ch.insert("dev.metrics", [{ ts: "2026-01-05 12:00:00", v: 42.5 }]);
  (await ch.table("dev.metrics").collect()).show();
} finally {
  await ch.disconnect();
}
\`\`\`

## 5. Instant Terminal Exploration (\`chdf query\` & \`chdf repl\`)

Explore files, snapshots, \`chdb\`, or live ClickHouse clusters directly in your shell without creating a script:

\`\`\`bash
# One-shot expression against a local CSV, Parquet, or JSON file:
npx @chdf/chdf query --file trades.csv "df.filter(r => r.price.gt(100)).sortBy(desc('price')).limit(5)"

# Interactive REPL preloaded with DSL builders, fromCsv/fromRows/toLocal, and formatSql:
npx @chdf/chdf repl --file trades.csv
\`\`\`

- See runnable examples: [Node.js Quickstart](/examples/node-quickstart), [Embedded chDB & Parquet](/examples/chdb-parquet), and [Arrow IPC to Python](/examples/arrow-python).
`,
  );

  write(
    "guide/mcp-and-ai.md",
    `# Guardrailed AI & MCP Analytics (\`@chdf/chdf/mcp\`)

Expose ClickHouse catalogs, semantic models, and sealed queries to AI coding agents and LLM applications through a zero-dependency, default-closed Model Context Protocol (MCP) server and native function-calling tool adapters.

> **Subpath:** [\`@chdf/chdf/mcp\`](/api/mcp) · Zero runtime dependencies · Zero \`node:*\` imports · Runs in Node.js, Deno, Bun, Cloudflare Workers, and browsers.

## Why Guardrailed Analytics Instead of Raw Text-to-SQL

Giving an LLM raw ClickHouse SQL access risks prompt-injected SQL, cross-tenant data leaks, full-table scans over billions of rows, look-ahead bias, and accidental PII disclosure. \`@chdf/chdf/mcp\` routes every agent action through \`chdf\`'s verified safety layers:

1. **Semantic Layer & Tenant RLS (\`SemanticModel\` + \`RequestPolicy\`):** Non-overridable \`requiredFilters\` inject tenant isolation before user filters; \`allowTables\`, \`allowMeasures\`, \`allowGroupDimensions\`, \`allowFilterDimensions\`, \`maxGroupBy\`, \`maxLimit\`, \`requireTimeRange\`, and \`maxWindow\` bound every query before SQL compilation.
2. **Pre-Flight Scan Budgets (\`maxScanRows\`, \`maxScanBytes\`):** Runs \`EXPLAIN ESTIMATE\` prior to executing queries and refuses unbounded MergeTree scans with \`E-BUDGET\`.
3. **Causal Verification & Redaction (\`requireCausal\`, \`redactColumns\`):** Rejects look-ahead leakage (\`E-LAW\`) and scrubs sensitive columns (e.g. \`customer_email\`) from samples, profiles, and query outputs.
4. **Safe-Mode IR Disabled by Default (\`allowSafePlans: false\`):** \`query_safe_plan\` is **off** unless explicitly opted in; when enabled, it loads plans exclusively via \`loadPlan(ir, { mode: "safe", allowFunctions })\`, refusing \`raw\`, \`rawQuery\`, and non-allowlisted functions while binding all values with L8 parameterization.

## 1. Create an In-Process MCP Server (\`createMcpServer\`)

\`\`\`ts
import { count, createModel, t, tableRef } from "@chdf/chdf";
import type { RequestPolicy } from "@chdf/chdf";
import { createMcpServer, createMcpHandler, serveMcpStdio } from "@chdf/chdf/mcp";

const orders = tableRef("analytics", "orders", {
  order_id: t.UInt64,
  tenant_id: t.LowCardinality(t.String),
  order_date: t.Date,
  region: t.LowCardinality(t.String),
  customer_email: t.String,
  revenue: t.Float64,
});

const model = createModel(
  { analytics: { orders } },
  {
    analytics: {
      orders: {
        roles: { eventTime: "order_date" },
        measures: (r) => ({
          revenue: { expr: r.revenue.sum(), role: { kind: "additive", currency: "USD" } },
          orders: { expr: count(), role: { kind: "additive" } },
        }),
      },
    },
  },
);

const policy: RequestPolicy = {
  allowTables: ["analytics.orders"],
  allowGroupDimensions: ["region", "order_date"],
  allowMeasures: ["revenue", "orders"],
  requiredFilters: [{ col: "tenant_id", op: "eq", value: "acme" }],
  maxGroupBy: 2,
  maxLimit: 50,
  maxWindow: "90d",
};

const mcpOptions = {
  conn,                    // live Connection or LocalConnection (optional for offline discovery)
  model,
  policy,
  maxScanRows: 10_000_000, // EXPLAIN ESTIMATE scan circuit breaker
  maxRows: 50,             // hard result row cap
  requireCausal: true,     // reject look-ahead leakage
  redactColumns: ["customer_email"],
  allowSafePlans: false,   // default-closed safe IR execution
};

// Pure JSON-RPC 2.0 dispatcher:
const server = createMcpServer(mcpOptions);
const response = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });

// Or expose over Streamable HTTP (Next.js / Cloudflare Workers / Node):
export const POST = createMcpHandler({ ...mcpOptions, cors: true });

// Or serve newline-delimited JSON-RPC over stdio:
// await serveMcpStdio(mcpOptions);
\`\`\`

### Built-In MCP Tools & Resources

| Tool | Purpose & Guardrails |
| :-- | :-- |
| \`list_tables\` | List policy-allowed tables from the catalog or semantic model |
| \`describe_table\` | Inspect columns, types, keys, roles, and domains (redacting \`redactColumns\`) |
| \`sample_column_values\` | Bounded top/distinct sample values capped by \`maxRows\` |
| \`profile_table\` | Bounded column profiling over live or local connections |
| \`search_chdf_guide\` | Search plain-English DSL & pack documentation offline |
| \`query_semantic_model\` | Validate & execute \`AnalyticalRequest\` under \`RequestPolicy\`, \`maxScanRows\`, and \`requireCausal\` |
| \`run_sealed_query\` | Execute a manifest-verified sealed query alias with typed parameter binding |
| \`query_safe_plan\` | **Disabled by default** (\`allowSafePlans: true\` opt-in); runs \`loadPlan(ir, { mode: "safe" })\` only |
| \`chdf_app_drilldown\` | **App-only** (\`visibility: ["app"]\`) proof-carrying drilldown for \`ui://chdf/explorer\`, enforcing identical per-request tenant RLS, column redaction, causality, and scan budgets |

MCP resources exposed via \`resources/list\` and \`resources/read\`: \`chdf://catalog/schema\`, \`chdf://guide/summary\`, \`chdf://models/<name>\`, \`chdf://manifest/queries\`, and the SEP-1865 MCP App UI resource \`ui://chdf/explorer\` (\`text/html;profile=mcp-app\`).

### SEP-1865 MCP Apps (\`io.modelcontextprotocol/ui\`), \`2026-07-28\` & Auth Context

When negotiating MCP \`2026-07-28\`, \`2025-11-25\`, or \`2025-03-26\`, \`createMcpServer()\` advertises \`io.modelcontextprotocol/ui\` (\`enableMcpApps: true\` by default) with a zero-network CSP, inline Governance Ribbon, \`postMessage\` bridge, and \`_meta.ui.resourceUri = "ui://chdf/explorer"\` on analytical tool responses. Pass per-request \`McpAuthContext\` into \`handleMessage()\` or \`createMcpHandler()\` to bind tenant RLS dynamically.

## 2. Native LLM & Vercel AI SDK Tool Adapters (\`toLlmTools\`, \`toAiTools\`, \`executeLlmToolCall\`)

Generate provider-specific tool definitions for **OpenAI**, **Anthropic**, and **Gemini** (\`toLlmTools\`) or **Vercel AI SDK** tool maps (\`toAiTools\`) directly from a \`SemanticModel\`, \`SealManifest\`, or \`McpServerOptions\`, and execute returned tool calls through the exact same guardrailed dispatcher:

\`\`\`ts
import { executeLlmToolCall, toAiTools, toLlmTools } from "@chdf/chdf/mcp";

const openAiTools = toLlmTools(model, { provider: "openai", policy });
const anthropicTools = toLlmTools(model, { provider: "anthropic", policy });
const geminiTools = toLlmTools(model, { provider: "gemini", policy });
const aiSdkTools = toAiTools({ model, policy });

const result = await executeLlmToolCall(mcpOptions, {
  id: "call_1",
  type: "function",
  function: {
    name: "query_semantic_model",
    arguments: JSON.stringify({
      from: "analytics.orders",
      by: ["region"],
      measures: ["revenue", "orders"],
      last: "30d",
      limit: 10,
    }),
  },
});
\`\`\`

## 3. CLI Stdio Server, Agent Skills & VQR Evals

Launch a ready-to-use MCP server for Claude Desktop, Cursor, or any MCP-compatible IDE directly from the CLI, scaffold agent skills, and evaluate Verified Query Repository (VQR) golden suites offline:

\`\`\`bash
# Scaffold project + Claude/Cursor/Codex skill files:
npx @chdf/chdf init --skills --agent all

# Run a Verified Query Repository (VQR) eval suite offline:
npx @chdf/chdf eval ./evals/suite.json --snapshot ./catalog.json --require-causal

# Start the guardrailed MCP stdio server:
npx @chdf/chdf mcp \\
  --url https://play.clickhouse.com --user play \\
  --max-scan-rows 10000000 --max-rows 100 --require-causal
\`\`\`

Pass \`--model ./model.ts\`, \`--manifest ./manifest.json\`, \`--local\`, or \`--file ./data.parquet\` as needed.

## 4. Machine-Readable Docs (\`llms.txt\` & \`llms-full.txt\`)

Point coding agents, documentation indexers, or prompt contexts directly at the generated plain-text agent files:

- [\`llms.txt\`](/chdf/llms.txt){target=_self} (\`https://devinrb.github.io/chdf/llms.txt\`) — concise llmstxt.org index covering core guarantees (\`L8\`, \`L10\`, \`L11\`, \`L12\`, \`L15\`), quick CLI commands, all narrative guides, all ${subpaths.length} subpaths, all 12 examples, the error catalog, and the Interactive Playground.
- [\`llms-full.txt\`](/chdf/llms-full.txt){target=_self} (\`https://devinrb.github.io/chdf/llms-full.txt\`) — complete single-read agent reference combining subpath summaries, all CLI commands, and the full \`guide()\` reference with all 7 domain packs pre-loaded (the same DSL reference surfaced via MCP resource \`chdf://guide/summary\`).

- See runnable offline examples: [Guardrailed MCP Analytics Agent](/examples/mcp-analytics-agent) and [Audience Views, Mosaic & MCP Apps](/examples/audience-and-mcp-apps).
- Full API reference: [\`@chdf/chdf/mcp\`](/api/mcp).
`,
  );

  write(
    "guide/writes-and-materialized-views.md",
    `# Typed Writes, Refreshable MVs & Backfills

\`chdf\` combines read-only pure compilation (\`L10\`) with an explicit, schema-validated write path on live connections (\`Connection.insert\`, \`Connection.exec\`, \`frame.insertInto\`) and offline DDL synthesis for incremental MVs, Refreshable Materialized Views, and deterministic partition backfills.

## 1. Typed Row, Table & Stream Inserts (\`Connection.insert\`)

\`conn.insert(table, data, options?)\` validates column names (\`E-NAME\`), duplicate columns (\`E-DUPCOL\`), nullability (\`E-TYPE\`), \`Enum8\`/\`Enum16\` domains (\`E-VALUE\`), and raw \`ArrowStream\` framing (\`E-STREAM-TRUNCATED\`) **before** transmitting bytes:

- **Wire formats:** Streams batches (\`batchRows\`, default \`10_000\`) over HTTP using \`ArrowStream\` (when the Arrow codec is registered) or lossless \`JSONEachRow\` (\`format: "json"\` or embedded \`chdb\`).
- **Strict/lax validation, aliases & quarantine/DLQ:** Enforce column aliases, pure-JS \`CHECK\` constraints, and multi-cell error reporting, routing invalid rows via skip/quarantine/DLQ policies rather than dropping batches silently.
- **Async inserts:** Toggle ClickHouse server-side batching via \`{ asyncInsert: true, waitForAsyncInsert: true }\`.
- **Zero auto-retry & cache coherence:** Writes are never silently retried on network/5xx errors, and any committed batch immediately invalidates matching target table tags in \`conn.cache\`.

\`\`\`ts
const result = await ch.insert(
  ch.db.analytics.orders,
  [
    { order_id: 1n, day: "2026-01-10", region: "US", amount: 120.5 },
    { order_id: 2n, day: "2026-01-10", region: "EU", amount: 195.25 },
  ],
  { batchRows: 5_000, asyncInsert: true, waitForAsyncInsert: true },
);
console.log(result.rowsWritten, result.batches, result.format);
\`\`\`

\`data\` may be a typed row array, a materialized \`Table\`, an \`AsyncIterable\` of batches, or pre-encoded \`ArrowStream\` \`Uint8Array\` bytes.

## 2. Compiled \`INSERT INTO ... SELECT\` & Parameterized \`Connection.exec\`

Compile any transformation chain into an L8-quoted, L8-parameterized \`INSERT INTO ... SELECT\` with \`frame.insertInto(target)\` (pure offline, \`L10\`), inspect it via \`.format()\`, and execute it via \`conn.exec()\` (automatically invalidating target table tags in \`conn.cache\`):

\`\`\`ts
const dailySummary = ch.db.analytics.orders
  .groupBy(["day", "region"])
  .agg((r) => ({ orders: count(), revenue: r.amount.sum() }));

const compiledInsert = dailySummary.insertInto(ch.db.analytics.daily_region_stats);
console.log(compiledInsert.format());

const execRes = await ch.exec(compiledInsert);
console.log("Invalidated cache tags:", execRes.invalidatedTables);

// Explicit parameterized DDL/DML statements also run safely via conn.exec():
await ch.exec({
  sql: "ALTER TABLE \`analytics\`.\`orders\` DROP PARTITION {part:String}",
  params: { part: "202501" },
});
\`\`\`

## 3. Incremental vs. Refreshable Materialized Views (\`synthesizeMv\`)

[\`@chdf/chdf/seal\`](/api/seal) synthesizes both ClickHouse MV architectures offline from typed frames:

- **Incremental (\`mode: "incremental"\`, default):** Emits \`AggregatingMergeTree()\` \`*State\`/\`*Merge\` DDL (\`tableDdl\`, \`viewDdl\`, \`rollupReadSql\`, \`backfillSql\`, \`tableSpec\`) for streaming rollups and \`windowFunnel()\`.
- **Refreshable (\`mode: "refreshable"\`):** Emits \`MergeTree()\` + \`CREATE MATERIALIZED VIEW ... REFRESH EVERY|AFTER ... TO ...\` DDL plus a typed \`readFrame\` for complex analytics that incremental MVs cannot express — including multi-table joins, \`asofJoin\`, windows, \`latestBy\`, \`qualify\`, \`resample({ fill })\`, and all 7 domain packs:

\`\`\`ts
import { synthesizeMv } from "@chdf/chdf/seal";

const rmv = synthesizeMv(dailySummary, {
  mode: "refreshable",
  refresh: {
    every: "5 MINUTE",
    randomize: "30 SECOND",
    dependsOn: ["analytics.upstream_mv"],
    append: false,
    empty: false,
  },
  database: "analytics",
  tableName: "daily_region_rmv_target",
  viewName: "daily_region_rmv",
  orderBy: ["day", "region"],
});

console.log(rmv.ddl);            // CREATE TABLE + CREATE MATERIALIZED VIEW REFRESH EVERY ...
console.log(rmv.rollupReadSql);  // Direct SELECT over target MergeTree
// rmv.readFrame is a typed Frame pointing at the synthesized target table
\`\`\`

\`every\` and \`after\` are mutually exclusive (matching ClickHouse server grammar); \`offset\` is valid with \`every\`; all intervals, identifiers, and \`settings\` are strictly validated (L8). Pass \`populateAtomically\` on supported ClickHouse 26.11+ builds, validate MV staleness budgets with \`checkMvLatencyGuard()\`, and plan VDE/rollup placement with \`planMvVde()\` (all exported from [\`@chdf/chdf/seal\`](/api/seal)).

## 4. Partition-Chunked Historical Backfills (\`synthesizeBackfill\`)

Generate deterministic, L8-parameterized backfill plans across discrete partitions or \`{ id, from, to }\` ranges in either \`mode: "insert"\` or atomic staging-table \`mode: "replacePartition"\`:

\`\`\`ts
import { synthesizeBackfill } from "@chdf/chdf/seal";

const plan = synthesizeBackfill(dailySummary, "analytics.daily_region_stats", {
  partitionColumn: "day",
  partitionBy: "toYYYYMM(day)",
  partitions: [202601, 202602],
  mode: "replacePartition",
  stagingDatabase: "analytics",
  stagingTablePrefix: "daily_region_stg",
});

// Review the full combined script or execute each step via conn.exec(stmt):
console.log(plan.script);
for (const step of plan.steps) {
  for (const stmt of step.statements) {
    await ch.exec(stmt);
  }
}
\`\`\`

- See runnable examples: [Schema-as-Code DDL & Writes](/examples/ddl-and-writes) and [Grafana & dbt](/examples/grafana-and-dbt).
- Full API reference: [\`@chdf/chdf/seal\`](/api/seal).
`,
  );

  write(
    "guide/ddl-and-migrations.md",
    `# Schema-as-Code DDL, Migrations & Seeding (\`@chdf/chdf/ddl\`)

Define ClickHouse tables once in TypeScript as both validated DDL and queryable \`Frame\`s, compute safe L8-quoted \`ALTER TABLE\` migrations with destructive-change gating, and seed schema-identical local \`chdb\` or dev twins straight from production snapshots.

> **Subpath:** [\`@chdf/chdf/ddl\`](/api/ddl) · Zero runtime dependencies · Zero \`node:*\` imports · Paired with \`npx @chdf/chdf migrate\` and \`npx @chdf/chdf seed\`.

## 1. Define Tables Once (\`defineTable\`)

\`defineTable()\` returns a frozen \`DefinedTable<S>\` that **is** a full \`Frame<SchemaOfSpec<S>>\` — you can filter, group, join, and compile queries on it directly, while also emitting validated \`CREATE TABLE\` DDL via \`.toDDL()\` and metadata via \`.toTableInfo()\`:

\`\`\`ts
import { t } from "@chdf/chdf";
import { defineTable } from "@chdf/chdf/ddl";

export const orders = defineTable({
  database: "analytics",
  name: "orders",
  engine: { name: "ReplacingMergeTree", version: "updated_at" },
  partitionBy: "toYYYYMM(day)",
  orderBy: ["day", "region", "order_id"],
  codecs: { amount: "ZSTD(3)" },
  indexes: [{ name: "idx_region", expression: "region", type: "set(100)", granularity: 4 }],
  roles: { eventTime: "day", entityKeys: ["order_id"] },
  columns: {
    order_id: t.UInt64,
    day: t.Date,
    region: t.LowCardinality(t.String),
    amount: t.Float64,
    updated_at: t.DateTime64(3, "UTC"),
  },
});

console.log(orders.toDDL({ ifNotExists: true }));
console.log(orders.filter((r) => r.region.eq("US")).limit(10).sql().format());
\`\`\`

Supported engines: \`MergeTree\`, \`ReplacingMergeTree\`, \`SummingMergeTree\`, \`AggregatingMergeTree\`, \`CollapsingMergeTree\`, \`VersionedCollapsingMergeTree\`, and \`Memory\`. Column references in \`orderBy\`, \`primaryKey\`, \`codecs\`, and \`roles\` are validated statically and at runtime (\`E-NAME\`), and every identifier is L8-quoted.

## 2. Plan Safe Migrations (\`planMigration\`)

Compare two \`CatalogSnapshot\`s or two \`DefinedTable[]\` arrays with \`planMigration(prev, next, options?)\`:

- **Safe additive operations** (\`CREATE DATABASE\`, \`CREATE TABLE\`, \`ADD COLUMN\`, safe widening/comment/codec \`MODIFY COLUMN\`, \`ADD CONSTRAINT\`/\`INDEX\`/\`PROJECTION\`) are emitted in \`plan.statements\` and \`plan.sql\`.
- **Destructive operations** (\`DROP TABLE\`, \`DROP COLUMN\`, narrowing \`MODIFY COLUMN\`, key-column nullability changes, \`DROP INDEX\`/\`PROJECTION\`/\`CONSTRAINT\`) are **blocked by default** in \`plan.blocked\` until \`{ allowDestructive: true }\` is explicitly passed.
- **Non-ALTERable physical changes** (engine, sorting key, primary key, partition key, view/dictionary changes) are surfaced in \`plan.advisories\`.

\`\`\`ts
import { planMigration } from "@chdf/chdf/ddl";

const plan = planMigration([ordersV1], [ordersV2]);
console.log(plan.sql);       // safe ADD COLUMN / MODIFY COLUMN statements
console.log(plan.blocked);   // blocked destructive changes requiring allowDestructive: true
console.log(plan.advisories);
\`\`\`

## 3. Cloud-to-Local Seeding (\`snapshotToDdl\`, \`seedCatalog\`, \`localConn.seedCatalog\`)

ClickHouse Cloud and clustered deployments use \`SharedMergeTree\`, \`ReplicatedMergeTree\`, or \`Distributed\` engines that cannot be created unchanged on a single-node local \`chdb\` instance. \`snapshotToDdl()\` (powered by \`mapToLocalEngine()\`) converts them automatically to local \`MergeTree\`-family equivalents so any pulled \`catalog.json\` stands up an instant local twin:

\`\`\`ts
import { connectLocal } from "@chdf/chdf/chdb";
import { seedCatalog, snapshotFromTables, snapshotToDdl } from "@chdf/chdf/ddl";

const snapshot = snapshotFromTables([orders]);
const ddlPlan = snapshotToDdl(snapshot, { localEngines: true });
console.log(ddlPlan.sql);

// Dry-run anywhere (zero I/O):
const dry = await seedCatalog({}, snapshot, { dryRun: true });

// Or seed directly on an embedded LocalConnection (auto-refreshes ch.db):
const ch = await connectLocal();
try {
  await ch.seedCatalog(snapshot);
  await ch.insert(orders, [
    { order_id: 1n, day: "2026-01-10", region: "US", amount: 99.5, updated_at: "2026-01-10T12:00:00.000Z" },
  ]);
  (await ch.attach(orders).collect()).show();
} finally {
  await ch.disconnect();
}
\`\`\`

## 4. CLI Workflow (\`chdf migrate\` & \`chdf seed\`)

\`\`\`bash
# Preview migration SQL between two pulled snapshots (or live URL / DDL file):
npx @chdf/chdf migrate --from prev-catalog.json --to next-catalog.json

# Apply safe additive migrations against a target server (add --allow-destructive to include drops):
npx @chdf/chdf migrate --from prev-catalog.json --to next-catalog.json --apply --url "$CHDF_URL"

# Seed empty local chdb or dev ClickHouse tables straight from a production catalog.json:
npx @chdf/chdf seed --catalog catalog.json --local --path ./local-dev-db
\`\`\`

- See the end-to-end runnable example: [Schema-as-Code DDL & Writes](/examples/ddl-and-writes).
- Full API reference: [\`@chdf/chdf/ddl\`](/api/ddl).
`,
  );

  write(
    "guide/sealed-rest-streaming-react.md",
    `# Sealed JSON/NDJSON REST, Streaming, Cursors & React

Ship compiler-free, content-addressed ClickHouse endpoints that serve both typed \`SealedClient\` apps and plain JSON/NDJSON REST consumers, stream incremental \`RowBinary\` batches, paginate deterministically with keyset cursors, and drop straight into TanStack Query, SWR, and React 19 \`use()\`.

## 1. Parameterized Keyset Cursors (\`Frame.after\`, \`encodeCursor\`, \`decodeCursor\`)

Offset pagination (\`LIMIT ... OFFSET ...\`) degrades on large MergeTree tables and drifts under concurrent inserts. Use \`.sortBy(...).after(cursor)\` to compile S2-aware null-safe lexicographic keyset predicates — accepting either a literal/token cursor or \`param.optional()\` slots that freeze cleanly with \`seal()\`:

\`\`\`ts
import { decodeCursor, encodeCursor, param, t, tableRef } from "@chdf/chdf";

const events = tableRef("analytics", "events", {
  seq: t.UInt64,
  event_id: t.UInt64,
  kind: t.String,
});

export const eventsPage = events
  .select("seq", "event_id", "kind")
  .sortBy("seq", "event_id")
  .after({
    seq: param.optional("after_seq", t.UInt64),
    event_id: param.optional("after_id", t.UInt64),
  })
  .limit(50);

// Lossless base64url cursor tokens (preserves bigint, Date, DecimalValue, InstantValue, DateValue):
const token = encodeCursor({ seq: 100n, event_id: 9007199254740994n });
const decoded = decodeCursor(token);
// Any fetched Table also exposes table.nextCursor(["seq", "event_id"]) -> string | null
\`\`\`

Both \`encodeCursor\` and \`decodeCursor\` are re-exported from [\`@chdf/chdf/sealed\`](/api/sealed) with zero compiler weight for browser bundles.

## 2. Sealed JSON & NDJSON REST Negotiation (\`createSealedHandler\`)

[\`@chdf/chdf/sealed\`](/api/sealed)'s Web-Fetch gateway serves the exact same sealed endpoint to binary \`SealedClient\` callers **and** standard HTTP/REST clients (\`curl\`, Grafana, webhooks, mobile apps) via content negotiation:

- **Lossless JSON (\`Accept: application/json\` or \`?format=json\`):** Returns \`{ columns, rows, rowCount, meta }\` decoded from \`RowBinaryWithNamesAndTypes\` via \`toSerializableRows()\` so 64-bit integers and \`Decimal\` values never lose precision to IEEE-754 floats.
- **Streaming NDJSON (\`Accept: application/x-ndjson\` or \`?format=ndjson\`):** Streams one JSON object per line incrementally as ClickHouse chunks arrive.
- **Cache safety:** Always emits \`Vary: Accept\`, keys the bounded in-handler LRU \`cache\` by response format, and enforces \`maxResponseBytes\` on both upstream binary bodies and encoded JSON/NDJSON payloads.

\`\`\`ts
import { createSealedHandler } from "@chdf/chdf/sealed";

export const handler = createSealedHandler(endpoints, {
  url: process.env.CLICKHOUSE_URL!,
  cacheableGet: true,
  cache: { maxEntries: 256, maxBytes: 16 * 1024 * 1024 },
  cors: true,
});
\`\`\`

\`\`\`bash
# Query the sealed endpoint directly with curl as JSON or streaming NDJSON:
curl -H "Accept: application/json" "https://api.example.com/chdf/eventsPage?after_seq=100&after_id=9007199254740994"
curl -H "Accept: application/x-ndjson" "https://api.example.com/chdf/eventsPage"
\`\`\`

## 3. Incremental \`RowBinary\` Streaming (\`SealedClient.stream()\`)

When running without the optional [\`@chdf/chdf/arrow\`](/api/arrow) codec (or when sealed with \`format: "row_binary"\`), \`SealedClient.stream()\` decodes \`RowBinaryWithNamesAndTypes\` chunks progressively as network frames arrive — reducing time-to-first-row while preserving \`maxResultRows\`, \`maxResultBytes\`, and mid-stream \`__exception__\` checks (\`L6\`):

\`\`\`ts
import { createSealedClient } from "@chdf/chdf/sealed";

const client = createSealedClient(manifest, { url: "/api/chdf" });
for await (const chunk of client.stream("eventsPage")) {
  console.log(\`Received \${chunk.numRows} rows\`);
}
\`\`\`

## 4. Zero-Dependency React, TanStack Query, SWR & Suspense (\`@chdf/chdf/react\`)

[\`@chdf/chdf/react\`](/api/react) ships zero React runtime imports, zero compiler code, and zero Arrow bytes (~4.9 kB gzipped). Its pure structural factories plug straight into TanStack Query v5, SWR, and React 19 \`use()\`:

\`\`\`ts
import { decodeCursor } from "@chdf/chdf/sealed";
import {
  createSealedResource,
  sealedInfiniteQueryOptions,
  sealedQueryKey,
  sealedQueryOptions,
} from "@chdf/chdf/react";

// 1. Deterministic JSON-safe cache keys (sorted params, tags bigint/Date/Decimal):
const key = sealedQueryKey("eventsSummary", { tenant: "acme" });

// 2. TanStack Query v5 useQuery(...) / SWR compatible descriptor:
const summaryOptions = sealedQueryOptions(client, "eventsSummary", undefined, {
  staleTime: 30_000,
});

// 3. TanStack Query v5 useInfiniteQuery(...) cursor pagination descriptor:
const feedOptions = sealedInfiniteQueryOptions(client, "eventsPage", {
  cursorKeys: ["seq", "event_id"],
  mapCursorParams: (token) => {
    if (!token) return undefined;
    const c = decodeCursor(token);
    return { after_seq: c["seq"]!, after_id: c["event_id"]! };
  },
});

// 4. Lazy L10-pure Suspense / React 19 use(resource.promise) resource:
const summaryResource = createSealedResource(client, "eventsSummary");
\`\`\`

## 5. Expanded Domain Pack Macros (\`ops\`, \`otel\`, \`genai\`, \`analytics\`)

All 9 Wave D4 domain pack transforms support both direct and curried \`.pipe()\` calling, propagate semantic roles, and run cleanly in \`loadPlan({ mode: "safe" })\`:

| Pack | New Transforms | Focus |
| :-- | :-- | :-- |
| [\`@chdf/chdf/packs/ops\`](/packs/ops) | \`ops.replicaHealth\`, \`ops.diskCacheHealth\`, \`ops.dictionaryHealth\` | Replication lag & queue checks, filesystem cache hit rates, dictionary memory & load status |
| [\`@chdf/chdf/packs/otel\`](/packs/otel) | \`otel.counterRate\`, \`otel.histogramQuantiles\` | Counter-reset-safe per-second rates and bucketed histogram quantile estimates |
| [\`@chdf/chdf/packs/genai\`](/packs/genai) | \`genai.retrievalMetrics\`, \`genai.conversationSummary\` | RAG retrieval recall/latency quality and multi-turn conversation cost/token rollups |
| [\`@chdf/chdf/packs/analytics\`](/packs/analytics) | \`analytics.userPaths\`, \`analytics.cohortLtv\` | Ordered N-step user event path discovery and cumulative cohort lifetime value |

- See the end-to-end runnable example: [Sealed REST, Cursors & React](/examples/react-sealed-cursors).
- Full API references: [\`@chdf/chdf/sealed\`](/api/sealed) and [\`@chdf/chdf/react\`](/api/react).

## 6. Typed Clients, Static Bundles, Mosaic & Local Explorer

- **Typed \`createSealedClient<Manifest>()\`:** Pass \`--types ./sealed/manifest.d.ts\` to \`chdf seal\` (or call \`sealedTypesOf()\` in [\`@chdf/chdf/seal\`](/api/seal)) to type-check query aliases, parameter shapes, and result rows end-to-end.
- **Zero-backend static bundles:** Freeze query outputs at build time with \`chdf seal ./queries.ts --target static --static-data ./data.json --out ./sealed\` and run them offline via \`createStaticSealedClient()\` in [\`@chdf/chdf/sealed\`](/api/sealed).
- **TanStack DB descriptors:** [\`@chdf/chdf/react\`](/api/react) includes TanStack DB collection descriptor factories alongside TanStack Query v5, SWR, and React 19 \`use()\`.
- **Cross-filtering & local studio:** Build ratio-safe hybrid pre-agg UIs with [\`@chdf/chdf/mosaic\`](/api/mosaic) (\`createHybridPreaggConnector\`, \`requestToSearchParams\`, \`searchParamsToRequest\`, \`createExploreHandler\`) or run \`npx @chdf/chdf explore\` / \`npx @chdf/chdf studio\` locally.
`,
  );

  write(
    "guide/lakehouse-and-audience.md",
    `# Edge Lakehouse, Dual Execution, Contracts & Audience Views

Combine pure-JS Parquet and Iceberg v1–v3 edge reads with seamless ClickHouse escalation, dual execution against in-memory rows, open semantic/contract standards, expressive query sugar, and CSP-strict provenance-linked reports.

## 1. Pure-JS Parquet & Edge Iceberg (\`@chdf/chdf/parquet\`, \`@chdf/chdf/lake\`)

Read, inspect, and write Parquet purely in JavaScript with zero \`node:*\` imports and zero Wasm via [\`@chdf/chdf/parquet\`](/api/parquet) (\`writeParquet\`, \`readParquetMetadata\`, \`readParquet\`, \`parquetToLocal\`), including pure-TS RFC 1952 \`GZIP\` decoding (\`ADR 0255\`).

For Apache Iceberg v1–v3 tables on object storage or REST catalogs, [\`@chdf/chdf/lake\`](/api/lake) decodes Spark/Trino/Glue/PyIceberg default \`avro.codec = "deflate"\` manifests purely in JS (\`inflateAvroDeflate()\`, \`2.7 kB\` gzip codec-only, \`256 MiB\` zip-bomb guard) and executes manifest, partition, min/max bounds, column projection, and row-group pruning directly over HTTP Range requests with WebCrypto AWS SigV4 / Bearer / OAuth2 auth and lossless \`bigint\` time travel — escalating cleanly to ClickHouse \`icebergS3()\` / \`s3Tables()\` via \`adaptiveExecute()\` whenever edge budgets (\`maxFiles: 16\`, \`maxBytes: 64 MiB\`, \`maxRows: 500k\`) are exceeded.

## 2. Dual Execution (\`externalTable\`, \`joinLocal\`) & Connection Plugins

Join live ClickHouse frames against inline JavaScript arrays, \`Table\`s, or \`LocalFrame\`s using \`externalTable()\` and \`Frame.joinLocal()\` (or \`LocalFrame.joinLocal()\`). Virtual external tables compile cleanly under L8/L11 round-tripping (\`_temporary_and_external_tables\`). Register \`camelCasePlugin()\` or \`tenantRlsPlugin()\` via \`conn.withPlugin()\` to transform identifiers or enforce row-level tenant filters centrally.

## 3. Expressive Query Sugar (\`cols.*\`, \`nest()\`, Multi-Fact CTEs)

Select or transform groups of columns cleanly with \`cols.numeric()\`, \`cols.match()\`, and \`.exclude()\` across \`select()\` and \`assignEach()\`. Roll up nested arrays in a single \`SELECT\` with Malloy-style \`nest()\` (\`groupArrayIf(accurateCast(tuple(...)))\`), and join multiple fact tables safely via fanout-safe multi-fact CTE compilation.

## 4. Open Semantic & Contract Standards (\`@chdf/chdf/ossie\`, \`@chdf/chdf/contracts\`)

- **Apache Ossie / OSI v0.1–v0.2 ([\`@chdf/chdf/ossie\`](/api/ossie)):** Bidirectional \`toOssie()\` / \`fromOssie()\` semantic-layer interchange preserving clock roles, dialects, and \`chdf\` extensions.
- **ODCS v3.2 Data Contracts ([\`@chdf/chdf/contracts\`](/api/contracts)):** Bidirectional \`toOdcs()\` / \`fromOdcs()\` import/export plus single-\`SELECT\` statistical data-quality checks (\`compileDataChecks()\`, \`runDataChecks()\`).

## 5. Provenance-Linked Audience Views (\`@chdf/chdf/audience\`)

Render self-contained, zero-CDN, SHA-256 CSP-strict (zero \`'unsafe-inline'\`) HTML reports with embedded provenance JSON using \`defineAudienceView()\`, \`renderAudienceHtml()\`, or \`npx @chdf/chdf audience build\`. Embed interactive Shadow-DOM exploration with zero \`innerHTML\` via \`defineChdfExploreElement()\` (\`<chdf-explore>\`).

## 6. Cryptographic Analytical Receipts (\`@chdf/chdf/receipt\`)

Mint and verify immutable, hash-chained \`ALLOW\` / \`REFUSE\` proofs using HMAC-SHA256 (sync, L10-pure with explicit \`issuedAt\`) or WebCrypto Ed25519 (async) via [\`@chdf/chdf/receipt\`](/api/receipt) (\`ADR 0256\`). Enable opt-in \`receipts\` auditing on \`createMcpServer()\` to expose \`chdf://receipts/chain\`, and verify offline files/NDJSON streams with \`npx @chdf/chdf verify-receipt\`.

## 7. Incrementalization Planner & Feldera/DBSP SQL (\`@chdf/chdf/seal\`)

Analyze any frame's IR and event-time clock roles with \`planIncrementalization()\` (\`ADR 0257\`) to route deterministically between ClickHouse incremental MVs, ClickHouse refreshable MVs, and Feldera/DBSP ANSI/Calcite SQL (\`emitFelderaSql()\`, L8 double-quoted DDL with \`LATENESS\`, or \`npx @chdf/chdf incremental\`).

- See runnable examples: [Edge Lakehouse, Parquet, Dual-Exec & Contracts](/examples/edge-lakehouse-parquet), [Audience Views, Mosaic & MCP Apps](/examples/audience-and-mcp-apps), and [Cryptographic Receipts & Feldera/DBSP Incrementalization](/examples/receipts-and-incremental).
`,
  );

  // CLI Reference extracted live from `src/cli.ts`
  const cliCommands = [
    "init",
    "eval",
    "pull",
    "diff",
    "migrate",
    "seed",
    "info",
    "describe",
    "head",
    "query",
    "repl",
    "dev",
    "explore",
    "studio",
    "audience",
    "incremental",
    "verify-receipt",
    "mcp",
    "run",
    "explain",
    "top",
    "audit",
    "check",
    "seal",
    "doctor",
    "guide",
  ] as const;
  const globalHelp = getCliHelp(["--help"]);
  const cmdSections = cliCommands.map((cmd) => {
    const usage = getCliHelp([cmd, "--help"]);
    return `## \`chdf ${cmd}\`\n\n\`\`\`text\n${usage}\n\`\`\`\n`;
  });
  write(
    "guide/cli.md",
    `# CLI Reference

Run via installed binary \`chdf <command>\` or \`npx @chdf/chdf <command>\`. Output captured directly from \`src/cli.ts\` across all ${cliCommands.length} commands.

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

Typed query compilation against a single-file \`catalog.ts\` module (\`connectCatalog\`, \`db\`, \`compiled.format()\`, \`table.show()\`) and live execution against [ClickHouse Playground](https://play.clickhouse.com).

## \`examples/node-quickstart/index.ts\`

\`\`\`ts
${readExample("node-quickstart/index.ts")}
\`\`\`

- Generate a single-file \`catalog.ts\` module via \`npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts\` (or scaffold offline via \`npx @chdf/chdf init\`).
- Source directory: [\`examples/node-quickstart/\`](https://github.com/DevinRB/chdf/tree/main/examples/node-quickstart).
`,
  );

  write(
    "examples/mcp-analytics-agent.md",
    `${adaptRepoMarkdown(readExample("mcp-analytics-agent/README.md"), "examples/mcp-analytics-agent/README.md")}

## \`examples/mcp-analytics-agent/index.ts\`

\`\`\`ts
${readExample("mcp-analytics-agent/index.ts")}
\`\`\`

- Source directory: [\`examples/mcp-analytics-agent/\`](https://github.com/DevinRB/chdf/tree/main/examples/mcp-analytics-agent).
`,
  );

  write(
    "examples/ddl-and-writes.md",
    `${adaptRepoMarkdown(readExample("ddl-and-writes/README.md"), "examples/ddl-and-writes/README.md")}

## \`examples/ddl-and-writes/index.ts\`

\`\`\`ts
${readExample("ddl-and-writes/index.ts")}
\`\`\`

- Source directory: [\`examples/ddl-and-writes/\`](https://github.com/DevinRB/chdf/tree/main/examples/ddl-and-writes).
`,
  );

  write(
    "examples/react-sealed-cursors.md",
    `${adaptRepoMarkdown(readExample("react-sealed-cursors/README.md"), "examples/react-sealed-cursors/README.md")}

## \`examples/react-sealed-cursors/index.ts\`

\`\`\`ts
${readExample("react-sealed-cursors/index.ts")}
\`\`\`

- Source directory: [\`examples/react-sealed-cursors/\`](https://github.com/DevinRB/chdf/tree/main/examples/react-sealed-cursors).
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

Run ClickHouse queries in-process over local Parquet files and in-memory rows using zero-schema \`ch.file()\` auto-DESCRIBE, \`fromRows()\` auto-hydration, \`compiled.format()\`, and \`table.show()\` with \`@chdf/chdf/chdb\`, \`@chdf/chdf/io\`, and \`@chdf/chdf/sources\`.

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

Auto-hydrate plain JS rows via \`fromRows()\` + \`toLocal()\` (or query ClickHouse live), preview formatted SQL and tables via \`compiled.format()\` / \`table.show()\`, and export zero-copy Apache Arrow IPC Stream bytes via \`table.toArrow()\` for Python.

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

  write(
    "examples/edge-lakehouse-parquet.md",
    `${adaptRepoMarkdown(readExample("edge-lakehouse-parquet/README.md"), "examples/edge-lakehouse-parquet/README.md")}

## \`examples/edge-lakehouse-parquet/index.ts\`

\`\`\`ts
${readExample("edge-lakehouse-parquet/index.ts")}
\`\`\`

- Source directory: [\`examples/edge-lakehouse-parquet/\`](https://github.com/DevinRB/chdf/tree/main/examples/edge-lakehouse-parquet).
`,
  );

  write(
    "examples/audience-and-mcp-apps.md",
    `${adaptRepoMarkdown(readExample("audience-and-mcp-apps/README.md"), "examples/audience-and-mcp-apps/README.md")}

## \`examples/audience-and-mcp-apps/index.ts\`

\`\`\`ts
${readExample("audience-and-mcp-apps/index.ts")}
\`\`\`

- Source directory: [\`examples/audience-and-mcp-apps/\`](https://github.com/DevinRB/chdf/tree/main/examples/audience-and-mcp-apps).
`,
  );

  write(
    "examples/receipts-and-incremental.md",
    `${adaptRepoMarkdown(readExample("receipts-and-incremental/README.md"), "examples/receipts-and-incremental/README.md")}

## \`examples/receipts-and-incremental/index.ts\`

\`\`\`ts
${readExample("receipts-and-incremental/index.ts")}
\`\`\`

- Source directory: [\`examples/receipts-and-incremental/\`](https://github.com/DevinRB/chdf/tree/main/examples/receipts-and-incremental).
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
        { text: "Zero-Schema Auto-Hydration", link: "/guide/auto-hydration" },
        { text: "Core Concepts", link: "/guide/concepts" },
        { text: "Guardrailed AI & MCP", link: "/guide/mcp-and-ai" },
        { text: "Writes, Refreshable MVs & Backfills", link: "/guide/writes-and-materialized-views" },
        { text: "Schema-as-Code DDL & Migrations", link: "/guide/ddl-and-migrations" },
        { text: "Sealed REST, Streaming & React", link: "/guide/sealed-rest-streaming-react" },
        { text: "Object Storage & Iceberg", link: "/guide/object-storage-and-iceberg" },
        { text: "Lakehouse, Contracts & Audience Views", link: "/guide/lakehouse-and-audience" },
        { text: "Cloud & Bitemporal Cookbook", link: "/guide/cloud-bitemporal-cookbook" },
        { text: "Migrating from Raw SQL", link: "/guide/migration-from-sql" },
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
        { text: "Guardrailed MCP Analytics Agent", link: "/examples/mcp-analytics-agent" },
        { text: "Schema-as-Code DDL & Writes", link: "/examples/ddl-and-writes" },
        { text: "Sealed REST, Cursors & React", link: "/examples/react-sealed-cursors" },
        { text: "S3, R2, S3 Tables & Iceberg", link: "/examples/object-storage" },
        { text: "Edge Lakehouse, Parquet & Contracts", link: "/examples/edge-lakehouse-parquet" },
        { text: "Audience Views, Mosaic & MCP Apps", link: "/examples/audience-and-mcp-apps" },
        { text: "Receipts & Feldera/DBSP", link: "/examples/receipts-and-incremental" },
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

  // ---- 9. AI / LLM Discovery (`public/llms.txt` & `public/llms-full.txt`) ---
  const BASE_URL = "https://devinrb.github.io/chdf";
  const guideItems = sidebar[0]!.items as readonly { readonly text: string; readonly link: string }[];
  const exampleItems = sidebar[1]!.items as readonly { readonly text: string; readonly link: string }[];

  const llmsOverview = [
    "# chdf",
    "",
    `> Typed data models and analytics over ClickHouse in TypeScript and JavaScript (\`@chdf/chdf@${pkg.version}\`, ${surfaceMembers}/${surfaceMembers} contract members, ${runtimeDeps} runtime dependencies, ${subpaths.length} subpath entry points, ${cliCommands.length} CLI commands, ${packNames.length} optional domain packs). One fluent chain compiles offline to one deterministic ClickHouse \`SELECT\`.`,
    "",
    "## Core Guarantees",
    "",
    "- **L8 (Parameterized values & quoted identifiers):** User-supplied values travel out-of-band as typed ClickHouse parameters (`{name:Type}`); every identifier is validated and backtick-quoted — never interpolated into SQL.",
    "- **L10 (Pure synchronous APIs):** Every non-Promise API (builders, `.sql()`, `toLocal()`, `seal()`, `@chdf/chdf/io`, `@chdf/chdf/ddl`, `@chdf/chdf/react`, `@chdf/chdf/audience`) performs zero network, clock, randomness, or storage I/O; network execution happens only on explicit async terminals (`L1`).",
    "- **L11 (Safe untrusted plan loading):** `loadPlan(ir, { mode: \"safe\" })` and `parseSource(text, { mode: \"safe\" })` validate closed IR vocabularies without executing raw SQL; `@chdf/chdf/mcp` keeps `allowSafePlans: false` by default.",
    "- **L12 (Role & causality propagation):** Clock roles (`eventTime`, `knownAt`, `recordedAt`, `entityKeys`), uniqueness proofs, and measure additivity (`additive`, `ratio`, `nonAdditive`) propagate across every verb (`checkCausal()`, `rollup()`, `ledger()`).",
    "- **L15 (Deterministic offline compilation):** `.sql()` is a pure deterministic function of the plan, catalog snapshot, bindings, capabilities, codec, and compiler version (`compiled.format()`).",
    "",
    "## Quick Install & CLI",
    "",
    "```bash",
    "npm install @chdf/chdf",
    "npx @chdf/chdf init --skills --agent all                                 # scaffold project + Claude/Cursor/Codex skills",
    "npx @chdf/chdf eval ./evals/suite.json --snapshot ./catalog.json         # evaluate VQR / golden eval suite offline",
    "npx @chdf/chdf pull --url https://play.clickhouse.com --user play --module catalog.ts",
    "npx @chdf/chdf pull --iceberg-rest https://catalog.example.com/v1 --warehouse analytics --out catalog.json",
    "npx @chdf/chdf query --file trades.csv \"df.filter(r => r.price.gt(10))\"   # one-shot query over files, chdb, or ClickHouse",
    "npx @chdf/chdf repl --local                                              # interactive chdf REPL",
    "npx @chdf/chdf dev --ddl ./schema.sql --queries ./queries.ts --mcp       # local watch loop + embedded chdb proxy",
    "npx @chdf/chdf explore --local                                           # zero-CDN Tufte-slate interactive explorer",
    "npx @chdf/chdf audience build ./view.ts --data ./bundle.json --out ./report.html",
    "npx @chdf/chdf mcp --url https://play.clickhouse.com --user play         # guardrailed MCP JSON-RPC 2.0 + SEP-1865 Apps",
    "npx @chdf/chdf migrate --from prev.json --to next.json [--apply]         # L8-quoted DDL migration plan / apply",
    "npx @chdf/chdf seed --catalog catalog.json --local                       # seed empty local chdb or dev twins",
    "npx @chdf/chdf seal ./queries.ts --target static --static-data ./data.json --out ./sealed",
    "npx @chdf/chdf guide [name] [--search <query>]                           # offline DSL & domain-pack documentation",
    "```",
    "",
    "Guardrailed MCP resources (`@chdf/chdf/mcp`, `npx @chdf/chdf mcp`): `chdf://guide/summary`, `chdf://catalog/schema`, `chdf://models/<name>`, `chdf://manifest/queries`, and SEP-1865 MCP App UI `ui://chdf/explorer` (`text/html;profile=mcp-app`).",
  ].join("\n");

  const llmsTxt = [
    llmsOverview,
    "",
    "## Full Agent Reference & Playground",
    "",
    `- [Complete Single-Read Reference (llms-full.txt)](${BASE_URL}/llms-full.txt): All ${subpaths.length} subpath summaries, all ${cliCommands.length} CLI commands, and the full \`guide()\` reference with all ${packNames.length} domain packs included.`,
    `- [Interactive Playground](${BASE_URL}/play/): Zero-install browser Playground with Monaco TypeScript autocomplete, 11 lessons, 34 standalone recipes, local file import (including \`.parquet\`), and DevTools Console REPL.`,
    "",
    "## Narrative Guides",
    "",
    ...guideItems.map((item) => `- [${item.text}](${BASE_URL}${item.link})`),
    "",
    `## Subpath API Reference (${subpaths.length} Entry Points)`,
    "",
    `- [API Reference Overview](${BASE_URL}/api/): All ${subpaths.length} entry points generated from \`dist/*.d.ts\`.`,
    `- [Core DSL Quick Reference](${BASE_URL}/api/dsl): Every verb, operator, built-in, and terminal.`,
    ...subpaths.map(
      (sp) => `- [\`${sp.importPath}\`](${BASE_URL}/api/${sp.slug}): ${sp.role} (${sp.stability}; ${sp.runtime}; ${sp.budgetLabel}).`,
    ),
    "",
    `## Optional Domain Packs (${packNames.length} Subpaths)`,
    "",
    `- [Domain Packs Overview](${BASE_URL}/packs/): Dual-mode direct & \`.pipe()\` transforms (0 B core overhead).`,
    ...packNames.map((ns) => `- [${PACK_META[ns]!.title}](${BASE_URL}/packs/${ns}): ${PACK_META[ns]!.intro}`),
    "",
    "## Runnable Examples",
    "",
    ...exampleItems.map((item) => `- [${item.text}](${BASE_URL}${item.link})`),
    "",
    `## Error & Advisory Catalog (${allCodes.length} Stable Codes)`,
    "",
    `- [All Error & Advisory Codes](${BASE_URL}/errors/): ${errorEntries.length} error codes (\`E-*\`) and ${advisoryEntries.length} advisory codes (\`A-*\`) with stable per-code URLs at \`${BASE_URL}/errors/<CODE>\`.`,
  ].join("\n");

  write("public/llms.txt", llmsTxt);

  const prevPackDocs = getPackDocs();
  let fullGuideWithPacks: string;
  try {
    registerPackDocs();
    fullGuideWithPacks = guide();
  } finally {
    setPackDocs(prevPackDocs);
  }

  const llmsFullTxt = [
    llmsOverview,
    "",
    `Documentation site: ${BASE_URL}/ · Concise index: ${BASE_URL}/llms.txt · Interactive Playground: ${BASE_URL}/play/ · Error catalog: ${BASE_URL}/errors/`,
    "",
    `## All ${subpaths.length} Subpath Entry Points`,
    "",
    ...subpaths.flatMap((sp) => [
      `### ${sp.importPath}`,
      `- Stability: ${sp.stability} | Runtime: ${sp.runtime} | Footprint: ${sp.budgetLabel}`,
      `- API Docs: ${BASE_URL}/api/${sp.slug}`,
      `- Summary: ${sp.summary}`,
      "",
    ]),
    `## All ${cliCommands.length} CLI Commands (\`chdf\` / \`npx @chdf/chdf\`)`,
    "",
    "### Global Usage",
    "",
    "```text",
    globalHelp,
    "```",
    "",
    ...cliCommands.flatMap((cmd) => [
      `### chdf ${cmd}`,
      "",
      "```text",
      getCliHelp([cmd, "--help"]),
      "```",
      "",
    ]),
    `## Complete DSL & Domain Pack Reference (\`guide()\` with \`@chdf/chdf/guide/packs\`)`,
    "",
    fullGuideWithPacks.trimEnd(),
  ].join("\n");

  write("public/llms-full.txt", llmsFullTxt);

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
