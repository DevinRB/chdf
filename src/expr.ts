// Expressions and reductions. An `Ex` is a frozen plan node with the grain it
// lives at ("row" or "agg") and what is known of its type. Its public type is
// `Expr` / `Agg` in spec/contracts.ts; this is the part of it that is built.

import { paramName } from "./classify.ts";
import { fail, notYet } from "./errors.ts";
import { ANY, BOOL, FLOAT, UINT64, comparable, isNumeric, nullable, t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, type Canonical } from "./value.ts";

export type Grain = "row" | "agg";

/** The expression nodes built so far: a subset of `ExprNode` in the contracts, with the same shapes. */
export type Node =
  | { readonly kind: "col"; readonly name: string }
  | { readonly kind: "param"; readonly name: string; readonly type?: string; readonly many?: true; readonly optional?: true }
  | { readonly kind: "lit"; readonly type: string; readonly value: Canonical }
  | { readonly kind: "unary"; readonly op: "NOT" | "IS_NULL" | "NEG" | "ABS"; readonly arg: Node }
  | { readonly kind: "bin"; readonly op: BinOp; readonly lhs: Node; readonly rhs: Node }
  | { readonly kind: "cast"; readonly arg: Node; readonly to: string }
  | { readonly kind: "in"; readonly arg: Node; readonly values: readonly Node[] }
  | {
      readonly kind: "agg";
      readonly kernel: Kernel;
      readonly args: readonly Node[];
      readonly options: { readonly p?: string };
      readonly where: Node | null;
      readonly distinct: boolean;
    };

export type BinOp = "ADD" | "SUB" | "MUL" | "DIV" | "POW" | "EQ" | "NEQ" | "LT" | "LTE" | "GT" | "GTE" | "AND" | "OR";
export type Kernel = "count" | "sum" | "mean" | "min" | "max" | "nunique" | "quantile";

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

// ---- The type table (spec §6.1) ----------------------------------------------
//
// What each arithmetic operator and each numeric reduction gives, for every
// numeric type. test/types.test.ts walks spec/data/types.json and holds these
// functions to two things, cell by cell: the contracts' answer, and the type the
// server describes for the SQL the compiler emits. The compiler types its stages
// with the same functions, so there is one table and not two. Where the server
// and the contracts disagree the cell refuses by name, and the test lists it.

type Arith = "ADD" | "SUB" | "MUL";

const name = (rt: RType): string => rt.text || rt.kind;
const wide = (rt: RType): boolean => rt.kind === "int" && (rt.bits ?? 64) >= 128;
const int = (bits: number, signed: boolean): RType => t[`${signed ? "Int" : "UInt"}${bits}` as "Int8"].rt;
/** The next size up; 256 bits is the last. */
const next = (bits: number): number => Math.min(bits * 2, 256);

/** Whether every operand has a known type. An operand that is not a number is `E-TYPE`. */
function numbers(what: string, ...operands: readonly RType[]): boolean {
  for (const rt of operands) if (!isNumeric(rt)) fail("E-TYPE", `${what} needs numbers, not ${name(rt)}.`);
  return operands.every((rt) => rt.kind !== "any");
}

