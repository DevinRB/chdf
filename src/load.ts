// loadPlan: from untrusted JSON to a plan (spec §3.1, §12.3; L11, L13).
//
// What arrives is data, and nothing in it is believed. It is read once, own data
// property by own data property, against the closed set of nodes this version
// builds, and what comes back is a new frozen plan made here: the objects a chain
// of verbs would have made, so it has the same canonical bytes, the same hash and
// the same SQL. Anything else is E-IR. The walk is a loop over an explicit stack,
// so depth costs no stack, and the node and depth limits stop it before the work.
//
// "Builds", not "compiles": a node a verb can make loads, whether or not `sql()`
// has its lowering yet, and compiling the loaded plan refuses by name exactly as
// compiling the built one does. The operators and kernels are the builder's own
// tables (expr.ts), and test/builders.test.ts holds the node kinds to the builder
// in both directions.

import type { RoleOverlay, LoadOptions, Roles } from "../spec/contracts.ts";
import { allowedCalls, collationName, dictName, fnName, ident, illFormed, jsonPathName, typeText } from "./classify.ts";
import { ChdfError, fail } from "./errors.ts";
import { BINARY, BUILTINS, KERNELS, ROUNDINGS, SCALAR_LIT, TIME_DIFF_UNITS, UNARY, UNIX_TIMESTAMP_UNITS, WINDOW_FUNNEL_MODES, ASOF_JOINS, CARDINALITIES, DIRECTIONS, DIRS, FILLS, FLAGS, GRANULARITIES, IR_JOINS, LABELS, NULLS, SUPPORTS, checkParamName, isParamConst, misplaced, nodeType, type Node } from "./expr.ts";
import { GEO_OPS, isGeoOp, type GeoOp } from "./geo-ops.ts";
import { IR_VERSION, canonicalText, type Plan } from "./plan.ts";
import { userName } from "./sql.ts";
import { enumOf, irTypeText, nullable, t, tzName, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, duration, fixedDuration } from "./value.ts";

/**
 * The limits of `LoadOptions` where the caller names none. The spec says that there are
 * limits (L13) and gives no numbers, so these are this build's. A node is a plan node, an
 * expression node, a law, or a name in a list of names (what a `drop`, a `rename`, a join or a
 * law names, and the roles a plan declares); depth is the number of nodes on the longest path
 * from the root.
 */
export const MAX_NODES = 10_000;
export const MAX_DEPTH = 256;

/** Inside the walk a refusal is thrown as its reason. `loadPlan` makes the error. */
const refuse = (why: string): never => {
  throw why;
};
/** For a message. Never converts a value that is not a string: that would run its code. */
const show = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value.slice(0, 40)) : Array.isArray(value) ? "an array" : value === null ? "null" : `a value of type ${typeof value}`);
const wrong = (value: unknown, wanted: string): never => refuse(`expected ${wanted}, got ${show(value)}`);

// ---- types and values ----------------------------------------------------------

const ARGUMENT = /(?:'((?:[^'\\]|\\[^])*)'|(\d+))(?:, |$)/y;
const MEMBER = /'((?:[^'\\]|\\[^])*)' = (-?\d+)(?:, |$)/y;

function splitTypeArgs(inside: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < inside.length; i++) {
    const ch = inside[i]!;
    if (ch === "\\") i++;
    else if (ch === "'") quoted = !quoted;
    else if (quoted) continue;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(inside.slice(from, i).trim());
      from = i + 1;
    }
  }
  const tail = inside.slice(from).trim();
  if (tail || parts.length) parts.push(tail);
  return parts;
}

/**
 * The run-time type that type text names: the one `t` builds with exactly this text, or
 * an Enum as the server writes one (`enumOf`, decision 0033). Text that passes the type
 * grammar and is spelt otherwise, or is not modelled, is an opaque type, which takes no literal.
 */
export function typeOf(text: unknown): RType {
  if (typeof text !== "string" || illFormed(text)) return refuse("type string is not valid UTF-8");
  const made = specOfText(text);
  return made && typeof made === "object" && "rt" in made && (made.text === text || irTypeText(made.rt) === text)
    ? made.rt
    : t.opaque(text).rt;
}

/** Parse a ClickHouse type name (e.g. `'Float64'`, `'Decimal(18, 4)'`) into a `TypeSpecImpl`, or `undefined` if invalid. */
export function parseTypeSpec(text: string): TypeSpecImpl | undefined {
  if (typeof text !== "string" || illFormed(text)) return undefined;
  const trimmed = text.trim();
  const isSpec = (x: unknown): x is TypeSpecImpl =>
    x !== null && typeof x === "object" && "rt" in x && typeof (x as TypeSpecImpl).text === "string";
  const direct = specOfText(trimmed);
  if (isSpec(direct) && (direct.text === trimmed || irTypeText(direct.rt) === trimmed)) return direct;
  // Tolerate missing space after commas outside single quotes (e.g. 'Decimal(18,4)' or 'DateTime64(3,\'UTC\')').
  let normalized = "";
  let inQuote = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && inQuote && i + 1 < trimmed.length) {
      normalized += ch + trimmed[++i]!;
    } else if (ch === "'") {
      inQuote = !inQuote;
      normalized += ch;
    } else if (!inQuote && ch === ",") {
      normalized += ", ";
      while (trimmed[i + 1] === " ") i++;
    } else {
      normalized += ch;
    }
  }
  if (normalized === trimmed) return undefined;
  const retry = specOfText(normalized);
  return isSpec(retry) && (retry.text === normalized || irTypeText(retry.rt) === normalized) ? retry : undefined;
}

/** The type `t` builds with exactly this text, wrappers and all: `Nullable`, `LowCardinality`, `Array`, `Map`, and `Tuple` around the rest. */
function specOfText(text: string): TypeSpecImpl | undefined {
  const m = /^(\w+)(?:\((.+)\))?$/s.exec(text);
  if (!m) return undefined;
  const name = m[1]!;
  const make = Object.hasOwn(t, name) ? (t as unknown as Record<string, unknown>)[name] : undefined;
  const inside = m[2];
  const call = (...args: unknown[]): TypeSpecImpl | undefined => {
    try {
      return (make as (...args: unknown[]) => TypeSpecImpl)(...args);
    } catch {
      // Not something `t` builds: opaque, if it is a type at all.
      return undefined;
    }
  };
  if (inside === undefined) return (name === "DateTime" ? t.DateTime() : make) as TypeSpecImpl | undefined;
  if (/^(Nullable|LowCardinality|Array)$/.test(name)) {
    const of = specOfText(inside);
    return of && call(of);
  }
  if (name === "Map") {
    const parts = splitTypeArgs(inside);
    if (parts.length !== 2) return undefined;
    const [key, value] = [specOfText(parts[0]!), specOfText(parts[1]!)];
    return key && value && call(key, value);
  }
  if (name === "Tuple") {
    const parts = splitTypeArgs(inside);
    let named = false;
    const sqlParts: string[] = [];
    const irParts: string[] = [];
    const elemNames: (string | undefined)[] = [];
    const items: (TypeSpecImpl | undefined)[] = parts.map((part) => {
      const fm = /^([A-Za-z_][A-Za-z0-9_]*) (.+)$/s.exec(part);
      if (fm) {
        const inner = specOfText(fm[2]!);
        if (inner && (inner.text === fm[2] || irTypeText(inner.rt) === fm[2])) {
          named = true;
          sqlParts.push(`${fm[1]!} ${inner.text}`);
          irParts.push(`${fm[1]!} ${irTypeText(inner.rt)}`);
          elemNames.push(fm[1]!);
          return inner;
        }
      }
      const inner = specOfText(part);
      if (inner) {
        sqlParts.push(inner.text);
        irParts.push(irTypeText(inner.rt));
      }
      elemNames.push(undefined);
      return inner;
    });
    if (!items.length || items.includes(undefined)) return undefined;
    const made = call(...items);
    if (!made) return undefined;
    if (!named) return made;
    const sqlCanon = `Tuple(${sqlParts.join(", ")})`;
    const irCanon = `Tuple(${irParts.join(", ")})`;
    return sqlCanon === text || irCanon === text
      ? Object.freeze({ text: sqlCanon, rt: Object.freeze({ ...made.rt, text: sqlCanon, elementNames: Object.freeze(elemNames) }) })
      : undefined;
  }
  if (/^Enum(8|16)$/.test(name)) {
    const members: [string, number][] = [];
    MEMBER.lastIndex = 0;
    for (let a; MEMBER.lastIndex < inside.length && (a = MEMBER.exec(inside)); ) members.push([a[1]!.replace(/\\([^])/g, "$1"), Number(a[2])]);
    try {
      // A label or a number twice, numbers out of order or past the width: no Enum the server writes.
      return MEMBER.lastIndex === inside.length ? enumOf(members, name === "Enum8" ? 8 : 16) : undefined;
    } catch {
      return undefined;
    }
  }
  if (name === "JSON") {
    try {
      const checked = typeText(text);
      return Object.freeze({ text: checked, rt: Object.freeze({ kind: "json" as const, nullable: false, text: checked }) });
    } catch {
      return undefined;
    }
  }
  if (!/^(Decimal|FixedString|DateTime(64)?)$/.test(name)) return undefined;
  const args: unknown[] = [];
  ARGUMENT.lastIndex = 0;
  for (let a; ARGUMENT.lastIndex < inside.length && (a = ARGUMENT.exec(inside)); ) args.push(a[2] ? Number(a[2]) : a[1]!.replace(/\\([^])/g, "$1"));
  // Where the arguments did not parse to the end, the index is back at 0.
  return ARGUMENT.lastIndex === inside.length ? call(...args) : undefined;
}

