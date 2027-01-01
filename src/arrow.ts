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
  toJsonFriendly,
  unwrapDtype,
  type ColumnInit,
} from "./result.ts";
import {
  formatDtype,
  formatIpv4,
  formatIpv6Bytes,
  formatUuidBigEndian,
  parseDtype,
  parseIpv4,
  writeIpv6Bytes,
  writeUuidBigEndian,
} from "./dtype.ts";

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

function parseArrowMessageHeader(
  view: DataView,
  meta: number,
  metaLength: number,
): { readonly kind: string; readonly bodyLengthBig: bigint; readonly batchRows?: number } | null {
  const metaEnd = meta + metaLength;
  if (metaLength < 4 || metaEnd > view.byteLength) return null;
  // FlatBuffer `Message` table: field 1 = header_type, field 2 = header table, field 3 = bodyLength.
  const tableRel = view.getUint32(meta, true);
  const table = meta + tableRel;
  if (table < meta || table + 4 > metaEnd) return null;
  const vtable = table - view.getInt32(table, true);
  if (vtable < meta || vtable + 4 > metaEnd) return null;
  const vtableLen = view.getUint16(vtable, true);
  if (vtableLen < 4 || vtable + vtableLen > metaEnd) return null;
  const fieldOff = (idx: number): number => (4 + 2 * idx < vtableLen ? view.getUint16(vtable + 4 + 2 * idx, true) : 0);
  const f1 = fieldOff(1);
  const f3 = fieldOff(3);
  if ((f1 && table + f1 + 1 > metaEnd) || (f3 && table + f3 + 8 > metaEnd)) return null;
  const kindCode = f1 ? view.getUint8(table + f1) : 0;
  const kind = MSG_KINDS[kindCode] ?? String(kindCode);
  const bodyLengthBig = f3 ? view.getBigInt64(table + f3, true) : 0n;
  if (bodyLengthBig < 0n) return null;
  let batchRows: number | undefined;
  if (kindCode === 3) {
    const f2 = fieldOff(2);
    if (f2 && table + f2 + 4 <= metaEnd) {
      const rb = table + f2 + view.getUint32(table + f2, true);
      if (rb >= meta && rb + 4 <= metaEnd) {
        const rbVtable = rb - view.getInt32(rb, true);
        if (rbVtable >= meta && rbVtable + 4 <= metaEnd) {
          const rbVtLen = view.getUint16(rbVtable, true);
          const rbLenOff = 4 < rbVtLen ? view.getUint16(rbVtable + 4, true) : 0;
          if (rbLenOff && rb + rbLenOff + 8 <= metaEnd) {
            const rowsBig = view.getBigInt64(rb + rbLenOff, true);
            if (rowsBig >= 0n && rowsBig <= BigInt(Number.MAX_SAFE_INTEGER)) batchRows = Number(rowsBig);
          }
        }
      }
    }
  }
  return { kind, bodyLengthBig, ...(batchRows !== undefined ? { batchRows } : {}) };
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
    const hdr = parseArrowMessageHeader(view, meta, metaLength);
    if (!hdr) return { messages, end: "invalid", at: p };
    if (hdr.bodyLengthBig > BigInt(size - metaEnd)) return { messages, end: "partial", at: p };
    const bodyLength = Number(hdr.bodyLengthBig);
    const next = metaEnd + bodyLength;
    messages.push({ at: p, kind: hdr.kind, metaLength, bodyLength, next });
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
const LZ4_MAX_OUT = 256 * 1024 * 1024;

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
    const big = view.getBigUint64(p, true);
    if (big > BigInt(LZ4_MAX_OUT)) fail("E-STREAM-TRUNCATED", "LZ4 content size exceeds safety limit.");
    contentSize = Number(big);
    p += 8;
  }
  if (hasDictId) p += 4;
  p += 1; // header checksum byte
  if (p > len) fail("E-STREAM-TRUNCATED", "LZ4 frame header truncated.");

  const initCap =
    contentSize > 0
      ? Math.min(contentSize, Math.max(len * 16, 64 * 1024), LZ4_MAX_OUT)
      : Math.min(Math.max(len * 3, 256), LZ4_MAX_OUT);
  let out = new Uint8Array(initCap);
  let o = 0;
  const grow = (need: number): void => {
    if (need > LZ4_MAX_OUT) fail("E-STREAM-TRUNCATED", `LZ4 output size ${need} exceeds safety limit.`);
    if (need <= out.length) return;
    let cap = out.length || 256;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(Math.min(cap, LZ4_MAX_OUT));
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

// ---- Pure-JS bounds-checked RFC 8878 Zstd decoder ---------------------------

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIP_MASK = 0xfffffff0;
const ZSTD_SKIP_MAGIC = 0x184d2a50;
const ZSTD_MAX_BLOCK = 128 * 1024;
const ZSTD_MAX_OUT = 256 * 1024 * 1024;

interface FseTable {
  readonly log: number;
  readonly sym: Uint8Array;
  readonly bits: Uint8Array;
  readonly base: Uint16Array;
}

const LL_BITS = /* @__PURE__ */ new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const ML_BITS = /* @__PURE__ */ new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const LL_BASE = /* @__PURE__ */ (() => {
  const b = new Int32Array(LL_BITS.length);
  for (let i = 1; i < b.length; i++) b[i] = b[i - 1]! + (1 << LL_BITS[i - 1]!);
  return b;
})();
const ML_BASE = /* @__PURE__ */ (() => {
  const b = new Int32Array(ML_BITS.length);
  b[0] = 3;
  for (let i = 1; i < b.length; i++) b[i] = b[i - 1]! + (1 << ML_BITS[i - 1]!);
  return b;
})();

function buildFseTable(norm: readonly number[], log: number): FseTable {
  const size = 1 << log;
  const mask = size - 1;
  const step = (size >>> 1) + (size >>> 3) + 3;
  const sym = new Uint8Array(size);
  const bits = new Uint8Array(size);
  const base = new Uint16Array(size);
  const next = new Uint16Array(norm.length);
  let high = size - 1;
  for (let s = 0; s < norm.length; s++) {
    const c = norm[s]!;
    if (c === -1) {
      sym[high--] = s;
      next[s] = 1;
    } else if (c > 0) {
      next[s] = c;
    }
  }
  let pos = 0;
  for (let s = 0; s < norm.length; s++) {
    const c = norm[s]!;
    if (c <= 0) continue;
    for (let i = 0; i < c; i++) {
      sym[pos] = s;
      pos = (pos + step) & mask;
      while (pos > high) pos = (pos + step) & mask;
    }
  }
  if (pos !== 0) fail("E-STREAM-TRUNCATED", "Corrupt Zstd FSE table spread.");
  for (let i = 0; i < size; i++) {
    const s = sym[i]!;
    const st = next[s]!++;
    const nb = log - (31 - Math.clz32(st));
    bits[i] = nb;
    base[i] = (st << nb) - size;
  }
  return { log, sym, bits, base };
}

function makeRleFse(symbol: number): FseTable {
  return { log: 0, sym: new Uint8Array([symbol]), bits: new Uint8Array([0]), base: new Uint16Array([0]) };
}

let defaultFse: readonly [FseTable, FseTable, FseTable] | undefined;
function getDefaultFse(): readonly [FseTable, FseTable, FseTable] {
  return (defaultFse ??= [
    buildFseTable([4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1], 6),
    buildFseTable([1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1], 5),
    buildFseTable([1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1], 6),
  ]);
}

function readFseTable(src: Uint8Array, start: number, end: number, maxSym: number, maxLog: number): { table: FseTable; next: number } {
  if (start >= end) fail("E-STREAM-TRUNCATED", "Zstd FSE header truncated.");
  let bitOff = 0;
  const avail = (end - start) * 8;
  const peek = (n: number): number => {
    const byteIdx = start + (bitOff >>> 3);
    const shift = bitOff & 7;
    const b0 = byteIdx < end ? src[byteIdx]! : 0;
    const b1 = byteIdx + 1 < end ? src[byteIdx + 1]! : 0;
    const b2 = byteIdx + 2 < end ? src[byteIdx + 2]! : 0;
    const b3 = byteIdx + 3 < end ? src[byteIdx + 3]! : 0;
    return ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> shift) & ((1 << n) - 1);
  };
  if (avail < 4) fail("E-STREAM-TRUNCATED", "Zstd FSE accuracy log truncated.");
  const log = peek(4) + 5;
  bitOff += 4;
  if (log > maxLog) fail("E-STREAM-TRUNCATED", `Zstd FSE accuracy log ${log} exceeds max ${maxLog}.`);
  const norm: number[] = [];
  let remaining = (1 << log) + 1;
  let sym = 0;
  while (remaining > 1 && sym <= maxSym) {
    const maxBits = 32 - Math.clz32(remaining);
    const lowMask = (1 << (maxBits - 1)) - 1;
    const threshold = (1 << maxBits) - 1 - remaining;
    if (bitOff + maxBits - 1 > avail) fail("E-STREAM-TRUNCATED", "Zstd FSE distribution truncated.");
    const raw = peek(maxBits);
    let val: number;
    if ((raw & lowMask) < threshold) {
      val = raw & lowMask;
      bitOff += maxBits - 1;
    } else {
      if (bitOff + maxBits > avail) fail("E-STREAM-TRUNCATED", "Zstd FSE distribution truncated.");
      val = raw >= (1 << (maxBits - 1)) ? raw - threshold : raw;
      bitOff += maxBits;
    }
    const count = val - 1;
    norm.push(count);
    sym++;
    remaining -= count === -1 ? 1 : count;
    if (count === 0) {
      let rep = 3;
      while (rep === 3) {
        if (bitOff + 2 > avail) fail("E-STREAM-TRUNCATED", "Zstd FSE zero-repeat truncated.");
        rep = peek(2);
        bitOff += 2;
        for (let k = 0; k < rep && sym <= maxSym; k++) {
          norm.push(0);
          sym++;
        }
      }
    }
  }
  if (remaining !== 1) fail("E-STREAM-TRUNCATED", "Corrupt Zstd FSE probability sum.");
  const consumed = (bitOff + 7) >>> 3;
  if (start + consumed > end) fail("E-STREAM-TRUNCATED", "Zstd FSE table overflows block.");
  return { table: buildFseTable(norm, log), next: start + consumed };
}

interface HuffTable {
  readonly maxBits: number;
  readonly sym: Uint8Array;
  readonly bits: Uint8Array;
}

function initRevBits(src: Uint8Array, start: number, end: number): number {
  if (end <= start) fail("E-STREAM-TRUNCATED", "Zstd bitstream is empty.");
  const last = src[end - 1]!;
  if (last === 0) fail("E-STREAM-TRUNCATED", "Zstd bitstream missing sentinel bit.");
  return (end - start - 1) * 8 + (31 - Math.clz32(last));
}

