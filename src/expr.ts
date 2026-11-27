// Expressions and reductions. An `Ex` is a frozen plan node with the grain it
// lives at ("row" or "agg") and what is known of its type. Its public type is
// `Expr` / `Agg` in spec/contracts.ts; this is the part of it that is built.

import type { FixedDuration } from "../spec/contracts.ts";
import { ident, paramName } from "./classify.ts";
import { fail, notYet } from "./errors.ts";
import { ANY, BOOL, FLOAT, UINT64, comparable, isNumeric, nullable, t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, fixedDuration, type Canonical } from "./value.ts";

export type Grain = "row" | "agg";

// ---- What the builder writes and the loader reads ------------------------------
//
// One table each for the operators and the kernels: `Ex` below is typed by them and
// `loadPlan` (load.ts) reads a plan against them, so an operator cannot be built
// and not load, or load and not be buildable. test/builders.test.ts holds both
// directions for the node kinds as well.

export const UNARY = ["NOT", "IS_NULL", "NEG", "ABS", "IS_NAN", "NAN_TO_NULL"] as const;
export const BINARY = ["ADD", "SUB", "MUL", "DIV", "INT_DIV_OR_NULL", "POW", "EQ", "NEQ", "LT", "LTE", "GT", "GTE", "AND", "OR"] as const;
/** Each kernel: how many arguments it takes, then the options it may carry. `!` marks an option it always carries. */
export const KERNELS = {
  count: "1", sum: "1 minCount", mean: "1", min: "1", max: "1", nunique: "1 approx", quantile: "1 p! approx",
  std: "1 ddof!", var: "1 ddof!", cov: "2 ddof!", corr: "2", wavg: "2", first: "1 orderBy", last: "1 orderBy", ewm: "1 halflife! orderBy",
} as const;

// The closed sets of words a plan may hold. A builder chooses from one, and `loadPlan` reads against the same one.
export const DIRS = ["asc", "desc"] as const;
export const NULLS = ["first", "last"] as const;
export const SUPPORTS = ["joint", "perLeaf"] as const;
export const GRANULARITIES = ["time", "sequence"] as const;
/** The kinds of join. The first is the default. */
export const JOINS = ["inner", "left", "semi", "anti"] as const;
export const ASOF_JOINS = ["left", "inner"] as const;
export const CARDINALITIES = ["1:1", "m:1", "1:m", "m:m"] as const;
export const DIRECTIONS = ["backward", "forward"] as const;
export const LABELS = ["left", "right"] as const;
export const FILLS = ["none", "locf", "zero", "linear"] as const;
export const FLAGS = [true, false] as const;

export type UnaryOp = (typeof UNARY)[number];
export type BinOp = (typeof BINARY)[number];
export type Kernel = keyof typeof KERNELS;
export type Support = "joint" | "perLeaf";

export interface SortKey {
  readonly expr: Node;
  readonly dir: "asc" | "desc";
  /** Always explicit (S2). */
  readonly nulls: "first" | "last";
}

export interface Options {
  readonly approx?: true;
  readonly ddof?: 0 | 1;
  readonly p?: string;
  readonly minCount?: number;
  readonly halflife?: FixedDuration | { readonly rows: number };
  readonly orderBy?: readonly SortKey[];
}

/** `cum` and `over`. `roll` is specified and not built: see `LATER` below. */
export type Scope =
  | { readonly kind: "cum"; readonly by: readonly Node[]; readonly orderBy: readonly SortKey[]; readonly support: Support }
  | { readonly kind: "over"; readonly by: readonly Node[]; readonly support: Support };

