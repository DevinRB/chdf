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
  CompiledQuery,
  ConnectOptions,
  Connection,
  ConnectionPlugin,
  DynamicCatalog,
  DynamicSchema,
  ExecOptions,
  ExecResult,
  ExecStatement,
  Frame,
  GeoKind,
  InferredInlineSchema,
  InlineRowOf,
  RoleOverlayInput,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  Table as ResultTable,
  TableName,
  Transport,
  TransportRequest,
  TransportResponse,
  WriteOptions,
} from "../spec/contracts.ts";
import { specOf } from "./catalog.ts";
import {
  connectImpl,
  connectionSnapshot,
  forwardConnectionMetadata,
  getConnectionTenantRlsConfigs,
  hasConnectionInsertPlugins,
  hasStrictTenantRls,
  inferInlineSpecs,
  introspectSnapshot,
  rebuildConnectionCatalog,
  registerConnectionTransport,
  registerTransportWriter,
} from "./connect.ts";
import { isValidUtf8 } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { PROBE_SQL, buildCapabilities } from "./probe.ts";
import {
  basin as openBasin,
  catalogTable as openCatalogTable,
  deltaLake as openDeltaLake,
  file as openFile,
  iceberg as openIceberg,
  icebergS3 as openIcebergS3,
  mysql as openMysql,
  postgres as openPostgres,
  r2 as openR2,
  s3 as openS3,
  s3Tables as openS3Tables,
  sqlite as openSqlite,
  url as openUrl,
  type BasinCatalogOptions,
  type CatalogTableOptions,
  type FileSourceOptions,
  type IcebergS3SourceOptions,
  type LakeSourceOptions,
  type MysqlSourceOptions,
  type PostgresSourceOptions,
  type R2SourceOptions,
  type S3SourceOptions,
  type S3TablesOptions,
  type S3VirtualColumnsSpec,
  type SqliteSourceOptions,
  type UrlSourceOptions,
} from "./sources.ts";
import { getExternalPartTable, quote as quoteChdbIdent, userName, type ExternalTablePart } from "./sql.ts";
import { given, takes } from "./takes.ts";
import { HTTP_SESSION_PARAMS, mapServerErrorLocation, parseServerException, responseMeta, validateUserSettings, type TransportWriter } from "./transport.ts";
import { sqlTypeText, t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical } from "./value.ts";
import { checkExternalBudgets, civilDate, instantWire, paramText as wireParamText, validateDatabaseName, validateExternalTableName, wireParams } from "./wire.ts";
import type { SeedCatalogOptions, SeedCatalogResult } from "./ddl.ts";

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
  insert?(params: {
    readonly table: string;
    readonly values: Uint8Array | string;
    readonly format: "JSONEachRow";
    readonly columns?: readonly string[];
    readonly settings?: Readonly<Record<string, string | number | boolean>>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly rowsWritten: number;
    readonly bytesWritten?: number;
    readonly bytesSent?: number;
    readonly elapsed: number;
  }>;
  close?(): void;
  cleanup?(): void;
}

export interface ChdbArrowColumnInput {
  readonly name: string;
  readonly type: "Int32" | "Int64" | "Float64" | "Bool" | "String";
  readonly data: Int32Array | BigInt64Array | Float64Array | readonly boolean[] | readonly string[];
  readonly nulls?: readonly boolean[] | null;
}

export interface ChdbArrowTableHandleLike {
  close(): void;
  refresh?(): void;
}

export interface ChdbModuleLike {
  readonly Session: new (path?: string) => ChdbSessionLike;
  readonly registerArrowTable?: (
    name: string,
    columns: readonly ChdbArrowColumnInput[],
    opts?: { readonly session?: ChdbSessionLike },
  ) => ChdbArrowTableHandleLike;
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
  /** Async disposal (`await using tr = createChdbTransport(...)`), delegating to `close()` (decision 0186). */
  [Symbol.asyncDispose](): Promise<void>;
}

const ARROW_EOS_BYTES = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);
const EXEC_PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const predecodedChdbParams = new WeakMap<object, Readonly<Record<string, string | null>>>();

/** @internal Attach pre-decoded HTTP wire parameters from `chdf dev` onto a `TransportRequest` without `RAW_WIRE` (ADR 0265). */
export function attachPredecodedChdbParams(req: object, params: Readonly<Record<string, string | null>>): void {
  predecodedChdbParams.set(req, params);
}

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

/** Structural match for `chdb`'s `TupleParam` serializer (`constructor.name === "TupleParam"`). */
class TupleParam {
  readonly values: readonly unknown[];
  constructor(values: readonly unknown[]) {
    this.values = values;
  }
}

function normalizeExecValue(value: unknown, nested = false): unknown {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return nested ? value : value.toString();
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) fail("E-TYPE", "Invalid Date passed to exec() parameter.");
    return ms % 1000 === 0 ? instantWire(BigInt(ms / 1000), 0) : instantWire(BigInt(ms), 3);
  }
  if (isDateVal(value)) return civilDate(BigInt(value.days)).text;
  if (isInstantVal(value)) return instantWire(value.ticks, value.precision);
  if (isDecimalVal(value)) return String(value);
  if (Array.isArray(value)) return value.map((item) => normalizeExecValue(item, true));
  if (value instanceof TupleParam) return new TupleParam(value.values.map((item) => normalizeExecValue(item, true)));
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    for (const [k, v] of value.entries()) out.set(normalizeExecValue(k, true), normalizeExecValue(v, true));
    return out;
  }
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

export interface LoadTableOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Target ClickHouse database (defaults to the session's current database). */
  readonly database?: string;
  /** Drop any existing table of the same name before creating it (defaults to `true`). */
  readonly replace?: boolean;
  /** Explicit column schema when loading JS row objects (required for an empty row array). */
  readonly columns?: Spec;
}

