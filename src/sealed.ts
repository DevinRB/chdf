// Compiler-free runtime for sealed ClickHouse queries (spec §3.2, §12.2; L8, L10, L11).
// Imports zero bytes of the compiler (sql.ts, expr.ts, bind.ts, frame.ts, load.ts, catalog.ts).
// Validates manifests and parameters (including closed Enum domains) client-side before sending.

import type {
  Auth,
  BindValue,
  BoundParam,
  Capabilities,
  ChDtype,
  Codec,
  ExecOptions,
  ParamInfo,
  ResultColumn,
  ResultMeta,
  SealedCall,
  SealedDirectEntry,
  SealedGovernance,
  SealedRouteEntry,
  SealedViewEntry,
  SealManifest,
  SealTarget,
  Table,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../spec/contracts.ts";
import { paramName, typeText } from "./classify.ts";
import { getArrowCodec } from "./codec.ts";
import { civilDate, daysFromCivil, parseDtype } from "./dtype.ts";
import { ChdfError, fail } from "./errors.ts";
import { decodeRowBinary } from "./rowbinary.ts";
import { takes } from "./takes.ts";
import { authHeaders, encodeHttpRequest, paramText, validateBaseUrl, wireParams } from "./wire.ts";

export type SealedEntry = SealedRouteEntry | SealedViewEntry | SealedDirectEntry;

export interface EndpointTransportOptions {
  readonly manifest: SealManifest;
  readonly url: string;
  readonly auth?: Auth;
  readonly fetch?: typeof globalThis.fetch;
  readonly idleTimeoutMs?: number;
}

export interface SealedClientOptions {
  readonly transport?: Transport;
  readonly url?: string;
  readonly auth?: Auth;
  readonly fetch?: typeof globalThis.fetch;
  readonly idleTimeoutMs?: number;
}

export interface SealedClient {
  readonly manifest: SealManifest;
  readonly queries: Readonly<Record<string, SealedEntry>>;
  /** Pure parameter validation returning the wire-ready `SealedCall` (L10). */
  call(aliasOrHash: string, params?: Readonly<Record<string, BindValue>>): SealedCall;
  /** Execute a sealed query by alias or SHA-256 hash. */
  run(aliasOrHash: string, params?: Readonly<Record<string, BindValue>>, options?: ExecOptions): Promise<Table>;
  /** Execute the sealed options query (`distinctValues` / `valueCounts`) bound to a query parameter (§12.2). */
  options(aliasOrHash: string, paramName: string, params?: Readonly<Record<string, BindValue>>, options?: ExecOptions): Promise<Table>;
}

const TARGETS: readonly SealTarget[] = ["endpoints", "handlers", "views", "direct"];
const EXEC_OPTS = "signal slot budget skipEstimate verify onProgress headerTimeout timeout logComment headers settings";
const HASH_RE = /^[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^(-?\d{4,6})-(\d{2})-(\d{2})$/;
const ISO_INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BASE_KEYS = new Set(["hash", "planHash", "alias", "compilerVersion", "parameters", "columns", "cacheTtlSeconds", "searchParam", "governance"]);
const PARAM_KEYS = new Set(["name", "type", "required", "many", "options"]);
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

// Pure-TS synchronous SHA-256 (FIPS 180-4, zero `node:*` imports so `chdf/sealed` stays browser-safe).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

let shaEncoder: TextEncoder | undefined;

function sha256Hex(input: string): string {
  const bytes = (shaEncoder ??= new TextEncoder()).encode(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/** Validate an untrusted `SealManifest` strictly against §12.2 and L11, returning a deeply frozen copy. */
export const verifyManifest: (manifest: unknown) => SealManifest = takes("verifyManifest", 1, (raw: unknown): SealManifest => {
  if (!isPlain(raw)) fail("E-IR", "Seal manifest must be a plain object.");
  checkKeys(raw, new Set(["sealVersion", "target", "queries"]), "seal manifest");
  if (raw["sealVersion"] !== "0.5") fail("E-IR", `Unsupported sealVersion ${JSON.stringify(raw["sealVersion"])}; expected "0.5".`);
  const target = raw["target"] as SealTarget;
  if (!TARGETS.includes(target)) fail("E-IR", `Unknown seal target ${JSON.stringify(raw["target"])}.`);
  if (!Array.isArray(raw["queries"])) fail("E-IR", "Seal manifest queries must be an array.");

  const targetExtra =
    target === "direct" ? ["sql", "settings"] : target === "views" ? ["view"] : ["route"];
  const allowedEntryKeys = new Set([...BASE_KEYS, ...targetExtra]);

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

    if (!Array.isArray(item["parameters"])) fail("E-IR", `entry.parameters for ${alias} must be an array.`);
    const pNames = new Set<string>();
    const parameters = item["parameters"].map((p) => {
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
      let options: string | undefined;
      if (p["options"] !== undefined) {
        options = nonEmptyStr(p["options"], `parameter.options for ${alias}.${name}`);
        if (!HASH_RE.test(options)) fail("E-IR", `parameter.options must be a 64-char SHA-256 hash.`);
        optionRefs.push(options);
      }
      return Object.freeze({
        name,
        type,
        required: p["required"],
        ...(p["many"] ? { many: true as const } : {}),
        ...(options ? { options } : {}),
      });
    });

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

    const governance = item["governance"] !== undefined ? verifyGovernance(item["governance"], alias) : undefined;

    const base = {
      hash,
      planHash,
      alias,
      compilerVersion,
      parameters: Object.freeze(parameters),
      columns: Object.freeze(columns),
      ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
      ...(searchParam !== undefined ? { searchParam } : {}),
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
    } else {
      const sql = item["sql"];
      if (typeof sql !== "string" || !sql.trim() || /\0/.test(sql)) fail("E-IR", `entry.sql in ${alias} must be a non-empty SQL string.`);
      if (!Array.isArray(item["settings"])) fail("E-IR", `entry.settings in ${alias} must be an array.`);
      const settings = item["settings"].map((pair) => {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
          fail("E-IR", `Invalid setting tuple in ${alias}.`);
        }
        return Object.freeze([pair[0], pair[1]] as const);
      });
      const expectedHash = sha256Hex(
        JSON.stringify({
          sql,
          parameters: parameters.map((p) => ({ name: p.name, type: p.type, required: p.required, ...(p.many ? { many: true } : {}) })),
          settings,
        }),
      );
      if (hash !== expectedHash) {
        fail("E-IR", `Direct manifest entry ${JSON.stringify(alias)} SHA-256 hash mismatch (L8).`);
      }
      entries.push(Object.freeze({ ...base, sql, settings: Object.freeze(settings) }));
    }
  }

  for (const ref of optionRefs) {
    if (!hashes.has(ref)) fail("E-IR", `Manifest parameter options references unknown query hash ${ref}.`);
  }

  return Object.freeze({ sealVersion: "0.5" as const, target, queries: Object.freeze(entries) }) as SealManifest;
});

const INT_BOUNDS: Readonly<Record<string, readonly [bigint, bigint]>> = {
  s8: [-128n, 127n], u8: [0n, 255n],
  s16: [-32768n, 32767n], u16: [0n, 65535n],
  s32: [-2147483648n, 2147483647n], u32: [0n, 4294967295n],
  s64: [-(1n << 63n), (1n << 63n) - 1n], u64: [0n, (1n << 64n) - 1n],
  s128: [-(1n << 127n), (1n << 127n) - 1n], u128: [0n, (1n << 128n) - 1n],
  s256: [-(1n << 255n), (1n << 255n) - 1n], u256: [0n, (1n << 256n) - 1n],
};

function parseInstantTicks(raw: string, precision: number, what: string): string {
  const m = ISO_INSTANT_RE.exec(raw);
  if (!m) fail("E-TYPE", `${what}: instant ${JSON.stringify(raw)} must be ISO-8601 with zone designator (S15).`);
  const year = BigInt(m[1]!), month = BigInt(m[2]!), day = BigInt(m[3]!);
  const hour = Number(m[4]), min = Number(m[5]), sec = Number(m[6]);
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
    const zh = Number(zone.slice(1, 3)), zm = Number(zone.slice(4, 6));
    if (zh > 23 || zm > 59) fail("E-TYPE", `${what}: invalid zone offset ${zone}.`);
    tzMin = sign * (zh * 60 + zm);
  }
  const epochSec = days * 86400n + BigInt(hour * 3600 + min * 60 + sec - tzMin * 60);
  const fracRaw = m[7] ?? "";
  if (fracRaw.length > precision) fail("E-TYPE", `${what}: fractional digits exceed precision ${precision}.`);
  const scale = 10n ** BigInt(precision);
  const frac = precision === 0 ? 0n : BigInt(fracRaw.padEnd(precision, "0"));
  return String(epochSec * scale + frac);
}

function canonicalScalar(value: unknown, dtype: ChDtype, typeStr: string, what: string): string | null {
  if (value === null) {
    if (dtype.kind !== "nullable") fail("E-TYPE", `${what} (${typeStr}) is not Nullable.`);
    return null;
  }
  let d = dtype;
  while (d.kind === "nullable" || d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") d = d.inner;

  switch (d.kind) {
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
      const s = typeof value === "string" ? value : typeof value === "bigint" ? String(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : fail("E-TYPE", `${what} expects a decimal value for ${typeStr}.`);
      const m = DECIMAL_RE.exec(s);
      if (!m) fail("E-TYPE", `${what}: ${JSON.stringify(s)} is not a valid decimal for ${typeStr}.`);
      const intDigits = m[2]!.replace(/^0+/, "");
      const fracDigits = m[3] ?? "";
      if (fracDigits.length > d.scale || intDigits.length + d.scale > d.precision) {
        fail("E-TYPE", `${what}: ${s} does not fit ${typeStr}.`);
      }
      return s;
    }
    case "string":
      if (typeof value !== "string") fail("E-TYPE", `${what} expects a string for ${typeStr}, not ${typeof value}.`);
      if (d.fixed !== undefined && new TextEncoder().encode(value).length > d.fixed) {
        fail("E-TYPE", `${what} exceeds FixedString(${d.fixed}) byte length.`);
      }
      return value;
    case "date": {
      let days: bigint;
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) fail("E-TYPE", `${what}: invalid Date.`);
        days = daysFromCivil(BigInt(value.getUTCFullYear()), BigInt(value.getUTCMonth() + 1), BigInt(value.getUTCDate()));
      } else if (typeof value === "string") {
        const m = ISO_DATE_RE.exec(value);
        if (!m) fail("E-TYPE", `${what}: expected YYYY-MM-DD for ${typeStr}, got ${JSON.stringify(value)}.`);
        const y = BigInt(m[1]!), mo = BigInt(m[2]!), da = BigInt(m[3]!);
        days = daysFromCivil(y, mo, da);
        const check = civilDate(days);
        if (check.year !== y || check.month !== mo || check.day !== da) fail("E-TYPE", `${what}: invalid calendar date ${JSON.stringify(value)}.`);
      } else {
        fail("E-TYPE", `${what} expects a Date or YYYY-MM-DD string for ${typeStr}.`);
      }
      const [lo, hi] = d.wide ? [-25567n, 120529n] : [0n, 65535n];
      if (days < lo || days > hi) fail("E-TYPE", `${what}: date out of range for ${typeStr}.`);
      return String(days);
    }
    case "datetime":
    case "datetime64": {
      const prec = d.kind === "datetime64" ? d.precision : 0;
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) fail("E-TYPE", `${what}: invalid Date.`);
        const ms = BigInt(value.getTime());
        if (prec === 0) return String(ms / 1000n);
        if (prec <= 3) return String(ms / 10n ** BigInt(3 - prec));
        return String(ms * 10n ** BigInt(prec - 3));
      }
      if (typeof value === "string") return parseInstantTicks(value, prec, what);
      fail("E-TYPE", `${what} expects an ISO-8601 instant string or Date for ${typeStr}.`);
    }
    case "uuid":
      if (typeof value !== "string" || !UUID_RE.test(value)) fail("E-TYPE", `${what}: invalid UUID ${JSON.stringify(value)}.`);
      return value.toLowerCase();
    case "ipv4":
      if (typeof value !== "string" || !/^(\d{1,3}\.){3}\d{1,3}$/.test(value) || value.split(".").some((o) => Number(o) > 255)) {
        fail("E-TYPE", `${what}: invalid IPv4 ${JSON.stringify(value)}.`);
      }
      return value;
    case "ipv6":
      if (typeof value !== "string" || !value.includes(":") || !/^[0-9a-fA-F:.]+$/.test(value)) {
        fail("E-TYPE", `${what}: invalid IPv6 ${JSON.stringify(value)}.`);
      }
      return value;
    default:
      fail("E-TYPE", `${what}: unsupported sealed parameter type ${typeStr}.`);
  }
}