/**
 * Something `canonical` reads, for canonical text. A literal is canonical when what
 * `canonical` then writes is the same text; text that is not a spelling at all goes
 * through as it is, and `canonical` refuses it or writes it differently.
 */
function read(text: string, rt: RType): unknown {
  const digits = (most: number): boolean => new RegExp(`^-?\\d{1,${most}}$`).test(text);
  if ((rt.kind === "int" || rt.kind === "h3") && digits(78)) return BigInt(text);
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
export interface Shape { readonly f: Readonly<Record<string, Type>>; readonly o?: Readonly<Record<string, Type>> | undefined; readonly n: number; readonly z?: Leaf | undefined }
/** A list of one type. Its entries count as nodes when they are names. */
interface List { readonly l: Type; readonly c?: true }
/** A node as read, as far as a built-in's arguments are checked. */
interface Written { readonly kind: string; readonly type?: string; readonly name?: string; readonly params?: readonly unknown[]; readonly args?: readonly Written[] }
interface Tuple { readonly p: readonly Type[] }
/** The one value `q`, or else what `t` reads. `TEXT` for `q` is any text that is not empty. */
interface Or { readonly q: unknown; readonly t: Type }
/** Either a list/tuple type when the value is an array, or an object shape otherwise. */
interface Choice { readonly arr: Type; readonly obj: Type }
const TEXT = Symbol("text");
/** A number is a node of that table of `TABLES`: 0 a plan node, 1 an expression, 2 a measure, 3 a law, 4 a scope. 5 is a server type, in the tables a catalog snapshot is read against (catalog.ts). */
export type Type = Leaf | Shape | List | Tuple | Or | Choice | 0 | 1 | 2 | 3 | 4 | 5;

export const shape = (f: Record<string, Type>, o?: Record<string, Type>, z?: (made: never) => void): Shape => ({ f, o, n: Object.keys(f).length, z: z as Leaf | undefined });
/** Each node's shape, with its own `kind` as a field of it. */
export const nodes = (table: Record<string, Shape>): Record<string, Shape> => {
  for (const kind of Object.keys(table)) table[kind] = shape({ kind: among(kind), ...table[kind]!.f }, table[kind]!.o as Record<string, Type>, table[kind]!.z);
  return table;
};
export const among = (...allowed: readonly unknown[]): Leaf => (value) => (allowed.includes(value) ? value : wrong(value, allowed.join(" or ")));
const string: Leaf = (value) => (typeof value === "string" ? value : wrong(value, "a string"));
/** Text that is kept as it is written: a unit, a suffix, a declared value. It has to have a UTF-8 encoding to arrive as itself. */
export const text: Leaf = (value) => (illFormed(string(value) as string) ? refuse("string contains invalid UTF-8 (lone surrogate)") : value);
// A grammar is asked only about text: what it says of anything else would mean converting it, which runs its code.
const id: Leaf = (value) => ident(string(value));
export const name: Leaf = (value) => userName(id(value), "A name");
export const integer: Leaf = (value) => (Number.isSafeInteger(value) ? (value as number) + 0 : wrong(value, "an integer"));
export const natural: Leaf = (value) => ((integer(value) as number) >= 0 ? integer(value) : wrong(value, "a non-negative integer"));
export const positive: Leaf = (value) => (natural(value) ? value : wrong(value, "a positive integer"));
const number: Leaf = (value) => (Number.isFinite(value) ? value : wrong(value, "a finite number"));
export const flag = among(...FLAGS);
const named: Tuple = { p: [name, 1] };
export const orNull = (t: Type): Or => ({ q: null, t });
const LIT_VAL: Or = { q: null, t: undefined as unknown as Type };
const LIT_LIST: List = { l: LIT_VAL };
const LIT_TOP_LIST: List = { l: LIT_VAL };
(LIT_VAL as { t: Type }).t = { arr: LIT_LIST, obj: string };
const some = <T extends { length: number }>(made: T, what: string): T => (made.length ? made : refuse(`${what} must not be empty`));

/**
 * A length of time in its one form: whole nanoseconds, whole months, or a count of rows, whichever of them may stand
 * here. Every length is more than zero, but for the `back` of a relative time, where no length is now (decisions/0037).
 */
const length = (...forms: readonly string[]): Shape =>
  shape({}, { kind: among("fixed", "calendar"), ns: (value) => (/^[1-9]\d*$/.test(string(value) as string) || (forms[0] === "now" && value === "0") ? value : wrong(value, "whole nanoseconds")), months: positive, rows: positive }, (made: Record<string, unknown>) => {
    const form = Object.keys(made).sort().join();
    if (!forms.includes(form) || (made["kind"] ?? "fixed") !== (form === "kind,months" ? "calendar" : "fixed")) refuse("duration is not in canonical form");
  });
export const FIXED = length("kind,ns");
const DURATION = length("kind,ns", "kind,months");
const SORT_KEY = shape({ expr: 1, dir: among(...DIRS), nulls: among(...NULLS) }, { collate: (value) => collationName(string(value)) });
const order: List = { l: SORT_KEY };
const SUPPORT = among(...SUPPORTS);
const BUCKET = shape(
  { on: 1, every: length("kind,ns", "kind,months"), label: among(...LABELS), fill: shape({ policy: among(...FILLS) }, { stalenessCap: FIXED }, (made: { policy: string; stalenessCap?: unknown }) => void (made.policy === "none" && made.stalenessCap && refuse("stalenessCap requires a fill policy other than 'none'"))) },
  { tz: (value) => tzName(string(value)) },
);
const positiveNumber = (value: unknown): unknown => ((number(value) as number) > 0 ? value : wrong(value, "a positive number"));
const schemeText: Leaf = (value) => {
  const s = text(value) as string;
  return s.trim().length > 0 ? s : refuse("identifier scheme must be a non-empty string");
};
const IDENTIFIER = shape(
  {},
  { scheme: schemeText, enabled: among(false) },
  (made: { scheme?: string; enabled?: false }) => {
    if ((made.scheme === undefined) === (made.enabled === undefined)) {
      refuse("identifier role must specify either a non-empty scheme or { enabled: false }");
    }
  },
);
const MEASURE_COMMON = {
  unit: text,
  currency: text,
  currencyColumn: id,
  unitColumn: id,
  qualifiedBy: { l: id, c: true as const },
  unitMultiplier: positiveNumber,
};
/** Roles as `withRoles` takes them and as an `annotate` node holds them (contracts: `Roles`). Every column name is a name (L8). */
const ROLE: Record<string, Type> = {
  entityKeys: { l: id, c: true },
  eventTime: id,
  tieBreakSeq: id,
  validInterval: { arr: { p: [id, id] }, obj: shape({ column: id, step: DURATION, label: among(...LABELS) }) },
  knownAt: shape({ column: id }, { offset: DURATION, collapsed: among(true) }),
  recordedAt: shape({ column: id }, { offset: DURATION, collapsed: among(true) }),
  assumedLag: FIXED,
  measures: { l: { p: [id, 2] } },
  dimensions: { l: { p: [id, shape({}, { values: { l: text, c: true }, labels: shape({ dictionary: text, attribute: text }), enabled: flag })] } },
  identifiers: { l: { p: [id, IDENTIFIER] } },
  lateness: FIXED,
  appendOnly: flag,
  uniqueOrder: flag,
  uniqueKeys: flag,
  concordance: flag,
  assumptions: { l: text, c: true },
};
/** A column has one measure, one dimension, and one identifier scheme: of two said of it, neither is the one meant. */
const apart = (made: Roles): void => {
  for (const key of ["measures", "dimensions", "identifiers"] as const) {
    const seen = new Set<string>();
    for (const [column] of made[key] ?? []) {
      if (seen.has(column)) refuse(`duplicate column ${JSON.stringify(column)} in ${key}`);
      seen.add(column);
    }
  }
  if (made.assumptions !== undefined) {
    some(made.assumptions, "assumptions");
    for (const claim of made.assumptions) {
      if (!claim.trim()) refuse("assumptions entries must be non-empty strings");
    }
  }
};
const ROLES = shape({}, ROLE, (made: Roles) => (some(Object.keys(made), "roles"), apart(made)));
/** The roles of a catalog table, which may be none (contracts: `TableRoles`). */
export const ANY_ROLES = shape({}, ROLE, apart);

/** The closed set: plan nodes, expressions, measures, laws and scopes, each with the fields it must and may have. */
const CALL = shape({ fn: fnName, params: { l: 1 }, args: { l: 1 } }, undefined, (made: { params: unknown[] }) => void (made.params.length && refuse("scalar function calls cannot have aggregate parameters")));
const AGG_CALL = shape({ fn: fnName, params: { l: 1 }, args: { l: 1 } }, undefined, (made: { params: Written[] }) => {
  for (const p of made.params) {
    if (!isParamConst(p)) refuse("aggCall params must be constant literal or parameter expressions");
  }
});

const SAMPLE_SPEC = shape(
  {
    k: (value) => {
      const n = number(value) as number;
      return (n > 0 && n <= 1) || (Number.isSafeInteger(n) && n > 1) ? n + 0 : wrong(value, "a sample rate in (0, 1] or integer row count > 1");
    },
  },
  {
    offset: (value) => {
      const n = number(value) as number;
      return n > 0 ? n + 0 : wrong(value, "a positive sample offset");
    },
  },
  (made: { k: number; offset?: number }) => {
    if (made.offset !== undefined) {
      if (made.k <= 1 && !(made.offset > 0 && made.offset < 1)) refuse("fractional sample offset must be in (0, 1)");
      if (made.k > 1 && !(made.offset < 1 || Number.isSafeInteger(made.offset))) refuse("row-count sample offset must be in (0, 1) or a positive integer");
    }
  },
);

/** Read and freeze a canonical positive `FixedDuration` object safely without triggering getters (L11, L13). */
function readFixedDurationLeaf(value: unknown): { readonly kind: "fixed"; readonly ns: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return wrong(value, "a fixed duration");
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return wrong(value, "a plain object");
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "kind" || keys[1] !== "ns") return refuse("duration is not in canonical form");
  const kind = own(value, "kind");
  const ns = own(value, "ns");
  if (kind !== "fixed" || typeof ns !== "string" || !/^[1-9]\d*$/.test(ns)) return refuse("duration is not in canonical form");
  return Object.freeze({ kind: "fixed" as const, ns });
}

