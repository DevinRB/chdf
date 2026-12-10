// Standalone `chdf/arrow` entry point (spec §3.2, §9.3, §9.4 rule 6; L4, L5; decisions 0011, 0029, 0097).
// Bundles Flechette + ArrowStream framing walk + batched UTF-8 decoding + pure-JS LZ4 Frame decoding.
// Auto-imported by core `chdf`; retained as a standalone entry point so `chdf/sealed` can opt into
// ArrowStream without pulling the compiler. Importing this module registers the codec in `src/codec.ts`.

import {
  CompressionType,
  DateUnit,
  Precision,
  TimeUnit,
  Type,
  setCompressionCodec,
  tableFromIPC,
  tableToIPC,
} from "@uwdata/flechette";
import type {
  ChDtype,
  Column,
  ColumnStorage,
  DateTimePrecision,
  ResultColumn,
  ResultMeta,
  Table,
} from "../spec/contracts.ts";
import { registerArrowCodec, type ArrowCodec } from "./codec.ts";
import { ChdfError, fail } from "./errors.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  buffersOfStorage,
  computeSchemaDrift,
  decodeUtf8Slice,
  isValidBit,
  readWide,
  stringsFromOffsets,
  unwrapDtype,
  type ColumnInit,
} from "./result.ts";
import { formatIpv4, formatIpv6Bytes, parseDtype } from "./dtype.ts";

const quoteLabel = (label: string): string => `'${label.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

// ---- §9.4 Rule 6: Arrow IPC Stream framing walk -----------------------------

const MSG_KINDS = ["none", "schema", "dictionary", "batch", "tensor", "sparse"] as const;

export interface ArrowMessageSpan {
  readonly at: number;
  readonly kind: string;
  readonly metaLength: number;
  readonly bodyLength: number;
  readonly next: number;
}

export interface ArrowWalkResult {
  readonly messages: readonly ArrowMessageSpan[];
  readonly end: "eos" | "boundary" | "partial" | "invalid";
  readonly at: number;
}

/**
 * Walk Arrow IPC stream message framing without decoding payloads (§9.4 rule 6; O-10).
 * A stream is complete only when every message is intact and followed by the 8-byte EOS
 * marker (`0xFFFFFFFF 0x00000000`) as the final bytes of the payload.
 */
export function walkArrowStream(bytes: Uint8Array): ArrowWalkResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = bytes.byteLength;
  const messages: ArrowMessageSpan[] = [];
  let p = 0;
  for (;;) {
    if (p === size) return { messages, end: "boundary", at: p };
    if (p + 8 > size) return { messages, end: "partial", at: p };
    if (view.getUint32(p, true) !== 0xffffffff) return { messages, end: "invalid", at: p };
    const metaLength = view.getInt32(p + 4, true);
    if (metaLength === 0) return { messages, end: p + 8 === size ? "eos" : "invalid", at: p };
    if (metaLength < 0) return { messages, end: "invalid", at: p };
    const meta = p + 8;
    const metaEnd = meta + metaLength;
    if (metaEnd > size) return { messages, end: "partial", at: p };
    if (metaLength < 4) return { messages, end: "invalid", at: p };
    // FlatBuffer `Message` table: field 1 = header_type, field 3 = bodyLength.
    const tableRel = view.getUint32(meta, true);
    const table = meta + tableRel;
    if (table < meta || table + 4 > metaEnd) return { messages, end: "invalid", at: p };
    const vtable = table - view.getInt32(table, true);
    if (vtable < meta || vtable + 4 > metaEnd) return { messages, end: "invalid", at: p };
    const vtableLen = view.getUint16(vtable, true);
    if (vtableLen < 4 || vtable + vtableLen > metaEnd) return { messages, end: "invalid", at: p };
    const fieldOff = (idx: number): number => (4 + 2 * idx < vtableLen ? view.getUint16(vtable + 4 + 2 * idx, true) : 0);
    const f1 = fieldOff(1);
    const f3 = fieldOff(3);
    if ((f1 && table + f1 + 1 > metaEnd) || (f3 && table + f3 + 8 > metaEnd)) {
      return { messages, end: "invalid", at: p };
    }
    const kind = f1 ? view.getUint8(table + f1) : 0;
    const bodyLengthBig = f3 ? view.getBigInt64(table + f3, true) : 0n;
    if (bodyLengthBig < 0n || bodyLengthBig > BigInt(size - metaEnd)) {
      return { messages, end: bodyLengthBig < 0n ? "invalid" : "partial", at: p };
    }
    const bodyLength = Number(bodyLengthBig);
    const next = metaEnd + bodyLength;
    messages.push({ at: p, kind: MSG_KINDS[kind] ?? String(kind), metaLength, bodyLength, next });
    p = next;
  }
}

/** Return `null` when the payload is a properly framed ArrowStream ending in EOS, else an error message. */
export function checkArrowFraming(bytes: Uint8Array): string | null {
  const walk = walkArrowStream(bytes);
  if (walk.end === "boundary") return `ArrowStream truncated at byte ${walk.at}: missing end-of-stream marker (§9.4 rule 6).`;
  if (walk.end === "partial") return `ArrowStream truncated inside message at byte ${walk.at} (§9.4 rule 6).`;
  if (walk.end === "invalid") return `ArrowStream has invalid IPC framing at byte ${walk.at} (§9.4 rule 6).`;
  if (walk.messages.length === 0 || walk.messages[0]!.kind !== "schema") {
    return "ArrowStream ended before sending a schema message (§9.4 rule 6).";
  }
  return null;
}

// ---- Pure-JS bounds-checked LZ4 Frame decoder (for readonly=1 servers) ------

const LZ4_MAGIC = 0x184d2204;

/** Bounds-checked LZ4 Frame decompressor supporting ClickHouse's default `lz4_frame` Arrow buffers. */
function decodeLz4Frame(src: Uint8Array): Uint8Array {
  const len = src.byteLength;
  if (len < 7) fail("E-STREAM-TRUNCATED", "LZ4 frame truncated in header.");
  const view = new DataView(src.buffer, src.byteOffset, len);
  if (view.getUint32(0, true) !== LZ4_MAGIC) fail("E-STREAM-TRUNCATED", "Invalid LZ4 frame magic.");
  const flg = src[4]!;
  const hasContentSize = (flg & 0x08) !== 0;
  const hasContentChecksum = (flg & 0x04) !== 0;
  const hasBlockChecksum = (flg & 0x10) !== 0;
  const hasDictId = (flg & 0x01) !== 0;
  let p = 6;
  let contentSize = -1;
  if (hasContentSize) {
    if (p + 8 > len) fail("E-STREAM-TRUNCATED", "LZ4 frame truncated in content size.");
    contentSize = Number(view.getBigUint64(p, true));
    p += 8;
  }
  if (hasDictId) p += 4;
  p += 1; // header checksum byte
  if (p > len) fail("E-STREAM-TRUNCATED", "LZ4 frame header truncated.");

  let out = new Uint8Array(contentSize > 0 ? Math.min(contentSize, 64 * 1024 * 1024) : Math.max(len * 3, 256));
  let o = 0;
  const grow = (need: number): void => {
    if (need <= out.length) return;
    let cap = out.length || 256;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(out.subarray(0, o));
    out = next;
  };

  for (;;) {
    if (p + 4 > len) fail("E-STREAM-TRUNCATED", "LZ4 frame truncated before block size.");
    const rawSize = view.getUint32(p, true);
    p += 4;
    if (rawSize === 0) break;
    const uncompressed = (rawSize & 0x80000000) !== 0;
    const blockSize = rawSize & 0x7fffffff;
    const blockEnd = p + blockSize;
    if (blockEnd > len) fail("E-STREAM-TRUNCATED", "LZ4 block extends past frame end.");
    if (uncompressed) {
      grow(o + blockSize);
      out.set(src.subarray(p, blockEnd), o);
      o += blockSize;
      p = blockEnd;
    } else {
      while (p < blockEnd) {
        const token = src[p++]!;
        let litLen = token >>> 4;
        if (litLen === 15) {
          let b = 255;
          while (b === 255) {
            if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "LZ4 literal length truncated.");
            b = src[p++]!;
            litLen += b;
          }
        }
        if (p + litLen > blockEnd) fail("E-STREAM-TRUNCATED", "LZ4 literals extend past block end.");
        grow(o + litLen);
        out.set(src.subarray(p, p + litLen), o);
        p += litLen;
        o += litLen;
        if (p >= blockEnd) break;
        if (p + 2 > blockEnd) fail("E-STREAM-TRUNCATED", "LZ4 match offset truncated.");
        const offset = src[p++]! | (src[p++]! << 8);
        if (offset === 0 || offset > o) fail("E-STREAM-TRUNCATED", "Invalid LZ4 match offset.");
        let matchLen = (token & 0x0f) + 4;
        if ((token & 0x0f) === 15) {
          let b = 255;
          while (b === 255) {
            if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "LZ4 match length truncated.");
            b = src[p++]!;
            matchLen += b;
          }
        }
        grow(o + matchLen);
        let m = o - offset;
        for (let i = 0; i < matchLen; i++) out[o++] = out[m++]!;
      }
    }
    if (hasBlockChecksum) {
      if (p + 4 > len) fail("E-STREAM-TRUNCATED", "LZ4 block checksum truncated.");
      p += 4;
    }
  }
  if (hasContentChecksum && p + 4 > len) fail("E-STREAM-TRUNCATED", "LZ4 content checksum truncated.");
  return out.subarray(0, o);
}

let lz4Registered = false;
function ensureLz4(): void {
  if (!lz4Registered) {
    setCompressionCodec(CompressionType.LZ4_FRAME, {
      decode: decodeLz4Frame,
      encode: () => fail("E-CAPABILITY", "LZ4 ArrowStream encoding is not implemented."),
    });
    lz4Registered = true;
  }
}

// ---- Formatting helpers -----------------------------------------------------

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/** ClickHouse ArrowStream UUID layout: standard RFC-4122 big-endian 16 bytes. */
function formatUuidBigEndian(buf: Uint8Array, offset: number): string {
  const b = (i: number): string => HEX[buf[offset + i]!]!;
  return `${b(0)}${b(1)}${b(2)}${b(3)}-${b(4)}${b(5)}-${b(6)}${b(7)}-${b(8)}${b(9)}-${b(10)}${b(11)}${b(12)}${b(13)}${b(14)}${b(15)}`;
}

/** Parse a canonical 36-char UUID string into 16 big-endian bytes at `out[offset..]`. */
function writeUuidBigEndian(uuid: string, out: Uint8Array, offset: number): void {
  let idx = 0;
  for (let i = 0; i < uuid.length && idx < 16; i++) {
    if (uuid.charCodeAt(i) === 45) continue; // '-'
    out[offset + idx++] = parseInt(uuid.slice(i, i + 2), 16);
    i++;
  }
}

const formatTupleMemberName = (name: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, "``")}\``;

