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
import { buildCapabilities, buildProbeSql, defaultCapabilities, inspectProbeHeaders } from "./probe.ts";
import { given } from "./takes.ts";
import { fixedDuration } from "./value.ts";
import { encodeHttpRequest, validateBaseUrl, validateHeaders, wireParams } from "./wire.ts";

// Lazy browser-safe decoders (L10: zero work on module import).
let latin1Dec: TextDecoder | undefined;
let utf8Dec: TextDecoder | undefined;
const decodeLatin1 = (bytes: Uint8Array): string => (latin1Dec ??= new TextDecoder("latin1")).decode(bytes);
const decodeUtf8 = (bytes: Uint8Array): string => (utf8Dec ??= new TextDecoder("utf-8", { fatal: false })).decode(bytes);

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

// ---- Request option validation & retry helpers (decision 0134) --------------

export interface ResolvedRetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

const DEFAULT_RETRY: ResolvedRetryOptions = Object.freeze({
  maxAttempts: 3,
  baseDelayMs: 150,
  maxDelayMs: 2_000,
});

const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const KILL_QUERY_ID_RE = /^[A-Za-z0-9._-]+$/;
const SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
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

/** Validate `retry?: boolean | RetryOptions` strictly (decision 0134). */
export function validateRetryOptions(raw: unknown): ResolvedRetryOptions {
  if (raw === undefined || raw === true) return DEFAULT_RETRY;
  if (raw === false) return Object.freeze({ maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 });
  const obj = given(raw, "retry", "maxAttempts", "baseDelayMs", "maxDelayMs");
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
  return Object.freeze({ maxAttempts, baseDelayMs, maxDelayMs });
}

/** Parse optional `FixedDurationInput` timeout into positive milliseconds. */
export function parseOptionalTimeoutMs(input: FixedDurationInput | undefined): number | undefined {
  if (input === undefined) return undefined;
  const dur = fixedDuration(input);
  return Math.max(1, Number(BigInt(dur.ns) / 1_000_000n));
}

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
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (!SETTING_NAME_RE.test(k) || k.startsWith("param_")) {
      fail("E-TYPE", `Invalid ClickHouse setting name ${JSON.stringify(k)} in ${label}.`);
    }
    if (RESERVED_SETTINGS.has(k)) {
      fail("E-TYPE", `Setting ${JSON.stringify(k)} is managed by chdf and cannot be set in ${label}.`);
    }
    if (typeof v === "boolean") {
      out[k] = v ? "1" : "0";
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a finite number.`);
      out[k] = String(v);
    } else if (typeof v === "string") {
      if (/[\0\r\n]/.test(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a single-line string without CR, LF, or NUL.`);
      out[k] = v;
    } else {
      fail("E-TYPE", `Setting ${JSON.stringify(k)} in ${label} must be a string, number, or boolean.`);
    }
  }
  return Object.freeze(out);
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

