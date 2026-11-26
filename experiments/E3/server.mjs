// E3, part 1: what a ClickHouse server puts on the wire when a query fails after rows
// have begun to stream. One raw socket per request, so nothing is hidden: status line,
// headers, each chunk, the zero chunk or its absence, trailers, how the connection ended.
//
//   node experiments/E3/server.mjs        # about three minutes; writes results/server.json
//
// Each (server, codec, failure, request variant) is one request. A record keeps the
// facts and the last bytes; the body is not kept.

import { rawRequest, decoded, show, SERVERS } from "./wire.mjs";
import { FORMATS, FRAMING, findBlock, unframe } from "./detect.mjs";
import { walkArrowStream } from "../E2/arrow-frame.mjs";
import { mkdirSync, writeFileSync } from "node:fs";
import { machine } from "../lib/ch.mjs";

const BASE = "SELECT number AS n, toString(cityHash64(number)) AS s";
let serial = 0;
const id = (tag) => `e3-${tag}-${process.pid}-${++serial}`;

// ---- the failures --------------------------------------------------------------
// `settings` go in the URL with the variant's. `after` runs while the query does.
export const FAILURES = {
  "throwIf at row 150 000": { sql: `${BASE}, throwIf(number = 150000) AS t FROM numbers(200000)`, settings: { max_block_size: 10000 }, expect: 395 },
  "max_execution_time = 1": { sql: `${BASE}, sleepEachRow(0.0002) AS t FROM numbers(200000)`, settings: { max_block_size: 1000, max_execution_time: 1 }, expect: 159 },
  "max_memory_usage": { sql: `${BASE}, length(repeat('x', if(number >= 150000, 1000000, 1))) AS t FROM numbers(200000)`, settings: { max_block_size: 10000, max_memory_usage: 100000000 }, expect: 241 },
  "max_result_rows, overflow throw": { sql: `${BASE} FROM numbers(200000)`, settings: { max_block_size: 10000, max_result_rows: 150000, result_overflow_mode: "throw" }, expect: 396 },
  "KILL QUERY from a second connection": { sql: `${BASE}, sleepEachRow(0.0002) AS t FROM numbers(200000)`, settings: { max_block_size: 1000 }, killAfterMs: 1200, expect: 394 },
  "http_send_timeout = 2, reader stalls 8 s": { sql: `${BASE} FROM numbers(3000000)`, settings: { max_block_size: 10000, http_send_timeout: 2 }, pauseMs: 8000, expect: null },
  // Not failures by the server's account: the limit binds and the server stops, saying nothing. L6's subject, here for contrast.
  "max_result_rows, overflow break": { sql: `${BASE} FROM numbers(200000)`, settings: { max_block_size: 10000, max_result_rows: 150000, result_overflow_mode: "break" }, expect: null, quiet: true },
  "max_execution_time = 1, overflow break": { sql: `${BASE}, sleepEachRow(0.0002) AS t FROM numbers(200000)`, settings: { max_block_size: 1000, max_execution_time: 1, timeout_overflow_mode: "break" }, expect: null, quiet: true },
  // And one that fails before the first row, and one that does not fail.
  "unknown table (before any row)": { sql: `SELECT n FROM e3_no_such_table`, settings: {}, expect: 60 },
  "no failure": { sql: `${BASE} FROM numbers(200000)`, settings: { max_block_size: 10000 }, expect: null, quiet: true },
};

