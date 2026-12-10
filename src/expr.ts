// Expressions and reductions. An `Ex` is a frozen plan node with the grain it
// lives at ("row" or "agg") and what is known of its type. Its public type is
// `Expr` / `Agg` in spec/contracts.ts; this is the part of it that is built.

import type { Duration, FixedDuration } from "../spec/contracts.ts";
import { collationName, dictName, exprDictionaries, fnName, ident, illFormed, jsonPathName, paramName, resolveDictionary, scopeDictionaries, type ResolvedDictionary } from "./classify.ts";
import { fail, nearest, notYet } from "./errors.ts";
import { INSPECT, formatExprSummary } from "./format.ts";
import { atMost, given, strict, takes } from "./takes.ts";
import { ANY, BOOL, FLOAT, UINT64, castOneSide, comparable, isNumeric, nullable, t, tzName, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, duration, fixedDuration, type Canonical } from "./value.ts";

export type Grain = "row" | "agg";

// ---- What the builder writes and the loader reads ------------------------------
//
// One table each for the operators and the kernels: `Ex` below is typed by them and
// `loadPlan` (load.ts) reads a plan against them, so an operator cannot be built
// and not load, or load and not be buildable. test/builders.test.ts holds both
// directions for the node kinds as well.

export const UNARY = ["NOT", "IS_NULL", "NEG", "ABS", "IS_NAN", "NAN_TO_NULL"] as const;
export const BINARY = ["ADD", "SUB", "MUL", "DIV", "INT_DIV_OR_NULL", "MOD_OR_NULL", "POW", "EQ", "NEQ", "LT", "LTE", "GT", "GTE", "AND", "OR"] as const;
/** How a decimal quotient is rounded at its scale (contracts: `DecimalRounding`). The builders write the first. */
export const ROUNDINGS = ["half_away_from_zero", "truncate"] as const;
/** Each kernel: how many arguments it takes, then the options it may carry. `!` marks an option it always carries. */
export const KERNELS = {
  count: "1", sum: "1 minCount", mean: "1", min: "1", max: "1", nunique: "1 approx", quantile: "1 p! approx",
  std: "1 ddof!", var: "1 ddof!", cov: "2 ddof!", corr: "2", wavg: "2", first: "1 orderBy", last: "1 orderBy", ewm: "1 halflife! orderBy",
  rowNumber: "0 orderBy", rank: "0 orderBy", denseRank: "0 orderBy",
} as const;

/** What a built-in holds in `args` after its receiver, and the options it may carry. */
export interface BuiltinShape {
  /**
   * One entry each, in order, `?` marking one that may be left out: `Int64` or `String`, a literal of that type; `lit`, a
   * literal whose type is the receiver's element type, checked at plan compile; `fn`, a lambda of one variable.
   */
  readonly args: readonly string[];
  /** `!` marks one it always carries. */
  readonly options: readonly string[];
}
const shapeOf = (args: string, options = ""): BuiltinShape => Object.freeze({ args: Object.freeze(args ? args.split(" ") : []), options: Object.freeze(options ? options.split(" ") : []) });

/** Fixed elapsed-time units accepted by `dt.diff()` (decision 0107). */
export const TIME_DIFF_UNITS = ["ns", "us", "ms", "s", "m", "h", "d", "w"] as const;
export const DATE_DIFF_UNITS = ["d", "w"] as const;
export type TimeDiffUnit = (typeof TIME_DIFF_UNITS)[number];

/**
 * Each built-in (contracts: `Builtin`, spec §5.1), as the builder writes it and `loadPlan` reads it. `arr.map` and
 * `arr.filter` hold a lambda as their second entry of `args`, and no other built-in holds one.
 * Argument tokens: `Int64`/`String`/`lit` for typed literals, `fn` for 1-param lambdas, `expr` for an expression,
 * and `expr...` for one or more expressions.
 */
export const BUILTINS = {
  "str.len": shapeOf(""), "str.lower": shapeOf(""), "str.upper": shapeOf(""), "str.slice": shapeOf("Int64 Int64?"),
  "str.contains": shapeOf("String"), "str.startsWith": shapeOf("String"), "str.endsWith": shapeOf("String"), "str.like": shapeOf("String"),
  "str.concat": shapeOf("expr expr...?"),
  "bytes.len": shapeOf(""), "bytes.slice": shapeOf("Int64 Int64?"),
  "dt.floor": shapeOf("", "every! tz"), "dt.diff": shapeOf("expr", "unit!"),
  "dt.year": shapeOf("", "tz"), "dt.month": shapeOf("", "tz"), "dt.day": shapeOf("", "tz"), "dt.hour": shapeOf("", "tz"), "dt.minute": shapeOf(""), "dt.second": shapeOf(""),
  "arr.len": shapeOf(""), "arr.at": shapeOf("expr"), "arr.contains": shapeOf("lit"), "arr.map": shapeOf("fn"), "arr.filter": shapeOf("fn"),
  "arr.exists": shapeOf("fn"), "arr.all": shapeOf("fn"), "arr.distinct": shapeOf(""), "arr.sort": shapeOf(""), "arr.flatten": shapeOf(""), "arr.sum": shapeOf(""),
  jsonPath: shapeOf("", "path! type!"), tupleAt: shapeOf("", "index!"),
  keys: shapeOf(""), plus: shapeOf("", "length!"), minus: shapeOf("", "length!"), round: shapeOf("", "decimals"),
  ln: shapeOf(""), exp: shapeOf(""), sqrt: shapeOf(""), erf: shapeOf(""), erfc: shapeOf(""),
} as const satisfies Record<string, BuiltinShape>;

/** The literal a built-in holds as its argument `index` (from 1), of the type its shape fixes, or of `element`'s for `lit`. */
export function argument(name: keyof typeof BUILTINS, index: number, value: unknown, element: RType = ANY): Node {
  if (value instanceof Ex) return fail("E-TYPE", `${name} requires a literal JavaScript value here, not an expression.`, { suggestion: "Pass a plain JavaScript value; it is stored as a literal in the plan (spec §5.1)." });
  const token = BUILTINS[name].args[index - 1]!.replace("?", "");
  return lit(value, token === "lit" ? element : t[token as "Int64" | "String"].rt);
}
/** The built-ins that take a function of the element. */
export const LAMBDAS: readonly string[] = ["arr.map", "arr.filter", "arr.exists", "arr.all"];
/** The name of the variable a lambda binds at `level`: how many lambda variables are already in scope there (spec §3.1 rule 5). */
export const variable = (level: number): string => `v${level}`;

// The closed sets of words a plan may hold. A builder chooses from one, and `loadPlan` reads against the same one.
export const DIRS = ["asc", "desc"] as const;
export const NULLS = ["first", "last"] as const;
export const SUPPORTS = ["joint", "perLeaf"] as const;
export const GRANULARITIES = ["time", "sequence"] as const;
/** The kinds of join. The first is the default. */
export const JOINS = ["inner", "left", "full", "semi", "anti"] as const;
export const ASOF_JOINS = ["left", "inner"] as const;
export const CARDINALITIES = ["1:1", "m:1", "1:m", "m:m"] as const;
export const DIRECTIONS = ["backward", "forward"] as const;
export const LABELS = ["left", "right"] as const;
export const FILLS = ["none", "locf", "zero", "linear"] as const;
export const FLAGS = [true, false] as const;

export type UnaryOp = (typeof UNARY)[number];
export type BinOp = (typeof BINARY)[number];
export type Kernel = keyof typeof KERNELS;
export type Builtin = keyof typeof BUILTINS;
export type Support = "joint" | "perLeaf";

export interface SortKey {
  readonly expr: Node;
  readonly dir: "asc" | "desc";
  /** Always explicit (S2). */
  readonly nulls: "first" | "last";
  /** Optional ClickHouse collation name for String sort keys (S19, L8). */
  readonly collate?: string;
}

export interface BuiltinOptions {
  readonly every?: Duration;
  readonly tz?: string;
  readonly length?: Duration;
  readonly unit?: TimeDiffUnit;
  readonly decimals?: number;
  readonly path?: string;
  readonly type?: string;
  readonly index?: number;
}

export interface Options {
  readonly approx?: true;
  readonly ddof?: 0 | 1;
  readonly p?: string;
  readonly minCount?: number;
  readonly halflife?: FixedDuration | { readonly rows: number };
  readonly orderBy?: readonly SortKey[];
}

/** `roll`, `cum` and `over`. */
export type Scope =
  | {
      readonly kind: "roll";
      readonly by: readonly Node[];
      readonly frame:
        | { readonly kind: "time"; readonly on: Node; readonly length: FixedDuration; readonly closed: "right" | "both" }
        | { readonly kind: "rows"; readonly orderBy: readonly SortKey[]; readonly n: number };
      readonly minPeriods: number;
      readonly support: Support;
    }
  | { readonly kind: "cum"; readonly by: readonly Node[]; readonly orderBy: readonly SortKey[]; readonly support: Support }
  | { readonly kind: "over"; readonly by: readonly Node[]; readonly support: Support };

/** The expression nodes that are built: a subset of `ExprNode` in the contracts, with the same shapes. */
export type Node =
  | { readonly kind: "col"; readonly name: string; readonly side?: "left" | "right" }
  | { readonly kind: "param"; readonly name: string; readonly type?: string; readonly many?: true; readonly optional?: true }
  | { readonly kind: "lit"; readonly type: string; readonly value: Canonical }
  | { readonly kind: "relativeTime"; readonly back: FixedDuration; readonly date?: string }
  | { readonly kind: "unary"; readonly op: UnaryOp; readonly arg: Node }
  | { readonly kind: "bin"; readonly op: BinOp; readonly lhs: Node; readonly rhs: Node }
  /** A quotient with a decimal on either side and no float: its scale and its rounding are stated (S13). */
  | { readonly kind: "decimalDiv"; readonly num: Node; readonly den: Node; readonly scale: number; readonly rounding: (typeof ROUNDINGS)[number] }
  | { readonly kind: "cast"; readonly arg: Node; readonly to: string }
  | { readonly kind: "as"; readonly arg: Node; readonly type: string }
  | { readonly kind: "case"; readonly branches: readonly (readonly [when: Node, then: Node])[]; readonly otherwise: Node | null }
  | { readonly kind: "in"; readonly arg: Node; readonly values: readonly Node[] }
  | { readonly kind: "at"; readonly base: Node; readonly key: Node }
  | { readonly kind: "builtin"; readonly name: Builtin; readonly args: readonly Node[]; readonly options: BuiltinOptions }
  | { readonly kind: "dictGet"; readonly dictionary: string; readonly attribute: string; readonly keys: readonly Node[]; readonly default?: Node; readonly orNull?: true }
  | { readonly kind: "lambda"; readonly params: readonly string[]; readonly body: Node }
  | { readonly kind: "var"; readonly name: string }
  | { readonly kind: "agg"; readonly kernel: Kernel; readonly args: readonly Node[]; readonly options: Options; readonly where: Node | null; readonly distinct: boolean }
  | { readonly kind: "window"; readonly body: Node; readonly scope: Scope }
  | { readonly kind: "shift"; readonly arg: Node; readonly n: number; readonly by: readonly Node[]; readonly orderBy: readonly SortKey[] }
  /** A server function chdf does not list (§5.5): `fn.<name>`, and `aggFn.<name>` as `aggCall`. No builder writes `params`. */
  | { readonly kind: "call" | "aggCall"; readonly fn: string; readonly params: readonly Node[]; readonly args: readonly Node[] }
  /** The `sql` template: the program's own text, and an expression wherever it interpolated one (§5.5). */
  | { readonly kind: "raw"; readonly parts: readonly (string | Node)[] };

/** `param("side")`: a parameter that takes its type from the column beside it (S25). */
export class Placeholder {
  readonly name: string;
  readonly required: boolean;
  constructor(name: string, required: boolean) {
    this.name = name;
    this.required = required;
    Object.freeze(this);
  }
  toString(): string {
    return `${this.required ? "param" : "param.optional"}(${JSON.stringify(this.name)})`;
  }
}

/** The run-time type of a typed parameter or a literal node, which the node's type text alone does not carry. */
export const nodeType = new WeakMap<Node, RType>();

const freeze = <T extends object>(value: T): T => Object.freeze(value);

// ---- What a user may write, read once --------------------------------------------

/** One of a closed set of words, or `E-TYPE`. */
export function choice<T>(value: unknown, what: string, ...allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : fail("E-TYPE", `${what} must be ${allowed.map((a) => JSON.stringify(a)).join(" or ")}.`);
}

/** A count: a safe integer of at least `min`. */
export function natural(value: unknown, what: string, min = 0): number {
  return Number.isSafeInteger(value) && (value as number) >= min ? (value as number) : fail("E-TYPE", `${what} must be an integer >= ${min}, got ${String(value)}.`);
}

/** One thing, or a list of them. */
export const list = (value: unknown): readonly unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** A type from `t`. */
export function typeSpec(type: unknown, what: string): TypeSpecImpl {
  return type !== null && typeof type === "object" && "rt" in type ? (type as TypeSpecImpl) : fail("E-TYPE", `${what} expects a type spec from t.`);
}

/** Scope passed to deferred formula binders: a frame's columns, a join sentinel, or undefined (schemaless). */
export type FormulaScope = Readonly<Record<string, unknown>> | symbol | undefined;

const DEFERRED = new WeakMap<Ex, (scope: FormulaScope) => Ex>();
const UNBOUND = new WeakSet<Ex>();
const UNBOUND_NODE: Node = freeze({ kind: "col", name: "" });

/** True if `value` carries a pure deferred formula binder (decision 0081). */
export const isDeferred = (value: unknown): boolean => value instanceof Ex && DEFERRED.has(value);

/** Create a deferred expression whose binder resolves once a frame supplies its columns (L10). */
export function defer(bind: (scope: FormulaScope) => Ex, grain: Grain = "row", rt: RType = ANY): Ex {
  const ex = new Ex(UNBOUND_NODE, grain, rt, false);
  DEFERRED.set(ex, bind);
  UNBOUND.add(ex);
  return ex;
}

/** Attach a pure deferred binder to an already-built untyped formula so a frame verb re-types it against its columns. */
export function attachDeferred(ex: Ex, bind: (scope: FormulaScope) => Ex): Ex {
  DEFERRED.set(ex, bind);
  return ex;
}

/** Resolve a possibly deferred expression against `scope`; non-deferred values pass through unchanged. */
export function resolveDeferred<T>(value: T, scope: FormulaScope): T {
  if (!(value instanceof Ex)) return value;
  const bind = DEFERRED.get(value);
  return (bind ? bind(scope) : value) as unknown as T;
}

/** Refuse a sentinel deferred expression that has not been bound to a frame (S23). */
export function checkBound(ex: Ex): Ex {
  if (UNBOUND.has(ex)) {
    fail("E-TYPE", "Cannot use a literal with a column of type unknown outside a frame (spec §5.4, S23).", {
      suggestion: "Pass it directly to a frame verb, or write it inside a callback (r) => ... so the column's type is known.",
    });
  }
  return ex;
}

/** A row expression, and not a reduction. */
export function row(value: unknown, what: string): Ex {
  if (!(value instanceof Ex)) return fail("E-TYPE", `${what} must be an expression.`);
  checkBound(value);
  if (value.grain !== "row") fail("E-COMBO", `${what} is an aggregate reduction; attach a window scope (.over(), .cum(), or .roll()) to use it in a row expression.`);
  return value;
}

/**
 * The one time column a window runs over (contracts: `RollOptions.on`). A column of the frame, by name or as itself: by
 * name its type is known where the plan compiles, and pass 1 holds it there. A column that is not a time is `E-TYPE`,
 * an expression that is not a column too, and a `Date` refuses by name, as `last`, `resample` and `dt.floor` on one do.
 */