const isAbortErr = (err: unknown): boolean =>
  (err instanceof ChdfError && err.code === "E-ABORTED") ||
  (err !== null && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");

function toAbortError(reason: unknown, fallback = "Query was cancelled."): ChdfError {
  if (reason instanceof ChdfError) return reason;
  const msg = reason instanceof Error && reason.message ? reason.message : fallback;
  return new ChdfError("E-ABORTED", msg, { retryable: false, ...(reason !== undefined ? { cause: reason } : {}) });
}

function classifyFetchError(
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

function sleepAbortable(ms: number, signal?: AbortSignal, outerSignal?: AbortSignal): Promise<void> {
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

// ---- §9.4 Failure detection (7 rules) ---------------------------------------

const EXC_OPEN = "\r\n__exception__\r\n";

export interface ServerExceptionInfo {
  readonly code: number;
  readonly message: string;
}

/** Extract ClickHouse numeric code and message from server exception text. */
export function parseServerException(text: string, headerCode?: string | null): ServerExceptionInfo {
  const m = /Code:\s*(\d+)\.\s*DB::Exception:\s*([\s\S]*)$/.exec(text);
  const code = headerCode && /^\d+$/.test(headerCode) ? Number(headerCode) : m ? Number(m[1]) : 0;
  const message = (m?.[2] ?? text).trim();
  return { code, message };
}

/**
 * §9.4 Rule 5: Scan bytes for ClickHouse's mid-stream exception block:
 *   `\r\n__exception__\r\n<tag>\r\n<message>\n<length> <tag>\r\n__exception__\r\n`
 * With header tag: matches by tag. Without header tag: matches structurally at end of body.
 */
export function findExceptionBlock(bytes: Uint8Array, tag: string | null): { readonly message: string; readonly lengthOk: boolean } | null {
  if (bytes.length === 0) return null;
  const text = decodeLatin1(bytes);
  if (tag) {
    const marker = `${EXC_OPEN}${tag}\r\n`;
    const at = text.indexOf(marker);
    if (at < 0) return null;
    const rest = text.slice(at + marker.length);
    const close = `${tag}${EXC_OPEN}`;
    const m = rest.endsWith(close) ? /^([\s\S]*\n)(\d+) $/.exec(rest.slice(0, -close.length)) : null;
    if (!m) return { message: rest.trim(), lengthOk: false };
    return { message: m[1]!, lengthOk: Number(m[2]) === m[1]!.length };
  }
  if (!text.endsWith(EXC_OPEN)) return null;
  const m = /\r\n__exception__\r\n([A-Za-z0-9]{8,32})\r\n([\s\S]*?\n)(\d+) \1\r\n__exception__\r\n$/.exec(text);
  if (!m) return null;
  return { message: m[2]!, lengthOk: Number(m[3]) === m[2]!.length };
}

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

/**
 * §9.4 Rule 2: Read one chunk from a ReadableStreamDefaultReader with an idle timeout
 * that resets on every chunk and aborts the request on expiry.
 */
function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  abortController: AbortController,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (idleTimeoutMs <= 0 || !Number.isFinite(idleTimeoutMs)) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const err = new ChdfError("E-STREAM-TRUNCATED", `Stream stalled for ${idleTimeoutMs}ms without receiving a byte (§9.4 rule 2).`, {
        retryable: true,
      });
      abortController.abort(err);
      reject(err);
    }, idleTimeoutMs);
    reader.read().then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

const serverSuggestion = (code: number, httpStatus?: number, retryable?: boolean): string | undefined => {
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

const throwServer = (text: string, queryId: string, headerCode?: string | null, fallback?: string, httpStatus?: number): never => {
  const exc = parseServerException(text, headerCode);
  const message = exc.message || fallback || text;
  const retryable = httpStatus !== undefined && RETRYABLE_HTTP_STATUS.has(httpStatus);
  const suggestion = serverSuggestion(exc.code, httpStatus, retryable);
  fail("E-SERVER", message, {
    server: { code: exc.code, message, queryId },
    ...(httpStatus !== undefined && httpStatus >= 400 ? { httpStatus } : {}),
    retryable,
    ...(suggestion ? { suggestion } : {}),
  });
};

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
): never {
  if (err instanceof ChdfError) throw err;
  if (outerSignal?.aborted) throw toAbortError(outerSignal.reason, "Query was cancelled by AbortSignal.");
  if (totalSignal?.aborted && totalSignal.reason instanceof ChdfError) throw totalSignal.reason;
  if (framed) {
    const u = unframeJsonPackets(partial);
    if (u.exception !== null) throwServer(u.exception, queryId);
  }
  const block = findExceptionBlock(partial, tag);
  if (block) throwServer(block.message, queryId);
  const text = decodeUtf8(partial);
  if (/Code:\s*\d+\.\s*DB::Exception:/.test(text)) throwServer(text, queryId);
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
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let doneRead = false;
  try {
    for (;;) {
      const { done, value } = await readChunkWithIdleTimeout(reader, idleTimeoutMs, abortController);
      if (done) {
        doneRead = true;
        break;
      }
      if (value && value.length) chunks.push(value);
    }
  } catch (err) {
    throwReadFailure(err, concatBytes(chunks), queryId, tag, framed, outerSignal, totalSignal);
  } finally {
    if (!doneRead) {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return concatBytes(chunks);
}

/** Parse optional `X-ClickHouse-Summary` JSON header. */
function parseSummaryHeader(header: string | null): {
  readonly resultRows?: number;
  readonly summary: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
} | undefined {
  if (!header) return undefined;
  try {
    const parsed = JSON.parse(header) as Record<string, string>;
    return {
      ...(parsed["result_rows"] !== undefined ? { resultRows: Number(parsed["result_rows"]) } : {}),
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
}): {
  readonly payload: Uint8Array;
  readonly expectedRows: number | null;
  readonly progress: readonly QueryProgress[];
  readonly summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
} {
  // Rule 3: status >= 400 or X-ClickHouse-Exception-Code header on any status (including HTTP 200).
  if (input.status >= 400 || input.exceptionCodeHeader !== null) {
    throwServer(decodeUtf8(input.body), input.queryId, input.exceptionCodeHeader, `HTTP ${input.status}`, input.status);
  }

  let payload = input.body;
  let expectedRows: number | null = null;
  let progress: readonly QueryProgress[] = [];

  if (input.framed) {
    // Rule 4: Framed tier (JSONEachPacketBase64).
    const unframed = unframeJsonPackets(input.body);
    if (unframed.exception !== null) throwServer(unframed.exception, input.queryId);
    if (unframed.bad !== null) fail("E-STREAM-TRUNCATED", `Framed response failed verification: ${unframed.bad}.`, { retryable: true });
    if (unframed.lastPacket !== "progress" || unframed.finalResultRows === null) fail("E-STREAM-TRUNCATED", "Framed stream ended without its terminal progress packet (§9.4 rule 4).", { retryable: true });
    payload = unframed.payload;
    expectedRows = unframed.finalResultRows;
    progress = unframed.progress;
  } else {
    // Rule 5: Tag block scan (by header tag or structural fallback).
    const block = findExceptionBlock(input.body, input.exceptionTagHeader);
    if (block) throwServer(block.message, input.queryId);
  }

  // Rule 6: Format structural check for ArrowStream.
  if (input.codec !== "row_binary" && input.codec !== "json_compact") {
    const bad = getArrowCodec()?.checkFraming(payload);
    if (bad) fail("E-STREAM-TRUNCATED", bad, { retryable: true });
  }

  // Rule 7: Summary header row count (valid only under wait_end_of_query=1 buffering) & stats.
  let summary: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint } | undefined;
  const isBuffered = input.buffered ?? (!input.framed && (input.codec === "row_binary" || input.codec === "json_compact"));
  const hdr = parseSummaryHeader(input.summaryHeader);
  if (hdr) {
    if (!input.framed && hdr.resultRows !== undefined && (isBuffered || hdr.resultRows > 0)) expectedRows = hdr.resultRows;
    summary = hdr.summary;
  }
  if (!summary && progress.length) summary = summaryFromProgress(progress[progress.length - 1]!);

  return { payload, expectedRows, progress, ...(summary ? { summary } : {}) };
}

/** Extended response metadata carried alongside TransportResponse when available. */
export interface WireResponseMeta {
  expectedRows: number | null;
  summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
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
  readonly fetch?: typeof globalThis.fetch;
}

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
  const idleTimeoutMs = parseIdleTimeoutMs(options.idleTimeout);
  const defaultHeaderTimeoutMs = parseOptionalTimeoutMs(options.headerTimeout);
  const defaultTotalTimeoutMs = parseOptionalTimeoutMs(options.timeout);
  const retryOpts = validateRetryOptions(options.retry);
  const baseHeaders = options.headers !== undefined ? validateHeaders(options.headers, "connect({ headers })") : undefined;
  const baseLogComment = validateLogComment(options.logComment, "connect({ logComment })");
  const baseSettings = options.settings !== undefined ? validateUserSettings(options.settings, "connect({ settings })") : undefined;
  const probeSql = baseSettings ? buildProbeSql(Object.keys(baseSettings)) : buildProbeSql();
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  let probedCaps: Capabilities | undefined;
  let probeSeq = 0;
  const killedIds = new Set<string>();

  const fireKillQuery = (queryId: string): void => {
    if (!KILL_QUERY_ID_RE.test(queryId) || killedIds.has(queryId)) return;
    killedIds.add(queryId);
    if (killedIds.size > 256) {
      const oldest = killedIds.values().next().value;
      if (oldest !== undefined) killedIds.delete(oldest);
    }
    const killCtrl = new AbortController();
    const timer = setTimeout(() => killCtrl.abort(), KILL_QUERY_TIMEOUT_MS);
    void (async () => {
      try {
        const req = await encodeHttpRequest({
          baseUrl,
          sql: "KILL QUERY WHERE query_id = {qid:String} ASYNC",
          params: { qid: queryId },
          auth: options.auth,
          ...(baseHeaders ? { headers: baseHeaders } : {}),
        });
        const res = await doFetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: req.redirect,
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
    readonly markCompleted: () => void;
    readonly cleanup: () => void;
  }

  async function fetchWithRetry(cfg: {
    readonly buildRequest: (attemptQueryId: string) => Promise<ReturnType<typeof encodeHttpRequest> extends Promise<infer R> ? R : never>;
    readonly baseQueryId: string;
    readonly outerSignal?: AbortSignal;
    readonly headerTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly allowKillQuery: boolean;
  }): Promise<FetchAttemptResult> {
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

    try {
      for (let attempt = 0; attempt < retryOpts.maxAttempts; attempt++) {
        if (cfg.outerSignal?.aborted) {
          throw toAbortError(cfg.outerSignal.reason, "Query was cancelled by AbortSignal.");
        }
        if (totalController.signal.aborted) {
          throw classifyFetchError(totalController.signal.reason, cfg.outerSignal, undefined, totalController.signal);
        }

        const attemptQueryId = attempt === 0 ? cfg.baseQueryId : `${cfg.baseQueryId}-r${attempt}`;
        const req = await cfg.buildRequest(attemptQueryId);

        const attemptController = new AbortController();
        const onTotalAbort = () => attemptController.abort(totalController.signal.reason);
        if (totalController.signal.aborted) attemptController.abort(totalController.signal.reason);
        else totalController.signal.addEventListener("abort", onTotalAbort, { once: true });

        let inFlightOnServer = false;
        const onAttemptAbort = () => {
          if (cfg.allowKillQuery && inFlightOnServer && probedCaps?.cancel === "kill-query") {
            inFlightOnServer = false;
            fireKillQuery(attemptQueryId);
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
          res = await doFetch(req.url, {
            method: req.method,
            headers: req.headers,
            body: req.body,
            redirect: req.redirect,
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
            attempt + 1 < retryOpts.maxAttempts;
          if (!canRetry) {
            if (!wasAborted && cfg.outerSignal?.aborted) {
              throw toAbortError(cfg.outerSignal.reason, "Query was cancelled by AbortSignal.");
            }
            throw classified;
          }
          const exp = Math.min(retryOpts.maxDelayMs, retryOpts.baseDelayMs * 2 ** attempt);
          const delay = exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
          await sleepAbortable(delay, totalController.signal, cfg.outerSignal);
          continue;
        }
        if (headerTimer !== undefined) clearTimeout(headerTimer);

        if (
          RETRYABLE_HTTP_STATUS.has(res.status) &&
          attempt + 1 < retryOpts.maxAttempts &&
          !cfg.outerSignal?.aborted &&
          !totalController.signal.aborted
        ) {
          inFlightOnServer = false;
          const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), retryOpts.maxDelayMs);
          try { await res.body?.cancel(); } catch { /* ignore */ }
          cleanupAttempt();
          const exp = Math.min(retryOpts.maxDelayMs, retryOpts.baseDelayMs * 2 ** attempt);
          const delay = retryAfterMs !== undefined ? retryAfterMs : exp > 0 ? Math.floor(Math.random() * (exp + 1)) : 0;
          await sleepAbortable(delay, totalController.signal, cfg.outerSignal);
          continue;
        }

        return {
          res,
          controller: attemptController,
          totalSignal: totalController.signal,
          attemptQueryId,
          markCompleted: () => {
            inFlightOnServer = false;
          },
          cleanup: () => {
            inFlightOnServer = false;
            cleanupAttempt();
            cleanupTotal();
          },
        };
      }
      // Unreachable because loop returns or throws on final attempt.
      fail("E-NETWORK", "Request failed after exhausting retry attempts.", { retryable: true });
    } catch (err) {
      cleanupTotal();
      throw err;
    }
  }

  return Object.freeze({
    kind: "direct" as const,

    async probe(signal?: AbortSignal): Promise<{ readonly capabilities: Capabilities; readonly catalog?: CatalogSnapshot }> {
      // Keep query_id on the probe URL (an HTTP protocol parameter allowed under readonly=1, never a
      // ClickHouse setting) so endpoints redirecting bare `/` to `/play` (e.g. play.clickhouse.com)
      // never return 302 on CORS preflights or POSTs with redirect: "error".
      const queryId = `chdf-probe-${Date.now().toString(36)}-${(probeSeq++).toString(36)}`;
      const attempt = await fetchWithRetry({
        baseQueryId: queryId,
        ...(signal ? { outerSignal: signal } : {}),
        ...(defaultHeaderTimeoutMs !== undefined ? { headerTimeoutMs: defaultHeaderTimeoutMs } : {}),
        ...(defaultTotalTimeoutMs !== undefined ? { totalTimeoutMs: defaultTotalTimeoutMs } : {}),
        allowKillQuery: false,
        buildRequest: (attemptQueryId) =>
          encodeHttpRequest({
            baseUrl,
            sql: probeSql,
            queryId: attemptQueryId,
            auth: options.auth,
            ...(baseHeaders ? { headers: baseHeaders } : {}),
          }),
      });
      try {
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
        probedCaps = buildCapabilities(verified.payload, headersInfo);
        return { capabilities: probedCaps };
      } finally {
        attempt.cleanup();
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
          if (canSet(k)) settings[k] = v;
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
        if (canSet("output_format_arrow_compression_method")) settings["output_format_arrow_compression_method"] = "none";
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
      const headerTimeoutMs =
        request.headerTimeout !== undefined ? parseOptionalTimeoutMs(request.headerTimeout) : defaultHeaderTimeoutMs;
      const totalTimeoutMs =
        request.timeout !== undefined ? parseOptionalTimeoutMs(request.timeout) : defaultTotalTimeoutMs;

      const sqlWithFormat = /\bFORMAT\s+\w+\s*$/i.test(q.wireSql) ? q.wireSql : `${q.wireSql} FORMAT ${format}`;
      const params = wireParams({ params: q.params, unbound: q.unbound });

      const attempt = await fetchWithRetry({
        baseQueryId: request.queryId,
        ...(request.signal ? { outerSignal: request.signal } : {}),
        ...(headerTimeoutMs !== undefined ? { headerTimeoutMs } : {}),
        ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
        allowKillQuery: true,
        buildRequest: (attemptQueryId) =>
          encodeHttpRequest({
            baseUrl,
            sql: sqlWithFormat,
            params,
            settings,
            queryId: attemptQueryId,
            auth: options.auth,
            ...(mergedHeaders ? { headers: mergedHeaders } : {}),
          }),
      });
      let keepCleanup = false;
      try {
        const { res, controller, totalSignal, attemptQueryId } = attempt;
        const tag = res.headers.get("x-clickhouse-exception-tag");
        const excCode = res.headers.get("x-clickhouse-exception-code");
        const sumHdr = res.headers.get("x-clickhouse-summary");
        const hdrProgress = parseProgressHeader(res.headers.get("x-clickhouse-progress"));
        const verify = (body: Uint8Array, isFramed: boolean, isBuffered: boolean) =>
          verifyResponsePayload({ status: res.status, exceptionCodeHeader: excCode, exceptionTagHeader: tag, summaryHeader: sumHdr, body, codec, framed: isFramed, buffered: isBuffered, queryId: attemptQueryId });

        // Rule 3: immediate HTTP >= 400 or X-ClickHouse-Exception-Code failure on any tier.
        if (res.status >= 400 || excCode !== null) {
          attempt.markCompleted();
          verify(await readBodyWithIdleTimeout(res, idleTimeoutMs, attemptQueryId, tag, controller, framed, request.signal, totalSignal), framed, buffered);
        }

        // Tier A: Buffered (wait_end_of_query=1 when changeable) — RowBinary fallback & small interactive queries.
        if (buffered) {
          const serverBuffered =
            settings["wait_end_of_query"] === "1" ||
            settings["http_wait_end_of_query"] === "1" ||
            waitSetting?.value === "1";
          const body = await readBodyWithIdleTimeout(res, idleTimeoutMs, attemptQueryId, tag, controller, false, request.signal, totalSignal);
          attempt.markCompleted();
          const verified = verify(body, false, serverBuffered);
          async function* oneBatch(): AsyncIterable<Uint8Array> { yield verified.payload; }
          const singleProgress = hdrProgress
            ? (async function* (): AsyncIterable<QueryProgress> { yield hdrProgress; })()
            : undefined;
          const out: TransportResponse = Object.freeze({
            codec,
            batches: oneBatch(),
            ...(singleProgress ? { progress: singleProgress } : {}),
          });
          responseMeta.set(out, { expectedRows: verified.expectedRows, ...(verified.summary ? { summary: verified.summary } : {}) });
          return out;
        }

        // Tier B (Framed JSONEachPacketBase64) & Tier C (Raw streaming ArrowStream).
        const parsedSum = parseSummaryHeader(sumHdr);
        const initialExpectedRows = !framed && parsedSum?.resultRows !== undefined && parsedSum.resultRows > 0 ? parsedSum.resultRows : null;
        const metaBox: WireResponseMeta = {
          expectedRows: initialExpectedRows,
          ...(parsedSum?.summary ? { summary: parsedSum.summary } : {}),
        };
        const pQueue = framed || hdrProgress ? createProgressQueue() : undefined;
        if (!framed && hdrProgress && pQueue) pQueue.push(hdrProgress);
        keepCleanup = true;
        async function* streamBatches(): AsyncIterable<Uint8Array> {
          const reader = res.body?.getReader();
          let tail: Uint8Array = new Uint8Array(0);
          let pendingText = "";
          let lastPacket: string | null = null;
          let finalResultRows: number | null = null;
          let streamDone = !reader;
          try {
            if (reader) {
              for (;;) {
                let readRes: ReadableStreamReadResult<Uint8Array>;
                try {
                  readRes = await readChunkWithIdleTimeout(reader, idleTimeoutMs, controller);
                } catch (err) {
                  throwReadFailure(err, tail, attemptQueryId, tag, framed, request.signal, totalSignal);
                }
                if (readRes.done) {
                  streamDone = true;
                  attempt.markCompleted();
                  break;
                }
                const chunk = readRes.value;
                if (!chunk || !chunk.length) continue;
                tail = appendTail(tail, chunk);
                if (!framed) { yield chunk; continue; }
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
                    throwServer(parsed.message, attemptQueryId);
                  }
                  if (parsed.kind === "progress" && parsed.progress) {
                    finalResultRows = parsed.resultRows!;
                    pQueue!.push(parsed.progress);
                    metaBox.summary = summaryFromProgress(parsed.progress);
                  } else if (parsed.kind === "data" && parsed.bytes.length) {
                    yield parsed.bytes;
                  }
                }
              }
            }
            if (framed) {
              if (pendingText.length > 0) fail("E-STREAM-TRUNCATED", "Framed response failed verification: the last line of the framed stream has no newline.", { retryable: true });
              if (lastPacket !== "progress" || finalResultRows === null) fail("E-STREAM-TRUNCATED", "Framed stream ended without its terminal progress packet (§9.4 rule 4).", { retryable: true });
              metaBox.expectedRows = finalResultRows;
            } else {
              const block = findExceptionBlock(tail, tag);
              if (block) throwServer(block.message, attemptQueryId);
            }
          } finally {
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
          }
        }
        const out: TransportResponse = Object.freeze({ codec, batches: streamBatches(), ...(pQueue ? { progress: pQueue.iterable } : {}) });
        responseMeta.set(out, metaBox);
        return out;
      } finally {
        if (!keepCleanup) attempt.cleanup();
      }
    },
  });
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

export class Scheduler {
  readonly #limit: number;
  #active = 0;
  readonly #queue: (() => void)[] = [];
  readonly #inflight = new Map<string, Promise<unknown>>();
  readonly #slots = new Map<string, AbortController>();
  readonly #all = new Set<AbortController>();

  constructor(concurrency = 4) {
    this.#limit = Math.max(1, concurrency);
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

    const wait = this.#active >= this.#limit ? new Promise<void>((resolve) => this.#queue.push(resolve)) : undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#active--;
      const next = this.#queue.shift();
      if (next) next();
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
    this.#active++;
    return { signal: controller.signal, release };
  }

  /** Run `work` respecting concurrency cap, optional dedup `key`, and optional latest-wins `slot`. */
  async run<T>(
    work: (signal: AbortSignal) => Promise<T>,
    options: { readonly key?: string; readonly slot?: string; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly value: T; readonly deduped: boolean }> {
    if (options.key && this.#inflight.has(options.key)) {
      const value = (await this.#inflight.get(options.key)!) as T;
      return { value, deduped: true };
    }

    const { controller, wait, release } = this.#begin(options);
    const promise = (async () => {
      if (wait) await wait;
      this.#active++;
      try {
        return await work(controller.signal);
      } finally {
        release();
      }
    })();

    if (options.key) this.#inflight.set(options.key, promise);
    try {
      const value = await promise;
      return { value, deduped: false };
    } finally {
      if (options.key && this.#inflight.get(options.key) === promise) this.#inflight.delete(options.key);
    }
  }

  abortAll(): void {
    for (const c of this.#all) c.abort();
    this.#all.clear();
    this.#slots.clear();
  }
}
