// O-10: is the Arrow end-of-stream marker reliable enough that its absence
// signals failure? Four questions, each of which can come out either way:
//
//   1. Does the engine write the marker when a query succeeds?
//   2. Cut a complete stream at many offsets. Does each reader notice, or does
//      it return fewer rows without a word?
//   3. Is "the last eight bytes are the marker" a sound check? Is a walk over
//      the message framing?
//   4. What do the two fallback formats do under the same cut?
//
// Also: what the embedded engine leaves behind when a query fails after it has
// produced rows. Writes results/eos.json.

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { Session } from "chdb";
import * as flechette from "@uwdata/flechette";
import * as arrowjs from "apache-arrow";
import { walkArrowStream, endsWithMarker } from "./arrow-frame.mjs";
import { decodeRowBinary } from "./rowbinary.mjs";
import { parseJson } from "./json.mjs";
import { FORMATS, SEED, dataDir, createTable } from "./gen.mjs";

const N = 100000;
const out = {};
const session = new Session();
const tally = (map, key) => (map[key] = (map[key] ?? 0) + 1);

async function bytesOf(sql, format) {
  return (await session.queryAsync(sql, { format })).bytes();
}

// --- 1. The marker on success -------------------------------------------------
{
  const cases = {
    "no rows": [`SELECT number, toString(number) AS s FROM numbers(10) WHERE number > 100`, "ArrowStream"],
    "one row": [`SELECT 1 AS x, 'a' AS s`, "ArrowStream"],
    "many batches": [`SELECT number, toString(number) AS s FROM numbers(500000) SETTINGS max_block_size = 1000`, "ArrowStream"],
    "lz4 (the engine's default)": [`SELECT number, toString(number) AS s FROM numbers(100000)`, "ArrowStream"],
    "zstd": [`SELECT number, toString(number) AS s FROM numbers(100000) SETTINGS output_format_arrow_compression_method = 'zstd'`, "ArrowStream"],
    "dictionary": [`SELECT toLowCardinality(toString(number % 7)) AS s FROM numbers(100000) SETTINGS output_format_arrow_low_cardinality_as_dictionary = 1, max_block_size = 5000`, "ArrowStream"],
  };
  out.markerOnSuccess = {};
  for (const [name, [sql, format]] of Object.entries(cases)) {
    const bytes = await bytesOf(sql, format);
    const walk = walkArrowStream(bytes);
    out.markerOnSuccess[name] = { bytes: bytes.length, messages: walk.messages.length, kinds: walk.messages.reduce((m, x) => (tally(m, x.kind), m), {}), end: walk.end };
  }
  for (const file of [`arrow-${N}`, `arrow_default-${N}`, "arrow-1000000", "arrow_default-1000000"]) {
    if (!existsSync(`${dataDir}${file}.bin`)) continue;
    const bytes = readFileSync(`${dataDir}${file}.bin`);
    const walk = walkArrowStream(bytes);
    out.markerOnSuccess[`dataset ${file}`] = { bytes: bytes.length, messages: walk.messages.length, kinds: walk.messages.reduce((m, x) => (tally(m, x.kind), m), {}), end: walk.end };
  }
  console.log("marker on success:", JSON.stringify(Object.fromEntries(Object.entries(out.markerOnSuccess).map(([k, v]) => [k, v.end]))));
}

// --- 2 and 3. Cuts --------------------------------------------------------------
const complete = readFileSync(`${dataDir}arrow-${N}.bin`);
const frame = walkArrowStream(complete);

/** What a reader does with the first `k` bytes: how it ended and how many rows it returned. */
const READERS = {
  "flechette tableFromIPC": (bytes) => {
    const table = flechette.tableFromIPC(bytes, { useBigInt: true, useDecimalInt: true });
    const rows = table.numRows;
    if (rows) table.at(0), table.at(rows - 1);
    return rows;
  },
  "apache-arrow tableFromIPC": (bytes) => {
    const table = arrowjs.tableFromIPC(bytes);
    const rows = table.numRows;
    if (rows) table.get(0).toArray(), table.get(rows - 1).toArray();
    return rows;
  },
  "apache-arrow RecordBatchReader (async, 64 KiB chunks)": async (bytes) => {
    const reader = await arrowjs.RecordBatchReader.from(
      (async function* () {
        for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536);
      })(),
    );
    let rows = 0;
    let last;
    for await (const batch of reader) (rows += batch.numRows), (last = batch);
    if (last?.numRows) last.get(last.numRows - 1).toArray();
    return rows;
  },
};

