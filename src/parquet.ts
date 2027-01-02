// Pure-JS Apache Parquet reader & writer (`@chdf/chdf/parquet`, ADR 0246, #749).
// Bundles MIT `hyparquet` + `hyparquet-writer` (devDependencies only; zero runtime deps, zero Wasm,
// zero `node:*` imports, NO `hyparquet-compressors`).
// Wires pure-TS RFC 8878 Zstd, raw LZ4 block, Hadoop LZ4, and RFC 1952 GZIP decoders from `src/compress.ts`
// plus Web `DecompressionStream("gzip")` (async pre-decompression fast path with `gunzipSync` fallback).

import {
  parquetMetadataAsync,
  parquetRead,
  parquetSchema,
  type Compressors,
  type FileMetaData,
  type KeyValue,
  type SchemaElement,
  type SchemaTree,
} from "hyparquet/src/index.js";
import { isListLike, isMapLike } from "hyparquet/src/schema.js";
import { deserializeTCompactProtocol } from "hyparquet/src/thrift.js";
import {
  ByteWriter,
  parquetWriteBuffer,
  type ColumnSource,
} from "hyparquet-writer/src/index.js";
import {
  FALSE as THRIFT_FALSE,
  ThriftStruct,
  serializeTCompactProtocol,
} from "hyparquet-writer/src/thrift.js";
import type {
  ChDtype,
  DateTimePrecision,
  DynamicSchema,
  LocalFrame,
  LocalFrameOptions,
  ResultColumn,
  ResultMeta,
  Table,
} from "../spec/contracts.ts";
import { decodeLz4Block, decodeLz4Hadoop, decodeZstd, gunzipSync } from "./compress.ts";
import {
  formatDtype,
  geoWireDtype,
  isDateValue,
  isDecimalValue,
  isInstantValue,
  isValidUtf8,
  parseDtype,
} from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { buildColumn, toLocal } from "./local.ts";
import {
  TableImpl,
  type ColumnInit,
} from "./result.ts";
import { given, isPlainObject } from "./takes.ts";

// ---- Public types -----------------------------------------------------------

/** Structural byte-slice buffer interface (compatible with `hyparquet`'s `AsyncBuffer`). */
export interface AsyncBuffer {
  readonly byteLength: number;
  slice(start: number, end?: number): ArrayBuffer | Promise<ArrayBuffer>;
}

/** Structural Parquet block compressor map (zero `hyparquet` import in `.d.ts`). */
export type ParquetCompressors = Readonly<Record<string, ((input: Uint8Array, outputLength: number) => Uint8Array) | undefined>>;

/** Structural view of the raw parsed Parquet `FileMetaData` footer (pass back via `options.metadata`). */
export interface ParquetRawMetadata {
  readonly version: number;
  readonly schema: readonly Record<string, any>[];
  readonly num_rows: bigint;
  readonly row_groups: readonly Record<string, any>[];
  readonly key_value_metadata?: readonly { readonly key: string; readonly value?: string }[];
  readonly created_by?: string;
  readonly metadata_length: number;
}

export type ParquetSource = Uint8Array | ArrayBuffer | ArrayBufferView | string | AsyncBuffer;

export type ParquetWriteCodec = "UNCOMPRESSED" | "SNAPPY";

/** Bounding box extracted from Parquet `geospatial_statistics` or GeoParquet 1.1 `covering.bbox`. */
export interface ParquetBoundingBox {
  readonly xmin: number;
  readonly xmax: number;
  readonly ymin: number;
  readonly ymax: number;
  readonly zmin?: number;
  readonly zmax?: number;
  readonly mmin?: number;
  readonly mmax?: number;
}

/** Parsed Parquet `geospatial_statistics` for a row-group column chunk. */
export interface ParquetGeospatialStatistics {
  readonly bbox?: ParquetBoundingBox;
  readonly geospatialTypes?: readonly number[];
}

/** Parsed Parquet column chunk min/max statistics for a row group. */
export interface ParquetColumnStatistics {
  readonly min?: unknown;
  readonly max?: unknown;
  readonly minValue?: unknown;
  readonly maxValue?: unknown;
  readonly nullCount?: bigint;
  readonly distinctCount?: bigint;
  readonly isMinValueExact?: boolean;
  readonly isMaxValueExact?: boolean;
}

/** GeoParquet 1.1 `covering.bbox` field paths resolved strictly by name (never struct ordinal). */
export interface ParquetGeoCoveringBbox {
  readonly xmin: readonly string[];
  readonly ymin: readonly string[];
  readonly xmax: readonly string[];
  readonly ymax: readonly string[];
}

/** Parsed GeoParquet 1.0/1.1 per-column descriptor from `key_value_metadata["geo"]`. */
export interface ParquetGeoColumnMeta {
  readonly encoding: string;
  readonly geometryTypes: readonly string[];
  readonly crs?: unknown;
  readonly edges?: string;
  readonly bbox?: readonly number[];
  readonly covering?: { readonly bbox?: ParquetGeoCoveringBbox };
  readonly orientation?: string;
  readonly epoch?: number;
}

/** Parsed GeoParquet 1.0/1.1 file-level `"geo"` metadata block. */
export interface ParquetGeoMetadata {
  readonly version: string;
  readonly primaryColumn: string;
  readonly columns: Readonly<Record<string, ParquetGeoColumnMeta>>;
}

export interface ParquetFetchOptions {
  /** Custom `fetch` implementation for HTTP/HTTPS URL Range reads. */
  readonly fetch?: typeof globalThis.fetch;
  /** Optional HTTP request headers sent with HEAD / Range GET requests. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional AbortSignal for canceling metadata or Range reads. */
  readonly signal?: AbortSignal;
  /** Initial tail bytes fetched when reading a Parquet footer (default 65,536 B). */
  readonly initialFetchSize?: number;
}

export interface ParquetReadOptions extends ParquetFetchOptions {
  /** Optional column projection list; only matching column chunks are fetched and decoded. */
  readonly columns?: readonly string[];
  /** Inclusive zero-based start row index (enables row-group and page-index pruning). */
  readonly rowStart?: number;
  /** Exclusive zero-based end row index (enables row-group and page-index pruning). */
  readonly rowEnd?: number;
  /** Pre-fetched metadata from `readParquetMetadata()` to avoid re-reading the footer. */
  readonly metadata?: ParquetFileMetadata;
  /** Optional spatial bounding-box filter `[minLon, minLat, maxLon, maxLat]` for row-group pruning (supports antimeridian `minLon > maxLon`). */
  readonly bbox?: readonly [minLon: number, minLat: number, maxLon: number, maxLat: number];
  /** Geometry column name used for `options.bbox` pruning (defaults to `metadata.geo.primaryColumn`). */
  readonly geoColumn?: string;
}

export interface ParquetColumnMeta {
  readonly name: string;
  readonly typeText: string;
  readonly dtype: ChDtype;
  readonly nullable: boolean;
  readonly physicalType: string;
  readonly logicalType?: string;
  readonly convertedType?: string;
  readonly codec?: string;
}

export interface ParquetRowGroupMeta {
  readonly numRows: number;
  readonly totalByteSize: number;
  readonly codecs: readonly string[];
  /** Column chunk min/max statistics keyed by dot-joined `path_in_schema` (e.g. `"bbox.xmin"`). */
  readonly statistics?: Readonly<Record<string, ParquetColumnStatistics>>;
  /** Parquet `geospatial_statistics` keyed by dot-joined `path_in_schema`. */
  readonly geospatialStatistics?: Readonly<Record<string, ParquetGeospatialStatistics>>;
}

export interface ParquetFileMetadata {
  readonly version: number;
  readonly numRows: number;
  readonly numRowsBigInt: bigint;
  readonly numRowGroups: number;
  readonly createdBy?: string;
  readonly keyValueMetadata?: Readonly<Record<string, string>>;
  /** Parsed GeoParquet 1.0/1.1 `"geo"` metadata block when present and valid JSON. */
  readonly geo?: ParquetGeoMetadata;
  readonly columns: readonly ParquetColumnMeta[];
  readonly rowGroups: readonly ParquetRowGroupMeta[];
  /** Underlying parsed Parquet footer metadata (pass back via `options.metadata` to skip footer re-read). */
  readonly raw: ParquetRawMetadata;
}

export interface ParquetWriteOptions {
  /** Compression codec for written pages (default `"UNCOMPRESSED"`, or built-in pure-JS `"SNAPPY"`). */
  readonly codec?: ParquetWriteCodec;
  /** Target rows per row group (default 100,000). */
  readonly rowGroupSize?: number;
  /** Target bytes per page (default 1,048,576). */
  readonly pageSize?: number;
  /** Optional Parquet `key_value_metadata` entries. */
  readonly kvMetadata?: Readonly<Record<string, string>>;
  /** Optional `created_by` metadata string (default `"@chdf/chdf/parquet"`). */
  readonly createdBy?: string;
  /** Column names explicitly emitted as raw unannotated `BYTE_ARRAY` (e.g. WKB/binary columns). */
  readonly binaryColumns?: readonly string[];
  /** Optional GeoParquet 1.0/1.1 metadata serialized into `key_value_metadata["geo"]`. */
  readonly geo?: ParquetGeoMetadata;
}

// ---- Pure-JS Compressors map (zero Wasm, zero hyparquet-compressors) --------

/**
 * Pure-JS Parquet compressor map passed to `hyparquet`.
 * Built-in `UNCOMPRESSED` and `SNAPPY` are supplied by `hyparquet`; `ZSTD`, `LZ4_RAW`,
 * `LZ4`, and `GZIP` (RFC 1952) are decoded synchronously via `src/compress.ts`.
 */
const GZIP_MAX_OUT = 256 * 1024 * 1024;

export const PARQUET_COMPRESSORS: ParquetCompressors = Object.freeze({
  ZSTD: (input: Uint8Array, outputLength: number): Uint8Array => decodeZstd(input, outputLength),
  LZ4_RAW: (input: Uint8Array, outputLength: number): Uint8Array => decodeLz4Block(input, outputLength),
  LZ4: (input: Uint8Array, outputLength: number): Uint8Array => decodeLz4Hadoop(input, outputLength),
  GZIP: (input: Uint8Array, outputLength: number): Uint8Array => {
    const out = gunzipSync(input, { maxOutputBytes: outputLength });
    if (out.byteLength !== outputLength) {
      fail("E-STREAM-TRUNCATED", `GZIP Parquet page decompressed to ${out.byteLength} bytes, expected ${outputLength}.`);
    }
    return out;
  },
});

export interface DecompressGzipOptions {
  readonly maxOutputBytes?: number;
  readonly expectedUncompressedSize?: number;
}

