// Shared zero-dependency HTTP wire resilience helpers (§9.4, decisions 0134 & 0135).
// Imported by both `src/transport.ts` and `src/sealed.ts` with zero compiler, Arrow, or Node imports.

import type { CacheInvalidationFilter, FixedDurationInput, GuardMode, NodePath, QueryBudget, QueryEvent, QuerySummary, RetryOptions, SourceMapEntry } from "../spec/contracts.ts";
import { ChdfError, fail } from "./errors.ts";
import { given } from "./takes.ts";

const QUERY_ID_RE = /^[A-Za-z0-9._-]{1,120}$/;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_PARENT_ID = "0000000000000000";

/** Validate caller-supplied `ExecOptions.queryId` cleanly (L8, leaving room for `-r<n>` retry suffixes). */
export function validateQueryId(raw: unknown, label = "queryId"): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !QUERY_ID_RE.test(raw)) {
    fail("E-TYPE", `${label} must be 1-120 ASCII characters matching [A-Za-z0-9._-].`);
  }
  return raw;
}

/** Validate W3C Trace Context v00 `traceparent` strictly against CR/LF/NUL/malformed tokens (L8). */
export function validateTraceparent(raw: unknown, label = "traceparent"): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") {
    const m = TRACEPARENT_RE.exec(raw);
    if (m && m[1] !== ZERO_TRACE_ID && m[2] !== ZERO_PARENT_ID) return raw;
  }
  fail("E-TYPE", `${label} must be a lowercase W3C traceparent header ("00-<32hex>-<16hex>-<2hex>") with non-zero trace and parent IDs.`);
}

/** Invoke an observability hook while isolating any synchronous observer exceptions. */
export function emitEvent(onEvent: ((event: QueryEvent) => void) | undefined, event: QueryEvent): void {
  if (!onEvent) return;
  try {
    onEvent(Object.freeze(event));
  } catch {
    // Isolate observer exceptions so telemetry hooks never disrupt query execution.
  }
}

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

export interface RequestResultLimits {
  readonly maxResultBytes?: number;
  readonly maxResultRows?: number;
}

const requestLimits = new WeakMap<object, RequestResultLimits>();

export function attachRequestLimits(req: object, limits: RequestResultLimits): void {
  if (limits.maxResultBytes !== undefined || limits.maxResultRows !== undefined) {
    requestLimits.set(req, limits);
  }
}

export function getRequestLimits(req: object): RequestResultLimits | undefined {
  return requestLimits.get(req);
}

export interface TransportRequestObserver {
  readonly onAttempt?: (info: { readonly queryId: string; readonly attempt: number }) => void;
  readonly onRetry?: (info: { readonly queryId: string; readonly attempt: number; readonly delayMs: number; readonly httpStatus?: number; readonly error?: unknown }) => void;
  readonly onHeaders?: (info: { readonly queryId: string; readonly attempt: number; readonly httpStatus: number; readonly summary?: QuerySummary; readonly headersMs?: number; readonly codec?: string }) => void;
  readonly onBodyTiming?: (info: { readonly bodyMs: number }) => void;
}

const requestObservers = new WeakMap<object, TransportRequestObserver>();

export function attachRequestObserver(req: object, observer: TransportRequestObserver): void {
  requestObservers.set(req, observer);
}

export function getRequestObserver(req: object): TransportRequestObserver | undefined {
  return requestObservers.get(req);
}

export function resultBytesBudgetError(received: number, limit: number): ChdfError {
  return new ChdfError("E-BUDGET", `Result size (${received} bytes) exceeds budget.maxResultBytes (${limit} bytes).`, {
    suggestion: "Add filters, select fewer columns, add a limit(), or raise budget.maxResultBytes.",
  });
}

export function failResultBytesBudget(received: number, limit: number): never {
  throw resultBytesBudgetError(received, limit);
}

export function failResultRowsBudget(received: number, limit: number): never {
  fail("E-BUDGET", `Result row count (${received} rows) exceeds budget.maxResultRows (${limit} rows).`, {
    suggestion: "Add filters, add a limit(), or raise budget.maxResultRows.",
  });
}

