// Bounds-checked RowBinaryWithNamesAndTypes decoder (spec §6.3, §9.3; L5).
// Decodes all 41 ClickHouse types into lossless ColumnStorage (bit-packed validity,
// typed arrays, little-endian wide limbs, flat UTF-8 offsets+bytes, exact scalar values).
// A truncated payload throws `E-STREAM-TRUNCATED`.

import type {
  ChDtype,
  ColumnStorage,
  ResultColumn,
  ResultMeta,
  Table,
} from "../spec/contracts.ts";
import { formatIpv4, formatIpv6Bytes, formatUuidBytes, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  buffersOfStorage,
  computeSchemaDrift,
  decodeUtf8Slice,
  readWide,
  stringsFromOffsets,
  type ColumnInit,
} from "./result.ts";

export { formatIpv4, formatIpv6Bytes, formatUuidBytes, parseDtype };

/** Grow a byte buffer to at least `need` bytes. */
const growBytes = (buf: Uint8Array, need: number): Uint8Array<ArrayBuffer> => {
  let cap = buf.length || 64;
  while (cap < need) cap *= 2;
  const next = new Uint8Array(cap);
  next.set(buf);
  return next;
};

const growInt32 = (buf: Int32Array, need: number): Int32Array<ArrayBuffer> => {
  let cap = buf.length || 64;
  while (cap < need) cap *= 2;
  const next = new Int32Array(cap);
  next.set(buf);
  return next;
};

interface Reader {
  r(): void;
  z(): void;
  finish(count: number): {
    readonly storage: ColumnStorage;
    readonly validity?: Uint8Array;
    readonly nullCount: number;
    readonly readValue: (row: number) => unknown;
    readonly extraBuffers?: readonly ArrayBuffer[];
  };
}

function truncated(why: string): never {
  fail("E-STREAM-TRUNCATED", `RowBinary stream truncated: ${why}.`);
}

export interface DecodedRowBinary {
  readonly names: readonly string[];
  readonly types: readonly string[];
  readonly rows: number;
  readonly columns: readonly ColumnInit[];
}

/**
 * Decode a complete `RowBinaryWithNamesAndTypes` payload into lossless column initializers.
 * Throws `E-STREAM-TRUNCATED` on any truncated header, string, fixed value, or mid-row EOF.
 */
