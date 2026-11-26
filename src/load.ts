// loadPlan: from untrusted JSON to a plan (spec §3.1, §12.3; L11, L13).
//
// What arrives is data, and nothing in it is believed. It is read once, own data
// property by own data property, against the closed set of nodes this version
// builds, and what comes back is a new frozen plan made here: the objects a chain
// of verbs would have made, so it has the same canonical bytes, the same hash and
// the same SQL. Anything else is E-IR. The walk is a loop over an explicit stack,
// so depth costs no stack, and the node and depth limits stop it before the work.

import type { LoadOptions } from "../spec/contracts.ts";
import { ident, illFormed } from "./classify.ts";
import { ChdfError, fail } from "./errors.ts";
import { checkParamName, nodeType } from "./expr.ts";
import { IR_VERSION, type Plan } from "./plan.ts";
import { userName } from "./sql.ts";
import { nullable, t, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical } from "./value.ts";

/**
 * The limits of `LoadOptions` where the caller names none. The spec says that there are
 * limits (L13) and gives no numbers, so these are this build's. A node is a plan node, an
 * expression node, or a name in a `drop` or `rename` list; depth is the number of nodes on
 * the longest path from the root.
 */
export const MAX_NODES = 10_000;
export const MAX_DEPTH = 256;

/** Inside the walk a refusal is thrown as its reason. `loadPlan` makes the error. */
const refuse = (why: string): never => {
  throw why;
};
/** For a message. Never converts a value that is not a string: that would run its code. */
const show = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : Array.isArray(value) ? "a list" : value === null ? "null" : `a value of type ${typeof value}`);
const wrong = (value: unknown, wanted: string): never => refuse(`${show(value)} where ${wanted} belongs`);

// ---- types and values ----------------------------------------------------------

const ARGUMENT = /(?:'((?:[^'\\]|\\[^])*)'(?: = \d+)?|(\d+))(?:, |$)/y;

/**
 * The run-time type that type text names: the one `t` builds with exactly this text.
 * Text that passes the type grammar and that `t` spells otherwise, or does not model,
 * is an opaque type, which takes no literal.
 */
export function typeOf(text: unknown): RType {
  const m = typeof text === "string" && !illFormed(text) ? /^(\w+)(?:\((.+)\))?$/s.exec(text) : refuse("a type with no UTF-8 encoding");
  let made: unknown;
  if (m) {
    const name = m[1]!.replace(/^Enum(8|16)$/, "Enum");
    const make = Object.hasOwn(t, name) ? (t as unknown as Record<string, unknown>)[name] : undefined;
    const inside = m[2];
    if (inside === undefined) made = name === "DateTime" ? t.DateTime() : make;
    else if (/^(Decimal|FixedString|DateTime(64)?|Enum)$/.test(name)) {
      const args: unknown[] = [];
      ARGUMENT.lastIndex = 0;
      for (let a; ARGUMENT.lastIndex < inside.length && (a = ARGUMENT.exec(inside)); ) args.push(a[2] ? Number(a[2]) : a[1]!.replace(/\\([^])/g, "$1"));
      try {
        // Where the arguments did not parse to the end, the index is back at 0.
        if (ARGUMENT.lastIndex === inside.length) made = (make as (...args: unknown[]) => TypeSpecImpl)(...args);
      } catch {
        // Not something `t` builds: opaque, if it is a type at all.
      }
    }
  }
  return made !== null && typeof made === "object" && (made as TypeSpecImpl).text === text ? (made as TypeSpecImpl).rt : t.opaque(text as string).rt;
}

/**
 * Something `canonical` reads, for canonical text. A literal is canonical when what
 * `canonical` then writes is the same text; text that is not a spelling at all goes
 * through as it is, and `canonical` refuses it or writes it differently.
 */
function read(text: string, rt: RType): unknown {
  const digits = (most: number): boolean => new RegExp(`^-?\\d{1,${most}}$`).test(text);
  if (rt.kind === "int" && digits(78)) return BigInt(text);
  if (rt.kind === "float") return Number(text);
  if (rt.kind === "bool") return text === "true" || (text !== "false" && text);
  if (rt.kind === "date" && digits(7)) return new Date(Number(text) * 86_400_000).toISOString().slice(0, 10);
  if (rt.kind === "time" && digits(19)) {
    const precision = rt.precision ?? 0;
    const scale = 10n ** BigInt(precision);
    const ticks = BigInt(text);
    const fraction = ((ticks % scale) + scale) % scale;
    return `${new Date(Number((ticks - fraction) / scale) * 1000).toISOString().slice(0, 19)}${precision ? `.${fraction.toString().padStart(precision, "0")}` : ""}Z`;
  }
  return text;
}

// ---- the closed set of nodes -----------------------------------------------------

