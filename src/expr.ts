// Expressions and reductions. An `Ex` is a frozen plan node with the grain it
// lives at ("row" or "agg") and what is known of its type. Its public type is
// `Expr` / `Agg` in spec/contracts.ts; this is the part of it that is built.

import type { Duration, FixedDuration, WindowFunnelMode } from "../spec/contracts.ts";
import { BUILTINS, LAMBDAS, commonBuiltInType, resolveDtParseTargetRt } from "./builtins.ts";
import { collationName, dictName, exprDictionaries, fnName, ident, illFormed, jsonPathName, paramName, resolveDictionary, scopeDictionaries, type ResolvedDictionary } from "./classify.ts";
import { civilDate, formatDecimal, instantISO, isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { fail, nearest, notYet } from "./errors.ts";
import { DENO_INSPECT, INSPECT, JUPYTER_DISPLAY, formatExprSummary, jupyterBundle } from "./format.ts";
import type { PlanNode } from "./plan.ts";
import { frameData, localFrameData, registerLocalSubquery, registerSubqueryFrame } from "./semantics.ts";
import { atMost, given, isPlainObject, strict, takes } from "./takes.ts";
import { ANY, BOOL, DATE_DIFF_UNITS, DAY, FLOAT, SCALAR_LIT, TIME_DIFF_UNITS, UINT64, UNIX_TIMESTAMP_UNITS, absoluteType, arithmeticType, arrayOf, bucketRt, castOneSide, comparable, fullKeyType, isBool, isCalendarDiffUnit, isNumeric, magnitude, negatedType, nullable, numbers, powerType, quotientType, sumType, t, tupleHasNullable, tzName, unionColType, zoneOf, widenedType, type RType, type TimeDiffUnit, type TypeSpecImpl, type UnixTimestampUnit } from "./types.ts";
import { ZERO_FIXED_DURATION, canonical, duration, fixedDuration, nonNegativeFixedDuration, type Canonical } from "./value.ts";

export type Grain = "row" | "agg";
/** ClickHouse anyOrNull/argMaxOrNull/argMinOrNull keep Array and Map non-nullable; Tuple, JSON, and scalars become Nullable. */
const aggRt = (rt: RType): RType => (rt.kind === "array" || rt.kind === "map" ? rt : nullable(rt));

// ---- What the builder writes and the loader reads ------------------------------
//
// One table each for the operators and the kernels: `Ex` below is typed by them and
// `loadPlan` (load.ts) reads a plan against them, so an operator cannot be built
// and not load, or load and not be buildable. test/builders.test.ts holds both
// directions for the node kinds as well.

export const UNARY = ["NOT", "IS_NULL", "NEG", "ABS", "IS_NAN", "NAN_TO_NULL", "IS_FINITE", "IS_INFINITE", "FINITE_OR_NULL"] as const;
export const BINARY = ["ADD", "SUB", "MUL", "DIV", "INT_DIV_OR_NULL", "MOD_OR_NULL", "POW", "EQ", "EQ_NULL_SAFE", "NEQ", "LT", "LTE", "GT", "GTE", "AND", "OR"] as const;
/** How a decimal quotient is rounded at its scale (contracts: `DecimalRounding`). The builders write the first. */
export const ROUNDINGS = ["half_away_from_zero", "truncate"] as const;
/** ClickHouse `windowFunnel` non-default modes (decision 0193). */
export const WINDOW_FUNNEL_MODES = ["strict_deduplication", "strict_order", "strict_increase", "strict_once"] as const;
/** Each kernel: how many arguments it takes, then the options it may carry. `!` marks an option it always carries. */
export const KERNELS = {
  count: "1", sum: "1 minCount", mean: "1", min: "1", max: "1", nunique: "1 approx", quantile: "1 p! approx",
  std: "1 ddof!", var: "1 ddof!", cov: "2 ddof!", corr: "2", wavg: "2", first: "1 orderBy", last: "1 orderBy", argMax: "1+ orderBy", argMin: "1+ orderBy", ewm: "1 halflife! orderBy",
  rowNumber: "0 orderBy", rank: "0 orderBy", denseRank: "0 orderBy",
  ntile: "0 n! orderBy", percentRank: "0 orderBy", cumeDist: "0 orderBy", nthValue: "1 n! orderBy",
  groupArray: "1", groupUniqArray: "1", stringAgg: "1 sep!", any: "1", anyLast: "1",
  quantiles: "1 ps! approx", topK: "1 n! loadFactor", windowFunnel: "2+ window! mode",
} as const;

export {
  BUILTINS,
  LAMBDAS,
  type BuiltinShape,
} from "./builtins.ts";
export {
  DATE_DIFF_UNITS,
  TIME_DIFF_UNITS,
  UNIX_TIMESTAMP_UNITS,
  type TimeDiffUnit,
  type UnixTimestampUnit,
} from "./types.ts";

/** The literal a built-in holds as its argument `index` (from 1), of the type its shape fixes, or of `element`'s for `lit`. */
export function argument(name: keyof typeof BUILTINS, index: number, value: unknown, element: RType = ANY): Node {
  if (value instanceof Ex) return fail("E-TYPE", `${name} requires a literal JavaScript value here, not an expression.`, { suggestion: "Pass a plain JavaScript value; it is stored as a literal in the plan (spec §5.1)." });
  const token = BUILTINS[name].args[index - 1]!.replace("?", "");
  return lit(value, token === "lit" ? element : t[token as "Int64" | "String"].rt);
}
/** The name of the variable a lambda binds at `level`: how many lambda variables are already in scope there (spec §3.1 rule 5). */
export const variable = (level: number): string => `v${level}`;

// The closed sets of words a plan may hold. A builder chooses from one, and `loadPlan` reads against the same one.
export const DIRS = ["asc", "desc"] as const;
export const NULLS = ["first", "last"] as const;
export const SUPPORTS = ["joint", "perLeaf"] as const;
export const GRANULARITIES = ["time", "sequence"] as const;
/** The kinds of join accepted by `Frame.join`. The first is the default. */
export const JOINS = ["inner", "left", "full", "semi", "anti"] as const;
/** The kinds of join permitted in plan IR (including `"cross"` from `crossJoin`, decision 0189). */
export const IR_JOINS = ["inner", "left", "full", "semi", "anti", "cross"] as const;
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
  readonly format?: string;
  readonly index?: number;
  readonly field?: string;
  readonly dir?: "asc" | "desc";
}

export interface Options {
  readonly approx?: true;
  readonly ddof?: 0 | 1;
  readonly p?: string;
  readonly ps?: readonly string[];
  readonly minCount?: number;
  readonly n?: number;
  readonly loadFactor?: number;
  readonly sep?: string;
  readonly window?: FixedDuration | number;
  readonly mode?: WindowFunnelMode;
  readonly halflife?: FixedDuration | { readonly rows: number };
  readonly orderBy?: readonly SortKey[];
}

/** `roll`, `cum` and `over`. */
export type Scope =
  | {
      readonly kind: "roll";
      readonly by: readonly Node[];
      readonly frame:
        | { readonly kind: "time"; readonly on: Node; readonly length: FixedDuration; readonly following?: FixedDuration; readonly closed: "right" | "both" }
        | { readonly kind: "rows"; readonly orderBy: readonly SortKey[]; readonly n: number; readonly following?: number };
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
  | { readonly kind: "raw"; readonly parts: readonly (string | Node)[] }
  /** An uncorrelated scalar subquery proved to return at most one row (§5.1). */
  | { readonly kind: "subquery"; readonly plan: PlanNode }
  /** An uncorrelated single-column semi-subquery membership test (`col.isIn(frame)`, §5.1, decision 0177). */
  | { readonly kind: "inSubquery"; readonly arg: Node; readonly plan: PlanNode };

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
  if (!bind) return value;
  const resolved = bind(scope);
  return (resolved === value ? new Ex(value.node, value.grain, value.rt, false) : resolved) as unknown as T;
}

const mergedGrain = (self: Ex, ...others: readonly unknown[]): Grain =>
  self.grain === "agg" || others.some((o) => o instanceof Ex && o.grain === "agg") ? "agg" : "row";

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
 * One sort key as a plan holds it. NULL placement is always explicit, last by default in both directions (S2);
 * `latestBy()` passes `defaultNulls = "first"` so non-NULL values win over NULL (decision 0225).
 * `collate` is validated against `[A-Za-z][A-Za-z0-9_]*` (S19, L8) and restricted to String keys.
 */
export function sortKey(key: unknown, resolve: (by: unknown) => Node = ref, defaultNulls: "first" | "last" = "last"): SortKey {
  const spec: { by?: unknown; dir?: unknown; nulls?: unknown; collate?: unknown } = key !== null && typeof key === "object" && !(key instanceof Ex) ? given(key, "A sort key", "by", "dir", "nulls", "collate") : { by: key };
  const collate = spec.collate === undefined ? undefined : collationName(spec.collate);
  if (collate !== undefined && spec.by instanceof Ex && spec.by.rt.kind !== "string" && spec.by.rt.kind !== "any") {
    fail("E-TYPE", `collate (${JSON.stringify(collate)}) requires a String sort key, not ${spec.by.rt.text || spec.by.rt.kind} (S19).`);
  }
  return freeze({ expr: resolve(spec.by), dir: choice(spec.dir ?? "asc", "A sort direction", ...DIRS), nulls: choice(spec.nulls ?? defaultNulls, "NULL placement", ...NULLS), ...(collate === undefined ? {} : { collate }) });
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
    if (key.dir === keys[0]!.dir || !(by instanceof Ex) || by.rt.kind === "any" || TURNS.test(by.rt.kind) || by.rt.text === "IPv4") return;
    notYet(`Compiling ${kernel}() with mixed sort directions (column of type ${by.rt.text || "unknown"} opposes the first key's direction)`, "Use the same sort direction for that key as the first key, or reverse all keys (first in ascending order equals last in descending order).");
  });
  return keys.length ? { orderBy: keys } : {};
};
/** The types of a key that can go against the first key of an order: those whose values a function turns over exactly (#210). */
const TURNS = /^(int|float|decimal|bool|date|time|enum)$/;
/** The kernels whose answer depends on the order of rows (S1). */
export const ORDERED = /^(first|last|ewm)$/;
/** The ranks: a row's place in the order of its partition, kernels only under `over` (decision 0065, decision 0073). */
export const RANKED = /^(rowNumber|rank|denseRank|ntile|percentRank|cumeDist|nthValue)$/;

/** Attach `orderBy` to an ordered or ranking aggregate kernel (used by in-formula `.over(orderBy: ...)`). */
export function withKernelOrder(target: Ex, orderBy: unknown): Ex {
  if (isDeferred(target)) return defer((scope) => withKernelOrder(resolveDeferred(target, scope), orderBy), target.grain, target.rt);
  checkBound(target);
  if (target.node.kind !== "agg" || (!ORDERED.test(target.node.kernel) && !RANKED.test(target.node.kernel))) {
    fail(
      "E-TYPE",
      ".over() only accepts orderBy on ordered/ranking kernels (rowNumber, rank, denseRank, ntile, percentRank, cumeDist, nthValue, first, last, ewm); use .cum() for running aggregates.",
      { suggestion: "Use .cum(by: ..., orderBy: ...) for a cumulative window, or omit orderBy on whole-partition .over()." },
    );
  }
  if (target.node.options.orderBy !== undefined) {
    fail("E-TYPE", `orderBy was specified on both ${target.node.kernel}() and .over(); specify it in one place.`);
  }
  const ord = ordered({ orderBy }, target.node.kernel);
  if (!ord.orderBy) return target;
  if (target.node.kernel === "ewm" && target.node.options.halflife && !("rows" in target.node.options.halflife)) {
    const key = list(orderBy)[0];
    const by = key instanceof Ex ? key : key !== null && typeof key === "object" && (key as { by?: unknown }).by instanceof Ex ? (key as { by: Ex }).by : undefined;
    if (by && by.rt.kind !== "time" && by.rt.kind !== "date" && by.rt.kind !== "any") {
      fail("E-TYPE", `ewm() with a time-based halflife requires the first orderBy key to be a timestamp, not ${name(by.rt)}.`, {
        suggestion: "Order by a timestamp column first, or specify a row-based halflife: { rows: n }.",
      });
    }
  }
  const node: Node = freeze({ ...target.node, options: freeze({ ...target.node.options, orderBy: ord.orderBy }) });
  const made = new Ex(node, target.grain, target.rt, false);
  const dicts = exprDictionaries.get(target);
  if (dicts) exprDictionaries.set(made, dicts);
  return made;
}

/** Shift nodes and ordered window scopes (`cum`, `roll`) built with `by` omitted so the projection verb can fill `entityKeys` without overwriting explicit `by: []` (§8.5, decision 0090). */
const OMITTED_BY = new WeakSet<object>();
/** Time-roll frames and windowFunnel calls built with `on` omitted so the verb can fill `eventTime` before storing into a plan (§8.5, decision 0087, 0193). */
const OMITTED_ON = new WeakSet<object>();

/** Copy omitted-`on` tracking when cloning an aggregate node (e.g. `.where()` or `pivot()`). */
export function preserveOmittedOn(from: object, to: object): void {
  if (OMITTED_ON.has(from)) OMITTED_ON.add(to);
}

/**
 * `root` with every `first`, `last`, `ewm`, `cum`, `roll` over rows, rank and `shift` that has no order given the order `keys`
 * (`shift`, `cum`, and `roll` with `by` omitted given `defaultBy`, and `roll` over time with `on` omitted given `eventTime`): what a verb writes
 * into the plan when it is called, so the plan says which columns it used (spec §8.5, decisions 0058, 0086, 0087 and 0090). A reduction
 * holds no reduction, so the walk stops at each one; it does not enter a lambda, which holds row expressions. A node is made again
 * only where something below it changed. A loop over an explicit stack (L13).
 */
