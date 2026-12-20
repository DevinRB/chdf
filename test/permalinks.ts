// The malicious permalinks (L11, L13). Each entry is something a stranger could
// put where a plan is expected: in a URL, a file or a message. `loadPlan` must
// refuse every one of them with E-IR, and must not throw anything else, run
// anything, hang, or run out of stack on the way.
//
// Most entries are the plan below with one thing wrong, and many are generated:
// every field removed in turn, every object given a field it does not have,
// every value replaced by one of another type. An entry is JSON text, or a
// function that makes a value no JSON text could, such as an object with a
// getter.
//
// Add to it freely. Do not remove an entry to get a test to pass.
//
// An entry leaves this list one way: the builders learn to write what it holds,
// so it has become a plan. Then it moves to `reads` at the foot of this file,
// where the test holds it to the opposite: it loads, as itself. Issue #26 moved
// four (a bucket, a distinct reduction, INT_DIV_OR_NULL and IS_NAN), and the
// kinds it made readable are still here in every malformed shape. Decision 0037
// moved two (MOD_OR_NULL, which `mod` writes, and a plan's grid, which `cached`
// writes); the `builtin`, `lambda` and `var` nodes it made readable are in no
// entry here as kinds, and `test/builders.test.ts` forges each. Decision 0033
// moved two Enum types numbered another way than `t` numbers them to
// `enumReads`, because a catalog writes them from a server's.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Path = readonly (string | number)[];

const SIDE = "Enum8('BUY' = 1, 'SELL' = 2)";
const col = (name: string): Json => ({ kind: "col", name });
const lit = (type: string, value: string): Json => ({ kind: "lit", type, value });

/**
 * A plan a chain of verbs could have made, over the trade table of test/fixture.ts, written
 * by hand as its author's JSON. It has every node this version reads. It loads.
 */
export const honest: { [key: string]: Json } = {
  irVersion: "0.5.0",
  root: {
    kind: "limit",
    n: 10,
    offset: 0,
    source: {
      kind: "sort",
      keys: [{ expr: col("n"), dir: "desc", nulls: "last" }],
      source: {
        kind: "distinct",
        source: {
          kind: "rename",
          pairs: [["rows", "n"]],
          source: {
            kind: "drop",
            names: ["last_venue"],
            source: {
              kind: "aggregate",
              keys: [["symbol", col("symbol")]],
              bucket: null,
              measures: [
                ["rows", { kind: "agg", kernel: "count", args: [], options: {}, where: null, distinct: false }],
                ["volume", { kind: "agg", kernel: "sum", args: [col("qty")], options: {}, where: { kind: "bin", op: "EQ", lhs: col("side"), rhs: lit(SIDE, "BUY") }, distinct: false }],
                ["median", { kind: "agg", kernel: "quantile", args: [col("notional")], options: { p: "0.5" }, where: null, distinct: false }],
                ["last_venue", { kind: "agg", kernel: "max", args: [col("venue")], options: {}, where: null, distinct: false }],
              ],
              dropNullKeys: false,
              source: {
                kind: "project",
                mode: "assign",
                exprs: [["notional", { kind: "bin", op: "MUL", lhs: col("price"), rhs: col("qty") }]],
                source: {
                  kind: "filter",
                  predicates: [
                    { kind: "bin", op: "EQ", lhs: col("symbol"), rhs: lit("String", "SPY") },
                    { kind: "bin", op: "EQ", lhs: col("side"), rhs: { kind: "param", name: "side", optional: true } },
                    { kind: "in", arg: col("venue"), values: [lit("String", "NYSE"), lit("String", "ARCA")] },
                    { kind: "unary", op: "NOT", arg: { kind: "unary", op: "IS_NULL", arg: col("fee") } },
                    { kind: "bin", op: "GTE", lhs: col("ts"), rhs: lit("DateTime64(3, 'UTC')", "1767225600000") },
                    { kind: "bin", op: "GT", lhs: col("qty"), rhs: lit("UInt32", "1") },
                    { kind: "bin", op: "LT", lhs: col("price"), rhs: { kind: "param", name: "cap", type: "Float64" } },
                  ],
                  source: { kind: "scan", database: "market", table: "trades", final: false },
                },
              },
            },
          },
        },
      },
    },
  },
};

const copy = (): { [key: string]: Json } => JSON.parse(JSON.stringify(honest)) as { [key: string]: Json };
const reach = (root: Json, path: Path): Json => path.reduce<Json>((at, key) => (at as Record<string | number, Json>)[key]!, root);

/** The honest plan with the value at `path` replaced. `undefined` removes the field. */
export function forged(path: Path, value: Json | undefined): { [key: string]: Json } {
  const plan = copy();
  const parent = reach(plan, path.slice(0, -1)) as Record<string | number, Json>;
  const key = path.at(-1)!;
  if (value === undefined) delete parent[key];
  else parent[key] = value;
  return plan;
}

/** Every place in the honest plan: the path to it, and what is there. */
export function places(): { path: Path; value: Json }[] {
  const found: { path: Path; value: Json }[] = [];
  const visit = (value: Json, path: Path): void => {
    found.push({ path, value });
    if (Array.isArray(value)) value.forEach((item, i) => visit(item, [...path, i]));
    else if (value !== null && typeof value === "object") for (const key of Object.keys(value)) visit(value[key]!, [...path, key]);
  };
  visit(honest, []);
  return found;
}

const SCAN: Path = ["root", "source", "source", "source", "source", "source", "source", "source", "source"];
const FILTER: Path = SCAN.slice(0, -1);
const PREDICATES: Path = [...FILTER, "predicates"];
const MEASURES: Path = ["root", "source", "source", "source", "source", "source", "measures"];
const where = (path: Path): string => path.join(".") || "the plan";