type Leaf = (value: unknown) => unknown;
/** Fields that must be there, fields that may be, how many must, and a check of the whole once it is made. */
interface Shape { readonly f: Readonly<Record<string, Type>>; readonly o?: Readonly<Record<string, Type>> | undefined; readonly n: number; readonly z?: Leaf | undefined }
/** A list of one type. Its entries count as nodes when they are names. */
interface List { readonly l: Type; readonly c?: true }
interface Tuple { readonly p: readonly Type[] }
/** 0 is a plan node, 1 an expression node, 2 an expression node or null. */
type Type = Leaf | Shape | List | Tuple | 0 | 1 | 2;

const shape = (f: Record<string, Type>, o?: Record<string, Type>, z?: (made: never) => void): Shape => ({ f, o, n: Object.keys(f).length, z: z as Leaf | undefined });
/** Each node's shape, with its own `kind` as a field of it. */
const nodes = (table: Record<string, Shape>): Record<string, Shape> => {
  for (const kind of Object.keys(table)) table[kind] = shape({ kind: among(kind), ...table[kind]!.f }, table[kind]!.o as Record<string, Type>, table[kind]!.z);
  return table;
};
const among = (...allowed: readonly unknown[]): Leaf => (value) => (allowed.includes(value) ? value : wrong(value, allowed.join(" or ")));
const string: Leaf = (value) => (typeof value === "string" ? value : wrong(value, "text"));
// A grammar is asked only about text: what it says of anything else would mean converting it, which runs its code.
const id: Leaf = (value) => ident(string(value));
const name: Leaf = (value) => userName(id(value), "A name");
const natural: Leaf = (value) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) + 0 : wrong(value, "a count"));
const named: Tuple = { p: [name, 1] };

const TABLES: readonly Record<string, Shape>[] = [
  nodes({
    scan: shape({ database: name, table: name, final: among(false) }),
    filter: shape({ source: 0, predicates: { l: 1 } }),
    project: shape({ source: 0, mode: among("select", "assign"), exprs: { l: named } }),
    drop: shape({ source: 0, names: { l: id, c: true } }),
    rename: shape({ source: 0, pairs: { l: { p: [id, name] }, c: true } }),
    aggregate: shape({ source: 0, keys: { l: named }, bucket: among(null), measures: { l: named }, dropNullKeys: among(true, false) }),
    distinct: shape({ source: 0 }),
    sort: shape({ source: 0, keys: { l: shape({ expr: 1, dir: among("asc", "desc"), nulls: among("first", "last") }) } }),
    limit: shape({ source: 0, n: natural, offset: natural }),
  }),
  nodes({
    col: shape({ name: id }),
    param: shape({ name: (value) => checkParamName(string(value)) }, { type: string, many: among(true), optional: among(true) }, (made: { type?: string }) => {
      if (made.type !== undefined) nodeType.set(made as never, typeOf(made.type));
    }),
    lit: shape({ type: string, value: string }, undefined, (made: { type: string; value: string }) => {
      const rt = nullable(typeOf(made.type), false);
      if (canonical(read(made.value, rt), rt) !== made.value) refuse(`${show(made.value)} is not how a ${made.type} is written`);
      nodeType.set(made as never, rt);
    }),
    unary: shape({ op: among("NOT", "IS_NULL", "NEG", "ABS"), arg: 1 }),
    bin: shape({ op: among("ADD", "SUB", "MUL", "DIV", "POW", "EQ", "NEQ", "LT", "LTE", "GT", "GTE", "AND", "OR"), lhs: 1, rhs: 1 }),
    // What `widen()` writes: a cast to a type, which is read as every other type text is.
    cast: shape({ arg: 1, to: string }, undefined, (made: { to: string }) => void typeOf(made.to)),
    in: shape({ arg: 1, values: { l: 1 } }),
    agg: shape(
      { kernel: among("count", "sum", "mean", "min", "max", "nunique", "quantile"), args: { l: 1 }, options: shape({}, { p: string }), where: 2, distinct: among(false) },
      undefined,
      (made: { kernel: string; args: unknown[]; options: { p?: string } }) => {
        // `count()` counts rows; every other reduction has one argument. Only a quantile has a level, written as the builder writes it.
        const p = made.options.p;
        const level = Number(p);
        const rows = made.kernel === "count" && !made.args.length;
        if ((made.args.length !== 1 && !rows) || (made.kernel === "quantile" ? !(String(level) === p && level >= 0 && level <= 1) : p !== undefined)) refuse(`a ${made.kernel} with those arguments or that level`);
      },
    ),
  }),
];

