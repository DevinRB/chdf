// Expressions and reductions. An `Ex` is a frozen plan node with the grain it
// lives at ("row" or "agg") and what is known of its type. Its public type is
// `Expr` / `Agg` in spec/contracts.ts; this is the part of it that is built.

import { fail, notYet } from "./errors.ts";
import { ANY, BOOL, FLOAT, UINT64, comparable, isNumeric, nullable, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, type Canonical } from "./value.ts";

export type Grain = "row" | "agg";

/** The expression nodes built so far: a subset of `ExprNode` in the contracts, with the same shapes. */
export type Node =
  | { readonly kind: "col"; readonly name: string }
  | { readonly kind: "param"; readonly name: string; readonly type?: string; readonly many?: true; readonly optional?: true }
  | { readonly kind: "lit"; readonly type: string; readonly value: Canonical }
  | { readonly kind: "unary"; readonly op: "NOT" | "IS_NULL"; readonly arg: Node }
  | { readonly kind: "bin"; readonly op: BinOp; readonly lhs: Node; readonly rhs: Node }
  | { readonly kind: "in"; readonly arg: Node; readonly values: readonly Node[] }
  | {
      readonly kind: "agg";
      readonly kernel: Kernel;
      readonly args: readonly Node[];
      readonly options: { readonly p?: string };
      readonly where: Node | null;
      readonly distinct: boolean;
    };

export type BinOp = "ADD" | "SUB" | "MUL" | "DIV" | "EQ" | "NEQ" | "LT" | "LTE" | "GT" | "GTE" | "AND" | "OR";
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

function arithmetic(op: "ADD" | "SUB" | "MUL", a: RType, b: RType): RType {
  if (!isNumeric(a) || !isNumeric(b)) fail("E-TYPE", `Arithmetic needs numbers, not ${a.text || a.kind} and ${b.text || b.kind}.`);
  if (a.kind === "any" || b.kind === "any") return ANY;
  if (a.kind === "decimal" || b.kind === "decimal") notYet("Decimal arithmetic (S13)");
  const isNull = a.nullable || b.nullable;
  if (a.kind === "float" || b.kind === "float") return nullable(FLOAT, isNull);
  const bits = Math.max(a.bits ?? 64, b.bits ?? 64);
  const wide = bits >= 64 ? bits : bits * 2;
  const signed = op === "SUB" || a.signed !== false || b.signed !== false;
  return freeze({ kind: "int", nullable: isNull, text: `${signed ? "Int" : "UInt"}${wide}`, bits: wide, signed });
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
    if (!isNumeric(this.rt) || !isNumeric(rhs.rt)) fail("E-TYPE", "Division needs numbers.");
    if (this.rt.kind === "decimal" || rhs.rt.kind === "decimal") notYet("Decimal division (S13)");
    return this.#derive(freeze({ kind: "bin", op: "DIV", lhs: this.node, rhs: rhs.node }), nullable(FLOAT, this.rt.nullable || rhs.rt.nullable));
  }

  // ---- reductions: offered on row expressions --------------------------------
  /** Counts non-NULL values. The free function `count()` counts rows (S3). */
  count(): Ex { return this.#reduce("count", UINT64); }
  /** Exact (S11). */
  nunique(): Ex { return this.#reduce("nunique", UINT64); }
  /** 0 for no rows (S4). */
  sum(): Ex {
    if (this.rt.kind === "bool") return this.#reduce("sum", UINT64);
    if (!isNumeric(this.rt)) fail("E-TYPE", `sum needs a number, not ${this.rt.text}.`);
    if (this.rt.kind === "int") {
      const bits = Math.max(this.rt.bits ?? 64, 64);
      return this.#reduce("sum", freeze({ ...this.rt, nullable: false, bits, text: `${this.rt.signed === false ? "UInt" : "Int"}${bits}` }));
    }
    return this.#reduce("sum", nullable(this.rt, false));
  }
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

  #arith(op: "ADD" | "SUB" | "MUL", other: unknown): Ex {
    const rhs = this.#operand(other);
    return this.#derive(freeze({ kind: "bin", op, lhs: this.node, rhs: rhs.node }), arithmetic(op, this.rt, rhs.rt));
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

const PARAM = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function checkParamName(name: unknown): string {
  if (typeof name !== "string" || !PARAM.test(name)) return fail("E-NAME", `${JSON.stringify(name)} is not a parameter name.`);
  if (name.startsWith("_chdf_")) fail("E-NAME", `Names that begin with _chdf_ are reserved (§10): ${name}.`);
  return name;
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
  "fillNull", "cast", "as", "floordiv", "mod", "pow", "neg", "abs", "widen", "isNaN", "nanToNull", "first", "last",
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
