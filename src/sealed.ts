// Compiler-free runtime for sealed ClickHouse queries (spec §3.2, §12.2; L8, L10, L11; decisions 0083, 0135).
// Imports zero bytes of the compiler (sql.ts, expr.ts, bind.ts, frame.ts, load.ts, catalog.ts),
// zero Arrow/Flechette bytes, and zero `node:*` built-ins.
// Validates manifests, endpoint specs, and parameters (including closed Enum domains) before sending.

import type {
  BindValue,
  BoundParam,
  CacheHandle,
  CacheInvalidationFilter,
  CacheStats,
  Capabilities,
  ChdfStandardSchema,
  ChDtype,
  Codec,
  CorsOptions,
  DynamicSealedQueries,
  EndpointSpec,
  EndpointSpecInput,
  EndpointTransportOptions,
  ExecOptions,
  FixedDurationInput,
  InferSealedQueries,
  LegacyEndpointSpec,
  LegacySealManifest,
  LiteralValue,
  ManifestSignature,
  ParamInfo,
  ResultColumn,
  ResultMeta,
  SealedAuthorizeResult,
  SealedCall,
  SealedClient,
  SealedClientOptions,
  SealedDirectEntry,
  SealedGovernance,
  SealedHandlerAuditEvent,
  SealedHandlerOptions,
  SealedOptionSpec,
  SealedQueriesMap,
  SealedQuerySpec,
  SealedRouteEntry,
  SealedStaticEntry,
  SealedViewEntry,
  SealManifest,
  SealManifestInput,
  SealTarget,
  SignManifestAsyncOptions,
  SignManifestOptions,
  StandardJSONSchemaV1,
  StandardSchemaV1,
  StandardSchemaV1Issue,
  StaticSealBundle,
  StaticSealedClientOptions,
  StaticSealedDataset,
  Table,
  Transport,
  TransportRequest,
  TransportResponse,
  VerifyManifestOptions,
  VerifyManifestSignatureAsyncOptions,
  VerifyManifestSignatureOptions,
} from "../spec/contracts.ts";
import { paramName, typeText } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import {
  canonicalIpv6,
  civilDate,
  daysFromCivil,
  formatDecimal,
  formatDtype,
  geoWireDtype,
  IPV4_RE,
  isDateValue,
  isDecimalValue,
  isInstantValue,
  parseDtype,
  scaleInstantTicksExact,
} from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import {
  attachRequestLimits,
  classifyFetchError,
  concatBytes,
  decodeUtf8,
  failResultBytesBudget,
  failResultRowsBudget,
  findExceptionBlock,
  getRequestLimits,
  hashStringHex,
  isAbortErr,
  parseOptionalTimeoutMs,
  parseRetryAfterMs,
  parseSummaryHeader,
  randomQueryId,
  readChunkWithIdleTimeout,
  resolveRetryOptions,
  resultBytesBudgetError,
  RETRYABLE_HTTP_STATUS,
  shouldRetryError,
  sleepAbortable,
  throwServerError,
  toAbortError,
  validateBudget,
  validateCacheMode,
  validateInvalidationFilter,
  validateQueryId,
  validateRetryOptions,
  validateTraceparent,
} from "./http-wire.ts";
import { decodeCursor as decodeCursorImpl, encodeCursor as encodeCursorImpl } from "./cursor.ts";
import {
  BYTE_SIZE,
  DateValueImpl,
  DecimalValueImpl,
  IS_DETACHED,
  InstantValueImpl,
  ON_DETACH,
  TableImpl,
  WITH_META,
  type ColumnInit,
} from "./result.ts";
import { createRowBinaryDecoder, decodeRowBinary } from "./rowbinary.ts";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  constantTimeEqualHex,
  encodeUtf8Buf,
  hmacSha256Hex,
  resolveEd25519CryptoKey,
  sha256Hex,
} from "./crypto-shared.ts";
import { checkJsonSchemaTarget, dtypeToStandardJsonSchema, makeStandardProps } from "./standard-schema.ts";
import { given, takes } from "./takes.ts";
import {
  authHeaders,
  encodeHttpRequest,
  fetchWithRedirectBlock,
  MULTIPART_THRESHOLD,
  paramText,
  validateBaseUrl,
  validateHeaders,
  wireParams,
} from "./wire.ts";

export type {
  BindValue,
  ChdfStandardSchema,
  CorsOptions,
  DynamicSealedQueries,
  EndpointSpec,
  EndpointSpecInput,
  EndpointTransportOptions,
  InferSealedQueries,
  LegacyEndpointSpec,
  LegacySealManifest,
  ManifestSignature,
  SealedAuthorizeResult,
  SealedCall,
  SealedClient,
  SealedClientOptions,
  SealedDirectEntry,
  SealedGovernance,
  SealedHandlerAuditEvent,
  SealedHandlerOptions,
  SealedOptionSpec,
  SealedQueriesMap,
  SealedQuerySpec,
  SealedRouteEntry,
  SealedStaticEntry,
  SealedViewEntry,
  SealManifest,
  SealManifestInput,
  SignManifestAsyncOptions,
  SignManifestOptions,
  StandardJSONSchemaV1,
  StandardSchemaV1,
  StaticSealBundle,
  StaticSealedClientOptions,
  StaticSealedDataset,
  Transport,
  VerifyManifestOptions,
  VerifyManifestSignatureAsyncOptions,
  VerifyManifestSignatureOptions,
};
export type SealedEntry = SealedRouteEntry | SealedViewEntry | SealedDirectEntry | SealedStaticEntry;
export const encodeCursor = /* @__PURE__ */ takes("encodeCursor", 1, encodeCursorImpl);
export const decodeCursor = /* @__PURE__ */ takes("decodeCursor", 1, decodeCursorImpl);

const TARGETS: readonly SealTarget[] = ["endpoints", "handlers", "views", "direct", "static"];
const EXEC_OPTS = "signal slot budget skipEstimate verify onProgress headerTimeout timeout logComment headers settings queryId traceparent cache retry params";
const HASH_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;
const WIRE_UTC_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/;
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ARROW_MIME = "application/vnd.apache.arrow.stream";
const JSON_MIME = "application/json";
const NDJSON_MIME = "application/x-ndjson";
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_CACHE_MAX_ENTRIES = 64;
const DEFAULT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MANIFEST_KEYS = new Set(["sealVersion", "target", "queries", "generatedAt", "migratedFrom"]);
const SIG_KEYS = new Set(["alg", "sig", "keyId"]);
const BASE_KEYS = new Set(["hash", "planHash", "alias", "compilerVersion", "parameters", "columns", "cacheTtlSeconds", "searchParam", "governance"]);
const ENDPOINT_KEYS = new Set(["schemaVersion", "migratedFrom", "hash", "alias", "route", "format", "sql", "parameters", "settings", "cacheTtlSeconds"]);
const PARAM_KEYS = new Set(["name", "type", "required", "many", "options", "serverOnly"]);
const COL_KEYS = new Set(["name", "type"]);
const GOV_KEYS = new Set(["ledger", "causal", "advisories", "roles"]);
const LEDGER_KEYS = new Set(["laws", "entries"]);
const CAUSAL_KEYS = new Set(["ok", "violations", "opaque", "allowLookahead"]);
const ADV_KEYS = new Set(["code", "message"]);

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

const checkKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>, what: string): void => {
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k) || !allowed.has(k)) fail("E-IR", `Unexpected key ${JSON.stringify(k)} in ${what}.`);
  }
};

const nonEmptyStr = (v: unknown, what: string): string => {
  if (typeof v !== "string" || !v || /[\0\r\n]/.test(v)) fail("E-IR", `${what} must be a non-empty single-line string.`);
  return v;
};

const nonEmptyOptionStr = (value: unknown, what: string, suggestion?: string): string => {
  if (typeof value !== "string" || !value || /[\0\r\n]/.test(value)) {
    fail("E-TYPE", `${what} must be a non-empty single-line string.`, suggestion ? { suggestion } : undefined);
  }
  return value;
};

/** Clone and deeply freeze untrusted plain JSON data iteratively (L11, L13), rejecting non-plain prototypes and forbidden keys. */
function cloneFreezeJson(root: unknown, what: string, maxNodes = 4096): unknown {
  let count = 0;
  const holder: { out?: unknown } = {};
  const todo: unknown[] = [root, holder, "out"];
  const toFreeze: object[] = [];
  while (todo.length) {
    const key = todo.pop() as string | number;
    const parent = todo.pop() as Record<string | number, unknown>;
    const val = todo.pop();
    if (++count > maxNodes) fail("E-IR", `${what} exceeds maximum size.`);
    if (val === null || typeof val === "string" || typeof val === "boolean") {
      parent[key] = val;
    } else if (typeof val === "number") {
      if (!Number.isFinite(val)) fail("E-IR", `${what} contains non-finite number.`);
      parent[key] = val;
    } else if (Array.isArray(val)) {
      const arr: unknown[] = new Array(val.length);
      parent[key] = arr;
      toFreeze.push(arr);
      for (let i = val.length - 1; i >= 0; i--) todo.push(val[i], arr, i);
    } else if (isPlain(val)) {
      const obj: Record<string, unknown> = {};
      parent[key] = obj;
      toFreeze.push(obj);
      const keys = Object.keys(val);
      for (let i = keys.length - 1; i >= 0; i--) {
        const k = keys[i]!;
        if (FORBIDDEN_KEYS.has(k)) fail("E-IR", `Forbidden key ${JSON.stringify(k)} in ${what}.`);
        const d = Object.getOwnPropertyDescriptor(val, k);
        if (!d || !("value" in d)) fail("E-IR", `Non-data property ${JSON.stringify(k)} in ${what}.`);
        if (d.value !== undefined) todo.push(d.value, obj, k);
      }
    } else {
      fail("E-IR", `Unsupported value in ${what}.`);
    }
  }
  for (let i = toFreeze.length - 1; i >= 0; i--) Object.freeze(toFreeze[i]);
  return holder.out;
}

function verifyGovernance(raw: unknown, alias: string): SealedGovernance {
  const what = `governance of ${alias}`;
  if (!isPlain(raw)) fail("E-IR", `${what} must be a plain object.`);
  checkKeys(raw, GOV_KEYS, what);
  const rawLedger = raw["ledger"];
  if (!isPlain(rawLedger)) fail("E-IR", `${what}.ledger must be a plain object.`);
  checkKeys(rawLedger, LEDGER_KEYS, `${what}.ledger`);
  if (!Array.isArray(rawLedger["laws"]) || !Array.isArray(rawLedger["entries"])) {
    fail("E-IR", `${what}.ledger requires laws and entries arrays.`);
  }
  const rawCausal = raw["causal"];
  if (!isPlain(rawCausal)) fail("E-IR", `${what}.causal must be a plain object.`);
  checkKeys(rawCausal, CAUSAL_KEYS, `${what}.causal`);
  if (typeof rawCausal["ok"] !== "boolean" || !Array.isArray(rawCausal["violations"]) || !Array.isArray(rawCausal["opaque"])) {
    fail("E-IR", `${what}.causal requires ok (boolean), violations (array), and opaque (array).`);
  }
  const rawAllow = rawCausal["allowLookahead"];
  if (rawAllow !== undefined && (!Array.isArray(rawAllow) || !rawAllow.every((v) => typeof v === "string"))) {
    fail("E-IR", `${what}.causal.allowLookahead must be an array of strings.`);
  }
  const rawAdvisories = raw["advisories"];
  if (!Array.isArray(rawAdvisories)) fail("E-IR", `${what}.advisories must be an array.`);
  const advisories = Object.freeze(
    rawAdvisories.map((a) => {
      if (!isPlain(a)) fail("E-IR", `Advisory entry in ${what} must be a plain object.`);
      checkKeys(a, ADV_KEYS, `advisory in ${what}`);
      return Object.freeze({
        code: nonEmptyStr(a["code"], `advisory.code in ${what}`),
        message: nonEmptyStr(a["message"], `advisory.message in ${what}`),
      });
    }),
  );
  const rawRoles = raw["roles"];
  if (!isPlain(rawRoles)) fail("E-IR", `${what}.roles must be a plain object.`);
  return Object.freeze({
    ledger: cloneFreezeJson(rawLedger, `${what}.ledger`),
    causal: Object.freeze({
      ok: rawCausal["ok"],
      violations: cloneFreezeJson(rawCausal["violations"], `${what}.causal.violations`),
      opaque: cloneFreezeJson(rawCausal["opaque"], `${what}.causal.opaque`),
      allowLookahead: Object.freeze([...(rawAllow ?? [])]),
    }),
    advisories,
    roles: cloneFreezeJson(rawRoles, `${what}.roles`),
  }) as SealedGovernance;
}

const quoteIdent = (name: string): string => `\`${name.replace(/`/g, "``")}\``;

function verifyParamList(
  rawParams: unknown,
  alias: string,
  optionRefs?: string[],
): { readonly parameters: readonly SealedEntry["parameters"][number][]; readonly names: Set<string> } {
  if (!Array.isArray(rawParams)) fail("E-IR", `entry.parameters for ${alias} must be an array.`);
  const pNames = new Set<string>();
  const parameters = rawParams.map((p) => {
    if (!isPlain(p)) fail("E-IR", `Parameter entry in ${alias} must be a plain object.`);
    checkKeys(p, PARAM_KEYS, `parameter of ${alias}`);
    const name = paramName(p["name"]);
    if (pNames.has(name)) fail("E-IR", `Duplicate parameter ${JSON.stringify(name)} in ${alias}.`);
    pNames.add(name);
    const type = typeText(p["type"]);
    const parsed = parseDtype(type);
    if (parsed.kind === "opaque") fail("E-IR", `Parameter ${JSON.stringify(name)} has unsupported opaque type ${JSON.stringify(type)}.`);
    if (typeof p["required"] !== "boolean") fail("E-IR", `Parameter ${JSON.stringify(name)} required flag must be boolean.`);
    if (p["many"] !== undefined && p["many"] !== true) fail("E-IR", `Parameter ${JSON.stringify(name)} many flag must be true or omitted.`);
    if (p["serverOnly"] !== undefined && p["serverOnly"] !== true) {
      fail("E-IR", `Parameter ${JSON.stringify(name)} serverOnly flag must be true or omitted.`);
    }
    let options: string | undefined;
    if (p["options"] !== undefined) {
      if (p["serverOnly"]) fail("E-IR", `Parameter ${JSON.stringify(name)} cannot combine serverOnly with options.`);
      options = nonEmptyStr(p["options"], `parameter.options for ${alias}.${name}`);
      if (!HASH_RE.test(options)) fail("E-IR", `parameter.options must be a 64-char SHA-256 hash.`);
      optionRefs?.push(options);
    }
    return Object.freeze({
      name,
      type,
      required: p["required"],
      ...(p["many"] ? { many: true as const } : {}),
      ...(options ? { options } : {}),
      ...(p["serverOnly"] ? { serverOnly: true as const } : {}),
    });
  });
  return { parameters: Object.freeze(parameters), names: pNames };
}

const SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SEALED_RESERVED_SETTINGS = new Set(["query", "query_id", "database", "user", "password", "readonly"]);

function verifySettingsList(rawSettings: unknown, alias: string): readonly (readonly [string, string])[] {
  if (!Array.isArray(rawSettings)) fail("E-IR", `entry.settings in ${alias} must be an array.`);
  const settings = rawSettings.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
      fail("E-IR", `Invalid setting tuple in ${alias}.`);
    }
    const [name, val] = pair;
    if (FORBIDDEN_KEYS.has(name) || !SETTING_NAME_RE.test(name) || name.startsWith("param_") || SEALED_RESERVED_SETTINGS.has(name)) {
      fail("E-IR", `Invalid setting name ${JSON.stringify(name)} in ${alias}.`);
    }
    if (/[\0\r\n]/.test(val)) {
      fail("E-IR", `Invalid setting value for ${JSON.stringify(name)} in ${alias}.`);
    }
    return Object.freeze([name, val] as const);
  });
  return Object.freeze(settings);
}

function verifySqlPayloadHash(
  hash: string,
  sql: string,
  parameters: readonly SealedEntry["parameters"][number][],
  settings: readonly (readonly [string, string])[],
  label: string,
): void {
  const expectedHash = sha256Hex(
    JSON.stringify({
      sql,
      parameters: parameters.map((p) => ({
        name: p.name,
        type: p.type,
        required: p.required,
        ...(p.many ? { many: true } : {}),
        ...(p.serverOnly ? { serverOnly: true } : {}),
      })),
      settings,
    }),
  );
  if (hash !== expectedHash) {
    fail("E-IR", `${label} SHA-256 hash mismatch (L8).`);
  }
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Deterministic sorted-key JSON serializer (pure, L10). */
function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) fail("E-MANIFEST", "Manifest payload exceeds maximum canonicalization nesting depth.");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-MANIFEST", "Manifest payload contains a non-finite number.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((el) => canonicalJson(el, depth + 1)).join(",")}]`;
  }
  if (isPlain(value)) {
    const keys = Object.keys(value).sort(cmpStr);
    const parts: string[] = [];
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-MANIFEST", `Forbidden key ${JSON.stringify(k)} in manifest payload.`);
      const v = value[k];
      if (v !== undefined) parts.push(`${JSON.stringify(k)}:${canonicalJson(v, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  fail("E-MANIFEST", "Manifest payload contains an unsupported non-JSON value.");
}

function buildCanonicalPayload(target: unknown): string {
  if (Array.isArray(target)) {
    const items: Record<string, unknown>[] = [];
    for (const item of target) {
      if (!isPlain(item)) fail("E-MANIFEST", "Every EndpointSpec in signing payload must be a plain object.");
      items.push(item);
    }
    const sorted = [...items].sort(
      (a, b) => cmpStr(String(a["hash"] ?? ""), String(b["hash"] ?? "")) || cmpStr(String(a["route"] ?? ""), String(b["route"] ?? "")),
    );
    return `chdf-endpoints-v1\n${canonicalJson(sorted)}`;
  }
  if (!isPlain(target)) fail("E-MANIFEST", "Manifest signing payload requires a SealManifest or EndpointSpec[] array.");
  const version = target["sealVersion"];
  if (version !== "1.1" && version !== "1.0" && version !== "0.5") {
    fail("E-MANIFEST", `Unsupported sealVersion ${JSON.stringify(version)}; expected "1.1", "1.0" (or legacy "0.5").`);
  }
  if (typeof target["target"] !== "string" || !target["target"]) {
    fail("E-MANIFEST", `Invalid seal target ${JSON.stringify(target["target"])} in manifest payload.`);
  }
  if (!Array.isArray(target["queries"])) {
    fail("E-MANIFEST", "Seal manifest queries must be an array.");
  }
  const queries: Record<string, unknown>[] = [];
  for (const item of target["queries"]) {
    if (!isPlain(item)) fail("E-MANIFEST", "Every manifest query entry must be a plain object.");
    queries.push(item);
  }
  const sortedQueries = [...queries].sort(
    (a, b) => cmpStr(String(a["hash"] ?? ""), String(b["hash"] ?? "")) || cmpStr(String(a["alias"] ?? ""), String(b["alias"] ?? "")),
  );
  const normalized: Record<string, unknown> = {
    sealVersion: version,
    target: target["target"],
    ...(target["generatedAt"] !== undefined ? { generatedAt: target["generatedAt"] } : {}),
    ...(target["migratedFrom"] !== undefined ? { migratedFrom: target["migratedFrom"] } : {}),
    queries: sortedQueries,
  };
  return `chdf-manifest-v1\n${canonicalJson(normalized)}`;
}

function signingEnvelope(target: unknown, keyId?: string): string {
  const base = buildCanonicalPayload(target);
  if (keyId === undefined) return base;
  const nl = base.indexOf("\n");
  return `${base.slice(0, nl + 1)}keyId:${keyId}\n${base.slice(nl + 1)}`;
}

function assertKeyBytes(key: unknown, what: string, code: "E-TYPE" | "E-MANIFEST" = "E-TYPE"): string | Uint8Array {
  if (typeof key === "string") {
    if (!key.length) fail(code, `${what} must be a non-empty string or Uint8Array.`);
    return key;
  }
  if (key instanceof Uint8Array && key.byteLength > 0) return key;
  fail(code, `${what} must be a non-empty string or Uint8Array.`);
}

function assertKeyId(keyId: unknown, what: string, code: "E-TYPE" | "E-MANIFEST" = "E-TYPE"): string | undefined {
  if (keyId === undefined) return undefined;
  if (typeof keyId !== "string" || !keyId || /[\0\r\n]/.test(keyId)) {
    fail(code, `${what} must be a non-empty single-line string.`);
  }
  return keyId;
}

function parseDetachedSignature(
  raw: unknown,
): { readonly ok: true; readonly sig: ManifestSignature } | { readonly ok: false; readonly reason: string } {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return { ok: false, reason: "signature JSON is malformed." };
    }
  }
  if (!isPlain(obj)) return { ok: false, reason: "signature must be a plain object or JSON string." };
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(k) || !SIG_KEYS.has(k)) {
      return { ok: false, reason: `unexpected key ${JSON.stringify(k)} in signature.` };
    }
  }
  const alg = obj["alg"];
  if (alg !== "hmac-sha256" && alg !== "ed25519") {
    return { ok: false, reason: `unsupported signature algorithm ${JSON.stringify(alg)}.` };
  }
  const sig = obj["sig"];
  if (typeof sig !== "string" || !sig) {
    return { ok: false, reason: "signature.sig must be a non-empty string." };
  }
  if (alg === "hmac-sha256" && !HASH_RE.test(sig)) {
    return { ok: false, reason: "hmac-sha256 signature.sig must be 64 lowercase hex characters." };
  }
  if (alg === "ed25519") {
    const decoded = base64UrlToBytes(sig);
    if (!decoded || decoded.byteLength !== 64) {
      return { ok: false, reason: "ed25519 signature.sig must be a base64url-encoded 64-byte signature." };
    }
  }
  let keyId: string | undefined;
  if (obj["keyId"] !== undefined) {
    const k = obj["keyId"];
    if (typeof k !== "string" || !k || /[\0\r\n]/.test(k)) {
      return { ok: false, reason: "signature.keyId must be a non-empty single-line string." };
    }
    keyId = k;
  }
  return {
    ok: true,
    sig: Object.freeze({ alg, ...(keyId !== undefined ? { keyId } : {}), sig }),
  };
}

function verifyDetachedHmacOrThrow(
  target: unknown,
  options: VerifyManifestOptions,
  label: string,
): void {
  const { signature, verifyKey, keyId } = options;
  if (verifyKey === undefined && signature === undefined && keyId === undefined) return;
  if (verifyKey === undefined) {
    fail("E-MANIFEST", `${label} requires { verifyKey } when { signature } or { keyId } is provided.`);
  }
  if (signature === undefined) {
    fail("E-MANIFEST", `${label} requires { signature } when { verifyKey } is provided.`);
  }
  const validKey = assertKeyBytes(verifyKey, "verifyKey", "E-MANIFEST");
  const expectedKeyId = assertKeyId(keyId, "keyId", "E-MANIFEST");
  const parsed = parseDetachedSignature(signature);
  if (!parsed.ok) fail("E-MANIFEST", `Invalid detached signature: ${parsed.reason}`);
  if (parsed.sig.alg === "ed25519") {
    fail("E-MANIFEST", "Ed25519 signatures require async verification via verifyManifestSignatureAsync().");
  }
  if (expectedKeyId !== undefined && parsed.sig.keyId !== expectedKeyId) {
    fail(
      "E-MANIFEST",
      `Manifest signature keyId mismatch: expected ${JSON.stringify(expectedKeyId)}, got ${JSON.stringify(parsed.sig.keyId)}.`,
    );
  }
  const expected = hmacSha256Hex(validKey, signingEnvelope(target, parsed.sig.keyId));
  if (!constantTimeEqualHex(parsed.sig.sig, expected)) {
    fail("E-MANIFEST", `${label} signature verification failed (tampered payload or wrong key).`);
  }
}

