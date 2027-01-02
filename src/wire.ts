// From a compiled query to what a ClickHouse client sends (spec §9.2; L8/wire).
// Canonical text becomes the escaped wire text the server parses; credentials
// travel in headers only; large requests switch to multipart/form-data.

import type { Auth, ChDtype } from "../spec/contracts.ts";
import { typeText } from "./classify.ts";
import { civilDate, daysFromCivil, geoWireDtype, instantISO, instantWire as rawInstantWire, parseDtype } from "./dtype.ts";
import { ChdfError, fail, notYet } from "./errors.ts";
import { validateTraceparent } from "./http-wire.ts";
import type { BoundParam, ParamInfo } from "./sql.ts";
import type { Canonical } from "./value.ts";

export { civilDate, daysFromCivil, instantISO };

export function instantWire(ticks: bigint, precision: number): string {
  try {
    return rawInstantWire(ticks, precision);
  } catch (err) {
    fail("E-TYPE", err instanceof Error ? err.message : String(err));
  }
}

/** Validate a parameter type string against the type grammar before it reaches SQL (L8, §9.2). */
export function validateParamType(type: string): void {
  typeText(type);
}

export type WireParamValue = string | null | readonly WireParamValue[];

function unwrapDtype(d: ChDtype): ChDtype {
  let cur = d;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") cur = cur.inner;
  return cur;
}

function hasNullInFloat(value: Canonical, rawItemType: string): boolean {
  if (!Array.isArray(value)) return false;
  if (/^Float/.test(rawItemType)) return value.includes(null);
  const sub = /^Array\((.*)\)$/.exec(rawItemType)?.[1];
  return sub !== undefined && value.some((el) => hasNullInFloat(el, sub));
}

function scalarWire(d: ChDtype, value: string): string {
  if (d.kind === "datetime64") return instantWire(BigInt(value), d.precision);
  if (d.kind === "datetime") return instantWire(BigInt(value), 0);
  if (d.kind === "date") {
    const days = BigInt(value);
    const cd = civilDate(days);
    if (daysFromCivil(cd.year, cd.month, cd.day) !== days) fail("E-TYPE", `Bound date ${value} failed calendar round-trip.`);
    return cd.text;
  }
  return value;
}

function compositeWire(d: ChDtype, value: Canonical): string {
  if (value === null) return "NULL";
  const base = unwrapDtype(d);
  if (base.kind === "geo" && base.geo !== "Geometry") {
    return compositeWire(geoWireDtype(base.geo), value);
  }
  if (base.kind === "array") {
    if (!Array.isArray(value)) fail("E-TYPE", "Bound Array parameter value must be a canonical array.");
    const items = value as readonly Canonical[];
    return `[${items.map((el) => compositeWire(base.item, el)).join(",")}]`;
  }
  if (base.kind === "tuple") {
    if (!Array.isArray(value) || value.length !== base.elements.length) {
      fail("E-TYPE", `Bound Tuple parameter value expected an array of length ${base.elements.length}.`);
    }
    const items = value as readonly Canonical[];
    return `(${items.map((el, i) => compositeWire(base.elements[i]!.dtype, el)).join(",")})`;
  }
  if (base.kind === "map") {
    if (!Array.isArray(value)) fail("E-TYPE", "Bound Map parameter value must be a canonical array of [key, value] pairs.");
    const entries = value as readonly unknown[];
    return `{${entries
      .map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          fail("E-TYPE", "Bound Map parameter entry must be a [key, value] tuple.");
        }
        const [k, v] = entry as unknown as readonly [Canonical, Canonical];
        return `${compositeWire(base.key, k)}:${compositeWire(base.value, v)}`;
      })
      .join(",")}}`;
  }
  if (typeof value !== "string") {
    fail("E-TYPE", `Bound scalar wire value for ${base.kind} must be a canonical string.`);
  }
  const text = scalarWire(base, value);
  if (base.kind === "int" || base.kind === "decimal" || base.kind === "bool") return text;
  if (base.kind === "float") {
    return text === "NaN" ? "nan" : text === "Infinity" ? "inf" : text === "-Infinity" ? "-inf" : text;
  }
  // Use doubled single quotes (`''`) and leave `\`, `\n`, `\t`, `\0` raw so `paramText()` and
  // `chdb.queryBind()` each escape backslashes/control characters once without double-escaping (ADR 0265).
  return `'${text.replaceAll("'", "''")}'`;
}