let latin1Dec: TextDecoder | undefined;
let utf8Dec: TextDecoder | undefined;
export const decodeLatin1 = (bytes: Uint8Array): string => (latin1Dec ??= new TextDecoder("latin1")).decode(bytes);
export const decodeUtf8 = (bytes: Uint8Array): string => (utf8Dec ??= new TextDecoder("utf-8", { fatal: false })).decode(bytes);

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * A fresh ClickHouse `query_id`: `prefix` plus 128 bits of `crypto.getRandomValues` randomness as 32 hex digits
 * (#452). Ids stay unique across processes, tabs and workers, so concurrent instances never collide (server code 216)
 * and abort-driven `KILL QUERY WHERE query_id = …` only ever targets this process's own query. Uses randomness, so
 * (L10) call it only on execution paths that return a `Promise`. `crypto.getRandomValues` needs no secure context.
 */
export function randomQueryId(prefix: string): string {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto;
  if (typeof c?.getRandomValues !== "function") {
    fail("E-CAPABILITY", "crypto.getRandomValues is unavailable, so a unique query_id cannot be generated.", {
      suggestion: "Run on a runtime with Web Crypto (Node 19+, Deno, Bun, Workers, or any modern browser).",
    });
  }
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  let hex = "";
  for (const b of bytes) hex += (b < 16 ? "0" : "") + b.toString(16);
  return `${prefix}-${hex}`;
}

export interface ResolvedRetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly retryOn?: (error: ChdfError, attempt: number) => boolean;
}

export const DEFAULT_RETRY: ResolvedRetryOptions = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 150,
  maxDelayMs: 2_000,
});

export const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);

