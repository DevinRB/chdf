// Typed local file, object storage (S3, Cloudflare R2, Amazon S3 Tables, Apache Iceberg),
// and federated database source builders (`@chdf/chdf/sources`, #361, decision 0120).
//
// Wraps ClickHouse native table functions (`file`, `url`, `s3`, `sqlite`, `postgresql`, `mysql`,
// `iceberg`, `icebergS3`, `deltaLake`) and catalog-backed tables (`DataLakeCatalog`) with:
// - Structured `ExternalAuth` (`namedCollection`, `iamRole`, `nosign`, `hostChain`, dev-only `staticKeys`),
// - Automatic file format & compression inference with Parquet double-decompression protection,
// - Settings hoisting (`use_hive_partitioning`, `use_iceberg_partition_pruning`, `iceberg_snapshot_id`, `iceberg_timestamp_ms`),
// - Strict L8 literal escaping, identifier validation, secret redaction, and `seal()` static-key guard,
// - Pure synchronous offline Frame builders (`s3(opts)`, `r2(opts)`, `s3Tables(opts)`, `icebergS3(opts)`, `catalogTable(opts)`)
//   alongside async connection openers (`s3(conn, opts)`, `r2(conn, opts)`, `icebergS3(conn, opts)`, `file(conn, ...)`, ...),
// - `snapshotFromSource()` to emit a `CatalogSnapshot` (and `.d.ts` via `typesOf()`) from any local file or source.

import type {
  AnyConnection,
  CatalogSnapshot,
  ChDtype,
  ColumnInfo,
  DynamicSchema,
  Frame,
  ResultColumn,
  Roles,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  TableInfo,
  TypeSpecs,
} from "../spec/contracts.ts";
import { versionOf } from "./catalog.ts";
import { fail } from "./errors.ts";
import { rawFrom } from "./expr.ts";
import { sourceFrame, tableRef } from "./frame.ts";
import type { PlanNode } from "./plan.ts";
import {
  fromDdl,
  moduleOf,
  typesDirOf,
  typesOf,
  type EmitTypesOptions,
  type FromDdlOptions,
  type ModuleOfOptions,
  type PullTypesOptions,
} from "./pull.ts";
import { quote, registerSafeSourceNode, registerSourceMeta, registerSourceSettings, registerStaticKeyNode, type Col } from "./sql.ts";
import {
  convertJsonSchemaField,
  enumSpecFromStrings,
  extractObjectProperties,
  literalSpecOf,
  tupleOrJsonObject,
  wrapNullableSpec,
} from "./from-standard-schema.ts";
import { tryStandardJsonSchema } from "./standard-schema.ts";
import { gunzipSync } from "./compress.ts";
import {
  encodeIcebergRestPrefix,
  mapIcebergType,
  resolveIcebergStorageHints,
  resolveOAuth2Token,
  signAwsSigV4,
  translateIcebergS3Url,
  type IcebergField,
  type IcebergRestAuth,
  type IcebergStorageCredentialEntry,
} from "./iceberg-shared.ts";
import { given, isPlainObject } from "./takes.ts";
import { enumOf, nullable, t, type RType, type TypeSpecImpl } from "./types.ts";

export type { IcebergRestAuth };

export { fromDdl, moduleOf, typesDirOf, typesOf };
export type { EmitTypesOptions, FromDdlOptions, ModuleOfOptions, PullTypesOptions };

/** Descriptors built with credential-safe `namedCollection` or `iamRole` auth and zero inline secrets (decision 0227). */
const SAFE_SEAL_DESCRIPTORS = new WeakSet<SourceDescriptor>();
function markSealSafe(desc: SourceDescriptor): SourceDescriptor {
  SAFE_SEAL_DESCRIPTORS.add(desc);
  return desc;
}

export type SourceKind =
  | "file"
  | "url"
  | "s3"
  | "sqlite"
  | "postgres"
  | "mysql"
  | "iceberg"
  | "icebergS3"
  | "deltaLake";

const VALID_SOURCE_KINDS: ReadonlySet<SourceKind> = new Set([
  "file",
  "url",
  "s3",
  "sqlite",
  "postgres",
  "mysql",
  "iceberg",
  "icebergS3",
  "deltaLake",
]);

const VIRTUAL_COLUMN_SOURCE_KINDS: ReadonlySet<SourceKind> = new Set([
  "file",
  "url",
  "s3",
  "iceberg",
  "icebergS3",
  "deltaLake",
]);

export type ExternalAuth =
  | { readonly kind: "namedCollection"; readonly name: string }
  | { readonly kind: "iamRole"; readonly roleArn: string; readonly externalId?: string }
  | { readonly kind: "nosign" }
  | { readonly kind: "hostChain" }
  | { readonly kind: "staticKeys"; readonly accessKeyId: string; readonly secretAccessKey: string };

export type ObjectFormat =
  | "Parquet"
  | "ParquetMetadata"
  | "CSV"
  | "CSVWithNames"
  | "JSONEachRow"
  | "NDJSON"
  | "Arrow"
  | "ORC"
  | "Avro"
  | "TabSeparatedWithNames"
  | "Native"
  | "Vortex"
  | (string & {});

export type IcebergTimeTravel =
  | { readonly snapshotId: string | bigint; readonly timestampMs?: never }
  | { readonly timestampMs: number | Date; readonly snapshotId?: never };

export type R2Jurisdiction = "eu" | "fedramp";

export type S3VirtualColumnsSpec = {
  readonly _path: TypeSpecs["String"];
  readonly _file: TypeSpecs["String"];
  readonly _size: TypeSpecs["UInt64"];
  readonly _time: ReturnType<TypeSpecs["DateTime"]>;
  readonly _etag: TypeSpecs["String"];
};

/** ClickHouse virtual columns exposed on `file()`, `url()`, `s3()`, and `r2()` reads when `includeVirtualColumns: true`. */
export const S3_VIRTUAL_COLUMNS: S3VirtualColumnsSpec = Object.freeze({
  _path: t.String,
  _file: t.String,
  _size: t.UInt64,
  _time: t.DateTime("UTC"),
  _etag: t.String,
}) as unknown as S3VirtualColumnsSpec;

const INLINE_CREDENTIAL_ADVISORY =
  "Inline credentials embedded in SQL; pass { auth: { kind: 'namedCollection', name } } or { namedCollection } so ClickHouse keeps credentials out of query text and logs (§12.6).";

const PARQUET_COMPRESSED_EXT_RE = /\.parquet\.(snappy|zstd|zst|gz|gzip|lz4)$/i;

export interface SourceDescriptor {
  readonly kind: SourceKind;
  /** ClickHouse table function expression (e.g. `file('trades.parquet', 'Parquet')`). */
  readonly sql: string;
  /** Redacted display form safe for logging (secrets replaced with `***`). */
  readonly displaySql: string;
  /** Resolved ClickHouse format name when applicable. */
  readonly format?: string;
  /** Resolved compression method when inferred or supplied. */
  readonly compression?: string;
  /** Hoisted ClickHouse query settings (e.g. `use_hive_partitioning`, `use_iceberg_partition_pruning`, time travel). */
  readonly settings?: readonly (readonly [string, string])[];
  /** Security advisory emitted when inline credentials are used instead of a ClickHouse `namedCollection`. */
  readonly advisory?: string;
  /** True when inline static credentials were embedded (causes `seal()` to refuse unless `allowUnsafeStaticKeys: true`). */
  readonly hasStaticKeys?: boolean;
}

export interface OpenSourceOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Optional explicit static schema spec (skips `DESCRIBE` round-trip and provides static TypeScript autocomplete). */
  readonly columns?: Spec;
  readonly signal?: AbortSignal;
}

export interface FileSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** Explicit ClickHouse format (e.g. `"Parquet"`, `"CSVWithNames"`, `"JSONEachRow"`, `"Arrow"`). Auto-detected from extension if omitted. */
  readonly format?: ObjectFormat;
  /** Explicit ClickHouse column structure string (e.g. `"id UInt32, name String"`). */
  readonly structure?: string;
  /** Compression method (`"auto"`, `"none"`, `"gzip"`, `"zstd"`, `"bz2"`, `"xz"`, `"lz4"`, `"br"`). */
  readonly compression?: string;
  /** When true, projects ClickHouse virtual columns (`_path`, `_file`, `_size`, `_time`, `_etag`) alongside schema columns. */
  readonly includeVirtualColumns?: boolean;
}

export interface UrlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  /** Optional HTTP headers passed via `headers(...)` (note: sensitive headers should use a ClickHouse named collection). */
  readonly headers?: Readonly<Record<string, string>>;
}

export interface S3SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends FileSourceOptions<Spec> {
  /** Structured authentication descriptor (`namedCollection`, `iamRole`, `nosign`, `hostChain`, or dev-only `staticKeys`). */
  readonly auth?: ExternalAuth;
  /** ClickHouse named collection identifier (shorthand for `auth: { kind: "namedCollection", name }`). */
  readonly namedCollection?: string;
  /** S3 HTTPS endpoint / bucket object path or glob (e.g. `"https://bucket.s3.amazonaws.com/data/*.parquet"`). */
  readonly url?: string;
  /** Optional AWS access key ID (prefer `namedCollection` or `iamRole` for production secrets). */
  readonly accessKeyId?: string;
  /** Optional AWS secret access key (prefer `namedCollection` or `iamRole` for production secrets). */
  readonly secretAccessKey?: string;
  /** Set true for anonymous public S3 buckets (`NOSIGN`). */
  readonly nosign?: boolean;
  /** Enable ClickHouse Hive-style partition column extraction (`SETTINGS use_hive_partitioning = 1`). */
  readonly hivePartitioning?: boolean;
  /** Optional extra HTTP headers passed via `headers(...)`. */
  readonly extraHeaders?: Readonly<Record<string, string>>;
}

export interface R2SourceOptions<Spec extends SchemaSpec | undefined = undefined>
  extends Omit<S3SourceOptions<Spec>, "url"> {
  /** Cloudflare account ID (used to form `https://<accountId>.r2.cloudflarestorage.com/...`). */
  readonly accountId: string;
  /** R2 bucket name. */
  readonly bucket: string;
  /** Object key or glob pattern inside the bucket (leading slashes are stripped). */
  readonly key: string;
  /** Optional Cloudflare R2 jurisdiction (`"eu"` or `"fedramp"`). */
  readonly jurisdiction?: R2Jurisdiction;
}

export interface S3TablesOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** Mounted ClickHouse `DataLakeCatalog` database name. */
  readonly database: string;
  /** S3 Tables / Iceberg namespace name. */
  readonly namespace: string;
  /** Table name within the namespace. */
  readonly table: string;
  /**
   * When false or omitted (default), emits `` `database`.`namespace.table` `` as a single backtick-quoted table identifier.
   * Set true only when ClickHouse's `enable_table_namespaces = 1` setting is enabled to emit `` `database`.`namespace`.`table` ``.
   */
  readonly enableTableNamespaces?: boolean;
  /** Enable ClickHouse Iceberg partition pruning (`SETTINGS use_iceberg_partition_pruning = 1`). */
  readonly partitionPruning?: boolean;
  /** Time-travel to a pinned Iceberg snapshot ID or timestamp (`SETTINGS iceberg_snapshot_id` / `iceberg_timestamp_ms`). */
  readonly timeTravel?: IcebergTimeTravel;
}

export interface CatalogTableOptions<Spec extends SchemaSpec | undefined = undefined> extends S3TablesOptions<Spec> {}

export interface S3TablesCatalogDDLOptions {
  /** ClickHouse database name to create (e.g. `"retail_s3tables"`). */
  readonly database: string;
  /** AWS region (e.g. `"us-east-1"`). */
  readonly region: string;
  /** Full S3 table bucket ARN (e.g. `"arn:aws:s3tables:us-east-1:123456789012:bucket/retail-analytics"`). */
  readonly warehouseArn: string;
  /** Include `SET allow_database_iceberg = 1;` prefix for older ClickHouse releases. */
  readonly includeAllowSettings?: boolean;
  /** Include `SET allow_insert_into_iceberg = 1;` prefix when writing back to S3 Tables. */
  readonly allowInserts?: boolean;
}

export interface SqliteSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {}

export interface PostgresSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** ClickHouse named collection holding host/database/user/password (recommended). */
  readonly namedCollection?: string;
  /** `host:port` (e.g. `"127.0.0.1:5432"`). Required unless `namedCollection` is used. */
  readonly host?: string;
  /** PostgreSQL database name. Required unless `namedCollection` is used. */
  readonly database?: string;
  /** Table name to read. */
  readonly table: string;
  /** PostgreSQL user name. */
  readonly user?: string;
  /** PostgreSQL password (prefer `namedCollection`). */
  readonly password?: string;
  /** Optional PostgreSQL schema name (default `"public"`). */
  readonly schema?: string;
}

export interface MysqlSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** ClickHouse named collection holding host/database/user/password (recommended). */
  readonly namedCollection?: string;
  /** `host:port` (e.g. `"127.0.0.1:3306"`). Required unless `namedCollection` is used. */
  readonly host?: string;
  /** MySQL database name. Required unless `namedCollection` is used. */
  readonly database?: string;
  /** Table name to read. */
  readonly table: string;
  /** MySQL user name. */
  readonly user?: string;
  /** MySQL password (prefer `namedCollection`). */
  readonly password?: string;
}

export interface LakeSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** Structured authentication descriptor (`namedCollection`, `iamRole`, `nosign`, `hostChain`, or dev-only `staticKeys`). */
  readonly auth?: ExternalAuth;
  /** ClickHouse named collection holding endpoint & credentials (recommended). */
  readonly namedCollection?: string;
  /** Table root URL (S3 / HTTPS / local path depending on server config). */
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly nosign?: boolean;
  /** Optional underlying data file format for Iceberg (`"Parquet"`, `"ORC"`, `"Avro"`). */
  readonly format?: string;
}

export interface IcebergS3SourceOptions<Spec extends SchemaSpec | undefined = undefined> extends LakeSourceOptions<Spec> {
  /** Enable Iceberg partition pruning (`SETTINGS use_iceberg_partition_pruning = 1`). Defaults to `true`. */
  readonly partitionPruning?: boolean;
  /** Optional Iceberg time-travel target: mutually exclusive `snapshotId` or `timestampMs`. */
  readonly timeTravel?: IcebergTimeTravel;
}

// ---- L8 literal escaping & identifier validation ----------------------------

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_COMPRESSION = /^(?:auto|none|gzip|gz|deflate|br|brotli|xz|lzma|zstd|zst|lz4|bz2|snappy)$/i;
const SAFE_R2_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const SAFE_BUCKET = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;

function checkCleanText(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) {
    fail("E-TYPE", `${what} must be a non-empty string.`);
  }
  if (value.includes("\0")) {
    fail("E-NAME", `${what} cannot contain NUL bytes.`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      const next = value.charCodeAt(i + 1);
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) i++;
      else fail("E-NAME", `${what} contains an ill-formed Unicode surrogate.`);
    }
  }
  return value;
}