function formatDtype(d: ChDtype): string {
  switch (d.kind) {
    case "bool": return "Bool";
    case "int": return `${d.signed ? "Int" : "UInt"}${d.bits}`;
    case "float": return `Float${d.bits}`;
    case "decimal": return `Decimal(${d.precision}, ${d.scale})`;
    case "string": return d.fixed !== undefined ? `FixedString(${d.fixed})` : "String";
    case "date": return d.wide ? "Date32" : "Date";
    case "datetime": return d.timezone ? `DateTime('${d.timezone}')` : "DateTime";
    case "datetime64": return d.timezone ? `DateTime64(${d.precision}, '${d.timezone}')` : `DateTime64(${d.precision})`;
    case "enum": return `Enum${d.bits}(${d.members.map(([l, v]) => `${quoteLabel(l)} = ${v}`).join(", ")})`;
    case "uuid": return "UUID";
    case "ipv4": return "IPv4";
    case "ipv6": return "IPv6";
    case "nullable": return `Nullable(${formatDtype(d.inner)})`;
    case "lowCardinality": return `LowCardinality(${formatDtype(d.inner)})`;
    case "simpleAggregateFunction": return `SimpleAggregateFunction(${d.fn}, ${formatDtype(d.inner)})`;
    case "array": return `Array(${formatDtype(d.item)})`;
    case "map": return `Map(${formatDtype(d.key)}, ${formatDtype(d.value)})`;
    case "tuple":
      return `Tuple(${d.elements.map((el) => (el.name ? `${formatTupleMemberName(el.name)} ${formatDtype(el.dtype)}` : formatDtype(el.dtype))).join(", ")})`;
    case "opaque": return d.text;
  }
}

// ---- Arrow schema -> ClickHouse ChDtype reconciliation ----------------------

/* eslint-disable @typescript-eslint/no-explicit-any */
interface FlField {
  readonly name: string;
  readonly type: any;
  readonly nullable: boolean;
  readonly metadata?: Map<string, string> | null;
}

interface FlBatch {
  readonly length: number;
  readonly nullCount: number;
  readonly validity?: Uint8Array;
  readonly values?: any;
  readonly offsets?: Int32Array | BigInt64Array;
  readonly children?: readonly FlBatch[];
  readonly dictionary?: { readonly type: any; readonly length: number; readonly data: readonly FlBatch[] };
}

interface ResolvedType {
  readonly dtype: ChDtype;
  readonly typeText: string;
  readonly matchedExpected: boolean;
}

/**
 * Reconcile an Arrow field against an optional expected ClickHouse `ChDtype`.
 * Preserves ClickHouse-only distinctions erased by Arrow (Enum, DateTime, IPv4/IPv6, UUID,
 * Int128..UInt256, Date/Date32, DateTime64 precision, LowCardinality, SimpleAggregateFunction)
 * ONLY when the Arrow wire type is compatible with the expected type, so genuine schema drift is never masked.
 */
function resolveField(field: FlField, expected?: ChDtype): ResolvedType {
  const arrowType = field.type;
  const metaHint = !expected && field.metadata?.get("chdf:type");
  const hint = expected ?? (metaHint ? parseDtype(metaHint) : undefined);

  if (hint?.kind === "simpleAggregateFunction") {
    const inner = resolveField(field, hint.inner);
    if (inner.matchedExpected) {
      const dtype: ChDtype = { kind: "simpleAggregateFunction", fn: hint.fn, inner: inner.dtype };
      return { dtype, typeText: `SimpleAggregateFunction(${hint.fn}, ${inner.typeText})`, matchedExpected: true };
    }
    return inner;
  }

  if (arrowType.typeId === Type.Dictionary) {
    const innerExp = hint?.kind === "lowCardinality" ? hint.inner : hint;
    const inner = resolveNonDict(arrowType.dictionary, field.nullable, innerExp);
    const dtype: ChDtype = { kind: "lowCardinality", inner: inner.dtype };
    return { dtype, typeText: `LowCardinality(${inner.typeText})`, matchedExpected: inner.matchedExpected };
  }

  if (hint?.kind === "lowCardinality") {
    const inner = resolveNonDict(arrowType, field.nullable, hint.inner);
    if (inner.matchedExpected) {
      const dtype: ChDtype = { kind: "lowCardinality", inner: inner.dtype };
      return { dtype, typeText: `LowCardinality(${inner.typeText})`, matchedExpected: true };
    }
    return inner;
  }

  return resolveNonDict(arrowType, field.nullable, hint);
}

function resolveNonDict(arrowType: any, nullable: boolean, expected?: ChDtype): ResolvedType {
  const expBase = expected?.kind === "nullable" ? expected.inner : expected;
  const base = resolveBase(arrowType, expBase);
  if (nullable) {
    const dtype: ChDtype = { kind: "nullable", inner: base.dtype };
    return { dtype, typeText: `Nullable(${base.typeText})`, matchedExpected: base.matchedExpected && expected?.kind === "nullable" };
  }
  return { dtype: base.dtype, typeText: base.typeText, matchedExpected: base.matchedExpected && expected?.kind !== "nullable" };
}