/** Validate and canonically bind caller parameter values against a sealed manifest entry (§12.2, S23, S25, S26). */
export const bindSealedParams: (entry: SealedEntry, values?: Readonly<Record<string, BindValue>>) => SealedCall = takes(
  "bindSealedParams",
  2,
  (entry: SealedEntry, values?: Readonly<Record<string, BindValue>>): SealedCall => {
    if (values !== undefined && !isPlain(values)) fail("E-TYPE", "Sealed query parameters must be a plain object.");
    const known = new Set<string>(entry.parameters.map((p) => p.name));
    if (values) {
      for (const k of Object.keys(values)) {
        if (FORBIDDEN_KEYS.has(k) || !known.has(k)) {
          fail("E-PARAM", `Sealed query ${JSON.stringify(entry.alias)} has no parameter ${JSON.stringify(k)}.`);
        }
      }
    }

    const bound: BoundParam[] = [];
    for (const p of entry.parameters) {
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
  },
);

let seq = 1;
const nextQueryId = (): string => `chdf-s-${Date.now().toString(36)}-${(seq++).toString(36)}`;

function parseServerError(text: string): { readonly code: number; readonly message: string } {
  const m = /Code:\s*(\d+)\.\s*([\s\S]*)/.exec(text);
  return { code: m ? Number(m[1]) : 0, message: (m ? m[2]! : text).trim() || "ClickHouse server error" };
}

function buildWireParamsForEntry(entry: SealedEntry, call: SealedCall): Record<string, unknown> {
  const present = new Set<string>(call.params.map((p) => p.name));
  const extraFlags: BoundParam[] = [];
  const omitted: ParamInfo[] = [];
  for (const p of entry.parameters) {
    if (!p.required) {
      if (present.has(p.name)) extraFlags.push({ name: `_chdf_set_${p.name}` as BoundParam["name"], type: "UInt8" as BoundParam["type"], value: "1" });
      else omitted.push({ name: p.name, type: p.type, required: false, many: Boolean(p.many) });
    }
  }
  return wireParams({ params: [...call.params, ...extraFlags], unbound: omitted });
}

/** Create a compiler-free `Transport` (`kind: "endpoint"`) that executes only manifest-approved `SealedCall`s (§12.2). */
export const createEndpointTransport: (options: EndpointTransportOptions) => Transport = takes(
  "createEndpointTransport",
  "1 manifest url auth fetch idleTimeoutMs",
  (options: EndpointTransportOptions): Transport => {
    const manifest = verifyManifest(options.manifest);
    const baseUrl = validateBaseUrl(options.url);
    const doFetch = options.fetch ?? globalThis.fetch;
    if (typeof doFetch !== "function") fail("E-CAPABILITY", "No fetch implementation available.");

    const byHash = new Map<string, SealedEntry>();
    for (const q of manifest.queries) byHash.set(q.hash, q);

    const capabilities: Capabilities = Object.freeze({
      serverVersion: "endpoint",
      serverTimeZone: "UTC",
      multiReplica: "unknown" as const,
      headersReadable: true,
      framedResponses: false,
      exceptionTag: false,
      codec: "row_binary" as const,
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
        const q = request.query;
        if ("wireSql" in q) {
          fail("E-CAPABILITY", "Endpoint transport executes SealedCall only, never CompiledQuery SQL (§12.2).");
        }
        const entry = byHash.get(q.hash);
        if (!entry) fail("E-NAME", `Sealed query hash ${q.hash} is not in this manifest.`);

        const params = buildWireParamsForEntry(entry, q);
        const controller = new AbortController();
        const onOuter = () => controller.abort(request.signal?.reason);
        if (request.signal) {
          if (request.signal.aborted) controller.abort(request.signal.reason);
          else request.signal.addEventListener("abort", onOuter, { once: true });
        }
        const timer = options.idleTimeoutMs ? setTimeout(() => controller.abort(new ChdfError("E-STREAM-TRUNCATED", "Sealed request timed out.")), options.idleTimeoutMs) : undefined;

        try {
          let res: Response;
          if (manifest.target === "handlers" || manifest.target === "endpoints") {
            const routeEntry = entry as SealedRouteEntry;
            const headers = await authHeaders(options.auth);
            const pairs: [string, string][] = [["query_id", request.queryId]];
            for (const [k, v] of Object.entries(params)) pairs.push([`param_${k}`, paramText(v)]);
            const basePath = baseUrl.pathname.replace(/\/+$/, "");
            const qs = pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
            const targetUrl = `${baseUrl.protocol}//${baseUrl.host}${basePath}${routeEntry.route}${qs ? `?${qs}` : ""}`;
            res = await doFetch(targetUrl, { method: "POST", headers, redirect: "error", signal: controller.signal });
          } else if (manifest.target === "views") {
            const viewEntry = entry as SealedViewEntry;
            const viewArgs: string[] = [];
            for (const p of entry.parameters) {
              if (!p.required) viewArgs.push(`_chdf_set_${p.name} = {_chdf_set_${p.name}:UInt8}`);
              viewArgs.push(`${p.name} = {${p.name}:${p.type}}`);
            }
            const callExpr = `${quoteIdent(viewEntry.view.database)}.${quoteIdent(viewEntry.view.name)}${viewArgs.length ? `(${viewArgs.join(", ")})` : ""}`;
            const req = await encodeHttpRequest({
              baseUrl,
              sql: `SELECT * FROM ${callExpr} FORMAT RowBinaryWithNamesAndTypes`,
              params,
              settings: { wait_end_of_query: "1" },
              queryId: request.queryId,
              auth: options.auth,
            });
            res = await doFetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: req.redirect, signal: controller.signal });
          } else {
            const directEntry = entry as SealedDirectEntry;
            const settings: Record<string, string> = { wait_end_of_query: "1" };
            for (const [k, v] of directEntry.settings) settings[k] = v;
            const req = await encodeHttpRequest({
              baseUrl,
              sql: `${directEntry.sql} FORMAT RowBinaryWithNamesAndTypes`,
              params,
              settings,
              queryId: request.queryId,
              auth: options.auth,
            });
            res = await doFetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: req.redirect, signal: controller.signal });
          }

          const buf = new Uint8Array(await res.arrayBuffer());
          const excCode = res.headers.get("x-clickhouse-exception-code");
          if (res.status >= 400 || excCode !== null) {
            const text = new TextDecoder().decode(buf);
            const parsed = parseServerError(text);
            const retryable = res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;
            fail("E-SERVER", parsed.message, {
              server: { code: excCode ? Number(excCode) : parsed.code, message: parsed.message, queryId: request.queryId },
              ...(res.status >= 400 ? { httpStatus: res.status } : {}),
              retryable,
            });
          }
          const codec: Codec = "row_binary";
          async function* oneBatch(): AsyncIterable<Uint8Array> { yield buf; }
          return Object.freeze({ codec, batches: oneBatch() });
        } finally {
          if (timer) clearTimeout(timer);
          if (request.signal) request.signal.removeEventListener("abort", onOuter);
        }
      },
    });
  },
);