function validateManifestCore(raw: unknown): SealManifest {
  if (!isPlain(raw)) fail("E-MANIFEST", "Seal manifest must be a plain object.");
  const rawVersion = raw["sealVersion"];
  if (rawVersion !== "1.1" && rawVersion !== "1.0" && rawVersion !== "0.5") {
    fail("E-MANIFEST", `Unsupported sealVersion ${JSON.stringify(rawVersion)}; expected "1.1", "1.0" (or legacy "0.5").`);
  }
  checkKeys(raw, MANIFEST_KEYS, "seal manifest");

  let migratedFrom: "0.5" | undefined;
  if (rawVersion === "0.5") {
    if (raw["migratedFrom"] !== undefined) {
      fail("E-MANIFEST", `Legacy sealVersion "0.5" manifest must not carry migratedFrom.`);
    }
    migratedFrom = "0.5";
  } else if (rawVersion === "1.1") {
    if (raw["migratedFrom"] !== undefined) {
      fail("E-MANIFEST", `sealVersion "1.1" manifest must not carry migratedFrom.`);
    }
  } else if (raw["migratedFrom"] !== undefined) {
    if (raw["migratedFrom"] !== "0.5") {
      fail("E-MANIFEST", `Unsupported migratedFrom ${JSON.stringify(raw["migratedFrom"])}; expected "0.5".`);
    }
    migratedFrom = "0.5";
  }

  const generatedAt = raw["generatedAt"] !== undefined ? nonEmptyStr(raw["generatedAt"], "manifest.generatedAt") : undefined;

  const target = raw["target"] as SealTarget;
  if (!TARGETS.includes(target)) fail("E-IR", `Unknown seal target ${JSON.stringify(raw["target"])}.`);
  if (!Array.isArray(raw["queries"])) fail("E-IR", "Seal manifest queries must be an array.");

  const targetExtra =
    target === "direct"
      ? ["sql", "settings"]
      : target === "views"
        ? ["view"]
        : target === "static"
          ? ["artifact", "format", "rowCount", "contentHash"]
          : ["route"];
  const allowedEntryKeys = new Set([
    ...BASE_KEYS,
    ...(rawVersion === "1.1" ? ["approximate"] : []),
    ...targetExtra,
  ]);

  const hashes = new Set<string>();
  const aliases = new Set<string>();
  const optionRefs: string[] = [];
  const entries: SealedEntry[] = [];

  for (const item of raw["queries"]) {
    if (!isPlain(item)) fail("E-IR", "Every manifest query entry must be a plain object.");
    checkKeys(item, allowedEntryKeys, `manifest entry`);

    const hash = nonEmptyStr(item["hash"], "entry.hash");
    if (!HASH_RE.test(hash)) fail("E-IR", `entry.hash must be 64 lowercase hex characters, got ${JSON.stringify(hash)}.`);
    if (hashes.has(hash)) fail("E-IR", `Duplicate query hash ${hash} in manifest.`);
    hashes.add(hash);

    const alias = nonEmptyStr(item["alias"], "entry.alias");
    if (FORBIDDEN_KEYS.has(alias)) fail("E-IR", `Forbidden alias ${JSON.stringify(alias)} in manifest.`);
    if (aliases.has(alias)) fail("E-IR", `Duplicate query alias ${JSON.stringify(alias)} in manifest.`);
    aliases.add(alias);

    const planHash = nonEmptyStr(item["planHash"], "entry.planHash");
    const compilerVersion = nonEmptyStr(item["compilerVersion"], "entry.compilerVersion");

    let cacheTtlSeconds: number | undefined;
    if (item["cacheTtlSeconds"] !== undefined) {
      const ttl = item["cacheTtlSeconds"];
      if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) {
        fail("E-IR", `entry.cacheTtlSeconds must be a positive integer.`);
      }
      cacheTtlSeconds = ttl;
    }

    const { parameters, names: pNames } = verifyParamList(item["parameters"], alias, optionRefs);
    if (target !== "endpoints" && parameters.some((p) => p.serverOnly)) {
      fail("E-IR", `entry ${JSON.stringify(alias)} uses serverOnly parameters, which are only supported on target "endpoints".`);
    }

    if (!Array.isArray(item["columns"])) fail("E-IR", `entry.columns for ${alias} must be an array.`);
    const columns = item["columns"].map((c) => {
      if (!isPlain(c)) fail("E-IR", `Column entry in ${alias} must be a plain object.`);
      checkKeys(c, COL_KEYS, `column of ${alias}`);
      return Object.freeze({ name: nonEmptyStr(c["name"], "column.name"), type: typeText(c["type"]) });
    });

    const searchParam = item["searchParam"] !== undefined ? paramName(item["searchParam"]) : undefined;
    if (searchParam !== undefined && !pNames.has(searchParam)) {
      fail("E-IR", `entry.searchParam ${JSON.stringify(searchParam)} in ${alias} is not a declared parameter.`);
    }
    if (searchParam !== undefined && parameters.some((p) => p.name === searchParam && p.serverOnly)) {
      fail("E-IR", `entry.searchParam ${JSON.stringify(searchParam)} in ${alias} cannot reference a serverOnly parameter.`);
    }

    let approximate: readonly string[] | undefined;
    if (item["approximate"] !== undefined) {
      const rawApprox = item["approximate"];
      if (!Array.isArray(rawApprox)) {
        fail("E-IR", `entry.approximate in ${alias} must be an array of column names.`);
      }
      const colNames = new Set(columns.map((c) => c.name));
      const seenApprox = new Set<string>();
      const outApprox: string[] = [];
      for (const name of rawApprox) {
        const s = nonEmptyStr(name, `entry.approximate item in ${alias}`);
        if (seenApprox.has(s)) {
          fail("E-IR", `Duplicate column ${JSON.stringify(s)} in entry.approximate for ${alias}.`);
        }
        if (columns.length > 0 && !colNames.has(s)) {
          fail("E-IR", `entry.approximate column ${JSON.stringify(s)} in ${alias} is not in entry.columns.`);
        }
        seenApprox.add(s);
        outApprox.push(s);
      }
      approximate = Object.freeze(outApprox);
    }

    const governance = item["governance"] !== undefined ? verifyGovernance(item["governance"], alias) : undefined;

    const base = {
      hash,
      planHash,
      alias,
      compilerVersion,
      parameters,
      columns: Object.freeze(columns),
      ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
      ...(searchParam !== undefined ? { searchParam } : {}),
      ...(approximate !== undefined ? { approximate } : {}),
      ...(governance !== undefined ? { governance } : {}),
    };

    if (target === "endpoints" || target === "handlers") {
      const route = nonEmptyStr(item["route"], "entry.route");
      if (!route.startsWith("/") || /[?#]|\.\./.test(route)) {
        fail("E-IR", `Invalid sealed route ${JSON.stringify(route)} in ${alias}.`);
      }
      entries.push(Object.freeze({ ...base, route }));
    } else if (target === "views") {
      if (!isPlain(item["view"])) fail("E-IR", `entry.view in ${alias} must be a plain object.`);
      checkKeys(item["view"], new Set(["database", "name"]), `view of ${alias}`);
      const view = Object.freeze({
        database: nonEmptyStr(item["view"]["database"], "view.database"),
        name: nonEmptyStr(item["view"]["name"], "view.name"),
      });
      entries.push(Object.freeze({ ...base, view }));
    } else if (target === "static") {
      const artifact = nonEmptyStr(item["artifact"], "entry.artifact");
      if (artifact.startsWith("/") || artifact.includes("\\") || /[?#]/.test(artifact) || /(?:^|\/)\.\.(?:\/|$)/.test(artifact)) {
        fail("E-IR", `Invalid static artifact path ${JSON.stringify(artifact)} in ${alias}.`);
      }
      const format = item["format"];
      if (format !== "json" && format !== "arrow") {
        fail("E-IR", `entry.format in ${alias} must be "json" or "arrow", got ${JSON.stringify(format)}.`);
      }
      let rowCount: number | undefined;
      if (item["rowCount"] !== undefined) {
        if (typeof item["rowCount"] !== "number" || !Number.isSafeInteger(item["rowCount"]) || item["rowCount"] < 0) {
          fail("E-IR", `entry.rowCount in ${alias} must be a non-negative integer.`);
        }
        rowCount = item["rowCount"];
      }
      let contentHash: string | undefined;
      if (item["contentHash"] !== undefined) {
        if (typeof item["contentHash"] !== "string" || !HASH_RE.test(item["contentHash"])) {
          fail("E-IR", `entry.contentHash in ${alias} must be a 64-character lowercase SHA-256 hex digest.`);
        }
        contentHash = item["contentHash"];
      }
      entries.push(
        Object.freeze({
          ...base,
          artifact,
          format,
          ...(rowCount !== undefined ? { rowCount } : {}),
          ...(contentHash !== undefined ? { contentHash } : {}),
        }),
      );
    } else {
      const sql = item["sql"];
      if (typeof sql !== "string" || !sql.trim() || /\0/.test(sql)) fail("E-IR", `entry.sql in ${alias} must be a non-empty SQL string.`);
      const settings = verifySettingsList(item["settings"], alias);
      verifySqlPayloadHash(hash, sql, parameters, settings, `Direct manifest entry ${JSON.stringify(alias)}`);
      entries.push(Object.freeze({ ...base, sql, settings }));
    }
  }

  for (const ref of optionRefs) {
    if (!hashes.has(ref)) fail("E-IR", `Manifest parameter options references unknown query hash ${ref}.`);
  }

  return Object.freeze({
    sealVersion: rawVersion === "1.1" ? ("1.1" as const) : ("1.0" as const),
    target,
    ...(generatedAt !== undefined ? { generatedAt } : {}),
    ...(migratedFrom !== undefined ? { migratedFrom } : {}),
    queries: Object.freeze(entries),
  }) as SealManifest;
}

/** Validate and migrate a legacy `"0.5"`, frozen `"1.0"`, or `"1.1"` manifest to canonical shape (§12.4, L11). */
export const migrateManifest: (raw: unknown) => SealManifest = /* @__PURE__ */ takes(
  "migrateManifest",
  1,
  (raw: unknown): SealManifest => validateManifestCore(raw),
);

/** Deterministic domain-separated canonical JSON signing payload for a `SealManifest` or `EndpointSpecInput[]` (§12.4, L10). */
export const canonicalManifestPayload: (manifest: SealManifestInput | readonly EndpointSpecInput[]) => string = /* @__PURE__ */ takes(
  "canonicalManifestPayload",
  1,
  (manifest: SealManifestInput | readonly EndpointSpecInput[]): string => buildCanonicalPayload(manifest),
);

/** Synchronously sign a `SealManifest` or `EndpointSpecInput[]` using pure-TS RFC 2104 HMAC-SHA256 (§12.4, L10). */
export const signManifest: (
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  options: SignManifestOptions,
) => ManifestSignature = /* @__PURE__ */ takes(
  "signManifest",
  "2 alg key keyId",
  (manifest: SealManifestInput | readonly EndpointSpecInput[], options: SignManifestOptions): ManifestSignature => {
    if (!isPlain(options)) fail("E-TYPE", "signManifest() requires an options object with { key }.");
    if (options.alg !== undefined && options.alg !== "hmac-sha256") {
      fail(
        "E-TYPE",
        options.alg === "ed25519"
          ? 'signManifest() supports synchronous "hmac-sha256" only; use signManifestAsync() for WebCrypto "ed25519".'
          : `Unsupported signing algorithm ${JSON.stringify(options.alg)}; expected "hmac-sha256".`,
      );
    }
    const key = assertKeyBytes(options.key, "signManifest({ key })", "E-TYPE");
    const keyId = assertKeyId(options.keyId, "signManifest({ keyId })", "E-TYPE");
    const sig = hmacSha256Hex(key, signingEnvelope(manifest, keyId));
    return Object.freeze({
      alg: "hmac-sha256" as const,
      ...(keyId !== undefined ? { keyId } : {}),
      sig,
    });
  },
);

/** Synchronously verify a detached HMAC-SHA256 signature in constant time (§12.4, L10). */
export const verifyManifestSignature: (
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  signature: ManifestSignature | string,
  options: VerifyManifestSignatureOptions,
) => boolean = /* @__PURE__ */ takes(
  "verifyManifestSignature",
  "3 key keyId",
  (
    manifest: SealManifestInput | readonly EndpointSpecInput[],
    signature: ManifestSignature | string,
    options: VerifyManifestSignatureOptions,
  ): boolean => {
    if (!isPlain(options)) fail("E-TYPE", "verifyManifestSignature() requires an options object with { key }.");
    const key = assertKeyBytes(options.key, "verifyManifestSignature({ key })", "E-TYPE");
    const expectedKeyId = assertKeyId(options.keyId, "verifyManifestSignature({ keyId })", "E-TYPE");
    const parsed = parseDetachedSignature(signature);
    if (!parsed.ok || parsed.sig.alg !== "hmac-sha256") return false;
    if (expectedKeyId !== undefined && parsed.sig.keyId !== expectedKeyId) return false;
    let envelope: string;
    try {
      envelope = signingEnvelope(manifest, parsed.sig.keyId);
    } catch {
      return false;
    }
    const expected = hmacSha256Hex(key, envelope);
    return constantTimeEqualHex(parsed.sig.sig, expected);
  },
);

/** Asynchronously sign a `SealManifest` or `EndpointSpecInput[]` using WebCrypto Ed25519 or HMAC-SHA256 (§12.4, L10). */
export const signManifestAsync: (
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  options: SignManifestAsyncOptions,
) => Promise<ManifestSignature> = /* @__PURE__ */ takes(
  "signManifestAsync",
  "2 alg privateKey key keyId",
  async (
    manifest: SealManifestInput | readonly EndpointSpecInput[],
    options: SignManifestAsyncOptions,
  ): Promise<ManifestSignature> => {
    if (!isPlain(options)) fail("E-TYPE", "signManifestAsync() requires an options object.");
    if (options.alg === "ed25519") {
      const privateKey = (options as { readonly privateKey?: unknown }).privateKey;
      if (!privateKey || typeof privateKey !== "object") {
        fail("E-TYPE", 'signManifestAsync({ alg: "ed25519" }) requires a WebCrypto privateKey.');
      }
      const keyId = assertKeyId(options.keyId, "signManifestAsync({ keyId })", "E-TYPE");
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof subtle.sign !== "function") {
        fail("E-CAPABILITY", "WebCrypto SubtleCrypto is required for Ed25519 manifest signing.");
      }
      const data = encodeUtf8Buf(signingEnvelope(manifest, keyId));
      const rawSig = await subtle.sign({ name: "Ed25519" }, privateKey as CryptoKey, data);
      return Object.freeze({
        alg: "ed25519" as const,
        ...(keyId !== undefined ? { keyId } : {}),
        sig: bytesToBase64Url(new Uint8Array(rawSig)),
      });
    }
    return signManifest(manifest, options as SignManifestOptions);
  },
);

/** Asynchronously verify a detached WebCrypto Ed25519 or HMAC-SHA256 signature (§12.4, L10). */
export const verifyManifestSignatureAsync: (
  manifest: SealManifestInput | readonly EndpointSpecInput[],
  signature: ManifestSignature | string,
  options: VerifyManifestSignatureAsyncOptions,
) => Promise<boolean> = /* @__PURE__ */ takes(
  "verifyManifestSignatureAsync",
  "3 publicKey key keyId",
  async (
    manifest: SealManifestInput | readonly EndpointSpecInput[],
    signature: ManifestSignature | string,
    options: VerifyManifestSignatureAsyncOptions,
  ): Promise<boolean> => {
    if (!isPlain(options)) fail("E-TYPE", "verifyManifestSignatureAsync() requires an options object.");
    if ("publicKey" in options && options.publicKey !== undefined) {
      const pk = options.publicKey;
      const isValidShape =
        (typeof pk === "string" && pk.length > 0) ||
        (pk instanceof Uint8Array && pk.byteLength > 0) ||
        (typeof pk === "object" && pk !== null && !(pk instanceof Uint8Array) && !Array.isArray(pk));
      if (!isValidShape) {
        fail("E-TYPE", "verifyManifestSignatureAsync({ publicKey }) requires a WebCrypto CryptoKey, PEM/base64/hex string, or key bytes.");
      }
      const expectedKeyId = assertKeyId(options.keyId, "verifyManifestSignatureAsync({ keyId })", "E-TYPE");
      const parsed = parseDetachedSignature(signature);
      if (!parsed.ok || parsed.sig.alg !== "ed25519") return false;
      if (expectedKeyId !== undefined && parsed.sig.keyId !== expectedKeyId) return false;
      const sigBytes = base64UrlToBytes(parsed.sig.sig);
      if (!sigBytes || sigBytes.byteLength !== 64) return false;
      const subtle = globalThis.crypto?.subtle;
      if (!subtle || typeof subtle.verify !== "function" || typeof subtle.importKey !== "function") {
        fail("E-CAPABILITY", "WebCrypto SubtleCrypto is required for Ed25519 manifest verification.");
      }
      let envelope: string;
      try {
        envelope = signingEnvelope(manifest, parsed.sig.keyId);
      } catch {
        return false;
      }
      try {
        const cryptoKey = await resolveEd25519CryptoKey(pk, subtle);
        if (!cryptoKey) return false;
        return Boolean(await subtle.verify({ name: "Ed25519" }, cryptoKey, sigBytes, encodeUtf8Buf(envelope)));
      } catch {
        return false;
      }
    }
    return verifyManifestSignature(manifest, signature, options as VerifyManifestSignatureOptions);
  },
);

const GET_AUTO_URL_LIMIT = 1800;

function validateSealedLogComment(raw: unknown, label = "logComment"): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) {
    fail("E-TYPE", `${label} must be a single-line string without CR, LF, or NUL.`);
  }
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : undefined;
}

function appendTailBytes(prev: Uint8Array, chunk: Uint8Array, maxLen = 8192): Uint8Array {
  if (chunk.length >= maxLen) return chunk.subarray(chunk.length - maxLen);
  const keep = Math.min(prev.length, maxLen - chunk.length);
  const out = new Uint8Array(keep + chunk.length);
  if (keep > 0) out.set(prev.subarray(prev.length - keep), 0);
  out.set(chunk, keep);
  return out;
}

function prepareRuntimeSigVerifier(
  target: unknown,
  options: { readonly signature?: ManifestSignature | string; readonly verifyKey?: string | Uint8Array; readonly publicKey?: CryptoKey | string | Uint8Array; readonly keyId?: string },
  label: string,
): {
  readonly hmacOptions?: VerifyManifestOptions;
  readonly ensureEd25519Verified?: () => Promise<void>;
} {
  const { signature, verifyKey, publicKey, keyId } = options;
  if (signature === undefined && verifyKey === undefined && publicKey === undefined && keyId === undefined) {
    return {};
  }
  if (verifyKey !== undefined && publicKey !== undefined) {
    fail("E-TYPE", `${label} accepts either { verifyKey } (HMAC-SHA256) or { publicKey } (Ed25519), not both.`);
  }
  if (verifyKey !== undefined) {
    return {
      hmacOptions: {
        ...(signature !== undefined ? { signature } : {}),
        verifyKey,
        ...(keyId !== undefined ? { keyId } : {}),
      },
    };
  }
  if (publicKey === undefined) {
    fail("E-MANIFEST", `${label} requires { verifyKey } or { publicKey } when { signature } or { keyId } is provided.`);
  }
  const isValidPk =
    (typeof publicKey === "string" && publicKey.length > 0) ||
    (publicKey instanceof Uint8Array && publicKey.byteLength > 0) ||
    (typeof publicKey === "object" && publicKey !== null && !(publicKey instanceof Uint8Array) && !Array.isArray(publicKey));
  if (!isValidPk) {
    fail("E-MANIFEST", `${label} { publicKey } must be a WebCrypto CryptoKey, PEM/base64/hex string, or key bytes.`);
  }
  if (signature === undefined) {
    fail("E-MANIFEST", `${label} requires { signature } when { publicKey } is provided.`);
  }
  const expectedKeyId = assertKeyId(keyId, "keyId", "E-MANIFEST");
  const parsed = parseDetachedSignature(signature);
  if (!parsed.ok) fail("E-MANIFEST", `Invalid detached signature: ${parsed.reason}`);
  if (parsed.sig.alg !== "ed25519") {
    fail("E-MANIFEST", `${label} requires an "ed25519" signature when { publicKey } is provided, got ${JSON.stringify(parsed.sig.alg)}.`);
  }
  if (expectedKeyId !== undefined && parsed.sig.keyId !== expectedKeyId) {
    fail(
      "E-MANIFEST",
      `Manifest signature keyId mismatch: expected ${JSON.stringify(expectedKeyId)}, got ${JSON.stringify(parsed.sig.keyId)}.`,
    );
  }
  const envelope = signingEnvelope(target, parsed.sig.keyId);
  const sigBytes = base64UrlToBytes(parsed.sig.sig);
  if (!sigBytes || sigBytes.byteLength !== 64) {
    fail("E-MANIFEST", "Invalid detached ed25519 signature bytes.");
  }

  let verifyOnce: Promise<void> | undefined;
  return {
    ensureEd25519Verified: (): Promise<void> => {
      if (!verifyOnce) {
        verifyOnce = (async () => {
          const subtle = globalThis.crypto?.subtle;
          if (!subtle || typeof subtle.verify !== "function" || typeof subtle.importKey !== "function") {
            fail("E-CAPABILITY", "WebCrypto SubtleCrypto is required for Ed25519 manifest verification.");
          }
          let ok = false;
          try {
            const cryptoKey = await resolveEd25519CryptoKey(publicKey, subtle);
            if (cryptoKey) {
              ok = Boolean(await subtle.verify({ name: "Ed25519" }, cryptoKey, sigBytes, encodeUtf8Buf(envelope)));
            }
          } catch {
            ok = false;
          }
          if (!ok) {
            fail("E-MANIFEST", `${label} Ed25519 signature verification failed (tampered payload or wrong publicKey).`);
          }
        })();
      }
      return verifyOnce;
    },
  };
}

/** Validate, migrate (from `"0.5"`), and optionally authenticate an untrusted `SealManifest` (§12.2, §12.4, L11). */
export const verifyManifest: (manifest: unknown, options?: VerifyManifestOptions) => SealManifest = /* @__PURE__ */ takes(
  "verifyManifest",
  "2 signature verifyKey keyId",
  (raw: unknown, options?: VerifyManifestOptions): SealManifest => {
    if (options && (options.verifyKey !== undefined || options.signature !== undefined || options.keyId !== undefined)) {
      if (!isPlain(raw)) fail("E-MANIFEST", "Seal manifest must be a plain object.");
      verifyDetachedHmacOrThrow(raw, options, "verifyManifest()");
    }
    return validateManifestCore(raw);
  },
);

const INT_BOUNDS: Readonly<Record<string, readonly [bigint, bigint]>> = {
  s8: [-128n, 127n], u8: [0n, 255n],
  s16: [-32768n, 32767n], u16: [0n, 65535n],
  s32: [-2147483648n, 2147483647n], u32: [0n, 4294967295n],
  s64: [-(1n << 63n), (1n << 63n) - 1n], u64: [0n, (1n << 64n) - 1n],
  s128: [-(1n << 127n), (1n << 127n) - 1n], u128: [0n, (1n << 128n) - 1n],
  s256: [-(1n << 255n), (1n << 255n) - 1n], u256: [0n, (1n << 256n) - 1n],
};

function parseInstantTicks(raw: string, precision: number, what: string): bigint {
  const m = ISO_INSTANT_RE.exec(raw);
  if (!m) fail("E-TYPE", `${what}: instant ${JSON.stringify(raw)} must be ISO-8601 with zone designator (S15).`);
  const year = BigInt(m[1]!), month = BigInt(m[2]!), day = BigInt(m[3]!);
  const hour = Number(m[4]), min = Number(m[5]), sec = m[6] === undefined ? 0 : Number(m[6]);
  if (month < 1n || month > 12n || day < 1n || day > 31n || hour > 23 || min > 59 || sec > 59) {
    fail("E-TYPE", `${what}: invalid instant ${JSON.stringify(raw)}.`);
  }
  const days = daysFromCivil(year, month, day);
  const check = civilDate(days);
  if (check.year !== year || check.month !== month || check.day !== day) {
    fail("E-TYPE", `${what}: invalid calendar date in ${JSON.stringify(raw)}.`);
  }
  let tzMin = 0;
  const zone = m[8]!;
  if (zone !== "Z") {
    const sign = zone[0] === "-" ? -1 : 1;
    const zh = Number(zone.slice(1, 3)), zm = Number(zone.slice(-2));
    if (zh > 23 || zm > 59) fail("E-TYPE", `${what}: invalid zone offset ${zone}.`);
    tzMin = sign * (zh * 60 + zm);
  }
  const epochSec = days * 86400n + BigInt(hour * 3600 + min * 60 + sec - tzMin * 60);
  const fracRaw = m[7] ?? "";
  if (fracRaw.length > precision && /[1-9]/.test(fracRaw.slice(precision))) {
    fail("E-TYPE", `${what}: fractional digits exceed precision ${precision} (S15).`);
  }
  const scale = 10n ** BigInt(precision);
  const frac = precision === 0 ? 0n : BigInt(fracRaw.slice(0, precision).padEnd(precision, "0"));
  return epochSec * scale + frac;
}

function unwrapScalarDtype(dtype: ChDtype): { readonly inner: ChDtype; readonly nullable: boolean } {
  let d = dtype;
  let nullable = false;
  while (d.kind === "nullable" || d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") {
    if (d.kind === "nullable") nullable = true;
    d = d.inner;
  }
  return { inner: d, nullable };
}

function canonicalScalar(value: unknown, dtype: ChDtype, typeStr: string, what: string): LiteralValue {
  const { inner: d, nullable } = unwrapScalarDtype(dtype);
  if (value === null) {
    if (!nullable) fail("E-TYPE", `${what} (${typeStr}) is not Nullable.`);
    return null;
  }

  switch (d.kind) {
    case "array": {
      if (!Array.isArray(value)) fail("E-TYPE", `${what} (${typeStr}) expects an array.`);
      const innerText = /^Array\((.*)\)$/.exec(typeStr)?.[1] ?? typeStr;
      return Object.freeze(value.map((el) => canonicalScalar(el, d.item, innerText, what)));
    }
    case "enum": {
      if (typeof value !== "string") fail("E-TYPE", `${what} expects an Enum label string, not ${typeof value}.`);
      if (!d.members.some(([label]) => label === value)) {
        fail("E-VALUE", `${what}: ${JSON.stringify(value)} is not in ${typeStr} (S25).`, {
          suggestion: `Valid values: ${d.members.map(([l]) => JSON.stringify(l)).join(", ")}.`,
        });
      }
      return value;
    }
    case "bool":
      if (typeof value !== "boolean") fail("E-TYPE", `${what} expects a boolean, not ${typeof value}.`);
      return value ? "true" : "false";
    case "int": {
      let n: bigint;
      if (typeof value === "bigint") n = value;
      else if (typeof value === "number") {
        if (!Number.isSafeInteger(value)) fail("E-TYPE", `${what} expects an integer for ${typeStr}, not ${String(value)} (S23).`);
        n = BigInt(value);
      } else {
        fail("E-TYPE", `${what} expects an integer for ${typeStr}, not ${typeof value}.`);
      }
      const [lo, hi] = INT_BOUNDS[`${d.signed ? "s" : "u"}${d.bits}`]!;
      if (n < lo || n > hi) fail("E-TYPE", `${what}: ${n} is out of range for ${typeStr}.`);
      return String(n);
    }
    case "float":
      if (typeof value !== "number") fail("E-TYPE", `${what} expects a number for ${typeStr}, not ${typeof value}.`);
      if (Number.isNaN(value)) return "nan";
      if (!Number.isFinite(value)) return value > 0 ? "inf" : "-inf";
      return Object.is(value, -0) ? "-0" : String(value);
    case "decimal": {
      const s =
        typeof value === "bigint" ? String(value)
        : typeof value === "number" && Number.isSafeInteger(value) ? String(value)
        : typeof value === "string" && DECIMAL_RE.test(value) ? value
        : isDecimalValue(value) ? formatDecimal(value.unscaled, value.scale)
        : fail("E-TYPE", `${what} expects exact decimal text, a safe integer, bigint, or DecimalValue for ${typeStr} (S23).`);
      const neg = s.startsWith("-");
      const [digits = "0", decimals = ""] = (neg ? s.slice(1) : s).split(".");
      const whole = digits.replace(/^0+(?=\d)/, "");
      const frac = decimals.replace(/0+$/, "");
      if (frac.length > d.scale || (whole !== "0" && whole.length + d.scale > d.precision)) {
        fail("E-TYPE", `${what}: ${s} does not fit ${typeStr} (S23).`);
      }
      const out = d.scale === 0 ? whole : `${whole}.${frac.padEnd(d.scale, "0")}`;
      return neg && /[1-9]/.test(out) ? `-${out}` : out;
    }
    case "string":
      if (typeof value !== "string") fail("E-TYPE", `${what} expects a string for ${typeStr}, not ${typeof value}.`);
      if (d.fixed !== undefined && new TextEncoder().encode(value).length > d.fixed) {
        fail("E-TYPE", `${what} exceeds FixedString(${d.fixed}) byte length.`);
      }
      return value;
    case "date": {
      let days: bigint;
      if (isDateValue(value)) {
        days = BigInt(value.days);
      } else if (value instanceof Date) {
        const ms = value.getTime();
        if (!Number.isFinite(ms)) fail("E-TYPE", `${what}: invalid Date.`);
        const msBig = BigInt(ms);
        if (msBig % 86_400_000n !== 0n) {
          fail("E-TYPE", `${what}: ${value.toISOString()} is not a UTC midnight calendar date for ${typeStr} (S15).`);
        }
        days = msBig / 86_400_000n;
      } else if (typeof value === "string") {
        const m = ISO_DATE_RE.exec(value);
        if (!m) fail("E-TYPE", `${what}: expected YYYY-MM-DD for ${typeStr}, got ${JSON.stringify(value)} (S15).`);
        const y = BigInt(m[1]!), mo = BigInt(m[2]!), da = BigInt(m[3]!);
        days = daysFromCivil(y, mo, da);
        const check = civilDate(days);
        if (check.year !== y || check.month !== mo || check.day !== da) fail("E-TYPE", `${what}: invalid calendar date ${JSON.stringify(value)}.`);
      } else {
        fail("E-TYPE", `${what} expects a Date, DateValue, or YYYY-MM-DD string for ${typeStr}.`);
      }
      const [lo, hi] = d.wide ? [-25567n, 120529n] : [0n, 65535n];
      if (days < lo || days > hi) fail("E-TYPE", `${what}: date out of range for ${typeStr}.`);
      return String(days);
    }
    case "datetime":
    case "datetime64": {
      const prec = d.kind === "datetime64" ? d.precision : 0;
      const scale = 10n ** BigInt(prec);
      let ticks: bigint;
      if (isInstantValue(value)) {
        const scaled = scaleInstantTicksExact(value.ticks, value.precision, prec);
        if (scaled === undefined) fail("E-TYPE", `${what}: ${value.toISOString()} has more precision than ${typeStr} (S15).`);
        ticks = scaled;
      } else if (value instanceof Date) {
        const ms = value.getTime();
        if (!Number.isFinite(ms)) fail("E-TYPE", `${what}: invalid Date.`);
        const scaled = BigInt(ms) * scale;
        if (scaled % 1000n !== 0n) fail("E-TYPE", `${what}: ${value.toISOString()} has more precision than ${typeStr} (S15).`);
        ticks = scaled / 1000n;
      } else if (typeof value === "string") {
        ticks = parseInstantTicks(value, prec, what);
      } else {
        fail("E-TYPE", `${what} expects an ISO-8601 instant string, Date, or InstantValue for ${typeStr}.`);
      }
      const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);
      const [min, max] =
        d.kind === "datetime64"
          ? [-least(1n << 63n, 62_135_596_800n * scale), least((1n << 63n) - 1n, 253_402_300_800n * scale - 1n)]
          : [0n, (1n << 32n) - 1n];
      if (ticks < min || ticks > max) fail("E-TYPE", `${what}: timestamp is outside the range of ${typeStr}.`);
      return String(ticks);
    }
    case "uuid":
      if (typeof value !== "string" || !UUID_RE.test(value)) fail("E-TYPE", `${what}: invalid UUID ${JSON.stringify(value)}.`);
      return value.toLowerCase();
    case "ipv4":
      if (typeof value !== "string" || !IPV4_RE.test(value)) {
        fail("E-TYPE", `${what}: invalid IPv4 ${JSON.stringify(value)}.`);
      }
      return value;
    case "ipv6": {
      const norm = typeof value === "string" ? canonicalIpv6(value) : undefined;
      if (norm === undefined) fail("E-TYPE", `${what}: invalid IPv6 ${JSON.stringify(value)}.`);
      return norm;
    }
    default:
      fail("E-TYPE", `${what}: unsupported sealed parameter type ${typeStr}.`);
  }
}

interface ParamBindTarget {
  readonly hash: string;
  readonly alias: string;
  readonly parameters: readonly SealedEntry["parameters"][number][];
}

function bindParamsForTarget(
  entry: ParamBindTarget,
  values?: Readonly<Record<string, BindValue>>,
  forServer = false,
): SealedCall {
  if (values !== undefined && !isPlain(values)) fail("E-TYPE", "Sealed query parameters must be a plain object.");
  const known = new Set<string>(entry.parameters.map((p) => p.name));
  const serverOnly = !forServer ? new Set<string>(entry.parameters.filter((p) => p.serverOnly).map((p) => p.name)) : undefined;
  if (values) {
    for (const k of Object.keys(values)) {
      if (FORBIDDEN_KEYS.has(k) || !known.has(k)) {
        fail("E-PARAM", `Sealed query ${JSON.stringify(entry.alias)} has no parameter ${JSON.stringify(k)}.`);
      }
      if (serverOnly?.has(k)) {
        fail("E-PARAM", `Parameter ${JSON.stringify(k)} on ${JSON.stringify(entry.alias)} is server-only and cannot be supplied by clients.`);
      }
    }
  }

  const bound: BoundParam[] = [];
  for (const p of entry.parameters) {
    if (!forServer && p.serverOnly) continue;
    const rawVal = values && Object.prototype.hasOwnProperty.call(values, p.name) ? values[p.name] : undefined;
    if (rawVal === undefined) {
      if (p.required) fail("E-UNBOUND", `Required parameter ${JSON.stringify(p.name)} is not bound for ${JSON.stringify(entry.alias)} (S26).`);
      continue;
    }
    const dtype = parseDtype(p.type);
    const what = `Parameter ${JSON.stringify(p.name)}`;
    if (p.many || dtype.kind === "array") {
      if (!Array.isArray(rawVal)) fail("E-TYPE", `${what} (${p.type}) expects an array.`);
      const itemDtype = dtype.kind === "array" ? dtype.item : dtype;
      const itemText = /^Array\((.*)\)$/.exec(p.type)?.[1] ?? p.type;
      const items = Object.freeze(rawVal.map((el) => canonicalScalar(el, itemDtype, itemText, what)));
      bound.push(Object.freeze({ name: p.name, type: p.type, value: items }));
    } else {
      const scalar = canonicalScalar(rawVal, dtype, p.type, what);
      bound.push(Object.freeze({ name: p.name, type: p.type, value: scalar }));
    }
  }
  return Object.freeze({ hash: entry.hash, params: Object.freeze(bound) });
}

