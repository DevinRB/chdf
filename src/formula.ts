// The formula surface (spec §5.4, decision 0059): `expr` reads a formula and builds, with the fluent methods, the tree its
// fluent form builds. The grammar is spec/expr.ebnf, and test/expr.test.ts holds this parser to it on spec/expr.corpus.
//
//   - A bare name is a column of the frame whose callback is running, with its type, so a literal beside it takes that
//     type (S23). Outside a callback a name has no type yet, and pass 1 gives it one; in a join's condition it names no
//     side. An interpolation splices in an expression, or is a value exactly as a method is given one.
//   - Operators are the methods they stand for: or, and, not, = != < <= > >=, + - * / %, a minus, ^.
//   - A call is a built-in, its receiver first (`str.lower(name)`), or `fn.<name>`. Anything else is E-NAME. A formula
//     the grammar does not read is E-TYPE, with where.
//
// Recursive descent, its depth held to MAX_DEPTH, the deepest plan loadPlan reads by default (L13).

import { ident } from "./classify.ts";
import { ChdfError, fail, nearest } from "./errors.ts";
import { BUILTINS, Ex, NOW, Placeholder, attachDeferred, count, defer, interpolated, isBool, isDeferred, lit, multiBuiltin, nullLit, resolveDeferred, serverCall, type FormulaScope, type Grain } from "./expr.ts";
import { MAX_DEPTH } from "./load.ts";
import { ANY, BOOL, nullable, t } from "./types.ts";

type Names = Readonly<Record<string, unknown>>;
/** A join's condition: two frames, so a bare name says no side. */
export const JOINED = Symbol("joined");
const scopes: (Names | typeof JOINED)[] = [];
/** `fn()` with the names a formula reads in it: the one frame's, or none in a join's condition. */
export function within<T>(rows: readonly Names[], fn: () => T): T {
  scopes.push(rows.length === 1 ? rows[0]! : JOINED);
  try {
    return fn();
  } finally {
    scopes.pop();
  }
}

/** The §5.3 reductions callable inside a formula, in the order of spec/expr.ebnf (decision 0081). */
export const REDUCTIONS: readonly string[] = Object.freeze([
  "count", "sum", "sumOrNull", "mean", "min", "max", "nunique", "quantile", "median",
  "std", "var", "cov", "corr", "wavg", "first", "last", "argMax", "argMin",
  "groupArray", "groupUniqArray", "stringAgg", "any", "anyLast",
]);
const REDUCTION_SET = new Set(REDUCTIONS);
const NULL_HELPERS = new Set(["isNull", "notNull", "fillNull"]);

interface Token {
  readonly kind: "num" | "str" | "name" | "quoted" | "dotted" | "word" | "op" | "value" | "end";
  readonly text: string;
  /** Where it begins in the formula as `shown` writes it, from 0. */
  readonly at: number;
  /** Whether white space stands just before it. */
  readonly space: boolean;
  /** Of a value: which. */
  readonly index?: number;
}
/** The formula as a tree: what the grammar reads, and nothing built yet. */
export type Formula =
  | { readonly kind: "num" | "str" | "bool" | "null" | "name"; readonly text: string; readonly at: number }
  | { readonly kind: "value"; readonly index: number; readonly at: number }
  | { readonly kind: "call" | "op"; readonly name: string; readonly args: readonly Formula[]; readonly at: number };

const WORDS = new Set(["and", "or", "not", "true", "false", "null"]);
const OPS = ["<=", ">=", "!=", "=", "<", ">", "+", "-", "*", "/", "%", "^", "(", ")", ","];
const COMPARE = new Set(["=", "!=", "<", "<=", ">", ">="]);
const WHITE = /[ \t\n\r]/;
const START = /[\p{L}_]/u;
const PART = /[\p{L}0-9_]/u;
const NUMBER = /^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;
const FN = /^fn\.[\p{L}_][\p{L}0-9_]*$/u;
/** A formula as text, each interpolation shown where it stands. */
const shown = (strings: readonly string[]): string => strings.join("${…}");

