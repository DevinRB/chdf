// Identity-partitioned in-memory LRU and opt-in OPFS persistent cache (§11.2) plus cost-guard option validation (§11.1).

import type { Auth, CacheKey, GuardMode, QueryBudget } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { hash128 } from "./plan.ts";
import { given } from "./takes.ts";

export const DEFAULT_MEMORY_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_DISCOVERY_ROWS = 10_000_000;
export const DEFAULT_DISCOVERY_TABLES = 20;

const BUDGET_KEYS = [
  "maxScanRows",
  "discoveryRows",
  "discoveryTables",
  "maxScanBytes",
  "maxSeconds",
  "maxResultRows",
  "maxResultBytes",
  "guardMode",
  "onUnknown",
] as const;

const GUARD_MODES: readonly GuardMode[] = ["auto", "preflight", "server"];
const ON_UNKNOWN = ["allow", "confirm", "deny"] as const;

const posInt = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : fail("E-TYPE", `${what} must be a positive integer, got ${String(v)}.`);

const nonNegInt = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail("E-TYPE", `${what} must be a non-negative integer, got ${String(v)}.`);

/** Validate a `QueryBudget` record strictly against spec §11.1 and issue #154. */
export function validateBudget(raw: unknown): QueryBudget {
  const obj = given(raw, "budget", ...BUDGET_KEYS);
  const out: Record<string, unknown> = {};
  if (obj["maxScanRows"] !== undefined) out["maxScanRows"] = posInt(obj["maxScanRows"], "budget.maxScanRows");
  if (obj["discoveryRows"] !== undefined) out["discoveryRows"] = posInt(obj["discoveryRows"], "budget.discoveryRows");
  if (obj["discoveryTables"] !== undefined) out["discoveryTables"] = posInt(obj["discoveryTables"], "budget.discoveryTables");
  if (obj["maxScanBytes"] !== undefined) out["maxScanBytes"] = posInt(obj["maxScanBytes"], "budget.maxScanBytes");
  if (obj["maxSeconds"] !== undefined) {
    const s = obj["maxSeconds"];
    if (typeof s !== "number" || !Number.isFinite(s) || s <= 0) fail("E-TYPE", `budget.maxSeconds must be a positive number, got ${String(s)}.`);
    out["maxSeconds"] = s;
  }
  if (obj["maxResultRows"] !== undefined) out["maxResultRows"] = posInt(obj["maxResultRows"], "budget.maxResultRows");
  if (obj["maxResultBytes"] !== undefined) out["maxResultBytes"] = posInt(obj["maxResultBytes"], "budget.maxResultBytes");
  if (obj["guardMode"] !== undefined) {
    const m = obj["guardMode"] as GuardMode;
    if (!GUARD_MODES.includes(m)) fail("E-TYPE", `budget.guardMode must be ${GUARD_MODES.join(" | ")}, got ${String(m)}.`);
    out["guardMode"] = m;
  }
  if (obj["onUnknown"] !== undefined) {
    const u = obj["onUnknown"] as (typeof ON_UNKNOWN)[number];
    if (!ON_UNKNOWN.includes(u)) fail("E-TYPE", `budget.onUnknown must be ${ON_UNKNOWN.join(" | ")}, got ${String(u)}.`);
    out["onUnknown"] = u;
  }
  return Object.freeze(out) as QueryBudget;
}

