// Embedded local ClickHouse transport (`@chdf/chdf/chdb`, #360, decision 0120).
//
// Runs chdf in-process via the optional peer dependency `chdb` with zero server setup.
// Supports `:memory:` (default shared session) or a persistent local data directory,
// ArrowStream & RowBinaryWithNamesAndTypes decoding, PROBE_SQL capability probing,
// query execution stats, and `connectLocal()` convenience wrapper.

import type {
  CatalogSnapshot,
  CatalogTypes,
  Codec,
  ConnectOptions,
  Connection,
  DynamicCatalog,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../spec/contracts.ts";
import { connectImpl } from "./connect.ts";
import { ChdfError, fail } from "./errors.ts";
import { PROBE_SQL, buildCapabilities } from "./probe.ts";
import { mapServerErrorLocation, parseServerException, responseMeta } from "./transport.ts";
import { paramText as wireParamText, wireParams } from "./wire.ts";

/** Minimal structural shape of a `chdb` Session (loaded dynamically from optional peer `chdb`). */
export interface ChdbSessionLike {
  query(sql: string, format?: string): string;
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
  cleanup?(): void;
}

export interface ChdbModuleLike {
  readonly Session: new (path?: string) => ChdbSessionLike;
}

export interface ChdbTransportOptions {
  /**
   * Local directory path for persistent storage, or `":memory:"` / omitted for an in-memory session.
   * Note: `chdb` allows one active session per process; repeated default `:memory:` transports reuse
   * a shared in-process session cleanly.
   */
  readonly path?: string;
  /** Default ClickHouse session settings applied to every query (e.g. `{ max_threads: "4" }`). */
  readonly settings?: Readonly<Record<string, string>>;
  /** Optional custom `chdb` module override (for testing or custom builds). */
  readonly chdbModule?: ChdbModuleLike;
}

export interface ChdbTransport extends Transport {
  /** Execute a DDL/DML statement (such as `CREATE TABLE` or `INSERT INTO`) directly on the embedded session. */
  exec(statement: string): Promise<void>;
  /** Release the underlying session if owned exclusively by this transport. */
  close(): Promise<void>;
}

export interface ConnectLocalOptions extends Omit<ConnectOptions, "url" | "transport" | "auth"> {
  /** Persistent local data directory path, or `":memory:"` (default). */
  readonly path?: string;
  /** Default ClickHouse session settings applied to every query. */
  readonly settings?: Readonly<Record<string, string>>;
  /** Optional custom `chdb` module override. */
  readonly chdbModule?: ChdbModuleLike;
}

/** HTTP-only settings that do not exist on embedded `chdb` sessions. */
const HTTP_ONLY_SETTINGS = new Set([
  "wait_end_of_query",
  "enable_http_compression",
  "framing_output_format",
  "cancel_http_readonly_queries_on_client_close",
  "log_comment",
]);

const SETTING_NAME = /^[a-z][a-z0-9_]*$/;

function formatSettingLiteral(value: string): string {
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return value;
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function sessionOf(raw: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!HTTP_ONLY_SETTINGS.has(name) && SETTING_NAME.test(name)) {
      out[name] = value;
    }
  }
  return out;
}

let cachedModulePromise: Promise<ChdbModuleLike> | undefined;
let sharedMemorySession: ChdbSessionLike | undefined;
let sharedMemoryChain: Promise<unknown> = Promise.resolve();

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
  const useSharedMemory = isMemory && !options.chdbModule;
  const baseSettings = sessionOf(options.settings ?? {});
  const probeSql = PROBE_SQL.replace(/\s+FORMAT\s+\S+\s*$/i, "");

  let ownedSession: ChdbSessionLike | undefined;
  let initialized = false;
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    if (useSharedMemory) {
      const next = sharedMemoryChain.then(fn, fn);
      sharedMemoryChain = next.catch(() => {});
      return next;
    }
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };

  const getSession = async (): Promise<ChdbSessionLike> => {
    if (closed) fail("E-CAPABILITY", "This chdb transport has been closed.");
    if (ownedSession) return ownedSession;
    const mod = await loadChdb(options.chdbModule);
    if (useSharedMemory) {
      sharedMemorySession ??= new mod.Session();
      ownedSession = sharedMemorySession;
    } else {
      ownedSession = isMemory ? new mod.Session() : new mod.Session(options.path);
    }
    if (!initialized) {
      for (const [k, v] of Object.entries(baseSettings)) {
        ownedSession.query(`SET ${k} = ${formatSettingLiteral(v)}`, "Null");
      }
      initialized = true;
    }
    return ownedSession;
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
        for (const name of applied) {
          const prev = baseSettings[name];
          session.query(`SET ${name} = ${prev === undefined ? "DEFAULT" : formatSettingLiteral(prev)}`, "Null");
        }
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
        if (!HTTP_ONLY_SETTINGS.has(k) && SETTING_NAME.test(k)) perQuery[k] = v;
      }

      const rawParams = wireParams(query as never);
      const params: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rawParams)) {
        params[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? wireParamText(v) : v;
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

    async exec(statement: string): Promise<void> {
      if (typeof statement !== "string" || !statement.trim()) {
        fail("E-TYPE", "exec() requires a non-empty SQL statement string.");
      }
      await enqueue(async () => {
        const session = await getSession();
        try {
          session.query(statement, "Null");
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
      closed = true;
      if (!useSharedMemory) {
        await chain;
      }
      if (ownedSession && ownedSession !== sharedMemorySession) {
        ownedSession.cleanup?.();
      }
      ownedSession = undefined;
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
): Promise<Connection<C>> {
  const { path, settings, chdbModule, ...connectRest } = options;
  const transport = createChdbTransport({
    ...(path !== undefined ? { path } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(chdbModule !== undefined ? { chdbModule } : {}),
  });
  return (await connectImpl({
    url: path && path !== ":memory:" ? `chdb://${encodeURIComponent(path)}` : "chdb://memory",
    transport,
    ...connectRest,
  })) as unknown as Connection<C>;
}
