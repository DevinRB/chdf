// Embedded local ClickHouse transport (`@chdf/chdf/chdb`, #360, decision 0120).
//
// Runs chdf in-process via the optional peer dependency `chdb` with zero server setup.
// Supports isolated `:memory:` sessions or a persistent local data directory,
// ArrowStream & RowBinaryWithNamesAndTypes decoding, PROBE_SQL capability probing,
// query execution stats, and `connectLocal()` convenience wrapper returning `LocalConnection`.

import type {
  AnyConnection,
  CatalogSnapshot,
  CatalogTypes,
  Codec,
  ConnectOptions,
  Connection,
  DynamicCatalog,
  DynamicSchema,
  ExecOptions,
  Frame,
  RoleOverlay,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  TableName,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../spec/contracts.ts";
import { connectImpl } from "./connect.ts";
import { ChdfError, fail } from "./errors.ts";
import { PROBE_SQL, buildCapabilities } from "./probe.ts";
import {
  file as openFile,
  s3 as openS3,
  sqlite as openSqlite,
  type FileSourceOptions,
  type S3SourceOptions,
  type S3VirtualColumnsSpec,
  type SqliteSourceOptions,
} from "./sources.ts";
import { takes } from "./takes.ts";
import { HTTP_SESSION_PARAMS, mapServerErrorLocation, parseServerException, responseMeta, validateUserSettings } from "./transport.ts";
import { paramText as wireParamText, validateDatabaseName, wireParams } from "./wire.ts";

export interface ChdbStreamChunkLike {
  raw(): Uint8Array;
}

export interface ChdbQueryStreamLike extends AsyncIterable<ChdbStreamChunkLike> {
  readonly closed: boolean;
  cancel(): void;
}

/** Minimal structural shape of a `chdb` Session (loaded dynamically from optional peer `chdb`). */
export interface ChdbSessionLike {
  query(sql: string, format?: string): string;
  queryBind?(sql: string, params: Record<string, unknown>, format?: string): string;
  queryAsync(sql: string, opts?: { readonly format?: string; readonly signal?: AbortSignal }): Promise<{
    bytes(): Uint8Array;
    readonly elapsed: number;
    readonly rowsRead: number;
    readonly bytesRead: number;
  }>;
  queryBindAsync(
    sql: string,
    params: Record<string, unknown>,
    opts?: { readonly format?: string; readonly signal?: AbortSignal },
  ): Promise<{
    bytes(): Uint8Array;
    readonly elapsed: number;
    readonly rowsRead: number;
    readonly bytesRead: number;
  }>;
  queryStream?(sql: string, opts?: { readonly format?: string; readonly signal?: AbortSignal }): ChdbQueryStreamLike;
  queryStreamBind?(
    sql: string,
    params: Record<string, unknown>,
    opts?: { readonly format?: string; readonly signal?: AbortSignal },
  ): ChdbQueryStreamLike;
  close?(): void;
  cleanup?(): void;
}

export interface ChdbModuleLike {
  readonly Session: new (path?: string) => ChdbSessionLike;
}

export interface ChdbTransportOptions {
  /**
   * Local directory path for persistent storage, or `":memory:"` / omitted for an isolated in-memory session.
   */
  readonly path?: string;
  /** Default ClickHouse database (`USE <database>`) for this transport. */
  readonly database?: string;
  /** Default ClickHouse session settings applied to every query (e.g. `{ max_threads: 4 }`). */
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  /** Optional custom `chdb` module override (for testing or custom builds). */
  readonly chdbModule?: ChdbModuleLike;
}

export interface ChdbTransport extends Transport {
  /** Execute an async (optionally `{name:Type}` parameterized, L8-safe) DDL/DML statement on the embedded session. */
  exec(statement: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  /** Release the underlying session if owned exclusively by this transport. */
  close(): Promise<void>;
}

const ARROW_EOS_BYTES = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
const EXEC_PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function stripTrailingArrowEos(chunk: Uint8Array): Uint8Array {
  const n = chunk.byteLength;
  if (
    n >= 8 &&
    chunk[n - 8] === 0xff &&
    chunk[n - 7] === 0xff &&
    chunk[n - 6] === 0xff &&
    chunk[n - 5] === 0xff &&
    chunk[n - 4] === 0 &&
    chunk[n - 3] === 0 &&
    chunk[n - 2] === 0 &&
    chunk[n - 1] === 0
  ) {
    return chunk.subarray(0, n - 8);
  }
  return chunk;
}

function normalizeExecValue(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((item) => normalizeExecValue(item));
  if (typeof value === "object") return wireParamText(value as never);
  fail("E-TYPE", `Unsupported exec() parameter value of type ${typeof value}.`);
}

function normalizeExecParams(raw: unknown): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail("E-TYPE", "exec() params must be a plain record mapping parameter names to values.");
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (FORBIDDEN_PARAM_KEYS.has(k) || !EXEC_PARAM_KEY_RE.test(k)) {
      fail("E-PARAM", `Invalid exec() parameter name ${JSON.stringify(k)}.`);
    }
    if (v === undefined) continue;
    out[k] = normalizeExecValue(v);
    count++;
  }
  return count > 0 ? out : undefined;
}

