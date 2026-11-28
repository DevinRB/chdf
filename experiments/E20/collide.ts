// E20: a constant the lowering writes is not taken for a parameter's.
//
//   node --no-warnings experiments/E20/collide.ts                                            the embedded engine
//   CHDF_ENGINE_URL=http://127.0.0.1:28123 node --no-warnings experiments/E20/collide.ts     a server
//
// On 26.8 under the old analyzer (`enable_analyzer = 0`) a literal in an aggregate's argument or in a grouping key is bound to
// the constant of the same text that the WHERE of the same SELECT left behind. A parameter is substituted as a conversion of a
// literal, `{p:Int16}` sent as 2 is `_CAST(2, 'Int16')`, and for a signed type of up to 64 bits that literal is a signed one. So
// after `WHERE k < {p:Int16}` the 2 of `sum(toDecimal128(x, 2))` is an Int8: the scale of a conversion must be unsigned (error
// 43), and `if(c, 0, u)` over an unsigned `u` is a Variant that `sum` reads as the number it is not. The long differential run
// met it: seed 2446 under the old analyzer.
//
// What is asked. A table of three rows passes a filter of 78 parameters of a signed type, sent as 0 to 77: every scale and every
// 0 and 1 a lowering writes. Behind the filter, through the public surface: every operator of decision 0045 over every pair of
// thirteen types with a decimal in it, as the argument of a reduction and as a grouping key, and the mean and the wavg. Each is
// asked three ways: without the filter under the new analyzer, which is the answer; with the filter under the old analyzer; and
// with the filter under the old analyzer after every `toUInt8(n)` of the text is put back to `n`, which is the text as it was
// first written. Where the server has no old analyzer the three agree and the run says so.
// The database `e20_collide` is created, and dropped first if it is there. Results go to results/collide-<version>.json.
import { mkdirSync, writeFileSync } from "node:fs";
import { Engine } from "../../dogfood/engine.ts";
import { count, param, t, tableRef, wireParams } from "../../src/index.ts";

const db = new Engine();
db.exec("DROP DATABASE IF EXISTS e20_collide");
db.exec("CREATE DATABASE e20_collide");
const oldAnalyzer = db.query("SELECT is_obsolete FROM system.settings WHERE name = 'enable_analyzer'")[0]?.["is_obsolete"] === "0";

/** For each type, three values that no operator takes past its type: the rows of the table. */
const VALUES: Record<string, readonly [string, string, string]> = {
  "Decimal(9, 2)": ["1.5", "2.25", "-3.5"], "Decimal(18, 4)": ["1.5", "2.25", "-3.5"], "Decimal(38, 10)": ["1.5", "2.25", "-3.5"],
  "Decimal(38, 38)": ["0.5", "0.25", "-0.125"], "Decimal(38, 0)": ["3", "7", "-2"], "Decimal(76, 4)": ["1.5", "2.25", "-3.5"],
  Int32: ["3", "7", "-2"], Int64: ["3", "7", "-2"], UInt64: ["3", "7", "2"], Int128: ["3", "7", "-2"], UInt128: ["3", "7", "2"], Int256: ["3", "7", "-2"], UInt256: ["3", "7", "2"],
};
const types = Object.keys(VALUES);
const decimals = types.filter((text) => text.startsWith("Decimal"));
const spec = (text: string): any => { const m = /^Decimal\((\d+), (\d+)\)$/.exec(text); return m ? t.Decimal(Number(m[1]), Number(m[2])) : (t as any)[text]; };
const name = (text: string, nullable: boolean): string => `${nullable ? "n" : "v"}_${text.replace(/[^A-Za-z0-9]+/g, "_").replace(/_$/, "")}`;
const value = (text: string, row: number): string => `CAST('${VALUES[text]![row]}', '${text}')`;
db.exec(`CREATE TABLE e20_collide.x (k Int64, ${types.flatMap((text) => [`${name(text, false)} ${text}`, `${name(text, true)} Nullable(${text})`]).join(", ")}) ENGINE = Memory`);
// The second row is NULL in every Nullable column, with its value kept under the NULL (under.ts).
for (const row of [0, 1, 2]) db.exec(`INSERT INTO e20_collide.x SELECT ${100 + row} AS k, ${types.flatMap((text) => [`${value(text, row)} AS ${name(text, false)}`, `if(number = ${row === 1 ? 0 : 1}, NULL, ${value(text, row)}) AS ${name(text, true)}`]).join(", ")} FROM numbers(1)`);
const x: any = tableRef("e20_collide", "x", Object.fromEntries([["k", t.Int64], ...types.flatMap((text) => [[name(text, false), spec(text)], [name(text, true), t.Nullable(spec(text))]])]));

