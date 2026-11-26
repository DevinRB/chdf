// E7: the candidate hash functions. Each takes the canonical bytes (a Uint8Array)
// and returns 128 bits as 32 lower-case hex digits. Each is synchronous, has no
// dependency, and is written the plain way: no candidate is tuned beyond what its
// reference description says. `size.mjs` measures each export on its own, so keep
// every function self-contained (no shared helpers).

/** The placeholder that src/plan.ts carried: two 64-bit FNV-1a passes, in BigInt. */
export function fnv1a64x2(bytes) {
  const mask = (1n << 64n) - 1n;
  const prime = 0x100000001b3n;
  const pass = (offset) => {
    let hash = offset;
    for (const byte of bytes) hash = ((hash ^ BigInt(byte)) * prime) & mask;
    return hash.toString(16).padStart(16, "0");
  };
  return pass(0xcbf29ce484222325n) + pass(0x84222325cbf29ce4n);
}

/** The same idea without BigInt: four 32-bit FNV-1a lanes, each started from a different basis. */
export function fnv1a32x4(bytes) {
  let a = 0x811c9dc5, b = 0x050c5d1f, c = 0x1c9dc581, d = 0x9dc5811c;
  for (let i = 0; i < bytes.length; i++) {
    const k = bytes[i];
    a = Math.imul(a ^ k, 0x01000193);
    b = Math.imul(b ^ k, 0x01000193);
    c = Math.imul(c ^ k, 0x01000193);
    d = Math.imul(d ^ k, 0x01000193);
  }
  let out = "";
  for (const h of [a, b, c, d]) out += (h >>> 0).toString(16).padStart(8, "0");
  return out;
}

/** cyrb128 (bryc, public domain), fed bytes instead of UTF-16 code units. Four chained 32-bit lanes. */
export function cyrb128(bytes) {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < bytes.length; i++) {
    const k = bytes[i];
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4; h2 ^= h1; h3 ^= h1; h4 ^= h1;
  let out = "";
  for (const h of [h1, h2, h3, h4]) out += (h >>> 0).toString(16).padStart(8, "0");
  return out;
}

/**
 * MurmurHash3_x86_128 (Austin Appleby, public domain), seed 0. The result is the
 * sixteen output bytes in the order the reference writes them, as hex: the same
 * string as `mmh3.mmh3_x86_128_digest(data).hex()`.
 */
