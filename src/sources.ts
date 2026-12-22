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
import { quote, registerSourceSettings, registerStaticKeyNode, type Col } from "./sql.ts";
import { enumOf, t, type RType, type TypeSpecImpl } from "./types.ts";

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

/** ClickHouse virtual columns exposed on `s3()` reads when `includeVirtualColumns: true`. */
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
  /** When true, merges ClickHouse `s3()` virtual columns (`_path`, `_file`, `_size`, `_time`, `_etag`) into the frame's typed schema. */
  readonly includeVirtualColumns?: boolean;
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
});

/** Infer ClickHouse format and compression from a file path or URL. */
export function detectFileFormat(pathOrUrl: string): { readonly format?: string; readonly compression?: string } {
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
  const detected = detectFileFormat(cleanPath);
  const format = options.format !== undefined ? safeIdent(options.format, "format") : detected.format;
  const compression = options.compression !== undefined ? safeCompression(options.compression) : detected.compression;
  const args: string[] = [sqlQuote(cleanPath, "file path")];
  appendFormatArgs(args, format, options.structure, compression);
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
  const detected = detectFileFormat(cleanUrl);
  const format = options.format !== undefined ? safeIdent(options.format, "format") : detected.format;
  const compression = options.compression !== undefined ? safeCompression(options.compression) : detected.compression;
  const args: string[] = [sqlQuote(cleanUrl, "url")];
  appendFormatArgs(args, format, options.structure, compression);
  if (options.headers && Object.keys(options.headers).length > 0) {
    const hdrs = Object.entries(options.headers).map(([k, v]) => `${sqlQuote(k, "header name")} = ${sqlQuote(v, "header value")}`);
    args.push(`headers(${hdrs.join(", ")})`);
  }
  const sql = `url(${args.join(", ")})`;
  const secretVals = options.headers
    ? Object.entries(options.headers)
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
  if (options !== undefined && "url" in options && options.url !== undefined) {
    fail("E-TYPE", "s3(url, options) cannot also specify `options.url`.");
  }
  return { ...(options ?? {}), url };
}