/** Validate and canonically bind caller parameter values against a sealed manifest entry (§12.2, S23, S25, S26). */
export const bindSealedParams: (entry: SealedEntry, values?: Readonly<Record<string, BindValue>>) => SealedCall = /* @__PURE__ */ takes(
  "bindSealedParams",
  2,
  (entry: SealedEntry, values?: Readonly<Record<string, BindValue>>): SealedCall => bindParamsForTarget(entry, values),
);

/** Fresh random sealed `query_id` (#452); called only on Promise-returning paths (L10). */
const nextQueryId = (): string => randomQueryId("chdf-s");

function buildWireParamsForTarget(entry: ParamBindTarget, call: SealedCall, forServer = false): Readonly<Record<string, unknown>> {
  const present = new Set<string>(call.params.map((p) => p.name));
  const extraFlags: BoundParam[] = [];
  const omitted: ParamInfo[] = [];
  for (const p of entry.parameters) {
    if (!forServer && p.serverOnly) continue;
    if (!p.required) {
      if (present.has(p.name)) extraFlags.push({ name: `_chdf_set_${p.name}` as BoundParam["name"], type: "UInt8" as BoundParam["type"], value: "1" });
      else omitted.push({ name: p.name, type: p.type, required: false, many: Boolean(p.many) });
    }
  }
  return wireParams({ params: [...call.params, ...extraFlags], unbound: omitted });
}

interface SealedResponseMeta {
  readonly expectedRows: number | null;
  readonly expectedRowsExact: boolean;
  readonly summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
  /** Upstream `X-ClickHouse-Query-Id` (#452): a `createSealedHandler()` gateway assigns its own id server-side. */
  readonly serverQueryId?: string;
}

const SERVER_QUERY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const sealedResponseMeta = new WeakMap<TransportResponse, SealedResponseMeta>();

async function readSealedBody(
  res: Response,
  idleTimeoutMs: number,
  queryId: string,
  tag: string | null,
  attemptController: AbortController,
  outerSignal?: AbortSignal,
  totalSignal?: AbortSignal,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let receivedBytes = 0;
    let doneRead = false;
    try {
      if (maxBytes !== undefined && !res.headers.get("content-encoding")) {
        const clHdr = res.headers.get("content-length");
        if (clHdr !== null) {
          const cl = Number(clHdr.trim());
          if (Number.isFinite(cl) && cl > maxBytes) {
            const err = resultBytesBudgetError(cl, maxBytes);
            if (!attemptController.signal.aborted) attemptController.abort(err);
            throw err;
          }
        }
      }
      for (;;) {
        const { done, value } = await readChunkWithIdleTimeout(reader, idleTimeoutMs, attemptController);
        if (done) {
          doneRead = true;
          break;
        }
        if (value && value.length) {
          receivedBytes += value.length;
          if (maxBytes !== undefined && receivedBytes > maxBytes) {
            const err = resultBytesBudgetError(receivedBytes, maxBytes);
            if (!attemptController.signal.aborted) attemptController.abort(err);
            throw err;
          }
          chunks.push(value);
        }
      }
      return concatBytes(chunks);
    } catch (err) {
      const partial = concatBytes(chunks);
      if (err instanceof ChdfError) throw err;
      if (outerSignal?.aborted) throw toAbortError(outerSignal.reason, "Query was cancelled by AbortSignal.");
      if (totalSignal?.aborted && totalSignal.reason instanceof ChdfError) throw totalSignal.reason;
      const block = findExceptionBlock(partial, tag);
      if (block) throwServerError(block.message, queryId);
      const text = decodeUtf8(partial);
      if (/Code:\s*\d+\.\s*DB::Exception:/.test(text)) throwServerError(text, queryId);
      if (isAbortErr(err)) throw toAbortError(err, "Stream read was aborted.");
      fail("E-STREAM-TRUNCATED", `Response body read failed: ${err instanceof Error ? err.message : String(err)}`, {
        retryable: true,
        cause: err,
      });
    } finally {
      if (!doneRead) {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  }
  try {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (maxBytes !== undefined && buf.byteLength > maxBytes) failResultBytesBudget(buf.byteLength, maxBytes);
    return buf;
  } catch (err) {
    throw classifyFetchError(err, outerSignal, attemptController.signal, totalSignal);
  }
}

function responseCodecOf(res: Response, fallback: Codec): Codec {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  const chFmt = (res.headers.get("x-clickhouse-format") ?? "").toLowerCase();
  if (ct.includes(ARROW_MIME) || chFmt === "arrowstream") return "arrow_uncompressed";
  if (chFmt === "rowbinarywithnamesandtypes") return "row_binary";
  return fallback;
}

/** Create a compiler-free `Transport` (`kind: "endpoint"`) that executes only manifest-approved `SealedCall`s (§12.2). */
export const createEndpointTransport: (options: EndpointTransportOptions) => Transport = /* @__PURE__ */ takes(
  "createEndpointTransport",
  "1 manifest url auth fetch idleTimeout idleTimeoutMs headerTimeout timeout retry headers waitEndOfQuery arrow signature verifyKey publicKey keyId paramsInBody method",
  (options: EndpointTransportOptions): Transport => {
    const sigPrep = prepareRuntimeSigVerifier(options.manifest, options, "createEndpointTransport()");
    const manifest = sigPrep.hmacOptions
      ? verifyManifest(options.manifest, sigPrep.hmacOptions)
      : verifyManifest(options.manifest);
    if (manifest.target === "static") {
      fail("E-CAPABILITY", 'createEndpointTransport() does not support target "static" manifests; use createStaticSealedClient().');
    }
    const ensureVerified = sigPrep.ensureEd25519Verified;
    const baseUrl = validateBaseUrl(options.url);
    const doFetch = options.fetch ?? globalThis.fetch;
    if (typeof doFetch !== "function") fail("E-CAPABILITY", "No fetch implementation available.");
    if (options.paramsInBody !== undefined && typeof options.paramsInBody !== "boolean") {
      fail("E-TYPE", "paramsInBody must be a boolean.");
    }
    const paramsInBody = options.paramsInBody === true;
    const reqMethod = options.method ?? "POST";
    if (reqMethod !== "POST" && reqMethod !== "GET" && reqMethod !== "auto") {
      fail("E-TYPE", `createEndpointTransport({ method }) must be "POST", "GET", or "auto", got ${String(options.method)}.`);
    }
    if (reqMethod === "GET" && paramsInBody) {
      fail("E-TYPE", 'createEndpointTransport({ method: "GET" }) cannot be combined with { paramsInBody: true }.');
    }
    if (options.idleTimeout !== undefined && options.idleTimeoutMs !== undefined) {
      fail("E-TYPE", "createEndpointTransport() cannot specify both idleTimeout and deprecated idleTimeoutMs.");
    }
    let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
    if (options.idleTimeout !== undefined) {
      idleTimeoutMs = parseOptionalTimeoutMs(options.idleTimeout)!;
    } else if (options.idleTimeoutMs !== undefined) {
      if (typeof options.idleTimeoutMs !== "number" || !Number.isFinite(options.idleTimeoutMs) || options.idleTimeoutMs < 0) {
        fail("E-TYPE", `idleTimeoutMs must be a non-negative finite number, got ${String(options.idleTimeoutMs)}.`);
      }
      idleTimeoutMs = options.idleTimeoutMs;
    }
    const defaultHeaderTimeoutMs = parseOptionalTimeoutMs(options.headerTimeout);
    const defaultTotalTimeoutMs = parseOptionalTimeoutMs(options.timeout);
    const retryOpts = validateRetryOptions(options.retry);
    const baseHeaders = options.headers !== undefined ? validateHeaders(options.headers, "createEndpointTransport({ headers })") : undefined;
    const waitEndOfQuery = options.waitEndOfQuery === true;
    const allowArrow = options.arrow !== false;

    const byHash = new Map<string, SealedEntry>();
    for (const q of manifest.queries) byHash.set(q.hash, q);

    const capabilities: Capabilities = Object.freeze({
      serverVersion: "endpoint",
      serverTimeZone: "UTC",
      multiReplica: "unknown" as const,
      headersReadable: true,
      framedResponses: false,
      exceptionTag: false,
      codec: allowArrow && getArrowCodec() ? ("arrow_uncompressed" as const) : ("row_binary" as const),
      dictionaryEncoding: false,
      httpCompression: true,
      serverQueryCache: false,
      nullSafeJoin: true,
      cancel: "none" as const,
      overflow: Object.freeze([]),
      settings: Object.freeze([]),
    });

    return Object.freeze({
      kind: "endpoint" as const,
      async probe(): Promise<{ readonly capabilities: Capabilities }> {
        return { capabilities };
      },
      async execute(request: TransportRequest): Promise<TransportResponse> {
        if (ensureVerified) await ensureVerified();
        const q = request.query;
        if ("wireSql" in q) {
          fail("E-CAPABILITY", "Endpoint transport executes SealedCall only, never CompiledQuery SQL (§12.2).");
        }
        const entry = byHash.get(q.hash);
        if (!entry) fail("E-NAME", `Sealed query hash ${q.hash} is not in this manifest.`);

        const params = buildWireParamsForTarget(entry, q);
        const wantArrow = allowArrow && getArrowCodec() !== undefined;
        const requestedFormat = wantArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes";
        const mergedHeaders =
          request.headers !== undefined
            ? Object.freeze({ ...(baseHeaders ?? {}), ...validateHeaders(request.headers) })
            : baseHeaders;
        const reqTraceparent = request.traceparent !== undefined ? validateTraceparent(request.traceparent) : undefined;
        const reqLogComment = validateSealedLogComment(request.logComment);
        const headerTimeoutMs =
          request.headerTimeout !== undefined ? parseOptionalTimeoutMs(request.headerTimeout) : defaultHeaderTimeoutMs;
        const totalTimeoutMs =
          request.timeout !== undefined ? parseOptionalTimeoutMs(request.timeout) : defaultTotalTimeoutMs;
        const reqRetryOpts = resolveRetryOptions(request.retry, retryOpts);
        const isTokenAuth = Boolean(options.auth && "token" in options.auth && typeof options.auth.token === "function");

        const buildAttemptRequest = async (attemptQueryId: string, forceRefresh = false): Promise<{
          readonly url: string;
          readonly method: "GET" | "POST";
          readonly headers: Readonly<Record<string, string>>;
          readonly body?: string | FormData;
          readonly redirect: "error";
        }> => {
          if (manifest.target === "handlers" || manifest.target === "endpoints") {
            const routeEntry = entry as SealedRouteEntry;
            const authHdrs = await authHeaders(options.auth, forceRefresh);
            const headers: Record<string, string> = { ...(mergedHeaders ?? {}), ...authHdrs };
            if (reqTraceparent !== undefined) headers["traceparent"] = reqTraceparent;
            if (reqLogComment !== undefined && !("x-chdf-log-comment" in headers)) {
              headers["x-chdf-log-comment"] = reqLogComment;
            }
            if (!headers["accept"]) {
              if (wantArrow) headers["accept"] = `${ARROW_MIME}, application/octet-stream`;
              else if (manifest.target === "endpoints") headers["accept"] = "application/octet-stream";
            }
            const pairs: [string, string][] = [["query_id", attemptQueryId]];
            for (const [k, v] of Object.entries(params)) pairs.push([`param_${k}`, paramText(v)]);
            const basePath = baseUrl.pathname.replace(/\/+$/, "");
            const originRoute = `${baseUrl.protocol}//${baseUrl.host}${basePath}${routeEntry.route}`;
            const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
            const targetUrl = qs ? `${originRoute}?${qs}` : originRoute;
            const useGet =
              reqMethod === "GET" ||
              (reqMethod === "auto" && !paramsInBody && targetUrl.length <= GET_AUTO_URL_LIMIT);
            if (useGet) {
              return { url: targetUrl, method: "GET", headers, redirect: "error" };
            }
            const paramKeysCount = Object.keys(params).length;
            if ((paramsInBody && paramKeysCount > 0) || targetUrl.length > MULTIPART_THRESHOLD) {
              const form = new FormData();
              for (const [k, v] of pairs) {
                if (k === "query_id") continue;
                form.append(k, v);
              }
              return {
                url: `${originRoute}?query_id=${encodeURIComponent(attemptQueryId)}`,
                method: "POST",
                headers,
                body: form,
                redirect: "error",
              };
            }
            return { url: targetUrl, method: "POST", headers, redirect: "error" };
          }
          if (manifest.target === "views") {
            const viewEntry = entry as SealedViewEntry;
            const viewArgs: string[] = [];
            for (const p of entry.parameters) {
              if (!p.required) viewArgs.push(`_chdf_set_${p.name} = {_chdf_set_${p.name}:UInt8}`);
              viewArgs.push(`${p.name} = {${p.name}:${p.type}}`);
            }
            const callExpr = `${quoteIdent(viewEntry.view.database)}.${quoteIdent(viewEntry.view.name)}${viewArgs.length ? `(${viewArgs.join(", ")})` : ""}`;
            const viewSettings: Record<string, string> = {};
            if (waitEndOfQuery) viewSettings["wait_end_of_query"] = "1";
            if (reqLogComment !== undefined) {
              viewSettings["log_comment"] = entry.planHash ? `chdf:${entry.planHash} ${reqLogComment}` : reqLogComment;
            }
            return encodeHttpRequest({
              baseUrl,
              sql: `SELECT * FROM ${callExpr} FORMAT ${requestedFormat}`,
              params,
              ...(Object.keys(viewSettings).length ? { settings: viewSettings } : {}),
              queryId: attemptQueryId,
              auth: options.auth,
              ...(forceRefresh ? { forceRefresh: true } : {}),
              ...(paramsInBody ? { paramsInBody: true } : {}),
              ...(mergedHeaders ? { headers: mergedHeaders } : {}),
              ...(reqTraceparent !== undefined ? { traceparent: reqTraceparent } : {}),
            });
          }
          const directEntry = entry as SealedDirectEntry;
          const settings: Record<string, string> = {};
          if (waitEndOfQuery) settings["wait_end_of_query"] = "1";
          for (const [k, v] of directEntry.settings) settings[k] = v;
          if (reqLogComment !== undefined && !Object.prototype.hasOwnProperty.call(settings, "log_comment")) {
            settings["log_comment"] = entry.planHash ? `chdf:${entry.planHash} ${reqLogComment}` : reqLogComment;
          }
          const directBaseSql = directEntry.sql.replace(/\s+FORMAT\s+[A-Za-z0-9_]+\s*;?\s*$/i, "").replace(/;\s*$/, "");
          return encodeHttpRequest({
            baseUrl,
            sql: `${directBaseSql}\nFORMAT ${requestedFormat}`,
            params,
            ...(Object.keys(settings).length ? { settings } : {}),
            queryId: attemptQueryId,
            auth: options.auth,
            ...(forceRefresh ? { forceRefresh: true } : {}),
            ...(paramsInBody ? { paramsInBody: true } : {}),
            ...(mergedHeaders ? { headers: mergedHeaders } : {}),
            ...(reqTraceparent !== undefined ? { traceparent: reqTraceparent } : {}),
          });
        };

        const serverBuffered =
          manifest.target === "views"
            ? waitEndOfQuery
            : manifest.target === "direct"
              ? (() => {
                  const s: Record<string, string> = {};
                  if (waitEndOfQuery) s["wait_end_of_query"] = "1";
                  for (const [k, v] of (entry as SealedDirectEntry).settings) s[k] = v;
                  return s["wait_end_of_query"] === "1" || s["http_wait_end_of_query"] === "1";
                })()
              : false;

        const totalController = new AbortController();
        const onOuter = () => totalController.abort(request.signal?.reason);
        if (request.signal) {
          if (request.signal.aborted) totalController.abort(request.signal.reason);
          else request.signal.addEventListener("abort", onOuter, { once: true });
        }
        const totalTimer =
          totalTimeoutMs !== undefined
            ? setTimeout(() => {
                totalController.abort(
                  new ChdfError("E-NETWORK", `Sealed request exceeded total timeout of ${totalTimeoutMs}ms.`, { retryable: true }),
                );
              }, totalTimeoutMs)
            : undefined;

        let keepCleanup = false;
        try {
          let transientAttempt = 0;
          let reqIndex = 0;
          let tokenRefreshed = false;
          let nextForceRefresh = false;

          for (;;) {
            if (request.signal?.aborted) throw toAbortError(request.signal.reason, "Query was cancelled by AbortSignal.");
            if (totalController.signal.aborted) {
              throw classifyFetchError(totalController.signal.reason, request.signal, undefined, totalController.signal);
            }
            const attemptQueryId = reqIndex === 0 ? request.queryId : `${request.queryId}-r${reqIndex}`;
            const forceRefresh = nextForceRefresh;
            nextForceRefresh = false;
            const req = await buildAttemptRequest(attemptQueryId, forceRefresh);

            const attemptController = new AbortController();
            const onTotalAbort = () => attemptController.abort(totalController.signal.reason);
            if (totalController.signal.aborted) attemptController.abort(totalController.signal.reason);
            else totalController.signal.addEventListener("abort", onTotalAbort, { once: true });

            const headerTimer =
              headerTimeoutMs !== undefined
                ? setTimeout(() => {
                    attemptController.abort(
                      new ChdfError("E-NETWORK", `Timed out waiting ${headerTimeoutMs}ms for response headers.`, { retryable: true }),
                    );
                  }, headerTimeoutMs)
                : undefined;

            let res: Response;
            try {
              const init: RequestInit = {
                method: req.method,
                headers: req.headers,
                signal: attemptController.signal,
                ...(req.body !== undefined ? { body: req.body } : {}),
              };
              res = await fetchWithRedirectBlock(doFetch, req.url, init);
            } catch (err) {
              if (headerTimer !== undefined) clearTimeout(headerTimer);
              totalController.signal.removeEventListener("abort", onTotalAbort);
              const classified = classifyFetchError(err, request.signal, attemptController.signal, totalController.signal);
              const canRetry =
                !request.signal?.aborted &&
                !totalController.signal.aborted &&
                shouldRetryError(reqRetryOpts, classified, transientAttempt + 1);
              if (!canRetry) throw classified;
              const exp = Math.min(reqRetryOpts.maxDelayMs, reqRetryOpts.baseDelayMs * 2 ** transientAttempt);
              const delay = exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
              await sleepAbortable(delay, totalController.signal, request.signal);
              transientAttempt++;
              reqIndex++;
              continue;
            }
            if (headerTimer !== undefined) clearTimeout(headerTimer);

            if (
              res.status === 401 &&
              isTokenAuth &&
              !tokenRefreshed &&
              !request.signal?.aborted &&
              !totalController.signal.aborted
            ) {
              tokenRefreshed = true;
              nextForceRefresh = true;
              try { await res.body?.cancel(); } catch { /* ignore */ }
              totalController.signal.removeEventListener("abort", onTotalAbort);
              reqIndex++;
              continue;
            }

            if (
              RETRYABLE_HTTP_STATUS.has(res.status) &&
              !request.signal?.aborted &&
              !totalController.signal.aborted &&
              shouldRetryError(
                reqRetryOpts,
                new ChdfError("E-NETWORK", `Sealed endpoint responded with retryable HTTP ${res.status}.`, {
                  retryable: true,
                  httpStatus: res.status,
                }),
                transientAttempt + 1,
              )
            ) {
              const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), reqRetryOpts.maxDelayMs);
              try { await res.body?.cancel(); } catch { /* ignore */ }
              totalController.signal.removeEventListener("abort", onTotalAbort);
              const exp = Math.min(reqRetryOpts.maxDelayMs, reqRetryOpts.baseDelayMs * 2 ** transientAttempt);
              const delay = retryAfterMs !== undefined ? retryAfterMs : exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
              await sleepAbortable(delay, totalController.signal, request.signal);
              transientAttempt++;
              reqIndex++;
              continue;
            }

            const excCode = res.headers.get("x-clickhouse-exception-code");
            const excTag = res.headers.get("x-clickhouse-exception-tag");
            const sumHdr = res.headers.get("x-clickhouse-summary");
            const rawServerQid = res.headers.get("x-clickhouse-query-id");
            const serverQueryId = rawServerQid !== null && SERVER_QUERY_ID_RE.test(rawServerQid) ? rawServerQid : undefined;
            const effectiveQueryId = serverQueryId ?? attemptQueryId;
            const isErr = res.status >= 400 || excCode !== null;
            const maxResultBytes = isErr ? undefined : getRequestLimits(request)?.maxResultBytes;

            if (isErr) {
              try {
                const errBuf = await readSealedBody(res, idleTimeoutMs, effectiveQueryId, excTag, attemptController, request.signal, totalController.signal, undefined);
                throwServerError(decodeUtf8(errBuf), effectiveQueryId, excCode, `HTTP ${res.status}`, res.status);
              } finally {
                totalController.signal.removeEventListener("abort", onTotalAbort);
              }
            }

            const defaultCodec: Codec =
              manifest.target === "views" || manifest.target === "direct"
                ? wantArrow
                  ? "arrow_uncompressed"
                  : "row_binary"
                : "row_binary";
            const codec = responseCodecOf(res, defaultCodec);
            const arrow = codec !== "row_binary" && codec !== "json_compact" ? getArrowCodec() : undefined;
            if (codec !== "row_binary" && codec !== "json_compact" && !arrow) {
              totalController.signal.removeEventListener("abort", onTotalAbort);
              try { await res.body?.cancel(); } catch { /* ignore */ }
              fail("E-CAPABILITY", "Server returned ArrowStream, but @chdf/chdf/arrow is not imported.", {
                suggestion: 'Import "@chdf/chdf/arrow" before creating the sealed client, or pass { arrow: false }.',
              });
            }

            const hdr = parseSummaryHeader(sumHdr);
            const expectedRows =
              hdr?.resultRows !== undefined && (serverBuffered || hdr.resultRows > 0) ? hdr.resultRows : null;

            const cleanupOuterAndListeners = (): void => {
              totalController.signal.removeEventListener("abort", onTotalAbort);
              if (totalTimer !== undefined) clearTimeout(totalTimer);
              if (request.signal) request.signal.removeEventListener("abort", onOuter);
            };

            if (
              !request.small &&
              ((codec === "arrow_uncompressed" && arrow?.createBatchDecoder) || codec === "row_binary") &&
              res.body &&
              typeof res.body.getReader === "function"
            ) {
              keepCleanup = true;
              const liveRes = res;
              const reader = liveRes.body!.getReader();
              async function* streamBatches(): AsyncIterable<Uint8Array> {
                let tail: Uint8Array = new Uint8Array(0);
                let receivedBytes = 0;
                let streamDone = false;
                try {
                  for (;;) {
                    let readRes: ReadableStreamReadResult<Uint8Array>;
                    try {
                      readRes = await readChunkWithIdleTimeout(reader, idleTimeoutMs, attemptController);
                    } catch (err) {
                      if (err instanceof ChdfError) throw err;
                      if (request.signal?.aborted) throw toAbortError(request.signal.reason, "Query was cancelled by AbortSignal.");
                      if (totalController.signal.aborted && totalController.signal.reason instanceof ChdfError) throw totalController.signal.reason;
                      const block = findExceptionBlock(tail, excTag);
                      if (block) throwServerError(block.message, effectiveQueryId);
                      const text = decodeUtf8(tail);
                      if (/Code:\s*\d+\.\s*DB::Exception:/.test(text)) throwServerError(text, effectiveQueryId);
                      if (isAbortErr(err)) throw toAbortError(err, "Stream read was aborted.");
                      fail("E-STREAM-TRUNCATED", `Response body read failed: ${err instanceof Error ? err.message : String(err)}`, {
                        retryable: true,
                        cause: err,
                      });
                    }
                    if (readRes.done) {
                      streamDone = true;
                      break;
                    }
                    const chunk = readRes.value;
                    if (!chunk || !chunk.length) continue;
                    receivedBytes += chunk.length;
                    if (maxResultBytes !== undefined && receivedBytes > maxResultBytes) {
                      const err = resultBytesBudgetError(receivedBytes, maxResultBytes);
                      if (!attemptController.signal.aborted) attemptController.abort(err);
                      throw err;
                    }
                    tail = appendTailBytes(tail, chunk);
                    yield chunk;
                  }
                  const block = findExceptionBlock(tail, excTag);
                  if (block) throwServerError(block.message, effectiveQueryId);
                } finally {
                  if (!streamDone) {
                    if (!attemptController.signal.aborted) {
                      attemptController.abort(new ChdfError("E-ABORTED", "Stream consumer stopped early.", { retryable: false }));
                    }
                    try { await reader.cancel(); } catch { /* ignore */ }
                  }
                  try { reader.releaseLock(); } catch { /* ignore */ }
                  cleanupOuterAndListeners();
                }
              }
              const out: TransportResponse = Object.freeze({ codec, batches: streamBatches() });
              if (hdr || expectedRows !== null || serverQueryId !== undefined) {
                sealedResponseMeta.set(out, {
                  expectedRows,
                  expectedRowsExact: serverBuffered,
                  ...(hdr?.summary ? { summary: hdr.summary } : {}),
                  ...(serverQueryId !== undefined ? { serverQueryId } : {}),
                });
              }
              return out;
            }

            let buf: Uint8Array;
            try {
              buf = await readSealedBody(res, idleTimeoutMs, effectiveQueryId, excTag, attemptController, request.signal, totalController.signal, maxResultBytes);

              // §9.4 Rule 5: always scan for mid-stream ClickHouse `__exception__` blocks (essential when wait_end_of_query=0).
              const block = findExceptionBlock(buf, excTag);
              if (block) throwServerError(block.message, effectiveQueryId);

              if (arrow) {
                const bad = arrow.checkFraming(buf);
                if (bad) fail("E-STREAM-TRUNCATED", bad, { retryable: true });
              }
            } catch (err) {
              totalController.signal.removeEventListener("abort", onTotalAbort);
              if (
                request.small === true &&
                err instanceof ChdfError &&
                err.code === "E-STREAM-TRUNCATED" &&
                err.retryable === true &&
                !request.signal?.aborted &&
                !totalController.signal.aborted &&
                shouldRetryError(reqRetryOpts, err, transientAttempt + 1)
              ) {
                try { await res.body?.cancel(); } catch { /* ignore */ }
                const exp = Math.min(reqRetryOpts.maxDelayMs, reqRetryOpts.baseDelayMs * 2 ** transientAttempt);
                const delay = exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
                await sleepAbortable(delay, totalController.signal, request.signal);
                transientAttempt++;
                reqIndex++;
                continue;
              }
              throw err;
            }
            totalController.signal.removeEventListener("abort", onTotalAbort);

            async function* oneBatch(): AsyncIterable<Uint8Array> { yield buf; }
            const out: TransportResponse = Object.freeze({ codec, batches: oneBatch() });
            if (hdr || expectedRows !== null || serverQueryId !== undefined) {
              sealedResponseMeta.set(out, {
                expectedRows,
                expectedRowsExact: serverBuffered,
                ...(hdr?.summary ? { summary: hdr.summary } : {}),
                ...(serverQueryId !== undefined ? { serverQueryId } : {}),
              });
            }
            return out;
          }
        } finally {
          if (!keepCleanup) {
            if (totalTimer !== undefined) clearTimeout(totalTimer);
            if (request.signal) request.signal.removeEventListener("abort", onOuter);
          }
        }
      },
    });
  },
);

interface SealedCacheEntry {
  readonly hash: string;
  readonly planHash: string;
  readonly alias: string;
  readonly table: TableImpl;
  readonly expiresAt: number;
  readonly bytes: number;
  readonly wireBytes: number;
  readonly detach?: () => void;
}

function sortedHeaderPairs(hdrs: Readonly<Record<string, string>>): readonly [string, string][] {
  return Object.entries(hdrs).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

function scopeUrlPart(rawUrl: string | undefined): string {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return rawUrl;
  }
}

function scopeAuthPart(auth: SealedClientOptions["auth"]): string {
  if (!auth) return "none";
  if ("basic" in auth) {
    return `basic:${hashStringHex(`${auth.basic.user}\0${auth.basic.password}`)}`;
  }
  if ("user" in auth) {
    return `basic:${hashStringHex(`${auth.user}\0${auth.password}`)}`;
  }
  if ("token" in auth) {
    return typeof auth.token === "string" ? `token:${hashStringHex(auth.token)}` : "token:dynamic";
  }
  if ("headers" in auth) {
    return typeof auth.headers === "function"
      ? "headers:dynamic"
      : `headers:${hashStringHex(JSON.stringify(sortedHeaderPairs(auth.headers)))}`;
  }
  return "custom";
}

function resolveCacheConfig(
  raw: SealedClientOptions["cache"],
  defaultEnabled = true,
  allowIdentity = true,
): {
  readonly enabled: boolean;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly identity?: string;
} {
  if (raw === false || (raw === undefined && !defaultEnabled)) {
    return { enabled: false, maxEntries: 0, maxBytes: 0 };
  }
  if (raw === undefined || raw === true) {
    return { enabled: true, maxEntries: DEFAULT_CACHE_MAX_ENTRIES, maxBytes: DEFAULT_CACHE_MAX_BYTES };
  }
  const obj = allowIdentity
    ? given(raw, "cache", "maxEntries", "maxBytes", "identity")
    : given(raw, "cache", "maxEntries", "maxBytes");
  const maxEntries = obj["maxEntries"] === undefined ? DEFAULT_CACHE_MAX_ENTRIES : obj["maxEntries"];
  if (typeof maxEntries !== "number" || !Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    fail("E-TYPE", `cache.maxEntries must be a positive integer, got ${String(maxEntries)}.`);
  }
  const maxBytes = obj["maxBytes"] === undefined ? DEFAULT_CACHE_MAX_BYTES : obj["maxBytes"];
  if (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    fail("E-TYPE", `cache.maxBytes must be a positive integer, got ${String(maxBytes)}.`);
  }
  let identity: string | undefined;
  if (allowIdentity && obj["identity"] !== undefined) {
    if (typeof obj["identity"] !== "string" || !obj["identity"]) {
      fail("E-TYPE", "cache.identity must be a non-empty string.");
    }
    identity = obj["identity"];
  }
  return { enabled: true, maxEntries, maxBytes, ...(identity !== undefined ? { identity } : {}) };
}

