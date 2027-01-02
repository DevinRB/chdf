// Zero-dependency React / TanStack Query v5 / SWR / React 19 `use()` adapters for @chdf/chdf/sealed (ADR 0240).
// Imports zero React runtime code, zero `node:*` built-ins, zero compiler modules, and zero Arrow/Flechette bytes.

import type {
  AnalyticalRequest,
  BindValue,
  ExecOptions,
  ModelDescription,
  RequestPolicy,
  SealedClient,
  SealedInfiniteQueryConfig,
  SealedInfiniteQueryOptions,
  SealedOptionalAliases,
  SealedQueriesMap,
  SealedQueryKey,
  SealedQueryOptions,
  SealedQueryOptionsExtras,
  SealedQueryRunner,
  SealedResource,
  SealedResourceStatus,
  SealedTypedInfiniteQueryConfig,
  Table,
} from "../spec/contracts.ts";
import { decodeCursor } from "./cursor.ts";
import { isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { fail } from "./errors.ts";
import { takes } from "./takes.ts";

export type {
  SealedInfiniteQueryConfig,
  SealedInfiniteQueryOptions,
  SealedOptionalAliases,
  SealedQueryKey,
  SealedQueryOptions,
  SealedQueryOptionsExtras,
  SealedQueryRunner,
  SealedResource,
  SealedResourceStatus,
  SealedTypedInfiniteQueryConfig,
};

const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
}

function assertQueryId(id: unknown, caller: string): string {
  if (typeof id !== "string" || !id || /[\0\r\n]/.test(id)) {
    fail("E-TYPE", `${caller} expects a non-empty query alias or SHA-256 hash string.`);
  }
  return id;
}

function assertRunner(client: unknown, caller: string): SealedQueryRunner {
  if (client === null || typeof client !== "object" || typeof (client as SealedQueryRunner).run !== "function") {
    fail("E-TYPE", `${caller} expects a SealedClient (or object with a .run() method).`);
  }
  return client as SealedQueryRunner;
}

function normalizeKeyValue(value: unknown, path: string): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("E-TYPE", `Query key parameter ${path} cannot contain non-finite number ${String(value)}.`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === "bigint") return { $t: "i", v: value.toString() };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) fail("E-TYPE", `Query key parameter ${path} cannot contain an invalid Date.`);
    return { $t: "d", v: value.toISOString() };
  }
  if (isDecimalValue(value)) return { $t: "dec", u: value.unscaled.toString(), s: value.scale };
  if (isInstantValue(value)) {
    return value.tz !== undefined
      ? { $t: "inst", t: value.ticks.toString(), p: value.precision, tz: value.tz }
      : { $t: "inst", t: value.ticks.toString(), p: value.precision };
  }
  if (isDateValue(value)) return { $t: "cd", d: value.days };
  if (Array.isArray(value)) return Object.freeze(value.map((el, i) => normalizeKeyValue(el, `${path}[${i}]`)));
  fail("E-TYPE", `Query key parameter ${path} has unsupported value type.`);
}

function normalizeParamsRecord(params: unknown, caller: string): Readonly<Record<string, unknown>> | undefined {
  if (params === undefined) return undefined;
  if (!isPlainRecord(params)) fail("E-TYPE", `${caller} expects params to be a plain object or undefined.`);
  const keys = Object.keys(params).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `${caller} rejects forbidden param key ${JSON.stringify(k)}.`);
    const v = params[k];
    if (v === undefined) continue;
    Object.defineProperty(out, k, {
      value: normalizeKeyValue(v, JSON.stringify(k)),
      enumerable: true,
      writable: false,
      configurable: false,
    });
    count++;
  }
  return count === 0 ? undefined : Object.freeze(out);
}

function combineSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (a === b) return a;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
    return AbortSignal.any([a, b]);
  }
  const ctrl = new AbortController();
  if (a.aborted) {
    ctrl.abort(a.reason);
    return ctrl.signal;
  }
  if (b.aborted) {
    ctrl.abort(b.reason);
    return ctrl.signal;
  }
  const onA = (): void => {
    b.removeEventListener("abort", onB);
    if (!ctrl.signal.aborted) ctrl.abort(a.reason);
  };
  const onB = (): void => {
    a.removeEventListener("abort", onA);
    if (!ctrl.signal.aborted) ctrl.abort(b.reason);
  };
  a.addEventListener("abort", onA, { once: true });
  b.addEventListener("abort", onB, { once: true });
  return ctrl.signal;
}

function mergeExecOptions(base: ExecOptions | undefined, signal: AbortSignal | undefined): ExecOptions | undefined {
  if (!base && !signal) return undefined;
  if (!signal) return base;
  if (!base) return { signal };
  if (!base.signal) return { ...base, signal };
  return { ...base, signal: combineSignals(base.signal, signal) };
}

function extractExtras(opts: unknown, caller: string): { readonly execOptions?: ExecOptions; readonly passthrough: Record<string, unknown> } {
  if (opts === undefined) return { passthrough: {} };
  if (!isPlainRecord(opts)) fail("E-TYPE", `${caller} expects options to be a plain object.`);
  const passthrough: Record<string, unknown> = {};
  let execOptions: ExecOptions | undefined;
  for (const k of Object.keys(opts)) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `${caller} rejects forbidden option key ${JSON.stringify(k)}.`);
    if (k === "queryKey" || k === "queryFn" || k === "getNextPageParam" || k === "initialPageParam") {
      fail("E-TYPE", `${caller} manages ${JSON.stringify(k)} automatically and does not accept it in options.`);
    }
    const v = opts[k];
    if (k === "execOptions") {
      if (v !== undefined && !isPlainRecord(v)) fail("E-TYPE", `${caller}({ execOptions }) must be a plain object.`);
      execOptions = v as ExecOptions | undefined;
    } else if (v !== undefined) {
      passthrough[k] = v;
    }
  }
  return { ...(execOptions !== undefined ? { execOptions } : {}), passthrough };
}