/** `+`, `-` and `*`. Integers follow the server's promotion (S24); a float beside anything is `Float64`. */
export function arithmeticType(op: Arith, a: RType, b: RType): RType {
  if (!numbers("Arithmetic", a, b)) return ANY;
  const isNull = a.nullable || b.nullable;
  if (a.kind === "float" || b.kind === "float") {
    // The contracts say a float, and the server has no such operation (error 43).
    if (wide(a) || wide(b)) notYet(`Arithmetic between ${name(a)} and ${name(b)}`);
    return nullable(FLOAT, isNull);
  }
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
  const bits = a.bits ?? 64;
  // The contracts say the next size up (O-17), and the server keeps 64 and 128 bits.
  if (bits === 64 || bits === 128) notYet(`neg() of ${name(a)}`);
  return nullable(int(next(bits), true), a.nullable);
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

/** `pow`: `Float64`, NULL when the base is. */
export function powerType(a: RType, exponent: RType): RType {
  if (!numbers("pow", a, exponent)) return ANY;
  // The contracts say a float for every base and exponent, and the server has no pow of 128 bits or more (error 43).
  if (wide(a) || wide(exponent)) notYet(`pow() with ${name(wide(a) ? a : exponent)}`);
  // The contracts give the result the nullability of the base alone, and the server's is NULL when the exponent is.
  if (exponent.nullable && !a.nullable) notYet("pow() with a Nullable exponent under a base that is not Nullable");
  return nullable(FLOAT, a.nullable);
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

  isIn(values: unknown): Ex {
    if (values instanceof Placeholder) {
      const node: Node = freeze({ kind: "param", name: values.name, many: true, ...(values.required ? {} : { optional: true }) });
      return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze([node]) }), nullable(BOOL, this.rt.nullable));
    }
    if (!Array.isArray(values)) fail("E-TYPE", "isIn takes a list of values or a placeholder.");
    const list = (values as unknown[]).map((value) => lit(value, this.rt));
    return this.#derive(freeze({ kind: "in", arg: this.node, values: freeze(list) }), nullable(BOOL, this.rt.nullable));
  }

  /** Tests NULL only. NaN is a value (S3). */
  isNull(): Ex { return this.#derive(freeze({ kind: "unary", op: "IS_NULL", arg: this.node }), BOOL); }
  notNull(): Ex { return this.isNull().not(); }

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
  neg(): Ex { return this.#derive(freeze({ kind: "unary", op: "NEG", arg: this.node }), negatedType(this.rt)); }
  abs(): Ex { return this.#derive(freeze({ kind: "unary", op: "ABS", arg: this.node }), absoluteType(this.rt)); }
  /** The next wider type, for arithmetic that could wrap (S14). A conversion, so it needs to know the type (§6.2). */
  widen(): Ex {
    const rt = widenedType(this.rt);
    if (rt.kind === "any") fail("E-TYPE", "widen needs a column whose type is known.");
    return this.#derive(freeze({ kind: "cast", arg: this.node, to: rt.text }), rt);
  }

  // ---- reductions: offered on row expressions --------------------------------
  /** Counts non-NULL values. The free function `count()` counts rows (S3). */
  count(): Ex { return this.#reduce("count", UINT64); }
  /** Exact (S11). */
  nunique(): Ex { return this.#reduce("nunique", UINT64); }
  /** 0 for no rows (S4). */
  sum(): Ex { return this.#reduce("sum", sumType(this.rt)); }
  /** NULL for no rows (S4). */
  mean(): Ex {
    if (this.rt.kind === "decimal") notYet("mean of a Decimal (S13)");
    if (!isNumeric(this.rt) && this.rt.kind !== "bool") fail("E-TYPE", `mean needs a number, not ${this.rt.text}.`);
    return this.#reduce("mean", nullable(FLOAT));
  }
  min(): Ex { return this.#reduce("min", nullable(this.rt)); }
  max(): Ex { return this.#reduce("max", nullable(this.rt)); }
  /** R-7 interpolation, exact (S11). */
  quantile(p: number): Ex {
    if (this.rt.kind === "decimal") notYet("Exact quantiles of a Decimal (O-5)");
    if (!isNumeric(this.rt)) fail("E-TYPE", `quantile needs a number, not ${this.rt.text}.`);
    if (typeof p !== "number" || !(p >= 0 && p <= 1)) fail("E-TYPE", `A quantile level is from 0 to 1, not ${String(p)}.`);
    return this.#reduce("quantile", nullable(FLOAT), { p: String(p) });
  }
  median(): Ex { return this.quantile(0.5); }

  // ---- combinators: offered on reductions -------------------------------------
  /** Restricts the reduction to matching rows. */
  where(predicate: unknown): Ex {
    if (this.node.kind !== "agg") return fail("E-COMBO", "where applies to a single reduction.");
    if (!(predicate instanceof Ex) || predicate.grain !== "row" || !isBool(predicate.rt)) fail("E-TYPE", "where takes a row predicate.");
    const condition: Node = this.node.where ? freeze({ kind: "bin", op: "AND", lhs: this.node.where, rhs: predicate.node }) : predicate.node;
    return this.#derive(freeze({ ...this.node, where: condition }), this.rt);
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
    if (!comparable(this.rt, rhs.rt)) fail("E-TYPE", `${this.rt.text || this.rt.kind} is not comparable with ${rhs.rt.text || rhs.rt.kind}.`);
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), nullable(BOOL, this.rt.nullable || rhs.rt.nullable));
  }

  #ordered(op: BinOp, other: unknown): Ex {
    if (this.rt.kind === "enum") fail("E-TYPE", "An Enum has no order; compare with eq, ne or isIn.");
    if (this.rt.kind === "bool" || this.rt.kind === "array" || this.rt.kind === "map" || this.rt.kind === "opaque") {
      fail("E-TYPE", `${this.rt.text} has no order.`);
    }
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

  #reduce(kernel: Kernel, rt: RType, options: { p?: string } = {}): Ex {
    if (this.grain !== "row") fail("E-COMBO", `${kernel} of a reduction: a reduction has no reduction of its own.`);
    return this.#derive(freeze({ kind: "agg", kernel, args: freeze([this.node]), options: freeze(options), where: null, distinct: false }), rt, "agg");
  }
}

const isBool = (rt: RType): boolean => rt.kind === "bool" || rt.kind === "any";

/** A literal node of type `rt`, validated (S23, S25). */
export function lit(value: unknown, rt: RType): Node {
  const node: Node = freeze({ kind: "lit", type: rt.text, value: canonical(value, rt) });
  nodeType.set(node, nullable(rt, false));
  return node;
}

/** A typed literal, for the cases S23 refuses to guess: `lit("1.5", t.Decimal(18, 4))`. */
export function literal(value: unknown, type: TypeSpecImpl): Ex {
  if (!type || typeof type !== "object" || !("rt" in type)) return fail("E-TYPE", "lit takes a value and a type from t.");
  if (value === null) return notYet("lit(null, type)");
  return new Ex(lit(value, type.rt), "row", nullable(type.rt, false));
}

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
  return (name: string, type?: TypeSpecImpl): Placeholder | Ex => {
    checkParamName(name);
    if (type === undefined) return new Placeholder(name, required);
    const node: Node = freeze({ kind: "param", name, type: type.rt.text, ...(required ? {} : { optional: true }) });
    nodeType.set(node, type.rt);
    return new Ex(node, "row", type.rt, false);
  };
}

/** A placeholder bound later with `frame.bind` (S25, S26). */
export const param = Object.assign(makeParam(true), { optional: makeParam(false) });

// What the contracts specify and this build does not have yet. Each says so by name.
const LATER = [
  "fillNull", "cast", "as", "floordiv", "mod", "isNaN", "nanToNull", "first", "last",
  "shift", "sumOrNull", "std", "var", "cov", "corr", "wavg", "ewm", "diff", "pctChange", "distinct", "roll", "cum", "over",
  "plus", "minus", "at", "keys",
];
for (const name of LATER) {
  Object.defineProperty(Ex.prototype, name, { value: () => notYet(`${name}()`), writable: false });
}
for (const name of ["str", "bytes", "dt", "arr"]) {
  Object.defineProperty(Ex.prototype, name, { get: () => notYet(`The .${name} accessor`) });
}
Object.freeze(Ex.prototype);
