// Cryptographic analytical receipts & hash-chained audit ledger (`@chdf/chdf/receipt`, ADR 0256).
// Pure TypeScript, zero `node:*` imports, zero compiler, zero Arrow/Flechette, zero runtime dependencies (L10).

import type { ChDtype, ResultMeta, Schema, Table } from "../spec/contracts.ts";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  constantTimeEqualHex,
  encodeUtf8Buf,
  hmacSha256Hex,
  resolveEd25519CryptoKey,
  sha256Hex,
} from "./crypto-shared.ts";
import { civilDate, daysFromCivil, formatDecimal, isDateValue, isDecimalValue, isInstantValue, isValidUtf8, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";

/** Public Ed25519 JSON Web Key (RFC 8037) accepted by async receipt verification APIs. */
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

/** Genesis `prevHash` anchor for the first receipt in a hash chain (64 lowercase hex zeros). */
export const GENESIS_RECEIPT_HASH = "0".repeat(64);

const RECEIPT_VERSION = "1.1" as const;
const HASH_RE = /^[0-9a-f]{64}$/;
const STRICT_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))$/;
const MAX_DEPTH = 64;
const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const RECEIPT_KEYS = /* @__PURE__ */ new Set([
  "receiptVersion",
  "issuedAt",
  "prevHash",
  "decision",
  "tool",
  "tenantId",
  "keyId",
  "payload",
  "payloadHash",
  "receiptHash",
  "algorithm",
  "signature",
]);
const SIG_KEYS = /* @__PURE__ */ new Set(["alg", "keyId", "sig"]);

export type ReceiptAlgorithm = "none" | "hmac-sha256" | "ed25519";
export type ReceiptDecision = "ALLOW" | "REFUSE";

export interface ReceiptSignature {
  readonly alg: "hmac-sha256" | "ed25519";
  readonly keyId?: string;
  readonly sig: string;
}

export interface AnalyticalReceipt<TPayload = unknown> {
  readonly receiptVersion: "1.1";
  readonly issuedAt: string;
  readonly prevHash: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly keyId?: string;
  readonly payload: TPayload;
  readonly payloadHash: string;
  readonly receiptHash: string;
  readonly algorithm: ReceiptAlgorithm;
  readonly signature?: ReceiptSignature;
}

export interface CreateReceiptInput<TPayload = unknown> {
  readonly payload: TPayload;
  readonly issuedAt: string;
  readonly prevHash?: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly algorithm?: "none" | "hmac-sha256";
  readonly key?: string | Uint8Array;
  readonly keyId?: string;
}

export interface CreateReceiptAsyncInput<TPayload = unknown> {
  readonly payload: TPayload;
  readonly issuedAt: string;
  readonly prevHash?: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly algorithm?: ReceiptAlgorithm;
  readonly key?: string | Uint8Array;
  readonly privateKey?: CryptoKey;
  readonly keyId?: string;
}

export interface VerifyReceiptOptions {
  readonly key?: string | Uint8Array;
  readonly keyId?: string;
  readonly expectedPrevHash?: string;
  readonly expectedAlgorithm?: ReceiptAlgorithm;
  readonly requireSignature?: boolean;
}

export interface VerifyReceiptAsyncOptions extends VerifyReceiptOptions {
  readonly publicKey?: CryptoKey | Ed25519PublicJwk | string | Uint8Array;
}

export interface ReceiptVerificationResult {
  readonly ok: boolean;
  readonly receiptHash: string | null;
  readonly payloadHash: string | null;
  readonly algorithm: ReceiptAlgorithm | null;
  readonly signed: boolean;
  readonly signatureValid: boolean | null;
  readonly errors: readonly string[];
}

export interface VerifyReceiptChainOptions {
  readonly expectedGenesis?: string;
  readonly key?: string | Uint8Array;
  readonly keyId?: string;
  readonly expectedAlgorithm?: ReceiptAlgorithm;
  readonly requireSignature?: boolean;
  readonly requireMonotonicTime?: boolean;
}

export interface VerifyReceiptChainAsyncOptions extends VerifyReceiptChainOptions {
  readonly publicKey?: CryptoKey | Ed25519PublicJwk | string | Uint8Array;
}

export interface ReceiptChainFailure {
  readonly index: number;
  readonly errors: readonly string[];
}

export interface ReceiptChainVerificationResult {
  readonly ok: boolean;
  readonly count: number;
  readonly headHash: string;
  readonly failures: readonly ReceiptChainFailure[];
}

export interface ReceiptLedgerOptions {
  readonly genesisHash?: string;
  readonly algorithm?: ReceiptAlgorithm;
  readonly key?: string | Uint8Array;
  readonly privateKey?: CryptoKey;
  readonly publicKey?: CryptoKey | Ed25519PublicJwk | string | Uint8Array;
  readonly keyId?: string;
  readonly maxEntries?: number;
}

export interface ReceiptLedgerAppendInput<TPayload = unknown> {
  readonly payload: TPayload;
  readonly issuedAt: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
}

export interface ReceiptLedgerExport {
  readonly genesisHash: string;
  readonly headHash: string;
  readonly count: number;
  readonly receipts: readonly AnalyticalReceipt[];
}

export interface ReceiptLedger {
  readonly genesisHash: string;
  readonly headHash: () => string;
  readonly count: () => number;
  readonly append: <TPayload = unknown>(input: ReceiptLedgerAppendInput<TPayload>) => AnalyticalReceipt<TPayload>;
  readonly appendAsync: <TPayload = unknown>(input: ReceiptLedgerAppendInput<TPayload>) => Promise<AnalyticalReceipt<TPayload>>;
  readonly list: () => readonly AnalyticalReceipt[];
  readonly verify: (options?: VerifyReceiptChainOptions) => ReceiptChainVerificationResult;
  readonly verifyAsync: (options?: VerifyReceiptChainAsyncOptions) => Promise<ReceiptChainVerificationResult>;
  readonly export: () => ReceiptLedgerExport;
  readonly toNdjson: () => string;
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isPlain(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || proto === Object.prototype;
}

function isPlainObj(v: unknown): boolean {
  return isPlain(v);
}

function assertSingleLine(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.length || /[\0\r\n]/.test(value)) {
    fail("E-VALUE", `${label} must be a non-empty single-line string.`);
  }
  return value;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

/** Pure L10 strict RFC 3339 / ISO-8601 parser returning exact UTC epoch nanoseconds or `null`. */
function parseStrictIsoNs(value: string): bigint | null {
  const m = STRICT_ISO_RE.exec(value);
  if (!m) return null;
  const year = Number(m[1]!);
  const month = Number(m[2]!);
  const day = Number(m[3]!);
  const hour = Number(m[4]!);
  const minute = Number(m[5]!);
  const second = Number(m[6]!);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetSec = 0n;
  const tz = m[8]!;
  if (tz !== "Z") {
    const offH = Number(m[9]!);
    const offM = Number(m[10]!);
    if (offH > 23 || offM > 59) return null;
    const sign = tz[0] === "-" ? -1n : 1n;
    offsetSec = sign * BigInt(offH * 3600 + offM * 60);
  }

  const fracRaw = m[7] ?? "";
  const fracNs = fracRaw.length > 0 ? BigInt(fracRaw.padEnd(9, "0")) : 0n;
  const days = daysFromCivil(BigInt(year), BigInt(month), BigInt(day));
  const localSec = days * 86_400n + BigInt(hour * 3600 + minute * 60 + second);
  const utcSec = localSec - offsetSec;
  return utcSec * 1_000_000_000n + fracNs;
}

function assertIssuedAt(value: unknown, label = "issuedAt"): string {
  const s = assertSingleLine(value, label);
  if (parseStrictIsoNs(s) === null) {
    fail("E-VALUE", `${label} must be a valid strict ISO-8601 / RFC 3339 timestamp string, got ${JSON.stringify(s)}.`);
  }
  return s;
}

function assertHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    fail("E-VALUE", `${label} must be 64 lowercase hexadecimal characters.`);
  }
  return value;
}

function isValidKeyBytes(value: unknown): value is string | Uint8Array {
  if (typeof value === "string") return value.length > 0;
  return value instanceof Uint8Array && value.byteLength > 0;
}

function assertKeyBytes(value: unknown, label: string): string | Uint8Array {
  if (isValidKeyBytes(value)) return value;
  fail("E-TYPE", `${label} must be a non-empty string or Uint8Array.`);
}