function readRevBits(src: Uint8Array, start: number, bitPos: number, n: number): number {
  if (n === 0) return 0;
  const byteIdx = start + (bitPos >>> 3);
  const shift = bitPos & 7;
  const b0 = src[byteIdx]!;
  const b1 = src[byteIdx + 1] ?? 0;
  const b2 = src[byteIdx + 2] ?? 0;
  const b3 = src[byteIdx + 3] ?? 0;
  return ((b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> shift) & ((1 << n) - 1);
}

function readHuffTable(src: Uint8Array, start: number, end: number): { table: HuffTable; next: number } {
  if (start >= end) fail("E-STREAM-TRUNCATED", "Zstd Huffman header truncated.");
  const hdr = src[start]!;
  const weights: number[] = [];
  let next: number;
  if (hdr >= 128) {
    const numWeights = hdr - 127;
    const nBytes = (numWeights + 1) >>> 1;
    if (start + 1 + nBytes > end) fail("E-STREAM-TRUNCATED", "Zstd direct Huffman weights truncated.");
    for (let i = 0; i < numWeights; i++) {
      const b = src[start + 1 + (i >>> 1)]!;
      weights.push((i & 1) === 0 ? b >>> 4 : b & 15);
    }
    next = start + 1 + nBytes;
  } else {
    const compEnd = start + 1 + hdr;
    if (compEnd > end) fail("E-STREAM-TRUNCATED", "Zstd FSE Huffman weights truncated.");
    const fse = readFseTable(src, start + 1, compEnd, 12, 6);
    const t = fse.table;
    let bitPos = initRevBits(src, fse.next, compEnd);
    const take = (n: number): number => {
      if (n > bitPos) fail("E-STREAM-TRUNCATED", "Zstd Huffman weight bitstream underflow.");
      bitPos -= n;
      return readRevBits(src, fse.next, bitPos, n);
    };
    let s1 = take(t.log);
    let s2 = take(t.log);
    for (;;) {
      weights.push(t.sym[s1]!);
      const nb1 = t.bits[s1]!;
      if (bitPos < nb1) {
        weights.push(t.sym[s2]!);
        break;
      }
      s1 = t.base[s1]! + take(nb1);
      weights.push(t.sym[s2]!);
      const nb2 = t.bits[s2]!;
      if (bitPos < nb2) {
        weights.push(t.sym[s1]!);
        break;
      }
      s2 = t.base[s2]! + take(nb2);
      if (weights.length > 255) fail("E-STREAM-TRUNCATED", "Zstd Huffman table exceeds 256 symbols.");
    }
    next = compEnd;
  }
  if (weights.length === 0 || weights.length > 255) fail("E-STREAM-TRUNCATED", "Invalid Zstd Huffman weight count.");
  let weightSum = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (w > 11) fail("E-STREAM-TRUNCATED", "Zstd Huffman weight exceeds 11.");
    if (w > 0) weightSum += 1 << (w - 1);
  }
  if (weightSum === 0) fail("E-STREAM-TRUNCATED", "Zstd Huffman weight sum is zero.");
  const maxBits = 32 - Math.clz32(weightSum);
  if (maxBits > 11) fail("E-STREAM-TRUNCATED", "Zstd Huffman maxBits exceeds 11.");
  const left = (1 << maxBits) - weightSum;
  if (left <= 0 || (left & (left - 1)) !== 0) fail("E-STREAM-TRUNCATED", "Corrupt Zstd Huffman last weight.");
  weights.push(32 - Math.clz32(left));

  const size = 1 << maxBits;
  const sym = new Uint8Array(size);
  const bits = new Uint8Array(size);
  const rankCount = new Uint16Array(maxBits + 1);
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (w > 0) rankCount[w]!++;
  }
  const rankStart = new Uint16Array(maxBits + 1);
  let acc = 0;
  for (let w = 1; w <= maxBits; w++) {
    rankStart[w] = acc;
    acc += rankCount[w]! * (1 << (w - 1));
  }
  if (acc !== size) fail("E-STREAM-TRUNCATED", "Corrupt Zstd Huffman table size.");
  for (let s = 0; s < weights.length; s++) {
    const w = weights[s]!;
    if (w === 0) continue;
    const len = maxBits + 1 - w;
    const span = 1 << (w - 1);
    const from = rankStart[w]!;
    rankStart[w] = from + span;
    sym.fill(s, from, from + span);
    bits.fill(len, from, from + span);
  }
  return { table: { maxBits, sym, bits }, next };
}

function decodeHuffStream(
  src: Uint8Array,
  start: number,
  end: number,
  huff: HuffTable,
  out: Uint8Array,
  outOff: number,
  outLen: number,
): void {
  let bitPos = initRevBits(src, start, end);
  const { maxBits, sym, bits } = huff;
  const limit = outOff + outLen;
  for (let o = outOff; o < limit; o++) {
    let idx: number;
    if (bitPos >= maxBits) {
      idx = readRevBits(src, start, bitPos - maxBits, maxBits);
    } else {
      idx = bitPos > 0 ? readRevBits(src, start, 0, bitPos) << (maxBits - bitPos) : 0;
    }
    const nb = bits[idx]!;
    if (nb === 0 || nb > bitPos) fail("E-STREAM-TRUNCATED", "Zstd Huffman bitstream underflow.");
    bitPos -= nb;
    out[o] = sym[idx]!;
  }
  if (bitPos !== 0) fail("E-STREAM-TRUNCATED", "Zstd Huffman bitstream trailing bits.");
}

/**
 * Pure-TS bounds-checked RFC 8878 Zstd frame decompressor (zero external dependencies, L10).
 * Supports concatenated Zstd frames, skippable frames, Raw/RLE/Compressed blocks, FSE + Huffman literals,
 * predefined/custom/RLE/repeat FSE tables, repeat offsets, and optional content checksums.
 */
