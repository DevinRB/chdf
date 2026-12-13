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
import { failResultRowsBudget } from "./http-wire.ts";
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
const grow = <T extends Uint8Array<ArrayBuffer> | Int32Array<ArrayBuffer>>(buf: T, need: number): T => {
  let cap = buf.length || 64;
  while (cap < need) cap *= 2;
  const next = new (buf.constructor as new (n: number) => T)(cap);
  next.set(buf as never);
  return next;
};

interface Finished {
  readonly storage: ColumnStorage;
  readonly validity?: Uint8Array;
  readonly nullCount: number;
  readonly readValue: (row: number) => unknown;
  readonly extraBuffers?: readonly ArrayBuffer[];
}
interface Reader { r(): void; z(): void; finish(count: number): Finished }

const readOpt = (fin: Finished, row: number): unknown =>
  fin.validity && ((fin.validity[row >> 3]! >> (row & 7)) & 1) === 0 ? null : fin.readValue(row);

const collectBuffers = (fins: readonly Finished[], init: readonly ArrayBuffer[] = []): ArrayBuffer[] => {
  const extra = new Set<ArrayBuffer>(init);
  for (const fin of fins) {
    buffersOfStorage(fin.storage, extra);
    if (fin.validity) extra.add(fin.validity.buffer as ArrayBuffer);
    if (fin.extraBuffers) for (const b of fin.extraBuffers) extra.add(b);
  }
  return [...extra];
};

