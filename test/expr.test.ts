// The expr formula (spec §5.4, decision 0059; issue #38).
//
//   - The published grammar, spec/expr.ebnf, run by test/ebnf.ts, and the parser of src/formula.ts read the same texts:
//     every text of spec/expr.corpus as it is marked, and every text drawn from a soup of its tokens.
//   - A formula builds the tree its fluent form builds, with its names typed by the frame of the callback it is written in.
//   - What a formula cannot be is refused with its code, and says where.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, count, desc, expr as typedExpr, fn, lit, param, planHash, t, tableRef, when, where, type TFloat } from "../src/index.ts";
import { REDUCTIONS, parseFormula } from "../src/formula.ts";
import { Engine } from "../dogfood/engine.ts";
import functions from "../spec/data/functions.json" with { type: "json" };
import { INTERPOLATION, grammar, reads } from "./ebnf.ts";
import { rng } from "./generate.ts";

/** expr, untyped: what a formula gives has no static type unless it is given one (contracts: expr<T>). */
const expr = typedExpr as any;
const ebnfText = readFileSync(new URL("../spec/expr.ebnf", import.meta.url), "utf8");
const rules = grammar(ebnfText);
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

test("§5.4 [fixture]: the published grammar and the parser read the texts of the corpus as they are marked, and the grammar's built-ins and reductions match the implementation", () => {
  assert.ok(corpus.length > 200, `${corpus.length} texts`);
  assert.ok(corpus.filter((c) => c.valid).length > 100 && corpus.filter((c) => !c.valid).length > 80);
  for (const { valid, text } of corpus) {
    assert.equal(grammarReads(text), valid, `spec/expr.ebnf ${valid ? "does not read" : "reads"} ${JSON.stringify(text)}`);
    assert.equal(parserReads(text), valid, `src/formula.ts ${valid ? "does not read" : "reads"} ${JSON.stringify(text)}`);
  }
  // The grammar's list of built-ins is the contracts' Builtin, in its order, and its reductions are REDUCTIONS.
  const listed = /builtin\s*=([^;]*);/.exec(ebnfText)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual(listed, Object.keys(functions.functions));
  const reds = /reduction\s*=([^;]*);/.exec(ebnfText)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual(reds, REDUCTIONS);
});