export function decompressZstd(src: Uint8Array, expectedSize?: number): Uint8Array {
  const len = src.byteLength;
  const view = new DataView(src.buffer, src.byteOffset, len);
  let p = 0;
  const lazyCap = Math.min(Math.max(len * 16, 64 * 1024), ZSTD_MAX_OUT);
  const initCap =
    expectedSize && expectedSize > 0
      ? Math.min(expectedSize, lazyCap)
      : Math.min(Math.max(len * 3, 256), ZSTD_MAX_OUT);
  let out = new Uint8Array(initCap);
  let o = 0;
  const grow = (need: number): void => {
    if (need > ZSTD_MAX_OUT) fail("E-STREAM-TRUNCATED", `Zstd output size ${need} exceeds safety limit.`);
    if (need <= out.length) return;
    let cap = out.length || 256;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(Math.min(cap, ZSTD_MAX_OUT));
    next.set(out.subarray(0, o));
    out = next;
  };

  while (p < len) {
    if (p + 4 > len) fail("E-STREAM-TRUNCATED", "Zstd frame magic truncated.");
    const magic = view.getUint32(p, true);
    p += 4;
    if ((magic & ZSTD_SKIP_MASK) === ZSTD_SKIP_MAGIC) {
      if (p + 4 > len) fail("E-STREAM-TRUNCATED", "Zstd skippable frame size truncated.");
      const skip = view.getUint32(p, true);
      p += 4;
      if (p + skip > len) fail("E-STREAM-TRUNCATED", "Zstd skippable frame truncated.");
      p += skip;
      continue;
    }
    if (magic !== ZSTD_MAGIC) fail("E-STREAM-TRUNCATED", "Invalid Zstd frame magic.");
    if (p >= len) fail("E-STREAM-TRUNCATED", "Zstd frame header descriptor truncated.");
    const fhd = src[p++]!;
    if ((fhd & 0x08) !== 0) fail("E-STREAM-TRUNCATED", "Zstd reserved header bit set.");
    const fcsFlag = fhd >>> 6;
    const singleSeg = (fhd & 0x20) !== 0;
    const hasChecksum = (fhd & 0x04) !== 0;
    const dictFlag = fhd & 3;

    if (!singleSeg) {
      if (p >= len) fail("E-STREAM-TRUNCATED", "Zstd window descriptor truncated.");
      p++;
    }
    const dictBytes = dictFlag === 0 ? 0 : 1 << (dictFlag - 1);
    if (p + dictBytes > len) fail("E-STREAM-TRUNCATED", "Zstd dictionary ID truncated.");
    let dictId = 0;
    for (let i = 0; i < dictBytes; i++) dictId |= src[p++]! << (i * 8);
    if (dictId !== 0) fail("E-CAPABILITY", `Zstd external dictionary ${dictId} is not supported.`);

    let frameContentSize = -1;
    if (fcsFlag === 0) {
      if (singleSeg) {
        if (p >= len) fail("E-STREAM-TRUNCATED", "Zstd 1-byte content size truncated.");
        frameContentSize = src[p++]!;
      }
    } else if (fcsFlag === 1) {
      if (p + 2 > len) fail("E-STREAM-TRUNCATED", "Zstd 2-byte content size truncated.");
      frameContentSize = view.getUint16(p, true) + 256;
      p += 2;
    } else if (fcsFlag === 2) {
      if (p + 4 > len) fail("E-STREAM-TRUNCATED", "Zstd 4-byte content size truncated.");
      frameContentSize = view.getUint32(p, true);
      p += 4;
    } else {
      if (p + 8 > len) fail("E-STREAM-TRUNCATED", "Zstd 8-byte content size truncated.");
      const big = view.getBigUint64(p, true);
      if (big > BigInt(ZSTD_MAX_OUT)) fail("E-STREAM-TRUNCATED", "Zstd content size exceeds safety limit.");
      frameContentSize = Number(big);
      p += 8;
    }
    if (frameContentSize > 0) {
      if (o + frameContentSize > ZSTD_MAX_OUT) fail("E-STREAM-TRUNCATED", `Zstd content size ${frameContentSize} exceeds safety limit.`);
      const hint = Math.min(frameContentSize, expectedSize && expectedSize > 0 ? expectedSize : 64 * 1024 * 1024, lazyCap);
      if (o + hint > out.length) grow(o + hint);
    }

    const frameStart = o;
    const rep = [1, 4, 8];
    let prevHuff: HuffTable | undefined;
    let prevLL: FseTable | undefined;
    let prevOF: FseTable | undefined;
    let prevML: FseTable | undefined;

    for (;;) {
      if (p + 3 > len) fail("E-STREAM-TRUNCATED", "Zstd block header truncated.");
      const bh = src[p]! | (src[p + 1]! << 8) | (src[p + 2]! << 16);
      p += 3;
      const lastBlock = (bh & 1) !== 0;
      const blockType = (bh >>> 1) & 3;
      const blockSize = bh >>> 3;
      if (blockSize > ZSTD_MAX_BLOCK) fail("E-STREAM-TRUNCATED", `Zstd block size ${blockSize} exceeds 128 KiB.`);

      if (blockType === 0) {
        // Raw block
        if (p + blockSize > len) fail("E-STREAM-TRUNCATED", "Zstd raw block truncated.");
        grow(o + blockSize);
        out.set(src.subarray(p, p + blockSize), o);
        o += blockSize;
        p += blockSize;
      } else if (blockType === 1) {
        // RLE block
        if (p >= len) fail("E-STREAM-TRUNCATED", "Zstd RLE block truncated.");
        const byteVal = src[p++]!;
        grow(o + blockSize);
        out.fill(byteVal, o, o + blockSize);
        o += blockSize;
      } else if (blockType === 2) {
        // Compressed block
        const blockOutStart = o;
        const blockEnd = p + blockSize;
        if (blockEnd > len) fail("E-STREAM-TRUNCATED", "Zstd compressed block truncated.");

        // 1. Literals section
        if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "Zstd literals header truncated.");
        const lh0 = src[p]!;
        const litType = lh0 & 3;
        const sizeFmt = (lh0 >>> 2) & 3;
        let literals: Uint8Array;
        if (litType === 0 || litType === 1) {
          let regenSize: number;
          if (sizeFmt === 0 || sizeFmt === 2) {
            regenSize = lh0 >>> 3;
            p += 1;
          } else if (sizeFmt === 1) {
            if (p + 2 > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd literals size truncated.");
            regenSize = (lh0 >>> 4) | (src[p + 1]! << 4);
            p += 2;
          } else {
            if (p + 3 > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd literals size truncated.");
            regenSize = (lh0 >>> 4) | (src[p + 1]! << 4) | (src[p + 2]! << 12);
            p += 3;
          }
          if (regenSize > ZSTD_MAX_BLOCK) fail("E-STREAM-TRUNCATED", `Zstd literals regenerated size ${regenSize} exceeds 128 KiB.`);
          if (litType === 0) {
            if (p + regenSize > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd raw literals truncated.");
            literals = src.subarray(p, p + regenSize);
            p += regenSize;
          } else {
            if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "Zstd RLE literal truncated.");
            literals = new Uint8Array(regenSize);
            literals.fill(src[p++]!);
          }
        } else {
          let regenSize: number;
          let compSize: number;
          const singleStream = sizeFmt === 0;
          if (sizeFmt === 0 || sizeFmt === 1) {
            if (p + 3 > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd compressed literals header truncated.");
            const v = lh0 | (src[p + 1]! << 8) | (src[p + 2]! << 16);
            regenSize = (v >>> 4) & 0x3ff;
            compSize = (v >>> 14) & 0x3ff;
            p += 3;
          } else if (sizeFmt === 2) {
            if (p + 4 > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd compressed literals header truncated.");
            const v = (lh0 | (src[p + 1]! << 8) | (src[p + 2]! << 16) | (src[p + 3]! << 24)) >>> 0;
            regenSize = (v >>> 4) & 0x3fff;
            compSize = (v >>> 18) & 0x3fff;
            p += 4;
          } else {
            if (p + 5 > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd compressed literals header truncated.");
            const vLo = (lh0 | (src[p + 1]! << 8) | (src[p + 2]! << 16) | (src[p + 3]! << 24)) >>> 0;
            regenSize = (vLo >>> 4) & 0x3ffff;
            compSize = ((vLo >>> 22) | (src[p + 4]! << 10)) & 0x3ffff;
            p += 5;
          }
          const litEnd = p + compSize;
          if (litEnd > blockEnd || regenSize > ZSTD_MAX_BLOCK) fail("E-STREAM-TRUNCATED", "Zstd compressed literals overflow block.");
          let huff: HuffTable;
          if (litType === 2) {
            const parsed = readHuffTable(src, p, litEnd);
            huff = parsed.table;
            prevHuff = huff;
            p = parsed.next;
          } else {
            if (!prevHuff) fail("E-STREAM-TRUNCATED", "Zstd treeless literals without prior Huffman table.");
            huff = prevHuff;
          }
          literals = new Uint8Array(regenSize);
          if (singleStream) {
            decodeHuffStream(src, p, litEnd, huff, literals, 0, regenSize);
          } else {
            if (p + 6 > litEnd || regenSize < 4) fail("E-STREAM-TRUNCATED", "Zstd 4-stream jump table truncated.");
            const s1 = src[p]! | (src[p + 1]! << 8);
            const s2 = src[p + 2]! | (src[p + 3]! << 8);
            const s3 = src[p + 4]! | (src[p + 5]! << 8);
            const d0 = p + 6;
            const d1 = d0 + s1;
            const d2 = d1 + s2;
            const d3 = d2 + s3;
            const chunk = (regenSize + 3) >>> 2;
            if (d3 > litEnd || chunk * 3 > regenSize) fail("E-STREAM-TRUNCATED", "Zstd 4-stream jump table exceeds literals.");
            decodeHuffStream(src, d0, d1, huff, literals, 0, chunk);
            decodeHuffStream(src, d1, d2, huff, literals, chunk, chunk);
            decodeHuffStream(src, d2, d3, huff, literals, chunk * 2, chunk);
            decodeHuffStream(src, d3, litEnd, huff, literals, chunk * 3, regenSize - chunk * 3);
          }
          p = litEnd;
        }

        // 2. Sequences section
        if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "Zstd sequences count truncated.");
        let numSeq = src[p++]!;
        if (numSeq >= 128 && numSeq < 255) {
          if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "Zstd 2-byte sequence count truncated.");
          numSeq = ((numSeq - 128) << 8) + src[p++]!;
        } else if (numSeq === 255) {
          if (p + 2 > blockEnd) fail("E-STREAM-TRUNCATED", "Zstd 3-byte sequence count truncated.");
          numSeq = src[p]! + (src[p + 1]! << 8) + 0x7f00;
          p += 2;
        }

        if (numSeq === 0) {
          grow(o + literals.length);
          out.set(literals, o);
          o += literals.length;
        } else {
          if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "Zstd sequence compression modes truncated.");
          const modes = src[p++]!;
          if ((modes & 3) !== 0) fail("E-STREAM-TRUNCATED", "Zstd sequence reserved mode bits set.");
          const [defLL, defOF, defML] = getDefaultFse();
          const loadTable = (mode: number, def: FseTable, prev: FseTable | undefined, maxSym: number, maxLog: number): FseTable => {
            if (mode === 0) return def;
            if (mode === 1) {
              if (p >= blockEnd) fail("E-STREAM-TRUNCATED", "Zstd RLE sequence symbol truncated.");
              const sym = src[p++]!;
              if (sym > maxSym) fail("E-STREAM-TRUNCATED", `Zstd RLE symbol ${sym} exceeds max ${maxSym}.`);
              return makeRleFse(sym);
            }
            if (mode === 2) {
              const parsed = readFseTable(src, p, blockEnd, maxSym, maxLog);
              p = parsed.next;
              return parsed.table;
            }
            if (!prev) fail("E-STREAM-TRUNCATED", "Zstd repeat sequence table without prior table.");
            return prev;
          };
          const llTab = (prevLL = loadTable((modes >>> 6) & 3, defLL, prevLL, 35, 9));
          const ofTab = (prevOF = loadTable((modes >>> 4) & 3, defOF, prevOF, 31, 8));
          const mlTab = (prevML = loadTable((modes >>> 2) & 3, defML, prevML, 52, 9));

          let bitPos = initRevBits(src, p, blockEnd);
          const take = (n: number): number => {
            if (n === 0) return 0;
            if (n > bitPos) fail("E-STREAM-TRUNCATED", "Zstd sequence bitstream underflow.");
            if (n > 24) {
              const hi = take(n - 16);
              const lo = take(16);
              return hi * 65536 + lo;
            }
            bitPos -= n;
            return readRevBits(src, p, bitPos, n);
          };

          let llState = take(llTab.log);
          let ofState = take(ofTab.log);
          let mlState = take(mlTab.log);
          let litOff = 0;

          for (let i = 0; i < numSeq; i++) {
            const llCode = llTab.sym[llState]!;
            const ofCode = ofTab.sym[ofState]!;
            const mlCode = mlTab.sym[mlState]!;
            if (llCode > 35 || ofCode > 31 || mlCode > 52) fail("E-STREAM-TRUNCATED", "Zstd sequence code out of range.");

            const ofVal = (ofCode === 31 ? 2147483648 : 1 << ofCode) + take(ofCode);
            const matchLen = ML_BASE[mlCode]! + take(ML_BITS[mlCode]!);
            const litLen = LL_BASE[llCode]! + take(LL_BITS[llCode]!);

            if (i < numSeq - 1) {
              llState = llTab.base[llState]! + take(llTab.bits[llState]!);
              mlState = mlTab.base[mlState]! + take(mlTab.bits[mlState]!);
              ofState = ofTab.base[ofState]! + take(ofTab.bits[ofState]!);
            }

            let offset: number;
            if (ofVal > 3) {
              offset = ofVal - 3;
              rep[2] = rep[1]!;
              rep[1] = rep[0]!;
              rep[0] = offset;
            } else {
              const idx = ofVal - 1 + (litLen === 0 ? 1 : 0);
              offset = idx === 3 ? rep[0]! - 1 : rep[idx]!;
              if (idx === 1) {
                rep[1] = rep[0]!;
                rep[0] = offset;
              } else if (idx >= 2) {
                rep[2] = rep[1]!;
                rep[1] = rep[0]!;
                rep[0] = offset;
              }
            }

            if (litOff + litLen > literals.length) fail("E-STREAM-TRUNCATED", "Zstd sequence literal length exceeds literals.");
            if (o - blockOutStart + litLen + matchLen > ZSTD_MAX_BLOCK) {
              fail("E-STREAM-TRUNCATED", "Zstd compressed block regenerated size exceeds 128 KiB.");
            }
            grow(o + litLen + matchLen);
            if (litLen > 0) {
              out.set(literals.subarray(litOff, litOff + litLen), o);
              litOff += litLen;
              o += litLen;
            }
            if (offset <= 0 || offset > o - frameStart) fail("E-STREAM-TRUNCATED", "Zstd match offset out of bounds.");
            if (matchLen > 0) {
              if (offset >= matchLen) {
                out.copyWithin(o, o - offset, o - offset + matchLen);
                o += matchLen;
              } else {
                let m = o - offset;
                for (let k = 0; k < matchLen; k++) out[o++] = out[m++]!;
              }
            }
          }
          if (bitPos !== 0) fail("E-STREAM-TRUNCATED", "Zstd sequence bitstream trailing bits.");
          const rem = literals.length - litOff;
          if (rem > 0) {
            if (o - blockOutStart + rem > ZSTD_MAX_BLOCK) {
              fail("E-STREAM-TRUNCATED", "Zstd compressed block regenerated size exceeds 128 KiB.");
            }
            grow(o + rem);
            out.set(literals.subarray(litOff), o);
            o += rem;
          }
        }
        p = blockEnd;
      } else {
        fail("E-STREAM-TRUNCATED", "Zstd reserved block type encountered.");
      }
      if (lastBlock) break;
    }

    if (frameContentSize >= 0 && o - frameStart !== frameContentSize) {
      fail("E-STREAM-TRUNCATED", `Zstd frame produced ${o - frameStart} bytes, expected ${frameContentSize}.`);
    }
    if (hasChecksum) {
      if (p + 4 > len) fail("E-STREAM-TRUNCATED", "Zstd content checksum truncated.");
      p += 4;
    }
  }
  if (expectedSize !== undefined && expectedSize >= 0 && o !== expectedSize) {
    fail("E-STREAM-TRUNCATED", `Zstd decompressed ${o} bytes, expected ${expectedSize}.`);
  }
  return out.subarray(0, o);
}

let codecsRegistered = false;
function ensureCodecs(): void {
  if (!codecsRegistered) {
    setCompressionCodec(CompressionType.LZ4_FRAME, {
      decode: decodeLz4Frame,
      encode: () => fail("E-CAPABILITY", "LZ4 ArrowStream encoding is not implemented."),
    });
    setCompressionCodec(CompressionType.ZSTD, {
      decode: decompressZstd,
      encode: () => fail("E-CAPABILITY", "Zstd ArrowStream encoding is not implemented."),
    });
    codecsRegistered = true;
  }
}

// ---- Formatting helpers -----------------------------------------------------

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
  const extName = field.metadata?.get("ARROW:extension:name");
  if (extName === "clickhouse.opaque") {
    const extMeta = field.metadata?.get("ARROW:extension:metadata");
    const opaqueText = extMeta && extMeta.length > 0 ? extMeta : "clickhouse.opaque";
    const expBase = expected?.kind === "nullable" ? expected.inner : expected;
    const dtype: ChDtype = { kind: "opaque", text: opaqueText };
    if (field.nullable) {
      return {
        dtype: { kind: "nullable", inner: dtype },
        typeText: `Nullable(${opaqueText})`,
        matchedExpected: expBase?.kind === "opaque" && expBase.text === opaqueText && expected?.kind === "nullable",
      };
    }
    return {
      dtype,
      typeText: opaqueText,
      matchedExpected: expBase?.kind === "opaque" && expBase.text === opaqueText && expected?.kind !== "nullable",
    };
  }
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
      if (expBase?.kind === "opaque" || expBase?.kind === "json") {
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

interface DictSegment {
  readonly start: number;
  readonly end: number;
  readonly dec: DecodedArrowColumn;
}

interface CachedDictDec {
  readonly storage: ColumnStorage;
  readonly extraBuffers?: readonly ArrayBuffer[];
  readonly segments: readonly DictSegment[];
}

function findDictSegment(segments: readonly DictSegment[], code: number): number {
  let lo = 0;
  let hi = segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (segments[mid]!.start <= code) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function foldDictValidity(
  totalLen: number,
  codes: Int8Array | Int16Array | Int32Array,
  validity: Uint8Array | undefined,
  isDictValid: (code: number) => boolean,
): { readonly validity?: Uint8Array; readonly nullCount: number } {
  const out = new Uint8Array((totalLen + 7) >> 3);
  let nulls = 0;
  for (let r = 0; r < totalLen; r++) {
    if (!isValidBit(validity, r)) {
      nulls++;
      continue;
    }
    const code = codes[r]!;
    if (code < 0 || !isDictValid(code)) {
      nulls++;
      continue;
    }
    out[r >> 3]! |= 1 << (r & 7);
  }
  return nulls === 0 ? { nullCount: 0 } : { validity: out, nullCount: nulls };
}

const EMPTY_U8 = /* @__PURE__ */ new Uint8Array(0);

function sliceBitmap(src: Uint8Array, start: number, len: number): Uint8Array {
  if (len === 0) return EMPTY_U8;
  if ((start & 7) === 0) return src.subarray(start >> 3, (start + len + 7) >> 3);
  const out = new Uint8Array((len + 7) >> 3);
  for (let i = 0; i < len; i++) {
    const s = start + i;
    if (((src[s >> 3]! >> (s & 7)) & 1) === 1) out[i >> 3]! |= 1 << (i & 7);
  }
  return out;
}

function sliceValidity(
  batch: FlBatch,
  start: number,
  len: number,
): { readonly validity?: Uint8Array; readonly nullCount: number } {
  if (batch.nullCount === 0 || len === 0 || !batch.validity || batch.validity.byteLength === 0) {
    return { nullCount: 0 };
  }
  const src = batch.validity;
  let nullCount = 0;
  for (let i = 0; i < len; i++) {
    const s = start + i;
    if (((src[s >> 3]! >> (s & 7)) & 1) === 0) nullCount++;
  }
  if (nullCount === 0) return { nullCount: 0 };
  return { validity: sliceBitmap(src, start, len), nullCount };
}

/** Return a logical view of `[start, end)` from a Flechette batch (zero-copy when unshifted). */
function sliceFlBatch(arrowType: any, batch: FlBatch, start: number, end: number): FlBatch {
  if (start === 0 && end === batch.length) return batch;
  const len = end - start;
  const tid = arrowType.typeId as number;
  if (tid === Type.Null) return { length: len, nullCount: len };

  const val = sliceValidity(batch, start, len);
  const base = val.validity ? { length: len, nullCount: val.nullCount, validity: val.validity } : { length: len, nullCount: 0 };

  if (tid === Type.Dictionary) {
    return {
      ...base,
      values: (batch.values as NumericTypedArray).subarray(start, end),
      ...(batch.dictionary ? { dictionary: batch.dictionary } : {}),
    };
  }
  if (tid === Type.Bool) {
    return { ...base, values: batch.values ? sliceBitmap(batch.values as Uint8Array, start, len) : EMPTY_U8 };
  }
  if (tid === Type.Int || tid === Type.Float || tid === Type.Date || tid === Type.Timestamp) {
    return { ...base, values: (batch.values as NumericTypedArray).subarray(start, end) };
  }
  if (tid === Type.Decimal) {
    const bw = Number(arrowType.bitWidth);
    const stride = bw === 256 ? 4 : bw === 128 ? 2 : 1;
    return { ...base, values: (batch.values as NumericTypedArray).subarray(start * stride, end * stride) };
  }
  if (tid === Type.FixedSizeBinary) {
    const stride = Number(arrowType.stride);
    return { ...base, values: (batch.values as Uint8Array).subarray(start * stride, end * stride) };
  }
  if (tid === Type.Utf8 || tid === Type.LargeUtf8 || tid === Type.Binary || tid === Type.LargeBinary) {
    return { ...base, offsets: batch.offsets!.subarray(start, end + 1), values: batch.values };
  }
  if (tid === Type.List || tid === Type.LargeList || tid === Type.Map) {
    return { ...base, offsets: batch.offsets!.subarray(start, end + 1), ...(batch.children ? { children: batch.children } : {}) };
  }
  if (tid === Type.Struct) {
    const fields = arrowType.children as readonly FlField[];
    return { ...base, children: fields.map((f, idx) => sliceFlBatch(f.type, batch.children![idx]!, start, end)) };
  }
  fail("E-CAPABILITY", `Unsupported Arrow data type id ${tid}.`);
}

function decodeArrowBatches(
  arrowType: any,
  batches: readonly FlBatch[],
  totalLen: number,
  dtype: ChDtype,
  dictCache?: ReadonlyMap<bigint, CachedDictDec>,
): DecodedArrowColumn {
  const { validity, nullCount } = mergeValidity(batches, totalLen);
  const base = unwrapDtype(dtype);
  const tid = arrowType.typeId as number;

  // Dictionary (LowCardinality)
  if (tid === Type.Dictionary) {
    const idxType = arrowType.indices;
    const idxBits = idxType.bitWidth as 8 | 16 | 32;
    const idxCtor = idxBits === 8 ? Int8Array : idxBits === 16 ? Int16Array : Int32Array;
    const cachedDict = dictCache?.get(BigInt(arrowType.id ?? 0));
    if (batches.length === 0 || totalLen === 0) {
      const emptyStorage = cachedDict ? cachedDict.storage : decodeArrowBatches(arrowType.dictionary, [], 0, base).storage;
      return {
        storage: { kind: "dictionary", codes: new idxCtor(0), dictionary: emptyStorage },
        nullCount: 0,
        readValue: () => null,
      };
    }

    const codes =
      cachedDict || batches.every((b) => b.dictionary && b.dictionary.data[0] === batches[batches.length - 1]!.dictionary!.data[0])
        ? (idxBits === 8 ? concatTyped(batches, totalLen, Int8Array) : idxBits === 16 ? concatTyped(batches, totalLen, Int16Array) : concatTyped(batches, totalLen, Int32Array))
        : null;

    if (cachedDict && codes) {
      const segs = cachedDict.segments;
      if (segs.length === 1) {
        const dec = segs[0]!.dec;
        const folded = dec.validity
          ? foldDictValidity(totalLen, codes, validity, (code) => isValidBit(dec.validity, code))
          : { validity, nullCount };
        return {
          storage: { kind: "dictionary", codes, dictionary: dec.storage },
          ...(folded.validity ? { validity: folded.validity } : {}),
          nullCount: folded.nullCount,
          ...(cachedDict.extraBuffers?.length ? { extraBuffers: cachedDict.extraBuffers } : {}),
          readValue: (row) => {
            const code = codes[row]!;
            if (dec.validity && !isValidBit(dec.validity, code)) return null;
            return dec.readValue(code);
          },
        };
      }
      const seg0End = segs[0]!.end;
      const hasSegValidity = segs.some((s) => s.dec.validity !== undefined);
      const folded = hasSegValidity
        ? foldDictValidity(totalLen, codes, validity, (code) => {
            const seg = segs[code < seg0End ? 0 : findDictSegment(segs, code)]!;
            const local = code - seg.start;
            return !seg.dec.validity || isValidBit(seg.dec.validity, local);
          })
        : { validity, nullCount };
      return {
        storage: { kind: "dictionary", codes, dictionary: cachedDict.storage },
        ...(folded.validity ? { validity: folded.validity } : {}),
        nullCount: folded.nullCount,
        ...(cachedDict.extraBuffers?.length ? { extraBuffers: cachedDict.extraBuffers } : {}),
        readValue: (row) => {
          const code = codes[row]!;
          const seg = segs[code < seg0End ? 0 : findDictSegment(segs, code)]!;
          const local = code - seg.start;
          if (seg.dec.validity && !isValidBit(seg.dec.validity, local)) return null;
          return seg.dec.readValue(local);
        },
      };
    }

    // ClickHouse sends delta dictionaries: the last batch's dictionary holds all entries in order.
    // If a producer sends independent replacement dictionaries, merge them and offset each batch's codes.
    const lastDict = batches[batches.length - 1]!.dictionary!;

    let finalCodes: Int8Array | Int16Array | Int32Array;
    let dictBatches: readonly FlBatch[];
    let dictLen: number;

    if (codes) {
      finalCodes = codes;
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
        for (let i = 0; i < b.length; i++) wideCodes[rowOff + i] = src[i]! < 0 ? -1 : src[i]! + dictOff;
        for (const db of d.data) allDictBatches.push(db);
        rowOff += b.length;
        dictOff += d.length;
      }
      finalCodes = wideCodes;
      dictBatches = allDictBatches;
      dictLen = dictOff;
    }

    const dictDec = decodeArrowBatches(arrowType.dictionary, dictBatches, dictLen, base);
    const extra = new Set<ArrayBuffer>();
    if (dictDec.validity) extra.add(dictDec.validity.buffer as ArrayBuffer);
    if (dictDec.extraBuffers) for (const buf of dictDec.extraBuffers) extra.add(buf);
    const folded = dictDec.validity
      ? foldDictValidity(totalLen, finalCodes, validity, (code) => isValidBit(dictDec.validity, code))
      : { validity, nullCount };

    return {
      storage: { kind: "dictionary", codes: finalCodes, dictionary: dictDec.storage },
      ...(folded.validity ? { validity: folded.validity } : {}),
      nullCount: folded.nullCount,
      ...(extra.size ? { extraBuffers: [...extra] } : {}),
      readValue: (row) => {
        const code = finalCodes[row]!;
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
      if (srcOff.length <= b.length) {
        fail("E-STREAM-TRUNCATED", `Arrow List offsets buffer length ${srcOff.length} is shorter than batch length + 1 (${b.length + 1}).`);
      }
      const startOff = Number(srcOff[0]!);
      const endOff = Number(srcOff[b.length]!);
      const child = b.children![0]!;
      if (startOff < 0 || endOff < startOff || endOff > child.length) {
        fail("E-STREAM-TRUNCATED", `Arrow List offsets [${startOff}, ${endOff}] out of bounds for child length ${child.length}.`);
      }
      const sliceLen = endOff - startOff;
      if (sliceLen > 0) {
        childBatches.push(sliceFlBatch(itemField.type, child, startOff, endOff));
      }
      let prev = startOff;
      for (let i = 1; i <= b.length; i++) {
        const cur = Number(srcOff[i]!);
        if (cur < prev || cur > endOff) {
          fail("E-STREAM-TRUNCATED", `Arrow List offsets are not monotonic at index ${i}.`);
        }
        prev = cur;
        mergedOffsets[rowPos + i] = elemPos + (cur - startOff);
      }
      rowPos += b.length;
      elemPos += sliceLen;
    }
    const childDec = decodeArrowBatches(itemField.type, childBatches, elemPos, itemDtype, dictCache);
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
      if (srcOff.length <= b.length) {
        fail("E-STREAM-TRUNCATED", `Arrow Map offsets buffer length ${srcOff.length} is shorter than batch length + 1 (${b.length + 1}).`);
      }
      const startOff = Number(srcOff[0]!);
      const endOff = Number(srcOff[b.length]!);
      const entriesBatch = b.children![0]!;
      const keyBatch = entriesBatch.children![0]!;
      const valBatch = entriesBatch.children![1]!;
      if (startOff < 0 || endOff < startOff || endOff > entriesBatch.length || endOff > keyBatch.length || endOff > valBatch.length) {
        fail("E-STREAM-TRUNCATED", `Arrow Map offsets [${startOff}, ${endOff}] out of bounds for entries length ${entriesBatch.length}.`);
      }
      const sliceLen = endOff - startOff;
      if (sliceLen > 0) {
        keyBatches.push(sliceFlBatch(keyField.type, keyBatch, startOff, endOff));
        valBatches.push(sliceFlBatch(valField.type, valBatch, startOff, endOff));
      }
      let prev = startOff;
      for (let i = 1; i <= b.length; i++) {
        const cur = Number(srcOff[i]!);
        if (cur < prev || cur > endOff) {
          fail("E-STREAM-TRUNCATED", `Arrow Map offsets are not monotonic at index ${i}.`);
        }
        prev = cur;
        mergedOffsets[rowPos + i] = entryPos + (cur - startOff);
      }
      rowPos += b.length;
      entryPos += sliceLen;
    }
    const keyDec = decodeArrowBatches(keyField.type, keyBatches, entryPos, keyDtype, dictCache);
    const valDec = decodeArrowBatches(valField.type, valBatches, entryPos, valDtype, dictCache);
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
      return decodeArrowBatches(f.type, childBatches, totalLen, elDtype, dictCache);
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

interface ArrowSchemaCache {
  readonly cols: readonly ResultColumn[];
  readonly finalMeta: ResultMeta;
  readonly hasDicts: boolean;
}

function typeHasDictionary(arrowType: any): boolean {
  if (!arrowType) return false;
  if (arrowType.typeId === Type.Dictionary) return true;
  if (Array.isArray(arrowType.children)) {
    for (const c of arrowType.children) if (typeHasDictionary(c?.type)) return true;
  }
  return false;
}

function parseArrowParts(data: Uint8Array | Uint8Array[], label: string): ReturnType<typeof tableFromIPC> {
  ensureCodecs();
  try {
    return tableFromIPC(data, { useBigInt: true, useDecimalInt: true, useDate: false });
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/compression|codec|zstd/i.test(msg)) {
      fail("E-CAPABILITY", `${label} decompression failed: ${msg}`);
    }
    fail("E-STREAM-TRUNCATED", `${label} decode failed: ${msg}`);
  }
}

function resolveArrowSchema(
  schemaMsg: Uint8Array,
  meta: ResultMeta,
  expected: readonly ResultColumn[] | undefined,
): ArrowSchemaCache {
  const flTable = parseArrowParts([schemaMsg], "ArrowStream");
  const expectedByName = expected ? new Map(expected.map((c) => [c.name, c])) : undefined;
  const fields = flTable.schema.fields as unknown as readonly FlField[];
  const cols: ResultColumn[] = [];
  let hasDicts = false;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    if (!hasDicts && typeHasDictionary(f.type)) hasDicts = true;
    const exp = expectedByName?.get(f.name);
    const resolved = resolveField(f, exp?.dtype);
    cols.push({ name: f.name, typeText: resolved.typeText, dtype: resolved.dtype });
  }
  const drift = computeSchemaDrift(expected, cols);
  const finalMeta: ResultMeta = drift ? { ...meta, schemaDrift: drift } : meta;
  return { cols, finalMeta, hasDicts };
}

function buildArrowTable(
  flTable: ReturnType<typeof tableFromIPC>,
  schemaCache: ArrowSchemaCache | undefined,
  meta: ResultMeta,
  expected: readonly ResultColumn[] | undefined,
  dictCache?: ReadonlyMap<bigint, CachedDictDec>,
): Table {
  const numRows = flTable.numRows;
  const fields = flTable.schema.fields as unknown as readonly FlField[];
  const expectedByName = !schemaCache && expected ? new Map(expected.map((c) => [c.name, c])) : undefined;
  const colInits: ColumnInit[] = [];
  const actualCols: ResultColumn[] | undefined = schemaCache ? undefined : [];

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const flCol = flTable.getChildAt(i) as unknown as { readonly data: readonly FlBatch[] };
    let info: ResultColumn;
    if (schemaCache && i < schemaCache.cols.length) {
      info = schemaCache.cols[i]!;
    } else {
      const exp = expectedByName?.get(f.name);
      const resolved = resolveField(f, exp?.dtype);
      info = { name: f.name, typeText: resolved.typeText, dtype: resolved.dtype };
      actualCols!.push(info);
    }
    const decoded = decodeArrowBatches(f.type, flCol.data, numRows, info.dtype, dictCache);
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

  let finalMeta: ResultMeta;
  if (schemaCache) {
    finalMeta = schemaCache.finalMeta;
  } else {
    const drift = computeSchemaDrift(expected, actualCols!);
    finalMeta = drift ? { ...meta, schemaDrift: drift } : meta;
  }
  return new TableImpl(numRows, colInits, finalMeta) as unknown as Table;
}

function decodeArrowIpc(
  bytes: Uint8Array,
  meta: ResultMeta,
  expected: readonly ResultColumn[] | undefined,
  label: string,
): Table {
  const flTable = parseArrowParts(bytes, label);
  return buildArrowTable(flTable, undefined, meta, expected);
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

export interface ArrowFileColumnMeta {
  readonly name: string;
  readonly typeText: string;
  readonly dtype: ChDtype;
  readonly nullable: boolean;
  readonly extension?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface ArrowFileMeta {
  readonly version: number;
  readonly columns: readonly ArrowFileColumnMeta[];
  readonly schemaMetadata?: Readonly<Record<string, string>>;
  readonly dictionaryBatchCount: number;
  readonly recordBatchCount: number;
  readonly numRows: number;
}

/** Read footer and schema metadata from an Apache Arrow IPC File (`ARROW1`) without decoding row payloads. */
export function readArrowFileMeta(bytes: Uint8Array): ArrowFileMeta {
  const bad = checkArrowFileFraming(bytes);
  if (bad) fail("E-STREAM-TRUNCATED", bad);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const footerLen = view.getInt32(bytes.byteLength - 10, true);
  const footerStart = bytes.byteLength - 10 - footerLen;
  const footerEnd = footerStart + footerLen;
  if (footerStart < 8 || footerEnd > bytes.byteLength) {
    fail("E-STREAM-TRUNCATED", "Arrow IPC file footer extends outside buffer.");
  }
  const tableRel = view.getUint32(footerStart, true);
  const table = footerStart + tableRel;
  if (table < footerStart || table + 4 > footerEnd) fail("E-STREAM-TRUNCATED", "Arrow IPC file footer table is invalid.");
  const vtable = table - view.getInt32(table, true);
  if (vtable < footerStart || vtable + 4 > footerEnd) fail("E-STREAM-TRUNCATED", "Arrow IPC file footer vtable is invalid.");
  const vtableLen = view.getUint16(vtable, true);
  const fieldOff = (idx: number): number => (4 + 2 * idx < vtableLen ? view.getUint16(vtable + 4 + 2 * idx, true) : 0);
  const verOff = fieldOff(0);
  const version = verOff && table + verOff + 2 <= footerEnd ? view.getInt16(table + verOff, true) : 0;

  const readBlocks = (idx: number): { readonly count: number; readonly rows: number } => {
    const off = fieldOff(idx);
    if (!off || table + off + 4 > footerEnd) return { count: 0, rows: 0 };
    const vec = table + off + view.getUint32(table + off, true);
    if (vec < footerStart || vec + 4 > footerEnd) return { count: 0, rows: 0 };
    const count = view.getUint32(vec, true);
    let rows = 0;
    const elemStart = vec + 4;
    if (elemStart + count * 24 > footerEnd) return { count, rows: 0 };
    if (idx === 3) {
      for (let i = 0; i < count; i++) {
        const bPos = elemStart + i * 24;
        const blockOffBig = view.getBigInt64(bPos, true);
        const metaLen = view.getInt32(bPos + 8, true);
        if (blockOffBig < 0n || metaLen < 4) continue;
        const blockOff = Number(blockOffBig);
        if (blockOff + metaLen > bytes.byteLength) continue;
        const hasCont = blockOff + 8 <= bytes.byteLength && view.getUint32(blockOff, true) === 0xffffffff;
        const msgStart = blockOff + (hasCont ? 8 : 4);
        const msgLen = hasCont ? view.getInt32(blockOff + 4, true) : metaLen - 4;
        if (msgLen > 0 && msgStart + msgLen <= bytes.byteLength) {
          const hdr = parseArrowMessageHeader(view, msgStart, msgLen);
          if (hdr?.batchRows !== undefined) rows += hdr.batchRows;
        }
      }
    }
    return { count, rows };
  };

  const dicts = readBlocks(2);
  const batches = readBlocks(3);

  // Extract schema message from start of file (right after 8-byte `ARROW1\0\0` magic header).
  if (bytes.byteLength < 16 || view.getUint32(8, true) !== 0xffffffff) {
    fail("E-STREAM-TRUNCATED", "Arrow IPC file is missing initial schema message.");
  }
  const schemaMetaLen = view.getInt32(12, true);
  if (schemaMetaLen <= 0 || 16 + schemaMetaLen > bytes.byteLength) {
    fail("E-STREAM-TRUNCATED", "Arrow IPC file schema message is truncated.");
  }
  const schemaMsg = bytes.subarray(8, 16 + schemaMetaLen);
  const flTable = parseArrowParts([schemaMsg], "Arrow IPC file");
  const fields = flTable.schema.fields as unknown as readonly FlField[];
  const columns: ArrowFileColumnMeta[] = fields.map((f) => {
    const resolved = resolveField(f);
    const metaObj = f.metadata && f.metadata.size > 0 ? Object.fromEntries(f.metadata.entries()) : undefined;
    const ext = f.metadata?.get("ARROW:extension:name");
    return Object.freeze({
      name: f.name,
      typeText: resolved.typeText,
      dtype: resolved.dtype,
      nullable: f.nullable,
      ...(ext ? { extension: ext } : {}),
      ...(metaObj ? { metadata: Object.freeze(metaObj) } : {}),
    });
  });
  const schemaMetaMap = (flTable.schema as { readonly metadata?: Map<string, string> | null }).metadata;
  const schemaMetadata = schemaMetaMap && schemaMetaMap.size > 0
    ? Object.freeze(Object.fromEntries(schemaMetaMap.entries()))
    : undefined;

  return Object.freeze({
    version,
    columns: Object.freeze(columns),
    ...(schemaMetadata ? { schemaMetadata } : {}),
    dictionaryBatchCount: dicts.count,
    recordBatchCount: batches.count,
    numRows: batches.rows,
  });
}

/** Decode an Apache Arrow IPC File (`.arrow` / `.feather`, `ARROW1` magic) into an immutable chdf `Table`. */
export function decodeArrowFile(
  bytes: Uint8Array,
  meta: ResultMeta,
  expected?: readonly ResultColumn[],
): Table {
  const bad = checkArrowFileFraming(bytes);
  if (bad) fail("E-STREAM-TRUNCATED", bad);
  return decodeArrowIpc(bytes, meta, expected, "Arrow IPC file");
}

// ---- Table -> ArrowStream IPC encoder (`Table.toArrow()`) -------------------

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
    case "json":
      return { typeId: Type.Utf8 };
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

  const fixed16 = (writeFn: (s: string, out: Uint8Array, off: number) => void): EncodedArrowCol | undefined => {
    if (readCell && base.kind === "uuid") {
      const out = new Uint8Array(length * 16);
      for (let i = 0; i < length; i++) {
        if (validity && !isValidBit(validity, i)) continue;
        const s = readCell(i) as string;
        if (s) writeFn(s, out, i * 16);
      }
      return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: out } };
    }
    if (storage.kind === "wide") {
      return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: new Uint8Array(storage.limbs.buffer, storage.limbs.byteOffset, length * 16) } };
    }
    if (storage.kind === "utf8") {
      const out = new Uint8Array(length * 16);
      for (let i = 0; i < length; i++) {
        if (validity && !isValidBit(validity, i)) continue;
        const s = decodeUtf8Slice(storage.bytes, Number(storage.offsets[i]!), Number(storage.offsets[i + 1]!));
        if (s) writeFn(s, out, i * 16);
      }
      return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: out } };
    }
    return undefined;
  };
  // UUID / IPv6: RFC-4122 / big-endian FixedSizeBinary(16).
  if (base.kind === "uuid" || base.kind === "ipv6") {
    const enc = fixed16(base.kind === "uuid" ? writeUuidBigEndian : writeIpv6Bytes);
    if (enc) return enc;
  }

  // Wide integers (Int128/UInt128/Int256/UInt256) stored as BigUint64Array limbs -> FixedSizeBinary.
  if (base.kind === "int" && base.bits > 64) {
    const limbs = (storage as { readonly kind: "wide"; readonly limbs: BigUint64Array }).limbs;
    const raw = new Uint8Array(limbs.buffer, limbs.byteOffset, limbs.byteLength);
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: raw } };
  }

  // IPv4: UInt32 (accepts both uint32 and utf8 text storage).
  if (base.kind === "ipv4" && storage.kind === "utf8") {
    const arr = new Uint32Array(length);
    for (let i = 0; i < length; i++) {
      if (validity && !isValidBit(validity, i)) continue;
      const s = decodeUtf8Slice(storage.bytes, Number(storage.offsets[i]!), Number(storage.offsets[i + 1]!));
      if (s) arr[i] = parseIpv4(s);
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: arr } };
  }

  // Enum8/Enum16: Int8/Int16 code (accepts both int8/int16 and utf8 label storage).
  if (base.kind === "enum" && storage.kind === "utf8") {
    const labelToCode = new Map<string, number>(base.members.map(([l, c]) => [l, c]));
    const arr = base.bits === 8 ? new Int8Array(length) : new Int16Array(length);
    for (let i = 0; i < length; i++) {
      if (validity && !isValidBit(validity, i)) continue;
      const s = decodeUtf8Slice(storage.bytes, Number(storage.offsets[i]!), Number(storage.offsets[i + 1]!));
      arr[i] = labelToCode.get(s) ?? 0;
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: arr } };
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
    else if (storage.kind === "int64") {
      days = new Int32Array(length);
      for (let i = 0; i < length; i++) days[i] = Number(storage.values[i]! / 86_400_000n);
    } else {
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

  // FixedString: emit FixedSizeBinary(stride), zero-copy when offsets are already uniform fixed-stride.
  if (base.kind === "string" && base.fixed !== undefined && storage.kind === "utf8") {
    const stride = base.fixed;
    const offsets = storage.offsets;
    let uniform = storage.bytes.byteLength >= length * stride && offsets.length >= length + 1 && Number(offsets[0]!) === 0;
    if (uniform) {
      for (let i = 0; i < length; i++) {
        if (Number(offsets[i + 1]!) !== (i + 1) * stride) {
          uniform = false;
          break;
        }
      }
    }
    if (uniform) {
      const values = storage.bytes.byteLength === length * stride ? storage.bytes : storage.bytes.subarray(0, length * stride);
      return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values } };
    }
    const out = new Uint8Array(length * stride);
    for (let i = 0; i < length; i++) {
      if (validity && !isValidBit(validity, i)) continue;
      const start = Number(offsets[i]!);
      const end = Number(offsets[i + 1]!);
      if (end > start) out.set(storage.bytes.subarray(start, Math.min(end, start + stride)), i * stride);
    }
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, values: out } };
  }

  // Plain Utf8
  if (storage.kind === "utf8") {
    const baseOff = length > 0 ? Number(storage.offsets[0]!) : 0;
    if (baseOff > 0) {
      const endOff = Number(storage.offsets[length]!);
      const isBig = storage.offsets instanceof BigInt64Array;
      const rebased = isBig ? new BigInt64Array(length + 1) : new Int32Array(length + 1);
      for (let i = 0; i <= length; i++) {
        if (isBig) (rebased as BigInt64Array)[i] = (storage.offsets[i] as bigint) - BigInt(baseOff);
        else (rebased as Int32Array)[i] = Number(storage.offsets[i]!) - baseOff;
      }
      return {
        type,
        nullable,
        batch: { type, length, nullCount, validity: valBuf, offsets: rebased, values: storage.bytes.subarray(baseOff, endOff) },
      };
    }
    const endOff = length > 0 ? Number(storage.offsets[length]!) : 0;
    const offsets = storage.offsets.length > length + 1 ? storage.offsets.subarray(0, length + 1) : storage.offsets;
    const values = endOff < storage.bytes.byteLength ? storage.bytes.subarray(0, endOff) : storage.bytes;
    return { type, nullable, batch: { type, length, nullCount, validity: valBuf, offsets, values } };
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
    for (let i = 0; i < n; i++) if (typeof values[i] === "string") arr[i] = parseIpv4(values[i] as string);
    return { type, nullable, batch: { type, length: n, nullCount, validity: valBuf, values: arr } };
  }
  if (base.kind === "ipv6") {
    const out = new Uint8Array(n * 16);
    for (let i = 0; i < n; i++) if (typeof values[i] === "string") writeIpv6Bytes(values[i] as string, out, i * 16);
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
  // JSON and default Utf8 string
  const isJson = base.kind === "json";
  const parts: Uint8Array[] = [];
  const offsets = new Int32Array(n + 1);
  let total = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    const b = v == null
      ? EMPTY_U8
      : encodeUtf8(isJson ? (typeof v === "string" ? v : JSON.stringify(toJsonFriendly(v, "unsafe"))) : String(v));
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

function encodeArrowIpc(table: Table, format: "stream" | "file"): Uint8Array {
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

  const ipc = tableToIPC({ schema: { fields, metadata: null }, children } as any, { format });
  if (!ipc) fail("E-INTERNAL", `Arrow ${format} encoding returned no bytes.`);
  return ipc;
}

/** Encode a chdf `Table` into standard Arrow IPC Stream bytes (with EOS marker). */
export function encodeArrowStream(table: Table): Uint8Array {
  return encodeArrowIpc(table, "stream");
}

/** Encode a chdf `Table` into an Apache Arrow IPC File (`.arrow` / `.feather`, `ARROW1` magic). */
export function encodeArrowFile(table: Table): Uint8Array {
  return encodeArrowIpc(table, "file");
}

// ---- Streaming Arrow IPC batch decoder (§9.4 rule 6) ------------------------

interface DictBatchMeta {
  readonly id: bigint;
  readonly isDelta: boolean;
  readonly version: number;
  readonly bodyLenPos: number;
  readonly deltaPos: number;
  readonly rbMetaPos: number;
}

function parseDictBatchMeta(msg: Uint8Array, metaLength: number): DictBatchMeta | null {
  const meta = 8;
  const metaEnd = meta + metaLength;
  if (metaEnd > msg.byteLength || metaLength < 4) return null;
  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  const table = meta + view.getUint32(meta, true);
  if (table < meta || table + 4 > metaEnd) return null;
  const vtable = table - view.getInt32(table, true);
  if (vtable < meta || vtable + 4 > metaEnd) return null;
  const vtableLen = view.getUint16(vtable, true);
  if (vtableLen < 4 || vtable + vtableLen > metaEnd) return null;
  const verOff = 4 < vtableLen ? view.getUint16(vtable + 4, true) : 0;
  const version = verOff && table + verOff + 2 <= metaEnd ? view.getInt16(table + verOff, true) : 0;
  // Message field 2 (`header` table offset) sits at vtable + 4 + 2 * 2 = vtable + 8.
  const f2 = 8 < vtableLen ? view.getUint16(vtable + 8, true) : 0;
  if (!f2 || table + f2 + 4 > metaEnd) return null;
  const bodyLenOff = 10 < vtableLen ? view.getUint16(vtable + 10, true) : 0;
  const bodyLenPos = bodyLenOff && table + bodyLenOff + 8 <= metaEnd ? table + bodyLenOff : 0;
  const dTable = table + f2 + view.getUint32(table + f2, true);
  if (dTable < meta || dTable + 4 > metaEnd) return null;
  const dVtable = dTable - view.getInt32(dTable, true);
  if (dVtable < meta || dVtable + 4 > metaEnd) return null;
  const dVtableLen = view.getUint16(dVtable, true);
  if (dVtableLen < 4 || dVtable + dVtableLen > metaEnd) return null;
  const idOff = 4 < dVtableLen ? view.getUint16(dVtable + 4, true) : 0;
  const dataOff = 6 < dVtableLen ? view.getUint16(dVtable + 6, true) : 0;
  const deltaOff = 8 < dVtableLen ? view.getUint16(dVtable + 8, true) : 0;
  const id = idOff && dTable + idOff + 8 <= metaEnd ? view.getBigInt64(dTable + idOff, true) : 0n;
  const deltaPos = deltaOff && dTable + deltaOff + 1 <= metaEnd ? dTable + deltaOff : 0;
  const isDelta = deltaPos ? view.getUint8(deltaPos) !== 0 : false;
  if (!dataOff || dTable + dataOff + 4 > metaEnd) return null;
  const rbMetaPos = dTable + dataOff + view.getUint32(dTable + dataOff, true);
  if (rbMetaPos < meta || rbMetaPos + 4 > metaEnd) return null;
  return { id, isDelta, version, bodyLenPos, deltaPos, rbMetaPos };
}

function makeZeroDictStub(msg: Uint8Array, metaLength: number, info: DictBatchMeta): Uint8Array | null {
  const meta = 8;
  const metaEnd = meta + metaLength;
  const stub = msg.slice(0, metaEnd);
  const view = new DataView(stub.buffer, stub.byteOffset, stub.byteLength);
  if (info.bodyLenPos) view.setBigInt64(info.bodyLenPos, 0n, true);
  if (info.deltaPos) stub[info.deltaPos] = 0;

  const rb = info.rbMetaPos;
  const rbVtable = rb - view.getInt32(rb, true);
  if (rbVtable < meta || rbVtable + 4 > metaEnd) return null;
  const rbVtableLen = view.getUint16(rbVtable, true);
  if (rbVtableLen < 4 || rbVtable + rbVtableLen > metaEnd) return null;
  const fieldOff = (idx: number): number => (4 + 2 * idx < rbVtableLen ? view.getUint16(rbVtable + 4 + 2 * idx, true) : 0);

  const fLen = fieldOff(0);
  if (fLen) {
    if (rb + fLen + 8 > metaEnd) return null;
    view.setBigInt64(rb + fLen, 0n, true);
  }

  const zeroVec = (fIdx: number, elemSize: number): boolean => {
    const f = fieldOff(fIdx);
    if (!f) return true;
    if (rb + f + 4 > metaEnd) return false;
    const vec = rb + f + view.getUint32(rb + f, true);
    if (vec < meta || vec + 4 > metaEnd) return false;
    const count = view.getInt32(vec, true);
    if (count < 0 || vec + 4 + count * elemSize > metaEnd) return false;
    stub.fill(0, vec + 4, vec + 4 + count * elemSize);
    return true;
  };

  if (!zeroVec(1, 16)) return null;
  if (!zeroVec(2, info.version < 3 ? 24 : 16)) return null;
  if (!zeroVec(4, 8)) return null;

  // Clear RecordBatch compression field (index 3 -> vtable + 10) if set.
  if (10 < rbVtableLen && view.getUint16(rbVtable + 10, true) !== 0) {
    view.setUint16(rbVtable + 10, 0, true);
  }
  return stub;
}

function clearDeltaFlagOnMsg(msg: Uint8Array, owned: boolean, info: DictBatchMeta): Uint8Array {
  if (!info.deltaPos || !info.isDelta) return msg;
  const out = owned ? msg : msg.slice();
  out[info.deltaPos] = 0;
  return out;
}

interface DictDecodeState {
  zeroStub: Uint8Array | null;
  pending: Uint8Array[];
  pendingHasBase: boolean;
  pendingOwned: boolean;
  pendingDeltaMeta: DictBatchMeta | undefined;
  fallbackMsgs: Uint8Array[] | undefined;
  hasCached: boolean;
  allFlBatches: FlBatch[];
  totalLen: number;
  segments: DictSegment[];
  decoded: CachedDictDec | undefined;
}

function syncDictField(
  arrowType: any,
  flBatch: FlBatch | undefined,
  dtype: ChDtype,
  dictStates: Map<bigint, DictDecodeState>,
  dictCacheMap: Map<bigint, CachedDictDec>,
  consumedIds: Set<bigint>,
): void {
  if (!arrowType || !flBatch) return;
  const tid = arrowType.typeId as number;
  const base = unwrapDtype(dtype);
  if (tid === Type.Dictionary) {
    const id = BigInt(arrowType.id ?? 0);
    const state = dictStates.get(id);
    if (state && state.pending.length > 0 && !consumedIds.has(id)) {
      consumedIds.add(id);
      const flDict = flBatch.dictionary;
      if (flDict) {
        const newBatches = flDict.data;
        const newLen = flDict.length;
        const newDec = decodeArrowBatches(arrowType.dictionary, newBatches, newLen, base);
        const extra = new Set<ArrayBuffer>();
        if (newDec.validity) extra.add(newDec.validity.buffer as ArrayBuffer);
        if (newDec.extraBuffers) for (const buf of newDec.extraBuffers) extra.add(buf);
        if (!state.hasCached || state.pendingHasBase) {
          state.allFlBatches = [...newBatches];
          state.totalLen = newLen;
          state.segments = [{ start: 0, end: newLen, dec: newDec }];
          state.decoded = {
            storage: newDec.storage,
            ...(extra.size ? { extraBuffers: [...extra] } : {}),
            segments: state.segments,
          };
          state.hasCached = true;
        } else {
          const start = state.totalLen;
          state.allFlBatches.push(...newBatches);
          state.totalLen += newLen;
          state.segments.push({ start, end: state.totalLen, dec: newDec });
          const merged = decodeArrowBatches(arrowType.dictionary, state.allFlBatches, state.totalLen, base);
          const mergedExtra = new Set<ArrayBuffer>(state.decoded?.extraBuffers ?? []);
          for (const buf of extra) mergedExtra.add(buf);
          buffersOfStorage(merged.storage, mergedExtra);
          if (merged.validity) mergedExtra.add(merged.validity.buffer as ArrayBuffer);
          if (merged.extraBuffers) for (const buf of merged.extraBuffers) mergedExtra.add(buf);
          state.decoded = {
            storage: merged.storage,
            ...(mergedExtra.size ? { extraBuffers: [...mergedExtra] } : {}),
            segments: state.segments,
          };
        }
        dictCacheMap.set(id, state.decoded);
      }
      if (!state.zeroStub) {
        state.fallbackMsgs = state.pendingHasBase ? [...state.pending] : [...(state.fallbackMsgs ?? []), ...state.pending];
      }
      state.pending.length = 0;
      state.pendingHasBase = false;
      state.pendingOwned = false;
      state.pendingDeltaMeta = undefined;
    }
    return;
  }
  if (tid === Type.List || tid === Type.LargeList || tid === Type.FixedSizeList) {
    const itemField = arrowType.children?.[0] as FlField | undefined;
    if (!itemField) return;
    const itemDtype = base.kind === "array" ? base.item : resolveField(itemField).dtype;
    syncDictField(itemField.type, flBatch.children?.[0], itemDtype, dictStates, dictCacheMap, consumedIds);
    return;
  }
  if (tid === Type.Map) {
    const entriesField = arrowType.children?.[0] as FlField | undefined;
    const entriesBatch = flBatch.children?.[0];
    if (!entriesField || !entriesBatch) return;
    const [keyField, valField] = entriesField.type.children as [FlField, FlField];
    const keyDtype = base.kind === "map" ? base.key : resolveField(keyField).dtype;
    const valDtype = base.kind === "map" ? base.value : resolveField(valField).dtype;
    syncDictField(keyField.type, entriesBatch.children?.[0], keyDtype, dictStates, dictCacheMap, consumedIds);
    syncDictField(valField.type, entriesBatch.children?.[1], valDtype, dictStates, dictCacheMap, consumedIds);
    return;
  }
  if (tid === Type.Struct) {
    const fields = arrowType.children as readonly FlField[] | undefined;
    if (!fields) return;
    for (let idx = 0; idx < fields.length; idx++) {
      const f = fields[idx]!;
      const elDtype = base.kind === "tuple" && base.elements[idx] ? base.elements[idx]!.dtype : resolveField(f).dtype;
      syncDictField(f.type, flBatch.children?.[idx], elDtype, dictStates, dictCacheMap, consumedIds);
    }
  }
}

export function createArrowBatchDecoder(meta: ResultMeta, expected?: readonly ResultColumn[]) {
  const chunks: Uint8Array[] = [];
  let head = 0;
  let headOff = 0;
  let totalBytes = 0;
  let streamPos = 0;
  const hdr8 = new Uint8Array(8);
  const hdr8Dv = new DataView(hdr8.buffer);
  let pendingMetaLen = 0;
  let pendingHdr: { readonly kind: string; readonly metaLength: number; readonly total: number } | null = null;

  let schemaMsg: Uint8Array | undefined;
  let schemaCache: ArrowSchemaCache | undefined;
  const dictStates = new Map<bigint, DictDecodeState>();
  const dictCacheMap = new Map<bigint, CachedDictDec>();
  const extraDicts: Uint8Array[] = [];
  let seenEos = false;
  let invalidMsg: string | undefined;

  const compactChunks = (): void => {
    if (head > 64 && head * 2 >= chunks.length) {
      chunks.splice(0, head);
      head = 0;
    }
  };

  const peekSpan = (n: number): { readonly buf: Uint8Array; readonly off: number } => {
    const first = chunks[head]!;
    if (first.byteLength - headOff >= n) {
      return { buf: first, off: headOff };
    }
    const out = n <= 8 ? hdr8 : new Uint8Array(n);
    let copied = 0;
    let ci = head;
    let co = headOff;
    while (copied < n) {
      const c = chunks[ci]!;
      const take = Math.min(n - copied, c.byteLength - co);
      out.set(c.subarray(co, co + take), copied);
      copied += take;
      ci++;
      co = 0;
    }
    return { buf: out, off: 0 };
  };

  const skipBytes = (n: number): void => {
    totalBytes -= n;
    let rem = n;
    while (rem > 0) {
      const c = chunks[head]!;
      const avail = c.byteLength - headOff;
      if (avail > rem) {
        headOff += rem;
        break;
      }
      rem -= avail;
      head++;
      headOff = 0;
    }
    compactChunks();
  };

  const takeBytes = (n: number): { readonly bytes: Uint8Array; readonly owned: boolean } => {
    const first = chunks[head]!;
    const avail = first.byteLength - headOff;
    if (avail >= n) {
      const slice = first.subarray(headOff, headOff + n);
      totalBytes -= n;
      if (avail > n) {
        headOff += n;
      } else {
        head++;
        headOff = 0;
        compactChunks();
      }
      return { bytes: slice, owned: false };
    }
    const out = new Uint8Array(n);
    let copied = 0;
    while (copied < n) {
      const c = chunks[head]!;
      const take = Math.min(n - copied, c.byteLength - headOff);
      out.set(c.subarray(headOff, headOff + take), copied);
      copied += take;
      if (take < c.byteLength - headOff) {
        headOff += take;
      } else {
        head++;
        headOff = 0;
      }
    }
    totalBytes -= n;
    compactChunks();
    return { bytes: out, owned: true };
  };

  return {
    push(chunk: Uint8Array): readonly Table[] {
      if (chunk.length === 0) return [];
      if (seenEos) {
        invalidMsg ??= "ArrowStream has trailing bytes after end-of-stream marker (§9.4 rule 6).";
        return [];
      }
      if (invalidMsg) return [];

      chunks.push(chunk);
      totalBytes += chunk.byteLength;
      const out: Table[] = [];

      for (;;) {
        if (pendingMetaLen === 0) {
          if (totalBytes < 8) break;
          const { buf: pBuf, off: pOff } = peekSpan(8);
          const dv = pBuf === hdr8 ? hdr8Dv : new DataView(pBuf.buffer, pBuf.byteOffset, pBuf.byteLength);
          if (dv.getUint32(pOff, true) !== 0xffffffff) {
            invalidMsg ??= `ArrowStream has invalid IPC framing at byte ${streamPos} (§9.4 rule 6).`;
            break;
          }
          const metaLength = dv.getInt32(pOff + 4, true);
          if (metaLength === 0) {
            const eosAt = streamPos;
            skipBytes(8);
            streamPos += 8;
            seenEos = true;
            if (totalBytes > 0) {
              invalidMsg ??= `ArrowStream has invalid IPC framing at byte ${eosAt} (§9.4 rule 6).`;
            }
            break;
          }
          if (metaLength < 0) {
            invalidMsg ??= `ArrowStream has invalid IPC framing at byte ${streamPos} (§9.4 rule 6).`;
            break;
          }
          pendingMetaLen = metaLength;
        }

        if (!pendingHdr) {
          const hdrTotal = 8 + pendingMetaLen;
          if (totalBytes < hdrTotal) break;
          const { buf: hBuf, off: hOff } = peekSpan(hdrTotal);
          const dv = new DataView(hBuf.buffer, hBuf.byteOffset, hBuf.byteLength);
          const hdr = parseArrowMessageHeader(dv, hOff + 8, pendingMetaLen);
          if (!hdr || hdr.bodyLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) {
            invalidMsg ??= `ArrowStream has invalid IPC framing at byte ${streamPos} (§9.4 rule 6).`;
            break;
          }
          const bodyLength = Number(hdr.bodyLengthBig);
          pendingHdr = { kind: hdr.kind, metaLength: pendingMetaLen, total: hdrTotal + bodyLength };
        }

        if (totalBytes < pendingHdr.total) break;

        const msgMetaLen = pendingHdr.metaLength;
        const msgKind = pendingHdr.kind;
        const msgTotal = pendingHdr.total;
        const { bytes: msg, owned } = takeBytes(msgTotal);
        streamPos += msgTotal;
        pendingMetaLen = 0;
        pendingHdr = null;

        if (msgKind === "schema") {
          schemaMsg = owned ? msg : msg.slice();
          schemaCache = undefined;
          dictStates.clear();
          dictCacheMap.clear();
          extraDicts.length = 0;
        } else if (msgKind === "dictionary") {
          const metaInfo = parseDictBatchMeta(msg, msgMetaLen);
          if (metaInfo) {
            let state = dictStates.get(metaInfo.id);
            if (!state) {
              state = {
                zeroStub: null,
                pending: [],
                pendingHasBase: false,
                pendingOwned: false,
                pendingDeltaMeta: undefined,
                fallbackMsgs: undefined,
                hasCached: false,
                allFlBatches: [],
                totalLen: 0,
                segments: [],
                decoded: undefined,
              };
              dictStates.set(metaInfo.id, state);
            }
            const kept = owned ? msg : msg.slice();
            const keptOwned = true;
            if (!metaInfo.isDelta) {
              state.pending = [kept];
              state.pendingHasBase = true;
              state.pendingOwned = keptOwned;
              state.pendingDeltaMeta = undefined;
              state.zeroStub ??= makeZeroDictStub(kept, msgMetaLen, metaInfo);
            } else if (state.pending.length > 0 && state.pendingHasBase) {
              state.pending.push(kept);
            } else {
              if (state.pending.length === 0) {
                state.pendingDeltaMeta = metaInfo;
                state.pendingOwned = keptOwned;
              }
              state.pending.push(kept);
              state.pendingHasBase = false;
            }
          } else {
            extraDicts.push(owned ? msg : msg.slice());
          }
        } else if (msgKind === "batch" && schemaMsg) {
          schemaCache ??= resolveArrowSchema(schemaMsg, meta, expected);
          if (!schemaCache.hasDicts) {
            const flTable = parseArrowParts([schemaMsg, msg], "ArrowStream");
            out.push(buildArrowTable(flTable, schemaCache, meta, expected));
          } else {
            const ipcParts: Uint8Array[] = [schemaMsg];
            for (const state of dictStates.values()) {
              if (state.pending.length > 0) {
                if (!state.pendingHasBase && state.hasCached && state.pendingDeltaMeta) {
                  state.pending[0] = clearDeltaFlagOnMsg(state.pending[0]!, state.pendingOwned, state.pendingDeltaMeta);
                  state.pendingDeltaMeta = undefined;
                }
                for (const d of state.pending) ipcParts.push(d);
              } else if (state.zeroStub) {
                ipcParts.push(state.zeroStub);
              } else if (state.fallbackMsgs) {
                for (const d of state.fallbackMsgs) ipcParts.push(d);
              }
            }
            for (const d of extraDicts) ipcParts.push(d);
            ipcParts.push(msg);

            const flTable = parseArrowParts(ipcParts, "ArrowStream");
            const fields = flTable.schema.fields as unknown as readonly FlField[];
            const consumedIds = new Set<bigint>();
            for (let i = 0; i < fields.length; i++) {
              const f = fields[i]!;
              const flCol = flTable.getChildAt(i) as unknown as { readonly data: readonly FlBatch[] };
              const dtype = i < schemaCache.cols.length ? schemaCache.cols[i]!.dtype : resolveField(f).dtype;
              syncDictField(f.type, flCol.data[0], dtype, dictStates, dictCacheMap, consumedIds);
            }
            out.push(buildArrowTable(flTable, schemaCache, meta, expected, dictCacheMap));
          }
        }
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

/** Streaming O(1)-memory Arrow IPC RecordBatch row counter for incremental `maxResultRows` enforcement. */
function createArrowRowCounter(): { push(chunk: Uint8Array): number } {
  let hdrAcc = new Uint8Array(0);
  let skipRemaining = 0;
  let totalRows = 0;
  let stopped = false;

  const appendHdr = (slice: Uint8Array): void => {
    const next = new Uint8Array(hdrAcc.length + slice.length);
    next.set(hdrAcc, 0);
    next.set(slice, hdrAcc.length);
    hdrAcc = next;
  };

  return {
    push(chunk: Uint8Array): number {
      if (stopped || chunk.byteLength === 0) return totalRows;
      let pos = 0;
      const len = chunk.byteLength;
      while (pos < len && !stopped) {
        if (skipRemaining > 0) {
          const avail = len - pos;
          if (avail <= skipRemaining) {
            skipRemaining -= avail;
            return totalRows;
          }
          pos += skipRemaining;
          skipRemaining = 0;
        }
        if (hdrAcc.length === 0 && len - pos >= 8) {
          const dv = new DataView(chunk.buffer, chunk.byteOffset + pos, len - pos);
          if (dv.getUint32(0, true) !== 0xffffffff) { stopped = true; break; }
          const metaLength = dv.getInt32(4, true);
          if (metaLength === 0) { stopped = true; break; }
          if (metaLength < 0) { stopped = true; break; }
          if (len - pos >= 8 + metaLength) {
            const hdr = parseArrowMessageHeader(dv, 8, metaLength);
            if (!hdr || hdr.bodyLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) { stopped = true; break; }
            if (hdr.batchRows !== undefined) totalRows += hdr.batchRows;
            pos += 8 + metaLength;
            skipRemaining = Number(hdr.bodyLengthBig);
            continue;
          }
        }
        if (hdrAcc.length < 8) {
          const take = Math.min(8 - hdrAcc.length, len - pos);
          appendHdr(chunk.subarray(pos, pos + take));
          pos += take;
          if (hdrAcc.length < 8) break;
        }
        const hDv = new DataView(hdrAcc.buffer, hdrAcc.byteOffset, hdrAcc.byteLength);
        if (hDv.getUint32(0, true) !== 0xffffffff) { stopped = true; break; }
        const metaLength = hDv.getInt32(4, true);
        if (metaLength <= 0) { stopped = true; break; }
        const need = 8 + metaLength;
        if (hdrAcc.length < need) {
          const take = Math.min(need - hdrAcc.length, len - pos);
          appendHdr(chunk.subarray(pos, pos + take));
          pos += take;
          if (hdrAcc.length < need) break;
        }
        const mDv = new DataView(hdrAcc.buffer, hdrAcc.byteOffset, hdrAcc.byteLength);
        const hdr = parseArrowMessageHeader(mDv, 8, metaLength);
        hdrAcc = new Uint8Array(0);
        if (!hdr || hdr.bodyLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) { stopped = true; break; }
        if (hdr.batchRows !== undefined) totalRows += hdr.batchRows;
        skipRemaining = Number(hdr.bodyLengthBig);
      }
      return totalRows;
    },
  };
}

// ---- Registration with core (`src/codec.ts`) --------------------------------

export const arrowCodec: ArrowCodec = Object.freeze({
  decode: decodeArrowStream,
  decodeFile: decodeArrowFile,
  encode: encodeArrowStream,
  encodeFile: encodeArrowFile,
  checkFraming: checkArrowFraming,
  supportsCompression: (kind: "lz4" | "zstd") => kind === "lz4" || kind === "zstd",
  createBatchDecoder: createArrowBatchDecoder,
  createRowCounter: createArrowRowCounter,
});

registerArrowCodec(arrowCodec);
