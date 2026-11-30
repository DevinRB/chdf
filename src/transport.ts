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
  SealedCall,
  Transport,
  TransportRequest,
  TransportResponse,
} from "../spec/contracts.ts";
import { getArrowCodec } from "./codec.ts";
import { ChdfError, fail } from "./errors.ts";
import { PROBE_SQL, buildCapabilities, defaultCapabilities, inspectProbeHeaders } from "./probe.ts";
import { fixedDuration } from "./value.ts";
import { encodeHttpRequest, validateBaseUrl, wireParams } from "./wire.ts";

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
  let bad: string | null = null;
  if (lines.pop() !== "") bad = "the last line of the framed stream has no newline";
  const parts: Uint8Array[] = [];
  const progress: QueryProgress[] = [];
  let exception: string | null = null;
  let lastPacket: string | null = null;
  let finalResultRows: number | null = null;

  for (const line of lines) {
    if (!line) continue;
    let pkt: Record<string, unknown>;
    try {
      pkt = JSON.parse(line) as Record<string, unknown>;
    } catch {
      bad ??= "a framed packet line is not valid JSON";
      break;
    }
    if (pkt === null || typeof pkt !== "object" || typeof pkt["packet"] !== "string" || !(pkt["packet"] in pkt)) {
      bad ??= "a framed line is not a ClickHouse packet";
      break;
    }
    const kind = pkt["packet"] as string;
    lastPacket = kind;
    if (kind === "exception") {
      exception = String(pkt["exception"]);
      break;
    }
    if (kind === "progress") {
      const p = pkt["progress"] as Record<string, string> | undefined;
      if (p) {
        const resultRows = p["result_rows"] !== undefined ? Number(p["result_rows"]) : 0;
        finalResultRows = p["result_rows"] !== undefined ? resultRows : finalResultRows;
        progress.push(Object.freeze({
          source: "server",
          elapsedMs: p["elapsed_ns"] ? Number(p["elapsed_ns"]) / 1e6 : 0,
          rowsReceived: resultRows,
          ...(p["read_rows"] !== undefined ? { rowsRead: BigInt(p["read_rows"]) } : {}),
          ...(p["read_bytes"] !== undefined ? { bytesRead: BigInt(p["read_bytes"]) } : {}),
          ...(p["total_rows_to_read"] !== undefined ? { totalRowsToRead: BigInt(p["total_rows_to_read"]) } : {}),
        }));
      }
    } else if (kind === "data" || kind === "totals" || kind === "extremes") {
      const decoded = decodeBase64Strict(pkt["data"] as string);
      if (!decoded) {
        bad ??= "a framed data packet is not valid base64";
        break;
      }
      if (kind === "data") parts.push(decoded);
    }
  }

  return {
    payload: concatBytes(parts),
    progress,
    finalResultRows,
    lastPacket,
    exception,
    bad,
  };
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
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const readNext = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (idleTimeoutMs <= 0 || !Number.isFinite(idleTimeoutMs)) return reader.read();
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        abortController.abort();
        reject(new ChdfError("E-STREAM-TRUNCATED", `Stream stalled for ${idleTimeoutMs}ms without receiving a byte (§9.4 rule 2).`));
      }, idleTimeoutMs);
      reader.read().then(
        (res) => { clearTimeout(timer); resolve(res); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  };

  try {
    for (;;) {
      const { done, value } = await readNext();
      if (done) break;
      if (value && value.length) chunks.push(value);
    }
  } catch (err) {
    if (err instanceof ChdfError) throw err;
    // Rule 1: rejected read is E-STREAM-TRUNCATED, unless partial bytes carry server exception (rules 3/4/5 -> E-SERVER).
    const partial = concatBytes(chunks);
    const block = findExceptionBlock(partial, tag);
    if (block) {
      const exc = parseServerException(block.message);
      fail("E-SERVER", exc.message, { server: { code: exc.code, message: exc.message, queryId } });
    }
    const text = decodeUtf8(partial);
    if (/Code:\s*\d+\.\s*DB::Exception:/.test(text)) {
      const exc = parseServerException(text);
      fail("E-SERVER", exc.message, { server: { code: exc.code, message: exc.message, queryId } });
    }
    fail("E-STREAM-TRUNCATED", `Response body read failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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
  readonly queryId: string;
}): {
  readonly payload: Uint8Array;
  readonly expectedRows: number | null;
  readonly progress: readonly QueryProgress[];
  readonly summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
} {
  // Rule 3: status >= 400 or X-ClickHouse-Exception-Code header on any status (including HTTP 200).
  if (input.status >= 400 || input.exceptionCodeHeader !== null) {
    const text = decodeUtf8(input.body);
    const exc = parseServerException(text, input.exceptionCodeHeader);
    fail("E-SERVER", exc.message || `HTTP ${input.status}`, {
      server: { code: exc.code, message: exc.message || `HTTP ${input.status}`, queryId: input.queryId },
    });
  }

  let payload = input.body;
  let expectedRows: number | null = null;
  let progress: readonly QueryProgress[] = [];

  if (input.framed) {
    // Rule 4: Framed tier (JSONEachPacketBase64).
    const unframed = unframeJsonPackets(input.body);
    if (unframed.exception !== null) {
      const exc = parseServerException(unframed.exception);
      fail("E-SERVER", exc.message, { server: { code: exc.code, message: exc.message, queryId: input.queryId } });
    }
    if (unframed.bad !== null) {
      fail("E-STREAM-TRUNCATED", `Framed response failed verification: ${unframed.bad}.`);
    }
    if (unframed.lastPacket !== "progress" || unframed.finalResultRows === null) {
      fail("E-STREAM-TRUNCATED", "Framed stream ended without its terminal progress packet (§9.4 rule 4).");
    }
    payload = unframed.payload;
    expectedRows = unframed.finalResultRows;
    progress = unframed.progress;
  } else {
    // Rule 5: Tag block scan (by header tag or structural fallback).
    const block = findExceptionBlock(input.body, input.exceptionTagHeader);
    if (block) {
      const exc = parseServerException(block.message);
      fail("E-SERVER", exc.message, { server: { code: exc.code, message: exc.message, queryId: input.queryId } });
    }
    // Check bare trailing ClickHouse exception text when headers are stripped/untagged.
    if (input.body.length > 0) {
      const tailSlice = input.body.length > 4096 ? input.body.subarray(input.body.length - 4096) : input.body;
      const tailText = decodeLatin1(tailSlice);
      if (/Code:\s*\d+\.\s*DB::Exception:/.test(tailText)) {
        const exc = parseServerException(decodeUtf8(tailSlice));
        fail("E-SERVER", exc.message, { server: { code: exc.code, message: exc.message, queryId: input.queryId } });
      }
    }
  }

  // Rule 6: Format structural check for ArrowStream.
  if (input.codec !== "row_binary" && input.codec !== "json_compact") {
    const arrow = getArrowCodec();
    if (arrow) {
      const bad = arrow.checkFraming(payload);
      if (bad) fail("E-STREAM-TRUNCATED", bad);
    }
  }

  // Rule 7: Summary header row count & stats.
  let summary: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint } | undefined;
  if (input.summaryHeader) {
    try {
      const parsed = JSON.parse(input.summaryHeader) as Record<string, string>;
      if (!input.framed && parsed["result_rows"] !== undefined) {
        expectedRows = Number(parsed["result_rows"]);
      }
      summary = Object.freeze({
        ...(parsed["elapsed_ns"] !== undefined ? { elapsedMs: Number(parsed["elapsed_ns"]) / 1e6 } : {}),
        ...(parsed["read_rows"] !== undefined ? { rowsRead: BigInt(parsed["read_rows"]) } : {}),
        ...(parsed["read_bytes"] !== undefined ? { bytesRead: BigInt(parsed["read_bytes"]) } : {}),
      });
    } catch {
      // Ignore unparseable summary header.
    }
  }

  return { payload, expectedRows, progress, ...(summary ? { summary } : {}) };
}

/** Extended response metadata carried alongside TransportResponse when available. */
export const responseMeta = new WeakMap<
  TransportResponse,
  {
    readonly expectedRows: number | null;
    readonly summary?: { readonly elapsedMs?: number; readonly rowsRead?: bigint; readonly bytesRead?: bigint };
  }
>();

// ---- Direct HTTP Transport --------------------------------------------------

export interface DirectTransportOptions {
  readonly url: string;
  readonly auth?: Auth;
  readonly idleTimeout?: FixedDurationInput;
  readonly fetch?: typeof globalThis.fetch;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000;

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
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  let probedCaps: Capabilities | undefined;

  const linkAbort = (outer?: AbortSignal): { controller: AbortController; cleanup: () => void } => {
    const controller = new AbortController();
    if (!outer) return { controller, cleanup: () => {} };
    if (outer.aborted) {
      controller.abort(outer.reason);
      return { controller, cleanup: () => {} };
    }
    const onAbort = () => controller.abort(outer.reason);
    outer.addEventListener("abort", onAbort, { once: true });
    return { controller, cleanup: () => outer.removeEventListener("abort", onAbort) };
  };

  return Object.freeze({
    kind: "direct" as const,

    async probe(signal?: AbortSignal): Promise<{ readonly capabilities: Capabilities; readonly catalog?: CatalogSnapshot }> {
      const { controller, cleanup } = linkAbort(signal);
      try {
        const req = await encodeHttpRequest({
          baseUrl,
          sql: PROBE_SQL,
          settings: { wait_end_of_query: "1" },
          auth: options.auth,
        });
        const res = await doFetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: req.redirect,
          signal: controller.signal,
        });
        const headersInfo = inspectProbeHeaders(res.headers);
        const body = await readBodyWithIdleTimeout(res, idleTimeoutMs, "probe", res.headers.get("x-clickhouse-exception-tag"), controller);
        const verified = verifyResponsePayload({
          status: res.status,
          exceptionCodeHeader: res.headers.get("x-clickhouse-exception-code"),
          exceptionTagHeader: res.headers.get("x-clickhouse-exception-tag"),
          summaryHeader: res.headers.get("x-clickhouse-summary"),
          body,
          codec: "row_binary",
          framed: false,
          queryId: res.headers.get("x-clickhouse-query-id") ?? "probe",
        });
        probedCaps = buildCapabilities(verified.payload, headersInfo);
        return { capabilities: probedCaps };
      } finally {
        cleanup();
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
      for (const [k, v] of q.settings) settings[k] = v;

      // Apply capability-gated transport settings (§9.2, §9.3, §9.4 rule 7).
      const caps = probedCaps;
      const buffered = request.small || codec === "row_binary";
      if (buffered) settings["wait_end_of_query"] = "1";
      if (caps?.httpCompression) settings["enable_http_compression"] = "1";
      if (codec !== "row_binary") {
        if (caps?.settings.find((s) => s.name === "output_format_arrow_compression_method")?.changeable) {
          settings["output_format_arrow_compression_method"] = "none";
        }
        if (caps?.dictionaryEncoding && caps.settings.find((s) => s.name === "output_format_arrow_low_cardinality_as_dictionary")?.changeable) {
          settings["output_format_arrow_low_cardinality_as_dictionary"] = "1";
        }
      }
      if (caps?.settings.find((s) => s.name === "log_comment")?.changeable && q.planHash) {
        settings["log_comment"] = `chdf:${q.planHash}`;
      }

      const sqlWithFormat = /\bFORMAT\s+\w+\s*$/i.test(q.wireSql) ? q.wireSql : `${q.wireSql} FORMAT ${format}`;
      const params = wireParams({ params: q.params, unbound: q.unbound });

      const { controller, cleanup } = linkAbort(request.signal);
      try {
        const req = await encodeHttpRequest({
          baseUrl,
          sql: sqlWithFormat,
          params,
          settings,
          queryId: request.queryId,
          auth: options.auth,
        });
        const res = await doFetch(req.url, {
          method: req.method,
          headers: req.headers,
          body: req.body,
          redirect: req.redirect,
          signal: controller.signal,
        });
        const tag = res.headers.get("x-clickhouse-exception-tag");
        const body = await readBodyWithIdleTimeout(res, idleTimeoutMs, request.queryId, tag, controller);
        const verified = verifyResponsePayload({
          status: res.status,
          exceptionCodeHeader: res.headers.get("x-clickhouse-exception-code"),
          exceptionTagHeader: tag,
          summaryHeader: res.headers.get("x-clickhouse-summary"),
          body,
          codec,
          framed: false,
          queryId: request.queryId,
        });

        async function* oneBatch(): AsyncIterable<Uint8Array> {
          yield verified.payload;
        }
        async function* progressStream(): AsyncIterable<QueryProgress> {
          for (const p of verified.progress) yield p;
        }

        const out: TransportResponse = Object.freeze({
          codec,
          batches: oneBatch(),
          ...(verified.progress.length ? { progress: progressStream() } : {}),
        });
        responseMeta.set(out, {
          expectedRows: buffered ? verified.expectedRows : null,
          ...(verified.summary ? { summary: verified.summary } : {}),
        });
        return out;
      } finally {
        cleanup();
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

  /** Run `work` respecting concurrency cap, optional dedup `key`, and optional latest-wins `slot`. */
  async run<T>(
    work: (signal: AbortSignal) => Promise<T>,
    options: { readonly key?: string; readonly slot?: string; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly value: T; readonly deduped: boolean }> {
    if (options.key && this.#inflight.has(options.key)) {
      const value = (await this.#inflight.get(options.key)!) as T;
      return { value, deduped: true };
    }

    const controller = new AbortController();
    this.#all.add(controller);

    if (options.slot) {
      const prev = this.#slots.get(options.slot);
      if (prev) prev.abort(new ChdfError("E-STREAM-TRUNCATED", `Superseded by a newer request in slot ${JSON.stringify(options.slot)}.`));
      this.#slots.set(options.slot, controller);
    }

    const onOuterAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    const promise = (async () => {
      if (this.#active >= this.#limit) {
        await new Promise<void>((resolve) => this.#queue.push(resolve));
      }
      this.#active++;
      try {
        return await work(controller.signal);
      } finally {
        this.#active--;
        const next = this.#queue.shift();
        if (next) next();
      }
    })();

    if (options.key) this.#inflight.set(options.key, promise);
    try {
      const value = await promise;
      return { value, deduped: false };
    } finally {
      if (options.key && this.#inflight.get(options.key) === promise) this.#inflight.delete(options.key);
      if (options.slot && this.#slots.get(options.slot) === controller) this.#slots.delete(options.slot);
      this.#all.delete(controller);
      if (options.signal) options.signal.removeEventListener("abort", onOuterAbort);
    }
  }

  abortAll(): void {
    for (const c of this.#all) c.abort();
    this.#all.clear();
    this.#slots.clear();
  }
}
