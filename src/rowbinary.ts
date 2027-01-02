// Bounds-checked RowBinaryWithNamesAndTypes decoder (spec §6.3, §9.3; L5).
// Decodes all 41 ClickHouse types into lossless ColumnStorage (bit-packed validity,
// typed arrays, little-endian wide limbs, flat UTF-8 offsets+bytes, exact scalar values).
// A truncated payload throws `E-STREAM-TRUNCATED`.

import type {
  ChDtype,
  ColumnStorage,
  DateTimePrecision,
  ResultColumn,
  ResultMeta,
  Table,
} from "../spec/contracts.ts";
import { GEO_VARIANT_BRANCHES, civilDate, formatDecimal, formatIpv4, formatIpv6Bytes, formatUuidBytes, geoWireDtype, instantWire, parseDtype, splitTopLevel } from "./dtype.ts";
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

let utf8Enc: TextEncoder | undefined;

type JsonWireType =
  | Exclude<ChDtype, { readonly kind: "array" | "map" | "tuple" | "nullable" | "lowCardinality" | "simpleAggregateFunction" }>
  | { readonly kind: "nullable" | "lowCardinality" | "simpleAggregateFunction"; readonly inner: JsonWireType }
  | { readonly kind: "array"; readonly item: JsonWireType }
  | { readonly kind: "map"; readonly key: JsonWireType; readonly value: JsonWireType }
  | { readonly kind: "tuple"; readonly elements: readonly { readonly name?: string; readonly dtype: JsonWireType }[] }
  | { readonly kind: "nothing" }
  | { readonly kind: "dynamic" }
  | { readonly kind: "variant"; readonly types: readonly JsonWireType[] }
  | { readonly kind: "jsonObj"; readonly typed: ReadonlyMap<string, JsonWireType> };

type JsonNode =
  | null
  | boolean
  | number
  | bigint
  | string
  | { readonly raw: string }
  | readonly JsonNode[]
  | Map<string, JsonNode>;