/** Build an L8-safe ClickHouse `s3(...)` table function expression. */
export function s3Expr(options: S3SourceOptions<SchemaSpec | undefined>): SourceDescriptor;
export function s3Expr(url: string, options?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">): SourceDescriptor;
export function s3Expr(
  urlOrOptions: string | S3SourceOptions<SchemaSpec | undefined>,
  maybeOptions?: Omit<S3SourceOptions<SchemaSpec | undefined>, "url">,
): SourceDescriptor {
  const options = typeof urlOrOptions === "string" ? mergeS3UrlOption(urlOrOptions, maybeOptions) : urlOrOptions;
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
  return Object.freeze({
    kind: "s3",
    sql,
    displaySql: redactSourceSql(sql, secrets),
    ...(format ? { format } : {}),
    ...(compression ? { compression } : {}),
    ...(settings.length > 0 ? { settings: Object.freeze(settings) } : {}),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
    ...(hasStaticKeys ? { hasStaticKeys: true } : {}),
  });
}

/** Build a Cloudflare R2 URL and compile to the canonical ClickHouse `s3(...)` `SourceDescriptor`. */
export function r2Expr(options: R2SourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const accountId = checkCleanText(options.accountId, "accountId");
  if (!SAFE_R2_ACCOUNT.test(accountId)) {
    fail("E-NAME", `Invalid Cloudflare R2 accountId ${JSON.stringify(accountId)}.`);
  }
  const bucket = checkCleanText(options.bucket, "bucket");
  if (!SAFE_BUCKET.test(bucket)) {
    fail("E-NAME", `Invalid Cloudflare R2 bucket ${JSON.stringify(bucket)}.`);
  }
  const rawKey = checkCleanText(options.key, "key");
  const cleanKey = rawKey.replace(/^\/+/, "");
  if (cleanKey.length === 0) {
    fail("E-TYPE", "r2() `key` must contain an object path or glob after stripping leading slashes.");
  }
  let hostPrefix = accountId;
  if (options.jurisdiction !== undefined) {
    if (options.jurisdiction !== "eu" && options.jurisdiction !== "fedramp") {
      fail("E-TYPE", `Unsupported R2 jurisdiction ${JSON.stringify(options.jurisdiction)}; expected "eu" or "fedramp".`);
    }
    hostPrefix = `${accountId}.${options.jurisdiction}`;
  }
  const url = `https://${hostPrefix}.r2.cloudflarestorage.com/${bucket}/${cleanKey}`;
  const { accountId: _a, bucket: _b, key: _k, jurisdiction: _j, ...rest } = options;
  return s3Expr({ ...rest, url });
}

/** Build an L8-safe ClickHouse `sqlite(...)` table function expression. */
export function sqliteExpr(path: string, table: string): SourceDescriptor {
  const sql = `sqlite(${sqlQuote(path, "sqlite database path")}, ${sqlQuote(table, "sqlite table")})`;
  return Object.freeze({ kind: "sqlite", sql, displaySql: sql });
}

/** Build an L8-safe ClickHouse `postgresql(...)` table function expression. */
export function postgresExpr(options: PostgresSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const args: string[] = [];
  if (options.namedCollection !== undefined) {
    args.push(safeIdent(options.namedCollection, "namedCollection"));
    args.push(`table = ${sqlQuote(options.table, "table")}`);
    if (options.database !== undefined) args.push(`database = ${sqlQuote(options.database, "database")}`);
    if (options.schema !== undefined) args.push(`schema = ${sqlQuote(options.schema, "schema")}`);
  } else {
    if (!options.host || !options.database || !options.user || options.password === undefined) {
      fail("E-TYPE", "postgres() requires `namedCollection` or (`host`, `database`, `table`, `user`, `password`).");
    }
    args.push(
      sqlQuote(options.host, "host"),
      sqlQuote(options.database, "database"),
      sqlQuote(options.table, "table"),
      sqlQuote(options.user, "user"),
      options.password === "" ? "''" : sqlQuote(options.password, "password"),
    );
    if (options.schema !== undefined) args.push(sqlQuote(options.schema, "schema"));
  }
  const sql = `postgresql(${args.join(", ")})`;
  const hasInlineSecret = options.namedCollection === undefined;
  return Object.freeze({
    kind: "postgres",
    sql,
    displaySql: redactSourceSql(sql, [options.password]),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY, hasStaticKeys: true } : {}),
  });
}

/** Build an L8-safe ClickHouse `mysql(...)` table function expression. */
export function mysqlExpr(options: MysqlSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const args: string[] = [];
  if (options.namedCollection !== undefined) {
    args.push(safeIdent(options.namedCollection, "namedCollection"));
    args.push(`table = ${sqlQuote(options.table, "table")}`);
    if (options.database !== undefined) args.push(`database = ${sqlQuote(options.database, "database")}`);
  } else {
    if (!options.host || !options.database || !options.user || options.password === undefined) {
      fail("E-TYPE", "mysql() requires `namedCollection` or (`host`, `database`, `table`, `user`, `password`).");
    }
    args.push(
      sqlQuote(options.host, "host"),
      sqlQuote(options.database, "database"),
      sqlQuote(options.table, "table"),
      sqlQuote(options.user, "user"),
      options.password === "" ? "''" : sqlQuote(options.password, "password"),
    );
  }
  const sql = `mysql(${args.join(", ")})`;
  const hasInlineSecret = options.namedCollection === undefined;
  return Object.freeze({
    kind: "mysql",
    sql,
    displaySql: redactSourceSql(sql, [options.password]),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY, hasStaticKeys: true } : {}),
  });
}

