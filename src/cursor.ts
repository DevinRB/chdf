// Pure, compiler-free, zero-`node:*` lossless keyset cursor encoding & decoding (spec §5.2, §12.2; L5, L8, L10; ADR 0240).
// Shared by `src/result.ts` (`Table.nextCursor`), `src/frame.ts`, `src/local.ts`, `src/sealed.ts`, and `src/index.ts`.

import type { CursorValue, DateValue, DecimalValue, InstantValue } from "../spec/contracts.ts";
import { isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { fail } from "./errors.ts";

const B64URL_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const B64URL_REV = /* @__PURE__ */ (() => {
  const rev = new Int8Array(128).fill(-1);
  for (let i = 0; i < B64URL_ALPHA.length; i++) rev[B64URL_ALPHA.charCodeAt(i)] = i;
  return rev;
})();
const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const INT_STR_RE = /^-?\d+$/;

let cursorEnc: TextEncoder | undefined;
let cursorDec: TextDecoder | undefined;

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

function isPlainCursorObj(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function setDataProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function encodeScalar(value: unknown, key: string): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-TYPE", `Cursor key ${JSON.stringify(key)} cannot contain non-finite number ${String(value)}.`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "bigint") return { $t: "i", v: value.toString() };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) fail("E-TYPE", `Cursor key ${JSON.stringify(key)} cannot contain an invalid Date.`);
    return { $t: "d", v: value.toISOString() };
  }
  if (isDecimalValue(value)) return { $t: "dec", u: value.unscaled.toString(), s: value.scale };
  if (isInstantValue(value)) {
    return value.tz !== undefined
      ? { $t: "inst", t: value.ticks.toString(), p: value.precision, tz: value.tz }
      : { $t: "inst", t: value.ticks.toString(), p: value.precision };
  }
  if (isDateValue(value)) return { $t: "cd", d: value.days };
  fail("E-TYPE", `Cursor key ${JSON.stringify(key)} has unsupported value type for lossless cursor encoding.`);
}

export interface CursorValueFactories {
  readonly makeDecimal?: (unscaled: bigint, scale: number) => DecimalValue;
  readonly makeInstant?: (ticks: bigint, precision: number, timezone?: string) => InstantValue;
  readonly makeDate?: (days: number) => DateValue;
}

let registeredFactories: CursorValueFactories = {};

/** Register lossless value constructors from `src/result.ts` without introducing a circular runtime dependency. */
export function registerCursorFactories(factories: CursorValueFactories): void {
  registeredFactories = factories;
}

function decodeScalar(raw: unknown, key: string): CursorValue {
  if (raw === null || typeof raw === "boolean" || typeof raw === "string") return raw;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) fail("E-TYPE", `Cursor token contains non-finite number for key ${JSON.stringify(key)}.`);
    return raw;
  }
  if (!isPlainCursorObj(raw)) {
    fail("E-TYPE", `Cursor token contains unsupported value for key ${JSON.stringify(key)}.`);
  }
  const tag = raw["$t"];
  const keys = Object.keys(raw);
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `Cursor token contains forbidden key ${JSON.stringify(k)}.`);
  }
  if (tag === "i" && keys.length === 2 && typeof raw["v"] === "string" && INT_STR_RE.test(raw["v"])) {
    return BigInt(raw["v"]);
  }
  if (tag === "d" && keys.length === 2 && typeof raw["v"] === "string") {
    const dt = new Date(raw["v"]);
    if (Number.isNaN(dt.getTime())) fail("E-TYPE", `Cursor token contains invalid Date for key ${JSON.stringify(key)}.`);
    return dt;
  }
  if (
    tag === "dec" &&
    keys.length === 3 &&
    typeof raw["u"] === "string" &&
    INT_STR_RE.test(raw["u"]) &&
    typeof raw["s"] === "number" &&
    Number.isInteger(raw["s"]) &&
    raw["s"] >= 0 &&
    raw["s"] <= 76
  ) {
    if (!registeredFactories.makeDecimal) fail("E-INTERNAL", "Cursor DecimalValue factory is not registered.");
    return registeredFactories.makeDecimal(BigInt(raw["u"]), raw["s"]);
  }
  if (
    tag === "inst" &&
    (keys.length === 3 || keys.length === 4) &&
    typeof raw["t"] === "string" &&
    INT_STR_RE.test(raw["t"]) &&
    typeof raw["p"] === "number" &&
    Number.isInteger(raw["p"]) &&
    raw["p"] >= 0 &&
    raw["p"] <= 9 &&
    (keys.length === 3 || typeof raw["tz"] === "string")
  ) {
    if (!registeredFactories.makeInstant) fail("E-INTERNAL", "Cursor InstantValue factory is not registered.");
    return registeredFactories.makeInstant(BigInt(raw["t"]), raw["p"], typeof raw["tz"] === "string" ? raw["tz"] : undefined);
  }
  if (
    tag === "cd" &&
    keys.length === 2 &&
    typeof raw["d"] === "number" &&
    Number.isSafeInteger(raw["d"])
  ) {
    if (!registeredFactories.makeDate) fail("E-INTERNAL", "Cursor DateValue factory is not registered.");
    return registeredFactories.makeDate(raw["d"]);
  }
  fail("E-TYPE", `Cursor token contains unrecognized value tag for key ${JSON.stringify(key)}.`);
}