// ---- the request variants --------------------------------------------------------
const VARIANTS = {
  "default": {},
  "wait_end_of_query=1": { params: { wait_end_of_query: 1 } },
  "buffer_size=100 MB": { params: { buffer_size: 100000000 } },
  "http_write_exception_in_output_format=1": { params: { http_write_exception_in_output_format: 1 } },
  "send_progress_in_http_headers=1": { params: { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: 100 } },
  "send_progress_in_http_headers=1, wait_end_of_query=1": { params: { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: 100, wait_end_of_query: 1 } },
  "Accept-Encoding: gzip": { encoding: "gzip" },
  "Accept-Encoding: zstd": { encoding: "zstd" },
  "Accept-Encoding: gzip, enable_http_compression=0": { encoding: "gzip", params: { enable_http_compression: 0 } },
  [`framing_output_format=${FRAMING}`]: { params: { framing_output_format: FRAMING }, framed: true },
  [`framing_output_format=${FRAMING}, gzip`]: { params: { framing_output_format: FRAMING }, framed: true, encoding: "gzip" },
  "readonly=1 user, wait_end_of_query=1": { params: { wait_end_of_query: 1 }, user: "e3ro" },
  "readonly=1 user": { user: "e3ro" },
};

const query = (params) => Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
const post = (server, sql, params = {}, headers = {}) => rawRequest({ port: server.port, path: `/?${query(params)}`, body: sql, headers });
const text = async (server, sql, params) => (await post(server, sql, params)).body.toString().trim();

async function one(server, codec, failureName, variantName) {
  const failure = FAILURES[failureName];
  const variant = VARIANTS[variantName];
  const readonly = variant.user !== undefined;
  const queryId = id("q");
  // A readonly=1 user may change no setting, so there the query's own SETTINGS clause is not available either:
  // the failure has to come from the query (throwIf) or from the profile. Only throwIf and the controls run there.
  const params = { query_id: queryId, ...(readonly ? {} : { max_threads: 1, ...failure.settings }), ...(codec === "arrow" && !readonly ? { output_format_arrow_compression_method: "none" } : {}), ...variant.params };
  const headers = { ...(variant.encoding ? { "Accept-Encoding": variant.encoding } : {}), ...(variant.user ? { "X-ClickHouse-User": variant.user } : {}) };
  let killed = null;
  const timer = failure.killAfterMs ? setTimeout(async () => (killed = (await post(server, `KILL QUERY WHERE query_id = '${queryId}' ASYNC FORMAT TabSeparated`)).status), failure.killAfterMs) : null;
  const r = await rawRequest({ port: server.port, path: `/?${query(params)}`, body: `${failure.sql} FORMAT ${FORMATS[codec]}`, headers, pauseMs: failure.pauseMs ?? 0 });
  clearTimeout(timer);

  const header = (name) => r.headers.find(([k]) => k === name)?.[1] ?? null;
  const encoding = header("content-encoding");
  const body = decoded(r.body, encoding);
  const tag = header("x-clickhouse-exception-tag");
  const block = findBlock(body.bytes, tag);
  const tail = body.bytes.toString("latin1");
  const plainException = /Code: \d+\. DB::Exception: [^\n]*\n$/.test(tail) && !block;
  const record = {
    server: server.id,
    codec,
    failure: failureName,
    variant: variantName,
    status: r.status,
    exceptionCodeHeader: header("x-clickhouse-exception-code"),
    tagHeader: tag !== null,
    contentEncoding: encoding,
    chunked: r.chunked,
    contentLength: header("content-length"),
    chunks: r.chunks.length,
    zeroChunk: r.terminated,
    trailers: r.trailers,
    connectionEnd: r.end,
    progressHeaders: r.headers.filter(([k]) => k === "x-clickhouse-progress").length,
    summaryResultRows: (() => {
      try {
        return JSON.parse(header("x-clickhouse-summary")).result_rows;
      } catch {
        return null;
      }
    })(),
    wireBytes: r.body.length,
    bodyBytes: body.bytes.length,
    compressedStreamFinished: encoding ? body.complete : null,
    block: block ? { wellFormed: block.message !== null, lengthOk: block.lengthOk, precededBy: body.bytes.length ? show(body.bytes.subarray(0, block.at), 12) : "" } : null,
    plainExceptionAtEnd: plainException,
    exceptionInBody: /Code: (\d+)\. DB::Exception/.exec(tail.slice(-3000))?.[1] ?? null,
    headersAtMs: r.headersAtMs === null ? null : Math.round(r.headersAtMs),
    endAtMs: Math.round(r.endAtMs),
    killStatus: killed,
    tail: show(body.bytes, 110),
  };
  // What the format's own stream looks like where the server stopped writing it.
  let payload = block ? body.bytes.subarray(0, block.at) : body.bytes;
  if (variant.framed && r.status === 200) {
    const frame = unframe(body.bytes);
    record.frame = { packets: frame.packets, last: frame.last, bad: frame.bad, exception: frame.exception !== null, progressResultRows: frame.progress?.result_rows ?? null };
    payload = Buffer.from(frame.payload);
  }
  record.payloadBytes = payload.length;
  if (codec === "arrow" && r.status === 200) {
    const walk = walkArrowStream(payload);
    record.arrow = { walk: walk.end, batches: walk.messages.filter((m) => m.kind === "batch").length };
  }
  if (codec === "json" && r.status === 200) {
    const last = payload.toString("latin1").trimEnd().split("\n").at(-1);
    record.jsonLastLine = show(Buffer.from(last), 60);
    // http_write_exception_in_output_format: the exception arrives as a row of the format, one string wide.
    record.exceptionAsRow = /^\["Code: \d+\. DB::Exception: .*"\]$/.test(last);
  }
  return record;
}