function freezeTagged(obj: Record<string, unknown>): { readonly json: string; readonly frozen: Readonly<Record<string, unknown>> } {
  const keys = Object.keys(obj).sort(cmpStr);
  const jsonParts: string[] = [];
  const copy: Record<string, unknown> = {};
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    jsonParts.push(`${JSON.stringify(k)}:${JSON.stringify(v)}`);
    copy[k] = v;
  }
  return { json: `{${jsonParts.join(",")}}`, frozen: Object.freeze(copy) };
}

function canonicalAndClone(value: unknown, depth: number, seen: WeakSet<object>): { readonly json: string; readonly frozen: unknown } {
  if (depth > MAX_DEPTH) fail("E-VALUE", "Receipt payload exceeds maximum nesting depth.");
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { json: JSON.stringify(value), frozen: value };
  }
  if (typeof value === "number") {
    if (Number.isNaN(value)) return freezeTagged({ $chdf: "float", v: "NaN" });
    if (value === Infinity) return freezeTagged({ $chdf: "float", v: "Infinity" });
    if (value === -Infinity) return freezeTagged({ $chdf: "float", v: "-Infinity" });
    const norm = Object.is(value, -0) ? 0 : value;
    return { json: JSON.stringify(norm), frozen: norm };
  }
  if (typeof value === "bigint") {
    return freezeTagged({ $chdf: "bigint", v: value.toString() });
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) fail("E-VALUE", "Receipt payload contains a circular reference.");
    seen.add(value);
    try {
      const jsonParts: string[] = [];
      const frozenItems: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const el = value[i];
        if (el === undefined) fail("E-VALUE", "Receipt payload array contains an undefined value.");
        const sub = canonicalAndClone(el, depth + 1, seen);
        jsonParts.push(sub.json);
        frozenItems.push(sub.frozen);
      }
      return { json: `[${jsonParts.join(",")}]`, frozen: Object.freeze(frozenItems) };
    } finally {
      seen.delete(value);
    }
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      fail("E-VALUE", "Receipt payload contains an invalid Date value.");
    }
    return freezeTagged({ $chdf: "date", v: value.toISOString() });
  }
  if (value instanceof Uint8Array) {
    return freezeTagged({ $chdf: "bytes", v: bytesToBase64Url(value) });
  }
  if (value instanceof Map) {
    if (seen.has(value)) fail("E-VALUE", "Receipt payload contains a circular reference.");
    seen.add(value);
    try {
      const entries: { readonly keyJson: string; readonly valJson: string; readonly pair: readonly [unknown, unknown] }[] = [];
      for (const [k, v] of value.entries()) {
        if (k === undefined || v === undefined) {
          fail("E-VALUE", "Receipt payload Map contains an undefined key or value.");
        }
        const subK = canonicalAndClone(k, depth + 1, seen);
        const subV = canonicalAndClone(v, depth + 1, seen);
        entries.push({
          keyJson: subK.json,
          valJson: subV.json,
          pair: Object.freeze([subK.frozen, subV.frozen] as const),
        });
      }
      entries.sort((a, b) => cmpStr(a.keyJson, b.keyJson) || cmpStr(a.valJson, b.valJson));
      const entriesJson = `[${entries.map((e) => `[${e.keyJson},${e.valJson}]`).join(",")}]`;
      const frozenEntries = Object.freeze(entries.map((e) => e.pair));
      return {
        json: `{"$chdf":"map","entries":${entriesJson}}`,
        frozen: Object.freeze({ $chdf: "map", entries: frozenEntries }),
      };
    } finally {
      seen.delete(value);
    }
  }
  if (isDecimalValue(value)) {
    return freezeTagged({ $chdf: "decimal", scale: value.scale, v: formatDecimal(value.unscaled, value.scale) });
  }
  if (isInstantValue(value)) {
    if (value.tz !== undefined && typeof value.tz !== "string") {
      fail("E-VALUE", "Receipt payload InstantValue contains a non-string tz.");
    }
    const ns = value.ticks * 10n ** BigInt(9 - value.precision);
    return freezeTagged({
      $chdf: "instant",
      ns: ns.toString(),
      precision: value.precision,
      ...(value.tz !== undefined ? { tz: value.tz } : {}),
    });
  }
  if (isDateValue(value)) {
    return freezeTagged({ $chdf: "dateValue", days: value.days, iso: civilDate(BigInt(value.days)).text });
  }
  if (isPlain(value)) {
    if (seen.has(value)) fail("E-VALUE", "Receipt payload contains a circular reference.");
    seen.add(value);
    try {
      const keys = Object.keys(value).sort(cmpStr);
      const jsonParts: string[] = [];
      const copy: Record<string, unknown> = {};
      for (const k of keys) {
        if (FORBIDDEN_KEYS.has(k)) {
          fail("E-VALUE", `Forbidden key ${JSON.stringify(k)} in receipt payload.`);
        }
        const v = value[k];
        if (v === undefined) continue;
        const sub = canonicalAndClone(v, depth + 1, seen);
        jsonParts.push(`${JSON.stringify(k)}:${sub.json}`);
        copy[k] = sub.frozen;
      }
      return { json: `{${jsonParts.join(",")}}`, frozen: Object.freeze(copy) };
    } finally {
      seen.delete(value);
    }
  }
  fail("E-VALUE", "Receipt payload contains an unsupported non-JSON value.");
}

/** Deterministically serialize a JSON or ClickHouse L5 value with sorted keys, rejecting prototype-pollution keys, cycles, and unsupported values (L10). */
export function canonicalJson(value: unknown): string {
  return canonicalAndClone(value, 0, new WeakSet()).json;
}

/** Compute the domain-separated SHA-256 hex digest of a canonicalized receipt payload (L10). */
export function hashPayload(payload: unknown): string {
  return sha256Hex(`chdf-receipt-payload-v1\n${canonicalJson(payload)}`);
}

interface ReceiptHeaderFields {
  readonly receiptVersion: "1.1";
  readonly issuedAt: string;
  readonly prevHash: string;
  readonly algorithm: ReceiptAlgorithm;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly keyId?: string;
  readonly payloadHash: string;
}

function computeReceiptHash(header: ReceiptHeaderFields): string {
  const normalized: Record<string, unknown> = {
    receiptVersion: header.receiptVersion,
    issuedAt: header.issuedAt,
    prevHash: header.prevHash,
    algorithm: header.algorithm,
    ...(header.decision !== undefined ? { decision: header.decision } : {}),
    ...(header.tool !== undefined ? { tool: header.tool } : {}),
    ...(header.tenantId !== undefined ? { tenantId: header.tenantId } : {}),
    ...(header.keyId !== undefined ? { keyId: header.keyId } : {}),
    payloadHash: header.payloadHash,
  };
  return sha256Hex(`chdf-receipt-v1\n${canonicalJson(normalized)}`);
}

function buildSigEnvelope(alg: "hmac-sha256" | "ed25519", receiptHash: string, keyId?: string): string {
  return `chdf-receipt-sig-v1\nalg:${alg}\n${keyId !== undefined ? `keyId:${keyId}\n` : ""}receiptHash:${receiptHash}`;
}

function prepareReceiptFields<TPayload>(
  input: {
    readonly payload: TPayload;
    readonly issuedAt: string;
    readonly prevHash?: string;
    readonly decision?: ReceiptDecision;
    readonly tool?: string;
    readonly tenantId?: string;
    readonly keyId?: string;
  },
  algorithm: ReceiptAlgorithm,
): {
  readonly header: ReceiptHeaderFields;
  readonly receiptHash: string;
  readonly frozenPayload: TPayload;
} {
  if (!isPlain(input)) fail("E-TYPE", "Receipt input must be a plain object.");
  for (const k of Object.keys(input)) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-VALUE", `Forbidden key ${JSON.stringify(k)} in receipt input.`);
  }
  if (!Object.hasOwn(input, "payload")) fail("E-TYPE", "Receipt input requires a `payload` property.");
  const issuedAt = assertIssuedAt(input.issuedAt, "issuedAt");
  const prevHash = input.prevHash !== undefined ? assertHash(input.prevHash, "prevHash") : GENESIS_RECEIPT_HASH;
  let decision: ReceiptDecision | undefined;
  if (input.decision !== undefined) {
    if (input.decision !== "ALLOW" && input.decision !== "REFUSE") {
      fail("E-VALUE", `Invalid receipt decision ${JSON.stringify(input.decision)}; expected "ALLOW" or "REFUSE".`);
    }
    decision = input.decision;
  }
  const tool = input.tool !== undefined ? assertSingleLine(input.tool, "tool") : undefined;
  const tenantId = input.tenantId !== undefined ? assertSingleLine(input.tenantId, "tenantId") : undefined;
  const keyId = input.keyId !== undefined ? assertSingleLine(input.keyId, "keyId") : undefined;

  const { json, frozen } = canonicalAndClone(input.payload, 0, new WeakSet());
  const payloadHash = sha256Hex(`chdf-receipt-payload-v1\n${json}`);
  const header: ReceiptHeaderFields = {
    receiptVersion: RECEIPT_VERSION,
    issuedAt,
    prevHash,
    algorithm,
    ...(decision !== undefined ? { decision } : {}),
    ...(tool !== undefined ? { tool } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(keyId !== undefined ? { keyId } : {}),
    payloadHash,
  };
  const receiptHash = computeReceiptHash(header);
  return { header, receiptHash, frozenPayload: frozen as TPayload };
}

