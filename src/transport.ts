// Transports, §9.4 7-rule failure detection, and request scheduling (§9.4, §9.6, §9.7).
// Zero Node-only dependencies (works in browsers and Node 22+).

import type {
  Auth,
  Capabilities,
  CatalogSnapshot,
  Codec,
  CompiledQuery,
  FixedDurationInput,
  QueryProgress,
  RetryOptions,
  SealedCall,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../spec/contracts.ts";
import { getArrowCodec } from "./codec.ts";
import { ChdfError, fail } from "./errors.ts";
import {
  classifyFetchError,
  concatBytes,
  decodeLatin1,
  decodeUtf8,
  findExceptionBlock,
  getRequestLimits,
  getRequestObserver,
  isAbortErr,
  mapServerErrorLocation,
  parseOptionalTimeoutMs,
  parseRetryAfterMs,
  parseServerException,
  parseSummaryHeader,
  randomQueryId,
  readChunkWithIdleTimeout,
  resolveRetryOptions,
  resultBytesBudgetError,
  RETRYABLE_HTTP_STATUS,
  sleepAbortable,
  throwServerError as throwServer,
  toAbortError,
  validateArrowCompression,
  validateRetryOptions,
  validateTraceparent,
  type ArrowCompressionMode,
  type ResolvedRetryOptions,
  type ServerErrorMapTarget,
  type ServerExceptionInfo,
  type TransportRequestObserver,
} from "./http-wire.ts";
import { buildCapabilities, buildProbeSql, defaultCapabilities, inspectProbeHeaders } from "./probe.ts";
import { fixedDuration } from "./value.ts";
import { authHeaders, checkExternalBudgets, encodeHttpRequest, fetchWithRedirectBlock, validateBaseUrl, validateDatabaseName, validateExternalCap, validateHeaders, wireParams } from "./wire.ts";

export {
  concatBytes,
  findExceptionBlock,
  mapServerErrorLocation,
  parseOptionalTimeoutMs,
  parseRetryAfterMs,
  parseServerException,
  validateRetryOptions,
  type ResolvedRetryOptions,
  type ServerExceptionInfo,
};

export interface WriterExecRequest {
  readonly queryId: string;
  readonly sql: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly settings?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly headerTimeout?: FixedDurationInput;
  readonly timeout?: FixedDurationInput;
  readonly logComment?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly traceparent?: string;
  readonly planHash?: string;
}

export interface WriterExecResponse {
  readonly queryId: string;
  readonly rowsWritten: bigint;
  readonly bytesWritten: bigint;
  readonly elapsedMs: number;
  readonly httpStatus?: number;
}

export interface WriterInsertRequest {
  readonly queryId: string;
  readonly insertSql: string;
  readonly format: "ArrowStream" | "JSONEachRow";
  readonly body: Uint8Array;
  readonly rowCount: number;
  readonly settings?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly headerTimeout?: FixedDurationInput;
  readonly timeout?: FixedDurationInput;
  readonly logComment?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly traceparent?: string;
}

export interface WriterInsertResponse {
  readonly queryId: string;
  readonly rowsWritten: bigint;
  readonly bytesWritten: bigint;
  readonly elapsedMs: number;
  readonly httpStatus?: number;
}

export interface TransportWriter {
  readonly preferredInsertFormat: "arrow" | "json";
  exec(request: WriterExecRequest): Promise<WriterExecResponse>;
  insert(request: WriterInsertRequest): Promise<WriterInsertResponse>;
}

const directWriters = new WeakMap<object, TransportWriter>();

/** @internal Retrieve the non-retrying HTTP writer registered for a direct transport (ADR 0238). */
export function getDirectWriter(transport: object): TransportWriter | undefined {
  return directWriters.get(transport);
}

/** Strict base64 decode without Node Buffer (throws on malformed characters). */
export function decodeBase64Strict(b64: string): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// ---- Request option validation helpers (decision 0134) ----------------------

const KILL_QUERY_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_SETTING_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Valid ClickHouse HTTP protocol / session query parameters that are not rows in `system.settings`. */
export const HTTP_SESSION_PARAMS: ReadonlySet<string> = new Set([
  "session_id",
  "session_check",
  "session_timeout",
  "quota_key",
  "role",
]);

const RESERVED_SETTINGS = new Set([
  "query",
  "query_id",
  "database",
  "user",
  "password",
  "readonly",
  "framing_output_format",
  "output_format_arrow_compression_method",
  "output_format_arrow_low_cardinality_as_dictionary",
  "http_wait_end_of_query",
  "wait_end_of_query",
]);

/** Validate optional `logComment` attribution string (single-line, no NUL/CRLF). */
export function validateLogComment(raw: unknown, label = "logComment"): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) {
    fail("E-TYPE", `${label} must be a single-line string without CR, LF, or NUL.`);
  }
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : undefined;
}

/** Validate custom ClickHouse `settings` record strictly (L8, L9, decision 0134). */
export function validateUserSettings(raw: unknown, label = "settings"): Readonly<Record<string, string>> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail("E-TYPE", `${label} must be a plain object mapping setting names to string, number, or boolean values.`);
  }
  const out = Object.create(null) as Record<string, string>;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (FORBIDDEN_SETTING_KEYS.has(k) || !SETTING_NAME_RE.test(k) || k.startsWith("param_")) {
      fail("E-TYPE", `Invalid ClickHouse setting name ${JSON.stringify(k)} in ${label}.`);
    }
    if (RESERVED_SETTINGS.has(k)) {
      fail("E-TYPE", `Setting ${JSON.stringify(k)} is managed by chdf and cannot be set in ${label}.`);
    }
    let normalized: string;
    if (typeof v === "boolean") {
      normalized = v ? "1" : "0";
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a finite number.`);
      normalized = String(v);
    } else if (typeof v === "string") {
      if (/[\0\r\n]/.test(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a single-line string without CR, LF, or NUL.`);
      normalized = v;
    } else {
      fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a string, number, or boolean.`);
    }
    if (k === "session_id" || k === "quota_key" || k === "role") {
      if (normalized.trim().length === 0) {
        fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a non-empty string.`);
      }
    } else if (k === "session_check") {
      if (normalized !== "0" && normalized !== "1") {
        fail("E-TYPE", `Setting "session_check" in ${label} must be 0, 1, or a boolean.`);
      }
    } else if (k === "session_timeout") {
      if (!/^\d+$/.test(normalized)) {
        fail("E-TYPE", `Setting "session_timeout" in ${label} must be a non-negative integer.`);
      }
    }
    out[k] = normalized;
  }
  return Object.freeze(out);
}

// ---- §9.4 Failure detection (7 rules) ---------------------------------------

type ParsedFrame =
  | { readonly kind: "bad"; readonly reason: string }
  | { readonly kind: "exception"; readonly message: string }
  | { readonly kind: "progress"; readonly progress?: QueryProgress; readonly resultRows?: number }
  | { readonly kind: "data"; readonly bytes: Uint8Array }
  | { readonly kind: "other"; readonly packet: string };

function parseProgressObject(p: Record<string, string>): { readonly progress: QueryProgress; readonly resultRows: number } {
  const resultRows = p["result_rows"] !== undefined ? Number(p["result_rows"]) : 0;
  return {
    resultRows,
    progress: Object.freeze({
      source: "server" as const,
      elapsedMs: p["elapsed_ns"] ? Number(p["elapsed_ns"]) / 1e6 : 0,
      rowsReceived: resultRows,
      ...(p["read_rows"] !== undefined ? { rowsRead: BigInt(p["read_rows"]) } : {}),
      ...(p["read_bytes"] !== undefined ? { bytesRead: BigInt(p["read_bytes"]) } : {}),
      ...(p["total_rows_to_read"] !== undefined ? { totalRowsToRead: BigInt(p["total_rows_to_read"]) } : {}),
    }),
  };
}

function parseProgressHeader(header: string | null): QueryProgress | undefined {
  if (!header) return undefined;
  try {
    const parsed = JSON.parse(header) as Record<string, string>;
    if (parsed === null || typeof parsed !== "object") return undefined;
    return parseProgressObject(parsed).progress;
  } catch {
    return undefined;
  }
}

