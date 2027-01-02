// Pure-TS bounds-checked compression decoders shared by `@chdf/chdf/arrow`, `@chdf/chdf/parquet`, and `@chdf/chdf/lake` (L4, L10).
// Zero external dependencies, zero Wasm, zero `node:*` imports.

import { fail } from "./errors.ts";

// ---- Pure-JS bounds-checked LZ4 Frame decoder (for readonly=1 servers) ------

const LZ4_MAGIC = 0x184d2204;
const LZ4_MAX_OUT = 256 * 1024 * 1024;

/** Bounds-checked LZ4 Frame decompressor supporting ClickHouse's default `lz4_frame` Arrow buffers. */
export function decodeLz4Frame(src: Uint8Array): Uint8Array {
  const len = src.byteLength;
  if (len < 7) fail("E-STREAM-TRUNCATED", "LZ4 frame truncated in header.");
  const view = new DataView(src.buffer, src.byteOffset, len);
  if (view.getUint32(0, true) !== LZ4_MAGIC) fail("E-STREAM-TRUNCATED", "Invalid LZ4 frame magic.");
  const flg = src[4]!;
  if ((flg & 0xc0) !== 0x40 || (flg & 0x02) !== 0) fail("E-STREAM-TRUNCATED", "Invalid LZ4 frame FLG byte.");
  const bd = src[5]!;
  if ((bd & 0x8f) !== 0 || ((bd >>> 4) & 0x07) < 4) fail("E-STREAM-TRUNCATED", "Invalid LZ4 frame BD byte.");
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
    if (contentSize >= 0 && need > contentSize) fail("E-STREAM-TRUNCATED", `LZ4 output size ${need} exceeds content size ${contentSize}.`);
    if (need <= out.length) return;
    let cap = out.length || 256;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(Math.min(cap, contentSize >= 0 ? contentSize : LZ4_MAX_OUT));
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
  if (contentSize >= 0 && o !== contentSize) {
    fail("E-STREAM-TRUNCATED", `LZ4 frame produced ${o} bytes, expected ${contentSize}.`);
  }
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
export function decodeZstd(src: Uint8Array, expectedSize?: number): Uint8Array {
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

/**
 * Decode a raw LZ4 block of known uncompressed length (Parquet `LZ4_RAW` / Hadoop `LZ4` inner blocks).
 * Strictly bounds-checked: rejects truncated streams, invalid offsets, and output size mismatches.
 */
export function decodeLz4Block(src: Uint8Array, uncompressedSize: number): Uint8Array {
  if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || uncompressedSize > LZ4_MAX_OUT) {
    fail("E-STREAM-TRUNCATED", `Invalid LZ4 block uncompressed size ${uncompressedSize}.`);
  }
  const len = src.byteLength;
  if (uncompressedSize === 0) {
    if (len !== 0) fail("E-STREAM-TRUNCATED", "Non-empty LZ4 block for zero uncompressed size.");
    return new Uint8Array(0);
  }
  const out = new Uint8Array(uncompressedSize);
  let p = 0;
  let o = 0;
  while (p < len) {
    const token = src[p++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b = 255;
      while (b === 255) {
        if (p >= len) fail("E-STREAM-TRUNCATED", "LZ4 literal length truncated.");
        b = src[p++]!;
        litLen += b;
        if (o + litLen > uncompressedSize) fail("E-STREAM-TRUNCATED", "LZ4 literals exceed expected size.");
      }
    }
    if (p + litLen > len) fail("E-STREAM-TRUNCATED", "LZ4 literals extend past block end.");
    if (o + litLen > uncompressedSize) fail("E-STREAM-TRUNCATED", "LZ4 literals exceed expected size.");
    out.set(src.subarray(p, p + litLen), o);
    p += litLen;
    o += litLen;
    if (p >= len) break;
    if (p + 2 > len) fail("E-STREAM-TRUNCATED", "LZ4 match offset truncated.");
    const offset = src[p++]! | (src[p++]! << 8);
    if (offset === 0 || offset > o) fail("E-STREAM-TRUNCATED", "Invalid LZ4 match offset.");
    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      let b = 255;
      while (b === 255) {
        if (p >= len) fail("E-STREAM-TRUNCATED", "LZ4 match length truncated.");
        b = src[p++]!;
        matchLen += b;
        if (o + matchLen > uncompressedSize) fail("E-STREAM-TRUNCATED", "LZ4 match exceeds expected size.");
      }
    }
    if (o + matchLen > uncompressedSize) fail("E-STREAM-TRUNCATED", "LZ4 match exceeds expected size.");
    if (offset >= matchLen) {
      out.copyWithin(o, o - offset, o - offset + matchLen);
      o += matchLen;
    } else {
      let m = o - offset;
      for (let i = 0; i < matchLen; i++) out[o++] = out[m++]!;
    }
  }
  if (o !== uncompressedSize) {
    fail("E-STREAM-TRUNCATED", `LZ4 block produced ${o} bytes, expected ${uncompressedSize}.`);
  }
  return out;
}