function timeColumn(on: unknown): Node {
  if (typeof on === "string") return freeze({ kind: "col", name: ident(on) });
  const column = row(on, "The column of a window");
  if (column.node.kind !== "col") fail("E-TYPE", "Time-based roll() requires a single date or time column for 'on', not an arbitrary expression.");
  if (column.rt.kind !== "time" && column.rt.kind !== "date" && column.rt.kind !== "any") fail("E-TYPE", `Time-based roll() requires a date or time column for 'on', not ${column.rt.text || column.rt.kind}.`);
  return column.node;
}

/** A column by name, or a row expression (contracts: `ColumnRef`). A name is resolved where the plan compiles (`E-NAME`). */
const ref = (by: unknown): Node => (typeof by === "string" ? freeze({ kind: "col", name: ident(by) }) : row(by, "A key").node);

/**
 * One sort key as a plan holds it. NULL placement is always explicit, last by default in both directions (S2).
 * `collate` is validated against `[A-Za-z][A-Za-z0-9_]*` (S19, L8) and restricted to String keys.
 */
export function sortKey(key: unknown, resolve: (by: unknown) => Node = ref): SortKey {
  const spec: { by?: unknown; dir?: unknown; nulls?: unknown; collate?: unknown } = key !== null && typeof key === "object" && !(key instanceof Ex) ? given(key, "A sort key", "by", "dir", "nulls", "collate") : { by: key };
  const collate = spec.collate === undefined ? undefined : collationName(spec.collate);
  if (collate !== undefined && spec.by instanceof Ex && spec.by.rt.kind !== "string" && spec.by.rt.kind !== "any") {
    fail("E-TYPE", `collate (${JSON.stringify(collate)}) requires a String sort key, not ${spec.by.rt.text || spec.by.rt.kind} (S19).`);
  }
  return freeze({ expr: resolve(spec.by), dir: choice(spec.dir ?? "asc", "A sort direction", ...DIRS), nulls: choice(spec.nulls ?? "last", "NULL placement", ...NULLS), ...(collate === undefined ? {} : { collate }) });
}

const keys = (by: unknown): readonly Node[] => freeze(list(by).map(ref));
const order = (spec: unknown): readonly SortKey[] => freeze(list(spec).map((key) => sortKey(key)));
/**
 * An order given, or none: then the verb that takes the reduction writes the frame's event time and tie-break into the plan
 * (`withOrder`, spec §8.5). An empty list gives none.
 */
const ordered = (options: { orderBy?: unknown } | undefined, kernel: string): Options => {
  const keys = options?.orderBy === undefined ? [] : order(options.orderBy);
  // A key that goes against the first key's direction is written so that it sorts the other way, which a text, a UUID and an IPv6
  // cannot be (#210). A key given by name has its type where the plan compiles, and pass 1 gives this method the keys again.
  const given = keys.length ? list(options!.orderBy) : [];
  keys.forEach((key, i) => {
    const by = given[i] instanceof Ex ? given[i] : given[i] !== null && typeof given[i] === "object" ? (given[i] as { by?: unknown }).by : undefined;
    if (key.dir === keys[0]!.dir || !(by instanceof Ex) || TURNS.test(by.rt.kind) || by.rt.text === "IPv4") return;
    notYet(`Compiling ${kernel}() with mixed sort directions (column of type ${by.rt.text || "unknown"} opposes the first key's direction)`, "Use the same sort direction for that key as the first key, or reverse all keys (first in ascending order equals last in descending order).");
  });
  return keys.length ? { orderBy: keys } : {};
};
/** The types of a key that can go against the first key of an order: those whose values a function turns over exactly (#210). */
const TURNS = /^(int|float|decimal|bool|date|time|enum)$/;
/** The kernels whose answer depends on the order of rows (S1). */
export const ORDERED = /^(first|last|ewm)$/;
/** The ranks: a row's place in the order of its partition, kernels only under `over` (decision 0065, decision 0073). */
export const RANKED = /^(rowNumber|rank|denseRank)$/;

/** Shift nodes and ordered window scopes (`cum`, `roll`) built with `by` omitted so the projection verb can fill `entityKeys` without overwriting explicit `by: []` (§8.5, decision 0090). */
const OMITTED_BY = new WeakSet<object>();
/** Time-roll frames built with `on` omitted so the verb can fill `eventTime` before storing into a plan (§8.5, decision 0087). */
const OMITTED_ON = new WeakSet<object>();

/**
 * `root` with every `first`, `last`, `ewm`, `cum`, `roll` over rows, rank and `shift` that has no order given the order `keys`
 * (`shift`, `cum`, and `roll` with `by` omitted given `defaultBy`, and `roll` over time with `on` omitted given `eventTime`): what a verb writes
 * into the plan when it is called, so the plan says which columns it used (spec §8.5, decisions 0058, 0086, 0087 and 0090). A reduction
 * holds no reduction, so the walk stops at each one; it does not enter a lambda, which holds row expressions. A node is made again
 * only where something below it changed. A loop over an explicit stack (L13).
 */
export function withOrder(root: Node, keys: readonly SortKey[], defaultBy: readonly Node[] = [], eventTime?: Node): Node {
  interface Frame {
    readonly value: object;
    readonly names: readonly string[] | null;
    readonly parts: readonly unknown[];
    readonly out: unknown[];
    i: number;
    readonly set: (made: unknown) => void;
  }
  let result: unknown = root;
  const stack: Frame[] = [];
  const enter = (value: unknown, set: (made: unknown) => void): void => {
    if (value === null || typeof value !== "object") return set(value);
    const node = value as { kind?: string; kernel?: string; options?: Options };
    if (node.kind === "lambda") return set(value);
    if (node.kind === "agg") return set(keys.length && (ORDERED.test(node.kernel!) || RANKED.test(node.kernel!)) && node.options!.orderBy === undefined ? freeze({ ...node, options: freeze({ ...node.options, orderBy: keys }) }) : value);
    // Ordered windows (`cum`, `roll`) take default orderBy/on from eventTime/tieBreakSeq and default by from entityKeys when omitted (§8.5, decision 0090).
    const scope = (node as { scope?: Scope }).scope;
    if (node.kind === "window" && scope) {
      let nextScope = scope;
      const needBy = defaultBy.length > 0 && (scope.kind === "cum" || scope.kind === "roll") && OMITTED_BY.has(scope);
      if (scope.kind === "cum") {
        const needOrder = keys.length > 0 && scope.orderBy.length === 0;
        if (needOrder || needBy) nextScope = freeze({ ...scope, ...(needBy ? { by: defaultBy } : {}), ...(needOrder ? { orderBy: keys } : {}) });
      } else if (scope.kind === "roll") {
        let nextFrame = scope.frame;
        if (scope.frame.kind === "rows" && keys.length > 0 && scope.frame.orderBy.length === 0) {
          nextFrame = freeze({ ...scope.frame, orderBy: keys });
        } else if (scope.frame.kind === "time" && OMITTED_ON.has(scope.frame)) {
          if (eventTime === undefined) fail("E-TYPE", "Time-based roll() requires a time column, but no { on } option was passed and the frame has no eventTime role.", { suggestion: "Pass { on }, or declare the eventTime role." });
          nextFrame = freeze({ ...scope.frame, on: eventTime });
        }
        if (needBy || nextFrame !== scope.frame) nextScope = freeze({ ...scope, ...(needBy ? { by: defaultBy } : {}), frame: nextFrame });
      }
      if (nextScope !== scope) value = freeze({ ...(node as object), scope: nextScope });
    }
    // A shift takes default orderBy from eventTime/tieBreakSeq and default by from entityKeys when omitted (§8.5, #232).
    if (node.kind === "shift") {
      const sh = node as Extract<Node, { kind: "shift" }>;
      const needOrder = keys.length > 0 && sh.orderBy.length === 0;
      const needBy = defaultBy.length > 0 && OMITTED_BY.has(node as Node);
      if (needOrder || needBy) value = freeze({ ...sh, ...(needBy ? { by: defaultBy } : {}), ...(needOrder ? { orderBy: keys } : {}) });
    }
    const names = Array.isArray(value) ? null : Object.keys(value as object);
    stack.push({ value: value as object, names, parts: names ? names.map((name) => (value as Record<string, unknown>)[name]) : (value as unknown[]), out: [], i: 0, set });
  };
  enter(root, (made) => (result = made));
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    if (top.i < top.parts.length) {
      const index = top.i++;
      enter(top.parts[index], (made) => (top.out[index] = made));
      continue;
    }
    stack.pop();
    if (top.out.every((made, i) => made === top.parts[i])) {
      top.set(top.value);
      continue;
    }
    const made = top.names ? freeze(Object.fromEntries(top.names.map((name, i) => [name, top.out[i]]))) : freeze([...top.out]);
    // What a node states of its type travels with it (`as`).
    const rt = nodeType.get(top.value as Node);
    if (rt) nodeType.set(made as Node, rt);
    top.set(made);
  }
  return result as Node;
}
const approx = (options: { approx?: unknown } | undefined): Options => (options?.approx === true ? { approx: true } : {});
/** Sample statistics by default (S12), written out. */
const ddof = (options: { ddof?: unknown } | undefined): Options => ({ ddof: choice(options?.ddof ?? 1, "ddof", 0, 1) });
const support = (options: { support?: unknown } | undefined): Support => choice(options?.support ?? "joint", "support", ...SUPPORTS);

// ---- The type table (spec §6.1) ----------------------------------------------
//
// What each arithmetic operator and each numeric reduction gives, for every
// numeric type. test/types.test.ts walks spec/data/types.json and holds these
// functions to two things, cell by cell: the contracts' answer, and the type the
// server describes for the SQL the compiler emits. The compiler types its stages
// with the same functions, so there is one table and not two. Where the server
// has no such operation, or answers in a narrower type, the compiler converts an
// operand first so that the contracts' answer holds (decisions/0026).

type Arith = "ADD" | "SUB" | "MUL";

const name = (rt: RType): string => rt.text || rt.kind;
const int = (bits: number, signed: boolean): RType => t[`${signed ? "Int" : "UInt"}${bits}` as "Int8"].rt;
/** The next size up; 256 bits is the last. */
const next = (bits: number): number => Math.min(bits * 2, 256);

/** Whether every operand has a known type. An operand that is not a number is `E-TYPE`. */
function numbers(what: string, ...operands: readonly RType[]): boolean {
  for (const rt of operands) if (!isNumeric(rt)) fail("E-TYPE", `${what} requires numeric operands, not ${name(rt)}.`);
  return operands.every((rt) => rt.kind !== "any");
}

/**
 * How much a number's storage holds, in bits of its largest magnitude: 31, 63, 127 or 255 for a decimal, by its digits, and
 * an integer's width, less one where it is signed.
 */
export const magnitude = (rt: RType): number =>
  rt.kind === "decimal" ? ((digits) => (digits <= 9 ? 31 : digits <= 18 ? 63 : digits <= 38 ? 127 : 255))(rt.bits ?? 38) : (rt.bits ?? 64) - (rt.signed === false ? 0 : 1);

/** Whether an operand has more than 128 bits: a decimal of more than 38 digits, or an integer of 256 bits. Nothing is above it (S13). */
const past128 = (...operands: readonly RType[]): boolean => operands.some((rt) => magnitude(rt) > 128);

/** A decimal result: at the widest precision of its size, 38 digits, or 76 where an operand has more than 128 bits (S13). */
function decimalResult(scale: number, what: string, ...operands: readonly RType[]): RType {
  const digits = past128(...operands) ? 76 : 38;
  if (scale > digits) {
    fail("E-TYPE", `${what} requires scale ${scale}, which exceeds its ${digits}-digit decimal precision (S13).`, { suggestion: digits === 38 ? "Call widen() on an operand to promote the result to 76 digits (Decimal256)." : "Cast an operand to a decimal with smaller scale." });
  }
  return t.Decimal(digits, scale).rt;
}

/** `+`, `-` and `*`. Integers follow the server's promotion (S24); a float beside anything is `Float64`, as a float. */
export function arithmeticType(op: Arith, a: RType, b: RType): RType {
  if (!numbers("Arithmetic", a, b)) return ANY;
  const isNull = a.nullable || b.nullable;
  if (a.kind === "float" || b.kind === "float") return nullable(FLOAT, isNull);
  // A decimal beside a decimal or an integer, which is a decimal of no places: exact (S13). A sum and a difference have the places
  // of the operand with more, and a product the places of both.
  if (a.kind === "decimal" || b.kind === "decimal") {
    const [x, y] = [a.scale ?? 0, b.scale ?? 0];
    return nullable(decimalResult(op === "MUL" ? x + y : Math.max(x, y), `${name(a)} ${op === "ADD" ? "plus" : op === "SUB" ? "minus" : "times"} ${name(b)}`, a, b), isNull);
  }
  const [x, y] = [a.bits ?? 64, b.bits ?? 64];
  if (a.signed !== b.signed && (a.signed === false ? x : y) >= 64) {
    fail("E-TYPE", `Cannot combine ${name(a)} with ${name(b)}: mixing a signed integer with an unsigned integer of 64 bits or more has no valid result type (S14).`);
  }
  const bits = Math.max(x, y);
  return nullable(int(bits >= 64 ? bits : bits * 2, op === "SUB" || a.signed !== false || b.signed !== false), isNull);
}

/**
 * `/`: true division, `Float64` (S14). With a decimal on either side and no float it is a decimal (S13), at the scale of the
 * dividend, or of the divisor where the dividend is an integer, and it can always be NULL: a zero divisor gives NULL.
 */
export function quotientType(a: RType, b: RType): RType {
  if (!numbers("Division", a, b)) return ANY;
  if (a.kind === "float" || b.kind === "float" || (a.kind !== "decimal" && b.kind !== "decimal")) return nullable(FLOAT, a.nullable || b.nullable);
  return nullable(decimalResult((a.kind === "decimal" ? a : b).scale ?? 0, "The quotient", a, b));
}

/** `neg`: signed, and the next size up for an unsigned input. */
export function negatedType(a: RType): RType {
  if (!numbers("neg", a) || a.kind !== "int" || a.signed !== false) return a;
  return nullable(int(next(a.bits ?? 64), true), a.nullable);
}

/** `abs`: an integer becomes unsigned at its own width. */
export function absoluteType(a: RType): RType {
  return numbers("abs", a) && a.kind === "int" ? nullable(int(a.bits ?? 64, false), a.nullable) : a;
}

/**
 * `widen`: the next size up with the same sign; `Float64` for a float; for a decimal the next size at its widest precision, 18,
 * 38 or 76 digits, with the same places. Unknown for an unknown input.
 */
export function widenedType(a: RType): RType {
  if (!numbers("widen", a)) return ANY;
  if (a.kind === "decimal") return nullable(t.Decimal(((digits) => (digits <= 9 ? 18 : digits <= 18 ? 38 : 76))(a.bits ?? 38), a.scale ?? 0).rt, a.nullable);
  return nullable(a.kind === "float" ? FLOAT : int(next(a.bits ?? 64), a.signed !== false), a.nullable);
}

/** `pow`: `Float64`, NULL when the base or the exponent is. */
export function powerType(a: RType, exponent: RType): RType {
  return numbers("pow", a, exponent) ? nullable(FLOAT, a.nullable || exponent.nullable) : ANY;
}

/** `sum`: 64 bits or the input's width; `Float64`; or a decimal at the widest precision of its size. Never NULL (S4). */
export function sumType(a: RType): RType {
  if (a.kind === "bool") return UINT64;
  if (!numbers("sum", a)) return ANY;
  if (a.kind === "int") return int(Math.max(a.bits ?? 64, 64), a.signed !== false);
  return a.kind === "decimal" ? t.Decimal((a.bits ?? 38) > 38 ? 76 : 38, a.scale ?? 0).rt : FLOAT;
}