export const TABLES: readonly Record<string, Shape>[] = [
  nodes({
    scan: shape({ database: name, table: name, final: flag }, { sample: SAMPLE_SPEC }),
    view: shape({ database: name, name: name, args: { l: { p: [(value) => checkParamName(string(value)), 1] } } }),
    inline: shape({ param: (value) => checkParamName(string(value)), columns: { l: { p: [name, (value) => (typeOf(string(value) as string), value)] }, c: true } }, undefined, (made: { columns: unknown[] }) => void some(made.columns, "inline table columns")),
    rawQuery: shape({ parts: { l: { q: TEXT, t: 1 } } }, undefined, (made: { parts: unknown[] }) => void some(made.parts, "rawQuery parts")),
    filter: shape({ source: 0, predicates: { l: 1 } }),
    project: shape({ source: 0, mode: among("select", "assign"), exprs: { l: named } }),
    drop: shape({ source: 0, names: { l: id, c: true } }),
    rename: shape({ source: 0, pairs: { l: { p: [id, name] }, c: true } }),
    aggregate: shape(
      { source: 0, keys: { l: named }, bucket: orNull(BUCKET), measures: { l: named }, dropNullKeys: flag },
      { modifier: among("rollup", "cube") },
      (made: { keys: unknown[]; bucket: unknown; modifier?: "rollup" | "cube" }) => {
        if (made.modifier !== undefined) {
          if (made.keys.length === 0) refuse(`aggregate modifier ${made.modifier} requires at least one group key`);
          if (made.bucket !== null) refuse(`aggregate modifier ${made.modifier} cannot be combined with resample bucket`);
        }
      },
    ),
    distinct: shape({ source: 0 }),
    sort: shape({ source: 0, keys: order }),
    limit: shape({ source: 0, n: natural, offset: natural }),
    limitBy: shape({ source: 0, n: natural, offset: natural, by: { l: id, c: true } }, undefined, (made: { by: string[] }) => void some(made.by, "limitBy 'by' list")),
    join: shape(
      { how: among(...IR_JOINS), left: 0, right: 0, on: { l: id, c: true }, where: { l: 1 }, nullsEqual: flag, expect: among(...CARDINALITIES), validate: flag, rightSuffix: text },
      { knownAt: { p: [id, id] }, recordedAt: { p: [id, id] } },
      (made: { how: string; on: string[]; nullsEqual: boolean; validate: boolean; knownAt?: unknown; recordedAt?: unknown }) => {
        if (made.how === "cross") {
          if (made.on.length > 0) refuse("cross join cannot specify 'on' keys");
          if (made.nullsEqual) refuse("cross join cannot set nullsEqual");
          if (made.validate) refuse("cross join cannot set validate");
          if (made.knownAt !== undefined) refuse("cross join cannot set knownAt");
          if (made.recordedAt !== undefined) refuse("cross join cannot set recordedAt");
        } else {
          some(made.on, "join 'on' keys");
        }
      },
    ),
    asofJoin: shape({
      how: among(...ASOF_JOINS),
      left: 0,
      right: 0,
      on: { l: id, c: true },
      time: { p: [id, id] },
      direction: among(...DIRECTIONS),
      allowExact: flag,
      tolerance: orNull(FIXED),
      tieBreak: { q: "unique", t: order },
      validate: orNull(shape({ valid: 1, statusAs: name })),
      rightSuffix: text,
    }, {
      recordedAt: shape({}, { left: id, right: id, cutoff: 1, allowExact: flag }, (made: Record<string, unknown>) => {
        if (made["right"] === undefined || made["allowExact"] === undefined) refuse("asofJoin recordedAt requires right and allowExact");
        const hasLeft = made["left"] !== undefined;
        const hasCutoff = made["cutoff"] !== undefined;
        if (hasLeft === hasCutoff) refuse("asofJoin recordedAt must specify either left or cutoff, not both");
      }),
    }, (made: { tieBreak: string | unknown[] }) => void some(made.tieBreak, "asofJoin tieBreak")),
    union: shape(
      { inputs: { l: 0 } },
      { byName: among(true), allowMissing: flag },
      (made: { inputs: unknown[]; byName?: true; allowMissing?: boolean }) => {
        if (made.inputs.length < 2) refuse("union requires at least two inputs");
        if (made.allowMissing !== undefined && !made.byName) refuse("union allowMissing requires byName: true");
      },
    ),
    latestBy: shape({ source: 0, key: { l: 1 }, orderBy: order }, undefined, (made: { key: unknown[]; orderBy: unknown[] }) => void (some(made.key, "latestBy key"), some(made.orderBy, "latestBy orderBy"))),
    explode: shape({ source: 0, column: id, as: name, outer: flag }),
    unpivot: shape(
      { source: 0, columns: { l: id, c: true }, nameAs: name, valueAs: name },
      undefined,
      (made: { columns: string[]; nameAs: string; valueAs: string }) => {
        some(made.columns, "unpivot columns");
        if (new Set(made.columns).size !== made.columns.length) refuse("unpivot columns must not contain duplicates");
        if (made.nameAs === made.valueAs) refuse("unpivot nameAs and valueAs must differ");
      },
    ),
    annotate: shape({ source: 0, roles: ROLES }),
    // The laws are in their one order, and two `expect` nodes in a row are one (contracts: `PlanNode`).
    expect: shape({ source: 0, laws: { l: shape({ law: 3, atLeast: among("proved", "checked", "assumed") }) } }, undefined, (made: { source: { kind: string }; laws: unknown[] }) => {
      const texts = some(made.laws, "expect laws").map(canonicalText);
      if (made.source.kind === "expect" || texts.some((text, i) => i > 0 && !(texts[i - 1]! < text))) refuse("expect laws must be in canonical sorted order, and consecutive expect nodes must be merged");
    }),
  }),
  nodes({
    col: shape({ name: id }, { side: among("left", "right") }),
    relativeTime: shape({ back: length("now", "kind,ns") }, { date: (value) => tzName(string(value)) }),
    param: shape({ name: (value) => checkParamName(string(value)) }, { type: string, many: among(true), optional: among(true) }, (made: { type?: string }) => {
      if (made.type !== undefined) nodeType.set(made as never, typeOf(made.type));
    }),
    lit: shape({ type: string, value: orNull({ arr: LIT_TOP_LIST, obj: string }) }, undefined, (made: { type: string; value: unknown }) => {
      if (made.value === null) {
        // Typed NULL literal: must carry a Nullable(<scalar>) wrapper (S8, decision 0136).
        if (!/^Nullable\(/.test(made.type)) refuse(`null literal must have Nullable(T) type, got ${made.type}`);
        const rt = typeOf(made.type);
        if (!SCALAR_LIT.test(rt.kind) || !rt.text) refuse(`null literal cannot have non-scalar type ${made.type}`);
        nodeType.set(made as never, nullable(rt, true));
        return;
      }
      // A non-null literal is of a type with no wrapper: `LowCardinality` / `SimpleAggregateFunction` are storage wrappers (S23).
      if (/^(Nullable|LowCardinality|SimpleAggregateFunction)\(/.test(made.type)) refuse(`literal cannot have wrapper type ${made.type}`);
      const rootRt = nullable(typeOf(made.type), false);
      const todo: [unknown, RType, boolean][] = [[made.value, rootRt, false]];
      while (todo.length) {
        const [val, rt, allowNull] = todo.pop()!;
        if (val === null) {
          if (!allowNull) return refuse(`null element is not allowed in ${made.type} literal`);
          continue;
        }
        if (rt.kind === "array") {
          if (!Array.isArray(val)) return refuse(`expected an array for ${rt.text} literal`);
          const item = rt.item;
          if (!item || !item.text || item.kind === "json" || item.kind === "opaque" || item.kind === "any") {
            return refuse(`${rt.text} cannot hold an array literal`);
          }
          const base = nullable(item, false);
          for (let i = val.length; i-- > 0; ) todo.push([val[i], base, item.nullable]);
        } else if (rt.kind === "tuple") {
          if (!Array.isArray(val)) return refuse(`expected an array for ${rt.text} literal`);
          const elems = rt.elements;
          if (!elems || elems.length === 0) return refuse(`${rt.text} cannot hold a tuple literal`);
          if (val.length !== elems.length) return refuse(`expected ${elems.length} elements for ${rt.text} literal, got ${val.length}`);
          for (let i = elems.length; i-- > 0; ) {
            const elRt = elems[i]!;
            todo.push([val[i], nullable(elRt, false), elRt.nullable]);
          }
        } else if (rt.kind === "map") {
          if (!Array.isArray(val)) return refuse(`expected an array of [key, value] pairs for ${rt.text} literal`);
          const keyRt = rt.key;
          const valRt = rt.item;
          if (!keyRt || !keyRt.text || keyRt.nullable || !valRt || !valRt.text) {
            return refuse(`${rt.text} cannot hold a map literal`);
          }
          if (
            keyRt.kind === "json" || keyRt.kind === "opaque" || keyRt.kind === "any" ||
            valRt.kind === "json" || valRt.kind === "opaque" || valRt.kind === "any"
          ) {
            return refuse(`${rt.text} cannot hold a map literal`);
          }
          const seenKeys = new Set<string>();
          const baseVal = nullable(valRt, false);
          for (let i = val.length; i-- > 0; ) {
            const pair = val[i];
            if (!Array.isArray(pair) || pair.length !== 2) return refuse(`expected [key, value] pair for ${rt.text} literal`);
            const kId = JSON.stringify(pair[0]);
            if (seenKeys.has(kId)) return refuse(`duplicate key in ${rt.text} literal`);
            seenKeys.add(kId);
            todo.push([pair[1], baseVal, valRt.nullable]);
            todo.push([pair[0], keyRt, false]);
          }
        } else if (rt.kind === "geo" && rt.geo && rt.geo !== "Geometry") {
          const ptRt: RType = { kind: "tuple", nullable: false, text: "Tuple(Float64, Float64)", elements: [t.Float64.rt, t.Float64.rt] };
          const ringRt: RType = { kind: "array", nullable: false, text: "Array(Tuple(Float64, Float64))", item: ptRt };
          const polyRt: RType = { kind: "array", nullable: false, text: "Array(Array(Tuple(Float64, Float64)))", item: ringRt };
          const wireRt: RType =
            rt.geo === "Point" ? ptRt
            : rt.geo === "Ring" || rt.geo === "LineString" || rt.geo === "MultiPoint" ? ringRt
            : rt.geo === "Polygon" || rt.geo === "MultiLineString" ? polyRt
            : { kind: "array", nullable: false, text: "Array(Array(Array(Tuple(Float64, Float64))))", item: polyRt };
          todo.push([val, wireRt, false]);
        } else if (SCALAR_LIT.test(rt.kind) && rt.text) {
          if (typeof val !== "string") return refuse(`expected a string for ${rt.text} literal`);
          if (canonical(read(val, rt), rt) !== val) return refuse(`${show(val)} is not a valid canonical ${rt.text} literal`);
        } else {
          return refuse(`${rt.text || made.type} cannot hold a literal`);
        }
      }
      nodeType.set(made as never, rootRt);
    }),
    unary: shape({ op: among(...UNARY), arg: 1 }),
    bin: shape({ op: among(...BINARY), lhs: 1, rhs: 1 }),
    // A decimal quotient (S13): its scale is one a decimal can have, and what its operands make of it is settled where they are typed.
    decimalDiv: shape({ num: 1, den: 1, scale: (value) => ((natural(value) as number) <= 76 ? value : wrong(value, "a scale between 0 and 76")), rounding: among(...ROUNDINGS) }),
    // What `cast()` and `widen()` write: a type, which is read as every other type text is. `as` states one.
    cast: shape({ arg: 1, to: string }, undefined, (made: { to: string }) => void typeOf(made.to)),
    as: shape({ arg: 1, type: string }, undefined, (made: { type: string }) => void nodeType.set(made as never, typeOf(made.type))),
    case: shape({ branches: { l: { p: [1, 1] } }, otherwise: orNull(1) }, undefined, (made: { branches: unknown[] }) => void some(made.branches, "case branches")),
    in: shape({ arg: 1, values: { l: 1 } }),
    at: shape({ base: 1, key: 1 }),
    subquery: shape({ plan: 0 }),
    inSubquery: shape({ arg: 1, plan: 0 }),
    // chdf's own functions, from a closed list, in safe mode too (L11): what the builder's table says of each (expr.ts).
    builtin: shape(
      {
        name: among(...Object.keys(BUILTINS)),
        args: { l: 1 },
        options: shape(
          {},
          {
            every: DURATION,
            tz: (value) => tzName(string(value)),
            length: DURATION,
            unit: among(...TIME_DIFF_UNITS),
            decimals: (value) => (typeof value === "number" && Number.isInteger(value) && value >= -30 && value <= 30 && value !== 0 ? value : wrong(value, "a non-zero integer between -30 and 30")),
            path: (value) => jsonPathName(string(value)),
            type: (value) => { typeOf(string(value)); return value; },
            format: string,
            index: (value) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : wrong(value, "a positive 1-based integer")),
            field: id,
            dir: among(...DIRS),
          },
        ),
      },
      undefined,
      (made: { name: keyof typeof BUILTINS; args: Written[]; options: { unit?: string } }) => {
        // Each entry of `args` after the receiver is what the builder's table says it writes there: a literal, of the type
        // the table fixes where it fixes one, a lambda of one variable, or an expression (`expr` / `expr...`). What depends
        // on the receiver or the value (the element's type, a start of 1 or more) is a plan-compile check (spec §5.1).
        // Constant-only string built-ins (`str.split`, `str.extract`, `str.extractAll`, `dt.format`, `arr.join`) accept
        // either a `String` literal or a `String`/untyped parameter (decisions 0110, 0184).
        const { args, options } = BUILTINS[made.name];
        const given = made.args.slice(1);
        const strParam = made.name === "str.split" || made.name === "str.extract" || made.name === "str.extractAll" || made.name === "dt.format" || made.name === "arr.join";
        const variadic = args.length >= 1 && args[args.length - 1]!.startsWith("expr...");
        const fits = (arg: Written, token: string): boolean =>
          token === "expr"
            ? true
            : token === "fn"
              ? arg.kind === "lambda" && arg.params?.length === 1
              : (arg.kind === "lit" && (token === "lit" || arg.type === token)) ||
                (strParam && arg.kind === "param" && (arg.type === undefined || arg.type === "String"));
        const argsOk = variadic
          ? given.length >= 1
          : given.length >= args.filter((token) => !token.endsWith("?")).length &&
            given.length <= args.length &&
            given.every((arg, i) => fits(arg, args[i]!.replace("?", "")));
        const concatWsOk = made.name !== "str.concatWs" || (made.args.length >= 2 && (
          (made.args[0]!.kind === "lit" && made.args[0]!.type === "String" && (made.args[0] as { value?: unknown }).value !== null) ||
          (made.args[0]!.kind === "param" && (made.args[0]!.type === undefined || made.args[0]!.type === "String"))
        ));
        const unixUnitOk = made.name !== "dt.toUnixTimestamp" || made.options.unit === undefined || (UNIX_TIMESTAMP_UNITS as readonly string[]).includes(made.options.unit);
        if (
          made.args.length === 0 ||
          !argsOk ||
          !concatWsOk ||
          !unixUnitOk ||
          Object.keys(made.options).some((option) => !options.includes(option) && !options.includes(`${option}!`)) ||
          options.some((option) => option.endsWith("!") && !Object.hasOwn(made.options, option.slice(0, -1)))
        ) {
          refuse(`invalid arguments or options for built-in ${made.name}`);
        }
      },
    ),
    // Typed ClickHouse dictionary lookup (O-20, decision 0111): allowed in safe mode (L11), non-opaque.
    dictGet: shape(
      { dictionary: (value) => dictName(string(value)), attribute: name, keys: { l: 1 } },
      { orNull: among(true), default: 1 },
      (made: { keys: unknown[]; orNull?: true; default?: unknown }) => {
        some(made.keys, "dictGet keys");
        if (made.orNull && made.default !== undefined) refuse("dictGet cannot have both orNull and default");
      },
    ),
    // Closed L9-safe geospatial & H3 expression ops (ADR 0258): allowed in safe mode (L11).
    geo: shape(
      { op: (value) => { const s = string(value) as string; return isGeoOp(s) ? s : refuse(`unknown geo op ${JSON.stringify(s)}`); }, args: { l: 1 } },
      undefined,
      (made: { op: GeoOp; args: unknown[] }) => {
        const spec = GEO_OPS[made.op];
        if (made.args.length < spec.minArgs || made.args.length > spec.maxArgs) {
          refuse(`geo.${made.op} expects ${spec.minArgs === spec.maxArgs ? spec.minArgs : `${spec.minArgs}..${spec.maxArgs}`} argument(s), got ${made.args.length}`);
        }
      },
    ),
    // A server function (§5.5): its name by the grammar here, by the allow-list in safe mode, by the server's list at plan compile.
    call: CALL,
    aggCall: AGG_CALL,
    // The `sql` template: the program's text, and expressions. Safe mode refuses it whole (L11).
    raw: shape({ parts: { l: { q: TEXT, t: 1 } } }, undefined, (made: { parts: unknown[] }) => void some(made.parts, "raw SQL fragment")),
    // Where each stands, and what each is named, is read once the plan is made: `misplaced` (expr.ts).
    lambda: shape({ params: { l: (value) => checkParamName(string(value)) }, body: 1 }, undefined, (made: { params: unknown[] }) => void (some(made.params, "lambda params"), (scoped = true))),
    var: shape({ name: (value) => checkParamName(string(value)) }, undefined, () => void (scoped = true)),
    agg: shape(
      {
        kernel: among(...Object.keys(KERNELS)),
        args: { l: 1 },
        options: shape({}, {
          approx: among(true),
          ddof: among(0, 1),
          p: string,
          ps: { l: string, c: true },
          minCount: natural,
          n: positive,
          loadFactor: positive,
          sep: string,
          window: (value) => (typeof value === "number" ? natural(value) : readFixedDurationLeaf(value)),
          mode: among(...WINDOW_FUNNEL_MODES),
          halflife: length("kind,ns", "rows"),
          orderBy: order,
        }),
        where: orNull(1),
        distinct: flag,
      },
      undefined,
      (made: { kernel: keyof typeof KERNELS; args: unknown[]; options: { p?: string; ps?: string[]; orderBy?: unknown[] } }) => {
        // What the builder's table says of this kernel: how many arguments, the options it may carry, and those it always does.
        // `count()` with none counts rows. A quantile's level is written as the builder writes it.
        const [args, ...options] = KERNELS[made.kernel].split(" ");
        const p = made.options.p;
        const level = Number(p);
        const ps = made.options.ps;
        const psOk = ps === undefined || (ps.length > 0 && ps.every((s) => {
          const lv = Number(s);
          return String(lv) === s && lv >= 0 && lv <= 1;
        }));
        const minArgs = args!.endsWith("+") ? Number(args!.slice(0, -1)) : undefined;
        const isArgBy = made.kernel === "argMax" || made.kernel === "argMin";
        const argByOk = !isArgBy || (
          made.options.orderBy !== undefined
            ? made.args.length === 1 && made.options.orderBy.length >= 1
            : made.args.length >= 2
        );
        const wfOk = made.kernel !== "windowFunnel" || (made.args.length >= 2 && made.args.length <= 33);
        if (
          !argByOk ||
          !psOk ||
          !wfOk ||
          (minArgs !== undefined ? made.args.length < minArgs : made.args.length !== Number(args) && (made.kernel !== "count" || made.args.length)) ||
          Object.keys(made.options).some((option) => !options.includes(option) && !options.includes(`${option}!`)) ||
          options.some((option) => option.endsWith("!") && !Object.hasOwn(made.options, option.slice(0, -1))) ||
          (p !== undefined && !(String(level) === p && level >= 0 && level <= 1))
        ) {
          refuse(`invalid arguments or options for aggregate ${made.kernel}`);
        }
      },
    ),
    window: shape({ body: 1, scope: 4 }),
    shift: shape({ arg: 1, n: integer, by: { l: 1 }, orderBy: order }),
  }),
  nodes({
    additive: shape({}, MEASURE_COMMON),
    ratio: shape({ numerator: id, denominator: id }, { scale: number, currencyColumn: id, unitColumn: id, qualifiedBy: { l: id, c: true as const }, unitMultiplier: positiveNumber }),
    snapshot: shape({ entityKey: { l: id, c: true as const } }, MEASURE_COMMON),
    nonAdditive: shape({}, { reason: text, ...MEASURE_COMMON }),
    none: shape({}),
  }),
  nodes({
    unique: shape({ keys: { l: id, c: true } }, undefined, (made: { keys: unknown[] }) => void some(made.keys, "unique law keys")),
    notNull: shape({ columns: { l: id, c: true } }, undefined, (made: { columns: unknown[] }) => void some(made.columns, "notNull law columns")),
    causal: shape(
      { granularity: among(...GRANULARITIES) },
      { allowLookahead: { l: id, c: true }, recordedAsOf: id, vintagePolicy: among("allowBackfill") },
      (made: { allowLookahead?: string[] }) => {
        if (made.allowLookahead !== undefined) {
          some(made.allowLookahead, "causal law allowLookahead");
          for (let i = 1; i < made.allowLookahead.length; i++) {
            if (!(made.allowLookahead[i - 1]! < made.allowLookahead[i]!)) {
              refuse("causal law allowLookahead must be sorted without duplicates");
            }
          }
        }
      },
    ),
    between: shape(
      { column: id },
      {
        min: (value) => (typeof value === "number" ? number(value) : text(value)),
        max: (value) => (typeof value === "number" ? number(value) : text(value)),
        minExclusive: flag,
        maxExclusive: flag,
      },
      (made: { min?: number | string; max?: number | string; minExclusive?: boolean; maxExclusive?: boolean }) => {
        if (made.min === undefined && made.max === undefined) refuse("between law requires at least one bound (min or max)");
        if (made.minExclusive && made.min === undefined) refuse("between law minExclusive requires min");
        if (made.maxExclusive && made.max === undefined) refuse("between law maxExclusive requires max");
        if (typeof made.min === "number" && typeof made.max === "number" && (made.min > made.max || (made.min === made.max && (made.minExclusive || made.maxExclusive)))) {
          refuse("between law bounds are empty or inverted");
        }
      },
    ),
    in: shape(
      { column: id, values: { l: (value) => (typeof value === "boolean" ? value : typeof value === "number" ? number(value) : text(value)), c: true } },
      undefined,
      (made: { values: unknown[] }) => void some(made.values, "in law values"),
    ),
    matches: shape({ column: id, pattern: text }),
  }),
  nodes({
    // A window over elapsed time on one column, or over a count of rows (trailing, centered, or forward-looking; decision 0193).
    roll: shape({
      by: { l: 1 },
      frame: shape(
        { kind: among("time", "rows") },
        {
          on: 1,
          length: length("now", "kind,ns"),
          following: (value) => (typeof value === "number" ? positive(value) : readFixedDurationLeaf(value)),
          closed: among("right", "both"),
          orderBy: order,
          n: positive,
        },
        (made: Record<string, unknown>) => {
          const keys = Object.keys(made).sort().join();
          if (made["kind"] === "time") {
            const hasFoll = made["following"] !== undefined;
            if (keys !== (hasFoll ? "closed,following,kind,length,on" : "closed,kind,length,on")) {
              refuse("roll frame fields must match either a time window or a row window");
            }
            const len = made["length"] as { readonly ns: string };
            if (!hasFoll && len.ns === "0") refuse("roll time frame length must be greater than zero when following is absent");
            if (hasFoll && typeof made["following"] === "number") refuse("roll time frame following must be a fixed duration");
          } else {
            const hasFoll = made["following"] !== undefined;
            if (keys !== (hasFoll ? "following,kind,n,orderBy" : "kind,n,orderBy")) {
              refuse("roll frame fields must match either a time window or a row window");
            }
            if (hasFoll && typeof made["following"] !== "number") refuse("roll row frame following must be a positive integer");
          }
        },
      ),
      minPeriods: natural,
      support: SUPPORT,
    }),
    cum: shape({ by: { l: 1 }, orderBy: order, support: SUPPORT }),
    over: shape({ by: { l: 1 }, support: SUPPORT }),
  }),
];

const PLAN = shape(
  {
    // A newer major version may mean something else by the same node (spec §3.1).
    irVersion: (value) => (typeof value === "string" && parseInt(/^\d+\.\d+\.\d+$/.exec(value)?.[0] ?? "x") <= parseInt(IR_VERSION) ? value : wrong(value, "a supported IR version")),
    root: 0,
  },
  // The grid a cached frame's plan was finished with (spec §11.3).
  { quantize: FIXED },
);

/** Whether the plan being read holds a lambda or a variable, whose places are checked once it is made. */
let scoped = false;

/** An own data property and nothing else: no getter runs, and nothing inherited is seen. */
function own(from: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(from, key);
  return property && "value" in property ? property.value : refuse(`property ${show(String(key))} is missing or is not an own data property`);
}

const COUNTABLE = new WeakMap<Shape, readonly (readonly [string, Type])[]>();

/** Whether a value of `type` can contribute to `walk`'s node count or depth (a tagged node, a list, or a container of one). */
function hasCountable(type: Type): boolean {
  if (typeof type === "function") return false;
  if (type === LIT_VAL || type === LIT_LIST || type === LIT_TOP_LIST) return true;
  if (typeof type === "number" || "l" in type) return true;
  if ("q" in type) return hasCountable(type.t);
  if ("arr" in type) return hasCountable(type.arr) || hasCountable(type.obj);
  if ("p" in type) return type.p.some(hasCountable);
  return countableFields(type).length > 0;
}

/** Required and optional fields of a shape that can contribute to `walk`'s node count or depth, cached per shape. */
function countableFields(s: Shape): readonly (readonly [string, Type])[] {
  let cached = COUNTABLE.get(s);
  if (!cached) {
    const fields: [string, Type][] = [];
    for (const [k, v] of Object.entries(s.f)) if (hasCountable(v)) fields.push([k, v]);
    if (s.o) for (const [k, v] of Object.entries(s.o)) if (hasCountable(v)) fields.push([k, v]);
    COUNTABLE.set(s, (cached = fields));
  }
  return cached;
}

/**
 * Iterative breadth-first size and depth pre-check (L13). Runs before `walk` allocates, clones or
 * freezes anything, so wide nested inputs (such as thousands of tables each holding thousands of
 * entries) refuse immediately. Reads only own enumerable data descriptors via
 * `Object.getOwnPropertyDescriptor` so hostile getters never run.
 */
function checkSize(json: unknown, root: Type, maxNodes: number, maxDepth: number, tables: readonly Record<string, Shape>[]): void {
  const nodes: unknown[] = [json, root, 0];
  const lists: unknown[] = [];
  let head = 0;
  let listHead = 0;
  let count = 0;
  let litElems = 0;
  while (head < nodes.length || listHead < lists.length) {
    if (head === nodes.length) {
      nodes.length = 0;
      head = 0;
      const arr = lists[listHead++] as object;
      const length = lists[listHead++] as number;
      const elem = lists[listHead++] as Type;
      const d = lists[listHead++] as number;
      if (listHead === lists.length) { lists.length = 0; listHead = 0; }
      for (let i = 0; i < length; i++) nodes.push(own(arr, i), elem, d);
      continue;
    }
    const value = nodes[head++];
    let type = nodes[head++] as Type;
    let depth = nodes[head++] as number;
    if (head === nodes.length) { nodes.length = 0; head = 0; }
    if (typeof type === "object" && "q" in type) {
      if (value === type.q || (type.q === TEXT && typeof value === "string" && value !== "" && !illFormed(value))) continue;
      type = type.t as Exclude<Type, Or>;
    }
    if (typeof type === "object" && "arr" in type) {
      type = (Array.isArray(value) ? type.arr : type.obj) as Exclude<Type, Or | Choice>;
    }
    if (typeof type === "function") continue;
    if (value === null || typeof value !== "object") return wrong(value, typeof type === "number" ? "a node" : "f" in type ? "an object" : "an array");
    if (typeof type === "number") {
      const kind = own(value, "kind");
      const table = tables[type]!;
      if (typeof kind !== "string" || !Object.hasOwn(table, kind)) return wrong(kind, "a valid node kind");
      if (!(++count <= maxNodes && ++depth <= maxDepth)) return refuse(`more than ${maxNodes} nodes or depth exceeds ${maxDepth}`);
      type = table[kind]!;
    }
    const isList = Array.isArray(value);
    if ("f" in type) {
      const proto: unknown = Object.getPrototypeOf(value);
      if (isList || (proto !== null && Object.getPrototypeOf(proto) !== null)) return wrong(value, "a plain object");
      for (const [field, of] of countableFields(type)) {
        const prop = Object.getOwnPropertyDescriptor(value, field);
        if (!prop || !prop.enumerable) continue;
        if (!("value" in prop)) return refuse(`property ${show(field)} is not an own data property`);
        nodes.push(prop.value, of, depth);
      }
    } else {
      const length = isList ? (own(value, "length") as number) : wrong(value, "an array");
      if ("l" in type) {
        if (!(length <= (type.c ? maxNodes - count : maxNodes))) return refuse(`more than ${maxNodes} nodes`);
        if (type.c) count += length;
        if (type === LIT_TOP_LIST || type === LIT_LIST) {
          if ((litElems += length) > maxNodes) return refuse(`more than ${maxNodes} nodes`);
          if (type === LIT_LIST && !(++depth <= maxDepth)) return refuse(`more than ${maxNodes} nodes or depth exceeds ${maxDepth}`);
        }
        if (length > 0 && hasCountable(type.l)) lists.push(value, length, type.l, depth);
      } else {
        if (length !== type.p.length) return wrong(value, "a pair");
        for (let i = 0; i < length; i++) if (hasCountable(type.p[i]!)) nodes.push(own(value, i), type.p[i]!, depth);
      }
    }
  }
}

export function walk<T>(json: unknown, root: Type, maxNodes: number, maxDepth: number, tables: readonly Record<string, Shape>[] = TABLES): T {
  checkSize(json, root, maxNodes, maxDepth, tables);
  const top: { plan?: T } = {};
  const sink: Record<string, unknown> = {};
  // A task is five entries: a value, its type, where the result goes (an object and a key), and the depth it is at.
  const todo: unknown[] = [json, root, top, "plan", 0];
  let count = 0;
  while (todo.length) {
    let depth = todo.pop() as number;
    const key = todo.pop() as string;
    const into = todo.pop() as Record<string, unknown>;
    let type = todo.pop() as Type;
    const value = todo.pop();
    if (typeof type === "object" && "q" in type) {
      if (value === type.q || (type.q === TEXT && typeof value === "string" && value !== "" && !illFormed(value))) {
        into[key] = value;
        continue;
      }
      type = type.t as Exclude<Type, Or>;
    }
    if (typeof type === "object" && "arr" in type) {
      type = (Array.isArray(value) ? type.arr : type.obj) as Exclude<Type, Or | Choice>;
    }
    if (typeof type === "function") {
      into[key] = type(value);
      continue;
    }
    if (value === null || typeof value !== "object") return wrong(value, typeof type === "number" ? "a node" : "f" in type ? "an object" : "an array");
    if (typeof type === "number") {
      const kind = own(value, "kind");
      const table = tables[type]!;
      if (typeof kind !== "string" || !Object.hasOwn(table, kind)) return wrong(kind, "a valid node kind");
      // Written so that a limit that is not a number refuses everything.
      if (!(++count <= maxNodes && ++depth <= maxDepth)) return refuse(`more than ${maxNodes} nodes or depth exceeds ${maxDepth}`);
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
        const of = Object.hasOwn(type.f, field) ? (found++, type.f[field]) : type.o && Object.hasOwn(type.o, field) ? type.o[field] : refuse(`unexpected field ${show(field)}`);
        todo.push(own(value, field), of, made, field, depth);
      }
      if (found !== type.n) return refuse(`missing required field (required: ${Object.keys(type.f).join(", ")})`);
    } else {
      const length = isList ? (own(value, "length") as number) : wrong(value, "an array");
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
 * Safe mode, for a plan from a URL, a file or a message (L11), refuses a raw fragment and a call of a function not in
 * `allowFunctions`; a call it allows needs no server list at plan compile. Trusted mode reads both, and a call is then held to
 * the server's list where the plan compiles. A `builtin` is chdf's own, from a closed list, and is read in both modes.
 */
export function loadPlan(json: unknown, options: LoadOptions): Plan {
  const { mode, allowFunctions = [], maxNodes = MAX_NODES, maxDepth = MAX_DEPTH } = options ?? {};
  if (mode !== "trusted" && mode !== "safe") fail("E-TYPE", 'loadPlan() requires a mode ("safe" or "trusted").', { suggestion: 'Use { mode: "safe" } for untrusted plans (L11).' });
  if (!Array.isArray(allowFunctions)) fail("E-TYPE", "allowFunctions must be an array of function names.");
  const allowed = new Set<string>(allowFunctions.map((name) => fnName(name)));
  try {
    scoped = false;
    const plan = walk<Plan>(typeof json === "string" ? JSON.parse(json) : json, PLAN, maxNodes, maxDepth);
    const wrong = scoped ? misplaced(plan) : undefined;
    if (wrong) refuse(wrong);
    if (mode === "safe") held(plan, allowed);
    return known(plan);
  } catch (error) {
    return fail("E-IR", `Invalid plan: ${reason(error)}.`);
  }
}

export interface LoadExprOptions {
  readonly mode?: "safe" | "trusted";
  readonly allowFunctions?: readonly string[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
}

/** Validates an `ExprNode` against the closed expression grammar for `build.row()` / `build.agg()` (§5.6, #237) and safe untrusted import (L11). */
export function loadExpr(node: unknown, options?: LoadExprOptions): Node {
  const mode = options?.mode ?? "trusted";
  if (mode !== "trusted" && mode !== "safe") {
    fail("E-TYPE", 'loadExpr() mode must be "safe" or "trusted".', { suggestion: 'Use { mode: "safe" } for untrusted expressions (L11).' });
  }
  const allowFunctions = options?.allowFunctions ?? [];
  if (!Array.isArray(allowFunctions)) fail("E-TYPE", "allowFunctions must be an array of function names.");
  const allowed = new Set<string>(allowFunctions.map((n) => fnName(n)));
  const maxNodes = options?.maxNodes ?? MAX_NODES;
  const maxDepth = options?.maxDepth ?? MAX_DEPTH;
  try {
    scoped = false;
    const expr = walk<Node>(node, 1, maxNodes, maxDepth);
    const wrong = scoped ? misplaced(expr) : undefined;
    if (wrong) refuse(wrong);
    if (mode === "safe") heldNode(expr, allowed);
    return expr;
  } catch (error) {
    return fail("E-IR", `Invalid expression node: ${reason(error)}.`);
  }
}

/** What safe mode refuses in a plan or expression that was read (L11): a raw fragment, and a call outside `allowed`. The calls it allows are marked. A loop. */
function heldNode(root: unknown, allowed: ReadonlySet<string>): void {
  const todo: unknown[] = [root];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const node = value as { kind?: unknown; fn?: string };
    if (node.kind === "raw" || node.kind === "rawQuery") refuse("raw SQL fragments are forbidden in safe mode");
    if (node.kind === "call" || node.kind === "aggCall") {
      const builtinSafeCall =
        (node.kind === "call" && node.fn === "tuple") ||
        (node.kind === "aggCall" && node.fn === "MVTEncode");
      if (!builtinSafeCall && !allowed.has(node.fn!)) refuse(`function ${node.fn} is not in allowFunctions`);
      allowedCalls.add(value);
    }
    for (const part of Object.values(value)) todo.push(part);
  }
}

function held(plan: Plan, allowed: ReadonlySet<string>): void {
  heldNode(plan.root, allowed);
}

const KNOWN = new WeakSet<object>();
/**
 * A plan this program made: `loadPlan` read it, or a frame wrote it. With one argument it marks the plan and
 * returns it. `catalog.frame` asks with two, and reads anything else as the untrusted data it is (L11).
 */
export const known = (plan: Plan, ask?: true): Plan => (ask ? (KNOWN.has(plan) ? plan : loadPlan(plan, { mode: "safe" })) : (KNOWN.add(plan), plan));

/** Why untrusted data was refused, from whatever was thrown. That may itself be hostile, so it is read with care. */
export function reason(error: unknown): string {
  let why: unknown;
  try {
    why = error instanceof ChdfError ? error.message.slice(0, -error.suggestion.length - 2) : error instanceof SyntaxError ? "invalid JSON" : error;
  } catch {
    // Nothing to add.
  }
  return typeof why === "string" ? why.slice(0, 200) : "unreadable input";
}

const isPlainDataObj = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

const normFixedDur = (v: unknown): unknown => (typeof v === "string" || Array.isArray(v) ? fixedDuration(v) : v);
const normDur = (v: unknown): unknown => (typeof v === "string" || Array.isArray(v) ? duration(v) : v);

function normClock(v: unknown): unknown {
  if (typeof v === "string") return { column: v };
  if (!isPlainDataObj(v)) return v;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    const val = own(v, key);
    if (key === "offset") {
      if (val !== undefined) out[key] = normDur(val);
    } else if (key === "collapsed" && val === undefined) {
      continue;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function normValidInterval(v: unknown): unknown {
  if (!isPlainDataObj(v)) return v;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    const val = own(v, key);
    out[key] = key === "step" ? normDur(val) : val;
  }
  return out;
}

function normRecordPairs(v: unknown, mapVal?: (val: unknown) => unknown): unknown {
  if (!isPlainDataObj(v)) return v;
  const keys = Object.keys(v);
  if (keys.length > MAX_NODES) refuse(`more than ${MAX_NODES} nodes`);
  const pairs: [string, unknown][] = [];
  for (const col of keys) {
    const val = own(v, col);
    if (val === undefined) continue;
    pairs.push([col, mapVal ? mapVal(val) : val]);
  }
  return pairs;
}

function normIdentifiers(v: unknown): unknown {
  const wrap = (val: unknown): unknown => (typeof val === "string" ? { scheme: val } : val);
  if (isPlainDataObj(v)) return normRecordPairs(v, wrap);
  if (!Array.isArray(v)) return v;
  const len = own(v, "length") as number;
  if (len > MAX_NODES) refuse(`more than ${MAX_NODES} nodes`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const entry = own(v, i);
    if (Array.isArray(entry) && own(entry, "length") === 2) {
      const col = own(entry, 0);
      const spec = own(entry, 1);
      out.push(typeof spec === "string" ? [col, { scheme: spec }] : entry);
    } else {
      out.push(entry);
    }
  }
  return out;
}

/** Normalize ergonomic JS/TS role inputs into canonical IR `Roles` shape before strict `walk()` validation (decision 0191). */
function normalizeRolesInput(raw: unknown): unknown {
  if (!isPlainDataObj(raw)) return raw;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    const val = own(raw, key);
    if (val === undefined && Object.hasOwn(ROLE, key)) continue;
    if (key === "assumedLag" || key === "lateness") out[key] = normFixedDur(val);
    else if (key === "knownAt" || key === "recordedAt") out[key] = normClock(val);
    else if (key === "validInterval") out[key] = normValidInterval(val);
    else if (key === "measures" || key === "dimensions") out[key] = normRecordPairs(val);
    else if (key === "identifiers") out[key] = normIdentifiers(val);
    else out[key] = val;
  }
  return out;
}

function normalizeOverlaysInput(raw: unknown): unknown {
  if (!Array.isArray(raw)) return raw;
  const len = own(raw, "length") as number;
  if (len > MAX_NODES) refuse(`more than ${MAX_NODES} nodes`);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) {
    const item = own(raw, i);
    if (!isPlainDataObj(item)) {
      out.push(item);
      continue;
    }
    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(item)) {
      const val = own(item, key);
      copy[key] = key === "roles" ? normalizeRolesInput(val) : val;
    }
    out.push(copy);
  }
  return out;
}

const errDetail = (error: unknown): string =>
  error instanceof ChdfError ? error.message.replace(/^E-[A-Z-]+:\s*/, "") : String(error);

/** Roles declared for tables of a catalog (contracts: `RoleOverlayInput`), normalized and read as `withRoles` reads its own. */
const OVERLAYS: Type = { l: shape({ database: name, table: name, roles: ROLES }) };
export function readOverlays(overlays: unknown): readonly RoleOverlay[] {
  try {
    return walk(normalizeOverlaysInput(overlays), OVERLAYS, MAX_NODES, MAX_DEPTH);
  } catch (error) {
    return fail("E-TYPE", `Invalid catalog role overlays: ${errDetail(error)}.`, { suggestion: "Pass an array of { database, table, roles } objects." });
  }
}

/**
 * Roles as a verb was handed them, normalized to canonical IR and read against the table
 * `loadPlan` reads an `annotate` node against: so what `withRoles` writes is, by construction,
 * what loads. A new frozen copy, or `E-TYPE`.
 */
export function readRoles(roles: unknown): Roles {
  try {
    return walk(normalizeRolesInput(roles), ROLES, MAX_NODES, MAX_DEPTH);
  } catch (error) {
    return fail("E-TYPE", `Invalid roles declaration: ${errDetail(error)}.`, { suggestion: "Pass a valid Roles object referencing columns present in the frame." });
  }
}