/** Validate `retry?: boolean | RetryOptions` strictly (decisions 0134, 0174). */
export function validateRetryOptions(raw: unknown): ResolvedRetryOptions {
  if (raw === undefined || raw === true) return DEFAULT_RETRY;
  if (raw === false) return Object.freeze({ maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  const obj = given(raw, "retry", "maxAttempts", "baseDelayMs", "maxDelayMs", "retryOn");
  const maxAttempts = obj["maxAttempts"] === undefined ? DEFAULT_RETRY.maxAttempts : obj["maxAttempts"];
  if (typeof maxAttempts !== "number" || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    fail("E-TYPE", `retry.maxAttempts must be a positive integer, got ${String(maxAttempts)}.`);
  }
  const baseDelayMs = obj["baseDelayMs"] === undefined ? DEFAULT_RETRY.baseDelayMs : obj["baseDelayMs"];
  if (typeof baseDelayMs !== "number" || !Number.isSafeInteger(baseDelayMs) || baseDelayMs < 0) {
    fail("E-TYPE", `retry.baseDelayMs must be a non-negative integer, got ${String(baseDelayMs)}.`);
  }
  const maxDelayMs = obj["maxDelayMs"] === undefined ? DEFAULT_RETRY.maxDelayMs : obj["maxDelayMs"];
  if (typeof maxDelayMs !== "number" || !Number.isSafeInteger(maxDelayMs) || maxDelayMs < 0) {
    fail("E-TYPE", `retry.maxDelayMs must be a non-negative integer, got ${String(maxDelayMs)}.`);
  }
  const retryOn = obj["retryOn"];
  if (retryOn !== undefined && typeof retryOn !== "function") {
    fail("E-TYPE", `retry.retryOn must be a function, got ${typeof retryOn}.`);
  }
  return Object.freeze({
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
    ...(retryOn ? { retryOn: retryOn as (error: ChdfError, attempt: number) => boolean } : {}),
  });
}

/** Merge optional per-query `ExecOptions.retry` over a connection/transport default policy. */
export function resolveRetryOptions(override: boolean | RetryOptions | undefined, fallback: ResolvedRetryOptions): ResolvedRetryOptions {
  if (override === undefined) return fallback;
  return validateRetryOptions(override);
}

/** Determine whether `error` qualifies for another retry after 1-based `attempt`. */
export function shouldRetryError(cfg: ResolvedRetryOptions, error: unknown, attempt: number): boolean {
  if (attempt >= cfg.maxAttempts) return false;
  if (!(error instanceof ChdfError) || !error.retryable) return false;
  if (cfg.retryOn) return Boolean(cfg.retryOn(error, attempt));
  return true;
}

const FIXED_UNIT_NS: Readonly<Record<string, bigint>> = {
  ns: 1n,
  nanosecond: 1n,
  us: 1_000n,
  microsecond: 1_000n,
  ms: 1_000_000n,
  millisecond: 1_000_000n,
  s: 1_000_000_000n,
  second: 1_000_000_000n,
  m: 60_000_000_000n,
  minute: 60_000_000_000n,
  h: 3_600_000_000_000n,
  hour: 3_600_000_000_000n,
  d: 86_400_000_000_000n,
  day: 86_400_000_000_000n,
  w: 604_800_000_000_000n,
  week: 604_800_000_000_000n,
};

/** Parse optional `FixedDurationInput` timeout into positive milliseconds without pulling `src/value.ts`. */
export function parseOptionalTimeoutMs(input: FixedDurationInput | undefined): number | undefined {
  if (input === undefined) return undefined;
  let amount: number;
  let unit: string;
  if (typeof input === "string") {
    const m = /^(\d+)(ns|us|ms|s|m|h|d|w)$/.exec(input);
    if (!m) fail("E-TYPE", `Invalid fixed duration ${JSON.stringify(input)}.`);
    amount = Number(m[1]);
    unit = m[2]!;
  } else if (Array.isArray(input) && input.length === 2 && typeof input[0] === "number" && typeof input[1] === "string") {
    amount = input[0];
    unit = input[1];
  } else {
    fail("E-TYPE", `Invalid fixed duration ${JSON.stringify(input)}.`);
  }
  const scale = FIXED_UNIT_NS[unit];
  if (!scale || !Number.isSafeInteger(amount) || amount <= 0) {
    fail("E-TYPE", `Invalid fixed duration ${JSON.stringify(input)}.`);
  }
  const ns = BigInt(amount) * scale;
  return Math.max(1, Number(ns / 1_000_000n));
}

/** Parse HTTP `Retry-After` header (delta-seconds or HTTP-date), clamped to `[0, maxDelayMs]`. */
export function parseRetryAfterMs(header: string | null, maxDelayMs: number, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const s = header.trim();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return Math.min(maxDelayMs, Math.max(0, Math.round(Number(s) * 1000)));
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) {
    return Math.min(maxDelayMs, Math.max(0, parsed - nowMs));
  }
  return undefined;
}

export const isAbortErr = (err: unknown): boolean =>
  (err instanceof ChdfError && err.code === "E-ABORTED") ||
  (err !== null && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");

export function toAbortError(reason: unknown, fallback = "Query was cancelled."): ChdfError {
  if (reason instanceof ChdfError) return reason;
  const msg = reason instanceof Error && reason.message ? reason.message : fallback;
  return new ChdfError("E-ABORTED", msg, { retryable: false, ...(reason !== undefined ? { cause: reason } : {}) });
}

export function classifyFetchError(
  err: unknown,
  outerSignal?: AbortSignal,
  attemptSignal?: AbortSignal,
  totalSignal?: AbortSignal,
): ChdfError {
  if (err instanceof ChdfError) return err;
  if (outerSignal?.aborted) return toAbortError(outerSignal.reason, "Query was cancelled by AbortSignal.");
  if (totalSignal?.aborted && totalSignal.reason instanceof ChdfError) return totalSignal.reason;
  if (attemptSignal?.aborted && attemptSignal.reason instanceof ChdfError) return attemptSignal.reason;
  if (isAbortErr(err)) return toAbortError(err, "Request was aborted.");
  return new ChdfError("E-NETWORK", `Network request failed: ${err instanceof Error ? err.message : String(err)}`, {
    retryable: true,
    cause: err,
  });
}

export function sleepAbortable(ms: number, signal?: AbortSignal, outerSignal?: AbortSignal): Promise<void> {
  if (outerSignal?.aborted) return Promise.reject(toAbortError(outerSignal.reason, "Query was cancelled by AbortSignal."));
  if (signal?.aborted) return Promise.reject(toAbortError(signal.reason, "Request was aborted."));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        outerSignal?.aborted
          ? toAbortError(outerSignal.reason, "Query was cancelled by AbortSignal.")
          : toAbortError(signal?.reason, "Request was aborted."),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const EXC_OPEN = "\r\n__exception__\r\n";

export interface ServerExceptionInfo {
  readonly code: number;
  readonly message: string;
}

/** Extract ClickHouse numeric code and message from server exception text. */
export function parseServerException(text: string, headerCode?: string | null): ServerExceptionInfo {
  const m = /Code:\s*(\d+)\.\s*(?:DB::Exception:\s*)?([\s\S]*)$/.exec(text);
  const code = headerCode && /^\d+$/.test(headerCode) ? Number(headerCode) : m ? Number(m[1]) : 0;
  const message = (m?.[2] ?? text).trim();
  return { code, message };
}

const EXC_TAIL_BYTES = 131_072;

/**
 * §9.4 Rule 5: Scan bytes for ClickHouse's mid-stream exception block:
 *   `\r\n__exception__\r\n<tag>\r\n<message>\n<length> <tag>\r\n__exception__\r\n`
 * With header tag: matches by tag. Without header tag: matches structurally at end of body with exact length verification.
 */
export function findExceptionBlock(bytes: Uint8Array, tag: string | null): { readonly message: string; readonly lengthOk: boolean } | null {
  if (bytes.length === 0) return null;
  const tail = bytes.byteLength > EXC_TAIL_BYTES ? bytes.subarray(bytes.byteLength - EXC_TAIL_BYTES) : bytes;
  // Scan in 1:1 Latin-1 so offsets and ClickHouse's byte-length trailer match exact byte slices in `tail`,
  // then decode the extracted exception message bytes as UTF-8 so non-ASCII errors never mojibake (M-08).
  const text = decodeLatin1(tail);
  if (tag) {
    const marker = `${EXC_OPEN}${tag}\r\n`;
    const at = text.indexOf(marker);
    if (at < 0) return null;
    const msgStart = at + marker.length;
    const rest = text.slice(msgStart);
    const close = `${tag}${EXC_OPEN}`;
    const m = rest.endsWith(close) ? /^([\s\S]*\n)(\d+) $/.exec(rest.slice(0, -close.length)) : null;
    if (!m) return { message: decodeUtf8(tail.subarray(msgStart)).trim(), lengthOk: false };
    const msgByteLen = m[1]!.length;
    return {
      message: decodeUtf8(tail.subarray(msgStart, msgStart + msgByteLen)),
      lengthOk: Number(m[2]) === msgByteLen,
    };
  }
  if (!text.endsWith(EXC_OPEN)) return null;
  const m = /\r\n__exception__\r\n([A-Za-z0-9]{8,32})\r\n([\s\S]*?\n)(\d+) \1\r\n__exception__\r\n$/.exec(text);
  if (!m) return null;
  const msgByteLen = m[2]!.length;
  if (Number(m[3]) !== msgByteLen) return null;
  const msgStart = m.index + EXC_OPEN.length + m[1]!.length + 2;
  return { message: decodeUtf8(tail.subarray(msgStart, msgStart + msgByteLen)), lengthOk: true };
}

/** Parse optional `X-ClickHouse-Summary` JSON header. */
export function parseSummaryHeader(header: string | null): {
  readonly resultRows?: number;
  readonly writtenRows?: bigint;
  readonly writtenBytes?: bigint;
  readonly summary: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
} | undefined {
  if (!header) return undefined;
  try {
    const parsed = JSON.parse(header) as Record<string, string>;
    if (parsed === null || typeof parsed !== "object") return undefined;
    return {
      ...(parsed["result_rows"] !== undefined ? { resultRows: Number(parsed["result_rows"]) } : {}),
      ...(parsed["written_rows"] !== undefined ? { writtenRows: BigInt(parsed["written_rows"]) } : {}),
      ...(parsed["written_bytes"] !== undefined ? { writtenBytes: BigInt(parsed["written_bytes"]) } : {}),
      summary: Object.freeze({
        ...(parsed["elapsed_ns"] !== undefined ? { elapsedMs: Number(parsed["elapsed_ns"]) / 1e6 } : {}),
        ...(parsed["read_rows"] !== undefined ? { rowsRead: BigInt(parsed["read_rows"]) } : {}),
        ...(parsed["read_bytes"] !== undefined ? { bytesRead: BigInt(parsed["read_bytes"]) } : {}),
      }),
    };
  } catch {
    return undefined;
  }
}

export const serverSuggestion = (code: number, httpStatus?: number, retryable?: boolean): string | undefined => {
  if (httpStatus === 401 || httpStatus === 403 || code === 194 || code === 497) {
    return "Check credentials, auth headers, and ClickHouse user or role permissions.";
  }
  if (code === 164) {
    return "The ClickHouse user is in readonly mode; omit unchangeable settings or grant CHANGEABLE_IN_READONLY.";
  }
  if (code === 241) {
    return "Query exceeded server memory limit; add a filter, reduce cardinality, or raise max_memory_usage.";
  }
  if (retryable) {
    return "Transient server or rate-limit error (retryable); retry with backoff or check server load.";
  }
  return undefined;
};

export interface ServerErrorMapQuery {
  readonly sql: string;
  readonly wireSql?: string;
  readonly map: readonly SourceMapEntry[];
}

export interface ServerErrorMapTarget {
  readonly query: ServerErrorMapQuery;
  readonly executedSql?: string;
}

const backtick = (s: string): string => `\`${s.replace(/`/g, "``")}\``;

const uniqueOffset = (haystack: string, needle: string): number => {
  if (!needle) return -1;
  const at = haystack.indexOf(needle);
  if (at < 0) return -1;
  return haystack.indexOf(needle, at + 1) < 0 ? at : -1;
};

const lineColOffset = (text: string, line1: number, col1: number): number => {
  if (line1 < 1 || col1 < 1) return -1;
  let pos = 0;
  for (let line = 1; line < line1; line++) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return -1;
    pos = nl + 1;
  }
  const offset = pos + col1 - 1;
  return offset >= 0 && offset <= text.length ? offset : -1;
};