function sqlQuote(value: unknown, what: string): string {
  const clean = checkCleanText(value, what);
  return `'${clean.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function safeIdent(value: unknown, what: string): string {
  const clean = checkCleanText(value, what);
  if (!SAFE_IDENT.test(clean)) {
    fail("E-NAME", `${what} ${JSON.stringify(clean)} must match /^[A-Za-z_][A-Za-z0-9_]*$/.`, {
      suggestion: "Use a plain alphanumeric identifier without spaces or punctuation.",
    });
  }
  return clean;
}

function safeCompression(value: unknown): string {
  const clean = checkCleanText(value, "compression");
  if (!SAFE_COMPRESSION.test(clean)) {
    fail("E-TYPE", `Unsupported compression ${JSON.stringify(clean)}.`, {
      suggestion: "Use one of: auto, none, gzip, zstd, bz2, xz, lz4, br, snappy.",
    });
  }
  return clean.toLowerCase();
}

const FILE_OPT_KEYS = ["columns", "signal", "format", "structure", "compression", "includeVirtualColumns"] as const;
const URL_OPT_KEYS = [...FILE_OPT_KEYS, "headers"] as const;
const S3_OPT_KEYS = [
  ...FILE_OPT_KEYS,
  "auth",
  "namedCollection",
  "url",
  "accessKeyId",
  "secretAccessKey",
  "nosign",
  "hivePartitioning",
  "extraHeaders",
] as const;
const R2_OPT_KEYS = [
  ...FILE_OPT_KEYS,
  "auth",
  "namedCollection",
  "accessKeyId",
  "secretAccessKey",
  "nosign",
  "hivePartitioning",
  "extraHeaders",
  "accountId",
  "bucket",
  "key",
  "jurisdiction",
] as const;
const SQLITE_OPT_KEYS = ["columns", "signal"] as const;
const POSTGRES_OPT_KEYS = ["columns", "signal", "namedCollection", "host", "database", "table", "user", "password", "schema"] as const;
const MYSQL_OPT_KEYS = ["columns", "signal", "namedCollection", "host", "database", "table", "user", "password"] as const;
const LAKE_OPT_KEYS = ["columns", "signal", "auth", "namedCollection", "url", "accessKeyId", "secretAccessKey", "nosign", "format"] as const;
const ICEBERG_S3_OPT_KEYS = [...LAKE_OPT_KEYS, "partitionPruning", "timeTravel"] as const;
const S3_TABLES_OPT_KEYS = [
  "columns",
  "signal",
  "database",
  "namespace",
  "table",
  "enableTableNamespaces",
  "partitionPruning",
  "timeTravel",
] as const;
const S3_TABLES_DDL_OPT_KEYS = ["database", "region", "warehouseArn", "includeAllowSettings", "allowInserts"] as const;
const BASIN_OPT_KEYS = [
  "columns",
  "signal",
  "accountId",
  "bucket",
  "namespace",
  "table",
  "database",
  "enableTableNamespaces",
  "partitionPruning",
  "timeTravel",
] as const;
const BASIN_DDL_OPT_KEYS = ["database", "accountId", "bucket", "namedCollection", "token", "warehouse"] as const;
const FRAME_FROM_SOURCE_OPT_KEYS = ["columns", "includeVirtualColumns"] as const;
const OPEN_SOURCE_OPT_KEYS = ["columns", "signal", "includeVirtualColumns"] as const;
const SNAPSHOT_FROM_SOURCE_OPT_KEYS = ["database", "table", "pulledAt", "signal"] as const;
const FROM_STANDARD_SCHEMA_OPT_KEYS = ["roles", "io", "objectsAsJson"] as const;
const PULL_ICEBERG_REST_OPT_KEYS = [
  "url",
  "warehouse",
  "prefix",
  "namespaces",
  "database",
  "auth",
  "token",
  "headers",
  "fetch",
  "signal",
  "pulledAt",
  "now",
] as const;

function requireOptionsObject<T extends object>(
  value: unknown,
  fnName: string,
  knownKeys?: readonly string[],
  what = "options",
): T {
  if (!isPlainObject(value)) {
    fail("E-TYPE", `${fnName}() requires a plain ${what} object.`);
  }
  if (knownKeys) given(value, fnName, ...knownKeys);
  return value as unknown as T;
}

function optionalOptionsObject<T extends object>(
  value: unknown,
  fnName: string,
  knownKeys?: readonly string[],
  what = "options",
): T {
  if (value === undefined) return {} as T;
  if (!isPlainObject(value)) {
    fail("E-TYPE", `${fnName}() ${what} must be a plain object.`);
  }
  if (knownKeys) given(value, fnName, ...knownKeys);
  return value as unknown as T;
}

function extractFrameOpts(opts: {
  readonly columns?: SchemaSpec | undefined;
  readonly includeVirtualColumns?: boolean | undefined;
}): { readonly columns?: SchemaSpec; readonly includeVirtualColumns?: boolean } {
  return {
    ...(opts.columns !== undefined ? { columns: opts.columns } : {}),
    ...(opts.includeVirtualColumns !== undefined ? { includeVirtualColumns: opts.includeVirtualColumns } : {}),
  };
}

function extractOpenOpts(opts: {
  readonly columns?: SchemaSpec | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly includeVirtualColumns?: boolean | undefined;
}): { readonly columns?: SchemaSpec; readonly signal?: AbortSignal; readonly includeVirtualColumns?: boolean } {
  return {
    ...(opts.columns !== undefined ? { columns: opts.columns } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.includeVirtualColumns !== undefined ? { includeVirtualColumns: opts.includeVirtualColumns } : {}),
  };
}

function checkOptionalBoolean(value: unknown, fnName: string, optionName: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    fail("E-TYPE", `${fnName}() \`${optionName}\` must be a boolean.`);
  }
  return value;
}

function requireConnection(value: unknown, fnName: string): AnyConnection {
  if (!isConnection(value)) {
    fail("E-TYPE", `${fnName}() requires a live Connection as its first argument.`);
  }
  return value;
}

function requireSourceDescriptor(value: unknown, fnName: string): SourceDescriptor {
  if (
    !isPlainObject(value) ||
    typeof value["sql"] !== "string" ||
    value["sql"].length === 0 ||
    typeof value["kind"] !== "string" ||
    !VALID_SOURCE_KINDS.has(value["kind"] as SourceKind)
  ) {
    fail("E-TYPE", `${fnName}() requires a valid SourceDescriptor (from fileExpr, urlExpr, s3Expr, etc.).`);
  }
  return value as unknown as SourceDescriptor;
}

function resolveExternalAuth(
  options: {
    readonly auth?: ExternalAuth;
    readonly namedCollection?: string;
    readonly nosign?: boolean;
    readonly accessKeyId?: string;
    readonly secretAccessKey?: string;
  },
  fnName: string,
): ExternalAuth {
  if (options.auth !== undefined) {
    if (!isPlainObject(options.auth)) {
      fail("E-TYPE", `${fnName}() \`auth\` must be a plain ExternalAuth object.`);
    }
    const kind = (options.auth as { readonly kind?: unknown }).kind;
    if (
      kind !== "namedCollection" &&
      kind !== "iamRole" &&
      kind !== "nosign" &&
      kind !== "hostChain" &&
      kind !== "staticKeys"
    ) {
      fail(
        "E-TYPE",
        `${fnName}() unsupported \`auth.kind\` ${JSON.stringify(kind)}; expected "namedCollection", "iamRole", "nosign", "hostChain", or "staticKeys".`,
      );
    }
    if (kind === "namedCollection") given(options.auth, `${fnName}({ auth })`, "kind", "name");
    else if (kind === "iamRole") given(options.auth, `${fnName}({ auth })`, "kind", "roleArn", "externalId");
    else if (kind === "staticKeys") given(options.auth, `${fnName}({ auth })`, "kind", "accessKeyId", "secretAccessKey");
    else given(options.auth, `${fnName}({ auth })`, "kind");
    if (
      options.namedCollection !== undefined ||
      options.nosign !== undefined ||
      options.accessKeyId !== undefined ||
      options.secretAccessKey !== undefined
    ) {
      fail(
        "E-TYPE",
        `${fnName}() cannot combine \`auth\` with legacy flat credential options (\`namedCollection\`, \`nosign\`, \`accessKeyId\`, \`secretAccessKey\`).`,
      );
    }
    return options.auth;
  }
  checkOptionalBoolean(options.nosign, fnName, "nosign");
  if (options.namedCollection !== undefined) {
    return { kind: "namedCollection", name: options.namedCollection };
  }
  if (options.nosign) {
    return { kind: "nosign" };
  }
  if (options.accessKeyId !== undefined || options.secretAccessKey !== undefined) {
    if (!options.accessKeyId || !options.secretAccessKey) {
      fail(
        "E-TYPE",
        `${fnName}() requires both \`accessKeyId\` and \`secretAccessKey\` when passing inline credentials (or use \`namedCollection\`).`,
      );
    }
    return { kind: "staticKeys", accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey };
  }
  return { kind: "hostChain" };
}

function formatExtraCredentials(roleArn: string, externalId?: string): string {
  const parts = [`role_arn = ${sqlQuote(roleArn, "roleArn")}`];
  if (externalId !== undefined) {
    parts.push(`external_id = ${sqlQuote(externalId, "externalId")}`);
  }
  return `extra_credentials(${parts.join(", ")})`;
}

/** Redact known secrets from a SQL snippet before logging or displaying. */
export function redactSourceSql(sqlText: string, secrets: readonly (string | undefined)[] = []): string {
  if (typeof sqlText !== "string") {
    fail("E-TYPE", "redactSourceSql() requires a SQL string.");
  }
  if (!Array.isArray(secrets)) {
    fail("E-TYPE", "redactSourceSql() secrets must be an array.");
  }
  let out = sqlText;
  for (const s of secrets) {
    if (!s) continue;
    const quoted = sqlQuote(s, "secret");
    out = out.replaceAll(quoted, "'***'");
  }
  return out;
}

// ---- Format & compression detection -----------------------------------------

const COMPRESSION_EXT: Readonly<Record<string, string>> = Object.freeze({
  ".gz": "gzip",
  ".gzip": "gzip",
  ".zst": "zstd",
  ".zstd": "zstd",
  ".bz2": "bz2",
  ".xz": "xz",
  ".lz4": "lz4",
  ".br": "br",
  ".snappy": "snappy",
});

const FORMAT_EXT: Readonly<Record<string, string>> = Object.freeze({
  ".parquet": "Parquet",
  ".pqt": "Parquet",
  ".csv": "CSVWithNames",
  ".tsv": "TabSeparatedWithNames",
  ".tab": "TabSeparatedWithNames",
  ".ndjson": "JSONEachRow",
  ".jsonl": "JSONEachRow",
  ".json": "JSONEachRow",
  ".arrow": "Arrow",
  ".ipc": "Arrow",
  ".feather": "Arrow",
  ".arrows": "ArrowStream",
  ".orc": "ORC",
  ".avro": "Avro",
  ".native": "Native",
  ".vortex": "Vortex",
});

