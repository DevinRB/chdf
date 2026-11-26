// E3, parts 2 and 3: inject each failure, read the response with fetch as a client would,
// apply spec §9.4 as written (detect.mjs), and count what it catches and what it lets through.
//
//   node experiments/E3/matrix.mjs              # Node and headless Chromium; about ten minutes
//   node experiments/E3/matrix.mjs --node       # Node only
//
// Two kinds of cell:
//   transport   the server answered correctly, or failed, and proxy.mjs damages the response
//   server      the query fails after rows began; the client talks to the server directly
// Every cell is judged twice: with the X-ClickHouse-Exception-Tag header readable, and without.
// Writes results/matrix.json: one row per distinct (cell, outcome), with who saw it.

import { createRequire } from "node:module";
import { startProxy } from "./proxy.mjs";
import { SERVERS, decoded, rawRequest } from "./wire.mjs";
import { FORMATS, FRAMING, verdict, findBlock, unframe } from "./detect.mjs";
import { FAILURES } from "./server.mjs";
import { walkArrowStream } from "../E2/arrow-frame.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { machine } from "../lib/ch.mjs";

const ROWS = 10000;
const IDLE_MS = 4000; // the stall cells: no byte for this long is a hang. Loopback answers in milliseconds.
const NODE_ONLY = process.argv.includes("--node");

// ---- the client ------------------------------------------------------------------
// One function, run as it stands in Node and, through page.evaluate, in Chromium.
async function fetchCell(url, sql, idleMs, headers) {
  const out = { status: 0, tag: null, summary: null, code: null, encoding: null, error: null, hung: false, chunks: [] };
  const abort = new AbortController();
  let timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      out.hung = true;
      abort.abort();
    }, idleMs);
  };
  try {
    arm();
    const response = await fetch(url, { method: "POST", body: sql, signal: abort.signal, headers });
    out.status = response.status;
    out.tag = response.headers.get("x-clickhouse-exception-tag");
    out.summary = response.headers.get("x-clickhouse-summary");
    out.code = response.headers.get("x-clickhouse-exception-code");
    out.encoding = response.headers.get("content-encoding");
    const reader = response.body.getReader();
    for (;;) {
      arm();
      const { done, value } = await reader.read();
      if (done) break;
      out.chunks.push(value);
    }
  } catch (e) {
    out.error = `${e.name}: ${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ""}`;
  }
  clearTimeout(timer);
  if (out.hung) out.error = null;
  return out;
}

const inBrowser = `async (url, sql, idleMs) => {
  const out = await (${fetchCell.toString()})(url, sql, idleMs, {});
  let binary = "";
  for (const chunk of out.chunks) for (let i = 0; i < chunk.length; i += 32768) binary += String.fromCharCode.apply(null, chunk.subarray(i, i + 32768));
  out.chunks = btoa(binary);
  return out;
}`;

const runtimes = {};
async function openRuntimes(proxyPort) {
  // Node's fetch can fail an internal assertion instead of rejecting (seen: undici's parser, when a
  // response without its zero chunk ends while the body is not being read fast enough). Left alone that
  // ends the process. Here it is caught and charged to the requests then in flight.
  const inFlight = new Set();
  process.on("uncaughtException", (e) => {
    if (!inFlight.size) throw e;
    for (const holder of inFlight) holder.crashed = `uncaught ${e.code ?? e.name} in fetch: ${String(e.message).split("\n").map((line) => line.trim()).filter(Boolean).at(-1)}`;
  });
  runtimes.node = async (url, sql, idleMs, headers = {}) => {
    const holder = { crashed: null };
    inFlight.add(holder);
    const out = await fetchCell(url, sql, idleMs, headers);
    inFlight.delete(holder);
    out.crashed = holder.crashed;
    out.bytes = new Uint8Array(Buffer.concat(out.chunks));
    return out;
  };
  if (NODE_ONLY) return () => {};
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch();
  const page = await browser.newPage();
  // Served by the proxy: the transport cells are same-origin, the direct server cells cross-origin.
  await page.goto(`http://127.0.0.1:${proxyPort}/page`);
  runtimes.chromium = async (url, sql, idleMs) => {
    const out = await page.evaluate(`(${inBrowser})(${JSON.stringify(url)}, ${JSON.stringify(sql)}, ${idleMs})`);
    out.bytes = new Uint8Array(Buffer.from(out.chunks, "base64"));
    return out;
  };
  runtimes.chromium.version = browser.version();
  return () => browser.close();
}

