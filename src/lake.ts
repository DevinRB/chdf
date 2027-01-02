// Pure-JS Edge/Browser Apache Iceberg lakehouse engine (`@chdf/chdf/lake`, ADR 0252, #755).
// Bundles MIT `icebird` + `hyparquet` (devDependencies only; zero runtime dependencies, zero Wasm,
// zero `node:*` imports, and `hyparquet-compressors` aliased in `tools/build.ts` to `src/compress.ts`).
//
// Exports:
// - `openIcebergTable(target, options?)`: opens Iceberg v1–v3 tables from direct metadata URLs,
//   table roots, or REST catalogs (Polaris, Lakekeeper, Nessie, Cloudflare Basin, AWS S3 Tables)
//   with WebCrypto SigV4 / Bearer / OAuth2 auth, time travel (`snapshotId`, `asOfMs`, `asOf`),
//   HTTP Range manifest/partition/file/row-group pruning (`HEAD` 403 fallback), and returns a
//   non-thenable `IcebergLocalFrame` (a `LocalFrame` plus frozen scan statistics).
// - `adaptiveExecute(target, planOrBuild, options?)`: executes within edge budgets locally via
//   `LocalFrame`, or transparently escalates above budget (or on unsupported Iceberg features)
//   to ClickHouse `icebergS3()` / `s3Tables()` using L8-safe builders from `src/sources.ts`.

