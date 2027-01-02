// chdf — ClickHouse Playground SPA
// Understated paper/ink interactive workbench:
// - 0 ms offline boot from committed catalog snapshot (zero Playground requests on page load)
// - Full Monaco TypeScript IntelliSense with clean ClickHouse hover types
// - Lazy live ClickHouse connection (Playground, Local ClickHouse w/ optional /ch-proxy, or Offline Snapshot)
// - Inline toLocal() zero-network filter & sort, SQL source-map verb highlighting, Provenance, Console, and Seal

// @ts-expect-error CSS side-effect bundled by esbuild
import "./fonts.css";
// @ts-expect-error CSS side-effect bundled by esbuild
import "./styles.css";

import type {
  Advisory,
  AnyFrame,
  Auth,
  Catalog,
  CatalogSnapshot,
  ChDtype,
  ColumnInfo,
  Connection,
  DateTimePrecision,
  DoctorReport,
  LawResult,
  PlanNode,
  QueryBudget,
  QueryProgress,
  ResultColumn,
  ResultMeta,
  SealTarget,
  Table,
  TableInfo,
} from "../../spec/contracts.ts";
import { daysFromCivil, parseDtype } from "../../src/dtype.ts";
import "../../src/guide-packs.ts";
import { functionDocs, searchDocs } from "../../src/guide.ts";
import { asc, catalog, connect, desc, t, toLocal, loadPlan, toSource, wireParams } from "../../src/index.ts";
import { fromArrow, fromCsv, fromJson, fromNdjson, fromTsv, toCsv, toJson } from "../../src/io.ts";
import { readParquet } from "../../src/parquet.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  unwrapDtype,
  type ColumnInit,
} from "../../src/result.ts";
import { connectionSnapshot } from "../../src/connect.ts";
import { createDirectTransport } from "../../src/transport.ts";
import { paramText } from "../../src/wire.ts";

import playgroundSnapshotRaw from "../catalog/playground.catalog.json" with { type: "json" };
import samplesRaw from "../catalog/samples.json" with { type: "json" };

import { renderHeaderSparklineSvg, renderLessonDiagram, renderPruningGaugeSvg } from "./diagrams.ts";
import { createEditor, type EditorDiagnostic, type PlaygroundEditor } from "./editor.ts";
import {
  describeTelemetryGauge,
  detectUniformMidnightUtc,
  foldEnumInToken,
  formatCellDisplay,
  formatClockRole,
  formatCodecLabel,
  formatDomainSummary,
  formatDurationLabel,
  formatElapsedMs,
  formatFrameSourceSummary,
  formatHumanCount,
  formatLawText,
  formatRmvSourceSummary,
  formatTablePreview,
  formatTelemetryLine,
  formatTypeBadge,
  labelForPlanNode,
  shouldShowMicroBar,
  splitMidnightUtc,
  type TelemetryState,
} from "./format.ts";
import { LESSON_PHASES, LESSONS, RECIPES, type Lesson, type Recipe } from "./lessons.ts";
import {
  createDevToolsRepl,
  decodeCodePermalink,
  decodePermalink,
  encodeCodePermalink,
  encodePermalink,
  evaluateOffline,
  evaluateSafeOffline,
  executeLiveCode,
  executeSafeLive,
  formatCatalogTypesDts,
  formatUploadedTypesDts,
  sealFramePreview,
  type CompileOutcome,
  type FormattedSqlSpan,
  type LiveRunOutcome,
} from "./sandbox.ts";
import { CHDF_PKG_VERSION, CHDF_SEALED_GZIP_KB } from "./generated-libs.ts";

// ---- Constants & Static Data ------------------------------------------------

const PLAYGROUND_URL = "https://play.clickhouse.com";
const PLAYGROUND_HOST = "play.clickhouse.com";
const PLAYGROUND_AUTH: Auth = { basic: { user: "play", password: "" } };
const DEFAULT_MAX_SCAN_ROWS = 50_000_000;
const CHDF_VERSION = CHDF_PKG_VERSION;

const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
const SHORTCUT_SUGGEST = IS_MAC ? "⌥Esc" : "Ctrl+Space";
const SHORTCUT_SUGGEST_TITLE = IS_MAC
  ? "Trigger TypeScript autocomplete (⌥Esc or ⌘I)"
  : "Trigger TypeScript autocomplete (Ctrl+Space, Alt+Esc, or Ctrl+I)";
const SHORTCUT_AVAILABLE = IS_MAC ? "⌘K" : "Ctrl+K";
const SHORTCUT_RUN = IS_MAC ? "⌘↵" : "Ctrl+↵";

const STORAGE_THEME_KEY = "chdf.playground.theme";
const STORAGE_VP_THEME_KEY = "vitepress-theme-appearance";
const STORAGE_DONE_KEY = "chdf.playground.completedLessons";
const STORAGE_LOCAL_CONN_KEY = "chdf.playground.localConn";
const STORAGE_SCRATCHPAD_KEY = "chdf.playground.scratchpadDraft";

function readSavedLocalConn(): { url: string; user: string; database: string } {
  const raw = readStorage(STORAGE_LOCAL_CONN_KEY);
  if (!raw) return { url: "http://localhost:8123", user: "default", database: "" };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      url: typeof parsed["url"] === "string" && parsed["url"].trim() ? parsed["url"].trim() : "http://localhost:8123",
      user: typeof parsed["user"] === "string" && parsed["user"].trim() ? parsed["user"].trim() : "default",
      database: typeof parsed["database"] === "string" ? parsed["database"].trim() : "",
    };
  } catch {
    return { url: "http://localhost:8123", user: "default", database: "" };
  }
}

const playgroundSnapshot = playgroundSnapshotRaw as unknown as CatalogSnapshot;
const offlineCatalog: Catalog = catalog(playgroundSnapshot);
const snapshotTableMap: ReadonlyMap<string, TableInfo> = new Map(
  playgroundSnapshot.tables.map((tb) => [`${tb.database}.${tb.table}`, tb]),
);

interface SampleEntry {
  readonly columns: readonly { readonly name: string; readonly typeText: string }[];
  readonly rows: readonly Record<string, string | number | null>[];
  readonly stats: { readonly elapsedMs: number; readonly rowsRead: number; readonly bytesRead: number };
  readonly tableRows: number | null;
  readonly sql: string;
}

const SAMPLES = samplesRaw as unknown as Readonly<Record<string, SampleEntry>>;

type AppMode = "walkthrough" | "scratchpad" | "safe";
type RailSubTab = "guide" | "schema";
type TargetKind = "playground" | "local" | "offline";
type OutputTab = "results" | "sql" | "provenance" | "console" | "seal";
type LocalOp = "contains" | "eq" | "gt" | "lt";

// ---- Small Pure Helpers -----------------------------------------------------

function escHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineCode(text: string): string {
  const parts = text.split(/(`[^`]+`)/g);
  return parts
    .map((part) => {
      if (part.startsWith("`") && part.endsWith("`")) {
        const inner = part.slice(1, -1);
        const cls = inner.length > 28 ? ' class="code-long"' : "";
        return `<code${cls}>${escHtml(inner)}</code>`;
      }
      return escHtml(part);
    })
    .join("");
}

function toFiniteNumericValue(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (v !== null && typeof v === "object" && "unscaled" in v && "scale" in v) {
    const n = Number(String(v));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

function readInitialTheme(): "light" | "dark" {
  const pg = readStorage(STORAGE_THEME_KEY);
  if (pg === "dark" || pg === "light") return pg;
  const vp = readStorage(STORAGE_VP_THEME_KEY);
  if (vp === "dark") return "dark";
  if (vp === "light") return "light";
  if (vp === "auto" && typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function resolveDocsHref(): string {
  if (typeof window === "undefined") return "https://devinrb.github.io/chdf/";
  const path = window.location.pathname;
  if (/\/play\/(?:index\.html)?$/.test(path)) return "../";
  if (/\/play$/.test(path)) return "./";
  return "https://devinrb.github.io/chdf/";
}

function isLocalHttpOrigin(): boolean {
  if (typeof window === "undefined") return false;
  const proto = window.location.protocol;
  if (proto !== "http:" && proto !== "https:") return false;
  const h = window.location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}

function hostOfUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

async function copyText(text: string, btn?: HTMLButtonElement | null): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const orig = btn.textContent;
      btn.textContent = "Copied";
      window.setTimeout(() => {
        if (btn.textContent === "Copied") btn.textContent = orig;
      }, 1200);
    }
  } catch {
    // Clipboard unavailable
  }
}

function formatTableRowCount(rowsText: string | undefined): string {
  if (!rowsText) return "";
  try {
    return formatHumanCount(BigInt(rowsText));
  } catch {
    return rowsText;
  }
}

function isTransientOrRateLimitError(code: string, message: string): boolean {
  const lower = message.toLowerCase();
  return (
    code === "E-STREAM-TRUNCATED" ||
    code === "E-SERVER" && (lower.includes("429") || lower.includes("rate") || lower.includes("too many") || lower.includes("quota") || lower.includes("503") || lower.includes("502")) ||
    lower.includes("failed to fetch") ||
    lower.includes("networkerror") ||
    lower.includes("cors") ||
    lower.includes("load failed") ||
    lower.includes("econnrefused")
  );
}

// ---- Offline Sample -> Immutable chdf TableImpl (for toLocal() parity) ------

function parseSampleDecimal(raw: string, scale: number): DecimalValueImpl {
  const s = raw.trim();
  const neg = s.startsWith("-");
  const body = neg || s.startsWith("+") ? s.slice(1) : s;
  const dot = body.indexOf(".");
  const intPart = dot >= 0 ? body.slice(0, dot) : body;
  const fracPart = dot >= 0 ? body.slice(dot + 1) : "";
  const padded = fracPart.length >= scale ? fracPart.slice(0, scale) : fracPart.padEnd(scale, "0");
  const unscaled = BigInt(`${neg ? "-" : ""}${intPart || "0"}${padded}`);
  return new DecimalValueImpl(unscaled, scale);
}

function parseSampleDate(raw: string): DateValueImpl {
  const m = /^(-?\d+)-(\d{2})-(\d{2})/.exec(raw.trim());
  if (!m) return new DateValueImpl(0);
  const days = Number(daysFromCivil(BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!)));
  return new DateValueImpl(days);
}

function parseSampleInstant(raw: string, precision: DateTimePrecision): InstantValueImpl {
  const ms = Date.parse(raw);
  const safeMs = Number.isNaN(ms) ? 0 : ms;
  const sec = BigInt(Math.trunc(safeMs / 1000));
  const remMs = BigInt(safeMs - Math.trunc(safeMs / 1000) * 1000);
  const factor = 10n ** BigInt(precision);
  const ticks = precision >= 3
    ? sec * factor + remMs * 10n ** BigInt(precision - 3)
    : sec * factor + (remMs * factor) / 1000n;
  return new InstantValueImpl(ticks, precision, "UTC");
}

function coerceSampleCell(raw: string | number | null | undefined, base: ChDtype): unknown {
  if (raw === null || raw === undefined) return null;
  switch (base.kind) {
    case "int":
      if (base.bits >= 64) return BigInt(String(raw));
      return Number(raw);
    case "float":
      return Number(raw);
    case "decimal":
      return parseSampleDecimal(String(raw), base.scale);
    case "date":
      return parseSampleDate(String(raw));
    case "datetime":
      return parseSampleInstant(String(raw), 0);
    case "datetime64":
      return parseSampleInstant(String(raw), base.precision);
    case "bool":
      return raw === "true" || raw === 1;
    default:
      return String(raw);
  }
}

function buildSampleTable(sample: SampleEntry, sampleKey: string): Table {
  const numRows = sample.rows.length;
  const colInits: ColumnInit[] = sample.columns.map((c) => {
    const dtype = parseDtype(c.typeText);
    const base = unwrapDtype(dtype);
    const values: unknown[] = new Array(numRows);
    let nullCount = 0;
    const validity = new Uint8Array((numRows + 7) >> 3);
    for (let i = 0; i < numRows; i++) {
      const coerced = coerceSampleCell(sample.rows[i]?.[c.name], base);
      values[i] = coerced;
      if (coerced === null) {
        nullCount++;
      } else {
        validity[i >> 3]! |= 1 << (i & 7);
      }
    }
    const info: ResultColumn = Object.freeze({ name: c.name, typeText: c.typeText, dtype });
    return {
      info,
      length: numRows,
      nullCount,
      storage: { kind: "nested" as const },
      ...(nullCount > 0 ? { validity } : {}),
      readValue: (r: number) => values[r],
    };
  });

  const meta: ResultMeta = {
    queryId: `offline-${sampleKey}`,
    planHash: "offline-snapshot",
    complete: true,
    order: "total",
    approximate: [],
    cache: "none",
    advice: [],
    stats: {
      source: "server",
      elapsedMs: sample.stats.elapsedMs,
      rowsRead: BigInt(sample.stats.rowsRead),
      bytesRead: BigInt(sample.stats.bytesRead),
    },
    ledger: { laws: [], entries: [] },
  };
  return new TableImpl(numRows, colInits, meta) as unknown as Table;
}

function pickSampleForOutcome(outcome: CompileOutcome | undefined): { readonly key: string; readonly entry: SampleEntry } {
  const tbl = outcome?.primaryTable?.table;
  const method = outcome?.action?.kind === "terminal" ? outcome.action.method : undefined;
  if (tbl === "uk_price_paid" && method === "values") {
    return { key: "uk_price_paid_towns", entry: SAMPLES["uk_price_paid_towns"]! };
  }
  if (tbl === "github_events") {
    return { key: "github_clickhouse_stars", entry: SAMPLES["github_clickhouse_stars"]! };
  }
  if (tbl === "stock") {
    return { key: "stock_aapl_rolling", entry: SAMPLES["stock_aapl_rolling"]! };
  }
  if (tbl === "hackernews" || tbl === "hackernews_history") {
    return { key: "hackernews_stories", entry: SAMPLES["hackernews_stories"]! };
  }
  return { key: "uk_price_paid_by_type", entry: SAMPLES["uk_price_paid_by_type"]! };
}

// ---- SQL Verb Extraction & Highlighted Syntax Renderer ----------------------

interface VerbChipInfo {
  readonly verb: number;
  readonly label: string;
}

function extractVerbChips(outcome: CompileOutcome): readonly VerbChipInfo[] {
  const map = outcome.map;
  if (!map || map.length === 0) return [];

  // Derive chain spine labels matching src/sql.ts verb numbering (0 = leaf scan, N-1 = root)
  const verbLabels = new Map<number, string>();
  const actionFrame =
    outcome.action?.kind === "frame"
      ? outcome.action.frame
      : outcome.action?.kind === "terminal"
        ? outcome.action.frame
        : undefined;
  if (actionFrame) {
    try {
      const chain: PlanNode[] = [];
      let cur: PlanNode | undefined = actionFrame.toIR().root;
      while (cur) {
        chain.push(cur);
        if ("source" in cur) cur = cur.source;
        else if ("left" in cur) cur = cur.left;
        else if ("inputs" in cur) cur = cur.inputs[0];
        else cur = undefined;
      }
      chain.reverse();
      chain.forEach((node, idx) => verbLabels.set(idx, labelForPlanNode(node)));
    } catch {
      // Fallback to generic step labels
    }
  }

  const seen = new Set<number>();
  const chips: VerbChipInfo[] = [];
  for (const span of map) {
    if (seen.has(span.verb)) continue;
    seen.add(span.verb);
    chips.push({ verb: span.verb, label: verbLabels.get(span.verb) ?? `verb #${span.verb}` });
  }
  chips.sort((a, b) => a.verb - b.verb);
  return chips;
}

const SQL_KEYWORDS = new Set([
  "SELECT", "FROM", "WHERE", "GROUP", "BY", "HAVING", "ORDER", "LIMIT", "OFFSET",
  "AS", "AND", "OR", "NOT", "IN", "IS", "NULL", "ASC", "DESC", "NULLS", "FIRST", "LAST",
  "JOIN", "LEFT", "RIGHT", "INNER", "FULL", "OUTER", "SEMI", "ANTI", "ASOF", "ON", "USING",
  "OVER", "PARTITION", "RANGE", "ROWS", "BETWEEN", "PRECEDING", "FOLLOWING", "CURRENT", "ROW",
  "UNBOUNDED", "CASE", "WHEN", "THEN", "ELSE", "END", "DISTINCT", "UNION", "ALL", "CAST",
  "WITH", "EXPLAIN", "ESTIMATE", "DESCRIBE", "FORMAT", "SETTINGS", "FINAL",
]);

