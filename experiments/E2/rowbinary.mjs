// A RowBinaryWithNamesAndTypes decoder, written for experiment E2. No
// dependencies, no eval. Its minified gzip size is one of the measured answers.
//
// decodeRowBinary(bytes) reads the whole payload once and returns
//   { names, types, rows, columns }
// where a column is
//   { type, data }                      fixed-width: a typed array, one element per value
//   { type, data, width }               wider than 64 bits: `width` little-endian bytes per value
//   { type, at, bytes, strings() }      String: [start, length] pairs into `bytes` (the input), and the JS strings on demand
//   { type, valid, ...inner }           Nullable: valid[i] is 1 when the value is present
//   { type, offsets, child }            Array and Map: n + 1 offsets into the child column
//   { type, children }                  Tuple; Map's child is a Tuple of key and value
//
// 64-bit integers, Decimal up to 18 digits and DateTime64 arrive as BigInt64Array
// or BigUint64Array (a decimal as its scaled integer, a timestamp as ticks).
// Enum arrives as its code; `names` on the column maps code to name.
//
// The format has no end marker. A payload cut inside a row throws; a payload
// cut exactly between two rows is indistinguishable from a complete one.

// ignoreBOM: a string that starts with U+FEFF keeps it.
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });

const ALIAS = {
  Bool: "UInt8",
  Date: "UInt16",
  Date32: "Int32",
  DateTime: "UInt32",
  DateTime64: "Int64",
  Time: "Int32",
  Time64: "Int64",
  IPv4: "UInt32",
  Enum8: "Int8",
  Enum16: "Int16",
  Decimal32: "Int32",
  Decimal64: "Int64",
};
const WIDE = { Int128: 16, UInt128: 16, UUID: 16, IPv6: 16, Decimal128: 16, Int256: 32, UInt256: 32, Decimal256: 32 };

/** The same array with twice the room. */
const more = (a) => {
  const b = new a.constructor(a.length * 2);
  b.set(a);
  return b;
};

/** Splits `a, b(c, d), e` at its top-level commas. */
function split(args) {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i];
    if (c === "\\") i++;
    else if (c === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "," && !depth) parts.push(args.slice(from, i).trim()), (from = i + 1);
  }
  parts.push(args.slice(from).trim());
  return parts;
}

export function decodeRowBinary(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length;
  let p = 0;

  const leb = () => {
    let value = 0;
    let scale = 1;
    let byte;
    do {
      byte = bytes[p++];
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte > 127);
    return value;
  };
  const text = (at, n) => utf8.decode(bytes.subarray(at, at + n));
  const header = (n = leb()) => text(p, n, (p += n));

  /** A reader for one type: r() appends the next value, z() appends a placeholder under a NULL, f() finishes. */
  const reader = (type) => {
    let [, head, args = ""] = /^(\w+)(?:\((.*)\))?$/s.exec(type);
    if (head === "LowCardinality") return reader(args);
    if (head === "Nullable") {
      const inner = reader(args);
      let valid = new Uint8Array(1024);
      let n = 0;
      return {
        r() {
          if (n === valid.length) valid = more(valid);
          if (bytes[p++]) n++, inner.z();
          else (valid[n++] = 1), inner.r();
        },
        z() {
          if (n === valid.length) valid = more(valid);
          n++, inner.z();
        },
        f: () => ({ ...inner.f(), type, valid: valid.subarray(0, n) }),
      };
    }
    if (head === "Array" || head === "Map") {
      const inner = reader(head === "Map" ? `Tuple(${args})` : args);
      let offsets = new Uint32Array(1024);
      let n = 1;
      let total = 0;
      const z = () => {
        if (n === offsets.length) offsets = more(offsets);
        offsets[n++] = total;
      };
      return {
        r() {
          const count = leb();
          for (let i = 0; i < count; i++) inner.r();
          total += count;
          z();
        },
        z,
        f: () => ({ type, offsets: offsets.subarray(0, n), child: inner.f() }),
      };
    }
    if (head === "Tuple") {
      // An element may be named: `a Int32`.
      const inner = split(args).map((part) => reader(part.replace(/^(`[^`]*`|[A-Za-z_]\w*) +(?=\w)/, "")));
      return {
        r() {
          for (const each of inner) each.r();
        },
        z() {
          for (const each of inner) each.z();
        },
        f: () => ({ type, children: inner.map((each) => each.f()) }),
      };
    }
    if (head === "String") {
      let at = new Uint32Array(2048);
      let n = 0;
      const put = (start, length) => {
        if (n === at.length) at = more(at);
        at[n++] = start;
        at[n++] = length;
      };
      return {
        r() {
          const length = leb();
          put(p, length);
          p += length;
        },
        z() {
          put(0, 0);
        },
        f() {
          const pairs = at.subarray(0, n);
          return {
            type,
            at: pairs,
            bytes,
            strings() {
              const out = new Array(n / 2);
              for (let i = 0; i < n; i += 2) out[i / 2] = text(pairs[i], pairs[i + 1]);
              return out;
            },
          };
        },
      };
    }
    // Everything else is fixed-width. On the wire such a value is little-endian,
    // as a typed array's memory is on every platform JavaScript runs on today,
    // so reading one is copying its bytes.
    const extra = {};
    if (head === "Decimal") head = (args = split(args))[0] > 38 ? "Int256" : args[0] > 18 ? "Int128" : args[0] > 9 ? "Int64" : "Int32";
    if (head.startsWith("Enum")) extra.names = Object.fromEntries(split(args).map((part) => /^'(.*)' = (-?\d+)$/s.exec(part).slice(1).reverse()));
    let Ctor = Uint8Array;
    let width = head === "FixedString" ? +args : WIDE[head];
    if (width) extra.width = width;
    else {
      const number = /^(U?)(Int|Float)(\d+)$/.exec(ALIAS[head] ?? head);
      if (!number) throw new Error(`RowBinary: no reader for ${type}`);
      const [, unsigned, kind, bits] = number;
      Ctor = globalThis[(bits === "64" && kind === "Int" ? "Big" : "") + (unsigned ? "Uint" : kind) + bits + "Array"];
      width = bits / 8;
    }
    let data = new Uint8Array(1024 * width);
    let n = 0;
    return {
      r() {
        if (n === data.length) data = more(data);
        // Locals, because a variable shared between closures is re-read on every use.
        const to = data;
        let k = n;
        let q = p;
        for (const stop = k + width; k < stop; ) to[k++] = bytes[q++];
        n = k;
        p = q;
      },
      z() {
        if (n === data.length) data = more(data);
        n += width;
      },
      f: () => ({ type, data: new Ctor(data.buffer, 0, n / Ctor.BYTES_PER_ELEMENT), ...extra }),
    };
  };

  const count = leb();
  const names = [];
  const types = [];
  for (let i = 0; i < count; i++) names.push(header());
  for (let i = 0; i < count; i++) types.push(header());
  const readers = types.map(reader);
  let rows = 0;
  while (p < end) {
    for (let i = 0; i < count; i++) readers[i].r();
    rows++;
  }
  if (p !== end) throw new Error("RowBinary: the payload ends inside a row");
  return { names, types, rows, columns: readers.map((each) => each.f()) };
}