/** The expression nodes that are built: a subset of `ExprNode` in the contracts, with the same shapes. */
export type Node =
  | { readonly kind: "col"; readonly name: string; readonly side?: "left" | "right" }
  | { readonly kind: "param"; readonly name: string; readonly type?: string; readonly many?: true; readonly optional?: true }
  | { readonly kind: "lit"; readonly type: string; readonly value: Canonical }
  | { readonly kind: "relativeTime"; readonly back: FixedDuration }
  | { readonly kind: "unary"; readonly op: UnaryOp; readonly arg: Node }
  | { readonly kind: "bin"; readonly op: BinOp; readonly lhs: Node; readonly rhs: Node }
  | { readonly kind: "cast"; readonly arg: Node; readonly to: string }
  | { readonly kind: "as"; readonly arg: Node; readonly type: string }
  | { readonly kind: "case"; readonly branches: readonly (readonly [when: Node, then: Node])[]; readonly otherwise: Node | null }
  | { readonly kind: "in"; readonly arg: Node; readonly values: readonly Node[] }
  | { readonly kind: "at"; readonly base: Node; readonly key: Node }
  | { readonly kind: "agg"; readonly kernel: Kernel; readonly args: readonly Node[]; readonly options: Options; readonly where: Node | null; readonly distinct: boolean }
  | { readonly kind: "window"; readonly body: Node; readonly scope: Scope }
  | { readonly kind: "shift"; readonly arg: Node; readonly n: number; readonly by: readonly Node[]; readonly orderBy: readonly SortKey[] };

/** `param("side")`: a parameter that takes its type from the column beside it (S25). */
export class Placeholder {
  readonly name: string;
  readonly required: boolean;
  constructor(name: string, required: boolean) {
    this.name = name;
    this.required = required;
    Object.freeze(this);
  }
}

/** The run-time type of a typed parameter or a literal node, which the node's type text alone does not carry. */
export const nodeType = new WeakMap<Node, RType>();

const freeze = <T extends object>(value: T): T => Object.freeze(value);

// ---- What a user may write, read once --------------------------------------------

/** One of a closed set of words, or `E-TYPE`. */
export function choice<T>(value: unknown, what: string, ...allowed: readonly T[]): T {
  return allowed.includes(value as T) ? (value as T) : fail("E-TYPE", `${what} is ${allowed.map((a) => JSON.stringify(a)).join(" or ")}.`);
}

/** A count: a safe integer of at least `min`. */
export function natural(value: unknown, what: string, min = 0): number {
  return Number.isSafeInteger(value) && (value as number) >= min ? (value as number) : fail("E-TYPE", `${what} is a whole number of at least ${min}, not ${String(value)}.`);
}

/** One thing, or a list of them. */
export const list = (value: unknown): readonly unknown[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** A type from `t`. */
export function typeSpec(type: unknown, what: string): TypeSpecImpl {
  return type !== null && typeof type === "object" && "rt" in type ? (type as TypeSpecImpl) : fail("E-TYPE", `${what} takes a type from t.`);
}

/** A row expression, and not a reduction. */
export function row(value: unknown, what: string): Ex {
  if (!(value instanceof Ex)) return fail("E-TYPE", `${what} must be an expression.`);
  if (value.grain !== "row") fail("E-COMBO", `${what} is a reduction; in a row expression a reduction needs a scope.`);
  return value;
}

/** A column by name, or a row expression (contracts: `ColumnRef`). A name is resolved where the plan compiles (`E-NAME`). */
const ref = (by: unknown): Node => (typeof by === "string" ? freeze({ kind: "col", name: ident(by) }) : row(by, "A key").node);

/**
 * One sort key as a plan holds it. NULL placement is always explicit, last by default in both directions (S2).
 * `collate` is specified and its names have no grammar yet (L8), so it refuses by name.
 */
export function sortKey(key: unknown, resolve: (by: unknown) => Node = ref): SortKey {
  const spec = key !== null && typeof key === "object" && !(key instanceof Ex) ? (key as { by?: unknown; dir?: unknown; nulls?: unknown; collate?: unknown }) : { by: key };
  if (spec.collate !== undefined) notYet("A sort key with collate");
  return freeze({ expr: resolve(spec.by), dir: choice(spec.dir ?? "asc", "A sort direction", ...DIRS), nulls: choice(spec.nulls ?? "last", "NULL placement", ...NULLS) });
}

const keys = (by: unknown): readonly Node[] => freeze(list(by).map(ref));
const order = (spec: unknown): readonly SortKey[] => freeze(list(spec).map((key) => sortKey(key)));
/** `orderBy` has no default a plan could hold: without one the order is the frame's event time and tie-break (S1), found where the plan compiles. */
const ordered = (options: { orderBy?: unknown } | undefined): Options => (options?.orderBy === undefined ? {} : { orderBy: order(options.orderBy) });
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
  for (const rt of operands) if (!isNumeric(rt)) fail("E-TYPE", `${what} needs numbers, not ${name(rt)}.`);
  return operands.every((rt) => rt.kind !== "any");
}

