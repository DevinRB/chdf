// Canonical source formatting and parsing (spec §3.2, §5.4; decisions 0060, 0066, 0076, 0097).
// `toSource` prints a plan as one fluent chain, and `parseSource` reads that
// text back without eval. What it reads is plain data handed to `loadPlan`, which refuses what it refuses (L11, L13): the
// source is a spelling of the plan, one to one, and checks nothing the loader does not.
//
//   chdf 0.5.0
//   scan(market, trades)
//     .filter(price.gt(10:Float64), symbol.eq('SPY':String))
//     .groupBy(symbol: symbol).agg(v: price.mul(qty).sum())
//
// A column is a bare name, or one in backquotes; a literal is its canonical text and its type, `10:Float64`; a parameter
// is `$name`, with `[]` for a list, `?` where it may be omitted and `:Type` where it has one; an operator is the method
// that writes it; a duration is `5m`; anything else is written as the plan holds it, in records `{ k: v }` and lists `[a]`.

import type * as C from "../spec/contracts.ts";
import { hasBuiltin } from "./builtins.ts";
import { fail } from "./errors.ts";
import { BINARY, UNARY, KERNELS, RANKED } from "./expr.ts";
import { MAX_DEPTH, loadPlan } from "./load.ts";
import type { Plan } from "./plan.ts";
import { takes } from "./takes.ts";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type Obj = { readonly [key: string]: Json };

const WORD = /^[\p{L}_][\p{L}0-9_]*$/u;
/** Words a bare name cannot be: they begin something else. */
const RESERVED = /* @__PURE__ */ new Set(["true", "false", "null", "fn", "aggFn"]);
const BIN: Readonly<Record<string, string>> = { ADD: "add", SUB: "sub", MUL: "mul", DIV: "div", INT_DIV_OR_NULL: "floordiv", MOD_OR_NULL: "mod", POW: "pow", EQ: "eq", EQ_NULL_SAFE: "eqNullSafe", NEQ: "ne", LT: "lt", LTE: "le", GT: "gt", GTE: "ge", AND: "and", OR: "or" };
const UN: Readonly<Record<string, string>> = { NOT: "not", IS_NULL: "isNull", NEG: "neg", ABS: "abs", IS_NAN: "isNaN", NAN_TO_NULL: "nanToNull", IS_FINITE: "isFinite", IS_INFINITE: "isInfinite", FINITE_OR_NULL: "finiteOrNull" };
const OP = /* @__PURE__ */ (() => Object.fromEntries([...BINARY.map((op) => [BIN[op], ["bin", op]]), ...UNARY.map((op) => [UN[op], ["unary", op]])]) as Record<string, ["bin" | "unary", string]>)();
const NAMESPACES = /* @__PURE__ */ new Set(["str", "dt", "arr", "bytes", "map"]);
const PLAN_KINDS = /* @__PURE__ */ new Set(["scan", "view", "inline", "rawQuery", "filter", "project", "drop", "rename", "aggregate", "distinct", "sort", "limit", "limitBy", "join", "asofJoin", "union", "latestBy", "explode", "unpivot", "annotate", "expect"]);
const FIXED: readonly (readonly [string, bigint])[] = [["w", 604_800_000_000_000n], ["d", 86_400_000_000_000n], ["h", 3_600_000_000_000n], ["m", 60_000_000_000n], ["s", 1_000_000_000n], ["ms", 1_000_000n], ["us", 1000n], ["ns", 1n]];
const NUMBER_LIKE = /^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
/** Deeper than this the printer stops rather than run out of stack; no plan the loader reads is near it. */
const PRINT_DEPTH = 4096;

// ---- printing --------------------------------------------------------------------------------------------------------

const quote = (text: string): string => `'${text.replace(/'/g, "''")}'`;
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value);

function duration(value: Obj): string {
  if (value["kind"] === "calendar") {
    const months = value["months"] as number;
    return months % 12 === 0 ? `${months / 12}y` : months % 3 === 0 ? `${months / 3}q` : `${months}mo`;
  }
  const ns = BigInt(value["ns"] as string);
  const [unit, size] = ns === 0n ? ["ns", 1n] : FIXED.find(([, one]) => ns % one === 0n)!;
  return `${ns / size}${unit}`;
}
const isDuration = (value: Obj): boolean => {
  const keys = Object.keys(value).sort().join();
  return (value["kind"] === "fixed" && keys === "kind,ns") || (value["kind"] === "calendar" && keys === "kind,months");
};

/** The text of a plan (contracts: `toSource`). */
function toSourceImpl(plan: Plan): string {
  if (!isObj(plan) || !isObj((plan as unknown as Obj)["root"])) return fail("E-TYPE", "toSource() expects a Plan object (returned by toIR() or loadPlan()).");
  const grid = plan.quantize ? ` grid ${duration(plan.quantize as unknown as Obj)}` : "";
  return `chdf ${plan.irVersion}${grid}\n${chain(plan.root as unknown as Obj, true, 0)}\n`;
}

function chain(root: Obj, top: boolean, depth: number): string {
  const steps: string[] = [];
  let node = root;
  for (;;) {
    const kind = node["kind"] as string;
    if (kind === "scan" || kind === "view" || kind === "inline" || kind === "rawQuery") break;
    if (kind === "union") {
      const [first, ...rest] = node["inputs"] as Obj[];
      const method = node["byName"] ? "unionByName" : "union";
      const extra = node["byName"] && node["allowMissing"] === false ? ", allowMissing: false" : "";
      steps.push(`.${method}(${rest.map((input) => chain(input, false, depth + 1)).join(", ")}${extra})`);
      node = first!;
    } else if (kind === "join" || kind === "asofJoin") {
      steps.push(join(node, depth));
      node = node["left"] as Obj;
    } else {
      steps.push(verb(node, depth));
      node = node["source"] as Obj;
    }
  }
  const leaf =
    node["kind"] === "scan"
      ? `scan(${args(name(node["database"] as string), name(node["table"] as string), node["final"] ? "final: true" : undefined, node["sample"] !== undefined ? `sample: ${val(node["sample"]!, depth)}` : undefined)})`
      : node["kind"] === "view"
        ? `view(${args(name(node["database"] as string), name(node["name"] as string), named(node["args"] as readonly Json[], depth))})`
        : node["kind"] === "inline"
          ? `inline(${args(name(node["param"] as string), (node["columns"] as readonly (readonly [string, string])[]).map(([k, v]) => `${name(k)}: ${quote(v)}`).join(", "))})`
          : `rawQuery(${(node["parts"] as readonly Json[]).map((part) => val(part, depth)).join(", ")})`;
  return leaf + steps.reverse().map((step) => (top ? `\n  ${step}` : step)).join("");
}