export function mapServerErrorLocation(
  message: string,
  query: ServerErrorMapQuery,
  executedSql?: string,
): { readonly verb?: number; readonly path?: NodePath } | undefined {
  const { map, sql } = query;
  if (!map.length || !sql) return undefined;

  const lookupOffset = (offset: number): { readonly verb: number; readonly path: NodePath } | undefined => {
    if (offset < 0 || offset >= sql.length) return undefined;
    let best: SourceMapEntry | undefined;
    let bestLen = Infinity;
    for (let i = 0; i < map.length; i++) {
      const entry = map[i]!;
      const [start, end] = entry.range;
      if (start <= offset && offset < end) {
        const len = end - start;
        if (len < bestLen) {
          best = entry;
          bestLen = len;
        }
      }
    }
    return best ? { verb: best.verb, path: Object.freeze([...best.path]) } : undefined;
  };

  const fullSql = executedSql ?? query.wireSql ?? sql;
  const foundAt = fullSql === sql ? 0 : fullSql.indexOf(sql);
  const shift = foundAt > 0 ? foundAt : 0;

  const positions: number[] = [];
  for (const m of message.matchAll(/\b(?:at\s+)?position\s+(\d+)\b/gi)) {
    const pos1 = Number(m[1]);
    if (Number.isFinite(pos1) && pos1 >= 1) positions.push(pos1 - 1 - shift);
  }
  for (const rel of positions) {
    const clamped = rel === sql.length ? sql.length - 1 : rel;
    const hit = lookupOffset(clamped);
    if (hit) return hit;
  }
  for (const rel of positions) {
    if (rel >= sql.length && rel <= sql.length + 16) {
      const hit = lookupOffset(sql.length - 1);
      if (hit) return hit;
    } else if (rel >= -2 && rel < 0) {
      const hit = lookupOffset(0);
      if (hit) return hit;
    }
  }

  const lineCol = /\bline\s+(\d+)\s*,\s*col(?:umn)?\s+(\d+)\b/i.exec(message);
  if (lineCol) {
    const raw = lineColOffset(fullSql, Number(lineCol[1]), Number(lineCol[2]));
    if (raw >= 0) {
      const rel = raw - shift;
      const clamped = rel === sql.length ? sql.length - 1 : rel;
      const hit = lookupOffset(clamped);
      if (hit) return hit;
    }
  }

  const fnMatch = /Function with name `([^`]+)` does not exist/i.exec(message);
  if (fnMatch) {
    const name = fnMatch[1]!;
    const off = uniqueOffset(sql, `${name}(`) >= 0 ? uniqueOffset(sql, `${name}(`) : uniqueOffset(sql, name);
    const hit = lookupOffset(off);
    if (hit) return hit;
  }

  const identMatch =
    /Unknown (?:expression (?:or function )?)?identifier [`']([^`']+)[`']/i.exec(message) ??
    /Identifier [`']([^`']+)[`'] cannot be resolved/i.exec(message) ??
    /Missing columns:\s*[`']([^`']+)[`']/i.exec(message);
  if (identMatch) {
    const rawIdent = identMatch[1]!;
    const dot = rawIdent.indexOf(".");
    const candidates = dot >= 0
      ? [rawIdent, `${rawIdent.slice(0, dot)}.${backtick(rawIdent.slice(dot + 1))}`, backtick(rawIdent.slice(dot + 1)), rawIdent.slice(dot + 1)]
      : [backtick(rawIdent), rawIdent];
    for (const c of candidates) {
      const off = uniqueOffset(sql, c);
      if (off >= 0) {
        const hit = lookupOffset(off);
        if (hit) return hit;
      }
    }
  }

  const tableMatch = /Table\s+([^\s]+)\s+(?:doesn't|does not)\s+exist/i.exec(message);
  if (tableMatch) {
    const rawTable = tableMatch[1]!.replace(/^['"`]|['"`]$/g, "");
    const dot = rawTable.indexOf(".");
    const candidates = dot >= 0
      ? [`${backtick(rawTable.slice(0, dot))}.${backtick(rawTable.slice(dot + 1))}`, rawTable, backtick(rawTable.slice(dot + 1))]
      : [backtick(rawTable), rawTable];
    for (const c of candidates) {
      const off = uniqueOffset(sql, c);
      if (off >= 0) {
        const hit = lookupOffset(off);
        if (hit) return hit;
      }
    }
  }

  const dbMatch = /Database\s+([^\s]+)\s+(?:doesn't|does not)\s+exist/i.exec(message);
  if (dbMatch) {
    const rawDb = dbMatch[1]!.replace(/^['"`]|['"`]$/g, "");
    for (const c of [backtick(rawDb), rawDb]) {
      const off = uniqueOffset(sql, c);
      if (off >= 0) {
        const hit = lookupOffset(off);
        if (hit) return hit;
      }
    }
  }

  return undefined;
}

export const throwServerError = (
  text: string,
  queryId: string,
  headerCode?: string | null,
  fallback?: string,
  httpStatus?: number,
  mapTarget?: ServerErrorMapTarget,
): never => {
  const exc = parseServerException(text, headerCode);
  const message = exc.message || fallback || text || "ClickHouse server error";
  const retryable = httpStatus !== undefined && RETRYABLE_HTTP_STATUS.has(httpStatus);
  const suggestion = serverSuggestion(exc.code, httpStatus, retryable);
  const loc = mapTarget ? mapServerErrorLocation(message, mapTarget.query, mapTarget.executedSql) : undefined;
  fail("E-SERVER", message, {
    server: { code: exc.code, message, queryId },
    ...(httpStatus !== undefined && httpStatus >= 400 ? { httpStatus } : {}),
    retryable,
    ...(suggestion ? { suggestion } : {}),
    ...(loc?.verb !== undefined ? { verb: loc.verb } : {}),
    ...(loc?.path !== undefined ? { path: loc.path } : {}),
  });
};

/**
 * §9.4 Rule 2: Read one chunk from a ReadableStreamDefaultReader with an idle timeout
 * that resets on every chunk and reacts immediately to AbortController aborts.
 */
export function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  abortController: AbortController,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const sig = abortController.signal;
  if (sig.aborted) return Promise.reject(toAbortError(sig.reason, "Stream read was aborted."));
  const hasTimer = idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      sig.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(toAbortError(sig.reason, "Stream read was aborted."));
    };
    sig.addEventListener("abort", onAbort, { once: true });
    if (hasTimer) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new ChdfError("E-STREAM-TRUNCATED", `Stream stalled for ${idleTimeoutMs}ms without receiving a byte (§9.4 rule 2).`, {
          retryable: true,
        });
        abortController.abort(err);
        reject(err);
      }, idleTimeoutMs);
    }
    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

