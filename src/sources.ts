// Typed local file and federated database source builders (`@chdf/chdf/sources`, #361, decision 0120).
//
// Wraps ClickHouse native table functions (`file`, `url`, `s3`, `sqlite`, `postgresql`, `mysql`,
// `iceberg`, `deltaLake`) with:
// - Automatic file format & compression inference from path/URL extensions,
// - Strict L8 literal escaping, identifier validation, named-collection support, and secret redaction,
// - Schema discovery via `DESCRIBE` (or explicit `SchemaSpec`) so returned Frames carry real ClickHouse
//   column types on `frame.c` and work seamlessly with every verb, join, and discovery terminal,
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
} from "../spec/contracts.ts";
import { versionOf } from "./catalog.ts";
import { fail } from "./errors.ts";
import { rawFrom } from "./expr.ts";
import { sourceFrame } from "./frame.ts";
import type { Col } from "./sql.ts";
import { enumOf, t, type RType, type TypeSpecImpl } from "./types.ts";

export type SourceKind = "file" | "url" | "s3" | "sqlite" | "postgres" | "mysql" | "iceberg" | "deltaLake";

const INLINE_CREDENTIAL_ADVISORY =
  "Inline credentials embedded in SQL; pass { namedCollection } so ClickHouse keeps credentials out of query text and logs (§12.6).";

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
  /** Security advisory emitted when inline credentials are used instead of a ClickHouse `namedCollection`. */
  readonly advisory?: string;
}

export interface OpenSourceOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Optional explicit static schema spec (skips `DESCRIBE` round-trip and provides static TypeScript autocomplete). */
  readonly columns?: Spec;
  readonly signal?: AbortSignal;
}

export interface FileSourceOptions<Spec extends SchemaSpec | undefined = undefined> extends OpenSourceOptions<Spec> {
  /** Explicit ClickHouse format (e.g. `"Parquet"`, `"CSVWithNames"`, `"JSONEachRow"`, `"Arrow"`). Auto-detected from extension if omitted. */
  readonly format?: string;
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
  /** ClickHouse named collection identifier (recommended: keeps credentials out of SQL). */
  readonly namedCollection?: string;
  /** S3 HTTPS endpoint / bucket object path or glob (e.g. `"https://bucket.s3.amazonaws.com/data/*.parquet"`). */
  readonly url?: string;
  /** Optional AWS access key ID (prefer `namedCollection` for production secrets). */
  readonly accessKeyId?: string;
  /** Optional AWS secret access key (prefer `namedCollection` for production secrets). */
  readonly secretAccessKey?: string;
  /** Set true for anonymous public S3 buckets (`NOSIGN`). */
  readonly nosign?: boolean;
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
  /** ClickHouse named collection holding endpoint & credentials (recommended). */
  readonly namedCollection?: string;
  /** Table root URL (S3 / HTTPS / local path depending on server config). */
  readonly url?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  /** Optional underlying data file format for Iceberg (`"Parquet"`, `"ORC"`, `"Avro"`). */
  readonly format?: string;
}

// ---- L8 literal escaping & identifier validation ----------------------------

const SAFE_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_COMPRESSION = /^(?:auto|none|gzip|gz|deflate|br|brotli|xz|lzma|zstd|zst|lz4|bz2)$/i;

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
      suggestion: "Use one of: auto, none, gzip, zstd, bz2, xz, lz4, br.",
    });
  }
  return clean.toLowerCase();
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