export interface ConnectLocalOptions extends Omit<ConnectOptions, "url" | "transport" | "auth"> {
  /** Persistent local data directory path, or `":memory:"` (default). */
  readonly path?: string;
  /** Optional custom `chdb` module override. */
  readonly chdbModule?: ChdbModuleLike;
}

export type LocalConnection<C extends CatalogTypes = DynamicCatalog> = {
  annotate(overlays: readonly RoleOverlay[]): LocalConnection<C>;
  observe(
    tables: readonly TableName[],
    options?: ExecOptions & { readonly columns?: readonly string[] },
  ): Promise<LocalConnection<C>>;
  /** Execute an async (optionally `{name:Type}` parameterized, L8-safe) DDL/DML statement on the embedded session. */
  exec(statement: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  /** Open a local file (Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, Native) as an attached `Frame` via `@chdf/chdf/sources`. */
  file<S extends Schema = DynamicSchema>(path: string, options?: FileSourceOptions<undefined>): Promise<Frame<S>>;
  file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open an S3 or S3-compatible object path as an attached `Frame` via `@chdf/chdf/sources`. */
  s3<S extends Schema = DynamicSchema>(options: S3SourceOptions<undefined>): Promise<Frame<S>>;
  s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  s3<S extends Schema = DynamicSchema>(url: string, options?: Omit<S3SourceOptions<undefined>, "url">): Promise<Frame<S>>;
  s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  /** Open a local SQLite table as an attached `Frame` via `@chdf/chdf/sources`. */
  sqlite<S extends Schema = DynamicSchema>(path: string, table: string, options?: SqliteSourceOptions<undefined>): Promise<Frame<S>>;
  sqlite<Spec extends SchemaSpec>(path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
} & Connection<C>;

/** HTTP-only settings that do not exist on embedded `chdb` sessions. */
const HTTP_ONLY_SETTINGS = new Set([
  "wait_end_of_query",
  "http_wait_end_of_query",
  "enable_http_compression",
  "framing_output_format",
  "output_format_arrow_compression_method",
  "output_format_arrow_low_cardinality_as_dictionary",
  "cancel_http_readonly_queries_on_client_close",
  "log_comment",
]);

const SETTING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const quoteChdbIdent = (name: string): string => `\`${name.replace(/`/g, "``")}\``;

function formatSettingLiteral(value: string): string {
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return value;
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function sessionOf(raw: Readonly<Record<string, string | number | boolean>>): Record<string, string> {
  const validated = validateUserSettings(raw, "connectLocal({ settings })");
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(validated)) {
    if (!HTTP_ONLY_SETTINGS.has(name) && !HTTP_SESSION_PARAMS.has(name)) {
      out[name] = value;
    }
  }
  return out;
}

let cachedModulePromise: Promise<ChdbModuleLike> | undefined;
let activeMemDir: string | undefined;
let activeMemRefs = 0;
let activeMemSeq = 0;