function buildLakeExpr(
  kind: "iceberg" | "icebergS3" | "deltaLake",
  options: LakeSourceOptions<SchemaSpec | undefined> & {
    readonly partitionPruning?: boolean;
    readonly timeTravel?: IcebergTimeTravel;
  },
): SourceDescriptor {
  const auth = resolveExternalAuth(options, kind);
  const args: string[] = [];
  let format: string | undefined;
  const secrets: (string | undefined)[] = [];
  let hasStaticKeys = false;

  if (auth.kind === "namedCollection") {
    args.push(safeIdent(auth.name, "namedCollection"));
    if (options.url !== undefined) args.push(`url = ${sqlQuote(options.url, `${kind} url`)}`);
    if ((kind === "iceberg" || kind === "icebergS3") && options.format !== undefined) {
      format = safeIdent(options.format, "format");
      args.push(`format = ${sqlQuote(format, "format")}`);
    }
  } else {
    if (!options.url) fail("E-TYPE", `${kind}() requires either \`namedCollection\` or \`url\`.`);
    args.push(sqlQuote(options.url, `${kind} url`));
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
    if ((kind === "iceberg" || kind === "icebergS3") && options.format !== undefined) {
      format = safeIdent(options.format, "format");
      args.push(sqlQuote(format, "format"));
    }
    if (auth.kind === "iamRole") {
      args.push(formatExtraCredentials(auth.roleArn, auth.externalId));
    }
  }

  const settings: (readonly [string, string])[] = [];
  if (kind === "icebergS3") {
    const prune = options.partitionPruning ?? true;
    if (prune) {
      settings.push(Object.freeze(["use_iceberg_partition_pruning", "1"] as const));
    }
    if (options.timeTravel !== undefined) {
      const tt = options.timeTravel as { readonly snapshotId?: string | bigint; readonly timestampMs?: number | Date };
      if (tt.snapshotId !== undefined && tt.timestampMs !== undefined) {
        fail("E-TYPE", "icebergS3() timeTravel cannot specify both `snapshotId` and `timestampMs`.");
      }
      if (tt.snapshotId !== undefined) {
        const raw = typeof tt.snapshotId === "bigint" ? tt.snapshotId.toString() : checkCleanText(tt.snapshotId, "snapshotId");
        if (!/^\d+$/.test(raw)) {
          fail("E-TYPE", `icebergS3() snapshotId must be a non-negative integer, got ${JSON.stringify(raw)}.`);
        }
        settings.push(Object.freeze(["iceberg_snapshot_id", raw] as const));
      } else if (tt.timestampMs !== undefined) {
        const ms = tt.timestampMs instanceof Date ? tt.timestampMs.getTime() : tt.timestampMs;
        if (typeof ms !== "number" || !Number.isFinite(ms) || !Number.isInteger(ms) || ms < 0) {
          fail("E-TYPE", `icebergS3() timestampMs must be a valid non-negative integer epoch millisecond or Date.`);
        }
        settings.push(Object.freeze(["iceberg_timestamp_ms", String(ms)] as const));
      }
    }
  }

  const sql = `${kind}(${args.join(", ")})`;
  return Object.freeze({
    kind,
    sql,
    displaySql: redactSourceSql(sql, secrets),
    ...(format ? { format } : {}),
    ...(settings.length > 0 ? { settings: Object.freeze(settings) } : {}),
    ...(hasStaticKeys ? { advisory: INLINE_CREDENTIAL_ADVISORY, hasStaticKeys: true } : {}),
  });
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
  const db = quote(checkCleanText(options.database, "database"));
  const region = checkCleanText(options.region, "region");
  if (!SAFE_AWS_REGION.test(region)) {
    fail("E-NAME", `Invalid AWS region ${JSON.stringify(region)}.`);
  }
  const warehouseArn = checkCleanText(options.warehouseArn, "warehouseArn");
  if (!/^arn:aws(?:-[a-z]+)?:s3tables:[a-z0-9-]+:\d{12}:bucket\/[a-z0-9-]+$/i.test(warehouseArn)) {
    fail("E-TYPE", `Invalid S3 Tables warehouse ARN ${JSON.stringify(warehouseArn)}.`, {
      suggestion: "Expected format: arn:aws:s3tables:<region>:<account-id>:bucket/<bucket-name>.",
    });
  }
  const lines: string[] = [];
  if (options.includeAllowSettings) lines.push("SET allow_database_iceberg = 1;");
  if (options.allowInserts) lines.push("SET allow_insert_into_iceberg = 1;");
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
      return inner ? t.Nullable(inner as never) : undefined;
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
    case "json":
      return d.text ? Object.freeze({ ...t.JSON, text: d.text, rt: Object.freeze({ ...t.JSON.rt, text: d.text }) }) : t.JSON;
    case "tuple":
    case "opaque":
      return undefined;
    default:
      return PLAIN_SPECS[d.kind];
  }
}