function one(type: string, value: Canonical): WireParamValue {
  validateParamType(type);
  if (value === null) return null;
  if (typeof value !== "string" && !Array.isArray(value)) {
    fail("E-TYPE", `Bound parameter value for ${type} must be a canonical string, array, or null.`);
  }
  const d = unwrapDtype(parseDtype(type));
  if (d.kind === "tuple" || d.kind === "map" || (d.kind === "geo" && d.geo !== "Geometry")) {
    return compositeWire(d, value);
  }
  const array = /^Array\((.*)\)$/.exec(type);
  if (typeof value !== "string") {
    if (!array) fail("E-TYPE", `Scalar parameter of type ${type} cannot take an array value.`);
    const item = array[1]!;
    if (hasNullInFloat(value, item)) notYet(`NULL in a list bound as ${type}`);
    const itemD = unwrapDtype(parseDtype(item));
    let leafD = itemD;
    while (leafD.kind === "array") leafD = unwrapDtype(leafD.item);
    if (
      leafD.kind === "int" ||
      leafD.kind === "float" ||
      leafD.kind === "decimal" ||
      leafD.kind === "bool" ||
      leafD.kind === "tuple" ||
      leafD.kind === "map" ||
      (leafD.kind === "geo" && leafD.geo !== "Geometry")
    ) {
      return compositeWire(d, value);
    }
    return Object.freeze(value.map((v) => one(item, v)));
  }
  if (d.kind === "array") {
    fail("E-TYPE", `Array parameter of type ${type} requires a canonical array value, not a raw string.`);
  }
  return scalarWire(d, value);
}

function zeroForDtype(d: ChDtype): Canonical {
  const base = unwrapDtype(d);
  if (base.kind === "geo") return base.geo === "Geometry" ? null : zeroForDtype(geoWireDtype(base.geo));
  if (base.kind === "array" || base.kind === "map") return [];
  if (base.kind === "tuple") return base.elements.map((el) => zeroForDtype(el.dtype));
  return base.kind === "enum" ? base.members[0]![0] : base.kind === "bool" ? "false" : base.kind === "string" ? "" : base.kind === "uuid" ? "00000000-0000-0000-0000-000000000000" : base.kind === "ipv4" ? "0.0.0.0" : base.kind === "ipv6" ? "::" : "0";
}

/**
 * A value the type holds, for a parameter that is omitted: the server reads every substitution, and uses this one
 * for nothing (spec §10).
 */
export function zeroWireValue(type: string): Canonical {
  if (type.startsWith("Array(")) return [];
  return zeroForDtype(parseDtype(type));
}

/**
 * The parameters of a compiled query, by name, in the text form the server reads. An optional parameter the
 * query leaves unbound is omitted (S26): its presence flag is sent as 0, and with it a value of its type.
 */
export function wireParams(query: { readonly params: readonly BoundParam[]; readonly unbound?: readonly ParamInfo[] }): Readonly<Record<string, WireParamValue>> {
  const out: Record<string, WireParamValue> = {};
  for (const p of query.params) out[p.name] = one(p.type, p.value);
  for (const p of query.unbound ?? []) {
    if (p.required) continue;
    out[`_chdf_set_${p.name}`] = "0";
    out[p.name] = one(p.type, zeroWireValue(p.type));
  }
  return Object.freeze(out);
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
  if (Array.isArray(value) || value instanceof Map) return nestedWire(value);
  return escapeWire(String(value), false);
}

/** Maximum encoded URL length before switching to multipart/form-data (§9.2). */
export const MULTIPART_THRESHOLD = 4096;

/** Default HTTP multipart external table payload limits (bytes and rows; ADR 0247). */
export const DEFAULT_MAX_EXTERNAL_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_EXTERNAL_ROWS = 100_000;