/** Create a compiler-free client over a verified `SealManifest` (§12.2). */
export const createSealedClient: (manifest: SealManifest, options: SealedClientOptions) => SealedClient = takes(
  "createSealedClient",
  "2 transport url auth fetch idleTimeoutMs",
  (rawManifest: SealManifest, options: SealedClientOptions): SealedClient => {
    const manifest = verifyManifest(rawManifest);
    const transport =
      options.transport ??
      (options.url
        ? createEndpointTransport({
            manifest,
            url: options.url,
            ...(options.auth ? { auth: options.auth } : {}),
            ...(options.fetch ? { fetch: options.fetch } : {}),
            ...(options.idleTimeoutMs ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
          })
        : fail("E-TYPE", "createSealedClient() requires { transport } or { url }."));

    const byAlias = Object.create(null) as Record<string, SealedEntry>;
    const byHash = new Map<string, SealedEntry>();
    for (const entry of manifest.queries) {
      byAlias[entry.alias] = entry;
      byHash.set(entry.hash, entry);
    }
    const queries = Object.freeze(byAlias);

    const resolve = (aliasOrHash: string): SealedEntry => {
      const entry = byHash.get(aliasOrHash) ?? (aliasOrHash in queries ? queries[aliasOrHash] : undefined);
      if (!entry) fail("E-NAME", `Unknown sealed query ${JSON.stringify(aliasOrHash)}.`);
      return entry;
    };

    const call = takes("call", 2, (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>): SealedCall =>
      bindSealedParams(resolve(aliasOrHash), params),
    );

    const execSealed = async (entry: SealedEntry, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Table> => {
      const sealedCall = bindSealedParams(entry, params);
      const queryId = nextQueryId();
      const response = await transport.execute({
        queryId,
        query: sealedCall,
        small: true,
        ...(execOptions?.signal ? { signal: execOptions.signal } : {}),
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.batches) chunks.push(chunk);
      let total = 0;
      for (const c of chunks) total += c.length;
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { bytes.set(c, off); off += c.length; }

      const expectedCols: readonly ResultColumn[] = entry.columns.map((c) => ({
        name: c.name,
        typeText: c.type,
        dtype: parseDtype(c.type),
      }));
      const meta: ResultMeta = Object.freeze({
        queryId,
        planHash: entry.planHash,
        complete: true,
        order: "arbitrary",
        approximate: Object.freeze([]),
        cache: "none",
        advice: Object.freeze([]),
        ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
      });
      const arrow = getArrowCodec();
      return response.codec !== "row_binary" && response.codec !== "json_compact" && arrow
        ? arrow.decode(bytes, meta, expectedCols)
        : decodeRowBinary(bytes, meta, expectedCols);
    };

    const run = takes(
      "run",
      `3 ${EXEC_OPTS}`,
      (aliasOrHash: string, params?: Readonly<Record<string, BindValue>>, execOptions?: ExecOptions): Promise<Table> =>
        execSealed(resolve(aliasOrHash), params, execOptions),
    );

    const optionsQuery = takes(
      "options",
      `4 ${EXEC_OPTS}`,
      (
        aliasOrHash: string,
        param: string,
        params?: Readonly<Record<string, BindValue>>,
        execOptions?: ExecOptions,
      ): Promise<Table> => {
        const entry = resolve(aliasOrHash);
        const p = entry.parameters.find((x) => x.name === param);
        if (!p) fail("E-PARAM", `Sealed query ${JSON.stringify(entry.alias)} has no parameter ${JSON.stringify(param)}.`);
        if (!p.options) {
          fail("E-NAME", `Parameter ${JSON.stringify(param)} on ${JSON.stringify(entry.alias)} has no sealed options query (§12.2).`);
        }
        return execSealed(resolve(p.options), params, execOptions);
      },
    );

    return Object.freeze({ manifest, queries, call, run, options: optionsQuery });
  },
);