/** A step of this length or more is a calendar step, and needs a time zone (S15). */
const DAY = 86_400_000_000_000n;

/** The zone a time type names, or undefined. */
export const zoneOf = (rt: RType): string | undefined => /'([^']*)'\)$/.exec(rt.text)?.[1];

/** Sub-second decimal digits a duration needs (0 for calendar or whole-second steps). */
export const stepPrecision = (step: Duration): number =>
  step.kind === "fixed" ? 9 - /0*$/.exec(step.ns.slice(-9).padStart(9, "0"))![0].length : 0;

/**
 * Runtime type of a bucket timestamp from `dt.floor` or `resample` (decisions 0057, 0069, 0085):
 * - On `Date` / `Date32`: `DateTime64(stepPrecision, tz ?? "UTC")` (covers full 1900–2299 range).
 * - On `DateTime` / `DateTime64`: keeps receiver type for `dt.floor`, and for `resample` keeps it
 *   non-nullable (promoting to `DateTime64(stepPrecision, colTz)` only when the step is finer).
 */
export function bucketRt(inRt: RType, step: Duration, tzOpt?: string, isFloor = false): RType {
  const digits = stepPrecision(step);
  if (inRt.kind === "date") {
    return nullable(t.DateTime64(digits, tzOpt ?? "UTC").rt, isFloor && inRt.nullable);
  }
  if (inRt.kind === "time") {
    if (isFloor) return nullable(inRt, inRt.nullable);
    if (digits > (inRt.precision ?? 0)) return t.DateTime64(digits, zoneOf(inRt)).rt;
    return nullable(inRt, false);
  }
  return nullable(inRt, isFloor && inRt.nullable);
}

/** An array of `item`: `Array(T)`, or `Array(Nullable(T))`. Of unknown type when its item is: an element type with no text, such as a relative time's, is an unknown one. */
export const arrayOf = (item: RType): RType =>
  freeze({ kind: "array", nullable: false, text: item.kind === "any" || !item.text ? "" : `Array(${item.nullable ? `Nullable(${item.text})` : item.text})`, item: item.text ? item : ANY });

/** The start and the length of a slice: positions count from 1, and a length is 0 or more (spec §5.1). Each is an `Int64` literal. */
function slice(name: "str.slice" | "bytes.slice", start: unknown, length: unknown): Node[] {
  const at = argument(name, 1, start);
  if (BigInt(canonicalOf(at)) < 1n) {
    fail("E-TYPE", `Slice start index must be >= 1 (1-based indexing, matching arr.at), got ${String(start)}.`, {
      suggestion: "Pass a 1-based start position (>= 1).",
    });
  }
  if (length === undefined) return [at];
  const n = argument(name, 2, length);
  if (BigInt(canonicalOf(n)) < 0n) {
    fail("E-TYPE", `Slice length must be >= 0, got ${String(length)}.`, {
      suggestion: "Pass a non-negative integer length (>= 0) or omit length to slice to the end.",
    });
  }
  return [at, n];
}
const canonicalOf = (node: Node): string => (node as { value: string }).value;

/** The variable of each lambda being built, innermost last. Pushed and popped within one call of `arr.map` or `arr.filter`. */
const ACTIVE: Node[] = [];
/** The variables each lambda the builder made binds, by identity. Its names are given where it stands in a plan. */
const BINDS = new WeakMap<object, readonly Node[]>();
/** The nodes the builder made that hold a lambda or a variable somewhere inside them, and those that hold none. */
const SCOPED = new WeakSet<object>();
const CLOSED = new WeakSet<object>();

/**
 * Whether a value holds a lambda or a variable. A node the builder made is known; anything else is looked into, by a
 * loop over an explicit stack, so depth costs no stack (L13).
 */
function holds(value: unknown): boolean {
  const todo: unknown[] = [value];
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object" || CLOSED.has(part)) continue;
    if (SCOPED.has(part)) return true;
    const kind = (part as { kind?: unknown }).kind;
    if (kind === "var" || kind === "lambda") return true;
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
  return false;
}

/** What `unbound` meets on its stack once a lambda's body is done: the variables to take out of scope again. */
class Leave {
  readonly vars: readonly object[];
  constructor(vars: readonly object[]) {
    this.vars = vars;
  }
}