/** Infer ClickHouse format and compression from a file path or URL. */
export function detectFileFormat(pathOrUrl: string): { readonly format?: string; readonly compression?: string } {
  if (typeof pathOrUrl !== "string") {
    fail("E-TYPE", "detectFileFormat() requires a file path or URL string.");
  }
  const clean = pathOrUrl.split(/[?#]/, 1)[0]!.toLowerCase();
  // Parquet files carry internal per-column compression metadata; outer `.snappy`/`.zstd`/`.gz`/`.lz4`
  // suffixes must emit `compression = 'none'` so ClickHouse does not double-decompress them.
  if (PARQUET_COMPRESSED_EXT_RE.test(clean)) {
    return { format: "Parquet", compression: "none" };
  }
  let stem = clean;
  let compression: string | undefined;
  for (const [ext, comp] of Object.entries(COMPRESSION_EXT)) {
    if (stem.endsWith(ext)) {
      compression = comp;
      stem = stem.slice(0, -ext.length);
      break;
    }
  }
  let format: string | undefined;
  for (const [ext, fmt] of Object.entries(FORMAT_EXT)) {
    if (stem.endsWith(ext)) {
      format = fmt;
      break;
    }
  }
  return {
    ...(format ? { format } : {}),
    ...(compression ? { compression } : {}),
  };
}

// ---- Pure synchronous SQL table-function builders ---------------------------

function appendFormatArgs(
  args: string[],
  format: string | undefined,
  structure: string | undefined,
  compression: string | undefined,
): void {
  if (format) {
    args.push(sqlQuote(format, "format"));
    if (structure !== undefined) {
      args.push(sqlQuote(structure, "structure"));
      if (compression) args.push(sqlQuote(compression, "compression"));
    } else if (compression) {
      args.push("'auto'", sqlQuote(compression, "compression"));
    }
  } else if (structure !== undefined || compression) {
    args.push("'auto'");
    args.push(structure !== undefined ? sqlQuote(structure, "structure") : "'auto'");
    if (compression) args.push(sqlQuote(compression, "compression"));
  }
}

/** Build an L8-safe ClickHouse `file(...)` table function expression. */
export function fileExpr(path: string, options: FileSourceOptions<SchemaSpec | undefined> = {}): SourceDescriptor {
  const cleanPath = checkCleanText(path, "file path");
  const opts = optionalOptionsObject<FileSourceOptions<SchemaSpec | undefined>>(options, "fileExpr", FILE_OPT_KEYS);
  checkOptionalBoolean(opts.includeVirtualColumns, "fileExpr", "includeVirtualColumns");
  const detected = detectFileFormat(cleanPath);
  const format = opts.format !== undefined ? safeIdent(opts.format, "format") : detected.format;
  const compression = opts.compression !== undefined ? safeCompression(opts.compression) : detected.compression;
  const args: string[] = [sqlQuote(cleanPath, "file path")];
  appendFormatArgs(args, format, opts.structure, compression);
  const sql = `file(${args.join(", ")})`;
  return Object.freeze({
    kind: "file",
    sql,
    displaySql: sql,
    ...(format ? { format } : {}),
    ...(compression ? { compression } : {}),
  });
}

/** Build an L8-safe ClickHouse `url(...)` table function expression. */
export function urlExpr(url: string, options: UrlSourceOptions<SchemaSpec | undefined> = {}): SourceDescriptor {
  const cleanUrl = checkCleanText(url, "url");
  if (!/^https?:\/\//i.test(cleanUrl)) {
    fail("E-TYPE", `url() requires an http:// or https:// URL, got ${JSON.stringify(cleanUrl)}.`);
  }
  const opts = optionalOptionsObject<UrlSourceOptions<SchemaSpec | undefined>>(options, "urlExpr", URL_OPT_KEYS);
  checkOptionalBoolean(opts.includeVirtualColumns, "urlExpr", "includeVirtualColumns");
  if (opts.headers !== undefined && !isPlainObject(opts.headers)) {
    fail("E-TYPE", "url() `headers` must be a plain object mapping header names to strings.");
  }
  const detected = detectFileFormat(cleanUrl);
  const format = opts.format !== undefined ? safeIdent(opts.format, "format") : detected.format;
  const compression = opts.compression !== undefined ? safeCompression(opts.compression) : detected.compression;
  const args: string[] = [sqlQuote(cleanUrl, "url")];
  appendFormatArgs(args, format, opts.structure, compression);
  if (opts.headers && Object.keys(opts.headers).length > 0) {
    const hdrs = Object.entries(opts.headers).map(([k, v]) => `${sqlQuote(k, "header name")} = ${sqlQuote(v, "header value")}`);
    args.push(`headers(${hdrs.join(", ")})`);
  }
  const sql = `url(${args.join(", ")})`;
  const secretVals = opts.headers
    ? Object.entries(opts.headers)
        .filter(([k]) => /auth|key|token|secret/i.test(k))
        .map(([, v]) => v)
    : [];
  return Object.freeze({
    kind: "url",
    sql,
    displaySql: redactSourceSql(sql, secretVals),
    ...(format ? { format } : {}),
    ...(compression ? { compression } : {}),
    ...(secretVals.length > 0 ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
  });
}

function mergeS3UrlOption(
  url: string,
  options?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url"> & { readonly url?: string },
): S3SourceOptions<SchemaSpec | undefined> {
  const opts = optionalOptionsObject<Omit<S3SourceOptions<SchemaSpec | undefined>, "url"> & { readonly url?: string }>(
    options,
    "s3",
    S3_OPT_KEYS,
  );
  if ("url" in opts && opts.url !== undefined) {
    fail("E-TYPE", "s3(url, options) cannot also specify `options.url`.");
  }
  return { ...opts, url };
}

/** Build an L8-safe ClickHouse `s3(...)` table function expression. */
export function s3Expr(options: S3SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export function s3Expr(url: string, options?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">): SourceDescriptor;
export function s3Expr(
  urlOrOptions: string | S3SourceOptions<SchemaSpec | undefined>,
  maybeOptions?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">,
): SourceDescriptor {
  let options: S3SourceOptions<SchemaSpec | undefined>;
  if (typeof urlOrOptions === "string") {
    options = mergeS3UrlOption(urlOrOptions, maybeOptions);
  } else if (isPlainObject(urlOrOptions)) {
    given(urlOrOptions, "s3", ...S3_OPT_KEYS);
    options = urlOrOptions as unknown as S3SourceOptions<SchemaSpec | undefined>;
  } else {
    fail("E-TYPE", "s3() requires a URL string or a plain options object.");
  }
  checkOptionalBoolean(options.hivePartitioning, "s3", "hivePartitioning");
  checkOptionalBoolean(options.includeVirtualColumns, "s3", "includeVirtualColumns");
  if (options.extraHeaders !== undefined && !isPlainObject(options.extraHeaders)) {
    fail("E-TYPE", "s3() `extraHeaders` must be a plain object mapping header names to strings.");
  }
  const auth = resolveExternalAuth(options, "s3");
  const args: string[] = [];
  let format: string | undefined;
  let compression: string | undefined;
  const secrets: (string | undefined)[] = [];
  let hasStaticKeys = false;

  const cleanUrl = options.url !== undefined ? checkCleanText(options.url, "s3 url") : undefined;
  const urlNoQuery = cleanUrl ? cleanUrl.split(/[?#]/, 1)[0]! : undefined;
  const isParquetDoubleCompressed = urlNoQuery !== undefined && PARQUET_COMPRESSED_EXT_RE.test(urlNoQuery);

  if (auth.kind === "namedCollection") {
    args.push(safeIdent(auth.name, "namedCollection"));
    if (cleanUrl !== undefined) args.push(`url = ${sqlQuote(cleanUrl, "s3 url")}`);
    if (options.format !== undefined) {
      format = safeIdent(options.format, "format");
      args.push(`format = ${sqlQuote(format, "format")}`);
    }
    if (options.structure !== undefined) args.push(`structure = ${sqlQuote(options.structure, "structure")}`);
    if (options.compression !== undefined) {
      compression = safeCompression(options.compression);
      args.push(`compression = ${sqlQuote(compression, "compression")}`);
    } else if (isParquetDoubleCompressed && (format === undefined || format === "Parquet")) {
      compression = "none";
      args.push(`compression = 'none'`);
    }
  } else {
    if (!cleanUrl) fail("E-TYPE", "s3() requires either `namedCollection` or `url`.");
    const detected = detectFileFormat(cleanUrl);
    format = options.format !== undefined ? safeIdent(options.format, "format") : detected.format;
    if (options.compression !== undefined) {
      compression = safeCompression(options.compression);
    } else if (isParquetDoubleCompressed && format === "Parquet") {
      compression = "none";
    } else {
      compression = detected.compression;
    }
    args.push(sqlQuote(cleanUrl, "s3 url"));
    if (auth.kind === "nosign") {
      args.push("NOSIGN");
    } else if (auth.kind === "staticKeys") {
      if (!auth.accessKeyId || !auth.secretAccessKey) {
        fail("E-TYPE", "s3() staticKeys auth requires non-empty `accessKeyId` and `secretAccessKey`.");
      }
      args.push(sqlQuote(auth.accessKeyId, "accessKeyId"), sqlQuote(auth.secretAccessKey, "secretAccessKey"));
      secrets.push(auth.accessKeyId, auth.secretAccessKey);
      hasStaticKeys = true;
    }
    appendFormatArgs(args, format, options.structure, compression);
    if (auth.kind === "iamRole") {
      args.push(formatExtraCredentials(auth.roleArn, auth.externalId));
    }
  }

  if (options.extraHeaders && Object.keys(options.extraHeaders).length > 0) {
    const hdrs = Object.entries(options.extraHeaders).map(
      ([k, v]) => `${sqlQuote(k, "header name")} = ${sqlQuote(v, "header value")}`,
    );
    args.push(`headers(${hdrs.join(", ")})`);
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      if (/auth|key|token|secret/i.test(k)) secrets.push(v);
    }
  }

  const settings: (readonly [string, string])[] = [];
  if (options.hivePartitioning) {
    settings.push(Object.freeze(["use_hive_partitioning", "1"] as const));
  }

  const sql = `s3(${args.join(", ")})`;
  const hasInlineSecret = hasStaticKeys || secrets.length > 0;
  const desc: SourceDescriptor = Object.freeze({
    kind: "s3",
    sql,
    displaySql: redactSourceSql(sql, secrets),
    ...(format ? { format } : {}),
    ...(compression ? { compression } : {}),
    ...(settings.length > 0 ? { settings: Object.freeze(settings) } : {}),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
    ...(hasStaticKeys ? { hasStaticKeys: true } : {}),
  });
  return !hasInlineSecret && (auth.kind === "namedCollection" || auth.kind === "iamRole") ? markSealSafe(desc) : desc;
}

/** Build a Cloudflare R2 URL and compile to the canonical ClickHouse `s3(...)` `SourceDescriptor`. */
export function r2Expr(options: R2SourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const opts = requireOptionsObject<R2SourceOptions<SchemaSpec | undefined>>(options, "r2", R2_OPT_KEYS);
  const accountId = checkCleanText(opts.accountId, "accountId");
  if (!SAFE_R2_ACCOUNT.test(accountId)) {
    fail("E-NAME", `Invalid Cloudflare R2 accountId ${JSON.stringify(accountId)}.`);
  }
  const bucket = checkCleanText(opts.bucket, "bucket");
  if (!SAFE_BUCKET.test(bucket)) {
    fail("E-NAME", `Invalid Cloudflare R2 bucket ${JSON.stringify(bucket)}.`);
  }
  const rawKey = checkCleanText(opts.key, "key");
  const cleanKey = rawKey.replace(/^\/+/, "");
  if (cleanKey.length === 0) {
    fail("E-TYPE", "r2() `key` must contain an object path or glob after stripping leading slashes.");
  }
  let hostPrefix = accountId;
  if (opts.jurisdiction !== undefined) {
    if (opts.jurisdiction !== "eu" && opts.jurisdiction !== "fedramp") {
      fail("E-TYPE", `Unsupported R2 jurisdiction ${JSON.stringify(opts.jurisdiction)}; expected "eu" or "fedramp".`);
    }
    hostPrefix = `${accountId}.${opts.jurisdiction}`;
  }
  const url = `https://${hostPrefix}.r2.cloudflarestorage.com/${bucket}/${cleanKey}`;
  const { accountId: _a, bucket: _b, key: _k, jurisdiction: _j, ...rest } = opts;
  return s3Expr({ ...rest, url });
}

/** Build an L8-safe ClickHouse `sqlite(...)` table function expression. */
export function sqliteExpr(path: string, table: string): SourceDescriptor {
  const sql = `sqlite(${sqlQuote(path, "sqlite database path")}, ${sqlQuote(table, "sqlite table")})`;
  return Object.freeze({ kind: "sqlite", sql, displaySql: sql });
}

/** Build an L8-safe ClickHouse `postgresql(...)` table function expression. */
export function postgresExpr(options: PostgresSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const opts = requireOptionsObject<PostgresSourceOptions<SchemaSpec | undefined>>(options, "postgres", POSTGRES_OPT_KEYS);
  const args: string[] = [];
  if (opts.namedCollection !== undefined) {
    args.push(safeIdent(opts.namedCollection, "namedCollection"));
    args.push(`table = ${sqlQuote(opts.table, "table")}`);
    if (opts.database !== undefined) args.push(`database = ${sqlQuote(opts.database, "database")}`);
    if (opts.schema !== undefined) args.push(`schema = ${sqlQuote(opts.schema, "schema")}`);
  } else {
    if (!opts.host || !opts.database || !opts.user || opts.password === undefined) {
      fail("E-TYPE", "postgres() requires `namedCollection` or (`host`, `database`, `table`, `user`, `password`).");
    }
    args.push(
      sqlQuote(opts.host, "host"),
      sqlQuote(opts.database, "database"),
      sqlQuote(opts.table, "table"),
      sqlQuote(opts.user, "user"),
      opts.password === "" ? "''" : sqlQuote(opts.password, "password"),
    );
    if (opts.schema !== undefined) args.push(sqlQuote(opts.schema, "schema"));
  }
  const sql = `postgresql(${args.join(", ")})`;
  const hasInlineSecret = opts.namedCollection === undefined;
  const desc: SourceDescriptor = Object.freeze({
    kind: "postgres",
    sql,
    displaySql: redactSourceSql(sql, [opts.password]),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY, hasStaticKeys: true } : {}),
  });
  return hasInlineSecret ? desc : markSealSafe(desc);
}

/** Build an L8-safe ClickHouse `mysql(...)` table function expression. */
export function mysqlExpr(options: MysqlSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const opts = requireOptionsObject<MysqlSourceOptions<SchemaSpec | undefined>>(options, "mysql", MYSQL_OPT_KEYS);
  const args: string[] = [];
  if (opts.namedCollection !== undefined) {
    args.push(safeIdent(opts.namedCollection, "namedCollection"));
    args.push(`table = ${sqlQuote(opts.table, "table")}`);
    if (opts.database !== undefined) args.push(`database = ${sqlQuote(opts.database, "database")}`);
  } else {
    if (!opts.host || !opts.database || !opts.user || opts.password === undefined) {
      fail("E-TYPE", "mysql() requires `namedCollection` or (`host`, `database`, `table`, `user`, `password`).");
    }
    args.push(
      sqlQuote(opts.host, "host"),
      sqlQuote(opts.database, "database"),
      sqlQuote(opts.table, "table"),
      sqlQuote(opts.user, "user"),
      opts.password === "" ? "''" : sqlQuote(opts.password, "password"),
    );
  }
  const sql = `mysql(${args.join(", ")})`;
  const hasInlineSecret = opts.namedCollection === undefined;
  const desc: SourceDescriptor = Object.freeze({
    kind: "mysql",
    sql,
    displaySql: redactSourceSql(sql, [opts.password]),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY, hasStaticKeys: true } : {}),
  });
  return hasInlineSecret ? desc : markSealSafe(desc);
}

function buildIcebergSettings(
  opts: { readonly partitionPruning?: boolean; readonly timeTravel?: IcebergTimeTravel },
  fnName: string,
  defaultPruning: boolean,
): readonly (readonly [string, string])[] {
  const settings: (readonly [string, string])[] = [];
  const prune = checkOptionalBoolean(opts.partitionPruning, fnName, "partitionPruning") ?? defaultPruning;
  if (prune) {
    settings.push(Object.freeze(["use_iceberg_partition_pruning", "1"] as const));
  }
  if (opts.timeTravel !== undefined) {
    if (!isPlainObject(opts.timeTravel)) {
      fail("E-TYPE", `${fnName}() \`timeTravel\` must be a plain object with \`snapshotId\` or \`timestampMs\`.`);
    }
    given(opts.timeTravel, `${fnName}({ timeTravel })`, "snapshotId", "timestampMs");
    const tt = opts.timeTravel as { readonly snapshotId?: string | bigint; readonly timestampMs?: number | Date };
    if (tt.snapshotId !== undefined && tt.timestampMs !== undefined) {
      fail("E-TYPE", `${fnName}() timeTravel cannot specify both \`snapshotId\` and \`timestampMs\`.`);
    }
    if (tt.snapshotId === undefined && tt.timestampMs === undefined) {
      fail("E-TYPE", `${fnName}() \`timeTravel\` requires either \`snapshotId\` or \`timestampMs\`.`);
    }
    if (tt.snapshotId !== undefined) {
      const raw = typeof tt.snapshotId === "bigint" ? tt.snapshotId.toString() : checkCleanText(tt.snapshotId, "snapshotId");
      if (!/^\d+$/.test(raw)) {
        fail("E-TYPE", `${fnName}() snapshotId must be a non-negative integer, got ${JSON.stringify(raw)}.`);
      }
      settings.push(Object.freeze(["iceberg_snapshot_id", raw] as const));
    } else if (tt.timestampMs !== undefined) {
      const ms = tt.timestampMs instanceof Date ? tt.timestampMs.getTime() : tt.timestampMs;
      if (typeof ms !== "number" || !Number.isFinite(ms) || !Number.isInteger(ms) || ms < 0) {
        fail("E-TYPE", `${fnName}() timestampMs must be a valid non-negative integer epoch millisecond or Date.`);
      }
      settings.push(Object.freeze(["iceberg_timestamp_ms", String(ms)] as const));
    }
  }
  return Object.freeze(settings);
}

function buildLakeExpr(
  kind: "iceberg" | "icebergS3" | "deltaLake",
  options: LakeSourceOptions<SchemaSpec | undefined> & {
    readonly partitionPruning?: boolean;
    readonly timeTravel?: IcebergTimeTravel;
  },
): SourceDescriptor {
  const opts = requireOptionsObject<
    LakeSourceOptions<SchemaSpec | undefined> & {
      readonly partitionPruning?: boolean;
      readonly timeTravel?: IcebergTimeTravel;
    }
  >(options, kind, kind === "icebergS3" ? ICEBERG_S3_OPT_KEYS : LAKE_OPT_KEYS);
  const auth = resolveExternalAuth(opts, kind);
  const args: string[] = [];
  let format: string | undefined;
  const secrets: (string | undefined)[] = [];
  let hasStaticKeys = false;

  if (auth.kind === "namedCollection") {
    args.push(safeIdent(auth.name, "namedCollection"));
    if (opts.url !== undefined) args.push(`url = ${sqlQuote(opts.url, `${kind} url`)}`);
    if ((kind === "iceberg" || kind === "icebergS3") && opts.format !== undefined) {
      format = safeIdent(opts.format, "format");
      args.push(`format = ${sqlQuote(format, "format")}`);
    }
  } else {
    if (!opts.url) fail("E-TYPE", `${kind}() requires either \`namedCollection\` or \`url\`.`);
    args.push(sqlQuote(opts.url, `${kind} url`));
    if (auth.kind === "nosign") {
      args.push("NOSIGN");
    } else if (auth.kind === "staticKeys") {
      if (!auth.accessKeyId || !auth.secretAccessKey) {
        fail("E-TYPE", `${kind}() staticKeys auth requires non-empty \`accessKeyId\` and \`secretAccessKey\`.`);
      }
      args.push(sqlQuote(auth.accessKeyId, "accessKeyId"), sqlQuote(auth.secretAccessKey, "secretAccessKey"));
      secrets.push(auth.accessKeyId, auth.secretAccessKey);
      hasStaticKeys = true;
    }
    if ((kind === "iceberg" || kind === "icebergS3") && opts.format !== undefined) {
      format = safeIdent(opts.format, "format");
      args.push(sqlQuote(format, "format"));
    }
    if (auth.kind === "iamRole") {
      args.push(formatExtraCredentials(auth.roleArn, auth.externalId));
    }
  }

  const settings = kind === "icebergS3" ? buildIcebergSettings(opts, "icebergS3", true) : Object.freeze([]);

  const sql = `${kind}(${args.join(", ")})`;
  const desc: SourceDescriptor = Object.freeze({
    kind,
    sql,
    displaySql: redactSourceSql(sql, secrets),
    ...(format ? { format } : {}),
    ...(settings.length > 0 ? { settings: Object.freeze(settings) } : {}),
    ...(hasStaticKeys ? { advisory: INLINE_CREDENTIAL_ADVISORY, hasStaticKeys: true } : {}),
  });
  return !hasStaticKeys && (auth.kind === "namedCollection" || auth.kind === "iamRole") ? markSealSafe(desc) : desc;
}

/** Build an L8-safe ClickHouse `iceberg(...)` table function expression. */
export function icebergExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  return buildLakeExpr("iceberg", options);
}

/** Build an L8-safe ClickHouse `icebergS3(...)` table function expression with partition pruning and time travel. */
export function icebergS3Expr(options: IcebergS3SourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  return buildLakeExpr("icebergS3", options);
}

/** Build an L8-safe ClickHouse `deltaLake(...)` table function expression. */
export function deltaLakeExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  return buildLakeExpr("deltaLake", options);
}