function parseFramedLine(line: string): ParsedFrame {
  let pkt: Record<string, unknown>;
  try { pkt = JSON.parse(line) as Record<string, unknown>; } catch { return { kind: "bad", reason: "a framed packet line is not valid JSON" }; }
  if (pkt === null || typeof pkt !== "object" || typeof pkt["packet"] !== "string" || !(pkt["packet"] in pkt)) {
    return { kind: "bad", reason: "a framed line is not a ClickHouse packet" };
  }
  const kind = pkt["packet"] as string;
  if (kind === "exception") return { kind: "exception", message: String(pkt["exception"]) };
  if (kind === "progress") {
    const p = pkt["progress"] as Record<string, string> | undefined;
    if (!p) return { kind: "progress" };
    return { kind: "progress", ...parseProgressObject(p) };
  }
  if (kind === "data" || kind === "totals" || kind === "extremes") {
    const decoded = decodeBase64Strict(pkt["data"] as string);
    if (!decoded) return { kind: "bad", reason: "a framed data packet is not valid base64" };
    return kind === "data" ? { kind: "data", bytes: decoded } : { kind: "other", packet: kind };
  }
  return { kind: "other", packet: kind };
}

/** §9.4 Rule 4: Unframe a `JSONEachPacketBase64` stream into payload bytes, progress packets, or errors. */
export function unframeJsonPackets(bytes: Uint8Array): {
  readonly payload: Uint8Array;
  readonly progress: readonly QueryProgress[];
  readonly finalResultRows: number | null;
  readonly lastPacket: string | null;
  readonly exception: string | null;
  readonly bad: string | null;
} {
  const lines = decodeLatin1(bytes).split("\n");
  let bad: string | null = lines.pop() !== "" ? "the last line of the framed stream has no newline" : null;
  const parts: Uint8Array[] = [];
  const progress: QueryProgress[] = [];
  let exception: string | null = null;
  let lastPacket: string | null = null;
  let finalResultRows: number | null = null;

  for (const line of lines) {
    if (!line) continue;
    const parsed = parseFramedLine(line);
    if (parsed.kind === "bad") { bad ??= parsed.reason; break; }
    lastPacket = parsed.kind === "other" ? parsed.packet : parsed.kind;
    if (parsed.kind === "exception") { exception = parsed.message; break; }
    if (parsed.kind === "progress" && parsed.progress) {
      finalResultRows = parsed.resultRows!;
      progress.push(parsed.progress);
    } else if (parsed.kind === "data") {
      parts.push(parsed.bytes);
    }
  }
  return { payload: concatBytes(parts), progress, finalResultRows, lastPacket, exception, bad };
}

const summaryFromProgress = (p: QueryProgress) =>
  Object.freeze({ elapsedMs: p.elapsedMs, ...(p.rowsRead !== undefined ? { rowsRead: p.rowsRead } : {}), ...(p.bytesRead !== undefined ? { bytesRead: p.bytesRead } : {}) });

/** §9.4 Rule 1 error classification: caller abort -> E-ABORTED, total timeout -> E-NETWORK, server exception -> E-SERVER, else E-STREAM-TRUNCATED. */
function throwReadFailure(
  err: unknown,
  partial: Uint8Array,
  queryId: string,
  tag: string | null,
  framed: boolean,
  outerSignal?: AbortSignal,
  totalSignal?: AbortSignal,
  mapTarget?: ServerErrorMapTarget,
): never {
  if (err instanceof ChdfError) throw err;
  if (outerSignal?.aborted) throw toAbortError(outerSignal.reason, "Query was cancelled by AbortSignal.");
  if (totalSignal?.aborted && totalSignal.reason instanceof ChdfError) throw totalSignal.reason;
  if (framed) {
    const u = unframeJsonPackets(partial);
    if (u.exception !== null) throwServer(u.exception, queryId, undefined, undefined, undefined, mapTarget);
  }
  const block = findExceptionBlock(partial, tag);
  if (block) throwServer(block.message, queryId, undefined, undefined, undefined, mapTarget);
  const text = decodeUtf8(partial);
  if (/Code:\s*\d+\.\s*DB::Exception:/.test(text)) throwServer(text, queryId, undefined, undefined, undefined, mapTarget);
  if (isAbortErr(err)) throw toAbortError(err, "Stream read was aborted.");
  fail("E-STREAM-TRUNCATED", `Response body read failed: ${err instanceof Error ? err.message : String(err)}`, {
    retryable: true,
    cause: err,
  });
}

/**
 * §9.4 Rules 1 & 2: Read a fetch Response body with an idle timeout that starts
 * after headers arrive and resets on every chunk.
 */
