// Zero-dependency provenance-linked Audience Views & `<chdf-explore>` Shadow-DOM Web Component (ADR 0253).
//
// Pure & edge-safe (L10): zero `node:*` imports, zero compiler imports, zero static Arrow/Flechette imports,
// zero runtime dependencies, 0 B delta to `core.gzip`. Arrow-encoded `StaticSealBundle` datasets are decoded
// lazily via `getArrowCodec()` when `@chdf/chdf/arrow` is loaded.

import type { ManifestSignature, Measure, ResultMeta, SealManifest, SealManifestInput, StaticSealBundle, Table } from "../spec/contracts.ts";
import { getArrowCodec } from "./codec.ts";
import { fail } from "./errors.ts";
import { verifyReceipt, verifyReceiptAsync } from "./receipt.ts";
import { verifyManifestSignature, verifyManifestSignatureAsync } from "./sealed.ts";
import { constantTimeEqualHex, sha256Bytes, sha256Hex } from "./sha256.ts";
import { isPlainObject, takes } from "./takes.ts";

const VIEW_BRAND = Symbol.for("chdf.audience.view");
const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SAFE_SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const TOKEN_RE = /\{\{([^{}]*)\}\}/g;
const CUSTOM_ELEMENT_TAG_RE = /^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/;
const RESERVED_CUSTOM_ELEMENT_NAMES = /* @__PURE__ */ new Set([
  "annotation-xml",
  "color-profile",
  "font-face",
  "font-face-src",
  "font-face-uri",
  "font-face-format",
  "font-face-name",
  "missing-glyph",
]);
const MEASURE_KINDS = /* @__PURE__ */ new Set(["additive", "ratio", "snapshot", "nonAdditive", "none"]);
const CHART_KINDS = /* @__PURE__ */ new Set(["bar", "line", "sparkline"]);
const METRIC_OPTS = /* @__PURE__ */ new Set(["row", "format", "label", "kind"]);
const TABLE_OPTS = /* @__PURE__ */ new Set(["limit", "cols", "title"]);
const CHART_OPTS = /* @__PURE__ */ new Set(["kind", "x", "y", "width", "height", "limit", "title", "measure"]);
const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_ROWS_HARD = 10_000;
const IDENTIFIER_COL_RE = /^(?:id|uid|uuid|guid|pk|fk|key|code|zip|zipcode|postal_code|year|port|lat|lng|lon|latitude|longitude)$/i;
const IDENTIFIER_SUFFIX_RE = /(?:^|_)(?:id|ids|uid|uuid|key|code|zip|postal|port|lat|lng|lon|latitude|longitude)$/i;
const RATIO_NAME_RE = /(?:^|_)(?:ratio|rate|pct|percent|share|margin|conversion|yield|ctr|cvr|avg|mean|median|p\d\d)(?:$|_)/i;
const SNAPSHOT_NAME_RE = /(?:^|_)(?:price|balance|equity|nav|level|stock|inventory|snapshot|latest|last)(?:$|_)/i;
const NON_ADDITIVE_NAME_RE = /(?:^|_)(?:distinct|uniq|unique|rank|index|score|std|stddev|var|variance|corr|cov)(?:$|_)/i;

export type AudienceRow = Readonly<Record<string, unknown>>;
export type AudienceMeasureKind = "additive" | "ratio" | "snapshot" | "nonAdditive" | "none";
export type AudienceChartKind = "bar" | "line" | "sparkline";
export type AudienceFormatSpec = string;

export interface AudienceMeasureRule {
  readonly kind: AudienceMeasureKind;
  readonly label?: string;
  readonly unit?: string;
  readonly currency?: string;
  readonly scale?: number;
  readonly precision?: number;
  readonly numerator?: string;
  readonly denominator?: string;
  readonly format?: AudienceFormatSpec;
}

export interface AudienceReceiptSummary {
  readonly receiptHash: string;
  readonly algorithm: string;
  readonly signed: boolean;
  readonly verified: boolean;
  readonly keyId?: string;
  readonly issuedAt?: string;
}

export interface AudienceProvenanceEntry {
  readonly queryId: string;
  readonly alias?: string;
  readonly hash?: string;
  readonly planHash?: string;
  readonly compilerVersion?: string;
  readonly sql?: string;
  readonly asOf?: string;
  readonly ledger?: Readonly<{
    readonly laws?: readonly unknown[];
    readonly entries?: readonly unknown[];
  }>;
  readonly causal?: Readonly<{
    readonly ok: boolean;
    readonly violations?: readonly unknown[];
    readonly opaque?: readonly unknown[];
    readonly allowLookahead?: readonly string[];
  }>;
  readonly advisories?: readonly Readonly<{ readonly code: string; readonly message: string }>[];
  readonly columns?: readonly Readonly<{ readonly name: string; readonly type?: string }>[];
  readonly rowCount?: number;
  readonly complete?: boolean | "unknown";
  readonly approximate?: readonly string[];
  readonly source?: string;
  readonly receiptVerified?: boolean;
  readonly receipt?: AudienceReceiptSummary;
}

export interface AudienceSectionSpec {
  readonly id?: string;
  readonly heading?: string;
  readonly body: string;
}

export interface AudienceMetricSpec {
  readonly id: string;
  readonly query: string;
  readonly column: string;
  readonly row?: number;
  readonly label?: string;
  readonly format?: AudienceFormatSpec;
  readonly measure?: AudienceMeasureKind | AudienceMeasureRule;
}

export interface AudienceTableSpec {
  readonly id: string;
  readonly query: string;
  readonly columns?: readonly string[];
  readonly limit?: number;
  readonly title?: string;
}

export interface AudienceChartSpec {
  readonly id: string;
  readonly query: string;
  readonly y: string;
  readonly x?: string;
  readonly kind?: AudienceChartKind;
  readonly measure?: AudienceMeasureKind | AudienceMeasureRule;
  readonly title?: string;
  readonly width?: number;
  readonly height?: number;
  readonly limit?: number;
}

export interface AudienceViewSpec {
  readonly id?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly author?: string;
  readonly audience?: string;
  readonly updatedAt?: string;
  readonly summary?: string;
  readonly sections: readonly AudienceSectionSpec[];
  readonly queries?: readonly string[];
  readonly metrics?: Readonly<Record<string, AudienceMetricSpec | Omit<AudienceMetricSpec, "id">>>;
  readonly tables?: Readonly<Record<string, AudienceTableSpec | Omit<AudienceTableSpec, "id">>>;
  readonly charts?: Readonly<Record<string, AudienceChartSpec | Omit<AudienceChartSpec, "id">>>;
  readonly measures?: Readonly<Record<string, AudienceMeasureKind | AudienceMeasureRule | Measure>>;
  readonly formats?: Readonly<Record<string, AudienceFormatSpec>>;
  readonly provenance?: Readonly<Record<string, Partial<AudienceProvenanceEntry>>>;
}

export interface AudienceView extends AudienceViewSpec {
  readonly sections: readonly AudienceSectionSpec[];
  readonly metrics: Readonly<Record<string, AudienceMetricSpec>>;
  readonly tables: Readonly<Record<string, AudienceTableSpec>>;
  readonly charts: Readonly<Record<string, AudienceChartSpec>>;
  readonly measures: Readonly<Record<string, AudienceMeasureRule>>;
  readonly formats: Readonly<Record<string, AudienceFormatSpec>>;
  readonly provenance: Readonly<Record<string, Partial<AudienceProvenanceEntry>>>;
  readonly referencedQueries: readonly string[];
}

export interface AudienceQueryOutputEntry {
  readonly rows: readonly AudienceRow[];
  readonly columns?: readonly Readonly<{ readonly name: string; readonly type?: string }>[];
  readonly measures?: Readonly<Record<string, AudienceMeasureKind | AudienceMeasureRule | Measure>>;
  readonly meta?: Partial<ResultMeta>;
  readonly provenance?: Partial<AudienceProvenanceEntry>;
  readonly receipt?: unknown;
  readonly sql?: string;
  readonly asOf?: string;
}

export type AudienceQueryOutputMap = Readonly<Record<string, Table<any> | readonly AudienceRow[] | AudienceQueryOutputEntry>>;
export type AudienceOutputsInput = StaticSealBundle | AudienceQueryOutputMap | string;

export interface RenderAudienceOptions {
  readonly title?: string;
  readonly generatedAt?: string;
  readonly strict?: boolean;
  readonly manifest?: SealManifest | SealManifestInput;
  readonly provenance?: Readonly<Record<string, Partial<AudienceProvenanceEntry>>>;
  readonly verifyBundle?: boolean;
  readonly verifyKey?: string | Uint8Array;
  readonly publicKey?: CryptoKey | string | Uint8Array;
  readonly keyId?: string;
  readonly requireSignature?: boolean;
  readonly receiptHmacKey?: string | Uint8Array;
  readonly receiptPublicKey?: CryptoKey | string | Uint8Array;
  readonly requireReceiptSignature?: boolean;
  readonly defaultTableLimit?: number;
  readonly chartWidth?: number;
  readonly chartHeight?: number;
  readonly interactive?: boolean;
}

export interface DefineChdfExploreResult {
  readonly tagName: string;
  readonly defined: boolean;
  readonly alreadyDefined?: boolean;
  readonly reason?: "customElements-unavailable";
}

interface ParsedDirective {
  readonly raw: string;
  readonly kind: "metric" | "table" | "chart";
  readonly target: string;
  readonly options: Readonly<Record<string, string>>;
}

interface ResolvedDataset {
  readonly id: string;
  readonly rows: readonly AudienceRow[];
  readonly columns: readonly { readonly name: string; readonly type?: string }[];
  readonly provenance: AudienceProvenanceEntry;
  readonly measures?: Readonly<Record<string, AudienceMeasureRule>>;
}

interface BindingRecord {
  readonly id: string;
  readonly kind: "metric" | "table" | "chart";
  readonly query: string;
  readonly column?: string;
  readonly columns?: readonly string[];
  readonly xColumn?: string;
  readonly yColumn?: string;
  readonly row?: number;
  readonly rowCount?: number;
  readonly format?: string;
  readonly measureKind?: AudienceMeasureKind;
  readonly chartKind?: AudienceChartKind;
  readonly value?: unknown;
  readonly formatted?: string;
  readonly source: string;
}

// ---- Escaping, Canonicalization, and Validation Helpers ----

function escHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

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

const B64_REV = /* @__PURE__ */ (() => {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const rev = new Int8Array(128).fill(-1);
  for (let i = 0; i < alpha.length; i++) rev[alpha.charCodeAt(i)] = i;
  return rev;
})();

