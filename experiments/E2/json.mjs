// The JSON fallback codec of spec §9.3, as an experiment: decode
// JSONCompactEachRowWithNamesAndTypes sent under the transport projection
// (64-bit integers, decimals and DateTime64 ticks as text).
//
// parseJson(bytes)                 -> { names, wireTypes, rows }   the platform's part
// jsonColumns(parsed, types, opt)  -> columns in the shape rowbinary.mjs returns,
//                                     except that strings are JS strings already
//
// `types` are the semantic types. The wire types say `String` for every
// projected column, so the decoder must be told what the text means; in chdf
// the compiler knows, because it wrote the projection.
//
// opt.exact = "bigint" turns the exact text into BigInt64Array (the form the
// other codecs deliver). opt.exact = "text" leaves it as strings.

const utf8 = new TextDecoder();

/** One JSON.parse over the whole payload: a raw newline cannot occur inside a JSON string, so each one separates two rows. */
export function parseJson(bytes) {
  const text = utf8.decode(bytes);
  const all = JSON.parse(`[${text.trimEnd().replaceAll("\n", ",")}]`);
  return { names: all[0], wireTypes: all[1], rows: all, first: 2 };
}

/** The same, one JSON.parse per line. Kept to measure against. */
export function parseJsonLines(bytes) {
  const lines = utf8.decode(bytes).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const all = lines.map((line) => JSON.parse(line));
  return { names: all[0], wireTypes: all[1], rows: all, first: 2 };
}

const NUMERIC = {
  UInt8: Uint8Array,
  Bool: Uint8Array,
  Int8: Int8Array,
  UInt16: Uint16Array,
  Int16: Int16Array,
  UInt32: Uint32Array,
  DateTime: Uint32Array,
  Int32: Int32Array,
  Float32: Float32Array,
  Float64: Float64Array,
};
const EXACT = { UInt64: BigUint64Array, Int64: BigInt64Array, DateTime64: BigInt64Array, Decimal: BigInt64Array };
const NON_FINITE = { nan: NaN, inf: Infinity, "-inf": -Infinity, "-nan": NaN };

/** Decimal text at full scale to its scaled integer: "-12.3400" with scale 4 is -123400n. */
function scaled(text, scale) {
  const dot = text.indexOf(".");
  if (dot < 0) return BigInt(text) * 10n ** BigInt(scale);
  const digits = text.length - dot - 1;
  return BigInt(text.slice(0, dot) + text.slice(dot + 1)) * 10n ** BigInt(scale - digits);
}

/**
 * Builds one column from `n` values read through `get(i)`.
 * Nulls reach an inner builder as `null` and are stored as zero or "".
 */
function build(type, n, get, exact) {
  let [, head, args = ""] = /^(\w+)(?:\((.*)\))?$/s.exec(type);
  if (head === "LowCardinality") return build(args, n, get, exact);
  if (head === "Nullable") {
    const valid = new Uint8Array(n);
    for (let i = 0; i < n; i++) valid[i] = get(i) === null ? 0 : 1;
    return { ...build(args, n, get, exact), type, valid };
  }
  if (head === "Array") {
    const offsets = new Uint32Array(n + 1);
    for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + (get(i)?.length ?? 0);
    const flat = new Array(offsets[n]);
    for (let i = 0, k = 0; i < n; i++) {
      const items = get(i);
      if (items) for (let j = 0; j < items.length; j++) flat[k++] = items[j];
    }
    return { type, offsets, child: build(args, flat.length, (i) => flat[i], exact) };
  }
  if (head === "String") {
    const data = new Array(n);
    for (let i = 0; i < n; i++) data[i] = get(i) ?? "";
    return { type, strings: () => data };
  }
  if (head === "Enum8" || head === "Enum16") {
    // JSON carries the name; the other codecs carry the code.
    const codes = new Map([...args.matchAll(/'((?:[^'\\]|\\.)*)' = (-?\d+)/g)].map((m) => [m[1], +m[2]]));
    const data = new (head === "Enum8" ? Int8Array : Int16Array)(n);
    for (let i = 0; i < n; i++) data[i] = codes.get(get(i)) ?? 0;
    return { type, data, names: Object.fromEntries([...codes].map(([name, code]) => [code, name])) };
  }
  if (head === "Date") {
    // "2023-09-26" to days since the epoch.
    const data = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      const v = get(i);
      if (v !== null) data[i] = Date.UTC(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8, 10)) / 86400000;
    }
    return { type, data };
  }
  if (EXACT[head]) {
    if (exact === "text") {
      const data = new Array(n);
      for (let i = 0; i < n; i++) data[i] = get(i);
      return { type, text: data };
    }
    const data = new EXACT[head](n);
    if (head === "Decimal") {
      const scale = +args.split(",")[1];
      for (let i = 0; i < n; i++) {
        const v = get(i);
        if (v !== null) data[i] = scaled(v, scale);
      }
    } else {
      for (let i = 0; i < n; i++) {
        const v = get(i);
        if (v !== null) data[i] = BigInt(v);
      }
    }
    return { type, data };
  }
  const Ctor = NUMERIC[head];
  if (!Ctor) throw new Error(`JSON: no builder for ${type}`);
  const data = new Ctor(n);
  if (head.startsWith("Float")) {
    for (let i = 0; i < n; i++) {
      const v = get(i);
      // Non-finite floats arrive quoted, under output_format_json_quote_denormals = 1.
      if (v !== null) data[i] = typeof v === "string" ? NON_FINITE[v] : v;
    }
  } else {
    for (let i = 0; i < n; i++) data[i] = get(i);
  }
  return { type, data };
}

export function jsonColumns(parsed, types, { exact = "bigint" } = {}) {
  const { rows, first } = parsed;
  const n = rows.length - first;
  return {
    names: parsed.names,
    types,
    rows: n,
    columns: types.map((type, c) => build(type, n, (i) => rows[i + first][c], exact)),
  };
}
