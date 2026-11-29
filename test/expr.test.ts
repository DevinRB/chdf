// The expr formula (spec §5.4, decision 0059; issue #38).
//
//   - The published grammar, spec/expr.ebnf, run by test/ebnf.ts, and the parser of src/formula.ts read the same texts:
//     every text of spec/expr.corpus as it is marked, and every text drawn from a soup of its tokens.
//   - A formula builds the tree its fluent form builds, with its names typed by the frame of the callback it is written in.
//   - What a formula cannot be is refused with its code, and says where.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, expr as typedExpr, fn, lit, param, t, tableRef } from "../src/index.ts";
import { parseFormula } from "../src/formula.ts";
import functions from "../spec/data/functions.json" with { type: "json" };
import { INTERPOLATION, grammar, reads } from "./ebnf.ts";
import { rng } from "./generate.ts";

/** expr, untyped: what a formula gives has no static type unless it is given one (contracts: expr<T>). */
const expr = typedExpr as any;
const rules = grammar(readFileSync(new URL("../spec/expr.ebnf", import.meta.url), "utf8"));
/** A corpus text as the grammar reads it: each interpolation one symbol. */
const symbols = (text: string): string => text.split("${}").join(INTERPOLATION);
const grammarReads = (text: string): boolean => reads(rules, "formula", symbols(text));
/** Whether the parser reads a text, its interpolations the values of a tagged template. */
function parserReads(text: string): boolean {
  try {
    parseFormula(text.split("${}"));
    return true;
  } catch (error) {
    if (!(error instanceof ChdfError)) throw error;
    return false;
  }
}
const unescape = (text: string): string => text.replace(/\\([tn\\])/g, (_, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"));
const corpus = readFileSync(new URL("../spec/expr.corpus", import.meta.url), "utf8")
  .split("\n")
  .filter((line) => /^[+-] /.test(line) || line === "-" || line === "+")
  .map((line) => ({ valid: line[0] === "+", text: unescape(line.slice(2)) }));

test("§5.4 [fixture]: the published grammar and the parser read the texts of the corpus as they are marked, and the grammar's built-ins are the contracts'", () => {
  assert.ok(corpus.length > 200, `${corpus.length} texts`);
  assert.ok(corpus.filter((c) => c.valid).length > 100 && corpus.filter((c) => !c.valid).length > 80);
  for (const { valid, text } of corpus) {
    assert.equal(grammarReads(text), valid, `spec/expr.ebnf ${valid ? "does not read" : "reads"} ${JSON.stringify(text)}`);
    assert.equal(parserReads(text), valid, `src/formula.ts ${valid ? "does not read" : "reads"} ${JSON.stringify(text)}`);
  }
  // The grammar's list of built-ins is the contracts' Builtin, in its order.
  const listed = /builtin\s*=([^;]*);/.exec(readFileSync(new URL("../spec/expr.ebnf", import.meta.url), "utf8"))![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual(listed, Object.keys(functions.functions));
});

test("§5.4 [property]: on texts drawn from a soup of the formula's tokens, the published grammar and the parser read the same ones", () => {
  const SOUP = ["a", "b", "né", '"x y"', '""', "1", "2.5", "1e3", "'s'", "''", "true", "false", "null", "${}", "and", "or", "not", "=", "!=", "<", "<=", ">", ">=", "==", "+", "-", "*", "/", "%", "^", "(", ")", ",", "str.lower", "dt.year", "fn.f", "keys", "sum", "x.y", ".", "!", "'"];
  const GLUE = ["", " ", " ", "  ", "\t"];
  let [read, refused] = [0, 0];
  for (let seed = 1; seed <= 3000; seed++) {
    const next = rng(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    let text = "";
    for (let n = 1 + Math.floor(next() * 7); n > 0; n--) text += pick(GLUE) + pick(SOUP);
    if (next() < 0.3) text += pick(GLUE);
    const both = [grammarReads(text), parserReads(text)];
    assert.equal(both[1], both[0], `seed ${seed}: ${JSON.stringify(text)}: the grammar ${both[0] ? "reads" : "does not read"} it, and the parser ${both[1] ? "does" : "does not"}`);
    both[0] ? read++ : refused++;
  }
  assert.ok(read > 150 && refused > 1000, `${read} read, ${refused} refused`);
});

// ---- the tree it builds ---------------------------------------------------------------------------------------------

const trades: any = tableRef("market", "trades", {
  price: t.Float64,
  qty: t.UInt32,
  fee: t.Nullable(t.Float64),
  amount: t.Decimal(38, 4),
  symbol: t.String,
  side: t.Enum("BUY", "SELL"),
  ts: t.DateTime64(3, "UTC"),
  flag: t.Bool,
  tags: t.Array(t.String),
  "it's": t.Int32,
});
type Row = any;
/** The plan of a select of one expression, built in the frame's callback. */
const tree = (build: (r: Row) => unknown): string => JSON.stringify((trades.select((r: Row) => ({ v: build(r) })) as unknown as { toIR(): { root: unknown } }).toIR().root);

test("§5.4, S23, S25 [fixture]: a formula builds the tree its fluent form builds: names are the frame's columns with their types, a value beside one takes its type, operators are their methods, and calls are the built-ins and fn", () => {
  const p = param("p");
  const cases: [string, (r: Row) => unknown, (r: Row) => unknown][] = [
    ["a name", () => expr`price`, (r) => r.price],
    ["a quoted name", () => expr`"it's" + 1`, (r) => r["it's"].add(1)],
    ["arithmetic and its precedence", () => expr`price * qty + fee / 2 - qty % 3`, (r) => r.price.mul(r.qty).add(r.fee.div(2)).sub(r.qty.mod(3))],
    ["brackets", () => expr`price * (qty + 1)`, (r) => r.price.mul(r.qty.add(1))],
    ["a minus binds less tightly than ^, which is right-associative", () => expr`-price ^ 2 ^ qty`, (r) => r.price.pow(lit(2, t.UInt32).pow(r.qty)).neg()],
    ["a minus on a number is a negative literal", () => expr`price * -2`, (r) => r.price.mul(-2)],
    ["a number beside a decimal is its exact text (S23)", () => expr`amount * 1.0001`, (r) => r.amount.mul("1.0001")],
    ["a number past 2^53 is exact", () => expr`amount + 9007199254740993`, (r) => r.amount.add("9007199254740993")],
    ["an exponent is a number of its own, beside a decimal too (S14)", () => expr`amount ^ 3`, (r) => r.amount.pow(3)],
    ["a value on the left takes the type of the right (S23)", () => expr`2 * price`, (r) => lit(2, t.Float64).mul(r.price)],
    ["comparisons", () => expr`price >= 10 and qty != 0 and symbol = 'SPY'`, (r) => r.price.ge(10).and(r.qty.ne(0)).and(r.symbol.eq("SPY"))],
    ["an Enum by its label", () => expr`side = 'BUY'`, (r) => r.side.eq("BUY")],
    ["not, and, or", () => expr`not flag and qty > 1 or price < 2`, (r) => r.flag.not().and(r.qty.gt(1)).or(r.price.lt(2))],
    ["not of a comparison", () => expr`not price = 1`, (r) => r.price.eq(1).not()],
    ["booleans", () => expr`flag = true`, (r) => r.flag.eq(true)],
    ["an interpolated value is a value as a method is given one", () => expr`price > ${10.5}`, (r) => r.price.gt(10.5)],
    ["an interpolated expression splices in", () => expr`${trades.c.price.mul(2)} + qty`, (r) => r.price.mul(2).add(r.qty)],
    ["a parameter takes the column's type in a comparison (S25), either way round", () => expr`price > ${p} and ${p} < price`, (r) => r.price.gt(p).and(r.price.gt(p))],
    ["two values, each of its own type", () => expr`1 + 2.5`, () => lit(1, t.Int64).add(lit(2.5, t.Float64))],
    ["a value alone", () => expr`'x'`, () => lit("x", t.String)],
    ["the string built-ins, receiver first", () => expr`str.lower(symbol) = 'spy' and str.slice(symbol, 1, 2) = 'SP' and str.len(symbol) > 2`, (r) => r.symbol.str.lower().eq("spy").and(r.symbol.str.slice(1, 2).eq("SP")).and(r.symbol.str.len().gt(2))],
    ["a needle, a prefix and a pattern", () => expr`str.contains(symbol, 'P') or str.startsWith(symbol, 'S') or str.like(symbol, '%Y')`, (r) => r.symbol.str.contains("P").or(r.symbol.str.startsWith("S")).or(r.symbol.str.like("%Y"))],
    ["a time's parts, a zone last", () => expr`dt.year(ts) + dt.hour(ts, 'Europe/Paris')`, (r) => r.ts.dt.year().add(r.ts.dt.hour({ tz: "Europe/Paris" }))],
    ["a floor with its step and its zone", () => expr`dt.floor(ts, '1d', 'UTC')`, (r) => r.ts.dt.floor("1d", { tz: "UTC" })],
    ["a time moved", () => expr`plus(ts, '5m') > minus(ts, '1h')`, (r) => r.ts.plus("5m").gt(r.ts.minus("1h"))],
    ["the array built-ins", () => expr`arr.len(tags) > 1 and arr.contains(tags, 'x') and arr.at(tags, -1) = 'y'`, (r) => r.tags.arr.len().gt(1).and(r.tags.arr.contains("x")).and(r.tags.arr.at(-1).eq("y"))],
    ["a server function", () => expr`fn.round(price, 2)`, (r) => fn.round!(r.price, 2)],
  ];
  for (const [what, formula, fluent] of cases) assert.equal(tree(formula), tree(fluent), what);
  // Written in a filter's callback, a sort key's or an aggregation's, the names are that frame's.
  assert.deepEqual(trades.filter(() => expr`price > 1`).toIR(), trades.filter((r: Row) => r.price.gt(1)).toIR());
  assert.deepEqual(trades.groupBy("symbol").agg(() => ({ v: expr`price * qty`.sum() })).toIR(), trades.groupBy("symbol").agg((r: Row) => ({ v: r.price.mul(r.qty).sum() })).toIR());
  // After a verb that changes the schema, the callback's names are the new frame's.
  const next = trades.select((r: Row) => ({ notional: r.price.mul(r.qty) }));
  assert.deepEqual(next.filter(() => expr`notional > 100`).toIR(), next.filter((r: Row) => r.notional.gt(100)).toIR());
});

test("§5.4, S23 [fixture]: outside a callback a name has no type until the frame that uses it gives it one, so it takes no literal; it compiles as the fluent form does", () => {
  // Built at the top level, the names are columns by name, typed where the plan compiles: the same SQL.
  const loose = expr`price * qty > fee`;
  assert.equal(trades.filter(loose as never).sql().sql, trades.filter((r: Row) => r.price.mul(r.qty).gt(r.fee)).sql().sql);
  assert.deepEqual((loose as unknown as { node: unknown }).node, { kind: "bin", op: "GT", lhs: { kind: "bin", op: "MUL", lhs: { kind: "col", name: "price" }, rhs: { kind: "col", name: "qty" } }, rhs: { kind: "col", name: "fee" } });
  // A literal needs a type beside it, which a name has only in a callback.
  assert.throws(() => expr`price * 2`, (error: ChdfError) => error.code === "E-TYPE" && /type unknown/.test(error.message));
  // In a callback of another frame, the names are that frame's: one it lacks is E-NAME, with the nearest it has.
  assert.throws(() => trades.select(() => ({ v: expr`prise * 2` })), (error: ChdfError) => error.code === "E-NAME" && error.message === 'E-NAME: The formula "prise * 2" names "prise", which this frame does not have. Did you mean "price"?');
  // In a join's condition a bare name says no side.
  const quotes = tableRef("market", "quotes", { price: t.Float64, symbol: t.String });
  assert.throws(() => trades.join(quotes, { on: "symbol", where: () => expr`price > 1` }), (error: ChdfError) => error.code === "E-NAME" && /says no side/.test(error.message));
  // Interpolated from its side, a column stands there as in the fluent form.
  assert.deepEqual(trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => expr`${l.price} > ${r.price}` }).toIR(), trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => l.price.gt(r.price) }).toIR());
});