function decodeBase64Strict(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) fail("E-MANIFEST", "Invalid base64 payload length in static bundle.");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    fail("E-MANIFEST", "Invalid base64 character or misplaced padding in static bundle.");
  }
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((clean.length * 3) / 4 - pad);
  let pos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_REV[clean.charCodeAt(i)] ?? -1;
    const c1 = B64_REV[clean.charCodeAt(i + 1)] ?? -1;
    const c2 = clean[i + 2] === "=" ? -2 : (B64_REV[clean.charCodeAt(i + 2)] ?? -1);
    const c3 = clean[i + 3] === "=" ? -2 : (B64_REV[clean.charCodeAt(i + 3)] ?? -1);
    if (c0 < 0 || c1 < 0 || c2 === -1 || c3 === -1) {
      fail("E-MANIFEST", "Invalid base64 character in static bundle.");
    }
    if (c2 === -2 && c3 !== -2) {
      fail("E-MANIFEST", "Invalid base64 padding in static bundle.");
    }
    out[pos++] = (c0 << 2) | (c1 >>> 4);
    if (c2 >= 0) out[pos++] = ((c1 & 15) << 4) | (c2 >>> 2);
    if (c3 >= 0) out[pos++] = ((c2 & 3) << 6) | c3;
  }
  return out;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) fail("E-MANIFEST", "Payload exceeds maximum canonicalization nesting depth.");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-MANIFEST", "Payload contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((el) => canonicalJson(el, depth + 1)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(cmpStr);
    const parts: string[] = [];
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-MANIFEST", `Forbidden key ${JSON.stringify(k)} in payload.`);
      const v = value[k];
      if (v !== undefined) parts.push(`${JSON.stringify(k)}:${canonicalJson(v, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  fail("E-MANIFEST", "Payload contains an unsupported non-JSON value.");
}

function assertNoForbiddenKeys(value: unknown, what: string, depth = 0): void {
  if (depth > 32) {
    fail("E-VALUE", `Maximum nesting depth (32) exceeded while validating ${what}.`);
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoForbiddenKeys(item, what, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const k of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(k)) {
      fail("E-TYPE", `Forbidden key ${JSON.stringify(k)} in ${what}.`);
    }
    assertNoForbiddenKeys(value[k], what, depth + 1);
  }
}

function checkSafeId(value: unknown, what: string): string {
  if (typeof value !== "string" || !value || FORBIDDEN_KEYS.has(value) || !SAFE_ID_RE.test(value)) {
    fail("E-NAME", `${what} must be a safe identifier (got ${JSON.stringify(value)}).`);
  }
  return value;
}

function checkNonEmptyStr(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) {
    fail("E-TYPE", `${what} must be a non-empty string.`);
  }
  return value;
}

function checkOptStr(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") fail("E-TYPE", `${what} must be a string.`);
  return value;
}

function checkIntInRange(raw: string | number, min: number, max: number, what: string): number {
  const n = typeof raw === "number" ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    fail("E-VALUE", `${what} must be an integer between ${min} and ${max}, got ${JSON.stringify(raw)}.`);
  }
  return n;
}

function normalizeMeasureRule(raw: unknown, what: string): AudienceMeasureRule {
  if (typeof raw === "string") {
    if (!MEASURE_KINDS.has(raw)) {
      fail("E-TYPE", `Invalid measure kind ${JSON.stringify(raw)} in ${what}.`);
    }
    return Object.freeze({ kind: raw as AudienceMeasureKind });
  }
  if (!isPlainObject(raw)) {
    fail("E-TYPE", `${what} must be a measure kind string or plain object.`);
  }
  const kind = raw["kind"];
  if (typeof kind !== "string" || !MEASURE_KINDS.has(kind)) {
    fail("E-TYPE", `Invalid measure kind ${JSON.stringify(kind)} in ${what}.`);
  }
  const label = checkOptStr(raw["label"], `${what}.label`);
  const unit = checkOptStr(raw["unit"], `${what}.unit`);
  const currency = checkOptStr(raw["currency"], `${what}.currency`);
  const numerator = checkOptStr(raw["numerator"], `${what}.numerator`);
  const denominator = checkOptStr(raw["denominator"], `${what}.denominator`);
  const format = checkOptStr(raw["format"], `${what}.format`);
  let scale: number | undefined;
  if (raw["scale"] !== undefined) {
    if (typeof raw["scale"] !== "number" || !Number.isFinite(raw["scale"])) {
      fail("E-TYPE", `${what}.scale must be a finite number.`);
    }
    scale = raw["scale"];
  }
  let precision: number | undefined;
  if (raw["precision"] !== undefined) {
    precision = checkIntInRange(raw["precision"] as number, 0, 10, `${what}.precision`);
  }
  return Object.freeze({
    kind: kind as AudienceMeasureKind,
    ...(label !== undefined ? { label } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(precision !== undefined ? { precision } : {}),
    ...(numerator !== undefined ? { numerator } : {}),
    ...(denominator !== undefined ? { denominator } : {}),
    ...(format !== undefined ? { format } : {}),
  });
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof val === "object" && "toNumber" in val && typeof (val as { toNumber: unknown }).toNumber === "function") {
    const n = (val as { toNumber(): number }).toNumber();
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toSafeScalar(val: unknown): unknown {
  if (val === null || val === undefined) return null;
  if (typeof val === "bigint") {
    return val >= -9_007_199_254_740_991n && val <= 9_007_199_254_740_991n ? Number(val) : val.toString();
  }
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  if (typeof val === "object" && "toJSON" in val && typeof (val as { toJSON: unknown }).toJSON === "function") {
    return (val as { toJSON(): unknown }).toJSON();
  }
  return val;
}

const MAX_SAFE_BIGINT = 9_007_199_254_740_991n;
const MIN_SAFE_BIGINT = -9_007_199_254_740_991n;

function extractUnsafeBigInt(val: unknown): bigint | null {
  if (typeof val === "bigint") {
    return val > MAX_SAFE_BIGINT || val < MIN_SAFE_BIGINT ? val : null;
  }
  if (typeof val === "string") {
    const t = val.trim();
    if (/^-?(?:0|[1-9]\d{15,})$/.test(t)) {
      try {
        const b = BigInt(t);
        return b > MAX_SAFE_BIGINT || b < MIN_SAFE_BIGINT ? b : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function formatExactIntegerString(raw: string): string {
  const neg = raw.startsWith("-");
  const digits = neg ? raw.slice(1) : raw;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return neg ? `-${grouped}` : grouped;
}

function formatAudienceValue(value: unknown, formatSpec?: string, rule?: AudienceMeasureRule): string {
  if (value === null || value === undefined) return "—";
  const spec = (formatSpec ?? rule?.format ?? (rule?.currency ? `currency:${rule.currency}` : undefined))?.trim();
  if (spec === "string") return String(toSafeScalar(value));

  const precision = rule?.precision;
  const unsafeBig = extractUnsafeBigInt(value);
  if (unsafeBig !== null) {
    const exactStr = unsafeBig.toString();
    if (!spec || spec === "number") {
      const base = formatExactIntegerString(exactStr);
      const out = precision !== undefined && precision > 0 ? `${base}.${"0".repeat(precision)}` : base;
      return rule?.unit ? `${out} ${rule.unit}` : out;
    }
    if (spec === "integer" || spec === "int") {
      const out = formatExactIntegerString(exactStr);
      return rule?.unit ? `${out} ${rule.unit}` : out;
    }
    if (spec.startsWith("decimal:")) {
      const d = checkIntInRange(spec.slice(8), 0, 10, "decimal precision");
      const base = formatExactIntegerString(exactStr);
      return d > 0 ? `${base}.${"0".repeat(d)}` : base;
    }
    if (/^0(?:\.0+)?$/.test(spec)) {
      const d = spec.includes(".") ? spec.split(".")[1]!.length : 0;
      return d > 0 ? `${exactStr}.${"0".repeat(d)}` : exactStr;
    }
    if (spec.startsWith("currency:")) {
      const code = spec.slice(9).trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(code)) {
        fail("E-VALUE", `Invalid currency code in format ${JSON.stringify(spec)}; expected 3-letter ISO code.`);
      }
      const d = precision ?? 2;
      try {
        return new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: code,
          minimumFractionDigits: d,
          maximumFractionDigits: d,
        }).format(unsafeBig);
      } catch {
        const base = formatExactIntegerString(exactStr);
        return `${code} ${d > 0 ? `${base}.${"0".repeat(d)}` : base}`;
      }
    }
  }

  const num = toFiniteNumber(value);
  if (num === null) {
    const scalar = toSafeScalar(value);
    return typeof scalar === "object" ? JSON.stringify(scalar) : String(scalar);
  }

  if (!spec || spec === "number") {
    const minDigits = precision ?? (Number.isInteger(num) ? 0 : 2);
    const maxDigits = precision !== undefined ? precision : Math.max(minDigits, 4);
    const out = num.toLocaleString("en-US", { minimumFractionDigits: minDigits, maximumFractionDigits: maxDigits });
    return rule?.unit ? `${out} ${rule.unit}` : out;
  }
  if (spec === "integer" || spec === "int") {
    const out = Math.round(num).toLocaleString("en-US", { maximumFractionDigits: 0 });
    return rule?.unit ? `${out} ${rule.unit}` : out;
  }
  if (spec === "percent" || spec.startsWith("percent:")) {
    const d = spec.includes(":") ? checkIntInRange(spec.slice(8), 0, 8, "percent precision") : (precision ?? 1);
    return `${(num * 100).toFixed(d)}%`;
  }
  if (spec === "bps" || spec.startsWith("bps:")) {
    const d = spec.includes(":") ? checkIntInRange(spec.slice(4), 0, 4, "bps precision") : (precision ?? 1);
    return `${(num * 10_000).toFixed(d)} bps`;
  }
  if (spec === "compact") {
    const abs = Math.abs(num);
    if (abs >= 1e12) return `${(num / 1e12).toFixed(precision ?? 2)}T`;
    if (abs >= 1e9) return `${(num / 1e9).toFixed(precision ?? 2)}B`;
    if (abs >= 1e6) return `${(num / 1e6).toFixed(precision ?? 2)}M`;
    if (abs >= 1e3) return `${(num / 1e3).toFixed(precision ?? 1)}K`;
    return Number.isInteger(num) ? String(num) : num.toFixed(precision ?? 2);
  }
  if (spec.startsWith("currency:")) {
    const code = spec.slice(9).trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) {
      fail("E-VALUE", `Invalid currency code in format ${JSON.stringify(spec)}; expected 3-letter ISO code.`);
    }
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: code,
        minimumFractionDigits: precision ?? 2,
        maximumFractionDigits: precision ?? 2,
      }).format(num);
    } catch {
      return `${code} ${num.toLocaleString("en-US", { minimumFractionDigits: precision ?? 2, maximumFractionDigits: precision ?? 2 })}`;
    }
  }
  if (spec.startsWith("decimal:")) {
    const d = checkIntInRange(spec.slice(8), 0, 10, "decimal precision");
    return num.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  if (/^0(?:\.0+)?$/.test(spec)) {
    const d = spec.includes(".") ? spec.split(".")[1]!.length : 0;
    return num.toFixed(d);
  }
  fail("E-VALUE", `Unsupported audience format specifier ${JSON.stringify(spec)}.`);
}

function parseDirective(rawInner: string): ParsedDirective {
  const trimmed = rawInner.trim();
  if (!trimmed) {
    fail("E-TYPE", "Empty interpolation expression `{{}}` in audience view template.");
  }
  const segments = trimmed.split("|").map((s) => s.trim());
  const head = segments[0]!;
  const colonIdx = head.indexOf(":");
  if (colonIdx <= 0) {
    fail("E-NAME", `Invalid template token \`{{${trimmed}}}\`; expected \`metric:id.col\`, \`table:id\`, or \`chart:id\`.`);
  }
  const kind = head.slice(0, colonIdx).trim();
  const target = head.slice(colonIdx + 1).trim();
  if (kind !== "metric" && kind !== "table" && kind !== "chart") {
    fail("E-NAME", `Unsupported template directive kind ${JSON.stringify(kind)} in \`{{${trimmed}}}\`; expected "metric", "table", or "chart".`);
  }
  if (!target || !SAFE_ID_RE.test(target) || target.includes("..") || target.startsWith(".") || target.endsWith(".")) {
    fail("E-NAME", `Invalid target ${JSON.stringify(target)} in \`{{${trimmed}}}\`.`);
  }
  const allowedOpts = kind === "metric" ? METRIC_OPTS : kind === "table" ? TABLE_OPTS : CHART_OPTS;
  const options: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg) continue;
    const eq = seg.indexOf("=");
    if (eq <= 0) {
      fail("E-TYPE", `Invalid option ${JSON.stringify(seg)} in \`{{${trimmed}}}\`; expected \`key=value\`.`);
    }
    const k = seg.slice(0, eq).trim();
    const v = seg.slice(eq + 1).trim();
    if (FORBIDDEN_KEYS.has(k) || !allowedOpts.has(k)) {
      fail("E-NAME", `Unknown option ${JSON.stringify(k)} for \`${kind}\` directive in \`{{${trimmed}}}\`.`);
    }
    options[k] = v;
  }
  if (options["row"] !== undefined) checkIntInRange(options["row"], 0, MAX_ROWS_HARD, `${kind} row`);
  if (options["limit"] !== undefined) checkIntInRange(options["limit"], 1, MAX_ROWS_HARD, `${kind} limit`);
  if (options["width"] !== undefined) checkIntInRange(options["width"], 60, 2000, "chart width");
  if (options["height"] !== undefined) checkIntInRange(options["height"], 24, 1000, "chart height");
  if (options["kind"] !== undefined) {
    if (kind === "chart" && !CHART_KINDS.has(options["kind"])) {
      fail("E-VALUE", `Invalid chart kind ${JSON.stringify(options["kind"])}; expected "bar", "line", or "sparkline".`);
    }
    if (kind === "metric" && !MEASURE_KINDS.has(options["kind"])) {
      fail("E-VALUE", `Invalid metric measure kind ${JSON.stringify(options["kind"])}.`);
    }
  }
  if (options["measure"] !== undefined && !MEASURE_KINDS.has(options["measure"])) {
    fail("E-VALUE", `Invalid chart measure kind ${JSON.stringify(options["measure"])}.`);
  }
  if (options["x"] !== undefined && !SAFE_SIMPLE_IDENT_RE.test(options["x"])) {
    fail("E-NAME", `Invalid chart x column ${JSON.stringify(options["x"])}.`);
  }
  if (options["y"] !== undefined && !SAFE_SIMPLE_IDENT_RE.test(options["y"])) {
    fail("E-NAME", `Invalid chart y column ${JSON.stringify(options["y"])}.`);
  }
  if (options["cols"] !== undefined) {
    const cols = options["cols"].split(",").map((c) => c.trim()).filter(Boolean);
    if (cols.length === 0) fail("E-VALUE", `Empty cols option in \`{{${trimmed}}}\`.`);
    for (const c of cols) {
      if (!SAFE_SIMPLE_IDENT_RE.test(c) || FORBIDDEN_KEYS.has(c)) {
        fail("E-NAME", `Invalid column name ${JSON.stringify(c)} in \`{{${trimmed}}}\`.`);
      }
    }
  }
  if (options["format"] !== undefined) {
    formatAudienceValue(0, options["format"]);
  }
  return Object.freeze({ raw: trimmed, kind, target, options: Object.freeze(options) });
}

function splitTargetMetric(target: string): { readonly queryOrAlias: string; readonly column?: string } {
  const dot = target.lastIndexOf(".");
  if (dot < 0) return { queryOrAlias: target };
  return { queryOrAlias: target.slice(0, dot), column: target.slice(dot + 1) };
}

function isAudienceView(v: unknown): v is AudienceView {
  return v !== null && typeof v === "object" && (v as Record<symbol, unknown>)[VIEW_BRAND] === true;
}

/**
 * Validate and freeze an audience view definition binding Markdown/prose template sections
 * to verified query outputs (`metrics`, `tables`, `charts`) and `Measure.kind` rules (ADR 0253).
 */
export const defineAudienceView: (spec: AudienceViewSpec) => AudienceView = /* @__PURE__ */ takes(
  "defineAudienceView",
  1,
  (spec: AudienceViewSpec): AudienceView => {
    if (!isPlainObject(spec)) {
      fail("E-TYPE", "defineAudienceView() expects a plain view specification object.");
    }
    assertNoForbiddenKeys(spec, "defineAudienceView(spec)");

    const id = spec.id !== undefined ? checkSafeId(spec.id, "view.id") : undefined;
    const title = checkNonEmptyStr(spec.title, "view.title");
    const subtitle = checkOptStr(spec.subtitle, "view.subtitle");
    const author = checkOptStr(spec.author, "view.author");
    const audience = checkOptStr(spec.audience, "view.audience");
    const updatedAt = checkOptStr(spec.updatedAt, "view.updatedAt");
    const summary = checkOptStr(spec.summary, "view.summary");

    if (!Array.isArray(spec.sections) || spec.sections.length === 0) {
      fail("E-TYPE", "view.sections must be a non-empty array of { heading?, body } sections.");
    }

    const allowedQueries = spec.queries !== undefined ? new Set<string>() : undefined;
    if (spec.queries !== undefined) {
      if (!Array.isArray(spec.queries)) fail("E-TYPE", "view.queries must be an array of query IDs.");
      for (const q of spec.queries) allowedQueries!.add(checkSafeId(q, "view.queries item"));
    }

    const metrics: Record<string, AudienceMetricSpec> = {};
    if (spec.metrics !== undefined) {
      if (!isPlainObject(spec.metrics)) fail("E-TYPE", "view.metrics must be a plain object.");
      for (const [k, raw] of Object.entries(spec.metrics)) {
        const key = checkSafeId(k, "metric binding key");
        if (!isPlainObject(raw)) fail("E-TYPE", `Metric binding ${JSON.stringify(key)} must be a plain object.`);
        const query = checkSafeId(raw["query"], `metrics.${key}.query`);
        const column = checkSafeId(raw["column"], `metrics.${key}.column`);
        const row = raw["row"] !== undefined ? checkIntInRange(raw["row"] as number, 0, MAX_ROWS_HARD, `metrics.${key}.row`) : undefined;
        const label = checkOptStr(raw["label"], `metrics.${key}.label`);
        const format = checkOptStr(raw["format"], `metrics.${key}.format`);
        if (format !== undefined) formatAudienceValue(0, format);
        const measure = raw["measure"] !== undefined ? normalizeMeasureRule(raw["measure"], `metrics.${key}.measure`) : undefined;
        metrics[key] = Object.freeze({
          id: key,
          query,
          column,
          ...(row !== undefined ? { row } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(format !== undefined ? { format } : {}),
          ...(measure !== undefined ? { measure } : {}),
        });
      }
    }

    const tables: Record<string, AudienceTableSpec> = {};
    if (spec.tables !== undefined) {
      if (!isPlainObject(spec.tables)) fail("E-TYPE", "view.tables must be a plain object.");
      for (const [k, raw] of Object.entries(spec.tables)) {
        const key = checkSafeId(k, "table binding key");
        if (!isPlainObject(raw)) fail("E-TYPE", `Table binding ${JSON.stringify(key)} must be a plain object.`);
        const query = checkSafeId(raw["query"], `tables.${key}.query`);
        const limit = raw["limit"] !== undefined ? checkIntInRange(raw["limit"] as number, 1, MAX_ROWS_HARD, `tables.${key}.limit`) : undefined;
        const tTitle = checkOptStr(raw["title"], `tables.${key}.title`);
        let columns: readonly string[] | undefined;
        if (raw["columns"] !== undefined) {
          if (!Array.isArray(raw["columns"]) || raw["columns"].length === 0) {
            fail("E-TYPE", `tables.${key}.columns must be a non-empty array of column names.`);
          }
          columns = Object.freeze(raw["columns"].map((c) => checkSafeId(c, `tables.${key}.columns item`)));
        }
        tables[key] = Object.freeze({
          id: key,
          query,
          ...(columns ? { columns } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(tTitle !== undefined ? { title: tTitle } : {}),
        });
      }
    }

    const charts: Record<string, AudienceChartSpec> = {};
    if (spec.charts !== undefined) {
      if (!isPlainObject(spec.charts)) fail("E-TYPE", "view.charts must be a plain object.");
      for (const [k, raw] of Object.entries(spec.charts)) {
        const key = checkSafeId(k, "chart binding key");
        if (!isPlainObject(raw)) fail("E-TYPE", `Chart binding ${JSON.stringify(key)} must be a plain object.`);
        const query = checkSafeId(raw["query"], `charts.${key}.query`);
        const y = checkSafeId(raw["y"], `charts.${key}.y`);
        const x = raw["x"] !== undefined ? checkSafeId(raw["x"], `charts.${key}.x`) : undefined;
        const kind = raw["kind"];
        if (kind !== undefined && (typeof kind !== "string" || !CHART_KINDS.has(kind))) {
          fail("E-VALUE", `charts.${key}.kind must be "bar", "line", or "sparkline".`);
        }
        const measure = raw["measure"] !== undefined ? normalizeMeasureRule(raw["measure"], `charts.${key}.measure`) : undefined;
        const cTitle = checkOptStr(raw["title"], `charts.${key}.title`);
        const width = raw["width"] !== undefined ? checkIntInRange(raw["width"] as number, 60, 2000, `charts.${key}.width`) : undefined;
        const height = raw["height"] !== undefined ? checkIntInRange(raw["height"] as number, 24, 1000, `charts.${key}.height`) : undefined;
        const limit = raw["limit"] !== undefined ? checkIntInRange(raw["limit"] as number, 1, MAX_ROWS_HARD, `charts.${key}.limit`) : undefined;
        charts[key] = Object.freeze({
          id: key,
          query,
          y,
          ...(x !== undefined ? { x } : {}),
          ...(kind !== undefined ? { kind: kind as AudienceChartKind } : {}),
          ...(measure !== undefined ? { measure } : {}),
          ...(cTitle !== undefined ? { title: cTitle } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
      }
    }

    const measures: Record<string, AudienceMeasureRule> = {};
    if (spec.measures !== undefined) {
      if (!isPlainObject(spec.measures)) fail("E-TYPE", "view.measures must be a plain object.");
      for (const [k, raw] of Object.entries(spec.measures)) {
        const key = checkSafeId(k, "measure rule key");
        measures[key] = normalizeMeasureRule(raw, `measures.${key}`);
      }
    }

    const formats: Record<string, AudienceFormatSpec> = {};
    if (spec.formats !== undefined) {
      if (!isPlainObject(spec.formats)) fail("E-TYPE", "view.formats must be a plain object.");
      for (const [k, raw] of Object.entries(spec.formats)) {
        const key = checkSafeId(k, "format rule key");
        if (typeof raw !== "string") fail("E-TYPE", `formats.${key} must be a format string.`);
        formatAudienceValue(0, raw);
        formats[key] = raw;
      }
    }

    const provenance: Record<string, Partial<AudienceProvenanceEntry>> = {};
    if (spec.provenance !== undefined) {
      if (!isPlainObject(spec.provenance)) fail("E-TYPE", "view.provenance must be a plain object.");
      for (const [k, raw] of Object.entries(spec.provenance)) {
        const key = checkSafeId(k, "provenance key");
        if (!isPlainObject(raw)) fail("E-TYPE", `provenance.${key} must be a plain object.`);
        provenance[key] = Object.freeze({ ...raw }) as Partial<AudienceProvenanceEntry>;
      }
    }

    const referenced = new Set<string>();
    const scanText = (text: string, where: string): void => {
      TOKEN_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = TOKEN_RE.exec(text)) !== null) {
        const dir = parseDirective(m[1]!);
        let qId: string;
        if (dir.kind === "metric") {
          const metricBind = Object.prototype.hasOwnProperty.call(metrics, dir.target) ? metrics[dir.target] : undefined;
          if (metricBind) {
            qId = metricBind.query;
          } else {
            const split = splitTargetMetric(dir.target);
            if (!split.column) {
              fail("E-NAME", `Metric binding \`{{metric:${dir.target}}}\` in ${where} is unresolved; use \`{{metric:queryId.col}}\` or define \`metrics.${dir.target}\`.`);
            }
            qId = split.queryOrAlias;
          }
        } else if (dir.kind === "table") {
          qId = Object.prototype.hasOwnProperty.call(tables, dir.target) ? tables[dir.target]!.query : dir.target;
        } else {
          qId = Object.prototype.hasOwnProperty.call(charts, dir.target) ? charts[dir.target]!.query : dir.target;
        }
        if (allowedQueries && !allowedQueries.has(qId)) {
          fail("E-NAME", `Template binding \`{{${dir.raw}}}\` in ${where} references undeclared query ${JSON.stringify(qId)}.`);
        }
        referenced.add(qId);
      }
      // Reject stray unbalanced `{{` or `}}` that failed to match properly.
      const stripped = text.replace(TOKEN_RE, "");
      if (stripped.includes("{{") || stripped.includes("}}")) {
        fail("E-TYPE", `Malformed interpolation braces in ${where}.`);
      }
    };

    if (summary !== undefined) scanText(summary, "view.summary");

    const sections = spec.sections.map((sec, idx) => {
      if (!isPlainObject(sec)) fail("E-TYPE", `view.sections[${idx}] must be a plain object.`);
      const secId = sec.id !== undefined ? checkSafeId(sec.id, `view.sections[${idx}].id`) : undefined;
      const heading = checkOptStr(sec.heading, `view.sections[${idx}].heading`);
      if (typeof sec.body !== "string") fail("E-TYPE", `view.sections[${idx}].body must be a string.`);
      scanText(sec.body, `view.sections[${idx}]`);
      return Object.freeze({
        ...(secId !== undefined ? { id: secId } : {}),
        ...(heading !== undefined ? { heading } : {}),
        body: sec.body,
      });
    });

    for (const [k, m] of Object.entries(metrics)) {
      if (allowedQueries && !allowedQueries.has(m.query)) {
        fail("E-NAME", `metrics.${k} references undeclared query ${JSON.stringify(m.query)}.`);
      }
      referenced.add(m.query);
    }
    for (const [k, tbl] of Object.entries(tables)) {
      if (allowedQueries && !allowedQueries.has(tbl.query)) {
        fail("E-NAME", `tables.${k} references undeclared query ${JSON.stringify(tbl.query)}.`);
      }
      referenced.add(tbl.query);
    }
    for (const [k, ch] of Object.entries(charts)) {
      if (allowedQueries && !allowedQueries.has(ch.query)) {
        fail("E-NAME", `charts.${k} references undeclared query ${JSON.stringify(ch.query)}.`);
      }
      referenced.add(ch.query);
    }

    const viewObj: Record<PropertyKey, unknown> = {
      ...(id !== undefined ? { id } : {}),
      title,
      ...(subtitle !== undefined ? { subtitle } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(audience !== undefined ? { audience } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(summary !== undefined ? { summary } : {}),
      sections: Object.freeze(sections),
      ...(allowedQueries ? { queries: Object.freeze([...allowedQueries]) } : {}),
      metrics: Object.freeze(metrics),
      tables: Object.freeze(tables),
      charts: Object.freeze(charts),
      measures: Object.freeze(measures),
      formats: Object.freeze(formats),
      provenance: Object.freeze(provenance),
      referencedQueries: Object.freeze([...referenced]),
      [VIEW_BRAND]: true,
    };
    return Object.freeze(viewObj) as unknown as AudienceView;
  },
);

// ---- Dataset & Provenance Extraction ----

function isTableLike(v: unknown): v is Table<any> {
  return (
    v !== null &&
    typeof v === "object" &&
    Array.isArray((v as Table).columns) &&
    typeof (v as Table).numRows === "number" &&
    typeof (v as Table).col === "function"
  );
}

function normalizeRow(row: unknown): AudienceRow {
  if (!isPlainObject(row)) return {};
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(row)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = toSafeScalar(row[k]);
  }
  return out;
}

function rowsFromTable(table: Table<any>): readonly AudienceRow[] {
  if (typeof table.toSerializableRows === "function") {
    return (table.toSerializableRows({ bigintAsString: "unsafe" }) as readonly AudienceRow[]).map(normalizeRow);
  }
  if (typeof table.toObjects === "function") {
    return table.toObjects().map(normalizeRow);
  }
  return [...table.rows()].map(normalizeRow);
}

function inferColumns(rows: readonly AudienceRow[]): readonly { readonly name: string; readonly type?: string }[] {
  const seen = new Set<string>();
  const cols: { readonly name: string; readonly type?: string }[] = [];
  for (const row of rows.slice(0, 64)) {
    for (const key of Object.keys(row)) {
      if (FORBIDDEN_KEYS.has(key) || seen.has(key)) continue;
      seen.add(key);
      const sample = row[key];
      const type =
        typeof sample === "number"
          ? Number.isInteger(sample) ? "Int64" : "Float64"
          : typeof sample === "boolean"
            ? "Bool"
            : sample === null || sample === undefined
              ? undefined
              : "String";
      cols.push(type ? { name: key, type } : { name: key });
    }
  }
  return cols;
}

function isStaticSealBundleLike(v: unknown): v is StaticSealBundle {
  return isPlainObject(v) && v["bundleVersion"] === "1.0" && isPlainObject(v["manifest"]) && isPlainObject(v["datasets"]);
}

function extractManifestMap(manifest: SealManifest | SealManifestInput | undefined): ReadonlyMap<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!manifest || !isPlainObject(manifest) || !Array.isArray((manifest as { queries?: unknown }).queries)) return map;
  for (const q of (manifest as { queries: readonly unknown[] }).queries) {
    if (!isPlainObject(q)) continue;
    if (typeof q["alias"] === "string") map.set(q["alias"], q);
    if (typeof q["hash"] === "string") map.set(q["hash"], q);
  }
  return map;
}

interface ResolvedOutputsResult {
  readonly datasets: Map<string, ResolvedDataset>;
  readonly bundleHash?: string;
  readonly bundleVerified?: boolean;
  readonly manifestVersion?: string;
  readonly signature?: unknown;
  readonly signatureVerified?: boolean;
  readonly receiptVerified?: boolean;
  readonly receipt?: AudienceReceiptSummary;
}

function extractReceiptSummary(rawReceipt: unknown, verified: boolean): AudienceReceiptSummary | undefined {
  if (!isPlainObject(rawReceipt)) return undefined;
  const receiptHash = typeof rawReceipt["receiptHash"] === "string" && rawReceipt["receiptHash"].length > 0
    ? rawReceipt["receiptHash"]
    : undefined;
  if (!receiptHash) return undefined;
  const sig = isPlainObject(rawReceipt["signature"]) ? rawReceipt["signature"] : undefined;
  const algorithm =
    typeof rawReceipt["algorithm"] === "string" && rawReceipt["algorithm"].length > 0
      ? rawReceipt["algorithm"]
      : sig && typeof sig["alg"] === "string" && sig["alg"].length > 0
        ? sig["alg"]
        : "none";
  const signed = rawReceipt["signed"] === true || sig !== undefined || (algorithm !== "none" && algorithm !== "");
  const keyId =
    typeof rawReceipt["keyId"] === "string" && rawReceipt["keyId"].length > 0
      ? rawReceipt["keyId"]
      : sig && typeof sig["keyId"] === "string" && sig["keyId"].length > 0
        ? sig["keyId"]
        : undefined;
  const issuedAt =
    typeof rawReceipt["issuedAt"] === "string" && rawReceipt["issuedAt"].length > 0
      ? rawReceipt["issuedAt"]
      : undefined;
  return Object.freeze({
    receiptHash,
    algorithm,
    signed,
    verified,
    ...(keyId !== undefined ? { keyId } : {}),
    ...(issuedAt !== undefined ? { issuedAt } : {}),
  });
}

function normalizeEntryMeasures(raw: unknown): Readonly<Record<string, AudienceMeasureRule>> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, AudienceMeasureRule> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    try {
      out[k] = normalizeMeasureRule(v, `measures.${k}`);
      count++;
    } catch {
      // Ignore malformed ad-hoc measure entries in non-strict exploration contexts.
    }
  }
  return count > 0 ? Object.freeze(out) : undefined;
}