async function readBodyWithIdleTimeout(
  response: Response,
  idleTimeoutMs: number,
  queryId: string,
  tag: string | null,
  abortController: AbortController,
  framed = false,
  outerSignal?: AbortSignal,
  totalSignal?: AbortSignal,
  maxBytes?: number,
  mapTarget?: ServerErrorMapTarget,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  let doneRead = false;
  try {
    if (maxBytes !== undefined && !response.headers.get("content-encoding")) {
      const clHdr = response.headers.get("content-length");
      if (clHdr !== null) {
        const cl = Number(clHdr.trim());
        if (Number.isFinite(cl) && cl > maxBytes) {
          const err = resultBytesBudgetError(cl, maxBytes);
          if (!abortController.signal.aborted) abortController.abort(err);
          throw err;
        }
      }
    }
    for (;;) {
      const { done, value } = await readChunkWithIdleTimeout(reader, idleTimeoutMs, abortController);
      if (done) {
        doneRead = true;
        break;
      }
      if (value && value.length) {
        receivedBytes += value.length;
        if (maxBytes !== undefined && receivedBytes > maxBytes) {
          const err = resultBytesBudgetError(receivedBytes, maxBytes);
          if (!abortController.signal.aborted) abortController.abort(err);
          throw err;
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    throwReadFailure(err, concatBytes(chunks), queryId, tag, framed, outerSignal, totalSignal, mapTarget);
  } finally {
    if (!doneRead) {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return concatBytes(chunks);
}

/**
 * Validate a completed HTTP response against §9.4 rules 3, 4, 5, 6 and extract
 * payload bytes, expected row count (rule 7 / rule 4), and progress packets.
 */
export function verifyResponsePayload(input: {
  readonly status: number;
  readonly exceptionCodeHeader: string | null;
  readonly exceptionTagHeader: string | null;
  readonly summaryHeader: string | null;
  readonly body: Uint8Array;
  readonly codec: Codec;
  readonly framed: boolean;
  readonly buffered?: boolean;
  readonly queryId: string;
  readonly mapTarget?: ServerErrorMapTarget;
}): {
  readonly payload: Uint8Array;
  readonly expectedRows: number | null;
  readonly expectedRowsExact: boolean;
  readonly progress: readonly QueryProgress[];
  readonly summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
} {
  // Rule 3: status >= 400 or X-ClickHouse-Exception-Code header on any status (including HTTP 200).
  if (input.status >= 400 || input.exceptionCodeHeader !== null) {
    throwServer(decodeUtf8(input.body), input.queryId, input.exceptionCodeHeader, `HTTP ${input.status}`, input.status, input.mapTarget);
  }

  let payload = input.body;
  let expectedRows: number | null = null;
  let expectedRowsExact = false;
  let progress: readonly QueryProgress[] = [];

  if (input.framed) {
    // Rule 4: Framed tier (JSONEachPacketBase64).
    const unframed = unframeJsonPackets(input.body);
    if (unframed.exception !== null) throwServer(unframed.exception, input.queryId, undefined, undefined, undefined, input.mapTarget);
    if (unframed.bad !== null) fail("E-STREAM-TRUNCATED", `Framed response failed verification: ${unframed.bad}.`, { retryable: true });
    if (unframed.lastPacket !== "progress" || unframed.finalResultRows === null) fail("E-STREAM-TRUNCATED", "Framed stream ended without its terminal progress packet (§9.4 rule 4).", { retryable: true });
    payload = unframed.payload;
    expectedRows = unframed.finalResultRows;
    expectedRowsExact = true;
    progress = unframed.progress;
  } else {
    // Rule 5: Tag block scan (by header tag or structural fallback).
    const block = findExceptionBlock(input.body, input.exceptionTagHeader);
    if (block) throwServer(block.message, input.queryId, undefined, undefined, undefined, input.mapTarget);
  }

  // Rule 6: Format structural check for ArrowStream.
  if (input.codec !== "row_binary" && input.codec !== "json_compact") {
    const bad = getArrowCodec()?.checkFraming(payload);
    if (bad) fail("E-STREAM-TRUNCATED", bad, { retryable: true });
  }

  // Rule 7: Summary header row count (exact only under wait_end_of_query=1 buffering; lower-bound when unbuffered) & stats.
  let summary: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint } | undefined;
  const isBuffered = input.buffered ?? (!input.framed && (input.codec === "row_binary" || input.codec === "json_compact"));
  const hdr = parseSummaryHeader(input.summaryHeader);
  if (hdr) {
    if (!input.framed && hdr.resultRows !== undefined) {
      if (isBuffered) {
        expectedRows = hdr.resultRows;
        expectedRowsExact = true;
      } else if (hdr.resultRows > 0) {
        expectedRows = hdr.resultRows;
        expectedRowsExact = false;
      }
    }
    summary = hdr.summary;
  }
  if (!summary && progress.length) summary = summaryFromProgress(progress[progress.length - 1]!);

  return { payload, expectedRows, expectedRowsExact, progress, ...(summary ? { summary } : {}) };
}

/** Extended response metadata carried alongside TransportResponse when available. */
export interface WireResponseMeta {
  expectedRows: number | null;
  expectedRowsExact?: boolean;
  summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
  httpStatus?: number;
  attempt?: number;
  serverQueryId?: string;
}

export const responseMeta = new WeakMap<TransportResponse, WireResponseMeta>();

/** Unbounded async push-queue for live `TransportResponse.progress` delivery without backpressure stalls. */
function createProgressQueue() {
  const buf: QueryProgress[] = [];
  const waiters: ((res: IteratorResult<QueryProgress>) => void)[] = [];
  let done = false;
  return {
    push(p: QueryProgress): void {
      if (done) return;
      const w = waiters.shift();
      if (w) w({ value: p, done: false });
      else buf.push(p);
    },
    end(): void {
      if (done) return;
      done = true;
      while (waiters.length) waiters.shift()!({ value: undefined as never, done: true });
    },
    iterable: {
      [Symbol.asyncIterator](): AsyncIterableIterator<QueryProgress> {
        return {
          [Symbol.asyncIterator]() { return this; },
          next(): Promise<IteratorResult<QueryProgress>> {
            if (buf.length) return Promise.resolve({ value: buf.shift()!, done: false });
            if (done) return Promise.resolve({ value: undefined as never, done: true });
            return new Promise((resolve) => waiters.push(resolve));
          },
        };
      },
    } as AsyncIterable<QueryProgress>,
  };
}

/** Keep at most the last `maxBytes` bytes for O(1)-memory §9.4 rule 5 exception block scanning on large streams. */
function appendTail(tail: Uint8Array, chunk: Uint8Array, maxBytes = 131_072): Uint8Array {
  if (chunk.length >= maxBytes) return chunk.subarray(chunk.length - maxBytes);
  const total = tail.length + chunk.length;
  if (total <= maxBytes) {
    const out = new Uint8Array(total);
    out.set(tail, 0);
    out.set(chunk, tail.length);
    return out;
  }
  const keep = maxBytes - chunk.length;
  const out = new Uint8Array(maxBytes);
  out.set(tail.subarray(tail.length - keep), 0);
  out.set(chunk, keep);
  return out;
}

// ---- Direct HTTP Transport --------------------------------------------------

export interface DirectTransportOptions {
  readonly url: string;
  readonly auth?: Auth;
  readonly idleTimeout?: FixedDurationInput;
  readonly headerTimeout?: FixedDurationInput;
  readonly timeout?: FixedDurationInput;
  readonly retry?: boolean | RetryOptions;
  readonly headers?: Readonly<Record<string, string>>;
  readonly logComment?: string;
  readonly settings?: Readonly<Record<string, string | number | boolean>>;
  readonly database?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly paramsInBody?: boolean;
  readonly arrowCompression?: ArrowCompressionMode;
  readonly maxExternalBytes?: number;
  readonly maxExternalRows?: number;
}

const nowTimer = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();

const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const KILL_QUERY_TIMEOUT_MS = 5_000;

function parseIdleTimeoutMs(input: FixedDurationInput | undefined): number {
  if (input === undefined) return DEFAULT_IDLE_TIMEOUT_MS;
  const dur = fixedDuration(input);
  return Math.max(1, Number(BigInt(dur.ns) / 1_000_000n));
}

function formatNameForCodec(codec: Codec): string {
  return codec === "row_binary" || codec === "json_compact" ? "RowBinaryWithNamesAndTypes" : "ArrowStream";
}

/** Direct HTTP transport to a ClickHouse server (§9). */
export function createDirectTransport(options: DirectTransportOptions): Transport {
  const baseUrl = validateBaseUrl(options.url);
  if (options.fetch !== undefined && typeof options.fetch !== "function") {
    fail("E-TYPE", "connect({ fetch }) must be a function.");
  }
  if (options.paramsInBody !== undefined && typeof options.paramsInBody !== "boolean") {
    fail("E-TYPE", "connect({ paramsInBody }) must be a boolean.");
  }
  const maxExternalBytes = options.maxExternalBytes === undefined ? undefined : validateExternalCap(options.maxExternalBytes, "connect({ maxExternalBytes })");
  const maxExternalRows = options.maxExternalRows === undefined ? undefined : validateExternalCap(options.maxExternalRows, "connect({ maxExternalRows })");
  const arrowCompression = validateArrowCompression(options.arrowCompression);
  const baseDatabase = options.database !== undefined ? validateDatabaseName(options.database, "connect({ database })") : undefined;
  const paramsInBody = options.paramsInBody === true;
  const idleTimeoutMs = parseIdleTimeoutMs(options.idleTimeout);
  const defaultHeaderTimeoutMs = parseOptionalTimeoutMs(options.headerTimeout);
  const defaultTotalTimeoutMs = parseOptionalTimeoutMs(options.timeout);
  const retryOpts = validateRetryOptions(options.retry);
  const baseHeaders = options.headers !== undefined ? validateHeaders(options.headers, "connect({ headers })") : undefined;
  const baseLogComment = validateLogComment(options.logComment, "connect({ logComment })");
  const baseSettings = options.settings !== undefined ? validateUserSettings(options.settings, "connect({ settings })") : undefined;
  const probeSettingNames = baseSettings ? Object.keys(baseSettings).filter((k) => !HTTP_SESSION_PARAMS.has(k)) : [];
  const probeSessionEntries = baseSettings ? Object.entries(baseSettings).filter(([k]) => HTTP_SESSION_PARAMS.has(k)) : [];
  const probeSessionSettings = probeSessionEntries.length > 0 ? Object.freeze(Object.fromEntries(probeSessionEntries)) : undefined;
  const probeSql = probeSettingNames.length > 0 ? buildProbeSql(probeSettingNames) : buildProbeSql();
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const isTokenAuth = Boolean(options.auth && "token" in options.auth && typeof options.auth.token === "function");
  let probedCaps: Capabilities | undefined;
  const killedIds = new Set<string>();
  const sessionTails = new Map<string, Promise<void>>();
  const acquireSessionLock = async (sessionId: string | undefined, signal?: AbortSignal): Promise<() => void> => {
    if (!sessionId) return () => {};
    if (signal?.aborted) throw toAbortError(signal.reason);
    const prev = sessionTails.get(sessionId);
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    const tail = prev ? prev.then(() => gate, () => gate) : gate;
    sessionTails.set(sessionId, tail);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (sessionTails.get(sessionId) === tail) sessionTails.delete(sessionId);
      resolveGate();
    };
    if (prev) {
      if (signal) {
        try {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(toAbortError(signal.reason));
            signal.addEventListener("abort", onAbort, { once: true });
            prev.then(
              () => {
                signal.removeEventListener("abort", onAbort);
                resolve();
              },
              () => {
                signal.removeEventListener("abort", onAbort);
                resolve();
              },
            );
          });
        } catch (err) {
          release();
          throw err;
        }
      } else {
        await prev.catch(() => {});
      }
    }
    if (signal?.aborted) {
      release();
      throw toAbortError(signal.reason);
    }
    return release;
  };

  const fireKillQuery = (queryId: string, reqHeaders?: Readonly<Record<string, string>>): void => {
    if (!KILL_QUERY_ID_RE.test(queryId) || killedIds.has(queryId)) return;
    killedIds.add(queryId);
    if (killedIds.size > 256) {
      const oldest = killedIds.values().next().value;
      if (oldest !== undefined) killedIds.delete(oldest);
    }
    const killCtrl = new AbortController();
    const timer = setTimeout(() => killCtrl.abort(), KILL_QUERY_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    const killHeaders = reqHeaders ?? baseHeaders;
    void (async () => {
      try {
        const req = await encodeHttpRequest({
          baseUrl,
          sql: "KILL QUERY WHERE query_id = {qid:String} ASYNC",
          params: { qid: queryId },
          auth: options.auth,
          ...(killHeaders ? { headers: killHeaders } : {}),
        });
        const res = await fetchWithRedirectBlock(doFetch, req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          signal: killCtrl.signal,
        });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Best-effort cancellation: swallow errors if query finished or KILL QUERY is not permitted.
      } finally {
        clearTimeout(timer);
      }
    })();
  };

  interface FetchAttemptResult {
    readonly res: Response;
    readonly controller: AbortController;
    readonly totalSignal: AbortSignal;
    readonly attemptQueryId: string;
    readonly attemptNumber: number;
    readonly headersMs: number;
    readonly markCompleted: () => void;
    readonly cleanup: () => void;
  }

  async function fetchWithRetry<T = FetchAttemptResult>(cfg: {
    readonly buildRequest: (attemptQueryId: string, forceRefresh: boolean) => Promise<ReturnType<typeof encodeHttpRequest> extends Promise<infer R> ? R : never>;
    readonly baseQueryId: string;
    readonly outerSignal?: AbortSignal;
    readonly headerTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly allowKillQuery: boolean;
    readonly headers?: Readonly<Record<string, string>>;
    readonly observer?: TransportRequestObserver;
    readonly retryPolicy?: ResolvedRetryOptions;
    readonly retryMidBody?: boolean;
    readonly afterHeaders?: (attempt: FetchAttemptResult) => Promise<T>;
  }): Promise<T> {
    const policy = cfg.retryPolicy ?? retryOpts;
    const totalController = new AbortController();
    const onOuterAbort = () => totalController.abort(cfg.outerSignal?.reason);
    if (cfg.outerSignal) {
      if (cfg.outerSignal.aborted) {
        totalController.abort(cfg.outerSignal.reason);
      } else {
        cfg.outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }
    }
    const totalTimer =
      cfg.totalTimeoutMs !== undefined
        ? setTimeout(() => {
            totalController.abort(
              new ChdfError("E-NETWORK", `Request exceeded total timeout of ${cfg.totalTimeoutMs}ms.`, { retryable: true }),
            );
          }, cfg.totalTimeoutMs)
        : undefined;

    const cleanupTotal = () => {
      if (totalTimer !== undefined) clearTimeout(totalTimer);
      if (cfg.outerSignal) cfg.outerSignal.removeEventListener("abort", onOuterAbort);
    };

    let transientAttempt = 0;
    let reqIndex = 0;
    let tokenRefreshed = false;
    let nextForceRefresh = false;

    try {
      for (;;) {
        if (cfg.outerSignal?.aborted) {
          throw toAbortError(cfg.outerSignal.reason, "Query was cancelled by AbortSignal.");
        }
        if (totalController.signal.aborted) {
          throw classifyFetchError(totalController.signal.reason, cfg.outerSignal, undefined, totalController.signal);
        }

        const attemptNumber = reqIndex + 1;
        const attemptQueryId = reqIndex === 0 ? cfg.baseQueryId : `${cfg.baseQueryId}-r${reqIndex}`;
        const forceRefresh = nextForceRefresh;
        nextForceRefresh = false;
        const req = await cfg.buildRequest(attemptQueryId, forceRefresh);
        cfg.observer?.onAttempt?.({ queryId: attemptQueryId, attempt: attemptNumber });
        const attemptStart = nowTimer();

        const attemptController = new AbortController();
        const onTotalAbort = () => attemptController.abort(totalController.signal.reason);
        if (totalController.signal.aborted) attemptController.abort(totalController.signal.reason);
        else totalController.signal.addEventListener("abort", onTotalAbort, { once: true });

        let inFlightOnServer = false;
        const onAttemptAbort = () => {
          if (cfg.allowKillQuery && inFlightOnServer && probedCaps?.cancel === "kill-query") {
            inFlightOnServer = false;
            fireKillQuery(attemptQueryId, cfg.headers);
          }
        };
        attemptController.signal.addEventListener("abort", onAttemptAbort, { once: true });

        const cleanupAttempt = () => {
          totalController.signal.removeEventListener("abort", onTotalAbort);
          attemptController.signal.removeEventListener("abort", onAttemptAbort);
        };

        const headerTimer =
          cfg.headerTimeoutMs !== undefined
            ? setTimeout(() => {
                attemptController.abort(
                  new ChdfError("E-NETWORK", `Timed out waiting ${cfg.headerTimeoutMs}ms for response headers.`, { retryable: true }),
                );
              }, cfg.headerTimeoutMs)
            : undefined;

        let res: Response;
        try {
          inFlightOnServer = true;
          res = await fetchWithRedirectBlock(doFetch, req.url, {
            method: req.method,
            headers: req.headers,
            body: req.body,
            signal: attemptController.signal,
          });
        } catch (err) {
          if (headerTimer !== undefined) clearTimeout(headerTimer);
          const wasAborted = attemptController.signal.aborted;
          inFlightOnServer = false;
          cleanupAttempt();
          const classified = classifyFetchError(err, cfg.outerSignal, attemptController.signal, totalController.signal);
          const canRetry =
            classified.retryable === true &&
            classified.code !== "E-ABORTED" &&
            !cfg.outerSignal?.aborted &&
            !totalController.signal.aborted &&
            transientAttempt + 1 < policy.maxAttempts &&
            (!policy.retryOn || policy.retryOn(classified, attemptNumber));
          if (!canRetry) {
            if (!wasAborted && cfg.outerSignal?.aborted) {
              throw toAbortError(cfg.outerSignal.reason, "Query was cancelled by AbortSignal.");
            }
            throw classified;
          }
          const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** transientAttempt);
          const delay = exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
          cfg.observer?.onRetry?.({ queryId: attemptQueryId, attempt: attemptNumber, delayMs: delay, error: classified });
          await sleepAbortable(delay, totalController.signal, cfg.outerSignal);
          transientAttempt++;
          reqIndex++;
          continue;
        }
        if (headerTimer !== undefined) clearTimeout(headerTimer);
        const headersMs = Math.max(0, Math.round(nowTimer() - attemptStart));

        if (
          res.status === 401 &&
          isTokenAuth &&
          !tokenRefreshed &&
          !cfg.outerSignal?.aborted &&
          !totalController.signal.aborted
        ) {
          inFlightOnServer = false;
          tokenRefreshed = true;
          nextForceRefresh = true;
          try { await res.body?.cancel(); } catch { /* ignore */ }
          cleanupAttempt();
          cfg.observer?.onRetry?.({ queryId: attemptQueryId, attempt: attemptNumber, delayMs: 0, httpStatus: 401 });
          reqIndex++;
          continue;
        }

        if (RETRYABLE_HTTP_STATUS.has(res.status) && !cfg.outerSignal?.aborted && !totalController.signal.aborted && transientAttempt + 1 < policy.maxAttempts) {
          const statusErr = new ChdfError("E-SERVER", `ClickHouse HTTP ${res.status}.`, { retryable: true, httpStatus: res.status });
          if (!policy.retryOn || policy.retryOn(statusErr, attemptNumber)) {
            inFlightOnServer = false;
            const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), policy.maxDelayMs);
            try { await res.body?.cancel(); } catch { /* ignore */ }
            cleanupAttempt();
            const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** transientAttempt);
            const delay = retryAfterMs !== undefined ? retryAfterMs : exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
            cfg.observer?.onRetry?.({ queryId: attemptQueryId, attempt: attemptNumber, delayMs: delay, httpStatus: res.status, error: statusErr });
            await sleepAbortable(delay, totalController.signal, cfg.outerSignal);
            transientAttempt++;
            reqIndex++;
            continue;
          }
        }

        const attemptObj: FetchAttemptResult = {
          res,
          controller: attemptController,
          totalSignal: totalController.signal,
          attemptQueryId,
          attemptNumber,
          headersMs,
          markCompleted: () => {
            inFlightOnServer = false;
          },
          cleanup: () => {
            inFlightOnServer = false;
            cleanupAttempt();
            cleanupTotal();
          },
        };

        if (!cfg.afterHeaders) {
          return attemptObj as T;
        }

        try {
          const out = await cfg.afterHeaders(attemptObj);
          attemptObj.cleanup();
          return out;
        } catch (err) {
          inFlightOnServer = false;
          cleanupAttempt();
          const canRetryBody =
            cfg.retryMidBody === true &&
            res.ok &&
            res.headers.get("x-clickhouse-exception-code") === null &&
            err instanceof ChdfError &&
            err.code === "E-STREAM-TRUNCATED" &&
            err.retryable === true &&
            !cfg.outerSignal?.aborted &&
            !totalController.signal.aborted &&
            transientAttempt + 1 < policy.maxAttempts &&
            (!policy.retryOn || policy.retryOn(err, attemptNumber));
          if (!canRetryBody) throw err;
          try { await res.body?.cancel(); } catch { /* ignore */ }
          const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** transientAttempt);
          const delay = exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
          cfg.observer?.onRetry?.({ queryId: attemptQueryId, attempt: attemptNumber, delayMs: delay, httpStatus: res.status, error: err });
          await sleepAbortable(delay, totalController.signal, cfg.outerSignal);
          transientAttempt++;
          reqIndex++;
          continue;
        }
      }
    } catch (err) {
      cleanupTotal();
      throw err;
    }
  }

  const directTransport: Transport = Object.freeze({
    kind: "direct" as const,

    async probe(signal?: AbortSignal): Promise<{ readonly capabilities: Capabilities; readonly catalog?: CatalogSnapshot }> {
      // Keep query_id on the probe URL (an HTTP protocol parameter allowed under readonly=1, never a
      // ClickHouse setting) so endpoints redirecting bare `/` to `/play` (e.g. play.clickhouse.com)
      // never return 302 on CORS preflights or POSTs with redirect: "error".
      const releaseSession = await acquireSessionLock(probeSessionSettings?.["session_id"], signal);
      try {
        const queryId = randomQueryId("chdf-probe");
        return await fetchWithRetry<{ readonly capabilities: Capabilities; readonly catalog?: CatalogSnapshot }>({
          baseQueryId: queryId,
          ...(signal ? { outerSignal: signal } : {}),
          ...(defaultHeaderTimeoutMs !== undefined ? { headerTimeoutMs: defaultHeaderTimeoutMs } : {}),
          ...(defaultTotalTimeoutMs !== undefined ? { totalTimeoutMs: defaultTotalTimeoutMs } : {}),
          allowKillQuery: false,
          retryMidBody: true,
          buildRequest: (attemptQueryId, forceRefresh) =>
            encodeHttpRequest({
              baseUrl,
              sql: probeSql,
              queryId: attemptQueryId,
              auth: options.auth,
              ...(baseDatabase !== undefined ? { database: baseDatabase } : {}),
              ...(probeSessionSettings ? { settings: probeSessionSettings } : {}),
              ...(forceRefresh ? { forceRefresh: true } : {}),
              ...(baseHeaders ? { headers: baseHeaders } : {}),
            }),
          afterHeaders: async (attempt) => {
            const { res, controller, totalSignal, attemptQueryId } = attempt;
            const headersInfo = inspectProbeHeaders(res.headers);
            const body = await readBodyWithIdleTimeout(
              res,
              idleTimeoutMs,
              attemptQueryId,
              res.headers.get("x-clickhouse-exception-tag"),
              controller,
              false,
              signal,
              totalSignal,
            );
            attempt.markCompleted();
            const verified = verifyResponsePayload({
              status: res.status,
              exceptionCodeHeader: res.headers.get("x-clickhouse-exception-code"),
              exceptionTagHeader: res.headers.get("x-clickhouse-exception-tag"),
              summaryHeader: res.headers.get("x-clickhouse-summary"),
              body,
              codec: "row_binary",
              framed: false,
              queryId: res.headers.get("x-clickhouse-query-id") ?? attemptQueryId,
            });
            probedCaps = buildCapabilities(verified.payload, headersInfo, "unknown", arrowCompression);
            return { capabilities: probedCaps };
          },
        });
      } finally {
        releaseSession();
      }
    },

    async execute(request: TransportRequest): Promise<TransportResponse> {
      const q = request.query as CompiledQuery | SealedCall;
      if (!("wireSql" in q)) {
        fail("E-CAPABILITY", "Direct transport executes CompiledQuery, not SealedCall.", {
          suggestion: "Use an endpoint transport for sealed queries.",
        });
      }
      const codec: Codec = q.codec === "json_compact" ? "row_binary" : q.codec;
      const format = formatNameForCodec(codec);
      const settings: Record<string, string> = {};
      const caps = probedCaps;
      const canSet = (name: string) => caps?.settings.find((s) => s.name === name)?.changeable === true;
      if (baseSettings) {
        for (const [k, v] of Object.entries(baseSettings)) {
          if (HTTP_SESSION_PARAMS.has(k) || canSet(k)) settings[k] = v;
        }
      }
      for (const [k, v] of q.settings) settings[k] = v;

      // Apply capability-gated transport settings (§9.2, §9.3, §9.4 rule 7, decision 0134).
      const framed = settings["framing_output_format"] === "JSONEachPacketBase64";
      const buffered = !framed && (request.small || codec === "row_binary");
      const waitSetting =
        caps?.settings.find((s) => s.name === "http_wait_end_of_query") ??
        caps?.settings.find((s) => s.name === "wait_end_of_query");
      if (buffered && waitSetting?.changeable) settings["wait_end_of_query"] = "1";
      if (canSet("enable_http_compression")) settings["enable_http_compression"] = "1";
      const cancelSetting = caps?.settings.find((s) => s.name === "cancel_http_readonly_queries_on_client_close");
      if (cancelSetting && cancelSetting.value !== "1" && cancelSetting.changeable) {
        settings["cancel_http_readonly_queries_on_client_close"] = "1";
      }
      if (codec !== "row_binary") {
        if (canSet("output_format_arrow_compression_method") && settings["output_format_arrow_compression_method"] === undefined) {
          settings["output_format_arrow_compression_method"] =
            codec === "arrow_zstd_worker" ? "zstd" : codec === "arrow_lz4_worker" ? "lz4_frame" : "none";
        }
        if (caps?.dictionaryEncoding && canSet("output_format_arrow_low_cardinality_as_dictionary")) settings["output_format_arrow_low_cardinality_as_dictionary"] = "1";
      }
      const reqComment = request.logComment !== undefined ? validateLogComment(request.logComment) : baseLogComment;
      if (canSet("log_comment")) {
        if (q.planHash && reqComment) settings["log_comment"] = `chdf:${q.planHash} ${reqComment}`;
        else if (q.planHash) settings["log_comment"] = `chdf:${q.planHash}`;
        else if (reqComment) settings["log_comment"] = reqComment;
      }

      const mergedHeaders =
        request.headers !== undefined
          ? Object.freeze({ ...(baseHeaders ?? {}), ...validateHeaders(request.headers) })
          : baseHeaders;
      const reqTraceparent = request.traceparent !== undefined ? validateTraceparent(request.traceparent) : undefined;
      const headerTimeoutMs =
        request.headerTimeout !== undefined ? parseOptionalTimeoutMs(request.headerTimeout) : defaultHeaderTimeoutMs;
      const totalTimeoutMs =
        request.timeout !== undefined ? parseOptionalTimeoutMs(request.timeout) : defaultTotalTimeoutMs;
      const reqRetryOpts = resolveRetryOptions(request.retry, retryOpts);

      const isExplainAst = /^\s*EXPLAIN\s+AST\b/i.test(q.wireSql);
      const sqlWithFormat = isExplainAst
        ? q.wireSql.replace(/\s+FORMAT\s+\w+\s*;?\s*$/i, "").replace(/;\s*$/, "")
        : /\bFORMAT\s+\w+\s*;?\s*$/i.test(q.wireSql)
          ? q.wireSql.replace(/;\s*$/, "")
          : `${q.wireSql.replace(/;\s*$/, "")}\nFORMAT ${format}`;
      if (isExplainAst && settings["default_format"] === undefined) {
        settings["default_format"] = format;
      }
      const mapTarget: ServerErrorMapTarget = { query: q, executedSql: sqlWithFormat };
      const params = wireParams({ params: q.params, unbound: q.unbound });
      const extTables = q.externalTables;
      if (extTables?.length) checkExternalBudgets(extTables, maxExternalBytes, maxExternalRows);
      const observer = getRequestObserver(request);
      const maxResultBytes = getRequestLimits(request)?.maxResultBytes;

      const releaseSession = await acquireSessionLock(settings["session_id"], request.signal);
      let keepSessionLock = false;
      try {
        const buildReq = (attemptQueryId: string, forceRefresh: boolean) =>
          encodeHttpRequest({
            baseUrl,
            sql: sqlWithFormat,
            params,
            settings,
            ...(baseDatabase !== undefined ? { database: baseDatabase } : {}),
            queryId: attemptQueryId,
            auth: options.auth,
            ...(forceRefresh ? { forceRefresh: true } : {}),
            ...(paramsInBody ? { paramsInBody: true } : {}),
            ...(mergedHeaders ? { headers: mergedHeaders } : {}),
            ...(reqTraceparent !== undefined ? { traceparent: reqTraceparent } : {}),
            ...(extTables?.length ? { externalTables: extTables, ...(maxExternalBytes !== undefined ? { maxExternalBytes } : {}), ...(maxExternalRows !== undefined ? { maxExternalRows } : {}) } : {}),
          });

        const serverBuffered =
          settings["wait_end_of_query"] === "1" ||
          settings["http_wait_end_of_query"] === "1" ||
          waitSetting?.value === "1";

        const finishBuffered = async (attempt: FetchAttemptResult): Promise<TransportResponse> => {
          const { res, controller, totalSignal, attemptQueryId, attemptNumber } = attempt;
          const tag = res.headers.get("x-clickhouse-exception-tag");
          const excCode = res.headers.get("x-clickhouse-exception-code");
          const sumHdr = res.headers.get("x-clickhouse-summary");
          const parsedSum = parseSummaryHeader(sumHdr);
          const hdrProgress = parseProgressHeader(res.headers.get("x-clickhouse-progress"));
          observer?.onHeaders?.({
            queryId: attemptQueryId,
            attempt: attemptNumber,
            httpStatus: res.status,
            ...(parsedSum?.summary ? { summary: parsedSum.summary } : {}),
            headersMs: attempt.headersMs,
            codec,
          });
          const verify = (body: Uint8Array, isFramed: boolean, isBuffered: boolean) =>
            verifyResponsePayload({ status: res.status, exceptionCodeHeader: excCode, exceptionTagHeader: tag, summaryHeader: sumHdr, body, codec, framed: isFramed, buffered: isBuffered, queryId: attemptQueryId, mapTarget });

          if (res.status >= 400 || excCode !== null) {
            attempt.markCompleted();
            verify(await readBodyWithIdleTimeout(res, idleTimeoutMs, attemptQueryId, tag, controller, framed, request.signal, totalSignal, undefined, mapTarget), framed, buffered);
          }

          const bodyStart = nowTimer();
          const body = await readBodyWithIdleTimeout(res, idleTimeoutMs, attemptQueryId, tag, controller, false, request.signal, totalSignal, maxResultBytes, mapTarget);
          const bodyMs = Math.max(0, Math.round(nowTimer() - bodyStart));
          attempt.markCompleted();
          const verified = verify(body, false, serverBuffered);
          observer?.onBodyTiming?.({ bodyMs });
          async function* oneBatch(): AsyncIterable<Uint8Array> { yield verified.payload; }
          const singleProgress = hdrProgress
            ? (async function* (): AsyncIterable<QueryProgress> { yield hdrProgress; })()
            : undefined;
          const out: TransportResponse = Object.freeze({
            codec,
            batches: oneBatch(),
            ...(singleProgress ? { progress: singleProgress } : {}),
          });
          responseMeta.set(out, {
            expectedRows: verified.expectedRows,
            expectedRowsExact: verified.expectedRowsExact,
            ...(verified.summary ? { summary: verified.summary } : {}),
            httpStatus: res.status,
            attempt: attemptNumber,
            serverQueryId: attemptQueryId,
          });
          return out;
        };

        if (buffered && request.small) {
          return await fetchWithRetry<TransportResponse>({
            baseQueryId: request.queryId,
            ...(request.signal ? { outerSignal: request.signal } : {}),
            ...(headerTimeoutMs !== undefined ? { headerTimeoutMs } : {}),
            ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
            allowKillQuery: true,
            ...(mergedHeaders ? { headers: mergedHeaders } : {}),
            ...(observer ? { observer } : {}),
            retryPolicy: reqRetryOpts,
            retryMidBody: true,
            buildRequest: buildReq,
            afterHeaders: finishBuffered,
          });
        }

        const attempt = await fetchWithRetry({
          baseQueryId: request.queryId,
          ...(request.signal ? { outerSignal: request.signal } : {}),
          ...(headerTimeoutMs !== undefined ? { headerTimeoutMs } : {}),
          ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
          allowKillQuery: true,
          ...(mergedHeaders ? { headers: mergedHeaders } : {}),
          ...(observer ? { observer } : {}),
          retryPolicy: reqRetryOpts,
          buildRequest: buildReq,
        });
        let keepCleanup = false;
        try {
        if (buffered) {
          return await finishBuffered(attempt);
        }
        const { res, controller, totalSignal, attemptQueryId, attemptNumber } = attempt;
        const tag = res.headers.get("x-clickhouse-exception-tag");
        const excCode = res.headers.get("x-clickhouse-exception-code");
        const sumHdr = res.headers.get("x-clickhouse-summary");
        const parsedSum = parseSummaryHeader(sumHdr);
        const hdrProgress = parseProgressHeader(res.headers.get("x-clickhouse-progress"));
        observer?.onHeaders?.({
          queryId: attemptQueryId,
          attempt: attemptNumber,
          httpStatus: res.status,
          ...(parsedSum?.summary ? { summary: parsedSum.summary } : {}),
          headersMs: attempt.headersMs,
          codec,
        });
        const verify = (body: Uint8Array, isFramed: boolean, isBuffered: boolean) =>
          verifyResponsePayload({ status: res.status, exceptionCodeHeader: excCode, exceptionTagHeader: tag, summaryHeader: sumHdr, body, codec, framed: isFramed, buffered: isBuffered, queryId: attemptQueryId, mapTarget });

        // Rule 3: immediate HTTP >= 400 or X-ClickHouse-Exception-Code failure on any tier.
        if (res.status >= 400 || excCode !== null) {
          attempt.markCompleted();
          verify(await readBodyWithIdleTimeout(res, idleTimeoutMs, attemptQueryId, tag, controller, framed, request.signal, totalSignal, undefined, mapTarget), framed, buffered);
        }

        // Tier B (Framed JSONEachPacketBase64) & Tier C (Raw streaming ArrowStream).
        const initialExpectedRows = !framed && parsedSum?.resultRows !== undefined && parsedSum.resultRows > 0 ? parsedSum.resultRows : null;
        const metaBox: WireResponseMeta = {
          expectedRows: initialExpectedRows,
          expectedRowsExact: false,
          ...(parsedSum?.summary ? { summary: parsedSum.summary } : {}),
          httpStatus: res.status,
          attempt: attemptNumber,
          serverQueryId: attemptQueryId,
        };
        const pQueue = framed || hdrProgress ? createProgressQueue() : undefined;
        if (!framed && hdrProgress && pQueue) pQueue.push(hdrProgress);
        keepCleanup = true;
        async function* streamBatches(): AsyncIterable<Uint8Array> {
          const streamBodyStart = nowTimer();
          const reader = res.body?.getReader();
          let tail: Uint8Array = new Uint8Array(0);
          let pendingText = "";
          let lastPacket: string | null = null;
          let finalResultRows: number | null = null;
          let receivedBytes = 0;
          let wireBytes = 0;
          let streamDone = !reader;
          const abortBudget = (seen: number): never => {
            const err = resultBytesBudgetError(seen, maxResultBytes!);
            if (!controller.signal.aborted) controller.abort(err);
            throw err;
          };
          try {
            if (reader) {
              for (;;) {
                let readRes: ReadableStreamReadResult<Uint8Array>;
                try {
                  readRes = await readChunkWithIdleTimeout(reader, idleTimeoutMs, controller);
                } catch (err) {
                  throwReadFailure(err, tail, attemptQueryId, tag, framed, request.signal, totalSignal, mapTarget);
                }
                if (readRes.done) {
                  streamDone = true;
                  attempt.markCompleted();
                  break;
                }
                const chunk = readRes.value;
                if (!chunk || !chunk.length) continue;
                if (!framed) {
                  receivedBytes += chunk.length;
                  if (maxResultBytes !== undefined && receivedBytes > maxResultBytes) abortBudget(receivedBytes);
                  tail = appendTail(tail, chunk);
                  yield chunk;
                  continue;
                }
                wireBytes += chunk.length;
                if (maxResultBytes !== undefined && pendingText.length + chunk.length > maxResultBytes * 2 + 65_536) {
                  abortBudget(wireBytes);
                }
                tail = appendTail(tail, chunk);
                pendingText += decodeLatin1(chunk);
                let nl: number;
                while ((nl = pendingText.indexOf("\n")) >= 0) {
                  const line = pendingText.slice(0, nl);
                  pendingText = pendingText.slice(nl + 1);
                  if (!line) continue;
                  const parsed = parseFramedLine(line);
                  if (parsed.kind === "bad") fail("E-STREAM-TRUNCATED", `Framed response failed verification: ${parsed.reason}.`, { retryable: true });
                  lastPacket = parsed.kind === "other" ? parsed.packet : parsed.kind;
                  if (parsed.kind === "exception") {
                    attempt.markCompleted();
                    throwServer(parsed.message, attemptQueryId, undefined, undefined, undefined, mapTarget);
                  }
                  if (parsed.kind === "progress" && parsed.progress) {
                    finalResultRows = parsed.resultRows!;
                    pQueue!.push(parsed.progress);
                    metaBox.summary = summaryFromProgress(parsed.progress);
                  } else if (parsed.kind === "data" && parsed.bytes.length) {
                    receivedBytes += parsed.bytes.length;
                    if (maxResultBytes !== undefined && receivedBytes > maxResultBytes) abortBudget(receivedBytes);
                    yield parsed.bytes;
                  }
                }
              }
            }
            if (framed) {
              if (pendingText.length > 0) fail("E-STREAM-TRUNCATED", "Framed response failed verification: the last line of the framed stream has no newline.", { retryable: true });
              if (lastPacket !== "progress" || finalResultRows === null) fail("E-STREAM-TRUNCATED", "Framed stream ended without its terminal progress packet (§9.4 rule 4).", { retryable: true });
              metaBox.expectedRows = finalResultRows;
              metaBox.expectedRowsExact = true;
            } else {
              const block = findExceptionBlock(tail, tag);
              if (block) throwServer(block.message, attemptQueryId, undefined, undefined, undefined, mapTarget);
            }
          } finally {
            observer?.onBodyTiming?.({ bodyMs: Math.max(0, Math.round(nowTimer() - streamBodyStart)) });
            pQueue?.end();
            if (!streamDone) {
              if (!controller.signal.aborted) {
                controller.abort(new ChdfError("E-ABORTED", "Stream consumer stopped early.", { retryable: false }));
              }
              if (reader) {
                try { await reader.cancel(); } catch { /* ignore */ }
              }
            }
            if (reader) { try { reader.releaseLock(); } catch { /* ignore */ } }
            attempt.cleanup();
            releaseSession();
          }
        }
        const out: TransportResponse = Object.freeze({ codec, batches: streamBatches(), ...(pQueue ? { progress: pQueue.iterable } : {}) });
        responseMeta.set(out, metaBox);
        keepSessionLock = true;
        return out;
      } finally {
        if (!keepCleanup) attempt.cleanup();
      }
      } finally {
        if (!keepSessionLock) releaseSession();
      }
    },
  });
  const runSingleWrite = async (cfg: {
    readonly queryId: string;
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string | FormData | Uint8Array;
    readonly settings?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
    readonly headerTimeout?: FixedDurationInput;
    readonly timeout?: FixedDurationInput;
    readonly rowCountFallback?: bigint;
    readonly bytesSentFallback?: bigint;
  }): Promise<{ readonly queryId: string; readonly rowsWritten: bigint; readonly bytesWritten: bigint; readonly elapsedMs: number; readonly httpStatus: number }> => {
    const startMs = nowTimer();
    const headerTimeoutMs = cfg.headerTimeout !== undefined ? parseOptionalTimeoutMs(cfg.headerTimeout) : defaultHeaderTimeoutMs;
    const totalTimeoutMs = cfg.timeout !== undefined ? parseOptionalTimeoutMs(cfg.timeout) : defaultTotalTimeoutMs;
    if (cfg.signal?.aborted) throw toAbortError(cfg.signal.reason, "Write request was cancelled by AbortSignal.");

    const totalCtrl = new AbortController();
    const onOuterAbort = () => totalCtrl.abort(cfg.signal?.reason);
    if (cfg.signal) cfg.signal.addEventListener("abort", onOuterAbort, { once: true });
    const totalTimer =
      totalTimeoutMs !== undefined
        ? setTimeout(() => {
            totalCtrl.abort(new ChdfError("E-NETWORK", `Write request exceeded total timeout of ${totalTimeoutMs}ms.`, { retryable: false }));
          }, totalTimeoutMs)
        : undefined;
    const attemptCtrl = new AbortController();
    const onTotalAbort = () => attemptCtrl.abort(totalCtrl.signal.reason);
    if (totalCtrl.signal.aborted) attemptCtrl.abort(totalCtrl.signal.reason);
    else totalCtrl.signal.addEventListener("abort", onTotalAbort, { once: true });
    const headerTimer =
      headerTimeoutMs !== undefined
        ? setTimeout(() => {
            attemptCtrl.abort(new ChdfError("E-NETWORK", `Timed out waiting ${headerTimeoutMs}ms for write response headers.`, { retryable: false }));
          }, headerTimeoutMs)
        : undefined;

    const releaseSession = await acquireSessionLock(cfg.settings?.["session_id"], cfg.signal);
    try {
      let res: Response;
      try {
        res = await fetchWithRedirectBlock(doFetch, cfg.url, {
          method: "POST",
          headers: cfg.headers,
          body: cfg.body as BodyInit,
          signal: attemptCtrl.signal,
        });
      } catch (err) {
        if (headerTimer !== undefined) clearTimeout(headerTimer);
        const classified = classifyFetchError(err, cfg.signal, attemptCtrl.signal, totalCtrl.signal);
        if (classified.code === "E-ABORTED") throw classified;
        throw new ChdfError(classified.code, classified.message, {
          retryable: false,
          ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
          cause: classified.cause ?? err,
        });
      }
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      const tag = res.headers.get("x-clickhouse-exception-tag");
      const excCode = res.headers.get("x-clickhouse-exception-code");
      const sumHdr = res.headers.get("x-clickhouse-summary");
      const body = await readBodyWithIdleTimeout(res, idleTimeoutMs, cfg.queryId, tag, attemptCtrl, false, cfg.signal, totalCtrl.signal);
      if (res.status >= 400 || excCode !== null) {
        throwServer(decodeUtf8(body), cfg.queryId, excCode, `HTTP ${res.status}`, res.status);
      }
      const excBlock = findExceptionBlock(body, tag);
      if (excBlock) throwServer(excBlock.message, cfg.queryId);
      const parsedSum = parseSummaryHeader(sumHdr);
      const elapsedMs = parsedSum?.summary.elapsedMs ?? Math.max(0, nowTimer() - startMs);
      const rowsWritten = parsedSum?.writtenRows ?? cfg.rowCountFallback ?? 0n;
      const bytesWritten = parsedSum?.writtenBytes ?? cfg.bytesSentFallback ?? 0n;
      return { queryId: res.headers.get("x-clickhouse-query-id") ?? cfg.queryId, rowsWritten, bytesWritten, elapsedMs, httpStatus: res.status };
    } finally {
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      if (totalTimer !== undefined) clearTimeout(totalTimer);
      totalCtrl.signal.removeEventListener("abort", onTotalAbort);
      if (cfg.signal) cfg.signal.removeEventListener("abort", onOuterAbort);
      releaseSession();
    }
  };

  const mergeWriteSettings = (reqSettings?: Readonly<Record<string, string>>, reqComment?: string, planHash?: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const caps = probedCaps;
    const canSet = (name: string) => {
      const found = caps?.settings.find((s) => s.name === name);
      if (found) return found.changeable;
      return caps?.settings.find((s) => s.name === "readonly")?.value === "0";
    };
    if (baseSettings) {
      for (const [k, v] of Object.entries(baseSettings)) {
        if (HTTP_SESSION_PARAMS.has(k) || canSet(k)) out[k] = v;
      }
    }
    if (reqSettings) {
      for (const [k, v] of Object.entries(reqSettings)) out[k] = v;
    }
    const comment = reqComment !== undefined ? validateLogComment(reqComment) : baseLogComment;
    if (canSet("log_comment")) {
      if (planHash && comment) out["log_comment"] = `chdf:${planHash} ${comment}`;
      else if (planHash) out["log_comment"] = `chdf:${planHash}`;
      else if (comment) out["log_comment"] = comment;
    }
    return out;
  };

  directWriters.set(directTransport, Object.freeze({
    preferredInsertFormat: "arrow" as const,

    async exec(req: WriterExecRequest): Promise<WriterExecResponse> {
      const settings = mergeWriteSettings(req.settings, req.logComment, req.planHash);
      const mergedHeaders = req.headers !== undefined ? Object.freeze({ ...(baseHeaders ?? {}), ...validateHeaders(req.headers) }) : baseHeaders;
      const traceparent = req.traceparent !== undefined ? validateTraceparent(req.traceparent) : undefined;
      const encoded = await encodeHttpRequest({
        baseUrl,
        sql: req.sql,
        ...(req.params ? { params: req.params } : {}),
        settings,
        ...(baseDatabase !== undefined ? { database: baseDatabase } : {}),
        queryId: req.queryId,
        auth: options.auth,
        ...(paramsInBody ? { paramsInBody: true } : {}),
        ...(mergedHeaders ? { headers: mergedHeaders } : {}),
        ...(traceparent !== undefined ? { traceparent } : {}),
      });
      return runSingleWrite({
        queryId: req.queryId,
        url: encoded.url,
        headers: encoded.headers,
        body: encoded.body,
        settings,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.headerTimeout !== undefined ? { headerTimeout: req.headerTimeout } : {}),
        ...(req.timeout !== undefined ? { timeout: req.timeout } : {}),
      });
    },

    async insert(req: WriterInsertRequest): Promise<WriterInsertResponse> {
      const settings = mergeWriteSettings(req.settings, req.logComment);
      const mergedHeaders = req.headers !== undefined ? Object.freeze({ ...(baseHeaders ?? {}), ...validateHeaders(req.headers) }) : baseHeaders;
      const authHdrs = await authHeaders(options.auth, false);
      const headers: Record<string, string> = {
        ...(mergedHeaders ?? {}),
        ...authHdrs,
        "content-type": req.format === "ArrowStream" ? "application/octet-stream" : "application/x-ndjson; charset=utf-8",
      };
      if (req.traceparent !== undefined) headers["traceparent"] = validateTraceparent(req.traceparent)!;
      const pairs: [string, string][] = [];
      if (baseDatabase !== undefined) {
        const db = validateDatabaseName(baseDatabase, "connect({ database })");
        headers["x-clickhouse-database"] = db;
        pairs.push(["database", db]);
      }
      pairs.push(["query_id", req.queryId]);
      for (const [k, v] of Object.entries(settings)) pairs.push([k, v]);
      pairs.push(["query", req.insertSql]);
      const path = baseUrl.pathname || "/";
      const url = `${baseUrl.protocol}//${baseUrl.host}${path}?${pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
      const isAsyncNoWait = settings["async_insert"] === "1" && settings["wait_for_async_insert"] === "0";
      return runSingleWrite({
        queryId: req.queryId,
        url,
        headers,
        body: req.body,
        settings,
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.headerTimeout !== undefined ? { headerTimeout: req.headerTimeout } : {}),
        ...(req.timeout !== undefined ? { timeout: req.timeout } : {}),
        ...(isAsyncNoWait ? { rowCountFallback: BigInt(req.rowCount), bytesSentFallback: BigInt(req.body.byteLength) } : {}),
      });
    },
  }));

  return directTransport;
}

// ---- Mock Transport (for zero-network tests, §9) ----------------------------

export type MockHandler = (request: TransportRequest) => Uint8Array | TransportResponse | Promise<Uint8Array | TransportResponse>;

/** Create a zero-network mock `Transport` (`kind: "mock"`) for unit tests. */
export function createMockTransport(options: {
  readonly capabilities?: Partial<Capabilities>;
  readonly catalog?: CatalogSnapshot;
  readonly execute: MockHandler;
}): Transport {
  const caps = defaultCapabilities(options.capabilities);
  return Object.freeze({
    kind: "mock" as const,
    async probe(): Promise<{ readonly capabilities: Capabilities; readonly catalog?: CatalogSnapshot }> {
      return options.catalog ? { capabilities: caps, catalog: options.catalog } : { capabilities: caps };
    },
    async execute(request: TransportRequest): Promise<TransportResponse> {
      const res = await options.execute(request);
      if (res instanceof Uint8Array) {
        const bytes = res;
        async function* oneBatch(): AsyncIterable<Uint8Array> {
          yield bytes;
        }
        return Object.freeze({
          codec: "row_binary" as const,
          batches: oneBatch(),
        });
      }
      return res;
    },
  });
}

// ---- Scheduler (§9.7: concurrency cap, in-flight dedup, latest-wins slots) --

interface InflightEntry {
  readonly controller: AbortController;
  promise: Promise<unknown>;
  subscribers: number;
  settled: boolean;
}

export class Scheduler {
  readonly #limit: number;
  #active = 0;
  readonly #queue: (() => void)[] = [];
  readonly #inflight = new Map<string, InflightEntry>();
  readonly #slots = new Map<string, AbortController>();
  readonly #all = new Set<AbortController>();

  constructor(concurrency = 4) {
    this.#limit = Math.max(1, concurrency);
  }

  #takeSlot(): Promise<void> | undefined {
    if (this.#active < this.#limit) {
      this.#active++;
      return undefined;
    }
    return new Promise<void>((resolve) => this.#queue.push(resolve));
  }

  #releaseSlot(): void {
    const next = this.#queue.shift();
    if (next) next();
    else this.#active--;
  }

  #begin(options: { readonly slot?: string; readonly signal?: AbortSignal }) {
    const controller = new AbortController();
    this.#all.add(controller);

    if (options.slot) {
      const prev = this.#slots.get(options.slot);
      if (prev) prev.abort(new ChdfError("E-ABORTED", `Superseded by a newer request in slot ${JSON.stringify(options.slot)}.`, { retryable: false }));
      this.#slots.set(options.slot, controller);
    }

    const onOuterAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    const wait = this.#takeSlot();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#releaseSlot();
      if (options.slot && this.#slots.get(options.slot) === controller) this.#slots.delete(options.slot);
      this.#all.delete(controller);
      if (options.signal) options.signal.removeEventListener("abort", onOuterAbort);
    };
    return { controller, wait, release };
  }

  /** Acquire a concurrency slot, optional latest-wins `slot`, and linked `AbortSignal`; caller must call `release()`. */
  async acquire(
    options: { readonly slot?: string; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly signal: AbortSignal; readonly release: () => void }> {
    const { controller, wait, release } = this.#begin(options);
    if (wait) await wait;
    return { signal: controller.signal, release };
  }

  /** Run `work` respecting concurrency cap, optional dedup `key`, and optional latest-wins `slot`. */
  async run<T>(
    work: (signal: AbortSignal) => Promise<T>,
    options: { readonly key?: string; readonly slot?: string; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly value: T; readonly deduped: boolean; readonly shared?: boolean }> {
    const key = options.key;
    if (!key) {
      const { controller, wait, release } = this.#begin(options);
      try {
        if (wait) await wait;
        const value = await work(controller.signal);
        return { value, deduped: false, shared: false };
      } finally {
        release();
      }
    }

    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason, "Query was cancelled by AbortSignal.");
    }

    let entry = this.#inflight.get(key);
    const deduped = entry !== undefined;
    if (entry) {
      entry.subscribers++;
    } else {
      const controller = new AbortController();
      this.#all.add(controller);
      const wait = this.#takeSlot();
      const created: InflightEntry = { controller, promise: undefined!, subscribers: 1, settled: false };
      this.#inflight.set(key, created);
      const promise = (async () => {
        try {
          if (wait) await wait;
          if (controller.signal.aborted) {
            throw toAbortError(controller.signal.reason, "Query was cancelled.");
          }
          return await work(controller.signal);
        } finally {
          created.settled = true;
          if (this.#inflight.get(key) === created) this.#inflight.delete(key);
          this.#releaseSlot();
          this.#all.delete(controller);
        }
      })();
      promise.catch(() => {});
      created.promise = promise;
      entry = created;
    }

    const activeEntry = entry;
    return await new Promise<{ readonly value: T; readonly deduped: boolean; readonly shared?: boolean }>((resolve, reject) => {
      let done = false;
      let subSlotCtrl: AbortController | undefined;

      const cleanup = () => {
        if (options.signal) options.signal.removeEventListener("abort", onSignalAbort);
        if (subSlotCtrl) {
          subSlotCtrl.signal.removeEventListener("abort", onSlotAbort);
          if (options.slot && this.#slots.get(options.slot) === subSlotCtrl) {
            this.#slots.delete(options.slot);
          }
        }
      };

      const abortSubscriber = (reason: unknown, fallback: string) => {
        if (done) return;
        done = true;
        cleanup();
        const err = toAbortError(reason, fallback);
        activeEntry.subscribers--;
        if (activeEntry.subscribers <= 0 && !activeEntry.settled) {
          if (this.#inflight.get(key) === activeEntry) this.#inflight.delete(key);
          activeEntry.controller.abort(err);
        }
        reject(err);
      };

      const onSignalAbort = () => abortSubscriber(options.signal?.reason, "Query was cancelled by AbortSignal.");
      const onSlotAbort = () => abortSubscriber(subSlotCtrl?.signal.reason, `Superseded by a newer request in slot ${JSON.stringify(options.slot)}.`);

      if (options.signal) {
        if (options.signal.aborted) {
          onSignalAbort();
          return;
        }
        options.signal.addEventListener("abort", onSignalAbort, { once: true });
      }
      if (options.slot) {
        subSlotCtrl = new AbortController();
        const prev = this.#slots.get(options.slot);
        this.#slots.set(options.slot, subSlotCtrl);
        subSlotCtrl.signal.addEventListener("abort", onSlotAbort, { once: true });
        if (prev) {
          prev.abort(new ChdfError("E-ABORTED", `Superseded by a newer request in slot ${JSON.stringify(options.slot)}.`, { retryable: false }));
        }
      }

      activeEntry.promise.then(
        (value) => {
          if (done) return;
          done = true;
          cleanup();
          resolve({ value: value as T, deduped, shared: activeEntry.subscribers > 1 });
        },
        (err) => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  abortAll(): void {
    for (const c of this.#all) c.abort();
    this.#all.clear();
    this.#slots.clear();
    this.#inflight.clear();
  }
}
