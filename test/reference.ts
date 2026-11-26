// The reference interpreter (spec §14, "Property-based"): a second implementation of what a
// plan means, written to be read and not to be fast. It takes a plan as plain data, the form
// `canonicalize` writes and `loadPlan` reads, and tables as canonical text, and returns rows.
//
// What it shares with the library, and nothing else:
//   - the *types* of a plan and of an expression node (`src/plan.ts`, `src/expr.ts`), erased at run time;
//   - `spec/data/types.json`, the normative table of what arithmetic gives (spec §6.1, §14).
// It imports no code from `src/`. It reads type text, canonical values and bound values itself,
// and it never sees SQL. Integers, decimals, dates and instants are `bigint`, so nothing exact
// passes through a double (L5).
//
// Where the spec does not say what a result is, the interpreter does not choose silently. It
// answers as `READINGS` says, or it answers and names the case in `Answer.unspecified`; a case
// whose answer the spec leaves open to more than one result is named in `Answer.indeterminate`.
// The generator draws again when either list is not empty, and the lists are reported, not hidden.

import table from "../spec/data/types.json" with { type: "json" };
import type { Node } from "../src/expr.ts";
import type { Plan, PlanNode, SortKey } from "../src/plan.ts";

// ---- what the spec leaves open ------------------------------------------------------

/** Cases the spec does not decide. The interpreter names each one it meets, and the generator excludes them. */
export const UNSPECIFIED = {
  "nan-compare": "A comparison (eq, ne, lt, le, gt, ge, between, isIn) with NaN on either side. S3 says NaN is a value; nothing says whether it equals itself or where it stands. The server: NaN = NaN is false, and NaN IN (NaN) is true.",
  "nan-order": "NaN under sortBy, min, max or quantile. S2 places NULL and is silent on NaN. The server sorts NaN beside NULL, and min and max skip it.",
  "float-identity": "NaN or -0 as a group key, under distinct, or counted by nunique. Nothing says whether NaN is one value, or whether -0 and 0 are one. The server: NaN is one value, and -0 and 0 are two.",
  "signed-zero": "min or max over both -0 and 0, which compare equal, and a sum or mean of zeros with a -0 among them: nothing says which zero is returned. The server's sum of one -0 is -0, where 0 + -0 is 0.",
  "enum-order": "sortBy, min or max on an Enum. The builders refuse lt on one (\"an Enum has no order\") and accept these. distinctValues and valueCounts sort by the value, so both reach it. The interpreter answers in declaration order, as the server does.",
  "opaque-order": "lt, le, gt, ge, sortBy, min or max on a UUID or an IP address. The builders accept them and nothing gives the order. The server orders a UUID by its second half first.",
  "decimal-vs-float": "A Decimal column compared with a Float column. S13 covers decimal arithmetic and says nothing of this comparison. Exactly, Decimal 0.1 is not Float64 0.1; the server says it is.",
  "date-vs-time": "A Date compared with a DateTime. The builders accept it, and nothing says in which zone the date begins.",
  "in-null-empty": "isIn of an empty list when the value is NULL. A literal empty list lowers to false and a bound one to IN, which is NULL on the server.",
  "mean-overflow": "mean over integers whose exact sum does not fit the type their sum has (64 bits, or the input's 128 or 256). S14 says sum can wrap and is silent on mean. The server's mean wraps: the mean of two Int64 maxima is -1, and of UInt128's maximum and 1 it is 0.",
  "zero-in": "isIn where the value and an entry of the list are 0 and -0. They are equal under eq; the server's IN tells them apart.",
  "decimal-overflow": "A decimal sum that leaves its precision.",
} as const;
export type Unspecified = keyof typeof UNSPECIFIED;

/** Results the spec allows to differ between two correct runs. */
export const INDETERMINATE = {
  "limit-arbitrary": "A limit that cuts through rows the order does not separate (§5.2: on an unordered frame the result is arbitrary).",
  "float-sum-order": "A float sum or mean whose value depends on the order of addition (§17: no law promises bit-identical floats).",
} as const;
export type Indeterminate = keyof typeof INDETERMINATE;

/** Where the spec is brief and one reading is evident. The interpreter takes it, and says so here. */
export const READINGS: readonly string[] = [
  "Three-valued logic: a comparison or arithmetic with NULL is NULL, and/or/not are Kleene's, and a filter or a reduction's where keeps a row only when its predicate is true. The contracts type these results Nullable; the prose never states the rule.",
  "sortBy is not stable: rows whose keys tie come in any order, and a later sortBy replaces an earlier one.",
  "filter, select, assign, drop, rename and limit keep the order of their input (§5.2, \"kept\"); distinct and aggregation lose it.",
  "x / 0 is IEEE 754: an infinity, or NaN for 0 / 0. S14 gives NULL on a zero divisor to floordiv and mod only.",
  "pow is IEEE 754 pow: pow(1, NaN) and pow(-1, ±Infinity) are 1, where JavaScript's ** gives NaN.",
  "Integer arithmetic is exact and then wraps to the result type of spec/data/types.json (S14, S24). neg and abs of a float keep its width; a float result of two operands is Float64.",
  "An integer becomes a float by rounding to nearest, ties to even. Integers compare with floats exactly, as numbers.",
  "An Enum compares with a String as its label.",
  "Strings compare, sort, and are reduced by min and max, by their UTF-8 bytes (S19); an Enum equals by label.",
  "quantile(p) is R-7 over the non-NULL values as Float64: with h = (n - 1) p, v[floor h] + (h - floor h)(v[floor h + 1] - v[floor h]).",
  "A reduction's where applies before NULLs are skipped: count().where(p) counts the rows where p is true.",
  "dropNull on groupBy drops a row when any key is NULL.",
];