/**
 * Produce a deterministic, JSON-safe cache key tuple for TanStack Query v5 and SWR (L10, ADR 0240).
 * Normalizes sorted keys, omits `undefined`, and tags `bigint`, `Date`, `DecimalValue`, `InstantValue`, and `DateValue`.
 */
export const sealedQueryKey: <
  TParams extends Readonly<Record<string, BindValue>> = Readonly<Record<string, BindValue>>,
>(
  id: string,
  params?: TParams,
) => SealedQueryKey = /* @__PURE__ */ takes(
  "sealedQueryKey",
  2,
  (id: string, params?: Readonly<Record<string, BindValue>>): SealedQueryKey => {
    const qid = assertQueryId(id, "sealedQueryKey()");
    const norm = normalizeParamsRecord(params, "sealedQueryKey()");
    return norm === undefined
      ? Object.freeze(["chdf", "sealed", qid] as const)
      : Object.freeze(["chdf", "sealed", qid, norm] as const);
  },
);

/**
 * Structural query descriptor compatible with `@tanstack/react-query` v5 `queryOptions()` and SWR (L10, ADR 0240, 0243).
 */
export const sealedQueryOptions: {
  <M extends SealedQueriesMap, K extends SealedOptionalAliases<M>>(
    client: SealedClient<M>,
    id: K,
    params?: M[K]["params"],
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedQueryOptions<Table<M[K]["row"]>>;
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    params: M[K]["params"],
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedQueryOptions<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedQueryOptions<TTable>;
} = /* @__PURE__ */ takes(
  "sealedQueryOptions",
  4,
  <TTable extends Table = Table>(
    client: SealedQueryRunner,
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedQueryOptions<TTable> => {
    const runner = assertRunner(client, "sealedQueryOptions()");
    const qid = assertQueryId(id, "sealedQueryOptions()");
    const queryKey = sealedQueryKey(qid, params);
    const { execOptions, passthrough } = extractExtras(opts, "sealedQueryOptions()");
    const frozenParams = params === undefined ? undefined : Object.freeze({ ...params });
    return Object.freeze({
      ...passthrough,
      queryKey,
      queryFn: (ctx?: { readonly signal?: AbortSignal }): Promise<TTable> =>
        runner.run(qid, frozenParams, mergeExecOptions(execOptions, ctx?.signal)) as Promise<TTable>,
    }) as SealedQueryOptions<TTable>;
  },
) as {
  <M extends SealedQueriesMap, K extends SealedOptionalAliases<M>>(
    client: SealedClient<M>,
    id: K,
    params?: M[K]["params"],
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedQueryOptions<Table<M[K]["row"]>>;
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    params: M[K]["params"],
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedQueryOptions<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedQueryOptions<TTable>;
};

/**
 * Structural infinite/cursor pagination descriptor compatible with `@tanstack/react-query` v5 `infiniteQueryOptions()` (L10, ADR 0240, 0243).
 */
export const sealedInfiniteQueryOptions: {
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    config: SealedTypedInfiniteQueryConfig<M[K]["params"], M[K]["row"]>,
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedInfiniteQueryOptions<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    config: SealedInfiniteQueryConfig,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedInfiniteQueryOptions<TTable>;
} = /* @__PURE__ */ takes(
  "sealedInfiniteQueryOptions",
  4,
  <TTable extends Table = Table>(
    client: SealedQueryRunner,
    id: string,
    config: SealedInfiniteQueryConfig,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedInfiniteQueryOptions<TTable> => {
    const runner = assertRunner(client, "sealedInfiniteQueryOptions()");
    const qid = assertQueryId(id, "sealedInfiniteQueryOptions()");
    if (!isPlainRecord(config)) {
      fail("E-TYPE", "sealedInfiniteQueryOptions() expects a config object with { cursorKeys, mapCursorParams }.");
    }
    const cursorKeys = config["cursorKeys"];
    if (!Array.isArray(cursorKeys) || cursorKeys.length === 0 || cursorKeys.some((k) => typeof k !== "string" || !k)) {
      fail("E-TYPE", "sealedInfiniteQueryOptions() config.cursorKeys must be a non-empty array of column names.");
    }
    const mapCursorParams = config["mapCursorParams"];
    if (typeof mapCursorParams !== "function") {
      fail("E-TYPE", "sealedInfiniteQueryOptions() config.mapCursorParams must be a function.");
    }
    const rawInitial = config["initialPageParam"];
    if (rawInitial !== undefined && rawInitial !== null && typeof rawInitial !== "string") {
      fail("E-TYPE", "sealedInfiniteQueryOptions() config.initialPageParam must be a cursor string or null.");
    }
    const baseParams = config["params"] as Readonly<Record<string, BindValue>> | undefined;
    const norm = normalizeParamsRecord(baseParams, "sealedInfiniteQueryOptions()");
    const queryKey = norm === undefined
      ? Object.freeze(["chdf", "sealed", "infinite", qid] as const)
      : Object.freeze(["chdf", "sealed", "infinite", qid, norm] as const);
    const frozenBase = baseParams === undefined ? undefined : Object.freeze({ ...baseParams });
    const frozenCursorKeys = Object.freeze([...cursorKeys]);
    const initialPageParam: string | null = rawInitial ?? null;
    const { execOptions, passthrough } = extractExtras(opts, "sealedInfiniteQueryOptions()");

    return Object.freeze({
      ...passthrough,
      queryKey,
      initialPageParam,
      queryFn: (ctx?: { readonly pageParam?: string | null; readonly signal?: AbortSignal }): Promise<TTable> => {
        const pageParam = ctx?.pageParam ?? null;
        const cursorParams = (mapCursorParams as (c: string | null) => Readonly<Record<string, BindValue>> | undefined)(pageParam);
        if (cursorParams !== undefined && !isPlainRecord(cursorParams)) {
          fail("E-TYPE", "sealedInfiniteQueryOptions() mapCursorParams() must return a plain object or undefined.");
        }
        const merged =
          frozenBase === undefined
            ? cursorParams
            : cursorParams === undefined
              ? frozenBase
              : { ...frozenBase, ...cursorParams };
        return runner.run(qid, merged, mergeExecOptions(execOptions, ctx?.signal)) as Promise<TTable>;
      },
      getNextPageParam: (lastPage: TTable): string | null => {
        if (lastPage === null || typeof lastPage !== "object" || typeof lastPage.nextCursor !== "function") {
          fail("E-TYPE", "sealedInfiniteQueryOptions() getNextPageParam expects a chdf Table with .nextCursor().");
        }
        return lastPage.nextCursor(frozenCursorKeys);
      },
    }) as SealedInfiniteQueryOptions<TTable>;
  },
) as {
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    config: SealedTypedInfiniteQueryConfig<M[K]["params"], M[K]["row"]>,
    opts?: SealedQueryOptionsExtras<Table<M[K]["row"]>>,
  ): SealedInfiniteQueryOptions<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    config: SealedInfiniteQueryConfig,
    opts?: SealedQueryOptionsExtras<TTable>,
  ): SealedInfiniteQueryOptions<TTable>;
};

/**
 * Create a lazy, L10-pure Suspense / React 19 `use()` resource backed by a `SealedClient` (L10, ADR 0240, 0243).
 * Performs zero I/O at construction time; starts the request lazily on the first `.read()`, `.preload()`, or `.promise` access.
 */
export const createSealedResource: {
  <M extends SealedQueriesMap, K extends SealedOptionalAliases<M>>(
    client: SealedClient<M>,
    id: K,
    params?: M[K]["params"],
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<Table<M[K]["row"]>>;
  <M extends SealedQueriesMap, K extends keyof M & string>(
    client: SealedClient<M>,
    id: K,
    params: M[K]["params"],
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<Table<M[K]["row"]>>;
  <TTable extends Table = Table>(
    client: SealedQueryRunner & { readonly manifest?: never },
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<TTable>;
} = /* @__PURE__ */ takes(
  "createSealedResource",
  4,
  <TTable extends Table = Table>(
    client: SealedQueryRunner,
    id: string,
    params?: Readonly<Record<string, BindValue>>,
    opts?: { readonly execOptions?: ExecOptions },
  ): SealedResource<TTable> => {
    const runner = assertRunner(client, "createSealedResource()");
    const qid = assertQueryId(id, "createSealedResource()");
    const queryKey = sealedQueryKey(qid, params);
    const { execOptions, passthrough } = extractExtras(opts, "createSealedResource()");
    if (Object.keys(passthrough).length > 0) {
      fail("E-TYPE", `createSealedResource() received unexpected option(s): ${Object.keys(passthrough).join(", ")}.`);
    }
    const frozenParams = params === undefined ? undefined : Object.freeze({ ...params });

    let status: SealedResourceStatus = "pending";
    let value: TTable | undefined;
    let error: unknown;
    let inflight: Promise<TTable> | undefined;
    let activeController: AbortController | undefined;
    let generation = 0;

    const start = (): Promise<TTable> => {
      if (inflight) return inflight;
      const myGen = generation;
      const ctrl = new AbortController();
      activeController = ctrl;
      const p = Promise.resolve()
        .then(() => runner.run(qid, frozenParams, mergeExecOptions(execOptions, ctrl.signal)) as Promise<TTable>)
        .then(
          (res) => {
            if (activeController === ctrl) activeController = undefined;
            if (myGen === generation) {
              status = "fulfilled";
              value = res;
            }
            return res;
          },
          (err) => {
            if (activeController === ctrl) activeController = undefined;
            if (myGen === generation) {
              status = "rejected";
              error = err;
            }
            throw err;
          },
        );
      // Prevent fire-and-forget preload()/reset() from triggering unhandledRejection while callers awaiting p or calling read() still see the error.
      p.catch(() => {});
      inflight = p;
      return p;
    };

    const resource: SealedResource<TTable> = {
      queryKey,
      get promise(): Promise<TTable> {
        return start();
      },
      preload(): Promise<TTable> {
        return start();
      },
      read(): TTable {
        if (status === "fulfilled") return value as TTable;
        if (status === "rejected") throw error;
        throw start();
      },
      status(): SealedResourceStatus {
        return status;
      },
      reset(): void {
        generation++;
        const prev = activeController;
        activeController = undefined;
        status = "pending";
        value = undefined;
        error = undefined;
        inflight = undefined;
        if (prev && !prev.signal.aborted) {
          prev.abort(new DOMException("Sealed resource reset.", "AbortError"));
        }
      },
    };
    return Object.freeze(resource);
  },
);

// ---- TanStack DB zero-dependency structural collection descriptors (ADR 0249) ----

/** Structural TanStack DB sync transaction handle passed to `collection.sync(params)`. */
export interface TanStackDbSyncParams<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  readonly begin: () => void;
  readonly write: (message: { readonly type: "insert" | "update" | "delete"; readonly value: TRow }) => void;
  readonly commit: () => void;
  readonly markReady: () => void;
  readonly truncate?: () => void;
  readonly rollback?: () => void;
  readonly abort?: () => void;
  readonly onError?: (error: unknown) => void;
}

/** Structural schema metadata attached to a TanStack DB collection descriptor. */
export interface TanStackDbSchemaMeta {
  readonly source: "sealed" | "semantic";
  readonly name: string;
  readonly primaryKey?: readonly string[];
  readonly columns: readonly {
    readonly name: string;
    readonly type?: string;
    readonly nullable?: boolean;
  }[];
  readonly measures?: readonly {
    readonly name: string;
    readonly kind?: string;
    readonly roleKind?: string;
  }[];
}

/** Incremental cursor pagination metadata attached to a TanStack DB collection descriptor. */
export interface TanStackDbCursorConfig<TTable extends Table = Table> {
  readonly cursorKeys: readonly string[];
  readonly initialPageParam: string | null;
  readonly getNextPageParam: (lastPage: TTable) => string | null;
}

/** Structural collection configuration compatible with TanStack DB (`createCollection(...)`) with zero runtime dependency. */
export interface TanStackDbCollectionOptions<
  TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>,
  TTable extends Table = Table,
> {
  readonly id: string;
  readonly queryKey: readonly unknown[];
  readonly getKey: (item: TRow) => string | number;
  readonly queryFn: (ctx?: { readonly signal?: AbortSignal }) => Promise<readonly TRow[]>;
  readonly sync: (params: TanStackDbSyncParams<TRow>) => () => void;
  readonly cursor?: TanStackDbCursorConfig<TTable>;
  readonly schema: TanStackDbSchemaMeta;
  readonly [extra: string]: unknown;
}

/** Configuration for `sealedCollectionOptions()` (ADR 0249). */
export interface SealedCollectionConfig<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  /** Collection identifier (defaults to `id` / alias). */
  readonly id?: string;
  /** Row key selector or column name(s) producing a stable unique string or number key. */
  readonly getKey?: ((item: TRow) => string | number) | string | readonly string[];
  /** Static bound parameters passed to `client.run()`. */
  readonly params?: Readonly<Record<string, BindValue>>;
  /** Optional incremental cursor pagination keys matching the query's sort order. */
  readonly cursorKeys?: readonly string[];
  /** Map a page cursor (or `null` for the first page) to parameter overrides. */
  readonly mapCursorParams?: (cursor: string | null) => Readonly<Record<string, BindValue>> | undefined;
  /** Initial cursor page token (default `null`). */
  readonly initialPageParam?: string | null;
  /** Optional maximum incremental pages fetched per sync cycle (default `50`). */
  readonly maxPages?: number;
  /** Optional execution options forwarded to `client.run()`. */
  readonly execOptions?: ExecOptions;
  /** Optional error callback invoked if background sync fails. */
  readonly onError?: (error: unknown) => void;
}

/** Structural semantic model or executor accepted by `semanticCollectionOptions()` (zero compiler import). */
export interface SemanticCollectionSource {
  describe?(): ModelDescription;
  request?(req: AnalyticalRequest, policy?: RequestPolicy): { collect(options?: ExecOptions): Promise<Table> };
  execute?(req: AnalyticalRequest, policy?: RequestPolicy, options?: ExecOptions): Promise<Table>;
}

/** Configuration for `semanticCollectionOptions()` (ADR 0249). */
export interface SemanticCollectionConfig<TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> {
  /** Collection identifier (defaults to `request.from`). */
  readonly id?: string;
  /** Validated `AnalyticalRequest` driving the collection sync. */
  readonly request: AnalyticalRequest;
  /** Optional least-authority `RequestPolicy` forwarded to `model.request()`. */
  readonly policy?: RequestPolicy;
  /** Row key selector or column name(s) producing a stable unique string or number key. */
  readonly getKey?: ((item: TRow) => string | number) | string | readonly string[];
  /** Optional incremental cursor pagination keys matching the request's `orderBy`. */
  readonly cursorKeys?: readonly string[];
  /** Optional maximum incremental pages fetched per sync cycle (default `50`). */
  readonly maxPages?: number;
  /** Optional execution options forwarded to `.collect()`. */
  readonly execOptions?: ExecOptions;
  /** Optional error callback invoked if background sync fails. */
  readonly onError?: (error: unknown) => void;
}

function keyScalarToString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") return String(val);
  if (val instanceof Date) return val.toISOString();
  if (isDecimalValue(val) || isInstantValue(val) || isDateValue(val)) return val.toString();
  return JSON.stringify(val);
}

function canonicalCompositeSlot(val: unknown, depth = 0): unknown {
  if (depth > 32) fail("E-TYPE", "Composite row key nesting depth exceeds limit.");
  if (val === undefined) return { $t: "u" };
  if (val === null || typeof val === "boolean" || typeof val === "string") return val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return { $t: "nf", v: String(val) };
    return Object.is(val, -0) ? 0 : val;
  }
  if (typeof val === "bigint") return { $t: "i", v: val.toString() };
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? { $t: "d", v: "Invalid" } : { $t: "d", v: val.toISOString() };
  }
  if (isDecimalValue(val)) return { $t: "dec", u: val.unscaled.toString(), s: val.scale };
  if (isInstantValue(val)) {
    return val.tz !== undefined
      ? { $t: "inst", t: val.ticks.toString(), p: val.precision, tz: val.tz }
      : { $t: "inst", t: val.ticks.toString(), p: val.precision };
  }
  if (isDateValue(val)) return { $t: "cd", d: val.days };
  if (Array.isArray(val)) return val.map((el) => canonicalCompositeSlot(el, depth + 1));
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      sorted[k] = canonicalCompositeSlot(obj[k], depth + 1);
    }
    return { $o: sorted };
  }
  return { $t: typeof val, v: String(val) };
}