function resolveBase(arrowType: any, expBase?: ChDtype): ResolvedType {
  const tid = arrowType.typeId as number;
  switch (tid) {
    case Type.Bool:
      return { dtype: { kind: "bool" }, typeText: "Bool", matchedExpected: expBase?.kind === "bool" };

    case Type.Int: {
      const bits = arrowType.bitWidth as 8 | 16 | 32 | 64;
      const signed = Boolean(arrowType.signed);
      if (bits === 8 && signed && expBase?.kind === "enum" && expBase.bits === 8) {
        return { dtype: expBase, typeText: formatDtype(expBase), matchedExpected: true };
      }
      if (bits === 16 && signed && expBase?.kind === "enum" && expBase.bits === 16) {
        return { dtype: expBase, typeText: formatDtype(expBase), matchedExpected: true };
      }
      if (bits === 16 && !signed && expBase?.kind === "date" && !expBase.wide) {
        return { dtype: expBase, typeText: "Date", matchedExpected: true };
      }
      if (bits === 32 && !signed && expBase?.kind === "datetime") {
        return { dtype: expBase, typeText: formatDtype(expBase), matchedExpected: true };
      }
      if (bits === 32 && !signed && expBase?.kind === "ipv4") {
        return { dtype: expBase, typeText: "IPv4", matchedExpected: true };
      }
      const dtype: ChDtype = { kind: "int", bits, signed };
      return {
        dtype,
        typeText: `${signed ? "Int" : "UInt"}${bits}`,
        matchedExpected: expBase?.kind === "int" && expBase.bits === bits && expBase.signed === signed,
      };
    }

    case Type.Float: {
      const bits = arrowType.precision === Precision.SINGLE ? 32 : 64;
      const dtype: ChDtype = { kind: "float", bits };
      return { dtype, typeText: `Float${bits}`, matchedExpected: expBase?.kind === "float" && expBase.bits === bits };
    }

    case Type.Decimal: {
      const precision = Number(arrowType.precision);
      const scale = Number(arrowType.scale);
      const dtype: ChDtype = { kind: "decimal", precision, scale };
      return {
        dtype,
        typeText: `Decimal(${precision}, ${scale})`,
        matchedExpected: expBase?.kind === "decimal" && expBase.precision === precision && expBase.scale === scale,
      };
    }

    case Type.Date: {
      if (expBase?.kind === "date") {
        return { dtype: expBase, typeText: expBase.wide ? "Date32" : "Date", matchedExpected: true };
      }
      return { dtype: { kind: "date", wide: false }, typeText: "Date", matchedExpected: false };
    }

    case Type.Timestamp: {
      const unit = Number(arrowType.unit);
      const arrowPrec = (unit * 3) as DateTimePrecision;
      const arrowTz = (arrowType.timezone as string | null) || undefined;
      if (expBase?.kind === "datetime64" && expBase.precision <= arrowPrec && Math.ceil(expBase.precision / 3) * 3 === arrowPrec) {
        const tz = expBase.timezone ?? arrowTz;
        const dtype: ChDtype = tz ? { kind: "datetime64", precision: expBase.precision, timezone: tz } : { kind: "datetime64", precision: expBase.precision };
        return { dtype, typeText: formatDtype(dtype), matchedExpected: true };
      }
      const dtype: ChDtype = arrowTz ? { kind: "datetime64", precision: arrowPrec, timezone: arrowTz } : { kind: "datetime64", precision: arrowPrec };
      return { dtype, typeText: formatDtype(dtype), matchedExpected: false };
    }

    case Type.Utf8:
    case Type.LargeUtf8:
    case Type.Binary:
    case Type.LargeBinary: {
      if (expBase?.kind === "uuid") {
        return { dtype: expBase, typeText: "UUID", matchedExpected: true };
      }
      if (expBase?.kind === "opaque") {
        return { dtype: { kind: "string" }, typeText: "String", matchedExpected: false };
      }
      return { dtype: { kind: "string" }, typeText: "String", matchedExpected: expBase?.kind === "string" && expBase.fixed === undefined };
    }

    case Type.FixedSizeBinary: {
      const stride = Number(arrowType.stride);
      if (stride === 16) {
        if (expBase?.kind === "uuid") return { dtype: expBase, typeText: "UUID", matchedExpected: true };
        if (expBase?.kind === "ipv6") return { dtype: expBase, typeText: "IPv6", matchedExpected: true };
        if (expBase?.kind === "int" && expBase.bits === 128) {
          return { dtype: expBase, typeText: formatDtype(expBase), matchedExpected: true };
        }
      } else if (stride === 32 && expBase?.kind === "int" && expBase.bits === 256) {
        return { dtype: expBase, typeText: formatDtype(expBase), matchedExpected: true };
      }
      const dtype: ChDtype = { kind: "string", fixed: stride };
      return { dtype, typeText: `FixedString(${stride})`, matchedExpected: expBase?.kind === "string" && expBase.fixed === stride };
    }

    case Type.List:
    case Type.LargeList: {
      const itemField = arrowType.children[0] as FlField;
      const item = resolveField(itemField, expBase?.kind === "array" ? expBase.item : undefined);
      const dtype: ChDtype = { kind: "array", item: item.dtype };
      return { dtype, typeText: `Array(${item.typeText})`, matchedExpected: expBase?.kind === "array" && item.matchedExpected };
    }

    case Type.Map: {
      const entries = arrowType.children[0] as FlField;
      const [keyField, valField] = entries.type.children as [FlField, FlField];
      const key = resolveField(keyField, expBase?.kind === "map" ? expBase.key : undefined);
      const val = resolveField(valField, expBase?.kind === "map" ? expBase.value : undefined);
      const dtype: ChDtype = { kind: "map", key: key.dtype, value: val.dtype };
      return { dtype, typeText: `Map(${key.typeText}, ${val.typeText})`, matchedExpected: expBase?.kind === "map" && key.matchedExpected && val.matchedExpected };
    }

    case Type.Struct: {
      const fields = arrowType.children as readonly FlField[];
      const expElems = expBase?.kind === "tuple" && expBase.elements.length === fields.length ? expBase.elements : undefined;
      const positional = !expElems && fields.every((f, i) => f.name === String(i + 1));
      const elements = fields.map((f, i) => {
        const res = resolveField(f, expElems?.[i]?.dtype);
        const name = expElems ? expElems[i]!.name : positional ? undefined : f.name;
        return name !== undefined ? { name, dtype: res.dtype, matched: res.matchedExpected } : { dtype: res.dtype, matched: res.matchedExpected };
      });
      const dtype: ChDtype = { kind: "tuple", elements: elements.map((e) => (e.name !== undefined ? { name: e.name, dtype: e.dtype } : { dtype: e.dtype })) };
      return { dtype, typeText: formatDtype(dtype), matchedExpected: Boolean(expElems) && elements.every((e) => e.matched) };
    }

    case Type.Null:
      return { dtype: { kind: "opaque", text: "Nothing" }, typeText: "Nothing", matchedExpected: false };

    default:
      return { dtype: { kind: "opaque", text: `Arrow(${tid})` }, typeText: `Arrow(${tid})`, matchedExpected: false };
  }
}

// ---- Batch merging utilities (zero-copy for 1 batch, exact for N batches) ---

/** Concatenate bit-packed LSB-first bitmaps across batches with arbitrary bit lengths. */
function concatBitmaps(
  batches: readonly FlBatch[],
  totalLen: number,
  getBits: (b: FlBatch) => Uint8Array | undefined,
  defaultBit: 0 | 1,
): Uint8Array {
  const out = new Uint8Array((totalLen + 7) >> 3);
  let bitPos = 0;
  for (const b of batches) {
    const n = b.length;
    if (n === 0) continue;
    const src = getBits(b);
    if (!src || src.byteLength === 0) {
      if (defaultBit === 1) {
        for (let i = 0; i < n; i++) {
          const p = bitPos + i;
          out[p >> 3]! |= 1 << (p & 7);
        }
      }
    } else if ((bitPos & 7) === 0 && (n & 7) === 0) {
      out.set(src.subarray(0, n >> 3), bitPos >> 3);
    } else {
      for (let i = 0; i < n; i++) {
        if (((src[i >> 3]! >> (i & 7)) & 1) === 1) {
          const p = bitPos + i;
          out[p >> 3]! |= 1 << (p & 7);
        }
      }
    }
    bitPos += n;
  }
  return out;
}

type NumericTypedArray =
  | Int8Array
  | Int16Array
  | Int32Array
  | Uint8Array
  | Uint16Array
  | Uint32Array
  | BigInt64Array
  | BigUint64Array
  | Float32Array
  | Float64Array;

function concatTyped<T extends NumericTypedArray>(
  batches: readonly FlBatch[],
  totalLen: number,
  Ctor: { new (len: number): T },
  stride = 1,
): T {
  if (batches.length === 1 && batches[0]!.values instanceof Ctor && batches[0]!.values.length >= totalLen * stride) {
    const v = batches[0]!.values as T;
    return v.length === totalLen * stride ? v : (v.subarray(0, totalLen * stride) as T);
  }
  const out = new Ctor(totalLen * stride);
  let off = 0;
  for (const b of batches) {
    const count = b.length * stride;
    if (count === 0) continue;
    const v = b.values as T;
    (out as unknown as { set(arr: T, offset: number): void }).set(v.subarray(0, count) as T, off);
    off += count;
  }
  return out;
}

function toBigUint64View(raw: Uint8Array, totalLimbs: number): BigUint64Array {
  if (totalLimbs === 0) return new BigUint64Array(0);
  const byteLen = totalLimbs * 8;
  if ((raw.byteOffset & 7) === 0 && raw.byteLength >= byteLen) {
    return new BigUint64Array(raw.buffer, raw.byteOffset, totalLimbs);
  }
  const copy = new Uint8Array(byteLen);
  copy.set(raw.subarray(0, byteLen));
  return new BigUint64Array(copy.buffer);
}

// ---- Arrow Column/Batch[] -> chdf ColumnInit --------------------------------

interface DecodedArrowColumn {
  readonly storage: ColumnStorage;
  readonly validity?: Uint8Array;
  readonly nullCount: number;
  readonly readValue: (row: number) => unknown;
  readonly extraBuffers?: readonly ArrayBuffer[];
}

function mergeValidity(batches: readonly FlBatch[], totalLen: number): { validity?: Uint8Array; nullCount: number } {
  let nullCount = 0;
  for (const b of batches) nullCount += b.nullCount;
  if (nullCount === 0 || totalLen === 0) return { nullCount: 0 };
  if (batches.length === 1 && batches[0]!.validity && batches[0]!.validity.byteLength > 0) {
    return { validity: batches[0]!.validity, nullCount };
  }
  return {
    validity: concatBitmaps(batches, totalLen, (b) => (b.nullCount > 0 ? b.validity : undefined), 1),
    nullCount,
  };
}