export function withOrder(root: Node, keys: readonly SortKey[], defaultBy: readonly Node[] = [], eventTime?: Node, resolveRoles = true, eventTimeDrop?: string): Node {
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
    if (node.kind === "lambda" || node.kind === "subquery") return set(value);
    if (node.kind === "inSubquery") {
      const sub = value as Extract<Node, { kind: "inSubquery" }>;
      return enter(sub.arg, (nextArg) => set(nextArg === sub.arg ? sub : freeze({ ...sub, arg: nextArg as Node })));
    }
    if (node.kind === "agg") {
      const aggNode = value as Extract<Node, { kind: "agg" }>;
      if (aggNode.kernel === "windowFunnel" && OMITTED_ON.has(aggNode)) {
        if (!resolveRoles) return set(value);
        if (eventTime === undefined) {
          fail("E-ROLE", `windowFunnel() requires a timestamp expression, but no { on } option was passed and the frame has no eventTime role${eventTimeDrop ? ` (${eventTimeDrop})` : ""}.`, {
            suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
          });
        }
        return set(freeze({ ...aggNode, args: freeze([eventTime, ...aggNode.args.slice(1)]) }));
      }
      return set(keys.length && (ORDERED.test(node.kernel!) || RANKED.test(node.kernel!)) && node.options!.orderBy === undefined ? freeze({ ...node, options: freeze({ ...node.options, orderBy: keys }) }) : value);
    }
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
          if (eventTime === undefined) {
            fail("E-ROLE", `Time-based roll() requires a time column, but no { on } option was passed and the frame has no eventTime role${eventTimeDrop ? ` (${eventTimeDrop})` : ""}.`, {
              suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
            });
          }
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

/** A decimal result: at the widest precision of its size, 38 digits, or 76 where an operand has more than 128 bits (S13). */
function decimalResult(scale: number, what: string, ...operands: readonly RType[]): RType {
  const digits = operands.some((rt) => magnitude(rt) > 128) ? 76 : 38;
  if (scale > digits) {
    fail("E-TYPE", `${what} requires scale ${scale}, which exceeds its ${digits}-digit decimal precision (S13).`, { suggestion: digits === 38 ? "Call widen() on an operand to promote the result to 76 digits (Decimal256)." : "Cast an operand to a decimal with smaller scale." });
  }
  return t.Decimal(digits, scale).rt;
}

export {
  absoluteType,
  arithmeticType,
  arrayOf,
  bucketRt,
  magnitude,
  negatedType,
  powerType,
  quotientType,
  stepPrecision,
  sumType,
  widenedType,
  zoneOf,
} from "./types.ts";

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
    if (node["kind"] === "subquery") return set(value);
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
    if (value["kind"] === "subquery") {
      todo.push(value["plan"], 0, false);
      continue;
    }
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
  eq(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).eq(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    return this.#compare("EQ", other);
  }
  eqNullSafe(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).eqNullSafe(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    if (other === null) return this.isNull();
    return this.#compare("EQ_NULL_SAFE", other);
  }
  ne(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).ne(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    return this.#compare("NEQ", other);
  }
  lt(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).lt(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    return this.#ordered("LT", other);
  }
  le(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).le(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    return this.#ordered("LTE", other);
  }
  gt(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).gt(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    return this.#ordered("GT", other);
  }
  ge(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).ge(resolveDeferred(other, s)), mergedGrain(this, other), BOOL);
    return this.#ordered("GTE", other);
  }
  greatest(...others: readonly unknown[]): Ex { return multiBuiltin("greatest", [this, ...others]); }
  least(...others: readonly unknown[]): Ex { return multiBuiltin("least", [this, ...others]); }

  /** Closed at both ends by default; pass `{ minExclusive, maxExclusive }` for open/half-open bounds. Two criteria joined by `and` (S26). */
  between(low: unknown, high: unknown, options?: unknown): Ex {
    const opts = options === undefined ? {} : given(options, "between", "minExclusive", "maxExclusive");
    const minEx = opts["minExclusive"] === undefined
      ? false
      : typeof opts["minExclusive"] === "boolean"
        ? opts["minExclusive"]
        : fail("E-TYPE", "between() minExclusive must be a boolean.");
    const maxEx = opts["maxExclusive"] === undefined
      ? false
      : typeof opts["maxExclusive"] === "boolean"
        ? opts["maxExclusive"]
        : fail("E-TYPE", "between() maxExclusive must be a boolean.");
    if (isDeferred(this) || isDeferred(low) || isDeferred(high)) {
      return defer((s) => resolveDeferred(this, s).between(resolveDeferred(low, s), resolveDeferred(high, s), options), mergedGrain(this, low, high), BOOL);
    }
    return (minEx ? this.gt(low) : this.ge(low)).and(maxEx ? this.lt(high) : this.le(high));
  }

  /** Clamps values into `[lo, hi]`, propagating NULL and float NaN, and rejecting inverted literal bounds. */
  clamp(lo: unknown, hi: unknown): Ex {
    if (isDeferred(this) || isDeferred(lo) || isDeferred(hi)) {
      return defer((s) => resolveDeferred(this, s).clamp(resolveDeferred(lo, s), resolveDeferred(hi, s)), mergedGrain(this, lo, hi), this.rt);
    }
    checkBound(this);
    if (this.rt === UNKNOWN) {
      fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
        suggestion: "Declare its return type with .as(type).",
      });
    }
    if (/^(bool|array|map|json|tuple|opaque|uuid|ip|enum)$/.test(this.rt.kind)) {
      fail("E-TYPE", `clamp() requires an orderable expression, not ${name(this.rt)}.`);
    }
    const readBound = (v: unknown, label: string): { readonly node: Node; readonly ex?: Ex } => {
      if (v instanceof Placeholder) {
        return { node: freeze({ kind: "param", name: v.name, ...(v.required ? {} : { optional: true }) }) };
      }
      const ex = this.#operand(v);
      if (ex.rt.kind === "enum" || /^(bool|array|map|json|tuple|opaque|uuid|ip)$/.test(ex.rt.kind)) {
        fail("E-TYPE", `clamp() ${label} must be an orderable expression, not ${name(ex.rt)}.`);
      }
      if (!comparable(this.rt, ex.rt)) {
        const fix = castOneSide(this.rt, ex.rt);
        fail("E-TYPE", `${name(this.rt)} is not comparable with ${name(ex.rt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
      }
      if (ex.node.kind === "lit") noNaN(ex.node.value, ex.rt, `clamp() ${label}`);
      return { node: ex.node, ex };
    };
    const bLo = readBound(lo, "lower bound");
    const bHi = readBound(hi, "upper bound");
    const exs = [this, ...(bLo.ex ? [bLo.ex] : []), ...(bHi.ex ? [bHi.ex] : [])];
    const common = commonBuiltInType(exs.map((e) => e.rt), ANY);
    if (common.kind === "any" && exs.some((e) => e.rt.kind !== "any")) {
      fail("E-TYPE", `clamp() arguments have incompatible types: ${exs.filter((e) => e.rt.kind !== "any").map((e) => name(e.rt)).join(", ")}.`);
    }
    if (bLo.node.kind === "lit" && bHi.node.kind === "lit" && bLo.node.type === bHi.node.type) {
      const ord = compareCanonicalOrder(bLo.node.value, bHi.node.value, bLo.ex!.rt);
      if (ord !== undefined && ord > 0) {
        fail("E-TYPE", `clamp() lower bound (${bLo.node.value}) must not exceed upper bound (${bHi.node.value}).`);
      }
    }
    const outGrain: Grain = exs.some((e) => e.grain === "agg") ? "agg" : "row";
    const outNull = exs.some((e) => e.rt.nullable);
    const outRt = common.kind === "any" ? this.rt : nullable(common, outNull);
    return this.#derive(freeze({ kind: "builtin", name: "clamp", args: freeze([this.node, bLo.node, bHi.node]), options: freeze({}) }), outRt, outGrain);
  }

  /** Half-open: from <= t < to. Two criteria joined by `and` (S15, S26). */
  inRange(from: unknown, to: unknown): Ex {
    if (isDeferred(this) || isDeferred(from) || isDeferred(to)) {
      return defer((s) => resolveDeferred(this, s).inRange(resolveDeferred(from, s), resolveDeferred(to, s)), this.grain, BOOL);
    }
    if (this.rt.kind !== "time" && this.rt.kind !== "date" && this.rt.kind !== "any") fail("E-TYPE", `inRange() requires a date or time column, not ${this.rt.text}.`);
    const bound = (v: unknown): unknown => {
      if (this.rt.kind !== "any") return v;
      if (isDateValue(v)) return new Ex(lit(v, t.Date32.rt), "row", t.Date32.rt);
      if (isInstantValue(v)) return new Ex(lit(v, INSTANT), "row", INSTANT);
      if (typeof v !== "string" && !(v instanceof Date)) return v;
      const targetRt = typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? t.Date32.rt : INSTANT;
      return new Ex(lit(v, targetRt), "row", targetRt);
    };
    const lo = bound(from);
    const hi = bound(to);
    if (this.rt.kind === "any" && lo instanceof Ex && hi instanceof Ex && lo.rt.kind !== "any" && hi.rt.kind !== "any" && !comparable(lo.rt, hi.rt)) {
      const fix = castOneSide(lo.rt, hi.rt);
      fail("E-TYPE", `${name(lo.rt)} is not comparable with ${name(hi.rt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
    }
    return this.ge(lo).and(this.lt(hi));
  }

  /** The `or` of `eq` over the list: the empty list holds nothing, NULL included, and a zero in it is both zeros (S27). A single-column frame emits a semi-subquery over its non-NULL values (decision 0177). */
  isIn(values: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).isIn(values), this.grain, BOOL);
    const tupNull = tupleHasNullable(this.rt);
    if (values instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: values.name, many: true, ...(values.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze([node]) }), nullable(BOOL, this.rt.nullable || tupNull));
    }
    const fd = frameData(values);
    if (fd) {
      if (fd.cols.length !== 0 && fd.cols.length !== 1) {
        fail("E-TYPE", `isIn() requires a single-column frame, got ${fd.cols.length} columns.`, {
          suggestion: "Select a single column before calling isIn(); for multi-column key filters use semiJoin().",
        });
      }
      if (fd.cols.length === 1) {
        const colRt = fd.cols[0]!.rt as RType;
        if (!comparable(this.rt, colRt)) {
          const fix = castOneSide(this.rt, colRt);
          fail("E-TYPE", `${name(this.rt)} is not comparable with ${name(colRt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
        }
      }
      const node: Node = freeze({ kind: "inSubquery", arg: this.node, plan: fd.node as PlanNode });
      registerSubqueryFrame(node, values);
      return this.#derive(node, nullable(BOOL, this.rt.nullable || tupNull));
    }
    const ld = localFrameData(values);
    if (ld) {
      if (ld.cols.length !== 1) {
        fail("E-TYPE", `isIn() requires a single-column frame, got ${ld.cols.length} columns.`, {
          suggestion: "Select a single column before calling isIn(); for multi-column key filters use semiJoin().",
        });
      }
      const colRt = ld.cols[0]!.rt as RType;
      if (!comparable(this.rt, colRt)) {
        const fix = castOneSide(this.rt, colRt);
        fail("E-TYPE", `${name(this.rt)} is not comparable with ${name(colRt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
      }
      const node: Node = freeze({ kind: "inSubquery", arg: this.node, plan: LOCAL_SUBQUERY_PLAN });
      registerLocalSubquery(node, values as object);
      return this.#derive(node, nullable(BOOL, this.rt.nullable || tupNull));
    }
    if (!Array.isArray(values)) fail("E-TYPE", "isIn() expects an array of values, a param() placeholder, or a single-column Frame.");
    let itemTupNull = false;
    const list = (values as unknown[]).map((value) => {
      if (value instanceof Placeholder) {
        fail("E-PARAM", `isIn() cannot accept parameter placeholder ${value.toString()} inside an array literal.`, {
          suggestion: 'Pass a single array parameter directly: .isIn(param("xs")).',
        });
      }
      if (value instanceof Ex) {
        if (value.node.kind === "param") {
          fail("E-PARAM", `isIn() cannot accept parameter ${JSON.stringify(value.node.name)} inside an array literal.`, {
            suggestion: 'Pass a single array parameter directly: .isIn(param("xs")).',
          });
        }
        if (value.node.kind === "lit" || value.node.kind === "relativeTime") {
          if (value.node.kind === "lit" && value.node.value === null) {
            fail("E-TYPE", "isIn() cannot accept a NULL literal inside an array.", {
              suggestion: "Test NULL with isNull() or eqNullSafe(null).",
            });
          }
          if (!comparable(this.rt, value.rt)) {
            const fix = castOneSide(this.rt, value.rt);
            fail("E-TYPE", `${name(this.rt)} is not comparable with ${name(value.rt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
          }
          if (value.node.kind === "relativeTime") return value.node;
          // A literal of another type beside a closed domain is still a value the domain must hold (S25).
          if (this.rt.kind === "enum" && value.node.type !== this.rt.text) canonical(value.node.value, this.rt);
          if (tupleHasNullable(value.rt)) itemTupNull = true;
          return compared(value.node, value.rt);
        }
        fail("E-TYPE", "isIn() array elements must be literal values or lit() expressions, not column or computed expressions.", {
          suggestion: "Use lit(value, type) for typed literals, or combine expressions with any(...).",
        });
      }
      return compared(lit(value, this.rt), this.rt);
    });
    return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze(list) }), nullable(BOOL, this.rt.nullable || (list.length > 0 && (tupNull || itemTupNull))));
  }

  /** Negated membership test (`NOT IN`), matching `isIn(values).not()` (S27, decision 0184). */
  notIn(values: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).notIn(values), this.grain, BOOL);
    return this.isIn(values).not();
  }

  /** Tests NULL only. NaN is a value (S3). */
  isNull(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).isNull(), this.grain, BOOL);
    return this.#derive(freeze({ kind: "unary", op: "IS_NULL", arg: this.node }), BOOL);
  }
  notNull(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).notNull(), this.grain, BOOL);
    return this.isNull().not();
  }

  /** The value where this is NULL: a `case` on `IS_NULL`, since a plan holds core nodes only (spec §3.1 rule 7). Accepts untyped `Placeholder` and lossless numeric width widening (decision 0184). */
  fillNull(value: unknown): Ex {
    if (isDeferred(this) || isDeferred(value)) {
      return defer((s) => resolveDeferred(this, s).fillNull(resolveDeferred(value, s)), mergedGrain(this, value), this.rt);
    }
    if (value instanceof Placeholder) {
      checkBound(this);
      if (this.rt === UNKNOWN) {
        fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
          suggestion: "Declare its return type with .as(type).",
        });
      }
      const pNode: Node = freeze({ kind: "param", name: value.name, ...(value.required ? {} : { optional: true }) });
      const isNull: Node = freeze({ kind: "unary", op: "IS_NULL", arg: this.node });
      return this.#derive(freeze({ kind: "case", branches: freeze([freeze([isNull, pNode] as const)]), otherwise: this.node }), nullable(this.rt, false), this.grain);
    }
    const rhs = this.#operand(value);
    let outRt: RType;
    if (rhs.rt.text === this.rt.text) {
      outRt = nullable(this.rt, rhs.rt.nullable);
    } else if (this.rt.kind === "any") {
      outRt = rhs.rt;
    } else if (rhs.rt.kind === "any") {
      outRt = nullable(this.rt, rhs.rt.nullable);
    } else if (isNumeric(this.rt) && isNumeric(rhs.rt)) {
      const merged = fullKeyType(this.rt, rhs.rt);
      if (typeof merged === "string") {
        return fail("E-TYPE", `fillNull() requires a replacement of type ${name(this.rt)}, not ${name(rhs.rt)}.`, {
          suggestion: merged,
        });
      }
      outRt = nullable(merged, rhs.rt.nullable);
    } else {
      return fail("E-TYPE", `fillNull() requires a replacement of type ${name(this.rt)}, not ${name(rhs.rt)}.`);
    }
    const isNull: Node = freeze({ kind: "unary", op: "IS_NULL", arg: this.node });
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(freeze({ kind: "case", branches: freeze([freeze([isNull, rhs.node] as const)]), otherwise: this.node }), outRt, outGrain);
  }
  coalesce(...others: readonly unknown[]): Ex { return multiBuiltin("coalesce", [this, ...others]); }

  /** Returns NULL when equal to `sentinel`, otherwise this value (`nullIf`; safe division: `num.div(den.nullIf(0))`). */
  nullIf(sentinel: unknown): Ex {
    if (isDeferred(this) || isDeferred(sentinel)) {
      return defer((s) => resolveDeferred(this, s).nullIf(resolveDeferred(sentinel, s)), mergedGrain(this, sentinel), nullable(this.rt, true));
    }
    checkBound(this);
    if (this.rt === UNKNOWN) {
      fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
        suggestion: "Declare its return type with .as(type).",
      });
    }
    if (this.rt.kind !== "any" && !SCALAR_LIT.test(this.rt.kind)) {
      fail("E-TYPE", `nullIf() requires a scalar expression, not ${name(this.rt)}.`);
    }
    if (sentinel instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: sentinel.name, ...(sentinel.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "builtin", name: "nullIf", args: freeze([this.node, node]), options: freeze({}) }), nullable(this.rt, true));
    }
    const rhs = this.#operand(sentinel);
    if (!comparable(this.rt, rhs.rt)) {
      const fix = castOneSide(this.rt, rhs.rt);
      fail("E-TYPE", `${name(this.rt)} is not comparable with ${name(rhs.rt)}${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
    }
    if (this.rt.kind === "enum" && rhs.node.kind === "lit" && rhs.node.value !== null && rhs.node.type !== this.rt.text) {
      canonical(rhs.node.value, this.rt);
    }
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(freeze({ kind: "builtin", name: "nullIf", args: freeze([this.node, rhs.node]), options: freeze({}) }), nullable(this.rt, true), outGrain);
  }

  /** Maps scalar values via a lookup record (`multiIf`), returning `fallback` (or NULL when omitted) for unmatched and NULL inputs. */
  mapValues(record: unknown, fallback?: unknown): Ex {
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      fail("E-TYPE", "mapValues() requires a plain object mapping keys to values.");
    }
    const proto = Object.getPrototypeOf(record);
    if (proto !== Object.prototype && proto !== null) {
      fail("E-TYPE", "mapValues() requires a plain object mapping keys to values.");
    }
    const entries = Object.entries(record as Record<string, unknown>);
    if (entries.length === 0) fail("E-TYPE", "mapValues() requires at least one mapping entry.");
    if (isDeferred(this) || isDeferred(fallback) || entries.some(([, v]) => isDeferred(v))) {
      const frozen = freeze(entries.map(([k, v]) => freeze([k, v] as const)));
      return defer(
        (s) => resolveDeferred(this, s).mapValues(Object.fromEntries(frozen.map(([k, v]) => [k, resolveDeferred(v, s)])), resolveDeferred(fallback, s)),
        mergedGrain(this, fallback, ...entries.map(([, v]) => v)),
        ANY,
      );
    }
    checkBound(this);
    if (this.rt.kind !== "any" && !SCALAR_LIT.test(this.rt.kind)) {
      fail("E-TYPE", `mapValues() requires a scalar expression, not ${name(this.rt)}.`);
    }
    const parseKey = (k: string): unknown => {
      if (this.rt.kind === "int") {
        if (!/^-?\d+$/.test(k)) fail("E-TYPE", `mapValues() key ${JSON.stringify(k)} is not a valid integer for ${name(this.rt)}.`);
        return BigInt(k);
      }
      if (this.rt.kind === "float") {
        const n = Number(k);
        if (k.trim() === "" || Number.isNaN(n)) fail("E-TYPE", `mapValues() key ${JSON.stringify(k)} is not a valid number for ${name(this.rt)}.`);
        return n;
      }
      if (this.rt.kind === "bool") {
        if (k === "true") return true;
        if (k === "false") return false;
        fail("E-TYPE", `mapValues() key ${JSON.stringify(k)} must be "true" or "false" for Bool.`);
      }
      return k;
    };
    const branches = entries.map(([k, v]) => [this.eq(parseKey(k)), v] as const);
    return when(branches, fallback);
  }

  /** Converts on the server. */
  cast(to: unknown): Ex {
    const type = typeSpec(to, "cast");
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).cast(to), this.grain, nullable(type.rt, this.rt.nullable || type.rt.nullable));
    return this.#derive(freeze({ kind: "cast", arg: this.node, to: type.text }), nullable(type.rt, this.rt.nullable || type.rt.nullable));
  }

  /** Safe conversion on the server returning `Nullable(U)` (`NULL` when input is `NULL`, malformed, or out of range; S8, decision 0184). */
  tryCast(to: unknown): Ex {
    const type = typeSpec(to, "tryCast");
    const base = nullable(type.rt, false);
    if (!SCALAR_LIT.test(base.kind) || !base.text) {
      fail("E-TYPE", `tryCast() requires a scalar target type, not ${type.text} (S8).`, {
        suggestion: "ClickHouse only allows Nullable() over scalar types (not Array, Map, Tuple, or JSON).",
      });
    }
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).tryCast(to), this.grain, nullable(base, true));
    checkBound(this);
    if (this.rt === UNKNOWN) {
      fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
        suggestion: "Declare its return type with .as(type).",
      });
    }
    return this.#derive(freeze({ kind: "builtin", name: "tryCast", args: freeze([this.node]), options: freeze({ type: base.text }) }), nullable(base, true));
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
    if (isDeferred(this) || isDeferred(other)) return defer((scope) => resolveDeferred(this, scope).and(resolveDeferred(other, scope)), mergedGrain(this, other), BOOL);
    return this.#logic("AND", other);
  }
  or(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((scope) => resolveDeferred(this, scope).or(resolveDeferred(other, scope)), mergedGrain(this, other), BOOL);
    return this.#logic("OR", other);
  }
  not(): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).not(), this.grain, BOOL);
    this.#needBool("not");
    return this.#derive(freeze({ kind: "unary", op: "NOT", arg: this.node }), this.rt);
  }

  // ---- arithmetic ------------------------------------------------------------
  add(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).add(resolveDeferred(other, s)), mergedGrain(this, other), ANY);
    return this.#arith("ADD", other);
  }
  sub(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).sub(resolveDeferred(other, s)), mergedGrain(this, other), ANY);
    return this.#arith("SUB", other);
  }
  /** Reversed subtraction (`lhs - x`; decision 0184). */
  rsub(lhs: unknown): Ex {
    if (isDeferred(this) || isDeferred(lhs)) return defer((s) => resolveDeferred(this, s).rsub(resolveDeferred(lhs, s)), mergedGrain(this, lhs), ANY);
    return this.#operand(lhs).sub(this);
  }
  mul(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).mul(resolveDeferred(other, s)), mergedGrain(this, other), ANY);
    return this.#arith("MUL", other);
  }

  /**
   * True division: `Float64`, whatever the session says about integer division (S14). With a decimal on either side and no float
   * it is a decimal quotient, rounded half away from zero at its scale, and NULL on a zero divisor (S13): a node of its own, which
   * states the scale and the rounding.
   */
  div(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).div(resolveDeferred(other, s)), mergedGrain(this, other), ANY);
    const rhs = this.#operand(other);
    const rt = quotientType(this.rt, rhs.rt);
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    if (rt.kind === "decimal") return this.#derive(freeze({ kind: "decimalDiv", num: this.node, den: rhs.node, scale: rt.scale ?? 0, rounding: ROUNDINGS[0] }), rt, outGrain);
    return this.#derive(freeze({ kind: "bin", op: "DIV", lhs: this.node, rhs: rhs.node }), rt, outGrain);
  }

  /** Reversed true division (`lhs / x`; decision 0184). */
  rdiv(lhs: unknown): Ex {
    if (isDeferred(this) || isDeferred(lhs)) return defer((s) => resolveDeferred(this, s).rdiv(resolveDeferred(lhs, s)), mergedGrain(this, lhs), ANY);
    return this.#operand(lhs).div(this);
  }

  /** Safe division returning `NULL` when `den = 0`, either operand is `NULL`, or the float quotient is non-finite (`±Inf`/`NaN`; decision 0184). */
  divOrNull(den: unknown): Ex {
    if (isDeferred(this) || isDeferred(den)) return defer((s) => resolveDeferred(this, s).divOrNull(resolveDeferred(den, s)), mergedGrain(this, den), ANY);
    const q = this.div(den);
    if (q.rt.kind === "decimal") return q;
    return q.finiteOrNull();
  }

  /** Safe division returning `0` whenever `divOrNull(den)` would return `NULL` (zero divisor, `NULL` operand, or non-finite float quotient); always non-nullable (decision 0184). */
  divOrZero(den: unknown): Ex {
    if (isDeferred(this) || isDeferred(den)) return defer((s) => resolveDeferred(this, s).divOrZero(resolveDeferred(den, s)), mergedGrain(this, den), ANY);
    const q = this.divOrNull(den);
    if (q.rt.kind === "any") return q.fillNull(new Ex(lit(0, FLOAT), q.grain, FLOAT, false));
    return q.fillNull(0);
  }

  /** `Float64`. A JavaScript number is a `Float64` exponent. */
  pow(exponent: unknown): Ex {
    if (exponent === undefined) fail("E-TYPE", "pow() requires an exponent (a number or expression).");
    if (isDeferred(this) || isDeferred(exponent)) return defer((s) => resolveDeferred(this, s).pow(resolveDeferred(exponent, s)), mergedGrain(this, exponent), FLOAT);
    const rhs = typeof exponent === "number" ? new Ex(lit(exponent, FLOAT), this.grain, FLOAT, false) : this.#operand(exponent);
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(freeze({ kind: "bin", op: "POW", lhs: this.node, rhs: rhs.node }), powerType(this.rt, rhs.rt), outGrain);
  }
  /**
   * The largest whole number not above the quotient. NULL on a zero divisor, and where the quotient leaves the type
   * (S14). The dividend's type, and an integer takes a divisor of its own type (decisions/0037).
   */
  floordiv(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).floordiv(resolveDeferred(other, s)), mergedGrain(this, other), ANY);
    return this.#division("INT_DIV_OR_NULL", "floordiv", other);
  }
  /** What `floordiv` leaves: `a − b · floordiv(a, b)`, with the sign of the divisor. The dividend's type (S14). */
  mod(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).mod(resolveDeferred(other, s)), mergedGrain(this, other), ANY);
    return this.#division("MOD_OR_NULL", "mod", other);
  }
  neg(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).neg(), this.grain, ANY);
    return this.#derive(freeze({ kind: "unary", op: "NEG", arg: this.node }), negatedType(this.rt));
  }
  abs(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).abs(), this.grain, ANY);
    return this.#derive(freeze({ kind: "unary", op: "ABS", arg: this.node }), absoluteType(this.rt));
  }
  /** The next wider type, for arithmetic that could wrap (S14). A conversion, so it needs to know the type (§6.2). */
  widen(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).widen(), this.grain, ANY);
    const rt = widenedType(this.rt);
    if (rt.kind === "any") fail("E-TYPE", "widen() requires a known numeric type.");
    return this.#derive(freeze({ kind: "cast", arg: this.node, to: rt.text }), rt);
  }

  /**
   * Rounds to `decimals` decimal places (default 0, integer in [-30, 30]) using half-to-even tie breaking (decision 0107).
   * Preserves numeric type, nullability, and grain (`row` or `agg`).
   */
  round(decimals?: unknown): Ex {
    let d = 0;
    if (decimals !== undefined) {
      if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < -30 || decimals > 30) {
        fail("E-TYPE", `round() decimals must be an integer between -30 and 30, got ${String(decimals)}.`);
      }
      d = decimals + 0;
    }
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).round(decimals), this.grain, this.rt);
    if (this.rt.kind !== "any" && !isNumeric(this.rt)) fail("E-TYPE", `round() requires a numeric expression, not ${name(this.rt)}.`);
    return this.#derive(freeze({ kind: "builtin", name: "round", args: freeze([this.node]), options: freeze(d === 0 ? {} : { decimals: d }) }), this.rt);
  }

  #math(op: "ln" | "log2" | "log10" | "exp" | "sqrt" | "erf" | "erfc"): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s)[op](), this.grain, nullable(FLOAT, this.rt.nullable));
    return this.#derive(
      freeze({ kind: "builtin", name: op, args: freeze([this.node]), options: freeze({}) }),
      numbers(op, this.rt) ? nullable(FLOAT, this.rt.nullable) : ANY,
    );
  }
  /** Largest integer <= x, preserving numeric type and nullability. */
  floor(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).floor(), this.grain, this.rt);
    return this.#derive(
      freeze({ kind: "builtin", name: "floor", args: freeze([this.node]), options: freeze({}) }),
      numbers("floor", this.rt) ? this.rt : ANY,
    );
  }
  /** Smallest integer >= x, preserving numeric type and nullability. */
  ceil(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).ceil(), this.grain, this.rt);
    return this.#derive(
      freeze({ kind: "builtin", name: "ceil", args: freeze([this.node]), options: freeze({}) }),
      numbers("ceil", this.rt) ? this.rt : ANY,
    );
  }
  /** Sign of x (`-1`, `0`, or `1` as `Int8`; preserves nullability). */
  sign(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).sign(), this.grain, nullable(t.Int8.rt, this.rt.nullable));
    return this.#derive(
      freeze({ kind: "builtin", name: "sign", args: freeze([this.node]), options: freeze({}) }),
      numbers("sign", this.rt) ? nullable(t.Int8.rt, this.rt.nullable) : ANY,
    );
  }
  /** Natural logarithm (`ln(x)` -> `Float64`, decision 0127). */
  ln(): Ex { return this.#math("ln"); }
  /** Base-2 logarithm (`log2(x)` -> `Float64`). */
  log2(): Ex { return this.#math("log2"); }
  /** Base-10 logarithm (`log10(x)` -> `Float64`). */
  log10(): Ex { return this.#math("log10"); }
  /** Natural exponential (`e^x` -> `Float64`, decision 0127). */
  exp(): Ex { return this.#math("exp"); }
  /** Square root (`√x` -> `Float64`, decision 0127). */
  sqrt(): Ex { return this.#math("sqrt"); }
  /** Gauss error function (`erf(x)` -> `Float64`, decision 0127). */
  erf(): Ex { return this.#math("erf"); }
  /** Complementary error function (`1 - erf(x)` -> `Float64`, decision 0127). */
  erfc(): Ex { return this.#math("erfc"); }

  // ---- floats: NaN is a value, and NULL the only missing marker (S3) ------------
  isNaN(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).isNaN(), this.grain, BOOL);
    return this.#derive(this.#float("IS_NAN", "isNaN"), nullable(BOOL, this.rt.nullable));
  }
  nanToNull(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).nanToNull(), this.grain, nullable(this.rt));
    return this.#derive(this.#float("NAN_TO_NULL", "nanToNull"), nullable(this.rt));
  }
  isFinite(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).isFinite(), this.grain, BOOL);
    return this.#derive(this.#float("IS_FINITE", "isFinite"), nullable(BOOL, this.rt.nullable));
  }
  isInfinite(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).isInfinite(), this.grain, BOOL);
    return this.#derive(this.#float("IS_INFINITE", "isInfinite"), nullable(BOOL, this.rt.nullable));
  }
  finiteOrNull(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).finiteOrNull(), this.grain, nullable(this.rt));
    return this.#derive(this.#float("FINITE_OR_NULL", "finiteOrNull"), nullable(this.rt));
  }

  /** NULL when the key is absent or NULL. Accepts literals, parameters, or key-typed row expressions. */
  at(key: unknown): Ex {
    if (isDeferred(this) || isDeferred(key)) return defer((s) => resolveDeferred(this, s).at(resolveDeferred(key, s)), "row", ANY);
    if (this.grain !== "row") fail("E-COMBO", "at() applies to a row expression.");
    if (this.rt.kind !== "map" && this.rt.kind !== "any") {
      return fail("E-TYPE", `at needs a Map, not ${name(this.rt)}.`);
    }
    const outRt = this.rt.kind === "any" ? ANY : nullable(this.rt.item!);
    if (key instanceof Placeholder) {
      const kNode: Node = freeze({ kind: "param", name: key.name, ...(key.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "at", base: this.node, key: kNode }), outRt);
    }
    if (key instanceof Ex) {
      checkBound(key);
      if (key.grain !== "row") fail("E-COMBO", "at() key must be a row expression.");
      if (this.rt.kind === "map" && this.rt.key && !comparable(this.rt.key, key.rt)) {
        fail("E-TYPE", `at() key must be comparable with ${name(this.rt.key)}, not ${name(key.rt)}.`);
      }
      return this.#derive(freeze({ kind: "at", base: this.node, key: key.node }), outRt);
    }
    if (this.rt.kind === "any") {
      if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") {
        fail("E-TYPE", `at on a dynamic column takes a string or number key, not ${typeof key}.`);
      }
      const keyRt = typeof key === "number" || typeof key === "bigint" ? t.Int64.rt : t.String.rt;
      return this.#derive(freeze({ kind: "at", base: this.node, key: lit(key, keyRt) }), ANY);
    }
    return this.#derive(freeze({ kind: "at", base: this.node, key: lit(key, this.rt.key!) }), outRt);
  }

  // ---- built-ins: one node each, named by chdf's name (spec §5.1) --------------
  /** Explicitly erase any declared identifier scheme brand (zero-cost SQL identity, §8.1). */
  unbrand(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).unbrand(), this.grain, this.rt);
    return this.#builtin("unbrand", "string", "a string", this.rt);
  }
  /** Shorthand for `str.match(pattern)` on string expressions (contracts: `StringAccessors.matches`). */
  matches(pattern: unknown): Ex {
    if (isDeferred(this) || isDeferred(pattern)) return defer((s) => resolveDeferred(this, s).matches(resolveDeferred(pattern, s)), "row", BOOL);
    return (this.str["match"] as (p: unknown) => Ex)(pattern);
  }

  #deferNs(ns: "str" | "bytes" | "dt" | "arr" | "map"): Readonly<Record<string, (...args: never[]) => Ex>> {
    return new Proxy(freeze(Object.create(null) as Record<string, (...args: never[]) => Ex>), {
      get: (_, method) =>
        typeof method === "symbol" || method === "then"
          ? undefined
          : (...args: unknown[]) =>
              defer(
                (s) =>
                  (resolveDeferred(this, s) as unknown as Record<string, Record<string, (...a: unknown[]) => Ex>>)[ns]![method]!(
                    ...args.map((a) => resolveDeferred(a, s)),
                  ),
                "row",
                ANY,
              ),
    });
  }

  /** UTF-8 aware (S19): by character. */
  get str(): Readonly<Record<string, (...args: never[]) => Ex>> {
    if (isDeferred(this)) return this.#deferNs("str");
    const of = (name: Builtin, rt: RType, ...args: readonly Node[]): Ex => this.#builtin(name, "string", "a string", rt, args);
    const paramOrLit = (name: Builtin, value: unknown, index = 1): Node => {
      if (value instanceof Placeholder) {
        const node: Node = freeze({ kind: "param", name: value.name, type: "String", ...(value.required ? {} : { optional: true as const }) });
        nodeType.set(node, t.String.rt);
        return node;
      }
      if (value instanceof Ex) {
        if (value.node.kind === "param") {
          if (value.rt.text === "String" && !value.rt.nullable) return value.node;
          const got = value.rt.nullable ? `Nullable(${value.rt.text})` : value.rt.text || value.rt.kind;
          return fail("E-TYPE", `${name} expects a string or String parameter, not param(${JSON.stringify(value.node.name)}, ${got}).`, {
            suggestion: `Pass a string literal or an untyped param(${JSON.stringify(value.node.name)}) (S25).`,
          });
        }
        return fail("E-TYPE", `${name} requires a string literal or String parameter here, not an expression.`, {
          suggestion: "Pass a plain JavaScript string, param(name), or param.optional(name) (spec §5.1).",
        });
      }
      return argument(name, index, value);
    };
    const strExpr = (fnName: Builtin, value: unknown): { node: Node; nullable: boolean } => {
      if (typeof value === "string") return { node: lit(value, t.String.rt), nullable: false };
      if (value instanceof Placeholder) {
        const node: Node = freeze({ kind: "param", name: value.name, type: "String", ...(value.required ? {} : { optional: true as const }) });
        nodeType.set(node, t.String.rt);
        return { node, nullable: false };
      }
      if (value instanceof Ex) {
        checkBound(value);
        if (value.grain !== "row") fail("E-COMBO", `${fnName}() applies to row expressions.`);
        if (value.rt.kind !== "string" && value.rt.kind !== "any") {
          if (value.node.kind === "param") {
            const got = value.rt.nullable ? `Nullable(${value.rt.text})` : value.rt.text || value.rt.kind;
            return fail("E-TYPE", `${fnName} expects a string, String parameter, or String expression, not param(${JSON.stringify(value.node.name)}, ${got}).`, {
              suggestion: `Pass a string literal, an untyped param(${JSON.stringify(value.node.name)}), or a String expression (S25).`,
            });
          }
          fail("E-TYPE", `${fnName}() expects string arguments, not ${name(value.rt)}.`);
        }
        return { node: value.node, nullable: value.rt.nullable };
      }
      return fail("E-TYPE", `${fnName}() expects a string literal, String parameter, or string expression, not ${typeof value}.`);
    };
    const strPred = (fnName: Builtin, value: unknown): Ex => {
      const a = strExpr(fnName, value);
      return this.#builtin(fnName, "string", "a string", nullable(BOOL, a.nullable), [a.node]);
    };
    const padFn = (name: "str.padLeft" | "str.padRight") => takes(name, 2, (length: unknown, pad?: unknown): Ex => {
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
        fail("E-TYPE", `${name}() length must be a non-negative integer, got ${String(length)}.`);
      }
      if (pad !== undefined && (typeof pad !== "string" || illFormed(pad))) {
        fail("E-TYPE", `${name}() pad must be a valid UTF-8 string.`);
      }
      return of(name, t.String.rt, argument(name, 1, length), ...(pad !== undefined ? [argument(name, 2, pad)] : []));
    });
    return freeze({
      len: takes("str.len", 0, () => of("str.len", UINT64)),
      lower: takes("str.lower", 0, () => of("str.lower", t.String.rt)),
      upper: takes("str.upper", 0, () => of("str.upper", t.String.rt)),
      slice: takes("str.slice", 2, (start: unknown, length?: unknown) => of("str.slice", t.String.rt, ...slice("str.slice", start, length))),
      contains: takes("str.contains", 1, (needle: unknown) => strPred("str.contains", needle)),
      icontains: takes("str.icontains", 1, (needle: unknown) => strPred("str.icontains", needle)),
      startsWith: takes("str.startsWith", 1, (prefix: unknown) => strPred("str.startsWith", prefix)),
      endsWith: takes("str.endsWith", 1, (suffix: unknown) => strPred("str.endsWith", suffix)),
      like: takes("str.like", 1, (pattern: unknown) => strPred("str.like", pattern)),
      ilike: takes("str.ilike", 1, (pattern: unknown) => strPred("str.ilike", pattern)),
      concat: (...parts: unknown[]): Ex => {
        if (parts.length === 0) fail("E-TYPE", "str.concat() requires at least one string argument.");
        const nodes: Node[] = [];
        let nulls = this.rt.nullable;
        for (const part of parts) {
          const item = strExpr("str.concat", part);
          nodes.push(item.node);
          if (item.nullable) nulls = true;
        }
        return this.#builtin("str.concat", "string", "a string", nullable(t.String.rt, nulls), nodes);
      },
      replace: takes("str.replace", 2, (find: unknown, replacement: unknown): Ex => {
        const a = strExpr("str.replace", find);
        const b = strExpr("str.replace", replacement);
        return this.#builtin("str.replace", "string", "a string", nullable(t.String.rt, a.nullable || b.nullable), [a.node, b.node]);
      }),
      replaceOne: takes("str.replaceOne", 2, (find: unknown, replacement: unknown): Ex => {
        const a = strExpr("str.replaceOne", find);
        const b = strExpr("str.replaceOne", replacement);
        return this.#builtin("str.replaceOne", "string", "a string", nullable(t.String.rt, a.nullable || b.nullable), [a.node, b.node]);
      }),
      trim: takes("str.trim", 0, () => of("str.trim", t.String.rt)),
      trimLeft: takes("str.trimLeft", 0, () => of("str.trimLeft", t.String.rt)),
      trimRight: takes("str.trimRight", 0, () => of("str.trimRight", t.String.rt)),
      split: takes("str.split", 1, (separator: unknown): Ex => {
        if (this.grain !== "row") fail("E-COMBO", "str.split applies to a row expression.");
        if (this.rt.kind !== "string" && this.rt.kind !== "any") fail("E-TYPE", `str.split needs a string, not ${this.rt.text || this.rt.kind}.`);
        return this.#derive(freeze({ kind: "builtin", name: "str.split", args: freeze([this.node, paramOrLit("str.split", separator)]), options: freeze({}) }), arrayOf(t.String.rt));
      }),
      match: takes("str.match", 1, (pattern: unknown) => strPred("str.match", pattern)),
      extract: takes("str.extract", 1, (pattern: unknown) => of("str.extract", t.String.rt, paramOrLit("str.extract", pattern))),
      extractAll: takes("str.extractAll", 1, (pattern: unknown): Ex => {
        if (this.grain !== "row") fail("E-COMBO", "str.extractAll applies to a row expression.");
        if (this.rt.kind !== "string" && this.rt.kind !== "any") fail("E-TYPE", `str.extractAll needs a string, not ${this.rt.text || this.rt.kind}.`);
        return this.#derive(freeze({ kind: "builtin", name: "str.extractAll", args: freeze([this.node, paramOrLit("str.extractAll", pattern)]), options: freeze({}) }), arrayOf(t.String.rt));
      }),
      replaceRegex: takes("str.replaceRegex", 2, (pattern: unknown, replacement: unknown): Ex => {
        const a = strExpr("str.replaceRegex", pattern);
        const b = strExpr("str.replaceRegex", replacement);
        return this.#builtin("str.replaceRegex", "string", "a string", nullable(t.String.rt, a.nullable || b.nullable), [a.node, b.node]);
      }),
      padLeft: padFn("str.padLeft"),
      padRight: padFn("str.padRight"),
      position: takes("str.position", 1, (needle: unknown): Ex => {
        const a = strExpr("str.position", needle);
        return this.#builtin("str.position", "string", "a string", nullable(UINT64, a.nullable), [a.node]);
      }),
    });
  }

  /** Byte-wise. A slice can cut a character. */
  get bytes(): Readonly<Record<string, (...args: never[]) => Ex>> {
    if (isDeferred(this)) return this.#deferNs("bytes");
    return freeze({
      len: takes("bytes.len", 0, () => this.#builtin("bytes.len", "string", "a string", UINT64)),
      slice: takes("bytes.slice", 2, (start: unknown, length?: unknown) => this.#builtin("bytes.slice", "string", "a string", t.String.rt, slice("bytes.slice", start, length))),
    });
  }

  /**
   * The parts of a time, read in a zone, and the start of its bucket (S15). On a `Date`, `year`, `month` and `day`
   * read the calendar date and take no zone; a date has no time of day; and `floor` waits for the instant a date
   * begins at, as `resample` on a `Date` does. On a `String`, `parse` parses date/time strings safely.
   */
  get dt(): Readonly<Record<string, (...args: never[]) => Ex>> {
    if (isDeferred(this)) return this.#deferNs("dt");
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
    const patArg = (name: Builtin, value: unknown): Node => {
      if (value instanceof Placeholder) {
        const node: Node = freeze({ kind: "param", name: value.name, type: "String", ...(value.required ? {} : { optional: true as const }) });
        nodeType.set(node, t.String.rt);
        return node;
      }
      if (value instanceof Ex) {
        if (value.node.kind === "param") {
          if (value.rt.text === "String" && !value.rt.nullable) return value.node;
          const got = value.rt.nullable ? `Nullable(${value.rt.text})` : value.rt.text || value.rt.kind;
          return fail("E-TYPE", `${name} expects a string or String parameter, not param(${JSON.stringify(value.node.name)}, ${got}).`);
        }
        return fail("E-TYPE", `${name} requires a string literal or String parameter pattern here, not an expression.`);
      }
      return argument(name, 1, value);
    };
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
      floorDate: takes("dt.floorDate", 1, (every: unknown): Ex => {
        if (this.rt.kind !== "date" && this.rt.kind !== "any") {
          fail("E-TYPE", `dt.floorDate() requires a Date or Date32 column, not ${this.rt.text || this.rt.kind}.`, {
            suggestion: "Use dt.floor() on DateTime or DateTime64 columns.",
          });
        }
        const step = duration(every);
        if (step.kind === "fixed" && (BigInt(step.ns) < DAY || BigInt(step.ns) % DAY !== 0n)) {
          fail("E-TYPE", "dt.floorDate() requires whole-day or calendar durations ('1d', '1w', '1mo', '1q', '1y').");
        }
        return this.#builtin("dt.floorDate", "time", "a date", this.rt, [], { every: step });
      }),
      diff: takes("dt.diff", this.rt.kind === "date" ? 2 : "3 tz", (other: unknown, unit: unknown, options?: unknown): Ex => {
        if (typeof unit !== "string" || !(TIME_DIFF_UNITS as readonly string[]).includes(unit)) {
          fail("E-TYPE", `dt.diff() unit must be one of ${TIME_DIFF_UNITS.join(", ")}, got ${String(unit)}.`);
        }
        if (this.rt.kind === "date" && !(DATE_DIFF_UNITS as readonly string[]).includes(unit)) {
          fail("E-TYPE", `dt.diff() on a Date supports only 'd', 'w', 'mo', 'q', or 'y', not ${JSON.stringify(unit)}.`, { suggestion: "Cast the Date to a DateTime or DateTime64 first for sub-day units." });
        }
        let checkedTz: string | undefined;
        if (options !== undefined) {
          const { tz } = given(options, "dt.diff", "tz");
          if (this.rt.kind === "date") {
            if (tz !== undefined) fail("E-TYPE", `dt.diff() on ${this.rt.text} cannot take tz: dates have no time zone.`, { suggestion: "Call dt.diff() without { tz } on Date or Date32." });
            fail("E-TYPE", `dt.diff() on ${this.rt.text} takes no options.`);
          }
          if (!isCalendarDiffUnit(unit)) {
            fail("E-TYPE", `dt.diff() only accepts { tz } with calendar units ('mo', 'q', 'y'), not ${JSON.stringify(unit)}.`, { suggestion: "Omit { tz } for fixed elapsed-time units." });
          }
          if (tz !== undefined) checkedTz = tzName(tz);
        }
        let rhsNode: Node;
        let rhsNull = false;
        let rhsTz: string | undefined = zoneOf(this.rt);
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
          rhsTz = other.rt.kind === "any" ? zoneOf(this.rt) : zoneOf(other.rt);
        } else if (other instanceof Placeholder) {
          rhsNode = freeze({ kind: "param", name: other.name, ...(other.required ? {} : { optional: true }) });
        } else {
          const targetRt = this.rt.kind === "any" ? (isDateValue(other) || (typeof other === "string" && /^\d{4}-\d{2}-\d{2}$/.test(other)) ? t.Date32.rt : INSTANT) : this.rt;
          rhsNode = lit(other, targetRt);
        }
        if (this.rt.kind === "time" && isCalendarDiffUnit(unit) && checkedTz === undefined) {
          const zA = zoneOf(this.rt);
          if (zA === undefined || rhsTz === undefined) {
            fail("E-TYPE", `dt.diff() with unit ${JSON.stringify(unit)} requires an explicit time zone (S15).`, { suggestion: 'Pass { tz: "UTC" } or use zoned timestamp columns.' });
          }
          if (zA !== rhsTz) {
            fail("E-TYPE", `dt.diff() with unit ${JSON.stringify(unit)} across differing time zones (${zA} vs ${rhsTz}) requires { tz } (S15).`, { suggestion: 'Pass { tz: "UTC" } or align both operand zones.' });
          }
        }
        return this.#builtin("dt.diff", "time", "a date or a time", nullable(FLOAT, this.rt.nullable || rhsNull), [rhsNode], {
          unit: unit as TimeDiffUnit,
          ...(checkedTz !== undefined ? { tz: checkedTz } : {}),
        });
      }),
      year: part("dt.year", t.UInt16.rt, true),
      month: part("dt.month", t.UInt8.rt, true),
      day: part("dt.day", t.UInt8.rt, true),
      hour: part("dt.hour", t.UInt8.rt, true),
      minute: part("dt.minute", t.UInt8.rt, false),
      second: part("dt.second", t.UInt8.rt, false),
      dayOfWeek: part("dt.dayOfWeek", t.UInt8.rt, true),
      week: part("dt.week", t.UInt8.rt, true),
      quarter: part("dt.quarter", t.UInt8.rt, true),
      format: takes("dt.format", this.rt.kind === "date" ? 1 : 2, (pattern: unknown, options?: unknown): Ex => {
        if (this.grain !== "row") fail("E-COMBO", "dt.format applies to a row expression.");
        if (this.rt.kind !== "time" && this.rt.kind !== "date" && this.rt.kind !== "any") {
          fail("E-TYPE", `dt.format needs a date or a time, not ${this.rt.text || this.rt.kind}.`);
        }
        const pat = patArg("dt.format", pattern);
        const { tz } = given(options, "dt.format", ...(this.rt.kind === "date" ? [] : ["tz"]));
        if (tz === undefined && this.rt.kind === "time" && zoneOf(this.rt) === undefined) {
          fail("E-TYPE", `dt.format() requires a time zone, but ${this.rt.text} has none (S15).`, { suggestion: 'Pass a time zone, such as { tz: "UTC" }.' });
        }
        return this.#builtin("dt.format", "time", "a date or a time", t.String.rt, [pat], tz !== undefined ? { tz: tzName(tz) } : {});
      }),
      parse: takes("dt.parse", 1, (options?: unknown): Ex => {
        if (this.grain !== "row") fail("E-COMBO", "dt.parse applies to a row expression.");
        if (this.rt.kind !== "string" && this.rt.kind !== "any") {
          fail("E-TYPE", `dt.parse() requires a String expression, not ${this.rt.text || this.rt.kind}.`);
        }
        const opts = given(options, "dt.parse", "tz", "format", "type") as { tz?: unknown; format?: unknown; type?: unknown };
        const parsedType = opts.type === undefined ? undefined : typeSpec(opts.type, "dt.parse");
        const tzOpt = opts.tz === undefined ? undefined : tzName(opts.tz);
        if (opts.format !== undefined && (typeof opts.format !== "string" || illFormed(opts.format))) {
          fail("E-TYPE", "dt.parse() format must be a valid UTF-8 string.");
        }
        const target = resolveDtParseTargetRt(parsedType?.rt, tzOpt);
        const nodeOpts: BuiltinOptions = freeze({
          ...(parsedType === undefined ? {} : { type: parsedType.text }),
          ...(tzOpt === undefined ? {} : { tz: tzOpt }),
          ...(opts.format === undefined ? {} : { format: opts.format as string }),
        });
        return this.#derive(freeze({ kind: "builtin", name: "dt.parse", args: freeze([this.node]), options: nodeOpts }), nullable(target.rt, true));
      }),
      toUnixTimestamp: takes("dt.toUnixTimestamp", 1, (unit?: unknown): Ex => {
        const u = unit === undefined ? "s" : choice(unit, "dt.toUnixTimestamp unit", ...UNIX_TIMESTAMP_UNITS);
        return this.#builtin("dt.toUnixTimestamp", "time", "a date or a time", t.Int64.rt, [], u === "s" ? {} : { unit: u as UnixTimestampUnit });
      }),
      endOfMonth: takes("dt.endOfMonth", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown): Ex =>
        this.#calendar("lastDayOfMonth", "preserveDate", o),
      ),
      endOfWeek: takes("dt.endOfWeek", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown): Ex =>
        this.#calendar("endOfWeek", "date32", o),
      ),
    });
  }

  /** The array functions. A position counts from 1, and from the end below 0. */
  get arr(): Readonly<Record<string, (...args: never[]) => Ex>> {
    if (isDeferred(this)) return this.#deferNs("arr");
    const item = this.rt.item ?? ANY;
    const intArg = (op: string, value: unknown, what: string): Node => {
      if (value instanceof Placeholder) {
        const node: Node = freeze({ kind: "param", name: value.name, type: "Int64", ...(value.required ? {} : { optional: true as const }) });
        nodeType.set(node, t.Int64.rt);
        return node;
      }
      if (value instanceof Ex) {
        checkBound(value);
        if (value.grain !== "row") fail("E-COMBO", `${op}() ${what} must be a row expression.`);
        if (value.rt.kind !== "int" && value.rt.kind !== "any") {
          fail("E-TYPE", `${op}() ${what} must be an integer expression, not ${name(value.rt)}.`);
        }
        return value.node;
      }
      return lit(value, t.Int64.rt);
    };
    const arrExtreme = (op: "arr.min" | "arr.max") =>
      takes(op, 0, () => {
        if (this.rt.kind === "array" && !/^(int|float|decimal|string|date|time|any)$/.test(item.kind)) {
          fail("E-TYPE", `${op}() requires an Array of orderable elements, not ${name(this.rt)}.`);
        }
        return this.#builtin(op, "array", "an array", nullable(item, true));
      });
    return freeze({
      len: takes("arr.len", 0, () => this.#builtin("arr.len", "array", "an array", UINT64)),
      at: takes("arr.at", 1, (index: unknown) => this.#builtin("arr.at", "array", "an array", item.kind === "array" || item.kind === "map" ? item : nullable(item), [intArg("arr.at", index, "index")])),
      contains: takes("arr.contains", 1, (value: unknown) => {
        if (this.grain !== "row") fail("E-COMBO", "arr.contains applies to a row expression.");
        if (this.rt.kind !== "array" && this.rt.kind !== "any") fail("E-TYPE", `arr.contains needs an array, not ${this.rt.text || this.rt.kind}.`);
        let valNode: Node;
        if (value instanceof Placeholder) {
          valNode = freeze({ kind: "param", name: value.name, ...(value.required ? {} : { optional: true as const }) });
        } else if (value instanceof Ex) {
          checkBound(value);
          if (value.grain !== "row") fail("E-COMBO", "arr.contains() value must be a row expression.");
          if (this.rt.kind === "array" && !comparable(item, value.rt)) {
            fail("E-TYPE", `arr.contains() value must be comparable with ${name(item)}, not ${name(value.rt)}.`);
          }
          valNode = value.node;
        } else if (value === null) {
          if (item.kind === "any" || !item.text) fail("E-TYPE", "arr.contains(null) requires a known scalar array element type.");
          valNode = nullLit(item, "arr.contains").node;
        } else {
          valNode = lit(value, item);
        }
        return this.#builtin("arr.contains", "array", "an array", BOOL, [valNode]);
      }),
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
      sort: takes("arr.sort", "1 dir", (options?: unknown) => {
        const { dir } = given(options, "arr.sort", "dir");
        const resolved = dir === undefined ? "asc" : choice(dir, "arr.sort dir", ...DIRS);
        return this.#builtin("arr.sort", "array", "an array", this.rt, [], resolved === "desc" ? { dir: "desc" } : {});
      }),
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
      join: takes("arr.join", 1, (separator?: unknown) => {
        if (this.rt.kind === "array" && item.kind !== "any" && !SCALAR_LIT.test(item.kind)) {
          fail("E-TYPE", `arr.join() requires an Array of scalar elements, not ${name(this.rt)}.`);
        }
        if (separator === undefined) return this.#builtin("arr.join", "array", "an array", t.String.rt);
        let sepNode: Node;
        if (separator instanceof Placeholder) {
          sepNode = freeze({ kind: "param", name: separator.name, type: "String", ...(separator.required ? {} : { optional: true as const }) });
          nodeType.set(sepNode, t.String.rt);
        } else if (separator instanceof Ex && separator.node.kind === "param" && separator.rt.text === "String" && !separator.rt.nullable) {
          sepNode = separator.node;
        } else {
          sepNode = argument("arr.join", 1, separator);
        }
        return this.#builtin("arr.join", "array", "an array", t.String.rt, [sepNode]);
      }),
      reverse: takes("arr.reverse", 0, () => this.#builtin("arr.reverse", "array", "an array", this.rt)),
      slice: takes("arr.slice", 2, (offset: unknown, length?: unknown) => {
        const args = [intArg("arr.slice", offset, "offset")];
        if (length !== undefined) args.push(intArg("arr.slice", length, "length"));
        return this.#builtin("arr.slice", "array", "an array", this.rt, args);
      }),
      indexOf: takes("arr.indexOf", 1, (value: unknown) => {
        if (this.grain !== "row") fail("E-COMBO", "arr.indexOf applies to a row expression.");
        if (this.rt.kind !== "array" && this.rt.kind !== "any") fail("E-TYPE", `arr.indexOf needs an array, not ${this.rt.text || this.rt.kind}.`);
        let valNode: Node;
        if (value instanceof Placeholder) {
          valNode = freeze({ kind: "param", name: value.name, ...(value.required ? {} : { optional: true as const }) });
        } else if (value instanceof Ex) {
          checkBound(value);
          if (value.grain !== "row") fail("E-COMBO", "arr.indexOf() value must be a row expression.");
          if (this.rt.kind === "array" && !comparable(item, value.rt)) {
            fail("E-TYPE", `arr.indexOf() value must be comparable with ${name(item)}, not ${name(value.rt)}.`);
          }
          valNode = value.node;
        } else if (value === null) {
          if (item.kind === "any" || !item.text) fail("E-TYPE", "arr.indexOf(null) requires a known scalar array element type.");
          valNode = nullLit(item, "arr.indexOf").node;
        } else {
          valNode = lit(value, item);
        }
        return this.#builtin("arr.indexOf", "array", "an array", UINT64, [valNode]);
      }),
      min: arrExtreme("arr.min"),
      max: arrExtreme("arr.max"),
    });
  }

  /** Map accessors namespace (`map.at`, `map.keys`, `map.values`, `map.contains`, `map.len`). */
  get map(): Readonly<Record<string, (...args: never[]) => Ex>> {
    if (isDeferred(this)) return this.#deferNs("map");
    return freeze({
      at: takes("map.at", 1, (key: unknown) => this.at(key)),
      keys: takes("map.keys", 0, () => this.keys()),
      values: takes("map.values", 0, () => this.#builtin("map.values", "map", "a Map", arrayOf(this.rt.item ?? ANY))),
      contains: takes("map.contains", 1, (key: unknown) => {
        if (this.grain !== "row") fail("E-COMBO", "map.contains applies to a row expression.");
        if (this.rt.kind !== "map" && this.rt.kind !== "any") fail("E-TYPE", `map.contains needs a Map, not ${name(this.rt)}.`);
        const keyRt = this.rt.key ?? ANY;
        let kNode: Node;
        let kNull = false;
        if (key instanceof Placeholder) {
          kNode = freeze({ kind: "param", name: key.name, ...(key.required ? {} : { optional: true }) });
        } else if (key instanceof Ex) {
          checkBound(key);
          if (key.grain !== "row") fail("E-COMBO", "map.contains() key must be a row expression.");
          if (this.rt.kind === "map" && !comparable(keyRt, key.rt)) {
            fail("E-TYPE", `map.contains() key must be comparable with ${name(keyRt)}, not ${name(key.rt)}.`);
          }
          kNode = key.node;
          kNull = key.rt.nullable;
        } else if (this.rt.kind === "any") {
          if (typeof key !== "string" && typeof key !== "number" && typeof key !== "bigint") {
            fail("E-TYPE", `map.contains on a dynamic column takes a string or integer key, not ${typeof key}.`);
          }
          kNode = lit(key, typeof key === "string" ? t.String.rt : t.Int64.rt);
        } else {
          kNode = lit(key, keyRt);
        }
        return this.#builtin("map.contains", "map", "a Map", nullable(BOOL, this.rt.nullable || kNull), [kNode]);
      }),
      len: takes("map.len", 0, () => this.#builtin("map.len", "map", "a Map", UINT64)),
    });
  }

  /** Extracts a typed subcolumn along a dot-separated JSON path (L8-validated). */
  jsonPath(path: unknown, type: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).jsonPath(path, type), "row", ANY);
    if (this.grain !== "row") fail("E-COMBO", "jsonPath applies to a row expression.");
    if (this.rt.kind !== "json" && this.rt.kind !== "string" && this.rt.kind !== "opaque" && this.rt.kind !== "any") {
      fail("E-TYPE", `jsonPath() requires a JSON, String, or opaque column, not ${this.rt.text || this.rt.kind}.`);
    }
    const cleanPath = jsonPathName(path);
    const target = typeSpec(type, "jsonPath");
    const outRt = SCALAR_LIT.test(target.rt.kind) ? nullable(target.rt, true) : target.rt;
    return this.#derive(freeze({ kind: "builtin", name: "jsonPath", args: freeze([this.node]), options: freeze({ path: cleanPath, type: target.text }) }), outRt);
  }

  /** True when the dot-separated identifier path exists in the JSON document (`JSONHas`, L8-validated). */
  jsonHas(path: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).jsonHas(path), "row", BOOL);
    if (this.grain !== "row") fail("E-COMBO", "jsonHas applies to a row expression.");
    if (this.rt.kind !== "json" && this.rt.kind !== "string" && this.rt.kind !== "opaque" && this.rt.kind !== "any") {
      fail("E-TYPE", `jsonHas() requires a JSON, String, or opaque column, not ${this.rt.text || this.rt.kind}.`);
    }
    const cleanPath = jsonPathName(path);
    return this.#derive(freeze({ kind: "builtin", name: "jsonHas", args: freeze([this.node]), options: freeze({ path: cleanPath }) }), nullable(BOOL, this.rt.nullable));
  }

  /** Keys of the JSON object at root or at dot-separated `path` (`JSONExtractKeys`, L8-validated; `[]` when absent or NULL). */
  jsonKeys(path?: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).jsonKeys(path), "row", arrayOf(t.String.rt));
    if (this.grain !== "row") fail("E-COMBO", "jsonKeys applies to a row expression.");
    if (this.rt.kind !== "json" && this.rt.kind !== "string" && this.rt.kind !== "opaque" && this.rt.kind !== "any") {
      fail("E-TYPE", `jsonKeys() requires a JSON, String, or opaque column, not ${this.rt.text || this.rt.kind}.`);
    }
    const options: BuiltinOptions = path === undefined ? {} : { path: jsonPathName(path) };
    return this.#derive(freeze({ kind: "builtin", name: "jsonKeys", args: freeze([this.node]), options: freeze(options) }), arrayOf(t.String.rt));
  }

  /** 1-based positional element lookup on a ClickHouse `Tuple(...)` column (`tupleElement(col, index)`). */
  tupleAt(index: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).tupleAt(index), "row", ANY);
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
    const resRt = outRt.kind === "array" || outRt.kind === "map" ? outRt : nullable(outRt, outRt.nullable || this.rt.nullable);
    return this.#derive(freeze({ kind: "builtin", name: "tupleAt", args: freeze([this.node]), options: freeze({ index }) }), resRt);
  }

  /** Named field lookup on a named ClickHouse `Tuple(a T1, b T2)` column (`tupleElement(col, 'field')`). */
  tupleField(field: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).tupleField(field), "row", ANY);
    if (this.grain !== "row") fail("E-COMBO", "tupleField applies to a row expression.");
    if (this.rt.kind !== "tuple" && this.rt.kind !== "any") {
      fail("E-TYPE", `tupleField() requires a Tuple column, not ${this.rt.text || this.rt.kind}.`);
    }
    const clean = ident(field);
    let outRt: RType = ANY;
    if (this.rt.kind === "tuple") {
      const names = this.rt.elementNames;
      if (!names || !names.some((n) => n !== undefined)) {
        fail("E-TYPE", `tupleField(${JSON.stringify(clean)}) requires a named Tuple, not positional ${this.rt.text}.`, {
          suggestion: "Use tupleAt(1) for positional tuples, or define named fields via t.Tuple({ field: t.Type }).",
        });
      }
      const idx = names.indexOf(clean);
      if (idx < 0) {
        const avail = names.filter((n): n is string => n !== undefined);
        const near = nearest(clean, avail);
        fail("E-NAME", `Tuple ${this.rt.text} has no field ${JSON.stringify(clean)}.`, {
          suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : `Available fields: ${avail.join(", ")}.`,
        });
      }
      outRt = this.rt.elements?.[idx] ?? ANY;
    }
    const resRt = outRt.kind === "array" || outRt.kind === "map" ? outRt : nullable(outRt, outRt.nullable || this.rt.nullable);
    return this.#derive(freeze({ kind: "builtin", name: "tupleField", args: freeze([this.node]), options: freeze({ field: clean }) }), resRt);
  }

  /** The keys of a map, in its order. */
  keys(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).keys(), "row", arrayOf(ANY));
    return this.#builtin("keys", "map", "a Map", arrayOf(nullable(this.rt.key ?? ANY, false)));
  }

  /** A time moved by a length: a fixed length, or a calendar length counted in the column's zone (S15). */
  plus(length: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).plus(length), "row", ANY);
    return this.#moved("plus", length);
  }
  minus(length: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).minus(length), "row", ANY);
    return this.#moved("minus", length);
  }
  /** Last day of the calendar month (`Date` for `Date`, `Date32` for `Date32` or zoned timestamp). */
  lastDayOfMonth(options?: unknown): Ex {
    return takes("lastDayOfMonth", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("lastDayOfMonth", "preserveDate", o))(...(arguments as unknown as never[]));
  }
  /** True when the calendar date is the last day of its month (`toDayOfMonth(addDays(toDate32(...), 1)) = 1`). */
  isEndOfMonth(options?: unknown): Ex {
    return takes("isEndOfMonth", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("isEndOfMonth", "bool", o))(...(arguments as unknown as never[]));
  }
  /** Shifts forward or backward by `n` calendar months (`addMonths`, S15). */
  addMonths(n: unknown, options?: unknown): Ex {
    return (takes("addMonths", this.rt.kind === "date" ? 1 : "2 tz", (off: unknown, o?: unknown) => this.#shiftCalendar("addMonths", off, o)) as (...args: unknown[]) => Ex)(...(arguments as unknown as unknown[]));
  }
  /** Shifts forward or backward by `n` calendar days (`addDays`, S15). */
  addDays(n: unknown, options?: unknown): Ex {
    return (takes("addDays", this.rt.kind === "date" ? 1 : "2 tz", (off: unknown, o?: unknown) => this.#shiftCalendar("addDays", off, o)) as (...args: unknown[]) => Ex)(...(arguments as unknown as unknown[]));
  }
  /** First day of the calendar quarter (`Date` for `Date`, `Date32` for `Date32` or zoned timestamp). */
  startOfQuarter(options?: unknown): Ex {
    return takes("startOfQuarter", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("startOfQuarter", "preserveDate", o))(...(arguments as unknown as never[]));
  }
  /** First day of the calendar month (`Date` for `Date`, `Date32` for `Date32` or zoned timestamp). */
  startOfMonth(options?: unknown): Ex {
    return takes("startOfMonth", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("startOfMonth", "preserveDate", o))(...(arguments as unknown as never[]));
  }
  /** First day of the calendar year (`Date` for `Date`, `Date32` for `Date32` or zoned timestamp). */
  startOfYear(options?: unknown): Ex {
    return takes("startOfYear", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("startOfYear", "preserveDate", o))(...(arguments as unknown as never[]));
  }
  /** ISO Monday start of the calendar week (`Date32`). */
  startOfWeek(options?: unknown): Ex {
    return takes("startOfWeek", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("startOfWeek", "date32", o))(...(arguments as unknown as never[]));
  }
  /** Last day of the calendar month (alias of `lastDayOfMonth`; `Date` for `Date`, `Date32` for `Date32` or zoned timestamp). */
  endOfMonth(options?: unknown): Ex {
    return takes("endOfMonth", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("lastDayOfMonth", "preserveDate", o))(...(arguments as unknown as never[]));
  }
  /** ISO Sunday end of the calendar week (`Date32`). */
  endOfWeek(options?: unknown): Ex {
    return takes("endOfWeek", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("endOfWeek", "date32", o))(...(arguments as unknown as never[]));
  }
  /** Last day of the calendar quarter (`Date32`). */
  endOfQuarter(options?: unknown): Ex {
    return takes("endOfQuarter", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("endOfQuarter", "date32", o))(...(arguments as unknown as never[]));
  }
  /** Last day of the calendar year (Dec 31, `Date32`). */
  endOfYear(options?: unknown): Ex {
    return takes("endOfYear", this.rt.kind === "date" ? 0 : "1 tz", (o?: unknown) => this.#calendar("endOfYear", "date32", o))(...(arguments as unknown as never[]));
  }
  /** Shifts forward or backward by `n` calendar years (`addYears`, S15). */
  addYears(n: unknown, options?: unknown): Ex {
    return (takes("addYears", this.rt.kind === "date" ? 1 : "2 tz", (off: unknown, o?: unknown) => this.#shiftCalendar("addYears", off, o)) as (...args: unknown[]) => Ex)(...(arguments as unknown as unknown[]));
  }
  /** Shifts forward or backward by `n` calendar weeks (`addWeeks`, S15). */
  addWeeks(n: unknown, options?: unknown): Ex {
    return (takes("addWeeks", this.rt.kind === "date" ? 1 : "2 tz", (off: unknown, o?: unknown) => this.#shiftCalendar("addWeeks", off, o)) as (...args: unknown[]) => Ex)(...(arguments as unknown as unknown[]));
  }

  // ---- reductions: offered on row expressions --------------------------------
  /** Counts non-NULL values. The free function `count()` counts rows (S3). */
  count(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).count(), "agg", UINT64);
    return this.#reduce("count", UINT64);
  }
  /** Exact unless `approx` (S11). */
  nunique(options?: { approx?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).nunique(options), "agg", UINT64);
    return this.#reduce("nunique", UINT64, approx(options));
  }
  /** 0 for no rows; with `minCount`, NULL below that many values (S4). */
  sum(options?: { minCount?: unknown }): Ex {
    if (isDeferred(this)) {
      const hasOpt = arguments.length > 0;
      return defer((s) => (hasOpt ? resolveDeferred(this, s).sum(options) : resolveDeferred(this, s).sum()), "agg", ANY);
    }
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
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).sumOrNull(), "agg", ANY);
    if (this.rt.kind === "bool") fail("E-TYPE", "sumOrNull() requires a numeric column, not Bool.");
    return this.sum({ minCount: 1 });
  }
  /** The first and the last value in the order given, or in the frame's own (S1). */
  first(options?: { orderBy?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).first(options), "agg", aggRt(this.rt));
    return this.#reduce("first", aggRt(this.rt), ordered(options, "first"));
  }
  last(options?: { orderBy?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).last(options), "agg", aggRt(this.rt));
    return this.#reduce("last", aggRt(this.rt), ordered(options, "last"));
  }
  /** Value at the row maximizing `by` (single comparable key, priority tuple, or sort-key specs). */
  argMax(...by: readonly unknown[]): Ex { return this.#argBy("argMax", by); }
  /** Value at the row minimizing `by` (single comparable key, priority tuple, or sort-key specs). */
  argMin(...by: readonly unknown[]): Ex { return this.#argBy("argMin", by); }
  /** Collects non-NULL values into a non-nullable `Array(T)` (`[]` on empty/all-NULL; decision 0177). */
  groupArray(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).groupArray(), "agg", arrayOf(nullable(this.rt, false)));
    return this.#reduce("groupArray", arrayOf(nullable(this.rt, false)));
  }
  /** Collects distinct non-NULL values into a non-nullable `Array(T)` under S5 equality (decision 0177). */
  groupUniqArray(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).groupUniqArray(), "agg", arrayOf(nullable(this.rt, false)));
    return this.#reduce("groupUniqArray", arrayOf(nullable(this.rt, false)));
  }
  /** Top `k` most frequent non-NULL values as `Array(T)` (ClickHouse `topK(k[, loadFactor])`; `[]` on empty/all-NULL groups, decision 0193). */
  topK(k: unknown, options?: { loadFactor?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).topK(k, options), "agg", arrayOf(nullable(this.rt, false)));
    const n = natural(k, "topK() k", 1);
    const opt = options === undefined ? {} : given(options, "topK", "loadFactor");
    const lf = opt["loadFactor"] === undefined ? undefined : natural(opt["loadFactor"], "topK() loadFactor", 1);
    return this.#reduce("topK", arrayOf(nullable(this.rt, false)), { n, ...(lf !== undefined ? { loadFactor: lf } : {}) });
  }
  /** Concatenates non-NULL string or Enum values with `sep`; NULL on empty or all-NULL groups (S3, S4, decision 0177). */
  stringAgg(sep: unknown): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).stringAgg(sep), "agg", nullable(t.String.rt));
    if (this.rt.kind !== "string" && this.rt.kind !== "enum" && this.rt.kind !== "any") {
      fail("E-TYPE", `stringAgg() requires a String or Enum expression, not ${name(this.rt)}.`);
    }
    if (typeof sep !== "string" || illFormed(sep)) {
      fail("E-TYPE", "stringAgg() separator must be a valid UTF-8 string.");
    }
    return this.#reduce("stringAgg", nullable(t.String.rt), { sep });
  }
  /** Arbitrary non-NULL value from the group or window (ClickHouse `anyOrNull`; decision 0177). */
  any(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).any(), "agg", aggRt(this.rt));
    return this.#reduce("any", aggRt(this.rt));
  }
  /** Arbitrary last non-NULL value from the group or window (ClickHouse `anyLastOrNull`; decision 0177). */
  anyLast(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).anyLast(), "agg", aggRt(this.rt));
    return this.#reduce("anyLast", aggRt(this.rt));
  }
  /** The value `n` rows earlier in the partition's order; a negative `n` looks ahead. Optional `default` fills only out-of-bounds edges and supports untyped `param()` and lossless numeric widening (decisions 0189, 0219). */
  shift(n: unknown = 1, options?: unknown, extra?: unknown): Ex {
    const opt = extractPartitionOptions(options, "shift", true, extra);
    if (isDeferred(this) || (opt.hasDefault && isDeferred(opt.defaultVal))) {
      return defer(
        (s) =>
          resolveDeferred(this, s).shift(
            n,
            opt.hasDefault
              ? { ...(opt.hasBy ? { by: opt.by } : {}), ...(opt.orderBy !== undefined ? { orderBy: opt.orderBy } : {}), default: resolveDeferred(opt.defaultVal, s) }
              : opt.hasBy || opt.orderBy !== undefined
                ? { ...(opt.hasBy ? { by: opt.by } : {}), ...(opt.orderBy !== undefined ? { orderBy: opt.orderBy } : {}) }
                : undefined,
          ),
        "row",
        nullable(this.rt),
      );
    }
    if (this.grain !== "row") fail("E-COMBO", "shift() can only be called on a row expression.");
    if (!Number.isSafeInteger(n)) fail("E-TYPE", `shift() requires an integer row offset, got ${String(n)}.`);
    const offset = (n as number) + 0;
    const byNodes = keys(opt.by);
    const orderNodes = order(opt.orderBy);
    const node: Node = freeze({ kind: "shift", arg: this.node, n: offset, by: byNodes, orderBy: orderNodes });
    if (!opt.hasBy) OMITTED_BY.add(node);
    const shifted = this.#derive(node, nullable(this.rt));
    if (!opt.hasDefault || opt.defaultVal === null) return shifted;
    if (opt.defaultVal instanceof Placeholder) {
      checkBound(this);
      if (this.rt === UNKNOWN) {
        fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
          suggestion: "Declare its return type with .as(type).",
        });
      }
      if (!this.rt.nullable && this.rt.kind !== "any") {
        return shifted.fillNull(opt.defaultVal);
      }
      const pNode: Node = freeze({ kind: "param", name: opt.defaultVal.name, ...(opt.defaultVal.required ? {} : { optional: true }) });
      const markerNode: Node = freeze({ kind: "shift", arg: lit(1, t.UInt8.rt), n: offset, by: byNodes, orderBy: orderNodes });
      if (!opt.hasBy) OMITTED_BY.add(markerNode);
      const isOob: Node = freeze({ kind: "unary", op: "IS_NULL", arg: markerNode });
      const outRt = this.rt.kind === "any" ? ANY : nullable(this.rt, this.rt.nullable);
      return this.#derive(freeze({ kind: "case", branches: freeze([freeze([isOob, pNode] as const)]), otherwise: shifted.node }), outRt);
    }
    const rhs = this.#operand(opt.defaultVal);
    let baseOut: RType;
    if (this.rt.kind === "any") {
      baseOut = rhs.rt;
    } else if (rhs.rt.kind === "any" || rhs.rt.text === this.rt.text) {
      baseOut = this.rt;
    } else if (isNumeric(this.rt) && isNumeric(rhs.rt)) {
      const merged = fullKeyType(this.rt, rhs.rt);
      if (typeof merged === "string") {
        fail("E-TYPE", `shift({ default }) requires a value of type ${name(this.rt)}, not ${name(rhs.rt)}.`, {
          suggestion: merged
            .replaceAll("full outer join", "shift({ default })")
            .replaceAll("full join", "shift({ default })")
            .replaceAll("before the join", "before shift()"),
        });
      }
      baseOut = merged;
    } else {
      fail("E-TYPE", `shift({ default }) requires a value of type ${name(this.rt)}, not ${name(rhs.rt)}.`);
    }
    if (!this.rt.nullable && this.rt.kind !== "any") {
      return shifted.fillNull(rhs);
    }
    const markerNode: Node = freeze({ kind: "shift", arg: lit(1, t.UInt8.rt), n: offset, by: byNodes, orderBy: orderNodes });
    if (!opt.hasBy) OMITTED_BY.add(markerNode);
    const isOob: Node = freeze({ kind: "unary", op: "IS_NULL", arg: markerNode });
    const outRt = this.rt.kind === "any" ? nullable(rhs.rt, true) : nullable(baseOut, this.rt.nullable || rhs.rt.nullable);
    return this.#derive(freeze({ kind: "case", branches: freeze([freeze([isOob, rhs.node] as const)]), otherwise: shifted.node }), outRt);
  }
  /** Causal backward alias for `shift(n, options)` (`n >= 0`, default `1`, decisions 0189, 0219). */
  lag(n: unknown = 1, options?: unknown, extra?: unknown): Ex {
    const opt = extractPartitionOptions(options, "lag", true, extra);
    if (isDeferred(this) || (opt.hasDefault && isDeferred(opt.defaultVal))) {
      return defer(
        (s) =>
          resolveDeferred(this, s).lag(
            n,
            opt.hasDefault
              ? { ...(opt.hasBy ? { by: opt.by } : {}), ...(opt.orderBy !== undefined ? { orderBy: opt.orderBy } : {}), default: resolveDeferred(opt.defaultVal, s) }
              : opt.hasBy || opt.orderBy !== undefined
                ? { ...(opt.hasBy ? { by: opt.by } : {}), ...(opt.orderBy !== undefined ? { orderBy: opt.orderBy } : {}) }
                : undefined,
          ),
        "row",
        nullable(this.rt),
      );
    }
    if (this.grain !== "row") fail("E-COMBO", "lag() can only be called on a row expression.");
    if (!Number.isSafeInteger(n) || (n as number) < 0) {
      fail("E-TYPE", `lag() requires a non-negative integer row offset >= 0, got ${String(n)}.`, {
        ...(typeof n === "number" && Number.isSafeInteger(n) && n < 0 ? { suggestion: `Use lead(${-n}) to look forward.` } : {}),
      });
    }
    return this.shift(n, options, extra);
  }
  /** Forward look-ahead alias for `shift(-n, options)` (`n >= 0`, default `1`; flagged by `checkCausal`, decisions 0189, 0219). */
  lead(n: unknown = 1, options?: unknown, extra?: unknown): Ex {
    const opt = extractPartitionOptions(options, "lead", true, extra);
    if (isDeferred(this) || (opt.hasDefault && isDeferred(opt.defaultVal))) {
      return defer(
        (s) =>
          resolveDeferred(this, s).lead(
            n,
            opt.hasDefault
              ? { ...(opt.hasBy ? { by: opt.by } : {}), ...(opt.orderBy !== undefined ? { orderBy: opt.orderBy } : {}), default: resolveDeferred(opt.defaultVal, s) }
              : opt.hasBy || opt.orderBy !== undefined
                ? { ...(opt.hasBy ? { by: opt.by } : {}), ...(opt.orderBy !== undefined ? { orderBy: opt.orderBy } : {}) }
                : undefined,
          ),
        "row",
        nullable(this.rt),
      );
    }
    if (this.grain !== "row") fail("E-COMBO", "lead() can only be called on a row expression.");
    if (!Number.isSafeInteger(n) || (n as number) < 0) {
      fail("E-TYPE", `lead() requires a non-negative integer row offset >= 0, got ${String(n)}.`, {
        ...(typeof n === "number" && Number.isSafeInteger(n) && n < 0 ? { suggestion: `Use lag(${-n}) to look backward.` } : {}),
      });
    }
    return this.shift(-(n as number), options, extra);
  }
  /** This row less the one `n` rows earlier. */
  diff(n?: unknown, options?: unknown): Ex {
    extractPartitionOptions(options, "diff", false);
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).diff(n, options), "row", ANY);
    return this.sub(this.shift(n, options));
  }
  /**
   * `(x − prev) / prev`, where `prev` is the value `n` rows earlier, as a `Float64`. The difference is exact where
   * `x − prev` is, so the quotient rounds once. A decimal quotient would be a decimal (S13), so for a decimal each
   * side of the division is a `Float64` first.
   */
  pctChange(n?: unknown, options?: unknown): Ex {
    extractPartitionOptions(options, "pctChange", false);
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).pctChange(n, options), "row", nullable(FLOAT));
    if (!isNumeric(this.rt)) fail("E-TYPE", `pctChange() requires a numeric expression, not ${name(this.rt)}.`);
    const prev = this.shift(n, options);
    const change = this.sub(prev);
    return this.rt.kind === "decimal" ? change.cast(t.Float64).div(prev.cast(t.Float64)) : change.div(prev);
  }
  /** NULL for no rows (S4). The mean of a decimal is a decimal, at the widest precision of its size, with the places of its input (S13). */
  mean(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).mean(), "agg", nullable(FLOAT));
    if (!isNumeric(this.rt) && this.rt.kind !== "bool") fail("E-TYPE", `mean() requires a numeric or Bool expression, not ${this.rt.text}.`);
    return this.#reduce("mean", nullable(this.rt.kind === "decimal" ? sumType(this.rt) : FLOAT));
  }
  /** Over the values that are not NaN, and NaN when there is nothing else (S3). A type with no order has neither (contracts: types.json). */
  min(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).min(), "agg", nullable(this.rt));
    return this.#reduce("min", rankedType(this.rt, "min"));
  }
  max(): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).max(), "agg", nullable(this.rt));
    return this.#reduce("max", rankedType(this.rt, "max"));
  }
  /** R-7 interpolation, exact unless `approx` (S11, O-5). */
  quantile(p: number, options?: { approx?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).quantile(p, options), "agg", nullable(FLOAT));
    const opt = approx(options);
    if (!isNumeric(this.rt)) fail("E-TYPE", `quantile() requires a numeric expression, not ${this.rt.text}.`);
    if (typeof p !== "number" || !(p >= 0 && p <= 1)) fail("E-TYPE", `Quantile level p must be between 0 and 1, got ${String(p)}.`);
    return this.#reduce("quantile", nullable(FLOAT), { p: String(p), ...opt });
  }
  /** Multiple quantiles in one pass (R-7 interpolation, exact unless `approx`; `[]` on empty/all-NULL groups, S11, decision 0193). */
  quantiles(levels: unknown, options?: { approx?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).quantiles(levels, options), "agg", arrayOf(FLOAT));
    const opt = approx(options);
    if (!isNumeric(this.rt)) fail("E-TYPE", `quantiles() requires a numeric expression, not ${this.rt.text}.`);
    if (!Array.isArray(levels) || levels.length === 0) fail("E-TYPE", "quantiles() requires a non-empty array of quantile levels in [0, 1].");
    const ps = levels.map((lv) => {
      if (typeof lv !== "number" || !(lv >= 0 && lv <= 1)) fail("E-TYPE", `Quantile level must be between 0 and 1, got ${String(lv)}.`);
      return String(lv + 0);
    });
    return this.#reduce("quantiles", arrayOf(FLOAT), { ps: freeze(ps), ...opt });
  }
  median(options?: { approx?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).median(options), "agg", nullable(FLOAT));
    return this.quantile(0.5, options);
  }
  /** Sample statistics unless `ddof: 0`; NULL for fewer than ddof + 1 values (S12). */
  std(options?: { ddof?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).std(options), "agg", nullable(FLOAT));
    return this.#stat("std", ddof(options));
  }
  var(options?: { ddof?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).var(options), "agg", nullable(FLOAT));
    return this.#stat("var", ddof(options));
  }
  cov(other: unknown, options?: { ddof?: unknown }): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).cov(resolveDeferred(other, s), options), "agg", nullable(FLOAT));
    return this.#stat("cov", ddof(options), other);
  }
  corr(other: unknown): Ex {
    if (isDeferred(this) || isDeferred(other)) return defer((s) => resolveDeferred(this, s).corr(resolveDeferred(other, s)), "agg", nullable(FLOAT));
    return this.#stat("corr", {}, other);
  }
  /**
   * Σ(x·w) / Σw in `Float64` from the values as `Float64` (S11, §17): the owner's ruling, decision 0041. Exact sums of integers
   * are written out, `x.widen().mul(w.widen()).sum().div(w.widen().sum())`. Of a decimal it stays a decimal (S13): the exact sum
   * of the products over the exact sum of the weights, as a decimal quotient with the places of the value. Its weight is a
   * decimal or an integer; a float beside a decimal is one side to cast, as in a comparison (S27).
   */
  wavg(weight: unknown): Ex {
    if (isDeferred(this) || isDeferred(weight)) return defer((s) => resolveDeferred(this, s).wavg(resolveDeferred(weight, s)), "agg", nullable(FLOAT));
    const by = row(weight, "The second argument of wavg");
    if (this.rt.kind !== "decimal" || !numbers("wavg", this.rt, by.rt)) return this.#stat("wavg", {}, by);
    if (by.rt.kind === "float") fail("E-TYPE", `wavg() on Decimal (${name(this.rt)}) requires a Decimal or integer weight, not ${name(by.rt)} (S13).`, { suggestion: castOneSide(this.rt, by.rt)! });
    // The products are exact, so their places have to fit the digits there are.
    arithmeticType("MUL", this.rt, by.rt);
    return this.#reduce("wavg", nullable(decimalResult(this.rt.scale ?? 0, "wavg", this.rt, by.rt)), {}, by.node);
  }
  ewm(options: { halflife?: unknown; orderBy?: unknown }): Ex {
    if (isDeferred(this)) return defer((s) => resolveDeferred(this, s).ewm(options), "agg", nullable(FLOAT));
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
    const nextNode: Node = freeze({ ...this.node, where: condition });
    preserveOmittedOn(this.node, nextNode);
    return this.#derive(nextNode, this.rt);
  }
  distinct(): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).distinct(), "agg", this.rt);
    if (this.node.kind !== "agg") return fail("E-COMBO", "distinct() can only be applied to a single aggregate reduction.");
    if (RANKED.test(this.node.kernel)) return fail("E-COMBO", `${this.node.kernel}() is a ranking function and does not support distinct() (spec §5.3).`, { suggestion: "Use denseRank() to assign consecutive ranks across distinct values." });
    // The reduction over the distinct values of its argument, or the distinct tuples of its arguments, under S5's equality (decision 0041).
    if (this.node.args.length === 0) return fail("E-COMBO", "count() with no argument counts rows and cannot use distinct().", { suggestion: "Count distinct values of a column with r.x.nunique() or r.x.count().distinct()." });
    // A distinct value stands in many rows, so it has no one place in an order (decision 0058).
    if (ORDERED.test(this.node.kernel) || /^(argMax|argMin|any|anyLast|windowFunnel)$/.test(this.node.kernel)) return fail("E-COMBO", `${this.node.kernel}() depends on row order and cannot be combined with distinct() (spec §5.3).`, { suggestion: `Call ${this.node.kernel}() without distinct(), or deduplicate rows with frame.distinct() before aggregating.` });
    if (this.node.kernel === "groupUniqArray") return fail("E-COMBO", "groupUniqArray() already deduplicates values and cannot be combined with distinct() (spec §5.3).", { suggestion: "Call groupUniqArray() without distinct()." });
    if (this.node.kernel === "topK") return fail("E-COMBO", "topK() ranks values by frequency and cannot be combined with distinct() (spec §5.3).", { suggestion: "Call topK() without distinct(), or use groupUniqArray() for distinct values." });
    // Over distinct pairs the exact sums have no lowering yet: the server's sums take distinct values, not distinct pairs.
    if (this.node.kernel === "wavg" && this.rt.kind === "decimal") notYet("wavg of a Decimal under distinct (S13)");
    return this.#derive(freeze({ ...this.node, distinct: true }), this.rt);
  }

  // ---- scopes: a reduction, or a composite of them, becomes a row expression (S21) ----
  /**
   * A sliding window, over elapsed time on one column or over a count of rows (trailing, centered, or forward-looking;
   * decision 0193). `minPeriods` is 0 unless given, and always written: a window is a set of rows, and a reduction over it
   * gives what S4 gives over those rows.
   */
  roll(options: unknown): Ex {
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).roll(options), "row", aggRt(this.rt));
    const all = isWindowSpec(options)
      ? ({ ...options } as Record<string, unknown>)
      : given(options, "roll", "window", "on", "closed", "rows", "orderBy", "preceding", "following", "by", "minPeriods", "support");
    const frame = buildRollFrame(all, "roll");
    const scope: Scope = { kind: "roll", by: keys(all["by"]), frame, minPeriods: natural(all["minPeriods"] ?? 0, "minPeriods"), support: support(all) };
    if (all["by"] === undefined) OMITTED_BY.add(scope);
    return this.#scope(scope, nullable(this.rt));
  }
  cum(options?: unknown): Ex {
    const opt = extractPartitionOptions(options, "cum", false);
    if (isDeferred(this)) return defer((scope) => resolveDeferred(this, scope).cum(options), "row", this.rt);
    const scope: Scope = { kind: "cum", by: keys(opt.by), orderBy: order(opt.orderBy), support: support(opt) };
    if (!opt.hasBy) OMITTED_BY.add(scope);
    return this.#scope(scope);
  }
  over(options?: unknown): Ex {
    if (isDeferred(this)) {
      const outRt = isWindowSpec(options) && isRollingSpec(options) ? aggRt(this.rt) : this.rt;
      return defer((scope) => resolveDeferred(this, scope).over(options), "row", outRt);
    }
    if (isWindowSpec(options)) {
      if (isRollingSpec(options)) return this.roll(options);
      if (this.grain !== "agg") fail("E-COMBO", "over() can only be applied to an aggregate reduction.");
      const wOrder = options.orderBy !== undefined ? order(options.orderBy) : [];
      const body = wOrder.length ? this.#derive(withOrder(this.node, wOrder, [], undefined, false), this.rt) : this;
      return body.#scope({ kind: "over", by: keys(options.by), support: support(options) });
    }
    const opt = options === undefined ? {} : given(options, "over", "by", "support");
    return this.#scope({ kind: "over", by: keys(opt["by"]), support: support(opt) });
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

  /** An expression of the same grain, a literal or agg-neutral scalar subquery beside an agg, or a literal of this expression's type. */
  #operand(other: unknown): Ex {
    checkBound(this);
    if (this.rt === UNKNOWN) fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", { suggestion: "Declare its return type with .as(type)." });
    if (other instanceof Ex) {
      checkBound(other);
      if (other.grain !== this.grain) {
        if ((this.grain === "agg" && isAggCompatible(other.node)) || (other.grain === "agg" && isAggCompatible(this.node))) {
          return other;
        }
        fail("E-COMBO", "Cannot mix an aggregate reduction with a row expression; attach a window scope (.over(), .cum(), or .roll()) to the reduction first.");
      }
      return other;
    }
    if (other instanceof Placeholder) fail("E-PARAM", `Parameter ${JSON.stringify(other.name)} requires an explicit type outside comparisons: param(name, type).`);
    if (other === null || other === undefined) fail("E-TYPE", "NULL is tested with isNull(), never compared.");
    return new Ex(lit(other, this.rt), this.grain, nullable(this.rt, false), false);
  }

  #compare(op: BinOp, other: unknown): Ex {
    const nullSafe = op === "EQ_NULL_SAFE";
    if (other instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: other.name, ...(other.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: node }), nullSafe ? BOOL : nullable(BOOL, this.rt.nullable || tupleHasNullable(this.rt)));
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
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(
      freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }),
      nullSafe ? BOOL : nullable(BOOL, this.rt.nullable || rhs.rt.nullable || tupleHasNullable(this.rt) || tupleHasNullable(rhs.rt)),
      outGrain,
    );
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
    const rhs = typeof other === "boolean" ? new Ex(lit(other, BOOL), this.grain, BOOL, false) : other;
    if (!(rhs instanceof Ex) || !isBool(rhs.rt)) return fail("E-TYPE", `${op.toLowerCase()}() requires a boolean expression.`);
    if (rhs.grain !== this.grain && !((this.grain === "agg" && isAggCompatible(rhs.node)) || (rhs.grain === "agg" && isAggCompatible(this.node)))) {
      fail("E-COMBO", "Cannot mix an aggregate reduction with a row expression.");
    }
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), nullable(BOOL, this.rt.nullable || rhs.rt.nullable), outGrain);
  }

  #arith(op: Arith, other: unknown): Ex {
    const rhs = this.#operand(other);
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), arithmeticType(op, this.rt, rhs.rt), outGrain);
  }

  #reduce(kernel: Kernel, rt: RType, options: Options = {}, ...more: readonly Node[]): Ex {
    if (this.grain !== "row") fail("E-COMBO", `Cannot call ${kernel}() on an aggregate reduction (nested aggregations are not allowed).`);
    return this.#derive(freeze({ kind: "agg", kernel, args: freeze([this.node, ...more]), options: freeze(options), where: null, distinct: false }), rt, "agg");
  }

  #argBy(kernel: "argMax" | "argMin", rawArgs: readonly unknown[]): Ex {
    if (rawArgs.length === 0 || (rawArgs.length === 1 && rawArgs[0] === undefined)) {
      fail("E-TYPE", `${kernel}() needs a key.`);
    }
    const items: readonly unknown[] = rawArgs.length === 1 && Array.isArray(rawArgs[0])
      ? rawArgs[0]
      : rawArgs.some(Array.isArray)
        ? fail("E-TYPE", `${kernel}() expects either a single array of keys or variadic keys, not nested arrays.`)
        : rawArgs;
    if (items.length === 0) fail("E-TYPE", `${kernel}() needs a key.`);
    const isSortSpec = (x: unknown): x is { readonly by?: unknown } =>
      x !== null && typeof x === "object" && !(x instanceof Ex) && !Array.isArray(x);
    if (items.some((x) => typeof x === "string" || (isSortSpec(x) && typeof x.by === "string"))) {
      fail("E-TYPE", `${kernel}() keys must be expressions or expression sort specs (e.g. r.ts.desc()), not column name strings.`);
    }
    if (isDeferred(this) || items.some((x) => isDeferred(x) || (isSortSpec(x) && isDeferred(x.by)))) {
      const frozen = freeze([...items]);
      return defer(
        (s) => {
          const resolved = frozen.map((x) =>
            isSortSpec(x) ? freeze({ ...(x as Record<string, unknown>), by: resolveDeferred(x.by, s) }) : resolveDeferred(x, s),
          );
          return (resolveDeferred(this, s) as Ex)[kernel](resolved);
        },
        "agg",
        aggRt(this.rt),
      );
    }
    const hasSortSpec = items.some(isSortSpec);
    if (rawArgs.length > 1 && !hasSortSpec) {
      fail("E-TYPE", `${kernel}() takes a single key, a tuple [k1, k2], or sort-key specs (k1.asc(), k2.desc()); wrap multiple bare keys in an array.`);
    }
    if (!hasSortSpec) {
      return this.#reduce(kernel, aggRt(this.rt), {}, ...items.map((x) => {
        const ex = row(x, `${kernel} key`);
        if (/^(array|map|json|tuple|opaque)$/.test(ex.rt.kind)) fail("E-TYPE", `${kernel}() key: ${name(ex.rt)}.`);
        return ex.node;
      }));
    }
    const sortKeys = freeze(items.map((x) => {
      const key = sortKey(x);
      const target = x instanceof Ex ? x : isSortSpec(x) ? x.by : undefined;
      if (target instanceof Ex && /^(array|map|json|tuple|opaque)$/.test(target.rt.kind)) {
        fail("E-TYPE", `${kernel}() key: ${name(target.rt)}.`);
      }
      return key;
    }));
    sortKeys.forEach((key, i) => {
      const raw = items[i];
      const by = raw instanceof Ex ? raw : isSortSpec(raw) ? raw.by : undefined;
      if (key.dir === sortKeys[0]!.dir || !(by instanceof Ex) || TURNS.test(by.rt.kind) || by.rt.text === "IPv4") return;
      notYet(
        `Compiling ${kernel}() with mixed sort directions (column of type ${by.rt.text || "unknown"} opposes the first key's direction)`,
        "Use the same sort direction for that key as the first key, or reverse all keys (argMax descending equals argMin ascending).",
      );
    });
    return this.#reduce(kernel, aggRt(this.rt), { orderBy: sortKeys });
  }

  /** A statistical kernel: numbers in, `Float64` out, NULL over no rows. */
  #stat(kernel: Kernel, options: Options, ...others: readonly unknown[]): Ex {
    const more = others.map((other) => row(other, `The second argument of ${kernel}`));
    return this.#reduce(kernel, numbers(kernel, this.rt, ...more.map((ex) => ex.rt)) ? nullable(FLOAT) : ANY, options, ...more.map((ex) => ex.node));
  }

  #float(op: "IS_NAN" | "NAN_TO_NULL" | "IS_FINITE" | "IS_INFINITE" | "FINITE_OR_NULL", what: string): Node {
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
    const outGrain: Grain = this.grain === "agg" || rhs.grain === "agg" ? "agg" : "row";
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), known ? nullable(this.rt) : ANY, outGrain);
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

  /** Calendar period-boundary helpers (`lastDayOfMonth`, `isEndOfMonth`, `startOfQuarter`, `startOfMonth`, `startOfYear`, `startOfWeek`, `endOfWeek`, `endOfQuarter`, `endOfYear`). */
  #calendar(
    name: "lastDayOfMonth" | "isEndOfMonth" | "startOfQuarter" | "startOfMonth" | "startOfYear" | "startOfWeek" | "endOfWeek" | "endOfQuarter" | "endOfYear",
    mode: "bool" | "preserveDate" | "date32",
    options?: unknown,
  ): Ex {
    if (isDeferred(this)) {
      return defer(
        (s) => {
          const resolved = resolveDeferred(this, s) as unknown as Record<string, (...a: unknown[]) => Ex>;
          return options === undefined ? resolved[name]!() : resolved[name]!(options);
        },
        "row",
        mode === "bool" ? BOOL : t.Date32.rt,
      );
    }
    if (this.grain !== "row") fail("E-COMBO", `${name} applies to a row expression.`);
    if (this.rt.kind !== "date" && this.rt.kind !== "time" && this.rt.kind !== "any") {
      fail("E-TYPE", `${name} needs a date or a time, not ${this.rt.text || this.rt.kind}.`);
    }
    if (this.rt.kind === "date") {
      if (options !== undefined) {
        const opts = given(options, name, "tz");
        if (opts.tz !== undefined) {
          fail("E-TYPE", `${name}() on ${this.rt.text} cannot take tz: dates have no time zone.`, {
            suggestion: `Call ${name}() with no arguments on a Date or Date32.`,
          });
        }
        fail("E-TYPE", `${name}() on ${this.rt.text} takes no options.`);
      }
      const outRt = mode === "bool" ? BOOL : mode === "preserveDate" && this.rt.text === "Date" ? t.Date.rt : t.Date32.rt;
      return this.#builtin(name, "time", "a date or a time", outRt);
    }
    const { tz } = given(options, name, "tz");
    if (tz === undefined && this.rt.kind === "time" && zoneOf(this.rt) === undefined) {
      fail("E-TYPE", `${name}() requires a time zone, but ${this.rt.text} has none (S15).`, { suggestion: 'Pass a time zone, such as { tz: "UTC" }.' });
    }
    const outRt = mode === "bool" ? BOOL : t.Date32.rt;
    return this.#builtin(name, "time", "a date or a time", outRt, [], tz !== undefined ? { tz: tzName(tz) } : {});
  }

  /** Integer calendar shifts (`addMonths`, `addDays`, `addYears`, `addWeeks`) accepting literals, parameters, or <=64-bit integer row expressions. */
  #shiftCalendar(method: "addMonths" | "addDays" | "addYears" | "addWeeks", offset: unknown, options?: unknown): Ex {
    if (isDeferred(this) || isDeferred(offset)) {
      return defer(
        (s) => {
          const resolved = resolveDeferred(this, s) as unknown as Record<string, (...a: unknown[]) => Ex>;
          const off = resolveDeferred(offset, s);
          return options === undefined ? resolved[method]!(off) : resolved[method]!(off, options);
        },
        "row",
        ANY,
      );
    }
    if (this.grain !== "row") fail("E-COMBO", `${method} applies to a row expression.`);
    if (this.rt.kind !== "date" && this.rt.kind !== "time" && this.rt.kind !== "any") {
      fail("E-TYPE", `${method} needs a date or a time, not ${this.rt.text || this.rt.kind}.`);
    }
    if (this.rt.kind === "date") {
      if (options !== undefined) {
        const opts = given(options, method, "tz");
        if (opts.tz !== undefined) {
          fail("E-TYPE", `${method}() on ${this.rt.text} cannot take tz: dates have no time zone.`, {
            suggestion: `Call ${method}(n) with no options on a Date or Date32.`,
          });
        }
        fail("E-TYPE", `${method}() on ${this.rt.text} takes no options.`);
      }
    }
    const tzOpt = this.rt.kind === "date" ? undefined : given(options, method, "tz").tz;
    if (this.rt.kind === "time" && tzOpt === undefined && zoneOf(this.rt) === undefined) {
      fail("E-TYPE", `${method}() requires a time zone, but ${this.rt.text} has none (S15).`, { suggestion: 'Pass a time zone, such as { tz: "UTC" }.' });
    }
    let argNode: Node;
    let argNull = false;
    if (typeof offset === "number" || typeof offset === "bigint") {
      argNode = lit(offset, t.Int64.rt);
    } else if (offset instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: offset.name, type: "Int64", ...(offset.required ? {} : { optional: true as const }) });
      nodeType.set(node, t.Int64.rt);
      argNode = node;
    } else if (offset instanceof Ex) {
      checkBound(offset);
      if (offset.grain !== "row") fail("E-COMBO", `${method}() offset must be a row expression.`);
      if (offset.rt.kind !== "int" && offset.rt.kind !== "any") {
        fail("E-TYPE", `${method}() expects an integer literal, integer parameter, or integer expression, not ${name(offset.rt)}.`);
      }
      if (offset.rt.kind === "int" && (offset.rt.bits ?? 64) > 64) {
        fail("E-TYPE", `${method}() does not support ${name(offset.rt)} offsets wider than 64 bits.`);
      }
      argNode = offset.node;
      argNull = offset.rt.nullable;
    } else {
      return fail("E-TYPE", `${method}() expects an integer literal, integer parameter, or integer expression, not ${typeof offset}.`);
    }
    return this.#builtin(method, "time", "a date or a time", nullable(this.rt, this.rt.nullable || argNull), [argNode], tzOpt !== undefined ? { tz: tzName(tzOpt) } : {});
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

  [DENO_INSPECT](): string {
    return formatExprSummary(this);
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(formatExprSummary(this));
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

export { isBool, SCALAR_LIT } from "./types.ts";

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
  if (value === null || value === undefined) return;
  if (rt.kind === "float" && value === "NaN") {
    fail("E-TYPE", `${what} is NaN; comparisons with NaN are always false (or always true for ne) (S27).`, { suggestion: "Test NaN with isNaN()." });
  }
  if (rt.kind === "array" && rt.item && Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) noNaN(value[i], rt.item, `${what}[${i}]`);
    return;
  }
  if (rt.kind === "tuple" && rt.elements && Array.isArray(value)) {
    for (let i = 0; i < rt.elements.length; i++) {
      const label = rt.elementNames?.[i] ? `${what}.${rt.elementNames[i]}` : `${what}[${i}]`;
      noNaN(value[i], rt.elements[i]!, label);
    }
    return;
  }
  if (rt.kind === "map" && rt.key && rt.item && Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const entry = value[i];
      if (!Array.isArray(entry)) continue;
      noNaN(entry[0], rt.key, `${what} key[${i}]`);
      noNaN(entry[1], rt.item, `${what} value[${i}]`);
    }
  }
}