/** The things about a response that decide how a client can tell. Records that agree on these are one row of a table. */
export const signature = (x) =>
  [
    `HTTP ${x.status}`,
    x.exceptionCodeHeader ? `code header ${x.exceptionCodeHeader}` : "no code header",
    x.status === 200 ? (x.frame ? (x.frame.exception ? "exception packet last" : x.frame.bad ? `framing broken: ${x.frame.bad}` : `last packet ${x.frame.last}`) : x.block ? (x.block.wellFormed && x.block.lengthOk ? "exception block" : "exception block, malformed") : x.exceptionAsRow ? "exception as a one-cell row of the format" : x.plainExceptionAtEnd ? "exception as bare text" : x.exceptionInBody ? "exception inside the format" : "no exception in body") : "exception body",
    x.chunked ? (x.zeroChunk ? "chunked, terminated" : "chunked, NOT terminated") : x.contentLength !== null ? "content-length" : "no length",
    `connection ${x.connectionEnd}`,
    ...(x.arrow ? [`Arrow walk "${x.arrow.walk}"`] : []),
    ...(x.contentEncoding ? [x.compressedStreamFinished ? `${x.contentEncoding} finished` : `${x.contentEncoding} NOT finished`] : []),
  ].join("; ");

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = { machine: machine(), servers: {}, readonly: {}, records: [] };
  for (const server of SERVERS) {
    out.servers[server.id] = { label: server.label, version: await text(server, "SELECT version()") };
    const names = ["wait_end_of_query", "http_wait_end_of_query", "http_response_buffer_size", "http_write_exception_in_output_format", "send_progress_in_http_headers", "enable_http_compression", "framing_output_format", "cancel_http_readonly_queries_on_client_close", "http_send_timeout", "output_format_arrow_compression_method"];
    out.servers[server.id].settings = Object.fromEntries((await text(server, `SELECT name, value FROM system.settings WHERE name IN (${names.map((x) => `'${x}'`).join(", ")}) FORMAT TabSeparated`)).split("\n").map((line) => line.split("\t")));
    await post(server, "CREATE USER IF NOT EXISTS e3ro SETTINGS readonly = 1");
    await post(server, "GRANT SELECT ON *.* TO e3ro");
    // What a readonly=1 identity may put in the URL. A value equal to the current one is not a change, so each is the non-default.
    const tries = { wait_end_of_query: 1, buffer_size: 1000000, http_wait_end_of_query: 1, http_response_buffer_size: 1000000, http_write_exception_in_output_format: 1, send_progress_in_http_headers: 1, enable_http_compression: 0, framing_output_format: FRAMING, output_format_arrow_compression_method: "none", max_result_rows: 10, result_overflow_mode: "break", cancel_http_readonly_queries_on_client_close: 1, query_id: id("ro"), default_format: "JSONCompactEachRowWithNamesAndTypes" };
    out.readonly[server.id] = {};
    for (const [name, value] of Object.entries(tries)) {
      const r = await post(server, "SELECT 1", { [name]: value }, { "X-ClickHouse-User": "e3ro" });
      out.readonly[server.id][name] = r.status === 200 ? "accepted" : `refused (${/\(([A-Z_]+)\)/.exec(r.body.toString())?.[1] ?? r.status})`;
    }
    console.log(server.label, out.servers[server.id].version, JSON.stringify(out.readonly[server.id]));
  }

  const jobs = [];
  for (const server of SERVERS)
    for (const codec of Object.keys(FORMATS))
      for (const failureName of Object.keys(FAILURES))
        for (const variantName of Object.keys(VARIANTS)) {
          if (VARIANTS[variantName].framed && out.servers[server.id].settings.framing_output_format === undefined) continue;
          if (VARIANTS[variantName].user && !["throwIf at row 150 000", "unknown table (before any row)", "no failure"].includes(failureName)) continue;
          // The stalled reader holds megabytes; a few variants are enough.
          if (FAILURES[failureName].pauseMs && !["default", "Accept-Encoding: gzip", `framing_output_format=${FRAMING}`, "wait_end_of_query=1"].includes(variantName)) continue;
          jobs.push([server, codec, failureName, variantName]);
        }
  // Four at a time on each server: the timed failures are waits, not work.
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next++];
      out.records.push(await one(...job));
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  out.records.sort((a, b) => (a.server + a.codec + a.failure + a.variant < b.server + b.codec + b.failure + b.variant ? -1 : 1));
  // Kept: one group per distinct outcome, with who had it and one whole record as the example.
  const groups = new Map();
  for (const x of out.records) {
    const key = JSON.stringify([x.failure, x.variant, signature(x), x.summaryResultRows, x.frame?.progressResultRows ?? null]);
    if (!groups.has(key)) groups.set(key, { failure: x.failure, variant: x.variant, signature: signature(x), summaryResultRows: x.summaryResultRows, progressResultRows: x.frame?.progressResultRows ?? null, who: [], example: x });
    groups.get(key).who.push(`${x.server}/${x.codec}`);
  }
  const blocks = out.records.filter((x) => x.block);
  const kept = {
    machine: out.machine,
    servers: out.servers,
    readonly: out.readonly,
    requests: out.records.length,
    // Over every request: the things that never varied.
    always: {
      tagHeaderPresent: out.records.every((x) => x.tagHeader),
      trailers: out.records.filter((x) => x.trailers.length).length,
      connectionEnd: [...new Set(out.records.map((x) => x.connectionEnd))],
      exceptionBlocks: blocks.length,
      exceptionBlocksWellFormedWithRightLength: blocks.filter((x) => x.block.wellFormed && x.block.lengthOk).length,
      progressHeadersSeen: out.records.filter((x) => x.progressHeaders > 0).length,
    },
    groups: [],
  };
  // One group a line.
  mkdirSync(new URL("./results/", import.meta.url).pathname, { recursive: true });
  writeFileSync(new URL("./results/server.json", import.meta.url).pathname, `${JSON.stringify(kept, null, 1).replace(/"groups": \[\]/, () => `"groups": [\n${[...groups.values()].map((g) => `  ${JSON.stringify(g)}`).join(",\n")}\n ]`)}\n`);
  for (const g of groups.values()) console.log(`${g.failure} | ${g.variant} | ${g.signature}\n      ${g.who.length === SERVERS.length * 3 ? "all" : g.who.join(" ")}`);
  console.log(`${out.records.length} requests`);
}