function decodeArrowBatches(
  arrowType: any,
  batches: readonly FlBatch[],
  totalLen: number,
  dtype: ChDtype,
): DecodedArrowColumn {
  const { validity, nullCount } = mergeValidity(batches, totalLen);
  const base = unwrapDtype(dtype);
  const tid = arrowType.typeId as number;

  // Dictionary (LowCardinality)
  if (tid === Type.Dictionary) {
    const idxType = arrowType.indices;
    const idxBits = idxType.bitWidth as 8 | 16 | 32;
    const idxCtor = idxBits === 8 ? Int8Array : idxBits === 16 ? Int16Array : Int32Array;
    if (batches.length === 0 || totalLen === 0) {
      const emptyDict = decodeArrowBatches(arrowType.dictionary, [], 0, base);
      return {
        storage: { kind: "dictionary", codes: new idxCtor(0), dictionary: emptyDict.storage },
        nullCount: 0,
        readValue: () => null,
      };
    }

    // ClickHouse sends delta dictionaries: the last batch's dictionary holds all entries in order.
    // If a producer sends independent replacement dictionaries, merge them and offset each batch's codes.
    const lastDict = batches[batches.length - 1]!.dictionary!;
    const isDeltaOrShared = batches.every((b) => b.dictionary && b.dictionary.data[0] === lastDict.data[0]);

    let codes: Int8Array | Int16Array | Int32Array;
    let dictBatches: readonly FlBatch[];
    let dictLen: number;

    if (isDeltaOrShared) {
      codes = idxBits === 8 ? concatTyped(batches, totalLen, Int8Array) : idxBits === 16 ? concatTyped(batches, totalLen, Int16Array) : concatTyped(batches, totalLen, Int32Array);
      dictBatches = lastDict.data;
      dictLen = lastDict.length;
    } else {
      const allDictBatches: FlBatch[] = [];
      const wideCodes = new Int32Array(totalLen);
      let rowOff = 0;
      let dictOff = 0;
      for (const b of batches) {
        const d = b.dictionary!;
        const src = b.values as Int8Array | Int16Array | Int32Array;
        for (let i = 0; i < b.length; i++) wideCodes[rowOff + i] = src[i]! + dictOff;
        for (const db of d.data) allDictBatches.push(db);
        rowOff += b.length;
        dictOff += d.length;
      }
      codes = wideCodes;
      dictBatches = allDictBatches;
      dictLen = dictOff;
    }

    const dictDec = decodeArrowBatches(arrowType.dictionary, dictBatches, dictLen, base);
    const extra = new Set<ArrayBuffer>();
    if (dictDec.validity) extra.add(dictDec.validity.buffer as ArrayBuffer);
    if (dictDec.extraBuffers) for (const buf of dictDec.extraBuffers) extra.add(buf);

    return {
      storage: { kind: "dictionary", codes, dictionary: dictDec.storage },
      ...(validity ? { validity } : {}),
      nullCount,
      ...(extra.size ? { extraBuffers: [...extra] } : {}),
      readValue: (row) => {
        const code = codes[row]!;
        if (dictDec.validity && !isValidBit(dictDec.validity, code)) return null;
        return dictDec.readValue(code);
      },
    };
  }

  // Bool
  if (tid === Type.Bool) {
    const bits =
      batches.length === 1 && batches[0]!.values instanceof Uint8Array
        ? (batches[0]!.values as Uint8Array)
        : concatBitmaps(batches, totalLen, (b) => b.values as Uint8Array | undefined, 0);
    return {
      storage: { kind: "bool", bits },
      ...(validity ? { validity } : {}),
      nullCount,
      readValue: (r) => ((bits[r >> 3]! >> (r & 7)) & 1) === 1,
    };
  }

  // Int (also carries Enum8/16, DateTime, IPv4, Date-as-UInt16)
  if (tid === Type.Int) {
    const bits = arrowType.bitWidth as 8 | 16 | 32 | 64;
    const signed = Boolean(arrowType.signed);
    let storage: ColumnStorage;
    let rawRead: (r: number) => number | bigint;
    if (bits === 8 && signed) {
      const v = concatTyped(batches, totalLen, Int8Array);
      storage = { kind: "int8", values: v };
      rawRead = (r) => v[r]!;
    } else if (bits === 8 && !signed) {
      const v = concatTyped(batches, totalLen, Uint8Array);
      storage = { kind: "uint8", values: v };
      rawRead = (r) => v[r]!;
    } else if (bits === 16 && signed) {
      const v = concatTyped(batches, totalLen, Int16Array);
      storage = { kind: "int16", values: v };
      rawRead = (r) => v[r]!;
    } else if (bits === 16 && !signed) {
      const v = concatTyped(batches, totalLen, Uint16Array);
      storage = { kind: "uint16", values: v };
      rawRead = (r) => v[r]!;
    } else if (bits === 32 && signed) {
      const v = concatTyped(batches, totalLen, Int32Array);
      storage = { kind: "int32", values: v };
      rawRead = (r) => v[r]!;
    } else if (bits === 32 && !signed) {
      const v = concatTyped(batches, totalLen, Uint32Array);
      storage = { kind: "uint32", values: v };
      rawRead = (r) => v[r]!;
    } else if (bits === 64 && signed) {
      const v = concatTyped(batches, totalLen, BigInt64Array);
      storage = { kind: "int64", values: v };
      rawRead = (r) => v[r]!;
    } else {
      const v = concatTyped(batches, totalLen, BigUint64Array);
      storage = { kind: "uint64", values: v };
      rawRead = (r) => v[r]!;
    }

    let readValue: (r: number) => unknown = rawRead;
    if (base.kind === "enum") {
      const codeToLabel = new Map<number, string>(base.members.map(([l, c]) => [c, l]));
      readValue = (r) => {
        const code = rawRead(r) as number;
        return codeToLabel.get(code) ?? String(code);
      };
    } else if (base.kind === "ipv4") {
      readValue = (r) => formatIpv4(rawRead(r) as number);
    } else if (base.kind === "datetime") {
      const tz = base.timezone;
      readValue = (r) => new InstantValueImpl(BigInt(rawRead(r)), 0, tz);
    } else if (base.kind === "date") {
      readValue = (r) => new DateValueImpl(Number(rawRead(r)));
    }
    return { storage, ...(validity ? { validity } : {}), nullCount, readValue };
  }

  // Float
  if (tid === Type.Float) {
    if (arrowType.precision === Precision.SINGLE) {
      const v = concatTyped(batches, totalLen, Float32Array);
      return { storage: { kind: "float32", values: v }, ...(validity ? { validity } : {}), nullCount, readValue: (r) => v[r]! };
    }
    const v = concatTyped(batches, totalLen, Float64Array);
    return { storage: { kind: "float64", values: v }, ...(validity ? { validity } : {}), nullCount, readValue: (r) => v[r]! };
  }

  // Decimal
  if (tid === Type.Decimal) {
    const scale = Number(arrowType.scale);
    const bitWidth = Number(arrowType.bitWidth);
    if (bitWidth === 32) {
      const v = concatTyped(batches, totalLen, Int32Array);
      return { storage: { kind: "int32", values: v }, ...(validity ? { validity } : {}), nullCount, readValue: (r) => new DecimalValueImpl(BigInt(v[r]!), scale) };
    }
    if (bitWidth === 64) {
      const v = concatTyped(batches, totalLen, BigInt64Array);
      return { storage: { kind: "int64", values: v }, ...(validity ? { validity } : {}), nullCount, readValue: (r) => new DecimalValueImpl(v[r]!, scale) };
    }
    const limbsPerValue = (bitWidth === 256 ? 4 : 2) as 2 | 4;
    const limbs = concatTyped(batches, totalLen, BigUint64Array, limbsPerValue);
    return {
      storage: { kind: "wide", limbs, limbsPerValue, signed: true },
      ...(validity ? { validity } : {}),
      nullCount,
      readValue: (r) => new DecimalValueImpl(readWide(limbs, r, limbsPerValue, true), scale),
    };
  }

  // Date
  if (tid === Type.Date) {
    if (arrowType.unit === DateUnit.DAY) {
      const v = concatTyped(batches, totalLen, Int32Array);
      return { storage: { kind: "int32", values: v }, ...(validity ? { validity } : {}), nullCount, readValue: (r) => new DateValueImpl(v[r]!) };
    }
    const v = concatTyped(batches, totalLen, BigInt64Array);
    return { storage: { kind: "int64", values: v }, ...(validity ? { validity } : {}), nullCount, readValue: (r) => new DateValueImpl(Number(v[r]! / 86_400_000n)) };
  }

  // Timestamp (DateTime64) — always read raw BigInt64Array ticks directly (L5).
  if (tid === Type.Timestamp) {
    const raw = concatTyped(batches, totalLen, BigInt64Array);
    const arrowPrec = (Number(arrowType.unit) * 3) as DateTimePrecision;
    const precision: DateTimePrecision = base.kind === "datetime64" ? base.precision : arrowPrec;
    const tz = base.kind === "datetime64" ? base.timezone : (arrowType.timezone as string | null) || undefined;
    let ticks = raw;
    if (precision < arrowPrec) {
      const div = 10n ** BigInt(arrowPrec - precision);
      const scaled = new BigInt64Array(totalLen);
      for (let i = 0; i < totalLen; i++) scaled[i] = raw[i]! / div;
      ticks = scaled;
    }
    return {
      storage: { kind: "int64", values: ticks },
      ...(validity ? { validity } : {}),
      nullCount,
      readValue: (r) => new InstantValueImpl(ticks[r]!, precision, tz),
    };
  }

  // Utf8 / LargeUtf8 / Binary / LargeBinary — batched UTF-8 decode via stringsFromOffsets (§9.3).
  if (tid === Type.Utf8 || tid === Type.LargeUtf8 || tid === Type.Binary || tid === Type.LargeBinary) {
    let offsets: Int32Array | BigInt64Array;
    let rawBytes: Uint8Array;
    if (batches.length === 0 || totalLen === 0) {
      offsets = new Int32Array(1);
      rawBytes = new Uint8Array(0);
    } else if (batches.length === 1 && Number(batches[0]!.offsets![0]!) === 0) {
      offsets = batches[0]!.offsets!;
      rawBytes = batches[0]!.values as Uint8Array;
    } else {
      let totalBytes = 0;
      for (const b of batches) {
        if (b.length === 0) continue;
        totalBytes += Number(b.offsets![b.length]!) - Number(b.offsets![0]!);
      }
      const useBig = totalBytes > 0x7fffffff;
      const mergedOff = useBig ? new BigInt64Array(totalLen + 1) : new Int32Array(totalLen + 1);
      const mergedBytes = new Uint8Array(totalBytes);
      let rowPos = 0;
      let bytePos = 0;
      for (const b of batches) {
        if (b.length === 0) continue;
        const srcOff = b.offsets!;
        const baseOff = Number(srcOff[0]!);
        const endOff = Number(srcOff[b.length]!);
        const srcBytes = b.values as Uint8Array;
        mergedBytes.set(srcBytes.subarray(baseOff, endOff), bytePos);
        for (let i = 1; i <= b.length; i++) {
          const pos = bytePos + (Number(srcOff[i]!) - baseOff);
          if (useBig) (mergedOff as BigInt64Array)[rowPos + i] = BigInt(pos);
          else (mergedOff as Int32Array)[rowPos + i] = pos;
        }
        rowPos += b.length;
        bytePos += endOff - baseOff;
      }
      offsets = mergedOff;
      rawBytes = mergedBytes;
    }

    let cached: string[] | undefined;
    return {
      storage: { kind: "utf8", offsets, bytes: rawBytes },
      ...(validity ? { validity } : {}),
      nullCount,
      readValue: (row) => {
        if (cached) return cached[row]!;
        if (totalLen <= 16) return decodeUtf8Slice(rawBytes, Number(offsets[row]!), Number(offsets[row + 1]!));
        cached = stringsFromOffsets(rawBytes, offsets, totalLen);
        return cached[row]!;
      },
    };
  }

  // FixedSizeBinary (FixedString, UUID, IPv6, Int128/UInt128/Int256/UInt256)
  if (tid === Type.FixedSizeBinary) {
    const stride = Number(arrowType.stride);
    const raw = concatTyped(batches, totalLen, Uint8Array, stride);
    if (base.kind === "int" && (base.bits === 128 || base.bits === 256)) {
      const limbsPerValue = (base.bits === 128 ? 2 : 4) as 2 | 4;
      const signed = base.signed;
      const limbs = toBigUint64View(raw, totalLen * limbsPerValue);
      return {
        storage: { kind: "wide", limbs, limbsPerValue, signed },
        ...(validity ? { validity } : {}),
        nullCount,
        readValue: (r) => readWide(limbs, r, limbsPerValue, signed),
      };
    }
    if (base.kind === "uuid" && stride === 16) {
      const limbs = toBigUint64View(raw, totalLen * 2);
      const extra = raw.buffer !== limbs.buffer ? [raw.buffer as ArrayBuffer] : undefined;
      return {
        storage: { kind: "wide", limbs, limbsPerValue: 2, signed: false },
        ...(validity ? { validity } : {}),
        nullCount,
        ...(extra ? { extraBuffers: extra } : {}),
        readValue: (r) => formatUuidBigEndian(raw, r * 16),
      };
    }
    if (base.kind === "ipv6" && stride === 16) {
      const limbs = toBigUint64View(raw, totalLen * 2);
      const extra = raw.buffer !== limbs.buffer ? [raw.buffer as ArrayBuffer] : undefined;
      return {
        storage: { kind: "wide", limbs, limbsPerValue: 2, signed: false },
        ...(validity ? { validity } : {}),
        nullCount,
        ...(extra ? { extraBuffers: extra } : {}),
        readValue: (r) => formatIpv6Bytes(raw, r * 16),
      };
    }
    // FixedString(stride)
    const offsets = new Int32Array(totalLen + 1);
    for (let i = 1; i <= totalLen; i++) offsets[i] = i * stride;
    let cached: string[] | undefined;
    return {
      storage: { kind: "utf8", offsets, bytes: raw },
      ...(validity ? { validity } : {}),
      nullCount,
      readValue: (row) => {
        if (cached) return cached[row]!;
        if (totalLen <= 16) return decodeUtf8Slice(raw, offsets[row]!, offsets[row + 1]!);
        cached = stringsFromOffsets(raw, offsets, totalLen);
        return cached[row]!;
      },
    };
  }

  // List / LargeList (Array)
  if (tid === Type.List || tid === Type.LargeList) {
    const itemField = arrowType.children[0] as FlField;
    const itemDtype = base.kind === "array" ? base.item : resolveField(itemField).dtype;
    const childBatches: FlBatch[] = [];
    const mergedOffsets = new Int32Array(totalLen + 1);
    let rowPos = 0;
    let elemPos = 0;
    for (const b of batches) {
      if (b.length === 0) continue;
      const srcOff = b.offsets!;
      const startOff = Number(srcOff[0]!);
      const child = b.children![0]!;
      childBatches.push(child);
      for (let i = 1; i <= b.length; i++) {
        mergedOffsets[rowPos + i] = elemPos + (Number(srcOff[i]!) - startOff);
      }
      rowPos += b.length;
      elemPos += child.length;
    }
    const childDec = decodeArrowBatches(itemField.type, childBatches, elemPos, itemDtype);
    const extra = new Set<ArrayBuffer>([mergedOffsets.buffer as ArrayBuffer]);
    buffersOfStorage(childDec.storage, extra);
    if (childDec.validity) extra.add(childDec.validity.buffer as ArrayBuffer);
    if (childDec.extraBuffers) for (const buf of childDec.extraBuffers) extra.add(buf);

    return {
      storage: { kind: "nested" },
      ...(validity ? { validity } : {}),
      nullCount,
      extraBuffers: [...extra],
      readValue: (row) => {
        const start = mergedOffsets[row]!;
        const stop = mergedOffsets[row + 1]!;
        const arr = new Array<unknown>(stop - start);
        for (let i = start; i < stop; i++) {
          arr[i - start] = childDec.validity && !isValidBit(childDec.validity, i) ? null : childDec.readValue(i);
        }
        return Object.freeze(arr);
      },
    };
  }

  // Map
  if (tid === Type.Map) {
    const entriesField = arrowType.children[0] as FlField;
    const [keyField, valField] = entriesField.type.children as [FlField, FlField];
    const keyDtype = base.kind === "map" ? base.key : resolveField(keyField).dtype;
    const valDtype = base.kind === "map" ? base.value : resolveField(valField).dtype;
    const keyBatches: FlBatch[] = [];
    const valBatches: FlBatch[] = [];
    const mergedOffsets = new Int32Array(totalLen + 1);
    let rowPos = 0;
    let entryPos = 0;
    for (const b of batches) {
      if (b.length === 0) continue;
      const srcOff = b.offsets!;
      const startOff = Number(srcOff[0]!);
      const entriesBatch = b.children![0]!;
      keyBatches.push(entriesBatch.children![0]!);
      valBatches.push(entriesBatch.children![1]!);
      for (let i = 1; i <= b.length; i++) {
        mergedOffsets[rowPos + i] = entryPos + (Number(srcOff[i]!) - startOff);
      }
      rowPos += b.length;
      entryPos += entriesBatch.length;
    }
    const keyDec = decodeArrowBatches(keyField.type, keyBatches, entryPos, keyDtype);
    const valDec = decodeArrowBatches(valField.type, valBatches, entryPos, valDtype);
    const extra = new Set<ArrayBuffer>([mergedOffsets.buffer as ArrayBuffer]);
    for (const dec of [keyDec, valDec]) {
      buffersOfStorage(dec.storage, extra);
      if (dec.validity) extra.add(dec.validity.buffer as ArrayBuffer);
      if (dec.extraBuffers) for (const buf of dec.extraBuffers) extra.add(buf);
    }

    return {
      storage: { kind: "nested" },
      ...(validity ? { validity } : {}),
      nullCount,
      extraBuffers: [...extra],
      readValue: (row) => {
        const start = mergedOffsets[row]!;
        const stop = mergedOffsets[row + 1]!;
        const map = new Map<unknown, unknown>();
        for (let i = start; i < stop; i++) {
          const k = keyDec.validity && !isValidBit(keyDec.validity, i) ? null : keyDec.readValue(i);
          const v = valDec.validity && !isValidBit(valDec.validity, i) ? null : valDec.readValue(i);
          map.set(k, v);
        }
        return map;
      },
    };
  }

  // Struct (Tuple)
  if (tid === Type.Struct) {
    const fields = arrowType.children as readonly FlField[];
    const childDecs = fields.map((f, idx) => {
      const elDtype = base.kind === "tuple" && base.elements[idx] ? base.elements[idx]!.dtype : resolveField(f).dtype;
      const childBatches = batches.map((b) => b.children![idx]!);
      return decodeArrowBatches(f.type, childBatches, totalLen, elDtype);
    });
    const extra = new Set<ArrayBuffer>();
    for (const dec of childDecs) {
      buffersOfStorage(dec.storage, extra);
      if (dec.validity) extra.add(dec.validity.buffer as ArrayBuffer);
      if (dec.extraBuffers) for (const buf of dec.extraBuffers) extra.add(buf);
    }
    return {
      storage: { kind: "nested" },
      ...(validity ? { validity } : {}),
      nullCount,
      ...(extra.size ? { extraBuffers: [...extra] } : {}),
      readValue: (row) =>
        Object.freeze(childDecs.map((c) => (c.validity && !isValidBit(c.validity, row) ? null : c.readValue(row)))),
    };
  }

  // Null / Nothing
  if (tid === Type.Null) {
    const nullBits = totalLen > 0 ? new Uint8Array((totalLen + 7) >> 3) : undefined;
    return {
      storage: { kind: "uint8", values: new Uint8Array(totalLen) },
      ...(nullBits ? { validity: nullBits } : {}),
      nullCount: totalLen,
      readValue: () => null,
    };
  }

  fail("E-CAPABILITY", `Unsupported Arrow data type id ${tid}.`);
}