function buildSealedClientCommon(
  resolve: (aliasOrHash: string) => SealedEntry,
  execFn: (entry: SealedEntry, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions) => Promise<Table>,
) {
  const scalarOptSet = new Set([...EXEC_OPTS.split(" "), "column", "strict"]);
  const paramSchemaCache = new Map<string, ChdfStandardSchema<any, any>>();

  return {
    call: takes("call", 2, (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>): SealedCall =>
      bindSealedParams(resolve(aliasOrHash), params),
    ),
    run: takes(
      "run",
      `3 ${EXEC_OPTS}`,
      (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Table> =>
        execFn(resolve(aliasOrHash), params, execOptions),
    ),
    one: takes(
      "one",
      `3 ${EXEC_OPTS}`,
      async (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Readonly<Record<string, unknown>>> => {
        const table = await execFn(resolve(aliasOrHash), params, execOptions);
        if (table.numRows === 0) fail("E-LAW", "one() expected exactly 1 row, got 0 rows.");
        if (table.numRows > 1) fail("E-LAW", "one() expected 1 row, got multiple rows.");
        return table.toObjects()[0]!;
      },
    ),
    maybeOne: takes(
      "maybeOne",
      `3 ${EXEC_OPTS}`,
      async (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Readonly<Record<string, unknown>> | undefined> => {
        const table = await execFn(resolve(aliasOrHash), params, execOptions);
        if (table.numRows === 0) return undefined;
        if (table.numRows > 1) fail("E-LAW", "maybeOne() expected at most 1 row, got multiple rows.");
        return table.toObjects()[0]!;
      },
    ),
    scalar: takes(
      "scalar",
      `3 ${EXEC_OPTS} column strict`,
      async (
        aliasOrHash: string,
        arg1?: string | Readonly<Record<string, BindValue>> | (ExecOptions & { readonly column?: string; readonly strict?: boolean }),
        arg2?: ExecOptions & { readonly column?: string; readonly strict?: boolean },
      ): Promise<unknown> => {
        const entry = resolve(aliasOrHash);
        let params: Readonly<Record<string, BindValue>> | undefined;
        let execOptions: (ExecOptions & { readonly column?: string; readonly strict?: boolean }) | undefined;
        if (typeof arg1 === "string") {
          if (arg2?.column !== undefined) fail("E-TYPE", "scalar() cannot specify column both as the second argument and in options.");
          execOptions = { ...(arg2 ?? {}), column: arg1 };
        } else if (arg2 === undefined && isPlain(arg1)) {
          const keys = Object.keys(arg1);
          const clientParams = new Set<string>(entry.parameters.filter((p) => !p.serverOnly).map((p) => p.name));
          if (keys.length > 0 && keys.every((k) => scalarOptSet.has(k)) && keys.some((k) => !clientParams.has(k))) {
            execOptions = arg1 as ExecOptions & { readonly column?: string; readonly strict?: boolean };
          } else {
            params = arg1 as Readonly<Record<string, BindValue>>;
          }
        } else {
          params = arg1 as Readonly<Record<string, BindValue>> | undefined;
          execOptions = arg2;
        }
        const column = execOptions?.column;
        if (column !== undefined && typeof column !== "string") fail("E-TYPE", `scalar() column option must be a string, not ${typeof column}.`);
        const strictMode = execOptions?.strict;
        if (strictMode !== undefined && typeof strictMode !== "boolean") fail("E-TYPE", `scalar() strict option must be a boolean, not ${typeof strictMode}.`);
        if (entry.columns.length > 0) {
          if (column === undefined && entry.columns.length !== 1) {
            fail("E-TYPE", `scalar() requires a single-column query or an explicit column name (query ${JSON.stringify(entry.alias)} has ${entry.columns.length} columns).`);
          }
          if (column !== undefined && !entry.columns.some((c) => c.name === column)) {
            fail("E-NAME", `Sealed query ${JSON.stringify(entry.alias)} has no column ${JSON.stringify(column)}.`, {
              suggestion: `Available columns: ${entry.columns.map((c) => c.name).join(", ")}.`,
            });
          }
        }
        const table = await execFn(entry, params, execOptions);
        if (column === undefined && table.columns.length !== 1) {
          fail("E-TYPE", `scalar() requires a single-column result or an explicit column name (result has ${table.columns.length} columns).`);
        }
        const target = column !== undefined ? table.col(column as never) : table.col(table.columns[0]!.name as never);
        if (strictMode) {
          if (table.numRows === 0) {
            fail("E-LAW", "scalar({ strict: true }) expected exactly 1 row, got 0 rows.", {
              suggestion: "Bind parameters that match a row, or call scalar() without { strict: true } to return null when empty.",
            });
          }
          if (table.numRows > 1) {
            fail("E-LAW", "scalar({ strict: true }) expected 1 row, got multiple rows.", {
              suggestion: "Bind parameters that match a single row, seal an aggregated or .limit(1) query, or call scalar() without { strict: true } to take the first row.",
            });
          }
        }
        return table.numRows === 0 ? null : target.get(0);
      },
    ),
    options: takes(
      "options",
      `4 ${EXEC_OPTS}`,
      (aliasOrHash: string, param: string, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Table> => {
        const entry = resolve(aliasOrHash);
        const p = entry.parameters.find((x) => x.name === param);
        if (!p) fail("E-PARAM", `Sealed query ${JSON.stringify(entry.alias)} has no parameter ${JSON.stringify(param)}.`);
        if (!p.options) fail("E-NAME", `Parameter ${JSON.stringify(param)} on ${JSON.stringify(entry.alias)} has no sealed options query (§12.2).`);
        return execFn(resolve(p.options), params, execOptions);
      },
    ),
    paramSchema: takes("paramSchema", 1, (aliasOrHash: string): ChdfStandardSchema<any, any> => {
      const entry = resolve(aliasOrHash);
      const cached = paramSchemaCache.get(entry.hash);
      if (cached) return cached;
      const clientParams = entry.parameters.filter((p) => !p.serverOnly);
      const known = new Set<string>(entry.parameters.map((p) => p.name));
      const serverOnly = new Set<string>(entry.parameters.filter((p) => p.serverOnly).map((p) => p.name));
      const buildJson = (io: "input" | "output", opts: { readonly target: string }): Record<string, unknown> => {
        const target = checkJsonSchemaTarget(opts);
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const p of clientParams) {
          const parsed = parseDtype(p.type);
          const many = p.many === true;
          const itemDtype = many && parsed.kind === "array" ? parsed.item : parsed;
          const itemSchema = dtypeToStandardJsonSchema(itemDtype, "param", io, target);
          properties[p.name] = many ? { type: "array", items: itemSchema } : itemSchema;
          if (p.required) required.push(p.name);
        }
        return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: false };
      };
      const std = makeStandardProps<any, any>(
        (raw: unknown) => {
          const issues: StandardSchemaV1Issue[] = [];
          if (raw === undefined) {
            for (const p of clientParams) {
              if (p.required) issues.push({ message: `Required parameter ${JSON.stringify(p.name)} is missing.`, path: [p.name] });
            }
            return issues.length ? { issues } : { value: {} };
          }
          if (!isPlain(raw)) return { issues: [{ message: "Sealed query parameters must be a plain object." }] };
          for (const k of Object.keys(raw)) {
            if (FORBIDDEN_KEYS.has(k) || !known.has(k)) {
              issues.push({ message: `Sealed query ${JSON.stringify(entry.alias)} has no parameter ${JSON.stringify(k)}.`, path: [k] });
            } else if (serverOnly.has(k)) {
              issues.push({ message: `Parameter ${JSON.stringify(k)} on ${JSON.stringify(entry.alias)} is server-only.`, path: [k] });
            }
          }
          for (const p of clientParams) {
            const val = Object.prototype.hasOwnProperty.call(raw, p.name) ? raw[p.name] : undefined;
            if (val === undefined) {
              if (p.required) issues.push({ message: `Required parameter ${JSON.stringify(p.name)} is missing.`, path: [p.name] });
              continue;
            }
            const dtype = parseDtype(p.type);
            const what = `Parameter ${JSON.stringify(p.name)}`;
            const effectiveDtype: ChDtype = p.many && dtype.kind !== "array" ? { kind: "array", item: dtype } : dtype;
            const effectiveType = p.many && dtype.kind !== "array" ? `Array(${p.type})` : p.type;
            validateParamValue(effectiveDtype, effectiveType, val, what, [p.name], issues);
          }
          return issues.length ? { issues } : { value: raw };
        },
        (opts) => buildJson("input", opts),
        (opts) => buildJson("output", opts),
      );
      const schemaObj = Object.freeze({ "~standard": std });
      paramSchemaCache.set(entry.hash, schemaObj);
      return schemaObj;
    }),
  };
}

const PARAM_SIGNED_INT_RE = /^-?\d+$/;
const PARAM_UNSIGNED_INT_RE = /^\d+$/;
const PARAM_GEO_CONCRETE = /* @__PURE__ */ new Set([
  "Point",
  "Ring",
  "LineString",
  "MultiPoint",
  "MultiLineString",
  "Polygon",
  "MultiPolygon",
]);

function validateParamValue(
  dtype: ChDtype,
  typeStr: string,
  val: unknown,
  what: string,
  path: readonly PropertyKey[],
  issues: StandardSchemaV1Issue[],
): void {
  const { inner: d, nullable } = unwrapScalarDtype(dtype);
  if (val === null) {
    if (!nullable && !(d.kind === "geo" && d.geo === "Geometry")) {
      issues.push({ message: `${what} (${typeStr}) is not Nullable.`, path });
    }
    return;
  }
  switch (d.kind) {
    case "array": {
      if (!Array.isArray(val)) {
        issues.push({ message: `${what} (${typeStr}) expects an array.`, path });
        return;
      }
      const innerText = formatDtype(d.item);
      for (let i = 0; i < val.length; i++) {
        validateParamValue(d.item, innerText, val[i], what, [...path, i], issues);
      }
      return;
    }
    case "tuple": {
      const hasNames = d.elements.length > 0 && d.elements.every((e) => typeof e.name === "string");
      if (hasNames && isPlain(val)) {
        const expected = new Set<string>(d.elements.map((e) => e.name!));
        for (const k of Object.keys(val)) {
          if (FORBIDDEN_KEYS.has(k) || !expected.has(k)) {
            issues.push({ message: `${what} (${typeStr}) has unexpected tuple field ${JSON.stringify(k)}.`, path: [...path, k] });
          }
        }
        for (const el of d.elements) {
          const k = el.name!;
          if (!Object.prototype.hasOwnProperty.call(val, k)) {
            issues.push({ message: `${what} (${typeStr}) is missing tuple field ${JSON.stringify(k)}.`, path: [...path, k] });
          } else {
            validateParamValue(el.dtype, formatDtype(el.dtype), val[k], what, [...path, k], issues);
          }
        }
        return;
      }
      if (!Array.isArray(val) || val.length !== d.elements.length) {
        issues.push({ message: `${what} (${typeStr}) expects a tuple of length ${d.elements.length}.`, path });
        return;
      }
      for (let i = 0; i < d.elements.length; i++) {
        const el = d.elements[i]!;
        validateParamValue(el.dtype, formatDtype(el.dtype), val[i], what, [...path, i], issues);
      }
      return;
    }
    case "map": {
      const kText = formatDtype(d.key);
      const vText = formatDtype(d.value);
      if (val instanceof Map) {
        for (const [k, v] of val.entries()) {
          const kp = [...path, String(k)];
          validateParamValue(d.key, kText, k, what, kp, issues);
          validateParamValue(d.value, vText, v, what, kp, issues);
        }
        return;
      }
      if (!isPlain(val)) {
        issues.push({ message: `${what} (${typeStr}) expects a Map or plain object.`, path });
        return;
      }
      for (const [k, v] of Object.entries(val)) {
        const kp = [...path, k];
        validateParamValue(d.key, kText, k, what, kp, issues);
        validateParamValue(d.value, vText, v, what, kp, issues);
      }
      return;
    }
    case "geo": {
      if (d.geo === "Geometry") {
        if (!isPlain(val)) {
          issues.push({ message: `${what} (${typeStr}) expects a Geometry object { type, coordinates } or null.`, path });
          return;
        }
        const gType = val["type"];
        const extra = Object.keys(val).some((k) => k !== "type" && k !== "coordinates");
        if (typeof gType !== "string" || !PARAM_GEO_CONCRETE.has(gType) || extra) {
          issues.push({ message: `${what} (${typeStr}) expects a valid Geometry type and coordinates.`, path });
          return;
        }
        const wire = geoWireDtype(gType as Exclude<typeof d.geo, "Geometry">);
        validateParamValue(wire, formatDtype(wire), val["coordinates"], what, [...path, "coordinates"], issues);
        return;
      }
      const wire = geoWireDtype(d.geo);
      validateParamValue(wire, formatDtype(wire), val, what, path, issues);
      return;
    }
    case "json":
      if (!isPlain(val)) issues.push({ message: `${what} (${typeStr}) expects a plain JSON object.`, path });
      return;
    case "int": {
      let n: bigint;
      if (typeof val === "bigint") n = val;
      else if (typeof val === "number") {
        if (!Number.isSafeInteger(val)) {
          issues.push({ message: `${what} expects an integer for ${typeStr}, not ${String(val)} (S23).`, path });
          return;
        }
        n = BigInt(val);
      } else if (d.bits >= 64 && typeof val === "string" && (d.signed ? PARAM_SIGNED_INT_RE.test(val) : PARAM_UNSIGNED_INT_RE.test(val))) {
        n = BigInt(val);
      } else {
        issues.push({ message: `${what} expects an integer for ${typeStr}, not ${typeof val}.`, path });
        return;
      }
      const [lo, hi] = INT_BOUNDS[`${d.signed ? "s" : "u"}${d.bits}`]!;
      if (n < lo || n > hi) {
        issues.push({ message: `${what}: ${n} is out of range for ${typeStr}.`, path });
      }
      return;
    }
    default:
      try {
        canonicalScalar(val, dtype, typeStr, what);
      } catch (err) {
        issues.push({ message: err instanceof Error ? err.message : String(err), path });
      }
  }
}

/** Create a compiler-free client over a verified `SealManifest` (§12.2). */
export const createSealedClient: <M extends SealedQueriesMap = DynamicSealedQueries>(
  manifest: SealManifestInput,
  options: SealedClientOptions,
) => SealedClient<M> = /* @__PURE__ */ takes(
  "createSealedClient",
  "2 transport url auth fetch idleTimeout idleTimeoutMs headerTimeout timeout retry headers waitEndOfQuery arrow cache signature verifyKey publicKey keyId paramsInBody method assumeThrowOverflow",
  <M extends SealedQueriesMap = DynamicSealedQueries>(
    rawManifest: SealManifestInput,
    options: SealedClientOptions,
  ): SealedClient<M> => {
    const sigPrep = prepareRuntimeSigVerifier(rawManifest, options, "createSealedClient()");
    const manifest = sigPrep.hmacOptions ? verifyManifest(rawManifest, sigPrep.hmacOptions) : verifyManifest(rawManifest);
    const ensureVerified = sigPrep.ensureEd25519Verified;
    if (options.assumeThrowOverflow !== undefined && typeof options.assumeThrowOverflow !== "boolean") {
      fail("E-TYPE", `createSealedClient({ assumeThrowOverflow }) must be a boolean, not ${typeof options.assumeThrowOverflow}.`);
    }
    const assumeThrowOverflow = options.assumeThrowOverflow === true;
    if (options.method !== undefined && options.method !== "POST" && options.method !== "GET" && options.method !== "auto") {
      fail("E-TYPE", `createSealedClient({ method }) must be "POST", "GET", or "auto", got ${String(options.method)}.`);
    }
    if (options.method === "GET" && options.paramsInBody === true) {
      fail("E-TYPE", 'createSealedClient({ method: "GET" }) cannot be combined with { paramsInBody: true }.');
    }
    if (options.idleTimeout !== undefined && options.idleTimeoutMs !== undefined) {
      fail("E-TYPE", "createSealedClient() cannot specify both idleTimeout and deprecated idleTimeoutMs.");
    }
    const cacheCfg = resolveCacheConfig(options.cache);
    const transport =
      options.transport ??
      (options.url
        ? createEndpointTransport({
            manifest,
            url: options.url,
            ...(options.auth !== undefined ? { auth: options.auth } : {}),
            ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
            ...(options.idleTimeout !== undefined ? { idleTimeout: options.idleTimeout } : {}),
            ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
            ...(options.headerTimeout !== undefined ? { headerTimeout: options.headerTimeout } : {}),
            ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
            ...(options.retry !== undefined ? { retry: options.retry } : {}),
            ...(options.headers !== undefined ? { headers: options.headers } : {}),
            ...(options.waitEndOfQuery !== undefined ? { waitEndOfQuery: options.waitEndOfQuery } : {}),
            ...(options.arrow !== undefined ? { arrow: options.arrow } : {}),
            ...(options.paramsInBody !== undefined ? { paramsInBody: options.paramsInBody } : {}),
            ...(options.method !== undefined ? { method: options.method } : {}),
          })
        : fail("E-TYPE", "createSealedClient() requires { transport } or { url }."));

    const byAlias = Object.create(null) as Record<string, SealedEntry>;
    const byHash = new Map<string, SealedEntry>();
    for (const entry of manifest.queries) {
      byAlias[entry.alias] = entry;
      byHash.set(entry.hash, entry);
    }
    const queries = Object.freeze(byAlias);

    const clientHeadersScope =
      options.headers !== undefined
        ? hashStringHex(JSON.stringify(sortedHeaderPairs(validateHeaders(options.headers))))
        : "";
    const clientScope = hashStringHex(
      JSON.stringify([
        scopeUrlPart(options.url),
        manifest.target,
        clientHeadersScope,
        scopeAuthPart(options.auth),
        cacheCfg.identity ?? "",
      ]),
    );

    const memCache = new Map<string, SealedCacheEntry>();
    let cachedBytes = 0;
    let cacheHits = 0;
    let cacheMisses = 0;

    const evictCacheKey = (key: string): void => {
      const existing = memCache.get(key);
      if (existing) {
        cachedBytes = Math.max(0, cachedBytes - existing.bytes);
        memCache.delete(key);
        existing.detach?.();
      }
    };

    const putCache = (
      key: string,
      entry: SealedEntry,
      table: TableImpl,
      ttlSeconds: number,
      fallbackBytes: number,
      wireBytes: number,
    ): void => {
      if (!cacheCfg.enabled || ttlSeconds <= 0) return;
      const bytes = BYTE_SIZE in table ? table[BYTE_SIZE]() : fallbackBytes;
      if (bytes > cacheCfg.maxBytes) return;
      evictCacheKey(key);
      const detach = ON_DETACH in table
        ? table[ON_DETACH](() => {
            if (memCache.get(key)?.table === table) evictCacheKey(key);
          })
        : undefined;
      memCache.set(key, {
        hash: entry.hash,
        planHash: entry.planHash,
        alias: entry.alias,
        table,
        expiresAt: Date.now() + ttlSeconds * 1000,
        bytes,
        wireBytes,
        ...(detach ? { detach } : {}),
      });
      cachedBytes += bytes;
      while (memCache.size > cacheCfg.maxEntries || cachedBytes > cacheCfg.maxBytes) {
        const oldest = memCache.keys().next().value;
        if (oldest === undefined) break;
        evictCacheKey(oldest);
      }
    };

    const cacheHandle: CacheHandle = Object.freeze({
      stats: (): CacheStats => ({
        hits: cacheHits,
        misses: cacheMisses,
        entries: memCache.size,
        bytes: cachedBytes,
        maxBytes: cacheCfg.maxBytes,
        persistentEnabled: false,
      }),
      invalidate: (predicate?: CacheInvalidationFilter): number => {
        const filter = validateInvalidationFilter(predicate);
        if (!filter || (filter.planHash === undefined && filter.alias === undefined)) {
          const n = memCache.size;
          for (const key of [...memCache.keys()]) evictCacheKey(key);
          return n;
        }
        let removed = 0;
        for (const [key, item] of [...memCache.entries()]) {
          const matchPlan = filter.planHash === undefined || item.planHash === filter.planHash;
          const matchAlias = filter.alias === undefined || item.alias === filter.alias;
          if (matchPlan && matchAlias) {
            evictCacheKey(key);
            removed++;
          }
        }
        return removed;
      },
      clear: (): void => {
        for (const key of [...memCache.keys()]) evictCacheKey(key);
      },
    });

    const resolve = (aliasOrHash: string): SealedEntry => {
      const entry = byHash.get(aliasOrHash) ?? (aliasOrHash in queries ? queries[aliasOrHash] : undefined);
      if (!entry) fail("E-NAME", `Unknown sealed query ${JSON.stringify(aliasOrHash)}.`);
      return entry;
    };


    const buildExpectedCols = (entry: SealedEntry): readonly ResultColumn[] =>
      entry.columns.map((c) => ({
        name: c.name,
        typeText: c.type,
        dtype: parseDtype(c.type),
      }));

    const verifyExpectedRowCount = (wireInfo: SealedResponseMeta | undefined, numRows: number): void => {
      if (wireInfo?.expectedRows !== null && wireInfo?.expectedRows !== undefined) {
        const exact = wireInfo.expectedRowsExact !== false;
        if (exact ? numRows !== wireInfo.expectedRows : numRows < wireInfo.expectedRows) {
          fail("E-STREAM-TRUNCATED", `Row count mismatch: received ${numRows} rows, server reported ${exact ? "" : "at least "}${wireInfo.expectedRows} (§9.4).`, {
            retryable: true,
          });
        }
      }
    };

    const hasDynamicAuth = Boolean(
      options.auth &&
        (("token" in options.auth && typeof options.auth.token === "function") ||
          ("headers" in options.auth && typeof options.auth.headers === "function")),
    );
    const resolveDynamicAuthKey = async (): Promise<string> => {
      const auth = options.auth;
      if (!hasDynamicAuth || !auth) return "";
      if ("token" in auth) {
        if (typeof auth.token === "function") {
          const tok = await auth.token();
          return `token:${hashStringHex(String(tok ?? ""))}`;
        }
        return "";
      }
      if ("headers" in auth) {
        const hdrs: unknown = auth.headers;
        if (typeof hdrs === "function") {
          const h = await (hdrs as () => unknown)();
          return `headers:${hashStringHex(JSON.stringify(sortedHeaderPairs(validateHeaders(h))))}`;
        }
        return "";
      }
      return "";
    };

    const mergeExecParams = (
      params?: Readonly<Record<string, BindValue>>,
      execOptions?: ExecOptions,
    ): Readonly<Record<string, BindValue>> | undefined => {
      if (execOptions?.params === undefined) return params;
      if (!isPlain(execOptions.params)) fail("E-TYPE", "options.params must be a plain object.");
      return params === undefined ? execOptions.params : { ...params, ...execOptions.params };
    };

    const execSealed = async (entry: SealedEntry, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Table> => {
      const budget = execOptions?.budget !== undefined ? validateBudget(execOptions.budget) : undefined;
      const cacheMode = validateCacheMode(execOptions?.cache);
      const retryOverride = execOptions?.retry;
      if (retryOverride !== undefined) resolveRetryOptions(retryOverride, { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
      const sealedCall = bindSealedParams(entry, mergeExecParams(params, execOptions));
      const customQueryId = validateQueryId(execOptions?.queryId);
      const queryId = customQueryId ?? nextQueryId();
      const validatedTraceparent = validateTraceparent(execOptions?.traceparent);
      const validatedReqHeaders = execOptions?.headers !== undefined ? validateHeaders(execOptions.headers) : undefined;
      const validatedLogComment = validateSealedLogComment(execOptions?.logComment);
      if (ensureVerified) await ensureVerified();

      const hdrKey = validatedReqHeaders ? hashStringHex(JSON.stringify(sortedHeaderPairs(validatedReqHeaders))) : "";
      const ttl = entry.cacheTtlSeconds;
      const cacheEligible = Boolean(cacheCfg.enabled && cacheMode !== "bypass" && cacheMode !== false && ttl && ttl > 0);
      const dynAuthKey = cacheEligible && hasDynamicAuth ? await resolveDynamicAuthKey() : "";
      const cacheKey = cacheEligible
        ? `${clientScope}\0${dynAuthKey}\0${entry.hash}\0${entry.planHash}\0${JSON.stringify(sealedCall.params)}\0${hdrKey}`
        : undefined;

      if (cacheKey && cacheMode === "default") {
        const hit = memCache.get(cacheKey);
        if (hit) {
          if (Date.now() < hit.expiresAt && !hit.table[IS_DETACHED]()) {
            if (budget?.maxResultBytes !== undefined && hit.wireBytes > budget.maxResultBytes) {
              failResultBytesBudget(hit.wireBytes, budget.maxResultBytes);
            }
            if (budget?.maxResultRows !== undefined && hit.table.numRows > budget.maxResultRows) {
              failResultRowsBudget(hit.table.numRows, budget.maxResultRows);
            }
            memCache.delete(cacheKey);
            memCache.set(cacheKey, hit);
            cacheHits++;
            return hit.table[WITH_META]({ queryId, cache: "memory" }) as unknown as Table;
          }
          evictCacheKey(cacheKey);
        }
        cacheMisses++;
      }

      const req: TransportRequest = {
        queryId,
        query: sealedCall,
        small: true,
        ...(execOptions?.signal ? { signal: execOptions.signal } : {}),
        ...(execOptions?.headerTimeout !== undefined ? { headerTimeout: execOptions.headerTimeout } : {}),
        ...(execOptions?.timeout !== undefined ? { timeout: execOptions.timeout } : {}),
        ...(retryOverride !== undefined ? { retry: retryOverride } : {}),
        ...(validatedLogComment !== undefined ? { logComment: validatedLogComment } : {}),
        ...(validatedReqHeaders !== undefined ? { headers: validatedReqHeaders } : {}),
        ...(validatedTraceparent !== undefined ? { traceparent: validatedTraceparent } : {}),
      };
      if (budget) attachRequestLimits(req, budget);
      const response = await transport.execute(req);
      const arrow = getArrowCodec();
      const rowCounter =
        budget?.maxResultRows !== undefined && response.codec !== "row_binary" && response.codec !== "json_compact" && arrow?.createRowCounter
          ? arrow.createRowCounter()
          : undefined;
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      for await (const chunk of response.batches) {
        if (!chunk.length) continue;
        totalBytes += chunk.length;
        if (budget?.maxResultBytes !== undefined && totalBytes > budget.maxResultBytes) {
          failResultBytesBudget(totalBytes, budget.maxResultBytes);
        }
        if (rowCounter) {
          const seenRows = rowCounter.push(chunk);
          if (seenRows > budget!.maxResultRows!) failResultRowsBudget(seenRows, budget!.maxResultRows!);
        }
        chunks.push(chunk);
      }
      const bytes = concatBytes(chunks);
      const wireInfo = sealedResponseMeta.get(response);

      const expectedCols = buildExpectedCols(entry);
      const meta: ResultMeta = Object.freeze({
        queryId: wireInfo?.serverQueryId ?? queryId,
        planHash: entry.planHash,
        complete: assumeThrowOverflow ? true : "unknown",
        ...(assumeThrowOverflow ? {} : { incomplete: Object.freeze({ reason: "unverified" as const }) }),
        order: "arbitrary",
        approximate: entry.approximate ?? Object.freeze([]),
        cache: "none",
        advice: Object.freeze([]),
        ...(wireInfo?.summary ? { stats: Object.freeze({ source: "server" as const, ...wireInfo.summary }) } : {}),
        ledger: entry.governance?.ledger ?? Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
      });

      let table: Table;
      if (response.codec !== "row_binary" && response.codec !== "json_compact") {
        if (!arrow) {
          fail("E-CAPABILITY", "Response used ArrowStream, but @chdf/chdf/arrow is not imported.", {
            suggestion: 'Import "@chdf/chdf/arrow" to decode ArrowStream responses.',
          });
        }
        table = arrow.decode(bytes, meta, expectedCols);
      } else {
        table = decodeRowBinary(bytes, meta, expectedCols, budget?.maxResultRows);
      }

      verifyExpectedRowCount(wireInfo, table.numRows);
      if (budget?.maxResultRows !== undefined && table.numRows > budget.maxResultRows) {
        failResultRowsBudget(table.numRows, budget.maxResultRows);
      }

      if (cacheKey && ttl && WITH_META in (table as unknown as Record<symbol, unknown>)) {
        const tbl = table as unknown as TableImpl;
        putCache(cacheKey, entry, tbl, ttl, bytes.byteLength, bytes.byteLength);
        return tbl[WITH_META]({}) as unknown as Table;
      }
      return table;
    };

    const common = buildSealedClientCommon(resolve, execSealed);

    const stream = takes(
      "stream",
      `3 ${EXEC_OPTS}`,
      (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): AsyncIterable<Table> => {
        const entry = resolve(aliasOrHash);
        const budget = execOptions?.budget !== undefined ? validateBudget(execOptions.budget) : undefined;
        validateCacheMode(execOptions?.cache);
        const retryOverride = execOptions?.retry;
        if (retryOverride !== undefined) resolveRetryOptions(retryOverride, { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
        const sealedCall = bindSealedParams(entry, mergeExecParams(params, execOptions));
        const customQueryId = validateQueryId(execOptions?.queryId);
        const validatedTraceparent = validateTraceparent(execOptions?.traceparent);
        const validatedReqHeaders = execOptions?.headers !== undefined ? validateHeaders(execOptions.headers) : undefined;
        const validatedLogComment = validateSealedLogComment(execOptions?.logComment);

        return (async function* (): AsyncIterable<Table> {
          if (ensureVerified) await ensureVerified();
          const startMs = Date.now();
          const queryId = customQueryId ?? nextQueryId();
          const arrow = getArrowCodec();
          const req: TransportRequest = {
            queryId,
            query: sealedCall,
            small: false,
            ...(execOptions?.signal ? { signal: execOptions.signal } : {}),
            ...(execOptions?.headerTimeout !== undefined ? { headerTimeout: execOptions.headerTimeout } : {}),
            ...(execOptions?.timeout !== undefined ? { timeout: execOptions.timeout } : {}),
            ...(retryOverride !== undefined ? { retry: retryOverride } : {}),
            ...(validatedLogComment !== undefined ? { logComment: validatedLogComment } : {}),
            ...(validatedReqHeaders !== undefined ? { headers: validatedReqHeaders } : {}),
            ...(validatedTraceparent !== undefined ? { traceparent: validatedTraceparent } : {}),
          };
          if (budget) attachRequestLimits(req, budget);
          const response = await transport.execute(req);
          const wireInfo = sealedResponseMeta.get(response);
          const expectedCols = buildExpectedCols(entry);
          const meta: ResultMeta = Object.freeze({
            queryId: wireInfo?.serverQueryId ?? queryId,
            planHash: entry.planHash,
            complete: assumeThrowOverflow ? true : "unknown",
            ...(assumeThrowOverflow ? {} : { incomplete: Object.freeze({ reason: "unverified" as const }) }),
            order: "arbitrary",
            approximate: entry.approximate ?? Object.freeze([]),
            cache: "none",
            advice: Object.freeze([]),
            ...(wireInfo?.summary ? { stats: Object.freeze({ source: "server" as const, ...wireInfo.summary }) } : {}),
            ledger: entry.governance?.ledger ?? Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
          });

          if (response.codec !== "row_binary" && response.codec !== "json_compact") {
            if (!arrow) {
              fail("E-CAPABILITY", "Response used ArrowStream, but @chdf/chdf/arrow is not imported.", {
                suggestion: 'Import "@chdf/chdf/arrow" to decode ArrowStream responses.',
              });
            }
            if (arrow.createBatchDecoder) {
              const decoder = arrow.createBatchDecoder(meta, expectedCols);
              let totalBytes = 0;
              let totalRows = 0;
              for await (const chunk of response.batches) {
                if (!chunk.length) continue;
                totalBytes += chunk.byteLength;
                if (budget?.maxResultBytes !== undefined && totalBytes > budget.maxResultBytes) {
                  failResultBytesBudget(totalBytes, budget.maxResultBytes);
                }
                for (const batchTable of decoder.push(chunk)) {
                  totalRows += batchTable.numRows;
                  if (budget?.maxResultRows !== undefined && totalRows > budget.maxResultRows) {
                    failResultRowsBudget(totalRows, budget.maxResultRows);
                  }
                  execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived: totalRows }));
                  if (batchTable.numRows > 0) yield batchTable;
                }
              }
              decoder.finish();
              verifyExpectedRowCount(sealedResponseMeta.get(response) ?? wireInfo, totalRows);
              return;
            }
            const chunks: Uint8Array[] = [];
            let totalBytes = 0;
            for await (const chunk of response.batches) {
              if (!chunk.length) continue;
              totalBytes += chunk.byteLength;
              if (budget?.maxResultBytes !== undefined && totalBytes > budget.maxResultBytes) {
                failResultBytesBudget(totalBytes, budget.maxResultBytes);
              }
              chunks.push(chunk);
            }
            const table = arrow.decode(concatBytes(chunks), meta, expectedCols);
            verifyExpectedRowCount(sealedResponseMeta.get(response) ?? wireInfo, table.numRows);
            if (budget?.maxResultRows !== undefined && table.numRows > budget.maxResultRows) {
              failResultRowsBudget(table.numRows, budget.maxResultRows);
            }
            execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived: table.numRows }));
            if (table.numRows > 0) yield table;
            return;
          }

          const decoder = createRowBinaryDecoder(meta, expectedCols, budget?.maxResultRows);
          let totalBytes = 0;
          let totalRows = 0;
          for await (const chunk of response.batches) {
            if (!chunk.length) continue;
            totalBytes += chunk.byteLength;
            if (budget?.maxResultBytes !== undefined && totalBytes > budget.maxResultBytes) {
              failResultBytesBudget(totalBytes, budget.maxResultBytes);
            }
            for (const batchTable of decoder.push(chunk)) {
              totalRows += batchTable.numRows;
              execOptions?.onProgress?.(Object.freeze({ source: "client", elapsedMs: Date.now() - startMs, rowsReceived: totalRows }));
              if (batchTable.numRows > 0) yield batchTable;
            }
          }
          decoder.finish();
          verifyExpectedRowCount(sealedResponseMeta.get(response) ?? wireInfo, totalRows);
        })();
      },
    );

    const clientObj: Record<PropertyKey, unknown> = {
      manifest,
      queries,
      ...common,
      stream,
      cache: cacheHandle,
    };
    if (typeof Symbol !== "undefined" && "asyncDispose" in Symbol) {
      clientObj[Symbol.asyncDispose] = async (): Promise<void> => {
        cacheHandle.clear();
        const maybeClose = (transport as { readonly close?: () => Promise<void> | void }).close;
        if (typeof maybeClose === "function") await maybeClose.call(transport);
      };
    }
    return Object.freeze(clientObj) as unknown as SealedClient<M>;
  },
);

// ---- Zero-Dependency Web-Fetch Server Gateway (`createSealedHandler`, decision 0135) ----

const UNESCAPE_MAP: Readonly<Record<string, string>> = {
  "\\": "\\",
  "'": "'",
  t: "\t",
  n: "\n",
  r: "\r",
  "0": "\0",
  b: "\b",
  f: "\f",
};

function unescapeWireText(raw: string): string {
  if (!raw.includes("\\")) return raw;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[++i]!;
      out += UNESCAPE_MAP[next] ?? next;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseWireArray(raw: string, what: string): readonly (string | null)[] {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) {
    fail("E-TYPE", `${what}: expected wire array literal "[...]".`);
  }
  const items: (string | null)[] = [];
  let i = 1;
  const end = s.length - 1;
  while (i < end) {
    while (i < end && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= end) break;
    if (s[i] === "'") {
      i++;
      let val = "";
      let closed = false;
      while (i < end) {
        const ch = s[i++]!;
        if (ch === "\\" && i < end) {
          const next = s[i++]!;
          val += UNESCAPE_MAP[next] ?? next;
        } else if (ch === "'") {
          closed = true;
          break;
        } else {
          val += ch;
        }
      }
      if (!closed) fail("E-TYPE", `${what}: unterminated quoted element in wire array.`);
      items.push(val);
    } else {
      const start = i;
      let bracketDepth = 0;
      let parenDepth = 0;
      let braceDepth = 0;
      while (i < end) {
        const ch = s[i]!;
        if (ch === "'") {
          i++;
          let closed = false;
          while (i < end) {
            const c = s[i++]!;
            if (c === "\\" && i < end) {
              i++;
            } else if (c === "'") {
              closed = true;
              break;
            }
          }
          if (!closed) fail("E-TYPE", `${what}: unterminated quoted literal in wire array.`);
          continue;
        }
        if (ch === "[") bracketDepth++;
        else if (ch === "]") {
          if (bracketDepth === 0) fail("E-TYPE", `${what}: unbalanced "]" in wire array.`);
          bracketDepth--;
        } else if (ch === "(") parenDepth++;
        else if (ch === ")") {
          if (parenDepth === 0) fail("E-TYPE", `${what}: unbalanced ")" in wire array.`);
          parenDepth--;
        } else if (ch === "{") braceDepth++;
        else if (ch === "}") {
          if (braceDepth === 0) fail("E-TYPE", `${what}: unbalanced "}" in wire array.`);
          braceDepth--;
        } else if (ch === "," && bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) {
          break;
        }
        i++;
      }
      if (bracketDepth !== 0 || parenDepth !== 0 || braceDepth !== 0) {
        fail("E-TYPE", `${what}: unbalanced nested delimiter in wire array.`);
      }
      const token = s.slice(start, i).trim();
      if (!token) fail("E-TYPE", `${what}: empty element in wire array.`);
      if (token.startsWith("[") || token.startsWith("(") || token.startsWith("{")) {
        items.push(token);
      } else {
        items.push(token === "NULL" ? null : unescapeWireText(token));
      }
    }
    while (i < end && (s[i] === " " || s[i] === "\t")) i++;
    if (i < end) {
      if (s[i] !== ",") fail("E-TYPE", `${what}: expected "," in wire array.`);
      i++;
    }
  }
  return items;
}

function coerceStringScalar(
  raw: string | null,
  dtype: ChDtype,
  typeStr: string,
  what: string,
  opts: { readonly unescape: boolean; readonly wireUtc: boolean },
): BindValue {
  if (raw === null) return null;
  if (opts.unescape && raw === "\\N") return null;
  const text = opts.unescape ? unescapeWireText(raw) : raw;
  let d = dtype;
  while (d.kind === "nullable" || d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") d = d.inner;

  switch (d.kind) {
    case "bool":
      if (text === "true" || text === "1") return true;
      if (text === "false" || text === "0") return false;
      fail("E-TYPE", `${what} expects a boolean ("true"/"false"), not ${JSON.stringify(text)}.`);
    case "int":
      if (!/^[+-]?\d+$/.test(text)) fail("E-TYPE", `${what} expects an integer for ${typeStr}, not ${JSON.stringify(text)}.`);
      return BigInt(text);
    case "float": {
      const lower = text.toLowerCase();
      if (lower === "nan") return Number.NaN;
      if (lower === "inf" || lower === "+inf" || lower === "infinity") return Number.POSITIVE_INFINITY;
      if (lower === "-inf" || lower === "-infinity") return Number.NEGATIVE_INFINITY;
      if (!text.trim()) fail("E-TYPE", `${what} expects a number for ${typeStr}.`);
      const n = Number(text);
      if (Number.isNaN(n)) fail("E-TYPE", `${what} expects a number for ${typeStr}, not ${JSON.stringify(text)}.`);
      return n;
    }
    case "datetime":
    case "datetime64":
      // ClickHouse wire timestamps (`instantWire`) omit trailing Z (always UTC); restore Z for wire-encoded params.
      if (opts.wireUtc && WIRE_UTC_INSTANT_RE.test(text)) return `${text.replace(" ", "T")}Z`;
      return text;
    default:
      return text;
  }
}

function coerceJsonValue(raw: unknown, dtype: ChDtype, typeStr: string, what: string, many?: true): BindValue {
  if (many || dtype.kind === "array") {
    if (!Array.isArray(raw)) fail("E-TYPE", `${what} (${typeStr}) expects an array.`);
    const itemDtype = dtype.kind === "array" ? dtype.item : dtype;
    const itemText = /^Array\((.*)\)$/.exec(typeStr)?.[1] ?? typeStr;
    return raw.map((el) => coerceJsonValue(el, itemDtype, itemText, what)) as BindValue;
  }
  if (raw === null) return null;
  let d: ChDtype = dtype;
  while (d.kind === "nullable" || d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") d = d.inner;
  // Allow decimal integer strings in JSON for Int64/UInt64/Int128/Int256 (JSON has no bigint literal).
  if (d.kind === "int" && typeof raw === "string") {
    if (!/^[+-]?\d+$/.test(raw)) fail("E-TYPE", `${what} expects an integer for ${typeStr}, not ${JSON.stringify(raw)}.`);
    return BigInt(raw);
  }
  return raw as BindValue;
}

function parseEndpointSpecsRaw(raw: unknown): unknown[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail("E-IR", "Endpoint specifications JSON is malformed.");
    }
  }
  if (!Array.isArray(parsed)) fail("E-IR", "Endpoint specifications must be an array.");
  return parsed;
}

function verifyEndpointSpecs(parsed: unknown[], sigOptions?: VerifyManifestOptions): readonly EndpointSpec[] {
  if (
    sigOptions &&
    (sigOptions.verifyKey !== undefined || sigOptions.signature !== undefined || sigOptions.keyId !== undefined)
  ) {
    verifyDetachedHmacOrThrow(parsed, sigOptions, "createSealedHandler()");
  }

  const hashes = new Set<string>();
  const routes = new Set<string>();
  const optionRefs: string[] = [];
  const out: EndpointSpec[] = [];

  for (const item of parsed) {
    if (!isPlain(item)) fail("E-IR", "Every endpoint specification must be a plain object.");
    const rawVersion = item["schemaVersion"];
    if (rawVersion !== undefined && rawVersion !== "1.0" && rawVersion !== "0.5") {
      fail("E-MANIFEST", `Unsupported endpoint schemaVersion ${JSON.stringify(rawVersion)}; expected "1.0" (or legacy "0.5").`);
    }
    checkKeys(item, ENDPOINT_KEYS, "endpoint spec");

    let migratedFrom: "0.5" | undefined;
    if (rawVersion === "0.5") {
      if (item["migratedFrom"] !== undefined) {
        fail("E-MANIFEST", `Legacy endpoint schemaVersion "0.5" must not carry migratedFrom.`);
      }
      migratedFrom = "0.5";
    } else if (item["migratedFrom"] !== undefined) {
      if (item["migratedFrom"] !== "0.5") {
        fail("E-MANIFEST", `Unsupported migratedFrom ${JSON.stringify(item["migratedFrom"])}; expected "0.5".`);
      }
      migratedFrom = "0.5";
    }

    const hash = nonEmptyStr(item["hash"], "endpoint.hash");
    if (!HASH_RE.test(hash)) fail("E-IR", `endpoint.hash must be 64 lowercase hex characters.`);
    if (hashes.has(hash)) fail("E-IR", `Duplicate endpoint hash ${hash}.`);
    hashes.add(hash);

    const alias = nonEmptyStr(item["alias"], "endpoint.alias");
    if (FORBIDDEN_KEYS.has(alias)) fail("E-IR", `Forbidden endpoint alias ${JSON.stringify(alias)}.`);

    const route = nonEmptyStr(item["route"], "endpoint.route");
    if (!route.startsWith("/") || /[?#]|\.\./.test(route)) {
      fail("E-IR", `Invalid endpoint route ${JSON.stringify(route)} in ${alias}.`);
    }
    if (routes.has(route)) fail("E-IR", `Duplicate endpoint route ${JSON.stringify(route)}.`);
    routes.add(route);

    const format = item["format"] ?? "RowBinaryWithNamesAndTypes";
    if (format !== "RowBinaryWithNamesAndTypes" && format !== "ArrowStream") {
      fail("E-IR", `Invalid endpoint format ${JSON.stringify(format)} in ${alias}.`);
    }

    const sql = item["sql"];
    if (typeof sql !== "string" || !sql.trim() || /\0/.test(sql)) {
      fail("E-IR", `endpoint.sql in ${alias} must be a non-empty SQL string.`);
    }

    const { parameters } = verifyParamList(item["parameters"], alias, optionRefs);
    const settings = verifySettingsList(item["settings"] ?? [], alias);
    verifySqlPayloadHash(hash, sql, parameters, settings, `Endpoint spec ${JSON.stringify(alias)}`);

    let cacheTtlSeconds: number | undefined;
    if (item["cacheTtlSeconds"] !== undefined) {
      const ttl = item["cacheTtlSeconds"];
      if (typeof ttl !== "number" || !Number.isSafeInteger(ttl) || ttl <= 0) {
        fail("E-IR", `endpoint.cacheTtlSeconds must be a positive integer.`);
      }
      cacheTtlSeconds = ttl;
    }

    out.push(
      Object.freeze({
        ...(rawVersion === "1.0" || rawVersion === "0.5" ? { schemaVersion: "1.0" as const } : {}),
        ...(migratedFrom !== undefined ? { migratedFrom } : {}),
        hash,
        alias,
        route,
        format,
        sql,
        parameters,
        settings,
        ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
      }),
    );
  }
  for (const ref of optionRefs) {
    if (!hashes.has(ref)) fail("E-IR", `Endpoint parameter options references unknown endpoint hash ${ref}.`);
  }
  return Object.freeze(out);
}

const jsonResponse = (status: number, body: unknown, extraHeaders?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(extraHeaders ?? {}),
    },
  });