// ---- types ---------------------------------------------------------------------------

export type Kind = "bool" | "int" | "float" | "decimal" | "string" | "enum" | "date" | "time" | "uuid" | "ip";

export interface Ty {
  readonly kind: Kind;
  readonly nullable: boolean;
  /** Integer and float width, decimal precision. */
  readonly bits: number;
  readonly signed: boolean;
  /** Decimal digits after the point, or the digits of a second a tick is. */
  readonly scale: number;
  /** Enum labels in declaration order. */
  readonly labels: readonly string[];
  /** The type text with Nullable and LowCardinality removed. */
  readonly text: string;
}

/** NULL, or: bigint for integers, decimals (scaled), dates (days) and instants (ticks); number for floats; string for text, labels, UUIDs and addresses. */
export type Value = null | bigint | number | boolean | string;

/** Something the interpreter does not evaluate: a node it does not know, a parameter left unbound. */
export class Refusal extends Error {}
const refuse = (why: string): never => {
  throw new Refusal(why);
};

export function parseType(text: string): Ty {
  let inner = text;
  let nullable = false;
  for (let m; (m = /^(LowCardinality|Nullable)\((.*)\)$/s.exec(inner)); inner = m[2]!) if (m[1] === "Nullable") nullable = true;
  const base = { nullable, bits: 0, signed: false, scale: 0, labels: [] as string[], text: inner };
  let m: RegExpExecArray | null;
  if ((m = /^(U?)Int(8|16|32|64|128|256)$/.exec(inner))) return { ...base, kind: "int", bits: Number(m[2]), signed: m[1] === "" };
  if ((m = /^Float(32|64)$/.exec(inner))) return { ...base, kind: "float", bits: Number(m[1]), signed: true };
  if ((m = /^Decimal\((\d+), (\d+)\)$/.exec(inner))) return { ...base, kind: "decimal", bits: Number(m[1]), scale: Number(m[2]), signed: true };
  if (inner === "Bool") return { ...base, kind: "bool" };
  if (inner === "String" || /^FixedString\(\d+\)$/.test(inner)) return { ...base, kind: "string" };
  if (inner === "Date" || inner === "Date32") return { ...base, kind: "date" };
  if (/^DateTime(\('[^']*'\))?$/.test(inner)) return { ...base, kind: "time" };
  if ((m = /^DateTime64\((\d)(, '[^']*')?\)$/.exec(inner))) return { ...base, kind: "time", scale: Number(m[1]) };
  if (inner === "UUID") return { ...base, kind: "uuid" };
  if (inner === "IPv4" || inner === "IPv6") return { ...base, kind: "ip" };
  if ((m = /^Enum(?:8|16)\((.*)\)$/s.exec(inner))) {
    const members: [string, number][] = [];
    for (const one of m[1]!.matchAll(/'((?:[^'\\]|\\[^])*)' = (\d+)(?:, |$)/gs)) members.push([one[1]!.replace(/\\([^])/g, "$1"), Number(one[2])]);
    return { ...base, kind: "enum", labels: members.sort((a, b) => a[1] - b[1]).map(([label]) => label) };
  }
  return refuse(`the reference interpreter does not model the type ${text}`);
}

const INT = (bits: number, signed: boolean): Ty => parseType(`${signed ? "" : "U"}Int${bits}`);
const FLOAT64 = parseType("Float64");
const BOOL = parseType("Bool");
const UINT64 = INT(64, false);
const orNull = (ty: Ty, nullable = true): Ty => (ty.nullable === nullable ? ty : { ...ty, nullable });

/** A cell of a table or a literal of a plan: canonical text (spec §3.1 rules 3 and 4) to a value. */
export function fromCanonical(text: string | null, ty: Ty): Value {
  if (text === null) return null;
  switch (ty.kind) {
    case "int": case "date": case "time": return BigInt(text);
    case "decimal": {
      const [whole = "0", fraction = ""] = text.split(".");
      return BigInt(whole + fraction.padEnd(ty.scale, "0").slice(0, ty.scale));
    }
    case "float": {
      const x = text === "NaN" ? NaN : Number(text);
      return ty.bits === 32 ? Math.fround(x) : x;
    }
    case "bool": return text === "true";
    default: return text;
  }
}

/** A value as a caller binds it (a number, a bigint, a string, a boolean, a Date) to a value of the type beside it. */
export function fromBound(value: unknown, ty: Ty): Value {
  switch (ty.kind) {
    case "int": return BigInt(value as number | bigint);
    case "float": return ty.bits === 32 ? Math.fround(value as number) : (value as number);
    case "decimal": return fromCanonical(String(value), ty);
    case "bool": return value === true;
    case "date": return BigInt(Date.parse(`${String(value)}T00:00:00Z`) / 86_400_000);
    case "time": {
      // Milliseconds are all a Date holds, and all the generator binds.
      const ms = BigInt(value instanceof Date ? value.getTime() : Date.parse(String(value)));
      return ty.scale >= 3 ? ms * 10n ** BigInt(ty.scale - 3) : ms / 10n ** BigInt(3 - ty.scale);
    }
    case "uuid": return String(value).toLowerCase();
    default: {
      // A FixedString is its full width: a shorter value is padded with NUL bytes, as the server pads it.
      const fixed = /^FixedString\((\d+)\)$/.exec(ty.text);
      const text = String(value);
      return fixed ? text + "\0".repeat(Math.max(0, Number(fixed[1]) - new TextEncoder().encode(text).length)) : text;
    }
  }
}

// ---- numbers ---------------------------------------------------------------------------

const doubleBits = new DataView(new ArrayBuffer(8));
/** A finite double as m × 2^e, exactly. */
function parts(x: number): [m: bigint, e: number] {
  doubleBits.setFloat64(0, x);
  const bits = doubleBits.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const m = exponent === 0 ? fraction : fraction | (1n << 52n);
  return [bits >> 63n ? -m : m, (exponent === 0 ? 1 : exponent) - 1075];
}

/** A finite number of any numeric type as a fraction n / d with d > 0, exactly. */
function fraction(v: bigint | number, ty: Ty): [n: bigint, d: bigint] {
  if (typeof v === "bigint") return [v, ty.kind === "decimal" ? 10n ** BigInt(ty.scale) : 1n];
  const [m, e] = parts(v);
  return e >= 0 ? [m << BigInt(e), 1n] : [m, 1n << BigInt(-e)];
}

const sign = (n: bigint): number => (n < 0n ? -1 : n > 0n ? 1 : 0);

/** Two's complement: what is left of an exact result in a type of that width (S14). */
function wrap(n: bigint, ty: Ty): bigint {
  return ty.signed ? BigInt.asIntN(ty.bits, n) : BigInt.asUintN(ty.bits, n);
}

function toFloat(v: Value, ty: Ty): number | null {
  if (v === null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return ty.kind === "decimal" ? Number(v) / 10 ** ty.scale : Number(v);
  return refuse(`${ty.text} is not a number`);
}

/** IEEE 754 pow. JavaScript's differs in three cells: a base of 1 under NaN or an infinity, and -1 under an infinity. */
function power(x: number, y: number): number {
  if (x === 1) return 1;
  if (x === -1 && (y === Infinity || y === -Infinity)) return 1;
  return Math.pow(x, y);
}

const utf8 = new TextEncoder();
function bytewise(a: string, b: string): number {
  const [x, y] = [utf8.encode(a), utf8.encode(b)];
  for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return Math.sign(x.length - y.length);
}

const numeric = (ty: Ty): boolean => ty.kind === "int" || ty.kind === "float" || ty.kind === "decimal";
const typeKey = (ty: Ty): string => (ty.kind === "int" ? `${ty.signed ? "" : "u"}int${ty.bits}` : ty.kind);

/** A cell of spec/data/types.json as a type. `like` gives a float result its width where there is one operand. */
function resultType(key: string | undefined, what: string, like?: Ty): Ty {
  const m = /^(u?)int(\d+)$/.exec(key ?? "");
  if (m) return INT(Number(m[2]), m[1] === "");
  if (key === "float") return like?.kind === "float" ? orNull(like, false) : FLOAT64;
  if (key === "decimal" && like?.kind === "decimal") return orNull(like, false);
  return refuse(`${what} gives ${key ?? "nothing"} in spec/data/types.json, which the interpreter does not evaluate`);
}

// ---- expressions -----------------------------------------------------------------------

type Row = readonly Value[];
interface Col { readonly name: string; readonly ty: Ty }
/** An expression, ready to run: on one row, or, when it holds a reduction, on the rows of one group. */
interface Prepared { readonly ty: Ty; at(row: Row | null, group: readonly Row[] | null): Value }

/** A relation between verbs. `ranks` is the order: rows with the same rank tie, and null is no order at all. */
interface Rel { readonly cols: readonly Col[]; readonly rows: Row[]; readonly ranks: number[] | null }

export interface Table {
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  /** Canonical text per cell, NULL as null. */
  readonly rows: readonly (readonly (string | null)[])[];
}

export interface Answer {
  readonly columns: readonly { readonly name: string; readonly type: Ty }[];
  readonly rows: readonly Row[];
  /** Null when the result has no order. Otherwise one number per row: equal numbers are rows the order does not separate. */
  readonly ranks: readonly number[] | null;
  readonly unspecified: readonly Unspecified[];
  readonly indeterminate: readonly Indeterminate[];
}

/**
 * Told, as each is evaluated, the operands of a pow, and the integer and the decimal's scale where an integer is
 * compared with a decimal. A test uses it to stay clear of what a server is known to get wrong or to refuse.
 */
export type Watch = (what: "pow" | "decimal-int", x: number, y: number) => void;

class Machine {
  readonly unspecified = new Set<Unspecified>();
  readonly indeterminate = new Set<Indeterminate>();
  readonly #tables: ReadonlyMap<string, Table>;
  readonly #bindings: ReadonlyMap<string, unknown>;

  readonly #watch: Watch | undefined;

  constructor(tables: ReadonlyMap<string, Table>, bindings: ReadonlyMap<string, unknown>, watch?: Watch) {
    this.#tables = tables;
    this.#bindings = bindings;
    this.#watch = watch;
  }

  // ---- S26: an omitted optional parameter removes the criterion that mentions it ----

  #omitted(node: Extract<Node, { kind: "param" }>): boolean {
    return node.optional === true && this.#bindings.get(node.name) === undefined;
  }

  #mentionsOmitted(node: Node): boolean {
    switch (node.kind) {
      case "param": return this.#omitted(node);
      case "unary": case "cast": return this.#mentionsOmitted(node.arg);
      case "bin": return this.#mentionsOmitted(node.lhs) || this.#mentionsOmitted(node.rhs);
      case "in": return this.#mentionsOmitted(node.arg) || node.values.some((value) => this.#mentionsOmitted(value));
      case "agg": return node.args.some((arg) => this.#mentionsOmitted(arg)) || (node.where !== null && this.#mentionsOmitted(node.where));
      default: return false;
    }
  }

  /** The predicate that is left: a tree of and, or and not over criteria, without the criteria that go. Null when nothing is left. */
  #criteria(node: Node): Node | null {
    if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const lhs = this.#criteria(node.lhs);
      const rhs = this.#criteria(node.rhs);
      return lhs && rhs ? { ...node, lhs, rhs } : lhs ?? rhs;
    }
    if (node.kind === "unary" && node.op === "NOT") {
      const arg = this.#criteria(node.arg);
      return arg && { ...node, arg };
    }
    return this.#mentionsOmitted(node) ? null : node;
  }

  // ---- values ---------------------------------------------------------------------

  #bound(node: Extract<Node, { kind: "param" }>, ty: Ty): unknown {
    const value = this.#bindings.get(node.name);
    if (value === undefined || value === null) return refuse(`the parameter ${JSON.stringify(node.name)} is not bound`);
    return node.many ? (value as unknown[]).map((item) => fromBound(item, ty)) : fromBound(value, ty);
  }

  /** -1, 0 or 1 for two values that are not NULL, across the types that may stand beside each other. */
  #compare(a: Exclude<Value, null>, ta: Ty, b: Exclude<Value, null>, tb: Ty, ordered: boolean): number {
    if (numeric(ta) && numeric(tb)) {
      if ((ta.kind === "decimal") !== (tb.kind === "decimal") && (ta.kind === "float" || tb.kind === "float")) this.unspecified.add("decimal-vs-float");
      if (ta.kind === "decimal" && tb.kind === "int") this.#watch?.("decimal-int", Number(b), ta.scale);
      if (tb.kind === "decimal" && ta.kind === "int") this.#watch?.("decimal-int", Number(a), tb.scale);
      if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
      const infinite = (x: unknown): number => (x === Infinity ? 1 : x === -Infinity ? -1 : 0);
      if (infinite(a) || infinite(b)) return Math.sign(infinite(a) - infinite(b));
      const [n1, d1] = fraction(a as bigint | number, ta);
      const [n2, d2] = fraction(b as bigint | number, tb);
      return sign(n1 * d2 - n2 * d1);
    }
    if (ta.kind === "date" || ta.kind === "time") {
      if (ta.kind !== tb.kind) this.unspecified.add("date-vs-time");
      // Two instants, each in ticks of its own precision.
      const digits = BigInt(Math.max(ta.scale, tb.scale));
      return sign((a as bigint) * 10n ** (digits - BigInt(ta.scale)) - (b as bigint) * 10n ** (digits - BigInt(tb.scale)));
    }
    if (ta.kind === "bool") return Number(a) - Number(b);
    if ((ta.kind === "uuid" || ta.kind === "ip") && ordered && a !== b) this.unspecified.add("opaque-order");
    if (ta.kind === "enum" && tb.kind === "enum" && ordered) {
      if (a !== b) this.unspecified.add("enum-order");
      return Math.sign(ta.labels.indexOf(a as string) - tb.labels.indexOf(b as string));
    }
    return bytewise(a as string, b as string);
  }

  /** The order sortBy, min, max and quantile use, for two values of one type that are not NULL. NaN stands last here, and is named. */
  #order(a: Exclude<Value, null>, b: Exclude<Value, null>, ty: Ty): number {
    if (typeof a === "number" && typeof b === "number" && (Number.isNaN(a) || Number.isNaN(b))) {
      this.unspecified.add("nan-order");
      return Number(Number.isNaN(a)) - Number(Number.isNaN(b));
    }
    return this.#compare(a, ty, b, ty, true);
  }

  /** What makes two values one value: for a group key, distinct and nunique. */
  #identity(v: Value): string {
    if (typeof v === "number" && (Number.isNaN(v) || Object.is(v, -0))) this.unspecified.add("float-identity");
    return v === null ? "null" : `${typeof v} ${Object.is(v, -0) ? "-0" : String(v)}`;
  }

  // ---- expressions -----------------------------------------------------------------

  /** `peer` is the type beside a parameter that was written without one (S25). */
  prepare(node: Node, cols: readonly Col[], peer?: Ty): Prepared {
    switch (node.kind) {
      case "col": {
        const at = cols.findIndex((col) => col.name === node.name);
        if (at < 0) return refuse(`there is no column ${JSON.stringify(node.name)}`);
        return { ty: cols[at]!.ty, at: (row) => (row ? row[at]! : refuse(`the column ${JSON.stringify(node.name)} stands outside a reduction`)) };
      }
      case "lit": {
        const ty = parseType(node.type);
        const value = fromCanonical(node.value as string | null, ty);
        return { ty, at: () => value };
      }
      case "param": {
        const ty = node.type !== undefined ? parseType(node.type) : peer ? orNull(peer, false) : refuse(`the parameter ${JSON.stringify(node.name)} has no type`);
        const value = this.#bound(node, ty) as Value;
        return { ty, at: () => value };
      }
      case "unary": return this.#unary(node, cols);
      case "bin": return this.#binary(node, cols);
      case "cast": {
        const arg = this.prepare(node.arg, cols);
        const ty = orNull(parseType(node.to), arg.ty.nullable);
        const convert = (v: Value): Value => {
          if (v === null) return null;
          if (ty.kind === "float") return toFloat(v, arg.ty);
          if (ty.kind === "int" && typeof v === "bigint" && arg.ty.kind === "int") return wrap(v, ty);
          return refuse(`a cast of ${arg.ty.text} to ${node.to}`);
        };
        return { ty, at: (row, group) => convert(arg.at(row, group)) };
      }
      case "in": return this.#in(node, cols);
      case "agg": return this.#reduction(node, cols);
      default: return refuse(`the reference interpreter does not know the expression ${(node as { kind: string }).kind}`);
    }
  }

  #unary(node: Extract<Node, { kind: "unary" }>, cols: readonly Col[]): Prepared {
    const arg = this.prepare(node.arg, cols);
    switch (node.op) {
      case "NOT": return { ty: arg.ty, at: (row, group) => ((v) => (v === null ? null : !v))(arg.at(row, group)) };
      case "IS_NULL": return { ty: BOOL, at: (row, group) => arg.at(row, group) === null };
      case "NEG": case "ABS": {
        const op = node.op === "NEG" ? "neg" : "abs";
        const ty = orNull(resultType((table.unary[op] as Record<string, string>)[typeKey(arg.ty)], `${op} of ${arg.ty.text}`, arg.ty), arg.ty.nullable);
        return {
          ty,
          at: (row, group) => {
            const v = arg.at(row, group);
            if (v === null) return null;
            if (typeof v === "number") return op === "neg" ? -v : Math.abs(v);
            const n = op === "neg" || (v as bigint) < 0n ? -(v as bigint) : (v as bigint);
            return ty.kind === "decimal" ? n : wrap(n, ty);
          },
        };
      }
      default: return refuse(`the reference interpreter does not know the operator ${String((node as { op: string }).op)}`);
    }
  }

  #binary(node: Extract<Node, { kind: "bin" }>, cols: readonly Col[]): Prepared {
    const untyped = (side: Node): boolean => side.kind === "param" && side.type === undefined;
    const first = untyped(node.lhs) ? null : this.prepare(node.lhs, cols);
    const rhs = this.prepare(node.rhs, cols, first?.ty);
    const lhs = first ?? this.prepare(node.lhs, cols, rhs.ty);
    const nullable = lhs.ty.nullable || rhs.ty.nullable;
    const both = (ty: Ty, f: (a: Exclude<Value, null>, b: Exclude<Value, null>) => Value): Prepared => ({
      ty,
      at: (row, group) => {
        const a = lhs.at(row, group);
        const b = rhs.at(row, group);
        return a === null || b === null ? null : f(a, b);
      },
    });
    switch (node.op) {
      case "AND": case "OR": {
        // Kleene: false decides an and, true decides an or, and otherwise a NULL makes the result NULL.
        const decides = node.op === "OR";
        return {
          ty: orNull(BOOL, nullable),
          at: (row, group) => {
            const a = lhs.at(row, group);
            const b = rhs.at(row, group);
            if (a === decides || b === decides) return decides;
            return a === null || b === null ? null : !decides;
          },
        };
      }
      case "ADD": case "SUB": case "MUL": {
        const op = node.op.toLowerCase() as "add" | "sub" | "mul";
        const cell = (table.binary[op] as Record<string, Record<string, string>>)[typeKey(lhs.ty)]?.[typeKey(rhs.ty)];
        const ty = orNull(resultType(cell, `${lhs.ty.text} ${op} ${rhs.ty.text}`), nullable);
        if (ty.kind === "float") {
          return both(ty, (a, b) => {
            const [x, y] = [toFloat(a, lhs.ty)!, toFloat(b, rhs.ty)!];
            return op === "add" ? x + y : op === "sub" ? x - y : x * y;
          });
        }
        return both(ty, (a, b) => {
          const [x, y] = [a as bigint, b as bigint];
          return wrap(op === "add" ? x + y : op === "sub" ? x - y : x * y, ty);
        });
      }
      case "DIV": {
        const cell = (table.binary.div as Record<string, Record<string, string>>)[typeKey(lhs.ty)]?.[typeKey(rhs.ty)];
        return both(orNull(resultType(cell, `${lhs.ty.text} div ${rhs.ty.text}`), nullable), (a, b) => toFloat(a, lhs.ty)! / toFloat(b, rhs.ty)!);
      }
      case "POW": {
        resultType((table.unary.pow as Record<string, string>)[typeKey(lhs.ty)], `pow of ${lhs.ty.text}`);
        return both(orNull(FLOAT64, nullable), (a, b) => {
          const [x, y] = [toFloat(a, lhs.ty)!, toFloat(b, rhs.ty)!];
          this.#watch?.("pow", x, y);
          return power(x, y);
        });
      }
      case "EQ": case "NEQ": case "LT": case "LTE": case "GT": case "GTE": {
        const op = node.op;
        return both(orNull(BOOL, nullable), (a, b) => {
          if ((typeof a === "number" && Number.isNaN(a)) || (typeof b === "number" && Number.isNaN(b))) {
            this.unspecified.add("nan-compare");
            return op === "NEQ";
          }
          const c = this.#compare(a, lhs.ty, b, rhs.ty, op !== "EQ" && op !== "NEQ");
          return op === "EQ" ? c === 0 : op === "NEQ" ? c !== 0 : op === "LT" ? c < 0 : op === "LTE" ? c <= 0 : op === "GT" ? c > 0 : c >= 0;
        });
      }
      default: return refuse(`the reference interpreter does not know the operator ${String((node as { op: string }).op)}`);
    }
  }

  #in(node: Extract<Node, { kind: "in" }>, cols: readonly Col[]): Prepared {
    const arg = this.prepare(node.arg, cols);
    const first = node.values[0];
    const item = orNull(arg.ty, false);
    const list: Value[] = first?.kind === "param" && first.many ? (this.#bound(first, item) as Value[]) : node.values.map((value) => this.prepare(value, cols, item).at(null, null));
    const literal = !(first?.kind === "param" && first.many);
    return {
      ty: orNull(BOOL, arg.ty.nullable),
      at: (row, group) => {
        const v = arg.at(row, group);
        if (list.length === 0) {
          if (v === null) this.unspecified.add("in-null-empty");
          return literal || v !== null ? false : null;
        }
        if (v === null) return null;
        if ([v, ...list].some((x) => typeof x === "number" && Number.isNaN(x))) this.unspecified.add("nan-compare");
        if (v === 0 && list.some((x) => x === 0 && !Object.is(x, v))) this.unspecified.add("zero-in");
        return list.some((x) => x !== null && this.#compare(v, arg.ty, x, item, false) === 0);
      },
    };
  }

  // ---- reductions (S3, S4, S11) -----------------------------------------------------

  #reduction(node: Extract<Node, { kind: "agg" }>, cols: readonly Col[]): Prepared {
    if (node.distinct) return refuse("the reference interpreter does not know distinct reductions");
    const kept = node.where ? this.#criteria(node.where) : null;
    const where = kept ? this.prepare(kept, cols) : null;
    const matching = (group: readonly Row[] | null): readonly Row[] => {
      if (!group) return refuse("a reduction stands outside an aggregation");
      return where ? group.filter((row) => where.at(row, null) === true) : group;
    };
    const first = node.args[0];
    if (!first) {
      if (node.kernel !== "count") return refuse(`${node.kernel} without an argument`);
      return { ty: UINT64, at: (_, group) => BigInt(matching(group).length) };
    }
    const arg = this.prepare(first, cols);
    const ty = arg.ty;
    /** The values the reduction sees: NULL is skipped, and NaN is not (S3). */
    const values = (group: readonly Row[] | null): Exclude<Value, null>[] => matching(group).map((row) => arg.at(row, null)).filter((v) => v !== null);
    switch (node.kernel) {
      case "count": return { ty: UINT64, at: (_, group) => BigInt(values(group).length) };
      case "nunique": return { ty: UINT64, at: (_, group) => BigInt(new Set(values(group).map((v) => this.#identity(v))).size) };
      case "min": case "max": {
        const most = node.kernel === "max" ? 1 : -1;
        return {
          ty: orNull(ty),
          at: (_, group) => {
            const seen = values(group);
            if (seen.some((v) => Object.is(v, -0)) && seen.some((v) => Object.is(v, 0))) this.unspecified.add("signed-zero");
            return seen.reduce<Value>((best, v) => (best === null || this.#order(v, best, ty) * most > 0 ? v : best), null);
          },
        };
      }
      case "sum": {
        if (ty.kind === "bool") return { ty: UINT64, at: (_, group) => BigInt(values(group).filter((v) => v === true).length) };
        if (ty.kind === "decimal") {
          const wide = { ...parseType(`Decimal(${ty.bits > 38 ? 76 : 38}, ${ty.scale})`) };
          return {
            ty: wide,
            at: (_, group) => {
              const total = values(group).reduce<bigint>((sum, v) => sum + (v as bigint), 0n);
              if (total >= 10n ** BigInt(wide.bits) || total <= -(10n ** BigInt(wide.bits))) this.unspecified.add("decimal-overflow");
              return total;
            },
          };
        }
        const out = resultType((table.unary.sum as Record<string, string>)[typeKey(ty)], `sum of ${ty.text}`);
        if (out.kind === "float") return { ty: out, at: (_, group) => this.#floatSum(values(group) as number[]) };
        return { ty: out, at: (_, group) => wrap(values(group).reduce<bigint>((sum, v) => sum + (v as bigint), 0n), out) };
      }
      case "mean": {
        if (ty.kind !== "bool" && ty.kind !== "int" && ty.kind !== "float") return refuse(`mean of ${ty.text}`);
        return {
          ty: orNull(FLOAT64),
          at: (_, group) => {
            const seen = values(group);
            if (seen.length === 0) return null;
            if (ty.kind === "float") return this.#floatSum(seen as number[]) / seen.length;
            const total = seen.reduce<bigint>((sum, v) => sum + (typeof v === "boolean" ? BigInt(v) : (v as bigint)), 0n);
            if (ty.kind === "int" && wrap(total, INT(Math.max(ty.bits, 64), ty.signed)) !== total) this.unspecified.add("mean-overflow");
            return Number(total) / seen.length;
          },
        };
      }
      case "quantile": {
        if (!numeric(ty)) return refuse(`quantile of ${ty.text}`);
        const p = Number(node.options.p ?? "0.5");
        return {
          ty: orNull(FLOAT64),
          at: (_, group) => {
            const seen = values(group).map((v) => toFloat(v, ty)!).sort((a, b) => this.#order(a, b, FLOAT64));
            if (seen.length === 0) return null;
            const h = (seen.length - 1) * p;
            const low = Math.floor(h);
            return low + 1 >= seen.length ? seen[seen.length - 1]! : seen[low]! + (h - low) * (seen[low + 1]! - seen[low]!);
          },
        };
      }
      default: return refuse(`the reference interpreter does not know the kernel ${String(node.kernel)}`);
    }
  }

  /**
   * A float sum. The answer is the same in every order of addition when every partial sum is exact:
   * when the values are whole multiples of one power of two and their magnitudes add up to less than
   * 2^53 of it. Otherwise the order shows, and the case is named. NaN and the infinities do not depend
   * on the order once the finite part cannot overflow.
   */
  #floatSum(seen: readonly number[]): number {
    // Each value as an odd whole number times a power of two.
    const finite = seen.filter((v) => Number.isFinite(v) && v !== 0).map((v): [bigint, number] => {
      let [m, e] = parts(v);
      for (; m % 2n === 0n; m /= 2n) e++;
      return [m, e];
    });
    if (finite.length) {
      const least = Math.min(...finite.map(([, e]) => e));
      const magnitude = finite.reduce((sum, [m, e]) => sum + ((m < 0n ? -m : m) << BigInt(e - least)), 0n);
      if (magnitude >= 1n << 53n) this.indeterminate.add("float-sum-order");
    }
    const total = seen.reduce((sum, v) => sum + v, 0);
    if (total === 0 && seen.some((v) => Object.is(v, -0))) this.unspecified.add("signed-zero");
    return total;
  }

  // ---- verbs (spec §5.2) -----------------------------------------------------------

  run(node: PlanNode): Rel {
    switch (node.kind) {
      case "scan": {
        const found = this.#tables.get(`${node.database}.${node.table}`);
        if (!found) return refuse(`there is no table ${node.database}.${node.table}`);
        const cols = found.columns.map(({ name, type }) => ({ name, ty: parseType(type) }));
        return { cols, rows: found.rows.map((row) => row.map((cell, i) => fromCanonical(cell, cols[i]!.ty))), ranks: null };
      }
      case "filter": {
        const source = this.run(node.source);
        // Variadic predicates are ANDed, and a row stays when every one is true: NULL does not pass.
        const tests = node.predicates.map((predicate) => this.#criteria(predicate)).filter((left) => left !== null).map((left) => this.prepare(left, source.cols));
        const keep = source.rows.map((row) => tests.every((test) => test.at(row, null) === true));
        return { cols: source.cols, rows: source.rows.filter((_, i) => keep[i]), ranks: source.ranks && source.ranks.filter((_, i) => keep[i]) };
      }
      case "project": {
        const source = this.run(node.source);
        // Every expression reads the input: one assign cannot see what it is itself assigning.
        const made = node.exprs.map(([name, expr]) => ({ name, ...this.prepare(expr, source.cols) }));
        const out: { name: string; ty: Ty; at: Prepared["at"] }[] = [];
        if (node.mode === "select") out.push(...made);
        else {
          source.cols.forEach((col, i) => out.push(made.find((m) => m.name === col.name) ?? { name: col.name, ty: col.ty, at: (row) => row![i]! }));
          out.push(...made.filter((m) => !source.cols.some((col) => col.name === m.name)));
        }
        return { cols: out.map(({ name, ty }) => ({ name, ty })), rows: source.rows.map((row) => out.map((col) => col.at(row, null))), ranks: source.ranks };
      }
      case "drop": case "rename": {
        const source = this.run(node.source);
        const names = new Map(node.kind === "rename" ? node.pairs : []);
        const gone = new Set(node.kind === "drop" ? node.names : []);
        const kept = source.cols.map((col, i) => ({ col, i })).filter(({ col }) => !gone.has(col.name));
        return { cols: kept.map(({ col }) => ({ name: names.get(col.name) ?? col.name, ty: col.ty })), rows: source.rows.map((row) => kept.map(({ i }) => row[i]!)), ranks: source.ranks };
      }
      case "aggregate": {
        const source = this.run(node.source);
        if (node.bucket !== null) return refuse("the reference interpreter does not know buckets");
        const keys = node.keys.map(([name, expr]) => ({ name, ...this.prepare(expr, source.cols) }));
        const measures = node.measures.map(([name, expr]) => ({ name, ...this.prepare(expr, source.cols) }));
        // NULL is a key value and forms a group (S5). With no keys the whole frame is one group, rows or no rows (S4).
        const groups = new Map<string, { key: Value[]; rows: Row[] }>();
        if (keys.length === 0) groups.set("", { key: [], rows: [] });
        for (const row of source.rows) {
          const key = keys.map((k) => k.at(row, null));
          if (node.dropNullKeys && key.some((v) => v === null)) continue;
          const id = key.map((v) => this.#identity(v)).join("\u0000");
          const group = groups.get(id) ?? { key, rows: [] };
          group.rows.push(row);
          groups.set(id, group);
        }
        return {
          cols: [...keys, ...measures].map(({ name, ty }) => ({ name, ty })),
          rows: [...groups.values()].map((group) => [...group.key, ...measures.map((m) => m.at(null, group.rows))]),
          ranks: null,
        };
      }
      case "distinct": {
        const source = this.run(node.source);
        const seen = new Map<string, Row>();
        for (const row of source.rows) {
          const id = row.map((v) => this.#identity(v)).join("\u0000");
          if (!seen.has(id)) seen.set(id, row);
        }
        return { cols: source.cols, rows: [...seen.values()], ranks: null };
      }
      case "sort": {
        const source = this.run(node.source);
        const keys = node.keys.map((key) => ({ key, ...this.prepare(key.expr, source.cols) }));
        const keyed = source.rows.map((row) => ({ row, by: keys.map((k) => k.at(row, null)) }));
        const order = (a: Value[], b: Value[]): number => {
          for (const [i, { key, ty }] of keys.entries()) {
            const c = this.#sortKey(a[i]!, b[i]!, key, ty);
            if (c !== 0) return c;
          }
          return 0;
        };
        keyed.sort((a, b) => order(a.by, b.by));
        let rank = 0;
        const ranks = keyed.map((entry, i) => (i > 0 && order(keyed[i - 1]!.by, entry.by) !== 0 ? ++rank : rank));
        return { cols: source.cols, rows: keyed.map((entry) => entry.row), ranks };
      }
      case "limit": {
        const source = this.run(node.source);
        const [from, to] = [node.offset, node.offset + node.n];
        // A cut between two rows the order does not separate takes either, unless they are the same row anyway.
        for (const at of [from, to]) {
          if (node.n === 0 || at <= 0 || at >= source.rows.length) continue;
          const rank = source.ranks ? source.ranks[at] : 0;
          const tied = source.rows.filter((_, i) => (source.ranks ? source.ranks[i] : 0) === rank);
          const before = source.ranks ? source.ranks[at - 1] === rank : true;
          if (before && new Set(tied.map((row) => row.map((v) => (v === null ? "null" : `${typeof v} ${Object.is(v, -0) ? "-0" : String(v)}`)).join("\u0000"))).size > 1) this.indeterminate.add("limit-arbitrary");
        }
        return { cols: source.cols, rows: source.rows.slice(from, to), ranks: source.ranks && source.ranks.slice(from, to) };
      }
      default: return refuse(`the reference interpreter does not know the verb ${(node as { kind: string }).kind}`);
    }
  }

  /** NULL placement is explicit, and does not turn with the direction (S2). */
  #sortKey(a: Value, b: Value, key: SortKey, ty: Ty): number {
    if (a === null || b === null) return a === b ? 0 : (a === null) === (key.nulls === "first") ? -1 : 1;
    return this.#order(a, b, ty) * (key.dir === "desc" ? -1 : 1);
  }
}

/** The rows a plan means, over these tables and these bound values. */
export function interpret(plan: Plan, tables: ReadonlyMap<string, Table>, bindings: ReadonlyMap<string, unknown> = new Map(), watch?: Watch): Answer {
  const machine = new Machine(tables, bindings, watch);
  const out = machine.run(plan.root);
  return {
    columns: out.cols.map(({ name, ty }) => ({ name, type: ty })),
    rows: out.rows,
    ranks: out.ranks,
    unspecified: [...machine.unspecified].sort(),
    indeterminate: [...machine.indeterminate].sort(),
  };
}
