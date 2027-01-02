// Local watch loop and Neon-Local-style localhost HTTP proxy (`chdf dev`, Wave F6, ADR 0248).
//
// Node-only dev server: never imported by browser/isomorphic entry points (`index`, `sealed`, `seal`, `ddl`, `packs/*`).
// Supports:
// - Embedded `connectLocal()` (when `url` is omitted) or remote proxy (`url` supplied)
// - Applying `--ddl <file>` and `--seed <file>` (JSON snapshot or SQL DDL)
// - Debounced `fs.watch` hot reload sealing exported `Frame` queries into `createSealedHandler`
// - Optional MV deploy latency guard (`--guard`) via `checkMvLatencyGuard`
// - Built-in `/health`, `/__chdf/status`, `/__chdf/manifest`, `/ping`, `/q/*`, optional `/mcp`, and remote proxy fallback

import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Auth, Catalog, CatalogSnapshot, ParameterOptions, SealManifest } from "../spec/contracts.ts";
import { catalog } from "./catalog.ts";
import { connectLocal } from "./chdb.ts";
import { connectImpl as connect, connectionTransport } from "./connect.ts";
import { executeDdlStatements, seedCatalog } from "./ddl.ts";
import { ChdfError, fail } from "./errors.ts";
import { isFrame } from "./frame.ts";
import { randomQueryId } from "./http-wire.ts";
import { createMcpHandler } from "./mcp.ts";
import { checkMvLatencyGuard, synthesizeMv, type MvLatencyGuardLimits, type MvLatencyGuardResult, type MvLatencyGuardSample, type MvLatencyGuardSpec } from "./mv.ts";
import { IR_VERSION } from "./plan.ts";
import { fromDdl } from "./pull.ts";
import { seal } from "./seal.ts";
import { createSealedHandler } from "./sealed.ts";
import { sha256Hex } from "./sha256.ts";
import { COMPILER_VERSION } from "./sql.ts";
import { attachPredecodedChdbParams, authHeaders, fetchWithRedirectBlock, validateBaseUrl } from "./wire.ts";

export interface DevServerOptions {
  /** Bind port (`0` selects an ephemeral free port; CLI defaults to `8124`). */
  readonly port?: number;
  /** Bind host (default `"127.0.0.1"`). */
  readonly host?: string;
  /** Force embedded `connectLocal()` mode (cannot be combined with `url`). */
  readonly local?: boolean;
  /** Remote ClickHouse HTTP URL to proxy; omitted boots embedded `connectLocal()`. */
  readonly url?: string;
  /** Optional auth credentials when proxying `--url`. */
  readonly auth?: Auth;
  /** Optional embedded `chdb` database path (default `":memory:"`). */
  readonly path?: string;
  /** Optional path to SQL DDL file executed at startup (and re-run only when modified). */
  readonly ddl?: string;
  /** Optional path to catalog snapshot (`.json`) or SQL DDL (`.sql`/`.ddl`) passed to `seedCatalog()`. */
  readonly seed?: string;
  /** Optional path to TypeScript/JavaScript query module sealed into `/q/*` routes. */
  readonly queries?: string;
  /** Optional catalog snapshot object or file path for factory queries. */
  readonly snapshot?: string | CatalogSnapshot;
  /** Mount Streamable HTTP MCP endpoint at `/mcp` (default `false`). */
  readonly mcp?: boolean;
  /** Watch query/DDL/seed/snapshot files for changes (default `true` when any file is supplied). */
  readonly watch?: boolean;
  /** Run `checkMvLatencyGuard` on MV specs / eligible queries during boot and reload (default `false`). */
  readonly guard?: boolean;
  /** Debounce delay for `fs.watch` events in milliseconds (default `80`). */
  readonly watchDebounceMs?: number;
  /** Maximum HTTP request body size in bytes (default `16 MiB`; oversized requests fail with HTTP `413`). */
  readonly maxBodyBytes?: number;
  /** Optional abort signal triggering clean shutdown. */
  readonly signal?: AbortSignal;
  /** Optional logger for startup/reload messages. */
  readonly log?: (message: string) => void;
  /** Optional logger for non-fatal reload errors. */
  readonly logError?: (message: string) => void;
}

export interface DevServerQuerySummary {
  readonly alias: string;
  readonly hash: string;
  readonly route: string;
}

export interface DevServerGuardEntry extends MvLatencyGuardResult {
  readonly name: string;
}

export interface DevServerStatus {
  readonly ok: boolean;
  readonly mode: "local" | "proxy";
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly queries: readonly DevServerQuerySummary[];
  readonly reloadCount: number;
  readonly lastReloadAt: string | undefined;
  readonly lastError: string | undefined;
  readonly mvGuards: readonly DevServerGuardEntry[];
  readonly mcpEnabled: boolean;
  readonly watching: boolean;
}