function tintSqlChunk(chunk: string): string {
  if (!chunk) return "";
  let out = "";
  let i = 0;
  const n = chunk.length;
  while (i < n) {
    const ch = chunk[i]!;
    // ClickHouse typed parameter slot `{name:Type}`
    if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      let quote: string | null = null;
      while (j < n && depth > 0) {
        const c = chunk[j]!;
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
      const raw = chunk.slice(i, j);
      if (depth === 0 && raw.includes(":")) {
        const folded = foldEnumInToken(raw);
        if (folded) {
          out += `<span class="sql-param sql-param-folded" title="${escHtml(folded.full)}">${escHtml(folded.short)}</span>`;
        } else {
          out += `<span class="sql-param">${escHtml(raw)}</span>`;
        }
      } else {
        out += escHtml(raw);
      }
      i = j;
      continue;
    }
    // Single-quoted string literal
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (chunk[j] === "\\") {
          j += 2;
          continue;
        }
        if (chunk[j] === "'") {
          j++;
          if (chunk[j] === "'") {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out += `<span class="sql-str">${escHtml(chunk.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    // Backtick-quoted identifier
    if (ch === "`") {
      let j = i + 1;
      while (j < n) {
        if (chunk[j] === "`") {
          j++;
          if (chunk[j] === "`") {
            j++;
            continue;
          }
          break;
        }
        j++;
      }
      out += `<span class="sql-ident">${escHtml(chunk.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    // Word / SQL keyword
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(chunk[j]!)) j++;
      const word = chunk.slice(i, j);
      if (SQL_KEYWORDS.has(word)) {
        out += `<span class="sql-kw">${escHtml(word)}</span>`;
      } else {
        out += escHtml(word);
      }
      i = j;
      continue;
    }
    // Numeric literal
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(chunk[j]!)) j++;
      out += `<span class="sql-num">${escHtml(chunk.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    out += escHtml(ch);
    i++;
  }
  return out;
}

function renderHighlightedSql(sql: string, spans: readonly FormattedSqlSpan[], activeVerb: number | null): string {
  if (spans.length === 0) {
    return tintSqlChunk(sql);
  }
  if (activeVerb !== null) {
    const rawRanges = spans
      .filter((s) => s.verb === activeVerb && s.end > s.start)
      .map((s) => [Math.max(0, Math.min(sql.length, s.start)), Math.max(0, Math.min(sql.length, s.end))] as const)
      .sort((a, b) => a[0] - b[0]);

    if (rawRanges.length > 0) {
      const merged: [number, number][] = [];
      for (const [start, end] of rawRanges) {
        const last = merged[merged.length - 1];
        if (last && start <= last[1]) {
          if (end > last[1]) last[1] = end;
        } else {
          merged.push([start, end]);
        }
      }
      let out = "";
      let cursor = 0;
      for (const [start, end] of merged) {
        if (start > cursor) out += tintSqlChunk(sql.slice(cursor, start));
        out += `<mark class="sql-hl sql-stage-hit" data-sql-verb="${activeVerb}">${tintSqlChunk(sql.slice(start, end))}</mark>`;
        cursor = end;
      }
      if (cursor < sql.length) out += tintSqlChunk(sql.slice(cursor));
      return out;
    }
  }

  // Non-overlapping stage spans for bidirectional hover/click from SQL -> verb pill
  const sorted = spans
    .filter((s) => s.end > s.start)
    .map((s) => ({ verb: s.verb, start: Math.max(0, Math.min(sql.length, s.start)), end: Math.max(0, Math.min(sql.length, s.end)) }))
    .sort((a, b) => a.start - b.start || (a.end - a.start) - (b.end - b.start));

  let out = "";
  let cursor = 0;
  for (const seg of sorted) {
    if (seg.start < cursor) continue;
    if (seg.start > cursor) out += tintSqlChunk(sql.slice(cursor, seg.start));
    out += `<span class="sql-stage-hit" data-sql-verb="${seg.verb}">${tintSqlChunk(sql.slice(seg.start, seg.end))}</span>`;
    cursor = seg.end;
  }
  if (cursor < sql.length) out += tintSqlChunk(sql.slice(cursor));
  return out;
}

// ---- Lightweight TS / JSON Syntax Tinting (Seal Tab) ------------------------

const TS_SNIPPET_KEYWORDS = new Set([
  "import", "from", "with", "export", "const", "let", "await", "async",
  "for", "of", "in", "return", "function", "type", "new", "true", "false", "null",
]);

function tintCodeSnippet(text: string, lang: "ts" | "json"): string {
  if (!text) return "";
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (lang === "ts") {
      // Line comment
      if (ch === "/" && text[i + 1] === "/") {
        let j = i + 2;
        while (j < n && text[j] !== "\n") j++;
        out += `<span class="code-comment">${escHtml(text.slice(i, j))}</span>`;
        i = j;
        continue;
      }
      // Block comment
      if (ch === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        const j = end >= 0 ? end + 2 : n;
        out += `<span class="code-comment">${escHtml(text.slice(i, j))}</span>`;
        i = j;
        continue;
      }
    }
    // Quoted string (and JSON object keys)
    if (ch === '"' || (lang === "ts" && (ch === "'" || ch === "`"))) {
      let j = i + 1;
      while (j < n) {
        if (text[j] === "\\") {
          j += 2;
          continue;
        }
        if (text[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      const raw = text.slice(i, j);
      if (lang === "json") {
        let k = j;
        while (k < n && (text[k] === " " || text[k] === "\t")) k++;
        const isKey = text[k] === ":";
        out += `<span class="${isKey ? "sql-kw" : "sql-str"}">${escHtml(raw)}</span>`;
      } else {
        out += `<span class="sql-str">${escHtml(raw)}</span>`;
      }
      i = j;
      continue;
    }
    // Identifiers / keywords
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(text[j]!)) j++;
      const word = text.slice(i, j);
      if (lang === "ts" && TS_SNIPPET_KEYWORDS.has(word)) {
        out += `<span class="sql-kw">${escHtml(word)}</span>`;
      } else if (lang === "json" && (word === "true" || word === "false" || word === "null")) {
        out += `<span class="sql-param">${escHtml(word)}</span>`;
      } else {
        out += escHtml(word);
      }
      i = j;
      continue;
    }
    // Numeric literals
    if (/[0-9]/.test(ch) || (ch === "-" && i + 1 < n && /[0-9]/.test(text[i + 1]!))) {
      let j = i + 1;
      while (j < n && /[0-9.eE+-]/.test(text[j]!)) j++;
      out += `<span class="sql-num">${escHtml(text.slice(i, j))}</span>`;
      i = j;
      continue;
    }
    out += escHtml(ch);
    i++;
  }
  return out;
}

// ---- Sealed Client Code Snippet Builder -------------------------------------

function buildSealedClientSnippet(alias: string, target: SealTarget, paramNames: readonly string[]): string {
  const paramsObj =
    paramNames.length > 0
      ? `, {\n  ${paramNames.map((p) => `${p}: /* bound value */`).join(",\n  ")}\n}`
      : "";
  if (target === "static") {
    return [
      `// Zero-backend static browser client (${CHDF_SEALED_GZIP_KB} gzipped, SHA-256 verified)`,
      `import { createStaticSealedClient } from "@chdf/chdf/sealed";`,
      `import bundle from "./static-bundle.json" with { type: "json" };`,
      ``,
      `const client = createStaticSealedClient(bundle, {`,
      `  baseUrl: "https://cdn.example.com/chdf-static/", // optional when datasets are baked inline`,
      `});`,
      ``,
      `const table = await client.run(${JSON.stringify(alias)}${paramsObj});`,
      `for (const row of table.rows()) console.log(row);`,
    ].join("\n");
  }
  if (target === "mv") {
    return [
      `// Apply server artifacts mv.sql (and backfill.sql) to ClickHouse first,`,
      `// then query the MV-backed manifest directly via @chdf/chdf/sealed (${CHDF_SEALED_GZIP_KB} gzipped)`,
      `import { createSealedClient } from "@chdf/chdf/sealed";`,
      `import manifest from "./manifest.json" with { type: "json" };`,
      ``,
      `const client = createSealedClient(manifest, {`,
      `  url: "https://your-clickhouse.example.com",`,
      `});`,
      ``,
      `const table = await client.run(${JSON.stringify(alias)}${paramsObj});`,
      `for (const row of table.rows()) console.log(row);`,
    ].join("\n");
  }
  const endpoint = target === "direct" ? "https://your-clickhouse.example.com" : "https://api.example.com";
  return [
    `// Compiler-free browser client (${CHDF_SEALED_GZIP_KB} gzipped, zero SQL in browser bundle)`,
    `import { createSealedClient } from "@chdf/chdf/sealed";`,
    `import manifest from "./manifest.json" with { type: "json" };`,
    ``,
    `const client = createSealedClient(manifest, {`,
    `  url: ${JSON.stringify(endpoint)},`,
    `});`,
    ``,
    `const table = await client.run(${JSON.stringify(alias)}${paramsObj});`,
    `for (const row of table.rows()) console.log(row);`,
  ].join("\n");
}

// ---- Main Application State & Controller ------------------------------------

class PlaygroundApp {
  readonly #root: HTMLElement;
  #editor!: PlaygroundEditor;

  // UI state
  #theme: "light" | "dark" = readInitialTheme();
  #mode: AppMode = "walkthrough";
  #railSubTab: RailSubTab = "guide";
  #railCollapsed = false;
  #target: TargetKind = "playground";
  #budgetEnabled = true;
  #cacheEnabled = true;
  #activeTab: OutputTab = "sql";

  // Local ClickHouse settings (non-secret URL/user/database persisted in localStorage)
  #localUrl = readSavedLocalConn().url;
  #localUser = readSavedLocalConn().user;
  #localDatabase = readSavedLocalConn().database;
  #localPassword = "";
  #localUseProxy = isLocalHttpOrigin();

  // Active catalog snapshot (restored to playgroundSnapshot when leaving Local ClickHouse)
  #activeSnapshot: CatalogSnapshot = playgroundSnapshot;
  #activeCatalog: Catalog = offlineCatalog;
  #activeTableMap: ReadonlyMap<string, TableInfo> = snapshotTableMap;

  // Lazy connection cache
  #liveConn: Connection | null = null;
  #liveConnKey = "";
  #doctorReport: DoctorReport | null = null;

  // Lessons & progress
  #activeLessonIdx = 0;
  #completedLessons: Set<string>;
  #hadBudgetBlock = false;
  #usedLocalMode = false;
  #openedSealTab = false;
  #openedProvenanceTab = false;
  #expandedTables = new Set<string>(["default.uk_price_paid"]);

  // Query state
  #paramValues: Record<string, string> = {};
  #diagnostics: readonly EditorDiagnostic[] = [];
  #compileOutcome: CompileOutcome | undefined;
  #liveOutcome: LiveRunOutcome | undefined;
  #uploadedFile: { readonly name: string; readonly table: Table } | null = null;
  #baseTable: Table | null = null;
  #displayTable: Table | null = null;
  #localFilterCol = "";
  #localFilterOp: LocalOp = "contains";
  #localFilterVal = "";
  #localSortCol = "";
  #localSortDir: "asc" | "desc" = "desc";
  #localError = "";

  // SQL & Seal UI state
  #pinnedVerb: number | null = null;
  #hoverVerb: number | null = null;
  #sealTarget: SealTarget = "endpoints";

  // Execution & telemetry state
  #running = false;
  #abortCtrl: AbortController | null = null;
  #streamTimer: number | null = null;
  #telemetryText = "";
  #telemetryClass: "" | "streaming" | "budget-stop" | "error" = "";
  #lastQueryTelemetry: TelemetryState | null = null;

  // DOM refs
  #elTopbar!: HTMLElement;
  #elLocalConnBar!: HTMLElement;
  #elRail!: HTMLElement;
  #elRailHeader!: HTMLElement;
  #elRailBody!: HTMLElement;
  #elDatasetLabel!: HTMLElement;
  #elRunBtn!: HTMLButtonElement;
  #elCancelBtn!: HTMLButtonElement;
  #elParamBar!: HTMLElement;
  #elEditorWrap!: HTMLElement;
  #elEditorMount!: HTMLElement;
  #elSchemaStrip!: HTMLElement;
  #elTelemetryBar!: HTMLElement;
  #elTelemetryText!: HTMLElement;
  #elTelemetryProgress!: HTMLElement;
  #elOutputTabs!: HTMLElement;
  #elPanelResults!: HTMLElement;
  #elPanelSql!: HTMLElement;
  #elPanelProvenance!: HTMLElement;
  #elPanelConsole!: HTMLElement;
  #elPanelSeal!: HTMLElement;
  #elDoctorModal!: HTMLElement;
  #elDoctorBody!: HTMLElement;
  #elAvailableModal!: HTMLElement;
  #elAvailableSearch!: HTMLInputElement;
  #elAvailableBody!: HTMLElement;

  #compileDebounce: number | null = null;

  constructor(root: HTMLElement) {
    this.#root = root;
    this.#completedLessons = this.#loadCompletedLessons();
    this.#applyTheme();
    this.#buildShell();
    this.#initEditor();
    if (!this.#loadFromLocationHash()) {
      this.#loadLesson(0, false);
    }
    window.addEventListener("hashchange", () => {
      this.#loadFromLocationHash();
    });
    const syncExternalTheme = (): void => {
      const next = readInitialTheme();
      if (next !== this.#theme) {
        this.#theme = next;
        const themeBtn = this.#elTopbar?.querySelector<HTMLButtonElement>("#theme-toggle");
        if (themeBtn) themeBtn.textContent = this.#theme === "dark" ? "Light" : "Dark";
        this.#applyTheme();
      }
    };
    window.addEventListener("pageshow", syncExternalTheme);
    window.addEventListener("storage", (ev) => {
      if (ev.key === STORAGE_THEME_KEY || ev.key === STORAGE_VP_THEME_KEY) {
        syncExternalTheme();
      }
    });
    this.#exposeDebugHook();
    this.#exposeDevToolsConsole();
  }

  /**
   * Decode an untrusted `#plan=<base64url>` permalink on arrival in Safe Mode (L11, §12.3):
   * validates strictly with `loadPlan(..., { mode: "safe" })`, displays canonical source + SQL + ledger
   * with zero network requests, and never executes until the user explicitly clicks Run.
   */
  #loadFromLocationHash(): boolean {
    const hash = window.location.hash || "";
    // 1. Strict Safe Mode `#plan=` always takes precedence and stays isolated (L11, §12.3, zero eval, zero network).
    const planMatch = /(?:^#|&)plan=([^&]+)/.exec(hash);
    if (planMatch?.[1]) {
      this.#setWorkspaceMode("safe", false);
      try {
        const plan = decodePermalink(decodeURIComponent(planMatch[1]));
        const src = toSource(plan);
        this.#editor.setValue(src);
        this.#liveOutcome = undefined;
        this.#baseTable = null;
        this.#displayTable = null;
        this.#compileOffline();
        this.#setActiveTab("sql", false);
        this.#renderResultsPanel();
        if (this.#compileOutcome?.ok) {
          this.#setTelemetryRaw(
            `Safe Mode permalink loaded (plan ${(this.#compileOutcome.planHash ?? "").slice(0, 12)} · 0 network) — inspect SQL & Provenance before clicking Run`,
            "",
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#editor.setValue("");
        this.#compileOutcome = {
          ok: false,
          compileMs: 0,
          catalogVersion: this.#activeCatalog.catalogVersion,
          error: { code: "E-IR", message: msg, kind: "chdf" },
        };
        this.#setTelemetryRaw(`Permalink rejected in Safe Mode · ${msg}`, "error");
        this.#renderSqlPanel();
        this.#renderProvenancePanel();
        this.#renderResultsPanel();
      }
      return true;
    }

    // 2. Shareable TypeScript `#code=<base64url>` permalink (compiles offline, never auto-executes on arrival).
    const codeMatch = /(?:^#|&)code=([^&]+)/.exec(hash);
    if (codeMatch?.[1]) {
      this.#setWorkspaceMode("scratchpad", false);
      try {
        const code = decodeCodePermalink(decodeURIComponent(codeMatch[1]));
        this.#editor.setValue(code);
        this.#liveOutcome = undefined;
        this.#baseTable = null;
        this.#displayTable = null;
        this.#compileOffline();
        this.#setActiveTab("sql", false);
        this.#renderResultsPanel();
        this.#setTelemetryRaw("Shared TypeScript permalink loaded · 0 network — inspect SQL before clicking Run", "");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#setTelemetryRaw(`Invalid #code= permalink · ${msg}`, "error");
      }
      return true;
    }

    // 3. Curated `#lesson=<id>` deep link (matches either a Walkthrough lesson or a Scratchpad recipe).
    const lessonMatch = /(?:^#|&)lesson=([^&]+)/.exec(hash);
    if (lessonMatch?.[1]) {
      const targetId = decodeURIComponent(lessonMatch[1]).trim();
      const lessonIdx = LESSONS.findIndex((l) => l.id === targetId);
      if (lessonIdx >= 0) {
        this.#setWorkspaceMode("walkthrough", false);
        this.#loadLesson(lessonIdx, false);
        return true;
      }
      const recipe = RECIPES.find((r) => r.id === targetId);
      if (recipe) {
        this.#setWorkspaceMode("scratchpad", false);
        this.#editor.setValue(recipe.code);
        this.#elDatasetLabel.textContent = recipe.table;
        this.#liveOutcome = undefined;
        this.#baseTable = null;
        this.#displayTable = null;
        this.#compileOffline();
        this.#setActiveTab("sql", false);
        this.#renderResultsPanel();
        this.#setTelemetryRaw(`Loaded preset "${recipe.title}" · 0 network`, "");
        return true;
      }
    }

    return false;
  }

  #setWorkspaceMode(next: AppMode, populateSafeFromCurrent = true): void {
    const prev = this.#mode;
    this.#mode = next;
    const btnWalk = this.#elTopbar.querySelector<HTMLButtonElement>("#mode-walkthrough");
    const btnScratch = this.#elTopbar.querySelector<HTMLButtonElement>("#mode-scratchpad");
    const btnSafe = this.#elTopbar.querySelector<HTMLButtonElement>("#mode-safe");
    btnWalk?.setAttribute("aria-pressed", String(next === "walkthrough"));
    btnScratch?.setAttribute("aria-pressed", String(next === "scratchpad"));
    btnSafe?.setAttribute("aria-pressed", String(next === "safe"));
    this.#railSubTab = next === "walkthrough" ? "guide" : "schema";
    if (next === "safe" && prev !== "safe" && populateSafeFromCurrent) {
      const currentSrc = this.#compileOutcome?.rawCanonicalSource;
      if (currentSrc) this.#editor.setValue(currentSrc);
      this.#compileOffline();
    } else if (next !== "safe" && prev === "safe") {
      this.#compileOffline();
    }
    this.#renderRail();
  }

  #loadCompletedLessons(): Set<string> {
    const raw = readStorage(STORAGE_DONE_KEY);
    if (!raw) return new Set();
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed.filter((x): x is string => typeof x === "string")) : new Set();
    } catch {
      return new Set();
    }
  }

  #saveCompletedLessons(): void {
    writeStorage(STORAGE_DONE_KEY, JSON.stringify([...this.#completedLessons]));
  }

  #applyTheme(): void {
    document.documentElement.dataset["theme"] = this.#theme;
    this.#editor?.setTheme(this.#theme);
  }

  #activeLesson(): Lesson {
    return LESSONS[this.#activeLessonIdx] ?? LESSONS[0]!;
  }

  // ---- Shell DOM Construction -----------------------------------------------

  #buildShell(): void {
    const canProxy = isLocalHttpOrigin();
    const docsHref = resolveDocsHref();
    const docsExternal = docsHref.startsWith("https://") ? ' target="_blank" rel="noopener noreferrer"' : "";
    this.#root.innerHTML = `
      <header class="topbar" id="topbar">
        <button type="button" class="btn btn-ghost icon-btn" id="rail-toggle-btn" title="Toggle sidebar" aria-label="Toggle sidebar" aria-expanded="true">☰</button>
        <a class="brand" href="${escHtml(docsHref)}"${docsExternal} title="chdf documentation">
          <span class="brand-name">chdf</span>
          <span class="brand-version">${CHDF_VERSION}</span>
        </a>
        <span class="topbar-dot" aria-hidden="true">·</span>
        <a class="link-btn" data-testid="docs-link" href="${escHtml(docsHref)}"${docsExternal} title="chdf Guide &amp; API Reference">Docs</a>
        <span class="topbar-dot" aria-hidden="true">·</span>
        <div class="inline-switch" role="group" aria-label="Workspace mode">
          <button type="button" data-testid="mode-walkthrough" id="mode-walkthrough" aria-pressed="true">Walkthrough</button>
          <button type="button" data-testid="mode-scratchpad" id="mode-scratchpad" aria-pressed="false">Scratchpad</button>
          <button type="button" data-testid="mode-safe" id="mode-safe" aria-pressed="false" title="Safe Mode (§12.3): canonical source or IR JSON only, zero JS eval">Safe</button>
        </div>
        <div class="topbar-spacer"></div>
        <span class="select-wrap">
          <select class="control-select" data-testid="target-select" id="target-select" aria-label="Execution target">
            <option value="playground">ClickHouse Playground</option>
            <option value="local">Local ClickHouse</option>
            <option value="offline">Offline Snapshot</option>
          </select>
          <span class="select-caret" aria-hidden="true">▾</span>
        </span>
        <label class="check-toggle" title="Enforce 50M row EXPLAIN ESTIMATE preflight budget guard">
          <input type="checkbox" data-testid="budget-toggle" id="budget-toggle" checked>
          <span>Budget 50M</span>
        </label>
        <label class="check-toggle" title="Cache identical results in client memory for 5 minutes">
          <input type="checkbox" data-testid="cache-toggle" id="cache-toggle" checked>
          <span>Cache 5m</span>
        </label>
        <span class="topbar-dot" aria-hidden="true">·</span>
        <button type="button" class="link-btn" data-testid="share-btn" id="share-btn" title="Copy a shareable permalink (#plan= in Safe Mode, #code= otherwise)">Share</button>
        <span class="topbar-dot" aria-hidden="true">·</span>
        <button type="button" class="link-btn" data-testid="doctor-btn" id="doctor-btn">Doctor</button>
        <span class="topbar-dot" aria-hidden="true">·</span>
        <button type="button" class="link-btn" data-testid="theme-toggle" id="theme-toggle">${this.#theme === "dark" ? "Light" : "Dark"}</button>
      </header>

      <div class="local-conn-bar hidden" id="local-conn-bar">
        <label class="inline-field">
          <span>URL</span>
          <input type="text" id="local-url-input" value="${escHtml(this.#localUrl)}" style="width: 175px">
        </label>
        <label class="inline-field">
          <span>User</span>
          <input type="text" id="local-user-input" value="${escHtml(this.#localUser)}" style="width: 86px">
        </label>
        <label class="inline-field">
          <span>Password</span>
          <input type="password" id="local-pass-input" value="" placeholder="(empty)" style="width: 96px">
        </label>
        <label class="inline-field">
          <span>Database</span>
          <input type="text" id="local-db-input" value="${escHtml(this.#localDatabase)}" placeholder="default" style="width: 88px">
        </label>
        <label class="check-toggle" title="${canProxy ? "Route requests through local demo/server.ts /ch-proxy to avoid CORS headers" : "/ch-proxy is only available when running via local npm run demo server"}">
          <input type="checkbox" id="local-proxy-toggle" ${this.#localUseProxy ? "checked" : ""} ${canProxy ? "" : "disabled"}>
          <span>Use /ch-proxy</span>
        </label>
        <button type="button" class="btn btn-sm" id="local-test-btn" data-testid="local-test-btn">Test Connection</button>
        <span class="conn-status-note" id="local-conn-note">${canProxy ? "Connects lazily on Run Live or Doctor" : "CORS hint: run npm run demo locally for /ch-proxy or enable add_http_cors_header=1"}</span>
      </div>

      <div class="shell">
        <aside class="rail" id="rail" data-testid="walkthrough-rail">
          <div class="rail-header" id="rail-header"></div>
          <div class="rail-body rail-body-folio" id="rail-body"></div>
        </aside>

        <main class="workspace">
          <div class="editor-toolbar">
            <span class="dataset-label" id="dataset-label">default.uk_price_paid</span>
            <div class="toolbar-spacer"></div>
            <button type="button" class="link-btn" data-testid="available-btn" id="available-btn" title="Show available tables, columns, models, and helpers (${SHORTCUT_AVAILABLE})">Available <span class="kbd-hint">${SHORTCUT_AVAILABLE}</span></button>
            <span class="topbar-dot" aria-hidden="true">·</span>
            <button type="button" class="link-btn" id="autocomplete-btn" title="${SHORTCUT_SUGGEST_TITLE}">Autocomplete <span class="kbd-hint">${SHORTCUT_SUGGEST}</span></button>
            <button type="button" class="btn btn-sm" data-testid="explain-btn" id="explain-btn" title="Run ClickHouse EXPLAIN on the compiled query">Explain</button>
            <button type="button" class="btn btn-danger btn-sm" data-testid="cancel-btn" id="cancel-btn" style="display:none">Cancel</button>
            <button type="button" class="btn btn-primary" data-testid="run-btn" id="run-btn">Run Live <span class="kbd-hint">${SHORTCUT_RUN}</span></button>
          </div>

          <div class="param-bar hidden" id="param-bar"></div>

          <div class="editor-wrap" id="editor-wrap">
            <div class="editor-container" data-testid="editor-container" id="editor-container"></div>
          </div>
          <div class="editor-resizer" id="editor-resizer" title="Drag to resize editor"></div>

          <div class="schema-strip" data-testid="schema-strip" id="schema-strip"></div>

          <div class="telemetry-bar" data-testid="telemetry-bar" id="telemetry-bar">
            <span class="telemetry-text" id="telemetry-text"></span>
            <div class="telemetry-progress" id="telemetry-progress"></div>
          </div>

          <div class="output-tabs" id="output-tabs" role="tablist">
            <button type="button" class="output-tab" role="tab" id="tab-results" data-tab="results" data-testid="tab-results" aria-selected="false">Results</button>
            <button type="button" class="output-tab" role="tab" id="tab-sql" data-tab="sql" data-testid="tab-sql" aria-selected="true">SQL</button>
            <button type="button" class="output-tab" role="tab" id="tab-provenance" data-tab="provenance" data-testid="tab-provenance" aria-selected="false">Provenance</button>
            <button type="button" class="output-tab" role="tab" id="tab-console" data-tab="console" data-testid="tab-console" aria-selected="false">Console</button>
            <button type="button" class="output-tab" role="tab" id="tab-seal" data-tab="seal" data-testid="tab-seal" aria-selected="false">Seal</button>
          </div>

          <div class="output-body">
            <section class="panel" role="tabpanel" aria-labelledby="tab-results" data-testid="panel-results" id="panel-results"></section>
            <section class="panel active" role="tabpanel" aria-labelledby="tab-sql" data-testid="panel-sql" id="panel-sql"></section>
            <section class="panel" role="tabpanel" aria-labelledby="tab-provenance" data-testid="panel-provenance" id="panel-provenance"></section>
            <section class="panel" role="tabpanel" aria-labelledby="tab-console" data-testid="panel-console" id="panel-console"></section>
            <section class="panel" role="tabpanel" aria-labelledby="tab-seal" data-testid="panel-seal" id="panel-seal"></section>
          </div>
        </main>
      </div>

      <div class="modal-backdrop hidden" id="doctor-modal" role="dialog" aria-modal="true" aria-labelledby="doctor-modal-title">
        <div class="modal">
          <div class="modal-header">
            <h2 class="modal-title" id="doctor-modal-title">Connection Doctor</h2>
            <button type="button" class="btn btn-sm" id="doctor-close-btn">Close</button>
          </div>
          <div class="modal-body" id="doctor-body"></div>
        </div>
      </div>

      <div class="modal-backdrop hidden" data-testid="available-modal" id="available-modal" role="dialog" aria-modal="true" aria-labelledby="available-modal-title">
        <div class="modal modal-wide">
          <div class="modal-header">
            <h2 class="modal-title" id="available-modal-title">What’s Available</h2>
            <span class="available-hint">Click any item to insert at cursor · Esc to close</span>
            <button type="button" class="btn btn-sm" id="available-close-btn">Close</button>
          </div>
          <div class="available-search-bar">
            <input type="search" class="available-search" data-testid="available-search" id="available-search" placeholder="Filter models, tables, columns, values, or verbs…" autocomplete="off" spellcheck="false">
          </div>
          <div class="modal-body available-body" id="available-body"></div>
        </div>
      </div>
    `;

    this.#elTopbar = this.#root.querySelector("#topbar")!;
    this.#elLocalConnBar = this.#root.querySelector("#local-conn-bar")!;
    this.#elRail = this.#root.querySelector("#rail")!;
    this.#elRailHeader = this.#root.querySelector("#rail-header")!;
    this.#elRailBody = this.#root.querySelector("#rail-body")!;
    this.#elDatasetLabel = this.#root.querySelector("#dataset-label")!;
    this.#elRunBtn = this.#root.querySelector("#run-btn")!;
    this.#elCancelBtn = this.#root.querySelector("#cancel-btn")!;
    this.#elParamBar = this.#root.querySelector("#param-bar")!;
    this.#elEditorWrap = this.#root.querySelector("#editor-wrap")!;
    this.#elEditorMount = this.#root.querySelector("#editor-container")!;
    this.#elSchemaStrip = this.#root.querySelector("#schema-strip")!;
    this.#elTelemetryBar = this.#root.querySelector("#telemetry-bar")!;
    this.#elTelemetryText = this.#root.querySelector("#telemetry-text")!;
    this.#elTelemetryProgress = this.#root.querySelector("#telemetry-progress")!;
    this.#elOutputTabs = this.#root.querySelector("#output-tabs")!;
    this.#elPanelResults = this.#root.querySelector("#panel-results")!;
    this.#elPanelSql = this.#root.querySelector("#panel-sql")!;
    this.#elPanelProvenance = this.#root.querySelector("#panel-provenance")!;
    this.#elPanelConsole = this.#root.querySelector("#panel-console")!;
    this.#elPanelSeal = this.#root.querySelector("#panel-seal")!;
    this.#elDoctorModal = this.#root.querySelector("#doctor-modal")!;
    this.#elDoctorBody = this.#root.querySelector("#doctor-body")!;
    this.#elAvailableModal = this.#root.querySelector("#available-modal")!;
    this.#elAvailableSearch = this.#root.querySelector("#available-search")!;
    this.#elAvailableBody = this.#root.querySelector("#available-body")!;

    this.#wireTopbarEvents();
    this.#wireResizer();
    this.#wireTabEvents();
    this.#wireModalEvents();
    this.#wireLocalFileDrop();
  }

  #wireLocalFileDrop(): void {
    this.#elPanelResults.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    });
    this.#elPanelResults.addEventListener("drop", (e) => {
      e.preventDefault();
      const file = e.dataTransfer?.files?.[0];
      if (file) void this.#importLocalFile(file);
    });
  }

  #openLocalFilePicker(): void {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv,.tsv,.json,.ndjson,.jsonl,.arrow,.ipc,.parquet,.pqt";
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) void this.#importLocalFile(file);
    });
    input.click();
  }

  async #importLocalFile(file: File): Promise<void> {
    const t0 = performance.now();
    try {
      const lower = file.name.toLowerCase();
      let table: Table;
      if (lower.endsWith(".parquet") || lower.endsWith(".pqt")) {
        table = await readParquet(await file.arrayBuffer());
      } else if (lower.endsWith(".arrow") || lower.endsWith(".ipc")) {
        table = fromArrow(await file.arrayBuffer());
      } else {
        const text = await file.text();
        if (lower.endsWith(".tsv") || lower.endsWith(".tab")) table = fromTsv(text);
        else if (lower.endsWith(".ndjson") || lower.endsWith(".jsonl")) table = fromNdjson(text);
        else if (lower.endsWith(".json")) table = fromJson(text);
        else table = fromCsv(text);
      }
      const elapsedMs = Math.max(0.1, Math.round((performance.now() - t0) * 10) / 10);
      const rows: Record<string, unknown>[] = [];
      for (const r of table.rows()) {
        rows.push(r);
        if (rows.length >= 2000) break;
      }
      this.#uploadedFile = { name: file.name, table };
      this.#editor.setUploadedTypes(formatUploadedTypesDts(table, file.name));
      this.#baseTable = table;
      this.#displayTable = table;
      this.#lastQueryTelemetry = null;
      this.#resetLocalFilterState();
      this.#liveOutcome = {
        ok: true,
        kind: "table",
        elapsedMs,
        table,
        rows,
        columns: table.columns,
        meta: table.meta,
        consoleText: `Loaded ${file.name} locally (${table.numRows} rows × ${table.columns.length} cols, 0 B network) — globals \`uploaded\` and \`uploadedFrame\` ready in editor\n${formatTablePreview(table, { maxRows: Math.min(table.numRows, 25) })}`,
      };
      this.#setTelemetry({
        mode: "local",
        resultRows: table.numRows,
        elapsedMs,
      });
      this.#compileOffline();
      this.#setActiveTab("results");
      this.#renderResultsPanel();
      this.#renderConsolePanel();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#localError = `Failed to load ${file.name}: ${msg}`;
      this.#setTelemetryRaw(`File import error · ${msg}`, "error");
      this.#renderResultsPanel();
    }
  }

  #downloadCurrentTable(format: "csv" | "json"): void {
    const tbl = this.#displayTable ?? this.#baseTable;
    if (!tbl) return;
    const content = format === "csv" ? toCsv(tbl) : toJson(tbl, { pretty: true });
    const mime = format === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8";
    const blob = new Blob([content], { type: mime });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = `chdf-result.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }

  #wireTopbarEvents(): void {
    const railToggleBtn = this.#elTopbar.querySelector<HTMLButtonElement>("#rail-toggle-btn")!;
    railToggleBtn.addEventListener("click", () => {
      this.#railCollapsed = !this.#railCollapsed;
      this.#elRail.classList.toggle("collapsed", this.#railCollapsed);
      railToggleBtn.setAttribute("aria-expanded", String(!this.#railCollapsed));
      window.setTimeout(() => this.#editor.layout(), 20);
    });

    const btnWalk = this.#elTopbar.querySelector<HTMLButtonElement>("#mode-walkthrough")!;
    const btnScratch = this.#elTopbar.querySelector<HTMLButtonElement>("#mode-scratchpad")!;
    const btnSafe = this.#elTopbar.querySelector<HTMLButtonElement>("#mode-safe")!;
    btnWalk.addEventListener("click", () => this.#setWorkspaceMode("walkthrough"));
    btnScratch.addEventListener("click", () => this.#setWorkspaceMode("scratchpad"));
    btnSafe.addEventListener("click", () => this.#setWorkspaceMode("safe"));

    const targetSelect = this.#elTopbar.querySelector<HTMLSelectElement>("#target-select")!;
    targetSelect.addEventListener("change", () => {
      this.#setTarget(targetSelect.value as TargetKind);
    });

    const budgetToggle = this.#elTopbar.querySelector<HTMLInputElement>("#budget-toggle")!;
    budgetToggle.addEventListener("change", () => {
      this.#budgetEnabled = budgetToggle.checked;
    });

    const cacheToggle = this.#elTopbar.querySelector<HTMLInputElement>("#cache-toggle")!;
    cacheToggle.addEventListener("change", () => {
      this.#cacheEnabled = cacheToggle.checked;
    });

    const themeBtn = this.#elTopbar.querySelector<HTMLButtonElement>("#theme-toggle")!;
    themeBtn.addEventListener("click", () => {
      this.#theme = this.#theme === "light" ? "dark" : "light";
      writeStorage(STORAGE_THEME_KEY, this.#theme);
      writeStorage(STORAGE_VP_THEME_KEY, this.#theme);
      themeBtn.textContent = this.#theme === "dark" ? "Light" : "Dark";
      this.#applyTheme();
    });

    this.#elTopbar.querySelector<HTMLButtonElement>("#share-btn")!.addEventListener("click", (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      const base = `${window.location.origin}${window.location.pathname}`;
      try {
        if (this.#mode === "safe" && this.#compileOutcome?.canonicalPlanJson) {
          const url = `${base}#plan=${encodePermalink(this.#compileOutcome.canonicalPlanJson)}`;
          void copyText(url, btn);
        } else {
          const url = `${base}#code=${encodeCodePermalink(this.#editor.getValue())}`;
          void copyText(url, btn);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#setTelemetryRaw(`Could not create share link · ${msg}`, "error");
      }
    });

    this.#elTopbar.querySelector("#doctor-btn")!.addEventListener("click", () => {
      void this.#openDoctorModal();
    });

    // Local ClickHouse connection controls
    const urlInput = this.#elLocalConnBar.querySelector<HTMLInputElement>("#local-url-input")!;
    const userInput = this.#elLocalConnBar.querySelector<HTMLInputElement>("#local-user-input")!;
    const passInput = this.#elLocalConnBar.querySelector<HTMLInputElement>("#local-pass-input")!;
    const dbInput = this.#elLocalConnBar.querySelector<HTMLInputElement>("#local-db-input")!;
    const proxyToggle = this.#elLocalConnBar.querySelector<HTMLInputElement>("#local-proxy-toggle")!;
    const testBtn = this.#elLocalConnBar.querySelector<HTMLButtonElement>("#local-test-btn")!;
    const resetLocalConn = (): void => {
      this.#localUrl = urlInput.value.trim() || "http://localhost:8123";
      this.#localUser = userInput.value.trim() || "default";
      this.#localDatabase = dbInput.value.trim();
      this.#localPassword = passInput.value;
      this.#localUseProxy = proxyToggle.checked;
      writeStorage(STORAGE_LOCAL_CONN_KEY, JSON.stringify({
        url: this.#localUrl,
        user: this.#localUser,
        database: this.#localDatabase,
      }));
      if (this.#liveConnKey.startsWith("local:")) {
        void this.#liveConn?.disconnect().catch(() => {});
        this.#liveConn = null;
        this.#liveConnKey = "";
        this.#doctorReport = null;
      }
    };
    urlInput.addEventListener("change", resetLocalConn);
    userInput.addEventListener("change", resetLocalConn);
    passInput.addEventListener("change", resetLocalConn);
    dbInput.addEventListener("change", resetLocalConn);
    proxyToggle.addEventListener("change", resetLocalConn);
    testBtn.addEventListener("click", async () => {
      resetLocalConn();
      const note = this.#elLocalConnBar.querySelector("#local-conn-note");
      testBtn.disabled = true;
      if (note) note.textContent = "Testing connection…";
      try {
        const conn = await this.#getLiveConnection();
        if (note) note.textContent = `Connected · ClickHouse ${conn.capabilities.serverVersion}`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (note) note.textContent = `Connection failed: ${msg}`;
      } finally {
        testBtn.disabled = false;
      }
    });

    // Editor toolbar
    const availableBtn = this.#root.querySelector("#available-btn")!;
    availableBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    availableBtn.addEventListener("click", () => {
      this.#openAvailableModal();
    });
    const autocompleteBtn = this.#root.querySelector("#autocomplete-btn")!;
    autocompleteBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });
    autocompleteBtn.addEventListener("click", () => {
      this.#editor.triggerSuggest();
    });
    this.#root.querySelector("#explain-btn")!.addEventListener("click", () => {
      void this.#explainCurrent();
    });
    this.#elRunBtn.addEventListener("click", () => {
      void this.#runCurrent();
    });
    this.#elCancelBtn.addEventListener("click", () => {
      this.#abortCtrl?.abort();
    });
  }

  #wireResizer(): void {
    const resizer = this.#root.querySelector<HTMLElement>("#editor-resizer")!;
    resizer.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const startY = e.clientY;
      const startH = this.#elEditorWrap.getBoundingClientRect().height;
      resizer.classList.add("dragging");

      const onMove = (ev: MouseEvent): void => {
        const nextH = Math.max(120, Math.min(window.innerHeight * 0.62, startH + (ev.clientY - startY)));
        this.#elEditorWrap.style.height = `${Math.round(nextH)}px`;
        this.#editor.layout();
      };
      const onUp = (): void => {
        resizer.classList.remove("dragging");
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  #wireTabEvents(): void {
    const buttons = this.#elOutputTabs.querySelectorAll<HTMLButtonElement>(".output-tab");
    buttons.forEach((btn) => {
      btn.addEventListener("click", () => {
        const tab = btn.dataset["tab"] as OutputTab | undefined;
        if (tab) this.#setActiveTab(tab);
      });
    });
  }

  #wireModalEvents(): void {
    this.#root.querySelector("#doctor-close-btn")!.addEventListener("click", () => {
      this.#elDoctorModal.classList.add("hidden");
    });
    this.#elDoctorModal.addEventListener("click", (e) => {
      if (e.target === this.#elDoctorModal) this.#elDoctorModal.classList.add("hidden");
    });

    const closeAvailable = (): void => {
      this.#elAvailableModal.classList.add("hidden");
      this.#editor?.focus();
    };
    this.#root.querySelector("#available-close-btn")!.addEventListener("click", closeAvailable);
    this.#elAvailableModal.addEventListener("click", (e) => {
      if (e.target === this.#elAvailableModal) closeAvailable();
    });
    this.#elAvailableSearch.addEventListener("input", () => {
      this.#renderAvailableBody(this.#elAvailableSearch.value);
    });

    window.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (this.#elAvailableModal.classList.contains("hidden")) {
          this.#openAvailableModal();
        } else {
          closeAvailable();
        }
        return;
      }
      if (e.key === "Escape") {
        if (!this.#elAvailableModal.classList.contains("hidden")) {
          closeAvailable();
        } else if (!this.#elDoctorModal.classList.contains("hidden")) {
          this.#elDoctorModal.classList.add("hidden");
        }
      }
    });
  }

  #initEditor(): void {
    this.#editor = createEditor(this.#elEditorMount, {
      initialValue: LESSONS[0]!.starterCode,
      theme: this.#theme,
      onChange: () => {
        if (this.#compileDebounce !== null) window.clearTimeout(this.#compileDebounce);
        this.#compileDebounce = window.setTimeout(() => {
          this.#compileDebounce = null;
          this.#compileOffline();
        }, 70);
      },
      onRun: () => {
        void this.#runCurrent();
      },
      onOpenAvailable: () => {
        this.#openAvailableModal();
      },
      onDiagnostics: (diags) => {
        this.#diagnostics = diags;
        this.#renderSchemaStrip();
      },
    });
  }

  // ---- Target & Lazy Connection Management ----------------------------------

  #setActiveSnapshot(next: CatalogSnapshot): void {
    const isPlayground = next === playgroundSnapshot;
    if (this.#activeSnapshot === next) return;
    this.#activeSnapshot = next;
    this.#activeCatalog = isPlayground ? offlineCatalog : catalog(next);
    this.#activeTableMap = isPlayground
      ? snapshotTableMap
      : new Map(next.tables.map((tb) => [`${tb.database}.${tb.table}`, tb]));
    this.#editor?.setCatalogTypes(
      isPlayground ? null : formatCatalogTypesDts(next, { typeName: "Playground", contracts: "chdf", docs: true }),
    );
    if (!isPlayground && !next.tables.some((tb) => this.#expandedTables.has(`${tb.database}.${tb.table}`))) {
      this.#expandedTables.clear();
      const first = next.tables[0];
      if (first) this.#expandedTables.add(`${first.database}.${first.table}`);
    }
    this.#exposeDevToolsConsole(true);
    this.#compileOffline();
    this.#renderRail();
    if (!this.#elAvailableModal.classList.contains("hidden")) {
      this.#renderAvailableBody(this.#elAvailableSearch.value);
    }
  }

  #setTarget(next: TargetKind): void {
    this.#target = next;
    const select = this.#elTopbar.querySelector<HTMLSelectElement>("#target-select")!;
    if (select.value !== next) select.value = next;
    this.#elLocalConnBar.classList.toggle("hidden", next !== "local");
    this.#elRunBtn.innerHTML =
      next === "offline"
        ? `Run Snapshot <span class="kbd-hint">${SHORTCUT_RUN}</span>`
        : `Run Live <span class="kbd-hint">${SHORTCUT_RUN}</span>`;
    if (next === "playground" || next === "offline") {
      this.#setActiveSnapshot(playgroundSnapshot);
    }
  }

  async #getLiveConnection(): Promise<Connection> {
    if (this.#target === "playground") {
      const key = `playground:${PLAYGROUND_URL}`;
      if (this.#liveConn && this.#liveConnKey === key) {
        this.#setActiveSnapshot(playgroundSnapshot);
        return this.#liveConn;
      }
      if (this.#liveConn) {
        await this.#liveConn.disconnect().catch(() => {});
        this.#liveConn = null;
      }
      const conn = await connect({
        url: PLAYGROUND_URL,
        auth: PLAYGROUND_AUTH,
        snapshot: playgroundSnapshot,
        cache: { memoryBytes: 32 * 1024 * 1024 },
        idleTimeout: "25s",
      });
      this.#liveConn = conn;
      this.#liveConnKey = key;
      this.#doctorReport = conn.doctor();
      this.#setActiveSnapshot(playgroundSnapshot);
      return conn;
    }

    // Local ClickHouse target
    const key = `local:${this.#localUrl}:${this.#localUser}:${this.#localDatabase}:${this.#localPassword}:${this.#localUseProxy}`;
    if (this.#liveConn && this.#liveConnKey === key) {
      const snap = connectionSnapshot(this.#liveConn);
      if (snap) this.#setActiveSnapshot(snap);
      return this.#liveConn;
    }
    if (this.#liveConn) {
      await this.#liveConn.disconnect().catch(() => {});
      this.#liveConn = null;
    }

    const auth: Auth | undefined = this.#localUser
      ? { basic: { user: this.#localUser, password: this.#localPassword } }
      : undefined;

    const useProxy = this.#localUseProxy && isLocalHttpOrigin();
    const proxyFetch: typeof globalThis.fetch | undefined = useProxy
      ? (input, init) => {
          const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const proxyUrl = new URL("./ch-proxy", window.location.href);
          proxyUrl.searchParams.set("target", raw);
          return globalThis.fetch(proxyUrl.href, init);
        }
      : undefined;

    const transport = createDirectTransport({
      url: this.#localUrl,
      ...(auth ? { auth } : {}),
      idleTimeout: "25s",
      ...(proxyFetch ? { fetch: proxyFetch } : {}),
    });

    const conn = await connect({
      url: this.#localUrl,
      ...(auth ? { auth } : {}),
      ...(this.#localDatabase ? { database: this.#localDatabase } : {}),
      transport,
      cache: { memoryBytes: 32 * 1024 * 1024 },
      idleTimeout: "25s",
    });
    this.#liveConn = conn;
    this.#liveConnKey = key;
    this.#doctorReport = conn.doctor();

    const snap = connectionSnapshot(conn);
    if (snap) this.#setActiveSnapshot(snap);

    const note = this.#elLocalConnBar.querySelector("#local-conn-note");
    if (note) {
      const tblPart = snap ? ` · ${snap.tables.length} tables` : "";
      note.textContent = `Connected · ClickHouse ${conn.capabilities.serverVersion}${tblPart}`;
    }
    return conn;
  }

  async #explainCurrent(): Promise<void> {
    if (!this.#compileOutcome?.ok || !this.#compileOutcome.canonicalPlanJson) {
      this.#setTelemetryRaw("Compile a valid query first before running Explain.", "error");
      return;
    }
    this.#setTelemetryRaw("Running ClickHouse EXPLAIN…", "");
    try {
      const conn = await this.#getLiveConnection();
      const plan = loadPlan(this.#compileOutcome.canonicalPlanJson, { mode: this.#mode === "safe" ? "safe" : "trusted" });
      const explainRes = await conn.frame(plan).explain({ indexes: true });
      const text = typeof explainRes === "string"
        ? explainRes
        : Array.isArray((explainRes as { lines?: readonly string[] }).lines)
          ? (explainRes as { lines: readonly string[] }).lines.join("\n")
          : JSON.stringify(explainRes, null, 2);
      this.#liveOutcome = { ok: true, kind: "explain", elapsedMs: 0, text, rows: [], columns: [], consoleText: text };
      this.#setActiveTab("results", false);
      this.#renderResultsPanel();
      this.#setTelemetryRaw("EXPLAIN indexes = 1 complete", "");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#setTelemetryRaw(`Explain failed · ${msg}`, "error");
    }
  }

  #activeBudget(): QueryBudget {
    return this.#budgetEnabled
      ? { maxScanRows: DEFAULT_MAX_SCAN_ROWS, maxSeconds: 15, maxResultRows: 50_000 }
      : { maxSeconds: 20, maxResultRows: 50_000 };
  }

  // ---- Lesson & Recipe Loading ----------------------------------------------

  #loadLesson(idx: number, focusEditor = true): void {
    this.#activeLessonIdx = Math.max(0, Math.min(idx, LESSONS.length - 1));
    const lesson = this.#activeLesson();
    this.#paramValues = { ...(lesson.defaultParams ?? {}) };
    this.#liveOutcome = undefined;
    this.#baseTable = null;
    this.#displayTable = null;
    this.#resetLocalFilterState();
    this.#pinnedVerb = null;
    this.#hoverVerb = null;
    this.#hadBudgetBlock = false;
    this.#usedLocalMode = false;
    this.#openedSealTab = false;
    this.#openedProvenanceTab = false;

    this.#editor.setValue(lesson.starterCode);
    if (focusEditor) this.#editor.focus();

    this.#compileOffline();
    this.#setActiveTab(lesson.defaultInspectorTab ?? "sql", false);
    this.#renderRail();
    const folio = this.#elRailBody.querySelector<HTMLElement>(".lesson-folio");
    if (folio) folio.scrollTop = 0;
    this.#elRailBody.scrollTop = 0;
    this.#renderResultsPanel();
    this.#renderConsolePanel();
  }

  #loadRecipe(recipe: Recipe): void {
    this.#paramValues = { ...(recipe.defaultParams ?? {}) };
    this.#liveOutcome = undefined;
    this.#baseTable = null;
    this.#displayTable = null;
    this.#resetLocalFilterState();
    this.#pinnedVerb = null;
    this.#hoverVerb = null;

    this.#editor.setValue(recipe.code);
    this.#editor.focus();
    this.#compileOffline();
    this.#setActiveTab("sql", false);
    this.#renderResultsPanel();
    this.#renderConsolePanel();
  }

  #checkActiveLessonCompletion(): void {
    const lesson = this.#activeLesson();
    if (this.#completedLessons.has(lesson.id)) return;
    const ok = lesson.checkComplete({
      code: this.#editor.getValue(),
      ...(this.#compileOutcome ? { compile: this.#compileOutcome } : {}),
      ...(this.#liveOutcome ? { liveRun: this.#liveOutcome } : {}),
      hadBudgetBlock: this.#hadBudgetBlock,
      usedLocalMode: this.#usedLocalMode,
      openedSealTab: this.#openedSealTab,
      openedProvenanceTab: this.#openedProvenanceTab,
    });
    if (ok) {
      this.#completedLessons.add(lesson.id);
      this.#saveCompletedLessons();
      this.#renderRail();
    }
  }

  // ---- Offline Compilation (0 ms, Zero Network) -----------------------------

  #compileOffline(): void {
    if (this.#mode === "scratchpad") {
      writeStorage(STORAGE_SCRATCHPAD_KEY, this.#editor.getValue());
    }
    const code = this.#editor.getValue();
    const outcome =
      this.#mode === "safe"
        ? evaluateSafeOffline(code, this.#activeCatalog, this.#paramValues)
        : evaluateOffline(
            code,
            (tsCode) => this.#editor.transpileSync(tsCode),
            this.#activeCatalog,
            this.#paramValues,
            this.#uploadedFile?.table ?? null,
          );
    this.#compileOutcome = outcome;

    // Update editor caption strip (table + MergeTree sorting key — avoids repeating row count from telemetry)
    if (outcome.primaryTable) {
      const fullName = `${outcome.primaryTable.database}.${outcome.primaryTable.table}`;
      const tblInfo = this.#activeTableMap.get(fullName);
      const keyPart = tblInfo?.sortingKey.length ? ` · ORDER BY (${tblInfo.sortingKey.join(", ")})` : "";
      const safePart = this.#mode === "safe" ? " · Safe Mode (no eval)" : "";
      this.#elDatasetLabel.innerHTML = `${escHtml(fullName)}${keyPart ? `<span class="dataset-key">${escHtml(keyPart)}</span>` : ""}${safePart ? `<span class="dataset-key">${escHtml(safePart)}</span>` : ""}`;
      this.#elDatasetLabel.title = `${fullName}${keyPart}${safePart}`;
    } else if (this.#mode === "safe") {
      this.#elDatasetLabel.textContent = "Safe Mode · canonical source or IR JSON only (no JS eval)";
      this.#elDatasetLabel.title = "Safe Mode (§12.3): no JS eval";
    } else if (this.#mode === "walkthrough") {
      const l = this.#activeLesson();
      const tblInfo = this.#activeTableMap.get(l.table);
      const keyPart = tblInfo?.sortingKey.length ? ` · ORDER BY (${tblInfo.sortingKey.join(", ")})` : "";
      this.#elDatasetLabel.innerHTML = `${escHtml(l.table)}${keyPart ? `<span class="dataset-key">${escHtml(keyPart)}</span>` : ""}`;
      this.#elDatasetLabel.title = `${l.table}${keyPart}`;
    } else {
      this.#elDatasetLabel.textContent = "scratchpad";
      this.#elDatasetLabel.title = "scratchpad";
    }

    // Update telemetry to quiet typing state unless actively streaming
    if (!this.#running) {
      if (outcome.ok) {
        this.#setTelemetry({
          mode: "typing",
          ...(outcome.primaryTable ? { tableName: outcome.primaryTable.table } : {}),
          ...(outcome.primaryTable?.rows !== undefined ? { tableRows: outcome.primaryTable.rows } : {}),
          compileMs: outcome.compileMs,
          advisoryCount: outcome.advisories?.length ?? 0,
        });
      } else if (outcome.error) {
        this.#setTelemetryRaw(`${outcome.error.code} · ${outcome.error.message}`, "error");
      }
    }

    this.#renderParamBar();
    this.#renderSchemaStrip();
    this.#renderSqlPanel();
    this.#renderProvenancePanel();
    this.#renderConsolePanel();
    this.#renderSealPanel();

    // If offline compile produced an E-VALUE / E-TYPE / E-NAME error, reflect it cleanly in Results when no live run is active
    if (!outcome.ok && !this.#liveOutcome) {
      this.#renderResultsPanel();
    }

    this.#checkActiveLessonCompletion();
  }

  // ---- Live / Offline Snapshot Execution ------------------------------------

  async #runCurrent(): Promise<void> {
    if (this.#running) return;
    const code = this.#editor.getValue();

    // Ensure offline metadata is fresh first
    this.#compileOffline();

    if (this.#target === "offline") {
      this.#runOfflineSnapshot();
      return;
    }

    this.#running = true;
    this.#abortCtrl = new AbortController();
    this.#elRunBtn.disabled = true;
    this.#elCancelBtn.style.display = "inline-flex";
    this.#setActiveTab("results", false);

    const startMs = performance.now();
    let lastProgress: QueryProgress | undefined;
    const updateStreamingBar = (): void => {
      const elapsed = performance.now() - startMs;
      this.#setTelemetry(
        {
          mode: "streaming",
          ...(lastProgress?.rowsRead !== undefined ? { rowsRead: lastProgress.rowsRead } : {}),
          ...(lastProgress?.totalRowsToRead !== undefined ? { totalRows: lastProgress.totalRowsToRead } : {}),
          ...(lastProgress?.bytesRead !== undefined ? { bytesRead: lastProgress.bytesRead } : {}),
          elapsedMs: elapsed,
        },
        lastProgress?.rowsRead !== undefined && lastProgress?.totalRowsToRead && lastProgress.totalRowsToRead > 0n
          ? Math.min(100, Number((lastProgress.rowsRead * 100n) / lastProgress.totalRowsToRead))
          : null,
      );
    };

    updateStreamingBar();
    this.#streamTimer = window.setInterval(updateStreamingBar, 100);

    try {
      const conn = await this.#getLiveConnection();
      const budget = this.#activeBudget();

      let live: LiveRunOutcome;
      if (this.#mode === "safe") {
        live = await executeSafeLive(code, conn, {
          boundParams: this.#paramValues,
          budget,
          useCache: this.#cacheEnabled,
          signal: this.#abortCtrl.signal,
          onProgress: (p) => {
            lastProgress = p;
            updateStreamingBar();
          },
        });
      } else {
        const jsCode = await this.#editor.transpileCurrent();
        live = await executeLiveCode(code, () => jsCode, conn, {
          boundParams: this.#paramValues,
          budget,
          useCache: this.#cacheEnabled,
          signal: this.#abortCtrl.signal,
          uploadedTable: this.#uploadedFile?.table ?? null,
          onProgress: (p) => {
            lastProgress = p;
            updateStreamingBar();
          },
        });
      }

      this.#liveOutcome = live;
      this.#baseTable = live.table ?? null;
      this.#displayTable = live.table ?? null;
      this.#resetLocalFilterState();

      if (live.ok) {
        const host = this.#target === "playground" ? PLAYGROUND_HOST : hostOfUrl(this.#localUrl);
        if (live.meta?.cache === "memory" || live.meta?.cache === "inflight" || live.meta?.cache === "persistent") {
          this.#setTelemetry({
            mode: "cache",
            resultRows: live.rows.length,
            tier: live.meta.cache,
            elapsedMs: live.elapsedMs,
          });
        } else {
          this.#setTelemetry({
            mode: "live",
            resultRows: live.rows.length,
            ...(live.primaryTable?.rows !== undefined ? { tableRows: live.primaryTable.rows } : {}),
            ...(live.stats?.rowsRead !== undefined ? { rowsRead: live.stats.rowsRead } : {}),
            ...(live.stats?.bytesRead !== undefined ? { bytesRead: live.stats.bytesRead } : {}),
            elapsedMs: live.stats?.elapsedMs ?? live.elapsedMs,
            ...(live.codec ? { codecLabel: formatCodecLabel(live.codec) } : {}),
            complete: live.meta?.complete ?? true,
            host,
          });
        }
      } else if (live.error?.code === "E-BUDGET" && live.error.estimate) {
        this.#hadBudgetBlock = true;
        this.#setTelemetry({
          mode: "budget-stop",
          estimatedRows: live.error.estimate.rows,
          ...(budget.maxScanRows !== undefined ? { budgetRows: budget.maxScanRows } : {}),
          elapsedMs: live.elapsedMs,
        });
      } else if (live.error) {
        this.#setTelemetryRaw(`${live.error.code} · ${live.error.message}`, "error");
      }

      this.#renderResultsPanel();
      this.#renderConsolePanel();
      this.#checkActiveLessonCompletion();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isAbort = this.#abortCtrl?.signal.aborted === true;
      const codeStr = isAbort ? "CANCELLED" : "E-NETWORK";
      const elapsedMs = performance.now() - startMs;
      this.#liveOutcome = {
        ok: false,
        kind: "error",
        elapsedMs,
        rows: [],
        columns: [],
        consoleText: `${codeStr}: ${msg}`,
        error: {
          code: codeStr,
          message: isAbort ? "Query cancelled by user." : msg,
          ...(!isAbort
            ? { suggestion: "Check network connectivity or switch to Offline Snapshot mode to continue exploring without a live server." }
            : {}),
          kind: "runtime",
        },
      };
      this.#baseTable = null;
      this.#displayTable = null;
      this.#setTelemetryRaw(`${codeStr} · ${isAbort ? "query cancelled" : msg}`, "error");
      this.#renderResultsPanel();
      this.#renderConsolePanel();
    } finally {
      this.#running = false;
      this.#abortCtrl = null;
      if (this.#streamTimer !== null) {
        window.clearInterval(this.#streamTimer);
        this.#streamTimer = null;
      }
      this.#elRunBtn.disabled = false;
      this.#elCancelBtn.style.display = "none";
      this.#elTelemetryBar.classList.remove("streaming", "indeterminate");
    }
  }

  #runOfflineSnapshot(): void {
    this.#setActiveTab("results", false);
    const compile = this.#compileOutcome;
    if (compile && !compile.ok && compile.error) {
      this.#liveOutcome = {
        ok: false,
        kind: "error",
        elapsedMs: compile.compileMs,
        rows: [],
        columns: [],
        consoleText: `${compile.error.code}: ${compile.error.message}`,
        error: compile.error,
      };
      this.#baseTable = null;
      this.#displayTable = null;
      this.#setTelemetryRaw(`${compile.error.code} · ${compile.error.message}`, "error");
      this.#renderResultsPanel();
      this.#renderConsolePanel();
      return;
    }

    const localTable = compile?.action?.kind === "local" ? compile.action.table : null;
    const sampleTable =
      localTable ??
      (() => {
        const { key, entry } = pickSampleForOutcome(compile);
        return buildSampleTable(entry, key);
      })();
    const rows: Record<string, unknown>[] = [];
    for (const r of sampleTable.rows()) rows.push(r);

    this.#baseTable = sampleTable;
    this.#displayTable = sampleTable;
    this.#resetLocalFilterState();
    this.#liveOutcome = {
      ok: true,
      kind: "table",
      elapsedMs: compile?.compileMs ?? 0,
      table: sampleTable,
      rows,
      columns: sampleTable.columns,
      meta: sampleTable.meta,
      stats: sampleTable.meta.stats,
      ...(compile?.primaryTable ? { primaryTable: compile.primaryTable } : {}),
      consoleText: formatTablePreview(sampleTable, { maxRows: Math.min(sampleTable.numRows, 25) }),
    };

    this.#setTelemetry(
      localTable !== null
        ? {
            mode: "local",
            resultRows: sampleTable.numRows,
            elapsedMs: compile?.compileMs ?? 0,
          }
        : {
            mode: "offline",
            sampleRows: sampleTable.numRows,
            compileMs: compile?.compileMs ?? 0,
          },
    );
    this.#renderResultsPanel();
    this.#renderConsolePanel();
    this.#checkActiveLessonCompletion();
  }

  // ---- Inline Local Mode (`toLocal()`, 0 B network) -------------------------

  #resetLocalFilterState(): void {
    this.#localFilterCol = "";
    this.#localFilterOp = "contains";
    this.#localFilterVal = "";
    this.#localSortCol = "";
    this.#localSortDir = "desc";
    this.#localError = "";
  }

  #isLocalTransformActive(): boolean {
    return this.#localFilterVal.trim().length > 0 || this.#localSortCol.length > 0;
  }

  #defaultLocalOpForCol(colName: string): LocalOp {
    if (!colName) return "contains";
    const col = this.#baseTable?.columns.find((c) => c.name === colName);
    if (!col) return "contains";
    const base = unwrapDtype(col.dtype);
    return base.kind === "string" || base.kind === "enum" ? "contains" : "gt";
  }

  #syncLocalBarControls(): void {
    const active = this.#isLocalTransformActive();
    const total = this.#baseTable?.numRows ?? 0;
    const shown = this.#displayTable?.numRows ?? total;
    const opSel = this.#elPanelResults.querySelector<HTMLSelectElement>("#local-op");
    if (opSel) {
      opSel.disabled = !this.#localFilterCol;
      opSel.value = this.#localFilterCol ? this.#localFilterOp : "contains";
    }
    const valInput = this.#elPanelResults.querySelector<HTMLInputElement>("#local-val");
    if (valInput) {
      valInput.placeholder = this.#localFilterCol
        ? `filter ${this.#localFilterCol}…`
        : `Search ${total} fetched rows…`;
    }
    const dirBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-sort-dir");
    if (dirBtn) {
      dirBtn.textContent = this.#localSortDir;
      dirBtn.classList.toggle("hidden", !this.#localSortCol);
    }
    const statusEl = this.#elPanelResults.querySelector<HTMLElement>("#local-status");
    if (statusEl) {
      statusEl.textContent = active ? `${shown} / ${total} · 0 B` : "";
      statusEl.classList.toggle("hidden", !active);
    }
    const resetSep = this.#elPanelResults.querySelector<HTMLElement>("#local-reset-sep");
    if (resetSep) resetSep.classList.toggle("hidden", !active);
    const resetBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-reset-btn");
    if (resetBtn) resetBtn.classList.toggle("hidden", !active);
    const errEl = this.#elPanelResults.querySelector<HTMLElement>("#local-err");
    if (errEl) errEl.textContent = this.#localError;
  }

  #applyLocalTransform(): void {
    if (!this.#baseTable) return;
    const t0 = performance.now();
    this.#localError = "";

    const valStr = this.#localFilterVal.trim();
    if (!valStr && !this.#localSortCol) {
      this.#displayTable = this.#baseTable;
      if (this.#lastQueryTelemetry) {
        this.#setTelemetry(this.#lastQueryTelemetry);
      }
      this.#syncLocalBarControls();
      this.#renderResultsTableOnly();
      return;
    }

    try {
      let lf = toLocal(this.#baseTable);
      if (valStr) {
        if (!this.#localFilterCol) {
          const needle = valStr.toLowerCase();
          const cols = this.#baseTable.columns;
          lf = lf.filter((r) => {
            let combined: unknown = null;
            for (const colInfo of cols) {
              const base = unwrapDtype(colInfo.dtype);
              const colRef = r[colInfo.name] as unknown as {
                str?: { lower(): { str: { contains(v: string): unknown } } };
                fillNull?(v: string): { str: { lower(): { str: { contains(v: string): unknown } } } };
                cast(spec: unknown): {
                  fillNull(v: string): { str: { lower(): { str: { contains(v: string): unknown } } } };
                };
              };
              const match =
                base.kind === "string" && colRef.str && colRef.fillNull
                  ? colRef.fillNull("").str.lower().str.contains(needle)
                  : colRef.cast(t.String).fillNull("").str.lower().str.contains(needle);
              combined = combined ? (combined as { or(other: unknown): unknown }).or(match) : match;
            }
            return combined as never;
          });
        } else {
          const colInfo = this.#baseTable.columns.find((c) => c.name === this.#localFilterCol);
          if (colInfo) {
            const base = unwrapDtype(colInfo.dtype);
            const colName = colInfo.name;
            if (this.#localFilterOp === "contains") {
              const needle = valStr.toLowerCase();
              lf = lf.filter((r) => {
                const colRef = r[colName] as unknown as {
                  str?: { lower(): { str: { contains(v: string): unknown } } };
                  fillNull?(v: string): { str: { lower(): { str: { contains(v: string): unknown } } } };
                  cast(spec: unknown): {
                    fillNull(v: string): { str: { lower(): { str: { contains(v: string): unknown } } } };
                  };
                };
                return (base.kind === "string" && colRef.str && colRef.fillNull
                  ? colRef.fillNull("").str.lower().str.contains(needle)
                  : colRef.cast(t.String).fillNull("").str.lower().str.contains(needle)) as never;
              });
            } else {
              const parsedVal = this.#parseLocalFilterLiteral(valStr, base);
              const op = this.#localFilterOp;
              lf = lf.filter((r) => {
                const colRef = r[colName] as unknown as Record<string, (v: unknown) => unknown>;
                return colRef[op]!(parsedVal) as never;
              });
            }
          }
        }
      }

      if (this.#localSortCol) {
        lf = lf.sortBy(this.#localSortDir === "desc" ? desc(this.#localSortCol) : asc(this.#localSortCol));
      }

      const nextTable = lf.collect();
      const elapsedMs = performance.now() - t0;
      this.#displayTable = nextTable;
      this.#usedLocalMode = true;
      this.#setTelemetry({
        mode: "local",
        resultRows: nextTable.numRows,
        elapsedMs,
      });
      this.#syncLocalBarControls();
      this.#renderResultsTableOnly();
      this.#checkActiveLessonCompletion();
    } catch (err) {
      this.#localError = err instanceof Error ? err.message : String(err);
      this.#syncLocalBarControls();
    }
  }

  #parseLocalFilterLiteral(raw: string, base: ChDtype): unknown {
    if (base.kind === "int") {
      if (!/^-?\d+$/.test(raw)) throw new Error(`Expected integer value for ${base.signed ? "" : "U"}Int${base.bits}.`);
      return base.bits >= 64 ? BigInt(raw) : Number(raw);
    }
    if (base.kind === "float") {
      const n = Number(raw);
      if (Number.isNaN(n)) throw new Error("Expected numeric value.");
      return n;
    }
    if (base.kind === "decimal") {
      const trimmed = raw.trim();
      if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        throw new Error(`Expected decimal value (e.g. 12.34) for Decimal(${base.precision}, ${base.scale}).`);
      }
      return trimmed;
    }
    if (base.kind === "date") {
      const trimmed = raw.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        throw new Error("Expected ISO date (YYYY-MM-DD).");
      }
      return trimmed;
    }
    if (base.kind === "datetime" || base.kind === "datetime64") {
      let trimmed = raw.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        trimmed = `${trimmed}T00:00:00Z`;
      } else if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/.test(trimmed)) {
        trimmed = `${trimmed.replace(" ", "T")}Z`;
      } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
        trimmed = trimmed.replace(" ", "T");
      }
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)) {
        throw new Error("Expected ISO timestamp (e.g. 2025-01-15T00:00:00Z).");
      }
      return trimmed;
    }
    if (base.kind === "bool") {
      const lower = raw.toLowerCase();
      if (lower === "true" || lower === "1") return true;
      if (lower === "false" || lower === "0") return false;
      throw new Error("Expected true or false.");
    }
    return raw;
  }

  // ---- Telemetry Rendering --------------------------------------------------

  #setTelemetry(state: TelemetryState, progressPct?: number | null): void {
    if (state.mode === "live" || state.mode === "cache" || state.mode === "offline") {
      this.#lastQueryTelemetry = state;
    }
    const text = formatTelemetryLine(state);
    this.#telemetryText = text;
    this.#elTelemetryBar.title = text;

    const gauge = describeTelemetryGauge(state);
    if (gauge) {
      const svg = renderPruningGaugeSvg({
        scannedRatio: gauge.scannedRatio,
        ...(gauge.overBudget ? { overBudget: true } : {}),
        ...(gauge.capRatio !== undefined ? { capRatio: gauge.capRatio } : {}),
        title: gauge.title,
      });
      const gaugeHtml = `<span class="telemetry-gauge-inline">${svg}<span class="telemetry-gauge-pct${gauge.overBudget ? " over" : ""}">${escHtml(gauge.pctLabel)}</span></span>`;
      const segments = text.split(" · ");
      const targetIdx = segments.findIndex(
        (seg) => seg.startsWith("pruned ") || seg.startsWith("scanned ") || seg.startsWith("estimated "),
      );
      if (targetIdx >= 0) {
        this.#elTelemetryText.innerHTML = segments
          .map((seg, i) => (i === targetIdx ? `${escHtml(seg)}${gaugeHtml}` : escHtml(seg)))
          .join(" · ");
      } else {
        this.#elTelemetryText.innerHTML = `${escHtml(text)}${gaugeHtml}`;
      }
    } else {
      this.#elTelemetryText.textContent = text;
    }

    const nextClass =
      state.mode === "streaming" ? "streaming" : state.mode === "budget-stop" ? "budget-stop" : "";
    this.#telemetryClass = nextClass;
    this.#elTelemetryBar.classList.remove("streaming", "indeterminate", "budget-stop", "error");
    if (nextClass) this.#elTelemetryBar.classList.add(nextClass);

    if (state.mode === "streaming") {
      if (progressPct !== null && progressPct !== undefined && progressPct > 0) {
        this.#elTelemetryBar.classList.remove("indeterminate");
        this.#elTelemetryProgress.style.width = `${progressPct}%`;
      } else {
        this.#elTelemetryBar.classList.add("indeterminate");
        this.#elTelemetryProgress.style.width = "28%";
      }
    } else {
      this.#elTelemetryProgress.style.width = "0%";
    }
  }

  #setTelemetryRaw(text: string, variant: "" | "error" = ""): void {
    this.#telemetryText = text;
    this.#telemetryClass = variant;
    this.#elTelemetryText.textContent = text;
    this.#elTelemetryBar.title = text;
    this.#elTelemetryBar.classList.remove("streaming", "indeterminate", "budget-stop", "error");
    if (variant) this.#elTelemetryBar.classList.add(variant);
    this.#elTelemetryProgress.style.width = "0%";
  }

  // ---- Tab Switching --------------------------------------------------------

  #setActiveTab(tab: OutputTab, triggerLessonCheck = true): void {
    this.#activeTab = tab;
    if (tab === "seal") this.#openedSealTab = true;
    if (tab === "provenance") this.#openedProvenanceTab = true;

    this.#elOutputTabs.querySelectorAll<HTMLButtonElement>(".output-tab").forEach((btn) => {
      btn.setAttribute("aria-selected", String(btn.dataset["tab"] === tab));
    });
    const panels: Record<OutputTab, HTMLElement> = {
      results: this.#elPanelResults,
      sql: this.#elPanelSql,
      provenance: this.#elPanelProvenance,
      console: this.#elPanelConsole,
      seal: this.#elPanelSeal,
    };
    for (const [k, el] of Object.entries(panels)) {
      el.classList.toggle("active", k === tab);
    }
    if (triggerLessonCheck) this.#checkActiveLessonCompletion();
  }

  // ---- Left Rail Rendering (Walkthrough + Schema & Recipes) -----------------

  #renderRail(): void {
    const doneCount = LESSONS.filter((l) => this.#completedLessons.has(l.id)).length;

    if (this.#mode === "walkthrough") {
      this.#elRailHeader.innerHTML = `
        <div class="rail-subtabs" role="tablist">
          <button type="button" role="tab" class="rail-subtab" data-subtab="guide" aria-selected="${this.#railSubTab === "guide"}">Guide</button>
          <button type="button" role="tab" class="rail-subtab" data-subtab="schema" aria-selected="${this.#railSubTab === "schema"}">Schema</button>
        </div>
        <span class="rail-progress">${doneCount} / ${LESSONS.length}</span>
      `;
      this.#elRailHeader.querySelectorAll<HTMLButtonElement>(".rail-subtab").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.#railSubTab = btn.dataset["subtab"] as RailSubTab;
          this.#renderRail();
        });
      });
    } else {
      this.#elRailHeader.innerHTML = `
        <span style="font-size:12px;font-weight:500;color:var(--ink-primary)">Catalog &amp; Recipes</span>
        <span class="rail-progress">${this.#activeSnapshot.tables.length} tables</span>
      `;
    }

    if (this.#mode === "walkthrough" && this.#railSubTab === "guide") {
      this.#renderWalkthroughBody();
    } else {
      this.#renderSchemaAndRecipesBody();
    }
  }

  #renderWalkthroughBody(): void {
    this.#elRailBody.className = "rail-body rail-body-folio";
    const lesson = this.#activeLesson();
    const isFirst = this.#activeLessonIdx <= 0;
    const isLast = this.#activeLessonIdx >= LESSONS.length - 1;

    const renderPhaseBlock = (phaseId: (typeof LESSON_PHASES)[number]["id"], hasTop = false): string => {
      const phase = LESSON_PHASES.find((p) => p.id === phaseId);
      if (!phase) return "";
      const itemsHtml = LESSONS.map((l, idx) => ({ l, idx }))
        .filter(({ l }) => l.phase === phase.id)
        .map(({ l, idx }) => {
          const done = this.#completedLessons.has(l.id);
          const active = idx === this.#activeLessonIdx;
          const mark = done ? "✓" : active ? "•" : "";
          return `
            <button type="button" class="lesson-step-btn${active ? " active" : ""}${done ? " done" : ""}" data-testid="lesson-step-${l.step}" data-lesson-id="${escHtml(l.id)}" data-step-idx="${idx}" title="${l.step}. ${escHtml(l.title)}">
              <span class="step-num">${l.step}</span>
              <span class="step-mark" aria-hidden="true">${mark}</span>
              <span class="step-title">${escHtml(l.shortTitle)}</span>
            </button>
          `;
        })
        .join("");
      return `
        <div class="lesson-phase-label${hasTop ? " has-top" : ""}" data-testid="phase-${phase.id}">${escHtml(phase.label)}</div>
        ${itemsHtml}
      `;
    };

    const quickHtml = lesson.quickActions?.length
      ? `<div class="quick-actions">
          ${lesson.quickActions
            .map(
              (qa) =>
                `<button type="button" class="btn btn-sm" data-testid="quick-action-${escHtml(qa.id)}" data-qa-id="${escHtml(qa.id)}" title="${escHtml(qa.description ?? qa.label)}">${escHtml(qa.label)}</button>`,
            )
            .join("")}
        </div>`
      : "";

    const diagramHtml = lesson.diagram ? renderLessonDiagram(lesson.diagram) : "";
    const asideHtml = lesson.aside
      ? `<aside class="lesson-aside"><span class="aside-label">Aside —</span> ${renderInlineCode(lesson.aside)}</aside>`
      : "";

    const refsHtml = lesson.refs?.length
      ? `<section class="lesson-refs" aria-label="References">
          <div class="lesson-refs-title">References</div>
          <dl class="lesson-refs-list">
            ${lesson.refs
              .map(
                (ref) =>
                  `<div class="lesson-ref-item" data-ref-id="${escHtml(ref.id)}"><dt>[${escHtml(ref.id)}]</dt><dd>${renderInlineCode(ref.note)}${
                    ref.url
                      ? ` <a href="${escHtml(ref.url)}" target="_blank" rel="noopener noreferrer">${escHtml(ref.url.replace(/^https?:\/\//, "").replace(/\/$/, ""))}</a>`
                      : ""
                  }</dd></div>`,
              )
              .join("")}
          </dl>
        </section>`
      : "";

    this.#elRailBody.innerHTML = `
      <nav class="lesson-index" aria-label="Walkthrough contents">
        <div class="lesson-index-grid">
          <div class="lesson-index-col">
            ${renderPhaseBlock("explore")}
          </div>
          <div class="lesson-index-col">
            ${renderPhaseBlock("declarative")}
            ${renderPhaseBlock("publish", true)}
            ${renderPhaseBlock("packs", true)}
          </div>
        </div>
      </nav>
      <article class="lesson-folio">
        <div class="lesson-meta">
          <span class="lesson-table-label">${escHtml(lesson.tableLabel)}</span>
          <span class="lesson-laws">${lesson.laws
            .map(
              (lw) =>
                `<button type="button" class="law-cite" data-cite-ref="${escHtml(lw)}" title="Jump to reference [${escHtml(lw)}]">[${escHtml(lw)}]</button>`,
            )
            .join("")}</span>
        </div>
        <h3 class="lesson-heading">${lesson.step}. ${escHtml(lesson.title)}</h3>
        <p class="lesson-summary">${renderInlineCode(lesson.summary)}</p>
        ${diagramHtml}
        <div class="lesson-prompt">${renderInlineCode(lesson.prompt)}</div>
        ${quickHtml}
        ${asideHtml}
        <details class="lesson-hint">
          <summary>Hint</summary>
          <p>${renderInlineCode(lesson.hint)}</p>
        </details>
        ${refsHtml}
      </article>
      <div class="lesson-footer">
        <button type="button" class="btn btn-sm" data-testid="fill-solution-btn" id="fill-solution-btn">Fill solution</button>
        <button type="button" class="link-btn" data-testid="reset-lesson-btn" id="reset-lesson-btn">Reset</button>
        <span class="spacer"></span>
        ${isFirst ? "" : `<button type="button" class="link-btn" data-testid="prev-lesson-btn" id="prev-lesson-btn">← Prev</button>`}
        ${isLast ? "" : `<button type="button" class="btn btn-sm" data-testid="next-lesson-btn" id="next-lesson-btn">Next →</button>`}
      </div>
    `;

    this.#elRailBody.querySelectorAll<HTMLButtonElement>(".lesson-step-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset["stepIdx"]);
        this.#loadLesson(idx);
      });
    });

    this.#elRailBody.querySelectorAll<HTMLButtonElement>("[data-cite-ref]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset["citeRef"];
        if (!id) return;
        const target = this.#elRailBody.querySelector<HTMLElement>(`[data-ref-id="${CSS.escape(id)}"]`);
        if (!target) return;
        target.scrollIntoView({ behavior: "smooth", block: "nearest" });
        target.classList.remove("ref-flash");
        void target.offsetWidth;
        target.classList.add("ref-flash");
      });
    });

    this.#elRailBody.querySelectorAll<HTMLButtonElement>("[data-qa-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const qa = lesson.quickActions?.find((a) => a.id === btn.dataset["qaId"]);
        if (!qa) return;
        if (qa.params) {
          this.#paramValues = { ...this.#paramValues, ...qa.params };
        }
        if (qa.code) {
          this.#editor.setValue(qa.code);
        }
        this.#compileOffline();
      });
    });

    this.#elRailBody.querySelector("#fill-solution-btn")?.addEventListener("click", () => {
      this.#editor.setValue(lesson.solutionCode);
      this.#compileOffline();
    });

    this.#elRailBody.querySelector("#reset-lesson-btn")?.addEventListener("click", () => {
      this.#loadLesson(this.#activeLessonIdx);
    });

    this.#elRailBody.querySelector("#prev-lesson-btn")?.addEventListener("click", () => {
      this.#loadLesson(this.#activeLessonIdx - 1);
    });

    this.#elRailBody.querySelector("#next-lesson-btn")?.addEventListener("click", () => {
      this.#loadLesson(this.#activeLessonIdx + 1);
    });
  }

  #renderSchemaAndRecipesBody(): void {
    this.#elRailBody.className = "rail-body rail-body-scroll";
    const tables: readonly TableInfo[] = [...this.#activeSnapshot.tables].sort((a, b) => {
      const ra = a.rows ? BigInt(a.rows) : 0n;
      const rb = b.rows ? BigInt(b.rows) : 0n;
      return rb > ra ? 1 : rb < ra ? -1 : a.database.localeCompare(b.database) || a.table.localeCompare(b.table);
    });
    const isPlayground = this.#activeSnapshot === playgroundSnapshot;
    const formatDbProp = (name: string): string =>
      /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;

    const tablesHtml = tables.length === 0
      ? `<div class="prov-empty">No tables found in this catalog.</div>`
      : tables
      .map((tbl) => {
        const key = `${tbl.database}.${tbl.table}`;
        const open = this.#expandedTables.has(key);
        const rowsLabel = formatTableRowCount(tbl.rows);
        const sk = tbl.sortingKey.length ? `ORDER BY (${tbl.sortingKey.join(", ")})` : tbl.engine;
        const displayName = isPlayground && tbl.database === "default" ? tbl.table : `${tbl.database}.${tbl.table}`;
        const colsHtml = open
          ? `
            <div class="schema-cols">
              ${tbl.columns.map((c) => this.#renderSchemaColRow(tbl, c)).join("")}
            </div>
            <div class="schema-starter-row">
              <span class="schema-col-count">${tbl.columns.length} cols</span>
              <button type="button" class="btn btn-sm" data-table-db="${escHtml(tbl.database)}" data-table-starter="${escHtml(tbl.table)}">Open starter query</button>
            </div>
          `
          : "";

        return `
          <div class="schema-table-item">
            <button type="button" class="schema-table-head" data-toggle-table="${escHtml(key)}" aria-expanded="${open}">
              <span class="schema-table-top">
                <span class="schema-table-name">${escHtml(displayName)}</span>
                <span class="schema-table-rows">${escHtml(rowsLabel)}</span>
              </span>
              <span class="schema-table-key" title="${escHtml(sk)}">${escHtml(sk)}</span>
            </button>
            ${colsHtml}
          </div>
        `;
      })
      .join("");

    const recipesHtml = RECIPES.map(
      (r) => `
        <button type="button" class="recipe-btn" data-testid="recipe-${escHtml(r.id)}" data-recipe-id="${escHtml(r.id)}">
          <span class="recipe-head">
            <span class="recipe-title">${escHtml(r.title)}</span>
            <span class="recipe-badge">${escHtml(r.badge)}</span>
          </span>
          <span class="recipe-desc">${escHtml(r.description)}</span>
        </button>
      `,
    ).join("");

    const tablesHeading = isPlayground
      ? "Playground Tables"
      : `Connected Tables (${escHtml(this.#activeSnapshot.serverVersion)})`;

    this.#elRailBody.innerHTML = `
      <div class="rail-section-title">${tablesHeading}</div>
      <div class="schema-table-list">${tablesHtml}</div>
      <div class="rail-section-title" style="margin-top:8px">Starter Recipes</div>
      <div class="recipe-list">${recipesHtml}</div>
    `;

    this.#elRailBody.querySelectorAll<HTMLButtonElement>("[data-toggle-table]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.dataset["toggleTable"]!;
        if (this.#expandedTables.has(k)) this.#expandedTables.delete(k);
        else this.#expandedTables.add(k);
        this.#renderSchemaAndRecipesBody();
      });
    });

    this.#elRailBody.querySelectorAll<HTMLElement>("[data-insert-col]").forEach((el) => {
      el.addEventListener("click", () => {
        const col = el.dataset["insertCol"]!;
        const tbl = el.dataset["insertTable"]!;
        const dbName = el.dataset["insertDb"] ?? "default";
        if (!this.#editor.getValue().trim()) {
          this.#editor.setValue(`db${formatDbProp(dbName)}${formatDbProp(tbl)}\n  .select(${JSON.stringify(col)})\n  .limit(10)`);
          this.#compileOffline();
        } else {
          this.#editor.insertText(col);
        }
      });
    });

    this.#elRailBody.querySelectorAll<HTMLButtonElement>("[data-table-starter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tblName = btn.dataset["tableStarter"]!;
        const dbName = btn.dataset["tableDb"] ?? "default";
        const tblInfo = this.#activeSnapshot.tables.find((tb) => tb.database === dbName && tb.table === tblName);
        const firstCols = (tblInfo?.columns.slice(0, 5).map((c) => JSON.stringify(c.name)) ?? []).join(", ");
        this.#editor.setValue(`db${formatDbProp(dbName)}${formatDbProp(tblName)}\n  .select(${firstCols})\n  .limit(10)`);
        this.#compileOffline();
      });
    });

    this.#elRailBody.querySelectorAll<HTMLButtonElement>("[data-recipe-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const recipe = RECIPES.find((r) => r.id === btn.dataset["recipeId"]);
        if (recipe) this.#loadRecipe(recipe);
      });
    });
  }

  #renderSchemaColRow(tbl: TableInfo, col: ColumnInfo): string {
    const badge = formatTypeBadge(col.typeText);
    const keyTag = col.keys.sorting ? `<span class="key-dot" title="Sorting key column">[key]</span>` : "";
    const closedVals = col.domain.list?.standing === "closed" ? col.domain.list.values : [];
    const enumHtml = closedVals.length
      ? `<div class="enum-list-inline">${closedVals
          .slice(0, 5)
          .map((v) => escHtml(v.value ?? "null"))
          .join(" · ")}${closedVals.length > 5 ? ` · +${closedVals.length - 5}` : ""}</div>`
      : "";
    return `
      <div class="schema-col-row" data-insert-db="${escHtml(tbl.database)}" data-insert-col="${escHtml(col.name)}" data-insert-table="${escHtml(tbl.table)}" title="${escHtml(`${col.name}: ${col.typeText}`)} — click to insert">
        <div class="schema-col-line">
          <span class="schema-col-name">${escHtml(col.name)}${keyTag}</span>
          <span class="schema-col-type">${escHtml(badge.short)}</span>
        </div>
        ${enumHtml}
      </div>
    `;
  }

  // ---- Parameter Bar Rendering ----------------------------------------------

  #renderParamBar(): void {
    const params = this.#compileOutcome?.params ?? [];
    if (params.length === 0) {
      this.#elParamBar.classList.add("hidden");
      this.#elParamBar.innerHTML = "";
      return;
    }

    this.#elParamBar.classList.remove("hidden");
    const lesson = this.#mode === "walkthrough" ? this.#activeLesson() : undefined;

    // Preserve focus if re-rendering while user types in an input
    const activeEl = document.activeElement as HTMLInputElement | HTMLSelectElement | null;
    const focusedParam = activeEl?.dataset?.["paramName"];
    const selStart = activeEl && "selectionStart" in activeEl ? activeEl.selectionStart : null;
    const selEnd = activeEl && "selectionEnd" in activeEl ? activeEl.selectionEnd : null;

    this.#elParamBar.innerHTML = params
      .map((p) => {
        const badge = formatTypeBadge(p.type);
        const curVal = this.#paramValues[p.name] ?? "";
        const placeholder = lesson?.paramPlaceholders?.[p.name] ?? (p.required ? p.type : `optional (${p.type})`);
        const closedVals = p.domain?.list?.standing === "closed" ? p.domain.list.values : [];

        const controlHtml =
          closedVals.length > 0 && !p.many
            ? `<span class="select-wrap"><select class="control-select" data-testid="param-input-${escHtml(p.name)}" data-param-name="${escHtml(p.name)}">
                ${!p.required ? `<option value="">(omit filter)</option>` : ""}
                ${closedVals
                  .map((v) => {
                    const val = v.value ?? "";
                    return `<option value="${escHtml(val)}"${val === curVal ? " selected" : ""}>${escHtml(val)}</option>`;
                  })
                  .join("")}
              </select><span class="select-caret" aria-hidden="true">▾</span></span>`
            : `<input type="text" class="param-input" data-testid="param-input-${escHtml(p.name)}" data-param-name="${escHtml(p.name)}" value="${escHtml(curVal)}" placeholder="${escHtml(placeholder)}">`;

        return `
          <label class="param-item">
            <span class="param-label">${escHtml(p.name)}</span>
            <span class="param-type" title="${escHtml(p.type)}">${escHtml(badge.short)}</span>
            ${!p.required ? `<span class="param-opt">optional</span>` : ""}
            ${controlHtml}
          </label>
        `;
      })
      .join("");

    this.#elParamBar.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-param-name]").forEach((ctrl) => {
      const name = ctrl.dataset["paramName"]!;
      const evName = ctrl.tagName === "SELECT" ? "change" : "input";
      ctrl.addEventListener(evName, () => {
        this.#paramValues[name] = ctrl.value;
        this.#compileOffline();
      });
    });

    if (focusedParam) {
      const restored = this.#elParamBar.querySelector<HTMLInputElement | HTMLSelectElement>(
        `[data-param-name="${CSS.escape(focusedParam)}"]`,
      );
      if (restored) {
        restored.focus();
        if (restored instanceof HTMLInputElement && selStart !== null && selEnd !== null) {
          restored.setSelectionRange(selStart, selEnd);
        }
      }
    }
  }

  // ---- Schema & Guardrails Strip --------------------------------------------

  #renderSchemaStrip(): void {
    const tsErrors = this.#diagnostics.filter((d) => d.severity === "error");
    const outcome = this.#compileOutcome;

    let statusHtml: string;
    if (tsErrors.length > 0) {
      const first = tsErrors[0]!;
      const lines = first.message.split("\n").map((l) => l.trim()).filter(Boolean);
      const bestLine =
        lines.find((l) => /^(?:Argument of type|Property |Type )/.test(l)) ?? lines[0] ?? first.message;
      const shortMsg = bestLine.length > 84 ? `${bestLine.slice(0, 83)}…` : bestLine;
      statusHtml = `<span class="status-dot err" id="ts-diag-jump" title="${escHtml(`Line ${first.startLineNumber}:${first.startColumn} — ${first.message}`)}">TS (${tsErrors.length}): ${escHtml(shortMsg)}</span>`;
    } else if (outcome && !outcome.ok && outcome.error) {
      const shortMsg = outcome.error.message.length > 72 ? `${outcome.error.message.slice(0, 71)}…` : outcome.error.message;
      statusHtml = `<span class="status-dot err" title="${escHtml(outcome.error.message)}">${escHtml(outcome.error.code)}: ${escHtml(shortMsg)}</span>`;
    } else {
      statusHtml = `<span class="status-dot">types ok</span>`;
    }

    const fields = outcome?.info?.fields ?? [];
    const maxCols = 6;
    const hiddenColsTip =
      fields.length > maxCols
        ? fields
            .slice(maxCols)
            .map((f) => `${f.name}: ${formatTypeBadge(f.typeText ?? "").short || "Any"}`)
            .join(", ")
        : "";
    const colsHtml = fields.length
      ? `<span class="col-sep" aria-hidden="true">·</span>
         <div class="schema-cols-inline">
           ${fields
             .slice(0, maxCols)
             .map((f) => {
               const b = formatTypeBadge(f.typeText ?? "");
               return `<span class="col-sig" title="${escHtml(`${f.name}: ${b.full || "Any"}`)}">${escHtml(f.name)} <span class="col-type">${escHtml(b.short)}</span></span>`;
             })
             .join(`<span class="col-sep" aria-hidden="true">·</span>`)}
           ${fields.length > maxCols ? `<span class="col-sep" aria-hidden="true">·</span><span class="col-more" title="${escHtml(hiddenColsTip)}">+${fields.length - maxCols} cols</span>` : ""}
         </div>`
      : "";

    const causal = outcome?.causal;
    const causalHtml = causal
      ? `<button type="button" class="guard-btn ${causal.ok ? "guard-ok" : "guard-warn"}" data-open-provenance="1" title="${escHtml(
          causal.ok
            ? `checkCausal() passed (${causal.granularity}, ${causal.assumptions.length} assumptions)`
            : `checkCausal() found ${causal.violations.length} violation(s) / ${causal.opaque.length} opaque node(s)`,
        )}">causal ${causal.ok ? "✓" : "✗"}</button>`
      : "";

    const ledgerLaws = outcome?.compiled?.ledger?.laws ?? [];
    const lawsHtml = ledgerLaws.length
      ? (() => {
          const proved = ledgerLaws.filter((lw) => lw.verdict === "proved").length;
          const allProved = proved === ledgerLaws.length;
          return `<button type="button" class="guard-btn ${allProved ? "guard-ok" : "guard-warn"}" data-open-provenance="1" title="${escHtml(
            `${proved}/${ledgerLaws.length} declared law(s) proved at compile time`,
          )}">${proved} ${proved === 1 ? "law" : "laws"} ${allProved ? "✓" : "⚠"}</button>`;
        })()
      : "";

    const advs: readonly Advisory[] = outcome?.advisories ?? [];
    const advHtml = advs
      .map(
        (a) =>
          `<button type="button" class="guard-btn guard-adv" data-open-provenance="1" title="${escHtml(
            a.suggestion ? `${a.message} — ${a.suggestion}` : a.message,
          )}">${escHtml(a.code)}</button>`,
      )
      .join("");

    this.#elSchemaStrip.innerHTML = `
      ${statusHtml}
      ${colsHtml}
      <div class="strip-right">
        ${lawsHtml}
        ${causalHtml}
        ${advHtml}
      </div>
    `;

    this.#elSchemaStrip.querySelector("#ts-diag-jump")?.addEventListener("click", () => {
      const first = tsErrors[0];
      if (first) this.#editor.revealPosition(first.startLineNumber, first.startColumn);
    });
    this.#elSchemaStrip.querySelectorAll("[data-open-provenance]").forEach((el) => {
      el.addEventListener("click", () => this.#setActiveTab("provenance"));
    });
  }

  // ---- Results Panel --------------------------------------------------------

  #renderUploadBannerHtml(): string {
    if (!this.#uploadedFile) return "";
    const { name, table } = this.#uploadedFile;
    return `<div class="discovery-banner upload-banner" data-testid="upload-banner">
      <span>uploaded: <code>${escHtml(name)}</code></span>
      <span>·</span>
      <span>${table.numRows.toLocaleString("en-US")} rows × ${table.columns.length} cols</span>
      <span>·</span>
      <span>globals: <code>uploaded</code>, <code>uploadedFrame</code></span>
      <span style="margin-left:auto;display:inline-flex;gap:8px;align-items:center">
        <button type="button" class="btn btn-sm" data-testid="query-uploaded-btn" id="query-uploaded-btn">Query uploaded file</button>
        <button type="button" class="link-btn" data-testid="clear-uploaded-btn" id="clear-uploaded-btn">Clear</button>
      </span>
    </div>`;
  }

  #wireUploadBanner(): void {
    this.#elPanelResults.querySelector("#query-uploaded-btn")?.addEventListener("click", () => {
      if (!this.#uploadedFile) return;
      if (this.#mode === "safe") {
        this.#setWorkspaceMode("scratchpad", false);
      }
      const cols = this.#uploadedFile.table.columns.slice(0, 6).map((c) => JSON.stringify(c.name));
      const snippet = cols.length > 0
        ? `uploadedFrame\n  .select(${cols.join(", ")})\n  .limit(25)`
        : `uploadedFrame.limit(25)`;
      this.#editor.setValue(snippet);
      this.#editor.focus();
      this.#compileOffline();
    });
    this.#elPanelResults.querySelector("#clear-uploaded-btn")?.addEventListener("click", () => {
      this.#uploadedFile = null;
      this.#editor.setUploadedTypes(null);
      this.#compileOffline();
      this.#renderResultsPanel();
    });
  }

  #renderResultsPanel(): void {
    const live = this.#liveOutcome;
    const compile = this.#compileOutcome;
    const uploadBannerHtml = this.#renderUploadBannerHtml();

    if (!live) {
      if (compile && !compile.ok && compile.error) {
        this.#elPanelResults.innerHTML = `${uploadBannerHtml}${this.#renderErrorBox(compile.error, false)}`;
        if (uploadBannerHtml) this.#wireUploadBanner();
        return;
      }
      const modeAction = this.#target === "offline" ? "Run Snapshot" : `Run Live (${SHORTCUT_RUN})`;
      this.#elPanelResults.innerHTML = `
        ${uploadBannerHtml}
        <div class="empty-state">
          <div class="empty-title">Compiled offline with zero network traffic.</div>
          <div class="empty-sub">Inspect the generated ClickHouse SQL, schema strip, and guardrails right away — press <strong>${escHtml(modeAction)}</strong> to execute against ${this.#target === "playground" ? "play.clickhouse.com" : this.#target === "local" ? escHtml(this.#localUrl) : "the offline snapshot"}, or drop a local <code>.parquet</code>, <code>.csv</code>, <code>.tsv</code>, <code>.json</code>, <code>.ndjson</code>, or <code>.arrow</code> file here for client-side <code>toLocal()</code> analysis.</div>
          <div style="display:flex;gap:8px;align-items:center;justify-content:center;flex-wrap:wrap">
            <button type="button" class="btn btn-primary" id="empty-run-btn">${escHtml(modeAction)}</button>
            <button type="button" class="btn" id="empty-import-btn" title="Open a local Parquet, CSV, TSV, JSON, NDJSON, or Arrow file client-side (0 B network)">Open File…</button>
          </div>
        </div>
      `;
      if (uploadBannerHtml) this.#wireUploadBanner();
      this.#elPanelResults.querySelector("#empty-run-btn")?.addEventListener("click", () => void this.#runCurrent());
      this.#elPanelResults.querySelector("#empty-import-btn")?.addEventListener("click", () => this.#openLocalFilePicker());
      return;
    }

    if (!live.ok && live.error) {
      const showOfflineSwitch =
        this.#target !== "offline" && isTransientOrRateLimitError(live.error.code, live.error.message);
      this.#elPanelResults.innerHTML = `${uploadBannerHtml}${this.#renderErrorBox(live.error, showOfflineSwitch)}`;
      if (uploadBannerHtml) this.#wireUploadBanner();
      this.#elPanelResults.querySelector("#switch-offline-btn")?.addEventListener("click", () => {
        this.#setTarget("offline");
        this.#runOfflineSnapshot();
      });
      return;
    }

    if (live.kind === "explain" && live.text !== undefined) {
      this.#elPanelResults.innerHTML = `${uploadBannerHtml}<pre class="console-pre">${escHtml(live.text)}</pre>`;
      if (uploadBannerHtml) this.#wireUploadBanner();
      return;
    }

    // Optional discovery completeness banner for values() and describe()
    let bannerHtml = "";
    if (live.kind === "values" && live.valueList) {
      const vl = live.valueList;
      bannerHtml = `<div class="discovery-banner">
        <span>values(${escHtml(JSON.stringify(vl.column))})</span>
        <span>·</span>
        <span>${vl.values.length} distinct items</span>
        <span>·</span>
        <span class="${vl.complete === true ? "status-text-ok" : "status-text-warn"}">${vl.complete === true ? "complete" : vl.complete === false ? "bounded / truncated" : "completeness unknown"}</span>
      </div>`;
    } else if (live.kind === "profile" && live.profile) {
      const pf = live.profile;
      bannerHtml = `<div class="discovery-banner">
        <span>describe()</span>
        <span>·</span>
        <span>${formatHumanCount(pf.rows)} rows scanned</span>
        <span>·</span>
        <span>${pf.columns.length} columns</span>
        <span>·</span>
        <span class="${pf.complete === true ? "status-text-ok" : "status-text-warn"}">${pf.complete === true ? "complete" : "bounded"}</span>
      </div>`;
    }

    const showLocalBar = this.#baseTable !== null && this.#baseTable.numRows > 0;
    const localBarHtml = showLocalBar ? this.#renderLocalBarHtml() : `<div class="local-bar hidden" data-testid="local-bar"></div>`;

    this.#elPanelResults.innerHTML = `
      ${uploadBannerHtml}
      ${bannerHtml}
      ${localBarHtml}
      <div class="table-scroll" id="results-table-scroll"></div>
    `;

    if (uploadBannerHtml) this.#wireUploadBanner();
    if (showLocalBar) this.#wireLocalBar();
    this.#renderResultsTableOnly();
  }

  #renderLocalBarHtml(): string {
    const total = this.#baseTable?.numRows ?? 0;
    const shown = this.#displayTable?.numRows ?? total;
    const active = this.#isLocalTransformActive();
    const cols = this.#baseTable?.columns ?? [];
    const colOpts = [
      `<option value=""${this.#localFilterCol === "" ? " selected" : ""}>Any column</option>`,
      ...cols.map(
        (c) =>
          `<option value="${escHtml(c.name)}"${c.name === this.#localFilterCol ? " selected" : ""}>${escHtml(c.name)}</option>`,
      ),
    ].join("");
    const sortOpts = [
      `<option value=""${this.#localSortCol === "" ? " selected" : ""}>Query order</option>`,
      ...cols.map(
        (c) =>
          `<option value="${escHtml(c.name)}"${c.name === this.#localSortCol ? " selected" : ""}>${escHtml(c.name)}</option>`,
      ),
    ].join("");
    const opOpts: readonly (readonly [LocalOp, string])[] = [
      ["contains", "contains"],
      ["eq", "="],
      ["gt", ">"],
      ["lt", "<"],
    ];
    const effectiveOp = this.#localFilterCol ? this.#localFilterOp : "contains";
    const placeholder = this.#localFilterCol
      ? `filter ${this.#localFilterCol}…`
      : `Search ${total} fetched rows…`;

    return `
      <div class="local-bar" data-testid="local-bar">
        <span class="local-tag" title="Filter and re-sort these fetched rows in your browser via toLocal(table) — 0 B network">toLocal()</span>
        <span class="local-scope">fetched rows</span>
        <span class="select-wrap">
          <select class="local-select" id="local-col" aria-label="Filter fetched column">${colOpts}</select>
          <span class="select-caret" aria-hidden="true">▾</span>
        </span>
        <span class="select-wrap">
          <select class="local-select" id="local-op" aria-label="Filter operator"${this.#localFilterCol ? "" : " disabled"}>
            ${opOpts.map(([k, lbl]) => `<option value="${k}"${k === effectiveOp ? " selected" : ""}>${lbl}</option>`).join("")}
          </select>
          <span class="select-caret" aria-hidden="true">▾</span>
        </span>
        <input type="text" class="local-input" id="local-val" value="${escHtml(this.#localFilterVal)}" placeholder="${escHtml(placeholder)}">
        <span class="local-scope" style="padding-left:6px">sort</span>
        <span class="select-wrap">
          <select class="local-select" id="local-sort-col" aria-label="Sort fetched rows">${sortOpts}</select>
          <span class="select-caret" aria-hidden="true">▾</span>
        </span>
        <button type="button" class="link-btn mono${this.#localSortCol ? "" : " hidden"}" id="local-sort-dir" title="Toggle local sort direction">${this.#localSortDir}</button>
        <span class="local-status${active ? "" : " hidden"}" id="local-status">${active ? `${shown} / ${total} · 0 B` : ""}</span>
        <span class="topbar-dot${active ? "" : " hidden"}" id="local-reset-sep" aria-hidden="true">·</span>
        <button type="button" class="link-btn${active ? "" : " hidden"}" id="local-reset-btn">Reset</button>
        <span style="margin-left:auto;display:inline-flex;gap:6px;align-items:center">
          <button type="button" class="link-btn" id="local-import-btn" title="Open a local CSV, TSV, JSON, NDJSON, or Arrow file client-side">Open File…</button>
          <span class="topbar-dot" aria-hidden="true">·</span>
          <button type="button" class="link-btn" id="local-export-csv" title="Download current rows as RFC-4180 CSV via toCsv()">CSV</button>
          <span class="topbar-dot" aria-hidden="true">·</span>
          <button type="button" class="link-btn" id="local-export-json" title="Download current rows as lossless JSON via toJson()">JSON</button>
        </span>
        <span class="local-err" id="local-err">${escHtml(this.#localError)}</span>
      </div>
    `;
  }

  #wireLocalBar(): void {
    const colSel = this.#elPanelResults.querySelector<HTMLSelectElement>("#local-col")!;
    const opSel = this.#elPanelResults.querySelector<HTMLSelectElement>("#local-op")!;
    const valInput = this.#elPanelResults.querySelector<HTMLInputElement>("#local-val")!;
    const sortSel = this.#elPanelResults.querySelector<HTMLSelectElement>("#local-sort-col")!;
    const dirBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-sort-dir")!;
    const resetBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-reset-btn")!;
    const importBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-import-btn");
    const exportCsvBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-export-csv");
    const exportJsonBtn = this.#elPanelResults.querySelector<HTMLButtonElement>("#local-export-json");

    importBtn?.addEventListener("click", () => this.#openLocalFilePicker());
    exportCsvBtn?.addEventListener("click", () => this.#downloadCurrentTable("csv"));
    exportJsonBtn?.addEventListener("click", () => this.#downloadCurrentTable("json"));

    colSel.addEventListener("change", () => {
      this.#localFilterCol = colSel.value;
      this.#localFilterOp = this.#defaultLocalOpForCol(colSel.value);
      this.#syncLocalBarControls();
      if (this.#localFilterVal.trim()) this.#applyLocalTransform();
    });
    opSel.addEventListener("change", () => {
      this.#localFilterOp = opSel.value as LocalOp;
      if (this.#localFilterVal.trim()) this.#applyLocalTransform();
    });
    valInput.addEventListener("input", () => {
      this.#localFilterVal = valInput.value;
      this.#applyLocalTransform();
    });
    sortSel.addEventListener("change", () => {
      this.#localSortCol = sortSel.value;
      this.#applyLocalTransform();
    });
    dirBtn.addEventListener("click", () => {
      this.#localSortDir = this.#localSortDir === "desc" ? "asc" : "desc";
      dirBtn.textContent = this.#localSortDir;
      if (this.#localSortCol) this.#applyLocalTransform();
    });
    resetBtn.addEventListener("click", () => {
      this.#displayTable = this.#baseTable;
      this.#resetLocalFilterState();
      if (this.#lastQueryTelemetry) {
        this.#setTelemetry(this.#lastQueryTelemetry);
      } else if (this.#baseTable) {
        this.#setTelemetry({
          mode: "local",
          resultRows: this.#baseTable.numRows,
          elapsedMs: 0,
        });
      }
      this.#renderResultsPanel();
    });
  }

  #renderResultsTableOnly(): void {
    const host = this.#elPanelResults.querySelector("#results-table-scroll");
    if (!host) return;

    const tbl = this.#displayTable;
    const live = this.#liveOutcome;
    const isProfile = live?.kind === "profile";
    const columns: readonly ResultColumn[] = tbl ? tbl.columns : live?.columns ?? [];
    let rows: readonly Readonly<Record<string, unknown>>[];
    if (tbl) {
      const mat: Record<string, unknown>[] = [];
      let n = 0;
      for (const r of tbl.rows()) {
        mat.push(r);
        if (++n >= 2000) break;
      }
      rows = mat;
    } else {
      rows = live?.rows ?? [];
    }

    if (columns.length === 0) {
      host.innerHTML = `<div class="empty-state"><div class="empty-title">No columns returned.</div></div>`;
      return;
    }

    const rawMeta = columns.map((c) => {
      const badge = formatTypeBadge(c.typeText);
      const colValues = rows.map((r) => r[c.name]);
      const uniformMidnight = badge.family === "date" && detectUniformMidnightUtc(colValues);
      const microEligible = shouldShowMicroBar(c.name, c.typeText);
      const numValues = microEligible ? colValues.map(toFiniteNumericValue) : [];
      let maxAbs = 0;
      let finiteCount = 0;
      for (const nv of numValues) {
        if (nv !== null) {
          finiteCount++;
          const a = Math.abs(nv);
          if (a > maxAbs) maxAbs = a;
        }
      }
      return {
        col: c,
        badge,
        right: badge.family === "num",
        uniformMidnight,
        microEligible,
        canShowBar: microEligible && finiteCount >= 2 && maxAbs > 0,
        numValues,
        maxAbs,
      };
    });

    // Only draw inline micro-bars when <= 4 numeric metric columns qualify (keeps wide financial OHLC tables clean)
    const barColCount = rawMeta.filter((m) => m.canShowBar).length;
    const allowBars = barColCount >= 1 && barColCount <= 4;
    const colMeta = rawMeta.map((m) => ({
      ...m,
      showBar: allowBars && m.canShowBar,
    }));

    // Optional Tufte time-series header sparklines ONLY when rows >= 4, 1 temporal col is monotonically ordered,
    // and 1-2 numeric metric cols exist (never reverse or draw sparklines on non-time-ordered leaderboards).
    const sparklines = new Map<string, string>();
    if (rows.length >= 4) {
      const temporalCols = colMeta.filter((m) => m.badge.family === "date");
      const metricCols = colMeta.filter((m) => m.microEligible);
      if (temporalCols.length === 1 && metricCols.length >= 1 && metricCols.length <= 2) {
        const tCol = temporalCols[0]!.col;
        const times: string[] = [];
        for (const r of rows) {
          const v = r[tCol.name];
          if (v === null || v === undefined) continue;
          times.push(formatCellDisplay(v, tCol.typeText, tCol.name).raw);
        }
        if (times.length >= 4) {
          let nonDecreasing = true;
          let nonIncreasing = true;
          for (let i = 1; i < times.length; i++) {
            if (times[i]! < times[i - 1]!) nonDecreasing = false;
            if (times[i]! > times[i - 1]!) nonIncreasing = false;
          }
          const hasSpan = times[0] !== times[times.length - 1];
          if (hasSpan && (nonDecreasing || nonIncreasing)) {
            const descending = nonIncreasing && !nonDecreasing;
            for (const m of metricCols) {
              const series: number[] = [];
              for (const nv of m.numValues) {
                if (nv !== null) series.push(nv);
              }
              if (descending) series.reverse();
              const svg = renderHeaderSparklineSvg(series);
              if (svg) sparklines.set(m.col.name, svg);
            }
          }
        }
      }
    }

    const thead = `<thead><tr>${colMeta
      .map(({ col, badge, right, showBar }) => {
        const spark = sparklines.get(col.name) ?? "";
        const cls = [right ? "align-right" : "", showBar ? "has-bar" : "", spark ? "has-spark" : ""].filter(Boolean).join(" ");
        return `<th class="${cls}" title="${escHtml(`${col.name}: ${badge.full}`)}"><span class="th-head-row"><span class="th-name">${escHtml(col.name)}</span>${spark}</span><span class="th-type">${escHtml(badge.short)}</span></th>`;
      })
      .join("")}</tr></thead>`;

    if (rows.length === 0) {
      host.innerHTML = `<table class="data-table compact-rows">${thead}</table><div class="empty-state"><div class="empty-sub">0 rows matched.</div></div>`;
      return;
    }

    // Subtle group-break separation when column 0 forms contiguous repeating groups (e.g. saleYear in Lesson 7)
    let useGroupBreaks = false;
    const groupKeys: string[] = [];
    if (colMeta.length >= 2 && rows.length >= 3) {
      const firstColName = colMeta[0]!.col.name;
      const seen = new Set<string>();
      let transitions = 0;
      for (let i = 0; i < rows.length; i++) {
        const key = String(rows[i]![firstColName] ?? "");
        groupKeys.push(key);
        seen.add(key);
        if (i > 0 && key !== groupKeys[i - 1]) transitions++;
      }
      if (seen.size >= 2 && seen.size < rows.length && transitions <= seen.size * 1.5) {
        useGroupBreaks = true;
      }
    }

    const tableClass = rows.length <= 12 ? "data-table compact-rows" : "data-table";
    const tbody = `<tbody>${rows
      .map((row, rowIdx) => {
        const isGroupBreak = useGroupBreaks && rowIdx > 0 && groupKeys[rowIdx] !== groupKeys[rowIdx - 1];
        const cells = colMeta
          .map(({ col, uniformMidnight, showBar, numValues, maxAbs }) => {
            const disp = formatCellDisplay(row[col.name], col.typeText, col.name);
            const cls = disp.align === "right" ? ' class="align-right"' : "";
            let inner: string;
            if (isProfile && col.name === "type" && typeof row[col.name] === "string") {
              const compactType = formatTypeBadge(row[col.name] as string).short;
              inner = `<span class="cell-enum">${escHtml(compactType)}</span>`;
            } else if (disp.kind === "null") {
              inner = `<span class="cell-null">null</span>`;
            } else if (disp.kind === "nan") {
              inner = `<span class="cell-nan">NaN</span>`;
            } else if (disp.kind === "enum") {
              inner = `<span class="cell-enum">${escHtml(disp.text)}</span>`;
            } else if (disp.kind === "date") {
              const split = uniformMidnight ? splitMidnightUtc(disp.text) : null;
              inner = split
                ? `<span class="cell-date"><span class="cell-date-main">${escHtml(split.date)}</span><span class="cell-date-midnight"> 00:00Z</span></span>`
                : `<span class="cell-date">${escHtml(disp.text)}</span>`;
            } else if (disp.kind === "num" && showBar) {
              const nv = numValues[rowIdx] ?? null;
              if (nv !== null) {
                const pct = Math.max(0, Math.min(100, (Math.abs(nv) / maxAbs) * 100));
                inner = `<span class="cell-num-wrap"><span class="cell-num-val">${escHtml(disp.text)}</span><span class="cell-bar" aria-hidden="true"><i style="width:${pct.toFixed(1)}%"></i></span></span>`;
              } else {
                inner = escHtml(disp.text);
              }
            } else {
              inner = escHtml(disp.text);
            }
            return `<td${cls} title="${escHtml(disp.raw)}">${inner}</td>`;
          })
          .join("");
        return `<tr${isGroupBreak ? ' class="group-break"' : ""}>${cells}</tr>`;
      })
      .join("")}</tbody>`;

    host.innerHTML = `<table class="${tableClass}">${thead}${tbody}</table>`;
  }

  #renderErrorBox(err: NonNullable<LiveRunOutcome["error"]>, showOfflineSwitch: boolean): string {
    const isBudget = err.code === "E-BUDGET";
    const codePrefix = `${err.code}: `;
    let cleanMsg = err.message.startsWith(codePrefix) ? err.message.slice(codePrefix.length) : err.message;
    const suggestion = err.suggestion?.trim() ?? "";
    if (suggestion && cleanMsg.includes(suggestion)) {
      cleanMsg = cleanMsg.replace(suggestion, "").replace(/\s+$/, "");
    }
    const estHtml = err.estimate
      ? `<div class="error-estimate">EXPLAIN ESTIMATE: ${escHtml(err.estimate.rows.toLocaleString("en-US"))} rows · ${escHtml(err.estimate.marks.toLocaleString("en-US"))} marks · ${err.estimate.parts} parts</div>`
      : "";
    const sugHtml = suggestion ? `<div class="error-suggestion">${escHtml(suggestion)}</div>` : "";
    const offlineBtnHtml = showOfflineSwitch
      ? `<div class="error-actions"><button type="button" class="btn" data-testid="switch-offline-btn" id="switch-offline-btn">Switch to Offline Snapshot</button></div>`
      : "";
    return `
      <div class="error-box${isBudget ? " budget" : ""}">
        <div class="error-head">
          <span class="error-code">${escHtml(err.code)}</span>
        </div>
        <div class="error-msg">${escHtml(cleanMsg)}</div>
        ${estHtml}
        ${sugHtml}
        ${offlineBtnHtml}
      </div>
    `;
  }

  // ---- SQL Panel (Indented SQL + Source-Map Verbs + Wire Params + Source) ---

  #renderSqlPanel(): void {
    const outcome = this.#compileOutcome;
    if (!outcome || !outcome.ok || !outcome.sql) {
      const errVerb = outcome?.error?.verb;
      const verbBadge = errVerb !== undefined
        ? `<span class="verb-step verb-error" data-error-verb="${errVerb}" title="Compile error occurred at plan verb #${errVerb}">verb #${errVerb}</span> `
        : "";
      const msg = outcome?.error ? `${outcome.error.code}: ${outcome.error.message}` : "Write a chdf expression to inspect compiled ClickHouse SQL.";
      this.#elPanelSql.innerHTML = `<div class="panel-pad"><div class="prov-empty">${verbBadge}${escHtml(msg)}</div></div>`;
      return;
    }

    const chips = extractVerbChips(outcome);
    const errorVerb = this.#liveOutcome && !this.#liveOutcome.ok ? this.#liveOutcome.error?.verb : undefined;
    const activeVerb = this.#hoverVerb ?? this.#pinnedVerb ?? errorVerb ?? null;
    const sqlHtml = renderHighlightedSql(outcome.sql, outcome.map ?? [], activeVerb);

    const trailHtml = chips.length
      ? `<div class="verb-trail" aria-label="Plan stages">
          ${chips
            .map(
              (c) =>
                `<button type="button" class="verb-step${activeVerb === c.verb ? " active" : ""}${errorVerb === c.verb ? " verb-error" : ""}" data-verb-idx="${c.verb}" title="Highlight SQL emitted by ${escHtml(c.label)}">${escHtml(c.label)}</button>`,
            )
            .join(`<span class="verb-arrow" aria-hidden="true">→</span>`)}
        </div>`
      : `<span class="prov-empty">Single-pass SQL</span>`;

    // Wire parameters table (L8 zero interpolation proof)
    const bound = outcome.boundParams ?? [];
    const wireMap = outcome.compiled ? wireParams(outcome.compiled) : {};
    const paramsSectionHtml = bound.length
      ? `<div class="sub-section">
          <div class="sub-title">
            <span>Bound Wire Parameters (L8 — out-of-band, never interpolated)</span>
          </div>
          <table class="kv-table">
            <thead>
              <tr><th>Parameter</th><th>ClickHouse Type</th><th>Wire Field</th><th>Escaped Wire Text</th></tr>
            </thead>
            <tbody>
              ${bound
                .map((bp) => {
                  const wireVal = Object.prototype.hasOwnProperty.call(wireMap, bp.name)
                    ? paramText(wireMap[bp.name])
                    : String(bp.value);
                  return `<tr>
                    <td>${escHtml(bp.name)}</td>
                    <td title="${escHtml(bp.type)}">${escHtml(formatTypeBadge(bp.type).short)}</td>
                    <td>param_${escHtml(bp.name)}</td>
                    <td>${escHtml(wireVal)}</td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
      : "";

    const hoistedSettings = outcome.compiled?.settings ?? [];
    const settingsSectionHtml = hoistedSettings.length
      ? `<div class="sub-section">
          <div class="sub-title">
            <span>Hoisted ClickHouse Settings (overrideable via exec options)</span>
          </div>
          <table class="kv-table">
            <thead>
              <tr><th>Setting</th><th>Value</th></tr>
            </thead>
            <tbody>
              ${hoistedSettings
                .map(([k, v]) => `<tr><td>${escHtml(k)}</td><td>${escHtml(v)}</td></tr>`)
                .join("")}
            </tbody>
          </table>
        </div>`
      : "";

    const sourceHtml = outcome.canonicalSource
      ? `<details class="quiet-details">
          <summary>Canonical Source (toSource · planHash ${escHtml((outcome.planHash ?? "").slice(0, 12))})</summary>
          <pre class="code-block">${escHtml(outcome.canonicalSource)}</pre>
        </details>`
      : "";

    this.#elPanelSql.innerHTML = `
      <div class="panel-pad">
        <div class="sql-toolbar">
          ${trailHtml}
          <div class="sql-toolbar-actions">
            <button type="button" class="btn btn-sm" id="copy-sql-btn">Copy SQL</button>
            <button type="button" class="btn btn-sm" id="download-sql-btn" data-testid="download-sql-btn">Download .sql</button>
          </div>
        </div>
        <pre class="code-block sql-code" data-testid="sql-code" id="sql-code">${sqlHtml}</pre>
        ${paramsSectionHtml}
        ${settingsSectionHtml}
        ${sourceHtml}
      </div>
    `;

    this.#elPanelSql.querySelector<HTMLButtonElement>("#copy-sql-btn")?.addEventListener("click", (e) => {
      void copyText(outcome.sql ?? "", e.currentTarget as HTMLButtonElement);
    });
    this.#elPanelSql.querySelector<HTMLButtonElement>("#download-sql-btn")?.addEventListener("click", () => {
      const header = `-- Generated by @chdf/chdf (planHash: ${outcome.planHash ?? "offline"})\n`;
      const blob = new Blob([header + (outcome.sql ?? "") + "\n"], { type: "application/sql;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `chdf-${(outcome.planHash ?? "query").slice(0, 8)}.sql`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });

    const sqlCodeEl = this.#elPanelSql.querySelector("#sql-code")!;
    const refreshSqlHighlight = (): void => {
      const v = this.#hoverVerb ?? this.#pinnedVerb;
      sqlCodeEl.innerHTML = renderHighlightedSql(outcome.sql!, outcome.map ?? [], v);
      this.#elPanelSql.querySelectorAll<HTMLButtonElement>("[data-verb-idx]").forEach((b) => {
        b.classList.toggle("active", Number(b.dataset["verbIdx"]) === v);
      });
    };

    this.#elPanelSql.querySelectorAll<HTMLButtonElement>("[data-verb-idx]").forEach((btn) => {
      const v = Number(btn.dataset["verbIdx"]);
      btn.addEventListener("mouseenter", () => {
        this.#hoverVerb = v;
        refreshSqlHighlight();
      });
      btn.addEventListener("mouseleave", () => {
        this.#hoverVerb = null;
        refreshSqlHighlight();
      });
      btn.addEventListener("click", () => {
        this.#pinnedVerb = this.#pinnedVerb === v ? null : v;
        refreshSqlHighlight();
      });
    });

    // Bidirectional highlight: hover/click SQL stage spans to highlight matching verb pills
    sqlCodeEl.addEventListener("mouseover", (ev) => {
      const hit = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-sql-verb]");
      if (!hit) return;
      const v = Number(hit.dataset["sqlVerb"]);
      if (Number.isFinite(v) && this.#hoverVerb !== v) {
        this.#hoverVerb = v;
        this.#elPanelSql.querySelectorAll<HTMLButtonElement>("[data-verb-idx]").forEach((b) => {
          b.classList.toggle("active", Number(b.dataset["verbIdx"]) === v);
        });
      }
    });
    sqlCodeEl.addEventListener("mouseleave", () => {
      if (this.#hoverVerb !== null) {
        this.#hoverVerb = null;
        const v = this.#pinnedVerb;
        this.#elPanelSql.querySelectorAll<HTMLButtonElement>("[data-verb-idx]").forEach((b) => {
          b.classList.toggle("active", Number(b.dataset["verbIdx"]) === v);
        });
      }
    });
    sqlCodeEl.addEventListener("click", (ev) => {
      const hit = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-sql-verb]");
      if (!hit) return;
      const v = Number(hit.dataset["sqlVerb"]);
      if (Number.isFinite(v)) {
        this.#pinnedVerb = this.#pinnedVerb === v ? null : v;
        refreshSqlHighlight();
      }
    });
  }

  // ---- Artifact Stamp Strip (Provenance & Seal) -----------------------------

  #renderArtifactStamp(opts: {
    readonly testId: string;
    readonly planHash?: string;
    readonly catalogVersion?: string;
    readonly irVersion?: string;
    readonly laws?: readonly LawResult[];
    readonly sealHash?: string;
    readonly labelSha256?: boolean;
    readonly runtime?: string;
    readonly hasIrPermalink?: boolean;
  }): string {
    const items: string[] = [];
    if (opts.planHash) {
      items.push(
        `<span class="artifact-stamp-item" title="${escHtml(opts.planHash)}">planHash <code>${escHtml(opts.planHash.slice(0, 12))}…</code></span>`,
      );
    }
    if (opts.catalogVersion) {
      items.push(
        `<span class="artifact-stamp-item" title="${escHtml(opts.catalogVersion)}">catalogVersion <code>${escHtml(opts.catalogVersion.slice(0, 12))}…</code></span>`,
      );
    }
    if (opts.irVersion) {
      items.push(`<span class="artifact-stamp-item">ir <code>${escHtml(opts.irVersion)}</code></span>`);
    }
    if (opts.laws && opts.laws.length > 0) {
      const provedCount = opts.laws.filter((lw) => lw.verdict === "proved").length;
      const allProved = provedCount === opts.laws.length;
      const label = allProved
        ? `${provedCount} ${provedCount === 1 ? "law" : "laws"} proved`
        : `${provedCount}/${opts.laws.length} laws proved`;
      items.push(`<span class="artifact-stamp-item ${allProved ? "status-text-ok" : "status-text-warn"}">${escHtml(label)}</span>`);
    }
    if (opts.sealHash) {
      const routeLabel = opts.labelSha256 ? "route (sha256)" : "route";
      items.push(
        `<span class="artifact-stamp-item" title="sha256: ${escHtml(opts.sealHash)}">${routeLabel} <code>/q/${escHtml(opts.sealHash.slice(0, 12))}…</code></span>`,
      );
    }
    if (opts.runtime) {
      items.push(`<span class="artifact-stamp-item">runtime <code>chdf/sealed</code> ${escHtml(opts.runtime)}</span>`);
    }
    if (items.length === 0) return "";
    const copyBtn = opts.hasIrPermalink
      ? `<span class="artifact-stamp-actions"><button type="button" class="btn btn-sm" data-copy-permalink-url="1" title="Copy shareable Safe Mode URL (#plan=...)">Copy Permalink URL</button><button type="button" class="btn btn-sm" data-copy-ir-permalink="1" title="Copy canonical toIR() JSON permalink">Copy IR Permalink</button></span>`
      : "";
    return `
      <div class="artifact-stamp" data-testid="${escHtml(opts.testId)}">
        <div class="artifact-stamp-items">${items.join(`<span class="stamp-dot" aria-hidden="true">·</span>`)}</div>
        ${copyBtn}
      </div>
    `;
  }

  // ---- Provenance Panel (Causality, Roles, Ledger, Advisories) --------------

  #renderProvenancePanel(): void {
    const outcome = this.#compileOutcome;
    if (!outcome || !outcome.ok) {
      this.#elPanelProvenance.innerHTML = `<div class="panel-pad"><div class="prov-empty">Compile a valid frame to inspect causality, roles, and advisories.</div></div>`;
      return;
    }

    const causal = outcome.causal;
    const roles = outcome.roles;
    const advs = outcome.advisories ?? [];
    const ledger = outcome.compiled?.ledger;
    const sealHash = outcome.sealPreview?.manifest.queries[0]?.hash;

    const stampHtml = this.#renderArtifactStamp({
      testId: "artifact-stamp-provenance",
      ...(outcome.planHash ? { planHash: outcome.planHash } : {}),
      catalogVersion: outcome.catalogVersion,
      ...(outcome.irVersion ? { irVersion: outcome.irVersion } : {}),
      ...(ledger?.laws ? { laws: ledger.laws } : {}),
      ...(sealHash ? { sealHash } : {}),
      hasIrPermalink: Boolean(outcome.canonicalPlanJson),
    });

    const causalCard = causal
      ? `<div class="prov-card">
          <div class="prov-card-head">
            <span>checkCausal()</span>
            <span class="prov-head-meta ${causal.ok ? "status-text-ok" : "status-text-warn"}">${causal.ok ? "ok · zero look-ahead" : "not certified"}</span>
          </div>
          <div class="prov-empty">Granularity: <code>${escHtml(causal.granularity)}</code></div>
          ${
            causal.violations.length
              ? `<ul class="prov-list">${causal.violations.map((v) => `<li><strong>Violation (verb #${v.verb}):</strong> ${escHtml(v.reason)}</li>`).join("")}</ul>`
              : ""
          }
          ${
            causal.opaque.length
              ? `<div class="prov-empty">Opaque nodes: ${causal.opaque.map((p) => `<code>${escHtml(p.join("."))}</code>`).join(", ")}</div>`
              : ""
          }
          ${
            causal.assumptions.length
              ? `<ul class="prov-list">${causal.assumptions.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>`
              : `<div class="prov-empty">No extra assumptions required.</div>`
          }
        </div>`
      : "";

    const roleEntries: string[] = [];
    if (roles) {
      const r = roles.roles;
      if (r.eventTime) roleEntries.push(`eventTime: <code>${escHtml(r.eventTime)}</code>`);
      if (r.entityKeys?.length) roleEntries.push(`entityKeys: <code>[${r.entityKeys.map(escHtml).join(", ")}]</code>`);
      if (r.tieBreakSeq) roleEntries.push(`tieBreakSeq: <code>${escHtml(r.tieBreakSeq)}</code>`);
      if (r.uniqueOrder) roleEntries.push(`uniqueOrder: <code>true</code>`);
      if (r.uniqueKeys) roleEntries.push(`uniqueKeys: <code>true</code>`);
      if (r.knownAt) roleEntries.push(`knownAt: <code>${escHtml(formatClockRole(r.knownAt))}</code>`);
      if (r.recordedAt) roleEntries.push(`recordedAt: <code>${escHtml(formatClockRole(r.recordedAt))}</code>`);
      if (r.assumedLag) roleEntries.push(`assumedLag: <code>${escHtml(formatDurationLabel(r.assumedLag))}</code>`);
      if (r.lateness) roleEntries.push(`lateness: <code>${escHtml(formatDurationLabel(r.lateness))}</code>`);
      if (r.appendOnly !== undefined) roleEntries.push(`appendOnly: <code>${r.appendOnly ? "true" : "false"}</code>`);
      if (r.concordance) roleEntries.push(`concordance: <code>true</code>`);
      if (r.validInterval) {
        const iv =
          "column" in r.validInterval
            ? `${r.validInterval.column} (step ${formatDurationLabel(r.validInterval.step)}, ${r.validInterval.label})`
            : `[${r.validInterval[0]}, ${r.validInterval[1]})`;
        roleEntries.push(`validInterval: <code>${escHtml(iv)}</code>`);
      }
      if (r.identifiers?.length) {
        const idSummary = r.identifiers
          .map(([col, id]) => ("scheme" in id ? `${col}=${id.scheme}` : `${col}=disabled`))
          .join(", ");
        roleEntries.push(`identifiers: <code>${escHtml(idSummary)}</code>`);
      }
      if (r.assumptions?.length) {
        roleEntries.push(`assumptions: ${r.assumptions.map((a) => `<code>${escHtml(a)}</code>`).join(", ")}`);
      }
    }

    const rolesCard = roles
      ? `<div class="prov-card">
          <div class="prov-card-head">
            <span>Derived Roles (roles())</span>
            <span class="prov-head-meta status-text-muted">${roles.inferred.length} inferred · ${roles.dropped.length} dropped</span>
          </div>
          ${
            roleEntries.length
              ? `<ul class="prov-list">${roleEntries.map((x) => `<li>${x}</li>`).join("")}</ul>`
              : `<div class="prov-empty">No active time/entity roles on output frame.</div>`
          }
          ${
            roles.dropped.length
              ? `<ul class="prov-list">${roles.dropped.map((d) => `<li>Dropped <code>${escHtml(String(d.role))}</code>: ${escHtml(d.reason)}</li>`).join("")}</ul>`
              : ""
          }
        </div>`
      : "";

    const advisoriesCard = `<div class="prov-card">
      <div class="prov-card-head">
        <span>Advisories (advise())</span>
        <span class="prov-head-meta ${advs.length ? "status-text-warn" : "status-text-ok"}">${advs.length}</span>
      </div>
      ${
        advs.length
          ? `<ul class="prov-list">${advs
              .map(
                (a) =>
                  `<li><code>${escHtml(a.code)}</code> — ${escHtml(a.message)}${a.suggestion ? ` <em>(${escHtml(a.suggestion)})</em>` : ""}</li>`,
              )
              .join("")}</ul>`
          : `<div class="prov-empty">No performance or semantic advisories.</div>`
      }
    </div>`;

    const ledgerCard = ledger
      ? (() => {
          const provedCount = ledger.laws.filter((lw) => lw.verdict === "proved").length;
          const allLawsProved = ledger.laws.length > 0 && provedCount === ledger.laws.length && ledger.entries.length === 0;
          const lawsListHtml = ledger.laws.length
            ? `<ul class="prov-law-list">${ledger.laws
                .map(
                  (lw) =>
                    `<li><span class="${lw.verdict === "proved" ? "status-text-ok" : "status-text-warn"}">${escHtml(lw.verdict)}</span> <code>${escHtml(formatLawText(lw.law))}</code></li>`,
                )
                .join("")}</ul>`
            : "";
          const entriesHtml = ledger.entries.length
            ? `<ul class="prov-list">${ledger.entries
                .map((e) => `<li><code>${escHtml(e.verdict)}</code> (${escHtml(e.source)}): ${escHtml(e.what)}</li>`)
                .join("")}</ul>`
            : `<div class="prov-empty">Zero unchecked assumptions or opaque nodes in ledger.</div>`;
          return `<div class="prov-card">
            <div class="prov-card-head">
              <span>Ledger</span>
              <span class="prov-head-meta ${allLawsProved ? "status-text-ok" : "status-text-muted"}">${ledger.laws.length} ${ledger.laws.length === 1 ? "law" : "laws"} · ${ledger.entries.length} ${ledger.entries.length === 1 ? "entry" : "entries"}</span>
            </div>
            ${lawsListHtml}
            ${entriesHtml}
          </div>`;
        })()
      : "";

    const sources = outcome.info?.sources ?? [];
    const sourcesTable = sources.length
      ? `<div class="sub-section">
          <div class="sub-title"><span>Sources (frame.info().sources)</span></div>
          <table class="kv-table">
            <thead><tr><th>Source</th><th>Engine / View</th><th>RMV Lineage</th></tr></thead>
            <tbody>
              ${sources
                .map((s) => {
                  const target = `${s.database}.${s.table}`;
                  const engineView = s.viewKind
                    ? `${s.engine} (${s.viewKind} view)`
                    : s.isView
                      ? `${s.engine} (view)`
                      : s.engine;
                  const rmvText = s.rmvSourceView ? formatRmvSourceSummary(s.rmvSourceView) : "—";
                  return `<tr>
                    <td title="${escHtml(formatFrameSourceSummary(s))}">${escHtml(target)}</td>
                    <td>${escHtml(engineView)}</td>
                    <td>${escHtml(rmvText)}</td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
      : "";

    const fields = outcome.info?.fields ?? [];
    const fieldsTable = fields.length
      ? `<div class="sub-section">
          <div class="sub-title"><span>Output Columns &amp; Domains (frame.info())</span></div>
          <table class="kv-table">
            <thead><tr><th>Column</th><th>ClickHouse Type</th><th>Roles</th><th>Origin</th><th>Domain</th></tr></thead>
            <tbody>
              ${fields
                .map((f) => {
                  const colRoles = f.roles.length ? f.roles.join(", ") : "—";
                  const origin = f.origin ? `${f.origin.database}.${f.origin.table}.${f.origin.column}` : "computed";
                  const dom = formatDomainSummary(f.domain);
                  const typeStr = f.typeText ?? "";
                  const badge = formatTypeBadge(typeStr);
                  return `<tr>
                    <td>${escHtml(f.name)}</td>
                    <td title="${escHtml(badge.full || "Any")}">${escHtml(badge.short)}</td>
                    <td>${escHtml(colRoles)}</td>
                    <td>${escHtml(origin)}</td>
                    <td>${escHtml(dom)}</td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
      : "";

    this.#elPanelProvenance.innerHTML = `
      <div class="panel-pad">
        ${stampHtml}
        <div class="prov-grid">
          ${causalCard}
          ${rolesCard}
          ${advisoriesCard}
          ${ledgerCard}
        </div>
        ${sourcesTable}
        ${fieldsTable}
      </div>
    `;

    this.#elPanelProvenance
      .querySelector<HTMLButtonElement>("[data-copy-permalink-url]")
      ?.addEventListener("click", (e) => {
        if (outcome.canonicalPlanJson) {
          const url = `${window.location.origin}${window.location.pathname}#plan=${encodePermalink(outcome.canonicalPlanJson)}`;
          void copyText(url, e.currentTarget as HTMLButtonElement);
        }
      });

    this.#elPanelProvenance
      .querySelector<HTMLButtonElement>("[data-copy-ir-permalink]")
      ?.addEventListener("click", (e) => {
        if (outcome.canonicalPlanJson) {
          void copyText(outcome.canonicalPlanJson, e.currentTarget as HTMLButtonElement);
        }
      });
  }

  // ---- Console Panel (Mirrors Node / Terminal Printers) ---------------------

  #renderConsolePanel(): void {
    const blocks: string[] = [];
    const compile = this.#compileOutcome;
    const live = this.#liveOutcome;

    if (compile?.ok) {
      if (compile.frameSummary) {
        blocks.push(`// console.log(frame)\n${compile.frameSummary}`);
      }
      if (compile.compiledSummary) {
        blocks.push(`// console.log(frame.sql())\n${compile.compiledSummary}`);
      }
      if (!compile.frameSummary && compile.consoleText) {
        blocks.push(compile.consoleText);
      }
    } else if (compile?.error) {
      const errLines = [`${compile.error.code}: ${compile.error.message}`];
      if (compile.error.suggestion) errLines.push(`  Fix: ${compile.error.suggestion}`);
      blocks.push(`// Compile error\n${errLines.join("\n")}`);
    }

    if (live) {
      const serverMs = live.stats?.elapsedMs;
      const timing =
        serverMs !== undefined && Number.isFinite(serverMs)
          ? `${formatElapsedMs(serverMs)} server · ${formatElapsedMs(live.elapsedMs)} round-trip`
          : formatElapsedMs(live.elapsedMs);
      blocks.push(`// Output (${timing})\n${live.consoleText}`);
    }

    if (this.#doctorReport) {
      blocks.push(`// conn.doctor().text\n${this.#doctorReport.text}`);
    }

    const devtoolsShortcut = IS_MAC ? "⌥⌘J" : "F12";
    blocks.push(
      [
        `// Browser DevTools Console (${devtoolsShortcut}) — frames are lazy (L1); await a terminal to run live:`,
        '//   await db.default.uk_price_paid.filter(r => r.type.eq("detached")).select("date", "town", "price").show(5)',
        "//   const tbl = await db.default.uk_price_paid.limit(5).collect(); console.table([...tbl.rows()])",
        '//   await db.default.uk_price_paid.agg(() => ({ n: count() })).scalar()',
        '//   help("wavg") · searchDocs("rolling") · formatSql(...) · encodeCursor(...) · toLocal(chdf.lastTable)',
        '//   defineTable(...) · planMigration(...) · fromDdl(...) · createMcpServer(...) · toLlmTools(...)',
      ].join("\n"),
    );

    this.#elPanelConsole.innerHTML = `<pre class="console-pre">${escHtml(blocks.join("\n\n") || "// Ready.")}</pre>`;
  }

  // ---- Seal Panel (`chdf/seal` + `chdf/sealed` Client) ----------------------

  #renderSealPanel(): void {
    const outcome = this.#compileOutcome;
    const frame: AnyFrame | undefined =
      outcome?.action?.kind === "frame"
        ? outcome.action.frame
        : outcome?.action?.kind === "terminal"
          ? outcome.action.frame
          : undefined;

    const alias =
      outcome?.primaryTable?.table
        ? `${outcome.primaryTable.table}_query`
        : "query";

    const targets: readonly SealTarget[] = ["endpoints", "handlers", "views", "direct", "mv", "static"];
    const targetSwitchHtml = `
      <div class="inline-switch" role="group" aria-label="Seal target">
        ${targets
          .map(
            (tg) =>
              `<button type="button" data-seal-target="${tg}" aria-pressed="${this.#sealTarget === tg}">${tg}</button>`,
          )
          .join("")}
      </div>
    `;

    let bodyHtml = "";
    let stampHtml = "";
    let manifestJson = "";
    let serverArtifact = "";
    let clientSnippet = "";

    if (outcome?.action?.kind === "seal") {
      const out = outcome.action.output;
      manifestJson = JSON.stringify(out.manifest, null, 2);
      serverArtifact = out.serverArtifact;
      const firstQ = out.manifest.queries[0];
      clientSnippet = buildSealedClientSnippet(
        firstQ?.alias ?? alias,
        out.manifest.target,
        firstQ?.parameters.map((p) => p.name) ?? [],
      );
      stampHtml = this.#renderArtifactStamp({
        testId: "artifact-stamp-seal",
        ...(firstQ?.planHash ? { planHash: firstQ.planHash } : {}),
        catalogVersion: outcome.catalogVersion,
        irVersion: outcome.irVersion ?? "0.5.0",
        ...(firstQ?.hash ? { sealHash: firstQ.hash } : {}),
        labelSha256: true,
        runtime: CHDF_SEALED_GZIP_KB,
        hasIrPermalink: Boolean(outcome.canonicalPlanJson),
      });
      bodyHtml = this.#renderSealBody(
        out.warnings,
        manifestJson,
        serverArtifact,
        clientSnippet,
        out.manifest.target,
        out.manifest.sealVersion,
      );
    } else if (frame) {
      const res = sealFramePreview(frame, { alias, target: this.#sealTarget });
      if (res.output) {
        const out = res.output;
        manifestJson = JSON.stringify(out.manifest, null, 2);
        serverArtifact = out.serverArtifact;
        const firstQ = out.manifest.queries[0];
        clientSnippet = buildSealedClientSnippet(
          firstQ?.alias ?? alias,
          this.#sealTarget,
          firstQ?.parameters.map((p) => p.name) ?? [],
        );
        stampHtml = this.#renderArtifactStamp({
          testId: "artifact-stamp-seal",
          ...(firstQ?.planHash ?? outcome?.planHash ? { planHash: firstQ?.planHash ?? outcome?.planHash } : {}),
          ...(outcome?.catalogVersion ? { catalogVersion: outcome.catalogVersion } : {}),
          irVersion: outcome?.irVersion ?? "0.5.0",
          ...(firstQ?.hash ? { sealHash: firstQ.hash } : {}),
          labelSha256: true,
          runtime: CHDF_SEALED_GZIP_KB,
          hasIrPermalink: Boolean(outcome?.canonicalPlanJson),
        });
        bodyHtml = this.#renderSealBody(
          out.warnings,
          manifestJson,
          serverArtifact,
          clientSnippet,
          this.#sealTarget,
          out.manifest.sealVersion,
        );
      } else {
        bodyHtml = `<div class="error-box"><div class="error-head"><span class="error-code">SEAL</span></div><div class="error-msg">${escHtml(res.error ?? "Unable to seal frame.")}</div></div>`;
      }
    } else {
      bodyHtml = `<div class="prov-empty">Build a Frame to preview its SHA-256 sealed manifest and server deployment artifact.</div>`;
    }

    this.#elPanelSeal.innerHTML = `
      <div class="panel-pad">
        <div class="seal-header">
          <div class="seal-target-row">
            <span class="seal-target-label">Seal Target</span>
            ${targetSwitchHtml}
          </div>
          <span class="prov-empty"><code>npx @chdf/chdf seal queries.ts --target ${escHtml(this.#sealTarget)}</code></span>
        </div>
        ${stampHtml}
        ${bodyHtml}
      </div>
    `;

    this.#elPanelSeal.querySelectorAll<HTMLButtonElement>("[data-seal-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.#sealTarget = btn.dataset["sealTarget"] as SealTarget;
        this.#renderSealPanel();
      });
    });

    this.#elPanelSeal
      .querySelector<HTMLButtonElement>("[data-copy-permalink-url]")
      ?.addEventListener("click", (e) => {
        if (outcome?.canonicalPlanJson) {
          const url = `${window.location.origin}${window.location.pathname}#plan=${encodePermalink(outcome.canonicalPlanJson)}`;
          void copyText(url, e.currentTarget as HTMLButtonElement);
        }
      });

    this.#elPanelSeal
      .querySelector<HTMLButtonElement>("[data-copy-ir-permalink]")
      ?.addEventListener("click", (e) => {
        if (outcome?.canonicalPlanJson) {
          void copyText(outcome.canonicalPlanJson, e.currentTarget as HTMLButtonElement);
        }
      });

    this.#elPanelSeal.querySelector<HTMLButtonElement>("#copy-manifest-btn")?.addEventListener("click", (e) => {
      void copyText(manifestJson, e.currentTarget as HTMLButtonElement);
    });
    this.#elPanelSeal.querySelector<HTMLButtonElement>("#copy-artifact-btn")?.addEventListener("click", (e) => {
      void copyText(serverArtifact, e.currentTarget as HTMLButtonElement);
    });
    this.#elPanelSeal.querySelector<HTMLButtonElement>("#copy-sealed-client-btn")?.addEventListener("click", (e) => {
      void copyText(clientSnippet, e.currentTarget as HTMLButtonElement);
    });
  }

  #renderSealBody(
    warnings: readonly string[],
    manifestJson: string,
    serverArtifact: string,
    clientSnippet: string,
    target: SealTarget,
    sealVersion: string,
  ): string {
    const warnHtml = warnings.length
      ? `<div class="error-box budget" style="margin:0"><div class="error-msg">${warnings.map(escHtml).join("\n")}</div></div>`
      : "";
    return `
      ${warnHtml}
      <div class="sub-section">
        <div class="sub-title">
          <span>Browser Client (chdf/sealed)</span>
          <button type="button" class="btn btn-sm" id="copy-sealed-client-btn">Copy snippet</button>
        </div>
        <pre class="code-block">${tintCodeSnippet(clientSnippet, "ts")}</pre>
      </div>
      <div class="sub-section">
        <div class="sub-title">
          <span>Manifest JSON (sealVersion ${escHtml(sealVersion)})</span>
          <button type="button" class="btn btn-sm" id="copy-manifest-btn">Copy manifest</button>
        </div>
        <pre class="code-block">${tintCodeSnippet(manifestJson, "json")}</pre>
      </div>
      <details class="quiet-details">
        <summary>Server Artifact (--target ${escHtml(target)})</summary>
        <div style="display:flex;justify-content:flex-end;padding:6px 10px 0">
          <button type="button" class="btn btn-sm" id="copy-artifact-btn">Copy artifact</button>
        </div>
        <pre class="code-block">${escHtml(serverArtifact)}</pre>
      </details>
    `;
  }

  // ---- Doctor Modal ---------------------------------------------------------

  async #openDoctorModal(): Promise<void> {
    this.#elDoctorModal.classList.remove("hidden");

    if (this.#target === "offline") {
      this.#elDoctorBody.innerHTML = `
        <div class="prov-empty">Currently in <strong>Offline Snapshot</strong> mode (zero network). Switch to ClickHouse Playground or Local ClickHouse to probe live server capabilities via <code>conn.doctor()</code>.</div>
        <div><button type="button" class="btn btn-primary" id="doctor-connect-play">Connect &amp; probe play.clickhouse.com</button></div>
      `;
      this.#elDoctorBody.querySelector("#doctor-connect-play")?.addEventListener("click", () => {
        this.#setTarget("playground");
        void this.#openDoctorModal();
      });
      return;
    }

    if (!this.#doctorReport) {
      const host = this.#target === "playground" ? PLAYGROUND_HOST : hostOfUrl(this.#localUrl);
      this.#elDoctorBody.innerHTML = `<div class="prov-empty">Probing ${escHtml(host)}…</div>`;
      try {
        await this.#getLiveConnection();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.#elDoctorBody.innerHTML = `<div class="error-box" style="margin:0"><div class="error-head"><span class="error-code">E-CONNECT</span></div><div class="error-msg">${escHtml(msg)}</div></div>`;
        return;
      }
    }

    const report = this.#doctorReport;
    if (!report) return;
    const cap = report.capabilities;

    this.#elDoctorBody.innerHTML = `
      <table class="kv-table">
        <tbody>
          <tr><th>Server Version</th><td>${escHtml(cap.serverVersion)}</td><th>Time Zone</th><td>${escHtml(cap.serverTimeZone)}</td></tr>
          <tr><th>Active Codec</th><td>${escHtml(formatCodecLabel(cap.codec))} (${escHtml(cap.codec)})</td><th>HTTP Compression</th><td>${cap.httpCompression ? "yes" : "no"}</td></tr>
          <tr><th>Framed Responses</th><td>${cap.framedResponses ? "yes" : "no"}</td><th>Exception Tag</th><td>${cap.exceptionTag ? "yes" : "no"}</td></tr>
          <tr><th>Server Query Cache</th><td>${cap.serverQueryCache ? "yes" : "no"}</td><th>Cancellation</th><td>${escHtml(cap.cancel)}</td></tr>
        </tbody>
      </table>
      <div class="sub-section">
        <div class="sub-title">
          <span>conn.doctor().text</span>
          <button type="button" class="btn btn-sm" id="copy-doctor-btn">Copy report</button>
        </div>
        <pre class="code-block">${escHtml(report.text)}</pre>
      </div>
    `;
    this.#elDoctorBody.querySelector<HTMLButtonElement>("#copy-doctor-btn")?.addEventListener("click", (e) => {
      void copyText(report.text, e.currentTarget as HTMLButtonElement);
    });
    this.#renderConsolePanel();
  }

  // ---- What's Available Modal (Cmd/Ctrl+K) ----------------------------------

  #openAvailableModal(): void {
    this.#elAvailableModal.classList.remove("hidden");
    this.#elAvailableSearch.value = "";
    this.#renderAvailableBody("");
    window.setTimeout(() => {
      this.#elAvailableSearch.focus();
    }, 10);
  }

  #renderAvailableBody(rawFilter: string): void {
    const q = rawFilter.trim().toLowerCase();
    const matches = (...parts: (string | undefined)[]): boolean => {
      if (!q) return true;
      return parts.some((p) => p && p.toLowerCase().includes(q));
    };

    const sections: string[] = [];

    // 1. Active Semantic Models defined in the current editor
    const models = this.#compileOutcome?.models ?? [];
    if (models.length > 0) {
      const cards: string[] = [];
      for (const m of models) {
        for (const tbl of m.tables) {
          const hasModelItems = tbl.measures.length > 0 || tbl.dimensions.length > 0 || tbl.relations.length > 0;
          if (!hasModelItems) continue;
          const fullName = `${tbl.database}.${tbl.table}`;
          const mItems = tbl.measures.filter((x) => matches(fullName, x.name, x.description, x.unit, "measure"));
          const dItems = tbl.dimensions.filter((x) => matches(fullName, x.name, x.description, "dimension"));
          const rItems = tbl.relations.filter((x) => matches(fullName, x.name, x.to, x.expect, "relation"));
          if (!matches(fullName, "model") && mItems.length === 0 && dItems.length === 0 && rItems.length === 0) continue;

          const showMeasures = mItems.length > 0 ? mItems : tbl.measures;
          const showDims = dItems.length > 0 ? dItems : tbl.dimensions;
          const showRels = rItems.length > 0 ? rItems : tbl.relations;

          cards.push(`
            <div class="avail-card">
              <div class="avail-card-head">
                <span class="avail-card-title">${escHtml(fullName)}</span>
                <span class="avail-card-meta">Semantic model table</span>
              </div>
              ${
                showMeasures.length
                  ? `<div class="avail-group"><span class="avail-group-label">Measures</span><div class="avail-chips">${showMeasures
                      .map(
                        (ms) =>
                          `<button type="button" class="avail-chip" data-insert="${escHtml(JSON.stringify(ms.name))}" title="${escHtml(ms.description ?? `Insert measure "${ms.name}"`)}"><span class="avail-chip-name">${escHtml(ms.name)}</span>${ms.unit ? `<span class="avail-chip-meta">${escHtml(ms.unit)}</span>` : ""}</button>`,
                      )
                      .join("")}</div></div>`
                  : ""
              }
              ${
                showDims.length
                  ? `<div class="avail-group"><span class="avail-group-label">Dimensions</span><div class="avail-chips">${showDims
                      .map(
                        (dm) =>
                          `<button type="button" class="avail-chip" data-insert="${escHtml(JSON.stringify(dm.name))}" title="${escHtml(dm.description ?? `Insert dimension "${dm.name}"`)}"><span class="avail-chip-name">${escHtml(dm.name)}</span></button>`,
                      )
                      .join("")}</div></div>`
                  : ""
              }
              ${
                showRels.length
                  ? `<div class="avail-group"><span class="avail-group-label">Relations</span><div class="avail-chips">${showRels
                      .map((rl) => {
                        const badge = rl.expect ?? rl.kind ?? "m:1";
                        return `<button type="button" class="avail-chip" data-insert="${escHtml(JSON.stringify(rl.name))}" title="Join ${escHtml(badge)} to ${escHtml(rl.to)}"><span class="avail-chip-name">${escHtml(rl.name)}</span><span class="avail-chip-meta">→ ${escHtml(rl.to)} (${escHtml(badge)})</span></button>`;
                      })
                      .join("")}</div></div>`
                  : ""
              }
            </div>
          `);
        }
      }
      if (cards.length > 0) {
        sections.push(`
          <section class="avail-section">
            <div class="avail-section-title">Active Semantic Model</div>
            ${cards.join("")}
          </section>
        `);
      }
    }

    // 2. Current Query Columns in scope
    const fields = this.#compileOutcome?.info?.fields ?? [];
    if (fields.length > 0) {
      const matchedFields = fields.filter((f) => {
        const vals = f.domain?.list?.values.map((v) => v.value ?? "").join(" ") ?? "";
        return matches(f.name, f.typeText, vals, "column", "query");
      });
      if (matchedFields.length > 0) {
        const chipsHtml = matchedFields
          .map((f) => {
            const b = formatTypeBadge(f.typeText ?? "");
            const closed = f.domain?.list?.standing === "closed" ? f.domain.list.values.map((v) => v.value).filter((v): v is string => v !== null) : [];
            const valsHtml = closed.length
              ? `<div class="avail-enum-row">${closed
                  .slice(0, 8)
                  .map(
                    (v) =>
                      `<button type="button" class="avail-val-chip" data-insert="${escHtml(JSON.stringify(v))}" title="Insert allowed value ${escHtml(JSON.stringify(v))}">${escHtml(v)}</button>`,
                  )
                  .join("")}${closed.length > 8 ? `<span class="avail-chip-meta">+${closed.length - 8} more</span>` : ""}</div>`
              : "";
            return `
              <div class="avail-col-item">
                <button type="button" class="avail-chip" data-insert="${escHtml(JSON.stringify(f.name))}" title="Insert column name ${escHtml(JSON.stringify(f.name))}">
                  <span class="avail-chip-name">${escHtml(f.name)}</span>
                  <span class="avail-chip-meta">${escHtml(b.short)}</span>
                </button>
                ${valsHtml}
              </div>
            `;
          })
          .join("");
        sections.push(`
          <section class="avail-section">
            <div class="avail-section-title">Current Query Columns (${matchedFields.length})</div>
            <div class="avail-col-grid">${chipsHtml}</div>
          </section>
        `);
      }
    }

    // 3. Catalog Tables & their columns
    const primaryTbl = this.#compileOutcome?.primaryTable?.table;
    const sortedTables = [...this.#activeSnapshot.tables].sort((a, b) => {
      if (a.table === primaryTbl) return -1;
      if (b.table === primaryTbl) return 1;
      const ra = a.rows ? BigInt(a.rows) : 0n;
      const rb = b.rows ? BigInt(b.rows) : 0n;
      return rb > ra ? 1 : rb < ra ? -1 : a.table.localeCompare(b.table);
    });
    const tableCards: string[] = [];
    for (const tbl of sortedTables) {
      const tableMatches = matches(tbl.table, tbl.database, tbl.sortingKey.join(" "), "table");
      const matchedCols = tbl.columns.filter((c) => {
        const vals = c.domain.list?.values.map((v) => v.value ?? "").join(" ") ?? "";
        return matches(c.name, c.typeText, vals);
      });
      if (!tableMatches && matchedCols.length === 0) continue;
      const showCols = q && !tableMatches ? matchedCols : tbl.columns.slice(0, 14);
      const hiddenCount = q && !tableMatches ? 0 : Math.max(0, tbl.columns.length - showCols.length);
      const sk = tbl.sortingKey.length ? `Key: (${tbl.sortingKey.join(", ")})` : tbl.engine;
      tableCards.push(`
        <div class="avail-card">
          <div class="avail-card-head">
            <button type="button" class="avail-table-btn" data-insert="${escHtml(`db.${tbl.database}.${tbl.table}`)}" title="Insert db.${escHtml(tbl.database)}.${escHtml(tbl.table)}">db.${escHtml(tbl.database)}.<strong>${escHtml(tbl.table)}</strong></button>
            <span class="avail-card-meta">${escHtml(formatTableRowCount(tbl.rows))} rows · ${escHtml(sk)}</span>
          </div>
          <div class="avail-chips">
            ${showCols
              .map((c) => {
                const b = formatTypeBadge(c.typeText);
                const keyMark = c.keys.sorting ? " ★" : "";
                return `<button type="button" class="avail-chip" data-insert="${escHtml(c.name)}" title="${escHtml(`${c.name}: ${b.full}${c.keys.sorting ? " (sorting key)" : ""}`)}"><span class="avail-chip-name">${escHtml(c.name)}${keyMark}</span><span class="avail-chip-meta">${escHtml(b.short)}</span></button>`;
              })
              .join("")}
            ${hiddenCount > 0 ? `<span class="avail-chip-meta">+${hiddenCount} more cols (search to filter)</span>` : ""}
          </div>
        </div>
      `);
    }
    if (tableCards.length > 0) {
      sections.push(`
        <section class="avail-section">
          <div class="avail-section-title">Catalog Tables</div>
          ${tableCards.join("")}
        </section>
      `);
    }

    // 4. Plain-English Function Reference (powered by optional `chdf/guide`)
    if (!q) {
      const totalFuncs = functionDocs().length;
      const helperGroups: readonly {
        readonly group: string;
        readonly items: readonly { readonly label: string; readonly insert: string; readonly desc: string }[];
      }[] = [
        {
          group: "Filter & Shape",
          items: [
            { label: ".filter((r) => ...)", insert: ".filter((r) => r.)", desc: "Keep rows matching typed predicates (eq, ge, isIn, contains)" },
            { label: ".select(...cols)", insert: '.select("")', desc: "Pick output columns, rename via { alias: 'col' }, or pass cols.* selectors (cols.numeric(), cols.exclude(...))" },
            { label: ".assign((r) => ({ ... }))", insert: ".assign((r) => ({  }))", desc: "Add computed columns while keeping existing ones" },
            { label: ".nest(name, { by, select })", insert: '.nest("items", { by: "", select: [""] })', desc: "Collapse detail columns into a grouped Array(Tuple(...)) column" },
            { label: ".joinLocal(rows, on)", insert: '.joinLocal([{ id: 1, label: "A" }], "id")', desc: "Join a server Frame with local JS rows or an externalTable() payload" },
            { label: ".sortBy(desc(...))", insert: '.sortBy(desc(""))', desc: "Order rows explicitly with deterministic nulls" },
            { label: ".after(cursor)", insert: ".after(cursor)", desc: "Parameterized keyset pagination aligned to .sortBy() (pair with encodeCursor / decodeCursor)" },
            { label: ".limit(n)", insert: ".limit(20)", desc: "Cap returned rows" },
          ],
        },
        {
          group: "Aggregate, Semantic Models & AI / MCP",
          items: [
            { label: ".groupBy(...).agg(...)", insert: '.groupBy("")\n  .agg((r) => ({ n: count() }))', desc: "Group rows and compute aggregates (narrows schema)" },
            { label: "createModel(conn, { ... })", insert: "createModel(conn, {\n  default: {\n    \n  },\n})", desc: "Define reusable measures, derived dimensions, and relations" },
            { label: "summarize(table, { by, measures })", insert: 'summarize(, { by: [""], measures: [""] })', desc: "Query a model table by named dimensions and measures" },
            { label: "rollup(frame, { by })", insert: 'rollup(, { by: [""] })', desc: "Safely re-aggregate additive and ratio measures (Σnum / Σden)" },
            { label: "fromRequest(model, req, policy)", insert: "fromRequest(, , )", desc: "Validate and compile a governed JSON analytical request" },
            { label: "createMcpServer({ model, policy })", insert: "createMcpServer({ model, policy, maxScanRows: 10_000_000, requireCausal: true })", desc: "Zero-dependency guardrailed MCP JSON-RPC 2.0 server (default-closed safe plans)" },
            { label: "toLlmTools(target, { provider })", insert: 'toLlmTools(model, { provider: "openai", policy })', desc: "Emit OpenAI, Anthropic, or Gemini function-calling tool schemas" },
          ],
        },
        {
          group: "Time Series, Discovery, Cursors & Safety",
          items: [
            { label: ".resample('1y', { on, tz })", insert: '.resample("1y", { on: "", tz: "UTC" })', desc: "Bucket timestamps into calendar or fixed windows" },
            { label: "ts.rollingStats({ on, by, value, window })", insert: '.pipe(ts.rollingStats({ on: "date", by: "symbol", value: "price", window: "30d" }))', desc: "Causal rolling mean, std, min, and max (also ts.ewma)" },
            { label: ".values('col', { limit: 10 })", insert: '.values("", { limit: 10 })', desc: "Bounded distinct value counts with completeness metadata" },
            { label: ".describe({ columns, top: 3 })", insert: '.describe({ columns: [""], top: 3 })', desc: "Bounded column profile (nulls, distinct, min, max, top)" },
            { label: ".expect(law.unique(...))", insert: '.expect(law.unique(""))', desc: "Prove or check uniqueness, non-null, and causal laws" },
            { label: "encodeCursor({ ... })", insert: "encodeCursor({  })", desc: "Encode lossless base64url keyset cursor token for .after(cursor) (inverse: decodeCursor)" },
            { label: "formatSql(sql)", insert: "formatSql(q.sql().sql)", desc: "Pretty-print compiled ClickHouse SQL with clause indentation" },
            { label: 'help("wavg")', insert: 'help("")', desc: "Print a plain-English explanation and example for any chdf function" },
          ],
        },
        {
          group: "Domain Packs (qf, macro, futures, otel, analytics, genai & ops)",
          items: [
            { label: "qf.realizedVol({ price, rows })", insert: '.pipe(qf.realizedVol({ price: "price", orderBy: "date", by: "symbol", rows: 21 }))', desc: "Annualized rolling realized volatility (also qf.parkinsonVol, qf.drawdown, qf.sharpe)" },
            { label: "qf.bsGreeks({ spot, strike, ... })", insert: 'qf.bsGreeks({ spot: r.spot, strike: r.strike, time: r.ttm, rate: 0.045, vol: r.iv, kind: "call" })', desc: "Closed-form Black-Scholes price & Greeks (delta, gamma, vega, theta, vanna, volga)" },
            { label: "qf.bondMetrics({ couponRate, yield, maturity })", insert: "qf.bondMetrics({ couponRate: 0.05, yield: 0.045, maturity: 10 })", desc: "Fixed-income price, duration, DV01 & convexity (also qf.bondYtm, qf.creditTriangle, qf.mertonCredit)" },
            { label: "macro.debtDynamics({ debtToGdp, nominalRate, nominalGrowth })", insert: "macro.debtDynamics({ debtToGdp: r.debt_to_gdp, nominalRate: r.rate, nominalGrowth: r.growth, primaryBalance: r.pb })", desc: "Sovereign/sector r - g snowball & stabilizing primary balance (also macro.debtServiceRatio, macro.maturityWall)" },
            { label: "macro.macroQuadrant({ growth, inflation })", insert: "macro.macroQuadrant({ growth: r.growth, inflation: r.inflation })", desc: "2x2 growth x inflation regime classifier (also macro.vintageAsOf, macro.fedFundsImpliedMove, macro.fxCarry)" },
            { label: "futures.crackSpread({ preset: '3:2:1', ... })", insert: 'futures.crackSpread({ preset: "3:2:1", crude: r.crude, gasoline: r.rbob, distillate: r.ho })', desc: "CME refinery crack margin in $/bbl (also futures.rollYield, futures.soybeanCrush, futures.oilshare, futures.cattleCrush)" },
            { label: "futures.cheapestToDeliver({ contract, bondId, ... })", insert: '.pipe(futures.cheapestToDeliver({ contract: "contract", bondId: "bond_id", cleanPrice: "clean", futuresPrice: "fut_px", conversionFactor: "cf", daysToDelivery: "days", repoRate: "repo", bondDv01: "dv01" }))', desc: "CME Treasury futures delivery basis & deterministic CTD bond selection (also futures.sofrFutures, futures.continuousReturns, futures.cotIndex)" },
            { label: "otel.redMetrics({ by })", insert: '.pipe(otel.redMetrics({ by: ["ServiceName"] }))', desc: "OpenTelemetry Rate, Errors & Duration (avg/p50/p95/p99 ms) from trace spans" },
            { label: "otel.counterRate({ value, on, by })", insert: '.pipe(otel.counterRate({ value: "value", on: "timestamp", by: "service", per: "second" }))', desc: "Reset-aware cumulative counter increase & rate (also otel.histogramQuantiles, otel.sloSummary, otel.burnRateAlert, otel.serviceDependencies)" },
            { label: "otel.histogramQuantiles({ ... })", insert: '.pipe(otel.histogramQuantiles({ bounds: "bounds", counts: "counts", quantiles: [0.5, 0.95, 0.99] }))', desc: "Exact bucketed OTel histogram quantile estimation (also otel.apdex, otel.traceSummary)" },
            { label: "analytics.funnel({ steps, window })", insert: '.pipe(analytics.funnel({ steps: ["view", "cart", "buy"], window: "1h", by: "channel" }))', desc: "Multi-step conversion funnel via ClickHouse windowFunnel (also analytics.retention, analytics.dauMau, analytics.sessionize)" },
            { label: "analytics.userPaths({ maxSteps, topN })", insert: ".pipe(analytics.userPaths({ maxSteps: 3, topN: 10 }))", desc: "Deterministic top-N ordered user journey paths (also analytics.cohortLtv, analytics.attribution, analytics.abTest)" },
            { label: "analytics.cohortLtv({ ... })", insert: '.pipe(analytics.cohortLtv({ value: "revenue", unit: "week", maxPeriods: 8 }))', desc: "Cumulative N-period cohort lifetime value & ARPU curves" },
            { label: "genai.costAttribution(spans, pricing)", insert: 'genai.costAttribution(spans, pricing, { currency: "USD", summarize: true })', desc: "Causal backward asofJoin LLM cost & cache savings attribution (also genai.withGenAiAttrs, genai.tokenUsage, genai.latencyMetrics, genai.evalSummary, genai.agentTraceTree)" },
            { label: "genai.conversationSummary({ on })", insert: '.pipe(genai.conversationSummary({ on: "timestamp" }))', desc: "Multi-turn conversation turns, duration, token growth, and cost (also genai.retrievalMetrics for RAG recall/latency)" },
            { label: "ops.partHealth({ warnParts: 300 })", insert: ".pipe(ops.partHealth({ warnParts: 300 }))", desc: "ClickHouse MergeTree part health & compression audit (also ops.queryLogSummary, ops.slowQueries, ops.fullScanQueries, ops.liveQueries, ops.queryErrors, ops.sealedQueryStats, ops.stuckMutations, ops.activeMerges)" },
            { label: "ops.replicaHealth() / diskCacheHealth() / dictionaryHealth()", insert: ".pipe(ops.replicaHealth())", desc: "Replication lag & queue health, filesystem cache hit rates, and dictionary memory/load status" },
          ],
        },
        {
          group: "Spatial Analytics, H3 & GeoParquet (geo.* & @chdf/chdf/geo)",
          items: [
            { label: "geo.haversineM(lon1, lat1, lon2, lat2)", insert: "geo.haversineM(r.lon, r.lat, -122.4194, 37.7749)", desc: "44 typed ClickHouse geo.* & H3 expression builders (haversineM, toH3, pointInPolygon, polygonAreaSpherical, ...)" },
            { label: "guardCoords(lon, lat) / safeToH3(lon, lat, res)", insert: "guardCoords(r.lon, r.lat)", desc: "WGS 84 coordinate & H3 hygiene guards (also guardH3, h3Index, geoBboxFilter)" },
            { label: "spatialJoin(left, right, opts) / nearestNeighbors(...)", insert: 'spatialJoin(left, right, { leftLon: "lon", leftLat: "lat", rightLon: "lon", rightLat: "lat", maxDistanceM: 1000 })', desc: "H3-indexed distance spatial joins, k-NN, and fanout-safe geoCrosswalk" },
            { label: "spatialAccessibility / hotspotsGetisOrd / mvtTileQuery", insert: "lonLatToTile(-122.4194, 37.7749, 12)", desc: "2SFCA accessibility, weightedCentroid, spatialDensity, Getis-Ord Gi* hotspots, distanceDecay/idwWeight/compWeighting, and slippy/MVT tiles" },
            { label: "toWkb / parseWkb / toWkt / parseWkt / toGeoJsonGeometry", insert: 'toWkt({ type: "Point", coordinates: [-122.4194, 37.7749] })', desc: "Pure-JS ISO WKB/EWKB, WKT, and GeoJSON codecs (plus GeoParquet 1.1 bbox via writeParquet)" },
          ],
        },
        {
          group: "Lakehouse, Contracts, Audience, Receipts & Incrementalization",
          items: [
            { label: "cols.numeric() / cols.exclude(...)", insert: "cols.numeric()", desc: "Declarative schema-aware column selectors for select(), groupBy(), and agg()" },
            { label: "externalTable(name, rows) / camelCasePlugin() / tenantRlsPlugin()", insert: 'externalTable("weights", [{ id: 1, w: 0.5 }])', desc: "Named local lookup tables for joinLocal() and composable connection plugins (.withPlugin(...))" },
            { label: "writeParquet / readParquet / parquetToLocal / openIcebergTable", insert: "writeParquet([{ id: 1, px: 42.5 }])", desc: "Pure-JS Parquet reader/writer (@chdf/chdf/parquet) & Iceberg REST + adaptiveExecute (@chdf/chdf/lake)" },
            { label: "toOdcs / fromOdcs / compileDataChecks / toOssie / fromOssie", insert: "toOdcs(model)", desc: "ODCS v3.2 data contracts (@chdf/chdf/contracts) & Apache Ossie semantic model interchange (@chdf/chdf/ossie)" },
            { label: "defineAudienceView / renderAudienceHtml / createHybridPreaggConnector", insert: "defineAudienceView({ id: 'brief', title: 'Brief', frame })", desc: "Provenance-linked Audience Views (@chdf/chdf/audience) & Mosaic hybrid pre-agg rollups (@chdf/chdf/mosaic)" },
            { label: "createReceipt / verifyReceipt / createReceiptLedger", insert: "createReceipt({ planHash, sql, rows })", desc: "SHA-256 cryptographic execution receipts & tamper-evident ledgers (@chdf/chdf/receipt)" },
            { label: "planIncrementalization / emitFelderaSql / synthesizeMv", insert: 'planIncrementalization(frame, { viewName: "mv_live", lateness: "5 MINUTE" })', desc: "Route frames across ClickHouse incremental MV, RMV, and L8-quoted Feldera/DBSP SQL (@chdf/chdf/seal)" },
          ],
        },
        {
          group: "Auto-Hydration, Schema DDL & Local I/O (0 B Network)",
          items: [
            { label: "fromRows([...])", insert: 'fromRows([{ ticker: "AAPL", price: 195.5 }])', desc: "Infer static schema directly from JS row objects for toLocal()" },
            { label: "toLocal(table)", insert: "toLocal(table)", desc: "Filter, assign, join, group, and sort a Table or row array in memory" },
            { label: "fromCsv(text)", insert: 'fromCsv("sym,px\\nAAPL,190.5")', desc: "Parse RFC-4180 CSV into an immutable Table (also fromTsv, fromJson, fromNdjson, fromArrow)" },
            { label: "toCsv(table)", insert: "toCsv(table)", desc: "Export a Table losslessly to CSV (also toTsv, toJson, toNdjson, toMarkdown)" },
            { label: "fromDdl(sql)", insert: 'fromDdl("CREATE TABLE app.events (id UInt64, kind String) ENGINE = MergeTree ORDER BY id")', desc: "Parse ClickHouse CREATE TABLE DDL offline into a CatalogSnapshot" },
            { label: "fromStandardSchema(db, tbl, schema)", insert: 'fromStandardSchema("app", "users", { type: "object", properties: { id: { type: "integer" } }, required: ["id"] })', desc: "Hydrate a typed Frame from Standard Schema / JSON Schema / Zod / Valibot" },
            { label: "defineTable({ database, name, columns, orderBy })", insert: 'defineTable({ database: "analytics", name: "orders", columns: { id: t.UInt64, amount: t.Float64 }, orderBy: "id" })', desc: "Declare ClickHouse tables once as both validated DDL (.toDDL()) and queryable Frames" },
            { label: "planMigration(prev, next)", insert: "planMigration([ordersV1], [ordersV2])", desc: "Plan L8-quoted CREATE/ALTER TABLE migrations with destructive drops blocked by default" },
          ],
        },
      ];

      sections.push(`
        <section class="avail-section">
          <div class="avail-section-title">Common Verbs &amp; Helpers · search above for all ${totalFuncs} functions</div>
          ${helperGroups
            .map(
              (grp) => `
            <div class="avail-card">
              <div class="avail-card-head"><span class="avail-card-title">${escHtml(grp.group)}</span></div>
              <div class="avail-verb-list">
                ${grp.items
                  .map(
                    (it) =>
                      `<button type="button" class="avail-verb-row" data-insert="${escHtml(it.insert)}"><code class="avail-verb-code">${escHtml(it.label)}</code><span class="avail-verb-desc">${escHtml(it.desc)}</span></button>`,
                  )
                  .join("")}
              </div>
            </div>`,
            )
            .join("")}
        </section>
      `);
    } else {
      const guideHits = searchDocs(rawFilter).slice(0, 28);
      if (guideHits.length > 0) {
        sections.push(`
          <section class="avail-section">
            <div class="avail-section-title">Functions &amp; Operators (${guideHits.length}${guideHits.length === 28 ? "+" : ""})</div>
            <div class="avail-card">
              <div class="avail-verb-list">
                ${guideHits
                  .map((doc) => {
                    const snippet = doc.example ?? doc.name;
                    return `<button type="button" class="avail-verb-row" data-insert="${escHtml(snippet)}" title="${escHtml(doc.signature)}"><code class="avail-verb-code">${escHtml(doc.name)} <span class="avail-chip-meta">${escHtml(doc.category)}</span></code><span class="avail-verb-desc">${escHtml(doc.summary)}</span></button>`;
                  })
                  .join("")}
              </div>
            </div>
          </section>
        `);
      }
    }

    this.#elAvailableBody.innerHTML =
      sections.join("") || `<div class="prov-empty">Nothing matched “${escHtml(rawFilter)}”.</div>`;

    this.#elAvailableBody.querySelectorAll<HTMLButtonElement>("[data-insert]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const snippet = btn.dataset["insert"];
        this.#elAvailableModal.classList.add("hidden");
        if (snippet) {
          this.#editor.insertText(snippet);
        } else {
          this.#editor.focus();
        }
      });
    });
  }

  // ---- Debug Hook (Read-Only Getters for E2E Verification) ------------------

  #exposeDebugHook(): void {
    const app = this;
    const hook = Object.freeze({
      get diagnostics() {
        return app.#editor.getDiagnostics();
      },
      get telemetryText() {
        return app.#telemetryText;
      },
      get telemetryClass() {
        return app.#telemetryClass;
      },
      get editor() {
        return app.#editor;
      },
      get activeLesson() {
        return app.#activeLesson();
      },
      get lessons() {
        return LESSONS;
      },
      get recipes() {
        return RECIPES;
      },
      get compileOutcome() {
        return app.#compileOutcome;
      },
      get liveOutcome() {
        return app.#liveOutcome;
      },
      get activeTab() {
        return app.#activeTab;
      },
      get target() {
        return app.#target;
      },
    });
    (window as unknown as { __chdfDemo?: unknown }).__chdfDemo = hook;
  }

  // ---- Browser DevTools Console REPL (`window.chdf` + top-level globals) ----

  #exposeDevToolsConsole(quiet = false): void {
    const repl = createDevToolsRepl(this.#activeCatalog, {
      getLiveConnection: async () => {
        if (this.#target === "offline") {
          throw new Error(
            "Playground is in Offline Snapshot mode. Switch the target dropdown to ClickHouse Playground or Local ClickHouse to run live queries from DevTools Console.",
          );
        }
        return this.#getLiveConnection();
      },
      getLastTable: () => this.#displayTable ?? this.#baseTable,
      getLastSql: () => this.#compileOutcome?.rawSql ?? null,
      getLastPlan: () => {
        const raw = this.#compileOutcome?.canonicalPlanJson;
        if (!raw) return null;
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      },
      getCode: () => this.#editor.getValue(),
    });

    const win = window as unknown as Record<string, unknown>;
    win["chdf"] = repl;

    // Attach convenient top-level globals without overwriting any existing browser Window properties.
    // On quiet snapshot refreshes, also update `db` and `conn` so DevTools matches the active server.
    const skipTopLevel = new Set(["lastTable", "lastSql", "lastPlan", "code"]);
    for (const [key, value] of Object.entries(repl)) {
      if (skipTopLevel.has(key)) continue;
      if (!(key in win) || (quiet && (key === "db" || key === "conn"))) {
        try {
          win[key] = value;
        } catch {
          // Ignore non-configurable browser host properties
        }
      }
    }

    if (!quiet && typeof console !== "undefined" && typeof console.info === "function") {
      console.info(
        [
          `chdf ${CHDF_VERSION} DevTools Console ready (frames are lazy per L1 — await a terminal to run live):`,
          '  // Print a live table directly in the console:',
          '  await db.default.uk_price_paid.filter(r => r.type.eq("detached")).select("date", "town", "price").show(5)',
          '  // Return plain JS rows or render DevTools interactive grid:',
          '  const tbl = await db.default.uk_price_paid.limit(5).collect(); console.table([...tbl.rows()])',
          '  // Return a single scalar value:',
          '  await db.default.uk_price_paid.agg(() => ({ n: count() })).scalar()',
          '  // Inspect compiled SQL offline (0 network), plan DDL migrations, or build MCP/LLM tools:',
          '  formatSql(db.default.uk_price_paid.filter(r => r.type.eq("detached")).limit(5).sql().sql)',
          '  help("wavg")  // or searchDocs("rolling"), toLocal(chdf.lastTable), encodeCursor(...), defineTable(...), planMigration(...), createMcpServer(...), toLlmTools(...)',
          "All DSL helpers, packs, DDL/MCP/React helpers, `db`, `conn`, and `chdf.lastTable` are available on `window` and `window.chdf`.",
        ].join("\n"),
      );
    }
  }
}

// ---- Boot -------------------------------------------------------------------

const mount = document.getElementById("app");
if (mount) {
  new PlaygroundApp(mount);
}
