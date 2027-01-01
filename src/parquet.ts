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
} from "hyparquet/src/index.js";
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
import { formatDtype, isDateValue, isDecimalValue, isInstantValue, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";
import { buildColumn, toLocal } from "./local.ts";
import {
  TableImpl,
  type ColumnInit,
} from "./result.ts";
import { isPlainObject } from "./takes.ts";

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
}

export interface ParquetFileMetadata {
  readonly version: number;
  readonly numRows: number;
  readonly numRowsBigInt: bigint;
  readonly numRowGroups: number;
  readonly createdBy?: string;
  readonly keyValueMetadata?: Readonly<Record<string, string>>;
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
}

// ---- Pure-JS Compressors map (zero Wasm, zero hyparquet-compressors) --------

/**
 * Pure-JS Parquet compressor map passed to `hyparquet`.
 * Built-in `UNCOMPRESSED` and `SNAPPY` are supplied by `hyparquet`; `ZSTD`, `LZ4_RAW`,
 * `LZ4`, and `GZIP` (RFC 1952) are decoded synchronously via `src/compress.ts`.
 */
export const PARQUET_COMPRESSORS: ParquetCompressors = Object.freeze({
  ZSTD: (input: Uint8Array, outputLength: number): Uint8Array => decodeZstd(input, outputLength),
  LZ4_RAW: (input: Uint8Array, outputLength: number): Uint8Array => decodeLz4Block(input, outputLength),
  LZ4: (input: Uint8Array, outputLength: number): Uint8Array => decodeLz4Hadoop(input, outputLength),
  GZIP: (input: Uint8Array, outputLength: number): Uint8Array => gunzipSync(input, { maxOutputBytes: outputLength }),
});