// The filter: every row passes it, and it leaves behind a signed constant of every text from 0 to 77.
const HOSTILE = 78;
const bound = Object.fromEntries(Array.from({ length: HOSTILE }, (_, i) => [`p${i}`, i]));
const behind = (frame: any): any => frame.filter((r: any) => Array.from({ length: HOSTILE }, (_, i) => r.k.gt(param(`p${i}`)))).bind(bound);

interface Asked { readonly what: string; readonly make: (from: any) => any }
const asked: Asked[] = [];
let refused = 0;
const add = (what: string, make: (from: any) => any): void => {
  // A chain the compiler refuses is one with more places than digits (E-TYPE), and nothing else: anything else is this script's.
  try { make(x).sql(); make(behind(x)).sql(); asked.push({ what, make }); } catch (error) {
    if (!/^E-TYPE/.test(String((error as Error).message))) throw error;
    refused++;
  }
};
for (const left of types) for (const right of types) {
  if (!left.startsWith("Decimal") && !right.startsWith("Decimal")) continue;
  for (const nullable of [false, true]) {
    const [a, b] = [name(left, nullable), name(right, nullable)];
    const of = `${nullable ? "Nullable " : ""}${left} and ${right}`;
    for (const op of ["add", "sub", "mul", "div"]) {
      add(`max of ${op}: ${of}`, (from) => from.agg((r: any) => ({ v: r[a][op](r[b]).max() })));
      if (op !== "div") add(`sum of ${op}: ${of}`, (from) => from.agg((r: any) => ({ v: r[a][op](r[b]).sum() })));
      if (!nullable) add(`grouped by ${op}: ${of}`, (from) => from.assign((r: any) => ({ g: r[a][op](r[b]) })).groupBy("g").agg(() => ({ n: count() })).sortBy("g"));
    }
    for (const op of ["eq", "lt", "ge"]) add(`count where ${op}: ${of}`, (from) => from.agg((r: any) => ({ v: count().where(r[a][op](r[b])) })));
  }
}
for (const d of decimals) for (const w of types) for (const nullable of [false, true])
  add(`mean and wavg: ${nullable ? "Nullable " : ""}${d} by ${w}`, (from) => from.agg((r: any) => ({ v: r[name(d, nullable)].wavg(r[name(w, nullable)]), m: r[name(d, nullable)].mean() })));

