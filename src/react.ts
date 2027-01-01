// Zero-dependency React / TanStack Query v5 / SWR / React 19 `use()` adapters for @chdf/chdf/sealed (ADR 0240).
// Imports zero React runtime code, zero `node:*` built-ins, zero compiler modules, and zero Arrow/Flechette bytes.

import type {
  BindValue,
  ExecOptions,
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
import { isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { fail } from "./errors.ts";
import { takes } from "./takes.ts";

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

function mergeExecOptions(base: ExecOptions | undefined, signal: AbortSignal | undefined): ExecOptions | undefined {
  if (!base && !signal) return undefined;
  if (!signal) return base;
  return base ? { ...base, signal } : { signal };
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
    let generation = 0;

    const start = (): Promise<TTable> => {
      if (inflight) return inflight;
      const myGen = generation;
      inflight = Promise.resolve()
        .then(() => runner.run(qid, frozenParams, execOptions) as Promise<TTable>)
        .then(
          (res) => {
            if (myGen === generation) {
              status = "fulfilled";
              value = res;
            }
            return res;
          },
          (err) => {
            if (myGen === generation) {
              status = "rejected";
              error = err;
            }
            throw err;
          },
        );
      return inflight;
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
        status = "pending";
        value = undefined;
        error = undefined;
        inflight = undefined;
      },
    };
    return Object.freeze(resource);
  },
);
