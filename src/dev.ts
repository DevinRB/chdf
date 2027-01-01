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
import type { Auth, Catalog, CatalogSnapshot, SealManifest } from "../spec/contracts.ts";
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
import { COMPILER_VERSION } from "./sql.ts";
import { authHeaders, fetchWithRedirectBlock, validateBaseUrl } from "./wire.ts";

export interface DevServerOptions {
  /** Bind port (`0` selects an ephemeral free port; CLI defaults to `8124`). */
  readonly port?: number;
  /** Bind host (default `"127.0.0.1"`). */
  readonly host?: string;
  /** Remote ClickHouse HTTP URL to proxy; omitted boots embedded `connectLocal()`. */
  readonly url?: string;
  /** Optional auth credentials when proxying `--url`. */
  readonly auth?: Auth;
  /** Optional embedded `chdb` database path (default `":memory:"`). */
  readonly path?: string;
  /** Optional path to SQL DDL file executed at startup (and re-run on reload). */
  readonly ddl?: string;
  /** Optional path to catalog snapshot (`.json`) or SQL DDL (`.sql`/`.ddl`) passed to `seedCatalog()`. */
  readonly seed?: string;
  /** Optional path to TypeScript/JavaScript query module sealed into `/q/*` routes. */
  readonly queries?: string;
  /** Optional catalog snapshot object or file path for factory queries. */
  readonly snapshot?: string | CatalogSnapshot;
  /** Mount Streamable HTTP MCP endpoint at `/mcp` (default `false`). */
  readonly mcp?: boolean;
  /** Watch query/DDL/seed files for changes (default `true` when any file is supplied). */
  readonly watch?: boolean;
  /** Run `checkMvLatencyGuard` on MV specs / eligible queries during boot and reload (default `false`). */
  readonly guard?: boolean;
  /** Debounce delay for `fs.watch` events in milliseconds (default `80`). */
  readonly watchDebounceMs?: number;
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

async function readNodeBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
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
  webResp.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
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

function jsonHttpResponse(status: number, payload: unknown): Response {
  return new Response(`${JSON.stringify(payload)}\n`, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function decodeBoundParamValue(raw: string, chType: string): unknown {
  if (raw === "\\N" && chType.startsWith("Nullable(")) return null;
  if (/^(?:Nullable\()?U?Int(8|16|32|64|128|256)\)?$/.test(chType)) return raw;
  if (/^(?:Nullable\()?Bool\)?$/.test(chType)) return raw === "1" || raw === "true";
  return raw;
}

/**
 * Create a Web `fetch` adapter bridging `createSealedHandler()` directly onto an embedded
 * `connectLocal()` transport without exposing an extra ClickHouse HTTP port.
 */
function createLocalFetchAdapter(conn: unknown): typeof globalThis.fetch {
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
    const boundParams: { readonly name: string; readonly type: string; readonly value: unknown }[] = [];
    for (const [name, rawVal] of rawParams.entries()) {
      const chType = typeByName.get(name) ?? "String";
      boundParams.push({ name, type: chType, value: decodeBoundParamValue(rawVal, chType) });
    }

    try {
      const execResp = await transport.execute({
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
      });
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

function collectQueryExports(mod: Record<string, unknown>, resolverArg: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const sourceObj =
    mod["queries"] && typeof mod["queries"] === "object" && !Array.isArray(mod["queries"]) && !isFrame(mod["queries"])
      ? (mod["queries"] as Record<string, unknown>)
      : mod;

  for (const [k, v] of Object.entries(sourceObj)) {
    if (RESERVED_MODULE_EXPORTS.has(k) || k === "default") continue;
    if (isFrame(v)) {
      out[k] = v;
    } else if (typeof v === "function") {
      const produced = (v as (arg: unknown) => unknown)(resolverArg);
      if (isFrame(produced)) out[k] = produced;
    }
  }
  if (Object.keys(out).length === 0 && Object.hasOwn(sourceObj, "default")) {
    const def = sourceObj["default"];
    if (isFrame(def)) out["default"] = def;
    else if (typeof def === "function") {
      const produced = (def as (arg: unknown) => unknown)(resolverArg);
      if (isFrame(produced)) out["default"] = produced;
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
  const mode: "local" | "proxy" = options.url ? "proxy" : "local";
  const remoteBaseUrl = options.url ? validateBaseUrl(options.url).href : undefined;
  const mcpEnabled = options.mcp === true;
  const guardEnabled = options.guard === true;
  const debounceMs = options.watchDebounceMs ?? 80;
  const log = options.log ?? (() => {});
  const logError = options.logError ?? (() => {});

  const ddlPath = options.ddl ? resolve(options.ddl) : undefined;
  const seedPath = options.seed ? resolve(options.seed) : undefined;
  const queriesPath = options.queries ? resolve(options.queries) : undefined;
  const shouldWatch = options.watch !== false && Boolean(ddlPath || seedPath || queriesPath);

  const initialSnapshot = loadSnapshotOption(options.snapshot);

  const conn =
    mode === "local"
      ? await connectLocal({ path: options.path ?? ":memory:" })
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

  const localFetch = mode === "local" ? createLocalFetchAdapter(conn) : undefined;

  const applyDdlAndSeed = async (): Promise<void> => {
    if (ddlPath) {
      if (!existsSync(ddlPath)) fail("E-TYPE", `chdf dev --ddl file not found: ${ddlPath}`);
      const ddlText = readFileSync(ddlPath, "utf8");
      const stmts = splitSqlStatements(ddlText);
      if (stmts.length > 0) {
        await executeDdlStatements(conn, stmts);
      }
    }
    if (seedPath) {
      if (!existsSync(seedPath)) fail("E-TYPE", `chdf dev --seed file not found: ${seedPath}`);
      const rawText = readFileSync(seedPath, "utf8");
      const snap: CatalogSnapshot = /\.(?:sql|ddl)$/i.test(seedPath)
        ? fromDdl(rawText)
        : (JSON.parse(rawText) as CatalogSnapshot);
      await seedCatalog(conn, snap, { localEngines: mode === "local" });
    }
    if (mode === "local" && typeof (conn as unknown as { refresh?: () => Promise<void> }).refresh === "function") {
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

  const performReload = async (isInitial: boolean): Promise<DevServerStatus> => {
    try {
      await applyDdlAndSeed();

      let nextManifest: SealManifest | undefined;
      let nextQueries: readonly DevServerQuerySummary[] = [];
      let nextHandler: ((req: Request) => Promise<Response>) | undefined;
      const nextGuards: DevServerGuardEntry[] = [];

      if (queriesPath) {
        if (!existsSync(queriesPath)) fail("E-TYPE", `chdf dev --queries file not found: ${queriesPath}`);
        const href = `${pathToFileURL(queriesPath).href}?chdf_dev=${Date.now()}_${++reloadSeq}`;
        const mod = (await import(href)) as Record<string, unknown>;
        const resolverArg = initialSnapshot ? catalog(initialSnapshot) : (conn as unknown as Catalog);
        const queryMap = collectQueryExports(mod, resolverArg);

        if (Object.keys(queryMap).length > 0) {
          const sealed = seal(queryMap as never, {
            target: "endpoints",
            ...(initialSnapshot ? { snapshot: initialSnapshot } : {}),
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

      const nextMcpHandler = mcpEnabled
        ? createMcpHandler({
            conn,
            ...(initialSnapshot ? { snapshot: initialSnapshot } : {}),
            ...(nextManifest ? { manifest: nextManifest } : {}),
            path: "/mcp",
            cors: true,
            allowSafePlans: true,
          })
        : undefined;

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
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      logError(`chdf dev reload error: ${msg}`);
      if (isInitial) throw err;
    }
    return buildStatus();
  };

  let closed = false;
  let reloadInFlight: Promise<DevServerStatus> | undefined;
  const runReload = (isInitial = false): Promise<DevServerStatus> => {
    if (reloadInFlight) {
      return reloadInFlight.then(() => performReload(isInitial));
    }
    const p = performReload(isInitial).finally(() => {
      if (reloadInFlight === p) reloadInFlight = undefined;
    });
    reloadInFlight = p;
    return p;
  };

  try {
    await runReload(true);
  } catch (err) {
    await conn.disconnect().catch(() => {});
    throw err;
  }

  const server = createServer(async (req, res) => {
    try {
      const origin = `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`;
      const bodyBytes = await readNodeBody(req);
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

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", rejectListen);
      const addr = server.address();
      if (addr && typeof addr === "object") boundPort = addr.port;
      resolveListen();
    });
  });

  const watchers: FSWatcher[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  if (shouldWatch) {
    const byDir = new Map<string, Set<string>>();
    for (const filePath of [ddlPath, seedPath, queriesPath]) {
      if (!filePath) continue;
      const dir = dirname(filePath);
      const name = basename(filePath);
      let set = byDir.get(dir);
      if (!set) {
        set = new Set<string>();
        byDir.set(dir, set);
      }
      set.add(name);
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
    for (const [dir, names] of byDir.entries()) {
      const watcher = watch(dir, (_event, filename) => {
        if (!filename || names.has(String(filename))) scheduleReload();
      });
      watcher.on("error", (err) => logError(`chdf dev watch error (${dir}): ${err.message}`));
      watchers.push(watcher);
    }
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