function rtFromResultCol(col: ResultColumn): RType {
  const spec = specFromDtype(col.dtype);
  return spec ? spec.rt : Object.freeze({ kind: "opaque", nullable: false, text: col.typeText });
}

function colsFromSchemaSpec(spec: SchemaSpec): Col[] {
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
  return { ...spec, ...S3_VIRTUAL_COLUMNS } as unknown as SchemaSpec;
}

function isConnection(value: unknown): value is AnyConnection {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { attach?: unknown }).attach === "function" &&
    typeof (value as { query?: unknown }).query === "function"
  );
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
  const raw = rawFrom([`SELECT * FROM ${source.sql}`]);
  const node = Object.freeze({
    kind: "rawQuery" as const,
    parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${source.sql}`]),
  });
  if (source.settings && source.settings.length > 0) {
    registerSourceSettings(node, source.settings);
  }
  if (source.hasStaticKeys) {
    registerStaticKeyNode(node);
  }
  const merged = mergeVirtualSpec(options.columns, options.includeVirtualColumns);
  const cols: Col[] = merged ? colsFromSchemaSpec(merged) : [];
  return sourceFrame(node, cols, new Map());
}

/** Run `DESCRIBE (SELECT * FROM <source>)` and return the discovered ClickHouse columns. */
export async function describeSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  signal?: AbortSignal,
): Promise<readonly ResultColumn[]> {
  const raw = rawFrom([`SELECT * FROM ${source.sql}`]);
  const base = conn.query(raw as never);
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
  const raw = rawFrom([`SELECT * FROM ${source.sql}`]);
  const node = Object.freeze({
    kind: "rawQuery" as const,
    parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${source.sql}`]),
  });
  if (source.settings && source.settings.length > 0) {
    registerSourceSettings(node, source.settings);
  }
  if (source.hasStaticKeys) {
    registerStaticKeyNode(node);
  }
  const mergedSpec = options.columns ? mergeVirtualSpec(options.columns, options.includeVirtualColumns) : undefined;
  let cols: Col[];
  if (mergedSpec) {
    cols = colsFromSchemaSpec(mergedSpec);
  } else {
    const discovered = (await describeSource(conn, source, options.signal)).map((col) =>
      Object.freeze({ name: col.name, rt: rtFromResultCol(col) }),
    );
    if (options.includeVirtualColumns) {
      const seen = new Set(discovered.map((c) => c.name));
      for (const vc of colsFromSchemaSpec(S3_VIRTUAL_COLUMNS as unknown as SchemaSpec)) {
        if (!seen.has(vc.name)) discovered.push(vc);
      }
    }
    cols = discovered;
  }
  const frame = sourceFrame(node, cols, new Map());
  return conn.attach(frame as unknown as Frame<DynamicSchema>);
}

// ---- Ergonomic source builders & openers ------------------------------------

/**
 * Build an offline typed `Frame` (pure L10) or open a connected `Frame` (async)
 * over a local file (Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, Native).
 */
