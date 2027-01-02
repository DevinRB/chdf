// Pure-TS shared cryptographic helpers (zero `node:*`, zero compiler, zero Arrow/Flechette, zero runtime deps; L10).
// Shared by `src/sealed.ts` and `src/receipt.ts`.

export { constantTimeEqualHex, hmacSha256Hex, sha256Bytes, sha256Hex } from "./sha256.ts";

const B64URL_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const B64URL_REV = /* @__PURE__ */ (() => {
  const rev = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64URL_ALPHA.length; i++) rev[B64URL_ALPHA.charCodeAt(i)] = i;
  return rev;
})();

let utf8Encoder: TextEncoder | undefined;

/** Encode a UTF-8 string into a freshly backed `Uint8Array<ArrayBuffer>` safe for WebCrypto APIs. */
export function encodeUtf8Buf(text: string): Uint8Array<ArrayBuffer> {
  const encoded = (utf8Encoder ??= new TextEncoder()).encode(text);
  const out = new Uint8Array(encoded.byteLength);
  out.set(encoded);
  return out;
}

/** Encode raw bytes as unpadded RFC 4648 base64url. */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  const n = bytes.length;
  for (let i = 0; i < n; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < n ? bytes[i + 1]! : 0;
    const b2 = i + 2 < n ? bytes[i + 2]! : 0;
    out += B64URL_ALPHA[b0 >>> 2]!;
    out += B64URL_ALPHA[((b0 & 3) << 4) | (b1 >>> 4)]!;
    if (i + 1 < n) out += B64URL_ALPHA[((b1 & 15) << 2) | (b2 >>> 6)]!;
    if (i + 2 < n) out += B64URL_ALPHA[b2 & 63]!;
  }
  return out;
}

/** Strictly decode unpadded RFC 4648 base64url bytes, returning `null` on invalid characters or non-zero trailing bits. */
export function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> | null {
  if (!text || !B64URL_RE.test(text) || text.length % 4 === 1) return null;
  const outLen = Math.floor((text.length * 3) / 4);
  const out = new Uint8Array(outLen);
  let pos = 0;
  for (let i = 0; i < text.length; i += 4) {
    const c0 = B64URL_REV[text.charCodeAt(i)] ?? -1;
    const c1 = B64URL_REV[text.charCodeAt(i + 1)] ?? -1;
    const c2 = i + 2 < text.length ? (B64URL_REV[text.charCodeAt(i + 2)] ?? -1) : -2;
    const c3 = i + 3 < text.length ? (B64URL_REV[text.charCodeAt(i + 3)] ?? -1) : -2;
    if (c0 < 0 || c1 < 0 || c2 === -1 || c3 === -1) return null;
    if (c2 < 0 && (c1 & 15) !== 0) return null;
    if (c3 < 0 && c2 >= 0 && (c2 & 3) !== 0) return null;
    out[pos++] = (c0 << 2) | (c1 >>> 4);
    if (c2 >= 0) out[pos++] = ((c1 & 15) << 4) | (c2 >>> 2);
    if (c3 >= 0) out[pos++] = ((c2 & 3) << 6) | c3;
  }
  return out;
}

/** Decode standard or URL-safe base64 with optional whitespace and padding. */
export function decodeBase64Flexible(text: string): Uint8Array<ArrayBuffer> | null {
  const cleaned = text.replace(/[\r\n\s]+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!cleaned || cleaned.length % 4 === 1) return null;
  const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + "=".repeat(4 - (cleaned.length % 4));
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) return null;
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Parse an even-length hexadecimal string into raw bytes, or `null` if invalid. */
export function parseHexBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export interface Ed25519PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
  readonly ext?: boolean;
  readonly key_ops?: readonly string[];
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
}