/** Decompress a GZIP byte stream using Web `DecompressionStream("gzip")` with pure-JS `gunzipSync` fallback. */
export async function decompressGzipAsync(bytes: Uint8Array, options?: DecompressGzipOptions): Promise<Uint8Array> {
  const opts = given(options, "decompressGzipAsync", "maxOutputBytes", "expectedUncompressedSize") as DecompressGzipOptions;
  const maxOut = opts.maxOutputBytes ?? GZIP_MAX_OUT;
  if (!Number.isSafeInteger(maxOut) || maxOut < 0) {
    fail("E-VALUE", `Invalid maxOutputBytes ${String(opts.maxOutputBytes)}.`);
  }
  const expected = opts.expectedUncompressedSize;
  if (expected !== undefined) {
    if (!Number.isSafeInteger(expected) || expected < 0) {
      fail("E-STREAM-TRUNCATED", `Invalid expectedUncompressedSize ${String(expected)}.`);
    }
    if (expected > maxOut) {
      fail("E-VALUE", `GZIP expectedUncompressedSize (${expected}) exceeds maxOutputBytes (${maxOut}).`);
    }
  }
  const limit = expected !== undefined ? Math.min(maxOut, expected) : maxOut;
  if (typeof DecompressionStream !== "function") {
    const out = gunzipSync(bytes, { maxOutputBytes: limit });
    if (expected !== undefined && out.byteLength !== expected) {
      fail("E-STREAM-TRUNCATED", `GZIP Parquet page decompressed to ${out.byteLength} bytes, expected ${expected}.`);
    }
    return out;
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const writePromise = writer.write(copy).then(() => writer.close());
  writePromise.catch(() => {});
  const reader = stream.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (total + value.byteLength > limit) {
        const over = total + value.byteLength;
        await reader.cancel().catch(() => {});
        await writer.abort().catch(() => {});
        if (expected !== undefined && over <= maxOut) {
          fail("E-STREAM-TRUNCATED", `GZIP Parquet page exceeded expected uncompressed size (${expected}).`);
        }
        fail("E-VALUE", `GZIP output exceeds maxOutputBytes (${maxOut}).`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
    await writePromise;
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    fail("E-STREAM-TRUNCATED", `GZIP Parquet page decompression failed: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (expected !== undefined && total !== expected) {
    fail("E-STREAM-TRUNCATED", `GZIP Parquet page decompressed to ${total} bytes, expected ${expected}.`);
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

// ---- AsyncBuffer adapters (memory + HTTP Range via fetch) -------------------

function isAsyncBuffer(value: unknown): value is AsyncBuffer {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { byteLength?: unknown }).byteLength === "number" &&
    typeof (value as { slice?: unknown }).slice === "function"
  );
}

function normalizeSliceBounds(len: number, s: number, e?: number): readonly [number, number] {
  const lo = s < 0 ? Math.max(len + s, 0) : Math.min(s, len);
  const rawHi = e === undefined ? len : e < 0 ? Math.max(len + e, 0) : Math.min(e, len);
  return [lo, Math.max(lo, rawHi)];
}

function bufferFromView(view: ArrayBufferView): AsyncBuffer {
  const start = view.byteOffset;
  const len = view.byteLength;
  return {
    byteLength: len,
    slice(s: number, e?: number): ArrayBuffer {
      const [relLo, relHi] = normalizeSliceBounds(len, s, e);
      return view.buffer.slice(start + relLo, start + relHi) as ArrayBuffer;
    },
  };
}

function parseTotalFromContentRange(header: string | null): number | undefined {
  if (!header) return undefined;
  const m = /\/(\d+)$/.exec(header.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** Build an HTTP Range-capable `AsyncBuffer` over `fetch` (works in Node, browsers, and edge runtimes). */
async function httpAsyncBuffer(url: string, options: ParquetFetchOptions): Promise<AsyncBuffer> {
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    fail("E-CAPABILITY", "Global `fetch` is unavailable; pass `options.fetch` to read remote Parquet URLs.");
  }
  const baseHeaders = options.headers ? new Headers(options.headers) : new Headers();
  const signalOpt = options.signal ? { signal: options.signal } : {};

  let byteLength: number | undefined;
  let headRes: Response | undefined;
  try {
    headRes = await fetchFn(url, { method: "HEAD", headers: baseHeaders, ...signalOpt });
  } catch (err) {
    fail("E-NETWORK", `Failed to fetch Parquet metadata (HEAD ${url}): ${err instanceof Error ? err.message : String(err)}`, {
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
    await headRes.body?.cancel().catch(() => {});
  } else if (headRes.status !== 403 && headRes.status !== 405 && headRes.status !== 501) {
    await headRes.body?.cancel().catch(() => {});
    fail("E-NETWORK", `HEAD request for Parquet URL failed with HTTP ${headRes.status}.`, {
      httpStatus: headRes.status,
      retryable: headRes.status >= 500 || headRes.status === 429,
    });
  } else {
    await headRes.body?.cancel().catch(() => {});
  }

  let fullBufferPromise: Promise<ArrayBuffer> | undefined;
  if (byteLength === undefined) {
    const probeHeaders = new Headers(baseHeaders);
    probeHeaders.set("Range", "bytes=0-0");
    const probeRes = await fetchFn(url, { method: "GET", headers: probeHeaders, ...signalOpt });
    if (!probeRes.ok) {
      await probeRes.body?.cancel().catch(() => {});
      fail("E-NETWORK", `Range probe for Parquet URL failed with HTTP ${probeRes.status}.`, {
        httpStatus: probeRes.status,
        retryable: probeRes.status >= 500 || probeRes.status === 429,
      });
    }
    if (probeRes.status === 206) {
      byteLength = parseTotalFromContentRange(probeRes.headers.get("content-range"));
      await probeRes.body?.cancel().catch(() => {});
    } else if (probeRes.status === 200) {
      const buf = await probeRes.arrayBuffer();
      fullBufferPromise = Promise.resolve(buf);
      byteLength = buf.byteLength;
    } else {
      await probeRes.body?.cancel().catch(() => {});
    }
    if (byteLength === undefined) {
      fail("E-NETWORK", `Server did not expose Content-Length or Content-Range for ${url}.`);
    }
  }

  const totalBytes = byteLength;
  return {
    byteLength: totalBytes,
    async slice(start: number, end?: number): Promise<ArrayBuffer> {
      const [lo, hi] = normalizeSliceBounds(totalBytes, start, end);
      if (hi <= lo) return new ArrayBuffer(0);
      if (fullBufferPromise) {
        const buf = await fullBufferPromise;
        return buf.slice(lo, hi);
      }
      const headers = new Headers(baseHeaders);
      headers.set("Range", `bytes=${lo}-${hi - 1}`);
      const res = await fetchFn(url, { method: "GET", headers, ...signalOpt });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        fail("E-NETWORK", `HTTP Range request (${lo}-${hi - 1}) failed with status ${res.status}.`, {
          httpStatus: res.status,
          retryable: res.status >= 500 || res.status === 429,
        });
      }
      if (res.status === 200) {
        fullBufferPromise = res.arrayBuffer();
        const buf = await fullBufferPromise;
        return buf.slice(lo, hi);
      }
      if (res.status === 206) {
        return res.arrayBuffer();
      }
      fail("E-NETWORK", `Unexpected HTTP status ${res.status} for Range request.`);
    },
  };
}

async function resolveSource(source: ParquetSource, options: ParquetFetchOptions): Promise<AsyncBuffer> {
  if (typeof source === "string") {
    if (/^https?:\/\//i.test(source)) {
      return httpAsyncBuffer(source, options);
    }
    fail(
      "E-CAPABILITY",
      "Local filesystem paths are not read directly by `@chdf/chdf/parquet` to keep bundles edge/browser-pure.",
      { suggestion: "Pass file bytes (`Uint8Array` / `ArrayBuffer` / `File.arrayBuffer()`) or an `http(s)://` URL." },
    );
  }
  if (source instanceof ArrayBuffer) {
    return {
      byteLength: source.byteLength,
      slice(start: number, end?: number): ArrayBuffer {
        return source.slice(start, end);
      },
    };
  }
  if (ArrayBuffer.isView(source)) {
    return bufferFromView(source);
  }
  if (isAsyncBuffer(source)) {
    return source;
  }
  fail("E-TYPE", "Expected Parquet source to be Uint8Array, ArrayBuffer, ArrayBufferView, http(s) URL string, or AsyncBuffer.");
}

// ---- Async GZIP page re-encoder (using Web DecompressionStream("gzip")) -----

const THRIFT_I32 = 5;
const THRIFT_STRUCT = 12;

function buildRewrittenPageHeader(
  rawHeader: Record<string, unknown>,
  newCompressedSize: number,
  isV2: boolean,
): Uint8Array {
  const pageType = Number(rawHeader["field_1"]);
  const uncompressedSize = Number(rawHeader["field_2"]);
  const crc = rawHeader["field_4"] as number | undefined;
  const fields: ConstructorParameters<typeof ThriftStruct>[0] = [
    [1, THRIFT_I32, pageType],
    [2, THRIFT_I32, uncompressedSize],
    [3, THRIFT_I32, newCompressedSize],
  ];
  if (typeof crc === "number") fields.push([4, THRIFT_I32, crc]);

  if (pageType === 0 && rawHeader["field_5"] && typeof rawHeader["field_5"] === "object") {
    const h = rawHeader["field_5"] as Record<string, unknown>;
    fields.push([
      5,
      THRIFT_STRUCT,
      new ThriftStruct([
        [1, THRIFT_I32, Number(h["field_1"])],
        [2, THRIFT_I32, Number(h["field_2"])],
        [3, THRIFT_I32, Number(h["field_3"])],
        [4, THRIFT_I32, Number(h["field_4"])],
      ]),
    ]);
  } else if (pageType === 2 && rawHeader["field_7"] && typeof rawHeader["field_7"] === "object") {
    const h = rawHeader["field_7"] as Record<string, unknown>;
    const dictFields: ConstructorParameters<typeof ThriftStruct>[0] = [
      [1, THRIFT_I32, Number(h["field_1"])],
      [2, THRIFT_I32, Number(h["field_2"])],
    ];
    if (h["field_3"] !== undefined) {
      dictFields.push([3, h["field_3"] ? 1 : THRIFT_FALSE, Boolean(h["field_3"])]);
    }
    fields.push([7, THRIFT_STRUCT, new ThriftStruct(dictFields)]);
  } else if ((isV2 || pageType === 3) && rawHeader["field_8"] && typeof rawHeader["field_8"] === "object") {
    const h = rawHeader["field_8"] as Record<string, unknown>;
    fields.push([
      8,
      THRIFT_STRUCT,
      new ThriftStruct([
        [1, THRIFT_I32, Number(h["field_1"])],
        [2, THRIFT_I32, Number(h["field_2"])],
        [3, THRIFT_I32, Number(h["field_3"])],
        [4, THRIFT_I32, Number(h["field_4"])],
        [5, THRIFT_I32, Number(h["field_5"])],
        [6, THRIFT_I32, Number(h["field_6"])],
        [7, THRIFT_FALSE, false],
      ]),
    ]);
  }
  const writer = new ByteWriter();
  serializeTCompactProtocol(writer, new ThriftStruct(fields) as never);
  return writer.getBytes();
}

async function decompressGzipChunkBytes(chunkBuffer: ArrayBuffer): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(chunkBuffer);
  const view = new DataView(chunkBuffer);
  const reader = { view, offset: 0 };
  const parts: Uint8Array[] = [];
  let total = 0;

  while (reader.offset < bytes.byteLength - 1) {
    const rawHeader = deserializeTCompactProtocol(reader) as Record<string, unknown>;
    const pageType = Number(rawHeader["field_1"]);
    const uncompressedSize = Number(rawHeader["field_2"]);
    const compressedSize = Number(rawHeader["field_3"]);
    if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || uncompressedSize > GZIP_MAX_OUT) {
      fail("E-VALUE", `GZIP Parquet page uncompressed_page_size (${uncompressedSize}) is invalid or exceeds safety limit.`);
    }
    if (!Number.isSafeInteger(compressedSize) || compressedSize < 0 || reader.offset + compressedSize > bytes.byteLength) {
      fail("E-STREAM-TRUNCATED", "GZIP Parquet page extends past column chunk.");
    }
    const payload = bytes.subarray(reader.offset, reader.offset + compressedSize);
    reader.offset += compressedSize;

    let outPayload: Uint8Array;
    if (pageType === 3) {
      const h2 = (rawHeader["field_8"] ?? {}) as Record<string, unknown>;
      const defLen = Number(h2["field_5"] ?? 0);
      const repLen = Number(h2["field_6"] ?? 0);
      const prefixLen = defLen + repLen;
      if (
        !Number.isSafeInteger(defLen) ||
        defLen < 0 ||
        !Number.isSafeInteger(repLen) ||
        repLen < 0 ||
        prefixLen > payload.byteLength ||
        prefixLen > uncompressedSize
      ) {
        fail("E-STREAM-TRUNCATED", "GZIP Parquet DATA_PAGE_V2 level prefix exceeds page bounds.");
      }
      const isCompressed = h2["field_7"] === undefined ? true : Boolean(h2["field_7"]);
      if (isCompressed && uncompressedSize > prefixLen && payload.byteLength > prefixLen) {
        const expectedInflated = uncompressedSize - prefixLen;
        const inflated = await decompressGzipAsync(payload.subarray(prefixLen), {
          maxOutputBytes: GZIP_MAX_OUT,
          expectedUncompressedSize: expectedInflated,
        });
        outPayload = new Uint8Array(prefixLen + inflated.byteLength);
        outPayload.set(payload.subarray(0, prefixLen), 0);
        outPayload.set(inflated, prefixLen);
      } else {
        outPayload = payload;
      }
    } else if (pageType === 0 || pageType === 2) {
      outPayload =
        uncompressedSize === 0 && payload.byteLength === 0
          ? payload
          : await decompressGzipAsync(payload, {
              maxOutputBytes: GZIP_MAX_OUT,
              expectedUncompressedSize: uncompressedSize,
            });
    } else {
      outPayload = payload;
    }

    const newHeader = buildRewrittenPageHeader(rawHeader, outPayload.byteLength, pageType === 3);
    total += newHeader.byteLength + outPayload.byteLength;
    if (total > GZIP_MAX_OUT) {
      fail("E-VALUE", `GZIP Parquet column chunk exceeds maxOutputBytes (${GZIP_MAX_OUT}).`);
    }
    parts.push(newHeader, outPayload);
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out.buffer;
}

// ---- Parquet SchemaElement <-> ClickHouse ChDtype ---------------------------

function formatLogicalType(el: SchemaElement): string | undefined {
  const lt = el.logical_type;
  if (!lt) return undefined;
  if (lt.type === "DECIMAL") return `DECIMAL(${lt.precision},${lt.scale})`;
  if (lt.type === "TIMESTAMP") return `TIMESTAMP(${lt.unit},${lt.isAdjustedToUTC ? "UTC" : "local"})`;
  if (lt.type === "INTEGER") return `${lt.isSigned ? "INT" : "UINT"}${lt.bitWidth}`;
  return lt.type;
}

const isNonNullableComposite = (d: ChDtype): boolean =>
  d.kind === "array" || d.kind === "map" || d.kind === "tuple" || d.kind === "json";

function mapLeafDtype(el: SchemaElement): ChDtype {
  const lt = el.logical_type;
  const ct = el.converted_type;
  const phys = el.type;

  let base: ChDtype;
  if (lt?.type === "DECIMAL" || ct === "DECIMAL") {
    const precision = lt?.type === "DECIMAL" ? lt.precision : (el.precision ?? 18);
    const scale = lt?.type === "DECIMAL" ? lt.scale : (el.scale ?? 0);
    base = { kind: "decimal", precision, scale };
  } else if (lt?.type === "DATE" || ct === "DATE") {
    base = { kind: "date", wide: true };
  } else if (lt?.type === "TIMESTAMP") {
    const precision: DateTimePrecision = lt.unit === "NANOS" ? 9 : lt.unit === "MICROS" ? 6 : 3;
    base = lt.isAdjustedToUTC
      ? { kind: "datetime64", precision, timezone: "UTC" }
      : { kind: "datetime64", precision };
  } else if (ct === "TIMESTAMP_MILLIS") {
    base = { kind: "datetime64", precision: 3, timezone: "UTC" };
  } else if (ct === "TIMESTAMP_MICROS") {
    base = { kind: "datetime64", precision: 6, timezone: "UTC" };
  } else if (lt?.type === "UUID" && phys === "FIXED_LEN_BYTE_ARRAY" && el.type_length === 16) {
    base = { kind: "uuid" };
  } else if (lt?.type === "INTEGER") {
    const bits = (lt.bitWidth === 8 || lt.bitWidth === 16 || lt.bitWidth === 32 || lt.bitWidth === 64 ? lt.bitWidth : 64) as 8 | 16 | 32 | 64;
    base = { kind: "int", bits, signed: lt.isSigned };
  } else if (ct === "INT_8") {
    base = { kind: "int", bits: 8, signed: true };
  } else if (ct === "UINT_8") {
    base = { kind: "int", bits: 8, signed: false };
  } else if (ct === "INT_16") {
    base = { kind: "int", bits: 16, signed: true };
  } else if (ct === "UINT_16") {
    base = { kind: "int", bits: 16, signed: false };
  } else if (ct === "INT_32") {
    base = { kind: "int", bits: 32, signed: true };
  } else if (ct === "UINT_32") {
    base = { kind: "int", bits: 32, signed: false };
  } else if (ct === "INT_64") {
    base = { kind: "int", bits: 64, signed: true };
  } else if (ct === "UINT_64") {
    base = { kind: "int", bits: 64, signed: false };
  } else if (phys === "BOOLEAN") {
    base = { kind: "bool" };
  } else if (phys === "INT32") {
    base = { kind: "int", bits: 32, signed: true };
  } else if (phys === "INT64") {
    base = { kind: "int", bits: 64, signed: true };
  } else if (phys === "FLOAT") {
    base = { kind: "float", bits: 32 };
  } else if (phys === "DOUBLE") {
    base = { kind: "float", bits: 64 };
  } else if (
    lt?.type === "GEOMETRY" ||
    lt?.type === "GEOGRAPHY" ||
    lt?.type === "STRING" ||
    ct === "UTF8" ||
    ct === "ENUM" ||
    ct === "JSON" ||
    phys === "BYTE_ARRAY"
  ) {
    base = { kind: "string" };
  } else if (phys === "FIXED_LEN_BYTE_ARRAY") {
    base = el.type_length ? { kind: "string", fixed: el.type_length } : { kind: "string" };
  } else if (phys === "INT96") {
    base = { kind: "datetime64", precision: 9, timezone: "UTC" };
  } else {
    base = { kind: "string" };
  }

  return el.repetition_type === "OPTIONAL" && !isNonNullableComposite(base) ? { kind: "nullable", inner: base } : base;
}

/** Recursively map a `hyparquet` `SchemaTree` node to ClickHouse `ChDtype` (`LIST`→`Array`, `MAP`→`Map`, `STRUCT`→named `Tuple`). */
function mapTreeDtype(node: SchemaTree, ignoreRepeated = false): ChDtype {
  const el = node.element;
  let dtype: ChDtype;
  if (node.children.length === 1 && isListLike(node)) {
    const repeated = node.children[0]!;
    if (repeated.children.length === 1) {
      dtype = { kind: "array", item: mapTreeDtype(repeated.children[0]!) };
    } else {
      // 2-level Parquet LIST: `repeated` IS the element (suppress REPEATED double-wrapping).
      dtype = { kind: "array", item: mapTreeDtype(repeated, true) };
    }
  } else if (node.children.length === 1 && isMapLike(node)) {
    const entry = node.children[0]!;
    const keyNode =
      entry.children.find((c) => c.element.name === "key") ??
      entry.children.find((c) => c.element.name !== "value") ??
      entry.children[0];
    const valNode =
      entry.children.find((c) => c.element.name === "value" && c !== keyNode) ??
      entry.children.find((c) => c !== keyNode);
    if (keyNode && valNode) {
      const keyRaw = mapTreeDtype(keyNode);
      const keyDtype = keyRaw.kind === "nullable" ? keyRaw.inner : keyRaw;
      dtype = { kind: "map", key: keyDtype, value: mapTreeDtype(valNode) };
    } else if (keyNode) {
      dtype = { kind: "array", item: mapTreeDtype(keyNode) };
    } else {
      dtype = { kind: "string" };
    }
  } else if (node.children.length > 0) {
    dtype = {
      kind: "tuple",
      elements: node.children.map((ch) => ({
        name: ch.element.name,
        dtype: mapTreeDtype(ch),
      })),
    };
  } else {
    dtype = mapLeafDtype(el);
  }
  if (!ignoreRepeated && el.repetition_type === "REPEATED") {
    return { kind: "array", item: dtype };
  }
  return dtype;
}

function kvToRecord(kv: readonly KeyValue[] | undefined): Readonly<Record<string, string>> | undefined {
  if (!kv || kv.length === 0) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of kv) {
    if (entry.value !== undefined) out[entry.key] = entry.value;
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

function toStringPath(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  if (!raw.every((s) => typeof s === "string" && s.length > 0)) return undefined;
  return Object.freeze([...raw]);
}

function parseGeoMetadata(kv: Readonly<Record<string, string>> | undefined): ParquetGeoMetadata | undefined {
  const rawJson = kv?.["geo"];
  if (!rawJson) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  const rawCols = obj["columns"];
  if (!rawCols || typeof rawCols !== "object" || Array.isArray(rawCols)) return undefined;
  const columns: Record<string, ParquetGeoColumnMeta> = Object.create(null) as Record<string, ParquetGeoColumnMeta>;
  for (const [colName, rawCol] of Object.entries(rawCols as Record<string, unknown>)) {
    if (!rawCol || typeof rawCol !== "object" || Array.isArray(rawCol)) continue;
    const c = rawCol as Record<string, unknown>;
    const encoding = typeof c["encoding"] === "string" ? c["encoding"] : "WKB";
    const geometryTypes = Array.isArray(c["geometry_types"])
      ? Object.freeze(c["geometry_types"].filter((g): g is string => typeof g === "string"))
      : Object.freeze([]);
    let covering: { readonly bbox?: ParquetGeoCoveringBbox } | undefined;
    if (c["covering"] && typeof c["covering"] === "object" && !Array.isArray(c["covering"])) {
      const covObj = c["covering"] as Record<string, unknown>;
      if (covObj["bbox"] && typeof covObj["bbox"] === "object" && !Array.isArray(covObj["bbox"])) {
        const b = covObj["bbox"] as Record<string, unknown>;
        const xmin = toStringPath(b["xmin"]);
        const ymin = toStringPath(b["ymin"]);
        const xmax = toStringPath(b["xmax"]);
        const ymax = toStringPath(b["ymax"]);
        if (xmin && ymin && xmax && ymax) {
          covering = Object.freeze({ bbox: Object.freeze({ xmin, ymin, xmax, ymax }) });
        }
      }
    }
    const bbox =
      Array.isArray(c["bbox"]) && c["bbox"].every((n) => typeof n === "number" && Number.isFinite(n))
        ? Object.freeze([...(c["bbox"] as number[])])
        : undefined;
    columns[colName] = Object.freeze({
      encoding,
      geometryTypes,
      ...(c["crs"] !== undefined ? { crs: c["crs"] } : {}),
      ...(typeof c["edges"] === "string" ? { edges: c["edges"] } : {}),
      ...(bbox ? { bbox } : {}),
      ...(covering ? { covering } : {}),
      ...(typeof c["orientation"] === "string" ? { orientation: c["orientation"] } : {}),
      ...(typeof c["epoch"] === "number" ? { epoch: c["epoch"] } : {}),
    });
  }
  const colNames = Object.keys(columns);
  if (colNames.length === 0) return undefined;
  const primaryColumn = typeof obj["primary_column"] === "string" ? obj["primary_column"] : colNames[0]!;
  const version = typeof obj["version"] === "string" ? obj["version"] : "1.0.0";
  return Object.freeze({
    version,
    primaryColumn,
    columns: Object.freeze(columns),
  });
}

function serializeGeoMetadata(geo: ParquetGeoMetadata): string {
  const columns: Record<string, Record<string, unknown>> = {};
  for (const [colName, col] of Object.entries(geo.columns)) {
    const entry: Record<string, unknown> = {
      encoding: col.encoding,
      geometry_types: [...col.geometryTypes],
    };
    if (col.crs !== undefined) entry["crs"] = col.crs;
    if (col.edges !== undefined) entry["edges"] = col.edges;
    if (col.bbox !== undefined) entry["bbox"] = [...col.bbox];
    if (col.covering?.bbox) {
      entry["covering"] = {
        bbox: {
          xmin: [...col.covering.bbox.xmin],
          ymin: [...col.covering.bbox.ymin],
          xmax: [...col.covering.bbox.xmax],
          ymax: [...col.covering.bbox.ymax],
        },
      };
    }
    if (col.orientation !== undefined) entry["orientation"] = col.orientation;
    if (col.epoch !== undefined) entry["epoch"] = col.epoch;
    columns[colName] = entry;
  }
  return JSON.stringify({
    version: geo.version,
    primary_column: geo.primaryColumn,
    columns,
  });
}

function toPublicBoundingBox(raw: Record<string, unknown> | undefined): ParquetBoundingBox | undefined {
  if (!raw) return undefined;
  const xmin = raw["xmin"];
  const xmax = raw["xmax"];
  const ymin = raw["ymin"];
  const ymax = raw["ymax"];
  if (
    typeof xmin !== "number" ||
    !Number.isFinite(xmin) ||
    typeof xmax !== "number" ||
    !Number.isFinite(xmax) ||
    typeof ymin !== "number" ||
    !Number.isFinite(ymin) ||
    typeof ymax !== "number" ||
    !Number.isFinite(ymax) ||
    ymin > ymax
  ) {
    return undefined;
  }
  const zmin = raw["zmin"];
  const zmax = raw["zmax"];
  const mmin = raw["mmin"];
  const mmax = raw["mmax"];
  return Object.freeze({
    xmin,
    xmax,
    ymin,
    ymax,
    ...(typeof zmin === "number" && Number.isFinite(zmin) ? { zmin } : {}),
    ...(typeof zmax === "number" && Number.isFinite(zmax) ? { zmax } : {}),
    ...(typeof mmin === "number" && Number.isFinite(mmin) ? { mmin } : {}),
    ...(typeof mmax === "number" && Number.isFinite(mmax) ? { mmax } : {}),
  });
}

function toPublicMetadata(raw: FileMetaData): ParquetFileMetadata {
  const tree = parquetSchema(raw);
  const firstRg = raw.row_groups[0];
  const codecByCol = new Map<string, string>();
  if (firstRg) {
    for (const chunk of firstRg.columns) {
      const colName = chunk.meta_data?.path_in_schema[0];
      if (colName && chunk.meta_data?.codec && !codecByCol.has(colName)) {
        codecByCol.set(colName, chunk.meta_data.codec);
      }
    }
  }
  const columns: ParquetColumnMeta[] = tree.children.map((child) => {
    const el = child.element;
    const dtype = mapTreeDtype(child);
    const logicalType = formatLogicalType(el);
    const codec = codecByCol.get(el.name);
    return Object.freeze({
      name: el.name,
      typeText: formatDtype(dtype),
      dtype,
      nullable: el.repetition_type === "OPTIONAL",
      physicalType: el.type ?? (el.num_children || child.children.length > 0 ? "GROUP" : "UNKNOWN"),
      ...(logicalType ? { logicalType } : {}),
      ...(el.converted_type ? { convertedType: el.converted_type } : {}),
      ...(codec ? { codec } : {}),
    });
  });

  const rowGroups: ParquetRowGroupMeta[] = raw.row_groups.map((rg) => {
    const codecs = [
      ...new Set(rg.columns.map((c) => c.meta_data?.codec).filter((c): c is NonNullable<typeof c> => Boolean(c))),
    ].sort();
    const statistics: Record<string, ParquetColumnStatistics> = Object.create(null) as Record<string, ParquetColumnStatistics>;
    const geospatialStatistics: Record<string, ParquetGeospatialStatistics> = Object.create(null) as Record<
      string,
      ParquetGeospatialStatistics
    >;
    let hasStats = false;
    let hasGeoStats = false;
    for (const chunk of rg.columns) {
      const md = chunk.meta_data as (NonNullable<typeof chunk.meta_data> & {
        geospatial_statistics?: { bbox?: Record<string, unknown>; geospatial_types?: number[] };
      }) | undefined;
      if (!md) continue;
      const pathKey = md.path_in_schema.join(".");
      if (md.statistics) {
        const s = md.statistics;
        hasStats = true;
        statistics[pathKey] = Object.freeze({
          ...(s.min !== undefined ? { min: s.min } : {}),
          ...(s.max !== undefined ? { max: s.max } : {}),
          ...(s.min_value !== undefined ? { minValue: s.min_value } : {}),
          ...(s.max_value !== undefined ? { maxValue: s.max_value } : {}),
          ...(s.null_count !== undefined ? { nullCount: s.null_count } : {}),
          ...(s.distinct_count !== undefined ? { distinctCount: s.distinct_count } : {}),
          ...(s.is_min_value_exact !== undefined ? { isMinValueExact: s.is_min_value_exact } : {}),
          ...(s.is_max_value_exact !== undefined ? { isMaxValueExact: s.is_max_value_exact } : {}),
        });
      }
      if (md.geospatial_statistics) {
        const gs = md.geospatial_statistics;
        const bbox = toPublicBoundingBox(gs.bbox);
        const geoTypes = Array.isArray(gs.geospatial_types) ? Object.freeze([...gs.geospatial_types]) : undefined;
        if (bbox || geoTypes) {
          hasGeoStats = true;
          geospatialStatistics[pathKey] = Object.freeze({
            ...(bbox ? { bbox } : {}),
            ...(geoTypes ? { geospatialTypes: geoTypes } : {}),
          });
        }
      }
    }
    return Object.freeze({
      numRows: Number(rg.num_rows),
      totalByteSize: Number(rg.total_byte_size),
      codecs: Object.freeze(codecs),
      ...(hasStats ? { statistics: Object.freeze(statistics) } : {}),
      ...(hasGeoStats ? { geospatialStatistics: Object.freeze(geospatialStatistics) } : {}),
    });
  });

  const kv = kvToRecord(raw.key_value_metadata);
  const geo = parseGeoMetadata(kv);
  return Object.freeze({
    version: raw.version,
    numRows: Number(raw.num_rows),
    numRowsBigInt: raw.num_rows,
    numRowGroups: raw.row_groups.length,
    ...(raw.created_by ? { createdBy: raw.created_by } : {}),
    ...(kv ? { keyValueMetadata: kv } : {}),
    ...(geo ? { geo } : {}),
    columns: Object.freeze(columns),
    rowGroups: Object.freeze(rowGroups),
    raw,
  });
}

// ---- Spatial Row-Group Pruning ----------------------------------------------

function statNum(stat: ParquetColumnStatistics | undefined, prefer: "min" | "max"): number | undefined {
  if (!stat) return undefined;
  const raw = prefer === "min" ? (stat.minValue ?? stat.min) : (stat.maxValue ?? stat.max);
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "bigint") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function lonRangesOverlap(aMin: number, aMax: number, bMin: number, bMax: number): boolean {
  const aRanges: readonly (readonly [number, number])[] =
    aMin > aMax ? [[aMin, 180], [-180, aMax]] : [[aMin, aMax]];
  const bRanges: readonly (readonly [number, number])[] =
    bMin > bMax ? [[bMin, 180], [-180, bMax]] : [[bMin, bMax]];
  for (const [al, ah] of aRanges) {
    for (const [bl, bh] of bRanges) {
      if (ah >= bl && al <= bh) return true;
    }
  }
  return false;
}

function bboxOverlaps(
  box: ParquetBoundingBox,
  query: readonly [number, number, number, number],
): boolean {
  const [qMinX, qMinY, qMaxX, qMaxY] = query;
  if (
    !Number.isFinite(qMinX) ||
    !Number.isFinite(qMinY) ||
    !Number.isFinite(qMaxX) ||
    !Number.isFinite(qMaxY) ||
    !Number.isFinite(box.xmin) ||
    !Number.isFinite(box.xmax) ||
    !Number.isFinite(box.ymin) ||
    !Number.isFinite(box.ymax) ||
    box.ymin > box.ymax ||
    qMinY > qMaxY
  ) {
    return true;
  }
  if (box.ymax < qMinY || box.ymin > qMaxY) return false;
  return lonRangesOverlap(box.xmin, box.xmax, qMinX, qMaxX);
}

function resolveGeoColumn(fileMeta: ParquetFileMetadata, geoColumn: string | undefined): string | undefined {
  if (geoColumn) return geoColumn;
  if (fileMeta.geo?.primaryColumn) return fileMeta.geo.primaryColumn;
  const nativeCols = fileMeta.columns.filter(
    (c) => c.logicalType === "GEOMETRY" || c.logicalType === "GEOGRAPHY",
  );
  if (nativeCols.length === 1) return nativeCols[0]!.name;
  if (nativeCols.length > 1) return undefined;
  const statCols = new Set<string>();
  for (const rg of fileMeta.rowGroups) {
    if (!rg.geospatialStatistics) continue;
    for (const k of Object.keys(rg.geospatialStatistics)) statCols.add(k);
  }
  return statCols.size === 1 ? [...statCols][0] : undefined;
}

function rowGroupBbox(
  rg: ParquetRowGroupMeta,
  fileMeta: ParquetFileMetadata,
  geoColumn: string | undefined,
): ParquetBoundingBox | undefined {
  const targetCol = resolveGeoColumn(fileMeta, geoColumn);
  if (!targetCol) return undefined;
  // 1. Native Parquet geospatial_statistics takes precedence.
  const nativeBox = rg.geospatialStatistics?.[targetCol]?.bbox;
  if (nativeBox) return nativeBox;
  // 2. GeoParquet 1.1 covering.bbox resolved strictly by named field path (never struct ordinal).
  const cov = fileMeta.geo?.columns[targetCol]?.covering?.bbox;
  if (!cov || !rg.statistics) return undefined;
  const xminStat = rg.statistics[cov.xmin.join(".")];
  const xmaxStat = rg.statistics[cov.xmax.join(".")];
  const yminStat = rg.statistics[cov.ymin.join(".")];
  const ymaxStat = rg.statistics[cov.ymax.join(".")];
  const minXmin = statNum(xminStat, "min");
  const maxXmin = statNum(xminStat, "max");
  const minXmax = statNum(xmaxStat, "min");
  const maxXmax = statNum(xmaxStat, "max");
  const ymin = statNum(yminStat, "min");
  const ymax = statNum(ymaxStat, "max");
  if (minXmin === undefined || maxXmax === undefined || ymin === undefined || ymax === undefined || ymin > ymax) {
    return undefined;
  }
  if (minXmin > maxXmax) {
    // Pure antimeridian-crossing row group: exact wrapping interval [minXmin, 180] U [-180, maxXmax].
    return { xmin: minXmin, ymin, xmax: maxXmax, ymax };
  }
  if (maxXmin === undefined || minXmax === undefined || maxXmin > maxXmax || minXmax < minXmin) {
    // Mixed normal + antimeridian row group (e.g. Fiji + Hawaii): fail open on X while keeping exact Y pruning.
    return { xmin: -180, ymin, xmax: 180, ymax };
  }
  return { xmin: minXmin, ymin, xmax: maxXmax, ymax };
}

function selectRowRanges(
  fileMeta: ParquetFileMetadata,
  rowStart: number,
  rowEnd: number,
  bbox: readonly [number, number, number, number] | undefined,
  geoColumn: string | undefined,
): readonly (readonly [start: number, end: number])[] {
  const limitEnd = Math.min(rowEnd, fileMeta.numRows);
  if (rowStart >= limitEnd) return [];
  if (!bbox) return [[rowStart, limitEnd]];

  const runs: [number, number][] = [];
  let cursor = 0;
  for (const rg of fileMeta.rowGroups) {
    const rgStart = cursor;
    const rgEnd = cursor + rg.numRows;
    cursor = rgEnd;
    const lo = Math.max(rgStart, rowStart);
    const hi = Math.min(rgEnd, limitEnd);
    if (lo >= hi) continue;
    const box = rowGroupBbox(rg, fileMeta, geoColumn);
    if (box && !bboxOverlaps(box, bbox)) continue;
    const prev = runs[runs.length - 1];
    if (prev && prev[1] === lo) {
      prev[1] = hi;
    } else {
      runs.push([lo, hi]);
    }
  }
  return runs;
}

// ---- Public Reader API ------------------------------------------------------

const PARQUET_FETCH_OPT_KEYS = ["fetch", "headers", "signal", "initialFetchSize"] as const;
const PARQUET_READ_OPT_KEYS = [
  ...PARQUET_FETCH_OPT_KEYS,
  "columns",
  "rowStart",
  "rowEnd",
  "metadata",
  "bbox",
  "geoColumn",
] as const;
const PARQUET_TO_LOCAL_OPT_KEYS = [...PARQUET_READ_OPT_KEYS, "local"] as const;
const PARQUET_WRITE_OPT_KEYS = [
  "codec",
  "rowGroupSize",
  "pageSize",
  "kvMetadata",
  "createdBy",
  "binaryColumns",
  "geo",
] as const;

async function readParquetMetadataFromBuf(
  asyncBuf: AsyncBuffer,
  source: ParquetSource,
  options: ParquetFetchOptions,
): Promise<ParquetFileMetadata> {
  const initialFetchSize = options.initialFetchSize ?? (typeof source === "string" ? 65_536 : undefined);
  const raw = await parquetMetadataAsync(
    asyncBuf,
    initialFetchSize !== undefined ? { initialFetchSize } : undefined,
  );
  return toPublicMetadata(raw);
}

/**
 * Inspect Parquet file metadata, schema, row-group layout, GeoParquet metadata, statistics,
 * and compression codecs without decoding data pages. HTTP/HTTPS URLs use HTTP Range requests via `fetch`.
 */
export async function readParquetMetadata(
  source: ParquetSource,
  options?: ParquetFetchOptions,
): Promise<ParquetFileMetadata> {
  const opts = given(options, "readParquetMetadata", ...PARQUET_FETCH_OPT_KEYS) as ParquetFetchOptions;
  const asyncBuf = await resolveSource(source, opts);
  return readParquetMetadataFromBuf(asyncBuf, source, opts);
}

function parseSignedBeBigInt(bytes: Uint8Array): bigint {
  if (bytes.byteLength === 0) return 0n;
  let value = 0n;
  for (let i = 0; i < bytes.byteLength; i++) {
    value = (value << 8n) | BigInt(bytes[i]!);
  }
  return BigInt.asIntN(bytes.byteLength * 8, value);
}

function bytesToUuid(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.byteLength; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const utf8Decoder = /* @__PURE__ */ new TextDecoder("utf-8", { ignoreBOM: true });

function safeJsonStringify(v: unknown): string {
  return JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val));
}

function normalizeParquetValue(rawVal: unknown, dtype: ChDtype): unknown {
  if (rawVal === null || rawVal === undefined) {
    if (dtype.kind === "array") return Object.freeze([]);
    if (dtype.kind === "map") return new Map<unknown, unknown>();
    if (dtype.kind === "tuple") {
      return Object.freeze(dtype.elements.map((el) => normalizeParquetValue(null, el.dtype)));
    }
    return null;
  }
  const base = dtype.kind === "nullable" ? dtype.inner : dtype;
  switch (base.kind) {
    case "decimal": {
      if (isDecimalValue(rawVal)) return rawVal.unscaled;
      if (typeof rawVal === "bigint") return rawVal;
      if (typeof rawVal === "number") return BigInt(Math.trunc(rawVal));
      if (rawVal instanceof Uint8Array) return parseSignedBeBigInt(rawVal);
      return rawVal;
    }
    case "date": {
      if (isDateValue(rawVal)) return BigInt(rawVal.days);
      if (typeof rawVal === "number") return BigInt(rawVal);
      if (typeof rawVal === "bigint") return rawVal;
      if (rawVal instanceof Date) return BigInt(Math.floor(rawVal.getTime() / 86_400_000));
      return rawVal;
    }
    case "datetime64": {
      if (isInstantValue(rawVal)) return rawVal.ticks;
      if (typeof rawVal === "bigint") return rawVal;
      if (typeof rawVal === "number") return BigInt(Math.trunc(rawVal));
      if (rawVal instanceof Date) {
        const ms = BigInt(rawVal.getTime());
        const scale = 10n ** BigInt(Math.max(0, base.precision - 3));
        return ms * scale;
      }
      return rawVal;
    }
    case "int": {
      if (base.bits === 64) {
        if (typeof rawVal === "bigint") return base.signed ? BigInt.asIntN(64, rawVal) : BigInt.asUintN(64, rawVal);
        if (typeof rawVal === "number") return base.signed ? BigInt(Math.trunc(rawVal)) : BigInt.asUintN(64, BigInt(Math.trunc(rawVal)));
      }
      return typeof rawVal === "bigint" ? Number(rawVal) : rawVal;
    }
    case "uuid": {
      if (typeof rawVal === "string") return rawVal;
      if (rawVal instanceof Uint8Array) return bytesToUuid(rawVal);
      return String(rawVal);
    }
    case "string": {
      if (typeof rawVal === "string") return rawVal;
      // Preserve raw Uint8Array (WKB / arbitrary binary BYTE_ARRAY) losslessly for Column.getBytes() (ADR 0260, #790).
      if (rawVal instanceof Uint8Array) return rawVal;
      if (typeof rawVal === "object") return safeJsonStringify(rawVal);
      return String(rawVal);
    }
    case "array": {
      if (!Array.isArray(rawVal)) return Object.freeze([]);
      return Object.freeze(rawVal.map((item) => normalizeParquetValue(item, base.item)));
    }
    case "tuple": {
      if (Array.isArray(rawVal)) {
        return Object.freeze(base.elements.map((el, i) => normalizeParquetValue(rawVal[i], el.dtype)));
      }
      if (typeof rawVal === "object") {
        const rec = rawVal as Record<string, unknown>;
        return Object.freeze(
          base.elements.map((el, i) =>
            normalizeParquetValue(el.name !== undefined ? rec[el.name] : rec[String(i)], el.dtype),
          ),
        );
      }
      return rawVal;
    }
    case "map": {
      const out = new Map<unknown, unknown>();
      if (rawVal instanceof Map) {
        for (const [k, v] of rawVal.entries()) {
          out.set(normalizeParquetValue(k, base.key), normalizeParquetValue(v, base.value));
        }
        return out;
      }
      if (Array.isArray(rawVal)) {
        for (const entry of rawVal) {
          if (Array.isArray(entry) && entry.length >= 2) {
            out.set(normalizeParquetValue(entry[0], base.key), normalizeParquetValue(entry[1], base.value));
          } else if (entry && typeof entry === "object" && "key" in (entry as Record<string, unknown>)) {
            const e = entry as { readonly key: unknown; readonly value: unknown };
            out.set(normalizeParquetValue(e.key, base.key), normalizeParquetValue(e.value, base.value));
          }
        }
        return out;
      }
      if (typeof rawVal === "object") {
        for (const [k, v] of Object.entries(rawVal as Record<string, unknown>)) {
          out.set(normalizeParquetValue(k, base.key), normalizeParquetValue(v, base.value));
        }
        return out;
      }
      return out;
    }
    default:
      return rawVal;
  }
}

/**
 * Prepare metadata & virtual `AsyncBuffer` for `parquetRead`:
 * 1. Strips `DECIMAL` logical/converted tags recursively across every selected top-level column
 *    subtree so unscaled `INT32`/`INT64`/`Uint8Array` values never pass through IEEE-754 division.
 * 2. Asynchronously pre-decompresses any selected `GZIP` column chunks overlapping `runs`
 *    via Web `DecompressionStream("gzip")`.
 */
async function prepareReadInputs(
  asyncBuf: AsyncBuffer,
  meta: FileMetaData,
  selectedColumns: readonly string[],
  runs: readonly (readonly [number, number])[],
): Promise<{ readonly readFile: AsyncBuffer; readonly readMetadata: FileMetaData }> {
  const selectedSet = new Set(selectedColumns);
  const tree = parquetSchema(meta);
  const stripDecimalSet = new Set<number>();
  let schemaCursor = 1;
  for (const child of tree.children) {
    const start = schemaCursor;
    const end = schemaCursor + child.count;
    schemaCursor = end;
    if (selectedSet.has(child.element.name)) {
      for (let i = start; i < end; i++) stripDecimalSet.add(i);
    }
  }
  const schema = meta.schema.map((el, idx) => {
    if (!stripDecimalSet.has(idx)) return el;
    if (el.converted_type === "DECIMAL" || el.logical_type?.type === "DECIMAL") {
      const { converted_type: _ct, logical_type: _lt, ...rest } = el;
      return rest;
    }
    return el;
  });

  // Identify selected GZIP column chunks overlapping kept row runs and place
  // their decompressed bytes at contiguous virtual offsets >= asyncBuf.byteLength so
  // `hyparquet`'s coalesced prefetching always reads exact decompressed bytes.
  const baseOffset = asyncBuf.byteLength;
  const virtualParts: Uint8Array[] = [];
  let virtualCursor = 0;
  let rgStart = 0;
  let hasGzip = false;
  const rowGroups = [];
  for (const rg of meta.row_groups) {
    const rgRows = Number(rg.num_rows);
    const rgEnd = rgStart + rgRows;
    const overlaps = runs.some(([rLo, rHi]) => rgEnd > rLo && rgStart < rHi);
    rgStart = rgEnd;
    if (!overlaps) {
      rowGroups.push(rg);
      continue;
    }
    let rgModified = false;
    const columns = [];
    for (const chunk of rg.columns) {
      const md = chunk.meta_data;
      if (!md || md.codec !== "GZIP" || !selectedSet.has(md.path_in_schema[0]!)) {
        columns.push(chunk);
        continue;
      }
      hasGzip = true;
      rgModified = true;
      const hasDict =
        md.dictionary_page_offset !== undefined &&
        md.dictionary_page_offset > 0n &&
        md.dictionary_page_offset < md.data_page_offset;
      const rawStart = Number(hasDict ? md.dictionary_page_offset : md.data_page_offset);
      const rawEnd = rawStart + Number(md.total_compressed_size);
      const rawSlice = await asyncBuf.slice(rawStart, rawEnd);
      const inflatedBuf = await decompressGzipChunkBytes(rawSlice);
      const inflatedBytes = new Uint8Array(inflatedBuf);
      const newOffset = BigInt(baseOffset + virtualCursor);
      virtualParts.push(inflatedBytes);
      virtualCursor += inflatedBytes.byteLength;
      const { offset_index_offset: _oo, offset_index_length: _ol, ...cleanChunk } = chunk as typeof chunk & {
        offset_index_offset?: bigint;
        offset_index_length?: number;
      };
      const newSize = BigInt(inflatedBytes.byteLength);
      columns.push({
        ...cleanChunk,
        file_offset: newOffset,
        meta_data: {
          ...md,
          codec: "UNCOMPRESSED" as const,
          data_page_offset: newOffset,
          ...(hasDict ? { dictionary_page_offset: newOffset } : {}),
          total_compressed_size: newSize,
          total_uncompressed_size: newSize,
        },
      });
    }
    rowGroups.push(rgModified ? { ...rg, columns } : rg);
  }

  if (!hasGzip) {
    return { readFile: asyncBuf, readMetadata: { ...meta, schema } };
  }

  const virtualBuf = new Uint8Array(virtualCursor);
  let vOff = 0;
  for (const part of virtualParts) {
    virtualBuf.set(part, vOff);
    vOff += part.byteLength;
  }

  const readFile: AsyncBuffer = {
    byteLength: baseOffset + virtualCursor,
    async slice(start: number, end?: number): Promise<ArrayBuffer> {
      const hi = end === undefined ? baseOffset + virtualCursor : end;
      if (start >= baseOffset) {
        return virtualBuf.slice(start - baseOffset, hi - baseOffset).buffer;
      }
      if (hi <= baseOffset) {
        return asyncBuf.slice(start, hi);
      }
      const left = new Uint8Array(await asyncBuf.slice(start, baseOffset));
      const right = virtualBuf.subarray(0, hi - baseOffset);
      const merged = new Uint8Array(left.byteLength + right.byteLength);
      merged.set(left, 0);
      merged.set(right, left.byteLength);
      return merged.buffer;
    },
  };
  return { readFile, readMetadata: { ...meta, schema, row_groups: rowGroups } };
}

/**
 * Read a Parquet file (bytes, `AsyncBuffer`, or HTTP/HTTPS URL with Range requests)
 * into an immutable, lossless `chdf` `Table` (L5).
 * Supports column projection (`options.columns`), row-group/page pruning (`rowStart`/`rowEnd`),
 * spatial bounding-box row-group pruning (`options.bbox`), lossless raw binary/WKB bytes (`utf8: false`),
 * native nested `LIST`/`MAP`/`STRUCT` decoding, and pure-JS `ZSTD`, `LZ4_RAW`, `LZ4`, `GZIP`
 * (Web `DecompressionStream`), `SNAPPY`, and `UNCOMPRESSED` codecs.
 */
export async function readParquet(
  source: ParquetSource,
  options?: ParquetReadOptions,
): Promise<Table<DynamicSchema>> {
  const opts = given(options, "readParquet", ...PARQUET_READ_OPT_KEYS) as ParquetReadOptions;
  const asyncBuf = await resolveSource(source, opts);
  const fileMeta = opts.metadata ?? (await readParquetMetadataFromBuf(asyncBuf, source, opts));
  const allCols = fileMeta.columns;

  const selectedCols: readonly ParquetColumnMeta[] = opts.columns
    ? (() => {
        const seen = new Set<string>();
        return opts.columns.map((name) => {
          if (seen.has(name)) {
            fail("E-DUPCOL", `readParquet({ columns }) contains duplicate column ${JSON.stringify(name)}.`);
          }
          seen.add(name);
          const found = allCols.find((c) => c.name === name);
          if (!found) {
            fail("E-NAME", `Parquet file does not contain column ${JSON.stringify(name)}.`, {
              suggestion: `Available columns: ${allCols.map((c) => c.name).join(", ")}`,
            });
          }
          return found;
        });
      })()
    : allCols;

  const rowStart = opts.rowStart ?? 0;
  const rowEnd = opts.rowEnd ?? fileMeta.numRows;
  if (!Number.isSafeInteger(rowStart) || rowStart < 0) {
    fail("E-TYPE", `readParquet() rowStart must be a non-negative integer, got ${String(opts.rowStart)}.`);
  }
  if (!Number.isSafeInteger(rowEnd) || rowEnd < rowStart) {
    fail("E-TYPE", `readParquet() rowEnd must be an integer >= rowStart, got ${String(opts.rowEnd)}.`);
  }

  const colNames = selectedCols.map((c) => c.name);
  const columnValues = new Map<string, unknown[]>();
  for (const name of colNames) columnValues.set(name, []);

  const runs = colNames.length > 0 ? selectRowRanges(fileMeta, rowStart, rowEnd, opts.bbox, opts.geoColumn) : [];
  if (runs.length > 0) {
    const { readFile, readMetadata } = await prepareReadInputs(
      asyncBuf,
      fileMeta.raw as unknown as FileMetaData,
      colNames,
      runs,
    );

    const parsers = {
      dateFromDays: (days: number): number => days,
      timestampFromMilliseconds: (millis: bigint): bigint => millis,
      timestampFromMicroseconds: (micros: bigint): bigint => micros,
      timestampFromNanoseconds: (nanos: bigint): bigint => nanos,
      uuidFromBytes: (bytes: Uint8Array): string => bytesToUuid(bytes),
      stringFromBytes: (bytes: Uint8Array): string => (bytes ? utf8Decoder.decode(bytes) : (bytes as unknown as string)),
      jsonFromBytes: (bytes: Uint8Array): string => (bytes ? utf8Decoder.decode(bytes) : (bytes as unknown as string)),
      geometryFromBytes: (bytes: Uint8Array): Uint8Array => bytes,
      geographyFromBytes: (bytes: Uint8Array): Uint8Array => bytes,
    };

    for (const [runStart, runEnd] of runs) {
      const rows: Record<string, unknown>[] = await new Promise((resolve, reject) => {
        parquetRead({
          file: readFile,
          metadata: readMetadata,
          columns: colNames,
          rowStart: runStart,
          rowEnd: runEnd,
          rowFormat: "object",
          utf8: false,
          compressors: PARQUET_COMPRESSORS as Compressors,
          parsers,
          onComplete: (result) => resolve(result as Record<string, unknown>[]),
        }).catch(reject);
      });

      for (const row of rows) {
        for (const col of selectedCols) {
          columnValues.get(col.name)!.push(normalizeParquetValue(row[col.name], col.dtype));
        }
      }
    }
  }

  const numRows = columnValues.get(colNames[0] ?? "")?.length ?? 0;
  const metaCols: ResultColumn[] = selectedCols.map((col) =>
    Object.freeze({ name: col.name, typeText: col.typeText, dtype: col.dtype }),
  );
  const colsInit: ColumnInit[] = selectedCols.map((col, idx) => {
    const values = columnValues.get(col.name)!;
    return buildColumn(metaCols[idx]!, values);
  });
  const resultMeta: ResultMeta = Object.freeze({
    queryId: "parquet",
    planHash: "parquet",
    complete: true,
    order: "total" as const,
    approximate: Object.freeze([]),
    cache: "none" as const,
    advice: Object.freeze([]),
    ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
  });

  return new TableImpl(numRows, colsInit, resultMeta) as unknown as Table<DynamicSchema>;
}

/**
 * Read a Parquet file and immediately wrap it in a `LocalFrame` for zero-server local analytics.
 */
export async function parquetToLocal(
  source: ParquetSource,
  options?: ParquetReadOptions & { readonly local?: LocalFrameOptions },
): Promise<LocalFrame<DynamicSchema>> {
  const opts = given(options, "parquetToLocal", ...PARQUET_TO_LOCAL_OPT_KEYS) as ParquetReadOptions & {
    readonly local?: LocalFrameOptions;
  };
  const { local, ...readOpts } = opts;
  const table = await readParquet(source, readOpts);
  return toLocal(table, local);
}

// ---- Public Writer API (ClickHouse-compatible schema) -----------------------

function inferDtypeFromValues(values: readonly unknown[]): { readonly dtype: ChDtype; readonly isBinary: boolean } {
  let hasNull = false;
  let sawBool = false;
  let sawInt = false;
  let sawBigInt = false;
  let sawFloat = false;
  let sawString = false;
  let sawBinary = false;
  let sawDate = false;
  let sawInstant: { precision: DateTimePrecision; tz?: string } | undefined;
  let sawDecimal: { scale: number; maxAbs: bigint } | undefined;
  let sawArray = false;
  const arrayItems: unknown[] = [];
  let sawMap = false;
  const mapKeys: unknown[] = [];
  const mapVals: unknown[] = [];
  let sawObj = false;
  const objFields = new Map<string, unknown[]>();

  for (const v of values) {
    if (v === null || v === undefined) {
      hasNull = true;
    } else if (typeof v === "boolean") {
      sawBool = true;
    } else if (typeof v === "bigint") {
      sawBigInt = true;
    } else if (typeof v === "number") {
      if (Number.isInteger(v) && v >= -2147483648 && v <= 2147483647) sawInt = true;
      else sawFloat = true;
    } else if (typeof v === "string") {
      sawString = true;
    } else if (v instanceof Uint8Array) {
      sawBinary = true;
    } else if (isDateValue(v)) {
      sawDate = true;
    } else if (isInstantValue(v)) {
      if (!sawInstant || v.precision > sawInstant.precision) {
        sawInstant = { precision: v.precision, ...(v.tz ? { tz: v.tz } : {}) };
      }
    } else if (v instanceof Date) {
      if (!sawInstant) sawInstant = { precision: 3, tz: "UTC" };
    } else if (isDecimalValue(v)) {
      const abs = v.unscaled < 0n ? -v.unscaled : v.unscaled;
      if (!sawDecimal) sawDecimal = { scale: v.scale, maxAbs: abs };
      else {
        sawDecimal.scale = Math.max(sawDecimal.scale, v.scale);
        if (abs > sawDecimal.maxAbs) sawDecimal.maxAbs = abs;
      }
    } else if (Array.isArray(v)) {
      sawArray = true;
      for (const item of v) arrayItems.push(item);
    } else if (v instanceof Map) {
      sawMap = true;
      for (const [mk, mv] of v.entries()) {
        mapKeys.push(mk);
        mapVals.push(mv);
      }
    } else if (isPlainObject(v)) {
      sawObj = true;
      for (const [fk, fv] of Object.entries(v)) {
        let bucket = objFields.get(fk);
        if (!bucket) {
          bucket = [];
          objFields.set(fk, bucket);
        }
        bucket.push(fv);
      }
    } else {
      sawString = true;
    }
  }

  let base: ChDtype;
  let isBinary = false;
  if (sawArray && !sawString && !sawBinary && !sawMap && !sawObj) {
    base = { kind: "array", item: inferDtypeFromValues(arrayItems).dtype };
  } else if (sawMap && !sawString && !sawBinary && !sawArray && !sawObj) {
    const kInf = inferDtypeFromValues(mapKeys).dtype;
    const kBare = kInf.kind === "nullable" ? kInf.inner : kInf;
    base = { kind: "map", key: kBare, value: inferDtypeFromValues(mapVals).dtype };
  } else if (sawObj && objFields.size > 0 && !sawString && !sawBinary && !sawArray && !sawMap) {
    const elements = [...objFields.entries()].map(([fk, fvals]) => ({
      name: fk,
      dtype: inferDtypeFromValues(fvals).dtype,
    }));
    base = { kind: "tuple", elements };
  } else if (sawDecimal) {
    base = { kind: "decimal", precision: 38, scale: sawDecimal.scale };
  } else if (sawInstant) {
    base = sawInstant.tz
      ? { kind: "datetime64", precision: sawInstant.precision, timezone: sawInstant.tz }
      : { kind: "datetime64", precision: sawInstant.precision };
  } else if (sawDate) {
    base = { kind: "date", wide: true };
  } else if (sawBinary && !sawString) {
    base = { kind: "string" };
    isBinary = true;
  } else if (sawString) {
    base = { kind: "string" };
  } else if (sawFloat) {
    base = { kind: "float", bits: 64 };
  } else if (sawBigInt) {
    base = { kind: "int", bits: 64, signed: true };
  } else if (sawInt) {
    base = { kind: "int", bits: 32, signed: true };
  } else if (sawBool) {
    base = { kind: "bool" };
  } else {
    base = { kind: "string" };
  }

  const wrapped = hasNull && !isNonNullableComposite(base) ? { kind: "nullable" as const, inner: base } : base;
  return { dtype: wrapped, isBinary };
}

const textEncoder = /* @__PURE__ */ new TextEncoder();

function convertValueForParquet(v: unknown, dtype: ChDtype, isBinary: boolean): unknown {
  if (v === null || v === undefined) return null;
  let bare = dtype;
  while (bare.kind === "nullable" || bare.kind === "lowCardinality") bare = bare.inner;
  switch (bare.kind) {
    case "bool":
      return Boolean(v);
    case "int": {
      if (bare.bits === 8 || bare.bits === 16) return Number(v);
      if (bare.bits === 32) {
        const n = Number(v);
        return bare.signed ? n | 0 : n >>> 0;
      }
      if (bare.bits === 64) {
        const bi = typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v)));
        return bare.signed ? BigInt.asIntN(64, bi) : BigInt.asUintN(64, bi);
      }
      return String(v);
    }
    case "float":
      return Number(v);
    case "decimal": {
      const { scale } = bare;
      const factor = 10n ** BigInt(scale);
      if (isDecimalValue(v)) {
        if (v.scale === scale) return v.unscaled;
        if (v.scale < scale) return v.unscaled * 10n ** BigInt(scale - v.scale);
        return v.unscaled / 10n ** BigInt(v.scale - scale);
      }
      if (typeof v === "bigint") return v * factor;
      const s = String(v);
      const neg = s.startsWith("-");
      const body = neg ? s.slice(1) : s;
      const [intPart = "0", fracPart = ""] = body.split(".");
      const padded = fracPart.padEnd(scale, "0").slice(0, scale);
      const mag = BigInt(intPart) * factor + (scale > 0 ? BigInt(padded) : 0n);
      return neg ? -mag : mag;
    }
    case "date":
      if (isDateValue(v)) return v.days;
      if (v instanceof Date) return Math.floor(v.getTime() / 86_400_000);
      return Number(v);
    case "datetime":
      if (isInstantValue(v)) return BigInt(v.epochMs);
      if (v instanceof Date) return BigInt(v.getTime());
      return BigInt(v as bigint | number) * 1000n;
    case "datetime64": {
      const targetPrec = bare.precision <= 3 ? 3 : bare.precision <= 6 ? 6 : 9;
      if (isInstantValue(v)) {
        if (v.precision === targetPrec) return v.ticks;
        if (v.precision < targetPrec) return v.ticks * 10n ** BigInt(targetPrec - v.precision);
        return v.ticks / 10n ** BigInt(v.precision - targetPrec);
      }
      if (v instanceof Date) return BigInt(v.getTime()) * 10n ** BigInt(targetPrec - 3);
      return BigInt(v as bigint | number);
    }
    case "uuid":
      return v instanceof Uint8Array ? v : String(v);
    case "geo":
      if (bare.geo === "Geometry") return safeJsonStringify(v);
      return convertValueForParquet(v, geoWireDtype(bare.geo), false);
    case "array":
      if (!Array.isArray(v)) return [];
      return v.map((item) => convertValueForParquet(item, bare.item, false));
    case "tuple": {
      const out: Record<string, unknown> = {};
      if (Array.isArray(v)) {
        bare.elements.forEach((el, idx) => {
          out[el.name ?? `f${idx}`] = convertValueForParquet(v[idx], el.dtype, false);
        });
        return out;
      }
      if (typeof v === "object") {
        const rec = v as Record<string, unknown>;
        bare.elements.forEach((el, idx) => {
          const fieldName = el.name ?? `f${idx}`;
          const rawField = el.name !== undefined && el.name in rec ? rec[el.name] : rec[String(idx)];
          out[fieldName] = convertValueForParquet(rawField, el.dtype, false);
        });
        return out;
      }
      return out;
    }
    case "map": {
      const out: { key: unknown; value: unknown }[] = [];
      if (v instanceof Map) {
        for (const [mk, mv] of v.entries()) {
          out.push({
            key: convertValueForParquet(mk, bare.key, false),
            value: convertValueForParquet(mv, bare.value, false),
          });
        }
        return out;
      }
      if (Array.isArray(v)) {
        for (const entry of v) {
          if (Array.isArray(entry) && entry.length >= 2) {
            out.push({
              key: convertValueForParquet(entry[0], bare.key, false),
              value: convertValueForParquet(entry[1], bare.value, false),
            });
          } else if (entry && typeof entry === "object" && "key" in (entry as Record<string, unknown>)) {
            const e = entry as { readonly key: unknown; readonly value: unknown };
            out.push({
              key: convertValueForParquet(e.key, bare.key, false),
              value: convertValueForParquet(e.value, bare.value, false),
            });
          }
        }
        return out;
      }
      if (typeof v === "object") {
        for (const [mk, mv] of Object.entries(v as Record<string, unknown>)) {
          out.push({
            key: convertValueForParquet(mk, bare.key, false),
            value: convertValueForParquet(mv, bare.value, false),
          });
        }
      }
      return out;
    }
    case "string":
      if (isBinary) {
        if (v instanceof Uint8Array) return v;
        if (typeof v === "string") return textEncoder.encode(v);
        return textEncoder.encode(safeJsonStringify(v));
      }
      if (typeof v === "string") return v;
      if (v instanceof Uint8Array) return v;
      if (typeof v === "object") return safeJsonStringify(v);
      return String(v);
    default:
      if (typeof v === "string") return v;
      if (typeof v === "object") return safeJsonStringify(v);
      return String(v);
  }
}