async function loadChdb(override?: ChdbModuleLike): Promise<ChdbModuleLike> {
  if (override) return override;
  if (typeof process === "undefined" || !process.versions?.node) {
    throw new ChdfError(
      "E-CAPABILITY",
      'Embedded ClickHouse transport ("@chdf/chdf/chdb") requires Node.js native bindings and is unavailable in browser or non-Node runtimes.',
      {
        suggestion:
          "Use connect({ url }) over HTTP or toLocal() for browser analytics, or run @chdf/chdf/chdb in Node.js >= 22.18.",
      },
    );
  }
  if (!cachedModulePromise) {
    cachedModulePromise = import("chdb").then(
      (mod) => mod as unknown as ChdbModuleLike,
      (cause) => {
        cachedModulePromise = undefined;
        throw new ChdfError(
          "E-CAPABILITY",
          'Embedded ClickHouse transport requires optional peer dependency "chdb".',
          { suggestion: "Install chdb in your Node.js project: npm install chdb", cause },
        );
      },
    );
  }
  return cachedModulePromise;
}

/**
 * Create a chdf `Transport` backed by in-process ClickHouse (`chdb`).
 * Works with zero running ClickHouse server and supports local Parquet, CSV, TSV, JSON, Arrow, ORC, Avro, and SQLite files.
 */
