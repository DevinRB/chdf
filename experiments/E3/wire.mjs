// One HTTP/1.1 request over a plain socket, and everything that came back, undigested:
// the status line, the headers, each chunk of a chunked body with its size, the
// trailers, whether the chunked stream was terminated (the zero chunk), and how the
// connection ended. fetch() hides most of this; the experiment needs to see it.
//
// Experiment code. Depends on nothing but Node.

import { connect } from "node:net";
import zlib from "node:zlib";

/** The servers. E3_BASELINE_PORT, E3_NEWEST_PORT and E3_OLDER_PORT override. 26.3 was the baseline when this experiment began and is kept as an older column. */
export const SERVERS = [
  { id: "baseline", label: "26.8", port: Number(process.env.E3_BASELINE_PORT ?? 38123) },
  { id: "newest", label: "26.11", port: Number(process.env.E3_NEWEST_PORT ?? 38124) },
  { id: "older", label: "26.3 (below the baseline)", port: Number(process.env.E3_OLDER_PORT ?? 38125) },
];

/** A body as the bytes under its Content-Encoding. `complete` is false when the compressed stream was not finished. */
export function decoded(body, encoding) {
  const [strict, lenient] =
    encoding === "gzip"
      ? [() => zlib.gunzipSync(body), () => zlib.gunzipSync(body, { finishFlush: zlib.constants.Z_SYNC_FLUSH })]
      : encoding === "deflate"
        ? [() => zlib.inflateSync(body), () => zlib.inflateSync(body, { finishFlush: zlib.constants.Z_SYNC_FLUSH })]
        : encoding === "br"
          ? [() => zlib.brotliDecompressSync(body), () => zlib.brotliDecompressSync(body, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })]
          : encoding === "zstd"
            ? [() => zlib.zstdDecompressSync(body), () => zlib.zstdDecompressSync(body, { finishFlush: zlib.constants.ZSTD_e_flush })]
            : [() => body, () => body];
  try {
    return { bytes: strict(), complete: true };
  } catch {
    try {
      return { bytes: lenient(), complete: false };
    } catch {
      return { bytes: Buffer.alloc(0), complete: false };
    }
  }
}

/**
 * @returns {Promise<{ status: number, statusLine: string, headers: [string, string][], chunked: boolean,
 *   chunks: number[], body: Buffer, terminated: boolean, trailers: [string, string][],
 *   end: string, raw: Buffer, headersAtMs: number | null, endAtMs: number }>}
 */
export function rawRequest({ host = "127.0.0.1", port, path, body = "", headers = {}, method = "POST", timeoutMs = 120000, onHeaders, pauseMs = 0 }) {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const parts = [];
    let end = "fin";
    const started = performance.now();
    let headersAt = null;
    const payload = Buffer.from(body);
    const head = [`${method} ${path} HTTP/1.1`, `Host: ${host}:${port}`, `Content-Length: ${payload.length}`, "Connection: close", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n");
    socket.on("connect", () => socket.write(Buffer.concat([Buffer.from(head), payload])));
    socket.on("data", (d) => {
      parts.push(d);
      if (headersAt === null && Buffer.concat(parts).includes("\r\n\r\n")) {
        headersAt = performance.now() - started;
        onHeaders?.();
        // A reader that stops reading: the server's send buffer fills and its send timeout runs.
        if (pauseMs) socket.pause(), setTimeout(() => socket.resume(), pauseMs);
      }
    });
    socket.on("error", (e) => (end = e.code === "ECONNRESET" ? "reset" : String(e.code)));
    socket.setTimeout(timeoutMs, () => ((end = "timeout"), socket.destroy()));
    socket.on("close", () => resolve({ ...parseResponse(Buffer.concat(parts)), end, headersAtMs: headersAt, endAtMs: performance.now() - started }));
  });
}

const headerLines = (text) =>
  text
    .split("\r\n")
    .filter(Boolean)
    .map((line) => {
      const i = line.indexOf(":");
      return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()];
    });

/** Splits raw response bytes into status, headers, chunks and trailers. Never throws: a response cut anywhere is still described. */
export function parseResponse(raw) {
  const headEnd = raw.indexOf("\r\n\r\n");
  if (headEnd < 0) return { status: 0, statusLine: raw.toString("latin1").split("\r\n")[0], headers: [], chunked: false, chunks: [], body: Buffer.alloc(0), terminated: false, trailers: [], raw, bodyStart: raw.length };
  const [statusLine, ...rest] = raw.subarray(0, headEnd).toString("latin1").split("\r\n");
  const headers = headerLines(rest.join("\r\n"));
  const status = Number(statusLine.split(" ")[1]);
  const chunked = headers.some(([k, v]) => k === "transfer-encoding" && /chunked/i.test(v));
  let p = headEnd + 4;
  const bodyStart = p;
  if (!chunked) {
    const length = headers.find(([k]) => k === "content-length");
    const body = raw.subarray(p);
    return { status, statusLine, headers, chunked, chunks: [], body, terminated: length ? body.length === Number(length[1]) : false, trailers: [], raw, bodyStart };
  }
  const chunks = [];
  const pieces = [];
  let terminated = false;
  let trailers = [];
  for (;;) {
    const lineEnd = raw.indexOf("\r\n", p);
    if (lineEnd < 0) break;
    const size = parseInt(raw.subarray(p, lineEnd).toString("latin1"), 16);
    if (Number.isNaN(size)) break;
    p = lineEnd + 2;
    if (size === 0) {
      const tail = raw.subarray(p).toString("latin1");
      // After the zero chunk: optional trailer lines, then an empty line.
      if (tail.endsWith("\r\n")) {
        terminated = true;
        trailers = headerLines(tail);
      }
      break;
    }
    chunks.push(size);
    pieces.push(raw.subarray(p, Math.min(p + size, raw.length)));
    if (p + size + 2 > raw.length) break;
    p += size + 2;
  }
  return { status, statusLine, headers, chunked, chunks, body: Buffer.concat(pieces), terminated, trailers, raw, bodyStart };
}

/** The last `n` bytes as text a README can carry: printable ASCII as itself, \r \n escaped, the rest as \xNN. */
export const show = (bytes, n = 400) =>
  [...bytes.subarray(Math.max(0, bytes.length - n))].map((b) => (b === 13 ? "\\r" : b === 10 ? "\\n" : b >= 32 && b < 127 && b !== 92 ? String.fromCharCode(b) : `\\x${b.toString(16).padStart(2, "0")}`)).join("");