function canonicalizeQueryKeyValue(val: unknown, caller: string, depth = 0): unknown {
  if (depth > 32) fail("E-TYPE", `${caller} request exceeds maximum key nesting depth.`);
  if (val === null || typeof val === "boolean" || typeof val === "string") return val;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) fail("E-TYPE", `${caller} request cannot contain non-finite number ${String(val)}.`);
    return Object.is(val, -0) ? 0 : val;
  }
  if (typeof val === "bigint") return Object.freeze({ $t: "i", v: val.toString() });
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) fail("E-TYPE", `${caller} request cannot contain an invalid Date.`);
    return Object.freeze({ $t: "d", v: val.toISOString() });
  }
  if (isDecimalValue(val)) return Object.freeze({ $t: "dec", u: val.unscaled.toString(), s: val.scale });
  if (isInstantValue(val)) {
    return Object.freeze(
      val.tz !== undefined
        ? { $t: "inst", t: val.ticks.toString(), p: val.precision, tz: val.tz }
        : { $t: "inst", t: val.ticks.toString(), p: val.precision },
    );
  }
  if (isDateValue(val)) return Object.freeze({ $t: "cd", d: val.days });
  if (Array.isArray(val)) {
    return Object.freeze(val.map((el) => canonicalizeQueryKeyValue(el, caller, depth + 1)));
  }
  if (isPlainRecord(val)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `${caller} rejects forbidden request key ${JSON.stringify(k)}.`);
      const v = val[k];
      if (v === undefined) continue;
      Object.defineProperty(out, k, {
        value: canonicalizeQueryKeyValue(v, caller, depth + 1),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    return Object.freeze(out);
  }
  fail("E-TYPE", `${caller} request contains unsupported value type in queryKey.`);
}