import { parseIcebergJson } from "icebird/src/json.js";
import { applicablePositionDeletes, deleteFileAppliesToDataEntry, isDeletionVector } from "icebird/src/delete.js";
import { fetchDeleteMaps, translateS3Url } from "icebird/src/fetch.js";
import { fetchManifestEntries, icebergManifestList, splitManifestEntries } from "icebird/src/manifest.js";
import { fileMightMatch, manifestMightMatch, partitionMightMatch } from "icebird/src/prune.js";
import { sanitize } from "icebird/src/utils.js";
import { canSkipRowGroup } from "hyparquet/src/filter.js";
import { parquetMetadataAsync, parquetSchema } from "hyparquet/src/metadata.js";
import { parquetReadObjects } from "hyparquet/src/read.js";
import { parquetScan } from "hyparquet/src/scan.js";
import { cachedAsyncBuffer } from "hyparquet/src/utils.js";
import { compressors } from "hyparquet-compressors";
import type { AsyncBuffer, FileMetaData, ParquetQueryFilter, SchemaElement, SchemaTree } from "hyparquet";
import type {
  AnyConnection,
  AnyFrame,
  ChDtype,
  DateTimePrecision,
  DynamicSchema,
  Estimate,
  Frame,
  LocalFrame,
  LocalFrameOptions,
  ResultColumn,
  ResultMeta,
  Schema,
  SchemaSpec,
  Table,
} from "../spec/contracts.ts";
import { gunzipSync } from "./compress.ts";
import { civilDate, daysFromCivil, formatDecimal, isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { literal } from "./expr.ts";
import { wrapNullableSpec } from "./from-standard-schema.ts";
import {
  encodeIcebergRestPrefix,
  mapIcebergType,
  resolveIcebergStorageHints,
  resolveOAuth2Token,
  signAwsSigV4,
  type IcebergRestAuth,
  type IcebergStorageCredentialEntry,
} from "./iceberg-shared.ts";
import { buildColumn, toLocal } from "./local.ts";
import { TableImpl, type ColumnInit } from "./result.ts";
import { registerLocalFrameAlias } from "./semantics.ts";
import { icebergS3, s3Tables, type ExternalAuth, type IcebergTimeTravel } from "./sources.ts";
import { isPlainObject } from "./takes.ts";
import { t, type TypeSpecImpl } from "./types.ts";

type ManifestListOpts = Parameters<typeof icebergManifestList>[0];
type TableMetadata = ManifestListOpts["metadata"];
type Resolver = NonNullable<ManifestListOpts["resolver"]>;
type Manifest = Awaited<ReturnType<typeof icebergManifestList>>["manifests"][number];
type ManifestEntry = Awaited<ReturnType<typeof fetchManifestEntries>>[number];
type IcebergRawSchema = Parameters<typeof fileMightMatch>[2];
type PartitionSpec = TableMetadata["partition-specs"][number];

// ---- Public types (zero external devDependency type imports in dist/lake.d.ts) ----

/** Authentication configuration for Iceberg REST catalogs and object storage (S3 / R2 / S3 Tables). */
export type IcebergAuth =
  | { readonly kind: "none" }
  | { readonly kind: "bearer"; readonly token: string }
  | {
      readonly kind: "oauth2";
      readonly clientId: string;
      readonly clientSecret: string;
      readonly tokenUrl?: string;
      readonly scope?: string;
    }
  | {
      readonly kind: "sigv4";
      readonly region: string;
      readonly accessKeyId: string;
      readonly secretAccessKey: string;
      readonly sessionToken?: string;
      readonly service?: string;
    };

/** Iceberg table locator: direct URL string, `{ metadataLocation }`, `{ tableUrl }`, or REST catalog descriptor. */
export type IcebergTableTarget =
  | string
  | {
      /** Direct Iceberg metadata JSON URL (`http(s)://`, `s3://`, or `s3a://`). */
      readonly metadataLocation: string;
      readonly tableUrl?: string;
      readonly catalogUrl?: never;
    }
  | {
      /** Iceberg table root URL (discovers latest metadata via `metadata/version-hint.text`). */
      readonly tableUrl: string;
      readonly metadataLocation?: never;
      readonly catalogUrl?: never;
    }
  | {
      /** Apache Iceberg REST Catalog endpoint (Polaris, Lakekeeper, Nessie, Cloudflare Basin, AWS S3 Tables). */
      readonly catalogUrl: string;
      readonly warehouse?: string;
      readonly prefix?: string;
      readonly namespace: string | readonly string[];
      readonly table: string;
      readonly metadataLocation?: never;
      readonly tableUrl?: never;
    };

/** Filter comparison operators for Iceberg manifest, partition, file-bound, and Parquet row-group pruning. */
export type IcebergFilterOperator = {
  readonly $eq?: unknown;
  readonly $ne?: unknown;
  readonly $gt?: unknown;
  readonly $gte?: unknown;
  readonly $lt?: unknown;
  readonly $lte?: unknown;
  readonly $in?: readonly unknown[];
  readonly $nin?: readonly unknown[];
  readonly $not?: unknown;
};

/** Inclusive pushdown filter keyed by Iceberg column name (with `$and` / `$or` / `$nor` combinators). */
export type IcebergFilter = {
  readonly $and?: readonly IcebergFilter[];
  readonly $or?: readonly IcebergFilter[];
  readonly $nor?: readonly IcebergFilter[];
  readonly [column: string]: unknown;
};

/** Method used to compute the edge `maxBytes` budget estimate for retained Iceberg data files. */
export type IcebergBudgetBasis = "whole-file" | "column-sizes" | "parquet-footer";

/** Normalized Iceberg schema field exposed on `IcebergLocalFrame.schema` and `IcebergScanStats.schema`. */
export interface IcebergSchemaField {
  readonly id: number;
  readonly name: string;
  readonly required: boolean;
  readonly icebergType: unknown;
  readonly dtype: ChDtype;
  readonly typeText: string;
  readonly doc?: string;
}

/** Edge scan and pruning telemetry produced by `openIcebergTable()` and `adaptiveExecute()`. */
export interface IcebergScanStats {
  /** Exact decimal string of the resolved 64-bit Iceberg snapshot ID (or `""` if table has no snapshots). */
  readonly snapshotId: string;
  /** Iceberg table format version (`1`, `2`, or `3`). */
  readonly formatVersion: number;
  /** Resolved metadata JSON location, when known. */
  readonly metadataLocation?: string;
  /** Resolved Iceberg table root URL. */
  readonly tableUrl: string;
  /** Active Iceberg schema fields for the resolved snapshot. */
  readonly schema: readonly IcebergSchemaField[];
  /** Total manifest files referenced by the snapshot. */
  readonly totalManifests: number;
  /** Data manifests skipped by manifest-list partition summaries. */
  readonly prunedManifests: number;
  /** Total live data files across retained manifests. */
  readonly totalDataFiles: number;
  /** Data files skipped by partition or column min/max bounds pruning. */
  readonly prunedDataFiles: number;
  /** Data files retained after pruning and scanned (or estimated for escalation). */
  readonly scannedDataFiles: number;
  /** Actual bytes fetched over HTTP Range (or estimated bytes when escalating before read). */
  readonly scannedBytes: number;
  /** Sum of whole-file `file_size_in_bytes` across retained Iceberg data files before column/row-group projection. */
  readonly wholeFileBytes?: number;
  /** Estimated edge scan bytes evaluated against `maxBytes` (may reflect manifest `column_sizes` or Parquet footer pruning). */
  readonly estimatedScanBytes?: number;
  /** Method used to derive `estimatedScanBytes` (`"whole-file"`, `"column-sizes"`, or `"parquet-footer"`). */
  readonly budgetBasis?: IcebergBudgetBasis;
  /** Materialized row count (or estimated row count from manifests/footers when escalating before read). */
  readonly rowCount: number;
  /** True when a pruning filter was evaluated against a partitioned table or pruned manifests/files. */
  readonly partitionFilterApplied: boolean;
  /** Non-fatal warnings (e.g. conservative unpruned predicate or missing summary bounds). */
  readonly warnings: readonly string[];
  /** True when `adaptiveExecute()` escalated execution to ClickHouse. */
  readonly escalated?: boolean;
}

/** `LocalFrame` enriched with immutable Iceberg metadata and pruning statistics (L1 non-thenable). */
export interface IcebergLocalFrame<S extends Schema = DynamicSchema> extends LocalFrame<S> {
  readonly snapshotId: string;
  readonly formatVersion: number;
  readonly metadataLocation?: string;
  readonly tableUrl: string;
  readonly schema: readonly IcebergSchemaField[];
  readonly totalManifests: number;
  readonly prunedManifests: number;
  readonly totalDataFiles: number;
  readonly prunedDataFiles: number;
  readonly scannedDataFiles: number;
  readonly scannedBytes: number;
  readonly rowCount: number;
  readonly partitionFilterApplied: boolean;
  readonly warnings: readonly string[];
  readonly stats: IcebergScanStats;
  readonly table: Table<S>;
}

/** Options for `openIcebergTable()`. */
export interface OpenIcebergTableOptions {
  /** Primary auth for REST catalog and object storage (`none`, `bearer`, `oauth2`, or `sigv4`). */
  readonly auth?: IcebergAuth;
  /** Optional override auth for object storage (e.g. S3 SigV4 when REST catalog uses Bearer/OAuth2). */
  readonly storageAuth?: IcebergAuth;
  /** Optional custom S3-compatible endpoint URL (e.g. Cloudflare R2 or MinIO) for `s3://` URIs. */
  readonly s3Endpoint?: string;
  /** Custom `fetch` implementation for HTTP/HTTPS Range and REST catalog requests. */
  readonly fetch?: typeof globalThis.fetch;
  /** Optional extra HTTP headers applied to catalog and storage requests. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional AbortSignal for canceling requests. */
  readonly signal?: AbortSignal;
  /** Deterministic timestamp used for AWS SigV4 signing. */
  readonly now?: Date;
  /** Time-travel to an exact Iceberg snapshot ID (mutually exclusive with `asOfMs` / `asOf`). */
  readonly snapshotId?: number | bigint | string;
  /** Time-travel to the latest snapshot at or before this Unix epoch millisecond timestamp. */
  readonly asOfMs?: number | bigint;
  /** Time-travel to the latest snapshot at or before this ISO-8601 timestamp string or `Date`. */
  readonly asOf?: string | Date;
  /** Optional column projection pushdown list. */
  readonly columns?: readonly string[];
  /** Optional inclusive predicate for manifest-list, partition, file-bound, and Parquet row-group pruning. */
  readonly filter?: IcebergFilter;
  /** Inclusive zero-based global row start index (post-delete when deletes exist). */
  readonly rowStart?: number;
  /** Exclusive zero-based global row end index (post-delete when deletes exist). */
  readonly rowEnd?: number;
  /** Maximum concurrent retained Parquet row-group reads per file (default `4`). */
  readonly rowGroupConcurrency?: number;
  /** Optional hard cap on retained data files before throwing `E-BUDGET`. */
  readonly maxFiles?: number;
  /** Optional hard cap on estimated retained data bytes before throwing `E-BUDGET`. */
  readonly maxBytes?: number;
  /** Optional hard cap on estimated retained rows before throwing `E-BUDGET`. */
  readonly maxRows?: number;
  /** Initial tail bytes fetched for Parquet footers when file size is unknown (default `65_536`). */
  readonly initialFetchSize?: number;
  /** Options passed through to `toLocal()`. */
  readonly local?: LocalFrameOptions;
  /** Whether REST catalog vended `config` S3 endpoint hints may be applied (default `true`). */
  readonly preferCatalogConfig?: boolean;
}

/** Edge scan budget thresholds for `adaptiveExecute()`. */
export interface AdaptiveBudget {
  /** Maximum retained data files allowed on the edge (default `16`). */
  readonly maxFiles?: number;
  /** Maximum estimated retained bytes allowed on the edge (default `67_108_864` = 64 MiB). */
  readonly maxBytes?: number;
  /** Maximum estimated retained rows allowed on the edge (default `500_000`). */
  readonly maxRows?: number;
  /** When `false` and `connection` is provided, escalate immediately to ClickHouse even within budget. */
  readonly preferEdge?: boolean;
}

/** Query transform callback executed on a `LocalFrame` (edge) or ClickHouse `Frame` (escalation). */
export type AdaptivePlanBuilder = (frame: Frame<DynamicSchema>) => AnyFrame;

/** Options for `adaptiveExecute()`. */
export interface AdaptiveExecuteOptions extends OpenIcebergTableOptions {
  /** Edge execution budgets (`maxFiles`, `maxBytes`, `maxRows`, `preferEdge`). */
  readonly budget?: AdaptiveBudget;
  /** Set `false` with `connection` to bypass edge execution. */
  readonly preferEdge?: boolean;
  /** ClickHouse connection used when escalating above budget or on unsupported Iceberg features. */
  readonly connection?: AnyConnection;
  /** Escalation mode when edge budgets or capabilities are exceeded (default `"clickhouse"`). */
  readonly onEscalate?: "clickhouse" | "error";
  /** ClickHouse `DataLakeCatalog` database name for catalog-backed `s3Tables()` escalation. */
  readonly clickhouseDatabase?: string;
  /** ClickHouse named collection for credential-safe `icebergS3()` escalation. */
  readonly namedCollection?: string;
  /** Explicit ClickHouse `ExternalAuth` descriptor for `icebergS3()` escalation. */
  readonly chAuth?: {
    readonly kind: "namedCollection" | "iamRole" | "nosign" | "hostChain" | "staticKeys";
    readonly name?: string;
    readonly roleArn?: string;
    readonly externalId?: string;
    readonly accessKeyId?: string;
    readonly secretAccessKey?: string;
  };
}

/** Result returned by `adaptiveExecute()`. */
export interface AdaptiveExecuteResult<S extends Schema = DynamicSchema> {
  /** Execution engine chosen (`"edge"` pure-JS or `"clickhouse"` escalated). */
  readonly mode: "edge" | "clickhouse";
  /** Materialized `chdf` result table. */
  readonly table: Table<S>;
  /** Scan, pruning, and escalation statistics. */
  readonly stats: IcebergScanStats;
  /** Reason string when `mode === "clickhouse"`. */
  readonly escalatedReason?: string;
  /** ClickHouse escalation SQL text (redacted display form) when `mode === "clickhouse"`. */
  readonly escalationSql?: string;
  /** Hoisted ClickHouse settings (e.g. `use_iceberg_partition_pruning`, `iceberg_snapshot_id`) when `mode === "clickhouse"`. */
  readonly escalationSettings?: readonly (readonly [string, string])[];
}

// ---- Constants & internal helpers -------------------------------------------

const DEFAULT_MAX_FILES = 16;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_ROWS = 500_000;
const DEFAULT_ROW_GROUP_CONCURRENCY = 4;

const METADATA_FILE_RE = /(?:\.metadata\.json|\.gz\.metadata\.json|\.metadata\.json\.gz)(?:[?#].*)?$/i;
const utf8Decoder = /* @__PURE__ */ new TextDecoder("utf-8", { ignoreBOM: true });

const DEFAULT_FOOTER_FETCH_BYTES = 65_536;

interface RequestContext {
  readonly fetchFn: typeof globalThis.fetch;
  readonly baseHeaders: Readonly<Record<string, string>>;
  readonly storageAuth: IcebergRestAuth;
  readonly storageBearer?: string;
  readonly s3Endpoint?: string;
  readonly s3Region?: string;
  readonly signal?: AbortSignal;
  readonly now: Date;
  readonly initialFetchSize?: number;
  readonly bufferCache: Map<string, Promise<AsyncBuffer>>;
  readonly metaCache: Map<string, Promise<FileMetaData>>;
  scannedBytes: number;
}

interface NormalizedTarget {
  readonly kind: "metadata" | "tableUrl" | "rest";
  readonly metadataLocation?: string;
  readonly tableUrl?: string;
  readonly catalogUrl?: string;
  readonly warehouse?: string;
  readonly prefix?: string;
  readonly namespaceParts?: readonly string[];
  readonly table?: string;
}

interface EscalationInfo {
  readonly reason: string;
  readonly code: "E-BUDGET" | "E-CAPABILITY";
  readonly estimate?: Estimate;
}

interface PreparedScan {
  readonly metadata: TableMetadata;
  readonly metadataLocation?: string;
  readonly tableUrl: string;
  readonly schema: IcebergRawSchema;
  readonly schemaFields: readonly IcebergSchemaField[];
  readonly snapshotIdBigInt?: bigint;
  readonly snapshotIdText: string;
  readonly timeTravel?: IcebergTimeTravel;
  readonly totalManifests: number;
  readonly prunedManifests: number;
  readonly totalDataFiles: number;
  readonly prunedDataFiles: number;
  readonly retainedDataEntries: readonly ManifestEntry[];
  readonly deleteEntries: readonly ManifestEntry[];
  readonly deleteBytes: number;
  readonly deleteRows: number;
  readonly wholeFileBytes: number;
  estimatedBytes: number;
  estimatedRows: number;
  budgetBasis: IcebergBudgetBasis;
  readonly partitionFilterApplied: boolean;
  readonly normalizedFilter?: IcebergFilter;
  readonly pruningFilter?: ParquetQueryFilter;
  readonly warnings: string[];
  readonly ctx: RequestContext;
  readonly resolver: Resolver;
  readonly unsupported?: EscalationInfo;
}

function encodeS3Key(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function translateStorageUrl(rawUrl: string, s3Endpoint?: string, s3Region?: string): string {
  if (/^s3a?:\/\//i.test(rawUrl)) {
    const rest = rawUrl.slice(rawUrl.indexOf("://") + 3);
    const slash = rest.indexOf("/");
    if (slash === -1) {
      fail("E-NAME", `Invalid S3 URL (missing bucket/key separator): ${rawUrl}`);
    }
    const bucket = rest.slice(0, slash);
    const key = rest.slice(slash + 1);
    if (s3Endpoint) {
      const base = s3Endpoint.replace(/\/+$/, "");
      return `${base}/${encodeURIComponent(bucket)}/${encodeS3Key(key)}`;
    }
    if (s3Region && s3Region !== "us-east-1") {
      return `https://${bucket}.s3.${s3Region}.amazonaws.com/${encodeS3Key(key)}`;
    }
    return translateS3Url(rawUrl);
  }
  return rawUrl;
}

function deriveTableUrlFromMetadata(metadataLocation: string): string {
  const clean = metadataLocation.split(/[?#]/, 1)[0]!;
  const idx = clean.lastIndexOf("/metadata/");
  if (idx > 0) return clean.slice(0, idx);
  const lastSlash = clean.lastIndexOf("/");
  return lastSlash > 0 ? clean.slice(0, lastSlash) : clean;
}

function normalizeTarget(target: IcebergTableTarget, fnName: string): NormalizedTarget {
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (!trimmed || !/^(?:https?|s3a?):\/\//i.test(trimmed)) {
      fail("E-TYPE", `${fnName}() target URL must start with http://, https://, s3://, or s3a://.`);
    }
    const noTrail = trimmed.replace(/\/+$/, "");
    if (METADATA_FILE_RE.test(noTrail)) {
      return { kind: "metadata", metadataLocation: noTrail, tableUrl: deriveTableUrlFromMetadata(noTrail) };
    }
    return { kind: "tableUrl", tableUrl: noTrail };
  }
  if (!isPlainObject(target)) {
    fail("E-TYPE", `${fnName}() target must be a URL string or plain Iceberg table target object.`);
  }
  const obj = target as Record<string, unknown>;
  if (typeof obj["catalogUrl"] === "string") {
    const catalogUrl = obj["catalogUrl"].trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(catalogUrl)) {
      fail("E-TYPE", `${fnName}() catalogUrl must start with http:// or https://.`);
    }
    const rawNs = obj["namespace"];
    const namespaceParts = Array.isArray(rawNs)
      ? rawNs.map((s) => String(s)).filter(Boolean)
      : typeof rawNs === "string" && rawNs.trim().length > 0
        ? rawNs.trim().split(".").filter(Boolean)
        : [];
    if (namespaceParts.length === 0) {
      fail("E-TYPE", `${fnName}() REST catalog target requires a non-empty \`namespace\`.`);
    }
    if (typeof obj["table"] !== "string" || obj["table"].trim().length === 0) {
      fail("E-TYPE", `${fnName}() REST catalog target requires a non-empty \`table\`.`);
    }
    return {
      kind: "rest",
      catalogUrl,
      ...(typeof obj["warehouse"] === "string" ? { warehouse: obj["warehouse"] } : {}),
      ...(typeof obj["prefix"] === "string" ? { prefix: obj["prefix"] } : {}),
      namespaceParts,
      table: obj["table"].trim(),
    };
  }
  if (typeof obj["metadataLocation"] === "string") {
    const metadataLocation = obj["metadataLocation"].trim();
    if (!/^(?:https?|s3a?):\/\//i.test(metadataLocation)) {
      fail("E-TYPE", `${fnName}() metadataLocation must start with http://, https://, s3://, or s3a://.`);
    }
    const tableUrl =
      typeof obj["tableUrl"] === "string" && obj["tableUrl"].trim().length > 0
        ? obj["tableUrl"].trim().replace(/\/+$/, "")
        : deriveTableUrlFromMetadata(metadataLocation);
    return { kind: "metadata", metadataLocation, tableUrl };
  }
  if (typeof obj["tableUrl"] === "string") {
    const tableUrl = obj["tableUrl"].trim().replace(/\/+$/, "");
    if (!/^(?:https?|s3a?):\/\//i.test(tableUrl)) {
      fail("E-TYPE", `${fnName}() tableUrl must start with http://, https://, s3://, or s3a://.`);
    }
    return { kind: "tableUrl", tableUrl };
  }
  fail("E-TYPE", `${fnName}() target requires \`metadataLocation\`, \`tableUrl\`, or \`catalogUrl\` + \`namespace\` + \`table\`.`);
}

function parseTotalFromContentRange(header: string | null): number | undefined {
  if (!header) return undefined;
  const m = /\/(\d+)$/.exec(header.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

async function buildSignedHeaders(
  method: string,
  targetUrl: string,
  baseHeaders: Readonly<Record<string, string>>,
  auth: IcebergRestAuth,
  bearerToken: string | undefined,
  now: Date,
  defaultService: string,
  extra?: Readonly<Record<string, string>>,
): Promise<Headers> {
  const headers = new Headers(baseHeaders);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) headers.set(k, v);
  }
  if (bearerToken && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${bearerToken}`);
  }
  if (auth.kind === "sigv4") {
    await signAwsSigV4(method, targetUrl, headers, "", auth, now, defaultService);
  }
  return headers;
}

function isGzipBytes(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 2) return false;
  const b = new Uint8Array(buf, 0, 2);
  return b[0] === 0x1f && b[1] === 0x8b;
}

const LAKE_GZIP_MAX_OUT = 256 * 1024 * 1024;

async function decompressGzipBytes(buf: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof DecompressionStream !== "function") {
    const inflated = gunzipSync(new Uint8Array(buf), { maxOutputBytes: LAKE_GZIP_MAX_OUT });
    return inflated.buffer.slice(inflated.byteOffset, inflated.byteOffset + inflated.byteLength) as ArrayBuffer;
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(buf.byteLength);
  copy.set(new Uint8Array(buf));
  const writePromise = writer.write(copy).then(() => writer.close());
  writePromise.catch(() => {});
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.byteLength > LAKE_GZIP_MAX_OUT) {
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        fail("E-VALUE", `Gzipped Iceberg metadata exceeds maxOutputBytes (${LAKE_GZIP_MAX_OUT}).`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    fail("E-STREAM-TRUNCATED", `Failed to decompress gzipped Iceberg metadata: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out.buffer;
}

/** Create an HTTP Range-capable `AsyncBuffer` with `HEAD` 403 fallback, SigV4 signing, and byte tracking. */
async function createHttpRangeBuffer(
  rawUrl: string,
  ctx: RequestContext,
  byteLengthHint?: number,
): Promise<AsyncBuffer> {
  const url = translateStorageUrl(rawUrl, ctx.s3Endpoint, ctx.s3Region);
  const signalOpt = ctx.signal ? { signal: ctx.signal } : {};

  let byteLength: number | undefined =
    byteLengthHint !== undefined && Number.isSafeInteger(byteLengthHint) && byteLengthHint >= 0
      ? byteLengthHint
      : undefined;
  let fullBufferPromise: Promise<ArrayBuffer> | undefined;

  if (byteLength === undefined) {
    const headHeaders = await buildSignedHeaders("HEAD", url, ctx.baseHeaders, ctx.storageAuth, ctx.storageBearer, ctx.now, "s3");
    let headRes: Response;
    try {
      headRes = await ctx.fetchFn(url, { method: "HEAD", headers: headHeaders, ...signalOpt });
    } catch (err) {
      fail("E-NETWORK", `HEAD request failed for ${url}: ${err instanceof Error ? err.message : String(err)}`, {
        retryable: true,
        cause: err,
      });
    }
    if (headRes.ok) {
      const rawLen = headRes.headers.get("content-length");
      if (rawLen && /^\d+$/.test(rawLen.trim())) {
        const parsed = Number(rawLen.trim());
        if (Number.isSafeInteger(parsed) && parsed >= 0) byteLength = parsed;
      }
    } else if (headRes.status !== 403 && headRes.status !== 405 && headRes.status !== 501) {
      fail("E-NETWORK", `HEAD ${url} failed with HTTP ${headRes.status}.`, {
        httpStatus: headRes.status,
        retryable: headRes.status >= 500 || headRes.status === 429,
      });
    }
  }

  if (byteLength === undefined) {
    // HEAD returned 403/405/501 or lacked Content-Length -> probe via GET Range: bytes=0-0.
    const probeHeaders = await buildSignedHeaders(
      "GET",
      url,
      ctx.baseHeaders,
      ctx.storageAuth,
      ctx.storageBearer,
      ctx.now,
      "s3",
      { Range: "bytes=0-0" },
    );
    const probeRes = await ctx.fetchFn(url, { method: "GET", headers: probeHeaders, ...signalOpt });
    if (!probeRes.ok) {
      fail("E-NETWORK", `Range probe GET ${url} failed with HTTP ${probeRes.status}.`, {
        httpStatus: probeRes.status,
        retryable: probeRes.status >= 500 || probeRes.status === 429,
      });
    }
    if (probeRes.status === 206) {
      byteLength = parseTotalFromContentRange(probeRes.headers.get("content-range"));
      const probeBuf = await probeRes.arrayBuffer();
      ctx.scannedBytes += probeBuf.byteLength;
    } else if (probeRes.status === 200) {
      const buf = await probeRes.arrayBuffer();
      ctx.scannedBytes += buf.byteLength;
      fullBufferPromise = Promise.resolve(buf);
      byteLength = buf.byteLength;
    }
    if (byteLength === undefined) {
      fail("E-NETWORK", `Server did not expose Content-Length or Content-Range for ${url}.`);
    }
  }

  const totalBytes = byteLength;
  return {
    byteLength: totalBytes,
    async slice(start: number, end?: number): Promise<ArrayBuffer> {
      const lo = Math.max(0, start);
      const hi = end === undefined ? totalBytes : Math.min(totalBytes, end);
      if (hi <= lo) return new ArrayBuffer(0);
      if (fullBufferPromise) {
        const buf = await fullBufferPromise;
        return buf.slice(lo, hi);
      }
      const rangeHeader = `bytes=${lo}-${hi - 1}`;
      const headers = await buildSignedHeaders(
        "GET",
        url,
        ctx.baseHeaders,
        ctx.storageAuth,
        ctx.storageBearer,
        ctx.now,
        "s3",
        { Range: rangeHeader },
      );
      const res = await ctx.fetchFn(url, { method: "GET", headers, ...signalOpt });
      if (!res.ok) {
        fail("E-NETWORK", `HTTP Range ${rangeHeader} for ${url} failed with HTTP ${res.status}.`, {
          httpStatus: res.status,
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      if (res.status === 200) {
        const buf = await res.arrayBuffer();
        ctx.scannedBytes += buf.byteLength;
        fullBufferPromise = Promise.resolve(buf);
        return buf.slice(lo, hi);
      }
      if (res.status === 206) {
        const buf = await res.arrayBuffer();
        ctx.scannedBytes += buf.byteLength;
        return buf;
      }
      fail("E-NETWORK", `Unexpected HTTP status ${res.status} for Range request on ${url}.`);
    },
  };
}

function createEdgeResolver(ctx: RequestContext): Resolver {
  return {
    reader(path: string, byteLength?: number): Promise<AsyncBuffer> {
      const key = `${path}\0${byteLength ?? ""}`;
      let pending = ctx.bufferCache.get(key);
      if (!pending) {
        pending = createHttpRangeBuffer(path, ctx, byteLength).then((buf) => cachedAsyncBuffer(buf));
        ctx.bufferCache.set(key, pending);
      }
      return pending;
    },
  };
}

async function getCachedParquetMetadata(
  scan: PreparedScan,
  filePath: string,
  fileSize?: number,
): Promise<{ readonly asyncBuffer: AsyncBuffer; readonly meta: FileMetaData }> {
  const hint = fileSize !== undefined && fileSize > 0 ? fileSize : undefined;
  const asyncBuffer = await scan.resolver.reader(filePath, hint);
  const key = `${filePath}\0${hint ?? ""}`;
  let pending = scan.ctx.metaCache.get(key);
  if (!pending) {
    const fetchSize = scan.ctx.initialFetchSize ?? DEFAULT_FOOTER_FETCH_BYTES;
    pending = parquetMetadataAsync(asyncBuffer, { initialFetchSize: fetchSize });
    scan.ctx.metaCache.set(key, pending);
  }
  const meta = await pending;
  return { asyncBuffer, meta };
}

async function fetchText(rawUrl: string, ctx: RequestContext): Promise<string> {
  const url = translateStorageUrl(rawUrl, ctx.s3Endpoint, ctx.s3Region);
  const headers = await buildSignedHeaders("GET", url, ctx.baseHeaders, ctx.storageAuth, ctx.storageBearer, ctx.now, "s3");
  const res = await ctx.fetchFn(url, { method: "GET", headers, ...(ctx.signal ? { signal: ctx.signal } : {}) });
  if (!res.ok) {
    fail("E-NETWORK", `GET ${url} failed with HTTP ${res.status}.`, {
      httpStatus: res.status,
      retryable: res.status >= 500 || res.status === 429,
    });
  }
  let buf = await res.arrayBuffer();
  ctx.scannedBytes += buf.byteLength;
  if (isGzipBytes(buf)) {
    buf = await decompressGzipBytes(buf);
  }
  return utf8Decoder.decode(buf);
}

/** Normalize Iceberg v1 metadata JSON into the v2/v3 `TableMetadata` shape expected by `icebird`. */
function normalizeIcebergMetadata(raw: Record<string, unknown>): TableMetadata {
  const formatVersion = Number(raw["format-version"] ?? 1);
  if (!Number.isFinite(formatVersion) || formatVersion < 1) {
    fail("E-IR", `Invalid Iceberg metadata format-version: ${String(raw["format-version"])}.`);
  }
  const cloned = { ...raw } as Record<string, unknown>;
  if (!Array.isArray(cloned["schemas"]) && isPlainObject(cloned["schema"])) {
    const schemaObj = cloned["schema"] as Record<string, unknown>;
    const schemaId = Number(schemaObj["schema-id"] ?? 0);
    cloned["schemas"] = [{ ...schemaObj, type: "struct", "schema-id": schemaId }];
    cloned["current-schema-id"] ??= schemaId;
  }
  if (!Array.isArray(cloned["partition-specs"])) {
    if (Array.isArray(cloned["partition-spec"])) {
      const fields = cloned["partition-spec"] as readonly Record<string, unknown>[];
      cloned["partition-specs"] = [{ "spec-id": 0, fields }];
      cloned["default-spec-id"] ??= 0;
      const maxPid = fields.reduce((m, f) => Math.max(m, Number(f["field-id"] ?? 999)), 999);
      cloned["last-partition-id"] ??= maxPid;
    } else {
      cloned["partition-specs"] = [{ "spec-id": 0, fields: [] }];
      cloned["default-spec-id"] ??= 0;
      cloned["last-partition-id"] ??= 999;
    }
  }
  if (!Array.isArray(cloned["sort-orders"])) {
    cloned["sort-orders"] = [{ "order-id": 0, fields: [] }];
    cloned["default-sort-order-id"] ??= 0;
  }
  cloned["last-sequence-number"] ??= 0;
  cloned["current-schema-id"] ??= 0;
  cloned["default-spec-id"] ??= 0;
  cloned["default-sort-order-id"] ??= 0;
  cloned["last-partition-id"] ??= 999;
  return cloned as unknown as TableMetadata;
}

/** Resolve snapshot selection from `snapshotId`, `asOfMs`, or `asOf` ISO/Date (preserving 64-bit IDs). */
function resolveTimeTravelSnapshot(
  metadata: TableMetadata,
  options: OpenIcebergTableOptions,
): { readonly snapshotIdBigInt?: bigint; readonly snapshotIdText: string; readonly timeTravel?: IcebergTimeTravel } {
  const hasId = options.snapshotId !== undefined;
  const hasMs = options.asOfMs !== undefined;
  const hasAsOf = options.asOf !== undefined;
  const count = Number(hasId) + Number(hasMs) + Number(hasAsOf);
  if (count > 1) {
    fail("E-TYPE", "Specify at most one time-travel option: `snapshotId`, `asOfMs`, or `asOf`.");
  }

  const snapshots = Array.isArray(metadata.snapshots) ? metadata.snapshots : [];
  if (hasId) {
    const raw = options.snapshotId!;
    let targetId: bigint;
    if (typeof raw === "bigint") {
      targetId = raw;
    } else if (typeof raw === "number") {
      if (!Number.isSafeInteger(raw) || raw < 0) {
        fail("E-TYPE", `snapshotId must be a non-negative integer, got ${String(raw)}.`);
      }
      targetId = BigInt(raw);
    } else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
      targetId = BigInt(raw.trim());
    } else {
      fail("E-TYPE", `snapshotId must be a non-negative integer string, number, or bigint.`);
    }
    if (targetId < 0n) fail("E-TYPE", `snapshotId must be non-negative, got ${targetId.toString()}.`);
    const found = snapshots.find((s) => BigInt(s["snapshot-id"]) === targetId);
    if (!found) {
      fail("E-VALUE", `Iceberg snapshot ${targetId.toString()} was not found in table metadata.`);
    }
    return {
      snapshotIdBigInt: targetId,
      snapshotIdText: targetId.toString(),
      timeTravel: { snapshotId: targetId },
    };
  }

  if (hasMs || hasAsOf) {
    let targetMs: number;
    if (hasMs) {
      const ms = typeof options.asOfMs === "bigint" ? Number(options.asOfMs) : options.asOfMs!;
      if (typeof ms !== "number" || !Number.isFinite(ms) || !Number.isInteger(ms) || ms < 0) {
        fail("E-TYPE", `asOfMs must be a non-negative integer epoch millisecond timestamp.`);
      }
      targetMs = ms;
    } else {
      const val = options.asOf!;
      const ms = val instanceof Date ? val.getTime() : Date.parse(val);
      if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
        fail("E-TYPE", `asOf must be a valid Date or ISO-8601 timestamp string.`);
      }
      targetMs = Math.trunc(ms);
    }

    const log = Array.isArray(metadata["snapshot-log"]) ? metadata["snapshot-log"] : [];
    let chosenId: bigint | undefined;
    let bestTs = -1;
    for (const entry of log) {
      const ts = Number(entry["timestamp-ms"]);
      if (ts <= targetMs && ts >= bestTs) {
        const sid = BigInt(entry["snapshot-id"]);
        if (snapshots.some((s) => BigInt(s["snapshot-id"]) === sid)) {
          bestTs = ts;
          chosenId = sid;
        }
      }
    }
    if (chosenId === undefined) {
      let bestSeq = -1n;
      for (const s of snapshots) {
        const ts = Number(s["timestamp-ms"]);
        const seq = BigInt(s["sequence-number"] ?? 0);
        if (ts <= targetMs && (ts > bestTs || (ts === bestTs && seq > bestSeq))) {
          bestTs = ts;
          bestSeq = seq;
          chosenId = BigInt(s["snapshot-id"]);
        }
      }
    }
    if (chosenId === undefined) {
      fail("E-VALUE", `No Iceberg snapshot existed at or before timestampMs=${targetMs}.`);
    }
    return {
      snapshotIdBigInt: chosenId,
      snapshotIdText: chosenId.toString(),
      timeTravel: { timestampMs: targetMs },
    };
  }

  const cur = metadata["current-snapshot-id"];
  if (cur == null || BigInt(cur) < 0n) {
    return { snapshotIdBigInt: undefined, snapshotIdText: "" };
  }
  const curId = BigInt(cur);
  return { snapshotIdBigInt: curId, snapshotIdText: curId.toString() };
}

function buildSchemaFields(schema: IcebergRawSchema): readonly IcebergSchemaField[] {
  return Object.freeze(
    schema.fields.map((f) => {
      const mapped = mapIcebergType(f.type);
      const isNullable =
        f.required !== true &&
        mapped.dtype.kind !== "array" &&
        mapped.dtype.kind !== "map" &&
        mapped.dtype.kind !== "tuple";
      const dtype: ChDtype = isNullable ? { kind: "nullable", inner: mapped.dtype } : mapped.dtype;
      const typeText = isNullable ? `Nullable(${mapped.typeText})` : mapped.typeText;
      return Object.freeze({
        id: f.id,
        name: f.name,
        required: f.required === true,
        icebergType: f.type,
        dtype,
        typeText,
        ...(f.doc ? { doc: f.doc } : {}),
      });
    }),
  );
}

function parseSignedBeBigInt(bytes: Uint8Array): bigint {
  if (bytes.byteLength === 0) return 0n;
  let value = 0n;
  for (let i = 0; i < bytes.byteLength; i++) value = (value << 8n) | BigInt(bytes[i]!);
  return BigInt.asIntN(bytes.byteLength * 8, value);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

function bytesToUuid(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function parseDecimalString(raw: string, scale: number): bigint {
  const s = raw.trim();
  const neg = s.startsWith("-");
  const unsigned = neg || s.startsWith("+") ? s.slice(1) : s;
  const expIdx = unsigned.search(/[eE]/);
  const mantissa = expIdx >= 0 ? unsigned.slice(0, expIdx) : unsigned;
  const exp = expIdx >= 0 ? Number(unsigned.slice(expIdx + 1)) : 0;
  const [intPart = "0", fracPart = ""] = mantissa.split(".");
  const digits = `${intPart}${fracPart}`.replace(/^0+(?=\d)/, "") || "0";
  const shift = scale + exp - fracPart.length;
  let mag: bigint;
  if (shift >= 0) {
    mag = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const drop = -shift;
    if (drop >= digits.length) {
      mag = 0n;
    } else {
      mag = BigInt(digits.slice(0, digits.length - drop));
    }
  }
  return neg && mag !== 0n ? -mag : mag;
}

function normalizeIcebergValue(rawVal: unknown, dtype: ChDtype): unknown {
  if (rawVal === null || rawVal === undefined) {
    if (dtype.kind === "array") return Object.freeze([]);
    if (dtype.kind === "map") return new Map<unknown, unknown>();
    if (dtype.kind === "tuple") {
      return Object.freeze(dtype.elements.map((el) => normalizeIcebergValue(null, el.dtype)));
    }
    return null;
  }
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  switch (base.kind) {
    case "bool":
      return Boolean(rawVal);
    case "int": {
      if (base.bits === 64) {
        if (typeof rawVal === "bigint") return base.signed ? BigInt.asIntN(64, rawVal) : BigInt.asUintN(64, rawVal);
        if (typeof rawVal === "number") return base.signed ? BigInt(Math.trunc(rawVal)) : BigInt.asUintN(64, BigInt(Math.trunc(rawVal)));
        if (typeof rawVal === "string") return BigInt(rawVal);
      }
      return typeof rawVal === "bigint" ? Number(rawVal) : Number(rawVal);
    }
    case "float":
      return typeof rawVal === "bigint" ? Number(rawVal) : Number(rawVal);
    case "decimal": {
      if (isDecimalValue(rawVal)) {
        if (rawVal.scale === base.scale) return rawVal.unscaled;
        return parseDecimalString(formatDecimal(rawVal.unscaled, rawVal.scale), base.scale);
      }
      if (typeof rawVal === "bigint") return rawVal;
      if (typeof rawVal === "number") return parseDecimalString(String(rawVal), base.scale);
      if (typeof rawVal === "string") return parseDecimalString(rawVal, base.scale);
      if (rawVal instanceof Uint8Array) return parseSignedBeBigInt(rawVal);
      return rawVal;
    }
    case "date": {
      if (isDateValue(rawVal)) return BigInt(rawVal.days);
      if (rawVal instanceof Date) return BigInt(Math.floor(rawVal.getTime() / 86_400_000));
      if (typeof rawVal === "number") return BigInt(Math.trunc(rawVal));
      if (typeof rawVal === "bigint") return rawVal;
      return rawVal;
    }
    case "datetime64": {
      const prec: DateTimePrecision = base.precision;
      if (isInstantValue(rawVal)) {
        if (rawVal.precision === prec) return rawVal.ticks;
        if (rawVal.precision < prec) return rawVal.ticks * 10n ** BigInt(prec - rawVal.precision);
        return rawVal.ticks / 10n ** BigInt(rawVal.precision - prec);
      }
      if (rawVal instanceof Date) {
        return BigInt(rawVal.getTime()) * 10n ** BigInt(Math.max(0, prec - 3));
      }
      if (typeof rawVal === "bigint") return rawVal;
      if (typeof rawVal === "number") return BigInt(Math.trunc(rawVal));
      return rawVal;
    }
    case "uuid": {
      if (typeof rawVal === "string") return rawVal;
      if (rawVal instanceof Uint8Array) return bytesToUuid(rawVal);
      return String(rawVal);
    }
    case "string": {
      if (typeof rawVal === "string") return rawVal;
      if (rawVal instanceof Uint8Array) return rawVal;
      if (typeof rawVal === "object") {
        return JSON.stringify(rawVal, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
      }
      return String(rawVal);
    }
    case "array": {
      if (!Array.isArray(rawVal)) return Object.freeze([]);
      return Object.freeze(rawVal.map((item) => normalizeIcebergValue(item, base.item)));
    }
    case "tuple": {
      if (Array.isArray(rawVal)) {
        return Object.freeze(base.elements.map((el, i) => normalizeIcebergValue(rawVal[i], el.dtype)));
      }
      if (typeof rawVal === "object") {
        const rec = rawVal as Record<string, unknown>;
        return Object.freeze(
          base.elements.map((el, i) => normalizeIcebergValue(el.name !== undefined ? rec[el.name] : rec[String(i)], el.dtype)),
        );
      }
      return rawVal;
    }
    case "map": {
      const out = new Map<unknown, unknown>();
      if (rawVal instanceof Map) {
        for (const [k, v] of rawVal.entries()) {
          out.set(normalizeIcebergValue(k, base.key), normalizeIcebergValue(v, base.value));
        }
        return out;
      }
      if (Array.isArray(rawVal)) {
        for (const entry of rawVal) {
          if (Array.isArray(entry) && entry.length >= 2) {
            out.set(normalizeIcebergValue(entry[0], base.key), normalizeIcebergValue(entry[1], base.value));
          } else if (entry && typeof entry === "object" && "key" in (entry as Record<string, unknown>)) {
            const e = entry as { readonly key: unknown; readonly value: unknown };
            out.set(normalizeIcebergValue(e.key, base.key), normalizeIcebergValue(e.value, base.value));
          }
        }
        return out;
      }
      if (typeof rawVal === "object") {
        for (const [k, v] of Object.entries(rawVal as Record<string, unknown>)) {
          out.set(normalizeIcebergValue(k, base.key), normalizeIcebergValue(v, base.value));
        }
        return out;
      }
      return out;
    }
    default:
      return rawVal;
  }
}

function dtypeToTypeSpec(dtype: ChDtype): TypeSpecImpl {
  if (dtype.kind === "nullable") {
    return wrapNullableSpec(dtypeToTypeSpec(dtype.inner));
  }
  switch (dtype.kind) {
    case "bool":
      return t.Bool as unknown as TypeSpecImpl;
    case "int":
      if (dtype.bits === 8) return (dtype.signed ? t.Int8 : t.UInt8) as unknown as TypeSpecImpl;
      if (dtype.bits === 16) return (dtype.signed ? t.Int16 : t.UInt16) as unknown as TypeSpecImpl;
      if (dtype.bits === 32) return (dtype.signed ? t.Int32 : t.UInt32) as unknown as TypeSpecImpl;
      return (dtype.signed ? t.Int64 : t.UInt64) as unknown as TypeSpecImpl;
    case "float":
      return (dtype.bits === 32 ? t.Float32 : t.Float64) as unknown as TypeSpecImpl;
    case "decimal":
      return t.Decimal(dtype.precision, dtype.scale) as unknown as TypeSpecImpl;
    case "date":
      return (dtype.wide ? t.Date32 : t.Date) as unknown as TypeSpecImpl;
    case "datetime64":
      return (dtype.timezone ? t.DateTime64(dtype.precision, dtype.timezone) : t.DateTime64(dtype.precision)) as unknown as TypeSpecImpl;
    case "uuid":
      return t.UUID as unknown as TypeSpecImpl;
    case "string":
      return (dtype.fixed ? t.FixedString(dtype.fixed) : t.String) as unknown as TypeSpecImpl;
    case "array":
      return t.Array(dtypeToTypeSpec(dtype.item) as never) as unknown as TypeSpecImpl;
    case "map":
      return t.Map(dtypeToTypeSpec(dtype.key) as never, dtypeToTypeSpec(dtype.value) as never) as unknown as TypeSpecImpl;
    case "tuple": {
      if (dtype.elements.length === 0) return t.String as unknown as TypeSpecImpl;
      const validNames = dtype.elements.every((el) => typeof el.name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(el.name));
      if (validNames) {
        const named: Record<string, TypeSpecImpl> = {};
        for (const el of dtype.elements) named[el.name!] = dtypeToTypeSpec(el.dtype);
        return (t.Tuple as unknown as (fields: Record<string, TypeSpecImpl>) => TypeSpecImpl)(named);
      }
      return (t.Tuple as unknown as (...els: TypeSpecImpl[]) => TypeSpecImpl)(
        ...dtype.elements.map((el) => dtypeToTypeSpec(el.dtype)),
      );
    }
    default:
      return t.String as unknown as TypeSpecImpl;
  }
}

function schemaFieldsToSpec(fields: readonly IcebergSchemaField[]): SchemaSpec {
  const out: Record<string, TypeSpecImpl> = {};
  for (const f of fields) out[f.name] = dtypeToTypeSpec(f.dtype);
  return out as unknown as SchemaSpec;
}

function makeTableFromRows(
  selectedFields: readonly IcebergSchemaField[],
  rows: readonly Record<string, unknown>[],
  metaId: string,
): Table<DynamicSchema> {
  const metaCols: ResultColumn[] = selectedFields.map((f) =>
    Object.freeze({ name: f.name, typeText: f.typeText, dtype: f.dtype }),
  );
  const colsInit: ColumnInit[] = selectedFields.map((f, idx) => {
    const values = rows.map((row) => normalizeIcebergValue(row[f.name], f.dtype));
    return buildColumn(metaCols[idx]!, values);
  });
  const resultMeta: ResultMeta = Object.freeze({
    queryId: metaId,
    planHash: metaId,
    complete: true,
    order: "total" as const,
    approximate: Object.freeze([]),
    cache: "none" as const,
    advice: Object.freeze([]),
    ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
  });
  return new TableImpl(rows.length, colsInit, resultMeta) as unknown as Table<DynamicSchema>;
}

function wrapIcebergLocalFrame(
  localFrame: LocalFrame<DynamicSchema>,
  table: Table<DynamicSchema>,
  stats: IcebergScanStats,
): IcebergLocalFrame<DynamicSchema> {
  const extras: Readonly<Record<string, unknown>> = Object.freeze({
    snapshotId: stats.snapshotId,
    formatVersion: stats.formatVersion,
    ...(stats.metadataLocation !== undefined ? { metadataLocation: stats.metadataLocation } : {}),
    tableUrl: stats.tableUrl,
    schema: stats.schema,
    totalManifests: stats.totalManifests,
    prunedManifests: stats.prunedManifests,
    totalDataFiles: stats.totalDataFiles,
    prunedDataFiles: stats.prunedDataFiles,
    scannedDataFiles: stats.scannedDataFiles,
    scannedBytes: stats.scannedBytes,
    rowCount: stats.rowCount,
    partitionFilterApplied: stats.partitionFilterApplied,
    warnings: stats.warnings,
    stats,
    table,
  });

  // Use a frozen shadow target with the exact own properties of localFrame + extras (omitting "then")
  // so Object.keys(), {...lf}, Object.getOwnPropertyDescriptor(), and util.inspect() satisfy ECMA-262 invariants.
  const shadow = Object.create(Object.getPrototypeOf(localFrame)) as Record<PropertyKey, unknown>;
  const baseDescs = Object.getOwnPropertyDescriptors(localFrame as unknown as object);
  for (const key of Reflect.ownKeys(baseDescs)) {
    if (key === "then") continue;
    const desc = baseDescs[key as keyof typeof baseDescs]!;
    if ("value" in desc) {
      const boundVal = typeof desc.value === "function" ? desc.value.bind(localFrame) : desc.value;
      Object.defineProperty(shadow, key, { ...desc, value: boundVal });
    } else {
      Object.defineProperty(shadow, key, {
        value: Reflect.get(localFrame as unknown as object, key, localFrame),
        writable: false,
        enumerable: Boolean(desc.enumerable),
        configurable: false,
      });
    }
  }
  for (const [key, value] of Object.entries(extras)) {
    Object.defineProperty(shadow, key, { value, writable: false, enumerable: true, configurable: false });
  }
  for (const sym of [Symbol.for("nodejs.util.inspect.custom"), Symbol.for("Deno.customInspect"), Symbol.for("Jupyter.display")]) {
    const fn = Reflect.get(localFrame as unknown as object, sym, localFrame);
    if (typeof fn === "function") {
      Object.defineProperty(shadow, sym, { value: fn.bind(localFrame), writable: false, enumerable: false, configurable: false });
    }
  }
  Object.freeze(shadow);

  const proxy = new Proxy(shadow, {
    get(_target, prop) {
      if (prop === "then") return undefined;
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(extras, prop)) {
        return extras[prop];
      }
      const val = Reflect.get(localFrame as unknown as object, prop, localFrame);
      return typeof val === "function" ? val.bind(localFrame) : val;
    },
  });
  registerLocalFrameAlias(proxy, localFrame as unknown as object);
  return proxy as unknown as IcebergLocalFrame<DynamicSchema>;
}

/** Load Iceberg table metadata via REST catalog, direct metadata location, or `version-hint.text`. */
async function loadIcebergTableMetadata(
  norm: NormalizedTarget,
  options: OpenIcebergTableOptions,
  fetchFn: typeof globalThis.fetch,
  now: Date,
): Promise<{
  readonly metadata: TableMetadata;
  readonly metadataLocation?: string;
  readonly tableUrl: string;
  readonly ctx: RequestContext;
}> {
  const auth: IcebergRestAuth = options.auth ?? { kind: "none" };
  const baseHeaders: Readonly<Record<string, string>> = options.headers ?? {};
  const signalOpt = options.signal ? { signal: options.signal } : {};

  let catalogBearer: string | undefined = auth.kind === "bearer" ? auth.token : undefined;
  if (auth.kind === "oauth2" && norm.kind === "rest") {
    catalogBearer = await resolveOAuth2Token(auth, norm.catalogUrl!, fetchFn, options.signal);
  }

  let s3Endpoint = options.s3Endpoint;
  let storageAuth: IcebergRestAuth = options.storageAuth ?? auth;
  let storageBearer: string | undefined = options.storageAuth
    ? options.storageAuth.kind === "bearer"
      ? options.storageAuth.token
      : undefined
    : catalogBearer;

  if (options.storageAuth?.kind === "oauth2" && norm.kind === "rest") {
    storageBearer = await resolveOAuth2Token(options.storageAuth, norm.catalogUrl!, fetchFn, options.signal);
  } else if (!options.storageAuth && auth.kind === "oauth2" && norm.kind !== "rest") {
    fail("E-CAPABILITY", "OAuth2 auth requires a REST catalog target (`catalogUrl`) or explicit `storageAuth`.");
  }

  if (norm.kind === "rest") {
    const restGet = async (
      endpointUrl: string,
      allow404 = false,
      extraHeaders?: Readonly<Record<string, string>>,
    ): Promise<string | undefined> => {
      const mergedExtra: Record<string, string> = { accept: "application/json", ...extraHeaders };
      const headers = await buildSignedHeaders(
        "GET",
        endpointUrl,
        baseHeaders,
        auth,
        catalogBearer,
        now,
        /(^|\.)s3tables\./i.test(new URL(endpointUrl).hostname) ? "s3tables" : "execute-api",
        mergedExtra,
      );
      const res = await fetchFn(endpointUrl, { method: "GET", headers, ...signalOpt });
      if (allow404 && (res.status === 404 || res.status === 405)) return undefined;
      if (!res.ok) {
        fail("E-NETWORK", `Iceberg REST GET ${endpointUrl} failed with HTTP ${res.status}.`, {
          httpStatus: res.status,
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      return res.text();
    };

    const configUrl = norm.warehouse
      ? `${norm.catalogUrl}/v1/config?warehouse=${encodeURIComponent(norm.warehouse)}`
      : `${norm.catalogUrl}/v1/config`;
    const configText = await restGet(configUrl, true);
    const configObj = configText ? (parseIcebergJson(configText) as { defaults?: Record<string, string>; overrides?: Record<string, string> }) : undefined;
    const rawPrefix = norm.prefix ?? configObj?.overrides?.["prefix"] ?? configObj?.defaults?.["prefix"] ?? "";
    const cleanPrefix = encodeIcebergRestPrefix(rawPrefix);
    const apiBase = cleanPrefix ? `${norm.catalogUrl}/v1/${cleanPrefix}` : `${norm.catalogUrl}/v1`;
    const nsKey = encodeURIComponent(norm.namespaceParts!.join("\x1f"));
    const tblKey = encodeURIComponent(norm.table!);
    const hasCustomDelegation = Object.keys(baseHeaders).some((k) => k.toLowerCase() === "x-iceberg-access-delegation");
    const wantVended = options.preferCatalogConfig !== false && !options.storageAuth && !hasCustomDelegation;
    const tblText = await restGet(
      `${apiBase}/namespaces/${nsKey}/tables/${tblKey}`,
      false,
      wantVended ? { "X-Iceberg-Access-Delegation": "vended-credentials" } : undefined,
    );
    const tblResp = parseIcebergJson(tblText!) as {
      readonly "metadata-location"?: string;
      readonly metadata?: Record<string, unknown>;
      readonly config?: Readonly<Record<string, string>>;
      readonly "storage-credentials"?: readonly IcebergStorageCredentialEntry[];
    };

    const rawLoc =
      (tblResp.metadata && typeof tblResp.metadata["location"] === "string"
        ? (tblResp.metadata["location"] as string)
        : undefined) ?? tblResp["metadata-location"];
    const hints = resolveIcebergStorageHints(configObj, tblResp.config, tblResp["storage-credentials"], rawLoc);

    if (options.preferCatalogConfig !== false) {
      if (!s3Endpoint && hints.s3Endpoint) {
        s3Endpoint = hints.s3Endpoint;
      }
      if (!options.storageAuth && hints.vendedSigV4) {
        const region =
          hints.s3Region ?? (auth.kind === "sigv4" ? auth.region : "us-east-1");
        storageAuth = { ...hints.vendedSigV4, region };
        storageBearer = undefined;
      }
    }

    const s3Region =
      (options.preferCatalogConfig !== false ? hints.s3Region : undefined) ??
      (storageAuth.kind === "sigv4" ? storageAuth.region : undefined);

    const ctx: RequestContext = {
      fetchFn,
      baseHeaders,
      storageAuth,
      storageBearer,
      s3Endpoint,
      ...(s3Region ? { s3Region } : {}),
      signal: options.signal,
      now,
      ...(options.initialFetchSize !== undefined ? { initialFetchSize: options.initialFetchSize } : {}),
      bufferCache: new Map(),
      metaCache: new Map(),
      scannedBytes: 0,
    };

    const metadataLocation = tblResp["metadata-location"];
    if (tblResp.metadata && isPlainObject(tblResp.metadata)) {
      const metadata = normalizeIcebergMetadata(tblResp.metadata);
      const tableUrl = (metadata.location || (metadataLocation ? deriveTableUrlFromMetadata(metadataLocation) : norm.catalogUrl!)).replace(/\/+$/, "");
      return { metadata, ...(metadataLocation ? { metadataLocation } : {}), tableUrl, ctx };
    }
    if (metadataLocation) {
      const rawJson = await fetchText(metadataLocation, ctx);
      const metadata = normalizeIcebergMetadata(parseIcebergJson(rawJson) as Record<string, unknown>);
      const tableUrl = (metadata.location || deriveTableUrlFromMetadata(metadataLocation)).replace(/\/+$/, "");
      return { metadata, metadataLocation, tableUrl, ctx };
    }
    fail("E-IR", `Iceberg REST loadTable response for ${norm.namespaceParts!.join(".")}.${norm.table} omitted both metadata and metadata-location.`);
  }

  const s3Region = storageAuth.kind === "sigv4" ? storageAuth.region : undefined;
  const ctx: RequestContext = {
    fetchFn,
    baseHeaders,
    storageAuth,
    storageBearer,
    s3Endpoint,
    ...(s3Region ? { s3Region } : {}),
    signal: options.signal,
    now,
    ...(options.initialFetchSize !== undefined ? { initialFetchSize: options.initialFetchSize } : {}),
    bufferCache: new Map(),
    metaCache: new Map(),
    scannedBytes: 0,
  };

  if (norm.kind === "metadata") {
    const rawJson = await fetchText(norm.metadataLocation!, ctx);
    const metadata = normalizeIcebergMetadata(parseIcebergJson(rawJson) as Record<string, unknown>);
    const tableUrl = (metadata.location || norm.tableUrl!).replace(/\/+$/, "");
    return { metadata, metadataLocation: norm.metadataLocation, tableUrl, ctx };
  }

  // Table root URL: resolve via `metadata/version-hint.text`.
  const hintUrl = `${norm.tableUrl}/metadata/version-hint.text`;
  const hintText = (await fetchText(hintUrl, ctx)).trim();
  if (!/^\d+$/.test(hintText)) {
    fail("E-IR", `Invalid Iceberg version-hint.text content at ${hintUrl}: ${JSON.stringify(hintText)}.`);
  }
  const metadataLocation = `${norm.tableUrl}/metadata/v${hintText}.metadata.json`;
  const rawJson = await fetchText(metadataLocation, ctx);
  const metadata = normalizeIcebergMetadata(parseIcebergJson(rawJson) as Record<string, unknown>);
  const tableUrl = (metadata.location || norm.tableUrl!).replace(/\/+$/, "");
  return { metadata, metadataLocation, tableUrl, ctx };
}

function toScanStats(scan: PreparedScan, rowCount: number, escalated?: boolean): IcebergScanStats {
  return Object.freeze({
    snapshotId: scan.snapshotIdText,
    formatVersion: Number(scan.metadata["format-version"]),
    ...(scan.metadataLocation !== undefined ? { metadataLocation: scan.metadataLocation } : {}),
    tableUrl: scan.tableUrl,
    schema: scan.schemaFields,
    totalManifests: scan.totalManifests,
    prunedManifests: scan.prunedManifests,
    totalDataFiles: scan.totalDataFiles,
    prunedDataFiles: scan.prunedDataFiles,
    scannedDataFiles: scan.retainedDataEntries.length,
    scannedBytes: escalated ? scan.estimatedBytes : scan.ctx.scannedBytes,
    wholeFileBytes: scan.wholeFileBytes,
    estimatedScanBytes: scan.estimatedBytes,
    budgetBasis: scan.budgetBasis,
    rowCount,
    partitionFilterApplied: scan.partitionFilterApplied,
    warnings: Object.freeze([...scan.warnings]),
    ...(escalated ? { escalated: true } : {}),
  });
}

const EXACT_PARQUET_PARSERS = {
  dateFromDays: (days: number): number => days,
  timestampFromMilliseconds: (millis: bigint): bigint => millis,
  timestampFromMicroseconds: (micros: bigint): bigint => micros,
  timestampFromNanoseconds: (nanos: bigint): bigint => nanos,
  uuidFromBytes: (bytes: Uint8Array): string => bytesToUuid(bytes),
  geometryFromBytes: (bytes: Uint8Array): Uint8Array => bytes,
  geographyFromBytes: (bytes: Uint8Array): Uint8Array => bytes,
};

const VALID_FILTER_OPS = /* @__PURE__ */ new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$in", "$nin", "$not"]);
const VALID_COMBINATORS = /* @__PURE__ */ new Set(["$and", "$or", "$nor"]);

function resolveSchemaFieldDtype(
  fieldPath: string,
  schemaFields: readonly IcebergSchemaField[],
): { readonly topField: IcebergSchemaField; readonly dtype: ChDtype; readonly segments: readonly string[] } {
  const parts = fieldPath.split(".");
  const topName = parts[0]!;
  const field = schemaFields.find((f) => f.name === topName);
  if (!field) {
    fail("E-NAME", `Iceberg filter references unknown column ${JSON.stringify(fieldPath)}.`, {
      suggestion: `Available columns: ${schemaFields.map((f) => f.name).join(", ")}`,
    });
  }
  let cur: ChDtype = field.dtype;
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    const base = cur.kind === "nullable" ? cur.inner : cur;
    if (base.kind !== "tuple") {
      fail("E-TYPE", `Iceberg filter path ${JSON.stringify(fieldPath)} traverses non-struct column ${JSON.stringify(parts.slice(0, i).join("."))}.`);
    }
    const found = base.elements.find((el) => el.name === seg);
    if (!found) {
      fail("E-NAME", `Iceberg struct column ${JSON.stringify(parts.slice(0, i).join("."))} has no field ${JSON.stringify(seg)}.`);
    }
    cur = found.dtype;
  }
  return { topField: field, dtype: cur, segments: parts };
}

function isScalarFilterLiteral(v: unknown): boolean {
  return (
    v === null ||
    v === undefined ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    v instanceof Date ||
    v instanceof Uint8Array ||
    isDateValue(v) ||
    isDecimalValue(v) ||
    isInstantValue(v)
  );
}

/** Validate filter operators upfront and desugar sibling keys next to `$and`/`$or`/`$nor` into explicit `$and`. */
function normalizeIcebergFilter(
  filter: IcebergFilter,
  schemaFields: readonly IcebergSchemaField[],
): IcebergFilter {
  if (!isPlainObject(filter)) {
    fail("E-TYPE", "Iceberg `filter` must be a plain object.");
  }
  const clauses: IcebergFilter[] = [];
  for (const [key, val] of Object.entries(filter)) {
    if (key.startsWith("$")) {
      if (!VALID_COMBINATORS.has(key)) {
        fail("E-CAPABILITY", `Iceberg filter combinator ${JSON.stringify(key)} is not supported.`);
      }
      if (!Array.isArray(val)) {
        fail("E-TYPE", `Iceberg filter \`${key}\` must be an array.`);
      }
      const subs = val.map((sub) => normalizeIcebergFilter(sub as IcebergFilter, schemaFields));
      clauses.push({ [key]: subs } as IcebergFilter);
    } else {
      resolveSchemaFieldDtype(key, schemaFields);
      const normCond = normalizeFilterCondition(val, key);
      clauses.push({ [key]: normCond });
    }
  }
  if (clauses.length === 0) return {};
  if (clauses.length === 1) return clauses[0]!;
  // If any key is a logical combinator alongside siblings, wrap in `$and` so hyparquet never drops siblings.
  const hasCombinator = clauses.some((c) => Object.keys(c).some((k) => k.startsWith("$")));
  if (hasCombinator) {
    return { $and: clauses };
  }
  const merged: Record<string, unknown> = {};
  for (const c of clauses) Object.assign(merged, c);
  return merged as IcebergFilter;
}

function normalizeFilterCondition(condition: unknown, fieldPath: string): unknown {
  if (isScalarFilterLiteral(condition)) return condition;
  const rec = condition as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [op, target] of Object.entries(rec)) {
    if (!VALID_FILTER_OPS.has(op)) {
      fail("E-CAPABILITY", `Iceberg filter operator ${JSON.stringify(op)} on ${JSON.stringify(fieldPath)} is not supported.`, {
        suggestion: "Express custom predicates inside the adaptiveExecute() query builder callback.",
      });
    }
    if (op === "$in" || op === "$nin") {
      if (!Array.isArray(target)) fail("E-TYPE", `Iceberg filter ${op} on ${JSON.stringify(fieldPath)} requires an array.`);
      out[op] = target;
    } else if (op === "$not") {
      out[op] = normalizeFilterCondition(target, fieldPath);
    } else {
      out[op] = target;
    }
  }
  return out;
}

function parseIsoDateDays(text: string): bigint | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return undefined;
  return daysFromCivil(BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!));
}

function parseIsoInstantTicks(text: string, precision: number): bigint | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text.trim());
  if (!m) return undefined;
  const days = daysFromCivil(BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!));
  const hh = BigInt(m[4]!);
  const mm = BigInt(m[5]!);
  const ss = BigInt(m[6] ?? "0");
  const fracRaw = m[7] ?? "";
  const zone = m[8] ?? "Z";
  let offsetSec = 0n;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1n : 1n;
    const digits = zone.slice(1).replace(":", "");
    offsetSec = sign * (BigInt(digits.slice(0, 2)) * 3600n + BigInt(digits.slice(2, 4)) * 60n);
  }
  const utcSec = days * 86_400n + hh * 3600n + mm * 60n + ss - offsetSec;
  const scale = 10n ** BigInt(precision);
  const fracPadded = fracRaw.padEnd(precision, "0").slice(0, precision);
  return utcSec * scale + (precision > 0 ? BigInt(fracPadded) : 0n);
}

interface ExactDecimal {
  readonly __exactDec: true;
  readonly unscaled: bigint;
  readonly scale: number;
}

function isExactDecimal(v: unknown): v is ExactDecimal {
  return typeof v === "object" && v !== null && (v as { __exactDec?: unknown }).__exactDec === true;
}

/** Parse a finite decimal string with ZERO rounding/truncation (supports scientific notation). */
function parseExactDecimal(raw: string): ExactDecimal | undefined {
  const s = raw.trim();
  const m = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return undefined;
  const neg = m[1] === "-";
  const intPart = m[2] ?? "0";
  const fracPart = m[3] ?? m[4] ?? "";
  const exp = m[5] ? Number(m[5]) : 0;
  if (!Number.isSafeInteger(exp)) return undefined;
  const digits = `${intPart}${fracPart}`.replace(/^0+(?=\d)/, "") || "0";
  const shift = exp - fracPart.length;
  let unscaled: bigint;
  let scale: number;
  if (shift >= 0) {
    unscaled = BigInt(digits) * 10n ** BigInt(shift);
    scale = 0;
  } else {
    unscaled = BigInt(digits);
    scale = -shift;
  }
  if (neg && unscaled !== 0n) unscaled = -unscaled;
  return { __exactDec: true, unscaled, scale };
}

function compareExactDecimals(a: ExactDecimal, b: ExactDecimal): number {
  if (a.scale === b.scale) return a.unscaled < b.unscaled ? -1 : a.unscaled > b.unscaled ? 1 : 0;
  if (a.scale < b.scale) {
    const sa = a.unscaled * 10n ** BigInt(b.scale - a.scale);
    return sa < b.unscaled ? -1 : sa > b.unscaled ? 1 : 0;
  }
  const sb = b.unscaled * 10n ** BigInt(a.scale - b.scale);
  return a.unscaled < sb ? -1 : a.unscaled > sb ? 1 : 0;
}

function cmpBigIntToNumber(bi: bigint, n: number): number | null {
  if (Number.isNaN(n)) return null;
  if (!Number.isFinite(n)) return n > 0 ? -1 : 1;
  const fl = Math.floor(n);
  const f = BigInt(fl);
  if (bi < f) return -1;
  if (bi > f) return 1;
  return n === fl ? 0 : -1;
}

const LAKE_UTF8_ENC = new TextEncoder();

function compareUint8Arrays(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < n; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return a.byteLength < b.byteLength ? -1 : a.byteLength > b.byteLength ? 1 : 0;
}

/** Convert a literal to a Parquet/icebird-compatible pruning value, or `undefined` if not safely prunable. */
function toPruningScalar(val: unknown, dtype: ChDtype, op: "$eq" | "$gt" | "$gte" | "$lt" | "$lte"): unknown {
  if (val === null || val === undefined) return undefined;
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  switch (base.kind) {
    case "bool":
      return typeof val === "boolean" ? val : undefined;
    case "int": {
      if (typeof val === "bigint") return base.bits === 64 ? val : Number(val);
      if (typeof val === "number" && Number.isFinite(val)) {
        if (Number.isInteger(val)) return base.bits === 64 ? BigInt(val) : val;
        if (op === "$eq") return undefined;
        // Exact integer boundary for fractional bounds:
        // x < 5.5  <=> x < 6  (ceil); x >= 5.5 <=> x >= 6 (ceil)
        // x <= 5.5 <=> x <= 5 (floor); x > 5.5 <=> x > 5 (floor)
        const bound = op === "$lt" || op === "$gte" ? Math.ceil(val) : Math.floor(val);
        return base.bits === 64 ? BigInt(bound) : bound;
      }
      return undefined;
    }
    case "float":
      return typeof val === "number" && !Number.isNaN(val) ? val : undefined;
    case "string":
    case "uuid":
      return typeof val === "string" ? val : undefined;
    case "date": {
      if (val instanceof Date) return Number.isFinite(val.getTime()) ? val : undefined;
      if (isDateValue(val)) return new Date(val.days * 86_400_000);
      if (typeof val === "string") {
        const d = parseIsoDateDays(val);
        return d !== undefined ? new Date(Number(d) * 86_400_000) : undefined;
      }
      if (typeof val === "number" && Number.isFinite(val)) return new Date(Math.trunc(val) * 86_400_000);
      return undefined;
    }
    case "datetime64": {
      let ms: number | undefined;
      let hasSubMs = false;
      if (val instanceof Date) {
        ms = val.getTime();
      } else if (isInstantValue(val)) {
        ms = val.epochMs;
        if (val.precision > 3) {
          const div = 10n ** BigInt(val.precision - 3);
          hasSubMs = val.ticks % div !== 0n;
        }
      } else if (typeof val === "string") {
        const ticks = parseIsoInstantTicks(val, base.precision);
        if (ticks === undefined) return undefined;
        const div = base.precision > 3 ? 10n ** BigInt(base.precision - 3) : 1n;
        const mul = base.precision < 3 ? 10n ** BigInt(3 - base.precision) : 1n;
        const q = ticks >= 0n ? ticks / div : (ticks - div + 1n) / div;
        ms = Number(q * mul);
        hasSubMs = div > 1n && ticks % div !== 0n;
      }
      if (ms === undefined || !Number.isFinite(ms)) return undefined;
      if (hasSubMs) {
        if (op === "$eq") return undefined;
        if (op === "$gt" || op === "$gte") return new Date(ms - 1);
        if (op === "$lt" || op === "$lte") return new Date(ms + 1);
      }
      return new Date(ms);
    }
    case "decimal":
      return undefined;
    default:
      return undefined;
  }
}

/**
 * Build a strictly sound conservative `ParquetQueryFilter` for manifest, partition, file-bound, and
 * row-group pruning. Omits 3VL-divergent negations (`$ne`/`$nin`/`$not`/`$nor`) and null checks so
 * pruning never discards a matching row.
 */
function buildConservativePruningFilter(
  filter: IcebergFilter,
  schemaFields: readonly IcebergSchemaField[],
): ParquetQueryFilter | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$and") {
      const subs = (val as readonly IcebergFilter[])
        .map((sub) => buildConservativePruningFilter(sub, schemaFields))
        .filter((s): s is ParquetQueryFilter => s !== undefined);
      if (subs.length === 1) Object.assign(out, subs[0]);
      else if (subs.length > 1) out["$and"] = subs;
      continue;
    }
    if (key === "$or") {
      const rawSubs = val as readonly IcebergFilter[];
      if (rawSubs.length === 0) continue;
      const mapped = rawSubs.map((sub) => buildConservativePruningFilter(sub, schemaFields));
      if (mapped.every((s): s is ParquetQueryFilter => s !== undefined)) {
        out["$or"] = mapped;
      }
      continue;
    }
    if (key === "$nor") {
      continue;
    }
    const { dtype } = resolveSchemaFieldDtype(key, schemaFields);
    if (isScalarFilterLiteral(val)) {
      const pv = toPruningScalar(val, dtype, "$eq");
      if (pv !== undefined) out[key] = pv;
      continue;
    }
    const condOut: Record<string, unknown> = {};
    for (const [op, target] of Object.entries(val as Record<string, unknown>)) {
      if (op === "$eq" || op === "$gt" || op === "$gte" || op === "$lt" || op === "$lte") {
        const pv = toPruningScalar(target, dtype, op);
        if (pv !== undefined) condOut[op] = pv;
      } else if (op === "$in" && Array.isArray(target)) {
        const converted: unknown[] = [];
        let allSafe = true;
        for (const item of target) {
          if (item === null || item === undefined) {
            allSafe = false;
            break;
          }
          const pv = toPruningScalar(item, dtype, "$eq");
          if (pv === undefined) {
            allSafe = false;
            break;
          }
          converted.push(pv);
        }
        if (allSafe && converted.length > 0) condOut["$in"] = converted;
      }
    }
    if (Object.keys(condOut).length > 0) out[key] = condOut;
  }
  return Object.keys(out).length > 0 ? (out as ParquetQueryFilter) : undefined;
}