function buildParquetSchemaElements(
  name: string,
  dtype: ChDtype,
  isBinary: boolean,
  forceRepetition?: "REQUIRED" | "OPTIONAL",
): SchemaElement[] {
  const isNullable = dtype.kind === "nullable";
  const repetition_type = forceRepetition ?? (isNullable ? "OPTIONAL" : "REQUIRED");
  let bare = dtype;
  while (bare.kind === "nullable" || bare.kind === "lowCardinality") bare = bare.inner;

  switch (bare.kind) {
    case "bool":
      return [{ name, type: "BOOLEAN", repetition_type }];
    case "int":
      if (bare.bits === 8) {
        return [{
          name,
          type: "INT32",
          converted_type: bare.signed ? "INT_8" : "UINT_8",
          logical_type: { type: "INTEGER", bitWidth: 8, isSigned: bare.signed },
          repetition_type,
        }];
      }
      if (bare.bits === 16) {
        return [{
          name,
          type: "INT32",
          converted_type: bare.signed ? "INT_16" : "UINT_16",
          logical_type: { type: "INTEGER", bitWidth: 16, isSigned: bare.signed },
          repetition_type,
        }];
      }
      if (bare.bits === 32) {
        return [{
          name,
          type: "INT32",
          ...(bare.signed
            ? {}
            : {
                converted_type: "UINT_32" as const,
                logical_type: { type: "INTEGER" as const, bitWidth: 32, isSigned: false },
              }),
          repetition_type,
        }];
      }
      if (bare.bits === 64) {
        return [{
          name,
          type: "INT64",
          ...(bare.signed
            ? {}
            : {
                converted_type: "UINT_64" as const,
                logical_type: { type: "INTEGER" as const, bitWidth: 64, isSigned: false },
              }),
          repetition_type,
        }];
      }
      return [{ name, type: "BYTE_ARRAY", converted_type: "UTF8", logical_type: { type: "STRING" }, repetition_type }];
    case "float":
      return [{ name, type: bare.bits === 32 ? "FLOAT" : "DOUBLE", repetition_type }];
    case "decimal": {
      const { precision, scale } = bare;
      if (precision <= 9) {
        return [{
          name,
          type: "INT32",
          converted_type: "DECIMAL",
          logical_type: { type: "DECIMAL", precision, scale },
          precision,
          scale,
          repetition_type,
        }];
      }
      if (precision <= 18) {
        return [{
          name,
          type: "INT64",
          converted_type: "DECIMAL",
          logical_type: { type: "DECIMAL", precision, scale },
          precision,
          scale,
          repetition_type,
        }];
      }
      return [{
        name,
        type: "FIXED_LEN_BYTE_ARRAY",
        type_length: precision <= 38 ? 16 : 32,
        converted_type: "DECIMAL",
        logical_type: { type: "DECIMAL", precision, scale },
        precision,
        scale,
        repetition_type,
      }];
    }
    case "date":
      return [{ name, type: "INT32", converted_type: "DATE", logical_type: { type: "DATE" }, repetition_type }];
    case "datetime":
      return [{
        name,
        type: "INT64",
        converted_type: "TIMESTAMP_MILLIS",
        logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MILLIS" },
        repetition_type,
      }];
    case "datetime64": {
      const unit = bare.precision <= 3 ? "MILLIS" : bare.precision <= 6 ? "MICROS" : "NANOS";
      return [{
        name,
        type: "INT64",
        ...(unit === "MILLIS" ? { converted_type: "TIMESTAMP_MILLIS" as const } : unit === "MICROS" ? { converted_type: "TIMESTAMP_MICROS" as const } : {}),
        logical_type: { type: "TIMESTAMP", isAdjustedToUTC: bare.timezone !== undefined, unit },
        repetition_type,
      }];
    }
    case "uuid":
      return [{
        name,
        type: "FIXED_LEN_BYTE_ARRAY",
        type_length: 16,
        logical_type: { type: "UUID" },
        repetition_type,
      }];
    case "geo":
      if (bare.geo === "Geometry") {
        return [{ name, type: "BYTE_ARRAY", converted_type: "UTF8", logical_type: { type: "STRING" }, repetition_type }];
      }
      return buildParquetSchemaElements(name, geoWireDtype(bare.geo), false, repetition_type);
    case "array":
      return [
        { name, converted_type: "LIST", logical_type: { type: "LIST" }, repetition_type: forceRepetition ?? "OPTIONAL", num_children: 1 },
        { name: "list", repetition_type: "REPEATED", num_children: 1 },
        ...buildParquetSchemaElements("element", bare.item, false),
      ];
    case "map":
      return [
        { name, converted_type: "MAP", logical_type: { type: "MAP" }, repetition_type: forceRepetition ?? "OPTIONAL", num_children: 1 },
        { name: "key_value", repetition_type: "REPEATED", num_children: 2 },
        ...buildParquetSchemaElements("key", bare.key, false, "REQUIRED"),
        ...buildParquetSchemaElements("value", bare.value, false),
      ];
    case "tuple": {
      const children = bare.elements.flatMap((el, idx) =>
        buildParquetSchemaElements(el.name ?? `f${idx}`, el.dtype, false),
      );
      return [
        { name, repetition_type: forceRepetition ?? "OPTIONAL", num_children: bare.elements.length },
        ...children,
      ];
    }
    case "string":
      if (isBinary) {
        // Plain unannotated BYTE_ARRAY so raw WKB / binary bytes round-trip without UTF-8 or GeoJSON unconversion.
        return [{ name, type: "BYTE_ARRAY", repetition_type }];
      }
      return [{ name, type: "BYTE_ARRAY", converted_type: "UTF8", logical_type: { type: "STRING" }, repetition_type }];
    default:
      return [{ name, type: "BYTE_ARRAY", converted_type: "UTF8", logical_type: { type: "STRING" }, repetition_type }];
  }
}