function resolveGetKey<TRow extends Readonly<Record<string, unknown>>>(
  rawGetKey: ((item: TRow) => string | number) | string | readonly string[] | undefined,
  fallbackCols: readonly string[],
  caller: string,
): { readonly getKey: (item: TRow) => string | number; readonly primaryKey?: readonly string[] } {
  if (typeof rawGetKey === "function") {
    return { getKey: rawGetKey };
  }
  if (typeof rawGetKey === "string") {
    if (!rawGetKey || FORBIDDEN_KEYS.has(rawGetKey)) {
      fail("E-TYPE", `${caller} getKey column name must be a non-empty safe identifier.`);
    }
    return {
      primaryKey: Object.freeze([rawGetKey]),
      getKey: (item: TRow): string | number => {
        const v = item[rawGetKey];
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string") return v;
        return keyScalarToString(v);
      },
    };
  }
  const cols = rawGetKey ?? fallbackCols;
  if (!Array.isArray(cols) || cols.length === 0 || cols.some((c) => typeof c !== "string" || !c || FORBIDDEN_KEYS.has(c))) {
    fail("E-TYPE", `${caller} requires getKey (function, column name, or non-empty column name array).`);
  }
  const frozenCols = Object.freeze([...cols]);
  if (frozenCols.length === 1) {
    const col = frozenCols[0]!;
    return {
      primaryKey: frozenCols,
      getKey: (item: TRow): string | number => {
        const v = item[col];
        if (typeof v === "number" && Number.isFinite(v)) return v;
        if (typeof v === "string") return v;
        return keyScalarToString(v);
      },
    };
  }
  return {
    primaryKey: frozenCols,
    getKey: (item: TRow): string => JSON.stringify(frozenCols.map((c) => canonicalCompositeSlot(item[c]))),
  };
}