/** A literal of type `rt` that a comparison or a list holds. */
const compared = (node: Node, rt: RType): Node => {
  if (node.kind === "lit") noNaN(node.value, rt, "A literal compared");
  return node;
};


/** A literal node of type `rt`, validated (S23, S25). */
export function lit(value: unknown, rt: RType, what?: string): Node {
  // A type with no text, such as that of `ago()`, is not one a literal can be given.
  const node: Node = freeze({ kind: "lit", type: rt.text, value: canonical(value, rt.text || rt.kind === "opaque" ? rt : ANY, what) });
  nodeType.set(node, nullable(rt, false));
  return node;
}

/** The type of what a server function or a raw fragment gives, which only the server knows: opaque until `.as(type)` (§5.5, §6.2). */
export const UNKNOWN: RType = freeze({ kind: "opaque", nullable: true, text: "" });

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

/** Choose a ClickHouse Decimal(P, S) type spec that losslessly holds `v` (S23). */
function decimalLiteralSpec(v: { readonly unscaled: bigint; readonly scale: number }): TypeSpecImpl {
  const digits = (v.unscaled < 0n ? -v.unscaled : v.unscaled).toString().length;
  const minP = Math.max(digits, v.scale + 1, 1);
  if (minP > 76) fail("E-TYPE", `${formatDecimal(v.unscaled, v.scale)} exceeds the 76-digit maximum precision of ClickHouse Decimal256 (S23).`);
  return t.Decimal(minP <= 38 ? 38 : 76, v.scale);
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
    : isDateValue(value) ? t.Date32
    : isInstantValue(value) ? t.DateTime64(value.precision, "UTC")
    : isDecimalValue(value) ? decimalLiteralSpec(value)
    : undefined;
  if (!type) return fail("E-TYPE", `${what} expects expressions or plain JavaScript values, not ${typeof value}.`);
  return new Ex(lit(value, type.rt), "row", nullable(type.rt, false), false);
}