test("§5.4 [property]: on texts drawn from a soup of the formula's tokens, the published grammar and the parser read the same ones", () => {
  const SOUP = ["a", "b", "né", '"x y"', '""', "1", "2.5", "1e3", "'s'", "''", "true", "false", "null", "${}", "and", "or", "not", "=", "!=", "<", "<=", ">", ">=", "==", "+", "-", "*", "/", "%", "^", "(", ")", ",", "str.lower", "dt.year", "fn.f", "keys", "sum", "count", "mean", "x.y", ".", "!", "'"];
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

test("§5.4, S23 [fixture]: outside a callback a formula defers binding to the frame verb that receives it, and refuses untyped literals on a schemaless frame or unbound fluent call", () => {
  // Built at the top level without untyped literals, the names are columns by name and keep their node; passing to a frame re-types them.
  const loose = expr`price * qty > fee`;
  assert.equal(trades.filter(loose as never).sql().sql, trades.filter((r: Row) => r.price.mul(r.qty).gt(r.fee)).sql().sql);
  assert.deepEqual((loose as unknown as { node: unknown }).node, { kind: "bin", op: "GT", lhs: { kind: "bin", op: "MUL", lhs: { kind: "col", name: "price" }, rhs: { kind: "col", name: "qty" } }, rhs: { kind: "col", name: "fee" } });
  // Built at the top level with literals, a formula defers binding until a typed frame verb receives it (decision 0081).
  const doubled = expr`price * 2`;
  assert.equal(planHash(trades.assign({ p2: doubled }).toIR()), planHash(trades.assign((r: Row) => ({ p2: r.price.mul(2) })).toIR()));
  // On a schemaless frame or an unsupported fluent method outside a frame, a literal beside an unknown type still fails (S23).
  const schemaless: any = tableRef("market", "trades");
  assert.throws(() => schemaless.assign({ p2: doubled }), (error: ChdfError) => error.code === "E-TYPE" && /type unknown/.test(error.message));
  assert.throws(() => doubled.add(1), (error: ChdfError) => error.code === "E-TYPE" && /type unknown/.test(error.message));
  // In a callback of another frame, the names are that frame's: one it lacks is E-NAME, with the nearest it has.
  assert.throws(() => trades.select(() => ({ v: expr`prise * 2` })), (error: ChdfError) => error.code === "E-NAME" && error.message === 'E-NAME: The formula "prise * 2" names "prise", which this frame does not have. Did you mean "price"?');
  assert.throws(() => trades.select({ v: expr`prise * 2` }), (error: ChdfError) => error.code === "E-NAME" && error.message === 'E-NAME: The formula "prise * 2" names "prise", which this frame does not have. Did you mean "price"?');
  // In a join's condition a bare name says no side.
  const quotes = tableRef("market", "quotes", { price: t.Float64, symbol: t.String });
  assert.throws(() => trades.join(quotes, { on: "symbol", where: () => expr`price > 1` }), (error: ChdfError) => error.code === "E-NAME" && /says no side/.test(error.message));
  const prebuilt = where`price > 1`;
  assert.throws(() => trades.join(quotes, { on: "symbol", where: () => prebuilt }), (error: ChdfError) => error.code === "E-NAME" && /says no side/.test(error.message));
  // Interpolated from its side, a column stands there as in the fluent form.
  assert.deepEqual(trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => expr`${l.price} > ${r.price}` }).toIR(), trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => l.price.gt(r.price) }).toIR());
  assert.deepEqual(trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => where`${l.price} > ${r.price}` }).toIR(), trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => l.price.gt(r.price) }).toIR());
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
  // A call that is no built-in or reduction is E-NAME: a method is called on the formula, a server function through fn.
  assert.equal(inside`abs(price)`, "E-NAME: The formula \"abs(price)\" calls abs, which is no built-in, at character 1 (spec §5.4). A method of an expression is called on the formula, expr`x`.abs(), and a server function is fn.abs.");
  assert.match(inside`lower(symbol)`, /^E-NAME: .* calls lower, which is no built-in/);
  // null waits for lit(null, type), as it does everywhere; arr.map takes a function, which a formula does not write.
  assert.match(inside`fee = null`, /^E-CAPABILITY: null in a formula/);
  assert.equal(inside`arr.map(tags)`, "E-TYPE: arr.map takes a function, which a formula does not write (spec §5.4). Call it on the formula: expr`xs`.arr.map((x) => ...).");
  // What a method refuses, the formula refuses as the fluent form does: a fraction beside an integer (S23), a built-in on the wrong type.
  assert.equal(inside`qty + 1.5`, refusal(() => trades.select((r: Row) => ({ v: r.qty.add(1.5) })).sql()));
  assert.equal(inside`str.lower(price)`, refusal(() => trades.select((r: Row) => ({ v: r.price.str.lower() }))));
  // A plain call is not a template.
  assert.equal(refusal(() => expr("price")), "E-TYPE: expr is a tagged template: expr`price * qty`. Write the formula between backticks after expr.");
  assert.equal(refusal(() => (where as any)("price > 1")), "E-TYPE: where is a tagged template: where`price > 100`. Write the formula between backticks after where.");
  // Nested deeper than a plan may be (L13), it says so rather than run out of stack.
  assert.match(refusal(() => expr([`${"(".repeat(300)}1${")".repeat(300)}`])), /is nested deeper than 256/);
});

test("L8 [fixture]: a formula splices nothing: its strings, its numbers and what it interpolates reach the server as parameters, and its names are quoted", () => {
  const hostile = "x'; DROP TABLE market.trades; --";
  const compiled = trades.filter(() => expr`symbol = 'x''; DROP TABLE market.trades; --' or symbol = ${hostile} or "it's" > 1`).sql();
  assert.ok(!compiled.sql.includes("DROP"), compiled.sql);
  assert.deepEqual(compiled.params.map((p: { value: unknown }) => p.value), [hostile, hostile, "1"]);
  assert.match(compiled.sql, /`it's`/);
  // Direct where`...` without callback obeys L8 identically.
  const direct = trades.filter(where`symbol = 'x''; DROP TABLE market.trades; --' or symbol = ${hostile} or "it's" > 1`).sql();
  assert.equal(direct.sql, compiled.sql);
  assert.deepEqual(direct.params, compiled.params);
});

