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
import { fetchDeleteMaps, translateS3Url } from "icebird/src/fetch.js";
import { fetchManifestEntries, icebergManifestList, splitManifestEntries } from "icebird/src/manifest.js";
import { fileMightMatch, manifestMightMatch, partitionMightMatch } from "icebird/src/prune.js";
import { readDataFile } from "icebird/src/read.js";
import { canSkipRowGroup, columnsNeededForFilter } from "hyparquet/src/filter.js";
import { parquetMetadataAsync, parquetSchema } from "hyparquet/src/metadata.js";
import type { AsyncBuffer, ParquetQueryFilter, SchemaElement, SchemaTree } from "hyparquet";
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
import { isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { literal } from "./expr.ts";
import { wrapNullableSpec } from "./from-standard-schema.ts";
import {
  mapIcebergType,
  resolveOAuth2Token,
  signAwsSigV4,
  type IcebergRestAuth,
} from "./iceberg-shared.ts";
import { buildColumn, toLocal } from "./local.ts";
import { TableImpl, type ColumnInit } from "./result.ts";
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
      /** Iceberg table root URL (discovers latest metadata via `metadata/version-hint.text` or S3 listing). */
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
  readonly signal?: AbortSignal;
  readonly now: Date;
  readonly initialFetchSize?: number;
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
  readonly wholeFileBytes: number;
  estimatedBytes: number;
  estimatedRows: number;
  budgetBasis: IcebergBudgetBasis;
  readonly partitionFilterApplied: boolean;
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

function translateStorageUrl(rawUrl: string, s3Endpoint?: string): string {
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

async function decompressGzipBytes(buf: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof DecompressionStream !== "function") {
    const inflated = gunzipSync(new Uint8Array(buf));
    return inflated.buffer.slice(inflated.byteOffset, inflated.byteOffset + inflated.byteLength) as ArrayBuffer;
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(buf.byteLength);
  copy.set(new Uint8Array(buf));
  const writePromise = writer.write(copy).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
  } catch (err) {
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
  const url = translateStorageUrl(rawUrl, ctx.s3Endpoint);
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
      return createHttpRangeBuffer(path, ctx, byteLength);
    },
  };
}