function name(text: string, scope: ReadonlySet<string> = new Set()): string {
  return WORD.test(text) && !RESERVED.has(text) && !scope.has(text) ? text : `\`${text.replace(/`/g, "``")}\``;
}
const named = (pairs: readonly Json[], depth: number): string => (pairs as readonly (readonly [string, Json])[]).map(([key, value]) => `${name(key)}: ${val(value, depth)}`).join(", ");
const args = (...parts: readonly (string | undefined)[]): string => parts.filter((part) => part !== undefined && part !== "").join(", ");
/** Named values in their one order, the keys sorted as canonical JSON sorts them, so a plan however made has one text. */
const options = (record: Obj, depth: number, omit: Readonly<Record<string, Json>> = {}): string =>
  Object.keys(record)
    .sort()
    .filter((key) => !(key in omit && JSON.stringify(omit[key]) === JSON.stringify(record[key])))
    .map((key) => `${WORD.test(key) ? key : quote(key)}: ${val(record[key]!, depth)}`)
    .join(", ");

function printLaw(entry: Obj, d: number): string {
  const law = entry["law"] as Obj;
  const suffix = entry["atLeast"] === "checked" ? ".check()" : entry["atLeast"] === "assumed" ? ".assume()" : "";
  switch (law["kind"]) {
    case "unique":
      return `law.unique(${(law["keys"] as string[]).map((k) => quote(k)).join(", ")})${suffix}`;
    case "notNull":
      return `law.notNull(${(law["columns"] as string[]).map((c) => quote(c)).join(", ")})${suffix}`;
    case "causal":
      return `law.causal(${args(
        quote(law["granularity"] as string),
        law["allowLookahead"] !== undefined ? `allowLookahead: ${val(law["allowLookahead"], d)}` : undefined,
        law["recordedAsOf"] !== undefined ? `recordedAsOf: ${quote(law["recordedAsOf"] as string)}` : undefined,
        law["vintagePolicy"] !== undefined ? `vintagePolicy: ${quote(law["vintagePolicy"] as string)}` : undefined,
      )})${suffix}`;
    case "between":
      return law["min"] !== undefined && law["max"] !== undefined
        ? `law.between(${args(
            quote(law["column"] as string),
            val(law["min"], d),
            val(law["max"], d),
            law["minExclusive"] ? "minExclusive: true" : undefined,
            law["maxExclusive"] ? "maxExclusive: true" : undefined,
          )})${suffix}`
        : `law.between(${args(
            quote(law["column"] as string),
            law["min"] !== undefined ? `min: ${val(law["min"], d)}` : undefined,
            law["max"] !== undefined ? `max: ${val(law["max"], d)}` : undefined,
            law["minExclusive"] ? "minExclusive: true" : undefined,
            law["maxExclusive"] ? "maxExclusive: true" : undefined,
          )})${suffix}`;
    case "in":
      return `law.in(${quote(law["column"] as string)}, ${val(law["values"]!, d)})${suffix}`;
    case "matches":
      return `law.matches(${quote(law["column"] as string)}, ${quote(law["pattern"] as string)})${suffix}`;
    default:
      return fail("E-IR", `toSource() does not support law kind ${JSON.stringify(law["kind"])}.`);
  }
}

function verb(node: Obj, depth: number): string {
  const d = depth + 1;
  switch (node["kind"]) {
    case "filter": return `.filter(${(node["predicates"] as Json[]).map((p) => val(p, d)).join(", ")})`;
    case "project": return `.${node["mode"]}(${named(node["exprs"] as Json[], d)})`;
    case "drop": return `.drop(${(node["names"] as string[]).map((n) => name(n)).join(", ")})`;
    case "rename": return `.rename(${(node["pairs"] as [string, string][]).map(([from, to]) => `${name(from)}: ${name(to)}`).join(", ")})`;
    case "aggregate": {
      const bucket = node["bucket"] as Obj | null;
      const keys = node["keys"] as Json[];
      const mod = node["modifier"] === "rollup" ? ".withRollup()" : node["modifier"] === "cube" ? ".withCube()" : "";
      return `${bucket ? `.resample(${options(bucket, d)})` : ""}${keys.length ? `.groupBy(${named(keys, d)})` : ""}${node["dropNullKeys"] ? ".dropNull()" : ""}${mod}.agg(${named(node["measures"] as Json[], d)})`;
    }
    case "distinct": return ".distinct()";
    case "sort": return `.sortBy(${(node["keys"] as Json[]).map((k) => val(k, d)).join(", ")})`;
    case "limit": return `.limit(${args(String(node["n"]), node["offset"] ? `offset: ${node["offset"]}` : undefined)})`;
    case "limitBy": return `.limitBy(${args(String(node["n"]), `by: ${val(node["by"]!, d)}`, node["offset"] ? `offset: ${node["offset"]}` : undefined)})`;
    case "latestBy": return `.latestBy(key: ${val(node["key"]!, d)}, orderBy: ${val(node["orderBy"]!, d)})`;
    case "explode": return `.explode(${args(name(node["column"] as string), node["as"] !== node["column"] ? `as: ${quote(node["as"] as string)}` : undefined, node["outer"] ? "outer: true" : undefined)})`;
    case "unpivot": return `.unpivot(${args(`columns: ${val(node["columns"]!, d)}`, node["nameAs"] !== "name" ? `nameAs: ${quote(node["nameAs"] as string)}` : undefined, node["valueAs"] !== "value" ? `valueAs: ${quote(node["valueAs"] as string)}` : undefined)})`;
    case "annotate": {
      const roles = node["roles"] as Obj;
      return Object.keys(roles).length ? `.withRoles(${options(roles, d)})` : ".withRoles({})";
    }
    case "expect": {
      const laws = node["laws"] as Obj[];
      return laws.length ? `.expect(${laws.map((one) => printLaw(one, d)).join(", ")})` : ".expect([])";
    }
    default: return fail("E-IR", `toSource() does not support plan node kind ${JSON.stringify(node["kind"])}.`);
  }
}

function join(node: Obj, depth: number): string {
  const { kind, left: _left, right, rightSuffix, ...rest } = node as Record<string, Json>;
  const fields = { ...rest, suffix: rightSuffix! } as Obj;
  const omit: Obj = kind === "join" ? { how: "inner", where: [], nullsEqual: false, expect: "m:m", validate: false, suffix: "_right" } : { suffix: "_right" };
  // `on` first, as the builder takes it; then the rest in the plan's order.
  const { on, ...after } = fields;
  return `.${kind}(${args(chain(right as Obj, false, depth + 1), `on: ${val(on!, depth + 1)}`, options(after, depth + 1, omit))})`;
}