test("§5.4 [fixture]: what a formula cannot be is refused with its code, and says where", () => {
  const refusal = (build: () => unknown): string => {
    try {
      build();
      return "built";
    } catch (error) {
      assert.ok(error instanceof ChdfError, String(error));
      return error.message;
    }
  };
  const inside = (text: TemplateStringsArray, ...values: unknown[]): string => refusal(() => trades.select(() => ({ v: expr(text, ...values) })));
  assert.equal(inside`price * `, 'E-TYPE: The formula "price * " ends where a value goes, at character 9 (spec §5.4). A formula is written as spec/expr.ebnf says.');
  assert.equal(inside`price == 1`, 'E-TYPE: The formula "price == 1" writes ==, at character 8 (spec §5.4). Equality is =.');
  assert.equal(inside`0 < price < 1`, 'E-TYPE: The formula "0 < price < 1" chains two comparisons, at character 11 (spec §5.4). Join them with and: a < b and b < c.');
  assert.equal(inside`flag and(flag)`, 'E-TYPE: The formula "flag and(flag)" needs a space after and, at character 9 (spec §5.4). A formula is written as spec/expr.ebnf says.');
  assert.equal(inside`a.b`, 'E-TYPE: The formula "a.b" writes a.b, and a formula has no member access, at character 1 (spec §5.4). Call a built-in with its receiver first, such as str.lower(name); quote a name that has a dot in it.');
  assert.equal(inside`symbol = 'SPY`, `E-TYPE: The formula "symbol = 'SPY" has a string that is not closed, at character 10 (spec §5.4). End it with ', and write ' inside it as ''.`);
  assert.equal(inside`price > ${1} and ${2} &`, 'E-TYPE: The formula "price > ${…} and ${…} &" has "&" at character 23, which no formula writes (spec §5.4). Write not, and, or, between spaces.');
  // A call that is no built-in is E-NAME: a method is called on the formula, a server function through fn.
  assert.equal(inside`sum(price)`, "E-NAME: The formula \"sum(price)\" calls sum, which is no built-in, at character 1 (spec §5.4). A method of an expression is called on the formula, expr`x`.sum(), and a server function is fn.sum.");
  assert.match(inside`lower(symbol)`, /^E-NAME: .* calls lower, which is no built-in, .*Did you mean keys\?|^E-NAME: .* calls lower, which is no built-in/);
  // null waits for lit(null, type), as it does everywhere; arr.map takes a function, which a formula does not write.
  assert.match(inside`fee = null`, /^E-CAPABILITY: null in a formula/);
  assert.equal(inside`arr.map(tags)`, "E-TYPE: arr.map takes a function, which a formula does not write (spec §5.4). Call it on the formula: expr`xs`.arr.map((x) => ...).");
  // What a method refuses, the formula refuses as the fluent form does: a fraction beside an integer (S23), a built-in on the wrong type.
  assert.equal(inside`qty + 1.5`, refusal(() => trades.select((r: Row) => ({ v: r.qty.add(1.5) })).sql()));
  assert.equal(inside`str.lower(price)`, refusal(() => trades.select((r: Row) => ({ v: r.price.str.lower() }))));
  // A plain call is not a template.
  assert.equal(refusal(() => expr("price")), "E-TYPE: expr is a tagged template: expr`price * qty`. Write the formula between backticks after expr.");
  // Nested deeper than a plan may be (L13), it says so rather than run out of stack.
  assert.match(refusal(() => expr([`${"(".repeat(300)}1${")".repeat(300)}`])), /is nested deeper than 256/);
});

test("L8 [fixture]: a formula splices nothing: its strings, its numbers and what it interpolates reach the server as parameters, and its names are quoted", () => {
  const hostile = "x'; DROP TABLE market.trades; --";
  const compiled = trades.filter(() => expr`symbol = 'x''; DROP TABLE market.trades; --' or symbol = ${hostile} or "it's" > 1`).sql();
  assert.ok(!compiled.sql.includes("DROP"), compiled.sql);
  assert.deepEqual(compiled.params.map((p: { value: unknown }) => p.value), [hostile, hostile, "1"]);
  assert.match(compiled.sql, /`it's`/);
});
