// Formula tagged templates `expr` and `where` (spec §5.4; decision 0059; issues #38, #266):
//   - EBNF grammar (spec/expr.ebnf) and parser (src/formula.ts) agree on the corpus and random token sequences.
//   - Formulas lower to the exact same IR trees as fluent expressions.
//   - Invalid formulas fail with structured error codes and character offsets.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ChdfError, ago, agoDate, all, any, asc, canonicalize, coalesce, concat, concatWs, connect, count, cumeDist, denseRank, desc, dictGet, expr as typedExpr, fn, greatest, law, least, lit, loadPlan, now, nthValue, ntile, param, parseSource, percentRank, planHash, rank, rowNumber, sql, subquery, t, tableRef, toLocal, toSource, when, where, window, windowFunnel, type TFloat, type TStr } from "../src/index.ts";
import { FORMULA_HELPERS, REDUCTIONS, parseFormula } from "../src/formula.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl } from "../src/result.ts";
import { seal } from "../src/seal.ts";
import { bindSealedParams } from "../src/sealed.ts";
import { Engine } from "../dogfood/engine.ts";
import functions from "../spec/data/functions.json" with { type: "json" };
import { INTERPOLATION, grammar, reads } from "./ebnf.ts";
import { rng } from "./generate.ts";

/** Untyped alias for expr when testing runtime behavior without static type parameters. */
const expr = typedExpr as any;
const ebnfText = readFileSync(new URL("../spec/expr.ebnf", import.meta.url), "utf8");
const rules = grammar(ebnfText);
/** Replaces `${}` placeholders with the EBNF interpolation token. */
const symbols = (text: string): string => text.split("${}").join(INTERPOLATION);
const grammarReads = (text: string): boolean => reads(rules, "formula", symbols(text));
/** Returns true if parseFormula() accepts the template parts without throwing ChdfError. */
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

test("§5.4 [fixture]: expr.ebnf grammar and formula parser agree on all corpus cases, built-ins, and reductions", () => {
  assert.ok(corpus.length > 200, `${corpus.length} corpus entries`);
  assert.ok(corpus.filter((c) => c.valid).length > 100 && corpus.filter((c) => !c.valid).length > 80);
  for (const { valid, text } of corpus) {
    assert.equal(grammarReads(text), valid, `spec/expr.ebnf ${valid ? "rejected" : "accepted"} ${JSON.stringify(text)}`);
    assert.equal(parserReads(text), valid, `src/formula.ts ${valid ? "rejected" : "accepted"} ${JSON.stringify(text)}`);
  }
  // Built-in, helper, and reduction lists in spec/expr.ebnf must match functions.json, FORMULA_HELPERS, and REDUCTIONS in exact order.
  const listed = /builtin\s*=([^;]*);/.exec(ebnfText)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual(listed, Object.keys(functions.functions));
  const reds = /reduction\s*=([^;]*);/.exec(ebnfText)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1));
  assert.deepEqual(reds, REDUCTIONS);
  const helpers = /other-fn\s*=([^;]*);/.exec(ebnfText)![1]!.match(/"[^"]+"/g)!.map((name) => name.slice(1, -1)).filter((n) => n !== "fn.");
  assert.deepEqual(helpers, FORMULA_HELPERS);
});

test("§5.4 [property]: expr.ebnf grammar and formula parser agree on 3,000 randomized token sequences", () => {
  const TOKENS = ["a", "b", "né", '"x y"', '""', "1", "2.5", "1e3", "'s'", "''", "true", "false", "null", "${}", "and", "or", "not", "is", "like", "ilike", "in", "between", "=", "!=", "<", "<=", ">", ">=", "<=>", "==", "<>", "??", "+", "-", "*", "/", "%", "^", "(", ")", "[", "]", ":", ",", "str.lower", "dt.year", "dt.parse", "fn.f", "keys", "abs", "widen", "eqNullSafe", "inRange", "cast", "shift", "desc", "sum", "count", "mean", "quantiles", "topK", "windowFunnel", "over", "cum", "roll", "x.y", ".", "!", "?"];
  const SPACING = ["", " ", " ", "  ", "\t"];
  let [read, refused] = [0, 0];
  for (let seed = 1; seed <= 3000; seed++) {
    const next = rng(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
    let text = "";
    for (let n = 1 + Math.floor(next() * 7); n > 0; n--) text += pick(SPACING) + pick(TOKENS);
    if (next() < 0.3) text += pick(SPACING);
    const both = [grammarReads(text), parserReads(text)];
    assert.equal(both[1], both[0], `seed ${seed}: ${JSON.stringify(text)}: grammar ${both[0] ? "accepted" : "rejected"}, parser ${both[1] ? "accepted" : "rejected"}`);
    both[0] ? read++ : refused++;
  }
  assert.ok(read > 100 && refused > 1000, `${read} accepted, ${refused} rejected`);
});

// ---- IR equivalence ---------------------------------------------------------------------------------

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
/** Serializes the IR root of selecting a single expression from `trades`. */
const tree = (build: (r: Row) => unknown): string => JSON.stringify((trades.select((r: Row) => ({ v: build(r) })) as unknown as { toIR(): { root: unknown } }).toIR().root);

test("§5.4, S23, S25 [fixture]: formula expressions produce identical IR trees to fluent API calls", () => {
  const p = param("p");
  const cases: [string, (r: Row) => unknown, (r: Row) => unknown][] = [
    ["column identifier", () => expr`price`, (r) => r.price],
    ["quoted column identifier", () => expr`"it's" + 1`, (r) => r["it's"].add(1)],
    ["arithmetic precedence", () => expr`price * qty + fee / 2 - qty % 3`, (r) => r.price.mul(r.qty).add(r.fee.div(2)).sub(r.qty.mod(3))],
    ["parentheses", () => expr`price * (qty + 1)`, (r) => r.price.mul(r.qty.add(1))],
    ["unary minus vs right-associative exponentiation", () => expr`-price ^ 2 ^ qty`, (r) => r.price.pow(lit(2, t.UInt32).pow(r.qty)).neg()],
    ["negative numeric literal", () => expr`price * -2`, (r) => r.price.mul(-2)],
    ["exact decimal literal text (S23)", () => expr`amount * 1.0001`, (r) => r.amount.mul("1.0001")],
    ["large integer literal > 2^53", () => expr`amount + 9007199254740993`, (r) => r.amount.add("9007199254740993")],
    ["numeric exponent on decimal base (S14)", () => expr`amount ^ 3`, (r) => r.amount.pow(3)],
    ["left-hand literal inherits right-hand column type (S23)", () => expr`2 * price`, (r) => lit(2, t.Float64).mul(r.price)],
    ["comparisons", () => expr`price >= 10 and qty != 0 and symbol = 'SPY'`, (r) => r.price.ge(10).and(r.qty.ne(0)).and(r.symbol.eq("SPY"))],
    ["Enum label comparison", () => expr`side = 'BUY'`, (r) => r.side.eq("BUY")],
    ["boolean not/and/or precedence", () => expr`not flag and qty > 1 or price < 2`, (r) => r.flag.not().and(r.qty.gt(1)).or(r.price.lt(2))],
    ["negated comparison", () => expr`not price = 1`, (r) => r.price.eq(1).not()],
    ["boolean literal", () => expr`flag = true`, (r) => r.flag.eq(true)],
    ["interpolated JS value", () => expr`price > ${10.5}`, (r) => r.price.gt(10.5)],
    ["interpolated expression", () => expr`${trades.c.price.mul(2)} + qty`, (r) => r.price.mul(2).add(r.qty)],
    ["untyped parameter typed by column on either side (S25)", () => expr`price > ${p} and ${p} < price`, (r) => r.price.gt(p).and(r.price.gt(p))],
    ["two standalone literals", () => expr`1 + 2.5`, () => lit(1, t.Int64).add(lit(2.5, t.Float64))],
    ["standalone string literal", () => expr`'x'`, () => lit("x", t.String)],
    ["string built-ins", () => expr`str.lower(symbol) = 'spy' and str.slice(symbol, 1, 2) = 'SP' and str.len(symbol) > 2`, (r) => r.symbol.str.lower().eq("spy").and(r.symbol.str.slice(1, 2).eq("SP")).and(r.symbol.str.len().gt(2))],
    ["string matching built-ins", () => expr`str.contains(symbol, 'P') or str.startsWith(symbol, 'S') or str.like(symbol, '%Y')`, (r) => r.symbol.str.contains("P").or(r.symbol.str.startsWith("S")).or(r.symbol.str.like("%Y"))],
    ["datetime extractors with optional timezone", () => expr`dt.year(ts) + dt.hour(ts, 'Europe/Paris')`, (r) => r.ts.dt.year().add(r.ts.dt.hour({ tz: "Europe/Paris" }))],
    ["dt.floor with step and timezone", () => expr`dt.floor(ts, '1d', 'UTC')`, (r) => r.ts.dt.floor("1d", { tz: "UTC" })],
    ["time plus/minus", () => expr`plus(ts, '5m') > minus(ts, '1h')`, (r) => r.ts.plus("5m").gt(r.ts.minus("1h"))],
    ["array built-ins", () => expr`arr.len(tags) > 1 and arr.contains(tags, 'x') and arr.at(tags, -1) = 'y'`, (r) => r.tags.arr.len().gt(1).and(r.tags.arr.contains("x")).and(r.tags.arr.at(-1).eq("y"))],
    ["server function call", () => expr`fn.round(price, 2)`, (r) => fn.round!(r.price, 2)],
  ];
  for (const [what, formula, fluent] of cases) assert.equal(tree(formula), tree(fluent), what);
  // Formulas inside filter() and agg() callbacks resolve against the active frame schema.
  assert.deepEqual(trades.filter(() => expr`price > 1`).toIR(), trades.filter((r: Row) => r.price.gt(1)).toIR());
  assert.deepEqual(trades.groupBy("symbol").agg(() => ({ v: expr`price * qty`.sum() })).toIR(), trades.groupBy("symbol").agg((r: Row) => ({ v: r.price.mul(r.qty).sum() })).toIR());
  // After select(), formulas see the projected schema.
  const next = trades.select((r: Row) => ({ notional: r.price.mul(r.qty) }));
  assert.deepEqual(next.filter(() => expr`notional > 100`).toIR(), next.filter((r: Row) => r.notional.gt(100)).toIR());
});

test("§5.4, S23 [fixture]: top-level formulas defer binding to frame verbs and reject untyped literals on schemaless frames", () => {
  // Top-level formula without untyped literals preserves column nodes and binds when passed to a frame.
  const loose = expr`price * qty > fee`;
  assert.equal(trades.filter(loose as never).sql().sql, trades.filter((r: Row) => r.price.mul(r.qty).gt(r.fee)).sql().sql);
  assert.deepEqual((loose as unknown as { node: unknown }).node, { kind: "bin", op: "GT", lhs: { kind: "bin", op: "MUL", lhs: { kind: "col", name: "price" }, rhs: { kind: "col", name: "qty" } }, rhs: { kind: "col", name: "fee" } });
  // Top-level formula with literals defers literal typing until bound to a typed frame verb (decisions 0081, 0182).
  const doubled = expr`price * 2`;
  assert.equal(planHash(trades.assign({ p2: doubled }).toIR()), planHash(trades.assign((r: Row) => ({ p2: r.price.mul(2) })).toIR()));
  assert.equal(planHash(trades.assign({ p3: doubled.add(1) }).toIR()), planHash(trades.assign((r: Row) => ({ p3: r.price.mul(2).add(1) })).toIR()));
  // Schemaless frames still reject literals beside unknown types (S23).
  const schemaless: any = tableRef("market", "trades");
  assert.throws(() => schemaless.assign({ p2: doubled }), (error: ChdfError) => error.code === "E-TYPE" && /type unknown/.test(error.message));
  assert.throws(() => schemaless.assign({ p3: doubled.add(1) }), (error: ChdfError) => error.code === "E-TYPE" && /type unknown/.test(error.message));
  assert.throws(() => schemaless.col("price").add(1), (error: ChdfError) => error.code === "E-TYPE" && /type unknown/.test(error.message));
  // Unknown column names fail E-NAME with nearest-match suggestion.
  assert.throws(() => trades.select(() => ({ v: expr`prise * 2` })), (error: ChdfError) => error.code === "E-NAME" && error.message === 'E-NAME: Formula "prise * 2" references unknown column "prise". Did you mean "price"?');
  assert.throws(() => trades.select({ v: expr`prise * 2` }), (error: ChdfError) => error.code === "E-NAME" && error.message === 'E-NAME: Formula "prise * 2" references unknown column "prise". Did you mean "price"?');
  // Bare column names in join where callbacks are ambiguous and rejected.
  const quotes = tableRef("market", "quotes", { price: t.Float64, symbol: t.String });
  assert.throws(() => trades.join(quotes, { on: "symbol", where: () => expr`price > 1` }), (error: ChdfError) => error.code === "E-NAME" && /does not specify left or right side/.test(error.message));
  const prebuilt = where`price > 1`;
  assert.throws(() => trades.join(quotes, { on: "symbol", where: () => prebuilt }), (error: ChdfError) => error.code === "E-NAME" && /does not specify left or right side/.test(error.message));
  // Interpolated side-qualified columns work in join conditions.
  assert.deepEqual(trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => expr`${l.price} > ${r.price}` }).toIR(), trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => l.price.gt(r.price) }).toIR());
  assert.deepEqual(trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => where`${l.price} > ${r.price}` }).toIR(), trades.join(quotes, { on: "symbol", where: (l: Row, r: Row) => l.price.gt(r.price) }).toIR());
});

test("§5.4 [fixture]: invalid formulas fail with structured error codes and character positions", () => {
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
  assert.equal(inside`price * `, 'E-TYPE: Formula "price * " ended where a value was expected at character 9 (spec §5.4). Check the formula syntax in spec/expr.ebnf.');
  assert.equal(inside`price == 1`, "E-TYPE: Formula \"price == 1\" uses '==' instead of '=' at character 8 (spec §5.4). Use '=' for equality.");
  assert.equal(inside`price <> 1`, "E-TYPE: Formula \"price <> 1\" uses '<>' instead of '!=' at character 8 (spec §5.4). Use '!=' instead of '<>'.");
  assert.equal(inside`0 < price < 1`, "E-TYPE: Formula \"0 < price < 1\" chains multiple comparisons at character 11 (spec §5.4). Combine comparisons with 'and', e.g. a < b and b < c.");
  assert.equal(inside`flag and(flag)`, 'E-TYPE: Formula "flag and(flag)" requires a space after and at character 9 (spec §5.4). Check the formula syntax in spec/expr.ebnf.');
  assert.equal(inside`a.b`, 'E-TYPE: Formula "a.b" uses member access a.b, which is not supported in formulas at character 1 (spec §5.4). Pass the receiver as the first argument (e.g. str.lower(name)), or quote column names containing dots.');
  assert.equal(inside`symbol = 'SPY`, `E-TYPE: Formula "symbol = 'SPY" has an unclosed string literal at character 10 (spec §5.4). Close it with ' (escape a literal ' as '').`);
  assert.equal(inside`price > ${1} and ${2} &`, 'E-TYPE: Formula "price > ${…} and ${…} &" contains unexpected character "&" at character 23 (spec §5.4). Use the keywords not, and, or separated by spaces.');
  // Unknown function calls fail E-NAME with guidance to use methods or fn.<name>.
  assert.equal(inside`bogus(price)`, "E-NAME: Formula \"bogus(price)\" calls unknown function bogus at character 1 (spec §5.4). Call expression methods on the result (expr`x`.bogus()), or prefix server functions with fn.bogus.");
  assert.match(inside`lower(symbol)`, /^E-NAME: .* calls unknown function lower/);
  // Comparisons with null reject with E-TYPE (S3: test with isNull()), standalone null requires explicit type, and higher-order array lambdas are rejected with clear errors.
  assert.match(inside`fee = null`, /^E-TYPE: NULL is tested with isNull\(\), never compared\./);
  assert.match(inside`null != fee`, /^E-TYPE: NULL is tested with isNull\(\), never compared\./);
  assert.match(inside`null`, /^E-TYPE: NULL in Formula "null" requires an explicit type/);
  assert.equal(inside`arr.map(tags)`, "E-TYPE: arr.map requires a callback function, which cannot be written inside a formula (spec §5.4). Call it on the expression instead: expr`xs`.arr.map((x) => ...).");
  // Type errors match the exact error messages produced by fluent calls.
  assert.equal(inside`qty + 1.5`, refusal(() => trades.select((r: Row) => ({ v: r.qty.add(1.5) })).sql()));
  assert.equal(inside`str.lower(price)`, refusal(() => trades.select((r: Row) => ({ v: r.price.str.lower() }))));
  // Non-template calls fail E-TYPE.
  assert.equal(refusal(() => expr("price")), "E-TYPE: expr is a tagged template: expr`price * qty`. Write the formula between backticks after expr.");
  assert.equal(refusal(() => (where as any)("price > 1")), "E-TYPE: where is a tagged template: where`price > 100`. Write the formula between backticks after where.");
  // Excessively nested parentheses fail with a depth limit error instead of overflowing the stack (L13).
  assert.match(refusal(() => expr([`${"(".repeat(300)}1${")".repeat(300)}`])), /exceeds maximum nesting depth of 256/);
});

test("L8 [fixture]: formulas parameterize all literals and interpolations and backtick-quote column names", () => {
  const hostile = "x'; DROP TABLE market.trades; --";
  const compiled = trades.filter(() => expr`symbol = 'x''; DROP TABLE market.trades; --' or symbol = ${hostile} or "it's" > 1`).sql();
  assert.ok(!compiled.sql.includes("DROP"), compiled.sql);
  assert.deepEqual(compiled.params.map((p: { value: unknown }) => p.value), [hostile, "1"]);
  assert.match(compiled.sql, /`it's`/);
  // Direct where`...` without callback obeys L8 identically.
  const direct = trades.filter(where`symbol = 'x''; DROP TABLE market.trades; --' or symbol = ${hostile} or "it's" > 1`).sql();
  assert.equal(direct.sql, compiled.sql);
  assert.deepEqual(direct.params, compiled.params);
});

