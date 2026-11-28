// E19, third part: integers inside `avgWeighted`. Taken to 256 bits, are they multiplied and summed as integers, or as Float64?
//
//   node --no-warnings experiments/E19/weights.ts                                              the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E19/weights.ts       a server
//
// The first part measured that `avgWeighted` of 64-bit integers wraps and that over 256 bits it does not, on inputs whose sums
// stay apart. These inputs are ones where the two readings differ: weights that are whole numbers past 2^53 and cancel, a weight
// past 2^53 that one more does not move, and values past 2^53 that are distinct as integers and one value as Float64. Each is
// asked in 256 bits, which is how the first lowering wrote it, as a Float64, which is how the printer writes it now, as Float64
// arithmetic written by hand, with sums that are exact in 256 bits, and as the column stands, with and without a key, as the
// server stands and with every aggregate compiled at first sight. Beside them is the quotient of the exact sums, rounded once,
// which this script computes in whole numbers.
// Then what the server makes of an integer past 2^64 when it takes it to a Float64, which is the last step of every exact sum: of
// 2^64 + 2049, one past the middle of two Float64s, and of the mean of 2^64 - 1 and 2050, which sum to it.
// And the exact sums as a user of chdf can write them today, `x.widen().mul(w.widen()).sum().div(w.widen().sum())`, widened once
// and twice: the SQL chdf itself writes for each input's types, what it gives, and how long it takes beside wavg.
// Last, how long each form takes over E19_ROWS rows of two Int64 columns made from `numbers` (fifty million unless it says
// otherwise, where the sum of the products passes 2^53): the least of three runs each, on whatever machine this is, so the
// ratios are what to read and not the seconds.
// The database `e19w` is created, and dropped first if it is there.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
import { ChdfError, t, tableRef } from "../../src/index.ts";

interface Input {
  readonly id: string;
  readonly why: string;
  readonly x: string;
  readonly w: string;
  readonly rows: readonly (readonly [bigint, bigint])[];
}

const INPUTS: readonly Input[] = [
  { id: "inside 2^53", why: "every reading agrees", x: "Int64", w: "Int64", rows: [[3n, 2n], [5n, 6n]] },
  { id: "weights that cancel", why: "the weights sum to -1; as Float64 each is 2^63 and they sum to 0", x: "Int64", w: "Int64", rows: [[7n, -(2n ** 63n - 1n)], [3n, 2n ** 63n - 2n]] },
  { id: "a weight past 2^53", why: "the weights sum to 2^53 + 2; as Float64 the first is 2^53 and one more does not move it", x: "UInt64", w: "UInt64", rows: [[1n, 2n ** 53n + 1n], [0n, 1n]] },
  { id: "values past 2^64", why: "the numerator is -2147483647 and the weights sum to 0; as Float64 both values are 2^128 and the numerator is 0", x: "UInt128", w: "Int32", rows: [[2n ** 128n - 1n, -2147483647n], [2n ** 128n - 2n, 2147483647n]] },
  { id: "distinct past 2^53", why: "three distinct pairs as integers; as Float64 the first two are one", x: "Int64", w: "Int64", rows: [[2n ** 53n, 1n], [2n ** 53n + 1n, 1n], [0n, 2n], [0n, 2n]] },
];

const wide = (type: string, column: string): string => `to${type.startsWith("U") ? "U" : ""}Int256(${column})`;
const FORMS: readonly { readonly id: string; readonly sql: (input: Input) => string }[] = [
  { id: "in 256 bits", sql: (i) => `avgWeightedOrNull(${wide(i.x, "x")}, ${wide(i.w, "w")})` },
  { id: "as the printer writes it", sql: () => "avgWeightedOrNull(toFloat64(x), toFloat64(w))" },
  { id: "Float64 by hand", sql: () => "sum(toFloat64(x) * toFloat64(w)) / sum(toFloat64(w))" },
  { id: "sums exact in 256 bits", sql: () => "toFloat64(sum(toInt256(x) * toInt256(w))) / toFloat64(sum(toInt256(w)))" },
  { id: "as the column stands", sql: () => "avgWeightedOrNull(x, w)" },
  { id: "distinct, as the printer writes it", sql: (i) => `avgWeightedDistinctOrNull(${wide(i.x, "x")}, ${wide(i.w, "w")})` },
  { id: "distinct, of Float64", sql: () => "avgWeightedDistinctOrNull(toFloat64(x), toFloat64(w))" },
];
const SETTINGS = ["", " SETTINGS compile_aggregate_expressions = 1, min_count_to_compile_aggregate_expression = 0, compile_expressions = 1, min_count_to_compile_expression = 0"] as const;