function collectFilterTopColumns(filter: IcebergFilter, out: Set<string>): void {
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$and" || key === "$or" || key === "$nor") {
      for (const sub of val as readonly IcebergFilter[]) collectFilterTopColumns(sub, out);
    } else if (!key.startsWith("$")) {
      out.add(key.split(".")[0]!);
    }
  }
}

function coerceFilterComparable(val: unknown, dtype: ChDtype): unknown {
  if (val === null || val === undefined) return null;
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  switch (base.kind) {
    case "bool":
      return Boolean(val);
    case "int": {
      if (typeof val === "bigint") return val;
      if (typeof val === "number") return Number.isInteger(val) ? BigInt(val) : val;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (/^[+-]?\d+$/.test(trimmed)) return BigInt(trimmed);
        const exact = parseExactDecimal(trimmed);
        if (exact) return exact;
      }
      return val;
    }
    case "float":
      return typeof val === "bigint" ? Number(val) : Number(val);
    case "decimal": {
      if (isExactDecimal(val)) return val;
      if (isDecimalValue(val)) return { __exactDec: true, unscaled: val.unscaled, scale: val.scale } as ExactDecimal;
      if (typeof val === "bigint") return { __exactDec: true, unscaled: val, scale: base.scale } as ExactDecimal;
      if (val instanceof Uint8Array) {
        return { __exactDec: true, unscaled: parseSignedBeBigInt(val), scale: base.scale } as ExactDecimal;
      }
      if (typeof val === "number") {
        if (!Number.isFinite(val)) return val;
        return parseExactDecimal(String(val)) ?? val;
      }
      if (typeof val === "string") {
        return parseExactDecimal(val) ?? val;
      }
      return normalizeIcebergValue(val, base);
    }
    case "date": {
      if (typeof val === "string") {
        const d = parseIsoDateDays(val);
        if (d !== undefined) return d;
      }
      return normalizeIcebergValue(val, base);
    }
    case "datetime64": {
      if (typeof val === "string") {
        const ticks = parseIsoInstantTicks(val, base.precision);
        if (ticks !== undefined) return ticks;
      }
      return normalizeIcebergValue(val, base);
    }
    default:
      return normalizeIcebergValue(val, base);
  }
}