function isEd25519PublicJwkObject(v: unknown): v is Ed25519PublicJwk {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  const obj = v as Record<string, unknown>;
  if ("d" in obj && obj["d"] !== undefined) return false;
  return obj["kty"] === "OKP" && obj["crv"] === "Ed25519" && typeof obj["x"] === "string" && obj["x"].length > 0;
}

/** Import or pass through a WebCrypto Ed25519 public key from a CryptoKey, PEM, JWK, hex, base64/url string, or bytes. */
export async function resolveEd25519CryptoKey(
  publicKey: CryptoKey | Ed25519PublicJwk | string | Uint8Array,
  subtle: SubtleCrypto,
): Promise<CryptoKey | null> {
  if (typeof publicKey === "string") {
    const trimmed = publicKey.trim();
    if (!trimmed) return null;
    if (/BEGIN\s+[^\n-]*PRIVATE\s+KEY/i.test(trimmed)) return null;
    if (trimmed.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return null;
      }
      if (!isEd25519PublicJwkObject(parsed)) return null;
      return subtle.importKey(
        "jwk",
        {
          kty: "OKP",
          crv: "Ed25519",
          x: parsed.x,
          ...(parsed.ext !== undefined ? { ext: parsed.ext } : {}),
        },
        { name: "Ed25519" },
        false,
        ["verify"],
      );
    }
    const pemMatch = /^-----BEGIN PUBLIC KEY-----\s*([\s\S]+?)\s*-----END PUBLIC KEY-----$/.exec(trimmed);
    if (pemMatch) {
      const der = decodeBase64Flexible(pemMatch[1]!);
      if (!der || der.byteLength < 32) return null;
      return subtle.importKey("spki", der, { name: "Ed25519" }, false, ["verify"]);
    }
    if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
      const raw = parseHexBytes(trimmed);
      if (!raw || raw.byteLength !== 32) return null;
      return subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
    }
    if (/^[0-9a-fA-F]{88}$/.test(trimmed)) {
      const spki = parseHexBytes(trimmed);
      if (!spki) return null;
      return subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
    }
    const decoded = decodeBase64Flexible(trimmed);
    if (!decoded) return null;
    if (decoded.byteLength === 32) return subtle.importKey("raw", decoded, { name: "Ed25519" }, false, ["verify"]);
    if (decoded.byteLength >= 44) return subtle.importKey("spki", decoded, { name: "Ed25519" }, false, ["verify"]);
    return null;
  }
  if (publicKey instanceof Uint8Array) {
    const copy = new Uint8Array(publicKey.byteLength);
    copy.set(publicKey);
    if (copy.byteLength === 32) return subtle.importKey("raw", copy, { name: "Ed25519" }, false, ["verify"]);
    if (copy.byteLength >= 44) return subtle.importKey("spki", copy, { name: "Ed25519" }, false, ["verify"]);
    return null;
  }
  if (publicKey !== null && typeof publicKey === "object") {
    const proto: unknown = Object.getPrototypeOf(publicKey);
    if (proto === Object.prototype || proto === null) {
      if (!isEd25519PublicJwkObject(publicKey)) return null;
      return subtle.importKey(
        "jwk",
        {
          kty: "OKP",
          crv: "Ed25519",
          x: publicKey.x,
          ...(publicKey.ext !== undefined ? { ext: publicKey.ext } : {}),
        },
        { name: "Ed25519" },
        false,
        ["verify"],
      );
    }
    const candidate = publicKey as {
      readonly type?: unknown;
      readonly algorithm?: { readonly name?: unknown } | null;
      readonly usages?: unknown;
    };
    if (
      candidate.type === "public" &&
      candidate.algorithm !== null &&
      typeof candidate.algorithm === "object" &&
      typeof candidate.algorithm.name === "string" &&
      candidate.algorithm.name.toLowerCase() === "ed25519" &&
      Array.isArray(candidate.usages) &&
      candidate.usages.includes("verify")
    ) {
      return publicKey as CryptoKey;
    }
    return null;
  }
  return null;
}