function hasArrowMagicAt(bytes: Uint8Array, off: number): boolean {
  return (
    off >= 0 &&
    off + 6 <= bytes.byteLength &&
    bytes[off] === 0x41 &&
    bytes[off + 1] === 0x52 &&
    bytes[off + 2] === 0x52 &&
    bytes[off + 3] === 0x4f &&
    bytes[off + 4] === 0x57 &&
    bytes[off + 5] === 0x31
  );
}

/** Return `null` when the payload is a framed Arrow IPC File (`ARROW1` header + valid footer + trailing `ARROW1`), else an error message. */
function checkArrowFileFraming(bytes: Uint8Array): string | null {
  if (!hasArrowMagicAt(bytes, 0)) return "Arrow IPC file is missing leading ARROW1 magic header.";
  if (bytes.byteLength < 18 || !hasArrowMagicAt(bytes, bytes.byteLength - 6)) {
    return "Arrow IPC file truncated: missing trailing ARROW1 footer magic.";
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLen = view.getInt32(bytes.byteLength - 10, true);
  if (footerLen <= 0 || 8 + footerLen + 10 > bytes.byteLength) {
    return "Arrow IPC file has invalid footer length.";
  }
  return null;
}

function decodeArrowIpc(
  bytes: Uint8Array,
  meta: ResultMeta,
  expected: readonly ResultColumn[] | undefined,
  label: string,
): Table {
  ensureLz4();

  let flTable: ReturnType<typeof tableFromIPC>;
  try {
    flTable = tableFromIPC(bytes, { useBigInt: true, useDecimalInt: true, useDate: false });
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/compression|codec|zstd/i.test(msg)) {
      fail("E-CAPABILITY", `${label} decompression failed: ${msg}`);
    }
    fail("E-STREAM-TRUNCATED", `${label} decode failed: ${msg}`);
  }

  const expectedByName = expected ? new Map(expected.map((c) => [c.name, c])) : undefined;
  const numRows = flTable.numRows;
  const fields = flTable.schema.fields as unknown as readonly FlField[];
  const colInits: ColumnInit[] = [];
  const actualCols: ResultColumn[] = [];

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const flCol = flTable.getChildAt(i) as unknown as { readonly data: readonly FlBatch[] };
    const exp = expectedByName?.get(f.name);
    const resolved = resolveField(f, exp?.dtype);
    const decoded = decodeArrowBatches(f.type, flCol.data, numRows, resolved.dtype);
    const info: ResultColumn = { name: f.name, typeText: resolved.typeText, dtype: resolved.dtype };
    actualCols.push(info);
    colInits.push({
      info,
      length: numRows,
      nullCount: decoded.nullCount,
      storage: decoded.storage,
      ...(decoded.validity ? { validity: decoded.validity } : {}),
      readValue: decoded.readValue,
      ...(decoded.extraBuffers ? { extraBuffers: decoded.extraBuffers } : {}),
    });
  }

  const drift = computeSchemaDrift(expected, actualCols);
  const finalMeta: ResultMeta = drift ? { ...meta, schemaDrift: drift } : meta;
  return new TableImpl(numRows, colInits, finalMeta) as unknown as Table;
}

