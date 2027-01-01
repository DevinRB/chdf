// Cryptographic analytical receipts & hash-chained audit ledger (`@chdf/chdf/receipt`, ADR 0256).
// Pure TypeScript, zero `node:*` imports, zero compiler, zero Arrow/Flechette, zero runtime dependencies (L10).

import {
  base64UrlToBytes,
  bytesToBase64Url,
  constantTimeEqualHex,
  encodeUtf8Buf,
  hmacSha256Hex,
  resolveEd25519CryptoKey,
  sha256Hex,
} from "./crypto-shared.ts";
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

const RECEIPT_VERSION = "1.0" as const;
const HASH_RE = /^[0-9a-f]{64}$/;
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
  readonly receiptVersion: "1.0";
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

function assertIssuedAt(value: unknown, label = "issuedAt"): string {
  const s = assertSingleLine(value, label);
  if (!Number.isFinite(Date.parse(s))) {
    fail("E-VALUE", `${label} must be a valid ISO-8601 timestamp string, got ${JSON.stringify(s)}.`);
  }
  return s;
}

function assertHash(value: unknown, label: string): string {
  if (typeof value !== "string" || !HASH_RE.test(value)) {
    fail("E-VALUE", `${label} must be 64 lowercase hexadecimal characters.`);
  }
  return value;
}

function assertKeyBytes(value: unknown, label: string): string | Uint8Array {
  if (typeof value === "string") {
    if (!value.length) fail("E-TYPE", `${label} must be a non-empty string or Uint8Array.`);
    return value;
  }
  if (value instanceof Uint8Array && value.byteLength > 0) return value;
  fail("E-TYPE", `${label} must be a non-empty string or Uint8Array.`);
}

