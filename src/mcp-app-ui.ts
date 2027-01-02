// Zero-dependency, pure (L10) SEP-1865 MCP Apps proof-carrying BI explorer builder (`ui://chdf/explorer`).
//
// Zero runtime dependencies, zero `node:*` imports, zero external CDN/network calls, and zero `innerHTML`.
// All rendered values pass through DOM `textContent` / `setAttribute` or strict HTML/JSON-in-script escaping.
// See ADR 0254 (issue #757).

import { sha256Bytes } from "./sha256.ts";

/** SEP-1865 MCP Apps UI extension identifier advertised in `initialize.result.capabilities.extensions`. */
export const MCP_APP_EXTENSION_ID = "io.modelcontextprotocol/ui";

/** Canonical MCP Apps resource URI for the chdf proof-carrying BI explorer. */
export const MCP_APP_EXPLORER_URI = "ui://chdf/explorer";

/** Canonical MCP Apps HTML profile MIME type (SEP-1865). */
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

/** SEP-1865 `_meta.ui.csp` metadata declaring zero external connect or resource domains. */
export interface McpAppCspMeta {
  readonly connectDomains: readonly string[];
  readonly resourceDomains: readonly string[];
}

/** Frozen empty-domain CSP declaration attached to `ui://chdf/explorer` resource descriptors. */
export const MCP_APP_CSP_META: McpAppCspMeta = Object.freeze({
  connectDomains: Object.freeze([]),
  resourceDomains: Object.freeze([]),
});

export interface McpAppMeasureMeta {
  readonly name: string;
  readonly kind: "additive" | "ratio" | "snapshot" | "nonAdditive" | "none";
  readonly numerator?: string;
  readonly denominator?: string;
  readonly scale?: number;
  readonly unit?: string;
}

export interface McpAppExplorerOptions {
  /** Panel heading rendered safely in the explorer header (default `"chdf Proof-Carrying BI"`). */
  readonly title?: string;
  /** Resource URI echoed in initialization metadata (default `MCP_APP_EXPLORER_URI`). */
  readonly resourceUri?: string;
  /** Allowed drilldown tool names invoked via the `postMessage` bridge (default `["chdf_app_drilldown"]`). */
  readonly allowedDrilldownTools?: readonly string[];
  /** Maximum rows rendered inside the sortable table (default `100`). */
  readonly maxTableRows?: number;
  /** Theme override (`"auto"` follows `prefers-color-scheme`, matching `src/mosaic.ts`). */
  readonly theme?: "auto" | "light" | "dark";
  /** Optional explicit host origin for `window.parent.postMessage` (preferred over `document.referrer`). */
  readonly hostOrigin?: string;
  /** Explicitly opt in to `"*"` postMessage target origin when parent origin is opaque `"null"` (default `false`). */
  readonly allowOpaqueOriginPostMessage?: boolean;
  /** Optional proof-carrying query payload preloaded on initial render. */
  readonly initialPayload?: Readonly<Record<string, unknown>>;
}

const DEFAULT_TITLE = "chdf Proof-Carrying BI";
const DEFAULT_MAX_TABLE_ROWS = 100;
const HARD_MAX_TABLE_ROWS = 1000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function encodeBase64Bytes(bytes: Uint8Array): string {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alpha[b0 >>> 2]!;
    out += alpha[((b0 & 3) << 4) | (b1 >>> 4)]!;
    out += i + 1 < bytes.length ? alpha[((b1 & 15) << 2) | (b2 >>> 6)]! : "=";
    out += i + 2 < bytes.length ? alpha[b2 & 63]! : "=";
  }
  return out;
}

const EXPLORER_CSS = `:root{--bg:#fafaf8;--surface:#fff;--fg:#1f2328;--muted:#57606a;--line:#d8dee4;--accent:#334155;--chip:#f1f5f9;--err:#b91c1c;--ok:#0f766e;--warn:#b45309}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0f1419;--surface:#161b22;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--accent:#94a3b8;--chip:#21262d;--err:#f87171;--ok:#2dd4bf;--warn:#fbbf24}}
:root[data-theme="dark"]{--bg:#0f1419;--surface:#161b22;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--accent:#94a3b8;--chip:#21262d;--err:#f87171;--ok:#2dd4bf;--warn:#fbbf24}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:13.5px/1.45 Georgia,Cambria,"Times New Roman",serif}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line);background:var(--surface)}
h1{margin:0;font-size:16px;font-weight:600;letter-spacing:-0.01em}
h2{margin:0 0 8px;font-size:13.5px;font-weight:600}
.subtitle{font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
.gov-ribbon{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:8px 16px;border-bottom:1px solid var(--line);background:var(--bg);font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace}
.gov-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border:1px solid var(--line);border-radius:3px;background:var(--surface)}
.gov-label{color:var(--muted);text-transform:uppercase;font-size:9.5px;letter-spacing:0.03em}
.gov-val{color:var(--fg)}
.chip-ok{border-color:var(--ok)}.chip-ok .gov-val{color:var(--ok)}
.chip-warn{border-color:var(--warn)}.chip-warn .gov-val{color:var(--warn)}
.chip-err{border-color:var(--err)}.chip-err .gov-val{color:var(--err)}
main{padding:14px 16px;display:flex;flex-direction:column;gap:14px}
.filter-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding:6px 10px;border:1px solid var(--line);background:var(--surface);font:11.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace}
.filter-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border:1px solid var(--accent);border-radius:3px;background:var(--chip);color:var(--fg)}
.filter-chip button,.reset-btn{border:1px solid var(--line);border-radius:3px;background:var(--bg);color:var(--fg);padding:2px 7px;font:600 11px/1.2 ui-sans-serif,system-ui,sans-serif;cursor:pointer}
.filter-chip button{border:0;background:transparent;padding:0 2px;color:var(--muted)}
.filter-chip button:hover,.reset-btn:hover{color:var(--err);border-color:var(--err)}
.error-banner{padding:8px 12px;border:1px solid var(--err);background:var(--surface);color:var(--err);font:12px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace}
.kpi-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(175px,1fr));gap:10px}
.kpi-card{background:var(--surface);border:1px solid var(--line);padding:10px 12px}
.kpi-head{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px}
.kpi-name{font:600 12px/1.2 ui-sans-serif,system-ui,sans-serif}
.badge{font:600 9.5px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;padding:1px 5px;border-radius:3px;border:1px solid var(--line);color:var(--muted)}
.badge-ratio,.badge-snapshot,.badge-nonAdditive,.badge-none{color:var(--ok);border-color:var(--ok)}
.kpi-value{font-size:19px;font-weight:600;text-align:left;margin:2px 0}
.kpi-sub{font:10.5px/1.3 ui-sans-serif,system-ui,sans-serif;color:var(--muted);margin-bottom:6px}
.panel{background:var(--surface);border:1px solid var(--line);padding:12px 14px}
.panel-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;font-family:ui-sans-serif,system-ui,sans-serif}
select{padding:4px 8px;border:1px solid var(--line);border-radius:3px;background:var(--bg);color:var(--fg);font:12px/1.2 ui-sans-serif,system-ui,sans-serif}
.chart-svg{display:block;max-width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.chart-legend{display:flex;flex-wrap:wrap;gap:10px;margin-top:6px;font:11px/1.3 ui-sans-serif,system-ui,sans-serif;color:var(--muted)}
.legend-item{display:inline-flex;align-items:center;gap:5px}
.legend-swatch{display:inline-block;width:10px;height:10px;border-radius:2px}
.clickable{cursor:pointer}.bar.clickable:hover{opacity:0.78}.clickable:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.table-scroll{overflow-x:auto;border:1px solid var(--line);background:var(--surface)}
table.grid{width:100%;border-collapse:collapse;font:12px/1.4 ui-sans-serif,system-ui,sans-serif}
table.grid th,table.grid td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
table.grid th{cursor:pointer;font-weight:600;color:var(--muted);background:var(--bg);position:sticky;top:0}
table.grid th:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.cell-link{border:0;background:transparent;padding:0;margin:0;color:var(--accent);font:inherit;cursor:pointer;text-decoration:underline dotted;text-underline-offset:2px}
.num{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums;text-align:right}
.muted{color:var(--muted);font:12px/1.4 ui-sans-serif,system-ui,sans-serif}
.err{color:var(--err)}`;

