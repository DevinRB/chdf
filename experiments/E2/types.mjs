// The RowBinary decoder against the engine, type by type, beyond the columns of
// the benchmark dataset. For each column the engine is asked twice: once for the
// value as RowBinary with no cast, once for a text rendering computed in SQL.
// The decoded value, rendered the same way in JS, must equal the text.
// "No cast" is the point: this is the evidence that RowBinary needs no
// transport projection for these types. Writes results/types.json.

import { writeFileSync, mkdirSync } from "node:fs";
import { Session } from "chdb";
import { decodeRowBinary } from "./rowbinary.mjs";

const ROWS = 2000;
const h = (k) => `cityHash64(number, 77, ${k})`;
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
const little = (bytes, signed) => {
  let x = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(bytes[i]);
  return signed ? BigInt.asIntN(bytes.length * 8, x) : x;
};
const utf8 = new TextDecoder();

// [name, type, SQL that makes the value, SQL that renders column `c` as text, JS that renders decoded value i of a column]
const plain = (col, i) => String(col.data[i]);
const wide = (signed) => (col, i) => String(little(col.data.subarray(i * col.width, (i + 1) * col.width), signed));
const raw = (col, i) => hex(col.data.subarray(i * col.width, (i + 1) * col.width));
const CASES = [
  ["u8", "UInt8", `toUInt8(${h(1)})`, "toString(c)", plain],
  ["i8", "Int8", `toInt8(${h(2)})`, "toString(c)", plain],
  ["u16", "UInt16", `toUInt16(${h(3)})`, "toString(c)", plain],
  ["i16", "Int16", `toInt16(${h(4)})`, "toString(c)", plain],
  ["u32", "UInt32", `toUInt32(${h(5)})`, "toString(c)", plain],
  ["i32", "Int32", `toInt32(${h(6)})`, "toString(c)", plain],
  ["u64", "UInt64", `if(number = 0, 18446744073709551615, ${h(7)})`, "toString(c)", plain],
  ["i64", "Int64", `if(number = 0, -9223372036854775808, reinterpretAsInt64(${h(8)}))`, "toString(c)", plain],
  ["i128", "Int128", `toInt128(reinterpretAsInt64(${h(9)})) * toInt128(${h(10)})`, "toString(c)", wide(true)],
  ["u128", "UInt128", `toUInt128(${h(11)}) * toUInt128(${h(12)})`, "toString(c)", wide(false)],
  ["i256", "Int256", `toInt256(reinterpretAsInt64(${h(13)})) * toInt256(${h(14)}) * toInt256(${h(15)})`, "toString(c)", wide(true)],
  ["u256", "UInt256", `toUInt256(${h(16)}) * toUInt256(${h(17)}) * toUInt256(${h(18)})`, "toString(c)", wide(false)],
  ["f32", "Float32", `multiIf(number = 0, nan, number = 1, inf, number = 2, -inf, toFloat32(${h(19)}) / 3)`, "hex(reinterpretAsUInt32(c))", (col, i) => new Uint32Array(col.data.buffer, col.data.byteOffset + i * 4, 1)[0].toString(16).toUpperCase().padStart(8, "0")],
  ["f64", "Float64", `multiIf(number = 0, nan, number = 1, inf, number = 2, -inf, number = 3, -0., toFloat64(${h(20)}) / 3)`, "hex(reinterpretAsUInt64(c))", (col, i) => new BigUint64Array(col.data.buffer, col.data.byteOffset + i * 8, 1)[0].toString(16).toUpperCase().padStart(16, "0")],
  ["d9", "Decimal(9, 2)", `reinterpret(toInt32(${h(21)} % 1999999999) - 999999999, 'Decimal(9, 2)')`, "toString(reinterpretAsInt32(c))", plain],
  ["d18", "Decimal(18, 6)", `reinterpret(toInt64(${h(22)} % 1999999999999999999) - 999999999999999999, 'Decimal(18, 6)')`, "toString(reinterpretAsInt64(c))", plain],
  ["d38", "Decimal(38, 10)", `reinterpret(toInt128(reinterpretAsInt64(${h(23)})) * toInt128(${h(24)} % 1000000000000000000), 'Decimal(38, 10)')`, "toString(reinterpretAsInt128(c))", wide(true)],
  ["d76", "Decimal(76, 20)", `reinterpret(toInt256(reinterpretAsInt64(${h(25)})) * toInt256(${h(26)}) * toInt256(${h(27)}), 'Decimal(76, 20)')`, "toString(reinterpretAsInt256(c))", wide(true)],
  ["s", "String", `multiIf(number = 0, '', number = 1, 'tab\\there\\nnewline', number = 2, 'nul\\0inside', number = 3, '😀 δ', repeat(toString(${h(28)}), ${h(28)} % 20))`, "hex(c)", (col, i) => hex(col.bytes(i))],
  ["fs", "FixedString(5)", `toFixedString(substring(toString(${h(29)}), 1, ${h(29)} % 6), 5)`, "hex(c)", raw],
  ["uuid", "UUID", `reinterpretAsUUID(concat(reinterpretAsString(${h(30)}), reinterpretAsString(${h(31)})))`, "hex(reinterpretAsFixedString(c))", raw],
  ["ip4", "IPv4", `toIPv4(reinterpretAsUInt32(toUInt32(${h(32)})))`, "toString(toUInt32(c))", plain],
  ["ip6", "IPv6", `toIPv6(concat('2001:db8::', lower(hex(toUInt16(${h(33)})))))`, "hex(reinterpretAsFixedString(c))", raw],
  ["date", "Date", `toDate(${h(34)} % 60000)`, "toString(toUInt16(c))", plain],
  ["date32", "Date32", `toDate32(toInt32(${h(35)} % 100000) - 25000)`, "toString(toInt32(c))", plain],
  ["dt", "DateTime('UTC')", `toDateTime(${h(36)} % 4000000000, 'UTC')`, "toString(toUInt32(c))", plain],
  ["dt64ms", "DateTime64(3, 'UTC')", `fromUnixTimestamp64Milli(toInt64(${h(37)} % 4000000000000) - 1000000000000, 'UTC')`, "toString(toUnixTimestamp64Milli(c))", plain],
  ["dt64ns", "DateTime64(9, 'Europe/Berlin')", `fromUnixTimestamp64Nano(toInt64(${h(38)} % 4000000000000000000), 'Europe/Berlin')`, "toString(toUnixTimestamp64Nano(c))", plain],
  ["e8", "Enum8('a' = -2, 'it''s, b' = 0, 'c)' = 100)", `CAST([-2, 0, 100][${h(39)} % 3 + 1], 'Enum8(\\'a\\' = -2, \\'it\\\\\\'s, b\\' = 0, \\'c)\\' = 100)')`, "toString(toInt8(c))", plain],
  ["e16", "Enum16('x' = -1000, 'y' = 1000)", `CAST([-1000, 1000][${h(40)} % 2 + 1], 'Enum16(\\'x\\' = -1000, \\'y\\' = 1000)')`, "toString(toInt16(c))", plain],
  ["b", "Bool", `CAST(${h(41)} % 2, 'Bool')`, "toString(toUInt8(c))", plain],
  ["n_i32", "Nullable(Int32)", `if(${h(42)} % 3 = 0, NULL, toInt32(${h(42)}))`, "ifNull(toString(c), 'NULL')", (col, i) => (col.valid[i] ? String(col.data[i]) : "NULL")],
  ["n_s", "Nullable(String)", `if(${h(43)} % 3 = 0, NULL, toString(${h(43)}))`, "ifNull(hex(c), 'NULL')", (col, i) => (col.valid[i] ? hex(col.bytes(i)) : "NULL")],
  ["n_d38", "Nullable(Decimal(38, 10))", `if(${h(44)} % 3 = 0, NULL, reinterpret(toInt128(${h(44)}), 'Decimal(38, 10)'))`, "if(isNull(c), 'NULL', toString(reinterpretAsInt128(assumeNotNull(c))))", (col, i) => (col.valid[i] ? wide(true)(col, i) : "NULL")],
  ["lc", "LowCardinality(String)", `toLowCardinality(toString(${h(45)} % 9))`, "hex(c)", (col, i) => hex(col.bytes(i))],
  ["lc_n", "LowCardinality(Nullable(String))", `toLowCardinality(if(${h(46)} % 4 = 0, NULL, toString(${h(46)} % 9)))`, "ifNull(hex(c), 'NULL')", (col, i) => (col.valid[i] ? hex(col.bytes(i)) : "NULL")],
  ["a_i32", "Array(Int32)", `arrayMap(i -> toInt32(cityHash64(number, i)), range(${h(47)} % 6))`, "toString(c)", (col, i) => `[${Array.from(col.child.data.subarray(col.offsets[i], col.offsets[i + 1])).join(",")}]`],
  ["a_n_i64", "Array(Nullable(Int64))", `arrayMap(i -> if(i % 2 = 1, NULL, reinterpretAsInt64(cityHash64(number, i))), range(${h(48)} % 6))`, "toString(c)", (col, i) => `[${Array.from({ length: col.offsets[i + 1] - col.offsets[i] }, (_, j) => (col.child.valid[col.offsets[i] + j] ? col.child.data[col.offsets[i] + j] : "NULL")).join(",")}]`],
  ["a_a_i16", "Array(Array(Int16))", `arrayMap(i -> arrayMap(j -> toInt16(cityHash64(number, i, j)), range(i)), range(${h(49)} % 4))`, "toString(c)", (col, i) => `[${Array.from({ length: col.offsets[i + 1] - col.offsets[i] }, (_, j) => { const k = col.offsets[i] + j; return `[${Array.from(col.child.child.data.subarray(col.child.offsets[k], col.child.offsets[k + 1])).join(",")}]`; }).join(",")}]`],
  ["t", "Tuple(a Int32, b String, c Nullable(UInt8))", `CAST((toInt32(${h(50)}), toString(${h(51)}), if(${h(52)} % 2 = 0, NULL, toUInt8(${h(52)}))), 'Tuple(a Int32, b String, c Nullable(UInt8))')`, "concat(toString(c.1), '|', hex(c.2), '|', ifNull(toString(c.3), 'NULL'))", (col, i) => `${col.children[0].data[i]}|${hex(col.children[1].bytes(i))}|${col.children[2].valid[i] ? col.children[2].data[i] : "NULL"}`],
  ["m", "Map(String, UInt64)", `CAST(arrayMap(i -> (toString(i), cityHash64(number, i)), range(${h(53)} % 4)), 'Map(String, UInt64)')`, "arrayStringConcat(arrayMap((k, v) -> concat(k, '=', toString(v)), mapKeys(c), mapValues(c)), ',')", (col, i) => Array.from({ length: col.offsets[i + 1] - col.offsets[i] }, (_, j) => { const k = col.offsets[i] + j; return `${utf8.decode(col.child.children[0].bytes(k))}=${col.child.children[1].data[k]}`; }).join(",")],
];