const OLD = [{ enable_analyzer: 0 }, { enable_analyzer: 0, min_count_to_compile_expression: 0 }, { enable_analyzer: 0, short_circuit_function_evaluation: "disable" }] as const;
const tail = (settings: Record<string, string | number>): string => ` SETTINGS ${Object.entries(db.existing(settings)).map(([key, v]) => `${key} = ${typeof v === "number" ? v : `'${v}'`}`).join(", ")}`;
const said = (run: () => unknown): string => {
  try { return JSON.stringify(run()); } catch (e) {
    const m = /Code: (\d+)\. DB::Exception: ([^:]{0,80})/.exec(String(e));
    return m ? `error ${m[1]}: ${m[2]!.trim()}` : String(e).slice(0, 90);
  }
};
const [differs, bare, passing]: [string[], string[], string[]] = [[], [], []];
let statements = 0;
const kinds: Record<string, number> = {};
for (const { what, make } of asked) {
  const answer = said(() => db.run(make(x), { enable_analyzer: 1 }));
  statements++;
  const hostile = make(behind(x));
  const compiled = hostile.sql();
  for (const settings of OLD) {
    statements += 2;
    const got = said(() => db.run(hostile, settings));
    if (got !== answer) differs.push(`${what} under ${JSON.stringify(settings)}: ${got} where ${answer} is due`);
    // The text as it was first written: every constant bare.
    const first = said(() => db.query(compiled.sql.replace(/toUInt8\((\d+)\)/g, "$1") + tail(settings), wireParams(compiled as never)));
    if (settings !== OLD[0]) continue;
    if (first === answer) { passing.push(what); continue; }
    bare.push(`${what}: ${first} where ${answer} is due`);
    const kind = first.startsWith("error") ? first : "another answer";
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
}

// What the server does, in three statements of plain SQL: a scale, the scale of `divideDecimal`, and a 0 that stands in for an
// unsigned integer; each bare and each as `toUInt8`.
const plain = (sql: string, params: Record<string, unknown>): string => said(() => db.query(`${sql} SETTINGS enable_analyzer = 0`, params));
const controls = [
  ["sum(toDecimal128(v_Decimal_18_4, 4)) after WHERE k > {p:Int16}, p = 4", plain("SELECT sum(toDecimal128(v_Decimal_18_4, 4)) AS v FROM e20_collide.x WHERE k > {p:Int16}", { p: "4" })],
  ["the same with toUInt8(4)", plain("SELECT sum(toDecimal128(v_Decimal_18_4, toUInt8(4))) AS v FROM e20_collide.x WHERE k > {p:Int16}", { p: "4" })],
  ["the same with p = 5", plain("SELECT sum(toDecimal128(v_Decimal_18_4, 4)) AS v FROM e20_collide.x WHERE k > {p:Int16}", { p: "5" })],
  ["the same with {p:UInt16}, p = 4", plain("SELECT sum(toDecimal128(v_Decimal_18_4, 4)) AS v FROM e20_collide.x WHERE k > {p:UInt16}", { p: "4" })],
  ["the same with no aggregate: toDecimal128(v_Decimal_18_4, 4), p = 4", plain("SELECT toDecimal128(v_Decimal_18_4, 4) AS v FROM e20_collide.x WHERE k > {p:Int16} ORDER BY k LIMIT 1", { p: "4" })],
  ["max(divideDecimal(v_Decimal_18_4, v_Decimal_18_4, 5)) after WHERE k > {p:Int64}, p = 5", plain("SELECT max(divideDecimal(v_Decimal_18_4, v_Decimal_18_4, 5)) AS v FROM e20_collide.x WHERE k > {p:Int64}", { p: "5" })],
  ["sum(if(k = 101, 0, v_UInt64)) after WHERE k > {p:Int64}, p = 0: 5 is due", plain("SELECT sum(if(k = 101, 0, v_UInt64)) AS v FROM e20_collide.x WHERE k > {p:Int64}", { p: "0" })],
  ["the same with toUInt8(0)", plain("SELECT sum(if(k = 101, toUInt8(0), v_UInt64)) AS v FROM e20_collide.x WHERE k > {p:Int64}", { p: "0" })],
  ["the type of that if, as the server names it", plain("SELECT any(toTypeName(if(k = 101, 0, v_UInt64))) AS v FROM e20_collide.x WHERE k > {p:Int64}", { p: "0" })],
] as const;

console.log(`${db.version()}, the old analyzer ${oldAnalyzer ? "is here" : "is not here: the setting is obsolete, and the three ways agree"}`);
for (const [what, got] of controls) console.log(`  ${what}: ${got}`);
console.log(`${asked.length} chains (${refused} refused at plan compile), ${statements} statements`);
console.log(`as the printer writes them, behind the filter, under the old analyzer: ${differs.length} of ${asked.length * OLD.length} not the answer`);
for (const line of differs.slice(0, 20)) console.log("  " + line);
console.log(`with every constant bare, as first written: ${bare.length} of ${asked.length} chains not the answer; ${JSON.stringify(kinds)}`);
for (const line of bare.slice(0, 6)) console.log("  " + line);
db.exec("DROP DATABASE e20_collide");
const embedded = !process.env["CHDF_ENGINE_URL"];
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL(`results/collide-${embedded ? "embedded" : db.version()}.json`, import.meta.url), JSON.stringify({
  engine: embedded ? `embedded ${db.version()}` : `ClickHouse ${db.version()}`, date: new Date().toISOString().slice(0, 10), oldAnalyzer, types, parameters: HOSTILE,
  chains: asked.length, refused, statements, settings: OLD, controls: Object.fromEntries(controls),
  printed: { notTheAnswer: differs }, bare: { chains: bare.length, kinds, first: bare.slice(0, 40), right: passing },
}, null, 1) + "\n");
if (differs.length) process.exit(1);