/**
 * Decode Parquet deprecated `LZ4` codec payloads: accepts LZ4 Frame (`0x184d2204`),
 * Hadoop block-framed LZ4 (`[u32be decompLen][u32be compLen][rawBlock]...`), or raw LZ4 blocks.
 */
export function decodeLz4Hadoop(src: Uint8Array, uncompressedSize: number): Uint8Array {
  if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0 || uncompressedSize > LZ4_MAX_OUT) {
    fail("E-STREAM-TRUNCATED", `Invalid LZ4 uncompressed size ${uncompressedSize}.`);
  }
  const len = src.byteLength;
  if (uncompressedSize === 0 && len === 0) return new Uint8Array(0);
  if (len >= 4) {
    const view = new DataView(src.buffer, src.byteOffset, len);
    if (view.getUint32(0, true) === LZ4_MAGIC) {
      const decoded = decodeLz4Frame(src);
      if (decoded.byteLength !== uncompressedSize) {
        fail("E-STREAM-TRUNCATED", `LZ4 frame produced ${decoded.byteLength} bytes, expected ${uncompressedSize}.`);
      }
      return decoded;
    }
    if (len >= 8) {
      let p = 0;
      let totalOut = 0;
      let validFraming = true;
      const chunks: { readonly start: number; readonly end: number; readonly outLen: number }[] = [];
      while (p < len) {
        if (p + 8 > len) {
          validFraming = false;
          break;
        }
        const blockOut = view.getUint32(p, false);
        const blockIn = view.getUint32(p + 4, false);
        p += 8;
        if (blockOut === 0 || p + blockIn > len || totalOut + blockOut > uncompressedSize) {
          validFraming = false;
          break;
        }
        chunks.push({ start: p, end: p + blockIn, outLen: blockOut });
        p += blockIn;
        totalOut += blockOut;
      }
      if (validFraming && p === len && totalOut === uncompressedSize && chunks.length > 0) {
        const out = new Uint8Array(uncompressedSize);
        let o = 0;
        for (const c of chunks) {
          const block = decodeLz4Block(src.subarray(c.start, c.end), c.outLen);
          out.set(block, o);
          o += c.outLen;
        }
        return out;
      }
    }
  }
  return decodeLz4Block(src, uncompressedSize);
}

// ---- Pure-JS bounds-checked RFC 1951 Deflate & RFC 1952 GZIP decoders -------
// All lookup tables are lazily initialized so `core.gzip` and `arrow.gzip`
// (which never import these symbols) retain strictly +0 B tree-shaken overhead.

const DEFLATE_MAX_OUT = 256 * 1024 * 1024;
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

/** Options for pure-TS RFC 1951 deflate / RFC 1952 GZIP decompression. */
export interface InflateOptions {
  /** Maximum permitted decompressed byte length (default `256 * 1024 * 1024`). */
  readonly maxOutputBytes?: number;
}