/**
 * Decode an ArrowStream IPC payload into an immutable chdf `Table` (L4, L5, §9.3, §9.4 rule 6).
 * Walks the stream framing first and throws `E-STREAM-TRUNCATED` on any missing EOS marker or partial message.
 */
export function decodeArrowStream(
  bytes: Uint8Array,
  meta: ResultMeta,
  expected?: readonly ResultColumn[],
): Table {
  const bad = checkArrowFraming(bytes);
  if (bad) fail("E-STREAM-TRUNCATED", bad);
  return decodeArrowIpc(bytes, meta, expected, "ArrowStream");
}

/** Decode an Apache Arrow IPC File (`.arrow` / `.feather`, `ARROW1` magic) into an immutable chdf `Table`. */
function decodeArrowFile(
  bytes: Uint8Array,
  meta: ResultMeta,
  expected?: readonly ResultColumn[],
): Table {
  const bad = checkArrowFileFraming(bytes);
  if (bad) fail("E-STREAM-TRUNCATED", bad);
  return decodeArrowIpc(bytes, meta, expected, "Arrow IPC file");
}

// ---- Table -> ArrowStream IPC encoder (`Table.toArrow()`) -------------------

const EMPTY_U8 = new Uint8Array(0);
let utf8Enc: TextEncoder | undefined;
const encodeUtf8 = (s: string): Uint8Array => (utf8Enc ??= new TextEncoder()).encode(s);

interface EncodedArrowCol {
  readonly type: any;
  readonly nullable: boolean;
  readonly batch: any;
}

function arrowTypeForBase(base: ChDtype, storage?: ColumnStorage): any {
  switch (base.kind) {
    case "bool": return { typeId: Type.Bool };
    case "int":
      if (base.bits <= 64) return { typeId: Type.Int, bitWidth: base.bits, signed: base.signed };
      return { typeId: Type.FixedSizeBinary, stride: base.bits / 8 };
    case "float": return { typeId: Type.Float, precision: base.bits === 32 ? Precision.SINGLE : Precision.DOUBLE };
    case "decimal": return { typeId: Type.Decimal, precision: base.precision, scale: base.scale, bitWidth: base.precision <= 38 ? 128 : 256 };
    case "string":
      if (base.fixed !== undefined) return { typeId: Type.FixedSizeBinary, stride: base.fixed };
      if (storage?.kind === "utf8" && storage.offsets instanceof BigInt64Array) return { typeId: Type.LargeUtf8 };
      return { typeId: Type.Utf8 };
    case "date": return { typeId: Type.Date, unit: DateUnit.DAY };
    case "datetime": return { typeId: Type.Int, bitWidth: 32, signed: false };
    case "datetime64": {
      const unit = base.precision === 0 ? TimeUnit.SECOND : base.precision <= 3 ? TimeUnit.MILLISECOND : base.precision <= 6 ? TimeUnit.MICROSECOND : TimeUnit.NANOSECOND;
      return { typeId: Type.Timestamp, unit, timezone: base.timezone ?? null };
    }
    case "enum": return { typeId: Type.Int, bitWidth: base.bits, signed: true };
    case "ipv4": return { typeId: Type.Int, bitWidth: 32, signed: false };
    case "uuid":
    case "ipv6":
      return { typeId: Type.FixedSizeBinary, stride: 16 };
    case "array": {
      const itemNullable = isNullableDtype(base.item);
      return {
        typeId: Type.List,
        children: [{ name: "item", type: arrowTypeForBase(unwrapDtype(base.item)), nullable: itemNullable, metadata: null }],
      };
    }
    case "map": {
      const keyType = arrowTypeForBase(unwrapDtype(base.key));
      const valNullable = isNullableDtype(base.value);
      const valType = arrowTypeForBase(unwrapDtype(base.value));
      return {
        typeId: Type.Map,
        keysSorted: false,
        children: [{
          name: "entries",
          type: {
            typeId: Type.Struct,
            children: [
              { name: "key", type: keyType, nullable: false, metadata: null },
              { name: "value", type: valType, nullable: valNullable, metadata: null },
            ],
          },
          nullable: false,
          metadata: null,
        }],
      };
    }
    case "tuple":
      return {
        typeId: Type.Struct,
        children: base.elements.map((el, i) => ({
          name: el.name ?? String(i + 1),
          type: arrowTypeForBase(unwrapDtype(el.dtype)),
          nullable: isNullableDtype(el.dtype),
          metadata: null,
        })),
      };
    case "opaque":
      return base.text === "Nothing" ? { typeId: Type.Null } : { typeId: Type.Utf8 };
    default:
      return { typeId: Type.Utf8 };
  }
}

