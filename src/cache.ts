// Identity-partitioned in-memory LRU and opt-in OPFS persistent cache (§11.2) plus cost-guard option validation (§11.1).

import type { Auth, CacheInvalidationFilter, CacheKey } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
import { type CacheEntryTags, validateBudget } from "./http-wire.ts";
import { hash128 } from "./plan.ts";
import { ON_DETACH } from "./result.ts";
import { given } from "./takes.ts";

export { validateBudget };

export const DEFAULT_MEMORY_CACHE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_DISCOVERY_ROWS = 10_000_000;
export const DEFAULT_DISCOVERY_TABLES = 20;

const nonNegInt = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fail("E-TYPE", `${what} must be a non-negative integer, got ${String(v)}.`);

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
  if ("user" in auth) return `basic:${auth.user}`;
  if ("headers" in auth) return `headers:${auth.headers.user}`;
  if ("token" in auth) {
    if (typeof auth.token === "string") return `token:${hash128(new TextEncoder().encode(auth.token))}`;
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
  readonly planHash?: string;
  readonly aliases?: readonly string[];
  readonly unsub?: () => void;
}

/** Byte-bounded in-memory LRU cache with deterministic TTL expiration (§11.2, decision 0174). */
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

  get bytes(): number {
    return this.#totalBytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string, nowMs: number, isValid?: (value: V) => boolean): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= nowMs || (isValid && !isValid(entry.value))) {
      entry.unsub?.();
      this.#entries.delete(key);
      this.#totalBytes -= entry.bytes;
      return undefined;
    }
    // Refresh recency (Map preserves insertion order: oldest first, newest last).
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, bytes: number, expiresAt: number, tags?: CacheEntryTags): void {
    const size = Math.max(1, bytes);
    if (this.#maxBytes <= 0 || size > this.#maxBytes) return;
    const prev = this.#entries.get(key);
    if (prev) {
      prev.unsub?.();
      this.#entries.delete(key);
      this.#totalBytes -= prev.bytes;
    }
    while (this.#totalBytes + size > this.#maxBytes) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      const old = this.#entries.get(oldest.value)!;
      old.unsub?.();
      this.#entries.delete(oldest.value);
      this.#totalBytes -= old.bytes;
    }
    let unsub: (() => void) | undefined;
    if (value !== null && typeof value === "object" && ON_DETACH in (value as object)) {
      const target = value as unknown as Record<symbol, (fn: () => void) => () => void>;
      unsub = target[ON_DETACH]!(() => {
        const cur = this.#entries.get(key);
        if (cur && cur.value === value) {
          this.#entries.delete(key);
          this.#totalBytes -= cur.bytes;
        }
      });
    }
    this.#entries.set(key, {
      value,
      bytes: size,
      expiresAt,
      ...(tags?.planHash !== undefined ? { planHash: tags.planHash } : {}),
      ...(tags?.aliases && tags.aliases.length ? { aliases: tags.aliases } : {}),
      ...(unsub ? { unsub } : {}),
    });
    this.#totalBytes += size;
  }

  invalidate(predicate: CacheInvalidationFilter = {}): number {
    if (predicate.planHash === undefined && predicate.alias === undefined) {
      const count = this.#entries.size;
      this.clear();
      return count;
    }
    let removed = 0;
    for (const [k, entry] of [...this.#entries.entries()]) {
      if (predicate.planHash !== undefined && entry.planHash !== predicate.planHash) continue;
      if (predicate.alias !== undefined && (!entry.aliases || !entry.aliases.includes(predicate.alias))) continue;
      entry.unsub?.();
      this.#entries.delete(k);
      this.#totalBytes -= entry.bytes;
      removed++;
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.#entries.values()) entry.unsub?.();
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

/** Module-wide FIFO queue & directory generation fencing shared OPFS `chdf-cache-v1` access across instances (M-05). */
let opfsQueue: Promise<void> = Promise.resolve();
let opfsGeneration = 0;

function enqueueOpfs<T>(fn: () => Promise<T>): Promise<T> {
  const run = opfsQueue.then(fn, fn);
  opfsQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function readOpfsIdentity(dir: OpfsDirectoryHandle): Promise<string | undefined> {
  try {
    const idHandle = await dir.getFileHandle(OPFS_IDENTITY_FILE);
    const file = await idHandle.getFile();
    const raw = (file.text ? await file.text() : utf8Dec.decode(await file.arrayBuffer())).trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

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
 * - Serializes reads, writes, evictions, identity switches, and clears through a shared OPFS queue and fences superseded instances so stale handles never cross-wipe or poison another identity's cache directory (M-05).
 * - Hydrates tracked entry sizes on startup so `maxBytes` eviction holds accurately across reloads (decision 0134).
 * - Self-heals on expired, corrupt, or truncated entries by deleting them atomically on the serialized queue and returning a cache miss.
 */
export class PersistentCache {
  readonly #identityToken: string;
  readonly #maxBytes: number;
  readonly #trackedSizes = new Map<string, number>();
  readonly #entryTags = new Map<string, CacheEntryTags>();
  #trackedTotal = 0;
  #epoch = 0;
  #dirHandle: OpfsDirectoryHandle | undefined;
  #dirGen: number | undefined;
  #initialized = false;
  #superseded = false;

  constructor(identitySeed: string, maxBytes: number = DEFAULT_MEMORY_CACHE_BYTES) {
    this.#identityToken = keyHashHex(identitySeed);
    this.#maxBytes = Math.max(0, maxBytes);
  }

  #fenceSuperseded(): undefined {
    this.#superseded = true;
    this.#dirHandle = undefined;
    this.#dirGen = undefined;
    this.#trackedSizes.clear();
    this.#entryTags.clear();
    this.#trackedTotal = 0;
    return undefined;
  }

  /** Initialize the OPFS cache directory and wipe prior entries if the connection identity changed or is missing (§11.2). */
  async prepare(): Promise<void> {
    const epoch = this.#epoch;
    await enqueueOpfs(async () => {
      if (epoch !== this.#epoch) return;
      await this.#ensureDir(epoch);
    });
  }

  /** Resolve and verify the active OPFS cache directory (caller MUST hold `opfsQueue`). */
  async #ensureDir(epoch: number): Promise<OpfsDirectoryHandle | undefined> {
    if (epoch !== this.#epoch || this.#superseded) return undefined;
    if (this.#dirHandle && this.#dirGen === opfsGeneration) {
      const stored = await readOpfsIdentity(this.#dirHandle);
      if (epoch !== this.#epoch) return undefined;
      if (stored === this.#identityToken) return this.#dirHandle;
      if (stored !== undefined) return this.#fenceSuperseded();
      this.#dirHandle = undefined;
      this.#dirGen = undefined;
    }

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
      const storedIdentity = dir ? await readOpfsIdentity(dir) : undefined;
      if (epoch !== this.#epoch) return undefined;

      if (storedIdentity === this.#identityToken && dir) {
        if (!this.#initialized) {
          await this.#hydrateTracked(dir, epoch);
          if (epoch !== this.#epoch) return undefined;
        }
        this.#dirHandle = dir;
        this.#dirGen = opfsGeneration;
        this.#initialized = true;
        return dir;
      }

      if (storedIdentity !== undefined && storedIdentity !== this.#identityToken && this.#initialized) {
        // Another identity took ownership of the OPFS directory after this instance initialized:
        // fence this stale instance rather than cross-wiping the active identity's cache (M-05).
        return this.#fenceSuperseded();
      }

      // §11.2: fresh identity switch, or missing/corrupt identity.txt — wipe prior entries before serving any reads.
      if (existed) {
        try {
          await root.removeEntry(OPFS_DIR_NAME, { recursive: true });
        } catch {
          // Ignore concurrent removal.
        }
      }
      if (epoch !== this.#epoch) return undefined;
      this.#trackedSizes.clear();
      this.#entryTags.clear();
      this.#trackedTotal = 0;
      dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      const idHandle = await dir.getFileHandle(OPFS_IDENTITY_FILE, { create: true });
      await writeOpfsFile(idHandle, this.#identityToken);
      if (epoch !== this.#epoch) return undefined;
      opfsGeneration++;
      this.#dirHandle = dir;
      this.#dirGen = opfsGeneration;
      this.#initialized = true;
      return dir;
    } catch {
      this.#dirHandle = undefined;
      this.#dirGen = undefined;
      return undefined;
    }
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
    return enqueueOpfs(async () => {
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
          readonly tags?: CacheEntryTags;
        };
        if (header.v !== 1 || header.keyHash !== kHash || typeof header.expiresAt !== "number" || header.expiresAt <= nowMs) {
          await this.#removeQuiet(dir, fileName);
          return undefined;
        }
        if (header.tags && epoch === this.#epoch) this.#entryTags.set(fileName, header.tags);
        const payload = buf.slice(8 + headerLen);
        if (epoch === this.#epoch) this.#touchTracked(fileName, buf.byteLength);
        return { meta: unpackTagged(header.meta) as M, payload };
      } catch {
        return undefined;
      }
    });
  }

  async set<M>(cacheKey: string, meta: M, payload: Uint8Array, expiresAt: number, tags?: CacheEntryTags): Promise<void> {
    if (this.#maxBytes <= 0 || payload.byteLength > this.#maxBytes) return;
    const epoch = this.#epoch;
    await enqueueOpfs(async () => {
      if (epoch !== this.#epoch) return;
      const dir = await this.#ensureDir(epoch);
      if (!dir || epoch !== this.#epoch) return;
      const kHash = keyHashHex(cacheKey);
      const fileName = `e_${kHash}.bin`;
      try {
        const headerBytes = utf8Enc.encode(
          JSON.stringify({
            v: 1,
            keyHash: kHash,
            expiresAt,
            meta: packTagged(meta),
            ...(tags ? { tags } : {}),
          }),
        );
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
          this.#entryTags.delete(oldName);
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
        if (epoch === this.#epoch) {
          this.#touchTracked(fileName, totalLen);
          if (tags) this.#entryTags.set(fileName, tags);
        }
      } catch {
        // Storage quota or permission failures degrade cleanly without breaking queries.
      }
    });
  }

  /** Selectively evict OPFS entries matching `predicate` on the FIFO operation queue. */
  async invalidate(predicate: CacheInvalidationFilter = {}): Promise<void> {
    if (predicate.planHash === undefined && predicate.alias === undefined) {
      await this.clear();
      return;
    }
    const epoch = this.#epoch;
    await enqueueOpfs(async () => {
      if (epoch !== this.#epoch) return;
      const dir = await this.#ensureDir(epoch);
      if (!dir || epoch !== this.#epoch) return;
      try {
        const names: { readonly name: string; readonly handle: unknown }[] = [];
        for await (const [name, handle] of iterOpfsDir(dir)) {
          if (OPFS_ENTRY_RE.test(name)) names.push({ name, handle });
        }
        for (const { name, handle } of names) {
          if (epoch !== this.#epoch) return;
          let tags = this.#entryTags.get(name);
          if (!tags) {
            try {
              const fh =
                handle && typeof (handle as OpfsFileHandle).getFile === "function"
                  ? (handle as OpfsFileHandle)
                  : await dir.getFileHandle(name);
              const buf = new Uint8Array(await (await fh.getFile()).arrayBuffer());
              if (buf.byteLength >= 8) {
                const headerLen = new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(4, false);
                if (headerLen > 0 && 8 + headerLen <= buf.byteLength) {
                  const hdr = JSON.parse(utf8Dec.decode(buf.subarray(8, 8 + headerLen))) as {
                    readonly tags?: CacheEntryTags;
                    readonly meta?: { readonly planHash?: string };
                  };
                  tags = hdr.tags ?? (hdr.meta?.planHash ? { planHash: hdr.meta.planHash } : undefined);
                }
              }
            } catch {
              tags = undefined;
            }
          }
          if (predicate.planHash !== undefined && tags?.planHash !== predicate.planHash) continue;
          if (predicate.alias !== undefined && (!tags?.aliases || !tags.aliases.includes(predicate.alias))) continue;
          await this.#removeQuiet(dir, name);
        }
      } catch {
        // Storage iteration failures degrade cleanly without breaking callers.
      }
    });
  }

  /** Clear all persisted cache entries (§11.2: called on `disconnect()`). */
  async clear(): Promise<void> {
    this.#epoch++;
    this.#dirHandle = undefined;
    this.#dirGen = undefined;
    this.#trackedSizes.clear();
    this.#entryTags.clear();
    this.#trackedTotal = 0;
    const wasSuperseded = this.#superseded;
    await enqueueOpfs(async () => {
      this.#dirHandle = undefined;
      this.#dirGen = undefined;
      this.#trackedSizes.clear();
      this.#entryTags.clear();
      this.#trackedTotal = 0;
      if (wasSuperseded) return;
      const root = await getOpfsRoot();
      if (!root) return;
      try {
        const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: false });
        const stored = await readOpfsIdentity(dir);
        if (stored !== undefined && stored !== this.#identityToken) {
          this.#fenceSuperseded();
          return;
        }
      } catch {
        this.#initialized = false;
        return;
      }
      this.#initialized = false;
      opfsGeneration++;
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
    this.#entryTags.delete(fileName);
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