interface DeflateLut {
  readonly maxBits: number;
  readonly lut: Uint16Array;
}

interface DeflateTables {
  readonly lenBase: Uint16Array;
  readonly lenExtra: Uint8Array;
  readonly distBase: Uint16Array;
  readonly distExtra: Uint8Array;
  readonly clOrder: Uint8Array;
  readonly fixedLit: DeflateLut;
  readonly fixedDist: DeflateLut;
}

let deflateTables: DeflateTables | undefined;
let crc32Table: Uint32Array | undefined;

function resolveMaxOut(options?: InflateOptions): number {
  const max = options?.maxOutputBytes ?? DEFLATE_MAX_OUT;
  if (!Number.isSafeInteger(max) || max < 0) {
    fail("E-VALUE", `Invalid maxOutputBytes: ${String(options?.maxOutputBytes)}.`);
  }
  return max;
}

function reverseBits(code: number, len: number): number {
  let rev = 0;
  for (let i = 0; i < len; i++) {
    rev = (rev << 1) | (code & 1);
    code >>>= 1;
  }
  return rev;
}

function buildDeflateLut(
  lengths: Uint8Array,
  offset: number,
  numSyms: number,
  allowEmpty: boolean,
  allowSingle: boolean,
): DeflateLut | null {
  const blCount = new Uint16Array(16);
  let maxBits = 0;
  let totalSyms = 0;
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[offset + i]!;
    if (l > 15) fail("E-VALUE", `Invalid deflate Huffman code length ${l}.`);
    if (l > 0) {
      blCount[l]!++;
      totalSyms++;
      if (l > maxBits) maxBits = l;
    }
  }
  if (maxBits === 0) {
    if (allowEmpty) return null;
    fail("E-VALUE", "Empty deflate Huffman tree.");
  }
  let left = 1;
  for (let bits = 1; bits <= maxBits; bits++) {
    left = (left << 1) - blCount[bits]!;
    if (left < 0) fail("E-VALUE", "Oversubscribed deflate Huffman tree.");
  }
  if (left > 0 && !(allowSingle && totalSyms === 1 && maxBits === 1)) {
    fail("E-VALUE", "Incomplete deflate Huffman tree.");
  }
  const nextCode = new Uint16Array(16);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }
  const size = 1 << maxBits;
  const lut = new Uint16Array(size);
  for (let sym = 0; sym < numSyms; sym++) {
    const len = lengths[offset + sym]!;
    if (len === 0) continue;
    const rev = reverseBits(nextCode[len]!++, len);
    const step = 1 << len;
    const entry = (sym << 4) | len;
    for (let idx = rev; idx < size; idx += step) lut[idx] = entry;
  }
  return { maxBits, lut };
}

function getDeflateTables(): DeflateTables {
  if (deflateTables) return deflateTables;
  const litLens = new Uint8Array(288);
  litLens.fill(8, 0, 144);
  litLens.fill(9, 144, 256);
  litLens.fill(7, 256, 280);
  litLens.fill(8, 280, 288);
  const distLens = new Uint8Array(32).fill(5);
  deflateTables = {
    lenBase: new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]),
    lenExtra: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]),
    distBase: new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]),
    distExtra: new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]),
    clOrder: new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]),
    fixedLit: buildDeflateLut(litLens, 0, 288, false, false)!,
    fixedDist: buildDeflateLut(distLens, 0, 32, false, false)!,
  };
  return deflateTables;
}