function isNullableDtype(d: ChDtype): boolean {
  let cur = d;
  while (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") cur = cur.inner;
  return cur.kind === "nullable";
}

function encodeStorage(
  storage: ColumnStorage,
  dtype: ChDtype,
  length: number,
  nullCount: number,
  validity: Uint8Array | undefined,
  readCell?: (row: number) => unknown,
  nextDictId?: () => number,
): EncodedArrowCol {
  const nullable = isNullableDtype(dtype);
  const valBuf = nullCount > 0 && validity ? validity : EMPTY_U8;

  if (storage.kind === "dictionary") {
    let innerDtype = dtype;
    while (innerDtype.kind === "simpleAggregateFunction") innerDtype = innerDtype.inner;
    if (innerDtype.kind === "lowCardinality") innerDtype = innerDtype.inner;
    const dictLen = storageLength(storage.dictionary);
    const dictEnc = encodeStorage(storage.dictionary, innerDtype, dictLen, 0, undefined, undefined, nextDictId);
    const idxBits = storage.codes instanceof Int8Array ? 8 : storage.codes instanceof Int16Array ? 16 : 32;
    const dictId = nextDictId ? nextDictId() : 0;
    const type = {
      typeId: Type.Dictionary,
      id: dictId,
      dictionary: dictEnc.type,
      indices: { typeId: Type.Int, bitWidth: idxBits, signed: true },
      ordered: false,
    };
    return {
      type,
      nullable,
      batch: {
        type,
        length,
        nullCount,
        validity: valBuf,
        values: storage.codes,
        dictionary: { type: dictEnc.type, data: [dictEnc.batch] },
      },
    };
  }

  const base = unwrapDtype(dtype);
  const type = arrowTypeForBase(base, storage);

  // Nested types (Array, Map, Tuple) built from values.
  if (storage.kind === "nested") {
    const vals = new Array<unknown>(length);
    for (let i = 0; i < length; i++) vals[i] = readCell ? readCell(i) : null;
    return encodeFromValues(vals, dtype);
  }

  // UUID: always emit RFC-4122 big-endian FixedSizeBinary(16) regardless of RowBinary vs Arrow source.
  if (base.kind === "uuid") {
    const out = new Uint8Array(length * 16);
    for (let i = 0; i < length; i++) {
      if (validity && !isValidBit(validity, i)) continue;
      const s = readCell ? (readCell(i) as string) : "";
      if (s) writeUuidBigEndian(s, out, i * 16);
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: out } };
  }

  // Wide integers (Int128/UInt128/Int256/UInt256) and IPv6 stored as BigUint64Array limbs -> FixedSizeBinary.
  if ((base.kind === "int" && base.bits > 64) || base.kind === "ipv6") {
    const limbs = (storage as { readonly kind: "wide"; readonly limbs: BigUint64Array }).limbs;
    const raw = new Uint8Array(limbs.buffer, limbs.byteOffset, limbs.byteLength);
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: raw } };
  }

  // Decimal: emit 128-bit or 256-bit little-endian two's complement BigUint64Array.
  if (base.kind === "decimal") {
    if (storage.kind === "wide") {
      return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: storage.limbs } };
    }
    const limbs = new BigUint64Array(length * 2);
    const src = (storage as { readonly values: Int32Array | BigInt64Array }).values;
    for (let i = 0; i < length; i++) {
      const u = BigInt.asUintN(128, BigInt(src[i]!));
      limbs[i * 2] = BigInt.asUintN(64, u);
      limbs[i * 2 + 1] = u >> 64n;
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: limbs } };
  }

  // Date: Arrow Date(DAY) uses Int32Array.
  if (base.kind === "date") {
    let days: Int32Array;
    if (storage.kind === "int32") days = storage.values;
    else {
      days = new Int32Array(length);
      const src = (storage as { readonly values: Uint16Array }).values;
      for (let i = 0; i < length; i++) days[i] = src[i]!;
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: days } };
  }

  // DateTime64: scale up to Arrow Timestamp unit if precision is not a multiple of 3.
  if (base.kind === "datetime64") {
    const arrowPrec = (type.unit as number) * 3;
    const src = (storage as { readonly values: BigInt64Array }).values;
    let ticks = src;
    if (base.precision < arrowPrec) {
      const mult = 10n ** BigInt(arrowPrec - base.precision);
      const scaled = new BigInt64Array(length);
      for (let i = 0; i < length; i++) scaled[i] = src[i]! * mult;
      ticks = scaled;
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: ticks } };
  }

  // FixedString: emit FixedSizeBinary(stride) directly from flat bytes.
  if (base.kind === "string" && base.fixed !== undefined && storage.kind === "utf8") {
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: storage.bytes } };
  }

  // Plain Utf8
  if (storage.kind === "utf8") {
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, offsets: storage.offsets, values: storage.bytes } };
  }

  // Bool
  if (storage.kind === "bool") {
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: storage.bits } };
  }

  // Null / Nothing
  if (type.typeId === Type.Null) {
    return { type, nullable, batch: { type, length, nullCount: length } };
  }

  // Direct numeric / Enum / DateTime / IPv4
  const values = (storage as { readonly values: NumericTypedArray }).values;
  return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values } };
}

function storageLength(st: ColumnStorage): number {
  switch (st.kind) {
    case "utf8": return Math.max(0, st.offsets.length - 1);
    case "bool": return st.bits.length * 8;
    case "wide": return st.limbs.length / st.limbsPerValue;
    case "dictionary": return st.codes.length;
    case "nested": return 0;
    default: return st.values.length;
  }
}