/** The tokens of a formula: its text segments, with one value between each two. */
function tokens(strings: readonly string[]): Token[] {
  const out: Token[] = [];
  const whole = shown(strings);
  let at = 0;
  let space = true;
  const push = (kind: Token["kind"], text: string, from: number, index?: number): void => {
    out.push({ kind, text, at: from, space, ...(index === undefined ? {} : { index }) });
    space = false;
  };
  strings.forEach((text, segment) => {
    if (segment > 0) {
      push("value", "${…}", at, segment - 1);
      at += 4;
    }
    for (let i = 0; i < text.length; ) {
      const c = text[i]!;
      const from = at + i;
      if (WHITE.test(c)) {
        space = true;
        i++;
      } else if (c === "'" || c === '"') {
        let value = "";
        let j = i + 1;
        for (;;) {
          if (j >= text.length) fail("E-TYPE", `Formula ${JSON.stringify(whole)} has an unclosed ${c === "'" ? "string literal" : "quoted identifier"} at character ${from + 1} (spec §5.4).`, { suggestion: `Close it with ${c} (escape a literal ${c} as ${c}${c}).` });
          if (text[j] === c && text[j + 1] === c) (value += c), (j += 2);
          else if (text[j] === c) break;
          else value += text[j++];
        }
        push(c === "'" ? "str" : "quoted", value, from);
        i = j + 1;
      } else if (NUMBER.test(text.slice(i))) {
        const number = NUMBER.exec(text.slice(i))![0];
        push("num", number, from);
        i += number.length;
      } else if (START.test(c)) {
        let j = i + 1;
        while (j < text.length && (PART.test(text[j]!) || (text[j] === "." && START.test(text[j + 1] ?? "")))) j++;
        const word = text.slice(i, j);
        push(word.includes(".") ? "dotted" : WORDS.has(word) ? "word" : "name", word, from);
        i = j;
      } else {
        const op = OPS.find((one) => text.startsWith(one, i));
        if (op === undefined) fail("E-TYPE", `Formula ${JSON.stringify(whole)} contains unexpected character ${JSON.stringify(c)} at character ${from + 1} (spec §5.4).`, /[!&|]/.test(c) ? { suggestion: "Use the keywords not, and, or separated by spaces." } : {});
        push("op", op!, from);
        i += op!.length;
      }
    }
    at += text.length;
  });
  out.push({ kind: "end", text: "end of formula", at, space: true });
  return out;
}