export interface ExternalTableWirePart {
  readonly name: string;
  readonly structure: string;
  readonly format: "JSONEachRow" | "RowBinary";
  readonly body: Uint8Array;
  readonly rowCount: number;
  readonly hash: string;
}

const EXT_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const EXT_BAD_RE = /^(?:query(?:_id)?|database|user|password|readonly|session_(?:id|check|timeout)|quota_key|role|(?:default_)?format|extremes|__proto__|constructor|prototype|param_.*)|_(?:structure|format|types)$/;

/** Strictly validate an external table name for HTTP multipart and SQL identifier safety (L8). */
export const validateExternalTableName = (raw: unknown): string =>
  typeof raw === "string" && EXT_NAME_RE.test(raw) && !EXT_BAD_RE.test(raw) ? raw : fail("E-NAME", `Invalid external table name ${JSON.stringify(raw)}.`);

/** Validate non-negative safe integer external table cap. */
export const validateExternalCap = (raw: unknown, label: string): number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : fail("E-TYPE", `${label} must be a non-negative integer.`);

/** Enforce external table byte and row budgets, throwing E-BUDGET when exceeded (ADR 0247). */
export function checkExternalBudgets(parts: readonly ExternalTableWirePart[], maxBytes = DEFAULT_MAX_EXTERNAL_BYTES, maxRows = DEFAULT_MAX_EXTERNAL_ROWS): void {
  let bytes = 0, rows = 0;
  for (const p of parts) {
    if ((rows += p.rowCount) > maxRows) fail("E-BUDGET", `External table rows (${rows}) > ${maxRows}.`);
    if ((bytes += p.body.byteLength) > maxBytes) fail("E-BUDGET", `External table bytes (${bytes}) > ${maxBytes}.`);
  }
}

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

const FORBIDDEN_HEADER_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const checkAuthStr = (v: unknown, label: string): string => {
  if (typeof v !== "string" || /[\r\n\0]/.test(v)) {
    fail("E-TYPE", `${label} must be a single-line string without CR, LF, or NUL.`);
  }
  return v;
};

/** Build §9.2 headers-only authentication headers (never URL credentials). */
export async function authHeaders(auth?: Auth, forceRefresh = false): Promise<Record<string, string>> {
  const headers = Object.create(null) as Record<string, string>;
  if (auth) {
    if ("basic" in auth) {
      const user = checkAuthStr(auth.basic.user, "auth.basic.user");
      const password = checkAuthStr(auth.basic.password, "auth.basic.password");
      headers["authorization"] = `Basic ${base64Utf8(`${user}:${password}`)}`;
    } else if ("user" in auth) {
      const user = checkAuthStr(auth.user, "auth.user");
      const password = checkAuthStr(auth.password, "auth.password");
      headers["authorization"] = `Basic ${base64Utf8(`${user}:${password}`)}`;
    } else if ("headers" in auth) {
      headers["x-clickhouse-user"] = checkAuthStr(auth.headers.user, "auth.headers.user");
      headers["x-clickhouse-key"] = checkAuthStr(auth.headers.key, "auth.headers.key");
    } else if ("token" in auth) {
      if (typeof auth.token === "string") {
        const tok = checkAuthStr(auth.token, "auth.token");
        if (!tok) fail("E-TYPE", "auth.token must be a non-empty string.");
        headers["authorization"] = `Bearer ${tok}`;
      } else if (typeof auth.token === "function") {
        const rawTok = forceRefresh ? await auth.token({ forceRefresh: true }) : await auth.token();
        const tok = checkAuthStr(rawTok, "auth.token()");
        if (!tok) fail("E-TYPE", "auth.token() must return a non-empty string.");
        headers["authorization"] = `Bearer ${tok}`;
      } else {
        fail("E-TYPE", "auth.token must be a string or a function returning a string.");
      }
    }
  }
  return headers;
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RESERVED_HEADERS = new Set([
  "authorization",
  "x-clickhouse-user",
  "x-clickhouse-key",
  "content-type",
  "content-length",
  "host",
  "accept-encoding",
]);

/**
 * Validate custom HTTP headers (§9.2, decision 0134): rejects non-objects, invalid
 * header tokens, CRLF/NUL characters, and attempts to override auth or transport headers.
 */
export function validateHeaders(raw: unknown, label = "headers"): Readonly<Record<string, string>> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail("E-TYPE", `${label} must be a plain object mapping header names to strings.`);
  }
  const out = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (FORBIDDEN_HEADER_KEYS.has(k) || FORBIDDEN_HEADER_KEYS.has(lower) || !HEADER_NAME_RE.test(k)) {
      fail("E-TYPE", `Invalid HTTP header name ${JSON.stringify(k)} in ${label}.`);
    }
    if (RESERVED_HEADERS.has(lower)) {
      fail("E-TYPE", `Header ${JSON.stringify(k)} is managed by chdf and cannot be set in ${label}.`, {
        suggestion: "Use ConnectOptions.auth for credentials; content-type and compression headers are managed automatically.",
      });
    }
    if (typeof v !== "string" || /[\r\n\0]/.test(v)) {
      fail("E-TYPE", `HTTP header ${JSON.stringify(k)} in ${label} must be a single-line string without CR, LF, or NUL.`);
    }
    out[lower] = v;
  }
  return Object.freeze(out);
}