/** Encode arbitrary JS values (used for nested Array / Map / Tuple columns) into an Arrow batch. */
function encodeFromValues(values: readonly unknown[], dtype: ChDtype): EncodedArrowCol {
  const n = values.length;
  const nullable = isNullableDtype(dtype);
  const base = unwrapDtype(dtype);
  let nullCount = 0;
  let validBits: Uint8Array | undefined;
  for (let i = 0; i < n; i++) {
    if (values[i] === null || values[i] === undefined) nullCount++;
  }
  if (nullCount > 0) {
    validBits = new Uint8Array((n + 7) >> 3);
    for (let i = 0; i < n; i++) {
      if (values[i] !== null && values[i] !== undefined) validBits[i >> 3]! |= 1 << (i & 7);
    }
  }
  const valBuf = validBits ?? EMPTY_U8;

  if (base.kind === "array") {
    const flat: unknown[] = [];
    const offsets = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) {
      const cell = values[i] as readonly unknown[] | null | undefined;
      if (cell) for (const item of cell) flat.push(item);
      offsets[i + 1] = flat.length;
    }
    const child = encodeFromValues(flat, base.item);
    const type = {
      typeId: Type.List,
      children: [{ name: "item", type: child.type, nullable: child.nullable, metadata: null }],
    };
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, offsets, children: [child.batch] } };
  }

  if (base.kind === "map") {
    const keys: unknown[] = [];
    const vals: unknown[] = [];
    const offsets = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) {
      const cell = values[i] as ReadonlyMap<unknown, unknown> | null | undefined;
      if (cell) {
        for (const [k, v] of cell) {
          keys.push(k);
          vals.push(v);
        }
      }
      offsets[i + 1] = keys.length;
    }
    const keyEnc = encodeFromValues(keys, base.key);
    const valEnc = encodeFromValues(vals, base.value);
    const entriesType = {
      typeId: Type.Struct,
      children: [
        { name: "key", type: keyEnc.type, nullable: false, metadata: null },
        { name: "value", type: valEnc.type, nullable: valEnc.nullable, metadata: null },
      ],
    };
    const type = {
      typeId: Type.Map,
      keysSorted: false,
      children: [{ name: "entries", type: entriesType, nullable: false, metadata: null }],
    };
    const entriesBatch = {
      type: entriesType,
      length: keys.length,
      nullCount: 0,
      validity: EMPTY_U8,
      children: [keyEnc.batch, valEnc.batch],
    };
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, offsets, children: [entriesBatch] } };
  }

  if (base.kind === "tuple") {
    const childEncs = base.elements.map((el, k) => {
      const colVals = new Array<unknown>(n);
      for (let i = 0; i < n; i++) {
        const cell = values[i] as readonly unknown[] | null | undefined;
        colVals[i] = cell ? cell[k] : null;
      }
      return encodeFromValues(colVals, el.dtype);
    });
    const type = {
      typeId: Type.Struct,
      children: base.elements.map((el, k) => ({
        name: el.name ?? String(k + 1),
        type: childEncs[k]!.type,
        nullable: childEncs[k]!.nullable,
        metadata: null,
      })),
    };
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, children: childEncs.map((c) => c.batch) } };
  }

  // Scalar values inside nested structures.
  const type = arrowTypeForBase(base);
  if (base.kind === "bool") {
    const bits = new Uint8Array((n + 7) >> 3);
    for (let i = 0; i < n; i++) if (values[i]) bits[i >> 3]! |= 1 << (i & 7);
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: bits } };
  }
  if (base.kind === "int" && base.bits <= 64) {
    const Ctor =
      base.bits === 8 ? (base.signed ? Int8Array : Uint8Array)
        : base.bits === 16 ? (base.signed ? Int16Array : Uint16Array)
          : base.bits === 32 ? (base.signed ? Int32Array : Uint32Array)
            : (base.signed ? BigInt64Array : BigUint64Array);
    const arr = new Ctor(n);
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (v != null) arr[i] = (base.bits === 64 ? BigInt(v as bigint | number) : Number(v)) as never;
    }
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "int" && base.bits > 64) {
    const limbsPerValue = base.bits === 128 ? 2 : 4;
    const limbs = new BigUint64Array(n * limbsPerValue);
    for (let i = 0; i < n; i++) {
      const v = values[i] as bigint | null | undefined;
      if (v == null) continue;
      let u = BigInt.asUintN(base.bits, v);
      for (let l = 0; l < limbsPerValue; l++) {
        limbs[i * limbsPerValue + l] = BigInt.asUintN(64, u);
        u >>= 64n;
      }
    }
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: new Uint8Array(limbs.buffer) } };
  }
  if (base.kind === "float") {
    const arr = base.bits === 32 ? new Float32Array(n) : new Float64Array(n);
    for (let i = 0; i < n; i++) if (values[i] != null) arr[i] = values[i] as number;
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "decimal") {
    const limbsPerValue = base.precision <= 38 ? 2 : 4;
    const limbs = new BigUint64Array(n * limbsPerValue);
    for (let i = 0; i < n; i++) {
      const v = values[i] as { readonly unscaled: bigint } | null | undefined;
      if (!v) continue;
      let u = BigInt.asUintN(limbsPerValue * 64, v.unscaled);
      for (let l = 0; l < limbsPerValue; l++) {
        limbs[i * limbsPerValue + l] = BigInt.asUintN(64, u);
        u >>= 64n;
      }
    }
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: limbs } };
  }
  if (base.kind === "date") {
    const arr = new Int32Array(n);
    for (let i = 0; i < n; i++) if (values[i] != null) arr[i] = (values[i] as { readonly days: number }).days;
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "datetime") {
    const arr = new Uint32Array(n);
    for (let i = 0; i < n; i++) if (values[i] != null) arr[i] = Number((values[i] as { readonly ticks: bigint }).ticks);
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "datetime64") {
    const arrowPrec = (type.unit as number) * 3;
    const mult = base.precision < arrowPrec ? 10n ** BigInt(arrowPrec - base.precision) : 1n;
    const arr = new BigInt64Array(n);
    for (let i = 0; i < n; i++) if (values[i] != null) arr[i] = (values[i] as { readonly ticks: bigint }).ticks * mult;
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "enum") {
    const labelToCode = new Map<string, number>(base.members.map(([l, c]) => [l, c]));
    const arr = base.bits === 8 ? new Int8Array(n) : new Int16Array(n);
    for (let i = 0; i < n; i++) if (values[i] != null) arr[i] = labelToCode.get(String(values[i])) ?? 0;
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "uuid") {
    const out = new Uint8Array(n * 16);
    for (let i = 0; i < n; i++) if (typeof values[i] === "string") writeUuidBigEndian(values[i] as string, out, i * 16);
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: out } };
  }
  if (base.kind === "ipv4") {
    const arr = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      if (typeof values[i] !== "string") continue;
      const p = (values[i] as string).split(".");
      arr[i] = (((Number(p[0]) & 255) << 24) | ((Number(p[1]) & 255) << 16) | ((Number(p[2]) & 255) << 8) | (Number(p[3]) & 255)) >>> 0;
    }
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "ipv6") {
    const out = new Uint8Array(n * 16);
    for (let i = 0; i < n; i++) {
      if (typeof values[i] !== "string") continue;
      const raw = values[i] as string;
      const [left, right] = raw.split("::");
      const expand = (s: string | undefined): number[] => {
        if (!s) return [];
        const groups: number[] = [];
        for (const part of s.split(":")) {
          if (part.includes(".")) {
            const q = part.split(".").map(Number);
            groups.push(((q[0]! & 255) << 8) | (q[1]! & 255), ((q[2]! & 255) << 8) | (q[3]! & 255));
          } else if (part) groups.push(parseInt(part, 16));
        }
        return groups;
      };
      const l = expand(left);
      const r = right !== undefined ? expand(right) : [];
      const pad = Math.max(0, 8 - l.length - r.length);
      const all = [...l, ...new Array<number>(pad).fill(0), ...r];
      for (let g = 0; g < 8; g++) {
        out[i * 16 + g * 2] = (all[g]! >>> 8) & 255;
        out[i * 16 + g * 2 + 1] = all[g]! & 255;
      }
    }
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: out } };
  }
  if (base.kind === "string" && base.fixed !== undefined) {
    const stride = base.fixed;
    const out = new Uint8Array(n * stride);
    for (let i = 0; i < n; i++) {
      if (values[i] == null) continue;
      const enc = encodeUtf8(String(values[i]));
      out.set(enc.subarray(0, stride), i * stride);
    }
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: out } };
  }
  // Default: Utf8 string
  const parts: Uint8Array[] = [];
  const offsets = new Int32Array(n + 1);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const b = values[i] == null ? EMPTY_U8 : encodeUtf8(String(values[i]));
    parts.push(b);
    total += b.length;
    offsets[i + 1] = total;
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const b of parts) {
    bytes.set(b, off);
    off += b.length;
  }
  return { type: { typeId: Type.Utf8 }, nullable, batch: { type: { typeId: Type.Utf8 }, length: n, nullCount, validity: valBuf, offsets, values: bytes } };
}

/** Encode a chdf `Table` into standard Arrow IPC Stream bytes (with EOS marker). */
export function encodeArrowStream(table: Table): Uint8Array {
  const numRows = table.numRows;
  let dictSeq = 0;
  const nextDictId = (): number => dictSeq++;

  const fields: any[] = [];
  const children: any[] = [];

  for (const colInfo of table.columns) {
    const col = table.col(colInfo.name as never) as unknown as Column;
    const enc = encodeStorage(
      col.storage,
      colInfo.dtype,
      numRows,
      col.nullCount,
      col.validity,
      (row) => col.get(row),
      nextDictId,
    );
    fields.push({
      name: colInfo.name,
      type: enc.type,
      nullable: enc.nullable,
      metadata: new Map([["chdf:type", colInfo.typeText]]),
    });
    children.push({
      type: enc.type,
      data: numRows > 0 ? [enc.batch] : [],
    });
  }

  const ipc = tableToIPC({ schema: { fields, metadata: null }, children } as any, { format: "stream" });
  if (!ipc) fail("E-INTERNAL", "ArrowStream encoding returned no bytes.");
  return ipc;
}

// ---- Streaming Arrow IPC batch decoder (§9.4 rule 6) ------------------------

const ARROW_EOS = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0]);

function joinParts(parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function createArrowBatchDecoder(meta: ResultMeta, expected?: readonly ResultColumn[]) {
  let buf: Uint8Array = new Uint8Array(0);
  let schemaMsg: Uint8Array | undefined;
  const dictMsgs: Uint8Array[] = [];
  let seenEos = false;
  let invalidMsg: string | undefined;

  return {
    push(chunk: Uint8Array): readonly Table[] {
      if (chunk.length === 0) return [];
      if (seenEos) {
        invalidMsg ??= "ArrowStream has trailing bytes after end-of-stream marker (§9.4 rule 6).";
        return [];
      }
      buf = buf.length ? joinParts([buf, chunk]) : chunk;
      const walk = walkArrowStream(buf);
      const out: Table[] = [];
      let consumed = 0;
      for (const m of walk.messages) {
        const slice = buf.subarray(m.at, m.next);
        if (m.kind === "schema") {
          schemaMsg = slice.slice();
        } else if (m.kind === "dictionary") {
          dictMsgs.push(slice.slice());
        } else if (m.kind === "batch" && schemaMsg) {
          const single = joinParts([schemaMsg, ...dictMsgs, slice, ARROW_EOS]);
          out.push(decodeArrowStream(single, meta, expected));
        }
        consumed = m.next;
      }
      if (walk.end === "eos") {
        seenEos = true;
        buf = new Uint8Array(0);
      } else if (walk.end === "invalid") {
        // Defer throwing until finish() so transport can detect §9.4 rule 5 exception blocks first.
        invalidMsg ??= `ArrowStream has invalid IPC framing at byte ${walk.at} (§9.4 rule 6).`;
        buf = consumed > 0 ? buf.slice(consumed) : buf;
      } else {
        buf = consumed > 0 ? buf.slice(consumed) : buf;
      }
      return out;
    },
    finish(): void {
      if (invalidMsg) fail("E-STREAM-TRUNCATED", invalidMsg);
      if (!seenEos) fail("E-STREAM-TRUNCATED", "ArrowStream truncated: missing end-of-stream marker (§9.4 rule 6).");
      if (!schemaMsg) fail("E-STREAM-TRUNCATED", "ArrowStream ended before sending a schema message (§9.4 rule 6).");
    },
  };
}

// ---- Registration with core (`src/codec.ts`) --------------------------------

export const arrowCodec: ArrowCodec = Object.freeze({
  decode: decodeArrowStream,
  decodeFile: decodeArrowFile,
  encode: encodeArrowStream,
  checkFraming: checkArrowFraming,
  supportsCompression: (kind: "lz4" | "zstd") => kind === "lz4",
  createBatchDecoder: createArrowBatchDecoder,
});

registerArrowCodec(arrowCodec);