function validateVerificationOptions(options: RenderAudienceOptions, isAsync: boolean): void {
  if (options.verifyKey !== undefined && options.publicKey !== undefined) {
    fail("E-TYPE", "renderAudienceHtml() accepts either verifyKey (HMAC) or publicKey (Ed25519), not both.");
  }
  if (options.receiptHmacKey !== undefined && options.receiptPublicKey !== undefined) {
    fail("E-TYPE", "renderAudienceHtml() accepts either receiptHmacKey or receiptPublicKey, not both.");
  }
  if (options.requireSignature && options.verifyKey === undefined && options.publicKey === undefined) {
    fail("E-MANIFEST", "renderAudienceHtml({ requireSignature: true }) requires verifyKey or publicKey.");
  }
  if (!isAsync) {
    if (options.publicKey !== undefined) {
      fail("E-MANIFEST", "Ed25519 bundle signature verification requires renderAudienceHtmlAsync().");
    }
    if (options.receiptPublicKey !== undefined) {
      fail("E-MANIFEST", "Ed25519 receipt verification requires renderAudienceHtmlAsync().");
    }
  }
}

function verifyAttachedReceiptSync(receipt: unknown, options: RenderAudienceOptions): boolean {
  const res = verifyReceipt(receipt, {
    ...(options.receiptHmacKey !== undefined ? { key: options.receiptHmacKey } : {}),
    ...(options.requireReceiptSignature ? { requireSignature: true } : {}),
  });
  if (!res.ok) {
    fail("E-MANIFEST", `Attached receipt verification failed: ${res.errors.join("; ")}`);
  }
  return true;
}

async function verifyAttachedReceiptAsync(receipt: unknown, options: RenderAudienceOptions): Promise<boolean> {
  const res = await verifyReceiptAsync(receipt, {
    ...(options.receiptHmacKey !== undefined ? { key: options.receiptHmacKey } : {}),
    ...(options.receiptPublicKey !== undefined ? { publicKey: options.receiptPublicKey } : {}),
    ...(options.requireReceiptSignature ? { requireSignature: true } : {}),
  });
  if (!res.ok) {
    fail("E-MANIFEST", `Attached receipt verification failed: ${res.errors.join("; ")}`);
  }
  return true;
}

function parseOutputsInput(outputsOrBundle: AudienceOutputsInput): Record<string, unknown> {
  let raw: unknown = outputsOrBundle;
  if (typeof outputsOrBundle === "string") {
    try {
      raw = JSON.parse(outputsOrBundle);
    } catch {
      fail("E-MANIFEST", "Audience outputs JSON is malformed.");
    }
  }
  if (!isPlainObject(raw)) {
    fail("E-TYPE", "renderAudienceHtml() expects a StaticSealBundle, query output map, or JSON string.");
  }
  assertNoForbiddenKeys(raw, "outputsOrBundle");
  return raw;
}

function verifyStaticBundleIntegrity(
  raw: StaticSealBundle,
  options: RenderAudienceOptions,
): { readonly bundleHash?: string; readonly bundleVerified: boolean } {
  const manifest = raw.manifest as unknown as Record<string, unknown>;
  const rawDatasets = raw.datasets as unknown as Record<string, unknown>;
  const bundleHash = typeof raw.bundleHash === "string" ? raw.bundleHash : undefined;
  if (options.verifyBundle === false) {
    return { ...(bundleHash !== undefined ? { bundleHash } : {}), bundleVerified: false };
  }
  if (bundleHash === undefined || !HASH_RE.test(bundleHash)) {
    fail("E-MANIFEST", "Static seal bundle is missing a valid 64-character lowercase SHA-256 bundleHash.");
  }
  const expected = sha256Hex(`chdf-static-bundle-v1\n${canonicalJson({ manifest, datasets: rawDatasets })}`);
  if (!constantTimeEqualHex(bundleHash, expected)) {
    fail("E-MANIFEST", "Static seal bundle hash mismatch (tampered manifest or dataset payload).");
  }
  const requireSignedContent =
    options.verifyKey !== undefined || options.publicKey !== undefined || options.requireSignature === true;
  const queries = Array.isArray(manifest["queries"]) ? (manifest["queries"] as readonly unknown[]) : [];
  for (const qItem of queries) {
    if (!isPlainObject(qItem)) continue;
    const hash = typeof qItem["hash"] === "string" ? qItem["hash"] : "";
    const alias = typeof qItem["alias"] === "string" ? qItem["alias"] : hash;
    const ds = Object.prototype.hasOwnProperty.call(rawDatasets, hash) ? rawDatasets[hash] : undefined;
    if (ds !== undefined) {
      if (typeof qItem["contentHash"] === "string") {
        const actual = sha256Hex(`chdf-static-dataset-v1\n${canonicalJson(ds)}`);
        if (!constantTimeEqualHex(qItem["contentHash"], actual)) {
          fail("E-MANIFEST", `Static dataset contentHash mismatch for ${JSON.stringify(alias)} (tampered dataset payload).`);
        }
      } else if (requireSignedContent) {
        fail("E-MANIFEST", `Signed static manifest entry ${JSON.stringify(alias)} is missing contentHash.`);
      }
    }
  }
  return { bundleHash, bundleVerified: true };
}