const INT_ARR = {
  int8: Int8Array, int16: Int16Array, int32: Int32Array, int64: BigInt64Array,
  uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array, uint64: BigUint64Array,
} as const;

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
export function decodeRowBinaryRaw(bytes: Uint8Array, maxRows?: number): DecodedRowBinary {
  const end = bytes.length;
  let p = 0;

  const leb = (): number => {
    let value = 0, scale = 1;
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
  const names = Array.from({ length: colCount }, readHeaderString);
  const types = Array.from({ length: colCount }, readHeaderString);

  const makeReader = (dtype: ChDtype, typeStr: string): Reader => {
    if (dtype.kind === "lowCardinality" || dtype.kind === "simpleAggregateFunction") return makeReader(dtype.inner, typeStr);

    if (dtype.kind === "nullable") {
      const inner = makeReader(dtype.inner, typeStr);
      let validBits = new Uint8Array(128), n = 0, nullCount = 0;
      const ensure = () => { if ((n >> 3) >= validBits.length) validBits = grow(validBits, (n >> 3) + 1); };
      return {
        r() {
          if (p >= end) truncated(`missing null flag for ${typeStr}`);
          ensure();
          if (bytes[p++]!) { nullCount++; n++; inner.z(); }
          else { validBits[n >> 3]! |= 1 << (n & 7); n++; inner.r(); }
        },
        z() { ensure(); nullCount++; n++; inner.z(); },
        finish(count) {
          const fin = inner.finish(count);
          const validity = nullCount > 0 ? validBits.slice(0, (count + 7) >> 3) : undefined;
          return { ...fin, ...(validity ? { validity } : {}), nullCount };
        },
      };
    }

    if (dtype.kind === "bool") {
      let bits = new Uint8Array(128), n = 0;
      const ensure = () => { if ((n >> 3) >= bits.length) bits = grow(bits, (n >> 3) + 1); };
      return {
        r() { if (p >= end) truncated("Bool value"); ensure(); if (bytes[p++]!) bits[n >> 3]! |= 1 << (n & 7); n++; },
        z() { ensure(); n++; },
        finish(count) {
          const packed = bits.slice(0, (count + 7) >> 3);
          return { storage: { kind: "bool", bits: packed }, nullCount: 0, readValue: (row) => ((packed[row >> 3]! >> (row & 7)) & 1) === 1 };
        },
      };
    }

    if (dtype.kind === "string") {
      const fixed = dtype.fixed;
      let offsets = new Int32Array(256), flat = new Uint8Array(fixed !== undefined ? Math.max(256, fixed * 64) : 1024), n = 0, total = 0;
      return {
        r() {
          const len = fixed ?? leb();
          if (p + len > end) truncated(fixed !== undefined ? `FixedString(${fixed})` : `String of length ${len}`);
          if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2);
          if (total + len > flat.length) flat = grow(flat, total + len);
          flat.set(bytes.subarray(p, p + len), total);
          p += len; total += len; offsets[++n] = total;
        },
        z() {
          if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2);
          if (fixed !== undefined) { if (total + fixed > flat.length) flat = grow(flat, total + fixed); total += fixed; }
          offsets[++n] = total;
        },
        finish(count) {
          const finalOffsets = offsets.slice(0, count + 1), finalBytes = flat.slice(0, total);
          let cached: string[] | undefined;
          return {
            storage: { kind: "utf8", offsets: finalOffsets, bytes: finalBytes },
            nullCount: 0,
            readValue: (row) => {
              if (cached) return cached[row]!;
              if (count <= 16) return decodeUtf8Slice(finalBytes, finalOffsets[row]!, finalOffsets[row + 1]!);
              return (cached = stringsFromOffsets(finalBytes, finalOffsets, count))[row]!;
            },
          };
        },
      };
    }

    if (dtype.kind === "array" || dtype.kind === "map") {
      const children = dtype.kind === "array"
        ? [makeReader(dtype.item, `${typeStr} item`)]
        : [makeReader(dtype.key, `${typeStr} key`), makeReader(dtype.value, `${typeStr} value`)];
      let offsets = new Int32Array(256), n = 0, total = 0;
      return {
        r() {
          const len = leb();
          for (let i = 0; i < len; i++) for (const c of children) c.r();
          total += len;
          if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2);
          offsets[++n] = total;
        },
        z() { if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2); offsets[++n] = total; },
        finish(count) {
          const fins = children.map((c) => c.finish(total));
          const finalOffsets = offsets.slice(0, count + 1);
          const extraBuffers = collectBuffers(fins, [finalOffsets.buffer as ArrayBuffer]);
          return {
            storage: { kind: "nested" }, nullCount: 0, extraBuffers,
            readValue: dtype.kind === "array"
              ? (row) => {
                  const s = finalOffsets[row]!, stop = finalOffsets[row + 1]!, arr = new Array<unknown>(stop - s);
                  for (let i = s; i < stop; i++) arr[i - s] = readOpt(fins[0]!, i);
                  return Object.freeze(arr);
                }
              : (row) => {
                  const s = finalOffsets[row]!, stop = finalOffsets[row + 1]!, map = new Map<unknown, unknown>();
                  for (let i = s; i < stop; i++) map.set(readOpt(fins[0]!, i), readOpt(fins[1]!, i));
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
        finish(count) {
          const fins = children.map((c) => c.finish(count));
          const extraBuffers = collectBuffers(fins);
          return {
            storage: { kind: "nested" }, nullCount: 0, ...(extraBuffers.length ? { extraBuffers } : {}),
            readValue: (row) => Object.freeze(fins.map((f) => readOpt(f, row))),
          };
        },
      };
    }

    // Fixed-width scalar types.
    let width = 0;
    let build: (raw: Uint8Array, count: number) => { storage: ColumnStorage; readValue: (row: number) => unknown };
    const wide16 = (fmt: (b: Uint8Array, off: number) => string) => (raw: Uint8Array, count: number) => {
      const data = raw.slice(0, count * 16);
      return { storage: { kind: "wide" as const, limbs: new BigUint64Array(data.buffer), limbsPerValue: 2 as const, signed: false }, readValue: (r: number) => fmt(data, r * 16) };
    };

    if (dtype.kind === "int") {
      width = dtype.bits / 8;
      if (dtype.bits <= 64) {
        const key = `${dtype.signed ? "int" : "uint"}${dtype.bits}` as keyof typeof INT_ARR;
        const Ctor = INT_ARR[key] ?? truncated(`unsupported integer type ${key}`);
        build = (raw, count) => {
          const v = new Ctor(raw.slice(0, count * width).buffer);
          return { storage: { kind: key, values: v } as ColumnStorage, readValue: (r) => v[r]! };
        };
      } else {
        const limbsPerValue = (dtype.bits === 128 ? 2 : 4) as 2 | 4, signed = dtype.signed;
        build = (raw, count) => {
          const limbs = new BigUint64Array(raw.slice(0, count * width).buffer);
          return { storage: { kind: "wide", limbs, limbsPerValue, signed }, readValue: (r) => readWide(limbs, r, limbsPerValue, signed) };
        };
      }
    } else if (dtype.kind === "float") {
      width = dtype.bits / 8;
      const is32 = dtype.bits === 32;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        const v = is32 ? new Float32Array(buf) : new Float64Array(buf);
        return { storage: { kind: is32 ? "float32" : "float64", values: v } as ColumnStorage, readValue: (r) => v[r]! };
      };
    } else if (dtype.kind === "decimal") {
      const scale = dtype.scale;
      width = dtype.precision <= 9 ? 4 : dtype.precision <= 18 ? 8 : dtype.precision <= 38 ? 16 : 32;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        if (width === 4) { const v = new Int32Array(buf); return { storage: { kind: "int32", values: v }, readValue: (r) => new DecimalValueImpl(BigInt(v[r]!), scale) }; }
        if (width === 8) { const v = new BigInt64Array(buf); return { storage: { kind: "int64", values: v }, readValue: (r) => new DecimalValueImpl(v[r]!, scale) }; }
        const limbsPerValue = (width === 16 ? 2 : 4) as 2 | 4, limbs = new BigUint64Array(buf);
        return { storage: { kind: "wide", limbs, limbsPerValue, signed: true }, readValue: (r) => new DecimalValueImpl(readWide(limbs, r, limbsPerValue, true), scale) };
      };
    } else if (dtype.kind === "date") {
      width = dtype.wide ? 4 : 2;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        const v = dtype.wide ? new Int32Array(buf) : new Uint16Array(buf);
        return { storage: { kind: dtype.wide ? "int32" : "uint16", values: v } as ColumnStorage, readValue: (r) => new DateValueImpl(v[r]!) };
      };
    } else if (dtype.kind === "datetime" || dtype.kind === "datetime64") {
      const is64 = dtype.kind === "datetime64", precision = is64 ? dtype.precision : 0, tz = dtype.timezone;
      width = is64 ? 8 : 4;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        const v = is64 ? new BigInt64Array(buf) : new Uint32Array(buf);
        return { storage: { kind: is64 ? "int64" : "uint32", values: v } as ColumnStorage, readValue: (r) => new InstantValueImpl(BigInt(v[r]!), precision, tz) };
      };
    } else if (dtype.kind === "enum") {
      width = dtype.bits / 8;
      const codeToLabel = new Map<number, string>(dtype.members.map(([label, code]) => [code, label]));
      const is8 = dtype.bits === 8;
      build = (raw, count) => {
        const buf = raw.slice(0, count * width).buffer;
        const v = is8 ? new Int8Array(buf) : new Int16Array(buf);
        return { storage: { kind: is8 ? "int8" : "int16", values: v } as ColumnStorage, readValue: (r) => codeToLabel.get(v[r]!) ?? String(v[r]!) };
      };
    } else if (dtype.kind === "uuid" || dtype.kind === "ipv6") {
      width = 16;
      build = wide16(dtype.kind === "uuid" ? formatUuidBytes : formatIpv6Bytes);
    } else if (dtype.kind === "ipv4") {
      width = 4;
      build = (raw, count) => {
        const v = new Uint32Array(raw.slice(0, count * 4).buffer);
        return { storage: { kind: "uint32", values: v }, readValue: (r) => formatIpv4(v[r]!) };
      };
    } else {
      return makeReader({ kind: "string" }, typeStr);
    }

    let data = new Uint8Array(Math.max(256, width * 64)), n = 0;
    return {
      r() {
        if (p + width > end) truncated(`${typeStr} (${width} bytes)`);
        if (n + width > data.length) data = grow(data, n + width);
        for (let i = 0; i < width; i++) data[n + i] = bytes[p + i]!;
        n += width; p += width;
      },
      z() { if (n + width > data.length) data = grow(data, n + width); n += width; },
      finish(count) { return { ...build(data, count), nullCount: 0 }; },
    };
  };

  const dtypes = types.map(parseDtype);
  const readers = dtypes.map((dt, i) => makeReader(dt, types[i]!));
  if (colCount === 0 && p < end) truncated("unexpected data after 0-column header");
  let rows = 0;
  while (p < end) {
    for (let i = 0; i < colCount; i++) readers[i]!.r();
    rows++;
    if (maxRows !== undefined && rows > maxRows) failResultRowsBudget(rows, maxRows);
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
  maxRows?: number,
): Table {
  const decoded = decodeRowBinaryRaw(bytes, maxRows);
  const actualCols = decoded.columns.map((c) => c.info);
  const drift = computeSchemaDrift(expected, actualCols);
  const finalMeta: ResultMeta = drift ? { ...meta, schemaDrift: drift } : meta;
  return new TableImpl(decoded.rows, decoded.columns, finalMeta) as unknown as Table;
}