/** A value of the plan: an expression, a sort key, a duration, a plan, or plain data. */
function val(value: Json, depth: number, scope: ReadonlySet<string> = new Set()): string {
  if (depth > PRINT_DEPTH) return fail("E-IR", `toSource() exceeded maximum nesting depth of ${PRINT_DEPTH}.`);
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return quote(value);
  if (Array.isArray(value)) return `[${value.map((item) => val(item, depth + 1, scope)).join(", ")}]`;
  const node = value as Obj;
  const d = depth + 1;
  const ex = (part: Json, inner: ReadonlySet<string> = scope): string => val(part, d, inner);
  const kind = node["kind"];
  if (typeof kind === "string" && PLAN_KINDS.has(kind)) return chain(node, false, d);
  if (isDuration(node)) return duration(node);
  const skKeys = kind === undefined ? Object.keys(node).sort().join() : "";
  if (skKeys === "dir,expr,nulls" || skKeys === "collate,dir,expr,nulls") {
    return `${ex(node["expr"]!)}.${node["dir"]}()${node["nulls"] === "first" ? ".nullsFirst()" : ""}${node["collate"] !== undefined ? `.collate(${quote(node["collate"] as string)})` : ""}`;
  }
  switch (kind) {
    case "col": return `${name(node["name"] as string, scope)}${node["side"] ? `@${node["side"]}` : ""}`;
    case "var": return node["name"] as string;
    case "lit": {
      const v = node["value"];
      if (v === null) return `null:${node["type"]}`;
      if (Array.isArray(v)) {
        const fmt = (el: Json): string =>
          el === null ? "null" : Array.isArray(el) ? `[${el.map(fmt).join(", ")}]` : quote(el as string);
        return `${fmt(v)}:${node["type"]}`;
      }
      return `${NUMBER_LIKE.test(v as string) ? v : quote(v as string)}:${node["type"]}`;
    }
    case "param": return `$${node["name"]}${node["many"] ? "[]" : ""}${node["optional"] ? "?" : ""}${node["type"] !== undefined ? `:${node["type"]}` : ""}`;
    case "relativeTime": {
      const back = node["back"] as Obj;
      const date = node["date"] as string | undefined;
      if (back["ns"] === "0") return `now(${date === undefined ? "" : `date: ${quote(date)}`})`;
      return `ago(${duration(back)}${date === undefined ? "" : `, date: ${quote(date)}`})`;
    }
    case "unary": return `${ex(node["arg"]!)}.${UN[node["op"] as string]}()`;
    case "bin": return `${ex(node["lhs"]!)}.${BIN[node["op"] as string]}(${ex(node["rhs"]!)})`;
    case "decimalDiv": return `${ex(node["num"]!)}.decimalDiv(${ex(node["den"]!)}, scale: ${node["scale"]}, rounding: ${quote(node["rounding"] as string)})`;
    case "cast": return `${ex(node["arg"]!)}.cast(${node["to"]})`;
    case "as": return `${ex(node["arg"]!)}.as(${node["type"]})`;
    case "case": return `case(${args(...(node["branches"] as Json[]).map((branch) => ex(branch)), node["otherwise"] === null ? undefined : `else: ${ex(node["otherwise"]!)}`)})`;
    case "in": return `${ex(node["arg"]!)}.isIn(${(node["values"] as Json[]).map((v) => ex(v)).join(", ")})`;
    case "at": return `${ex(node["base"]!)}.at(${ex(node["key"]!)})`;
    case "dictGet": {
      const keys = node["keys"] as Json[];
      const keyText = keys.length === 1 ? ex(keys[0]!) : ex(keys);
      return `dictGet(${args(quote(node["dictionary"] as string), quote(node["attribute"] as string), keyText, node["orNull"] ? "orNull: true" : undefined, node["default"] !== undefined ? `default: ${ex(node["default"]!)}` : undefined)})`;
    }
    case "geo":
      return `geo(${args(quote(node["op"] as string), ...(node["args"] as Json[]).map((part) => ex(part)))})`;
    case "builtin": {
      const [receiver, ...rest] = node["args"] as Json[];
      return `${ex(receiver!)}.${node["name"]}(${args(...rest.map((part) => ex(part)), options(node["options"] as Obj, d))})`;
    }
    case "call": case "aggCall": {
      const params = node["params"] as Json[];
      return `${kind === "call" ? "fn" : "aggFn"}.${node["fn"]}(${args(...(node["args"] as Json[]).map((part) => ex(part)), params.length ? `params: ${ex(params)}` : undefined)})`;
    }
    case "raw": return `sql(${(node["parts"] as Json[]).map((part) => (typeof part === "string" ? quote(part) : ex(part))).join(", ")})`;
    case "subquery": return `subquery(${chain(node["plan"] as Obj, false, d)})`;
    case "inSubquery": return `${ex(node["arg"]!)}.isIn(${chain(node["plan"] as Obj, false, d)})`;
    case "lambda": {
      const params = node["params"] as string[];
      return `(${params.join(", ")}) => ${ex(node["body"]!, new Set([...scope, ...params]))}`;
    }
    case "agg": {
      const [receiver, ...rest] = node["args"] as Json[];
      const tupleBy = (node["kernel"] === "argMax" || node["kernel"] === "argMin") && rest.length > 1;
      const made =
        node["kernel"] === "nthValue" || node["kernel"] === "windowFunnel"
          ? `${node["kernel"]}(${args(...(node["args"] as Json[]).map((part) => ex(part)), options(node["options"] as Obj, d))})`
          : receiver === undefined
            ? `${node["kernel"]}(${options(node["options"] as Obj, d)})`
            : `${ex(receiver)}.${node["kernel"]}(${args(...(tupleBy ? [`[${rest.map((part) => ex(part)).join(", ")}]`] : rest.map((part) => ex(part))), options(node["options"] as Obj, d))})`;
      return `${made}${node["where"] !== null ? `.where(${ex(node["where"]!)})` : ""}${node["distinct"] ? ".distinct()" : ""}`;
    }
    case "window": {
      const ws = node["scope"] as Obj;
      const by = (ws["by"] as Json[] | undefined) ?? [];
      const sup = ws["support"] as string | undefined;
      const supArg = sup !== undefined && sup !== "joint" ? `support: ${quote(sup)}` : undefined;
      const byArg = by.length ? `by: ${ex(by)}` : undefined;
      if (ws["kind"] === "over") return `${ex(node["body"]!)}.over(${args(byArg, supArg)})`;
      if (ws["kind"] === "cum") {
        const orderBy = (ws["orderBy"] as Json[] | undefined) ?? [];
        return `${ex(node["body"]!)}.cum(${args(byArg, orderBy.length ? `orderBy: ${ex(orderBy)}` : undefined, supArg)})`;
      }
      if (ws["kind"] === "roll") {
        const frame = ws["frame"] as Obj;
        const mp = ws["minPeriods"] as number | undefined;
        const mpArg = mp !== undefined && mp !== 0 ? `minPeriods: ${mp}` : undefined;
        if (frame["kind"] === "time") {
          const closedArg = frame["closed"] !== undefined && frame["closed"] !== "right" ? `closed: ${quote(frame["closed"] as string)}` : undefined;
          if (frame["following"] !== undefined) {
            return `${ex(node["body"]!)}.roll(${args(`preceding: ${ex(frame["length"]!)}`, `following: ${ex(frame["following"]!)}`, `on: ${ex(frame["on"]!)}`, closedArg, byArg, mpArg, supArg)})`;
          }
          return `${ex(node["body"]!)}.roll(${args(`window: ${ex(frame["length"]!)}`, `on: ${ex(frame["on"]!)}`, closedArg, byArg, mpArg, supArg)})`;
        }
        if (frame["kind"] === "rows") {
          const orderBy = (frame["orderBy"] as Json[] | undefined) ?? [];
          if (frame["following"] !== undefined) {
            return `${ex(node["body"]!)}.roll(${args(`preceding: ${(frame["n"] as number) - 1}`, `following: ${frame["following"]}`, orderBy.length ? `orderBy: ${ex(orderBy)}` : undefined, byArg, mpArg, supArg)})`;
          }
          return `${ex(node["body"]!)}.roll(${args(`rows: ${frame["n"]}`, orderBy.length ? `orderBy: ${ex(orderBy)}` : undefined, byArg, mpArg, supArg)})`;
        }
      }
      return `${ex(node["body"]!)}.window(${ex(node["scope"]!)})`;
    }
    case "shift": return `${ex(node["arg"]!)}.shift(${node["n"]}, by: ${ex(node["by"]!)}, orderBy: ${ex(node["orderBy"]!)})`;
    default: return `{ ${options(node, d)} }`;
  }
}