export function decodeRowBinaryRaw(bytes: Uint8Array): DecodedRowBinary {
  const end = bytes.length;
  let p = 0;

  const leb = (): number => {
    let value = 0;
    let scale = 1;
    for (let shift = 0; shift < 56; shift += 7) {
      if (p >= end) truncated("unexpected end while reading varint");
      const byte = bytes[p++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
    truncated("varint exceeds 56 bits");
  };

  const readHeaderString = (): string => {
    const len = leb();
    if (p + len > end) truncated("header string extends past end of payload");
    const s = decodeUtf8Slice(bytes, p, p + len);
    p += len;
    return s;
  };

  if (end === 0) truncated("empty payload (missing column count header)");
  const colCount = leb();
  const names: string[] = [];
  const types: string[] = [];
  for (let i = 0; i < colCount; i++) names.push(readHeaderString());
  for (let i = 0; i < colCount; i++) types.push(readHeaderString());

  const makeReader = (dtype: ChDtype, typeStr: string): Reader => {
    if (dtype.kind === "lowCardinality") return makeReader(dtype.inner, typeStr);

    if (dtype.kind === "nullable") {
      const inner = makeReader(dtype.inner, typeStr);
      let validBits = new Uint8Array(128);
      let n = 0;
      let nullCount = 0;
      const ensure = () => {
        const byteIdx = n >> 3;
        if (byteIdx >= validBits.length) validBits = growBytes(validBits, byteIdx + 1);
      };
      return {
        r() {
          if (p >= end) truncated(`missing null flag for ${typeStr}`);
          ensure();
          const isNull = bytes[p++]!;
          if (isNull) {
            nullCount++;
            n++;
            inner.z();
          } else {
            validBits[n >> 3]! |= 1 << (n & 7);
            n++;
            inner.r();
          }
        },
        z() {
          ensure();
          nullCount++;
          n++;
          inner.z();
        },
        finish(count: number) {
          const fin = inner.finish(count);
          const validity = nullCount > 0 ? validBits.slice(0, (count + 7) >> 3) : undefined;
          return {
            storage: fin.storage,
            ...(validity ? { validity } : {}),
            nullCount,
            readValue: fin.readValue,
            ...(fin.extraBuffers ? { extraBuffers: fin.extraBuffers } : {}),
          };
        },
      };
    }

    if (dtype.kind === "bool") {
      let bits = new Uint8Array(128);
      let n = 0;
      return {
        r() {
          if (p >= end) truncated("Bool value");
          const byteIdx = n >> 3;
          if (byteIdx >= bits.length) bits = growBytes(bits, byteIdx + 1);
          if (bytes[p++]!) bits[byteIdx]! |= 1 << (n & 7);
          n++;
        },
        z() {
          const byteIdx = n >> 3;
          if (byteIdx >= bits.length) bits = growBytes(bits, byteIdx + 1);
          n++;
        },
        finish(count: number) {
          const packed = bits.slice(0, (count + 7) >> 3);
          return {
            storage: { kind: "bool", bits: packed },
            nullCount: 0,
            readValue: (row) => ((packed[row >> 3]! >> (row & 7)) & 1) === 1,
          };
        },
      };
    }

    if (dtype.kind === "string" && dtype.fixed === undefined) {
      let offsets = new Int32Array(256);
      let flat = new Uint8Array(1024);
      let n = 0;
      let total = 0;
      return {
        r() {
          const len = leb();
          if (p + len > end) truncated(`String of length ${len}`);
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          if (total + len > flat.length) flat = growBytes(flat, total + len);
          flat.set(bytes.subarray(p, p + len), total);
          p += len;
          total += len;
          offsets[++n] = total;
        },
        z() {
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          offsets[++n] = total;
        },
        finish(count: number) {
          const finalOffsets = offsets.slice(0, count + 1);
          const finalBytes = flat.slice(0, total);
          let cached: string[] | undefined;
          return {
            storage: { kind: "utf8", offsets: finalOffsets, bytes: finalBytes },
            nullCount: 0,
            readValue: (row) => {
              // Batched decode on first access when table is moderate, or slice directly for single point lookup.
              if (cached) return cached[row]!;
              if (count <= 16) return decodeUtf8Slice(finalBytes, finalOffsets[row]!, finalOffsets[row + 1]!);
              cached = stringsFromOffsets(finalBytes, finalOffsets, count);
              return cached[row]!;
            },
          };
        },
      };
    }

    if (dtype.kind === "string" && dtype.fixed !== undefined) {
      const width = dtype.fixed;
      let offsets = new Int32Array(256);
      let flat = new Uint8Array(Math.max(256, width * 64));
      let n = 0;
      let total = 0;
      return {
        r() {
          if (p + width > end) truncated(`FixedString(${width})`);
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          if (total + width > flat.length) flat = growBytes(flat, total + width);
          flat.set(bytes.subarray(p, p + width), total);
          p += width;
          total += width;
          offsets[++n] = total;
        },
        z() {
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          if (total + width > flat.length) flat = growBytes(flat, total + width);
          total += width;
          offsets[++n] = total;
        },
        finish(count: number) {
          const finalOffsets = offsets.slice(0, count + 1);
          const finalBytes = flat.slice(0, total);
          let cached: string[] | undefined;
          return {
            storage: { kind: "utf8", offsets: finalOffsets, bytes: finalBytes },
            nullCount: 0,
            readValue: (row) => {
              if (cached) return cached[row]!;
              if (count <= 16) return decodeUtf8Slice(finalBytes, finalOffsets[row]!, finalOffsets[row + 1]!);
              cached = stringsFromOffsets(finalBytes, finalOffsets, count);
              return cached[row]!;
            },
          };
        },
      };
    }

    if (dtype.kind === "array") {
      const child = makeReader(dtype.item, `${typeStr} item`);
      let offsets = new Int32Array(256);
      let n = 0;
      let total = 0;
      return {
        r() {
          const len = leb();
          for (let i = 0; i < len; i++) child.r();
          total += len;
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          offsets[++n] = total;
        },
        z() {
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          offsets[++n] = total;
        },
        finish(count: number) {
          const fin = child.finish(total);
          const finalOffsets = offsets.slice(0, count + 1);
          const extra = new Set<ArrayBuffer>([finalOffsets.buffer as ArrayBuffer]);
          buffersOfStorage(fin.storage, extra);
          if (fin.validity) extra.add(fin.validity.buffer as ArrayBuffer);
          if (fin.extraBuffers) for (const b of fin.extraBuffers) extra.add(b);
          return {
            storage: { kind: "nested" },
            nullCount: 0,
            extraBuffers: [...extra],
            readValue: (row) => {
              const start = finalOffsets[row]!;
              const stop = finalOffsets[row + 1]!;
              const arr = new Array<unknown>(stop - start);
              for (let i = start; i < stop; i++) {
                arr[i - start] = fin.validity && ((fin.validity[i >> 3]! >> (i & 7)) & 1) === 0 ? null : fin.readValue(i);
              }
              return Object.freeze(arr);
            },
          };
        },
      };
    }

    if (dtype.kind === "map") {
      const keyReader = makeReader(dtype.key, `${typeStr} key`);
      const valReader = makeReader(dtype.value, `${typeStr} value`);
      let offsets = new Int32Array(256);
      let n = 0;
      let total = 0;
      return {
        r() {
          const len = leb();
          for (let i = 0; i < len; i++) {
            keyReader.r();
            valReader.r();
          }
          total += len;
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          offsets[++n] = total;
        },
        z() {
          if (n + 1 >= offsets.length) offsets = growInt32(offsets, n + 2);
          offsets[++n] = total;
        },
        finish(count: number) {
          const kFin = keyReader.finish(total);
          const vFin = valReader.finish(total);
          const finalOffsets = offsets.slice(0, count + 1);
          const extra = new Set<ArrayBuffer>([finalOffsets.buffer as ArrayBuffer]);
          for (const fin of [kFin, vFin]) {
            buffersOfStorage(fin.storage, extra);
            if (fin.validity) extra.add(fin.validity.buffer as ArrayBuffer);
            if (fin.extraBuffers) for (const b of fin.extraBuffers) extra.add(b);
          }
          return {
            storage: { kind: "nested" },
            nullCount: 0,
            extraBuffers: [...extra],
            readValue: (row) => {
              const start = finalOffsets[row]!;
              const stop = finalOffsets[row + 1]!;
              const map = new Map<unknown, unknown>();
              for (let i = start; i < stop; i++) {
                const k = kFin.validity && ((kFin.validity[i >> 3]! >> (i & 7)) & 1) === 0 ? null : kFin.readValue(i);
                const v = vFin.validity && ((vFin.validity[i >> 3]! >> (i & 7)) & 1) === 0 ? null : vFin.readValue(i);
                map.set(k, v);
              }
              return map;
            },
          };
        },
      };
    }

    if (dtype.kind === "tuple") {
      const children = dtype.elements.map((el, idx) => makeReader(el.dtype, `${typeStr}[${idx}]`));
      return {
        r() { for (const c of children) c.r(); },
        z() { for (const c of children) c.z(); },
        finish(count: number) {
          const fins = children.map((c) => c.finish(count));
          const extra = new Set<ArrayBuffer>();
          for (const fin of fins) {
            buffersOfStorage(fin.storage, extra);
            if (fin.validity) extra.add(fin.validity.buffer as ArrayBuffer);
            if (fin.extraBuffers) for (const b of fin.extraBuffers) extra.add(b);
          }
          return {
            storage: { kind: "nested" },
            nullCount: 0,
            ...(extra.size ? { extraBuffers: [...extra] } : {}),
            readValue: (row) => Object.freeze(fins.map((f) => (f.validity && ((f.validity[row >> 3]! >> (row & 7)) & 1) === 0 ? null : f.readValue(row)))),
          };
        },
      };
    }

    // Fixed-width scalar types.
    let width = 0;
    let build: (raw: Uint8Array, count: number) => { storage: ColumnStorage; readValue: (row: number) => unknown };

    if (dtype.kind === "int") {
      width = dtype.bits / 8;
      if (dtype.bits <= 64) {
        const key = `${dtype.signed ? "int" : "uint"}${dtype.bits}` as const;
        build = (raw, count) => {
          const buf = raw.slice(0, count * width).buffer;
          switch (key) {
            case "int8": { const v = new Int8Array(buf); return { storage: { kind: "int8", values: v }, readValue: (r) => v[r]! }; }
            case "int16": { const v = new Int16Array(buf); return { storage: { kind: "int16", values: v }, readValue: (r) => v[r]! }; }
            case "int32": { const v = new Int32Array(buf); return { storage: { kind: "int32", values: v }, readValue: (r) => v[r]! }; }
            case "int64": { const v = new BigInt64Array(buf); return { storage: { kind: "int64", values: v }, readValue: (r) => v[r]! }; }
            case "uint8": { const v = new Uint8Array(buf); return { storage: { kind: "uint8", values: v }, readValue: (r) => v[r]! }; }
            case "uint16": { const v = new Uint16Array(buf); return { storage: { kind: "uint16", values: v }, readValue: (r) => v[r]! }; }
            case "uint32": { const v = new Uint32Array(buf); return { storage: { kind: "uint32", values: v }, readValue: (r) => v[r]! }; }
            case "uint64": { const v = new BigUint64Array(buf); return { storage: { kind: "uint64", values: v }, readValue: (r) => v[r]! }; }
            default: return truncated(`unsupported integer type ${key}`);
          }
        };
      } else {
        const limbsPerValue = (dtype.bits === 128 ? 2 : 4) as 2 | 4;
        const signed = dtype.signed;
        build = (raw, count) => {
          const limbs = new BigUint64Array(raw.slice(0, count * width).buffer);
          return {
            storage: { kind: "wide", limbs, limbsPerValue, signed },
            readValue: (r) => readWide(limbs, r, limbsPerValue, signed),
          };
        };
      }
    } else if (dtype.kind === "float") {
      width = dtype.bits / 8;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        if (dtype.bits === 32) {
          const v = new Float32Array(buf);
          return { storage: { kind: "float32", values: v }, readValue: (r) => v[r]! };
        }
        const v = new Float64Array(buf);
        return { storage: { kind: "float64", values: v }, readValue: (r) => v[r]! };
      };
    } else if (dtype.kind === "decimal") {
      const scale = dtype.scale;
      width = dtype.precision <= 9 ? 4 : dtype.precision <= 18 ? 8 : dtype.precision <= 38 ? 16 : 32;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        if (width === 4) {
          const v = new Int32Array(buf);
          return { storage: { kind: "int32", values: v }, readValue: (r) => new DecimalValueImpl(BigInt(v[r]!), scale) };
        }
        if (width === 8) {
          const v = new BigInt64Array(buf);
          return { storage: { kind: "int64", values: v }, readValue: (r) => new DecimalValueImpl(v[r]!, scale) };
        }
        const limbsPerValue = (width === 16 ? 2 : 4) as 2 | 4;
        const limbs = new BigUint64Array(buf);
        return {
          storage: { kind: "wide", limbs, limbsPerValue, signed: true },
          readValue: (r) => new DecimalValueImpl(readWide(limbs, r, limbsPerValue, true), scale),
        };
      };
    } else if (dtype.kind === "date") {
      width = dtype.wide ? 4 : 2;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        if (dtype.wide) {
          const v = new Int32Array(buf);
          return { storage: { kind: "int32", values: v }, readValue: (r) => new DateValueImpl(v[r]!) };
        }
        const v = new Uint16Array(buf);
        return { storage: { kind: "uint16", values: v }, readValue: (r) => new DateValueImpl(v[r]!) };
      };
    } else if (dtype.kind === "datetime") {
      width = 4;
      const tz = dtype.timezone;
      build = (raw, count) => {
        const v = new Uint32Array(raw.slice(0, count * 4).buffer);
        return { storage: { kind: "uint32", values: v }, readValue: (r) => new InstantValueImpl(BigInt(v[r]!), 0, tz) };
      };
    } else if (dtype.kind === "datetime64") {
      width = 8;
      const precision = dtype.precision;
      const tz = dtype.timezone;
      build = (raw, count) => {
        const v = new BigInt64Array(raw.slice(0, count * 8).buffer);
        return { storage: { kind: "int64", values: v }, readValue: (r) => new InstantValueImpl(v[r]!, precision, tz) };
      };
    } else if (dtype.kind === "enum") {
      width = dtype.bits / 8;
      const codeToLabel = new Map<number, string>(dtype.members.map(([label, code]) => [code, label]));
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        if (dtype.bits === 8) {
          const v = new Int8Array(buf);
          return { storage: { kind: "int8", values: v }, readValue: (r) => codeToLabel.get(v[r]!) ?? String(v[r]!) };
        }
        const v = new Int16Array(buf);
        return { storage: { kind: "int16", values: v }, readValue: (r) => codeToLabel.get(v[r]!) ?? String(v[r]!) };
      };
    } else if (dtype.kind === "uuid") {
      width = 16;
      build = (raw, count) => {
        const data = raw.slice(0, count * 16);
        const limbs = new BigUint64Array(data.buffer);
        return {
          storage: { kind: "wide", limbs, limbsPerValue: 2, signed: false },
          readValue: (r) => formatUuidBytes(data, r * 16),
        };
      };
    } else if (dtype.kind === "ipv4") {
      width = 4;
      build = (raw, count) => {
        const v = new Uint32Array(raw.slice(0, count * 4).buffer);
        return { storage: { kind: "uint32", values: v }, readValue: (r) => formatIpv4(v[r]!) };
      };
    } else if (dtype.kind === "ipv6") {
      width = 16;
      build = (raw, count) => {
        const data = raw.slice(0, count * 16);
        const limbs = new BigUint64Array(data.buffer);
        return {
          storage: { kind: "wide", limbs, limbsPerValue: 2, signed: false },
          readValue: (r) => formatIpv6Bytes(data, r * 16),
        };
      };
    } else {
      // Opaque type arrives cast to text by Stage 5 transport projection, so read as String.
      return makeReader({ kind: "string" }, typeStr);
    }

    let data = new Uint8Array(Math.max(256, width * 64));
    let n = 0;
    return {
      r() {
        if (p + width > end) truncated(`${typeStr} (${width} bytes)`);
        if (n + width > data.length) data = growBytes(data, n + width);
        for (let i = 0; i < width; i++) data[n + i] = bytes[p + i]!;
        n += width;
        p += width;
      },
      z() {
        if (n + width > data.length) data = growBytes(data, n + width);
        n += width;
      },
      finish(count: number) {
        const built = build(data, count);
        return { ...built, nullCount: 0 };
      },
    };
  };

  const dtypes = types.map(parseDtype);
  const readers = dtypes.map((dt, i) => makeReader(dt, types[i]!));
  if (colCount === 0 && p < end) truncated("unexpected data after 0-column header");
  let rows = 0;
  while (p < end) {
    for (let i = 0; i < colCount; i++) readers[i]!.r();
    rows++;
  }
  if (p !== end) truncated("payload ends inside a row");

  const columns: ColumnInit[] = readers.map((reader, i) => {
    const fin = reader.finish(rows);
    const info: ResultColumn = {
      name: names[i]!,
      typeText: types[i]!,
      dtype: dtypes[i]!,
    };
    return {
      info,
      length: rows,
      nullCount: fin.nullCount,
      storage: fin.storage,
      ...(fin.validity ? { validity: fin.validity } : {}),
      readValue: fin.readValue,
      ...(fin.extraBuffers ? { extraBuffers: fin.extraBuffers } : {}),
    };
  });

  return { names, types, rows, columns };
}

/** Decode a `RowBinaryWithNamesAndTypes` payload into an immutable `Table`. */
export function decodeRowBinary(
  bytes: Uint8Array,
  meta: ResultMeta,
  expected?: readonly ResultColumn[],
): Table {
  const decoded = decodeRowBinaryRaw(bytes);
  const actualCols = decoded.columns.map((c) => c.info);
  const drift = computeSchemaDrift(expected, actualCols);
  const finalMeta: ResultMeta = drift ? { ...meta, schemaDrift: drift } : meta;
  return new TableImpl(decoded.rows, decoded.columns, finalMeta) as unknown as Table;
}
