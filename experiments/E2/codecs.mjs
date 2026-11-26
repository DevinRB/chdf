// The codecs under test behind one interface, and the canonical form that the
// checksum compares them in. Runs in Node and, bundled, in a browser.
//
// Each codec has two stages, and the benchmark times them cumulatively:
//
//   open(bytes, types)  "columns": every column is addressable without reading
//                       the payload again. What that costs differs by nature:
//                         Arrow      views over the payload; nothing is copied
//                         RowBinary  one pass over every row; numbers land in
//                                    typed arrays, strings stay as [start, length]
//                         JSON       TextDecoder and JSON.parse: every value is
//                                    already a JS value, but in rows, not columns
//   values(opened)      "values": one contiguous typed array per numeric column
//                       (BigInt64Array for 64-bit integers, decimals and ticks,
//                       except where noted), and every string a JS string.
//                         Arrow      column.toArray() on every column
//                         RowBinary  strings() on every string column
//                         JSON       rows to columns; exact text to BigInt
//                                    ("json") or left as text ("json-text")
//                       The "+batch" variants differ only here: strings.mjs
//                       decodes a column's strings with one TextDecoder call.

import * as flechette from "@uwdata/flechette";
import * as arrowjs from "apache-arrow";
import { decodeRowBinary } from "./rowbinary.mjs";
import { parseJson, jsonColumns } from "./json.mjs";
import { stringsFromOffsets, stringsFromPairs } from "./strings.mjs";

const walk = (column, visit) => {
  visit(column);
  if (column.child) walk(column.child, visit);
  for (const each of column.children ?? []) walk(each, visit);
};

const FLECHETTE = { useBigInt: true, useDecimalInt: true, useDate: false };

export const CODECS = {
  json: {
    format: "json",
    label: "JSON, exact values to BigInt",
    open: (bytes) => parseJson(bytes),
    values: (parsed, types) => jsonColumns(parsed, types, { exact: "bigint" }),
  },
  "json-text": {
    format: "json",
    label: "JSON, exact values left as text",
    open: (bytes) => parseJson(bytes),
    values: (parsed, types) => jsonColumns(parsed, types, { exact: "text" }),
  },
  rowbinary: {
    format: "rowbinary",
    label: "RowBinary, this experiment's decoder",
    open: (bytes) => decodeRowBinary(bytes),
    values: (table) => {
      const strings = [];
      for (const column of table.columns) walk(column, (c) => c.strings && strings.push(c.strings()));
      return strings;
    },
  },
  "arrow-flechette": {
    format: "arrow",
    label: "ArrowStream, Flechette",
    open: (bytes) => flechette.tableFromIPC(bytes, FLECHETTE),
    values: (table) => table.children.map((column) => column.toArray()),
  },
  // The same two decoders, with strings.mjs in place of one TextDecoder call per string.
  "rowbinary+batch": {
    format: "rowbinary",
    label: "RowBinary, strings decoded per column",
    open: (bytes) => decodeRowBinary(bytes),
    values: (table) => {
      const strings = [];
      for (const column of table.columns) walk(column, (c) => c.at && strings.push(stringsFromPairs(c.bytes, c.at)));
      return strings;
    },
  },
  "arrow-flechette+batch": {
    format: "arrow",
    label: "ArrowStream, Flechette, strings decoded per batch",
    open: (bytes) => flechette.tableFromIPC(bytes, FLECHETTE),
    values: (table) =>
      table.children.map((column) => {
        if (column.type.typeId !== flechette.Type.Utf8) return column.toArray();
        const out = [];
        for (const batch of column.data) {
          const strings = stringsFromOffsets(batch.values, batch.offsets, batch.length);
          if (batch.nullCount) for (let i = 0; i < strings.length; i++) if (!batch.isValid(i)) strings[i] = null;
          for (let i = 0; i < strings.length; i++) out.push(strings[i]);
        }
        return out;
      }),
  },
  "arrow-js": {
    format: "arrow",
    label: "ArrowStream, apache-arrow",
    open: (bytes) => arrowjs.tableFromIPC(bytes),
    values: (table) => table.schema.fields.map((_, i) => table.getChildAt(i).toArray()),
  },
};