/** Validate `connect({ cache })` options strictly (§11.2, decision 0141). */
export function validateCacheOptions(raw: unknown): {
  readonly memoryBytes: number;
  readonly persistent: boolean;
  readonly identity?: string;
} {
  const obj = given(raw, "cache", "memoryBytes", "persistent", "identity");
  const memoryBytes = obj["memoryBytes"] === undefined ? DEFAULT_MEMORY_CACHE_BYTES : nonNegInt(obj["memoryBytes"], "cache.memoryBytes");
  if (obj["persistent"] !== undefined && typeof obj["persistent"] !== "boolean") {
    fail("E-TYPE", `cache.persistent must be a boolean, got ${typeof obj["persistent"]}.`);
  }
  let identity: string | undefined;
  if (obj["identity"] !== undefined) {
    if (typeof obj["identity"] !== "string" || !obj["identity"] || /[\0\r\n]/.test(obj["identity"])) {
      fail("E-TYPE", "cache.identity must be a non-empty single-line string.");
    }
    identity = obj["identity"];
  }
  return { memoryBytes, persistent: obj["persistent"] === true, ...(identity !== undefined ? { identity } : {}) };
}

const tokenIds = new WeakMap<object, string>();
let fallbackTokenSeq = 1;

function ephemeralTokenNonce(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  if (typeof c?.getRandomValues === "function") {
    const buf = new Uint8Array(16);
    c.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${fallbackTokenSeq++}`;
}

/** Derive an identity partition key from connection auth so two identities never share cached entries (§11.2, decision 0141). */
export function identityOfAuth(auth: Auth | undefined, explicit?: string): string {
  if (explicit !== undefined) return explicit;
  if (!auth) return "anonymous";
  if ("basic" in auth) return `basic:${auth.basic.user}`;
  if ("headers" in auth) return `headers:${auth.headers.user}`;
  if ("token" in auth) {
    let id = tokenIds.get(auth.token);
    if (id === undefined) tokenIds.set(auth.token, (id = ephemeralTokenNonce()));
    return `token:${id}`;
  }
  return "anonymous";
}

/** Canonical string serialization of a §11.2 `CacheKey` across all 7 required partition fields. */
export function serializeCacheKey(key: CacheKey, extra = ""): string {
  const sortedSettings = [...key.settings].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const sortedParams = [...key.params].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return JSON.stringify([
    key.planHash,
    sortedParams.map((p) => [p.name, p.type, p.value]),
    key.endpoint,
    key.identity,
    key.catalogVersion,
    sortedSettings,
    key.compilerVersion,
    extra,
  ]);
}

interface CacheEntry<V> {
  readonly value: V;
  readonly bytes: number;
  readonly expiresAt: number;
}

/** Byte-bounded in-memory LRU cache with deterministic TTL expiration (§11.2). */
export class MemoryCache<V> {
  readonly #maxBytes: number;
  readonly #entries = new Map<string, CacheEntry<V>>();
  #totalBytes = 0;

  constructor(maxBytes: number = DEFAULT_MEMORY_CACHE_BYTES) {
    this.#maxBytes = Math.max(0, maxBytes);
  }

  get maxBytes(): number {
    return this.#maxBytes;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string, nowMs: number, isValid?: (value: V) => boolean): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs || (isValid && !isValid(entry.value))) {
      this.#entries.delete(key);
      this.#totalBytes -= entry.bytes;
      return undefined;
    }
    // Refresh recency (Map preserves insertion order: oldest first, newest last).
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes: number, expiresAt: number): void {
    const size = Math.max(1, bytes);
    if (this.#maxBytes <= 0 || size > this.#maxBytes) return;
    const prev = this.#entries.get(key);
    if (prev) {
      this.#entries.delete(key);
      this.#totalBytes -= prev.bytes;
    }
    while (this.#totalBytes + size > this.#maxBytes) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      const old = this.#entries.get(oldest.value)!;
      this.#entries.delete(oldest.value);
      this.#totalBytes -= old.bytes;
    }
    this.#entries.set(key, { value, bytes: size, expiresAt });
    this.#totalBytes += size;
  }

  clear(): void {
    this.#entries.clear();
    this.#totalBytes = 0;
  }
}

// ---------------------------------------------------------------------------
// Opt-in Persistent OPFS Cache (§11.2, #49)
// ---------------------------------------------------------------------------

interface OpfsWritable {
  write(data: Uint8Array | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface OpfsFileHandle {
  readonly kind?: "file";
  readonly name?: string;
  getFile(): Promise<{
    readonly size?: number;
    readonly lastModified?: number;
    readonly arrayBuffer: () => Promise<ArrayBuffer>;
    readonly text?: () => Promise<string>;
  }>;
  createWritable(): Promise<OpfsWritable>;
}

interface OpfsDirectoryHandle {
  getDirectoryHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, options?: { readonly recursive?: boolean }): Promise<void>;
  entries?(): AsyncIterableIterator<[string, unknown]>;
  values?(): AsyncIterableIterator<unknown>;
  [Symbol.asyncIterator]?(): AsyncIterableIterator<[string, unknown]>;
}

async function writeOpfsFile(handle: OpfsFileHandle, data: Uint8Array | string): Promise<void> {
  const writer = await handle.createWritable();
  try {
    await writer.write(data);
    await writer.close();
  } catch (err) {
    try {
      await writer.abort?.(err);
    } catch {
      // Ignore secondary abort failures.
    }
    throw err;
  }
}

async function* iterOpfsDir(dir: OpfsDirectoryHandle): AsyncIterableIterator<readonly [string, unknown]> {
  if (typeof dir.entries === "function") {
    for await (const pair of dir.entries()) yield pair;
    return;
  }
  if (typeof dir[Symbol.asyncIterator] === "function") {
    for await (const pair of dir[Symbol.asyncIterator]!()) yield pair;
    return;
  }
  if (typeof dir.values === "function") {
    for await (const handle of dir.values()) {
      const name = handle && typeof (handle as { name?: unknown }).name === "string" ? (handle as { name: string }).name : undefined;
      if (name !== undefined) yield [name, handle] as const;
    }
  }
}

const OPFS_DIR_NAME = "chdf-cache-v1";
const OPFS_IDENTITY_FILE = "identity.txt";
const OPFS_ENTRY_RE = /^e_[0-9a-f]+\.bin$/;
const OPFS_MAGIC = new Uint8Array([0x43, 0x48, 0x44, 0x46]); // "CHDF"

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

function keyHashHex(text: string): string {
  return hash128(utf8Enc.encode(text));
}

async function getOpfsRoot(): Promise<OpfsDirectoryHandle | undefined> {
  const nav = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsDirectoryHandle> } } }).navigator;
  if (!nav?.storage?.getDirectory) return undefined;
  try {
    return await nav.storage.getDirectory();
  } catch {
    return undefined;
  }
}

function packTagged(v: unknown): unknown {
  if (typeof v === "bigint") return { __chdf_t: "bi", v: v.toString() };
  if (v instanceof Date) return { __chdf_t: "dt", v: v.getTime() };
  if (typeof v === "number") {
    if (Number.isNaN(v)) return { __chdf_t: "f", v: "NaN" };
    if (v === Infinity) return { __chdf_t: "f", v: "Inf" };
    if (v === -Infinity) return { __chdf_t: "f", v: "-Inf" };
    if (Object.is(v, -0)) return { __chdf_t: "f", v: "-0" };
    return v;
  }
  if (Array.isArray(v)) return v.map(packTagged);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val !== undefined) out[k] = packTagged(val);
    }
    return out;
  }
  return v;
}

function unpackTagged(v: unknown): unknown {
  if (Array.isArray(v)) return Object.freeze(v.map(unpackTagged));
  if (v !== null && typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const tag = rec["__chdf_t"];
    if (typeof tag === "string" && Object.keys(rec).length === 2 && "v" in rec) {
      if (tag === "bi" && typeof rec["v"] === "string") return BigInt(rec["v"]);
      if (tag === "dt" && typeof rec["v"] === "number") return new Date(rec["v"]);
      if (tag === "f" && typeof rec["v"] === "string") {
        if (rec["v"] === "NaN") return Number.NaN;
        if (rec["v"] === "Inf") return Number.POSITIVE_INFINITY;
        if (rec["v"] === "-Inf") return Number.NEGATIVE_INFINITY;
        if (rec["v"] === "-0") return -0;
      }
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(rec)) out[k] = unpackTagged(val);
    return Object.freeze(out);
  }
  return v;
}

/** Lossless UTF-8 JSON encoding preserving BigInt, Date, NaN, ±Infinity, and -0 (L5). */
export function encodeTaggedJson(value: unknown): Uint8Array {
  return utf8Enc.encode(JSON.stringify(packTagged(value)));
}

/** Decode bytes produced by `encodeTaggedJson`. */
export function decodeTaggedJson<T>(bytes: Uint8Array): T {
  return unpackTagged(JSON.parse(utf8Dec.decode(bytes))) as T;
}

export interface PersistentHit<M> {
  readonly meta: M;
  readonly payload: Uint8Array;
}

/**
 * Identity-partitioned, opt-in OPFS persistent cache (§11.2, L10, decision 0141).
 *
 * - Never touches `navigator.storage` until `prepare()` / `get()` / `set()` / `clear()` are called.
 * - Stores only a 128-bit identity hash marker; wipes all stored entries whenever identity is changed, missing, or corrupt, or on `clear()` (`disconnect()`).
 * - Serializes writes, evictions, and clears with an `#epoch` counter so an in-flight `set()` can never resurrect files after `clear()`.
 * - Hydrates tracked entry sizes on startup so `maxBytes` eviction holds accurately across reloads (decision 0134).
 * - Self-heals on expired, corrupt, or truncated entries by deleting them and returning a cache miss.
 */
export class PersistentCache {
  readonly #identityToken: string;
  readonly #maxBytes: number;
  readonly #trackedSizes = new Map<string, number>();
  #trackedTotal = 0;
  #epoch = 0;
  #opQueue: Promise<void> = Promise.resolve();
  #dirPromise: Promise<OpfsDirectoryHandle | undefined> | undefined;

  constructor(identitySeed: string, maxBytes: number = DEFAULT_MEMORY_CACHE_BYTES) {
    this.#identityToken = keyHashHex(identitySeed);
    this.#maxBytes = Math.max(0, maxBytes);
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#opQueue.then(fn, fn);
    this.#opQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /** Initialize the OPFS cache directory and wipe prior entries if the connection identity changed or is missing (§11.2). */
  async prepare(): Promise<void> {
    const epoch = this.#epoch;
    await this.#enqueue(async () => {
      if (epoch !== this.#epoch) return;
      await this.#ensureDir(epoch);
    });
  }

  async #ensureDir(epoch: number): Promise<OpfsDirectoryHandle | undefined> {
    if (epoch !== this.#epoch) return undefined;
    if (this.#dirPromise) return this.#dirPromise;
    let p: Promise<OpfsDirectoryHandle | undefined> | undefined;
    p = (async () => {
      const root = await getOpfsRoot();
      if (!root || epoch !== this.#epoch) return undefined;
      try {
        let dir: OpfsDirectoryHandle | undefined;
        let existed = false;
        try {
          dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: false });
          existed = true;
        } catch {
          existed = false;
        }
        let storedIdentity: string | undefined;
        if (dir) {
          try {
            const idHandle = await dir.getFileHandle(OPFS_IDENTITY_FILE);
            const file = await idHandle.getFile();
            storedIdentity = (file.text ? await file.text() : utf8Dec.decode(await file.arrayBuffer())).trim();
          } catch {
            storedIdentity = undefined;
          }
        }
        if (epoch !== this.#epoch) return undefined;
        if (storedIdentity !== this.#identityToken) {
          // §11.2: identity changed, missing, or corrupt — wipe all prior persistent entries before serving any reads.
          if (existed) {
            try {
              await root.removeEntry(OPFS_DIR_NAME, { recursive: true });
            } catch {
              // Ignore concurrent removal.
            }
          }
          if (epoch !== this.#epoch) return undefined;
          this.#trackedSizes.clear();
          this.#trackedTotal = 0;
          dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
          const idHandle = await dir.getFileHandle(OPFS_IDENTITY_FILE, { create: true });
          await writeOpfsFile(idHandle, this.#identityToken);
          if (epoch !== this.#epoch) return undefined;
        } else if (dir) {
          await this.#hydrateTracked(dir, epoch);
          if (epoch !== this.#epoch) return undefined;
        }
        return dir;
      } catch {
        if (this.#dirPromise === p) this.#dirPromise = undefined;
        return undefined;
      }
    })();
    this.#dirPromise = p;
    return p;
  }

  /** Hydrate `#trackedSizes` and `#trackedTotal` from pre-existing OPFS entry files in oldest-first order (decision 0134). */
  async #hydrateTracked(dir: OpfsDirectoryHandle, epoch: number): Promise<void> {
    if (typeof dir.entries !== "function" && typeof dir[Symbol.asyncIterator] !== "function" && typeof dir.values !== "function") {
      return;
    }
    const found: { readonly name: string; readonly size: number; readonly mtime: number }[] = [];
    try {
      for await (const [name, handle] of iterOpfsDir(dir)) {
        if (epoch !== this.#epoch) return;
        if (!OPFS_ENTRY_RE.test(name)) continue;
        try {
          const fileHandle =
            handle && typeof (handle as OpfsFileHandle).getFile === "function"
              ? (handle as OpfsFileHandle)
              : await dir.getFileHandle(name);
          const file = await fileHandle.getFile();
          const size = typeof file.size === "number" ? file.size : (await file.arrayBuffer()).byteLength;
          const mtime = typeof file.lastModified === "number" ? file.lastModified : 0;
          found.push({ name, size, mtime });
        } catch {
          // Skip entries that vanished or cannot be read.
        }
      }
    } catch {
      return;
    }
    if (epoch !== this.#epoch) return;
    found.sort((a, b) => (a.mtime !== b.mtime ? a.mtime - b.mtime : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.#trackedSizes.clear();
    this.#trackedTotal = 0;
    for (const item of found) {
      this.#trackedSizes.set(item.name, item.size);
      this.#trackedTotal += item.size;
    }
    while (this.#trackedTotal > this.#maxBytes) {
      if (epoch !== this.#epoch) return;
      const oldest = this.#trackedSizes.keys().next();
      if (oldest.done) break;
      await this.#removeQuiet(dir, oldest.value);
    }
  }

  async get<M>(cacheKey: string, nowMs: number): Promise<PersistentHit<M> | undefined> {
    const epoch = this.#epoch;
    await this.#opQueue;
    if (epoch !== this.#epoch) return undefined;
    const dir = await this.#ensureDir(epoch);
    if (!dir || epoch !== this.#epoch) return undefined;
    const kHash = keyHashHex(cacheKey);
    const fileName = `e_${kHash}.bin`;
    try {
      const handle = await dir.getFileHandle(fileName);
      const buf = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      if (epoch !== this.#epoch) return undefined;
      if (buf.byteLength < 8) {
        await this.#removeQuiet(dir, fileName);
        return undefined;
      }
      for (let i = 0; i < 4; i++) {
        if (buf[i] !== OPFS_MAGIC[i]) {
          await this.#removeQuiet(dir, fileName);
          return undefined;
        }
      }
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const headerLen = view.getUint32(4, false);
      if (headerLen === 0 || 8 + headerLen > buf.byteLength) {
        await this.#removeQuiet(dir, fileName);
        return undefined;
      }
      const header = JSON.parse(utf8Dec.decode(buf.subarray(8, 8 + headerLen))) as {
        readonly v?: number;
        readonly keyHash?: string;
        readonly expiresAt?: number;
        readonly meta?: M;
      };
      if (header.v !== 1 || header.keyHash !== kHash || typeof header.expiresAt !== "number" || header.expiresAt <= nowMs) {
        await this.#removeQuiet(dir, fileName);
        return undefined;
      }
      const payload = buf.slice(8 + headerLen);
      if (epoch === this.#epoch) this.#touchTracked(fileName, buf.byteLength);
      return { meta: unpackTagged(header.meta) as M, payload };
    } catch {
      return undefined;
    }
  }

  async set<M>(cacheKey: string, meta: M, payload: Uint8Array, expiresAt: number): Promise<void> {
    if (this.#maxBytes <= 0 || payload.byteLength > this.#maxBytes) return;
    const epoch = this.#epoch;
    await this.#enqueue(async () => {
      if (epoch !== this.#epoch) return;
      const dir = await this.#ensureDir(epoch);
      if (!dir || epoch !== this.#epoch) return;
      const kHash = keyHashHex(cacheKey);
      const fileName = `e_${kHash}.bin`;
      try {
        const headerBytes = utf8Enc.encode(JSON.stringify({ v: 1, keyHash: kHash, expiresAt, meta: packTagged(meta) }));
        const totalLen = 8 + headerBytes.byteLength + payload.byteLength;
        if (totalLen > this.#maxBytes) return;

        const prevSize = this.#trackedSizes.get(fileName);
        if (prevSize !== undefined) {
          this.#trackedSizes.delete(fileName);
          this.#trackedTotal -= prevSize;
        }
        while (this.#trackedTotal + totalLen > this.#maxBytes) {
          if (epoch !== this.#epoch) return;
          const oldest = this.#trackedSizes.keys().next();
          if (oldest.done) break;
          const oldName = oldest.value;
          const oldSize = this.#trackedSizes.get(oldName)!;
          this.#trackedSizes.delete(oldName);
          this.#trackedTotal -= oldSize;
          await this.#removeQuiet(dir, oldName);
        }
        if (epoch !== this.#epoch) return;

        const out = new Uint8Array(totalLen);
        out.set(OPFS_MAGIC, 0);
        new DataView(out.buffer).setUint32(4, headerBytes.byteLength, false);
        out.set(headerBytes, 8);
        out.set(payload, 8 + headerBytes.byteLength);

        const handle = await dir.getFileHandle(fileName, { create: true });
        await writeOpfsFile(handle, out);
        if (epoch === this.#epoch) this.#touchTracked(fileName, totalLen);
      } catch {
        // Storage quota or permission failures degrade cleanly without breaking queries.
      }
    });
  }

  /** Clear all persisted cache entries (§11.2: called on `disconnect()`). */
  async clear(): Promise<void> {
    this.#epoch++;
    this.#dirPromise = undefined;
    this.#trackedSizes.clear();
    this.#trackedTotal = 0;
    await this.#enqueue(async () => {
      this.#dirPromise = undefined;
      this.#trackedSizes.clear();
      this.#trackedTotal = 0;
      const root = await getOpfsRoot();
      if (!root) return;
      try {
        await root.removeEntry(OPFS_DIR_NAME, { recursive: true });
      } catch {
        // Directory may not exist yet.
      }
    });
  }

  #touchTracked(fileName: string, size: number): void {
    const prev = this.#trackedSizes.get(fileName);
    if (prev !== undefined) {
      this.#trackedSizes.delete(fileName);
      this.#trackedTotal -= prev;
    }
    this.#trackedSizes.set(fileName, size);
    this.#trackedTotal += size;
  }

  async #removeQuiet(dir: OpfsDirectoryHandle, fileName: string): Promise<void> {
    const prev = this.#trackedSizes.get(fileName);
    if (prev !== undefined) {
      this.#trackedSizes.delete(fileName);
      this.#trackedTotal -= prev;
    }
    try {
      await dir.removeEntry(fileName);
    } catch {
      // Ignore already-deleted entry.
    }
  }
}

