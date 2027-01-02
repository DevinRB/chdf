// The formula surface (spec §5.4, decisions 0059, 0081, 0179, 0187): `expr` and `where` read a formula and build,
// with the fluent methods, the exact canonical AST their fluent forms build. The grammar is spec/expr.ebnf, and
// test/expr.test.ts holds this parser to it on spec/expr.corpus and randomized token sequences.
//
//   - A bare name is a column of the frame whose callback is running, with its type, so a literal beside it takes that
//     type (S23). Outside a callback a name binds lazily against the frame verb's schema; in a join's condition it
//     names no side. An interpolation splices in an expression, or is a value/spec/options record.
//   - Operators are the methods they stand for: or, and, not (including not(...)), = != < <= > >=, is [not] null,
//     [not] like / [not] ilike, [not] in, [not] between, ?? (coalesce), + - * / %, unary -, ^.
//   - A call is a reduction (with optional .where()/.distinct() combinators and optional .over()/.cum()/.roll()
//     window scopes), a built-in (its receiver first), a formula helper, or `fn.<name>`. Anything else is E-NAME.
//
// Recursive descent, its depth held to MAX_DEPTH, the deepest plan loadPlan reads by default (L13).

import { ident } from "./classify.ts";
import { isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { ChdfError, fail, nearest } from "./errors.ts";
import {
  BUILTINS,
  Ex,
  NOW,
  Placeholder,
  ago,
  agoDate,
  ascSpec,
  attachDeferred,
  concat,
  concatWs,
  count,
  defer,
  descSpec,
  dictGetImpl,
  geo,
  interpolated,
  isBool,
  isDeferred,
  isRollingSpec,
  isWindowSpec,
  lit,
  multiBuiltin,
  nthValue,
  nullLit,
  ranking,
  resolveDeferred,
  serverCall,
  subqueryImpl,
  when,
  windowFunnel,
  windowSpec,
  withKernelOrder,
  type FormulaScope,
  type Grain,
  type WindowSpecImpl,
} from "./expr.ts";
import { GEO_OP_NAMES, isGeoOp } from "./geo-ops.ts";
import { MAX_DEPTH, parseTypeSpec } from "./load.ts";
import { ANY, BOOL, nullable, t, type TypeSpecImpl } from "./types.ts";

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

/** The §5.3 reductions callable inside a formula, in the order of spec/expr.ebnf (decisions 0081, 0179, 0211). */
export const REDUCTIONS: readonly string[] = Object.freeze([
  "count", "sum", "sumOrNull", "mean", "min", "max", "nunique", "quantile", "quantiles", "median",
  "std", "var", "cov", "corr", "wavg", "first", "last", "argMax", "argMin", "ewm",
  "rowNumber", "rank", "denseRank", "ntile", "percentRank", "cumeDist", "nthValue",
  "groupArray", "groupUniqArray", "topK", "stringAgg", "any", "anyLast", "windowFunnel",
]);
const REDUCTION_SET = new Set(REDUCTIONS);
const RANKING_SET = new Set(["rowNumber", "rank", "denseRank", "percentRank", "cumeDist"]);

/** Non-builtin formula helpers callable in `expr` / `where`, in the order of spec/expr.ebnf (decisions 0136, 0179, 0187, 0206, 0211). */
export const FORMULA_HELPERS: readonly string[] = Object.freeze([
  "map.at", "map.keys", "dt.endOfMonth", "dt.endOfWeek", "endOfMonth",
  "now", "ago", "agoDate", "dictGet", "subquery", "if", "when",
  "isNull", "notNull", "fillNull", "eqNullSafe", "inRange",
  "abs", "widen", "floordiv", "divOrNull", "divOrZero",
  "isNaN", "nanToNull", "isFinite", "isInfinite", "finiteOrNull",
  "cast", "concat", "concatWs", "mapValues",
  "shift", "lag", "lead", "diff", "pctChange", "asc", "desc",
]);
const EXTRA_FNS = new Set(FORMULA_HELPERS);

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
  | { readonly kind: "named"; readonly key: string; readonly value: Formula; readonly at: number }
  | { readonly kind: "list"; readonly items: readonly Formula[]; readonly at: number }
  | { readonly kind: "call" | "op"; readonly name: string; readonly args: readonly Formula[]; readonly at: number };

const WORDS = new Set(["and", "or", "not", "true", "false", "null"]);
const OPS = ["??", "<=>", "<=", ">=", "!=", "=", "<", ">", "+", "-", "*", "/", "%", "^", "(", ")", ",", ".", ":", "[", "]"];
const COMPARE = new Set(["=", "!=", "<", "<=", ">", ">=", "<=>"]);
const WHITE = /[ \t\n\r]/;
const START = /[\p{L}_]/u;
const PART = /[\p{L}0-9_]/u;
const NUMBER = /^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/;
const FN = /^fn\.[\p{L}_][\p{L}0-9_]*$/u;
const GEO_FN = /^geo\.[\p{L}_][\p{L}0-9_]*$/u;
/** Explicit formula hints for common aliases/names whose Levenshtein distance misses built-ins or helpers (decision 0224). */
const FORMULA_FN_HINTS: Readonly<Record<string, string>> = Object.freeze({
  safediv: "Use divOrNull(a, b) or divOrZero(a, b) for safe division.",
  safe_div: "Use divOrNull(a, b) or divOrZero(a, b) for safe division.",
  substring: "Did you mean str.slice?",
  substr: "Did you mean str.slice?",
  length: "Did you mean str.len (or arr.len)?",
  strlen: "Did you mean str.len?",
  charlength: "Did you mean str.len?",
  char_length: "Did you mean str.len?",
  ltrim: "Did you mean str.trimLeft?",
  rtrim: "Did you mean str.trimRight?",
  trim_left: "Did you mean str.trimLeft?",
  trim_right: "Did you mean str.trimRight?",
  lpad: "Did you mean str.padLeft?",
  rpad: "Did you mean str.padRight?",
  pad_left: "Did you mean str.padLeft?",
  pad_right: "Did you mean str.padRight?",
  starts_with: "Did you mean str.startsWith?",
  ends_with: "Did you mean str.endsWith?",
  replace_one: "Did you mean str.replaceOne?",
  replace_regex: "Did you mean str.replaceRegex?",
  regexpreplace: "Did you mean str.replaceRegex?",
  extract_all: "Did you mean str.extractAll?",
});

function unknownFnHint(name: string): string | undefined {
  if (!name.includes(".")) {
    const low = name.toLowerCase();
    const explicit = FORMULA_FN_HINTS[low];
    if (explicit) return explicit;
    const nsMatches: string[] = [];
    for (const key of Object.keys(BUILTINS)) {
      const dot = key.indexOf(".");
      if (dot > 0 && key.slice(dot + 1).toLowerCase() === low) nsMatches.push(key);
    }
    for (const key of FORMULA_HELPERS) {
      const dot = key.indexOf(".");
      if (dot > 0 && key.slice(dot + 1).toLowerCase() === low && !nsMatches.includes(key)) nsMatches.push(key);
    }
    for (const g of GEO_OP_NAMES) {
      if (g.toLowerCase() === low) nsMatches.push(`geo.${g}`);
    }
    if (nsMatches.length === 1) return `Did you mean ${nsMatches[0]}?`;
    if (nsMatches.length > 1) return `Did you mean ${nsMatches[0]} (or ${nsMatches.slice(1).join(", ")})?`;
  }
  const near = nearest(name, [...Object.keys(BUILTINS), ...REDUCTIONS, ...EXTRA_FNS, ...GEO_OP_NAMES.map((g) => `geo.${g}`)]);
  return near ? `Did you mean ${near}?` : undefined;
}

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

/** The tree of a formula, as spec/expr.ebnf reads it (decisions 0059, 0081, 0179, 0187). */
export function parseFormula(strings: readonly string[]): Formula {
  const list = tokens(strings);
  let k = 0;
  let depth = 0;
  const peek = (offset = 0): Token => list[k + offset] ?? list[list.length - 1]!;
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
  const isComparisonWordAhead = (): boolean => {
    const t0 = peek();
    if (t0.kind === "name" && (t0.text === "in" || t0.text === "between" || t0.text === "is" || t0.text === "like" || t0.text === "ilike")) return true;
    if (t0.kind === "word" && t0.text === "not") {
      const t1 = peek(1);
      return t1.kind === "name" && (t1.text === "in" || t1.text === "between" || t1.text === "like" || t1.text === "ilike");
    }
    return false;
  };
  const checkNoChain = (): void => {
    if ((peek().kind === "op" && COMPARE.has(peek().text)) || isComparisonWordAhead()) {
      wrong("chains multiple comparisons", "Combine comparisons with 'and', e.g. a < b and b < c.");
    }
  };
  const disjunction = (): Formula => binary(conjunction, "or");
  const conjunction = (): Formula => binary(negation, "and");
  const negation = (): Formula => {
    if (is("not", "word")) {
      const { at } = peek();
      k++;
      if (is("(") && !peek().space) {
        k++;
        const inner = nested(disjunction);
        if (!is(")")) wrong(`has unexpected ${peek().text} where ')' was expected`);
        k++;
        return op("not", at, inner);
      }
      if (!peek().space) wrong("requires a space after not");
      return op("not", at, nested(negation));
    }
    return comparison();
  };
  const comparison = (): Formula => {
    const first = coalescing();
    if (peek().kind === "op" && COMPARE.has(peek().text)) {
      const { text, at } = list[k++]!;
      if (is("=")) wrong("uses '==' instead of '='", "Use '=' for equality.");
      if (text === "<" && is(">") && !peek().space) wrong("uses '<>' instead of '!='", "Use '!=' instead of '<>'.");
      const second = coalescing();
      checkNoChain();
      return op(text, at, first, second);
    }
    if (isComparisonWordAhead()) {
      if (is("is", "name")) {
        if (!peek().space) wrong("requires a space before is");
        const isAt = list[k++]!.at;
        if (!peek().space) wrong("requires a space after is");
        let negAt: number | undefined;
        if (is("not", "word")) {
          negAt = list[k++]!.at;
          if (!peek().space) wrong("requires a space after not");
        }
        if (!is("null", "word")) {
          wrong(`has unexpected ${peek().text} where ${negAt === undefined ? "'null' or 'not null'" : "'null'"} was expected after 'is'`);
        }
        k++;
        let made: Formula = op("isNull", isAt, first);
        if (negAt !== undefined) made = op("not", negAt, made);
        checkNoChain();
        return made;
      }
      let negAt: number | undefined;
      if (is("not", "word")) {
        if (!peek().space) wrong("requires a space before not");
        negAt = list[k++]!.at;
        if (!peek().space) wrong("requires a space after not");
      } else if (!peek().space) {
        wrong(`requires a space before ${peek().text}`);
      }
      const kw = list[k++]!;
      let made: Formula;
      if (kw.text === "in") {
        if (is("(")) {
          k++;
          const items = nested(() => {
            const out: Formula[] = [];
            if (!is(")")) for (out.push(disjunction()); is(","); k++, out.push(disjunction()));
            return out;
          });
          if (!is(")")) wrong(`has unexpected ${peek().text} where ',' or ')' was expected`);
          k++;
          made = op("in", kw.at, first, ...items);
        } else if (peek().kind === "value") {
          if (!peek().space) wrong("requires a space after in before interpolation");
          const valTok = list[k++]!;
          made = op("inVal", kw.at, first, { kind: "value", index: valTok.index!, at: valTok.at });
        } else {
          return wrong(`has unexpected ${peek().text} where '(' or interpolation was expected after 'in'`);
        }
      } else if (kw.text === "between") {
        if (!peek().space) wrong("requires a space after between");
        const lo = nested(coalescing);
        if (keyword("and", true) === undefined) wrong(`has unexpected ${peek().text} where 'and' was expected in between`);
        const hi = nested(coalescing);
        made = op("between", kw.at, first, lo, hi);
      } else {
        if (!peek().space) wrong(`requires a space after ${kw.text}`);
        const pat = nested(coalescing);
        made = op(kw.text, kw.at, first, pat);
      }
      if (negAt !== undefined) made = op("not", negAt, made);
      checkNoChain();
      return made;
    }
    return first;
  };
  const coalescing = (): Formula => {
    const first = sum();
    if (!is("??")) return first;
    const at = peek().at;
    const items = [first];
    while (is("??")) {
      k++;
      items.push(sum());
    }
    return op("??", at, ...items);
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
  const parseArgVal = (wrapDepth: boolean): Formula => {
    if (is("[")) {
      const listAt = list[k++]!.at;
      const items = nested(() => {
        const out: Formula[] = [];
        if (!is("]")) for (out.push(disjunction()); is(","); k++, out.push(disjunction()));
        return out;
      });
      if (!is("]")) wrong(`has unexpected ${peek().text} where ',' or ']' was expected`);
      k++;
      return { kind: "list", items, at: listAt };
    }
    return wrapDepth ? nested(disjunction) : disjunction();
  };
  const parseArg = (): Formula => {
    if (peek().kind === "name" && peek(1).kind === "op" && peek(1).text === ":") {
      const keyTok = list[k++]!;
      k++;
      return { kind: "named", key: keyTok.text, value: parseArgVal(true), at: keyTok.at };
    }
    return parseArgVal(false);
  };
  const parseArgList = (): Formula[] => {
    const args = nested(() => {
      const made: Formula[] = [];
      if (!is(")")) for (made.push(parseArg()); is(","); k++, made.push(parseArg()));
      return made;
    });
    if (!is(")")) wrong(`has unexpected ${peek().text} where ',' or ')' was expected`);
    k++;
    return args;
  };
  const parseWindowScope = (target: Formula): Formula => {
    const dotAt = list[k++]!.at;
    const sc = peek();
    if (sc.kind !== "name" || (sc.text !== "over" && sc.text !== "cum" && sc.text !== "roll")) {
      wrong(`has unexpected ${sc.text} where 'over', 'cum', or 'roll' was expected after '.'`, "Only .over(...), .cum(...), or .roll(...) window scopes may follow.", sc.at);
    }
    k++;
    if (!is("(")) wrong(`expected '(' after .${sc.text}`);
    k++;
    return op(`.${sc.text}`, dotAt, target, ...parseArgList());
  };
  const primary = (): Formula => {
    const token = peek();
    const { at } = token;
    if (token.kind === "num" || token.kind === "str") return k++, { kind: token.kind, text: token.text, at };
    if (token.kind === "value") {
      k++;
      const val: Formula = { kind: "value", index: token.index!, at };
      return is(".") ? parseWindowScope(val) : val;
    }
    if (token.kind === "quoted") return k++, { kind: "name", text: token.text, at };
    if (token.kind === "word" && (token.text === "true" || token.text === "false")) return k++, { kind: "bool", text: token.text, at };
    if (token.kind === "word" && token.text === "null") return k++, { kind: "null", text: token.text, at };
    if (is("(")) {
      k++;
      const inner = nested(disjunction);
      if (!is(")")) wrong(`has unexpected ${peek().text} where ')' was expected`);
      k++;
      return is(".") ? parseWindowScope(inner) : inner;
    }
    if (token.kind !== "name" && token.kind !== "dotted") return wrong(token.kind === "end" ? "ended where a value was expected" : `has unexpected ${token.text} where a value was expected`);
    k++;
    if (!is("(")) {
      if (token.kind === "dotted") wrong(`uses member access ${token.text}, which is not supported in formulas`, "Pass the receiver as the first argument (e.g. str.lower(name)), or quote column names containing dots.", at);
      return { kind: "name", text: token.text, at };
    }
    if (
      !Object.hasOwn(BUILTINS, token.text) &&
      !REDUCTION_SET.has(token.text) &&
      !EXTRA_FNS.has(token.text) &&
      !FN.test(token.text) &&
      !(GEO_FN.test(token.text) && isGeoOp(token.text.slice(4)))
    ) {
      const hint = unknownFnHint(token.text);
      fail("E-NAME", `Formula ${JSON.stringify(shown(strings))} calls unknown function ${token.text} at character ${at + 1} (spec §5.4).`, {
        suggestion: `${hint ? `${hint} ` : ""}Call expression methods on the result (expr\`x\`.${token.text}()), or prefix server functions with fn.${token.text}.`,
      });
    }
    k++;
    const args = parseArgList();
    let made: Formula = { kind: "call", name: token.text, args, at };
    if (REDUCTION_SET.has(token.text)) {
      while (is(".")) {
        const dotAt = list[k++]!.at;
        const comb = peek();
        if (comb.kind === "name" && (comb.text === "over" || comb.text === "cum" || comb.text === "roll")) {
          k++;
          if (!is("(")) wrong(`expected '(' after .${comb.text}`);
          k++;
          made = op(`.${comb.text}`, dotAt, made, ...parseArgList());
          break;
        }
        if (comb.kind !== "name" || (comb.text !== "where" && comb.text !== "distinct")) {
          wrong(`has unexpected ${comb.text} where 'where', 'distinct', 'over', 'cum', or 'roll' was expected after '.'`, "Only .where(predicate), .distinct(), and window scopes (.over(), .cum(), .roll()) may follow a reduction call.", comb.at);
        }
        k++;
        if (!is("(")) wrong(`expected '(' after .${comb.text}`);
        k++;
        if (comb.text === "distinct") {
          if (!is(")")) wrong(`has unexpected ${peek().text} where ')' was expected in .distinct()`);
          k++;
          made = op(".distinct", dotAt, made);
        } else {
          if (is(")")) wrong("requires a predicate inside .where()");
          const pred = nested(disjunction);
          if (!is(")")) wrong(`has unexpected ${peek().text} where ')' was expected in .where()`);
          k++;
          made = op(".where", dotAt, made, pred);
        }
      }
    }
    return made;
  };
  if (peek().kind === "end") wrong("is empty");
  const tree = disjunction();
  if (peek().kind !== "end") wrong(`has unexpected trailing token ${peek().text}`);
  return tree;
}

/** A part of a formula while it is built: an expression, or a value as a method is given one, a number by its text. */
type Part = Ex | { readonly value: unknown; readonly text?: string };
type Methods = Record<string, (...args: unknown[]) => Ex>;
const METHOD: Readonly<Record<string, string>> = { or: "or", and: "and", "=": "eq", "!=": "ne", "<": "lt", "<=": "le", ">": "gt", ">=": "ge", "<=>": "eqNullSafe", "+": "add", "-": "sub", "*": "mul", "/": "div", "%": "mod", "^": "pow" };
/** A comparison with its sides exchanged. */
const TURNED: Readonly<Record<string, string>> = { "=": "eq", "!=": "ne", "<": "gt", "<=": "ge", ">": "lt", ">=": "le", "<=>": "eqNullSafe", eqNullSafe: "eqNullSafe" };

/** A number as a method is given one: its exact text beside a decimal (S23), a bigint past 2^53, else a number. */
function number(text: string, decimal: boolean): unknown {
  if (decimal) return text;
  if (/[.eE]/.test(text)) return Number(text);
  const n = BigInt(text);
  return n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : n;
}
const valueOf = (part: Exclude<Part, Ex>, beside?: Ex): unknown => (part.text === undefined ? part.value : number(part.text, beside?.rt.kind === "decimal"));
const isSortSpecVal = (v: unknown): boolean =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Ex) && "by" in (v as object) && ("dir" in (v as object) || "nulls" in (v as object) || "collate" in (v as object));
const isWindowSpecPart = (part: Part): part is { readonly value: WindowSpecImpl } =>
  !(part instanceof Ex) && part.text === undefined && isWindowSpec(part.value);
const isPlainOptions = (part: Part): part is { readonly value: Record<string, unknown> } => {
  if (part instanceof Ex || part.text !== undefined) return false;
  const v = part.value;
  if (v === null || typeof v !== "object" || Array.isArray(v) || v instanceof Date || v instanceof Placeholder) return false;
  if (isWindowSpec(v) || isDateValue(v) || isInstantValue(v) || isDecimalValue(v)) return false;
  if ("rt" in v && "text" in v) return false;
  if (isSortSpecVal(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
/** A value with nothing typed beside it: a literal of its own type, as an argument of fn is (decision 0055). */
const alone = (part: Part, what: string): Ex => {
  if (part instanceof Ex) return part;
  if (part.text === undefined && isSortSpecVal(part.value)) {
    return fail("E-TYPE", `${what} cannot be a sort-key modifier (asc()/desc()); use asc()/desc() only inside orderBy, ranking, first/last/ewm, or argMax/argMin.`);
  }
  if (part.text === undefined && isWindowSpec(part.value)) {
    return fail("E-TYPE", `${what} cannot be a WindowSpec; use window() specs only in .over(), .cum(), .roll(), shift()/lag()/lead()/diff()/pctChange(), or ranking functions.`);
  }
  return interpolated(valueOf(part), what);
};
const orderArg = (part: Part, what: string, scope: FormulaScope): unknown => {
  if (part instanceof Ex) return part;
  if (part.text === undefined && isSortSpecVal(part.value)) {
    const spec = part.value as { readonly by: unknown; readonly dir?: unknown; readonly nulls?: unknown; readonly collate?: unknown };
    return isDeferred(spec.by) ? { ...spec, by: resolveDeferred(spec.by, scope) } : spec;
  }
  return alone(part, what);
};

interface SplitArgs {
  readonly pos: readonly Formula[];
  readonly named: ReadonlyMap<string, Formula>;
}

function splitArgs(rawArgs: readonly Formula[], what: string, allowedNamed: readonly string[] = []): SplitArgs {
  const pos: Formula[] = [];
  const named = new Map<string, Formula>();
  const allowedSet = new Set(allowedNamed);
  let seenNamed = false;
  for (const a of rawArgs) {
    if (a.kind === "named") {
      seenNamed = true;
      if (!allowedSet.has(a.key)) {
        if (allowedNamed.length === 0) fail("E-TYPE", `${what} does not accept named argument ${JSON.stringify(a.key)}.`);
        const near = nearest(a.key, allowedNamed);
        fail("E-TYPE", `${what} does not accept named argument ${JSON.stringify(a.key)} (allowed: ${allowedNamed.join(", ")}).`, near ? { suggestion: `Did you mean ${near}?` } : {});
      }
      if (named.has(a.key)) fail("E-TYPE", `${what} received duplicate named argument ${JSON.stringify(a.key)}.`);
      named.set(a.key, a.value);
    } else {
      if (seenNamed) fail("E-TYPE", `Positional arguments cannot follow named arguments in ${what}.`);
      pos.push(a);
    }
  }
  return { pos, named };
}

function resolveFormulaType(part: Part, what: string): TypeSpecImpl {
  if (part instanceof Ex) {
    return fail("E-TYPE", `${what}() target type must be a TypeSpec (\${t.Float64}) or ClickHouse type name string ('Float64'), not an expression.`);
  }
  const raw = valueOf(part);
  if (raw !== null && typeof raw === "object" && "rt" in raw) return raw as TypeSpecImpl;
  if (typeof raw === "string") {
    const parsed = parseTypeSpec(raw);
    if (parsed) return parsed;
    return fail("E-TYPE", `${what}() unknown or invalid type name ${JSON.stringify(raw)}.`, {
      suggestion: "Pass a TypeSpec interpolation like ${t.Float64} or a valid ClickHouse type name like 'Float64', 'Int64', or 'Decimal(18, 4)'.",
    });
  }
  return fail("E-TYPE", `${what}() expects a TypeSpec (\${t.Float64}) or type name string ('Float64').`);
}

function resolveDeferredOptionValue(val: unknown, scope: FormulaScope): unknown {
  if (isDeferred(val)) return resolveDeferred(val, scope);
  if (isWindowSpec(val)) return resolveWindowSpec(val, scope);
  if (Array.isArray(val)) {
    let changed = false;
    const out = val.map((item) => {
      const next = resolveDeferredOptionValue(item, scope);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : val;
  }
  if (isSortSpecVal(val)) {
    const spec = val as { readonly by: unknown };
    return isDeferred(spec.by) ? { ...spec, by: resolveDeferred(spec.by, scope) } : spec;
  }
  return val;
}

function resolveOptionsObject(obj: Record<string, unknown>, scope: FormulaScope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = resolveDeferredOptionValue(v, scope);
  return out;
}

function resolveWindowSpec(w: WindowSpecImpl, scope: FormulaScope): WindowSpecImpl {
  if (scope === undefined) return w;
  let changed = false;
  const resolved: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(w)) {
    const next = resolveDeferredOptionValue(v, scope);
    if (next !== v) changed = true;
    resolved[k] = next;
  }
  return changed ? windowSpec(resolved) : w;
}

function containsDeferred(v: unknown): boolean {
  if (isDeferred(v)) return true;
  if (isWindowSpec(v)) return Object.values(v).some(containsDeferred);
  if (Array.isArray(v)) return v.some(containsDeferred);
  if (isSortSpecVal(v)) return isDeferred((v as { readonly by: unknown }).by);
  return false;
}

function hasUnbound(node: Formula, values: readonly unknown[]): boolean {
  if (node.kind === "name") return true;
  if (node.kind === "value") {
    const v = values[node.index];
    if (isDeferred(v)) return true;
    if (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Ex) && !(v instanceof Placeholder)) {
      return Object.values(v as Record<string, unknown>).some(containsDeferred);
    }
    return false;
  }
  if (node.kind === "named") return hasUnbound(node.value, values);
  if (node.kind === "list") return node.items.some((item) => hasUnbound(item, values));
  if (node.kind === "call" || node.kind === "op") return node.args.some((arg) => hasUnbound(arg, values));
  return false;
}

function isWindowedRankingCall(node: Extract<Formula, { kind: "call" | "op" }>, values: readonly unknown[]): boolean {
  const isRanking = RANKING_SET.has(node.name) || node.name === "ntile" || node.name === "nthValue";
  if (!isRanking) return false;
  if (node.args.some((arg) => arg.kind === "named" && arg.key === "by")) return true;
  const idx =
    RANKING_SET.has(node.name) && node.args.length === 1 ? 0
    : node.name === "ntile" && node.args.length === 2 ? 1
    : node.name === "nthValue" && node.args.length === 3 ? 2
    : -1;
  if (idx < 0) return false;
  const arg = node.args[idx]!;
  return arg.kind === "value" && isWindowSpec(values[arg.index]);
}

function hasReduction(node: Formula, values: readonly unknown[]): boolean {
  if (node.kind === "call") {
    if (isWindowedRankingCall(node, values)) return node.args.some((arg) => hasReduction(arg, values));
    return REDUCTION_SET.has(node.name) || node.args.some((arg) => hasReduction(arg, values));
  }
  if (node.kind === "value") {
    const v = values[node.index];
    return v instanceof Ex && v.grain === "agg";
  }
  if (node.kind === "named") return hasReduction(node.value, values);
  if (node.kind === "list") return node.items.some((item) => hasReduction(item, values));
  if (node.kind === "op") {
    if (node.name === ".over" || node.name === ".cum" || node.name === ".roll") {
      return node.args.slice(1).some((arg) => hasReduction(arg, values));
    }
    return node.args.some((arg) => hasReduction(arg, values));
  }
  return false;
}

const REDUCTION_NAMED_OPTS: Readonly<Record<string, readonly string[]>> = {
  sum: ["minCount"],
  nunique: ["approx"],
  quantile: ["approx"],
  quantiles: ["approx", "levels"],
  median: ["approx"],
  std: ["ddof"],
  var: ["ddof"],
  cov: ["ddof"],
  first: ["orderBy"],
  last: ["orderBy"],
  ewm: ["halflife", "orderBy"],
  rowNumber: ["by", "orderBy"],
  rank: ["by", "orderBy"],
  denseRank: ["by", "orderBy"],
  ntile: ["by", "orderBy"],
  percentRank: ["by", "orderBy"],
  cumeDist: ["by", "orderBy"],
  nthValue: ["by", "orderBy"],
  topK: ["loadFactor"],
  windowFunnel: ["window", "on", "conditions", "mode"],
};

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
  const isNullPart = (p: Part): boolean => !(p instanceof Ex) && p.text === undefined && p.value === null;
  const typedNullFor = (peer: Ex): Ex => {
    if (peer.rt.kind === "any") return fail("E-TYPE", "Cannot type NULL literal beside column of type unknown (S23).");
    const out = nullLit(peer.rt, "lit");
    return peer.grain === "agg" ? new Ex(out.node, "agg", out.rt, false) : out;
  };
  const buildBinaryMethod = (method: string, a: Part, b: Part, opLabel: string, isCompare = false): Ex => {
    const nullSafe = method === "eqNullSafe";
    if (a instanceof Ex) {
      if (isNullPart(b)) {
        if (nullSafe) return a.eqNullSafe(null);
        if (!isCompare) {
          const rhs = method === "pow" ? nullLit(t.Float64.rt, "lit") : typedNullFor(a);
          return (a as unknown as Methods)[method]!(rhs);
        }
      }
      if (!(b instanceof Ex) && b.value instanceof Placeholder && !isCompare) {
        return fail("E-PARAM", `Parameter ${JSON.stringify(b.value.name)} requires an explicit type outside comparisons: param(name, type).`, {
          suggestion: "Write param(name, type).",
        });
      }
      return (a as unknown as Methods)[method]!(b instanceof Ex ? b : valueOf(b, method === "pow" ? undefined : a));
    }
    if (b instanceof Ex) {
      if (a.value instanceof Placeholder) {
        if (isCompare && TURNED[opLabel]) return (b as unknown as Methods)[TURNED[opLabel]!]!(a.value);
        return fail("E-PARAM", `Parameter ${JSON.stringify(a.value.name)} requires an explicit type outside comparisons: param(name, type).`, {
          suggestion: "Write param(name, type).",
        });
      }
      if (isNullPart(a)) {
        if (nullSafe) return b.eqNullSafe(null);
        if (isCompare && TURNED[opLabel]) return (b as unknown as Methods)[TURNED[opLabel]!]!(null);
        return (typedNullFor(b) as unknown as Methods)[method]!(b);
      }
      const left = new Ex(lit(valueOf(a, b), b.rt), b.grain, nullable(b.rt, false), false);
      return (left as unknown as Methods)[method]!(b);
    }
    if (nullSafe && isNullPart(a) && isNullPart(b)) {
      return fail("E-TYPE", "NULL in eqNullSafe requires an explicit type (S23). Write lit(null, type).");
    }
    if (isCompare && !nullSafe && (isNullPart(a) || isNullPart(b))) {
      return fail("E-TYPE", "NULL is tested with isNull(), never compared.");
    }
    if (nullSafe && (isNullPart(a) || isNullPart(b))) {
      return alone(isNullPart(a) ? b : a, what).eqNullSafe(null);
    }
    return (alone(a, what) as unknown as Methods)[method]!(alone(b, what));
  };
  const evalScalarNamed = (node: Formula, key: string, fnWhat: string): Part => {
    if (node.kind === "list") return fail("E-TYPE", `${fnWhat} option ${JSON.stringify(key)} does not accept a list.`);
    return build(node);
  };
  const evalKeyList = (node: Formula, label: string): unknown => {
    if (node.kind === "list") return node.items.map((item, i) => alone(build(item), `${label} ${i + 1}`));
    const p = build(node);
    if (!(p instanceof Ex) && p.text === undefined && (typeof p.value === "string" || Array.isArray(p.value))) {
      return resolveDeferredOptionValue(p.value, scope);
    }
    return [alone(p, label)];
  };
  const evalOrderList = (node: Formula, label: string): unknown => {
    if (node.kind === "list") return node.items.map((item, i) => orderArg(build(item), `${label} ${i + 1}`, scope));
    const p = build(node);
    if (!(p instanceof Ex) && p.text === undefined && (typeof p.value === "string" || Array.isArray(p.value))) {
      return resolveDeferredOptionValue(p.value, scope);
    }
    return [orderArg(p, label, scope)];
  };

  /** Delegate a §5.3 reduction call inside a formula directly to its fluent builder (decisions 0081, 0179, 0187, 0211). */
  const buildReduction = (name: string, rawArgs: readonly Formula[]): Ex => {
    const { pos, named } = splitArgs(rawArgs, `${name}()`, REDUCTION_NAMED_OPTS[name] ?? []);
    if (name === "quantiles") {
      if (pos.length < 1) return fail("E-TYPE", "quantiles takes an expression and one or more levels in a formula: quantiles(x, 0.5, 0.95) or quantiles(x, [0.5, 0.95]) (spec §5.4).");
      if (pos[0]!.kind === "list") return fail("E-TYPE", "The first argument of quantiles must be an expression, not a list.");
      const target = alone(build(pos[0]!), "The first argument of quantiles");
      const readLevels = (items: readonly Formula[]): unknown[] =>
        items.map((item) => {
          if (item.kind === "list") fail("E-TYPE", "Quantile levels must be numbers from 0 to 1, not nested lists (spec §5.4).");
          const p = build(item);
          if (p instanceof Ex) fail("E-TYPE", "Quantile levels must be numbers from 0 to 1, not expressions (spec §5.4).");
          return valueOf(p);
        });
      let levels: unknown;
      const levelsNode = named.get("levels");
      if (levelsNode) {
        if (pos.length > 1) fail("E-TYPE", "quantiles() received both positional levels and named levels.");
        if (levelsNode.kind === "list") {
          levels = readLevels(levelsNode.items);
        } else {
          const p = build(levelsNode);
          if (p instanceof Ex) fail("E-TYPE", "Quantile levels must be numbers from 0 to 1, not expressions (spec §5.4).");
          const raw = valueOf(p);
          levels = Array.isArray(raw) ? raw : [raw];
        }
      } else if (pos.length < 2) {
        return fail("E-TYPE", "quantiles takes an expression and one or more levels in a formula: quantiles(x, 0.5, 0.95) or quantiles(x, [0.5, 0.95]) (spec §5.4).");
      } else if (pos.length === 2 && pos[1]!.kind === "list") {
        levels = readLevels(pos[1]!.items);
      } else if (pos.length === 2) {
        const p1 = build(pos[1]!);
        if (p1 instanceof Ex) fail("E-TYPE", "Quantile levels must be numbers from 0 to 1, not expressions (spec §5.4).");
        const raw = valueOf(p1);
        levels = Array.isArray(raw) ? raw : [raw];
      } else {
        levels = readLevels(pos.slice(1));
      }
      const appNode = named.get("approx");
      if (!appNode) return target.quantiles(levels);
      const appPart = evalScalarNamed(appNode, "approx", "quantiles()");
      if (appPart instanceof Ex) return fail("E-TYPE", "quantiles() approx must be a boolean, not an expression.");
      return target.quantiles(levels, { approx: valueOf(appPart) });
    }
    if (name === "windowFunnel") {
      if (pos.length === 1 && named.size === 0 && pos[0]!.kind !== "list") {
        const p0 = build(pos[0]!);
        if (isPlainOptions(p0)) return windowFunnel(resolveOptionsObject(p0.value, scope));
      }
      const evalOn = (node: Formula): unknown => {
        if (node.kind === "list") fail("E-TYPE", "windowFunnel() timestamp argument cannot be a list.");
        const p = build(node);
        return p instanceof Ex ? p : valueOf(p);
      };
      const evalCond = (node: Formula, idx: number): Ex => {
        if (node.kind === "list") fail("E-TYPE", `windowFunnel() condition #${idx + 1} cannot be a list.`);
        return alone(build(node), `windowFunnel() condition #${idx + 1}`);
      };
      const evalCondList = (node: Formula): unknown[] => {
        if (node.kind === "list") return node.items.map((item, i) => evalCond(item, i));
        const p = build(node);
        if (!(p instanceof Ex) && p.text === undefined && Array.isArray(p.value)) {
          return resolveDeferredOptionValue(p.value, scope) as unknown[];
        }
        return [alone(p, "windowFunnel() condition #1")];
      };
      let modeVal: unknown;
      if (named.has("mode")) {
        const mPart = evalScalarNamed(named.get("mode")!, "mode", "windowFunnel()");
        if (mPart instanceof Ex) fail("E-TYPE", "windowFunnel() mode must be a string literal, not an expression.");
        modeVal = valueOf(mPart);
      }
      let winVal: unknown;
      let restPos: readonly Formula[];
      if (named.has("window")) {
        const wPart = evalScalarNamed(named.get("window")!, "window", "windowFunnel()");
        if (wPart instanceof Ex) fail("E-TYPE", "windowFunnel() window must be a duration string or non-negative integer, not an expression.");
        winVal = valueOf(wPart);
        restPos = pos;
      } else {
        if (pos.length < 1 || pos[0]!.kind === "list") {
          return fail("E-TYPE", "windowFunnel() requires a window duration or integer and at least one boolean condition: windowFunnel('1h', [ts,] cond1, ...).");
        }
        const wPart = build(pos[0]!);
        if (wPart instanceof Ex) fail("E-TYPE", "windowFunnel() window must be a duration string or non-negative integer, not an expression.");
        winVal = valueOf(wPart);
        restPos = pos.slice(1);
      }
      let onVal: unknown;
      let conds: unknown[];
      if (named.has("conditions")) {
        if (named.has("on")) {
          if (restPos.length > 0) fail("E-TYPE", "windowFunnel() received unexpected positional arguments alongside named on and conditions.");
          onVal = evalOn(named.get("on")!);
        } else if (restPos.length === 1) {
          onVal = evalOn(restPos[0]!);
        } else if (restPos.length > 1) {
          fail("E-TYPE", "windowFunnel() accepts at most one positional timestamp before named conditions.");
        }
        conds = evalCondList(named.get("conditions")!);
      } else if (named.has("on")) {
        onVal = evalOn(named.get("on")!);
        if (restPos.length === 1 && restPos[0]!.kind === "list") {
          conds = restPos[0]!.items.map((item, i) => evalCond(item, i));
        } else {
          conds = restPos.map((item, i) => evalCond(item, i));
        }
      } else if (restPos.length === 0) {
        return fail("E-TYPE", "windowFunnel() requires at least 1 boolean step condition.");
      } else if (restPos.length === 1) {
        conds = restPos[0]!.kind === "list"
          ? restPos[0]!.items.map((item, i) => evalCond(item, i))
          : [evalCond(restPos[0]!, 0)];
      } else {
        if (restPos[0]!.kind === "list") fail("E-TYPE", "windowFunnel() received extra arguments after a conditions list.");
        const firstArg = alone(build(restPos[0]!), "The second argument of windowFunnel");
        if (restPos.length === 2 && restPos[1]!.kind === "list") {
          onVal = firstArg;
          conds = restPos[1]!.items.map((item, i) => evalCond(item, i));
        } else if (firstArg.rt.kind === "bool") {
          conds = [firstArg, ...restPos.slice(1).map((item, i) => evalCond(item, i + 1))];
        } else if (firstArg.rt.kind === "time" || firstArg.rt.kind === "date" || firstArg.rt.kind === "int" || firstArg.rt.kind === "any") {
          onVal = firstArg;
          conds = restPos.slice(1).map((item, i) => evalCond(item, i));
        } else {
          return fail("E-TYPE", `windowFunnel() second argument must be a timestamp (Date/DateTime/integer) or boolean condition, not ${firstArg.rt.text || firstArg.rt.kind}.`);
        }
      }
      return windowFunnel({
        window: winVal,
        ...(onVal !== undefined ? { on: onVal } : {}),
        conditions: conds,
        ...(modeVal !== undefined ? { mode: modeVal } : {}),
      });
    }
    const args = pos.map(build);
    if (name === "count") {
      if (args.length === 0) return count();
      if (args.length === 1) return alone(args[0]!, "The argument of count").count();
      return fail("E-TYPE", "count takes at most one argument in a formula (spec §5.4).");
    }
    if (name === "topK") {
      const lfNode = named.get("loadFactor");
      if (lfNode && args.length > 2) fail("E-TYPE", "topK() received both positional and named loadFactor.");
      if (args.length < 2 || args.length > 3) return fail("E-TYPE", "topK takes an expression, k, and optional loadFactor in a formula: topK(x, 5[, loadFactor: 3]) (spec §5.4).");
      const target = alone(args[0]!, "The first argument of topK");
      if (args[1] instanceof Ex) return fail("E-TYPE", "topK() k must be a positive integer, not an expression (spec §5.4).");
      const k = valueOf(args[1]!);
      if (lfNode) {
        const lfPart = evalScalarNamed(lfNode, "loadFactor", "topK()");
        if (lfPart instanceof Ex) return fail("E-TYPE", "topK() loadFactor must be a positive integer, not an expression (spec §5.4).");
        return target.topK(k, { loadFactor: valueOf(lfPart) });
      }
      if (args.length === 2) return target.topK(k);
      if (isPlainOptions(args[2]!)) return target.topK(k, resolveOptionsObject(args[2]!.value, scope));
      if (args[2] instanceof Ex) return fail("E-TYPE", "topK() loadFactor must be a positive integer, not an expression (spec §5.4).");
      return target.topK(k, { loadFactor: valueOf(args[2]!) });
    }
    const buildRankingOpts = (orderArgs: readonly Part[], label: string): Record<string, unknown> | WindowSpecImpl | undefined => {
      const byNode = named.get("by");
      const orderNode = named.get("orderBy");
      if (orderNode && orderArgs.length > 0) fail("E-TYPE", `${label}() received both positional order keys and named orderBy.`);
      const winPart = orderArgs.find(isWindowSpecPart);
      if (winPart) {
        if (orderArgs.length !== 1 || named.size > 0) {
          fail("E-TYPE", `${label}() cannot mix an interpolated WindowSpec with additional positional or named arguments.`);
        }
        return resolveWindowSpec(winPart.value, scope);
      }
      const by = byNode ? evalKeyList(byNode, `Partition key of ${label}`) : undefined;
      const orderBy = orderNode
        ? evalOrderList(orderNode, `Order key of ${label}`)
        : orderArgs.length
          ? orderArgs.map((p, i) => orderArg(p, `Order key ${i + 1} of ${label}`, scope))
          : undefined;
      if (by === undefined && orderBy === undefined) return undefined;
      return { ...(by !== undefined ? { by } : {}), ...(orderBy !== undefined ? { orderBy } : {}) };
    };
    if (RANKING_SET.has(name)) {
      return ranking(name as "rowNumber", buildRankingOpts(args, name));
    }
    if (name === "ntile") {
      if (args.length < 1) return fail("E-TYPE", "ntile takes a bucket count and optional order keys in a formula: ntile(4, ts) (spec §5.4).");
      if (args[0] instanceof Ex) return fail("E-TYPE", "ntile bucket count must be a positive integer, not an expression (spec §5.4).");
      return ranking("ntile", buildRankingOpts(args.slice(1), "ntile"), valueOf(args[0]!));
    }
    if (name === "nthValue") {
      if (args.length < 2) return fail("E-TYPE", "nthValue takes an expression, 1-based position n, and optional order keys: nthValue(x, 2, ts) (spec §5.4).");
      if (args[1] instanceof Ex) return fail("E-TYPE", "nthValue position must be a positive integer, not an expression (spec §5.4).");
      return nthValue(alone(args[0]!, "The first argument of nthValue"), valueOf(args[1]!), buildRankingOpts(args.slice(2), "nthValue"));
    }
    if (name === "ewm") {
      const hlNode = named.get("halflife");
      const orderNode = named.get("orderBy");
      if (args.length < 1) return fail("E-TYPE", "ewm takes an expression, halflife (duration or row count), and optional order keys: ewm(x, '1h', ts) (spec §5.4).");
      if (hlNode && args.length > 1) fail("E-TYPE", "ewm() received both positional halflife and named halflife.");
      const hlPart = hlNode ? evalScalarNamed(hlNode, "halflife", "ewm()") : args[1];
      if (!hlPart) return fail("E-TYPE", "ewm takes an expression, halflife (duration or row count), and optional order keys: ewm(x, '1h', ts) (spec §5.4).");
      if (hlPart instanceof Ex) return fail("E-TYPE", "ewm halflife must be a duration string or positive row count, not an expression (spec §5.4).");
      const hlRaw = valueOf(hlPart);
      const halflife = typeof hlRaw === "number" ? { rows: hlRaw } : hlRaw;
      const posOrderStart = hlNode ? 1 : 2;
      if (orderNode && args.length > posOrderStart) fail("E-TYPE", "ewm() received both positional order keys and named orderBy.");
      const orderBy = orderNode
        ? evalOrderList(orderNode, "Order key of ewm")
        : args.length > posOrderStart
          ? args.slice(posOrderStart).map((p, i) => orderArg(p, `Order key ${i + 1} of ewm`, scope))
          : undefined;
      return alone(args[0]!, "The first argument of ewm").ewm({ halflife, ...(orderBy !== undefined ? { orderBy } : {}) });
    }
    if (name === "first" || name === "last") {
      if (args.length < 1) return fail("E-TYPE", `${name} takes an expression and optional order keys in a formula (spec §5.4).`);
      const target = alone(args[0]!, `The first argument of ${name}`) as unknown as Methods;
      const orderNode = named.get("orderBy");
      if (orderNode && args.length > 1) fail("E-TYPE", `${name}() received both positional order keys and named orderBy.`);
      if (orderNode) return target[name]!({ orderBy: evalOrderList(orderNode, `Order key of ${name}`) });
      if (args.length === 1) return target[name]!();
      const orderBy = args.slice(1).map((p, i) => orderArg(p, `Order key ${i + 1} of ${name}`, scope));
      return target[name]!({ orderBy });
    }
    if (name === "sum") {
      if (args.length !== 1) return fail("E-TYPE", "sum takes one expression in a formula (spec §5.4).");
      const target = alone(args[0]!, "The argument of sum");
      const mcNode = named.get("minCount");
      if (!mcNode) return target.sum();
      const mcPart = evalScalarNamed(mcNode, "minCount", "sum()");
      if (mcPart instanceof Ex) return fail("E-TYPE", "sum() minCount must be a non-negative integer, not an expression.");
      return target.sum({ minCount: valueOf(mcPart) });
    }
    if (name === "nunique" || name === "median") {
      if (args.length !== 1) return fail("E-TYPE", `${name} takes one expression in a formula (spec §5.4).`);
      const target = alone(args[0]!, `The argument of ${name}`) as unknown as Methods;
      const appNode = named.get("approx");
      if (!appNode) return target[name]!();
      const appPart = evalScalarNamed(appNode, "approx", `${name}()`);
      if (appPart instanceof Ex) return fail("E-TYPE", `${name}() approx must be a boolean, not an expression.`);
      return target[name]!({ approx: valueOf(appPart) });
    }
    if (name === "quantile") {
      if (args.length !== 2) return fail("E-TYPE", "quantile takes an expression and a level in a formula: quantile(x, 0.95) (spec §5.4).");
      if (args[1] instanceof Ex) return fail("E-TYPE", "The quantile level must be a number from 0 to 1, not an expression (spec §5.4).");
      const appNode = named.get("approx");
      if (!appNode) return alone(args[0]!, "The first argument of quantile").quantile(valueOf(args[1]!) as number);
      const appPart = evalScalarNamed(appNode, "approx", "quantile()");
      if (appPart instanceof Ex) return fail("E-TYPE", "quantile() approx must be a boolean, not an expression.");
      return alone(args[0]!, "The first argument of quantile").quantile(valueOf(args[1]!) as number, { approx: valueOf(appPart) });
    }
    if (name === "std" || name === "var") {
      const ddofNode = named.get("ddof");
      if (ddofNode && args.length > 1) fail("E-TYPE", `${name}() received both positional and named ddof.`);
      if (args.length < 1 || args.length > 2) return fail("E-TYPE", `${name} takes one expression and an optional ddof (0 or 1) in a formula (spec §5.4).`);
      const target = alone(args[0]!, `The argument of ${name}`) as unknown as Methods;
      if (ddofNode) {
        const dPart = evalScalarNamed(ddofNode, "ddof", `${name}()`);
        if (dPart instanceof Ex) return fail("E-TYPE", "ddof must be 0 or 1, not an expression (spec §5.4).");
        return target[name]!({ ddof: valueOf(dPart) });
      }
      if (args.length === 1) return target[name]!();
      if (args[1] instanceof Ex) return fail("E-TYPE", "ddof must be 0 or 1, not an expression (spec §5.4).");
      return target[name]!({ ddof: valueOf(args[1]!) });
    }
    if (name === "cov") {
      const ddofNode = named.get("ddof");
      if (ddofNode && args.length > 2) fail("E-TYPE", "cov() received both positional and named ddof.");
      if (args.length < 2 || args.length > 3) return fail("E-TYPE", "cov takes two expressions and an optional ddof (0 or 1) in a formula (spec §5.4).");
      const a = alone(args[0]!, "The first argument of cov");
      const b = alone(args[1]!, "The second argument of cov");
      if (ddofNode) {
        const dPart = evalScalarNamed(ddofNode, "ddof", "cov()");
        if (dPart instanceof Ex) return fail("E-TYPE", "ddof must be 0 or 1, not an expression (spec §5.4).");
        return a.cov(b, { ddof: valueOf(dPart) });
      }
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
      const keys = args.slice(1).map((part, i) => orderArg(part, `Key ${i + 1} of ${name}`, scope));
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
  };

  /** Build `.over(...)`, `.cum(...)`, or `.roll(...)` window scopes to canonical IR (decisions 0187, 0206). */
  const buildWindowScope = (kind: ".over" | ".cum" | ".roll", targetNode: Formula, rawArgs: readonly Formula[]): Ex => {
    let target = alone(build(targetNode), `The expression before ${kind}()`);
    if (kind === ".over") {
      const { pos, named } = splitArgs(rawArgs, ".over()", ["by", "orderBy", "support"]);
      if (pos.length === 1 && named.size === 0) {
        const p0 = build(pos[0]!);
        if (isWindowSpecPart(p0)) return target.over(resolveWindowSpec(p0.value, scope));
        if (isPlainOptions(p0)) {
          const opts = resolveOptionsObject(p0.value, scope);
          if ("orderBy" in opts && opts["orderBy"] !== undefined) {
            target = withKernelOrder(target, opts["orderBy"]);
            const rest = { ...opts };
            delete rest["orderBy"];
            return Object.keys(rest).length ? target.over(rest) : target.over();
          }
          return target.over(opts);
        }
        return target.over({ by: [alone(p0, "Partition key 1 of .over")] });
      }
      const posParts = pos.map(build);
      if (posParts.some(isWindowSpecPart)) {
        fail("E-TYPE", ".over() cannot mix an interpolated WindowSpec with additional positional or named arguments.");
      }
      if (pos.length > 0 && named.has("by")) fail("E-TYPE", ".over() received both positional partition keys and named by.");
      const opts: { by?: unknown; support?: unknown } = {};
      if (posParts.length > 0) opts.by = posParts.map((p, i) => alone(p, `Partition key ${i + 1} of .over`));
      else if (named.has("by")) opts.by = evalKeyList(named.get("by")!, "Partition key of .over");
      if (named.has("support")) {
        const sPart = evalScalarNamed(named.get("support")!, "support", ".over()");
        if (sPart instanceof Ex) fail("E-TYPE", ".over() support must be 'joint' or 'perLeaf', not an expression.");
        opts.support = valueOf(sPart);
      }
      if (named.has("orderBy")) {
        target = withKernelOrder(target, evalOrderList(named.get("orderBy")!, "Order key of .over"));
      }
      return Object.keys(opts).length ? target.over(opts) : target.over();
    }
    if (kind === ".cum") {
      const { pos, named } = splitArgs(rawArgs, ".cum()", ["by", "orderBy", "support"]);
      if (pos.length === 1 && named.size === 0) {
        const p0 = build(pos[0]!);
        if (isWindowSpecPart(p0)) return target.cum(resolveWindowSpec(p0.value, scope));
        if (isPlainOptions(p0)) return target.cum(resolveOptionsObject(p0.value, scope));
        return target.cum({ orderBy: [orderArg(p0, "Order key 1 of .cum", scope)] });
      }
      const posParts = pos.map(build);
      if (posParts.some(isWindowSpecPart)) {
        fail("E-TYPE", ".cum() cannot mix an interpolated WindowSpec with additional positional or named arguments.");
      }
      if (pos.length > 0 && named.has("orderBy")) fail("E-TYPE", ".cum() received both positional order keys and named orderBy.");
      const opts: { by?: unknown; orderBy?: unknown; support?: unknown } = {};
      if (named.has("by")) opts.by = evalKeyList(named.get("by")!, "Partition key of .cum");
      if (posParts.length > 0) opts.orderBy = posParts.map((p, i) => orderArg(p, `Order key ${i + 1} of .cum`, scope));
      else if (named.has("orderBy")) opts.orderBy = evalOrderList(named.get("orderBy")!, "Order key of .cum");
      if (named.has("support")) {
        const sPart = evalScalarNamed(named.get("support")!, "support", ".cum()");
        if (sPart instanceof Ex) fail("E-TYPE", ".cum() support must be 'joint' or 'perLeaf', not an expression.");
        opts.support = valueOf(sPart);
      }
      return Object.keys(opts).length ? target.cum(opts) : target.cum();
    }
    // .roll(...)
    const { pos, named } = splitArgs(rawArgs, ".roll()", ["window", "on", "closed", "rows", "preceding", "following", "orderBy", "by", "minPeriods", "support"]);
    if (pos.length === 0 && named.size === 0) {
      return fail("E-TYPE", "roll() requires a row count or time window: .roll(3, ts), .roll('7d', ts), .roll(2, 2, ts), .roll('1h', '30m', ts), .roll(rows: 3, orderBy: ts), .roll(${windowSpec}), or .roll(${{ rows: 3, orderBy: 'ts' }}).");
    }
    if (pos.length === 1 && named.size === 0) {
      const p0 = build(pos[0]!);
      if (isWindowSpecPart(p0)) return target.roll(resolveWindowSpec(p0.value, scope));
      if (isPlainOptions(p0)) return target.roll(resolveOptionsObject(p0.value, scope));
      if (p0 instanceof Ex) return fail("E-TYPE", "roll() first argument must be a row count (number), duration string ('7d'), WindowSpec, or options object, not an expression.");
      const v0 = valueOf(p0);
      if (typeof v0 === "number") return target.roll({ rows: v0 });
      if (typeof v0 === "string" || Array.isArray(v0)) return target.roll({ window: v0 });
      return fail("E-TYPE", `roll() first argument must be a row count (number) or duration string ('7d'), got ${typeof v0}.`);
    }
    const namedOpts: Record<string, unknown> = {};
    if (named.has("by")) namedOpts["by"] = evalKeyList(named.get("by")!, "Partition key of .roll");
    if (named.has("orderBy")) namedOpts["orderBy"] = evalOrderList(named.get("orderBy")!, "Order key of .roll");
    if (named.has("on")) {
      const p = evalScalarNamed(named.get("on")!, "on", ".roll()");
      namedOpts["on"] = p instanceof Ex ? p : valueOf(p);
    }
    for (const scalarKey of ["window", "closed", "rows", "preceding", "following", "minPeriods", "support"] as const) {
      if (named.has(scalarKey)) {
        const p = evalScalarNamed(named.get(scalarKey)!, scalarKey, ".roll()");
        if (p instanceof Ex) fail("E-TYPE", `.roll() ${scalarKey} must be a literal value, not an expression.`);
        namedOpts[scalarKey] = valueOf(p);
      }
    }
    const mergeWindowSpecOpts = (w: WindowSpecImpl, extra: Record<string, unknown>): Record<string, unknown> => {
      const base: Record<string, unknown> = { ...resolveWindowSpec(w, scope) };
      for (const [k, v] of Object.entries(extra)) {
        if (k in base) fail("E-TYPE", `.roll() received ${JSON.stringify(k)} in both the interpolated WindowSpec and named/positional arguments.`);
        base[k] = v;
      }
      return base;
    };
    const isRollBoundPart = (p: Part): p is { readonly value: unknown; readonly text?: string } => {
      if (p instanceof Ex || isWindowSpecPart(p) || isPlainOptions(p)) return false;
      const v = valueOf(p);
      return typeof v === "number" || typeof v === "string" || Array.isArray(v);
    };
    const opts: Record<string, unknown> = {};
    if (pos.length > 0) {
      const p0 = build(pos[0]!);
      if (isWindowSpecPart(p0)) {
        if (pos.length > 1) fail("E-TYPE", ".roll() cannot mix an interpolated WindowSpec with extra positional arguments.");
        return target.roll(mergeWindowSpecOpts(p0.value, namedOpts));
      }
      if (isPlainOptions(p0)) {
        fail("E-TYPE", ".roll() cannot mix an interpolated options object with additional positional or named arguments.");
      }
      if (p0 instanceof Ex) return fail("E-TYPE", "roll() first argument must be a row count (number) or duration string ('7d'), not an expression.");
      const v0 = valueOf(p0);
      const hasNamedBounds = named.has("rows") || named.has("window") || named.has("preceding") || named.has("following");
      const isDurationBound = (v: unknown): boolean => typeof v === "string" || Array.isArray(v);
      if (typeof v0 !== "number" && !isDurationBound(v0)) {
        return fail("E-TYPE", `roll() first argument must be a row count (number) or duration string ('7d'), got ${typeof v0}.`);
      }
      if (hasNamedBounds) fail("E-TYPE", ".roll() received both positional window bounds and named rows/window/preceding/following.");
      if (pos.length >= 2) {
        const p1 = build(pos[1]!);
        if (isRollBoundPart(p1)) {
          const v1 = valueOf(p1);
          if (isDurationBound(v0) || isDurationBound(v1)) {
            if (pos.length > 3) fail("E-TYPE", "Time-based .roll(preceding, following, on) accepts at most one positional time column after the window durations.");
            if (pos.length === 3) {
              const p2 = build(pos[2]!);
              if (isWindowSpecPart(p2)) {
                if (isRollingSpec(p2.value)) fail("E-TYPE", ".roll() cannot combine positional (preceding, following) durations with a rolling WindowSpec.");
                return target.roll(mergeWindowSpecOpts(p2.value, { preceding: v0, following: v1, ...namedOpts }));
              }
              if (named.has("on")) fail("E-TYPE", ".roll() received both positional time column and named on.");
              opts["on"] = alone(p2, "The time column of .roll");
            }
            opts["preceding"] = v0;
            opts["following"] = v1;
          } else {
            if (pos.length === 3) {
              const p2 = build(pos[2]!);
              if (isWindowSpecPart(p2)) {
                if (isRollingSpec(p2.value)) fail("E-TYPE", ".roll() cannot combine positional (preceding, following) bounds with a rolling WindowSpec.");
                return target.roll(mergeWindowSpecOpts(p2.value, { preceding: v0, following: v1, ...namedOpts }));
              }
              if (named.has("orderBy")) fail("E-TYPE", ".roll() received both positional order keys and named orderBy.");
              opts["orderBy"] = [orderArg(p2, "Order key 1 of .roll", scope)];
            } else if (pos.length > 3) {
              if (named.has("orderBy")) fail("E-TYPE", ".roll() received both positional order keys and named orderBy.");
              opts["orderBy"] = pos.slice(2).map((n, i) => orderArg(build(n), `Order key ${i + 1} of .roll`, scope));
            }
            opts["preceding"] = v0;
            opts["following"] = v1;
          }
        } else if (typeof v0 === "number") {
          if (pos.length === 2) {
            if (isWindowSpecPart(p1)) {
              if (isRollingSpec(p1.value)) fail("E-TYPE", ".roll() cannot combine a positional row count with a rolling WindowSpec.");
              return target.roll(mergeWindowSpecOpts(p1.value, { rows: v0, ...namedOpts }));
            }
            if (named.has("orderBy")) fail("E-TYPE", ".roll() received both positional order keys and named orderBy.");
            opts["orderBy"] = [orderArg(p1, "Order key 1 of .roll", scope)];
            opts["rows"] = v0;
          } else {
            if (named.has("orderBy")) fail("E-TYPE", ".roll() received both positional order keys and named orderBy.");
            opts["orderBy"] = [orderArg(p1, "Order key 1 of .roll", scope), ...pos.slice(2).map((n, i) => orderArg(build(n), `Order key ${i + 2} of .roll`, scope))];
            opts["rows"] = v0;
          }
        } else {
          if (pos.length > 2) fail("E-TYPE", "Time-based .roll(window, on) accepts at most one positional time column after the window duration.");
          if (isWindowSpecPart(p1)) {
            if (isRollingSpec(p1.value)) fail("E-TYPE", ".roll() cannot combine a positional window duration with a rolling WindowSpec.");
            return target.roll(mergeWindowSpecOpts(p1.value, { window: v0, ...namedOpts }));
          }
          if (named.has("on")) fail("E-TYPE", ".roll() received both positional time column and named on.");
          opts["on"] = alone(p1, "The time column of .roll");
          opts["window"] = v0;
        }
      } else if (typeof v0 === "number") {
        opts["rows"] = v0;
      } else {
        opts["window"] = v0;
      }
    }
    return target.roll({ ...opts, ...namedOpts });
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
      case "named":
      case "list":
        return fail("E-TYPE", `Unexpected ${node.kind} outside function arguments.`);
      case "call": {
        if (REDUCTION_SET.has(node.name)) return buildReduction(node.name, node.args);
        if (node.name === "shift" || node.name === "lag" || node.name === "lead" || node.name === "diff" || node.name === "pctChange") {
          const allowDefault = node.name === "shift" || node.name === "lag" || node.name === "lead";
          const { pos, named } = splitArgs(node.args, `${node.name}()`, allowDefault ? ["by", "orderBy", "default"] : ["by", "orderBy"]);
          if (pos.length < 1) return fail("E-TYPE", `${node.name}() requires an expression argument: ${node.name}(x[, n][, by: ..., orderBy: ...]).`);
          const targetEx = alone(build(pos[0]!), `The first argument of ${node.name}`);
          const target = targetEx as unknown as Methods;
          const coerceDefault = (dPart: Part): unknown => (dPart instanceof Ex ? dPart : isNullPart(dPart) ? null : valueOf(dPart, targetEx));
          const evalDefault = (): unknown => coerceDefault(evalScalarNamed(named.get("default")!, "default", `${node.name}()`));
          const checkPartitionSpec = (resolved: WindowSpecImpl): void => {
            if (isRollingSpec(resolved) || resolved.on !== undefined || resolved.closed !== undefined || resolved.minPeriods !== undefined) {
              fail("E-TYPE", `${node.name}() cannot use a rolling window spec ({ rows } / { window } / { preceding } / { following } / { minPeriods }); pass a partition/order window without rolling bounds.`);
            }
          };
          const unpackSpecArg = (spec: WindowSpecImpl, extraDefault?: { readonly value: unknown }): unknown => {
            const resolved = resolveWindowSpec(spec, scope);
            if (extraDefault) {
              if (named.size > 0) fail("E-TYPE", `${node.name}() cannot mix an interpolated WindowSpec with named arguments.`);
              checkPartitionSpec(resolved);
              return { window: resolved, default: extraDefault.value };
            }
            if (named.size === 0) return resolved;
            if (allowDefault && named.size === 1 && named.has("default")) {
              checkPartitionSpec(resolved);
              return { window: resolved, default: evalDefault() };
            }
            return fail("E-TYPE", `${node.name}() cannot mix an interpolated WindowSpec with named arguments.`);
          };
          let n: unknown = 1;
          let opts: unknown;
          let fromSpecOrObj = false;
          let posDefault: { readonly value: unknown } | undefined;
          if (pos.length === 2) {
            const p1 = build(pos[1]!);
            if (isWindowSpecPart(p1)) {
              opts = unpackSpecArg(p1.value);
              fromSpecOrObj = true;
            } else if (isPlainOptions(p1)) {
              if (named.size > 0) fail("E-TYPE", `${node.name}() cannot mix an interpolated options object with named arguments.`);
              opts = resolveOptionsObject(p1.value, scope);
              fromSpecOrObj = true;
            } else {
              if (p1 instanceof Ex) fail("E-TYPE", `${node.name}() offset must be an integer, not an expression.`);
              n = valueOf(p1);
            }
          } else if (pos.length === 3) {
            const p1 = build(pos[1]!);
            const p2 = build(pos[2]!);
            if (allowDefault && isWindowSpecPart(p1)) {
              if (!isPlainOptions(p2)) {
                fail("E-TYPE", `${node.name}() expects a { default } options object after an interpolated WindowSpec: ${node.name}(x, \${windowSpec}, \${{ default: 0 }}).`);
              }
              if (named.size > 0) fail("E-TYPE", `${node.name}() cannot mix an interpolated WindowSpec with named arguments.`);
              return target[node.name]!(1, resolveWindowSpec(p1.value, scope), resolveOptionsObject(p2.value, scope));
            }
            if (p1 instanceof Ex) fail("E-TYPE", `${node.name}() offset must be an integer, not an expression.`);
            n = valueOf(p1);
            if (isWindowSpecPart(p2)) {
              opts = unpackSpecArg(p2.value);
              fromSpecOrObj = true;
            } else if (isPlainOptions(p2)) {
              if (named.size > 0) fail("E-TYPE", `${node.name}() cannot mix an interpolated options object with named arguments.`);
              opts = resolveOptionsObject(p2.value, scope);
              fromSpecOrObj = true;
            } else if (allowDefault) {
              if (named.has("default")) fail("E-TYPE", `${node.name}() received both positional and named default.`);
              posDefault = { value: coerceDefault(p2) };
            } else {
              fail("E-TYPE", `${node.name}() expects named options (by:, orderBy:), an interpolated WindowSpec, or an options object after the offset: ${node.name}(x, 1, by: sym, orderBy: ts).`);
            }
          } else if (pos.length === 4 && allowDefault) {
            const p1 = build(pos[1]!);
            if (p1 instanceof Ex) fail("E-TYPE", `${node.name}() offset must be an integer, not an expression.`);
            n = valueOf(p1);
            const p2 = build(pos[2]!);
            const p3 = build(pos[3]!);
            if (isWindowSpecPart(p2)) {
              if (!isPlainOptions(p3)) {
                fail("E-TYPE", `${node.name}() expects the default value before the WindowSpec (${node.name}(x, 1, defaultVal, \${windowSpec})) or a { default } options object after it (${node.name}(x, 1, \${windowSpec}, \${{ default: 0 }})).`);
              }
              if (named.size > 0) fail("E-TYPE", `${node.name}() cannot mix an interpolated WindowSpec with named arguments.`);
              return target[node.name]!(n, resolveWindowSpec(p2.value, scope), resolveOptionsObject(p3.value, scope));
            }
            if (isPlainOptions(p2)) {
              fail("E-TYPE", `${node.name}() expects the default value before the WindowSpec or options object: ${node.name}(x, 1, defaultVal, \${windowSpec}).`);
            }
            if (named.has("default")) fail("E-TYPE", `${node.name}() received both positional and named default.`);
            const defVal = coerceDefault(p2);
            if (isWindowSpecPart(p3)) {
              opts = unpackSpecArg(p3.value, { value: defVal });
              fromSpecOrObj = true;
            } else if (isPlainOptions(p3)) {
              if (named.size > 0) fail("E-TYPE", `${node.name}() cannot mix an interpolated options object with named arguments.`);
              const resolvedObj = resolveOptionsObject(p3.value, scope);
              if ("default" in resolvedObj) fail("E-TYPE", `${node.name}() received both positional default and default in options object.`);
              opts = { ...resolvedObj, default: defVal };
              fromSpecOrObj = true;
            } else {
              fail("E-TYPE", `${node.name}() expects an interpolated WindowSpec or options object as its 4th argument.`);
            }
          } else if (pos.length > 3) {
            return fail("E-TYPE", `${node.name}() takes at most (expr[, n][, default][, options]) plus named by:/orderBy: arguments.`);
          }
          if (!fromSpecOrObj && (named.size > 0 || posDefault !== undefined)) {
            const builtOpts: { by?: unknown; orderBy?: unknown; default?: unknown } = {};
            if (named.has("by")) builtOpts.by = evalKeyList(named.get("by")!, `Partition key of ${node.name}`);
            if (named.has("orderBy")) builtOpts.orderBy = evalOrderList(named.get("orderBy")!, `Order key of ${node.name}`);
            if (named.has("default")) builtOpts.default = evalDefault();
            else if (posDefault !== undefined) builtOpts.default = posDefault.value;
            opts = builtOpts;
          }
          return opts === undefined ? target[node.name]!(n) : target[node.name]!(n, opts);
        }
        if (node.name === "asc" || node.name === "desc") {
          const { pos, named } = splitArgs(node.args, `${node.name}()`, ["nulls", "collate"]);
          if (pos.length < 1 || pos.length > 2) return fail("E-TYPE", `${node.name}() takes a sort key expression and optional nulls ('first'|'last'): ${node.name}(score[, 'first']).`);
          const target = alone(build(pos[0]!), `The argument of ${node.name}`);
          const opts: { nulls?: unknown; collate?: unknown } = {};
          if (pos.length === 2) {
            if (named.has("nulls")) fail("E-TYPE", `${node.name}() received both positional and named nulls.`);
            const p1 = build(pos[1]!);
            if (p1 instanceof Ex) fail("E-TYPE", `${node.name}() nulls placement must be 'first' or 'last', not an expression.`);
            opts.nulls = valueOf(p1);
          }
          if (named.has("nulls")) {
            const p = evalScalarNamed(named.get("nulls")!, "nulls", `${node.name}()`);
            if (p instanceof Ex) fail("E-TYPE", `${node.name}() nulls placement must be 'first' or 'last', not an expression.`);
            opts.nulls = valueOf(p);
          }
          if (named.has("collate")) {
            const p = evalScalarNamed(named.get("collate")!, "collate", `${node.name}()`);
            if (p instanceof Ex) fail("E-TYPE", `${node.name}() collate must be a string literal, not an expression.`);
            opts.collate = valueOf(p);
          }
          const make = node.name === "asc" ? ascSpec : descSpec;
          return { value: Object.keys(opts).length ? make(target, opts) : make(target) };
        }
        if (node.name === "dt.parse") {
          const { pos, named } = splitArgs(node.args, "dt.parse()", ["type", "tz", "format"]);
          if (pos.length < 1 || pos.length > 3) {
            return fail("E-TYPE", "dt.parse() takes a string expression and optional options: dt.parse(s[, tz][, format]) or dt.parse(s, type: ..., tz: ..., format: ...) (spec §5.4).");
          }
          const recv = alone(build(pos[0]!), "The receiver of dt.parse");
          const opts: { type?: TypeSpecImpl; tz?: unknown; format?: unknown } = {};
          if (pos.length === 2) {
            const p1 = build(pos[1]!);
            if (isPlainOptions(p1)) {
              if (named.size > 0) fail("E-TYPE", "dt.parse() cannot mix an interpolated options object with named arguments.");
              const raw = resolveOptionsObject(p1.value, scope);
              if ("type" in raw && typeof raw["type"] === "string") {
                raw["type"] = resolveFormulaType({ value: raw["type"] }, "dt.parse");
              }
              return (recv.dt as unknown as Methods)["parse"]!(raw);
            }
            if (!(p1 instanceof Ex) && p1.text === undefined && p1.value !== null && typeof p1.value === "object" && "rt" in (p1.value as object)) {
              if (named.has("type")) fail("E-TYPE", "dt.parse() received both positional and named type.");
              opts.type = p1.value as TypeSpecImpl;
            } else {
              if (named.has("tz")) fail("E-TYPE", "dt.parse() received both positional and named tz.");
              if (p1 instanceof Ex) fail("E-TYPE", "dt.parse() tz must be a string literal, not an expression.");
              opts.tz = valueOf(p1);
            }
          } else if (pos.length === 3) {
            if (named.has("tz")) fail("E-TYPE", "dt.parse() received both positional and named tz.");
            if (named.has("format")) fail("E-TYPE", "dt.parse() received both positional and named format.");
            const p1 = build(pos[1]!);
            const p2 = build(pos[2]!);
            if (p1 instanceof Ex) fail("E-TYPE", "dt.parse() tz must be a string literal, not an expression.");
            if (p2 instanceof Ex) fail("E-TYPE", "dt.parse() format must be a string literal, not an expression.");
            opts.tz = valueOf(p1);
            opts.format = valueOf(p2);
          }
          if (named.has("type")) {
            opts.type = resolveFormulaType(evalScalarNamed(named.get("type")!, "type", "dt.parse()"), "dt.parse");
          }
          if (named.has("tz")) {
            const p = evalScalarNamed(named.get("tz")!, "tz", "dt.parse()");
            if (p instanceof Ex) fail("E-TYPE", "dt.parse() tz must be a string literal, not an expression.");
            opts.tz = valueOf(p);
          }
          if (named.has("format")) {
            const p = evalScalarNamed(named.get("format")!, "format", "dt.parse()");
            if (p instanceof Ex) fail("E-TYPE", "dt.parse() format must be a string literal, not an expression.");
            opts.format = valueOf(p);
          }
          return Object.keys(opts).length ? (recv.dt as unknown as Methods)["parse"]!(opts) : (recv.dt as unknown as Methods)["parse"]!();
        }
        // Reject named args on all other functions cleanly before evaluating positional args.
        const { pos } = splitArgs(node.args, `${node.name}()`);
        const args = pos.map(build);
        if (node.name.startsWith("fn.")) return serverCall(node.name.slice(3), args.map((arg) => (arg instanceof Ex ? arg : valueOf(arg))), false);
        if (node.name.startsWith("geo.")) {
          const opName = node.name.slice(4);
          return (geo as Record<string, (...a: unknown[]) => Ex>)[opName]!(...args.map((arg) => (arg instanceof Ex ? arg : valueOf(arg))));
        }
        if (node.name === "now") {
          if (args.length !== 0) return fail("E-TYPE", `now() takes no arguments, got ${args.length}.`);
          return NOW;
        }
        if (node.name === "ago") {
          if (args.length !== 1) return fail("E-TYPE", `ago() takes one duration argument, got ${args.length}.`);
          if (args[0] instanceof Ex) return fail("E-TYPE", "ago() duration must be a string literal, not an expression.");
          return ago(valueOf(args[0]!));
        }
        if (node.name === "agoDate") {
          if (args.length < 1 || args.length > 2) return fail("E-TYPE", `agoDate() takes a duration and optional timezone, got ${args.length} arguments.`);
          if (args[0] instanceof Ex) return fail("E-TYPE", "agoDate() duration must be a string literal, not an expression.");
          if (args.length === 1) return agoDate(valueOf(args[0]!));
          if (args[1] instanceof Ex) return fail("E-TYPE", "agoDate() timezone must be a string literal, not an expression.");
          const tzArg = valueOf(args[1]!);
          return agoDate(valueOf(args[0]!), typeof tzArg === "string" ? { tz: tzArg } : tzArg);
        }
        if (node.name === "endOfMonth" || node.name === "dt.endOfMonth" || node.name === "dt.endOfWeek") {
          if (args.length < 1 || args.length > 2) return fail("E-TYPE", `${node.name}() takes a date/time expression and optional timezone.`);
          const recv = alone(args[0]!, `The receiver of ${node.name}`);
          const method = node.name === "dt.endOfWeek" ? "endOfWeek" : "endOfMonth";
          if (args.length === 1) return (recv as unknown as Methods)[method]!();
          if (args[1] instanceof Ex) return fail("E-TYPE", `${node.name}() timezone must be a string literal, not an expression.`);
          const tzArg = valueOf(args[1]!);
          return (recv as unknown as Methods)[method]!(typeof tzArg === "string" ? { tz: tzArg } : tzArg);
        }
        if (node.name === "abs" || node.name === "widen" || node.name === "isNaN" || node.name === "nanToNull" || node.name === "isFinite" || node.name === "isInfinite" || node.name === "finiteOrNull") {
          if (args.length !== 1) return fail("E-TYPE", `${node.name}() takes one expression in a formula (spec §5.4).`);
          return (alone(args[0]!, `The argument of ${node.name}`) as unknown as Methods)[node.name]!();
        }
        if (node.name === "eqNullSafe") {
          if (args.length !== 2) return fail("E-TYPE", "eqNullSafe() takes two arguments in a formula: eqNullSafe(a, b) (spec §5.4).");
          return buildBinaryMethod("eqNullSafe", args[0]!, args[1]!, "eqNullSafe", true);
        }
        if (node.name === "inRange") {
          if (args.length !== 3) return fail("E-TYPE", "inRange() takes a date/time expression and two bounds in a formula: inRange(ts, from, to) (spec §5.4).");
          const target = alone(args[0]!, "The first argument of inRange");
          const from = args[1] instanceof Ex ? args[1] : isNullPart(args[1]!) ? null : valueOf(args[1]!, target);
          const to = args[2] instanceof Ex ? args[2] : isNullPart(args[2]!) ? null : valueOf(args[2]!, target);
          return target.inRange(from, to);
        }
        if (node.name === "floordiv" || node.name === "divOrNull" || node.name === "divOrZero") {
          if (args.length !== 2) return fail("E-TYPE", `${node.name}() takes two numeric arguments in a formula: ${node.name}(a, b) (spec §5.4).`);
          return buildBinaryMethod(node.name, args[0]!, args[1]!, node.name, false);
        }
        if (node.name === "cast") {
          if (args.length !== 2) return fail("E-TYPE", "cast() takes an expression and a target type in a formula: cast(x, ${t.Float64}) or cast(x, 'Float64') (spec §5.4).");
          return alone(args[0]!, "The first argument of cast").cast(resolveFormulaType(args[1]!, "cast"));
        }
        if (node.name === "concat") {
          if (args.length === 0) return fail("E-TYPE", "concat() requires at least 1 argument in a formula.");
          const mapped = args.map((arg) => (arg instanceof Ex ? arg : isNullPart(arg) ? null : valueOf(arg)));
          return concat(...mapped);
        }
        if (node.name === "concatWs") {
          const [sepPart, ...parts] = args;
          if (sepPart === undefined || parts.length === 0) return fail("E-TYPE", "concatWs() requires a separator and at least one part in a formula: concatWs('-', a, b).");
          const sep = sepPart instanceof Ex ? sepPart : isNullPart(sepPart) ? null : valueOf(sepPart);
          const mapped = parts.map((arg) => (arg instanceof Ex ? arg : isNullPart(arg) ? null : valueOf(arg)));
          return concatWs(sep, ...mapped);
        }
        if (node.name === "mapValues") {
          if (args.length < 2 || args.length > 3) return fail("E-TYPE", "mapValues() takes an expression, an interpolated mapping object, and an optional fallback: mapValues(col, ${{ a: 1 }}[, fallback]).");
          const recv = alone(args[0]!, "The first argument of mapValues");
          if (args[1] instanceof Ex || !isPlainOptions(args[1]!)) {
            return fail("E-TYPE", "mapValues() requires an interpolated plain object as its second argument: mapValues(col, ${{ a: 1, b: 2 }}[, fallback]).");
          }
          const rec = resolveOptionsObject(args[1]!.value, scope);
          if (args.length === 2) return recv.mapValues(rec);
          const fbPart = args[2]!;
          const fb = fbPart instanceof Ex ? fbPart : isNullPart(fbPart) ? null : valueOf(fbPart);
          return recv.mapValues(rec, fb);
        }
        if (node.name === "subquery") {
          if (args.length !== 1 || args[0] instanceof Ex) {
            return fail("E-TYPE", "subquery() requires an interpolated single-column Frame or LocalFrame: subquery(${frame}).");
          }
          return subqueryImpl(valueOf(args[0]!));
        }
        if (node.name === "dictGet") {
          if (args.length < 3 || args.length > 4) {
            return fail("E-TYPE", "dictGet() takes (dictionary, attribute, key[, defaultOrNull]) in a formula (spec §5.4).");
          }
          if (args[0] instanceof Ex || args[1] instanceof Ex) {
            return fail("E-TYPE", "dictGet() dictionary and attribute must be string literals, not expressions.");
          }
          const dictArg = valueOf(args[0]!);
          const attrArg = valueOf(args[1]!);
          const keyArg = args[2] instanceof Ex ? args[2] : valueOf(args[2]!);
          if (args.length === 3) return dictGetImpl(dictArg, attrArg, keyArg);
          const optPart = args[3]!;
          if (isNullPart(optPart)) return dictGetImpl(dictArg, attrArg, keyArg, { orNull: true });
          if (optPart instanceof Ex) return dictGetImpl(dictArg, attrArg, keyArg, { default: optPart });
          const rawOpt = valueOf(optPart);
          if (rawOpt !== null && typeof rawOpt === "object" && !Array.isArray(rawOpt) && !(rawOpt instanceof Placeholder) && ("orNull" in (rawOpt as object) || "default" in (rawOpt as object))) {
            return dictGetImpl(dictArg, attrArg, keyArg, rawOpt as { readonly orNull?: unknown; readonly default?: unknown });
          }
          return dictGetImpl(dictArg, attrArg, keyArg, { default: rawOpt });
        }
        if (node.name === "if") {
          if (args.length !== 2 && args.length !== 3) {
            return fail("E-TYPE", "if() takes 2 or 3 arguments in a formula: if(cond, then[, else]) (spec §5.4).");
          }
          const cond = alone(args[0]!, "The condition of if");
          const outcomeParts = args.slice(1);
          const peer =
            outcomeParts.find((p): p is Ex => p instanceof Ex && p.rt.kind === "decimal") ??
            outcomeParts.find((p): p is Ex => p instanceof Ex && p.rt.kind !== "any") ??
            outcomeParts.find((p): p is Ex => p instanceof Ex);
          const thenVal = args[1] instanceof Ex ? args[1] : isNullPart(args[1]!) ? null : valueOf(args[1]!, peer);
          if (args.length === 2) return when([[cond, thenVal]]);
          const elseVal = args[2] instanceof Ex ? args[2] : isNullPart(args[2]!) ? null : valueOf(args[2]!, peer);
          return when([[cond, thenVal]], elseVal);
        }
        if (node.name === "when") {
          if (args.length < 2) {
            return fail("E-TYPE", "when() takes condition/value pairs and an optional else value: when(c1, v1[, c2, v2, ...][, else]) (spec §5.4).");
          }
          const hasElse = args.length % 2 === 1;
          const pairCount = Math.floor(args.length / 2);
          const outcomeParts = [];
          for (let i = 0; i < pairCount; i++) outcomeParts.push(args[i * 2 + 1]!);
          if (hasElse) outcomeParts.push(args[args.length - 1]!);
          const peer =
            outcomeParts.find((p): p is Ex => p instanceof Ex && p.rt.kind === "decimal") ??
            outcomeParts.find((p): p is Ex => p instanceof Ex && p.rt.kind !== "any") ??
            outcomeParts.find((p): p is Ex => p instanceof Ex);
          const pairs: [Ex, unknown][] = [];
          for (let i = 0; i < pairCount; i++) {
            const c = alone(args[i * 2]!, `Condition ${i + 1} of when`);
            const vPart = args[i * 2 + 1]!;
            const v = vPart instanceof Ex ? vPart : isNullPart(vPart) ? null : valueOf(vPart, peer);
            pairs.push([c, v]);
          }
          if (!hasElse) return when(pairs);
          const ePart = args[args.length - 1]!;
          const elseVal = ePart instanceof Ex ? ePart : isNullPart(ePart) ? null : valueOf(ePart, peer);
          return when(pairs, elseVal);
        }
        if (node.name === "map.at") {
          if (args.length !== 2) return fail("E-TYPE", "map.at() takes a map expression and a key in a formula: map.at(m, key) (spec §5.4).");
          const recv = alone(args[0]!, "The receiver of map.at");
          const keyPeer = recv.rt.key ? new Ex(recv.node, "row", recv.rt.key, false) : undefined;
          return recv.at(args[1] instanceof Ex ? args[1] : valueOf(args[1]!, keyPeer));
        }
        if (node.name === "map.keys") {
          if (args.length !== 1) return fail("E-TYPE", "map.keys() takes one map expression in a formula (spec §5.4).");
          return alone(args[0]!, "The receiver of map.keys").keys();
        }
        if (node.name === "isNull" || node.name === "notNull") {
          if (args.length !== 1) return fail("E-TYPE", `${node.name} takes one expression in a formula (spec §5.4).`);
          return (alone(args[0]!, `The argument of ${node.name}`) as unknown as Methods)[node.name]!();
        }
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
          if (!firstEx) {
            const ph = args.find((a): a is { readonly value: Placeholder } => !(a instanceof Ex) && a.value instanceof Placeholder);
            if (ph) {
              return fail("E-PARAM", `Parameter ${JSON.stringify(ph.value.name)} in ${node.name}() requires an explicit type when no column or expression argument is present: param(name, type).`, {
                suggestion: "Write param(name, type).",
              });
            }
            return fail("E-TYPE", `${node.name}() requires at least one column or expression argument.`);
          }
          const mapped = args.map((arg) => (arg instanceof Ex ? arg : isNullPart(arg) ? null : valueOf(arg, firstEx)));
          return multiBuiltin(node.name, mapped);
        }
        const name = node.name as keyof typeof BUILTINS;
        if (name === "arr.map" || name === "arr.filter" || name === "arr.exists" || name === "arr.all") return fail("E-TYPE", `${name} requires a callback function, which cannot be written inside a formula (spec §5.4).`, { suggestion: `Call it on the expression instead: expr\`xs\`.${name}((x) => ...).` });
        if (name === "str.concatWs") {
          const [sepPart, ...parts] = args;
          if (sepPart === undefined || parts.length === 0) return fail("E-TYPE", "str.concatWs requires a separator and at least one part in a formula: str.concatWs('-', a, b).");
          const sep = sepPart instanceof Ex ? sepPart : isNullPart(sepPart) ? null : valueOf(sepPart);
          const mapped = parts.map((arg) => (arg instanceof Ex ? arg : isNullPart(arg) ? null : valueOf(arg)));
          return concatWs(sep, ...mapped);
        }
        if (name === "tryCast") {
          if (args.length !== 2) return fail("E-TYPE", "tryCast() takes an expression and a target type in a formula: tryCast(x, ${t.Float64}) or tryCast(x, 'Float64') (spec §5.4).");
          return alone(args[0]!, "The first argument of tryCast").tryCast(resolveFormulaType(args[1]!, "tryCast"));
        }
        if (name === "jsonPath") {
          if (args.length !== 3) return fail("E-TYPE", "jsonPath() takes a JSON expression, path string, and target type in a formula: jsonPath(j, 'a.b', ${t.Float64}).");
          const recv = alone(args[0]!, "The receiver of jsonPath");
          const pathArg = args[1] instanceof Ex ? args[1] : valueOf(args[1]!);
          return recv.jsonPath(pathArg, resolveFormulaType(args[2]!, "jsonPath"));
        }
        const [receiver, ...rest] = args;
        if (receiver === undefined) return fail("E-TYPE", `${name} requires its receiver as the first argument in a formula: ${name}(x${BUILTINS[name].args.length ? ", ..." : ""}).`);
        const recvVal = name === "str.concat" && !(receiver instanceof Ex) ? valueOf(receiver) : undefined;
        const onEx =
          name === "str.concat" && !(receiver instanceof Ex) && (typeof recvVal === "string" || recvVal === null)
            ? recvVal === null
              ? nullLit(t.String.rt, "lit")
              : new Ex(lit(recvVal, t.String.rt), "row", t.String.rt, false)
            : alone(receiver, `The receiver of ${name}`);
        const on = onEx as unknown as Record<string, Methods>;
        const [space, method] = name.includes(".") ? (name.split(".") as [string, string]) : [undefined, name];
        const peerForArg = name === "nullIf" || name === "clamp" ? onEx : undefined;
        const given = rest.map((arg) => {
          if (arg instanceof Ex) return arg;
          const v = valueOf(arg, peerForArg);
          if (name === "str.concat" && v === null) return nullLit(t.String.rt, "lit");
          return v;
        });
        if (name === "arr.sort") {
          if (given.length === 0) return on[space!]![method!]!();
          if (given.length === 1 && typeof given[0] === "string") return on[space!]![method!]!({ dir: given[0] });
          return on[space!]![method!]!(...given);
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
        if (node.name === ".where") {
          const [aggPart, predPart] = node.args.map(build) as [Part, Part];
          return alone(aggPart, "The reduction before .where()").where(alone(predPart, "The predicate of .where()"));
        }
        if (node.name === ".distinct") {
          const [aggPart] = node.args.map(build) as [Part];
          return alone(aggPart, "The reduction before .distinct()").distinct();
        }
        if (node.name === ".over" || node.name === ".cum" || node.name === ".roll") {
          return buildWindowScope(node.name, node.args[0]!, node.args.slice(1));
        }
        if (node.name === "isNull") {
          const [lhsPart] = node.args.map(build) as [Part];
          return alone(lhsPart, "The operand of is null").isNull();
        }
        if (node.name === "like" || node.name === "ilike") {
          const [lhsPart, patPart] = node.args.map(build) as [Part, Part];
          const target = alone(lhsPart, `The left operand of ${node.name}`);
          const pat = patPart instanceof Ex ? patPart : isNullPart(patPart) ? nullLit(t.String.rt, "lit") : valueOf(patPart);
          return (target.str as Methods)[node.name]!(pat);
        }
        if (node.name === "??") {
          const parts = node.args.map(build);
          const firstEx = parts.find((a): a is Ex => a instanceof Ex);
          if (!firstEx) {
            const ph = parts.find((a): a is { readonly value: Placeholder } => !(a instanceof Ex) && a.value instanceof Placeholder);
            if (ph) {
              return fail("E-PARAM", `Parameter ${JSON.stringify(ph.value.name)} in ?? (coalesce) requires an explicit type when no column or expression operand is present: param(name, type).`, {
                suggestion: "Write param(name, type).",
              });
            }
            return fail("E-TYPE", "?? (coalesce) requires at least one column or expression operand.");
          }
          const mapped = parts.map((arg) => (arg instanceof Ex ? arg : isNullPart(arg) ? null : valueOf(arg, firstEx)));
          return multiBuiltin("coalesce", mapped);
        }
        if (node.name === "in") {
          const [lhsPart, ...itemParts] = node.args.map(build);
          const target = alone(lhsPart!, "The left operand of in");
          const vals = itemParts.map((p) => (p instanceof Ex ? p : isNullPart(p) ? null : valueOf(p, target)));
          return target.isIn(vals);
        }
        if (node.name === "inVal") {
          const [lhsPart, rhsPart] = node.args.map(build) as [Part, Part];
          const target = alone(lhsPart, "The left operand of in");
          return target.isIn(rhsPart instanceof Ex ? rhsPart : valueOf(rhsPart, target));
        }
        if (node.name === "between") {
          const [lhsPart, loPart, hiPart] = node.args.map(build) as [Part, Part, Part];
          const target = alone(lhsPart, "The left operand of between");
          const lo = loPart instanceof Ex ? loPart : isNullPart(loPart) ? null : valueOf(loPart, target);
          const hi = hiPart instanceof Ex ? hiPart : isNullPart(hiPart) ? null : valueOf(hiPart, target);
          return target.between(lo, hi);
        }
        const [a, b] = node.args.map(build) as [Part, Part | undefined];
        if (node.name === "neg") {
          if (a instanceof Ex) return a.neg();
          if (a.text !== undefined) return { value: undefined, text: a.text.startsWith("-") ? a.text.slice(1) : `-${a.text}` };
          return typeof a.value === "number" || typeof a.value === "bigint" ? { value: -a.value } : alone(a, `${what}: what its minus takes`).neg();
        }
        if (node.name === "not") return alone(a, `${what}: what its not takes`).not();
        return buildBinaryMethod(METHOD[node.name]!, a, b!, node.name, COMPARE.has(node.name));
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

/** True when a standalone formula probe fails only because columns are untyped or frame roles are unbound yet (decision 0211). */
function isDeferrableUnboundError(error: unknown): boolean {
  if (!(error instanceof ChdfError)) return false;
  if (error.code === "E-ROLE" || error.code === "E-ORDER") return true;
  if (error.code === "E-TYPE") {
    return /type unknown|unknown type|requires a known|needs a known|on a dynamic column|has no eventTime role|requires orderBy|requires a time column|requires a timestamp expression/.test(error.message);
  }
  return false;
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
    if (isDeferrableUnboundError(error)) {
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