function buildResolvedOutputsFromParsed(
  raw: Record<string, unknown>,
  options: RenderAudienceOptions,
  viewProvenance: Readonly<Record<string, Partial<AudienceProvenanceEntry>>>,
  bundleCheck: {
    readonly bundleHash?: string;
    readonly bundleVerified?: boolean;
    readonly signatureVerified?: boolean;
    readonly verifiedReceipts: ReadonlySet<unknown>;
  },
): ResolvedOutputsResult {
  const manifestMap = extractManifestMap(options.manifest);
  const datasets = new Map<string, ResolvedDataset>();

  const mergeProv = (id: string, base: Partial<AudienceProvenanceEntry>, mEntry?: Record<string, unknown>): AudienceProvenanceEntry => {
    const gov = mEntry && isPlainObject(mEntry["governance"]) ? mEntry["governance"] : undefined;
    const viewOv = Object.prototype.hasOwnProperty.call(viewProvenance, id) ? viewProvenance[id] : undefined;
    const optOv = options.provenance && Object.prototype.hasOwnProperty.call(options.provenance, id) ? options.provenance[id] : undefined;
    const ledger = optOv?.ledger ?? viewOv?.ledger ?? base.ledger ?? (gov && isPlainObject(gov["ledger"]) ? (gov["ledger"] as AudienceProvenanceEntry["ledger"]) : undefined);
    const causal = optOv?.causal ?? viewOv?.causal ?? base.causal ?? (gov && isPlainObject(gov["causal"]) ? (gov["causal"] as AudienceProvenanceEntry["causal"]) : undefined);
    const advisories = optOv?.advisories ?? viewOv?.advisories ?? base.advisories ?? (gov && Array.isArray(gov["advisories"]) ? (gov["advisories"] as AudienceProvenanceEntry["advisories"]) : undefined);
    const hash = optOv?.hash ?? viewOv?.hash ?? base.hash ?? (typeof mEntry?.["hash"] === "string" ? mEntry["hash"] : undefined);
    const planHash = optOv?.planHash ?? viewOv?.planHash ?? base.planHash ?? (typeof mEntry?.["planHash"] === "string" ? mEntry["planHash"] : undefined);
    const compilerVersion = optOv?.compilerVersion ?? viewOv?.compilerVersion ?? base.compilerVersion ?? (typeof mEntry?.["compilerVersion"] === "string" ? mEntry["compilerVersion"] : undefined);
    const sql = optOv?.sql ?? viewOv?.sql ?? base.sql ?? (typeof mEntry?.["sql"] === "string" ? mEntry["sql"] : undefined);
    const asOf = optOv?.asOf ?? viewOv?.asOf ?? base.asOf;
    const alias = optOv?.alias ?? viewOv?.alias ?? base.alias ?? (typeof mEntry?.["alias"] === "string" ? mEntry["alias"] : undefined);
    const approx = base.approximate ?? (Array.isArray(mEntry?.["approximate"]) ? (mEntry["approximate"] as readonly string[]) : undefined);
    return {
      queryId: optOv?.queryId ?? viewOv?.queryId ?? base.queryId ?? id,
      ...(alias !== undefined ? { alias } : {}),
      ...(hash !== undefined ? { hash } : {}),
      ...(planHash !== undefined ? { planHash } : {}),
      ...(compilerVersion !== undefined ? { compilerVersion } : {}),
      ...(sql !== undefined ? { sql } : {}),
      ...(asOf !== undefined ? { asOf } : {}),
      ...(ledger !== undefined ? { ledger } : {}),
      ...(causal !== undefined ? { causal } : {}),
      ...(advisories !== undefined ? { advisories } : {}),
      ...(base.columns !== undefined ? { columns: base.columns } : {}),
      ...(base.rowCount !== undefined ? { rowCount: base.rowCount } : {}),
      ...(base.complete !== undefined ? { complete: base.complete } : {}),
      ...(approx !== undefined ? { approximate: approx } : {}),
      ...(base.source !== undefined ? { source: base.source } : {}),
      ...(base.receiptVerified ? { receiptVerified: true } : {}),
      ...(base.receipt !== undefined ? { receipt: base.receipt } : {}),
    };
  };

  const topReceiptVerified = raw["receipt"] !== undefined && bundleCheck.verifiedReceipts.has(raw["receipt"]);
  const topReceiptSummary = raw["receipt"] !== undefined ? extractReceiptSummary(raw["receipt"], topReceiptVerified) : undefined;

  if (isStaticSealBundleLike(raw)) {
    const manifest = raw.manifest as unknown as Record<string, unknown>;
    const rawDatasets = raw.datasets as unknown as Record<string, unknown>;
    const queries = Array.isArray(manifest["queries"]) ? (manifest["queries"] as readonly unknown[]) : [];
    for (const qItem of queries) {
      if (!isPlainObject(qItem)) continue;
      const hash = typeof qItem["hash"] === "string" ? qItem["hash"] : "";
      const alias = typeof qItem["alias"] === "string" ? qItem["alias"] : hash;
      const cols = Array.isArray(qItem["columns"])
        ? (qItem["columns"] as readonly unknown[])
            .filter(isPlainObject)
            .map((c) => ({ name: String(c["name"] ?? ""), ...(typeof c["type"] === "string" ? { type: c["type"] } : {}) }))
        : [];
      const ds = Object.prototype.hasOwnProperty.call(rawDatasets, hash) ? rawDatasets[hash] : undefined;
      let rows: readonly AudienceRow[] = [];
      if (isPlainObject(ds)) {
        if (ds["format"] === "json" && Array.isArray(ds["rows"])) {
          rows = ds["rows"].map(normalizeRow);
        } else if (ds["format"] === "arrow" && typeof ds["data"] === "string") {
          const arrow = getArrowCodec();
          if (!arrow) {
            fail("E-CAPABILITY", `Static bundle query ${JSON.stringify(alias)} uses Arrow IPC, but @chdf/chdf/arrow is not loaded.`);
          }
          const meta: ResultMeta = {
            queryId: hash,
            planHash: String(qItem["planHash"] ?? hash),
            complete: true,
            order: "arbitrary",
            approximate: [],
            cache: "none",
            advice: [],
            ledger: { laws: [], entries: [] },
          };
          rows = rowsFromTable(arrow.decode(decodeBase64Strict(ds["data"]), meta));
        }
      }
      const finalCols = cols.length > 0 ? cols : inferColumns(rows);
      const prov = mergeProv(
        alias,
        {
          queryId: hash || alias,
          alias,
          asOf: typeof manifest["generatedAt"] === "string" ? manifest["generatedAt"] : undefined,
          columns: finalCols,
          rowCount: rows.length,
          complete: true,
          source: "static-bundle",
          ...(topReceiptVerified ? { receiptVerified: true } : {}),
          ...(topReceiptSummary !== undefined ? { receipt: topReceiptSummary } : {}),
        },
        qItem,
      );
      const entry: ResolvedDataset = { id: alias, rows, columns: finalCols, provenance: prov };
      datasets.set(alias, entry);
      if (hash) datasets.set(hash, entry);
    }
    const sigVerified = bundleCheck.signatureVerified === true;
    return {
      datasets,
      ...(bundleCheck.bundleHash !== undefined ? { bundleHash: bundleCheck.bundleHash, bundleVerified: bundleCheck.bundleVerified === true } : {}),
      manifestVersion: typeof manifest["sealVersion"] === "string" ? manifest["sealVersion"] : undefined,
      ...(sigVerified && raw.signature !== undefined ? { signature: raw.signature, signatureVerified: true } : {}),
      ...(!sigVerified && raw.signature !== undefined ? { signatureVerified: false } : {}),
      ...(topReceiptVerified ? { receiptVerified: true } : {}),
      ...(topReceiptSummary !== undefined ? { receipt: topReceiptSummary } : {}),
    };
  }

  for (const [id, val] of Object.entries(raw)) {
    if (FORBIDDEN_KEYS.has(id) || id === "receipt") continue;
    const mEntry = manifestMap.get(id);
    if (isTableLike(val)) {
      const rows = rowsFromTable(val);
      const cols = val.columns.map((c) => ({ name: c.name, ...(c.typeText ? { type: c.typeText } : {}) }));
      const meta = val.meta;
      const prov = mergeProv(
        id,
        {
          queryId: meta?.queryId ?? id,
          alias: id,
          ...(meta?.planHash ? { planHash: meta.planHash } : {}),
          ...(meta?.asOf ? { asOf: meta.asOf } : {}),
          ...(meta?.ledger ? { ledger: meta.ledger } : {}),
          ...(meta?.approximate ? { approximate: meta.approximate } : {}),
          ...(meta?.complete !== undefined ? { complete: meta.complete } : {}),
          columns: cols,
          rowCount: rows.length,
          source: "table",
          ...(topReceiptVerified ? { receiptVerified: true } : {}),
          ...(topReceiptSummary !== undefined ? { receipt: topReceiptSummary } : {}),
        },
        mEntry,
      );
      datasets.set(id, { id, rows, columns: cols, provenance: prov });
    } else if (Array.isArray(val)) {
      const rows = val.map(normalizeRow);
      const cols = inferColumns(rows);
      const prov = mergeProv(
        id,
        {
          queryId: id,
          alias: id,
          columns: cols,
          rowCount: rows.length,
          source: "rows",
          ...(topReceiptVerified ? { receiptVerified: true } : {}),
          ...(topReceiptSummary !== undefined ? { receipt: topReceiptSummary } : {}),
        },
        mEntry,
      );
      datasets.set(id, { id, rows, columns: cols, provenance: prov });
    } else if (isPlainObject(val) && Array.isArray(val["rows"])) {
      const rows = (val["rows"] as readonly unknown[]).map(normalizeRow);
      const rawCols = Array.isArray(val["columns"])
        ? (val["columns"] as readonly unknown[])
            .filter(isPlainObject)
            .map((c) => ({ name: String(c["name"] ?? ""), ...(typeof c["type"] === "string" ? { type: c["type"] } : {}) }))
        : inferColumns(rows);
      const meta = isPlainObject(val["meta"]) ? (val["meta"] as Partial<ResultMeta>) : undefined;
      const inlineProv = isPlainObject(val["provenance"]) ? (val["provenance"] as Partial<AudienceProvenanceEntry>) : undefined;
      const entryMeasures = normalizeEntryMeasures(val["measures"] ?? val["measureMeta"]);
      const ownReceiptVerified = val["receipt"] !== undefined && bundleCheck.verifiedReceipts.has(val["receipt"]);
      const entryReceiptVerified = ownReceiptVerified || topReceiptVerified;
      const entryReceiptSummary =
        val["receipt"] !== undefined
          ? extractReceiptSummary(val["receipt"], ownReceiptVerified)
          : topReceiptSummary;
      const prov = mergeProv(
        id,
        {
          queryId: inlineProv?.queryId ?? meta?.queryId ?? id,
          alias: inlineProv?.alias ?? id,
          ...(inlineProv?.hash ? { hash: inlineProv.hash } : {}),
          ...(inlineProv?.planHash ?? meta?.planHash ? { planHash: inlineProv?.planHash ?? meta?.planHash } : {}),
          ...(inlineProv?.compilerVersion ? { compilerVersion: inlineProv.compilerVersion } : {}),
          ...(typeof val["sql"] === "string" ? { sql: val["sql"] } : inlineProv?.sql ? { sql: inlineProv.sql } : {}),
          ...(typeof val["asOf"] === "string" ? { asOf: val["asOf"] } : inlineProv?.asOf ?? meta?.asOf ? { asOf: inlineProv?.asOf ?? meta?.asOf } : {}),
          ...(inlineProv?.ledger ?? meta?.ledger ? { ledger: inlineProv?.ledger ?? meta?.ledger } : {}),
          ...(inlineProv?.causal ? { causal: inlineProv.causal } : {}),
          ...(inlineProv?.advisories ? { advisories: inlineProv.advisories } : {}),
          ...(meta?.complete !== undefined ? { complete: meta.complete } : {}),
          ...(meta?.approximate ? { approximate: meta.approximate } : {}),
          columns: rawCols,
          rowCount: rows.length,
          source: inlineProv?.source ?? "query-output",
          ...(entryReceiptVerified ? { receiptVerified: true } : {}),
          ...(entryReceiptSummary !== undefined ? { receipt: entryReceiptSummary } : {}),
        },
        mEntry,
      );
      datasets.set(id, { id, rows, columns: rawCols, provenance: prov, ...(entryMeasures ? { measures: entryMeasures } : {}) });
    } else if (options.strict !== false) {
      fail("E-TYPE", `Query output ${JSON.stringify(id)} must be a Table, row array, or { rows, provenance? } object.`);
    }
  }
  return {
    datasets,
    ...(topReceiptVerified || bundleCheck.verifiedReceipts.size > 0 ? { receiptVerified: true } : {}),
    ...(topReceiptSummary !== undefined ? { receipt: topReceiptSummary } : {}),
  };
}

function collectAttachedReceipts(raw: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  if (raw["receipt"] !== undefined) out.push(raw["receipt"]);
  if (!isStaticSealBundleLike(raw)) {
    for (const [id, val] of Object.entries(raw)) {
      if (FORBIDDEN_KEYS.has(id) || id === "receipt") continue;
      if (isPlainObject(val) && val["receipt"] !== undefined) {
        out.push(val["receipt"]);
      }
    }
  }
  return out;
}

function resolveOutputs(
  outputsOrBundle: AudienceOutputsInput,
  options: RenderAudienceOptions,
  viewProvenance: Readonly<Record<string, Partial<AudienceProvenanceEntry>>>,
): ResolvedOutputsResult {
  validateVerificationOptions(options, false);
  const raw = parseOutputsInput(outputsOrBundle);
  const wantsReceiptCheck =
    options.receiptHmacKey !== undefined || options.receiptPublicKey !== undefined || options.requireReceiptSignature === true;
  const verifiedReceipts = new Set<unknown>();
  if (wantsReceiptCheck) {
    const receipts = collectAttachedReceipts(raw);
    if (options.requireReceiptSignature && receipts.length === 0) {
      fail("E-MANIFEST", "renderAudienceHtml({ requireReceiptSignature: true }) requires an attached receipt.");
    }
    for (const r of receipts) {
      verifyAttachedReceiptSync(r, options);
      verifiedReceipts.add(r);
    }
  }

  if (isStaticSealBundleLike(raw)) {
    const integrity = verifyStaticBundleIntegrity(raw, options);
    let signatureVerified = false;
    const needsSig = options.verifyKey !== undefined || options.requireSignature === true;
    if (needsSig) {
      if (raw.signature === undefined) {
        fail("E-MANIFEST", "Static seal bundle is missing required signature.");
      }
      const ok = verifyManifestSignature(
        raw.manifest as unknown as SealManifestInput,
        raw.signature as ManifestSignature | string,
        {
          key: options.verifyKey!,
          ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
        },
      );
      if (!ok) {
        fail("E-MANIFEST", "Static seal bundle signature verification failed.");
      }
      signatureVerified = true;
    }
    return buildResolvedOutputsFromParsed(raw, options, viewProvenance, {
      ...integrity,
      signatureVerified,
      verifiedReceipts,
    });
  }

  if (options.requireSignature === true) {
    fail("E-MANIFEST", "renderAudienceHtml({ requireSignature: true }) requires a signed StaticSealBundle.");
  }
  return buildResolvedOutputsFromParsed(raw, options, viewProvenance, { verifiedReceipts });
}

async function resolveOutputsAsync(
  outputsOrBundle: AudienceOutputsInput,
  options: RenderAudienceOptions,
  viewProvenance: Readonly<Record<string, Partial<AudienceProvenanceEntry>>>,
): Promise<ResolvedOutputsResult> {
  validateVerificationOptions(options, true);
  const raw = parseOutputsInput(outputsOrBundle);
  const wantsReceiptCheck =
    options.receiptHmacKey !== undefined || options.receiptPublicKey !== undefined || options.requireReceiptSignature === true;
  const verifiedReceipts = new Set<unknown>();
  if (wantsReceiptCheck) {
    const receipts = collectAttachedReceipts(raw);
    if (options.requireReceiptSignature && receipts.length === 0) {
      fail("E-MANIFEST", "renderAudienceHtmlAsync({ requireReceiptSignature: true }) requires an attached receipt.");
    }
    for (const r of receipts) {
      await verifyAttachedReceiptAsync(r, options);
      verifiedReceipts.add(r);
    }
  }

  if (isStaticSealBundleLike(raw)) {
    const integrity = verifyStaticBundleIntegrity(raw, options);
    let signatureVerified = false;
    const needsSig = options.verifyKey !== undefined || options.publicKey !== undefined || options.requireSignature === true;
    if (needsSig) {
      if (raw.signature === undefined) {
        fail("E-MANIFEST", "Static seal bundle is missing required signature.");
      }
      const verifyOpts =
        options.publicKey !== undefined
          ? {
              publicKey: options.publicKey,
              ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
            }
          : {
              key: options.verifyKey!,
              ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
            };
      const ok = await verifyManifestSignatureAsync(
        raw.manifest as unknown as SealManifestInput,
        raw.signature as ManifestSignature | string,
        verifyOpts,
      );
      if (!ok) {
        fail("E-MANIFEST", "Static seal bundle signature verification failed.");
      }
      signatureVerified = true;
    }
    return buildResolvedOutputsFromParsed(raw, options, viewProvenance, {
      ...integrity,
      signatureVerified,
      verifiedReceipts,
    });
  }

  if (options.requireSignature === true) {
    fail("E-MANIFEST", "renderAudienceHtmlAsync({ requireSignature: true }) requires a signed StaticSealBundle.");
  }
  return buildResolvedOutputsFromParsed(raw, options, viewProvenance, { verifiedReceipts });
}

// ---- Inline SVG Chart Rendering (Measure.kind-safe, Zero External URLs) ----

function isNumericColumn(rows: readonly AudienceRow[], col: string): boolean {
  let sawValue = false;
  for (const r of rows.slice(0, 64)) {
    const v = r[col];
    if (v === null || v === undefined) continue;
    sawValue = true;
    if (toFiniteNumber(v) === null) return false;
  }
  return sawValue;
}

function measureBadgeText(kind: AudienceMeasureKind | undefined): string {
  switch (kind) {
    case "ratio": return "ratio · non-summable";
    case "snapshot": return "snapshot · level";
    case "nonAdditive": return "non-additive";
    case "additive": return "additive";
    default: return "";
  }
}