/** Validate a default database name before sending it as an HTTP parameter/header (L8). */
export function validateDatabaseName(raw: unknown, label = "database"): string {
  if (typeof raw !== "string" || raw.trim().length === 0 || /[\r\n\0]/.test(raw)) {
    fail("E-TYPE", `${label} must be a non-empty single-line string without CR, LF, or NUL.`);
  }
  return raw;
}

/** Build a §9.2 HTTP request: POST with SQL in body (or multipart when URL exceeds threshold or paramsInBody), headers-only auth, redirect: "error". */
export async function encodeHttpRequest(options: {
  readonly baseUrl: URL;
  readonly sql: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly settings?: Readonly<Record<string, string>>;
  readonly database?: string;
  readonly queryId?: string;
  readonly auth?: Auth;
  readonly headers?: Readonly<Record<string, string>>;
  readonly traceparent?: string;
  readonly forceRefresh?: boolean;
  readonly paramsInBody?: boolean;
  readonly multipartThreshold?: number;
  readonly externalTables?: readonly ExternalTableWirePart[];
  readonly maxExternalBytes?: number;
  readonly maxExternalRows?: number;
}): Promise<EncodedHttpRequest> {
  const extTables = options.externalTables;
  if (extTables?.length) {
    for (const ext of extTables) validateExternalTableName(ext.name);
    checkExternalBudgets(extTables, options.maxExternalBytes, options.maxExternalRows);
  }
  const custom = options.headers ? validateHeaders(options.headers) : undefined;
  const authHdrs = await authHeaders(options.auth, options.forceRefresh);
  const headers: Record<string, string> = { ...(custom ?? {}), ...authHdrs };
  if (options.traceparent !== undefined) {
    headers["traceparent"] = validateTraceparent(options.traceparent)!;
  }

  const pairs: [string, string][] = [];
  if (options.database !== undefined) {
    const db = validateDatabaseName(options.database, "connect({ database })");
    headers["x-clickhouse-database"] = db;
    pairs.push(["database", db]);
  }
  if (options.queryId) pairs.push(["query_id", options.queryId]);
  if (options.settings) {
    for (const [k, v] of Object.entries(options.settings)) pairs.push([k, v]);
  }
  const paramEntries = options.params ? Object.entries(options.params) : [];
  for (const [k, v] of paramEntries) pairs.push([`param_${k}`, paramText(v)]);

  const path = options.baseUrl.pathname || "/";
  const originPath = `${options.baseUrl.protocol}//${options.baseUrl.host}${path}`;
  const threshold = options.multipartThreshold ?? MULTIPART_THRESHOLD;
  const forceMultipart = (options.paramsInBody === true && paramEntries.length > 0) || Boolean(extTables?.length);
  // encodeURIComponent never shortens a valid UTF-16 string, so raw length + delimiter bytes is an exact lower bound.
  let minUrlLength = originPath.length;
  if (pairs.length > 0) {
    minUrlLength += 2 * pairs.length;
    for (let i = 0; i < pairs.length; i++) {
      minUrlLength += pairs[i]![0].length + pairs[i]![1].length;
    }
  }
  let fullUrl = "";
  let useMultipart = forceMultipart || minUrlLength > threshold;
  if (!useMultipart) {
    const queryString = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    fullUrl = queryString ? `${originPath}?${queryString}` : originPath;
    useMultipart = fullUrl.length > threshold;
  }

  if (useMultipart) {
    // Switch to multipart/form-data: query + settings + params in form fields (ClickHouse HTTP multipart protocol).
    // Keep one lightweight parameter on the URL so servers with a `/play` redirect on bare `POST /` do not 302.
    let multipartUrl = originPath;
    let hoistedKey: string | undefined;
    if (options.queryId) {
      hoistedKey = "query_id";
      multipartUrl = `${originPath}?query_id=${encodeURIComponent(options.queryId)}`;
    } else if (
      options.settings &&
      Object.prototype.hasOwnProperty.call(options.settings, "wait_end_of_query") &&
      options.settings["wait_end_of_query"] !== undefined
    ) {
      hoistedKey = "wait_end_of_query";
      multipartUrl = `${originPath}?wait_end_of_query=${encodeURIComponent(options.settings["wait_end_of_query"])}`;
    }
    const form = new FormData();
    form.append("query", options.sql);
    for (const [k, v] of pairs) {
      if (k === hoistedKey) continue;
      form.append(k, v);
    }
    if (extTables?.length) {
      for (const ext of extTables) {
        form.append(`${ext.name}_structure`, ext.structure);
        form.append(`${ext.name}_format`, ext.format);
        form.append(ext.name, new Blob([ext.body as BlobPart], { type: "application/octet-stream" }), ext.name);
      }
    }
    return { url: multipartUrl, method: "POST", headers, body: form, redirect: "error", multipart: true };
  }

  headers["content-type"] = "text/plain; charset=utf-8";
  return { url: fullUrl, method: "POST", headers, body: options.sql, redirect: "error", multipart: false };
}