export type CacheMode = "default" | "bypass" | "refresh" | false;
export type ArrowCompressionMode = "auto" | "zstd" | "lz4" | "none";

/** Validate per-query `ExecOptions.cache` mode cleanly. */
export function validateCacheMode(raw: unknown): CacheMode {
  if (raw === undefined || raw === "default") return "default";
  if (raw === false || raw === "bypass" || raw === "refresh") return raw;
  fail("E-TYPE", `cache must be "default", "bypass", "refresh", or false, got ${JSON.stringify(raw)}.`);
}

/** Validate `arrowCompression` negotiation preference cleanly. */
export function validateArrowCompression(raw: unknown): ArrowCompressionMode {
  if (raw === undefined) return "none";
  if (raw === "auto" || raw === "zstd" || raw === "lz4" || raw === "none") return raw;
  fail("E-TYPE", `arrowCompression must be "auto", "zstd", "lz4", or "none", got ${JSON.stringify(raw)}.`);
}

/** Validate `ConnectOptions.traceparent?: string | (() => string | undefined)` cleanly (L8, L10). */
export function validateTraceparentHook(raw: unknown): string | (() => string | undefined) | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") return validateTraceparent(raw);
  if (typeof raw === "function") return raw as () => string | undefined;
  fail("E-TYPE", `traceparent must be a valid W3C traceparent string or factory function, got ${typeof raw}.`);
}