/** The tree of a formula, as spec/expr.ebnf reads it (decision 0059, 0081). */
export function parseFormula(strings: readonly string[]): Formula {
  const list = tokens(strings);
  let k = 0;
  let depth = 0;
  const peek = (): Token => list[k]!;
  const is = (text: string, kind: Token["kind"] = "op"): boolean => peek().kind === kind && peek().text === text;
  const wrong = (why: string, suggestion = "Check the formula syntax in spec/expr.ebnf.", at = peek().at): never =>
    fail("E-TYPE", `Formula ${JSON.stringify(shown(strings))} ${why} at character ${at + 1} (spec §5.4).`, { suggestion });
  const nested = <T>(fn: () => T): T => {
    if (++depth > MAX_DEPTH) wrong(`exceeds maximum nesting depth of ${MAX_DEPTH}`);
    const made = fn();
    depth--;
    return made;
  };
  /** A keyword stands between spaces: one after it always, and one before it unless it begins a negation. */
  const keyword = (text: string, before: boolean): number | undefined => {
    if (!is(text, "word")) return undefined;
    const { at } = peek();
    if (before && !peek().space) wrong(`requires a space before ${text}`);
    k++;
    if (!peek().space) wrong(`requires a space after ${text}`);
    return at;
  };
  const op = (name: string, at: number, ...args: Formula[]): Formula => ({ kind: "op", name, args, at });
  const binary = (next: () => Formula, word: string): Formula => {
    let left = next();
    for (let at; (at = keyword(word, true)) !== undefined; ) left = op(word, at, left, next());
    return left;
  };
  const left = (next: () => Formula, ...ops: string[]): Formula => {
    let made = next();
    while (ops.some((one) => is(one))) {
      const { text, at } = list[k++]!;
      made = op(text, at, made, next());
    }
    return made;
  };
  const disjunction = (): Formula => binary(conjunction, "or");
  const conjunction = (): Formula => binary(negation, "and");
  const negation = (): Formula => {
    const at = keyword("not", false);
    return at === undefined ? comparison() : op("not", at, nested(negation));
  };
  const comparison = (): Formula => {
    const first = sum();
    if (!(peek().kind === "op" && COMPARE.has(peek().text))) return first;
    const { text, at } = list[k++]!;
    if (is("=")) wrong("uses '==' instead of '='", "Use '=' for equality.");
    const second = sum();
    if (peek().kind === "op" && COMPARE.has(peek().text)) wrong("chains multiple comparisons", "Combine comparisons with 'and', e.g. a < b and b < c.");
    return op(text, at, first, second);
  };
  const sum = (): Formula => left(product, "+", "-");
  const product = (): Formula => left(unary, "*", "/", "%");
  const unary = (): Formula => {
    if (!is("-")) return power();
    const { at } = list[k++]!;
    return op("neg", at, nested(unary));
  };
  const power = (): Formula => {
    const base = primary();
    if (!is("^")) return base;
    const { at } = list[k++]!;
    return op("^", at, base, nested(unary));
  };
  const primary = (): Formula => {
    const token = peek();
    const { at } = token;
    if (token.kind === "num" || token.kind === "str") return k++, { kind: token.kind, text: token.text, at };
    if (token.kind === "value") return k++, { kind: "value", index: token.index!, at };
    if (token.kind === "quoted") return k++, { kind: "name", text: token.text, at };
    if (token.kind === "word" && (token.text === "true" || token.text === "false")) return k++, { kind: "bool", text: token.text, at };
    if (token.kind === "word" && token.text === "null") return k++, { kind: "null", text: token.text, at };
    if (is("(")) {
      k++;
      const inner = nested(disjunction);
      if (!is(")")) wrong(`has unexpected ${peek().text} where ')' was expected`);
      k++;
      return inner;
    }
    if (token.kind !== "name" && token.kind !== "dotted") return wrong(token.kind === "end" ? "ended where a value was expected" : `has unexpected ${token.text} where a value was expected`);
    k++;
    if (!is("(")) {
      if (token.kind === "dotted") wrong(`uses member access ${token.text}, which is not supported in formulas`, "Pass the receiver as the first argument (e.g. str.lower(name)), or quote column names containing dots.", at);
      return { kind: "name", text: token.text, at };
    }
    if (!Object.hasOwn(BUILTINS, token.text) && !REDUCTION_SET.has(token.text) && !NULL_HELPERS.has(token.text) && token.text !== "now" && !FN.test(token.text)) {
      const near = nearest(token.text, [...Object.keys(BUILTINS), ...REDUCTIONS, ...NULL_HELPERS, "now"]);
      fail("E-NAME", `Formula ${JSON.stringify(shown(strings))} calls unknown function ${token.text} at character ${at + 1} (spec §5.4).`, {
        suggestion: `${near ? `Did you mean ${near}? ` : ""}Call expression methods on the result (expr\`x\`.${token.text}()), or prefix server functions with fn.${token.text}.`,
      });
    }
    k++;
    const args = nested(() => {
      const made: Formula[] = [];
      if (!is(")")) for (made.push(disjunction()); is(","); k++, made.push(disjunction()));
      return made;
    });
    if (!is(")")) wrong(`has unexpected ${peek().text} where ',' or ')' was expected`);
    k++;
    return { kind: "call", name: token.text, args, at };
  };
  if (peek().kind === "end") wrong("is empty");
  const tree = disjunction();
  if (peek().kind !== "end") wrong(`has unexpected trailing token ${peek().text}`);
  return tree;
}