/** The grain of what holds these, given that row-independent constants take the grain beside them: one grain, or `E-COMBO`. */
function grainOf(parts: readonly Ex[], what: string): Grain {
  const grains = new Set(parts.filter((part) => !isAggCompatible(part.node)).map((part) => part.grain));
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

/** A typed literal (`lit(value, type)` or `lit(null, type)`), or an unambiguous 1-arg scalar literal (`lit("a")`, `lit(1)`, `lit(1n)`, `lit(true)`, `lit(date)`). */
export function literal(value: unknown, type?: unknown): Ex {
  if (arguments.length < 2 || type === undefined) {
    if (arguments.length >= 2 && type === undefined) {
      fail("E-TYPE", "lit(value, type) requires a type spec from t when called with 2 arguments; omit the second argument to infer unambiguous scalar types.");
    }
    const inferred = whenLiteralType(value);
    if (!inferred) {
      const desc = value === null ? "null" : value === undefined ? "undefined" : Array.isArray(value) ? "array" : typeof value;
      fail("E-TYPE", `lit(${desc}) requires an explicit type spec from t (S23).`, {
        suggestion: "Pass a type as the second argument, e.g. lit(null, t.Int64) or lit([1, 2], t.Array(t.Int64)).",
      });
    }
    return new Ex(lit(value, inferred, "lit()"), "row", nullable(inferred, false));
  }
  const { rt } = typeSpec(type, "lit");
  if (value === null) return nullLit(rt, "lit");
  return new Ex(lit(value, rt, "lit()"), "row", nullable(rt, false));
}

/**
 * A relative time: "now" minus a length, sent as text in a slot typed `DateTime64(9, 'UTC')` (§11.3, decision 0068). Nanoseconds,
 * so that no length and no now given is rounded, and the server compares it with a time of any precision exactly.
 */
export const INSTANT: RType = /* @__PURE__ */ t.DateTime64(9, "UTC").rt;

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

/** "Now" minus `back` as a `Date32` calendar date in `tz` (default `"UTC"`), bound at execution (spec §11.3, L10, decisions 0069, 0184). */
export function agoDate(back: unknown, options?: unknown): Ex {
  const opts = options === undefined ? {} : given(options, "agoDate", "tz");
  const zone = opts["tz"] === undefined ? "UTC" : tzName(opts["tz"]);
  return relativeDate(fixedDuration(back), zone);
}

/** Now: a relative time of no length, the upper bound `last` writes (decisions/0037). `ago()` refuses a length of zero, as every length a user writes. */
export const NOW = /* @__PURE__ */ new Ex(/* @__PURE__ */ freeze({ kind: "relativeTime", back: /* @__PURE__ */ freeze({ kind: "fixed", ns: "0" }) }), "row", INSTANT, false);

/** The relative current instant ("now", zero offset). Stays relative in permalinks and sealed queries (§11.3, decision 0107). */
export const now = /* @__PURE__ */ takes("now", 0, (): Ex => NOW);

function combinePreds(kind: "all" | "any", preds: readonly unknown[]): Ex {
  const active: unknown[] = [];
  for (const p of preds) {
    if (p !== undefined) active.push(p);
  }
  if (active.length === 0) return new Ex(lit(kind === "all", t.Bool.rt), "row", BOOL, false);
  if (active.some((p) => isDeferred(p))) {
    const frozen = freeze([...active]);
    const dGrain: Grain = frozen.some((p) => p instanceof Ex && p.grain === "agg") ? "agg" : "row";
    return defer((scope) => combinePreds(kind, frozen.map((p) => resolveDeferred(p, scope))), dGrain, BOOL);
  }
  const exs: Ex[] = [];
  for (const p of active) {
    if (!(p instanceof Ex)) fail("E-TYPE", `${kind}() expects boolean expressions or undefined, not ${p === null ? "null" : typeof p}.`);
    checkBound(p);
    if (!isBool(p.rt)) fail("E-TYPE", `${kind}() requires boolean expressions, not ${name(p.rt)}.`);
    exs.push(p);
  }
  let acc = exs[0]!;
  for (let i = 1; i < exs.length; i++) {
    acc = kind === "all" ? acc.and(exs[i]!) : acc.or(exs[i]!);
  }
  return acc;
}

/** Variadic logical conjunction (`AND`) over predicates, skipping `undefined`; empty or all-`undefined` yields `lit(true, t.Bool)` (decision 0184). */
export function all(...preds: readonly unknown[]): Ex { return combinePreds("all", preds); }

/** Variadic logical disjunction (`OR`) over predicates, skipping `undefined`; empty or all-`undefined` yields `lit(false, t.Bool)` (decision 0184). */
export function any(...preds: readonly unknown[]): Ex { return combinePreds("any", preds); }

function coerceConcatPart(what: "concat" | "concatWs", part: unknown, outGrain: Grain): { readonly node: Node; readonly nullable: boolean; readonly ex?: Ex } {
  if (typeof part === "string") {
    if (illFormed(part)) fail("E-TYPE", `${what}() string literal contains unpaired surrogates.`);
    return { node: lit(part, t.String.rt), nullable: false };
  }
  if (typeof part === "number") {
    const text = Number.isNaN(part) ? "nan" : part === Infinity ? "inf" : part === -Infinity ? "-inf" : Object.is(part, -0) ? "-0" : String(part);
    return { node: lit(text, t.String.rt), nullable: false };
  }
  if (typeof part === "bigint" || typeof part === "boolean") {
    return { node: lit(String(part), t.String.rt), nullable: false };
  }
  if (isDecimalValue(part)) {
    return { node: lit(formatDecimal(part.unscaled, part.scale), t.String.rt), nullable: false };
  }
  if (isDateValue(part)) {
    return { node: lit(civilDate(BigInt(part.days)).text, t.String.rt), nullable: false };
  }
  if (isInstantValue(part)) {
    return { node: lit(instantISO(part.ticks, part.precision), t.String.rt), nullable: false };
  }
  if (part === null) {
    return { node: nullLit(t.String.rt, what).node, nullable: true };
  }
  if (part instanceof Placeholder) {
    const node: Node = freeze({ kind: "param", name: part.name, type: "String", ...(part.required ? {} : { optional: true as const }) });
    nodeType.set(node, t.String.rt);
    return { node, nullable: false };
  }
  if (part instanceof Ex) {
    checkBound(part);
    if (part.rt === UNKNOWN) {
      fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
        suggestion: "Declare its return type with .as(type).",
      });
    }
    if (outGrain === "agg" && part.grain !== "agg" && !isAggCompatible(part.node)) {
      fail("E-COMBO", `Cannot mix an aggregate reduction with a row expression in ${what}().`);
    }
    if (part.rt.kind === "string" || part.rt.kind === "any") {
      return { node: part.node, nullable: part.rt.nullable, ex: part };
    }
    if (!SCALAR_LIT.test(part.rt.kind)) {
      fail("E-TYPE", `${what}() expects scalar literals or expressions, not ${name(part.rt)}.`);
    }
    const castEx = part.cast(t.String);
    return { node: castEx.node, nullable: part.rt.nullable, ex: part };
  }
  return fail("E-TYPE", `${what}() expects string/scalar literals, parameters, null, or scalar expressions, not ${typeof part}.`);
}