/** Build an L8-safe ClickHouse `s3(...)` table function expression. */
export function s3Expr(options: S3SourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const args: string[] = [];
  let format: string | undefined;
  let compression: string | undefined;
  if (options.namedCollection !== undefined) {
    args.push(safeIdent(options.namedCollection, "namedCollection"));
    if (options.url !== undefined) args.push(`url = ${sqlQuote(options.url, "s3 url")}`);
    if (options.format !== undefined) {
      format = safeIdent(options.format, "format");
      args.push(`format = ${sqlQuote(format, "format")}`);
    }
    if (options.structure !== undefined) args.push(`structure = ${sqlQuote(options.structure, "structure")}`);
    if (options.compression !== undefined) {
      compression = safeCompression(options.compression);
      args.push(`compression = ${sqlQuote(compression, "compression")}`);
    }
  } else {
    if (!options.url) fail("E-TYPE", "s3() requires either `namedCollection` or `url`.");
    const cleanUrl = checkCleanText(options.url, "s3 url");
    const detected = detectFileFormat(cleanUrl);
    format = options.format !== undefined ? safeIdent(options.format, "format") : detected.format;
    compression = options.compression !== undefined ? safeCompression(options.compression) : detected.compression;
    args.push(sqlQuote(cleanUrl, "s3 url"));
    if (options.nosign) {
      args.push("NOSIGN");
    } else if (options.accessKeyId !== undefined || options.secretAccessKey !== undefined) {
      if (!options.accessKeyId || !options.secretAccessKey) {
        fail("E-TYPE", "s3() requires both `accessKeyId` and `secretAccessKey` when passing inline credentials (or use `namedCollection`).");
      }
      args.push(sqlQuote(options.accessKeyId, "accessKeyId"), sqlQuote(options.secretAccessKey, "secretAccessKey"));
    }
    appendFormatArgs(args, format, options.structure, compression);
  }
  const sql = `s3(${args.join(", ")})`;
  const hasInlineSecret =
    options.namedCollection === undefined &&
    !options.nosign &&
    (options.accessKeyId !== undefined || options.secretAccessKey !== undefined);
  return Object.freeze({
    kind: "s3",
    sql,
    displaySql: redactSourceSql(sql, [options.accessKeyId, options.secretAccessKey]),
    ...(format ? { format } : {}),
    ...(compression ? { compression } : {}),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
  });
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
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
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
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
  });
}

function buildLakeExpr(kind: "iceberg" | "deltaLake", options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  const args: string[] = [];
  let format: string | undefined;
  if (options.namedCollection !== undefined) {
    args.push(safeIdent(options.namedCollection, "namedCollection"));
    if (options.url !== undefined) args.push(`url = ${sqlQuote(options.url, `${kind} url`)}`);
    if (kind === "iceberg" && options.format !== undefined) {
      format = safeIdent(options.format, "format");
      args.push(`format = ${sqlQuote(format, "format")}`);
    }
  } else {
    if (!options.url) fail("E-TYPE", `${kind}() requires either \`namedCollection\` or \`url\`.`);
    args.push(sqlQuote(options.url, `${kind} url`));
    if (options.accessKeyId !== undefined || options.secretAccessKey !== undefined) {
      if (!options.accessKeyId || !options.secretAccessKey) {
        fail("E-TYPE", `${kind}() requires both \`accessKeyId\` and \`secretAccessKey\` (or use \`namedCollection\`).`);
      }
      args.push(sqlQuote(options.accessKeyId, "accessKeyId"), sqlQuote(options.secretAccessKey, "secretAccessKey"));
    }
    if (kind === "iceberg" && options.format !== undefined) {
      format = safeIdent(options.format, "format");
      args.push(sqlQuote(format, "format"));
    }
  }
  const sql = `${kind}(${args.join(", ")})`;
  const hasInlineSecret =
    options.namedCollection === undefined &&
    (options.accessKeyId !== undefined || options.secretAccessKey !== undefined);
  return Object.freeze({
    kind,
    sql,
    displaySql: redactSourceSql(sql, [options.accessKeyId, options.secretAccessKey]),
    ...(format ? { format } : {}),
    ...(hasInlineSecret ? { advisory: INLINE_CREDENTIAL_ADVISORY } : {}),
  });
}

/** Build an L8-safe ClickHouse `iceberg(...)` table function expression. */
export function icebergExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  return buildLakeExpr("iceberg", options);
}

/** Build an L8-safe ClickHouse `deltaLake(...)` table function expression. */
export function deltaLakeExpr(options: LakeSourceOptions<SchemaSpec | undefined>): SourceDescriptor {
  return buildLakeExpr("deltaLake", options);
}