// ---- the queries -----------------------------------------------------------------
const T = (rows) => `SELECT number AS n, toString(cityHash64(number)) AS s, number / 7 AS f FROM numbers(${rows})`;
const QUERY = {
  plain: (rows) => T(rows),
  // The count column: what a client would add to be told how many rows to expect.
  counted: () => `SELECT *, count() OVER () AS _n FROM (${T(ROWS)})`,
  // The same bytes for the first rows, to find where a row ends.
  countedPrefix: (rows) => `SELECT *, toUInt64(${ROWS}) AS _n FROM (${T(rows)})`,
  failing: () => `SELECT number AS n, toString(cityHash64(number)) AS s, throwIf(number = 150000) AS t FROM numbers(200000)`,
  failingOneString: () => `SELECT if(throwIf(number = 150000) = 0, toString(cityHash64(number)), '') AS s FROM numbers(200000)`,
};
const FORGED = "\\r\\n__exception__\\r\\nabcdefghijklmnop\\r\\nCode: 395. DB::Exception: forged\\n33 abcdefghijklmnop\\r\\n__exception__\\r\\n";

const qs = (params) => `?${Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
const settings = (codec, tier, extra = {}) => ({
  max_threads: 1,
  max_block_size: 1000,
  ...(codec === "arrow" ? { output_format_arrow_compression_method: "none" } : {}),
  ...(tier === "buffered" ? { wait_end_of_query: 1 } : {}),
  ...(tier === "framed" ? { framing_output_format: FRAMING } : {}),
  ...extra,
});

// ---- where to hurt ---------------------------------------------------------------
/** The cells of one configuration: each a fault and the words for where it lands. */
async function cellsFor(config, c, proxy) {
  const B = c.body;
  const len = B.length;
  const cells = [];
  const starts = [];
  let p = 0;
  for (const chunk of c.chunks) starts.push(p), (p += chunk.length);
  const mid = starts.length >> 1;
  const cut = (where, at, kinds = ["fin", "rst", "trunc"]) => {
    for (const kind of kinds) if (at >= 0 && at <= len && !(kind === "trunc" && at === len && c.terminated)) cells.push({ where, fault: { kind, at } });
  };
  const flip = (where, at) => at >= 0 && at < len && cells.push({ where, fault: { kind: "flip", at, bit: 0 } });
  const lastLine = () => B.lastIndexOf("\n", len - 2) + 1;
  cells.push({ where: "nothing: the control", fault: { kind: "none" } });

  if (config.tier === "failed") {
    // The server's own failure, then an intermediary on top of it.
    if (c.status !== 200) return cells;
    cut("the whole failed response, and the chunked stream ended correctly", len, ["trunc"]);
    if (config.encoding) {
      cut("the failed response cut in the middle", len >> 1, ["trunc", "fin"]);
      cut("the failed response less its last byte", len - 1, ["trunc"]);
    } else if (config.framed) {
      cut("cut before the exception packet", lastLine(), ["trunc", "fin"]);
      cut("cut inside the exception packet", lastLine() + 30, ["trunc", "fin"]);
    } else if (config.inFormat) {
      cut("cut before the exception row", lastLine(), ["trunc"]);
    } else {
      const block = findBlock(B, c.headers.find(([k]) => k === "x-clickhouse-exception-tag")[1]);
      cut("cut where the exception block begins", block.at, ["trunc", "fin"]);
      cut("cut inside the block's opening line", block.at + 8, ["trunc", "fin"]);
      cut("cut inside the block, after the tag", block.at + 60, ["trunc", "fin"]);
      cut("cut inside the block's closing line", len - 10, ["trunc", "fin"]);
      flip("a character of the block's tag, first occurrence", block.at + 20);
      flip("a digit of the block's length line", B.lastIndexOf("\n", len - 20) + 1);
    }
    return cells;
  }
  if (config.tier === "control") return cells;

  // Every configuration: the ends, the chunked framing, a stall, a missing and a repeated piece.
  cut("at the first byte of the body", 0);
  cut("inside the first bytes (the header, or the compression header)", 5);
  cut("one byte before the end", len - 1);
  cut("at the start of the server's last chunk", starts.at(-1));
  cut("after the last byte, before the zero chunk", len, ["fin", "rst"]);
  cells.push({ where: "inside the chunked terminator (0 CR LF sent, the last CR LF not)", fault: { kind: "fin-in-terminator" } });
  cells.push({ where: "inside a chunk-size line", fault: { kind: "fin-in-size-line", at: starts[mid] } });
  for (const [where, at] of [["at the first byte of the body", 0], ["in the middle, on a server chunk boundary", starts[mid]], ["after the last byte, before the zero chunk", len]]) cells.push({ where, fault: { kind: "stall", at } });
  for (const kind of ["drop", "dup"]) {
    cells.push({ where: `one whole server chunk (${starts.length} in the response)`, fault: { kind, at: starts[mid], length: c.chunks[mid].length } });
    cells.push({ where: "4 096 bytes from the middle", fault: { kind, at: len >> 1, length: Math.min(4096, len >> 2) } });
  }

  if (config.encoding) {
    cut("in the middle of the compressed stream", len >> 1);
    cut("on a server chunk boundary", starts[mid]);
    cut("8 bytes before the end (gzip: its checksum and length)", len - 8);
    cut("4 bytes before the end", len - 4);
    flip("a bit in the middle of the compressed stream", len >> 1);
    flip("a bit 6 bytes before the end (gzip: its checksum)", len - 6);
    flip("a bit 2 bytes before the end (gzip: its length)", len - 2);
    return cells;
  }
  if (config.framed) {
    const lines = [];
    for (let at = 0; at < len; at = B.indexOf("\n", at) + 1) lines.push(at);
    const data = lines.filter((at) => B.subarray(at, at + 16).toString() === '{"packet":"data"');
    const P = data[data.length >> 1];
    cut("on a packet boundary", P);
    cut("inside a data packet", P + 40);
    cut("before the terminal progress packet", lines.at(-1));
    cut("inside the terminal progress packet", lines.at(-1) + 30);
    flip("a base64 character of a data packet", P + 60);
    flip("a character of a packet's name", P + 12);
    flip("a digit of result_rows in the terminal packet", B.indexOf('"result_rows":"', lines.at(-1)) + 15);
    const nextLine = B.indexOf("\n", P) + 1;
    cells.push({ where: "one whole data packet", fault: { kind: "drop", at: P, length: nextLine - P } });
    cells.push({ where: "one whole data packet", fault: { kind: "dup", at: P, length: nextLine - P } });
    cells.push({ where: "the terminal progress packet", fault: { kind: "drop", at: lines.at(-1), length: len - lines.at(-1) } });
    return cells;
  }
  if (config.codec === "arrow") {
    const messages = walkArrowStream(B).messages;
    const m = messages[messages.length >> 1];
    const body = m.at + 8 + m.metaLength;
    cut("on a message boundary", m.at);
    cut("between a message's metadata and its body", body);
    cut("inside a message's length prefix", m.at + 5);
    cut("inside a message body", body + 10);
    cut("after the last message: only the end-of-stream marker is missing", len - 8);
    cut("inside the end-of-stream marker", len - 4);
    flip("a bit of a message's length prefix", m.at + 5);
    flip("a bit of a message's metadata", m.at + 8 + 20);
    flip("a bit at the start of a message body", body + 10);
    flip("a bit near the end of a message body", m.next - 20);
    flip("a bit of the schema", 40);
    flip("a bit of the end-of-stream marker", len - 2);
    cells.push({ where: "one whole record batch message", fault: { kind: "drop", at: m.at, length: m.next - m.at } });
    cells.push({ where: "one whole record batch message", fault: { kind: "dup", at: m.at, length: m.next - m.at } });
    return cells;
  }
  // The row formats: the first rows of the same query are a prefix of it, so their length is a row boundary.
  const prefix = async (rows) => {
    const sql = `${config.counted ? QUERY.countedPrefix(rows) : QUERY.plain(rows)} FORMAT ${FORMATS[config.codec]}`;
    const head = (await proxy.capture(config.server.port, qs(settings(config.codec, "stream")), sql, null)).body;
    if (Buffer.compare(head, B.subarray(0, head.length)) !== 0) throw new Error(`${config.codec}: the first ${rows} rows are not a prefix`);
    return head.length;
  };
  const inside = await prefix(4321);
  const onBlock = await prefix(5000);
  const next = await prefix(4322);
  cut("on a row boundary, inside a block", inside);
  cut(`on a row boundary between two blocks${starts.includes(onBlock) ? " (a server chunk boundary)" : ""}`, onBlock);
  cut("inside a row", inside + 3);
  cells.push({ where: "one whole row", fault: { kind: "drop", at: inside, length: next - inside } });
  cells.push({ where: "one whole row", fault: { kind: "dup", at: inside, length: next - inside } });
  if (config.codec === "rowbinary") {
    cut("before a string's length prefix", inside + 8);
    cut("after a string's length prefix, before its bytes", inside + 9);
    flip("a bit of an integer", inside + 2);
    flip("a bit of a string's length prefix", inside + 8);
    flip("a bit of a string's bytes", inside + 12);
    flip("a bit of a float", next - 3);
    flip("a bit of a column name in the header", 3);
  } else {
    cut("inside a quoted value", inside + 12);
    flip("a bit of a digit (still a digit)", inside + 12);
    flip("a bit of a row's opening bracket", inside);
    flip("a bit of a quote", inside + 1);
    flip("a bit of a column name in the header", 3);
  }
  return cells;
}

// ---- run -------------------------------------------------------------------------
const proxy = await startProxy();
const closeRuntimes = await openRuntimes(proxy.port);
const results = [];
let serial = 0;

const judge = (obs, truth) => {
  let summary = null;
  try {
    summary = JSON.parse(obs.summary);
  } catch {
    /* absent */
  }
  const o = { ...obs, summary };
  // An uncaught assertion inside fetch: the application is gone before any step can run.
  if (obs.crashed) return { readable: { baseline: "CRASH", by: obs.crashed, extra: null }, unreadable: { baseline: "CRASH", by: obs.crashed, extra: null } };
  const readable = verdict(o, truth);
  const unreadable = verdict({ ...o, tag: null }, truth);
  return { readable, unreadable };
};

async function pool(jobs, width) {
  let next = 0;
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < jobs.length) await jobs[next++]();
    }),
  );
}

// The transport cells.
const versions = {};
for (const server of SERVERS) {
  versions[server.id] = (await rawRequest({ port: server.port, path: "/", body: "SELECT version()" })).body.toString().trim();
  const framing = (await rawRequest({ port: server.port, path: "/", body: "SELECT count() FROM system.settings WHERE name = 'framing_output_format'" })).body.toString().trim() === "1";
  const configs = [];
  for (const codec of Object.keys(FORMATS)) {
    const add = (tier, encoding, more = {}) => configs.push({ server, codec, tier, encoding, sql: `${QUERY.plain(ROWS)} FORMAT ${FORMATS[codec]}`, params: settings(codec, tier), framed: tier === "framed", buffered: tier === "buffered", ...more });
    add("stream", null);
    add("stream", "gzip");
    if (server.id === "older") continue; // below the baseline: the two streaming configurations only
    add("stream", "zstd");
    add("buffered", null);
    add("buffered", "gzip");
    if (framing) add("framed", null), add("framed", "gzip");
    add("stream, with a count column", null, { counted: true, tier: "stream", label: "stream, with a count column", sql: `${QUERY.counted()} FORMAT ${FORMATS[codec]}` });
    // The server's own failure, with an intermediary on top.
    const failing = { sql: `${QUERY.failing()} FORMAT ${FORMATS[codec]}`, failed: true };
    add("failed", null, { ...failing, params: settings(codec, "stream", { max_block_size: 10000 }) });
    add("failed", "gzip", { ...failing, params: settings(codec, "stream", { max_block_size: 10000 }) });
    if (framing) add("failed", null, { ...failing, framed: true, label: "failed, framed", params: settings(codec, "framed", { max_block_size: 10000 }) });
    if (codec === "json") {
      add("failed", null, { ...failing, inFormat: true, label: "failed, http_write_exception_in_output_format=1", params: settings(codec, "stream", { max_block_size: 10000, http_write_exception_in_output_format: 1 }) });
      add("failed", null, { failed: true, inFormat: true, label: "failed, http_write_exception_in_output_format=1, one String column", sql: `${QUERY.failingOneString()} FORMAT ${FORMATS[codec]}`, params: settings(codec, "stream", { max_block_size: 10000, http_write_exception_in_output_format: 1 }) });
    }
    // A result whose last value is shaped like an exception block. Nothing is wrong with it.
    add("control", null, { label: "control: data shaped like an exception block", sql: `SELECT number AS n, if(number = 99, '${FORGED}', 'x') AS s FROM numbers(100) FORMAT ${FORMATS[codec]}` });
  }
  for (const config of configs) {
    const rest = qs(config.params);
    const c = await proxy.capture(server.port, rest, config.sql, config.encoding);
    const body = decoded(c.body, c.headers.find(([k]) => k === "content-encoding")?.[1]).bytes;
    const truth = config.failed ? null : config.framed ? unframe(body).payload : new Uint8Array(body);
    const cells = await cellsFor(config, c, proxy);
    for (const [runtime, run] of Object.entries(runtimes)) {
      // Node 22's fetch does not decode zstd and does not ask for it.
      if (runtime === "node" && config.encoding === "zstd") continue;
      const jobs = cells.map((cell) => async () => {
        const id = `c${++serial}`;
        proxy.plans.set(id, { port: server.port, encoding: config.encoding, fault: cell.fault, runtime });
        const obs = await run(`http://127.0.0.1:${proxy.port}/f/${id}/${rest}`, config.sql, IDLE_MS);
        proxy.plans.delete(id);
        results.push({ part: "transport", runtime, server: server.id, codec: config.codec, tier: config.label ?? config.tier, encoding: config.encoding ?? "identity", fault: cell.fault.kind, where: cell.where, upstream: c.status === 200 ? (c.terminated ? "complete" : "failed mid-stream") : `HTTP ${c.status}`, fetchError: obs.error, ...judge({ ...obs, codec: config.codec, framed: config.framed, buffered: config.buffered, counted: config.counted }, truth) });
      });
      await pool(jobs, runtime === "node" && config.failed ? 1 : 6);
    }
    process.stdout.write(`${server.id} ${config.codec} ${config.label ?? config.tier} ${config.encoding ?? "identity"}: ${cells.length} cells\n`);
  }
}