/** Concatenates strings and auto-coerced scalar literals/expressions (`concat`); returns `NULL` if any part is `NULL` (decision 0184). */
export function concat(...parts: readonly unknown[]): Ex {
  if (parts.length === 0) fail("E-TYPE", "concat() requires at least 1 argument.");
  if (parts.some((p) => isDeferred(p))) {
    const frozen = freeze([...parts]);
    const dGrain: Grain = frozen.some((p) => p instanceof Ex && p.grain === "agg") ? "agg" : "row";
    return defer((scope) => concat(...frozen.map((p) => resolveDeferred(p, scope))), dGrain, t.String.rt);
  }
  const outGrain: Grain = parts.some((p) => p instanceof Ex && p.grain === "agg") ? "agg" : "row";
  const coerced = parts.map((p) => coerceConcatPart("concat", p, outGrain));
  const outNull = coerced.some((c) => c.nullable);
  const made = coerced.length === 1
    ? new Ex(coerced[0]!.node, outGrain, nullable(t.String.rt, outNull), false)
    : new Ex(freeze({ kind: "builtin", name: "str.concat", args: freeze(coerced.map((c) => c.node)), options: freeze({}) }), outGrain, nullable(t.String.rt, outNull), false);
  for (const c of coerced) {
    if (c.ex) {
      const dicts = exprDictionaries.get(c.ex);
      if (dicts) { exprDictionaries.set(made, dicts); break; }
    }
  }
  return made;
}