function isTableLike(input: unknown): input is Table {
  return (
    input !== null &&
    typeof input === "object" &&
    typeof (input as { numRows?: unknown }).numRows === "number" &&
    Array.isArray((input as { columns?: unknown }).columns) &&
    typeof (input as { col?: unknown }).col === "function"
  );
}

/**
 * Serialize a `chdf` `Table` or array of plain row objects into Apache Parquet bytes (`Uint8Array`)
 * with clean ClickHouse-compatible Parquet physical/logical types, lossless raw binary/WKB `BYTE_ARRAY`,
 * native 3-level `LIST`/`MAP` and `STRUCT` encoding, and optional GeoParquet `geo` metadata.
 */
export function writeParquet(
  input: Table | readonly Record<string, unknown>[],
  options?: ParquetWriteOptions,
): Uint8Array {
  const opts = given(options, "writeParquet", ...PARQUET_WRITE_OPT_KEYS) as ParquetWriteOptions;
  const codec = opts.codec ?? "UNCOMPRESSED";
  if (codec !== "UNCOMPRESSED" && codec !== "SNAPPY") {
    fail("E-CAPABILITY", `Unsupported Parquet write codec ${JSON.stringify(codec)}; expected "UNCOMPRESSED" or "SNAPPY".`);
  }
  const binarySet = new Set(opts.binaryColumns ?? []);
  const geoMeta = opts.geo ?? parseGeoMetadata(opts.kvMetadata);
  if (geoMeta) {
    for (const [colName, colMeta] of Object.entries(geoMeta.columns)) {
      if (colMeta.encoding.toUpperCase() === "WKB") binarySet.add(colName);
    }
  }

  let colSpecs: readonly { readonly name: string; readonly dtype: ChDtype; readonly values: readonly unknown[]; readonly isBinary: boolean }[];
  if (isTableLike(input)) {
    colSpecs = input.columns.map((c) => {
      const col = input.col(c.name as never) as {
        readonly length: number;
        get(i: number): unknown;
        getBytes?(i: number): Uint8Array | null;
      };
      const dtype = c.dtype ?? parseDtype(c.typeText);
      let bare = dtype;
      while (bare.kind === "nullable" || bare.kind === "lowCardinality") bare = bare.inner;
      const isStringCol = bare.kind === "string";
      const forcedBinary = binarySet.has(c.name);
      let isBinary = forcedBinary;
      const values = new Array<unknown>(col.length);
      if (isStringCol && typeof col.getBytes === "function") {
        if (!forcedBinary) {
          for (let i = 0; i < col.length; i++) {
            const b = col.getBytes(i);
            if (b !== null && !isValidUtf8(b)) {
              isBinary = true;
              break;
            }
          }
        }
        if (isBinary) {
          for (let i = 0; i < col.length; i++) values[i] = col.getBytes(i);
        } else {
          for (let i = 0; i < col.length; i++) values[i] = col.get(i);
        }
      } else {
        for (let i = 0; i < col.length; i++) values[i] = col.get(i);
      }
      return { name: c.name, dtype, values, isBinary };
    });
  } else if (Array.isArray(input)) {
    const colOrder: string[] = [];
    const seen = new Set<string>();
    for (const row of input) {
      if (!isPlainObject(row)) {
        fail("E-TYPE", "writeParquet() row array entries must be plain objects.");
      }
      for (const k of Object.keys(row)) {
        if (!seen.has(k)) {
          seen.add(k);
          colOrder.push(k);
        }
      }
    }
    colSpecs = colOrder.map((name) => {
      const values = input.map((row) => (name in row ? row[name] : null));
      const inferred = inferDtypeFromValues(values);
      return { name, dtype: inferred.dtype, values, isBinary: inferred.isBinary || binarySet.has(name) };
    });
  } else {
    fail("E-TYPE", "writeParquet() requires a chdf Table or an array of plain row objects.");
  }

  if (colSpecs.length === 0) {
    fail("E-TYPE", "writeParquet() requires at least one column.");
  }

  const schema: SchemaElement[] = [{ name: "root", num_children: colSpecs.length }];
  const columnData: ColumnSource[] = [];
  for (const spec of colSpecs) {
    const elements = buildParquetSchemaElements(spec.name, spec.dtype, spec.isBinary);
    for (const el of elements) schema.push(el);
    const data = spec.values.map((v) => convertValueForParquet(v, spec.dtype, spec.isBinary));
    columnData.push({ name: spec.name, data });
  }

  const kvEntries: KeyValue[] = opts.kvMetadata
    ? Object.entries(opts.kvMetadata).map(([key, value]) => ({ key, value }))
    : [];
  if (opts.geo && !opts.kvMetadata?.["geo"]) {
    kvEntries.push({ key: "geo", value: serializeGeoMetadata(opts.geo) });
  }
  const kvMetadata: KeyValue[] | undefined = kvEntries.length > 0 ? kvEntries : undefined;

  const buf = parquetWriteBuffer({
    columnData,
    schema,
    codec,
    ...(opts.rowGroupSize !== undefined ? { rowGroupSize: opts.rowGroupSize } : {}),
    ...(opts.pageSize !== undefined ? { pageSize: opts.pageSize } : {}),
    ...(kvMetadata ? { kvMetadata } : {}),
    createdBy: opts.createdBy ?? "@chdf/chdf/parquet",
  });
  return new Uint8Array(buf);
}