function canonicalAndClone(value: unknown, depth: number, seen: WeakSet<object>): { readonly json: string; readonly frozen: unknown } {
  if (depth > MAX_DEPTH) fail("E-VALUE", "Receipt payload exceeds maximum nesting depth.");
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { json: JSON.stringify(value), frozen: value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-VALUE", "Receipt payload contains a non-finite number.");
    const norm = Object.is(value, -0) ? 0 : value;
    return { json: JSON.stringify(norm), frozen: norm };
  }
  if (typeof value === "bigint") {
    fail("E-VALUE", "Receipt payload contains a non-JSON bigint value.");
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

/** Deterministically serialize a JSON value with sorted keys, rejecting prototype-pollution keys, cycles, and non-JSON values (L10). */
export function canonicalJson(value: unknown): string {
  return canonicalAndClone(value, 0, new WeakSet()).json;
}

/** Compute the domain-separated SHA-256 hex digest of a canonicalized receipt payload (L10). */
export function hashPayload(payload: unknown): string {
  return sha256Hex(`chdf-receipt-payload-v1\n${canonicalJson(payload)}`);
}

interface ReceiptHeaderFields {
  readonly receiptVersion: "1.0";
  readonly issuedAt: string;
  readonly prevHash: string;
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

function prepareReceiptFields<TPayload>(input: {
  readonly payload: TPayload;
  readonly issuedAt: string;
  readonly prevHash?: string;
  readonly decision?: ReceiptDecision;
  readonly tool?: string;
  readonly tenantId?: string;
  readonly keyId?: string;
}): {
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
  const key = effectiveAlg === "hmac-sha256" ? assertKeyBytes(input.key, "createReceipt({ key })") : undefined;
  const { header, receiptHash, frozenPayload } = prepareReceiptFields(input);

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
    const { header, receiptHash, frozenPayload } = prepareReceiptFields(input);
    const envelope = buildSigEnvelope("ed25519", receiptHash, header.keyId);
    const rawSig = await subtle.sign({ name: "Ed25519" }, privateKey, encodeUtf8Buf(envelope));
    return freezeReceipt(header, frozenPayload, receiptHash, "ed25519", {
      alg: "ed25519",
      ...(header.keyId !== undefined ? { keyId: header.keyId } : {}),
      sig: bytesToBase64Url(new Uint8Array(rawSig)),
    });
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
  readonly issuedAtMs: number;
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
      issuedAtMs: NaN,
    };
  }
  for (const k of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(k)) errors.push(`Forbidden key ${JSON.stringify(k)} in receipt.`);
    else if (!RECEIPT_KEYS.has(k)) errors.push(`Unexpected key ${JSON.stringify(k)} in receipt.`);
  }

  const version = raw["receiptVersion"];
  if (version !== RECEIPT_VERSION) {
    errors.push(`Unsupported receiptVersion ${JSON.stringify(version)}; expected "1.0".`);
  }

  let issuedAt: string | null = null;
  let issuedAtMs = NaN;
  if (typeof raw["issuedAt"] !== "string" || !raw["issuedAt"].length || /[\0\r\n]/.test(raw["issuedAt"])) {
    errors.push("receipt.issuedAt must be a non-empty single-line ISO-8601 string.");
  } else {
    const parsedMs = Date.parse(raw["issuedAt"]);
    if (!Number.isFinite(parsedMs)) {
      errors.push(`receipt.issuedAt is not a valid ISO-8601 timestamp: ${JSON.stringify(raw["issuedAt"])}.`);
    } else {
      issuedAt = raw["issuedAt"];
      issuedAtMs = parsedMs;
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
  } else if (issuedAt !== null && prevHash !== null && rawPayloadHash !== null && HASH_RE.test(rawPayloadHash)) {
    const recomputedReceiptHash = computeReceiptHash({
      receiptVersion: RECEIPT_VERSION,
      issuedAt,
      prevHash,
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

  const rawAlg = raw["algorithm"];
  let algorithm: ReceiptAlgorithm | null = null;
  if (rawAlg === "none" || rawAlg === "hmac-sha256" || rawAlg === "ed25519") {
    algorithm = rawAlg;
  } else {
    errors.push(`Unsupported receipt.algorithm ${JSON.stringify(rawAlg)}.`);
  }

  let signed = false;
  let parsedSig: ReceiptSignature | undefined;
  const rawSig = raw["signature"];
  if (algorithm === "none") {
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
    issuedAtMs,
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
    } else if (info.sig && info.receiptHash) {
      const key = assertKeyBytes(options.key, "verifyReceipt({ key })");
      const expected = hmacSha256Hex(key, buildSigEnvelope("hmac-sha256", info.receiptHash, info.sig.keyId));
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
    } else if (info.sig && info.receiptHash) {
      const key = assertKeyBytes(options.key, "verifyReceiptAsync({ key })");
      const expected = hmacSha256Hex(key, buildSigEnvelope("hmac-sha256", info.receiptHash, info.sig.keyId));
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
  let prevTimeMs = -Infinity;
  const failures: ReceiptChainFailure[] = [];

  for (let i = 0; i < receipts.length; i++) {
    const item = receipts[i];
    const perOpts: VerifyReceiptOptions = {
      expectedPrevHash: expectedPrev,
      ...(options?.key !== undefined ? { key: options.key } : {}),
      ...(options?.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options?.requireSignature !== undefined ? { requireSignature: options.requireSignature } : {}),
    };
    const res = verifyReceipt(item, perOpts);
    const errs = [...res.errors];
    if (options?.requireMonotonicTime && isPlain(item) && typeof item["issuedAt"] === "string") {
      const t = Date.parse(item["issuedAt"]);
      if (Number.isFinite(t)) {
        if (t < prevTimeMs) {
          errs.push(`Non-monotonic timestamp: issuedAt ${JSON.stringify(item["issuedAt"])} precedes previous receipt.`);
        } else {
          prevTimeMs = t;
        }
      }
    }
    if (errs.length > 0) {
      failures.push(Object.freeze({ index: i, errors: Object.freeze(errs) }));
    }
    if (res.receiptHash) expectedPrev = res.receiptHash;
  }

  return Object.freeze({
    ok: failures.length === 0,
    count: receipts.length,
    headHash: expectedPrev,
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

  let expectedPrev = expectedGenesis;
  let prevTimeMs = -Infinity;
  const failures: ReceiptChainFailure[] = [];

  for (let i = 0; i < receipts.length; i++) {
    const item = receipts[i];
    const perOpts: VerifyReceiptAsyncOptions = {
      expectedPrevHash: expectedPrev,
      ...(options?.key !== undefined ? { key: options.key } : {}),
      ...(options?.publicKey !== undefined ? { publicKey: options.publicKey } : {}),
      ...(options?.keyId !== undefined ? { keyId: options.keyId } : {}),
      ...(options?.requireSignature !== undefined ? { requireSignature: options.requireSignature } : {}),
    };
    const res = await verifyReceiptAsync(item, perOpts);
    const errs = [...res.errors];
    if (options?.requireMonotonicTime && isPlain(item) && typeof item["issuedAt"] === "string") {
      const t = Date.parse(item["issuedAt"]);
      if (Number.isFinite(t)) {
        if (t < prevTimeMs) {
          errs.push(`Non-monotonic timestamp: issuedAt ${JSON.stringify(item["issuedAt"])} precedes previous receipt.`);
        } else {
          prevTimeMs = t;
        }
      }
    }
    if (errs.length > 0) {
      failures.push(Object.freeze({ index: i, errors: Object.freeze(errs) }));
    }
    if (res.receiptHash) expectedPrev = res.receiptHash;
  }

  return Object.freeze({
    ok: failures.length === 0,
    count: receipts.length,
    headHash: expectedPrev,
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