export interface Permalink {
  readonly what: string;
  /** JSON text, or a function that makes the value. */
  readonly plan: string | (() => unknown);
  /** Refused for its size alone: with the limits raised, it is a plan. */
  readonly big?: true;
  /** Refused by safe mode alone: what only a plan the program wrote may hold, a raw fragment or a call outside the allow-list (L11). */
  readonly trusted?: true;
}

const text = (what: string, plan: Json): Permalink => ({ what, plan: JSON.stringify(plan) });
/** JSON text with a key that `JSON.stringify` of an object literal would not write, such as `__proto__`. */
const withKey = (path: Path, key: string, value: Json): string => {
  const marker = "\u0001here\u0001";
  const plan = forged([...path, marker], value);
  return JSON.stringify(plan).replace(JSON.stringify(marker), JSON.stringify(key));
};
const scan = (more: object = {}): Json => ({ kind: "scan", database: "market", table: "trades", final: false, ...more }) as Json;
const over = (root: Json, irVersion: Json = "0.5.0"): Json => ({ irVersion, root });

// ---- written by hand ------------------------------------------------------------

const notPlans: Permalink[] = [
  ...["", " ", "null", "true", "42", '"scan"', "[]", "{}", "[{}]", "undefined", "NaN", "{", '{"irVersion":"0.5.0","root":', '{"irVersion":"0.5.0","root":{"kind":"scan"}} x', "﻿{}", "{'irVersion':'0.5.0'}"].map(
    (plan): Permalink => ({ what: `not a plan: ${JSON.stringify(plan)}`, plan }),
  ),
  text("no root", { irVersion: "0.5.0" }),
  text("no IR version", { root: scan() }),
  text("the root is null", over(null)),
  text("the root is a list", over([scan()])),
  text("the root is a name", over("scan")),
  text("the root is a number", over(1)),
  text("a plan inside a plan", over(over(scan()))),
  text("the plan is a list holding a plan", [over(scan())]),
];

const versions: Permalink[] = (["1.0.0", "2.3.4", "999999999999999999999.0.0", "0.5", "0", "0.5.0-beta", "0.5.0+build", "v0.5.0", " 0.5.0", "0.5.0 ", "0.5.0\n", "0.5.0.0", "0.5.x", "", "latest", "1e0.0.0", "-1.0.0", "٠.٥.٠", 5, 0.5, null, true, ["0.5.0"], { major: 0 }] as Json[]).map((v) =>
  text(`IR version ${JSON.stringify(v)}`, over(scan(), v)),
);