export interface DevServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly mode: "local" | "proxy";
  reload(): Promise<DevServerStatus>;
  status(): DevServerStatus;
  close(): Promise<void>;
}

/**
 * Split a SQL script into individual statements on `;` outside single quotes, double quotes,
 * backtick identifiers, `--` line comments, and `/* ... *\/` block comments.
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") { i++; continue; }
      if (ch === "'") {
        if (next === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inBacktick) {
      if (ch === "`") {
        if (next === "`") i++;
        else inBacktick = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") { inLineComment = true; i++; continue; }
    if (ch === "/" && next === "*") { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === "`") { inBacktick = true; continue; }
    if (ch === ";") {
      const stmt = sql.slice(start, i).trim();
      if (stmt && !/^(?:--[^\n]*\n?|\s|\/\*[\s\S]*?\*\/)*$/.test(stmt)) out.push(stmt);
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail && !/^(?:--[^\n]*\n?|\s|\/\*[\s\S]*?\*\/)*$/.test(tail)) out.push(tail);
  return out;
}

const RESERVED_MODULE_EXPORTS = new Set(["parameterOptions", "mvSpecs", "mvFrames", "catalog", "db", "__esModule"]);
const FORMAT_SUFFIX_RE = /\s+FORMAT\s+([A-Za-z0-9_]+)\s*;?\s*$/i;
const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*):([^}]+)\}/g;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

class PayloadTooLargeError extends Error {
  readonly limit: number;
  constructor(limit: number) {
    super(`Request body exceeds maximum allowed size of ${limit} bytes.`);
    this.name = "PayloadTooLargeError";
    this.limit = limit;
  }
}

/** Normalize a watched filename across platforms (case-insensitive on macOS/Windows, POSIX separators). */
export function normalizeWatchFilename(name: string, platform: NodeJS.Platform = process.platform): string {
  const base = basename(name.replace(/\\/g, "/"));
  return platform === "win32" || platform === "darwin" ? base.toLowerCase() : base;
}

function parseChdbUrlPath(raw: string): string | undefined {
  if (!/^chdb:\/\//i.test(raw)) return undefined;
  let rest = raw.slice("chdb://".length);
  if (/%[0-9A-Fa-f]{2}/.test(rest)) {
    try {
      rest = decodeURIComponent(rest);
    } catch {
      // Keep raw path when percent-decoding fails.
    }
  }
  return !rest || rest === "memory" || rest === ":memory:" || rest === "/:memory:" ? ":memory:" : rest;
}

async function readNodeBody(req: IncomingMessage, maxBytes = DEFAULT_MAX_BODY_BYTES): Promise<Uint8Array> {
  const rawContentLen = req.headers["content-length"];
  if (typeof rawContentLen === "string" && /^\d+$/.test(rawContentLen.trim())) {
    const declared = Number(rawContentLen.trim());
    if (declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return new Uint8Array(Buffer.concat(chunks, total));
}

function nodeToWebRequest(req: IncomingMessage, baseOrigin: string, bodyBytes: Uint8Array): Request {
  const path = req.url ?? "/";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD" && bodyBytes.byteLength > 0;
  return new Request(`${baseOrigin}${path}`, {
    method,
    headers,
    ...(hasBody ? { body: new Uint8Array(bodyBytes) } : {}),
  });
}

async function writeWebResponse(res: ServerResponse, webResp: Response): Promise<void> {
  res.statusCode = webResp.status;
  const headersWithCookies = webResp.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies = typeof headersWithCookies.getSetCookie === "function" ? headersWithCookies.getSetCookie() : [];
  webResp.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie" && setCookies.length > 0) return;
    res.setHeader(key, value);
  });
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }
  if (!webResp.body) {
    res.end();
    return;
  }
  const reader = webResp.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) res.write(value);
    }
  } finally {
    reader.releaseLock();
    res.end();
  }
}

function jsonHttpResponse(status: number, payload: unknown, extraHeaders?: Readonly<Record<string, string>>): Response {
  return new Response(`${JSON.stringify(payload)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

const UNESCAPE_TSV_MAP: Readonly<Record<string, string>> = {
  "\\": "\\",
  n: "\n",
  r: "\r",
  t: "\t",
  "0": "\0",
  b: "\b",
  f: "\f",
};

function unescapeTsvScalar(raw: string): string {
  if (!raw.includes("\\")) return raw;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const mapped = UNESCAPE_TSV_MAP[raw[i + 1]!];
      if (mapped !== undefined) {
        out += mapped;
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function unescapeCompositeForChdb(raw: string): string {
  if (!raw.includes("\\")) return raw;
  let out = "";
  let inQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (!inQuote) {
      if (ch === "'") inQuote = true;
      out += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1]!;
      if (next === "'") {
        // ClickHouse parses doubled single quotes inside composite string literals,
        // avoiding `\'` which chdb's tsvEscape would otherwise double-escape to `\\'`.
        out += "''";
        i++;
        continue;
      }
      const mapped = UNESCAPE_TSV_MAP[next];
      if (mapped !== undefined) {
        out += mapped;
        i++;
        continue;
      }
    }
    if (ch === "'") inQuote = false;
    out += ch;
  }
  return out;
}

