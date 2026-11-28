// E20: the forms of forms.ts are what the printer writes.
//
//   node --no-warnings experiments/E20/mirror.ts
//
// The experiment asked the forms as text, so that it could ask them beside the server's own operators. What it found stands for
// chdf only if the printer writes the same text. For every pair of the experiment's types, as they are and as Nullable, each
// operator is built through the public surface and compiled, and the SQL of its one column is compared with the form's: the
// same, up to the names of the two variables. A pair both refuse (a scale past the digits) is counted apart.
import { mkdirSync, writeFileSync } from "node:fs";
import { t, tableRef } from "../../src/index.ts";
import { arith, decimalDecimal, decimalInt, meanOf, quotient, quotientScale, ty, wavgOf, whole, type Arg } from "./forms.ts";
const DECIMALS = ["Decimal(9, 2)", "Decimal(18, 4)", "Decimal(18, 18)", "Decimal(38, 10)", "Decimal(38, 38)", "Decimal(76, 20)"];
const INTS = ["Int8", "Int32", "Int64", "UInt64", "Int128", "UInt128", "Int256", "UInt256"];
const spec = (text: string): any => { const m = /^Decimal\((\d+), (\d+)\)$/.exec(text); return m ? t.Decimal(Number(m[1]), Number(m[2])) : (t as any)[text]; };
let [same, differ, refused] = [0, 0, 0];
const shown: string[] = [];
const norm = (sql: string): string => sql.replaceAll("_chdf_x", "x").replaceAll("_chdf_y", "y").replace(/\(x, z\)/g, "(x, y)").replace(/\bz\b/g, "y");
for (const nullable of [false, true]) for (const left of [...DECIMALS, ...INTS]) for (const right of [...DECIMALS, ...INTS]) {
  if (!left.startsWith("Decimal") && !right.startsWith("Decimal") && left !== right) continue;
  const wrap = (s: any): any => (nullable ? t.Nullable(s) : s);
  const x: any = tableRef("d", "x", { a: wrap(spec(left)), b: wrap(spec(right)) });
  const arg = (name: string, text: string): Arg => ({ sql: `_chdf_0.\`${name}\``, ty: ty(text), nullable });
  const [a, b] = [arg("a", left), arg("b", right)];
  const decimalPair = left.startsWith("Decimal") || right.startsWith("Decimal");
  const forms: Record<string, [string, () => string | null]> = decimalPair ? {
    add: ["add", () => arith("+", a, b)], sub: ["sub", () => arith("-", a, b)], mul: ["mul", () => arith("*", a, b)],
    div: ["div", () => quotient(a, b, quotientScale(a.ty, b.ty), "half")],
    ...Object.fromEntries(([["eq", "="], ["ne", "!="], ["lt", "<"], ["le", "<="], ["gt", ">"], ["ge", ">="]] as const).map(([method, op]) => [method, [method, () => (left.startsWith("Decimal") && right.startsWith("Decimal") ? decimalDecimal(op, a, b) : left.startsWith("Decimal") ? decimalInt(op, a, b) : decimalInt(({ "=": "=", "!=": "!=", "<": ">", "<=": ">=", ">": "<", ">=": "<=" } as const)[op], b, a))]])),
  } : { floordiv: ["floordiv", () => whole("floordiv", a, b)], mod: ["mod", () => whole("mod", a, b)] };
  // The reductions, over every row: the text between SELECT and its alias.
  const reduced: [string, (r: any) => any, () => string | null][] = [];
  if (left.startsWith("Decimal")) reduced.push([`wavg(${left}, ${right})`, (r) => r.a.wavg(r.b), () => wavgOf(a, b)]);
  if (left.startsWith("Decimal") && left === right) reduced.push([`mean(${left})`, (r) => r.a.mean(), () => meanOf(a)]);
  for (const [what, make, form] of reduced) {
    let printed: string | null;
    try { printed = /^SELECT (.*) AS `v` FROM /.exec(x.agg((r: any) => ({ v: make(r) })).sql().sql)![1]!; } catch { printed = null; }
    const expected = form();
    if (printed === null || expected === null) { if ((printed === null) !== (expected === null)) { differ++; shown.push(`${what}${nullable ? " Nullable" : ""}: one side refuses: printer ${printed}, form ${expected}`); } else refused++; continue; }
    if (norm(printed) === norm(expected)) same++;
    else { differ++; if (shown.length < 12) shown.push(`${what}${nullable ? " Nullable" : ""}:\n    printer ${norm(printed)}\n    form    ${norm(expected)}`); }
  }
  for (const [method, [, form]] of Object.entries(forms)) {
    let printed: string | null;
    try { printed = /^SELECT (.*) AS `v` FROM /.exec(x.select((r: any) => ({ v: r.a[method](r.b) })).sql().sql)![1]!; } catch { printed = null; }
    const expected = form();
    if (printed === null || expected === null) { if ((printed === null) !== (expected === null)) { differ++; shown.push(`${method}(${left}, ${right})${nullable ? " Nullable" : ""}: one side refuses: printer ${printed}, form ${expected}`); } else refused++; continue; }
    if (norm(printed) === norm(expected)) same++;
    else { differ++; if (shown.length < 12) shown.push(`${method}(${left}, ${right})${nullable ? " Nullable" : ""}:\n    printer ${norm(printed)}\n    form    ${norm(expected)}`); }
  }
}
console.log(`${same} forms are the text the printer writes, ${differ} differ, ${refused} are refused by both`);
for (const line of shown) console.log("  " + line);
mkdirSync(new URL("results/", import.meta.url), { recursive: true });
writeFileSync(new URL("results/mirror.json", import.meta.url), JSON.stringify({ date: new Date().toISOString().slice(0, 10), same, differ, refused, differing: shown }, null, 1) + "\n");
if (differ) process.exit(1);