// The server cells: the client talks to the server, the query fails after rows began.
for (const server of SERVERS) {
  const framing = (await rawRequest({ port: server.port, path: "/", body: "SELECT count() FROM system.settings WHERE name = 'framing_output_format'" })).body.toString().trim() === "1";
  const jobs = [];
  for (const codec of Object.keys(FORMATS))
    for (const [name, failure] of Object.entries(FAILURES)) {
      if (failure.expect === null || failure.expect === 60) continue;
      for (const tier of ["stream", "buffered", ...(framing ? ["framed"] : []), "stream, http_write_exception_in_output_format=1", "buffered, send_progress_in_http_headers=1"])
        for (const [runtime, run] of Object.entries(runtimes))
          for (const accept of runtime === "node" ? ["identity", null] : [null])
            jobs.push(async () => {
              const queryId = `e3m-${process.pid}-${++serial}`;
              const params = { query_id: queryId, ...settings(codec, tier.split(",")[0]), ...failure.settings, ...(tier.includes("http_write") ? { http_write_exception_in_output_format: 1 } : {}), ...(tier.includes("send_progress") ? { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: 100 } : {}) };
              const timer = failure.killAfterMs ? setTimeout(() => rawRequest({ port: server.port, path: "/", body: `KILL QUERY WHERE query_id = '${queryId}' ASYNC FORMAT TabSeparated` }), failure.killAfterMs) : null;
              const obs = await run(`http://127.0.0.1:${server.port}/${qs(params)}`, `${failure.sql} FORMAT ${FORMATS[codec]}`, 20000, accept ? { "accept-encoding": accept } : {});
              clearTimeout(timer);
              results.push({ part: "server", runtime, server: server.id, codec, tier, encoding: obs.encoding ?? (runtime === "chromium" ? "the browser's own (Content-Encoding is not exposed cross-origin)" : "identity"), fault: "server", where: name, upstream: obs.status === 200 ? "failed mid-stream" : `HTTP ${obs.status}`, tagHeaderReadable: obs.tag !== null, fetchError: obs.error, ...judge({ ...obs, codec, framed: tier === "framed", buffered: tier.startsWith("buffered") }, null), exceptionCodeHeader: obs.code });
            });
    }
  await pool(jobs, 4);
  process.stdout.write(`${server.id} server cells: ${jobs.length}\n`);
}

