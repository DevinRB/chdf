// Pure-TS bounds-checked compression decoders shared by `@chdf/chdf/arrow` and `@chdf/chdf/parquet` (L4, L10).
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