const FORWARD_CH_HEADERS = [
  "x-clickhouse-summary",
  "x-clickhouse-query-id",
  "x-clickhouse-exception-code",
  "x-clickhouse-exception-tag",
  "x-clickhouse-progress",
] as const;

const DEFAULT_CORS_ALLOW_METHODS = ["GET", "POST", "OPTIONS"] as const;
const DEFAULT_CORS_ALLOW_HEADERS = [
  "Content-Type",
  "Authorization",
  "Accept",
  "Traceparent",
  "X-Chdf-Log-Comment",
  "X-ClickHouse-User",
  "X-ClickHouse-Key",
] as const;
const DEFAULT_CORS_EXPOSE_HEADERS = [
  "x-clickhouse-summary",
  "x-clickhouse-query-id",
  "x-clickhouse-exception-code",
  "x-clickhouse-format",
  "x-chdf-endpoint",
  "x-chdf-hash",
] as const;

const HTTP_METHOD_TOKEN_RE = /^[A-Za-z!#$%&'*+.^_`|~-]+$/;
const HEADER_TOKEN_RE = /^[A-Za-z0-9-]+$/;

interface ResolvedCorsConfig {
  readonly origin: string | Set<string> | ((origin: string, request: Request) => boolean | string | null | undefined);
  readonly credentials: boolean;
  readonly allowMethodsCsv: string;
  readonly allowHeadersCsv: string;
  readonly exposeHeadersCsv: string;
  readonly maxAgeStr: string;
}

function resolveCorsConfig(raw: boolean | CorsOptions | undefined): ResolvedCorsConfig | undefined {
  if (raw === undefined || raw === false) return undefined;
  const cfg = raw === true ? ({} as CorsOptions) : given(raw, "cors", "origin", "credentials", "allowMethods", "allowHeaders", "exposeHeaders", "maxAge");
  if (cfg.credentials !== undefined && typeof cfg.credentials !== "boolean") {
    fail("E-TYPE", "cors.credentials must be a boolean.");
  }
  const credentials = cfg.credentials === true;

  let origin: ResolvedCorsConfig["origin"];
  if (cfg.origin === undefined) {
    if (credentials) {
      fail("E-TYPE", 'cors.credentials: true requires an explicit non-wildcard cors.origin (cannot be "*").');
    }
    origin = "*";
  } else if (typeof cfg.origin === "string") {
    if (!cfg.origin || /[\r\n\0\s]/.test(cfg.origin)) {
      fail("E-TYPE", "cors.origin string must be a non-empty origin without whitespace or control characters.");
    }
    if (cfg.origin === "*" && credentials) {
      fail("E-TYPE", 'cors.origin cannot be "*" when cors.credentials is true.');
    }
    origin = cfg.origin;
  } else if (Array.isArray(cfg.origin)) {
    const allowed = new Set<string>();
    for (const item of cfg.origin) {
      if (typeof item !== "string" || !item || /[\r\n\0\s]/.test(item)) {
        fail("E-TYPE", "Every cors.origin array entry must be a non-empty origin string without whitespace or control characters.");
      }
      if (item === "*" && credentials) {
        fail("E-TYPE", 'cors.origin cannot include "*" when cors.credentials is true.');
      }
      allowed.add(item);
    }
    origin = allowed;
  } else if (typeof cfg.origin === "function") {
    origin = cfg.origin as (origin: string, request: Request) => boolean | string | null | undefined;
  } else {
    fail("E-TYPE", "cors.origin must be a string, array of strings, or callback function.");
  }

  const checkTokens = (arr: unknown, name: string, re: RegExp, fallback: readonly string[]): readonly string[] => {
    if (arr === undefined) return fallback;
    if (!Array.isArray(arr) || arr.length === 0) fail("E-TYPE", `${name} must be a non-empty array of strings.`);
    const out: string[] = [];
    for (const x of arr) {
      if (typeof x !== "string" || !re.test(x)) fail("E-TYPE", `Invalid token ${JSON.stringify(x)} in ${name}.`);
      out.push(x);
    }
    return out;
  };

  const allowMethods = checkTokens(cfg.allowMethods, "cors.allowMethods", HTTP_METHOD_TOKEN_RE, DEFAULT_CORS_ALLOW_METHODS);
  const allowHeaders = checkTokens(cfg.allowHeaders, "cors.allowHeaders", HEADER_TOKEN_RE, DEFAULT_CORS_ALLOW_HEADERS);
  const extraExpose = cfg.exposeHeaders !== undefined ? checkTokens(cfg.exposeHeaders, "cors.exposeHeaders", HEADER_TOKEN_RE, []) : [];
  const exposeMap = new Map<string, string>();
  for (const h of [...DEFAULT_CORS_EXPOSE_HEADERS, ...extraExpose]) {
    const low = h.toLowerCase();
    if (!exposeMap.has(low)) exposeMap.set(low, low);
  }

  let maxAge = 86_400;
  if (cfg.maxAge !== undefined) {
    if (typeof cfg.maxAge !== "number" || !Number.isSafeInteger(cfg.maxAge) || cfg.maxAge < 0) {
      fail("E-TYPE", `cors.maxAge must be a non-negative integer, got ${String(cfg.maxAge)}.`);
    }
    maxAge = cfg.maxAge;
  }

  return {
    origin,
    credentials,
    allowMethodsCsv: allowMethods.join(", "),
    allowHeadersCsv: allowHeaders.join(", "),
    exposeHeadersCsv: [...exposeMap.values()].join(", "),
    maxAgeStr: String(maxAge),
  };
}

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

async function readCappedBody(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const clHdr = request.headers.get("content-length");
  if (clHdr !== null) {
    const cl = Number(clHdr.trim());
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new ChdfError("E-BUDGET", `Request body exceeds maximum size of ${maxBytes} bytes.`, { httpStatus: 413 });
    }
  }
  if (!request.body) {
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength > maxBytes) {
      throw new ChdfError("E-BUDGET", `Request body exceeds maximum size of ${maxBytes} bytes.`, { httpStatus: 413 });
    }
    return bytes;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let doneRead = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        doneRead = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ChdfError("E-BUDGET", `Request body exceeds maximum size of ${maxBytes} bytes.`, { httpStatus: 413 });
      }
      chunks.push(value);
    }
    return concatBytes(chunks) as Uint8Array<ArrayBuffer>;
  } finally {
    if (!doneRead) {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

function validateServerParamValue(spec: SealedEntry["parameters"][number], rawVal: BindValue): void {
  const dtype = parseDtype(spec.type);
  const what = `Parameter ${JSON.stringify(spec.name)}`;
  if (spec.many || dtype.kind === "array") {
    if (!Array.isArray(rawVal)) fail("E-TYPE", `${what} (${spec.type}) expects an array.`);
    const itemDtype = dtype.kind === "array" ? dtype.item : dtype;
    const itemText = /^Array\((.*)\)$/.exec(spec.type)?.[1] ?? spec.type;
    for (const el of rawVal) canonicalScalar(el, itemDtype, itemText, what);
  } else {
    canonicalScalar(rawVal, dtype, spec.type, what);
  }
}

/**
 * Create a zero-dependency Web-Fetch server gateway serving `endpoints.json` over ClickHouse HTTP
 * (Next.js App Router, Hono, Cloudflare Workers, Deno, Bun, Fastify, and Node; §12.2, L8, L11, decisions 0135 & 0141).
 */
export const createSealedHandler: (
  endpoints: readonly EndpointSpecInput[] | string,
  options: SealedHandlerOptions,
) => (request: Request) => Promise<Response> = /* @__PURE__ */ takes(
  "createSealedHandler",
  "2 url auth basePath fetch headers waitEndOfQuery arrow authorize maxBodyBytes maxResponseBytes exposeUpstreamErrors signature verifyKey publicKey keyId timeout headerTimeout idleTimeout timeoutMs headerTimeoutMs idleTimeoutMs logComment onRequest onResponse onError readonlyProfile cors cacheableGet cache",
  (endpoints: readonly EndpointSpecInput[] | string, options: SealedHandlerOptions): ((request: Request) => Promise<Response>) => {
    const rawSpecs = parseEndpointSpecsRaw(endpoints);
    const sigPrep = prepareRuntimeSigVerifier(rawSpecs, options, "createSealedHandler()");
    const specs = verifyEndpointSpecs(rawSpecs, sigPrep.hmacOptions);
    const ensureVerified = sigPrep.ensureEd25519Verified;
    const baseUrl = validateBaseUrl(options.url);
    const doFetch = options.fetch ?? globalThis.fetch;
    if (typeof doFetch !== "function") fail("E-CAPABILITY", "No fetch implementation available.");
    const upstreamHeaders = options.headers !== undefined ? validateHeaders(options.headers, "createSealedHandler({ headers })") : undefined;
    const waitEndOfQuery = options.waitEndOfQuery === true;
    const cacheableGet = options.cacheableGet;
    if (
      cacheableGet !== undefined &&
      typeof cacheableGet !== "boolean" &&
      cacheableGet !== "buffer" &&
      cacheableGet !== "wait"
    ) {
      fail("E-TYPE", `createSealedHandler({ cacheableGet }) must be boolean, "buffer", or "wait", got ${String(cacheableGet)}.`);
    }
    const gwCacheCfg = resolveCacheConfig(options.cache, false, false);
    const gwCache = new Map<string, { readonly status: number; readonly body: Uint8Array<ArrayBuffer>; readonly fwdHeaders: readonly (readonly [string, string])[]; readonly expiresAt: number }>();
    let gwCacheBytes = 0;
    const evictGwCache = (k: string): void => {
      const hit = gwCache.get(k);
      if (hit) {
        gwCacheBytes = Math.max(0, gwCacheBytes - hit.body.byteLength);
        gwCache.delete(k);
      }
    };
    const corsCfg = resolveCorsConfig(options.cors);
    if (options.readonlyProfile !== undefined && typeof options.readonlyProfile !== "boolean") {
      fail("E-TYPE", "createSealedHandler({ readonlyProfile }) must be a boolean.");
    }
    const blockedSettings = new Set<string>(
      options.readonlyProfile === true ? ["cancel_http_readonly_queries_on_client_close", "log_comment"] : [],
    );
    const autoReadonlyFallback = options.readonlyProfile === undefined;
    const allowArrow = options.arrow !== false;
    const authorize = options.authorize;
    if (authorize !== undefined && typeof authorize !== "function") {
      fail("E-TYPE", "createSealedHandler({ authorize }) must be a function.");
    }
    if (!authorize && specs.some((ep) => ep.parameters.some((p) => p.serverOnly))) {
      fail("E-TYPE", "createSealedHandler() requires { authorize } when any endpoint declares serverOnly parameters.");
    }
    const maxBodyBytes = options.maxBodyBytes === undefined ? DEFAULT_MAX_BODY_BYTES : options.maxBodyBytes;
    if (typeof maxBodyBytes !== "number" || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
      fail("E-TYPE", `createSealedHandler({ maxBodyBytes }) must be a positive integer, got ${String(maxBodyBytes)}.`);
    }
    const maxResponseBytes = options.maxResponseBytes === undefined ? DEFAULT_MAX_RESPONSE_BYTES : options.maxResponseBytes;
    if (typeof maxResponseBytes !== "number" || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0) {
      fail("E-TYPE", `createSealedHandler({ maxResponseBytes }) must be a positive integer, got ${String(maxResponseBytes)}.`);
    }
    if (options.exposeUpstreamErrors !== undefined && typeof options.exposeUpstreamErrors !== "boolean") {
      fail("E-TYPE", "createSealedHandler({ exposeUpstreamErrors }) must be a boolean.");
    }
    const checkPosMs = (val: unknown, name: string): number | undefined => {
      if (val === undefined) return undefined;
      if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
        fail("E-TYPE", `createSealedHandler({ ${name} }) must be a positive finite number, got ${String(val)}.`);
      }
      return val;
    };
    const resolveHandlerTimeout = (
      dur: FixedDurationInput | undefined,
      ms: number | undefined,
      name: string,
      msName: string,
    ): number | undefined => {
      if (dur !== undefined && ms !== undefined) {
        fail("E-TYPE", `createSealedHandler() cannot specify both ${name} and deprecated ${msName}.`);
      }
      if (dur !== undefined) return parseOptionalTimeoutMs(dur);
      return checkPosMs(ms, msName);
    };
    const timeoutMs = resolveHandlerTimeout(options.timeout, options.timeoutMs, "timeout", "timeoutMs");
    const headerTimeoutMs = resolveHandlerTimeout(options.headerTimeout, options.headerTimeoutMs, "headerTimeout", "headerTimeoutMs");
    const idleTimeoutMs = resolveHandlerTimeout(options.idleTimeout, options.idleTimeoutMs, "idleTimeout", "idleTimeoutMs");
    if (
      options.logComment !== undefined &&
      typeof options.logComment !== "boolean" &&
      typeof options.logComment !== "string" &&
      typeof options.logComment !== "function"
    ) {
      fail("E-TYPE", "createSealedHandler({ logComment }) must be a boolean, string, or function.");
    }
    const checkAuditCb = <T>(val: T | undefined, name: string): T | undefined => {
      if (val !== undefined && typeof val !== "function") {
        fail("E-TYPE", `createSealedHandler({ ${name} }) must be a function.`);
      }
      return val;
    };
    const onRequest = checkAuditCb(options.onRequest, "onRequest");
    const onResponse = checkAuditCb(options.onResponse, "onResponse");
    const onError = checkAuditCb(options.onError, "onError");
    const exposeUpstreamErrors = options.exposeUpstreamErrors === true;
    const emitAudit = (cb: ((ev: SealedHandlerAuditEvent) => void) | undefined, ev: SealedHandlerAuditEvent): void => {
      if (!cb) return;
      try {
        cb(Object.freeze(ev));
      } catch {
        // Isolate audit callback exceptions cleanly.
      }
    };

    const resolveAllowOrigin = (request: Request): string | undefined => {
      if (!corsCfg) return undefined;
      const reqOrigin = request.headers.get("origin");
      const originRule = corsCfg.origin;
      if (originRule === "*") return "*";
      if (!reqOrigin || /[\r\n\0\s]/.test(reqOrigin)) return undefined;
      if (typeof originRule === "string") {
        return reqOrigin === originRule ? originRule : undefined;
      }
      if (originRule instanceof Set) {
        return originRule.has(reqOrigin) ? reqOrigin : undefined;
      }
      try {
        const res = originRule(reqOrigin, request);
        if (res === true) return reqOrigin;
        if (typeof res === "string" && res.length > 0 && !/[\r\n\0\s]/.test(res)) {
          if (res === "*" && corsCfg.credentials) return undefined;
          return res;
        }
      } catch {
        return undefined;
      }
      return undefined;
    };

    const mergeVaryHeader = (headers: Headers, extraTokens: readonly string[]): void => {
      const existing = headers.get("vary");
      const parts = existing
        ? existing
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : [];
      const seen = new Set(parts.map((p) => p.toLowerCase()));
      for (const tok of extraTokens) {
        if (!seen.has(tok.toLowerCase())) {
          parts.push(tok);
          seen.add(tok.toLowerCase());
        }
      }
      if (parts.length > 0) headers.set("vary", parts.join(", "));
    };

    const buildCorsHeaders = (request: Request, isPreflight: boolean): Headers => {
      const h = new Headers();
      if (!corsCfg) return h;
      const allowOrigin = resolveAllowOrigin(request);
      if (allowOrigin !== undefined) {
        h.set("access-control-allow-origin", allowOrigin);
        if (corsCfg.credentials) h.set("access-control-allow-credentials", "true");
      }
      h.set("access-control-expose-headers", corsCfg.exposeHeadersCsv);
      if (isPreflight) {
        h.set("access-control-allow-methods", corsCfg.allowMethodsCsv);
        h.set("access-control-allow-headers", corsCfg.allowHeadersCsv);
        h.set("access-control-max-age", corsCfg.maxAgeStr);
      }
      mergeVaryHeader(h, ["Origin"]);
      return h;
    };

    const finalizeHandlerResponse = (request: Request, res: Response, endpoint?: EndpointSpec): Response => {
      if (!corsCfg && !endpoint) return res;
      const applyTo = (h: Headers): void => {
        if (endpoint) {
          if (!h.has("x-chdf-endpoint")) h.set("x-chdf-endpoint", endpoint.alias);
          if (!h.has("x-chdf-hash")) h.set("x-chdf-hash", endpoint.hash);
        }
        if (corsCfg) {
          const allowOrigin = resolveAllowOrigin(request);
          if (allowOrigin !== undefined) {
            h.set("access-control-allow-origin", allowOrigin);
            if (corsCfg.credentials) h.set("access-control-allow-credentials", "true");
          }
          h.set("access-control-expose-headers", corsCfg.exposeHeadersCsv);
          mergeVaryHeader(h, ["Origin"]);
        }
      };
      try {
        applyTo(res.headers);
        return res;
      } catch {
        const cloned = new Headers(res.headers);
        applyTo(cloned);
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: cloned });
      }
    };

    let basePath: string | undefined;
    if (options.basePath !== undefined) {
      const bp = nonEmptyOptionStr(
        options.basePath,
        "createSealedHandler({ basePath })",
        'Pass a non-empty leading "/" path prefix (e.g. "/api/chdf"), or omit basePath.',
      );
      if (!bp.startsWith("/") || /[?#%]|\.\.|\/\//.test(bp)) {
        fail("E-TYPE", `Invalid basePath ${JSON.stringify(bp)}; expected a clean leading "/" path prefix.`);
      }
      basePath = bp === "/" ? undefined : bp.replace(/\/+$/, "");
    }

    const byRoute = new Map<string, EndpointSpec>();
    for (const ep of specs) byRoute.set(ep.route, ep);

    const handleCore = async (request: Request, resHolder: { endpoint?: EndpointSpec }): Promise<Response> => {
      const method = request.method.toUpperCase();
      if (method !== "GET" && method !== "POST") {
        return jsonResponse(405, { code: "E-METHOD", message: `Method ${method} not allowed; use GET or POST.` }, { allow: "GET, POST" });
      }

      let reqUrl: URL;
      try {
        reqUrl = new URL(request.url);
      } catch {
        return jsonResponse(400, { code: "E-TYPE", message: "Invalid request URL." });
      }

      let pathname = reqUrl.pathname;
      if (basePath !== undefined) {
        if (pathname === basePath) pathname = "/";
        else if (pathname.startsWith(`${basePath}/`)) pathname = pathname.slice(basePath.length);
        else return jsonResponse(404, { code: "E-NAME", message: `Unknown sealed endpoint ${JSON.stringify(reqUrl.pathname)}.` });
      }

      const endpoint = byRoute.get(pathname);
      if (!endpoint) {
        return jsonResponse(404, { code: "E-NAME", message: `Unknown sealed endpoint ${JSON.stringify(pathname)}.` });
      }
      resHolder.endpoint = endpoint;

      const startMs = Date.now();
      const serverQueryId = nextQueryId();
      emitAudit(onRequest, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, durationMs: 0 });

      const paramByName = new Map(endpoint.parameters.map((p) => [p.name as string, p]));

      // 1. Authorization & server-injected tenant/auth params before touching ClickHouse.
      //    Validate serverParams separately so server defects return HTTP 500 without leaking secret values.
      let serverParams: Readonly<Record<string, BindValue>> | undefined;
      const serverOwned = new Set<string>(endpoint.parameters.filter((p) => p.serverOnly).map((p) => p.name));
      let authVary: readonly string[] = [];
      let authCache: "private" | "no-store" | undefined;
      const failAuth500 = (message: string, err?: unknown): Response => {
        emitAudit(onError, {
          endpoint: endpoint.alias,
          hash: endpoint.hash,
          serverQueryId,
          method,
          status: 500,
          durationMs: Date.now() - startMs,
          error: err ?? new ChdfError("E-INTERNAL", message, { httpStatus: 500 }),
        });
        return jsonResponse(500, { code: "E-INTERNAL", message });
      };
      if (authorize) {
        let authOut: Awaited<ReturnType<typeof authorize>>;
        try {
          authOut = await authorize(request, endpoint);
        } catch (err) {
          let rawStatus: unknown;
          try {
            rawStatus =
              err !== null && typeof err === "object"
                ? ((err as { httpStatus?: unknown }).httpStatus ?? (err as { status?: unknown }).status)
                : undefined;
          } catch {
            rawStatus = undefined;
          }
          const status = rawStatus === 401 || rawStatus === 403 ? rawStatus : 500;
          const code = err instanceof ChdfError ? err.code : status === 500 ? "E-INTERNAL" : "E-AUTH";
          const message =
            status === 401 ? "Unauthorized." : status === 403 ? "Forbidden." : "Authorization check failed.";
          emitAudit(onError, {
            endpoint: endpoint.alias,
            hash: endpoint.hash,
            serverQueryId,
            method,
            status,
            durationMs: Date.now() - startMs,
            error: err,
          });
          return jsonResponse(status, { code, message });
        }
        if (authOut instanceof Response) {
          emitAudit(onResponse, {
            endpoint: endpoint.alias,
            hash: endpoint.hash,
            serverQueryId,
            method,
            status: authOut.status,
            durationMs: Date.now() - startMs,
          });
          return authOut;
        }
        if (authOut !== undefined) {
          if (!isPlain(authOut)) {
            return failAuth500("authorize() must return a plain object, Response, or void.");
          }
          const authKeys = Object.keys(authOut);
          const isStructuredAuth =
            authKeys.length > 0 &&
            authKeys.every((k) => k === "params" || k === "vary" || k === "cache") &&
            (("params" in authOut && !paramByName.has("params")) || authKeys.every((k) => !paramByName.has(k)));
          let rawServerParams: Record<string, unknown> | undefined = authOut;
          if (isStructuredAuth) {
            if (authOut["vary"] !== undefined) {
              const rawVary = authOut["vary"];
              if (!Array.isArray(rawVary) || rawVary.some((h) => typeof h !== "string" || !HEADER_TOKEN_RE.test(h))) {
                return failAuth500("authorize().vary must be an array of valid HTTP header names.");
              }
              authVary = rawVary;
            }
            if (authOut["cache"] !== undefined) {
              const rawCache = authOut["cache"];
              if (rawCache !== "private" && rawCache !== "no-store") {
                return failAuth500('authorize().cache must be "private" or "no-store".');
              }
              authCache = rawCache;
            }
            if (authOut["params"] !== undefined) {
              if (!isPlain(authOut["params"])) {
                return failAuth500("authorize().params must be a plain object.");
              }
              rawServerParams = authOut["params"];
            } else {
              rawServerParams = undefined;
            }
          }
          if (rawServerParams !== undefined) {
            const validatedServer: Record<string, BindValue> = Object.create(null) as Record<string, BindValue>;
            for (const [k, v] of Object.entries(rawServerParams)) {
              if (v === undefined) continue;
              if (FORBIDDEN_KEYS.has(k)) {
                return failAuth500("Server authorization returned an invalid parameter.");
              }
              const spec = paramByName.get(k);
              if (!spec) {
                return failAuth500("Server authorization returned an undeclared parameter.");
              }
              try {
                validateServerParamValue(spec, v as BindValue);
              } catch (err) {
                return failAuth500("Server authorization returned an invalid parameter value.", err);
              }
              validatedServer[k] = v as BindValue;
              serverOwned.add(k);
            }
            serverParams = validatedServer;
          }
        }
      }
      for (const p of endpoint.parameters) {
        if (p.serverOnly && p.required && (!serverParams || !(p.name in serverParams))) {
          return failAuth500("Server authorization omitted a required server-only parameter.");
        }
      }

      // 2. Parse client parameters from GET query string, POST query string, POST JSON, POST multipart, or form-urlencoded.
      const wireEntries = new Map<string, { values: string[]; isWire: boolean }>();
      const bareQueryIdValues: string[] = [];
      const omittedOptional = new Set<string>();
      const jsonValues: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      let hasJsonValues = false;
      let explicitFormat: "RowBinaryWithNamesAndTypes" | "ArrowStream" | "json" | "ndjson" | undefined;

      const parseFormatValue = (val: unknown): "RowBinaryWithNamesAndTypes" | "ArrowStream" | "json" | "ndjson" => {
        if (val !== "RowBinaryWithNamesAndTypes" && val !== "ArrowStream" && val !== "json" && val !== "ndjson") {
          fail("E-TYPE", `Unsupported format ${JSON.stringify(val)}.`);
        }
        return val;
      };

      const addPair = (rawKey: string, val: string): void => {
        // #452: a client-supplied query_id is never forwarded as ClickHouse's query_id, so one tenant cannot
        // collide with, KILL, or spoof another tenant's in-flight upstream query. If the endpoint declares a
        // SQL parameter named `query_id`, capture bare values as a fallback when wire `param_query_id` / JSON
        // is absent so friendly REST calls (`?query_id=...`) bind cleanly without breaking sealed wire clients.
        if (rawKey === "query_id") {
          if (paramByName.has("query_id")) bareQueryIdValues.push(val);
          return;
        }
        if ((rawKey === "format" && !paramByName.has("format")) || (rawKey === "_format" && !paramByName.has("_format"))) {
          explicitFormat = parseFormatValue(val);
          return;
        }
        const isWire = rawKey.startsWith("param_");
        const key = isWire ? rawKey.slice(6) : rawKey;
        if (FORBIDDEN_KEYS.has(key)) fail("E-PARAM", `Forbidden parameter ${JSON.stringify(key)}.`);
        if (isWire && key.startsWith("_chdf_set_")) {
          const targetName = key.slice(10);
          if (serverOwned.has(targetName)) return;
          const spec = paramByName.get(targetName);
          if (!spec || spec.required) {
            fail("E-PARAM", `Sealed query ${JSON.stringify(endpoint.alias)} has no optional parameter ${JSON.stringify(targetName)}.`);
          }
          if (val === "0") omittedOptional.add(targetName);
          else if (val !== "1") fail("E-TYPE", `Invalid presence flag for ${JSON.stringify(targetName)}.`);
          return;
        }
        const existing = wireEntries.get(key);
        if (existing) {
          if (existing.isWire !== isWire) {
            fail("E-PARAM", `Cannot mix wire parameter "param_${key}" with "${key}".`);
          }
          existing.values.push(val);
        } else {
          wireEntries.set(key, { values: [val], isWire });
        }
      };

      let sealedCall: SealedCall;
      try {
        for (const [k, v] of reqUrl.searchParams.entries()) addPair(k, v);

        if (method === "POST") {
          const rawCt = request.headers.get("content-type") ?? "";
          const mediaType = rawCt.split(";", 1)[0]!.trim().toLowerCase();
          if (mediaType === "application/json") {
            const bodyBytes = await readCappedBody(request, maxBodyBytes);
            let parsedBody: unknown;
            try {
              parsedBody = JSON.parse(decodeUtf8(bodyBytes));
            } catch {
              fail("E-TYPE", "Malformed JSON request body.");
            }
            if (!isPlain(parsedBody)) fail("E-TYPE", "JSON request body must be a plain object.");
            const keys = Object.keys(parsedBody);
            for (const k of keys) if (FORBIDDEN_KEYS.has(k)) fail("E-PARAM", `Forbidden key ${JSON.stringify(k)} in request body.`);
            let rawParamsObj: Record<string, unknown> = parsedBody;
            const isEnvelopeWithParams =
              !paramByName.has("params") &&
              "params" in parsedBody &&
              keys.every((k) => k === "params" || k === "queryId" || k === "format");
            const isFormatEnvelope =
              !isEnvelopeWithParams &&
              !paramByName.has("format") &&
              "format" in parsedBody &&
              keys.every((k) => k === "format" || (k === "queryId" && !paramByName.has("queryId")));
            if (isEnvelopeWithParams || isFormatEnvelope) {
              // #452: body `queryId` is ignored like the `query_id` parameter; the upstream id is generated below.
              if (parsedBody["format"] !== undefined) {
                explicitFormat = parseFormatValue(parsedBody["format"]);
              }
              if (isEnvelopeWithParams) {
                const inner = parsedBody["params"];
                if (inner !== undefined) {
                  if (!isPlain(inner)) fail("E-TYPE", "JSON body.params must be a plain object.");
                  rawParamsObj = inner;
                } else {
                  rawParamsObj = {};
                }
              } else {
                rawParamsObj = {};
              }
            }
            for (const [k, v] of Object.entries(rawParamsObj)) {
              if (FORBIDDEN_KEYS.has(k)) fail("E-PARAM", `Forbidden parameter ${JSON.stringify(k)}.`);
              if (v !== undefined) {
                jsonValues[k] = v;
                hasJsonValues = true;
              }
            }
          } else if (mediaType === "multipart/form-data") {
            const bodyBytes = await readCappedBody(request, maxBodyBytes);
            let form: FormData;
            try {
              form = await new Response(bodyBytes, { headers: { "content-type": rawCt } }).formData();
            } catch {
              fail("E-TYPE", "Malformed multipart/form-data request body.");
            }
            for (const [k, v] of form.entries()) {
              if (typeof v !== "string") fail("E-TYPE", `Multipart field ${JSON.stringify(k)} must be a text field.`);
              addPair(k, v);
            }
          } else if (mediaType === "application/x-www-form-urlencoded") {
            const bodyBytes = await readCappedBody(request, maxBodyBytes);
            const formParams = new URLSearchParams(decodeUtf8(bodyBytes));
            for (const [k, v] of formParams.entries()) addPair(k, v);
          } else if (mediaType !== "") {
            emitAudit(onResponse, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 415, durationMs: Date.now() - startMs });
            return jsonResponse(415, { code: "E-TYPE", message: `Unsupported Content-Type ${JSON.stringify(mediaType)}.` });
          } else {
            const clHdr = request.headers.get("content-length");
            if (clHdr !== null) {
              const cl = Number(clHdr.trim());
              if (Number.isFinite(cl) && cl > maxBodyBytes) {
                const bodyMsg = `Request body exceeds maximum size of ${maxBodyBytes} bytes.`;
                emitAudit(onError, {
                  endpoint: endpoint.alias,
                  hash: endpoint.hash,
                  serverQueryId,
                  method,
                  status: 413,
                  durationMs: Date.now() - startMs,
                  error: new ChdfError("E-BUDGET", bodyMsg, { httpStatus: 413 }),
                });
                return jsonResponse(413, { code: "E-BUDGET", message: bodyMsg });
              }
            }
          }
        }

        if (
          bareQueryIdValues.length > 0 &&
          !wireEntries.has("query_id") &&
          !omittedOptional.has("query_id") &&
          !serverOwned.has("query_id") &&
          !("query_id" in jsonValues)
        ) {
          wireEntries.set("query_id", { values: bareQueryIdValues, isWire: false });
        }

        const merged: Record<string, BindValue> = Object.create(null) as Record<string, BindValue>;
        for (const [k, entry] of wireEntries.entries()) {
          if (omittedOptional.has(k) || serverOwned.has(k)) continue;
          const spec = paramByName.get(k);
          if (!spec) fail("E-PARAM", `Sealed query ${JSON.stringify(endpoint.alias)} has no parameter ${JSON.stringify(k)}.`);
          const dtype = parseDtype(spec.type);
          const what = `Parameter ${JSON.stringify(k)}`;
          if (spec.many || dtype.kind === "array") {
            const itemDtype = dtype.kind === "array" ? dtype.item : dtype;
            const itemText = /^Array\((.*)\)$/.exec(spec.type)?.[1] ?? spec.type;
            if (entry.isWire) {
              const rawSingle = entry.values[entry.values.length - 1]!;
              const elems = parseWireArray(rawSingle, what);
              merged[k] = elems.map((el) => coerceStringScalar(el, itemDtype, itemText, what, { unescape: false, wireUtc: true })) as BindValue;
            } else if (entry.values.length === 1 && entry.values[0]!.trim().startsWith("[")) {
              let parsed = false;
              let arr: unknown;
              try {
                arr = JSON.parse(entry.values[0]!);
                parsed = true;
              } catch {
                // Non-JSON literal starting with '[' (e.g. `?tags=[vip]`): fall back for String/Enum arrays below.
              }
              if (parsed) {
                merged[k] = coerceJsonValue(arr, dtype, spec.type, what, spec.many);
              } else {
                const leaf = unwrapScalarDtype(itemDtype).inner;
                if (leaf.kind === "string" || leaf.kind === "enum") {
                  merged[k] = [coerceStringScalar(entry.values[0]!, itemDtype, itemText, what, { unescape: false, wireUtc: false })] as BindValue;
                } else {
                  fail("E-TYPE", `${what} (${spec.type}) expects a JSON array or repeated query params.`);
                }
              }
            } else {
              merged[k] = entry.values.map((v) => coerceStringScalar(v, itemDtype, itemText, what, { unescape: false, wireUtc: false })) as BindValue;
            }
          } else {
            merged[k] = coerceStringScalar(entry.values[entry.values.length - 1]!, dtype, spec.type, what, {
              unescape: entry.isWire,
              wireUtc: entry.isWire,
            });
          }
        }

        if (hasJsonValues) {
          for (const [k, v] of Object.entries(jsonValues)) {
            if (serverOwned.has(k)) continue;
            const spec = paramByName.get(k);
            if (!spec) fail("E-PARAM", `Sealed query ${JSON.stringify(endpoint.alias)} has no parameter ${JSON.stringify(k)}.`);
            const dtype = parseDtype(spec.type);
            merged[k] = coerceJsonValue(v, dtype, spec.type, `Parameter ${JSON.stringify(k)}`, spec.many);
          }
        }

        // Server-bound params from authorize() always override client input.
        if (serverParams) {
          for (const [k, v] of Object.entries(serverParams)) {
            merged[k] = v;
          }
        }

        sealedCall = bindParamsForTarget(endpoint, merged, true);
      } catch (err) {
        if (err instanceof ChdfError) {
          if (err.httpStatus === 413) {
            emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 413, durationMs: Date.now() - startMs, error: err });
            return jsonResponse(413, { code: "E-BUDGET", message: `Request body exceeds maximum size of ${maxBodyBytes} bytes.` });
          }
          emitAudit(onResponse, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 400, durationMs: Date.now() - startMs });
          return jsonResponse(400, { code: err.code, message: err.message });
        }
        emitAudit(onResponse, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 400, durationMs: Date.now() - startMs });
        return jsonResponse(400, { code: "E-TYPE", message: err instanceof Error ? err.message : String(err) });
      }

      // 3. Negotiate response format (ArrowStream, RowBinaryWithNamesAndTypes, json, or ndjson via format/Accept).
      const negotiateAcceptFormat = (
        acceptHeader: string,
      ): "RowBinaryWithNamesAndTypes" | "ArrowStream" | "json" | "ndjson" | undefined => {
        if (!acceptHeader) return undefined;
        let bestQ = 0;
        let bestPri = -1;
        let bestFmt: "RowBinaryWithNamesAndTypes" | "ArrowStream" | "json" | "ndjson" | undefined;
        const consider = (
          fmt: "RowBinaryWithNamesAndTypes" | "ArrowStream" | "json" | "ndjson",
          q: number,
          pri: number,
        ): void => {
          if (q <= 0) return;
          if (q > bestQ || (q === bestQ && pri > bestPri)) {
            bestQ = q;
            bestPri = pri;
            bestFmt = fmt;
          }
        };
        for (const rawPart of acceptHeader.split(",")) {
          const segs = rawPart.trim().toLowerCase().split(";");
          const media = segs[0]!.trim();
          if (!media) continue;
          let q = 1;
          for (let i = 1; i < segs.length; i++) {
            const p = segs[i]!.trim();
            if (p.startsWith("q=")) {
              const parsed = Number(p.slice(2).trim());
              q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
              break;
            }
          }
          if (media === ARROW_MIME) {
            consider(allowArrow ? "ArrowStream" : "RowBinaryWithNamesAndTypes", q, 4);
          } else if (media === "application/octet-stream") {
            consider("RowBinaryWithNamesAndTypes", q, 3);
          } else if (media === NDJSON_MIME || media === "application/ndjson") {
            consider("ndjson", q, 2);
          } else if (media === JSON_MIME) {
            consider("json", q, 1);
          }
        }
        return bestFmt;
      };

      let responseFormat: "RowBinaryWithNamesAndTypes" | "ArrowStream" | "json" | "ndjson";
      if (explicitFormat !== undefined) {
        responseFormat = !allowArrow && explicitFormat === "ArrowStream" ? "RowBinaryWithNamesAndTypes" : explicitFormat;
      } else {
        const negotiated = negotiateAcceptFormat(request.headers.get("accept") ?? "");
        if (negotiated !== undefined) {
          responseFormat = negotiated;
        } else {
          responseFormat = allowArrow ? endpoint.format : "RowBinaryWithNamesAndTypes";
        }
      }
      const upstreamFormat: "RowBinaryWithNamesAndTypes" | "ArrowStream" =
        responseFormat === "ArrowStream" ? "ArrowStream" : "RowBinaryWithNamesAndTypes";

      const baseSql = endpoint.sql.replace(/\s+FORMAT\s+[A-Za-z0-9_]+\s*;?\s*$/i, "").replace(/;\s*$/, "");
      const execSql = `${baseSql}\nFORMAT ${upstreamFormat}`;
      const chParams = buildWireParamsForTarget(endpoint, sealedCall, true);

      if (request.signal?.aborted) {
        const abortErr = new ChdfError("E-ABORTED", "Client request aborted.");
        emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 499, durationMs: Date.now() - startMs, error: abortErr });
        return jsonResponse(499, { code: "E-ABORTED", message: "Client request aborted." });
      }

      const ttl = endpoint.cacheTtlSeconds;
      const hasTtl = ttl !== undefined && ttl > 0;
      const isCredentialed =
        authorize !== undefined || request.headers.has("authorization") || request.headers.has("cookie");
      const contentTypeForFormat =
        responseFormat === "ArrowStream"
          ? ARROW_MIME
          : responseFormat === "json"
            ? `${JSON_MIME}; charset=utf-8`
            : responseFormat === "ndjson"
              ? `${NDJSON_MIME}; charset=utf-8`
              : "application/octet-stream";

      const buildOkHeaders = (canCache: boolean, fwdHeaders: readonly (readonly [string, string])[]): Headers => {
        const h = new Headers();
        for (const [k, v] of fwdHeaders) h.set(k, v);
        h.set("content-type", contentTypeForFormat);
        h.set("x-clickhouse-format", upstreamFormat);
        if (responseFormat === "json" || responseFormat === "ndjson") h.set("x-chdf-format", responseFormat);
        const allowHttpCache = canCache && authCache !== "no-store";
        h.set("cache-control", allowHttpCache ? `${isCredentialed ? "private" : "public"}, max-age=${ttl}` : "no-store");
        const varyParts: string[] = ["Accept"];
        if (isCredentialed || allowHttpCache) varyParts.push("Authorization", "Cookie");
        h.set("vary", varyParts.join(", "));
        if (authVary.length) mergeVaryHeader(h, authVary);
        return h;
      };

      const gwCacheKey = (() => {
        if (!(gwCacheCfg.enabled && method === "GET" && hasTtl && cacheableGet !== false && authCache !== "no-store")) {
          return undefined;
        }
        const varyNames = new Set<string>();
        for (const h of authVary) varyNames.add(h.toLowerCase());
        if (isCredentialed && authorize === undefined) {
          varyNames.add("authorization");
          varyNames.add("cookie");
        }
        const varyKey =
          varyNames.size > 0
            ? JSON.stringify([...varyNames].sort().map((h) => [h, request.headers.get(h)]))
            : "";
        return `${endpoint.hash}\0${responseFormat}\0${JSON.stringify(sealedCall.params)}\0${varyKey}`;
      })();
      if (gwCacheKey !== undefined) {
        const hit = gwCache.get(gwCacheKey);
        if (hit) {
          if (Date.now() < hit.expiresAt) {
            gwCache.delete(gwCacheKey);
            gwCache.set(gwCacheKey, hit);
            const hitHeaders = buildOkHeaders(true, hit.fwdHeaders);
            hitHeaders.set("x-chdf-cache", "hit");
            emitAudit(onResponse, {
              endpoint: endpoint.alias,
              hash: endpoint.hash,
              serverQueryId,
              method,
              status: hit.status,
              durationMs: Date.now() - startMs,
              bytes: hit.body.byteLength,
            });
            return new Response(hit.body, { status: hit.status, headers: hitHeaders });
          }
          evictGwCache(gwCacheKey);
        }
      }

      let resolvedLogComment: string | undefined;
      if (options.logComment !== false && !blockedSettings.has("log_comment")) {
        try {
          const rawTenant = serverParams?.["tenant"] ?? serverParams?.["tenantId"] ?? serverParams?.["orgId"];
          const safeTenant =
            typeof rawTenant === "string" || typeof rawTenant === "number" || typeof rawTenant === "boolean"
              ? rawTenant
              : undefined;
          const clientCommentHeader = request.headers.get("x-chdf-log-comment");
          const safeClientComment = clientCommentHeader
            ? clientCommentHeader.replace(/[\r\n\0]+/g, " ").trim().slice(0, 256)
            : "";
          const commentObj: Record<string, unknown> = {
            chdf: "sealed",
            queryId: endpoint.alias,
            endpoint: endpoint.alias,
            hash: endpoint.hash,
            ...(safeTenant !== undefined ? { tenant: safeTenant } : {}),
            ...(safeClientComment ? { clientComment: safeClientComment } : {}),
          };
          if (options.logComment !== undefined && options.logComment !== true) {
            const custom =
              typeof options.logComment === "function" ? options.logComment(request, endpoint, serverParams) : options.logComment;
            if (typeof custom === "string") {
              const cleaned = custom.replace(/[\r\n\0]+/g, " ").trim().slice(0, 512);
              if (cleaned) commentObj["comment"] = cleaned;
            } else if (custom !== null && typeof custom === "object" && !Array.isArray(custom)) {
              for (const [ck, cv] of Object.entries(custom)) {
                if (FORBIDDEN_KEYS.has(ck) || ck === "chdf" || ck === "queryId" || ck === "endpoint" || ck === "hash" || /pass|secret|token|auth|cookie|key|email|ssn/i.test(ck)) continue;
                if (typeof cv === "string" || typeof cv === "number" || typeof cv === "boolean") {
                  commentObj[ck] = typeof cv === "string" ? cv.replace(/[\r\n\0]+/g, " ").slice(0, 256) : cv;
                }
              }
            }
          }
          resolvedLogComment = JSON.stringify(commentObj);
        } catch (err) {
          emitAudit(onError, {
            endpoint: endpoint.alias,
            hash: endpoint.hash,
            serverQueryId,
            method,
            status: 500,
            durationMs: Date.now() - startMs,
            error: err,
          });
          return jsonResponse(500, { code: "E-INTERNAL", message: "Failed to build log comment." });
        }
      }

      const buildAttemptSettings = (): { readonly settings: Record<string, string>; readonly injected: string[] } => {
        const settings: Record<string, string> = {};
        const injected: string[] = [];
        if (waitEndOfQuery || (cacheableGet === "wait" && method === "GET" && hasTtl)) {
          settings["wait_end_of_query"] = "1";
        }
        if (!blockedSettings.has("cancel_http_readonly_queries_on_client_close")) {
          settings["cancel_http_readonly_queries_on_client_close"] = "1";
          injected.push("cancel_http_readonly_queries_on_client_close");
        }
        if (resolvedLogComment !== undefined && !blockedSettings.has("log_comment")) {
          settings["log_comment"] = resolvedLogComment;
          injected.push("log_comment");
        }
        for (const [k, v] of endpoint.settings) {
          settings[k] = v;
          const idx = injected.indexOf(k);
          if (idx >= 0) injected.splice(idx, 1);
        }
        return { settings, injected };
      };

      let killed = false;
      let upstreamStarted = false;
      const fireKillQuery = (): void => {
        if (killed || !upstreamStarted) return;
        killed = true;
        const killCtrl = new AbortController();
        const killTimer = setTimeout(() => killCtrl.abort(), 5_000);
        (killTimer as { unref?: () => void }).unref?.();
        void (async () => {
          try {
            const killReq = await encodeHttpRequest({
              baseUrl,
              sql: "KILL QUERY WHERE query_id = {qid:String} ASYNC",
              params: { qid: serverQueryId },
              auth: options.auth,
              ...(upstreamHeaders ? { headers: upstreamHeaders } : {}),
            });
            const killRes = await fetchWithRedirectBlock(doFetch, killReq.url, {
              method: killReq.method,
              headers: killReq.headers,
              body: killReq.body,
              signal: killCtrl.signal,
            });
            await killRes.body?.cancel().catch(() => {});
          } catch {
            // Best-effort cancellation: ignore errors if query finished or KILL QUERY is denied.
          } finally {
            clearTimeout(killTimer);
          }
        })();
      };

      const upstreamCtrl = new AbortController();
      let timedOutMsg: string | undefined;
      let abortedByClient = false;
      const onClientAbort = (): void => {
        abortedByClient = true;
        fireKillQuery();
        upstreamCtrl.abort(request.signal?.reason);
      };
      request.signal?.addEventListener("abort", onClientAbort, { once: true });
      const detachAbort = (): void => {
        request.signal?.removeEventListener("abort", onClientAbort);
      };

      const totalTimer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              timedOutMsg ??= `Upstream query timed out after ${timeoutMs}ms.`;
              fireKillQuery();
              upstreamCtrl.abort(new ChdfError("E-TIMEOUT", timedOutMsg));
            }, timeoutMs)
          : undefined;

      const headerTimer =
        headerTimeoutMs !== undefined
          ? setTimeout(() => {
              timedOutMsg ??= `Timed out waiting ${headerTimeoutMs}ms for upstream response headers.`;
              fireKillQuery();
              upstreamCtrl.abort(new ChdfError("E-TIMEOUT", timedOutMsg));
            }, headerTimeoutMs)
          : undefined;

      let chRes!: Response;
      let finalSettings!: Record<string, string>;
      let prefetchedErr:
        | { readonly bytes: Uint8Array<ArrayBuffer>; readonly reader?: ReadableStreamDefaultReader<Uint8Array>; readonly done: boolean }
        | undefined;

      try {
        for (let attempt = 0; ; attempt++) {
          if (request.signal?.aborted) throw new ChdfError("E-ABORTED", "Client request aborted.");
          if (upstreamCtrl.signal.aborted) {
            throw upstreamCtrl.signal.reason ?? new ChdfError("E-ABORTED", "Client request aborted.");
          }
          const { settings, injected } = buildAttemptSettings();
          finalSettings = settings;
          upstreamStarted = false;
          const encoded = await encodeHttpRequest({
            baseUrl,
            sql: execSql,
            params: chParams,
            ...(Object.keys(settings).length ? { settings } : {}),
            queryId: serverQueryId,
            auth: options.auth,
            ...(upstreamHeaders ? { headers: upstreamHeaders } : {}),
          });
          upstreamStarted = true;
          chRes = await fetchWithRedirectBlock(doFetch, encoded.url, {
            method: encoded.method,
            headers: encoded.headers,
            body: encoded.body,
            signal: upstreamCtrl.signal,
          });
          const rawExcCode = chRes.headers.get("x-clickhouse-exception-code")?.trim() ?? null;
          const ok = chRes.status < 400 && rawExcCode === null;
          if (ok || !autoReadonlyFallback || injected.length === 0 || attempt >= 3) break;
          if (rawExcCode !== null && rawExcCode !== "164") break;
          if (rawExcCode === null && chRes.status !== 400 && chRes.status !== 403 && chRes.status !== 500) break;

          let errReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          let errDone = true;
          let handedOff = false;
          let snippetBytes: Uint8Array<ArrayBuffer>;
          try {
            if (!chRes.body) {
              snippetBytes = new Uint8Array(await chRes.arrayBuffer());
            } else {
              errReader = chRes.body.getReader();
              const chunks: Uint8Array[] = [];
              let total = 0;
              errDone = false;
              while (total < 8192) {
                const { done, value } = await errReader.read();
                if (done) {
                  errDone = true;
                  break;
                }
                if (value && value.byteLength > 0) {
                  chunks.push(value);
                  total += value.byteLength;
                }
              }
              snippetBytes = concatBytes(chunks) as Uint8Array<ArrayBuffer>;
            }
            const errText = decodeUtf8(snippetBytes.subarray(0, 8192));
            const isCode164 = rawExcCode === "164" || /\bCode:\s*164\b/.test(errText);
            const isQueryReadonly = /cannot execute query in readonly mode/i.test(errText);
            if (!isCode164 || isQueryReadonly) {
              prefetchedErr = { bytes: snippetBytes, ...(errReader ? { reader: errReader } : {}), done: errDone };
              handedOff = true;
              break;
            }
            const matched = injected.filter((name) => errText.includes(name));
            for (const name of matched.length > 0 ? matched : injected) {
              blockedSettings.add(name);
            }
          } finally {
            if (errReader && !handedOff) {
              if (!errDone) {
                try { await errReader.cancel(); } catch { /* ignore */ }
              }
              try { errReader.releaseLock(); } catch { /* ignore */ }
            }
          }
        }
        if (headerTimer !== undefined) clearTimeout(headerTimer);
      } catch (err) {
        if (headerTimer !== undefined) clearTimeout(headerTimer);
        if (totalTimer !== undefined) clearTimeout(totalTimer);
        detachAbort();
        if (timedOutMsg || (err instanceof ChdfError && err.code === "E-TIMEOUT")) {
          const timeoutErr = new ChdfError("E-TIMEOUT", timedOutMsg ?? (err as ChdfError).message);
          emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 504, durationMs: Date.now() - startMs, error: timeoutErr });
          return jsonResponse(504, { code: "E-TIMEOUT", message: timeoutErr.message });
        }
        if (abortedByClient) {
          const abortErr = new ChdfError("E-ABORTED", "Client request aborted.");
          emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 499, durationMs: Date.now() - startMs, error: abortErr });
          return jsonResponse(499, { code: "E-ABORTED", message: abortErr.message });
        }
        emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 502, durationMs: Date.now() - startMs, error: err });
        const msg = exposeUpstreamErrors
          ? `Upstream ClickHouse request failed: ${err instanceof Error ? err.message : String(err)}`
          : "Upstream query service unavailable.";
        return jsonResponse(502, { code: "E-NETWORK", message: msg });
      }

      // 4. Stream or safely cache-buffer upstream ClickHouse response with safe Cache-Control/Vary and sanitized errors.
      const isOk = chRes.status < 400 && chRes.headers.get("x-clickhouse-exception-code") === null;
      const formatSanitizedUpstreamError = (errQid?: string | null, errExc?: string | null, retryAfter?: string | null): Response => {
        const outStatus = chRes.status === 401 || chRes.status === 403 || chRes.status < 400 ? 502 : chRes.status;
        const safeHeaders: Record<string, string> = {};
        const cleanExc = errExc?.trim();
        if (cleanExc && /^\d+$/.test(cleanExc)) safeHeaders["x-clickhouse-exception-code"] = cleanExc;
        if (errQid) safeHeaders["x-clickhouse-query-id"] = errQid;
        if (retryAfter && (outStatus === 429 || outStatus === 503)) safeHeaders["retry-after"] = retryAfter;
        const errPayload = new ChdfError("E-SERVER", "Upstream query execution failed.", { httpStatus: outStatus });
        emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: outStatus, durationMs: Date.now() - startMs, error: errPayload });
        return jsonResponse(
          outStatus,
          {
            code: "E-SERVER",
            message: "Upstream query execution failed.",
            ...(safeHeaders["x-clickhouse-exception-code"] ? { serverCode: Number(safeHeaders["x-clickhouse-exception-code"]) } : {}),
            ...(errQid ? { queryId: errQid } : {}),
          },
          safeHeaders,
        );
      };

      if (!isOk && !exposeUpstreamErrors) {
        if (totalTimer !== undefined) clearTimeout(totalTimer);
        detachAbort();
        if (prefetchedErr?.reader) {
          if (!prefetchedErr.done) {
            try { await prefetchedErr.reader.cancel(); } catch { /* ignore */ }
          }
          try { prefetchedErr.reader.releaseLock(); } catch { /* ignore */ }
        } else {
          try { await chRes.body?.cancel(); } catch { /* ignore */ }
        }
        return formatSanitizedUpstreamError(
          chRes.headers.get("x-clickhouse-query-id"),
          chRes.headers.get("x-clickhouse-exception-code"),
          chRes.headers.get("retry-after"),
        );
      }

      const fwdHeaders: (readonly [string, string])[] = [];
      for (const name of FORWARD_CH_HEADERS) {
        const v = chRes.headers.get(name);
        if (v !== null) fwdHeaders.push([name, v]);
      }
      const isJsonRest = isOk && responseFormat === "json";
      const isNdjsonRest = isOk && responseFormat === "ndjson";
      const wantBufferCache =
        isOk &&
        method === "GET" &&
        hasTtl &&
        authCache !== "no-store" &&
        (cacheableGet === true || cacheableGet === "buffer" || gwCacheKey !== undefined);
      const wantBufferBody = wantBufferCache || isJsonRest;
      const serverBuffered = finalSettings["wait_end_of_query"] === "1" || finalSettings["http_wait_end_of_query"] === "1";

      const buildRbDecodeMeta = (): ResultMeta => {
        const hdr = parseSummaryHeader(chRes.headers.get("x-clickhouse-summary"));
        const rawQid = chRes.headers.get("x-clickhouse-query-id");
        const qid = rawQid !== null && SERVER_QUERY_ID_RE.test(rawQid) ? rawQid : serverQueryId;
        return Object.freeze({
          queryId: qid,
          planHash: endpoint.hash,
          complete: "unknown" as const,
          incomplete: Object.freeze({ reason: "unverified" as const }),
          order: "arbitrary" as const,
          approximate: Object.freeze([]),
          cache: "none" as const,
          advice: Object.freeze([]),
          ...(hdr?.summary ? { stats: Object.freeze({ source: "server" as const, ...hdr.summary }) } : {}),
          ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
        });
      };

      const encodeRestPayload = (rbBytes: Uint8Array): Uint8Array<ArrayBuffer> => {
        const rbMeta = buildRbDecodeMeta();
        const tbl = decodeRowBinary(rbBytes, rbMeta);
        if (isJsonRest) {
          const payload = {
            columns: tbl.columns.map((c) => ({ name: c.name, type: c.typeText })),
            rows: tbl.toSerializableRows(),
            rowCount: tbl.numRows,
            meta: {
              queryId: rbMeta.queryId,
              endpoint: endpoint.alias,
              hash: endpoint.hash,
              format: "json",
              ...(rbMeta.stats ? { stats: rbMeta.stats } : {}),
            },
          };
          return encodeUtf8Buf(JSON.stringify(payload, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
        }
        const rows = tbl.toSerializableRows();
        return encodeUtf8Buf(rows.length ? `${rows.map((r) => JSON.stringify(r)).join("\n")}\n` : "");
      };

      const emitDone = (bytesCount: number, streamErr?: unknown): void => {
        if (!isOk || streamErr !== undefined) {
          const errObj =
            streamErr ?? new ChdfError("E-SERVER", "Upstream query failed.", { httpStatus: chRes.status });
          emitAudit(onError, {
            endpoint: endpoint.alias,
            hash: endpoint.hash,
            serverQueryId,
            method,
            status: chRes.status,
            durationMs: Date.now() - startMs,
            bytes: bytesCount,
            error: errObj,
          });
        } else {
          emitAudit(onResponse, {
            endpoint: endpoint.alias,
            hash: endpoint.hash,
            serverQueryId,
            method,
            status: chRes.status,
            durationMs: Date.now() - startMs,
            bytes: bytesCount,
          });
        }
      };

      // Handler-side buffering for cacheable GET (and JSON REST envelope):
      // drains the full body up to maxResponseBytes and rejects mid-stream __exception__ blocks before returning HTTP 200.
      if (wantBufferBody) {
        let buf: Uint8Array;
        let bufferedBytes = 0;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let idleTimedOut = false;
        const clearIdle = (): void => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        };
        const responseBudgetErr = (): ChdfError =>
          new ChdfError("E-BUDGET", `Buffered response exceeds maximum size of ${maxResponseBytes} bytes.`, {
            httpStatus: 413,
          });
        try {
          if (!chRes.headers.get("content-encoding")) {
            const clHdr = chRes.headers.get("content-length");
            if (clHdr !== null) {
              const cl = Number(clHdr.trim());
              if (Number.isFinite(cl) && cl > maxResponseBytes) {
                const err = responseBudgetErr();
                fireKillQuery();
                upstreamCtrl.abort(err);
                try { await chRes.body?.cancel(err); } catch { /* ignore */ }
                throw err;
              }
            }
          }
          if (!chRes.body) {
            buf = new Uint8Array(await chRes.arrayBuffer());
            bufferedBytes = buf.byteLength;
            if (bufferedBytes > maxResponseBytes) {
              const err = responseBudgetErr();
              fireKillQuery();
              upstreamCtrl.abort(err);
              throw err;
            }
          } else {
            const bReader = chRes.body.getReader();
            const chunks: Uint8Array[] = [];
            let doneRead = false;
            try {
              for (;;) {
                if (upstreamCtrl.signal.aborted || timedOutMsg !== undefined) {
                  throw timedOutMsg !== undefined
                    ? new ChdfError("E-TIMEOUT", timedOutMsg)
                    : new ChdfError("E-ABORTED", "Client request aborted.");
                }
                if (idleTimeoutMs !== undefined) {
                  clearIdle();
                  idleTimer = setTimeout(() => {
                    idleTimedOut = true;
                    timedOutMsg ??= `Upstream response body stalled for ${idleTimeoutMs}ms.`;
                    fireKillQuery();
                    const err = new ChdfError("E-TIMEOUT", timedOutMsg);
                    upstreamCtrl.abort(err);
                    void bReader.cancel(err).catch(() => {});
                  }, idleTimeoutMs);
                }
                const { done, value } = await bReader.read();
                clearIdle();
                if (idleTimedOut || timedOutMsg !== undefined) {
                  throw new ChdfError("E-TIMEOUT", timedOutMsg ?? "Upstream response timed out.");
                }
                if (upstreamCtrl.signal.aborted) {
                  throw new ChdfError("E-ABORTED", "Client request aborted.");
                }
                if (done) {
                  doneRead = true;
                  break;
                }
                if (value && value.byteLength > 0) {
                  bufferedBytes += value.byteLength;
                  if (bufferedBytes > maxResponseBytes) {
                    const err = responseBudgetErr();
                    fireKillQuery();
                    upstreamCtrl.abort(err);
                    throw err;
                  }
                  chunks.push(value);
                }
              }
              buf = concatBytes(chunks);
            } finally {
              clearIdle();
              if (!doneRead) {
                try { await bReader.cancel(); } catch { /* ignore */ }
              }
              try { bReader.releaseLock(); } catch { /* ignore */ }
            }
          }
        } catch (err) {
          if (totalTimer !== undefined) clearTimeout(totalTimer);
          detachAbort();
          if (err instanceof ChdfError && err.code === "E-BUDGET") {
            emitAudit(onError, {
              endpoint: endpoint.alias,
              hash: endpoint.hash,
              serverQueryId,
              method,
              status: 413,
              durationMs: Date.now() - startMs,
              bytes: bufferedBytes,
              error: err,
            });
            return jsonResponse(413, { code: "E-BUDGET", message: `Buffered response exceeds maximum size of ${maxResponseBytes} bytes.` });
          }
          if (idleTimedOut || timedOutMsg || (err instanceof ChdfError && err.code === "E-TIMEOUT")) {
            const timeoutErr = new ChdfError("E-TIMEOUT", timedOutMsg ?? (err as ChdfError).message);
            emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 504, durationMs: Date.now() - startMs, error: timeoutErr });
            return jsonResponse(504, { code: "E-TIMEOUT", message: timeoutErr.message });
          }
          if (abortedByClient) {
            const abortErr = new ChdfError("E-ABORTED", "Client request aborted.");
            emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 499, durationMs: Date.now() - startMs, error: abortErr });
            return jsonResponse(499, { code: "E-ABORTED", message: abortErr.message });
          }
          emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 502, durationMs: Date.now() - startMs, error: err });
          const msg = exposeUpstreamErrors
            ? `Upstream ClickHouse request failed: ${err instanceof Error ? err.message : String(err)}`
            : "Upstream query service unavailable.";
          return jsonResponse(502, { code: "E-NETWORK", message: msg });
        }

        if (totalTimer !== undefined) clearTimeout(totalTimer);
        detachAbort();

        const excBlock = findExceptionBlock(buf, chRes.headers.get("x-clickhouse-exception-tag"));
        if (excBlock) {
          if (!exposeUpstreamErrors) {
            return formatSanitizedUpstreamError(chRes.headers.get("x-clickhouse-query-id"), undefined, undefined);
          }
          const errPayload = new ChdfError("E-SERVER", excBlock.message, { httpStatus: 502 });
          emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 502, durationMs: Date.now() - startMs, bytes: buf.byteLength, error: errPayload });
          return new Response(excBlock.message, {
            status: 502,
            headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
          });
        }

        let bufCopy: Uint8Array<ArrayBuffer>;
        if (isJsonRest || isNdjsonRest) {
          try {
            bufCopy = encodeRestPayload(buf);
          } catch (err) {
            emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 502, durationMs: Date.now() - startMs, bytes: buf.byteLength, error: err });
            return jsonResponse(502, { code: err instanceof ChdfError ? err.code : "E-SERVER", message: exposeUpstreamErrors ? (err instanceof Error ? err.message : String(err)) : "Failed to encode query response." });
          }
          if (bufCopy.byteLength > maxResponseBytes) {
            const err = responseBudgetErr();
            emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 413, durationMs: Date.now() - startMs, bytes: bufCopy.byteLength, error: err });
            return jsonResponse(413, { code: "E-BUDGET", message: `Buffered response exceeds maximum size of ${maxResponseBytes} bytes.` });
          }
        } else {
          bufCopy = new Uint8Array(buf.byteLength);
          bufCopy.set(buf);
        }
        const canCacheThis = wantBufferCache && authCache !== "no-store";
        const resHeaders = buildOkHeaders(canCacheThis, fwdHeaders);
        if (gwCacheKey !== undefined && wantBufferCache) {
          if (bufCopy.byteLength <= gwCacheCfg.maxBytes) {
            evictGwCache(gwCacheKey);
            gwCache.set(gwCacheKey, { status: chRes.status, body: bufCopy, fwdHeaders, expiresAt: Date.now() + ttl! * 1000 });
            gwCacheBytes += bufCopy.byteLength;
            while (gwCache.size > gwCacheCfg.maxEntries || gwCacheBytes > gwCacheCfg.maxBytes) {
              const oldest = gwCache.keys().next().value;
              if (oldest === undefined) break;
              evictGwCache(oldest);
            }
          }
          resHeaders.set("x-chdf-cache", "miss");
        }
        emitDone(bufCopy.byteLength);
        return new Response(bufCopy, { status: chRes.status, headers: resHeaders });
      }

      const canCache = isOk && method === "GET" && hasTtl && cacheableGet !== false && authCache !== "no-store" && serverBuffered;
      const resHeaders = isOk ? buildOkHeaders(canCache, fwdHeaders) : (() => {
        const h = new Headers();
        for (const [k, v] of fwdHeaders) h.set(k, v);
        h.set("content-type", chRes.headers.get("content-type") ?? "text/plain; charset=utf-8");
        h.set("cache-control", "no-store");
        return h;
      })();

      if (isNdjsonRest) {
        if (!chRes.headers.get("content-encoding")) {
          const clHdr = chRes.headers.get("content-length");
          if (clHdr !== null) {
            const cl = Number(clHdr.trim());
            if (Number.isFinite(cl) && cl > maxResponseBytes) {
              if (totalTimer !== undefined) clearTimeout(totalTimer);
              detachAbort();
              const err = new ChdfError("E-BUDGET", `Streamed response exceeds maximum size of ${maxResponseBytes} bytes.`, { httpStatus: 413 });
              fireKillQuery();
              upstreamCtrl.abort(err);
              try { await chRes.body?.cancel(err); } catch { /* ignore */ }
              emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 413, durationMs: Date.now() - startMs, error: err });
              return jsonResponse(413, { code: "E-BUDGET", message: err.message });
            }
          }
        }
        const excTag = chRes.headers.get("x-clickhouse-exception-tag");
        const ndDecoder = createRowBinaryDecoder(buildRbDecodeMeta());
        const rawNdBody = chRes.body;
        if (!rawNdBody) {
          if (totalTimer !== undefined) clearTimeout(totalTimer);
          detachAbort();
          const rbBuf = new Uint8Array(await chRes.arrayBuffer());
          const outBytes = encodeRestPayload(rbBuf);
          if (outBytes.byteLength > maxResponseBytes) {
            const err = new ChdfError("E-BUDGET", `Streamed response exceeds maximum size of ${maxResponseBytes} bytes.`, { httpStatus: 413 });
            emitAudit(onError, { endpoint: endpoint.alias, hash: endpoint.hash, serverQueryId, method, status: 413, durationMs: Date.now() - startMs, bytes: outBytes.byteLength, error: err });
            return jsonResponse(413, { code: "E-BUDGET", message: err.message });
          }
          emitDone(outBytes.byteLength);
          return new Response(outBytes, { status: chRes.status, headers: resHeaders });
        }
        const ndReader = rawNdBody.getReader();
        let ndTail: Uint8Array = new Uint8Array(0);
        let ndInBytes = 0;
        let ndOutBytes = 0;
        let ndIdleTimer: ReturnType<typeof setTimeout> | undefined;
        const clearNdIdle = (): void => {
          if (ndIdleTimer !== undefined) {
            clearTimeout(ndIdleTimer);
            ndIdleTimer = undefined;
          }
        };
        const cleanupNd = (): void => {
          clearNdIdle();
          if (totalTimer !== undefined) clearTimeout(totalTimer);
          detachAbort();
        };
        const ndStream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            for (;;) {
              if (upstreamCtrl.signal.aborted || timedOutMsg !== undefined) {
                cleanupNd();
                const reason = timedOutMsg
                  ? new ChdfError("E-TIMEOUT", timedOutMsg)
                  : new ChdfError("E-ABORTED", "Client request aborted.");
                emitDone(ndOutBytes, reason);
                try { await ndReader.cancel(reason); } catch { /* ignore */ }
                controller.error(reason);
                return;
              }
              let idleTimedOut = false;
              if (idleTimeoutMs !== undefined) {
                clearNdIdle();
                ndIdleTimer = setTimeout(() => {
                  idleTimedOut = true;
                  timedOutMsg ??= `Upstream response body stalled for ${idleTimeoutMs}ms.`;
                  fireKillQuery();
                  const err = new ChdfError("E-TIMEOUT", timedOutMsg);
                  upstreamCtrl.abort(err);
                  void ndReader.cancel(err).catch(() => {});
                }, idleTimeoutMs);
              }
              try {
                const { done, value } = await ndReader.read();
                clearNdIdle();
                if (idleTimedOut || timedOutMsg !== undefined || upstreamCtrl.signal.aborted) {
                  cleanupNd();
                  const finalErr = timedOutMsg !== undefined
                    ? new ChdfError("E-TIMEOUT", timedOutMsg)
                    : new ChdfError("E-ABORTED", "Client request aborted.");
                  emitDone(ndOutBytes, finalErr);
                  try { await ndReader.cancel(finalErr); } catch { /* ignore */ }
                  controller.error(finalErr);
                  return;
                }
                if (done) {
                  const block = findExceptionBlock(ndTail, excTag);
                  if (block) {
                    cleanupNd();
                    const err = new ChdfError("E-SERVER", exposeUpstreamErrors ? block.message : "Upstream query execution failed.", { httpStatus: 502 });
                    emitDone(ndOutBytes, err);
                    controller.error(err);
                    return;
                  }
                  ndDecoder.finish();
                  cleanupNd();
                  emitDone(ndOutBytes);
                  controller.close();
                  return;
                }
                if (!value || !value.byteLength) continue;
                ndInBytes += value.byteLength;
                if (ndInBytes > maxResponseBytes) {
                  const err = new ChdfError("E-BUDGET", `Streamed response exceeds maximum size of ${maxResponseBytes} bytes.`, { httpStatus: 413 });
                  cleanupNd();
                  fireKillQuery();
                  upstreamCtrl.abort(err);
                  try { await ndReader.cancel(err); } catch { /* ignore */ }
                  emitDone(ndOutBytes, err);
                  controller.error(err);
                  return;
                }
                ndTail = appendTailBytes(ndTail, value);
                const tables = ndDecoder.push(value);
                if (tables.length === 0) continue;
                const lines: string[] = [];
                for (const tbl of tables) {
                  for (const row of tbl.toSerializableRows()) lines.push(JSON.stringify(row));
                }
                if (lines.length === 0) continue;
                const encoded = encodeUtf8Buf(`${lines.join("\n")}\n`);
                ndOutBytes += encoded.byteLength;
                if (ndOutBytes > maxResponseBytes) {
                  const err = new ChdfError("E-BUDGET", `Streamed response exceeds maximum size of ${maxResponseBytes} bytes.`, { httpStatus: 413 });
                  cleanupNd();
                  fireKillQuery();
                  upstreamCtrl.abort(err);
                  try { await ndReader.cancel(err); } catch { /* ignore */ }
                  emitDone(ndOutBytes, err);
                  controller.error(err);
                  return;
                }
                controller.enqueue(encoded);
                return;
              } catch (err) {
                cleanupNd();
                const finalErr =
                  idleTimedOut || timedOutMsg !== undefined
                    ? new ChdfError("E-TIMEOUT", timedOutMsg ?? "Upstream stream timed out.")
                    : err;
                emitDone(ndOutBytes, finalErr);
                controller.error(finalErr);
                return;
              }
            }
          },
          async cancel(reason) {
            cleanupNd();
            fireKillQuery();
            try { await ndReader.cancel(reason); } catch { /* ignore */ }
          },
        });
        return new Response(ndStream, { status: chRes.status, headers: resHeaders });
      }

      const rawBody = chRes.body;
      if (!rawBody || (prefetchedErr && (!prefetchedErr.reader || prefetchedErr.done))) {
        if (prefetchedErr?.reader) {
          try { prefetchedErr.reader.releaseLock(); } catch { /* ignore */ }
        }
        const buf = prefetchedErr ? prefetchedErr.bytes : await chRes.arrayBuffer();
        if (totalTimer !== undefined) clearTimeout(totalTimer);
        detachAbort();
        emitDone(buf.byteLength);
        return new Response(buf, { status: chRes.status, headers: resHeaders });
      }

      const reader = prefetchedErr?.reader ?? rawBody.getReader();
      let pendingPrefix: Uint8Array | undefined = prefetchedErr?.bytes;
      let totalBytes = 0;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const clearIdle = (): void => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const cleanupAll = (): void => {
        clearIdle();
        if (totalTimer !== undefined) clearTimeout(totalTimer);
        detachAbort();
      };
      const onStreamTimeout = (msg: string): void => {
        timedOutMsg ??= msg;
        fireKillQuery();
        const err = new ChdfError("E-TIMEOUT", timedOutMsg);
        upstreamCtrl.abort(err);
        void reader.cancel(err).catch(() => {});
      };

      const wrappedStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (upstreamCtrl.signal.aborted || timedOutMsg !== undefined) {
            pendingPrefix = undefined;
            cleanupAll();
            const reason = timedOutMsg
              ? new ChdfError("E-TIMEOUT", timedOutMsg)
              : new ChdfError("E-ABORTED", "Client request aborted.");
            emitDone(totalBytes, reason);
            try { await reader.cancel(reason); } catch { /* ignore */ }
            controller.error(reason);
            return;
          }
          if (pendingPrefix !== undefined) {
            const prefix = pendingPrefix;
            pendingPrefix = undefined;
            if (prefix.byteLength > 0) {
              totalBytes += prefix.byteLength;
              controller.enqueue(prefix);
              return;
            }
          }
          let idleTimedOut = false;
          if (idleTimeoutMs !== undefined) {
            clearIdle();
            idleTimer = setTimeout(() => {
              idleTimedOut = true;
              onStreamTimeout(`Upstream response body stalled for ${idleTimeoutMs}ms.`);
            }, idleTimeoutMs);
          }
          try {
            const { done, value } = await reader.read();
            clearIdle();
            if (idleTimedOut || timedOutMsg !== undefined || upstreamCtrl.signal.aborted) {
              cleanupAll();
              const finalErr = timedOutMsg !== undefined
                ? new ChdfError("E-TIMEOUT", timedOutMsg)
                : new ChdfError("E-ABORTED", "Client request aborted.");
              emitDone(totalBytes, finalErr);
              try { await reader.cancel(finalErr); } catch { /* ignore */ }
              controller.error(finalErr);
              return;
            }
            if (done) {
              cleanupAll();
              emitDone(totalBytes);
              controller.close();
              return;
            }
            totalBytes += value.byteLength;
            controller.enqueue(value);
          } catch (err) {
            cleanupAll();
            const finalErr =
              idleTimedOut || timedOutMsg !== undefined
                ? new ChdfError("E-TIMEOUT", timedOutMsg ?? "Upstream stream timed out.")
                : err;
            emitDone(totalBytes, finalErr);
            controller.error(finalErr);
          }
        },
        async cancel(reason) {
          pendingPrefix = undefined;
          cleanupAll();
          fireKillQuery();
          try { await reader.cancel(reason); } catch { /* ignore */ }
        },
      });
      return new Response(wrappedStream, { status: chRes.status, headers: resHeaders });
    };

    return async (request: Request): Promise<Response> => {
      if (ensureVerified) await ensureVerified();
      const method = request.method.toUpperCase();
      if (method === "OPTIONS") {
        if (!corsCfg) {
          return jsonResponse(405, { code: "E-METHOD", message: `Method ${method} not allowed; use GET or POST.` }, { allow: "GET, POST" });
        }
        return new Response(null, { status: 204, headers: buildCorsHeaders(request, true) });
      }
      const resHolder: { endpoint?: EndpointSpec } = {};
      const res = await handleCore(request, resHolder);
      return finalizeHandlerResponse(request, res, resHolder.endpoint);
    };
  },
);