export function createChdbTransport(options: ChdbTransportOptions = {}): ChdbTransport {
  const isMemory = !options.path || options.path === ":memory:";
  const baseDatabase = options.database !== undefined ? validateDatabaseName(options.database, "connectLocal({ database })") : undefined;
  const isolateMemory = isMemory && !options.chdbModule;
  const baseSettings = sessionOf(options.settings ?? {});
  const probeSql = PROBE_SQL.replace(/\s+FORMAT\s+\S+\s*$/i, "");

  let ownedSession: ChdbSessionLike | undefined;
  let countedMemRef = false;
  let memDb: string | undefined;
  let initialized = false;
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let chain: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  const resetSettingsBestEffort = (session: ChdbSessionLike, applied: readonly string[]): void => {
    if (!applied.length) return;
    try {
      for (const name of applied) {
        const prev = baseSettings[name];
        session.query(`SET ${name} = ${prev === undefined ? "DEFAULT" : formatSettingLiteral(prev)}`, "Null");
      }
    } catch {
      // Never mask an upstream query error with cleanup SET failure.
    }
  };

  const getSession = async (): Promise<ChdbSessionLike> => {
    if (closed) fail("E-CAPABILITY", "This chdb transport has been closed.");
    if (ownedSession) return ownedSession;
    const mod = await loadChdb(options.chdbModule);
    let session: ChdbSessionLike;
    let addedRef = false;
    if (isolateMemory) {
      const { mkdtempSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      if (!activeMemDir) {
        activeMemDir = mkdtempSync(join(tmpdir(), "chdf-chdb-mem-"));
      }
      activeMemRefs += 1;
      addedRef = true;
      session = new mod.Session(activeMemDir);
    } else {
      session = isMemory ? new mod.Session() : new mod.Session(options.path);
    }
    try {
      if (!initialized) {
        if (isolateMemory && baseDatabase === undefined) {
          const isolatedDb = `_chdf_mem_${++activeMemSeq}`;
          session.query(`CREATE DATABASE IF NOT EXISTS ${quoteChdbIdent(isolatedDb)} ENGINE = Atomic`, "Null");
          session.query(`USE ${quoteChdbIdent(isolatedDb)}`, "Null");
          memDb = isolatedDb;
        } else if (baseDatabase !== undefined) {
          session.query(`USE ${quoteChdbIdent(baseDatabase)}`, "Null");
        }
        for (const [k, v] of Object.entries(baseSettings)) {
          session.query(`SET ${k} = ${formatSettingLiteral(v)}`, "Null");
        }
        initialized = true;
      }
      ownedSession = session;
      if (addedRef) countedMemRef = true;
      return ownedSession;
    } catch (err) {
      try {
        if (typeof session.close === "function") session.close();
        else session.cleanup?.();
      } catch { /* ignore */ }
      if (addedRef) {
        activeMemRefs = Math.max(0, activeMemRefs - 1);
        if (activeMemRefs === 0 && activeMemDir) {
          const dir = activeMemDir;
          activeMemDir = undefined;
          try {
            const { rmSync } = await import("node:fs");
            rmSync(dir, { recursive: true, force: true });
          } catch { /* ignore */ }
        }
      }
      throw err;
    }
  };

  const runBytes = (
    sqlText: string,
    params: Record<string, unknown>,
    format: "RowBinaryWithNamesAndTypes" | "ArrowStream",
    extraSettings: Record<string, string>,
    signal?: AbortSignal,
  ) =>
    enqueue(async () => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Query was aborted.", "AbortError");
      const session = await getSession();
      const applied = Object.keys(extraSettings);
      for (const name of applied) {
        session.query(`SET ${name} = ${formatSettingLiteral(extraSettings[name]!)}`, "Null");
      }
      try {
        const opts = signal ? { format, signal } : { format };
        const res = Object.keys(params).length
          ? await session.queryBindAsync(sqlText, params, opts)
          : await session.queryAsync(sqlText, opts);
        return {
          bytes: res.bytes(),
          elapsed: res.elapsed,
          rowsRead: res.rowsRead,
          bytesRead: res.bytesRead,
        };
      } finally {
        resetSettingsBestEffort(session, applied);
      }
    });

  return Object.freeze({
    kind: "direct" as const,

    async probe(signal?: AbortSignal): Promise<{ readonly capabilities: ReturnType<typeof buildCapabilities>; readonly catalog?: CatalogSnapshot }> {
      const reply = await runBytes(probeSql, {}, "RowBinaryWithNamesAndTypes", {}, signal);
      return {
        capabilities: buildCapabilities(reply.bytes, {
          headersReadable: true,
          exceptionTag: true,
          summaryReadable: true,
        }),
      };
    },

    async execute(request: TransportRequest): Promise<TransportResponse> {
      if (!("sql" in request.query)) {
        throw new ChdfError("E-CAPABILITY", "Sealed queries require an endpoint transport.");
      }
      const query = request.query;
      const codec: Codec = query.codec;
      const format: "RowBinaryWithNamesAndTypes" | "ArrowStream" =
        codec === "row_binary" ? "RowBinaryWithNamesAndTypes" : "ArrowStream";

      const perQuery: Record<string, string> = {};
      if (format === "ArrowStream") perQuery["output_format_arrow_compression_method"] = "none";
      for (const [k, v] of query.settings) {
        if (!HTTP_ONLY_SETTINGS.has(k) && !HTTP_SESSION_PARAMS.has(k) && SETTING_NAME.test(k)) perQuery[k] = v;
      }

      const rawParams = wireParams(query as never);
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawParams)) {
        params[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? wireParamText(v) : v;
      }
      const hasParams = Object.keys(params).length > 0;

      if (!request.small && format === "ArrowStream") {
        // Defer lock acquisition until batches are consumed so abandoned TransportResponse
        // objects do not stall the session queue, while still serializing active streams (node/chdb constraint).
        const batches = (async function* (): AsyncIterable<Uint8Array> {
          let releaseLock!: () => void;
          const gate = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          // Wait until it is this query's turn on the session queue; hold the slot until iteration finishes.
          await new Promise<void>((resolveTurn, rejectTurn) => {
            void enqueue(async () => {
              resolveTurn();
              await gate;
            }).catch(rejectTurn);
          });
          try {
            if (request.signal?.aborted) {
              throw request.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
            }
            const session = await getSession();
            const canStream =
              typeof session.queryStream === "function" && (!hasParams || typeof session.queryStreamBind === "function");
            if (!canStream) {
              const opts = request.signal ? { format, signal: request.signal } : { format };
              const applied = Object.keys(perQuery);
              for (const name of applied) session.query(`SET ${name} = ${formatSettingLiteral(perQuery[name]!)}`, "Null");
              try {
                const res = hasParams
                  ? await session.queryBindAsync(query.sql, params, opts)
                  : await session.queryAsync(query.sql, opts);
                yield res.bytes();
              } finally {
                resetSettingsBestEffort(session, applied);
              }
              return;
            }

            const applied = Object.keys(perQuery);
            for (const name of applied) session.query(`SET ${name} = ${formatSettingLiteral(perQuery[name]!)}`, "Null");
            let stream: ChdbQueryStreamLike | undefined;
            let completed = false;
            try {
              const streamOpts = request.signal ? { format, signal: request.signal } : { format };
              stream = hasParams
                ? session.queryStreamBind!(query.sql, params, streamOpts)
                : session.queryStream!(query.sql, streamOpts);
              for await (const chunk of stream) {
                if (request.signal?.aborted) {
                  throw request.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
                }
                const raw = chunk.raw();
                const stripped = stripTrailingArrowEos(raw);
                if (stripped.byteLength > 0) yield stripped;
              }
              completed = true;
            } catch (error) {
              if (error instanceof ChdfError) throw error;
              if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
              const exc = parseServerException(error instanceof Error ? error.message : String(error));
              const loc = mapServerErrorLocation(exc.message, query, query.sql);
              throw new ChdfError("E-SERVER", exc.message, {
                server: { code: exc.code, message: exc.message, queryId: request.queryId },
                ...(loc?.verb !== undefined ? { verb: loc.verb } : {}),
                ...(loc?.path !== undefined ? { path: loc.path } : {}),
              });
            } finally {
              if (stream && !stream.closed) {
                try { stream.cancel(); } catch { /* ignore */ }
              }
              resetSettingsBestEffort(session, applied);
            }
            if (completed) {
              yield ARROW_EOS_BYTES;
            }
          } finally {
            releaseLock();
          }
        })();
        return Object.freeze({ codec, batches });
      }

      let reply: { readonly bytes: Uint8Array; readonly elapsed: number; readonly rowsRead: number; readonly bytesRead: number };
      try {
        reply = await runBytes(query.sql, params, format, perQuery, request.signal);
      } catch (error) {
        if (error instanceof ChdfError) throw error;
        if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
        const exc = parseServerException(error instanceof Error ? error.message : String(error));
        const loc = mapServerErrorLocation(exc.message, query, query.sql);
        throw new ChdfError("E-SERVER", exc.message, {
          server: { code: exc.code, message: exc.message, queryId: request.queryId },
          ...(loc?.verb !== undefined ? { verb: loc.verb } : {}),
          ...(loc?.path !== undefined ? { path: loc.path } : {}),
        });
      }

      async function* oneBatch(): AsyncIterable<Uint8Array> {
        yield reply.bytes;
      }

      const out: TransportResponse = Object.freeze({ codec, batches: oneBatch() });
      responseMeta.set(out, {
        expectedRows: null,
        summary: Object.freeze({
          elapsedMs: reply.elapsed * 1000,
          rowsRead: BigInt(reply.rowsRead),
          bytesRead: BigInt(reply.bytesRead),
        }),
      });
      return out;
    },

    async exec(statement: string, rawParams?: Readonly<Record<string, unknown>>): Promise<void> {
      if (typeof statement !== "string" || !statement.trim()) {
        fail("E-TYPE", "exec() requires a non-empty SQL statement string.");
      }
      const boundParams = normalizeExecParams(rawParams);
      await enqueue(async () => {
        const session = await getSession();
        try {
          if (boundParams) {
            if (typeof session.queryBindAsync === "function") {
              await session.queryBindAsync(statement, boundParams, { format: "Null" });
            } else if (typeof session.queryBind === "function") {
              session.queryBind(statement, boundParams, "Null");
            } else {
              fail("E-CAPABILITY", "This chdb session does not support parameterized exec().");
            }
          } else if (typeof session.queryAsync === "function") {
            await session.queryAsync(statement, { format: "Null" });
          } else {
            session.query(statement, "Null");
          }
        } catch (error) {
          if (error instanceof ChdfError) throw error;
          const exc = parseServerException(error instanceof Error ? error.message : String(error));
          throw new ChdfError("E-SERVER", exc.message, {
            server: { code: exc.code, message: exc.message, queryId: "chdb-exec" },
          });
        }
      });
    },

    async close(): Promise<void> {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        closed = true;
        await chain;
        const sess = ownedSession;
        const dbToDrop = memDb;
        const hadRef = countedMemRef;
        ownedSession = undefined;
        memDb = undefined;
        countedMemRef = false;
        if (sess) {
          if (dbToDrop) {
            try { sess.query(`DROP DATABASE IF EXISTS ${quoteChdbIdent(dbToDrop)}`, "Null"); } catch { /* ignore */ }
          }
          try {
            if (typeof sess.close === "function") sess.close();
            else sess.cleanup?.();
          } catch { /* ignore */ }
        }
        if (hadRef) {
          activeMemRefs = Math.max(0, activeMemRefs - 1);
          if (activeMemRefs === 0 && activeMemDir) {
            const dirToClean = activeMemDir;
            activeMemDir = undefined;
            try {
              const { rmSync } = await import("node:fs");
              rmSync(dirToClean, { recursive: true, force: true });
            } catch { /* ignore */ }
          }
        }
      })();
      return closePromise;
    },
  });
}

