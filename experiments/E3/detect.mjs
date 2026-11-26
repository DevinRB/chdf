// Spec §9.4, as written, in order, applied to what a client holds after one request:
// the status, the headers it could read, the body bytes fetch delivered, and whether
// fetch itself gave up. Then, separately, the additional checks the experiment tries.
//
// Experiment code: this is what E3 measures, not the library's transport. The Arrow
// framing walk and the RowBinary decoder are E2's (experiments/E2), imported as they are.
//
// How each step was read where the text leaves room:
//   1  status >= 400.
//   2  framed mode (JSONEachPacketBase64): a packet named `exception`. As written the
//      step asks for nothing else, so a framed stream with no terminal packet passes it.
//   3  the exception block, found by the tag of the X-ClickHouse-Exception-Tag header.
//      With the header unreadable, a complete block at the end of the body, by structure.
//   4  the stream does not end as its format requires:
//        ArrowStream                            E2's framing walk does not end in the marker
//        RowBinaryWithNamesAndTypes             E2's decoder throws (the payload ends inside a row)
//        JSONCompactEachRowWithNamesAndTypes    a line is not a JSON array, the last line has no
//                                               newline, or the two header lines are missing
//        a framed stream                        a line is not a packet, or a payload is not base64
//   5  is not a check: it is a request setting (wait_end_of_query=1), and its responses
//      go through steps 1 to 4 like any other.
// A rejected fetch is not one of the steps. It is reported as its own class.

import { walkArrowStream } from "../E2/arrow-frame.mjs";
import { decodeRowBinary } from "../E2/rowbinary.mjs";

export const FORMATS = { arrow: "ArrowStream", rowbinary: "RowBinaryWithNamesAndTypes", json: "JSONCompactEachRowWithNamesAndTypes" };
export const FRAMING = "JSONEachPacketBase64";

const latin1 = (b) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString("latin1");
const utf8 = new TextDecoder("utf-8", { fatal: false });
const OPEN = "\r\n__exception__\r\n";

/**
 * The exception block the HTTP interface appends to a response it had already begun:
 *   \r\n__exception__\r\n<tag>\r\n<message>\n<length> <tag>\r\n__exception__\r\n
 * where <length> is the byte length of <message> with its newline.
 * With a tag: the first place the opening line and the tag occur. Without: a whole block at the end.
 * @returns {null | { at: number, tag: string, message: string | null, lengthOk: boolean }}
 */
export function findBlock(bytes, tag) {
  const text = latin1(bytes);
  if (tag) {
    const at = text.indexOf(OPEN + tag + "\r\n");
    if (at < 0) return null;
    const rest = text.slice(at + OPEN.length + tag.length + 2);
    const close = `${tag}${OPEN}`;
    const m = rest.endsWith(close) ? /^([\s\S]*\n)(\d+) $/.exec(rest.slice(0, -close.length)) : null;
    if (!m) return { at, tag, message: null, lengthOk: false };
    return { at, tag, message: m[1], lengthOk: Number(m[2]) === m[1].length };
  }
  if (!text.endsWith(OPEN)) return null;
  const m = /\r\n__exception__\r\n([A-Za-z0-9]{8,32})\r\n([\s\S]*?\n)(\d+) \1\r\n__exception__\r\n$/.exec(text);
  if (!m) return null;
  return { at: m.index, tag: m[1], message: m[2], lengthOk: Number(m[3]) === m[2].length };
}

/**
 * A JSONEachPacketBase64 stream as the packets it holds.
 * @returns {{ payload: Uint8Array, exception: string | null, bad: string | null, last: string | null, progress: Record<string, string> | null, packets: number }}
 */