// ---- ResultColumn -> RType conversion & typed Frame opener ------------------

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
  options?: OpenSourceOptions<undefined>,
): Promise<Frame<S>>;
export async function openSource<Spec extends SchemaSpec>(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: OpenSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export async function openSource(
  conn: AnyConnection,
  source: SourceDescriptor,
  options: OpenSourceOptions<SchemaSpec | undefined> = {},
): Promise<unknown> {
  const raw = rawFrom([`SELECT * FROM ${source.sql}`]);
  const cols: Col[] = options.columns
    ? colsFromSchemaSpec(options.columns)
    : (await describeSource(conn, source, options.signal)).map((col) =>
        Object.freeze({ name: col.name, rt: rtFromResultCol(col) }),
      );
  const frame = sourceFrame(
    { kind: "rawQuery", parts: raw.node.kind === "raw" ? raw.node.parts : Object.freeze([`SELECT * FROM ${source.sql}`]) },
    cols,
    new Map(),
  );
  return conn.attach(frame as unknown as Frame<DynamicSchema>);
}

// ---- Ergonomic source openers -----------------------------------------------

/** Open a local file (Parquet, CSV, TSV, JSON/NDJSON, Arrow, ORC, Avro, Native) as a typed `Frame`. */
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
  conn: AnyConnection,
  path: string,
  options: FileSourceOptions<SchemaSpec | undefined> = {},
): Promise<unknown> {
  return openSource(conn, fileExpr(path, options), options as never);
}

/** Open an HTTP/HTTPS file URL as a typed `Frame`. */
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
  conn: AnyConnection,
  targetUrl: string,
  options: UrlSourceOptions<SchemaSpec | undefined> = {},
): Promise<unknown> {
  return openSource(conn, urlExpr(targetUrl, options), options as never);
}

/** Open an S3 object or glob as a typed `Frame`. */
export function s3<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: S3SourceOptions<undefined>,
): Promise<Frame<S>>;
export function s3<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: S3SourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function s3(
  conn: AnyConnection,
  options: S3SourceOptions<SchemaSpec | undefined>,
): Promise<unknown> {
  return openSource(conn, s3Expr(options), options as never);
}

/** Open a local SQLite table as a typed `Frame`. */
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
  conn: AnyConnection,
  path: string,
  table: string,
  options: SqliteSourceOptions<SchemaSpec | undefined> = {},
): Promise<unknown> {
  return openSource(conn, sqliteExpr(path, table), options as never);
}

/** Open a federated PostgreSQL table as a typed `Frame`. */
export function postgres<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: PostgresSourceOptions<undefined>,
): Promise<Frame<S>>;
export function postgres<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: PostgresSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function postgres(
  conn: AnyConnection,
  options: PostgresSourceOptions<SchemaSpec | undefined>,
): Promise<unknown> {
  return openSource(conn, postgresExpr(options), options as never);
}

/** Open a federated MySQL table as a typed `Frame`. */
export function mysql<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: MysqlSourceOptions<undefined>,
): Promise<Frame<S>>;
export function mysql<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: MysqlSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function mysql(
  conn: AnyConnection,
  options: MysqlSourceOptions<SchemaSpec | undefined>,
): Promise<unknown> {
  return openSource(conn, mysqlExpr(options), options as never);
}

/** Open an Apache Iceberg table as a typed `Frame`. */
export function iceberg<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: LakeSourceOptions<undefined>,
): Promise<Frame<S>>;
export function iceberg<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: LakeSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function iceberg(
  conn: AnyConnection,
  options: LakeSourceOptions<SchemaSpec | undefined>,
): Promise<unknown> {
  return openSource(conn, icebergExpr(options), options as never);
}

/** Open a Delta Lake table as a typed `Frame`. */
export function deltaLake<S extends Schema = DynamicSchema>(
  conn: AnyConnection,
  options: LakeSourceOptions<undefined>,
): Promise<Frame<S>>;
export function deltaLake<Spec extends SchemaSpec>(
  conn: AnyConnection,
  options: LakeSourceOptions<Spec> & { readonly columns: Spec },
): Promise<Frame<SchemaOfSpec<Spec>>>;
export function deltaLake(
  conn: AnyConnection,
  options: LakeSourceOptions<SchemaSpec | undefined>,
): Promise<unknown> {
  return openSource(conn, deltaLakeExpr(options), options as never);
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