function crc32(buf: Uint8Array, start: number, end: number): number {
  let table = crc32Table;
  if (!table) {
    table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[i] = c >>> 0;
    }
    crc32Table = table;
  }
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = table[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function inflateRawAt(input: Uint8Array, startOffset: number, maxOut: number): { readonly out: Uint8Array; readonly consumed: number } {
  const len = input.byteLength;
  if (startOffset >= len) fail("E-VALUE", "Deflate stream truncated.");
  const tbl = getDeflateTables();
  let pos = startOffset;
  let bitBuf = 0;
  let bitLen = 0;

  const fill = (): void => {
    while (bitLen <= 24 && pos < len) {
      bitBuf |= input[pos++]! << bitLen;
      bitLen += 8;
    }
  };
  const needBits = (n: number): number => {
    if (bitLen < n) fill();
    if (bitLen < n) fail("E-VALUE", "Deflate stream truncated.");
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitLen -= n;
    return val;
  };
  const decodeSym = (tree: DeflateLut): number => {
    if (bitLen < tree.maxBits) fill();
    const entry = tree.lut[bitBuf & ((1 << tree.maxBits) - 1)]!;
    const codeLen = entry & 15;
    if (codeLen === 0 || codeLen > bitLen) {
      fail("E-VALUE", codeLen === 0 ? "Invalid deflate Huffman code." : "Deflate stream truncated.");
    }
    bitBuf >>>= codeLen;
    bitLen -= codeLen;
    return entry >>> 4;
  };

  let out = new Uint8Array(Math.min(Math.max((len - startOffset) * 2, 256), maxOut, 64 * 1024));
  let o = 0;
  const grow = (need: number): void => {
    if (need > maxOut) fail("E-VALUE", `Deflate output exceeds maxOutputBytes (${maxOut}).`);
    if (need <= out.length) return;
    let cap = out.length || 256;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(Math.min(cap, maxOut));
    next.set(out.subarray(0, o));
    out = next;
  };

  for (;;) {
    const bfinal = needBits(1);
    const btype = needBits(2);
    if (btype === 0) {
      // Stored block: drop padding bits and push buffered whole bytes back onto `pos`.
      const discard = bitLen & 7;
      if (discard > 0) {
        bitBuf >>>= discard;
        bitLen -= discard;
      }
      pos -= bitLen >>> 3;
      bitBuf = 0;
      bitLen = 0;
      if (pos + 4 > len) fail("E-VALUE", "Deflate stored block header truncated.");
      const blkLen = input[pos]! | (input[pos + 1]! << 8);
      const nlen = input[pos + 2]! | (input[pos + 3]! << 8);
      pos += 4;
      if (((blkLen ^ nlen) & 0xffff) !== 0xffff) fail("E-VALUE", "Invalid deflate stored block length complement.");
      if (pos + blkLen > len) fail("E-VALUE", "Deflate stored block truncated.");
      grow(o + blkLen);
      out.set(input.subarray(pos, pos + blkLen), o);
      o += blkLen;
      pos += blkLen;
    } else if (btype === 1 || btype === 2) {
      let litTree: DeflateLut;
      let distTree: DeflateLut | null;
      if (btype === 1) {
        litTree = tbl.fixedLit;
        distTree = tbl.fixedDist;
      } else {
        const numLit = needBits(5) + 257;
        const numDist = needBits(5) + 1;
        const numCl = needBits(4) + 4;
        if (numLit > 286 || numDist > 30) fail("E-VALUE", "Invalid deflate dynamic Huffman symbol counts.");
        const clLens = new Uint8Array(19);
        for (let i = 0; i < numCl; i++) clLens[tbl.clOrder[i]!] = needBits(3);
        const clTree = buildDeflateLut(clLens, 0, 19, false, false)!;
        const totalCodes = numLit + numDist;
        const codeLens = new Uint8Array(totalCodes);
        let i = 0;
        while (i < totalCodes) {
          const sym = decodeSym(clTree);
          if (sym < 16) {
            codeLens[i++] = sym;
          } else if (sym === 16) {
            if (i === 0) fail("E-VALUE", "Deflate repeat code length with no previous symbol.");
            const rep = 3 + needBits(2);
            if (i + rep > totalCodes) fail("E-VALUE", "Deflate code-length repeat overflows symbol count.");
            const prev = codeLens[i - 1]!;
            codeLens.fill(prev, i, i + rep);
            i += rep;
          } else {
            const rep = sym === 17 ? 3 + needBits(3) : 11 + needBits(7);
            if (i + rep > totalCodes) fail("E-VALUE", "Deflate zero-length repeat overflows symbol count.");
            i += rep;
          }
        }
        if (codeLens[256] === 0) fail("E-VALUE", "Deflate literal/length tree missing end-of-block symbol.");
        litTree = buildDeflateLut(codeLens, 0, numLit, false, true)!;
        distTree = buildDeflateLut(codeLens, numLit, numDist, true, true);
      }

      for (;;) {
        const sym = decodeSym(litTree);
        if (sym < 256) {
          grow(o + 1);
          out[o++] = sym;
        } else if (sym === 256) {
          break;
        } else if (sym <= 285) {
          const li = sym - 257;
          const lex = tbl.lenExtra[li]!;
          const matchLen = tbl.lenBase[li]! + (lex > 0 ? needBits(lex) : 0);
          if (!distTree) fail("E-VALUE", "Deflate back-reference without distance tree.");
          const dsym = decodeSym(distTree);
          if (dsym >= 30) fail("E-VALUE", `Invalid deflate distance code ${dsym}.`);
          const dex = tbl.distExtra[dsym]!;
          const dist = tbl.distBase[dsym]! + (dex > 0 ? needBits(dex) : 0);
          if (dist > o) fail("E-VALUE", `Deflate match distance ${dist} exceeds output size ${o}.`);
          grow(o + matchLen);
          if (dist >= matchLen) {
            out.copyWithin(o, o - dist, o - dist + matchLen);
            o += matchLen;
          } else {
            let m = o - dist;
            for (let k = 0; k < matchLen; k++) out[o++] = out[m++]!;
          }
        } else {
          fail("E-VALUE", `Invalid deflate length symbol ${sym}.`);
        }
      }
    } else {
      fail("E-VALUE", "Invalid deflate block type 3.");
    }
    if (bfinal === 1) break;
  }

  const resOut = o === 0 ? EMPTY_U8 : out.length > 4096 && o * 2 < out.length ? out.slice(0, o) : out.subarray(0, o);
  return { out: resOut, consumed: pos - (bitLen >>> 3) - startOffset };
}

const EMPTY_U8 = new Uint8Array(0);

/**
 * Pure-TS bounds-checked RFC 1951 raw DEFLATE decompressor.
 * Supports stored (`00`), fixed Huffman (`01`), and dynamic Huffman (`10`) blocks with
 * overlapping LZ77 copies, strict Huffman validation, and `maxOutputBytes` zip-bomb guard.
 */
export function inflateRaw(input: Uint8Array, options?: InflateOptions): Uint8Array {
  return inflateRawAt(input, 0, resolveMaxOut(options)).out;
}

/**
 * Pure-TS bounds-checked RFC 1952 GZIP decompressor.
 * Supports single- and multi-member streams, `FEXTRA`/`FNAME`/`FCOMMENT`/`FHCRC` headers,
 * IEEE CRC-32 validation, `ISIZE` mod 2^32 validation, and `maxOutputBytes` zip-bomb guard.
 */
export function gunzipSync(input: Uint8Array, options?: InflateOptions): Uint8Array {
  const maxOut = resolveMaxOut(options);
  const len = input.byteLength;
  if (len < 10) fail("E-VALUE", "GZIP stream truncated in header.");
  let p = 0;
  let totalOut = 0;
  let merged: Uint8Array | undefined;
  let memberCount = 0;

  while (p < len) {
    const memberStart = p;
    if (p + 10 > len) fail("E-VALUE", "GZIP member header truncated.");
    if (input[p] !== GZIP_MAGIC_0 || input[p + 1] !== GZIP_MAGIC_1) fail("E-VALUE", "Invalid GZIP magic bytes.");
    if (input[p + 2] !== 8) fail("E-VALUE", `Unsupported GZIP compression method ${input[p + 2]}.`);
    const flg = input[p + 3]!;
    if ((flg & 0xe0) !== 0) fail("E-VALUE", "Reserved GZIP header flag bit set.");
    p += 10;

    if ((flg & 0x04) !== 0) {
      if (p + 2 > len) fail("E-VALUE", "GZIP FEXTRA length truncated.");
      const xlen = input[p]! | (input[p + 1]! << 8);
      p += 2;
      if (p + xlen > len) fail("E-VALUE", "GZIP FEXTRA field truncated.");
      p += xlen;
    }
    if ((flg & 0x08) !== 0) {
      while (p < len && input[p] !== 0) p++;
      if (p >= len) fail("E-VALUE", "GZIP FNAME field not null-terminated.");
      p++;
    }
    if ((flg & 0x10) !== 0) {
      while (p < len && input[p] !== 0) p++;
      if (p >= len) fail("E-VALUE", "GZIP FCOMMENT field not null-terminated.");
      p++;
    }
    if ((flg & 0x02) !== 0) {
      if (p + 2 > len) fail("E-VALUE", "GZIP FHCRC truncated.");
      const expectedHdrCrc = input[p]! | (input[p + 1]! << 8);
      const actualHdrCrc = crc32(input, memberStart, p) & 0xffff;
      if (actualHdrCrc !== expectedHdrCrc) fail("E-VALUE", "GZIP header CRC-16 mismatch.");
      p += 2;
    }

    const { out, consumed } = inflateRawAt(input, p, maxOut - totalOut);
    p += consumed;
    if (p + 8 > len) fail("E-VALUE", "GZIP trailer truncated.");
    const expectedCrc = (input[p]! | (input[p + 1]! << 8) | (input[p + 2]! << 16) | (input[p + 3]! << 24)) >>> 0;
    const expectedSize = (input[p + 4]! | (input[p + 5]! << 8) | (input[p + 6]! << 16) | (input[p + 7]! << 24)) >>> 0;
    p += 8;

    const actualCrc = crc32(out, 0, out.byteLength);
    if (actualCrc !== expectedCrc) fail("E-VALUE", "GZIP CRC-32 mismatch.");
    if ((out.byteLength >>> 0) !== expectedSize) fail("E-VALUE", "GZIP ISIZE mismatch.");

    memberCount++;
    if (memberCount === 1 && p === len) return out;
    if (out.byteLength > 0) {
      const nextTotal = totalOut + out.byteLength;
      if (!merged) {
        merged = new Uint8Array(Math.min(Math.max(nextTotal * 2, 256), maxOut));
      } else if (nextTotal > merged.length) {
        let cap = merged.length || 256;
        while (cap < nextTotal) cap *= 2;
        const grown = new Uint8Array(Math.min(cap, maxOut));
        grown.set(merged.subarray(0, totalOut));
        merged = grown;
      }
      merged.set(out, totalOut);
      totalOut = nextTotal;
    }
  }

  if (totalOut === 0 || !merged) return EMPTY_U8;
  return merged.length > 4096 && totalOut * 2 < merged.length ? merged.slice(0, totalOut) : merged.subarray(0, totalOut);
}

/**
 * Pure-TS Apache Avro `deflate` block decompressor.
 * Delegates to `gunzipSync()` if bytes start with RFC 1952 GZIP magic (`0x1f 0x8b`,
 * which can never begin a valid raw RFC 1951 stream since `BTYPE=11` is reserved),
 * otherwise delegates to `inflateRaw()`.
 */
export function inflateAvroDeflate(input: Uint8Array, options?: InflateOptions): Uint8Array {
  if (input.byteLength >= 2 && input[0] === GZIP_MAGIC_0 && input[1] === GZIP_MAGIC_1) {
    return gunzipSync(input, options);
  }
  return inflateRaw(input, options);
}