// ---------------------------------------------------------------------------
// The canonical form: every cell as a string, the same string under every codec.
//   integers, enum codes, bool (0/1), dates (days), ticks   decimal digits
//   Decimal                                                 the scaled integer
//   floats                                                  String(v), -0 kept
//   NULL                                                    "\0"
//   Array                                                   "[a,b]"

const NULL = "\0";
const float = (v) => (Object.is(v, -0) ? "-0" : String(v));

const kindOf = (type) => {
  const inner = /^(?:Nullable|LowCardinality)\((.*)\)$/.exec(type)?.[1] ?? type;
  if (inner !== type) return kindOf(inner);
  if (type.startsWith("Array")) return "list";
  if (type.startsWith("Float")) return "float";
  if (type === "Bool") return "bool";
  if (type === "Date") return "date";
  if (type.startsWith("Decimal")) return "decimal";
  if (type === "String") return "string";
  return "int";
};

/** A column in the shape rowbinary.mjs and json.mjs return, as canonical strings. */
function shapeCanon(column, n) {
  let out;
  if (column.offsets) {
    const child = shapeCanon(column.child, column.offsets[n]);
    out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = `[${child.slice(column.offsets[i], column.offsets[i + 1]).join(",")}]`;
  } else if (column.strings) {
    out = column.strings().slice();
  } else {
    const kind = kindOf(column.type);
    out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = kind === "float" ? float(column.data[i]) : String(column.data[i]);
  }
  if (column.valid) for (let i = 0; i < n; i++) if (!column.valid[i]) out[i] = NULL;
  return out;
}

/** A JS value an Arrow library returned, as its canonical string. */
function arrowCanon(v, kind) {
  if (v === null || v === undefined) return NULL;
  switch (kind) {
    case "float":
      return float(v);
    case "bool":
      return v ? "1" : "0";
    case "date":
      return String(Number(v) / 86400000);
    case "list":
      return `[${Array.from(v.toArray ? v.toArray() : v).join(",")}]`;
    case "decimal": {
      if (typeof v === "bigint") return String(v);
      // apache-arrow: four 32-bit words, little-endian, two's complement.
      let x = 0n;
      for (let i = v.length - 1; i >= 0; i--) x = (x << 32n) | BigInt(v[i] >>> 0);
      return String(BigInt.asIntN(128, x));
    }
    default:
      return String(v);
  }
}

/** canon(codec, bytes, types) -> (columnIndex) => string[] */
export function canon(name, bytes, types) {
  const codec = CODECS[name];
  const opened = codec.open(bytes, types);
  if (codec.format === "arrow") {
    const column = name === "arrow-js" ? (i) => opened.getChildAt(i) : (i) => opened.getChildAt(i);
    return {
      rows: opened.numRows,
      column: (i) => {
        const kind = kindOf(types[i]);
        const out = new Array(opened.numRows);
        let k = 0;
        for (const v of column(i)) out[k++] = arrowCanon(v, kind);
        return out;
      },
    };
  }
  const table = codec.format === "json" ? codec.values(opened, types) : opened;
  return { rows: table.rows, column: (i) => shapeCanon(table.columns[i], table.rows) };
}

/** 64 bits of hash over a column's canonical strings, as hex. Two independent 32-bit mixes. */
export function hashColumn(strings) {
  let a = 0x811c9dc5;
  let b = 0x9747b28c;
  for (let i = 0; i < strings.length; i++) {
    const s = strings[i];
    for (let j = 0; j < s.length; j++) {
      const c = s.charCodeAt(j);
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b + c, 0x5bd1e995) ^ (b >>> 13);
    }
    a = Math.imul(a ^ 0x1f, 0x01000193);
    b = Math.imul(b + 0x1f, 0x5bd1e995) ^ (b >>> 13);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}