/**
 * Connect to an embedded in-process ClickHouse engine (`chdb`) with zero server setup.
 * Pair with `@chdf/chdf/sources` (`file()`, `sqlite()`, `url()`, `s3()`, `postgres()`, `mysql()`, `iceberg()`, `deltaLake()`)
 * for instant local analytics and federated joins.
 */
export async function connectLocal<C extends CatalogTypes = DynamicCatalog>(
  options: ConnectLocalOptions = {},
): Promise<LocalConnection<C>> {
  const { path, settings, chdbModule, ...connectRest } = options;
  const transport = createChdbTransport({
    ...(path !== undefined ? { path } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(chdbModule !== undefined ? { chdbModule } : {}),
    ...(connectRest.database !== undefined ? { database: connectRest.database } : {}),
  });
  let baseConn: Connection<C>;
  try {
    baseConn = (await connectImpl({
      url: path && path !== ":memory:" ? `chdb://${encodeURIComponent(path)}` : "chdb://memory",
      transport,
      ...connectRest,
    })) as unknown as Connection<C>;
  } catch (err) {
    await transport.close().catch(() => {});
    throw err;
  }

  let disconnected = false;
  const execStmt = takes("exec", 2, async (statement: unknown, params?: unknown) => {
    if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
    await transport.exec(statement as string, params as Readonly<Record<string, unknown>> | undefined);
  });

  const wrapLocal = (conn: Connection<C>): LocalConnection<C> => {
    const connAny = conn as unknown as AnyConnection;
    const out = {
      ...conn,
      exec: execStmt,
      file: async (path: string, fileOpts?: FileSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openFile(connAny, path, fileOpts as never);
      },
      s3: async (
        urlOrOpts: string | S3SourceOptions<SchemaSpec | undefined>,
        s3Opts?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">,
      ) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return typeof urlOrOpts === "string"
          ? openS3(connAny, urlOrOpts, s3Opts as never)
          : openS3(connAny, urlOrOpts as never);
      },
      sqlite: async (path: string, table: string, sqliteOpts?: SqliteSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openSqlite(connAny, path, table, sqliteOpts as never);
      },
      annotate: takes("annotate", 1, (overlays: readonly RoleOverlay[]) => wrapLocal(conn.annotate(overlays))),
      observe: takes("observe", "2 signal slot budget skipEstimate verify onProgress headerTimeout timeout logComment headers settings queryId traceparent cache retry columns", async (
        tables: readonly TableName[],
        obsOptions?: ExecOptions & { readonly columns?: readonly string[] },
      ) => wrapLocal(await conn.observe(tables, obsOptions))),
      disconnect: takes("disconnect", 0, async () => {
        disconnected = true;
        await conn.disconnect();
      }),
    };
    return Object.freeze(out) as LocalConnection<C>;
  };

  return wrapLocal(baseConn);
}