export function unframe(bytes) {
  const lines = latin1(bytes).split("\n");
  const out = { payload: new Uint8Array(0), exception: null, bad: null, last: null, progress: null, packets: 0 };
  if (lines.pop() !== "") out.bad = "the last line has no newline";
  const parts = [];
  for (const line of lines) {
    let packet;
    try {
      packet = JSON.parse(line);
    } catch {
      out.bad ??= "a line is not JSON";
      break;
    }
    if (packet === null || typeof packet !== "object" || typeof packet.packet !== "string" || !(packet.packet in packet)) {
      out.bad ??= "a line is not a packet";
      break;
    }
    out.packets++;
    out.last = packet.packet;
    if (packet.packet === "exception") {
      out.exception = String(packet.exception);
      break;
    }
    if (packet.packet === "progress") out.progress = packet.progress;
    if (packet.packet === "data" || packet.packet === "totals" || packet.packet === "extremes") {
      // As strict as atob: Buffer.from would skip a damaged character without a word.
      if (typeof packet.data !== "string" || packet.data.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(packet.data)) {
        out.bad ??= "a payload is not base64";
        break;
      }
      if (packet.packet === "data") parts.push(Buffer.from(packet.data, "base64"));
    }
  }
  out.payload = new Uint8Array(Buffer.concat(parts));
  return out;
}

/** Rows in an Arrow stream, from the `length` field of each record batch message. No decoding. */
export function arrowRows(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rows = 0;
  for (const m of walkArrowStream(bytes).messages) {
    if (m.kind !== "batch") continue;
    const meta = m.at + 8;
    const table = meta + view.getUint32(meta, true);
    const vtable = table - view.getInt32(table, true);
    const header = table + view.getUint16(vtable + 4 + 2 * 2, true);
    const batch = header + view.getUint32(header, true);
    const batchVtable = batch - view.getInt32(batch, true);
    rows += Number(view.getBigInt64(batch + view.getUint16(batchVtable + 4, true), true));
  }
  return rows;
}

/** Step 4 for one format. Returns the reason the payload does not end as the format requires, or null. Also the rows and, where asked, each row's arity and the count column. */
export function structural(codec, payload) {
  if (codec === "arrow") {
    const walk = walkArrowStream(payload);
    if (walk.end !== "eos") return { bad: `Arrow framing ends "${walk.end}", not in the end-of-stream marker` };
    const first = walk.messages.find((m) => m.kind === "batch");
    // The count column is the last one, a UInt64 with no compression: its values are the last buffer of the body.
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return { bad: null, rows: arrowRows(payload), lastUInt64OfFirstBatch: first && first.bodyLength >= 8 ? Number(view.getBigUint64(first.next - 8, true)) : null };
  }
  if (codec === "rowbinary") {
    try {
      const table = decodeRowBinary(payload);
      if (!(table.names.length > 0)) return { bad: "RowBinary: no header" };
      const last = table.columns.at(-1);
      return { bad: null, rows: table.rows, lastUInt64OfFirstBatch: last.data instanceof BigUint64Array && last.data.length ? Number(last.data[0]) : null };
    } catch (e) {
      return { bad: String(e.message).slice(0, 80) };
    }
  }
  const text = utf8.decode(payload);
  const lines = text.split("\n");
  if (lines.pop() !== "") return { bad: "JSON: the last line has no newline" };
  if (lines.length < 2) return { bad: "JSON: the names and types lines are missing" };
  const rows = [];
  for (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      return { bad: "JSON: a line does not parse" };
    }
    if (!Array.isArray(row)) return { bad: "JSON: a line is not an array" };
    rows.push(row);
  }
  const width = rows[0].length;
  return { bad: null, rows: rows.length - 2, ragged: rows.some((row) => row.length !== width), lastUInt64OfFirstBatch: rows.length > 2 ? Number(rows[2].at(-1)) : null };
}

/**
 * @param obs  { status, tag, summary, bytes, error, hung, codec, framed, counted }
 *   tag      the X-ClickHouse-Exception-Tag header, or null when the client could not read it
 *   summary  the X-ClickHouse-Summary header parsed, or null
 *   error    what fetch rejected with, or null
 *   hung     the harness gave up waiting for bytes
 *   counted  the query carries `count() OVER ()` as its last column
 * @returns  { step, why, fetchRejected, hung, shape } where step is 1 to 4 or null
 */