test("§5.4 [fixture]: where`...` and untyped expr`...` work directly in filter(), .where(), when(), and sortBy() without callbacks (SYN2)", () => {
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
  // Inside count().where(...) and when(...) without callbacks, plus sortBy(desc(expr`...`)).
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

test("§5.4, S3, S4, S11, S12, S13, S14 [fixture]: reductions inside expr`...` in .agg() match fluent plans and enforce E-COMBO and E-ROLE (SYN2)", () => {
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

let sharedEngine: Engine | undefined;
const getEngine = (): Engine => (sharedEngine ??= new Engine());

test("§5.4 [fixture]: ClickHouse executes SYN2 VWAP, real-estate cap rate, and direct where`...` queries accurately", () => {
  const engine = getEngine();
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

test("§5.4 [fixture]: formulas support now(), round(), str.concat(), and dt.diff() identically to fluent builders (decision 0107)", () => {
  const ev = tableRef("market", "ev", {
    symbol: t.String,
    tag: t.Nullable(t.String),
    price: t.Float64,
    qty: t.UInt32,
    ts: t.DateTime64(3, "UTC"),
    d: t.Date,
  });
  const cases: readonly [string, () => unknown, (r: any) => unknown][] = [
    ["now()", () => expr`now()`, () => now()],
    ["round(price)", () => expr`round(price)`, (r) => r.price.round()],
    ["round(price, 2)", () => expr`round(price, 2)`, (r) => r.price.round(2)],
    ["round(price, -1)", () => expr`round(price, -1)`, (r) => r.price.round(-1)],
    ["str.concat(symbol, '-', 'ok')", () => expr`str.concat(symbol, '-', 'ok')`, (r) => r.symbol.str.concat("-", "ok")],
    ["str.concat('#', symbol)", () => expr`str.concat('#', symbol)`, (r) => lit("#", t.String).str.concat(r.symbol)],
    ["str.concat(symbol, tag)", () => expr`str.concat(symbol, ':', tag)`, (r) => r.symbol.str.concat(":", r.tag)],
    ["dt.diff(now(), ts, 'h')", () => expr`dt.diff(now(), ts, 'h')`, (r) => now().dt.diff(r.ts, "h")],
    ["dt.diff(ts, '2026-01-01T00:00:00Z', 's')", () => expr`dt.diff(ts, '2026-01-01T00:00:00Z', 's')`, (r) => r.ts.dt.diff("2026-01-01T00:00:00Z", "s")],
    ["dt.diff(d, '2026-01-01', 'd')", () => expr`dt.diff(d, '2026-01-01', 'd')`, (r) => r.d.dt.diff("2026-01-01", "d")],
    ["round(dt.diff(now(), ts, 'h'), 2)", () => expr`round(dt.diff(now(), ts, 'h'), 2)`, (r) => now().dt.diff(r.ts, "h").round(2)],
  ];
  for (const [label, fromFormula, fromFluent] of cases) {
    const a = ev.select({ v: fromFormula() as any }).toIR();
    const b = ev.select((r) => ({ v: fromFluent(r) as any })).toIR();
    assert.equal(planHash(a), planHash(b), label);
  }
  // Aggregate rounding inside expr`...` in .agg().
  const aggFormula = ev.agg({ avg2: typedExpr`round(mean(price), 2)` });
  const aggFluent = ev.agg((r) => ({ avg2: r.price.mean().round(2) }));
  assert.equal(planHash(aggFormula.toIR()), planHash(aggFluent.toIR()));
  // Refusals in formulas.
  assert.throws(() => ev.select({ bad: expr`now(1)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.select({ bad: expr`round(price, 1.5)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.select({ bad: expr`str.concat(symbol)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.select({ bad: expr`dt.diff(now(), ts)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.select({ bad: expr`dt.diff(d, '2026-01-01', 'h')` }), (e: ChdfError) => e.code === "E-TYPE");
});

test("§5.4, S1, S8 [fixture]: formulas support typed null literals, isNull(), notNull(), and fillNull() while rejecting bare null and equality against null (decision 0136)", () => {
  const ev = tableRef("market", "ev_null", {
    symbol: t.String,
    fee: t.Nullable(t.Float64),
    price: t.Float64,
    qty: t.Int32,
    flag: t.Bool,
    tags: t.Array(t.String),
  });

  // Equivalence with fluent builders.
  assert.equal(
    planHash(ev.filter(where`isNull(fee)`).toIR()),
    planHash(ev.filter((r) => r.fee.isNull()).toIR()),
  );
  assert.equal(
    planHash(ev.filter(where`notNull(fee)`).toIR()),
    planHash(ev.filter((r) => r.fee.notNull()).toIR()),
  );
  assert.equal(
    planHash(ev.select({ f: expr`fillNull(fee, 0)` }).toIR()),
    planHash(ev.select((r) => ({ f: r.fee.fillNull(0) })).toIR()),
  );
  assert.equal(
    planHash(ev.select({ a: expr`price + null`, b: expr`null + price`, c: expr`price ^ null`, d: expr`flag and null`, s: expr`str.concat(symbol, null)` }).toIR()),
    planHash(
      ev
        .select((r) => ({
          a: r.price.add(lit(null, t.Float64)),
          b: lit(null, t.Float64).add(r.price),
          c: r.price.pow(lit(null, t.Float64)),
          d: r.flag.and(lit(null, t.Bool)),
          s: r.symbol.str.concat(lit(null, t.String)),
        }))
        .toIR(),
    ),
  );
  // fillNull(null, fallback) infers the null type from fallback.
  assert.equal(
    planHash(ev.select({ f: expr`fillNull(null, price)` }).toIR()),
    planHash(ev.select((r) => ({ f: lit(null, t.Float64).fillNull(r.price) })).toIR()),
  );

  // str.concat(null, symbol) is symmetric with str.concat(symbol, null) (H2 P2, #437).
  assert.equal(
    planHash(ev.select({ s1: expr`str.concat(null, symbol)`, s2: expr`str.concat(null, null)` }).toIR()),
    planHash(
      ev
        .select((r) => ({
          s1: lit(null, t.String).str.concat(r.symbol),
          s2: lit(null, t.String).str.concat(lit(null, t.String)),
        }))
        .toIR(),
    ),
  );

  // Refusals: standalone null, comparisons against null (S1), and non-scalar null (S8).
  assert.throws(() => ev.select({ bad: expr`null` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.filter(where`fee = null`), (e: ChdfError) => e.code === "E-TYPE" && /isNull\(\)/.test(e.message));
  assert.throws(() => ev.filter(where`fee != null`), (e: ChdfError) => e.code === "E-TYPE" && /isNull\(\)/.test(e.message));
  assert.throws(() => ev.filter(where`price > null`), (e: ChdfError) => e.code === "E-TYPE" && /isNull\(\)/.test(e.message));
  assert.throws(() => ev.select({ bad: expr`isNull(fee, 1)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.select({ bad: expr`fillNull(fee)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => ev.select({ bad: expr`fillNull(null, tags)` }), (e: ChdfError) => e.code === "E-TYPE");

  // str.replaceRegex in formulas matches fluent .str.replaceRegex() identically (#459).
  assert.equal(
    planHash(ev.select({ rr: expr`str.replaceRegex(str.upper(symbol), '[^A-Z0-9]', '')` }).toIR()),
    planHash(ev.select((r) => ({ rr: r.symbol.str.upper().str.replaceRegex("[^A-Z0-9]", "") })).toIR()),
  );
});

test("S15, S25 [fixture]: calendar and period-end date primitives in expr formulas match fluent builders and enforce S15 (#510)", () => {
  const cal = tableRef("market", "cal_formula", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "UTC"),
    unzoned: t.DateTime(),
    n: t.Int32,
  });

  assert.equal(
    planHash(
      cal
        .select({
          ldmD: expr`lastDayOfMonth(d)`,
          eomD: expr`isEndOfMonth(d)`,
          soqD: expr`startOfQuarter(d)`,
          amD: expr`addMonths(d32, -1)`,
          adD: expr`addDays(d32, n)`,
          ldmTz: expr`lastDayOfMonth(ts, 'America/New_York')`,
          eomTz: expr`isEndOfMonth(ts, 'America/New_York')`,
          soqTz: expr`startOfQuarter(ts)`,
          amTs: expr`addMonths(ts, 3)`,
          adTs: expr`addDays(ts, -35)`,
        })
        .toIR(),
    ),
    planHash(
      cal
        .select((r) => ({
          ldmD: r.d.lastDayOfMonth(),
          eomD: r.d.isEndOfMonth(),
          soqD: r.d.startOfQuarter(),
          amD: r.d32.addMonths(-1),
          adD: r.d32.addDays(r.n),
          ldmTz: r.ts.lastDayOfMonth({ tz: "America/New_York" }),
          eomTz: r.ts.isEndOfMonth({ tz: "America/New_York" }),
          soqTz: r.ts.startOfQuarter(),
          amTs: r.ts.addMonths(3),
          adTs: r.ts.addDays(-35),
        }))
        .toIR(),
    ),
  );

  // Refusals: S15 unzoned timestamps, tz on Date, non-integer offset.
  assert.throws(() => cal.select({ bad: expr`lastDayOfMonth(unzoned)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`isEndOfMonth(unzoned)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`startOfQuarter(unzoned)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`addMonths(unzoned, 1)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`addDays(unzoned, 1)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`lastDayOfMonth(d, 'UTC')` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`addMonths(d, 1.5)` }), (e: ChdfError) => e.code === "E-TYPE");
});

test("§5.3, §5.4 [fixture]: argMax/argMin in expr formulas match fluent single-key and priority-tuple builders (#511)", () => {
  const quotes = tableRef("market", "quotes_argmax", {
    sym: t.String,
    series_id: t.String,
    ingested_at: t.DateTime64(3, "UTC"),
    val: t.Nullable(t.Decimal(18, 4)),
    tags: t.Array(t.String),
  });

  assert.equal(
    planHash(
      quotes
        .groupBy("sym")
        .agg((r) => ({
          one: expr`argMax(val, ingested_at)`,
          two: expr`argMin(val, series_id = 'DGS10', ingested_at)`,
          filtered: expr`argMax(val, ingested_at)`.where(r.val.gt(0)),
        }))
        .toIR(),
    ),
    planHash(
      quotes
        .groupBy("sym")
        .agg((r) => ({
          one: r.val.argMax(r.ingested_at),
          two: r.val.argMin([r.series_id.eq("DGS10"), r.ingested_at]),
          filtered: r.val.argMax(r.ingested_at).where(r.val.gt(0)),
        }))
        .toIR(),
    ),
  );

  // Missing by key or non-comparable key throws E-TYPE.
  assert.throws(() => quotes.agg({ bad: expr`argMax(val)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => quotes.agg({ bad: expr`argMin(val, tags)` }), (e: ChdfError) => e.code === "E-TYPE");
});

test("§5.4, S15 [fixture]: (#529) expr formulas for remaining calendar primitives, tz shifts, and calendar dt.diff match fluent builders", () => {
  const cal = tableRef("market", "cal_expr_529", {
    d: t.Date,
    d32: t.Date32,
    ts: t.DateTime64(3, "UTC"),
    unz: t.DateTime(),
    n: t.Int32,
  });

  assert.equal(
    planHash(
      cal
        .select({
          sowD: expr`startOfWeek(d)`,
          somD: expr`startOfMonth(d)`,
          soyD: expr`startOfYear(d)`,
          eoqD: expr`endOfQuarter(d32)`,
          eoyD: expr`endOfYear(d32)`,
          ayD: expr`addYears(d, 1)`,
          awD: expr`addWeeks(d32, n)`,
          sowTz: expr`startOfWeek(ts, 'America/New_York')`,
          somTz: expr`startOfMonth(unz, 'UTC')`,
          soyTz: expr`startOfYear(ts)`,
          eoqTz: expr`endOfQuarter(unz, 'UTC')`,
          eoyTz: expr`endOfYear(ts, 'America/New_York')`,
          amTz: expr`addMonths(unz, -1, 'UTC')`,
          adTz: expr`addDays(ts, 5, 'America/New_York')`,
          ayTz: expr`addYears(unz, 2, 'UTC')`,
          awTz: expr`addWeeks(ts, -3, 'America/New_York')`,
          diffMo: expr`dt.diff(d, d32, 'mo')`,
          diffQTz: expr`dt.diff(unz, ts, 'q', 'UTC')`,
        })
        .toIR(),
    ),
    planHash(
      cal
        .select((r) => ({
          sowD: r.d.startOfWeek(),
          somD: r.d.startOfMonth(),
          soyD: r.d.startOfYear(),
          eoqD: r.d32.endOfQuarter(),
          eoyD: r.d32.endOfYear(),
          ayD: r.d.addYears(1),
          awD: r.d32.addWeeks(r.n),
          sowTz: r.ts.startOfWeek({ tz: "America/New_York" }),
          somTz: r.unz.startOfMonth({ tz: "UTC" }),
          soyTz: r.ts.startOfYear(),
          eoqTz: r.unz.endOfQuarter({ tz: "UTC" }),
          eoyTz: r.ts.endOfYear({ tz: "America/New_York" }),
          amTz: r.unz.addMonths(-1, { tz: "UTC" }),
          adTz: r.ts.addDays(5, { tz: "America/New_York" }),
          ayTz: r.unz.addYears(2, { tz: "UTC" }),
          awTz: r.ts.addWeeks(-3, { tz: "America/New_York" }),
          diffMo: r.d.dt.diff(r.d32, "mo"),
          diffQTz: r.unz.dt.diff(r.ts, "q", { tz: "UTC" }),
        }))
        .toIR(),
    ),
  );

  assert.throws(() => cal.select({ bad: expr`addYears(unz, 1)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`startOfWeek(unz)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`endOfYear(d, 'UTC')` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`dt.diff(ts, d, 'mo')` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => cal.select({ bad: expr`dt.diff(ts, ts, 'h', 'UTC')` }), (e: ChdfError) => e.code === "E-TYPE");
});


test("§5.4, §8.1 [fixture]: unbrand() inside expr formulas matches fluent r.col.unbrand() (#530)", () => {
  const tbl = tableRef("erp", "e530", { id: t.Brand("fund"), num: t.Int64 });
  assert.equal(
    planHash(tbl.select({ u: expr`unbrand(id)` }).toIR()),
    planHash(tbl.select((r) => ({ u: r.id.unbrand() })).toIR()),
  );
  assert.throws(() => tbl.select({ bad: expr`unbrand(num)` }), (e: ChdfError) => e.code === "E-TYPE");
});

test("L8, L11 [fixture]: formula parity covers ranking/ewm kernels, .where()/.distinct(), infix in/between, if/when/ago/dictGet/subquery, and new built-ins (#539)", () => {
  const tbl = tableRef("erg", "f539", {
    id: t.Int64,
    sym: t.String,
    s: t.String,
    x: t.Float64,
    lo: t.Float64,
    hi: t.Float64,
    ok: t.Bool,
    ts: t.DateTime64(3, "UTC"),
    xs: t.Array(t.Int64),
    ss: t.Array(t.String),
    mp: t.Map(t.String, t.Int64),
    j: t.JSON,
    tup: t.Tuple({ a: t.Int64, b: t.String }),
  });

  // 1. 8 missing §5.3 kernels (ranking + ewm) and .over() directly on FormulaExpr
  const seq = tbl.withRoles({ eventTime: "ts", entityKeys: ["sym"], tieBreakSeq: "id" });
  assert.equal(
    planHash(
      seq
        .assign({
          rn: expr`rowNumber(ts, id)`.over({ by: "sym" }),
          rk: expr`rank(x)`.over({ by: "sym" }),
          drk: expr`denseRank(x)`.over({ by: "sym" }),
          nt: expr`ntile(4, ts, id)`.over({ by: "sym" }),
          pr: expr`percentRank(x)`.over({ by: "sym" }),
          cd: expr`cumeDist(x)`.over({ by: "sym" }),
          nv: expr`nthValue(x, 2, ts, id)`.over({ by: "sym" }),
          ew: expr`ewm(x, '1h', ts, id)`.over({ by: "sym" }),
        })
        .toIR(),
    ),
    planHash(
      seq
        .assign((r) => ({
          rn: rowNumber({ orderBy: ["ts", "id"] }).over({ by: "sym" }),
          rk: rank({ orderBy: ["x"] }).over({ by: "sym" }),
          drk: denseRank({ orderBy: ["x"] }).over({ by: "sym" }),
          nt: ntile(4, { orderBy: ["ts", "id"] }).over({ by: "sym" }),
          pr: percentRank({ orderBy: ["x"] }).over({ by: "sym" }),
          cd: cumeDist({ orderBy: ["x"] }).over({ by: "sym" }),
          nv: nthValue(r.x, 2, { orderBy: ["ts", "id"] }).over({ by: "sym" }),
          ew: r.x.ewm({ halflife: "1h", orderBy: ["ts", "id"] }).over({ by: "sym" }),
        }))
        .toIR(),
    ),
  );

  // 2. .where() and .distinct() combinators on reductions
  assert.equal(
    planHash(
      tbl
        .groupBy("sym")
        .agg({
          a: expr`count().where(ok)`,
          b: expr`sum(x).where(x > 0)`,
          c: expr`sum(x).distinct()`,
          d: expr`sum(x).where(x > 0).distinct()`,
          e: expr`sum(x).distinct().where(x > 0)`,
        })
        .toIR(),
    ),
    planHash(
      tbl
        .groupBy("sym")
        .agg((r) => ({
          a: count().where(r.ok),
          b: r.x.sum().where(r.x.gt(0)),
          c: r.x.sum().distinct(),
          d: r.x.sum().where(r.x.gt(0)).distinct(),
          e: r.x.sum().distinct().where(r.x.gt(0)),
        }))
        .toIR(),
    ),
  );

  // 3. Infix [not] in and [not] between, plus bare columns named `in` / `between`
  const subSyms = tbl.select("sym");
  assert.equal(
    planHash(
      tbl
        .filter(
          where`sym in ('A', 'B') and sym not in ('Z') and id in ${[1, 2]} and id not in ${[9]} and sym in ${subSyms} and x between 0 and 10 and x not between lo and hi`,
        )
        .toIR(),
    ),
    planHash(
      tbl
        .filter((r) =>
          r.sym
            .isIn(["A", "B"])
            .and(r.sym.isIn(["Z"]).not())
            .and(r.id.isIn([1, 2]))
            .and(r.id.isIn([9]).not())
            .and(r.sym.isIn(subSyms))
            .and(r.x.between(0, 10))
            .and(r.x.between(r.lo, r.hi).not()),
        )
        .toIR(),
    ),
  );
  const kwCols = tableRef("erg", "kw539", { in: t.Int64, between: t.Int64 });
  assert.equal(
    planHash(kwCols.select({ total: expr`in + between` }).toIR()),
    planHash(kwCols.select((r) => ({ total: r.in.add(r.between) })).toIR()),
  );

  // 4. if, when, ago, dictGet, subquery, map.at/keys/values/contains/len, and all new built-ins
  const maxX = tbl.agg((r) => ({ m: r.x.max() }));
  assert.equal(
    planHash(
      tbl
        .select({
          ifv: expr`if(x > 0, 'pos', 'neg')`,
          wv: expr`when(x > 10, 'hi', x > 0, 'mid', 'lo')`,
          ag: expr`ts >= ago('1h')`,
          dg: expr`dictGet('market.venues', 'name', sym)`,
          sq: expr`x = subquery(${maxX})`,
          mat: expr`map.at(mp, 'k')`,
          mk: expr`map.keys(mp)`,
          mv: expr`map.values(mp)`,
          mc: expr`map.contains(mp, 'k')`,
          ml: expr`map.len(mp)`,
          ni: expr`nullIf(x, 0)`,
          cl: expr`clamp(x, 0, 100)`,
          il: expr`str.ilike(s, 'a%')`,
          ro: expr`str.replaceOne(s, 'a', 'b')`,
          ea: expr`str.extractAll(s, '([0-9]+)')`,
          aj: expr`arr.join(ss, ',')`,
          ar: expr`arr.reverse(xs)`,
          as: expr`arr.slice(xs, 1, 2)`,
          ai: expr`arr.indexOf(xs, 1)`,
          amin: expr`arr.min(xs)`,
          amax: expr`arr.max(xs)`,
          asd: expr`arr.sort(xs, 'desc')`,
          tf: expr`tupleField(tup, 'a')`,
          jh: expr`jsonHas(j, 'a.b')`,
          jk: expr`jsonKeys(j)`,
          jkp: expr`jsonKeys(j, 'a')`,
        })
        .toIR(),
    ),
    planHash(
      tbl
        .select((r) => ({
          ifv: when([[r.x.gt(0), "pos"]], "neg"),
          wv: when([[r.x.gt(10), "hi"], [r.x.gt(0), "mid"]], "lo"),
          ag: r.ts.ge(ago("1h")),
          dg: dictGet("market.venues", "name", r.sym),
          sq: r.x.eq(subquery(maxX)),
          mat: r.mp.at("k"),
          mk: r.mp.keys(),
          mv: r.mp.map.values(),
          mc: r.mp.map.contains("k"),
          ml: r.mp.map.len(),
          ni: r.x.nullIf(0),
          cl: r.x.clamp(0, 100),
          il: r.s.str.ilike("a%"),
          ro: r.s.str.replaceOne("a", "b"),
          ea: r.s.str.extractAll("([0-9]+)"),
          aj: r.ss.arr.join(","),
          ar: r.xs.arr.reverse(),
          as: r.xs.arr.slice(1, 2),
          ai: r.xs.arr.indexOf(1),
          amin: r.xs.arr.min(),
          amax: r.xs.arr.max(),
          asd: r.xs.arr.sort({ dir: "desc" }),
          tf: r.tup.tupleField("a"),
          jh: r.j.jsonHas("a.b"),
          jk: r.j.jsonKeys(),
          jkp: r.j.jsonKeys("a"),
        }))
        .toIR(),
    ),
  );

  // 5. 2-arg if() and Refusals
  assert.doesNotThrow(() => tbl.select({ twoArg: expr`if(ok, 1)` }));
  assert.throws(() => tbl.filter(where`sum(x) > 0`), (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => tbl.select({ bad: expr`str.lower(s).where(ok)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.select({ bad: expr`if(ok)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.select({ bad: expr`if(ok, 1, 2, 3)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.select({ bad: expr`when(ok)` }), (e: ChdfError) => e.code === "E-TYPE");
});

test("S12, S23 [fixture]: (§5.2, §5.4, decision 0182, #570) deferred formulas forward chained methods outside callbacks, Agg-grain when() preserves exact nullability, and arr.at/slice accept Placeholder", () => {
  // 1. Deferred formula chained row methods outside callbacks match fluent callbacks identically
  const p2 = typedExpr<TFloat>`price * 2`;
  const fee0 = typedExpr<TFloat>`fee + 1`;
  const deferredRow = trades.select({
    rounded: p2.round(2),
    casted: typedExpr`price * 2`.cast(t.Int64),
    filled: fee0.fillNull(0),
    is_null: typedExpr`fee + 1`.isNull(),
    not_null: typedExpr`fee + 1`.notNull(),
    abs_neg: p2.neg().abs(),
    flr: p2.floor(),
    cl: p2.ceil(),
    arith: p2.add(1).sub(0.5).mul(3).div(2),
    cmps: p2.gt(10).and(p2.ge(10)).and(p2.lt(500)).and(p2.le(500)).and(p2.ne(0)).or(p2.eq(1)),
    isin_sym: typedExpr<TStr>`symbol`.isIn(["SPY", "QQQ"]),
    btw: p2.between(1, 100),
    neg_where: where`price > 5`.not(),
    comb_where: where`price > 5`.and(where`qty >= 1`).or(where`flag = true`),
  });
  const fluentRow = trades.select((r: Row) => ({
    rounded: r.price.mul(2).round(2),
    casted: r.price.mul(2).cast(t.Int64),
    filled: r.fee.add(1).fillNull(0),
    is_null: r.fee.add(1).isNull(),
    not_null: r.fee.add(1).notNull(),
    abs_neg: r.price.mul(2).neg().abs(),
    flr: r.price.mul(2).floor(),
    cl: r.price.mul(2).ceil(),
    arith: r.price.mul(2).add(1).sub(0.5).mul(3).div(2),
    cmps: r.price.mul(2).gt(10).and(r.price.mul(2).ge(10)).and(r.price.mul(2).lt(500)).and(r.price.mul(2).le(500)).and(r.price.mul(2).ne(0)).or(r.price.mul(2).eq(1)),
    isin_sym: r.symbol.isIn(["SPY", "QQQ"]),
    btw: r.price.mul(2).between(1, 100),
    neg_where: r.price.gt(5).not(),
    comb_where: r.price.gt(5).and(r.qty.ge(1)).or(r.flag.eq(true)),
  }));
  assert.equal(planHash(deferredRow.toIR()), planHash(fluentRow.toIR()));

  // 2. Deferred formula chained reductions, conditional reductions, windows, and Agg-grain when()/coalesce()
  const deferredAgg = trades.groupBy("symbol").agg({
    s: p2.sum(),
    m: p2.mean(),
    lo: p2.min(),
    hi: p2.max(),
    c: p2.count(),
    nu: p2.nunique(),
    sd: p2.std(),
    vr: p2.var(),
    cond_s: p2.sum().where(where`qty > 1`),
    tier: when([[p2.sum().gt(100), "big"], [p2.sum().gt(10), "mid"]], "small"),
    best: coalesce(fee0.sum(), 0),
    best_lit: coalesce(fee0.sum(), lit(0, t.Float64) as never),
  });
  const fluentAgg = trades.groupBy("symbol").agg((r: Row) => ({
    s: r.price.mul(2).sum(),
    m: r.price.mul(2).mean(),
    lo: r.price.mul(2).min(),
    hi: r.price.mul(2).max(),
    c: r.price.mul(2).count(),
    nu: r.price.mul(2).nunique(),
    sd: r.price.mul(2).std(),
    vr: r.price.mul(2).var(),
    cond_s: r.price.mul(2).sum().where(r.qty.gt(1)),
    tier: when([[r.price.mul(2).sum().gt(100), "big"], [r.price.mul(2).sum().gt(10), "mid"]], "small"),
    best: coalesce(r.fee.add(1).sum(), 0),
    best_lit: coalesce(r.fee.add(1).sum(), lit(0, t.Float64) as never),
  }));
  assert.equal(planHash(deferredAgg.toIR()), planHash(fluentAgg.toIR()));

  const deferredWin = trades.assign({
    win_sum: p2.sum().over({ by: "symbol" }),
  });
  const fluentWin = trades.assign((r: Row) => ({
    win_sum: r.price.mul(2).sum().over({ by: r.symbol }),
  }));
  assert.equal(planHash(deferredWin.toIR()), planHash(fluentWin.toIR()));

  // 3. Agg-grain when() exact nullability & scalar subquery() outcomes + coalesce/greatest/least with subquery()
  const typedTrades = tableRef("market", "trades", {
    price: t.Float64,
    qty: t.UInt32,
    fee: t.Nullable(t.Float64),
    symbol: t.String,
    tags: t.Array(t.String),
  });
  const globalMaxPrice = typedTrades.agg((r) => ({ m: r.price.max() }));
  const aggChecked = typedTrades.groupBy("symbol").agg((r) => ({
    tier_nonnull: when([[r.price.sum().gt(100), "hi"], [r.price.sum().gt(10), "mid"]], "lo"),
    tier_omit: when([[r.price.sum().gt(100), "hi"]]),
    tier_null: when([[r.price.sum().gt(100), "hi"]], null),
    sum_or_zero: when([[count().gt(0), r.price.sum()]], 0),
    sum_or_subq: when([[count().gt(0), r.price.sum()]], subquery(globalMaxPrice)),
    fee_or_subq: coalesce(r.fee.mean(), subquery(globalMaxPrice)),
    hi_vs_subq: greatest(r.price.max(), subquery(globalMaxPrice)),
    lo_vs_subq: least(r.price.min(), subquery(globalMaxPrice)),
  }));
  const infoMap = new Map(aggChecked.info().fields.map((f) => [f.name, f]));
  assert.equal(infoMap.get("tier_nonnull")!.nullable, false);
  assert.equal(infoMap.get("tier_omit")!.nullable, true);
  assert.equal(infoMap.get("tier_null")!.nullable, true);
  assert.equal(infoMap.get("sum_or_zero")!.nullable, false);
  assert.equal(infoMap.get("sum_or_subq")!.nullable, true);
  assert.equal(infoMap.get("fee_or_subq")!.nullable, true);
  assert.equal(infoMap.get("hi_vs_subq")!.nullable, true);
  assert.equal(infoMap.get("lo_vs_subq")!.nullable, true);

  // 4. arr.at() and arr.slice() accept Placeholder<string>
  const arrParamFrame = typedTrades.select((r) => ({
    elem: r.tags.arr.at(param("idx")),
    sub1: r.tags.arr.slice(param("off")),
    sub2: r.tags.arr.slice(param("off"), param("len")),
  }));
  const compiledArr = arrParamFrame.bind({ idx: 1, off: 2, len: 3 }).sql();
  assert.ok(compiledArr.sql.includes("{idx:Int64}"));
  assert.ok(compiledArr.sql.includes("{off:Int64}"));
  assert.ok(compiledArr.sql.includes("{len:Int64}"));
});

test("L8, L10, L11, S3, S8, S14, S27 [fixture]: (decision 0184, #574) 3-arg when, divOrNull/divOrZero/rsub/rdiv, finiteness, tryCast, notIn, eqNullSafe, all/any, concat/concatWs, agoDate, accessors, and formula parity", () => {
  const tbl = tableRef("sugar", "t574", {
    id: t.Int32,
    opt_i32: t.Nullable(t.Int32),
    big: t.Int64,
    px: t.Float64,
    opt_px: t.Nullable(t.Float64),
    dec: t.Decimal(18, 4),
    s: t.String,
    opt_s: t.Nullable(t.String),
    side: t.Enum("BUY", "SELL"),
    d: t.Date,
    ts: t.DateTime64(3, "UTC"),
    flag: t.Bool,
    tags: t.Array(t.String),
  });

  // 1. 3-arg when() produces identical IR hash to pairs when([[c, t]], e) at both Expr and Agg grains
  const w3Row = tbl.select((r) => ({
    a: when(r.flag, "yes", "no"),
    b: when(r.flag, "yes"),
    c: when(r.flag, r.px, null),
  }));
  const wPairRow = tbl.select((r) => ({
    a: when([[r.flag, "yes"]], "no"),
    b: when([[r.flag, "yes"]]),
    c: when([[r.flag, r.px]], null),
  }));
  assert.equal(planHash(w3Row.toIR()), planHash(wPairRow.toIR()));
  const rowInfo = new Map(w3Row.info().fields.map((f) => [f.name, f]));
  assert.equal(rowInfo.get("a")!.nullable, false);
  assert.equal(rowInfo.get("b")!.nullable, true);
  assert.equal(rowInfo.get("c")!.nullable, true);

  const w3Agg = tbl.groupBy("side").agg((r) => ({
    a: when(count().gt(0), "some", "none"),
    b: when(count().gt(0), r.px.mean(), null),
  }));
  const wPairAgg = tbl.groupBy("side").agg((r) => ({
    a: when([[count().gt(0), "some"]], "none"),
    b: when([[count().gt(0), r.px.mean()]], null),
  }));
  assert.equal(planHash(w3Agg.toIR()), planHash(wPairAgg.toIR()));
  assert.equal(w3Agg.info().fields.find((f) => f.name === "a")!.nullable, false);
  assert.equal(w3Agg.info().fields.find((f) => f.name === "b")!.nullable, true);

  // 2. rsub/rdiv desugar identically to lit(lhs).sub/div(x); notIn desugars to isIn().not()
  const sugarEq = tbl.select((r) => ({
    rs: r.id.rsub(100),
    rd: r.id.rdiv(1),
    ni: r.side.notIn(["SELL"]),
  }));
  const canonicalEq = tbl.select((r) => ({
    rs: lit(100, t.Int32).sub(r.id),
    rd: lit(1, t.Int32).div(r.id),
    ni: r.side.isIn(["SELL"]).not(),
  }));
  assert.equal(planHash(sugarEq.toIR()), planHash(canonicalEq.toIR()));

  // 3. all() / any() skip undefined and emit true/false identity on empty
  const comb = tbl.select((r) => ({
    a0: all(),
    aUndef: all(undefined, undefined),
    aOne: all(undefined, r.flag, undefined),
    aTwo: all(r.flag, undefined, r.id.gt(0)),
    o0: any(),
    oUndef: any(undefined),
    oTwo: any(undefined, r.flag, r.id.gt(0)),
  }));
  const combExp = tbl.select((r) => ({
    a0: lit(true, t.Bool),
    aUndef: lit(true, t.Bool),
    aOne: r.flag,
    aTwo: r.flag.and(r.id.gt(0)),
    o0: lit(false, t.Bool),
    oUndef: lit(false, t.Bool),
    oTwo: r.flag.or(r.id.gt(0)),
  }));
  assert.equal(planHash(comb.toIR()), planHash(combExp.toIR()));

  // 4. Formula surface supports str.icontains, str.concatWs, dt.toUnixTimestamp, endOfWeek, tryCast
  const formFrame = tbl.select((r) => ({
    ic: expr`str.icontains(s, 'foo')`,
    cw: expr`str.concatWs('-', s, opt_s)`,
    ux: expr`dt.toUnixTimestamp(ts, 'ms')`,
    ew: expr`endOfWeek(ts, 'UTC')`,
    tc: expr`tryCast(s, ${t.Float64})`,
  }));
  const fluentFrame = tbl.select((r) => ({
    ic: r.s.str.icontains("foo"),
    cw: concatWs("-", r.s, r.opt_s),
    ux: r.ts.dt.toUnixTimestamp("ms"),
    ew: r.ts.endOfWeek({ tz: "UTC" }),
    tc: r.s.tryCast(t.Float64),
  }));
  assert.equal(planHash(formFrame.toIR()), planHash(fluentFrame.toIR()));

  // 5. Runtime error checks: tryCast rejects composite types (S8); concatWs rejects expression sep; arr.contains rejects bad type; agoDate rejects zero/calendar duration
  assert.throws(() => tbl.select((r) => ({ bad: r.s.tryCast(t.Array(t.String) as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.select((r) => ({ bad: concatWs(r.s as never, r.s) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (concat as (...a: unknown[]) => unknown)(), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.select((r) => ({ bad: r.ts.dt.toUnixTimestamp("d" as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.filter((r) => r.d.ge(agoDate("0d"))), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.select((r) => ({ bad: r.s.str.split(r.s as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.select((r) => ({ bad: r.s.str.extract(r.s as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => tbl.select((r) => ({ bad: r.opt_px.fillNull(r.dec as never) })), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");

  // 6. agoDate stays symbolic until sql({ now }) (L10) and honors tz
  const agoFrame = tbl.filter((r) => r.d.ge(agoDate("7d", { tz: "America/New_York" })));
  const rel = agoFrame.sql();
  assert.equal(rel.relative.length, 1);
  const resolved = agoFrame.sql({ now: "2026-01-10T02:00:00Z" });
  // 2026-01-10T02:00:00Z minus 7d = 2026-01-03T02:00:00Z (1767405600000000000 ns) converted in America/New_York (decision 0069)
  assert.equal(resolved.params.find((p) => p.name === "_chdf_ago0")?.value, "1767405600000000000");
  assert.equal(resolved.params.find((p) => p.name === "_chdf_p0")?.value, "America/New_York");
  assert.match(resolved.sql, /toDate32\(subtractNanoseconds\(\{_chdf_ago0:DateTime64\(9, 'UTC'\)\}, 1\), \{_chdf_p0:String\}\)/);

  // 7. Placeholder inference in fillNull, coalesce, greatest, least, arr.contains, concatWs
  const paramFrame = tbl.select((r) => ({
    f: r.opt_i32.fillNull(param("p_fill")),
    c: coalesce(r.opt_px, param("p_coal")),
    g: greatest(r.px, param("p_great")),
    l: least(r.px, param("p_least")),
    ac: r.tags.arr.contains(param("p_tag")),
    cw: concatWs(param("p_sep"), r.s, r.id),
  }));
  const unbound = new Map<string, string>(paramFrame.sql().unbound.map((u) => [u.name as string, u.type]));
  assert.equal(unbound.get("p_fill"), "Int32");
  assert.equal(unbound.get("p_coal"), "Float64");
  assert.equal(unbound.get("p_great"), "Float64");
  assert.equal(unbound.get("p_least"), "Float64");
  assert.equal(unbound.get("p_tag"), "String");
  assert.equal(unbound.get("p_sep"), "String");
});

test("L8, L11, S15, S23 [fixture]: (decision 0187, #576) formula built-in parity, SQL infix sugar (is [not] null, [not] like/ilike, ??), not(...), in-formula window scopes, shift/diff/pctChange, and TAny chaining match fluent IR", () => {
  const tbl = tableRef("f576", "items", {
    id: t.UInt32,
    region: t.String,
    team: t.String,
    title: t.String,
    pat: t.String,
    rev: t.Float64,
    fee: t.Nullable(t.Float64),
    score: t.Int32,
    qty: t.UInt32,
    side: t.Enum("BUY", "SELL"),
    d: t.Date,
    ts: t.DateTime64(3, "UTC"),
    ok: t.Bool,
    dec: t.Decimal(18, 4),
    s: t.String,
  }).withRoles({
    eventTime: "ts",
    tieBreakSeq: "id",
    entityKeys: ["region"],
  });

  // 1. Built-in & helper parity (identical planHash to fluent builders)
  const pSep = param("sep");
  const pPat = param("pat");
  const builtInFormula = tbl.select({
    a: typedExpr`abs(score)`,
    fd: typedExpr`floordiv(qty, 60)`,
    fdRev: typedExpr`floordiv(1000, qty)`,
    nan: typedExpr`isNaN(rev)`,
    n2n: typedExpr`nanToNull(rev)`,
    fin: typedExpr`isFinite(rev)`,
    inf: typedExpr`isInfinite(rev)`,
    f2n: typedExpr`finiteOrNull(rev)`,
    dn: typedExpr`divOrNull(rev, qty)`,
    dz: typedExpr`divOrZero(rev, qty)`,
    dnRev: typedExpr`divOrNull(1, rev)`,
    tcSpec: typedExpr`tryCast(s, ${t.Float64})`,
    tcStr: typedExpr`tryCast(s, 'Float64')`,
    cSpec: typedExpr`cast(qty, ${t.Int64})`,
    cStr: typedExpr`cast(qty, 'Decimal(18, 4)')`,
    cCompact: typedExpr`cast(qty, 'Decimal(18,4)')`,
    cat: typedExpr`concat('#', id, ':', title)`,
    catWs: typedExpr`concatWs('-', region, team, id)`,
    catWsParam: typedExpr`concatWs(${pSep}, region, team)`,
    adUtc: typedExpr`agoDate('7d')`,
    adNy: typedExpr`agoDate('7d', 'America/New_York')`,
    eomD: typedExpr`endOfMonth(d)`,
    eomTs: typedExpr`endOfMonth(ts, 'UTC')`,
    eowD: typedExpr`endOfWeek(d)`,
    eowTs: typedExpr`endOfWeek(ts, 'UTC')`,
    dtEom: typedExpr`dt.endOfMonth(ts, 'UTC')`,
    dtEow: typedExpr`dt.endOfWeek(ts, 'UTC')`,
    uxS: typedExpr`dt.toUnixTimestamp(ts)`,
    uxMs: typedExpr`dt.toUnixTimestamp(ts, 'ms')`,
    icLit: typedExpr`str.icontains(title, 'bug')`,
    icCol: typedExpr`str.icontains(title, pat)`,
    cCol: typedExpr`str.contains(title, pat)`,
    swCol: typedExpr`str.startsWith(title, pat)`,
    ewCol: typedExpr`str.endsWith(title, pat)`,
    lkCol: typedExpr`str.like(title, pat)`,
    ilkCol: typedExpr`str.ilike(title, pat)`,
    mv: typedExpr`mapValues(side, ${{ BUY: 1, SELL: -1 }})`,
    mvFb: typedExpr`mapValues(side, ${{ BUY: "b", SELL: "s" }}, 'other')`,
  });
  const builtInFluent = tbl.select((r) => ({
    a: r.score.abs(),
    fd: r.qty.floordiv(60),
    fdRev: lit(1000, t.UInt32).floordiv(r.qty),
    nan: r.rev.isNaN(),
    n2n: r.rev.nanToNull(),
    fin: r.rev.isFinite(),
    inf: r.rev.isInfinite(),
    f2n: r.rev.finiteOrNull(),
    dn: r.rev.divOrNull(r.qty),
    dz: r.rev.divOrZero(r.qty),
    dnRev: lit(1, t.Float64).divOrNull(r.rev),
    tcSpec: r.s.tryCast(t.Float64),
    tcStr: r.s.tryCast(t.Float64),
    cSpec: r.qty.cast(t.Int64),
    cStr: r.qty.cast(t.Decimal(18, 4)),
    cCompact: r.qty.cast(t.Decimal(18, 4)),
    cat: concat("#", r.id, ":", r.title),
    catWs: concatWs("-", r.region, r.team, r.id),
    catWsParam: concatWs(pSep, r.region, r.team),
    adUtc: agoDate("7d"),
    adNy: agoDate("7d", { tz: "America/New_York" }),
    eomD: r.d.endOfMonth(),
    eomTs: r.ts.endOfMonth({ tz: "UTC" }),
    eowD: r.d.endOfWeek(),
    eowTs: r.ts.endOfWeek({ tz: "UTC" }),
    dtEom: r.ts.dt.endOfMonth({ tz: "UTC" }),
    dtEow: r.ts.dt.endOfWeek({ tz: "UTC" }),
    uxS: r.ts.dt.toUnixTimestamp(),
    uxMs: r.ts.dt.toUnixTimestamp("ms"),
    icLit: r.title.str.icontains("bug"),
    icCol: r.title.str.icontains(r.pat),
    cCol: r.title.str.contains(r.pat),
    swCol: r.title.str.startsWith(r.pat),
    ewCol: r.title.str.endsWith(r.pat),
    lkCol: r.title.str.like(r.pat),
    ilkCol: r.title.str.ilike(r.pat),
    mv: r.side.mapValues({ BUY: 1, SELL: -1 }),
    mvFb: r.side.mapValues({ BUY: "b", SELL: "s" }, "other"),
  }));
  assert.equal(planHash(builtInFormula.toIR()), planHash(builtInFluent.toIR()));

  // 2. SQL infix operators: is [not] null, [not] like/ilike, ??, not(...), and contextual column names
  const sugarFormula = tbl
    .filter(
      where`fee is not null and not(title like 'wip:%') and title ilike '%bug%' and title not like 'skip:%' and title not ilike '%draft%' and title like ${pPat} and title ilike pat and fee ?? 0 >= 10 and rev * qty ?? 0 > 5`,
    )
    .assign({
      c2: typedExpr`fee ?? 0`,
      c3: typedExpr`fee ?? rev ?? 0`,
      cPrec: typedExpr`rev * qty ?? fee + 1`,
      cDec: typedExpr`dec ?? 0.25`,
      ncheck: typedExpr`fee is null`,
    });
  const sugarFluent = tbl
    .filter((r) =>
      r.fee
        .notNull()
        .and(r.title.str.like("wip:%").not())
        .and(r.title.str.ilike("%bug%"))
        .and(r.title.str.like("skip:%").not())
        .and(r.title.str.ilike("%draft%").not())
        .and(r.title.str.like(pPat))
        .and(r.title.str.ilike(r.pat))
        .and(coalesce(r.fee, 0).ge(10))
        .and(coalesce(r.rev.mul(r.qty), 0).gt(5)),
    )
    .assign((r) => ({
      c2: coalesce(r.fee, 0),
      c3: coalesce(r.fee, r.rev, 0),
      cPrec: coalesce(r.rev.mul(r.qty), r.fee.add(1)),
      cDec: coalesce(r.dec, "0.25"),
      ncheck: r.fee.isNull(),
    }));
  assert.equal(planHash(sugarFormula.toIR()), planHash(sugarFluent.toIR()));

  // Contextual columns named `is`, `like`, `ilike` remain valid column identifiers
  const ctxTbl = tableRef("f576", "ctx", { is: t.Nullable(t.Int32), like: t.String, ilike: t.String });
  assert.equal(
    planHash(ctxTbl.filter(where`is is not null and like like '%a%' and ilike ilike '%b%'`).toIR()),
    planHash(ctxTbl.filter((r) => r.is.notNull().and(r.like.str.like("%a%")).and(r.ilike.str.ilike("%b%"))).toIR()),
  );

  // 3. In-formula window scopes (.over, .cum, .roll) and shift/diff/pctChange
  const winFormula = tbl
    .assign({
      share: typedExpr`rev / sum(rev).over(region)`,
      whole: typedExpr`rev / sum(rev).over()`,
      multi: typedExpr`sum(rev).over(region, team)`,
      namedOver: typedExpr`sum(rev).over(by: [region, team], support: 'perLeaf')`,
      optOver: typedExpr`sum(rev).over(${{ by: "region" }})`,
      filtOver: typedExpr`sum(rev).where(ok).over(region)`,
      distOver: typedExpr`sum(rev).distinct().over(region)`,
      compOver: typedExpr`(sum(rev * qty) / sum(qty)).over(region)`,
      rnPos: typedExpr`rowNumber(score).over(team)`,
      rnNamed: typedExpr`rowNumber(orderBy: score).over(team)`,
      rnDesc: typedExpr`rowNumber(desc(score), id).over(team)`,
      rnOverOrder: typedExpr`rowNumber().over(by: team, orderBy: [desc(score), id])`,
      rnSpec: typedExpr`rowNumber(${desc("score")}).over(team)`,
      rk: typedExpr`rank(desc(score)).over(team)`,
      drk: typedExpr`denseRank(asc(score, 'first')).over(team)`,
      nt: typedExpr`ntile(4, orderBy: ts).over(team)`,
      nv: typedExpr`nthValue(rev, 2, orderBy: ts).over(team)`,
      cumRole: typedExpr`sum(rev).cum()`,
      cumPos: typedExpr`sum(rev).cum(ts)`,
      cumNamed: typedExpr`sum(rev).cum(by: [region, team], orderBy: [ts, id])`,
      cumNoBy: typedExpr`sum(rev).cum(by: [], orderBy: ts)`,
      rollRowsRole: typedExpr`mean(rev).roll(3)`,
      rollRowsPos: typedExpr`mean(rev).roll(3, ts)`,
      rollRowsNamed: typedExpr`mean(rev).roll(rows: 3, by: region, orderBy: [ts, id], minPeriods: 2)`,
      rollRowsOpt: typedExpr`mean(rev).roll(${{ rows: 3, orderBy: "ts" }})`,
      rollTimePos: typedExpr`mean(rev).roll('7d', ts)`,
      rollTimeNamed: typedExpr`mean(rev).roll(window: '7d', on: ts, by: region, closed: 'both', minPeriods: 1)`,
      shRole: typedExpr`shift(rev)`,
      shNamed: typedExpr`shift(rev, -1, by: region, orderBy: [ts, id])`,
      shOpt: typedExpr`shift(rev, 2, ${{ by: "region", orderBy: "ts" }})`,
      df: typedExpr`diff(rev, 1, by: region, orderBy: ts)`,
      pc: typedExpr`pctChange(rev, 1, by: region, orderBy: ts)`,
    })
    .qualify(where`rowNumber(desc(score), id).over(team) <= 3 and rev > mean(rev).over(region)`);

  const winFluent = tbl
    .assign((r) => ({
      share: r.rev.div(r.rev.sum().over({ by: r.region })),
      whole: r.rev.div(r.rev.sum().over()),
      multi: r.rev.sum().over({ by: [r.region, r.team] }),
      namedOver: r.rev.sum().over({ by: [r.region, r.team], support: "perLeaf" }),
      optOver: r.rev.sum().over({ by: "region" }),
      filtOver: r.rev.sum().where(r.ok).over({ by: r.region }),
      distOver: r.rev.sum().distinct().over({ by: r.region }),
      compOver: r.rev.mul(r.qty).sum().div(r.qty.sum()).over({ by: r.region }),
      rnPos: rowNumber({ orderBy: [r.score] }).over({ by: r.team }),
      rnNamed: rowNumber({ orderBy: [r.score] }).over({ by: r.team }),
      rnDesc: rowNumber({ orderBy: [desc(r.score), r.id] }).over({ by: r.team }),
      rnOverOrder: rowNumber({ orderBy: [desc(r.score), r.id] }).over({ by: r.team }),
      rnSpec: rowNumber({ orderBy: [desc("score")] }).over({ by: r.team }),
      rk: rank({ orderBy: [desc(r.score)] }).over({ by: r.team }),
      drk: denseRank({ orderBy: [asc(r.score, { nulls: "first" })] }).over({ by: r.team }),
      nt: ntile(4, { orderBy: [r.ts] }).over({ by: r.team }),
      nv: nthValue(r.rev, 2, { orderBy: [r.ts] }).over({ by: r.team }),
      cumRole: r.rev.sum().cum(),
      cumPos: r.rev.sum().cum({ orderBy: [r.ts] }),
      cumNamed: r.rev.sum().cum({ by: [r.region, r.team], orderBy: [r.ts, r.id] }),
      cumNoBy: r.rev.sum().cum({ by: [], orderBy: [r.ts] }),
      rollRowsRole: r.rev.mean().roll({ rows: 3 }),
      rollRowsPos: r.rev.mean().roll({ rows: 3, orderBy: [r.ts] }),
      rollRowsNamed: r.rev.mean().roll({ rows: 3, by: r.region, orderBy: [r.ts, r.id], minPeriods: 2 }),
      rollRowsOpt: r.rev.mean().roll({ rows: 3, orderBy: "ts" }),
      rollTimePos: r.rev.mean().roll({ window: "7d", on: r.ts }),
      rollTimeNamed: r.rev.mean().roll({ window: "7d", on: r.ts, by: r.region, closed: "both", minPeriods: 1 }),
      shRole: r.rev.shift(1),
      shNamed: r.rev.shift(-1, { by: r.region, orderBy: [r.ts, r.id] }),
      shOpt: r.rev.shift(2, { by: "region", orderBy: "ts" }),
      df: r.rev.diff(1, { by: r.region, orderBy: [r.ts] }),
      pc: r.rev.pctChange(1, { by: r.region, orderBy: [r.ts] }),
    }))
    .qualify((r) => rowNumber({ orderBy: [desc(r.score), r.id] }).over({ by: r.team }).le(3).and(r.rev.gt(r.rev.mean().over({ by: r.region }))));

  assert.equal(planHash(winFormula.toIR()), planHash(winFluent.toIR()));
  // Verify SQL equality on a uniquely-keyed frame obeying S1 total order
  const uniqTbl = tbl.expect(law.unique("id"), { assume: true });
  const sqlFormula = uniqTbl
    .assign({
      share: typedExpr`rev / sum(rev).over(region)`,
      rn: typedExpr`rowNumber().over(by: team, orderBy: [desc(score), id])`,
      cum: typedExpr`sum(rev).cum(by: region, orderBy: [ts, id])`,
      roll: typedExpr`mean(rev).roll(rows: 3, by: region, orderBy: [ts, id], minPeriods: 2)`,
      df: typedExpr`diff(rev, 1, by: region, orderBy: [ts, id])`,
    })
    .qualify(where`rowNumber(desc(score), id).over(team) <= 3 and rev > mean(rev).over(region)`);
  const sqlFluent = uniqTbl
    .assign((r) => ({
      share: r.rev.div(r.rev.sum().over({ by: r.region })),
      rn: rowNumber({ orderBy: [desc(r.score), r.id] }).over({ by: r.team }),
      cum: r.rev.sum().cum({ by: r.region, orderBy: [r.ts, r.id] }),
      roll: r.rev.mean().roll({ rows: 3, by: r.region, orderBy: [r.ts, r.id], minPeriods: 2 }),
      df: r.rev.diff(1, { by: r.region, orderBy: [r.ts, r.id] }),
    }))
    .qualify((r) => rowNumber({ orderBy: [desc(r.score), r.id] }).over({ by: r.team }).le(3).and(r.rev.gt(r.rev.mean().over({ by: r.region }))));
  assert.equal(sqlFormula.sql().sql, sqlFluent.sql().sql);

  // 4. Untyped `expr` chaining (TAny default) outside callbacks forwards cleanly to fluent IR
  const chainedFormula = tbl
    .filter(typedExpr`rev * qty`.gt(100))
    .assign({
      r2: typedExpr`rev * 2`.round(2),
      added: typedExpr`fee ?? 0`.add(1).cast(t.Float64),
      lowered: typedExpr`title`.str.lower(),
      yr: typedExpr`ts`.dt.year(),
      eom: typedExpr`ts`.endOfMonth(),
    });
  const chainedFluent = tbl
    .filter((r) => r.rev.mul(r.qty).gt(100))
    .assign((r) => ({
      r2: r.rev.mul(2).round(2),
      added: coalesce(r.fee, 0).add(1).cast(t.Float64),
      lowered: r.title.str.lower(),
      yr: r.ts.dt.year(),
      eom: r.ts.endOfMonth(),
    }));
  assert.equal(planHash(chainedFormula.toIR()), planHash(chainedFluent.toIR()));

  // 5. Refusals
  assert.throws(() => tbl.assign({ bad: typedExpr`sum(rev).over(by: region, orderBy: ts)` }), (e: ChdfError) => e.code === "E-TYPE" && /\.cum\(\)/.test(e.message));
  assert.throws(() => tbl.assign({ bad: typedExpr`rowNumber(ts).over(orderBy: id)` }), (e: ChdfError) => e.code === "E-TYPE" && /both/.test(e.message));
  assert.throws(() => tbl.qualify(where`rowNumber(score) <= 3`), (e: ChdfError) => e.code === "E-COMBO");
  assert.throws(() => tbl.select({ bad: typedExpr`cast(rev, 'NoSuchType')` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.select({ bad: typedExpr`tryCast(s, 'Array(String)')` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.select({ bad: typedExpr`desc(score)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.select({ bad: typedExpr`str.lower(foo: title)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.assign({ bad: typedExpr`sum(rev).over(by: region, team)` }), (e: ChdfError) => e.code === "E-TYPE");
  assert.throws(() => tbl.groupBy("region").agg({ bad: typedExpr`sum(rev).over(region)` }), (e: ChdfError) => e.code === "E-COMBO");
});

test("L8, L10, L11 [fixture]: (decision 0187, #576) ClickHouse and toLocal() execute SQL sugar, built-ins, and in-formula windows with identical results", async () => {
  const engine = getEngine();
  engine.create("f576_exec");
  engine.exec("DROP TABLE IF EXISTS f576_exec.sales");
  engine.exec(
    "CREATE TABLE f576_exec.sales (id UInt32, region String, title String, rev Float64, fee Nullable(Float64), score Int32, d Date, ts DateTime('UTC')) ENGINE = Memory",
  );
  const seedRows = [
    { id: 1, region: "east", title: "spec: alpha", rev: 100, fee: 5, score: 90, d: "2026-01-15", ts: "2026-01-15T10:00:00Z" },
    { id: 2, region: "east", title: "BUG: beta", rev: 300, fee: null, score: 70, d: "2026-01-16", ts: "2026-01-16T10:00:00Z" },
    { id: 3, region: "east", title: "wip: skip", rev: 50, fee: 2, score: 60, d: "2026-01-17", ts: "2026-01-17T10:00:00Z" },
    { id: 4, region: "west", title: "spec: gamma", rev: 200, fee: null, score: 85, d: "2026-01-15", ts: "2026-01-15T11:00:00Z" },
    { id: 5, region: "west", title: "bug: delta", rev: 200, fee: 10, score: 95, d: "2026-01-16", ts: "2026-01-16T11:00:00Z" },
  ];
  engine.load("f576_exec.sales", seedRows);

  const salesRef = tableRef("f576_exec", "sales", {
    id: t.UInt32,
    region: t.String,
    title: t.String,
    rev: t.Float64,
    fee: t.Nullable(t.Float64),
    score: t.Int32,
    d: t.Date,
    ts: t.DateTime("UTC"),
  });
  const conn = await connect({ url: "http://127.0.0.1:8123", transport: engine.transport() });
  const remote = conn.attach(salesRef).expect(law.unique("id"), { assume: true });
  const local = toLocal(await conn.attach(salesRef).collect(), { now: "2026-01-20T00:00:00Z" }).expect(law.unique("id"), { assume: true });

  const buildPipeline = <F extends { filter: any; assign: any; qualify: any; select: any; sortBy: any }>(f: F) =>
    f
      .filter(where`not(title like 'wip:%') and (title ilike '%bug%' or title like 'spec:%')`)
      .assign({
        share: typedExpr`divOrZero(rev, sum(rev).over(region))`.round(4),
        cum_rev: typedExpr`sum(rev).cum(by: region, orderBy: [ts, id])`,
        roll2_rev: typedExpr`mean(rev).roll(2, ts, id, by: region)`,
        rev_diff: typedExpr`diff(rev, 1, by: region, orderBy: [ts, id]) ?? 0`,
        net: typedExpr`rev - (fee ?? 0)`,
        has_fee: typedExpr`fee is not null`,
        no_fee: typedExpr`fee is null`,
        abs_dev: typedExpr`abs(score - 80)`,
        whole_100: typedExpr`floordiv(cast(rev, 'Int64'), 100)`,
        tag: typedExpr`concatWs(':', region, mapValues(region, ${{ east: "E", west: "W" }}, 'X'))`,
        eom: typedExpr`endOfMonth(d)`,
        ts_s: typedExpr`dt.toUnixTimestamp(ts)`,
        fin: typedExpr`isFinite(divOrNull(rev, sum(rev).over(region)))`,
      })
      .qualify(where`rowNumber(desc(score), id).over(region) <= 2`)
      .select("id", "region", "share", "cum_rev", "roll2_rev", "rev_diff", "net", "has_fee", "no_fee", "abs_dev", "whole_100", "tag", "eom", "ts_s", "fin")
      .sortBy("region", "id");

  const norm = (tbl: { columns: readonly { name: string }[]; numRows: number; col(name: string): { get(i: number): unknown } }) => {
    const out: Record<string, string>[] = [];
    for (let r = 0; r < tbl.numRows; r++) {
      const row: Record<string, string> = {};
      for (const c of tbl.columns) {
        const v = tbl.col(c.name).get(r);
        if (v === null) row[c.name] = "NULL";
        else if (typeof (v as { toISOString?: () => string }).toISOString === "function") row[c.name] = (v as { toISOString: () => string }).toISOString();
        else row[c.name] = String(v);
      }
      out.push(row);
    }
    return out;
  };

  const remoteRows = norm(await buildPipeline(remote).collect());
  const localRows = norm(await buildPipeline(local).collect());
  assert.deepEqual(localRows, remoteRows);
  assert.deepEqual(
    remoteRows.map(({ ts_s: _ts, ...rest }) => rest),
    [
      { id: "1", region: "east", share: "0.25", cum_rev: "100", roll2_rev: "100", rev_diff: "0", net: "95", has_fee: "true", no_fee: "false", abs_dev: "10", whole_100: "1", tag: "east:E", eom: "2026-01-31", fin: "true" },
      { id: "2", region: "east", share: "0.75", cum_rev: "400", roll2_rev: "200", rev_diff: "200", net: "300", has_fee: "false", no_fee: "true", abs_dev: "10", whole_100: "3", tag: "east:E", eom: "2026-01-31", fin: "true" },
      { id: "4", region: "west", share: "0.5", cum_rev: "200", roll2_rev: "200", rev_diff: "0", net: "200", has_fee: "false", no_fee: "true", abs_dev: "5", whole_100: "2", tag: "west:W", eom: "2026-01-31", fin: "true" },
      { id: "5", region: "west", share: "0.5", cum_rev: "400", roll2_rev: "200", rev_diff: "0", net: "190", has_fee: "true", no_fee: "false", abs_dev: "15", whole_100: "2", tag: "west:W", eom: "2026-01-31", fin: "true" },
    ],
  );
});

test("S23, S25 [fixture]: (#596) literal beside aggregate reduction and bare boolean in and()/or()", () => {
  const orders = tableRef("demo", "orders", {
    region: t.String,
    late: t.Float64,
    amount: t.Float64,
    qty: t.UInt32,
  });

  const errorCode = (fn: () => unknown): string => {
    try {
      fn();
      return "OK";
    } catch (e) {
      return e instanceof ChdfError ? e.code : String(e);
    }
  };

  // Literal on the left of reductions compiles in expr and fluent builders
  // (lit() is typed "row" and BoolOps.and/or() require Typed<..., TBool> in spec/contracts.ts;
  //  runtime acceptance is tested with casts without modifying locked spec/contracts.ts)
  const aggFrame = orders.groupBy("region").agg((r) => ({
    onTimeShare: expr`1 - sum(late) / sum(amount)`,
    latePct: expr`100 * sum(late) / sum(amount)`,
    negPlusSum: expr`-1 + sum(late)`,
    doubleCount: expr`2 * count()`,
    oneLtSum: expr`1 < sum(late)`,
    fluentSub: (lit(1, t.Float64) as any).sub(r.late.sum().div(r.amount.sum())),
    rsubAgg: r.late.sum().div(r.amount.sum()).rsub(1),
    rdivAgg: r.late.sum().rdiv(1),
    rsubPlain: r.late.sum().rsub(1),
    gtAndTrue: expr`sum(late) > 0 and true`,
    trueAndGt: expr`true and sum(late) > 0`,
    gtOrFalse: expr`sum(late) > 0 or false`,
    fluentAndTrue: (r.late.sum().gt(0) as any).and(true),
    fluentOrFalse: (r.late.sum().gt(0) as any).or(false),
  }));
  const compiledAgg = aggFrame.sql();
  assert.match(compiledAgg.sql, /\(\{_chdf_p\d+:Float64\} - \(toFloat64\(ifNull\(sum\(/);
  assert.match(compiledAgg.sql, /\(\{_chdf_p\d+:Float64\} \* ifNull\(sum\(/);
  assert.match(compiledAgg.sql, /\(\{_chdf_p\d+:UInt64\} \* count\(\)\)/);
  assert.match(compiledAgg.sql, /AND \{_chdf_p\d+:Bool\}/);
  assert.match(compiledAgg.sql, /OR \{_chdf_p\d+:Bool\}/);
  assert.equal(compiledAgg.params.find((p) => p.name === "_chdf_p0")?.value, "1");
  // where formula remains strictly row-only per §5.4 / decision 0081
  assert.equal(errorCode(() => where`sum(late) > 0 and true`), "E-COMBO");

  // Bare boolean RHS in where and fluent and()/or()
  const f1 = orders.filter(where`qty > 1 and true`).sql().sql;
  const f2 = orders.filter(where`qty > 1 or false`).sql().sql;
  const f3 = orders.filter((r) => (r.qty.gt(1) as any).and(true)).sql().sql;
  const f4 = orders.filter((r) => (r.qty.gt(1) as any).or(false)).sql().sql;
  assert.match(f1, /AND/i);
  assert.match(f2, /OR/i);
  assert.equal(f3, f1);
  assert.equal(f4, f2);

  // Row column beside reduction is still refused with E-COMBO
  assert.equal(errorCode(() => orders.groupBy("region").agg({ bad: expr`amount * sum(late)` }).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.groupBy("region").agg({ bad: expr`amount + sum(late)` }).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.groupBy("region").agg((r) => ({ bad: (r.qty.gt(1) as any).and(r.late.sum().gt(0)) })).sql()), "E-COMBO");

  // Literal-left-of-agg keeps grain="agg" and MUST NOT leak grain="row" into assign() or ungrouped filter()
  assert.equal(errorCode(() => orders.assign({ bad: expr`100 * sum(late)` }).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.assign({ bad: expr`1 / sum(late)` }).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.assign((r) => ({ bad: (lit(1, t.Float64) as any).sub(r.late.sum()) })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.assign((r) => ({ bad: (r.late.sum().rsub(1) as any) })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.assign((r) => ({ bad: (r.late.sum().rdiv(1) as any) })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.assign((r) => ({ bad: (lit(1, t.Float64) as any).lt(r.late.sum()) })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.filter(where`100 * sum(late) > 5`).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.filter(where`1 < sum(late) and true`).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.filter(where`true and 1 < sum(late)`).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.groupBy("region").agg((r) => ({ bad: (concat as any)(r.region, r.late.sum()) })).sql()), "E-COMBO");

  // Non-boolean RHS in and()/or() is still refused with E-TYPE
  assert.equal(errorCode(() => orders.filter((r) => r.qty.gt(1).and(1 as never)).sql()), "E-TYPE");
  assert.equal(errorCode(() => orders.filter((r) => r.qty.gt(1).and("true" as never)).sql()), "E-TYPE");
  assert.equal(errorCode(() => orders.filter((r) => r.qty.gt(1).or(0 as never)).sql()), "E-TYPE");
  assert.equal(errorCode(() => orders.filter((r) => r.qty.gt(1).or("false" as never)).sql()), "E-TYPE");
  assert.equal(errorCode(() => orders.filter((r) => r.qty.gt(1).and(null as never)).sql()), "E-TYPE");
});

test("S23 [fixture]: (#596) toLocal() matches ClickHouse for literal-left-of-agg and bare boolean formulas", async () => {
  const engine = getEngine();
  engine.create("f596_local");
  try {
    engine.exec("CREATE TABLE f596_local.orders (region String, late Float64, amount Float64, qty UInt32) ENGINE = MergeTree ORDER BY (region, qty)");
    engine.exec("INSERT INTO f596_local.orders VALUES ('east', 25, 100, 2), ('east', 15, 100, 1), ('west', 0, 50, 3)");
    const ordersRef = tableRef("f596_local", "orders", { region: t.String, late: t.Float64, amount: t.Float64, qty: t.UInt32 });
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: engine.transport() });
    const remote = conn.attach(ordersRef);
    const local = toLocal(await remote.collect());

    const runAgg = async (f: any) =>
      f
        .groupBy("region")
        .agg((r: any) => ({
          onTimeShare: expr`1 - sum(late) / sum(amount)`,
          latePct: expr`100 * sum(late) / sum(amount)`,
          negPlusSum: expr`-1 + sum(late)`,
          doubleCount: expr`2 * count()`,
          oneLtSum: expr`1 < sum(late)`,
          rsubAgg: r.late.sum().div(r.amount.sum()).rsub(1),
          gtAndTrue: expr`sum(late) > 0 and true`,
          gtOrFalse: expr`sum(late) > 0 or false`,
        }))
        .sortBy("region")
        .collect();

    const remoteAgg = await runAgg(remote);
    const localAgg = await runAgg(local);
    assert.equal(localAgg.numRows, 2);
    for (const col of ["region", "onTimeShare", "latePct", "negPlusSum", "doubleCount", "oneLtSum", "rsubAgg"]) {
      assert.deepEqual(
        Array.from({ length: localAgg.numRows }, (_, i) => localAgg.col(col).get(i)),
        Array.from({ length: remoteAgg.numRows }, (_, i) => remoteAgg.col(col).get(i)),
        `column ${col} mismatch between toLocal() and ClickHouse`,
      );
    }

    const rAnd = await remote.filter(where`qty > 1 and true`).sortBy("region").collect();
    const lAnd = await local.filter(where`qty > 1 and true`).sortBy("region").collect();
    assert.equal(rAnd.numRows, 2);
    assert.equal(lAnd.numRows, 2);

    const rOr = await remote.filter(where`qty > 1 or false`).sortBy("region").collect();
    const lOr = await local.filter(where`qty > 1 or false`).sortBy("region").collect();
    assert.equal(rOr.numRows, 2);
    assert.equal(lOr.numRows, 2);
  } finally {
    engine.exec("DROP DATABASE IF EXISTS f596_local");
  }
});

test("S23, S8, L8 [fixture]: (decision 0203, #611) typed param/ago/agoDate/now/constant trees compose with aggregates and when() supports Array literals, null branches, ANY, untyped param, and lossless numeric widening", () => {
  const errorCode = (run: () => unknown): string => {
    try { run(); return "ok"; } catch (e) { assert.ok(e instanceof ChdfError, String(e)); return e.code; }
  };
  const orders = tableRef("t611", "orders", {
    region: t.String,
    flag: t.Bool,
    flag2: t.Bool,
    price: t.Float64,
    i32: t.Int32,
    u32: t.UInt32,
    i64: t.Int64,
    u64: t.UInt64,
    dec: t.Decimal(18, 4),
    ts: t.DateTime("UTC"),
    d: t.Date,
    tags: t.Array(t.String),
    optTags: t.Array(t.Nullable(t.String)),
  });
  const dynOrders = orders.untyped();

  // 1. Typed param(name, type), ago(), agoDate(), now(), and pure constant expression trees beside aggregates
  const nowTs = "2026-10-10T12:00:00Z";
  const aggFrame = orders
    .groupBy("region")
    .agg((r) => ({
      aggMulParam: r.price.sum().mul(param("rate", t.Float64)),
      paramMulAgg: param("rate", t.Float64).mul(r.price.sum()),
      maxTsGtAgo: r.ts.max().gt(ago("7d")),
      agoLtMaxTs: ago("7d").lt(r.ts.max()),
      maxDGtAgoDate: r.d.max().gt(agoDate("7d")),
      agoDateLtMaxD: agoDate("7d").lt(r.d.max()),
      maxTsLtNow: r.ts.max().lt(now()),
      nowGtMaxTs: now().gt(r.ts.max()),
      whenAggParam: when([[r.price.sum().gt(param("min", t.Float64)), r.price.sum()]], param("fallback", t.Float64)),
      constTreeAgg: (param("rate", t.Float64).add(1) as any).mul(r.price.sum()),
    }))
    .bind({ rate: 1.5, min: 100, fallback: 0 });
  const aggCompiled = aggFrame.sql({ now: nowTs });
  assert.match(aggCompiled.sql, /sum\(/);
  assert.match(aggCompiled.sql, /multiIf\(/);
  assert.equal(aggCompiled.params.some((p) => p.name === "rate" && p.value === "1.5"), true);
  assert.equal(aggCompiled.params.some((p) => p.name === "min" && p.value === "100"), true);
  assert.equal(aggCompiled.params.some((p) => p.name === "fallback" && p.value === "0"), true);

  // Row columns beside aggregates remain E-COMBO; standalone const in agg() remains E-COMBO.
  assert.equal(errorCode(() => orders.groupBy("region").agg((r) => ({ bad: (r.price.sum() as any).mul(r.price) })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.groupBy("region").agg((r) => ({ bad: (r.price.add(param("rate", t.Float64)) as any).mul(r.price.sum()) })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.agg(() => ({ bad: param("p", t.Float64) as any })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.agg(() => ({ bad: ago("7d") as any })).sql()), "E-COMBO");
  // Agg expression built with param/ago/now keeps agg grain and is refused in assign/filter.
  assert.equal(errorCode(() => orders.assign((r) => ({ bad: r.price.sum().mul(param("rate", t.Float64)) as any })).sql()), "E-COMBO");
  assert.equal(errorCode(() => orders.filter((r) => ago("7d").lt(r.ts.max()) as any).sql()), "E-COMBO");

  // 2. when() Array literals
  const arrSql = orders
    .select((r) => ({
      a1: when([[r.flag, r.tags]], []),
      a2: when(r.flag, r.tags, []),
      a3: when(r.flag, ["a", "b"], ["c"]),
      a4: when(r.flag, ["a"], []),
      a5: when(r.flag, [], ["b"]),
      a6: when(r.flag, [null, "a"], ["b"]),
      a7: when(r.flag, r.optTags, [null, "x"]),
    }))
    .sql();
  assert.match(arrSql.sql, /multiIf\(/);
  // Negative Array literal cases
  assert.equal(errorCode(() => when([[orders.c.flag, [] as never]], [] as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, [null] as never, [null] as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, [["nested"]] as never, ["a"] as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, ["a", 1] as never, ["b"] as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, [undefined] as never, ["a"] as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, orders.c.tags, null as never)), "E-TYPE");
  assert.equal(errorCode(() => when([[orders.c.flag, null as never]], orders.c.tags)), "E-TYPE");

  // 3. when() null in non-otherwise branches (fluent & formula if()/when())
  const nullWhenSql = orders
    .select((r) => ({
      p1: when([[r.flag, null]], r.price),
      p2: when(r.flag, null, r.price),
      p3: when(r.flag, null, "fallback"),
      p4: when([[r.flag, null], [r.flag2, r.price]]),
      f1: expr`if(flag, null, price)`,
      f2: expr`when(flag, null, price)`,
      f3: expr`if(flag, null, 'fallback')`,
    }))
    .sql();
  assert.match(nullWhenSql.sql, /CAST\(NULL AS Nullable\(Float64\)\)/);
  assert.match(nullWhenSql.sql, /CAST\(NULL AS Nullable\(String\)\)/);
  // Formula if(flag, null, price) produces identical IR/hash to fluent when(r.flag, null, r.price)
  assert.equal(
    planHash(orders.select({ v: expr`if(flag, null, price)` }).toIR()),
    planHash(orders.select((r) => ({ v: when(r.flag, null, r.price) })).toIR()),
  );
  assert.equal(
    planHash(orders.select({ v: expr`when(flag, null, price)` }).toIR()),
    planHash(orders.select((r) => ({ v: when(r.flag, null, r.price) })).toIR()),
  );
  // All-null when() fails E-TYPE in fluent and formula
  assert.equal(errorCode(() => when([[orders.c.flag, null as never]], null as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, null as never, null as never)), "E-TYPE");
  assert.equal(errorCode(() => when([[orders.c.flag, null as never]])), "E-TYPE");
  assert.equal(errorCode(() => orders.select({ bad: expr`if(flag, null, null)` }).sql()), "E-TYPE");

  // 4. when() ANY / dynamic column reconciliation
  const anySql = dynOrders
    .select((r: any) => ({
      dynFirst: when(r.flag, r.price, lit(0, t.Float64)),
      dynSecond: when(r.flag, lit(0, t.Float64), r.price),
      dynNull: when(r.flag, null, r.price),
    }))
    .sql();
  assert.match(anySql.sql, /multiIf\(/);
  // Also test dynamic column from an untyped frame combined with typed literal
  const dynExpr = when(orders.c.flag, dynOrders.c.price as any, lit(0, t.Float64));
  assert.equal((dynExpr as any).rt.kind, "float");
  const dynExpr2 = when(orders.c.flag, lit(0, t.Float64), dynOrders.c.price as any);
  assert.equal((dynExpr2 as any).rt.kind, "float");

  // 5. when() untyped param() bound from typed siblings (E-PARAM only when no typed sibling exists)
  const paramWhen = orders
    .select((r) => ({
      pThen: when(r.flag, param("a"), r.price),
      pElse: when(r.flag, r.price, param("b")),
      pPairs: when([[r.flag, param("p_i32")], [r.flag2, r.i32]], param("c")),
    }))
    .bind({ a: 2.5, b: 3.5, p_i32: 10, c: 42 });
  const paramCompiled = paramWhen.sql();
  assert.equal(paramCompiled.params.find((p) => p.name === "a")?.type, "Float64");
  assert.equal(paramCompiled.params.find((p) => p.name === "b")?.type, "Float64");
  assert.equal(paramCompiled.params.find((p) => p.name === "p_i32")?.type, "Int32");
  assert.equal(paramCompiled.params.find((p) => p.name === "c")?.type, "Int32");
  // No typed sibling fails E-PARAM
  assert.equal(errorCode(() => when(orders.c.flag, param("a") as never, param("b") as never)), "E-PARAM");
  assert.equal(errorCode(() => when([[orders.c.flag, param("a") as never]], null as never)), "E-PARAM");

  // 6. when() lossless numeric widening (matching fillNull/coalesce), rejecting lossy pairs
  const widenCompiled = orders
    .select((r) => ({
      w1: when(r.flag, r.i32, r.i64),
      w2: when(r.flag, r.i32, r.u32),
      w3: when(r.flag, r.i32, r.price),
      w4: when(r.flag, r.i64, r.u64),
      w5: when(r.flag, r.dec, r.i32),
    }))
    .sql();
  assert.match(widenCompiled.sql, /CAST\([^)]+ AS Int64\)/);
  assert.match(widenCompiled.sql, /CAST\([^)]+ AS Float64\)/);
  assert.match(widenCompiled.sql, /CAST\([^)]+ AS Int128\)/);
  assert.match(widenCompiled.sql, /toDecimal64\(/);
  // Lossy widening rejected with E-TYPE
  assert.equal(errorCode(() => when(orders.c.flag, orders.c.i64, orders.c.price as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, orders.c.u64, orders.c.price as never)), "E-TYPE");
  assert.equal(errorCode(() => when(orders.c.flag, orders.c.dec, orders.c.price as never)), "E-TYPE");
});

test("S15, S27 [fixture]: (#613) schemaless col.inRange() infers Date32 for ISO calendar dates and rejects invalid or mixed bounds", () => {
  const errorCode = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      assert.ok(error instanceof ChdfError, `expected ChdfError, got ${String(error)}`);
      return error.code;
    }
    assert.fail("expected ChdfError");
  };
  const dyn = tableRef("db.events");

  // ISO calendar date bounds infer Date32 (matching dt.diff()), covering both Date (1970..2149) and Date32 (1900..2299) ranges
  const dateRange = dyn.filter(dyn.col("d").inRange("2025-01-01", "2025-02-01")).sql();
  assert.match(dateRange.sql, /Date32/);
  assert.deepEqual(dateRange.params.map((p) => p.type), ["Date32", "Date32"]);
  assert.deepEqual(dateRange.params.map((p) => p.value), ["20089", "20120"]);

  const wideRange = dyn.filter(dyn.col("d").inRange("1950-01-01", "1960-01-01")).sql();
  assert.deepEqual(wideRange.params.map((p) => p.type), ["Date32", "Date32"]);
  assert.deepEqual(wideRange.params.map((p) => p.value), ["-7305", "-3653"]);

  // Mixing agoDate() (Date32) with an ISO calendar date string succeeds
  const relDate = dyn.filter(dyn.col("d").inRange(agoDate("7d"), "2025-02-01")).sql({ now: "2025-01-15T00:00:00Z" });
  assert.match(relDate.sql, /Date32/);

  // Zoned timestamps and Date objects still infer DateTime64(9, 'UTC')
  const tsRange = dyn.filter(dyn.col("ts").inRange("2025-01-01T00:00:00Z", new Date("2025-02-01T00:00:00Z"))).sql();
  assert.match(tsRange.sql, /DateTime64\(9, 'UTC'\)/);

  // Invalid calendar dates, naive timestamps, and mixed date + timestamp bounds fail with E-TYPE
  assert.equal(errorCode(() => dyn.col("d").inRange("2025-02-30", "2025-03-01")), "E-TYPE");
  assert.equal(errorCode(() => dyn.col("d").inRange("1899-12-31", "1900-01-02")), "E-TYPE");
  assert.equal(errorCode(() => dyn.col("ts").inRange("2025-01-01T00:00:00", "2025-02-01T00:00:00Z")), "E-TYPE");
  assert.equal(errorCode(() => dyn.col("d").inRange("2025-01-01", "2025-02-01T00:00:00Z")), "E-TYPE");
  assert.equal(errorCode(() => dyn.col("d").inRange("2025-01-01", ago("1h"))), "E-TYPE");
});

test("L5, L8, S15, S23, S27 [fixture]: (decision 0206, #612) DateValue, InstantValue, and DecimalValue round-trip through comparisons, filter maps, inRange, isIn, lit, when, bind, formulas, and sealed params", () => {
  const tbl = tableRef("fin", "ledger_612", {
    id: t.UInt32,
    dept: t.String,
    flag: t.Bool,
    d: t.Date,
    d32: t.Date32,
    ts0: t.DateTime("UTC"),
    ts3: t.DateTime64(3, "UTC"),
    ts6: t.DateTime64(6, "UTC"),
    ts9: t.DateTime64(9, "UTC"),
    amt2: t.Decimal(18, 2),
    amt4: t.Decimal(18, 4),
    amtSmall: t.Decimal(9, 2),
  });

  // Exact value objects (matching Table.col().get() / Table.first() output)
  const dVal = new DateValueImpl(20089); // 2025-01-01
  const dVal2 = new DateValueImpl(20090); // 2025-01-02
  const dPre1970 = new DateValueImpl(-1); // 1969-12-31
  const dTooEarly = new DateValueImpl(-25568); // 1899-12-31
  const ts0Val = new InstantValueImpl(1_735_689_600n, 0, "UTC"); // 2025-01-01T00:00:00Z
  const ts6Val = new InstantValueImpl(1_735_689_600_123456n, 6, "UTC"); // 2025-01-01T00:00:00.123456Z
  const ts9TrailingZero = new InstantValueImpl(1_735_689_600_123000000n, 9, "UTC"); // exact at precision 3
  const ts9SubMicro = new InstantValueImpl(1_735_689_600_123456789n, 9, "UTC"); // non-zero ns
  const tsPre1970 = new InstantValueImpl(-500_000n, 6, "UTC"); // 1969-12-31T23:59:59.500000Z
  const dec4 = new DecimalValueImpl(123400n, 4); // 12.3400
  const dec4Frac = new DecimalValueImpl(123456n, 4); // 12.3456
  const dec2 = new DecimalValueImpl(1234n, 2); // 12.34
  const decNeg = new DecimalValueImpl(-500n, 4); // -0.0500
  const decBig = new DecimalValueImpl(1234567800n, 2); // 12345678.00 (10 digits > Decimal(9,2))

  // Structural readonly objects implementing the contracts also work
  const dStruct = {
    days: 20089,
    epochMs: 20089 * 86_400_000,
    toISOString: () => "2025-01-01",
    toDate: () => new Date(20089 * 86_400_000),
    toJSON: () => "2025-01-01",
  };
  const tsStruct = {
    ticks: 1_735_689_600_123456n,
    precision: 6 as const,
    tz: "UTC",
    epochMs: 1_735_689_600_123,
    toISOString: () => "2025-01-01T00:00:00.123456Z",
    toDate: () => new Date(1_735_689_600_123),
    toJSON: () => "2025-01-01T00:00:00.123456Z",
  };
  const decStruct = {
    unscaled: 123400n,
    scale: 4,
    toString: () => "12.3400",
    toJSON: () => "12.3400",
    toNumber: () => 12.34,
    toFixed: () => "12.3400",
  };

  // Canonical IR & SQL identity against explicit string equivalents
  const fromObjs = tbl.filter((r) => [
    r.d.eq(dVal),
    r.d32.eq(dPre1970),
    r.ts0.eq(ts0Val),
    r.ts6.eq(ts6Val),
    r.ts3.eq(ts9TrailingZero),
    r.ts6.eq(ts0Val), // lossless upscaling precision 0 -> 6
    r.ts3.eq(tsPre1970), // negative pre-1970 lossless downscaling precision 6 -> 3
    r.amt4.eq(dec4Frac),
    r.amt2.eq(dec4), // lossless trailing-zero down-scaling 12.3400 -> Decimal(18, 2)
    r.amt4.eq(dec2), // lossless scale up-scaling 12.34 -> 12.3400
    r.amt4.eq(decNeg),
  ]);
  const fromStrs = tbl.filter((r) => [
    r.d.eq("2025-01-01"),
    r.d32.eq("1969-12-31"),
    r.ts0.eq("2025-01-01T00:00:00Z"),
    r.ts6.eq("2025-01-01T00:00:00.123456Z"),
    r.ts3.eq("2025-01-01T00:00:00.123Z"),
    r.ts6.eq("2025-01-01T00:00:00Z"),
    r.ts3.eq("1969-12-31T23:59:59.500Z"),
    r.amt4.eq("12.3456"),
    r.amt2.eq("12.34"),
    r.amt4.eq("12.34"),
    r.amt4.eq("-0.0500"),
  ]);
  assert.equal(planHash(fromObjs.toIR()), planHash(fromStrs.toIR()));
  assert.deepEqual(fromObjs.sql().params, fromStrs.sql().params);

  // Structural objects match class instances identically
  assert.equal(
    planHash(tbl.filter({ d: dStruct, ts6: tsStruct, amt4: decStruct }).toIR()),
    planHash(tbl.filter({ d: dVal, ts6: ts6Val, amt4: dec4 }).toIR()),
  );

  // Filter map, inRange, isIn, lit, when, bind, formulas, and ANY-column inRange
  assert.equal(
    planHash(tbl.filter((r) => [r.d.inRange(dVal, dVal2), r.ts6.inRange(ts0Val, ts6Val), r.amt4.isIn([dec4, dec4Frac])]).toIR()),
    planHash(tbl.filter((r) => [r.d.inRange("2025-01-01", "2025-01-02"), r.ts6.inRange("2025-01-01T00:00:00Z", "2025-01-01T00:00:00.123456Z"), r.amt4.isIn(["12.34", "12.3456"])]).toIR()),
  );
  assert.equal(
    planHash(tbl.filter(where`d = ${dVal} and ts6 = ${ts6Val} and amt4 = ${dec4Frac} and d in ${[dVal, dVal2]}`).toIR()),
    planHash(tbl.filter(where`d = '2025-01-01' and ts6 = '2025-01-01T00:00:00.123456Z' and amt4 = '12.3456' and d in ('2025-01-01', '2025-01-02')`).toIR()),
  );
  assert.equal(
    planHash(
      tbl
        .assign((r) => ({
          ld: lit(dVal, t.Date),
          lts: lit(ts6Val, t.DateTime64(6, "UTC")),
          lamt: lit(dec4Frac, t.Decimal(18, 4)),
          wd: when([[r.flag, dVal]], dVal2),
          wts: when([[r.flag, ts0Val]], ts6Val),
          wamt: when([[r.flag, dec2]], dec4Frac),
          wmix: when([[r.flag, r.amt4]], dec2),
          lbl: concat(dVal, "|", ts6Val, "|", dec4Frac),
        }))
        .toIR(),
    ),
    planHash(
      tbl
        .assign((r) => ({
          ld: lit("2025-01-01", t.Date),
          lts: lit("2025-01-01T00:00:00.123456Z", t.DateTime64(6, "UTC")),
          lamt: lit("12.3456", t.Decimal(18, 4)),
          wd: when([[r.flag, lit("2025-01-01", t.Date32)]], lit("2025-01-02", t.Date32)),
          wts: when([[r.flag, lit("2025-01-01T00:00:00Z", t.DateTime64(6, "UTC"))]], lit("2025-01-01T00:00:00.123456Z", t.DateTime64(6, "UTC"))),
          wamt: when([[r.flag, lit("12.34", t.Decimal(38, 4))]], lit("12.3456", t.Decimal(38, 4))),
          wmix: when([[r.flag, r.amt4]], "12.34"),
          lbl: concat("2025-01-01", "|", "2025-01-01T00:00:00.123456Z", "|", "12.3456"),
        }))
        .toIR(),
    ),
  );

  // Schemaless ANY column inRange accepts DateValue and InstantValue
  const anyTbl = tableRef("fin", "untyped_612");
  const anyDateRange = anyTbl.filter(anyTbl.col("d").inRange(dVal, dVal2)).sql();
  assert.ok(anyDateRange.params.some((p) => p.type === "Date32" && p.value === "20089"));
  const anyTsRange = anyTbl.filter(anyTbl.col("ts").inRange(ts0Val, ts9SubMicro)).sql();
  assert.ok(anyTsRange.params.some((p) => p.type === "DateTime64(9, 'UTC')" && p.value === "1735689600123456789"));

  // Parameter binding (.bind) and sealed parameter binding (bindSealedParams)
  const parameterized = tbl.filter((r) => [
    r.d.eq(param("d")),
    r.ts6.eq(param("ts6")),
    r.amt4.eq(param("amt4")),
    r.amt2.eq(param("amt2")),
    r.d.isIn(param("ds")),
  ]);
  const boundFromVals = parameterized.bind({ d: dVal, ts6: ts6Val, amt4: dec4Frac, amt2: dec4, ds: [dVal, dVal2] }).sql();
  const boundFromStrs = parameterized.bind({ d: "2025-01-01", ts6: "2025-01-01T00:00:00.123456Z", amt4: "12.3456", amt2: "12.34", ds: ["2025-01-01", "2025-01-02"] }).sql();
  assert.deepEqual(boundFromVals.params, boundFromStrs.params);

  const sealed = seal({ q: parameterized }, { target: "direct" });
  const sealedEntry = sealed.manifest.queries[0]!;
  const sealedCall = bindSealedParams(sealedEntry, { d: dVal, ts6: ts6Val, amt4: dec4Frac, amt2: dec4, ds: [dVal, dVal2] });
  const sealedStrCall = bindSealedParams(sealedEntry, { d: "2025-01-01", ts6: "2025-01-01T00:00:00.123456Z", amt4: "12.3456", amt2: "12.34", ds: ["2025-01-01", "2025-01-02"] });
  assert.deepEqual(sealedCall.params, sealedStrCall.params);

  const errorCode = (run: () => unknown): string => {
    try {
      run();
      return "none";
    } catch (e) {
      assert.ok(e instanceof ChdfError, `Expected ChdfError, got ${String(e)}`);
      return e.code;
    }
  };

  // Strict S15/S23/S27 refusals
  assert.equal(errorCode(() => tbl.filter((r) => r.ts3.eq(ts6Val))), "E-TYPE"); // precision loss 6 -> 3
  assert.equal(errorCode(() => tbl.filter((r) => r.ts0.eq(ts6Val))), "E-TYPE"); // precision loss 6 -> 0
  assert.equal(errorCode(() => tbl.filter((r) => r.ts6.eq(ts9SubMicro))), "E-TYPE"); // precision loss 9 -> 6
  assert.equal(errorCode(() => tbl.filter((r) => r.ts0.eq(tsPre1970))), "E-TYPE"); // precision loss + out of DateTime range
  assert.equal(errorCode(() => tbl.filter((r) => r.d.eq(dPre1970))), "E-TYPE"); // Date range excludes 1969-12-31
  assert.equal(errorCode(() => tbl.filter((r) => r.d32.eq(dTooEarly))), "E-TYPE"); // Date32 range excludes 1899-12-31
  assert.equal(errorCode(() => tbl.filter((r) => r.amt2.eq(dec4Frac))), "E-TYPE"); // scale overflow 4 -> 2
  assert.equal(errorCode(() => tbl.filter((r) => r.amtSmall.eq(decBig))), "E-TYPE"); // precision overflow > 9
  assert.equal(errorCode(() => tbl.filter((r) => r.d.eq(ts0Val as never))), "E-TYPE"); // InstantValue on Date column
  assert.equal(errorCode(() => tbl.filter((r) => r.ts6.eq(dVal as never))), "E-TYPE"); // DateValue on DateTime64 column
  assert.equal(errorCode(() => tbl.filter((r) => r.id.eq(dec2 as never))), "E-TYPE"); // DecimalValue on UInt32 column
  assert.equal(errorCode(() => tbl.filter((r) => r.d.eq({ days: 7 } as never))), "E-TYPE"); // plain object without toISOString
  assert.equal(errorCode(() => tbl.filter((r) => r.d.eq({ days: Number.NaN, toISOString: () => "" } as never))), "E-TYPE");
  assert.equal(errorCode(() => tbl.filter((r) => r.amt4.eq({ unscaled: 1n, scale: 99, toFixed: () => "" } as never))), "E-TYPE");
  assert.equal(errorCode(() => tbl.filter((r) => r.ts6.eq({ ticks: 1n, precision: 10, toISOString: () => "" } as never))), "E-TYPE");
  assert.equal(errorCode(() => bindSealedParams(sealedEntry, { d: dVal, ts6: ts9SubMicro, amt4: dec4Frac, amt2: dec4, ds: [dVal] })), "E-TYPE");
  assert.equal(errorCode(() => bindSealedParams(sealedEntry, { d: dPre1970, ts6: ts6Val, amt4: dec4Frac, amt2: dec4, ds: [dVal] })), "E-TYPE");
  assert.equal(errorCode(() => bindSealedParams(sealedEntry, { d: dVal, ts6: ts6Val, amt4: dec4Frac, amt2: dec4Frac, ds: [dVal] })), "E-TYPE");
});

test("S1, S21 [fixture]: (decision 0206, #612) WindowSpec interpolation in expr and where formulas matches fluent builders across .over(), .cum(), .roll(), shift/lag/lead/diff/pctChange, and ranking functions", () => {
  const errorCode = (run: () => unknown): string => {
    try {
      run();
      return "none";
    } catch (e) {
      assert.ok(e instanceof ChdfError, `Expected ChdfError, got ${String(e)}`);
      return e.code;
    }
  };
  const tbl = tableRef("shop", "sales_612", {
    dept: t.String,
    ts: t.DateTime64(3, "UTC"),
    id: t.UInt32,
    price: t.Float64,
  }).withRoles({ entityKeys: ["dept"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });

  const wPart = window({ by: "dept", orderBy: ["ts", "id"] });
  const wRollRows = window({ by: "dept", rows: 3, orderBy: ["ts", "id"], minPeriods: 1 });
  const wRollTime = window({ by: "dept", window: "1h", on: "ts", closed: "both" });
  const wRollCenter = window({ by: "dept", preceding: 1, following: 1, orderBy: ["ts", "id"] });
  const wDeferred = window({ by: [typedExpr`dept`], orderBy: [desc(typedExpr`ts`), typedExpr`id`] });

  const formulaPlan = tbl
    .assign({
      s_over: typedExpr`sum(price).over(${wPart})`,
      s_over_roll: typedExpr`sum(price).over(${wRollRows})`,
      f_over: typedExpr`first(price).over(${wPart})`,
      rn_over: typedExpr`rowNumber().over(${wPart})`,
      rn_direct: typedExpr`rowNumber(${wPart})`,
      rk_direct: typedExpr`rank(${wPart})`,
      nt_direct: typedExpr`ntile(4, ${wPart})`,
      nv_direct: typedExpr`nthValue(price, 2, ${wPart})`,
      s_cum: typedExpr`sum(price).cum(${wPart})`,
      m_roll_rows: typedExpr`mean(price).roll(${wRollRows})`,
      m_roll_time: typedExpr`mean(price).roll(${wRollTime})`,
      m_roll_center: typedExpr`mean(price).roll(${wRollCenter})`,
      m_roll_pos_spec: typedExpr`mean(price).roll(3, ${wPart})`,
      m_roll_override: typedExpr`mean(price).roll(${wRollRows}, support: 'perLeaf')`,
      sh1: typedExpr`shift(price, 1, ${wPart})`,
      sh_def1: typedExpr`shift(price, ${wPart})`,
      lg2: typedExpr`lag(price, 2, ${wPart})`,
      lg_def1: typedExpr`lag(price, ${wPart})`,
      lg_default: typedExpr`lag(price, 1, ${wPart}, default: 0)`,
      lg_spread: typedExpr`lag(price, 1, ${{ ...wPart, default: 0 }})`,
      ld1: typedExpr`lead(price, 1, ${wPart})`,
      ld_def1: typedExpr`lead(price, ${wPart})`,
      df1: typedExpr`diff(price, 1, ${wPart})`,
      pc1: typedExpr`pctChange(price, 1, ${wPart})`,
      def_spec: typedExpr`rowNumber().over(${wDeferred})`,
    })
    .qualify(where`rowNumber().over(${wPart}) <= 3 and rowNumber(${wPart}) <= 3`);

  const fluentPlan = tbl
    .assign((r) => ({
      s_over: r.price.sum().over(wPart),
      s_over_roll: r.price.sum().over(wRollRows),
      f_over: r.price.first().over(wPart),
      rn_over: rowNumber().over(wPart),
      rn_direct: rowNumber(wPart),
      rk_direct: rank(wPart),
      nt_direct: ntile(4, wPart),
      nv_direct: nthValue(r.price, 2, wPart),
      s_cum: r.price.sum().cum(wPart),
      m_roll_rows: r.price.mean().roll(wRollRows),
      m_roll_time: r.price.mean().roll(wRollTime),
      m_roll_center: r.price.mean().roll(wRollCenter),
      m_roll_pos_spec: r.price.mean().roll({ by: "dept", orderBy: ["ts", "id"], rows: 3 }),
      m_roll_override: r.price.mean().roll({ ...wRollRows, support: "perLeaf" }),
      sh1: r.price.shift(1, wPart),
      sh_def1: r.price.shift(1, wPart),
      lg2: r.price.lag(2, wPart),
      lg_def1: r.price.lag(1, wPart),
      lg_default: r.price.lag(1, { ...wPart, default: 0 }),
      lg_spread: r.price.lag(1, { ...wPart, default: 0 }),
      ld1: r.price.lead(1, wPart),
      ld_def1: r.price.lead(1, wPart),
      df1: r.price.diff(1, wPart),
      pc1: r.price.pctChange(1, wPart),
      def_spec: rowNumber().over(window({ by: [r.dept], orderBy: [desc(r.ts), r.id] })),
    }))
    .qualify((r) => [rowNumber().over(wPart).le(3).and(rowNumber(wPart).le(3))]);

  assert.equal(planHash(formulaPlan.toIR()), planHash(fluentPlan.toIR()));
  assert.equal(formulaPlan.sql().sql, fluentPlan.sql().sql);

  // Inside callback also produces identical IR
  const insideCallback = tbl.assign(() => ({
    s: typedExpr`sum(price).over(${wPart})`,
    lg: typedExpr`lag(price, 1, ${wPart})`,
  }));
  const fluentSmall = tbl.assign((r) => ({ s: r.price.sum().over(wPart), lg: r.price.lag(1, wPart) }));
  assert.equal(planHash(insideCallback.toIR()), planHash(fluentSmall.toIR()));

  // Invalid WindowSpec placements refuse cleanly with E-TYPE
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`sum(price).cum(${wRollRows})` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`sum(price).roll(${wPart})` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`lag(price, 1, ${wRollRows})` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`lead(price, 1, ${wRollRows})` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`shift(price, 1, ${wRollRows})` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`price + ${wPart}` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`sum(price).over(${wPart}, dept)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`sum(price).cum(${wPart}, ts)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`lag(price, 1, ${wPart}, by: dept)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(price).roll(3, ${wRollRows})` })), "E-TYPE");
});

test("L5, L8, S1, S15, S23 [fixture]: (decision 0206, #612) live ClickHouse and toLocal() end-to-end round-trip for Table values and WindowSpec formulas", async () => {
  const engine = getEngine();
  engine.create("issue_612_live");
  try {
    engine.exec(
      "CREATE TABLE issue_612_live.events (id UInt32, dept String, d Date, d32 Date32, ts DateTime64(6, 'UTC'), ts9 DateTime64(9, 'UTC'), amt Decimal(18, 4)) ENGINE = MergeTree ORDER BY (dept, ts, id)",
    );
    engine.exec(
      "INSERT INTO issue_612_live.events VALUES " +
        "(1, 'eng', '2025-01-01', '1969-12-31', '2025-01-01 00:00:00.123456', '2025-01-01 00:00:00.123456789', 12.3400), " +
        "(2, 'eng', '2025-01-02', '2025-01-02', '2025-01-02 01:02:03.654321', '2025-01-02 01:02:03.654321987', 25.5000), " +
        "(3, 'eng', '2025-01-03', '2200-01-01', '2025-01-03 02:03:04.000000', '2025-01-03 02:03:04.000000000', 40.0000), " +
        "(4, 'ops', '2025-01-01', '2025-01-01', '2025-01-01 00:00:00.123456', '2025-01-01 00:00:00.123456789', 100.2500)",
    );

    const ref = tableRef("issue_612_live", "events", {
      id: t.UInt32,
      dept: t.String,
      d: t.Date,
      d32: t.Date32,
      ts: t.DateTime64(6, "UTC"),
      ts9: t.DateTime64(9, "UTC"),
      amt: t.Decimal(18, 4),
    }).withRoles({ entityKeys: ["dept"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: engine.transport() });
    const remote = conn.attach(ref);
    const allRows = await remote.sortBy("id").collect();
    const local = toLocal(allRows);

    // 1. Exact repro from issue #612: collect() via sql`` and typed frame, then round-trip values back into filters, lit(), when(), and bind()
    const rawRow = (await conn.query(sql`SELECT toDate('2025-01-01') AS d, toDateTime64('2025-01-01 00:00:00.123456', 6, 'UTC') AS ts, toDecimal64('12.3400', 4) AS amt`).collect()).first()!;
    const row1 = allRows.first()!;
    const row2 = allRows.toObjects()[1]!;
    const row3 = allRows.toObjects()[2]!;

    const rtEqRemote = await remote
      .filter((r) => r.d.eq(rawRow.d as never).and(r.ts.eq(rawRow.ts as never)).and(r.amt.eq(rawRow.amt as never)))
      .collect();
    const rtEqLocal = local
      .filter((r) => r.d.eq(row1.d).and(r.d32.eq(row1.d32)).and(r.ts.eq(row1.ts)).and(r.ts9.eq(row1.ts9)).and(r.amt.eq(row1.amt)))
      .collect();
    assert.equal(rtEqRemote.numRows, 1);
    assert.equal(rtEqRemote.first()!.id, 1);
    assert.equal(rtEqLocal.numRows, 1);
    assert.equal(rtEqLocal.first()!.id, 1);

    // Filter map, inRange, isIn
    const rtMapRemote = await remote.filter({ d: row1.d, ts: row1.ts, amt: row1.amt }).collect();
    const rtMapLocal = local.filter({ d: row1.d, ts: row1.ts, amt: row1.amt }).collect();
    assert.equal(rtMapRemote.first()!.id, 1);
    assert.equal(rtMapLocal.first()!.id, 1);

    const rtRangeRemote = await remote.filter((r) => [r.d.isIn([row1.d, row2.d]), r.ts.inRange(row1.ts, row3.ts), r.dept.eq("eng")]).sortBy("id").collect();
    const rtRangeLocal = local.filter((r) => [r.d.isIn([row1.d, row2.d]), r.ts.inRange(row1.ts, row3.ts), r.dept.eq("eng")]).sortBy("id").collect();
    assert.deepEqual(rtRangeRemote.col("id").toArray(), [1, 2]);
    assert.deepEqual(rtRangeLocal.col("id").toArray(), [1, 2]);

    // .bind() with DateValue, InstantValue, DecimalValue
    const rtBindRemote = await remote
      .filter((r) => [r.d.eq(param("d")), r.ts.eq(param("ts")), r.amt.eq(param("amt"))])
      .bind({ d: row1.d, ts: row1.ts, amt: row1.amt })
      .collect();
    assert.equal(rtBindRemote.numRows, 1);
    assert.equal(rtBindRemote.first()!.id, 1);

    // lit() and when() with DateValue, InstantValue, DecimalValue
    const rtLitRemote = await remote
      .filter((r) => r.id.eq(1))
      .select((r) => ({
        d: lit(row1.d, t.Date),
        ts: lit(row1.ts, t.DateTime64(6, "UTC")),
        amt: lit(row1.amt, t.Decimal(18, 4)),
        chosen: when([[r.id.eq(1), row1.amt]], row2.amt),
      }))
      .collect();
    const rtLitLocal = local
      .filter((r) => r.id.eq(1))
      .select((r) => ({
        d: lit(row1.d, t.Date),
        ts: lit(row1.ts, t.DateTime64(6, "UTC")),
        amt: lit(row1.amt, t.Decimal(18, 4)),
        chosen: when([[r.id.eq(1), row1.amt]], row2.amt),
      }))
      .collect();
    assert.equal(rtLitRemote.first()!.d.toISOString(), "2025-01-01");
    assert.equal(rtLitRemote.first()!.ts.toISOString(), "2025-01-01T00:00:00.123456Z");
    assert.equal(rtLitRemote.first()!.amt.toString(), "12.3400");
    assert.equal(rtLitRemote.first()!.chosen.toString(), "12.3400");
    assert.equal(rtLitLocal.first()!.d.toISOString(), "2025-01-01");
    assert.equal(rtLitLocal.first()!.ts.toISOString(), "2025-01-01T00:00:00.123456Z");
    assert.equal(rtLitLocal.first()!.amt.toString(), "12.3400");
    assert.equal(rtLitLocal.first()!.chosen.toString(), "12.3400");

    // 2. WindowSpec interpolation in expr`` and where`` on both ClickHouse and toLocal()
    const w = window({ by: "dept", orderBy: ["ts", "id"] });
    const wRoll = window({ by: "dept", rows: 2, orderBy: ["ts", "id"], minPeriods: 1 });
    const runWin = (f: any) =>
      f
        .assign({
          s_over: typedExpr`sum(amt).over(${w})`,
          s_cum: typedExpr`sum(amt).cum(${w})`,
          m_roll: typedExpr`mean(amt).roll(${wRoll})`,
          p_shift: typedExpr`shift(amt, 1, ${w})`,
          p_lag: typedExpr`lag(amt, 1, ${w})`,
          p_lead: typedExpr`lead(amt, 1, ${w})`,
          rn: typedExpr`rowNumber().over(${w})`,
          rn2: typedExpr`rowNumber(${w})`,
        })
        .qualify(where`rowNumber(${w}) <= 2`)
        .sortBy("id");

    const winRemote = await runWin(remote).collect();
    const winLocal = runWin(local).collect();
    assert.equal(winRemote.numRows, 3); // ids 1, 2, 4
    assert.deepEqual(winRemote.col("id").toArray(), [1, 2, 4]);
    assert.deepEqual(winLocal.col("id").toArray(), [1, 2, 4]);
    for (const col of ["s_over", "s_cum", "m_roll", "p_shift", "p_lag", "p_lead", "rn", "rn2"]) {
      const rVals = winRemote.col(col).toArray().map((v: unknown) => (v === null ? null : String(v)));
      const lVals = winLocal.col(col).toArray().map((v: unknown) => (v === null ? null : String(v)));
      assert.deepEqual(lVals, rVals, `WindowSpec formula column ${col} mismatch between toLocal() and ClickHouse`);
    }
    assert.deepEqual(winRemote.col("s_over").toArray().map(String), ["77.8400", "77.8400", "100.2500"]);
    assert.deepEqual(winRemote.col("s_cum").toArray().map(String), ["12.3400", "37.8400", "100.2500"]);
    assert.deepEqual(winRemote.col("p_lag").toArray().map((v: unknown) => (v === null ? null : String(v))), [null, "12.3400", null]);
    assert.deepEqual(winRemote.col("p_lead").toArray().map((v: unknown) => (v === null ? null : String(v))), ["25.5000", "40.0000", null]);
  } finally {
    engine.exec("DROP DATABASE IF EXISTS issue_612_live");
  }
});

test("S15, S23, S26 [fixture]: composite lit(), precision-0 Date comparison, and isIn([param(...)]) produce clear actionable errors (#623)", () => {
  const tbl = tableRef("m", "events", {
    id: t.UInt64,
    sym: t.String,
    ts: t.DateTime("UTC"),
  });

  // Item 2: unsupported/mismatched composite literals fail naming lit() and composite type, not tableRef(...)
  for (const [label, run, expectedType] of [
    ["JSON", () => lit({ a: 1 } as never, t.JSON), /lit\(\) has composite type JSON/],
    ["Map(String, JSON)", () => lit({ a: 1 } as never, t.Map(t.String, t.JSON)), /lit\(\) has composite type Map\(String, JSON\)/],
    ["Tuple wrong arity", () => lit([1] as never, t.Tuple(t.Int64, t.String)), /lit\(\) is Tuple\(Int64, String\)/],
    ["Map non-plain value", () => lit(42 as never, t.Map(t.String, t.Int64)), /lit\(\) is Map\(String, Int64\)/],
  ] as const) {
    assert.throws(
      run,
      (err) => {
        assert.ok(err instanceof ChdfError, label);
        assert.equal(err.code, "E-TYPE", label);
        assert.match(err.message, expectedType, label);
        assert.doesNotMatch(err.message, /tableRef/, label);
        return true;
      },
      label,
    );
  }

  // Item 6: r.ts.ge(new Date()) with ms against DateTime('UTC') carries now()/ISO/truncation suggestion
  assert.throws(
    () => tbl.filter((r) => r.ts.ge(new Date("2025-01-01T00:00:00.250Z"))),
    (err) => {
      assert.ok(err instanceof ChdfError);
      assert.equal(err.code, "E-TYPE");
      assert.match(err.message, /has more precision than DateTime\('UTC'\)/);
      assert.match(err.suggestion, /now\(\)/);
      assert.match(err.suggestion, /2025-01-01T00:00:00Z/);
      assert.match(err.suggestion, /truncate milliseconds/);
      return true;
    },
  );

  // Item 7: Placeholder or typed param inside isIn([...]) / notIn([...]) throws E-PARAM with .isIn(param("xs")) suggestion
  for (const [label, run] of [
    ["untyped required param in isIn array", () => tbl.filter((r) => r.sym.isIn([param("a")] as never))],
    ["untyped optional param in isIn array", () => tbl.filter((r) => r.sym.isIn([param.optional("a")] as never))],
    ["mixed literal and param in isIn array", () => tbl.filter((r) => r.sym.isIn(["AAPL", param("a")] as never))],
    ["typed param in isIn array", () => tbl.filter((r) => r.sym.isIn([param("a", t.String)] as never))],
    ["param in notIn array", () => tbl.filter((r) => r.id.notIn([param("a")] as never))],
  ] as const) {
    assert.throws(
      run,
      (err) => {
        assert.ok(err instanceof ChdfError, label);
        assert.equal(err.code, "E-PARAM", label);
        assert.equal(err.suggestion, 'Pass a single array parameter directly: .isIn(param("xs")).', label);
        return true;
      },
      label,
    );
  }
});

test("§5.4, S1, S3, S11, S14, S15, S23, S25 [fixture]: (decision 0211, #619) standalone unbound/role deferral, Wave 3/4 formula helpers, and untyped param() E-PARAM match fluent builders", () => {
  const errorCode = (fn: () => unknown): string => {
    try {
      fn();
      return "ok";
    } catch (e) {
      assert.ok(e instanceof ChdfError, String(e));
      return e.code;
    }
  };
  const ev = tableRef("analytics", "events", {
    id: t.UInt32,
    dept: t.String,
    ts: t.DateTime64(3, "UTC"),
    d: t.Date32,
    seq_i: t.Int64,
    price: t.Float64,
    qty: t.Int64,
    fee: t.Nullable(t.Float64),
    ev_type: t.String,
    raw_dt: t.String,
    flag: t.Bool,
    step1: t.Bool,
    step2: t.Bool,
    tags: t.Array(t.Nullable(t.String)),
  }).withRoles({ entityKeys: ["dept"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });

  // 1. Standalone (callback-free) role-dependent & unknown-type formulas construct cleanly and bind to frame roles/types
  const standaloneLast = typedExpr`last(price)`;
  const standaloneFirst = typedExpr`first(price)`;
  const standaloneShift = typedExpr`shift(qty, 1)`;
  const standaloneLag = typedExpr`lag(qty, 1)`;
  const standaloneLead = typedExpr`lead(qty, 1)`;
  const standaloneDiff = typedExpr`diff(qty)`;
  const standalonePct = typedExpr`pctChange(price)`;
  const standaloneRollTime = typedExpr`mean(qty).roll(window: '1h')`;
  const standaloneWfRole = typedExpr`windowFunnel('1h', ev_type = 'view', ev_type = 'buy')`;
  const standaloneWfBool = typedExpr`windowFunnel('1h', step1, step2)`;
  const standaloneWfWhere = typedExpr`windowFunnel('1h', step1, step2).where(flag)`;
  const standaloneWiden = typedExpr`widen(qty)`;
  const standaloneIf = typedExpr`if(flag, qty, 0)`;
  const standaloneWhen = typedExpr`when(flag, qty, 0)`;
  const standaloneArrNull = typedExpr`arr.contains(tags, null)`;
  const standaloneArrIdxNull = typedExpr`arr.indexOf(tags, null)`;

  const boundAgg = ev.groupBy("dept").agg({
    lp: standaloneLast,
    fp: standaloneFirst,
    wf1: standaloneWfRole,
    wf2: standaloneWfBool,
    wfw: standaloneWfWhere,
    sw: typedExpr`sum(widen(qty))`,
  });
  const fluentAggRoles = ev.groupBy("dept").agg((r) => ({
    lp: r.price.last(),
    fp: r.price.first(),
    wf1: windowFunnel({ window: "1h", conditions: [r.ev_type.eq("view"), r.ev_type.eq("buy")] }),
    wf2: windowFunnel({ window: "1h", conditions: [r.step1, r.step2] }),
    wfw: windowFunnel({ window: "1h", conditions: [r.step1, r.step2] }).where(r.flag),
    sw: r.qty.widen().sum(),
  }));
  assert.equal(planHash(boundAgg.toIR()), planHash(fluentAggRoles.toIR()));

  const boundAssign = ev.assign({
    sh: standaloneShift,
    lg: standaloneLag,
    ld: standaloneLead,
    df: standaloneDiff,
    pc: standalonePct,
    rt: standaloneRollTime,
    wd: standaloneWiden,
    cond_if: standaloneIf,
    cond_when: standaloneWhen,
    has_null: standaloneArrNull,
    idx_null: standaloneArrIdxNull,
  });
  const fluentAssignRoles = ev.assign((r) => ({
    sh: r.qty.shift(1),
    lg: r.qty.lag(1),
    ld: r.qty.lead(1),
    df: r.qty.diff(1),
    pc: r.price.pctChange(1),
    rt: r.qty.mean().roll({ window: "1h" }),
    wd: r.qty.widen(),
    cond_if: when([[r.flag, r.qty]], 0),
    cond_when: when([[r.flag, r.qty]], 0),
    has_null: r.tags.arr.contains(lit(null, t.Nullable(t.String))),
    idx_null: r.tags.arr.indexOf(lit(null, t.Nullable(t.String))),
  }));
  assert.equal(planHash(boundAssign.toIR()), planHash(fluentAssignRoles.toIR()));

  // Schemaless frame with declared roles also resolves standalone role-dependent formulas cleanly (no crash on empty this.c)
  const schemalessRoles: any = tableRef("analytics", "events").withRoles({ entityKeys: ["dept"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });
  assert.doesNotThrow(() => schemalessRoles.groupBy("dept").agg({ lp: standaloneLast, wf: typedExpr`windowFunnel('1h', [step1, step2])` }).toIR());
  assert.doesNotThrow(() => schemalessRoles.assign({ sh: standaloneShift, rt: standaloneRollTime }).toIR());
  // Schemaless frame still rejects S23 unknown-type operations cleanly
  assert.equal(errorCode(() => schemalessRoles.assign({ w: standaloneWiden })), "E-TYPE");
  assert.equal(errorCode(() => schemalessRoles.assign({ c: standaloneIf })), "E-TYPE");

  // Binding standalone role-dependent formulas to a frame without eventTime surfaces standardized E-ROLE (#623) or E-ORDER
  const evNoRoles = tableRef("analytics", "events_noroles", {
    dept: t.String,
    price: t.Float64,
    qty: t.Int64,
    step1: t.Bool,
    step2: t.Bool,
  });
  assert.equal(errorCode(() => evNoRoles.groupBy("dept").agg({ wf: standaloneWfBool })), "E-ROLE");
  assert.equal(errorCode(() => evNoRoles.assign({ rt: standaloneRollTime })), "E-ROLE");
  assert.equal(errorCode(() => evNoRoles.groupBy("dept").agg({ lp: standaloneLast }).sql()), "E-ORDER");
  assert.equal(errorCode(() => evNoRoles.groupBy("dept").agg({ fp: standaloneFirst }).sql()), "E-ORDER");
  assert.equal(errorCode(() => evNoRoles.assign({ sh: standaloneShift }).sql()), "E-ORDER");

  // Genuine syntax errors, unknown names, reductions in where, and invalid literal options still fail eagerly!
  assert.equal(errorCode(() => typedExpr`price * `), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`bogusFn(price)`), "E-NAME");
  assert.equal(errorCode(() => where`quantiles(price, 0.5)`), "E-COMBO");
  assert.equal(errorCode(() => where`topK(ev_type, 3)`), "E-COMBO");
  assert.equal(errorCode(() => where`windowFunnel('1h', step1, step2) >= 2`), "E-COMBO");
  assert.equal(errorCode(() => typedExpr`quantile(price, 2)`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`quantiles(price, [2])`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`topK(ev_type, 0)`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`windowFunnel('bad', step1)`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`windowFunnel('1h', step1, mode: 'bogus')`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`dt.parse(raw_dt, type: 'NotAType')`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`price = null`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`if(flag, 1, 'bad')`), "E-TYPE");
  assert.equal(errorCode(() => typedExpr`shift(price, 1.5)`), "E-TYPE");

  // 2. Wave 3/4 reductions, helpers, two-sided .roll, positional default, and dt.parse options match fluent IR identically
  const wPart = window({ by: "dept", orderBy: ["ts", "id"] });
  const formulaAgg = ev.groupBy("dept").agg({
    q_var: typedExpr`quantiles(price, 0.5, 0.95)`,
    q_list: typedExpr`quantiles(price, [0.5, 0.95])`,
    q_appx: typedExpr`quantiles(price, [0.5, 0.95], approx: true)`,
    q_named: typedExpr`quantiles(price, levels: [0.5, 0.95], approx: true)`,
    q_interp: typedExpr`quantiles(price, ${[0.5, 0.95]})`,
    q_comb: typedExpr`quantiles(price, [0.5, 0.9]).where(flag).distinct()`,
    tk: typedExpr`topK(ev_type, 3)`,
    tk_lf_named: typedExpr`topK(ev_type, 3, loadFactor: 5)`,
    tk_lf_pos: typedExpr`topK(ev_type, 3, 5)`,
    tk_lf_obj: typedExpr`topK(ev_type, 3, ${{ loadFactor: 5 }})`,
    tk_where: typedExpr`topK(ev_type, 3).where(flag)`,
    wf_ts_pos: typedExpr`windowFunnel('1h', ts, ev_type = 'view', ev_type = 'buy')`,
    wf_ts_bool: typedExpr`windowFunnel('1h', ts, step1, step2)`,
    wf_int_ts: typedExpr`windowFunnel(3600, seq_i, step1, step2)`,
    wf_on_mode: typedExpr`windowFunnel('1h', ev_type = 'view', ev_type = 'buy', on: ts, mode: 'strict_order')`,
    wf_named: typedExpr`windowFunnel(window: '1h', conditions: [ev_type = 'view', ev_type = 'buy'], mode: 'strict_increase')`,
    wf_list_role: typedExpr`windowFunnel('1h', [step1, step2])`,
    wf_ts_list: typedExpr`windowFunnel('1h', ts, [step1, step2])`,
    wf_obj: typedExpr`windowFunnel(${{ window: "1h", on: "ts", conditions: [ev.c.step1, ev.c.step2], mode: "strict_once" }})`,
  });
  const fluentAgg = ev.groupBy("dept").agg((r) => ({
    q_var: r.price.quantiles([0.5, 0.95]),
    q_list: r.price.quantiles([0.5, 0.95]),
    q_appx: r.price.quantiles([0.5, 0.95], { approx: true }),
    q_named: r.price.quantiles([0.5, 0.95], { approx: true }),
    q_interp: r.price.quantiles([0.5, 0.95]),
    q_comb: r.price.quantiles([0.5, 0.9]).where(r.flag).distinct(),
    tk: r.ev_type.topK(3),
    tk_lf_named: r.ev_type.topK(3, { loadFactor: 5 }),
    tk_lf_pos: r.ev_type.topK(3, { loadFactor: 5 }),
    tk_lf_obj: r.ev_type.topK(3, { loadFactor: 5 }),
    tk_where: r.ev_type.topK(3).where(r.flag),
    wf_ts_pos: windowFunnel("1h", r.ts, r.ev_type.eq("view"), r.ev_type.eq("buy")),
    wf_ts_bool: windowFunnel("1h", r.ts, r.step1, r.step2),
    wf_int_ts: windowFunnel(3600, r.seq_i, r.step1, r.step2),
    wf_on_mode: windowFunnel({ window: "1h", on: r.ts, conditions: [r.ev_type.eq("view"), r.ev_type.eq("buy")], mode: "strict_order" }),
    wf_named: windowFunnel({ window: "1h", conditions: [r.ev_type.eq("view"), r.ev_type.eq("buy")], mode: "strict_increase" }),
    wf_list_role: windowFunnel({ window: "1h", conditions: [r.step1, r.step2] }),
    wf_ts_list: windowFunnel("1h", r.ts, r.step1, r.step2),
    wf_obj: windowFunnel({ window: "1h", on: "ts", conditions: [r.step1, r.step2], mode: "strict_once" }),
  }));
  assert.equal(planHash(formulaAgg.toIR()), planHash(fluentAgg.toIR()));

  const pFee = param("pFee");
  const pFrom = param.optional("from");
  const pTo = param.optional("to");
  const wByDept = window({ by: "dept" });
  const formulaRow = ev
    .assign({
      eq_fn: typedExpr`eqNullSafe(fee, price)`,
      eq_op: typedExpr`fee <=> price`,
      eq_null_r: typedExpr`eqNullSafe(fee, null)`,
      eq_null_l: typedExpr`eqNullSafe(null, fee)`,
      eq_op_null_r: typedExpr`fee <=> null`,
      eq_op_null_l: typedExpr`null <=> fee`,
      eq_lit_r: typedExpr`eqNullSafe(fee, 0.5)`,
      eq_lit_l: typedExpr`eqNullSafe(0.5, fee)`,
      eq_p_r: typedExpr`fee <=> ${pFee}`,
      eq_p_l: typedExpr`${pFee} <=> fee`,
      eq_fn_p_l: typedExpr`eqNullSafe(${pFee}, fee)`,
      in_r_ts: typedExpr`inRange(ts, '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z')`,
      in_r_d: typedExpr`inRange(d, '2025-01-01', '2025-02-01')`,
      in_r_rel: typedExpr`inRange(ts, ago('24h'), now())`,
      widened: typedExpr`widen(qty) + widen(seq_i)`,
      roll_rows_2s: typedExpr`mean(price).roll(2, 2)`,
      roll_rows_2s_ord: typedExpr`mean(price).roll(2, 2, ts, id)`,
      roll_rows_2s_named: typedExpr`mean(price).roll(2, 2, by: dept, orderBy: [ts, id], minPeriods: 1)`,
      roll_rows_fwd: typedExpr`mean(price).roll(0, 2, ts, id)`,
      roll_rows_2s_spec: typedExpr`mean(price).roll(2, 2, ${wPart})`,
      roll_time_2s: typedExpr`mean(price).roll('1h', '30m')`,
      roll_time_2s_on: typedExpr`mean(price).roll('1h', '30m', ts)`,
      roll_time_2s_named: typedExpr`mean(price).roll('1h', '30m', by: dept, on: ts, closed: 'both', minPeriods: 1)`,
      roll_time_fwd: typedExpr`mean(price).roll('0s', '1h', ts)`,
      roll_time_2s_spec: typedExpr`mean(price).roll('1h', '30m', ${wByDept}, on: ts)`,
      sh_pos: typedExpr`shift(price, 1, 0)`,
      sh_pos_opts: typedExpr`shift(price, 1, 0, by: dept, orderBy: [ts, id])`,
      sh_pos_spec: typedExpr`shift(price, 1, 0, ${wPart})`,
      sh_spec_named: typedExpr`shift(price, 1, ${wPart}, default: 0)`,
      lg_pos: typedExpr`lag(price, 1, 0)`,
      lg_pos_spec: typedExpr`lag(price, 1, 0, ${wPart})`,
      ld_pos: typedExpr`lead(price, 1, 0)`,
      ld_pos_spec: typedExpr`lead(price, 1, 0, ${wPart})`,
      dp_bare: typedExpr`dt.parse(raw_dt)`,
      dp_tz_pos: typedExpr`dt.parse(raw_dt, 'UTC')`,
      dp_tz_fmt_pos: typedExpr`dt.parse(raw_dt, 'UTC', '%Y-%m-%d %H:%M:%S')`,
      dp_type_str: typedExpr`dt.parse(raw_dt, type: 'Date32')`,
      dp_type_spec: typedExpr`dt.parse(raw_dt, type: ${t.Date32})`,
      dp_type_pos: typedExpr`dt.parse(raw_dt, ${t.Date32})`,
      dp_all_named: typedExpr`dt.parse(raw_dt, type: 'DateTime64(3, ''UTC'')', tz: 'UTC', format: '%Y-%m-%d %H:%M:%S')`,
      dp_obj: typedExpr`dt.parse(raw_dt, ${{ type: t.Date32, format: "%Y-%m-%d" }})`,
      dp_obj_str: typedExpr`dt.parse(raw_dt, ${{ type: "Date32", format: "%Y-%m-%d" }})`,
      dp_obj_ts: typedExpr`dt.parse(raw_dt, ${{ type: t.DateTime64(3, "UTC"), tz: "UTC", format: "%Y-%m-%d %H:%M:%S" }})`,
      q_over: typedExpr`quantiles(price, [0.5]).over(dept)`,
      tk_over: typedExpr`topK(ev_type, 2).over(dept)`,
      wf_over_spec: typedExpr`windowFunnel('1h', step1, step2).over(${wPart})`,
    })
    .qualify(where`inRange(ts, ${pFrom}, ${pTo}) and windowFunnel('1h', step1, step2).over(dept) >= 1`);

  const fluentRow = ev
    .assign((r) => ({
      eq_fn: r.fee.eqNullSafe(r.price),
      eq_op: r.fee.eqNullSafe(r.price),
      eq_null_r: r.fee.eqNullSafe(null),
      eq_null_l: r.fee.eqNullSafe(null),
      eq_op_null_r: r.fee.eqNullSafe(null),
      eq_op_null_l: r.fee.eqNullSafe(null),
      eq_lit_r: r.fee.eqNullSafe(0.5),
      eq_lit_l: lit(0.5, t.Float64).eqNullSafe(r.fee),
      eq_p_r: r.fee.eqNullSafe(pFee),
      eq_p_l: r.fee.eqNullSafe(pFee),
      eq_fn_p_l: r.fee.eqNullSafe(pFee),
      in_r_ts: r.ts.inRange("2025-01-01T00:00:00Z", "2025-01-02T00:00:00Z"),
      in_r_d: r.d.inRange("2025-01-01", "2025-02-01"),
      in_r_rel: r.ts.inRange(ago("24h"), now()),
      widened: r.qty.widen().add(r.seq_i.widen()),
      roll_rows_2s: r.price.mean().roll({ preceding: 2, following: 2 }),
      roll_rows_2s_ord: r.price.mean().roll({ preceding: 2, following: 2, orderBy: [r.ts, r.id] }),
      roll_rows_2s_named: r.price.mean().roll({ preceding: 2, following: 2, by: r.dept, orderBy: [r.ts, r.id], minPeriods: 1 }),
      roll_rows_fwd: r.price.mean().roll({ preceding: 0, following: 2, orderBy: [r.ts, r.id] }),
      roll_rows_2s_spec: r.price.mean().roll({ by: "dept", orderBy: ["ts", "id"], preceding: 2, following: 2 }),
      roll_time_2s: r.price.mean().roll({ preceding: "1h", following: "30m" }),
      roll_time_2s_on: r.price.mean().roll({ preceding: "1h", following: "30m", on: r.ts }),
      roll_time_2s_named: r.price.mean().roll({ preceding: "1h", following: "30m", by: r.dept, on: r.ts, closed: "both", minPeriods: 1 }),
      roll_time_fwd: r.price.mean().roll({ preceding: "0s", following: "1h", on: r.ts }),
      roll_time_2s_spec: r.price.mean().roll({ by: "dept", preceding: "1h", following: "30m", on: r.ts }),
      sh_pos: r.price.shift(1, { default: 0 }),
      sh_pos_opts: r.price.shift(1, { by: r.dept, orderBy: [r.ts, r.id], default: 0 }),
      sh_pos_spec: r.price.shift(1, { ...wPart, default: 0 }),
      sh_spec_named: r.price.shift(1, { ...wPart, default: 0 }),
      lg_pos: r.price.lag(1, { default: 0 }),
      lg_pos_spec: r.price.lag(1, { ...wPart, default: 0 }),
      ld_pos: r.price.lead(1, { default: 0 }),
      ld_pos_spec: r.price.lead(1, { ...wPart, default: 0 }),
      dp_bare: r.raw_dt.dt.parse(),
      dp_tz_pos: r.raw_dt.dt.parse({ tz: "UTC" }),
      dp_tz_fmt_pos: r.raw_dt.dt.parse({ tz: "UTC", format: "%Y-%m-%d %H:%M:%S" }),
      dp_type_str: r.raw_dt.dt.parse({ type: t.Date32 }),
      dp_type_spec: r.raw_dt.dt.parse({ type: t.Date32 }),
      dp_type_pos: r.raw_dt.dt.parse({ type: t.Date32 }),
      dp_all_named: r.raw_dt.dt.parse({ type: t.DateTime64(3, "UTC"), tz: "UTC", format: "%Y-%m-%d %H:%M:%S" }),
      dp_obj: r.raw_dt.dt.parse({ type: t.Date32, format: "%Y-%m-%d" }),
      dp_obj_str: r.raw_dt.dt.parse({ type: t.Date32, format: "%Y-%m-%d" }),
      dp_obj_ts: r.raw_dt.dt.parse({ type: t.DateTime64(3, "UTC"), tz: "UTC", format: "%Y-%m-%d %H:%M:%S" }),
      q_over: r.price.quantiles([0.5]).over({ by: r.dept }),
      tk_over: r.ev_type.topK(2).over({ by: r.dept }),
      wf_over_spec: windowFunnel({ window: "1h", conditions: [r.step1, r.step2] }).over(wPart),
    }))
    .qualify((r) => r.ts.inRange(pFrom, pTo).and(windowFunnel({ window: "1h", conditions: [r.step1, r.step2] }).over({ by: r.dept }).ge(1)));

  assert.equal(planHash(formulaRow.toIR()), planHash(fluentRow.toIR()));
  assert.equal(errorCode(() => ev.assign({ bad: typedExpr`mean(price).roll('1h', '30m', ${wPart})` })), "E-TYPE");

  // 3. Interpolated untyped param() outside comparisons throws E-PARAM (never E-TYPE), both standalone and inside callbacks
  const k = param("k");
  const paramBadCases: [string, () => unknown][] = [
    ["standalone k + qty", () => typedExpr`${k} + qty`],
    ["standalone qty + k", () => typedExpr`qty + ${k}`],
    ["callback k + qty", () => ev.assign(() => ({ v: typedExpr`${k} + qty` }))],
    ["callback qty + k", () => ev.assign(() => ({ v: typedExpr`qty + ${k}` }))],
    ["callback k - qty", () => ev.assign(() => ({ v: typedExpr`${k} - qty` }))],
    ["callback k * qty", () => ev.assign(() => ({ v: typedExpr`${k} * qty` }))],
    ["callback k / qty", () => ev.assign(() => ({ v: typedExpr`${k} / qty` }))],
    ["callback k % qty", () => ev.assign(() => ({ v: typedExpr`${k} % qty` }))],
    ["callback k ^ qty", () => ev.assign(() => ({ v: typedExpr`${k} ^ qty` }))],
    ["callback floordiv(k, qty)", () => ev.assign(() => ({ v: typedExpr`floordiv(${k}, qty)` }))],
    ["callback divOrNull(k, qty)", () => ev.assign(() => ({ v: typedExpr`divOrNull(${k}, qty)` }))],
    ["callback divOrZero(k, qty)", () => ev.assign(() => ({ v: typedExpr`divOrZero(${k}, qty)` }))],
    ["callback k and flag", () => ev.assign(() => ({ v: typedExpr`${k} and flag` }))],
    ["callback flag and k", () => ev.assign(() => ({ v: typedExpr`flag and ${k}` }))],
    ["callback k or flag", () => ev.assign(() => ({ v: typedExpr`${k} or flag` }))],
    ["callback flag or k", () => ev.assign(() => ({ v: typedExpr`flag or ${k}` }))],
    ["standalone k ?? 1", () => typedExpr`${k} ?? 1`],
    ["standalone coalesce(k, 1)", () => typedExpr`coalesce(${k}, 1)`],
  ];
  for (const [label, fn] of paramBadCases) {
    assert.throws(
      fn,
      (e: unknown) => e instanceof ChdfError && e.code === "E-PARAM" && /param\(name, type\)/.test(e.message),
      `expected E-PARAM with param(name, type) suggestion for ${label}`,
    );
  }
  // Comparisons, null-safe equality, inRange, fillNull, ??, and shift/lag/lead default keep S25 inference working smoothly (decisions 0211, 0219)
  assert.doesNotThrow(() => ev.filter(where`price > ${param("min")} and ${param("max")} >= price and fee <=> ${param("f")} and inRange(ts, ${param("a")}, ${param("b")})`).sql());
  assert.doesNotThrow(() => ev.assign({ f1: typedExpr`${param("fb")} ?? fee`, f2: typedExpr`fillNull(fee, ${param("fb2")})`, f3: typedExpr`shift(qty, 1, ${param("fb3")})` }).sql());
});

test("L8, L9, S1, S3, S11, S14, S15, S23, S25 [fixture]: (decision 0211, #619) live ClickHouse and toLocal() end-to-end execution of formula parity helpers and role-deferred formulas", async () => {
  const engine = getEngine();
  engine.create("issue_619_live");
  try {
    engine.exec(
      "CREATE TABLE issue_619_live.events (id UInt32, grp String, ts DateTime64(3, 'UTC'), price Float64, qty Int64, fee Nullable(Float64), ev String, raw_dt String, active Bool) ENGINE = MergeTree ORDER BY (grp, ts, id)",
    );
    engine.exec(
      "INSERT INTO issue_619_live.events VALUES " +
        "(1, 'a', '2025-01-01 00:00:00.000', 10.0, 100, NULL, 'view', '2025-01-01', 1), " +
        "(2, 'a', '2025-01-01 00:20:00.000', 20.0, 200, 1.5, 'cart', '2025-01-02', 1), " +
        "(3, 'a', '2025-01-01 00:40:00.000', 30.0, 300, 1.5, 'buy',  '2025-01-03', 1), " +
        "(4, 'a', '2025-01-01 02:00:00.000', 40.0, 400, NULL, 'view', 'bad-date',   0), " +
        "(5, 'b', '2025-01-01 00:00:00.000', 50.0, 500, 2.5, 'view', '2025-01-05', 1), " +
        "(6, 'b', '2025-01-01 00:10:00.000', 60.0, 600, 2.5, 'cart', '2025-01-06', 1)",
    );

    const ref = tableRef("issue_619_live", "events", {
      id: t.UInt32,
      grp: t.String,
      ts: t.DateTime64(3, "UTC"),
      price: t.Float64,
      qty: t.Int64,
      fee: t.Nullable(t.Float64),
      ev: t.String,
      raw_dt: t.String,
      active: t.Bool,
    }).withRoles({ entityKeys: ["grp"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: engine.transport() });
    const remote = conn.attach(ref);
    const local = toLocal(await remote.sortBy("id").collect());

    // 1. Standalone role-deferred aggregate + Wave 3/4 reductions (`quantiles`, `topK`, `windowFunnel`, `widen`)
    const aggRemote = await remote
      .groupBy("grp")
      .agg({
        last_px: typedExpr`last(price)`,
        first_px: typedExpr`first(price)`,
        qs: typedExpr`quantiles(price, [0.5, 0.9])`,
        qs_var: typedExpr`quantiles(price, 0.25, 0.75)`,
        tk: typedExpr`topK(ev, 2)`,
        wf_role: typedExpr`windowFunnel('1h', ev = 'view', ev = 'cart', ev = 'buy')`,
        wf_strict: typedExpr`windowFunnel('1h', ts, ev = 'view', ev = 'cart', ev = 'buy', mode: 'strict_order')`,
        sum_wide: typedExpr`sum(widen(qty))`,
      })
      .sortBy("grp")
      .collect();
    const aggLocal = local
      .groupBy("grp")
      .agg({
        last_px: typedExpr`last(price, ts, id)`,
        first_px: typedExpr`first(price, ts, id)`,
        qs: typedExpr`quantiles(price, [0.5, 0.9])`,
        qs_var: typedExpr`quantiles(price, 0.25, 0.75)`,
        tk: typedExpr`topK(ev, 2)`,
        wf_role: typedExpr`windowFunnel('1h', ts, ev = 'view', ev = 'cart', ev = 'buy')`,
        wf_strict: typedExpr`windowFunnel('1h', ts, ev = 'view', ev = 'cart', ev = 'buy', mode: 'strict_order')`,
        sum_wide: typedExpr`sum(widen(qty))`,
      })
      .sortBy("grp")
      .collect();

    assert.deepEqual(aggRemote.col("last_px").toArray(), [40, 60]);
    assert.deepEqual(aggRemote.col("first_px").toArray(), [10, 50]);
    assert.deepEqual(aggRemote.col("wf_role").toArray(), [3, 2]);
    assert.deepEqual(aggRemote.col("wf_strict").toArray(), [3, 2]);
    assert.deepEqual(aggRemote.col("sum_wide").toArray(), [1000n, 1100n]);
    assert.deepEqual(aggLocal.col("last_px").toArray(), aggRemote.col("last_px").toArray());
    assert.deepEqual(aggLocal.col("wf_role").toArray(), aggRemote.col("wf_role").toArray());
    assert.deepEqual(aggLocal.col("wf_strict").toArray(), aggRemote.col("wf_strict").toArray());
    assert.deepEqual(aggLocal.col("sum_wide").toArray(), aggRemote.col("sum_wide").toArray());
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(aggLocal.col("qs").toArray()[i], aggRemote.col("qs").toArray()[i]);
      assert.deepEqual(aggLocal.col("qs_var").toArray()[i], aggRemote.col("qs_var").toArray()[i]);
      assert.equal((aggRemote.col("tk").toArray()[i] as string[]).length, 2);
    }

    // 2. Row/window parity: standalone role-deferred shift/roll, two-sided .roll(preceding, following), positional default, eqNullSafe/<=>, inRange, widen, dt.parse(type:, format:)
    const wGrp = window({ by: "grp", orderBy: ["ts", "id"] });
    const rowRemote = await remote
      .filter(where`inRange(ts, '2025-01-01T00:00:00Z', '2025-01-01T03:00:00Z')`)
      .assign({
        prev_role: typedExpr`shift(qty, 1)`,
        prev_def: typedExpr`shift(price, 1, -1, ${wGrp})`,
        lag_def: typedExpr`lag(price, 1, -1, ${wGrp})`,
        lead_def: typedExpr`lead(price, 1, 999, ${wGrp})`,
        roll_role_1h: typedExpr`mean(price).roll(window: '1h')`,
        roll_center_rows: typedExpr`mean(price).roll(1, 1, ${wGrp})`,
        roll_center_time: typedExpr`mean(price).roll('30m', '30m', by: grp, on: ts)`,
        eq_null_col: typedExpr`eqNullSafe(fee, lag(fee, 1, ${wGrp}))`,
        eq_null_op: typedExpr`fee <=> null`,
        parsed_d32: typedExpr`dt.parse(raw_dt, type: 'Date32', format: '%Y-%m-%d')`,
        if_def: typedExpr`if(active, qty, 0)`,
        wide_qty: typedExpr`widen(qty)`,
      })
      .sortBy("id")
      .collect();

    const rowLocal = local
      .filter(where`inRange(ts, '2025-01-01T00:00:00Z', '2025-01-01T03:00:00Z')`)
      .assign({
        prev_role: typedExpr`shift(qty, 1, ${wGrp})`,
        prev_def: typedExpr`shift(price, 1, -1, ${wGrp})`,
        lag_def: typedExpr`lag(price, 1, -1, ${wGrp})`,
        lead_def: typedExpr`lead(price, 1, 999, ${wGrp})`,
        roll_role_1h: typedExpr`mean(price).roll(window: '1h', by: grp, on: ts)`,
        roll_center_rows: typedExpr`mean(price).roll(1, 1, ${wGrp})`,
        roll_center_time: typedExpr`mean(price).roll('30m', '30m', by: grp, on: ts)`,
        eq_null_col: typedExpr`eqNullSafe(fee, lag(fee, 1, ${wGrp}))`,
        eq_null_op: typedExpr`fee <=> null`,
        parsed_d32: typedExpr`dt.parse(raw_dt, type: 'Date32', format: '%Y-%m-%d')`,
        if_def: typedExpr`if(active, qty, 0)`,
        wide_qty: typedExpr`widen(qty)`,
      })
      .sortBy("id")
      .collect();

    assert.deepEqual(rowRemote.col("prev_role").toArray(), [null, 100n, 200n, 300n, null, 500n]);
    assert.deepEqual(rowRemote.col("prev_def").toArray(), [-1, 10, 20, 30, -1, 50]);
    assert.deepEqual(rowRemote.col("lag_def").toArray(), [-1, 10, 20, 30, -1, 50]);
    assert.deepEqual(rowRemote.col("lead_def").toArray(), [20, 30, 40, 999, 60, 999]);
    assert.deepEqual(rowRemote.col("roll_role_1h").toArray(), [10, 15, 20, 40, 50, 55]);
    assert.deepEqual(rowRemote.col("roll_center_rows").toArray(), [15, 20, 30, 35, 55, 55]);
    assert.deepEqual(rowRemote.col("roll_center_time").toArray(), [15, 20, 25, 40, 55, 55]);
    assert.deepEqual(rowRemote.col("eq_null_col").toArray(), [true, false, true, false, false, true]);
    assert.deepEqual(rowRemote.col("eq_null_op").toArray(), [true, false, false, true, false, false]);
    assert.deepEqual(
      rowRemote.col("parsed_d32").toArray().map((v: unknown) => (v === null || v === undefined ? null : (v as { toISOString(): string }).toISOString())),
      ["2025-01-01", "2025-01-02", "2025-01-03", null, "2025-01-05", "2025-01-06"],
    );
    assert.deepEqual(rowRemote.col("if_def").toArray(), [100n, 200n, 300n, 0n, 500n, 600n]);
    assert.deepEqual(rowRemote.col("wide_qty").toArray(), [100n, 200n, 300n, 400n, 500n, 600n]);

    // Verify 100% parity between ClickHouse and toLocal()
    for (const col of ["prev_role", "prev_def", "lag_def", "lead_def", "roll_role_1h", "roll_center_rows", "roll_center_time", "eq_null_col", "eq_null_op", "parsed_d32", "if_def", "wide_qty"] as const) {
      const rVals = rowRemote.col(col).toArray().map((v: unknown) => (v === null ? null : typeof v === "object" && "toISOString" in (v as object) ? (v as { toISOString(): string }).toISOString() : String(v)));
      const lVals = rowLocal.col(col).toArray().map((v: unknown) => (v === null ? null : typeof v === "object" && "toISOString" in (v as object) ? (v as { toISOString(): string }).toISOString() : String(v)));
      assert.deepEqual(lVals, rVals, `Formula parity column ${col} mismatch between toLocal() and ClickHouse`);
    }
  } finally {
    engine.exec("DROP DATABASE IF EXISTS issue_619_live");
  }
});

test("L8, L11, S1, S23, S25 [fixture]: formula shift/lag/lead with WindowSpec + { default }, { window, default }, untyped param(), and lossless numeric widening match fluent canonical IR (#629, decision 0219)", () => {
  const tbl = tableRef("d219", "panel", {
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    seq: t.UInt64,
    i32: t.Int32,
    opt_i32: t.Nullable(t.Int32),
    i64: t.Int64,
    f64: t.Float64,
  }).withRoles({ entityKeys: ["sym"], eventTime: "ts", tieBreakSeq: "seq", uniqueOrder: true });

  const w = window({ by: "sym", orderBy: ["ts", "seq"] });
  const wRoll = window({ by: "sym", orderBy: ["ts", "seq"], rows: 3 });

  // 1. Formula 4-arg (x, n, ${w}, ${{ default }}), 3-arg (x, ${w}, ${{ default }}), and { window: w, default } produce identical planHash to fluent API
  const fromFormula = tbl.assign({
    a: typedExpr`shift(i32, 1, ${w}, ${{ default: 0 }})`,
    b: typedExpr`lag(i32, ${w}, ${{ default: 0 }})`,
    c: typedExpr`lead(i32, 1, ${{ window: w, default: 99 }})`,
    d: typedExpr`lag(i32, 1, ${w}, ${{ default: param("p_i32") }})`,
    e: typedExpr`lag(opt_i32, 1, ${w}, ${{ default: param("p_opt") }})`,
    f: typedExpr`lag(i32, 1, ${tbl.c.i64}, ${w})`,
    g: typedExpr`shift(i32, 1, ${w}, ${{ default: tbl.c.f64 }})`,
    h: typedExpr`lead(f64, 1, ${w}, ${{ default: tbl.c.i32 }})`,
  });
  const fromFluent = tbl.assign((r) => ({
    a: r.i32.shift(1, w, { default: 0 }),
    b: r.i32.lag(1, w, { default: 0 }),
    c: r.i32.lead(1, { window: w, default: 99 }),
    d: r.i32.lag(1, w, { default: param("p_i32") }),
    e: r.opt_i32.lag(1, w, { default: param("p_opt") }),
    f: r.i32.lag(1, w, { default: r.i64 }),
    g: r.i32.shift(1, w, { default: r.f64 }),
    h: r.f64.lead(1, w, { default: r.i32 }),
  }));
  assert.equal(planHash(fromFormula.toIR()), planHash(fromFluent.toIR()));

  // Untyped params in shift/lag/lead defaults infer exact column types (S25)
  const compiled = fromFormula.sql();
  assert.deepEqual(
    compiled.unbound.map((p) => [p.name, p.type]),
    [["p_i32", "Int32"], ["p_opt", "Int32"]],
  );

  // Standalone deferred formula with untyped param() and nested WindowSpec binds cleanly
  const standaloneParam = typedExpr`lag(opt_i32, 1, ${w}, ${{ default: param("p_def") }})`;
  const standaloneWinOpt = typedExpr`lead(i32, 1, ${{ window: w, default: param("p_def2") }})`;
  const boundStandalone = tbl.assign({ s1: standaloneParam, s2: standaloneWinOpt }).bind({ p_def: -5, p_def2: 10 }).sql();
  assert.equal(boundStandalone.unbound.length, 0);

  // Negative formula rejections
  const isTypeErr = (e: unknown): boolean => e instanceof ChdfError && e.code === "E-TYPE";
  assert.throws(() => tbl.assign({ bad: typedExpr`lag(i32, 1, ${wRoll}, ${{ default: 0 }})` }), isTypeErr);
  assert.throws(() => tbl.assign({ bad: typedExpr`lag(i32, 1, ${{ window: w, by: "sym", default: 0 }})` }), isTypeErr);
  assert.throws(() => tbl.assign({ bad: typedExpr`lag(i32, 1, ${w}, ${{ by: "sym", default: 0 }})` }), isTypeErr);
  assert.throws(() => tbl.assign({ bad: typedExpr`lag(i64, 1, ${tbl.c.f64}, ${w})` }), isTypeErr);
  assert.throws(() => tbl.assign({ bad: typedExpr`lag(i32, 1, ${w}, 0)` }), isTypeErr);
});

test("L8, L11, L13, L15, S23, S25 [fixture]: constant Tuple, named Tuple, Map, and nested Array lit() parameterize safely, round-trip through loadPlan/toSource, and reject invalid shapes (#630)", () => {
  const adv = "'; DROP TABLE x; --\n\\'\0";
  const protoObj = Object.create(null) as Record<string, number>;
  protoObj["__proto__"] = 7;
  protoObj["constructor"] = 9;

  const tbl = tableRef("m", "comp_lit", {
    id: t.Int64,
    pair: t.Tuple(t.Int64, t.String),
    named_pair: t.Tuple({ id: t.Int64, label: t.String }),
    meta: t.Map(t.String, t.Int64),
    matrix: t.Array(t.Array(t.Int64)),
  });

  const q = tbl.select((r) => ({
    pos_tup: lit([1, adv], t.Tuple(t.Int64, t.String)),
    null_tup: lit([2, null], t.Tuple(t.Int64, t.Nullable(t.String))),
    named_obj: lit({ id: 3, label: adv }, t.Tuple({ id: t.Int64, label: t.String })),
    named_arr: lit([3, adv], t.Tuple({ id: t.Int64, label: t.String })),
    map_obj: lit({ [adv]: 10, b: 20 }, t.Map(t.String, t.Int64)),
    map_proto: lit(protoObj, t.Map(t.String, t.Int64)),
    map_empty: lit({}, t.Map(t.String, t.Int64)),
    map_int: lit(new Map<number, string>([[1, adv], [2, "ok"]]), t.Map(t.Int64, t.String)),
    map_null_val: lit({ a: null, b: 5 }, t.Map(t.String, t.Nullable(t.Int64))),
    map_enum_key: lit({ BUY: 100 }, t.Map(t.Enum8({ BUY: 1, SELL: 2 }), t.Int64)),
    nested_arr: lit([[1, 2], [], [3]], t.Array(t.Array(t.Int64))),
    empty_nested_arr: lit([], t.Array(t.Array(t.Int64))),
    arr_tup: lit([[1, adv], [2, "y"]], t.Array(t.Tuple(t.Int64, t.String))),
    arr_map: lit([{ [adv]: 1 }, {}], t.Array(t.Map(t.String, t.Int64))),
    tup_at_2: lit([1, adv], t.Tuple(t.Int64, t.String)).tupleAt(2),
    tup_field: lit({ id: 3, label: adv }, t.Tuple({ id: t.Int64, label: t.String })).tupleField("label"),
    map_at: lit({ [adv]: 10, b: 20 }, t.Map(t.String, t.Int64)).at(adv),
    map_has: lit({ [adv]: 10, b: 20 }, t.Map(t.String, t.Int64)).map.contains("b"),
    arr_flat: lit([[1, 2], [3]], t.Array(t.Array(t.Int64))).arr.flatten(),
    arr_inner_1: lit([[1, 2], [3]], t.Array(t.Array(t.Int64))).arr.at(1),
    pair_eq: r.pair.eq([1, adv]),
    meta_eq: r.meta.eq({ a: 1 }),
    mat_eq: r.matrix.eq([[1, 2], [3]]),
  }));

  const compiled = q.sql();
  // L8: adversarial string must NEVER appear in compiled SQL text; only bound as parameters.
  assert.ok(!compiled.sql.includes("DROP TABLE"), compiled.sql);
  assert.ok(!compiled.sql.includes("__proto__"), compiled.sql);
  assert.ok(compiled.params.some((p) => p.type === "String" && p.value === adv));
  assert.ok(compiled.params.some((p) => p.type === "String" && p.value === "__proto__"));
  assert.match(compiled.sql, /CAST\(\[\] AS Array\(Array\(Int64\)\)\)/);
  assert.match(compiled.sql, /CAST\(map\(\) AS Map\(String, Int64\)\)/);
  assert.match(compiled.sql, /CAST\(tuple\(/);
  assert.match(compiled.sql, /AS Tuple\(id Int64, label String\)\)/);

  // Named tuple object and positional array forms produce identical canonical IR and planHash (L15).
  const fObj = tbl.select(() => ({ x: lit({ id: 3, label: "a" }, t.Tuple({ id: t.Int64, label: t.String })) }));
  const fArr = tbl.select(() => ({ x: lit([3, "a"], t.Tuple({ id: t.Int64, label: t.String })) }));
  assert.equal(planHash(fObj.toIR()), planHash(fArr.toIR()));
  assert.equal(canonicalize(fObj.toIR()), canonicalize(fArr.toIR()));

  // plan() -> loadPlan({ mode: "safe" }) round-trip preserves exact canonical JSON and hash (L11, L15).
  const ir = q.toIR();
  const loaded = loadPlan(canonicalize(ir), { mode: "safe" });
  assert.equal(canonicalize(loaded), canonicalize(ir));
  assert.equal(planHash(loaded), planHash(ir));

  // toSource() -> parseSource() -> loadPlan({ mode: "safe" }) lossless round-trip!
  const src = toSource(ir);
  const reparsed = parseSource(src, { mode: "safe" });
  assert.equal(canonicalize(reparsed), canonicalize(ir));
  assert.equal(planHash(reparsed), planHash(ir));

  // Validation refusals (S23, S25, L11, L13)
  const expectErr = (fn: () => unknown, code: string, label: string) => {
    assert.throws(fn, (err) => err instanceof ChdfError && err.code === code, label);
  };
  expectErr(() => lit([1], t.Tuple(t.Int64, t.String) as never), "E-TYPE", "tuple short");
  expectErr(() => lit([1, "a", 2] as never, t.Tuple(t.Int64, t.String)), "E-TYPE", "tuple long");
  expectErr(() => lit([1, null] as never, t.Tuple(t.Int64, t.String)), "E-TYPE", "tuple non-null null elem");
  expectErr(() => lit({ id: 1 } as never, t.Tuple({ id: t.Int64, label: t.String })), "E-TYPE", "named tuple missing field");
  expectErr(() => lit({ id: 1, label: "a", extra: 2 } as never, t.Tuple({ id: t.Int64, label: t.String })), "E-TYPE", "named tuple extra field");
  expectErr(() => lit({ a: 1 } as never, t.Tuple(t.Int64, t.String)), "E-TYPE", "object for positional tuple");
  expectErr(() => lit({ "1": "a" } as never, t.Map(t.Int64, t.String)), "E-TYPE", "plain object for Int64 map key");
  expectErr(() => lit({ a: null } as never, t.Map(t.String, t.Int64)), "E-TYPE", "null value in non-nullable map");
  expectErr(() => lit(new Map<unknown, string>([[1, "a"], [1n, "b"]]) as never, t.Map(t.Int64, t.String)), "E-TYPE", "duplicate canonical map key");
  expectErr(() => lit({ BAD: 1 } as never, t.Map(t.Enum8({ OK: 1 }), t.Int64)), "E-VALUE", "invalid enum map key");
  expectErr(() => lit([[1, null]] as never, t.Array(t.Array(t.Int64))), "E-TYPE", "null in nested non-nullable array");
  expectErr(() => lit([1, 2] as never, t.Array(t.Array(t.Int64))), "E-TYPE", "scalar in nested array");
  expectErr(() => lit([{}] as never, t.Array(t.JSON)), "E-TYPE", "JSON array");
  expectErr(() => lit(null as never, t.Tuple(t.Int64, t.String)), "E-TYPE", "null tuple");
  expectErr(() => lit(null as never, t.Map(t.String, t.Int64)), "E-TYPE", "null map");

  // L11/L13: loadPlan rejects malformed and over-deep nested composite literal IR with E-IR
  const makeLitPlan = (type: string, value: unknown) => ({
    irVersion: ir.irVersion,
    root: { kind: "project", source: { kind: "scan", database: "m", table: "comp_lit", final: false }, mode: "select", exprs: [["x", { kind: "lit", type, value }]] },
  });
  expectErr(() => loadPlan(makeLitPlan("Tuple(Int64, String)", ["1"]), { mode: "safe" }), "E-IR", "loadPlan short tuple");
  expectErr(() => loadPlan(makeLitPlan("Map(String, Int64)", [["a", "1"], ["a", "2"]]), { mode: "safe" }), "E-IR", "loadPlan dup map key");
  expectErr(() => loadPlan(makeLitPlan("Map(String, Int64)", [["a", null]]), { mode: "safe" }), "E-IR", "loadPlan null non-nullable map val");
  let deepArr: unknown = "1";
  for (let i = 0; i < 40; i++) deepArr = [deepArr];
  expectErr(() => loadPlan(makeLitPlan("Array(Int64)", deepArr), { mode: "safe", maxDepth: 20 }), "E-IR", "loadPlan deep nested literal array");
});

test("L8, L9, S23 [fixture]: constant Tuple, Map, and nested Array lit() execute with identical results on ClickHouse and LocalFrame (#630)", async () => {
  const engine = getEngine();
  const dbName = "issue_630_lit_live";
  const adv = "'; DROP TABLE x; --\n\\'";
  try {
    engine.exec(`DROP DATABASE IF EXISTS ${dbName}`);
    engine.create(dbName);
    engine.exec(`CREATE TABLE ${dbName}.items (
      id Int64,
      pair Tuple(Int64, String),
      meta Map(String, Int64),
      matrix Array(Array(Int64))
    ) ENGINE = MergeTree ORDER BY id`);
    engine.exec(`INSERT INTO ${dbName}.items VALUES
      (1, (1, 'a'), {'k': 10}, [[1, 2], [3]]),
      (2, (2, 'b'), {'m': 20}, [[4]])`);

    const schema = {
      id: t.Int64,
      pair: t.Tuple(t.Int64, t.String),
      meta: t.Map(t.String, t.Int64),
      matrix: t.Array(t.Array(t.Int64)),
    };
    const conn = await connect({ url: "http://127.0.0.1:8123", transport: engine.transport() });
    const remoteTbl = conn.attach(tableRef(dbName, "items", schema));
    const localSeed = await remoteTbl.sortBy("id").collect();

    const buildQuery = (f: typeof remoteTbl) =>
      f
        .select((r) => ({
          id: r.id,
          pos_tup: lit([1, adv], t.Tuple(t.Int64, t.String)),
          null_tup: lit([7, null], t.Tuple(t.Int64, t.Nullable(t.String))),
          tup_el2: lit([1, adv], t.Tuple(t.Int64, t.String)).tupleAt(2),
          named_field: lit({ id: 9, label: adv }, t.Tuple({ id: t.Int64, label: t.String })).tupleField("label"),
          map_val: lit({ [adv]: 42, b: 99 }, t.Map(t.String, t.Int64)).at(adv),
          map_miss: lit({ [adv]: 42 }, t.Map(t.String, t.Int64)).at("missing"),
          map_has: lit({ [adv]: 42, b: 99 }, t.Map(t.String, t.Int64)).map.contains("b"),
          map_len: lit({}, t.Map(t.String, t.Int64)).map.len(),
          map_int_val: lit(new Map<number, string>([[1, "one"], [2, "two"]]), t.Map(t.Int64, t.String)).at(2),
          nested_flat: lit([[1, 2], [], [3]], t.Array(t.Array(t.Int64))).arr.flatten(),
          nested_at1: lit([[1, 2], [3]], t.Array(t.Array(t.Int64))).arr.at(1),
          nested_oob: lit([[1, 2], [3]], t.Array(t.Array(t.Int64))).arr.at(9),
          empty_nested_len: lit([], t.Array(t.Array(t.Int64))).arr.len(),
          pair_match: r.pair.eq([1, "a"]),
          meta_match: r.meta.eq({ k: 10 }),
          matrix_match: r.matrix.eq([[1, 2], [3]]),
        }))
        .sortBy("id");

    const remoteRes = await buildQuery(remoteTbl).collect();
    const localRes = await buildQuery(toLocal(localSeed) as unknown as typeof remoteTbl).collect();

    const norm = (rows: readonly Record<string, unknown>[]) =>
      rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([k, v]) => [
            k,
            v instanceof Map
              ? [...v.entries()].map(([mk, mv]) => [String(mk), String(mv)])
              : Array.isArray(v)
                ? v.map((el) => (el === null ? null : typeof el === "bigint" ? `${el}n` : el))
                : typeof v === "bigint"
                  ? `${v}n`
                  : v,
          ]),
        ),
      );

    assert.deepEqual(norm([...localRes]), norm([...remoteRes]));
    const first = remoteRes.first()!;
    assert.equal(first.tup_el2, adv);
    assert.equal(first.named_field, adv);
    assert.equal(first.map_val, 42n);
    assert.equal(first.map_miss, null);
    assert.equal(first.map_has, true);
    assert.equal(first.map_len, 0n);
    assert.equal(first.map_int_val, "two");
    assert.deepEqual(first.nested_flat, [1n, 2n, 3n]);
    assert.deepEqual(first.nested_at1, [1n, 2n]);
    assert.deepEqual(first.nested_oob, []);
    assert.equal(first.empty_nested_len, 0n);
    assert.equal(first.pair_match, true);
    assert.equal(first.meta_match, true);
    assert.equal(first.matrix_match, true);
    assert.equal(remoteRes.at(1)!.pair_match, false);
    assert.equal(remoteRes.at(1)!.meta_match, false);
    assert.equal(remoteRes.at(1)!.matrix_match, false);
  } finally {
    engine.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("§5.4, L8, L11, L15, S1, S17, S21, S25 [fixture]: formula parser handles roll(0, duration, ts), WindowSpec with support + default in shift/lag/lead, and by: on all 7 ranking functions (#660)", () => {
  // 1. EBNF grammar (spec/expr.ebnf) and formula parser (src/formula.ts) agree on all #660 forms
  const grammarForms = [
    "mean(px).roll(0, '5m', ts)",
    "mean(px).roll('5m', 0, ts)",
    "mean(px).roll(0, 5, ts, id)",
    "lag(px, 1, ${}, default: 0)",
    "lead(px, 1, ${}, default: 0)",
    "shift(px, 1, ${}, default: 0)",
    "lag(px, ${}, default: 0)",
    "rowNumber(by: grp, orderBy: ts)",
    "rowNumber(by: [grp, region], orderBy: [desc(score), id])",
    "rank(by: grp, orderBy: desc(score))",
    "denseRank(by: [grp, region], orderBy: score)",
    "percentRank(by: grp, orderBy: score)",
    "cumeDist(by: grp, orderBy: score)",
    "ntile(4, by: grp, orderBy: [ts, id])",
    "nthValue(px, 2, by: grp, orderBy: [ts, id])",
  ];
  for (const form of grammarForms) {
    assert.equal(grammarReads(form), true, `spec/expr.ebnf should accept ${form}`);
    assert.equal(parserReads(form), true, `src/formula.ts should accept ${form}`);
  }

  const tbl = tableRef("m", "ticks_660", {
    id: t.UInt32,
    grp: t.String,
    region: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    opt_px: t.Nullable(t.Float64),
    score: t.Int32,
  }).withRoles({ entityKeys: ["grp"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });

  const errorCode = (fn: () => unknown): string => {
    try {
      fn();
      return "none";
    } catch (e) {
      assert.ok(e instanceof ChdfError, String(e));
      return e.code;
    }
  };

  // 2. Bug 1: roll(0, '5m', ts) and roll('5m', 0, ts) parse as time-range frames matching roll('0s', '5m', ts) / roll('5m', '0s', ts)
  const wByGrp = window({ by: "grp" });
  const wWithOrder = window({ by: "grp", orderBy: ["ts", "id"] });
  const rollFormula = tbl.assign({
    fwd_zero_on: typedExpr`mean(px).roll(0, '5m', ts)`,
    fwd_0s_on: typedExpr`mean(px).roll('0s', '5m', ts)`,
    bwd_zero_on: typedExpr`mean(px).roll('5m', 0, ts)`,
    bwd_0s_on: typedExpr`mean(px).roll('5m', '0s', ts)`,
    fwd_zero_role: typedExpr`mean(px).roll(0, '5m')`,
    bwd_zero_role: typedExpr`mean(px).roll('5m', 0)`,
    fwd_zero_named: typedExpr`mean(px).roll(0, '5m', ts, by: grp, closed: 'both', minPeriods: 1)`,
    fwd_zero_spec: typedExpr`mean(px).roll(0, '5m', ${wByGrp}, on: ts)`,
    bwd_zero_spec: typedExpr`mean(px).roll('5m', 0, ${wByGrp}, on: ts)`,
    fwd_tuple: typedExpr`mean(px).roll(0, ${[5, "minute"]}, ts)`,
    bwd_tuple: typedExpr`mean(px).roll(${[5, "minute"]}, 0, ts)`,
    // Row-based bounds with two integers remain row-based
    row_fwd_role: typedExpr`mean(px).roll(0, 5)`,
    row_fwd_ord: typedExpr`mean(px).roll(0, 5, ts, id)`,
    row_zero_zero: typedExpr`mean(px).roll(0, 0, ts, id)`,
  });
  const rollFluent = tbl.assign((r) => ({
    fwd_zero_on: r.px.mean().roll({ preceding: "0s", following: "5m", on: r.ts }),
    fwd_0s_on: r.px.mean().roll({ preceding: "0s", following: "5m", on: r.ts }),
    bwd_zero_on: r.px.mean().roll({ preceding: "5m", following: "0s", on: r.ts }),
    bwd_0s_on: r.px.mean().roll({ preceding: "5m", following: "0s", on: r.ts }),
    fwd_zero_role: r.px.mean().roll({ preceding: "0s", following: "5m" }),
    bwd_zero_role: r.px.mean().roll({ preceding: "5m", following: "0s" }),
    fwd_zero_named: r.px.mean().roll({ preceding: "0s", following: "5m", on: r.ts, by: r.grp, closed: "both", minPeriods: 1 }),
    fwd_zero_spec: r.px.mean().roll({ by: "grp", preceding: "0s", following: "5m", on: r.ts }),
    bwd_zero_spec: r.px.mean().roll({ by: "grp", preceding: "5m", following: "0s", on: r.ts }),
    fwd_tuple: r.px.mean().roll({ preceding: "0s", following: "5m", on: r.ts }),
    bwd_tuple: r.px.mean().roll({ preceding: "5m", following: "0s", on: r.ts }),
    row_fwd_role: r.px.mean().roll({ preceding: 0, following: 5 }),
    row_fwd_ord: r.px.mean().roll({ preceding: 0, following: 5, orderBy: [r.ts, r.id] }),
    row_zero_zero: r.px.mean().roll({ rows: 1, orderBy: [r.ts, r.id] }),
  }));
  assert.equal(planHash(rollFormula.toIR()), planHash(rollFluent.toIR()));
  assert.equal(rollFormula.sql().sql, rollFluent.sql().sql);
  // Direct pairwise equivalence between roll(0, '5m', ts) and roll('0s', '5m', ts), and roll('5m', 0, ts) and roll('5m', ts)
  assert.equal(
    planHash(tbl.assign({ v: typedExpr`mean(px).roll(0, '5m', ts)` }).toIR()),
    planHash(tbl.assign({ v: typedExpr`mean(px).roll('0s', '5m', ts)` }).toIR()),
  );
  assert.equal(
    planHash(tbl.assign({ v: typedExpr`mean(px).roll('5m', 0, ts)` }).toIR()),
    planHash(tbl.assign({ v: typedExpr`mean(px).roll('5m', ts)` }).toIR()),
  );
  // Callback form matches standalone deferred form
  assert.equal(
    planHash(tbl.assign(() => ({ a: typedExpr`mean(px).roll(0, '5m', ts)`, b: typedExpr`mean(px).roll('5m', 0, ts)` })).toIR()),
    planHash(tbl.assign({ a: typedExpr`mean(px).roll(0, '5m', ts)`, b: typedExpr`mean(px).roll('5m', 0, ts)` }).toIR()),
  );
  // Negative roll cases refuse cleanly with E-TYPE
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll(2, '5m', ts)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll('5m', 2, ts)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll(0, '0s', ts)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll('0s', 0, ts)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll(0, '5m', ts, id)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll(0, '5m', ts, on: ts)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`mean(px).roll(0, '5m', ${wWithOrder})` })), "E-TYPE");

  // 3. Bug 2: lag/lead/shift accept interpolated WindowSpec carrying support (and by, orderBy, nulls) alongside default: or positional default
  const wSupPerLeaf = window({ by: "grp", orderBy: [desc("ts", { nulls: "first" }), "id"], support: "perLeaf" });
  const wSupJoint = window({ by: ["grp", "region"], orderBy: ["ts", "id"], support: "joint" });
  const wSupOnly = window({ support: "perLeaf" });
  const wSupDeferred = window({ by: [typedExpr`grp`], orderBy: [desc(typedExpr`ts`, { nulls: "first" }), typedExpr`id`], support: "perLeaf" });
  const wRollSup = window({ by: "grp", orderBy: ["ts", "id"], rows: 3, support: "perLeaf" });
  const pDef = param("p_def");

  const shiftFormula = tbl.assign({
    lg_named: typedExpr`lag(px, 1, ${wSupPerLeaf}, default: 0)`,
    ld_named: typedExpr`lead(px, 1, ${wSupPerLeaf}, default: 0)`,
    sh_named: typedExpr`shift(px, 1, ${wSupPerLeaf}, default: 0)`,
    lg_2arg_named: typedExpr`lag(px, ${wSupPerLeaf}, default: 0)`,
    ld_2arg_named: typedExpr`lead(px, ${wSupPerLeaf}, default: 0)`,
    sh_2arg_named: typedExpr`shift(px, ${wSupPerLeaf}, default: 0)`,
    lg_pos_def: typedExpr`lag(px, 1, 0, ${wSupPerLeaf})`,
    ld_pos_def: typedExpr`lead(px, 1, 0, ${wSupPerLeaf})`,
    sh_pos_def: typedExpr`shift(px, 1, 0, ${wSupPerLeaf})`,
    lg_joint: typedExpr`lag(px, 1, ${wSupJoint}, default: -1)`,
    lg_role_sup: typedExpr`lag(px, 1, ${wSupOnly}, default: 0)`,
    lg_deferred_sup: typedExpr`lag(px, 1, ${wSupDeferred}, default: 0)`,
    lg_param_sup: typedExpr`lag(px, 1, ${wSupPerLeaf}, default: ${pDef})`,
    lg_nullable_sup: typedExpr`lag(opt_px, 1, ${wSupPerLeaf}, default: 0)`,
  });
  const shiftFluent = tbl.assign((r) => ({
    lg_named: r.px.lag(1, wSupPerLeaf, { default: 0 }),
    ld_named: r.px.lead(1, wSupPerLeaf, { default: 0 }),
    sh_named: r.px.shift(1, wSupPerLeaf, { default: 0 }),
    lg_2arg_named: r.px.lag(1, wSupPerLeaf, { default: 0 }),
    ld_2arg_named: r.px.lead(1, wSupPerLeaf, { default: 0 }),
    sh_2arg_named: r.px.shift(1, wSupPerLeaf, { default: 0 }),
    lg_pos_def: r.px.lag(1, wSupPerLeaf, { default: 0 }),
    ld_pos_def: r.px.lead(1, wSupPerLeaf, { default: 0 }),
    sh_pos_def: r.px.shift(1, wSupPerLeaf, { default: 0 }),
    lg_joint: r.px.lag(1, wSupJoint, { default: -1 }),
    lg_role_sup: r.px.lag(1, wSupOnly, { default: 0 }),
    lg_deferred_sup: r.px.lag(1, window({ by: [r.grp], orderBy: [desc(r.ts, { nulls: "first" }), r.id], support: "perLeaf" }), { default: 0 }),
    lg_param_sup: r.px.lag(1, wSupPerLeaf, { default: pDef }),
    lg_nullable_sup: r.opt_px.lag(1, wSupPerLeaf, { default: 0 }),
  }));
  assert.equal(planHash(shiftFormula.toIR()), planHash(shiftFluent.toIR()));
  assert.equal(shiftFormula.sql().sql, shiftFluent.sql().sql);
  assert.deepEqual(shiftFormula.sql().unbound.map((p) => [p.name, p.type]), [["p_def", "Float64"]]);
  // Negative shift/lag/lead cases with support WindowSpec
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`lag(px, 1, ${wRollSup}, default: 0)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`lag(px, 1, ${wSupPerLeaf}, by: grp)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`lag(px, 1, ${wSupPerLeaf}, default: 0, by: grp)` })), "E-TYPE");

  // 4. Bug 3: All 7 ranking functions accept by: (single col, array, empty array, with orderBy:, positional order keys, role default, and inside where``)
  const rankFormula = tbl
    .assign({
      // Single column by: + orderBy:
      rn_1: typedExpr`rowNumber(by: grp, orderBy: [ts, id])`,
      rk_1: typedExpr`rank(by: grp, orderBy: desc(score))`,
      dr_1: typedExpr`denseRank(by: grp, orderBy: desc(score))`,
      pr_1: typedExpr`percentRank(by: grp, orderBy: score)`,
      cd_1: typedExpr`cumeDist(by: grp, orderBy: score)`,
      nt_1: typedExpr`ntile(2, by: grp, orderBy: [ts, id])`,
      nv_1: typedExpr`nthValue(px, 2, by: grp, orderBy: [ts, id])`,
      // Multi-column array by: + orderBy:
      rn_m: typedExpr`rowNumber(by: [grp, region], orderBy: [desc(score), ts, id])`,
      rk_m: typedExpr`rank(by: [grp, region], orderBy: desc(score))`,
      dr_m: typedExpr`denseRank(by: [grp, region], orderBy: desc(score))`,
      pr_m: typedExpr`percentRank(by: [grp, region], orderBy: score)`,
      cd_m: typedExpr`cumeDist(by: [grp, region], orderBy: score)`,
      nt_m: typedExpr`ntile(2, by: [grp, region], orderBy: [ts, id])`,
      nv_m: typedExpr`nthValue(px, 2, by: [grp, region], orderBy: [ts, id])`,
      // Empty array by: [] (unpartitioned)
      rn_empty: typedExpr`rowNumber(by: [], orderBy: [grp, ts, id])`,
      nv_empty: typedExpr`nthValue(px, 1, by: [], orderBy: [grp, ts, id])`,
      // Positional order keys + named by:
      rn_pos: typedExpr`rowNumber(ts, id, by: grp)`,
      rk_pos: typedExpr`rank(desc(score), by: [grp, region])`,
      nt_pos: typedExpr`ntile(2, ts, id, by: grp)`,
      nv_pos: typedExpr`nthValue(px, 2, ts, id, by: grp)`,
      // Role-default orderBy (eventTime + tieBreakSeq) with by:
      rn_role: typedExpr`rowNumber(by: grp)`,
      rk_role: typedExpr`rank(by: grp)`,
      dr_role: typedExpr`denseRank(by: grp)`,
      pr_role: typedExpr`percentRank(by: grp)`,
      cd_role: typedExpr`cumeDist(by: grp)`,
      nt_role: typedExpr`ntile(2, by: grp)`,
      nv_role: typedExpr`nthValue(px, 2, by: grp)`,
      // Deferred inner expression stays row-grain when by: is present
      nv_deferred: typedExpr`nthValue(px * 2, 2, by: grp, orderBy: [ts, id])`,
    })
    .qualify(
      where`rowNumber(by: grp, orderBy: [ts, id]) <= 3 and rank(by: grp, orderBy: desc(score)) <= 3 and denseRank(by: [grp, region], orderBy: desc(score)) <= 3 and percentRank(by: grp, orderBy: score) <= 1 and cumeDist(by: grp, orderBy: score) <= 1 and ntile(2, by: grp, orderBy: [ts, id]) >= 1 and nthValue(px * 2, 1, by: grp, orderBy: [ts, id]) > 0`,
    );

  const rankFluent = tbl
    .assign((r) => ({
      rn_1: rowNumber({ by: r.grp, orderBy: [r.ts, r.id] }),
      rk_1: rank({ by: r.grp, orderBy: desc(r.score) }),
      dr_1: denseRank({ by: r.grp, orderBy: desc(r.score) }),
      pr_1: percentRank({ by: r.grp, orderBy: r.score }),
      cd_1: cumeDist({ by: r.grp, orderBy: r.score }),
      nt_1: ntile(2, { by: r.grp, orderBy: [r.ts, r.id] }),
      nv_1: nthValue(r.px, 2, { by: r.grp, orderBy: [r.ts, r.id] }),
      rn_m: rowNumber({ by: [r.grp, r.region], orderBy: [desc(r.score), r.ts, r.id] }),
      rk_m: rank({ by: [r.grp, r.region], orderBy: desc(r.score) }),
      dr_m: denseRank({ by: [r.grp, r.region], orderBy: desc(r.score) }),
      pr_m: percentRank({ by: [r.grp, r.region], orderBy: r.score }),
      cd_m: cumeDist({ by: [r.grp, r.region], orderBy: r.score }),
      nt_m: ntile(2, { by: [r.grp, r.region], orderBy: [r.ts, r.id] }),
      nv_m: nthValue(r.px, 2, { by: [r.grp, r.region], orderBy: [r.ts, r.id] }),
      rn_empty: rowNumber({ by: [], orderBy: [r.grp, r.ts, r.id] }),
      nv_empty: nthValue(r.px, 1, { by: [], orderBy: [r.grp, r.ts, r.id] }),
      rn_pos: rowNumber({ by: r.grp, orderBy: [r.ts, r.id] }),
      rk_pos: rank({ by: [r.grp, r.region], orderBy: desc(r.score) }),
      nt_pos: ntile(2, { by: r.grp, orderBy: [r.ts, r.id] }),
      nv_pos: nthValue(r.px, 2, { by: r.grp, orderBy: [r.ts, r.id] }),
      rn_role: rowNumber({ by: r.grp }),
      rk_role: rank({ by: r.grp }),
      dr_role: denseRank({ by: r.grp }),
      pr_role: percentRank({ by: r.grp }),
      cd_role: cumeDist({ by: r.grp }),
      nt_role: ntile(2, { by: r.grp }),
      nv_role: nthValue(r.px, 2, { by: r.grp }),
      nv_deferred: nthValue(r.px.mul(2), 2, { by: r.grp, orderBy: [r.ts, r.id] }),
    }))
    .qualify((r) =>
      rowNumber({ by: r.grp, orderBy: [r.ts, r.id] })
        .le(3)
        .and(rank({ by: r.grp, orderBy: desc(r.score) }).le(3))
        .and(denseRank({ by: [r.grp, r.region], orderBy: desc(r.score) }).le(3))
        .and(percentRank({ by: r.grp, orderBy: r.score }).le(1))
        .and(cumeDist({ by: r.grp, orderBy: r.score }).le(1))
        .and(ntile(2, { by: r.grp, orderBy: [r.ts, r.id] }).ge(1))
        .and(nthValue(r.px.mul(2), 1, { by: r.grp, orderBy: [r.ts, r.id] }).gt(0)),
    );

  assert.equal(planHash(rankFormula.toIR()), planHash(rankFluent.toIR()));
  assert.equal(rankFormula.sql().sql, rankFluent.sql().sql);
  // L11 safe-mode IR round-trip preserves canonical hash
  const loaded = loadPlan(canonicalize(rankFormula.toIR()), { mode: "safe" });
  assert.equal(planHash(loaded), planHash(rankFormula.toIR()));

  // Negative ranking by: cases
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`rowNumber(by: grp, orderBy: [ts, id]).over(grp)` })), "E-COMBO");
  assert.equal(errorCode(() => tbl.groupBy("grp").agg({ bad: typedExpr`rowNumber(by: grp, orderBy: [ts, id])` })), "E-COMBO");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`rowNumber(${wWithOrder}, by: grp)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`ntile(2, ${wWithOrder}, by: grp)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`nthValue(px, 2, ${wWithOrder}, by: grp)` })), "E-TYPE");
  assert.equal(errorCode(() => tbl.assign({ bad: typedExpr`rowNumber(ts, by: grp, orderBy: ts)` })), "E-TYPE");
  assert.equal(errorCode(() => where`rowNumber(orderBy: ts) <= 2`), "E-COMBO");
  assert.equal(errorCode(() => where`rowNumber(by: sum(px), orderBy: ts) <= 2`), "E-COMBO");
});

test("L8, L9, S1, S17, S21 [fixture]: ClickHouse and toLocal() execute roll(0, duration, ts), WindowSpec support+default lag/lead, and all 7 ranking functions with by: identically (#660)", async () => {
  const engine = getEngine();
  const dbName = "issue_660_live";
  engine.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  engine.create(dbName);
  try {
    engine.exec(
      `CREATE TABLE ${dbName}.ticks (
        id UInt32,
        grp String,
        region String,
        ts DateTime64(3, 'UTC'),
        px Float64,
        score Int32
      ) ENGINE = MergeTree ORDER BY (grp, ts, id)`,
    );
    engine.exec(
      `INSERT INTO ${dbName}.ticks VALUES
        (1, 'a', 'us', '2025-01-01 00:00:00.000', 10.0, 100),
        (2, 'a', 'us', '2025-01-01 00:03:00.000', 20.0, 100),
        (3, 'a', 'eu', '2025-01-01 00:06:00.000', 40.0, 80),
        (4, 'a', 'eu', '2025-01-01 00:20:00.000', 50.0, 60),
        (5, 'b', 'us', '2025-01-01 00:00:00.000', 100.0, 90),
        (6, 'b', 'us', '2025-01-01 00:04:00.000', 200.0, 70)`,
    );

    const ref = tableRef(dbName, "ticks", {
      id: t.UInt32,
      grp: t.String,
      region: t.String,
      ts: t.DateTime64(3, "UTC"),
      px: t.Float64,
      score: t.Int32,
    }).withRoles({ entityKeys: ["grp"], eventTime: "ts", tieBreakSeq: "id", uniqueOrder: true });

    const conn = await connect({ url: "http://127.0.0.1:8123", transport: engine.transport() });
    const remote = conn.attach(ref);
    const local = toLocal(await remote.sortBy("id").collect());
    const wSup = window({ by: "grp", orderBy: ["ts", "id"], support: "perLeaf" });

    const runQuery = (f: any) =>
      f
        .assign({
          roll_fwd_0: typedExpr`mean(px).roll(0, '5m', ts, by: grp)`,
          roll_fwd_0s: typedExpr`mean(px).roll('0s', '5m', ts, by: grp)`,
          roll_bwd_0: typedExpr`mean(px).roll('5m', 0, ts, by: grp)`,
          roll_bwd_0s: typedExpr`mean(px).roll('5m', '0s', ts, by: grp)`,
          roll_row_0_1: typedExpr`mean(px).roll(0, 1, ts, id, by: grp)`,
          lg_sup: typedExpr`lag(px, 1, ${wSup}, default: 0)`,
          ld_sup: typedExpr`lead(px, 1, ${wSup}, default: -1)`,
          sh_sup: typedExpr`shift(px, 1, ${wSup}, default: 0)`,
          rn_by: typedExpr`rowNumber(by: grp, orderBy: [ts, id])`,
          rk_by: typedExpr`rank(by: grp, orderBy: desc(score))`,
          dr_by: typedExpr`denseRank(by: [grp, region], orderBy: desc(score))`,
          pr_by: typedExpr`percentRank(by: grp, orderBy: score)`,
          cd_by: typedExpr`cumeDist(by: grp, orderBy: score)`,
          nt_by: typedExpr`ntile(2, by: grp, orderBy: [ts, id])`,
          nv_by: typedExpr`nthValue(px, 2, by: grp, orderBy: [ts, id])`,
        })
        .qualify(where`rowNumber(by: grp, orderBy: [ts, id]) <= 4`)
        .sortBy("id");

    const remoteRes = await runQuery(remote).collect();
    const localRes = runQuery(local).collect();

    assert.deepEqual(remoteRes.col("roll_fwd_0").toArray(), remoteRes.col("roll_fwd_0s").toArray());
    assert.deepEqual(remoteRes.col("roll_bwd_0").toArray(), remoteRes.col("roll_bwd_0s").toArray());
    assert.deepEqual(remoteRes.col("roll_fwd_0").toArray(), [15, 30, 40, 50, 150, 200]);
    assert.deepEqual(remoteRes.col("roll_bwd_0").toArray(), [10, 15, 30, 50, 100, 150]);
    assert.deepEqual(remoteRes.col("roll_row_0_1").toArray(), [15, 30, 45, 50, 150, 200]);
    assert.deepEqual(remoteRes.col("lg_sup").toArray(), [0, 10, 20, 40, 0, 100]);
    assert.deepEqual(remoteRes.col("ld_sup").toArray(), [20, 40, 50, -1, 200, -1]);
    assert.deepEqual(remoteRes.col("sh_sup").toArray(), [0, 10, 20, 40, 0, 100]);
    assert.deepEqual(remoteRes.col("rn_by").toArray(), [1n, 2n, 3n, 4n, 1n, 2n]);
    assert.deepEqual(remoteRes.col("rk_by").toArray(), [1n, 1n, 3n, 4n, 1n, 2n]);
    assert.deepEqual(remoteRes.col("dr_by").toArray(), [1n, 1n, 1n, 2n, 1n, 2n]);
    assert.deepEqual(remoteRes.col("nt_by").toArray(), [1n, 1n, 2n, 2n, 1n, 2n]);
    assert.deepEqual(remoteRes.col("nv_by").toArray(), [20, 20, 20, 20, 200, 200]);

    const cols = [
      "roll_fwd_0", "roll_fwd_0s", "roll_bwd_0", "roll_bwd_0s", "roll_row_0_1",
      "lg_sup", "ld_sup", "sh_sup",
      "rn_by", "rk_by", "dr_by", "pr_by", "cd_by", "nt_by", "nv_by",
    ] as const;
    for (const col of cols) {
      const rVals = remoteRes.col(col).toArray();
      const lVals = localRes.col(col).toArray();
      assert.deepEqual(lVals, rVals, `Column ${col} mismatch between toLocal() and ClickHouse`);
    }
  } finally {
    engine.exec(`DROP DATABASE IF EXISTS ${dbName}`);
  }
});

test("L10, L11, S27 [fixture]: (#672, decision 0224) formula diff/pctChange { window }, in(lit(...)), and unknown-function hints for safeDiv and bare string helpers", () => {
  const tbl = tableRef("m", "f672", {
    id: t.Int32,
    sym: t.String,
    ts: t.DateTime64(3, "UTC"),
    px: t.Float64,
    qty: t.Float64,
  });

  // 1. Formula diff()/pctChange() with { window: w } matches fluent builder IR
  const wSup = window({ by: "sym", orderBy: ["ts", "id"], support: "perLeaf" });
  const formulaWin = tbl.select({
    d1: typedExpr`diff(px, ${{ window: wSup }})`,
    d2: typedExpr`diff(px, 2, ${{ window: wSup }})`,
    p1: typedExpr`pctChange(px, ${{ window: wSup }})`,
    p2: typedExpr`pctChange(px, 2, ${{ window: wSup }})`,
  });
  const fluentWin = tbl.select((r) => ({
    d1: r.px.diff(1, { window: wSup }),
    d2: r.px.diff(2, { window: wSup }),
    p1: r.px.pctChange(1, { window: wSup }),
    p2: r.px.pctChange(2, { window: wSup }),
  }));
  assert.equal(planHash(formulaWin.toIR()), planHash(fluentWin.toIR()));

  // 2. Formula `col in (${lit(...)}, ...)` matches fluent `.isIn([lit(...), ...])`
  const formulaIn = tbl.select({
    id_in: typedExpr`id in (${lit(1, t.Int32)}, ${lit(2n, t.Int64)}, 3)`,
    ts_in: typedExpr`ts in (${ago("1h")}, ${now()})`,
  });
  const fluentIn = tbl.select((r) => ({
    id_in: r.id.isIn([lit(1, t.Int32), lit(2n, t.Int64), 3]),
    ts_in: r.ts.isIn([ago("1h"), now()]),
  }));
  assert.equal(planHash(formulaIn.toIR()), planHash(fluentIn.toIR()));
  assert.throws(
    () => tbl.select({ bad: typedExpr`id in (${lit(null, t.Int32)})` }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE",
  );
  assert.throws(
    () => tbl.select({ bad: typedExpr`px in (${lit(NaN, t.Float64)})` }),
    (err: unknown) => err instanceof ChdfError && err.code === "E-TYPE" && /isNaN\(\)/.test(err.suggestion),
  );

  // 8. Formula unknown-function hints for safeDiv and bare string helpers (item #8)
  const hintCases: readonly [string, () => unknown, RegExp][] = [
    ["safeDiv", () => tbl.select({ x: typedExpr`safeDiv(px, qty)` }), /divOrNull\(a, b\).*divOrZero\(a, b\)/],
    ["safe_div", () => tbl.select({ x: typedExpr`safe_div(px, qty)` }), /divOrNull\(a, b\).*divOrZero\(a, b\)/],
    ["upper", () => tbl.select({ x: typedExpr`upper(sym)` }), /str\.upper\b/],
    ["lower", () => tbl.select({ x: typedExpr`lower(sym)` }), /str\.lower\b/],
    ["trim", () => tbl.select({ x: typedExpr`trim(sym)` }), /str\.trim\b/],
    ["ltrim", () => tbl.select({ x: typedExpr`ltrim(sym)` }), /str\.trimLeft\b/],
    ["rtrim", () => tbl.select({ x: typedExpr`rtrim(sym)` }), /str\.trimRight\b/],
    ["len", () => tbl.select({ x: typedExpr`len(sym)` }), /str\.len\b/],
    ["length", () => tbl.select({ x: typedExpr`length(sym)` }), /str\.len\b/],
    ["contains", () => tbl.select({ x: typedExpr`contains(sym, 'A')` }), /str\.contains\b/],
    ["startsWith", () => tbl.select({ x: typedExpr`startsWith(sym, 'A')` }), /str\.startsWith\b/],
    ["starts_with", () => tbl.select({ x: typedExpr`starts_with(sym, 'A')` }), /str\.startsWith\b/],
    ["endsWith", () => tbl.select({ x: typedExpr`endsWith(sym, 'A')` }), /str\.endsWith\b/],
    ["ends_with", () => tbl.select({ x: typedExpr`ends_with(sym, 'A')` }), /str\.endsWith\b/],
    ["replace", () => tbl.select({ x: typedExpr`replace(sym, 'A', 'B')` }), /str\.replace\b/],
    ["substring", () => tbl.select({ x: typedExpr`substring(sym, 1, 2)` }), /str\.slice\b/],
    ["substr", () => tbl.select({ x: typedExpr`substr(sym, 1, 2)` }), /str\.slice\b/],
    ["split", () => tbl.select({ x: typedExpr`split(sym, ',')` }), /str\.split\b/],
    ["lpad", () => tbl.select({ x: typedExpr`lpad(sym, 4, '0')` }), /str\.padLeft\b/],
    ["rpad", () => tbl.select({ x: typedExpr`rpad(sym, 4, '0')` }), /str\.padRight\b/],
    ["padLeft", () => tbl.select({ x: typedExpr`padLeft(sym, 4, '0')` }), /str\.padLeft\b/],
    ["padRight", () => tbl.select({ x: typedExpr`padRight(sym, 4, '0')` }), /str\.padRight\b/],
    ["ilike", () => tbl.select({ x: typedExpr`ilike(sym, '%a%')` }), /str\.ilike\b/],
    ["extract", () => tbl.select({ x: typedExpr`extract(sym, '[A-Z]+')` }), /str\.extract\b/],
    ["position", () => tbl.select({ x: typedExpr`position(sym, 'A')` }), /str\.position\b/],
  ];
  for (const [label, fnCall, pattern] of hintCases) {
    assert.throws(
      fnCall,
      (err: unknown) =>
        err instanceof ChdfError &&
        err.code === "E-NAME" &&
        pattern.test(`${err.message} ${err.suggestion}`),
      `Expected hint matching ${pattern} for ${label}()`,
    );
  }
  // Unrelated unknown function does not emit a misleading str.* or divOrNull hint
  assert.throws(
    () => tbl.select({ x: typedExpr`totallyUnknownFn(px)` }),
    (err: unknown) =>
      err instanceof ChdfError &&
      err.code === "E-NAME" &&
      !/str\.|divOrNull/.test(`${err.message} ${err.suggestion}`),
  );
});

test("L8, S23 [fixture]: (ADR 0233, #708) 1-arg lit() infers unambiguous JS scalar types and still rejects null/undefined/arrays", () => {
  const frame = tableRef("default", "items", {
    s: t.String,
    b: t.Bool,
    i: t.Int64,
    f: t.Float64,
    ts: t.DateTime64(3, "UTC"),
    d: t.Date32,
    dec: t.Decimal(18, 4),
  });
  const dv = new DateValueImpl(20089); // 2025-01-01
  const iv = new InstantValueImpl(1_735_689_600_123_456n, 6, "UTC");
  const dec = new DecimalValueImpl(123450n, 4);
  const dt = new Date("2025-01-01T00:00:00.000Z");

  const compiled = frame
    .select({
      cs: lit("hello"),
      cb: lit(true),
      ci: lit(42n),
      cf: lit(3.5),
      cdt: lit(dt),
      cdv: lit(dv),
      civ: lit(iv),
      cdec: lit(dec),
      c2: lit(7, t.UInt8),
    })
    .sql();
  const types = Object.fromEntries(compiled.params.map((p) => [p.name, p.type]));
  assert.deepEqual(Object.values(types), [
    "String",
    "Bool",
    "Int64",
    "Float64",
    "DateTime64(3, 'UTC')",
    "Date32",
    "DateTime64(6, 'UTC')",
    "Decimal(38, 4)",
    "UInt8",
  ]);
  // 1-arg ambiguous values remain rejected (S23)
  assert.throws(() => (lit as (v: unknown) => unknown)(null), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (lit as (v: unknown) => unknown)(undefined), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (lit as (v: unknown) => unknown)([1, 2]), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
  assert.throws(() => (lit as (v: unknown, ty: unknown) => unknown)(1, undefined), (e: unknown) => e instanceof ChdfError && e.code === "E-TYPE");
});