/** Encode a flat keyset cursor map into a lossless URL-safe base64url token (L5, L10, ADR 0240). */
export function encodeCursor(values: Readonly<Record<string, CursorValue>>): string {
  if (!isPlainCursorObj(values)) fail("E-TYPE", "encodeCursor() expects a plain object mapping sort keys to scalar values.");
  const keys = Object.keys(values);
  if (keys.length === 0) fail("E-TYPE", "encodeCursor() requires at least one sort key.");
  const encoded: Record<string, unknown> = {};
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k) || !k) fail("E-TYPE", `encodeCursor() rejects invalid key ${JSON.stringify(k)}.`);
    const v = values[k];
    if (v === undefined) fail("E-TYPE", `encodeCursor() key ${JSON.stringify(k)} cannot be undefined; use null for SQL NULL.`);
    setDataProp(encoded, k, encodeScalar(v, k));
  }
  const bytes = (cursorEnc ??= new TextEncoder()).encode(JSON.stringify({ v: 1, k: encoded }));
  return bytesToBase64Url(bytes);
}

/** Decode a versioned base64url cursor token back to a flat plain object with lossless scalar types (L5, L10, L11, ADR 0240). */
export function decodeCursor(token: string): Record<string, CursorValue> {
  if (typeof token !== "string" || !token) fail("E-TYPE", "decodeCursor() expects a non-empty base64url cursor string.");
  const bytes = base64UrlToBytes(token);
  if (!bytes) fail("E-TYPE", "Invalid cursor token: malformed base64url encoding.");
  let parsed: unknown;
  try {
    const text = (cursorDec ??= new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    fail("E-TYPE", "Invalid cursor token: payload is not valid UTF-8 JSON.");
  }
  if (!isPlainCursorObj(parsed)) fail("E-TYPE", "Invalid cursor token: expected an object envelope.");
  const topKeys = Object.keys(parsed);
  for (const k of topKeys) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `Invalid cursor token: forbidden key ${JSON.stringify(k)}.`);
  }
  if (parsed["v"] !== 1 || topKeys.length !== 2 || !isPlainCursorObj(parsed["k"])) {
    fail("E-TYPE", "Invalid cursor token: unsupported cursor envelope version or shape.");
  }
  const rawKeysObj = parsed["k"];
  const keyNames = Object.keys(rawKeysObj);
  if (keyNames.length === 0) fail("E-TYPE", "Invalid cursor token: cursor contains no sort keys.");
  const out: Record<string, CursorValue> = {};
  for (const k of keyNames) {
    if (FORBIDDEN_KEYS.has(k) || !k) fail("E-TYPE", `Invalid cursor token: forbidden key ${JSON.stringify(k)}.`);
    setDataProp(out, k, decodeScalar(rawKeysObj[k], k));
  }
  return out;
}
