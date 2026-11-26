// Generates the fixed datasets with the embedded ClickHouse (the root's `chdb`
// dev dependency) and exports each under every format the experiment reads.
// Deterministic: every column is a hash of the row number and a fixed seed.
// Output goes to data/, which is not committed.
//
//   node gen.mjs            both sizes
//   node gen.mjs 100000     one size

import { mkdirSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Session } from "chdb";

export const SIZES = [100_000, 1_000_000];
export const SEED = 20261126;
export const dataDir = new URL("./data/", import.meta.url).pathname;

const h = (k) => `cityHash64(number, ${SEED}, ${k})`;

/** The dataset: one column per row of the spec's type table, and the common wrappers. */
export const COLUMNS = [
  ["id", "UInt64", `number`],
  ["i32", "Int32", `toInt32(${h(1)} % 2000001) - 1000000`],
  ["u8", "UInt8", `toUInt8(${h(2)} % 256)`],
  // The full 64-bit range: most values are above 2^53.
  ["i64", "Int64", `reinterpretAsInt64(${h(3)})`],
  ["f64", "Float64", `multiIf(${h(4)} % 1000 = 0, nan, ${h(4)} % 1000 = 1, inf, ${h(4)} % 1000 = 2, -inf, toFloat64(${h(5)} % 1000000000) / 1000 - 500000)`],
  ["f32", "Float32", `toFloat32(toFloat64(${h(6)} % 100000) / 7)`],
  ["dec", "Decimal(18, 4)", `reinterpret(toInt64(${h(7)} % 200000000000000000) - 100000000000000000, 'Decimal(18, 4)')`],
  ["s", "String", `concat('user-', toString(${h(8)} % 1000000), '-', ['alpha', 'beta', 'gamma', 'δέλτα', 'epsilon'][${h(8)} % 5 + 1])`],
  ["ns", "Nullable(String)", `if(${h(9)} % 4 = 0, NULL, lower(hex(${h(9)})))`],
  ["ni", "Nullable(Int32)", `if(${h(10)} % 5 = 0, NULL, toInt32(${h(10)} % 100000))`],
  ["lc", "LowCardinality(String)", `toLowCardinality(concat('/api/v1/route-', toString(${h(11)} % 200)))`],
  ["ts", "DateTime64(3, 'UTC')", `fromUnixTimestamp64Milli(toInt64(1700000000000 + ${h(12)} % 31536000000), 'UTC')`],
  ["d", "Date", `toDate(19000 + ${h(13)} % 1000)`],
  ["e", "Enum8('debug' = 1, 'info' = 2, 'warn' = 3, 'error' = 4)", `CAST(${h(14)} % 4 + 1, 'Enum8(\\'debug\\' = 1, \\'info\\' = 2, \\'warn\\' = 3, \\'error\\' = 4)')`],
  ["b", "Bool", `CAST(${h(15)} % 2, 'Bool')`],
  ["arr", "Array(Int32)", `arrayMap(i -> toInt32(cityHash64(number, ${SEED}, 16, i) % 1000), range(${h(16)} % 5))`],
];

const table = (n) => `e2.t${n}`;

/**
 * The JSON transport projection of spec §9.3: 64-bit integers, decimals and
 * DateTime64 ticks travel as text. Everything else is left to the format.
 */
const jsonProjection = COLUMNS.map(([name, type]) => {
  if (type === "UInt64" || type === "Int64" || type.startsWith("Decimal")) return `toString(_t.${name}) AS ${name}`;
  if (type.startsWith("DateTime64")) return `toString(toUnixTimestamp64Milli(_t.${name})) AS ${name}`;
  return `_t.${name} AS ${name}`;
}).join(", ");