function freezeReceipt<TPayload>(
  header: ReceiptHeaderFields,
  frozenPayload: TPayload,
  receiptHash: string,
  algorithm: ReceiptAlgorithm,
  signature?: ReceiptSignature,
): AnalyticalReceipt<TPayload> {
  return Object.freeze({
    receiptVersion: header.receiptVersion,
    issuedAt: header.issuedAt,
    prevHash: header.prevHash,
    ...(header.decision !== undefined ? { decision: header.decision } : {}),
    ...(header.tool !== undefined ? { tool: header.tool } : {}),
    ...(header.tenantId !== undefined ? { tenantId: header.tenantId } : {}),
    ...(header.keyId !== undefined ? { keyId: header.keyId } : {}),
    payload: frozenPayload,
    payloadHash: header.payloadHash,
    receiptHash,
    algorithm,
    ...(signature !== undefined ? { signature: Object.freeze(signature) } : {}),
  });
}

/**
 * Synchronously construct an immutable hash-chained analytical receipt (pure, L10).
 * Supports unsigned (`algorithm: "none"` or omitted `key`) and pure-TS RFC 2104 `"hmac-sha256"`.
 */
export function createReceipt<TPayload = unknown>(input: CreateReceiptInput<TPayload>): AnalyticalReceipt<TPayload> {
  if (!isPlainObj(input)) fail("E-TYPE", "createReceipt() requires a plain options object.");
  const rawAlg = input.algorithm;
  if ((rawAlg as string | undefined) === "ed25519") {
    fail("E-TYPE", 'createReceipt() supports synchronous "none" or "hmac-sha256" only; use createReceiptAsync() for WebCrypto "ed25519".');
  }
  if (rawAlg !== undefined && rawAlg !== "none" && rawAlg !== "hmac-sha256") {
    fail("E-VALUE", `Unsupported receipt algorithm ${JSON.stringify(rawAlg)}; expected "none" or "hmac-sha256".`);
  }
  const effectiveAlg: "none" | "hmac-sha256" = rawAlg ?? (input.key !== undefined ? "hmac-sha256" : "none");
  if (effectiveAlg === "none" && input.key !== undefined) {
    fail("E-TYPE", 'createReceipt({ algorithm: "none" }) cannot be combined with { key }.');
  }
  if (effectiveAlg === "none" && input.keyId !== undefined) {
    fail("E-TYPE", 'createReceipt({ algorithm: "none" }) cannot be combined with { keyId }.');
  }
  const key = effectiveAlg === "hmac-sha256" ? assertKeyBytes(input.key, "createReceipt({ key })") : undefined;
  const { header, receiptHash, frozenPayload } = prepareReceiptFields(input, effectiveAlg);

  if (effectiveAlg === "hmac-sha256") {
    const envelope = buildSigEnvelope("hmac-sha256", receiptHash, header.keyId);
    const sig = hmacSha256Hex(key!, envelope);
    return freezeReceipt(header, frozenPayload, receiptHash, "hmac-sha256", {
      alg: "hmac-sha256",
      ...(header.keyId !== undefined ? { keyId: header.keyId } : {}),
      sig,
    });
  }
  return freezeReceipt(header, frozenPayload, receiptHash, "none");
}

/**
 * Asynchronously construct an immutable hash-chained analytical receipt.
 * Supports WebCrypto `"ed25519"`, `"hmac-sha256"`, and unsigned `"none"`.
 */
export async function createReceiptAsync<TPayload = unknown>(
  input: CreateReceiptAsyncInput<TPayload>,
): Promise<AnalyticalReceipt<TPayload>> {
  if (!isPlainObj(input)) fail("E-TYPE", "createReceiptAsync() requires a plain options object.");
  const rawAlg = input.algorithm;
  if (rawAlg !== undefined && rawAlg !== "none" && rawAlg !== "hmac-sha256" && rawAlg !== "ed25519") {
    fail("E-VALUE", `Unsupported receipt algorithm ${JSON.stringify(rawAlg)}; expected "none", "hmac-sha256", or "ed25519".`);
  }
  const useEd25519 = rawAlg === "ed25519" || (rawAlg === undefined && input.privateKey !== undefined);
  if (rawAlg === "none" && input.privateKey !== undefined) {
    fail("E-TYPE", 'createReceiptAsync({ algorithm: "none" }) cannot be combined with { privateKey }.');
  }
  if (useEd25519) {
    if (input.key !== undefined) {
      fail("E-TYPE", 'createReceiptAsync({ algorithm: "ed25519" }) cannot be combined with HMAC { key }.');
    }
    const privateKey = input.privateKey;
    if (!privateKey || typeof privateKey !== "object") {
      fail("E-TYPE", 'createReceiptAsync({ algorithm: "ed25519" }) requires a WebCrypto privateKey.');
    }
    const subtle = globalThis.crypto?.subtle;
    if (!subtle || typeof subtle.sign !== "function") {
      fail("E-CAPABILITY", "WebCrypto SubtleCrypto is required for Ed25519 receipt signing.");
    }
    const { header, receiptHash, frozenPayload } = prepareReceiptFields(input, "ed25519");
    const envelope = buildSigEnvelope("ed25519", receiptHash, header.keyId);
    const rawSig = await subtle.sign({ name: "Ed25519" }, privateKey, encodeUtf8Buf(envelope));
    return freezeReceipt(header, frozenPayload, receiptHash, "ed25519", {
      alg: "ed25519",
      ...(header.keyId !== undefined ? { keyId: header.keyId } : {}),
      sig: bytesToBase64Url(new Uint8Array(rawSig)),
    });
  }
  const effectiveAlg: "none" | "hmac-sha256" = rawAlg ?? (input.key !== undefined ? "hmac-sha256" : "none");
  if (effectiveAlg === "none" && input.keyId !== undefined) {
    fail("E-TYPE", 'createReceiptAsync({ algorithm: "none" }) cannot be combined with { keyId }.');
  }
  const syncInput: CreateReceiptInput<TPayload> = {
    payload: input.payload,
    issuedAt: input.issuedAt,
    ...(input.prevHash !== undefined ? { prevHash: input.prevHash } : {}),
    ...(input.decision !== undefined ? { decision: input.decision } : {}),
    ...(input.tool !== undefined ? { tool: input.tool } : {}),
    ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
    ...(rawAlg !== undefined ? { algorithm: rawAlg } : {}),
    ...(input.key !== undefined ? { key: input.key } : {}),
    ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
  };
  return createReceipt(syncInput);
}

interface ParsedReceiptInspection {
  readonly errors: string[];
  readonly receiptHash: string | null;
  readonly payloadHash: string | null;
  readonly algorithm: ReceiptAlgorithm | null;
  readonly signed: boolean;
  readonly headerKeyId?: string;
  readonly sig?: ReceiptSignature;
  readonly issuedAtNs: bigint | null;
}