/** The variables in `value` that no lambda inside it binds, by identity. A loop over an explicit stack. */
function unbound(value: unknown): Set<Node> {
  const bound = new Set<object>();
  const found = new Set<Node>();
  const todo: unknown[] = [value];
  while (todo.length) {
    const part = todo.pop();
    if (part instanceof Leave) {
      for (const v of part.vars) bound.delete(v);
      continue;
    }
    if (part === null || typeof part !== "object" || CLOSED.has(part)) continue;
    const node = part as { kind?: unknown; body?: unknown };
    if (node.kind === "var") {
      if (!bound.has(part)) found.add(part as Node);
    } else if (node.kind === "lambda") {
      const vars = (BINDS.get(part) ?? []).filter((v) => !bound.has(v));
      for (const v of vars) bound.add(v);
      todo.push(new Leave(vars), node.body);
    } else for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
  return found;
}

/** A kind of node that ranges over the rows of a frame: a reduction, a scope over one, a shift (S21). */
export const OVER_ROWS: readonly string[] = ["agg", "aggCall", "window", "shift"];

/** Whether a value holds a node that ranges over rows, anywhere inside it. A loop over an explicit stack. */
function overRows(value: unknown): boolean {
  const todo: unknown[] = [value];
  while (todo.length) {
    const part = todo.pop();
    if (part === null || typeof part !== "object") continue;
    if (OVER_ROWS.includes((part as { kind?: unknown }).kind as string)) return true;
    for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
  }
  return false;
}

const outside = "a lambda variable from arr.map/arr.filter used outside its callback";

/**
 * An expression as a verb puts it into a plan: each lambda's variables named by where the lambda stands, `v` and the
 * number of lambda variables already in scope there (spec §3.1 rule 5), whenever and wherever it was built. A variable no
 * lambda in it binds is `E-TYPE`: a plan never holds one, and never binds it to another lambda's variable of the same name.
 */
export function closed(node: Node, what: string): Node {
  return SCOPED.has(node) ? (rename(node, 0, new Map(), what) as Node) : node;
}

/**
 * `closed`, below a level, with each variable in scope mapped to the node that stands for it in the plan. A renamed
 * lambda binds the variable nodes its body holds, one node a variable shared by every use, and what this makes is
 * known to hold a lambda: so the result read back and closed again is the same node.
 */
function rename(root: unknown, level: number, names: ReadonlyMap<object, Node>, what: string): unknown {
  // A loop over an explicit stack, so depth costs no stack (L13). A frame is a node whose parts are being renamed; each
  // part is entered in turn, and the frame is finished, its node made again only if a part changed, once all are done.
  interface Frame {
    readonly value: object;
    readonly level: number;
    readonly names: ReadonlyMap<object, Node>;
    readonly parts: readonly unknown[];
    readonly out: unknown[];
    i: number;
    readonly set: (made: unknown) => void;
    /** For a lambda: the variables it bound when it was built, and the nodes that stand for them in the plan. */
    readonly vars?: readonly Node[];
    readonly bound?: readonly Node[];
  }
  let result: unknown;
  const stack: Frame[] = [];
  const enter = (value: unknown, at: number, scope: ReadonlyMap<object, Node>, set: (made: unknown) => void): void => {
    if (value === null || typeof value !== "object" || CLOSED.has(value)) return set(value);
    const node = value as Record<string, unknown>;
    if (node["kind"] === "var") return set(scope.get(value) ?? fail("E-TYPE", `${what} references ${outside}.`, { suggestion: "Use the element parameter only inside the callback that defines it." }));
    if (node["kind"] === "lambda") {
      const vars = BINDS.get(value) ?? [];
      const inner = new Map(scope);
      const bound = vars.map((v, i) => {
        const name = variable(at + i);
        const named: Node = (v as { name: string }).name === name ? v : freeze({ kind: "var", name });
        SCOPED.add(named);
        inner.set(v, named);
        return named;
      });
      stack.push({ value, level: at + vars.length, names: inner, parts: [node["body"]], out: [], i: 0, set, vars, bound });
      return;
    }
    stack.push({ value, level: at, names: scope, parts: Array.isArray(value) ? value : Object.values(value), out: [], i: 0, set });
  };
  enter(root, level, names, (made) => (result = made));
  while (stack.length) {
    const top = stack[stack.length - 1]!;
    if (top.i < top.parts.length) {
      const index = top.i++;
      enter(top.parts[index], top.level, top.names, (made) => (top.out[index] = made));
      continue;
    }
    stack.pop();
    const changed = top.out.some((made, i) => made !== top.parts[i]);
    if (top.vars) {
      const body = top.out[0];
      if (!changed && top.bound!.every((v, i) => v === top.vars![i])) {
        top.set(top.value);
        continue;
      }
      const made = freeze({ kind: "lambda", params: freeze(top.bound!.map((v) => (v as { name: string }).name)), body });
      BINDS.set(made, top.bound!);
      SCOPED.add(made);
      top.set(made);
      continue;
    }
    if (!changed) {
      top.set(top.value);
      continue;
    }
    let made: object;
    if (Array.isArray(top.value)) made = freeze([...top.out]);
    else {
      const copy: Record<string, unknown> = {};
      Object.keys(top.value).forEach((key, i) => (copy[key] = top.out[i]));
      made = freeze(copy);
    }
    SCOPED.add(made);
    top.set(made);
  }
  return result;
}

/**
 * Where a lambda or a variable stands where it cannot, in `root`, with `level` lambda variables in scope: undefined when
 * nowhere. A lambda stands only as the function of `arr.map` or `arr.filter` and binds the variables named by its level
 * (spec §3.1 rule 5), and a variable is one in scope. A loop over an explicit stack, so a deep plan costs no stack.
 * `loadPlan` asks it of a whole plan that holds a lambda or a variable.
 */
export function misplaced(root: unknown, level = 0): string | undefined {
  const todo: unknown[] = [root, level, false];
  while (todo.length) {
    const fn = todo.pop() as boolean;
    const at = todo.pop() as number;
    const value = todo.pop() as Record<string, unknown> | null;
    if (value === null || typeof value !== "object") continue;
    if (value["kind"] === "lambda") {
      const params = value["params"] as readonly string[];
      if (!fn) return "lambda used outside arr.map or arr.filter";
      if (params.some((param, i) => param !== variable(at + i))) return `lambda parameter names must follow nesting depth starting at ${variable(at)}`;
      todo.push(value["body"], at + params.length, false);
      continue;
    }
    if (value["kind"] === "var") {
      const index = /^v(0|[1-9]\d{0,8})$/.exec(value["name"] as string)?.[1];
      if (index === undefined || Number(index) >= at) return "lambda variable referenced outside its binding lambda";
      continue;
    }
    if (at > level && OVER_ROWS.includes(value["kind"] as string)) return "reduction, window scope, or shift cannot appear inside an arr.map or arr.filter callback";
    // The function of `arr.map` and `arr.filter` is the second of its `args`, and the one place a lambda stands.
    const takes = value["kind"] === "builtin" && LAMBDAS.includes(value["name"] as string);
    const entries = takes ? (value["args"] as unknown[]) : Array.isArray(value) ? value : Object.values(value);
    for (let i = entries.length; i-- > 0; ) todo.push(entries[i], at, takes && i === 1);
  }
  return undefined;
}

export class Ex {
  readonly node: Node;
  readonly grain: Grain;
  readonly rt: RType;
  /** One predicate per known label: `r.side.is.BUY`. Present on a closed domain and on a hinted string. */
  declare readonly is?: Readonly<Record<string, Ex>>;
  /** The known labels as values. */
  declare readonly values?: Readonly<Record<string, string>>;

  constructor(node: Node, grain: Grain, rt: RType, accessors = true) {
    this.node = node;
    this.grain = grain;
    this.rt = rt;
    const known = rt.kind === "enum" ? rt.labels : rt.kind === "string" ? rt.hint : undefined;
    if (accessors && known && grain === "row") {
      const is = Object.create(null) as Record<string, Ex>;
      const values = Object.create(null) as Record<string, string>;
      for (const label of known) {
        is[label] = new Ex(freeze({ kind: "bin", op: "EQ", lhs: node, rhs: lit(label, rt) }), "row", nullable(BOOL, rt.nullable));
        values[label] = label;
      }
      Object.defineProperty(this, "is", { value: freeze(is), enumerable: true });
      Object.defineProperty(this, "values", { value: freeze(values), enumerable: true });
    } else if (accessors && rt.kind === "any" && grain === "row") {
      const dynIs = new Proxy(freeze(Object.create(null) as Record<string, Ex>), {
        has: (_, key) => typeof key === "string" && key !== "then",
        get: (_, key) =>
          typeof key === "symbol" || key === "then"
            ? undefined
            : new Ex(freeze({ kind: "bin", op: "EQ", lhs: node, rhs: lit(key, t.String.rt) }), "row", nullable(BOOL, rt.nullable)),
      });
      Object.defineProperty(this, "is", { value: dynIs, enumerable: true });
    }
    (holds(node) ? SCOPED : CLOSED).add(node);
    Object.freeze(this);
  }

  // ---- comparisons -----------------------------------------------------------
  eq(other: unknown): Ex { return this.#compare("EQ", other); }
  ne(other: unknown): Ex { return this.#compare("NEQ", other); }
  lt(other: unknown): Ex { return this.#ordered("LT", other); }
  le(other: unknown): Ex { return this.#ordered("LTE", other); }
  gt(other: unknown): Ex { return this.#ordered("GT", other); }
  ge(other: unknown): Ex { return this.#ordered("GTE", other); }

  /** Closed at both ends. Two criteria joined by `and` (S26). */
  between(low: unknown, high: unknown): Ex {
    return this.ge(low).and(this.le(high));
  }

  /** Half-open: from <= t < to. Two criteria joined by `and` (S15, S26). */
  inRange(from: unknown, to: unknown): Ex {
    if (this.rt.kind !== "time" && this.rt.kind !== "date" && this.rt.kind !== "any") fail("E-TYPE", `inRange() requires a date or time column, not ${this.rt.text}.`);
    const bound = (v: unknown): unknown =>
      this.rt.kind === "any" && (typeof v === "string" || v instanceof Date) ? new Ex(lit(v, INSTANT), "row", INSTANT) : v;
    return this.ge(bound(from)).and(this.lt(bound(to)));
  }

  /** The `or` of `eq` over the list: the empty list holds nothing, NULL included, and a zero in it is both zeros (S27). */
  isIn(values: unknown): Ex {
    if (values instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: values.name, many: true, ...(values.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze([node]) }), nullable(BOOL, this.rt.nullable));
    }
    if (!Array.isArray(values)) fail("E-TYPE", "isIn() expects an array of values or a param() placeholder.");
    const list = (values as unknown[]).map((value) => compared(lit(value, this.rt), this.rt));
    return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze(list) }), nullable(BOOL, this.rt.nullable));
  }

  /** Tests NULL only. NaN is a value (S3). */
  isNull(): Ex { return this.#derive(freeze({ kind: "unary", op: "IS_NULL", arg: this.node }), BOOL); }
  notNull(): Ex { return this.isNull().not(); }

  /** The value where this is NULL: a `case` on `IS_NULL`, since a plan holds core nodes only (spec §3.1 rule 7). */
  fillNull(value: unknown): Ex {
    const rhs = this.#operand(value);
    if (rhs.rt.text !== this.rt.text) fail("E-TYPE", `fillNull() requires a replacement of type ${name(this.rt)}, not ${name(rhs.rt)}.`);
    const isNull: Node = freeze({ kind: "unary", op: "IS_NULL", arg: this.node });
    return this.#derive(freeze({ kind: "case", branches: freeze([freeze([isNull, rhs.node] as const)]), otherwise: this.node }), nullable(this.rt, rhs.rt.nullable));
  }

  /** Converts on the server. */
  cast(to: unknown): Ex {
    const type = typeSpec(to, "cast");
    return this.#derive(freeze({ kind: "cast", arg: this.node, to: type.text }), nullable(type.rt, this.rt.nullable || type.rt.nullable));
  }

  /** States a type without converting. A node of the plan, and a ledger entry (spec §5.5). */
  as(type: unknown): Ex {
    const stated = typeSpec(type, "as");
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).as(type), this.grain, stated.rt);
    const node: Node = freeze({ kind: "as", arg: this.node, type: stated.text });
    nodeType.set(node, stated.rt);
    return this.#derive(node, stated.rt);
  }

  // ---- booleans --------------------------------------------------------------
  and(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((scope) => resolveDeferred(this, scope).and(resolveDeferred(other, scope)), this.grain, BOOL);
    return this.#logic("AND", other);
  }
  or(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((scope) => resolveDeferred(this, scope).or(resolveDeferred(other, scope)), this.grain, BOOL);
    return this.#logic("OR", other);
  }
  not(): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).not(), this.grain, BOOL);
    this.#needBool("not");
    return this.#derive(freeze({ kind: "unary", op: "NOT", arg: this.node }), this.rt);
  }

  // ---- arithmetic ------------------------------------------------------------
  add(other: unknown): Ex { return this.#arith("ADD", other); }
  sub(other: unknown): Ex { return this.#arith("SUB", other); }
  mul(other: unknown): Ex { return this.#arith("MUL", other); }

  /**
   * True division: `Float64`, whatever the session says about integer division (S14). With a decimal on either side and no float
   * it is a decimal quotient, rounded half away from zero at its scale, and NULL on a zero divisor (S13): a node of its own, which
   * states the scale and the rounding.
   */
  div(other: unknown): Ex {
    const rhs = this.#operand(other);
    const rt = quotientType(this.rt, rhs.rt);
    if (rt.kind === "decimal") return this.#derive(freeze({ kind: "decimalDiv", num: this.node, den: rhs.node, scale: rt.scale ?? 0, rounding: ROUNDINGS[0] }), rt);
    return this.#derive(freeze({ kind: "bin", op: "DIV", lhs: this.node, rhs: rhs.node }), rt);
  }

  /** `Float64`. A JavaScript number is a `Float64` exponent. */
  pow(exponent: unknown): Ex {
    if (exponent === undefined) fail("E-TYPE", "pow() requires an exponent (a number or expression).");
    const rhs = typeof exponent === "number" ? new Ex(lit(exponent, FLOAT), this.grain, FLOAT, false) : this.#operand(exponent);
    return this.#derive(freeze({ kind: "bin", op: "POW", lhs: this.node, rhs: rhs.node }), powerType(this.rt, rhs.rt));
  }
  /**
   * The largest whole number not above the quotient. NULL on a zero divisor, and where the quotient leaves the type
   * (S14). The dividend's type, and an integer takes a divisor of its own type (decisions/0037).
   */
  floordiv(other: unknown): Ex {
    return this.#division("INT_DIV_OR_NULL", "floordiv", other);
  }
  /** What `floordiv` leaves: `a − b · floordiv(a, b)`, with the sign of the divisor. The dividend's type (S14). */
  mod(other: unknown): Ex {
    return this.#division("MOD_OR_NULL", "mod", other);
  }
  neg(): Ex { return this.#derive(freeze({ kind: "unary", op: "NEG", arg: this.node }), negatedType(this.rt)); }
  abs(): Ex { return this.#derive(freeze({ kind: "unary", op: "ABS", arg: this.node }), absoluteType(this.rt)); }
  /** The next wider type, for arithmetic that could wrap (S14). A conversion, so it needs to know the type (§6.2). */
  widen(): Ex {
    const rt = widenedType(this.rt);
    if (rt.kind === "any") fail("E-TYPE", "widen() requires a known numeric type.");
    return this.#derive(freeze({ kind: "cast", arg: this.node, to: rt.text }), rt);
  }

  /**
   * Rounds to `decimals` decimal places (default 0, integer in [-30, 30]) using half-to-even tie breaking (decision 0107).
   * Preserves numeric type, nullability, and grain (`row` or `agg`).
   */
  round(decimals?: unknown): Ex {
    if (this.rt.kind !== "any" && !isNumeric(this.rt)) fail("E-TYPE", `round() requires a numeric expression, not ${name(this.rt)}.`);
    let d = 0;
    if (decimals !== undefined) {
      if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < -30 || decimals > 30) {
        fail("E-TYPE", `round() decimals must be an integer between -30 and 30, got ${String(decimals)}.`);
      }
      d = decimals + 0;
    }
    return this.#derive(freeze({ kind: "builtin", name: "round", args: freeze([this.node]), options: freeze(d === 0 ? {} : { decimals: d }) }), this.rt);
  }

  #math(op: "ln" | "exp" | "sqrt" | "erf" | "erfc"): Ex {
    return this.#derive(
      freeze({ kind: "builtin", name: op, args: freeze([this.node]), options: freeze({}) }),
      numbers(op, this.rt) ? nullable(FLOAT, this.rt.nullable) : ANY,
    );
  }
  /** Natural logarithm (`ln(x)` -> `Float64`, decision 0127). */
  ln(): Ex { return this.#math("ln"); }
  /** Natural exponential (`e^x` -> `Float64`, decision 0127). */
  exp(): Ex { return this.#math("exp"); }
  /** Square root (`√x` -> `Float64`, decision 0127). */
  sqrt(): Ex { return this.#math("sqrt"); }
  /** Gauss error function (`erf(x)` -> `Float64`, decision 0127). */
  erf(): Ex { return this.#math("erf"); }
  /** Complementary error function (`1 - erf(x)` -> `Float64`, decision 0127). */
  erfc(): Ex { return this.#math("erfc"); }

  // ---- floats: NaN is a value, and NULL the only missing marker (S3) ------------
  isNaN(): Ex { return this.#derive(this.#float("IS_NAN", "isNaN"), nullable(BOOL, this.rt.nullable)); }
  nanToNull(): Ex { return this.#derive(this.#float("NAN_TO_NULL", "nanToNull"), nullable(this.rt)); }

  /** NULL when the key is absent. */
  at(key: unknown): Ex {
    if (key instanceof Ex) fail("E-TYPE", "at() requires a literal key value, not an expression.", { suggestion: "Pass a JavaScript value of the map's key type." });
    if (this.rt.kind === "any") {
      if (typeof key !== "string" && typeof key !== "number") fail("E-TYPE", `at on a dynamic column takes a string or number key, not ${typeof key}.`);
      const keyRt = typeof key === "number" ? t.Int64.rt : t.String.rt;
      return this.#derive(freeze({ kind: "at", base: this.node, key: lit(key, keyRt) }), ANY);
    }
    const { key: keyType, item } = this.rt;
    if (!keyType || !item) return fail("E-TYPE", `at needs a Map, not ${name(this.rt)}.`);
    return this.#derive(freeze({ kind: "at", base: this.node, key: lit(key, keyType) }), nullable(item));
  }

  // ---- built-ins: one node each, named by chdf's name (spec §5.1) --------------
  /** UTF-8 aware (S19): by character. */
  get str(): Readonly<Record<string, (...args: never[]) => Ex>> {
    const of = (name: Builtin, rt: RType, ...args: readonly Node[]): Ex => this.#builtin(name, "string", "a string", rt, args);
    const text = (name: Builtin, value: unknown): Ex => {
      if (value instanceof Placeholder) {
        const node: Node = freeze({ kind: "param", name: value.name, type: "String", ...(value.required ? {} : { optional: true as const }) });
        nodeType.set(node, t.String.rt);
        return of(name, BOOL, node);
      }
      if (value instanceof Ex) {
        if (value.node.kind === "param") {
          if (value.rt.text === "String" && !value.rt.nullable) return of(name, BOOL, value.node);
          const got = value.rt.nullable ? `Nullable(${value.rt.text})` : value.rt.text || value.rt.kind;
          return fail("E-TYPE", `${name} expects a string or String parameter, not param(${JSON.stringify(value.node.name)}, ${got}).`, {
            suggestion: `Pass a string literal or an untyped param(${JSON.stringify(value.node.name)}) (S25).`,
          });
        }
        return fail("E-TYPE", `${name} requires a string literal or String parameter here, not an expression.`, {
          suggestion: "Pass a plain JavaScript string, param(name), or param.optional(name) (spec §5.1).",
        });
      }
      return of(name, BOOL, argument(name, 1, value));
    };
    return freeze({
      len: takes("str.len", 0, () => of("str.len", UINT64)),
      lower: takes("str.lower", 0, () => of("str.lower", t.String.rt)),
      upper: takes("str.upper", 0, () => of("str.upper", t.String.rt)),
      slice: takes("str.slice", 2, (start: unknown, length?: unknown) => of("str.slice", t.String.rt, ...slice("str.slice", start, length))),
      contains: takes("str.contains", 1, (needle: unknown) => text("str.contains", needle)),
      startsWith: takes("str.startsWith", 1, (prefix: unknown) => text("str.startsWith", prefix)),
      endsWith: takes("str.endsWith", 1, (suffix: unknown) => text("str.endsWith", suffix)),
      like: takes("str.like", 1, (pattern: unknown) => text("str.like", pattern)),
      concat: (...parts: unknown[]): Ex => {
        if (parts.length === 0) fail("E-TYPE", "str.concat() requires at least one string argument.");
        const nodes: Node[] = [];
        let nulls = this.rt.nullable;
        for (const part of parts) {
          if (typeof part === "string") {
            nodes.push(lit(part, t.String.rt));
          } else if (part instanceof Ex) {
            if (part.grain !== "row") fail("E-COMBO", "str.concat() applies to row expressions.");
            if (part.rt.kind !== "string" && part.rt.kind !== "any") fail("E-TYPE", `str.concat() expects string arguments, not ${name(part.rt)}.`);
            nodes.push(part.node);
            if (part.rt.nullable) nulls = true;
          } else {
            fail("E-TYPE", `str.concat() expects string literals or string expressions, not ${typeof part}.`);
          }
        }
        return this.#builtin("str.concat", "string", "a string", nullable(t.String.rt, nulls), nodes);
      },
    });
  }

  /** Byte-wise. A slice can cut a character. */
  get bytes(): Readonly<Record<string, (...args: never[]) => Ex>> {
    return freeze({
      len: takes("bytes.len", 0, () => this.#builtin("bytes.len", "string", "a string", UINT64)),
      slice: takes("bytes.slice", 2, (start: unknown, length?: unknown) => this.#builtin("bytes.slice", "string", "a string", t.String.rt, slice("bytes.slice", start, length))),
    });
  }

  /**
   * The parts of a time, read in a zone, and the start of its bucket (S15). On a `Date`, `year`, `month` and `day`
   * read the calendar date and take no zone; a date has no time of day; and `floor` waits for the instant a date
   * begins at, as `resample` on a `Date` does.
   */
  get dt(): Readonly<Record<string, (...args: never[]) => Ex>> {
    const part = (name: Builtin, rt: RType, zoned: boolean) => takes(name, zoned && this.rt.kind !== "date" ? 1 : 0, (options?: unknown): Ex => {
      if (this.rt.kind === "date") {
        if (!zoned || name === "dt.hour") {
          fail("E-TYPE", `${name}() cannot be called on a Date: Date values have no time-of-day component.`, {
            suggestion: "Use dt.year(), dt.month(), or dt.day() on a Date, or cast to DateTime/DateTime64 first.",
          });
        }
        return this.#builtin(name, "time", "a date or a time", rt);
      }
      const { tz } = given(options, name, ...(zoned ? ["tz"] : []));
      if (zoned && tz === undefined && this.rt.kind === "time" && zoneOf(this.rt) === undefined) {
        fail("E-TYPE", `${name}() requires a time zone, but ${this.rt.text} has none (S15).`, { suggestion: 'Pass a time zone, such as { tz: "UTC" }.' });
      }
      return this.#builtin(name, "time", "a date or a time", rt, [], tz !== undefined ? { tz: tzName(tz) } : {});
    });
    return freeze({
      floor: takes("dt.floor", 2, (every: unknown, options?: unknown): Ex => {
        const step = duration(every);
        const { tz } = given(options, "dt.floor", "tz");
        const zone = tz === undefined ? undefined : tzName(tz);
        if (zone === undefined && this.rt.kind === "time" && (step.kind === "calendar" || BigInt(step.ns) >= DAY) && zoneOf(this.rt) === undefined) {
          fail("E-TYPE", `dt.floor() with a step of 1 day or longer requires a time zone, but ${this.rt.text} has none (S15).`, { suggestion: 'Pass a time zone, such as { tz: "UTC" }.' });
        }
        return this.#builtin("dt.floor", "time", "a date or a time", bucketRt(this.rt, step, zone, true), [], { every: step, ...(zone === undefined ? {} : { tz: zone }) });
      }),
      diff: takes("dt.diff", 2, (other: unknown, unit: unknown): Ex => {
        if (typeof unit !== "string" || !(TIME_DIFF_UNITS as readonly string[]).includes(unit)) {
          fail("E-TYPE", `dt.diff() unit must be one of ${TIME_DIFF_UNITS.join(", ")}, got ${String(unit)}.`);
        }
        if (this.rt.kind === "date" && !(DATE_DIFF_UNITS as readonly string[]).includes(unit)) {
          fail("E-TYPE", `dt.diff() on a Date supports only 'd' or 'w', not ${JSON.stringify(unit)}.`, { suggestion: "Cast the Date to a DateTime or DateTime64 first for sub-day units." });
        }
        let rhsNode: Node;
        let rhsNull = false;
        if (other instanceof Ex) {
          if (other.grain !== "row") fail("E-COMBO", "dt.diff() applies to row expressions.");
          if (this.rt.kind === "time" && other.rt.kind !== "time" && other.rt.kind !== "any") {
            fail("E-TYPE", `dt.diff() on ${name(this.rt)} requires a timestamp operand, not ${name(other.rt)} (S27).`);
          }
          if (this.rt.kind === "date" && other.rt.kind !== "date" && other.rt.kind !== "any") {
            fail("E-TYPE", `dt.diff() on ${name(this.rt)} requires a Date operand, not ${name(other.rt)} (S27).`);
          }
          rhsNode = other.node;
          rhsNull = other.rt.nullable;
        } else if (other instanceof Placeholder) {
          rhsNode = freeze({ kind: "param", name: other.name, ...(other.required ? {} : { optional: true }) });
        } else {
          const targetRt = this.rt.kind === "any" ? (typeof other === "string" && /^\d{4}-\d{2}-\d{2}$/.test(other) ? t.Date32.rt : INSTANT) : this.rt;
          rhsNode = lit(other, targetRt);
        }
        return this.#builtin("dt.diff", "time", "a date or a time", nullable(FLOAT, this.rt.nullable || rhsNull), [rhsNode], { unit: unit as TimeDiffUnit });
      }),
      year: part("dt.year", t.UInt16.rt, true),
      month: part("dt.month", t.UInt8.rt, true),
      day: part("dt.day", t.UInt8.rt, true),
      hour: part("dt.hour", t.UInt8.rt, true),
      minute: part("dt.minute", t.UInt8.rt, false),
      second: part("dt.second", t.UInt8.rt, false),
    });
  }

  /** The array functions. A position counts from 1, and from the end below 0. */
  get arr(): Readonly<Record<string, (...args: never[]) => Ex>> {
    const item = this.rt.item ?? ANY;
    return freeze({
      len: takes("arr.len", 0, () => this.#builtin("arr.len", "array", "an array", UINT64)),
      at: takes("arr.at", 1, (index: unknown) => {
        let idxNode: Node;
        if (index instanceof Ex) {
          if (index.grain !== "row") fail("E-COMBO", "arr.at() index must be a row expression.");
          if (index.rt.kind !== "int" && index.rt.kind !== "any") {
            fail("E-TYPE", `arr.at() index must be an integer expression, not ${name(index.rt)}.`);
          }
          idxNode = index.node;
        } else {
          idxNode = lit(index, t.Int64.rt);
        }
        return this.#builtin("arr.at", "array", "an array", nullable(item), [idxNode]);
      }),
      contains: takes("arr.contains", 1, (value: unknown) => this.#builtin("arr.contains", "array", "an array", BOOL, [argument("arr.contains", 1, value, item)])),
      map: takes("arr.map", 1, (fn: unknown) => {
        const { lambda, body } = this.#lambda("arr.map", fn);
        return this.#builtin("arr.map", "array", "an array", arrayOf(body.rt), [lambda]);
      }),
      filter: takes("arr.filter", 1, (fn: unknown) => {
        const { lambda, body } = this.#lambda("arr.filter", fn);
        if (!isBool(body.rt)) fail("E-TYPE", `arr.filter() callback must return a boolean expression, not ${name(body.rt)}.`);
        return this.#builtin("arr.filter", "array", "an array", this.rt, [lambda]);
      }),
      exists: takes("arr.exists", 1, (fn: unknown) => {
        const { lambda, body } = this.#lambda("arr.exists", fn);
        if (!isBool(body.rt)) fail("E-TYPE", `arr.exists() callback must return a boolean expression, not ${name(body.rt)}.`);
        return this.#builtin("arr.exists", "array", "an array", BOOL, [lambda]);
      }),
      all: takes("arr.all", 1, (fn: unknown) => {
        const { lambda, body } = this.#lambda("arr.all", fn);
        if (!isBool(body.rt)) fail("E-TYPE", `arr.all() callback must return a boolean expression, not ${name(body.rt)}.`);
        return this.#builtin("arr.all", "array", "an array", BOOL, [lambda]);
      }),
      distinct: takes("arr.distinct", 0, () => this.#builtin("arr.distinct", "array", "an array", this.rt.kind === "array" ? arrayOf(nullable(item, false)) : this.rt)),
      sort: takes("arr.sort", 0, () => this.#builtin("arr.sort", "array", "an array", this.rt)),
      flatten: takes("arr.flatten", 0, () => {
        if (this.rt.kind === "array" && item.kind !== "array" && item.kind !== "any") {
          fail("E-TYPE", `arr.flatten() requires a nested Array(Array(T)), not ${name(this.rt)}.`);
        }
        return this.#builtin("arr.flatten", "array", "an array", item.kind === "array" ? item : ANY);
      }),
      sum: takes("arr.sum", 0, () => {
        if (this.rt.kind === "array" && !isNumeric(item) && item.kind !== "bool" && item.kind !== "any") {
          fail("E-TYPE", `arr.sum() requires an Array of numeric or Bool elements, not ${name(this.rt)}.`);
        }
        const outRt = item.kind === "any" ? ANY : sumType(item);
        return this.#builtin("arr.sum", "array", "an array", nullable(outRt, this.rt.nullable));
      }),
    });
  }

  /** Extracts a typed subcolumn along a dot-separated JSON path (L8-validated). */
  jsonPath(path: unknown, type: unknown): Ex {
    if (this.grain !== "row") fail("E-COMBO", "jsonPath applies to a row expression.");
    if (this.rt.kind !== "json" && this.rt.kind !== "string" && this.rt.kind !== "opaque" && this.rt.kind !== "any") {
      fail("E-TYPE", `jsonPath() requires a JSON, String, or opaque column, not ${this.rt.text || this.rt.kind}.`);
    }
    const cleanPath = jsonPathName(path);
    const target = typeSpec(type, "jsonPath");
    const outRt = SCALAR_LIT.test(target.rt.kind) ? nullable(target.rt, true) : target.rt;
    return this.#derive(freeze({ kind: "builtin", name: "jsonPath", args: freeze([this.node]), options: freeze({ path: cleanPath, type: target.text }) }), outRt);
  }

  /** 1-based positional element lookup on a ClickHouse `Tuple(...)` column (`tupleElement(col, index)`). */
  tupleAt(index: unknown): Ex {
    if (this.grain !== "row") fail("E-COMBO", "tupleAt applies to a row expression.");
    if (this.rt.kind !== "tuple" && this.rt.kind !== "any") {
      fail("E-TYPE", `tupleAt() requires a Tuple column, not ${this.rt.text || this.rt.kind}.`);
    }
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1) {
      fail("E-TYPE", `tupleAt() index must be a positive 1-based integer, got ${String(index)}.`);
    }
    let outRt: RType = ANY;
    if (this.rt.kind === "tuple" && this.rt.elements) {
      if (index > this.rt.elements.length) {
        fail("E-TYPE", `tupleAt(${index}) is out of bounds for ${this.rt.text} (length ${this.rt.elements.length}).`);
      }
      outRt = this.rt.elements[index - 1]!;
    }
    return this.#derive(freeze({ kind: "builtin", name: "tupleAt", args: freeze([this.node]), options: freeze({ index }) }), nullable(outRt, outRt.nullable || this.rt.nullable));
  }

  /** The keys of a map, in its order. */
  keys(): Ex {
    return this.#builtin("keys", "map", "a Map", arrayOf(nullable(this.rt.key ?? ANY, false)));
  }

  /** A time moved by a length: a fixed length, or a calendar length counted in the column's zone (S15). */
  plus(length: unknown): Ex { return this.#moved("plus", length); }
  minus(length: unknown): Ex { return this.#moved("minus", length); }

  // ---- reductions: offered on row expressions --------------------------------
  /** Counts non-NULL values. The free function `count()` counts rows (S3). */
  count(): Ex { return this.#reduce("count", UINT64); }
  /** Exact unless `approx` (S11). */
  nunique(options?: { approx?: unknown }): Ex { return this.#reduce("nunique", UINT64, approx(options)); }
  /** 0 for no rows; with `minCount`, NULL below that many values (S4). */
  sum(options?: { minCount?: unknown }): Ex {
    if (this.rt.kind === "bool") {
      atMost("sum", 0, arguments.length);
      return this.#reduce("sum", sumType(this.rt));
    }
    const opts = given(options, "sum", "minCount");
    const rt = sumType(this.rt);
    return opts.minCount === undefined ? this.#reduce("sum", rt) : this.#reduce("sum", nullable(rt), { minCount: natural(opts.minCount, "minCount") });
  }
  /** NULL for no values. */
  sumOrNull(): Ex {
    if (this.rt.kind === "bool") fail("E-TYPE", "sumOrNull() requires a numeric column, not Bool.");
    return this.sum({ minCount: 1 });
  }
  /** The first and the last value in the order given, or in the frame's own (S1). */
  first(options?: { orderBy?: unknown }): Ex { return this.#reduce("first", nullable(this.rt), ordered(options, "first")); }
  last(options?: { orderBy?: unknown }): Ex { return this.#reduce("last", nullable(this.rt), ordered(options, "last")); }
  /** The value `n` rows earlier in the partition's order; a negative `n` looks ahead. */
  shift(n: unknown = 1, options?: { by?: unknown; orderBy?: unknown }): Ex {
    if (this.grain !== "row") fail("E-COMBO", "shift() can only be called on a row expression.");
    if (!Number.isSafeInteger(n)) fail("E-TYPE", `shift() requires an integer row offset, got ${String(n)}.`);
    const node: Node = freeze({ kind: "shift", arg: this.node, n: (n as number) + 0, by: keys(options?.by), orderBy: order(options?.orderBy) });
    if (options?.by === undefined) OMITTED_BY.add(node);
    return this.#derive(node, nullable(this.rt));
  }
  /** This row less the one `n` rows earlier. */
  diff(n?: unknown, options?: { by?: unknown; orderBy?: unknown }): Ex { return this.sub(this.shift(n, options)); }
  /**
   * `(x − prev) / prev`, where `prev` is the value `n` rows earlier, as a `Float64`. The difference is exact where
   * `x − prev` is, so the quotient rounds once. A decimal quotient would be a decimal (S13), so for a decimal each
   * side of the division is a `Float64` first.
   */
  pctChange(n?: unknown, options?: { by?: unknown; orderBy?: unknown }): Ex {
    if (!isNumeric(this.rt)) fail("E-TYPE", `pctChange() requires a numeric expression, not ${name(this.rt)}.`);
    const prev = this.shift(n, options);
    const change = this.sub(prev);
    return this.rt.kind === "decimal" ? change.cast(t.Float64).div(prev.cast(t.Float64)) : change.div(prev);
  }
  /** NULL for no rows (S4). The mean of a decimal is a decimal, at the widest precision of its size, with the places of its input (S13). */
  mean(): Ex {
    if (!isNumeric(this.rt) && this.rt.kind !== "bool") fail("E-TYPE", `mean() requires a numeric or Bool expression, not ${this.rt.text}.`);
    return this.#reduce("mean", nullable(this.rt.kind === "decimal" ? sumType(this.rt) : FLOAT));
  }
  /** Over the values that are not NaN, and NaN when there is nothing else (S3). A type with no order has neither (contracts: types.json). */
  min(): Ex { return this.#reduce("min", rankedType(this.rt, "min")); }
  max(): Ex { return this.#reduce("max", rankedType(this.rt, "max")); }
  /** R-7 interpolation, exact unless `approx` (S11, O-5). */
  quantile(p: number, options?: { approx?: unknown }): Ex {
    const opt = approx(options);
    if (!isNumeric(this.rt)) fail("E-TYPE", `quantile() requires a numeric expression, not ${this.rt.text}.`);
    if (typeof p !== "number" || !(p >= 0 && p <= 1)) fail("E-TYPE", `Quantile level p must be between 0 and 1, got ${String(p)}.`);
    return this.#reduce("quantile", nullable(FLOAT), { p: String(p), ...opt });
  }
  median(options?: { approx?: unknown }): Ex { return this.quantile(0.5, options); }
  /** Sample statistics unless `ddof: 0`; NULL for fewer than ddof + 1 values (S12). */
  std(options?: { ddof?: unknown }): Ex { return this.#stat("std", ddof(options)); }
  var(options?: { ddof?: unknown }): Ex { return this.#stat("var", ddof(options)); }
  cov(other: unknown, options?: { ddof?: unknown }): Ex { return this.#stat("cov", ddof(options), other); }
  corr(other: unknown): Ex { return this.#stat("corr", {}, other); }
  /**
   * Σ(x·w) / Σw in `Float64` from the values as `Float64` (S11, §17): the owner's ruling, decision 0041. Exact sums of integers
   * are written out, `x.widen().mul(w.widen()).sum().div(w.widen().sum())`. Of a decimal it stays a decimal (S13): the exact sum
   * of the products over the exact sum of the weights, as a decimal quotient with the places of the value. Its weight is a
   * decimal or an integer; a float beside a decimal is one side to cast, as in a comparison (S27).
   */
  wavg(weight: unknown): Ex {
    const by = row(weight, "The second argument of wavg");
    if (this.rt.kind !== "decimal" || !numbers("wavg", this.rt, by.rt)) return this.#stat("wavg", {}, by);
    if (by.rt.kind === "float") fail("E-TYPE", `wavg() on Decimal (${name(this.rt)}) requires a Decimal or integer weight, not ${name(by.rt)} (S13).`, { suggestion: castOneSide(this.rt, by.rt)! });
    // The products are exact, so their places have to fit the digits there are.
    arithmeticType("MUL", this.rt, by.rt);
    return this.#reduce("wavg", nullable(decimalResult(this.rt.scale ?? 0, "wavg", this.rt, by.rt)), {}, by.node);
  }
  ewm(options: { halflife?: unknown; orderBy?: unknown }): Ex {
    const half = options?.halflife as { rows?: unknown } | undefined;
    const halflife = half !== null && typeof half === "object" && !Array.isArray(half) ? freeze({ rows: natural(given(half, "A halflife in rows", "rows")["rows"], "A halflife in rows", 1) }) : fixedDuration(half);
    // A halflife in time is measured on the first key of the order, which is a time (decision 0058). A key given by name has its
    // type where the plan compiles, and pass 1 gives this method the key again as an expression.
    const key = list(options?.orderBy)[0];
    const by = key instanceof Ex ? key : key !== null && typeof key === "object" && (key as { by?: unknown }).by instanceof Ex ? ((key as { by: Ex }).by) : undefined;
    if (!("rows" in halflife) && by) {
      if (by.rt.kind === "date") notYet("ewm() with a halflife in time over a Date");
      if (by.rt.kind !== "time" && by.rt.kind !== "any") fail("E-TYPE", `ewm() with a time-based halflife requires the first orderBy key to be a timestamp, not ${name(by.rt)}.`, { suggestion: "Order by a timestamp column first, or specify a row-based halflife: { rows: n }." });
    }
    return this.#stat("ewm", { halflife, ...ordered(options, "ewm") });
  }

  // ---- combinators: offered on reductions -------------------------------------
  /** Restricts the reduction to matching rows. */
  where(predicate: unknown): Ex {
    if (isDeferred(this) || isDeferred(predicate)) {
      return defer((scope) => resolveDeferred(this, scope).where(resolveDeferred(predicate, scope)), "agg", this.rt);
    }
    if (this.node.kind !== "agg") return fail("E-COMBO", "where() can only be applied to a single aggregate reduction.");
    if (RANKED.test(this.node.kernel)) return fail("E-COMBO", `${this.node.kernel}() is a ranking function and does not support where() (spec §5.3).`, { suggestion: "Filter rows with frame.filter() before computing ranks." });
    const { node, rt } = row(predicate, "The predicate of where");
    if (!isBool(rt)) fail("E-TYPE", "where() requires a boolean row predicate.");
    const condition: Node = this.node.where ? freeze({ kind: "bin", op: "AND", lhs: this.node.where, rhs: node }) : node;
    return this.#derive(freeze({ ...this.node, where: condition }), this.rt);
  }
  distinct(): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).distinct(), "agg", this.rt);
    if (this.node.kind !== "agg") return fail("E-COMBO", "distinct() can only be applied to a single aggregate reduction.");
    if (RANKED.test(this.node.kernel)) return fail("E-COMBO", `${this.node.kernel}() is a ranking function and does not support distinct() (spec §5.3).`, { suggestion: "Use denseRank() to assign consecutive ranks across distinct values." });
    // The reduction over the distinct values of its argument, or the distinct tuples of its arguments, under S5's equality (decision 0041).
    if (this.node.args.length === 0) return fail("E-COMBO", "count() with no argument counts rows and cannot use distinct().", { suggestion: "Count distinct values of a column with r.x.nunique() or r.x.count().distinct()." });
    // A distinct value stands in many rows, so it has no one place in an order (decision 0058).
    if (ORDERED.test(this.node.kernel)) return fail("E-COMBO", `${this.node.kernel}() depends on row order and cannot be combined with distinct() (spec §5.3).`, { suggestion: `Call ${this.node.kernel}() without distinct(), or deduplicate rows with frame.distinct() before aggregating.` });
    // Over distinct pairs the exact sums have no lowering yet: the server's sums take distinct values, not distinct pairs.
    if (this.node.kernel === "wavg" && this.rt.kind === "decimal") notYet("wavg of a Decimal under distinct (S13)");
    return this.#derive(freeze({ ...this.node, distinct: true }), this.rt);
  }

  // ---- scopes: a reduction, or a composite of them, becomes a row expression (S21) ----
  /**
   * A sliding window, over elapsed time on one column or over a count of rows. `minPeriods` is 0 unless given, and
   * always written: a window is a set of rows, and a reduction over it gives what S4 gives over those rows.
   */
  roll(options: { window?: unknown; on?: unknown; closed?: unknown; rows?: unknown; orderBy?: unknown; by?: unknown; minPeriods?: unknown; support?: unknown }): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).roll(options), "row", nullable(this.rt));
    const all = given(options, "roll", "window", "on", "closed", "rows", "orderBy", "by", "minPeriods", "support");
    const timed = all["window"] !== undefined;
    if (timed === (all["rows"] !== undefined)) fail("E-TYPE", "roll() requires exactly one of { window } (time-based) or { rows } (row-based).");
    // What one form takes and the other does not is refused, never dropped: `closed` with rows, `orderBy` with a window.
    given(all, timed ? "roll over a window of time" : "roll over rows", ...(timed ? ["window", "on", "closed"] : ["rows", "orderBy"]), "by", "minPeriods", "support");
    // A time window's default column is the event-time role, written into the plan at the verb (spec §8.5, decision 0087).
    const omitOn = timed && all["on"] === undefined;
    const frame = timed
      ? freeze({ kind: "time" as const, on: omitOn ? freeze({ kind: "col" as const, name: "" }) : timeColumn(all["on"]), length: fixedDuration(all["window"]), closed: choice<"right" | "both">(all["closed"] ?? "right", "closed", "right", "both") })
      : freeze({ kind: "rows" as const, orderBy: order(all["orderBy"]), n: natural(all["rows"], "A window of rows", 1) });
    if (omitOn) OMITTED_ON.add(frame);
    const scope: Scope = { kind: "roll", by: keys(all["by"]), frame, minPeriods: natural(all["minPeriods"] ?? 0, "minPeriods"), support: support(all) };
    if (all["by"] === undefined) OMITTED_BY.add(scope);
    return this.#scope(scope, nullable(this.rt));
  }
  cum(options?: { by?: unknown; orderBy?: unknown; support?: unknown }): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).cum(options), "row", this.rt);
    const scope: Scope = { kind: "cum", by: keys(options?.by), orderBy: order(options?.orderBy), support: support(options) };
    if (options?.by === undefined) OMITTED_BY.add(scope);
    return this.#scope(scope);
  }
  over(options?: { by?: unknown; support?: unknown }): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).over(options), "row", this.rt);
    return this.#scope({ kind: "over", by: keys(options?.by), support: support(options) });
  }

  // ---- helpers ---------------------------------------------------------------
  #derive(node: Node, rt: RType, grain: Grain = this.grain): Ex {
    checkBound(this);
    const made = new Ex(node, grain, rt, false);
    const dicts = exprDictionaries.get(this);
    if (dicts) exprDictionaries.set(made, dicts);
    return made;
  }

  #needBool(what: string): void {
    if (!isBool(this.rt)) fail("E-TYPE", `${what}() requires a boolean expression, not ${this.rt.text || this.rt.kind}.`);
  }

  /** An expression of the same grain, or a literal of this expression's type. */
  #operand(other: unknown): Ex {
    checkBound(this);
    if (this.rt === UNKNOWN) fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", { suggestion: "Declare its return type with .as(type)." });
    if (other instanceof Ex) {
      checkBound(other);
      if (other.grain !== this.grain) fail("E-COMBO", "Cannot mix an aggregate reduction with a row expression; attach a window scope (.over(), .cum(), or .roll()) to the reduction first.");
      return other;
    }
    if (other instanceof Placeholder) fail("E-PARAM", `Parameter ${JSON.stringify(other.name)} requires an explicit type outside comparisons: param(name, type).`);
    if (other === null || other === undefined) fail("E-TYPE", "NULL is tested with isNull(), never compared.");
    return new Ex(lit(other, this.rt), this.grain, nullable(this.rt, false), false);
  }

  #compare(op: BinOp, other: unknown): Ex {
    if (other instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: other.name, ...(other.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: node }), nullable(BOOL, this.rt.nullable));
    }
    const rhs = this.#operand(other);
    if (!comparable(this.rt, rhs.rt)) {
      // S27 names two pairs, and each has a fix of its own. Any other pair is the contracts' `Peer`, as it was.
      const fix = castOneSide(this.rt, rhs.rt);
      fail("E-TYPE", `${name(this.rt)} is not comparable with ${name(rhs.rt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
    }
    compared(this.node, this.rt);
    compared(rhs.node, rhs.rt);
    // A literal of another type beside a closed domain is still a value the domain must hold (S25).
    for (const [closed, { node }] of [[this, rhs], [rhs, this]] as const) if (closed.rt.kind === "enum" && node.kind === "lit" && node.value !== null && node.type !== closed.rt.text) canonical(node.value, closed.rt);
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), nullable(BOOL, this.rt.nullable || rhs.rt.nullable));
  }

  #ordered(op: BinOp, other: unknown): Ex {
    // An Enum has no order to compare by, on either side: beside a string the server would compare text with a column
    // and the Enum's numbers with a parameter (decision 0036). It still equals a string by its label.
    if (this.rt.kind === "enum" || (other instanceof Ex && other.rt.kind === "enum" && comparable(this.rt, other.rt))) {
      fail("E-TYPE", "Enum values are not ordered.", {
        suggestion: "Compare Enum values with eq(), ne(), or isIn(), or cast to String first.",
      });
    }
    // A UUID, IP, JSON, and Tuple have no order to compare by (contracts: types.json).
    if (/^(bool|array|map|json|tuple|opaque|uuid|ip)$/.test(this.rt.kind)) fail("E-TYPE", `${this.rt.text} values are not ordered; compare with eq(), ne(), or isIn().`);
    return this.#compare(op, other);
  }

  #logic(op: "AND" | "OR", other: unknown): Ex {
    this.#needBool(op.toLowerCase());
    if (!(other instanceof Ex) || !isBool(other.rt)) return fail("E-TYPE", `${op.toLowerCase()}() requires a boolean expression.`);
    if (other.grain !== this.grain) fail("E-COMBO", "Cannot mix an aggregate reduction with a row expression.");
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: other.node }), nullable(BOOL, this.rt.nullable || other.rt.nullable));
  }

  #arith(op: Arith, other: unknown): Ex {
    const rhs = this.#operand(other);
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), arithmeticType(op, this.rt, rhs.rt));
  }

  #reduce(kernel: Kernel, rt: RType, options: Options = {}, ...more: readonly Node[]): Ex {
    if (this.grain !== "row") fail("E-COMBO", `Cannot call ${kernel}() on an aggregate reduction (nested aggregations are not allowed).`);
    return this.#derive(freeze({ kind: "agg", kernel, args: freeze([this.node, ...more]), options: freeze(options), where: null, distinct: false }), rt, "agg");
  }

  /** A statistical kernel: numbers in, `Float64` out, NULL over no rows. */
  #stat(kernel: Kernel, options: Options, ...others: readonly unknown[]): Ex {
    const more = others.map((other) => row(other, `The second argument of ${kernel}`));
    return this.#reduce(kernel, numbers(kernel, this.rt, ...more.map((ex) => ex.rt)) ? nullable(FLOAT) : ANY, options, ...more.map((ex) => ex.node));
  }

  #float(op: "IS_NAN" | "NAN_TO_NULL", what: string): Node {
    if (this.rt.kind !== "float" && this.rt.kind !== "any") fail("E-TYPE", `${what} needs a float, not ${name(this.rt)}.`);
    return freeze({ kind: "unary", op, arg: this.node });
  }

  #scope(scope: Scope, rt: RType = this.rt): Ex {
    if (this.grain !== "agg") fail("E-COMBO", `${scope.kind}() can only be applied to an aggregate reduction.`);
    // A rank is a place among every row of a partition: under over, and alone, since a joint sample would rank fewer rows (S21).
    const rank = rankIn(this.node);
    if (rank && (scope.kind !== "over" || this.node.kind !== "agg")) fail("E-COMBO", `${rank}() is a ranking function and must be used directly inside over() (spec §5.3).`, { suggestion: `Call ${rank}({ orderBy }).over({ by }), then apply any arithmetic afterward.` });
    return this.#derive(freeze({ kind: "window", body: this.node, scope: freeze(scope) }), rt, "row");
  }

  /** `floordiv` and `mod`. Beside an integer dividend the divisor is a literal of its type or an expression of that type (S14, S23). */
  #division(op: "INT_DIV_OR_NULL" | "MOD_OR_NULL", what: string, other: unknown): Ex {
    const rhs = this.#operand(other);
    const known = numbers(what, this.rt, rhs.rt);
    if (known && this.rt.kind === "int" && rhs.rt.text !== this.rt.text) {
      fail("E-TYPE", `${what}() on ${name(this.rt)} requires a divisor of the same type (${name(this.rt)}), not ${name(rhs.rt)} (S14).`, { suggestion: "Convert one side with cast() or widen() first." });
    }
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), known ? nullable(this.rt) : ANY);
  }

  /** A built-in on this expression: the receiver first in `args`, then what was given (spec §5.1). */
  #builtin(name: Builtin, kind: "string" | "time" | "array" | "map", what: string, rt: RType, args: readonly Node[] = [], options: BuiltinOptions = {}): Ex {
    if (this.grain !== "row") fail("E-COMBO", `${name} applies to a row expression.`);
    if (this.rt.kind !== kind && this.rt.kind !== "any" && !(kind === "time" && this.rt.kind === "date")) fail("E-TYPE", `${name} needs ${what}, not ${this.rt.text || this.rt.kind}.`);
    return this.#derive(freeze({ kind: "builtin", name, args: freeze([this.node, ...args]), options: freeze(options) }), nullable(rt, rt.nullable || this.rt.nullable));
  }

  /**
   * The function a user handed `arr.map` or `arr.filter`, called once on a variable that stands for the element. The
   * variable is held by identity, and named where the lambda stands once a verb puts it into a plan (`closed`). What
   * the function returns may hold its own variable, those of the functions it is called inside, and what lambdas
   * inside it bind; any other is a variable used outside the function that binds it, `E-TYPE`.
   */
  #lambda(what: string, fn: unknown): { lambda: Node; body: Ex } {
    if (typeof fn !== "function") fail("E-TYPE", `${what}() expects a callback function (item) => ...`);
    if (this.rt.kind !== "array" && this.rt.kind !== "any") fail("E-TYPE", `${what}() requires an Array expression, not ${this.rt.text || this.rt.kind}.`);
    const v: Node = freeze({ kind: "var", name: variable(ACTIVE.length) });
    ACTIVE.push(v);
    try {
      const body = row((fn as (item: Ex) => unknown)(new Ex(v, "row", this.rt.item ?? ANY)), `What the function of ${what} returns`);
      for (const free of unbound(body.node)) if (!ACTIVE.includes(free)) fail("E-TYPE", `Callback for ${what}() references ${outside}.`, { suggestion: "Use the element parameter only inside the callback that defines it." });
      // A lambda maps the elements of one row; a reduction, a scope over one and a shift range over the rows of a frame
      // (S21), and nothing gives one inside the other a meaning. `row()` refuses an unscoped reduction with the same code.
      if (overRows(body.node)) {
        fail("E-COMBO", `Callback for ${what}() cannot contain a reduction, window scope, or shift (array callbacks operate within a single row; S21).`, {
          suggestion: "Assign the reduction, window, or shift to a column in an earlier .assign() step, then reference that column inside the callback.",
        });
      }
      const lambda: Node = freeze({ kind: "lambda", params: freeze([v.name]), body: body.node });
      BINDS.set(lambda, [v]);
      return { lambda, body };
    } finally {
      ACTIVE.pop();
    }
  }

  /** `plus` and `minus`. On a time, in a type fine enough to hold the length; on a `Date`, by whole days or calendar months. */
  #moved(name: "plus" | "minus", length: unknown): Ex {
    const by = duration(length);
    let rt = this.rt;
    if (rt.kind === "date") {
      if (by.kind === "fixed" && BigInt(by.ns) % DAY !== 0n) fail("E-TYPE", `${name}() on a Date requires whole days or a calendar duration, not ${by.ns} ns.`, { suggestion: "Cast the Date to a DateTime or DateTime64 first." });
    } else if (rt.kind === "time") {
      const zone = zoneOf(rt);
      if (by.kind === "calendar" && zone === undefined) fail("E-TYPE", `Calendar durations require a time zone, but ${rt.text} has none (S15).`);
      const digits = by.kind === "fixed" ? 9 - /0*$/.exec(by.ns.slice(-9).padStart(9, "0"))![0].length : 0;
      if (digits > (rt.precision ?? 0)) rt = nullable(t.DateTime64(digits, zone).rt, rt.nullable);
    }
    return this.#builtin(name, "time", "a date or a time", rt, [], { length: by });
  }

  /** Ascending sort key for `sortBy` and `orderBy` (§5.2, decision 0080). */
  asc(options?: unknown) {
    return makeSortSpec(this, "asc", options);
  }

  /** Descending sort key for `sortBy` and `orderBy` (§5.2, decision 0080). */
  desc(options?: unknown) {
    return makeSortSpec(this, "desc", options);
  }

  [INSPECT](): string {
    return formatExprSummary(this);
  }
}

/** True only for genuine `Ex` / `Raw` instances, never `{ __proto__: ex }` plain objects (#51). */
export function isEx(value: unknown): value is Ex {
  if (value === null || typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Ex.prototype || proto === Raw.prototype;
}

function makeSortSpec(by: unknown, dir: "asc" | "desc", options?: unknown) {
  const target = typeof by === "string" ? ident(by) : isDeferred(by) ? by : row(by, "A sort key");
  const opt = (options === undefined ? {} : given(options, dir, "nulls", "collate")) as { nulls?: unknown; collate?: unknown };
  const nulls = opt.nulls === undefined ? undefined : choice(opt.nulls, "NULL placement", ...NULLS);
  const collate = opt.collate === undefined ? undefined : collationName(opt.collate);
  if (collate !== undefined && target instanceof Ex && target.rt.kind !== "string" && target.rt.kind !== "any") {
    fail("E-TYPE", `collate (${JSON.stringify(collate)}) requires a String sort key, not ${target.rt.text || target.rt.kind} (S19).`);
  }
  return freeze({ by: target, dir, ...(nulls === undefined ? {} : { nulls }), ...(collate === undefined ? {} : { collate }) });
}

export const ascSpec = (by: unknown, options?: unknown) => makeSortSpec(by, "asc", options);
export const descSpec = (by: unknown, options?: unknown) => makeSortSpec(by, "desc", options);

export const isBool = (rt: RType): boolean => rt.kind === "bool" || rt.kind === "any";

/** The type of `min` and `max` of a value of `rt`: a number, a string, a date or a time, as the contracts give them (types.json). */
function rankedType(rt: RType, what: string): RType {
  if (!/^(int|float|decimal|string|date|time|any)$/.test(rt.kind)) fail("E-TYPE", `${what} needs a number, a string, a date or a time, not ${name(rt)}.`);
  return nullable(rt);
}

/**
 * A NaN that is an operand of a comparison or an entry of a list: false for every row, or true under `ne` (S27).
 * Only a float can be one: the text "NaN" beside a string or as an Enum's label is a value like any other.
 */
export function noNaN(value: unknown, rt: RType, what: string): void {
  if (rt.kind === "float" && value === "NaN") fail("E-TYPE", `${what} is NaN; comparisons with NaN are always false (or always true for ne) (S27).`, { suggestion: "Test NaN with isNaN()." });
}

/** A literal of type `rt` that a comparison or a list holds. */
const compared = (node: Node, rt: RType): Node => {
  if (node.kind === "lit") noNaN(node.value, rt, "A literal compared");
  return node;
};


/** A literal node of type `rt`, validated (S23, S25). */
export function lit(value: unknown, rt: RType): Node {
  // A type with no text, such as that of `ago()`, is not one a literal can be given.
  const node: Node = freeze({ kind: "lit", type: rt.text, value: canonical(value, rt.text ? rt : ANY) });
  nodeType.set(node, nullable(rt, false));
  return node;
}

/** The type of what a server function or a raw fragment gives, which only the server knows: opaque until `.as(type)` (§5.5, §6.2). */
export const UNKNOWN: RType = freeze({ kind: "opaque", nullable: true, text: "" });

/** Scalar kinds ClickHouse allows inside `Nullable(...)` (S8; decision 0136). */
export const SCALAR_LIT = /^(bool|int|float|decimal|string|enum|date|time|uuid|ip)$/;

/** Construct a typed `Nullable(T)` NULL literal expression from a runtime type (S8, decision 0136). */
export function nullLit(rt: RType, what = "lit"): Ex {
  if (!SCALAR_LIT.test(rt.kind) || !rt.text) {
    return fail("E-TYPE", `${what}(null, ${rt.text || rt.kind}) cannot construct a Nullable literal for non-scalar type ${rt.text || rt.kind} (S8).`, {
      suggestion: "ClickHouse only allows Nullable() over scalar types (not Array, Map, or Tuple).",
    });
  }
  const nrt = nullable(rt, true);
  const node: Node = freeze({ kind: "lit", type: `Nullable(${rt.text})`, value: null });
  nodeType.set(node, nrt);
  return new Ex(node, "row", nrt, false);
}

/** Whether an expression node is a constant parameter value allowed inside ClickHouse parametric aggregate params (decision 0136). */
export function isParamConst(node: { readonly kind: string; readonly op?: string; readonly arg?: unknown; readonly optional?: boolean; readonly many?: boolean }): boolean {
  if (node.kind === "lit") return true;
  if (node.kind === "param") return !node.optional && !node.many;
  if (node.kind === "unary" && node.op === "NEG" && node.arg && typeof node.arg === "object") {
    return isParamConst(node.arg as { readonly kind: string; readonly op?: string; readonly arg?: unknown });
  }
  return false;
}

/**
 * What `fn.*`, `aggFn.*` and `sql` take (contracts: `Interpolation`): an expression as it is, and a plain value as a literal of its
 * own type, so it travels as a parameter (L8). A parameter takes no type from a function, so it needs its own.
 */
export function interpolated(value: unknown, what: string): Ex {
  if (value instanceof Ex) return value;
  if (value instanceof Placeholder) return fail("E-PARAM", `Parameter ${JSON.stringify(value.name)} in ${what} requires an explicit type.`, { suggestion: "Write param(name, type)." });
  if (value === null) return fail("E-TYPE", `NULL in ${what} requires an explicit type (S23).`, { suggestion: "Write lit(null, type)." });
  const n = typeof value === "bigint" ? value : 0n;
  const type =
    typeof value === "number" ? (Number.isSafeInteger(value) ? t.Int64 : t.Float64)
    : typeof value === "bigint" ? (BigInt.asIntN(64, n) === n ? t.Int64 : BigInt.asUintN(64, n) === n ? t.UInt64 : t.Int256)
    : typeof value === "string" ? t.String
    : typeof value === "boolean" ? t.Bool
    : value instanceof Date ? t.DateTime64(3, "UTC")
    : undefined;
  if (!type) return fail("E-TYPE", `${what} expects expressions or plain JavaScript values, not ${typeof value}.`);
  return new Ex(lit(value, type.rt), "row", nullable(type.rt, false), false);
}

/** The grain of what holds these, given that a literal takes the grain beside it: one grain, or `E-COMBO`. */
function grainOf(parts: readonly Ex[], what: string): Grain {
  const grains = new Set(parts.filter((part) => part.node.kind !== "lit").map((part) => part.grain));
  if (grains.size > 1) fail("E-COMBO", `${what} mixes an aggregate reduction with a row expression; attach a window scope to the reduction first.`);
  return [...grains][0] ?? "row";
}

/**
 * `fn.<name>(...)`, or with `aggregate` `aggFn.<name>(...)` / `aggFn.<name>.with(...params)(...)`: a call of a server function
 * chdf does not list (§5.5, decision 0136). Its name is classified (§3.1 rule 8) here by its grammar, and at plan compile by
 * the server's list where the catalog has one. What it gives is opaque. An aggregate reduces row expressions.
 */
export function serverCall(name: string, values: readonly unknown[], aggregate: boolean, paramValues: readonly unknown[] = []): Ex {
  const what = `${aggregate ? "aggFn" : "fn"}.${name}`;
  const params = paramValues.map((value) => interpolated(value, `${what}.with()`));
  if (params.length > 0) {
    if (!aggregate) fail("E-TYPE", `Scalar function ${what} does not accept aggregate parameters.`);
    for (const p of params) {
      if (p.grain !== "row") fail("E-COMBO", `${what}.with() expects constant parameters, not an aggregate reduction.`);
      if (!isParamConst(p.node)) {
        fail("E-TYPE", `${what}.with() expects constant literal or typed parameter values, not ${p.node.kind}.`, {
          suggestion: "Pass plain numbers/strings/booleans, lit(value, type), or param(name, type).",
        });
      }
    }
  }
  const args = values.map((value) => interpolated(value, what));
  const grain = grainOf(args, what);
  if (aggregate && grain !== "row") fail("E-COMBO", `${what} expects row expressions as arguments, not an aggregate reduction.`);
  return new Ex(
    freeze({
      kind: aggregate ? "aggCall" : "call",
      fn: fnName(name),
      params: freeze(params.map((p) => p.node)),
      args: freeze(args.map((arg) => arg.node)),
    }),
    aggregate ? "agg" : grain,
    UNKNOWN,
    false,
  );
}

/** `sql\`...\``: a raw fragment, opaque (§5.5). Its text is the program's own and is written as it is; each interpolation is a node. */
export class Raw extends Ex {
  get raw(): true {
    return true;
  }
}
export function rawSql(strings: unknown, values: readonly unknown[]): Ex {
  const texts = strings as readonly unknown[];
  if (!Array.isArray(texts) || !Array.isArray((texts as unknown as { raw?: unknown }).raw) || texts.length !== values.length + 1 || texts.some((text) => typeof text !== "string" || illFormed(text))) {
    return fail("E-TYPE", "sql must be called as a tagged template literal (sql`...`).");
  }
  return rawFrom(texts.flatMap((text, i) => [text as string, ...(i < values.length ? [interpolated(values[i], "sql")] : [])]));
}
/** A raw fragment of its parts: text, and expressions where it interpolated them. Empty text is left out. */
export function rawFrom(written: readonly (string | Ex)[]): Ex {
  const parts = written.filter((part) => part !== "");
  if (!parts.length) fail("E-TYPE", "Raw SQL fragment cannot be empty.");
  const args = parts.filter((part): part is Ex => part instanceof Ex);
  return new Raw(freeze({ kind: "raw", parts: freeze(parts.map((part) => (part instanceof Ex ? part.node : part))) }), grainOf(args, "A sql fragment"), UNKNOWN, false);
}

/** A typed literal, for the cases S23 refuses to guess: `lit("1.5", t.Decimal(18, 4))`, or typed NULL: `lit(null, t.Int64)` (decision 0136). */
export function literal(value: unknown, type: unknown): Ex {
  const { rt } = typeSpec(type, "lit");
  if (value === null) return nullLit(rt, "lit");
  return new Ex(lit(value, rt), "row", nullable(rt, false));
}

/**
 * A relative time: "now" minus a length, sent as text in a slot typed `DateTime64(9, 'UTC')` (§11.3, decision 0068). Nanoseconds,
 * so that no length and no now given is rounded, and the server compares it with a time of any precision exactly.
 */
export const INSTANT: RType = t.DateTime64(9, "UTC").rt;

/** "Now" minus `back`: a node of the plan, bound when the query runs, so nothing here reads a clock (spec §11.3, L10). */
export function ago(back: unknown): Ex {
  return new Ex(freeze({ kind: "relativeTime", back: fixedDuration(back) }), "row", INSTANT, false);
}

/**
 * A relative time as a date: the first calendar date in `zone` that begins at or after now minus `back`, a `Date32`. `last` on a
 * `Date` compares a date with two of these, a date standing for the instant it begins at (decision 0069). `back` may be of no length.
 */
export function relativeDate(back: FixedDuration, zone: string): Ex {
  return new Ex(freeze({ kind: "relativeTime", back, date: tzName(zone) }), "row", t.Date32.rt, false);
}

/** Now: a relative time of no length, the upper bound `last` writes (decisions/0037). `ago()` refuses a length of zero, as every length a user writes. */
export const NOW = new Ex(freeze({ kind: "relativeTime", back: freeze({ kind: "fixed", ns: "0" }) }), "row", INSTANT, false);

/** The relative current instant ("now", zero offset). Stays relative in permalinks and sealed queries (§11.3, decision 0107). */
export const now = takes("now", 0, (): Ex => NOW);

/** Infer the default ClickHouse runtime type for a bare JS literal in `when()` (decision 0118). */
function whenLiteralType(value: unknown): RType | undefined {
  if (typeof value === "string") return t.String.rt;
  if (typeof value === "boolean") return t.Bool.rt;
  if (typeof value === "number") return t.Float64.rt;
  if (typeof value === "bigint") {
    return BigInt.asIntN(64, value) === value ? t.Int64.rt
      : BigInt.asUintN(64, value) === value ? t.UInt64.rt
      : t.Int256.rt;
  }
  if (value instanceof Date) return t.DateTime64(3, "UTC").rt;
  return undefined;
}

/** `if / else if / else` over row expressions or bare JavaScript literals of one type (decision 0118). With no `otherwise`, NULL where no branch holds. */
export function when(branches: unknown, otherwise?: unknown): Ex {
  const pairs = list(Array.isArray(branches) ? branches : null);
  for (const pair of pairs) {
    // A pair, and not a longer list whose rest would be dropped.
    if (Array.isArray(pair) && pair.length > 2) fail("E-TYPE", `Each when() branch must be a [condition, value] pair, got ${pair.length} elements.`);
  }
  if (pairs.length > 0 && (isDeferred(otherwise) || pairs.some((pair) => {
    const [condition, value] = list(pair);
    return isDeferred(condition) || isDeferred(value);
  }))) {
    const frozen = freeze(pairs.map((pair) => freeze([...list(pair)])));
    return defer((scope) => when(frozen.map(([condition, value]) => [resolveDeferred(condition, scope), resolveDeferred(value, scope)]), resolveDeferred(otherwise, scope)));
  }
  if (pairs.length === 0) return fail("E-TYPE", "when() requires at least one [condition, value] branch.");

  // Pass 1: validate conditions and find the common outcome type from any Expr outcome first,
  // falling back to homogeneous bare JavaScript literals (S23, decision 0118).
  const rawOutcomes: unknown[] = [];
  const condNodes: Node[] = [];
  let rt: RType | undefined;
  let nulls = otherwise === undefined || otherwise === null;

  for (const pair of pairs) {
    const [condition, value] = list(pair);
    const test = row(condition, "A condition of when");
    if (!isBool(test.rt)) fail("E-TYPE", `when() condition must be a boolean expression, not ${name(test.rt)}.`);
    condNodes.push(test.node);
    rawOutcomes.push(value);
    if (value instanceof Ex) {
      const checked = row(value, "A branch of when");
      rt ??= checked.rt;
    }
  }
  if (otherwise instanceof Ex) {
    const checked = row(otherwise, "The otherwise of when");
    rt ??= checked.rt;
  }

  // No Expr outcome: infer common type from homogeneous bare JavaScript literals.
  if (!rt) {
    const allLiterals = otherwise !== undefined && otherwise !== null ? [...rawOutcomes, otherwise] : rawOutcomes;
    let inferred: RType | undefined;
    for (const value of allLiterals) {
      if (value === null || value === undefined) {
        return fail("E-TYPE", "A branch of when cannot be null or undefined.", {
          suggestion: "Omit otherwise or pass null as otherwise for NULL outcomes, or wrap with lit(value, type).",
        });
      }
      const lt = whenLiteralType(value);
      if (!lt) return fail("E-TYPE", `A branch of when must be an expression or plain JavaScript value, not ${typeof value}.`);
      if (!inferred) {
        inferred = lt;
      } else if (inferred.kind === "int" && lt.kind === "int") {
        // Widen bigint width if branches span Int64/UInt64/Int256.
        if (inferred.text !== lt.text) inferred = inferred.text === "Int256" || lt.text === "Int256" ? t.Int256.rt : t.Int256.rt;
      } else if (inferred.text !== lt.text) {
        return fail("E-TYPE", `All when() branches must have the same type: expected ${name(inferred)}, got ${name(lt)}.`, {
          suggestion: "Use values of one type across all branches, or pass explicit lit(value, type).",
        });
      }
    }
    rt = inferred;
  }
  if (!rt) return fail("E-TYPE", "when() requires at least one [condition, value] branch.");

  const baseRt = nullable(rt, false);
  const coerce = (value: unknown, what: string): Ex => {
    if (value instanceof Ex) {
      const checked = row(value, what);
      if (checked.rt.text !== baseRt.text) fail("E-TYPE", `All when() branches must have the same type: expected ${name(baseRt)}, got ${name(checked.rt)}.`);
      nulls ||= checked.rt.nullable;
      return checked;
    }
    if (value === null || value === undefined) {
      return fail("E-TYPE", `${what} cannot be null or undefined.`, {
        suggestion: "Omit otherwise or pass null as otherwise for NULL outcomes.",
      });
    }
    if (!whenLiteralType(value)) return fail("E-TYPE", `${what} must be an expression or plain JavaScript value, not ${typeof value}.`);
    return new Ex(lit(value, baseRt), "row", baseRt, false);
  };

  const made = condNodes.map((testNode, i) => freeze([testNode, coerce(rawOutcomes[i], "A branch of when").node] as const));
  const last = otherwise === undefined || otherwise === null ? null : coerce(otherwise, "The otherwise of when").node;
  return new Ex(freeze({ kind: "case", branches: freeze(made), otherwise: last }), "row", nullable(baseRt, nulls), false);
}

const SCALAR_DICT_ATTR = /^(int|float|decimal|bool|string|enum|date|time|uuid|ip|any)$/;

/** Validate one key expression against a dictionary's declared key type (O-20, decision 0111). */
function checkDictKey(keyEx: Ex, spec: { readonly name: string; readonly typeText: string; readonly rt: RType }, fullName: string): void {
  const got = keyEx.rt;
  const exp = spec.rt;
  if (got.kind === "any" || exp.kind === "opaque") return;
  if (got.text === exp.text) return;
  // FLAT / HASHED dictionaries declare UInt64 keys and accept narrower unsigned ints; same-sign widening is lossless.
  if (got.kind === "int" && exp.kind === "int" && got.signed === exp.signed && (got.bits ?? 0) <= (exp.bits ?? 0)) return;
  // A plain JS integer literal created outside a catalog (Int64) is valid for any integer key whose range contains it.
  if (keyEx.node.kind === "lit" && keyEx.node.value !== null && got.kind === "int" && exp.kind === "int") {
    canonical(BigInt(keyEx.node.value as string), exp, `Dictionary ${JSON.stringify(fullName)} key ${JSON.stringify(spec.name)}`);
    return;
  }
  // Enum codes can look up String-keyed label dictionaries by their label text.
  if (got.kind === "enum" && exp.kind === "string") return;
  fail("E-TYPE", `Dictionary ${JSON.stringify(fullName)} key ${JSON.stringify(spec.name)} expects ${spec.typeText}, got ${got.text || got.kind}.`);
}

/** Validate a `dictGet` default expression against the dictionary attribute's declared type. */
function checkDictDefault(defEx: Ex, attr: { readonly name: string; readonly typeText: string; readonly rt: RType }, fullName: string): void {
  if (defEx.rt.nullable && !attr.rt.nullable) {
    fail("E-TYPE", `dictGet() default for non-nullable attribute ${JSON.stringify(attr.name)} (${attr.typeText}) on ${JSON.stringify(fullName)} cannot be Nullable.`, {
      suggestion: "Use { orNull: true } followed by .fillNull(default) instead.",
    });
  }
  if (defEx.rt.kind !== "any" && attr.rt.kind !== "opaque" && defEx.rt.text !== attr.rt.text) {
    // Allow a plain integer literal whose value fits the attribute's integer type.
    if (defEx.node.kind === "lit" && defEx.node.value !== null && defEx.rt.kind === "int" && attr.rt.kind === "int") {
      canonical(BigInt(defEx.node.value as string), attr.rt, `dictGet() default for ${JSON.stringify(attr.name)}`);
      return;
    }
    fail("E-TYPE", `dictGet() default for attribute ${JSON.stringify(attr.name)} must be ${attr.typeText}, got ${defEx.rt.text || defEx.rt.kind}.`);
  }
}

/** Validate and type a `dictGet` lookup against catalog dictionaries (shared by builder and Pass 1, O-20). */
export function checkDictLookup(
  dictionary: string,
  attribute: string,
  keys: readonly Ex[],
  defaultEx: Ex | undefined,
  orNull: boolean,
  lists: Iterable<readonly ResolvedDictionary[]>,
): { readonly ex: Ex; readonly fullName: string; readonly attrRt: RType; readonly keyRts: readonly RType[] } {
  const dict = resolveDictionary(dictionary, lists);
  const attr = dict.attributes.get(attribute);
  if (!attr) {
    const names = [...dict.attributes.keys()];
    const near = nearest(attribute, names);
    return fail("E-NAME", `Dictionary ${JSON.stringify(dict.fullName)} has no attribute ${JSON.stringify(attribute)}.`, {
      suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : `Available attributes: ${names.join(", ")}.`,
    });
  }
  if (keys.length !== dict.keys.length) {
    fail("E-TYPE", `Dictionary ${JSON.stringify(dict.fullName)} expects ${dict.keys.length} key(s) (${dict.keys.map((k) => k.name).join(", ")}), got ${keys.length}.`);
  }
  let anyKeyNull = false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    checkDictKey(k, dict.keys[i]!, dict.fullName);
    if (k.rt.nullable) anyKeyNull = true;
  }
  if (defaultEx) checkDictDefault(defaultEx, attr, dict.fullName);
  if ((orNull || anyKeyNull) && !SCALAR_DICT_ATTR.test(attr.rt.kind)) {
    fail("E-TYPE", `Dictionary ${JSON.stringify(dict.fullName)} attribute ${JSON.stringify(attribute)} (${attr.typeText}) cannot be Nullable.`);
  }
  const grain = grainOf([...keys, ...(defaultEx ? [defaultEx] : [])], "dictGet()");
  const outRt = nullable(attr.rt, Boolean(attr.rt.nullable || orNull || anyKeyNull));
  const node: Node = freeze({
    kind: "dictGet",
    dictionary,
    attribute,
    keys: freeze(keys.map((k) => k.node)),
    ...(orNull ? { orNull: true as const } : {}),
    ...(defaultEx ? { default: defaultEx.node } : {}),
  });
  return { ex: new Ex(node, grain, outRt, false), fullName: dict.fullName, attrRt: attr.rt, keyRts: freeze(dict.keys.map((k) => k.rt)) };
}

/**
 * Typed ClickHouse dictionary lookup (O-20, decision 0111). Safe in `loadPlan` safe mode (L11),
 * non-opaque to roles and causality, and validated offline against `CatalogSnapshot.dictionaries`.
 */
export function dictGetImpl(dictionary: unknown, attribute: unknown, key: unknown, options?: { readonly orNull?: unknown; readonly default?: unknown }): Ex {
  const dictRef = dictName(dictionary);
  const attrName = ident(attribute);
  if (attrName.startsWith("_chdf_")) fail("E-NAME", `Dictionary attribute ${JSON.stringify(attrName)} cannot start with "_chdf_".`);
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
    fail("E-TYPE", "dictGet() options must be an object with { orNull } or { default }.");
  }
  if (options?.orNull !== undefined && typeof options.orNull !== "boolean") {
    fail("E-TYPE", "dictGet({ orNull }) must be a boolean.");
  }
  const orNull = options?.orNull === true;
  const hasDefault = options !== undefined && Object.hasOwn(options, "default") && options.default !== undefined;
  if (orNull && hasDefault) fail("E-TYPE", "dictGet() cannot take both orNull and default.");
  if (hasDefault && options.default === null) fail("E-TYPE", "dictGet() default cannot be null; use { orNull: true } instead.");

  const rawKeys: readonly unknown[] = Array.isArray(key) ? key : [key];
  if (!rawKeys.length) fail("E-TYPE", "dictGet() requires at least one key.");

  if (rawKeys.some(isDeferred) || (hasDefault && isDeferred(options!.default))) {
    const frozenKeys = freeze([...rawKeys]);
    const rawDef = hasDefault ? options!.default : undefined;
    return defer((scope) => {
      const resolvedKeys = frozenKeys.map((k) => resolveDeferred(k, scope));
      const resolvedOpts = hasDefault ? { default: resolveDeferred(rawDef, scope) } : orNull ? { orNull: true } : undefined;
      return dictGetImpl(dictRef, attrName, Array.isArray(key) ? resolvedKeys : resolvedKeys[0], resolvedOpts);
    });
  }

  const coerce = (raw: unknown, target?: RType): Ex => {
    if (raw instanceof Ex) {
      checkBound(raw);
      return raw;
    }
    if (raw instanceof Placeholder) {
      return new Ex(freeze({ kind: "param", name: raw.name, ...(raw.required ? {} : { optional: true }) }), "row", target ?? ANY, false);
    }
    if (target && target.kind !== "any" && target.kind !== "opaque") {
      return new Ex(lit(raw, target), "row", nullable(target, false), false);
    }
    return interpolated(raw, "dictGet()");
  };

  const buildWithDicts = (dicts: readonly ResolvedDictionary[]): Ex => {
    const dict = resolveDictionary(dictRef, [dicts]);
    const attr = dict.attributes.get(attrName);
    if (!attr) {
      const names = [...dict.attributes.keys()];
      const near = nearest(attrName, names);
      return fail("E-NAME", `Dictionary ${JSON.stringify(dict.fullName)} has no attribute ${JSON.stringify(attrName)}.`, {
        suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : `Available attributes: ${names.join(", ")}.`,
      });
    }
    if (rawKeys.length !== dict.keys.length) {
      fail("E-TYPE", `Dictionary ${JSON.stringify(dict.fullName)} expects ${dict.keys.length} key(s) (${dict.keys.map((k) => k.name).join(", ")}), got ${rawKeys.length}.`);
    }
    const keyExs = rawKeys.map((k, i) => coerce(k, dict.keys[i]!.rt));
    const defEx = hasDefault ? coerce(options!.default, attr.rt) : undefined;
    const { ex } = checkDictLookup(dictRef, attrName, keyExs, defEx, orNull, [dicts]);
    exprDictionaries.set(ex, dicts);
    return ex;
  };

  let eagerDicts: readonly ResolvedDictionary[] | undefined;
  for (const k of rawKeys) {
    if (k instanceof Ex) {
      const d = exprDictionaries.get(k);
      if (d) { eagerDicts = d; break; }
    }
  }
  if (!eagerDicts && hasDefault && options!.default instanceof Ex) eagerDicts = exprDictionaries.get(options!.default);
  if (eagerDicts) return buildWithDicts(eagerDicts);

  // No catalog dictionaries seen on the arguments yet (e.g. literal key or tableRef): build real node and resolve on frame attach.
  const keyExs = rawKeys.map((k) => coerce(k));
  const defEx = hasDefault ? coerce(options!.default) : undefined;
  const grain = grainOf([...keyExs, ...(defEx ? [defEx] : [])], "dictGet()");
  const fallbackNode: Node = freeze({
    kind: "dictGet",
    dictionary: dictRef,
    attribute: attrName,
    keys: freeze(keyExs.map((k) => k.node)),
    ...(orNull ? { orNull: true as const } : {}),
    ...(defEx ? { default: defEx.node } : {}),
  });
  const made = new Ex(fallbackNode, grain, ANY, false);
  return attachDeferred(made, (scope) => {
    const sd = scope && typeof scope === "object" ? scopeDictionaries.get(scope) : undefined;
    return sd ? buildWithDicts(sd) : made;
  });
}

const named = (kind: "unique" | "notNull", field: "keys" | "columns") => (...columns: readonly unknown[]) =>
  columns.length ? freeze({ law: freeze({ kind, [field]: freeze(columns.map(ident)) }) }) : fail("E-TYPE", `law.${kind} needs at least one column.`);

/** Laws as a user writes them (spec §8.3). `frame.expect` checks their columns against its schema. */
export const law = freeze({
  unique: named("unique", "keys"),
  notNull: named("notNull", "columns"),
  /** At the granularity of time unless `"sequence"` is asked for, which is the stricter of the two (spec §8.2; decision 0099). */
  causal: takes("law.causal", "1 granularity allowLookahead", (options?: { granularity?: unknown; allowLookahead?: unknown }) => {
    const granularity = choice(options?.granularity ?? "time", "granularity", ...GRANULARITIES);
    let allowLookahead: readonly string[] | undefined;
    if (options?.allowLookahead !== undefined) {
      if (!Array.isArray(options.allowLookahead)) fail("E-TYPE", "law.causal allowLookahead must be an array of column names.");
      const cols = options.allowLookahead.map(ident);
      const seen = new Set<string>();
      for (const col of cols) {
        if (seen.has(col)) fail("E-DUPCOL", `law.causal allowLookahead specifies duplicate column ${JSON.stringify(col)}.`);
        seen.add(col);
      }
      if (cols.length) allowLookahead = freeze([...cols].sort());
    }
    return freeze({ law: freeze({ kind: "causal", granularity, ...(allowLookahead ? { allowLookahead } : {}) }) });
  }),
});

/** The number of rows, as a reduction (S3). */
export function count(): Ex {
  return new Ex(freeze({ kind: "agg", kernel: "count", args: freeze([]), options: freeze({}), where: null, distinct: false }), "agg", UINT64, false);
}

/**
 * `rowNumber`, `rank` and `denseRank` (decision 0073): with no order given, the verb writes the frame's event time and tie-break into
 * the plan (`withOrder`, spec §8.5), as for first.
 */
export function ranking(kernel: "rowNumber" | "rank" | "denseRank", options?: unknown): Ex {
  const spec = (options === undefined ? {} : given(options, kernel, "orderBy")) as { orderBy?: unknown };
  // Written as a sort writes its keys, each in its own direction: no key need be turned over, as one of first's is (#210).
  const keys = spec.orderBy === undefined ? [] : order(spec.orderBy);
  return new Ex(freeze({ kind: "agg", kernel, args: freeze([]), options: freeze(keys.length ? { orderBy: keys } : {}), where: null, distinct: false }), "agg", UINT64, false);
}

/** The first rank in an expression, or nothing. A loop, so depth costs no stack (L13). */
export function rankIn(root: Node): string | undefined {
  const todo: unknown[] = [root];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const node = value as { kind?: string; kernel?: string };
    if (node.kind === "agg" && RANKED.test(node.kernel!)) return node.kernel;
    todo.push(...Object.values(value));
  }
  return undefined;
}

export function checkParamName(name: unknown): string {
  const checked = paramName(name);
  if (checked.startsWith("_chdf_")) fail("E-NAME", `Parameter names starting with _chdf_ are reserved (§10): ${checked}.`);
  return checked;
}

function makeParam(required: boolean) {
  return (name: string, type?: unknown): Placeholder | Ex => {
    checkParamName(name);
    if (type === undefined) return new Placeholder(name, required);
    const { rt } = typeSpec(type, "param");
    const node: Node = freeze({ kind: "param", name, type: rt.text, ...(required ? {} : { optional: true }) });
    nodeType.set(node, rt);
    return new Ex(node, "row", rt, false);
  };
}

/**
 * `str.startsWith`, `str.contains`, `str.endsWith`, or `str.like` with an expression for its needle (spec §4.4, §5.1, decision 0110):
 * a literal, a parameter of `String`, or the lower case of either.
 */
export function stringTest(name: "str.startsWith" | "str.contains" | "str.endsWith" | "str.like", hay: Ex, needle: Ex): Ex {
  if (hay.grain !== "row") fail("E-COMBO", `${name} applies to a row expression.`);
  if (hay.rt.kind !== "string" && hay.rt.kind !== "any") fail("E-TYPE", `${name} needs a string, not ${hay.rt.text || hay.rt.kind}.`);
  if (needle.rt.kind !== "string") fail("E-TYPE", `Search argument for ${name}() must be a String, not ${needle.rt.text || needle.rt.kind}.`);
  return new Ex(freeze({ kind: "builtin", name, args: freeze([hay.node, needle.node]), options: freeze({}) }), "row", nullable(BOOL, hay.rt.nullable), false);
}

/** A placeholder bound later with `frame.bind` (S25, S26). */
export const param = Object.assign(takes("param", 2, makeParam(true)), { optional: takes("param.optional", 2, makeParam(false)) });

// What each method takes, as the contracts give it (`Shape`): `1` is one argument, `"2 by orderBy"` two, the last a
// record of options with those keys. A member whose contract has a rest parameter is not here. The built-ins take
// theirs where they are made (`str`, `bytes`, `dt`, `arr`).
strict(Ex.prototype, {
  eq: 1, ne: 1, lt: 1, le: 1, gt: 1, ge: 1, between: 2, inRange: 2, isIn: 1, isNull: 0, notNull: 0, fillNull: 1, cast: 1, as: 1,
  asc: "1 nulls collate", desc: "1 nulls collate",
  and: 1, or: 1, not: 0, add: 1, sub: 1, mul: 1, div: 1, pow: 1, floordiv: 1, mod: 1, neg: 0, abs: 0, widen: 0, round: 1,
  ln: 0, exp: 0, sqrt: 0, erf: 0, erfc: 0, isNaN: 0, nanToNull: 0,
  at: 1, keys: 0, jsonPath: 2, tupleAt: 1, plus: 1, minus: 1,
  count: 0, nunique: "1 approx", sum: 1, sumOrNull: 0, first: "1 orderBy", last: "1 orderBy", shift: "2 by orderBy", diff: "2 by orderBy",
  pctChange: "2 by orderBy", mean: 0, min: 0, max: 0, quantile: "2 approx", median: "1 approx", std: "1 ddof", var: "1 ddof", cov: "2 ddof", corr: 1,
  wavg: 1, ewm: "1 halflife orderBy", where: 1, distinct: 0,
  roll: "1 window on closed rows orderBy by minPeriods support", cum: "1 by orderBy support", over: "1 by support",
});
Object.freeze(Ex.prototype);