/** The quotient of two whole numbers as the nearest Float64: forty digits of it, read as a decimal. */
function quotient(top: bigint, bottom: bigint): string {
  if (bottom === 0n) return top === 0n ? "nan" : top > 0n ? "inf" : "-inf";
  const negative = top < 0n !== bottom < 0n;
  const [p, q] = [top < 0n ? -top : top, bottom < 0n ? -bottom : bottom];
  const digits = ((p * 10n ** 40n) / q).toString().padStart(41, "0");
  return String(Number(`${negative ? "-" : ""}${digits.slice(0, -40)}.${digits.slice(-40)}`));
}
const distinct = (rows: Input["rows"]): Input["rows"] => [...new Map(rows.map((row) => [row.join(","), row])).values()];
const exact = (rows: Input["rows"]): string => quotient(rows.reduce((sum, [x, w]) => sum + x * w, 0n), rows.reduce((sum, [, w]) => sum + w, 0n));

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS `e19w`");
db.exec("CREATE DATABASE `e19w`");
const ask = (sql: string): string => {
  try {
    return String(Object.values(db.query(sql)[0] ?? { v: "no row" })[0]);
  } catch (error) {
    return /Code: \d+\. DB::Exception: .{0,100}/.exec(String((error as Error).message))?.[0] ?? String(error).slice(0, 140);
  }
};

const inputs = INPUTS.map((input, n) => {
  const table = `\`e19w\`.\`t${n}\``;
  db.exec(`CREATE TABLE ${table} (\`g\` UInt8, \`x\` ${input.x}, \`w\` ${input.w}) ENGINE = Memory`);
  db.exec(`INSERT INTO ${table} VALUES ${input.rows.map(([x, w]) => `(1, ${x}, ${w})`).join(", ")}`);
  // Every answer a form gave, with and without a key, under both settings: toString, so that nan and the infinities are the server's words.
  const answers = Object.fromEntries(FORMS.map((form) => [form.id, [...new Set(SETTINGS.flatMap((settings) => [
    ask(`SELECT toString(${form.sql(input)}) AS \`v\` FROM ${table}${settings}`),
    ask(`SELECT toString(${form.sql(input)}) AS \`v\` FROM ${table} GROUP BY \`g\`${settings}`),
  ]))].sort()]));
  return { id: input.id, why: input.why, types: [input.x, input.w], rows: input.rows.map((row) => row.map(String)), exact: exact(input.rows), exactDistinct: exact(distinct(input.rows)), answers };
});

// ---- an integer past 2^64 as a Float64 ------------------------------------------------------------------------------------

// Float64 has multiples of 4096 from 2^64: 2^64 + 2049 is nearest to 2^64 + 4096. The mean is as the printer writes it for a UInt64.
const PAST = 2n ** 64n + 2049n;
const rounding = {
  integer: String(PAST),
  nearest: String(BigInt(Number(PAST))),
  asFloat64: ask(`SELECT toString(toUInt128(toFloat64(toInt256('${PAST}')))) AS \`v\``),
  mean: { of: [String(2n ** 64n - 1n), "2050"], roundedOnce: String(BigInt(Number(PAST) / 2)), given: ask("SELECT toString(toUInt128(avgOrNull(toUInt128(x)))) AS `v` FROM (SELECT arrayJoin([toUInt64(18446744073709551615), toUInt64(2050)]) AS x)") },
};

// ---- the exact sums written by hand in chdf ---------------------------------------------------------------------------------

