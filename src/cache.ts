// Identity-partitioned in-memory LRU cache (§11.2) and cost-guard option validation (§11.1).

import type { Auth, CacheKey, GuardMode, QueryBudget } from "../spec/contracts.ts";
import { fail } from "./errors.ts";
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

/** Validate `connect({ cache })` options strictly (§11.2). */
export function validateCacheOptions(raw: unknown): { readonly memoryBytes: number; readonly persistent: boolean } {
  const obj = given(raw, "cache", "memoryBytes", "persistent");
  const memoryBytes = obj["memoryBytes"] === undefined ? DEFAULT_MEMORY_CACHE_BYTES : nonNegInt(obj["memoryBytes"], "cache.memoryBytes");
  if (obj["persistent"] !== undefined && typeof obj["persistent"] !== "boolean") {
    fail("E-TYPE", `cache.persistent must be a boolean, got ${typeof obj["persistent"]}.`);
  }
  return { memoryBytes, persistent: obj["persistent"] === true };
}

const tokenIds = new WeakMap<object, number>();
let nextTokenId = 1;

/** Derive an identity partition key from connection auth so two identities never share cached entries (§11.2). */
export function identityOfAuth(auth: Auth | undefined, explicit?: string): string {
  if (explicit !== undefined) return explicit;
  if (!auth) return "anonymous";
  if ("basic" in auth) return `basic:${auth.basic.user}`;
  if ("headers" in auth) return `headers:${auth.headers.user}`;
  if ("token" in auth) {
    let id = tokenIds.get(auth.token);
    if (id === undefined) tokenIds.set(auth.token, (id = nextTokenId++));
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