export function detect(obs) {
  const base = { step: null, why: null, fetchRejected: obs.error !== null, hung: !!obs.hung, shape: null, frame: null };
  if (obs.status >= 400) return { ...base, step: 1, why: `HTTP ${obs.status}` };
  let payload = obs.bytes;
  if (obs.framed) {
    const frame = unframe(obs.bytes);
    base.frame = { last: frame.last, progress: frame.progress, packets: frame.packets };
    if (frame.exception !== null) return { ...base, step: 2, why: "exception packet" };
    if (frame.bad) return { ...base, step: 4, why: `framing: ${frame.bad}` };
    payload = frame.payload;
  } else {
    const block = findBlock(obs.bytes, obs.tag);
    if (block) return { ...base, step: 3, why: obs.tag ? (block.message === null ? "exception block by tag, its end missing" : block.lengthOk ? "exception block by tag" : "exception block by tag, length line wrong") : block.lengthOk ? "exception block by structure" : "exception block by structure, length line wrong" };
  }
  const shape = structural(obs.codec, payload);
  if (shape.bad) return { ...base, step: 4, why: shape.bad };
  return { ...base, shape };
}

/** The additional checks, each named, in the order tried. Returns the first that fires, or null. */
export const EXTRA = {
  // Bytes stopped arriving for longer than a stated time. §9.4 has no clock.
  "idle timeout": (obs) => !!obs.hung,
  // JSON: every row has as many cells as the names line.
  "row arity (JSON)": (obs, d) => obs.codec === "json" && !!d.shape?.ragged,
  // Framed: the last packet is `progress` and carries result_rows; the rows received are that many.
  "terminal progress packet, and its result_rows": (obs, d) => !!obs.framed && (d.frame?.last !== "progress" || d.frame.progress?.result_rows === undefined || Number(d.frame.progress.result_rows) !== d.shape?.rows),
  // Buffered (wait_end_of_query=1): X-ClickHouse-Summary is written after the query ran; its result_rows are the rows.
  "rows against X-ClickHouse-Summary": (obs, d) => !!obs.buffered && obs.summary?.result_rows !== undefined && Number(obs.summary.result_rows) !== d.shape?.rows,
  // The query carries count() OVER () as its last column: the rows received are that many.
  "rows against a count column": (obs, d) => !!obs.counted && d.shape !== null && d.shape.lastUInt64OfFirstBatch !== d.shape.rows,
};

/**
 * One cell's verdict.
 * @param truth  the bytes a complete answer hands the decoder, or null when the query failed and no answer is right
 * @returns {{ baseline: string, by: string | null, extra: string | null }}
 *   baseline: "step 1" .. "step 4" | "fetch rejected" | "hang" | "intact" | "MISSED"
 *   extra:    for a hang or a miss, the first additional check that catches it, or null
 */
export function verdict(obs, truth) {
  // The stream never ended, so nothing that waits for its end ran. §9.4 has no clock; the harness's is the additional check.
  if (obs.hung) return { baseline: "hang", by: null, extra: "idle timeout" };
  const d = detect(obs);
  if (d.step !== null) return { baseline: `step ${d.step}`, by: d.why, extra: null };
  if (obs.error !== null) return { baseline: "fetch rejected", by: obs.error, extra: null };
  // What the decoder would be handed: under framing, the data packets' payload; a damaged progress packet harms no row.
  const got = obs.framed ? unframe(obs.bytes).payload : obs.bytes;
  const intact = truth !== null && got.length === truth.length && Buffer.compare(Buffer.from(got), Buffer.from(truth)) === 0;
  const extra = Object.entries(EXTRA).find(([, check]) => check(obs, d))?.[0] ?? null;
  if (intact) return { baseline: "intact", by: null, extra };
  return { baseline: "MISSED", by: `${d.shape?.rows} rows accepted as complete`, extra };
}