function renderChartSvg(spec: {
  readonly rows: readonly AudienceRow[];
  readonly xCol?: string;
  readonly yCol: string;
  readonly kind: AudienceChartKind;
  readonly width: number;
  readonly height: number;
  readonly title: string;
  readonly measureKind?: AudienceMeasureKind;
}): string {
  const { rows, xCol, yCol, kind, width, height, title, measureKind } = spec;
  const pts: { readonly label: string; readonly value: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const v = toFiniteNumber(r[yCol]);
    if (v === null) continue;
    const label = xCol ? String(toSafeScalar(r[xCol]) ?? i + 1) : String(i + 1);
    pts.push({ label, value: v });
  }
  const roleNote =
    measureKind === "ratio"
      ? "Ratio measure (never summed across bins)"
      : measureKind === "snapshot"
        ? "Snapshot level (never summed across time)"
        : measureKind === "nonAdditive"
          ? "Non-additive measure (never summed or stacked)"
          : "";
  const aria = escHtml(roleNote ? `${title} — ${roleNote}` : title);
  const kindAttr = measureKind ? ` data-measure-kind="${escHtml(measureKind)}"` : "";

  if (pts.length === 0) {
    return `<svg class="chdf-chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${aria}"${kindAttr}><title>${aria}</title><line x1="16" y1="${(height / 2).toFixed(1)}" x2="${(width - 16).toFixed(1)}" y2="${(height / 2).toFixed(1)}" stroke="#cbd5e1" stroke-dasharray="3 3"/><text x="${(width / 2).toFixed(1)}" y="${(height / 2 - 8).toFixed(1)}" text-anchor="middle" fill="#64748b" font-size="11">No numeric data</text></svg>`;
  }

  const values = pts.map((p) => p.value);
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);

  if (kind === "sparkline") {
    const pad = 4;
    const span = rawMax - rawMin || 1;
    const coords = pts.map((p, i) => {
      const x = pts.length === 1 ? width / 2 : pad + (i / (pts.length - 1)) * (width - pad * 2);
      const y = height - pad - ((p.value - rawMin) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const last = coords[coords.length - 1]!.split(",");
    return `<svg class="chdf-sparkline" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${aria}"${kindAttr}><title>${aria}</title><polyline fill="none" stroke="#334155" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="${coords.join(" ")}"/><circle cx="${last[0]}" cy="${last[1]}" r="2.3" fill="#0f172a"/></svg>`;
  }

  const padL = 52;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const innerW = Math.max(20, width - padL - padR);
  const innerH = Math.max(20, height - padT - padB);
  const minVal = kind === "bar" ? Math.min(0, rawMin) : rawMin;
  const maxVal = kind === "bar" ? Math.max(0, rawMax) : rawMax;
  const span = maxVal - minVal || 1;
  const yOf = (v: number): number => padT + (1 - (v - minVal) / span) * innerH;
  const fmtTick = (v: number): string => (Math.abs(v) >= 1000 ? formatAudienceValue(v, "compact") : Number.isInteger(v) ? String(v) : v.toFixed(2));
  const zeroY = yOf(0);
  const showMid = Math.abs(maxVal - minVal) > 0;
  const grid = [
    `<line x1="${padL}" y1="${padT.toFixed(1)}" x2="${(width - padR).toFixed(1)}" y2="${padT.toFixed(1)}" stroke="#e2e8f0" stroke-width="1"/>`,
    `<text x="${padL - 6}" y="${(padT + 4).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="10" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${escHtml(fmtTick(maxVal))}</text>`,
    `<line x1="${padL}" y1="${(padT + innerH).toFixed(1)}" x2="${(width - padR).toFixed(1)}" y2="${(padT + innerH).toFixed(1)}" stroke="#cbd5e1" stroke-width="1"/>`,
    `<text x="${padL - 6}" y="${(padT + innerH + 3).toFixed(1)}" text-anchor="end" fill="#64748b" font-size="10" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${escHtml(fmtTick(minVal))}</text>`,
    ...(showMid
      ? [
          `<line x1="${padL}" y1="${(padT + innerH / 2).toFixed(1)}" x2="${(width - padR).toFixed(1)}" y2="${(padT + innerH / 2).toFixed(1)}" stroke="#f1f5f9" stroke-width="1"/>`,
        ]
      : []),
  ];

  const maxLabels = Math.min(pts.length, Math.max(2, Math.floor(innerW / 68)));
  const step = Math.max(1, Math.ceil(pts.length / maxLabels));
  const xLabels: string[] = [];

  if (kind === "bar") {
    const slotW = innerW / pts.length;
    const barW = Math.max(2, Math.min(42, slotW * 0.68));
    const fill = measureKind === "nonAdditive" ? "#0f766e" : measureKind === "ratio" ? "#475569" : "#334155";
    const bars = pts.map((p, i) => {
      const cx = padL + i * slotW + slotW / 2;
      const x = cx - barW / 2;
      const yTop = Math.min(yOf(p.value), zeroY);
      const yBot = Math.max(yOf(p.value), zeroY);
      const h = Math.max(1, yBot - yTop);
      if (i % step === 0 || i === pts.length - 1) {
        const short = p.label.length > 12 ? `${p.label.slice(0, 11)}…` : p.label;
        xLabels.push(`<text x="${cx.toFixed(1)}" y="${(height - 12).toFixed(1)}" text-anchor="middle" fill="#64748b" font-size="10">${escHtml(short)}</text>`);
      }
      return `<rect x="${x.toFixed(1)}" y="${yTop.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fill}"><title>${escHtml(p.label)}: ${escHtml(fmtTick(p.value))}</title></rect>`;
    });
    const baseline =
      minVal < 0 && maxVal > 0
        ? `<line x1="${padL}" y1="${zeroY.toFixed(1)}" x2="${(width - padR).toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="#64748b" stroke-width="1"/>`
        : "";
    return `<svg class="chdf-chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${aria}"${kindAttr}><title>${aria}</title>${grid.join("")}${bars.join("")}${baseline}${xLabels.join("")}</svg>`;
  }

  const coords = pts.map((p, i) => {
    const x = pts.length === 1 ? padL + innerW / 2 : padL + (i / (pts.length - 1)) * innerW;
    const y = yOf(p.value);
    if (i % step === 0 || i === pts.length - 1) {
      const short = p.label.length > 12 ? `${p.label.slice(0, 11)}…` : p.label;
      xLabels.push(`<text x="${x.toFixed(1)}" y="${(height - 12).toFixed(1)}" text-anchor="middle" fill="#64748b" font-size="10">${escHtml(short)}</text>`);
    }
    return { x, y, p };
  });
  const stroke = measureKind === "snapshot" || measureKind === "ratio" ? "#0f766e" : "#334155";
  const poly = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const dots = coords
    .map((c) => `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="2.6" fill="${stroke}"><title>${escHtml(c.p.label)}: ${escHtml(fmtTick(c.p.value))}</title></circle>`)
    .join("");
  return `<svg class="chdf-chart" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${aria}"${kindAttr}><title>${aria}</title>${grid.join("")}<polyline fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" points="${poly}"/>${dots}${xLabels.join("")}</svg>`;
}

// ---- Safe Markdown/Prose Formatting (Escape-First, Zero Raw HTML) ----

function renderInlineMarkdown(text: string): string {
  // Always escape HTML first so no raw tags or attributes can ever pass through.
  const escaped = escHtml(text);
  const applyEmphasis = (seg: string): string =>
    seg
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, "$1<em>$2</em>");
  // Protect backtick code spans before emphasis so `*` inside code is never altered.
  const parts: string[] = [];
  let last = 0;
  const codeRe = /`([^`]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(escaped)) !== null) {
    if (m.index > last) parts.push(applyEmphasis(escaped.slice(last, m.index)));
    parts.push(`<code>${m[1]!}</code>`);
    last = m.index + m[0].length;
  }
  if (last < escaped.length) parts.push(applyEmphasis(escaped.slice(last)));
  return parts.join("");
}

function renderProseBlock(
  text: string,
  resolveSlot: (dir: ParsedDirective) => { readonly html: string; readonly block: boolean },
): string {
  const safeText = text.replace(/\0/g, "");
  const slots: { readonly html: string; readonly block: boolean }[] = [];
  const replaced = safeText.replace(TOKEN_RE, (_m, inner: string) => {
    const dir = parseDirective(inner);
    const resolved = resolveSlot(dir);
    const idx = slots.length;
    slots.push(resolved);
    return `\0SLOT_${idx}\0`;
  });

  const expandSlots = (line: string): string => {
    const parts = line.split(/\0SLOT_(\d+)\0/);
    let out = "";
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) out += renderInlineMarkdown(parts[i]!);
      else out += slots[Number(parts[i]!)]!.html;
    }
    return out;
  };

  const lines = replaced.split(/\r?\n/);
  const htmlParts: string[] = [];
  let para: string[] = [];
  let listItems: string[] = [];

  const flushPara = (): void => {
    if (!para.length) return;
    const joined = para.join(" ");
    const onlySlot = /^\0SLOT_(\d+)\0$/.exec(joined.trim());
    if (onlySlot && slots[Number(onlySlot[1]!)]!.block) {
      htmlParts.push(slots[Number(onlySlot[1]!)]!.html);
    } else {
      htmlParts.push(`<p>${expandSlots(joined)}</p>`);
    }
    para = [];
  };
  const flushList = (): void => {
    if (!listItems.length) return;
    htmlParts.push(`<ul>${listItems.map((it) => `<li>${expandSlots(it)}</li>`).join("")}</ul>`);
    listItems = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushPara();
      flushList();
      continue;
    }
    const onlySlot = /^\0SLOT_(\d+)\0$/.exec(line);
    if (onlySlot && slots[Number(onlySlot[1]!)]!.block) {
      flushPara();
      flushList();
      htmlParts.push(slots[Number(onlySlot[1]!)]!.html);
      continue;
    }
    const hMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (hMatch) {
      flushPara();
      flushList();
      const lvl = Math.min(4, hMatch[1]!.length + 1);
      htmlParts.push(`<h${lvl}>${expandSlots(hMatch[2]!)}</h${lvl}>`);
      continue;
    }
    const bqMatch = /^>\s+(.*)$/.exec(line);
    if (bqMatch) {
      flushPara();
      flushList();
      htmlParts.push(`<blockquote>${expandSlots(bqMatch[1]!)}</blockquote>`);
      continue;
    }
    const liMatch = /^[-*]\s+(.*)$/.exec(line);
    if (liMatch) {
      flushPara();
      listItems.push(liMatch[1]!);
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return htmlParts.join("\n");
}

// ---- Provenance HTML Report Renderer ----

const REPORT_CSS = `:root{--bg:#fafaf8;--surface:#fff;--fg:#1f2328;--muted:#57606a;--line:#d8dee4;--accent:#334155;--chip:#f1f5f9;--ok:#0f766e;--warn:#b45309;--err:#b91c1c}
@media(prefers-color-scheme:dark){:root{--bg:#0f1419;--surface:#161b22;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--accent:#94a3b8;--chip:#21262d;--ok:#2dd4bf;--warn:#fbbf24;--err:#f87171}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.62 Georgia,Cambria,"Times New Roman",serif}
.page{max-width:960px;margin:0 auto;padding:32px 24px 72px}
header.report-head{border-bottom:2px solid var(--fg);padding-bottom:18px;margin-bottom:24px}
header.report-head h1{margin:0 0 6px;font-size:28px;line-height:1.2;letter-spacing:-0.02em}
.subtitle{margin:0 0 10px;color:var(--muted);font-size:15px}
.meta-row{display:flex;flex-wrap:wrap;gap:8px 16px;font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
.badge{display:inline-block;padding:1px 6px;border:1px solid var(--line);border-radius:3px;background:var(--chip);font:600 10.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);vertical-align:middle}
.badge-ok{color:var(--ok);border-color:var(--ok)}
.badge-warn{color:var(--warn);border-color:var(--warn)}
.badge-err{color:var(--err);border-color:var(--err)}
.summary{background:var(--surface);border-left:3px solid var(--accent);padding:14px 18px;margin:0 0 26px}
section.report-section{margin:0 0 28px}
section.report-section h2{font-size:20px;margin:0 0 10px;border-bottom:1px solid var(--line);padding-bottom:4px}
section.report-section h3{font-size:16px;margin:16px 0 8px}
p{margin:0 0 12px}
ul{margin:0 0 12px;padding-left:20px}
blockquote{margin:12px 0;padding:8px 14px;border-left:2px solid var(--line);color:var(--muted)}
code{font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--chip);padding:1px 4px;border-radius:3px}
.metric-ref{display:inline-flex;align-items:baseline;gap:4px;border:0;border-bottom:1px dotted var(--ok);background:var(--chip);color:var(--fg);padding:0 5px;border-radius:3px;font:600 14px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer;text-decoration:none}
.metric-ref:hover,.metric-ref:focus-visible{background:var(--line);outline:none}
.metric-ref .prov-dot{color:var(--ok);font-size:10px}
.fig-card{margin:14px 0 18px;background:var(--surface);border:1px solid var(--line);padding:12px 14px}
.fig-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:8px;font:600 12.5px/1.3 ui-sans-serif,system-ui,sans-serif}
.fig-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.prov-btn{border:1px solid var(--line);border-radius:3px;background:var(--bg);color:var(--muted);padding:2px 8px;font:600 11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;cursor:pointer;text-decoration:none}
.prov-btn:hover,.prov-btn:focus-visible{border-color:var(--accent);color:var(--fg)}
.table-scroll{overflow-x:auto}
table.grid{width:100%;border-collapse:collapse;font:12.5px/1.4 ui-sans-serif,system-ui,sans-serif}
table.grid th,table.grid td{padding:6px 10px;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
table.grid th{color:var(--muted);font-weight:600;background:var(--bg)}
table.grid .num{text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
.missing-ref{display:inline-block;padding:0 5px;border:1px dashed var(--err);color:var(--err);font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
.prov-section{margin-top:40px;border-top:2px solid var(--line);padding-top:16px}
.prov-section h2{font:600 15px/1.3 ui-sans-serif,system-ui,sans-serif;margin:0 0 10px}
details.prov-item{background:var(--surface);border:1px solid var(--line);margin-bottom:8px;padding:8px 12px}
details.prov-item summary{cursor:pointer;font:600 12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;list-style:none}
details.prov-item summary::-webkit-details-marker{display:none}
dl.prov-dl{display:grid;grid-template-columns:150px minmax(0,1fr);gap:4px 12px;margin:10px 0 0;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
dl.prov-dl dt{color:var(--muted)}
dl.prov-dl dd{margin:0;word-break:break-word}
pre.prov-sql{margin:8px 0 0;padding:8px 10px;background:var(--bg);border:1px solid var(--line);overflow-x:auto;font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap}
aside#chdf-prov-drawer{position:fixed;top:0;right:0;width:min(420px,95vw);height:100vh;background:var(--surface);border-left:1px solid var(--line);padding:18px;overflow-y:auto;z-index:20;box-shadow:-8px 0 24px rgba(15,23,42,0.12)}
aside#chdf-prov-drawer[hidden]{display:none}
.drawer-head{display:flex;justify-content:space-between;align-items:center;gap:8px;border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:12px;font:600 13px/1.3 ui-sans-serif,system-ui,sans-serif}
.chdf-chart{max-width:100%;height:auto;display:block}
.chdf-sparkline{vertical-align:middle}
footer.report-foot{margin-top:28px;color:var(--muted);font:11.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;border-top:1px solid var(--line);padding-top:10px}`;

const DRAWER_SCRIPT = `(function(){
  var dataEl=document.getElementById("chdf-provenance");
  var drawer=document.getElementById("chdf-prov-drawer");
  var body=document.getElementById("chdf-prov-drawer-body");
  var closeBtn=document.getElementById("chdf-prov-close");
  if(!dataEl||!drawer||!body)return;
  var prov;
  var lastTrigger=null;
  try{prov=JSON.parse(dataEl.textContent||"{}");}catch{return;}
  function clear(el){while(el.firstChild)el.removeChild(el.firstChild);}
  function row(dl,label,val){
    if(val===undefined||val===null||val==="")return;
    var dt=document.createElement("dt");dt.textContent=label;dl.appendChild(dt);
    var dd=document.createElement("dd");dd.textContent=typeof val==="string"?val:JSON.stringify(val);dl.appendChild(dd);
  }
  function closeDrawer(){
    drawer.hidden=true;
    if(lastTrigger&&typeof lastTrigger.focus==="function")lastTrigger.focus();
    lastTrigger=null;
  }
  function openProv(id,trigger){
    lastTrigger=trigger||null;
    var b=(prov.bindings&&prov.bindings[id])||null;
    var q=b&&prov.queries?prov.queries[b.query]:null;
    clear(body);
    var dl=document.createElement("dl");dl.className="prov-dl";
    if(b){
      row(dl,"binding",b.id);
      row(dl,"kind",b.kind);
      row(dl,"source",b.source);
      if(b.column)row(dl,"column",b.column);
      if(b.row!==undefined)row(dl,"row",String(b.row));
      if(b.measureKind)row(dl,"measure.kind",b.measureKind);
      if(b.formatted)row(dl,"value",b.formatted);
    }
    if(q){
      row(dl,"queryId",q.queryId);
      row(dl,"alias",q.alias);
      row(dl,"hash",q.hash);
      row(dl,"planHash",q.planHash);
      row(dl,"compilerVersion",q.compilerVersion);
      row(dl,"asOf",q.asOf);
      row(dl,"rows",q.rowCount!==undefined?String(q.rowCount):undefined);
      if(q.causal)row(dl,"causal",q.causal.ok?"ok":"violations ("+(q.causal.violations?q.causal.violations.length:0)+")");
      if(q.ledger)row(dl,"ledger",(q.ledger.laws?q.ledger.laws.length:0)+" law(s), "+(q.ledger.entries?q.ledger.entries.length:0)+" entry(s)");
      if(q.receipt){
        var qr=q.receipt;
        row(dl,"receipt",(qr.verified?"verified":qr.signed?"signed (unverified)":"attached")+" ("+qr.algorithm+")");
        row(dl,"receiptHash",qr.receiptHash);
        if(qr.keyId)row(dl,"keyId",qr.keyId);
        if(qr.issuedAt)row(dl,"issuedAt",qr.issuedAt);
      }else if(q.receiptVerified){
        row(dl,"receipt","verified");
      }
    }
    if(prov.receipt&&!(q&&q.receipt)){
      var pr=prov.receipt;
      row(dl,"receipt",(pr.verified?"verified":pr.signed?"signed (unverified)":"attached")+" ("+pr.algorithm+")");
      row(dl,"receiptHash",pr.receiptHash);
      if(pr.keyId)row(dl,"keyId",pr.keyId);
      if(pr.issuedAt)row(dl,"issuedAt",pr.issuedAt);
    }
    if(prov.bundleHash)row(dl,"bundleHash",prov.bundleHash+(prov.bundleVerified?" (verified)":""));
    if(prov.signatureVerified===true)row(dl,"signature","verified");
    body.appendChild(dl);
    if(q&&q.sql){
      var pre=document.createElement("pre");pre.className="prov-sql";pre.textContent=q.sql;body.appendChild(pre);
    }
    drawer.hidden=false;
    if(closeBtn&&typeof closeBtn.focus==="function")closeBtn.focus();
  }
  document.addEventListener("click",function(ev){
    var target=ev.target;
    while(target&&target!==document){
      if(target.getAttribute&&target.getAttribute("data-prov-id")){
        ev.preventDefault();
        openProv(target.getAttribute("data-prov-id"),target);
        return;
      }
      target=target.parentNode;
    }
  });
  document.addEventListener("keydown",function(ev){
    if(ev.key==="Escape"&&!drawer.hidden){
      ev.preventDefault();
      closeDrawer();
    }
  });
  if(closeBtn)closeBtn.addEventListener("click",closeDrawer);
})();`;

function formatLedgerSummary(ledger: AudienceProvenanceEntry["ledger"]): string | undefined {
  if (!ledger) return undefined;
  const laws = Array.isArray(ledger.laws) ? ledger.laws.length : 0;
  const entries = Array.isArray(ledger.entries) ? ledger.entries.length : 0;
  return `${laws} law(s), ${entries} entry(ies)`;
}

function formatCausalSummary(causal: AudienceProvenanceEntry["causal"]): { readonly text: string; readonly cls: string } | undefined {
  if (!causal) return undefined;
  if (causal.ok) return { text: "verified causal", cls: "badge-ok" };
  const n = Array.isArray(causal.violations) ? causal.violations.length : 0;
  return { text: `${n} violation(s)`, cls: "badge-err" };
}

function formatReceiptSummary(
  receipt: AudienceReceiptSummary | undefined,
): { readonly text: string; readonly short: string; readonly cls: string } | undefined {
  if (!receipt) return undefined;
  const hashShort = receipt.receiptHash.slice(0, 12);
  if (receipt.verified) {
    return {
      text: `verified (${receipt.algorithm})`,
      short: `verified: ${hashShort} (${receipt.algorithm})`,
      cls: "badge-ok",
    };
  }
  if (receipt.signed) {
    return {
      text: `signed · unverified (${receipt.algorithm})`,
      short: `unverified: ${hashShort} (${receipt.algorithm})`,
      cls: "badge-warn",
    };
  }
  return {
    text: `attached (${receipt.algorithm})`,
    short: `attached: ${hashShort} (${receipt.algorithm})`,
    cls: "",
  };
}