/**
 * Generate ClickHouse `CREATE DATABASE ... ENGINE = DataLakeCatalog(...)` DDL
 * for mounting an Amazon S3 Tables bucket (`catalog_type = 's3tables'`).
 */
export function s3TablesCatalogDDL(options: S3TablesCatalogDDLOptions): string {
  const opts = requireOptionsObject<S3TablesCatalogDDLOptions>(options, "s3TablesCatalogDDL", S3_TABLES_DDL_OPT_KEYS);
  checkOptionalBoolean(opts.includeAllowSettings, "s3TablesCatalogDDL", "includeAllowSettings");
  checkOptionalBoolean(opts.allowInserts, "s3TablesCatalogDDL", "allowInserts");
  const db = quote(checkCleanText(opts.database, "database"));
  const region = checkCleanText(opts.region, "region");
  if (!SAFE_AWS_REGION.test(region)) {
    fail("E-NAME", `Invalid AWS region ${JSON.stringify(region)}.`);
  }
  const warehouseArn = checkCleanText(opts.warehouseArn, "warehouseArn");
  if (!/^arn:aws(?:-[a-z]+)?:s3tables:[a-z0-9-]+:\d{12}:bucket\/[a-z0-9-]+$/i.test(warehouseArn)) {
    fail("E-TYPE", `Invalid S3 Tables warehouse ARN ${JSON.stringify(warehouseArn)}.`, {
      suggestion: "Expected format: arn:aws:s3tables:<region>:<account-id>:bucket/<bucket-name>.",
    });
  }
  const lines: string[] = [];
  if (opts.includeAllowSettings) lines.push("SET allow_database_iceberg = 1;");
  if (opts.allowInserts) lines.push("SET allow_insert_into_iceberg = 1;");
  lines.push(
    `CREATE DATABASE ${db}`,
    `ENGINE = DataLakeCatalog(${sqlQuote(`https://s3tables.${region}.amazonaws.com/iceberg`, "s3tables endpoint")})`,
    "SETTINGS",
    "    catalog_type = 's3tables',",
    `    region = ${sqlQuote(region, "region")},`,
    `    warehouse = ${sqlQuote(warehouseArn, "warehouseArn")};`,
  );
  return lines.join("\n");
}

// ---- ResultColumn -> RType conversion & typed Frame builders ----------------

const PLAIN_SPECS: Readonly<Record<string, TypeSpecImpl>> = {
  bool: t.Bool,
  uuid: t.UUID,
  ipv4: t.IPv4,
  ipv6: t.IPv6,
};

function specFromDtype(d: ChDtype): TypeSpecImpl | undefined {
  const make = t as unknown as Record<string, TypeSpecImpl>;
  switch (d.kind) {
    case "int": return make[`${d.signed ? "Int" : "UInt"}${d.bits}`];
    case "float": return make[`Float${d.bits}`];
    case "decimal": return t.Decimal(d.precision, d.scale);
    case "string": return d.fixed === undefined ? t.String : t.FixedString(d.fixed);
    case "date": return d.wide ? t.Date32 : t.Date;
    case "datetime": return t.DateTime(d.timezone);
    case "datetime64": return t.DateTime64(d.precision, d.timezone);
    case "enum": return enumOf(d.members, d.bits);
    case "nullable": {
      const inner = specFromDtype(d.inner);
      if (!inner) return undefined;
      if (inner.rt.nullable) return inner;
      if (inner.rt.kind === "tuple" || inner.rt.kind === "json" || inner.rt.kind === "array" || inner.rt.kind === "map") {
        return Object.freeze({ ...inner, text: `Nullable(${inner.text})`, rt: nullable(inner.rt, true) });
      }
      return t.Nullable(inner as never);
    }
    case "lowCardinality": {
      const inner = specFromDtype(d.inner);
      return inner ? t.LowCardinality(inner as never) : undefined;
    }
    case "simpleAggregateFunction": {
      const inner = specFromDtype(d.inner);
      return inner ? Object.freeze({ ...inner, text: `SimpleAggregateFunction(${d.fn}, ${inner.text})` }) : undefined;
    }
    case "array": {
      const inner = specFromDtype(d.item);
      return inner ? t.Array(inner as never) : undefined;
    }
    case "map": {
      const k = specFromDtype(d.key);
      const v = specFromDtype(d.value);
      return k && v ? t.Map(k as never, v as never) : undefined;
    }
    case "tuple": {
      if (d.elements.length === 0) return undefined;
      const inner: TypeSpecImpl[] = [];
      for (const el of d.elements) {
        const elSpec = specFromDtype(el.dtype);
        if (!elSpec) return undefined;
        inner.push(elSpec);
      }
      const hasAnyName = d.elements.some((el) => el.name !== undefined);
      if (!hasAnyName) {
        return t.Tuple(...(inner as never[]));
      }
      const allValidIdents = d.elements.every((el) => el.name !== undefined && SAFE_IDENT.test(el.name));
      if (allValidIdents) {
        const fields: Record<string, TypeSpecImpl> = Object.create(null) as Record<string, TypeSpecImpl>;
        let hasDup = false;
        for (let i = 0; i < d.elements.length; i++) {
          const name = d.elements[i]!.name!;
          if (name in fields) {
            hasDup = true;
            break;
          }
          fields[name] = inner[i]!;
        }
        if (!hasDup) {
          return (t.Tuple as unknown as (fields: Record<string, TypeSpecImpl>) => TypeSpecImpl)(fields);
        }
      }
      // Named tuple with non-identifier / numeric / duplicate / mixed field names (e.g. Parquet
      // unnamed structs `Tuple(\`1\` Int64, \`2\` String)` or hyphenated struct fields `Tuple(\`a-b\` Int32)`):
      // keep positional type text so `typeText()` and `defaultValueOfTypeName(...)` always validate,
      // while preserving `elementNames` so `tupleField()` and `tupleAt()` both work.
      const base = t.Tuple(...(inner as never[]));
      const elementNames = Object.freeze(d.elements.map((el) => el.name));
      return Object.freeze({
        text: base.text,
        rt: Object.freeze({ ...base.rt, elementNames }),
      });
    }
    case "geo": return make[d.geo];
    case "json":
      return d.text ? Object.freeze({ ...t.JSON, text: d.text, rt: Object.freeze({ ...t.JSON.rt, text: d.text }) }) : t.JSON;
    case "opaque":
      return d.text === "JSON"
        ? t.JSON
        : d.text.startsWith("JSON(")
          ? Object.freeze({ ...t.JSON, text: d.text, rt: Object.freeze({ ...t.JSON.rt, text: d.text }) })
          : undefined;
    default:
      return PLAIN_SPECS[d.kind];
  }
}

function rtFromResultCol(col: ResultColumn): RType {
  const spec = specFromDtype(col.dtype);
  return spec ? spec.rt : Object.freeze({ kind: "opaque", nullable: false, text: col.typeText });
}

function colsFromSchemaSpec(spec: SchemaSpec): Col[] {
  if (!isPlainObject(spec)) {
    fail("E-TYPE", "Source `columns` schema spec must be a plain object mapping column names to types from t.");
  }
  const out: Col[] = [];
  for (const [name, raw] of Object.entries(spec)) {
    const ts = raw as unknown as TypeSpecImpl;
    if (!ts || typeof ts !== "object" || !("rt" in ts)) {
      fail("E-TYPE", `Source column ${JSON.stringify(name)} needs a type from t.`);
    }
    out.push(Object.freeze({ name, rt: ts.rt }));
  }
  if (!out.length) fail("E-TYPE", "Source columns schema spec must not be empty.");
  return out;
}

function mergeVirtualSpec(spec: SchemaSpec | undefined, includeVirtualColumns?: boolean): SchemaSpec | undefined {
  if (!includeVirtualColumns) return spec;
  if (!spec) return S3_VIRTUAL_COLUMNS as unknown as SchemaSpec;
  const out: Record<string, unknown> = { ...spec };
  for (const [k, v] of Object.entries(S3_VIRTUAL_COLUMNS)) {
    if (!(k in out)) out[k] = v;
  }
  return out as SchemaSpec;
}

function isConnection(value: unknown): value is AnyConnection {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { attach?: unknown }).attach === "function" &&
    typeof (value as { query?: unknown }).query === "function"
  );
}