// ---- Static bundle client (`target: "static"`, compiler-free, Arrow-free, Node-free; ADR 0249) ----

function decodeBase64Strict(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, "");
  if (!clean.length) return new Uint8Array(0);
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    fail("E-IR", "Invalid base64 payload in static Arrow dataset.");
  }
  const url = clean.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const bytes = base64UrlToBytes(url);
  if (!bytes) fail("E-IR", "Invalid base64 payload in static Arrow dataset.");
  return bytes;
}

function encodeBase64Std(bytes: Uint8Array): string {
  const b64 = bytesToBase64Url(bytes).replace(/-/g, "+").replace(/_/g, "/");
  const rem = b64.length % 4;
  return rem === 0 ? b64 : `${b64}${"=".repeat(4 - rem)}`;
}

function staticDatasetContentHash(ds: unknown): string {
  return sha256Hex(`chdf-static-dataset-v1\n${canonicalJson(ds)}`);
}

const STATIC_DECIMAL_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

function parseStaticDecimal(raw: unknown, scale: number, colName: string): DecimalValueImpl {
  if (isDecimalValue(raw)) return raw as DecimalValueImpl;
  const text = typeof raw === "number" ? (Number.isFinite(raw) ? String(raw) : fail("E-IR", `Invalid non-finite static Decimal value in column ${JSON.stringify(colName)}.`)) : String(raw).trim();
  const m = STATIC_DECIMAL_RE.exec(text);
  if (!m) {
    fail("E-IR", `Invalid static Decimal value ${JSON.stringify(raw)} in column ${JSON.stringify(colName)}.`);
  }
  const neg = m[1] === "-";
  const intPart = m[2] ?? "";
  const fracPart = m[3] ?? m[4] ?? "";
  const expVal = m[5] !== undefined ? Number(m[5]) : 0;
  if (!Number.isSafeInteger(expVal) || Math.abs(expVal) > 1000) {
    fail("E-IR", `Decimal exponent out of range in static column ${JSON.stringify(colName)}.`);
  }
  const digits = `${intPart}${fracPart}`;
  const shift = expVal - fracPart.length + scale;
  let scaledDigits: string;
  if (shift >= 0) {
    scaledDigits = `${digits}${"0".repeat(shift)}`;
  } else {
    const cut = digits.length + shift;
    const dropped = cut <= 0 ? digits : digits.slice(cut);
    if (/[^0]/.test(dropped)) {
      fail("E-IR", `Static Decimal value ${JSON.stringify(raw)} in column ${JSON.stringify(colName)} exceeds scale ${scale}.`);
    }
    scaledDigits = cut <= 0 ? "0" : digits.slice(0, cut);
  }
  const u = BigInt(scaledDigits || "0");
  return new DecimalValueImpl(neg && u !== 0n ? -u : u, scale);
}