/** Concatenates non-NULL strings and auto-coerced scalars separated by constant `sep` (`arrayStringConcat`), skipping `NULL` parts (decision 0184). */
export function concatWs(sep: unknown, ...parts: readonly unknown[]): Ex {
  if (parts.length === 0) fail("E-TYPE", "concatWs() requires a separator and at least 1 part.");
  if (isDeferred(sep) || parts.some((p) => isDeferred(p))) {
    const frozen = freeze([...parts]);
    const dGrain: Grain = frozen.some((p) => p instanceof Ex && p.grain === "agg") ? "agg" : "row";
    return defer((scope) => concatWs(resolveDeferred(sep, scope), ...frozen.map((p) => resolveDeferred(p, scope))), dGrain, t.String.rt);
  }
  let sepNode: Node;
  if (typeof sep === "string") {
    if (illFormed(sep)) fail("E-TYPE", "concatWs() separator contains unpaired surrogates.");
    sepNode = lit(sep, t.String.rt);
  } else if (sep instanceof Placeholder) {
    sepNode = freeze({ kind: "param", name: sep.name, type: "String", ...(sep.required ? {} : { optional: true as const }) });
    nodeType.set(sepNode, t.String.rt);
  } else if (sep instanceof Ex && sep.node.kind === "param" && sep.rt.text === "String" && !sep.rt.nullable) {
    sepNode = sep.node;
  } else {
    return fail("E-TYPE", "concatWs() separator must be a string literal or String parameter (ClickHouse arrayStringConcat requires a constant separator).", {
      suggestion: "Pass a plain JavaScript string or param(name).",
    });
  }
  const outGrain: Grain = parts.some((p) => p instanceof Ex && p.grain === "agg") ? "agg" : "row";
  const coerced = parts.map((p) => coerceConcatPart("concatWs", p, outGrain));
  const made = new Ex(
    freeze({ kind: "builtin", name: "str.concatWs", args: freeze([sepNode, ...coerced.map((c) => c.node)]), options: freeze({}) }),
    outGrain,
    t.String.rt,
    false,
  );
  for (const c of coerced) {
    if (c.ex) {
      const dicts = exprDictionaries.get(c.ex);
      if (dicts) { exprDictionaries.set(made, dicts); break; }
    }
  }
  return made;
}

/** Infer the default ClickHouse runtime type for a bare JS scalar literal in `when()` (decision 0118). */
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
  if (isDateValue(value)) return t.Date32.rt;
  if (isInstantValue(value)) return t.DateTime64(value.precision, "UTC").rt;
  if (isDecimalValue(value)) return decimalLiteralSpec(value).rt;
  return undefined;
}

/** Infer the default ClickHouse `Array(...)` runtime type for a bare JS array literal in `when()` (decision 0203). */
function whenArrayLiteralType(
  value: readonly unknown[],
): { readonly kind: "empty" } | { readonly kind: "nullOnly" } | { readonly kind: "typed"; readonly rt: RType } {
  if (value.length === 0) return { kind: "empty" };
  let elemRt: RType | undefined;
  let elemNull = false;
  for (const el of value) {
    if (el === null) {
      elemNull = true;
      continue;
    }
    if (el === undefined) {
      fail("E-TYPE", "An array literal in when() cannot contain undefined.", {
        suggestion: "Use null for missing scalar elements, or wrap with lit(value, type).",
      });
    }
    if (Array.isArray(el)) {
      fail("E-TYPE", "Nested array literals in when() require an explicit type.", {
        suggestion: "Wrap nested arrays with lit(value, t.Array(t.Array(...))).",
      });
    }
    const lt = whenLiteralType(el);
    if (!lt) {
      fail("E-TYPE", `An array literal element in when() must be a plain scalar JavaScript value, not ${typeof el}.`);
    }
    if (!elemRt) {
      elemRt = lt;
    } else if (elemRt.kind === "int" && lt.kind === "int") {
      if (elemRt.text !== lt.text) elemRt = t.Int256.rt;
    } else if (elemRt.text !== lt.text) {
      fail("E-TYPE", `All elements of an array literal in when() must have the same type: expected ${name(elemRt)}, got ${name(lt)}.`, {
        suggestion: "Use values of one type across all elements, or pass explicit lit(value, t.Array(...)).",
      });
    }
  }
  if (!elemRt) return { kind: "nullOnly" };
  return { kind: "typed", rt: arrayOf(nullable(elemRt, elemNull)) };
}

/** Format a fullKeyType/unionColType refusal message for `when()`. */
const whenMergeErr = (msg: string): string =>
  msg.startsWith("Join on keys of one type:")
    ? "Cast one side to match the other branch's type in when()."
    : msg
        .replace(/^A full outer join merges its key into one column, and no type/, "No type")
        .replaceAll("before the full join", "in when()")
        .replaceAll("before the join", "in when()")
        .replaceAll("before the unionByName()", "in when()")
        .replaceAll("before unionByName()", "in when()")
        .replaceAll("unionByName()", "when()");

/** Reconcile two outcome RTypes in `when()`: identical types, `ANY` reconciliation, or lossless numeric/Tuple widening (decisions 0203, 0224). Returns a suggestion string or `null` on mismatch. */
function mergeWhenTypes(a: RType, b: RType): RType | string | null {
  if (a.kind === "any" || a.text === "") return b.kind === "any" || b.text === "" ? ANY : nullable(b, false);
  if (b.kind === "any" || b.text === "") return nullable(a, false);
  const ba = nullable(a, false);
  const bb = nullable(b, false);
  if (ba.text === bb.text) return ba;
  if (isNumeric(ba) && isNumeric(bb)) {
    const merged = fullKeyType(ba, bb);
    return typeof merged === "string" ? whenMergeErr(merged) : nullable(merged, false);
  }
  if (ba.kind === "tuple" && bb.kind === "tuple" && ba.elements && bb.elements) {
    const merged = unionColType(ba, bb);
    return typeof merged === "string" ? whenMergeErr(merged) : nullable(merged, false);
  }
  return null;
}