function unwrapOuterType(chType: string): string {
  let s = chType.trim();
  for (;;) {
    if (s.startsWith("Nullable(") && s.endsWith(")")) s = s.slice(9, -1).trim();
    else if (s.startsWith("LowCardinality(") && s.endsWith(")")) s = s.slice(15, -1).trim();
    else if (s.startsWith("SimpleAggregateFunction(") && s.endsWith(")")) {
      const comma = s.indexOf(",");
      if (comma < 0) break;
      s = s.slice(comma + 1, -1).trim();
    } else break;
  }
  return s;
}

function decodeBoundParamValue(raw: string, chType: string): string | null {
  // ClickHouse HTTP paramText encodes SQL NULL as literal `\N` and literal `\N` strings as `\\N`.
  if (raw === "\\N") return null;
  const base = unwrapOuterType(chType);
  const isComposite =
    base.startsWith("Array(") ||
    base.startsWith("Tuple(") ||
    base.startsWith("Map(") ||
    base === "Point" ||
    base === "Ring" ||
    base === "LineString" ||
    base === "MultiPoint" ||
    base === "Polygon" ||
    base === "MultiLineString" ||
    base === "MultiPolygon";
  return isComposite ? unescapeCompositeForChdb(raw) : unescapeTsvScalar(raw);
}

/**
 * Create a Web `fetch` adapter bridging `createSealedHandler()` directly onto an embedded
 * `connectLocal()` transport without exposing an extra ClickHouse HTTP port.
 */