/** Gives every String column a bytes(i) accessor, so strings are compared as bytes, not after UTF-8 decoding. */
function withBytes(column, payload) {
  if (column.at) column.bytes = (i) => payload.subarray(column.at[2 * i], column.at[2 * i] + column.at[2 * i + 1]);
  if (column.child) withBytes(column.child, payload);
  for (const each of column.children ?? []) withBytes(each, payload);
}

const session = new Session();
session.query("CREATE DATABASE IF NOT EXISTS e2", "Null");
session.query("DROP TABLE IF EXISTS e2.types", "Null");
session.query(`CREATE TABLE e2.types (n UInt64, ${CASES.map(([name, type]) => `${name} ${type}`).join(", ")}) ENGINE = MergeTree ORDER BY n AS SELECT number AS n, ${CASES.map(([name, , make]) => `${make} AS ${name}`).join(", ")} FROM numbers(${ROWS})`, "Null");

const payload = (await session.queryAsync(`SELECT ${CASES.map(([name]) => name).join(", ")} FROM e2.types ORDER BY n`, { format: "RowBinaryWithNamesAndTypes" })).bytes();
const table = decodeRowBinary(payload);
const expected = session
  .query(`SELECT ${CASES.map(([name, , , render]) => `${render.replaceAll(/\bc\b/g, name)} AS ${name}`).join(", ")} FROM e2.types ORDER BY n`, "JSONCompactEachRow")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line));

const out = { engine: session.query("SELECT version()", "TSV").trim(), rows: ROWS, payloadBytes: payload.length, decodedRows: table.rows, types: {} };
let failed = table.rows !== ROWS;
CASES.forEach(([name, type, , , render], c) => {
  const column = table.columns[c];
  withBytes(column, payload);
  let wrong = 0;
  let first;
  for (let i = 0; i < ROWS; i++) {
    const got = render(column, i);
    if (got !== expected[i][c] && wrong++ === 0) first = { row: i, decoded: got, engine: expected[i][c] };
  }
  out.types[type] = { headerType: table.types[c], values: ROWS, wrong, ...(first ? { first } : {}), ...(column.names ? { names: column.names } : {}) };
  if (wrong || table.types[c] !== type) failed = true;
  console.log(`${wrong ? "WRONG" : "ok   "} ${type}${wrong ? " " + JSON.stringify(first) : ""}`);
});

mkdirSync(new URL("./results/", import.meta.url).pathname, { recursive: true });
writeFileSync(new URL("./results/types.json", import.meta.url).pathname, JSON.stringify(out, null, 2) + "\n");
if (failed) process.exit(1);
