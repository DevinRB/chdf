// From a compiled query to what a ClickHouse client sends (spec §9.2; L8/wire).
// Canonical text becomes the escaped wire text the server parses; credentials
// travel in headers only; large requests switch to multipart/form-data.

import type { Auth } from "../spec/contracts.ts";
import { typeText } from "./classify.ts";
import { fail, notYet } from "./errors.ts";
import { typeOf } from "./load.ts";
import type { BoundParam, ParamInfo } from "./sql.ts";
import type { Canonical } from "./value.ts";

const pad = (n: bigint, width: number): string => {
  const neg = n < 0n;
  const s = (neg ? -n : n).toString().padStart(width, "0");
  return neg ? `-${s}` : s;
};

/**
 * Days since 1970-01-01 to civil `YYYY-MM-DD`, in pure integers (Howard Hinnant's
 * days-to-civil arithmetic), so no clock and no `Date` is asked (L10) and nothing rounds (L5).
 */
export function civilDate(days: bigint): { readonly year: bigint; readonly month: bigint; readonly day: bigint; readonly text: string } {
  const z = days + 719_468n;
  const era = (z >= 0n ? z : z - 146_096n) / 146_097n;
  const doe = z - era * 146_097n;
  const yoe = (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = yoe + era * 400n + (month <= 2n ? 1n : 0n);
  return { year, month, day, text: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` };
}

/** Inverse of `civilDate`: civil date back to days since 1970-01-01, for calendar round-trip validation (§9.2). */
export function daysFromCivil(year: bigint, month: bigint, day: bigint): bigint {
  const y = month <= 2n ? year - 1n : year;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n;
  const doy = (153n * (month > 2n ? month - 3n : month + 9n) + 2n) / 5n + day - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146_097n + doe - 719_468n;
}

/**
 * An instant as the text the server reads in a slot typed in UTC: `YYYY-MM-DD hh:mm:ss`, and the fraction at the
 * precision of the type. Passes a calendar round-trip check before sending (§9.2).
 */
export function instantWire(ticks: bigint, precision: number): string {
  const unit = 10n ** BigInt(precision);
  let seconds = ticks / unit;
  let fraction = ticks % unit;
  if (fraction < 0n) { fraction += unit; seconds -= 1n; }
  let days = seconds / 86_400n;
  let rest = seconds % 86_400n;
  if (rest < 0n) { rest += 86_400n; days -= 1n; }
  const d = civilDate(days);
  if (daysFromCivil(d.year, d.month, d.day) !== days) fail("E-TYPE", `Bound instant ${ticks} failed calendar round-trip.`);
  const text = `${d.text} ${pad(rest / 3600n, 2)}:${pad((rest / 60n) % 60n, 2)}:${pad(rest % 60n, 2)}`;
  return precision ? `${text}.${pad(fraction, precision)}` : text;
}

/** Format an instant as strict ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SS(.frac)?Z`), pure integers (L5, L10). */
export function instantISO(ticks: bigint, precision: number): string {
  return `${instantWire(ticks, precision).replace(" ", "T")}Z`;
}

/** Validate a parameter type string against the type grammar before it reaches SQL (L8, §9.2). */
export function validateParamType(type: string): void {
  typeText(type);
}

const RAW_WIRE = Symbol("rawWire");

function one(type: string, value: Canonical): unknown {
  validateParamType(type);
  if (value === null) return null;
  if (/^Array\(Tuple\(/.test(type) && typeof value === "string") return { [RAW_WIRE]: value };
  const array = /^Array\((.*)\)$/.exec(type);
  if (typeof value !== "string") {
    const item = array ? array[1]! : type;
    if (/^Float/.test(item) && value.includes(null)) notYet(`NULL in a list bound as ${type}`);
    if (/^(U?Int|Float|Decimal|Bool)/.test(item)) return `[${value.map((v) => (v === null ? "NULL" : String(v))).join(",")}]`;
    return value.map((v) => one(item, v));
  }
  const precise = /^DateTime64\((\d)/.exec(type);
  if (precise) return instantWire(BigInt(value), Number(precise[1]));
  if (type.startsWith("DateTime")) return instantWire(BigInt(value), 0);
  if (type === "Date" || type === "Date32") {
    const days = BigInt(value);
    const d = civilDate(days);
    if (daysFromCivil(d.year, d.month, d.day) !== days) fail("E-TYPE", `Bound date ${value} failed calendar round-trip.`);
    return d.text;
  }
  return value;
}

/**
 * A value the type holds, for a parameter that is omitted: the server reads every substitution, and uses this one
 * for nothing (spec §10).
 */
function zero(type: string): Canonical {
  if (type.startsWith("Array(")) return [];
  const { kind, labels } = typeOf(type);
  return kind === "enum" ? labels![0]! : kind === "bool" ? "false" : kind === "string" ? "" : kind === "uuid" ? "00000000-0000-0000-0000-000000000000" : kind === "ip" ? (type === "IPv4" ? "0.0.0.0" : "::") : "0";
}

/**
 * The parameters of a compiled query, by name, in the text form the server reads. An optional parameter the
 * query leaves unbound is omitted (S26): its presence flag is sent as 0, and with it a value of its type.
 */
export function wireParams(query: { readonly params: readonly BoundParam[]; readonly unbound?: readonly ParamInfo[] }): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const p of query.params) out[p.name] = one(p.type, p.value);
  for (const p of query.unbound ?? []) {
    if (p.required) continue;
    out[`_chdf_set_${p.name}`] = "0";
    out[p.name] = one(p.type, zero(p.type));
  }
  return out;
}

const WIRE_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
  "\0": "\\0",
  "\b": "\\b",
  "\f": "\\f",
};

const escapeWire = (text: string, quote: boolean): string =>
  text.replace(quote ? /[\\\t\n\r\0\b\f']/g : /[\\\t\n\r\0\b\f]/g, (c) => (c === "'" ? "\\'" : WIRE_ESCAPES[c]!));

const nestedWire = (value: unknown): string => {
  if (value === null || value === undefined) return "NULL";
  if (Array.isArray(value)) return `[${value.map(nestedWire).join(",")}]`;
  if (value instanceof Map) {
    const entries = [...value.entries()].map(([k, v]) => `${nestedWire(k)}:${nestedWire(v)}`);
    return `{${entries.join(",")}}`;
  }
  return `'${escapeWire(String(value), true)}'`;
};

/**
 * One parameter value as ClickHouse's escaped text form for `param_<name>` (§9.2, L8/wire):
 * - NULL is `\N`
 * - backslash, tab, newline, carriage return, NUL, backspace, formfeed are escaped
 * - a literal `\N` string becomes `\\N` so the server never confuses it with NULL
 * - Array / Map elements are quoted inside the composite before outer escaping
 */
export function paramText(value: unknown): string {
  if (value === null || value === undefined) return "\\N";
  if (typeof value === "object" && RAW_WIRE in (value as Record<symbol, unknown>)) return (value as Record<symbol, string>)[RAW_WIRE]!;
  if (Array.isArray(value) || value instanceof Map) return nestedWire(value);
  return escapeWire(String(value), false);
}

/** Maximum encoded URL length before switching to multipart/form-data (§9.2). */
export const MULTIPART_THRESHOLD = 4096;

/** Browser-safe UTF-8 to base64 without Node Buffer. */
function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/** Validate a connection base URL (§9.2): no query string, valid http(s) origin. */
export function validateBaseUrl(raw: string): URL {
  if (typeof raw !== "string" || !raw) fail("E-TYPE", "connect({ url }) needs a URL string.");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    fail("E-TYPE", `Invalid ClickHouse URL: ${JSON.stringify(raw)}.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("E-TYPE", `ClickHouse URL must use http: or https:, not ${parsed.protocol}`);
  }
  if (parsed.search) {
    fail("E-TYPE", "A connection base URL must not carry a query string (§9.2).", { suggestion: "Pass settings via options instead of the URL." });
  }
  if (parsed.username || parsed.password) {
    fail("E-TYPE", "Credentials must travel in auth headers, never in the URL (§9.2).", { suggestion: "Pass { auth: { basic: { user, password } } }." });
  }
  return parsed;
}

export interface EncodedHttpRequest {
  readonly url: string;
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | FormData;
  readonly redirect: "error";
  readonly multipart: boolean;
}

/** Build a §9.2 HTTP request: POST with SQL in body (or multipart when URL exceeds threshold), headers-only auth, redirect: "error". */
export async function encodeHttpRequest(options: {
  readonly baseUrl: URL;
  readonly sql: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly settings?: Readonly<Record<string, string>>;
  readonly queryId?: string;
  readonly auth?: Auth;
  readonly multipartThreshold?: number;
}): Promise<EncodedHttpRequest> {
  const headers: Record<string, string> = {};
  if (options.auth) {
    if ("basic" in options.auth) {
      headers["authorization"] = `Basic ${base64Utf8(`${options.auth.basic.user}:${options.auth.basic.password}`)}`;
    } else if ("headers" in options.auth) {
      headers["x-clickhouse-user"] = options.auth.headers.user;
      headers["x-clickhouse-key"] = options.auth.headers.key;
    } else if ("token" in options.auth) {
      const tok = await options.auth.token();
      headers["authorization"] = `Bearer ${tok}`;
    }
  }

  const pairs: [string, string][] = [];
  if (options.queryId) pairs.push(["query_id", options.queryId]);
  if (options.settings) {
    for (const [k, v] of Object.entries(options.settings)) pairs.push([k, v]);
  }
  if (options.params) {
    for (const [k, v] of Object.entries(options.params)) pairs.push([`param_${k}`, paramText(v)]);
  }

  const path = options.baseUrl.pathname.endsWith("/") ? options.baseUrl.pathname : `${options.baseUrl.pathname}/`;
  const originPath = `${options.baseUrl.protocol}//${options.baseUrl.host}${path}`;
  const queryString = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
  const fullUrl = queryString ? `${originPath}?${queryString}` : originPath;
  const threshold = options.multipartThreshold ?? MULTIPART_THRESHOLD;

  if (fullUrl.length > threshold) {
    // Switch to multipart/form-data: query + settings + params in form fields (ClickHouse HTTP multipart protocol).
    const form = new FormData();
    form.append("query", options.sql);
    for (const [k, v] of pairs) form.append(k, v);
    return { url: originPath, method: "POST", headers, body: form, redirect: "error", multipart: true };
  }

  headers["content-type"] = "text/plain; charset=utf-8";
  return { url: fullUrl, method: "POST", headers, body: options.sql, redirect: "error", multipart: false };
}