export function createLocalFetchAdapter(conn: unknown): typeof globalThis.fetch {
  const transport = connectionTransport(conn as object);
  if (!transport) fail("E-CAPABILITY", "chdf dev local mode requires a connection backed by a Transport.");
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const parsedUrl = new URL(req.url);
    const contentType = req.headers.get("content-type") ?? "";
    const rawParams = new Map<string, string>();
    const settings: [string, string][] = [];

    for (const [k, v] of parsedUrl.searchParams.entries()) {
      if (k.startsWith("param_")) rawParams.set(k.slice(6), v);
      else if (k === "query" || k === "query_id" || k === "database" || k === "default_format") continue;
      else settings.push([k, v]);
    }

    let sqlText = parsedUrl.searchParams.get("query") ?? "";
    if (!sqlText && req.method !== "GET" && req.method !== "HEAD") {
      if (contentType.includes("multipart/form-data")) {
        const form = await req.formData();
        const qVal = form.get("query");
        if (typeof qVal === "string") sqlText = qVal;
        for (const [fk, fv] of form.entries()) {
          if (fk.startsWith("param_") && typeof fv === "string") rawParams.set(fk.slice(6), fv);
        }
      } else if (contentType.includes("application/x-www-form-urlencoded")) {
        const bodyText = await req.text();
        const form = new URLSearchParams(bodyText);
        sqlText = form.get("query") ?? "";
        for (const [fk, fv] of form.entries()) {
          if (fk.startsWith("param_")) rawParams.set(fk.slice(6), fv);
        }
      } else {
        sqlText = await req.text();
      }
    }

    if (/^\s*KILL\s+QUERY\b/i.test(sqlText)) {
      return new Response("Ok.\n", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    const fmtMatch = FORMAT_SUFFIX_RE.exec(sqlText);
    const formatName = fmtMatch?.[1] ?? parsedUrl.searchParams.get("default_format") ?? "RowBinaryWithNamesAndTypes";
    const codec = formatName.toLowerCase().startsWith("arrow") ? "arrow_stream" : "row_binary";
    const cleanSql = sqlText.replace(FORMAT_SUFFIX_RE, "").trim();
    const wireSql = `${cleanSql}\nFORMAT ${codec === "arrow_stream" ? "ArrowStream" : "RowBinaryWithNamesAndTypes"}`;

    const typeByName = new Map<string, string>();
    for (const m of cleanSql.matchAll(PLACEHOLDER_RE)) {
      typeByName.set(m[1]!, m[2]!);
    }
    const boundParams: { readonly name: string; readonly type: string; readonly value: string | null }[] = [];
    const chdbParams: Record<string, string | null> = Object.create(null);
    for (const [name, rawVal] of rawParams.entries()) {
      const chType = typeByName.get(name) ?? "String";
      const decoded = decodeBoundParamValue(rawVal, chType);
      boundParams.push({ name, type: chType, value: decoded });
      chdbParams[name] = decoded;
    }

    try {
      const transportReq = {
        queryId: parsedUrl.searchParams.get("query_id") ?? randomQueryId("chdf-dev"),
        small: true,
        ...(req.signal ? { signal: req.signal } : {}),
        query: {
          sql: cleanSql,
          wireSql,
          params: boundParams,
          unbound: [],
          schema: [],
          codec,
          settings,
          planHash: "dev",
          compilerVersion: COMPILER_VERSION,
          irVersion: IR_VERSION,
          opaque: [],
          map: [],
          relative: [],
          checks: [],
          ledger: { laws: [], entries: [] },
          format: () => cleanSql,
        } as never,
      };
      attachPredecodedChdbParams(transportReq, Object.freeze(chdbParams));
      const execResp = await transport.execute(transportReq);
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of execResp.batches) {
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        bytes.set(c, off);
        off += c.byteLength;
      }
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": codec === "arrow_stream" ? "application/vnd.apache.arrow.stream" : "application/octet-stream",
        },
      });
    } catch (err) {
      if (err instanceof ChdfError && err.code === "E-SERVER") {
        const code = err.server?.code ?? 500;
        const msg = err.server?.message ?? err.message;
        return new Response(`Code: ${code}. DB::Exception: ${msg}\n`, {
          status: 500,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      return new Response(`Code: 500. DB::Exception: ${msg}\n`, {
        status: 500,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
  }) as typeof globalThis.fetch;
}

function loadSnapshotOption(snapOpt: string | CatalogSnapshot | undefined): CatalogSnapshot | undefined {
  if (!snapOpt) return undefined;
  if (typeof snapOpt !== "string") return snapOpt;
  const abs = resolve(snapOpt);
  return JSON.parse(readFileSync(abs, "utf8")) as CatalogSnapshot;
}

interface ExplicitMvGuardEntry {
  readonly name: string;
  readonly spec: MvLatencyGuardSpec;
  readonly sampleRows?: MvLatencyGuardSample;
  readonly limits?: MvLatencyGuardLimits;
}

function extractExplicitMvSpecs(mod: Record<string, unknown>): ExplicitMvGuardEntry[] {
  const raw = mod["mvSpecs"];
  if (!raw) return [];
  const entries: ExplicitMvGuardEntry[] = [];
  const pushItem = (name: string, item: unknown): void => {
    if (!item || typeof item !== "object") return;
    const obj = item as Record<string, unknown>;
    if ("spec" in obj && obj["spec"] && typeof obj["spec"] === "object") {
      entries.push({
        name,
        spec: obj["spec"] as MvLatencyGuardSpec,
        ...(obj["sampleRows"] !== undefined ? { sampleRows: obj["sampleRows"] as MvLatencyGuardSample } : {}),
        ...(obj["limits"] !== undefined ? { limits: obj["limits"] as MvLatencyGuardLimits } : {}),
      });
    } else if ("viewDdl" in obj || "viewSelectSql" in obj) {
      entries.push({ name, spec: obj as unknown as MvLatencyGuardSpec });
    }
  };
  if (Array.isArray(raw)) {
    raw.forEach((item, i) => pushItem(`mv_${i}`, item));
  } else if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) pushItem(k, v);
  }
  return entries;
}

function isPlainQueryMap(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !isFrame(value);
}

function collectQueryExports(mod: Record<string, unknown>, resolverArg: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const addEntry = (k: string, v: unknown, overwrite = true): void => {
    if (RESERVED_MODULE_EXPORTS.has(k) || k === "default") return;
    if (!overwrite && Object.hasOwn(out, k)) return;
    if (isFrame(v)) {
      out[k] = v;
    } else if (typeof v === "function") {
      const produced = (v as (arg: unknown) => unknown)(resolverArg);
      if (isFrame(produced)) out[k] = produced;
    }
  };

  const hasQueriesMap = isPlainQueryMap(mod["queries"]);
  if (hasQueriesMap) {
    for (const [k, v] of Object.entries(mod["queries"] as Record<string, unknown>)) {
      addEntry(k, v, true);
    }
  }
  if (isPlainQueryMap(mod["default"])) {
    for (const [k, v] of Object.entries(mod["default"] as Record<string, unknown>)) {
      addEntry(k, v, !hasQueriesMap);
    }
  }
  for (const [k, v] of Object.entries(mod)) {
    if (k === "queries" && hasQueriesMap) continue;
    addEntry(k, v, true);
  }
  if (Object.keys(out).length === 0 && Object.hasOwn(mod, "default")) {
    const def = mod["default"];
    if (isFrame(def)) {
      out["default"] = def;
    } else if (typeof def === "function") {
      const produced = (def as (arg: unknown) => unknown)(resolverArg);
      if (isFrame(produced)) {
        out["default"] = produced;
      } else if (isPlainQueryMap(produced)) {
        for (const [k, v] of Object.entries(produced)) {
          if (isFrame(v)) out[k] = v;
        }
      }
    }
  }
  return out;
}

/**
 * Start a localhost dev server combining embedded `connectLocal()` (or remote `--url` proxying),
 * optional DDL/seed initialization, debounced hot-reloading sealed endpoints, `/health`,
 * `/__chdf/status`, `/__chdf/manifest`, optional `/mcp`, and optional MV deploy latency guards (ADR 0248).
 */
export async function startDevServer(options: DevServerOptions = {}): Promise<DevServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 0;
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535) {
    fail("E-TYPE", `chdf dev port must be an integer in 0..65535, got ${String(requestedPort)}.`);
  }
  if (options.local === true && options.url !== undefined) {
    fail("E-TYPE", "chdf dev cannot combine --local with --url.");
  }
  if (options.path !== undefined && options.url !== undefined) {
    fail("E-TYPE", "chdf dev cannot combine --path with --url.");
  }
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    fail("E-TYPE", `chdf dev maxBodyBytes must be a positive integer, got ${String(maxBodyBytes)}.`);
  }

  const chdbFromUrl = options.url !== undefined ? parseChdbUrlPath(options.url) : undefined;
  const mode: "local" | "proxy" = options.url && chdbFromUrl === undefined ? "proxy" : "local";
  const localPath = chdbFromUrl ?? options.path ?? ":memory:";
  const remoteBaseUrl = mode === "proxy" ? validateBaseUrl(options.url!).href : undefined;
  const mcpEnabled = options.mcp === true;
  const guardEnabled = options.guard === true;
  const debounceMs = options.watchDebounceMs ?? 80;
  const log = options.log ?? (() => {});
  const logError = options.logError ?? (() => {});

  const ddlPath = options.ddl ? resolve(options.ddl) : undefined;
  const seedPath = options.seed ? resolve(options.seed) : undefined;
  const queriesPath = options.queries ? resolve(options.queries) : undefined;
  const snapshotPath = typeof options.snapshot === "string" ? resolve(options.snapshot) : undefined;
  const staticSnapshot = typeof options.snapshot === "string" ? undefined : options.snapshot;
  const shouldWatch = options.watch !== false && Boolean(ddlPath || seedPath || queriesPath || snapshotPath);

  // Validate snapshot path early before opening a connection when provided as a file path.
  if (snapshotPath && !existsSync(snapshotPath)) {
    fail("E-TYPE", `chdf dev --snapshot file not found: ${snapshotPath}`);
  }

  const conn =
    mode === "local"
      ? await connectLocal({ path: localPath })
      : await connect({ url: remoteBaseUrl!, ...(options.auth ? { auth: options.auth } : {}) });

  let reloadSeq = 0;
  let reloadCount = 0;
  let lastReloadAt: string | undefined;
  let lastError: string | undefined;
  let boundPort = requestedPort;
  let activeManifest: SealManifest | undefined;
  let activeQueries: readonly DevServerQuerySummary[] = [];
  let activeMvGuards: readonly DevServerGuardEntry[] = [];
  let activeSealedHandler: ((req: Request) => Promise<Response>) | undefined;
  let activeMcpHandler: ((req: Request) => Promise<Response>) | undefined;
  let lastDdlDigest: string | undefined;
  let lastSeedDigest: string | undefined;

  const localFetch = mode === "local" ? createLocalFetchAdapter(conn) : undefined;

  const applyDdlAndSeed = async (isInitial: boolean): Promise<void> => {
    let ddlText: string | undefined;
    let ddlDigest: string | undefined;
    let ddlChanged = false;
    if (ddlPath) {
      if (!existsSync(ddlPath)) fail("E-TYPE", `chdf dev --ddl file not found: ${ddlPath}`);
      ddlText = readFileSync(ddlPath, "utf8");
      ddlDigest = sha256Hex(ddlText);
      ddlChanged = isInitial || ddlDigest !== lastDdlDigest;
    }

    let seedText: string | undefined;
    let seedDigest: string | undefined;
    let seedChanged = false;
    if (seedPath) {
      if (!existsSync(seedPath)) fail("E-TYPE", `chdf dev --seed file not found: ${seedPath}`);
      seedText = readFileSync(seedPath, "utf8");
      seedDigest = sha256Hex(seedText);
      seedChanged = isInitial || ddlChanged || seedDigest !== lastSeedDigest;
    }

    if (ddlPath && ddlChanged && ddlText !== undefined) {
      const stmts = splitSqlStatements(ddlText);
      if (stmts.length > 0) {
        await executeDdlStatements(conn, stmts);
      }
      lastDdlDigest = ddlDigest;
    }
    if (seedPath && seedChanged && seedText !== undefined) {
      const snap: CatalogSnapshot = /\.(?:sql|ddl)$/i.test(seedPath)
        ? fromDdl(seedText)
        : (JSON.parse(seedText) as CatalogSnapshot);
      await seedCatalog(conn, snap, { localEngines: mode === "local" });
      lastSeedDigest = seedDigest;
    }
    if ((ddlChanged || seedChanged) && mode === "local" && typeof (conn as unknown as { refresh?: () => Promise<void> }).refresh === "function") {
      await (conn as unknown as { refresh(): Promise<void> }).refresh();
    }
  };

  const buildStatus = (): DevServerStatus =>
    Object.freeze({
      ok: lastError === undefined,
      mode,
      host,
      port: boundPort,
      url: `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`,
      queries: activeQueries,
      reloadCount,
      lastReloadAt,
      lastError,
      mvGuards: activeMvGuards,
      mcpEnabled,
      watching: shouldWatch,
    });

  let closed = false;
  const performReload = async (isInitial: boolean): Promise<DevServerStatus> => {
    if (closed) return buildStatus();
    try {
      await applyDdlAndSeed(isInitial);
      if (closed) return buildStatus();

      const activeSnapshot = snapshotPath ? loadSnapshotOption(snapshotPath) : staticSnapshot;

      let nextManifest: SealManifest | undefined;
      let nextQueries: readonly DevServerQuerySummary[] = [];
      let nextHandler: ((req: Request) => Promise<Response>) | undefined;
      const nextGuards: DevServerGuardEntry[] = [];

      if (queriesPath) {
        if (!existsSync(queriesPath)) fail("E-TYPE", `chdf dev --queries file not found: ${queriesPath}`);
        const href = `${pathToFileURL(queriesPath).href}?chdf_dev=${Date.now()}_${++reloadSeq}`;
        const mod = (await import(href)) as Record<string, unknown>;
        if (closed) return buildStatus();
        const resolverArg = activeSnapshot ? catalog(activeSnapshot) : (conn as unknown as Catalog);
        const queryMap = collectQueryExports(mod, resolverArg);
        const rawParamOptions = mod["parameterOptions"] as Record<string, Record<string, unknown>> | undefined;
        let parameterOptions: ParameterOptions | undefined;
        if (rawParamOptions && typeof rawParamOptions === "object" && !Array.isArray(rawParamOptions)) {
          const resolvedOpts: Record<string, Record<string, unknown>> = {};
          for (const [qAlias, paramMap] of Object.entries(rawParamOptions)) {
            if (!paramMap || typeof paramMap !== "object" || Array.isArray(paramMap)) continue;
            const resolvedParams: Record<string, unknown> = {};
            for (const [pName, optQuery] of Object.entries(paramMap)) {
              resolvedParams[pName] =
                typeof optQuery === "function" ? (optQuery as (arg: unknown) => unknown)(resolverArg) : optQuery;
            }
            resolvedOpts[qAlias] = resolvedParams;
          }
          parameterOptions = resolvedOpts as ParameterOptions;
        }

        if (Object.keys(queryMap).length > 0) {
          const sealed = seal(queryMap as never, {
            target: "endpoints",
            ...(activeSnapshot ? { snapshot: activeSnapshot } : {}),
            ...(parameterOptions !== undefined ? { parameterOptions } : {}),
          });
          nextManifest = sealed.manifest;
          nextQueries = Object.freeze(
            sealed.endpoints!.map((ep) =>
              Object.freeze({ alias: ep.alias, hash: ep.hash, route: ep.route }),
            ),
          );
          nextHandler = createSealedHandler(sealed.serverArtifact, {
            url: mode === "local" ? "http://chdf-local.invalid" : remoteBaseUrl!,
            ...(mode === "local" ? { fetch: localFetch! } : options.auth ? { auth: options.auth } : {}),
            cors: true,
            cacheableGet: true,
          });
        }

        if (guardEnabled) {
          const explicitSpecs = extractExplicitMvSpecs(mod);
          if (explicitSpecs.length > 0) {
            for (const item of explicitSpecs) {
              if (closed) return buildStatus();
              try {
                const res = await checkMvLatencyGuard(conn, item.spec, item.sampleRows ?? [], item.limits);
                nextGuards.push(Object.freeze({ name: item.name, ...res }));
              } catch (err) {
                nextGuards.push(
                  Object.freeze({
                    name: item.name,
                    ok: false,
                    elapsedMs: 0,
                    rowsEvaluated: 0,
                    maxRows: item.limits?.maxRows ?? 2000,
                    maxElapsedMs: item.limits?.maxElapsedMs ?? 1000,
                    maxThreads: item.limits?.maxThreads ?? 2,
                    violations: Object.freeze([err instanceof Error ? err.message : String(err)]),
                  }),
                );
              }
            }
          } else {
            for (const [alias, frame] of Object.entries(queryMap)) {
              if (closed) return buildStatus();
              if (!isFrame(frame)) continue;
              try {
                const mv = synthesizeMv(frame as never);
                const res = await checkMvLatencyGuard(conn, mv, []);
                nextGuards.push(Object.freeze({ name: alias, ...res }));
              } catch (err) {
                if (err instanceof ChdfError && err.code === "E-CAPABILITY") continue;
                nextGuards.push(
                  Object.freeze({
                    name: alias,
                    ok: false,
                    elapsedMs: 0,
                    rowsEvaluated: 0,
                    maxRows: 2000,
                    maxElapsedMs: 1000,
                    maxThreads: 2,
                    violations: Object.freeze([err instanceof Error ? err.message : String(err)]),
                  }),
                );
              }
            }
          }
        }
      }

      if (closed) return buildStatus();

      const nextMcpHandler = mcpEnabled
        ? createMcpHandler({
            conn,
            ...(activeSnapshot ? { snapshot: activeSnapshot } : {}),
            ...(nextManifest ? { manifest: nextManifest } : {}),
            path: "/mcp",
            cors: true,
            allowSafePlans: true,
          })
        : undefined;

      if (closed) return buildStatus();

      activeManifest = nextManifest;
      activeQueries = nextQueries;
      activeSealedHandler = nextHandler;
      activeMcpHandler = nextMcpHandler;
      activeMvGuards = Object.freeze(nextGuards);
      reloadCount++;
      lastReloadAt = new Date().toISOString();
      lastError = undefined;
      log(`chdf dev reloaded (${nextQueries.length} sealed route(s), mode=${mode})`);
    } catch (err) {
      if (closed && !isInitial) return buildStatus();
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      logError(`chdf dev reload error: ${msg}`);
      if (isInitial) throw err;
    }
    return buildStatus();
  };

  let reloading = false;
  let reloadPending = false;
  let activeLoopPromise: Promise<DevServerStatus> | undefined;
  let pendingWaiters: ((status: DevServerStatus) => void)[] = [];

  const runReload = (isInitial = false): Promise<DevServerStatus> => {
    if (closed) return Promise.resolve(buildStatus());
    if (reloading) {
      reloadPending = true;
      return new Promise<DevServerStatus>((resolveWaiter) => {
        pendingWaiters.push(resolveWaiter);
      });
    }
    reloading = true;
    const loop = (async (): Promise<DevServerStatus> => {
      let latestStatus = buildStatus();
      let initialFlag = isInitial;
      try {
        for (;;) {
          if (closed) break;
          reloadPending = false;
          const batchWaiters = pendingWaiters;
          pendingWaiters = [];
          latestStatus = await performReload(initialFlag);
          initialFlag = false;
          for (const resolveWaiter of batchWaiters) resolveWaiter(latestStatus);
          if (!reloadPending || closed) break;
        }
        return latestStatus;
      } finally {
        reloading = false;
        activeLoopPromise = undefined;
        const leftover = pendingWaiters;
        pendingWaiters = [];
        const finalStatus = buildStatus();
        for (const resolveWaiter of leftover) resolveWaiter(finalStatus);
      }
    })();
    activeLoopPromise = loop;
    return loop;
  };

  try {
    await runReload(true);
  } catch (err) {
    closed = true;
    await conn.disconnect().catch(() => {});
    throw err;
  }

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`;
      const bodyBytes = await readNodeBody(req, maxBodyBytes);
      const webReq = nodeToWebRequest(req, origin, bodyBytes);
      const pathname = new URL(webReq.url).pathname;

      if (pathname === "/health") {
        await writeWebResponse(
          res,
          jsonHttpResponse(lastError === undefined ? 200 : 503, {
            ok: lastError === undefined,
            mode,
            reloadCount,
            lastReloadAt,
            queries: activeQueries.length,
            mcpEnabled,
            watching: shouldWatch,
            ...(lastError !== undefined ? { lastError } : {}),
          }),
        );
        return;
      }

      if (pathname === "/__chdf/status") {
        await writeWebResponse(res, jsonHttpResponse(200, buildStatus()));
        return;
      }

      if (pathname === "/__chdf/manifest") {
        if (!activeManifest) {
          await writeWebResponse(res, jsonHttpResponse(404, { code: "E-NAME", message: "No sealed queries loaded." }));
          return;
        }
        await writeWebResponse(res, jsonHttpResponse(200, activeManifest));
        return;
      }

      if (pathname === "/ping" && mode === "local") {
        await writeWebResponse(
          res,
          new Response("Ok.\n", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }),
        );
        return;
      }

      if (mcpEnabled && activeMcpHandler && (pathname === "/mcp" || pathname.startsWith("/mcp/"))) {
        const mcpResp = await activeMcpHandler(webReq);
        await writeWebResponse(res, mcpResp);
        return;
      }

      if (pathname.startsWith("/q/") && activeSealedHandler) {
        const sealedResp = await activeSealedHandler(webReq);
        await writeWebResponse(res, sealedResp);
        return;
      }

      if (mode === "proxy" && remoteBaseUrl) {
        const incomingUrl = new URL(webReq.url);
        const target = new URL(`${remoteBaseUrl.replace(/\/+$/, "")}${incomingUrl.pathname}${incomingUrl.search}`);
        const fwdHeaders = new Headers();
        for (const [hk, hv] of webReq.headers.entries()) {
          if (/^(host|connection|content-length|transfer-encoding)$/i.test(hk)) continue;
          fwdHeaders.set(hk, hv);
        }
        const resolvedAuthHeaders = options.auth ? await authHeaders(options.auth) : undefined;
        if (resolvedAuthHeaders) {
          for (const [ak, av] of Object.entries(resolvedAuthHeaders)) {
            if (!fwdHeaders.has(ak)) fwdHeaders.set(ak, av);
          }
        }
        const method = webReq.method;
        const fwdResp = await fetchWithRedirectBlock(globalThis.fetch, target.toString(), {
          method,
          headers: fwdHeaders,
          ...(method !== "GET" && method !== "HEAD" && bodyBytes.byteLength > 0
            ? { body: new Uint8Array(bodyBytes) }
            : {}),
          signal: webReq.signal,
        });
        const respHeaders = new Headers(fwdResp.headers);
        respHeaders.delete("content-encoding");
        respHeaders.delete("content-length");
        await writeWebResponse(
          res,
          new Response(fwdResp.body, {
            status: fwdResp.status,
            headers: respHeaders,
          }),
        );
        return;
      }

      await writeWebResponse(res, jsonHttpResponse(404, { code: "E-NAME", message: `Unknown route ${pathname}.` }));
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        if (!res.headersSent) {
          await writeWebResponse(
            res,
            jsonHttpResponse(413, { code: "E-BUDGET", message: err.message }, { connection: "close" }),
          );
        } else {
          res.end();
        }
        return;
      }
      if (!res.headersSent) {
        await writeWebResponse(
          res,
          jsonHttpResponse(500, { code: "E-INTERNAL", message: err instanceof Error ? err.message : String(err) }),
        );
      } else {
        res.end();
      }
    }
  });

  const watchers: FSWatcher[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(requestedPort, host, () => {
        server.removeListener("error", rejectListen);
        const addr = server.address();
        if (addr && typeof addr === "object") boundPort = addr.port;
        resolveListen();
      });
    });

    if (shouldWatch) {
      const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
      const byDir = new Map<string, { readonly dir: string; readonly names: Set<string> }>();
      for (const filePath of [ddlPath, seedPath, queriesPath, snapshotPath]) {
        if (!filePath) continue;
        const dir = dirname(filePath);
        const dirKey = caseInsensitive ? dir.toLowerCase() : dir;
        const name = normalizeWatchFilename(basename(filePath));
        let entry = byDir.get(dirKey);
        if (!entry) {
          entry = { dir, names: new Set<string>() };
          byDir.set(dirKey, entry);
        }
        entry.names.add(name);
      }
      const scheduleReload = (): void => {
        if (closed) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = undefined;
          if (!closed) void runReload(false);
        }, debounceMs);
        (debounceTimer as { unref?: () => void }).unref?.();
      };
      for (const { dir, names } of byDir.values()) {
        const watcher = watch(dir, (_event, filename) => {
          if (!filename || names.has(normalizeWatchFilename(String(filename)))) scheduleReload();
        });
        watcher.on("error", (err) => logError(`chdf dev watch error (${dir}): ${err.message}`));
        watchers.push(watcher);
      }
    }
  } catch (err) {
    closed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    for (const w of watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    try {
      server.closeAllConnections?.();
      server.close();
    } catch { /* ignore */ }
    await conn.disconnect().catch(() => {});
    throw err;
  }

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    for (const w of watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    closePromise = (async () => {
      await new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      });
      if (activeLoopPromise) {
        await activeLoopPromise.catch(() => {});
      }
      await conn.disconnect().catch(() => {});
    })();
    return closePromise;
  };

  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener("abort", () => { void close(); }, { once: true });
    }
  }

  const baseUrl = `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`;
  log(`chdf dev listening on ${baseUrl} (mode=${mode}, routes=${activeQueries.length})`);
  return Object.freeze({
    url: baseUrl,
    host,
    port: boundPort,
    mode,
    reload: () => runReload(false),
    status: buildStatus,
    close,
  });
}