export function file<S extends Schema = DynamicSchema>(
  path: string,
  options?: FileSourceOptions<undefined>,
): Frame<S>;
export function file<Spec extends SchemaSpec>(
  path: string,
  options: FileSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function file<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  path: string,
  options?: FileSourceOptions<undefined>,
): Promise<Frame<S>>;
export function file<Spec extends SchemaSpec>(
  conn: AnyConnection,
  path: string,
  options: FileSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function file(
  connOrPath: AnyConnection | string,
  pathOrOptions?: string | FileSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: FileSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrPath)) {
    const path = pathOrOptions as string;
    const opts = maybeOptions ?? {};
    return openSource(connOrPath, fileExpr(path, opts), opts as never);
  }
  const opts = (pathOrOptions as FileSourceOptions<SchemaSpec | undefined> | undefined) ?? {};
  return frameFromSource(fileExpr(connOrPath, opts), opts as never);
}

/**
 * Build an offline typed `Frame` (pure L10) or open a connected `Frame` (async)
 * over an HTTP/HTTPS file URL.
 */
export function url<S extends Schema = DynamicSchema>(
  targetUrl: string,
  options?: UrlSourceOptions<undefined>,
): Frame<S>;
export function url<Spec extends SchemaSpec>(
  targetUrl: string,
  options: UrlSourceOptions<Spec> & { readonly columns: Spec },
): Frame<SchemaOfSpec<Spec>>;
export function url<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  targetUrl: string,
  options?: UrlSourceOptions<undefined>,
): Promise<Frame<S>>;
export function url<Spec extends SchemaSpec>(
  conn: AnyConnection,
  targetUrl: string,
  options: UrlSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function url(
  connOrUrl: AnyConnection | string,
  urlOrOptions?: string | UrlSourceOptions<SchemaSpec | undefined>,
  maybeOptions?: UrlSourceOptions<SchemaSpec | undefined>,
): unknown {
  if (isConnection(connOrUrl)) {
    const targetUrl = urlOrOptions as string;
    const opts = maybeOptions ?? {};
    return openSource(connOrUrl, urlExpr(targetUrl, opts), opts as never);
  }
  const opts = (urlOrOptions as UrlSourceOptions<SchemaSpec | undefined> | undefined) ?? {};
  return frameFromSource(urlExpr(connOrUrl, opts), opts as never);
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
    const opts =
      typeof urlOrOptions === "string"
        ? mergeS3UrlOption(urlOrOptions, maybeOptions)
        : (urlOrOptions as S3SourceOptions<SchemaSpec | undefined>);
    return openSource(connOrUrlOrOptions, s3Expr(opts), opts as never);
  }
  const opts =
    typeof connOrUrlOrOptions === "string"
      ? mergeS3UrlOption(connOrUrlOrOptions, urlOrOptions as Omit<S3SourceOptions<SchemaSpec | undefined>, "url"> | undefined)
      : connOrUrlOrOptions;
  return frameFromSource(s3Expr(opts), opts as never);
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
    const opts = maybeOptions!;
    return openSource(connOrOptions, r2Expr(opts), opts as never);
  }
  const opts = connOrOptions;
  return frameFromSource(r2Expr(opts), opts as never);
}