function compareComparableValues(a: unknown, b: unknown, dtype: ChDtype): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null;
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  if (base.kind === "float") {
    const x = Number(a);
    const y = Number(b);
    if (Number.isNaN(x) || Number.isNaN(y)) return null;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (isExactDecimal(a) || isExactDecimal(b)) {
    const toDec = (v: unknown): ExactDecimal | number | null => {
      if (isExactDecimal(v)) return v;
      if (typeof v === "bigint") return { __exactDec: true, unscaled: v, scale: 0 };
      if (typeof v === "number") {
        if (!Number.isFinite(v)) return v;
        return parseExactDecimal(String(v)) ?? null;
      }
      return null;
    };
    const da = toDec(a);
    const db = toDec(b);
    if (da === null || db === null) return null;
    if (typeof da === "number") return Number.isNaN(da) ? null : da > 0 ? 1 : -1;
    if (typeof db === "number") return Number.isNaN(db) ? null : db > 0 ? -1 : 1;
    return compareExactDecimals(da, db);
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "bigint" && typeof b === "number") {
    return cmpBigIntToNumber(a, b);
  }
  if (typeof a === "number" && typeof b === "bigint") {
    const d = cmpBigIntToNumber(b, a);
    return d === null ? null : -d;
  }
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return a === b ? 0 : a ? 1 : -1;
  }
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    const ba = a instanceof Uint8Array ? a : LAKE_UTF8_ENC.encode(String(a));
    const bb = b instanceof Uint8Array ? b : LAKE_UTF8_ENC.encode(String(b));
    return compareUint8Arrays(ba, bb);
  }
  if (typeof a === "string" && typeof b === "string") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function readRowFieldValue(
  row: Record<string, unknown>,
  fieldPath: string,
  schemaFields: readonly IcebergSchemaField[],
): { readonly value: unknown; readonly dtype: ChDtype } {
  const { dtype, segments, topField } = resolveSchemaFieldDtype(fieldPath, schemaFields);
  let cur: unknown = row[segments[0]!];
  let curDtype: ChDtype = topField.dtype;
  for (let i = 1; i < segments.length; i++) {
    if (cur === null || cur === undefined) return { value: null, dtype };
    const seg = segments[i]!;
    const base = curDtype.kind === "nullable" ? curDtype.inner : curDtype;
    if (base.kind !== "tuple") return { value: null, dtype };
    const idx = base.elements.findIndex((el) => el.name === seg);
    if (idx < 0) return { value: null, dtype };
    cur = Array.isArray(cur) ? cur[idx] : (cur as Record<string, unknown>)[seg];
    curDtype = base.elements[idx]!.dtype;
  }
  return { value: coerceFilterComparable(cur, dtype), dtype };
}

type TriBool = true | false | null;

function and3(a: TriBool, b: TriBool): TriBool {
  if (a === false || b === false) return false;
  if (a === null || b === null) return null;
  return true;
}

function or3(a: TriBool, b: TriBool): TriBool {
  if (a === true || b === true) return true;
  if (a === null || b === null) return null;
  return false;
}

function not3(a: TriBool): TriBool {
  return a === null ? null : !a;
}

function evalCondition3vl(rowVal: unknown, condition: unknown, dtype: ChDtype): TriBool {
  if (condition === null || condition === undefined) {
    return rowVal === null || rowVal === undefined;
  }
  if (isScalarFilterLiteral(condition)) {
    if (rowVal === null || rowVal === undefined) return null;
    const cmp = compareComparableValues(rowVal, coerceFilterComparable(condition, dtype), dtype);
    return cmp === null ? false : cmp === 0;
  }
  let acc: TriBool = true;
  for (const [op, target] of Object.entries(condition as Record<string, unknown>)) {
    let step: TriBool;
    switch (op) {
      case "$eq":
        if (target === null || target === undefined) {
          step = rowVal === null || rowVal === undefined;
        } else if (rowVal === null || rowVal === undefined) {
          step = null;
        } else {
          const cmp = compareComparableValues(rowVal, coerceFilterComparable(target, dtype), dtype);
          step = cmp === null ? false : cmp === 0;
        }
        break;
      case "$ne":
        if (target === null || target === undefined) {
          step = rowVal !== null && rowVal !== undefined;
        } else if (rowVal === null || rowVal === undefined) {
          step = null;
        } else {
          const cmp = compareComparableValues(rowVal, coerceFilterComparable(target, dtype), dtype);
          step = cmp === null ? true : cmp !== 0;
        }
        break;
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte": {
        if (rowVal === null || rowVal === undefined || target === null || target === undefined) {
          step = null;
        } else {
          const cmp = compareComparableValues(rowVal, coerceFilterComparable(target, dtype), dtype);
          if (cmp === null) step = false;
          else if (op === "$gt") step = cmp > 0;
          else if (op === "$gte") step = cmp >= 0;
          else if (op === "$lt") step = cmp < 0;
          else step = cmp <= 0;
        }
        break;
      }
      case "$in": {
        const list = target as readonly unknown[];
        const nonNull = list.filter((v) => v !== null && v !== undefined);
        const hasNull = nonNull.length !== list.length;
        if (nonNull.length === 0) {
          step = hasNull ? rowVal === null || rowVal === undefined : false;
        } else if (rowVal === null || rowVal === undefined) {
          step = hasNull ? true : null;
        } else {
          // Matches ClickHouse `(col IN nonNull) OR (col IS NULL)`: for non-null rowVal, IS NULL is false.
          step = nonNull.some((v) => compareComparableValues(rowVal, coerceFilterComparable(v, dtype), dtype) === 0);
        }
        break;
      }
      case "$nin": {
        const list = target as readonly unknown[];
        const nonNull = list.filter((v) => v !== null && v !== undefined);
        const hasNull = nonNull.length !== list.length;
        if (nonNull.length === 0) {
          step = hasNull ? rowVal !== null && rowVal !== undefined : true;
        } else if (rowVal === null || rowVal === undefined) {
          step = hasNull ? false : null;
        } else {
          // Matches ClickHouse `NOT (col IN nonNull) AND (col IS NOT NULL)` and De Morgan `$not: { $in }`.
          step = !nonNull.some((v) => compareComparableValues(rowVal, coerceFilterComparable(v, dtype), dtype) === 0);
        }
        break;
      }
      case "$not":
        step = not3(evalCondition3vl(rowVal, target, dtype));
        break;
      default:
        step = false;
    }
    acc = and3(acc, step);
    if (acc === false) return false;
  }
  return acc;
}

function evalFilter3vl(
  row: Record<string, unknown>,
  filter: IcebergFilter,
  schemaFields: readonly IcebergSchemaField[],
): TriBool {
  let acc: TriBool = true;
  for (const [key, val] of Object.entries(filter)) {
    let step: TriBool;
    if (key === "$and") {
      const subs = val as readonly IcebergFilter[];
      step = subs.reduce<TriBool>((a, sub) => and3(a, evalFilter3vl(row, sub, schemaFields)), true);
    } else if (key === "$or") {
      const subs = val as readonly IcebergFilter[];
      step = subs.reduce<TriBool>((a, sub) => or3(a, evalFilter3vl(row, sub, schemaFields)), false);
    } else if (key === "$nor") {
      const subs = val as readonly IcebergFilter[];
      step = not3(subs.reduce<TriBool>((a, sub) => or3(a, evalFilter3vl(row, sub, schemaFields)), false));
    } else {
      const { value, dtype } = readRowFieldValue(row, key, schemaFields);
      step = evalCondition3vl(value, val, dtype);
    }
    acc = and3(acc, step);
    if (acc === false) return false;
  }
  return acc;
}

function matchesNormalizedFilter(
  row: Record<string, unknown>,
  filter: IcebergFilter | undefined,
  schemaFields: readonly IcebergSchemaField[],
): boolean {
  if (!filter) return true;
  return evalFilter3vl(row, filter, schemaFields) === true;
}

function isBinaryIcebergType(rawType: unknown): boolean {
  if (typeof rawType !== "string") return false;
  const low = rawType.trim().toLowerCase();
  return low === "binary" || /^fixed\[\s*\d+\s*\]$/.test(low);
}