function tableToPlainRows<TRow extends Readonly<Record<string, unknown>>>(table: Table): readonly TRow[] {
  if (table === null || typeof table !== "object") {
    fail("E-TYPE", "Expected a chdf Table result.");
  }
  if (typeof table.toObjects === "function") return Object.freeze(table.toObjects()) as readonly TRow[];
  if (typeof table.rows === "function") return Object.freeze([...table.rows()]) as readonly TRow[];
  fail("E-TYPE", "Expected a chdf Table with .toObjects() or .rows().");
}

function buildSyncFn<TRow extends Readonly<Record<string, unknown>>>(
  loadPages: (signal: AbortSignal, emit: (rows: readonly TRow[]) => void) => Promise<void>,
  configOnError?: (error: unknown) => void,
): (params: TanStackDbSyncParams<TRow>) => () => void {
  return (syncParams: TanStackDbSyncParams<TRow>): (() => void) => {
    const controller = new AbortController();
    let disposed = false;
    void (async () => {
      const staged: TRow[] = [];
      let txOpen = false;
      try {
        await loadPages(controller.signal, (rows) => {
          if (disposed || controller.signal.aborted) return;
          for (const row of rows) staged.push(row);
        });
        if (disposed || controller.signal.aborted) return;
        syncParams.begin();
        txOpen = true;
        syncParams.truncate?.();
        for (const row of staged) {
          if (disposed || controller.signal.aborted) break;
          syncParams.write({ type: "insert", value: row });
        }
        if (!disposed && !controller.signal.aborted) {
          syncParams.commit();
          txOpen = false;
          syncParams.markReady();
        } else if (txOpen) {
          txOpen = false;
          if (typeof syncParams.rollback === "function") syncParams.rollback();
          else if (typeof syncParams.abort === "function") syncParams.abort();
        }
      } catch (err) {
        if (txOpen) {
          txOpen = false;
          if (typeof syncParams.rollback === "function") syncParams.rollback();
          else if (typeof syncParams.abort === "function") syncParams.abort();
        }
        if (!disposed && !controller.signal.aborted) {
          syncParams.onError?.(err);
          configOnError?.(err);
          syncParams.markReady();
        }
      }
    })();
    return () => {
      disposed = true;
      controller.abort();
    };
  };
}