/** A part of a formula while it is built: an expression, or a value as a method is given one, a number by its text. */
type Part = Ex | { readonly value: unknown; readonly text?: string };
type Methods = Record<string, (...args: unknown[]) => Ex>;
const METHOD: Readonly<Record<string, string>> = { or: "or", and: "and", "=": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge", "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod", "^": "pow" };
/** A comparison with its sides exchanged. */
const TURNED: Readonly<Record<string, string>> = { "=": "eq", "!=": "ne", "<": "gt", "<=": "ge", ">": "lt", ">=": "le" };

/** A number as a method is given one: its exact text beside a decimal (S23), a bigint past 2^53, else a number. */
function number(text: string, decimal: boolean): unknown {
  if (decimal) return text;
  if (/[.eE]/.test(text)) return Number(text);
  const n = BigInt(text);
  return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
}
const valueOf = (part: Exclude<Part, Ex>, beside?: Ex): unknown => (part.text === undefined ? part.value : number(part.text, beside?.rt.kind === "decimal"));
/** A value with nothing typed beside it: a literal of its own type, as an argument of fn is (decision 0055). */
const alone = (part: Part, what: string): Ex => (part instanceof Ex ? part : interpolated(valueOf(part), what));

/** Delegate a §5.3 reduction call inside a formula directly to its fluent builder (decision 0081). */
function buildReduction(name: string, args: readonly Part[]): Ex {
  if (name === "count") {
    if (args.length === 0) return count();
    if (args.length === 1) return alone(args[0]!, "The argument of count").count();
    return fail("E-TYPE", "count takes at most one argument in a formula (spec §5.4).");
  }
  if (name === "quantile") {
    if (args.length !== 2) return fail("E-TYPE", "quantile takes an expression and a level in a formula: quantile(x, 0.95) (spec §5.4).");
    if (args[1] instanceof Ex) return fail("E-TYPE", "The quantile level must be a number from 0 to 1, not an expression (spec §5.4).");
    return alone(args[0]!, "The first argument of quantile").quantile(valueOf(args[1]!) as number);
  }
  if (name === "std" || name === "var") {
    if (args.length < 1 || args.length > 2) return fail("E-TYPE", `${name} takes one expression and an optional ddof (0 or 1) in a formula (spec §5.4).`);
    const target = alone(args[0]!, `The argument of ${name}`) as unknown as Methods;
    if (args.length === 1) return target[name]!();
    if (args[1] instanceof Ex) return fail("E-TYPE", "ddof must be 0 or 1, not an expression (spec §5.4).");
    return target[name]!({ ddof: valueOf(args[1]!) });
  }
  if (name === "cov") {
    if (args.length < 2 || args.length > 3) return fail("E-TYPE", "cov takes two expressions and an optional ddof (0 or 1) in a formula (spec §5.4).");
    const a = alone(args[0]!, "The first argument of cov");
    const b = alone(args[1]!, "The second argument of cov");
    if (args.length === 2) return a.cov(b);
    if (args[2] instanceof Ex) return fail("E-TYPE", "ddof must be 0 or 1, not an expression (spec §5.4).");
    return a.cov(b, { ddof: valueOf(args[2]!) });
  }
  if (name === "corr" || name === "wavg") {
    if (args.length !== 2) return fail("E-TYPE", `${name} takes two expressions in a formula (spec §5.4).`);
    const a = alone(args[0]!, `The first argument of ${name}`) as unknown as Methods;
    const b = alone(args[1]!, `The second argument of ${name}`);
    return a[name]!(b);
  }
  if (name === "argMax" || name === "argMin") {
    if (args.length < 2) return fail("E-TYPE", `${name} takes a value expression and at least one key expression in a formula (spec §5.4).`);
    const a = alone(args[0]!, `The first argument of ${name}`) as unknown as Methods;
    const keys = args.slice(1).map((part, i) => alone(part, `Key ${i + 1} of ${name}`));
    return a[name]!(keys.length === 1 ? keys[0]! : keys);
  }
  if (name === "stringAgg") {
    if (args.length !== 2) return fail("E-TYPE", "stringAgg takes an expression and a separator string in a formula (spec §5.4).");
    const a = alone(args[0]!, "The first argument of stringAgg") as unknown as { stringAgg(sep: unknown): Ex };
    if (args[1] instanceof Ex) return fail("E-TYPE", "stringAgg separator must be a string literal, not an expression (spec §5.4).");
    return a.stringAgg(valueOf(args[1]!));
  }
  if (args.length !== 1) return fail("E-TYPE", `${name} takes one expression in a formula (spec §5.4).`);
  return (alone(args[0]!, `The argument of ${name}`) as unknown as Methods)[name]!();
}

function hasUnbound(node: Formula, values: readonly unknown[]): boolean {
  if (node.kind === "name") return true;
  if (node.kind === "value") return isDeferred(values[node.index]);
  if (node.kind === "call" || node.kind === "op") return node.args.some((arg) => hasUnbound(arg, values));
  return false;
}

function hasReduction(node: Formula, values: readonly unknown[]): boolean {
  if (node.kind === "call") return REDUCTION_SET.has(node.name) || node.args.some((arg) => hasReduction(arg, values));
  if (node.kind === "value") {
    const v = values[node.index];
    return v instanceof Ex && v.grain === "agg";
  }
  if (node.kind === "op") return node.args.some((arg) => hasReduction(arg, values));
  return false;
}

/** Evaluate a parsed formula tree against `scope` (a frame's columns, JOINED, or undefined). */
function evalFormula(tree: Formula, whole: string, values: readonly unknown[], scope: FormulaScope, predicate: boolean): Ex {
  const what = `Formula ${whole}`;
  const column = (name: string): Ex => {
    if (scope === undefined) return new Ex(Object.freeze({ kind: "col", name: ident(name) }), "row", ANY, false);
    if (scope === JOINED) return fail("E-NAME", `Column ${JSON.stringify(name)} in join condition formula ${whole} does not specify left or right side.`, { suggestion: "Interpolate the column from its side: ${l.x} or ${r.x}." });
    const cols = scope as Names;
    if (Object.hasOwn(cols, name) && cols[name] instanceof Ex) return cols[name] as Ex;
    const near = nearest(name, Object.keys(cols));
    return fail("E-NAME", `${what} references unknown column ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
  };
  // The tree is no deeper than parseFormula allows, so building it by recursion is bounded (L13).
  const build = (node: Formula): Part => {
    switch (node.kind) {
      case "num": return { value: undefined, text: node.text };
      case "str": return { value: node.text };
      case "bool": return { value: node.text === "true" };
      case "null": return { value: null };
      case "value": {
        const raw = resolveDeferred(values[node.index], scope);
        return raw instanceof Ex ? raw : { value: raw };
      }
      case "name": return column(node.text);
      case "call": {
        const args = node.args.map(build);
        if (node.name.startsWith("fn.")) return serverCall(node.name.slice(3), args.map((arg) => (arg instanceof Ex ? arg : valueOf(arg))), false);
        if (REDUCTION_SET.has(node.name)) return buildReduction(node.name, args);
        if (node.name === "now") {
          if (args.length !== 0) return fail("E-TYPE", `now() takes no arguments, got ${args.length}.`);
          return NOW;
        }
        if (node.name === "isNull" || node.name === "notNull") {
          if (args.length !== 1) return fail("E-TYPE", `${node.name} takes one expression in a formula (spec §5.4).`);
          return (alone(args[0]!, `The argument of ${node.name}`) as unknown as Methods)[node.name]!();
        }
        const isNullPart = (p: Part): boolean => !(p instanceof Ex) && p.text === undefined && p.value === null;
        if (node.name === "fillNull") {
          if (args.length !== 2) return fail("E-TYPE", "fillNull takes an expression and a fallback value in a formula: fillNull(x, 0) (spec §5.4).");
          const a0 = args[0]!, fb = args[1]!;
          const a0Null = isNullPart(a0);
          const fbNull = isNullPart(fb);
          if (a0Null && fbNull) return fail("E-TYPE", "NULL in fillNull requires an explicit type (S23). Write lit(null, type).");
          if (a0Null) {
            const right = alone(fb, "The second argument of fillNull");
            if (right.rt.kind === "any") return fail("E-TYPE", "Cannot type NULL literal beside column of type unknown (S23).");
            return nullLit(right.rt, "lit").fillNull(right);
          }
          const target = alone(a0, "The first argument of fillNull");
          if (fbNull) {
            if (target.rt.kind === "any") return fail("E-TYPE", "Cannot type NULL literal beside column of type unknown (S23).");
            return target.fillNull(nullLit(target.rt, "lit"));
          }
          return target.fillNull(fb instanceof Ex ? fb : valueOf(fb, target));
        }
        if (node.name === "coalesce" || node.name === "greatest" || node.name === "least") {
          const firstEx = args.find((a): a is Ex => a instanceof Ex);
          if (!firstEx) return fail("E-TYPE", `${node.name}() requires at least one column or expression argument.`);
          const mapped = args.map((arg) => (arg instanceof Ex ? arg : isNullPart(arg) ? null : valueOf(arg, firstEx)));
          return multiBuiltin(node.name, mapped);
        }
        const name = node.name as keyof typeof BUILTINS;
        if (name === "arr.map" || name === "arr.filter" || name === "arr.exists" || name === "arr.all") return fail("E-TYPE", `${name} requires a callback function, which cannot be written inside a formula (spec §5.4).`, { suggestion: `Call it on the expression instead: expr\`xs\`.${name}((x) => ...).` });
        const [receiver, ...rest] = args;
        if (receiver === undefined) return fail("E-TYPE", `${name} requires its receiver as the first argument in a formula: ${name}(x${BUILTINS[name].args.length ? ", ..." : ""}).`);
        const recvVal = name === "str.concat" && !(receiver instanceof Ex) ? valueOf(receiver) : undefined;
        const on = (
          name === "str.concat" && !(receiver instanceof Ex) && (typeof recvVal === "string" || recvVal === null)
            ? recvVal === null
              ? nullLit(t.String.rt, "lit")
              : new Ex(lit(recvVal, t.String.rt), "row", t.String.rt, false)
            : alone(receiver, `The receiver of ${name}`)
        ) as unknown as Record<string, Methods>;
        const [space, method] = name.includes(".") ? (name.split(".") as [string, string]) : [undefined, name];
        const given = rest.map((arg) => {
          if (arg instanceof Ex) return arg;
          const v = valueOf(arg);
          if (name === "str.concat" && v === null) return nullLit(t.String.rt, "lit");
          return v;
        });
        if (name === "dt.parse") {
          const [tzArg, formatArg] = given;
          const opts = {
            ...(tzArg !== undefined ? { tz: tzArg } : {}),
            ...(formatArg !== undefined ? { format: formatArg } : {}),
          };
          return Object.keys(opts).length ? (on[space!]![method!]!(opts)) : (on[space!]![method!]!());
        }
        // A built-in's zone is its last argument, where it takes one: dt.floor(ts, '1h', 'UTC'), dt.year(ts, 'UTC'), dt.format(ts, fmt, 'UTC'), dt.diff(a, b, 'mo', 'UTC'), addMonths(ts, 1, 'UTC').
        const before =
          name === "dt.diff"
            ? 2
            : name === "dt.floor" || name === "dt.format" || name === "addMonths" || name === "addDays" || name === "addYears" || name === "addWeeks"
              ? 1
              : 0;
        const call = BUILTINS[name].options.includes("tz") && given.length > before ? [...given.slice(0, before), { tz: given[before] }, ...given.slice(before + 1)] : given;
        return (space ? on[space]! : (on as unknown as Methods))[method]!(...call);
      }
      case "op": {
        const [a, b] = node.args.map(build) as [Part, Part | undefined];
        if (node.name === "neg") {
          if (a instanceof Ex) return a.neg();
          if (a.text !== undefined) return { value: undefined, text: a.text.startsWith("-") ? a.text.slice(1) : `-${a.text}` };
          return typeof a.value === "number" || typeof a.value === "bigint" ? { value: -a.value } : alone(a, `${what}: what its minus takes`).neg();
        }
        if (node.name === "not") return alone(a, `${what}: what its not takes`).not();
        const method = METHOD[node.name]!;
        const isNullPart = (p: Part): boolean => !(p instanceof Ex) && p.text === undefined && p.value === null;
        const typedNullFor = (peer: Ex): Ex => {
          if (peer.rt.kind === "any") return fail("E-TYPE", "Cannot type NULL literal beside column of type unknown (S23).");
          const out = nullLit(peer.rt, "lit");
          return peer.grain === "agg" ? new Ex(out.node, "agg", out.rt, false) : out;
        };
        // An exponent is a number of its own, never of the base's type (S14): it is given as a number.
        if (a instanceof Ex) {
          if (isNullPart(b!) && !COMPARE.has(node.name)) {
            const rhs = method === "pow" ? nullLit(t.Float64.rt, "lit") : typedNullFor(a);
            return (a as unknown as Methods)[method]!(rhs);
          }
          return (a as unknown as Methods)[method]!(b instanceof Ex ? b : valueOf(b!, method === "pow" ? undefined : a));
        }
        if (b instanceof Ex) {
          // A parameter with no type takes the type of the column beside it, in a comparison (S25): written the other way round.
          if (a.value instanceof Placeholder && TURNED[node.name]) return (b as unknown as Methods)[TURNED[node.name]!]!(a.value);
          if (isNullPart(a)) {
            if (COMPARE.has(node.name)) return (b as unknown as Methods)[TURNED[node.name]!]!(null);
            return (typedNullFor(b) as unknown as Methods)[method]!(b);
          }
          // A value beside an expression takes its type (S23): the literal the method would make of it, on the left.
          const left = new Ex(lit(valueOf(a, b), b.rt), b.grain, nullable(b.rt, false), false);
          return (left as unknown as Methods)[method]!(b);
        }
        if (COMPARE.has(node.name) && (isNullPart(a) || isNullPart(b!))) {
          return fail("E-TYPE", "NULL is tested with isNull(), never compared.");
        }
        // Two values: each of its own type.
        return (alone(a, what) as unknown as Methods)[method]!(alone(b!, what));
      }
    }
  };
  const out = alone(build(tree), what);
  if (predicate) {
    if (out.grain !== "row") fail("E-COMBO", `A where formula must be a row predicate, not a reduction (spec §5.4).`);
    if (!isBool(out.rt)) fail("E-TYPE", `A where formula must be a boolean expression, not ${out.rt.text || out.rt.kind} (spec §5.4).`);
  }
  return out;
}