function findIcebergFieldById(fields: readonly { readonly id: number; readonly type: unknown }[], id: number): unknown {
  for (const f of fields) {
    if (f.id === id) return f.type;
    if (f.type && typeof f.type === "object") {
      const obj = f.type as Record<string, unknown>;
      if (obj["type"] === "struct" && Array.isArray(obj["fields"])) {
        const nested = findIcebergFieldById(obj["fields"] as readonly { readonly id: number; readonly type: unknown }[], id);
        if (nested !== undefined) return nested;
      }
    }
  }
  return undefined;
}

interface ParquetFieldResolution {
  readonly logicalToPhysical: ReadonlyMap<string, string>;
  readonly fieldIdToPhysical: ReadonlyMap<number, string>;
  readonly rawByFieldId: ReadonlyMap<number, string>;
  readonly byName: ReadonlyMap<string, string>;
  readonly hasAnyIds: boolean;
  readonly nameMappingById: ReadonlyMap<number, readonly string[]>;
  readonly physicalNodeByName: ReadonlyMap<string, SchemaTree>;
  readonly fileFieldById: ReadonlyMap<number, { readonly id: number; readonly name: string; readonly type: unknown }>;
  readonly lineageRowIdColumn?: string;
  readonly lineageSeqColumn?: string;
}

/** Build lookup of all top-level Iceberg fields across current and historical table schemas (current wins). */
function buildHistoricalTopFieldById(
  metadata: TableMetadata,
  currentFields: readonly IcebergSchemaField[],
): {
  readonly fieldsById: ReadonlyMap<number, IcebergSchemaField>;
  readonly rawById: ReadonlyMap<number, Record<string, unknown>>;
} {
  const fieldsById = new Map<number, IcebergSchemaField>();
  const rawById = new Map<number, Record<string, unknown>>();
  for (const f of currentFields) fieldsById.set(f.id, f);
  const schemas = metadata.schemas ?? [];
  for (let i = schemas.length - 1; i >= 0; i--) {
    const s = schemas[i]!;
    const built = buildSchemaFields(s);
    for (let j = 0; j < s.fields.length; j++) {
      const rawF = s.fields[j]!;
      if (!rawById.has(rawF.id)) rawById.set(rawF.id, rawF as unknown as Record<string, unknown>);
      if (!fieldsById.has(rawF.id)) fieldsById.set(rawF.id, built[j]!);
    }
  }
  return { fieldsById, rawById };
}

function getParquetTimestampPrecision(el: SchemaElement): 3 | 6 | 9 | undefined {
  const lt = el.logical_type;
  if (lt?.type === "TIMESTAMP") {
    const u: unknown = lt.unit;
    if (typeof u === "string") {
      if (u === "MILLIS") return 3;
      if (u === "NANOS") return 9;
      return 6;
    }
    if (u && typeof u === "object") {
      if ("MILLIS" in u) return 3;
      if ("NANOS" in u) return 9;
    }
    return 6;
  }
  if (el.converted_type === "TIMESTAMP_MILLIS") return 3;
  if (el.converted_type === "TIMESTAMP_MICROS") return 6;
  return undefined;
}

function getParquetDecimalScale(el: SchemaElement): number | undefined {
  if (el.logical_type?.type === "DECIMAL") {
    return typeof el.logical_type.scale === "number" ? el.logical_type.scale : 0;
  }
  if (el.converted_type === "DECIMAL") {
    return typeof el.scale === "number" ? el.scale : 0;
  }
  return undefined;
}

function rescaleBigIntDecimal(unscaled: bigint, fromScale: number, toScale: number): bigint {
  if (fromScale === toScale) return unscaled;
  if (toScale > fromScale) return unscaled * 10n ** BigInt(toScale - fromScale);
  return unscaled / 10n ** BigInt(fromScale - toScale);
}

function rescaleTimestampTicks(ticks: bigint, fromPrec: number, toPrec: number): bigint {
  if (fromPrec === toPrec) return ticks;
  if (toPrec > fromPrec) return ticks * 10n ** BigInt(toPrec - fromPrec);
  const div = 10n ** BigInt(fromPrec - toPrec);
  // Floor-truncate toward -Infinity for negative epochs to match ClickHouse DateTime64 semantics.
  return ticks >= 0n ? ticks / div : (ticks - div + 1n) / div;
}

function resolveParquetFieldMap(
  meta: FileMetaData,
  schema: IcebergRawSchema,
  metadata: TableMetadata,
): ParquetFieldResolution {
  const tree = parquetSchema(meta);
  const byFieldId = new Map<number, string>();
  const byName = new Map<string, string>();
  const physicalNodeByName = new Map<string, SchemaTree>();
  const fileFieldById = new Map<number, { readonly id: number; readonly name: string; readonly type: unknown }>();
  let lineageRowIdColumn: string | undefined;
  let lineageSeqColumn: string | undefined;

  for (const child of tree.children) {
    const el = child.element;
    byName.set(el.name, el.name);
    physicalNodeByName.set(el.name, child);
    if (typeof el.field_id === "number") {
      byFieldId.set(el.field_id, el.name);
      if (el.field_id === 2147483540) lineageRowIdColumn = el.name;
      if (el.field_id === 2147483539) lineageSeqColumn = el.name;
    }
  }

  // 1. Honor embedded `iceberg.schema` KV metadata (matches Iceberg spec & icebird precedence).
  const kv = meta.key_value_metadata?.find((k) => k.key === "iceberg.schema");
  if (kv?.value) {
    try {
      const fileSchema = JSON.parse(kv.value) as { readonly fields?: readonly { readonly id: number; readonly name: string; readonly type: unknown }[] };
      if (Array.isArray(fileSchema.fields)) {
        for (const ff of fileSchema.fields) {
          fileFieldById.set(ff.id, ff);
          const physName = byName.get(sanitize(ff.name)) ?? byName.get(ff.name);
          if (physName) {
            if (!byFieldId.has(ff.id)) byFieldId.set(ff.id, physName);
            if (ff.id === 2147483540 && !lineageRowIdColumn) lineageRowIdColumn = physName;
            if (ff.id === 2147483539 && !lineageSeqColumn) lineageSeqColumn = physName;
          }
        }
      }
    } catch {
      // Ignore malformed embedded iceberg.schema metadata.
    }
  }

  // 2. Parse `schema.name-mapping.default` fallback for id-less Parquet files.
  const nameMappingById = new Map<number, readonly string[]>();
  const rawMapping = metadata.properties?.["schema.name-mapping.default"];
  if (typeof rawMapping === "string" && rawMapping.trim().length > 0) {
    try {
      const parsed = JSON.parse(rawMapping) as readonly { readonly "field-id"?: number; readonly names?: readonly string[] }[];
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry["field-id"] === "number" && Array.isArray(entry.names)) {
            nameMappingById.set(entry["field-id"], entry.names);
          }
        }
      }
    } catch {
      // Ignore malformed name mapping JSON.
    }
  }

  const logicalToPhysical = new Map<string, string>();
  const fieldIdToPhysical = new Map<number, string>();
  const hasAnyIds = byFieldId.size > 0;
  for (const field of schema.fields) {
    let phys = byFieldId.get(field.id);
    if (!phys) {
      const mappedNames = nameMappingById.get(field.id);
      if (mappedNames) {
        for (const candidate of mappedNames) {
          const hit = byName.get(candidate) ?? byName.get(sanitize(candidate));
          if (hit) {
            phys = hit;
            break;
          }
        }
      }
    }
    if (!phys && !hasAnyIds && nameMappingById.size === 0) {
      phys = byName.get(field.name) ?? byName.get(sanitize(field.name));
    }
    if (phys) {
      logicalToPhysical.set(field.name, phys);
      fieldIdToPhysical.set(field.id, phys);
    }
  }
  return {
    logicalToPhysical,
    fieldIdToPhysical,
    rawByFieldId: byFieldId,
    byName,
    hasAnyIds,
    nameMappingById,
    physicalNodeByName,
    fileFieldById,
    ...(lineageRowIdColumn ? { lineageRowIdColumn } : {}),
    ...(lineageSeqColumn ? { lineageSeqColumn } : {}),
  };
}

function remapPruningFilterToPhysical(
  filter: ParquetQueryFilter,
  logicalToPhysical: ReadonlyMap<string, string>,
): ParquetQueryFilter | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$and") {
      const subs = (val as readonly ParquetQueryFilter[])
        .map((sub) => remapPruningFilterToPhysical(sub, logicalToPhysical))
        .filter((s): s is ParquetQueryFilter => s !== undefined);
      if (subs.length === 1) Object.assign(out, subs[0]);
      else if (subs.length > 1) out["$and"] = subs;
    } else if (key === "$or") {
      const mapped = (val as readonly ParquetQueryFilter[]).map((sub) =>
        remapPruningFilterToPhysical(sub, logicalToPhysical),
      );
      if (mapped.length > 0 && mapped.every((s): s is ParquetQueryFilter => s !== undefined)) {
        out["$or"] = mapped;
      }
    } else if (!key.startsWith("$")) {
      const dot = key.indexOf(".");
      const top = dot >= 0 ? key.slice(0, dot) : key;
      const rest = dot >= 0 ? key.slice(dot) : "";
      const physTop = logicalToPhysical.get(top);
      if (physTop) out[`${physTop}${rest}`] = val;
    }
  }
  return Object.keys(out).length > 0 ? (out as ParquetQueryFilter) : undefined;
}

function stripDecimalTagsFromMeta(meta: FileMetaData): FileMetaData {
  let changed = false;
  const schema = meta.schema.map((el, idx) => {
    if (idx === 0) return el;
    if (el.converted_type === "DECIMAL" || el.logical_type?.type === "DECIMAL") {
      changed = true;
      const { converted_type: _ct, logical_type: _lt, ...rest } = el;
      return rest;
    }
    return el;
  });
  return changed ? { ...meta, schema } : meta;
}

/** Convert a raw value read with `stripDecimalTagsFromMeta` + `EXACT_PARQUET_PARSERS` into an exact L5 chdf value. */
function convertRawParquetValue(
  rawVal: unknown,
  dtype: ChDtype,
  node: SchemaTree | undefined,
  icebergType?: unknown,
  fileFieldType?: unknown,
): unknown {
  if (rawVal === null || rawVal === undefined) return null;
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  switch (base.kind) {
    case "decimal": {
      const physScale = node ? getParquetDecimalScale(node.element) : undefined;
      if (physScale !== undefined) {
        let unscaled: bigint | undefined;
        if (typeof rawVal === "bigint") unscaled = rawVal;
        else if (typeof rawVal === "number" && Number.isFinite(rawVal)) unscaled = BigInt(Math.trunc(rawVal));
        else if (rawVal instanceof Uint8Array) unscaled = parseSignedBeBigInt(rawVal);
        if (unscaled !== undefined) {
          return rescaleBigIntDecimal(unscaled, physScale, base.scale);
        }
      }
      return normalizeIcebergValue(rawVal, base);
    }
    case "datetime64": {
      if (typeof rawVal === "bigint") {
        const physPrec = node ? getParquetTimestampPrecision(node.element) : undefined;
        return physPrec !== undefined ? rescaleTimestampTicks(rawVal, physPrec, base.precision) : rawVal;
      }
      return normalizeIcebergValue(rawVal, base);
    }
    case "array": {
      if (!Array.isArray(rawVal)) return Object.freeze([]);
      const elemNode = node?.children[0]?.children[0] ?? node?.children[0];
      const elemIceberg =
        icebergType && typeof icebergType === "object" && (icebergType as Record<string, unknown>)["type"] === "list"
          ? (icebergType as Record<string, unknown>)["element"]
          : undefined;
      const elemFile =
        fileFieldType && typeof fileFieldType === "object" && (fileFieldType as Record<string, unknown>)["type"] === "list"
          ? (fileFieldType as Record<string, unknown>)["element"]
          : undefined;
      return Object.freeze(rawVal.map((item) => convertRawParquetValue(item, base.item, elemNode, elemIceberg, elemFile)));
    }
    case "tuple": {
      const schemaFields =
        icebergType && typeof icebergType === "object" && (icebergType as Record<string, unknown>)["type"] === "struct"
          ? ((icebergType as Record<string, unknown>)["fields"] as readonly Record<string, unknown>[] | undefined)
          : undefined;
      const fileFields =
        fileFieldType && typeof fileFieldType === "object" && (fileFieldType as Record<string, unknown>)["type"] === "struct"
          ? ((fileFieldType as Record<string, unknown>)["fields"] as readonly Record<string, unknown>[] | undefined)
          : undefined;
      if (Array.isArray(rawVal)) {
        return Object.freeze(
          base.elements.map((el, i) => convertRawParquetValue(rawVal[i], el.dtype, node?.children[i])),
        );
      }
      if (typeof rawVal === "object") {
        const rec = rawVal as Record<string, unknown>;
        return Object.freeze(
          base.elements.map((el, i) => {
            const sf = schemaFields?.[i];
            const sfId = typeof sf?.["id"] === "number" ? (sf["id"] as number) : undefined;
            const ff = sfId !== undefined ? fileFields?.find((f) => f["id"] === sfId) : undefined;
            const childNode =
              (sfId !== undefined ? node?.children.find((c) => c.element.field_id === sfId) : undefined) ??
              (typeof ff?.["name"] === "string"
                ? node?.children.find((c) => c.element.name === sanitize(ff["name"] as string) || c.element.name === ff["name"])
                : undefined) ??
              (el.name !== undefined
                ? node?.children.find((c) => c.element.name === el.name || c.element.name === sanitize(el.name!))
                : node?.children[i]);
            const sourceKey =
              childNode?.element.name ??
              (typeof ff?.["name"] === "string" ? sanitize(ff["name"] as string) : undefined) ??
              el.name ??
              String(i);
            const rawChild =
              Object.prototype.hasOwnProperty.call(rec, sourceKey)
                ? rec[sourceKey]
                : sf && sf["initial-default"] !== undefined
                  ? sf["initial-default"]
                  : null;
            return convertRawParquetValue(rawChild, el.dtype, childNode, sf?.["type"], ff?.["type"]);
          }),
        );
      }
      return normalizeIcebergValue(rawVal, base);
    }
    case "map": {
      const kvGroup = node?.children[0];
      const keyNode = kvGroup?.children.find((c) => c.element.name === "key");
      const valNode = kvGroup?.children.find((c) => c.element.name === "value");
      const valIceberg =
        icebergType && typeof icebergType === "object" && (icebergType as Record<string, unknown>)["type"] === "map"
          ? (icebergType as Record<string, unknown>)["value"]
          : undefined;
      const valFile =
        fileFieldType && typeof fileFieldType === "object" && (fileFieldType as Record<string, unknown>)["type"] === "map"
          ? (fileFieldType as Record<string, unknown>)["value"]
          : undefined;
      const out = new Map<unknown, unknown>();
      if (rawVal instanceof Map) {
        for (const [k, v] of rawVal.entries()) {
          out.set(convertRawParquetValue(k, base.key, keyNode), convertRawParquetValue(v, base.value, valNode, valIceberg, valFile));
        }
        return out;
      }
      if (Array.isArray(rawVal)) {
        for (const entry of rawVal) {
          if (Array.isArray(entry) && entry.length >= 2) {
            out.set(convertRawParquetValue(entry[0], base.key, keyNode), convertRawParquetValue(entry[1], base.value, valNode, valIceberg, valFile));
          } else if (entry && typeof entry === "object" && "key" in (entry as Record<string, unknown>)) {
            const e = entry as { readonly key: unknown; readonly value: unknown };
            out.set(convertRawParquetValue(e.key, base.key, keyNode), convertRawParquetValue(e.value, base.value, valNode, valIceberg, valFile));
          }
        }
        return out;
      }
      if (typeof rawVal === "object") {
        for (const [k, v] of Object.entries(rawVal as Record<string, unknown>)) {
          out.set(convertRawParquetValue(k, base.key, keyNode), convertRawParquetValue(v, base.value, valNode, valIceberg, valFile));
        }
        return out;
      }
      return out;
    }
    default:
      return normalizeIcebergValue(rawVal, base);
  }
}