/**
 * Execute `fetch()` enforcing `redirect: "error"` across standard runtimes and Edge Workers.
 * Some `workerd` versions throw `TypeError` on `redirect: "error"`; fall back to `redirect: "manual"`
 * and explicitly reject any `3xx` or `"opaqueredirect"` response with `E-NETWORK` (§9.2, decision 0147).
 */
export async function fetchWithRedirectBlock(
  doFetch: typeof globalThis.fetch,
  input: RequestInfo | URL,
  init: RequestInit,
): Promise<Response> {
  let res: Response;
  try {
    res = await doFetch(input, { ...init, redirect: "error" });
  } catch (err) {
    if (err instanceof TypeError && /redirect/i.test(err.message)) {
      res = await doFetch(input, { ...init, redirect: "manual" });
    } else {
      throw err;
    }
  }
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new ChdfError("E-NETWORK", `Unexpected HTTP redirect (${res.status || "opaque"}) blocked (§9.2).`, {
      retryable: false,
    });
  }
  return res;
}

const predecodedChdbParams = new WeakMap<object, Readonly<Record<string, string | null>>>();

/** @internal Attach pre-decoded HTTP wire parameters from `chdf dev` onto a `TransportRequest` without `RAW_WIRE` (ADR 0265). */
export function attachPredecodedChdbParams(req: object, params: Readonly<Record<string, string | null>>): void {
  predecodedChdbParams.set(req, params);
}

/** @internal Retrieve pre-decoded HTTP wire parameters attached by `chdf dev` onto a `TransportRequest`. */
export function getPredecodedChdbParams(req: object): Readonly<Record<string, string | null>> | undefined {
  return predecodedChdbParams.get(req);
}