// ---- reading ---------------------------------------------------------------------------------------------------------

/** A grouping not yet finished: `.resample()`, `.groupBy()`, `.dropNull()`, `.withRollup()`, `.withCube()` wait for `.agg()`. */
interface Grouping {
  readonly grouping: true;
  readonly source: Obj;
  readonly bucket: Json;
  readonly keys: readonly Json[];
  readonly dropNullKeys: boolean;
  readonly modifier?: "rollup" | "cube";
}
type Read = Json | Grouping;
type Arg = { readonly name?: string; readonly value: Read };

/** The plan a source text spells, read without eval and loaded (contracts: `parseSource`). */
function parseSourceImpl(source: string, options: C.LoadOptions): Plan {
  if (typeof source !== "string") return fail("E-TYPE", "parseSource() expects a canonical source string (as produced by toSource()).");
  const limit = 4 * (options?.maxDepth ?? MAX_DEPTH) + 16;
  let i = 0;
  let depth = 0;
  const refuse = (why: string): never => fail("E-IR", `Invalid canonical source: ${why} at character ${i + 1}.`, { suggestion: "Pass canonical plan source text as produced by toSource() (spec §5.4)." });
  const space = (): void => {
    while (i < source.length && /\s/.test(source[i]!)) i++;
  };
  const at = (text: string): boolean => (space(), source.startsWith(text, i));
  const eat = (text: string): boolean => (at(text) ? ((i += text.length), true) : false);
  const need = (text: string): void => void (eat(text) || refuse(`expected ${text}`));
  const word = (): string | undefined => {
    space();
    const found = /^[\p{L}_][\p{L}0-9_]*/u.exec(source.slice(i))?.[0];
    if (found) i += found.length;
    return found;
  };
  const quoted = (mark: string): string => {
    let text = "";
    for (i++; ; ) {
      if (i >= source.length) refuse(`unclosed ${mark === "'" ? "string literal" : "quoted identifier"}`);
      if (source[i] === mark && source[i + 1] === mark) (text += mark), (i += 2);
      else if (source[i] === mark) return i++, text;
      else text += source[i++];
    }
  };
  /** A type, as the server writes it: a word, then brackets that may hold quoted text. Taken as it is written. */
  const type = (): string => {
    space();
    const from = i;
    if (!word()) refuse("expected a type name");
    if (source[i] === "(") {
      for (let open = 0; ; i++) {
        if (i >= source.length) refuse("unclosed parenthesis in type");
        const c = source[i]!;
        if (c === "'") {
          for (i++; i < source.length && source[i] !== "'"; i++) if (source[i] === "\\") i++;
          continue;
        }
        if (c === "`") {
          for (i++; i < source.length; i++) {
            if (source[i] === "`") {
              if (source[i + 1] === "`") { i++; continue; }
              break;
            }
          }
          continue;
        }
        if (c === "(") open++;
        if (c === ")" && --open === 0) {
          i++;
          break;
        }
      }
    }
    return source.slice(from, i);
  };
  const durationAt = (): Obj | undefined => {
    const m = /^([0-9]+)(ns|us|ms|mo|s|m|h|d|w|q|y)(?![\p{L}0-9_])/u.exec(source.slice(i));
    if (!m) return undefined;
    i += m[0].length;
    const n = BigInt(m[1]!);
    const months = { mo: 1n, q: 3n, y: 12n }[m[2]!];
    return months ? { kind: "calendar", months: Number(n * months) } : { kind: "fixed", ns: String(n * FIXED.find(([unit]) => unit === m[2])![1]) };
  };
  const typed = (value: string): Obj => (eat(":") ? { kind: "lit", type: type(), value } : refuse("literal requires a type annotation, e.g. 10:Int64"));

  function list(close: string): Arg[] {
    const out: Arg[] = [];
    if (eat(close)) return out;
    do {
      space();
      const from = i;
      const unquoted = source[i] !== "`" && source[i] !== "'";
      // A non-reserved name then a colon is a named argument; unquoted `null:Type` is a typed NULL value.
      const key = source[i] === "`" ? quoted("`") : source[i] === "'" && close === "}" ? quoted("'") : word();
      if (key !== undefined && !(unquoted && close !== "}" && RESERVED.has(key)) && eat(":")) out.push({ name: key, value: value() });
      else {
        i = from;
        out.push({ value: value() });
      }
    } while (eat(","));
    need(close);
    return out;
  }
  const positional = (list: readonly Arg[], what: string): Read[] => list.map((arg) => (arg.name === undefined ? arg.value : refuse(`${what} does not accept named argument ${arg.name}`)));
  const record = (list: readonly Arg[], what: string): Obj => Object.fromEntries(list.map((arg) => [arg.name ?? refuse(`${what} requires named arguments`), json(arg.value)]));
  const pairs = (list: readonly Arg[], what: string): [string, Json][] => list.map((arg) => [arg.name ?? refuse(`${what} requires name: value arguments`), json(arg.value)]);
  const json = (value: Read): Json => (isObj(value) && (value as { grouping?: true }).grouping ? refuse("incomplete grouping: expected .agg() after groupBy()/resample()") : (value as Json));
  const columnName = (value: Read): string => (isObj(value) && value["kind"] === "col" && value["side"] === undefined ? (value["name"] as string) : refuse("expected a column name"));
  const plan = (value: Read): Obj => (isObj(value) && PLAN_KINDS.has(value["kind"] as string) ? (value as Obj) : refuse("expected a plan expression"));

  function parseExpect(sourcePlan: Obj): Obj {
    if (at("[")) {
      i++;
      const laws = positional(list("]"), "a list").map(json);
      need(")");
      return { kind: "expect", source: sourcePlan, laws };
    }
    const laws: Obj[] = [];
    do {
      if (word() !== "law") refuse("expected law.<kind>(...) or [...] in expect()");
      need(".");
      const kind = word() ?? refuse("expected a law kind after law.");
      if (kind !== "unique" && kind !== "notNull" && kind !== "causal" && kind !== "between" && kind !== "matches" && kind !== "in") {
        refuse(`unknown law kind ${kind}`);
      }
      need("(");
      const lArgs = list(")");
      let atLeast: "proved" | "checked" | "assumed" = "proved";
      if (eat(".")) {
        const mod = word() ?? refuse("expected check() or assume() after '.'");
        if (mod === "check") atLeast = "checked";
        else if (mod === "assume") atLeast = "assumed";
        else refuse(`unknown expect modifier .${mod}()`);
        need("(");
        need(")");
      }
      const pos = lArgs.filter((a) => a.name === undefined).map((a) => json(a.value));
      const namedArgs = lArgs.filter((a) => a.name !== undefined);
      const opts = record(namedArgs, `law.${kind}`);
      let lawObj: Obj;
      if (kind === "unique" || kind === "notNull") {
        const cols = pos.length === 1 && Array.isArray(pos[0]) ? pos[0] : pos;
        lawObj = kind === "unique" ? { kind, keys: cols, ...opts } : { kind, columns: cols, ...opts };
      } else if (kind === "causal") {
        lawObj = {
          kind,
          ...(pos.length > 0 ? { granularity: pos[0]! } : {}),
          ...(pos.length > 1 ? { __extra: pos.slice(1) } : {}),
          ...opts,
        };
      } else if (kind === "between") {
        if (pos.length === 3) {
          lawObj = {
            kind,
            column: pos[0]!,
            ...("min" in opts || "max" in opts ? { __dup: true } : { min: pos[1]!, max: pos[2]! }),
            ...opts,
          };
        } else if (pos.length === 1) {
          lawObj = { kind, column: pos[0]!, ...opts };
        } else {
          lawObj = { kind, ...(pos.length > 0 ? { column: pos[0]! } : {}), __args: pos, ...opts };
        }
      } else if (kind === "in") {
        lawObj = {
          kind,
          ...(pos.length > 0 ? { column: pos[0]! } : {}),
          ...(pos.length > 1 ? { values: pos[1]! } : {}),
          ...(pos.length > 2 ? { __extra: pos.slice(2) } : {}),
          ...opts,
        };
      } else {
        lawObj = {
          kind,
          ...(pos.length > 0 ? { column: pos[0]! } : {}),
          ...(pos.length > 1 ? { pattern: pos[1]! } : {}),
          ...(pos.length > 2 ? { __extra: pos.slice(2) } : {}),
          ...opts,
        };
      }
      laws.push({ law: lawObj, atLeast });
    } while (eat(","));
    need(")");
    return { kind: "expect", source: sourcePlan, laws };
  }

  function value(scope: ReadonlySet<string> = vars): Read {
    if (++depth > limit) refuse(`source exceeds maximum nesting depth of ${limit}`);
    space();
    let made = primary(scope);
    while (at(".")) {
      i++;
      let method = word() ?? refuse("expected a method name");
      if (NAMESPACES.has(method) && at(".")) method = `${method}.${(i++, word() ?? refuse("expected a method name"))}`;
      need("(");
      made =
        method === "cast" || method === "as"
          ? apply(made, method, [{ value: (() => { const t = type(); need(")"); return t; })() }])
          : method === "expect" && isObj(made) && PLAN_KINDS.has(made["kind"] as string)
            ? parseExpect(made)
            : apply(made, method, list(")"));
    }
    depth--;
    return made;
  }
  let vars: ReadonlySet<string> = new Set();

  function primary(scope: ReadonlySet<string>): Read {
    const c = source[i];
    if (c === "'") {
      const text = quoted("'");
      return at(":") ? typed(text) : text;
    }
    if (c === "`") return column(quoted("`"));
    if (c === "$") {
      i++;
      const name = word() ?? refuse("expected a parameter name");
      const many = source.startsWith("[]", i) ? ((i += 2), true) : false;
      const optional = source[i] === "?" ? (i++, true) : false;
      return { kind: "param", name, ...(source[i] === ":" ? (i++, { type: type() }) : {}), ...(many ? { many: true } : {}), ...(optional ? { optional: true } : {}) };
    }
    if (c === "[") {
      i++;
      const items = positional(list("]"), "a list").map(json);
      if (at(":")) {
        i++;
        const litType = type();
        const norm = (el: Json): Json =>
          el === null
            ? null
            : Array.isArray(el)
              ? el.map(norm)
              : typeof el === "string"
                ? el
                : typeof el === "number"
                  ? Object.is(el, -0)
                    ? "-0"
                    : String(el)
                  : typeof el === "boolean"
                    ? String(el)
                    : el;
        return { kind: "lit", type: litType, value: items.map(norm) };
      }
      return items;
    }
    if (c === "{") return i++, record(list("}"), "a record");
    if (c === "(") {
      i++;
      const params: string[] = [];
      if (!eat(")")) {
        do params.push(word() ?? refuse("expected a variable name"));
        while (eat(","));
        need(")");
      }
      need("=>");
      const outer = vars;
      vars = new Set([...scope, ...params]);
      const body = json(value(vars));
      vars = outer;
      return { kind: "lambda", params, body };
    }
    if (c !== undefined && /[-0-9]/.test(c)) {
      const span = durationAt();
      if (span) return span;
      const number = /^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(i))?.[0] ?? refuse("expected a number");
      i += number.length;
      return at(":") ? typed(number) : Number(number);
    }
    const text = word() ?? refuse(c === undefined ? "unexpected end of source where a value was expected" : `unexpected ${JSON.stringify(c)} where a value was expected`);
    if (text === "true" || text === "false") return text === "true";
    if (text === "null") return at(":") ? (i++, { kind: "lit", type: type(), value: null }) : null;
    if ((text === "fn" || text === "aggFn") && at(".")) {
      i++;
      const fn = word() ?? refuse("expected a function name");
      need("(");
      const given = list(")");
      // Its parameters, where it has them, come last.
      const params = given[given.length - 1]?.name === "params" ? given[given.length - 1] : undefined;
      return { kind: text === "fn" ? "call" : "aggCall", fn, params: params ? (json(params.value) as Json[]) : [], args: positional(given.filter((arg) => arg !== params), fn).map(json) };
    }
    if (source[i] === "(") {
      i++;
      const given = list(")");
      switch (text) {
        case "scan": {
          if (given.length < 2 || given[0]!.name !== undefined || given[1]!.name !== undefined) {
            return refuse("scan() requires two positional arguments: database and table");
          }
          const db = columnName(given[0]!.value);
          const tbl = columnName(given[1]!.value);
          let idx = 2;
          let final = false;
          if (idx < given.length && given[idx]!.name === "final") {
            if (typeof given[idx]!.value !== "boolean") return refuse("scan() final option must be true or false");
            final = given[idx]!.value as boolean;
            idx++;
          }
          let sampleVal: Json | undefined;
          if (idx < given.length && given[idx]!.name === "sample") {
            sampleVal = json(given[idx]!.value);
            idx++;
          }
          if (idx !== given.length) return refuse("scan() accepts only optional final: and sample: options in order");
          return {
            kind: "scan",
            database: db,
            table: tbl,
            final,
            ...(sampleVal !== undefined ? { sample: sampleVal } : {}),
          };
        }
        case "view": {
          if (given.length < 2 || given[0]!.name !== undefined || given[1]!.name !== undefined) return refuse("view() requires positional database and name arguments");
          const db = columnName(given[0]!.value);
          const viewName = columnName(given[1]!.value);
          const viewArgs = given.slice(2).map((arg) => (arg.name === undefined ? refuse("view() arguments must be named") : [arg.name, json(arg.value)]));
          return { kind: "view", database: db, name: viewName, args: viewArgs };
        }
        case "inline": {
          if (given.length < 1 || given[0]!.name !== undefined) return refuse("inline() requires a positional parameter name");
          const pName = columnName(given[0]!.value);
          const cols = given.slice(1).map((arg) => {
            if (arg.name === undefined || typeof arg.value !== "string") return refuse("inline() columns must be written as name: 'Type'");
            return [arg.name, arg.value];
          });
          return { kind: "inline", param: pName, columns: cols };
        }
        case "rawQuery":
          return { kind: "rawQuery", parts: positional(given, "rawQuery").map(json) };
        case "count": case "rowNumber": case "rank": case "denseRank": case "ntile": case "percentRank": case "cumeDist":
          return { kind: "agg", kernel: text, args: [], options: record(given, text), where: null, distinct: false };
        case "nthValue": {
          const [target, ...rest] = given;
          if (!target || target.name !== undefined || rest.some((arg) => arg.name === undefined)) {
            return refuse("nthValue() requires a positional expression followed by named options");
          }
          return { kind: "agg", kernel: "nthValue", args: [json(target.value)], options: record(rest, text), where: null, distinct: false };
        }
        case "windowFunnel": {
          let split = 0;
          while (split < given.length && given[split]!.name === undefined) split++;
          if (split < 2) return refuse("windowFunnel() requires a timestamp expression and at least one boolean condition");
          const namedArgs = given.slice(split);
          if (namedArgs.some((a) => a.name === undefined)) return refuse("windowFunnel() positional arguments must precede named options");
          return { kind: "agg", kernel: "windowFunnel", args: given.slice(0, split).map((a) => json(a.value)), options: record(namedArgs, text), where: null, distinct: false };
        }
        case "ago": {
          // A date in a zone, where it says: the first that begins at or after the instant (decision 0069).
          const date = given[given.length - 1]?.name === "date" ? given[given.length - 1] : undefined;
          const back = positional(given.filter((arg) => arg !== date), "ago");
          if (back.length !== 1) return refuse("ago() requires a single duration argument");
          if (date && typeof date.value !== "string") return refuse("ago() date option must be a quoted time zone string");
          return { kind: "relativeTime", back: json(back[0]!), ...(date ? { date: date.value as string } : {}) };
        }
        case "now": {
          if (given.length === 0) return { kind: "relativeTime", back: { kind: "fixed", ns: "0" } };
          if (given.length === 1 && given[0]!.name === "date" && typeof given[0]!.value === "string") {
            return { kind: "relativeTime", back: { kind: "fixed", ns: "0" }, date: given[0]!.value as string };
          }
          return refuse("now() takes no positional arguments (optional date: 'zone' only)");
        }
        case "case": {
          // What it is otherwise, where it says, comes last.
          const otherwise = given[given.length - 1]?.name === "else" ? given[given.length - 1] : undefined;
          return { kind: "case", branches: positional(given.filter((arg) => arg !== otherwise), "case").map(json), otherwise: otherwise ? json(otherwise.value) : null };
        }
        case "dictGet": {
          if (given.length < 3 || given[0]!.name !== undefined || given[1]!.name !== undefined || given[2]!.name !== undefined) {
            return refuse("dictGet() requires dictionary, attribute, and key arguments");
          }
          if (typeof given[0]!.value !== "string" || typeof given[1]!.value !== "string") {
            return refuse("dictGet() dictionary and attribute must be quoted strings");
          }
          const rawKey = json(given[2]!.value);
          const keys = Array.isArray(rawKey) ? rawKey : [rawKey];
          const opts = record(given.slice(3), "dictGet");
          return { kind: "dictGet", dictionary: given[0]!.value, attribute: given[1]!.value, keys, ...opts };
        }
        case "geo": {
          const posArgs = positional(given, "geo");
          if (posArgs.length < 1 || typeof posArgs[0] !== "string") {
            return refuse("geo() requires a quoted op name");
          }
          return { kind: "geo", op: posArgs[0], args: posArgs.slice(1).map(json) };
        }
        case "sql": return { kind: "raw", parts: positional(given, "sql").map(json) };
        case "subquery": {
          const args = positional(given, "subquery");
          if (args.length !== 1) return refuse("subquery() requires a single plan argument");
          return { kind: "subquery", plan: plan(args[0]!) };
        }
        default: return refuse(`unknown function ${text}`);
      }
    }
    return scope.has(text) ? { kind: "var", name: text } : column(text);
  }
  function column(text: string): Obj {
    if (source[i] !== "@") return { kind: "col", name: text };
    i++;
    // The side follows the @ with nothing between them, as the grammar has it.
    const side = /^\s/.test(source[i] ?? "") ? undefined : word();
    return side === "left" || side === "right" ? { kind: "col", name: text, side } : refuse("expected @left or @right");
  }

  function apply(on: Read, method: string, given: readonly Arg[]): Read {
    const one = (): Json => (given.length === 1 && given[0]!.name === undefined ? json(given[0]!.value) : refuse(`${method}() requires one positional argument`));
    const none = (): void => void (given.length && refuse(`${method}() takes no arguments`));
    /** A value, then named options: what decimalDiv and shift take. */
    const leading = (): readonly [Json, Obj] => (given[0] !== undefined && given[0].name === undefined ? [json(given[0].value), record(given.slice(1), method)] : refuse(`${method}() requires a leading value followed by named options`));
    if (isObj(on) && (on as { grouping?: true }).grouping) {
      const g = on as unknown as Grouping;
      if (method === "groupBy") return g.modifier !== undefined ? refuse("unexpected .groupBy() after .withRollup()/.withCube()") : { ...g, keys: pairs(given, method) };
      if (method === "dropNull") return g.modifier !== undefined ? refuse("unexpected .dropNull() after .withRollup()/.withCube()") : (none(), { ...g, dropNullKeys: true });
      if (method === "withRollup" || method === "withCube") {
        none();
        if (g.modifier !== undefined) refuse(`cannot combine .${method}() with existing .with${g.modifier === "rollup" ? "Rollup" : "Cube"}()`);
        return { ...g, modifier: method === "withRollup" ? "rollup" : "cube" };
      }
      if (method === "agg") {
        return {
          kind: "aggregate",
          source: g.source,
          keys: g.keys,
          bucket: g.bucket,
          measures: pairs(given, method),
          dropNullKeys: g.dropNullKeys,
          ...(g.modifier !== undefined ? { modifier: g.modifier } : {}),
        };
      }
      return refuse(`unexpected .${method}() on incomplete grouping (call .agg() first)`);
    }
    if (isObj(on) && PLAN_KINDS.has(on["kind"] as string)) {
      const source = on;
      switch (method) {
        case "filter": return { kind: "filter", source, predicates: positional(given, method).map(json) };
        case "select": case "assign": return { kind: "project", source, mode: method, exprs: pairs(given, method) };
        case "drop": return { kind: "drop", source, names: positional(given, method).map(columnName) };
        case "rename": return { kind: "rename", source, pairs: given.map((arg) => [arg.name ?? refuse("rename() requires from: to pairs"), columnName(arg.value)]) };
        case "resample": return { grouping: true, source, bucket: record(given, method), keys: [], dropNullKeys: false };
        case "groupBy": return { grouping: true, source, bucket: null, keys: pairs(given, method), dropNullKeys: false };
        case "dropNull": return none(), { grouping: true, source, bucket: null, keys: [], dropNullKeys: true };
        case "agg": return { kind: "aggregate", source, keys: [], bucket: null, measures: pairs(given, method), dropNullKeys: false };
        case "distinct": return none(), { kind: "distinct", source };
        case "sortBy": return { kind: "sort", source, keys: positional(given, method).map(json) };
        case "limit": {
          // A number, then its offset where it has one.
          const [n, offset, ...more] = given;
          if (!n || n.name !== undefined || (offset && offset.name !== "offset") || more.length) refuse("limit() requires a count and an optional offset: argument");
          return { kind: "limit", source, n: json(n!.value), offset: offset ? json(offset.value) : 0 };
        }
        case "limitBy": {
          const [n, by, offset, ...more] = given;
          if (!n || n.name !== undefined || !by || by.name !== "by" || (offset && offset.name !== "offset") || more.length) refuse("limitBy() requires a count, by:, and an optional offset:");
          return { kind: "limitBy", source, n: json(n!.value), by: json(by!.value), offset: offset ? json(offset.value) : 0 };
        }
        case "latestBy": return { kind: "latestBy", source, ...record(given, method) };
        case "explode": {
          const [colArg, ...rest] = given;
          if (!colArg || colArg.name !== undefined || rest.some((arg) => arg.name === undefined)) refuse("explode() requires a column name followed by optional as:/outer: arguments");
          const col = columnName(colArg!.value);
          const opts = record(rest, method);
          return { kind: "explode", source, column: col, as: opts["as"] === undefined ? col : opts["as"], outer: opts["outer"] === undefined ? false : opts["outer"] } as Obj;
        }
        case "unpivot": {
          const opts = record(given, method);
          return {
            kind: "unpivot",
            source,
            ...opts,
            nameAs: opts["nameAs"] === undefined ? "name" : opts["nameAs"],
            valueAs: opts["valueAs"] === undefined ? "value" : opts["valueAs"],
          } as Obj;
        }
        case "withRoles": {
          if (given.length === 1 && given[0]!.name === undefined) return { kind: "annotate", source, roles: json(given[0]!.value) };
          if (given.length > 0 && given.every((a) => a.name !== undefined)) return { kind: "annotate", source, roles: record(given, method) };
          return refuse("withRoles() requires named role arguments or a single roles record");
        }
        case "expect": return { kind: "expect", source, laws: one() };
        case "union": return { kind: "union", inputs: [source, ...positional(given, method).map(plan)] };
        case "unionByName": {
          const pos = given.filter((a) => a.name === undefined);
          const namedArgs = given.filter((a) => a.name !== undefined);
          if (!pos.length) refuse("unionByName() requires at least one right-hand plan");
          const opts = record(namedArgs, method);
          if (Object.keys(opts).some((k) => k !== "allowMissing")) refuse("unionByName() only accepts allowMissing:");
          const allowMissing = opts["allowMissing"];
          if (allowMissing !== undefined && typeof allowMissing !== "boolean") refuse("unionByName() allowMissing must be a boolean");
          return { kind: "union", inputs: [source, ...pos.map((a) => plan(a.value))], byName: true, ...(allowMissing === false ? { allowMissing: false } : {}) } as Obj;
        }
        case "join": case "asofJoin": {
          const [right, ...more] = given;
          if (!right || right.name !== undefined || more.some((arg) => arg.name === undefined)) refuse(`${method}() requires a right-hand plan followed by named options`);
          const { suffix, ...rest } = record(more, method);
          const defaults = method === "join" ? { how: "inner", where: [], nullsEqual: false, expect: "m:m", validate: false } : {};
          return { kind: method, left: source, right: plan(right!.value), ...defaults, ...rest, rightSuffix: suffix ?? "_right" } as Obj;
        }
        default: return refuse(`unknown verb ${method}`);
      }
    }
    const node = json(on);
    if (isObj(node) && node["kind"] === undefined && "dir" in node) {
      if (method === "nullsFirst" || method === "nullsLast") return none(), { ...node, nulls: method === "nullsFirst" ? "first" : "last" };
      if (method === "collate") return { ...node, collate: one() };
      return refuse(`invalid method ${method}() on a sort key`);
    }
    if (OP[method]) {
      const [kind, op] = OP[method]!;
      return kind === "bin" ? { kind, op, lhs: node, rhs: one() } : (positional(given, method).length ? refuse(`${method}() takes no arguments`) : { kind, op, arg: node });
    }
    // A rank or windowFunnel is a call of its own, not a method (decisions 0073, 0193).
    if (Object.hasOwn(KERNELS, method) && !RANKED.test(method) && method !== "windowFunnel") {
      const positionals = given.filter((arg) => arg.name === undefined);
      const rawArgs = positionals.map((arg) => json(arg.value));
      const parsedArgs =
        (method === "argMax" || method === "argMin") && rawArgs.length === 1 && Array.isArray(rawArgs[0])
          ? rawArgs[0]
          : rawArgs;
      return { kind: "agg", kernel: method, args: [node, ...parsedArgs], options: record(given.filter((arg) => arg.name !== undefined), method), where: null, distinct: false };
    }
    switch (method) {
      case "where": return isObj(node) && node["kind"] === "agg" ? { ...node, where: one() } : refuse("where() can only be applied to an aggregate reduction");
      case "distinct": return none(), isObj(node) && node["kind"] === "agg" ? { ...node, distinct: true } : refuse("distinct() can only be applied to an aggregate reduction");
      case "asc": case "desc": return none(), { expr: node, dir: method, nulls: "last" };
      case "cast": return { kind: "cast", arg: node, to: one() };
      case "as": return { kind: "as", arg: node, type: one() };
      case "isIn": {
        const vals = positional(given, method).map(json);
        if (vals.length === 1 && isObj(vals[0]) && typeof vals[0]["kind"] === "string" && PLAN_KINDS.has(vals[0]["kind"])) {
          return { kind: "inSubquery", arg: node, plan: plan(vals[0]) };
        }
        return { kind: "in", arg: node, values: vals };
      }
      case "at": return { kind: "at", base: node, key: one() };
      case "decimalDiv": {
        const [den, extra] = leading();
        return { kind: "decimalDiv", num: node, den, ...extra };
      }
      case "window": return { kind: "window", body: node, scope: one() };
      case "over": {
        const opts = record(given, method);
        return { kind: "window", body: node, scope: { ...opts, kind: "over", by: opts["by"] ?? [], support: opts["support"] ?? "joint" } };
      }
      case "cum": {
        const opts = record(given, method);
        return { kind: "window", body: node, scope: { ...opts, kind: "cum", by: opts["by"] ?? [], orderBy: opts["orderBy"] ?? [], support: opts["support"] ?? "joint" } };
      }
      case "roll": {
        const opts = record(given, method);
        const hasWin = "window" in opts;
        const hasRows = "rows" in opts;
        const hasPrec = "preceding" in opts;
        const hasFoll = "following" in opts;
        const extraOf = (allowed: RegExp): Obj => {
          const out: Record<string, Json> = {};
          for (const k of Object.keys(opts)) if (!allowed.test(k)) out[k] = opts[k]!;
          return out;
        };
        if (((hasWin || hasRows) && (hasPrec || hasFoll)) || (hasWin && hasRows) || (!hasWin && !hasRows && !hasPrec && !hasFoll)) {
          return { kind: "window", body: node, scope: { kind: "roll", ...opts } };
        }
        let frame: Obj;
        let extra: Obj;
        if (hasWin) {
          extra = extraOf(/^(window|on|closed|by|minPeriods|support)$/);
          frame = { kind: "time", on: opts["on"] ?? { kind: "col", name: "" }, length: opts["window"]!, closed: opts["closed"] ?? "right" };
        } else if (hasRows) {
          extra = extraOf(/^(rows|orderBy|by|minPeriods|support)$/);
          frame = { kind: "rows", orderBy: opts["orderBy"] ?? [], n: opts["rows"]! };
        } else {
          const prec = opts["preceding"];
          const foll = opts["following"];
          const timed = (isObj(prec) && isDuration(prec)) || (isObj(foll) && isDuration(foll));
          if (timed) {
            extra = extraOf(/^(preceding|following|on|closed|by|minPeriods|support)$/);
            const len = prec === undefined || prec === 0 ? { kind: "fixed", ns: "0" } : prec;
            const fwd = foll === undefined || foll === 0 || (isObj(foll) && foll["ns"] === "0") ? undefined : foll;
            frame = { kind: "time", on: opts["on"] ?? { kind: "col", name: "" }, length: len, ...(fwd !== undefined ? { following: fwd } : {}), closed: opts["closed"] ?? "right" };
          } else {
            extra = extraOf(/^(preceding|following|orderBy|by|minPeriods|support)$/);
            if ((prec !== undefined && typeof prec !== "number") || (foll !== undefined && typeof foll !== "number")) {
              return { kind: "window", body: node, scope: { kind: "roll", ...opts } };
            }
            const p = prec ?? 0;
            const f = foll ?? 0;
            frame = { kind: "rows", orderBy: opts["orderBy"] ?? [], n: p + 1, ...(f > 0 ? { following: f } : {}) };
          }
        }
        return { kind: "window", body: node, scope: { ...extra, kind: "roll", by: opts["by"] ?? [], frame, minPeriods: opts["minPeriods"] ?? 0, support: opts["support"] ?? "joint" } };
      }
      case "shift": {
        const [n, extra] = leading();
        return { kind: "shift", arg: node, n, ...extra };
      }
      default: {
        if (!/^(str|dt|arr|bytes|map)\./.test(method) && !hasBuiltin(method)) return refuse(`unknown method ${method}`);
        const positionals = given.filter((arg) => arg.name === undefined);
        return { kind: "builtin", name: method, args: [node, ...positionals.map((arg) => json(arg.value))], options: record(given.filter((arg) => arg.name !== undefined), method) };
      }
    }
  }

  // The header: what version of the IR the text spells, and the plan's grid where it has one.
  if (word() !== "chdf") refuse("source must begin with 'chdf <irVersion>'");
  space();
  const version = /^[0-9]+\.[0-9]+\.[0-9]+/.exec(source.slice(i))?.[0] ?? refuse("expected an IR version (e.g. 0.5.0)");
  i += version.length;
  let quantize: Obj | undefined;
  if (at("grid")) {
    i += 4;
    space();
    quantize = durationAt() ?? refuse("expected a duration after 'grid'");
  }
  const root = plan(value());
  space();
  if (i < source.length) refuse("unexpected trailing text after plan");
  return loadPlan({ irVersion: version, root, ...(quantize ? { quantize } : {}) }, options);
}

export const toSource = /* @__PURE__ */ takes("toSource", 1, toSourceImpl) as unknown as typeof C.toSource;
export const parseSource = /* @__PURE__ */ takes("parseSource", "2 mode allowFunctions maxNodes maxDepth", parseSourceImpl) as unknown as typeof C.parseSource;