async function outcome(read, bytes) {
  try {
    const rows = await read(bytes);
    return rows === N ? "silent, all rows" : "silent, fewer rows";
  } catch {
    return "throws";
  }
}

{
  // Where to cut: every message boundary and its neighbours, around the marker, and a seeded spread.
  const cuts = new Map();
  const add = (k, where) => k >= 0 && k < complete.length && !cuts.has(k) && cuts.set(k, where);
  for (const m of frame.messages) {
    add(m.next, m.next === frame.at ? "after the last batch: only the marker is missing" : "on a message boundary");
    add(m.at + 8 + m.metaLength, "between a message's metadata and its body");
    for (const d of [-1, 1, 4, 8]) add(m.next + d, "near a message boundary");
  }
  add(complete.length - 4, "inside the marker");
  add(complete.length - 1, "inside the marker");
  add(0, "empty");
  let state = SEED;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 2 ** 32);
  for (let i = 0; i < 300; i++) add(Math.floor(random() * complete.length), "inside a message (seeded random)");

  const table = {};
  const walkTable = {};
  const naive = { "says complete": 0, "says cut": 0 };
  for (const [k, where] of cuts) {
    const bytes = complete.slice(0, k);
    table[where] ??= { cuts: 0 };
    table[where].cuts++;
    for (const [name, read] of Object.entries(READERS)) tally((table[where][name] ??= {}), await outcome(read, bytes));
    tally((walkTable[where] ??= {}), walkArrowStream(bytes).end);
    naive[endsWithMarker(bytes) ? "says complete" : "says cut"]++;
  }
  const whole = {};
  for (const [name, read] of Object.entries(READERS)) whole[name] = await outcome(read, complete);
  out.cuts = { stream: `arrow-${N}.bin`, bytes: complete.length, messages: frame.messages.length, totalCuts: cuts.size, completeStream: { ...whole, walk: frame.end, lastEightBytes: endsWithMarker(complete) ? "says complete" : "says cut" }, readers: table, walk: walkTable, lastEightBytes: naive };
  for (const [where, row] of Object.entries(table)) console.log(where, JSON.stringify(row), "walk", JSON.stringify(walkTable[where]));
}

// --- 3. A cut that ends in the marker's bytes ---------------------------------------
{
  // 4294967295 as a 64-bit integer is FF FF FF FF 00 00 00 00 on the wire: the marker.
  const bytes = await bytesOf(`SELECT toInt64(4294967295) AS x FROM numbers(1000) SETTINGS output_format_arrow_compression_method = 'none'`, "ArrowStream");
  const walk = walkArrowStream(bytes);
  const batch = walk.messages.find((m) => m.kind === "batch");
  // Cut inside the batch body, right after the tenth value.
  const body = batch.at + 8 + batch.metaLength;
  let first = -1;
  for (let k = body; k + 8 <= batch.next; k++) if (endsWithMarker(bytes.subarray(0, k + 8))) { first = k; break; }
  const k = first + 8 * 10;
  const cut = bytes.slice(0, k);
  const readers = {};
  for (const [name, read] of Object.entries(READERS)) {
    try {
      readers[name] = `silent, ${await read(cut)} rows of 1000`;
    } catch {
      readers[name] = "throws";
    }
  }
  out.forgedMarker = { query: "SELECT toInt64(4294967295) AS x FROM numbers(1000)", streamBytes: bytes.length, cutAt: k, lastEightBytes: endsWithMarker(cut) ? "says complete (wrong)" : "says cut", walk: walkArrowStream(cut).end, readers };
  console.log("forged marker:", JSON.stringify(out.forgedMarker));

  // The same in the benchmark dataset, unconstructed: how many cut points end in the marker's bytes?
  let natural = 0;
  for (let k = 8; k < complete.length; k++) if (complete[k - 1] === 0 && complete[k - 8] === 0xff && endsWithMarker(complete.subarray(0, k))) natural++;
  out.forgedMarker.cutPointsInDatasetEndingInMarkerBytes = natural;
}