function parseJsonTypedPaths(typeText?: string): ReadonlyMap<string, JsonWireType> {
  const out = new Map<string, JsonWireType>();
  if (!typeText) return out;
  const m = /^JSON\((.*)\)$/s.exec(typeText.trim());
  if (!m) return out;
  for (const part of splitTopLevel(m[1]!)) {
    if (!part || part.includes("=") || /^SKIP\b/i.test(part)) continue;
    const pm = /^(`(?:``|[^`])*`|[A-Za-z_][\w.]*)\s+(.+)$/s.exec(part);
    if (!pm) continue;
    const raw = pm[1]!;
    const name = raw.startsWith("`") ? raw.slice(1, -1).replace(/``/g, "`") : raw;
    out.set(name, parseDtype(pm[2]!));
  }
  return out;
}

function stringifyJsonNode(node: JsonNode): string {
  if (node === null) return "null";
  if (typeof node === "boolean") return node ? "true" : "false";
  if (typeof node === "number") return Number.isFinite(node) ? String(node) : "null";
  if (typeof node === "bigint") return node.toString();
  if (typeof node === "string") return JSON.stringify(node);
  if (Array.isArray(node)) return `[${node.map(stringifyJsonNode).join(",")}]`;
  if (node instanceof Map) {
    const keys = [...node.keys()].sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stringifyJsonNode(node.get(k)!)}`).join(",")}}`;
  }
  return (node as { readonly raw: string }).raw;
}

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
interface Reader { r(): void; z(): void; mark(): void; rollback(): void; finish(count: number): Finished }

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

const NEED_MORE = Symbol("needMore");
const EMPTY_BYTES = new Uint8Array(0);

function truncated(why: string): never {
  fail("E-STREAM-TRUNCATED", `RowBinary stream truncated: ${why}.`);
}

export interface DecodedRowBinary {
  readonly names: readonly string[];
  readonly types: readonly string[];
  readonly rows: number;
  readonly columns: readonly ColumnInit[];
}

export interface RowBinaryBatchDecoder {
  push(chunk: Uint8Array): Table[];
  finish(): Table[];
}

function createRowBinaryCore(onUnderflow: (why: string) => never) {
  let bytes: Uint8Array = EMPTY_BYTES;
  let end = 0;
  let p = 0;
  let dv: DataView | undefined;

  const setBuffer = (buf: Uint8Array): void => {
    bytes = buf;
    end = buf.length;
    p = 0;
    dv = undefined;
  };

  const view = (): DataView => (dv ??= new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));

  const leb = (): number => {
    let value = 0, scale = 1;
    for (let shift = 0; shift < 56; shift += 7) {
      if (p >= end) onUnderflow("unexpected end while reading varint");
      const byte = bytes[p++]!;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
      scale *= 128;
    }
    truncated("varint exceeds 56 bits");
  };

  const readHeaderString = (): string => {
    const len = leb();
    if (p + len > end) onUnderflow("header string extends past end of payload");
    const s = decodeUtf8Slice(bytes, p, p + len);
    p += len;
    return s;
  };

  const readU8 = (): number => {
    if (p >= end) onUnderflow("unexpected end in JSON value");
    return bytes[p++]!;
  };
  const readSpan = (n: number): number => {
    if (p + n > end) onUnderflow(`JSON value (${n} bytes)`);
    const off = p;
    p += n;
    return off;
  };
  const readUtf8Str = (): string => {
    const len = leb();
    const off = readSpan(len);
    return decodeUtf8Slice(bytes, off, off + len);
  };
  const readWideVal = (limbs: 2 | 4, signed: boolean): bigint => {
    const off = readSpan(limbs * 8);
    let value = 0n;
    const v = view();
    for (let i = limbs - 1; i >= 0; i--) value = (value << 64n) | v.getBigUint64(off + i * 8, true);
    return signed ? BigInt.asIntN(limbs * 64, value) : value;
  };

  const readBinaryType = (depth: number): JsonWireType => {
    if (depth > 64) truncated("JSON binary type nesting too deep");
    const tag = readU8();
    switch (tag) {
      case 0x00: return { kind: "nothing" };
      case 0x01: return { kind: "int", bits: 8, signed: false };
      case 0x02: return { kind: "int", bits: 16, signed: false };
      case 0x03: return { kind: "int", bits: 32, signed: false };
      case 0x04: return { kind: "int", bits: 64, signed: false };
      case 0x05: return { kind: "int", bits: 128, signed: false };
      case 0x06: return { kind: "int", bits: 256, signed: false };
      case 0x07: return { kind: "int", bits: 8, signed: true };
      case 0x08: return { kind: "int", bits: 16, signed: true };
      case 0x09: return { kind: "int", bits: 32, signed: true };
      case 0x0a: return { kind: "int", bits: 64, signed: true };
      case 0x0b: return { kind: "int", bits: 128, signed: true };
      case 0x0c: return { kind: "int", bits: 256, signed: true };
      case 0x0d: return { kind: "float", bits: 32 };
      case 0x0e: return { kind: "float", bits: 64 };
      case 0x0f: return { kind: "date", wide: false };
      case 0x10: return { kind: "date", wide: true };
      case 0x11: return { kind: "datetime" };
      case 0x12: return { kind: "datetime", timezone: readUtf8Str() };
      case 0x13: return { kind: "datetime64", precision: readU8() as DateTimePrecision };
      case 0x14: return { kind: "datetime64", precision: readU8() as DateTimePrecision, timezone: readUtf8Str() };
      case 0x15: return { kind: "string" };
      case 0x16: return { kind: "string", fixed: leb() };
      case 0x17: {
        const n = leb();
        const members: [string, number][] = [];
        for (let i = 0; i < n; i++) members.push([readUtf8Str(), view().getInt8(readSpan(1))]);
        return { kind: "enum", bits: 8, members };
      }
      case 0x18: {
        const n = leb();
        const members: [string, number][] = [];
        for (let i = 0; i < n; i++) members.push([readUtf8Str(), view().getInt16(readSpan(2), true)]);
        return { kind: "enum", bits: 16, members };
      }
      case 0x19:
      case 0x1a:
      case 0x1b:
      case 0x1c: {
        const precision = readU8();
        const scale = readU8();
        return { kind: "decimal", precision, scale };
      }
      case 0x1d: return { kind: "uuid" };
      case 0x1e: return { kind: "array", item: readBinaryType(depth + 1) };
      case 0x1f: {
        const n = leb();
        const elements: { readonly dtype: JsonWireType }[] = [];
        for (let i = 0; i < n; i++) elements.push({ dtype: readBinaryType(depth + 1) });
        return { kind: "tuple", elements };
      }
      case 0x20: {
        const n = leb();
        const elements: { readonly name: string; readonly dtype: JsonWireType }[] = [];
        for (let i = 0; i < n; i++) elements.push({ name: readUtf8Str(), dtype: readBinaryType(depth + 1) });
        return { kind: "tuple", elements };
      }
      case 0x23: return { kind: "nullable", inner: readBinaryType(depth + 1) };
      case 0x26: return { kind: "lowCardinality", inner: readBinaryType(depth + 1) };
      case 0x27: return { kind: "map", key: readBinaryType(depth + 1), value: readBinaryType(depth + 1) };
      case 0x28: return { kind: "ipv4" };
      case 0x29: return { kind: "ipv6" };
      case 0x2a: {
        const n = leb();
        const typesList: JsonWireType[] = [];
        for (let i = 0; i < n; i++) typesList.push(readBinaryType(depth + 1));
        return { kind: "variant", types: typesList };
      }
      case 0x2b: {
        readU8(); // max_types
        return { kind: "dynamic" };
      }
      case 0x2d: return { kind: "bool" };
      case 0x30: {
        readU8(); // serialization version
        leb(); // max_dynamic_paths
        leb(); // max_dynamic_types
        const nTyped = leb();
        const typed = new Map<string, JsonWireType>();
        for (let i = 0; i < nTyped; i++) {
          const k = readUtf8Str();
          typed.set(k, readBinaryType(depth + 1));
        }
        const nSkip = leb();
        for (let i = 0; i < nSkip; i++) readUtf8Str();
        const nSkipRe = leb();
        for (let i = 0; i < nSkipRe; i++) readUtf8Str();
        return { kind: "jsonObj", typed };
      }
      default:
        truncated(`unsupported JSON binary type tag 0x${tag.toString(16)}`);
    }
  };

  const readJsonObj = (typed: ReadonlyMap<string, JsonWireType>, depth: number): Map<string, JsonNode> => {
    if (depth > 64) truncated("JSON object nesting too deep");
    const root = new Map<string, JsonNode>();
    const numPaths = leb();
    for (let i = 0; i < numPaths; i++) {
      const path = readUtf8Str();
      const wt = typed.get(path) ?? readBinaryType(depth + 1);
      const val = readJsonNode(wt, depth + 1);
      const parts = path.split(".");
      let cur = root;
      for (let j = 0; j < parts.length - 1; j++) {
        const seg = parts[j]!;
        let next = cur.get(seg);
        if (!(next instanceof Map)) {
          next = new Map<string, JsonNode>();
          cur.set(seg, next);
        }
        cur = next;
      }
      cur.set(parts[parts.length - 1]!, val);
    }
    return root;
  };

  const readJsonNode = (wt: JsonWireType, depth: number): JsonNode => {
    if (depth > 64) truncated("JSON value nesting too deep");
    switch (wt.kind) {
      case "nothing": return null;
      case "lowCardinality":
      case "simpleAggregateFunction": return readJsonNode(wt.inner, depth);
      case "nullable": return readU8() ? null : readJsonNode(wt.inner, depth);
      case "dynamic": return readJsonNode(readBinaryType(depth + 1), depth + 1);
      case "variant": {
        const d = readU8();
        if (d === 0xff) return null;
        const inner = wt.types[d];
        if (!inner) truncated(`invalid Variant discriminator ${d}`);
        return readJsonNode(inner, depth + 1);
      }
      case "bool": return readU8() !== 0;
      case "int": {
        const v = view();
        if (wt.bits === 8) return wt.signed ? v.getInt8(readSpan(1)) : readU8();
        if (wt.bits === 16) return wt.signed ? v.getInt16(readSpan(2), true) : v.getUint16(readSpan(2), true);
        if (wt.bits === 32) return wt.signed ? v.getInt32(readSpan(4), true) : v.getUint32(readSpan(4), true);
        if (wt.bits === 64) return wt.signed ? v.getBigInt64(readSpan(8), true) : v.getBigUint64(readSpan(8), true);
        return readWideVal(wt.bits === 128 ? 2 : 4, wt.signed);
      }
      case "float":
        return wt.bits === 32 ? view().getFloat32(readSpan(4), true) : view().getFloat64(readSpan(8), true);
      case "decimal": {
        const w = wt.precision <= 9 ? 4 : wt.precision <= 18 ? 8 : wt.precision <= 38 ? 16 : 32;
        const unscaled =
          w === 4 ? BigInt(view().getInt32(readSpan(4), true))
          : w === 8 ? view().getBigInt64(readSpan(8), true)
          : readWideVal(w === 16 ? 2 : 4, true);
        return { raw: formatDecimal(unscaled, wt.scale) };
      }
      case "string": {
        if (wt.fixed !== undefined) {
          const off = readSpan(wt.fixed);
          return decodeUtf8Slice(bytes, off, off + wt.fixed);
        }
        return readUtf8Str();
      }
      case "date": {
        const days = wt.wide ? view().getInt32(readSpan(4), true) : view().getUint16(readSpan(2), true);
        return civilDate(BigInt(days)).text;
      }
      case "datetime":
        return instantWire(BigInt(view().getUint32(readSpan(4), true)), 0);
      case "datetime64":
        return instantWire(view().getBigInt64(readSpan(8), true), wt.precision);
      case "enum": {
        const code = wt.bits === 8 ? view().getInt8(readSpan(1)) : view().getInt16(readSpan(2), true);
        const found = wt.members.find(([, c]) => c === code);
        return found ? found[0] : String(code);
      }
      case "uuid": return formatUuidBytes(bytes, readSpan(16));
      case "ipv4": return formatIpv4(view().getUint32(readSpan(4), true));
      case "ipv6": return formatIpv6Bytes(bytes, readSpan(16));
      case "array": {
        const n = leb();
        const arr: JsonNode[] = new Array(n);
        for (let i = 0; i < n; i++) arr[i] = readJsonNode(wt.item, depth + 1);
        return arr;
      }
      case "map": {
        const n = leb();
        const map = new Map<string, JsonNode>();
        for (let i = 0; i < n; i++) {
          const k = readJsonNode(wt.key, depth + 1);
          const val = readJsonNode(wt.value, depth + 1);
          map.set(typeof k === "string" ? k : stringifyJsonNode(k), val);
        }
        return map;
      }
      case "tuple": {
        const vals = wt.elements.map((el) => readJsonNode(el.dtype, depth + 1));
        if (wt.elements.length > 0 && wt.elements.every((el) => el.name !== undefined)) {
          const map = new Map<string, JsonNode>();
          for (let i = 0; i < wt.elements.length; i++) map.set(wt.elements[i]!.name!, vals[i]!);
          return map;
        }
        return vals;
      }
      case "geo": {
        if (wt.geo === "Geometry") {
          const d = readU8();
          if (d === 0xff) return null;
          const branch = GEO_VARIANT_BRANCHES[d];
          if (!branch) truncated(`invalid Geometry discriminator ${d}`);
          const coords = readJsonNode(geoWireDtype(branch), depth + 1);
          return new Map<string, JsonNode>([
            ["type", branch],
            ["coordinates", coords],
          ]);
        }
        return readJsonNode(geoWireDtype(wt.geo), depth);
      }
      case "json": return readJsonObj(parseJsonTypedPaths(wt.text), depth);
      case "jsonObj": return readJsonObj(wt.typed, depth);
      default: return readUtf8Str();
    }
  };

  const makeReader = (dtype: ChDtype, typeStr: string): Reader => {
    if (dtype.kind === "lowCardinality" || dtype.kind === "simpleAggregateFunction") return makeReader(dtype.inner, typeStr);

    if (dtype.kind === "nullable") {
      const inner = makeReader(dtype.inner, typeStr);
      let validBits = new Uint8Array(128), n = 0, nullCount = 0;
      let savedN = 0, savedNull = 0;
      const ensure = () => { if ((n >> 3) >= validBits.length) validBits = grow(validBits, (n >> 3) + 1); };
      return {
        r() {
          if (p >= end) onUnderflow(`missing null flag for ${typeStr}`);
          ensure();
          if (bytes[p++]!) { nullCount++; n++; inner.z(); }
          else { validBits[n >> 3]! |= 1 << (n & 7); n++; inner.r(); }
        },
        z() { ensure(); nullCount++; n++; inner.z(); },
        mark() { savedN = n; savedNull = nullCount; inner.mark(); },
        rollback() {
          while (n > savedN) { n--; validBits[n >> 3]! &= ~(1 << (n & 7)); }
          nullCount = savedNull;
          inner.rollback();
        },
        finish(count) {
          const fin = inner.finish(count);
          const validity = nullCount > 0 ? validBits.slice(0, (count + 7) >> 3) : undefined;
          return { ...fin, ...(validity ? { validity } : {}), nullCount };
        },
      };
    }

    if (dtype.kind === "bool") {
      let bits = new Uint8Array(128), n = 0, savedN = 0;
      const ensure = () => { if ((n >> 3) >= bits.length) bits = grow(bits, (n >> 3) + 1); };
      return {
        r() { if (p >= end) onUnderflow("Bool value"); ensure(); if (bytes[p++]!) bits[n >> 3]! |= 1 << (n & 7); n++; },
        z() { ensure(); n++; },
        mark() { savedN = n; },
        rollback() { while (n > savedN) { n--; bits[n >> 3]! &= ~(1 << (n & 7)); } },
        finish(count) {
          const packed = bits.slice(0, (count + 7) >> 3);
          return { storage: { kind: "bool", bits: packed }, nullCount: 0, readValue: (row) => ((packed[row >> 3]! >> (row & 7)) & 1) === 1 };
        },
      };
    }

    if (dtype.kind === "string") {
      const fixed = dtype.fixed;
      let offsets = new Int32Array(256), flat = new Uint8Array(fixed !== undefined ? Math.max(256, fixed * 64) : 1024), n = 0, total = 0;
      let savedN = 0, savedTotal = 0;
      return {
        r() {
          const len = fixed ?? leb();
          if (p + len > end) onUnderflow(fixed !== undefined ? `FixedString(${fixed})` : `String of length ${len}`);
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
        mark() { savedN = n; savedTotal = total; },
        rollback() { n = savedN; total = savedTotal; },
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

    if (dtype.kind === "json") {
      const typedPaths = parseJsonTypedPaths(dtype.text);
      let offsets = new Int32Array(256), flat = new Uint8Array(1024), n = 0, total = 0;
      let savedN = 0, savedTotal = 0;
      const enc = (utf8Enc ??= new TextEncoder());
      return {
        r() {
          const encoded = enc.encode(stringifyJsonNode(readJsonObj(typedPaths, 0)));
          const len = encoded.byteLength;
          if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2);
          if (total + len > flat.length) flat = grow(flat, total + len);
          flat.set(encoded, total);
          total += len; offsets[++n] = total;
        },
        z() {
          if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2);
          offsets[++n] = total;
        },
        mark() { savedN = n; savedTotal = total; },
        rollback() { n = savedN; total = savedTotal; },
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
      let savedN = 0, savedTotal = 0;
      return {
        r() {
          const len = leb();
          for (let i = 0; i < len; i++) for (const c of children) c.r();
          total += len;
          if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2);
          offsets[++n] = total;
        },
        z() { if (n + 1 >= offsets.length) offsets = grow(offsets, n + 2); offsets[++n] = total; },
        mark() { savedN = n; savedTotal = total; for (const c of children) c.mark(); },
        rollback() { n = savedN; total = savedTotal; for (const c of children) c.rollback(); },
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

    if (dtype.kind === "geo") {
      if (dtype.geo !== "Geometry") {
        return makeReader(geoWireDtype(dtype.geo), typeStr);
      }
      const branches = GEO_VARIANT_BRANCHES;
      const children = branches.map((g) => makeReader(geoWireDtype(g), `${typeStr}<${g}>`));
      const branchCounts = new Int32Array(branches.length);
      const savedBranchCounts = new Int32Array(branches.length);
      let tags = new Uint8Array(256);
      let branchRows = new Int32Array(256);
      let n = 0;
      let savedN = 0;
      const ensure = () => {
        if (n >= tags.length) {
          tags = grow(tags, n + 1);
          branchRows = grow(branchRows, n + 1);
        }
      };
      return {
        r() {
          if (p >= end) onUnderflow(`${typeStr} variant discriminator`);
          const tag = bytes[p++]!;
          ensure();
          if (tag === 255) {
            tags[n] = 255;
            branchRows[n] = -1;
            n++;
            return;
          }
          if (tag >= branches.length) truncated(`invalid Geometry variant discriminator ${tag} in ${typeStr}`);
          children[tag]!.r();
          tags[n] = tag;
          branchRows[n] = branchCounts[tag]!;
          branchCounts[tag]!++;
          n++;
        },
        z() {
          ensure();
          tags[n] = 255;
          branchRows[n] = -1;
          n++;
        },
        mark() {
          savedN = n;
          savedBranchCounts.set(branchCounts);
          for (const c of children) c.mark();
        },
        rollback() {
          n = savedN;
          branchCounts.set(savedBranchCounts);
          for (const c of children) c.rollback();
        },
        finish(count) {
          const fins = children.map((c, i) => c.finish(branchCounts[i]!));
          const finalTags = tags.slice(0, count);
          const finalBranchRows = branchRows.slice(0, count);
          let nullCount = 0;
          let validity: Uint8Array | undefined;
          for (let i = 0; i < count; i++) {
            if (finalTags[i] === 255) nullCount++;
          }
          if (nullCount > 0) {
            validity = new Uint8Array((count + 7) >> 3);
            for (let i = 0; i < count; i++) {
              if (finalTags[i] !== 255) validity[i >> 3]! |= 1 << (i & 7);
            }
          }
          const extraBuffers = collectBuffers(fins, [finalTags.buffer as ArrayBuffer, finalBranchRows.buffer as ArrayBuffer]);
          return {
            storage: { kind: "nested" },
            ...(validity ? { validity } : {}),
            nullCount,
            extraBuffers,
            readValue: (row) => {
              const tag = finalTags[row]!;
              if (tag === 255) return null;
              return Object.freeze({
                type: branches[tag]!,
                coordinates: fins[tag]!.readValue(finalBranchRows[row]!),
              });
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
        mark() { for (const c of children) c.mark(); },
        rollback() { for (const c of children) c.rollback(); },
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

    let data = new Uint8Array(Math.max(256, width * 64)), n = 0, savedN = 0;
    return {
      r() {
        if (p + width > end) onUnderflow(`${typeStr} (${width} bytes)`);
        if (n + width > data.length) data = grow(data, n + width);
        for (let i = 0; i < width; i++) data[n + i] = bytes[p + i]!;
        n += width; p += width;
      },
      z() { if (n + width > data.length) data = grow(data, n + width); n += width; },
      mark() { savedN = n; },
      rollback() { n = savedN; },
      finish(count) { return { ...build(data, count), nullCount: 0 }; },
    };
  };

  const readHeader = (): { readonly colCount: number; readonly names: string[]; readonly types: string[] } => {
    if (p >= end) onUnderflow("empty payload (missing column count header)");
    const colCount = leb();
    const names = Array.from({ length: colCount }, readHeaderString);
    const types = Array.from({ length: colCount }, readHeaderString);
    return { colCount, names, types };
  };

  return {
    setBuffer,
    getPos: () => p,
    getEnd: () => end,
    readHeader,
    makeReader,
  };
}

function finalizeColumns(
  readers: readonly Reader[],
  names: readonly string[],
  types: readonly string[],
  dtypes: readonly ChDtype[],
  rows: number,
): ColumnInit[] {
  return readers.map((reader, i) => {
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
}

/**
 * Decode a complete `RowBinaryWithNamesAndTypes` payload into lossless column initializers.
 * Throws `E-STREAM-TRUNCATED` on any truncated header, string, fixed value, or mid-row EOF.
 */
export function decodeRowBinaryRaw(bytes: Uint8Array, maxRows?: number): DecodedRowBinary {
  const core = createRowBinaryCore(truncated);
  core.setBuffer(bytes);
  const { colCount, names, types } = core.readHeader();
  const dtypes = types.map(parseDtype);
  const readers = dtypes.map((dt, i) => core.makeReader(dt, types[i]!));
  if (colCount === 0 && core.getPos() < core.getEnd()) truncated("unexpected data after 0-column header");
  let rows = 0;
  while (core.getPos() < core.getEnd()) {
    for (let i = 0; i < colCount; i++) readers[i]!.r();
    rows++;
    if (maxRows !== undefined && rows > maxRows) failResultRowsBudget(rows, maxRows);
  }
  if (core.getPos() !== core.getEnd()) truncated("payload ends inside a row");
  return { names, types, rows, columns: finalizeColumns(readers, names, types, dtypes, rows) };
}

/**
 * Create an incremental chunked `RowBinaryWithNamesAndTypes` decoder that yields immutable `Table`
 * batches as soon as complete rows arrive across arbitrary byte boundaries (L4, L5, ADR 0240).
 */
export function createRowBinaryDecoder(
  meta: ResultMeta,
  expected?: readonly ResultColumn[],
  maxRows?: number,
): RowBinaryBatchDecoder {
  const core = createRowBinaryCore(() => { throw NEED_MORE; });
  let pending: Uint8Array = EMPTY_BYTES;
  let headerParsed = false;
  let colCount = 0;
  let names: string[] = [];
  let types: string[] = [];
  let dtypes: ChDtype[] = [];
  let finalMeta: ResultMeta = meta;
  let totalRows = 0;

  return {
    push(chunk: Uint8Array): Table[] {
      if (!chunk.length) return [];
      let work: Uint8Array;
      if (pending.length === 0) {
        work = chunk;
      } else {
        work = new Uint8Array(pending.length + chunk.length);
        work.set(pending, 0);
        work.set(chunk, pending.length);
      }
      core.setBuffer(work);

      if (!headerParsed) {
        try {
          const hdr = core.readHeader();
          colCount = hdr.colCount;
          names = hdr.names;
          types = hdr.types;
          dtypes = types.map(parseDtype);
          const actualCols: ResultColumn[] = names.map((name, i) => ({ name, typeText: types[i]!, dtype: dtypes[i]! }));
          const drift = computeSchemaDrift(expected, actualCols);
          finalMeta = drift ? { ...meta, schemaDrift: drift } : meta;
          headerParsed = true;
        } catch (err) {
          if (err === NEED_MORE) {
            pending = work === chunk ? chunk.slice() : work;
            return [];
          }
          throw err;
        }
      }

      if (colCount === 0) {
        if (core.getPos() < core.getEnd()) truncated("unexpected data after 0-column header");
        pending = EMPTY_BYTES;
        return [];
      }

      const readers = dtypes.map((dt, i) => core.makeReader(dt, types[i]!));
      let batchRows = 0;
      let consumedPos = core.getPos();

      while (core.getPos() < core.getEnd()) {
        for (let i = 0; i < colCount; i++) readers[i]!.mark();
        try {
          for (let i = 0; i < colCount; i++) readers[i]!.r();
          batchRows++;
          consumedPos = core.getPos();
          if (maxRows !== undefined && totalRows + batchRows > maxRows) {
            failResultRowsBudget(totalRows + batchRows, maxRows);
          }
        } catch (err) {
          if (err === NEED_MORE) {
            for (let i = 0; i < colCount; i++) readers[i]!.rollback();
            break;
          }
          throw err;
        }
      }

      pending = consumedPos < work.length ? work.slice(consumedPos) : EMPTY_BYTES;
      if (batchRows === 0) return [];
      totalRows += batchRows;
      const columns = finalizeColumns(readers, names, types, dtypes, batchRows);
      return [new TableImpl(batchRows, columns, finalMeta) as unknown as Table];
    },
    finish(): Table[] {
      if (!headerParsed) truncated("empty or incomplete header before EOF");
      if (pending.length > 0) truncated("payload ends inside a row");
      return [];
    },
  };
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

const RB_GEO_TAG = new Map<string, number>(GEO_VARIANT_BRANCHES.map((g, i) => [g, i]));

/** Encode a `Table` into lossless ClickHouse `RowBinary` (or `RowBinaryWithNamesAndTypes`) payload bytes. */
export function encodeRowBinary(table: Table, options?: { readonly withNamesAndTypes?: boolean }): Uint8Array {
  const numRows = table.numRows;
  const cols = table.columns.map((c) => ({ info: c, col: table.col(c.name as never) as unknown as { get(r: number): unknown; getBytes?(r: number): Uint8Array | null } }));
  let buf = new Uint8Array(Math.max(256, numRows * cols.length * 8));
  let pos = 0;
  let dv = new DataView(buf.buffer);
  const enc = (utf8Enc ??= new TextEncoder());

  const ensure = (extra: number): void => {
    if (pos + extra <= buf.length) return;
    let next = buf.length || 256;
    while (next < pos + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(buf.subarray(0, pos));
    buf = grown;
    dv = new DataView(buf.buffer);
  };
  const writeU8 = (v: number): void => { ensure(1); buf[pos++] = v & 0xff; };
  const writeLeb = (n: number): void => {
    let v = n >>> 0;
    while (v >= 0x80) { writeU8((v & 0x7f) | 0x80); v >>>= 7; }
    writeU8(v);
  };
  const writeBytes = (b: Uint8Array): void => { ensure(b.byteLength); buf.set(b, pos); pos += b.byteLength; };
  const writeWide = (val: bigint, bits: 128 | 256): void => {
    const limbs = bits === 128 ? 2 : 4;
    ensure(limbs * 8);
    let u = BigInt.asUintN(bits, val);
    for (let i = 0; i < limbs; i++) {
      dv.setBigUint64(pos, BigInt.asUintN(64, u), true);
      pos += 8;
      u >>= 64n;
    }
  };
  const writeUuidRb = (uuid: string): void => {
    const be = new Uint8Array(16);
    let idx = 0;
    for (let i = 0; i < uuid.length && idx < 16; i++) {
      if (uuid.charCodeAt(i) === 45) continue;
      be[idx++] = parseInt(uuid.slice(i, i + 2), 16);
      i++;
    }
    ensure(16);
    for (let i = 0; i < 8; i++) buf[pos + i] = be[7 - i]!;
    for (let i = 0; i < 8; i++) buf[pos + 8 + i] = be[15 - i]!;
    pos += 16;
  };
  const writeIpv4Rb = (ip: string): void => {
    const p = ip.split(".");
    const u = (((Number(p[0]) & 255) << 24) | ((Number(p[1]) & 255) << 16) | ((Number(p[2]) & 255) << 8) | (Number(p[3]) & 255)) >>> 0;
    ensure(4); dv.setUint32(pos, u, true); pos += 4;
  };
  const writeIpv6Rb = (raw: string): void => {
    const [left, right] = raw.split("::");
    const expand = (s: string | undefined): number[] => {
      if (!s) return [];
      const out: number[] = [];
      for (const part of s.split(":")) {
        if (part.includes(".")) {
          const q = part.split(".").map(Number);
          out.push(((q[0]! & 255) << 8) | (q[1]! & 255), ((q[2]! & 255) << 8) | (q[3]! & 255));
        } else if (part) out.push(parseInt(part, 16));
      }
      return out;
    };
    const l = expand(left);
    const r = right !== undefined ? expand(right) : [];
    const pad = Math.max(0, 8 - l.length - r.length);
    ensure(16);
    let g = 0;
    for (const v of l) { buf[pos + g * 2] = (v >>> 8) & 255; buf[pos + g * 2 + 1] = v & 255; g++; }
    for (let k = 0; k < pad && g < 8; k++, g++) { buf[pos + g * 2] = 0; buf[pos + g * 2 + 1] = 0; }
    for (const v of r) { buf[pos + g * 2] = (v >>> 8) & 255; buf[pos + g * 2 + 1] = v & 255; g++; }
    pos += 16;
  };

  const writeVal = (d: ChDtype, v: unknown, rawBytes?: Uint8Array | null): void => {
    if (d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") {
      writeVal(d.inner, v, rawBytes);
      return;
    }
    if (d.kind === "nullable") {
      if (v === null || v === undefined) { writeU8(1); return; }
      writeU8(0);
      writeVal(d.inner, v, rawBytes);
      return;
    }
    switch (d.kind) {
      case "bool": writeU8(v ? 1 : 0); return;
      case "int": {
        if (d.bits === 8) { ensure(1); if (d.signed) dv.setInt8(pos, Number(v)); else dv.setUint8(pos, Number(v)); pos += 1; return; }
        if (d.bits === 16) { ensure(2); if (d.signed) dv.setInt16(pos, Number(v), true); else dv.setUint16(pos, Number(v), true); pos += 2; return; }
        if (d.bits === 32) { ensure(4); if (d.signed) dv.setInt32(pos, Number(v), true); else dv.setUint32(pos, Number(v), true); pos += 4; return; }
        if (d.bits === 64) { ensure(8); if (d.signed) dv.setBigInt64(pos, BigInt(v as bigint | number), true); else dv.setBigUint64(pos, BigInt(v as bigint | number), true); pos += 8; return; }
        writeWide(BigInt(v as bigint | number), d.bits as 128 | 256);
        return;
      }
      case "float":
        if (d.bits === 32) { ensure(4); dv.setFloat32(pos, Number(v), true); pos += 4; return; }
        ensure(8); dv.setFloat64(pos, Number(v), true); pos += 8; return;
      case "decimal": {
        const unscaled = (v as { readonly unscaled: bigint }).unscaled;
        if (d.precision <= 9) { ensure(4); dv.setInt32(pos, Number(unscaled), true); pos += 4; return; }
        if (d.precision <= 18) { ensure(8); dv.setBigInt64(pos, unscaled, true); pos += 8; return; }
        writeWide(unscaled, d.precision <= 38 ? 128 : 256);
        return;
      }
      case "date": {
        const days = typeof v === "number" ? v : (v as { readonly days: number }).days;
        if (d.wide) { ensure(4); dv.setInt32(pos, days, true); pos += 4; }
        else { ensure(2); dv.setUint16(pos, days, true); pos += 2; }
        return;
      }
      case "datetime": {
        const ticks = typeof v === "bigint" ? v : (v as { readonly ticks: bigint }).ticks;
        ensure(4); dv.setUint32(pos, Number(ticks), true); pos += 4; return;
      }
      case "datetime64": {
        const ticks = typeof v === "bigint" ? v : (v as { readonly ticks: bigint }).ticks;
        ensure(8); dv.setBigInt64(pos, ticks, true); pos += 8; return;
      }
      case "enum": {
        const found = d.members.find(([l]) => l === v);
        const code = found ? found[1] : Number(v);
        if (d.bits === 8) { ensure(1); dv.setInt8(pos, code); pos += 1; }
        else { ensure(2); dv.setInt16(pos, code, true); pos += 2; }
        return;
      }
      case "uuid": writeUuidRb(String(v)); return;
      case "ipv4": writeIpv4Rb(String(v)); return;
      case "ipv6": writeIpv6Rb(String(v)); return;
      case "string": {
        const b = rawBytes ?? (v instanceof Uint8Array ? v : enc.encode(String(v ?? "")));
        if (d.fixed !== undefined) {
          ensure(d.fixed);
          const copyLen = Math.min(b.byteLength, d.fixed);
          buf.set(b.subarray(0, copyLen), pos);
          if (copyLen < d.fixed) buf.fill(0, pos + copyLen, pos + d.fixed);
          pos += d.fixed;
          return;
        }
        writeLeb(b.byteLength);
        writeBytes(b);
        return;
      }
      case "geo": {
        if (d.geo !== "Geometry") {
          writeVal(geoWireDtype(d.geo), v);
          return;
        }
        if (v === null || v === undefined) { writeU8(255); return; }
        const g = v as { readonly type: string; readonly coordinates: unknown };
        const tag = RB_GEO_TAG.get(g.type);
        if (tag === undefined) fail("E-TYPE", `Unsupported Geometry tag ${JSON.stringify(g.type)}.`);
        writeU8(tag);
        writeVal(geoWireDtype(GEO_VARIANT_BRANCHES[tag]!), g.coordinates);
        return;
      }
      case "array": {
        const arr = (v ?? []) as readonly unknown[];
        writeLeb(arr.length);
        for (let i = 0; i < arr.length; i++) writeVal(d.item, arr[i]);
        return;
      }
      case "map": {
        const entries = v instanceof Map ? [...v.entries()] : Object.entries((v ?? {}) as Record<string, unknown>);
        writeLeb(entries.length);
        for (const [mk, mv] of entries) { writeVal(d.key, mk); writeVal(d.value, mv); }
        return;
      }
      case "tuple": {
        const items = v as readonly unknown[];
        for (let i = 0; i < d.elements.length; i++) writeVal(d.elements[i]!.dtype, items[i]);
        return;
      }
      default: {
        const b = rawBytes ?? enc.encode(typeof v === "string" ? v : JSON.stringify(v ?? ""));
        writeLeb(b.byteLength);
        writeBytes(b);
        return;
      }
    }
  };

  if (options?.withNamesAndTypes) {
    writeLeb(cols.length);
    for (const { info } of cols) {
      const b = enc.encode(info.name);
      writeLeb(b.byteLength);
      writeBytes(b);
    }
    for (const { info } of cols) {
      const b = enc.encode(info.typeText);
      writeLeb(b.byteLength);
      writeBytes(b);
    }
  }

  for (let r = 0; r < numRows; r++) {
    for (let c = 0; c < cols.length; c++) {
      const { info, col } = cols[c]!;
      const base = info.dtype;
      let inner = base;
      while (inner.kind === "nullable" || inner.kind === "lowCardinality" || inner.kind === "simpleAggregateFunction") inner = inner.inner;
      if (inner.kind === "string" && col.getBytes) {
        const rb = col.getBytes(r);
        writeVal(base, rb === null ? null : rb, rb);
      } else {
        writeVal(base, col.get(r));
      }
    }
  }
  return buf.slice(0, pos);
}