test("§5.4 [fixture]: SYN2 predicate where`...` and untyped expr`...` work directly in filter(), .where(), when(), and combinators without callbacks or expr<TBool>", () => {
  const p = param("minPx");
  // Direct in filter() without callback wrapper, matching fluent plan & planHash (§3.1 rule 7).
  const f1 = trades.filter(where`price > 100 and side = 'BUY' and str.lower(symbol) = 'spy'`);
  const f1Fluent = trades.filter((r: Row) => r.price.gt(100).and(r.side.eq("BUY")).and(r.symbol.str.lower().eq("spy")));
  assert.equal(planHash(f1.toIR()), planHash(f1Fluent.toIR()));
  // Untyped expr directly in filter() and inside callback (#216).
  assert.equal(planHash(trades.filter(typedExpr`price > 100 and side = 'BUY'`).toIR()), planHash(trades.filter((r: Row) => r.price.gt(100).and(r.side.eq("BUY"))).toIR()));
  assert.equal(planHash(trades.filter(() => typedExpr`price > 100 and side = 'BUY'`).toIR()), planHash(trades.filter((r: Row) => r.price.gt(100).and(r.side.eq("BUY"))).toIR()));
  // Array of deferred predicates, placeholder interpolation, boolean combinators (.and/.or/.not), and reuse across frames.
  const reusable = where`price > ${p}`;
  const combined = trades.filter([reusable, where`side = 'SELL'`.not().and(where`qty >= 10`)]);
  const combinedFluent = trades.filter((r: Row) => [r.price.gt(p), r.side.eq("SELL").not().and(r.qty.ge(10))]);
  assert.equal(planHash(combined.toIR()), planHash(combinedFluent.toIR()));
  const otherFrame = tableRef("market", "other", { price: t.Decimal(18, 4) });
  assert.equal(planHash(otherFrame.filter(reusable).toIR()), planHash(otherFrame.filter((r) => r.price.gt(p)).toIR()));
  // Composing deferred formulas by interpolation.
  const hi = where`price > 100`;
  const hiBuy = where`${hi} and side = 'BUY'`;
  assert.equal(planHash(trades.filter(hiBuy).toIR()), planHash(trades.filter((r: Row) => r.price.gt(100).and(r.side.eq("BUY"))).toIR()));
  // Inside count().where(...) and when(...) without callbacks, plus sortBy(expr`...`.desc()).
  const aggWithWhere = trades.groupBy("symbol").agg({ big: count().where(where`price > 100 and side = 'BUY'`) });
  const aggFluent = trades.groupBy("symbol").agg((r: Row) => ({ big: count().where(r.price.gt(100).and(r.side.eq("BUY"))) }));
  assert.equal(planHash(aggWithWhere.toIR()), planHash(aggFluent.toIR()));
  const tiered = trades.assign({ tier: when([[where`price > 100`, lit("hi", t.String)]], "lo") });
  const tieredFluent = trades.assign((r: Row) => ({ tier: when([[r.price.gt(100), lit("hi", t.String)]], "lo") }));
  assert.equal(planHash(tiered.toIR()), planHash(tieredFluent.toIR()));
  assert.equal(planHash(trades.sortBy(desc(typedExpr`price * qty`)).toIR()), planHash(trades.sortBy((r: Row) => r.price.mul(r.qty).desc()).toIR()));
  // Refusals: closed enum domain (E-VALUE), typo (E-NAME), non-bool (E-TYPE), reduction in where (E-COMBO).
  assert.throws(() => trades.filter(where`side = 'HOLD'`), (e: ChdfError) => e.code === "E-VALUE");
  assert.throws(() => trades.filter(where`prise > 100`), (e: ChdfError) => e.code === "E-NAME" && /Did you mean "price"/.test(e.message));
  assert.throws(() => where`1 + 2`, (e: ChdfError) => e.code === "E-TYPE" && /boolean/.test(e.message));
  assert.throws(() => trades.filter(where`price + 1`), (e: ChdfError) => e.code === "E-TYPE" && /boolean/.test(e.message));
  assert.throws(() => trades.filter(typedExpr`price + 1`), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => where`sum(price) > 100`, (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => trades.filter(() => where`sum(price) > 100`), (e: ChdfError) => e.code === "E-COMBO");
});

test("§5.4, S3, S4, S11, S12, S13, S14 [fixture]: SYN2 reductions inside expr in .agg() build identical plans to fluent reductions and enforce E-COMBO and E-ROLE", () => {
  const ordered = tableRef("market", "bars", {
    symbol: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    price: t.Float64,
    qty: t.UInt32,
    ret: t.Float64,
    mkt: t.Float64,
    noi: t.Decimal(18, 2),
    valuation: t.Decimal(18, 2),
  }).withRoles({
    eventTime: "ts",
    tieBreakSeq: "seq",
    measures: [
      ["noi", { kind: "additive", unit: "USD" }],
      ["valuation", { kind: "snapshot", entityKey: ["symbol"] }],
      ["ret", { kind: "ratio", numerator: "noi", denominator: "valuation" }],
    ],
  });

  // All 16 reduction kernels in expr match fluent trees and hashes identically (§3.1 rule 7).
  const viaExpr = ordered.groupBy("symbol").agg({
    n: typedExpr`count()`,
    nonNullPx: typedExpr`count(price)`,
    vwap: typedExpr<TFloat>`sum(price * qty) / sum(qty)`,
    sumNull: typedExpr`sumOrNull(qty)`,
    avgPx: typedExpr`mean(price)`,
    lo: typedExpr`min(price)`,
    hi: typedExpr`max(price)`,
    uniqPx: typedExpr`nunique(price)`,
    p95: typedExpr`quantile(price, 0.95)`,
    med: typedExpr`median(price)`,
    sd: typedExpr`std(ret)`,
    sdPop: typedExpr`std(ret, 0)`,
    v: typedExpr`var(mkt)`,
    vPop: typedExpr`var(mkt, 0)`,
    beta: typedExpr<TFloat>`cov(ret, mkt) / var(mkt)`,
    betaPop: typedExpr<TFloat>`cov(ret, mkt, 0) / var(mkt, 0)`,
    rho: typedExpr`corr(ret, mkt)`,
    w: typedExpr`wavg(price, qty)`,
    open: typedExpr`first(price)`,
    close: typedExpr`last(price)`,
    periodRet: typedExpr<TFloat>`(last(price) / first(price) - 1) * 100`,
    bigShare: typedExpr<TFloat>`${count().where(where`price > 100`)} / count()`,
  });
  const viaFluent = ordered.groupBy("symbol").agg((r) => ({
    n: count(),
    nonNullPx: r.price.count(),
    vwap: r.price.mul(r.qty).sum().div(r.qty.sum()),
    sumNull: r.qty.sumOrNull(),
    avgPx: r.price.mean(),
    lo: r.price.min(),
    hi: r.price.max(),
    uniqPx: r.price.nunique(),
    p95: r.price.quantile(0.95),
    med: r.price.median(),
    sd: r.ret.std(),
    sdPop: r.ret.std({ ddof: 0 }),
    v: r.mkt.var(),
    vPop: r.mkt.var({ ddof: 0 }),
    beta: r.ret.cov(r.mkt).div(r.mkt.var()),
    betaPop: r.ret.cov(r.mkt, { ddof: 0 }).div(r.mkt.var({ ddof: 0 })),
    rho: r.ret.corr(r.mkt),
    w: r.price.wavg(r.qty),
    open: r.price.first(),
    close: r.price.last(),
    periodRet: r.price.last().div(r.price.first()).sub(1).mul(100),
    bigShare: count().where(r.price.gt(100)).div(count()),
  }));
  assert.equal(planHash(viaExpr.toIR()), planHash(viaFluent.toIR()));
  assert.equal(viaExpr.sql().sql, viaFluent.sql().sql);

  // Columns named `count` or `sum` stay valid identifiers when not followed by `(`.
  const namedCols = tableRef("x", "y", { count: t.UInt32, sum: t.Float64 });
  assert.equal(planHash(namedCols.groupBy("count").agg({ total: typedExpr`sum(sum) + count()` }).toIR()), planHash(namedCols.groupBy("count").agg((r) => ({ total: r.sum.sum().add(count()) })).toIR()));

  // Real-estate decimal cap rate: sum(noi) / sum(valuation) obeys S13 decimal arithmetic and S23 literal typing.
  const props = tableRef("re", "properties", { market: t.String, noi: t.Decimal(18, 2), valuation: t.Decimal(18, 2) });
  const capExpr = props.groupBy("market").agg({ cap_rate: typedExpr`sum(noi) / sum(valuation)`, cap_pct: typedExpr`sum(noi) / sum(valuation) * 100` });
  const capFluent = props.groupBy("market").agg((r) => ({ cap_rate: r.noi.sum().div(r.valuation.sum()), cap_pct: r.noi.sum().div(r.valuation.sum()).mul("100") }));
  assert.equal(planHash(capExpr.toIR()), planHash(capFluent.toIR()));

  // Grain and role safety: E-COMBO and E-ROLE apply identically to fluent calls.
  assert.throws(() => ordered.groupBy("symbol").agg({ bad: typedExpr`price` }), (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => ordered.assign({ bad: typedExpr`sum(price)` }), (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => ordered.groupBy("symbol").agg({ bad: typedExpr`sum(price) + qty` }), (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => ordered.groupBy("symbol").agg({ bad: typedExpr`sum(sum(price))` }), (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => ordered.groupBy("symbol").agg({ bad: typedExpr`sum(valuation)` }), (e: ChdfError) => e.code === "E-ROLE");
  assert.throws(() => ordered.groupBy("symbol").agg({ bad: typedExpr`mean(ret)` }), (e: ChdfError) => e.code === "E-ROLE");
  // Arity errors on reductions.
  assert.throws(() => ordered.agg({ bad: typedExpr`count(price, qty)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ordered.agg({ bad: typedExpr`sum()` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ordered.agg({ bad: typedExpr`quantile(price)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ordered.agg({ bad: typedExpr`wavg(price)` }), (e: ChdfError) => e.code === "E-TYPE");
});

test("§5.4 [fixture]: SYN2 live ClickHouse execution of VWAP, real-estate cap rate, beta, and direct where`...` filters", () => {
  const engine = new Engine();
  engine.create("syn2");
  engine.exec("CREATE TABLE syn2.trades (symbol String, side Enum8('BUY' = 1, 'SELL' = 2), price Float64, qty UInt32) ENGINE = Memory");
  engine.load("syn2.trades", [
    { symbol: "SPY", side: "BUY", price: 100, qty: 10 },
    { symbol: "SPY", side: "BUY", price: 110, qty: 30 },
    { symbol: "SPY", side: "SELL", price: 90, qty: 50 },
    { symbol: "QQQ", side: "BUY", price: 200, qty: 20 },
  ]);
  const tr = tableRef("syn2", "trades", { symbol: t.String, side: t.Enum("BUY", "SELL"), price: t.Float64, qty: t.UInt32 });
  const vwapQ = tr
    .filter(where`side = 'BUY' and price >= 100`)
    .groupBy("symbol")
    .agg({
      fills: typedExpr`count()`,
      vwap: typedExpr<TFloat>`sum(price * qty) / sum(qty)`,
      big_fills: count().where(where`price > 105`),
      big_share: typedExpr<TFloat>`${count().where(where`price > 105`)} / count()`,
    })
    .sortBy("symbol");
  const vwapRows = engine.run(vwapQ);
  assert.deepEqual(vwapRows, [
    { symbol: "QQQ", fills: "1", vwap: "200", big_fills: "1", big_share: "1" },
    // SPY BUY: (100*10 + 110*30) / (10 + 30) = 4300 / 40 = 107.5
    { symbol: "SPY", fills: "2", vwap: "107.5", big_fills: "1", big_share: "0.5" },
  ]);

  // Real-estate cap rate: sum(noi) / sum(valuation) in Float64 and Decimal (S13, S14).
  engine.exec("CREATE TABLE syn2.props (market String, noi Decimal(18, 2), valuation Decimal(18, 2), sqft UInt32) ENGINE = Memory");
  engine.load("syn2.props", [
    { market: "Austin", noi: "500000.00", valuation: "10000000.00", sqft: 20000 },
    { market: "Austin", noi: "700000.00", valuation: "10000000.00", sqft: 30000 },
    { market: "Miami", noi: "600000.00", valuation: "7500000.00", sqft: 15000 },
  ]);
  const pr = tableRef("syn2", "props", { market: t.String, noi: t.Decimal(18, 2), valuation: t.Decimal(18, 2), sqft: t.UInt32 });
  const capQ = pr
    .groupBy("market")
    .agg({
      cap_rate_pct: typedExpr`sum(noi) / sum(valuation) * 100`,
      noi_per_sqft: typedExpr`sum(noi) / sum(sqft)`,
    })
    .sortBy("market");
  const capRows = engine.run(capQ);
  assert.deepEqual(capRows, [
    // Austin: 1,200,000 / 20,000,000 = 0.06 * 100 = 6; 1,200,000 / 50,000 = 24
    { market: "Austin", cap_rate_pct: "6", noi_per_sqft: "24" },
    // Miami: 600,000 / 7,500,000 = 0.08 * 100 = 8; 600,000 / 15,000 = 40
    { market: "Miami", cap_rate_pct: "8", noi_per_sqft: "40" },
  ]);
});