/** Compare two canonical non-null literal values of the same ordered RType (for build-time clamp bound checks). */
function compareCanonicalOrder(a: Canonical, b: Canonical, rt: RType): number | undefined {
  if (typeof a !== "string" || typeof b !== "string") return undefined;
  if (rt.kind === "int" || rt.kind === "time" || rt.kind === "date") {
    const x = BigInt(a);
    const y = BigInt(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (rt.kind === "float") {
    const x = Number(a);
    const y = Number(b);
    if (Number.isNaN(x) || Number.isNaN(y)) return undefined;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (rt.kind === "decimal") {
    const negA = a.startsWith("-");
    const negB = b.startsWith("-");
    if (negA !== negB) return negA ? -1 : 1;
    const [ai = "0", af = ""] = (negA ? a.slice(1) : a).split(".");
    const [bi = "0", bf = ""] = (negB ? b.slice(1) : b).split(".");
    const w = ai.length !== bi.length ? (ai.length < bi.length ? -1 : 1) : ai < bi ? -1 : ai > bi ? 1 : 0;
    const f = af < bf ? -1 : af > bf ? 1 : 0;
    const cmp = w !== 0 ? w : f;
    return negA ? -cmp : cmp;
  }
  if (rt.kind === "string") return a < b ? -1 : a > b ? 1 : 0;
  return undefined;
}

/** `if / else if / else` over row or aggregate expressions, bare JavaScript scalar/array literals, `null` branches, or untyped parameters, supporting both `when([[c, v], ...], otherwise?)` and 3-arg `when(cond, thenVal, elseVal?)` (decisions 0118, 0179, 0182, 0184, 0203). */
export function when(branches: unknown, otherwise?: unknown, elseValue?: unknown): Ex {
  if (branches instanceof Ex) {
    if (arguments.length < 2) fail("E-TYPE", "when(condition, thenValue, elseValue?) requires a thenValue.");
    return when([[branches, otherwise]], arguments.length >= 3 ? elseValue : undefined);
  }
  if (Array.isArray(branches) && arguments.length > 2) {
    fail("E-TYPE", `when() takes at most 2 arguments with a branches array, got ${arguments.length}.`);
  }
  if (!Array.isArray(branches) && arguments.length >= 3) {
    return when([[branches, otherwise]], elseValue);
  }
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
    const dGrain: Grain =
      (otherwise instanceof Ex && otherwise.grain === "agg") ||
      frozen.some(([c, v]) => (c instanceof Ex && c.grain === "agg") || (v instanceof Ex && v.grain === "agg"))
        ? "agg"
        : "row";
    return defer((scope) => when(frozen.map(([condition, value]) => [resolveDeferred(condition, scope), resolveDeferred(value, scope)]), resolveDeferred(otherwise, scope)), dGrain, ANY);
  }
  if (pairs.length === 0) return fail("E-TYPE", "when() requires at least one [condition, value] branch.");

  // Pass 1: validate conditions, collect Expr outcomes, and enforce uniform grain.
  const rawOutcomes: unknown[] = [];
  const condExs: Ex[] = [];
  const allExs: Ex[] = [];
  const outcomeExs: Ex[] = [];
  let nulls = otherwise === undefined || otherwise === null;

  for (const pair of pairs) {
    const [condition, value] = list(pair);
    if (!(condition instanceof Ex)) return fail("E-TYPE", "A condition of when must be an expression.");
    checkBound(condition);
    if (!isBool(condition.rt)) fail("E-TYPE", `when() condition must be a boolean expression, not ${name(condition.rt)}.`);
    if (value === undefined) {
      return fail("E-TYPE", "A branch of when cannot be undefined.", {
        suggestion: "Pass null for a NULL outcome, or pass an expression or literal value.",
      });
    }
    condExs.push(condition);
    allExs.push(condition);
    rawOutcomes.push(value);
    if (value === null) {
      nulls = true;
    } else if (value instanceof Ex) {
      checkBound(value);
      if (value.rt === UNKNOWN) {
        fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
          suggestion: "Declare its return type with .as(type).",
        });
      }
      allExs.push(value);
      outcomeExs.push(value);
      nulls ||= value.rt.nullable;
    }
  }
  if (otherwise instanceof Ex) {
    checkBound(otherwise);
    if (otherwise.rt === UNKNOWN) {
      fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
        suggestion: "Declare its return type with .as(type).",
      });
    }
    allExs.push(otherwise);
    outcomeExs.push(otherwise);
    nulls ||= otherwise.rt.nullable;
  }

  // Enforce uniform grain (all row or all agg; constants and agg-neutral scalar subqueries align with agg).
  const outGrain: Grain = allExs.some((e) => e.grain === "agg") ? "agg" : "row";
  if (outGrain === "agg") {
    for (const e of allExs) {
      if (e.grain !== "agg" && !isAggCompatible(e.node)) {
        fail("E-COMBO", "Cannot mix an aggregate reduction with a row expression in when(); attach a window scope (.over(), .cum(), or .roll()) to the reduction first.");
      }
    }
  }
  const condNodes = condExs.map((c) => c.node);

  // Pass 2: determine reconciled outcome type from Expr outcomes (with ANY reconciliation and lossless numeric widening),
  // or infer from homogeneous bare JavaScript scalar/array literals when no Expr outcome is present (S23, decisions 0118, 0203).
  let rt: RType | undefined;
  if (outcomeExs.length > 0) {
    for (const ex of outcomeExs) {
      if (!rt) {
        rt = ex.rt.kind === "any" || ex.rt.text === "" ? ANY : nullable(ex.rt, false);
      } else {
        const merged = mergeWhenTypes(rt, ex.rt);
        if (merged === null || typeof merged === "string") {
          return fail("E-TYPE", `All when() branches must have the same type: expected ${name(rt)}, got ${name(ex.rt)}.`, {
            ...(typeof merged === "string" ? { suggestion: merged } : {}),
          });
        }
        rt = merged;
      }
    }
  } else {
    const allVals = otherwise !== undefined && otherwise !== null ? [...rawOutcomes, otherwise] : rawOutcomes;
    let inferred: RType | undefined;
    let firstPlaceholder: Placeholder | undefined;
    let sawEmptyArray = false;
    let sawNullOnlyArray = false;
    for (const value of allVals) {
      if (value === null) continue;
      if (value instanceof Placeholder) {
        firstPlaceholder ??= value;
        continue;
      }
      if (Array.isArray(value)) {
        const arr = whenArrayLiteralType(value);
        if (arr.kind === "empty") {
          sawEmptyArray = true;
          continue;
        }
        if (arr.kind === "nullOnly") {
          sawNullOnlyArray = true;
          continue;
        }
        const lt = arr.rt;
        if (!inferred) {
          inferred = lt;
        } else if (inferred.kind === "array" && inferred.item && lt.item) {
          const itemA = inferred.item;
          const itemB = lt.item;
          const itemNull = itemA.nullable || itemB.nullable;
          if (itemA.kind === "int" && itemB.kind === "int") {
            const baseItem = nullable(itemA, false).text === nullable(itemB, false).text ? nullable(itemA, false) : t.Int256.rt;
            inferred = arrayOf(nullable(baseItem, itemNull));
          } else if (nullable(itemA, false).text === nullable(itemB, false).text) {
            inferred = arrayOf(nullable(itemA, itemNull));
          } else {
            return fail("E-TYPE", `All when() branches must have the same type: expected ${name(inferred)}, got ${name(lt)}.`, {
              suggestion: "Use array values of one element type across all branches, or pass explicit lit(value, t.Array(...)).",
            });
          }
        } else {
          return fail("E-TYPE", `All when() branches must have the same type: expected ${name(inferred)}, got ${name(lt)}.`, {
            suggestion: "Use values of one type across all branches, or pass explicit lit(value, type).",
          });
        }
        continue;
      }
      const lt = whenLiteralType(value);
      if (!lt) return fail("E-TYPE", `A branch of when must be an expression or plain JavaScript value, not ${typeof value}.`);
      if (!inferred) {
        inferred = lt;
      } else if (inferred.kind === "int" && lt.kind === "int") {
        // Widen bigint width if branches span Int64/UInt64/Int256.
        if (inferred.text !== lt.text) inferred = t.Int256.rt;
      } else if (inferred.kind === "time" && lt.kind === "time") {
        const maxPrec = Math.max(inferred.precision ?? 0, lt.precision ?? 0);
        if (inferred.precision !== maxPrec) inferred = t.DateTime64(maxPrec, "UTC").rt;
      } else if (inferred.kind === "decimal" && lt.kind === "decimal") {
        const maxScale = Math.max(inferred.scale ?? 0, lt.scale ?? 0);
        let maxWhole = 1;
        for (const item of allVals) {
          if (isDecimalValue(item)) {
            const txt = formatDecimal(item.unscaled, item.scale);
            const whole = (txt.startsWith("-") ? txt.slice(1) : txt).split(".")[0]!;
            if (whole !== "0" && whole.length > maxWhole) maxWhole = whole.length;
          }
        }
        const needP = Math.max(inferred.bits ?? 38, lt.bits ?? 38, maxWhole + maxScale, maxScale + 1);
        if (needP > 76) fail("E-TYPE", `when() decimal branches require precision ${needP}, exceeding ClickHouse Decimal256 (S23).`);
        inferred = t.Decimal(needP <= 38 ? 38 : 76, maxScale).rt;
      } else if (inferred.text !== lt.text) {
        return fail("E-TYPE", `All when() branches must have the same type: expected ${name(inferred)}, got ${name(lt)}.`, {
          suggestion: "Use values of one type across all branches, or pass explicit lit(value, type).",
        });
      }
    }
    if (inferred && sawNullOnlyArray) {
      if (inferred.kind !== "array" || !inferred.item) {
        return fail("E-TYPE", `All when() branches must have the same type: expected ${name(inferred)}, got Array.`, {
          suggestion: "Use values of one type across all branches, or pass explicit lit(value, type).",
        });
      }
      inferred = arrayOf(nullable(inferred.item, true));
    }
    if (inferred && sawEmptyArray && inferred.kind !== "array") {
      return fail("E-TYPE", `All when() branches must have the same type: expected ${name(inferred)}, got Array.`, {
        suggestion: "Use values of one type across all branches, or pass explicit lit(value, type).",
      });
    }
    if (!inferred) {
      if (firstPlaceholder) {
        return fail("E-PARAM", `Parameter ${JSON.stringify(firstPlaceholder.name)} in when() requires an explicit type when no sibling branch provides a type.`, {
          suggestion: "Write param(name, type) or include a typed sibling branch.",
        });
      }
      if (sawEmptyArray || sawNullOnlyArray) {
        return fail("E-TYPE", "Cannot infer element type of an empty or all-null array literal in when() (S23).", {
          suggestion: "Wrap with lit([], t.Array(t.<Type>)) or include a typed array branch.",
        });
      }
      return fail("E-TYPE", "when() requires at least one non-null branch or otherwise to determine its result type (S23).", {
        suggestion: "Include a typed branch or pass lit(null, t.<Type>) with an explicit type.",
      });
    }
    rt = inferred;
  }
  if (!rt) return fail("E-TYPE", "when() requires at least one [condition, value] branch.");

  const baseRt = rt.kind === "any" || rt.text === "" ? ANY : nullable(rt, false);
  const coerce = (value: unknown, what: string): Node => {
    if (value instanceof Ex) return value.node;
    if (value instanceof Placeholder) {
      return freeze({ kind: "param", name: value.name, ...(value.required ? {} : { optional: true }) });
    }
    if (value === null) {
      if (baseRt.kind === "any" || !baseRt.text) {
        return fail("E-TYPE", "Cannot type NULL literal beside column of type unknown (S23).", {
          suggestion: "Pass lit(null, t.<Type>) with an explicit type.",
        });
      }
      return nullLit(baseRt, "when").node;
    }
    if (value === undefined) {
      return fail("E-TYPE", `${what} cannot be undefined.`);
    }
    if (Array.isArray(value)) {
      if (baseRt.kind === "any" || !baseRt.text) {
        return fail("E-TYPE", "Cannot use a bare array literal beside a column of unknown type in when() (S23).", {
          suggestion: "Wrap with lit(value, t.Array(t.<Type>)), or give the frame a schema.",
        });
      }
      if (baseRt.kind !== "array" && baseRt.kind !== "tuple") {
        return fail("E-TYPE", `${what} is an array literal, but other branches have type ${name(baseRt)}.`);
      }
      return lit(value, baseRt);
    }
    if (value instanceof Map) {
      if (baseRt.kind === "any" || !baseRt.text) {
        return fail("E-TYPE", "Cannot use a bare Map literal beside a column of unknown type in when() (S23).", {
          suggestion: "Wrap with lit(value, t.Map(...)), or give the frame a schema.",
        });
      }
      if (baseRt.kind !== "map") {
        return fail("E-TYPE", `${what} is a Map literal, but other branches have type ${name(baseRt)}.`);
      }
      return lit(value, baseRt);
    }
    if (!whenLiteralType(value)) {
      if (isPlainObject(value)) {
        if (baseRt.kind === "tuple" || baseRt.kind === "map") return lit(value, baseRt);
        if (baseRt.kind === "any" || !baseRt.text) {
          return fail("E-TYPE", "Cannot use a bare object literal beside a column of unknown type in when() (S23).", {
            suggestion: "Wrap with lit(value, t.Tuple(...)) or lit(value, t.Map(...)), or give the frame a schema.",
          });
        }
      }
      return fail("E-TYPE", `${what} must be an expression or plain JavaScript value, not ${typeof value}.`);
    }
    if (baseRt.kind === "any" || !baseRt.text) {
      return fail("E-TYPE", "Cannot use a bare literal beside a column of unknown type in when() (S23).", {
        suggestion: "Wrap with lit(value, type), or give the frame a schema.",
      });
    }
    return lit(value, baseRt);
  };

  const introducesNull = rawOutcomes.some((v) => v === null) || otherwise === undefined || otherwise === null;
  if (introducesNull && baseRt.kind !== "any" && baseRt.text && !SCALAR_LIT.test(baseRt.kind)) {
    return fail("E-TYPE", `when() cannot produce Nullable(${baseRt.text}) for non-scalar type ${baseRt.text} (S8).`, {
      suggestion: "Pass a non-null otherwise value of the same type (for example [] for Array) instead of null or omitting otherwise.",
    });
  }
  const made = condNodes.map((testNode, i) => freeze([testNode, coerce(rawOutcomes[i], "A branch of when")] as const));
  const last = otherwise === undefined || otherwise === null ? null : coerce(otherwise, "The otherwise of when");
  const out = new Ex(freeze({ kind: "case", branches: freeze(made), otherwise: last }), outGrain, baseRt.kind === "any" ? ANY : nullable(baseRt, nulls), false);
  for (const e of allExs) {
    const dicts = exprDictionaries.get(e);
    if (dicts) {
      exprDictionaries.set(out, dicts);
      break;
    }
  }
  return out;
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
export const law = /* @__PURE__ */ freeze({
  unique: /* @__PURE__ */ named("unique", "keys"),
  notNull: /* @__PURE__ */ named("notNull", "columns"),
  /** At the granularity of time unless `"sequence"` is asked for, which is the stricter of the two (spec §8.2; decisions 0099, 0159). */
  causal: /* @__PURE__ */ takes("law.causal", "1 granularity allowLookahead recordedAsOf vintagePolicy", (options?: { granularity?: unknown; allowLookahead?: unknown; recordedAsOf?: unknown; vintagePolicy?: unknown }) => {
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
    const recordedAsOf = options?.recordedAsOf === undefined ? undefined : ident(options.recordedAsOf);
    const vintagePolicy = choice(options?.vintagePolicy ?? "strict", "vintagePolicy", "strict", "allowBackfill");
    return freeze({
      law: freeze({
        kind: "causal",
        granularity,
        ...(allowLookahead ? { allowLookahead } : {}),
        ...(recordedAsOf !== undefined ? { recordedAsOf } : {}),
        ...(vintagePolicy === "allowBackfill" ? { vintagePolicy } : {}),
      }),
    });
  }),
  between: /* @__PURE__ */ takes("law.between", "4 minExclusive maxExclusive", (...args: readonly unknown[]) => {
    if (args.length < 2) {
      fail("E-TYPE", `law.between takes (column, lo, hi, options?) or (column, { min?, max? }), got ${args.length} arguments.`);
    }
    const col = ident(args[0]);
    const normalizeBound = (v: unknown, what: string): number | string | undefined => {
      if (v === null || v === undefined) return undefined;
      if (typeof v === "number") {
        if (!Number.isFinite(v)) fail("E-TYPE", `${what} must be a finite number, not ${String(v)}.`);
        return v + 0;
      }
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Date) {
        if (!Number.isFinite(v.getTime())) fail("E-TYPE", `${what} must be a valid Date.`);
        return v.toISOString();
      }
      if (isDateValue(v)) return civilDate(BigInt(v.days)).text;
      if (isInstantValue(v)) return instantISO(v.ticks, v.precision);
      if (isDecimalValue(v)) return formatDecimal(v.unscaled, v.scale);
      if (typeof v === "string") {
        if (illFormed(v)) fail("E-TYPE", `${what} must be a valid UTF-8 string.`);
        return v;
      }
      return fail("E-TYPE", `${what} must be a finite number, bigint, Date, DateValue, InstantValue, DecimalValue, or string, not ${typeof v}.`);
    };
    let rawLo: unknown;
    let rawHi: unknown;
    let minExclusive = false;
    let maxExclusive = false;
    if (args.length === 2) {
      const spec = args[1];
      if (spec === null || typeof spec !== "object" || Array.isArray(spec) || spec instanceof Date || isDateValue(spec) || isInstantValue(spec) || isDecimalValue(spec)) {
        fail("E-TYPE", "law.between with 2 arguments expects { min?, max?, minExclusive?, maxExclusive? }.");
      }
      const opts = given(spec, "law.between", "min", "max", "minExclusive", "maxExclusive");
      rawLo = opts["min"];
      rawHi = opts["max"];
      if (opts["minExclusive"] !== undefined) {
        if (typeof opts["minExclusive"] !== "boolean") fail("E-TYPE", "law.between minExclusive must be a boolean.");
        minExclusive = opts["minExclusive"];
      }
      if (opts["maxExclusive"] !== undefined) {
        if (typeof opts["maxExclusive"] !== "boolean") fail("E-TYPE", "law.between maxExclusive must be a boolean.");
        maxExclusive = opts["maxExclusive"];
      }
    } else {
      rawLo = args[1];
      rawHi = args[2];
      const options = args[3];
      if (options !== undefined) {
        const opts = given(options, "law.between", "minExclusive", "maxExclusive");
        if (opts["minExclusive"] !== undefined) {
          if (typeof opts["minExclusive"] !== "boolean") fail("E-TYPE", "law.between minExclusive must be a boolean.");
          minExclusive = opts["minExclusive"];
        }
        if (opts["maxExclusive"] !== undefined) {
          if (typeof opts["maxExclusive"] !== "boolean") fail("E-TYPE", "law.between maxExclusive must be a boolean.");
          maxExclusive = opts["maxExclusive"];
        }
      }
    }
    const min = normalizeBound(rawLo, "law.between lower bound");
    const max = normalizeBound(rawHi, "law.between upper bound");
    if (min === undefined && max === undefined) {
      fail("E-TYPE", "law.between requires at least one bound (min or max).");
    }
    if (minExclusive && min === undefined) fail("E-TYPE", "law.between minExclusive requires a lower bound (min).");
    if (maxExclusive && max === undefined) fail("E-TYPE", "law.between maxExclusive requires an upper bound (max).");
    if (typeof min === "number" && typeof max === "number" && (min > max || (min === max && (minExclusive || maxExclusive)))) {
      fail("E-TYPE", `law.between lower bound (${min}) must not exceed upper bound (${max}).`);
    }
    if (typeof rawLo === "bigint" && typeof rawHi === "bigint" && (rawLo > rawHi || (rawLo === rawHi && (minExclusive || maxExclusive)))) {
      fail("E-TYPE", `law.between lower bound (${rawLo}) must not exceed upper bound (${rawHi}).`);
    }
    if (rawLo instanceof Date && rawHi instanceof Date && (rawLo.getTime() > rawHi.getTime() || (rawLo.getTime() === rawHi.getTime() && (minExclusive || maxExclusive)))) {
      fail("E-TYPE", `law.between lower bound (${min}) must not exceed upper bound (${max}).`);
    }
    if (isDateValue(rawLo) && isDateValue(rawHi) && (rawLo.days > rawHi.days || (rawLo.days === rawHi.days && (minExclusive || maxExclusive)))) {
      fail("E-TYPE", `law.between lower bound (${min}) must not exceed upper bound (${max}).`);
    }
    if (isInstantValue(rawLo) && isInstantValue(rawHi)) {
      const loNs = rawLo.ticks * 10n ** BigInt(9 - rawLo.precision);
      const hiNs = rawHi.ticks * 10n ** BigInt(9 - rawHi.precision);
      if (loNs > hiNs || (loNs === hiNs && (minExclusive || maxExclusive))) {
        fail("E-TYPE", `law.between lower bound (${min}) must not exceed upper bound (${max}).`);
      }
    }
    return freeze({
      law: freeze({
        kind: "between",
        column: col,
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...(minExclusive ? { minExclusive: true } : {}),
        ...(maxExclusive ? { maxExclusive: true } : {}),
      }),
    });
  }),
  in: /* @__PURE__ */ takes("law.in", 2, (column: unknown, values: unknown) => {
    const col = ident(column);
    if (!Array.isArray(values) || values.length === 0) fail("E-TYPE", "law.in values must be a non-empty array.");
    const members: (number | string | boolean)[] = [];
    for (const v of values) {
      if (typeof v === "number") {
        if (!Number.isFinite(v)) fail("E-TYPE", `law.in value must be finite, not ${String(v)}.`);
        members.push(v + 0);
      } else if (typeof v === "bigint") {
        members.push(v.toString());
      } else if (typeof v === "boolean") {
        members.push(v);
      } else if (v instanceof Date) {
        if (!Number.isFinite(v.getTime())) fail("E-TYPE", "law.in Date value must be valid.");
        members.push(v.toISOString());
      } else if (isDateValue(v)) {
        members.push(civilDate(BigInt(v.days)).text);
      } else if (isInstantValue(v)) {
        members.push(instantISO(v.ticks, v.precision));
      } else if (isDecimalValue(v)) {
        members.push(formatDecimal(v.unscaled, v.scale));
      } else if (typeof v === "string") {
        if (illFormed(v)) fail("E-TYPE", "law.in string value must be valid UTF-8.");
        members.push(v);
      } else {
        fail("E-TYPE", `law.in value must be a finite number, bigint, string, boolean, Date, DateValue, InstantValue, or DecimalValue, not ${typeof v}.`);
      }
    }
    return freeze({ law: freeze({ kind: "in", column: col, values: freeze(members) }) });
  }),
  matches: /* @__PURE__ */ takes("law.matches", 2, (column: unknown, pattern: unknown) => {
    const col = ident(column);
    if (typeof pattern !== "string" || illFormed(pattern)) fail("E-TYPE", "law.matches pattern must be a valid UTF-8 string.");
    return freeze({ law: freeze({ kind: "matches", column: col, pattern }) });
  }),
});

/** The number of rows, as a reduction (S3). */
export function count(): Ex {
  return new Ex(freeze({ kind: "agg", kernel: "count", args: freeze([]), options: freeze({}), where: null, distinct: false }), "agg", UINT64, false);
}

/** Frozen reusable window specification built by `window(...)` (decision 0189). */
const isDurationVal = (v: unknown): boolean => typeof v === "string" || Array.isArray(v);

/** Build a canonical `roll` frame from `{ window }`, `{ rows }`, or `{ preceding, following }` (decision 0193). */
function buildRollFrame(
  all: Record<string, unknown>,
  what: string,
): Extract<Scope, { kind: "roll" }>["frame"] {
  const hasWindow = all["window"] !== undefined;
  const hasRows = all["rows"] !== undefined;
  const hasPrec = all["preceding"] !== undefined;
  const hasFoll = all["following"] !== undefined;
  if (hasWindow && hasRows) fail("E-TYPE", `${what}() cannot specify both { window } and { rows }.`);
  if ((hasWindow || hasRows) && (hasPrec || hasFoll)) {
    fail("E-TYPE", `${what}() cannot combine { window } / { rows } with { preceding } / { following }.`);
  }
  if (!hasWindow && !hasRows && !hasPrec && !hasFoll) {
    fail("E-TYPE", `${what}() requires exactly one of { window } (time-based), { rows } (row-based), or { preceding } / { following }.`);
  }
  if (hasWindow) {
    given(all, `${what} over a window of time`, "window", "on", "closed", "by", "minPeriods", "support");
    const omitOn = all["on"] === undefined;
    const frame = freeze({
      kind: "time" as const,
      on: omitOn ? freeze({ kind: "col" as const, name: "" }) : timeColumn(all["on"]),
      length: fixedDuration(all["window"]),
      closed: choice<"right" | "both">(all["closed"] ?? "right", "closed", "right", "both"),
    });
    if (omitOn) OMITTED_ON.add(frame);
    return frame;
  }
  if (hasRows) {
    given(all, `${what} over rows`, "rows", "orderBy", "by", "minPeriods", "support");
    return freeze({ kind: "rows" as const, orderBy: order(all["orderBy"]), n: natural(all["rows"], "A window of rows", 1) });
  }
  const prec = all["preceding"];
  const foll = all["following"];
  const timed = isDurationVal(prec) || isDurationVal(foll);
  if (timed) {
    given(all, `${what} over a window of time`, "preceding", "following", "on", "closed", "by", "minPeriods", "support");
    const precDur = prec === undefined ? ZERO_FIXED_DURATION : nonNegativeFixedDuration(prec);
    const follDur = foll === undefined ? ZERO_FIXED_DURATION : nonNegativeFixedDuration(foll);
    if (precDur.ns === "0" && follDur.ns === "0") {
      fail("E-TYPE", `${what}() over time requires preceding or following to be greater than zero.`);
    }
    const omitOn = all["on"] === undefined;
    const frame = freeze({
      kind: "time" as const,
      on: omitOn ? freeze({ kind: "col" as const, name: "" }) : timeColumn(all["on"]),
      length: precDur,
      ...(follDur.ns !== "0" ? { following: follDur } : {}),
      closed: choice<"right" | "both">(all["closed"] ?? "right", "closed", "right", "both"),
    });
    if (omitOn) OMITTED_ON.add(frame);
    return frame;
  }
  given(all, `${what} over rows`, "preceding", "following", "orderBy", "by", "minPeriods", "support");
  const precN = prec === undefined ? 0 : natural(prec, `${what}() preceding`, 0);
  const follN = foll === undefined ? 0 : natural(foll, `${what}() following`, 0);
  return freeze({
    kind: "rows" as const,
    orderBy: order(all["orderBy"]),
    n: precN + 1,
    ...(follN > 0 ? { following: follN } : {}),
  });
}

const WINDOW_SPECS = /* @__PURE__ */ new WeakSet<object>();

export interface WindowSpecImpl {
  readonly by?: unknown;
  readonly orderBy?: unknown;
  readonly rows?: number;
  readonly window?: unknown;
  readonly preceding?: unknown;
  readonly following?: unknown;
  readonly on?: unknown;
  readonly closed?: "right" | "both";
  readonly minPeriods?: number;
  readonly support?: Support;
  rowNumber(): Ex;
  rank(): Ex;
  denseRank(): Ex;
  ntile(n: unknown): Ex;
  percentRank(): Ex;
  cumeDist(): Ex;
  nthValue(expr: unknown, n: unknown): Ex;
  [INSPECT](): string;
}

export const WindowSpecImpl: { new (fields: Readonly<Record<string, unknown>>): WindowSpecImpl; readonly prototype: WindowSpecImpl } = /* @__PURE__ */ (() => {
  class WindowSpecCtor {
    declare readonly by?: unknown;
    declare readonly orderBy?: unknown;
    declare readonly rows?: number;
    declare readonly window?: unknown;
    declare readonly preceding?: unknown;
    declare readonly following?: unknown;
    declare readonly on?: unknown;
    declare readonly closed?: "right" | "both";
    declare readonly minPeriods?: number;
    declare readonly support?: Support;

    constructor(fields: Readonly<Record<string, unknown>>) {
      for (const [key, value] of Object.entries(fields)) {
        Object.defineProperty(this, key, { value, enumerable: true, writable: false, configurable: false });
      }
      WINDOW_SPECS.add(this);
      Object.freeze(this);
    }

    rowNumber(): Ex { return ranking("rowNumber").over(this); }
    rank(): Ex { return ranking("rank").over(this); }
    denseRank(): Ex { return ranking("denseRank").over(this); }
    ntile(n: unknown): Ex { return ranking("ntile", undefined, n).over(this); }
    percentRank(): Ex { return ranking("percentRank").over(this); }
    cumeDist(): Ex { return ranking("cumeDist").over(this); }
    nthValue(expr: unknown, n: unknown): Ex { return nthValue(expr, n).over(this); }

    [INSPECT](): string {
      const parts = Object.keys(this).map((k) => `${k}: ${JSON.stringify((this as unknown as Record<string, unknown>)[k])}`);
      return `WindowSpec(${parts.join(", ")})`;
    }

    [DENO_INSPECT](): string {
      return this[INSPECT]();
    }

    [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
      return jupyterBundle(this[INSPECT]());
    }
  }
  for (const prop of ["by", "orderBy", "rows", "window", "preceding", "following", "on", "closed", "minPeriods", "support"] as const) {
    Object.defineProperty(WindowSpecCtor.prototype, prop, { value: undefined, enumerable: false, writable: false, configurable: false });
  }
  strict(WindowSpecCtor.prototype, { rowNumber: 0, rank: 0, denseRank: 0, ntile: 1, percentRank: 0, cumeDist: 0, nthValue: 2 });
  Object.freeze(WindowSpecCtor.prototype);
  return WindowSpecCtor;
})();

/** True only for genuine `WindowSpecImpl` instances built by `window(...)` (decision 0189). */
export function isWindowSpec(value: unknown): value is WindowSpecImpl {
  return value !== null && typeof value === "object" && WINDOW_SPECS.has(value);
}

export function isRollingSpec(spec: WindowSpecImpl): boolean {
  return spec.rows !== undefined || spec.window !== undefined || spec.preceding !== undefined || spec.following !== undefined;
}

/** Validate and unpack `{ by?, orderBy?, default?, window?, support? }`, a partition `WindowSpec`, or `(WindowSpec, { default? })` (decisions 0189, 0219). */
function extractPartitionOptions(
  options: unknown,
  what: "shift" | "lag" | "lead" | "diff" | "pctChange" | "cum",
  allowDefault: boolean,
  extra?: unknown,
): {
  readonly by: unknown;
  readonly orderBy: unknown;
  readonly hasBy: boolean;
  readonly support: unknown;
  readonly hasDefault: boolean;
  readonly defaultVal: unknown;
} {
  const checkPartitionSpec = (spec: WindowSpecImpl): void => {
    if (isRollingSpec(spec) || spec.on !== undefined || spec.closed !== undefined || spec.minPeriods !== undefined) {
      fail("E-TYPE", `${what}() cannot use a rolling window spec ({ rows } / { window } / { preceding } / { following } / { minPeriods }); pass a partition/order window without rolling bounds.`);
    }
  };
  if (isWindowSpec(options)) {
    checkPartitionSpec(options);
    let hasDefault = false;
    let defaultVal: unknown;
    if (extra !== undefined) {
      if (!allowDefault) {
        fail("E-TYPE", `${what}() does not accept a 3rd options argument.`);
      }
      const extraOpt = given(extra, what, "default");
      hasDefault = extraOpt["default"] !== undefined;
      defaultVal = extraOpt["default"];
    }
    return {
      by: options.by,
      orderBy: options.orderBy,
      hasBy: Object.prototype.hasOwnProperty.call(options, "by") && options.by !== undefined,
      support: options.support,
      hasDefault,
      defaultVal,
    };
  }
  if (extra !== undefined) {
    fail("E-TYPE", `${what}() takes a 3rd options argument ({ default }) only when the 2nd argument is a WindowSpec.`, {
      suggestion: "Pass { by, orderBy, default } in a single options object, or pass a window() spec as the 2nd argument.",
    });
  }
  const allowWindow = allowDefault || what === "diff" || what === "pctChange";
  const allowed = allowDefault
    ? ["by", "orderBy", "default", "window"]
    : what === "cum"
      ? ["by", "orderBy", "support"]
      : ["by", "orderBy", "window"];
  const opt = options === undefined ? {} : given(options, what, ...allowed);
  if (allowWindow && opt["window"] !== undefined) {
    if (!isWindowSpec(opt["window"])) {
      fail("E-TYPE", `${what}({ window }) requires a partition WindowSpec created by window(...).`);
    }
    checkPartitionSpec(opt["window"]);
    if (opt["by"] !== undefined || opt["orderBy"] !== undefined) {
      fail("E-TYPE", `${what}() cannot combine { window } with { by } or { orderBy }.`, {
        suggestion: "Put by and orderBy inside window({ by, orderBy }), or omit { window }.",
      });
    }
    const w = opt["window"];
    return {
      by: w.by,
      orderBy: w.orderBy,
      hasBy: Object.prototype.hasOwnProperty.call(w, "by") && w.by !== undefined,
      support: w.support,
      hasDefault: allowDefault && opt["default"] !== undefined,
      defaultVal: allowDefault ? opt["default"] : undefined,
    };
  }
  return {
    by: opt["by"],
    orderBy: opt["orderBy"],
    hasBy: opt["by"] !== undefined,
    support: opt["support"],
    hasDefault: allowDefault && opt["default"] !== undefined,
    defaultVal: allowDefault ? opt["default"] : undefined,
  };
}