function deleteEntryAppliesToAnyData(
  deleteEntry: ManifestEntry,
  dataEntries: readonly ManifestEntry[],
  metadata: TableMetadata,
): boolean {
  const isEq = deleteEntry.data_file.content === 2;
  const refFile = (deleteEntry.data_file as { readonly referenced_data_file?: string }).referenced_data_file;
  for (const dataEntry of dataEntries) {
    if (refFile && dataEntry.data_file.file_path !== refFile) continue;
    try {
      if (deleteFileAppliesToDataEntry(dataEntry, deleteEntry, metadata, isEq ? "equality" : "position")) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

async function prepareScan(target: IcebergTableTarget, options: OpenIcebergTableOptions, fnName: string): Promise<PreparedScan> {
  if (
    options.initialFetchSize !== undefined &&
    (typeof options.initialFetchSize !== "number" || !Number.isSafeInteger(options.initialFetchSize) || options.initialFetchSize <= 0)
  ) {
    fail("E-TYPE", `${fnName}() initialFetchSize must be a positive integer.`);
  }
  const norm = normalizeTarget(target, fnName);
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    fail("E-CAPABILITY", `Global \`fetch\` is unavailable; pass \`options.fetch\` to ${fnName}().`);
  }
  const now = options.now ?? new Date();
  const loaded = await loadIcebergTableMetadata(norm, options, fetchFn, now);
  const { metadata, metadataLocation, tableUrl, ctx } = loaded;
  const resolver = createEdgeResolver(ctx);
  const warnings: string[] = [];

  const formatVersion = Number(metadata["format-version"]);
  const { snapshotIdBigInt, snapshotIdText, timeTravel } = resolveTimeTravelSnapshot(metadata, options);
  const snapshots = Array.isArray(metadata.snapshots) ? metadata.snapshots : [];
  const activeSnap = snapshotIdBigInt !== undefined ? snapshots.find((s) => BigInt(s["snapshot-id"]) === snapshotIdBigInt) : undefined;
  const explicitTimeTravel = options.snapshotId !== undefined || options.asOfMs !== undefined || options.asOf !== undefined;
  const schemaId = explicitTimeTravel
    ? (activeSnap?.["schema-id"] ?? metadata["current-schema-id"])
    : metadata["current-schema-id"];
  const schema =
    metadata.schemas.find((s) => s["schema-id"] === schemaId) ??
    metadata.schemas[metadata.schemas.length - 1];
  if (!schema) {
    fail("E-IR", `Iceberg table metadata has no active schema for schema-id ${String(schemaId)}.`);
  }
  const schemaFields = buildSchemaFields(schema);
  const normalizedFilter = options.filter ? normalizeIcebergFilter(options.filter, schemaFields) : undefined;
  const pruningFilter = normalizedFilter ? buildConservativePruningFilter(normalizedFilter, schemaFields) : undefined;

  if (formatVersion > 3) {
    return {
      metadata,
      metadataLocation,
      tableUrl,
      schema,
      schemaFields,
      snapshotIdBigInt,
      snapshotIdText,
      timeTravel,
      totalManifests: 0,
      prunedManifests: 0,
      totalDataFiles: 0,
      prunedDataFiles: 0,
      retainedDataEntries: [],
      deleteEntries: [],
      deleteBytes: 0,
      deleteRows: 0,
      wholeFileBytes: 0,
      estimatedBytes: 0,
      estimatedRows: 0,
      budgetBasis: "whole-file",
      partitionFilterApplied: false,
      normalizedFilter,
      pruningFilter,
      warnings,
      ctx,
      resolver,
      unsupported: {
        code: "E-CAPABILITY",
        reason: `Iceberg format version ${formatVersion} is not yet supported on the pure-JS edge engine (supports v1–v3).`,
      },
    };
  }

  if (Array.isArray(metadata["encryption-keys"]) && metadata["encryption-keys"].length > 0) {
    return {
      metadata,
      metadataLocation,
      tableUrl,
      schema,
      schemaFields,
      snapshotIdBigInt,
      snapshotIdText,
      timeTravel,
      totalManifests: 0,
      prunedManifests: 0,
      totalDataFiles: 0,
      prunedDataFiles: 0,
      retainedDataEntries: [],
      deleteEntries: [],
      deleteBytes: 0,
      deleteRows: 0,
      wholeFileBytes: 0,
      estimatedBytes: 0,
      estimatedRows: 0,
      budgetBasis: "whole-file",
      partitionFilterApplied: false,
      normalizedFilter,
      pruningFilter,
      warnings,
      ctx,
      resolver,
      unsupported: {
        code: "E-CAPABILITY",
        reason: "Encrypted Iceberg v3 tables (`encryption-keys`) are not supported on the pure-JS edge engine.",
      },
    };
  }

  if (snapshotIdBigInt === undefined) {
    return {
      metadata,
      metadataLocation,
      tableUrl,
      schema,
      schemaFields,
      snapshotIdBigInt,
      snapshotIdText: "",
      timeTravel,
      totalManifests: 0,
      prunedManifests: 0,
      totalDataFiles: 0,
      prunedDataFiles: 0,
      retainedDataEntries: [],
      deleteEntries: [],
      deleteBytes: 0,
      deleteRows: 0,
      wholeFileBytes: 0,
      estimatedBytes: 0,
      estimatedRows: 0,
      budgetBasis: "whole-file",
      partitionFilterApplied: false,
      normalizedFilter,
      pruningFilter,
      warnings,
      ctx,
      resolver,
    };
  }

  let manifests: Manifest[];
  let loadedManifests: { url: string; entries: ManifestEntry[] }[];
  let prunedManifests = 0;
  let partitionFilterApplied = false;

  const filterTopCols = new Set<string>();
  if (normalizedFilter) collectFilterTopColumns(normalizedFilter, filterTopCols);
  const filterTouchesPartitionSpec = (specId: number | undefined): boolean => {
    if (filterTopCols.size === 0) return false;
    const spec: PartitionSpec | undefined = metadata["partition-specs"].find((s) => s["spec-id"] === (specId ?? 0));
    if (!spec || spec.fields.length === 0) return false;
    for (const pf of spec.fields) {
      const srcField = schemaFields.find((f) => f.id === pf["source-id"]);
      if (srcField && filterTopCols.has(srcField.name)) return true;
    }
    return false;
  };

  try {
    ({ manifests } = await icebergManifestList({ metadata, resolver, snapshotId: snapshotIdBigInt }));
    let selectedManifests: Manifest[] = manifests;
    if (pruningFilter) {
      const kept: Manifest[] = [];
      for (const m of manifests) {
        if (m.content === 1) {
          kept.push(m);
          continue;
        }
        if (filterTouchesPartitionSpec(m.partition_spec_id)) partitionFilterApplied = true;
        if (manifestMightMatch(pruningFilter, m, schema, metadata)) {
          kept.push(m);
        } else {
          prunedManifests++;
          partitionFilterApplied = true;
        }
      }
      selectedManifests = kept;
    }
    loadedManifests = await Promise.all(
      selectedManifests.map(async (m) => ({
        url: m.manifest_path,
        entries: await fetchManifestEntries(m, resolver),
      })),
    );
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/unsupported codec/i.test(msg)) {
      return {
        metadata,
        metadataLocation,
        tableUrl,
        schema,
        schemaFields,
        snapshotIdBigInt,
        snapshotIdText,
        timeTravel,
        totalManifests: 0,
        prunedManifests: 0,
        totalDataFiles: 0,
        prunedDataFiles: 0,
        retainedDataEntries: [],
        deleteEntries: [],
        deleteBytes: 0,
        deleteRows: 0,
        wholeFileBytes: 0,
        estimatedBytes: 0,
        estimatedRows: 0,
        budgetBasis: "whole-file",
        partitionFilterApplied,
        normalizedFilter,
        pruningFilter,
        warnings,
        ctx,
        resolver,
        unsupported: {
          code: "E-CAPABILITY",
          reason: `Edge Iceberg reader does not support this Avro manifest compression codec: ${msg}`,
        },
      };
    }
    throw err;
  }
  const totalManifests = manifests.length;
  const { dataEntries, deleteEntries: rawDeleteEntries } = splitManifestEntries(loadedManifests);
  const totalDataFiles = dataEntries.length;

  let prunedDataFiles = 0;
  const retainedDataEntries: ManifestEntry[] = [];
  for (const entry of dataEntries) {
    if (pruningFilter) {
      if (filterTouchesPartitionSpec(entry.partition_spec_id)) partitionFilterApplied = true;
      const keepPart = partitionMightMatch(pruningFilter, entry, schema, metadata);
      const keepBounds = keepPart && fileMightMatch(pruningFilter, entry, schema);
      if (!keepPart || !keepBounds) {
        prunedDataFiles++;
        partitionFilterApplied = true;
        continue;
      }
    }
    retainedDataEntries.push(entry);
  }

  const deleteEntries =
    retainedDataEntries.length === 0
      ? []
      : rawDeleteEntries.filter((del) => deleteEntryAppliesToAnyData(del, retainedDataEntries, metadata));

  const nonParquetData = retainedDataEntries.find(
    (e) => String(e.data_file.file_format ?? "").toUpperCase() !== "PARQUET",
  );
  const nonParquetDelete = deleteEntries.find(
    (e) => !isDeletionVector(e) && String(e.data_file.file_format ?? "").toUpperCase() !== "PARQUET",
  );
  const { fieldsById: historicalTopFields } = buildHistoricalTopFieldById(metadata, schemaFields);
  const findAnySchemaFieldType = (id: number): unknown => {
    const cur = findIcebergFieldById(schema.fields, id);
    if (cur !== undefined) return cur;
    for (let i = (metadata.schemas?.length ?? 0) - 1; i >= 0; i--) {
      const hit = findIcebergFieldById(metadata.schemas[i]!.fields, id);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };
  const binaryEqualityDelete = deleteEntries.find((e) => {
    if (e.data_file.content !== 2) return false;
    const eqIds = e.data_file.equality_ids ?? [];
    return eqIds.some((id) => isBinaryIcebergType(findAnySchemaFieldType(id)));
  });
  let unsupportedEqualityFieldId: number | undefined;
  for (const e of deleteEntries) {
    if (e.data_file.content !== 2) continue;
    for (const id of e.data_file.equality_ids ?? []) {
      if (!historicalTopFields.has(id)) {
        unsupportedEqualityFieldId = id;
        break;
      }
    }
    if (unsupportedEqualityFieldId !== undefined) break;
  }

  const dataWholeFileBytes = retainedDataEntries.reduce((sum, e) => sum + Number(e.data_file.file_size_in_bytes ?? 0), 0);
  const deleteBytes = deleteEntries.reduce((sum, e) => sum + Number(e.data_file.file_size_in_bytes ?? 0), 0);
  const deleteRows = deleteEntries.reduce((sum, e) => sum + Number(e.data_file.record_count ?? 0), 0);
  const wholeFileBytes = dataWholeFileBytes + deleteBytes;
  const dataEstimatedRows = retainedDataEntries.reduce((sum, e) => sum + Number(e.data_file.record_count ?? 0), 0);
  const estimatedRows = dataEstimatedRows + deleteRows;
  const projected = estimateProjectedBytesFromManifest(retainedDataEntries, schemaFields, options, normalizedFilter);
  const estimatedBytes = projected.estimatedBytes + deleteBytes;
  const budgetBasis = projected.basis;

  const estimateObj: Estimate = Object.freeze({
    rows: BigInt(Math.trunc(estimatedRows)),
    marks: 0n,
    parts: retainedDataEntries.length + deleteEntries.length,
    unknown: Object.freeze([]),
  });

  let unsupported: EscalationInfo | undefined;
  if (nonParquetData) {
    unsupported = {
      code: "E-CAPABILITY",
      reason: `Iceberg data file format ${JSON.stringify(nonParquetData.data_file.file_format)} is not supported on the pure-JS edge engine (supports Parquet).`,
      estimate: estimateObj,
    };
  } else if (nonParquetDelete) {
    unsupported = {
      code: "E-CAPABILITY",
      reason: `Iceberg delete file format ${JSON.stringify(nonParquetDelete.data_file.file_format)} is not supported on the pure-JS edge engine (supports Parquet and Puffin deletion vectors).`,
      estimate: estimateObj,
    };
  } else if (binaryEqualityDelete) {
    unsupported = {
      code: "E-CAPABILITY",
      reason: "Iceberg equality deletes over binary/fixed columns require ClickHouse execution for exact byte equality.",
      estimate: estimateObj,
    };
  } else if (unsupportedEqualityFieldId !== undefined) {
    unsupported = {
      code: "E-CAPABILITY",
      reason: `Iceberg equality delete targets nested or unmapped field_id ${unsupportedEqualityFieldId}, which requires ClickHouse execution.`,
      estimate: estimateObj,
    };
  }

  if (normalizedFilter && !partitionFilterApplied && totalDataFiles > 0) {
    warnings.push("Filter did not match a partitioned column; manifest pruning kept all manifests and evaluated file/row-group bounds where available.");
  }

  return {
    metadata,
    metadataLocation,
    tableUrl,
    schema,
    schemaFields,
    snapshotIdBigInt,
    snapshotIdText,
    timeTravel,
    totalManifests,
    prunedManifests,
    totalDataFiles,
    prunedDataFiles,
    retainedDataEntries,
    deleteEntries,
    deleteBytes,
    deleteRows,
    wholeFileBytes,
    estimatedBytes,
    estimatedRows,
    budgetBasis,
    partitionFilterApplied,
    normalizedFilter,
    pruningFilter,
    warnings,
    ctx,
    resolver,
    ...(unsupported ? { unsupported } : {}),
  };
}

function collectIcebergFieldIds(rawType: unknown, out: Set<number>): void {
  if (!rawType || typeof rawType !== "object") return;
  const obj = rawType as Record<string, unknown>;
  if (obj["type"] === "struct" && Array.isArray(obj["fields"])) {
    for (const f of obj["fields"] as readonly Record<string, unknown>[]) {
      if (typeof f["id"] === "number") out.add(f["id"]);
      collectIcebergFieldIds(f["type"], out);
    }
  } else if (obj["type"] === "list") {
    if (typeof obj["element-id"] === "number") out.add(obj["element-id"]);
    collectIcebergFieldIds(obj["element"], out);
  } else if (obj["type"] === "map") {
    if (typeof obj["key-id"] === "number") out.add(obj["key-id"]);
    if (typeof obj["value-id"] === "number") out.add(obj["value-id"]);
    collectIcebergFieldIds(obj["key"], out);
    collectIcebergFieldIds(obj["value"], out);
  }
}

function readColumnSizeEntry(sizes: unknown, fieldId: number): number | undefined {
  if (!sizes) return undefined;
  if (Array.isArray(sizes)) {
    for (const item of sizes) {
      if (item && typeof item === "object") {
        const k = (item as { readonly key?: unknown }).key;
        if (k === fieldId || String(k) === String(fieldId)) {
          const v = (item as { readonly value?: unknown }).value;
          return v !== undefined ? Number(v) : undefined;
        }
      }
    }
    return undefined;
  }
  if (sizes instanceof Map) {
    const v = sizes.get(fieldId) ?? sizes.get(String(fieldId));
    return v !== undefined ? Number(v) : undefined;
  }
  if (typeof sizes === "object") {
    const rec = sizes as Record<string, unknown>;
    const v = rec[fieldId] ?? rec[String(fieldId)];
    return v !== undefined ? Number(v) : undefined;
  }
  return undefined;
}

function estimateProjectedBytesFromManifest(
  entries: readonly ManifestEntry[],
  schemaFields: readonly IcebergSchemaField[],
  options: OpenIcebergTableOptions,
  normalizedFilter?: IcebergFilter,
): { readonly estimatedBytes: number; readonly basis: IcebergBudgetBasis } {
  const wholeFileBytes = entries.reduce((sum, e) => sum + Number(e.data_file.file_size_in_bytes ?? 0), 0);
  if (entries.length === 0 || !options.columns || options.columns.length === 0) {
    return { estimatedBytes: wholeFileBytes, basis: "whole-file" };
  }
  const neededTopCols = new Set<string>(options.columns);
  if (normalizedFilter) {
    collectFilterTopColumns(normalizedFilter, neededTopCols);
  }
  const neededIds = new Set<number>();
  for (const name of neededTopCols) {
    const field = schemaFields.find((f) => f.name === name);
    if (!field) return { estimatedBytes: wholeFileBytes, basis: "whole-file" };
    neededIds.add(field.id);
    collectIcebergFieldIds(field.icebergType, neededIds);
  }
  if (neededIds.size === 0) return { estimatedBytes: wholeFileBytes, basis: "whole-file" };

  let projectedTotal = 0;
  for (const entry of entries) {
    const fileSize = Number(entry.data_file.file_size_in_bytes ?? 0);
    const colSizes = entry.data_file.column_sizes;
    if (!colSizes) return { estimatedBytes: wholeFileBytes, basis: "whole-file" };
    let fileSum = 0;
    let matchedAny = false;
    for (const id of neededIds) {
      const sz = readColumnSizeEntry(colSizes, id);
      if (sz !== undefined && Number.isFinite(sz) && sz >= 0) {
        fileSum += sz;
        matchedAny = true;
      }
    }
    if (!matchedAny) return { estimatedBytes: wholeFileBytes, basis: "whole-file" };
    const footerPad = Math.min(Math.ceil(fileSize * 0.05), options.initialFetchSize ?? DEFAULT_FOOTER_FETCH_BYTES);
    projectedTotal += Math.min(fileSize, fileSum + footerPad);
  }
  return { estimatedBytes: projectedTotal, basis: "column-sizes" };
}

function collectParquetLeafPaths(
  tree: SchemaTree,
  prefix: readonly string[],
  physicalColumns: string[],
  elementsByPath: Record<string, SchemaElement>,
): void {
  for (const child of tree.children) {
    const next = [...prefix, child.element.name];
    if (child.children.length === 0) {
      const dotted = next.join(".");
      physicalColumns.push(dotted);
      elementsByPath[dotted] = child.element;
    } else {
      collectParquetLeafPaths(child, next, physicalColumns, elementsByPath);
    }
  }
}

async function refineEdgeBudgetFromParquetFooters(
  scan: PreparedScan,
  options: OpenIcebergTableOptions,
  maxFiles: number | undefined,
  maxBytes: number | undefined,
  maxRows: number | undefined,
): Promise<void> {
  if (scan.unsupported || scan.retainedDataEntries.length === 0) return;
  if (maxFiles !== undefined && scan.retainedDataEntries.length + scan.deleteEntries.length > maxFiles) return;
  const needsBytes = maxBytes !== undefined && scan.estimatedBytes > maxBytes;
  const needsRows = maxRows !== undefined && scan.estimatedRows > maxRows;
  if (!needsBytes && !needsRows) return;

  const hasDeletes = scan.deleteEntries.length > 0;
  const rowStart = options.rowStart ?? 0;
  const rowEnd = options.rowEnd ?? Infinity;
  const canSliceRowGroups =
    !hasDeletes && !scan.normalizedFilter && Number.isFinite(rowEnd) && rowStart >= 0 && rowEnd >= rowStart;
  const hasColumnProjection = Boolean(options.columns && options.columns.length > 0);
  const canRefineRows = Boolean(scan.normalizedFilter) || canSliceRowGroups;
  const canRefineBytes = Boolean(scan.normalizedFilter) || canSliceRowGroups || hasColumnProjection;
  // When deletes prevent row-group slicing, row counts cannot shrink without a filter,
  // and bytes cannot shrink without either a filter or column projection.
  if (needsRows && !canRefineRows) return;
  if (!canRefineBytes && !canRefineRows) return;

  const neededLogicalCols = hasColumnProjection ? new Set<string>(options.columns!) : undefined;
  if (neededLogicalCols && scan.normalizedFilter) {
    collectFilterTopColumns(scan.normalizedFilter, neededLogicalCols);
  }

  let refinedBytes = scan.deleteBytes;
  let refinedRows = scan.deleteRows;
  let globalRowCursor = 0;

  try {
    const entries = scan.retainedDataEntries;
    const metas = new Array<FileMetaData>(entries.length);
    const maxConc = options.rowGroupConcurrency !== undefined
      ? Math.max(1, Math.min(6, Math.trunc(options.rowGroupConcurrency)))
      : 6;
    const concurrency = Math.min(entries.length, maxConc);
    let nextIdx = 0;
    const fetchWorker = async (): Promise<void> => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= entries.length) return;
        const entry = entries[idx]!;
        const fileSize = Number(entry.data_file.file_size_in_bytes ?? 0);
        const { meta } = await getCachedParquetMetadata(scan, entry.data_file.file_path, fileSize);
        metas[idx] = meta;
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => fetchWorker()));

    const fetchSize = scan.ctx.initialFetchSize ?? DEFAULT_FOOTER_FETCH_BYTES;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const meta = metas[i]!;
      const fileSize = Number(entry.data_file.file_size_in_bytes ?? 0);
      const tree = parquetSchema(meta);
      const physicalColumns: string[] = [];
      const elementsByPath: Record<string, SchemaElement> = Object.create(null) as Record<string, SchemaElement>;
      collectParquetLeafPaths(tree, [], physicalColumns, elementsByPath);

      const fieldMap = resolveParquetFieldMap(meta, scan.schema, scan.metadata);
      const physFilter = scan.pruningFilter
        ? remapPruningFilterToPhysical(scan.pruningFilter, fieldMap.logicalToPhysical)
        : undefined;
      const neededPhysCols = neededLogicalCols
        ? new Set<string>(
            [...neededLogicalCols]
              .map((c) => fieldMap.logicalToPhysical.get(c))
              .filter((p): p is string => p !== undefined),
          )
        : undefined;

      let fileBytes = 0;
      let totalCompressedAllRgs = 0;
      let fileRetainedRgs = 0;
      for (const rg of meta.row_groups) {
        const rgRows = Number(rg.num_rows);
        const rgStart = globalRowCursor;
        const rgEnd = globalRowCursor + rgRows;
        globalRowCursor = rgEnd;

        let rgAllCompressed = 0;
        for (const chunk of rg.columns) {
          const compressed = Number(chunk.meta_data?.total_compressed_size ?? 0);
          if (Number.isFinite(compressed) && compressed > 0) rgAllCompressed += compressed;
        }
        totalCompressedAllRgs += rgAllCompressed;

        if (canSliceRowGroups && (rgEnd <= rowStart || rgStart >= rowEnd)) {
          continue;
        }
        if (
          physFilter &&
          canSkipRowGroup({
            rowGroup: rg,
            physicalColumns,
            filter: physFilter,
            schemaElements: elementsByPath,
            strict: false,
          })
        ) {
          continue;
        }
        fileRetainedRgs++;
        if (canSliceRowGroups) {
          refinedRows += Math.max(0, Math.min(rgEnd, rowEnd) - Math.max(rgStart, rowStart));
        } else {
          refinedRows += rgRows;
        }
        for (const chunk of rg.columns) {
          const topCol = chunk.meta_data?.path_in_schema?.[0];
          if (neededPhysCols && topCol !== undefined && !neededPhysCols.has(topCol)) continue;
          const compressed = Number(chunk.meta_data?.total_compressed_size ?? 0);
          if (Number.isFinite(compressed) && compressed > 0) fileBytes += compressed;
        }
      }
      if (fileRetainedRgs > 0) {
        const actualFooterOverhead =
          fileSize > totalCompressedAllRgs ? Math.min(fetchSize, fileSize - totalCompressedAllRgs) : 0;
        refinedBytes += fileSize > 0 ? Math.min(fileSize, fileBytes + actualFooterOverhead) : fileBytes;
      }
    }
  } catch {
    // Keep conservative manifest-level estimate if footer inspection fails.
    return;
  }

  scan.estimatedBytes = scan.wholeFileBytes > 0 ? Math.min(scan.wholeFileBytes, refinedBytes) : refinedBytes;
  scan.estimatedRows = refinedRows;
  scan.budgetBasis = "parquet-footer";
}

function checkEdgeBudget(
  scan: PreparedScan,
  maxFiles: number | undefined,
  maxBytes: number | undefined,
  maxRows: number | undefined,
): EscalationInfo | undefined {
  const totalFiles = scan.retainedDataEntries.length + scan.deleteEntries.length;
  const estimate: Estimate = Object.freeze({
    rows: BigInt(Math.trunc(scan.estimatedRows)),
    marks: 0n,
    parts: totalFiles,
    unknown: Object.freeze([]),
  });
  if (maxFiles !== undefined && totalFiles > maxFiles) {
    const fileLabel =
      scan.deleteEntries.length > 0
        ? `Retained Iceberg file count (${scan.retainedDataEntries.length} data + ${scan.deleteEntries.length} delete = ${totalFiles})`
        : `Retained Iceberg data file count (${totalFiles})`;
    return {
      code: "E-BUDGET",
      reason: `${fileLabel} exceeds edge maxFiles budget (${maxFiles}).`,
      estimate,
    };
  }
  if (maxBytes !== undefined && scan.estimatedBytes > maxBytes) {
    const avgMiB = totalFiles > 0 ? (scan.wholeFileBytes / totalFiles / (1024 * 1024)).toFixed(1) : "0.0";
    const basisDetail =
      scan.budgetBasis === "whole-file"
        ? `whole-file across ${totalFiles} file(s), avg ${avgMiB} MiB/file`
        : `${scan.budgetBasis}, whole-file ${scan.wholeFileBytes} B across ${totalFiles} file(s)`;
    return {
      code: "E-BUDGET",
      reason: `Estimated Iceberg scan size (${scan.estimatedBytes} B; ${basisDetail}) exceeds edge maxBytes budget (${maxBytes} B).`,
      estimate,
    };
  }
  if (maxRows !== undefined && scan.estimatedRows > maxRows) {
    return {
      code: "E-BUDGET",
      reason: `Estimated Iceberg row count (${scan.estimatedRows}; basis: ${scan.budgetBasis}) exceeds edge maxRows budget (${maxRows}).`,
      estimate,
    };
  }
  return undefined;
}

interface ExactEqualityDeleteGroup {
  readonly deleteEntry: ManifestEntry;
  readonly equalityIds: readonly number[];
  readonly rows: readonly ReadonlyMap<number, unknown>[];
}