const PLAN = shape({
  // A newer major version may mean something else by the same node (spec §3.1).
  irVersion: (value) => (typeof value === "string" && parseInt(/^\d+\.\d+\.\d+$/.exec(value)?.[0] ?? "x") <= parseInt(IR_VERSION) ? value : wrong(value, "an IR version this build reads")),
  root: 0,
});

/** An own data property and nothing else: no getter runs, and nothing inherited is seen. */
function own(from: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(from, key);
  return property && "value" in property ? property.value : refuse(`${show(String(key))} is missing or is not plain data`);
}

function walk(json: unknown, maxNodes: number, maxDepth: number): Plan {
  const top: { plan?: Plan } = {};
  const sink: Record<string, unknown> = {};
  // A task is five entries: a value, its type, where the result goes (an object and a key), and the depth it is at.
  const todo: unknown[] = [json, PLAN, top, "plan", 0];
  let count = 0;
  while (todo.length) {
    let depth = todo.pop() as number;
    const key = todo.pop() as string;
    const into = todo.pop() as Record<string, unknown>;
    let type = todo.pop() as Type;
    const value = todo.pop();
    if (typeof type === "function") {
      into[key] = type(value);
      continue;
    }
    if (type === 2 && value === null) {
      into[key] = null;
      continue;
    }
    if (value === null || typeof value !== "object") return wrong(value, typeof type === "number" ? "a node" : "f" in type ? "an object" : "a list");
    if (typeof type === "number") {
      const kind = own(value, "kind");
      const table = TABLES[type && 1]!;
      if (typeof kind !== "string" || !Object.hasOwn(table, kind)) return wrong(kind, "the kind of a node");
      // Written so that a limit that is not a number refuses everything.
      if (!(++count <= maxNodes && ++depth <= maxDepth)) return refuse(`more than ${maxNodes} nodes, or more than ${maxDepth} deep`);
      type = table[kind]!;
    }
    const isList = Array.isArray(value);
    let made: Record<string | number, unknown>;
    if ("f" in type) {
      const proto: unknown = Object.getPrototypeOf(value);
      if (isList || (proto !== null && Object.getPrototypeOf(proto) !== null)) return wrong(value, "a plain object");
      made = {};
      // Under the fields on the stack, so they run once the fields are in: the check of the whole, then the freeze.
      todo.push(made, Object.freeze, sink, "", 0);
      if (type.z) todo.push(made, type.z, sink, "", 0);
      let found = 0;
      for (const field of Object.keys(value)) {
        const of = Object.hasOwn(type.f, field) ? (found++, type.f[field]) : type.o && Object.hasOwn(type.o, field) ? type.o[field] : refuse(`a field named ${show(field)}`);
        todo.push(own(value, field), of, made, field, depth);
      }
      if (found !== type.n) return refuse(`a field is missing among ${Object.keys(type.f).join(", ")}`);
    } else {
      const length = isList ? (own(value, "length") as number) : wrong(value, "a list");
      if ("l" in type) {
        if (!(length <= maxNodes - count)) return refuse(`more than ${maxNodes} nodes`);
        if (type.c) count += length;
      } else if (length !== type.p.length) return wrong(value, "a pair");
      made = [] as unknown as Record<number, unknown>;
      todo.push(made, Object.freeze, sink, "", 0);
      for (let i = length; i-- > 0; ) todo.push(own(value, i), "l" in type ? type.l : type.p[i], made, i, depth);
    }
    into[key] = made;
  }
  return top.plan!;
}

/**
 * Validates untrusted JSON, as text or as the value it parses to, against the closed node
 * set, and returns a new plan. Throws `E-IR`, and nothing else, for whatever is not a plan
 * this version reads. Never executes (L11).
 *
 * This version reads no `raw`, `rawQuery`, `call` or `aggCall` node, so the two modes agree
 * and `allowFunctions` has nothing to allow yet.
 */
export function loadPlan(json: unknown, options: LoadOptions): Plan {
  const { mode, maxNodes = MAX_NODES, maxDepth = MAX_DEPTH } = options ?? {};
  if (mode !== "trusted" && mode !== "safe") fail("E-TYPE", "loadPlan needs a mode.", { suggestion: 'Use { mode: "safe" } for a plan from outside the program (L11).' });
  let why: unknown;
  try {
    return walk(typeof json === "string" ? JSON.parse(json) : json, maxNodes, maxDepth);
  } catch (error) {
    // Whatever was thrown, it is the plan that is refused. It may itself be hostile, so it is read with care.
    try {
      why = error instanceof ChdfError ? error.message.slice(0, -error.suggestion.length - 2) : error instanceof SyntaxError ? "it is not JSON" : error;
    } catch {
      // Nothing to add.
    }
  }
  return fail("E-IR", `The plan was refused: ${typeof why === "string" ? why.slice(0, 200) : "it could not be read"}.`);
}
