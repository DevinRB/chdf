// E20: what the forms cost, beside the server's own operator.
//
//   node --no-warnings experiments/E20/timing.ts                                            the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E20/timing.ts     a server
//   E20_ROWS=3000000                                                                        the rows of the table (default)
//
// One MergeTree table of E20_ROWS rows. Each form is asked three times as `SELECT sum(cityHash64(toString(v)))` over the table,
// so that every row is computed and nothing but a number comes back, and the best of the three is kept. A form is written by
// forms.ts, as the printer writes it (mirror.ts); beside it stands the operator as the server takes it, which is not the same
// answer (it truncates, it wraps, and it fails on a zero divisor, so its divisor is under nullIf here) and is the price of
// doing nothing. The database `e20_timing` is created, and dropped first if it is there. Results go to
// results/timing-<version>.json.

import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
import { arith, decimalInt, quotient, ty, whole, type Arg } from "./forms.ts";

const db = new Engine();
const N = Number(process.env["E20_ROWS"] ?? 3_000_000);
db.exec("DROP DATABASE IF EXISTS e20_timing");
db.exec("CREATE DATABASE e20_timing");
db.exec("CREATE TABLE e20_timing.t (d18 Decimal(18, 4), n18 Nullable(Decimal(18, 4)), d38 Decimal(38, 10), n38 Nullable(Decimal(38, 10)), w Decimal(76, 20), i Int32, ni Nullable(Int32), j Int32) ENGINE = MergeTree ORDER BY tuple()");
db.exec(`INSERT INTO e20_timing.t SELECT
  toDecimal64(number % 1000003, 4) / 7 + 1 AS d18, if(number % 5 = 0, NULL, d18) AS n18,
  toDecimal128(number, 10) / 3 + 1 AS d38, if(number % 5 = 0, NULL, d38) AS n38, toDecimal256(number, 20) / 3 + 1 AS w,
  toInt32(number % 97) - 3 AS i, if(number % 5 = 0, NULL, i) AS ni, toInt32(number % 1009) - 500 AS j
  FROM numbers(${N})`);

const col = (name: string, type: string, nullable = false): Arg => ({ sql: name, ty: ty(type), nullable });
const [d18, n18, d38, n38, w, i, ni, j] = [col("d18", "Decimal(18, 4)"), col("n18", "Decimal(18, 4)", true), col("d38", "Decimal(38, 10)"), col("n38", "Decimal(38, 10)", true), col("w", "Decimal(76, 20)"), col("i", "Int32"), col("ni", "Int32", true), col("j", "Int32")];

/** What is timed: a group, a name, and the SQL of one column. */
const FORMS: readonly (readonly [group: string, name: string, sql: string])[] = [
  ["control", "a column read and hashed", "d18"],
  ["control", "a Float64 quotient, as `/` of two integers is written", "toFloat64(d18) / toFloat64(i)"],

  ["product", "the server's own: Decimal(18, 4) * Int32", "(d18 * i)"],
  ["product", "chdf, in 128 bits: Decimal(18, 4) * Int32", arith("*", d18, i)!],
  ["product", "the server's own: Decimal(38, 10) * Decimal(18, 4), which wraps", "(d38 * d18)"],
  ["product", "chdf, in 256 bits and back: Decimal(38, 10) * Decimal(18, 4)", arith("*", d38, d18)!],
  ["product", "chdf, the same with an operand that can be NULL: 0 under the NULL", arith("*", n38, d18)!],
  ["sum", "the server's own: Decimal(38, 10) + Decimal(18, 4)", "(d38 + d18)"],
  ["sum", "chdf, in 256 bits and back: Decimal(38, 10) + Decimal(18, 4)", arith("+", d38, d18)!],

  ["quotient", "the server's own, truncated, over nullIf: Decimal(18, 4) / Int32", "(d18 / nullIf(i, 0))"],
  ["quotient", "chdf, in 128 bits: Decimal(18, 4) / Int32", quotient(d18, i, 4, "half")],
  ["quotient", "chdf, in 128 bits, a dividend and a divisor that can be NULL", quotient(n18, ni, 4, "half")],
  ["quotient", "divideDecimal for the same, in a function of its own", `arrayMap((x, z) -> if(z = 0, NULL, toDecimal128(round(divideDecimal(x, toDecimal128(if(z = 0, 1, z), 0), 5), 4), 4)), [d18], [i])[1]`],
  ["quotient", "the server's own, truncated, over nullIf: Decimal(38, 10) / Decimal(18, 4)", "(d38 / nullIf(d18, 0))"],
  ["quotient", "chdf, in 256 bits: Decimal(38, 10) / Decimal(18, 4)", quotient(d38, d18, 10, "half")],
  ["quotient", "chdf, the same with a dividend that can be NULL: 0 under the NULL", quotient(n38, d18, 10, "half")],
  ["quotient", "chdf, by divideDecimal: Decimal(76, 20) / Decimal(18, 4)", quotient(w, d18, 20, "half")],

  ["whole division", "the server's own, toward zero: intDivOrNull(Int32, Int32)", "intDivOrNull(i, j)"],
  ["whole division", "the same arithmetic with each operand written where it is read, and no function", "toInt32(intDivOrNull(i, j) - (sign(moduloOrZero(i, j)) * sign(j) < 0))"],
  ["whole division", "chdf: floordiv of Int32", whole("floordiv", i, j)],
  ["whole division", "chdf: mod of Int32", whole("mod", i, j)],

  ["comparison", "the server's own: Decimal(18, 4) < Int32", "(d18 < i)"],
  ["comparison", "chdf: Decimal(18, 4) < Int32", decimalInt("<", d18, i)],
  ["comparison", "chdf: Decimal(18, 4) = Int32", decimalInt("=", d18, i)],
];

const rows: { group: string; form: string; seconds: number | null; said: string }[] = [];
for (const [group, name, sql] of FORMS) {
  const times: number[] = [];
  let said = "";
  for (let run = 0; run < 3; run++) {
    const started = performance.now();
    try {
      const answer = db.query(`SELECT sum(cityHash64(toString(v))) AS h, countIf(isNull(v)) AS nulls FROM (SELECT ${sql} AS v FROM e20_timing.t)`)[0]!;
      said = `${answer["nulls"]} NULL`;
    } catch (error) {
      said = String((error as Error).message ?? error).split("\n")[0]!.slice(0, 160);
      break;
    }
    times.push((performance.now() - started) / 1000);
  }
  const best = times.length === 3 ? Math.min(...times) : null;
  rows.push({ group, form: name, seconds: best === null ? null : Number(best.toFixed(3)), said });
  console.log(`${group.padEnd(15)} ${(best === null ? "failed" : best.toFixed(2) + " s").padStart(8)}  ${name}${best === null ? `: ${said}` : ""}`);
}
db.exec("DROP DATABASE e20_timing");
const embedded = !process.env["CHDF_ENGINE_URL"];
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/timing-${embedded ? "embedded" : db.version()}.json`, import.meta.url), JSON.stringify({ engine: embedded ? `embedded ${db.version()}` : `ClickHouse ${db.version()}`, date: new Date().toISOString().slice(0, 10), rows: N, forms: rows }, null, 1) + "\n");