type Ex = { widen(): Ex; mul(other: Ex): Ex; sum(): Ex; div(other: Ex): Ex };
const widened = (x: Ex, times: number): Ex => (times ? widened(x.widen(), times - 1) : x);
/** `x.widen().mul(w.widen()).sum().div(w.widen().sum())` over a table of these types, widened `times` times: chdf's SQL, or its refusal. */
function written(table: string, input: Pick<Input, "x" | "w">, times: number, keyed: boolean): { sql: string } | { refused: string } {
  const types = t as unknown as Record<string, never>;
  const ref = tableRef("e19w", table, { g: t.UInt8, x: types[input.x]!, w: types[input.w]! }) as unknown as { agg(f: (r: { x: Ex; w: Ex }) => object): { sql(): { sql: string } }; groupBy(key: string): { agg(f: (r: { x: Ex; w: Ex }) => object): { sql(): { sql: string } } } };
  const measure = (r: { x: Ex; w: Ex }) => ({ v: widened(r.x, times).mul(widened(r.w, times)).sum().div(widened(r.w, times).sum()) });
  try {
    return { sql: (keyed ? ref.groupBy("g") : ref).agg(measure).sql().sql };
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return { refused: error.code };
  }
}
/** The measure alone, as chdf wrote it, with the stage's alias taken off: the text to time over another source. */
const measureOf = (sql: string): string => /^SELECT (.*) AS `v` FROM /.exec(sql)![1]!.replaceAll("_chdf_0.", "").replaceAll("`", "");
type Written = { readonly refused: string } | { readonly measure: string; readonly answers: readonly string[] };
const byHand: Record<string, Written>[] = INPUTS.map((input, n) => Object.fromEntries(([["widened once", 1], ["widened twice", 2]] as const).map(([name, times]): [string, Written] => {
  const plain = written(`t${n}`, input, times, false);
  if ("refused" in plain) return [name, { refused: plain.refused }];
  const grouped = written(`t${n}`, input, times, true) as { sql: string };
  const answers = [...new Set(SETTINGS.flatMap((settings) => [plain.sql, grouped.sql].map((sql) => ask(`${sql.replace(/^SELECT (.*) AS `v` FROM /, (_, m: string) => `SELECT toString(${/^(?:_chdf_0\.`g` AS `g`, )?(.*)$/.exec(m)![1]}) AS \`v\` FROM `)}${settings}`))))].sort();
  return [name, { measure: measureOf(plain.sql), answers }];
})));

// ---- how long each form takes ---------------------------------------------------------------------------------------------

const ROWS = Number(process.env["E19_ROWS"] ?? 50_000_000);
const once = byHand[0]!["widened once"] as { measure: string };
const twice = byHand[0]!["widened twice"] as { measure: string };
const TIMED = [
  ...FORMS.filter((form) => !form.id.startsWith("distinct")),
  { id: "exact sums written in chdf, widened once", sql: () => once.measure },
  { id: "exact sums written in chdf, widened twice", sql: () => twice.measure },
];
const timedInput: Input = { id: "timed", why: "", x: "Int64", w: "Int64", rows: [] };
const source = `(SELECT toInt64(number % 1000003) AS x, toInt64(number % 997) AS w FROM numbers(${ROWS}))`;
const timing = ROWS > 0 ? TIMED.map((form) => {
  const sql = `SELECT toString(${form.sql(timedInput)}) AS \`v\` FROM ${source}`;
  let answer = "";
  const seconds = [0, 1, 2].map(() => {
    const started = process.hrtime.bigint();
    answer = ask(sql);
    return Number(process.hrtime.bigint() - started) / 1e9;
  });
  return { form: form.id, answer, seconds: Math.min(...seconds) };
}) : [];

const out = { experiment: "E19, integers inside avgWeighted", version: db.version(), engine: db.target.url ? "server" : "embedded", inputs: inputs.map((input, n) => ({ ...input, byHand: byHand[n] })), rounding, timing: { rows: ROWS, forms: timing } };
db.exec("DROP DATABASE IF EXISTS `e19w`");
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/weights-${out.engine === "embedded" ? "embedded" : out.version}.json`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);

console.log(`ClickHouse ${out.version} (${out.engine})`);
for (const input of inputs) {
  console.log(`\n${input.id} (${input.types.join(", ")}): ${input.why}\n  ${"the exact quotient, rounded once".padEnd(36)} ${input.exact}${input.exactDistinct === input.exact ? "" : `   over distinct pairs: ${input.exactDistinct}`}`);
  for (const [form, seen] of Object.entries(input.answers)) console.log(`  ${form.padEnd(36)} ${seen.join(" | ")}`);
  for (const [form, made] of Object.entries(byHand[inputs.indexOf(input)]!)) console.log(`  ${`written in chdf, ${form}`.padEnd(36)} ${"refused" in made ? `chdf refuses it: ${made.refused}` : `${made.answers.join(" | ")}   ${made.measure}`}`);
}
console.log(`\n${rounding.integer} as a Float64: ${rounding.asFloat64}, where the nearest is ${rounding.nearest}`);
console.log(`the mean of ${rounding.mean.of.join(" and ")}: ${rounding.mean.given}, where the exact sum over the count, rounded once, is ${rounding.mean.roundedOnce}`);
if (timing.length) {
  const least = Math.min(...timing.map((t) => t.seconds));
  console.log(`\n${ROWS} rows of two Int64 columns, the least of three runs`);
  for (const t of timing) console.log(`  ${t.form.padEnd(42)} ${t.seconds.toFixed(2)} s  ${(t.seconds / least).toFixed(1)}x  ${t.answer}`);
}