export type LocalConnection<C extends CatalogTypes = DynamicCatalog> = {
  annotate(overlays: readonly RoleOverlayInput[]): LocalConnection<C>;
  observe(
    tables: readonly TableName[],
    options?: ExecOptions & { readonly columns?: readonly string[] },
  ): Promise<LocalConnection<C>>;
  /** Execute an async (optionally `{name:Type}` parameterized, L8-safe) DDL/DML statement on the embedded session. */
  exec(statement: string, params?: Readonly<Record<string, unknown>>): Promise<void>;
  exec(statement: CompiledQuery | ExecStatement, options?: WriteOptions): Promise<ExecResult>;
  /** Open a local file (Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, Native) as an attached `Frame` via `@chdf/chdf/sources`. */
  file<S extends Schema = DynamicSchema>(path: string, options?: FileSourceOptions<undefined>): Promise<Frame<S>>;
  file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  file<Spec extends SchemaSpec>(path: string, options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  /** Open an S3 or S3-compatible object path as an attached `Frame` via `@chdf/chdf/sources`. */
  s3<S extends Schema = DynamicSchema>(options: S3SourceOptions<undefined>): Promise<Frame<S>>;
  s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  s3<Spec extends SchemaSpec>(options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  s3<S extends Schema = DynamicSchema>(url: string, options?: Omit<S3SourceOptions<undefined>, "url">): Promise<Frame<S>>;
  s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  s3<Spec extends SchemaSpec>(url: string, options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  /** Open a Cloudflare R2 object path as an attached `Frame` via `@chdf/chdf/sources`. */
  r2<S extends Schema = DynamicSchema>(options: R2SourceOptions<undefined>): Promise<Frame<S>>;
  r2<Spec extends SchemaSpec>(options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  r2<Spec extends SchemaSpec>(options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  /** Open an HTTP/HTTPS file URL as an attached `Frame` via `@chdf/chdf/sources`. */
  url<S extends Schema = DynamicSchema>(targetUrl: string, options?: UrlSourceOptions<undefined>): Promise<Frame<S>>;
  url<Spec extends SchemaSpec>(targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false }): Promise<Frame<SchemaOfSpec<Spec>>>;
  url<Spec extends SchemaSpec>(targetUrl: string, options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true }): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
  /** Open a local SQLite table as an attached `Frame` via `@chdf/chdf/sources`. */
  sqlite<S extends Schema = DynamicSchema>(path: string, table: string, options?: SqliteSourceOptions<undefined>): Promise<Frame<S>>;
  sqlite<Spec extends SchemaSpec>(path: string, table: string, options: SqliteSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open a federated PostgreSQL table as an attached `Frame` via `@chdf/chdf/sources`. */
  postgres<S extends Schema = DynamicSchema>(options: PostgresSourceOptions<undefined>): Promise<Frame<S>>;
  postgres<Spec extends SchemaSpec>(options: PostgresSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open a federated MySQL table as an attached `Frame` via `@chdf/chdf/sources`. */
  mysql<S extends Schema = DynamicSchema>(options: MysqlSourceOptions<undefined>): Promise<Frame<S>>;
  mysql<Spec extends SchemaSpec>(options: MysqlSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open an Apache Iceberg table as an attached `Frame` via `@chdf/chdf/sources`. */
  iceberg<S extends Schema = DynamicSchema>(options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
  iceberg<Spec extends SchemaSpec>(options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open an Apache Iceberg table on S3 via `icebergS3()` as an attached `Frame` via `@chdf/chdf/sources`. */
  icebergS3<S extends Schema = DynamicSchema>(options: IcebergS3SourceOptions<undefined>): Promise<Frame<S>>;
  icebergS3<Spec extends SchemaSpec>(options: IcebergS3SourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open a Delta Lake table as an attached `Frame` via `@chdf/chdf/sources`. */
  deltaLake<S extends Schema = DynamicSchema>(options: LakeSourceOptions<undefined>): Promise<Frame<S>>;
  deltaLake<Spec extends SchemaSpec>(options: LakeSourceOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open an Amazon S3 Tables Iceberg table mounted via `DataLakeCatalog` as an attached `Frame` via `@chdf/chdf/sources`. */
  s3Tables<S extends Schema = DynamicSchema>(options: S3TablesOptions<undefined>): Promise<Frame<S>>;
  s3Tables<Spec extends SchemaSpec>(options: S3TablesOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open a catalog-backed `DataLakeCatalog` table (Glue, Polaris, Lakekeeper, Nessie, R2 Data Catalog) as an attached `Frame` via `@chdf/chdf/sources`. */
  catalogTable<S extends Schema = DynamicSchema>(options: CatalogTableOptions<undefined>): Promise<Frame<S>>;
  catalogTable<Spec extends SchemaSpec>(options: CatalogTableOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Open a Cloudflare Basin Catalog (R2 Data Catalog) table as an attached `Frame` via `@chdf/chdf/sources`. */
  basin<S extends Schema = DynamicSchema>(options: BasinCatalogOptions<undefined>): Promise<Frame<S>>;
  basin<Spec extends SchemaSpec>(options: BasinCatalogOptions<Spec> & { readonly columns: Spec }): Promise<Frame<SchemaOfSpec<Spec>>>;
  /** Re-introspect the embedded catalog so `conn.db`, `conn.catalogVersion`, and `conn.info()` reflect newly created or dropped tables (decision 0186). */
  refresh(): Promise<void>;
  /**
   * Stand up empty schema-identical local databases and tables from a pulled `CatalogSnapshot`
   * (mapping Cloud/cluster `Shared*`/`Replicated*`/`Distributed` engines to local `MergeTree` equivalents by default),
   * and refresh `conn.db` so seeded tables are immediately queryable (decisions 0239, 0241).
   */
  seedCatalog(snapshot: CatalogSnapshot, options?: SeedCatalogOptions): Promise<SeedCatalogResult>;
  /** Create (or replace) a `Memory` table in embedded `chdb` from a `Table` or JS row objects, refresh `conn.db`, and return its `Frame` (decision 0186). */
  loadTable<S extends Schema>(
    name: string,
    table: ResultTable<S>,
    options?: Omit<LoadTableOptions<undefined>, "columns">,
  ): Promise<Frame<S>>;
  loadTable<Spec extends SchemaSpec>(
    name: string,
    rows: readonly InlineRowOf<Spec>[],
    options: LoadTableOptions<Spec> & { readonly columns: Spec },
  ): Promise<Frame<SchemaOfSpec<Spec>>>;
  loadTable<Row extends object>(
    name: string,
    rows: readonly Row[],
    options?: Omit<LoadTableOptions<undefined>, "columns">,
  ): Promise<Frame<InferredInlineSchema<Row>>>;
  /** Async disposal (`await using conn = await connectLocal(...)`), delegating to `disconnect()` (decision 0186). */
  [Symbol.asyncDispose](): Promise<void>;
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
const BUILTIN_CHDB_DATABASES = new Set(["default", "system", "information_schema", "INFORMATION_SCHEMA"]);
const LOAD_TABLE_BATCH_SIZE = 1000;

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
const chdbTransportDatabase = new WeakMap<object, string>();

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
  const isolatedMemDb = isolateMemory && baseDatabase === undefined ? `chdf_mem_${++activeMemSeq}` : undefined;
  const activeDbName = isolatedMemDb ?? baseDatabase ?? "default";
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
    for (const name of applied) {
      try {
        const prev = baseSettings[name];
        session.query(`SET ${name} = ${prev === undefined ? "DEFAULT" : formatSettingLiteral(prev)}`, "Null");
      } catch {
        // Never mask an upstream query error or abort resetting remaining settings.
      }
    }
  };

  const applyPerQuerySettings = (session: ChdbSessionLike, extra: Readonly<Record<string, string>>): string[] => {
    const applied: string[] = [];
    try {
      for (const name of Object.keys(extra)) {
        session.query(`SET ${name} = ${formatSettingLiteral(extra[name]!)}`, "Null");
        applied.push(name);
      }
    } catch (err) {
      resetSettingsBestEffort(session, applied);
      throw err;
    }
    return applied;
  };

  const getSession = async (): Promise<ChdbSessionLike> => {
    if (closed) fail("E-CAPABILITY", "This chdb transport has been closed.");
    if (ownedSession) return ownedSession;
    const mod = await loadChdb(options.chdbModule);
    let session: ChdbSessionLike | undefined;
    let addedRef = false;
    try {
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
      if (!initialized) {
        if (isolatedMemDb !== undefined) {
          session.query(`CREATE DATABASE IF NOT EXISTS ${quoteChdbIdent(isolatedMemDb)} ENGINE = Atomic`, "Null");
          session.query(`USE ${quoteChdbIdent(isolatedMemDb)}`, "Null");
          memDb = isolatedMemDb;
        } else if (baseDatabase !== undefined) {
          if (!BUILTIN_CHDB_DATABASES.has(baseDatabase)) {
            session.query(`CREATE DATABASE IF NOT EXISTS ${quoteChdbIdent(baseDatabase)} ENGINE = Atomic`, "Null");
          }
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
      if (session) {
        try {
          if (typeof session.close === "function") session.close();
          else session.cleanup?.();
        } catch { /* ignore */ }
      }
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

  const unwrapExtBase = (d: ResultTable["columns"][number]["dtype"]): ResultTable["columns"][number]["dtype"] => {
    let cur = d;
    while (cur.kind === "nullable" || cur.kind === "lowCardinality") cur = cur.inner;
    return cur;
  };

  const isNullableExt = (d: ResultTable["columns"][number]["dtype"]): boolean => {
    let cur = d;
    while (cur.kind === "lowCardinality") cur = cur.inner;
    return cur.kind === "nullable";
  };

  const tryBuildArrowColumns = (part: ExternalTablePart): ChdbArrowColumnInput[] | null => {
    if (part.rowCount === 0 || part.format === "RowBinary") return null;
    const tbl = getExternalPartTable(part) as ResultTable | undefined;
    if (!tbl || tbl.numRows !== part.rowCount || tbl.columns.length === 0) return null;
    const out: ChdbArrowColumnInput[] = [];
    for (const colInfo of tbl.columns) {
      const base = unwrapExtBase(colInfo.dtype);
      const col = tbl.col(colInfo.name as never);
      const hasNulls = isNullableExt(colInfo.dtype) || col.nullCount > 0;
      const nulls = hasNulls ? new Array<boolean>(tbl.numRows) : null;
      if (base.kind === "int" && base.bits === 32 && base.signed) {
        const data = new Int32Array(tbl.numRows);
        for (let r = 0; r < tbl.numRows; r++) {
          const v = col.get(r);
          if (v === null || v === undefined) { if (nulls) nulls[r] = false; data[r] = 0; }
          else { if (nulls) nulls[r] = true; data[r] = Number(v); }
        }
        out.push({ name: colInfo.name, type: "Int32", data, ...(nulls ? { nulls } : {}) });
      } else if (base.kind === "int" && base.bits === 64 && base.signed) {
        const data = new BigInt64Array(tbl.numRows);
        for (let r = 0; r < tbl.numRows; r++) {
          const v = col.get(r);
          if (v === null || v === undefined) { if (nulls) nulls[r] = false; data[r] = 0n; }
          else { if (nulls) nulls[r] = true; data[r] = typeof v === "bigint" ? v : BigInt(v as number); }
        }
        out.push({ name: colInfo.name, type: "Int64", data, ...(nulls ? { nulls } : {}) });
      } else if (base.kind === "float" && base.bits === 64) {
        const data = new Float64Array(tbl.numRows);
        for (let r = 0; r < tbl.numRows; r++) {
          const v = col.get(r);
          if (v === null || v === undefined) { if (nulls) nulls[r] = false; data[r] = 0; }
          else { if (nulls) nulls[r] = true; data[r] = Number(v); }
        }
        out.push({ name: colInfo.name, type: "Float64", data, ...(nulls ? { nulls } : {}) });
      } else if (base.kind === "bool") {
        const data = new Array<boolean>(tbl.numRows);
        for (let r = 0; r < tbl.numRows; r++) {
          const v = col.get(r);
          if (v === null || v === undefined) { if (nulls) nulls[r] = false; data[r] = false; }
          else { if (nulls) nulls[r] = true; data[r] = Boolean(v); }
        }
        out.push({ name: colInfo.name, type: "Bool", data, ...(nulls ? { nulls } : {}) });
      } else if (base.kind === "string" && base.fixed === undefined) {
        const data = new Array<string>(tbl.numRows);
        for (let r = 0; r < tbl.numRows; r++) {
          const v = col.get(r);
          if (v === null || v === undefined) { if (nulls) nulls[r] = false; data[r] = ""; }
          else if (typeof v === "string") { if (nulls) nulls[r] = true; data[r] = v; }
          else return null;
        }
        out.push({ name: colInfo.name, type: "String", data, ...(nulls ? { nulls } : {}) });
      } else {
        return null;
      }
    }
    return out;
  };

  /** Token-aware scan of bare backtick table references following FROM or JOIN (L8). */
  const scanExtTableRefs = (sqlText: string, targets: ReadonlySet<string>, rewrite?: ReadonlySet<string>): { readonly counts: Map<string, number>; readonly sql: string } => {
    const counts = new Map<string, number>();
    let out = "";
    let last = 0;
    let prevKw = "";
    let i = 0;
    const n = sqlText.length;
    while (i < n) {
      const ch = sqlText[i]!;
      if (ch === "'") {
        i++;
        while (i < n) {
          if (sqlText[i] === "\\") { i += 2; continue; }
          if (sqlText[i] === "'") {
            if (sqlText[i + 1] === "'") { i += 2; continue; }
            i++;
            break;
          }
          i++;
        }
        prevKw = "";
        continue;
      }
      if (ch === "-" && sqlText[i + 1] === "-") {
        while (i < n && sqlText[i] !== "\n") i++;
        continue;
      }
      if (ch === "/" && sqlText[i + 1] === "*") {
        i += 2;
        while (i < n && !(sqlText[i] === "*" && sqlText[i + 1] === "/")) i++;
        i += 2;
        continue;
      }
      if (ch === "`") {
        const start = i;
        i++;
        let ident = "";
        while (i < n) {
          if (sqlText[i] === "`") {
            if (sqlText[i + 1] === "`") { ident += "`"; i += 2; continue; }
            i++;
            break;
          }
          ident += sqlText[i]!;
          i++;
        }
        if ((prevKw === "FROM" || prevKw === "JOIN") && targets.has(ident)) {
          let look = i;
          while (look < n && /\s/.test(sqlText[look]!)) look++;
          if (sqlText[look] !== ".") {
            counts.set(ident, (counts.get(ident) ?? 0) + 1);
            if (rewrite?.has(ident)) {
              out += `${sqlText.slice(last, start)}arrowstream('${ident}')`;
              last = i;
            }
          }
        }
        prevKw = "";
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        const start = i;
        while (i < n && /[A-Za-z0-9_]/.test(sqlText[i]!)) i++;
        prevKw = sqlText.slice(start, i).toUpperCase();
        continue;
      }
      if (!/\s/.test(ch)) prevKw = "";
      i++;
    }
    return { counts, sql: rewrite?.size ? `${out}${sqlText.slice(last)}` : sqlText };
  };

  const mountExternalTables = async (
    session: ChdbSessionLike,
    sqlText: string,
    extTables: readonly ExternalTablePart[] | undefined,
  ): Promise<{ readonly sql: string; readonly cleanup: () => void }> => {
    if (!extTables?.length) return { sql: sqlText, cleanup: () => {} };
    checkExternalBudgets(extTables);
    const mod = await loadChdb(options.chdbModule);
    const names = new Set(extTables.map((e) => { validateExternalTableName(e.name); return e.name; }));
    const { counts } = scanExtTableRefs(sqlText, names);
    const handles: ChdbArrowTableHandleLike[] = [];
    const tempNames: string[] = [];
    const arrowNames = new Set<string>();
    const cleanup = (): void => {
      for (const h of handles) {
        try { h.close(); } catch { /* ignore */ }
      }
      for (const t of tempNames) {
        try { session.query(`DROP TEMPORARY TABLE IF EXISTS ${quoteChdbIdent(t)}`, "Null"); } catch { /* ignore */ }
      }
    };
    try {
      for (const part of extTables) {
        const refs = counts.get(part.name) ?? 0;
        const arrowCols = mod.registerArrowTable && refs <= 1 ? tryBuildArrowColumns(part) : null;
        if (arrowCols && mod.registerArrowTable) {
          handles.push(mod.registerArrowTable(part.name, arrowCols, { session }));
          arrowNames.add(part.name);
        } else {
          session.query(`CREATE TEMPORARY TABLE ${quoteChdbIdent(part.name)} (${part.structure}) ENGINE = Memory`, "Null");
          tempNames.push(part.name);
          if (part.rowCount > 0) {
            if (part.format === "RowBinary") {
              const tbl = getExternalPartTable(part) as ResultTable | undefined;
              if (!tbl) {
                fail("E-INTERNAL", `Missing backing Table for RowBinary external table ${JSON.stringify(part.name)}.`);
              }
              await insertTableIntoChdb(session, quoteChdbIdent(part.name), tbl);
            } else if (typeof session.insert === "function") {
              await session.insert({ table: part.name, values: part.body, format: "JSONEachRow" });
            } else {
              const payload = new TextDecoder().decode(part.body);
              session.query(`INSERT INTO ${quoteChdbIdent(part.name)} FORMAT JSONEachRow\n${payload}`, "Null");
            }
          }
        }
      }
      const rewritten = arrowNames.size > 0 ? scanExtTableRefs(sqlText, names, arrowNames).sql : sqlText;
      return { sql: rewritten, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  };

  const runBytes = (
    sqlText: string,
    params: Record<string, unknown>,
    format: "RowBinaryWithNamesAndTypes" | "ArrowStream",
    extraSettings: Record<string, string>,
    signal?: AbortSignal,
    extTables?: readonly ExternalTablePart[],
  ) =>
    enqueue(async () => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Query was aborted.", "AbortError");
      const session = await getSession();
      const applied = applyPerQuerySettings(session, extraSettings);
      let mounted: Awaited<ReturnType<typeof mountExternalTables>> | undefined;
      try {
        mounted = await mountExternalTables(session, sqlText, extTables);
        const opts = signal ? { format, signal } : { format };
        const res = Object.keys(params).length
          ? await session.queryBindAsync(mounted.sql, params, opts)
          : await session.queryAsync(mounted.sql, opts);
        return {
          bytes: res.bytes(),
          elapsed: res.elapsed,
          rowsRead: res.rowsRead,
          bytesRead: res.bytesRead,
        };
      } finally {
        mounted?.cleanup();
        resetSettingsBestEffort(session, applied);
      }
    });

  const closeFn = async (): Promise<void> => {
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
  };

  const transportObj: Record<PropertyKey, unknown> = {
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
      const execSql = (query.wireSql || query.sql).replace(/(?:\s+FORMAT\s+\S+)?\s*;?\s*$/i, "");
      const codec: Codec = query.codec;
      const format: "RowBinaryWithNamesAndTypes" | "ArrowStream" =
        codec === "row_binary" ? "RowBinaryWithNamesAndTypes" : "ArrowStream";

      const perQuery: Record<string, string> = {};
      if (format === "ArrowStream") perQuery["output_format_arrow_compression_method"] = "none";
      for (const [k, v] of query.settings) {
        if (!HTTP_ONLY_SETTINGS.has(k) && !HTTP_SESSION_PARAMS.has(k) && SETTING_NAME.test(k)) perQuery[k] = v;
      }

      const predecoded = predecodedChdbParams.get(request);
      const rawParams = predecoded ?? wireParams(query as never);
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
            const applied = applyPerQuerySettings(session, perQuery);
            let mounted: Awaited<ReturnType<typeof mountExternalTables>> | undefined;
            let stream: ChdbQueryStreamLike | undefined;
            let completed = false;
            try {
              mounted = await mountExternalTables(session, execSql, query.externalTables);
              if (!canStream) {
                const opts = request.signal ? { format, signal: request.signal } : { format };
                const res = hasParams
                  ? await session.queryBindAsync(mounted.sql, params, opts)
                  : await session.queryAsync(mounted.sql, opts);
                yield res.bytes();
                return;
              }
              const streamOpts = request.signal ? { format, signal: request.signal } : { format };
              stream = hasParams
                ? session.queryStreamBind!(mounted.sql, params, streamOpts)
                : session.queryStream!(mounted.sql, streamOpts);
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
              const loc = mapServerErrorLocation(exc.message, query, mounted?.sql ?? execSql);
              throw new ChdfError("E-SERVER", exc.message, {
                server: { code: exc.code, message: exc.message, queryId: request.queryId },
                ...(loc?.verb !== undefined ? { verb: loc.verb } : {}),
                ...(loc?.path !== undefined ? { path: loc.path } : {}),
              });
            } finally {
              if (stream && !stream.closed) {
                try { stream.cancel(); } catch { /* ignore */ }
              }
              mounted?.cleanup();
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
        reply = await runBytes(execSql, params, format, perQuery, request.signal, query.externalTables);
      } catch (error) {
        if (error instanceof ChdfError) throw error;
        if (request.signal?.aborted) throw request.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
        const exc = parseServerException(error instanceof Error ? error.message : String(error));
        const loc = mapServerErrorLocation(exc.message, query, execSql);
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

    close: closeFn,
  };
  if (typeof Symbol !== "undefined" && "asyncDispose" in Symbol) {
    transportObj[Symbol.asyncDispose] = closeFn;
  }
  const frozenTransport = Object.freeze(transportObj) as unknown as ChdbTransport;
  chdbTransportDatabase.set(frozenTransport, activeDbName);

  const unquoteIdent = (raw: string): string => {
    const s = raw.trim();
    if (s.startsWith("`") && s.endsWith("`")) return s.slice(1, -1).replace(/``/g, "`");
    return s;
  };
  const parseInsertHeader = (insertSql: string): { readonly rawTable: string; readonly safeTable?: string; readonly columns: readonly string[] } => {
    const m = /^INSERT\s+INTO\s+((?:`(?:[^`]|``)*`|[A-Za-z0-9_]+)(?:\.(?:`(?:[^`]|``)*`|[A-Za-z0-9_]+))?)(?:\s+\((.+)\))?\s+FORMAT\s+JSONEachRow$/is.exec(insertSql);
    if (!m) fail("E-INTERNAL", `Unexpected chdb insert SQL header: ${insertSql}`);
    const rawTable = m[1]!;
    const segs: string[] = [];
    {
      let p = 0;
      while (p < rawTable.length) {
        if (rawTable[p] === "`") {
          let j = p + 1;
          while (j < rawTable.length) {
            if (rawTable[j] === "`") {
              if (rawTable[j + 1] === "`") { j += 2; continue; }
              break;
            }
            j++;
          }
          segs.push(unquoteIdent(rawTable.slice(p, j + 1)));
          p = j + 1;
          if (rawTable[p] === ".") p++;
        } else {
          const dot = rawTable.indexOf(".", p);
          const end = dot < 0 ? rawTable.length : dot;
          segs.push(rawTable.slice(p, end));
          p = dot < 0 ? rawTable.length : dot + 1;
        }
      }
    }
    const safeTable = segs.every((s) => /^[A-Za-z0-9_]+$/.test(s)) ? segs.join(".") : undefined;
    const rawCols = m[2];
    const columns: string[] = [];
    if (rawCols) {
      let i = 0;
      while (i < rawCols.length) {
        while (i < rawCols.length && (rawCols[i] === " " || rawCols[i] === ",")) i++;
        if (i >= rawCols.length) break;
        if (rawCols[i] === "`") {
          let j = i + 1;
          while (j < rawCols.length) {
            if (rawCols[j] === "`") {
              if (rawCols[j + 1] === "`") { j += 2; continue; }
              break;
            }
            j++;
          }
          columns.push(unquoteIdent(rawCols.slice(i, j + 1)));
          i = j + 1;
        } else {
          let j = i;
          while (j < rawCols.length && rawCols[j] !== "," && rawCols[j] !== " ") j++;
          columns.push(rawCols.slice(i, j));
          i = j;
        }
      }
    }
    return { rawTable, ...(safeTable !== undefined ? { safeTable } : {}), columns };
  };

  const chdbWriter: TransportWriter = {
    preferredInsertFormat: "json",

    async exec(req) {
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
      const startMs = Date.now();
      const params: Record<string, unknown> = {};
      if (req.params) {
        for (const [k, v] of Object.entries(req.params)) {
          params[k] = typeof v === "object" && v !== null && !Array.isArray(v) ? wireParamText(v) : v;
        }
      }
      const perQuery: Record<string, string> = {};
      if (req.settings) {
        for (const [k, v] of Object.entries(req.settings)) {
          if (!HTTP_ONLY_SETTINGS.has(k) && !HTTP_SESSION_PARAMS.has(k) && SETTING_NAME.test(k)) perQuery[k] = String(v);
        }
      }
      return await enqueue(async () => {
        if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
        const session = await getSession();
        const applied = applyPerQuerySettings(session, perQuery);
        try {
          const opts = req.signal ? { format: "Null", signal: req.signal } : { format: "Null" };
          if (Object.keys(params).length > 0) {
            await session.queryBindAsync(req.sql, params, opts);
          } else {
            await session.queryAsync(req.sql, opts);
          }
          return {
            queryId: req.queryId,
            rowsWritten: 0n,
            bytesWritten: 0n,
            elapsedMs: Math.max(0, Date.now() - startMs),
          };
        } catch (error) {
          if (error instanceof ChdfError) throw error;
          if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
          const exc = parseServerException(error instanceof Error ? error.message : String(error));
          throw new ChdfError("E-SERVER", exc.message, {
            server: { code: exc.code, message: exc.message, queryId: req.queryId },
          });
        } finally {
          resetSettingsBestEffort(session, applied);
        }
      });
    },

    async insert(req) {
      if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
      const startMs = Date.now();
      const { safeTable, columns } = parseInsertHeader(req.insertSql);
      const perQuery: Record<string, string> = {};
      if (req.settings) {
        for (const [k, v] of Object.entries(req.settings)) {
          if (!HTTP_ONLY_SETTINGS.has(k) && !HTTP_SESSION_PARAMS.has(k) && SETTING_NAME.test(k)) perQuery[k] = String(v);
        }
      }
      return await enqueue(async () => {
        if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
        const session = await getSession();
        const colsSafe = columns.every((c) => /^[A-Za-z0-9_]+$/.test(c));
        try {
          if (safeTable && colsSafe && typeof session.insert === "function") {
            const summary = await session.insert({
              table: safeTable,
              values: req.body,
              format: "JSONEachRow",
              ...(columns.length > 0 ? { columns } : {}),
              ...(Object.keys(perQuery).length > 0 ? { settings: perQuery } : {}),
              ...(req.signal ? { signal: req.signal } : {}),
            });
            return {
              queryId: req.queryId,
              rowsWritten: BigInt(summary.rowsWritten ?? req.rowCount),
              bytesWritten: BigInt(summary.bytesWritten ?? summary.bytesSent ?? req.body.byteLength),
              elapsedMs: Number.isFinite(summary.elapsed) ? summary.elapsed * 1000 : Math.max(0, Date.now() - startMs),
            };
          }
          const applied = applyPerQuerySettings(session, perQuery);
          try {
            const sqlPayload = `${req.insertSql}\n${new TextDecoder().decode(req.body)}`;
            const opts = req.signal ? { format: "Null", signal: req.signal } : { format: "Null" };
            await session.queryAsync(sqlPayload, opts);
          } finally {
            resetSettingsBestEffort(session, applied);
          }
          return {
            queryId: req.queryId,
            rowsWritten: BigInt(req.rowCount),
            bytesWritten: BigInt(req.body.byteLength),
            elapsedMs: Math.max(0, Date.now() - startMs),
          };
        } catch (error) {
          if (error instanceof ChdfError) throw error;
          if (req.signal?.aborted) throw req.signal.reason ?? new DOMException("Query was aborted.", "AbortError");
          const exc = parseServerException(error instanceof Error ? error.message : String(error));
          throw new ChdfError("E-SERVER", exc.message, {
            server: { code: exc.code, message: exc.message, queryId: req.queryId },
          });
        }
      });
    },
  };
  registerTransportWriter(frozenTransport, Object.freeze(chdbWriter));

  return frozenTransport;
}

const isDecimalVal = (v: unknown): v is { readonly unscaled: bigint; readonly scale: number } =>
  v !== null && typeof v === "object" && typeof (v as { unscaled?: unknown }).unscaled === "bigint" && typeof (v as { scale?: unknown }).scale === "number";

const isDateVal = (v: unknown): v is { readonly days: number; toISOString(): string } =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { days?: unknown }).days === "number" &&
  typeof (v as { toISOString?: unknown }).toISOString === "function" &&
  !("ticks" in v);

const isInstantVal = (v: unknown): v is { readonly ticks: bigint; readonly precision: number; toISOString(): string } =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { ticks?: unknown }).ticks === "bigint" &&
  typeof (v as { precision?: unknown }).precision === "number" &&
  typeof (v as { toISOString?: unknown }).toISOString === "function";

const CHDB_HEX_LUT: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));
const CHDB_UTF8_ENC = new TextEncoder();

function bytesToHexChdb(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) out += CHDB_HEX_LUT[bytes[i]!]!;
  return out;
}

const GEOM_PARAM_TYPE =
  "Tuple(Int8, Tuple(Float64, Float64), Array(Tuple(Float64, Float64)), Array(Array(Tuple(Float64, Float64))), Array(Tuple(Float64, Float64)), Array(Array(Tuple(Float64, Float64))), Array(Array(Array(Tuple(Float64, Float64)))))";
const EMPTY_GEO_PT = new TupleParam([0, 0]);
const EMPTY_GEOM_NULL = new TupleParam([-1, EMPTY_GEO_PT, [], [], [], [], []]);
const GEOM_VARIANT_TAG: Readonly<Record<string, number>> = {
  Point: 0,
  LineString: 1,
  Polygon: 2,
  MultiPoint: 3,
  MultiLineString: 4,
  MultiPolygon: 5,
};

function geoWireParamType(geo: GeoKind): string {
  switch (geo) {
    case "Point": return "Tuple(Float64, Float64)";
    case "Ring":
    case "LineString":
    case "MultiPoint": return "Array(Tuple(Float64, Float64))";
    case "Polygon":
    case "MultiLineString": return "Array(Array(Tuple(Float64, Float64)))";
    case "MultiPolygon": return "Array(Array(Array(Tuple(Float64, Float64))))";
    case "Geometry": return GEOM_PARAM_TYPE;
  }
}

function hasBinaryBytesValue(value: unknown): boolean {
  if (value instanceof Uint8Array) return true;
  if (Array.isArray(value)) return value.some(hasBinaryBytesValue);
  if (value instanceof Map) {
    for (const [k, v] of value.entries()) {
      if (hasBinaryBytesValue(k) || hasBinaryBytesValue(v)) return true;
    }
  } else if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    for (const v of Object.values(value)) {
      if (hasBinaryBytesValue(v)) return true;
    }
  }
  return false;
}

function rtContainsString(rt: RType): boolean {
  if (rt.kind === "string") return true;
  if (rt.kind === "array") return rt.item ? rtContainsString(rt.item) : true;
  if (rt.kind === "map") return (rt.key ? rtContainsString(rt.key) : true) || (rt.item ? rtContainsString(rt.item) : true);
  if (rt.kind === "tuple") return (rt.elements ?? []).some(rtContainsString);
  return false;
}

function needsColumnarTransform(rt: RType, hexBinary: boolean): boolean {
  if (rt.kind === "geo") return true;
  if (rt.kind === "string" && hexBinary) return true;
  if (rt.kind === "array") return needsColumnarTransform(rt.item ?? t.String.rt, hexBinary);
  if (rt.kind === "map") return needsColumnarTransform(rt.key ?? t.String.rt, hexBinary) || needsColumnarTransform(rt.item ?? t.String.rt, hexBinary);
  if (rt.kind === "tuple") return (rt.elements ?? []).some((el) => needsColumnarTransform(el, hexBinary));
  return false;
}

/** Parameter wire type for columnar `chdb` binding (Decimal/Float pass as String then CAST; binary as hex String; geo as native Tuple/Array/Variant-tuple). */
function loadParamType(rt: RType, hexBinary = false): string {
  const wrap = (inner: string): string => (rt.nullable ? `Nullable(${inner})` : inner);
  if (rt.kind === "h3") return wrap("UInt64");
  if (rt.kind === "geo") return geoWireParamType(rt.geo!);
  if (rt.kind === "string" && hexBinary) return wrap("String");
  if (rt.kind === "decimal" || rt.kind === "float") return wrap("String");
  if (rt.kind === "array") return `Array(${loadParamType(rt.item ?? t.String.rt, hexBinary)})`;
  if (rt.kind === "map") return `Map(${loadParamType(rt.key ?? t.String.rt, hexBinary)}, ${loadParamType(rt.item ?? t.String.rt, hexBinary)})`;
  if (rt.kind === "tuple") return `Tuple(${(rt.elements ?? []).map((el: RType) => loadParamType(el, hexBinary)).join(", ")})`;
  return wrap(sqlTypeText(rt.text));
}

function buildColumnarSelectExpr(exprSql: string, rt: RType, hexBinary: boolean, depth = 0): string {
  const sqlT = sqlTypeText(rt.nullable && !rt.text.startsWith("Nullable(") && rt.kind !== "array" && rt.kind !== "map" && rt.kind !== "geo" ? `Nullable(${rt.text})` : rt.text);
  if (!needsColumnarTransform(rt, hexBinary)) {
    const pType = loadParamType(rt, hexBinary);
    return pType === sqlT ? exprSql : `CAST(${exprSql} AS ${sqlT})`;
  }
  if (rt.kind === "geo") {
    if (rt.geo === "Geometry") {
      return `multiIf(${exprSql}.1 = 0, CAST(CAST(${exprSql}.2 AS Point) AS Geometry), ${exprSql}.1 = 1, CAST(CAST(${exprSql}.3 AS LineString) AS Geometry), ${exprSql}.1 = 2, CAST(CAST(${exprSql}.4 AS Polygon) AS Geometry), ${exprSql}.1 = 3, CAST(CAST(${exprSql}.5 AS MultiPoint) AS Geometry), ${exprSql}.1 = 4, CAST(CAST(${exprSql}.6 AS MultiLineString) AS Geometry), ${exprSql}.1 = 5, CAST(CAST(${exprSql}.7 AS MultiPolygon) AS Geometry), CAST(NULL AS Geometry))`;
    }
    return `CAST(${exprSql} AS ${rt.geo!})`;
  }
  if (rt.kind === "string" && hexBinary) {
    const fixedMatch = /^FixedString\((\d+)\)$/.exec(rt.text.replace(/^Nullable\((.*)\)$/, "$1"));
    if (fixedMatch) {
      const n = fixedMatch[1]!;
      return `CAST(unhex(${exprSql}) AS ${rt.nullable ? `Nullable(FixedString(${n}))` : `FixedString(${n})`})`;
    }
    return `unhex(${exprSql})`;
  }
  if (rt.kind === "array") {
    const v = `_v${depth}`;
    return `arrayMap(${v} -> ${buildColumnarSelectExpr(v, rt.item ?? t.String.rt, hexBinary, depth + 1)}, ${exprSql})`;
  }
  if (rt.kind === "map") {
    const kRt = rt.key ?? t.String.rt;
    const vRt = rt.item ?? t.String.rt;
    const kExpr = needsColumnarTransform(kRt, hexBinary)
      ? `arrayMap(_k${depth} -> ${buildColumnarSelectExpr(`_k${depth}`, kRt, hexBinary, depth + 1)}, mapKeys(${exprSql}))`
      : `mapKeys(${exprSql})`;
    const vExpr = needsColumnarTransform(vRt, hexBinary)
      ? `arrayMap(_v${depth} -> ${buildColumnarSelectExpr(`_v${depth}`, vRt, hexBinary, depth + 1)}, mapValues(${exprSql}))`
      : `mapValues(${exprSql})`;
    return `mapFromArrays(${kExpr}, ${vExpr})`;
  }
  if (rt.kind === "tuple") {
    const els = rt.elements ?? [];
    const inner = els.map((el, j) => buildColumnarSelectExpr(`${exprSql}.${j + 1}`, el, hexBinary, depth + 1)).join(", ");
    return `CAST(tuple(${inner}) AS ${sqlT})`;
  }
  return `CAST(${exprSql} AS ${sqlT})`;
}

function bindGeoTuple(value: unknown, geo: GeoKind, colName: string): unknown {
  const toPt = (raw: unknown): TupleParam => {
    if (!Array.isArray(raw) || raw.length !== 2) {
      fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${geo}) expected a [lon, lat] pair.`);
    }
    const x = Number(raw[0]);
    const y = Number(raw[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${geo}) coordinates must be finite numbers.`);
    }
    return new TupleParam([x, y]);
  };
  const toSeq = (raw: unknown): TupleParam[] => {
    if (!Array.isArray(raw)) fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${geo}) expected an array of points.`);
    return raw.map(toPt);
  };
  const toRings = (raw: unknown): TupleParam[][] => {
    if (!Array.isArray(raw)) fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${geo}) expected an array of rings.`);
    return raw.map(toSeq);
  };
  switch (geo) {
    case "Point": return toPt(value);
    case "Ring":
    case "LineString":
    case "MultiPoint": return toSeq(value);
    case "Polygon":
    case "MultiLineString": return toRings(value);
    case "MultiPolygon": {
      if (!Array.isArray(value)) fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${geo}) expected an array of polygons.`);
      return value.map(toRings);
    }
    case "Geometry": {
      if (value === null || value === undefined) return EMPTY_GEOM_NULL;
      if (typeof value !== "object" || Array.isArray(value)) {
        fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (Geometry) expected { type, coordinates } or null.`);
      }
      const g = value as { readonly type?: unknown; readonly coordinates?: unknown };
      const tag = typeof g.type === "string" ? GEOM_VARIANT_TAG[g.type] : undefined;
      if (tag === undefined) {
        fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (Geometry) has unsupported type ${JSON.stringify(g.type)}.`);
      }
      const coords = g.coordinates;
      return new TupleParam([
        tag,
        tag === 0 ? toPt(coords) : EMPTY_GEO_PT,
        tag === 1 ? toSeq(coords) : [],
        tag === 2 ? toRings(coords) : [],
        tag === 3 ? toSeq(coords) : [],
        tag === 4 ? toRings(coords) : [],
        tag === 5 ? (Array.isArray(coords) ? coords.map(toRings) : fail("E-TYPE", `Invalid MultiPolygon in ${JSON.stringify(colName)}.`)) : [],
      ]);
    }
  }
}

/** Validate and convert one `loadTable()` cell into a native `chdb` parameter value (L8, exact types, zero double-escaping). */
function bindLoadCell(value: unknown, rt: RType, colName: string, hexBinary = false): unknown {
  if (rt.kind === "geo" && rt.geo === "Geometry") {
    return bindGeoTuple(value, "Geometry", colName);
  }
  if (value === null || value === undefined) {
    if (!rt.nullable) fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${rt.text}) is not Nullable.`);
    return null;
  }
  if (rt.kind === "geo") {
    return bindGeoTuple(value, rt.geo!, colName);
  }
  if (rt.kind === "string" && hexBinary) {
    let bytes: Uint8Array;
    if (value instanceof Uint8Array) bytes = value;
    else if (typeof value === "string") bytes = CHDB_UTF8_ENC.encode(value);
    else return fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is ${rt.text}, expected a string or Uint8Array.`);
    const fixedMatch = /^FixedString\((\d+)\)$/.exec(rt.text.replace(/^Nullable\((.*)\)$/, "$1"));
    if (fixedMatch) {
      const fixedLen = Number(fixedMatch[1]!);
      if (bytes.byteLength > fixedLen) {
        fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} (${rt.text}) value of ${bytes.byteLength} bytes exceeds FixedString(${fixedLen}).`);
      }
      if (bytes.byteLength < fixedLen) {
        const padded = new Uint8Array(fixedLen);
        padded.set(bytes);
        bytes = padded;
      }
    }
    return bytesToHexChdb(bytes);
  }
  if (rt.kind === "array") {
    if (!Array.isArray(value)) fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is ${rt.text}, expected an array.`);
    const itemRt = rt.item ?? t.String.rt;
    return value.map((el) => bindLoadCell(el, itemRt, colName, hexBinary));
  }
  if (rt.kind === "map") {
    const entries =
      value instanceof Map
        ? [...value.entries()]
        : typeof value === "object" && !Array.isArray(value)
          ? Object.entries(value as Record<string, unknown>)
          : null;
    if (!entries) fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is ${rt.text}, expected a Map or record.`);
    const kRt = rt.key ?? t.String.rt;
    const vRt = rt.item ?? t.String.rt;
    const out = new Map<unknown, unknown>();
    for (const [k, v] of entries) out.set(bindLoadCell(k, kRt, colName, hexBinary), bindLoadCell(v, vRt, colName, hexBinary));
    return out;
  }
  if (rt.kind === "tuple") {
    const items = rt.elements ?? [];
    const hasAllNames = Boolean(
      rt.elementNames &&
      rt.elementNames.length === items.length &&
      rt.elementNames.every((n): n is string => typeof n === "string"),
    );
    let rawItems: readonly unknown[];
    if (Array.isArray(value)) {
      if (value.length !== items.length) {
        fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is ${rt.text}, expected a ${items.length}-element tuple.`);
      }
      rawItems = value;
    } else if (hasAllNames && value !== null && typeof value === "object") {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is ${rt.text}, expected a tuple array or plain object.`);
      }
      const rec = value as Record<string, unknown>;
      const fieldNames = rt.elementNames as readonly string[];
      const allowed = new Set(fieldNames);
      for (const k of Object.keys(rec)) {
        if (!allowed.has(k)) {
          fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} has unexpected field ${JSON.stringify(k)} for ${rt.text}.`);
        }
      }
      const ordered: unknown[] = [];
      for (let i = 0; i < fieldNames.length; i++) {
        const field = fieldNames[i]!;
        if (Object.hasOwn(rec, field)) {
          ordered.push(rec[field]);
        } else if (items[i]!.nullable) {
          ordered.push(null);
        } else {
          fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is missing required field ${JSON.stringify(field)} for ${rt.text}.`);
        }
      }
      rawItems = ordered;
    } else {
      fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} is ${rt.text}, expected a ${items.length}-element tuple${hasAllNames ? " or plain object" : ""}.`);
    }
    return new TupleParam(items.map((elRt: RType, i: number) => bindLoadCell(rawItems[i], elRt, colName, hexBinary)));
  }
  if (rt.kind === "float" && typeof value === "number" && !Number.isFinite(value)) {
    return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
  }
  if (rt.kind === "decimal" && isDecimalVal(value)) {
    value = String(value);
  } else if (rt.kind === "date" && isDateVal(value)) {
    value = value.toISOString();
  } else if (rt.kind === "time" && isInstantVal(value)) {
    value = value.toISOString();
  } else if (rt.kind === "string" && value instanceof Uint8Array) {
    value = new TextDecoder().decode(value);
  }
  const canon = canonical(value, rt, `loadTable() column ${JSON.stringify(colName)}`);
  if (canon === null) return null;
  if (typeof canon !== "string") return canon;
  if (rt.kind === "int" || rt.kind === "h3") return BigInt(canon);
  if (rt.kind === "bool") return canon === "true";
  if (rt.kind === "decimal" || rt.kind === "float") return canon;
  if (rt.kind === "date") return civilDate(BigInt(canon)).text;
  if (rt.kind === "time") return instantWire(BigInt(canon), rt.precision ?? 0);
  return canon;
}

interface ColumnarLoadSpec {
  readonly name: string;
  readonly rt: RType;
  readonly typeText: string;
  readonly paramType: string;
  readonly hexBinary: boolean;
}

function buildColumnarInsertSql(targetSql: string, cols: readonly ColumnarLoadSpec[]): string {
  const colList = cols.map((c) => quoteChdbIdent(c.name)).join(", ");
  const paramDecls = cols.map((c, i) => `{_chdf_c${i}:Array(${c.paramType})}`).join(", ");
  const selectCols = cols.map((c, i) => buildColumnarSelectExpr(`_t.${i + 1}`, c.rt, c.hexBinary)).join(", ");
  return `INSERT INTO ${targetSql} (${colList}) SELECT ${selectCols} FROM (SELECT arrayJoin(arrayZip(${paramDecls})) AS _t)`;
}

function prepareTableColumnarLoad(
  tbl: ResultTable<Schema>,
): { readonly cols: readonly ColumnarLoadSpec[]; readonly batches: readonly Record<string, readonly unknown[]>[] } {
  const numRows = tbl.numRows;
  if (tbl.columns.length === 0) {
    fail("E-TYPE", "loadTable() requires a Table with at least one column.");
  }
  const cols: ColumnarLoadSpec[] = [];
  const colHandles: ReturnType<ResultTable<Schema>["col"]>[] = [];
  for (const colInfo of tbl.columns) {
    const clean = userName(colInfo.name, "A column");
    const spec = specOf(colInfo.dtype);
    if (!spec) {
      fail("E-TYPE", `loadTable() cannot create a Memory table column for unsupported ClickHouse type ${JSON.stringify(colInfo.typeText)} on ${JSON.stringify(clean)}.`);
    }
    const handle = tbl.col(clean as never);
    let hexBinary = false;
    if (spec.rt.kind === "string" && numRows > 0) {
      for (let r = 0; r < numRows; r++) {
        const rawBytes = handle.getBytes(r);
        if (rawBytes !== null && !isValidUtf8(rawBytes)) {
          hexBinary = true;
          break;
        }
      }
    } else if (numRows > 0 && rtContainsString(spec.rt)) {
      for (let r = 0; r < numRows; r++) {
        if (hasBinaryBytesValue(handle.get(r))) {
          hexBinary = true;
          break;
        }
      }
    }
    cols.push({
      name: clean,
      rt: spec.rt,
      typeText: sqlTypeText(spec.text),
      paramType: loadParamType(spec.rt, hexBinary),
      hexBinary,
    });
    colHandles.push(handle);
  }
  const batches: Record<string, readonly unknown[]>[] = [];
  for (let start = 0; start < numRows; start += LOAD_TABLE_BATCH_SIZE) {
    const end = Math.min(numRows, start + LOAD_TABLE_BATCH_SIZE);
    const rec: Record<string, unknown[]> = Object.create(null) as Record<string, unknown[]>;
    for (let ci = 0; ci < cols.length; ci++) {
      const c = cols[ci]!;
      const handle = colHandles[ci]!;
      const arr = new Array<unknown>(end - start);
      const readRawBytes = c.hexBinary && c.rt.kind === "string";
      for (let r = start; r < end; r++) {
        const rawVal = readRawBytes ? handle.getBytes(r) : handle.get(r);
        arr[r - start] = bindLoadCell(rawVal, c.rt, c.name, c.hexBinary);
      }
      rec[`_chdf_c${ci}`] = arr;
    }
    batches.push(rec);
  }
  return { cols, batches };
}

async function insertTableIntoChdb(session: ChdbSessionLike, targetSql: string, tbl: ResultTable<Schema>): Promise<void> {
  if (tbl.numRows === 0) return;
  const { cols, batches } = prepareTableColumnarLoad(tbl);
  const insertSql = buildColumnarInsertSql(targetSql, cols);
  for (const batch of batches) {
    await session.queryBindAsync(insertSql, batch as Record<string, unknown>, { format: "Null" });
  }
}

function isResultTableLike(v: unknown): v is ResultTable<Schema> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    typeof (v as ResultTable).col === "function" &&
    Array.isArray((v as ResultTable).columns) &&
    typeof (v as ResultTable).numRows === "number"
  );
}

/**
 * Connect to an embedded in-process ClickHouse engine (`chdb`) with zero server setup.
 * Accepts either a path string shorthand (`connectLocal("./warehouse.chdb", options?)`) or an options record (`connectLocal({ path?, ... })`).
 * Pair with `@chdf/chdf/sources` (`file()`, `sqlite()`, `url()`, `s3()`, `postgres()`, `mysql()`, `iceberg()`, `deltaLake()`)
 * for instant local analytics and federated joins.
 */
export async function connectLocal<C extends CatalogTypes = DynamicCatalog>(
  path: string,
  options?: Omit<ConnectLocalOptions, "path">,
): Promise<LocalConnection<C>>;
export async function connectLocal<C extends CatalogTypes = DynamicCatalog>(
  options?: ConnectLocalOptions,
): Promise<LocalConnection<C>>;
export async function connectLocal<C extends CatalogTypes = DynamicCatalog>(
  pathOrOptions?: string | ConnectLocalOptions,
  maybeOptions?: Omit<ConnectLocalOptions, "path">,
): Promise<LocalConnection<C>> {
  let options: ConnectLocalOptions;
  if (typeof pathOrOptions === "string") {
    if (maybeOptions !== undefined && (maybeOptions === null || typeof maybeOptions !== "object" || Array.isArray(maybeOptions))) {
      fail("E-TYPE", "connectLocal(path, options?) expects an options object as the second argument.");
    }
    options = { ...(maybeOptions ?? {}), path: pathOrOptions };
  } else {
    if (maybeOptions !== undefined) {
      fail("E-TYPE", "connectLocal() takes either (path, options?) or ({ path?, ... }).");
    }
    if (pathOrOptions !== undefined && (pathOrOptions === null || typeof pathOrOptions !== "object" || Array.isArray(pathOrOptions))) {
      fail("E-TYPE", "connectLocal() takes a path string or an options record.");
    }
    options = pathOrOptions ?? {};
  }
  const { path, settings, chdbModule, now: rawNow, ...connectRest } = options as ConnectLocalOptions & {
    readonly now?: () => string;
  };
  if (rawNow !== undefined && typeof rawNow !== "function") {
    fail("E-TYPE", "connectLocal({ now }) must be a function.");
  }
  const validatedDatabase =
    connectRest.database !== undefined
      ? validateDatabaseName(connectRest.database, "connectLocal({ database })")
      : undefined;
  let validatedDatabases: readonly string[] | undefined;
  if (connectRest.databases !== undefined) {
    if (!Array.isArray(connectRest.databases)) {
      fail("E-TYPE", "connectLocal({ databases }) must be an array of database names.");
    }
    validatedDatabases = connectRest.databases.map((d) => validateDatabaseName(d, "connectLocal({ databases })"));
  }
  const defaultTargetDb = validatedDatabase ?? validatedDatabases?.[0];
  const endpointUrl = path && path !== ":memory:" ? `chdb://${encodeURIComponent(path)}` : "chdb://memory";
  const transport = createChdbTransport({
    ...(path !== undefined ? { path } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(chdbModule !== undefined ? { chdbModule } : {}),
    ...(validatedDatabase !== undefined ? { database: validatedDatabase } : {}),
  });
  const effectiveDatabase =
    validatedDatabase !== undefined
      ? validatedDatabase
      : validatedDatabases !== undefined
        ? undefined
        : chdbTransportDatabase.get(transport);
  let baseConn: Connection<C>;
  try {
    if (validatedDatabases) {
      for (const dbName of validatedDatabases) {
        if (!BUILTIN_CHDB_DATABASES.has(dbName) && dbName !== validatedDatabase) {
          await transport.exec(`CREATE DATABASE IF NOT EXISTS ${quoteChdbIdent(dbName)} ENGINE = Atomic`);
        }
      }
    }
    baseConn = (await connectImpl(
      {
        url: endpointUrl,
        transport,
        ...connectRest,
        ...(effectiveDatabase !== undefined ? { database: effectiveDatabase } : {}),
        ...(validatedDatabases !== undefined ? { databases: validatedDatabases } : {}),
      },
      undefined,
      rawNow ? { now: rawNow } : undefined,
    )) as unknown as Connection<C>;
  } catch (err) {
    await transport.close().catch(() => {});
    throw err;
  }

  const introspectDbs = validatedDatabases ?? (effectiveDatabase !== undefined ? [effectiveDatabase] : undefined);
  const trackedDbs = new Set<string>(introspectDbs ?? []);

  let disconnected = false;
  const execStmt = takes("exec", 2, async (statement: unknown, params?: unknown) => {
    if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
    await transport.exec(statement as string, params as Readonly<Record<string, unknown>> | undefined);
  });

  const wrapLocal = (initialConn: Connection<C>, activeRoles?: readonly RoleOverlayInput[]): LocalConnection<C> => {
    let currentConn = initialConn;
    let wrapperRef: object | undefined;

    const refreshInternal = async (replacedTarget?: { readonly database?: string; readonly table: string }): Promise<void> => {
      if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
      const dbsToIntrospect = trackedDbs.size > 0 ? [...trackedDbs] : undefined;
      const rawNextSnap = await introspectSnapshot(transport, currentConn.capabilities, dbsToIntrospect, undefined, true, true);
      const prevSnap = connectionSnapshot(currentConn as unknown as Connection);
      let nextSnap: CatalogSnapshot = rawNextSnap;
      if (prevSnap?.observations?.length) {
        const prevColTypes = new Map<string, string>();
        for (const tb of prevSnap.tables) {
          for (const col of tb.columns) {
            prevColTypes.set(`${tb.database}\0${tb.table}\0${col.name}`, col.typeText);
          }
        }
        const nextColTypes = new Map<string, string>();
        for (const tb of rawNextSnap.tables) {
          for (const col of tb.columns) {
            nextColTypes.set(`${tb.database}\0${tb.table}\0${col.name}`, col.typeText);
          }
        }
        const surviving = prevSnap.observations.filter((o) => {
          if (replacedTarget && o.table === replacedTarget.table) {
            if (replacedTarget.database === undefined || o.database === replacedTarget.database) return false;
          }
          const key = `${o.database}\0${o.table}\0${o.column}`;
          const nextType = nextColTypes.get(key);
          return nextType !== undefined && nextType === prevColTypes.get(key);
        });
        if (surviving.length) {
          nextSnap = Object.freeze({ ...rawNextSnap, observations: Object.freeze(surviving) });
        }
      }
      currentConn.cache.clear();
      currentConn = rebuildConnectionCatalog(
        currentConn as unknown as Connection,
        nextSnap,
        activeRoles,
      ) as unknown as Connection<C>;
      if (wrapperRef) forwardConnectionMetadata(wrapperRef, currentConn);
    };

    const refreshFn = takes("refresh", 0, (): Promise<void> => refreshInternal());

    const seedCatalogFn = takes(
      "seedCatalog",
      "2 localEngines ifNotExists databases targetDatabase onCluster fallbackEngine dryRun",
      async (rawSnapshot: unknown, rawOptions?: unknown): Promise<SeedCatalogResult> => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        if (hasStrictTenantRls(currentConn)) {
          fail("E-ROLE", "tenantRlsPlugin refuses seedCatalog() DDL under mandatory tenant isolation.", {
            suggestion: "Seed schemas on an admin connection before attaching tenantRlsPlugin(), or pass { allowRawQuery: true } only for trusted admin statements.",
          });
        }
        if (!rawSnapshot || typeof rawSnapshot !== "object" || !Array.isArray((rawSnapshot as CatalogSnapshot).tables)) {
          fail("E-TYPE", "seedCatalog() requires a CatalogSnapshot with a tables array.");
        }
        const opts = rawOptions as SeedCatalogOptions | undefined;
        const { seedCatalog: runSeedCatalog } = await import("./ddl.ts");
        const result = await runSeedCatalog(transport, rawSnapshot as CatalogSnapshot, opts);
        if (opts?.dryRun !== true && result.executed > 0) {
          for (const dbName of result.databases) trackedDbs.add(dbName);
          await refreshInternal();
        }
        return result;
      },
    );

    const loadTableFn = takes("loadTable", "3 database replace columns", async (
      rawName: unknown,
      tableOrRows: unknown,
      rawOptions?: unknown,
    ): Promise<Frame<Schema>> => {
      if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
      if (hasStrictTenantRls(currentConn)) {
        fail("E-ROLE", "tenantRlsPlugin refuses loadTable() DDL/writes under mandatory tenant isolation.", {
          suggestion: "Create tables on an admin connection and use conn.insert() on the tenant-scoped connection, or pass { allowRawQuery: true } only for trusted admin statements.",
        });
      }
      const tblName = userName(rawName, "loadTable() table name");
      const opts = rawOptions === undefined ? {} : given(rawOptions, "loadTable", "database", "replace", "columns");
      const replace =
        opts["replace"] === undefined
          ? true
          : typeof opts["replace"] === "boolean"
            ? opts["replace"]
            : fail("E-TYPE", "loadTable({ replace }) must be a boolean.");
      const explicitDb =
        opts["database"] === undefined
          ? undefined
          : validateDatabaseName(opts["database"], "loadTable({ database })");
      const targetDb = explicitDb ?? defaultTargetDb;

      const rlsConfigs = getConnectionTenantRlsConfigs(currentConn);
      const routeThroughInsert = hasConnectionInsertPlugins(currentConn);
      let cols: ColumnarLoadSpec[] = [];
      let batchParams: readonly Record<string, readonly unknown[]>[];
      let hasRowsToWrite = false;

      if (isResultTableLike(tableOrRows)) {
        if (opts["columns"] !== undefined) {
          fail("E-TYPE", "loadTable() does not accept { columns } when loading a Table (the Table already has a schema).");
        }
        const prepared = prepareTableColumnarLoad(tableOrRows);
        cols = [...prepared.cols];
        batchParams = routeThroughInsert ? [] : prepared.batches;
        hasRowsToWrite = tableOrRows.numRows > 0;
      } else if (Array.isArray(tableOrRows)) {
        let colSpecs: Record<string, TypeSpecImpl>;
        if (opts["columns"] === undefined) {
          colSpecs = inferInlineSpecs(tableOrRows, "loadTable()");
        } else {
          const rawCols = opts["columns"];
          if (rawCols === null || typeof rawCols !== "object" || Array.isArray(rawCols)) {
            fail("E-TYPE", "loadTable({ columns }) must be a column spec record.");
          }
          colSpecs = rawCols as Record<string, TypeSpecImpl>;
        }
        const specEntries = Object.entries(colSpecs);
        if (!specEntries.length) fail("E-TYPE", "loadTable() requires at least one column.");
        const numRows = tableOrRows.length;
        hasRowsToWrite = numRows > 0;
        for (const [colName, spec] of specEntries) {
          if (!spec || typeof spec !== "object" || !("rt" in spec)) {
            fail("E-TYPE", `loadTable() column ${JSON.stringify(colName)} needs a type from t.`);
          }
          const clean = userName(colName, "A column");
          let hexBinary = false;
          if (numRows > 0 && rtContainsString(spec.rt)) {
            for (let r = 0; r < numRows; r++) {
              const rowObj = tableOrRows[r];
              if (rowObj && typeof rowObj === "object" && !Array.isArray(rowObj) && hasBinaryBytesValue((rowObj as Record<string, unknown>)[clean])) {
                hexBinary = true;
                break;
              }
            }
          }
          cols.push({
            name: clean,
            rt: spec.rt,
            typeText: sqlTypeText(spec.text),
            paramType: loadParamType(spec.rt, hexBinary),
            hexBinary,
          });
        }
        if (routeThroughInsert) {
          for (let r = 0; r < numRows; r++) {
            const rowObj = tableOrRows[r];
            if (rowObj === null || typeof rowObj !== "object" || Array.isArray(rowObj)) {
              fail("E-TYPE", `loadTable() row ${r} must be an object.`);
            }
          }
          batchParams = [];
        } else {
          const batchesOut: Record<string, readonly unknown[]>[] = [];
          for (let start = 0; start < numRows; start += LOAD_TABLE_BATCH_SIZE) {
            const end = Math.min(numRows, start + LOAD_TABLE_BATCH_SIZE);
            const colArrays: unknown[][] = cols.map(() => new Array<unknown>(end - start));
            for (let r = start; r < end; r++) {
              const rowObj = tableOrRows[r];
              if (rowObj === null || typeof rowObj !== "object" || Array.isArray(rowObj)) {
                fail("E-TYPE", `loadTable() row ${r} must be an object.`);
              }
              const rec = rowObj as Record<string, unknown>;
              for (let ci = 0; ci < cols.length; ci++) {
                const c = cols[ci]!;
                colArrays[ci]![r - start] = bindLoadCell(Object.hasOwn(rec, c.name) ? rec[c.name] : undefined, c.rt, c.name, c.hexBinary);
              }
            }
            const paramsRec: Record<string, unknown[]> = Object.create(null) as Record<string, unknown[]>;
            for (let ci = 0; ci < cols.length; ci++) paramsRec[`_chdf_c${ci}`] = colArrays[ci]!;
            batchesOut.push(paramsRec);
          }
          batchParams = batchesOut;
        }
      } else {
        fail("E-TYPE", "loadTable() takes a Table or an array of row objects.");
      }

      if (rlsConfigs.length > 0) {
        const effectiveDb = targetDb ?? currentConn.database ?? "default";
        for (const cfg of rlsConfigs) {
          if (!cfg.isExempt(effectiveDb, tblName) && !cols.some((c) => c.name === cfg.column)) {
            fail(
              "E-ROLE",
              `tenantRlsPlugin: loadTable(${JSON.stringify(tblName)}) target lacks tenant column ${JSON.stringify(cfg.column)}.`,
              {
                suggestion: `Include ${JSON.stringify(cfg.column)} in the table columns or list ${JSON.stringify(`${effectiveDb}.${tblName}`)} in exemptTables.`,
              },
            );
          }
        }
      }

      if (targetDb !== undefined && !BUILTIN_CHDB_DATABASES.has(targetDb)) {
        await transport.exec(`CREATE DATABASE IF NOT EXISTS ${quoteChdbIdent(targetDb)} ENGINE = Atomic`);
      }

      const targetSql =
        targetDb !== undefined
          ? `${quoteChdbIdent(targetDb)}.${quoteChdbIdent(tblName)}`
          : quoteChdbIdent(tblName);

      if (replace) {
        await transport.exec(`DROP TABLE IF EXISTS ${targetSql}`);
      }
      const colDefs = cols.map((c) => `${quoteChdbIdent(c.name)} ${c.typeText}`).join(", ");
      await transport.exec(`CREATE TABLE ${targetSql} (${colDefs}) ENGINE = Memory`);

      if (routeThroughInsert) {
        if (targetDb !== undefined && (trackedDbs.size > 0 || introspectDbs !== undefined)) {
          trackedDbs.add(targetDb);
        }
        await refreshInternal({ ...(targetDb !== undefined ? { database: targetDb } : {}), table: tblName });
        if (hasRowsToWrite) {
          const insertTarget = targetDb !== undefined ? `${targetDb}.${tblName}` : tblName;
          try {
            await (currentConn.insert as (t: unknown, d: unknown) => Promise<unknown>)(insertTarget, tableOrRows);
          } catch (err) {
            await transport.exec(`DROP TABLE IF EXISTS ${targetSql}`).catch(() => {});
            await refreshInternal({ ...(targetDb !== undefined ? { database: targetDb } : {}), table: tblName }).catch(() => {});
            throw err;
          }
        }
      } else {
        if (batchParams.length > 0) {
          const insertSql = buildColumnarInsertSql(targetSql, cols);
          for (const batch of batchParams) {
            await transport.exec(insertSql, batch);
          }
        }

        if (targetDb !== undefined && (trackedDbs.size > 0 || introspectDbs !== undefined)) {
          trackedDbs.add(targetDb);
        }
        await refreshInternal({ ...(targetDb !== undefined ? { database: targetDb } : {}), table: tblName });
      }

      const dbMap = currentConn.db as unknown as Record<string, Record<string, Frame<Schema>>>;
      if (targetDb !== undefined) {
        const existing = targetDb in dbMap ? dbMap[targetDb]![tblName] : undefined;
        if (existing) return existing;
        return (await currentConn.table(targetDb, tblName).open()) as unknown as Frame<Schema>;
      }
      const preferredDb = Object.keys(dbMap)[0];
      if (preferredDb && preferredDb in dbMap && tblName in dbMap[preferredDb]!) {
        return dbMap[preferredDb]![tblName]!;
      }
      for (const dbName of Object.keys(dbMap)) {
        if (tblName in dbMap[dbName]!) return dbMap[dbName]![tblName]!;
      }
      return (await currentConn.table(preferredDb ?? "default", tblName).open()) as unknown as Frame<Schema>;
    });

    const disconnectFn = takes("disconnect", 0, async () => {
      disconnected = true;
      await currentConn.disconnect();
    });

    const out: Record<PropertyKey, unknown> = {
      get db() { return currentConn.db; },
      get catalogVersion() { return currentConn.catalogVersion; },
      get database() { return currentConn.database; },
      get capabilities() { return currentConn.capabilities; },
      get cache() { return currentConn.cache; },
      table: (...args: unknown[]) => (currentConn.table as (...a: unknown[]) => unknown)(...args),
      frame: (...args: unknown[]) => (currentConn.frame as (...a: unknown[]) => unknown)(...args),
      info: () => currentConn.info(),
      attach: (...args: unknown[]) => (currentConn.attach as (...a: unknown[]) => unknown)(...args),
      view: (...args: unknown[]) => (currentConn.view as (...a: unknown[]) => unknown)(...args),
      query: (...args: unknown[]) => (currentConn.query as (...a: unknown[]) => unknown)(...args),
      inline: (...args: unknown[]) => (currentConn.inline as (...a: unknown[]) => unknown)(...args),
      doctor: () => currentConn.doctor(),
      exec: async (...args: unknown[]) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        if (hasStrictTenantRls(currentConn)) {
          return (currentConn.exec as (...a: unknown[]) => unknown)(...args);
        }
        if (typeof args[0] === "string") return execStmt(args[0], args[1]);
        return (currentConn.exec as (...a: unknown[]) => unknown)(...args);
      },
      insert: async (...args: unknown[]) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return (currentConn.insert as (...a: unknown[]) => unknown)(...args);
      },
      file: async (path: string, fileOpts?: FileSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openFile(currentConn as unknown as AnyConnection, path, fileOpts as never);
      },
      s3: async (
        urlOrOpts: string | S3SourceOptions<SchemaSpec | undefined>,
        s3Opts?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">,
      ) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        const connAny = currentConn as unknown as AnyConnection;
        return typeof urlOrOpts === "string"
          ? openS3(connAny, urlOrOpts, s3Opts as never)
          : openS3(connAny, urlOrOpts as never);
      },
      r2: async (r2Opts: R2SourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openR2(currentConn as unknown as AnyConnection, r2Opts as never);
      },
      url: async (targetUrl: string, urlOpts?: UrlSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openUrl(currentConn as unknown as AnyConnection, targetUrl, urlOpts as never);
      },
      sqlite: async (path: string, table: string, sqliteOpts?: SqliteSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openSqlite(currentConn as unknown as AnyConnection, path, table, sqliteOpts as never);
      },
      postgres: async (pgOpts: PostgresSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openPostgres(currentConn as unknown as AnyConnection, pgOpts as never);
      },
      mysql: async (mysqlOpts: MysqlSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openMysql(currentConn as unknown as AnyConnection, mysqlOpts as never);
      },
      iceberg: async (lakeOpts: LakeSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openIceberg(currentConn as unknown as AnyConnection, lakeOpts as never);
      },
      icebergS3: async (icebergS3Opts: IcebergS3SourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openIcebergS3(currentConn as unknown as AnyConnection, icebergS3Opts as never);
      },
      deltaLake: async (lakeOpts: LakeSourceOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openDeltaLake(currentConn as unknown as AnyConnection, lakeOpts as never);
      },
      s3Tables: async (s3TablesOpts: S3TablesOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openS3Tables(currentConn as unknown as AnyConnection, s3TablesOpts as never);
      },
      catalogTable: async (catalogOpts: CatalogTableOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openCatalogTable(currentConn as unknown as AnyConnection, catalogOpts as never);
      },
      basin: async (basinOpts: BasinCatalogOptions<SchemaSpec | undefined>) => {
        if (disconnected) fail("E-OFFLINE", "This connection has been disconnected.");
        return openBasin(currentConn as unknown as AnyConnection, basinOpts as never);
      },
      refresh: refreshFn,
      seedCatalog: seedCatalogFn,
      loadTable: loadTableFn,
      annotate: takes("annotate", 1, (overlays: readonly RoleOverlayInput[]) =>
        wrapLocal(currentConn.annotate(overlays), [...(activeRoles ?? []), ...overlays]),
      ),
      withPlugin: takes("withPlugin", 1, (plugin: ConnectionPlugin) =>
        wrapLocal(currentConn.withPlugin(plugin), activeRoles),
      ),
      observe: takes("observe", "2 signal slot budget skipEstimate verify onProgress headerTimeout timeout logComment headers settings queryId traceparent cache retry params columns", async (
        tables: readonly TableName[],
        obsOptions?: ExecOptions & { readonly columns?: readonly string[] },
      ) => wrapLocal(await currentConn.observe(tables, obsOptions), activeRoles)),
      disconnect: disconnectFn,
    };
    if (typeof Symbol !== "undefined" && "asyncDispose" in Symbol) {
      out[Symbol.asyncDispose] = disconnectFn;
    }
    const frozen = Object.freeze(out) as unknown as LocalConnection<C>;
    wrapperRef = frozen;
    registerConnectionTransport(frozen, transport);
    forwardConnectionMetadata(frozen, currentConn);
    return frozen;
  };

  return wrapLocal(baseConn, connectRest.roles);
}