let staticUtf8Encoder: TextEncoder | undefined;
let staticUtf8Decoder: TextDecoder | undefined;

function coerceStaticCell(raw: unknown, dtype: ChDtype, colName: string): unknown {
  if (raw === null || raw === undefined) return null;
  const { inner } = unwrapScalarDtype(dtype);
  if (inner.kind === "int") {
    if (inner.bits > 32) return typeof raw === "bigint" ? raw : BigInt(String(raw));
    const n = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  if (inner.kind === "float") return typeof raw === "number" ? raw : Number(raw);
  if (inner.kind === "bool") return typeof raw === "boolean" ? raw : raw === 1 || raw === "true" || raw === "1";
  if (inner.kind === "decimal") {
    return parseStaticDecimal(raw, inner.scale, colName);
  }
  if (inner.kind === "date") {
    if (isDateValue(raw)) return raw;
    const m = ISO_DATE_RE.exec(String(raw));
    if (m) return new DateValueImpl(Number(daysFromCivil(BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!))));
    fail("E-IR", `Invalid static Date value in column ${JSON.stringify(colName)}.`);
  }
  if (inner.kind === "datetime" || inner.kind === "datetime64") {
    if (isInstantValue(raw)) return raw;
    const precision = inner.kind === "datetime64" ? inner.precision : 0;
    const tz = inner.timezone;
    const s = String(raw);
    const iso = s.endsWith("Z") || /[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(" ", "T")}Z`;
    return new InstantValueImpl(parseInstantTicks(iso, precision, `static column ${colName}`), precision, tz);
  }
  if (inner.kind === "array") {
    if (!Array.isArray(raw)) fail("E-IR", `Expected array for static column ${JSON.stringify(colName)}.`);
    return Object.freeze(raw.map((el) => coerceStaticCell(el, inner.item, colName)));
  }
  if (inner.kind === "tuple") {
    if (Array.isArray(raw)) {
      return Object.freeze(inner.elements.map((el, i) => coerceStaticCell(raw[i], el.dtype, colName)));
    }
    if (isPlain(raw) && inner.elements.every((el) => el.name !== undefined)) {
      return Object.freeze(inner.elements.map((el) => coerceStaticCell(raw[el.name!], el.dtype, colName)));
    }
    fail("E-IR", `Expected tuple array for static column ${JSON.stringify(colName)}.`);
  }
  if (inner.kind === "map") {
    const out = new Map<unknown, unknown>();
    if (raw instanceof Map) {
      for (const [k, v] of raw.entries()) {
        out.set(coerceStaticCell(k, inner.key, colName), coerceStaticCell(v, inner.value, colName));
      }
      return out;
    }
    if (isPlain(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        out.set(coerceStaticCell(k, inner.key, colName), coerceStaticCell(v, inner.value, colName));
      }
      return out;
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!Array.isArray(entry) || entry.length !== 2) {
          fail("E-IR", `Expected [key, value] pair in static Map column ${JSON.stringify(colName)}.`);
        }
        out.set(coerceStaticCell(entry[0], inner.key, colName), coerceStaticCell(entry[1], inner.value, colName));
      }
      return out;
    }
    fail("E-IR", `Expected Map or plain object for static column ${JSON.stringify(colName)}.`);
  }
  if (inner.kind === "geo" && inner.geo !== "Geometry") {
    return coerceStaticCell(raw, geoWireDtype(inner.geo), colName);
  }
  if (inner.kind === "string") {
    let bytesVal: Uint8Array | undefined;
    if (raw instanceof Uint8Array) {
      bytesVal = raw;
    } else if (isPlain(raw) && raw["$chdf"] === "bytes") {
      if (typeof raw["base64"] !== "string") {
        fail("E-IR", `Invalid $chdf bytes envelope in static column ${JSON.stringify(colName)}.`);
      }
      bytesVal = decodeBase64Strict(raw["base64"]);
    }
    if (bytesVal !== undefined) {
      if (inner.fixed !== undefined) {
        if (bytesVal.byteLength > inner.fixed) {
          fail("E-IR", `Static FixedString(${inner.fixed}) column ${JSON.stringify(colName)} exceeded width (${bytesVal.byteLength} bytes).`);
        }
        if (bytesVal.byteLength < inner.fixed) {
          const padded = new Uint8Array(inner.fixed);
          padded.set(bytesVal);
          return padded;
        }
      }
      return bytesVal;
    }
  }
  return raw;
}

function buildStaticColumnInit(colSpec: { readonly name: string; readonly type: string }, rows: readonly Readonly<Record<string, unknown>>[]): ColumnInit {
  const dtype = parseDtype(colSpec.type);
  const { inner } = unwrapScalarDtype(dtype);
  const n = rows.length;
  const info: ResultColumn = { name: colSpec.name, typeText: colSpec.type, dtype };
  let nullCount = 0;
  let validity: Uint8Array | undefined;
  const values = new Array<unknown>(n);

  for (let i = 0; i < n; i++) {
    const raw = Object.prototype.hasOwnProperty.call(rows[i]!, colSpec.name) ? rows[i]![colSpec.name] : null;
    const v = coerceStaticCell(raw, dtype, colSpec.name);
    values[i] = v;
    if (v === null) {
      if (!validity) {
        validity = new Uint8Array((n + 7) >> 3);
        const fullBytes = i >> 3;
        if (fullBytes > 0) validity.fill(0xff, 0, fullBytes);
        if ((i & 7) > 0) validity[fullBytes] = (1 << (i & 7)) - 1;
      }
      nullCount++;
    } else if (validity) {
      validity[i >> 3]! |= 1 << (i & 7);
    }
  }

  if (inner.kind === "int" && inner.bits <= 32) {
    const arr =
      inner.bits === 8
        ? inner.signed ? new Int8Array(n) : new Uint8Array(n)
        : inner.bits === 16
          ? inner.signed ? new Int16Array(n) : new Uint16Array(n)
          : inner.signed ? new Int32Array(n) : new Uint32Array(n);
    for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as number;
    const kind = `${inner.signed ? "int" : "uint"}${inner.bits}` as "int8" | "int16" | "int32" | "uint8" | "uint16" | "uint32";
    return { info, length: n, nullCount, storage: { kind, values: arr } as never, ...(validity ? { validity } : {}), readValue: (r) => arr[r]! };
  }
  if (inner.kind === "int" && inner.bits === 64) {
    const arr = inner.signed ? new BigInt64Array(n) : new BigUint64Array(n);
    for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as bigint;
    return { info, length: n, nullCount, storage: { kind: inner.signed ? "int64" : "uint64", values: arr } as never, ...(validity ? { validity } : {}), readValue: (r) => arr[r]! };
  }
  if (inner.kind === "float") {
    const arr = inner.bits === 32 ? new Float32Array(n) : new Float64Array(n);
    for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as number;
    return { info, length: n, nullCount, storage: { kind: inner.bits === 32 ? "float32" : "float64", values: arr } as never, ...(validity ? { validity } : {}), readValue: (r) => arr[r]! };
  }
  if (inner.kind === "bool") {
    const bits = new Uint8Array((n + 7) >> 3);
    for (let i = 0; i < n; i++) if (values[i] === true) bits[i >> 3]! |= 1 << (i & 7);
    return { info, length: n, nullCount, storage: { kind: "bool", bits }, ...(validity ? { validity } : {}), readValue: (r) => ((bits[r >> 3]! >> (r & 7)) & 1) === 1 };
  }
  if (inner.kind === "string" || inner.kind === "enum" || inner.kind === "uuid" || inner.kind === "ipv4" || inner.kind === "ipv6") {
    const encoded = values.map((v) => {
      if (v === null) return undefined;
      if (v instanceof Uint8Array) return v;
      return (staticUtf8Encoder ??= new TextEncoder()).encode(String(v));
    });
    const offsets = new Uint32Array(n + 1);
    let total = 0;
    for (let i = 0; i < n; i++) {
      offsets[i] = total;
      total += encoded[i]?.byteLength ?? 0;
    }
    offsets[n] = total;
    const bytes = new Uint8Array(total);
    for (let i = 0; i < n; i++) {
      const part = encoded[i];
      if (part) bytes.set(part, offsets[i]!);
    }
    return {
      info,
      length: n,
      nullCount,
      storage: { kind: "utf8", offsets: new Int32Array(offsets.buffer), bytes },
      ...(validity ? { validity } : {}),
      readValue: (r) => {
        const v = values[r]!;
        return v instanceof Uint8Array ? (staticUtf8Decoder ??= new TextDecoder()).decode(v) : String(v);
      },
    };
  }
  return {
    info,
    length: n,
    nullCount,
    storage: { kind: "nested" },
    ...(validity ? { validity } : {}),
    readValue: (r) => values[r],
  };
}

function rowsToStaticTable(entry: SealedStaticEntry, rows: readonly Readonly<Record<string, unknown>>[], queryId: string): Table {
  const cols =
    entry.columns.length > 0
      ? entry.columns
      : rows.length > 0
        ? Object.keys(rows[0]!).map((name) => ({ name, type: "String" }))
        : [];
  const inits = cols.map((c) => buildStaticColumnInit(c, rows));
  const meta: ResultMeta = Object.freeze({
    queryId,
    planHash: entry.planHash,
    complete: true,
    order: "arbitrary",
    approximate: entry.approximate ?? Object.freeze([]),
    cache: "none",
    advice: Object.freeze([]),
    ledger: entry.governance?.ledger ?? Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
  });
  return new TableImpl(rows.length, inits, meta) as unknown as Table;
}

function canonicalStaticParamKey(call: SealedCall): string {
  const rec: Record<string, unknown> = {};
  for (const p of call.params) rec[p.name] = p.value;
  return canonicalJson(rec);
}

/**
 * Create a compiler-free, Arrow-free, Node-free `SealedClient` backed by a `StaticSealBundle`
 * emitted by `seal(..., { target: "static" })` or `chdf seal --target static` (ADR 0249).
 */
export const createStaticSealedClient: <M extends SealedQueriesMap = DynamicSealedQueries>(
  bundle: StaticSealBundle | string,
  options?: StaticSealedClientOptions,
) => SealedClient<M> = /* @__PURE__ */ takes(
  "createStaticSealedClient",
  2,
  <M extends SealedQueriesMap = DynamicSealedQueries>(
    rawBundle: StaticSealBundle | string,
    options?: StaticSealedClientOptions,
  ): SealedClient<M> => {
    let parsed: unknown = rawBundle;
    if (typeof rawBundle === "string") {
      try {
        parsed = JSON.parse(rawBundle);
      } catch {
        fail("E-MANIFEST", "Static seal bundle JSON is malformed.");
      }
    }
    if (!isPlain(parsed)) fail("E-MANIFEST", "createStaticSealedClient() expects a StaticSealBundle object or JSON string.");
    if (parsed["bundleVersion"] !== "1.0") {
      fail("E-MANIFEST", `Unsupported static bundleVersion ${JSON.stringify(parsed["bundleVersion"])}; expected "1.0".`);
    }
    const opts = (options ?? {}) as StaticSealedClientOptions;
    if (!isPlain(opts)) fail("E-TYPE", "createStaticSealedClient() options must be a plain object.");
    const rawManifest = parsed["manifest"];
    const sigInput = (opts as StaticSealedClientOptions).signature ?? (parsed["signature"] as ManifestSignature | undefined);
    const sigPrep = prepareRuntimeSigVerifier(
      rawManifest,
      {
        ...(sigInput !== undefined ? { signature: sigInput } : {}),
        ...((opts as StaticSealedClientOptions).verifyKey !== undefined ? { verifyKey: (opts as StaticSealedClientOptions).verifyKey } : {}),
        ...((opts as StaticSealedClientOptions).publicKey !== undefined ? { publicKey: (opts as StaticSealedClientOptions).publicKey } : {}),
        ...((opts as StaticSealedClientOptions).keyId !== undefined ? { keyId: (opts as StaticSealedClientOptions).keyId } : {}),
      },
      "createStaticSealedClient()",
    );
    const manifest = sigPrep.hmacOptions ? verifyManifest(rawManifest, sigPrep.hmacOptions) : verifyManifest(rawManifest);
    if (manifest.target !== "static") {
      fail("E-MANIFEST", `createStaticSealedClient() requires a target "static" manifest, got ${JSON.stringify(manifest.target)}.`);
    }
    const rawDatasets = parsed["datasets"];
    if (!isPlain(rawDatasets)) fail("E-MANIFEST", "Static seal bundle datasets must be a plain object.");
    for (const k of Object.keys(rawDatasets)) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-MANIFEST", `Forbidden dataset key ${JSON.stringify(k)} in static seal bundle.`);
    }
    const bundleHash = parsed["bundleHash"];
    if (typeof bundleHash !== "string" || !HASH_RE.test(bundleHash)) {
      fail("E-MANIFEST", "Static seal bundle bundleHash must be a 64-character lowercase SHA-256 hex digest.");
    }
    const expectedHash = sha256Hex(`chdf-static-bundle-v1\n${canonicalJson({ manifest: rawManifest, datasets: rawDatasets })}`);
    if (!constantTimeEqualHex(bundleHash, expectedHash)) {
      fail("E-MANIFEST", "Static seal bundle hash mismatch (tampered manifest or dataset payload).");
    }

    const typedOpts = opts as StaticSealedClientOptions;
    const requireSignedContent = typedOpts.verifyKey !== undefined || typedOpts.publicKey !== undefined;
    const baseUrl = typedOpts.baseUrl !== undefined ? validateBaseUrl(typedOpts.baseUrl) : undefined;
    const doFetch = typedOpts.fetch ?? globalThis.fetch;
    const baseHeaders = typedOpts.headers !== undefined ? validateHeaders(typedOpts.headers, "createStaticSealedClient({ headers })") : undefined;
    const ensureVerified = sigPrep.ensureEd25519Verified;

    const byAlias = Object.create(null) as Record<string, SealedStaticEntry>;
    const byHash = new Map<string, SealedStaticEntry>();
    for (const entry of manifest.queries) {
      byAlias[entry.alias] = entry;
      byHash.set(entry.hash, entry);
    }
    const queries = Object.freeze(byAlias);
    const datasets = rawDatasets as Readonly<Record<string, StaticSealedDataset>>;
    for (const k of Object.keys(rawDatasets)) {
      if (!byHash.has(k)) {
        fail("E-MANIFEST", `Unexpected static dataset key ${JSON.stringify(k)} not present in manifest.`);
      }
    }
    for (const entry of manifest.queries) {
      const ds = Object.prototype.hasOwnProperty.call(datasets, entry.hash) ? datasets[entry.hash] : undefined;
      if (ds !== undefined) {
        if (entry.contentHash !== undefined) {
          const actual = staticDatasetContentHash(ds);
          if (!constantTimeEqualHex(entry.contentHash, actual)) {
            fail("E-MANIFEST", `Static dataset contentHash mismatch for ${JSON.stringify(entry.alias)} (tampered dataset payload).`);
          }
        } else if (requireSignedContent) {
          fail("E-MANIFEST", `Signed static manifest entry ${JSON.stringify(entry.alias)} is missing contentHash (ADR 0262).`);
        }
      }
    }

    const cacheCfg = resolveCacheConfig(typedOpts.cache);
    const fetchedCache = new Map<string, Table>();
    let hits = 0;
    let misses = 0;

    const cacheHandle: CacheHandle = Object.freeze({
      stats: (): CacheStats => ({
        hits,
        misses,
        entries: fetchedCache.size,
        bytes: 0,
        maxBytes: cacheCfg.maxBytes,
        persistentEnabled: false,
      }),
      invalidate: (): number => {
        const n = fetchedCache.size;
        fetchedCache.clear();
        return n;
      },
      clear: (): void => {
        fetchedCache.clear();
      },
    });

    const resolve = (aliasOrHash: string): SealedStaticEntry => {
      const entry = byHash.get(aliasOrHash) ?? (Object.prototype.hasOwnProperty.call(queries, aliasOrHash) ? queries[aliasOrHash] : undefined);
      if (!entry) fail("E-NAME", `Unknown static sealed query ${JSON.stringify(aliasOrHash)}.`);
      return entry;
    };

    const decodeArrowBytes = (entry: SealedStaticEntry, bytes: Uint8Array, queryId: string): Table => {
      const arrow = getArrowCodec();
      if (!arrow) {
        fail("E-CAPABILITY", `Static query ${JSON.stringify(entry.alias)} uses Arrow IPC, but @chdf/chdf/arrow is not imported.`, {
          suggestion: 'Import "@chdf/chdf/arrow" before running Arrow static bundles.',
        });
      }
      const expectedCols = entry.columns.map((c) => ({ name: c.name, typeText: c.type, dtype: parseDtype(c.type) }));
      const meta: ResultMeta = Object.freeze({
        queryId,
        planHash: entry.planHash,
        complete: true,
        order: "arbitrary",
        approximate: entry.approximate ?? Object.freeze([]),
        cache: "none",
        advice: Object.freeze([]),
        ledger: entry.governance?.ledger ?? Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
      });
      return arrow.decode(bytes, meta, expectedCols);
    };

    const enforceStaticBudget = (tbl: Table, budget: ReturnType<typeof validateBudget> | undefined): void => {
      if (!budget) return;
      if (budget.maxResultRows !== undefined && tbl.numRows > budget.maxResultRows) {
        failResultRowsBudget(tbl.numRows, budget.maxResultRows);
      }
      if (budget.maxResultBytes !== undefined) {
        const bytes = BYTE_SIZE in (tbl as unknown as Record<symbol, unknown>) ? (tbl as unknown as TableImpl)[BYTE_SIZE]() : 0;
        if (bytes > budget.maxResultBytes) failResultBytesBudget(bytes, budget.maxResultBytes);
      }
    };

    const mergeStaticParams = (
      params?: Readonly<Record<string, BindValue>>,
      execOptions?: ExecOptions,
    ): Readonly<Record<string, BindValue>> | undefined => {
      if (execOptions?.params === undefined) return params;
      if (!isPlain(execOptions.params)) fail("E-TYPE", "options.params must be a plain object.");
      return params === undefined ? execOptions.params : { ...params, ...execOptions.params };
    };

    const execStatic = async (entry: SealedStaticEntry, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Table> => {
      const budget = execOptions?.budget !== undefined ? validateBudget(execOptions.budget) : undefined;
      const cacheMode = validateCacheMode(execOptions?.cache);
      const sealedCall = bindSealedParams(entry, mergeStaticParams(params, execOptions));
      const queryId = validateQueryId(execOptions?.queryId) ?? randomQueryId("chdf-static");
      if (ensureVerified) await ensureVerified();
      const paramKey = canonicalStaticParamKey(sealedCall);
      const cacheKey = `${entry.hash}\0${paramKey}`;
      const shouldReadCache = cacheCfg.enabled && cacheMode === "default";
      const shouldWriteCache = cacheCfg.enabled && (cacheMode === "default" || cacheMode === "refresh");
      if (shouldReadCache) {
        const hit = fetchedCache.get(cacheKey);
        if (hit && (!(IS_DETACHED in (hit as unknown as Record<symbol, unknown>)) || !(hit as unknown as TableImpl)[IS_DETACHED]())) {
          enforceStaticBudget(hit, budget);
          hits++;
          return hit;
        }
      }
      misses++;

      let table: Table;
      const ds = Object.prototype.hasOwnProperty.call(datasets, entry.hash) ? datasets[entry.hash] : undefined;
      if (ds) {
        if (ds.format === "json") {
          let rows: readonly Readonly<Record<string, unknown>>[];
          if (ds.variants !== undefined) {
            if (!Object.prototype.hasOwnProperty.call(ds.variants, paramKey)) {
              fail("E-NAME", `Static bundle for ${JSON.stringify(entry.alias)} has no precomputed variant for those parameters (L11).`);
            }
            rows = ds.variants[paramKey]!;
          } else {
            rows = ds.rows;
          }
          if (budget?.maxResultRows !== undefined && rows.length > budget.maxResultRows) {
            failResultRowsBudget(rows.length, budget.maxResultRows);
          }
          table = rowsToStaticTable(entry, rows, queryId);
        } else {
          let b64: string;
          if (ds.variants !== undefined) {
            if (!Object.prototype.hasOwnProperty.call(ds.variants, paramKey)) {
              fail("E-NAME", `Static bundle for ${JSON.stringify(entry.alias)} has no precomputed Arrow variant for those parameters (L11).`);
            }
            b64 = ds.variants[paramKey]!;
          } else {
            b64 = ds.data;
          }
          const rawBytes = decodeBase64Strict(b64);
          if (budget?.maxResultBytes !== undefined && rawBytes.byteLength > budget.maxResultBytes) {
            failResultBytesBudget(rawBytes.byteLength, budget.maxResultBytes);
          }
          table = decodeArrowBytes(entry, rawBytes, queryId);
        }
      } else {
        if (!baseUrl) {
          fail("E-OFFLINE", `Static bundle has no embedded dataset for ${JSON.stringify(entry.alias)} and no { baseUrl } was configured.`, {
            suggestion: "Bake datasets with seal(..., { target: \"static\", staticData }) or pass { baseUrl } to createStaticSealedClient().",
          });
        }
        if (requireSignedContent && entry.contentHash === undefined) {
          fail("E-MANIFEST", `Signed static manifest entry ${JSON.stringify(entry.alias)} lacks contentHash; refusing unauthenticated external fetch (ADR 0262).`);
        }
        if (typeof doFetch !== "function") fail("E-CAPABILITY", "No fetch implementation available.");
        const url = `${baseUrl.href.replace(/\/+$/, "")}/${entry.artifact}`;
        const res = await fetchWithRedirectBlock(doFetch, url, {
          method: "GET",
          headers: { ...(baseHeaders ?? {}) },
          ...(execOptions?.signal ? { signal: execOptions.signal } : {}),
        });
        if (!res.ok) fail("E-NETWORK", `Failed to fetch static artifact ${entry.artifact}: HTTP ${res.status}.`, { httpStatus: res.status });
        if (entry.format === "arrow") {
          const arrowBytes = new Uint8Array(await res.arrayBuffer());
          if (entry.contentHash !== undefined) {
            const actual = staticDatasetContentHash({ format: "arrow", encoding: "base64", data: encodeBase64Std(arrowBytes) });
            if (!constantTimeEqualHex(entry.contentHash, actual)) {
              fail("E-MANIFEST", `Fetched static Arrow artifact ${entry.artifact} failed contentHash verification.`);
            }
          }
          if (budget?.maxResultBytes !== undefined && arrowBytes.byteLength > budget.maxResultBytes) {
            failResultBytesBudget(arrowBytes.byteLength, budget.maxResultBytes);
          }
          table = decodeArrowBytes(entry, arrowBytes, queryId);
        } else {
          const payload = (await res.json()) as unknown;
          const rows = Array.isArray(payload) ? payload : isPlain(payload) && Array.isArray(payload["rows"]) ? payload["rows"] : fail("E-IR", `Static JSON artifact ${entry.artifact} must be an array of rows.`);
          if (entry.contentHash !== undefined) {
            const actual = staticDatasetContentHash({ format: "json", rows });
            if (!constantTimeEqualHex(entry.contentHash, actual)) {
              fail("E-MANIFEST", `Fetched static JSON artifact ${entry.artifact} failed contentHash verification.`);
            }
          }
          if (budget?.maxResultRows !== undefined && rows.length > budget.maxResultRows) {
            failResultRowsBudget(rows.length, budget.maxResultRows);
          }
          table = rowsToStaticTable(entry, rows as readonly Readonly<Record<string, unknown>>[], queryId);
        }
      }
      enforceStaticBudget(table, budget);
      if (shouldWriteCache) {
        if (fetchedCache.size >= cacheCfg.maxEntries && !fetchedCache.has(cacheKey)) {
          const oldest = fetchedCache.keys().next().value;
          if (oldest !== undefined) fetchedCache.delete(oldest);
        }
        fetchedCache.set(cacheKey, table);
      }
      return table;
    };

    const common = buildSealedClientCommon(
      resolve,
      (entry, params, execOpts) => execStatic(entry as SealedStaticEntry, params, execOpts),
    );

    const clientObj: Record<PropertyKey, unknown> = {
      manifest,
      queries,
      cache: cacheHandle,
      ...common,
      stream: takes("stream", `3 ${EXEC_OPTS}`, (id: string, params?: Readonly<Record<string, BindValue>>, execOpts?: ExecOptions): AsyncIterable<Table> => {
        const entry = resolve(id);
        return (async function* (): AsyncIterable<Table> {
          const tbl = await execStatic(entry, params, execOpts);
          if (tbl.numRows > 0) yield tbl;
        })();
      }),
    };
    if (typeof Symbol !== "undefined" && "asyncDispose" in Symbol) {
      clientObj[Symbol.asyncDispose] = async (): Promise<void> => {
        cacheHandle.clear();
      };
    }
    return Object.freeze(clientObj) as unknown as SealedClient<M>;
  },
);