function extractCollectionExtras(opts: unknown, caller: string): Record<string, unknown> {
  if (opts === undefined) return {};
  if (!isPlainRecord(opts)) fail("E-TYPE", `${caller} expects extras to be a plain object.`);
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(opts)) {
    if (FORBIDDEN_KEYS.has(k)) fail("E-TYPE", `${caller} rejects forbidden option key ${JSON.stringify(k)}.`);
    if (k === "id" || k === "getKey" || k === "queryKey" || k === "queryFn" || k === "sync" || k === "cursor" || k === "schema") {
      fail("E-TYPE", `${caller} manages ${JSON.stringify(k)} automatically and does not accept it in extras.`);
    }
    const v = opts[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Pure structural TanStack DB collection descriptor backed by a `SealedClient` (L10, ADR 0249).
 * Imports zero React or TanStack DB runtime code and performs zero I/O at construction time.
 */
export const sealedCollectionOptions: <TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
  client: SealedQueryRunner,
  id: string,
  config?: SealedCollectionConfig<TRow>,
  opts?: Readonly<Record<string, unknown>>,
) => TanStackDbCollectionOptions<TRow> = /* @__PURE__ */ takes(
  "sealedCollectionOptions",
  4,
  <TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
    client: SealedQueryRunner,
    id: string,
    config?: SealedCollectionConfig<TRow>,
    opts?: Readonly<Record<string, unknown>>,
  ): TanStackDbCollectionOptions<TRow> => {
    const runner = assertRunner(client, "sealedCollectionOptions()");
    const qid = assertQueryId(id, "sealedCollectionOptions()");
    if (config !== undefined && !isPlainRecord(config)) {
      fail("E-TYPE", "sealedCollectionOptions() config must be a plain object.");
    }
    const cfg = config as SealedCollectionConfig<TRow> | undefined;
    const collectionId = cfg?.id !== undefined ? assertQueryId(cfg.id, "sealedCollectionOptions({ id })") : qid;
    const baseParams = cfg?.params;
    const norm = normalizeParamsRecord(baseParams, "sealedCollectionOptions()");
    const queryKey: readonly unknown[] = norm === undefined
      ? Object.freeze(["chdf", "sealed", "collection", qid] as const)
      : Object.freeze(["chdf", "sealed", "collection", qid, norm] as const);
    const frozenBase = baseParams === undefined ? undefined : Object.freeze({ ...baseParams });
    const execOptions = cfg?.execOptions;
    if (execOptions !== undefined && !isPlainRecord(execOptions)) {
      fail("E-TYPE", "sealedCollectionOptions({ execOptions }) must be a plain object.");
    }
    const maxPages = cfg?.maxPages ?? 50;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
      fail("E-TYPE", "sealedCollectionOptions({ maxPages }) must be a positive integer.");
    }

    const maybeManifest = (runner as { readonly manifest?: { readonly queries?: readonly { readonly alias: string; readonly hash: string; readonly columns: readonly { readonly name: string; readonly type: string }[] }[] } }).manifest;
    const manifestEntry = maybeManifest?.queries?.find((q) => q.alias === qid || q.hash === qid);
    const schemaCols = Object.freeze(
      (manifestEntry?.columns ?? []).map((c) => Object.freeze({ name: c.name, type: c.type })),
    );

    const cursorKeys = cfg?.cursorKeys;
    const mapCursorParams = cfg?.mapCursorParams;
    let cursorCfg: TanStackDbCursorConfig<Table> | undefined;
    if (cursorKeys !== undefined || mapCursorParams !== undefined) {
      if (!Array.isArray(cursorKeys) || cursorKeys.length === 0 || cursorKeys.some((k) => typeof k !== "string" || !k)) {
        fail("E-TYPE", "sealedCollectionOptions({ cursorKeys }) must be a non-empty array of column names.");
      }
      if (typeof mapCursorParams !== "function") {
        fail("E-TYPE", "sealedCollectionOptions({ mapCursorParams }) must be a function when cursorKeys is set.");
      }
      const frozenCursorKeys = Object.freeze([...cursorKeys]);
      const initialPageParam = cfg?.initialPageParam ?? null;
      if (initialPageParam !== null && typeof initialPageParam !== "string") {
        fail("E-TYPE", "sealedCollectionOptions({ initialPageParam }) must be a cursor string or null.");
      }
      cursorCfg = Object.freeze({
        cursorKeys: frozenCursorKeys,
        initialPageParam,
        getNextPageParam: (lastPage: Table): string | null => {
          if (lastPage === null || typeof lastPage !== "object" || typeof lastPage.nextCursor !== "function") {
            fail("E-TYPE", "sealedCollectionOptions() getNextPageParam expects a chdf Table with .nextCursor().");
          }
          return lastPage.nextCursor(frozenCursorKeys);
        },
      });
    }

    const fallbackKeyCols = cursorCfg ? cursorCfg.cursorKeys : schemaCols.length > 0 ? [schemaCols[0]!.name] : ["id"];
    const { getKey, primaryKey } = resolveGetKey<TRow>(cfg?.getKey, fallbackKeyCols, "sealedCollectionOptions()");
    const extras = extractCollectionExtras(opts, "sealedCollectionOptions()");

    const schema: TanStackDbSchemaMeta = Object.freeze({
      source: "sealed" as const,
      name: manifestEntry?.alias ?? qid,
      ...(primaryKey ? { primaryKey } : {}),
      columns: schemaCols,
    });

    const mergeParams = (cursorToken: string | null): Readonly<Record<string, BindValue>> | undefined => {
      if (!mapCursorParams) return frozenBase;
      const pageParams = mapCursorParams(cursorToken);
      if (pageParams !== undefined && !isPlainRecord(pageParams)) {
        fail("E-TYPE", "sealedCollectionOptions() mapCursorParams() must return a plain object or undefined.");
      }
      if (frozenBase === undefined) return pageParams;
      if (pageParams === undefined) return frozenBase;
      return { ...frozenBase, ...pageParams };
    };

    const queryFn = async (ctx?: { readonly signal?: AbortSignal }): Promise<readonly TRow[]> => {
      const table = await runner.run(qid, mergeParams(cursorCfg?.initialPageParam ?? null), mergeExecOptions(execOptions, ctx?.signal));
      return tableToPlainRows<TRow>(table);
    };

    const sync = buildSyncFn<TRow>(async (signal, emit) => {
      let pageToken: string | null = cursorCfg?.initialPageParam ?? null;
      for (let page = 0; page < maxPages; page++) {
        if (signal.aborted) break;
        const table = await runner.run(qid, mergeParams(pageToken), mergeExecOptions(execOptions, signal));
        const rows = tableToPlainRows<TRow>(table);
        emit(rows);
        if (!cursorCfg) break;
        const rowCount = typeof table.numRows === "number" ? table.numRows : rows.length;
        if (rowCount === 0) break;
        const next = cursorCfg.getNextPageParam(table);
        if (!next || next === pageToken) break;
        pageToken = next;
      }
    }, cfg?.onError);

    return Object.freeze({
      ...extras,
      id: collectionId,
      queryKey,
      getKey,
      queryFn,
      sync,
      ...(cursorCfg ? { cursor: cursorCfg } : {}),
      schema,
    }) as TanStackDbCollectionOptions<TRow>;
  },
);

