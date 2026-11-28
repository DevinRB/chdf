// E20: a NULL operand is NULL whatever is stored under it.
//
//   node --no-warnings experiments/E20/under.ts                                            the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E20/under.ts     a server
//
// A Nullable column keeps a value under each NULL: `if(c, NULL, x)` and `nullIf(x, y)` leave x there, an INSERT stores it, on a
// Memory table and on a MergeTree one, and the server's functions compute over it before the NULL is put back. A conversion that
// fails past its bits then fails the query for a row whose answer is NULL.
//
// Here one row holds, in every Nullable column, a NULL over the largest value of its type, beside columns that hold the same
// values as they are. Every operator of decision 0045 that chdf compiles is asked through the public surface, with a NULL on the
// left, on the right and on both, and the mean and the wavg over that one row: NULL is due each time, under each profile.
// The database `e20_under` is created, and dropped first if it is there. Results go to results/under-<version>.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
import { t, tableRef } from "../../src/index.ts";
const db = new Engine();
db.exec("DROP DATABASE IF EXISTS e20_under");
db.exec("CREATE DATABASE e20_under");
const results: { table: string; statements: number; refused: number; notNull: string[] }[] = [];
const MOST: Record<string, string> = {
  "Decimal(9, 2)": "toDecimal32('9999999.99', 2)", "Decimal(18, 4)": "toDecimal64('99999999999999.9999', 4)", "Decimal(38, 10)": "toDecimal128('9999999999999999999999999999.9999999999', 10)",
  "Decimal(38, 38)": "toDecimal128('0.99999999999999999999999999999999999999', 38)", "Decimal(38, 0)": "toDecimal128('99999999999999999999999999999999999999', 0)",
  "Decimal(76, 4)": "toDecimal256('999999999999999999999999999999999999999999999999999999999999999999999999.9999', 4)",
  Int32: "toInt32(2147483647)", Int64: "toInt64('-9223372036854775808')", UInt64: "toUInt64('18446744073709551615')", Int128: "toInt128('170141183460469231731687303715884105727')", UInt128: "toUInt128('340282366920938463463374607431768211455')",
  Int256: "toInt256('57896044618658097711785492504343953926634992332820282019728792003956564819967')", UInt256: "toUInt256('115792089237316195423570985008687907853269984665640564039457584007913129639935')",
};
const types = Object.keys(MOST);
const spec = (text: string): any => { const m = /^Decimal\((\d+), (\d+)\)$/.exec(text); return m ? t.Decimal(Number(m[1]), Number(m[2])) : (t as any)[text]; };
const name = (text: string, nullable: boolean): string => `${nullable ? "n" : "v"}_${text.replace(/[^A-Za-z0-9]+/g, "_").replace(/_$/, "")}`;
for (const engine of ["Memory", "MergeTree ORDER BY k"]) {
  db.exec("DROP TABLE IF EXISTS e20_under.x");
  db.exec(`CREATE TABLE e20_under.x (k UInt8, ${types.flatMap((text) => [`${name(text, false)} ${text}`, `${name(text, true)} Nullable(${text})`]).join(", ")}) ENGINE = ${engine}`);
  db.exec(`INSERT INTO e20_under.x SELECT number AS k, ${types.flatMap((text) => [`${MOST[text]} AS ${name(text, false)}`, `if(number = 1, NULL, ${MOST[text]}) AS ${name(text, true)}`]).join(", ")} FROM numbers(2)`);
  const under = db.query(`SELECT ${types.map((text) => `toString(assumeNotNull(${name(text, true)})) = toString(${name(text, false)}) AS ${name(text, true)}`).join(", ")} FROM e20_under.x WHERE k = 1`)[0]!;
  if (Object.values(under).some((v) => v !== "1")) throw new Error(`the value under a NULL was not kept: ${JSON.stringify(under)}`);
  const x: any = tableRef("e20_under", "x", Object.fromEntries([["k", t.UInt8], ...types.flatMap((text) => [[name(text, false), spec(text)], [name(text, true), t.Nullable(spec(text))]])]));
  const settingsList: Record<string, string | number>[] = [{}, { short_circuit_function_evaluation: "disable" }, { decimal_check_overflow: 0 }, { min_count_to_compile_expression: 0 }, { enable_analyzer: 0 }];
  let [asked, refusedByChdf] = [0, 0];
  const wrong: string[] = [];
  const decimals = types.filter((text) => text.startsWith("Decimal"));
  for (const left of types) for (const right of types) {
    if (!left.startsWith("Decimal") && !right.startsWith("Decimal")) continue;
    for (const op of ["add", "sub", "mul", "div", "eq", "lt", "ge"]) for (const [ln, rn] of [[true, false], [false, true], [true, true]] as const) {
      let frame: any;
      try { frame = x.filter((r: any) => r.k.eq(1)).select((r: any) => ({ v: r[name(left, ln)][op](r[name(right, rn)]) })); frame.sql(); } catch { refusedByChdf++; continue; }
      for (const settings of settingsList) {
        asked++;
        let got: string;
        try { got = JSON.stringify(db.run(frame, settings)[0]!.v); } catch (e) { got = String(e).match(/Code: \d+[^:]*: [^:]{0,50}/)?.[0] ?? String(e).slice(0, 80); }
        if (got !== "null") wrong.push(`${op}(${ln ? "NULL " : ""}${left}, ${rn ? "NULL " : ""}${right}) under ${JSON.stringify(settings)}: ${got}`);
      }
    }
  }
  // The mean and the wavg over a group whose only row is NULL with a value under it, and with a second row.
  for (const d of decimals) for (const w of types) for (const [dn, wn] of [[true, false], [false, true], [true, true]] as const) {
    let frame: any;
    try { frame = x.filter((r: any) => r.k.eq(1)).agg((r: any) => ({ v: r[name(d, dn)].wavg(r[name(w, wn)]), m: r[name(d, true)].mean() })); frame.sql(); } catch { refusedByChdf++; continue; }
    for (const settings of settingsList) {
      asked++;
      let got: string;
      try { const row = db.run(frame, settings)[0]!; got = JSON.stringify([row.v, row.m]); } catch (e) { got = String(e).match(/Code: \d+[^:]*: [^:]{0,50}/)?.[0] ?? String(e).slice(0, 80); }
      if (got !== "[null,null]") wrong.push(`wavg(${dn ? "NULL " : ""}${d}, ${wn ? "NULL " : ""}${w}) under ${JSON.stringify(settings)}: ${got}`);
    }
  }
  console.log(`${db.version()} ${engine.slice(0, 9)}: ${asked} statements, ${refusedByChdf} chains refused at plan compile, ${wrong.length} not NULL`);
  for (const line of wrong.slice(0, 25)) console.log("  " + line);
  results.push({ table: engine.split(" ")[0]!, statements: asked, refused: refusedByChdf, notNull: wrong });
}
db.exec("DROP DATABASE e20_under");
const embedded = !process.env["CHDF_ENGINE_URL"];
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/under-${embedded ? "embedded" : db.version()}.json`, import.meta.url), JSON.stringify({ engine: embedded ? `embedded ${db.version()}` : `ClickHouse ${db.version()}`, date: new Date().toISOString().slice(0, 10), types, results }, null, 1) + "\n");
if (results.some((r) => r.notNull.length)) process.exit(1);