/** Decompress a GZIP byte stream using Web `DecompressionStream("gzip")` with pure-JS `gunzipSync` fallback. */
export async function decompressGzipAsync(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    return gunzipSync(bytes);
  }
  const stream = new DecompressionStream("gzip");
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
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
    fail("E-STREAM-TRUNCATED", `GZIP Parquet page decompression failed: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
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

function bufferFromView(view: ArrayBufferView): AsyncBuffer {
  const start = view.byteOffset;
  const end = start + view.byteLength;
  return {
    byteLength: view.byteLength,
    slice(s: number, e?: number): ArrayBuffer {
      const lo = start + Math.max(0, s);
      const hi = e === undefined ? end : Math.min(end, start + e);
      return view.buffer.slice(lo, Math.max(lo, hi)) as ArrayBuffer;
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
  } else if (headRes.status !== 403 && headRes.status !== 405 && headRes.status !== 501) {
    fail("E-NETWORK", `HEAD request for Parquet URL failed with HTTP ${headRes.status}.`, {
      httpStatus: headRes.status,
      retryable: headRes.status >= 500 || headRes.status === 429,
    });
  }

  let fullBufferPromise: Promise<ArrayBuffer> | undefined;
  if (byteLength === undefined) {
    const probeHeaders = new Headers(baseHeaders);
    probeHeaders.set("Range", "bytes=0-0");
    const probeRes = await fetchFn(url, { method: "GET", headers: probeHeaders, ...signalOpt });
    if (!probeRes.ok) {
      fail("E-NETWORK", `Range probe for Parquet URL failed with HTTP ${probeRes.status}.`, {
        httpStatus: probeRes.status,
        retryable: probeRes.status >= 500 || probeRes.status === 429,
      });
    }
    if (probeRes.status === 206) {
      byteLength = parseTotalFromContentRange(probeRes.headers.get("content-range"));
    } else if (probeRes.status === 200) {
      const buf = await probeRes.arrayBuffer();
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
      const headers = new Headers(baseHeaders);
      headers.set("Range", `bytes=${lo}-${hi - 1}`);
      const res = await fetchFn(url, { method: "GET", headers, ...signalOpt });
      if (!res.ok) {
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
    if (compressedSize < 0 || reader.offset + compressedSize > bytes.byteLength) {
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
      const isCompressed = h2["field_7"] === undefined ? true : Boolean(h2["field_7"]);
      if (isCompressed && uncompressedSize > prefixLen && payload.byteLength > prefixLen) {
        const inflated = await decompressGzipAsync(payload.subarray(prefixLen));
        outPayload = new Uint8Array(prefixLen + inflated.byteLength);
        outPayload.set(payload.subarray(0, prefixLen), 0);
        outPayload.set(inflated, prefixLen);
      } else {
        outPayload = payload;
      }
    } else if (pageType === 0 || pageType === 2) {
      outPayload = uncompressedSize === 0 && payload.byteLength === 0 ? payload : await decompressGzipAsync(payload);
    } else {
      outPayload = payload;
    }

    const newHeader = buildRewrittenPageHeader(rawHeader, outPayload.byteLength, pageType === 3);
    parts.push(newHeader, outPayload);
    total += newHeader.byteLength + outPayload.byteLength;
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

function mapElementDtype(el: SchemaElement): ChDtype {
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
  } else if (lt?.type === "STRING" || ct === "UTF8" || ct === "ENUM" || ct === "JSON" || phys === "BYTE_ARRAY") {
    base = { kind: "string" };
  } else if (phys === "FIXED_LEN_BYTE_ARRAY") {
    base = el.type_length ? { kind: "string", fixed: el.type_length } : { kind: "string" };
  } else if (phys === "INT96") {
    base = { kind: "datetime64", precision: 9, timezone: "UTC" };
  } else if (lt?.type === "LIST" || ct === "LIST") {
    base = { kind: "string" };
  } else {
    base = { kind: "string" };
  }

  return el.repetition_type === "OPTIONAL" ? { kind: "nullable", inner: base } : base;
}

function kvToRecord(kv: readonly KeyValue[] | undefined): Readonly<Record<string, string>> | undefined {
  if (!kv || kv.length === 0) return undefined;
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const entry of kv) {
    if (entry.value !== undefined) out[entry.key] = entry.value;
  }
  return Object.keys(out).length > 0 ? Object.freeze(out) : undefined;
}

function toPublicMetadata(raw: FileMetaData): ParquetFileMetadata {
  const tree = parquetSchema(raw);
  const firstRg = raw.row_groups[0];
  const codecByCol = new Map<string, string>();
  if (firstRg) {
    for (const chunk of firstRg.columns) {
      const colName = chunk.meta_data?.path_in_schema[0];
      if (colName && chunk.meta_data?.codec) {
        codecByCol.set(colName, chunk.meta_data.codec);
      }
    }
  }
  const columns: ParquetColumnMeta[] = tree.children.map((child) => {
    const el = child.element;
    const dtype = mapElementDtype(el);
    const logicalType = formatLogicalType(el);
    const codec = codecByCol.get(el.name);
    return Object.freeze({
      name: el.name,
      typeText: formatDtype(dtype),
      dtype,
      nullable: el.repetition_type === "OPTIONAL",
      physicalType: el.type ?? (el.num_children ? "GROUP" : "UNKNOWN"),
      ...(logicalType ? { logicalType } : {}),
      ...(el.converted_type ? { convertedType: el.converted_type } : {}),
      ...(codec ? { codec } : {}),
    });
  });

  const rowGroups: ParquetRowGroupMeta[] = raw.row_groups.map((rg) => {
    const codecs = [
      ...new Set(rg.columns.map((c) => c.meta_data?.codec).filter((c): c is NonNullable<typeof c> => Boolean(c))),
    ].sort();
    return Object.freeze({
      numRows: Number(rg.num_rows),
      totalByteSize: Number(rg.total_byte_size),
      codecs: Object.freeze(codecs),
    });
  });

  const kv = kvToRecord(raw.key_value_metadata);
  return Object.freeze({
    version: raw.version,
    numRows: Number(raw.num_rows),
    numRowsBigInt: raw.num_rows,
    numRowGroups: raw.row_groups.length,
    ...(raw.created_by ? { createdBy: raw.created_by } : {}),
    ...(kv ? { keyValueMetadata: kv } : {}),
    columns: Object.freeze(columns),
    rowGroups: Object.freeze(rowGroups),
    raw,
  });
}

// ---- Public Reader API ------------------------------------------------------

/**
 * Inspect Parquet file metadata, schema, row-group layout, and compression codecs
 * without decoding data pages. HTTP/HTTPS URLs use HTTP Range requests via `fetch`.
 */
export async function readParquetMetadata(
  source: ParquetSource,
  options: ParquetFetchOptions = {},
): Promise<ParquetFileMetadata> {
  const asyncBuf = await resolveSource(source, options);
  const initialFetchSize = options.initialFetchSize ?? (typeof source === "string" ? 65_536 : undefined);
  const raw = await parquetMetadataAsync(
    asyncBuf,
    initialFetchSize !== undefined ? { initialFetchSize } : undefined,
  );
  return toPublicMetadata(raw);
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

function normalizeParquetValue(rawVal: unknown, dtype: ChDtype): unknown {
  if (rawVal === null || rawVal === undefined) return null;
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
      if (rawVal instanceof Uint8Array) return utf8Decoder.decode(rawVal);
      if (typeof rawVal === "object") return JSON.stringify(rawVal);
      return String(rawVal);
    }
    default:
      return rawVal;
  }
}

/**
 * Prepare metadata & virtual `AsyncBuffer` for `parquetRead`:
 * 1. Strips `DECIMAL` logical/converted tags from the shallow schema copy handed to `hyparquet`
 *    so unscaled `INT32`/`INT64`/`Uint8Array` values never pass through IEEE-754 division.
 * 2. Asynchronously pre-decompresses any selected `GZIP` column chunks via Web `DecompressionStream("gzip")`.
 */
async function prepareReadInputs(
  asyncBuf: AsyncBuffer,
  meta: FileMetaData,
  selectedColumns: readonly string[],
  rowStart: number,
  rowEnd: number,
): Promise<{ readonly readFile: AsyncBuffer; readonly readMetadata: FileMetaData }> {
  const selectedSet = new Set(selectedColumns);
  const schema = meta.schema.map((el, idx) => {
    if (idx === 0 || !selectedSet.has(el.name)) return el;
    if (el.converted_type === "DECIMAL" || el.logical_type?.type === "DECIMAL") {
      const { converted_type: _ct, logical_type: _lt, ...rest } = el;
      return rest;
    }
    return el;
  });

  // Identify selected GZIP column chunks overlapping [rowStart, rowEnd) and place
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
    const overlaps = rgEnd > rowStart && rgStart < rowEnd;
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
 * and pure-JS `ZSTD`, `LZ4_RAW`, `LZ4`, `GZIP` (Web `DecompressionStream`), `SNAPPY`, and `UNCOMPRESSED` codecs.
 */
export async function readParquet(
  source: ParquetSource,
  options: ParquetReadOptions = {},
): Promise<Table<DynamicSchema>> {
  const opts = options;
  const asyncBuf = await resolveSource(source, opts);
  const fileMeta = opts.metadata ?? (await readParquetMetadata(asyncBuf, opts));
  const allCols = fileMeta.columns;

  const selectedCols: readonly ParquetColumnMeta[] = opts.columns
    ? opts.columns.map((name) => {
        const found = allCols.find((c) => c.name === name);
        if (!found) {
          fail("E-NAME", `Parquet file does not contain column ${JSON.stringify(name)}.`, {
            suggestion: `Available columns: ${allCols.map((c) => c.name).join(", ")}`,
          });
        }
        return found;
      })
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

  if (colNames.length > 0 && rowStart < Math.min(rowEnd, fileMeta.numRows)) {
    const { readFile, readMetadata } = await prepareReadInputs(
      asyncBuf,
      fileMeta.raw as unknown as FileMetaData,
      colNames,
      rowStart,
      rowEnd,
    );

    const rows: Record<string, unknown>[] = await new Promise((resolve, reject) => {
      parquetRead({
        file: readFile,
        metadata: readMetadata,
        columns: colNames,
        rowStart,
        rowEnd,
        rowFormat: "object",
        utf8: true,
        compressors: PARQUET_COMPRESSORS as Compressors,
        parsers: {
          dateFromDays: (days: number): number => days,
          timestampFromMilliseconds: (millis: bigint): bigint => millis,
          timestampFromMicroseconds: (micros: bigint): bigint => micros,
          timestampFromNanoseconds: (nanos: bigint): bigint => nanos,
          uuidFromBytes: (bytes: Uint8Array): string => bytesToUuid(bytes),
        },
        onComplete: (result) => resolve(result as Record<string, unknown>[]),
      }).catch(reject);
    });

    for (const row of rows) {
      for (const col of selectedCols) {
        columnValues.get(col.name)!.push(normalizeParquetValue(row[col.name], col.dtype));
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
  const table = await readParquet(source, options);
  return toLocal(table, options?.local);
}

// ---- Public Writer API (ClickHouse-compatible schema) -----------------------

function inferDtypeFromValues(values: readonly unknown[]): ChDtype {
  let hasNull = false;
  let sawBool = false;
  let sawInt = false;
  let sawBigInt = false;
  let sawFloat = false;
  let sawString = false;
  let sawDate = false;
  let sawInstant: { precision: DateTimePrecision; tz?: string } | undefined;
  let sawDecimal: { scale: number; maxAbs: bigint } | undefined;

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
    } else {
      sawString = true;
    }
  }

  let base: ChDtype;
  if (sawDecimal) base = { kind: "decimal", precision: 38, scale: sawDecimal.scale };
  else if (sawInstant) {
    base = sawInstant.tz
      ? { kind: "datetime64", precision: sawInstant.precision, timezone: sawInstant.tz }
      : { kind: "datetime64", precision: sawInstant.precision };
  } else if (sawDate) base = { kind: "date", wide: true };
  else if (sawString) base = { kind: "string" };
  else if (sawFloat) base = { kind: "float", bits: 64 };
  else if (sawBigInt) base = { kind: "int", bits: 64, signed: true };
  else if (sawInt) base = { kind: "int", bits: 32, signed: true };
  else if (sawBool) base = { kind: "bool" };
  else base = { kind: "string" };

  return hasNull ? { kind: "nullable", inner: base } : base;
}

function dtypeToParquetSchema(
  name: string,
  dtype: ChDtype,
  values: readonly unknown[],
): { readonly element: SchemaElement; readonly data: unknown[] } {
  const isNullable = dtype.kind === "nullable";
  const repetition_type = isNullable ? ("OPTIONAL" as const) : ("REQUIRED" as const);
  let bare = dtype;
  while (bare.kind === "nullable" || bare.kind === "lowCardinality") bare = bare.inner;

  switch (bare.kind) {
    case "bool":
      return {
        element: { name, type: "BOOLEAN", repetition_type },
        data: values.map((v) => (v === null || v === undefined ? null : Boolean(v))),
      };
    case "int": {
      if (bare.bits === 8) {
        return {
          element: {
            name,
            type: "INT32",
            converted_type: bare.signed ? "INT_8" : "UINT_8",
            logical_type: { type: "INTEGER", bitWidth: 8, isSigned: bare.signed },
            repetition_type,
          },
          data: values.map((v) => (v === null || v === undefined ? null : Number(v))),
        };
      }
      if (bare.bits === 16) {
        return {
          element: {
            name,
            type: "INT32",
            converted_type: bare.signed ? "INT_16" : "UINT_16",
            logical_type: { type: "INTEGER", bitWidth: 16, isSigned: bare.signed },
            repetition_type,
          },
          data: values.map((v) => (v === null || v === undefined ? null : Number(v))),
        };
      }
      if (bare.bits === 32) {
        return {
          element: {
            name,
            type: "INT32",
            ...(bare.signed
              ? {}
              : {
                  converted_type: "UINT_32" as const,
                  logical_type: { type: "INTEGER" as const, bitWidth: 32, isSigned: false },
                }),
            repetition_type,
          },
          data: values.map((v) => {
            if (v === null || v === undefined) return null;
            const n = Number(v);
            return bare.signed ? n | 0 : n >>> 0;
          }),
        };
      }
      if (bare.bits === 64) {
        return {
          element: {
            name,
            type: "INT64",
            ...(bare.signed
              ? {}
              : {
                  converted_type: "UINT_64" as const,
                  logical_type: { type: "INTEGER" as const, bitWidth: 64, isSigned: false },
                }),
            repetition_type,
          },
          data: values.map((v) => {
            if (v === null || v === undefined) return null;
            const bi = typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v)));
            return bare.signed ? BigInt.asIntN(64, bi) : BigInt.asUintN(64, bi);
          }),
        };
      }
      // 128/256-bit fallback as UTF-8 decimal string for broad ClickHouse compatibility
      return {
        element: { name, type: "BYTE_ARRAY", converted_type: "UTF8", logical_type: { type: "STRING" }, repetition_type },
        data: values.map((v) => (v === null || v === undefined ? null : String(v))),
      };
    }
    case "float":
      return {
        element: { name, type: bare.bits === 32 ? "FLOAT" : "DOUBLE", repetition_type },
        data: values.map((v) => (v === null || v === undefined ? null : Number(v))),
      };
    case "decimal": {
      const { precision, scale } = bare;
      const factor = 10n ** BigInt(scale);
      const toUnscaled = (v: unknown): bigint => {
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
      };
      if (precision <= 9) {
        return {
          element: {
            name,
            type: "INT32",
            converted_type: "DECIMAL",
            logical_type: { type: "DECIMAL", precision, scale },
            precision,
            scale,
            repetition_type,
          },
          data: values.map((v) => (v === null || v === undefined ? null : toUnscaled(v))),
        };
      }
      if (precision <= 18) {
        return {
          element: {
            name,
            type: "INT64",
            converted_type: "DECIMAL",
            logical_type: { type: "DECIMAL", precision, scale },
            precision,
            scale,
            repetition_type,
          },
          data: values.map((v) => (v === null || v === undefined ? null : toUnscaled(v))),
        };
      }
      const byteLen = precision <= 38 ? 16 : 32;
      return {
        element: {
          name,
          type: "FIXED_LEN_BYTE_ARRAY",
          type_length: byteLen,
          converted_type: "DECIMAL",
          logical_type: { type: "DECIMAL", precision, scale },
          precision,
          scale,
          repetition_type,
        },
        data: values.map((v) => (v === null || v === undefined ? null : toUnscaled(v))),
      };
    }
    case "date":
      return {
        element: { name, type: "INT32", converted_type: "DATE", logical_type: { type: "DATE" }, repetition_type },
        data: values.map((v) => {
          if (v === null || v === undefined) return null;
          if (isDateValue(v)) return v.days;
          if (v instanceof Date) return Math.floor(v.getTime() / 86_400_000);
          return Number(v);
        }),
      };
    case "datetime":
      return {
        element: {
          name,
          type: "INT64",
          converted_type: "TIMESTAMP_MILLIS",
          logical_type: { type: "TIMESTAMP", isAdjustedToUTC: true, unit: "MILLIS" },
          repetition_type,
        },
        data: values.map((v) => {
          if (v === null || v === undefined) return null;
          if (isInstantValue(v)) return BigInt(v.epochMs);
          if (v instanceof Date) return BigInt(v.getTime());
          return BigInt(v as bigint | number) * 1000n;
        }),
      };
    case "datetime64": {
      const unit = bare.precision <= 3 ? "MILLIS" : bare.precision <= 6 ? "MICROS" : "NANOS";
      const targetPrec = unit === "MILLIS" ? 3 : unit === "MICROS" ? 6 : 9;
      return {
        element: {
          name,
          type: "INT64",
          ...(unit === "MILLIS" ? { converted_type: "TIMESTAMP_MILLIS" as const } : unit === "MICROS" ? { converted_type: "TIMESTAMP_MICROS" as const } : {}),
          logical_type: { type: "TIMESTAMP", isAdjustedToUTC: bare.timezone !== undefined, unit },
          repetition_type,
        },
        data: values.map((v) => {
          if (v === null || v === undefined) return null;
          if (isInstantValue(v)) {
            if (v.precision === targetPrec) return v.ticks;
            if (v.precision < targetPrec) return v.ticks * 10n ** BigInt(targetPrec - v.precision);
            return v.ticks / 10n ** BigInt(v.precision - targetPrec);
          }
          if (v instanceof Date) return BigInt(v.getTime()) * 10n ** BigInt(targetPrec - 3);
          return BigInt(v as bigint | number);
        }),
      };
    }
    case "uuid":
      return {
        element: {
          name,
          type: "FIXED_LEN_BYTE_ARRAY",
          type_length: 16,
          logical_type: { type: "UUID" },
          repetition_type,
        },
        data: values.map((v) => (v === null || v === undefined ? null : String(v))),
      };
    case "string":
    case "enum":
    case "ipv4":
    case "ipv6":
    default:
      return {
        element: {
          name,
          type: "BYTE_ARRAY",
          converted_type: "UTF8",
          logical_type: { type: "STRING" },
          repetition_type,
        },
        data: values.map((v) => {
          if (v === null || v === undefined) return null;
          if (typeof v === "string") return v;
          if (typeof v === "object") return JSON.stringify(v);
          return String(v);
        }),
      };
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
 * with clean ClickHouse-compatible Parquet physical and logical types.
 */
export function writeParquet(
  input: Table | readonly Record<string, unknown>[],
  options: ParquetWriteOptions = {},
): Uint8Array {
  const codec = options.codec ?? "UNCOMPRESSED";
  if (codec !== "UNCOMPRESSED" && codec !== "SNAPPY") {
    fail("E-CAPABILITY", `Unsupported Parquet write codec ${JSON.stringify(codec)}; expected "UNCOMPRESSED" or "SNAPPY".`);
  }

  let colSpecs: readonly { readonly name: string; readonly dtype: ChDtype; readonly values: readonly unknown[] }[];
  if (isTableLike(input)) {
    colSpecs = input.columns.map((c) => {
      const col = input.col(c.name as never) as { readonly length: number; get(i: number): unknown };
      const values = new Array<unknown>(col.length);
      for (let i = 0; i < col.length; i++) values[i] = col.get(i);
      const dtype = c.dtype ?? parseDtype(c.typeText);
      return { name: c.name, dtype, values };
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
      return { name, dtype: inferDtypeFromValues(values), values };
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
    const built = dtypeToParquetSchema(spec.name, spec.dtype, spec.values);
    schema.push(built.element);
    columnData.push({ name: spec.name, data: built.data });
  }

  const kvMetadata: KeyValue[] | undefined = options.kvMetadata
    ? Object.entries(options.kvMetadata).map(([key, value]) => ({ key, value }))
    : undefined;

  const buf = parquetWriteBuffer({
    columnData,
    schema,
    codec,
    ...(options.rowGroupSize !== undefined ? { rowGroupSize: options.rowGroupSize } : {}),
    ...(options.pageSize !== undefined ? { pageSize: options.pageSize } : {}),
    ...(kvMetadata ? { kvMetadata } : {}),
    createdBy: options.createdBy ?? "@chdf/chdf/parquet",
  });
  return new Uint8Array(buf);
}