/** Build a frozen reusable `WindowSpec` object validated eagerly at creation time (decisions 0189, 0193). */
export function windowSpec(options?: unknown): WindowSpecImpl {
  const all = options === undefined ? {} : given(options, "window", "by", "orderBy", "rows", "window", "preceding", "following", "on", "closed", "minPeriods", "support");
  const hasRows = all["rows"] !== undefined;
  const hasWindow = all["window"] !== undefined;
  const hasPrec = all["preceding"] !== undefined;
  const hasFoll = all["following"] !== undefined;
  const hasRoll = hasRows || hasWindow || hasPrec || hasFoll;
  const timed = hasWindow || ((hasPrec || hasFoll) && (isDurationVal(all["preceding"]) || isDurationVal(all["following"])));
  if (hasRows && hasWindow) fail("E-TYPE", "window() cannot specify both { rows } and { window }.");
  if ((hasRows || hasWindow) && (hasPrec || hasFoll)) fail("E-TYPE", "window() cannot combine { rows } / { window } with { preceding } / { following }.");
  if (!timed && all["on"] !== undefined) fail("E-TYPE", "window({ on }) requires time-based { window } or duration { preceding } / { following }.");
  if (!timed && all["closed"] !== undefined) fail("E-TYPE", "window({ closed }) requires time-based { window } or duration { preceding } / { following }.");
  if (!hasRoll && all["minPeriods"] !== undefined) fail("E-TYPE", "window({ minPeriods }) requires { rows }, { window }, or { preceding } / { following }.");
  if (timed && all["orderBy"] !== undefined) fail("E-TYPE", "window() with a time-based rolling frame cannot specify { orderBy }; use { on } instead.");

  const out: Record<string, unknown> = {};
  if (all["by"] !== undefined) {
    keys(all["by"]);
    out["by"] = Array.isArray(all["by"]) ? freeze([...all["by"]]) : all["by"];
  }
  if (all["orderBy"] !== undefined) {
    order(all["orderBy"]);
    out["orderBy"] = Array.isArray(all["orderBy"]) ? freeze([...all["orderBy"]]) : all["orderBy"];
  }
  if (hasRoll) {
    buildRollFrame(all, "window");
    if (hasRows) out["rows"] = natural(all["rows"], "A window of rows", 1);
    if (hasWindow) out["window"] = Array.isArray(all["window"]) ? freeze([...all["window"]]) : all["window"];
    if (hasPrec) out["preceding"] = Array.isArray(all["preceding"]) ? freeze([...all["preceding"]]) : all["preceding"];
    if (hasFoll) out["following"] = Array.isArray(all["following"]) ? freeze([...all["following"]]) : all["following"];
    if (timed) {
      if (all["on"] !== undefined) out["on"] = all["on"];
      if (all["closed"] !== undefined) out["closed"] = choice<"right" | "both">(all["closed"], "closed", "right", "both");
    }
  }
  if (all["minPeriods"] !== undefined) out["minPeriods"] = natural(all["minPeriods"], "minPeriods");
  if (all["support"] !== undefined) out["support"] = choice<Support>(all["support"], "support", ...SUPPORTS);
  return new WindowSpecImpl(out);
}

/**
 * `rowNumber`, `rank`, `denseRank`, `ntile`, `percentRank`, and `cumeDist` (decisions 0073, 0150, 0189): with no order given,
 * the verb writes the frame's event time and tie-break into the plan (`withOrder`, spec §8.5), as for first. Passing `{ by }`
 * or a `WindowSpec` scopes the ranking immediately with `.over(...)`, returning a row-grain `Ex`.
 */
export function ranking(
  kernel: "rowNumber" | "rank" | "denseRank" | "ntile" | "percentRank" | "cumeDist",
  options?: unknown,
  n?: unknown,
): Ex {
  let buckets: number | undefined;
  if (kernel === "ntile") {
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
      fail("E-TYPE", `ntile() requires a positive integer >= 1, got ${String(n)}.`);
    }
    buckets = n + 0;
  }
  if (isWindowSpec(options)) {
    return ranking(kernel, undefined, n).over(options);
  }
  const spec = (options === undefined ? {} : given(options, kernel, "by", "orderBy")) as { by?: unknown; orderBy?: unknown };
  // Written as a sort writes its keys, each in its own direction: no key need be turned over, as one of first's is (#210).
  const orderKeys = spec.orderBy === undefined ? [] : order(spec.orderBy);
  const rt = kernel === "percentRank" || kernel === "cumeDist" ? FLOAT : UINT64;
  const agg = new Ex(
    freeze({
      kind: "agg",
      kernel,
      args: freeze([]),
      options: freeze({ ...(buckets === undefined ? {} : { n: buckets }), ...(orderKeys.length ? { orderBy: orderKeys } : {}) }),
      where: null,
      distinct: false,
    }),
    "agg",
    rt,
    false,
  );
  return spec.by !== undefined ? agg.over({ by: spec.by }) : agg;
}

/** `nthValue(expr, n, options?)`: the 1-based `n`-th value in the partition window frame (decisions 0150, 0189). */
export function nthValue(expr: unknown, n: unknown, options?: unknown): Ex {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    fail("E-TYPE", `nthValue() requires a positive integer position >= 1, got ${String(n)}.`);
  }
  if (isWindowSpec(options)) {
    if (isDeferred(expr)) return defer((scope) => nthValue(resolveDeferred(expr, scope), n, options), "row", ANY);
    return nthValue(expr, n).over(options);
  }
  const spec = (options === undefined ? {} : given(options, "nthValue", "by", "orderBy")) as { by?: unknown; orderBy?: unknown };
  const hasBy = spec.by !== undefined;
  if (isDeferred(expr)) return defer((scope) => nthValue(resolveDeferred(expr, scope), n, options), hasBy ? "row" : "agg", ANY);
  const target = row(expr, "The expression of nthValue");
  const ord = ordered(spec, "nthValue");
  const agg = new Ex(
    freeze({
      kind: "agg",
      kernel: "nthValue",
      args: freeze([target.node]),
      options: freeze({ n: n + 0, ...ord }),
      where: null,
      distinct: false,
    }),
    "agg",
    nullable(target.rt, true),
    false,
  );
  return hasBy ? agg.over({ by: spec.by }) : agg;
}

const MAX_WINDOW_FUNNEL_CONDS = 32;

/**
 * Typed ClickHouse `windowFunnel` conversion funnel reduction (decision 0193):
 * - Positional: `windowFunnel(window, ts, cond1, ...rest)`
 * - Options: `windowFunnel({ window, on?, conditions, mode? })` (defaults `on` to `eventTime` role)
 */
export function windowFunnel(...rawArgs: readonly unknown[]): Ex {
  let rawWindow: unknown;
  let rawOn: unknown;
  let hasOn: boolean;
  let rawConds: readonly unknown[];
  let rawMode: unknown;

  if (
    rawArgs.length === 1 &&
    rawArgs[0] !== null &&
    typeof rawArgs[0] === "object" &&
    !Array.isArray(rawArgs[0]) &&
    !(rawArgs[0] instanceof Ex)
  ) {
    const opt = given(rawArgs[0], "windowFunnel", "window", "on", "conditions", "mode");
    rawWindow = opt["window"];
    hasOn = opt["on"] !== undefined;
    rawOn = opt["on"];
    if (!Array.isArray(opt["conditions"])) fail("E-TYPE", "windowFunnel({ conditions }) must be a non-empty array of boolean expressions.");
    rawConds = opt["conditions"] as readonly unknown[];
    rawMode = opt["mode"];
  } else {
    if (rawArgs.length < 3) {
      fail("E-TYPE", "windowFunnel() requires (window, ts, cond1, ...conds) or an options object { window, on?, conditions, mode? }.");
    }
    rawWindow = rawArgs[0];
    hasOn = true;
    rawOn = rawArgs[1];
    rawConds = rawArgs.slice(2);
    rawMode = undefined;
  }

  if (rawConds.length === 0) fail("E-TYPE", "windowFunnel() requires at least 1 boolean step condition.");
  if (rawConds.length > MAX_WINDOW_FUNNEL_CONDS) {
    fail("E-TYPE", `windowFunnel() supports at most ${MAX_WINDOW_FUNNEL_CONDS} step conditions (ClickHouse limit), got ${rawConds.length}.`);
  }

  const win: FixedDuration | number =
    typeof rawWindow === "number"
      ? natural(rawWindow, "windowFunnel() window", 0)
      : fixedDuration(rawWindow);

  let mode: WindowFunnelMode | undefined;
  if (rawMode !== undefined && rawMode !== "default") {
    mode = choice<WindowFunnelMode>(rawMode, "windowFunnel() mode", ...WINDOW_FUNNEL_MODES);
  }

  if ((hasOn && isDeferred(rawOn)) || rawConds.some((c) => isDeferred(c))) {
    const frozenConds = freeze([...rawConds]);
    return defer(
      (scope) => {
        const resolvedConds = frozenConds.map((c) => resolveDeferred(c, scope));
        if (!hasOn) {
          return windowFunnel({ window: rawWindow, conditions: resolvedConds, ...(mode !== undefined ? { mode } : {}) });
        }
        const resolvedOn = resolveDeferred(rawOn, scope);
        return mode !== undefined
          ? windowFunnel({ window: rawWindow, on: resolvedOn, conditions: resolvedConds, mode })
          : windowFunnel(rawWindow, resolvedOn, ...resolvedConds);
      },
      "agg",
      t.UInt8.rt,
    );
  }

  let tsNode: Node;
  if (!hasOn) {
    tsNode = freeze({ kind: "col" as const, name: "" });
  } else if (typeof rawOn === "string") {
    tsNode = freeze({ kind: "col" as const, name: ident(rawOn) });
  } else {
    const tsEx = row(rawOn, "The timestamp argument of windowFunnel");
    if (tsEx.rt.kind !== "time" && tsEx.rt.kind !== "date" && tsEx.rt.kind !== "int" && tsEx.rt.kind !== "any") {
      fail("E-TYPE", `windowFunnel() requires a Date, DateTime, or integer timestamp expression, not ${name(tsEx.rt)}.`);
    }
    if (tsEx.rt.kind === "int") {
      if ((tsEx.rt.bits ?? 64) > 64) {
        fail("E-TYPE", `windowFunnel() does not support ${name(tsEx.rt)} timestamps (ClickHouse supports up to 64-bit integers).`);
      }
      if (typeof win !== "number") {
        fail("E-TYPE", `windowFunnel() with a duration window requires a Date or DateTime timestamp, not ${name(tsEx.rt)}.`, {
          suggestion: "Pass a non-negative integer window for integer timestamps, or use a Date/DateTime column.",
        });
      }
    } else if ((tsEx.rt.kind === "time" || tsEx.rt.kind === "date") && typeof win === "number") {
      fail("E-TYPE", `windowFunnel() with a numeric window requires an integer timestamp, not ${name(tsEx.rt)}.`, {
        suggestion: "Pass a fixed duration string or tuple (for example \"1h\" or [30, \"minute\"]) for Date/DateTime timestamps.",
      });
    }
    tsNode = tsEx.node;
  }

  const condNodes = rawConds.map((c, idx) => {
    const ex = row(c, `windowFunnel() condition #${idx + 1}`);
    if (!isBool(ex.rt)) fail("E-TYPE", `windowFunnel() condition #${idx + 1} must be a boolean expression, not ${name(ex.rt)}.`);
    return ex.node;
  });

  const aggNode: Node = freeze({
    kind: "agg" as const,
    kernel: "windowFunnel" as const,
    args: freeze([tsNode, ...condNodes]),
    options: freeze({ window: win, ...(mode !== undefined ? { mode } : {}) }),
    where: null,
    distinct: false,
  });
  if (!hasOn) OMITTED_ON.add(aggNode);
  return new Ex(aggNode, "agg", t.UInt8.rt, false);
}

/** Shared builder for `coalesce`, `greatest`, and `least` (decisions 0150, 0184). */
export function multiBuiltin(op: "coalesce" | "greatest" | "least", rawArgs: readonly unknown[]): Ex {
  if (rawArgs.length < 2) fail("E-TYPE", `${op}() requires at least 2 arguments.`);
  if (rawArgs.some((a) => isDeferred(a))) {
    const frozen = freeze([...rawArgs]);
    const dGrain: Grain = frozen.some((a) => a instanceof Ex && a.grain === "agg") ? "agg" : "row";
    return defer((scope) => multiBuiltin(op, frozen.map((a) => resolveDeferred(a, scope))), dGrain, ANY);
  }
  const exs: Ex[] = [];
  for (const a of rawArgs) {
    if (a instanceof Ex) {
      checkBound(a);
      if (a.rt === UNKNOWN) {
        fail("E-TYPE", "The result of a server function or raw SQL fragment has an unknown type until declared with .as(type) (§5.5, §6.2).", {
          suggestion: "Declare its return type with .as(type).",
        });
      }
      exs.push(a);
    } else if (a instanceof Placeholder) {
      // Untyped placeholder adopts the common expression type at bind time (S25, decision 0184).
    } else if (a === undefined || (op !== "coalesce" && a === null)) {
      fail("E-TYPE", op === "coalesce" ? "coalesce() arguments cannot be undefined." : `${op}() cannot take null or undefined directly (use nullable expressions instead).`);
    }
  }
  if (exs.length === 0) fail("E-TYPE", `${op}() requires at least one column or expression argument.`);
  const aggCount = exs.filter((e) => e.grain === "agg").length;
  const grain: Grain = aggCount > 0 ? "agg" : "row";
  for (const e of exs) {
    if (e.grain !== grain && !(grain === "agg" && isAggCompatible(e.node))) {
      fail("E-COMBO", `Cannot mix an aggregate reduction with a row expression in ${op}().`);
    }
    if (op !== "coalesce" && /^(bool|array|map|json|tuple|opaque|uuid|ip|enum)$/.test(e.rt.kind)) {
      fail("E-TYPE", `${op}() requires an orderable expression, not ${name(e.rt)}.`);
    }
  }
  const common = commonBuiltInType(exs.map((e) => e.rt), ANY);
  if (common.kind === "any" && exs.some((e) => e.rt.kind !== "any")) {
    fail("E-TYPE", `${op}() arguments have incompatible types: ${exs.filter((e) => e.rt.kind !== "any").map((e) => name(e.rt)).join(", ")}.`);
  }
  const nodes: Node[] = [];
  let outNullable = op === "coalesce";
  if (op === "coalesce") {
    outNullable = true;
    for (const a of rawArgs) {
      if (a instanceof Ex) {
        nodes.push(a.node);
        if (!a.rt.nullable && a.rt.kind !== "any") outNullable = false;
        else if (a.rt.kind === "any" && !a.rt.nullable) outNullable = false;
      } else if (a instanceof Placeholder) {
        nodes.push(freeze({ kind: "param", name: a.name, ...(a.required ? {} : { optional: true }) }));
        outNullable = false;
      } else if (a === null) {
        if (!common.text) {
          fail("E-TYPE", "Cannot type NULL literal beside column of type unknown (S23).", {
            suggestion: "Pass lit(null, t.<Type>) with an explicit type.",
          });
        }
        nodes.push(SCALAR_LIT.test(common.kind) ? nullLit(common, op).node : freeze({ kind: "lit", type: `Nullable(${common.text})`, value: null }));
      } else {
        nodes.push(lit(a, common));
        outNullable = false;
      }
    }
  } else {
    outNullable = exs.some((e) => e.rt.nullable);
    for (const a of rawArgs) {
      if (a instanceof Ex) nodes.push(a.node);
      else if (a instanceof Placeholder) nodes.push(freeze({ kind: "param", name: a.name, ...(a.required ? {} : { optional: true }) }));
      else nodes.push(lit(a, common));
    }
  }
  const made = new Ex(freeze({ kind: "builtin", name: op, args: freeze(nodes), options: freeze({}) }), grain, nullable(common, outNullable), false);
  for (const e of exs) {
    const dicts = exprDictionaries.get(e);
    if (dicts) {
      exprDictionaries.set(made, dicts);
      break;
    }
  }
  return made;
}

export function coalesce(...args: readonly unknown[]): Ex { return multiBuiltin("coalesce", args); }
export function greatest(...args: readonly unknown[]): Ex { return multiBuiltin("greatest", args); }
export function least(...args: readonly unknown[]): Ex { return multiBuiltin("least", args); }

const LOCAL_SUBQUERY_PLAN = freeze({ kind: "inline", param: "_chdf_local_subquery", columns: freeze([]) }) as unknown as PlanNode;

/** Build an uncorrelated scalar subquery node from a single-column Frame or LocalFrame. */
export function subqueryImpl(frame: unknown): Ex {
  const fd = frameData(frame);
  if (fd) {
    if (fd.cols.length !== 0 && fd.cols.length !== 1) {
      fail("E-TYPE", `subquery() requires a single-column frame, got ${fd.cols.length} columns.`, {
        suggestion: "Select a single column or single aggregate measure before calling subquery(); for multi-column key filters use semiJoin().",
      });
    }
    const rt = fd.cols.length === 1 ? nullable(fd.cols[0]!.rt as RType, true) : ANY;
    const node: Node = freeze({ kind: "subquery", plan: fd.node as PlanNode });
    registerSubqueryFrame(node, frame);
    return new Ex(node, "row", rt, false);
  }
  const ld = localFrameData(frame);
  if (ld) {
    if (ld.cols.length !== 1) {
      fail("E-TYPE", `subquery() requires a single-column frame, got ${ld.cols.length} columns.`, {
        suggestion: "Select a single column or single aggregate measure before calling subquery(); for multi-column key filters use semiJoin().",
      });
    }
    const node: Node = freeze({ kind: "subquery", plan: LOCAL_SUBQUERY_PLAN });
    registerLocalSubquery(node, frame as object);
    return new Ex(node, "row", nullable(ld.cols[0]!.rt as RType, true), false);
  }
  return fail("E-TYPE", "subquery() requires a single-column Frame or LocalFrame.");
}

/** True when `node` contains a scalar `subquery` and no row/agg/window/lambda-variable leaves (decision 0177). */
export function isAggNeutral(root: Node): boolean {
  let sawSubquery = false;
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const val = todo.pop();
    if (val === null || typeof val !== "object" || seen.has(val)) continue;
    seen.add(val);
    const kind = (val as { kind?: unknown }).kind;
    if (kind === "subquery") {
      sawSubquery = true;
      continue;
    }
    if (kind === "inSubquery" || kind === "col" || kind === "agg" || kind === "window" || kind === "shift" || kind === "var" || kind === "aggCall" || kind === "raw") {
      return false;
    }
    for (const part of Array.isArray(val) ? val : Object.values(val)) todo.push(part);
  }
  return sawSubquery;
}

/** True when `node` is row-independent: a literal, typed parameter, relative time (`ago`/`agoDate`/`now`), scalar subquery, or pure constant expression tree (decisions 0177, 0203). */
export function isAggCompatible(root: Node): boolean {
  if (root.kind === "lit" || root.kind === "param" || root.kind === "relativeTime" || root.kind === "subquery") return true;
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const val = todo.pop();
    if (val === null || typeof val !== "object" || seen.has(val)) continue;
    seen.add(val);
    const kind = (val as { kind?: unknown }).kind;
    if (kind === "subquery") continue;
    if (kind === "inSubquery" || kind === "col" || kind === "agg" || kind === "window" || kind === "shift" || kind === "var" || kind === "aggCall" || kind === "raw") {
      return false;
    }
    for (const part of Array.isArray(val) ? val : Object.values(val)) todo.push(part);
  }
  return true;
}

/** The first rank in an expression, or nothing. A loop, so depth costs no stack (L13). */
export function rankIn(root: Node): string | undefined {
  const todo: unknown[] = [root];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const node = value as { kind?: string; kernel?: string; arg?: Node };
    if (node.kind === "subquery") continue;
    if (node.kind === "inSubquery") {
      todo.push(node.arg);
      continue;
    }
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
 * `str.startsWith`, `str.contains`, `str.icontains`, `str.endsWith`, `str.like`, or `str.ilike` with an expression for its needle (spec §4.4, §5.1, decisions 0110, 0184).
 */
export function stringTest(name: "str.startsWith" | "str.contains" | "str.icontains" | "str.endsWith" | "str.like" | "str.ilike", hay: Ex, needle: Ex): Ex {
  if (hay.grain !== "row") fail("E-COMBO", `${name} applies to a row expression.`);
  if (hay.rt.kind !== "string" && hay.rt.kind !== "any") fail("E-TYPE", `${name} needs a string, not ${hay.rt.text || hay.rt.kind}.`);
  if (needle.rt.kind !== "string" && needle.rt.kind !== "any") fail("E-TYPE", `Search argument for ${name}() must be a String, not ${needle.rt.text || needle.rt.kind}.`);
  return new Ex(freeze({ kind: "builtin", name, args: freeze([hay.node, needle.node]), options: freeze({}) }), "row", nullable(BOOL, hay.rt.nullable || needle.rt.nullable), false);
}

/** A placeholder bound later with `frame.bind` (S25, S26). */
export const param = /* @__PURE__ */ Object.assign(/* @__PURE__ */ takes("param", 2, makeParam(true)), { optional: /* @__PURE__ */ takes("param.optional", 2, makeParam(false)) });

// What each method takes, as the contracts give it (`Shape`): `1` is one argument, `"2 by orderBy"` two, the last a
// record of options with those keys. A member whose contract has a rest parameter is not here. The built-ins take
// theirs where they are made (`str`, `bytes`, `dt`, `arr`, `map`).
strict(Ex.prototype, {
  eq: 1, eqNullSafe: 1, ne: 1, lt: 1, le: 1, gt: 1, ge: 1, between: "3 minExclusive maxExclusive", clamp: 2, inRange: 2, isIn: 1, notIn: 1, isNull: 0, notNull: 0, fillNull: 1, nullIf: 1, mapValues: 2, cast: 1, tryCast: 1, as: 1,
  asc: "1 nulls collate", desc: "1 nulls collate",
  and: 1, or: 1, not: 0, add: 1, sub: 1, rsub: 1, mul: 1, div: 1, rdiv: 1, divOrNull: 1, divOrZero: 1, pow: 1, floordiv: 1, mod: 1, neg: 0, abs: 0, widen: 0, round: 1,
  floor: 0, ceil: 0, sign: 0, ln: 0, log2: 0, log10: 0, exp: 0, sqrt: 0, erf: 0, erfc: 0, isNaN: 0, nanToNull: 0, isFinite: 0, isInfinite: 0, finiteOrNull: 0,
  at: 1, keys: 0, jsonPath: 2, jsonHas: 1, jsonKeys: 1, tupleAt: 1, tupleField: 1, plus: 1, minus: 1, matches: 1, unbrand: 0,
  count: 0, nunique: "1 approx", sum: 1, sumOrNull: 0, first: "1 orderBy", last: "1 orderBy",
  groupArray: 0, groupUniqArray: 0, topK: "2 loadFactor", stringAgg: 1, any: 0, anyLast: 0,
  shift: 3, lag: 3, lead: 3, diff: 2,
  pctChange: 2, mean: 0, min: 0, max: 0, quantile: "2 approx", quantiles: "2 approx", median: "1 approx", std: "1 ddof", var: "1 ddof", cov: "2 ddof", corr: 1,
  wavg: 1, ewm: "1 halflife orderBy", where: 1, distinct: 0,
  roll: 1, cum: 1, over: 1,
});
Object.freeze(Ex.prototype);