// ---- save: one row per distinct cell and outcome, with who saw it -------------------
// who: per runtime, the servers as letters. B is the baseline, N the newest, O the older one.
const LETTER = { baseline: "B", newest: "N", older: "O" };
const rows = new Map();
for (const r of results) {
  const same = r.readable.baseline === r.unreadable.baseline && r.readable.by === r.unreadable.by && r.readable.extra === r.unreadable.extra;
  const row = { part: r.part, tier: r.tier, encoding: r.encoding, codec: r.codec, fault: r.fault, where: r.where, upstream: r.upstream, rejected: r.fetchError !== null, outcome: r.readable.baseline, by: r.readable.by, extra: r.readable.extra, ...(same ? {} : { tagless: { outcome: r.unreadable.baseline, by: r.unreadable.by, extra: r.unreadable.extra } }) };
  const key = JSON.stringify(row);
  if (!rows.has(key)) rows.set(key, { ...row, who: {} });
  const who = rows.get(key).who;
  who[r.runtime] = [...new Set([...(who[r.runtime] ?? ""), LETTER[r.server]])].sort().join("");
}
const errors = {};
for (const r of results) if (r.fetchError) (errors[r.runtime] ??= new Set()).add(r.fetchError.replace(/\d+/g, "N"));
const direct = results.filter((r) => r.part === "server" && r.runtime === "chromium");
const out = {
  machine: machine(),
  servers: versions,
  chromium: runtimes.chromium?.version ?? null,
  undici: process.versions.undici,
  idleMs: IDLE_MS,
  acceptEncodingSent: Object.fromEntries(Object.entries(proxy.seen).map(([k, v]) => [k, [...v]])),
  fetchErrors: Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, [...v].sort()])),
  crossOrigin: { cells: direct.length, tagHeaderReadable: direct.filter((r) => r.tagHeaderReadable).length },
  // HTTP 200 with X-ClickHouse-Exception-Code set: seen where progress headers had already sent the status line.
  status200WithExceptionCodeHeader: results.filter((r) => r.part === "server" && r.upstream !== "failed mid-stream" ? false : r.exceptionCodeHeader).length,
  cells: results.length,
  rows: [...rows.values()],
};
const path = new URL(`./results/${NODE_ONLY ? "matrix-node" : "matrix"}.json`, import.meta.url).pathname;
mkdirSync(new URL("./results/", import.meta.url).pathname, { recursive: true });
// One row a line: the file is read by people too.
writeFileSync(path, `${JSON.stringify({ ...out, rows: [] }, null, 1).replace(/"rows": \[\]/, () => `"rows": [\n${out.rows.map((row) => `  ${JSON.stringify(row)}`).join(",\n")}\n ]`)}\n`);
const tally = {};
for (const r of results) tally[`${r.part} ${r.runtime} ${r.readable.baseline}`] = (tally[`${r.part} ${r.runtime} ${r.readable.baseline}`] ?? 0) + 1;
console.log(JSON.stringify(tally, null, 1), results.length);
await closeRuntimes();
proxy.close();