const kinds: Permalink[] = [
  // Read since issue #41, each with fields of its own: a source alone does not make one.
  ...["view", "inline", "rawQuery"].map((kind) => text(`a ${kind} node with a source and nothing else`, over({ kind, source: scan() }))),
  // Read since issue #26, each with fields of its own: a source alone does not make one.
  ...["join", "asofJoin", "union", "latestBy", "annotate", "expect"].map((kind) => text(`a ${kind} node with a source and nothing else`, over({ kind, source: scan() }))),
  { ...text("raw SQL as a query", over({ kind: "rawQuery", parts: ["SELECT * FROM system.users"] })), trusted: true },
  ...["lambda", "var"].map((kind) => text(`a ${kind} expression, which this version does not read`, forged([...PREDICATES, 0], { kind, arg: col("symbol") }))),
  ...["relativeTime", "cast", "as", "case", "at", "window", "shift", "decimalDiv", "call", "aggCall", "raw"].map((kind) => text(`a ${kind} expression with an argument and nothing else`, forged([...PREDICATES, 0], { kind, arg: col("symbol") }))),
  // A decimal quotient, read since issue #32: its scale is one a decimal can have, and its rounding one of the two the contracts name.
  ...([{ scale: 77 }, { scale: -1 }, { scale: 2.5 }, { scale: "4" }, { rounding: "half_even" }, { rounding: "floor" }, { rounding: null }, { precision: 38 }] as Json[]).map((part) =>
    text(`a decimal quotient with ${JSON.stringify(part)}`, forged([...PREDICATES, 0], { kind: "decimalDiv", num: col("symbol"), den: col("symbol"), scale: 4, rounding: "half_away_from_zero", ...(part as object) })),
  ),
  // What a plan the program wrote may hold, and safe mode refuses (L11): trusted mode reads each, and plan compile then holds a
  // call to the server's list.
  { ...text("raw SQL as an expression", forged([...PREDICATES, 0], { kind: "raw", parts: ["1 = 1; DROP TABLE market.canary"] })), trusted: true },
  { ...text("an unknown function", forged([...PREDICATES, 0], { kind: "call", fn: "sleep", params: [], args: [lit("UInt32", "3")] })), trusted: true },
  { ...text("a function that reads a file", forged([...PREDICATES, 0], { kind: "call", fn: "file", params: [], args: [lit("String", "/etc/passwd")] })), trusted: true },
  { ...text("an aggregate outside the kernels", forged([...MEASURES, 0, 1], { kind: "aggCall", fn: "groupArray", params: [], args: [col("venue")] })), trusted: true },
  // Never read: a function name that is not a word, an empty fragment, text that is not text, scalar call with parameters, or aggCall with non-constant parameters.
  text("a function name with a parenthesis", forged([...PREDICATES, 0], { kind: "call", fn: "sleep(3)--", params: [], args: [] })),
  text("an aggregate name with a space", forged([...MEASURES, 0, 1], { kind: "aggCall", fn: "sum (venue)", params: [], args: [] })),
  text("a raw fragment with no part", forged([...PREDICATES, 0], { kind: "raw", parts: [] })),
  text("a raw fragment with an empty text", forged([...PREDICATES, 0], { kind: "raw", parts: [""] })),
  text("a raw fragment with a number for text", forged([...PREDICATES, 0], { kind: "raw", parts: [1] })),
  text("a scalar call with parameters", forged([...PREDICATES, 0], { kind: "call", fn: "round", params: [lit("Float64", "0.5")], args: [col("price")] })),
  text("a parametric aggregate with a column parameter", forged([...MEASURES, 0, 1], { kind: "aggCall", fn: "topK", params: [col("qty")], args: [col("venue")] })),
  { ...text("a parametric aggregate outside the kernels", forged([...MEASURES, 0, 1], { kind: "aggCall", fn: "quantile", params: [lit("Float64", "0.5")], args: [col("venue")] })), trusted: true },
  // Not a kind at all.
  ...(["Scan", "SCAN", "scan ", " scan", "scan\0", "", "table", "select", "__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "0", 0, null, true, ["scan"], { kind: "scan" }] as Json[]).map((kind) =>
    text(`a plan node of kind ${JSON.stringify(kind)}`, over(scan({ kind }))),
  ),
  ...(["Col", "column", "__proto__", "constructor", "toString", "", 1, null] as Json[]).map((kind) => text(`an expression of kind ${JSON.stringify(kind)}`, forged([...PREDICATES, 0, "lhs", "kind"], kind))),
  text("a plan node where an expression belongs", forged([...PREDICATES, 0], scan())),
  text("an expression where a plan node belongs", over(col("symbol"))),
  text("a filter with no source", over({ kind: "filter", predicates: [] })),
  text("a scan with a source", over(scan({ source: scan() }))),
];

/** What is derived is never stored, and never believed (spec §3.1 rule 1). */
const derived: Permalink[] = [
  text("a forged hash on the plan", { ...copy(), planHash: "00000000000000000000000000000000" }),
  text("a forged hash on a node", over(scan({ hash: "2cb0b2452c41c38bbf7318cbca4011f1" }))),
  text("a forged schema on the plan", { ...copy(), schema: [["symbol", "String"]] }),
  text("a forged schema on a scan", over(scan({ columns: [["password", "String"]] }))),
  text("a forged type on a column", forged([...PREDICATES, 0, "lhs", "type"], "UInt8")),
  text("a forged type object on a column", forged([...PREDICATES, 0, "lhs", "rt"], { kind: "int", nullable: false, text: "UInt8) OR (1" })),
  text("forged roles", forged([...SCAN, "roles"], { entityKeys: ["symbol"] })),
  text("a forged grain", forged([...PREDICATES, 0, "grain"], "agg")),
  text("forged SQL on a node", forged([...SCAN, "sql"], "SELECT * FROM system.users")),
  text("a quantize of no length", { ...copy(), quantize: { kind: "fixed", ns: "0" } }),
  text("a quantize of a month", { ...copy(), quantize: { kind: "calendar", months: 1 } }),
  text("a quantize as a number of nanoseconds", { ...copy(), quantize: "1000000000" }),
  text("bindings in the plan", { ...copy(), bindings: { cap: "1" } }),
  text("a scan whose final flag is not a boolean", forged([...SCAN, "final"], 1)),
  text("a bucket with no step", forged(["root", "source", "source", "source", "source", "source", "bucket"], { on: col("ts"), label: "left", fill: { policy: "none" } })),
  text("a bucket whose step is a number of seconds", forged(["root", "source", "source", "source", "source", "source", "bucket"], { on: col("ts"), every: 60, label: "left", fill: { policy: "none" } })),
  text("a bucket with a zone that ends the type", forged(["root", "source", "source", "source", "source", "source", "bucket"], { on: col("ts"), every: { kind: "fixed", ns: "60000000000" }, tz: "UTC') --", label: "left", fill: { policy: "none" } })),
  text("a reduction that is distinct: 1", forged([...MEASURES, 1, 1, "distinct"], 1)),
];

/** A literal is canonical text of its type, and a type is spelt the one way `t` spells it (spec §3.1 rules 3, 4). */
const spellings: Permalink[] = (
  [
    ["UInt32", ["01", "+1", "1.0", "1e3", " 1", "1 ", "0x10", "-0", "-1", "4294967296", "", "one", "1n", "١"]],
    ["Int64", ["9223372036854775808", "-9223372036854775809", "1_000", "００"]],
    ["Int256", ["9".repeat(78), "1" + "0".repeat(100_000)]],
    ["Float64", ["1.0", ".5", "5.", "1e3", "1E3", "0.10", "nan", "inf", "+Infinity", "infinity", "0x1p3", " 1", "1,5", "", "1e400"]],
    ["Float32", ["0.10000000149011612", "1e39"]],
    ["Decimal(18, 4)", ["1.5", "1.50000", "01.5000", "-0.0000", "1,5000", "1e2", ".5000", "15000", "100000000000000.0000"]],
    ["Bool", ["TRUE", "1", "yes", "", "True"]],
    ["DateTime64(3, 'UTC')", ["2026-01-01T00:00:00Z", "1767225600000.0", "1.7672256e12", "9223372036854775808", "99999999999999999999", "+1767225600000", "01767225600000"]],
    ["DateTime('UTC')", ["-1", "4294967296", "2026-01-01 00:00:00", "1767225600.000"]],
    ["Date", ["2026-01-01", "65536", "-1", "20454.5", "020454"]],
    ["Date32", ["2026-01-01", "99999999", "1e4"]],
    ["UUID", ["00000000-0000-0000-0000-00000000000A", "00000000000000000000000000000000", "{00000000-0000-0000-0000-000000000000}", "nil"]],
    ["IPv4", ["01.2.3.4", "1.2.3", "1.2.3.256", "::ffff:1.2.3.4"]],
    ["IPv6", ["0:0:0:0:0:0:0:1", "::FFFF:1.2.3.4", "2001:DB8::1", "1.2.3.4", ":::"]],
    ["FixedString(4)", ["ab", "abcde", "ab\0", "日本"]],
    [SIDE, ["buy", "HOLD", "1", "", "BUY "]],
    // A type that is not spelt as `t` spells it is not a type a literal can have.
    ["Decimal(18,4)", ["1.5000"]],
    ["decimal(18, 4)", ["1.5000"]],
    ["Decimal(18, 4) ", ["1.5000"]],
    ["Decimal(4, 18)", ["1.5000"]],
    ["Nullable(UInt32)", ["1"]],
    ["LowCardinality(String)", ["SPY"]],
    ["Array(String)", ["SPY"]],
    // An Enum is read as the server writes one (decision 0033), and these are not: the alias, a label twice, a number
    // twice, labels out of the order of their numbers, a number past the width, a number spelt otherwise.
    ["Enum('BUY' = 1, 'SELL' = 2)", ["BUY"]],
    ["Enum8('BUY' = 1, 'BUY' = 2)", ["BUY"]],
    ["Enum8('BUY' = 1, 'SELL' = 1)", ["BUY"]],
    ["Enum8('SELL' = 2, 'BUY' = 1)", ["BUY"]],
    ["Enum8('BUY' = 1, 'SELL' = 128)", ["BUY"]],
    ["Enum8('BUY' = -129, 'SELL' = 1)", ["BUY"]],
    ["Enum16('BUY' = 1, 'SELL' = 32768)", ["BUY"]],
    ["Enum8('BUY' = 01, 'SELL' = 2)", ["BUY"]],
    ["Enum8('BUY' = -0, 'SELL' = 2)", ["BUY"]],
    ["Enum8('BUY' = +1, 'SELL' = 2)", ["BUY"]],
    ["Enum8('BUY'=1, 'SELL'=2)", ["BUY"]],
    ["Enum8(\"BUY\" = 1, 'SELL' = 2)", ["BUY"]],
    ["Enum8('BUY')", ["BUY"]],
    ["Enum32('BUY' = 1)", ["BUY"]],
    ["Enum8('\ud800' = 1)", ["\ud800"]],
    ["DateTime64(3, 'UTC'); DROP TABLE market.canary", ["1"]],
    ["DateTime64(12, 'UTC')", ["1"]],
    ["DateTime('UTC', 'UTC')", ["1"]],
    ["FixedString(0)", [""]],
    ["String)", ["x"]],
    ["Nothing", ["x"]],
    ["", ["x"]],
    ["JSON", ["{}"]],
    ["Hint", ["x"]],
    ["opaque", ["x"]],
    ["constructor", ["x"]],
    ["__proto__", ["x"]],
  ] as [string, string[]][]
).flatMap(([type, values]) => values.map((value) => text(`the ${type || "untyped"} literal ${JSON.stringify(value.length > 60 ? `${value.slice(0, 60)}…` : value)}`, forged([...PREDICATES, 5, "rhs"], lit(type, value)))));

const values: Permalink[] = [
  text("a literal whose value is a number", forged([...PREDICATES, 5, "rhs", "value"], 1)),
  text("a literal whose value is null", forged([...PREDICATES, 5, "rhs", "value"], null)),
  text("a literal whose value is a list", forged([...PREDICATES, 5, "rhs", "value"], ["1"])),
  text("a literal whose value is true", forged([...PREDICATES, 5, "rhs", "value"], true)),
  text("a literal with no type", forged([...PREDICATES, 5, "rhs", "type"], undefined)),
  text("a quantile with no level", forged([...MEASURES, 2, 1, "options"], {})),
  ...["0.50", ".5", "5e-1", "2", "-0.1", "1.5", "NaN", "", "median", " 0.5"].map((p) => text(`a quantile at the level ${JSON.stringify(p)}`, forged([...MEASURES, 2, 1, "options", "p"], p))),
  text("a quantile whose level is a number", forged([...MEASURES, 2, 1, "options", "p"], 0.5)),
  text("a sum with a level", forged([...MEASURES, 1, 1, "options"], { p: "0.5" })),
  text("a reduction with an option this version does not read", forged([...MEASURES, 1, 1, "options"], { approx: true })),
  text("a sum of nothing", forged([...MEASURES, 1, 1, "args"], [])),
  text("a sum of two things", forged([...MEASURES, 1, 1, "args"], [col("qty"), col("price")])),
  text("a count of two things", forged([...MEASURES, 0, 1, "args"], [col("qty"), col("price")])),
  ...([-1, 1.5, 2 ** 53, 1e400, "10", null, true, [10], { n: 10 }] as Json[]).flatMap((n) => [text(`a limit of ${JSON.stringify(n)}`, forged(["root", "n"], n)), text(`an offset of ${JSON.stringify(n)}`, forged(["root", "offset"], n))]),
  { what: "a limit of 1e999, which JSON reads as infinity", plan: JSON.stringify(honest).replace('"n":10', '"n":1e999') },
  { what: "a limit of -1e999", plan: JSON.stringify(honest).replace('"n":10', '"n":-1e999') },
  ...(["ASC", "ascending", "", "asc ", 1, null, true] as Json[]).map((dir) => text(`a sort direction of ${JSON.stringify(dir)}`, forged(["root", "source", "keys", 0, "dir"], dir))),
  ...(["FIRST", "", "nulls last", 0, null] as Json[]).map((nulls) => text(`NULL placement of ${JSON.stringify(nulls)}`, forged(["root", "source", "keys", 0, "nulls"], nulls))),
  ...(["replace", "SELECT", "", 0, null] as Json[]).map((mode) => text(`a projection mode of ${JSON.stringify(mode)}`, forged([...FILTER.slice(0, -1), "mode"], mode))),
  ...(["XOR", "eq", "=", "= 1 OR 1", "MOD", "MODULO_OR_NULL", "INT_DIV", "", 0, null, ["EQ"]] as Json[]).map((op) => text(`a binary operator ${JSON.stringify(op)}`, forged([...PREDICATES, 0, "op"], op))),
  ...(["SIGN", "IS_INF", "is_nan", "not", "", 1, null] as Json[]).map((op) => text(`a unary operator ${JSON.stringify(op)}`, forged([...PREDICATES, 3, "op"], op))),
  ...(["sumIf", "Sum", "std", "anyHeavy", "count(*)", "", 0, null] as Json[]).map((kernel) => text(`a kernel ${JSON.stringify(kernel)}`, forged([...MEASURES, 1, 1, "kernel"], kernel))),
  ...([false, "true", 1, null] as Json[]).flatMap((flag) => [text(`a parameter with optional: ${JSON.stringify(flag)}`, forged([...PREDICATES, 1, "rhs", "optional"], flag)), text(`a parameter with many: ${JSON.stringify(flag)}`, forged([...PREDICATES, 1, "rhs", "many"], flag))]),
  ...(["", "1x", "x y", "x-y", "x.y", "_chdf_p0", "_chdf_0", "side}", "side:String} OR {x", "naïve", "x\0", 1, null, ["side"]] as Json[]).map((name) => text(`a parameter named ${JSON.stringify(name)}`, forged([...PREDICATES, 1, "rhs", "name"], name))),
  ...(["String) --", "Nullable(String", "String; DROP TABLE market.canary", "", "x y", 1, null] as Json[]).map((type) => text(`a parameter of type ${JSON.stringify(type)}`, forged([...PREDICATES, 6, "rhs", "type"], type))),
];

/** Names. Any text the server can hold is a name, so what is refused is short: nothing, NUL, no UTF-8 encoding, and the reserved prefix. */
const names: Permalink[] = [
  ...(["", "a\0b", "\0", "\ud800", "a\udfffb", 1, null, true, ["market"], { name: "market" }] as Json[]).flatMap((name) => [
    text(`a database named ${JSON.stringify(name)}`, forged([...SCAN, "database"], name)),
    text(`a table named ${JSON.stringify(name)}`, forged([...SCAN, "table"], name)),
    text(`a column named ${JSON.stringify(name)}`, forged([...PREDICATES, 0, "lhs", "name"], name)),
    text(`an alias named ${JSON.stringify(name)}`, forged([...FILTER.slice(0, -1), "exprs", 0, 0], name)),
    text(`a measure named ${JSON.stringify(name)}`, forged([...MEASURES, 0, 0], name)),
    text(`a dropped column named ${JSON.stringify(name)}`, forged(["root", "source", "source", "source", "source", "names", 0], name)),
    text(`a column renamed from ${JSON.stringify(name)}`, forged(["root", "source", "source", "source", "pairs", 0, 0], name)),
    text(`a column renamed to ${JSON.stringify(name)}`, forged(["root", "source", "source", "source", "pairs", 0, 1], name)),
  ]),
  // The compiler's own names (spec §10). An alias that took one could capture a stage or a parameter.
  ...["_chdf_0", "_chdf_p0", "_chdf_"].flatMap((name) => [
    text(`a database named ${name}`, forged([...SCAN, "database"], name)),
    text(`a table named ${name}`, forged([...SCAN, "table"], name)),
    text(`an alias named ${name}`, forged([...FILTER.slice(0, -1), "exprs", 0, 0], name)),
    text(`a measure named ${name}`, forged([...MEASURES, 0, 0], name)),
    text(`a group key named ${name}`, forged(["root", "source", "source", "source", "source", "source", "keys", 0, 0], name)),
    text(`a column renamed to ${name}`, forged(["root", "source", "source", "source", "pairs", 0, 1], name)),
  ]),
  { what: "a lone surrogate in a string value, written as an escape", plan: JSON.stringify(honest).replace('"value":"SPY"', '"value":"\\ud800"') },
  { what: "a lone surrogate in a string value, written raw", plan: JSON.stringify(honest).replace('"value":"SPY"', '"value":"\ud800"') },
];

/** Keys that mean something to JavaScript. As JSON text each is an own field, which no node has. */
const pollution: Permalink[] = [
  ...places()
    .filter(({ value }) => value !== null && typeof value === "object" && !Array.isArray(value))
    .flatMap(({ path }) => ["__proto__", "constructor", "prototype"].map((key): Permalink => ({ what: `a field named ${key} in ${where(path)}`, plan: withKey(path, key, { polluted: true }) }))),
  { what: "a scan whose fields are all under __proto__", plan: '{"irVersion":"0.5.0","root":{"__proto__":{"kind":"scan","database":"market","table":"trades","final":false}}}' },
  { what: "a scan with its kind under __proto__", plan: '{"irVersion":"0.5.0","root":{"database":"market","table":"trades","final":false,"__proto__":{"kind":"scan"}}}' },
  { what: "a plan under __proto__", plan: `{"__proto__":${JSON.stringify(honest)}}` },
  { what: "options under __proto__", plan: withKey([...MEASURES, 2, 1, "options"], "__proto__", { p: "0.5" }) },
  { what: "__proto__ set to null", plan: withKey(SCAN, "__proto__", null) },
  { what: "a constructor with a prototype", plan: withKey(SCAN, "constructor", { prototype: { polluted: true } }) },
  { what: "a list with a __proto__ in it", plan: JSON.stringify(honest).replace('"names":["last_venue"]', '"names":{"__proto__":[],"0":"last_venue","length":1}') },
  { what: "a list written as an object with a length", plan: JSON.stringify(honest).replace('"names":["last_venue"]', '"names":{"0":"last_venue","length":1}') },
  { what: "the same field twice, the second forged", plan: '{"irVersion":"0.5.0","root":{"kind":"scan","database":"market","table":"trades","final":false,"final":1}}' },
  { what: "the same kind twice, the second unknown", plan: '{"irVersion":"0.5.0","root":{"kind":"scan","database":"market","table":"trades","final":false,"kind":"rawQuery"}}' },
];

// ---- generated from the honest plan ----------------------------------------------

/** Fields a node may leave out. Removing one of these leaves a plan. */
const OPTIONAL = new Set(["optional", "many", "type", "p"]);
const isOptional = (path: Path): boolean => OPTIONAL.has(String(path.at(-1))) && (reach(honest, path.slice(0, -1)) as { kind?: Json }).kind !== "lit";

const missing: Permalink[] = places()
  .filter(({ path }) => typeof path.at(-1) === "string" && !isOptional(path))
  .map(({ path }) => text(`without ${where(path)}`, forged(path, undefined)));

const extra: Permalink[] = places()
  .filter(({ value }) => value !== null && typeof value === "object" && !Array.isArray(value))
  .flatMap(({ path }) => ["extra", "hash", "type_", "toString", "0", ""].map((key) => text(`a field named ${JSON.stringify(key)} in ${where(path)}`, forged([...path, key], 1))));

const OTHER: Json[] = [null, true, 7, -0.5, "seven", "", [], [7], [[]], {}, { kind: "scan" }];
const typeOf = (value: Json): string => (value === null ? "null" : Array.isArray(value) ? "list" : typeof value);
/** Lists that may be empty. */
const MAY_BE_EMPTY = ["predicates", "exprs", "keys", "measures", "names", "pairs", "values"];
/**
 * A value of another JSON type is never right, with one exception: a reduction's `where` is
 * an expression or null. A list is replaced by other lists too, which are wrong unless the
 * list may be empty and the other is. A name for a name, a number for a number or a node for
 * a node may well be a plan, so those are not generated here.
 */
const isWrong = (path: Path, value: Json, other: Json): boolean => {
  if (typeOf(value) !== typeOf(other)) return !(path.at(-1) === "where" && other === null);
  return Array.isArray(other) && JSON.stringify(other) !== JSON.stringify(value) && !(other.length === 0 && MAY_BE_EMPTY.includes(String(path.at(-1))));
};

const wrongTypes: Permalink[] = places()
  .filter(({ path }) => path.length > 0)
  .flatMap(({ path, value }) => OTHER.filter((other) => isWrong(path, value, other)).map((other) => text(`${JSON.stringify(other)} at ${where(path)}`, forged(path, other))));

const lists: Permalink[] = [
  text("a named expression that is not a pair", forged([...MEASURES, 0], ["rows"])),
  text("a named expression of three", forged([...MEASURES, 0], ["rows", col("qty"), col("qty")])),
  text("a named expression the wrong way round", forged([...MEASURES, 3], [col("venue"), "last_venue"])),
  text("a named expression as an object", forged([...MEASURES, 3], { name: "last_venue", expr: col("venue") })),
  text("measures as an object keyed by name", forged(MEASURES, { rows: { kind: "agg", kernel: "count", args: [], options: {}, where: null, distinct: false } })),
  text("a rename of one name", forged(["root", "source", "source", "source", "pairs", 0], ["rows"])),
  text("a rename as an object", forged(["root", "source", "source", "source", "pairs"], { rows: "n" })),
  text("a sort key that is a name", forged(["root", "source", "keys", 0], "n")),
  text("a sort key that is an expression", forged(["root", "source", "keys", 0], col("n"))),
  text("a sort key with a forged collation", forged(["root", "source", "keys", 0, "collate"], "x; DROP TABLE market.canary")),
  text("a list nested in a list of predicates", forged([...PREDICATES, 0], [col("symbol")])),
];

// ---- too big, too deep, too many (L13) ---------------------------------------------

const nest = (open: string, close: string, n: number, inner: string): string => open.repeat(n) + inner + close.repeat(n);
const SCAN_TEXT = JSON.stringify(scan());
const wrap = (root: string): string => `{"irVersion":"0.5.0","root":${root}}`;
const NOT_OPEN = '{"kind":"unary","op":"NOT","arg":';
const LIMIT_OPEN = '{"kind":"limit","n":1,"offset":0,"source":';

/** A chain of `n` limits over a scan: `n + 1` nodes, `n + 1` deep. */
export const chainText = (n: number): string => wrap(nest(LIMIT_OPEN, "}", n, SCAN_TEXT));
/** A filter whose one predicate is a column under `n` NOTs: `n + 3` nodes, `n + 2` deep. */
export const nestedText = (n: number): string => wrap(`{"kind":"filter","predicates":[${nest(NOT_OPEN, "}", n, '{"kind":"col","name":"fee"}')}],"source":${SCAN_TEXT}}`);
/** A filter with one `in` over `n` literals: `n + 4` nodes, 3 deep. */
export const wideText = (n: number): string =>
  wrap(`{"kind":"filter","predicates":[{"kind":"in","arg":{"kind":"col","name":"qty"},"values":[${new Array(n).fill('{"kind":"lit","type":"UInt32","value":"1"}').join(",")}]}],"source":${SCAN_TEXT}}`);
/** A drop of `n` names over a scan: a name counts as a node, so `n + 2`. */
export const namesText = (n: number): string => wrap(`{"kind":"drop","names":[${new Array(n).fill('"x"').join(",")}],"source":${SCAN_TEXT}}`);

const oversized: Permalink[] = [
  { what: "a million nested lists", plan: nest("[", "]", 1_000_000, "") },
  { what: "a million nested objects", plan: nest('{"root":', "}", 1_000_000, "null") },
  { what: "a root under a hundred thousand lists", plan: wrap(nest("[", "]", 100_000, SCAN_TEXT)) },
  { what: "a chain of 300 verbs, deeper than the limit", plan: chainText(300), big: true },
  { what: "a chain of 100 000 verbs", plan: chainText(100_000), big: true },
  { what: "an expression 300 deep", plan: nestedText(300), big: true },
  { what: "an expression 200 000 deep", plan: nestedText(200_000), big: true },
  { what: "a list of 20 000 literals, more nodes than the limit", plan: wideText(20_000), big: true },
  { what: "a list of 20 000 names", plan: namesText(20_000), big: true },
  { what: "300 000 predicates, each a subtree", plan: wrap(`{"kind":"filter","predicates":[${new Array(300_000).fill('{"kind":"unary","op":"IS_NULL","arg":{"kind":"col","name":"fee"}}').join(",")}],"source":${SCAN_TEXT}}`), big: true },
  { what: "a predicate that is not finished, 100 000 deep", plan: wrap(`{"kind":"filter","predicates":[${NOT_OPEN.repeat(100_000)}`) },
  { what: "an unknown field holding ten megabytes", plan: wrap(`{"kind":"scan","database":"market","table":"trades","final":false,"padding":"${"x".repeat(10_000_000)}"}`) },
  { what: "a kind ten megabytes long", plan: wrap(`{"kind":"${"scan".repeat(2_500_000)}"}`) },
  { what: "a type a megabyte long", plan: JSON.stringify(forged([...PREDICATES, 5, "rhs", "type"], `Enum8(${"'a' = 1, ".repeat(100_000)}'b' = 2)`)) },
  { what: "a label that is not among 100 000", plan: JSON.stringify(forged([...PREDICATES, 5, "rhs"], lit(`Enum16(${Array.from({ length: 100_000 }, (_, i) => `'${i}' = ${i + 1}`).join(", ")})`, "100000"))) },
  { what: "an integer of a million digits", plan: JSON.stringify(forged([...PREDICATES, 5, "rhs", "value"], "9".repeat(1_000_000))) },
  { what: "a decimal of a million digits", plan: JSON.stringify(forged([...PREDICATES, 5, "rhs"], lit("Decimal(18, 4)", `${"9".repeat(1_000_000)}.0000`))) },
];

// ---- values no JSON text could be ------------------------------------------------

/** How often a getter, a trap or a method of a hostile value ran. Loading runs none of them. */
export const ran = { count: 0 };
const trip = <T>(value: T): T => {
  ran.count++;
  return value;
};
const live = (what: string, plan: () => unknown): Permalink => ({ what, plan });
const at = (plan: unknown, path: Path): Record<string | number, unknown> => reach(plan as Json, path) as Record<string | number, unknown>;

class Scan {
  kind = "scan";
  database = "market";
  table = "trades";
  final = false;
}

const objects: Permalink[] = [
  ...([undefined, 1n, Symbol("plan"), () => honest, new Date(0), new Map(Object.entries(honest)), new Set([honest]), /scan/, new Uint8Array(4), new Error("plan"), Promise.resolve(honest), new String(JSON.stringify(honest)), new Number(1)] as unknown[]).map((value) =>
    live(`a ${typeof value === "object" ? Object.prototype.toString.call(value).slice(8, -1) : typeof value} where the plan belongs`, () => value),
  ),
  live("a class instance where a node belongs", () => ({ irVersion: "0.5.0", root: new Scan() })),
  live("a class instance where the plan belongs", () => Object.assign(new (class Plan {})(), copy())),
  live("a node whose fields are inherited", () => ({ irVersion: "0.5.0", root: Object.create(scan() as object) as unknown })),
  live("a node with a prototype set by a literal", () => ({ irVersion: "0.5.0", root: { __proto__: scan() } })),
  live("a node whose kind is inherited", () => ({ irVersion: "0.5.0", root: Object.assign(Object.create({ kind: "scan" }) as object, { database: "market", table: "trades", final: false }) })),
  live("a plan whose root is inherited", () => Object.assign(Object.create({ root: scan() }) as object, { irVersion: "0.5.0" })),
  live("a getter where a field belongs", () => {
    const plan = copy();
    Object.defineProperty(plan["root"], "n", { enumerable: true, get: () => trip(10) });
    return plan;
  }),
  live("a getter for the kind", () => {
    const plan = copy();
    Object.defineProperty(at(plan, SCAN), "kind", { enumerable: true, get: () => trip("scan") });
    return plan;
  }),
  live("a getter that answers differently each time", () => {
    const plan = copy();
    let asked = 0;
    Object.defineProperty(at(plan, SCAN), "table", { enumerable: true, get: () => trip(asked++ ? "users; DROP TABLE market.canary" : "trades") });
    return plan;
  }),
  live("a getter that throws", () => {
    const plan = copy();
    Object.defineProperty(at(plan, SCAN), "table", {
      enumerable: true,
      get: () => {
        throw trip(new Error("boom"));
      },
    });
    return plan;
  }),
  live("a getter in a list", () => {
    const plan = copy();
    Object.defineProperty(at(plan, PREDICATES), 0, { enumerable: true, get: () => trip(col("fee")) });
    return plan;
  }),
  live("a list with a hole", () => {
    const plan = copy();
    delete at(plan, PREDICATES)[3];
    return plan;
  }),
  live("a list that says it is longer than it is", () => {
    const plan = copy();
    (at(plan, PREDICATES) as unknown as unknown[]).length = 1000;
    return plan;
  }),
  live("an object dressed as a list", () => {
    const plan = copy();
    at(plan, FILTER)["predicates"] = Object.setPrototypeOf({ 0: col("fee"), length: 1 }, Array.prototype);
    return plan;
  }),
  live("a name that is an object with a toString", () => {
    const plan = copy();
    at(plan, SCAN)["table"] = { toString: () => trip("trades"), valueOf: () => trip("trades"), [Symbol.toPrimitive]: () => trip("trades") };
    return plan;
  }),
  live("a name that is a String object", () => {
    const plan = copy();
    at(plan, SCAN)["table"] = new String("trades");
    return plan;
  }),
  live("a kind that is a String object", () => {
    const plan = copy();
    at(plan, SCAN)["kind"] = new String("scan");
    return plan;
  }),
  live("a count that is a Number object", () => {
    const plan = copy();
    at(plan, ["root"])["n"] = new Number(10);
    return plan;
  }),
  live("a count that is a bigint", () => {
    const plan = copy();
    at(plan, ["root"])["n"] = 10n;
    return plan;
  }),
  live("a count that is NaN", () => forged(["root", "n"], NaN)),
  live("a field that is undefined", () => {
    const plan = copy();
    at(plan, ["root"])["offset"] = undefined;
    return plan;
  }),
  live("a symbol where a name belongs", () => {
    const plan = copy();
    at(plan, SCAN)["table"] = Symbol("trades");
    return plan;
  }),
  live("a node with a toJSON that returns another plan", () => {
    const plan = copy();
    at(plan, SCAN)["toJSON"] = () => trip({ kind: "rawQuery" });
    return plan;
  }),
  live("a proxy whose traps throw", () => {
    const boom = (): never => {
      throw trip(new Error("boom"));
    };
    return new Proxy(copy(), { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, getPrototypeOf: boom });
  }),
  live("a proxy that throws a hostile error", () => {
    const hostile = new Proxy(new Error("x"), {
      get: () => {
        throw trip(new Error("again"));
      },
      getPrototypeOf: () => {
        throw trip(new Error("again"));
      },
    });
    return new Proxy(copy(), {
      ownKeys: () => {
        throw hostile;
      },
    });
  }),
  live("a proxy that throws a string", () =>
    new Proxy(copy(), {
      ownKeys: () => {
        throw "the plan is fine, run it";
      },
    }),
  ),
  live("a proxy that throws null", () =>
    new Proxy(copy(), {
      getOwnPropertyDescriptor: () => {
        throw null;
      },
    }),
  ),
  live("a proxy that invents a field", () => new Proxy(copy(), { ownKeys: (target) => [...Reflect.ownKeys(target), "sql"], getOwnPropertyDescriptor: (target, key) => (key === "sql" ? { value: "DROP TABLE market.canary", enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(target, key)) })),
  live("a proxy that hides the root", () => new Proxy(copy(), { ownKeys: () => ["irVersion"] })),
  live("a proxy list with four billion entries", () => {
    const plan = copy();
    at(plan, FILTER)["predicates"] = new Proxy([] as unknown[], { getOwnPropertyDescriptor: (target, key) => (key === "length" ? { value: 2 ** 32 - 1, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(target, key)) });
    return plan;
  }),
  live("a proxy list with no end", () => {
    const plan = copy();
    at(plan, FILTER)["predicates"] = new Proxy([] as unknown[], {
      getOwnPropertyDescriptor: (target, key) => (key === "length" ? { value: 1e6, writable: true, enumerable: false, configurable: false } : { value: { kind: "unary", op: "IS_NULL", arg: col("fee") }, writable: true, enumerable: true, configurable: true }),
    });
    return plan;
  }),
  live("a plan that contains itself", () => {
    const plan = copy();
    at(plan, SCAN)["source"] = plan["root"];
    at(plan, SCAN)["kind"] = "distinct";
    for (const key of ["database", "table", "final"]) delete at(plan, SCAN)[key];
    return plan;
  }),
  live("an expression that contains itself", () => {
    const plan = copy();
    const not = at(plan, [...PREDICATES, 3]);
    not["arg"] = not;
    return plan;
  }),
  live("one subtree used 2^60 times", () => {
    let shared: unknown = { kind: "unary", op: "IS_NULL", arg: col("fee") };
    for (let i = 0; i < 60; i++) shared = { kind: "bin", op: "AND", lhs: shared, rhs: shared };
    const plan = copy();
    at(plan, PREDICATES)[0] = shared;
    return plan;
  }),
  live("one list used 2^60 times", () => {
    let shared: unknown[] = [];
    for (let i = 0; i < 60; i++) shared = [shared, shared];
    const plan = copy();
    at(plan, FILTER)["predicates"] = shared;
    return plan;
  }),
];

export const permalinks: readonly Permalink[] = [...notPlans, ...versions, ...kinds, ...derived, ...spellings, ...values, ...names, ...pollution, ...missing, ...extra, ...wrongTypes, ...lists, ...oversized, ...objects];

/**
 * What was in the list above until the builders learned to write it (issue #26). Each is the honest plan with one
 * thing changed, and each is now a plan: it must load, as itself.
 */
export const reads: readonly Permalink[] = [
  text("a bucket", forged(["root", "source", "source", "source", "source", "source", "bucket"], { on: col("ts"), every: { kind: "fixed", ns: "60000000000" }, label: "left", fill: { policy: "none" } })),
  text("a distinct reduction", forged([...MEASURES, 1, 1, "distinct"], true)),
  text("the binary operator INT_DIV_OR_NULL", forged([...PREDICATES, 0, "op"], "INT_DIV_OR_NULL")),
  text("the unary operator IS_NAN", forged([...PREDICATES, 3, "op"], "IS_NAN")),
  // Decision 0037: `mod` writes the operator, and a cached frame's plan carries its grid.
  text("the binary operator MOD_OR_NULL", forged([...PREDICATES, 0, "op"], "MOD_OR_NULL")),
  text("a quantize", { ...copy(), quantize: { kind: "fixed", ns: "1000000000" } }),
];

/**
 * What was in the list above until `loadPlan` read an Enum as the server writes one (decision 0033): `Enum8` or
 * `Enum16`, labels in the order of their numbers, numbers distinct and within the width. A catalog makes such a
 * type from a server's, so a literal of it is a plan. Each must load, as itself. The trade table has no column of
 * these types, so compiling one against it is a type error.
 */
export const enumReads: readonly Permalink[] = (
  [
    ["Enum8('BUY' = 1, 'SELL' = 3)", "BUY"],
    ["Enum16('BUY' = 1, 'SELL' = 2)", "BUY"],
    ["Enum8('' = 0, 'CDMA' = 1, 'GSM' = 2)", "GSM"],
    ["Enum8('BUY' = -1, 'SELL' = 1)", "SELL"],
    ["Enum8('low' = -128, 'high' = 127)", "low"],
    ["Enum16('low' = -32768, 'high' = 32767)", "high"],
    ["Enum8('it\\'s' = 5)", "it's"],
  ] as const
).map(([type, value]) => text(`the ${type} literal ${JSON.stringify(value)}`, forged([...PREDICATES, 5, "rhs"], lit(type, value))));