/** Resolve active request `traceparent` header with per-query override taking precedence over connection hook. */
export function resolveTraceparentValue(
  hook: string | (() => string | undefined) | undefined,
  override: unknown,
): string | undefined {
  if (override !== undefined) return validateTraceparent(override);
  if (hook === undefined) return undefined;
  if (typeof hook === "string") return hook;
  const produced = hook();
  if (produced === undefined) return undefined;
  return validateTraceparent(produced);
}

/** Validate `CacheHandle.invalidate(predicate?)` options strictly (E-TYPE). */
export function validateInvalidationFilter(raw: unknown): CacheInvalidationFilter {
  if (raw === undefined) return {};
  const obj = given(raw, "cache.invalidate", "planHash", "alias");
  const planHash = obj["planHash"];
  if (planHash !== undefined && typeof planHash !== "string") {
    fail("E-TYPE", `cache.invalidate({ planHash }) expects a string, got ${typeof planHash}.`);
  }
  const alias = obj["alias"];
  if (alias !== undefined && typeof alias !== "string") {
    fail("E-TYPE", `cache.invalidate({ alias }) expects a string, got ${typeof alias}.`);
  }
  return {
    ...(planHash !== undefined ? { planHash } : {}),
    ...(alias !== undefined ? { alias } : {}),
  };
}