async function fetchText(rawUrl: string, ctx: RequestContext): Promise<string> {
  const url = translateStorageUrl(rawUrl, ctx.s3Endpoint);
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

function parseDecimalString(s: string, scale: number): bigint {
  const neg = s.startsWith("-");
  const body = neg ? s.slice(1) : s;
  const [intPart = "0", fracPart = ""] = body.split(".");
  const factor = 10n ** BigInt(scale);
  const padded = fracPart.padEnd(scale, "0").slice(0, scale);
  const mag = BigInt(intPart || "0") * factor + (scale > 0 ? BigInt(padded) : 0n);
  return neg ? -mag : mag;
}

function normalizeIcebergValue(rawVal: unknown, dtype: ChDtype): unknown {
  if (rawVal === null || rawVal === undefined) return null;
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
      if (isDecimalValue(rawVal)) return rawVal.unscaled;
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
      if (rawVal instanceof Uint8Array) return utf8Decoder.decode(rawVal);
      if (typeof rawVal === "object") return JSON.stringify(rawVal);
      return String(rawVal);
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
    then: undefined,
  });

  return new Proxy(localFrame as unknown as object, {
    get(target, prop, receiver) {
      if (prop === "then") return undefined;
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(extras, prop)) {
        return extras[prop];
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
    has(target, prop) {
      if (prop === "then") return false;
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(extras, prop)) return true;
      return Reflect.has(target, prop);
    },
    ownKeys(target) {
      return [...new Set([...Reflect.ownKeys(target), ...Object.keys(extras).filter((k) => k !== "then")])];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop === "then") return undefined;
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(extras, prop)) {
        return { configurable: true, enumerable: true, writable: false, value: extras[prop] };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  }) as unknown as IcebergLocalFrame<DynamicSchema>;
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
    const restGet = async (endpointUrl: string, allow404 = false): Promise<string | undefined> => {
      const headers = await buildSignedHeaders(
        "GET",
        endpointUrl,
        baseHeaders,
        auth,
        catalogBearer,
        now,
        /(^|\.)s3tables\./i.test(new URL(endpointUrl).hostname) ? "s3tables" : "execute-api",
        { accept: "application/json" },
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
    const cleanPrefix = rawPrefix.replace(/^\/+|\/+$/g, "");
    const apiBase = cleanPrefix ? `${norm.catalogUrl}/v1/${cleanPrefix}` : `${norm.catalogUrl}/v1`;
    const nsKey = encodeURIComponent(norm.namespaceParts!.join("\x1f"));
    const tblKey = encodeURIComponent(norm.table!);
    const tblText = await restGet(`${apiBase}/namespaces/${nsKey}/tables/${tblKey}`);
    const tblResp = parseIcebergJson(tblText!) as {
      readonly "metadata-location"?: string;
      readonly metadata?: Record<string, unknown>;
      readonly config?: Readonly<Record<string, string>>;
    };

    if (options.preferCatalogConfig !== false && tblResp.config) {
      if (!s3Endpoint && typeof tblResp.config["s3.endpoint"] === "string") {
        s3Endpoint = tblResp.config["s3.endpoint"];
      }
      if (
        !options.storageAuth &&
        typeof tblResp.config["s3.access-key-id"] === "string" &&
        typeof tblResp.config["s3.secret-access-key"] === "string"
      ) {
        storageAuth = {
          kind: "sigv4",
          region: tblResp.config["client.region"] ?? tblResp.config["s3.region"] ?? (auth.kind === "sigv4" ? auth.region : "us-east-1"),
          accessKeyId: tblResp.config["s3.access-key-id"],
          secretAccessKey: tblResp.config["s3.secret-access-key"],
          ...(tblResp.config["s3.session-token"] ? { sessionToken: tblResp.config["s3.session-token"] } : {}),
          service: "s3",
        };
        storageBearer = undefined;
      }
    }

    const ctx: RequestContext = {
      fetchFn,
      baseHeaders,
      storageAuth,
      storageBearer,
      s3Endpoint,
      signal: options.signal,
      now,
      ...(options.initialFetchSize !== undefined ? { initialFetchSize: options.initialFetchSize } : {}),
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

  const ctx: RequestContext = {
    fetchFn,
    baseHeaders,
    storageAuth,
    storageBearer,
    s3Endpoint,
    signal: options.signal,
    now,
    ...(options.initialFetchSize !== undefined ? { initialFetchSize: options.initialFetchSize } : {}),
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
  const schemaId = activeSnap?.["schema-id"] ?? metadata["current-schema-id"];
  const schema =
    metadata.schemas.find((s) => s["schema-id"] === schemaId) ??
    metadata.schemas[metadata.schemas.length - 1];
  if (!schema) {
    fail("E-IR", `Iceberg table metadata has no active schema for schema-id ${String(schemaId)}.`);
  }
  const schemaFields = buildSchemaFields(schema);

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
      wholeFileBytes: 0,
      estimatedBytes: 0,
      estimatedRows: 0,
      budgetBasis: "whole-file",
      partitionFilterApplied: false,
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
      wholeFileBytes: 0,
      estimatedBytes: 0,
      estimatedRows: 0,
      budgetBasis: "whole-file",
      partitionFilterApplied: false,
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
      wholeFileBytes: 0,
      estimatedBytes: 0,
      estimatedRows: 0,
      budgetBasis: "whole-file",
      partitionFilterApplied: false,
      warnings,
      ctx,
      resolver,
    };
  }

  let manifests: Manifest[];
  let loadedManifests: { url: string; entries: ManifestEntry[] }[];
  let prunedManifests = 0;
  let partitionFilterApplied = false;
  const filter = options.filter as ParquetQueryFilter | undefined;

  const hasNonEmptyPartitionSpec = (specId: number | undefined): boolean => {
    const spec: PartitionSpec | undefined = metadata["partition-specs"].find((s) => s["spec-id"] === (specId ?? 0));
    return Boolean(spec && spec.fields.length > 0);
  };

  try {
    ({ manifests } = await icebergManifestList({ metadata, resolver, snapshotId: snapshotIdBigInt }));
    let selectedManifests: Manifest[] = manifests;
    if (filter) {
      const kept: Manifest[] = [];
      for (const m of manifests) {
        if (m.content === 1) {
          kept.push(m);
          continue;
        }
        if (hasNonEmptyPartitionSpec(m.partition_spec_id)) partitionFilterApplied = true;
        if (manifestMightMatch(filter, m, schema, metadata)) {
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
        wholeFileBytes: 0,
        estimatedBytes: 0,
        estimatedRows: 0,
        budgetBasis: "whole-file",
        partitionFilterApplied,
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
  const { dataEntries, deleteEntries } = splitManifestEntries(loadedManifests);
  const totalDataFiles = dataEntries.length;

  let prunedDataFiles = 0;
  const retainedDataEntries: ManifestEntry[] = [];
  for (const entry of dataEntries) {
    if (filter) {
      if (hasNonEmptyPartitionSpec(entry.partition_spec_id)) partitionFilterApplied = true;
      const keepPart = partitionMightMatch(filter, entry, schema, metadata);
      const keepBounds = keepPart && fileMightMatch(filter, entry, schema);
      if (!keepPart || !keepBounds) {
        prunedDataFiles++;
        partitionFilterApplied = true;
        continue;
      }
    }
    retainedDataEntries.push(entry);
  }

  const nonParquet = retainedDataEntries.find(
    (e) => String(e.data_file.file_format ?? "").toUpperCase() !== "PARQUET",
  );
  const wholeFileBytes = retainedDataEntries.reduce((sum, e) => sum + Number(e.data_file.file_size_in_bytes ?? 0), 0);
  const estimatedRows = retainedDataEntries.reduce((sum, e) => sum + Number(e.data_file.record_count ?? 0), 0);
  const projected = estimateProjectedBytesFromManifest(retainedDataEntries, schemaFields, options);
  const estimatedBytes = projected.estimatedBytes;
  const budgetBasis = projected.basis;

  const unsupported: EscalationInfo | undefined = nonParquet
    ? {
        code: "E-CAPABILITY",
        reason: `Iceberg data file format ${JSON.stringify(nonParquet.data_file.file_format)} is not supported on the pure-JS edge engine (supports Parquet).`,
        estimate: Object.freeze({ rows: BigInt(Math.trunc(estimatedRows)), marks: 0n, parts: retainedDataEntries.length, unknown: Object.freeze([]) }),
      }
    : undefined;

  if (filter && !partitionFilterApplied && totalDataFiles > 0) {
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
    wholeFileBytes,
    estimatedBytes,
    estimatedRows,
    budgetBasis,
    partitionFilterApplied,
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
): { readonly estimatedBytes: number; readonly basis: IcebergBudgetBasis } {
  const wholeFileBytes = entries.reduce((sum, e) => sum + Number(e.data_file.file_size_in_bytes ?? 0), 0);
  if (entries.length === 0 || !options.columns || options.columns.length === 0) {
    return { estimatedBytes: wholeFileBytes, basis: "whole-file" };
  }
  const neededTopCols = new Set<string>(options.columns);
  if (options.filter) {
    for (const c of columnsNeededForFilter(options.filter as ParquetQueryFilter)) neededTopCols.add(c);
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
  if (maxFiles !== undefined && scan.retainedDataEntries.length > maxFiles) return;
  const needsBytes = maxBytes !== undefined && scan.estimatedBytes > maxBytes;
  const needsRows = maxRows !== undefined && scan.estimatedRows > maxRows;
  if (!needsBytes && !needsRows) return;
  if (!options.filter && !options.columns && options.rowEnd === undefined) return;

  const filter = options.filter as ParquetQueryFilter | undefined;
  const hasDeletes = scan.deleteEntries.length > 0;
  const rowStart = options.rowStart ?? 0;
  const rowEnd = options.rowEnd ?? Infinity;
  const canSliceRowGroups = !hasDeletes && !filter && Number.isFinite(rowEnd) && rowStart >= 0 && rowEnd >= rowStart;

  const neededColSet =
    options.columns && options.columns.length > 0
      ? new Set<string>([
          ...options.columns,
          ...(filter ? columnsNeededForFilter(filter) : []),
        ])
      : undefined;

  let refinedBytes = 0;
  let refinedRows = 0;
  let globalRowCursor = 0;

  try {
    for (const entry of scan.retainedDataEntries) {
      const fileSize = Number(entry.data_file.file_size_in_bytes ?? 0);
      const buf = await scan.resolver.reader(entry.data_file.file_path, fileSize > 0 ? fileSize : undefined);
      const fetchSize = scan.ctx.initialFetchSize ?? DEFAULT_FOOTER_FETCH_BYTES;
      const meta = await parquetMetadataAsync(buf, { initialFetchSize: fetchSize });
      const tree = parquetSchema(meta);
      const physicalColumns: string[] = [];
      const elementsByPath: Record<string, SchemaElement> = Object.create(null) as Record<string, SchemaElement>;
      collectParquetLeafPaths(tree, [], physicalColumns, elementsByPath);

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
        if (filter && canSkipRowGroup({ rowGroup: rg, physicalColumns, filter, schemaElements: elementsByPath })) {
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
          if (neededColSet && topCol !== undefined && !neededColSet.has(topCol)) continue;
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
  const estimate: Estimate = Object.freeze({
    rows: BigInt(Math.trunc(scan.estimatedRows)),
    marks: 0n,
    parts: scan.retainedDataEntries.length,
    unknown: Object.freeze([]),
  });
  if (maxFiles !== undefined && scan.retainedDataEntries.length > maxFiles) {
    return {
      code: "E-BUDGET",
      reason: `Retained Iceberg data file count (${scan.retainedDataEntries.length}) exceeds edge maxFiles budget (${maxFiles}).`,
      estimate,
    };
  }
  if (maxBytes !== undefined && scan.estimatedBytes > maxBytes) {
    const fileCount = scan.retainedDataEntries.length;
    const avgMiB = fileCount > 0 ? (scan.wholeFileBytes / fileCount / (1024 * 1024)).toFixed(1) : "0.0";
    const basisDetail =
      scan.budgetBasis === "whole-file"
        ? `whole-file across ${fileCount} file(s), avg ${avgMiB} MiB/file`
        : `${scan.budgetBasis}, whole-file ${scan.wholeFileBytes} B across ${fileCount} file(s)`;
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

  const wantedColumns = options.columns ? [...options.columns] : undefined;
  const filter = options.filter as ParquetQueryFilter | undefined;
  const rowLineage = Number(scan.metadata["format-version"]) >= 3;
  const rowGroupConcurrency = options.rowGroupConcurrency ?? DEFAULT_ROW_GROUP_CONCURRENCY;
  const allRows: Record<string, unknown>[] = [];

  if (scan.retainedDataEntries.length > 0 && rowStart < rowEnd) {
    const hasDeletes = scan.deleteEntries.length > 0;
    const { positionDeletesMap, equalityDeleteGroups } = hasDeletes
      ? await fetchDeleteMaps([...scan.deleteEntries], scan.resolver)
      : { positionDeletesMap: new Map(), equalityDeleteGroups: [] };

    const useGlobalSlice = hasDeletes || filter !== undefined;
    const fileReads: { readonly entry: ManifestEntry; readonly fileRowStart: number; readonly fileRowEnd: number }[] = [];
    if (useGlobalSlice) {
      for (const entry of scan.retainedDataEntries) {
        fileReads.push({ entry, fileRowStart: 0, fileRowEnd: Number(entry.data_file.record_count) });
      }
    } else {
      let skipRows = rowStart;
      let fileIdx = 0;
      while (fileIdx < scan.retainedDataEntries.length && skipRows >= Number(scan.retainedDataEntries[fileIdx]!.data_file.record_count)) {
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
      fileReads.map(async ({ entry, fileRowStart, fileRowEnd }) => {
        const rows: Record<string, unknown>[] = [];
        for await (const batch of readDataFile({
          dataEntry: entry,
          fileRowStart,
          fileRowEnd,
          schema: scan.schema,
          metadata: scan.metadata,
          resolver: scan.resolver,
          rowLineage,
          positionDeletesMap,
          equalityDeleteGroups,
          ...(wantedColumns ? { wantedColumns } : {}),
          ...(filter ? { filter } : {}),
          rowGroupConcurrency,
          ...(options.signal ? { signal: options.signal } : {}),
        })) {
          for (const row of batch) rows.push(row);
        }
        return rows;
      }),
    );

    const flat = perFile.flat();
    const sliced = useGlobalSlice
      ? flat.slice(rowStart, rowEnd === Infinity ? undefined : rowEnd)
      : flat;
    for (const r of sliced) allRows.push(r);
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
  try {
    const { frame } = await materializePreparedScan(scan, options);
    return frame;
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/unsupported codec/i.test(msg)) {
      fail("E-CAPABILITY", `Edge Iceberg reader does not support this compression codec: ${msg}`, {
        cause: err,
        suggestion: "Escalate to ClickHouse via adaptiveExecute() or use uncompressed/deflate Avro manifests.",
      });
    }
    throw err;
  }
}

function resolveFilterFieldExpr(
  row: Record<string, any>,
  fieldPath: string,
  schemaFields: readonly IcebergSchemaField[],
): any {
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
  let curDtype: ChDtype = field.dtype.kind === "nullable" ? field.dtype.inner : field.dtype;
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    if (curDtype.kind !== "tuple") {
      fail("E-TYPE", `Iceberg filter path ${JSON.stringify(fieldPath)} traverses non-struct column ${JSON.stringify(parts.slice(0, i).join("."))}.`);
    }
    const idx = curDtype.elements.findIndex((el) => el.name === seg);
    if (idx < 0) {
      fail("E-NAME", `Iceberg struct column ${JSON.stringify(parts.slice(0, i).join("."))} has no field ${JSON.stringify(seg)}.`);
    }
    expr = expr.tupleAt(idx + 1);
    const nextDtype = curDtype.elements[idx]!.dtype;
    curDtype = nextDtype.kind === "nullable" ? nextDtype.inner : nextDtype;
  }
  return expr;
}

function buildIcebergConditionExpr(colExpr: any, condition: unknown, fieldPath: string): any {
  if (condition === null || condition === undefined) {
    return colExpr.isNull();
  }
  if (typeof condition !== "object" || Array.isArray(condition) || condition instanceof Date || isDateValue(condition) || isDecimalValue(condition) || isInstantValue(condition)) {
    return colExpr.eq(condition);
  }
  const entries = Object.entries(condition as Record<string, unknown>);
  if (entries.length === 0) return literal(true);
  const parts: any[] = [];
  for (const [op, target] of entries) {
    switch (op) {
      case "$eq":
        parts.push(target === null || target === undefined ? colExpr.isNull() : colExpr.eq(target));
        break;
      case "$ne":
        parts.push(target === null || target === undefined ? colExpr.isNotNull() : colExpr.ne(target));
        break;
      case "$gt":
        parts.push(colExpr.gt(target));
        break;
      case "$gte":
        parts.push(colExpr.ge(target));
        break;
      case "$lt":
        parts.push(colExpr.lt(target));
        break;
      case "$lte":
        parts.push(colExpr.le(target));
        break;
      case "$in": {
        if (!Array.isArray(target)) fail("E-TYPE", `Iceberg filter $in on ${JSON.stringify(fieldPath)} requires an array.`);
        const nonNull = target.filter((v) => v !== null && v !== undefined);
        const hasNull = nonNull.length !== target.length;
        if (nonNull.length === 0) {
          parts.push(hasNull ? colExpr.isNull() : literal(false));
        } else {
          const inExpr = colExpr.isIn(nonNull);
          parts.push(hasNull ? inExpr.or(colExpr.isNull()) : inExpr);
        }
        break;
      }
      case "$nin": {
        if (!Array.isArray(target)) fail("E-TYPE", `Iceberg filter $nin on ${JSON.stringify(fieldPath)} requires an array.`);
        const nonNull = target.filter((v) => v !== null && v !== undefined);
        const hasNull = nonNull.length !== target.length;
        if (nonNull.length === 0) {
          parts.push(hasNull ? colExpr.isNotNull() : literal(true));
        } else {
          const notInExpr = colExpr.isIn(nonNull).not();
          parts.push(hasNull ? notInExpr.and(colExpr.isNotNull()) : notInExpr);
        }
        break;
      }
      case "$not":
        parts.push(buildIcebergConditionExpr(colExpr, target, fieldPath).not());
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
      const colExpr = resolveFilterFieldExpr(row, key, schemaFields);
      parts.push(buildIcebergConditionExpr(colExpr, val, key));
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
  if (options.filter) {
    out = out.filter((r: any) => buildIcebergFilterExpr(r, options.filter!, scan.schemaFields)) as unknown as Frame<DynamicSchema>;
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
  let chFrame: Frame<DynamicSchema>;
  if (norm.kind === "rest" && options.clickhouseDatabase) {
    chFrame = (await s3Tables(conn, {
      database: options.clickhouseDatabase,
      namespace: norm.namespaceParts!.join("."),
      table: norm.table!,
      partitionPruning: true,
      ...(scan.timeTravel ? { timeTravel: scan.timeTravel } : {}),
      columns: columnsSpec as never,
      ...(options.signal ? { signal: options.signal } : {}),
    })) as unknown as Frame<DynamicSchema>;
  } else {
    const chAuth: ExternalAuth =
      options.chAuth !== undefined
        ? (options.chAuth as ExternalAuth)
        : options.namedCollection !== undefined
          ? { kind: "namedCollection", name: options.namedCollection }
          : options.auth?.kind === "none"
            ? { kind: "nosign" }
            : { kind: "hostChain" };
    chFrame = (await icebergS3(conn, {
      url: scan.tableUrl,
      auth: chAuth,
      partitionPruning: true,
      ...(scan.timeTravel ? { timeTravel: scan.timeTravel } : {}),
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