function resolveDeleteColumnNameById(
  meta: FileMetaData,
  equalityIds: readonly number[],
  schemaFieldById: ReadonlyMap<number, IcebergSchemaField>,
): ReadonlyMap<number, string> {
  const tree = parquetSchema(meta);
  const byId = new Map<number, string>();
  const byName = new Map<string, string>();
  for (const child of tree.children) {
    byName.set(child.element.name, child.element.name);
    if (typeof child.element.field_id === "number") {
      byId.set(child.element.field_id, child.element.name);
    }
  }
  const kv = meta.key_value_metadata?.find((k) => k.key === "iceberg.schema");
  if (kv?.value) {
    try {
      const parsed = JSON.parse(kv.value) as { readonly fields?: readonly { readonly id: number; readonly name: string }[] };
      if (Array.isArray(parsed.fields)) {
        for (const f of parsed.fields) {
          const hit = byName.get(sanitize(f.name)) ?? byName.get(f.name);
          if (hit && !byId.has(f.id)) byId.set(f.id, hit);
        }
      }
    } catch {
      // Ignore malformed embedded schema.
    }
  }
  const out = new Map<number, string>();
  for (const id of equalityIds) {
    const direct = byId.get(id);
    if (direct) {
      out.set(id, direct);
      continue;
    }
    const schemaField = schemaFieldById.get(id);
    if (schemaField) {
      const hit = byName.get(schemaField.name) ?? byName.get(sanitize(schemaField.name));
      if (hit) out.set(id, hit);
    }
  }
  return out;
}

function resolvePhysicalColForField(fieldMap: ParquetFieldResolution, sf: IcebergSchemaField): string | undefined {
  const direct = fieldMap.fieldIdToPhysical.get(sf.id) ?? fieldMap.rawByFieldId.get(sf.id);
  if (direct) return direct;
  const mappedNames = fieldMap.nameMappingById.get(sf.id);
  if (mappedNames) {
    for (const candidate of mappedNames) {
      const hit = fieldMap.byName.get(candidate) ?? fieldMap.byName.get(sanitize(candidate));
      if (hit) return hit;
    }
  }
  if (!fieldMap.hasAnyIds && fieldMap.nameMappingById.size === 0) {
    return fieldMap.byName.get(sf.name) ?? fieldMap.byName.get(sanitize(sf.name));
  }
  return undefined;
}

async function fetchExactDeleteMaps(
  scan: PreparedScan,
  allFieldById: ReadonlyMap<number, IcebergSchemaField>,
): Promise<{
  readonly positionDeletesMap: Awaited<ReturnType<typeof fetchDeleteMaps>>["positionDeletesMap"];
  readonly equalityDeleteGroups: readonly ExactEqualityDeleteGroup[];
}> {
  const posEntries = scan.deleteEntries.filter((e) => e.data_file.content === 1);
  const eqEntries = scan.deleteEntries.filter((e) => e.data_file.content === 2);

  const posPromise =
    posEntries.length > 0
      ? fetchDeleteMaps(posEntries, scan.resolver).then((r) => r.positionDeletesMap)
      : Promise.resolve(new Map() as Awaited<ReturnType<typeof fetchDeleteMaps>>["positionDeletesMap"]);

  const eqPromise = Promise.all(
    eqEntries.map(async (deleteEntry): Promise<ExactEqualityDeleteGroup> => {
      const eqIds = deleteEntry.data_file.equality_ids ?? [];
      if (eqIds.length === 0) {
        fail("E-IR", `Iceberg equality delete file ${deleteEntry.data_file.file_path} is missing equality_ids.`);
      }
      const fileSize = Number(deleteEntry.data_file.file_size_in_bytes ?? 0);
      const { asyncBuffer, meta } = await getCachedParquetMetadata(scan, deleteEntry.data_file.file_path, fileSize);
      const strippedMeta = stripDecimalTagsFromMeta(meta);
      const tree = parquetSchema(meta);
      const nodeByName = new Map<string, SchemaTree>();
      for (const child of tree.children) nodeByName.set(child.element.name, child);
      const colById = resolveDeleteColumnNameById(meta, eqIds, allFieldById);
      const readCols: string[] = [];
      for (const id of eqIds) {
        const col = colById.get(id);
        if (!col) {
          fail("E-CAPABILITY", `Equality delete file ${deleteEntry.data_file.file_path} does not contain field_id ${id}.`);
        }
        if (!readCols.includes(col)) readCols.push(col);
      }
      const rawRows = await parquetReadObjects({
        file: asyncBuffer,
        metadata: strippedMeta,
        columns: readCols,
        compressors,
        parsers: EXACT_PARQUET_PARSERS,
        utf8: false,
      });
      const rows = rawRows.map((rawRow) => {
        const pred = new Map<number, unknown>();
        for (const id of eqIds) {
          const phys = colById.get(id)!;
          const sf = allFieldById.get(id);
          const converted = sf
            ? convertRawParquetValue(rawRow[phys], sf.dtype, nodeByName.get(phys), sf.icebergType)
            : rawRow[phys];
          pred.set(id, converted);
        }
        return pred;
      });
      return { deleteEntry, equalityIds: eqIds, rows };
    }),
  );

  const [positionDeletesMap, equalityDeleteGroups] = await Promise.all([posPromise, eqPromise]);
  return { positionDeletesMap, equalityDeleteGroups };
}

function exactValuesEqual(a: unknown, b: unknown, dtype: ChDtype | undefined): boolean {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (dtype) {
    const cmp = compareComparableValues(coerceFilterComparable(a, dtype), coerceFilterComparable(b, dtype), dtype);
    if (cmp !== null) return cmp === 0;
  }
  return a === b;
}

function matchesExactEqualityPredicate(
  rowByFieldId: ReadonlyMap<number, unknown>,
  predicate: ReadonlyMap<number, unknown>,
  allFieldById: ReadonlyMap<number, IcebergSchemaField>,
): boolean {
  for (const [fieldId, expected] of predicate.entries()) {
    if (!rowByFieldId.has(fieldId)) {
      fail("E-CAPABILITY", `Equality delete targets unmapped or nested field_id ${fieldId}, which requires ClickHouse execution.`);
    }
    const actual = rowByFieldId.get(fieldId);
    const sf = allFieldById.get(fieldId);
    if (!exactValuesEqual(actual, expected, sf?.dtype)) return false;
  }
  return true;
}

async function readExactIcebergDataFile(opts: {
  readonly scan: PreparedScan;
  readonly dataEntry: ManifestEntry;
  readonly fileRowStart: number;
  readonly fileRowEnd: number;
  readonly neededFields: readonly IcebergSchemaField[];
  readonly allFieldById: ReadonlyMap<number, IcebergSchemaField>;
  readonly rawSchemaFieldById: ReadonlyMap<number, Record<string, unknown>>;
  readonly positionDeletesMap: Awaited<ReturnType<typeof fetchDeleteMaps>>["positionDeletesMap"];
  readonly equalityDeleteGroups: readonly ExactEqualityDeleteGroup[];
  readonly rowGroupConcurrency: number;
  readonly signal?: AbortSignal;
}): Promise<Record<string, unknown>[]> {
  const {
    scan,
    dataEntry,
    fileRowStart,
    fileRowEnd,
    neededFields,
    allFieldById,
    rawSchemaFieldById,
    positionDeletesMap,
    equalityDeleteGroups,
    rowGroupConcurrency,
    signal,
  } = opts;
  if (fileRowStart >= fileRowEnd) return [];

  const { data_file, partition_spec_id } = dataEntry;
  const partitionSpec = scan.metadata["partition-specs"].find((s) => s["spec-id"] === partition_spec_id);
  const fileSize = Number(data_file.file_size_in_bytes ?? 0);
  const { asyncBuffer, meta } = await getCachedParquetMetadata(scan, data_file.file_path, fileSize);
  const strippedMeta = stripDecimalTagsFromMeta(meta);
  const fieldMap = resolveParquetFieldMap(meta, scan.schema, scan.metadata);

  const positionDeletes = applicablePositionDeletes(dataEntry, positionDeletesMap.get(data_file.file_path), scan.metadata);
  const applicableEqGroups = equalityDeleteGroups.filter((g) =>
    deleteFileAppliesToDataEntry(dataEntry, g.deleteEntry, scan.metadata, "equality"),
  );

  // Build union of fields we must decode for output, exact 3VL filter, and equality delete matching
  // (including dropped historical top-level columns without adding them to output `mapped`).
  const neededIds = new Set<number>();
  const fieldIdsToDecode = new Map<number, IcebergSchemaField>();
  for (const f of neededFields) {
    neededIds.add(f.id);
    fieldIdsToDecode.set(f.id, f);
  }
  for (const g of applicableEqGroups) {
    for (const id of g.equalityIds) {
      const sf = allFieldById.get(id);
      if (!sf) {
        fail("E-CAPABILITY", `Iceberg equality delete targets nested or unmapped field_id ${id}, which requires ClickHouse execution.`);
      }
      if (!fieldIdsToDecode.has(id)) fieldIdsToDecode.set(id, sf);
    }
  }

  const physById = new Map<number, string>();
  const readColsSet = new Set<string>();
  for (const sf of fieldIdsToDecode.values()) {
    const phys = resolvePhysicalColForField(fieldMap, sf);
    if (phys) {
      physById.set(sf.id, phys);
      readColsSet.add(phys);
    }
  }
  const readColumns =
    readColsSet.size > 0
      ? [...readColsSet]
      : [...fieldMap.logicalToPhysical.values()].slice(0, 1);

  const physPruningFilter = scan.pruningFilter
    ? remapPruningFilterToPhysical(scan.pruningFilter, fieldMap.logicalToPhysical)
    : undefined;

  const parquetScanResult = await parquetScan({
    file: asyncBuffer,
    metadata: meta,
    columns: readColumns,
    ...(physPruningFilter ? { pruningFilter: physPruningFilter } : {}),
    rowStart: fileRowStart,
    rowEnd: fileRowEnd,
    compressors,
    filterStrict: false,
    useBloomFilters: true,
    usePageIndex: true,
    utf8: false,
  });
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

  const ranges = parquetScanResult.ranges;
  if (ranges.length === 0) return [];

  const resolveFieldFallback = (sf: IcebergSchemaField): unknown => {
    const partField = partitionSpec?.fields.find(
      (pf) => pf["source-id"] === sf.id && pf.transform === "identity",
    );
    if (partField && Object.prototype.hasOwnProperty.call(data_file.partition, partField.name)) {
      const rawPart = (data_file.partition as Record<string, unknown>)[partField.name];
      return rawPart === undefined ? null : normalizeIcebergValue(rawPart, sf.dtype);
    }
    const rawField = rawSchemaFieldById.get(sf.id);
    if (rawField && rawField["initial-default"] !== undefined) {
      return normalizeIcebergValue(rawField["initial-default"], sf.dtype);
    }
    return null;
  };

  const fallbacks = new Map<number, unknown>();
  for (const sf of fieldIdsToDecode.values()) {
    if (!physById.has(sf.id)) {
      fallbacks.set(sf.id, resolveFieldFallback(sf));
    }
  }

  const readRange = async (range: { readonly rowStart: number; readonly rowEnd: number }): Promise<Record<string, unknown>[]> => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const rawRows = await parquetReadObjects({
      file: asyncBuffer,
      metadata: strippedMeta,
      columns: readColumns,
      rowStart: range.rowStart,
      rowEnd: range.rowEnd,
      compressors,
      useOffsetIndex: true,
      parsers: EXACT_PARQUET_PARSERS,
      utf8: false,
    });
    const out: Record<string, unknown>[] = [];
    for (let idx = 0; idx < rawRows.length; idx++) {
      const pos = BigInt(range.rowStart + idx);
      if (positionDeletes.has(pos)) continue;
      const rawRow = rawRows[idx]!;
      const rowByFieldId = new Map<number, unknown>();
      const mapped: Record<string, unknown> = {};
      for (const sf of fieldIdsToDecode.values()) {
        const phys = physById.get(sf.id);
        let val: unknown;
        if (phys !== undefined) {
          val = convertRawParquetValue(
            rawRow[phys],
            sf.dtype,
            fieldMap.physicalNodeByName.get(phys),
            sf.icebergType,
            fieldMap.fileFieldById.get(sf.id)?.type,
          );
        } else {
          val = fallbacks.get(sf.id) ?? null;
        }
        rowByFieldId.set(sf.id, val);
        if (neededIds.has(sf.id)) mapped[sf.name] = val;
      }
      if (
        applicableEqGroups.length > 0 &&
        applicableEqGroups.some((g) =>
          g.rows.some((pred) => matchesExactEqualityPredicate(rowByFieldId, pred, allFieldById)),
        )
      ) {
        continue;
      }
      if (!matchesNormalizedFilter(mapped, scan.normalizedFilter, scan.schemaFields)) {
        continue;
      }
      out.push(mapped);
    }
    return out;
  };

  const concurrency = Math.max(1, Math.trunc(rowGroupConcurrency));
  if (concurrency === 1 || ranges.length <= 1) {
    const all: Record<string, unknown>[] = [];
    for (const r of ranges) {
      const batch = await readRange(r);
      for (const row of batch) all.push(row);
    }
    return all;
  }

  const results: Record<string, unknown>[][] = new Array(ranges.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++;
      if (idx >= ranges.length) break;
      results[idx] = await readRange(ranges[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, () => worker()));
  return results.flat();
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

async function materializePreparedScan(
  scan: PreparedScan,
  options: OpenIcebergTableOptions,
): Promise<{ readonly frame: IcebergLocalFrame<DynamicSchema>; readonly table: Table<DynamicSchema>; readonly stats: IcebergScanStats }> {
  const selectedFields: readonly IcebergSchemaField[] = options.columns
    ? options.columns.map((name) => {
        const found = scan.schemaFields.find((f) => f.name === name);
        if (!found) {
          fail("E-NAME", `Iceberg table does not contain column ${JSON.stringify(name)}.`, {
            suggestion: `Available columns: ${scan.schemaFields.map((f) => f.name).join(", ")}`,
          });
        }
        return found;
      })
    : scan.schemaFields;

  const rowStart = options.rowStart ?? 0;
  const rowEnd = options.rowEnd ?? Infinity;
  if (!Number.isSafeInteger(rowStart) || rowStart < 0) {
    fail("E-TYPE", `openIcebergTable() rowStart must be a non-negative integer.`);
  }
  if (rowEnd !== Infinity && (!Number.isSafeInteger(rowEnd) || rowEnd < rowStart)) {
    fail("E-TYPE", `openIcebergTable() rowEnd must be an integer >= rowStart.`);
  }

  const neededFieldMap = new Map<string, IcebergSchemaField>();
  for (const f of selectedFields) neededFieldMap.set(f.name, f);
  if (scan.normalizedFilter) {
    const filterTopCols = new Set<string>();
    collectFilterTopColumns(scan.normalizedFilter, filterTopCols);
    for (const colName of filterTopCols) {
      const found = scan.schemaFields.find((f) => f.name === colName);
      if (found) neededFieldMap.set(found.name, found);
    }
  }
  const neededFields = [...neededFieldMap.values()];
  const { fieldsById: allFieldById, rawById: rawSchemaFieldById } = buildHistoricalTopFieldById(
    scan.metadata,
    scan.schemaFields,
  );

  const rowGroupConcurrency = options.rowGroupConcurrency ?? DEFAULT_ROW_GROUP_CONCURRENCY;
  const allRows: Record<string, unknown>[] = [];

  if (scan.retainedDataEntries.length > 0 && rowStart < rowEnd) {
    try {
      const hasDeletes = scan.deleteEntries.length > 0;
      const { positionDeletesMap, equalityDeleteGroups } = hasDeletes
        ? await fetchExactDeleteMaps(scan, allFieldById)
        : {
            positionDeletesMap: new Map() as Awaited<ReturnType<typeof fetchDeleteMaps>>["positionDeletesMap"],
            equalityDeleteGroups: [] as readonly ExactEqualityDeleteGroup[],
          };

      const useGlobalSlice = hasDeletes || scan.normalizedFilter !== undefined;
      const fileReads: { readonly entry: ManifestEntry; readonly fileRowStart: number; readonly fileRowEnd: number }[] = [];
      if (useGlobalSlice) {
        for (const entry of scan.retainedDataEntries) {
          fileReads.push({ entry, fileRowStart: 0, fileRowEnd: Number(entry.data_file.record_count) });
        }
      } else {
        let skipRows = rowStart;
        let fileIdx = 0;
        while (
          fileIdx < scan.retainedDataEntries.length &&
          skipRows >= Number(scan.retainedDataEntries[fileIdx]!.data_file.record_count)
        ) {
          skipRows -= Number(scan.retainedDataEntries[fileIdx]!.data_file.record_count);
          fileIdx++;
        }
        let remaining = rowEnd === Infinity ? Infinity : rowEnd - rowStart;
        for (let i = fileIdx; i < scan.retainedDataEntries.length && remaining > 0; i++) {
          const entry = scan.retainedDataEntries[i]!;
          const recCount = Number(entry.data_file.record_count);
          const fStart = i === fileIdx ? skipRows : 0;
          const avail = recCount - fStart;
          if (avail <= 0) continue;
          const take = remaining === Infinity ? avail : Math.min(remaining, avail);
          fileReads.push({ entry, fileRowStart: fStart, fileRowEnd: fStart + take });
          if (remaining !== Infinity) remaining -= take;
        }
      }

      const perFile = await Promise.all(
        fileReads.map(({ entry, fileRowStart, fileRowEnd }) =>
          readExactIcebergDataFile({
            scan,
            dataEntry: entry,
            fileRowStart,
            fileRowEnd,
            neededFields,
            allFieldById,
            rawSchemaFieldById,
            positionDeletesMap,
            equalityDeleteGroups,
            rowGroupConcurrency,
            ...(options.signal ? { signal: options.signal } : {}),
          }),
        ),
      );

      const flat = perFile.flat();
      const sliced = useGlobalSlice
        ? flat.slice(rowStart, rowEnd === Infinity ? undefined : rowEnd)
        : flat;
      for (const r of sliced) allRows.push(r);
    } catch (err) {
      if (err instanceof ChdfError || isAbortError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      fail("E-CAPABILITY", `Edge Iceberg reader could not decode this table file: ${msg}`, {
        cause: err,
        suggestion: "Escalate to ClickHouse via adaptiveExecute() with a `connection`.",
      });
    }
  }

  const table = makeTableFromRows(selectedFields, allRows, `iceberg:${scan.snapshotIdText || "empty"}`);
  const stats = toScanStats(scan, table.numRows, false);
  const localFrame = toLocal(table, options.local) as unknown as LocalFrame<DynamicSchema>;
  const frame = wrapIcebergLocalFrame(localFrame, table, stats);
  return { frame, table, stats };
}

/**
 * Open an Apache Iceberg v1–v3 table purely in JavaScript (browser, edge Worker, or Node 22+)
 * over HTTP Range requests with manifest-list, partition, file-bound, and Parquet row-group pruning.
 *
 * Returns a non-thenable `IcebergLocalFrame` exposing all `LocalFrame` verbs alongside frozen
 * lakehouse metadata (`snapshotId`, `schema`, `totalDataFiles`, `prunedDataFiles`, `scannedDataFiles`,
 * `scannedBytes`, `rowCount`, `partitionFilterApplied`, `warnings`, `stats`).
 */
export async function openIcebergTable(
  target: IcebergTableTarget,
  options: OpenIcebergTableOptions = {},
): Promise<IcebergLocalFrame<DynamicSchema>> {
  const scan = await prepareScan(target, options, "openIcebergTable");
  if (scan.unsupported) {
    fail(scan.unsupported.code, scan.unsupported.reason, {
      ...(scan.unsupported.estimate ? { estimate: scan.unsupported.estimate } : {}),
      suggestion: "Use adaptiveExecute() with a ClickHouse `connection` to escalate automatically.",
    });
  }
  await refineEdgeBudgetFromParquetFooters(scan, options, options.maxFiles, options.maxBytes, options.maxRows);
  const budgetHit = checkEdgeBudget(scan, options.maxFiles, options.maxBytes, options.maxRows);
  if (budgetHit) {
    fail(budgetHit.code, budgetHit.reason, {
      ...(budgetHit.estimate ? { estimate: budgetHit.estimate } : {}),
      suggestion: "Project narrower `columns`, add a selective `filter`, raise the edge budget, or use adaptiveExecute() with a ClickHouse `connection`.",
    });
  }
  const { frame } = await materializePreparedScan(scan, options);
  return frame;
}

function resolveFilterFieldExpr(
  row: Record<string, any>,
  fieldPath: string,
  schemaFields: readonly IcebergSchemaField[],
): { readonly expr: any; readonly dtype: ChDtype } {
  const parts = fieldPath.split(".");
  const topName = parts[0]!;
  const field = schemaFields.find((f) => f.name === topName);
  if (!field) {
    fail("E-NAME", `Iceberg filter references unknown column ${JSON.stringify(fieldPath)}.`, {
      suggestion: `Available columns: ${schemaFields.map((f) => f.name).join(", ")}`,
    });
  }
  let expr = row[topName];
  if (!expr) {
    fail("E-NAME", `Escalated ClickHouse frame does not expose column ${JSON.stringify(topName)}.`);
  }
  let curDtype: ChDtype = field.dtype;
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    const base = curDtype.kind === "nullable" ? curDtype.inner : curDtype;
    if (base.kind !== "tuple") {
      fail("E-TYPE", `Iceberg filter path ${JSON.stringify(fieldPath)} traverses non-struct column ${JSON.stringify(parts.slice(0, i).join("."))}.`);
    }
    const idx = base.elements.findIndex((el) => el.name === seg);
    if (idx < 0) {
      fail("E-NAME", `Iceberg struct column ${JSON.stringify(parts.slice(0, i).join("."))} has no field ${JSON.stringify(seg)}.`);
    }
    const validName = /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg);
    expr = validName && typeof expr.tupleField === "function" ? expr.tupleField(seg) : expr.tupleAt(idx + 1);
    curDtype = base.elements[idx]!.dtype;
  }
  return { expr, dtype: curDtype };
}