function inspectReceiptCore(raw: unknown, options: VerifyReceiptOptions | undefined): ParsedReceiptInspection {
  const errors: string[] = [];
  if (!isPlain(raw)) {
    return {
      errors: ["Receipt must be a plain object."],
      receiptHash: null,
      payloadHash: null,
      algorithm: null,
      signed: false,
      issuedAtNs: null,
    };
  }
  for (const k of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(k)) errors.push(`Forbidden key ${JSON.stringify(k)} in receipt.`);
    else if (!RECEIPT_KEYS.has(k)) errors.push(`Unexpected key ${JSON.stringify(k)} in receipt.`);
  }

  const version = raw["receiptVersion"];
  if (version !== RECEIPT_VERSION) {
    errors.push(`Unsupported receiptVersion ${JSON.stringify(version)}; expected "${RECEIPT_VERSION}".`);
  }

  let issuedAt: string | null = null;
  let issuedAtNs: bigint | null = null;
  if (typeof raw["issuedAt"] !== "string" || !raw["issuedAt"].length || /[\0\r\n]/.test(raw["issuedAt"])) {
    errors.push("receipt.issuedAt must be a non-empty single-line ISO-8601 string.");
  } else {
    const parsedNs = parseStrictIsoNs(raw["issuedAt"]);
    if (parsedNs === null) {
      errors.push(`receipt.issuedAt is not a valid strict ISO-8601 timestamp: ${JSON.stringify(raw["issuedAt"])}.`);
    } else {
      issuedAt = raw["issuedAt"];
      issuedAtNs = parsedNs;
    }
  }

  let prevHash: string | null = null;
  if (typeof raw["prevHash"] !== "string" || !HASH_RE.test(raw["prevHash"])) {
    errors.push("receipt.prevHash must be 64 lowercase hexadecimal characters.");
  } else {
    prevHash = raw["prevHash"];
    if (options?.expectedPrevHash !== undefined) {
      if (typeof options.expectedPrevHash !== "string" || !HASH_RE.test(options.expectedPrevHash)) {
        errors.push("expectedPrevHash option must be 64 lowercase hexadecimal characters.");
      } else if (!constantTimeEqualHex(prevHash, options.expectedPrevHash)) {
        errors.push(`prevHash mismatch: expected ${options.expectedPrevHash}, got ${prevHash}.`);
      }
    }
  }

  let decision: ReceiptDecision | undefined;
  if (raw["decision"] !== undefined) {
    if (raw["decision"] !== "ALLOW" && raw["decision"] !== "REFUSE") {
      errors.push(`Invalid receipt.decision ${JSON.stringify(raw["decision"])}; expected "ALLOW" or "REFUSE".`);
    } else {
      decision = raw["decision"];
    }
  }

  let tool: string | undefined;
  if (raw["tool"] !== undefined) {
    if (typeof raw["tool"] !== "string" || !raw["tool"].length || /[\0\r\n]/.test(raw["tool"])) {
      errors.push("receipt.tool must be a non-empty single-line string.");
    } else {
      tool = raw["tool"];
    }
  }

  let tenantId: string | undefined;
  if (raw["tenantId"] !== undefined) {
    if (typeof raw["tenantId"] !== "string" || !raw["tenantId"].length || /[\0\r\n]/.test(raw["tenantId"])) {
      errors.push("receipt.tenantId must be a non-empty single-line string.");
    } else {
      tenantId = raw["tenantId"];
    }
  }

  let headerKeyId: string | undefined;
  if (raw["keyId"] !== undefined) {
    if (typeof raw["keyId"] !== "string" || !raw["keyId"].length || /[\0\r\n]/.test(raw["keyId"])) {
      errors.push("receipt.keyId must be a non-empty single-line string.");
    } else {
      headerKeyId = raw["keyId"];
    }
  }

  const rawAlg = raw["algorithm"];
  let algorithm: ReceiptAlgorithm | null = null;
  if (rawAlg === "none" || rawAlg === "hmac-sha256" || rawAlg === "ed25519") {
    algorithm = rawAlg;
  } else {
    errors.push(`Unsupported receipt.algorithm ${JSON.stringify(rawAlg)}.`);
  }

  if (options?.expectedAlgorithm !== undefined) {
    const expAlg = options.expectedAlgorithm;
    if (expAlg !== "none" && expAlg !== "hmac-sha256" && expAlg !== "ed25519") {
      errors.push(`Unsupported expectedAlgorithm option ${JSON.stringify(expAlg)}; expected "none", "hmac-sha256", or "ed25519".`);
    } else if (algorithm !== null && algorithm !== expAlg) {
      errors.push(`algorithm mismatch: expected ${JSON.stringify(expAlg)}, got ${JSON.stringify(algorithm)}.`);
    }
  }

  const rawPayloadHash = typeof raw["payloadHash"] === "string" ? raw["payloadHash"] : null;
  if (!Object.hasOwn(raw, "payload")) {
    errors.push("receipt.payload is missing.");
  } else {
    try {
      const computedPayloadHash = hashPayload(raw["payload"]);
      if (!rawPayloadHash || !HASH_RE.test(rawPayloadHash)) {
        errors.push("receipt.payloadHash must be 64 lowercase hexadecimal characters.");
      } else if (!constantTimeEqualHex(rawPayloadHash, computedPayloadHash)) {
        errors.push("payloadHash mismatch (payload has been tampered with).");
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  const rawReceiptHash = typeof raw["receiptHash"] === "string" && HASH_RE.test(raw["receiptHash"]) ? raw["receiptHash"] : null;
  if (!rawReceiptHash) {
    errors.push("receipt.receiptHash must be 64 lowercase hexadecimal characters.");
  } else if (issuedAt !== null && prevHash !== null && algorithm !== null && rawPayloadHash !== null && HASH_RE.test(rawPayloadHash)) {
    const recomputedReceiptHash = computeReceiptHash({
      receiptVersion: RECEIPT_VERSION,
      issuedAt,
      prevHash,
      algorithm,
      ...(decision !== undefined ? { decision } : {}),
      ...(tool !== undefined ? { tool } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(headerKeyId !== undefined ? { keyId: headerKeyId } : {}),
      payloadHash: rawPayloadHash,
    });
    if (!constantTimeEqualHex(rawReceiptHash, recomputedReceiptHash)) {
      errors.push("receiptHash mismatch (receipt header or payloadHash has been tampered with).");
    }
  }

  let signed = false;
  let parsedSig: ReceiptSignature | undefined;
  const rawSig = raw["signature"];
  if (algorithm === "none") {
    if (headerKeyId !== undefined) {
      errors.push('Unsigned receipt (algorithm "none") must not include keyId.');
    }
    if (rawSig !== undefined) {
      errors.push('Unsigned receipt (algorithm "none") must not include a signature object.');
    }
    if (options?.requireSignature) {
      errors.push("Receipt is unsigned, but requireSignature is enabled.");
    }
  } else if (algorithm === "hmac-sha256" || algorithm === "ed25519") {
    signed = true;
    if (!isPlain(rawSig)) {
      errors.push(`Signed receipt (${algorithm}) requires a signature object.`);
    } else {
      for (const k of Object.keys(rawSig)) {
        if (FORBIDDEN_KEYS.has(k)) errors.push(`Forbidden key ${JSON.stringify(k)} in receipt.signature.`);
        else if (!SIG_KEYS.has(k)) errors.push(`Unexpected key ${JSON.stringify(k)} in receipt.signature.`);
      }
      if (rawSig["alg"] !== algorithm) {
        errors.push(`signature.alg ${JSON.stringify(rawSig["alg"])} does not match receipt.algorithm ${JSON.stringify(algorithm)}.`);
      }
      const sigStr = rawSig["sig"];
      let sigKeyId: string | undefined;
      if (rawSig["keyId"] !== undefined) {
        if (typeof rawSig["keyId"] !== "string" || !rawSig["keyId"].length || /[\0\r\n]/.test(rawSig["keyId"])) {
          errors.push("signature.keyId must be a non-empty single-line string.");
        } else {
          sigKeyId = rawSig["keyId"];
        }
      }
      if (sigKeyId !== headerKeyId) {
        errors.push("signature.keyId does not match receipt.keyId.");
      }
      if (typeof sigStr !== "string" || !sigStr.length) {
        errors.push("signature.sig must be a non-empty string.");
      } else if (algorithm === "hmac-sha256" && !HASH_RE.test(sigStr)) {
        errors.push("hmac-sha256 signature.sig must be 64 lowercase hexadecimal characters.");
      } else if (algorithm === "ed25519") {
        const bytes = base64UrlToBytes(sigStr);
        if (!bytes || bytes.byteLength !== 64) {
          errors.push("ed25519 signature.sig must be a base64url-encoded 64-byte signature.");
        }
      }
      if (typeof sigStr === "string" && sigStr.length > 0 && rawSig["alg"] === algorithm) {
        parsedSig = Object.freeze({
          alg: algorithm,
          ...(sigKeyId !== undefined ? { keyId: sigKeyId } : {}),
          sig: sigStr,
        });
      }
    }
  }

  if (options?.keyId !== undefined) {
    if (typeof options.keyId !== "string" || !options.keyId.length || /[\0\r\n]/.test(options.keyId)) {
      errors.push("keyId option must be a non-empty single-line string.");
    } else if ((parsedSig?.keyId ?? headerKeyId) !== options.keyId) {
      errors.push(`keyId mismatch: expected ${JSON.stringify(options.keyId)}, got ${JSON.stringify(parsedSig?.keyId ?? headerKeyId)}.`);
    }
  }

  return {
    errors,
    receiptHash: rawReceiptHash,
    payloadHash: rawPayloadHash && HASH_RE.test(rawPayloadHash) ? rawPayloadHash : null,
    algorithm,
    signed,
    ...(headerKeyId !== undefined ? { headerKeyId } : {}),
    ...(parsedSig !== undefined ? { sig: parsedSig } : {}),
    issuedAtNs,
  };
}

function finalizeVerificationResult(
  info: ParsedReceiptInspection,
  signatureValid: boolean | null,
): ReceiptVerificationResult {
  return Object.freeze({
    ok: info.errors.length === 0,
    receiptHash: info.receiptHash,
    payloadHash: info.payloadHash,
    algorithm: info.algorithm,
    signed: info.signed,
    signatureValid,
    errors: Object.freeze(info.errors),
  });
}

/**
 * Synchronously verify a receipt's structure, forbidden-key safety, canonical hashes, and HMAC-SHA256 signature (L10).
 */
export function verifyReceipt(receipt: unknown, options?: VerifyReceiptOptions): ReceiptVerificationResult {
  if (options !== undefined && !isPlainObj(options)) {
    fail("E-TYPE", "verifyReceipt() options must be a plain object.");
  }
  const info = inspectReceiptCore(receipt, options);
  let signatureValid: boolean | null = null;

  if (info.algorithm === "none" && options?.key !== undefined) {
    info.errors.push("Receipt is unsigned, but an HMAC verification key was provided.");
  } else if (info.algorithm === "hmac-sha256") {
    if (options?.key === undefined) {
      info.errors.push("Missing HMAC verification key for hmac-sha256 receipt.");
    } else if (!isValidKeyBytes(options.key)) {
      signatureValid = false;
      info.errors.push("Invalid HMAC verification key (must be a non-empty string or Uint8Array).");
    } else if (info.sig && info.receiptHash) {
      const expected = hmacSha256Hex(options.key, buildSigEnvelope("hmac-sha256", info.receiptHash, info.sig.keyId));
      const matched = constantTimeEqualHex(info.sig.sig, expected);
      signatureValid = matched;
      if (!matched) info.errors.push("HMAC-SHA256 signature verification failed (tampered receipt or wrong key).");
    } else {
      signatureValid = false;
    }
  } else if (info.algorithm === "ed25519") {
    info.errors.push("Ed25519 receipts require async verification via verifyReceiptAsync().");
  }

  return finalizeVerificationResult(info, signatureValid);
}

/**
 * Asynchronously verify a receipt including WebCrypto Ed25519 signatures.
 */
export async function verifyReceiptAsync(
  receipt: unknown,
  options?: VerifyReceiptAsyncOptions,
): Promise<ReceiptVerificationResult> {
  if (options !== undefined && !isPlainObj(options)) {
    fail("E-TYPE", "verifyReceiptAsync() options must be a plain object.");
  }
  const info = inspectReceiptCore(receipt, options);
  let signatureValid: boolean | null = null;

  if (options?.key !== undefined && options?.publicKey !== undefined) {
    info.errors.push("Cannot specify both HMAC { key } and Ed25519 { publicKey } verification options simultaneously.");
    return finalizeVerificationResult(info, info.signed ? false : null);
  }

  if (info.algorithm === "ed25519") {
    if (options?.publicKey === undefined) {
      info.errors.push("Missing Ed25519 publicKey for ed25519 receipt.");
    } else if (info.sig && info.receiptHash) {
      const sigBytes = base64UrlToBytes(info.sig.sig);
      if (!sigBytes || sigBytes.byteLength !== 64) {
        signatureValid = false;
        info.errors.push("ed25519 signature bytes are invalid.");
      } else {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle || typeof subtle.verify !== "function" || typeof subtle.importKey !== "function") {
          info.errors.push("WebCrypto SubtleCrypto is required for Ed25519 receipt verification.");
        } else {
          try {
            const cryptoKey = await resolveEd25519CryptoKey(options.publicKey, subtle);
            if (!cryptoKey) {
              signatureValid = false;
              info.errors.push("Invalid Ed25519 publicKey (expected CryptoKey, PEM, JWK, hex, base64, or raw bytes).");
            } else {
              const ok = Boolean(
                await subtle.verify(
                  { name: "Ed25519" },
                  cryptoKey,
                  sigBytes,
                  encodeUtf8Buf(buildSigEnvelope("ed25519", info.receiptHash, info.sig.keyId)),
                ),
              );
              signatureValid = ok;
              if (!ok) info.errors.push("Ed25519 signature verification failed (tampered receipt or wrong publicKey).");
            }
          } catch {
            signatureValid = false;
            info.errors.push("Ed25519 signature verification failed (invalid key or WebCrypto error).");
          }
        }
      }
    } else {
      signatureValid = false;
    }
    return finalizeVerificationResult(info, signatureValid);
  }

  if (options?.publicKey !== undefined && options.key === undefined) {
    info.errors.push(
      info.algorithm === "none"
        ? "Receipt is unsigned, but an Ed25519 publicKey was provided."
        : `Receipt uses algorithm ${JSON.stringify(info.algorithm)}, not "ed25519".`,
    );
    return finalizeVerificationResult(info, null);
  }

  if (info.algorithm === "none" && options?.key !== undefined) {
    info.errors.push("Receipt is unsigned, but an HMAC verification key was provided.");
  } else if (info.algorithm === "hmac-sha256") {
    if (options?.key === undefined) {
      info.errors.push("Missing HMAC verification key for hmac-sha256 receipt.");
    } else if (!isValidKeyBytes(options.key)) {
      signatureValid = false;
      info.errors.push("Invalid HMAC verification key (must be a non-empty string or Uint8Array).");
    } else if (info.sig && info.receiptHash) {
      const expected = hmacSha256Hex(options.key, buildSigEnvelope("hmac-sha256", info.receiptHash, info.sig.keyId));
      const matched = constantTimeEqualHex(info.sig.sig, expected);
      signatureValid = matched;
      if (!matched) info.errors.push("HMAC-SHA256 signature verification failed (tampered receipt or wrong key).");
    } else {
      signatureValid = false;
    }
  }
  return finalizeVerificationResult(info, signatureValid);
}

/**
 * Synchronously verify a hash-chained array of receipts from `expectedGenesis` (defaults to `GENESIS_RECEIPT_HASH`).
 */
export function verifyReceiptChain(
  receipts: readonly unknown[],
  options?: VerifyReceiptChainOptions,
): ReceiptChainVerificationResult {
  if (options !== undefined && !isPlainObj(options)) {
    fail("E-TYPE", "verifyReceiptChain() options must be a plain object.");
  }
  const expectedGenesis = options?.expectedGenesis ?? GENESIS_RECEIPT_HASH;
  if (typeof expectedGenesis !== "string" || !HASH_RE.test(expectedGenesis)) {
    return Object.freeze({
      ok: false,
      count: Array.isArray(receipts) ? receipts.length : 0,
      headHash: GENESIS_RECEIPT_HASH,
      failures: Object.freeze([Object.freeze({ index: -1, errors: Object.freeze(["expectedGenesis must be 64 lowercase hexadecimal characters."]) })]),
    });
  }
  if (!Array.isArray(receipts)) {
    return Object.freeze({
      ok: false,
      count: 0,
      headHash: expectedGenesis,
      failures: Object.freeze([Object.freeze({ index: -1, errors: Object.freeze(["Receipt chain must be an array."]) })]),
    });
  }

  let expectedPrev = expectedGenesis;
  let verifiedHead = expectedGenesis;
  let chainBroken = false;
  let prevTimeNs: bigint | null = null;
  const failures: ReceiptChainFailure[] = [];

  for (let i = 0; i < receipts.length; i++) {
    const item = receipts[i];
    const perOpts: VerifyReceiptOptions = {
      expectedPrevHash: expectedPrev,
      ...(options?.key !== undefined ? { key: options.key } : {}),
      ...(options?.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options?.expectedAlgorithm !== undefined ? { expectedAlgorithm: options.expectedAlgorithm } : {}),
      ...(options?.requireSignature !== undefined ? { requireSignature: options.requireSignature } : {}),
    };
    const res = verifyReceipt(item, perOpts);
    const errs = [...res.errors];
    let itemTimeNs: bigint | null = null;
    if (options?.requireMonotonicTime && isPlain(item) && typeof item["issuedAt"] === "string") {
      itemTimeNs = parseStrictIsoNs(item["issuedAt"]);
      if (itemTimeNs !== null && prevTimeNs !== null && itemTimeNs < prevTimeNs) {
        errs.push(`Non-monotonic timestamp: issuedAt ${JSON.stringify(item["issuedAt"])} precedes previous receipt.`);
      }
    }
    if (errs.length > 0) {
      failures.push(Object.freeze({ index: i, errors: Object.freeze(errs) }));
      chainBroken = true;
    } else if (!chainBroken && res.receiptHash) {
      expectedPrev = res.receiptHash;
      verifiedHead = res.receiptHash;
      if (itemTimeNs !== null) prevTimeNs = itemTimeNs;
    }
  }

  return Object.freeze({
    ok: failures.length === 0,
    count: receipts.length,
    headHash: verifiedHead,
    failures: Object.freeze(failures),
  });
}

/**
 * Asynchronously verify a hash-chained array of receipts including WebCrypto Ed25519 signatures.
 */
export async function verifyReceiptChainAsync(
  receipts: readonly unknown[],
  options?: VerifyReceiptChainAsyncOptions,
): Promise<ReceiptChainVerificationResult> {
  if (options !== undefined && !isPlainObj(options)) {
    fail("E-TYPE", "verifyReceiptChainAsync() options must be a plain object.");
  }
  const expectedGenesis = options?.expectedGenesis ?? GENESIS_RECEIPT_HASH;
  if (typeof expectedGenesis !== "string" || !HASH_RE.test(expectedGenesis)) {
    return Object.freeze({
      ok: false,
      count: Array.isArray(receipts) ? receipts.length : 0,
      headHash: GENESIS_RECEIPT_HASH,
      failures: Object.freeze([Object.freeze({ index: -1, errors: Object.freeze(["expectedGenesis must be 64 lowercase hexadecimal characters."]) })]),
    });
  }
  if (!Array.isArray(receipts)) {
    return Object.freeze({
      ok: false,
      count: 0,
      headHash: expectedGenesis,
      failures: Object.freeze([Object.freeze({ index: -1, errors: Object.freeze(["Receipt chain must be an array."]) })]),
    });
  }
  if (options?.key !== undefined && options?.publicKey !== undefined) {
    return Object.freeze({
      ok: false,
      count: receipts.length,
      headHash: expectedGenesis,
      failures: Object.freeze([
        Object.freeze({
          index: -1,
          errors: Object.freeze(["Cannot specify both HMAC { key } and Ed25519 { publicKey } verification options simultaneously."]),
        }),
      ]),
    });
  }

  let expectedPrev = expectedGenesis;
  let verifiedHead = expectedGenesis;
  let chainBroken = false;
  let prevTimeNs: bigint | null = null;
  const failures: ReceiptChainFailure[] = [];

  for (let i = 0; i < receipts.length; i++) {
    const item = receipts[i];
    const perOpts: VerifyReceiptAsyncOptions = {
      expectedPrevHash: expectedPrev,
      ...(options?.key !== undefined ? { key: options.key } : {}),
      ...(options?.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
      ...(options?.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options?.expectedAlgorithm !== undefined ? { expectedAlgorithm: options.expectedAlgorithm } : {}),
      ...(options?.requireSignature !== undefined ? { requireSignature: options.requireSignature } : {}),
    };
    const res = await verifyReceiptAsync(item, perOpts);
    const errs = [...res.errors];
    let itemTimeNs: bigint | null = null;
    if (options?.requireMonotonicTime && isPlain(item) && typeof item["issuedAt"] === "string") {
      itemTimeNs = parseStrictIsoNs(item["issuedAt"]);
      if (itemTimeNs !== null && prevTimeNs !== null && itemTimeNs < prevTimeNs) {
        errs.push(`Non-monotonic timestamp: issuedAt ${JSON.stringify(item["issuedAt"])} precedes previous receipt.`);
      }
    }
    if (errs.length > 0) {
      failures.push(Object.freeze({ index: i, errors: Object.freeze(errs) }));
      chainBroken = true;
    } else if (!chainBroken && res.receiptHash) {
      expectedPrev = res.receiptHash;
      verifiedHead = res.receiptHash;
      if (itemTimeNs !== null) prevTimeNs = itemTimeNs;
    }
  }

  return Object.freeze({
    ok: failures.length === 0,
    count: receipts.length,
    headHash: verifiedHead,
    failures: Object.freeze(failures),
  });
}

/**
 * Create an append-only hash-chained receipt ledger helper tracking `prevHash` / `headHash` (L10).
 * Async Ed25519 appends are serialized internally so concurrent callers never fork the chain.
 */
export function createReceiptLedger(options: ReceiptLedgerOptions = {}): ReceiptLedger {
  if (!isPlainObj(options)) fail("E-TYPE", "createReceiptLedger() expects a plain options object.");
  const genesisHash = options.genesisHash !== undefined ? assertHash(options.genesisHash, "genesisHash") : GENESIS_RECEIPT_HASH;
  const maxEntries = options.maxEntries;
  if (maxEntries !== undefined && (typeof maxEntries !== "number" || !Number.isSafeInteger(maxEntries) || maxEntries < 1)) {
    fail("E-VALUE", "createReceiptLedger({ maxEntries }) must be a positive safe integer.");
  }
  const algorithm = options.algorithm;
  const key = options.key;
  const privateKey = options.privateKey;
  const publicKey = options.publicKey;
  const keyId = options.keyId;

  const entries: AnalyticalReceipt[] = [];
  let head = genesisHash;
  let appendQueue: Promise<unknown> = Promise.resolve();

  const pushEntry = <TPayload>(receipt: AnalyticalReceipt<TPayload>): AnalyticalReceipt<TPayload> => {
    entries.push(receipt as AnalyticalReceipt);
    head = receipt.receiptHash;
    if (maxEntries !== undefined && entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries);
    }
    return receipt;
  };

  const currentAnchor = (): string => (entries.length > 0 ? entries[0]!.prevHash : genesisHash);

  const buildVerifyOpts = <T extends VerifyReceiptChainOptions>(override?: T): T => ({
    expectedGenesis: currentAnchor(),
    ...(key !== undefined ? { key } : {}),
    ...(keyId !== undefined ? { keyId } : {}),
    ...(override ?? ({} as T)),
  });

  return Object.freeze({
    genesisHash,
    headHash: () => head,
    count: () => entries.length,
    append: <TPayload = unknown>(input: ReceiptLedgerAppendInput<TPayload>): AnalyticalReceipt<TPayload> => {
      if (!isPlainObj(input)) fail("E-TYPE", "ledger.append() requires a plain input object.");
      if (!Object.hasOwn(input, "payload")) fail("E-TYPE", "Receipt input requires a `payload` property.");
      const receipt = createReceipt<TPayload>({
        payload: input.payload,
        issuedAt: input.issuedAt,
        prevHash: head,
        ...(input.decision !== undefined ? { decision: input.decision } : {}),
        ...(input.tool !== undefined ? { tool: input.tool } : {}),
        ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
        ...(algorithm !== undefined ? { algorithm } : {}),
        ...(key !== undefined ? { key } : {}),
        ...(keyId !== undefined ? { keyId } : {}),
      } as CreateReceiptInput<TPayload>);
      return pushEntry(receipt);
    },
    appendAsync: <TPayload = unknown>(input: ReceiptLedgerAppendInput<TPayload>): Promise<AnalyticalReceipt<TPayload>> => {
      const run = async (): Promise<AnalyticalReceipt<TPayload>> => {
        if (!isPlainObj(input)) fail("E-TYPE", "ledger.appendAsync() requires a plain input object.");
        if (!Object.hasOwn(input, "payload")) fail("E-TYPE", "Receipt input requires a `payload` property.");
        const receipt = await createReceiptAsync<TPayload>({
          payload: input.payload,
          issuedAt: input.issuedAt,
          prevHash: head,
          ...(input.decision !== undefined ? { decision: input.decision } : {}),
          ...(input.tool !== undefined ? { tool: input.tool } : {}),
          ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
          ...(algorithm !== undefined ? { algorithm } : {}),
          ...(key !== undefined ? { key } : {}),
          ...(privateKey !== undefined ? { privateKey } : {}),
          ...(keyId !== undefined ? { keyId } : {}),
        });
        return pushEntry(receipt);
      };
      const next = appendQueue.then(run, run);
      appendQueue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    list: () => Object.freeze([...entries]),
    verify: (override?: VerifyReceiptChainOptions) => verifyReceiptChain(entries, buildVerifyOpts(override)),
    verifyAsync: (override?: VerifyReceiptChainAsyncOptions) =>
      verifyReceiptChainAsync(entries, {
        ...buildVerifyOpts(override),
        ...(publicKey !== undefined && override?.publicKey === undefined ? { publicKey } : {}),
      }),
    export: () =>
      Object.freeze({
        genesisHash: currentAnchor(),
        headHash: head,
        count: entries.length,
        receipts: Object.freeze([...entries]),
      }),
    toNdjson: () => (entries.length ? `${entries.map((r) => canonicalJson(r)).join("\n")}\n` : ""),
  });
}

// ---- Ergonomic Table Receipt Bridge (Wave H6 #813) ----

/** Column descriptor recorded inside a `TableReceiptPayload`. */
export interface TableReceiptColumn {
  readonly name: string;
  readonly type: string;
}

/** Deterministic receipt payload extracted from a chdf `Table` and its `ResultMeta`. */
export interface TableReceiptPayload {
  readonly kind: "table";
  readonly queryId: string;
  readonly planHash: string;
  readonly complete: ResultMeta["complete"];
  readonly order: ResultMeta["order"];
  readonly numRows: number;
  readonly columns: readonly TableReceiptColumn[];
  readonly rowsHash: string;
  readonly ledger: ResultMeta["ledger"];
  readonly asOf?: string;
  readonly approximate?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CreateTableReceiptOptions {
  readonly issuedAt: string;
  readonly prevHash?: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly algorithm?: "none" | "hmac-sha256";
  readonly key?: string | Uint8Array;
  readonly keyId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface CreateTableReceiptAsyncOptions {
  readonly issuedAt: string;
  readonly prevHash?: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly algorithm?: ReceiptAlgorithm;
  readonly key?: string | Uint8Array;
  readonly privateKey?: CryptoKey;
  readonly keyId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface VerifyTableReceiptOptions extends VerifyReceiptOptions {}

export interface VerifyTableReceiptAsyncOptions extends VerifyReceiptAsyncOptions {}

const CREATE_TABLE_RECEIPT_KEYS = /* @__PURE__ */ new Set([
  "issuedAt",
  "prevHash",
  "decision",
  "tool",
  "tenantId",
  "algorithm",
  "key",
  "keyId",
  "metadata",
]);

const CREATE_TABLE_RECEIPT_ASYNC_KEYS = /* @__PURE__ */ new Set([
  ...CREATE_TABLE_RECEIPT_KEYS,
  "privateKey",
]);

const VERIFY_TABLE_RECEIPT_KEYS = /* @__PURE__ */ new Set([
  "key",
  "keyId",
  "expectedPrevHash",
  "expectedAlgorithm",
  "requireSignature",
]);

const VERIFY_TABLE_RECEIPT_ASYNC_KEYS = /* @__PURE__ */ new Set([
  ...VERIFY_TABLE_RECEIPT_KEYS,
  "publicKey",
]);

function assertAllowedReceiptKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, caller: string): void {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-VALUE", `Forbidden key ${JSON.stringify(k)} in ${caller}() options.`);
    if (!allowed.has(k)) fail("E-TYPE", `${caller}() received unknown option ${JSON.stringify(k)}.`);
  }
}

function assertTableForReceipt(table: unknown, caller: string): Table<Schema> {
  if (
    table === null ||
    typeof table !== "object" ||
    !Array.isArray((table as Table).columns) ||
    typeof (table as Table).numRows !== "number" ||
    !Number.isSafeInteger((table as Table).numRows) ||
    (table as Table).numRows < 0 ||
    typeof (table as Table).toObjects !== "function"
  ) {
    fail("E-TYPE", `${caller}() requires a chdf Table instance.`);
  }
  const meta = (table as Table).meta;
  if (
    meta === null ||
    typeof meta !== "object" ||
    typeof meta.planHash !== "string" ||
    !meta.planHash.length ||
    typeof meta.queryId !== "string" ||
    !meta.queryId.length
  ) {
    fail("E-TYPE", `${caller}() requires table.meta with non-empty planHash and queryId.`);
  }
  return table as Table<Schema>;
}

let strictReceiptUtf8Dec: TextDecoder | undefined;
const getStrictReceiptUtf8Dec = (): TextDecoder =>
  (strictReceiptUtf8Dec ??= new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }));

function unwrapReceiptDtype(d: ChDtype): ChDtype {
  let cur = d;
  while (cur.kind === "nullable" || cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
    cur = cur.inner;
  }
  return cur;
}

function isByteCapableReceiptCol(
  info: { readonly dtype?: ChDtype; readonly typeText?: string },
  col: { readonly get?: unknown; readonly getBytes?: unknown } | undefined,
): boolean {
  if (!col || typeof col.getBytes !== "function") return false;
  const dt =
    info.dtype ??
    (typeof info.typeText === "string" && info.typeText.length > 0 ? parseDtype(info.typeText) : undefined);
  if (!dt) return false;
  return unwrapReceiptDtype(dt).kind === "string";
}

function extractLosslessTableRows(table: Table<Schema>): readonly Record<string, unknown>[] {
  if (table.columns.length === 0 || typeof (table as { readonly col?: unknown }).col !== "function") {
    return table.toObjects() as readonly Record<string, unknown>[];
  }
  const colAccessors = table.columns.map((info) => {
    const name = String(info.name);
    const col = table.col(name as never) as unknown as {
      get(r: number): unknown;
      getBytes?(r: number): Uint8Array | null;
    };
    return {
      name,
      col,
      byteCapable: isByteCapableReceiptCol(info, col),
    };
  });
  const n = table.numRows;
  const rows = new Array<Record<string, unknown>>(n);
  for (let r = 0; r < n; r++) {
    const rowObj: Record<string, unknown> = {};
    for (let c = 0; c < colAccessors.length; c++) {
      const acc = colAccessors[c]!;
      let val: unknown;
      if (acc.byteCapable) {
        const raw = acc.col.getBytes!(r);
        if (raw === null || raw === undefined) {
          val = null;
        } else if (isValidUtf8(raw)) {
          val = getStrictReceiptUtf8Dec().decode(raw);
        } else {
          val = raw.constructor === Uint8Array ? raw : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        }
      } else {
        val = acc.col.get(r);
      }
      Object.defineProperty(rowObj, acc.name, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    rows[r] = rowObj;
  }
  return rows;
}

function buildTableReceiptPayload(
  table: Table<Schema>,
  metadata: Readonly<Record<string, unknown>> | undefined,
  caller: string,
): TableReceiptPayload {
  if (metadata !== undefined && !isPlain(metadata)) {
    fail("E-TYPE", `${caller}({ metadata }) must be a plain object.`);
  }
  const meta = table.meta;
  const columns: TableReceiptColumn[] = table.columns.map((c) => ({
    name: String(c.name),
    type: String(c.typeText ?? ""),
  }));
  const rowsHash = hashPayload(extractLosslessTableRows(table));
  const approximate =
    Array.isArray(meta.approximate) && meta.approximate.length > 0 ? [...meta.approximate] : undefined;
  return {
    kind: "table",
    queryId: meta.queryId,
    planHash: meta.planHash,
    complete: meta.complete,
    order: meta.order,
    numRows: table.numRows,
    columns,
    rowsHash,
    ledger: meta.ledger ?? { laws: [], entries: [] },
    ...(typeof meta.asOf === "string" && meta.asOf.length > 0 ? { asOf: meta.asOf } : {}),
    ...(approximate !== undefined ? { approximate } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function verifyTablePayloadMatch(
  receipt: unknown,
  table: Table<Schema>,
  base: ReceiptVerificationResult,
  caller: string,
): ReceiptVerificationResult {
  const expected = buildTableReceiptPayload(table, undefined, caller);
  const errors = [...base.errors];

  if (!isPlain(receipt) || !isPlain(receipt["payload"])) {
    if (!errors.some((e) => e.includes("payload"))) {
      errors.push("Table receipt payload must be a plain object.");
    }
  } else {
    const p = receipt["payload"];
    if (p["kind"] !== "table") {
      errors.push(`Table receipt payload.kind must be "table", got ${JSON.stringify(p["kind"])}.`);
    }
    if (typeof p["rowsHash"] !== "string" || !HASH_RE.test(p["rowsHash"])) {
      errors.push("Table receipt payload.rowsHash must be 64 lowercase hexadecimal characters.");
    } else if (!constantTimeEqualHex(p["rowsHash"], expected.rowsHash)) {
      errors.push("Table rowsHash mismatch (table rows differ from receipt).");
    }
    if (p["numRows"] !== expected.numRows) {
      errors.push(`Table numRows mismatch: receipt has ${JSON.stringify(p["numRows"])}, table has ${expected.numRows}.`);
    }
    if (p["planHash"] !== expected.planHash) {
      errors.push(`Table planHash mismatch: receipt has ${JSON.stringify(p["planHash"])}, table has ${JSON.stringify(expected.planHash)}.`);
    }
    if (p["queryId"] !== expected.queryId) {
      errors.push(`Table queryId mismatch: receipt has ${JSON.stringify(p["queryId"])}, table has ${JSON.stringify(expected.queryId)}.`);
    }
    if (p["complete"] !== expected.complete) {
      errors.push(`Table complete flag mismatch: receipt has ${JSON.stringify(p["complete"])}, table has ${JSON.stringify(expected.complete)}.`);
    }
    try {
      if (canonicalJson(p["order"]) !== canonicalJson(expected.order)) {
        errors.push("Table order metadata mismatch.");
      }
    } catch {
      errors.push("Table receipt payload.order is invalid.");
    }
    try {
      if (canonicalJson(p["columns"]) !== canonicalJson(expected.columns)) {
        errors.push("Table columns schema mismatch.");
      }
    } catch {
      errors.push("Table receipt payload.columns is invalid.");
    }
    try {
      if (canonicalJson(p["ledger"]) !== canonicalJson(expected.ledger)) {
        errors.push("Table proof ledger mismatch.");
      }
    } catch {
      errors.push("Table receipt payload.ledger is invalid.");
    }
    const receiptAsOf = typeof p["asOf"] === "string" && p["asOf"].length > 0 ? p["asOf"] : undefined;
    if (receiptAsOf !== expected.asOf) {
      errors.push(`Table asOf mismatch: receipt has ${JSON.stringify(receiptAsOf)}, table has ${JSON.stringify(expected.asOf)}.`);
    }
    try {
      const receiptApprox = p["approximate"] === undefined ? [] : p["approximate"];
      const expectedApprox = expected.approximate ?? [];
      if (canonicalJson(receiptApprox) !== canonicalJson(expectedApprox)) {
        errors.push("Table approximate metadata mismatch.");
      }
    } catch {
      errors.push("Table receipt payload.approximate is invalid.");
    }
  }

  return Object.freeze({
    ok: errors.length === 0,
    receiptHash: base.receiptHash,
    payloadHash: base.payloadHash,
    algorithm: base.algorithm,
    signed: base.signed,
    signatureValid: base.signatureValid,
    errors: Object.freeze(errors),
  });
}

/**
 * Synchronously mint a v1.1 `AnalyticalReceipt` bound to a chdf `Table`'s rows, schema, `planHash`,
 * `queryId`, `complete`, `order`, and proof `ledger` in one call (pure, L10).
 */
export function createTableReceipt<S extends Schema>(
  table: Table<S>,
  options: CreateTableReceiptOptions,
): AnalyticalReceipt<TableReceiptPayload> {
  const validTable = assertTableForReceipt(table, "createTableReceipt");
  if (!isPlain(options)) fail("E-TYPE", "createTableReceipt() requires a plain options object.");
  assertAllowedReceiptKeys(options, CREATE_TABLE_RECEIPT_KEYS, "createTableReceipt");
  const payload = buildTableReceiptPayload(validTable, options.metadata, "createTableReceipt");
  return createReceipt<TableReceiptPayload>({
    payload,
    issuedAt: options.issuedAt,
    ...(options.prevHash !== undefined ? { prevHash: options.prevHash } : {}),
    ...(options.decision !== undefined ? { decision: options.decision } : {}),
    ...(options.tool !== undefined ? { tool: options.tool } : {}),
    ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
    ...(options.algorithm !== undefined ? { algorithm: options.algorithm } : {}),
    ...(options.key !== undefined ? { key: options.key } : {}),
    ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
  });
}

/**
 * Asynchronously mint a v1.1 `AnalyticalReceipt` bound to a chdf `Table` (supports WebCrypto `"ed25519"`,
 * `"hmac-sha256"`, and unsigned `"none"`).
 */
export async function createTableReceiptAsync<S extends Schema>(
  table: Table<S>,
  options: CreateTableReceiptAsyncOptions,
): Promise<AnalyticalReceipt<TableReceiptPayload>> {
  const validTable = assertTableForReceipt(table, "createTableReceiptAsync");
  if (!isPlain(options)) fail("E-TYPE", "createTableReceiptAsync() requires a plain options object.");
  assertAllowedReceiptKeys(options, CREATE_TABLE_RECEIPT_ASYNC_KEYS, "createTableReceiptAsync");
  const payload = buildTableReceiptPayload(validTable, options.metadata, "createTableReceiptAsync");
  return createReceiptAsync<TableReceiptPayload>({
    payload,
    issuedAt: options.issuedAt,
    ...(options.prevHash !== undefined ? { prevHash: options.prevHash } : {}),
    ...(options.decision !== undefined ? { decision: options.decision } : {}),
    ...(options.tool !== undefined ? { tool: options.tool } : {}),
    ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
    ...(options.algorithm !== undefined ? { algorithm: options.algorithm } : {}),
    ...(options.key !== undefined ? { key: options.key } : {}),
    ...(options.privateKey !== undefined ? { privateKey: options.privateKey } : {}),
    ...(options.keyId !== undefined ? { keyId: options.keyId } : {}),
  });
}

/**
 * Synchronously verify an `AnalyticalReceipt` AND assert that its payload matches `table`'s rows, schema,
 * `planHash`, `queryId`, `complete`, `order`, and proof `ledger` (pure, L10).
 */
export function verifyTableReceipt<S extends Schema>(
  receipt: unknown,
  table: Table<S>,
  options?: VerifyTableReceiptOptions,
): ReceiptVerificationResult {
  const validTable = assertTableForReceipt(table, "verifyTableReceipt");
  if (options !== undefined) {
    if (!isPlain(options)) fail("E-TYPE", "verifyTableReceipt() options must be a plain object.");
    assertAllowedReceiptKeys(options, VERIFY_TABLE_RECEIPT_KEYS, "verifyTableReceipt");
  }
  const base = verifyReceipt(receipt, options);
  return verifyTablePayloadMatch(receipt, validTable, base, "verifyTableReceipt");
}

/**
 * Asynchronously verify an `AnalyticalReceipt` (including WebCrypto Ed25519 signatures) AND assert that
 * its payload matches `table`'s rows, schema, `planHash`, `queryId`, `complete`, `order`, and proof `ledger`.
 */
export async function verifyTableReceiptAsync<S extends Schema>(
  receipt: unknown,
  table: Table<S>,
  options?: VerifyTableReceiptAsyncOptions,
): Promise<ReceiptVerificationResult> {
  const validTable = assertTableForReceipt(table, "verifyTableReceiptAsync");
  if (options !== undefined) {
    if (!isPlain(options)) fail("E-TYPE", "verifyTableReceiptAsync() options must be a plain object.");
    assertAllowedReceiptKeys(options, VERIFY_TABLE_RECEIPT_ASYNC_KEYS, "verifyTableReceiptAsync");
  }
  const base = await verifyReceiptAsync(receipt, options);
  return verifyTablePayloadMatch(receipt, validTable, base, "verifyTableReceiptAsync");
}