/** `+`, `-` and `*`. Integers follow the server's promotion (S24); a float beside anything is `Float64`, as a float. */
export function arithmeticType(op: Arith, a: RType, b: RType): RType {
  if (!numbers("Arithmetic", a, b)) return ANY;
  const isNull = a.nullable || b.nullable;
  if (a.kind === "float" || b.kind === "float") return nullable(FLOAT, isNull);
  if (a.kind === "decimal" || b.kind === "decimal") notYet("Decimal arithmetic (S13)");
  const [x, y] = [a.bits ?? 64, b.bits ?? 64];
  if (a.signed !== b.signed && (a.signed === false ? x : y) >= 64) {
    fail("E-TYPE", `${name(a)} beside ${name(b)}: an unsigned operand of 64 bits or more beside a signed one has no result type (S14).`);
  }
  const bits = Math.max(x, y);
  return nullable(int(bits >= 64 ? bits : bits * 2, op === "SUB" || a.signed !== false || b.signed !== false), isNull);
}

/** `/`: true division, `Float64` (S14). A decimal quotient is a decimal, and waits for S13. */
export function quotientType(a: RType, b: RType): RType {
  if (!numbers("Division", a, b)) return ANY;
  if ((a.kind === "decimal" || b.kind === "decimal") && a.kind !== "float" && b.kind !== "float") notYet("Decimal division (S13)");
  return nullable(FLOAT, a.nullable || b.nullable);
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

/** `widen`: the next size up with the same sign; `Float64` for a float. Unknown for an unknown input. */
export function widenedType(a: RType): RType {
  if (!numbers("widen", a)) return ANY;
  if (a.kind === "decimal") notYet("widen() of a Decimal (S13)");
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
    }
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
    if (this.rt.kind !== "time" && this.rt.kind !== "date" && this.rt.kind !== "any") fail("E-TYPE", `inRange needs a date or a time, not ${this.rt.text}.`);
    return this.ge(from).and(this.lt(to));
  }

  /** The `or` of `eq` over the list: the empty list holds nothing, NULL included, and a zero in it is both zeros (S27). */
  isIn(values: unknown): Ex {
    if (values instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: values.name, many: true, ...(values.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze([node]) }), nullable(BOOL, this.rt.nullable));
    }
    if (!Array.isArray(values)) fail("E-TYPE", "isIn takes a list of values or a placeholder.");
    const list = (values as unknown[]).map((value) => compared(lit(value, this.rt), this.rt));
    return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze(list) }), nullable(BOOL, this.rt.nullable));
  }

  /** Tests NULL only. NaN is a value (S3). */
  isNull(): Ex { return this.#derive(freeze({ kind: "unary", op: "IS_NULL", arg: this.node }), BOOL); }
  notNull(): Ex { return this.isNull().not(); }

  /** The value where this is NULL: a `case` on `IS_NULL`, since a plan holds core nodes only (spec §3.1 rule 7). */
  fillNull(value: unknown): Ex {
    const rhs = this.#operand(value);
    if (rhs.rt.text !== this.rt.text) fail("E-TYPE", `fillNull takes a value of the expression's own type, ${name(this.rt)}, not ${name(rhs.rt)}.`);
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
    return this.#derive(freeze({ kind: "as", arg: this.node, type: stated.text }), stated.rt);
  }

  // ---- booleans --------------------------------------------------------------
  and(other: unknown): Ex { return this.#logic("AND", other); }
  or(other: unknown): Ex { return this.#logic("OR", other); }
  not(): Ex {
    this.#needBool("not");
    return this.#derive(freeze({ kind: "unary", op: "NOT", arg: this.node }), this.rt);
  }

  // ---- arithmetic ------------------------------------------------------------
  add(other: unknown): Ex { return this.#arith("ADD", other); }
  sub(other: unknown): Ex { return this.#arith("SUB", other); }
  mul(other: unknown): Ex { return this.#arith("MUL", other); }

  /** True division: `Float64`, whatever the session says about integer division (S14). */
  div(other: unknown): Ex {
    const rhs = this.#operand(other);
    return this.#derive(freeze({ kind: "bin", op: "DIV", lhs: this.node, rhs: rhs.node }), quotientType(this.rt, rhs.rt));
  }

  /** `Float64`. A JavaScript number is a `Float64` exponent. */
  pow(exponent: unknown): Ex {
    if (exponent === undefined) fail("E-TYPE", "pow takes an exponent: a number or an expression.");
    const rhs = typeof exponent === "number" ? new Ex(lit(exponent, FLOAT), this.grain, FLOAT, false) : this.#operand(exponent);
    return this.#derive(freeze({ kind: "bin", op: "POW", lhs: this.node, rhs: rhs.node }), powerType(this.rt, rhs.rt));
  }
  /** NULL on a zero divisor (S14). The dividend's type, as the contracts say (`FloorQuotient`). */
  floordiv(other: unknown): Ex {
    const rhs = this.#operand(other);
    return this.#derive(freeze({ kind: "bin", op: "INT_DIV_OR_NULL", lhs: this.node, rhs: rhs.node }), numbers("floordiv", this.rt, rhs.rt) ? nullable(this.rt) : ANY);
  }
  neg(): Ex { return this.#derive(freeze({ kind: "unary", op: "NEG", arg: this.node }), negatedType(this.rt)); }
  abs(): Ex { return this.#derive(freeze({ kind: "unary", op: "ABS", arg: this.node }), absoluteType(this.rt)); }
  /** The next wider type, for arithmetic that could wrap (S14). A conversion, so it needs to know the type (§6.2). */
  widen(): Ex {
    const rt = widenedType(this.rt);
    if (rt.kind === "any") fail("E-TYPE", "widen needs a column whose type is known.");
    return this.#derive(freeze({ kind: "cast", arg: this.node, to: rt.text }), rt);
  }

  // ---- floats: NaN is a value, and NULL the only missing marker (S3) ------------
  isNaN(): Ex { return this.#derive(this.#float("IS_NAN", "isNaN"), nullable(BOOL, this.rt.nullable)); }
  nanToNull(): Ex { return this.#derive(this.#float("NAN_TO_NULL", "nanToNull"), nullable(this.rt)); }

  /** NULL when the key is absent. */
  at(key: unknown): Ex {
    const { key: keyType, item } = this.rt;
    if (!keyType || !item) return fail("E-TYPE", `at needs a Map, not ${name(this.rt)}.`);
    return this.#derive(freeze({ kind: "at", base: this.node, key: lit(key, keyType) }), nullable(item));
  }

  // ---- reductions: offered on row expressions --------------------------------
  /** Counts non-NULL values. The free function `count()` counts rows (S3). */
  count(): Ex { return this.#reduce("count", UINT64); }
  /** Exact unless `approx` (S11). */
  nunique(options?: { approx?: unknown }): Ex { return this.#reduce("nunique", UINT64, approx(options)); }
  /** 0 for no rows; with `minCount`, NULL below that many values (S4). */
  sum(options?: { minCount?: unknown }): Ex {
    const rt = sumType(this.rt);
    return options?.minCount === undefined ? this.#reduce("sum", rt) : this.#reduce("sum", nullable(rt), { minCount: natural(options.minCount, "minCount") });
  }
  /** NULL for no values. */
  sumOrNull(): Ex { return this.sum({ minCount: 1 }); }
  /** The first and the last value in the order given, or in the frame's own (S1). */
  first(options?: { orderBy?: unknown }): Ex { return this.#reduce("first", nullable(this.rt), ordered(options)); }
  last(options?: { orderBy?: unknown }): Ex { return this.#reduce("last", nullable(this.rt), ordered(options)); }
  /** The value `n` rows earlier in the partition's order; a negative `n` looks ahead. */
  shift(n: unknown = 1, options?: { by?: unknown; orderBy?: unknown }): Ex {
    if (this.grain !== "row") fail("E-COMBO", "shift applies to a row expression.");
    if (!Number.isSafeInteger(n)) fail("E-TYPE", `shift takes a whole number of rows, not ${String(n)}.`);
    return this.#derive(freeze({ kind: "shift", arg: this.node, n: (n as number) + 0, by: keys(options?.by), orderBy: order(options?.orderBy) }), nullable(this.rt));
  }
  /** This row less the one `n` rows earlier. */
  diff(n?: unknown, options?: { by?: unknown; orderBy?: unknown }): Ex { return this.sub(this.shift(n, options)); }
  /** NULL for no rows (S4). */
  mean(): Ex {
    if (this.rt.kind === "decimal") notYet("mean of a Decimal (S13)");
    if (!isNumeric(this.rt) && this.rt.kind !== "bool") fail("E-TYPE", `mean needs a number, not ${this.rt.text}.`);
    return this.#reduce("mean", nullable(FLOAT));
  }
  /** Over the values that are not NaN, and NaN when there is nothing else (S3). A type with no order has neither (contracts: types.json). */
  min(): Ex { return this.#reduce("min", rankedType(this.rt, "min")); }
  max(): Ex { return this.#reduce("max", rankedType(this.rt, "max")); }
  /** R-7 interpolation, exact unless `approx` (S11). */
  quantile(p: number, options?: { approx?: unknown }): Ex {
    if (this.rt.kind === "decimal") notYet("Exact quantiles of a Decimal (O-5)");
    if (!isNumeric(this.rt)) fail("E-TYPE", `quantile needs a number, not ${this.rt.text}.`);
    if (typeof p !== "number" || !(p >= 0 && p <= 1)) fail("E-TYPE", `A quantile level is from 0 to 1, not ${String(p)}.`);
    return this.#reduce("quantile", nullable(FLOAT), { p: String(p), ...approx(options) });
  }
  median(options?: { approx?: unknown }): Ex { return this.quantile(0.5, options); }
  /** Sample statistics unless `ddof: 0`; NULL for fewer than two values (S12). */
  std(options?: { ddof?: unknown }): Ex { return this.#stat("std", ddof(options)); }
  var(options?: { ddof?: unknown }): Ex { return this.#stat("var", ddof(options)); }
  cov(other: unknown, options?: { ddof?: unknown }): Ex { return this.#stat("cov", ddof(options), other); }
  corr(other: unknown): Ex { return this.#stat("corr", {}, other); }
  wavg(weight: unknown): Ex {
    if (this.rt.kind === "decimal") notYet("wavg of a Decimal (S13)");
    return this.#stat("wavg", {}, weight);
  }
  ewm(options: { halflife?: unknown; orderBy?: unknown }): Ex {
    const half = options?.halflife as { rows?: unknown } | undefined;
    const halflife = half !== null && typeof half === "object" && !Array.isArray(half) ? freeze({ rows: natural(half.rows, "A halflife in rows", 1) }) : fixedDuration(half);
    return this.#stat("ewm", { halflife, ...ordered(options) });
  }

  // ---- combinators: offered on reductions -------------------------------------
  /** Restricts the reduction to matching rows. */
  where(predicate: unknown): Ex {
    if (this.node.kind !== "agg") return fail("E-COMBO", "where applies to a single reduction.");
    const { node, rt } = row(predicate, "The predicate of where");
    if (!isBool(rt)) fail("E-TYPE", "where takes a row predicate.");
    const condition: Node = this.node.where ? freeze({ kind: "bin", op: "AND", lhs: this.node.where, rhs: node }) : node;
    return this.#derive(freeze({ ...this.node, where: condition }), this.rt);
  }
  distinct(): Ex {
    if (this.node.kind !== "agg") return fail("E-COMBO", "distinct applies to a single reduction.");
    return this.#derive(freeze({ ...this.node, distinct: true }), this.rt);
  }

  // ---- scopes: a reduction, or a composite of them, becomes a row expression (S21) ----
  cum(options?: { by?: unknown; orderBy?: unknown; support?: unknown }): Ex {
    return this.#scope({ kind: "cum", by: keys(options?.by), orderBy: order(options?.orderBy), support: support(options) });
  }
  over(options?: { by?: unknown; support?: unknown }): Ex {
    return this.#scope({ kind: "over", by: keys(options?.by), support: support(options) });
  }

  // ---- helpers ---------------------------------------------------------------
  #derive(node: Node, rt: RType, grain: Grain = this.grain): Ex {
    return new Ex(node, grain, rt, false);
  }

  #needBool(what: string): void {
    if (!isBool(this.rt)) fail("E-TYPE", `${what} needs a boolean, not ${this.rt.text || this.rt.kind}.`);
  }

  /** An expression of the same grain, or a literal of this expression's type. */
  #operand(other: unknown): Ex {
    if (other instanceof Ex) {
      if (other.grain !== this.grain) fail("E-COMBO", "A reduction and a row expression do not mix; give the reduction a scope first.");
      return other;
    }
    if (other instanceof Placeholder) fail("E-PARAM", `Outside a comparison the parameter ${JSON.stringify(other.name)} needs a type: param(name, type).`);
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
    for (const [closed, { node }] of [[this, rhs], [rhs, this]] as const) if (closed.rt.kind === "enum" && node.kind === "lit" && node.type !== closed.rt.text) canonical(node.value, closed.rt);
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), nullable(BOOL, this.rt.nullable || rhs.rt.nullable));
  }

  #ordered(op: BinOp, other: unknown): Ex {
    if (this.rt.kind === "enum") fail("E-TYPE", "An Enum has no order; compare with eq, ne or isIn.");
    // A UUID and an address sort as the server sorts them (S2), and have no order to compare by (contracts: types.json).
    if (/^(bool|array|map|opaque|uuid|ip)$/.test(this.rt.kind)) fail("E-TYPE", `${this.rt.text} has no order; compare with eq, ne or isIn.`);
    return this.#compare(op, other);
  }

  #logic(op: "AND" | "OR", other: unknown): Ex {
    this.#needBool(op.toLowerCase());
    if (!(other instanceof Ex) || !isBool(other.rt)) return fail("E-TYPE", `${op.toLowerCase()} takes a boolean expression.`);
    if (other.grain !== this.grain) fail("E-COMBO", "A reduction and a row expression do not mix.");
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: other.node }), nullable(BOOL, this.rt.nullable || other.rt.nullable));
  }

  #arith(op: Arith, other: unknown): Ex {
    const rhs = this.#operand(other);
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), arithmeticType(op, this.rt, rhs.rt));
  }

  #reduce(kernel: Kernel, rt: RType, options: Options = {}, ...more: readonly Node[]): Ex {
    if (this.grain !== "row") fail("E-COMBO", `${kernel} of a reduction: a reduction has no reduction of its own.`);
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

  #scope(scope: Scope): Ex {
    if (this.grain !== "agg") fail("E-COMBO", `${scope.kind} applies to a reduction: there is nothing here to give a scope.`);
    return this.#derive(freeze({ kind: "window", body: this.node, scope: freeze(scope) }), this.rt, "row");
  }
}

const isBool = (rt: RType): boolean => rt.kind === "bool" || rt.kind === "any";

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
  if (rt.kind === "float" && value === "NaN") fail("E-TYPE", `${what} is NaN, and a comparison with NaN is false for every row, or true for every row under ne (S27).`, { suggestion: "Test NaN with isNaN()." });
}

/** A literal of type `rt` that a comparison or a list holds. */
const compared = (node: Node, rt: RType): Node => {
  if (node.kind === "lit") noNaN(node.value, rt, "A literal compared");
  return node;
};

/** The fix for one of the two pairs S27 says do not compare, and nothing for any other pair. */
const castOneSide = (a: RType, b: RType): string | undefined => {
  const kinds = `${a.kind} ${b.kind}`;
  if (/^(date time|time date)$/.test(kinds)) return "Cast one side, in a stated zone.";
  if (/^(float decimal|decimal float)$/.test(kinds)) return "Cast one side: d.cast(t.Float64), or the float to a decimal.";
  return undefined;
};

/** A literal node of type `rt`, validated (S23, S25). */
export function lit(value: unknown, rt: RType): Node {
  // A type with no text, such as that of `ago()`, is not one a literal can be given.
  const node: Node = freeze({ kind: "lit", type: rt.text, value: canonical(value, rt.text ? rt : ANY) });
  nodeType.set(node, nullable(rt, false));
  return node;
}

/** A typed literal, for the cases S23 refuses to guess: `lit("1.5", t.Decimal(18, 4))`. */
export function literal(value: unknown, type: unknown): Ex {
  const { rt } = typeSpec(type, "lit");
  if (value === null) return notYet("lit(null, type)");
  return new Ex(lit(value, rt), "row", nullable(rt, false));
}

/** An instant whose server type is not known until it stands beside a column. */
const INSTANT: RType = freeze({ kind: "time", nullable: false, text: "" });

/** "Now" minus `back`: a node of the plan, bound when the query runs, so nothing here reads a clock (spec §11.3, L10). */
export function ago(back: unknown): Ex {
  return new Ex(freeze({ kind: "relativeTime", back: fixedDuration(back) }), "row", INSTANT, false);
}

/** `if / else if / else` over row expressions of one type. With no `otherwise`, NULL where no branch holds. */
export function when(branches: unknown, otherwise?: unknown): Ex {
  let rt: RType | undefined;
  let nulls = otherwise === undefined || otherwise === null;
  const same = (value: Ex): Ex => {
    rt ??= value.rt;
    if (value.rt.text !== rt.text) fail("E-TYPE", `The branches of when have one type: ${name(rt)}, not ${name(value.rt)}.`);
    nulls ||= value.rt.nullable;
    return value;
  };
  const made = list(Array.isArray(branches) ? branches : null).map((pair) => {
    const [condition, value] = list(pair);
    const test = row(condition, "A condition of when");
    if (!isBool(test.rt)) fail("E-TYPE", `A condition of when is a boolean, not ${name(test.rt)}.`);
    return freeze([test.node, same(row(value, "A branch of when")).node] as const);
  });
  if (!rt) return fail("E-TYPE", "when takes at least one [condition, value] pair.");
  const last = nulls ? null : same(otherwise instanceof Ex ? row(otherwise, "The otherwise of when") : new Ex(lit(otherwise, rt), "row", nullable(rt, false), false)).node;
  return new Ex(freeze({ kind: "case", branches: freeze(made), otherwise: last }), "row", nullable(rt, nulls), false);
}

const named = (kind: "unique" | "notNull", field: "keys" | "columns") => (...columns: readonly unknown[]) =>
  columns.length ? freeze({ law: freeze({ kind, [field]: freeze(columns.map(ident)) }) }) : fail("E-TYPE", `law.${kind} needs at least one column.`);

/** Laws as a user writes them (spec §8.3). `frame.expect` checks their columns against its schema. */
export const law = freeze({
  unique: named("unique", "keys"),
  notNull: named("notNull", "columns"),
  /** At the granularity of time unless `"sequence"` is asked for, which is the stricter of the two (spec §8.2). */
  causal: (options?: { granularity?: unknown }) => freeze({ law: freeze({ kind: "causal", granularity: choice(options?.granularity ?? "time", "granularity", ...GRANULARITIES) }) }),
});

/** The number of rows, as a reduction (S3). */
export function count(): Ex {
  return new Ex(freeze({ kind: "agg", kernel: "count", args: freeze([]), options: freeze({}), where: null, distinct: false }), "agg", UINT64, false);
}

export function checkParamName(name: unknown): string {
  const checked = paramName(name);
  if (checked.startsWith("_chdf_")) fail("E-NAME", `Names that begin with _chdf_ are reserved (§10): ${checked}.`);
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

/** A placeholder bound later with `frame.bind` (S25, S26). */
export const param = Object.assign(makeParam(true), { optional: makeParam(false) });

// What the contracts specify and this build does not have yet. Each says so by name.
// Each waits for something the builder cannot settle: `mod` for its result type (O-17), `pctChange` for its
// formula, `roll` for the default of `minPeriods`, and `plus`, `minus`, `keys` and the accessors below for
// how a built-in function is written in a plan.
const LATER = ["mod", "pctChange", "roll", "plus", "minus", "keys"];
for (const name of LATER) {
  Object.defineProperty(Ex.prototype, name, { value: () => notYet(`${name}()`), writable: false });
}
for (const name of ["str", "bytes", "dt", "arr"]) {
  Object.defineProperty(Ex.prototype, name, { get: () => notYet(`The .${name} accessor`) });
}
Object.freeze(Ex.prototype);