const EXPLORER_STYLE_HASH = /* @__PURE__ */ encodeBase64Bytes(/* @__PURE__ */ sha256Bytes(EXPLORER_CSS));

function buildCspHeaderForScript(inlineScript: string): string {
  const scriptHash = encodeBase64Bytes(sha256Bytes(inlineScript));
  return `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${EXPLORER_STYLE_HASH}'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none';`;
}

/** Escape untrusted text strictly for HTML text nodes and double/single-quoted attributes. */
export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Serialize JSON safely for embedding inside an inline HTML `<script>` element. */
export function safeJsonForScript(value: unknown): string {
  const json = JSON.stringify(value ?? null, (key, val) => {
    if (FORBIDDEN_KEYS.has(key)) return undefined;
    if (typeof val === "bigint") return val.toString();
    return val;
  });
  return String(json ?? "null")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function clampMaxTableRows(raw: unknown): number {
  if (raw === undefined) return DEFAULT_MAX_TABLE_ROWS;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new TypeError(`maxTableRows must be a positive integer, got ${String(raw)}.`);
  }
  return Math.min(raw, HARD_MAX_TABLE_ROWS);
}

function sanitizeToolList(raw: readonly string[] | undefined): readonly string[] {
  if (!raw || raw.length === 0) return ["chdf_app_drilldown"];
  const out: string[] = [];
  for (const name of raw) {
    if (typeof name === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(name) && !FORBIDDEN_KEYS.has(name)) {
      out.push(name);
    }
  }
  return out.length > 0 ? out : ["chdf_app_drilldown"];
}

function sanitizeHostOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== "null") {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

function buildExplorerInlineScript(bootConfig: Readonly<Record<string, unknown>>): string {
  return `
(function(){
  "use strict";
  const BOOT = ${safeJsonForScript(bootConfig)};
  const SVG_NS = "http://www.w3.org/2000/svg";
  const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
  const ALLOWED_METHODS = new Set([
    "ui/notifications/tool-input",
    "ui/notifications/tool-result",
    "ui/notifications/host-context-changed",
    "ui/resource-teardown"
  ]);
  const ALLOWED_DRILLDOWN_TOOLS = new Set(Array.isArray(BOOT.allowedDrilldownTools) ? BOOT.allowedDrilldownTools : ["chdf_app_drilldown"]);
  const MAX_ROWS = Math.max(1, Math.min(1000, Number(BOOT.maxTableRows) || 100));
  const MAX_META_ARRAY = 4096;
  const MAX_DEPTH = 10;
  const SERIES_COLORS = ["#334155", "#0f766e", "#b45309", "#1d4ed8", "#7c3aed", "#be123c", "#4d7c0f", "#0369a1"];

  let hostOrigin = typeof BOOT.hostOrigin === "string" && BOOT.hostOrigin && BOOT.hostOrigin !== "null" ? BOOT.hostOrigin : null;
  let nextRpcId = 1;
  let initRpcId = null;
  const pendingCalls = new Map();
  let lastToolInput = null;
  let basePayload = null;
  let currentPayload = null;
  let activeFilters = Object.create(null);
  let filterOrder = [];
  let sortCol = null;
  let sortDir = "asc";
  let selectedMeasure = null;

  function isPlainObject(v){
    if(v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === null || Object.getPrototypeOf(proto) === null;
  }

  function sanitize(value, depth, parentKey){
    if(depth > MAX_DEPTH) return null;
    if(value === null || value === undefined) return null;
    const t = typeof value;
    if(t === "boolean" || t === "string") return value;
    if(t === "number") return Number.isFinite(value) ? value : String(value);
    if(t !== "object") return String(value);
    if(Array.isArray(value)){
      const cap = parentKey === "rows" ? Math.min(value.length, MAX_ROWS) : Math.min(value.length, MAX_META_ARRAY);
      const out = [];
      for(let i = 0; i < cap; i++) out.push(sanitize(value[i], depth + 1, null));
      return out;
    }
    if(!isPlainObject(value)) return String(value);
    const out = {};
    const keys = Object.keys(value);
    for(let i = 0; i < keys.length; i++){
      const k = keys[i];
      if(FORBIDDEN.has(k)) continue;
      out[k] = sanitize(value[k], depth + 1, k);
    }
    return out;
  }

  function el(tag, className, text){
    const node = document.createElement(tag);
    if(className) node.className = className;
    if(text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgEl(tag, attrs){
    const node = document.createElementNS(SVG_NS, tag);
    if(attrs){
      const keys = Object.keys(attrs);
      for(let i = 0; i < keys.length; i++){
        const k = keys[i];
        node.setAttribute(k, String(attrs[k]));
      }
    }
    return node;
  }

  function clearNode(node){
    while(node.firstChild) node.removeChild(node.firstChild);
  }

  function toFiniteNum(v){
    if(v === null || v === undefined || v === "" || typeof v === "boolean") return null;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function fmtNum(n){
    if(n === null || n === undefined || !Number.isFinite(n)) return "\\u2014";
    const abs = Math.abs(n);
    if(abs >= 1000 || Number.isInteger(n)) return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    return n.toLocaleString(undefined, { maximumFractionDigits: 4 });
  }

  function compareCells(a, b){
    if(a === b) return 0;
    const aNull = a === null || a === undefined;
    const bNull = b === null || b === undefined;
    if(aNull && bNull) return 0;
    if(aNull) return 1;
    if(bNull) return -1;
    const an = toFiniteNum(a);
    const bn = toFiniteNum(b);
    if(an !== null && bn !== null) return an - bn;
    const as = String(a);
    const bs = String(b);
    return as < bs ? -1 : as > bs ? 1 : 0;
  }

  function extractPayload(raw){
    if(!isPlainObject(raw)) return null;
    let out = null;
    if(isPlainObject(raw.structuredContent)) out = sanitize(raw.structuredContent, 0);
    else if(Array.isArray(raw.rows)) out = sanitize(raw, 0);
    else if(Array.isArray(raw.content)){
      for(let i = 0; i < raw.content.length; i++){
        const item = raw.content[i];
        if(isPlainObject(item) && item.type === "text" && typeof item.text === "string"){
          try {
            const parsed = JSON.parse(item.text);
            if(isPlainObject(parsed)){ out = sanitize(parsed, 0); break; }
          } catch {}
        }
      }
    }
    if(!out) out = sanitize(raw, 0);
    if(isPlainObject(out) && !isPlainObject(out.receipt) && isPlainObject(raw.receipt)){
      out.receipt = sanitize(raw.receipt, 0, "receipt");
    }
    return out;
  }

  function summarizeLedger(ledger){
    const counts = { verified: 0, pending: 0, assumed: 0, opaque: 0, failed: 0, total: 0 };
    if(!ledger) return null;
    const entries = Array.isArray(ledger)
      ? ledger
      : isPlainObject(ledger) && Array.isArray(ledger.entries)
        ? ledger.entries
        : [];
    const laws = isPlainObject(ledger) && Array.isArray(ledger.laws) ? ledger.laws : [];
    for(let i = 0; i < entries.length; i++){
      const e = entries[i];
      if(!isPlainObject(e)) continue;
      counts.total++;
      const v = String(e.verdict || e.status || "").toLowerCase();
      if(v === "verified" || v === "proved" || v === "passed" || v === "ok" || v === "checked") counts.verified++;
      else if(v === "pending" || v === "unverified") counts.pending++;
      else if(v === "assumed") counts.assumed++;
      else if(v === "opaque") counts.opaque++;
      else if(v === "failed" || v === "violated" || v === "error") counts.failed++;
      else counts.pending++;
    }
    if(counts.total === 0 && laws.length > 0){
      counts.total = laws.length;
      counts.pending = laws.length;
    }
    return counts;
  }

  function inferRoles(payload){
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    const colMetaList = Array.isArray(payload.columns) ? payload.columns : [];
    const colTypes = new Map();
    const colNames = [];
    for(let i = 0; i < colMetaList.length; i++){
      const c = colMetaList[i];
      if(isPlainObject(c) && typeof c.name === "string" && !FORBIDDEN.has(c.name)){
        colNames.push(c.name);
        colTypes.set(c.name, String(c.type || c.typeText || ""));
      }
    }
    if(colNames.length === 0 && rows.length > 0 && isPlainObject(rows[0])){
      const keys = Object.keys(rows[0]);
      for(let i = 0; i < keys.length; i++) colNames.push(keys[i]);
    }

    const explicitMeasures = new Map();
    const rawMeasures = payload.measures || payload.measureMeta;
    if(Array.isArray(rawMeasures)){
      for(let i = 0; i < rawMeasures.length; i++){
        const m = rawMeasures[i];
        if(isPlainObject(m) && typeof m.name === "string" && !FORBIDDEN.has(m.name)){
          explicitMeasures.set(m.name, m);
        }
      }
    } else if(isPlainObject(rawMeasures)){
      const mKeys = Object.keys(rawMeasures);
      for(let i = 0; i < mKeys.length; i++){
        const mk = mKeys[i];
        const mv = rawMeasures[mk];
        if(typeof mv === "string") explicitMeasures.set(mk, { name: mk, kind: mv });
        else if(isPlainObject(mv)) explicitMeasures.set(mk, Object.assign({ name: mk }, mv));
      }
    }

    let timeCol = typeof payload.timeColumn === "string" ? payload.timeColumn : null;
    const dims = [];
    const measures = [];

    for(let i = 0; i < colNames.length; i++){
      const name = colNames[i];
      const typeStr = (colTypes.get(name) || "").toLowerCase();
      const lower = name.toLowerCase();
      const isDateType = typeStr.indexOf("date") >= 0 || typeStr.indexOf("time") >= 0;
      const isDateName = lower === "ts" || lower === "time" || lower === "timestamp" || lower === "date" || lower === "day" || lower === "week" || lower === "month" || lower === "bucket" || lower.endsWith("_at") || lower.endsWith("_ts") || lower.endsWith("_date");
      if(!timeCol && (isDateType || isDateName)){
        timeCol = name;
        dims.push(name);
        continue;
      }

      if(explicitMeasures.has(name)){
        const em = explicitMeasures.get(name);
        const kind = em.kind === "ratio" || em.kind === "snapshot" || em.kind === "nonAdditive" || em.kind === "none" ? em.kind : "additive";
        measures.push({
          name: name,
          kind: kind,
          numerator: typeof em.numerator === "string" ? em.numerator : null,
          denominator: typeof em.denominator === "string" ? em.denominator : null,
          scale: typeof em.scale === "number" && Number.isFinite(em.scale) ? em.scale : 1,
          unit: typeof em.unit === "string" ? em.unit : ""
        });
        continue;
      }

      let numericHits = 0;
      let sampleHits = 0;
      for(let r = 0; r < Math.min(rows.length, 25); r++){
        const row = rows[r];
        if(!isPlainObject(row) || row[name] === null || row[name] === undefined) continue;
        sampleHits++;
        if(typeof row[name] === "number" && Number.isFinite(row[name])) numericHits++;
      }
      const isIdCol = /^(?:id|uid|uuid|guid|pk|fk|key|code|zip|zipcode|postal_code|year|port|lat|lng|lon|latitude|longitude)$/.test(lower) ||
        /(?:^|_)(?:id|ids|uid|uuid|key|code|zip|postal|port|lat|lng|lon|latitude|longitude)$/.test(lower);
      const isNumType = /(?:^|[^a-z])(?:u?int\\d*|float\\d*|decimal|double)/i.test(typeStr);
      if(!isIdCol && (isNumType || (sampleHits > 0 && numericHits === sampleHits))){
        let inferredKind = "additive";
        if(/(?:^|_)(?:ratio|rate|pct|percent|share|margin|conversion|yield|ctr|cvr|avg|mean|median|p\\d\\d)(?:$|_)/.test(lower)){
          inferredKind = "ratio";
        } else if(/(?:^|_)(?:price|balance|equity|nav|level|stock|inventory|snapshot|latest|last)(?:$|_)/.test(lower)){
          inferredKind = "snapshot";
        } else if(/(?:^|_)(?:distinct|uniq|unique|rank|index|score|std|stddev|var|variance|corr|cov)(?:$|_)/.test(lower)){
          inferredKind = "nonAdditive";
        }
        measures.push({ name: name, kind: inferredKind, numerator: null, denominator: null, scale: 1, unit: "" });
      } else {
        dims.push(name);
      }
    }

    const primaryDim = dims.find((d) => d !== timeCol) || timeCol || null;
    return { cols: colNames, colTypes: colTypes, dims: dims, measures: measures, timeCol: timeCol, primaryDim: primaryDim };
  }

  function computeMeasureSummary(rows, measure, timeCol){
    const ordered = timeCol
      ? rows.slice().sort((a, b) => compareCells(a[timeCol], b[timeCol]))
      : rows;
    const series = [];
    for(let i = 0; i < ordered.length && series.length < 32; i++){
      const r = ordered[i];
      if(!isPlainObject(r)) continue;
      if(measure.kind === "ratio" && measure.numerator && measure.denominator){
        const nv = toFiniteNum(r[measure.numerator]);
        const dv = toFiniteNum(r[measure.denominator]);
        if(nv !== null && dv !== null && dv !== 0) series.push((nv / dv) * (measure.scale || 1));
      } else {
        const v = toFiniteNum(r[measure.name]);
        if(v !== null) series.push(v);
      }
    }

    if(measure.kind === "additive"){
      let sum = 0;
      let count = 0;
      for(let i = 0; i < rows.length; i++){
        const v = isPlainObject(rows[i]) ? toFiniteNum(rows[i][measure.name]) : null;
        if(v !== null){ sum += v; count++; }
      }
      return { value: count > 0 ? sum : null, label: "sum (additive)", warning: "", series: series };
    }
    if(measure.kind === "ratio"){
      if(measure.numerator && measure.denominator){
        let numSum = 0;
        let denSum = 0;
        for(let i = 0; i < rows.length; i++){
          const r = rows[i];
          if(!isPlainObject(r)) continue;
          const nv = toFiniteNum(r[measure.numerator]);
          const dv = toFiniteNum(r[measure.denominator]);
          if(nv !== null && dv !== null){ numSum += nv; denSum += dv; }
        }
        return {
          value: denSum !== 0 ? (numSum / denSum) * (measure.scale || 1) : null,
          label: "sum(num)/sum(den)",
          warning: "Ratio recomputed (never summed)",
          series: series
        };
      }
      return {
        value: null,
        label: "non-summable ratio",
        warning: "Never summed across rows",
        series: series
      };
    }
    if(measure.kind === "snapshot"){
      const last = series.length > 0 ? series[series.length - 1] : null;
      return {
        value: last,
        label: timeCol ? "latest snapshot" : "last value (snapshot)",
        warning: "Snapshot never summed",
        series: series
      };
    }
    return {
      value: null,
      label: measure.kind === "none" ? "not aggregable" : "non-additive",
      warning: "Never summed across rows",
      series: series
    };
  }

  function buildSparklineSvg(values){
    const w = 128;
    const h = 28;
    const svg = svgEl("svg", { width: w, height: h, viewBox: "0 0 " + w + " " + h, role: "img", "aria-label": "sparkline" });
    if(!values || values.length === 0){
      svg.appendChild(svgEl("line", { x1: 2, y1: h - 4, x2: w - 2, y2: h - 4, stroke: "#cbd5e1", "stroke-width": 1, "stroke-dasharray": "2 2" }));
      return svg;
    }
    const min = Math.min.apply(null, values);
    const max = Math.max.apply(null, values);
    const span = max - min || 1;
    const pad = 4;
    const pts = [];
    for(let i = 0; i < values.length; i++){
      const x = values.length === 1 ? w / 2 : pad + (i / (values.length - 1)) * (w - pad * 2);
      const y = h - pad - ((values[i] - min) / span) * (h - pad * 2);
      pts.push(x.toFixed(1) + "," + y.toFixed(1));
    }
    svg.appendChild(svgEl("polyline", { fill: "none", stroke: "var(--accent)", "stroke-width": 1.5, "stroke-linejoin": "round", "stroke-linecap": "round", points: pts.join(" ") }));
    const lastPt = pts[pts.length - 1].split(",");
    svg.appendChild(svgEl("circle", { cx: lastPt[0], cy: lastPt[1], r: 2.2, fill: "var(--fg)" }));
    return svg;
  }

  function setStatus(text, isErr){
    const st = document.getElementById("bridge-status");
    if(!st) return;
    st.textContent = text;
    st.className = "subtitle" + (isErr ? " err" : "");
  }

  function renderGovernanceRibbon(payload){
    const ribbon = document.getElementById("governance-ribbon");
    if(!ribbon) return;
    clearNode(ribbon);
    if(!payload){
      ribbon.appendChild(el("span", "muted", "Awaiting proof-carrying tool result via MCP Apps bridge."));
      return;
    }

    function chip(label, value, cls, title){
      const wrap = el("span", "gov-chip" + (cls ? " " + cls : ""));
      if(title) wrap.title = String(title);
      wrap.appendChild(el("span", "gov-label", label));
      wrap.appendChild(el("span", "gov-val", value));
      ribbon.appendChild(wrap);
    }

    if(typeof payload.planHash === "string" && payload.planHash){
      chip("planHash", payload.planHash.slice(0, 12) + (payload.planHash.length > 12 ? "\\u2026" : ""), "", payload.planHash);
    }
    if(typeof payload.queryId === "string" && payload.queryId){
      chip("queryId", payload.queryId, "", payload.queryId);
    }
    if(typeof payload.tenantId === "string" && payload.tenantId){
      chip("tenant", payload.tenantId, "", payload.tenantId);
    }

    const ledgerSummary = summarizeLedger(payload.ledger);
    if(ledgerSummary){
      const parts = [];
      parts.push(ledgerSummary.verified + " verified");
      if(ledgerSummary.pending > 0) parts.push(ledgerSummary.pending + " pending");
      if(ledgerSummary.assumed > 0) parts.push(ledgerSummary.assumed + " assumed");
      if(ledgerSummary.opaque > 0) parts.push(ledgerSummary.opaque + " opaque");
      if(ledgerSummary.failed > 0) parts.push(ledgerSummary.failed + " failed");
      const cls = ledgerSummary.failed > 0 ? "chip-err" : ledgerSummary.assumed > 0 || ledgerSummary.opaque > 0 || ledgerSummary.pending > 0 ? "chip-warn" : "chip-ok";
      chip("ledger", parts.join(" · "), cls, "Proof ledger law counts");
    } else {
      chip("ledger", "none", "", "No proof ledger attached");
    }

    const asOfVal = typeof payload.asOf === "string" ? payload.asOf : (isPlainObject(payload.meta) && typeof payload.meta.asOf === "string" ? payload.meta.asOf : null);
    if(asOfVal) chip("asOf", asOfVal, "", asOfVal);

    if(isPlainObject(payload.causal)){
      const cOk = payload.causal.ok === true;
      const vCount = Array.isArray(payload.causal.violations) ? payload.causal.violations.length : 0;
      const oCount = Array.isArray(payload.causal.opaque) ? payload.causal.opaque.length : 0;
      if(cOk && oCount === 0) chip("causal", "verified", "chip-ok", "No look-ahead violations");
      else if(cOk && oCount > 0) chip("causal", "opaque (" + oCount + ")", "chip-warn", "Contains opaque nodes");
      else chip("causal", "violation (" + vCount + ")", "chip-err", "Look-ahead violation detected");
    }

    const isTruncated = payload.truncated === true || payload.complete === false;
    const hasComplete = typeof payload.complete === "boolean" || typeof payload.truncated === "boolean";
    const rowCount = typeof payload.rowCount === "number" ? payload.rowCount : Array.isArray(payload.rows) ? payload.rows.length : null;
    if(hasComplete){
      chip("result", isTruncated ? "truncated" + (rowCount !== null ? " (" + rowCount + ")" : "") : "complete" + (rowCount !== null ? " (" + rowCount + ")" : ""), isTruncated ? "chip-warn" : "chip-ok", "");
    } else if(rowCount !== null){
      chip("rows", String(rowCount), "", "");
    }

    if(isPlainObject(payload.receipt) && typeof payload.receipt.receiptHash === "string" && payload.receipt.receiptHash){
      const r = payload.receipt;
      const shortHash = r.receiptHash.slice(0, 12) + (r.receiptHash.length > 12 ? "\\u2026" : "");
      const alg = typeof r.algorithm === "string" && r.algorithm
        ? r.algorithm
        : (isPlainObject(r.signature) && typeof r.signature.alg === "string" ? r.signature.alg : "none");
      const isSigned = r.signed === true || isPlainObject(r.signature) || (alg !== "none" && alg !== "");
      const statusText = r.verified === true ? "verified" : isSigned ? "signed" : "unsigned";
      const valText = shortHash + " · " + alg + " · " + statusText;
      const tipParts = ["receiptHash: " + r.receiptHash, "algorithm: " + alg, "status: " + statusText];
      if(typeof r.keyId === "string" && r.keyId) tipParts.push("keyId: " + r.keyId);
      if(typeof r.issuedAt === "string" && r.issuedAt) tipParts.push("issuedAt: " + r.issuedAt);
      chip("receipt", valText, isSigned || r.verified === true ? "chip-ok" : "", tipParts.join(" | "));
    }

    if(Array.isArray(payload.redactedColumns) && payload.redactedColumns.length > 0){
      chip("redacted", payload.redactedColumns.join(", "), "chip-warn", "Columns redacted by server policy");
    }

    const rawAdvice = Array.isArray(payload.advice) ? payload.advice : Array.isArray(payload.advisories) ? payload.advisories : [];
    if(rawAdvice.length > 0){
      const codes = [];
      for(let i = 0; i < Math.min(rawAdvice.length, 6); i++){
        const a = rawAdvice[i];
        if(typeof a === "string") codes.push(a);
        else if(isPlainObject(a) && typeof a.code === "string") codes.push(a.code);
        else if(isPlainObject(a) && typeof a.id === "string") codes.push(a.id);
      }
      if(codes.length > 0) chip("advice", codes.join(", "), "chip-warn", "Query planner advisories");
    }
  }

  function renderKpis(rows, roles){
    const grid = document.getElementById("kpi-strip");
    if(!grid) return;
    clearNode(grid);
    if(roles.measures.length === 0) return;
    for(let i = 0; i < roles.measures.length; i++){
      const m = roles.measures[i];
      const summary = computeMeasureSummary(rows, m, roles.timeCol);
      const card = el("article", "kpi-card");
      const head = el("div", "kpi-head");
      head.appendChild(el("span", "kpi-name", m.name));
      head.appendChild(el("span", "badge badge-" + m.kind, m.kind));
      card.appendChild(head);
      card.appendChild(el("div", "kpi-value num", fmtNum(summary.value) + (summary.value !== null && m.unit ? " " + m.unit : "")));
      const sub = el("div", "kpi-sub", summary.label + (summary.warning ? " · " + summary.warning : ""));
      card.appendChild(sub);
      const spark = el("div", "kpi-spark");
      spark.appendChild(buildSparklineSvg(summary.series));
      card.appendChild(spark);
      grid.appendChild(card);
    }
  }

  function renderChart(rows, roles){
    const wrap = document.getElementById("chart-wrap");
    const sel = document.getElementById("measure-select");
    const kindLabel = document.getElementById("chart-kind");
    if(!wrap || !sel) return;
    clearNode(wrap);
    clearNode(sel);
    if(roles.measures.length === 0 || rows.length === 0){
      if(kindLabel) kindLabel.textContent = "no numeric measure";
      wrap.appendChild(el("div", "muted", "No numeric measure available to plot."));
      return;
    }

    const active = roles.measures.find((m) => m.name === selectedMeasure) || roles.measures[0];
    selectedMeasure = active.name;
    for(let i = 0; i < roles.measures.length; i++){
      const opt = el("option", "", roles.measures[i].name + " (" + roles.measures[i].kind + ")");
      opt.value = roles.measures[i].name;
      if(roles.measures[i].name === active.name) opt.selected = true;
      sel.appendChild(opt);
    }

    const isTimeSeries = Boolean(roles.timeCol && roles.timeCol !== roles.primaryDim) || Boolean(roles.timeCol && !roles.dims.find((d) => d !== roles.timeCol));
    const dimCol = isTimeSeries ? roles.timeCol : roles.primaryDim;
    const seriesDim = isTimeSeries ? (roles.dims.find((d) => d !== roles.timeCol) || null) : null;
    const ptsRows = isTimeSeries && dimCol
      ? rows.slice().sort((a, b) => compareCells(a[dimCol], b[dimCol]))
      : rows.slice(0, 16);

    const w = 680;
    const h = 190;
    const padL = 56;
    const padR = 16;
    const padT = 16;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const interactiveEls = [];
    function attachSvgInteractive(node, dim, rawVal, ariaLabel){
      node.setAttribute("tabindex", "0");
      node.setAttribute("role", "button");
      node.setAttribute("aria-label", ariaLabel);
      const idx = interactiveEls.length;
      interactiveEls.push(node);
      node.addEventListener("click", () => requestDrilldown(dim, rawVal));
      node.addEventListener("keydown", (ev) => {
        if(ev.key === "Enter" || ev.key === " "){
          ev.preventDefault();
          requestDrilldown(dim, rawVal);
        } else if(ev.key === "ArrowRight" && idx + 1 < interactiveEls.length){
          ev.preventDefault();
          if(typeof interactiveEls[idx + 1].focus === "function") interactiveEls[idx + 1].focus();
        } else if(ev.key === "ArrowLeft" && idx > 0){
          ev.preventDefault();
          if(typeof interactiveEls[idx - 1].focus === "function") interactiveEls[idx - 1].focus();
        }
      });
    }

    if(isTimeSeries && seriesDim){
      const seriesMap = new Map();
      const xValsMap = new Map();
      for(let i = 0; i < ptsRows.length; i++){
        const r = ptsRows[i];
        if(!isPlainObject(r)) continue;
        const v = toFiniteNum(r[active.name]);
        if(v === null) continue;
        const xRaw = dimCol ? r[dimCol] : i;
        const xLbl = dimCol ? String(xRaw == null ? "\\u2205" : xRaw) : "#" + (i + 1);
        if(!xValsMap.has(xLbl) && xValsMap.size < 48) xValsMap.set(xLbl, xRaw);
        if(!xValsMap.has(xLbl)) continue;
        const sRaw = r[seriesDim];
        const sKey = String(sRaw == null ? "\\u2205" : sRaw);
        if(!seriesMap.has(sKey)){
          if(seriesMap.size >= 8) continue;
          seriesMap.set(sKey, { key: sKey, rawSeries: sRaw, pts: [] });
        }
        seriesMap.get(sKey).pts.push({ xLbl: xLbl, xRaw: xRaw, value: v });
      }
      if(seriesMap.size > 1){
        const xOrder = Array.from(xValsMap.entries()).sort((a, b) => compareCells(a[1], b[1])).map((e) => e[0]);
        const xIndex = new Map();
        for(let i = 0; i < xOrder.length; i++) xIndex.set(xOrder[i], i);
        const allVals = [];
        seriesMap.forEach((s) => {
          s.pts.sort((a, b) => (xIndex.get(a.xLbl) || 0) - (xIndex.get(b.xLbl) || 0));
          for(let i = 0; i < s.pts.length; i++) allVals.push(s.pts[i].value);
        });
        if(allVals.length === 0){
          if(kindLabel) kindLabel.textContent = "empty series";
          wrap.appendChild(el("div", "muted", "No finite values for " + active.name + "."));
          return;
        }
        const minV = Math.min.apply(null, allVals);
        const maxV = Math.max.apply(null, allVals);
        const span = maxV - minV || 1;
        const yOf = (v) => padT + plotH - ((v - minV) / span) * plotH;
        const svg = svgEl("svg", { width: "100%", height: h, viewBox: "0 0 " + w + " " + h, role: "img", "aria-label": active.name + " multi-series chart by " + seriesDim, class: "chart-svg" });
        svg.appendChild(svgEl("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "var(--line)", "stroke-width": 1 }));
        svg.appendChild(svgEl("line", { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, stroke: "var(--line)", "stroke-width": 1 }));
        const lblMax = svgEl("text", { x: padL - 6, y: padT + 4, "text-anchor": "end", fill: "var(--muted)", "font-size": 10 });
        lblMax.textContent = fmtNum(maxV);
        svg.appendChild(lblMax);
        const lblMin = svgEl("text", { x: padL - 6, y: padT + plotH, "text-anchor": "end", fill: "var(--muted)", "font-size": 10 });
        lblMin.textContent = fmtNum(minV);
        svg.appendChild(lblMin);

        const seriesList = Array.from(seriesMap.values());
        if(kindLabel) kindLabel.textContent = "multi-series line chart · " + active.kind + " (" + seriesList.length + " series)";
        const legend = el("div", "chart-legend");
        for(let si = 0; si < seriesList.length; si++){
          const s = seriesList[si];
          const color = SERIES_COLORS[si % SERIES_COLORS.length];
          const coords = [];
          for(let pi = 0; pi < s.pts.length; pi++){
            const pt = s.pts[pi];
            const xi = xIndex.get(pt.xLbl) || 0;
            const x = xOrder.length === 1 ? padL + plotW / 2 : padL + (xi / (xOrder.length - 1)) * plotW;
            const y = yOf(pt.value);
            coords.push({ x: x.toFixed(1), y: y.toFixed(1), pt: pt });
          }
          svg.appendChild(svgEl("polyline", {
            fill: "none",
            stroke: color,
            "stroke-width": 2,
            "stroke-linejoin": "round",
            "data-series": s.key,
            points: coords.map((c) => c.x + "," + c.y).join(" ")
          }));
          for(let pi = 0; pi < coords.length; pi++){
            const c = coords[pi];
            const dot = svgEl("circle", { cx: c.x, cy: c.y, r: 3.2, fill: color, class: "clickable" });
            const ttl = svgEl("title");
            ttl.textContent = s.key + " · " + c.pt.xLbl + ": " + fmtNum(c.pt.value);
            dot.appendChild(ttl);
            attachSvgInteractive(dot, seriesDim, s.rawSeries, "Drill down on " + seriesDim + " = " + s.key + " (" + c.pt.xLbl + ": " + fmtNum(c.pt.value) + ")");
            svg.appendChild(dot);
          }
          const item = el("span", "legend-item");
          const swatch = el("span", "legend-swatch");
          swatch.setAttribute("style", "background:" + color);
          item.appendChild(swatch);
          item.appendChild(el("span", "", s.key));
          legend.appendChild(item);
        }
        const firstLbl = svgEl("text", { x: padL, y: h - 10, fill: "var(--muted)", "font-size": 10 });
        firstLbl.textContent = xOrder[0].slice(0, 16);
        svg.appendChild(firstLbl);
        if(xOrder.length > 1){
          const lastLbl = svgEl("text", { x: padL + plotW, y: h - 10, "text-anchor": "end", fill: "var(--muted)", "font-size": 10 });
          lastLbl.textContent = xOrder[xOrder.length - 1].slice(0, 16);
          svg.appendChild(lastLbl);
        }
        wrap.appendChild(svg);
        wrap.appendChild(legend);
        return;
      }
    }

    const limitedRows = isTimeSeries ? ptsRows.slice(0, 48) : ptsRows;
    const points = [];
    for(let i = 0; i < limitedRows.length; i++){
      const r = limitedRows[i];
      if(!isPlainObject(r)) continue;
      const v = toFiniteNum(r[active.name]);
      if(v === null) continue;
      points.push({ label: dimCol ? String(r[dimCol] == null ? "\\u2205" : r[dimCol]) : "#" + (i + 1), value: v, dim: dimCol, rawValue: dimCol ? r[dimCol] : null });
    }
    if(points.length === 0){
      if(kindLabel) kindLabel.textContent = "empty series";
      wrap.appendChild(el("div", "muted", "No finite values for " + active.name + "."));
      return;
    }

    const values = points.map((p) => p.value);
    const minV = isTimeSeries ? Math.min.apply(null, values) : Math.min(0, Math.min.apply(null, values));
    const maxV = isTimeSeries ? Math.max.apply(null, values) : Math.max(0, Math.max.apply(null, values));
    const span = maxV - minV || 1;
    const yOf = (v) => padT + plotH - ((v - minV) / span) * plotH;

    const svg = svgEl("svg", { width: "100%", height: h, viewBox: "0 0 " + w + " " + h, role: "img", "aria-label": active.name + " chart", class: "chart-svg" });
    svg.appendChild(svgEl("line", { x1: padL, y1: padT, x2: padL, y2: padT + plotH, stroke: "var(--line)", "stroke-width": 1 }));
    svg.appendChild(svgEl("line", { x1: padL, y1: padT + plotH, x2: padL + plotW, y2: padT + plotH, stroke: "var(--line)", "stroke-width": 1 }));
    const lblMax = svgEl("text", { x: padL - 6, y: padT + 4, "text-anchor": "end", fill: "var(--muted)", "font-size": 10 });
    lblMax.textContent = fmtNum(maxV);
    svg.appendChild(lblMax);
    const lblMin = svgEl("text", { x: padL - 6, y: padT + plotH, "text-anchor": "end", fill: "var(--muted)", "font-size": 10 });
    lblMin.textContent = fmtNum(minV);
    svg.appendChild(lblMin);

    if(isTimeSeries){
      if(kindLabel) kindLabel.textContent = "line chart · " + active.kind;
      const coords = points.map((p, idx) => {
        const x = points.length === 1 ? padL + plotW / 2 : padL + (idx / (points.length - 1)) * plotW;
        const y = yOf(p.value);
        return x.toFixed(1) + "," + y.toFixed(1);
      });
      svg.appendChild(svgEl("polyline", { fill: "none", stroke: "var(--accent)", "stroke-width": 2, "stroke-linejoin": "round", points: coords.join(" ") }));
      for(let i = 0; i < points.length; i++){
        const p = points[i];
        const parts = coords[i].split(",");
        const dot = svgEl("circle", { cx: parts[0], cy: parts[1], r: 3.2, fill: "var(--fg)", class: p.dim ? "clickable" : "" });
        const ttl = svgEl("title");
        ttl.textContent = p.label + ": " + fmtNum(p.value);
        dot.appendChild(ttl);
        if(p.dim){
          attachSvgInteractive(dot, p.dim, p.rawValue, "Drill down on " + p.dim + " = " + p.label + " (" + fmtNum(p.value) + ")");
        }
        svg.appendChild(dot);
      }
      const firstLbl = svgEl("text", { x: padL, y: h - 10, fill: "var(--muted)", "font-size": 10 });
      firstLbl.textContent = points[0].label.slice(0, 16);
      svg.appendChild(firstLbl);
      if(points.length > 1){
        const lastLbl = svgEl("text", { x: padL + plotW, y: h - 10, "text-anchor": "end", fill: "var(--muted)", "font-size": 10 });
        lastLbl.textContent = points[points.length - 1].label.slice(0, 16);
        svg.appendChild(lastLbl);
      }
    } else {
      if(kindLabel) kindLabel.textContent = "bar chart · " + active.kind;
      const step = plotW / points.length;
      const barW = Math.max(8, Math.min(44, step * 0.68));
      const baseY = yOf(0);
      for(let i = 0; i < points.length; i++){
        const p = points[i];
        const x = padL + i * step + (step - barW) / 2;
        const yVal = yOf(p.value);
        const top = Math.min(yVal, baseY);
        const bh = Math.max(1.5, Math.abs(baseY - yVal));
        const rect = svgEl("rect", { x: x.toFixed(1), y: top.toFixed(1), width: barW.toFixed(1), height: bh.toFixed(1), rx: 2, fill: "var(--accent)", class: p.dim ? "bar clickable" : "bar" });
        const ttl = svgEl("title");
        ttl.textContent = p.label + ": " + fmtNum(p.value);
        rect.appendChild(ttl);
        if(p.dim){
          attachSvgInteractive(rect, p.dim, p.rawValue, "Drill down on " + p.dim + " = " + p.label + " (" + fmtNum(p.value) + ")");
        }
        svg.appendChild(rect);
        if(points.length <= 12){
          const xl = svgEl("text", { x: (x + barW / 2).toFixed(1), y: h - 10, "text-anchor": "middle", fill: "var(--muted)", "font-size": 10 });
          xl.textContent = p.label.slice(0, 10);
          svg.appendChild(xl);
        }
      }
    }
    wrap.appendChild(svg);
  }

  function renderTable(rows, roles){
    const wrap = document.getElementById("table-wrap");
    if(!wrap) return;
    clearNode(wrap);
    if(rows.length === 0){
      wrap.appendChild(el("div", "muted", "No rows returned."));
      return;
    }
    const cols = roles.cols;
    const dimSet = new Set(roles.dims);
    const sorted = sortCol
      ? rows.slice().sort((a, b) => {
          const cmp = compareCells(isPlainObject(a) ? a[sortCol] : null, isPlainObject(b) ? b[sortCol] : null);
          return sortDir === "desc" ? -cmp : cmp;
        })
      : rows;

    const table = el("table", "grid");
    const thead = el("thead");
    const headRow = el("tr");
    for(let i = 0; i < cols.length; i++){
      const c = cols[i];
      const arrow = sortCol === c ? (sortDir === "asc" ? " \\u25b2" : " \\u25bc") : "";
      const th = el("th", "", c + arrow);
      th.setAttribute("role", "button");
      th.setAttribute("tabindex", "0");
      th.setAttribute("aria-sort", sortCol === c ? (sortDir === "asc" ? "ascending" : "descending") : "none");
      const toggleSort = () => {
        if(sortCol === c) sortDir = sortDir === "asc" ? "desc" : "asc";
        else { sortCol = c; sortDir = "asc"; }
        renderAll(currentPayload);
      };
      th.addEventListener("click", toggleSort);
      th.addEventListener("keydown", (ev) => {
        if(ev.key === "Enter" || ev.key === " "){ ev.preventDefault(); toggleSort(); }
      });
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el("tbody");
    const displayRows = sorted.slice(0, MAX_ROWS);
    for(let r = 0; r < displayRows.length; r++){
      const row = displayRows[r];
      const tr = el("tr");
      for(let i = 0; i < cols.length; i++){
        const c = cols[i];
        const v = isPlainObject(row) ? row[c] : null;
        const isNum = typeof v === "number";
        const td = el("td", isNum ? "num" : "");
        const txt = v === null || v === undefined ? "\\u2205" : (typeof v === "object" ? JSON.stringify(v) : String(v));
        if(dimSet.has(c) && (typeof v === "string" || typeof v === "number" || typeof v === "boolean")){
          const btn = el("button", "cell-link", txt);
          btn.type = "button";
          btn.title = "Drill down on " + c + " = " + txt;
          btn.addEventListener("click", () => requestDrilldown(c, v));
          td.appendChild(btn);
        } else {
          td.textContent = txt;
        }
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
  }

  function renderAll(payload){
    currentPayload = payload;
    const errBox = document.getElementById("error-banner");
    if(errBox){
      if(payload && typeof payload.code === "string" && typeof payload.message === "string" && !Array.isArray(payload.rows)){
        errBox.hidden = false;
        errBox.textContent = payload.code + ": " + payload.message;
      } else {
        errBox.hidden = true;
        errBox.textContent = "";
      }
    }
    renderFilterBar();
    renderGovernanceRibbon(payload);
    const rows = payload && Array.isArray(payload.rows) ? payload.rows.slice(0, MAX_ROWS) : [];
    const roles = payload ? inferRoles(payload) : { cols: [], colTypes: new Map(), dims: [], measures: [], timeCol: null, primaryDim: null };
    renderKpis(rows, roles);
    renderChart(rows, roles);
    renderTable(rows, roles);
  }

  function deriveSafeHostOrigin(){
    if(hostOrigin && hostOrigin !== "null") return hostOrigin;
    if(typeof BOOT.hostOrigin === "string" && BOOT.hostOrigin && BOOT.hostOrigin !== "null") return BOOT.hostOrigin;
    const ref = typeof document !== "undefined" && typeof document.referrer === "string" ? document.referrer : "";
    if(ref){
      try {
        const parsed = new URL(ref);
        if((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== "null"){
          return parsed.origin;
        }
      } catch {}
    }
    return null;
  }

  function postToHost(msg, allowWildcardInit){
    if(!window.parent || window.parent === window) return false;
    const safeOrigin = deriveSafeHostOrigin();
    let targetOrigin = safeOrigin;
    if(!targetOrigin){
      if(allowWildcardInit === true || BOOT.allowOpaqueOriginPostMessage === true){
        targetOrigin = "*";
      } else {
        setStatus("Blocked postMessage: opaque or unknown host origin.", true);
        return false;
      }
    }
    window.parent.postMessage(msg, targetOrigin);
    return true;
  }

  function renderFilterBar(){
    const bar = document.getElementById("filter-bar");
    if(!bar) return;
    clearNode(bar);
    if(filterOrder.length === 0){
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    bar.appendChild(el("span", "muted", "Filters:"));
    for(let i = 0; i < filterOrder.length; i++){
      const dim = filterOrder[i];
      const val = activeFilters[dim];
      const chip = el("span", "filter-chip");
      chip.appendChild(el("span", "", dim + " = " + (val === null || val === undefined ? "\\u2205" : String(val))));
      const rmBtn = el("button", "", "\\u00d7");
      rmBtn.type = "button";
      rmBtn.setAttribute("aria-label", "Remove filter " + dim);
      rmBtn.addEventListener("click", () => removeFilter(dim));
      chip.appendChild(rmBtn);
      bar.appendChild(chip);
    }
    const resetBtn = el("button", "reset-btn", "Reset filters");
    resetBtn.id = "reset-filters";
    resetBtn.type = "button";
    resetBtn.addEventListener("click", () => resetFilters());
    bar.appendChild(resetBtn);
  }

  function attachSourceArgs(args){
    if(isPlainObject(lastToolInput)){
      if(isPlainObject(lastToolInput.request)){
        args.source = "semantic";
        args.request = lastToolInput.request;
        if(typeof lastToolInput.model === "string") args.model = lastToolInput.model;
      } else if(typeof lastToolInput.query === "string"){
        args.source = "sealed";
        args.query = lastToolInput.query;
        if(isPlainObject(lastToolInput.params)) args.params = lastToolInput.params;
      } else if(isPlainObject(lastToolInput.plan)){
        args.source = "safe_plan";
        args.plan = lastToolInput.plan;
      }
    }
  }

  function sendActiveFilters(statusText){
    const toolName = "chdf_app_drilldown";
    if(!ALLOWED_DRILLDOWN_TOOLS.has(toolName)){
      setStatus("Drilldown disabled by app configuration.", true);
      return;
    }
    if(!window.parent || window.parent === window){
      setStatus("Standalone preview: drilldown requires an MCP Apps host.", false);
      return;
    }
    const args = { limit: MAX_ROWS };
    if(filterOrder.length === 1){
      const onlyDim = filterOrder[0];
      args.dimension = onlyDim;
      args.value = activeFilters[onlyDim];
    } else if(filterOrder.length > 1){
      const latestDim = filterOrder[filterOrder.length - 1];
      args.dimension = latestDim;
      args.value = activeFilters[latestDim];
      const prior = {};
      for(let i = 0; i < filterOrder.length - 1; i++){
        const k = filterOrder[i];
        prior[k] = activeFilters[k];
      }
      args.filter = prior;
    }
    attachSourceArgs(args);
    const id = nextRpcId++;
    pendingCalls.set(id, { tool: toolName });
    const sent = postToHost({
      jsonrpc: "2.0",
      id: id,
      method: "tools/call",
      params: { name: toolName, arguments: args }
    }, false);
    if(sent){
      setStatus(statusText, false);
    } else {
      pendingCalls.delete(id);
    }
  }

  function requestDrilldown(dimension, value){
    const dim = String(dimension);
    if(!dim || FORBIDDEN.has(dim)) return;
    if(!ALLOWED_DRILLDOWN_TOOLS.has("chdf_app_drilldown")){
      setStatus("Drilldown disabled by app configuration.", true);
      return;
    }
    if(!window.parent || window.parent === window){
      setStatus("Standalone preview: drilldown requires an MCP Apps host.", false);
      return;
    }
    if(!Object.prototype.hasOwnProperty.call(activeFilters, dim)){
      filterOrder.push(dim);
    }
    activeFilters[dim] = value;
    renderFilterBar();
    sendActiveFilters("Drilling down on " + dim + "\\u2026");
  }

  function removeFilter(dim){
    if(Object.prototype.hasOwnProperty.call(activeFilters, dim)){
      delete activeFilters[dim];
      filterOrder = filterOrder.filter((k) => k !== dim);
      renderFilterBar();
      if(filterOrder.length === 0 && (!window.parent || window.parent === window)){
        if(basePayload) renderAll(basePayload);
        return;
      }
      sendActiveFilters(filterOrder.length ? "Updating filters\\u2026" : "Resetting filters\\u2026");
    }
  }

  function resetFilters(){
    activeFilters = Object.create(null);
    filterOrder = [];
    renderFilterBar();
    if(!window.parent || window.parent === window){
      if(basePayload) renderAll(basePayload);
      setStatus("Filters reset", false);
      return;
    }
    sendActiveFilters("Resetting filters\\u2026");
  }

  function onHostMessage(event){
    if(!window.parent || window.parent === window || event.source !== window.parent) return;
    if(hostOrigin !== null && event.origin !== hostOrigin) return;
    const msg = event.data;
    if(!isPlainObject(msg) || msg.jsonrpc !== "2.0") return;

    if(typeof msg.method === "string"){
      if(!ALLOWED_METHODS.has(msg.method)) return;
      if(hostOrigin === null && typeof event.origin === "string" && event.origin) hostOrigin = event.origin;
      const params = isPlainObject(msg.params) ? sanitize(msg.params, 0, null) : {};
      if(msg.method === "ui/notifications/tool-input"){
        lastToolInput = isPlainObject(params.arguments) ? params.arguments : params;
      } else if(msg.method === "ui/notifications/tool-result"){
        const payload = extractPayload(params);
        if(payload){
          activeFilters = Object.create(null);
          filterOrder = [];
          basePayload = payload;
          setStatus("Connected · live result", false);
          renderAll(payload);
        }
      } else if(msg.method === "ui/notifications/host-context-changed"){
        if(typeof params.theme === "string" && (params.theme === "light" || params.theme === "dark")){
          document.documentElement.setAttribute("data-theme", params.theme);
        }
      } else if(msg.method === "ui/resource-teardown"){
        pendingCalls.clear();
        window.removeEventListener("message", onHostMessage);
      }
      return;
    }

    if(msg.id !== undefined && (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error"))){
      if(msg.id === initRpcId){
        initRpcId = null;
        if(hostOrigin === null && typeof event.origin === "string" && event.origin) hostOrigin = event.origin;
        setStatus("Connected · MCP Apps ready", false);
        postToHost({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, false);
        return;
      }
      if(!pendingCalls.has(msg.id)) return;
      pendingCalls.delete(msg.id);
      if(msg.error){
        setStatus("Drilldown error: " + String(msg.error.message || "request failed"), true);
        return;
      }
      const resPayload = extractPayload(msg.result);
      if(resPayload){
        setStatus("Drilldown updated", false);
        renderAll(resPayload);
      }
    }
  }

  let initialized = false;
  function init(){
    if(initialized) return;
    initialized = true;
    const sel = document.getElementById("measure-select");
    if(sel){
      sel.addEventListener("change", () => {
        selectedMeasure = sel.value;
        if(currentPayload) renderChart(Array.isArray(currentPayload.rows) ? currentPayload.rows.slice(0, MAX_ROWS) : [], inferRoles(currentPayload));
      });
    }
    window.addEventListener("message", onHostMessage);
    const initial = BOOT.initialPayload ? sanitize(BOOT.initialPayload, 0, null) : null;
    basePayload = initial;
    renderAll(initial);
    if(window.parent && window.parent !== window){
      initRpcId = nextRpcId++;
      postToHost({
        jsonrpc: "2.0",
        id: initRpcId,
        method: "ui/initialize",
        params: {
          protocolVersion: "2026-07-28",
          capabilities: {},
          clientInfo: { name: "chdf-explorer", version: "0.5.0-beta.0" },
          resourceUri: BOOT.resourceUri
        }
      }, true);
    }
  }

  if(document.readyState === "interactive" || document.readyState === "complete"){
    init();
  } else {
    document.addEventListener("DOMContentLoaded", init);
  }
})();
`.trim();
}

const DEFAULT_BOOT_CONFIG = Object.freeze({
  title: DEFAULT_TITLE,
  resourceUri: MCP_APP_EXPLORER_URI,
  maxTableRows: DEFAULT_MAX_TABLE_ROWS,
  allowedDrilldownTools: ["chdf_app_drilldown"],
  hostOrigin: null,
  allowOpaqueOriginPostMessage: false,
  initialPayload: null,
});

/** Strict zero-external-network hash-based Content-Security-Policy meta directive for default `ui://chdf/explorer` (no `'unsafe-inline'`). */
export const MCP_APP_CSP_POLICY: string = /* @__PURE__ */ buildCspHeaderForScript(
  /* @__PURE__ */ buildExplorerInlineScript(DEFAULT_BOOT_CONFIG),
);

/**
 * Build the self-contained, zero-external-network, CSP-strict Tufte-slate HTML document
 * for the SEP-1865 MCP Apps proof-carrying BI explorer (`ui://chdf/explorer`, ADR 0254).
 *
 * Pure and synchronous (L10): touches no network, clock, randomness, or storage.
 */
export function buildMcpAppExplorerHtml(options: McpAppExplorerOptions = {}): string {
  const title = typeof options.title === "string" && options.title.trim() ? options.title.trim() : DEFAULT_TITLE;
  const resourceUri =
    typeof options.resourceUri === "string" && options.resourceUri.trim() ? options.resourceUri.trim() : MCP_APP_EXPLORER_URI;
  const maxTableRows = clampMaxTableRows(options.maxTableRows);
  const allowedDrilldownTools = sanitizeToolList(options.allowedDrilldownTools);
  const theme = options.theme === "light" || options.theme === "dark" ? options.theme : "auto";
  const hostOrigin = sanitizeHostOrigin(options.hostOrigin);
  const allowOpaqueOriginPostMessage = options.allowOpaqueOriginPostMessage === true;
  const initialPayload =
    options.initialPayload && typeof options.initialPayload === "object" && !Array.isArray(options.initialPayload)
      ? options.initialPayload
      : null;

  const bootConfig = {
    title,
    resourceUri,
    maxTableRows,
    allowedDrilldownTools,
    hostOrigin,
    allowOpaqueOriginPostMessage,
    initialPayload,
  };

  const inlineScript = buildExplorerInlineScript(bootConfig);
  const cspPolicy = buildCspHeaderForScript(inlineScript);
  const themeAttr = theme === "auto" ? "" : ` data-theme="${theme}"`;
  return `<!doctype html>
<html lang="en"${themeAttr}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(cspPolicy)}">
<title>${escapeHtml(title)}</title>
<style>${EXPLORER_CSS}</style>
</head>
<body>
<header>
  <div>
    <h1>${escapeHtml(title)}</h1>
    <div class="subtitle">chdf proof-carrying BI · SEP-1865 · zero-network</div>
  </div>
  <div id="bridge-status" class="subtitle">Initializing…</div>
</header>
<section id="governance-ribbon" class="gov-ribbon" aria-label="Causal and ledger governance ribbon"></section>
<main>
  <div id="error-banner" class="error-banner" hidden></div>
  <div id="filter-bar" class="filter-bar" hidden aria-label="Active drilldown filters"></div>
  <section id="kpi-strip" class="kpi-grid" aria-label="Measure-safe KPI summary"></section>
  <section id="chart-section" class="panel" aria-label="Role-inferred SVG chart">
    <div class="panel-head">
      <div><h2>Visualization</h2><span id="chart-kind" class="subtitle"></span></div>
      <label class="muted">Measure <select id="measure-select"></select></label>
    </div>
    <div id="chart-wrap"></div>
  </section>
  <section id="table-section" aria-label="Sortable result table">
    <div id="table-wrap" class="table-scroll"></div>
  </section>
</main>
<script>${inlineScript}</script>
</body>
</html>
`;
}