function buildFormula(strings: unknown, values: readonly unknown[], predicate: boolean, tag: "expr" | "where"): Ex {
  if (!Array.isArray(strings) || !strings.every((s) => typeof s === "string")) {
    return fail("E-TYPE", `${tag} is a tagged template: ${tag === "where" ? "where`price > 100`" : "expr`price * qty`"}.`, {
      suggestion: `Write the formula between backticks after ${tag}.`,
    });
  }
  const text = strings as readonly string[];
  const tree = parseFormula(text);
  const whole = JSON.stringify(shown(text));
  const scope = scopes.at(-1);
  if (scope !== undefined) return evalFormula(tree, whole, values, scope, predicate);
  if (!hasUnbound(tree, values)) return evalFormula(tree, whole, values, undefined, predicate);
  const frozenValues = Object.freeze([...values]);
  if (predicate && hasReduction(tree, frozenValues)) {
    return fail("E-COMBO", "A where formula must be a row predicate, not a reduction (spec §5.4).");
  }
  try {
    const ex = evalFormula(tree, whole, frozenValues, undefined, predicate);
    return attachDeferred(ex, (s) => (s === undefined ? ex : evalFormula(tree, whole, frozenValues, s, predicate)));
  } catch (error) {
    if (error instanceof ChdfError && error.code === "E-TYPE" && /type unknown/.test(error.message)) {
      const grain: Grain = hasReduction(tree, frozenValues) ? "agg" : "row";
      return defer((s) => evalFormula(tree, whole, frozenValues, s, predicate), grain, predicate ? BOOL : ANY);
    }
    throw error;
  }
}

/** `expr`: the formula, built with the fluent methods (spec §5.4). */
export function formula(strings: unknown, ...values: readonly unknown[]): Ex {
  return buildFormula(strings, values, false, "expr");
}

/** `where`: predicate-typed formula, built with the fluent methods (spec §5.4, decision 0081). */
export function whereFormula(strings: unknown, ...values: readonly unknown[]): Ex {
  return buildFormula(strings, values, true, "where");
}