export const FORMATS = {
  // The fallback codec the spec names, with its projection. Non-finite floats
  // need a setting as well: by default the format prints them as null. The
  // source columns are qualified, or ORDER BY would sort by the text alias.
  json: (n) => `SELECT ${jsonProjection} FROM ${table(n)} AS _t ORDER BY _t.id FORMAT JSONCompactEachRowWithNamesAndTypes SETTINGS output_format_json_quote_denormals = 1`,
  // The same format with no projection and the engine's defaults, to show what the projection is for.
  json_plain: (n) => `SELECT * FROM ${table(n)} ORDER BY id FORMAT JSONCompactEachRowWithNamesAndTypes`,
  rowbinary: (n) => `SELECT * FROM ${table(n)} ORDER BY id FORMAT RowBinaryWithNamesAndTypes`,
  // The spec's preferred settings: no Arrow-level compression, dictionaries for LowCardinality.
  arrow: (n) => `SELECT * FROM ${table(n)} ORDER BY id FORMAT ArrowStream SETTINGS output_format_arrow_compression_method = 'none', output_format_arrow_low_cardinality_as_dictionary = 1`,
  // What a server sends when neither setting is changeable.
  arrow_default: (n) => `SELECT * FROM ${table(n)} ORDER BY id FORMAT ArrowStream`,
};

/** The dataset of `n` rows as a table in this session. */
export function createTable(session, n) {
  session.query("CREATE DATABASE IF NOT EXISTS e2", "Null");
  session.query(`DROP TABLE IF EXISTS ${table(n)}`, "Null");
  session.query(
    `CREATE TABLE ${table(n)} (${COLUMNS.map(([name, type]) => `${name} ${type}`).join(", ")}) ENGINE = MergeTree ORDER BY id AS SELECT ${COLUMNS.map(([name, , sql]) => `${sql} AS ${name}`).join(", ")} FROM numbers(${n})`,
    "Null",
  );
}

export async function generate(sizes = SIZES) {
  mkdirSync(dataDir, { recursive: true });
  const session = new Session();
  const meta = { seed: SEED, engine: session.query("SELECT version()", "TSV").trim(), columns: COLUMNS.map(([name, type]) => ({ name, type })), datasets: {} };
  meta.settings = Object.fromEntries(
    session
      .query(
        "SELECT name, value FROM system.settings WHERE name IN ('output_format_json_quote_64bit_integers', 'output_format_json_quote_decimals', 'output_format_json_quote_denormals', 'output_format_arrow_compression_method', 'output_format_arrow_low_cardinality_as_dictionary', 'output_format_arrow_string_as_string', 'max_block_size') ORDER BY name",
        "TSV",
      )
      .trim()
      .split("\n")
      .map((line) => line.split("\t")),
  );
  for (const n of sizes) {
    createTable(session, n);
    // What the engine itself says the data is, for the decoders to be checked against.
    const [rows, sumI32, sumI64, sumDec, nullNs, sumArr] = session
      .query(`SELECT count(), sum(i32), sum(toInt128(i64)), sum(dec), countIf(ns IS NULL), sum(arraySum(arr)) FROM ${table(n)}`, "TSV")
      .trim()
      .split("\t");
    const files = {};
    for (const [format, sql] of Object.entries(FORMATS)) {
      const path = `${dataDir}${format}-${n}.bin`;
      writeFileSync(path, await rawBytes(session, sql(n)));
      const bytes = statSync(path).size;
      files[format] = { bytes, gzip: gzipSync(readFileSync(path), { level: 6 }).length };
      console.log(`${format}-${n}: ${bytes} bytes, ${files[format].gzip} gzip`);
    }
    meta.datasets[n] = { engineSays: { rows, sumI32, sumI64, sumDec, nullNs, sumArr }, files };
  }
  writeFileSync(`${dataDir}meta.json`, JSON.stringify(meta, null, 2));
  return meta;
}

/** The query's output as bytes. The FORMAT clause must be last but for SETTINGS, so the format name is cut out and passed aside. */
async function rawBytes(session, sql) {
  const match = /^(.*) FORMAT (\w+)(?: (SETTINGS .*))?$/s.exec(sql);
  const [, select, format, settings] = match;
  const result = await session.queryAsync(`${select} ${settings ?? ""}`, { format });
  return result.bytes();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sizes = process.argv.slice(2).map(Number);
  await generate(sizes.length ? sizes : SIZES);
}