// --- An exception appended to a cut stream, as the HTTP interface does -------------
{
  // The server is not here; this simulates its documented behaviour: output stops
  // and the exception text follows in the same body.
  const text = new TextEncoder().encode("\r\n__exception__\r\nPU1FNUFH98\r\nCode: 395. DB::Exception: Value passed to 'throwIf' function is non-zero: while executing 'FUNCTION throwIf'. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.11.1.1)\r\n197 PU1FNUFH98\r\n__exception__\r\n");
  const ends = {};
  let state = SEED ^ 0x5a5a;
  const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 2 ** 32);
  const cuts = [...frame.messages.map((m) => m.next), ...Array.from({ length: 300 }, () => Math.floor(random() * complete.length))];
  for (const k of cuts) {
    const bytes = new Uint8Array(k + text.length);
    bytes.set(complete.subarray(0, k));
    bytes.set(text, k);
    tally(ends, walkArrowStream(bytes).end);
  }
  out.exceptionAppended = { simulated: true, cuts: cuts.length, walk: ends };
  console.log("exception text appended:", JSON.stringify(ends));
}

// --- What the embedded engine leaves when a query fails after producing rows ------
{
  const path = `${dataDir}failed.arrow`;
  rmSync(path, { force: true });
  const sql = `SELECT number, throwIf(number = 150000) AS t FROM numbers(200000) INTO OUTFILE '${path}' TRUNCATE FORMAT ArrowStream SETTINGS max_block_size = 10000, max_threads = 1, output_format_arrow_compression_method = 'none'`;
  let error = null;
  try {
    session.query(sql, "Null");
  } catch (e) {
    error = String(e.message ?? e).split("\n")[0].slice(0, 160);
  }
  const record = { query: "SELECT number, throwIf(number = 150000) FROM numbers(200000) INTO OUTFILE ... FORMAT ArrowStream, max_block_size 10000", error };
  if (existsSync(path)) {
    const bytes = readFileSync(path);
    const walk = walkArrowStream(bytes);
    Object.assign(record, { fileBytes: bytes.length, batches: walk.messages.filter((m) => m.kind === "batch").length, walk: walk.end, lastEightBytes: endsWithMarker(bytes) ? "marker" : "no marker" });
    if (bytes.length) {
      try {
        record.flechette = `silent, ${flechette.tableFromIPC(bytes).numRows} rows`;
      } catch (e) {
        record.flechette = `throws: ${e.message}`;
      }
    }
  } else record.file = "not created";
  out.engineFailure = record;
  console.log("engine failure:", JSON.stringify(record));
}

// --- 4. The fallback formats under a cut ---------------------------------------------
{
  const half = N / 2;
  createTable(session, N);
  const formats = {};
  for (const [format, decode] of [
    ["rowbinary", (b) => decodeRowBinary(b).rows],
    ["json", (b) => parseJson(b).rows.length - 2],
  ]) {
    const whole = readFileSync(`${dataDir}${format}-${N}.bin`);
    // The first half of the rows, exported on its own, is a prefix of the whole export: a cut on a row boundary.
    const [, select, name, settings] = /^(.*) FORMAT (\w+)(?: (SETTINGS .*))?$/s.exec(FORMATS[format](N));
    const prefix = await bytesOf(`${select} LIMIT ${half} ${settings ?? ""}`, name);
    const isPrefix = prefix.length < whole.length && Buffer.compare(Buffer.from(prefix), whole.subarray(0, prefix.length)) === 0;
    let onBoundary;
    try {
      onBoundary = `silent, ${decode(whole.slice(0, prefix.length))} rows of ${N}`;
    } catch (e) {
      onBoundary = `throws: ${e.message}`;
    }
    const inside = {};
    let state = SEED ^ 0x1234;
    const random = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0), state / 2 ** 32);
    for (let i = 0; i < 200; i++) {
      const k = 1000 + Math.floor(random() * (whole.length - 1000));
      try {
        const rows = decode(whole.slice(0, k));
        tally(inside, rows === N ? "silent, all rows" : "silent, fewer rows");
      } catch {
        tally(inside, "throws");
      }
    }
    formats[format] = { halfExportIsPrefixOfWhole: isPrefix, cutOnRowBoundary: onBoundary, cutsAtSeededRandomOffsets: inside };
  }
  out.fallbackFormats = formats;
  console.log("fallback formats:", JSON.stringify(formats));
}

mkdirSync(new URL("./results/", import.meta.url).pathname, { recursive: true });
writeFileSync(new URL("./results/eos.json", import.meta.url).pathname, JSON.stringify(out, null, 2) + "\n");