/** Pure synchronous 64-bit dual-FNV-1a digest for non-cryptographic cache scoping without leaking secrets. */
export function hashStringHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h1 ^= ch >>> 8;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ ((i & 0xff) + 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

export interface CacheEntryTags {
  readonly planHash?: string;
  readonly aliases?: readonly string[];
}

interface BoundedEntry<V> {
  readonly value: V;
  readonly expiresAt: number;
  readonly planHash?: string;
  readonly aliases?: readonly string[];
}

/**
 * Bounded LRU + TTL map accepting explicit `nowMs` from async callers (preserving L10 purity).
 */
export class BoundedLruTtlMap<V> {
  readonly #entries = new Map<string, BoundedEntry<V>>();
  readonly #maxEntries: number;
  readonly #defaultTtlMs: number;

  constructor(maxEntries: number, defaultTtlMs: number) {
    this.#maxEntries = Math.max(0, maxEntries);
    this.#defaultTtlMs = Math.max(0, defaultTtlMs);
  }

  get size(): number {
    return this.#entries.size;
  }

  get(key: string, nowMs: number): V | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (nowMs >= entry.expiresAt) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, nowMs: number, tags?: CacheEntryTags, ttlMs = this.#defaultTtlMs): void {
    if (this.#maxEntries <= 0 || ttlMs <= 0) return;
    if (this.#entries.has(key)) this.#entries.delete(key);
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#entries.delete(oldest.value);
    }
    this.#entries.set(key, {
      value,
      expiresAt: nowMs + ttlMs,
      ...(tags?.planHash !== undefined ? { planHash: tags.planHash } : {}),
      ...(tags?.aliases && tags.aliases.length ? { aliases: tags.aliases } : {}),
    });
  }

  invalidate(predicate: CacheInvalidationFilter = {}): number {
    if (predicate.planHash === undefined && predicate.alias === undefined) {
      const count = this.#entries.size;
      this.#entries.clear();
      return count;
    }
    let removed = 0;
    for (const [k, entry] of [...this.#entries.entries()]) {
      if (predicate.planHash !== undefined && entry.planHash !== predicate.planHash) continue;
      if (predicate.alias !== undefined && (!entry.aliases || !entry.aliases.includes(predicate.alias))) continue;
      this.#entries.delete(k);
      removed++;
    }
    return removed;
  }

  clear(): void {
    this.#entries.clear();
  }
}
