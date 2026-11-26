// A fault-injecting HTTP proxy on plain node:net. No dependencies.
//
// The client posts to  http://127.0.0.1:<proxy>/f/<plan id>/?<the server's query string>
// and the proxy sends the request on to the server the plan names. It keeps each distinct
// upstream response exactly as the server chunked it (one upstream request per distinct
// query, format, settings and encoding), and answers every cell from that copy with the
// plan's one fault applied. Store and forward, so that a fault lands on the byte it names:
// offsets are offsets into the response body as it is on the wire (the compressed bytes
// when the response is compressed), and a chunk is a chunk the server wrote.
//
// Faults (plan.fault.kind):
//   none      the response as the server sent it, including a missing zero chunk
//   fin       the wire up to body offset `at`, then a clean close
//   rst       the same, then a reset
//   stall     the same, then nothing; the connection stays open
//   trunc     the body up to `at`, re-chunked, and the chunked stream ended correctly,
//             as an intermediary that swallowed an upstream error would
//   flip      one bit of byte `at` inverted; everything else intact and ended correctly
//   drop      bytes [at, at + length) missing; ended correctly
//   dup       bytes [at, at + length) sent twice; ended correctly
//   fin-in-terminator   everything, then "0\r\n" and a close: the final CRLF never comes
//   fin-in-size-line    the chunks before offset `at`, one character of the next size line, a close
// The proxy overrides Accept-Encoding upstream with the plan's, because a browser's cannot be set.

import { createServer } from "node:net";
import { rawRequest } from "./wire.mjs";

const PAGE = "<!doctype html><meta charset=utf-8><title>E3</title>";

export async function startProxy() {
  const plans = new Map();
  const captures = new Map();
  const sockets = new Set();
  const seen = {};

  /** The upstream response for one request, fetched once. `chunks` are the server's own. */
  function capture(port, rest, body, encoding) {
    const key = JSON.stringify([port, rest, body, encoding]);
    if (!captures.has(key))
      captures.set(
        key,
        rawRequest({ port, path: `/${rest}`, body, headers: encoding ? { "Accept-Encoding": encoding } : {} }).then((r) => {
          if (!r.chunked) throw new Error(`upstream answered without chunked encoding: ${r.statusLine}`);
          const chunks = [];
          let p = 0;
          for (const size of r.chunks) chunks.push(r.body.subarray(p, (p += size)));
          return { statusLine: r.statusLine, status: r.status, headers: r.headers, body: r.body, chunks, terminated: r.terminated };
        }),
      );
    return captures.get(key);
  }

  const frame = (chunk) => Buffer.concat([Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk, Buffer.from("\r\n")]);
  const END = Buffer.from("0\r\n\r\n");
  const rechunk = (body) => {
    const out = [];
    for (let p = 0; p < body.length; p += 65536) out.push(frame(body.subarray(p, p + 65536)));
    return Buffer.concat(out);
  };

  /** The wire up to body offset `at`: whole chunks before it, then the chunk it falls in with its true size line and only the bytes before `at`. */
  function wireUpTo(c, at) {
    const out = [];
    let start = 0;
    for (const chunk of c.chunks) {
      if (at >= start + chunk.length) out.push(frame(chunk));
      else {
        if (at > start) out.push(Buffer.from(`${chunk.length.toString(16)}\r\n`), chunk.subarray(0, at - start));
        break;
      }
      start += chunk.length;
    }
    return Buffer.concat(out);
  }

  /** What to write, and how to leave the connection. */
  function apply(c, fault) {
    const { kind, at = 0, length = 0, bit = 0 } = fault;
    const B = c.body;
    if (kind === "none") return { bytes: Buffer.concat([...c.chunks.map(frame), ...(c.terminated ? [END] : [])]), then: "fin" };
    if (kind === "fin" || kind === "rst" || kind === "stall") return { bytes: wireUpTo(c, at), then: kind };
    if (kind === "fin-in-terminator") return { bytes: Buffer.concat([...c.chunks.map(frame), Buffer.from("0\r\n")]), then: "fin" };
    if (kind === "fin-in-size-line") {
      let start = 0;
      const whole = [];
      for (const chunk of c.chunks) {
        if (start + chunk.length > at) {
          whole.push(Buffer.from(chunk.length.toString(16).slice(0, 1)));
          break;
        }
        whole.push(frame(chunk));
        start += chunk.length;
      }
      return { bytes: Buffer.concat(whole), then: "fin" };
    }
    let body;
    if (kind === "trunc") body = B.subarray(0, at);
    else if (kind === "flip") (body = Buffer.from(B)), (body[at] ^= 1 << bit);
    else if (kind === "drop") body = Buffer.concat([B.subarray(0, at), B.subarray(at + length)]);
    else if (kind === "dup") body = Buffer.concat([B.subarray(0, at + length), B.subarray(at, at + length), B.subarray(at + length)]);
    else throw new Error(`no such fault: ${kind}`);
    return { bytes: Buffer.concat([rechunk(body), END]), then: "fin" };
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    let handled = false;
    socket.on("data", async (d) => {
      if (handled) return;
      buffered = Buffer.concat([buffered, d]);
      const headEnd = buffered.indexOf("\r\n\r\n");
      if (headEnd < 0) return;
      const [requestLine, ...lines] = buffered.subarray(0, headEnd).toString("latin1").split("\r\n");
      const headers = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf(":")).toLowerCase(), line.slice(line.indexOf(":") + 1).trim()]));
      const need = Number(headers["content-length"] ?? 0);
      if (buffered.length < headEnd + 4 + need) return;
      handled = true;
      const path = requestLine.split(" ")[1];
      const m = /^\/f\/([^/]+)\/(.*)$/.exec(path);
      if (!m) {
        socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: ${PAGE.length}\r\nConnection: close\r\n\r\n${PAGE}`);
        return;
      }
      const plan = plans.get(m[1]);
      (seen[plan.runtime] ??= new Set()).add(headers["accept-encoding"] ?? "(none)");
      try {
        const c = await capture(plan.port, m[2], buffered.subarray(headEnd + 4).toString(), plan.encoding);
        const head = [c.statusLine, ...c.headers.filter(([k]) => k !== "connection" && k !== "keep-alive").map(([k, v]) => `${k}: ${v}`), "Connection: close", "", ""].join("\r\n");
        const { bytes, then } = apply(c, plan.fault);
        const all = Buffer.concat([Buffer.from(head, "latin1"), bytes]);
        if (then === "fin") socket.end(all);
        // Let the client read what was sent before the reset, or the reset can overtake it.
        else if (then === "rst") socket.write(all, () => setTimeout(() => socket.resetAndDestroy(), 150));
        else socket.write(all);
      } catch (e) {
        socket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nX-E3-Proxy-Error: ${String(e.message).replace(/[\r\n]/g, " ")}\r\nConnection: close\r\n\r\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    plans,
    capture,
    seen,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