function normalizeEscalationLiteral(val: unknown, dtype: ChDtype): unknown {
  if (val === null || val === undefined) return val;
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  switch (base.kind) {
    case "date": {
      if (val instanceof Date) {
        if (!Number.isFinite(val.getTime())) fail("E-TYPE", "Iceberg filter Date literal must be valid.");
        return civilDate(BigInt(Math.floor(val.getTime() / 86_400_000))).text;
      }
      if (typeof val === "number" && Number.isFinite(val)) {
        return civilDate(BigInt(Math.trunc(val))).text;
      }
      return val;
    }
    case "datetime64": {
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/.test(trimmed)) {
          return `${trimmed}Z`;
        }
        return trimmed;
      }
      return val;
    }
    case "decimal": {
      if (isDecimalValue(val)) {
        return formatDecimal(parseDecimalString(formatDecimal(val.unscaled, val.scale), base.scale), base.scale);
      }
      if (typeof val === "number" && Number.isFinite(val)) {
        return formatDecimal(parseDecimalString(String(val), base.scale), base.scale);
      }
      if (typeof val === "bigint") {
        return formatDecimal(val, base.scale);
      }
      if (typeof val === "string") {
        return formatDecimal(parseDecimalString(val, base.scale), base.scale);
      }
      return val;
    }
    case "int": {
      if (base.bits === 64 && typeof val === "number" && Number.isSafeInteger(val)) {
        return BigInt(val);
      }
      return val;
    }
    default:
      return val;
  }
}

type EscalationBound =
  | { readonly kind: "exact"; readonly lit: unknown }
  | { readonly kind: "between"; readonly floorLit: unknown }
  | { readonly kind: "belowMin" }
  | { readonly kind: "aboveMax" };

function intBounds(bits: number, signed: boolean): readonly [bigint, bigint] {
  if (signed) {
    const half = 1n << BigInt(bits - 1);
    return [-half, half - 1n];
  }
  return [0n, (1n << BigInt(bits)) - 1n];
}

function classifyEscalationBound(val: unknown, dtype: ChDtype): EscalationBound {
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  if (base.kind === "int") {
    const [minB, maxB] = intBounds(base.bits, base.signed);
    const toIntLit = (b: bigint): unknown => (base.bits === 64 ? b : Number(b));
    let exactDec: ExactDecimal | undefined;
    if (typeof val === "bigint") {
      if (val < minB) return { kind: "belowMin" };
      if (val > maxB) return { kind: "aboveMax" };
      return { kind: "exact", lit: toIntLit(val) };
    }
    if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        if (Number.isNaN(val)) return { kind: "exact", lit: normalizeEscalationLiteral(val, dtype) };
        return val < 0 ? { kind: "belowMin" } : { kind: "aboveMax" };
      }
      if (Number.isInteger(val)) {
        const bi = BigInt(val);
        if (bi < minB) return { kind: "belowMin" };
        if (bi > maxB) return { kind: "aboveMax" };
        return { kind: "exact", lit: toIntLit(bi) };
      }
      const fl = BigInt(Math.floor(val));
      if (fl < minB) return { kind: "belowMin" };
      if (fl >= maxB) return { kind: "aboveMax" };
      return { kind: "between", floorLit: toIntLit(fl) };
    }
    if (typeof val === "string") {
      exactDec = parseExactDecimal(val);
      if (exactDec) {
        if (exactDec.scale === 0) {
          if (exactDec.unscaled < minB) return { kind: "belowMin" };
          if (exactDec.unscaled > maxB) return { kind: "aboveMax" };
          return { kind: "exact", lit: toIntLit(exactDec.unscaled) };
        }
        const div = 10n ** BigInt(exactDec.scale);
        const rem = exactDec.unscaled % div;
        const fl = exactDec.unscaled >= 0n ? exactDec.unscaled / div : rem === 0n ? exactDec.unscaled / div : exactDec.unscaled / div - 1n;
        if (rem === 0n) {
          if (fl < minB) return { kind: "belowMin" };
          if (fl > maxB) return { kind: "aboveMax" };
          return { kind: "exact", lit: toIntLit(fl) };
        }
        if (fl < minB) return { kind: "belowMin" };
        if (fl >= maxB) return { kind: "aboveMax" };
        return { kind: "between", floorLit: toIntLit(fl) };
      }
    }
    return { kind: "exact", lit: normalizeEscalationLiteral(val, dtype) };
  }
  if (base.kind === "decimal") {
    let dec: ExactDecimal | undefined;
    if (isDecimalValue(val)) dec = { __exactDec: true, unscaled: val.unscaled, scale: val.scale };
    else if (typeof val === "bigint") dec = { __exactDec: true, unscaled: val, scale: base.scale };
    else if (typeof val === "number" && Number.isFinite(val)) dec = parseExactDecimal(String(val));
    else if (typeof val === "string") dec = parseExactDecimal(val);
    if (dec) {
      const maxAbs = 10n ** BigInt(base.precision) - 1n;
      const minB = -maxAbs;
      if (dec.scale <= base.scale) {
        const scaled = dec.unscaled * 10n ** BigInt(base.scale - dec.scale);
        if (scaled < minB) return { kind: "belowMin" };
        if (scaled > maxAbs) return { kind: "aboveMax" };
        return { kind: "exact", lit: formatDecimal(scaled, base.scale) };
      }
      const div = 10n ** BigInt(dec.scale - base.scale);
      const rem = dec.unscaled % div;
      const fl = dec.unscaled >= 0n ? dec.unscaled / div : rem === 0n ? dec.unscaled / div : dec.unscaled / div - 1n;
      if (rem === 0n) {
        if (fl < minB) return { kind: "belowMin" };
        if (fl > maxAbs) return { kind: "aboveMax" };
        return { kind: "exact", lit: formatDecimal(fl, base.scale) };
      }
      if (fl < minB) return { kind: "belowMin" };
      if (fl >= maxAbs) return { kind: "aboveMax" };
      return { kind: "between", floorLit: formatDecimal(fl, base.scale) };
    }
  }
  return { kind: "exact", lit: normalizeEscalationLiteral(val, dtype) };
}

function buildEscalationCmp(colExpr: any, dtype: ChDtype, op: "$eq" | "$ne" | "$gt" | "$gte" | "$lt" | "$lte", target: unknown): any {
  const b = classifyEscalationBound(target, dtype);
  if (b.kind === "exact") {
    if (op === "$eq") return colExpr.eq(b.lit);
    if (op === "$ne") return colExpr.ne(b.lit);
    if (op === "$gt") return colExpr.gt(b.lit);
    if (op === "$gte") return colExpr.ge(b.lit);
    if (op === "$lt") return colExpr.lt(b.lit);
    return colExpr.le(b.lit);
  }
  // 3VL-safe always-false / always-true on non-null rows (returns NULL on NULL rows).
  const false3vl = () => colExpr.ne(colExpr);
  const true3vl = () => colExpr.eq(colExpr);
  if (b.kind === "between") {
    if (op === "$eq") return false3vl();
    if (op === "$ne") return true3vl();
    if (op === "$lt" || op === "$lte") return colExpr.le(b.floorLit);
    return colExpr.gt(b.floorLit);
  }
  if (b.kind === "belowMin") {
    if (op === "$gt" || op === "$gte" || op === "$ne") return true3vl();
    return false3vl();
  }
  // aboveMax
  if (op === "$lt" || op === "$lte" || op === "$ne") return true3vl();
  return false3vl();
}

function buildIcebergConditionExpr(colExpr: any, dtype: ChDtype, condition: unknown, fieldPath: string): any {
  if (condition === null || condition === undefined) {
    return colExpr.isNull();
  }
  if (isScalarFilterLiteral(condition)) {
    return buildEscalationCmp(colExpr, dtype, "$eq", condition);
  }
  const entries = Object.entries(condition as Record<string, unknown>);
  if (entries.length === 0) return literal(true);
  const parts: any[] = [];
  for (const [op, target] of entries) {
    switch (op) {
      case "$eq":
        parts.push(
          target === null || target === undefined
            ? colExpr.isNull()
            : buildEscalationCmp(colExpr, dtype, "$eq", target),
        );
        break;
      case "$ne":
        parts.push(
          target === null || target === undefined
            ? colExpr.isNotNull()
            : buildEscalationCmp(colExpr, dtype, "$ne", target),
        );
        break;
      case "$gt":
      case "$gte":
      case "$lt":
      case "$lte":
        parts.push(buildEscalationCmp(colExpr, dtype, op, target));
        break;
      case "$in": {
        if (!Array.isArray(target)) fail("E-TYPE", `Iceberg filter $in on ${JSON.stringify(fieldPath)} requires an array.`);
        const rawNonNull = target.filter((v) => v !== null && v !== undefined);
        const hasNull = rawNonNull.length !== target.length;
        const exactLits: unknown[] = [];
        for (const v of rawNonNull) {
          const b = classifyEscalationBound(v, dtype);
          if (b.kind === "exact") exactLits.push(b.lit);
        }
        if (exactLits.length === 0) {
          parts.push(hasNull ? colExpr.isNull() : rawNonNull.length > 0 ? colExpr.ne(colExpr) : literal(false));
        } else {
          const inExpr = colExpr.isIn(exactLits);
          parts.push(hasNull ? inExpr.or(colExpr.isNull()) : inExpr);
        }
        break;
      }
      case "$nin": {
        if (!Array.isArray(target)) fail("E-TYPE", `Iceberg filter $nin on ${JSON.stringify(fieldPath)} requires an array.`);
        const rawNonNull = target.filter((v) => v !== null && v !== undefined);
        const hasNull = rawNonNull.length !== target.length;
        const exactLits: unknown[] = [];
        for (const v of rawNonNull) {
          const b = classifyEscalationBound(v, dtype);
          if (b.kind === "exact") exactLits.push(b.lit);
        }
        if (exactLits.length === 0) {
          parts.push(hasNull ? colExpr.isNotNull() : rawNonNull.length > 0 ? colExpr.eq(colExpr) : literal(true));
        } else {
          const notInExpr = colExpr.isIn(exactLits).not();
          parts.push(hasNull ? notInExpr.and(colExpr.isNotNull()) : notInExpr);
        }
        break;
      }
      case "$not":
        parts.push(buildIcebergConditionExpr(colExpr, dtype, target, fieldPath).not());
        break;
      default:
        fail("E-CAPABILITY", `Iceberg escalation filter operator ${JSON.stringify(op)} on ${JSON.stringify(fieldPath)} is not supported on ClickHouse escalation.`, {
          suggestion: "Express custom predicates inside the adaptiveExecute() query builder callback.",
        });
    }
  }
  return parts.reduce((acc, next) => acc.and(next));
}

function buildIcebergFilterExpr(
  row: Record<string, any>,
  filter: IcebergFilter,
  schemaFields: readonly IcebergSchemaField[],
): any {
  const parts: any[] = [];
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$and") {
      if (!Array.isArray(val)) fail("E-TYPE", "Iceberg filter `$and` must be an array.");
      if (val.length === 0) parts.push(literal(true));
      else parts.push(val.map((sub) => buildIcebergFilterExpr(row, sub as IcebergFilter, schemaFields)).reduce((a, b) => a.and(b)));
    } else if (key === "$or") {
      if (!Array.isArray(val)) fail("E-TYPE", "Iceberg filter `$or` must be an array.");
      if (val.length === 0) parts.push(literal(false));
      else parts.push(val.map((sub) => buildIcebergFilterExpr(row, sub as IcebergFilter, schemaFields)).reduce((a, b) => a.or(b)));
    } else if (key === "$nor") {
      if (!Array.isArray(val)) fail("E-TYPE", "Iceberg filter `$nor` must be an array.");
      if (val.length === 0) parts.push(literal(true));
      else parts.push(val.map((sub) => buildIcebergFilterExpr(row, sub as IcebergFilter, schemaFields)).reduce((a, b) => a.or(b)).not());
    } else if (key.startsWith("$")) {
      fail("E-CAPABILITY", `Iceberg escalation filter combinator ${JSON.stringify(key)} is not supported.`);
    } else {
      const { expr, dtype } = resolveFilterFieldExpr(row, key, schemaFields);
      parts.push(buildIcebergConditionExpr(expr, dtype, val, key));
    }
  }
  return parts.length === 0 ? literal(true) : parts.reduce((a, b) => a.and(b));
}

function applyEscalationOptions(
  frame: Frame<DynamicSchema>,
  scan: PreparedScan,
  options: AdaptiveExecuteOptions,
): Frame<DynamicSchema> {
  let out = frame;
  if (scan.normalizedFilter && Object.keys(scan.normalizedFilter).length > 0) {
    out = out.filter((r: any) => buildIcebergFilterExpr(r, scan.normalizedFilter!, scan.schemaFields)) as unknown as Frame<DynamicSchema>;
  }
  if (options.columns) {
    for (const name of options.columns) {
      if (!scan.schemaFields.some((f) => f.name === name)) {
        fail("E-NAME", `Iceberg table does not contain column ${JSON.stringify(name)}.`, {
          suggestion: `Available columns: ${scan.schemaFields.map((f) => f.name).join(", ")}`,
        });
      }
    }
    out = (out as any).select(...options.columns) as Frame<DynamicSchema>;
  }
  const rowStart = options.rowStart ?? 0;
  const rowEnd = options.rowEnd;
  if (!Number.isSafeInteger(rowStart) || rowStart < 0) {
    fail("E-TYPE", "adaptiveExecute() rowStart must be a non-negative integer.");
  }
  if (rowEnd !== undefined && (!Number.isSafeInteger(rowEnd) || rowEnd < rowStart)) {
    fail("E-TYPE", "adaptiveExecute() rowEnd must be an integer >= rowStart.");
  }
  if (rowEnd !== undefined) {
    out = (out as any).limit(Math.max(0, rowEnd - rowStart), rowStart > 0 ? { offset: rowStart } : undefined) as Frame<DynamicSchema>;
  } else if (rowStart > 0) {
    fail("E-CAPABILITY", "adaptiveExecute() ClickHouse escalation requires `rowEnd` whenever `rowStart > 0`.", {
      suggestion: "Pass both `rowStart` and `rowEnd`, or apply `.limit(n, { offset })` inside the query callback.",
    });
  }
  return out;
}

function resolveEscalationAuth(options: AdaptiveExecuteOptions, scan: PreparedScan): ExternalAuth {
  if (options.chAuth !== undefined) {
    return options.chAuth as ExternalAuth;
  }
  if (options.namedCollection !== undefined) {
    return { kind: "namedCollection", name: options.namedCollection };
  }
  const storageAuth = scan.ctx.storageAuth;
  if (storageAuth.kind === "none") {
    return { kind: "nosign" };
  }
  if (storageAuth.kind === "sigv4") {
    if (storageAuth.sessionToken) {
      fail("E-CAPABILITY", "ClickHouse icebergS3() escalation does not accept inline AWS STS sessionToken credentials.", {
        suggestion:
          "Pass `namedCollection`, `chAuth` (e.g. `{ kind: 'iamRole', roleArn }` or `{ kind: 'hostChain' }`), or `clickhouseDatabase` (DataLakeCatalog) when escalating with temporary STS/vended credentials.",
      });
    }
    return {
      kind: "staticKeys",
      accessKeyId: storageAuth.accessKeyId,
      secretAccessKey: storageAuth.secretAccessKey,
    };
  }
  return { kind: "hostChain" };
}

async function escalateToClickHouse(
  target: IcebergTableTarget,
  scan: PreparedScan,
  planOrBuild: AdaptivePlanBuilder | undefined,
  options: AdaptiveExecuteOptions,
  reason: string,
): Promise<AdaptiveExecuteResult<DynamicSchema>> {
  const conn = options.connection!;
  const norm = normalizeTarget(target, "adaptiveExecute");
  const columnsSpec = schemaFieldsToSpec(scan.schemaFields);
  const pinnedTimeTravel: IcebergTimeTravel | undefined =
    scan.timeTravel ??
    (scan.snapshotIdBigInt !== undefined ? { snapshotId: scan.snapshotIdBigInt } : undefined);
  let chFrame: Frame<DynamicSchema>;
  if (norm.kind === "rest" && options.clickhouseDatabase) {
    chFrame = (await s3Tables(conn, {
      database: options.clickhouseDatabase,
      namespace: norm.namespaceParts!.join("."),
      table: norm.table!,
      partitionPruning: true,
      ...(pinnedTimeTravel ? { timeTravel: pinnedTimeTravel } : {}),
      columns: columnsSpec as never,
      ...(options.signal ? { signal: options.signal } : {}),
    })) as unknown as Frame<DynamicSchema>;
  } else {
    const chAuth = resolveEscalationAuth(options, scan);
    const chUrl = translateStorageUrl(scan.tableUrl, scan.ctx.s3Endpoint, scan.ctx.s3Region);
    chFrame = (await icebergS3(conn, {
      url: chUrl,
      auth: chAuth,
      partitionPruning: true,
      ...(pinnedTimeTravel ? { timeTravel: pinnedTimeTravel } : {}),
      columns: columnsSpec as never,
      ...(options.signal ? { signal: options.signal } : {}),
    })) as unknown as Frame<DynamicSchema>;
  }

  const scopedFrame = applyEscalationOptions(chFrame, scan, options);
  const finalFrame = planOrBuild ? planOrBuild(scopedFrame) : scopedFrame;
  const compiled = finalFrame.sql();
  const table = (await finalFrame.collect(options.signal ? { signal: options.signal } : undefined)) as unknown as Table<DynamicSchema>;
  const stats = toScanStats(scan, table.numRows, true);
  return Object.freeze({
    mode: "clickhouse" as const,
    table,
    stats,
    escalatedReason: reason,
    escalationSql: compiled.sql,
    escalationSettings: compiled.settings,
  });
}

/**
 * Adaptive edge-first Iceberg execution:
 * - Within edge budgets (`maxFiles`, `maxBytes`, `maxRows`), reads locally via `openIcebergTable()`
 *   and executes `planOrBuild` on `LocalFrame` (`mode: "edge"`).
 * - Above edge budget or on unsupported Iceberg features (or when `preferEdge: false`), transparently
 *   escalates to ClickHouse `icebergS3()` / `s3Tables()` (`mode: "clickhouse"`), or throws an
 *   actionable `E-BUDGET` / `E-CAPABILITY` error when `onEscalate: "error"` or no `connection` is supplied.
 */
export async function adaptiveExecute(
  target: IcebergTableTarget,
  planOrBuild?: AdaptivePlanBuilder,
  options: AdaptiveExecuteOptions = {},
): Promise<AdaptiveExecuteResult<DynamicSchema>> {
  if (planOrBuild !== undefined && typeof planOrBuild !== "function") {
    fail("E-TYPE", "adaptiveExecute() second argument `planOrBuild` must be a query builder function or undefined.");
  }
  const onEscalate = options.onEscalate ?? "clickhouse";
  if (onEscalate !== "clickhouse" && onEscalate !== "error") {
    fail("E-TYPE", `adaptiveExecute() \`onEscalate\` must be "clickhouse" or "error", got ${JSON.stringify(onEscalate)}.`);
  }

  const maxFiles = options.maxFiles ?? options.budget?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxBytes = options.maxBytes ?? options.budget?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxRows = options.maxRows ?? options.budget?.maxRows ?? DEFAULT_MAX_ROWS;
  const preferEdge = options.preferEdge ?? options.budget?.preferEdge ?? true;

  const scan = await prepareScan(target, options, "adaptiveExecute");

  const maybeEscalate = async (info: EscalationInfo): Promise<AdaptiveExecuteResult<DynamicSchema>> => {
    if (onEscalate === "clickhouse" && options.connection) {
      return escalateToClickHouse(target, scan, planOrBuild, options, info.reason);
    }
    fail(info.code, info.reason, {
      ...(info.estimate ? { estimate: info.estimate } : {}),
      suggestion:
        onEscalate === "error"
          ? "Set `onEscalate: 'clickhouse'` with a ClickHouse `connection`, project narrower `columns`, narrow `filter`, or raise edge budgets."
          : "Pass a ClickHouse `connection` to escalate transparently, project narrower `columns`, narrow `filter`, or raise edge budgets.",
    });
  };

  if (scan.unsupported) {
    return maybeEscalate(scan.unsupported);
  }
  if (!preferEdge && onEscalate === "clickhouse" && options.connection) {
    return escalateToClickHouse(
      target,
      scan,
      planOrBuild,
      options,
      "Caller set `preferEdge: false` with a ClickHouse connection.",
    );
  }
  await refineEdgeBudgetFromParquetFooters(scan, options, maxFiles, maxBytes, maxRows);
  const budgetHit = checkEdgeBudget(scan, maxFiles, maxBytes, maxRows);
  if (budgetHit) {
    return maybeEscalate(budgetHit);
  }

  try {
    const { frame } = await materializePreparedScan(scan, options);
    const localOut = planOrBuild
      ? (planOrBuild(frame as unknown as Frame<DynamicSchema>) as unknown as LocalFrame<DynamicSchema>)
      : frame;
    const table = localOut.collect() as unknown as Table<DynamicSchema>;
    const stats = toScanStats(scan, table.numRows, false);
    return Object.freeze({
      mode: "edge" as const,
      table,
      stats,
    });
  } catch (err) {
    if (
      err instanceof ChdfError &&
      (err.code === "E-CAPABILITY" || err.code === "E-BUDGET" || err.code === "E-UNSUPPORTED-LOCAL")
    ) {
      return maybeEscalate({
        code: err.code === "E-BUDGET" ? "E-BUDGET" : "E-CAPABILITY",
        reason: err.message,
        ...(err.estimate ? { estimate: err.estimate } : {}),
      });
    }
    throw err;
  }
}