function buildS3TablesFrameOffline(options: S3TablesOptions<SchemaSpec | undefined>): unknown {
  const database = checkCleanText(options.database, "database");
  const namespace = checkCleanText(options.namespace, "namespace");
  const table = checkCleanText(options.table, "table");
  if (options.enableTableNamespaces) {
    const threePart = `${quote(database)}.${quote(namespace)}.${quote(table)}`;
    const raw = rawFrom([`SELECT * FROM ${threePart}`]);
    const node = Object.freeze({
      kind: "rawQuery" as const,
      parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${threePart}`]),
    });
    const cols: Col[] = options.columns ? colsFromSchemaSpec(options.columns) : [];
    return sourceFrame(node, cols, new Map());
  }
  const dottedTable = `${namespace}.${table}`;
  return tableRef(database, dottedTable, options.columns as Record<string, TypeSpecImpl> | undefined);
}

async function openS3TablesFrame(
  conn: AnyConnection,
  options: S3TablesOptions<SchemaSpec | undefined>,
): Promise<unknown> {
  const database = checkCleanText(options.database, "database");
  const namespace = checkCleanText(options.namespace, "namespace");
  const table = checkCleanText(options.table, "table");
  if (options.columns) {
    const offline = buildS3TablesFrameOffline(options);
    return conn.attach(offline as unknown as Frame<DynamicSchema>);
  }
  const dottedTable = `${namespace}.${table}`;
  const tableSql = options.enableTableNamespaces
    ? `${quote(database)}.${quote(namespace)}.${quote(table)}`
    : `${quote(database)}.${quote(dottedTable)}`;
  const raw = rawFrom([`SELECT * FROM ${tableSql}`]);
  const discovered = (await conn.query(raw as never).schema(options.signal ? { signal: options.signal } : undefined)).map((col) =>
    Object.freeze({ name: col.name, rt: rtFromResultCol(col) }),
  );
  if (options.enableTableNamespaces) {
    const node = Object.freeze({
      kind: "rawQuery" as const,
      parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${tableSql}`]),
    });
    return conn.attach(sourceFrame(node, discovered, new Map()) as unknown as Frame<DynamicSchema>);
  }
  // Validate identifiers identically to tableRef() before constructing the scan node.
  tableRef(database, dottedTable);
  const scanNode = Object.freeze({ kind: "scan" as const, database, table: dottedTable, final: false });
  return conn.attach(sourceFrame(scanNode, discovered, new Map()) as unknown as Frame<DynamicSchema>);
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
    return openS3TablesFrame(connOrOptions, maybeOptions!);
  }
  return buildS3TablesFrameOffline(connOrOptions);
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
    return openS3TablesFrame(connOrOptions, maybeOptions!);
  }
  return buildS3TablesFrameOffline(connOrOptions);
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
    const opts = maybeOptions!;
    return openSource(connOrOptions, icebergS3Expr(opts), opts as never);
  }
  const opts = connOrOptions;
  return frameFromSource(icebergS3Expr(opts), opts as never);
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
    const path = pathOrTable;
    const table = tableOrOptions as string;
    const opts = maybeOptions ?? {};
    return openSource(connOrPath, sqliteExpr(path, table), opts as never);
  }
  const opts = (tableOrOptions as SqliteSourceOptions<SchemaSpec | undefined> | undefined) ?? {};
  return frameFromSource(sqliteExpr(connOrPath, pathOrTable), opts as never);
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
    const opts = maybeOptions!;
    return openSource(connOrOptions, postgresExpr(opts), opts as never);
  }
  return frameFromSource(postgresExpr(connOrOptions), connOrOptions as never);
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
    const opts = maybeOptions!;
    return openSource(connOrOptions, mysqlExpr(opts), opts as never);
  }
  return frameFromSource(mysqlExpr(connOrOptions), connOrOptions as never);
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
    const opts = maybeOptions!;
    return openSource(connOrOptions, icebergExpr(opts), opts as never);
  }
  return frameFromSource(icebergExpr(connOrOptions), connOrOptions as never);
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
    const opts = maybeOptions!;
    return openSource(connOrOptions, deltaLakeExpr(opts), opts as never);
  }
  return frameFromSource(deltaLakeExpr(connOrOptions), connOrOptions as never);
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
  const database = options.database ?? "local";
  const table = checkCleanText(options.table, "table name");
  const discovered = await describeSource(conn, source, options.signal);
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
    engine: source.kind === "file" ? `File(${source.format ?? "auto"})` : source.kind,
    sortingKey: Object.freeze([]),
    primaryKey: Object.freeze([]),
    columns: Object.freeze(columns),
    constraints: Object.freeze([]),
    roles: Object.freeze({ inferred: Object.freeze({}), annotated: Object.freeze({}) }),
    comment: source.displaySql,
  });
  const tables = Object.freeze([tableInfo]);
  return Object.freeze({
    snapshotVersion: "0.5",
    catalogVersion: versionOf(tables),
    pulledAt: options.pulledAt ?? new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    serverVersion: conn.capabilities.serverVersion,
    tables,
    dictionaries: Object.freeze([]),
  });
}