const RENDER_AUDIENCE_OPTIONS_SPEC =
  "3 title generatedAt strict manifest provenance verifyBundle verifyKey publicKey keyId requireSignature receiptHmacKey receiptPublicKey requireReceiptSignature defaultTableLimit chartWidth chartHeight interactive";

function renderResolvedAudienceHtml(
  view: AudienceView,
  resolved: ResolvedOutputsResult,
  options: RenderAudienceOptions,
): string {
    const strict = options.strict !== false;
    const interactive = options.interactive !== false;
    const defaultTableLimit = options.defaultTableLimit !== undefined
      ? checkIntInRange(options.defaultTableLimit, 1, MAX_ROWS_HARD, "defaultTableLimit")
      : 50;
    const defaultChartWidth = options.chartWidth !== undefined
      ? checkIntInRange(options.chartWidth, 60, 2000, "chartWidth")
      : 560;
    const defaultChartHeight = options.chartHeight !== undefined
      ? checkIntInRange(options.chartHeight, 24, 1000, "chartHeight")
      : 210;

    const reportTitle = options.title ?? view.title;
    const generatedAt = options.generatedAt ?? view.updatedAt;

    const bindings: Record<string, BindingRecord> = {};
    const usedQueries: Record<string, AudienceProvenanceEntry> = {};
    let bindSeq = 0;
    const nextProvId = (): string => `p${++bindSeq}`;

    const findMeasureRule = (queryId: string, col: string, override?: AudienceMeasureKind | AudienceMeasureRule): AudienceMeasureRule | undefined => {
      if (override !== undefined) return normalizeMeasureRule(override, `${queryId}.${col}`);
      const qualified = `${queryId}.${col}`;
      if (Object.prototype.hasOwnProperty.call(view.measures, qualified)) return view.measures[qualified];
      if (Object.prototype.hasOwnProperty.call(view.measures, col)) return view.measures[col];
      return undefined;
    };

    const resolveDatasetById = (id: string, context: string): ResolvedDataset | undefined => {
      const ds = resolved.datasets.get(id);
      if (!ds && strict) {
        fail("E-NAME", `Unresolved query ${JSON.stringify(id)} referenced by ${context}.`);
      }
      if (ds) usedQueries[ds.id] = ds.provenance;
      return ds;
    };

    const resolveSlot = (dir: ParsedDirective): { readonly html: string; readonly block: boolean } => {
      const provId = nextProvId();
      if (dir.kind === "metric") {
        const named = Object.prototype.hasOwnProperty.call(view.metrics, dir.target) ? view.metrics[dir.target] : undefined;
        const split = splitTargetMetric(dir.target);
        const queryId = named ? named.query : split.queryOrAlias;
        const col = named ? named.column : split.column;
        if (!col) {
          if (strict) fail("E-NAME", `Missing column in metric directive \`{{${dir.raw}}}\`.`);
          return { html: `<span class="missing-ref">${escHtml(`{{${dir.raw}}}`)}</span>`, block: false };
        }
        const ds = resolveDatasetById(queryId, `{{${dir.raw}}}`);
        if (!ds) {
          return { html: `<span class="missing-ref">${escHtml(`missing:${queryId}.${col}`)}</span>`, block: false };
        }
        const rowIdx = dir.options["row"] !== undefined ? Number(dir.options["row"]) : (named?.row ?? 0);
        if (rowIdx >= ds.rows.length) {
          if (strict) {
            fail("E-VALUE", `Metric \`{{${dir.raw}}}\` requested row ${rowIdx}, but query ${JSON.stringify(ds.id)} returned ${ds.rows.length} row(s).`);
          }
          return { html: `<span class="missing-ref">${escHtml(`row-out-of-range:${ds.id}[${rowIdx}].${col}`)}</span>`, block: false };
        }
        const rowObj = ds.rows[rowIdx]!;
        if (!Object.prototype.hasOwnProperty.call(rowObj, col)) {
          if (strict) {
            fail("E-NAME", `Column ${JSON.stringify(col)} not found in query ${JSON.stringify(ds.id)} for \`{{${dir.raw}}}\`.`);
          }
          return { html: `<span class="missing-ref">${escHtml(`missing-col:${ds.id}.${col}`)}</span>`, block: false };
        }
        const mRule = findMeasureRule(ds.id, col, (dir.options["kind"] as AudienceMeasureKind | undefined) ?? named?.measure);
        const fmt = dir.options["format"] ?? named?.format ?? view.formats[`${ds.id}.${col}`] ?? view.formats[col] ?? mRule?.format;
        const rawVal = rowObj[col];
        const formatted = formatAudienceValue(rawVal, fmt, mRule);
        const label = dir.options["label"] ?? named?.label;
        const src = `${ds.id}[${rowIdx}].${col}`;
        bindings[provId] = {
          id: provId,
          kind: "metric",
          query: ds.id,
          column: col,
          row: rowIdx,
          ...(fmt ? { format: fmt } : {}),
          ...(mRule ? { measureKind: mRule.kind } : {}),
          value: toSafeScalar(rawVal),
          formatted,
          source: src,
        };
        const badge = mRule && mRule.kind !== "additive" && mRule.kind !== "none" ? ` <span class="badge">${escHtml(mRule.kind)}</span>` : "";
        const prefix = label ? `${escHtml(label)}: ` : "";
        return {
          html: `<a class="metric-ref" href="#prov-${provId}" data-prov-id="${provId}" title="${escHtml(`Provenance: ${src}`)}">${prefix}${escHtml(formatted)}${badge}<span class="prov-dot" aria-hidden="true">◉</span></a>`,
          block: false,
        };
      }

      if (dir.kind === "table") {
        const named = Object.prototype.hasOwnProperty.call(view.tables, dir.target) ? view.tables[dir.target] : undefined;
        const queryId = named ? named.query : dir.target;
        const ds = resolveDatasetById(queryId, `{{${dir.raw}}}`);
        if (!ds) {
          return { html: `<div class="missing-ref">${escHtml(`missing-table:${queryId}`)}</div>`, block: true };
        }
        const limit = dir.options["limit"] !== undefined ? Number(dir.options["limit"]) : (named?.limit ?? defaultTableLimit);
        const requestedCols = dir.options["cols"]
          ? dir.options["cols"].split(",").map((c) => c.trim()).filter(Boolean)
          : named?.columns;
        const availableCols = ds.columns.length > 0 ? ds.columns.map((c) => c.name) : Object.keys(ds.rows[0] ?? {});
        const cols = requestedCols ?? availableCols;
        if (requestedCols && strict) {
          for (const c of requestedCols) {
            if (!availableCols.includes(c)) {
              fail("E-NAME", `Column ${JSON.stringify(c)} not found in query ${JSON.stringify(ds.id)} for \`{{${dir.raw}}}\`.`);
            }
          }
        }
        const slice = ds.rows.slice(0, limit);
        const title = dir.options["title"] ?? named?.title ?? ds.id;
        const src = `${ds.id}[0..${Math.max(0, slice.length - 1)}]`;
        bindings[provId] = {
          id: provId,
          kind: "table",
          query: ds.id,
          columns: cols,
          rowCount: slice.length,
          source: src,
        };
        const headHtml = cols
          .map((c) => {
            const mRule = findMeasureRule(ds.id, c);
            const numeric = isNumericColumn(slice, c);
            const mTag = mRule && mRule.kind !== "additive" && mRule.kind !== "none" ? ` <span class="badge">${escHtml(mRule.kind)}</span>` : "";
            return `<th${numeric ? ' class="num"' : ""}>${escHtml(c)}${mTag}</th>`;
          })
          .join("");
        const bodyHtml = slice.length
          ? slice
              .map(
                (r) =>
                  `<tr>${cols
                    .map((c) => {
                      const v = r[c];
                      const mRule = findMeasureRule(ds.id, c);
                      const fmt = view.formats[`${ds.id}.${c}`] ?? view.formats[c] ?? mRule?.format;
                      const numeric = (toFiniteNumber(v) !== null && typeof v !== "string") || extractUnsafeBigInt(v) !== null;
                      const cellText = v === null || v === undefined ? "∅" : fmt ? formatAudienceValue(v, fmt, mRule) : typeof v === "object" ? JSON.stringify(v) : String(v);
                      return `<td${numeric ? ' class="num"' : ""}>${escHtml(cellText)}</td>`;
                    })
                    .join("")}</tr>`,
              )
              .join("")
          : `<tr><td colspan="${Math.max(1, cols.length)}">No rows</td></tr>`;
        const truncNote = ds.rows.length > slice.length ? ` · showing ${slice.length} of ${ds.rows.length}` : ` · ${slice.length} row(s)`;
        return {
          html: `<figure class="fig-card" id="fig-${provId}"><div class="fig-head"><span class="fig-title">${escHtml(title)}<span class="badge">${escHtml(ds.id)}${escHtml(truncNote)}</span></span><a class="prov-btn" href="#prov-${provId}" data-prov-id="${provId}">provenance</a></div><div class="table-scroll"><table class="grid"><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div></figure>`,
          block: true,
        };
      }

      // chart
      const named = Object.prototype.hasOwnProperty.call(view.charts, dir.target) ? view.charts[dir.target] : undefined;
      const queryId = named ? named.query : dir.target;
      const ds = resolveDatasetById(queryId, `{{${dir.raw}}}`);
      if (!ds) {
        return { html: `<div class="missing-ref">${escHtml(`missing-chart:${queryId}`)}</div>`, block: true };
      }
      const availableCols = ds.columns.length > 0 ? ds.columns.map((c) => c.name) : Object.keys(ds.rows[0] ?? {});
      const yCol = dir.options["y"] ?? named?.y ?? availableCols.find((c) => isNumericColumn(ds.rows, c));
      if (!yCol || (!availableCols.includes(yCol) && ds.rows.length > 0)) {
        if (strict) {
          fail("E-NAME", `Chart \`{{${dir.raw}}}\` could not resolve numeric y column ${JSON.stringify(yCol ?? "")} in query ${JSON.stringify(ds.id)}.`);
        }
        return { html: `<div class="missing-ref">${escHtml(`missing-chart-y:${ds.id}`)}</div>`, block: true };
      }
      const xCol =
        dir.options["x"] ??
        named?.x ??
        availableCols.find((c) => c !== yCol && !isNumericColumn(ds.rows, c)) ??
        availableCols.find((c) => c !== yCol);
      if (xCol && ds.rows.length > 0 && !availableCols.includes(xCol) && strict) {
        fail("E-NAME", `Chart x column ${JSON.stringify(xCol)} not found in query ${JSON.stringify(ds.id)}.`);
      }
      const mRule = findMeasureRule(ds.id, yCol, (dir.options["measure"] as AudienceMeasureKind | undefined) ?? named?.measure);
      const inferredKind: AudienceChartKind =
        dir.options["kind"] !== undefined
          ? (dir.options["kind"] as AudienceChartKind)
          : named?.kind !== undefined
            ? named.kind
            : mRule?.kind === "snapshot" || mRule?.kind === "ratio"
              ? "line"
              : "bar";
      const limit = dir.options["limit"] !== undefined ? Number(dir.options["limit"]) : (named?.limit ?? defaultTableLimit);
      const width = dir.options["width"] !== undefined ? Number(dir.options["width"]) : (named?.width ?? (inferredKind === "sparkline" ? 160 : defaultChartWidth));
      const height = dir.options["height"] !== undefined ? Number(dir.options["height"]) : (named?.height ?? (inferredKind === "sparkline" ? 36 : defaultChartHeight));
      const slice = ds.rows.slice(0, limit);
      const title = dir.options["title"] ?? named?.title ?? `${yCol} (${ds.id})`;
      const src = xCol ? `${ds.id}(${xCol} -> ${yCol})` : `${ds.id}.${yCol}`;
      bindings[provId] = {
        id: provId,
        kind: "chart",
        query: ds.id,
        ...(xCol ? { xColumn: xCol } : {}),
        yColumn: yCol,
        chartKind: inferredKind,
        ...(mRule ? { measureKind: mRule.kind } : {}),
        rowCount: slice.length,
        source: src,
      };
      const svg = renderChartSvg({
        rows: slice,
        xCol,
        yCol,
        kind: inferredKind,
        width,
        height,
        title,
        measureKind: mRule?.kind,
      });
      if (inferredKind === "sparkline") {
        return {
          html: `<a class="metric-ref" href="#prov-${provId}" data-prov-id="${provId}" title="${escHtml(`Provenance: ${src}`)}">${svg}</a>`,
          block: false,
        };
      }
      const mLabel = measureBadgeText(mRule?.kind);
      const mBadge = mLabel ? `<span class="badge${mRule?.kind === "ratio" || mRule?.kind === "snapshot" || mRule?.kind === "nonAdditive" ? " badge-warn" : ""}">${escHtml(mLabel)}</span>` : "";
      return {
        html: `<figure class="fig-card" id="fig-${provId}"><div class="fig-head"><span class="fig-title">${escHtml(title)}${mBadge}<span class="badge">${escHtml(inferredKind)}</span></span><a class="prov-btn" href="#prov-${provId}" data-prov-id="${provId}">provenance</a></div>${svg}</figure>`,
        block: true,
      };
    };

    const summaryHtml = view.summary ? `<div class="summary">${renderProseBlock(view.summary, resolveSlot)}</div>` : "";
    const sectionsHtml = view.sections
      .map((sec, idx) => {
        const idAttr = ` id="${escHtml(sec.id ?? `section-${idx + 1}`)}"`;
        const head = sec.heading ? `<h2>${escHtml(sec.heading)}</h2>` : "";
        const body = renderProseBlock(sec.body, resolveSlot);
        return `<section class="report-section"${idAttr}>${head}${body}</section>`;
      })
      .join("\n");

    const provGraph = {
      schemaVersion: "1.0",
      title: reportTitle,
      ...(view.id ? { viewId: view.id } : {}),
      ...(generatedAt ? { generatedAt } : {}),
      ...(resolved.manifestVersion ? { manifestVersion: resolved.manifestVersion } : {}),
      ...(resolved.bundleHash ? { bundleHash: resolved.bundleHash, bundleVerified: resolved.bundleVerified } : {}),
      ...(resolved.signatureVerified === true && resolved.signature !== undefined ? { signature: resolved.signature } : {}),
      ...(resolved.signatureVerified !== undefined ? { signatureVerified: resolved.signatureVerified } : {}),
      ...(resolved.receiptVerified === true ? { receiptVerified: true } : {}),
      ...(resolved.receipt ? { receipt: resolved.receipt } : {}),
      queries: usedQueries,
      bindings,
    };

    const provJson = safeJsonForScript(provGraph);
    const provEntriesHtml = Object.values(bindings)
      .map((b) => {
        const q = usedQueries[b.query];
        const causal = formatCausalSummary(q?.causal);
        const ledger = formatLedgerSummary(q?.ledger);
        const receiptBadge = formatReceiptSummary(q?.receipt);
        const dlRows: string[] = [
          `<dt>binding</dt><dd>${escHtml(b.id)} (${escHtml(b.kind)})</dd>`,
          `<dt>source</dt><dd>${escHtml(b.source)}</dd>`,
          ...(b.measureKind ? [`<dt>measure.kind</dt><dd>${escHtml(b.measureKind)}</dd>`] : []),
          ...(b.formatted !== undefined ? [`<dt>value</dt><dd>${escHtml(b.formatted)}</dd>`] : []),
          ...(q
            ? [
                `<dt>queryId</dt><dd>${escHtml(q.queryId)}</dd>`,
                ...(q.alias ? [`<dt>alias</dt><dd>${escHtml(q.alias)}</dd>`] : []),
                ...(q.hash ? [`<dt>hash</dt><dd>${escHtml(q.hash)}</dd>`] : []),
                ...(q.planHash ? [`<dt>planHash</dt><dd>${escHtml(q.planHash)}</dd>`] : []),
                ...(q.compilerVersion ? [`<dt>compilerVersion</dt><dd>${escHtml(q.compilerVersion)}</dd>`] : []),
                ...(q.asOf ? [`<dt>asOf</dt><dd>${escHtml(q.asOf)}</dd>`] : []),
                ...(q.rowCount !== undefined ? [`<dt>rows</dt><dd>${escHtml(q.rowCount)}</dd>`] : []),
                ...(causal ? [`<dt>causal</dt><dd><span class="badge ${causal.cls}">${escHtml(causal.text)}</span></dd>`] : []),
                ...(ledger ? [`<dt>ledger</dt><dd>${escHtml(ledger)}</dd>`] : []),
                ...(q.receipt && receiptBadge
                  ? [
                      `<dt>receipt</dt><dd><span class="badge${receiptBadge.cls ? ` ${receiptBadge.cls}` : ""}">${escHtml(receiptBadge.text)}</span></dd>`,
                      `<dt>receiptHash</dt><dd>${escHtml(q.receipt.receiptHash)}</dd>`,
                      `<dt>algorithm</dt><dd>${escHtml(q.receipt.algorithm)}</dd>`,
                      ...(q.receipt.keyId ? [`<dt>keyId</dt><dd>${escHtml(q.receipt.keyId)}</dd>`] : []),
                      ...(q.receipt.issuedAt ? [`<dt>issuedAt</dt><dd>${escHtml(q.receipt.issuedAt)}</dd>`] : []),
                    ]
                  : q.receiptVerified
                    ? [`<dt>receipt</dt><dd><span class="badge badge-ok">verified</span></dd>`]
                    : []),
                ...(q.advisories?.length
                  ? [`<dt>advisories</dt><dd>${q.advisories.map((a) => `${escHtml(a.code)}: ${escHtml(a.message)}`).join("; ")}</dd>`]
                  : []),
              ]
            : []),
        ];
        const sqlHtml = q?.sql ? `<pre class="prov-sql">${escHtml(q.sql)}</pre>` : "";
        return `<details class="prov-item" id="prov-${escHtml(b.id)}"><summary>${escHtml(b.id)} · ${escHtml(b.kind)} · ${escHtml(b.source)}${causal ? ` <span class="badge ${causal.cls}">${escHtml(causal.text)}</span>` : ""}${receiptBadge ? ` <span class="badge${receiptBadge.cls ? ` ${receiptBadge.cls}` : ""}">receipt ${escHtml(receiptBadge.short)}</span>` : ""}</summary><dl class="prov-dl">${dlRows.join("")}</dl>${sqlHtml}</details>`;
      })
      .join("\n");

    const styleHash = encodeBase64Bytes(sha256Bytes(REPORT_CSS));
    const scriptPart = interactive ? ` script-src 'sha256-${encodeBase64Bytes(sha256Bytes(DRAWER_SCRIPT))}';` : " script-src 'none';";
    const csp = `default-src 'none';${scriptPart} style-src 'sha256-${styleHash}'; img-src data:; base-uri 'none'; form-action 'none'`;

    const headerReceipt =
      resolved.receipt ??
      Object.values(usedQueries).find((q) => q.receipt?.verified)?.receipt ??
      Object.values(usedQueries).find((q) => q.receipt !== undefined)?.receipt;
    const headerReceiptBadge = formatReceiptSummary(headerReceipt);
    const metaBits = [
      view.author ? `author: ${escHtml(view.author)}` : "",
      view.audience ? `audience: ${escHtml(view.audience)}` : "",
      generatedAt ? `updated: ${escHtml(generatedAt)}` : "",
      resolved.bundleHash
        ? `<span class="badge ${resolved.bundleVerified ? "badge-ok" : "badge-warn"}">bundle ${resolved.bundleVerified ? "verified" : "unverified"}: ${escHtml(resolved.bundleHash.slice(0, 12))}</span>`
        : "",
      resolved.signatureVerified === true
        ? `<span class="badge badge-ok">signature verified</span>`
        : "",
      headerReceiptBadge
        ? `<span class="badge${headerReceiptBadge.cls ? ` ${headerReceiptBadge.cls}` : ""}">receipt ${escHtml(headerReceiptBadge.short)}</span>`
        : resolved.receiptVerified === true
          ? `<span class="badge badge-ok">receipt verified</span>`
          : "",
    ].filter(Boolean);

    const drawerHtml = interactive
      ? `<aside id="chdf-prov-drawer" role="dialog" aria-modal="true" hidden aria-label="Provenance details"><div class="drawer-head"><span>Provenance</span><button type="button" class="prov-btn" id="chdf-prov-close">Close</button></div><div id="chdf-prov-drawer-body"></div></aside>\n<script>${DRAWER_SCRIPT}</script>`
      : "";

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>${escHtml(reportTitle)}</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="page">
<header class="report-head">
<h1>${escHtml(reportTitle)}</h1>
${view.subtitle ? `<p class="subtitle">${escHtml(view.subtitle)}</p>` : ""}
${metaBits.length ? `<div class="meta-row">${metaBits.map((b) => `<span>${b}</span>`).join("")}</div>` : ""}
</header>
${summaryHtml}
<main>
${sectionsHtml}
</main>
<section class="prov-section" id="provenance">
<h2>Provenance &amp; Verification (${Object.keys(bindings).length} binding(s))</h2>
${provEntriesHtml || `<p>No query bindings recorded.</p>`}
</section>
<footer class="report-foot">Rendered by @chdf/chdf/audience · zero-CDN · CSP-strict · provenance-linked</footer>
</div>
<script type="application/json" id="chdf-provenance">${provJson}</script>
${drawerHtml}
</body>
</html>
`;
}

/**
 * Pure synchronous renderer (L10) emitting a zero-CDN, CSP-strict, single-file Tufte-slate HTML report
 * with embedded JSON provenance graph and clickable provenance drawer (ADR 0253).
 */
export const renderAudienceHtml: (
  view: AudienceView | AudienceViewSpec,
  outputsOrBundle: AudienceOutputsInput,
  options?: RenderAudienceOptions,
) => string = /* @__PURE__ */ takes(
  "renderAudienceHtml",
  RENDER_AUDIENCE_OPTIONS_SPEC,
  (
    viewInput: AudienceView | AudienceViewSpec,
    outputsOrBundle: AudienceOutputsInput,
    options: RenderAudienceOptions = {},
  ): string => {
    const view = isAudienceView(viewInput) ? viewInput : defineAudienceView(viewInput);
    const resolved = resolveOutputs(outputsOrBundle, options, view.provenance);
    return renderResolvedAudienceHtml(view, resolved, options);
  },
);

/**
 * Async variant of `renderAudienceHtml()` supporting WebCrypto Ed25519 bundle & receipt signature verification
 * in addition to synchronous HMAC-SHA256 verification (ADR 0253).
 */
export const renderAudienceHtmlAsync: (
  view: AudienceView | AudienceViewSpec,
  outputsOrBundle: AudienceOutputsInput,
  options?: RenderAudienceOptions,
) => Promise<string> = /* @__PURE__ */ takes(
  "renderAudienceHtmlAsync",
  RENDER_AUDIENCE_OPTIONS_SPEC,
  async (
    viewInput: AudienceView | AudienceViewSpec,
    outputsOrBundle: AudienceOutputsInput,
    options: RenderAudienceOptions = {},
  ): Promise<string> => {
    const view = isAudienceView(viewInput) ? viewInput : defineAudienceView(viewInput);
    const resolved = await resolveOutputsAsync(outputsOrBundle, options, view.provenance);
    return renderResolvedAudienceHtml(view, resolved, options);
  },
);

// ---- `<chdf-explore>` Shadow-DOM Custom Element (Zero `innerHTML`, SSR/Node-safe) ----

const EXPLORE_ELEMENT_CSS = `:host{display:block;font:13.5px/1.5 Georgia,Cambria,"Times New Roman",serif;color:#1f2328}
.card{background:#fff;border:1px solid #d8dee4;border-radius:4px;overflow:hidden}
.head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid #d8dee4;background:#fafaf8}
.title{margin:0;font-size:15px;font-weight:600}
.sub{font:11.5px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:#57606a}
.kpis{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;padding:12px 16px;border-bottom:1px solid #d8dee4}
.kpi{border:1px solid #d8dee4;padding:8px 10px;background:#fafaf8}
.kpi-name{font:600 11px/1.3 ui-sans-serif,system-ui,sans-serif;color:#57606a;display:flex;justify-content:space-between;gap:6px}
.kpi-val{font:600 18px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;margin:2px 0 4px}
.badge{display:inline-block;padding:1px 5px;border:1px solid #cbd5e1;border-radius:3px;font:600 10px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;color:#475569}
.badge-ok{color:#0f766e;border-color:#0f766e}
.badge-err{color:#b91c1c;border-color:#b91c1c}
.wrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font:12px/1.4 ui-sans-serif,system-ui,sans-serif}
th,td{padding:6px 10px;border-bottom:1px solid #e2e8f0;text-align:left;white-space:nowrap}
th{background:#fafaf8;color:#57606a;font-weight:600;cursor:pointer}
.num{text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-variant-numeric:tabular-nums}
.msg{padding:12px 16px;font:12px/1.4 ui-sans-serif,system-ui,sans-serif;color:#57606a}
.err{padding:12px 16px;font:12px/1.4 ui-sans-serif,system-ui,sans-serif;color:#b91c1c}
details.prov{padding:8px 16px;border-top:1px solid #d8dee4;background:#fafaf8;font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
details.prov summary{cursor:pointer;font-weight:600;color:#334155}
dl{display:grid;grid-template-columns:130px minmax(0,1fr);gap:3px 10px;margin:8px 0 0}
dt{color:#57606a}
dd{margin:0;word-break:break-word}
pre{margin:8px 0 0;padding:8px;border:1px solid #d8dee4;background:#fff;overflow-x:auto;white-space:pre-wrap}`;

interface DomNodeLike {
  appendChild(child: DomNodeLike): unknown;
  removeChild?(child: DomNodeLike): unknown;
  replaceChildren?(...nodes: DomNodeLike[]): unknown;
  firstChild?: DomNodeLike | null;
  textContent: string | null;
  setAttribute?(name: string, value: string): void;
  addEventListener?(event: string, listener: (ev?: { readonly key?: string; preventDefault?: () => void }) => void): void;
  className?: string;
  adoptedStyleSheets?: unknown[];
}

interface DocumentLike {
  createElement(tag: string): DomNodeLike;
  createElementNS?(ns: string, tag: string): DomNodeLike;
  createTextNode?(text: string): DomNodeLike;
}

function clearDom(parent: DomNodeLike): void {
  if (typeof parent.replaceChildren === "function") {
    parent.replaceChildren();
    return;
  }
  while (parent.firstChild && typeof parent.removeChild === "function") {
    parent.removeChild(parent.firstChild);
  }
}

function makeEl(doc: DocumentLike, tag: string, className?: string, text?: string): DomNodeLike {
  const el = doc.createElement(tag);
  if (className && typeof el.setAttribute === "function") el.setAttribute("class", className);
  else if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function makeSvgEl(doc: DocumentLike, tag: string, attrs: Readonly<Record<string, string | number>>): DomNodeLike {
  const el = typeof doc.createElementNS === "function" ? doc.createElementNS(SVG_NS, tag) : doc.createElement(tag);
  if (typeof el.setAttribute === "function") {
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  }
  return el;
}

function isIdentifierColumnName(col: string): boolean {
  return IDENTIFIER_COL_RE.test(col) || IDENTIFIER_SUFFIX_RE.test(col);
}

function inferExploreMeasureKind(
  col: string,
  explicitRule?: AudienceMeasureRule,
): AudienceMeasureKind | "identifier" {
  if (explicitRule) return explicitRule.kind;
  if (isIdentifierColumnName(col)) return "identifier";
  if (RATIO_NAME_RE.test(col)) return "ratio";
  if (SNAPSHOT_NAME_RE.test(col)) return "snapshot";
  if (NON_ADDITIVE_NAME_RE.test(col)) return "nonAdditive";
  return "additive";
}

let cachedExploreStyleSheet: unknown | null = null;
function getExploreStyleSheet(): unknown | undefined {
  if (cachedExploreStyleSheet !== null) return cachedExploreStyleSheet;
  const Ctor = (globalThis as { CSSStyleSheet?: new () => { replaceSync?: (css: string) => void } }).CSSStyleSheet;
  if (typeof Ctor !== "function") return undefined;
  try {
    const sheet = new Ctor();
    if (typeof sheet.replaceSync !== "function") return undefined;
    sheet.replaceSync(EXPLORE_ELEMENT_CSS);
    cachedExploreStyleSheet = sheet;
    return sheet;
  } catch {
    return undefined;
  }
}

function validateDataSrcUrl(rawUrl: string, allowCrossOrigin: boolean): string {
  if (typeof rawUrl !== "string" || /[\x00-\x1f\x7f]/.test(rawUrl)) {
    fail("E-VALUE", "Invalid data-src URL on <chdf-explore> (control characters are forbidden).");
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    fail("E-VALUE", "Invalid data-src URL on <chdf-explore>.");
  }
  const loc = (globalThis as { location?: { href?: string; origin?: string } }).location;
  const baseHref = loc?.href;
  const baseOrigin = loc?.origin;

  if (trimmed.startsWith("//")) {
    if (!baseHref) {
      fail("E-VALUE", "Protocol-relative data-src URL blocked without an HTTP(S) base URL on <chdf-explore>.");
    }
    let baseCheck: URL;
    try {
      baseCheck = new URL(baseHref);
    } catch {
      fail("E-VALUE", "Protocol-relative data-src URL blocked without a valid HTTP(S) base URL on <chdf-explore>.");
    }
    if (baseCheck.protocol !== "http:" && baseCheck.protocol !== "https:") {
      fail("E-VALUE", "Protocol-relative data-src URL requires an HTTP(S) base origin on <chdf-explore>.");
    }
  }

  if (baseHref) {
    let baseParsed: URL;
    try {
      baseParsed = new URL(baseHref);
    } catch {
      fail("E-VALUE", "Invalid base location URL on <chdf-explore>.");
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed, baseHref);
    } catch {
      fail("E-VALUE", `Invalid data-src URL ${JSON.stringify(trimmed)} on <chdf-explore>.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      fail("E-VALUE", `Forbidden data-src URL scheme ${JSON.stringify(parsed.protocol)} on <chdf-explore>: ${JSON.stringify(trimmed)}.`);
    }
    const effectiveOrigin = baseOrigin === "null" ? "null" : (baseOrigin || baseParsed.origin);
    if (!allowCrossOrigin && (effectiveOrigin === "null" || parsed.origin !== effectiveOrigin)) {
      fail("E-VALUE", `Cross-origin data-src ${JSON.stringify(trimmed)} blocked; add data-allow-cross-origin to opt in.`);
    }
    return parsed.href;
  }

  // No baseHref (SSR/Node without location): still parse with a sentinel HTTP base to catch every scheme/smuggling vector.
  const SENTINEL_ORIGIN = "https://chdf-sentinel.invalid";
  let parsed: URL;
  try {
    parsed = new URL(trimmed, `${SENTINEL_ORIGIN}/`);
  } catch {
    fail("E-VALUE", `Invalid data-src URL ${JSON.stringify(trimmed)} on <chdf-explore>.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("E-VALUE", `Forbidden data-src URL scheme ${JSON.stringify(parsed.protocol)} on <chdf-explore>: ${JSON.stringify(trimmed)}.`);
  }
  if (parsed.origin !== SENTINEL_ORIGIN) {
    if (!allowCrossOrigin && baseOrigin === "null") {
      fail("E-VALUE", `Cross-origin data-src ${JSON.stringify(trimmed)} blocked; add data-allow-cross-origin to opt in.`);
    }
    if (!allowCrossOrigin && baseOrigin && parsed.origin !== baseOrigin) {
      fail("E-VALUE", `Cross-origin data-src ${JSON.stringify(trimmed)} blocked; add data-allow-cross-origin to opt in.`);
    }
    return parsed.href;
  }
  return trimmed;
}

/**
 * Register the `<chdf-explore>` Shadow-DOM Custom Element using strictly safe DOM APIs (zero `innerHTML`).
 * Gracefully returns `{ tagName, defined: false, reason: "customElements-unavailable" }` in SSR/Node without a DOM.
 */
export const defineChdfExploreElement: (tagName?: string) => DefineChdfExploreResult = /* @__PURE__ */ takes(
  "defineChdfExploreElement",
  1,
  (tagName = "chdf-explore"): DefineChdfExploreResult => {
    if (
      typeof tagName !== "string" ||
      !CUSTOM_ELEMENT_TAG_RE.test(tagName) ||
      RESERVED_CUSTOM_ELEMENT_NAMES.has(tagName)
    ) {
      fail("E-TYPE", `Invalid custom element tag name ${JSON.stringify(tagName)}; must contain a hyphen and start with a lowercase letter.`);
    }

    const g = globalThis as unknown as {
      customElements?: { get(name: string): unknown; define(name: string, ctor: unknown): void };
      HTMLElement?: new () => Record<string, unknown>;
      document?: DocumentLike;
      fetch?: typeof globalThis.fetch;
    };

    if (!g.customElements || typeof g.customElements.define !== "function" || typeof g.HTMLElement !== "function") {
      return Object.freeze({ tagName, defined: false, reason: "customElements-unavailable" as const });
    }
    if (typeof g.customElements.get === "function" && g.customElements.get(tagName)) {
      return Object.freeze({ tagName, defined: true, alreadyDefined: true });
    }

    const BaseElement = g.HTMLElement;

    class ChdfExploreElement extends BaseElement {
      static observedAttributes = ["title", "query", "limit", "data-src"];
      #data: unknown = undefined;
      #bundle: StaticSealBundle | undefined = undefined;
      #measures: Readonly<Record<string, AudienceMeasureRule>> | undefined = undefined;
      #query: string | undefined = undefined;
      #limit: number | undefined = undefined;
      #fetcher: typeof globalThis.fetch | undefined = undefined;
      #error: string | undefined = undefined;
      #sortCol = "";
      #sortDir: "asc" | "desc" = "asc";
      #shadow: DomNodeLike | undefined = undefined;
      #fetchSeq = 0;
      #abortController: AbortController | undefined = undefined;
      #loadedSrc: string | null = null;

      constructor() {
        super();
        if (typeof this["attachShadow"] === "function") {
          this.#shadow = (this["attachShadow"] as (init: { mode: "open" }) => DomNodeLike)({ mode: "open" });
        }
      }

      #cancelInflightFetch(): void {
        this.#fetchSeq++;
        this.#abortController?.abort();
        this.#abortController = undefined;
      }

      get data(): unknown { return this.#data; }
      set data(val: unknown) { this.#cancelInflightFetch(); this.#data = val; this.#error = undefined; this.#render(); }

      get bundle(): StaticSealBundle | undefined { return this.#bundle; }
      set bundle(val: StaticSealBundle | undefined) { this.#cancelInflightFetch(); this.#bundle = val; this.#error = undefined; this.#render(); }

      get measures(): Readonly<Record<string, AudienceMeasureRule>> | undefined { return this.#measures; }
      set measures(val: Readonly<Record<string, AudienceMeasureKind | AudienceMeasureRule | Measure>> | undefined) {
        this.#measures = val ? normalizeEntryMeasures(val) : undefined;
        this.#render();
      }

      get query(): string | undefined { return this.#query; }
      set query(val: string | undefined) { this.#query = val; this.#render(); }

      get limit(): number | undefined { return this.#limit; }
      set limit(val: number | undefined) { this.#limit = val; this.#render(); }

      get fetcher(): typeof globalThis.fetch | undefined { return this.#fetcher; }
      set fetcher(val: typeof globalThis.fetch | undefined) { this.#fetcher = val; }

      #getAttr(name: string): string | null {
        if (typeof this["getAttribute"] !== "function") return null;
        return (this["getAttribute"] as (n: string) => string | null)(name);
      }

      #hasAttr(name: string): boolean {
        if (typeof this["hasAttribute"] === "function") {
          return (this["hasAttribute"] as (n: string) => boolean)(name);
        }
        return this.#getAttr(name) !== null;
      }

      #doc(): DocumentLike | undefined {
        return (this["ownerDocument"] as DocumentLike | undefined) ?? g.document;
      }

      #readEmbeddedJson(): boolean {
        const qs = this["querySelector"] as ((sel: string) => { textContent?: string | null } | null) | undefined;
        if (typeof qs !== "function") return false;
        const scriptEl = qs.call(this, 'script[type="application/json"]');
        if (!scriptEl || typeof scriptEl.textContent !== "string" || !scriptEl.textContent.trim()) return false;
        try {
          const parsed = JSON.parse(scriptEl.textContent) as unknown;
          assertNoForbiddenKeys(parsed, `${tagName} embedded JSON`);
          if (isStaticSealBundleLike(parsed)) this.#bundle = parsed;
          else this.#data = parsed;
          return true;
        } catch (err) {
          this.#error = err instanceof Error ? err.message : "Invalid embedded JSON payload.";
          return false;
        }
      }

      async #loadFromSrc(rawSrc: string): Promise<void> {
        this.#cancelInflightFetch();
        const seq = this.#fetchSeq;
        this.#loadedSrc = rawSrc;
        const controller = typeof AbortController === "function" ? new AbortController() : undefined;
        this.#abortController = controller;
        try {
          const safeUrl = validateDataSrcUrl(rawSrc, this.#hasAttr("data-allow-cross-origin"));
          const doFetch = this.#fetcher ?? g.fetch;
          if (typeof doFetch !== "function") {
            if (seq !== this.#fetchSeq) return;
            this.#error = "No fetch implementation available for data-src.";
            this.#render();
            return;
          }
          const res = await doFetch(safeUrl, controller ? { method: "GET", signal: controller.signal } : { method: "GET" });
          if (seq !== this.#fetchSeq || controller?.signal.aborted) return;
          if (!res.ok) {
            this.#error = `Failed to load data-src: HTTP ${res.status}.`;
            this.#render();
            return;
          }
          const parsed = (await res.json()) as unknown;
          if (seq !== this.#fetchSeq || controller?.signal.aborted) return;
          assertNoForbiddenKeys(parsed, `${tagName} data-src JSON`);
          this.#error = undefined;
          if (isStaticSealBundleLike(parsed)) {
            this.#bundle = parsed;
            this.#data = undefined;
          } else {
            this.#data = parsed;
            this.#bundle = undefined;
          }
          this.#render();
        } catch (err) {
          if (seq !== this.#fetchSeq || controller?.signal.aborted) return;
          this.#error = err instanceof Error ? err.message : String(err);
          this.#render();
        } finally {
          if (this.#abortController === controller) {
            this.#abortController = undefined;
          }
        }
      }

      connectedCallback(): void {
        if (this.#data === undefined && this.#bundle === undefined) {
          this.#readEmbeddedJson();
        }
        const src = this.#getAttr("data-src");
        if (src) {
          if (src !== this.#loadedSrc) {
            void this.#loadFromSrc(src);
          }
        } else {
          this.#render();
        }
      }

      disconnectedCallback(): void {
        this.#cancelInflightFetch();
        this.#loadedSrc = null;
      }

      attributeChangedCallback(name: string, oldVal: string | null, newVal: string | null): void {
        if (oldVal === newVal) return;
        if (name === "data-src") {
          if (newVal) {
            if (newVal !== this.#loadedSrc) {
              void this.#loadFromSrc(newVal);
            }
          } else {
            this.#cancelInflightFetch();
            this.#loadedSrc = null;
            this.#render();
          }
          return;
        }
        this.#render();
      }

      #resolveActiveDataset(): {
        readonly ds?: ResolvedDataset;
        readonly bundleHash?: string;
        readonly bundleVerified?: boolean;
        readonly receipt?: AudienceReceiptSummary;
        readonly err?: string;
      } {
        const input = this.#bundle ?? this.#data;
        if (input === undefined) return {};
        const wantedQuery = this.#query ?? this.#getAttr("query") ?? undefined;
        try {
          if (Array.isArray(input)) {
            const rows = input.map(normalizeRow);
            const cols = inferColumns(rows);
            return {
              ds: {
                id: wantedQuery ?? "data",
                rows,
                columns: cols,
                provenance: { queryId: wantedQuery ?? "data", columns: cols, rowCount: rows.length, source: "rows" },
              },
            };
          }
          if (isPlainObject(input) && Array.isArray(input["rows"])) {
            const wrapped = resolveOutputs({ [wantedQuery ?? "data"]: input as unknown as AudienceQueryOutputEntry }, { strict: false }, {});
            return { ds: [...wrapped.datasets.values()][0], receipt: wrapped.receipt };
          }
          if (isTableLike(input)) {
            const wrapped = resolveOutputs({ [wantedQuery ?? "data"]: input }, { strict: false }, {});
            return { ds: [...wrapped.datasets.values()][0], receipt: wrapped.receipt };
          }
          const wrapped = resolveOutputs(input as AudienceOutputsInput, { strict: false }, {});
          const ds = wantedQuery ? wrapped.datasets.get(wantedQuery) : [...wrapped.datasets.values()][0];
          return { ds, bundleHash: wrapped.bundleHash, bundleVerified: wrapped.bundleVerified, receipt: wrapped.receipt };
        } catch (err) {
          return { err: err instanceof Error ? err.message : String(err) };
        }
      }

      #render(): void {
        const doc = this.#doc();
        if (!doc) return;
        const root = this.#shadow ?? (this as unknown as DomNodeLike);
        clearDom(root);

        let usedAdopted = false;
        if (this.#shadow && Array.isArray(this.#shadow.adoptedStyleSheets)) {
          const sheet = getExploreStyleSheet();
          if (sheet !== undefined) {
            try {
              this.#shadow.adoptedStyleSheets = [sheet];
              usedAdopted = true;
            } catch {
              usedAdopted = false;
            }
          }
        }
        if (!usedAdopted) {
          const style = makeEl(doc, "style", undefined, EXPLORE_ELEMENT_CSS);
          root.appendChild(style);
        }

        const card = makeEl(doc, "div", "card");
        const titleText = this.#getAttr("title") ?? "chdf explore";
        const head = makeEl(doc, "div", "head");
        const h = makeEl(doc, "div", "title", titleText);
        head.appendChild(h);

        const active = this.#resolveActiveDataset();
        const errMsg = this.#error ?? active.err;
        if (errMsg) {
          head.appendChild(makeEl(doc, "div", "sub", "error"));
          card.appendChild(head);
          card.appendChild(makeEl(doc, "div", "err", errMsg));
          root.appendChild(card);
          return;
        }
        const ds = active.ds;
        if (!ds) {
          head.appendChild(makeEl(doc, "div", "sub", "no data"));
          card.appendChild(head);
          card.appendChild(makeEl(doc, "div", "msg", "Supply data via .data, .bundle, <script type=\"application/json\">, or data-src."));
          root.appendChild(card);
          return;
        }

        const attrLimit = this.#getAttr("limit");
        const limitRaw = this.#limit ?? (attrLimit && /^\d+$/.test(attrLimit) ? Number(attrLimit) : 50);
        const limit = Math.max(1, Math.min(MAX_ROWS_HARD, limitRaw));
        head.appendChild(makeEl(doc, "div", "sub", `${ds.id} · ${ds.rows.length} row(s)`));
        card.appendChild(head);

        // Measure-kind-safe KPI strip with inline SVG sparklines built purely via `createElementNS`.
        const cols = ds.columns.length > 0 ? ds.columns.map((c) => c.name) : Object.keys(ds.rows[0] ?? {});
        const lookupMeasure = (col: string): AudienceMeasureRule | undefined => {
          const qKey = `${ds.id}.${col}`;
          if (this.#measures) {
            if (Object.prototype.hasOwnProperty.call(this.#measures, qKey)) return this.#measures[qKey];
            if (Object.prototype.hasOwnProperty.call(this.#measures, col)) return this.#measures[col];
          }
          if (ds.measures) {
            if (Object.prototype.hasOwnProperty.call(ds.measures, qKey)) return ds.measures[qKey];
            if (Object.prototype.hasOwnProperty.call(ds.measures, col)) return ds.measures[col];
          }
          return undefined;
        };
        const kpiCols = cols
          .filter((c) => {
            if (!isNumericColumn(ds.rows, c)) return false;
            const kind = inferExploreMeasureKind(c, lookupMeasure(c));
            return kind !== "identifier" && kind !== "none";
          })
          .slice(0, 4);
        if (kpiCols.length > 0) {
          const kpis = makeEl(doc, "div", "kpis");
          for (const col of kpiCols) {
            const rule = lookupMeasure(col);
            const kind = inferExploreMeasureKind(col, rule);
            const vals = ds.rows.map((r) => toFiniteNumber(r[col])).filter((v): v is number => v !== null);
            let badgeText = "sum";
            let displayVal = "—";
            if (kind === "additive") {
              const sum = vals.reduce((a, b) => a + b, 0);
              badgeText = "sum";
              displayVal = vals.length > 0 ? formatAudienceValue(sum, rule?.format ?? "compact", rule) : "—";
            } else if (kind === "ratio") {
              if (rule?.numerator && rule?.denominator) {
                let sumNum = 0;
                let sumDen = 0;
                for (const r of ds.rows) {
                  const nv = toFiniteNumber(r[rule.numerator]);
                  const dv = toFiniteNumber(r[rule.denominator]);
                  if (nv !== null && dv !== null) {
                    sumNum += nv;
                    sumDen += dv;
                  }
                }
                badgeText = "ratio (num/den)";
                displayVal = sumDen !== 0 ? formatAudienceValue((sumNum / sumDen) * (rule.scale ?? 1), rule.format, rule) : "—";
              } else {
                badgeText = "ratio · non-summable";
                displayVal = vals.length === 1 ? formatAudienceValue(vals[0], rule?.format, rule) : "—";
              }
            } else if (kind === "snapshot") {
              badgeText = "snapshot · latest";
              displayVal = vals.length > 0 ? formatAudienceValue(vals[vals.length - 1], rule?.format ?? "compact", rule) : "—";
            } else {
              badgeText = "non-additive";
              displayVal = vals.length === 1 ? formatAudienceValue(vals[0], rule?.format, rule) : "—";
            }
            const kpi = makeEl(doc, "div", "kpi");
            const kHead = makeEl(doc, "div", "kpi-name");
            kHead.appendChild(makeEl(doc, "span", undefined, col));
            kHead.appendChild(makeEl(doc, "span", "badge", badgeText));
            kpi.appendChild(kHead);
            kpi.appendChild(makeEl(doc, "div", "kpi-val", displayVal));
            const sw = 120;
            const sh = 24;
            const svg = makeSvgEl(doc, "svg", { width: sw, height: sh, viewBox: `0 0 ${sw} ${sh}`, role: "img", "aria-label": `${col} sparkline` });
            if (vals.length > 0) {
              const slice = vals.slice(-24);
              const mn = Math.min(...slice);
              const mx = Math.max(...slice);
              const span = mx - mn || 1;
              const pts = slice.map((v, i) => {
                const x = slice.length === 1 ? sw / 2 : 3 + (i / (slice.length - 1)) * (sw - 6);
                const y = sh - 3 - ((v - mn) / span) * (sh - 6);
                return `${x.toFixed(1)},${y.toFixed(1)}`;
              });
              svg.appendChild(makeSvgEl(doc, "polyline", { fill: "none", stroke: "#334155", "stroke-width": 1.4, points: pts.join(" ") }));
              const last = pts[pts.length - 1]!.split(",");
              svg.appendChild(makeSvgEl(doc, "circle", { cx: last[0]!, cy: last[1]!, r: 2, fill: "#0f172a" }));
            } else {
              svg.appendChild(makeSvgEl(doc, "line", { x1: 2, y1: sh - 3, x2: sw - 2, y2: sh - 3, stroke: "#cbd5e1", "stroke-dasharray": "2 2" }));
            }
            kpi.appendChild(svg);
            kpis.appendChild(kpi);
          }
          card.appendChild(kpis);
        }

        // Sortable data table via strict DOM nodes with accessible aria-sort & keyboard controls.
        const sortedRows = this.#sortCol
          ? [...ds.rows].sort((a, b) => {
              const va = a[this.#sortCol];
              const vb = b[this.#sortCol];
              const na = toFiniteNumber(va);
              const nb = toFiniteNumber(vb);
              const cmp = na !== null && nb !== null ? na - nb : String(va ?? "").localeCompare(String(vb ?? ""));
              return this.#sortDir === "desc" ? -cmp : cmp;
            })
          : ds.rows;
        const wrap = makeEl(doc, "div", "wrap");
        const tbl = makeEl(doc, "table");
        const thead = makeEl(doc, "thead");
        const htr = makeEl(doc, "tr");
        for (const c of cols) {
          const arrow = this.#sortCol === c ? (this.#sortDir === "asc" ? " ▲" : " ▼") : "";
          const th = makeEl(doc, "th", isNumericColumn(ds.rows, c) ? "num" : undefined, `${c}${arrow}`);
          if (typeof th.setAttribute === "function") {
            th.setAttribute("aria-sort", this.#sortCol === c ? (this.#sortDir === "asc" ? "ascending" : "descending") : "none");
            th.setAttribute("tabindex", "0");
            th.setAttribute("role", "button");
          }
          const toggleSort = (): void => {
            if (this.#sortCol === c) this.#sortDir = this.#sortDir === "asc" ? "desc" : "asc";
            else { this.#sortCol = c; this.#sortDir = "asc"; }
            this.#render();
          };
          if (typeof th.addEventListener === "function") {
            th.addEventListener("click", toggleSort);
            th.addEventListener("keydown", (ev) => {
              if (ev?.key === "Enter" || ev?.key === " ") {
                ev.preventDefault?.();
                toggleSort();
              }
            });
          }
          htr.appendChild(th);
        }
        thead.appendChild(htr);
        tbl.appendChild(thead);

        const tbody = makeEl(doc, "tbody");
        for (const r of sortedRows.slice(0, limit)) {
          const tr = makeEl(doc, "tr");
          for (const c of cols) {
            const v = r[c];
            const numeric = (toFiniteNumber(v) !== null && typeof v !== "string") || extractUnsafeBigInt(v) !== null;
            const text = v === null || v === undefined ? "∅" : typeof v === "object" ? JSON.stringify(v) : String(v);
            tr.appendChild(makeEl(doc, "td", numeric ? "num" : undefined, text));
          }
          tbody.appendChild(tr);
        }
        tbl.appendChild(tbody);
        wrap.appendChild(tbl);
        card.appendChild(wrap);

        // Clickable provenance `<details>` drawer built strictly with textContent.
        const prov = ds.provenance;
        const rcpt = prov.receipt ?? active.receipt;
        const rcptBadge = formatReceiptSummary(rcpt);
        const details = makeEl(doc, "details", "prov");
        details.appendChild(
          makeEl(
            doc,
            "summary",
            undefined,
            `Provenance · ${prov.queryId}${rcptBadge ? ` · receipt ${rcptBadge.short}` : ""}`,
          ),
        );
        const dl = makeEl(doc, "dl");
        const addProv = (k: string, v: string | undefined): void => {
          if (v === undefined || v === "") return;
          dl.appendChild(makeEl(doc, "dt", undefined, k));
          dl.appendChild(makeEl(doc, "dd", undefined, v));
        };
        addProv("queryId", prov.queryId);
        addProv("planHash", prov.planHash);
        addProv("compilerVersion", prov.compilerVersion);
        addProv("asOf", prov.asOf);
        if (active.bundleHash) addProv("bundleHash", `${active.bundleHash}${active.bundleVerified ? " (verified)" : ""}`);
        if (rcpt && rcptBadge) {
          addProv("receipt", rcptBadge.text);
          addProv("receiptHash", rcpt.receiptHash);
          addProv("algorithm", rcpt.algorithm);
          if (rcpt.keyId) addProv("keyId", rcpt.keyId);
          if (rcpt.issuedAt) addProv("issuedAt", rcpt.issuedAt);
        } else if (prov.receiptVerified) {
          addProv("receipt", "verified");
        }
        const causal = formatCausalSummary(prov.causal);
        if (causal) addProv("causal", causal.text);
        const ledger = formatLedgerSummary(prov.ledger);
        if (ledger) addProv("ledger", ledger);
        details.appendChild(dl);
        if (prov.sql) details.appendChild(makeEl(doc, "pre", undefined, prov.sql));
        card.appendChild(details);

        root.appendChild(card);
      }
    }

    g.customElements.define(tagName, ChdfExploreElement);
    return Object.freeze({ tagName, defined: true, alreadyDefined: false });
  },
);