export function murmur3x86(bytes) {
  const n = bytes.length;
  const blocks = n & ~15;
  let h1 = 0, h2 = 0, h3 = 0, h4 = 0, i = 0;
  for (; i < blocks; i += 16) {
    let k = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    k = Math.imul(k, 0x239b961b); k = (k << 15) | (k >>> 17); h1 ^= Math.imul(k, 0xab0e9789);
    h1 = (h1 << 19) | (h1 >>> 13); h1 = (Math.imul(h1 + h2, 5) + 0x561ccd1b) | 0;
    k = bytes[i + 4] | (bytes[i + 5] << 8) | (bytes[i + 6] << 16) | (bytes[i + 7] << 24);
    k = Math.imul(k, 0xab0e9789); k = (k << 16) | (k >>> 16); h2 ^= Math.imul(k, 0x38b34ae5);
    h2 = (h2 << 17) | (h2 >>> 15); h2 = (Math.imul(h2 + h3, 5) + 0x0bcaa747) | 0;
    k = bytes[i + 8] | (bytes[i + 9] << 8) | (bytes[i + 10] << 16) | (bytes[i + 11] << 24);
    k = Math.imul(k, 0x38b34ae5); k = (k << 17) | (k >>> 15); h3 ^= Math.imul(k, 0xa1e38b93);
    h3 = (h3 << 15) | (h3 >>> 17); h3 = (Math.imul(h3 + h4, 5) + 0x96cd1c35) | 0;
    k = bytes[i + 12] | (bytes[i + 13] << 8) | (bytes[i + 14] << 16) | (bytes[i + 15] << 24);
    k = Math.imul(k, 0xa1e38b93); k = (k << 18) | (k >>> 14); h4 ^= Math.imul(k, 0x239b961b);
    h4 = (h4 << 13) | (h4 >>> 19); h4 = (Math.imul(h4 + h1, 5) + 0x32ac3b17) | 0;
  }
  // The tail: up to fifteen bytes, little-endian into four words, mixed from the last word down.
  let k1 = 0, k2 = 0, k3 = 0, k4 = 0;
  for (let j = n - 1; j >= blocks; j--) {
    const at = j - blocks, shifted = bytes[j] << ((at & 3) << 3);
    if (at < 4) k1 ^= shifted; else if (at < 8) k2 ^= shifted; else if (at < 12) k3 ^= shifted; else k4 ^= shifted;
  }
  const rest = n - blocks;
  if (rest > 12) { k4 = Math.imul(k4, 0xa1e38b93); k4 = (k4 << 18) | (k4 >>> 14); h4 ^= Math.imul(k4, 0x239b961b); }
  if (rest > 8) { k3 = Math.imul(k3, 0x38b34ae5); k3 = (k3 << 17) | (k3 >>> 15); h3 ^= Math.imul(k3, 0xa1e38b93); }
  if (rest > 4) { k2 = Math.imul(k2, 0xab0e9789); k2 = (k2 << 16) | (k2 >>> 16); h2 ^= Math.imul(k2, 0x38b34ae5); }
  if (rest > 0) { k1 = Math.imul(k1, 0x239b961b); k1 = (k1 << 15) | (k1 >>> 17); h1 ^= Math.imul(k1, 0xab0e9789); }
  h1 ^= n; h2 ^= n; h3 ^= n; h4 ^= n;
  h1 = (h1 + h2 + h3 + h4) | 0; h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  const fmix = (h) => {
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
    return h ^ (h >>> 16);
  };
  h1 = fmix(h1); h2 = fmix(h2); h3 = fmix(h3); h4 = fmix(h4);
  h1 = (h1 + h2 + h3 + h4) | 0; h2 = (h2 + h1) | 0; h3 = (h3 + h1) | 0; h4 = (h4 + h1) | 0;
  let out = "";
  for (const h of [h1, h2, h3, h4]) {
    // Each word leaves in little-endian byte order.
    out += ((((h & 0xff) << 24) | ((h & 0xff00) << 8) | ((h >>> 8) & 0xff00) | (h >>> 24)) >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

/** MurmurHash3_x64_128, seed 0, in BigInt: the 64-bit variant, as `mmh3.mmh3_x64_128_digest(data).hex()`. */
export function murmur3x64(bytes) {
  const mask = (1n << 64n) - 1n;
  const c1 = 0x87c37b91114253d5n, c2 = 0x4cf5ad432745937fn;
  const rotl = (x, r) => ((x << r) | (x >> (64n - r))) & mask;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes.length;
  const blocks = n & ~15;
  let h1 = 0n, h2 = 0n;
  for (let i = 0; i < blocks; i += 16) {
    let k1 = view.getBigUint64(i, true), k2 = view.getBigUint64(i + 8, true);
    k1 = (k1 * c1) & mask; k1 = rotl(k1, 31n); k1 = (k1 * c2) & mask; h1 ^= k1;
    h1 = rotl(h1, 27n); h1 = (h1 + h2) & mask; h1 = (h1 * 5n + 0x52dce729n) & mask;
    k2 = (k2 * c2) & mask; k2 = rotl(k2, 33n); k2 = (k2 * c1) & mask; h2 ^= k2;
    h2 = rotl(h2, 31n); h2 = (h2 + h1) & mask; h2 = (h2 * 5n + 0x38495ab5n) & mask;
  }
  let k1 = 0n, k2 = 0n;
  for (let j = n - 1; j >= blocks; j--) {
    const at = j - blocks;
    if (at < 8) k1 ^= BigInt(bytes[j]) << BigInt(at * 8); else k2 ^= BigInt(bytes[j]) << BigInt((at - 8) * 8);
  }
  if (n - blocks > 8) { k2 = (k2 * c2) & mask; k2 = rotl(k2, 33n); k2 = (k2 * c1) & mask; h2 ^= k2; }
  if (n - blocks > 0) { k1 = (k1 * c1) & mask; k1 = rotl(k1, 31n); k1 = (k1 * c2) & mask; h1 ^= k1; }
  h1 ^= BigInt(n); h2 ^= BigInt(n);
  h1 = (h1 + h2) & mask; h2 = (h2 + h1) & mask;
  const fmix = (k) => {
    k ^= k >> 33n; k = (k * 0xff51afd7ed558ccdn) & mask;
    k ^= k >> 33n; k = (k * 0xc4ceb9fe1a85ec53n) & mask;
    return k ^ (k >> 33n);
  };
  h1 = fmix(h1); h2 = fmix(h2);
  h1 = (h1 + h2) & mask; h2 = (h2 + h1) & mask;
  const out = new DataView(new ArrayBuffer(16));
  out.setBigUint64(0, h1, true); out.setBigUint64(8, h2, true);
  return out.getBigUint64(0).toString(16).padStart(16, "0") + out.getBigUint64(8).toString(16).padStart(16, "0");
}

/** XXH32 (Yann Collet, BSD-2) run four times with seeds 0, 1, 2 and 3: `xxh32(data, seed).hexdigest()` joined. */
export function xxh32x4(bytes) {
  const P1 = 0x9e3779b1, P2 = 0x85ebca77, P3 = 0xc2b2ae3d, P4 = 0x27d4eb2f, P5 = 0x165667b1;
  const n = bytes.length;
  const read = (i) => bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
  let out = "";
  for (let seed = 0; seed < 4; seed++) {
    let i = 0, h;
    if (n >= 16) {
      let v1 = (seed + P1 + P2) | 0, v2 = (seed + P2) | 0, v3 = seed, v4 = (seed - P1) | 0;
      for (; i <= n - 16; i += 16) {
        v1 = (v1 + Math.imul(read(i), P2)) | 0; v1 = Math.imul((v1 << 13) | (v1 >>> 19), P1);
        v2 = (v2 + Math.imul(read(i + 4), P2)) | 0; v2 = Math.imul((v2 << 13) | (v2 >>> 19), P1);
        v3 = (v3 + Math.imul(read(i + 8), P2)) | 0; v3 = Math.imul((v3 << 13) | (v3 >>> 19), P1);
        v4 = (v4 + Math.imul(read(i + 12), P2)) | 0; v4 = Math.imul((v4 << 13) | (v4 >>> 19), P1);
      }
      h = (((v1 << 1) | (v1 >>> 31)) + ((v2 << 7) | (v2 >>> 25)) + ((v3 << 12) | (v3 >>> 20)) + ((v4 << 18) | (v4 >>> 14))) | 0;
    } else {
      h = (seed + P5) | 0;
    }
    h = (h + n) | 0;
    for (; i <= n - 4; i += 4) { h = (h + Math.imul(read(i), P3)) | 0; h = Math.imul((h << 17) | (h >>> 15), P4); }
    for (; i < n; i++) { h = (h + Math.imul(bytes[i], P5)) | 0; h = Math.imul((h << 11) | (h >>> 21), P1); }
    h ^= h >>> 15; h = Math.imul(h, P2);
    h ^= h >>> 13; h = Math.imul(h, P3);
    h ^= h >>> 16;
    out += (h >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

/** SHA-256 (FIPS 180-4) in plain JavaScript, cut to its first 128 bits. The reference point for collision resistance. */
export function sha256x128(bytes) {
  const K = [];
  const H = [];
  for (let candidate = 2; K.length < 64; candidate++) {
    let prime = true;
    for (let d = 2; d * d <= candidate; d++) if (candidate % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (H.length < 8) H.push(((Math.sqrt(candidate) % 1) * 4294967296) | 0);
    K.push(((Math.cbrt(candidate) % 1) * 4294967296) | 0);
  }
  const n = bytes.length;
  const padded = new Uint8Array(((n + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[n] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(n / 0x20000000));
  view.setUint32(padded.length - 4, n << 3);
  const w = new Int32Array(64);
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getInt32(at + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  let out = "";
  for (let i = 0; i < 4; i++) out += (H[i] >>> 0).toString(16).padStart(8, "0");
  return out;
}

/**
 * Not a candidate: a control that must fail. A 32-bit FNV-1a written out four
 * times has 128 bits of output and 32 bits of information, so the collision
 * test has to report it at full width, or the test proves nothing.
 */
export function control32(bytes) {
  let a = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) a = Math.imul(a ^ bytes[i], 0x01000193);
  return (a >>> 0).toString(16).padStart(8, "0").repeat(4);
}

/** The candidates, in the order the tables print them. */
export const candidates = { fnv1a64x2, fnv1a32x4, cyrb128, murmur3x86, murmur3x64, xxh32x4, sha256x128 };