/**
 * Pure structural TanStack DB collection descriptor backed by a `SemanticModel` request (L10, ADR 0249).
 * Imports zero React, TanStack DB, or compiler runtime code and performs zero I/O at construction time.
 */
export const semanticCollectionOptions: <TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
  source: SemanticCollectionSource,
  config: SemanticCollectionConfig<TRow>,
  opts?: Readonly<Record<string, unknown>>,
) => TanStackDbCollectionOptions<TRow> = /* @__PURE__ */ takes(
  "semanticCollectionOptions",
  3,
  <TRow extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>>(
    source: SemanticCollectionSource,
    config: SemanticCollectionConfig<TRow>,
    opts?: Readonly<Record<string, unknown>>,
  ): TanStackDbCollectionOptions<TRow> => {
    if (
      source === null ||
      typeof source !== "object" ||
      (typeof source.request !== "function" && typeof source.execute !== "function")
    ) {
      fail("E-TYPE", "semanticCollectionOptions() expects a SemanticModel (with .request()) or executor (with .execute()).");
    }
    if (!isPlainRecord(config) || !isPlainRecord(config.request)) {
      fail("E-TYPE", "semanticCollectionOptions() expects config with a plain AnalyticalRequest { request: { from, ... } }.");
    }
    const req = config.request;
    const fromName = assertQueryId(req.from, "semanticCollectionOptions({ request.from })");
    const collectionId = config.id !== undefined ? assertQueryId(config.id, "semanticCollectionOptions({ id })") : fromName;
    const execOptions = config.execOptions;
    if (execOptions !== undefined && !isPlainRecord(execOptions)) {
      fail("E-TYPE", "semanticCollectionOptions({ execOptions }) must be a plain object.");
    }
    const maxPages = config.maxPages ?? 50;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
      fail("E-TYPE", "semanticCollectionOptions({ maxPages }) must be a positive integer.");
    }

    const modelDesc = typeof source.describe === "function" ? source.describe() : undefined;
    const tableDesc = modelDesc?.tables.find((tbl) => `${tbl.database}.${tbl.table}` === fromName || tbl.table === fromName);
    const metaByCol = new Map((tableDesc?.columnMeta ?? []).map((cm) => [cm.name, cm]));
    const requestedCols = req.select ?? [...(req.by ?? []), ...(req.measures ?? [])];
    const schemaCols = Object.freeze(
      (requestedCols.length > 0 ? requestedCols : (tableDesc?.columns ?? [])).map((colName) => {
        const cm = metaByCol.get(colName);
        return Object.freeze({
          name: colName,
          ...(cm?.typeText ? { type: cm.typeText } : {}),
          ...(cm?.nullable !== undefined ? { nullable: cm.nullable } : {}),
        });
      }),
    );
    const measureMeta = Object.freeze(
      (tableDesc?.measures ?? []).map((m) =>
        Object.freeze({
          name: m.name,
          ...(m.kind ? { kind: m.kind } : {}),
          ...(m.role?.kind ? { roleKind: m.role.kind } : {}),
        }),
      ),
    );

    const reqSnapshot = canonicalizeQueryKeyValue(req, "semanticCollectionOptions()") as Readonly<Record<string, unknown>>;
    const queryKey: readonly unknown[] = Object.freeze(["chdf", "semantic", "collection", fromName, reqSnapshot] as const);

    const fallbackCols =
      config.cursorKeys ??
      (req.by && req.by.length > 0 ? req.by : schemaCols.length > 0 ? [schemaCols[0]!.name] : ["id"]);
    const { getKey, primaryKey } = resolveGetKey<TRow>(config.getKey, fallbackCols, "semanticCollectionOptions()");
    const extras = extractCollectionExtras(opts, "semanticCollectionOptions()");

    const cursorCfg: TanStackDbCursorConfig<Table> | undefined =
      config.cursorKeys !== undefined && config.cursorKeys.length > 0
        ? Object.freeze({
            cursorKeys: Object.freeze([...config.cursorKeys]),
            initialPageParam: null,
            getNextPageParam: (lastPage: Table): string | null => {
              if (lastPage === null || typeof lastPage !== "object" || typeof lastPage.nextCursor !== "function") {
                fail("E-TYPE", "semanticCollectionOptions() getNextPageParam expects a chdf Table with .nextCursor().");
              }
              return lastPage.nextCursor(config.cursorKeys!);
            },
          })
        : undefined;

    const schema: TanStackDbSchemaMeta = Object.freeze({
      source: "semantic" as const,
      name: tableDesc ? `${tableDesc.database}.${tableDesc.table}` : fromName,
      ...(primaryKey ? { primaryKey } : {}),
      columns: schemaCols,
      ...(measureMeta.length > 0 ? { measures: measureMeta } : {}),
    });

    const runReq = async (pageReq: AnalyticalRequest, signal?: AbortSignal): Promise<Table> => {
      const merged = mergeExecOptions(execOptions, signal);
      if (typeof source.execute === "function") {
        return source.execute(pageReq, config.policy, merged);
      }
      return source.request!(pageReq, config.policy).collect(merged);
    };

    const queryFn = async (ctx?: { readonly signal?: AbortSignal }): Promise<readonly TRow[]> => {
      const table = await runReq(req, ctx?.signal);
      return tableToPlainRows<TRow>(table);
    };

    const canUseKeysetCursor =
      cursorCfg !== undefined &&
      Array.isArray(req.orderBy) &&
      req.orderBy.length > 0 &&
      req.offset === undefined;

    const sync = buildSyncFn<TRow>(async (signal, emit) => {
      let pageReq: AnalyticalRequest = req;
      let lastCursorToken: string | null = null;
      let currentOffset = req.offset ?? 0;
      for (let page = 0; page < maxPages; page++) {
        if (signal.aborted) break;
        const table = await runReq(pageReq, signal);
        const rows = tableToPlainRows<TRow>(table);
        emit(rows);
        if (!cursorCfg) break;
        const rowCount = typeof table.numRows === "number" ? table.numRows : rows.length;
        if (rowCount === 0) break;
        if (req.limit !== undefined && rowCount < req.limit) break;
        if (canUseKeysetCursor && typeof table.nextCursor === "function") {
          const nextToken = cursorCfg.getNextPageParam(table);
          if (!nextToken || nextToken === lastCursorToken) break;
          lastCursorToken = nextToken;
          const decoded = decodeCursor(nextToken) as Readonly<Record<string, BindValue>>;
          const { offset: _dropOffset, ...reqWithoutOffset } = req;
          pageReq = { ...reqWithoutOffset, cursor: decoded };
        } else {
          if (req.limit === undefined) break;
          currentOffset += rowCount;
          const { cursor: _dropCursor, ...reqWithoutCursor } = req;
          pageReq = { ...reqWithoutCursor, offset: currentOffset };
        }
      }
    }, config.onError);

    return Object.freeze({
      ...extras,
      id: collectionId,
      queryKey,
      getKey,
      queryFn,
      sync,
      ...(cursorCfg ? { cursor: cursorCfg } : {}),
      schema,
    }) as TanStackDbCollectionOptions<TRow>;
  },
);