const HIVE_PATTERN_RE = /\/[A-Za-z_][A-Za-z0-9_]*=(?:\*|\{[^}]+\}|[^/?#'"]+)/;

function buildSourceRawQuery(source: SourceDescriptor, projectedVirtuals: readonly string[]): PlanNode {
  const projection =
    projectedVirtuals.length > 0 ? `*, ${projectedVirtuals.map((name) => quote(name)).join(", ")}` : "*";
  const sqlText = `SELECT ${projection} FROM ${source.sql}`;
  const raw = rawFrom([sqlText]);
  const node = Object.freeze({
    kind: "rawQuery" as const,
    parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([sqlText]),
  });
  if (source.settings && source.settings.length > 0) {
    registerSourceSettings(node, source.settings);
  }
  const hasHiveSetting = source.settings?.some(([k, v]) => k === "use_hive_partitioning" && v === "1") ?? false;
  const icebergPruningSetting = source.settings?.find(([k]) => k === "use_iceberg_partition_pruning")?.[1];
  registerSourceMeta(node, {
    kind: source.kind,
    hivePartitioned: HIVE_PATTERN_RE.test(source.sql),
    useHivePartitioning: hasHiveSetting,
    ...(source.kind === "icebergS3" ? { useIcebergPruning: icebergPruningSetting !== "0" && icebergPruningSetting !== undefined } : {}),
  });
  if (source.hasStaticKeys || source.advisory === INLINE_CREDENTIAL_ADVISORY) {
    registerStaticKeyNode(node);
  } else if (SAFE_SEAL_DESCRIPTORS.has(source)) {
    registerSafeSourceNode(node);
  }
  return node;
}

/**
 * Build a pure, offline typed `Frame` (L10) from any `SourceDescriptor` without a live connection.
 * Hoists `source.settings` into `Compiled.settings` and tracks static-key sources for `seal()`.
 */
export function frameFromSource<S extends Schema = DynamicSchema>(
  source: SourceDescriptor,
  options?: { readonly columns?: undefined; readonly includeVirtualColumns?: false },
): Frame<S>;
export function frameFromSource<Spec extends SchemaSpec>(
  source: SourceDescriptor,
  options: { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Frame<SchemaOfSpec<Spec>>;
export function frameFromSource<Spec extends SchemaSpec>(
  source: SourceDescriptor,
  options: { readonly columns: Spec; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export function frameFromSource(
  source: SourceDescriptor,
  options: { readonly columns?: undefined; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export function frameFromSource(
  source: SourceDescriptor,
  options: { readonly columns?: SchemaSpec; readonly includeVirtualColumns?: boolean } = {},
): unknown {
  const desc = requireSourceDescriptor(source, "frameFromSource");
  const opts = optionalOptionsObject<{
    readonly columns?: SchemaSpec;
    readonly includeVirtualColumns?: boolean;
  }>(options, "frameFromSource", FRAME_FROM_SOURCE_OPT_KEYS);
  const includeVirtual = checkOptionalBoolean(opts.includeVirtualColumns, "frameFromSource", "includeVirtualColumns");
  if (includeVirtual && !VIRTUAL_COLUMN_SOURCE_KINDS.has(desc.kind)) {
    fail("E-TYPE", `includeVirtualColumns is not supported for ${desc.kind}() sources.`);
  }
  if (opts.columns !== undefined) {
    colsFromSchemaSpec(opts.columns);
  }
  const projectedVirtuals = includeVirtual ? Object.keys(S3_VIRTUAL_COLUMNS) : [];
  const node = buildSourceRawQuery(desc, projectedVirtuals);
  const merged = mergeVirtualSpec(opts.columns, includeVirtual);
  const cols: Col[] = merged ? colsFromSchemaSpec(merged) : [];
  return sourceFrame(node, cols, new Map());
}

/** Run `DESCRIBE (SELECT * FROM <source>)` and return the discovered ClickHouse columns. */
export async function describeSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  signal?: AbortSignal,
): Promise<readonly ResultColumn[]> {
  const liveConn = requireConnection(conn, "describeSource");
  const desc = requireSourceDescriptor(source, "describeSource");
  const base = liveConn.attach(frameFromSource(desc) as unknown as Frame<DynamicSchema>);
  return await base.schema(signal ? { signal } : undefined);
}

/**
 * Open any `SourceDescriptor` as a typed, attached `Frame` on `conn`.
 * Discovers column types via `DESCRIBE` automatically unless explicit `columns` (`SchemaSpec`) are supplied.
 */
export async function openSource<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  source: SourceDescriptor,
  options?: OpenSourceOptions<undefined> & { readonly includeVirtualColumns?: boolean },
): Promise<Frame<S>>;
export async function openSource<Spec extends SchemaSpec>(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: OpenSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export async function openSource<Spec extends SchemaSpec>(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: OpenSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export async function openSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: OpenSourceOptions<SchemaSpec | undefined> & { readonly includeVirtualColumns?: boolean } = {},
): Promise<unknown> {
  const liveConn = requireConnection(conn, "openSource");
  const desc = requireSourceDescriptor(source, "openSource");
  const opts = optionalOptionsObject<
    OpenSourceOptions<SchemaSpec | undefined> & { readonly includeVirtualColumns?: boolean }
  >(options, "openSource", OPEN_SOURCE_OPT_KEYS);
  const includeVirtual = checkOptionalBoolean(opts.includeVirtualColumns, "openSource", "includeVirtualColumns");
  if (includeVirtual && !VIRTUAL_COLUMN_SOURCE_KINDS.has(desc.kind)) {
    fail("E-TYPE", `includeVirtualColumns is not supported for ${desc.kind}() sources.`);
  }
  let cols: Col[];
  let projectedVirtuals: readonly string[] = [];
  if (opts.columns !== undefined) {
    colsFromSchemaSpec(opts.columns);
    cols = colsFromSchemaSpec(mergeVirtualSpec(opts.columns, includeVirtual)!);
    if (includeVirtual) projectedVirtuals = Object.keys(S3_VIRTUAL_COLUMNS);
  } else {
    const discovered = (await describeSource(liveConn, desc, opts.signal)).map((col) =>
      Object.freeze({ name: col.name, rt: rtFromResultCol(col) }),
    );
    if (includeVirtual) {
      const seen = new Set(discovered.map((c) => c.name));
      const extraNames: string[] = [];
      for (const vc of colsFromSchemaSpec(S3_VIRTUAL_COLUMNS as unknown as SchemaSpec)) {
        if (!seen.has(vc.name)) {
          discovered.push(vc);
          extraNames.push(vc.name);
        }
      }
      projectedVirtuals = extraNames;
    }
    cols = discovered;
  }
  const node = buildSourceRawQuery(desc, projectedVirtuals);
  const frame = sourceFrame(node, cols, new Map());
  return liveConn.attach(frame as unknown as Frame<DynamicSchema>);
}

async function openBuilt(
  conn: AnyConnection,
  build: () => {
    readonly source: SourceDescriptor;
    readonly opts: {
      readonly columns?: SchemaSpec | undefined;
      readonly signal?: AbortSignal | undefined;
      readonly includeVirtualColumns?: boolean | undefined;
    };
  },
): Promise<unknown> {
  const { source, opts } = build();
  return openSource(conn, source, extractOpenOpts(opts) as never);
}

// ---- Ergonomic source builders & openers ------------------------------------

/**
 * Build an offline typed `Frame` (pure L10) or open a connected `Frame` (async)
 * over a local file (Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, Native).
 */
export function file<S extends Schema = DynamicSchema>(
  path: string,
  options?: FileSourceOptions<undefined> & { readonly includeVirtualColumns?: false },
): Frame<S>;
export function file<Spec extends SchemaSpec>(
  path: string,
  options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Frame<SchemaOfSpec<Spec>>;
export function file<Spec extends SchemaSpec>(
  path: string,
  options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export function file(
  path: string,
  options: FileSourceOptions<undefined> & { readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export function file<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  path: string,
  options?: FileSourceOptions<undefined>,
): Promise<Frame<S>>;
export function file<Spec extends SchemaSpec>(
  conn: AnyConnection,
  path: string,
  options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function file<Spec extends SchemaSpec>(
  conn: AnyConnection,
  path: string,
  options: FileSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export function file(
  connOrPath: AnyConnection | string,
  pathOrOptions?: string | FileSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: FileSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrPath)) {
    return openBuilt(connOrPath, () => {
      const opts = optionalOptionsObject<FileSourceOptions<SchemaSpec | undefined>>(maybeOptions, "file", FILE_OPT_KEYS);
      return { source: fileExpr(pathOrOptions as string, opts), opts };
    });
  }
  const opts = optionalOptionsObject<FileSourceOptions<SchemaSpec | undefined>>(pathOrOptions, "file", FILE_OPT_KEYS);
  return frameFromSource(fileExpr(connOrPath, opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (pure L10) or open a connected `Frame` (async)
 * over an HTTP/HTTPS file URL.
 */
export function url<S extends Schema = DynamicSchema>(
  targetUrl: string,
  options?: UrlSourceOptions<undefined> & { readonly includeVirtualColumns?: false },
): Frame<S>;
export function url<Spec extends SchemaSpec>(
  targetUrl: string,
  options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Frame<SchemaOfSpec<Spec>>;
export function url<Spec extends SchemaSpec>(
  targetUrl: string,
  options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export function url(
  targetUrl: string,
  options: UrlSourceOptions<undefined> & { readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export function url<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  targetUrl: string,
  options?: UrlSourceOptions<undefined>,
): Promise<Frame<S>>;
export function url<Spec extends SchemaSpec>(
  conn: AnyConnection,
  targetUrl: string,
  options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function url<Spec extends SchemaSpec>(
  conn: AnyConnection,
  targetUrl: string,
  options: UrlSourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export function url(
  connOrUrl: AnyConnection | string,
  urlOrOptions?: string | UrlSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: UrlSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrUrl)) {
    return openBuilt(connOrUrl, () => {
      const opts = optionalOptionsObject<UrlSourceOptions<SchemaSpec | undefined>>(maybeOptions, "url", URL_OPT_KEYS);
      return { source: urlExpr(urlOrOptions as string, opts), opts };
    });
  }
  const opts = optionalOptionsObject<UrlSourceOptions<SchemaSpec | undefined>>(urlOrOptions, "url", URL_OPT_KEYS);
  return frameFromSource(urlExpr(connOrUrl, opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (1-arg or `(url, opts?)`, pure L10) or open a connected `Frame` (async)
 * over Amazon S3 or any S3-compatible object storage via ClickHouse `s3()`.
 */
export function s3<S extends Schema = DynamicSchema>(
  options: S3SourceOptions<undefined> & { readonly includeVirtualColumns?: false },
): Frame<S>;
export function s3<Spec extends SchemaSpec>(
  options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Frame<SchemaOfSpec<Spec>>;
export function s3<Spec extends SchemaSpec>(
  options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export function s3(
  options: S3SourceOptions<undefined> & { readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export function s3<S extends Schema = DynamicSchema>(
  url: string,
  options?: Omit<S3SourceOptions<undefined>, "url"> & { readonly includeVirtualColumns?: false },
): Frame<S>;
export function s3<Spec extends SchemaSpec>(
  url: string,
  options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Frame<SchemaOfSpec<Spec>>;
export function s3<Spec extends SchemaSpec>(
  url: string,
  options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export function s3(
  url: string,
  options: Omit<S3SourceOptions<undefined>, "url"> & { readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export function s3<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: S3SourceOptions<undefined>,
): Promise<Frame<S>>;
export function s3<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function s3<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: S3SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export function s3<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  url: string,
  options?: Omit<S3SourceOptions<undefined>, "url">,
): Promise<Frame<S>>;
export function s3<Spec extends SchemaSpec>(
  conn: AnyConnection,
  url: string,
  options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function s3<Spec extends SchemaSpec>(
  conn: AnyConnection,
  url: string,
  options: Omit<S3SourceOptions<Spec>, "url"> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export function s3(
  connOrUrlOrOptions: AnyConnection | string | S3SourceOptions<SchemaSpec | undefined>,
  urlOrOptions?: string | S3SourceOptions<SchemaSpec | undefined>,
  maybeOptions?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">,
): unknown {
  if (isConnection(connOrUrlOrOptions)) {
    return openBuilt(connOrUrlOrOptions, () => {
      const opts =
        typeof urlOrOptions === "string"
          ? mergeS3UrlOption(urlOrOptions, maybeOptions)
          : isPlainObject(urlOrOptions)
            ? (given(urlOrOptions, "s3", ...S3_OPT_KEYS), urlOrOptions as unknown as S3SourceOptions<SchemaSpec | undefined>)
            : fail("E-TYPE", "s3() requires a URL string or a plain options object.");
      return { source: s3Expr(opts), opts };
    });
  }
  const opts =
    typeof connOrUrlOrOptions === "string"
      ? mergeS3UrlOption(connOrUrlOrOptions, urlOrOptions as Omit<S3SourceOptions<SchemaSpec | undefined>, "url"> | undefined)
      : isPlainObject(connOrUrlOrOptions)
        ? (given(connOrUrlOrOptions, "s3", ...S3_OPT_KEYS), connOrUrlOrOptions as unknown as S3SourceOptions<SchemaSpec | undefined>)
        : fail("E-TYPE", "s3() requires a URL string or a plain options object.");
  return frameFromSource(s3Expr(opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (1-arg, pure L10) or open a connected `Frame` (2-arg async)
 * over Cloudflare R2 objects (compiles to the same ClickHouse `s3()` primitive).
 */
export function r2<S extends Schema = DynamicSchema>(
  options: R2SourceOptions<undefined> & { readonly includeVirtualColumns?: false },
): Frame<S>;
export function r2<Spec extends SchemaSpec>(
  options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Frame<SchemaOfSpec<Spec>>;
export function r2<Spec extends SchemaSpec>(
  options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>;
export function r2(
  options: R2SourceOptions<undefined> & { readonly includeVirtualColumns: true },
): Frame<SchemaOfSpec<S3VirtualColumnsSpec>>;
export function r2<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: R2SourceOptions<undefined>,
): Promise<Frame<S>>;
export function r2<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns?: false },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function r2<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: R2SourceOptions<Spec> & { readonly columns: Spec; readonly includeVirtualColumns: true },
): Promise<Frame<SchemaOfSpec<Spec & S3VirtualColumnsSpec>>>;
export function r2(
  connOrOptions: AnyConnection | R2SourceOptions<SchemaSpec | undefined>,
  maybeOptions?: R2SourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBuilt(connOrOptions, () => {
      const opts = requireOptionsObject<R2SourceOptions<SchemaSpec | undefined>>(maybeOptions, "r2", R2_OPT_KEYS);
      return { source: r2Expr(opts), opts };
    });
  }
  const opts = requireOptionsObject<R2SourceOptions<SchemaSpec | undefined>>(connOrOptions, "r2", R2_OPT_KEYS);
  return frameFromSource(r2Expr(opts), extractFrameOpts(opts) as never);
}

function buildS3TablesFrameOffline(options: S3TablesOptions<SchemaSpec | undefined>, fnName: string): unknown {
  const opts = requireOptionsObject<S3TablesOptions<SchemaSpec | undefined>>(options, fnName, S3_TABLES_OPT_KEYS);
  checkOptionalBoolean(opts.enableTableNamespaces, fnName, "enableTableNamespaces");
  const database = checkCleanText(opts.database, "database");
  const namespace = checkCleanText(opts.namespace, "namespace");
  const table = checkCleanText(opts.table, "table");
  const settings = buildIcebergSettings(opts, fnName, false);
  const useIcebergPruning = settings.some(([k, v]) => k === "use_iceberg_partition_pruning" && v === "1");
  if (opts.columns !== undefined) {
    colsFromSchemaSpec(opts.columns);
  }
  if (opts.enableTableNamespaces) {
    const threePart = `${quote(database)}.${quote(namespace)}.${quote(table)}`;
    const raw = rawFrom([`SELECT * FROM ${threePart}`]);
    const node = Object.freeze({
      kind: "rawQuery" as const,
      parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${threePart}`]),
    });
    registerSafeSourceNode(node);
    if (settings.length > 0) registerSourceSettings(node, settings);
    if (useIcebergPruning) registerSourceMeta(node, { kind: "icebergS3", useIcebergPruning: true });
    const cols: Col[] = opts.columns ? colsFromSchemaSpec(opts.columns) : [];
    return sourceFrame(node, cols, new Map());
  }
  const dottedTable = `${namespace}.${table}`;
  const frame = tableRef(database, dottedTable, opts.columns as Record<string, TypeSpecImpl> | undefined);
  if (settings.length > 0) registerSourceSettings(frame.node, settings);
  if (useIcebergPruning) registerSourceMeta(frame.node, { kind: "icebergS3", useIcebergPruning: true });
  return frame;
}

async function openS3TablesFrame(
  conn: AnyConnection,
  options: S3TablesOptions<SchemaSpec | undefined>,
  fnName: string,
): Promise<unknown> {
  const liveConn = requireConnection(conn, fnName);
  const opts = requireOptionsObject<S3TablesOptions<SchemaSpec | undefined>>(options, fnName, S3_TABLES_OPT_KEYS);
  checkOptionalBoolean(opts.enableTableNamespaces, fnName, "enableTableNamespaces");
  const database = checkCleanText(opts.database, "database");
  const namespace = checkCleanText(opts.namespace, "namespace");
  const table = checkCleanText(opts.table, "table");
  const settings = buildIcebergSettings(opts, fnName, false);
  const useIcebergPruning = settings.some(([k, v]) => k === "use_iceberg_partition_pruning" && v === "1");
  if (opts.columns !== undefined) {
    const offline = buildS3TablesFrameOffline(opts, fnName);
    return liveConn.attach(offline as unknown as Frame<DynamicSchema>);
  }
  const dottedTable = `${namespace}.${table}`;
  const tableSql = opts.enableTableNamespaces
    ? `${quote(database)}.${quote(namespace)}.${quote(table)}`
    : `${quote(database)}.${quote(dottedTable)}`;
  const raw = rawFrom([`SELECT * FROM ${tableSql}`]);
  const schemaExecOpts: Record<string, unknown> = {
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(settings.length > 0 ? { settings: Object.fromEntries(settings) } : {}),
  };
  const discovered = (
    await liveConn.query(raw as never).schema(Object.keys(schemaExecOpts).length > 0 ? (schemaExecOpts as never) : undefined)
  ).map((col) => Object.freeze({ name: col.name, rt: rtFromResultCol(col) }));
  if (opts.enableTableNamespaces) {
    const node = Object.freeze({
      kind: "rawQuery" as const,
      parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${tableSql}`]),
    });
    registerSafeSourceNode(node);
    if (settings.length > 0) registerSourceSettings(node, settings);
    if (useIcebergPruning) registerSourceMeta(node, { kind: "icebergS3", useIcebergPruning: true });
    return liveConn.attach(sourceFrame(node, discovered, new Map()) as unknown as Frame<DynamicSchema>);
  }
  // Validate identifiers identically to tableRef() before constructing the scan node.
  tableRef(database, dottedTable);
  const scanNode = Object.freeze({ kind: "scan" as const, database, table: dottedTable, final: false });
  if (settings.length > 0) registerSourceSettings(scanNode, settings);
  if (useIcebergPruning) registerSourceMeta(scanNode, { kind: "icebergS3", useIcebergPruning: true });
  return liveConn.attach(sourceFrame(scanNode, discovered, new Map()) as unknown as Frame<DynamicSchema>);
}

/**
 * Build a pure offline typed `Frame` (1-arg, L10) or open a connected `Frame` (2-arg async)
 * referencing a Parquet table on Amazon S3 Tables mounted via `ENGINE = DataLakeCatalog(...)`
 * (`catalog_type = 's3tables'`).
 *
 * By default emits a two-part identifier `` `database`.`namespace.table` `` (preserving the dot
 * inside the backtick-quoted table identifier). Set `enableTableNamespaces: true` to emit three parts.
 */
export function s3Tables<S extends Schema = DynamicSchema>(
  options: S3TablesOptions<undefined>,
): Frame<S>;
export function s3Tables<Spec extends SchemaSpec>(
  options: S3TablesOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function s3Tables<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: S3TablesOptions<undefined>,
): Promise<Frame<S>>;
export function s3Tables<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: S3TablesOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function s3Tables(
  connOrOptions: AnyConnection | S3TablesOptions<SchemaSpec | undefined>,
  maybeOptions?: S3TablesOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openS3TablesFrame(connOrOptions, maybeOptions!, "s3Tables");
  }
  return buildS3TablesFrameOffline(connOrOptions, "s3Tables");
}

/**
 * Generalized catalog table reference (1-arg offline pure L10 or 2-arg connected async) for AWS Glue,
 * Iceberg REST (Polaris, Lakekeeper, Nessie), and Cloudflare R2 Data Catalog (`ENGINE = DataLakeCatalog(...)`),
 * reusing `s3Tables()` quoting rules.
 */
export function catalogTable<S extends Schema = DynamicSchema>(
  options: CatalogTableOptions<undefined>,
): Frame<S>;
export function catalogTable<Spec extends SchemaSpec>(
  options: CatalogTableOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function catalogTable<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: CatalogTableOptions<undefined>,
): Promise<Frame<S>>;
export function catalogTable<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: CatalogTableOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function catalogTable(
  connOrOptions: AnyConnection | CatalogTableOptions<SchemaSpec | undefined>,
  maybeOptions?: CatalogTableOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openS3TablesFrame(connOrOptions, maybeOptions!, "catalogTable");
  }
  return buildS3TablesFrameOffline(connOrOptions, "catalogTable");
}

/**
 * Build an offline typed `Frame` (1-arg, pure L10) or open a connected `Frame` (2-arg async)
 * over a direct Apache Iceberg table on S3 via ClickHouse `icebergS3()`.
 */
export function icebergS3<S extends Schema = DynamicSchema>(
  options: IcebergS3SourceOptions<undefined>,
): Frame<S>;
export function icebergS3<Spec extends SchemaSpec>(
  options: IcebergS3SourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function icebergS3<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: IcebergS3SourceOptions<undefined>,
): Promise<Frame<S>>;
export function icebergS3<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: IcebergS3SourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function icebergS3(
  connOrOptions: AnyConnection | IcebergS3SourceOptions<SchemaSpec | undefined>,
  maybeOptions?: IcebergS3SourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBuilt(connOrOptions, () => {
      const opts = requireOptionsObject<IcebergS3SourceOptions<SchemaSpec | undefined>>(maybeOptions, "icebergS3", ICEBERG_S3_OPT_KEYS);
      return { source: icebergS3Expr(opts), opts };
    });
  }
  const opts = requireOptionsObject<IcebergS3SourceOptions<SchemaSpec | undefined>>(connOrOptions, "icebergS3", ICEBERG_S3_OPT_KEYS);
  return frameFromSource(icebergS3Expr(opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (pure L10) or open a connected `Frame` (async)
 * over a local SQLite table via ClickHouse `sqlite()`.
 */
export function sqlite<S extends Schema = DynamicSchema>(
  path: string,
  table: string,
  options?: SqliteSourceOptions<undefined>,
): Frame<S>;
export function sqlite<Spec extends SchemaSpec>(
  path: string,
  table: string,
  options: SqliteSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function sqlite<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  path: string,
  table: string,
  options?: SqliteSourceOptions<undefined>,
): Promise<Frame<S>>;
export function sqlite<Spec extends SchemaSpec>(
  conn: AnyConnection,
  path: string,
  table: string,
  options: SqliteSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function sqlite(
  connOrPath: AnyConnection | string,
  pathOrTable: string,
  tableOrOptions?: string | SqliteSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: SqliteSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrPath)) {
    return openBuilt(connOrPath, () => {
      const opts = optionalOptionsObject<SqliteSourceOptions<SchemaSpec | undefined>>(maybeOptions, "sqlite", SQLITE_OPT_KEYS);
      return { source: sqliteExpr(pathOrTable, tableOrOptions as string), opts };
    });
  }
  const opts = optionalOptionsObject<SqliteSourceOptions<SchemaSpec | undefined>>(tableOrOptions, "sqlite", SQLITE_OPT_KEYS);
  return frameFromSource(sqliteExpr(connOrPath, pathOrTable), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (1-arg, pure L10) or open a connected `Frame` (2-arg async)
 * over a federated PostgreSQL table via ClickHouse `postgresql()`.
 */
export function postgres<S extends Schema = DynamicSchema>(
  options: PostgresSourceOptions<undefined>,
): Frame<S>;
export function postgres<Spec extends SchemaSpec>(
  options: PostgresSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function postgres<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: PostgresSourceOptions<undefined>,
): Promise<Frame<S>>;
export function postgres<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: PostgresSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function postgres(
  connOrOptions: AnyConnection | PostgresSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: PostgresSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBuilt(connOrOptions, () => {
      const opts = requireOptionsObject<PostgresSourceOptions<SchemaSpec | undefined>>(maybeOptions, "postgres", POSTGRES_OPT_KEYS);
      return { source: postgresExpr(opts), opts };
    });
  }
  const opts = requireOptionsObject<PostgresSourceOptions<SchemaSpec | undefined>>(connOrOptions, "postgres", POSTGRES_OPT_KEYS);
  return frameFromSource(postgresExpr(opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (1-arg, pure L10) or open a connected `Frame` (2-arg async)
 * over a federated MySQL table via ClickHouse `mysql()`.
 */
export function mysql<S extends Schema = DynamicSchema>(
  options: MysqlSourceOptions<undefined>,
): Frame<S>;
export function mysql<Spec extends SchemaSpec>(
  options: MysqlSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function mysql<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: MysqlSourceOptions<undefined>,
): Promise<Frame<S>>;
export function mysql<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: MysqlSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function mysql(
  connOrOptions: AnyConnection | MysqlSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: MysqlSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBuilt(connOrOptions, () => {
      const opts = requireOptionsObject<MysqlSourceOptions<SchemaSpec | undefined>>(maybeOptions, "mysql", MYSQL_OPT_KEYS);
      return { source: mysqlExpr(opts), opts };
    });
  }
  const opts = requireOptionsObject<MysqlSourceOptions<SchemaSpec | undefined>>(connOrOptions, "mysql", MYSQL_OPT_KEYS);
  return frameFromSource(mysqlExpr(opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (1-arg, pure L10) or open a connected `Frame` (2-arg async)
 * over an Apache Iceberg table via ClickHouse `iceberg()`.
 */
export function iceberg<S extends Schema = DynamicSchema>(
  options: LakeSourceOptions<undefined>,
): Frame<S>;
export function iceberg<Spec extends SchemaSpec>(
  options: LakeSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function iceberg<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: LakeSourceOptions<undefined>,
): Promise<Frame<S>>;
export function iceberg<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: LakeSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function iceberg(
  connOrOptions: AnyConnection | LakeSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: LakeSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBuilt(connOrOptions, () => {
      const opts = requireOptionsObject<LakeSourceOptions<SchemaSpec | undefined>>(maybeOptions, "iceberg", LAKE_OPT_KEYS);
      return { source: icebergExpr(opts), opts };
    });
  }
  const opts = requireOptionsObject<LakeSourceOptions<SchemaSpec | undefined>>(connOrOptions, "iceberg", LAKE_OPT_KEYS);
  return frameFromSource(icebergExpr(opts), extractFrameOpts(opts) as never);
}

/**
 * Build an offline typed `Frame` (1-arg, pure L10) or open a connected `Frame` (2-arg async)
 * over a Delta Lake table via ClickHouse `deltaLake()`.
 */
export function deltaLake<S extends Schema = DynamicSchema>(
  options: LakeSourceOptions<undefined>,
): Frame<S>;
export function deltaLake<Spec extends SchemaSpec>(
  options: LakeSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function deltaLake<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: LakeSourceOptions<undefined>,
): Promise<Frame<S>>;
export function deltaLake<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: LakeSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function deltaLake(
  connOrOptions: AnyConnection | LakeSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: LakeSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBuilt(connOrOptions, () => {
      const opts = requireOptionsObject<LakeSourceOptions<SchemaSpec | undefined>>(maybeOptions, "deltaLake", LAKE_OPT_KEYS);
      return { source: deltaLakeExpr(opts), opts };
    });
  }
  const opts = requireOptionsObject<LakeSourceOptions<SchemaSpec | undefined>>(connOrOptions, "deltaLake", LAKE_OPT_KEYS);
  return frameFromSource(deltaLakeExpr(opts), extractFrameOpts(opts) as never);
}

/**
 * Introspect any external source into a valid `CatalogSnapshot`, ready to pass to `typesOf()`
 * (for `.d.ts` autocomplete generation) or `catalog()`.
 */
export async function snapshotFromSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: { readonly database?: string; readonly table: string; readonly pulledAt?: string; readonly signal?: AbortSignal },
): Promise<CatalogSnapshot> {
  const liveConn = requireConnection(conn, "snapshotFromSource");
  const desc = requireSourceDescriptor(source, "snapshotFromSource");
  const opts = requireOptionsObject<{
    readonly database?: string;
    readonly table: string;
    readonly pulledAt?: string;
    readonly signal?: AbortSignal;
  }>(options, "snapshotFromSource", SNAPSHOT_FROM_SOURCE_OPT_KEYS);
  const database = opts.database !== undefined ? checkCleanText(opts.database, "database") : "local";
  const table = checkCleanText(opts.table, "table name");
  const pulledAt = opts.pulledAt !== undefined ? checkCleanText(opts.pulledAt, "pulledAt") : undefined;
  const discovered = await describeSource(liveConn, desc, opts.signal);
  const columns: ColumnInfo[] = discovered.map((c, i) => {
    let bare: ChDtype = c.dtype;
    while (bare.kind === "nullable" || bare.kind === "lowCardinality") bare = bare.inner;
    return Object.freeze({
      name: c.name,
      position: i + 1,
      typeText: c.typeText as ColumnInfo["typeText"],
      dtype: c.dtype,
      keys: Object.freeze({ primary: false, sorting: false, partition: false, sampling: false }),
      domain: Object.freeze(
        bare.kind === "enum"
          ? { list: { standing: "closed" as const, sources: ["type" as const], values: bare.members.map(([label]) => ({ value: label })) } }
          : bare.kind === "bool"
            ? { list: { standing: "closed" as const, sources: ["type" as const], values: [{ value: "true" }, { value: "false" }] } }
            : {},
      ),
    });
  });
  const tableInfo: TableInfo = Object.freeze({
    database,
    table,
    engine: desc.kind === "file" ? `File(${desc.format ?? "auto"})` : desc.kind,
    sortingKey: Object.freeze([]),
    primaryKey: Object.freeze([]),
    columns: Object.freeze(columns),
    constraints: Object.freeze([]),
    roles: Object.freeze({ inferred: Object.freeze({}), annotated: Object.freeze({}) }),
    comment: desc.displaySql,
  });
  const tables = Object.freeze([tableInfo]);
  return Object.freeze({
    snapshotVersion: "0.5",
    catalogVersion: versionOf(tables),
    pulledAt: pulledAt ?? new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    serverVersion: liveConn.capabilities.serverVersion,
    tables,
    dictionaries: Object.freeze([]),
  });
}

// ---- Standard Schema v1 / JSON Schema / Zod / Valibot -> typed Frame (decision 0232) ----

export interface FromStandardSchemaOptions {
  /** Optional role annotations applied to the resulting `Frame` via `tableRef()`. */
  readonly roles?: Roles;
  /** Prefer `"output"` (default) or `"input"` schema when `~standard.jsonSchema` exposes both. */
  readonly io?: "input" | "output";
  /** Map nested objects with `properties` / `shape` / `entries` to `t.JSON` instead of `t.Tuple(...)`. */
  readonly objectsAsJson?: boolean;
}

function getZodDef(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const zodMeta = obj["_zod"];
  if (zodMeta && typeof zodMeta === "object" && typeof (zodMeta as Record<string, unknown>)["def"] === "object" && (zodMeta as Record<string, unknown>)["def"] !== null) {
    return (zodMeta as Record<string, unknown>)["def"] as Record<string, unknown>;
  }
  if (obj["_def"] && typeof obj["_def"] === "object") return obj["_def"] as Record<string, unknown>;
  if (obj["def"] && typeof obj["def"] === "object") return obj["def"] as Record<string, unknown>;
  return undefined;
}

function readZodShape(raw: Record<string, unknown>, def: Record<string, unknown>): Record<string, unknown> | undefined {
  const shapeVal = def["shape"] ?? raw["shape"];
  if (typeof shapeVal === "function") {
    const res = (shapeVal as () => unknown)();
    return res && typeof res === "object" && !Array.isArray(res) ? (res as Record<string, unknown>) : undefined;
  }
  return shapeVal && typeof shapeVal === "object" && !Array.isArray(shapeVal) ? (shapeVal as Record<string, unknown>) : undefined;
}

function convertZodOrValibotField(raw: unknown, objectsAsJson: boolean): { readonly spec: TypeSpecImpl; readonly nullable: boolean } {
  if (!raw || typeof raw !== "object") return { spec: t.JSON, nullable: false };
  const obj = raw as Record<string, unknown>;
  const def = getZodDef(obj);
  const tag = String(def?.["typeName"] ?? def?.["type"] ?? obj["type"] ?? "");
  let isNullable = false;

  switch (tag) {
    case "ZodOptional":
    case "optional":
    case "ZodDefault":
    case "default":
    case "ZodPrefault":
    case "prefault":
    case "ZodNullable":
    case "nullable":
    case "nullish": {
      const innerRaw = def?.["innerType"] ?? obj["wrapped"];
      const inner = convertZodOrValibotField(innerRaw, objectsAsJson);
      return { spec: inner.spec, nullable: true };
    }
    case "ZodReadonly":
    case "readonly":
    case "non_optional":
    case "non_nullable": {
      const innerRaw = def?.["innerType"] ?? obj["wrapped"];
      return convertZodOrValibotField(innerRaw, objectsAsJson);
    }
    case "ZodEffects":
    case "ZodPipe":
    case "pipe":
    case "transform": {
      const innerRaw = def?.["schema"] ?? def?.["in"] ?? (Array.isArray(obj["pipe"]) ? obj["pipe"][0] : undefined);
      const inner = convertZodOrValibotField(innerRaw, objectsAsJson);
      const pipeItems = Array.isArray(obj["pipe"]) ? (obj["pipe"] as unknown[]) : [];
      if (pipeItems.length > 1 && inner.spec === t.String) {
        const actions = pipeItems.slice(1).map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>)["type"] ?? "") : ""));
        if (actions.includes("uuid")) return { spec: t.UUID, nullable: inner.nullable };
        if (actions.includes("iso_date")) return { spec: t.Date32, nullable: inner.nullable };
        if (actions.includes("iso_date_time") || actions.includes("iso_timestamp")) return { spec: t.DateTime64(3, "UTC"), nullable: inner.nullable };
      }
      if (pipeItems.length > 1 && inner.spec === t.Float64) {
        const actions = pipeItems.slice(1).map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>)["type"] ?? "") : ""));
        if (actions.includes("integer")) return { spec: t.Int64, nullable: inner.nullable };
      }
      return inner;
    }
    case "ZodString":
    case "string": {
      const format = String(obj["format"] ?? def?.["format"] ?? "");
      const checks = Array.isArray(def?.["checks"]) ? (def!["checks"] as unknown[]) : [];
      const checkKinds = checks.map((c) => {
        if (!c || typeof c !== "object") return "";
        const rec = c as Record<string, unknown>;
        return String(rec["kind"] ?? (rec["_zod"] && typeof rec["_zod"] === "object" ? ((rec["_zod"] as Record<string, unknown>)["def"] as Record<string, unknown> | undefined)?.["check"] ?? ((rec["_zod"] as Record<string, unknown>)["def"] as Record<string, unknown> | undefined)?.["format"] : "") ?? "");
      });
      if (format === "uuid" || checkKinds.includes("uuid")) return { spec: t.UUID, nullable: false };
      if (format === "date" || checkKinds.includes("date")) return { spec: t.Date32, nullable: false };
      if (format === "datetime" || checkKinds.includes("datetime")) return { spec: t.DateTime64(3, "UTC"), nullable: false };
      return { spec: t.String, nullable: false };
    }
    case "ZodNumber":
    case "number": {
      const checks = Array.isArray(def?.["checks"]) ? (def!["checks"] as unknown[]) : [];
      const isInt = Boolean(obj["isInt"]) || checks.some((c) => {
        if (!c || typeof c !== "object") return false;
        const rec = c as Record<string, unknown>;
        const zodDef = rec["_zod"] && typeof rec["_zod"] === "object" ? (rec["_zod"] as Record<string, unknown>)["def"] as Record<string, unknown> | undefined : undefined;
        return rec["kind"] === "int" || zodDef?.["format"] === "safeint" || zodDef?.["format"] === "int32" || zodDef?.["format"] === "int64";
      });
      return { spec: isInt ? t.Int64 : t.Float64, nullable: false };
    }
    case "ZodBigInt":
    case "bigint":
      return { spec: t.Int64, nullable: false };
    case "ZodBoolean":
    case "boolean":
      return { spec: t.Bool, nullable: false };
    case "ZodDate":
    case "date":
      return { spec: t.DateTime64(3, "UTC"), nullable: false };
    case "ZodEnum":
    case "enum":
    case "picklist": {
      const vals = def?.["values"] ?? obj["options"] ?? obj["values"];
      if (Array.isArray(vals) && vals.every((v) => typeof v === "string")) {
        return { spec: enumSpecFromStrings(vals as string[]), nullable: false };
      }
      const entries = def?.["entries"] ?? obj["enum"];
      if (entries && typeof entries === "object" && !Array.isArray(entries)) {
        const valsList = Object.values(entries as Record<string, unknown>);
        if (valsList.length && valsList.every((v) => typeof v === "string")) {
          return { spec: enumSpecFromStrings(valsList as string[]), nullable: false };
        }
        if (valsList.length && valsList.every((v) => typeof v === "number" && Number.isInteger(v))) {
          return { spec: t.Int64, nullable: false };
        }
      }
      return { spec: t.String, nullable: false };
    }
    case "ZodNativeEnum": {
      const values = def?.["values"];
      if (values && typeof values === "object" && !Array.isArray(values)) {
        const all = Object.values(values as Record<string, unknown>);
        if (all.length && all.every((v) => typeof v === "string")) return { spec: enumSpecFromStrings(all as string[]), nullable: false };
        if (all.length && all.some((v) => typeof v === "number")) return { spec: t.Int64, nullable: false };
      }
      return { spec: t.String, nullable: false };
    }
    case "ZodLiteral":
    case "literal": {
      const litVal = def?.["value"] ?? (Array.isArray(def?.["values"]) ? def!["values"][0] : undefined) ?? obj["literal"];
      return literalSpecOf(litVal);
    }
    case "ZodArray":
    case "array": {
      const elemRaw = def?.["type"] !== "array" && def?.["type"] !== undefined
        ? def["type"]
        : def?.["element"] ?? obj["item"] ?? obj["element"];
      const elem = convertZodOrValibotField(elemRaw, objectsAsJson);
      const elemSpec = elem.nullable ? wrapNullableSpec(elem.spec) : elem.spec;
      return { spec: t.Array(elemSpec as never), nullable: false };
    }
    case "ZodRecord":
    case "record": {
      const valRaw = def?.["valueType"] ?? obj["value"];
      const val = convertZodOrValibotField(valRaw, objectsAsJson);
      const valSpec = val.nullable ? wrapNullableSpec(val.spec) : val.spec;
      return { spec: t.Map(t.String, valSpec as never), nullable: false };
    }
    case "ZodObject":
    case "object": {
      const shapeMap = def ? readZodShape(obj, def) : (obj["entries"] && typeof obj["entries"] === "object" && !Array.isArray(obj["entries"]) ? (obj["entries"] as Record<string, unknown>) : undefined);
      if (shapeMap && Object.keys(shapeMap).length > 0) {
        const fields = Object.entries(shapeMap).map(([k, v]) => {
          const inner = convertZodOrValibotField(v, objectsAsJson);
          return [k, inner.nullable ? wrapNullableSpec(inner.spec) : inner.spec] as const;
        });
        return { spec: tupleOrJsonObject(fields, objectsAsJson, isNullable), nullable: false };
      }
      return { spec: t.JSON, nullable: false };
    }
    default:
      isNullable = false;
      return { spec: t.JSON, nullable: isNullable };
  }
}

/**
 * Convert a Standard JSON Schema v1 (`~standard.jsonSchema`), plain JSON Schema object,
 * Zod v3/v4 object schema, or Valibot object schema into a typed offline `Frame` via `tableRef()`.
 * Zero runtime dependencies; pure and synchronous (L10, decision 0232).
 */
export function fromStandardSchema<S extends Schema = DynamicSchema>(
  database: string,
  name: string,
  schema: unknown,
  options: FromStandardSchemaOptions = {},
): Frame<S> {
  const dbName = checkCleanText(database, "database");
  const tableName = checkCleanText(name, "table name");
  const opts = optionalOptionsObject<FromStandardSchemaOptions>(options, "fromStandardSchema", FROM_STANDARD_SCHEMA_OPT_KEYS);
  const ioPref = opts.io ?? "output";
  if (ioPref !== "input" && ioPref !== "output") {
    fail("E-TYPE", `fromStandardSchema() \`io\` must be "input" or "output", got ${JSON.stringify(ioPref)}.`);
  }
  const objectsAsJson = checkOptionalBoolean(opts.objectsAsJson, "fromStandardSchema", "objectsAsJson") ?? false;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    fail("E-TYPE", "fromStandardSchema() requires a schema object (Standard Schema v1 with jsonSchema, JSON Schema, Zod, or Valibot object schema).");
  }
  const obj = schema as Record<string, unknown>;
  const cols: Record<string, TypeSpecImpl> = Object.create(null) as Record<string, TypeSpecImpl>;

  // 1. Standard JSON Schema v1 (`~standard.jsonSchema`).
  const stdJsonSchema = tryStandardJsonSchema(obj, ioPref);
  const jsonSchema =
    stdJsonSchema ??
    ((obj["type"] === "object" && obj["properties"] && typeof obj["properties"] === "object" && !Array.isArray(obj["properties"])) ||
    (obj["properties"] && typeof obj["properties"] === "object" && !Array.isArray(obj["properties"])) ||
    typeof obj["$ref"] === "string" ||
    Array.isArray(obj["allOf"])
      ? obj
      : undefined);

  if (jsonSchema) {
    const extracted = extractObjectProperties(jsonSchema, jsonSchema, new Set());
    if (!extracted || Object.keys(extracted.props).length === 0) {
      fail("E-TYPE", "fromStandardSchema() object JSON Schema must define a non-empty `properties` map.");
    }
    for (const [k, v] of Object.entries(extracted.props)) {
      const inner = convertJsonSchemaField(v, objectsAsJson, jsonSchema);
      cols[k] = extracted.required.has(k) ? inner : wrapNullableSpec(inner);
    }
  } else {
    // 2. Zod v3/v4 object schema or Valibot object schema (no runtime dependency).
    const def = getZodDef(obj);
    const zodTag = String(def?.["typeName"] ?? def?.["type"] ?? "");
    const zodShape = (zodTag === "ZodObject" || zodTag === "object") && def ? readZodShape(obj, def) : undefined;
    const valibotEntries =
      obj["type"] === "object" && obj["entries"] && typeof obj["entries"] === "object" && !Array.isArray(obj["entries"])
        ? (obj["entries"] as Record<string, unknown>)
        : undefined;
    const fields = zodShape ?? valibotEntries;
    if (!fields || Object.keys(fields).length === 0) {
      fail(
        "E-TYPE",
        "fromStandardSchema() could not introspect object fields from the supplied schema.",
        {
          suggestion:
            "Provide a schema with ~standard.jsonSchema (Standard JSON Schema v1), a plain JSON Schema object with properties, or a Zod/Valibot object schema with shape/entries.",
        },
      );
    }
    for (const [k, v] of Object.entries(fields)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        fail("E-NAME", `fromStandardSchema() forbids column name ${JSON.stringify(k)}.`);
      }
      const converted = convertZodOrValibotField(v, objectsAsJson);
      cols[k] = converted.nullable ? wrapNullableSpec(converted.spec) : converted.spec;
    }
  }

  return tableRef(
    dbName,
    tableName,
    cols as never,
    opts.roles ? ({ roles: opts.roles } as never) : undefined,
  ) as unknown as Frame<S>;
}

// ---- Cloudflare Basin Catalog & Serverless Iceberg REST Pull (ADR 0246) -----

export interface BasinCatalogOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** Cloudflare account ID (forms `https://catalog.cloudflarestorage.com/<accountId>/<bucket>`). */
  readonly accountId: string;
  /** R2 bucket name registered with Cloudflare Basin Catalog (formerly R2 Data Catalog). */
  readonly bucket: string;
  /** Iceberg namespace within the catalog. */
  readonly namespace: string;
  /** Table name within the namespace. */
  readonly table: string;
  /** Optional mounted ClickHouse `DataLakeCatalog` database name (defaults to sanitized `bucket`). */
  readonly database?: string;
  /** Emit three-part `` `database`.`namespace`.`table` `` when `enable_table_namespaces = 1`. */
  readonly enableTableNamespaces?: boolean;
  /** Enable ClickHouse Iceberg partition pruning (`SETTINGS use_iceberg_partition_pruning = 1`). */
  readonly partitionPruning?: boolean;
  /** Time-travel to a pinned Iceberg snapshot ID or timestamp (`SETTINGS iceberg_snapshot_id` / `iceberg_timestamp_ms`). */
  readonly timeTravel?: IcebergTimeTravel;
}

export interface BasinCatalogDDLOptions {
  /** ClickHouse database name to create. */
  readonly database: string;
  /** Cloudflare account ID. */
  readonly accountId: string;
  /** R2 bucket name registered with Cloudflare Basin Catalog. */
  readonly bucket: string;
  /** ClickHouse named collection holding the REST token (recommended over inline secrets). */
  readonly namedCollection?: string;
  /** Optional inline catalog bearer token (triggers redaction advisory; prefer `namedCollection`). */
  readonly token?: string;
  /** Optional custom warehouse identifier (defaults to `<accountId>_<bucket>`). */
  readonly warehouse?: string;
}

/** Build the canonical Cloudflare Basin Catalog (formerly R2 Data Catalog) Iceberg REST endpoint URL. */
export function basinCatalogEndpoint(accountId: string, bucket: string): string {
  const cleanAccount = checkCleanText(accountId, "accountId");
  if (!SAFE_R2_ACCOUNT.test(cleanAccount)) {
    fail("E-NAME", `Invalid Cloudflare Basin accountId ${JSON.stringify(cleanAccount)}.`);
  }
  const cleanBucket = checkCleanText(bucket, "bucket");
  if (!SAFE_BUCKET.test(cleanBucket)) {
    fail("E-NAME", `Invalid Cloudflare Basin bucket ${JSON.stringify(cleanBucket)}.`);
  }
  return `https://catalog.cloudflarestorage.com/${cleanAccount}/${cleanBucket}`;
}

/**
 * Generate ClickHouse `CREATE DATABASE ... ENGINE = DataLakeCatalog(...)` DDL for
 * Cloudflare Basin Catalog (formerly R2 Data Catalog).
 */
export function basinCatalogDDL(options: BasinCatalogDDLOptions): string {
  const opts = requireOptionsObject<BasinCatalogDDLOptions>(options, "basinCatalogDDL", BASIN_DDL_OPT_KEYS);
  const db = quote(checkCleanText(opts.database, "database"));
  const endpoint = basinCatalogEndpoint(opts.accountId, opts.bucket);
  const warehouse = opts.warehouse !== undefined ? checkCleanText(opts.warehouse, "warehouse") : `${opts.accountId}_${opts.bucket}`;
  const args = [sqlQuote(endpoint, "basin endpoint")];
  if (opts.namedCollection !== undefined && opts.token !== undefined) {
    fail("E-TYPE", "basinCatalogDDL() cannot combine `namedCollection` and inline `token`.");
  }
  if (opts.namedCollection !== undefined) {
    return [
      `CREATE DATABASE ${db}`,
      `ENGINE = DataLakeCatalog(${args[0]}, ${safeIdent(opts.namedCollection, "namedCollection")})`,
      "SETTINGS",
      "    catalog_type = 'rest',",
      `    warehouse = ${sqlQuote(warehouse, "warehouse")};`,
    ].join("\n");
  }
  const settingsLines = [
    "    catalog_type = 'rest',",
    `    warehouse = ${sqlQuote(warehouse, "warehouse")}`,
  ];
  if (opts.token !== undefined) {
    const cleanToken = checkCleanText(opts.token, "token");
    settingsLines[settingsLines.length - 1] += ",";
    settingsLines.push(`    auth_header = ${sqlQuote(`Authorization: Bearer ${cleanToken}`, "token")}`);
  }
  settingsLines[settingsLines.length - 1] += ";";
  return [
    `CREATE DATABASE ${db}`,
    `ENGINE = DataLakeCatalog(${args[0]})`,
    "SETTINGS",
    ...settingsLines,
  ].join("\n");
}

function defaultBasinDbName(bucket: string): string {
  const clean = bucket.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "basin";
  return /^[A-Za-z_]/.test(clean) ? clean : `b_${clean}`;
}

function buildBasinCatalogOpts(
  raw: unknown,
): CatalogTableOptions<SchemaSpec | undefined> {
  const rawOpts = requireOptionsObject<BasinCatalogOptions<SchemaSpec | undefined>>(
    raw,
    "basin",
    BASIN_OPT_KEYS,
  );
  // Validate Cloudflare accountId + bucket eagerly (L8).
  basinCatalogEndpoint(rawOpts.accountId, rawOpts.bucket);
  return {
    database: rawOpts.database ?? defaultBasinDbName(rawOpts.bucket),
    namespace: rawOpts.namespace,
    table: rawOpts.table,
    ...(rawOpts.enableTableNamespaces !== undefined ? { enableTableNamespaces: rawOpts.enableTableNamespaces } : {}),
    ...(rawOpts.partitionPruning !== undefined ? { partitionPruning: rawOpts.partitionPruning } : {}),
    ...(rawOpts.timeTravel !== undefined ? { timeTravel: rawOpts.timeTravel } : {}),
    ...(rawOpts.columns !== undefined ? { columns: rawOpts.columns } : {}),
    ...(rawOpts.signal !== undefined ? { signal: rawOpts.signal } : {}),
  };
}

async function openBasinFrame(
  conn: AnyConnection,
  rawOptions: unknown,
): Promise<unknown> {
  const catalogOpts = buildBasinCatalogOpts(rawOptions);
  return openS3TablesFrame(conn, catalogOpts, "basin");
}

/**
 * Reference a table inside Cloudflare Basin Catalog (formerly R2 Data Catalog) mounted via
 * ClickHouse `DataLakeCatalog`. Validates `accountId` and `bucket` with L8 rules; pure L10 offline
 * with 1 argument or async connected with `(conn, options)`.
 */
export function basin<S extends Schema = DynamicSchema>(
  options: BasinCatalogOptions<undefined>,
): Frame<S>;
export function basin<Spec extends SchemaSpec>(
  options: BasinCatalogOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function basin<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: BasinCatalogOptions<undefined>,
): Promise<Frame<S>>;
export function basin<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: BasinCatalogOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function basin(
  connOrOptions: AnyConnection | BasinCatalogOptions<SchemaSpec | undefined>,
  maybeOptions?: BasinCatalogOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrOptions)) {
    return openBasinFrame(connOrOptions, maybeOptions);
  }
  return buildS3TablesFrameOffline(buildBasinCatalogOpts(connOrOptions), "basin");
}

// ---- Serverless Apache Iceberg REST Catalog pull ----------------------------

export interface PullIcebergRestOptions {
  /** Base URL of the Apache Iceberg REST catalog (e.g. `https://catalog.cloudflarestorage.com/<acc>/<bucket>`). */
  readonly url: string;
  /** Optional warehouse parameter passed to `/v1/config?warehouse=...`. */
  readonly warehouse?: string;
  /** Optional route prefix overriding `/v1/config` `defaults.prefix` / `overrides.prefix`. */
  readonly prefix?: string;
  /** Optional namespace allowlist (supports dot-separated multi-level names like `"prod.finance"`). */
  readonly namespaces?: readonly string[];
  /** Optional override for `TableInfo.database` (defaults to namespace joined with `"_"`). */
  readonly database?: string;
  /** Authentication configuration (`bearer`, `oauth2`, `sigv4`, or `none`). */
  readonly auth?: IcebergRestAuth;
  /** Convenience shorthand for `{ kind: "bearer", token }`. */
  readonly token?: string;
  /** Optional extra HTTP headers. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Custom `fetch` implementation for testing or custom transports. */
  readonly fetch?: typeof globalThis.fetch;
  /** Optional AbortSignal. */
  readonly signal?: AbortSignal;
  /** Deterministic ISO-8601 `pulledAt` timestamp. */
  readonly pulledAt?: string;
  /** Optional deterministic timestamp override for AWS SigV4 signing. */
  readonly now?: Date;
}

/**
 * Pull a validated `CatalogSnapshot` (ready for `typesOf()` or `catalog()`) directly from any
 * Apache Iceberg REST Catalog (Polaris, Lakekeeper, Nessie, Cloudflare Basin, AWS S3 Tables REST)
 * with zero ClickHouse server or `chdb` required (ADR 0246, #749).
 *
 * Speaks the 4 standard Iceberg REST read endpoints:
 * - `GET /v1/config`
 * - `GET /v1/{prefix}/namespaces`
 * - `GET /v1/{prefix}/namespaces/{ns}/tables`
 * - `GET /v1/{prefix}/namespaces/{ns}/tables/{tbl}`
 */
export async function pullIcebergRestCatalog(options: PullIcebergRestOptions): Promise<CatalogSnapshot> {
  const opts = requireOptionsObject<PullIcebergRestOptions>(options, "pullIcebergRestCatalog", PULL_ICEBERG_REST_OPT_KEYS);
  const rawUrl = checkCleanText(opts.url, "url").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(rawUrl)) {
    fail("E-TYPE", `pullIcebergRestCatalog() requires an http:// or https:// URL, got ${JSON.stringify(rawUrl)}.`);
  }
  if (opts.auth !== undefined && opts.token !== undefined) {
    fail("E-TYPE", "pullIcebergRestCatalog() cannot combine `auth` and shorthand `token`.");
  }
  const auth: IcebergRestAuth = opts.auth ?? (opts.token ? { kind: "bearer", token: opts.token } : { kind: "none" });
  const fetchFn = opts.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    fail("E-CAPABILITY", "Global `fetch` is unavailable; pass `options.fetch` to pullIcebergRestCatalog().");
  }
  const signalOpt = opts.signal ? { signal: opts.signal } : {};
  const now = opts.now ?? new Date();

  let bearerToken: string | undefined = auth.kind === "bearer" ? auth.token : undefined;
  if (auth.kind === "oauth2") {
    bearerToken = await resolveOAuth2Token(auth, rawUrl, fetchFn, opts.signal);
  }

  const getJson = async (endpointUrl: string, allow404 = false, extraHeaders?: Readonly<Record<string, string>>): Promise<unknown> => {
    const headers = new Headers(opts.headers);
    headers.set("accept", "application/json");
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (!headers.has(k)) headers.set(k, v);
      }
    }
    if (bearerToken) headers.set("authorization", `Bearer ${bearerToken}`);
    if (auth.kind === "sigv4") {
      await signAwsSigV4("GET", endpointUrl, headers, "", auth, now);
    }
    const res = await fetchFn(endpointUrl, { method: "GET", headers, ...signalOpt });
    if (allow404 && (res.status === 404 || res.status === 405)) return undefined;
    if (!res.ok) {
      fail("E-NETWORK", `Iceberg REST request GET ${endpointUrl} failed with HTTP ${res.status}.`, {
        httpStatus: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    return res.json();
  };

  const paginateRest = async <T>(
    baseUrl: string,
    extract: (resp: Record<string, unknown>) => readonly T[] | undefined,
    allow404 = false,
  ): Promise<T[]> => {
    const out: T[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (;;) {
      const url = pageToken
        ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}pageToken=${encodeURIComponent(pageToken)}`
        : baseUrl;
      const resp = (await getJson(url, allow404)) as Record<string, unknown> | undefined;
      if (!resp || typeof resp !== "object") break;
      const batch = extract(resp);
      if (Array.isArray(batch)) out.push(...batch);
      const next = resp["next-page-token"];
      if (typeof next !== "string" || !next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    }
    return out;
  };

  // 1. GET /v1/config (discover optional prefix and S3 storage hints)
  const configUrl = opts.warehouse !== undefined
    ? `${rawUrl}/v1/config?warehouse=${encodeURIComponent(opts.warehouse)}`
    : `${rawUrl}/v1/config`;
  const configResp = (await getJson(configUrl, true)) as
    | { readonly defaults?: Readonly<Record<string, string>>; readonly overrides?: Readonly<Record<string, string>> }
    | undefined;
  const rawPrefix = opts.prefix ?? configResp?.overrides?.["prefix"] ?? configResp?.defaults?.["prefix"] ?? "";
  const cleanPrefix = encodeIcebergRestPrefix(rawPrefix);
  const apiBase = cleanPrefix ? `${rawUrl}/v1/${cleanPrefix}` : `${rawUrl}/v1`;

  // 2. GET /v1/{prefix}/namespaces (with next-page-token pagination & ?parent= nested discovery)
  const seenNs = new Set<string>();
  const allNamespaces: (readonly string[])[] = [];
  const addNs = (ns: readonly string[]): boolean => {
    if (!Array.isArray(ns) || ns.length === 0) return false;
    const key = ns.join("\x1f");
    if (seenNs.has(key)) return false;
    seenNs.add(key);
    allNamespaces.push(ns);
    return true;
  };
  const topNamespaces = await paginateRest(
    `${apiBase}/namespaces`,
    (r) => r["namespaces"] as readonly (readonly string[])[] | undefined,
  );
  for (const ns of topNamespaces) addNs(ns);

  const filterSet = opts.namespaces && opts.namespaces.length > 0 ? new Set(opts.namespaces) : undefined;
  if (filterSet) {
    // Only probe ?parent= for requested dotted namespaces not already present in top-level results.
    const foundLabels = new Set(allNamespaces.map((ns) => ns.join(".")));
    const queriedParents = new Set<string>();
    for (const wanted of filterSet) {
      if (foundLabels.has(wanted) || !wanted.includes(".")) continue;
      const segs = wanted.split(".");
      for (let depth = 1; depth < segs.length; depth++) {
        const parentKey = segs.slice(0, depth).join("\x1f");
        if (queriedParents.has(parentKey)) continue;
        queriedParents.add(parentKey);
        const children = await paginateRest(
          `${apiBase}/namespaces?parent=${encodeURIComponent(parentKey)}`,
          (r) => r["namespaces"] as readonly (readonly string[])[] | undefined,
          true,
        );
        for (const ch of children) {
          if (addNs(ch)) foundLabels.add(ch.join("."));
        }
      }
    }
  } else {
    // BFS nested namespaces via ?parent= (cycle-guarded so flat catalogs terminate cleanly).
    for (let idx = 0; idx < allNamespaces.length; idx++) {
      const parentParts = allNamespaces[idx]!;
      const parentKey = encodeURIComponent(parentParts.join("\x1f"));
      const children = await paginateRest(
        `${apiBase}/namespaces?parent=${parentKey}`,
        (r) => r["namespaces"] as readonly (readonly string[])[] | undefined,
        true,
      );
      for (const ch of children) addNs(ch);
    }
  }

  const selectedNamespaces = filterSet
    ? allNamespaces.filter((ns) => filterSet.has(ns.join(".")))
    : allNamespaces;

  type RestTableMeta = {
    readonly location?: string;
    readonly "current-schema-id"?: number;
    readonly schema?: { readonly fields?: readonly IcebergField[] };
    readonly schemas?: readonly { readonly "schema-id"?: number; readonly fields?: readonly IcebergField[] }[];
    readonly "default-spec-id"?: number;
    readonly "partition-specs"?: readonly {
      readonly "spec-id"?: number;
      readonly fields?: readonly { readonly "source-id"?: number; readonly name?: string; readonly transform?: string }[];
    }[];
    readonly properties?: Readonly<Record<string, string>>;
  };

  const tables: TableInfo[] = [];
  for (const nsParts of selectedNamespaces) {
    const nsKey = encodeURIComponent(nsParts.join("\x1f"));
    const nsLabel = nsParts.join(".");
    // 3. GET /v1/{prefix}/namespaces/{ns}/tables (paginated)
    const identifiers = await paginateRest(
      `${apiBase}/namespaces/${nsKey}/tables`,
      (r) => r["identifiers"] as readonly { readonly namespace?: readonly string[]; readonly name: string }[] | undefined,
    );
    for (const id of identifiers) {
      // 4. GET /v1/{prefix}/namespaces/{ns}/tables/{tbl}
      const tblResp = (await getJson(
        `${apiBase}/namespaces/${nsKey}/tables/${encodeURIComponent(id.name)}`,
        false,
        { "X-Iceberg-Access-Delegation": "vended-credentials" },
      )) as {
        readonly "metadata-location"?: string;
        readonly metadata?: RestTableMeta;
        readonly config?: Readonly<Record<string, string>>;
        readonly "storage-credentials"?: readonly IcebergStorageCredentialEntry[];
      };
      let md: RestTableMeta = tblResp?.metadata ?? {};
      if (!tblResp?.metadata && typeof tblResp?.["metadata-location"] === "string" && tblResp["metadata-location"]) {
        const metaLoc = tblResp["metadata-location"];
        const hints = resolveIcebergStorageHints(configResp, tblResp.config, tblResp["storage-credentials"], metaLoc);
        const targetUrl = translateIcebergS3Url(metaLoc, hints.s3Endpoint, hints.s3Region);
        const mdHeaders = new Headers(opts.headers);
        mdHeaders.set("accept", "application/json");
        if (hints.vendedSigV4) {
          await signAwsSigV4("GET", targetUrl, mdHeaders, "", hints.vendedSigV4, now, "s3");
        } else if (auth.kind === "sigv4") {
          await signAwsSigV4("GET", targetUrl, mdHeaders, "", { ...auth, service: "s3" }, now, "s3");
        } else if (bearerToken && /^https?:\/\//i.test(metaLoc)) {
          mdHeaders.set("authorization", `Bearer ${bearerToken}`);
        }
        const mdRes = await fetchFn(targetUrl, { method: "GET", headers: mdHeaders, ...signalOpt });
        if (!mdRes.ok) {
          fail("E-NETWORK", `Iceberg metadata fetch GET ${targetUrl} failed with HTTP ${mdRes.status}.`, {
            httpStatus: mdRes.status,
            retryable: mdRes.status >= 500 || mdRes.status === 429,
          });
        }
        const rawBytes = new Uint8Array(await mdRes.arrayBuffer());
        const jsonBytes =
          rawBytes.byteLength >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b ? gunzipSync(rawBytes) : rawBytes;
        md = JSON.parse(new TextDecoder().decode(jsonBytes)) as RestTableMeta;
      }
      const currentSchemaId = md["current-schema-id"];
      const activeSchema =
        (Array.isArray(md.schemas)
          ? md.schemas.find((s) => s["schema-id"] === currentSchemaId) ?? md.schemas[md.schemas.length - 1]
          : undefined) ?? md.schema;
      const fields: readonly IcebergField[] = Array.isArray(activeSchema?.fields) ? activeSchema.fields : [];

      const defaultSpecId = md["default-spec-id"];
      const partitionSpecs: readonly {
        readonly "spec-id"?: number;
        readonly fields?: readonly { readonly "source-id"?: number; readonly name?: string; readonly transform?: string }[];
      }[] = Array.isArray(md["partition-specs"]) ? md["partition-specs"] : [];
      const activeSpec = partitionSpecs.find((p) => p["spec-id"] === defaultSpecId) ?? partitionSpecs[0];
      const partitionSourceIds = new Set<number>(
        (activeSpec?.fields ?? [])
          .map((pf) => pf["source-id"])
          .filter((sid): sid is number => typeof sid === "number"),
      );

      const columns: ColumnInfo[] = fields.map((f, idx) => {
        const mapped = mapIcebergType(f.type);
        const isNullable = f.required !== true && mapped.dtype.kind !== "array" && mapped.dtype.kind !== "map" && mapped.dtype.kind !== "tuple";
        const dtype: ChDtype = isNullable ? { kind: "nullable", inner: mapped.dtype } : mapped.dtype;
        const typeText = isNullable ? `Nullable(${mapped.typeText})` : mapped.typeText;
        const isPartition = typeof f.id === "number" && partitionSourceIds.has(f.id);
        let bare: ChDtype = dtype;
        while (bare.kind === "nullable" || bare.kind === "lowCardinality") bare = bare.inner;
        return Object.freeze({
          name: f.name,
          position: idx + 1,
          typeText: typeText as ColumnInfo["typeText"],
          dtype,
          keys: Object.freeze({ primary: false, sorting: false, partition: isPartition, sampling: false }),
          domain: Object.freeze(
            bare.kind === "bool"
              ? { list: { standing: "closed" as const, sources: ["type" as const], values: [{ value: "true" }, { value: "false" }] } }
              : {},
          ),
          ...(f.doc ? { comment: f.doc } : {}),
        });
      });

      const dbName = opts.database ?? nsLabel.replace(/[^A-Za-z0-9_]+/g, "_");
      const comment = md.properties?.["comment"] ?? md.location ?? tblResp?.["metadata-location"];
      tables.push(
        Object.freeze({
          database: dbName,
          table: id.name,
          engine: "Iceberg",
          sortingKey: Object.freeze([]),
          primaryKey: Object.freeze([]),
          columns: Object.freeze(columns),
          constraints: Object.freeze([]),
          roles: Object.freeze({ inferred: Object.freeze({}), annotated: Object.freeze({}) }),
          ...(comment ? { comment } : {}),
        }),
      );
    }
  }

  tables.sort((a, b) => (a.database !== b.database ? (a.database < b.database ? -1 : 1) : a.table < b.table ? -1 : a.table > b.table ? 1 : 0));
  const frozenTables = Object.freeze(tables);
  return Object.freeze({
    snapshotVersion: "0.5",
    catalogVersion: versionOf(frozenTables),
    pulledAt: opts.pulledAt ?? now.toISOString().replace(/\.\d+Z$/, "Z"),
    serverVersion: "iceberg-rest",
    tables: frozenTables,
    dictionaries: Object.freeze([]),
  });
}
