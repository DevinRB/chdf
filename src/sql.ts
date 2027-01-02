// The compiler after pass 1, as far as it goes: lower, stage, print (spec §10).
//
// What it is handed is a plan that pass 1 (bind.ts) has bound and typed, so nothing
// here finds a plan error: a name that does not resolve or a parameter with no type
// was refused before any SQL was written. Three rules it never breaks, each verified
// against ClickHouse in test/engine.test.ts:
//   - No reference inside a stage is by an output alias. Every reference to an input
//     column is qualified by its stage's alias, and a column the stage computed is
//     written again as its expression where it is used, so no output alias can
//     capture anything (spec §10, decision 0039).
//   - Every value is a bound parameter and every identifier is quoted (L8).
//   - Lowerings do not depend on session settings (L9): `sum` is 0 and the other
//     kernels are NULL over no rows whatever `aggregate_functions_null_for_empty`
//     says (S4), and `/` is true division whatever
//     `sql_compatible_division_for_integers` says (S14).
// A chain is printed in the fewest stages these allow (pass 4), and every piece of
// the text knows the plan node that asked for it, which is the source map.

import type { Builtin, Codec, Duration, FixedDuration, Law, Ledger, NodePath, SourceMapEntry } from "../spec/contracts.ts";
import { BUILTIN_SQL, commonBuiltInType, isExpensiveBuiltin, rtFromTypeText } from "./builtins.ts";
import { fnName, ident, paramName, typeText, userName } from "./classify.ts";
import { attachErrorLocation, fail, notYet } from "./errors.ts";
import { INSTANT, UNKNOWN, absoluteType, arithmeticType, bucketRt, magnitude, negatedType, nodeType, powerType, quotientType, stepPrecision, sumType, widenedType, zoneOf, type Node, type SortKey } from "./expr.ts";
import { attachCompiledDisplay } from "./format.ts";
import { GEO_OPS, emitGeoSql } from "./geo-ops.ts";
import { IR_VERSION, canonicalText, planHash, type PlanNode, type SampleSpec } from "./plan.ts";
import type { Origin } from "./rewrite.ts";
import type { Facts } from "./roles.ts";
import { ledgerOf, type Proof } from "./evidence.ts";
import { ANY, BOOL, FLOAT, UINT64, arrayOf, containsFloat, fullKeyType, isNonScalarOuter, joinKeys, laterClockType, meetsNothing, nullable, quoteLabel, resolveUnionSchema, sqlTypeText, t, tupleHasNullable, unionColType, type KeyForm, type RType } from "./types.ts";
import type { Canonical } from "./value.ts";

const INLINE_HEX_COLS = /* @__PURE__ */ new WeakMap<PlanNode, ReadonlySet<string>>();
/** Register inline table columns whose wire tuple carries hex-encoded binary bytes decoded via `unhex()`. */
export function registerInlineHexCols(node: PlanNode, cols: ReadonlySet<string>): void {
  if (cols.size > 0) INLINE_HEX_COLS.set(node, cols);
}
export function getInlineHexCols(node: PlanNode): ReadonlySet<string> | undefined {
  return INLINE_HEX_COLS.get(node);
}

const escapeType = (s: string): string => s.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
const sampleNum = (n: number): string => {
  const s = String(n);
  if (!/[eE]/.test(s)) return s;
  const m = /^(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (!m) return s;
  const [, whole = "0", frac = "", expStr = "0"] = m;
  const exp = Number(expStr);
  const digits = whole + frac;
  const pos = whole.length + exp;
  if (pos <= 0) return `0.${"0".repeat(-pos)}${digits}`;
  if (pos >= digits.length) return `${digits}${"0".repeat(pos - digits.length)}`;
  return `${digits.slice(0, pos)}.${digits.slice(pos)}`;
};
const outerDefault = (rt: RType): Frag => `defaultValueOfTypeName('${escapeType(typeText(nullable(rt, false).text))}')`;
/** Project a column from a possibly unmatched outer-join side under S8 (decision 0178). */
const outerExpr = (matchedCond: Frag, val: Frag, rt: RType, guardCond = false, wrapNullable = false): Frag =>
  isNonScalarOuter(rt)
    ? ["if(", ...(guardCond ? ["ifNull(", matchedCond, ", 0)"] : [matchedCond]), ", assumeNotNull(", val, "), ", outerDefault(rt), ")"]
    : ["if(", matchedCond, ", ", wrapNullable && !rt.nullable ? ["toNullable(", val, ")"] : val, ", NULL)"];

export interface Col {
  readonly name: string;
  readonly rt: RType;
}

export interface BoundParam { readonly name: string; readonly type: string; readonly value: Canonical }
export interface ParamInfo { readonly name: string; readonly type: string; readonly required: boolean; readonly many: boolean }

/** A parameter a user named: the type it takes, from its own text or from the column beside it (S25). */
export interface UserParam { readonly type: string; readonly rt: RType; readonly many: boolean; readonly optional: boolean }

/** Pending runtime law or join validation check collected during pass 1 (§8.3, §8.4, decision 0049). */
export interface PendingCheckSpec {
  readonly source: PlanNode;
  readonly laws: readonly Law[];
  readonly ignoreNullKeys?: boolean;
  readonly cols?: readonly Col[];
  readonly join?: { readonly side: "left" | "right"; readonly keys: readonly string[] };
}

/** One compiled runtime check query (`sql().checks`). */
export interface CompiledCheck {
  readonly law: Law;
  readonly sql: string;
  readonly params: readonly BoundParam[];
  readonly join?: { readonly side: "left" | "right"; readonly keys: readonly string[] };
}

/** What pass 1 makes of a plan, its tables and its bindings (spec §10): everything the passes after it need, and no SQL. */
export interface Bound {
  readonly root: PlanNode;
  readonly sources: ReadonlyMap<string, readonly Col[]>;
  /** The schema of the result. */
  readonly cols: readonly Col[];
  readonly user: ReadonlyMap<string, UserParam>;
  /** Optional parameters bound to `undefined`: every criterion that mentions one is removed (S26). */
  readonly omitted: ReadonlySet<string>;
  /** Optional parameters still unbound: every criterion that mentions one goes behind its presence flag (S26). */
  readonly flagged: ReadonlySet<string>;
  /** The bound values, in canonical text. */
  readonly params: readonly BoundParam[];
  readonly unbound: readonly ParamInfo[];
  /** What the result knows of its roles (spec §8.1). */
  readonly facts: Facts;
  /** What the plan proves and relied on: its ledger (spec §8.3). */
  readonly proof: Proof;
  /** What pass 2 asks of the plan as pass 1 bound it. */
  readonly seen: Seen;
  /** Pending runtime law and join validation checks to compile into `sql().checks`. */
  readonly pendingChecks: readonly PendingCheckSpec[];
  /** `latestBy` nodes lacking uniqueness evidence, which append input columns as a deterministic fallback tie-break (S10). */
  readonly fallbackTieBreak?: ReadonlySet<PlanNode>;
  /** Resolved ClickHouse dictionary lookups validated offline in Pass 1 (O-20). */
  readonly dicts?: ReadonlyMap<Node, ResolvedDict>;
}

/** Resolved metadata for one `dictGet` expression node validated in Pass 1 (O-20, decision 0111). */
export interface ResolvedDict {
  readonly fullName: string;
  readonly attrRt: RType;
  readonly keyRts: readonly RType[];
}

/**
 * The columns of each plan node and the type of each expression node, as pass 1 bound them. A type is `null` where one node was met
 * with two, which a node a builder shares could be.
 */
export interface Seen {
  readonly frames: WeakMap<object, readonly Col[]>;
  readonly types: WeakMap<object, RType | null>;
  readonly facts: WeakMap<object, Facts>;
  readonly proofs: WeakMap<object, Proof>;
}

export interface Compiled {
  readonly planHash: string;
  readonly irVersion: string;
  readonly compilerVersion: string;
  readonly sql: string;
  readonly wireSql: string;
  readonly codec: Codec;
  readonly params: readonly BoundParam[];
  readonly unbound: readonly ParamInfo[];
  readonly settings: readonly (readonly [string, string])[];
  readonly opaque: readonly (readonly (string | number)[])[];
  readonly map: readonly SourceMapEntry[];
  /** The instant relative times were resolved to, where `sql({ now })` gave one: snapped to the plan's grid (§11.3). */
  readonly asOf?: string;
  /** The relative times left for whoever runs the query to bind, where no now was given: each is now minus `back` (§11.3). */
  readonly relative: readonly RelativeParam[];
  readonly checks: readonly CompiledCheck[];
  readonly ledger: Ledger;
  readonly externalTables?: readonly ExternalTablePart[];
}

export type ExternalTablePart = import("./wire.ts").ExternalTableWirePart;

/** A relative time the printer made a parameter of: bound to now minus `back`, in the type it names (§11.3, decision 0068). */
export interface RelativeParam {
  readonly name: string;
  readonly type: string;
  readonly back: FixedDuration;
}

/** The type of the slot of every relative time: nanoseconds in UTC, so that nothing is rounded (decision 0068). */
const RELATIVE_TYPE = INSTANT.text;

export const COMPILER_VERSION = "0.5.0-beta.0";
const RESERVED = "_chdf_";
/** The column of the right side of a left or an anti join that is 1 in each of its rows (S8). */
const SEEN = `${RESERVED}seen`;

/** An identifier, always quoted (L8). */
export function quote(name: string): string {
  return "`" + ident(name).replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`";
}

/** The key of a table in a map of schemas: its quoted name, which no other table has. */
export const sourceKey = (database: string, table: string): string => `${quote(database)}.${quote(table)}`;

/** Per-source ClickHouse query settings attached by external source builders (`@chdf/chdf/sources`) and hoisted into `Compiled.settings`. */
const SOURCE_SETTINGS = new WeakMap<object, readonly (readonly [string, string])[]>();
/** Plan nodes carrying inline static credentials (dev-only), refused by `seal()` unless explicitly opted in. */
const UNSAFE_STATIC_KEY_NODES = new WeakSet<object>();
/** Plan nodes built by `@chdf/chdf/sources` with credential-safe `namedCollection`/`iamRole` (or 3-part catalog table) auth, sealable without `allowRaw: true` (decision 0227). */
const SAFE_SOURCE_NODES = new WeakSet<object>();
/** Numeric columns omitted by `rollup()` (when `columns` is unspecified) because they lacked a measure role (§8.1, decision 0198). */
const ROLLUP_OMITTED = new WeakMap<object, readonly string[]>();

/** Metadata attached by `@chdf/chdf/sources` for federated & Hive/Iceberg pushdown advisories (`A-FEDERATED-JOIN`, `A-REMOTE-PUSHDOWN`, `A-HIVE-PRUNING-MISSED`). */
export interface SourceMeta {
  readonly kind: string;
  readonly hivePartitioned?: boolean;
  readonly useHivePartitioning?: boolean;
  readonly useIcebergPruning?: boolean;
}
const SOURCE_META = new WeakMap<object, SourceMeta>();

export function registerSourceSettings(node: object, settings: readonly (readonly [string, string])[]): void {
  if (settings.length > 0) SOURCE_SETTINGS.set(node, Object.freeze(settings.map(([k, v]) => Object.freeze([k, v] as const))));
}

export function registerSourceMeta(node: object, meta: SourceMeta): void {
  SOURCE_META.set(node, Object.freeze({ ...meta }));
}

export function sourceMetaOf(node: object): SourceMeta | undefined {
  return SOURCE_META.get(node);
}

export function registerStaticKeyNode(node: object): void {
  UNSAFE_STATIC_KEY_NODES.add(node);
}

export function registerSafeSourceNode(node: object): void {
  SAFE_SOURCE_NODES.add(node);
}

export function isSafeSourceNode(node: object): boolean {
  return SAFE_SOURCE_NODES.has(node);
}

export function registerRollupOmitted(node: object, cols: readonly string[]): void {
  if (cols.length > 0) ROLLUP_OMITTED.set(node, Object.freeze([...cols]));
}

export function rollupOmittedOf(node: object): readonly string[] | undefined {
  return ROLLUP_OMITTED.get(node);
}

function walkGraphNodes(root: unknown, visit: (obj: object) => boolean | void): void {
  const todo: unknown[] = [root];
  const seen = new WeakSet<object>();
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    if (visit(cur)) return;
    for (const v of Array.isArray(cur) ? cur : Object.values(cur)) todo.push(v);
  }
}

export function containsStaticKeyNode(root: unknown): boolean {
  let found = false;
  walkGraphNodes(root, (cur) => {
    if (UNSAFE_STATIC_KEY_NODES.has(cur)) { found = true; return true; }
  });
  return found;
}

function collectSourceSettings(root: unknown): readonly (readonly [string, string])[] {
  const found = new Map<string, string>();
  walkGraphNodes(root, (cur) => {
    const attached = SOURCE_SETTINGS.get(cur);
    if (!attached) return;
    for (const [k, v] of attached) {
      const prev = found.get(k);
      if (prev !== undefined && prev !== v) {
        fail("E-IR", `Conflicting hoisted source settings for ${JSON.stringify(k)}: ${JSON.stringify(prev)} vs ${JSON.stringify(v)}.`);
      }
      found.set(k, v);
    }
  });
  if (found.size === 0) return Object.freeze([]);
  return Object.freeze([...found.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => Object.freeze([k, v] as const)));
}

const EXTERNAL_TABLES = new WeakMap<object, ExternalTablePart>();
const EXTERNAL_PART_TABLES = new WeakMap<object, unknown>();

export const registerExternalTableNode = (node: object, part: ExternalTablePart): void => { EXTERNAL_TABLES.set(node, part); };
export const getExternalTableNode = (node: object): ExternalTablePart | undefined => EXTERNAL_TABLES.get(node);
export const registerExternalPartTable = (part: object, table: unknown): void => { EXTERNAL_PART_TABLES.set(part, table); };
export const getExternalPartTable = (part: object): unknown => EXTERNAL_PART_TABLES.get(part);

export function containsExternalTable(root: unknown): boolean {
  let found = false;
  walkGraphNodes(root, (cur) => {
    if (EXTERNAL_TABLES.has(cur)) { found = true; return true; }
  });
  return found;
}

export function collectExternalTables(root: unknown): readonly ExternalTablePart[] {
  const found = new Map<string, ExternalTablePart>();
  walkGraphNodes(root, (cur) => {
    const ext = EXTERNAL_TABLES.get(cur);
    if (!ext) return;
    const prev = found.get(ext.name);
    if (prev && prev.hash !== ext.hash) fail("E-NAME", `Conflicting external tables named ${JSON.stringify(ext.name)}.`);
    found.set(ext.name, ext);
  });
  if (found.size === 0) return Object.freeze([]);
  return Object.freeze([...found.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)));
}

/** The key of a typed rawQuery source in a map of schemas (NUL-prefixed so it cannot collide with any table key). */
export const rawQuerySourceKey = (parts: readonly unknown[]): string =>
  `\0rawQuery\0${JSON.stringify(parts, (_, v) => (typeof v === "bigint" ? `${v}n` : v))}`;

/** Where a bound value goes. Its name and its type are the only text beside it, and both are classified (L8). */
const slot = (name: string, type: string): string => `{${paramName(name)}:${typeText(type)}}`;

/**
 * The type of the slot a value of `type` is sent in. An instant has no zone: it is sent as text in UTC, in a slot
 * typed in UTC at the precision of its type, whatever zone its column has, or none (S15, decision 0032). Text in a
 * slot of the column's own type would be read in that zone, or in the session's. Every instant in the type is
 * retyped, inside a list or another composite too. A label in quotes is not looked into, the name of a tuple's
 * field is not a type, and a spelling this does not read to the end is left as it stands. Any other type is its own slot.
 */
export const slotType = (type: string): string =>
  type.replace(/'(?:[^'\\]|\\.)*'|\bDateTime(?:(64)\((\d)(?:, '[^']*')?\)|\('[^']*'\))?(?![\w(])(?! \w)/g, (whole, fine: string | undefined, precision: string | undefined) =>
    whole.startsWith("'") ? whole : fine ? `DateTime64(${precision}, 'UTC')` : "DateTime('UTC')");

/** A name a user writes: an alias, a renamed column, a key. */
export { userName };


/** The expressions a built-in, a server call, a raw fragment or a stated type holds. */
const held = (node: Extract<Node, { kind: "builtin" | "call" | "aggCall" | "raw" | "as" }>): readonly Node[] =>
  node.kind === "raw"
    ? node.parts.filter((part): part is Node => typeof part !== "string")
    : node.kind === "as"
      ? [node.arg]
      : node.kind === "call" || node.kind === "aggCall"
        ? [...node.params, ...node.args]
        : node.args;

/** The expressions a window holds: what it reduces, its partition, and its order or its time column (S17). */
const scoped = (node: Extract<Node, { kind: "window" }>): readonly Node[] => {
  const { scope } = node;
  const ordered = scope.kind === "cum" ? scope.orderBy.map((key) => key.expr) : scope.kind === "roll" ? (scope.frame.kind === "rows" ? scope.frame.orderBy.map((key) => key.expr) : [scope.frame.on]) : [];
  return [node.body, ...scope.by, ...ordered];
};

/** The expressions directly inside an expression. */
const inside = (node: Node): readonly Node[] => {
  switch (node.kind) {
    case "unary": case "cast": return [node.arg];
    case "bin": return [node.lhs, node.rhs];
    case "decimalDiv": return [node.num, node.den];
    case "in": return [node.arg, ...node.values];
    case "inSubquery": return [node.arg];
    case "case": return [...node.branches.flat(), ...(node.otherwise ? [node.otherwise] : [])];
    case "at": return [node.base, node.key];
    case "dictGet": return node.default ? [...node.keys, node.default] : node.keys;
    case "geo": return node.args;
    case "lambda": return [node.body];
    case "builtin": case "call": case "aggCall": case "raw": case "as": return held(node);
    case "agg": return parts(node);
    case "window": return scoped(node);
    case "shift": return [node.arg, ...node.by, ...node.orderBy.map((key) => key.expr)];
    default: return [];
  }
};

/** The reductions a composite is made of, each with the keys of its place under the composite: what a span of it is below. */
const placed = (node: Node): { readonly leaf: Node; readonly keys: readonly (string | number)[] }[] => {
  const found: { leaf: Node; keys: (string | number)[] }[] = [];
  const todo: (readonly [unknown, (string | number)[]])[] = [[node, []]];
  while (todo.length) {
    const [value, keys] = todo.pop()!;
    if (value === null || typeof value !== "object") continue;
    const kind = (value as { kind?: unknown }).kind;
    if (kind === "subquery") continue;
    if (kind === "inSubquery") {
      todo.push([(value as Extract<Node, { kind: "inSubquery" }>).arg, [...keys, "arg"]]);
      continue;
    }
    if (kind === "agg" || kind === "aggCall") found.push({ leaf: value as Node, keys });
    else if (Array.isArray(value)) value.forEach((part, i) => todo.push([part, [...keys, i]]));
    // By key, so that the leaves come in one order however the plan was read (L15).
    else for (const [key, part] of Object.entries(value).sort(([a], [b]) => (a < b ? 1 : -1))) todo.push([part, [...keys, key]]);
  }
  return found;
};

/** Whether an expression holds a window or shift node. A loop (L13). */
const holdsWindow = (node: Node): boolean => {
  const todo: Node[] = [node];
  while (todo.length) {
    const next = todo.pop()!;
    if (next.kind === "window" || next.kind === "shift") return true;
    todo.push(...inside(next));
  }
  return false;
};

/** The reductions a composite under a window is made of: its leaves, which share the window and, joint, one sample (S21). */
const leaves = (node: Node, found: Node[] = []): Node[] => {
  switch (node.kind) {
    case "agg": found.push(node); break;
    case "call": case "aggCall": if (node.kind === "aggCall") found.push(node); else for (const part of node.args) leaves(part, found); break;
    case "unary": case "cast": leaves(node.arg, found); break;
    case "bin": leaves(node.lhs, found); leaves(node.rhs, found); break;
    case "decimalDiv": leaves(node.num, found); leaves(node.den, found); break;
    case "in": for (const part of [node.arg, ...node.values]) leaves(part, found); break;
    case "inSubquery": leaves(node.arg, found); break;
    case "case": for (const [when, then] of node.branches) { leaves(when, found); leaves(then, found); } if (node.otherwise) leaves(node.otherwise, found); break;
    case "at": case "dictGet": case "geo": case "lambda": for (const part of inside(node)) leaves(part, found); break;
    case "builtin": case "raw": case "as": for (const part of held(node)) leaves(part, found); break;
    default: break;
  }
  return found;
};

/** The expressions a reduction holds: its arguments, its condition and the keys of its order. */
const parts = (node: Extract<Node, { kind: "agg" }>): readonly Node[] => [...node.args, ...(node.where ? [node.where] : []), ...(node.options.orderBy ?? []).map((key) => key.expr)];

/** The parameters among `among` that an expression mentions anywhere inside it, in the order they are met. */
export function mentions(node: Node, among: ReadonlySet<string>, found = new Set<string>()): Set<string> {
  switch (node.kind) {
    case "param": if (among.has(node.name)) found.add(node.name); break;
    case "unary": case "cast": mentions(node.arg, among, found); break;
    case "bin": mentions(node.lhs, among, found); mentions(node.rhs, among, found); break;
    case "decimalDiv": mentions(node.num, among, found); mentions(node.den, among, found); break;
    case "in": for (const part of [node.arg, ...node.values]) mentions(part, among, found); break;
    case "inSubquery": mentions(node.arg, among, found); break;
    case "case": case "at": case "dictGet": case "geo": case "lambda": for (const part of inside(node)) mentions(part, among, found); break;
    case "agg": for (const part of parts(node)) mentions(part, among, found); break;
    case "window": for (const part of scoped(node)) mentions(part, among, found); break;
    case "builtin": case "call": case "aggCall": case "raw": case "as": for (const part of held(node)) mentions(part, among, found); break;
    default: break;
  }
  return found;
}

/** The predicate with every criterion that mentions a parameter of `omitted` removed; null when nothing is left (S26). */
export function keep(node: Node, omitted: ReadonlySet<string>): Node | null {
  if (omitted.size === 0) return node;
  if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
    const lhs = keep(node.lhs, omitted);
    const rhs = keep(node.rhs, omitted);
    if (lhs && rhs) return lhs === node.lhs && rhs === node.rhs ? node : { ...node, lhs, rhs };
    return lhs ?? rhs;
  }
  if (node.kind === "unary" && node.op === "NOT") {
    const arg = keep(node.arg, omitted);
    return arg === null ? null : arg === node.arg ? node : { ...node, arg };
  }
  return mentions(node, omitted).size ? null : node;
}

/**
 * An integer of 128 bits or more, as the `Float64` it is beside a float and under `pow`: the server has no such
 * arithmetic and no such `pow` (error 43). A conversion function, so Nullable is kept whatever the session says (decisions/0026).
 */
const asFloat = (x: { sql: Frag; rt: RType }): Frag => (x.rt.kind === "int" && (x.rt.bits ?? 0) >= 128 ? ["toFloat64(", x.sql, ")"] : x.sql);

// ---- fragments and the source map (spec §10) -------------------------------------

/** Where a node sits in the plan: a key below the place of its parent. Linked, so that each place costs one cell however deep. */
export interface Place { readonly up: Place | null; readonly key: string | number }
export const ROOT_PLACE: Place = Object.freeze({ up: null, key: "root" });
export const stepPlace = (up: Place, key: string | number): Place => ({ up, key });
export function placePath(place: Place): NodePath {
  const keys: (string | number)[] = [];
  for (let at: Place | null = place; at; at = at.up) keys.push(at.key);
  return Object.freeze(keys.reverse());
}
/** A plan node, or an expression node inside one, with the position on the chain of the plan node it belongs to. */
interface At { readonly place: Place; readonly verb: number }
const below = (parent: At, ...keys: readonly (string | number)[]): At => ({ place: keys.reduce<Place>((up, key) => ({ up, key }), parent.place), verb: parent.verb });

/**
 * SQL as the printer writes it: text, a list of fragments, or the fragment one node asked for. Each piece knows its node
 * as it is written, so the source map is read off the text and nothing is searched for afterwards. A fragment may stand
 * in two places, which is how a column is written again where it is used.
 */
export type Frag = string | Ref | Span | Windowed | Isolated | Over | Call | readonly Frag[];
/** An input column of a stage, qualified by the stage's alias: a leaf that knows the name it reads, so what a fragment reads is read off it. */
class Ref {
  readonly text: string;
  readonly input: string;
  constructor(alias: string, input: string) {
    this.text = `${alias}.${quote(input)}`;
    this.input = input;
  }
}
class Span {
  readonly at: At;
  readonly body: Frag;
  constructor(at: At, body: Frag) {
    this.at = at;
    this.body = body;
  }
}
const span = (at: At, ...body: Frag[]): Span => new Span(at, body);
/**
 * Where an aggregate function's call closes: nothing in an aggregation, and the window's clause, ` OVER (...)`, inside a window
 * (S17). Every call `#agg` writes ends with one, so a reduction is written once and is a window function where its scope makes it one.
 */
class Over {
  /** A rank's own order, written after the window's partition (decision 0073). */
  readonly order: Frag | undefined;
  /** Optional window frame specification (e.g. ROWS BETWEEN ... for nth_value). */
  readonly frame: string | undefined;
  constructor(order?: Frag, frame?: string) {
    this.order = order;
    this.frame = frame;
  }
}
const OVER = new Over();
/** Where an aggregate function's call opens: what `u8` writes inside it, under a window, is written as it is outside one. */
class Call {}
const CALL = new Call();
/** Isolates an uncorrelated scalar subquery from enclosing window/call state during rendering. */
class Isolated {
  readonly body: Frag;
  constructor(body: Frag) {
    this.body = body;
  }
}
/** A reduction, or a composite of them, under a window: each call in `body` is closed by `clause` (decision 0070). */
class Windowed {
  readonly body: Frag;
  readonly clause: Frag;
  constructor(body: Frag, clause: Frag) {
    this.body = body;
    this.clause = clause;
  }
}
const EMPTY: ReadonlySet<string> = new Set();
/** The server's window functions for the ranks. */
const RANK_FUNCTIONS: Readonly<Record<string, string>> = {
  rowNumber: "row_number",
  rank: "rank",
  denseRank: "dense_rank",
  ntile: "ntile",
  percentRank: "percent_rank",
  cumeDist: "cume_dist",
  nthValue: "nth_value",
};
const joined = (items: readonly Frag[], between: string): Frag[] => items.flatMap((item, i) => (i ? [between, item] : [item]));

interface Spanned { readonly start: number; end: number; readonly at: At }

/** The text of a fragment, and the range of every span in it, outer ones first. A loop over an explicit stack, so depth costs no stack. */
const LEAVE = Symbol("the end of a window");
const UNISOLATE = Symbol("the end of an isolated subquery");
function render(root: Frag): { sql: string; spans: readonly Spanned[] } {
  const out: string[] = [];
  const spans: Spanned[] = [];
  let length = 0;
  // A number on the stack is a span to close: the index of its entry. The clauses of the windows a call is inside, the innermost
  // last, and `LEAVE` where one ends.
  const todo: (Frag | number | typeof LEAVE | typeof UNISOLATE)[] = [root];
  let windows: Frag[] = [];
  const savedWindows: Frag[][] = [];
  // How many aggregate calls are open: none in a window, and in an aggregation as many as nest.
  let calls = 0;
  const savedCalls: number[] = [];
  while (todo.length) {
    const next = todo.pop()!;
    if (typeof next === "number") spans[next]!.end = length;
    else if (next === LEAVE) windows.pop();
    else if (next === UNISOLATE) {
      windows = savedWindows.pop()!;
      calls = savedCalls.pop()!;
    } else if (next instanceof Isolated) {
      savedWindows.push(windows);
      windows = [];
      savedCalls.push(calls);
      calls = 0;
      todo.push(UNISOLATE, next.body);
    } else if (next instanceof Windowed) {
      windows.push(next.clause);
      todo.push(LEAVE, next.body);
    } else if (next instanceof Call) calls++;
    else if (next instanceof Over) {
      calls--;
      const clause = windows[windows.length - 1];
      const bare = clause === undefined || clause === "" || (Array.isArray(clause) && clause.length === 0);
      if (windows.length) todo.push([" OVER (", clause!, next.order ? [bare ? "" : " ", "ORDER BY ", next.order] : "", next.frame ? [bare && !next.order ? "" : " ", next.frame] : "", ")"]);
    } else if (typeof next === "string" || next instanceof Ref) {
      const text = typeof next === "string" ? (next.includes(U8) ? next.replace(U8_MARKS, windows.length && calls === 0 ? "$1" : "toUInt8($1)") : next) : next.text;
      out.push(text);
      length += text.length;
    } else if (next instanceof Span) {
      todo.push(spans.push({ start: length, end: length, at: next.at }) - 1, next.body);
    } else for (let i = next.length; i-- > 0; ) todo.push(next[i]!);
  }
  return { sql: out.join(""), spans: spans.filter((s) => s.end > s.start) };
}

/**
 * The source map from the spans. An entry's path is made when that entry's `path` is first read, and kept: a path is as long
 * as its node is deep, so all the paths of a chain together are quadratic in its length, and the usual reader wants one entry,
 * the innermost at an offset. `path` is an own, enumerable accessor, so `JSON.stringify`, `structuredClone` and a spread
 * carry it. Reading `map` itself costs time and memory linear in the SQL.
 */
function sourceMap(spans: readonly Spanned[]): readonly SourceMapEntry[] {
  const paths = new Map<Place, readonly (string | number)[]>();
  const pathOf = (place: Place): readonly (string | number)[] => {
    const keys: (string | number)[] = [];
    let base: readonly (string | number)[] = [];
    for (let at: Place | null = place; at; at = at.up) {
      const found = paths.get(at);
      if (found) {
        base = found;
        break;
      }
      keys.push(at.key);
    }
    const path = Object.freeze([...base, ...keys.reverse()]);
    paths.set(place, path);
    return path;
  };
  return Object.freeze(
    spans.map(({ start, end, at }) => {
      let made: readonly (string | number)[] | undefined;
      const entry = Object.defineProperty({}, "path", { enumerable: true, get: () => (made ??= pathOf(at.place)) }) as { path: readonly (string | number)[]; verb: number; range: readonly [number, number] };
      entry.verb = at.verb;
      entry.range = Object.freeze([start, end] as const);
      return Object.freeze(entry);
    }),
  );
}

// ---- staging (spec §10, pass 4) -------------------------------------------------

/**
 * The most expression nodes a computed column may have, with everything it uses written out, and still be written again
 * where a verb of its stage uses it (decision 0039). A verb that would write a larger one again closes the stage, and the
 * next stage reads the column by name. Without a bound, `assign({ c: b.add(b) })` repeated doubles the text at each step;
 * with one, the SQL stays linear in the plan (L13).
 */
export const REWRITE_MOST = 16;

/** Built-in size heuristic uses `isExpensiveBuiltin()` from `src/builtins.ts` (L13). */

/** A column of a stage, as an expression over the stage's input. */
interface Column {
  readonly name: string;
  readonly rt: RType;
  /** The input column it is, when it is one: written where it is used, as the stage's alias and that name. */
  readonly input?: string;
  /** Where a projection named an input column: what its text in the output maps to. */
  readonly ref?: At;
  /** Otherwise its expression over the stage's input, in the span of the node that defined it: written again where it is used. */
  readonly sql?: Frag;
  /** Expression nodes with everything it uses written out: 1 for an input column. */
  readonly size: number;
  /** The plan node whose output it is: what the alias it leaves under maps to. */
  readonly named: At;
  /** Written already as a float key, every NaN one value and -0 the value 0 (S5). */
  readonly keyed?: true;
  /** It is a reduction, the `agg` node a measure wrote, moved or renamed since but not written inside another expression. */
  readonly measure?: true;
  /** It holds a window, or a column that does: it cannot be written in WHERE, GROUP BY, ORDER BY or another window (S17, S18). */
  readonly windowed?: true;
  /** It mentions an optional parameter still unbound, behind its presence flag: it may only be moved in its stage (decision 0039, point 5). */
  readonly flagged?: true;
  /** ClickHouse evaluates this Bool-typed expression as UInt8; wrap with toBool() at observable output boundaries (#78). */
  readonly uint8Bool?: true;
}

/** A predicate where it restricts, with the plan node it came from. */
interface Clause { readonly at: At; readonly sql: Frag }
interface Side { readonly sql: Frag; readonly alias: string; readonly cols: ReadonlyMap<string, Column>; readonly names: readonly string[]; readonly seen?: Frag; readonly extra: readonly Frag[] }

/** One SELECT. Its slots in the order SQL evaluates them: WHERE, GROUP BY, HAVING, the projection, DISTINCT, ORDER BY, LIMIT. */
interface Stage {
  readonly source: Frag;
  readonly alias: string;
  /** The last verb that joined it: what its words map to. Everything in its text is of that verb or an earlier one. */
  last: At;
  /** The names its input columns are read under. */
  readonly inputs: ReadonlySet<string>;
  /** A table read under a name an expression could have: the stage only moves its columns, and no verb joins it (point 10). */
  sealed?: true;
  /** Unknown offline schema (dynamic tableRef, view, or rawQuery): emits `*` until a select narrows columns. */
  dynamic?: true;
  /** Input column names excluded from `*` on a dynamic stage (melted by `unpivot`, or internal aliases from a closed inner stage). */
  except?: ReadonlySet<string>;
  /** ClickHouse `FINAL` table scan modifier (emitted after `AS alias`, decision 0136). */
  final?: true;
  /** ClickHouse `SAMPLE <k> [OFFSET <m>]` table scan modifier (emitted after `FINAL`, decision 0193). */
  sample?: SampleSpec;
  /** ClickHouse `[LEFT] ARRAY JOIN expr AS alias, ...` clause for `explode()` and `unpivot()` (decisions 0139, 0193). */
  arrayJoin?: { readonly at: At; readonly left: boolean; readonly items: readonly { readonly expr: Frag; readonly alias: string }[] };
  /**
   * A join (S6 to S9): `source` is its whole FROM, both sides and what they are joined on, and `alias` names nothing in it. Its
   * columns are each a side's, read by the names that side was given, and a condition of the join reads them by side (`sides`).
   */
  sides?: { readonly left: ReadonlyMap<string, Column>; readonly right: ReadonlyMap<string, Column> };
  cols: readonly Column[];
  readonly where: Clause[];
  group: { readonly at: At; readonly keys: readonly Frag[]; readonly modifier?: "rollup" | "cube" } | null;
  readonly having: Clause[];
  distinct: At | null;
  order: { readonly at: At; readonly keys: readonly Frag[]; readonly parts?: readonly { readonly sql: Frag; readonly rt: RType; readonly suffix: string }[] } | null;
  /** Its rows come in an order a stage before gave, which a projection and a filter keep and a window does not (#253). */
  ordered?: true;
  limitBy: { readonly at: At; readonly n: number; readonly offset: number; readonly by: readonly Frag[] } | null;
  limit: { readonly at: At; readonly n: number; readonly offset: number } | null;
  /** How many verbs have joined it. */
  verbs: number;
  /** A window is written in its projection: a filter after it is a filter of the window's output, and opens a stage (S18). */
  windowed?: true;
  /** Uncorrelated stage-level CTEs (e.g. single-emit 3VL Nullable `isIn(subquery)` sets, L13). */
  ctes?: { readonly name: string; readonly sql: Span }[];
}

/** Emit direction, explicit NULL placement (S2), and optional ClickHouse `COLLATE 'name'` (S19, L8). */
const sortSuffix = (key: Pick<SortKey, "dir" | "nulls" | "collate">): string =>
  ` ${key.dir === "desc" ? "DESC" : "ASC"} NULLS ${key.nulls === "first" ? "FIRST" : "LAST"}${key.collate ? ` COLLATE '${key.collate}'` : ""}`;

/** `rtFromTypeText` lives in `src/builtins.ts` and is imported above. */

/**
 * The name of a stage's output where another stage reads it: its position, after `a` in one stage and `b` in the next, `_chdf_a1`.
 * So no output alias of a stage that another reads has the name of a column of its own input, which is a table's column (never
 * reserved) or the stage below's, named with the other letter (decision 0039, point 2). Alternating, and not numbered by stage,
 * keeps every name as short at any depth, so the text stays linear in the plan (L13). The old analyzer on 26.8 with `prefer_column_name_to_alias = 1`
 * moves an outer stage's predicate into the inner SELECT, where an output named after one of that stage's input columns reads as
 * the input column again: wrong rows, or error 47 (measured by the conformance matrix, run 46043276978).
 */
const inner = (stage: Stage, i: number): string => `${RESERVED}${Number(stage.alias.slice(RESERVED.length)) % 2 ? "b" : "a"}${i}`;

/** A name no expression can have: an identifier that is not a word the server reads as a literal (decision 0039, point 10). */
const SAFE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LITERAL = /^(null|true|false|nan|inf)$/i;

/** The kinds of a single value, which a comparison and a hash tell apart alike once a float is its S5 key. */
const SCALAR = /^(int|float|decimal|bool|string|enum|date|time|uuid|ip|h3)$/;

/**
 * `x IN l` of a bound list, or of the empty list, which is sent as one (S27). Beside an argument that can be NULL the server's `IN`
 * is NULL for a NULL argument whatever the list, where the empty list holds nothing: there it is
 * `((x IN l) AND materialize(notEmpty(l)))`. `materialize` makes the emptiness of the list a column of every row, so nothing folds:
 * for a NULL argument it is `NULL AND 0`, which is 0, or `NULL AND 1`, which is NULL; for any other, `(x IN l) AND true`. The
 * argument is written once, so a list test nested in a list test grows the text by a constant (L13). `(notEmpty(l) AND (x IN l))`
 * folds when the list is empty and is refused as a key of GROUP BY by 26.8 with the analyzer off (error 215, seed 3550), and
 * `((x IN l) AND ((x IS NOT NULL) OR notEmpty(l)))` writes the argument twice (experiment E18, decision 0040).
 */
/** A `Nullable` `IN` needs two guards: against an empty list (`IN []` is `NULL` on the server, `false` in S27) and against `transform_null_in = 1` (`NULL IN [...]` must stay `NULL` for non-empty lists). */
function guarded(arg: { readonly sql: Frag; readonly rt: RType }, list: Frag, simple = true): Frag {
  if (!arg.rt.nullable) return ["(", arg.sql, " IN ", list, ")"];
  const body = (x: Frag): Frag => ["(((", x, " IN ", list, ") OR (isNull(", x, ") AND NULL)) AND materialize(notEmpty(", list, ")))"];
  return simple ? body(arg.sql) : let1(body, arg.sql);
}

let everyVerbApart = false;
/**
 * `run` with every verb in a stage of its own, as the printer staged before decision 0039: what the engine tests compare
 * a staged plan with, because there no reference is by anything but a qualified name. Not public surface.
 */
export function apart<T>(run: () => T): T {
  const was = everyVerbApart;
  everyVerbApart = true;
  try {
    return run();
  } finally {
    everyVerbApart = was;
  }
}

export const isApart = (): boolean => everyVerbApart;

/**
 * Whether an expression could be a decimal. One is a decimal only where a decimal column, value, parameter or conversion is inside
 * it (S13), so this says yes wherever it is one, and of a node it does not know.
 */
function decimalIn(node: Node, decimal: (column: string) => boolean): boolean {
  switch (node.kind) {
    case "col": return decimal(node.name);
    case "lit": return node.type.includes("Decimal");
    case "param": return node.type?.includes("Decimal") ?? false;
    case "cast": return node.to.includes("Decimal") || decimalIn(node.arg, decimal);
    case "unary": return decimalIn(node.arg, decimal);
    case "bin": return decimalIn(node.lhs, decimal) || decimalIn(node.rhs, decimal);
    case "in": case "inSubquery": case "agg": case "builtin": return false;
    case "as": return node.type.includes("Decimal");
    default: return true;
  }
}

/**
 * How many times an expression names each column, `times` over. An `in` beside a float writes its argument once more for each
 * value that is not a literal, an `in` of a bound or empty list writes it once (its guard, `guarded`, does not write it again),
 * and a reduction writes each argument, and its where, as often as `writes` says. `decimal` says which columns are decimals,
 * whose mean and wavg are written another way (S13): left out, any could be.
 */
/** Whether a node is a leaf expression that writes no nested lambdas and never grows when repeated. */
const isLeaf = (node: Node): boolean => node.kind === "lit" || node.kind === "param" || node.kind === "var" || node.kind === "relativeTime";

/** Whether a `case` node is the canonical `fillNull` pattern `when([[x.isNull(), fill]], x)`. */
const isFillNull = (node: Extract<Node, { kind: "case" }>): boolean =>
  node.branches.length === 1 &&
  node.otherwise !== null &&
  node.branches[0]![0].kind === "unary" &&
  node.branches[0]![0].op === "IS_NULL" &&
  (node.branches[0]![0].arg === node.otherwise || canonicalText(node.branches[0]![0].arg) === canonicalText(node.otherwise));

/** Whether a `bin` node is a `between`/`inRange` pattern `AND(GTE|GT(x, lo), LTE|LT(x, hi))` over a compound expression with leaf bounds. */
const isBetween = (node: Extract<Node, { kind: "bin" }>): node is Extract<Node, { kind: "bin" }> & {
  lhs: Extract<Node, { kind: "bin" }>;
  rhs: Extract<Node, { kind: "bin" }>;
} =>
  node.op === "AND" &&
  node.lhs.kind === "bin" && node.rhs.kind === "bin" &&
  (node.lhs.op === "GTE" || node.lhs.op === "GT") && (node.rhs.op === "LTE" || node.rhs.op === "LT") &&
  !isLeaf(node.lhs.lhs) && node.lhs.lhs.kind !== "col" &&
  isLeaf(node.lhs.rhs) && isLeaf(node.rhs.rhs) &&
  (node.lhs.lhs === node.rhs.lhs || canonicalText(node.lhs.lhs) === canonicalText(node.rhs.lhs));

/** Whether a `case` node is a clamp pattern `when([[x < lo, lo], [x > hi, hi]], x)` over a compound expression with leaf/column bounds (L13). */
const isClamp = (node: Extract<Node, { kind: "case" }>): node is Extract<Node, { kind: "case" }> & {
  readonly branches: readonly [readonly [Extract<Node, { kind: "bin" }>, Node], readonly [Extract<Node, { kind: "bin" }>, Node]];
  readonly otherwise: Node;
} =>
  node.branches.length === 2 &&
  node.otherwise !== null &&
  !isLeaf(node.otherwise) && node.otherwise.kind !== "col" &&
  node.branches[0]![0].kind === "bin" && node.branches[0]![0].op === "LT" &&
  node.branches[1]![0].kind === "bin" && node.branches[1]![0].op === "GT" &&
  (isLeaf(node.branches[0]![0].rhs) || node.branches[0]![0].rhs.kind === "col") &&
  (isLeaf(node.branches[1]![0].rhs) || node.branches[1]![0].rhs.kind === "col") &&
  (node.branches[0]![1] === node.branches[0]![0].rhs || canonicalText(node.branches[0]![1]) === canonicalText(node.branches[0]![0].rhs)) &&
  (node.branches[1]![1] === node.branches[1]![0].rhs || canonicalText(node.branches[1]![1]) === canonicalText(node.branches[1]![0].rhs)) &&
  (node.branches[0]![0].lhs === node.otherwise || canonicalText(node.branches[0]![0].lhs) === canonicalText(node.otherwise)) &&
  (node.branches[1]![0].lhs === node.otherwise || canonicalText(node.branches[1]![0].lhs) === canonicalText(node.otherwise));

/** Whether a `case` node is a `mapValues` lookup `multiIf(x = k1, v1, x = k2, v2, ..., fb)` over a compound subject with leaf/column keys and outputs (L13). */
const isMapValues = (node: Extract<Node, { kind: "case" }>): node is Omit<Extract<Node, { kind: "case" }>, "branches"> & {
  readonly branches: readonly [readonly [Extract<Node, { kind: "bin" }>, Node], ...readonly (readonly [Extract<Node, { kind: "bin" }>, Node])[]];
} => {
  if (node.branches.length < 2) return false;
  const first = node.branches[0]![0];
  if (first.kind !== "bin" || first.op !== "EQ" || isLeaf(first.lhs) || first.lhs.kind === "col") return false;
  if (node.otherwise !== null && !isLeaf(node.otherwise) && node.otherwise.kind !== "col") return false;
  const target = first.lhs;
  const targetCanon = canonicalText(target);
  return node.branches.every(
    ([cond, val]) =>
      cond.kind === "bin" &&
      cond.op === "EQ" &&
      (isLeaf(cond.rhs) || cond.rhs.kind === "col") &&
      (isLeaf(val) || val.kind === "col") &&
      (cond.lhs === target || canonicalText(cond.lhs) === targetCanon),
  );
};

function uses(nodes: readonly Node[], times: number, into = new Map<string, number>(), decimal: (column: string) => boolean = () => true): Map<string, number> {
  const visit = (node: Node, n: number): void => {
    switch (node.kind) {
      case "col": into.set(node.name, (into.get(node.name) ?? 0) + n); break;
      // Compound NAN_TO_NULL, at, between, and mapValues bind their operands via `let1`/`let2`, writing each once (L13).
      case "unary": case "cast": visit(node.arg, n); break;
      case "bin":
        if (isBetween(node)) { visit(node.lhs.lhs, n); visit(node.lhs.rhs, n); visit(node.rhs.rhs, n); }
        else { visit(node.lhs, n); visit(node.rhs, n); }
        break;
      case "decimalDiv": visit(node.num, n); visit(node.den, n); break;
      case "case":
        if (isFillNull(node)) { visit(node.otherwise!, n); visit(node.branches[0]![1], n); }
        else if (isMapValues(node)) {
          visit(node.branches[0]![0].lhs, n);
          for (const [c, v] of node.branches) { visit(c.rhs, n); visit(v, n); }
          if (node.otherwise !== null) visit(node.otherwise, n);
        }
        else for (const part of inside(node)) visit(part, n);
        break;
      case "at": visit(node.base, n); visit(node.key, n); break;
      case "dictGet": case "geo": for (const part of inside(node)) visit(part, n); break;
      case "lambda": visit(node.body, n); break;
      case "builtin": case "call": case "aggCall": case "raw": case "as": for (const part of held(node)) visit(part, n); break;
      case "in": {
        const listed = node.values.length === 0 || (node.values[0]!.kind === "param" && node.values[0]!.many === true);
        visit(node.arg, listed ? n : n * (1 + node.values.filter((v) => v.kind !== "lit").length));
        for (const v of node.values) visit(v, n);
        break;
      }
      case "inSubquery":
        visit(node.arg, n);
        break;
      // A reduction writes each argument as many times as its lowering does (`writes`), and the condition of its where inside each.
      case "agg": {
        const times = writes(node, node.args.some((part) => decimalIn(part, decimal)));
        for (const part of node.args) visit(part, n * times);
        if (node.where) visit(node.where, n * times);
        // A key of the order: its NULL test, its NaN test and itself (`#ordering`), and for ewm its ticks and its NULL test once more.
        for (const key of node.options.orderBy ?? []) visit(key.expr, n * (node.kernel === "ewm" ? 5 : 3));
        break;
      }
      // A window writes its reductions and its partition once, and where its sample is joint, the arguments of every leaf once more
      // in each leaf (S21).
      case "window": {
        for (const part of scoped(node)) visit(part, n);
        if (node.scope.kind === "roll" && node.scope.frame.kind === "time") visit(node.scope.frame.on, n * 3);
        const made = leaves(node.body);
        if (node.scope.support === "joint" && made.length > 1) for (const leaf of made) for (const part of (leaf as { args: readonly Node[] }).args) visit(part, n * made.length);
        break;
      }
      case "shift":
        visit(node.arg, n);
        for (const part of node.by) visit(part, n * 2);
        for (const key of node.orderBy) visit(key.expr, n);
        break;
      default: break;
    }
  };
  for (const node of nodes) visit(node, times);
  return into;
}

/**
 * How many times a reduction's lowering writes each of its arguments (`#agg`), at most: what `uses` counts, so that a column past the
 * bound is read from the stage before rather than written again that often (decision 0039, point 3). The S5 key writes a float twice,
 * and is counted so whatever the type. nunique, and count under distinct, write the key at most twice and are counted three times,
 * as before. Under distinct the guards count distinct keys. `decimal` says an argument could be a decimal (`decimalIn`).
 */
function writes(node: Extract<Node, { kind: "agg" }>, decimal: boolean): number {
  const keyed = node.distinct ? 2 : 1;
  switch (node.kernel) {
    case "nunique": return 3;
    case "count": return node.distinct ? 3 : 1;
    case "min": case "max": return 1;
    case "sum": return keyed * (node.options.minCount === undefined ? 1 : 2);
    // Of a decimal the mean is its sum over its count (S13): the argument once more. The weighted average is the sum of the products
    // over the sum of the weights where both are present: the value in the product and in the test, the weight in those and as itself.
    case "mean": return decimal ? keyed + 1 : keyed;
    case "wavg": return decimal ? 3 : keyed;
    case "var": case "std": case "cov": return keyed * (node.options.ddof === 0 ? 3 : 2);
    case "corr": return keyed * 2;
    // The value, and the test that skips a row without one.
    case "ewm": return 2;
    default: return keyed;
  }
}

class Printer {
  readonly params: BoundParam[] = [];
  /** Under a window over a composite whose sample is joint: the rows where every argument of every leaf has a value (S21). */
  #joint: Frag | undefined;
  /** Bound lambda element variable types currently in scope inside arr.map / arr.filter. */
  readonly #vars = new Map<string, RType>();
  /** The relative times, by the nanoseconds they go back: one parameter each, however often the plan holds it (§11.3). */
  readonly relative = new Map<string, RelativeParam>();
  #stages = 0;
  #literals = 0;
  /** Allocated literal parameter slots keyed by `type + NUL + JSON(value)` so equal literals share one slot (L15, decision 0110). */
  readonly #litSlots = new Map<string, string>();
  readonly bound: Bound;
  readonly #apart = everyVerbApart;
  /** For an `and`, `or` or `not` rebuilt without what is omitted, where each operand it holds sits in the plan. */
  readonly #moved = new WeakMap<Node, Readonly<Record<string, At>>>();
  /** Extracted `agg`/`aggCall` leaves evaluated in an inner keyless aggregate stage, mapped to the outer stage's input columns (#159). */
  #extracted: ReadonlyMap<Node, Column> | undefined;
  /** Plan `At` of the enclosing keyless `aggregate` node when `#extracted` is active, for qualified column source-map spans. */
  #aggPlanAt: At | undefined;

  /** The plan as written, and where each node pass 2 made stands in it: the source map speaks of that plan (spec §10). */
  readonly #written: PlanNode;
  #origin: ReadonlyMap<object, Origin>;
  /** Per-node live output columns from pass 2 projection pushdown; absent when rewrites are off or no column is pruned. */
  #live: ReadonlyMap<PlanNode, ReadonlySet<string>> | undefined;
  /** Whether compiler-synthesized scan bound pushdowns (e.g. ASOF tolerance bounds) are enabled (true unless `rewrites: false`). */
  readonly #pushBounds: boolean;

  constructor(
    bound: Bound,
    written: PlanNode = bound.root,
    origin: ReadonlyMap<object, Origin> = new Map(),
    live?: ReadonlyMap<PlanNode, ReadonlySet<string>>,
    pushBounds = true,
  ) {
    this.bound = bound;
    this.#written = written;
    this.#origin = origin;
    this.#live = live;
    this.#pushBounds = pushBounds;
  }

  /** Prune dead columns from `stage.cols` using pass 2 liveness, preserving DISTINCT and keyless-aggregation invariants. */
  #prune(stage: Stage, node: PlanNode): void {
    const live = this.#live?.get(node);
    if (!live || stage.distinct || stage.dynamic || stage.cols.length <= 1) return;
    const kept = stage.cols.filter((c) => live.has(c.name));
    if (stage.group && stage.group.keys.length === 0 && !kept.some((c) => c.measure)) {
      const m = stage.cols.find((c) => c.measure);
      if (m) kept.push(m);
    }
    if (kept.length > 0 && kept.length < stage.cols.length) stage.cols = kept;
  }

  /** The SQL of a plan. */
  build(root: PlanNode): Frag {
    const top = this.#origin.get(root);
    return this.#print(this.#stage(root, top ? top.at : { place: { up: null, key: "root" }, verb: lengthOf(this.#written) - 1 }));
  }

  /**
   * Where `child`, below `parent` (at `at`) by `key`, stands in the plan as written. A node pass 2 made says so itself, and so
   * does one for each child it holds that it did not make; any other node is below its parent as written, one position down
   * its chain, or at the top of a chain of its own on a join's right side.
   */
  #down(parent: object, at: At, key: string | number, child: object, field?: string): At {
    const made = this.#origin.get(child);
    if (made) return made.at;
    const moved = this.#origin.get(parent)?.below.get(field === undefined ? String(key) : `${field}/${key}`);
    if (moved) return moved;
    if (field !== undefined) return below(at, field, key);
    return { place: { up: at.place, key }, verb: key === "right" ? lengthOf(child as PlanNode) - 1 : at.verb - 1 };
  }

  #downUnion(parent: object, at: At, index: number, child: PlanNode): At {
    const made = this.#origin.get(child);
    if (made) return made.at;
    const moved = this.#origin.get(parent)?.below.get(`inputs/${index}`);
    if (moved) return moved;
    return { place: { up: { up: at.place, key: "inputs" }, key: index }, verb: index === 0 ? at.verb - 1 : lengthOf(child) - 1 };
  }

  /**
   * The stage of a chain whose top is at `top`: the stages from its scan up, in a loop, so a long chain costs no stack. A join is
   * on the chain of its left side and a union on its first input, and numbered with it (spec §10); other branches are chains of their own.
   */
  #stage(root: PlanNode, top: At): Stage {
    const chain: PlanNode[] = [];
    for (
      let node: PlanNode | undefined = root;
      node;
      node = "source" in node ? node.source : node.kind === "join" || node.kind === "asofJoin" ? node.left : node.kind === "union" ? node.inputs[0]! : undefined
    ) chain.push(node);
    const ats: At[] = [top];
    for (let i = 1; i < chain.length; i++) {
      const prev = chain[i - 1]!;
      ats.push(prev.kind === "union" ? this.#downUnion(prev, ats[i - 1]!, 0, chain[i]!) : this.#down(prev, ats[i - 1]!, prev.kind === "join" || prev.kind === "asofJoin" ? "left" : "source", chain[i]!));
    }
    let stage: Stage | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      const node = chain[i]!;
      const at = ats[i]!;
      try {
        stage = this.#verb(node, at, stage);
      } catch (err) {
        attachErrorLocation(err, at.verb, placePath(at.place));
        throw err;
      }
      this.#prune(stage, node);
    }
    return stage!;
  }

  /** A stage over `source`, whose columns are `input`, each read by the name `as` gives it there: its own, for a table. */
  #open(source: Frag, input: readonly (Col & { readonly uint8Bool?: true })[], opener: At, as: (c: Col, i: number) => string = (c) => c.name): Stage {
    const cols = input.map((c, i): Column => ({ name: c.name, rt: c.rt, input: as(c, i), size: 1, named: opener, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) }));
    return { source, alias: `${RESERVED}${this.#stages++}`, last: opener, inputs: new Set(cols.map((c) => c.input!)), cols, where: [], group: null, having: [], distinct: null, order: null, limitBy: null, limit: null, verbs: 0 };
  }

  /**
   * The stage a verb joins: this one, when SQL evaluates what the verb adds after everything the stage holds (`fits`)
   * and no computed column larger than `REWRITE_MOST` would be written again; otherwise a new one that reads it.
   * `used` is how often the verb names each column, and `kept` whether a column is still an output after it, where it
   * is written once more. Written again means more often than the once it is written now, as an output.
   */
  #join(stage: Stage, at: At, fits: boolean, used?: ReadonlyMap<string, number>, kept?: (c: Column) => boolean, inside: ReadonlyMap<string, number> | undefined = used, keepOrder = false): Stage {
    const large = used && [...used].some(([name, n]) => {
      const c = this.#col(stage, name);
      return c.sql !== undefined && (c.size > REWRITE_MOST || c.flagged) && n + (kept!(c) ? 1 : 0) > 1;
    });
    // A column that holds a presence flag is only ever moved: inside another expression or a clause it could stand under a
    // `not`, where no flag is written (spec §10, pass 3), so there it is read by name from the next stage.
    const flagged = inside && [...inside.keys()].some((name) => this.#col(stage, name).flagged);
    // A window is evaluated after WHERE, GROUP BY and HAVING, and may not stand inside another window or a reduction: a verb that
    // uses a column holding one inside an expression or a clause reads it by name from the next stage (S17, S18).
    const windowed = inside && [...inside.keys()].some((name) => this.#col(stage, name).windowed);
    if (fits && !stage.sealed && !stage.group?.modifier && !large && !flagged && !windowed && !(this.#apart && stage.verbs > 0)) {
      stage.verbs++;
      stage.last = at;
      return stage;
    }
    return keepOrder && stage.order ? this.#closeKeepingOrder(stage, at) : this.#close(stage, at);
  }

  /** A new stage, opened by the verb at `at`, that reads `stage` under internal names. */
  #close(stage: Stage, at: At): Stage {
    const next = this.#open(["(", this.#print(stage, true), ")"], stage.cols, at, (_, i) => inner(stage, i));
    next.verbs = 1;
    if (stage.dynamic) {
      next.dynamic = true;
      if (next.cols.length) next.except = new Set(next.cols.map((c) => c.input!));
    }
    if (stage.order || (stage.ordered && !stage.group && !stage.distinct)) next.ordered = true;
    return next;
  }

  /**
   * A new stage that preserves `stage`'s `ORDER BY` across the stage boundary (#109, #253): the sort keys leave `stage` as
   * hidden columns and become the next stage's `ORDER BY`, so SQL guarantees §5.2's order preservation after `sortBy().limit().filter()`
   * and after windows.
   */
  #closeKeepingOrder(stage: Stage, at: At): Stage {
    if (!stage.order) return this.#close(stage, at);
    // The keys and the ORDER BY that carries them are the sort's words, wherever they are written (§10).
    const sorted = stage.order.at;
    const parts = stage.order.parts ?? defect("an order without its keys");
    const shown = stage.cols.length;
    stage.cols = [...stage.cols, ...parts.map((part, i): Column => ({ name: `${RESERVED}o${i}`, rt: part.rt, sql: part.sql, size: 1, named: sorted }))];
    const next = this.#close(stage, at);
    const hidden = next.cols.slice(shown);
    next.cols = next.cols.slice(0, shown);
    next.order = { at: sorted, keys: hidden.map((c, i) => [new Ref(next.alias, c.input!), parts[i]!.suffix]), parts: hidden.map((c, i) => ({ sql: new Ref(next.alias, c.input!), rt: c.rt, suffix: parts[i]!.suffix })) };
    return next;
  }

  #closeForWindow(stage: Stage, at: At): Stage {
    if (!stage.order) {
      if (stage.ordered && !stage.group && !stage.distinct) notYet("Compiling a window over rows a sort ordered stages before");
      return this.#close(stage, at);
    }
    return this.#closeKeepingOrder(stage, at);
  }

  /**
   * A verb that gives names (a projection, `rename`, an aggregation) or makes a moved column a computed one (`distinct`), `apply`, on the stage `#join` gave it. Where it joined
   * and then a computed column has the name of an input column that the rest of the stage reads and it does not
   * (`#hidden`), the verb is taken back, parameters and all, and applied again in a stage of its own (decision 0039, point 9).
   */
  #naming(stage: Stage, before: Stage, mark: { readonly verbs: number; readonly last: At }, at: At, apply: (s: Stage) => void, keepOrder = false): Stage {
    if (stage !== before) {
      apply(stage);
      return stage;
    }
    const saved = { cols: stage.cols, where: stage.where.length, ctes: stage.ctes?.length ?? 0, group: stage.group, distinct: stage.distinct, dynamic: stage.dynamic, except: stage.except, params: this.params.length, literals: this.#literals };
    apply(stage);
    if (this.#hidden(stage) === undefined) return stage;
    Object.assign(stage, { cols: saved.cols, group: saved.group, distinct: saved.distinct, verbs: mark.verbs, last: mark.last });
    if (saved.dynamic) stage.dynamic = true;
    else delete stage.dynamic;
    if (saved.except) stage.except = saved.except;
    else delete stage.except;
    stage.where.length = saved.where;
    if (stage.ctes) {
      stage.ctes.length = saved.ctes;
      if (saved.ctes === 0) delete stage.ctes;
    }
    for (let i = saved.params; i < this.params.length; i++) {
      const p = this.params[i]!;
      this.#litSlots.delete(`${p.type}\0${JSON.stringify(p.value)}`);
    }
    this.params.length = saved.params;
    this.#literals = saved.literals;
    const next = keepOrder && stage.order ? this.#closeKeepingOrder(stage, at) : this.#close(stage, at);
    apply(next);
    return next;
  }

  /**
   * The name of a computed output that hides an input column of its stage: it has the name the stage reads that column under,
   * its own text does not read it, and the rest of the stage's text (WHERE, GROUP BY, HAVING, ORDER BY, every other output)
   * does. Under the old analyzer such an alias can hide the column from the table, and what reads it after finds nothing
   * (26.8, error 47; decision 0039, point 9). What is read is read off the SQL itself, so what the printer dropped or folded reads nothing.
   */
  #hidden(s: Stage): string | undefined {
    const hiding = s.cols.filter((c) => c.sql !== undefined && s.inputs.has(c.name) && !this.#reads(c.sql).has(c.name));
    if (!hiding.length) return undefined;
    const rest: Frag[] = [...s.where.map((w) => w.sql), ...(s.group?.keys ?? []), ...s.having.map((h) => h.sql), ...(s.order?.keys ?? []), ...(s.limitBy?.by ?? [])];
    return hiding.find((c) => [...rest, ...s.cols.filter((other) => other !== c).map((other) => this.#value(other, s))].some((part) => this.#reads(part).has(c.name)))?.name;
  }

  readonly #read = new WeakMap<object, ReadonlySet<string>>();
  /** The input columns a fragment reads, by the names its stage reads them under. Kept for each fragment, which may stand in many places. */
  #reads(frag: Frag): ReadonlySet<string> {
    if (typeof frag === "string" || frag instanceof Over || frag instanceof Call) return EMPTY;
    const known = this.#read.get(frag);
    if (known) return known;
    let found: ReadonlySet<string>;
    if (frag instanceof Ref) found = new Set([frag.input]);
    else {
      const parts = frag instanceof Span || frag instanceof Isolated ? [frag.body] : frag instanceof Windowed ? [frag.body, frag.clause] : (frag as readonly Frag[]);
      const union = new Set<string>();
      for (const part of parts) for (const name of this.#reads(part)) union.add(name);
      found = union;
    }
    this.#read.set(frag, found);
    return found;
  }

  #verb(node: PlanNode, at: At, stage: Stage | undefined): Stage {
    const keepCols = (allCols: readonly Col[]): readonly Col[] => {
      const live = this.#live?.get(node);
      if (!live || allCols.length <= 1) return allCols;
      const kept = allCols.filter((c) => live.has(c.name));
      return kept.length ? kept : [allCols[0]!];
    };
    if (node.kind === "scan") {
      const key = sourceKey(node.database, node.table);
      const name = EXTERNAL_TABLES.has(node) || node.database === "_temporary_and_external_tables" ? quote(node.table) : key;
      const allCols = this.bound.sources.get(key) ?? [];
      const opened = this.#open(span(at, name), keepCols(allCols), at);
      if (node.final) opened.final = true;
      if (node.sample) opened.sample = node.sample;
      if (allCols.length === 0) opened.dynamic = true;
      // On 26.8 without the analyzer, a filter that folds to a constant is named by its text (`0`, `false`, `_CAST(0, 'UInt8')`),
      // and a column of the table with that name is taken for it: wrong rows (experiment E16). A table with a column named as an
      // expression could be is read in a stage that only moves its columns to internal names (decision 0039, point 10).
      if (allCols.some((c) => !SAFE.test(c.name) || LITERAL.test(c.name))) opened.sealed = true;
      return opened;
    }
    if (node.kind === "view") {
      const empty = this.#open("", [], at);
      const argsFrag: Frag[] = [];
      node.args.forEach(([k, expr], i) => {
        if (i) argsFrag.push(", ");
        argsFrag.push(paramName(k), " = ", this.expr(expr, below(at, "args", i), empty).sql);
      });
      const opened = this.#open([span(at, sourceKey(node.database, node.name)), "(", ...argsFrag, ")"], [], at);
      opened.dynamic = true;
      return opened;
    }
    if (node.kind === "inline") {
      const cols = this.bound.seen.frames.get(node) ?? [];
      const hexCols = INLINE_HEX_COLS.get(node);
      const tupleType = `Array(Tuple(${node.columns
        .map(([colName, typeStr]) => {
          const sqlT = typeText(sqlTypeText(typeStr));
          if (hexCols?.has(colName)) {
            return sqlT.startsWith("Nullable(") ? "Nullable(String)" : "String";
          }
          return sqlT;
        })
        .join(", ")}))`;
      const selectCols = node.columns
        .map(([colName, typeStr], i) => {
          const field = `_r.${i + 1}`;
          let exprSql = field;
          if (hexCols?.has(colName)) {
            const sqlT = typeText(sqlTypeText(typeStr));
            const baseT = sqlT.replace(/^Nullable\((.*)\)$/, "$1");
            const unhexExpr = `unhex(${field})`;
            exprSql = baseT.startsWith("FixedString(") ? `CAST(${unhexExpr} AS ${sqlT})` : unhexExpr;
          }
          return `${i ? ", " : ""}${exprSql} AS ${quote(colName)}`;
        })
        .join("");
      const source = span(at, `(SELECT ${selectCols} FROM (SELECT arrayJoin(${slot(node.param, tupleType)}) AS _r))`);
      return this.#open(source, keepCols(cols), at);
    }
    if (node.kind === "rawQuery") {
      const empty = this.#open("", [], at);
      const parts: Frag[] = node.parts.map((part, i) =>
        typeof part === "string" ? part : this.expr(part, below(at, "parts", i), empty).sql,
      );
      const cols = this.bound.seen.frames.get(node) ?? [];
      if (cols.length > 0) {
        return this.#open(["(", span(at, parts), ")"], keepCols(cols), at);
      }
      const opened = this.#open(["(", span(at, parts), ")"], [], at);
      opened.dynamic = true;
      return opened;
    }
    if (!stage) return defect(node.kind);
    const live = this.#live?.get(node);
    const keepEntries = (list: readonly (readonly [string, Node])[]) =>
      list.map((entry, i) => [entry[0], entry[1], i] as const).filter(([name]) => !live || live.has(name));
    switch (node.kind) {
      case "filter":
        return this.#filter(stage, at, node.predicates, "predicates", node);
      case "project": {
        const kept = keepEntries(node.exprs);
        const replaced = new Set(node.exprs.map(([name]) => name));
        if (node.mode === "assign" && kept.length === 0) return stage;
        const s0 = stage;
        const carried = kept.some(([, expr]) => expr.kind === "col" && this.#col(s0, expr.name).measure) || (node.mode === "assign" && stage.cols.some((c) => c.measure && !replaced.has(c.name)));
        const inside = uses(kept.flatMap(([, expr]) => (expr.kind === "col" ? [] : [expr])), 1);
        const mark = { verbs: stage.verbs, last: stage.last };
        const windows = kept.some(([, expr]) => holdsWindow(expr));
        if (windows && stage.ordered && !stage.order && !stage.group && !stage.distinct) notYet("Compiling a window over rows a sort ordered stages before");
        const joined = windows && (stage.distinct || stage.group || stage.limit || stage.limitBy || stage.order || !this.#aggregates(stage, carried))
          ? this.#closeForWindow(stage, at)
          : this.#join(stage, at, !stage.distinct && !stage.limitBy && this.#aggregates(stage, carried), uses(kept.map(([, expr]) => expr), 1), node.mode === "select" ? () => false : (c) => !replaced.has(c.name) && (!live || live.has(c.name)), inside, true);
        return this.#naming(joined, s0, mark, at, (s) => {
          const made = kept.map(([name, expr, i]) => this.#column(name, expr, below(at, "exprs", i, 1), at, s));
          if (node.mode === "select") { s.cols = made; delete s.dynamic; delete s.except; }
          else {
            const byName = new Map([...s.cols.map((c) => [c.name, c] as const), ...made.map((c) => [c.name, c] as const)]);
            const order = this.bound.seen.frames.get(node);
            s.cols = order?.length
              ? order.flatMap((col) => { const c = byName.get(col.name); return c ? [c] : []; })
              : [...s.cols.map((c) => byName.get(c.name) ?? c), ...made.filter((c) => !s.cols.some((old) => old.name === c.name))];
          }
        }, true);
      }
      case "drop":
      case "rename":
        return this.#move(stage, at, new Set(node.kind === "drop" ? node.names : []), new Map(node.kind === "rename" ? node.pairs : []));
      case "aggregate": {
        const keptMeasures = keepEntries(node.measures);
        if (node.bucket) return this.#resample(stage, node, at, keptMeasures);
        const s1 = stage;
        const used = new Map<string, number>();
        for (const [, expr] of node.keys) uses([expr], node.dropNullKeys && (expr.kind !== "col" || this.#col(s1, expr.name).rt.nullable) ? 3 : 2, used);
        uses(keptMeasures.map(([, expr]) => expr), 1, used, (name) => this.#col(s1, name).rt.kind === "decimal");
        const mark = { verbs: stage.verbs, last: stage.last };
        const joined = this.#join(stage, at, !stage.group && !stage.distinct && !stage.order && !stage.limit && !stage.limitBy, used, () => false);
        // Keyless agg() with no bare agg/aggCall measure: isolate the underlying reductions in an inner stage so ClickHouse's
        // optimize_redundant_comparisons cannot fold an unsatisfiable compound expression to a constant, drop every aggregate
        // from the SELECT list, and stop aggregating into one row (#159).
        if (node.keys.length === 0 && keptMeasures.length > 0 && !keptMeasures.some(([, expr]) => expr.kind === "agg" || expr.kind === "aggCall")) {
          const slots: { readonly name: string; readonly expr: Node; readonly at: At }[] = [];
          const byText = new Map<string, { readonly name: string; readonly expr: Node; readonly at: At }>();
          const leafSlot = new Map<Node, string>();
          const collect = (expr: Node, curAt: At): void => {
            if (expr.kind === "agg" || expr.kind === "aggCall") {
              const key = canonicalText(expr);
              let entry = byText.get(key);
              if (!entry) {
                entry = { name: `${RESERVED}m${slots.length}`, expr, at: curAt };
                byText.set(key, entry);
                slots.push(entry);
              }
              leafSlot.set(expr, entry.name);
              return;
            }
            switch (expr.kind) {
              case "unary": case "cast": case "as":
                collect(expr.arg, this.#child(expr, curAt, "arg")); break;
              case "bin":
                collect(expr.lhs, this.#child(expr, curAt, "lhs"));
                collect(expr.rhs, this.#child(expr, curAt, "rhs"));
                break;
              case "decimalDiv":
                collect(expr.num, this.#child(expr, curAt, "num"));
                collect(expr.den, this.#child(expr, curAt, "den"));
                break;
              case "in":
                collect(expr.arg, below(curAt, "arg"));
                expr.values.forEach((v, j) => collect(v, below(curAt, "values", j)));
                break;
              case "case":
                if (isFillNull(expr)) {
                  collect(expr.otherwise!, below(curAt, "otherwise"));
                  collect(expr.branches[0]![1], below(curAt, "branches", 0, 1));
                } else if (isMapValues(expr)) {
                  collect(expr.branches[0]![0].lhs, below(curAt, "branches", 0, 0, "lhs"));
                  expr.branches.forEach(([c, v], j) => {
                    collect(c.rhs, below(curAt, "branches", j, 0, "rhs"));
                    collect(v, below(curAt, "branches", j, 1));
                  });
                  if (expr.otherwise !== null) collect(expr.otherwise, below(curAt, "otherwise"));
                } else {
                  expr.branches.forEach(([c, v], j) => {
                    collect(c, below(curAt, "branches", j, 0));
                    collect(v, below(curAt, "branches", j, 1));
                  });
                  if (expr.otherwise !== null) collect(expr.otherwise, below(curAt, "otherwise"));
                }
                break;
              case "at":
                collect(expr.base, below(curAt, "base"));
                collect(expr.key, below(curAt, "key"));
                break;
              case "dictGet":
                expr.keys.forEach((k, j) => collect(k, below(curAt, "keys", j)));
                if (expr.default) collect(expr.default, below(curAt, "default"));
                break;
              case "lambda":
                collect(expr.body, below(curAt, "body"));
                break;
              case "builtin": case "call": case "geo":
                if (expr.kind === "call") expr.params.forEach((p, j) => collect(p, below(curAt, "params", j)));
                expr.args.forEach((a, j) => collect(a, below(curAt, "args", j)));
                break;
              case "raw":
                expr.parts.forEach((p, j) => { if (typeof p !== "string") collect(p, below(curAt, "parts", j)); });
                break;
              default: break;
            }
          };
          keptMeasures.forEach(([, expr, i]) => collect(expr, below(at, "measures", i, 1)));
          if (slots.length) {
            const innerAgg = this.#naming(joined, s1, mark, at, (s) => {
              s.group = { at, keys: [] };
              s.cols = slots.map((one) => ({ ...this.#column(one.name, one.expr, one.at, at, s), measure: true as const }));
              delete s.dynamic;
              delete s.except;
            });
            const outer = this.#close(innerAgg, at);
            const colMap = new Map<Node, Column>();
            for (const [leaf, slotName] of leafSlot) colMap.set(leaf, this.#col(outer, slotName));
            const prevExtracted = this.#extracted;
            const prevAggPlanAt = this.#aggPlanAt;
            this.#extracted = colMap;
            this.#aggPlanAt = at;
            try {
              outer.cols = keptMeasures.map(([name, expr, i]) => this.#column(name, expr, below(at, "measures", i, 1), at, outer));
              return outer;
            } finally {
              this.#extracted = prevExtracted;
              this.#aggPlanAt = prevAggPlanAt;
            }
          }
        }
        return this.#naming(joined, s1, mark, at, (s) => {
          const keys = node.keys.map(([name, expr], i) => this.#column(name, expr, below(at, "keys", i, 1), at, s));
          if (node.dropNullKeys) for (const key of keys) if (key.rt.nullable) s.where.push({ at, sql: span(at, "(", this.#value(key, s), " IS NOT NULL)") });
          const measures = keptMeasures.map(([name, expr, i]): Column => {
            const made = this.#column(name, expr, below(at, "measures", i, 1), at, s);
            return expr.kind === "agg" || expr.kind === "aggCall" ? { ...made, measure: true } : made;
          });
          const grouped = keys.map((key, i) => this.#keyed(key, s, below(at, "keys", i, 1)));
          const groupKeys = grouped.map((key) => this.#value(key, s));
          const outKeys = node.modifier !== undefined
            ? grouped.map((key, i): Column => {
                const kSql = groupKeys[i]!;
                const outRt = nullable(key.rt, true);
                if (key.rt.kind === "any") {
                  return {
                    name: key.name,
                    rt: outRt,
                    sql: span(key.named, "if(grouping(", kSql, ") = 1, NULL, toNullable(", kSql, "))"),
                    size: key.size + 1,
                    named: key.named,
                  };
                }
                const innerType = typeText(nullable(key.rt, false).text);
                const nullType = `Nullable(${innerType})`;
                const kVal: Frag = key.rt.kind === "bool" && key.uint8Bool ? ["toBool(", kSql, ")"] : kSql;
                return {
                  name: key.name,
                  rt: outRt,
                  sql: span(key.named, "if(grouping(", kSql, `) = 1, CAST(NULL AS ${nullType}), CAST(`, kVal, ` AS ${nullType}))`),
                  size: key.size + 1,
                  named: key.named,
                };
              })
            : grouped;
          s.group = { at, keys: groupKeys, ...(node.modifier !== undefined ? { modifier: node.modifier } : {}) };
          s.cols = [...outKeys, ...measures];
          delete s.dynamic;
          delete s.except;
        });
      }
      case "distinct":
        return this.#distinct(stage, at);
      case "sort": {
        if (node.keys.some((k) => holdsWindow(k.expr))) {
          if (stage.ordered && !stage.order && !stage.group && !stage.distinct) notYet("Compiling a window over rows a sort ordered stages before");
          const fits = !stage.distinct && !stage.group && !stage.limit && !stage.limitBy && !stage.order && !stage.windowed;
          const keyUses = uses(node.keys.map((k) => k.expr), 1);
          stage = fits ? this.#join(stage, at, true, keyUses, () => true, keyUses, true) : this.#closeForWindow(stage, at);
          const shown = stage.cols.length;
          const addedCols: Column[] = [];
          const keyMap: (number | null)[] = [];
          node.keys.forEach((key, i) => {
            if (holdsWindow(key.expr)) {
              const built = this.expr(key.expr, below(at, "keys", i, "expr"), stage!);
              keyMap.push(shown + addedCols.length);
              addedCols.push({ name: `${RESERVED}w${addedCols.length}`, rt: built.rt, sql: built.sql, size: 1, named: at, windowed: true, ...(built.uint8Bool ? { uint8Bool: true as const } : {}) });
            } else {
              keyMap.push(null);
            }
          });
          stage.cols = [...stage.cols, ...addedCols];
          stage.windowed = true;
          const outer = this.#close(stage, at);
          const hiddenCols = outer.cols.slice(shown);
          outer.cols = outer.cols.slice(0, shown);
          const parts = node.keys.map((key, i) => {
            const slot = keyMap[i];
            if (slot !== null && slot !== undefined) {
              const hc = hiddenCols[slot - shown]!;
              return { sql: new Ref(outer.alias, hc.input!), rt: hc.rt, suffix: sortSuffix(key) };
            }
            return { ...this.expr(key.expr, below(at, "keys", i, "expr"), outer), suffix: sortSuffix(key) };
          });
          outer.order = { at, keys: parts.map((part) => [part.sql, part.suffix]), parts };
          return outer;
        }
        stage = this.#join(stage, at, !stage.limit && !stage.limitBy && !stage.windowed && (!stage.distinct || stage.cols.every((c) => SCALAR.test(c.rt.kind))), uses(node.keys.map((key) => key.expr), 1), () => true);
        const s = stage;
        const parts = node.keys.map((key, i) => ({ ...this.expr(key.expr, below(at, "keys", i, "expr"), s), suffix: sortSuffix(key) }));
        stage.order = { at, keys: parts.map((part) => [part.sql, part.suffix]), parts };
        return stage;
      }
      case "explode": {
        const srcCol0 = this.#col(stage, node.column);
        const fits = !stage.where.length && !stage.group && !stage.distinct && !stage.limit && !stage.limitBy && !stage.order && !stage.windowed && !stage.sealed && !stage.arrayJoin && srcCol0.sql === undefined;
        stage = this.#join(stage, at, fits);
        const srcCol = this.#col(stage, node.column);
        const arrRef = this.#value(srcCol, stage);
        const elemAlias = `${RESERVED}e0`;
        const item = srcCol.rt.item ?? UNKNOWN;
        let outRt: RType;
        if (node.outer && item.kind !== "any" && SCALAR.test(item.kind)) {
          const innerType = nullable(item, false).text;
          outRt = nullable(item, true);
          const expr: Frag = item.nullable
            ? ["if(empty(", arrRef, `), [CAST(NULL AS Nullable(${innerType}))], `, arrRef, ")"]
            : ["if(empty(", arrRef, `), [CAST(NULL AS Nullable(${innerType}))], arrayMap(${X} -> CAST(${X} AS Nullable(${innerType})), `, arrRef, "))"];
          stage.arrayJoin = { at, left: false, items: [{ expr, alias: elemAlias }] };
        } else {
          outRt = item;
          stage.arrayJoin = { at, left: node.outer, items: [{ expr: arrRef, alias: elemAlias }] };
        }
        const elemCol: Column = { name: node.as, rt: outRt, sql: elemAlias, size: 1, named: at };
        stage.cols = node.as === node.column
          ? stage.cols.map((c) => (c.name === node.column ? elemCol : c))
          : [...stage.cols, elemCol];
        return stage;
      }
      case "unpivot": {
        const srcCols0 = node.columns.map((name) => this.#col(stage!, name));
        const fits = !stage.where.length && !stage.group && !stage.distinct && !stage.limit && !stage.limitBy && !stage.order && !stage.windowed && !stage.sealed && !stage.arrayJoin && srcCols0.every((c) => c.sql === undefined);
        stage = this.#join(stage, at, fits);
        const s = stage;
        const srcCols = node.columns.map((name) => this.#col(s, name));
        let valRt = srcCols[0]!.rt;
        for (let i = 1; i < srcCols.length; i++) {
          const merged = unionColType(valRt, srcCols[i]!.rt);
          if (typeof merged === "string") return defect(`unpivot incompatible types: ${merged}`);
          valRt = merged;
        }
        const namesParam = this.#litParam("Array(String)", [...node.columns] as unknown as Canonical);
        const castVals: Frag[] = srcCols.map((c): Frag => {
          const ref = this.#value(c, s);
          if (valRt.kind === "any") return c.rt.kind === "bool" && c.uint8Bool ? ["toBool(", ref, ")"] : ref;
          if (c.rt.text === valRt.text && c.rt.nullable === valRt.nullable) {
            const base = c.rt.kind === "bool" && c.uint8Bool ? ["toBool(", ref, ")"] : ref;
            return hasFloat(valRt) ? ["materialize(", base, ")"] : base;
          }
          return this.#castFullKey(ref, c.rt, valRt, c.uint8Bool);
        });
        const nameAlias = `${RESERVED}u0`;
        const valAlias = `${RESERVED}u1`;
        const valsArr: Frag = ["[", ...joined(castVals, ", "), "]"];
        s.arrayJoin = {
          at,
          left: false,
          items: [
            { expr: namesParam, alias: nameAlias },
            { expr: valsArr, alias: valAlias },
          ],
        };
        const unpivoted = new Set(node.columns);
        const preserved = s.cols.filter((c) => !unpivoted.has(c.name));
        const nameCol: Column = { name: node.nameAs, rt: t.String.rt, sql: nameAlias, size: 1, named: at };
        const valCol: Column = { name: node.valueAs, rt: valRt, sql: valAlias, size: 1, named: at };
        s.cols = [...preserved, nameCol, valCol];
        if (s.dynamic) s.except = new Set([...(s.except ?? []), ...node.columns]);
        return s;
      }
      case "limit": {
        stage = this.#join(stage, at, !stage.limit, undefined, undefined, undefined, true);
        stage.limit = { at, n: node.n, offset: node.offset };
        return stage;
      }
      case "limitBy": {
        const used = new Map<string, number>();
        for (const name of node.by) {
          const c = this.#col(stage, name);
          uses([{ kind: "col", name }], c.rt.kind === "float" && !c.keyed ? 3 : 1, used);
        }
        stage = this.#join(stage, at, !stage.limit && !stage.limitBy && !stage.windowed, used, () => true, used, true);
        const by = node.by.map((name) => {
          const c = this.#col(stage!, name);
          const val = this.#value(c, stage!);
          return c.rt.kind === "float" && !c.keyed ? identity(val, c.rt) : val;
        });
        stage.limitBy = { at, n: node.n, offset: node.offset, by };
        return stage;
      }
      // A declaration of roles says what the columns mean, and a law that is proved or assumed what is true of the rows: neither
      // writes anything (spec §8.1, §8.3). A law that a query checks is refused before the printer.
      case "annotate":
      case "expect":
        return stage;
      case "join":
        return this.#joined(node, at, stage);
      case "asofJoin":
        return this.#asofJoin(node, at, stage);
      case "union":
        return this.#union(node, at, stage);
      case "latestBy":
        return this.#latestBy(stage, node, at);
      default:
        return defect((node as { kind: string }).kind);
    }
  }

  /** Exact Int128 nanoseconds since the Unix epoch from a non-nullable Date, Date32, DateTime, or DateTime64 expression. */
  #timelineNs(sql: Frag, rt: RType): Frag {
    if (rt.kind === "date") {
      return ["toInt128(toInt32(", rt.text === "Date32" ? sql : ["toDate32(", sql, ")"], ")) * 86400000000000"];
    }
    return this.#instantNs(sql, rt);
  }

  /**
   * Extract literal time bounds on `lTime` from transparent filters on `leftNode`, widen by `tolerance` (when present),
   * and push range-safe parameterized bounds onto `right` so ClickHouse can prune the right scan (S20, decision 0089, #395).
   * Even when `tolerance` is omitted, backward joins push left upper bounds (`r.time <= hi`) and forward joins push left
   * lower bounds (`r.time >= lo`).
   */
  #pushAsofBounds(
    right: Stage,
    leftNode: PlanNode,
    lTime: string,
    rTimeName: string,
    direction: "backward" | "forward",
    tolNs: bigint | null,
    at: At,
  ): Stage {
    const rTimeCol = this.#col(right, rTimeName);
    const rRt = rTimeCol.rt;
    const isDate = rRt.kind === "date";
    const litNs = (node: Node): bigint | undefined => {
      if (node.kind !== "lit" || node.value === null) return undefined;
      const v = String(node.value);
      if (!/^-?\d+$/.test(v)) return undefined;
      if (node.type === "Date" || node.type === "Date32") return BigInt(v) * DAY_NS;
      if (node.type.startsWith("DateTime64")) {
        const m = /^DateTime64\((\d+)/.exec(node.type);
        return m ? BigInt(v) * 10n ** BigInt(9 - Number(m[1])) : undefined;
      }
      if (node.type.startsWith("DateTime")) return BigInt(v) * 1_000_000_000n;
      return undefined;
    };
    let loNs: bigint | undefined;
    let hiNs: bigint | undefined;
    let colName = lTime;
    const visitPred = (p: Node): void => {
      if (p.kind !== "bin") return;
      if (p.op === "AND") { visitPred(p.lhs); visitPred(p.rhs); return; }
      const isCol = (n: Node): boolean => n.kind === "col" && !n.side && n.name === colName;
      let op = p.op;
      let val: bigint | undefined;
      if (isCol(p.lhs)) val = litNs(p.rhs);
      else if (isCol(p.rhs)) {
        val = litNs(p.lhs);
        op = op === "LT" ? "GT" : op === "LTE" ? "GTE" : op === "GT" ? "LT" : op === "GTE" ? "LTE" : op;
      }
      if (val === undefined) return;
      if (op === "GTE" || op === "GT" || op === "EQ") loNs = loNs === undefined || val > loNs ? val : loNs;
      if (op === "LTE" || op === "LT" || op === "EQ") hiNs = hiNs === undefined || val < hiNs ? val : hiNs;
    };
    for (let cur: PlanNode | undefined = leftNode; cur; ) {
      if (cur.kind === "filter") {
        for (const p of cur.predicates) visitPred(p);
        cur = cur.source;
      } else if (cur.kind === "annotate" || cur.kind === "expect" || cur.kind === "sort" || cur.kind === "distinct" || cur.kind === "drop") {
        cur = cur.source;
      } else if (cur.kind === "rename") {
        const pair = cur.pairs.find(([, to]) => to === colName);
        if (pair) colName = pair[0];
        cur = cur.source;
      } else if (cur.kind === "project") {
        const assigned = cur.exprs.find(([name]) => name === colName);
        if (assigned) {
          if (assigned[1].kind === "col" && !assigned[1].side) colName = assigned[1].name;
          else break;
        } else if (cur.mode === "select") {
          break;
        }
        cur = cur.source;
      } else break;
    }
    const rLoNs = direction === "backward" ? (tolNs !== null && loNs !== undefined ? loNs - tolNs : undefined) : loNs;
    const rHiNs = direction === "forward" ? (tolNs !== null && hiNs !== undefined ? hiNs + tolNs : undefined) : hiNs;
    if (rLoNs === undefined && rHiNs === undefined) return right;

    const prec = rRt.precision ?? 0;
    const tickNs = isDate ? DAY_NS : 10n ** BigInt(9 - prec);
    const floorDiv = (a: bigint, b: bigint): bigint => {
      const q = a / b;
      return a % b !== 0n && a < 0n ? q - 1n : q;
    };
    const ceilDiv = (a: bigint, b: bigint): bigint => {
      const q = a / b;
      return a % b !== 0n && a > 0n ? q + 1n : q;
    };
    const unit = 10n ** BigInt(prec);
    const [minTick, maxTick]: readonly [bigint, bigint] = isDate
      ? rRt.text === "Date32" ? [-25_567n, 120_529n] : [0n, 65_535n]
      : rRt.text.startsWith("DateTime64")
        ? [-2_208_988_800n * unit, prec === 9 ? 9_223_372_036_854_775_807n : 10_413_791_999n * unit]
        : [0n, 4_294_967_295n];
    const baseType = slotType(nullable(rRt, false).text);
    const preds: Frag[] = [];
    const target = right.sealed || right.sides || right.group || right.distinct || right.limit || right.limitBy || right.windowed ? this.#close(right, at) : right;
    const rRef = this.#value(this.#col(target, rTimeName), target);
    if (rLoNs !== undefined) {
      const t = floorDiv(rLoNs, tickNs);
      if (t >= minTick && t <= maxTick) preds.push(["(", rRef, " >= ", this.#litParam(baseType, t.toString()), ")"]);
    }
    if (rHiNs !== undefined) {
      const t = ceilDiv(rHiNs, tickNs);
      if (t >= minTick && t <= maxTick) preds.push(["(", rRef, " <= ", this.#litParam(baseType, t.toString()), ")"]);
    }
    for (const p of preds) target.where.push({ at, sql: span(at, p) });
    return target;
  }

  /**
   * `asofJoin(right, { on, time, how, direction, allowExact, tolerance, tieBreak, validateMatch, suffix })` (S20, S10, S8, decision 0089, #395):
   * - Native ClickHouse `ASOF LEFT/INNER JOIN` fast path when right `(on, rTime)` is unique (`tieBreak === "unique"`), `validateMatch` is
   *   omitted, and all `on`/time keys are non-nullable non-float without lossy casts (using a constant dummy equi-key when `on` is empty).
   * - Otherwise lowers via right-side S10 dedup + `UNION ALL` over `Array(Tuple(...))` payloads + `argMaxIf`/`argMinIf` window, making it 100%
   *   independent of `join_algorithm`, `join_use_nulls`, `aggregate_functions_null_for_empty`, and `enable_nullable_tuple_type`.
   */
  #asofJoin(node: Extract<PlanNode, { kind: "asofJoin" }>, at: At, left: Stage): Stage {
    let right = this.#stage(node.right, this.#down(node, at, "right", node.right));
    if (this.#pushBounds) {
      right = this.#pushAsofBounds(right, node.left, node.time[0], node.time[1], node.direction, node.tolerance !== null ? BigInt(node.tolerance.ns) : null, at);
    }

    const forms = node.on.map((key) => {
      const [mine, theirs] = [this.#col(left, key).rt, this.#col(right, key).rt];
      const made = joinKeys(mine, theirs);
      return typeof made === "string" ? defect(`the keys ${mine.text} and ${theirs.text}`) : made;
    });

    const needsClose = (s: Stage): boolean =>
      Boolean(s.sealed || s.sides || s.group || s.distinct || s.order || s.limit || s.limitBy || s.windowed || s.cols.some((c) => c.sql !== undefined));
    const lIn = needsClose(left) ? this.#close(left, at) : left;
    const rIn = needsClose(right) ? this.#close(right, at) : right;

    const recSpec = node.recordedAt;
    if (recSpec && "cutoff" in recSpec) {
      const rSidedPre: Stage = { ...rIn, sides: { left: new Map(), right: new Map(rIn.cols.map((c) => [c.name, c])) } };
      const keptRhs = this.#kept(recSpec.cutoff, below(below(at, "recordedAt"), "cutoff"));
      if (keptRhs) {
        const cutoffPred: Node = {
          kind: "bin",
          op: recSpec.allowExact ? "LTE" : "LT",
          lhs: { kind: "col", name: recSpec.right, side: "right" },
          rhs: keptRhs[0],
        };
        this.#moved.set(cutoffPred, { lhs: at, rhs: keptRhs[1] });
        rIn.where.push({ at, sql: span(at, "(", this.#restrict([cutoffPred, at], rSidedPre), ")") });
      }
    }

    const onSet = new Set(node.on);
    const leftSchema = this.#live ? new Set((this.bound.seen.frames.get(node.left) ?? []).map((c) => c.name)) : new Set(lIn.cols.map((c) => c.name));
    const lTimeCol = this.#col(lIn, node.time[0]);
    const rTimeCol = this.#col(rIn, node.time[1]);

    const rightProof = this.bound.seen.proofs.get(node.right);
    const rightFacts = this.bound.seen.facts.get(node.right);
    const rightProvedUnique = Boolean(
      rightProof?.unique.some(
        (u) =>
          u.verdict === "proved" &&
          u.keys.every((k) => onSet.has(k) || k === node.time[1] || rightFacts?.pinned.has(k)),
      ),
    );
    const canNativeAsof =
      !(recSpec && "left" in recSpec) &&
      (node.tieBreak === "unique" || rightProvedUnique) &&
      node.validate === null &&
      !lTimeCol.rt.nullable &&
      !rTimeCol.rt.nullable &&
      node.on.every((key, i) => {
        const lc = this.#col(lIn, key);
        const rc = this.#col(rIn, key);
        return !lc.rt.nullable && !rc.rt.nullable && lc.rt.kind !== "float" && rc.rt.kind !== "float" && !meetsNothing(forms[i]![0]) && !meetsNothing(forms[i]![1]);
      });

    if (canNativeAsof) {
      const lx: ((s: Stage) => Frag)[] = [];
      const rx: ((s: Stage) => Frag)[] = [];
      const add = (list: ((s: Stage) => Frag)[], make: (s: Stage) => Frag): number => list.push(make) - 1;
      const keyPlan = node.on.length === 0
        ? [{ l: add(lx, () => "toUInt8(1)"), r: add(rx, () => "toUInt8(1)") }]
        : node.on.map((key, i) => ({
            key,
            l: forms[i]![0].as === "it" ? undefined : add(lx, (s) => keyed(forms[i]![0], this.#value(this.#col(s, key), s))),
            r: forms[i]![1].as === "it" ? undefined : add(rx, (s) => keyed(forms[i]![1], this.#value(this.#col(s, key), s))),
          }));
      const lTimeIdx = add(lx, (s) => this.#timelineNs(this.#value(this.#col(s, node.time[0]), s), lTimeCol.rt));
      const rTimeIdx = add(rx, (s) => this.#timelineNs(this.#value(this.#col(s, node.time[1]), s), rTimeCol.rt));

      const a = this.#side(lIn, "l", false, at, lx);
      const b = this.#side(rIn, "r", node.how === "left", at, rx);
      const lT = a.extra[lTimeIdx]!;
      const rT = b.extra[rTimeIdx]!;
      const cmpOp = node.direction === "backward" ? (node.allowExact ? ">=" : ">") : node.allowExact ? "<=" : "<";
      const ons: Frag[] = [
        ...keyPlan.map((p): Frag => {
          const ak = p.l !== undefined ? a.extra[p.l]! : a.cols.get((p as { key: string }).key)!.sql!;
          const bk = p.r !== undefined ? b.extra[p.r]! : b.cols.get((p as { key: string }).key)!.sql!;
          return ["(", ak, " = ", bk, ")"];
        }),
        ["(", lT, ` ${cmpOp} `, rT, ")"],
      ];

      let matched: Frag = node.how === "left" ? ["ifNull(", b.seen!, " = 1, 0)"] : "";
      const where: Clause[] = [];
      if (node.tolerance !== null) {
        const tolSlot = this.#litParam("Int128", node.tolerance.ns);
        const rTVal: Frag = node.how === "left" ? ["ifNull(", rT, ", toInt128(0))"] : rT;
        const diff: Frag = node.direction === "backward" ? ["(", lT, " - ", rTVal, ")"] : ["(", rTVal, " - ", lT, ")"];
        if (node.how === "left") matched = [matched, " AND (", diff, " <= ", tolSlot, ")"];
        else where.push({ at, sql: span(at, "(", diff, " <= ", tolSlot, ")") });
      }

      const cols: Column[] = [...a.cols.values()];
      for (const c of b.cols.values()) {
        if (onSet.has(c.name) || c.name === SEEN) continue;
        const name = leftSchema.has(c.name) ? c.name + node.rightSuffix : c.name;
        const val: Frag = c.rt.kind === "bool" && c.uint8Bool ? ["toBool(", c.sql!, ")"] : c.sql!;
        if (node.how === "inner") {
          cols.push({ name, rt: c.rt, sql: span(at, val), size: 1, named: at });
        } else {
          cols.push({ name, rt: isNonScalarOuter(c.rt) ? c.rt : nullable(c.rt), sql: span(at, outerExpr(matched, val, c.rt, false, true)), size: 2, named: at });
        }
      }
      return this.#mkJoinStage(node.how === "inner" ? "ASOF INNER JOIN" : "ASOF LEFT JOIN", a, b, ons, cols, where, at);
    }

    const packVal = (c: Column, s: Stage): Frag => {
      const v = this.#value(c, s);
      if (hasFloat(c.rt)) return ["materialize(", v, ")"];
      if (c.rt.kind === "bool" && c.uint8Bool) return ["toBool(", v, ")"];
      return v;
    };
    const lOutCols = lIn.cols;
    const rOutCols = rIn.cols.filter((c) => !onSet.has(c.name));
    const rOutNames = rOutCols.map((c) => (leftSchema.has(c.name) ? c.name + node.rightSuffix : c.name));
    const mrName = `${RESERVED}mr`;

    const finishAsof = (sourceSql: Frag, inputs: Set<string>, outAlias: string, baseMatch: Frag, requireMatchWhere: boolean): Stage => {
      const oRef = (col: string): Ref => new Ref(outAlias, col);
      let matched: Frag = baseMatch;
      if (node.tolerance !== null) {
        const tolSlot = this.#litParam("Int128", node.tolerance.ns);
        const rMatchT: Frag = ["ifNull(tupleElement(", oRef(mrName), "[1], 1), toInt128(0))"];
        const diff: Frag = node.direction === "backward" ? ["(", oRef(`${RESERVED}t`), " - ", rMatchT, ")"] : ["(", rMatchT, " - ", oRef(`${RESERVED}t`), ")"];
        matched = ["(", baseMatch, ") AND (", diff, " <= ", tolSlot, ")"];
      }

      const rOffset = 2 + (node.validate ? 1 : 0);
      const outCols: Column[] = lOutCols.map((c, i): Column => ({
        name: c.name,
        rt: c.rt,
        sql: span(at, "tupleElement(", oRef(`${RESERVED}lv`), `[1], ${i + 1})`),
        size: 1,
        named: at,
      }));
      rOutCols.forEach((c, i) => {
        const elem: Frag = ["tupleElement(", oRef(mrName), `[1], ${rOffset + i})`];
        const name = rOutNames[i]!;
        if (node.how === "inner") {
          const val: Frag = !c.rt.nullable && !/^(array|map|opaque)$/.test(c.rt.kind) ? ["assumeNotNull(", elem, ")"] : elem;
          outCols.push({ name, rt: c.rt, sql: span(at, val), size: 1, named: at });
        } else {
          outCols.push({ name, rt: isNonScalarOuter(c.rt) ? c.rt : nullable(c.rt), sql: span(at, outerExpr(matched, elem, c.rt, false, true)), size: 2, named: at });
        }
      });
      if (node.validate) {
        const statusType = "Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)";
        const rValidElem: Frag = ["ifNull(tupleElement(", oRef(mrName), "[1], 2), toUInt8(0))"];
        const validSlot = this.#litParam(statusType, "valid");
        const invalidSlot = this.#litParam(statusType, "invalid");
        const statusSql: Frag = node.how === "inner"
          ? ["if(", rValidElem, " = 1, ", validSlot, ", ", invalidSlot, ")"]
          : ["if(", matched, ", if(", rValidElem, " = 1, ", validSlot, ", ", invalidSlot, "), ", this.#litParam(statusType, "unmatched"), ")"];
        outCols.push({ name: node.validate.statusAs, rt: t.Enum("valid", "invalid", "unmatched").rt, sql: span(at, statusSql), size: 2, named: at });
      }

      const where: Clause[] = requireMatchWhere
        ? [{ at, sql: span(at, "(", oRef(`${RESERVED}s`), " = 1)", ...(node.how === "inner" ? [" AND (", matched, ")"] : [])) }]
        : node.how === "inner"
          ? [{ at, sql: span(at, "(", matched, ")") }]
          : [];

      return {
        alias: outAlias,
        source: span(at, "(", sourceSql, ")"),
        last: at,
        inputs,
        cols: outCols,
        where,
        group: null,
        having: [],
        distinct: null,
        order: null,
        limitBy: null,
        limit: null,
        verbs: 1,
      };
    };

    if (recSpec && "left" in recSpec) {
      const lRecCol = this.#col(lIn, recSpec.left);
      const rRecCol = this.#col(rIn, recSpec.right);

      const rTimeSqlPre = this.#value(rTimeCol, rIn);
      if (rTimeCol.rt.nullable) rIn.where.push({ at, sql: span(at, "(", rTimeSqlPre, " IS NOT NULL)") });
      const rRecSqlPre = this.#value(rRecCol, rIn);
      if (rRecCol.rt.nullable) rIn.where.push({ at, sql: span(at, "(", rRecSqlPre, " IS NOT NULL)") });
      node.on.forEach((key, i) => {
        const rc = this.#col(rIn, key);
        const rkRaw = this.#value(rc, rIn);
        const rk = forms[i]![1].as === "it" ? rkRaw : keyed(forms[i]![1], rkRaw);
        if (rc.rt.nullable || meetsNothing(forms[i]![1])) {
          rIn.where.push({ at, sql: span(at, "(", rk, " IS NOT NULL)") });
        }
      });

      const lx: ((s: Stage) => Frag)[] = [];
      const rx: ((s: Stage) => Frag)[] = [];
      const add = (list: ((s: Stage) => Frag)[], make: (s: Stage) => Frag): number => list.push(make) - 1;
      const keyPlan = node.on.length === 0
        ? [{ l: add(lx, () => "toUInt8(1)"), r: add(rx, () => "toUInt8(1)") }]
        : node.on.map((key, i) => ({
            key,
            l: forms[i]![0].as === "it" ? undefined : add(lx, (s) => keyed(forms[i]![0], this.#value(this.#col(s, key), s))),
            r: forms[i]![1].as === "it" ? undefined : add(rx, (s) => keyed(forms[i]![1], this.#value(this.#col(s, key), s))),
          }));

      const lidIdx = add(lx, () => "row_number() OVER ()");
      const lTimeIdx = add(lx, (s) => {
        const lt = this.#value(this.#col(s, node.time[0]), s);
        return lTimeCol.rt.nullable
          ? ["if(isNull(", lt, "), toInt128(0), ", this.#timelineNs(["assumeNotNull(", lt, ")"], lTimeCol.rt), ")"]
          : this.#timelineNs(lt, lTimeCol.rt);
      });
      const lRecIdx = add(lx, (s) => {
        const lr = this.#value(this.#col(s, recSpec.left), s);
        return lRecCol.rt.nullable
          ? ["if(isNull(", lr, "), toInt128(0), ", this.#timelineNs(["assumeNotNull(", lr, ")"], lRecCol.rt), ")"]
          : this.#timelineNs(lr, lRecCol.rt);
      });
      const lOkIdx = add(lx, (s) => {
        const tests: Frag[] = [
          ...(lTimeCol.rt.nullable ? [["isNotNull(", this.#value(this.#col(s, node.time[0]), s), ")"] as Frag] : []),
          ...(lRecCol.rt.nullable ? [["isNotNull(", this.#value(this.#col(s, recSpec.left), s), ")"] as Frag] : []),
          ...node.on.flatMap((key, i): Frag[] => {
            const lc = this.#col(s, key);
            if (!lc.rt.nullable && !meetsNothing(forms[i]![0])) return [];
            const raw = this.#value(lc, s);
            const k = forms[i]![0].as === "it" ? raw : keyed(forms[i]![0], raw);
            return [["isNotNull(", k, ")"] as Frag];
          }),
        ];
        return tests.length ? ["toUInt8(", ...joined(tests, " AND "), ")"] : "toUInt8(1)";
      });
      const lTupleIdx = add(lx, (s) => ["[tuple(", ...joined(s.cols.map((c) => packVal(c, s)), ", "), ")]"]);

      const rTimeExprOf = (s: Stage): Frag => {
        const rtSql = this.#value(this.#col(s, node.time[1]), s);
        return this.#timelineNs(rTimeCol.rt.nullable ? ["assumeNotNull(", rtSql, ")"] : rtSql, rTimeCol.rt);
      };
      const rTimeIdx = add(rx, rTimeExprOf);
      const rRecIdx = add(rx, (s) => {
        const rrSql = this.#value(this.#col(s, recSpec.right), s);
        return this.#timelineNs(rRecCol.rt.nullable ? ["assumeNotNull(", rrSql, ")"] : rrSql, rRecCol.rt);
      });
      const keptValidRec = node.validate ? this.#kept(node.validate.valid, below(at, "validate", "valid")) : null;
      const rValIdx = add(rx, (s) => {
        const sSided: Stage = { ...s, sides: { left: new Map(), right: new Map(s.cols.map((c) => [c.name, c])) } };
        const rValidSql = node.validate
          ? keptValidRec ? ["toUInt8(ifNull(", this.#restrict(keptValidRec, sSided), ", 0))"] : "toUInt8(1)"
          : undefined;
        const elems: Frag[] = [
          rTimeExprOf(s),
          ...(rValidSql ? [rValidSql] : []),
          ...rOutCols.map((c) => packVal(this.#col(s, c.name), s)),
        ];
        return ["[tuple(", ...joined(elems, ", "), ")]"];
      });
      let winFn = node.direction === "backward" ? "argMaxIf" : "argMinIf";
      let rOrdIdx = rTimeIdx;
      if (node.tieBreak !== "unique") {
        const reversed = node.tieBreak[0]!.dir === "desc";
        winFn = reversed ? "argMinIf" : "argMaxIf";
        const flipPrimary = (node.direction === "backward" && reversed) || (node.direction === "forward" && !reversed);
        const fallback = this.bound.fallbackTieBreak?.has(node) === true;
        rOrdIdx = add(rx, (s) => {
          const sSided: Stage = { ...s, sides: { left: new Map(), right: new Map(s.cols.map((c) => [c.name, c])) } };
          const { parts: ordParts } = this.#orderParts(node.tieBreak as readonly SortKey[], below(at, "tieBreak"), sSided, "asofJoin");
          const tieParts: Frag[] = fallback
            ? s.cols.flatMap((c): Frag[] => {
                const ref = this.#value(c, s);
                if (!reversed) {
                  return [
                    ...(c.rt.nullable ? [["isNotNull(", ref, ")"] as Frag] : []),
                    ...(c.rt.kind === "float" ? [(c.rt.nullable ? ["ifNull(NOT isNaN(", ref, "), 0)"] : ["NOT isNaN(", ref, ")"]) as Frag] : []),
                    ref,
                  ];
                }
                return [
                  ...(c.rt.nullable ? [["isNull(", ref, ")"] as Frag] : []),
                  ...(c.rt.kind === "float" ? [(c.rt.nullable ? ["ifNull(isNaN(", ref, "), 0)"] : ["isNaN(", ref, ")"]) as Frag] : []),
                  ref,
                ];
              })
            : [];
          const baseTime = rTimeExprOf(s);
          const primary: Frag = flipPrimary ? ["negate(", baseTime, ")"] : baseTime;
          return ["tuple(", ...joined([primary, ...ordParts, ...tieParts], ", "), ")"];
        });
      }

      const a = this.#side(lIn, "l", false, at, lx);
      const b = this.#side(rIn, "r", true, at, rx);
      const ons: Frag[] = keyPlan.map((p): Frag => {
        const ak = p.l !== undefined ? a.extra[p.l]! : a.cols.get((p as { key: string }).key)!.sql!;
        const bk = p.r !== undefined ? b.extra[p.r]! : b.cols.get((p as { key: string }).key)!.sql!;
        return ["(", ak, " = ", bk, ")"];
      });

      const cmpOp = node.direction === "backward" ? (node.allowExact ? ">=" : ">") : node.allowExact ? "<=" : "<";
      const recOp = recSpec.allowExact ? "<=" : "<";
      const elig: Frag = [
        "toUInt8(ifNull((", b.seen!, " = 1) AND (", a.extra[lOkIdx]!, " = 1) AND (",
        a.extra[lTimeIdx]!, ` ${cmpOp} `, b.extra[rTimeIdx]!, ") AND (",
        b.extra[rRecIdx]!, ` ${recOp} `, a.extra[lRecIdx]!, "), 0))",
      ];
      const gNames = [`${RESERVED}t`, `${RESERVED}lv`, mrName];
      const gCols: Column[] = [
        { name: gNames[0]!, rt: UNKNOWN, sql: span(at, "any(", a.extra[lTimeIdx]!, ")"), size: 1, named: at, measure: true },
        { name: gNames[1]!, rt: UNKNOWN, sql: span(at, "any(", a.extra[lTupleIdx]!, ")"), size: 1, named: at, measure: true },
        { name: gNames[2]!, rt: UNKNOWN, sql: span(at, winFn, "(", b.extra[rValIdx]!, ", ", b.extra[rOrdIdx]!, ", ", elig, ")"), size: 1, named: at, measure: true },
      ];
      const gStage = this.#mkJoinStage(node.how === "inner" ? "ALL INNER JOIN" : "ALL LEFT JOIN", a, b, ons, gCols, [], at);
      gStage.group = { at, keys: [a.extra[lidIdx]!] };
      const gSql = this.#print(gStage, true, (i) => gNames[i]!);
      const outAlias = `${RESERVED}${this.#stages++}`;
      const baseMatch: Frag = ["notEmpty(", new Ref(outAlias, mrName), ")"];
      return finishAsof(gSql, new Set(gNames), outAlias, baseMatch, false);
    }

    // ---- left branch ----
    const lTimeSql = this.#value(lTimeCol, lIn);
    const lTimeNs: Frag = lTimeCol.rt.nullable
      ? ["if(isNull(", lTimeSql, "), toInt128(0), ", this.#timelineNs(["assumeNotNull(", lTimeSql, ")"], lTimeCol.rt), ")"]
      : this.#timelineNs(lTimeSql, lTimeCol.rt);
    const lKeys: Frag[] = node.on.map((key, i) => {
      const raw = this.#value(this.#col(lIn, key), lIn);
      return forms[i]![0].as === "it" ? raw : keyed(forms[i]![0], raw);
    });
    const lOkTests: Frag[] = [
      ...(lTimeCol.rt.nullable ? [["isNotNull(", lTimeSql, ")"] as Frag] : []),
      ...node.on.flatMap((key, i): Frag[] =>
        this.#col(lIn, key).rt.nullable || meetsNothing(forms[i]![0]) ? [["isNotNull(", lKeys[i]!, ")"] as Frag] : [],
      ),
    ];
    const lOkSql: Frag = lOkTests.length ? ["toUInt8(", ...joined(lOkTests, " AND "), ")"] : "toUInt8(1)";
    const lTupleSql: Frag = ["[tuple(", ...joined(lIn.cols.map((c) => packVal(c, lIn)), ", "), ")]"];

    // ---- right branch (filter NULL keys/time + validateMatch + S10 dedup) ----
    const rTimeSql = this.#value(rTimeCol, rIn);
    if (rTimeCol.rt.nullable) rIn.where.push({ at, sql: span(at, "(", rTimeSql, " IS NOT NULL)") });
    const rTimeNs: Frag = this.#timelineNs(rTimeCol.rt.nullable ? ["assumeNotNull(", rTimeSql, ")"] : rTimeSql, rTimeCol.rt);
    const rKeys: Frag[] = node.on.map((key, i) => {
      const raw = this.#value(this.#col(rIn, key), rIn);
      return forms[i]![1].as === "it" ? raw : keyed(forms[i]![1], raw);
    });
    node.on.forEach((key, i) => {
      if (this.#col(rIn, key).rt.nullable || meetsNothing(forms[i]![1])) {
        rIn.where.push({ at, sql: span(at, "(", rKeys[i]!, " IS NOT NULL)") });
      }
    });

    const rSided: Stage = { ...rIn, sides: { left: new Map(), right: new Map(rIn.cols.map((c) => [c.name, c])) } };
    let rValidSql: Frag | undefined;
    if (node.validate) {
      const keptValid = this.#kept(node.validate.valid, below(at, "validate", "valid"));
      rValidSql = keptValid ? ["toUInt8(ifNull(", this.#restrict(keptValid, rSided), ", 0))"] : "toUInt8(1)";
    }
    const rPayloadElems: Frag[] = [rTimeNs, ...(rValidSql ? [rValidSql] : []), ...rOutCols.map((c) => packVal(c, rIn))];
    const rValTuple: Frag = ["tuple(", ...joined(rPayloadElems, ", "), ")"];
    let rTupleSql: Frag;
    if (node.tieBreak === "unique") {
      rTupleSql = ["[", rValTuple, "]"];
    } else {
      const { parts: ordParts, reversed } = this.#orderParts(node.tieBreak, below(at, "tieBreak"), rSided, "asofJoin");
      const fallback = this.bound.fallbackTieBreak?.has(node) === true;
      const tieParts: Frag[] = fallback
        ? rIn.cols.flatMap((c): Frag[] => {
            const ref = this.#value(c, rIn);
            if (!reversed) {
              return [
                ...(c.rt.nullable ? [["isNotNull(", ref, ")"] as Frag] : []),
                ...(c.rt.kind === "float" ? [(c.rt.nullable ? ["ifNull(NOT isNaN(", ref, "), 0)"] : ["NOT isNaN(", ref, ")"]) as Frag] : []),
                ref,
              ];
            }
            return [
              ...(c.rt.nullable ? [["isNull(", ref, ")"] as Frag] : []),
              ...(c.rt.kind === "float" ? [(c.rt.nullable ? ["ifNull(isNaN(", ref, "), 0)"] : ["isNaN(", ref, ")"]) as Frag] : []),
              ref,
            ];
          })
        : [];
      const ordTuple: Frag = ["tuple(", ...joined([...ordParts, ...tieParts], ", "), ")"];
      rTupleSql = ["[", reversed ? "argMin(" : "argMax(", rValTuple, ", ", ordTuple, ")]"];
      rIn.group = { at, keys: [...rKeys, rTimeNs] };
    }

    const kNames = node.on.map((_, i) => `${RESERVED}k${i}`);
    const uNames = [`${RESERVED}s`, ...kNames, `${RESERVED}t`, `${RESERVED}ok`, `${RESERVED}lv`, `${RESERVED}rv`];
    const mkCol = (name: string, sql: Frag, measure?: true): Column => ({ name, rt: UNKNOWN, sql: span(at, sql), size: 1, named: at, ...(measure ? { measure } : {}) });
    const lBranchCols: Column[] = [
      mkCol(uNames[0]!, "toUInt8(1)"),
      ...lKeys.map((k, i) => mkCol(kNames[i]!, k)),
      mkCol(`${RESERVED}t`, lTimeNs),
      mkCol(`${RESERVED}ok`, lOkSql),
      mkCol(`${RESERVED}lv`, lTupleSql),
      mkCol(`${RESERVED}rv`, "[]"),
    ];
    const rBranchCols: Column[] = [
      mkCol(uNames[0]!, "toUInt8(0)"),
      ...rKeys.map((k, i) => mkCol(kNames[i]!, k)),
      mkCol(`${RESERVED}t`, rTimeNs),
      mkCol(`${RESERVED}ok`, "toUInt8(0)"),
      mkCol(`${RESERVED}lv`, "[]"),
      mkCol(`${RESERVED}rv`, rTupleSql, node.tieBreak !== "unique" ? true : undefined),
    ];

    const uAlias = `${RESERVED}${this.#stages++}`;
    const uSql: Frag = [
      "(",
      this.#print({ ...lIn, cols: lBranchCols }, true, (i) => uNames[i]!),
      ") UNION ALL (",
      this.#print({ ...rIn, cols: rBranchCols }, true, (i) => uNames[i]!),
      ")",
    ];

    const uRef = (col: string): Ref => new Ref(uAlias, col);
    const partClause: Frag[] = kNames.length ? ["PARTITION BY ", ...joined(kNames.map((k) => uRef(k)), ", "), " "] : [];
    const winFn = node.direction === "backward" ? "argMaxIf" : "argMinIf";
    const tDir = node.direction === "backward" ? "ASC" : "DESC";
    const sDir = node.allowExact ? "ASC" : "DESC";
    const wSql: Frag = span(
      at,
      "SELECT ",
      uRef(`${RESERVED}s`),
      ` AS \`${RESERVED}s\`, `,
      uRef(`${RESERVED}ok`),
      ` AS \`${RESERVED}ok\`, `,
      uRef(`${RESERVED}t`),
      ` AS \`${RESERVED}t\`, `,
      uRef(`${RESERVED}lv`),
      ` AS \`${RESERVED}lv\`, `,
      winFn,
      "(",
      uRef(`${RESERVED}rv`),
      ", ",
      uRef(`${RESERVED}t`),
      ", ",
      uRef(`${RESERVED}s`),
      " = 0) OVER (",
      ...partClause,
      "ORDER BY ",
      uRef(`${RESERVED}t`),
      ` ${tDir}, `,
      uRef(`${RESERVED}s`),
      ` ${sDir} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS \`${mrName}\` FROM (`,
      uSql,
      ") AS ",
      uAlias,
    );

    const outAlias = `${RESERVED}${this.#stages++}`;
    const oRef = (col: string): Ref => new Ref(outAlias, col);
    const baseMatch: Frag = ["(", oRef(`${RESERVED}ok`), " = 1) AND notEmpty(", oRef(mrName), ")"];
    return finishAsof(wSql, new Set([`${RESERVED}s`, `${RESERVED}ok`, `${RESERVED}t`, `${RESERVED}lv`, mrName]), outAlias, baseMatch, true);
  }

  /**
   * `union(...others)` (§5.2, decision 0088): `UNION ALL` in the first input's column order. Float-bearing outputs are wrapped
   * in `materialize(...)` so ClickHouse does not coalesce constant `-0` and `0` across branches (#181).
   */
  #union(node: Extract<PlanNode, { kind: "union" }>, at: At, first: Stage): Stage {
    const rest = node.inputs.slice(1).map((inp, j) => this.#stage(inp, this.#downUnion(node, at, j + 1, inp)));
    const live = this.#live?.get(node);
    if (node.byName) {
      const fullTarget = resolveUnionSchema([first, ...rest].map((s) => s.cols), node.allowMissing ?? true);
      const target = live && fullTarget.length > 1
        ? (() => {
            const kept = fullTarget.filter((c) => live.has(c.name));
            return kept.length ? kept : [fullTarget[0]!];
          })()
        : fullTarget;
      const tag = Number(first.alias.slice(RESERVED.length)) % 2 ? "v" : "u";
      const uNames = target.map((_, i) => `${RESERVED}${tag}${i}`);
      const floatTarget = target.some((c) => hasFloat(c.rt));
      const branchFrag = (raw: Stage): Frag => {
        const s = raw.sealed || raw.distinct || Boolean(raw.group?.modifier) || raw.cols.length !== target.length || (raw.group && raw.group.keys.length === 0 && floatTarget) || raw.cols.some((c, i) => c.name !== target[i]?.name || c.rt.text !== target[i]?.rt.text || c.rt.nullable !== target[i]?.rt.nullable)
          ? this.#close(raw, at)
          : raw;
        const byName = new Map(s.cols.map((c) => [c.name, c]));
        const aligned: Column[] = target.map((tCol) => {
          const c = byName.get(tCol.name);
          if (!c) {
            const fill: Frag = isNonScalarOuter(tCol.rt)
              ? outerDefault(tCol.rt)
              : tCol.rt.kind === "any" || !tCol.rt.text
                ? "NULL"
                : ["CAST(NULL AS ", typeText(`Nullable(${nullable(tCol.rt, false).text})`), ")"];
            return { name: tCol.name, rt: tCol.rt, sql: span(at, hasFloat(tCol.rt) ? ["materialize(", fill, ")"] : fill), size: 1, named: at };
          }
          const rawVal = this.#value(c, s);
          if (tCol.rt.kind === "any" || (c.rt.text === tCol.rt.text && c.rt.nullable === tCol.rt.nullable)) {
            if (hasFloat(tCol.rt)) return { ...c, input: undefined, sql: span(at, "materialize(", rawVal, ")") };
            if (c.rt.kind === "bool" && c.uint8Bool) return { ...c, input: undefined, sql: span(at, "toBool(", rawVal, ")"), uint8Bool: undefined };
            return c;
          }
          return { name: tCol.name, rt: tCol.rt, input: undefined, sql: span(at, this.#castFullKey(rawVal, c.rt, tCol.rt, c.uint8Bool)), size: 2, named: at };
        });
        return ["(", this.#print({ ...s, cols: aligned }, true, (i) => uNames[i]!), ")"];
      };
      const branches = [first, ...rest].map(branchFrag);
      const joined: Frag = branches.flatMap((b, i) => (i ? [" UNION ALL ", b] : [b]));
      const next = this.#open(["(", span(at, joined), ")"], target.map((c) => ({ name: c.name, rt: c.rt })), at, (_, i) => uNames[i]!);
      next.verbs = 1;
      return next;
    }
    const target = live && first.cols.length > 1
      ? (() => {
          const kept = first.cols.filter((c) => live.has(c.name));
          return kept.length ? kept : [first.cols[0]!];
        })()
      : first.cols;
    const tag = Number(first.alias.slice(RESERVED.length)) % 2 ? "v" : "u";
    const uNames = target.map((_, i) => `${RESERVED}${tag}${i}`);
    const floatTarget = target.some((c) => hasFloat(c.rt));
    const branchFrag = (raw: Stage): Frag => {
      const s = raw.sealed || Boolean(raw.group?.modifier) || raw.cols.length !== target.length || (raw.group && raw.group.keys.length === 0 && floatTarget)
        ? this.#close(raw, at)
        : raw;
      const aligned: Column[] = target.map((tCol) => {
        const c = this.#col(s, tCol.name);
        if (hasFloat(c.rt)) return { ...c, input: undefined, sql: span(at, "materialize(", this.#value(c, s), ")") };
        if (c.rt.kind === "bool" && c.uint8Bool) return { ...c, input: undefined, sql: span(at, "toBool(", this.#value(c, s), ")"), uint8Bool: undefined };
        return c;
      });
      return ["(", this.#print({ ...s, cols: aligned }, true, (i) => uNames[i]!), ")"];
    };
    const branches = [first, ...rest].map(branchFrag);
    const joined: Frag = branches.flatMap((b, i) => (i ? [" UNION ALL ", b] : [b]));
    const next = this.#open(["(", span(at, joined), ")"], target.map((c) => ({ name: c.name, rt: c.rt })), at, (_, i) => uNames[i]!);
    next.verbs = 1;
    return next;
  }

  /** `predicates`, the field `field` of the node at `at`, as a filter: in WHERE before a grouping and in HAVING after one. `only`: those it keeps. */
  #filter(stage: Stage, at: At, predicates: readonly Node[], field: string, node?: PlanNode, only: (predicate: Node) => boolean = () => true): Stage {
    const kept = predicates.map((predicate, i) => (only(predicate) ? this.#kept(predicate, node ? this.#down(node, at, i, predicate, field) : below(at, field, i)) : null)).filter((p): p is readonly [Node, At] => p !== null);
    if (!kept.length) return stage;
    if (kept.some(([predicate]) => holdsWindow(predicate))) {
      if (stage.ordered && !stage.order && !stage.group && !stage.distinct) notYet("Compiling a window over rows a sort ordered stages before");
      const fits = !stage.distinct && !stage.group && !stage.limit && !stage.limitBy && !stage.order && !stage.windowed;
      const predUses = uses(kept.map(([predicate]) => predicate), 1);
      stage = fits ? this.#join(stage, at, true, predUses, () => true, predUses, true) : this.#closeForWindow(stage, at);
      const shown = stage.cols.length;
      const addedCols: Column[] = [];
      const plain: (readonly [Node, At])[] = [];
      for (const pair of kept) {
        if (holdsWindow(pair[0])) {
          const predSql = this.#restrict(pair, stage);
          addedCols.push({
            name: `${RESERVED}w${addedCols.length}`,
            rt: BOOL,
            sql: ["toUInt8(ifNull(", predSql, ", 0))"],
            size: 1,
            named: at,
            windowed: true,
          });
        } else {
          plain.push(pair);
        }
      }
      stage.cols = [...stage.cols, ...addedCols];
      stage.windowed = true;
      const outer = stage.order ? this.#closeKeepingOrder(stage, at) : this.#close(stage, at);
      const hiddenCols = outer.cols.slice(shown);
      outer.cols = outer.cols.slice(0, shown);
      for (const hc of hiddenCols) outer.where.push({ at, sql: span(at, "(", new Ref(outer.alias, hc.input!), " = 1)") });
      for (const pair of plain) outer.where.push({ at, sql: this.#restrict(pair, outer) });
      return outer;
    }
    // After a window it restricts the window's output, so it is the WHERE of the next stage (S18).
    stage = this.#join(stage, at, !stage.distinct && !stage.limit && !stage.limitBy && !stage.windowed && !(stage.group && stage.group.keys.length === 0), uses(kept.map(([predicate]) => predicate), 1), () => true, undefined, true);
    for (const predicate of kept) (stage.group ? stage.having : stage.where).push({ at, sql: this.#restrict(predicate, stage) });
    return stage;
  }

  /** The columns of a stage but those `dropped`, each under the name `renamed` gives it, if any. */
  #move(stage: Stage, at: At, dropped: ReadonlySet<string>, renamed: ReadonlyMap<string, string>): Stage {
    const [before, mark] = [stage, { verbs: stage.verbs, last: stage.last }];
    const joined = this.#join(stage, at, !stage.distinct && !stage.limitBy && this.#aggregates(stage, stage.cols.some((c) => c.measure && !dropped.has(c.name))), undefined, undefined, undefined, true);
    return this.#naming(joined, before, mark, at, (s) => {
      s.cols = s.cols.filter((c) => !dropped.has(c.name)).map((c) => (renamed.has(c.name) ? { ...c, name: renamed.get(c.name)!, named: at } : c));
    }, true);
  }

  /** One row for each set of rows whose values are one value: every NaN is one, and -0 is 0 (S5). */
  #distinct(stage: Stage, at: At): Stage {
    // The S5 key writes a float three times, so a computed float past the bound, or one that holds a presence flag, is not
    // wrapped in place: the stage closes and the key is over a column read by name.
    const [before, mark] = [stage, { verbs: stage.verbs, last: stage.last }];
    const joined = this.#join(stage, at, !stage.distinct && !stage.order && !stage.limit && !stage.limitBy && stage.cols.every((c) => !this.#wrapped(c) || (!c.flagged && c.size <= REWRITE_MOST)));
    // The key makes a moved float column a computed one, which can hide an input column as a projection can, so distinct is held
    // to the same rule (point 9).
    return this.#naming(joined, before, mark, at, (s) => {
      s.cols = s.cols.map((c) => this.#keyed(c, s, at));
      s.distinct = at;
    });
  }

  /** Build the two sides and ON expressions for a join between `aStage` and `bStage` (`swap` flips `forms` for the right-anti branch of a full join; `addLid` attaches a single-pass `row_number() OVER ()` to `aStage`). */
  #joinLegs(
    aStage: Stage,
    bStage: Stage,
    on: readonly string[],
    forms: readonly (readonly [KeyForm, KeyForm])[],
    nullsEqual: boolean,
    aConds: readonly (readonly [Node, At])[],
    bSeenAlways: boolean,
    at: At,
    swap = false,
    addLid = false,
  ): { readonly a: Side; readonly b: Side; readonly ons: readonly Frag[]; readonly lid?: Frag } {
    const ax: ((s: Stage) => Frag)[] = [];
    const bx: ((s: Stage) => Frag)[] = [];
    const valueOf = (s: Stage, key: string): Frag => this.#value(this.#col(s, key), s);
    const add = (into: ((s: Stage) => Frag)[], make: (s: Stage) => Frag): number => into.push(make) - 1;
    // NULL-safe, a key that can be a value meeting nothing is NULL there, and one more key tells it from NULL: 1 for a value or NULL,
    // 0 where the left side's meets nothing, and 2 where the right side's does. A side whose key cannot reads its column of 1s.
    const plan = on.map((key, i) => {
      const [mine, theirs] = swap ? [forms[i]![1], forms[i]![0]] : forms[i]!;
      const tag = nullsEqual && (meetsNothing(mine) || meetsNothing(theirs));
      return {
        key: [mine.as === "it" ? undefined : add(ax, (s) => keyed(mine, valueOf(s, key))), theirs.as === "it" ? undefined : add(bx, (s) => keyed(theirs, valueOf(s, key)))] as const,
        tag: tag ? ([meetsNothing(mine) ? add(ax, (s) => ["if(", voidOf(mine, valueOf(s, key)), ", 0, 1)"]) : -1, meetsNothing(theirs) ? add(bx, (s) => ["if(", voidOf(theirs, valueOf(s, key)), ", 2, 1)"]) : -1] as const) : undefined,
      };
    });
    const conditions = aConds.map((kept) => add(ax, (s) => ["toUInt8(ifNull(", this.#restrict(kept, s), ", 0))"]));
    const aIn = addLid && (aStage.sides || aStage.group || aStage.distinct || aStage.limit || aStage.limitBy || aStage.windowed || aStage.sealed) ? this.#close(aStage, at) : aStage;
    const lidIdx = addLid ? add(ax, () => "row_number() OVER ()") : -1;
    const a = this.#side(aIn, swap ? "r" : "l", plan.some((p) => p.tag?.[0] === -1), at, ax);
    const b = this.#side(bStage, swap ? "l" : "r", bSeenAlways || conditions.length > 0 || plan.some((p) => p.tag?.[1] === -1), at, bx);
    const ons: Frag[] = on.map((key, i) => {
      const { key: [mk, tk], tag } = plan[i]!;
      const [ak, bk] = [mk === undefined ? a.cols.get(key)!.sql! : a.extra[mk]!, tk === undefined ? b.cols.get(key)!.sql! : b.extra[tk]!];
      const equal: Frag = nullsEqual ? ["isNotDistinctFrom(", ak, ", ", bk, ")"] : ["(", ak, " = ", bk, ")"];
      return tag ? [equal, " AND (", tag[0] === -1 ? a.seen! : a.extra[tag[0]]!, " = ", tag[1] === -1 ? b.seen! : b.extra[tag[1]]!, ")"] : equal;
    });
    for (const j of conditions) ons.push(["(", a.extra[j]!, " = ", b.seen!, ")"]);
    return { a, b, ons, ...(lidIdx >= 0 ? { lid: a.extra[lidIdx]! } : {}) };
  }

  /** Build a raw join Stage over two prepared `Side`s. */
  #mkJoinStage(joinKind: "ALL INNER JOIN" | "ALL LEFT JOIN" | "ASOF INNER JOIN" | "ASOF LEFT JOIN" | "CROSS JOIN", a: Side, b: Side, ons: readonly Frag[], cols: Column[], where: Clause[], at: At, swap = false): Stage {
    return {
      source: joinKind === "CROSS JOIN"
        ? span(at, a.sql, " AS ", a.alias, " CROSS JOIN ", b.sql, " AS ", b.alias)
        : span(at, a.sql, " AS ", a.alias, " ", joinKind, " ", b.sql, " AS ", b.alias, " ON ", ...joined(ons, " AND ")),
      alias: `${RESERVED}${this.#stages++}`, last: at, inputs: new Set([...a.names, ...b.names]),
      sides: swap ? { left: b.cols, right: a.cols } : { left: a.cols, right: b.cols },
      cols, where, group: null, having: [], distinct: null, order: null, limitBy: null, limit: null, verbs: 1,
    };
  }

  /** Wrap `inner` in a fresh outer Stage referencing each output column by `_chdf_<tag><i>`. */
  #wrapSub(inner: Stage, tag: string, at: At): { readonly stage: Stage; readonly refs: readonly Frag[] } {
    const names = inner.cols.map((_, i) => `${RESERVED}${tag}${i}`);
    const alias = `${RESERVED}${this.#stages++}`;
    const stage: Stage = {
      source: span(at, "(", this.#print(inner, true, (i) => names[i]!), ")"),
      alias, last: at, inputs: new Set(names),
      cols: inner.cols.map((c, i) => ({ name: c.name, rt: c.rt, input: names[i]!, size: 1, named: c.named, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) })),
      where: [], group: null, having: [], distinct: null, order: null, limitBy: null, limit: null, verbs: 1,
    };
    return { stage, refs: names.map((n) => new Ref(alias, n)) };
  }

  /**
   * Single-pass window lowering for `left`, `semi`, or `anti` joins with two-sided `where` predicates (decision 0094, #223).
   * Assigns a single-pass `row_number() OVER ()` to `aStage` and filters with window functions over that id, avoiding both
   * non-equi `ON` (works under every `join_algorithm`) and CTE row-number re-scans (deterministic on multi-part MergeTree).
   */
  #twoSidedStage(
    how: "left" | "semi" | "anti",
    aStage: Stage,
    bStage: Stage,
    on: readonly string[],
    forms: readonly (readonly [KeyForm, KeyForm])[],
    nullsEqual: boolean,
    conds: readonly (readonly [Node, At])[],
    at: At,
    buildCols: (a: Side, b: Side) => { readonly carry: Column[]; readonly finalize?: (refs: readonly Frag[], mRef: Frag) => Column[] },
    swap = false,
  ): Stage {
    const { a, b, ons, lid } = this.#joinLegs(aStage, bStage, on, forms, nullsEqual, [], how !== "semi", at, swap, true);
    const { carry, finalize } = buildCols(a, b);
    const lidCol: Column = { name: `${RESERVED}lid`, rt: UINT64, sql: span(at, lid!), size: 1, named: at };
    if (how === "semi") {
      const j = this.#mkJoinStage("ALL INNER JOIN", a, b, ons, [...carry, lidCol], [], at, swap);
      for (const c of conds) j.where.push({ at, sql: this.#restrict(c, j) });
      const w = this.#wrapSub(j, "w", at);
      const lidRef = w.refs[carry.length]!;
      w.stage.cols = [...w.stage.cols.slice(0, carry.length), { name: `${RESERVED}rn`, rt: UINT64, sql: span(at, "row_number() OVER (PARTITION BY ", lidRef, ")"), size: 2, named: at }];
      w.stage.windowed = true;
      const out = this.#wrapSub(w.stage, "o", at);
      out.stage.where.push({ at, sql: span(at, "(", out.refs[carry.length]!, " = 1)") });
      out.stage.cols = out.stage.cols.slice(0, carry.length);
      return out.stage;
    }
    const j = this.#mkJoinStage("ALL LEFT JOIN", a, b, ons, [...carry, lidCol], [], at, swap);
    const condSql = joined(conds.map((c) => this.#restrict(c, j)), " AND ");
    const mCol: Column = { name: `${RESERVED}m`, rt: t.UInt8.rt, sql: span(at, "toUInt8(ifNull(and(", b.seen!, " = 1, ifNull((", condSql, "), 0)), 0))"), size: 2, named: at };
    j.cols = [...j.cols, mCol];
    const w = this.#wrapSub(j, "w", at);
    const [lidRef, mRef] = [w.refs[carry.length]!, w.refs[carry.length + 1]!];
    w.stage.cols = [
      ...w.stage.cols.slice(0, carry.length),
      w.stage.cols[carry.length + 1]!,
      { name: `${RESERVED}any`, rt: t.UInt8.rt, sql: span(at, "max(", mRef, ") OVER (PARTITION BY ", lidRef, ")"), size: 2, named: at },
      { name: `${RESERVED}rn`, rt: UINT64, sql: span(at, "row_number() OVER (PARTITION BY ", lidRef, ")"), size: 2, named: at },
    ];
    w.stage.windowed = true;
    const out = this.#wrapSub(w.stage, "o", at);
    const [om, oAny, oRn] = [out.refs[carry.length]!, out.refs[carry.length + 1]!, out.refs[carry.length + 2]!];
    out.stage.where.push({
      at,
      sql: span(at, how === "anti" ? ["and(", oAny, " = 0, ", oRn, " = 1)"] : ["or(", om, " = 1, and(", oAny, " = 0, ", oRn, " = 1))"]),
    });
    out.stage.cols = finalize ? finalize(out.refs.slice(0, carry.length), om) : out.stage.cols.slice(0, carry.length);
    return out.stage;
  }

  /** Cast a full-join key / union / case value `val` of type `from` to lossless merged type `to` (S9, decisions 0093, 0224). */
  #castFullKey(val: Frag, from: RType, to: RType, u8b?: true): Frag {
    const base = from.kind === "bool" && u8b ? ["toBool(", val, ")"] : val;
    const baseTo = nullable(to, false);
    const needsTupleElemCast = (a: RType, b: RType): boolean => {
      if (a.kind === "tuple" && b.kind === "tuple" && a.elements && b.elements && a.elements.length === b.elements.length) {
        return a.elements.some((el, i) => (el.kind === "tuple" && b.elements![i]!.nullable) || needsTupleElemCast(el, b.elements![i]!));
      }
      return b.kind === "decimal" && a.text !== b.text && a.kind === "int" && (a.bits ?? 0) >= 128;
    };
    let out: Frag;
    if (nullable(from, false).text === baseTo.text) {
      out = to.nullable && !from.nullable ? ["toNullable(", base, ")"] : base;
    } else if (baseTo.kind === "decimal") {
      // ClickHouse CAST/accurateCast refuses Int128/UInt128 -> Decimal(76, s) (Code 70, #485); toDecimalN works cleanly.
      const dec: Frag = [`toDecimal${magnitude(baseTo) + 1}(`, base, `, ${u8(baseTo.scale ?? 0)})`];
      out = to.nullable && !from.nullable ? ["toNullable(", dec, ")"] : dec;
    } else if (from.kind === "tuple" && baseTo.kind === "tuple" && to.nullable) {
      // ClickHouse 26.8 defaults enable_nullable_tuple_type=0 and rejects CAST(... AS Nullable(Tuple(...))) (Code 44);
      // branch on isNull(...) with untyped NULL and wrap the non-null tuple cast in toNullable(...) (decision 0229).
      out = from.nullable
        ? let1((x) => ["if(isNull(", x, "), NULL, toNullable(", this.#castFullKey(["assumeNotNull(", x, ")"], nullable(from, false), baseTo), "))"], base)
        : ["toNullable(", this.#castFullKey(base, from, baseTo), ")"];
    } else if (
      from.kind === "tuple" &&
      baseTo.kind === "tuple" &&
      from.elements &&
      baseTo.elements &&
      from.elements.length === baseTo.elements.length &&
      needsTupleElemCast(from, baseTo)
    ) {
      out = let1((x) => {
        const els = from.elements!.map((el, i) => this.#castFullKey(["tupleElement(", x, `, ${i + 1})`], el, baseTo.elements![i]!));
        const tup: Frag = ["tuple(", ...joined(els, ", "), ")"];
        return baseTo.elementNames ? ["CAST(", tup, " AS ", typeText(baseTo.text), ")"] : tup;
      }, base);
    } else {
      out = ["CAST(", base, " AS ", typeText(to.nullable ? `Nullable(${baseTo.text})` : baseTo.text), ")"];
    }
    return hasFloat(to) ? ["materialize(", out, ")"] : out;
  }

  /**
   * Full outer join (`how: "full"`, O-26, S6–S9, decisions 0093 & 0094): lowers as CTEs for each input (L13) feeding
   * Branch 1 (`left ALL LEFT JOIN right_filtered`) `UNION ALL` Branch 2 (`right` anti-joined against `left`),
   * using only `ALL LEFT JOIN` with S8 `_chdf_seen` sentinels (and single-pass window filtering when two-sided `where` is present).
   */
  #fullJoin(node: Extract<PlanNode, { kind: "join" }>, at: At, left: Stage, right: Stage, forms: readonly (readonly [KeyForm, KeyForm])[]): Stage {
    const keys = new Set(node.on);
    const lefts: (readonly [Node, At])[] = [];
    const rights: (readonly [Node, At])[] = [];
    const boths: (readonly [Node, At])[] = [];
    node.where.forEach((one, i) => {
      const k = this.#kept(one, below(at, "where", i));
      if (!k) return;
      const sides = sidesOf(one);
      (sides.size === 2 ? boths : sides.has("left") ? lefts : rights).push(k);
    });
    const mergedKeyRt = new Map<string, RType>(node.on.map((key) => {
      const merged = fullKeyType(this.#col(left, key).rt, this.#col(right, key).rt);
      return [key, typeof merged === "string" ? defect(merged) : merged];
    }));
    const leftSchema = this.#live ? new Set((this.bound.seen.frames.get(node.left) ?? []).map((c) => c.name)) : undefined;
    const rName = (name: string): string => ((leftSchema?.size ? leftSchema.has(name) : left.cols.some((c) => c.name === name)) ? name + node.rightSuffix : name);
    const fullSchema = [
      ...left.cols.map((c) => ({ name: c.name, rt: keys.has(c.name) ? mergedKeyRt.get(c.name)! : isNonScalarOuter(c.rt) ? c.rt : nullable(c.rt), src: (keys.has(c.name) ? "key" : "left") as "key" | "left", col: c })),
      ...right.cols.filter((c) => !keys.has(c.name)).map((c) => ({ name: rName(c.name), rt: isNonScalarOuter(c.rt) ? c.rt : nullable(c.rt), src: "right" as const, col: c })),
    ];
    const live = this.#live?.get(node);
    const outSpec = live && fullSchema.length > 1 ? (fullSchema.filter((s) => live.has(s.name)).length ? fullSchema.filter((s) => live.has(s.name)) : [fullSchema[0]!]) : fullSchema;
    const packNull = (sql: Frag, rt: RType, u8b?: true): Frag => {
      let out: Frag = rt.kind === "bool" && u8b ? ["toBool(", sql, ")"] : sql;
      if (isNonScalarOuter(rt)) out = ["assumeNotNull(", out, ")"];
      else if (!rt.nullable) out = ["toNullable(", out, ")"];
      return hasFloat(rt) ? ["materialize(", out, ")"] : out;
    };
    const [lCte, rCte] = [`${RESERVED}fl${this.#stages++}`, `${RESERVED}fr${this.#stages++}`];
    const cAlias = (_: unknown, i: number): string => `${RESERVED}c${i}`;
    const openCte = (cte: string, cols: readonly Column[]): Stage => this.#open(cte, cols, at, cAlias);
    const uNames = outSpec.map((_, i) => `${RESERVED}${Number(left.alias.slice(RESERVED.length)) % 2 ? "v" : "u"}${i}`);

    const b1ColsOf = (a: Side, b: Side): Column[] => outSpec.map((spec) => {
      if (spec.src === "right") {
        const rc = b.cols.get(spec.col.name)!;
        const body: Frag = isNonScalarOuter(spec.rt)
          ? ["if(ifNull(", b.seen!, " = 1, 0), ", packNull(rc.sql!, rc.rt, rc.uint8Bool), ", ", outerDefault(spec.rt), ")"]
          : ["if(", b.seen!, " = 1, ", packNull(rc.sql!, rc.rt, rc.uint8Bool), ", NULL)"];
        return { name: spec.name, rt: spec.rt, sql: span(at, hasFloat(spec.rt) ? ["materialize(", body, ")"] : body), size: 2, named: at };
      }
      const lc = a.cols.get(spec.name)!;
      return { name: spec.name, rt: spec.rt, sql: span(at, spec.src === "key" ? this.#castFullKey(lc.sql!, lc.rt, spec.rt, lc.uint8Bool) : packNull(lc.sql!, lc.rt, lc.uint8Bool)), size: 2, named: at };
    });
    const b2ColsOf = (a: Side): Column[] => outSpec.map((spec) => {
      if (spec.src === "left") {
        const body: Frag = isNonScalarOuter(spec.rt)
          ? outerDefault(spec.rt)
          : ["CAST(NULL AS ", typeText(`Nullable(${nullable(spec.col.rt, false).text})`), ")"];
        return { name: spec.name, rt: spec.rt, sql: span(at, hasFloat(spec.rt) ? ["materialize(", body, ")"] : body), size: 1, named: at };
      }
      const rc = a.cols.get(spec.src === "key" ? spec.name : spec.col.name)!;
      return { name: spec.name, rt: spec.rt, sql: span(at, spec.src === "key" ? this.#castFullKey(rc.sql!, rc.rt, spec.rt, rc.uint8Bool) : packNull(rc.sql!, rc.rt, rc.uint8Bool)), size: 2, named: at };
    });

    const r1In = openCte(rCte, right.cols);
    for (const kept of rights) r1In.where.push({ at, sql: this.#restrict(kept, r1In) });
    const makeL2In = (): Stage => {
      const s = openCte(lCte, left.cols);
      for (const kept of lefts) s.where.push({ at, sql: this.#restrict(kept, s) });
      return s;
    };

    let b1: Stage;
    let b2: Stage;
    if (boths.length) {
      b1 = this.#twoSidedStage("left", openCte(lCte, left.cols), r1In, node.on, forms, node.nullsEqual, [...lefts, ...boths], at, (a, b) => ({
        carry: b1ColsOf(a, b),
        finalize: (refs, mRef) => outSpec.map((spec, i) => {
          if (spec.src !== "right") return { name: spec.name, rt: spec.rt, sql: span(at, refs[i]!), size: 1, named: at };
          const body: Frag = isNonScalarOuter(spec.rt)
            ? ["if(", mRef, " = 1, ", refs[i]!, ", ", outerDefault(spec.rt), ")"]
            : ["if(", mRef, " = 1, ", refs[i]!, ", NULL)"];
          return { name: spec.name, rt: spec.rt, sql: span(at, hasFloat(spec.rt) ? ["materialize(", body, ")"] : body), size: 2, named: at };
        }),
      }));
      b2 = this.#twoSidedStage("anti", openCte(rCte, right.cols), makeL2In(), node.on, forms, node.nullsEqual, [...rights, ...boths], at, (a) => ({
        carry: b2ColsOf(a),
      }), true);
    } else {
      const leg1 = this.#joinLegs(openCte(lCte, left.cols), r1In, node.on, forms, node.nullsEqual, lefts, true, at);
      const l2In = makeL2In();
      const l2Keys = this.#distinct(this.#move(l2In, at, new Set(l2In.cols.filter((c) => !keys.has(c.name)).map((c) => c.name)), new Map()), at);
      const leg2 = this.#joinLegs(openCte(rCte, right.cols), l2Keys, node.on, forms, node.nullsEqual, rights, true, at, true);
      b1 = this.#mkJoinStage("ALL LEFT JOIN", leg1.a, leg1.b, leg1.ons, b1ColsOf(leg1.a, leg1.b), [], at);
      b2 = this.#mkJoinStage("ALL LEFT JOIN", leg2.a, leg2.b, leg2.ons, b2ColsOf(leg2.a), [{ at, sql: span(at, "(NOT ifNull(", leg2.b.seen!, " = 1, 0))") }], at, true);
    }

    const unionBody: Frag = [
      "WITH ", lCte, " AS (", this.#print(left, true, (i) => cAlias(0, i)), "), ", rCte, " AS (", this.#print(right, true, (i) => cAlias(0, i)), ") ",
      this.#print(b1, true, (i) => uNames[i]!), " UNION ALL ", this.#print(b2, true, (i) => uNames[i]!),
    ];
    const next = this.#open(span(at, ["(", unionBody, ")"]), outSpec.map((s) => ({ name: s.name, rt: s.rt })), at, (_, i) => uNames[i]!);
    next.verbs = 1;
    return next;
  }

  /**
   * A join (S6 to S9), as a stage of its own over two subqueries: its sides. Its keys are equal where neither is NULL (S6), or
   * either way NULL with `nullsEqual`, and each is compared as `eq` compares it (S27): written as a key both sides share
   * (`joinKeys`), where NaN, and a fraction beside an integer, meet nothing, and -0 is 0. `ALL` is always written, whatever
   * `join_default_strictness` says (S7). A semi join is an inner join with the distinct keys of its right side, and an anti join a
   * left join with them that keeps the rows that met none: a server runs both with every join algorithm, which it does not do for
   * `SEMI` and `ANTI`. The right side of a left or anti join carries a column that is 1 in each of its rows, and where it is not 1
   * the row met nothing, under either value of `join_use_nulls` (S8). A condition of an inner join is in its WHERE. In any other,
   * one on the right side filters that side first, one on the left side is one more key, and one on both sides lowers via
   * single-pass window filtering (`#twoSidedStage`, decision 0094).
   */
  #joined(node: Extract<PlanNode, { kind: "join" }>, at: At, left: Stage): Stage {
    const keys = new Set(node.on);
    const onLeft = (one: Node): boolean => sidesOf(one).has("left");
    let right = this.#stage(node.right, this.#down(node, at, "right", node.right));
    if (node.how === "cross") {
      const leftSchema = this.#live ? new Set((this.bound.seen.frames.get(node.left) ?? []).map((c) => c.name)) : undefined;
      const l = this.#side(left, "l", false, at);
      const r = this.#side(right, "r", false, at);
      const cols: Column[] = [...l.cols.values()];
      for (const c of r.cols.values()) {
        const name = (leftSchema?.size ? leftSchema.has(c.name) : l.cols.has(c.name)) ? c.name + node.rightSuffix : c.name;
        cols.push({ ...c, name, named: at });
      }
      const stage = this.#mkJoinStage("CROSS JOIN", l, r, [], cols, [], at);
      for (const criterion of node.where.map((one, i) => this.#kept(one, below(at, "where", i)))) {
        if (criterion) stage.where.push({ at, sql: this.#restrict(criterion, stage) });
      }
      return stage;
    }
    const forms = node.on.map((key) => {
      const [mine, theirs] = [this.#col(left, key).rt, this.#col(right, key).rt];
      const made = joinKeys(mine, theirs);
      return typeof made === "string" ? defect(`the keys ${mine.text} and ${theirs.text}`) : made;
    });
    if (node.how === "full") return this.#fullJoin(node, at, left, right, forms);
    const lefts: (readonly [Node, At])[] = [];
    const boths: (readonly [Node, At])[] = [];
    if (node.how !== "inner") {
      node.where.forEach((one, i) => {
        const k = this.#kept(one, below(at, "where", i));
        if (!k) return;
        const s = sidesOf(one);
        if (s.size === 2) boths.push(k);
        else if (s.has("left")) lefts.push(k);
      });
    }
    // A condition names the columns of the right side by side, which in a join of its own would mean that join's right side.
    if (node.how !== "inner" && node.where.some((one) => !onLeft(one))) right = this.#filter(right.sides ? this.#close(right, at) : right, at, node.where, "where", undefined, (one) => !onLeft(one));
    const leftSchema = this.#live ? new Set((this.bound.seen.frames.get(node.left) ?? []).map((c) => c.name)) : undefined;
    const promoteSql = (val: Frag, from: RType, to: RType): Frag => {
      let cur = val;
      if (from.text !== to.text) {
        if (to.kind === "date" && to.text === "Date32") {
          cur = ["toDate32(", cur, ")"];
        } else if (to.kind === "time" && to.text.startsWith("DateTime64")) {
          const tz = zoneOf(to);
          cur = tz !== undefined
            ? ["toDateTime64(", cur, `, ${to.precision ?? 0}, `, this.#litParam("String", tz), ")"]
            : ["toDateTime64(", cur, `, ${to.precision ?? 0})`];
        }
      }
      return to.nullable && !from.nullable ? ["toNullable(", cur, ")"] : cur;
    };
    const promotedType = (a: RType, b: RType): RType => {
      const res = laterClockType(a, b);
      return typeof res === "string" ? defect(res) : res;
    };
    const laterOf = (lc: Column, theirs: Column, target: RType): Frag => {
      const rSql = node.how === "left" && !theirs.rt.nullable ? ["assumeNotNull(", theirs.sql!, ")"] : theirs.sql!;
      const lCast = promoteSql(lc.sql!, lc.rt, nullable(target, lc.rt.nullable));
      const rCast = promoteSql(rSql, theirs.rt, nullable(target, theirs.rt.nullable));
      const both: Frag = ["greatest(", lCast, ", ", rCast, ")"];
      return lc.rt.nullable || theirs.rt.nullable ? ["if(isNull(", lc.sql!, ") OR isNull(", theirs.sql!, "), NULL, ", both, ")"] : both;
    };
    if (node.how !== "inner" && boths.length) {
      return this.#twoSidedStage(node.how, left, right, node.on, forms, node.nullsEqual, [...lefts, ...boths], at, (l, r) => {
        const lCols = [...l.cols.values()];
        if (node.how !== "left") return { carry: lCols };
        const carry: Column[] = [...lCols];
        const rEntries: { readonly name: string; readonly rt: RType; readonly idx: number; readonly u8b?: true }[] = [];
        for (const c of r.cols.values()) {
          if (keys.has(c.name) || c.name === SEEN) continue;
          const name = (leftSchema?.size ? leftSchema.has(c.name) : l.cols.has(c.name)) ? c.name + node.rightSuffix : c.name;
          const rt = isNonScalarOuter(c.rt) ? c.rt : nullable(c.rt);
          rEntries.push({ name, rt, idx: carry.length, ...(c.uint8Bool ? { u8b: true as const } : {}) });
          carry.push({ ...c, name, rt, sql: span(at, outerExpr([r.seen!, " = 1"], c.sql!, c.rt, true)), size: 2, named: at });
        }
        const laterIdx = node.knownAt ? carry.length : -1;
        let latRt: RType | undefined;
        if (node.knownAt) {
          const lc = l.cols.get(node.knownAt[0])!;
          const rc = r.cols.get(node.knownAt[1])!;
          latRt = promotedType(lc.rt, rc.rt);
          carry.push({ name: `${RESERVED}lat`, rt: latRt, sql: span(at, "if(", r.seen!, " = 1, ", laterOf(lc, rc, latRt), ", ", promoteSql(lc.sql!, lc.rt, latRt), ")"), size: 3, named: at });
        }
        const recLaterIdx = node.recordedAt ? carry.length : -1;
        let recRt: RType | undefined;
        if (node.recordedAt) {
          const lc = l.cols.get(node.recordedAt[0])!;
          const rc = r.cols.get(node.recordedAt[1])!;
          const sameKnown = node.knownAt && node.knownAt[0] === node.recordedAt[0];
          const lExpr: Column = sameKnown ? { ...lc, rt: latRt!, sql: carry[laterIdx]!.sql! } : lc;
          recRt = promotedType(lExpr.rt, rc.rt);
          carry.push({ name: `${RESERVED}rec`, rt: recRt, sql: span(at, "if(", r.seen!, " = 1, ", laterOf(lExpr, rc, recRt), ", ", promoteSql(lExpr.sql!, lExpr.rt, recRt), ")"), size: 3, named: at });
        }
        return {
          carry,
          finalize: (refs, mRef) => [
            ...lCols.map((c, i): Column =>
              node.recordedAt && c.name === node.recordedAt[0]
                ? { name: c.name, rt: recRt!, sql: span(at, "if(", mRef, " = 1, ", refs[recLaterIdx]!, ", ", promoteSql(refs[i]!, c.rt, recRt!), ")"), size: 2, named: at }
                : node.knownAt && c.name === node.knownAt[0]
                  ? { name: c.name, rt: latRt!, sql: span(at, "if(", mRef, " = 1, ", refs[laterIdx]!, ", ", promoteSql(refs[i]!, c.rt, latRt!), ")"), size: 2, named: at }
                  : { name: c.name, rt: c.rt, sql: span(at, refs[i]!), size: 1, named: c.named, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) },
            ),
            ...rEntries.map((e): Column => ({ name: e.name, rt: e.rt, sql: span(at, outerExpr([mRef, " = 1"], refs[e.idx]!, e.rt)), size: 2, named: at, ...(e.u8b ? { uint8Bool: true as const } : {}) })),
          ],
        };
      });
    }
    if (node.how === "semi" || node.how === "anti") right = this.#distinct(this.#move(right, at, new Set(right.cols.filter((c) => !keys.has(c.name)).map((c) => c.name)), new Map()), at);
    const { a: l, b: r, ons } = this.#joinLegs(left, right, node.on, forms, node.nullsEqual, lefts, node.how === "left" || node.how === "anti", at);
    const cols: Column[] = [...l.cols.values()].map((c) => {
      let cur = c;
      if (node.knownAt && cur.name === node.knownAt[0]) {
        const rc = r.cols.get(node.knownAt[1])!;
        const target = promotedType(cur.rt, rc.rt);
        const later = laterOf(cur, rc, target);
        cur = { ...cur, rt: target, sql: span(at, ...(node.how === "left" ? ["if(", r.seen!, " = 1, ", later, ", ", promoteSql(cur.sql!, cur.rt, target), ")"] : [later])), size: 3, named: at };
      }
      if (node.recordedAt && cur.name === node.recordedAt[0]) {
        const rc = r.cols.get(node.recordedAt[1])!;
        const target = promotedType(cur.rt, rc.rt);
        const later = laterOf(cur, rc, target);
        cur = { ...cur, rt: target, sql: span(at, ...(node.how === "left" ? ["if(", r.seen!, " = 1, ", later, ", ", promoteSql(c.sql!, c.rt, target), ")"] : [later])), size: 3, named: at };
      }
      return cur;
    });
    if (node.how === "inner" || node.how === "left") {
      for (const c of r.cols.values()) {
        if (keys.has(c.name) || c.name === SEEN) continue;
        const name = (leftSchema?.size ? leftSchema.has(c.name) : l.cols.has(c.name)) ? c.name + node.rightSuffix : c.name;
        cols.push(node.how === "left" ? { ...c, name, rt: isNonScalarOuter(c.rt) ? c.rt : nullable(c.rt), sql: span(at, outerExpr([r.seen!, " = 1"], c.sql!, c.rt, true)), size: 2, named: at } : { ...c, name, named: at });
      }
    }
    const stage = this.#mkJoinStage(node.how === "inner" || node.how === "semi" ? "ALL INNER JOIN" : "ALL LEFT JOIN", l, r, ons, cols, [], at);
    if (node.how === "inner") for (const criterion of node.where.map((one, i) => this.#kept(one, below(at, "where", i)))) if (criterion) stage.where.push({ at, sql: this.#restrict(criterion, stage) });
    // The rows of an anti join are those that met nothing.
    if (node.how === "anti") stage.where.push({ at, sql: span(at, "(NOT ifNull(", r.seen!, " = 1, 0))") });
    return stage;
  }

  /**
   * A side of a join, as a subquery whose outputs are named `_chdf_l0`, `_chdf_l1`… on the left and `_chdf_r…` on the right; then
   * each of `extra`, a column computed over the side's own, named `_chdf_lk0`…; and the column that is 1 in each of its rows (S8)
   * where `seen`. A side that is itself a join reads names of that kind, so it is read through a stage of its own first: no output of a
   * stage has the name of a column it reads (decision 0039, point 2).
   */
  #side(stage: Stage, letter: "l" | "r", seen: boolean, at: At, extra: readonly ((s: Stage) => Frag)[] = []): { sql: Frag; alias: string; cols: ReadonlyMap<string, Column>; names: readonly string[]; seen?: Frag; extra: readonly Frag[] } {
    const s = stage.sides || ((seen || extra.length) && stage.sealed) ? this.#close(stage, at) : stage;
    const own = s.cols;
    const computed = extra.map((make, j): Column => ({ name: `${RESERVED}${letter}k${j}`, rt: UNKNOWN, sql: span(at, make(s)), size: 2, named: at }));
    s.cols = [...own, ...computed, ...(seen ? [{ name: SEEN, rt: t.UInt8.rt, sql: span(at, "toUInt8(1)"), size: 1, named: at }] : [])];
    const alias = `${RESERVED}${this.#stages++}`;
    const names = s.cols.map((c, i) => (i < own.length ? `${RESERVED}${letter}${i}` : c.name));
    const sql: Frag = ["(", this.#print(s, true, (i) => names[i]!), ")"];
    const cols = new Map(own.map((c, i): [string, Column] => [c.name, { name: c.name, rt: c.rt, sql: new Ref(alias, names[i]!), size: 1, named: c.named, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) }]));
    return { sql, alias, cols, names, ...(seen ? { seen: new Ref(alias, SEEN) } : {}), extra: computed.map((c) => new Ref(alias, c.name)) };
  }

  /** A column of a stage by its name; in a condition of a join, by the side it is of and its name there. */
  #col(stage: Stage, name: string, side?: "left" | "right"): Column {
    if (side && stage.sides) return stage.sides[side].get(name) ?? defect(name);
    const found = stage.cols.find((c) => c.name === name);
    if (found) return found;
    if (stage.dynamic) return { name, rt: ANY, input: name, size: 1, named: stage.last };
    return defect(name);
  }

  /** A column as its text where it is written: an input column by the stage's alias, and a computed one as its expression. */
  #value(c: Column, stage: Stage): Frag {
    if (c.sql !== undefined) return c.sql;
    const text = new Ref(stage.alias, c.input!);
    return c.ref ? span(c.ref, text) : text;
  }

  /** What a projection, a key or a measure makes. Naming a column moves it: an input column stays one, and a computed one keeps its expression. */
  #column(name: string, expr: Node, at: At, named: At, stage: Stage): Column {
    if (expr.kind === "col") {
      const c = this.#col(stage, expr.name);
      return c.sql === undefined ? { name, rt: c.rt, input: c.input!, ref: at, size: 1, named, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) } : { ...c, name, named };
    }
    const { sql, rt, uint8Bool } = this.expr(expr, at, stage);
    return { name, rt, sql, size: this.#size(expr, stage), named, ...(this.#flags(expr, stage) ? { flagged: true as const } : {}), ...(this.#windowed(expr, stage) ? { windowed: true as const } : {}), ...(uint8Bool ? { uint8Bool: true as const } : {}) };
  }

  /** Whether an expression is a simple leaf or uncomputed stage column (writing it twice never grows exponentially). */
  #isSimple(node: Node, stage: Stage): boolean {
    if (isLeaf(node) || this.#extracted?.has(node)) return true;
    if (node.kind !== "col") return false;
    const c = this.#col(stage, node.name, node.side);
    return c.sql === undefined || c.sql instanceof Ref;
  }

  /** Whether an expression holds a window or shift, itself or in a column it uses. A loop (L13). */
  #windowed(node: Node, stage: Stage): boolean {
    const todo: Node[] = [node];
    const seen = new WeakSet<Node>();
    while (todo.length) {
      const next = todo.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      if (this.#extracted?.has(next)) continue;
      if (next.kind === "window" || next.kind === "shift" || (next.kind === "col" && this.#col(stage, next.name, next.side).windowed)) return true;
      todo.push(...inside(next));
    }
    return false;
  }

  /** Whether an expression mentions an optional parameter still unbound, itself or in a column it uses. */
  #flags(node: Node, stage: Stage): boolean {
    if (this.#extracted?.has(node)) return false;
    switch (node.kind) {
      case "param": return this.bound.flagged.has(node.name);
      case "col": return this.#col(stage, node.name, node.side).flagged === true;
      case "unary": case "cast": return this.#flags(node.arg, stage);
      case "bin": return isBetween(node)
        ? this.#flags(node.lhs.lhs, stage) || this.#flags(node.lhs.rhs, stage) || this.#flags(node.rhs.rhs, stage)
        : this.#flags(node.lhs, stage) || this.#flags(node.rhs, stage);
      case "decimalDiv": return this.#flags(node.num, stage) || this.#flags(node.den, stage);
      case "in": return [node.arg, ...node.values].some((part) => this.#flags(part, stage));
      case "inSubquery": return this.#flags(node.arg, stage);
      case "case": return isFillNull(node)
        ? this.#flags(node.otherwise!, stage) || this.#flags(node.branches[0]![1], stage)
        : isMapValues(node)
          ? this.#flags(node.branches[0]![0].lhs, stage) ||
            node.branches.some(([c, v]) => this.#flags(c.rhs, stage) || this.#flags(v, stage)) ||
            (node.otherwise !== null && this.#flags(node.otherwise, stage))
          : inside(node).some((part) => this.#flags(part, stage));
      case "at": case "dictGet": case "geo": case "lambda": case "shift": return inside(node).some((part) => this.#flags(part, stage));
      case "agg": return parts(node).some((part) => this.#flags(part, stage));
      case "window": return scoped(node).some((part) => this.#flags(part, stage));
      case "builtin": case "call": case "aggCall": case "raw": case "as": return held(node).some((part) => this.#flags(part, stage));
      default: return false;
    }
  }

  /** Whether the S5 key would wrap a column where it stands: a computed float not yet a key. */
  #wrapped(c: Column): boolean {
    return c.rt.kind === "float" && !c.keyed && c.sql !== undefined;
  }

  /**
   * Whether a stage stays an aggregation after a projection, `carried` being whether some output still is a reduction as a
   * measure wrote it, moved or renamed and not inside another expression (`Column.measure`). A grouping with no key is one only while a reduction is written in it: `agg(...).assign({ n: 1 })`
   * alone would be a row for every input row. A new expression over reductions is not enough, because the server may fold it
   * to a constant: `optimize_redundant_comparisons` folds `sum(x) >= 7 AND sum(x) <= 0` to false, and over no rows the stage
   * then gives no row where it should give one (§17, decision 0038). So a projection that keeps none opens a stage there.
   */
  #aggregates(stage: Stage, carried: boolean): boolean {
    return !stage.group || stage.group.keys.length > 0 || carried;
  }

  /** A float column as a key (S5), once. */
  #keyed(c: Column, stage: Stage, at: At): Column {
    if (c.rt.kind !== "float" || c.keyed) return c;
    return { name: c.name, rt: c.rt, sql: span(at, identity(this.#value(c, stage), c.rt)), size: c.size, named: c.named, keyed: true, ...(c.flagged ? { flagged: true as const } : {}) };
  }

  /** Expression nodes with every column written out. */
  #size(node: Node, stage: Stage): number {
    if (this.#extracted?.has(node)) return 1;
    switch (node.kind) {
      case "col": return this.#col(stage, node.name, node.side).size;
      case "param": return 1;
      case "unary": case "cast": return 1 + this.#size(node.arg, stage);
      case "bin": return isBetween(node)
        ? 1 + this.#size(node.lhs.lhs, stage) + this.#size(node.lhs.rhs, stage) + this.#size(node.rhs.rhs, stage)
        : (node.op === "POW" ? REWRITE_MOST : 1) + this.#size(node.lhs, stage) + this.#size(node.rhs, stage);
      case "decimalDiv": return 1 + this.#size(node.num, stage) + this.#size(node.den, stage);
      case "in": return node.values.reduce((n, v) => n + this.#size(v, stage), 1 + this.#size(node.arg, stage));
      case "case": return isFillNull(node)
        ? 1 + this.#size(node.otherwise!, stage) + this.#size(node.branches[0]![1], stage)
        : isMapValues(node)
          ? 1 +
            this.#size(node.branches[0]![0].lhs, stage) +
            node.branches.reduce((n, [c, v]) => n + this.#size(c.rhs, stage) + this.#size(v, stage), 0) +
            (node.otherwise !== null ? this.#size(node.otherwise, stage) : 0)
          : inside(node).reduce((n, part) => n + this.#size(part, stage), 1);
      case "at": case "dictGet": case "geo": case "lambda": case "shift": return inside(node).reduce((n, part) => n + this.#size(part, stage), 1);
      case "agg": return parts(node).reduce((n, part) => n + this.#size(part, stage), 1);
      case "window": return scoped(node).reduce((n, part) => n + this.#size(part, stage), 1);
      case "builtin": return held(node).reduce((n, part) => n + this.#size(part, stage), isExpensiveBuiltin(node.name) ? REWRITE_MOST : 1);
      case "call": case "aggCall": case "raw": case "as": return held(node).reduce((n, part) => n + this.#size(part, stage), 1);
      case "subquery": return REWRITE_MOST + 1;
      case "inSubquery": return REWRITE_MOST + 1 + this.#size(node.arg, stage);
      default: return 1;
    }
  }

  /** A stage's SQL. Inside another stage (`within`) its outputs leave under internal names (`inner`), and only the outermost gives the user's. */
  #print(s: Stage, within = false, names?: (i: number) => string): Span {
    // Where the outputs leave under the user's names, none hides an input column the stage reads: `#naming` decided that.
    const hiding = within ? undefined : this.#hidden(s);
    if (hiding !== undefined) fail("E-INTERNAL", `The output ${JSON.stringify(hiding)} hides an input column its stage reads (decision 0039, point 9).`);
    // A table read under unsafe names is only moved; and no HAVING follows a grouping with no key (point 10).
    if (s.sealed && (s.where.length || s.group || s.having.length || s.distinct || s.order || s.limitBy || s.limit || s.cols.some((c) => c.sql !== undefined))) fail("E-INTERNAL", "A stage that reads a table with a column named as an expression could be does more than move its columns (decision 0039, point 10).");
    if (s.group && s.group.keys.length === 0 && s.having.length) fail("E-INTERNAL", "A HAVING after a grouping with no key (decision 0039, point 10).");
    const parts: Frag[] = s.ctes?.length
      ? ["WITH ", ...joined(s.ctes.map((cte): Frag => [cte.name, " AS (", cte.sql, ")"]), ", "), " SELECT "]
      : ["SELECT "];
    if (s.distinct) parts.push(span(s.distinct, "DISTINCT "));
    const dynamicExcept = s.dynamic
      ? [...new Set([...(s.except ?? []), ...s.cols.filter((c) => !c.name.startsWith(RESERVED)).map((c) => c.name)])]
      : [];
    const star: Frag = dynamicExcept.length
      ? ["* EXCEPT (", ...joined(dynamicExcept.map(quote), ", "), ")"]
      : "*";
    if (s.cols.length === 0) {
      parts.push(star);
    } else {
      if (s.dynamic) parts.push(star, ", ");
      s.cols.forEach((c, i) => {
        const val = this.#value(c, s);
        const out: Frag = !within && c.rt.kind === "bool" && c.uint8Bool ? ["toBool(", val, ")"] : val;
        parts.push(i ? ", " : "", span(c.named, out, " AS ", quote(names ? names(i) : within ? inner(s, i) : c.name)));
      });
    }
    const sampleFrag: Frag[] = s.sample
      ? [` SAMPLE ${sampleNum(s.sample.k)}${s.sample.offset !== undefined ? ` OFFSET ${sampleNum(s.sample.offset)}` : ""}`]
      : [];
    parts.push(" FROM ", ...(s.sides ? [s.source] : [s.source, " AS ", s.alias, ...(s.final ? [" FINAL"] : []), ...sampleFrag]));
    if (s.arrayJoin) {
      parts.push(
        " ",
        span(
          s.arrayJoin.at,
          s.arrayJoin.left ? "LEFT ARRAY JOIN " : "ARRAY JOIN ",
          ...joined(s.arrayJoin.items.map((item): Frag => [item.expr, " AS ", item.alias]), ", "),
        ),
      );
    }
    const clause = (at: At, word: string, items: readonly Frag[], between: string): void => void parts.push(" ", span(at, word, ...joined(items, between)));
    if (s.where.length) clause(s.where.at(-1)!.at, "WHERE ", s.where.map((w) => w.sql), " AND ");
    if (s.group?.keys.length) {
      const mod = s.group.modifier === "rollup" ? " WITH ROLLUP" : s.group.modifier === "cube" ? " WITH CUBE" : "";
      parts.push(" ", span(s.group.at, "GROUP BY ", ...joined(s.group.keys, ", "), mod));
    }
    if (s.having.length) clause(s.having.at(-1)!.at, "HAVING ", s.having.map((h) => h.sql), " AND ");
    if (s.order) clause(s.order.at, "ORDER BY ", s.order.keys, ", ");
    if (s.limitBy) parts.push(" ", span(s.limitBy.at, `LIMIT ${s.limitBy.n}${s.limitBy.offset ? ` OFFSET ${s.limitBy.offset}` : ""} BY `, ...joined(s.limitBy.by, ", ")));
    if (s.limit) parts.push(" ", span(s.limit.at, `LIMIT ${s.limit.n}${s.limit.offset ? ` OFFSET ${s.limit.offset}` : ""}`));
    return span(s.last, parts);
  }

  // ---- optional parameters (S26) ---------------------------------------------
  /** Where an operand sits: below its parent, unless the parent was rebuilt without what is omitted. */
  #child(parent: Node, at: At, key: string): At {
    return this.#moved.get(parent)?.[key] ?? below(at, key);
  }

  /** `keep`, and where what is left sits: a part rebuilt around what was removed remembers where each of its operands is. */
  #kept(node: Node, at: At): readonly [Node, At] | null {
    const omitted = this.bound.omitted;
    if (omitted.size === 0) return [node, at];
    if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const lhs = this.#kept(node.lhs, below(at, "lhs"));
      const rhs = this.#kept(node.rhs, below(at, "rhs"));
      if (!lhs || !rhs) return lhs ?? rhs;
      if (lhs[0] === node.lhs && rhs[0] === node.rhs) return [node, at];
      const made: Node = { ...node, lhs: lhs[0], rhs: rhs[0] };
      this.#moved.set(made, { lhs: lhs[1], rhs: rhs[1] });
      return [made, at];
    }
    if (node.kind === "unary" && node.op === "NOT") {
      const arg = this.#kept(node.arg, below(at, "arg"));
      if (!arg || arg[0] === node.arg) return arg && [node, at];
      const made: Node = { ...node, arg: arg[0] };
      this.#moved.set(made, { arg: arg[1] });
      return [made, at];
    }
    return mentions(node, omitted).size ? null : [node, at];
  }

  /** A predicate where it restricts, a filter or the `where` of a reduction, once what is omitted is removed (`#kept`). */
  #restrict([node, at]: readonly [Node, At], stage: Stage): Frag {
    return this.bound.flagged.size ? this.#flag(node, at, stage)[0] : this.#restrictExpr(node, at, stage);
  }

  /** Positive 2VL filter lowering: lets Nullable `isIn(subquery)` use primary-key pruning and hash `Set` lookup without altering 3VL under `NOT` (ADR 0235). */
  #restrictExpr(node: Node, at: At, stage: Stage): Frag {
    if (node.kind === "inSubquery") return span(at, this.#inSubquery(node, at, stage, true).sql);
    if (node.kind === "bin" && (node.op === "AND" || node.op === "OR") && hasInSubquery(node)) {
      const l = this.#restrictExpr(node.lhs, this.#child(node, at, "lhs"), stage);
      const r = this.#restrictExpr(node.rhs, this.#child(node, at, "rhs"), stage);
      return span(at, "(", l, ` ${node.op} `, r, ")");
    }
    return this.expr(node, at, stage).sql;
  }

  /**
   * Presence flags (spec §10, pass 3): the server makes the removal `keep` makes, for the optional parameters
   * still unbound. A predicate stands beside an `and`, where what has gone reads true, or beside an `or`, where
   * it reads false. Four spellings, and no other is written (decisions 0018, 0030 and 0032), each measured to
   * fold before the key is read:
   *   - a criterion is `(flag = 0 OR criterion)` beside an `and` and `(flag = 1 AND criterion)` beside an `or`;
   *     one that mentions two parameters is behind both, the form inside itself;
   *   - an `or` whose every operand may go, beside an `and`, is `(<all gone> OR (the or))`;
   *   - an `and` whose every operand may go, beside an `or`, is `(<some left> AND (the and))`.
   * The guard is a condition on the flags alone. An `or` beside an `or`, an `and` beside an `and`, and an
   * operator with an operand that cannot go already read as they should, and take none.
   *
   * No flag is written under a `not`: the server does not read the key through `NOT (1 AND criterion)`, which is
   * what a flag under one folds to (measured, decision 0032). So a `not` over anything that mentions a flagged
   * parameter is written on the criteria themselves, `not` being where that `not` stands: under it an `and` is
   * the `or` of its negated operands and an `or` the `and` of them, which says the same of every row, NULL included.
   *
   * What comes back is the predicate beside an `and`, and beside an `or`.
   */
  #flag(node: Node, at: At, stage: Stage, not?: At): readonly [and: Frag, or: Frag] {
    const flags = [...mentions(node, this.bound.flagged)].reverse().map(flagOf);
    if (flags.length && node.kind === "unary" && node.op === "NOT") return this.#flag(node.arg, this.#child(node, at, "arg"), stage, not ? undefined : at);
    if (flags.length && node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const l = this.#flag(node.lhs, this.#child(node, at, "lhs"), stage, not);
      const r = this.#flag(node.rhs, this.#child(node, at, "rhs"), stage, not);
      const goes = this.#goes(node);
      if ((node.op === "AND") !== (not !== undefined)) {
        const body = span(at, "(", l[0], " AND ", r[0], ")");
        return [body, goes ? span(at, "(", guard(goes, 1, " OR "), " AND ", body, ")") : body];
      }
      const body = span(at, "(", l[1], " OR ", r[1], ")");
      return [goes ? span(at, "(", guard(goes, 0, " AND "), " OR ", body, ")") : body, body];
    }
    // A criterion, or a predicate no flag is in: written as it is, behind the flags of the parameters it mentions.
    const sql = not ? this.expr(node, at, stage).sql : this.#restrictExpr(node, at, stage);
    const criterion = not ? span(not, "(NOT ", sql, ")") : sql;
    if (!flags.length) return [criterion, criterion];
    return [
      span(at, flags.reduce<Frag>((inner, flag) => ["(", flag, " = 0 OR ", inner, ")"], criterion)),
      span(at, flags.reduce<Frag>((inner, flag) => ["(", flag, " = 1 AND ", inner, ")"], criterion)),
    ];
  }

  /**
   * The criteria of a predicate that may all go, each as the flags it is behind, and each set of flags once;
   * undefined when something in it cannot go. All of it has gone when every criterion has, and a criterion
   * behind two flags has gone when either is 0.
   */
  #goes(node: Node): readonly (readonly string[])[] | undefined {
    if (node.kind === "unary" && node.op === "NOT") return this.#goes(node.arg);
    if (node.kind !== "bin" || (node.op !== "AND" && node.op !== "OR")) {
      const flags = [...mentions(node, this.bound.flagged)].map(flagOf);
      return flags.length ? [flags] : undefined;
    }
    const l = this.#goes(node.lhs);
    const r = l && this.#goes(node.rhs);
    return r && [...l, ...r.filter((flags) => !l.some((seen) => seen.join() === flags.join()))];
  }

  // ---- expressions -----------------------------------------------------------
  /**
   * An expression over the stage's input, in the span of its node. A column the stage computed is its expression,
   * written again in the span of the node that defined it: no reference inside a stage is by an output alias (decision 0039).
   * `compared` is whether the expression is an operand of a comparison, where the zone of an instant's type says nothing.
   */
  expr(node: Node, at: At, stage: Stage, compared = false, enumAsString = false): Typed {
    if (node.kind === "col") {
      const c = this.#col(stage, node.name, node.side);
      // A column a join moved is read by its side's name: the reference is this node's text, as an input column's is.
      return { sql: c.sql === undefined ? span(at, new Ref(stage.alias, c.input!)) : c.sql instanceof Ref ? span(at, c.sql) : c.sql, rt: c.rt, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) };
    }
    const extracted = this.#extracted?.get(node);
    if (extracted) {
      return {
        sql: span(at, span(this.#aggPlanAt!, new Ref(stage.alias, extracted.input!))),
        rt: extracted.rt,
        ...(extracted.uint8Bool ? { uint8Bool: true as const } : {}),
      };
    }
    const out = this.#node(node, at, stage, compared, enumAsString);
    return { ...out, sql: span(at, out.sql) };
  }

  #node(node: Node, at: At, stage: Stage, compared: boolean, enumAsString: boolean): Typed {
    switch (node.kind) {
      case "lit": {
        const rt = nodeType.get(node) ?? ANY;
        const sqlNodeType = sqlTypeText(node.type);
        if (node.value === null) {
          const base = sqlTypeText(nullable(rt, false).text) || sqlNodeType.replace(/^Nullable\((.*)\)$/, "$1");
          return { sql: `CAST(NULL AS ${typeText(`Nullable(${base})`)})`, rt: nullable(rt, true) };
        }
        if (enumAsString && rt.kind === "enum") {
          return { sql: this.#litParam("String", node.value), rt };
        }
        if (
          rt.kind === "tuple" ||
          rt.kind === "map" ||
          (rt.kind === "array" && (rt.item?.kind === "array" || rt.item?.kind === "map" || rt.item?.kind === "tuple"))
        ) {
          return { sql: this.#compositeLit(node.value, rt), rt };
        }
        const type = slotType(sqlNodeType);
        return { sql: stated(this.#litParam(type, node.value), sqlNodeType, type, compared), rt };
      }
      case "param": {
        const { type, rt } = this.bound.user.get(node.name) ?? defect(node.name);
        return { sql: stated(slot(node.name, type), rt.text, type, compared), rt };
      }
      case "relativeTime": {
        // Now is `_chdf_now`, and each length back from it a parameter of its own, numbered as the plan first meets it.
        const { ns } = node.back;
        let made = this.relative.get(ns);
        if (!made) {
          const name = ns === "0" ? `${RESERVED}now` : `${RESERVED}ago${[...this.relative.keys()].filter((back) => back !== "0").length}`;
          // A length of its own, so that the order of its keys is the same however the plan was read.
          this.relative.set(ns, (made = Object.freeze({ name, type: RELATIVE_TYPE, back: Object.freeze({ kind: "fixed" as const, ns }) })));
        }
        if (node.date === undefined) return { sql: slot(made.name, made.type), rt: INSTANT };
        // As a date: the first in the zone that begins at or after it, which is the day after the date of the instant before it
        // (decision 0069). The zone is a parameter, as every value is (L8).
        const zone = this.#litParam("String", node.date as Canonical);
        return { sql: ["addDays(toDate32(subtractNanoseconds(", slot(made.name, made.type), ", 1), ", zone, "), 1)"], rt: t.Date32.rt };
      }
      case "var":
        return { sql: `${RESERVED}${node.name}`, rt: this.#vars.get(node.name) ?? UNKNOWN };
      case "unary": {
        // isNull() and notNull() of an argument whose type is known, cannot hold NULL and can be made Nullable (a scalar) test it
        // over `toNullable`: the server then tests each row instead of folding the test to a constant by the type, and the text still
        // names what it tests. A constant would drop the argument: a reduction under it would leave no aggregation, and a filter
        // that names no column lets 26.8 without the analyzer read one of its own choosing (experiment E18, decision 0040).
        if (node.op === "IS_NULL" || (node.op === "NOT" && node.arg.kind === "unary" && node.arg.op === "IS_NULL")) {
          const test = node.op === "IS_NULL" ? { node, at } : { node: node.arg as Extract<Node, { kind: "unary" }>, at: this.#child(node, at, "arg") };
          const tested = this.expr(test.node.arg, this.#child(test.node, test.at, "arg"), stage);
          const lifted = !tested.rt.nullable && SCALAR.test(tested.rt.kind);
          const isNull: Frag = ["(", lifted ? ["toNullable(", tested.sql, ")"] : tested.sql, " IS NULL)"];
          return node.op === "IS_NULL" ? { sql: isNull, rt: BOOL, uint8Bool: true } : { sql: ["(NOT ", span(test.at, isNull), ")"], rt: BOOL, uint8Bool: true };
        }
        const arg = this.expr(node.arg, this.#child(node, at, "arg"), stage);
        switch (node.op) {
          case "NOT": return { sql: ["(NOT ", arg.sql, ")"], rt: arg.rt, uint8Bool: true };
          case "NEG": {
            // The server negates a UInt64 and a UInt128 in a signed type of the same width, which wraps. One size up does not.
            const rt = negatedType(arg.rt);
            return { sql: /^UInt(64|128)$/.test(arg.rt.text) ? [`negate(to${rt.text}(`, arg.sql, "))"] : ["negate(", arg.sql, ")"], rt };
          }
          case "ABS": return { sql: ["abs(", arg.sql, ")"], rt: absoluteType(arg.rt) };
          case "IS_NAN": return { sql: ["isNaN(", arg.sql, ")"], rt: nullable(BOOL, arg.rt.nullable), uint8Bool: true };
          case "NAN_TO_NULL": {
            const sql: Frag = let1(
              (x) => (arg.rt.nullable ? ["if(isNaN(", x, "), NULL, ", x, ")"] : ["if(isNaN(", x, "), NULL, toNullable(", x, "))"]),
              arg.sql,
            );
            return { sql, rt: nullable(arg.rt) };
          }
          case "IS_FINITE": return { sql: ["isFinite(", arg.sql, ")"], rt: nullable(BOOL, arg.rt.nullable), uint8Bool: true };
          case "IS_INFINITE": return { sql: ["isInfinite(", arg.sql, ")"], rt: nullable(BOOL, arg.rt.nullable), uint8Bool: true };
          case "FINITE_OR_NULL": {
            const sql: Frag = let1(
              (x) => (arg.rt.nullable ? ["if(isFinite(", x, "), ", x, ", NULL)"] : ["if(isFinite(", x, "), toNullable(", x, "), NULL)"]),
              arg.sql,
            );
            return { sql, rt: nullable(arg.rt) };
          }
          default: return defect(node.op);
        }
      }
      case "case": {
        if (isFillNull(node)) {
          const base = this.expr(node.otherwise!, below(at, "otherwise"), stage);
          const fill = this.expr(node.branches[0]![1], below(at, "branches", 0, 1), stage);
          const common = commonBuiltInType([base.rt, fill.rt], UNKNOWN);
          const unknownCommon = common.kind === "any" || common.text === "";
          if (!unknownCommon && nullable(base.rt, false).text !== nullable(fill.rt, false).text) {
            const baseSql = this.#castFullKey(base.sql, base.rt, nullable(common, base.rt.nullable), base.uint8Bool);
            const fillSql = this.#castFullKey(fill.sql, fill.rt, nullable(common, fill.rt.nullable), fill.uint8Bool);
            return { sql: ["ifNull(", baseSql, ", ", fillSql, ")"], rt: nullable(common, fill.rt.nullable) };
          }
          return { sql: ["ifNull(", base.sql, ", ", fill.sql, ")"], rt: nullable(base.rt, fill.rt.nullable), ...(base.uint8Bool || fill.uint8Bool ? { uint8Bool: true as const } : {}) };
        }
        if (isClamp(node)) {
          const val = this.expr(node.otherwise, below(at, "otherwise"), stage);
          const lo = this.expr(node.branches[0][1], below(at, "branches", 0, 1), stage);
          const hi = this.expr(node.branches[1][1], below(at, "branches", 1, 1), stage);
          if (val.rt.kind === "float" && lo.rt.kind === "float" && hi.rt.kind === "float") {
            const rt = nullable(val.rt, val.rt.nullable || lo.rt.nullable || hi.rt.nullable);
            return { sql: [`arrayMap(${X} -> multiIf((${X} < `, lo.sql, "), ", lo.sql, `, (${X} > `, hi.sql, "), ", hi.sql, `, ${X}), [`, val.sql, "])[1]"], rt };
          }
        }
        const adaptCaseVals = (vals: readonly Typed[], otherwise: Typed | undefined): { readonly branchRt: RType; readonly castVal: (v: Typed) => Frag } => {
          const outRts = [...vals.map((v) => v.rt), ...(otherwise ? [otherwise.rt] : [])];
          const common = commonBuiltInType(outRts, UNKNOWN);
          const branchRt = common.kind === "any" || common.text === "" ? vals[0]!.rt : common;
          const needsCast =
            common.kind !== "any" &&
            common.text !== "" &&
            outRts.some((r) => r.kind !== "any" && r.text !== "" && nullable(r, false).text !== branchRt.text);
          const castVal = (v: Typed): Frag =>
            needsCast && v.rt.kind !== "any" && v.rt.text !== "" && nullable(v.rt, false).text !== branchRt.text
              ? this.#castFullKey(v.sql, v.rt, nullable(branchRt, v.rt.nullable), v.uint8Bool)
              : v.sql;
          return { branchRt, castVal };
        };
        if (isMapValues(node) && !this.#isSimple(node.branches[0]![0].lhs, stage)) {
          const subj = this.expr(node.branches[0]![0].lhs, below(at, "branches", 0, 0, "lhs"), stage, true, true);
          const keys = node.branches.map(([c], i) => this.expr(c.rhs, below(at, "branches", i, 0, "rhs"), stage, true, true));
          const vals = node.branches.map(([, v], i) => this.expr(v, below(at, "branches", i, 1), stage));
          const otherwise = node.otherwise !== null ? this.expr(node.otherwise, below(at, "otherwise"), stage) : undefined;
          const { branchRt, castVal } = adaptCaseVals(vals, otherwise);
          const nulls = otherwise === undefined || otherwise.rt.nullable || vals.some((v) => v.rt.nullable);
          const u8b = vals.some((v) => v.uint8Bool) || otherwise?.uint8Bool;
          const sql = let1((x) => {
            const left: Typed = { sql: x, rt: subj.rt };
            const args: Frag[] = [
              ...keys.flatMap((rhs, i): [Frag, Frag] => {
                const condAt = below(at, "branches", i, 0);
                const beside = decimalCompared("EQ", left, rhs);
                let eq: Frag;
                if (beside) eq = beside;
                else if (left.rt.kind === "enum" && rhs.rt.kind === "enum" && nullable(left.rt, false).text !== nullable(rhs.rt, false).text) {
                  eq = ["(toString(", left.sql, ") = toString(", rhs.sql, "))"];
                } else if ((left.rt.kind === "enum" && rhs.rt.text.startsWith("FixedString")) || (rhs.rt.kind === "enum" && left.rt.text.startsWith("FixedString"))) {
                  const lSql: Frag = left.rt.kind === "enum" ? ["trimRight(toString(", left.sql, "), char(0))"] : ["toString(", left.sql, ")"];
                  const rSql: Frag = rhs.rt.kind === "enum" ? ["trimRight(toString(", rhs.sql, "), char(0))"] : ["toString(", rhs.sql, ")"];
                  eq = ["(", lSql, " = ", rSql, ")"];
                } else {
                  eq = ["(", left.sql, " = ", rhs.sql, ")"];
                }
                return [span(condAt, eq), castVal(vals[i]!)];
              }),
              otherwise ? castVal(otherwise) : "NULL",
            ];
            return ["multiIf(", ...joined(args, ", "), ")"];
          }, subj.sql);
          return { sql, rt: nullable(branchRt, nulls), ...(u8b ? { uint8Bool: true as const } : {}) };
        }
        const pairs = node.branches.map(([c, v], i) => [this.expr(c, below(at, "branches", i, 0), stage), this.expr(v, below(at, "branches", i, 1), stage)] as const);
        const otherwise = node.otherwise !== null ? this.expr(node.otherwise, below(at, "otherwise"), stage) : undefined;
        const { branchRt, castVal } = adaptCaseVals(pairs.map(([, v]) => v), otherwise);
        const nulls = otherwise === undefined || otherwise.rt.nullable || pairs.some(([, v]) => v.rt.nullable);
        const args: Frag[] = [...pairs.flatMap(([c, v]) => [c.sql, castVal(v)]), otherwise ? castVal(otherwise) : "NULL"];
        const u8b = pairs.some(([, v]) => v.uint8Bool) || otherwise?.uint8Bool;
        return { sql: ["multiIf(", ...joined(args, ", "), ")"], rt: nullable(branchRt, nulls), ...(u8b ? { uint8Bool: true as const } : {}) };
      }
      case "at": {
        const base = this.expr(node.base, below(at, "base"), stage);
        const key = this.expr(node.key, below(at, "key"), stage);
        const item = base.rt.item ?? UNKNOWN;
        return {
          sql: let2(
            (x, y) => {
              const k: Frag = key.rt.nullable ? ["assumeNotNull(", y, ")"] : y;
              const lookup: Frag = ["if(mapContains(", x, ", ", k, "), ", item.nullable ? [x, "[", k, "]"] : ["toNullable(", x, "[", k, "])"], ", NULL)"];
              return key.rt.nullable ? ["if(isNull(", y, "), NULL, ", lookup, ")"] : lookup;
            },
            base.sql,
            key.sql,
          ),
          rt: nullable(item),
        };
      }
      case "dictGet": {
        // Parameterize dictionary (fully qualified for L9) and attribute names (L8), and guard nullable keys against ClickHouse Code 349 (decision 0111).
        const info = this.bound.dicts?.get(node);
        if (!info) fail("E-INTERNAL", `Missing resolved dictionary metadata for dictGet(${JSON.stringify(node.dictionary)}, ${JSON.stringify(node.attribute)}).`);
        const dictParam = this.#litParam("String", info.fullName);
        const attrParam = this.#litParam("String", node.attribute);
        const keyTyped = node.keys.map((k, i) => this.expr(k, below(at, "keys", i), stage));
        const defTyped = node.default ? this.expr(node.default, below(at, "default"), stage) : undefined;
        const anyKeyNull = keyTyped.some((k) => k.rt.nullable);
        const attrRt = info.attrRt;
        const outNull = Boolean(attrRt.nullable || node.orNull || anyKeyNull);
        const outRt = nullable(attrRt, outNull);
        const fn = node.orNull ? "dictGetOrNull" : defTyped ? "dictGetOrDefault" : "dictGet";

        const castKey = (frag: Frag, gotRt: RType, expRt: RType, composite: boolean): Frag => {
          if (gotRt.kind === "enum" && expRt.kind === "string") return ["CAST(", frag, " AS String)"];
          if (gotRt.kind === "int" && expRt.kind === "int" && gotRt.text !== expRt.text && (composite || gotRt.signed !== expRt.signed)) {
            return ["CAST(", frag, " AS ", typeText(expRt.text), ")"];
          }
          return frag;
        };
        const defFrag: Frag | undefined = defTyped
          ? defTyped.rt.kind === "int" && attrRt.kind === "int" && defTyped.rt.text !== attrRt.text
            ? ["CAST(", defTyped.sql, " AS ", typeText(attrRt.text), ")"]
            : defTyped.sql
          : undefined;

        const callWith = (keyFrags: readonly Frag[]): Frag => {
          const composite = keyFrags.length > 1;
          const keyArg: Frag = composite
            ? ["tuple(", ...joined(keyFrags.map((f, i) => castKey(f, keyTyped[i]!.rt, info.keyRts[i]!, true)), ", "), ")"]
            : castKey(keyFrags[0]!, keyTyped[0]!.rt, info.keyRts[0]!, false);
          const args: Frag[] = [dictParam, attrParam, keyArg, ...(defFrag !== undefined ? [defFrag] : [])];
          return [`${fn}(`, ...joined(args, ", "), ")"];
        };

        if (!anyKeyNull) {
          return { sql: callWith(keyTyped.map((k) => k.sql)), rt: outRt };
        }

        const wrapResult = (callFrag: Frag): Frag => (node.orNull || attrRt.nullable ? callFrag : ["toNullable(", callFrag, ")"]);
        const nullCast: Frag = ["CAST(NULL AS ", typeText(`Nullable(${attrRt.text})`), ")"];

        if (keyTyped.length === 1) {
          return {
            sql: let1(
              (x) => ["if(isNull(", x, "), ", nullCast, ", ", wrapResult(callWith([["assumeNotNull(", x, ")"]])), ")"],
              keyTyped[0]!.sql,
            ),
            rt: outRt,
          };
        }

        const boundVars: string[] = [];
        const boundInputs: Frag[] = [];
        const nullTests: Frag[] = [];
        const argFrags: Frag[] = keyTyped.map((k, i) => {
          if (!k.rt.nullable) return k.sql;
          let ref: Frag;
          if (canInline(k.sql)) {
            ref = atom(k.sql);
          } else {
            const v = `_chdf_dk${i}`;
            boundVars.push(v);
            boundInputs.push(k.sql);
            ref = v;
          }
          nullTests.push(["isNull(", ref, ")"]);
          return ["assumeNotNull(", ref, ")"];
        });
        const body: Frag = ["if(", anyOf(nullTests), ", ", nullCast, ", ", wrapResult(callWith(argFrags)), ")"];
        const guarded: Frag =
          boundVars.length === 0
            ? body
            : boundVars.length === 1
              ? [`arrayMap(${boundVars[0]} -> `, body, ", [", boundInputs[0]!, "])[1]"]
              : [`arrayMap((${boundVars.join(", ")}) -> `, body, ", ", ...joined(boundInputs.map((b) => ["[", b, "]"]), ", "), ")[1]"];
        return { sql: guarded, rt: outRt };
      }
      case "builtin": {
        const lower = BUILTIN_SQL[node.name as Builtin];
        if (!lower) return defect(node as never);
        // UTF-8 aware (S19, §5.1): `.str` operates by character, `.bytes` by byte. FixedString keeps padding bytes via `substring(x, 1)` (#212).
        const hay = this.expr(node.args[0]!, below(at, "args", 0), stage);
        const text: Frag = /FixedString\(/.test(hay.rt.text) ? ["substring(", hay.sql, ", 1)"] : hay.sql;
        return lower(node, {
          hay,
          text,
          argAt: (i) => this.expr(node.args[i]!, below(at, "args", i), stage),
          expr: (sub, ...path) => this.expr(sub, below(at, ...path), stage),
          litParam: (type, value) => this.#litParam(type, value),
          zeroLit: (rt) => this.#zeroLit(rt),
          floorTime: (x, step, tz) => this.#floorTime(x, step, tz),
          shiftTime: (x, by, forward) => this.#shiftTime(x, by, forward),
          withVar: (name, rt, fn) => {
            const prev = this.#vars.get(name);
            this.#vars.set(name, rt);
            try { return fn(); } finally { if (prev === undefined) this.#vars.delete(name); else this.#vars.set(name, prev); }
          },
          let1,
          letMany: (values, fn) => letN(values, fn),
          castFullKey: (val, from, to, u8b) => this.#castFullKey(val, from, to, u8b),
          joined,
          quoteLabel,
          quote,
          rtFromTypeText,
          isScalarKind: (k) => SCALAR.test(k),
          reserved: RESERVED,
          unknown: UNKNOWN,
        });
      }
      case "geo": {
        const spec = GEO_OPS[node.op];
        const compiled = node.args.map((a, i) => this.expr(a, below(at, "args", i), stage));
        const nullableArgs = compiled.map((c) => c.rt.nullable);
        const anyNull = nullableArgs.some(Boolean);
        const emitted = emitGeoSql(node.op, compiled.map((c) => c.sql), nullableArgs);
        const outRt = SCALAR.test(spec.ret.kind)
          ? nullable(spec.ret, anyNull)
          : spec.ret;
        return emitted.uint8Bool ? { sql: emitted.sql, rt: outRt, uint8Bool: true } : { sql: emitted.sql, rt: outRt };
      }
      case "cast": {
        // A conversion function keeps Nullable whatever `cast_keep_nullable` says, which CAST does not.
        // Widening keeps `to<Type>` / `toDecimalN`; narrowing integers, string-to-typed, float-to-int, and decimal conversions
        // use `accurateCast` so out-of-range values fail loudly rather than wrapping silently (A18).
        const arg = this.expr(node.arg, below(at, "arg"), stage);
        const target = nodeType.get(node);
        const sqlTo = sqlTypeText(node.to);
        const resNull = arg.rt.nullable || (target?.nullable ?? false);
        const wrapNull = (sql: Frag): Frag => (resNull && !arg.rt.nullable ? ["toNullable(", sql, ")"] : sql);
        if (arg.rt.kind === "enum" && sqlTo === "String") return { sql: wrapNull(["toString(", arg.sql, ")"]), rt: nullable(t.String.rt, resNull) };
        if (arg.rt.kind === "decimal" && widenedType(arg.rt).text === sqlTo && !target?.nullable) {
          const rt = widenedType(arg.rt);
          return { sql: [`toDecimal${magnitude(rt) + 1}(`, arg.sql, `, ${u8(rt.scale ?? 0)})`], rt };
        }
        if (/int|float/.test(arg.rt.kind) && widenedType(arg.rt).text === sqlTo && !target?.nullable) {
          const outRt = target?.kind === "h3" ? nullable(target, arg.rt.nullable) : nullable((t as unknown as Record<string, { readonly rt: RType }>)[sqlTo]!.rt, arg.rt.nullable);
          return { sql: [`to${sqlTo}(`, arg.sql, ")"], rt: outRt };
        }
        if (!target) return defect(`cast target ${node.to}`);
        if (arg.rt.kind === "geo" && target.kind === "geo") {
          return arg.rt.geo === target.geo
            ? { sql: arg.sql, rt: target }
            : { sql: ["CAST(", arg.sql, " AS ", typeText(target.text), ")"], rt: target };
        }
        const resRt = nullable(target, resNull);
        if (target.text === "String") {
          const base: Frag = /FixedString\(/.test(arg.rt.text)
            ? ["substring(", arg.sql, ", 1)"]
            : arg.rt.kind === "bool" && arg.uint8Bool
              ? ["toString(toBool(", arg.sql, "))"]
              : ["toString(", arg.sql, ")"];
          return { sql: wrapNull(base), rt: resRt };
        }
        if (target.kind === "float" && arg.rt.kind !== "string") {
          return { sql: wrapNull([`to${target.text}(`, arg.sql, ")"]), rt: resRt };
        }
        if (arg.rt.text === target.text) {
          if (target.kind === "bool" && arg.uint8Bool) return { sql: wrapNull(["toBool(", arg.sql, ")"]), rt: resRt };
          return { sql: resNull && !arg.rt.nullable ? ["toNullable(", arg.sql, ")"] : arg.sql, rt: resRt };
        }
        if ((arg.rt.kind === "date" || arg.rt.kind === "time") && target.text === "Date32") {
          return { sql: wrapNull(["toDate32(", arg.sql, ")"]), rt: resRt };
        }
        const guardNullable = (expr: Frag, build: (nn: Frag) => Frag): Frag => {
          const out = let1(
            (x) => (arg.rt.nullable ? ["if(isNull(", x, "), NULL, ", build(["assumeNotNull(", x, ")"]), ")"] : build(x)),
            expr,
          );
          return arg.rt.nullable ? out : wrapNull(out);
        };
        if (arg.rt.kind === "date" && target.kind === "time") {
          const tzSlot = this.#litParam("String", zoneOf(target)!);
          const d32Expr: Frag = arg.rt.text === "Date32" ? arg.sql : ["toDate32(", arg.sql, ")"];
          if (target.text.startsWith("DateTime64")) {
            const tp = target.precision ?? 0;
            if (tp < 9 || arg.rt.text === "Date") {
              return { sql: wrapNull(["toDateTime64(", d32Expr, `, ${tp}, `, tzSlot, ")"]), rt: resRt };
            }
            const msg = this.#litParam("String", "Timestamp is out of range for DateTime64(9)");
            return {
              sql: guardNullable(arg.sql, (nn) => [
                "toDateTime64(if(throwIf(toInt64(toDateTime64(",
                nn,
                ", 0, ",
                tzSlot,
                ")) > 9223372036, ",
                msg,
                "), toDate32(0), ",
                nn,
                "), 9, ",
                tzSlot,
                ")",
              ]),
              rt: resRt,
            };
          }
          const msg = this.#litParam("String", "Timestamp is out of range for DateTime");
          const secExpr: Frag = ["toInt64(toDateTime64(toDate32(", arg.sql, "), 0, ", tzSlot, "))"];
          return {
            sql: guardNullable(secExpr, (nn) => [
              "toDateTime(if(throwIf(",
              nn,
              " < 0 OR ",
              nn,
              " > 4294967295, ",
              msg,
              "), toInt64(0), ",
              nn,
              "), ",
              tzSlot,
              ")",
            ]),
            rt: resRt,
          };
        }
        if (arg.rt.kind === "time" && target.kind === "time") {
          const fp = arg.rt.precision ?? 0;
          const tp = target.precision ?? 0;
          const from64 = arg.rt.text.startsWith("DateTime64");
          const to64 = target.text.startsWith("DateTime64");
          const toTz = zoneOf(target);
          const tzArgs: Frag[] = toTz !== undefined ? [", ", this.#litParam("String", toTz)] : [];
          if (from64 === to64 && fp === tp && toTz !== undefined) {
            return { sql: wrapNull(["toTimeZone(", arg.sql, ", ", this.#litParam("String", toTz), ")"]), rt: resRt };
          }
          if (!to64) {
            const msg = this.#litParam("String", "Timestamp is out of range for DateTime");
            return {
              sql: guardNullable(arg.sql, (nn) => [
                "toDateTime(if(throwIf(reinterpretAsInt64(",
                nn,
                ") < 0 OR reinterpretAsInt64(",
                nn,
                ") > 4294967295, ",
                msg,
                "), toInt64(0), reinterpretAsInt64(",
                nn,
                "))",
                ...tzArgs,
                ")",
              ]),
              rt: resRt,
            };
          }
          if (tp < 9 || !from64 || fp === 9) {
            return { sql: wrapNull(["toDateTime64(", arg.sql, `, ${tp}`, ...tzArgs, ")"]), rt: resRt };
          }
          const maxTicks = (9223372036854775807n / 10n ** BigInt(9 - fp)).toString();
          const fromTz = zoneOf(arg.rt);
          const zeroSrc: Frag = fromTz !== undefined ? [`toDateTime64(0, ${fp}, `, this.#litParam("String", fromTz), ")"] : `toDateTime64(0, ${fp})`;
          const msg = this.#litParam("String", "Timestamp is out of range for DateTime64(9)");
          return {
            sql: guardNullable(arg.sql, (nn) => [
              `toDateTime64(if(throwIf(reinterpretAsInt64(`,
              nn,
              `) > ${maxTicks}, `,
              msg,
              "), ",
              zeroSrc,
              ", ",
              nn,
              ")",
              `, 9`,
              ...tzArgs,
              ")",
            ]),
            rt: resRt,
          };
        }
        const escapeType = (s: string): string => s.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
        const innerType = escapeType(typeText(target.text));
        // On ClickHouse 26.8, `accurateCast(Nullable(T), 'Nullable(U)')` both reads hidden garbage stored under NULL bits
        // (failing Code 70 on a NULL row!) and silently returns NULL for unparseable `Nullable(String)` values. Guard every
        // nullable accurateCast with `if(isNull(x), NULL, accurateCast(ifNull(x, zero), 'U'))` via `let1` so NULL rows never
        // inspect hidden data and invalid non-NULL values always fail loudly on every ClickHouse version.
        if (arg.rt.nullable) {
          const fallback =
            arg.rt.kind === "string"
              ? target.kind === "uuid" ? "toString(toUUIDOrZero(toString(0)))"
              : target.kind === "ip" ? (target.text === "IPv4" ? "toString(toIPv4(0))" : "toString(toIPv6OrZero(toString(0)))")
              : "toString(0)"
            : arg.rt.kind === "decimal" ? constant(0, arg.rt)
            : arg.rt.kind === "bool" ? "toBool(0)"
            : `to${arg.rt.text}(0)`;
          return { sql: let1((x) => ["if(isNull(", x, "), NULL, accurateCast(ifNull(", x, `, ${fallback}), '${innerType}'))`], arg.sql), rt: resRt };
        }
        if (resNull) return { sql: ["toNullable(accurateCast(", arg.sql, `, '${innerType}'))`], rt: resRt };
        return { sql: ["accurateCast(", arg.sql, `, '${innerType}')`], rt: resRt };
      }
      case "decimalDiv": {
        const num = this.expr(node.num, this.#child(node, at, "num"), stage);
        const den = this.expr(node.den, this.#child(node, at, "den"), stage);
        const rt = quotientType(num.rt, den.rt);
        return { sql: quotient(num, den, node.scale, node.rounding === "truncate", magnitude(rt) > 127 ? 256 : 128), rt };
      }
      case "bin":
        return this.#bin(node, at, stage);
      case "in": {
        // The `or` of `eq` over the list (S27). The empty list holds nothing, NULL included: the server's `IN` of an empty
        // bound list is NULL for a NULL value, so beside a value that can be NULL a NULL value is asked whether the list is empty (`guarded`).
        // With `transform_null_in = 1`, `NULL IN (non-empty)` would evaluate to `false` unless `(isNull(x) AND NULL)` is ORed in (#145).
        const arg = this.expr(node.arg, below(at, "arg"), stage, true);
        const simple = this.#isSimple(node.arg, stage);
        const first = node.values[0];
        const itemTupNull = node.values.some((v) => {
          const r = nodeType.get(v);
          return r !== undefined && tupleHasNullable(r);
        });
        const tupNull = tupleHasNullable(arg.rt) || itemTupNull;
        const compositeFloat = arg.rt.kind !== "float" && containsFloat(arg.rt);
        if (first?.kind === "param" && first.many) {
          const list = this.expr(first, below(at, "values", 0), stage, true).sql;
          if (compositeFloat || tupNull) {
            if (!tupNull && !arg.rt.nullable) {
              const exists = (x: Frag): Frag => ["arrayExists(_chdf_e -> (", x, " = _chdf_e), ", list, ")"];
              return { sql: simple ? exists(arg.sql) : let1(exists, arg.sql), rt: BOOL, uint8Bool: true };
            }
            const exists3 = (x: Frag): Frag => [
              "if(arrayExists(_chdf_e -> ifNull((", x, " = _chdf_e), 0), ", list,
              "), toUInt8(1), if(arrayExists(_chdf_e -> isNull((", x, " = _chdf_e)), ", list,
              "), NULL, toUInt8(0)))",
            ];
            return { sql: simple ? exists3(arg.sql) : let1(exists3, arg.sql), rt: nullable(BOOL, true), uint8Bool: true };
          }
          return { sql: guarded(arg, list, simple), rt: nullable(BOOL, arg.rt.nullable), uint8Bool: true };
        }
        // The empty written list is written as a bound one is: a parameter of the printer's own, typed as a bound list beside this
        // argument would be, sent empty. So the text names the argument, as every isIn does, and is no constant: a constant would drop
        // the argument (a reduction under it, a column a filter reads) and is a position as a key (experiment E18, decision 0040).
        const enumIn = arg.rt.kind === "enum";
        if (node.values.length === 0) {
          if (arg.rt.kind === "any" || arg.rt.text === "") return defect("an empty list beside an argument of no known type");
          const type = enumIn ? "Array(String)" : slotType(`Array(${nullable(arg.rt, false).text})`);
          const list = this.#litParam(type, [] as unknown as Canonical);
          return { sql: guarded(arg, list, simple), rt: nullable(BOOL, arg.rt.nullable), uint8Bool: true };
        }
        const float = arg.rt.kind === "float";
        // Composite floats (Array/Tuple/Map containing Float32/Float64) hash -0 vs +0 by raw bytes in 26.8 IN (H-17), and
        // Tuple(Nullable(...)) IN depends on transform_null_in instead of 3-valued OR-of-eq (H-13, S27, L9): expand both
        // to parenthesized binary OR trees of `=` so ClickHouse never rewrites them back to IN (#130).
        const eqExpand = compositeFloat || tupNull;
        const needsEq = (v: Node, vRt: RType): boolean => {
          if (eqExpand) return true;
          if (float && v.kind !== "lit") return true;
          if (float && vRt.kind === "int" && v.kind === "lit" && /^-?0$/.test(String(v.value))) return true;
          if (decimalCompared("EQ", arg, { sql: "", rt: vRt }) !== undefined) return true;
          if (arg.rt.kind === "ip" && vRt.kind === "ip" && nullable(arg.rt, false).text !== nullable(vRt, false).text) return true;
          if (arg.rt.kind === "enum" && vRt.kind === "enum" && nullable(arg.rt, false).text !== nullable(vRt, false).text) return true;
          if ((arg.rt.text.startsWith("FixedString") || vRt.text.startsWith("FixedString")) && nullable(arg.rt, false).text !== nullable(vRt, false).text) return true;
          if (arg.rt.kind === "tuple" && vRt.kind === "tuple" && nullable(arg.rt, false).text !== nullable(vRt, false).text) return true;
          return false;
        };
        const pairEq = (a: Typed, b: Typed): Frag => {
          const beside = decimalCompared("EQ", a, b);
          if (beside) return beside;
          if (a.rt.kind === "ip" && b.rt.kind === "ip" && nullable(a.rt, false).text !== nullable(b.rt, false).text) {
            const lSql: Frag = a.rt.text === "IPv4" ? ["toIPv6(", a.sql, ")"] : a.sql;
            const rSql: Frag = b.rt.text === "IPv4" ? ["toIPv6(", b.sql, ")"] : b.sql;
            return ["(", lSql, " = ", rSql, ")"];
          }
          if (a.rt.kind === "enum" && b.rt.kind === "enum" && nullable(a.rt, false).text !== nullable(b.rt, false).text) {
            return ["(toString(", a.sql, ") = toString(", b.sql, "))"];
          }
          if ((a.rt.text.startsWith("FixedString") || b.rt.text.startsWith("FixedString")) && nullable(a.rt, false).text !== nullable(b.rt, false).text) {
            const lSql: Frag = a.rt.text.startsWith("FixedString") || a.rt.kind === "enum" ? ["trimRight(toString(", a.sql, "), char(0))"] : a.sql;
            const rSql: Frag = b.rt.text.startsWith("FixedString") || b.rt.kind === "enum" ? ["trimRight(toString(", b.sql, "), char(0))"] : b.sql;
            return ["(", lSql, " = ", rSql, ")"];
          }
          return ["(", a.sql, " = ", b.sql, ")"];
        };
        // A zero is both zeros, where the server's `IN` tells them apart: beside a float a written zero is followed by the other one.
        const zeros = new Set(node.values.flatMap((v) => (v.kind === "lit" && /^-?0$/.test(String(v.value)) ? [String(v.value)] : [])));
        const inItems: (readonly [Node, At])[] = [];
        const extraItems: (readonly [Node, At])[] = [];
        for (let i = 0; i < node.values.length; i++) {
          const v = node.values[i]!;
          const where = below(at, "values", i);
          const vRt = nodeType.get(v) ?? arg.rt;
          if (needsEq(v, vRt)) {
            extraItems.push([v, where]);
            continue;
          }
          const twin = float && v.kind === "lit" && /^-?0$/.test(String(v.value)) ? (v.value === "0" ? "-0" : "0") : undefined;
          if (!twin || zeros.has(twin)) {
            inItems.push([v, where]);
          } else {
            zeros.add(twin);
            inItems.push([v, where], [{ kind: "lit", type: arg.rt.text, value: twin }, where]);
          }
        }
        const reuse = !simple && (arg.rt.nullable || (inItems.length > 0 && extraItems.length > 0) || extraItems.length > 1);
        const litSqls = inItems.map(([v, where]) => this.expr(v, where, stage, true, enumIn).sql);
        const extraTyped = extraItems.map(([v, where]) => this.expr(v, where, stage, true, enumIn));
        const buildIn = (argX: Frag): Frag => {
          const terms: Frag[] = litSqls.length ? [["(", argX, " IN (", ...joined(litSqls, ", "), "))"]] : [];
          // Beside a float, an entry that is not a literal, or any cross-type S27 pair, lowers to a binary OR chain of
          // exact equality so ClickHouse never rewrites 3+ OR terms back to IN (#130).
          const left: Typed = { sql: argX, rt: arg.rt, ...(arg.uint8Bool ? { uint8Bool: true as const } : {}) };
          for (const rhs of extraTyped) terms.push(pairEq(left, rhs));
          const combined = terms.reduce((all, term) => ["(", all, " OR ", term, ")"]);
          return arg.rt.nullable ? ["(", combined, " OR (isNull(", argX, ") AND NULL))"] : combined;
        };
        const rt = arg.rt.nullable || tupNull ? nullable(BOOL, true) : BOOL;
        return { sql: reuse ? let1(buildIn, arg.sql) : buildIn(arg.sql), rt, uint8Bool: true };
      }
      case "agg":
        return this.#agg(node, at, stage);
      // A type stated is not converted (§5.5): the argument as it is, typed as stated.
      case "as": {
        const inner = this.expr(node.arg, below(at, "arg"), stage, compared);
        const rt = nodeType.get(node)!;
        return { sql: inner.sql, rt, ...(rt.kind === "bool" && inner.uint8Bool ? { uint8Bool: true as const } : {}) };
      }
      // A server function by its name, which pass 1 classified (§3.1 rule 8) and the grammar holds here again; an aggregate is one
      // of the stage it stands in, as a kernel is.
      case "window": {
        // Every reduction of the body, closed by the window's clause: over the rows of its partition, a NULL key one partition
        // and a float key by what it means (S5, S17).
        const { scope } = node;
        stage.windowed = true;
        const by = scope.by.map((key, i) => this.expr(key, below(at, "scope", "by", i), stage));
        const timed = scope.kind === "roll" && scope.frame.kind === "time";
        const on = timed ? this.expr(scope.frame.on, below(at, "scope", "frame", "on"), stage) : undefined;
        const partKeys: Frag[] = by.map((key) => identity(key.sql, key.rt));
        // On 26.8 raw Nullable RANGE frames leak non-NULL rows into NULL's frame; isolating via isNull(on) matches S3/S17 on all versions (decision 0087).
        if (on?.rt.nullable) partKeys.push(["isNull(", on.sql, ")"]);
        const partition: Frag[] = partKeys.length ? ["PARTITION BY ", ...joined(partKeys, ", ")] : [];
        let ordered: Frag[];
        if (timed && scope.kind === "roll" && scope.frame.kind === "time") {
          const onRt = on!.rt;
          const isDate = onRt.kind === "date";
          const tickNs = isDate ? 86_400_000_000_000n : 10n ** BigInt(9 - (onRt.precision ?? 0));
          const backNs = BigInt(scope.frame.length.ns);
          const backOffset = backNs === 0n ? 0n : scope.frame.closed === "both" ? backNs / tickNs : (backNs - 1n) / tickNs;
          const fwdNs = scope.frame.following ? BigInt(scope.frame.following.ns) : 0n;
          const fwdOffset = fwdNs / tickNs;
          const rawTicks: Frag = isDate
            ? ["toInt32(", on!.sql, ")"]
            : onRt.text.startsWith("DateTime64")
              ? ["reinterpretAsInt64(", on!.sql, ")"]
              : ["toInt64(toUInt32(", on!.sql, "))"];
          const tickExpr: Frag = onRt.nullable ? ["ifNull(", rawTicks, isDate ? ", toInt32(0))" : ", toInt64(0))"] : rawTicks;
          const lowerBound = backNs === 0n ? "CURRENT ROW" : `${backOffset} PRECEDING`;
          const upperBound = scope.frame.following !== undefined ? `${fwdOffset} FOLLOWING` : "CURRENT ROW";
          ordered = [partKeys.length ? " " : "", "ORDER BY ", tickExpr, ` ASC NULLS LAST RANGE BETWEEN ${lowerBound} AND ${upperBound}`];
        } else {
          // `cum` and a window of rows: the rows of the partition in its order, which pass 1 held to be total (S1), from the first or
          // from n − 1 rows back, to the row itself or `following` rows ahead (#254, #255, decision 0193). A frame of rows is the frame of values: no row has a peer.
          const order = scope.kind === "cum" ? scope.orderBy : scope.kind === "roll" && scope.frame.kind === "rows" ? scope.frame.orderBy : null;
          const path = scope.kind === "cum" ? ["scope", "orderBy"] : ["scope", "frame", "orderBy"];
          const back = scope.kind === "roll" && scope.frame.kind === "rows" ? `${scope.frame.n - 1} PRECEDING` : "UNBOUNDED PRECEDING";
          const fwd = scope.kind === "roll" && scope.frame.kind === "rows" && scope.frame.following !== undefined ? `${scope.frame.following} FOLLOWING` : "CURRENT ROW";
          ordered = order
            ? [partKeys.length ? " " : "", "ORDER BY ", ...joined(order.map((key, i): Frag => [this.expr(key.expr, below(at, ...path, i, "expr"), stage).sql, sortSuffix(key)]), ", "), ` ROWS BETWEEN ${back} AND ${fwd}`]
            : [];
        }
        const clause: Frag = [...partition, ...ordered];
        const made = placed(node.body);
        const was = this.#joint;
        this.#joint = scope.support === "joint" && made.length > 1 ? this.#sample(made, below(at, "body"), stage) : undefined;
        try {
          const body = this.expr(node.body, below(at, "body"), stage);
          const u8b = body.uint8Bool ? { uint8Bool: true as const } : {};
          if (scope.kind !== "roll") return { sql: new Windowed(body.sql, clause), rt: body.rt, ...u8b };
          if (body.rt.kind === "array" || body.rt.kind === "map" || (body.rt.kind === "opaque" && !body.rt.nullable)) {
            return notYet(
              `Compiling roll() on ${body.rt.text || body.rt.kind}`,
              "ClickHouse cannot make an Array, Map, or non-nullable opaque type NULL below minPeriods or on a NULL time key; use over() or cum() instead.",
            );
          }
          // A rolling window is NULL below minPeriods values of its joint sample, whatever the support (S21), and NULL for rows
          // with NULL time column (decision 0087), and NULL can stand in it either way (§5.3).
          if (scope.minPeriods === 0) {
            const out: Frag = on?.rt.nullable
              ? ["if(isNull(", on.sql, "), NULL, ", body.sql, ")"]
              : body.rt.nullable && body.rt.kind !== "any" ? body.sql : ["toNullable(", body.sql, ")"];
            return { sql: new Windowed(out, clause), rt: nullable(body.rt), ...u8b };
          }
          const sample = this.#sample(made, below(at, "body"), stage);
          const counted: Frag = sample ? [CALL, "countIf(", sample, ")", OVER] : [CALL, "count()", OVER];
          const cond: Frag = on?.rt.nullable
            ? ["(NOT isNull(", on.sql, ")) AND (", counted, ` >= ${scope.minPeriods})`]
            : [counted, ` >= ${scope.minPeriods}`];
          return { sql: new Windowed(["if(", cond, ", ", body.sql, ", NULL)"], clause), rt: nullable(body.rt), ...u8b };
        } finally {
          this.#joint = was;
        }
      }
      case "shift": {
        stage.windowed = true;
        const arg = this.expr(node.arg, below(at, "arg"), stage);
        const by = node.by.map((key, i) => this.expr(key, below(at, "by", i), stage));
        const partition: Frag[] = by.length ? ["PARTITION BY ", ...joined(by.map((key) => identity(key.sql, key.rt)), ", ")] : [];
        const ordered: Frag[] = [
          by.length ? " " : "",
          "ORDER BY ",
          ...joined(
            node.orderBy.map((key, i): Frag => [
              this.expr(key.expr, below(at, "orderBy", i, "expr"), stage).sql,
              sortSuffix(key),
            ]),
            ", ",
          ),
          " ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING",
        ];
        const argNull: Frag = arg.rt.nullable && arg.rt.kind !== "any" ? arg.sql : ["toNullable(", arg.sql, ")"];
        const fn = node.n >= 0 ? "lagInFrame" : "leadInFrame";
        const offset = Math.abs(node.n);
        return { sql: [fn, "(", argNull, `, ${offset}, NULL) OVER (`, ...partition, ...ordered, ")"], rt: nullable(arg.rt), ...(arg.uint8Bool ? { uint8Bool: true as const } : {}) };
      }
      case "call":
      case "aggCall": {
        const paramList: Frag[] = node.params.length
          ? ["(", ...joined(node.params.map((part, i) => this.expr(part, below(at, "params", i), stage).sql), ", "), ")"]
          : [];
        const typedArgs = node.args.map((part, i) => this.expr(part, below(at, "args", i), stage));
        let outRt: RType = UNKNOWN;
        if (node.kind === "call" && node.fn === "tuple" && typedArgs.length > 0 && typedArgs.every((a) => a.rt.kind !== "any" && a.rt.text)) {
          const elemTexts = typedArgs.map((a) => (a.rt.nullable ? `Nullable(${a.rt.text})` : a.rt.text));
          outRt = { kind: "tuple", text: `Tuple(${elemTexts.join(", ")})`, nullable: false, elements: Object.freeze(typedArgs.map((a) => a.rt)) };
        }
        return {
          sql: [
            ...(node.kind === "aggCall" ? [CALL] : []),
            fnName(node.fn),
            ...paramList,
            "(",
            ...joined(typedArgs.map((a) => a.sql), ", "),
            ")",
            ...(node.kind === "aggCall" ? [OVER] : []),
          ],
          rt: outRt,
        };
      }
      // The program's own text as written, each interpolation in parentheses, and the whole in parentheses: a fragment is one operand.
      case "raw":
        return { sql: ["(", ...node.parts.map((part, i) => (typeof part === "string" ? part : ["(", this.expr(part, below(at, "parts", i), stage).sql, ")"])), ")"], rt: UNKNOWN };
      case "subquery": {
        const subAt = below(at, "plan");
        return this.#withSubStage(node.plan, subAt, (initial, rootAt) => {
          let subStage = initial;
          const col = subStage.cols[0]!;
          let outUint8Bool = col.uint8Bool;
          if (!col.measure && SCALAR.test(col.rt.kind) && col.rt.text) {
            if (subStage.sealed) subStage = this.#close(subStage, rootAt);
            const wrapped = subStage.cols[0]!;
            subStage.cols = [{
              ...wrapped,
              sql: ["CAST(", this.#value(wrapped, subStage), ` AS Nullable(${typeText(col.rt.text)}))`],
              size: wrapped.size + 1,
            }];
            outUint8Bool = undefined;
          }
          return {
            sql: new Isolated(["(", this.#print(subStage, true), ")"]),
            rt: nullable(col.rt, true),
            ...(outUint8Bool ? { uint8Bool: true as const } : {}),
          };
        });
      }
      case "inSubquery":
        return this.#inSubquery(node, at, stage, false);
      default:
        return defect(node.kind);
    }
  }

  /**
   * Lower `col.isIn(singleColFrame)` using ClickHouse hash `Set` `IN` (ADR 0235, revising decision 0224's `groupUniqArray` scan):
   * - Filter context (`filter2vl = true`, strictly positive 2VL positions): emits `(isNotNull(x) AND (x IN (<nonNullSub>)))`
   *   (with `assumeNotNull` only when `adaptLhs` or float `isNaN` guards apply), enabling `MergeTree` primary-key granule pruning
   *   and `O(1)` `Set` lookup without wrapping `x` in `arrayMap`.
   * - Expression context (`filter2vl = false`, 3VL `.assign`/`SELECT`/`when`/`notIn`/`OR`/`NOT`): hoists the filtered non-NULL
   *   subquery once into a stage-level CTE `_chdf_isN` (preserving L13 linear size), then checks
   *   `if(isNull(x), if(isNotNull((SELECT toUInt8(1) FROM _chdf_isN LIMIT 1)), NULL, toUInt8(0)), toUInt8(argX IN _chdf_isN))`,
   *   preserving exact S27 empty-set (`false` for `NULL`), non-empty `NULL` (even under `transform_null_in = 1`), and `NaN` semantics (L9).
   */
  #inSubquery(node: Extract<Node, { kind: "inSubquery" }>, at: At, stage: Stage, filter2vl: boolean): Typed {
    const lhs = this.expr(node.arg, below(at, "arg"), stage);
    const subAt = below(at, "plan");
    const useCte = lhs.rt.nullable && !filter2vl;
    const setId = useCte ? this.#stages++ : 0;
    const ivCol = `${RESERVED}iv`;
    const cteName = `${RESERVED}is${setId}`;
    const { subSql, floatPair, colRt, rootAt: subRootAt } = this.#withSubStage(node.plan, subAt, (initial, rootAt) => {
      let subStage = initial;
      const col = subStage.cols[0]!;
      const hasFloat = lhs.rt.kind === "float" || col.rt.kind === "float";
      const needToStr =
        (lhs.rt.kind === "enum" && col.rt.kind !== "enum") ||
        (lhs.rt.kind !== "enum" && col.rt.kind === "enum") ||
        (lhs.rt.kind === "enum" && col.rt.kind === "enum" && nullable(lhs.rt, false).text !== nullable(col.rt, false).text);
      const needTrimFixed =
        (lhs.rt.text.startsWith("FixedString") || col.rt.text.startsWith("FixedString")) &&
        nullable(lhs.rt, false).text !== nullable(col.rt, false).text;
      const needIp6 = lhs.rt.kind === "ip" && col.rt.kind === "ip" && nullable(lhs.rt, false).text !== nullable(col.rt, false).text;
      const needSubTransform =
        col.rt.nullable ||
        (hasFloat && col.rt.kind === "float") ||
        (needToStr && col.rt.kind === "enum") ||
        (needTrimFixed && col.rt.text.startsWith("FixedString")) ||
        (needIp6 && col.rt.text === "IPv4");
      if (needSubTransform) {
        if (subStage.sealed || subStage.group || subStage.limit || subStage.limitBy || subStage.distinct || subStage.having.length || subStage.windowed) {
          subStage = this.#close(subStage, rootAt);
        }
        const inner = subStage.cols[0]!;
        const val = this.#value(inner, subStage);
        // Unwrap plain column-ref Span(s) emitted by a later select() so pushing isNotNull onto an earlier filter() WHERE keeps monotonic source-map ownership.
        let innerVal: Frag = val;
        while (true) {
          if (innerVal instanceof Span) innerVal = innerVal.body;
          else if (Array.isArray(innerVal) && innerVal.length === 1) innerVal = innerVal[0]!;
          else break;
        }
        const bareVal: Frag = innerVal instanceof Ref ? innerVal : val;
        if (inner.rt.nullable) {
          subStage.where.push({ at: subStage.where.at(-1)?.at ?? at, sql: ["isNotNull(", bareVal, ")"] });
        }
        const valNn: Frag = inner.rt.nullable ? ["assumeNotNull(", val, ")"] : val;
        let nextSql: Frag | undefined;
        if (hasFloat && inner.rt.kind === "float") nextSql = identity(valNn, nullable(inner.rt, false));
        else if (needTrimFixed && inner.rt.text.startsWith("FixedString")) nextSql = ["trimRight(toString(", valNn, "), char(0))"];
        else if (needToStr && inner.rt.kind === "enum") nextSql = needTrimFixed ? ["trimRight(toString(", valNn, "), char(0))"] : ["toString(", valNn, ")"];
        else if (needIp6 && inner.rt.text === "IPv4") nextSql = ["toIPv6(", valNn, ")"];
        else if (inner.rt.nullable) nextSql = valNn;
        if (nextSql !== undefined) {
          subStage.cols = [{ ...inner, sql: nextSql, size: inner.size + 1 }];
        }
      }
      if (useCte) {
        const cteSql = span(rootAt, this.#print(subStage, true, () => ivCol));
        (stage.ctes ??= []).push({ name: cteName, sql: cteSql });
        return { subSql: cteName as Frag, floatPair: hasFloat, colRt: col.rt, rootAt };
      }
      const printed = new Isolated(["(", this.#print(subStage, true), ")"]);
      return {
        subSql: printed as Frag,
        floatPair: hasFloat,
        colRt: col.rt,
        rootAt,
      };
    });
    const needToStr =
      (lhs.rt.kind === "enum" && colRt.kind !== "enum") ||
      (lhs.rt.kind !== "enum" && colRt.kind === "enum") ||
      (lhs.rt.kind === "enum" && colRt.kind === "enum" && nullable(lhs.rt, false).text !== nullable(colRt, false).text);
    const needTrimFixed =
      (lhs.rt.text.startsWith("FixedString") || colRt.text.startsWith("FixedString")) &&
      nullable(lhs.rt, false).text !== nullable(colRt, false).text;
    const needIp6 = lhs.rt.kind === "ip" && colRt.kind === "ip" && nullable(lhs.rt, false).text !== nullable(colRt, false).text;
    const needAdapt =
      (floatPair && lhs.rt.kind === "float") ||
      (needTrimFixed && lhs.rt.text.startsWith("FixedString")) ||
      (needToStr && lhs.rt.kind === "enum") ||
      (needIp6 && lhs.rt.text === "IPv4");
    const adaptLhs = (x: Frag): Frag => {
      if (floatPair && lhs.rt.kind === "float") return identity(x, lhs.rt);
      if (needTrimFixed && lhs.rt.text.startsWith("FixedString")) return ["trimRight(toString(", x, "), char(0))"];
      if (needToStr && lhs.rt.kind === "enum") return needTrimFixed ? ["trimRight(toString(", x, "), char(0))"] : ["toString(", x, ")"];
      if (needIp6 && lhs.rt.text === "IPv4") return ["toIPv6(", x, ")"];
      return x;
    };
    if (lhs.rt.nullable) {
      if (filter2vl) {
        const build2vl = (x: Frag): Frag => {
          if (!needAdapt) return ["(isNotNull(", x, ") AND (", x, " IN ", subSql, "))"];
          const xNn: Frag = ["assumeNotNull(", x, ")"];
          const test: Frag = ["(", adaptLhs(xNn), " IN ", subSql, ")"];
          const body: Frag = lhs.rt.kind === "float" ? ["if(isNaN(", xNn, "), 0, ", test, ")"] : test;
          return ["(isNotNull(", x, ") AND ", body, ")"];
        };
        return {
          sql: this.#isSimple(node.arg, stage) ? build2vl(lhs.sql) : let1(build2vl, lhs.sql),
          rt: BOOL,
          uint8Bool: true,
        };
      }
      // 3VL expression context: single-emit stage CTE `_chdf_isN` gives O(1) hash `Set` lookup and O(1) LIMIT-1 emptiness check (L9, L13, S27).
      const hasAny: Frag = new Isolated(["isNotNull((", span(subRootAt, `SELECT toUInt8(1) FROM ${cteName} LIMIT 1`), "))"]);
      const build3vl = (x: Frag): Frag => {
        const xNn: Frag = ["assumeNotNull(", x, ")"];
        const hit: Frag = ["toUInt8((", adaptLhs(xNn), " IN ", subSql, "))"];
        const nonNull: Frag = lhs.rt.kind === "float" ? ["if(isNaN(", xNn, "), toUInt8(0), ", hit, ")"] : hit;
        return ["if(isNull(", x, "), if(", hasAny, ", NULL, toUInt8(0)), ", nonNull, ")"];
      };
      return {
        sql: let1(build3vl, lhs.sql),
        rt: nullable(BOOL, true),
        uint8Bool: true,
      };
    }
    const buildIn = (x: Frag): Frag => {
      const argX = adaptLhs(x);
      let expr: Frag = ["(", argX, " IN ", subSql, ")"];
      if (lhs.rt.kind === "float") expr = ["if(isNaN(", x, "), 0, ", expr, ")"];
      return expr;
    };
    return {
      sql: let1(buildIn, lhs.sql),
      rt: BOOL,
      uint8Bool: true,
    };
  }

  #withSubStage<T>(plan: PlanNode, subAt: At, fn: (subStage: Stage, rootAt: At) => T): T {
    const prevOrigin = this.#origin;
    const prevLive = this.#live;
    const prevJoint = this.#joint;
    const prevExtracted = this.#extracted;
    const prevAggPlanAt = this.#aggPlanAt;
    const prevVars = [...this.#vars];
    this.#origin = new Map();
    this.#live = undefined;
    this.#joint = undefined;
    this.#extracted = undefined;
    this.#aggPlanAt = undefined;
    this.#vars.clear();
    try {
      const rootAt: At = { place: subAt.place, verb: lengthOf(plan) - 1 };
      const subStage = this.#stage(plan, rootAt);
      return fn(subStage, rootAt);
    } finally {
      this.#origin = prevOrigin;
      this.#live = prevLive;
      this.#joint = prevJoint;
      this.#extracted = prevExtracted;
      this.#aggPlanAt = prevAggPlanAt;
      this.#vars.clear();
      for (const [k, v] of prevVars) this.#vars.set(k, v);
    }
  }

  #bin(node: Extract<Node, { kind: "bin" }>, at: At, stage: Stage): Typed {
    // `between`/`inRange` over a compound expression writes the operand once via `let1` so nesting stays linear (L13),
    // while leaving plain table columns un-wrapped for primary-key index pruning.
    if (isBetween(node) && !this.#isSimple(node.lhs.lhs, stage)) {
      const lhsAt = this.#child(node, at, "lhs");
      const rhsAt = this.#child(node, at, "rhs");
      const val = this.expr(node.lhs.lhs, below(lhsAt, "lhs"), stage, true);
      const lo = this.expr(node.lhs.rhs, below(lhsAt, "rhs"), stage, true);
      const hi = this.expr(node.rhs.rhs, below(rhsAt, "rhs"), stage, true);
      const lop = node.lhs.op as "GTE" | "GT";
      const rop = node.rhs.op as "LTE" | "LT";
      return {
        sql: let1((x) => {
          const ref: Typed = { sql: x, rt: val.rt };
          const lower = decimalCompared(lop, ref, lo) ?? ["(", x, lop === "GTE" ? " >= " : " > ", lo.sql, ")"];
          const upper = decimalCompared(rop, ref, hi) ?? ["(", x, rop === "LTE" ? " <= " : " < ", hi.sql, ")"];
          return ["(", span(lhsAt, lower), " AND ", span(rhsAt, upper), ")"];
        }, val.sql),
        rt: nullable(BOOL, val.rt.nullable || lo.rt.nullable || hi.rt.nullable),
        uint8Bool: true,
      };
    }
    const compared = /^(EQ|EQ_NULL_SAFE|NEQ|[LG]TE?)$/.test(node.op);
    const enumEq = node.op === "EQ" || node.op === "EQ_NULL_SAFE" || node.op === "NEQ";
    const left = this.expr(node.lhs, this.#child(node, at, "lhs"), stage, compared, enumEq);
    const rhs = this.expr(node.rhs, this.#child(node, at, "rhs"), stage, compared, enumEq);
    const symbol = { ADD: "+", SUB: "-", MUL: "*", EQ: "=", EQ_NULL_SAFE: "=", NEQ: "!=", LT: "<", LTE: "<=", GT: ">", GTE: ">=", AND: "AND", OR: "OR", DIV: "", POW: "", INT_DIV_OR_NULL: "", MOD_OR_NULL: "" } as const;
    if (node.op === "DIV") return { sql: ["(toFloat64(", left.sql, ") / toFloat64(", rhs.sql, "))"], rt: quotientType(left.rt, rhs.rt) };
    if (node.op === "POW") return { sql: ["pow(", asFloat(left), ", ", asFloat(rhs), ")"], rt: powerType(left.rt, rhs.rt) };
    if (node.op === "INT_DIV_OR_NULL" || node.op === "MOD_OR_NULL") return { sql: whole(node.op === "MOD_OR_NULL", left, rhs), rt: nullable(left.rt) };
    if (node.op === "ADD" || node.op === "SUB" || node.op === "MUL") {
      const float = left.rt.kind === "float" || rhs.rt.kind === "float";
      const rt = arithmeticType(node.op, left.rt, rhs.rt);
      if (rt.kind === "decimal") return { sql: exact(symbol[node.op], left, rhs, rt), rt };
      return { sql: ["(", float ? asFloat(left) : left.sql, ` ${symbol[node.op]} `, float ? asFloat(rhs) : rhs.sql, ")"], rt };
    }
    const eqSql = (a: Typed, b: Typed, op: "EQ" | "NEQ"): Frag => {
      const beside = decimalCompared(op, a, b);
      if (beside) return beside;
      // Two Enums with different labels compare by label text (#222, decision 0094).
      if (a.rt.kind === "enum" && b.rt.kind === "enum" && nullable(a.rt, false).text !== nullable(b.rt, false).text) {
        return ["(toString(", a.sql, `) ${symbol[op]} toString(`, b.sql, "))"];
      }
      // Enum beside FixedString compares stripped label text with trailing-zero-stripped FixedString (decisions 0063, 0094).
      if ((a.rt.kind === "enum" && b.rt.text.startsWith("FixedString")) || (b.rt.kind === "enum" && a.rt.text.startsWith("FixedString"))) {
        const lSql: Frag = a.rt.kind === "enum" ? ["trimRight(toString(", a.sql, "), char(0))"] : ["toString(", a.sql, ")"];
        const rSql: Frag = b.rt.kind === "enum" ? ["trimRight(toString(", b.sql, "), char(0))"] : ["toString(", b.sql, ")"];
        return ["(", lSql, ` ${symbol[op]} `, rSql, ")"];
      }
      return ["(", a.sql, ` ${symbol[op]} `, b.sql, ")"];
    };
    if (node.op === "EQ_NULL_SAFE") {
      const tupleElems = (t1: RType, t2: RType): readonly [readonly RType[], readonly RType[]] | undefined => {
        if (t1.kind === "tuple" && t2.kind === "tuple" && t1.elements?.length && t2.elements?.length && t1.elements.length === t2.elements.length) {
          return [t1.elements, t2.elements];
        }
        if (t1.kind === "tuple" && t1.elements?.length && t2.kind === "any") {
          return [t1.elements, t1.elements.map(() => ANY)];
        }
        if (t2.kind === "tuple" && t2.elements?.length && t1.kind === "any") {
          return [t2.elements.map(() => ANY), t2.elements];
        }
        return undefined;
      };
      const eqNullSafeSql = (a: Typed, b: Typed, depth: number): Frag => {
        const pair = tupleElems(a.rt, b.rt);
        if (pair && (a.rt.nullable || b.rt.nullable || tupleHasNullable(a.rt) || tupleHasNullable(b.rt))) {
          const [lElems, rElems] = pair;
          return let2At(
            depth,
            true,
            (x, y) => {
              const ux: Frag = a.rt.nullable ? ["assumeNotNull(", x, ")"] : x;
              const uy: Frag = b.rt.nullable ? ["assumeNotNull(", y, ")"] : y;
              const terms: Frag[] = lElems.map((lEl, i) =>
                eqNullSafeSql(
                  { sql: ["tupleElement(", ux, `, ${i + 1})`], rt: lEl },
                  { sql: ["tupleElement(", uy, `, ${i + 1})`], rt: rElems[i]! },
                  depth + 1,
                ),
              );
              const allEq = terms.reduce((acc, term) => ["(", acc, " AND ", term, ")"]);
              if (!a.rt.nullable && !b.rt.nullable) return allEq;
              if (a.rt.nullable && b.rt.nullable) {
                return ["if((isNull(", x, ") AND isNull(", y, ")), 1, if((isNull(", x, ") OR isNull(", y, ")), 0, ", allEq, "))"];
              }
              return a.rt.nullable ? ["if(isNull(", x, "), 0, ", allEq, ")"] : ["if(isNull(", y, "), 0, ", allEq, ")"];
            },
            a.sql,
            b.sql,
          );
        }
        if (!a.rt.nullable && !b.rt.nullable) return eqSql(a, b, "EQ");
        if (a.rt.nullable !== b.rt.nullable) return ["ifNull(", eqSql(a, b, "EQ"), ", 0)"];
        return let2At(
          depth,
          false,
          (x, y) => {
            const lx: Typed = { sql: x, rt: a.rt, ...(a.uint8Bool ? { uint8Bool: true as const } : {}) };
            const ry: Typed = { sql: y, rt: b.rt, ...(b.uint8Bool ? { uint8Bool: true as const } : {}) };
            return ["if((isNull(", x, ") AND isNull(", y, ")), 1, ifNull(", eqSql(lx, ry, "EQ"), ", 0))"];
          },
          a.sql,
          b.sql,
        );
      };
      return { sql: eqNullSafeSql(left, rhs, 0), rt: BOOL, uint8Bool: true };
    }
    if (node.op === "EQ" || node.op === "NEQ") {
      return {
        sql: eqSql(left, rhs, node.op),
        rt: nullable(BOOL, left.rt.nullable || rhs.rt.nullable || tupleHasNullable(left.rt) || tupleHasNullable(rhs.rt)),
        uint8Bool: true,
      };
    }
    // A decimal beside an integer, or beside a decimal of other places, is compared so that nothing is rescaled past its width (S27).
    const beside = compared ? decimalCompared(node.op as Comparison, left, rhs) : undefined;
    if (beside) return { sql: beside, rt: nullable(BOOL, left.rt.nullable || rhs.rt.nullable), uint8Bool: true };
    return { sql: ["(", left.sql, ` ${symbol[node.op]} `, rhs.sql, ")"], rt: nullable(BOOL, left.rt.nullable || rhs.rt.nullable), uint8Bool: true };
  }

  #agg(node: Extract<Node, { kind: "agg" }>, at: At, stage: Stage): Typed {
    // An omitted parameter removes its criterion here as in a filter, and a where left with nothing restricts nothing (S26).
    const kept = node.where && this.#kept(node.where, below(at, "where"));
    const own = kept ? this.#restrict(kept, stage) : undefined;
    const condition: Frag | undefined = own && this.#joint ? ["(", own, " AND ", this.#joint, ")"] : (own ?? this.#joint);
    const first = node.args[0];
    if (node.kernel === "count" && !first) return { sql: condition ? [CALL, "countIf(", condition, ")", OVER] : [CALL, "count()", OVER], rt: UINT64 };
    // A rank, alone under over (pass 1): the server's own, in the rank's order after the window's partition, its keys written as a
    // sort writes them, so that NULL and NaN stand where S2 puts them and keys tie where they compare equal (decision 0073).
    if (RANK_FUNCTIONS[node.kernel]) {
      const order = joined((node.options.orderBy ?? []).map((key, i): Frag => [this.expr(key.expr, below(at, "options", "orderBy", i, "expr"), stage).sql, sortSuffix(key)]), ", ");
      if (node.kernel === "ntile") {
        if (node.options.n === undefined) return defect(node as never);
        return { sql: [CALL, "ntile(", this.#litParam("UInt64", String(node.options.n)), ")", new Over(order)], rt: UINT64 };
      }
      if (node.kernel === "nthValue") {
        if (!first || node.options.n === undefined) return defect(node as never);
        const input = this.expr(first, below(at, "args", 0), stage);
        if (input.rt.kind !== "any" && !SCALAR.test(input.rt.kind)) {
          return notYet(`Compiling nthValue() on non-scalar ${input.rt.text || input.rt.kind}`);
        }
        const val = input.rt.nullable && input.rt.kind !== "any" ? input.sql : ["toNullable(", input.sql, ")"];
        return {
          sql: [CALL, "nth_value(", val, ", ", this.#litParam("UInt64", String(node.options.n)), ")", new Over(order, "ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING")],
          rt: nullable(input.rt, true),
          ...(input.uint8Bool ? { uint8Bool: true as const } : {}),
        };
      }
      const rt = node.kernel === "percentRank" || node.kernel === "cumeDist" ? FLOAT : UINT64;
      return { sql: [CALL, `${RANK_FUNCTIONS[node.kernel]}()`, new Over(order)], rt };
    }
    if (!first) return defect(node.kernel);
    const inputs = node.args.map((part, i) => this.expr(part, below(at, "args", i), stage));
    // Each argument as the kernel takes it: over the rows the condition keeps, which can then be NULL (decision 0006).
    const args: Frag[] = inputs.map((input) => (condition ? ["if(", condition, ", ", input.sql, ", NULL)"] : input.sql));
    const canBeNull = inputs.map((input) => condition !== undefined || input.rt.nullable);
    const input = inputs[0]!;
    const arg = args[0]!;
    // Under distinct, over the S5 key of each argument: every NaN one value and -0 the value 0 (decision 0041).
    const distinct = node.distinct;
    const keyed = args.map((part, i) => (distinct ? identity(part, inputs[i]!.rt) : part));
    const fn = (name: string): string => (distinct ? `${name}Distinct` : name);
    // How many values there are: the rows where the argument is not NULL, or its distinct values.
    const counted = (): Frag => (distinct ? this.#distinctCount(node, stage, keyed[0]!, input.rt, condition) : [CALL, "count(", arg, ")", OVER]);
    // How many rows the sample of two arguments has: where neither is NULL, a null test written over what can be NULL only (E18);
    // under distinct, the distinct pairs, which the server counts over the rows where neither is NULL.
    const joint = (): Frag => {
      if (distinct) return [CALL, "uniqExact(", keyed[0]!, ", ", keyed[1]!, ")", OVER];
      const tested = args.filter((_, i) => canBeNull[i]);
      return tested.length === 2 ? [CALL, "countIf(((", tested[0]!, ") IS NOT NULL) AND ((", tested[1]!, ") IS NOT NULL))", OVER] : tested.length === 1 ? [CALL, "count(", tested[0]!, ")", OVER] : [CALL, "count()", OVER];
    };
    // A single value under ddof 0 is (x - x)², which is NaN for NaN and the infinities: 26.8 gives 0 there, so the value times 0
    // is added. From two values on the server's variance is NaN wherever a value is not finite, so the term changes nothing.
    const single = (parts: readonly Frag[]): Frag => [CALL, "any(", ...parts.flatMap((part, i) => [i ? " + " : "", "toFloat64(", part, ") * 0"]), ")", OVER];
    switch (node.kernel) {
      case "count": return { sql: distinct ? this.#distinctCount(node, stage, keyed[0]!, input.rt, condition) : [CALL, "count(", arg, ")", OVER], rt: UINT64 };
      case "nunique": return { sql: this.#distinctCount(node, stage, identity(arg, input.rt), input.rt, condition), rt: UINT64 };
      case "sum": {
        const total: Frag = ["ifNull(", exactSum(keyed[0]!, input.rt, fn("sum")), ", 0)"];
        if (node.options.minCount === undefined) return { sql: total, rt: sumType(input.rt) };
        // sumOrNull() is sum({ minCount: 1 }): one node, one form, for every k (S4).
        const minSlot = this.#litParam("UInt64", String(node.options.minCount) as Canonical);
        return { sql: ["if(", counted(), ` >= ${minSlot}, `, total, ", NULL)"], rt: nullable(sumType(input.rt)) };
      }
      case "mean": {
        if (input.rt.kind !== "decimal") return { sql: [CALL, `${fn("avg")}OrNull(`, exactMean(keyed[0]!, input.rt), ")", OVER], rt: nullable(FLOAT) };
        // Of a decimal: its exact sum over the count of its values, as a decimal quotient at its scale (S13). No value, no divisor: NULL (S4).
        const rt = sumType(input.rt);
        return { sql: quotient(total(keyed[0]!, input.rt, fn("sum")), { sql: counted(), rt: UINT64 }, rt.scale ?? 0, false, magnitude(rt) > 127 ? 256 : 128), rt: nullable(rt) };
      }
      // The least and the greatest of the distinct values are those of the values.
      case "min": return { sql: [CALL, "minOrNull(", arg, ")", OVER], rt: nullable(input.rt), ...(input.uint8Bool ? { uint8Bool: true as const } : {}) };
      case "max": return { sql: [CALL, "maxOrNull(", arg, ")", OVER], rt: nullable(input.rt), ...(input.uint8Bool ? { uint8Bool: true as const } : {}) };
      case "quantile": {
        const pSlot = this.#litParam("Float64", node.options.p ?? "0.5");
        const wideInt = input.rt.kind === "int" && (input.rt.bits ?? 0) >= 128;
        const isDec = input.rt.kind === "decimal";
        if ((wideInt || isDec) && distinct && !node.options.approx) {
          // ClickHouse's quantileExactInclusive refuses 128/256-bit integers and Decimals (error 43), and converting to Float64 before
          // deduplicating would merge distinct values above 2^53 (S5, S11, O-5). Collect distinct values in full width first,
          // then apply R-7 linear interpolation on the sorted Float64 values.
          const arr: Frag = [`arraySort(arrayMap(${Y} -> toFloat64(${Y}), `, CALL, "groupUniqArray(", arg, ")", OVER, "))"];
          return {
            sql: let1(
              (x) => [
                "if(empty(", x, "), CAST(NULL AS Nullable(Float64)), ",
                `arrayMap(${Y} -> if(toUInt64(floor(${Y})) + 1 >= length(`, x, "), ", x, "[length(", x, ")], ", x, `[toUInt64(floor(${Y})) + 1] + (${Y} - floor(${Y})) * (`, x, `[toUInt64(floor(${Y})) + 2] - `, x, `[toUInt64(floor(${Y})) + 1])), [(length(`, x, ") - 1) * ", pSlot, "])[1])",
              ],
              arr,
            ),
            rt: nullable(FLOAT),
          };
        }
        const qfn = node.options.approx ? "quantile" : "quantileExactInclusive";
        const qarg = wideInt || isDec ? float(keyed[0]!, input.rt) : keyed[0]!;
        return { sql: [CALL, `${fn(qfn)}OrNull(${pSlot})(`, qarg, ")", OVER], rt: nullable(FLOAT) };
      }
      case "quantiles": {
        const ps = node.options.ps ?? ["0.5"];
        const pSlots = ps.map((p) => this.#litParam("Float64", p));
        const wideInt = input.rt.kind === "int" && (input.rt.bits ?? 0) >= 128;
        const isDec = input.rt.kind === "decimal";
        if ((wideInt || isDec) && distinct && !node.options.approx) {
          const arr: Frag = [`arraySort(arrayMap(${Y} -> toFloat64(${Y}), `, CALL, "groupUniqArray(", arg, ")", OVER, "))"];
          const pArr: Frag = ["[", ...joined(pSlots, ", "), "]"];
          return {
            sql: let1(
              (x) => [
                "if(empty(", x, "), CAST([] AS Array(Float64)), ",
                `arrayMap(${Y} -> if(toUInt64(floor(${Y})) + 1 >= length(`, x, "), ", x, "[length(", x, ")], ", x, `[toUInt64(floor(${Y})) + 1] + (${Y} - floor(${Y})) * (`, x, `[toUInt64(floor(${Y})) + 2] - `, x, `[toUInt64(floor(${Y})) + 1])), arrayMap(_chdf_p -> (length(`, x, ") - 1) * _chdf_p, ", pArr, ")))",
              ],
              arr,
            ),
            rt: arrayOf(FLOAT),
          };
        }
        const qfn = node.options.approx ? "quantiles" : "quantilesExactInclusive";
        const qarg = wideInt || isDec ? float(keyed[0]!, input.rt) : keyed[0]!;
        return {
          sql: [
            "if(", counted(), " = 0, CAST([] AS Array(Float64)), ",
            CALL, `${fn(qfn)}(`, ...joined(pSlots, ", "), ")(", qarg, ")", OVER,
            ")",
          ],
          rt: arrayOf(FLOAT),
        };
      }
      case "topK": {
        const kSlot = this.#litParam("UInt64", String(node.options.n ?? 1));
        const lfArgs: Frag[] = node.options.loadFactor !== undefined ? [", ", this.#litParam("UInt64", String(node.options.loadFactor))] : [];
        const rawVal: Frag = input.rt.kind === "bool" && input.uint8Bool ? ["toBool(", input.sql, ")"] : input.sql;
        const val = identity(rawVal, input.rt);
        const chFn = `topK${condition ? "If" : ""}`;
        return {
          sql: [CALL, `${chFn}(`, kSlot, ...lfArgs, ")(", val, ...(condition ? [", ", condition] : []), ")", OVER],
          rt: arrayOf(nullable(input.rt, false)),
        };
      }
      case "windowFunnel": {
        const tsInput = inputs[0]!;
        const tsRt = tsInput.rt;
        const winOpt = node.options.window;
        if (winOpt === undefined) return defect("windowFunnel missing window");
        const tsRaw: Frag = tsRt.nullable ? ["assumeNotNull(", tsInput.sql, ")"] : tsInput.sql;
        let tsExpr: Frag;
        let wTicks: bigint;
        if (tsRt.kind === "time") {
          const wNs = BigInt((winOpt as FixedDuration).ns);
          if (tsRt.text.startsWith("DateTime64")) {
            const tickNs = 10n ** BigInt(9 - (tsRt.precision ?? 0));
            wTicks = wNs / tickNs;
            tsExpr = ["bitXor(reinterpretAsUInt64(reinterpretAsInt64(", tsRaw, ")), toUInt64(9223372036854775808))"];
          } else {
            wTicks = wNs / 1_000_000_000n;
            tsExpr = tsRaw;
          }
        } else if (tsRt.kind === "date") {
          wTicks = BigInt((winOpt as FixedDuration).ns) / 86_400_000_000_000n;
          tsExpr = tsRt.text === "Date32"
            ? ["bitXor(reinterpretAsUInt64(toInt64(toInt32(", tsRaw, "))), toUInt64(9223372036854775808))"]
            : ["toUInt64(toUInt16(", tsRaw, "))"];
        } else if (tsRt.kind === "int") {
          if ((tsRt.bits ?? 64) > 64) {
            return notYet(`Compiling windowFunnel() on ${tsRt.text || tsRt.kind}`, "ClickHouse windowFunnel() accepts Date, DateTime, and 64-bit integer timestamps.");
          }
          wTicks = BigInt(winOpt as number);
          tsExpr = tsRt.signed === false
            ? tsRaw
            : ["bitXor(reinterpretAsUInt64(toInt64(", tsRaw, ")), toUInt64(9223372036854775808))"];
        } else {
          wTicks = typeof winOpt === "number" ? BigInt(winOpt) : BigInt(winOpt.ns) / 1_000_000_000n;
          tsExpr = tsRaw;
        }
        const condExprs: Frag[] = inputs.slice(1).map((c): Frag =>
          c.rt.nullable ? ["ifNull(", c.sql, c.uint8Bool ? ", 0)" : ", false)"] : c.sql,
        );
        const rowConds: Frag[] = [];
        if (condition) rowConds.push(condition);
        if (tsRt.nullable) rowConds.push(["isNotNull(", tsInput.sql, ")"]);
        const wfCond: Frag | undefined =
          rowConds.length === 2 ? ["(", rowConds[0]!, " AND ", rowConds[1]!, ")"] : rowConds[0];
        const wSlot = this.#litParam("UInt64", wTicks.toString());
        const modeArgs: Frag[] = node.options.mode ? [", ", this.#litParam("String", node.options.mode)] : [];
        const chFn = wfCond ? "windowFunnelIf" : "windowFunnel";
        const callSql: Frag = [
          CALL,
          `${chFn}(`,
          wSlot,
          ...modeArgs,
          ")(",
          tsExpr,
          ...condExprs.flatMap((ce): Frag[] => [", ", ce]),
          ...(wfCond ? [", ", wfCond] : []),
          ")",
          OVER,
        ];
        return { sql: ["ifNull(", callSql, ", toUInt8(0))"], rt: t.UInt8.rt };
      }
      // NULL below ddof + 1 values (S12); the thresholds are the printer's own constants, written as they are (decision 0041).
      case "var": case "std": {
        const kernel = `${node.kernel === "var" ? "var" : "stddev"}${node.options.ddof === 0 ? "Pop" : "Samp"}Stable`;
        return {
          sql: node.options.ddof === 0
            ? ["if(", counted(), " >= 1, ", CALL, fn(kernel), "(", keyed[0]!, ")", OVER, " + ", single([keyed[0]!]), ", NULL)"]
            : ["if(", counted(), " >= 2, ", CALL, fn(kernel), "(", keyed[0]!, ")", OVER, ", NULL)"],
          rt: nullable(FLOAT),
        };
      }
      case "cov": return {
        sql: node.options.ddof === 0
          ? ["if(", joint(), " >= 1, ", CALL, fn("covarPopStable"), "(", keyed[0]!, ", ", keyed[1]!, ")", OVER, " + ", single(keyed), ", NULL)"]
          : ["if(", joint(), " >= 2, ", CALL, fn("covarSampStable"), "(", keyed[0]!, ", ", keyed[1]!, ")", OVER, ", NULL)"],
        rt: nullable(FLOAT),
      };
      case "corr": return { sql: ["if(", joint(), " >= 2, ", CALL, fn("corrStable"), "(", keyed[0]!, ", ", keyed[1]!, ")", OVER, ", NULL)"], rt: nullable(FLOAT) };
      // Σ(x·w) / Σw over the joint sample, as a true division (S14), in Float64 from the values as Float64 (S11). An integer is
      // written as one: the function multiplies integers of up to 64 bits in their own width, which wraps, and takes a wider one
      // as a Float64 itself. Under distinct an integer is written in 256 bits instead, which the function takes the same way, so
      // that two integers one Float64 stands for are still two pairs (decision 0041, E19).
      case "wavg": {
        if (input.rt.kind !== "decimal") return { sql: [CALL, `${fn("avgWeighted")}OrNull(`, ...keyed.flatMap((part, i) => [i ? ", " : "", (distinct ? wide : float)(part, inputs[i]!.rt)]), ")", OVER], rt: nullable(FLOAT) };
        // Of a decimal (S13): the exact sum of the exact products over the exact sum of the weights where both are present, as a
        // decimal quotient with the value's places. The weights sum to zero, or there is no row: no divisor, NULL.
        // Each argument as it is here: one a where has made NULL keeps its row's value under the NULL.
        const [x, w] = [0, 1].map((i): Typed => ({ sql: args[i]!, rt: nullable(inputs[i]!.rt, canBeNull[i]) })) as [Typed, Typed];
        const product = nullable(arithmeticType("MUL", x.rt, w.rt), false);
        // The weight of a row where either is NULL is 0, which adds nothing to the sum: a NULL would be skipped as well, and a
        // conversion would be computed over what is under it.
        const none = [x, w].filter((part) => part.rt.nullable).map((part): Frag => ["isNull(", part.sql, ")"]);
        const there: Frag = none.length ? ["if(", anyOf(none), `, ${w.rt.kind === "decimal" ? constant(0, w.rt) : u8(0)}, `, w.sql, ")"] : w.sql;
        // An integer weight is a decimal of no places in the width that holds it. `total` reads the bits of the weight's own type:
        // a sum of values of up to 64 bits is taken in 128, which no table fills, and one of up to 128 in 256.
        const weight: Frag = w.rt.kind === "decimal" ? there : [`toDecimal${magnitude(w.rt) <= 127 ? 128 : 256}(`, there, `, ${u8(0)})`];
        const out = Math.max(magnitude(x.rt), magnitude(w.rt)) > 128 ? 256 : 128;
        return { sql: quotient(total(exact("*", x, w, product), product), total(weight, w.rt), x.rt.scale ?? 0, false, out), rt: nullable(t.Decimal(out === 256 ? 76 : 38, x.rt.scale ?? 0).rt) };
      }
      case "first": case "last": {
        // The value of the first or the last row in the order that has one (S1, S3): argMin or argMax over a tuple that sorts as the
        // order does. A row whose argument is NULL is skipped, NaN is a value, and no row gives NULL (S4) (decision 0058).
        // When orderBy is empty (allowed only when partition + pinned columns cover a unique key set, <= 1 row per group), anyOrNull suffices.
        // ClickHouse anyOrNull/argMinOrNull/argMaxOrNull keep Array and Map non-nullable (empty []/{}), while Tuple, JSON, and scalars become Nullable.
        // Use -OrNullIf on non-scalar/any values under .where() so ClickHouse does not wrap Array/Map inside `if(cond, ..., NULL)` -> Variant(...).
        const outRt = input.rt.kind === "array" || input.rt.kind === "map" ? input.rt : nullable(input.rt);
        const useIf = condition !== undefined && !SCALAR.test(input.rt.kind);
        const valSql = useIf ? input.sql : arg;
        const condArgs = useIf ? [", ", condition] : [];
        const suffix = useIf ? "OrNullIf(" : "OrNull(";
        if (!node.options.orderBy?.length) {
          return { sql: [CALL, `any${suffix}`, valSql, ...condArgs, ")", OVER], rt: outRt, ...(input.uint8Bool ? { uint8Bool: true as const } : {}) };
        }
        const { tuple, reversed } = this.#ordering(node, at, stage);
        const least = (node.kernel === "first") !== reversed;
        return { sql: [CALL, `${least ? "argMin" : "argMax"}${suffix}`, valSql, ", ", tuple, ...condArgs, ")", OVER], rt: outRt, ...(input.uint8Bool ? { uint8Bool: true as const } : {}) };
      }
      case "argMax": case "argMin": {
        const outRt = input.rt.kind === "array" || input.rt.kind === "map" ? input.rt : nullable(input.rt);
        if (node.options.orderBy?.length) {
          const order = node.options.orderBy;
          const maximize = (node.kernel === "argMax") === (order[0]!.dir === "asc");
          const orderAt = below(at, "options", "orderBy");
          const keys = order.map((key, i) => this.expr(key.expr, below(orderAt, i, "expr"), stage));
          const parts = keys.flatMap((key, i): Frag[] => {
            const spec = order[i]!;
            const useIsNull = maximize === (spec.nulls === "first");
            const nanGuard: Frag | undefined = key.rt.kind === "float"
              ? (key.rt.nullable
                ? ["ifNull(", maximize ? "NOT isNaN(" : "isNaN(", key.sql, `), ${maximize ? 0 : 1})`]
                : [maximize ? "NOT isNaN(" : "isNaN(", key.sql, ")"])
              : undefined;
            return [
              ...(key.rt.nullable ? [[useIsNull ? "isNull(" : "isNotNull(", key.sql, ")"] as Frag] : []),
              ...(nanGuard ? [nanGuard] : []),
              spec.dir === order[0]!.dir ? key.sql : against(key, node.kernel),
            ];
          });
          const by: Frag = parts.length === 1 ? parts[0]! : ["tuple(", ...joined(parts, ", "), ")"];
          const chFn = `${maximize ? "argMax" : "argMin"}OrNull${condition ? "If" : ""}`;
          return {
            sql: [CALL, `${chFn}(`, inputs[0]!.sql, ", ", by, ...(condition ? [", ", condition] : []), ")", OVER],
            rt: outRt,
            ...(input.uint8Bool ? { uint8Bool: true as const } : {}),
          };
        }
        const keys = inputs.slice(1);
        const conds: Frag[] = condition ? [condition] : [];
        if (keys.length > 1) for (const k of keys) if (k.rt.nullable) conds.push(["isNotNull(", k.sql, ")"]);
        const cond = conds.length > 1 ? ["(", ...joined(conds.map((c): Frag => ["(", c, ")"]), " AND "), ")"] : conds[0];
        // ClickHouse argMaxOrNull/argMinOrNull natively prefer finite/±Inf over NaN on single scalar float keys (26.8 & latest),
        // matching toLocal()/reference; tuple weights use generic comparison where NaN > finite unless explicitly guarded.
        const by: Frag = keys.length > 1
          ? ["tuple(", ...joined(keys.flatMap((k): Frag[] => {
              if (k.rt.kind !== "float") return [k.sql];
              const g: Frag = [node.kernel === "argMax" ? "NOT isNaN(" : "isNaN(", k.sql, ")"];
              return [k.rt.nullable ? ["ifNull(", g, ", 0)"] : g, k.sql];
            }), ", "), ")"]
          : keys[0]!.sql;
        return {
          sql: [CALL, `${node.kernel}OrNull${cond ? "If" : ""}(`, inputs[0]!.sql, ", ", by, ...(cond ? [", ", cond] : []), ")", OVER],
          rt: outRt,
          ...(input.uint8Bool ? { uint8Bool: true as const } : {}),
        };
      }
      case "groupArray": case "groupUniqArray": {
        const uniq = node.kernel === "groupUniqArray" || distinct;
        const val = uniq ? identity(input.sql, input.rt) : input.sql;
        const chFn = `${uniq ? "groupUniqArray" : "groupArray"}${condition ? "If" : ""}`;
        return {
          sql: [CALL, `${chFn}(`, val, ...(condition ? [", ", condition] : []), ")", OVER],
          rt: arrayOf(nullable(input.rt, false)),
        };
      }
      case "stringAgg": {
        const val = distinct ? identity(input.sql, input.rt) : input.sql;
        const chFn = `${distinct ? "groupUniqArray" : "groupArray"}${condition ? "If" : ""}`;
        const arrSql: Frag = [CALL, `${chFn}(`, val, ...(condition ? [", ", condition] : []), ")", OVER];
        const sepSlot = this.#litParam("String", node.options.sep ?? "");
        return {
          sql: let1((arr) => ["if(empty(", arr, "), CAST(NULL AS Nullable(String)), arrayStringConcat(", arr, ", ", sepSlot, "))"], arrSql),
          rt: nullable(t.String.rt),
        };
      }
      case "any": case "anyLast": {
        const outRt = input.rt.kind === "array" || input.rt.kind === "map" ? input.rt : nullable(input.rt);
        const chFn = `${node.kernel}OrNull${condition ? "If" : ""}`;
        return {
          sql: [CALL, `${chFn}(`, input.sql, ...(condition ? [", ", condition] : []), ")", OVER],
          rt: outRt,
          ...(input.uint8Bool ? { uint8Bool: true as const } : {}),
        };
      }
      case "ewm": return { sql: this.#ewm(node, at, stage, arg, input.rt, canBeNull[0]!), rt: nullable(FLOAT) };
      default:
        return defect(node.kernel);
    }
  }

  /** The joint sample of a composite's leaves (S21): every argument that can be NULL is not. Nothing where none can be. */
  #sample(made: readonly { readonly leaf: Node; readonly keys: readonly (string | number)[] }[], body: At, stage: Stage): Frag | undefined {
    const args = made.flatMap(({ leaf, keys }) => (leaf as { args: readonly Node[] }).args.map((arg, i) => this.expr(arg, below(body, ...keys, "args", i), stage))).filter((arg) => arg.rt.nullable);
    return args.length ? ["(", ...joined(args.map((arg): Frag => ["(", arg.sql, " IS NOT NULL)"]), " AND "), ")"] : undefined;
  }

  /**
   * The order of a `first`, `last` or `ewm` as one tuple, compared as the order compares its rows (S2): for each key, whether it is
   * NULL where it can be, whether it is NaN where it is a float, and the key, so that NULL and NaN stand where S2 puts them and two
   * NaNs, two NULLs and the two zeros tie as S5 has them. The tuple is compared in the first key's direction, ascending, or
   * descending where `reversed`; NULLs placed first where it is ascending, or last where it is not, are tested the other way round.
   * A key that goes the other way is written so that it sorts the other way (`against`), and its NULLs and NaNs stand where they do,
   * as they do not turn with the direction (S2).
   */
  #ordering(node: Extract<Node, { kind: "agg" }>, at: At, stage: Stage): { tuple: Frag; reversed: boolean; keys: readonly Typed[] } {
    const { parts, reversed, keys } = this.#orderParts(node.options.orderBy!, below(at, "options", "orderBy"), stage, node.kernel!);
    return { tuple: ["tuple(", ...parts.flatMap((part, i) => [i ? ", " : "", part]), ")"], reversed, keys };
  }

  #orderParts(order: readonly SortKey[], orderAt: At, stage: Stage, label: string): { parts: Frag[]; reversed: boolean; keys: readonly Typed[] } {
    const reversed = order[0]!.dir === "desc";
    const keys = order.map((key, i) => this.expr(key.expr, below(orderAt, i, "expr"), stage));
    const parts = keys.flatMap((key, i): Frag[] => {
      const plain = order[i]!.nulls === (reversed ? "first" : "last");
      return [
        ...(key.rt.nullable ? [[plain ? "isNull(" : "isNotNull(", key.sql, ")"] as Frag] : []),
        ...(key.rt.kind === "float" ? [[plain ? "isNaN(" : "NOT isNaN(", key.sql, ")"] as Frag] : []),
        order[i]!.dir === order[0]!.dir ? key.sql : against(key, label),
      ];
    });
    return { parts, reversed, keys };
  }

  /**
   * `latestBy({ key, orderBy })` (S10, decision 0086): one row per key, the last in `orderBy`, with every column taken
   * from that single winning row (`argMax`/`argMin` over `tuple(cols)`). Evaluates `argMax`/`argMin` once per group and
   * projects `tupleElement` in an outer stage so SQL grows linearly in column count (L13). When `(key, orderBy)` lacks
   * uniqueness evidence (`fallbackTieBreak`), appends all input columns in schema order to the order tuple deterministically.
   */
  #latestBy(stage: Stage, node: Extract<PlanNode, { kind: "latestBy" }>, at: At): Stage {
    const fallback = this.bound.fallbackTieBreak?.has(node) === true;
    const used = new Map<string, number>();
    for (const c of stage.cols) used.set(c.name, fallback ? 4 : 1);
    uses(node.key, 2, used);
    uses(node.orderBy.map((k) => k.expr), 3, used);
    const aggStage = this.#join(stage, at, !stage.group && !stage.distinct && !stage.order && !stage.limit && !stage.windowed, used, () => false);
    const inCols = aggStage.cols;
    const keyExprs = node.key.map((k, i) => this.expr(k, below(at, "key", i), aggStage));
    const groupKeys = keyExprs.map((k) => identity(k.sql, k.rt));
    const { parts: ordParts, reversed } = this.#orderParts(node.orderBy, below(at, "orderBy"), aggStage, "latestBy");
    const tieParts: Frag[] = fallback
      ? inCols.flatMap((c): Frag[] => {
          const ref = this.#value(c, aggStage);
          if (!reversed) {
            return [
              ...(c.rt.nullable ? [["isNotNull(", ref, ")"] as Frag] : []),
              ...(c.rt.kind === "float" ? [(c.rt.nullable ? ["ifNull(NOT isNaN(", ref, "), 0)"] : ["NOT isNaN(", ref, ")"]) as Frag] : []),
              ref,
            ];
          }
          return [
            ...(c.rt.nullable ? [["isNull(", ref, ")"] as Frag] : []),
            ...(c.rt.kind === "float" ? [(c.rt.nullable ? ["ifNull(isNaN(", ref, "), 0)"] : ["isNaN(", ref, ")"]) as Frag] : []),
            ref,
          ];
        })
      : [];
    const allOrd = [...ordParts, ...tieParts];
    const valTuple: Frag = ["tuple(", ...joined(inCols.map((c) => this.#value(c, aggStage)), ", "), ")"];
    const ordTuple: Frag = ["tuple(", ...joined(allOrd, ", "), ")"];
    const pickSql: Frag = span(at, reversed ? "argMin(" : "argMax(", valTuple, ", ", ordTuple, ")");
    aggStage.group = { at, keys: groupKeys };
    aggStage.cols = [{ name: `${RESERVED}lb`, rt: UNKNOWN, sql: pickSql, size: 1, named: at, measure: true }];
    delete aggStage.dynamic;
    delete aggStage.except;

    const alias = `${RESERVED}${this.#stages++}`;
    const pickCol = inner(aggStage, 0);
    const outCols: Column[] = inCols.map((c, i) => {
      const elem: Frag = ["tupleElement(", new Ref(alias, pickCol), `, ${i + 1})`];
      const val: Frag = !c.rt.nullable && !/^(array|map|opaque)$/.test(c.rt.kind) ? ["assumeNotNull(", elem, ")"] : elem;
      return {
        name: c.name,
        rt: c.rt,
        sql: span(at, val),
        size: 1,
        named: at,
        ...(c.uint8Bool ? { uint8Bool: true as const } : {}),
      };
    });
    return {
      alias,
      source: span(at, "(", this.#print(aggStage, true), ")"),
      last: at,
      inputs: new Set([pickCol]),
      cols: outCols,
      where: [],
      group: null,
      having: [],
      distinct: null,
      order: null,
      limitBy: null,
      limit: null,
      verbs: 1,
    };
  }

  /**
   * `ewm` (decision 0058): Σ wᵢxᵢ / Σ wᵢ over the rows where the value is present, in Float64, with wᵢ = 2^(−dᵢ / h). dᵢ is the
   * number of such rows after row i in the order, for a halflife in rows; for a halflife in time it is the time between row i and
   * the last such row, on the first key of the order, and a row whose time is NULL is skipped. NULL where no row has a value (S4).
   * The rows are gathered with their place in the order and sorted, so the state is as large as the group (§17).
   */
  #ewm(node: Extract<Node, { kind: "agg" }>, at: At, stage: Stage, arg: Frag, rt: RType, canBeNull: boolean): Frag {
    const { tuple, reversed, keys } = this.#ordering(node, at, stage);
    const halflife = node.options.halflife!;
    const timed = !("rows" in halflife);
    const h = this.#litParam("Float64", String(timed ? halflife.ns : halflife.rows) as Canonical);
    const time = timed ? keys[0]! : undefined;
    // The value, and the time as a count of its ticks, at the end of each row's tuple: a NULL under them is never read, as the row is skipped.
    const value: Frag = canBeNull ? ["assumeNotNull(", float(arg, rt), ")"] : float(arg, rt);
    const ticks: Frag | undefined = time && (time.rt.nullable ? ["assumeNotNull(reinterpretAsInt64(", time.sql, "))"] : ["reinterpretAsInt64(", time.sql, ")"]);
    const tests = [...(canBeNull ? [["isNotNull(", arg, ")"] as Frag] : []), ...(time?.rt.nullable ? [["isNotNull(", time.sql, ")"] as Frag] : [])];
    const row: Frag = ["(", tuple, ", ", value, ...(ticks ? [", ", ticks] : []), ")"];
    const gathered: Frag = tests.length ? [CALL, "groupArrayIf(", row, ", ", tests.length === 1 ? tests[0]! : ["and(", tests[0]!, ", ", tests[1]!, ")"], ")", OVER] : [CALL, "groupArray(", row, ")", OVER];
    const sorted: Frag = [reversed ? "arrayReverseSort(" : "arraySort(", gathered, ")"];
    const [W, J, V] = [`${RESERVED}w`, `${RESERVED}j`, `${RESERVED}v`];
    // The elements of a row: its order tuple, its value, its ticks. A time of precision p counts 10^(9 − p) nanoseconds a tick.
    const element = (row: string, i: 2 | 3): string => `tupleElement(${row}, ${i})`;
    const weight: Frag = timed
      ? [`arrayMap(${Y} -> exp2(-(toFloat64(abs(toInt128(${element(`${X}[-1]`, 3)}) - toInt128(${element(Y, 3)})) * ${10 ** (9 - (time!.rt.precision ?? 0))}) / `, h, `)), ${X})`]
      : [`arrayMap(${J} -> exp2((${J} - length(${X})) / `, h, `), arrayEnumerate(${X}))`];
    const mean: Frag = [`arrayMap(${W} -> arraySum(arrayMap((${Y}, ${V}) -> ${element(Y, 2)} * ${V}, ${X}, ${W})) / arraySum(${W}), [`, weight, "])[1]"];
    return [`arrayMap(${X} -> if(empty(${X}), NULL, `, mean, "), [", sorted, "])[1]"];
  }

  /**
   * How many distinct values an argument has, over its S5 key. An argument that can be NULL, written as an input column of its
   * stage, is counted where it is not NULL: 26.8 rewrites uniqExact of a subquery's only GROUP BY key or DISTINCT column to a count
   * of its rows (`optimize_uniq_to_count`), which counts the NULL group (experiment E17, decision 0040). Anything else is already an
   * expression, or cannot be NULL.
   */
  #distinctCount(node: Extract<Node, { kind: "agg" }>, stage: Stage, key: Frag, rt: RType, condition: Frag | undefined): Frag {
    const first = node.args[0]!;
    const uniq = node.options.approx ? "uniq" : "uniqExact";
    const bare = !condition && rt.nullable && rt.kind !== "float" && first.kind === "col" && this.#col(stage, first.name).sql === undefined;
    return bare ? [CALL, `${uniq}If(`, key, ", (", key, " IS NOT NULL))", OVER] : [CALL, `${uniq}(`, key, ")", OVER];
  }

  /**
   * Allocate or reuse a typed literal parameter slot (`{_chdf_pN:Type}`) so no value ever enters SQL text (L8) and equal
   * literals of one type share a single deterministic slot (L15, decision 0110).
   */
  #litParam(type: string, value: Canonical): string {
    const key = `${type}\0${JSON.stringify(value)}`;
    const existing = this.#litSlots.get(key);
    if (existing !== undefined) return slot(existing, type);
    const name = `${RESERVED}p${this.#literals++}`;
    this.params.push({ name, type, value });
    this.#litSlots.set(key, name);
    return slot(name, type);
  }

  /**
   * Lower a constant composite literal (`Tuple`, `Map`, or nested `Array`) recursively into ClickHouse
   * constructors (`tuple(...)`, `map(...)`, `[...]`) over individually bound scalar parameters (L8, decision 0221).
   */
  #compositeLit(value: Canonical, rt: RType): Frag {
    if (value === null) {
      const base = nullable(rt, false).text;
      return `CAST(NULL AS ${typeText(`Nullable(${base})`)})`;
    }
    if (rt.kind === "array") {
      const arr = value as readonly Canonical[];
      if (arr.length === 0) return `CAST([] AS ${typeText(rt.text)})`;
      const itemRt = rt.item!;
      const parts = arr.map((el) => this.#compositeLit(el, itemRt));
      const raw: Frag = ["[", ...joined(parts, ", "), "]"];
      return rt.text.includes("LowCardinality(") ? ["CAST(", raw, ` AS ${typeText(rt.text)})`] : raw;
    }
    if (rt.kind === "tuple") {
      const elems = value as readonly Canonical[];
      const elemRts = rt.elements!;
      const parts = elems.map((el, i) => this.#compositeLit(el, elemRts[i]!));
      const raw: Frag = ["tuple(", ...joined(parts, ", "), ")"];
      const isNamed = Boolean(rt.elementNames?.some((n) => n !== undefined));
      return isNamed || rt.text.includes("LowCardinality(")
        ? ["CAST(", raw, ` AS ${typeText(rt.text)})`]
        : raw;
    }
    if (rt.kind === "map") {
      const entries = value as readonly (readonly [Canonical, Canonical])[];
      if (entries.length === 0) return `CAST(map() AS ${typeText(rt.text)})`;
      const keyRt = rt.key!;
      const valRt = rt.item!;
      const flat: Frag[] = [];
      for (const [k, v] of entries) {
        flat.push(this.#compositeLit(k, keyRt), this.#compositeLit(v, valRt));
      }
      const raw: Frag = ["map(", ...joined(flat, ", "), ")"];
      return rt.text.includes("LowCardinality(") ? ["CAST(", raw, ` AS ${typeText(rt.text)})`] : raw;
    }
    const baseText = nullable(rt, false).text;
    const sent = slotType(baseText);
    const raw = stated(this.#litParam(sent, value), baseText, sent, false);
    return rt.nullable ? `CAST(${raw} AS ${typeText(`Nullable(${baseText})`)})` : raw;
  }

  /**
   * Bucket floor on a `DateTime` or `DateTime64` (S15, S16, T5; reused by T2 `resample`).
   * Identical across ClickHouse 26.8 and 26.11: avoids 26.8's 32-bit `toStartOfInterval` clamping
   * before 1970 and `Date` return for calendar intervals, keeps exact receiver type/precision/zone,
   * uses `let1` so `hay.sql` is emitted once (L13), and parameterizes every zone and step (L8).
   */
  /** Bucket floor on a `Date`, `Date32`, `DateTime`, or `DateTime64` (S15, T5, decisions 0069 & 0085). */
  #floorTime(hay: Typed, step: Duration, tzOpt?: string): Typed {
    const outRt = hay.rt.kind === "date" ? nullable(t.DateTime64(stepPrecision(step), tzOpt ?? "UTC").rt, hay.rt.nullable) : hay.rt;
    return { sql: this.#bucketPlan(hay, outRt, step, tzOpt, "left").directLabel(), rt: outRt };
  }

  /** Zero literal of an exact numeric type (for `resample({ fill: "zero" })`, decision 0085). */
  #zeroLit(rt: RType): Frag {
    const base = rt.text.replace(/^LowCardinality\((.*)\)$/, "$1");
    return rt.kind === "decimal" ? `CAST(0, '${typeText(base)}')` : `to${typeText(base)}(0)`;
  }

  /** Nanoseconds since epoch as Int128 from a non-nullable DateTime or DateTime64 expression (for `stalenessCap`). */
  #instantNs(sql: Frag, rt: RType): Frag {
    if (!rt.text.startsWith("DateTime64")) return ["toInt128(toInt64(", sql, ")) * 1000000000"];
    const scale = 10n ** BigInt(9 - (rt.precision ?? 0));
    return scale === 1n ? ["toInt128(reinterpretAsInt64(", sql, "))"] : ["toInt128(reinterpretAsInt64(", sql, `)) * ${scale.toString()}`];
  }

  /**
   * Bucket label and integer index builders for `dt.floor` and `resample` (S15, S16, decision 0085).
   * `src` is non-nullable (NULLs already filtered out when the column is nullable).
   */
  #bucketPlan(
    src: Typed,
    outRt: RType,
    step: Duration,
    tzOpt: string | undefined,
    label: "left" | "right",
  ): {
    directLabel(): Frag;
    indexExpr(): Frag;
    labelFromIndex(kRef: Frag): Frag;
    monoBucket?: () => Frag;
    indexFromBucket?: (bRef: Frag) => Frag;
  } {
    const colTz = src.rt.kind === "date" ? (tzOpt ?? "UTC") : zoneOf(src.rt);
    const tz = tzOpt ?? colTz ?? "UTC";
    const isDT64 = outRt.text.startsWith("DateTime64");
    const prec = outRt.precision ?? 0;

    const toOutType = (inTz: Frag): Frag => {
      if (colTz === tz) return inTz;
      if (colTz !== undefined) return ["toTimeZone(", inTz, ", ", this.#litParam("String", colTz), ")"];
      if (!isDT64) return ["toDateTime(toInt64(", inTz, "))"];
      return prec === 0
        ? ["toDateTime64(toInt64(", inTz, "), 0)"]
        : ["toDateTime64(toDecimal128(reinterpretAsInt64(", inTz, `), ${prec}) / toDecimal128(${10 ** prec}, 0), ${prec})`];
    };
    const midnight = (d32: Frag, tzSlot: string): Frag =>
      toOutType(isDT64 ? ["toDateTime64(", d32, `, ${prec}, `, tzSlot, ")"] : ["toDateTime(", d32, ", ", tzSlot, ")"]);
    const d32Of = (tzSlot: string): Frag =>
      src.rt.kind === "date" ? (src.rt.text === "Date32" ? src.sql : ["toDate32(", src.sql, ")"]) : ["toDate32(", src.sql, ", ", tzSlot, ")"];
    const fromTicks = (ticks: Frag): Frag => {
      const val: Frag = !isDT64 || prec === 0 ? ticks : ["toDecimal128(", ticks, `, ${prec}) / toDecimal128(${10 ** prec}, 0)`];
      const fn = isDT64 ? "toDateTime64" : "toDateTime";
      const tail: Frag[] = [...(isDT64 ? [`, ${prec}`] : []), ...(colTz !== undefined ? [", ", this.#litParam("String", colTz)] : [])];
      return [`${fn}(`, val, ...tail, ")"];
    };

    const isCal = step.kind === "calendar";
    const ns = isCal ? 0n : BigInt(step.ns);
    // On both CH 26.8 and 26.12, 2-arg `toStartOfInterval(ts, toInterval<Unit>(n))` preserves exact DateTime/DateTime64(3|6|9)
    // types without pre-1970 clamping, matches S16's Thursday epoch anchor for multi-day UTC steps, and unlocks
    // AggregatingInOrderTransform + primary-key granule pruning (ADR 0235).
    const utcUnit =
      !isCal && colTz === "UTC" && tz === "UTC" && outRt.text === src.rt.text
        ? src.rt.text === "DateTime('UTC')" && ns % 1_000_000_000n === 0n && ns / 1_000_000_000n <= INT64_MAX
          ? { fn: "toIntervalSecond", units: ns / 1_000_000_000n, isDT64: false }
          : src.rt.text === "DateTime64(3, 'UTC')" && ns % 1_000_000n === 0n && ns / 1_000_000n <= INT64_MAX
            ? { fn: "toIntervalMillisecond", units: ns / 1_000_000n, isDT64: true }
            : src.rt.text === "DateTime64(6, 'UTC')" && ns % 1_000n === 0n && ns / 1_000n <= INT64_MAX
              ? { fn: "toIntervalMicrosecond", units: ns / 1_000n, isDT64: true }
              : src.rt.text === "DateTime64(9, 'UTC')" && ns <= INT64_MAX
                ? { fn: "toIntervalNanosecond", units: ns, isDT64: true }
                : undefined
        : undefined;
    const monoHooks = utcUnit
      ? {
          monoBucket: (): Frag => ["toStartOfInterval(", src.sql, `, ${utcUnit.fn}(`, this.#litParam("Int64", utcUnit.units.toString()), "))"],
          indexFromBucket: (bRef: Frag): Frag => [
            "intDiv(",
            utcUnit.isDT64 ? ["reinterpretAsInt64(", bRef, ")"] : ["toInt64(", bRef, ")"],
            ", ",
            this.#litParam("Int64", utcUnit.units.toString()),
            ")",
          ],
        }
      : {};
    const utcDirectLabel = utcUnit
      ? (): Frag => {
          const stepLit: Frag = [`${utcUnit.fn}(`, this.#litParam("Int64", utcUnit.units.toString()), ")"];
          const floored: Frag = ["toStartOfInterval(", src.sql, ", ", stepLit, ")"];
          return label === "left" ? floored : ["plus(", floored, ", ", stepLit, ")"];
        }
      : undefined;

    if (isCal || ns % DAY_NS === 0n) {
      const unit = isCal ? BigInt(step.months) : ns / DAY_NS;
      const toIdx = (d32: Frag): Frag =>
        isCal ? let1((x) => ["(toInt64(toYear(", x, ")) - 1970) * 12 + (toInt64(toMonth(", x, ")) - 1)"], d32) : ["toInt64(", d32, ")"];
      const fromIdx = (target: Frag): Frag =>
        isCal ? ["addMonths(toDate32(toInt32(0)), ", target, ")"] : ["toDate32(toInt32(", target, "))"];
      return {
        directLabel: () => {
          if (utcDirectLabel) return utcDirectLabel();
          const tzSlot = this.#litParam("String", tz);
          // For 16-bit `Date` (never pre-1970), `toStartOfInterval(..., toIntervalMonth(n))` returns `Date` (no 2106 clamping)
          // and keeps AggregatingInOrderTransform across all zones. Multi-day `toIntervalDay` clamps past 2106-02-07 on CH 26.8 (ADR 0235).
          if (src.rt.text === "Date" && label === "left" && isCal && unit <= INT64_MAX) {
            return ["toDateTime64(toStartOfInterval(", src.sql, ", toIntervalMonth(", this.#litParam("Int64", unit.toString()), ")), 0, ", tzSlot, ")"];
          }
          const d32 = d32Of(tzSlot);
          if (!isCal && unit === 1n && label === "left") return midnight(d32, tzSlot);
          const idx = toIdx(d32);
          if (!isCal && label === "left") {
            const uSlot = this.#litParam("Int64", unit.toString());
            return midnight(let1((x) => ["toDate32(toInt32(", x, " - toInt64(positiveModulo(", x, ", ", uSlot, "))))"], idx), tzSlot);
          }
          const floored: Frag = unit === 1n ? idx : (() => {
            const uSlot = this.#litParam("Int64", unit.toString());
            return let1((x) => [x, " - toInt64(positiveModulo(", x, ", ", uSlot, "))"], idx);
          })();
          const target: Frag = label === "left" ? floored : ["(", floored, " + ", this.#litParam("Int64", unit.toString()), ")"];
          return midnight(fromIdx(target), tzSlot);
        },
        indexExpr: () => {
          const idx = toIdx(d32Of(this.#litParam("String", tz)));
          if (unit === 1n) return idx;
          const uSlot = this.#litParam("Int64", unit.toString());
          return let1((x) => ["intDiv(", x, " - toInt64(positiveModulo(", x, ", ", uSlot, ")), ", uSlot, ")"], idx);
        },
        labelFromIndex: (kRef) => {
          const tzSlot = this.#litParam("String", tz);
          const kAdj: Frag = label === "left" ? kRef : ["(", kRef, " + 1)"];
          const target: Frag = unit === 1n ? kAdj : ["(", kAdj, " * ", this.#litParam("Int64", unit.toString()), ")"];
          return midnight(fromIdx(target), tzSlot);
        },
        ...monoHooks,
      };
    }

    const outTickNs = 10n ** BigInt(9 - prec);
    const stepTicks = ns / outTickNs;
    const rawTicks = (): Frag => {
      if (src.rt.kind === "date") {
        const tzSlot = this.#litParam("String", tz);
        return ["toInt128(reinterpretAsInt64(toDateTime64(", d32Of(tzSlot), `, ${prec}, `, tzSlot, ")))"];
      }
      const isSrc64 = src.rt.text.startsWith("DateTime64");
      const scale = 10n ** BigInt(prec - (isSrc64 ? (src.rt.precision ?? 0) : 0));
      const base: Frag = isSrc64 ? ["toInt128(reinterpretAsInt64(", src.sql, "))"] : ["toInt128(toInt64(", src.sql, "))"];
      return scale === 1n ? base : [base, ` * ${scale.toString()}`];
    };
    const originExpr = (): Frag => ["toInt128(reinterpretAsInt64(toDateTime64(toDate32(toInt32(0)), ", String(prec), ", ", this.#litParam("String", tz), ")))"];
    return {
      directLabel: () => {
        if (utcDirectLabel) return utcDirectLabel();
        if (label === "left" && outTickNs % ns === 0n) {
          if (src.rt.kind === "date") {
            const tzSlot = this.#litParam("String", tz);
            return ["toDateTime64(", d32Of(tzSlot), `, ${prec}, `, tzSlot, ")"];
          }
          if (outRt.text === src.rt.text) return src.sql;
        }
        const stepSlot = this.#litParam("Int128", stepTicks.toString());
        const addRight: Frag = label === "left" ? "" : [" + ", stepSlot];
        const ticks: Frag = tz === "UTC"
          ? let1((x) => ["toInt64(", x, " - toInt128(positiveModulo(", x, ", ", stepSlot, "))", addRight, ")"], rawTicks())
          : (() => {
            const orig = originExpr();
            return let1((x) => ["toInt64(", x, " - toInt128(positiveModulo(", x, " - ", orig, ", ", stepSlot, "))", addRight, ")"], rawTicks());
          })();
        return fromTicks(ticks);
      },
      indexExpr: () => {
        const stepSlot = this.#litParam("Int128", stepTicks.toString());
        const shifted: Frag = tz === "UTC" ? rawTicks() : ["(", rawTicks(), " - ", originExpr(), ")"];
        return let1((x) => ["toInt64(intDiv(", x, " - toInt128(positiveModulo(", x, ", ", stepSlot, ")), ", stepSlot, "))"], shifted);
      },
      labelFromIndex: (kRef) => {
        const kAdj: Frag = label === "left" ? ["toInt128(", kRef, ")"] : ["(toInt128(", kRef, ") + 1)"];
        const stepSlot = this.#litParam("Int128", stepTicks.toString());
        const ticks: Frag = tz === "UTC" ? ["toInt64(", kAdj, " * ", stepSlot, ")"] : ["toInt64(", originExpr(), " + ", kAdj, " * ", stepSlot, ")"];
        return fromTicks(ticks);
      },
      ...monoHooks,
    };
  }

  /**
   * Lower `resample(every, { on, by, tz, label, fill }).agg(measures)` (T2, S15/buckets, S16, decisions 0085 & 0235).
   * - `fill: "none"`: direct `GROUP BY` on bucket label (monotonic `toStartOfInterval` for UTC fixed steps and `Date`) and S5-keyed `by` keys.
   * - `fill: "zero" | "locf" | "linear"`: single-scan `ORDER BY ... k ASC WITH FILL STEP 1 INTERPOLATE (p AS toUInt8(0))`
   *   (eliminating the unmaterialized CTE double-scan on CH 26.8 while preserving `AggregatingInOrderTransform` on monotonic buckets),
   *   falling back to the `WITH cte AS (...) LEFT JOIN` shape only for non-nullable `Tuple` measures containing non-nullable `Enum`
   *   (CH 26.8 Code 691 on default gap row) or `map`/`opaque` `by` keys.
   */
  #resample(
    stage: Stage,
    node: Extract<PlanNode, { kind: "aggregate" }>,
    at: At,
    keptMeasures: readonly (readonly [string, Node, number])[],
  ): Stage {
    const b = node.bucket!;
    const onName = b.on.kind === "col" ? b.on.name : defect("resample bucket.on is not a column");
    const s1 = stage;
    const onCol0 = this.#col(s1, onName);
    const outRt = bucketRt(onCol0.rt, b.every, b.tz, false);
    const used = new Map<string, number>();
    uses([b.on], onCol0.rt.nullable ? 3 : 2, used);
    for (const [, expr] of node.keys) uses([expr], node.dropNullKeys && (expr.kind !== "col" || this.#col(s1, expr.name).rt.nullable) ? 3 : 2, used);
    uses(keptMeasures.map(([, expr]) => expr), 1, used, (name) => this.#col(s1, name).rt.kind === "decimal");
    const mark = { verbs: stage.verbs, last: stage.last };
    const joined = this.#join(stage, at, !stage.group && !stage.distinct && !stage.order && !stage.limit, used, () => false);
    const noFill = b.fill.policy === "none";

    let groupedCols: Column[] = [];
    let measureCols: Column[] = [];
    let labelFromIndex!: (kRef: Frag) => Frag;
    let indexFromBucket: ((bRef: Frag) => Frag) | undefined;
    const aggStage = this.#naming(joined, s1, mark, at, (s) => {
      const onRaw = this.expr(b.on, below(at, "bucket", "on"), s);
      if (onRaw.rt.nullable) s.where.push({ at, sql: span(at, "(", onRaw.sql, " IS NOT NULL)") });
      const onSrc: Typed = onRaw.rt.nullable ? { sql: ["assumeNotNull(", onRaw.sql, ")"], rt: nullable(onRaw.rt, false) } : onRaw;
      const plan = this.#bucketPlan(onSrc, outRt, b.every, b.tz, b.label);
      labelFromIndex = plan.labelFromIndex;
      indexFromBucket = !noFill ? plan.indexFromBucket : undefined;
      const headCol: Column = noFill
        ? { name: onName, rt: outRt, sql: span(at, plan.directLabel()), size: 1, named: at }
        : plan.monoBucket
          ? { name: `${RESERVED}b`, rt: outRt, sql: span(at, plan.monoBucket()), size: 1, named: at }
          : { name: `${RESERVED}k`, rt: t.Int64.rt, sql: span(at, plan.indexExpr()), size: 1, named: at };
      const keys = node.keys.map(([name, expr], i) => this.#column(name, expr, below(at, "keys", i, 1), at, s));
      if (node.dropNullKeys) for (const key of keys) if (key.rt.nullable) s.where.push({ at, sql: span(at, "(", this.#value(key, s), " IS NOT NULL)") });
      measureCols = keptMeasures.map(([name, expr, i]): Column => {
        const made = this.#column(name, expr, below(at, "measures", i, 1), at, s);
        return expr.kind === "agg" || expr.kind === "aggCall" ? { ...made, measure: true } : made;
      });
      groupedCols = keys.map((key, i) => this.#keyed(key, s, below(at, "keys", i, 1)));
      s.group = { at, keys: [this.#value(headCol, s), ...groupedCols.map((key) => this.#value(key, s))] };
      s.cols = noFill ? [headCol, ...groupedCols, ...measureCols] : [headCol, ...groupedCols, ...measureCols, { name: `${RESERVED}p`, rt: t.UInt8.rt, sql: "toUInt8(1)", size: 1, named: at }];
      delete s.dynamic;
      delete s.except;
    });
    if (noFill) return aggStage;

    const headAlias = inner(aggStage, 0);
    const kOutAlias = indexFromBucket ? `${RESERVED}k` : headAlias;
    const bAliases = groupedCols.map((_, i) => inner(aggStage, 1 + i));
    const mAliases = measureCols.map((_, i) => inner(aggStage, 1 + groupedCols.length + i));
    const pAlias = inner(aggStage, 1 + groupedCols.length + measureCols.length);

    const fill = b.fill;
    const cap = fill.stalenessCap;
    const filledRt = (rt: RType): RType =>
      fill.policy === "linear"
        ? nullable(t.Float64.rt, rt.nullable || cap !== undefined)
        : cap !== undefined
          ? nullable(rt, true)
          : rt;

    const outCols: (Col & { readonly uint8Bool?: true })[] = [
      { name: onName, rt: outRt },
      ...groupedCols.map((c) => ({ name: c.name, rt: c.rt, ...(c.uint8Bool ? { uint8Bool: true as const } : {}) })),
      ...measureCols.map((c) => ({ name: c.name, rt: filledRt(c.rt), ...(fill.policy !== "linear" && c.uint8Bool ? { uint8Bool: true as const } : {}) })),
    ];
    const outAliases = outCols.map((_, i) => `${RESERVED}f${i}`);
    const comma = (items: readonly Frag[]): Frag => items.flatMap((x, i) => (i ? [", ", x] : [x]));
    const canWithFill =
      groupedCols.every((c) => c.rt.kind !== "map" && c.rt.kind !== "opaque") &&
      measureCols.every((m) => !hasNonNullEnumInTuple(m.rt));
    const wrappedEnum = (m: Column): boolean => m.rt.kind === "enum" && !m.rt.nullable;

    let fillFrag: Frag;
    if (canWithFill) {
      const a = `${RESERVED}a${this.#stages++}`;
      const kExpr: Frag = indexFromBucket ? indexFromBucket(`${a}.${headAlias}`) : `${a}.${headAlias}`;
      const fillItems: Frag[] = [
        [kExpr, ` AS ${kOutAlias}`],
        ...bAliases.map((ba): Frag => `${a}.${ba} AS ${ba}`),
        ...measureCols.map((m, i): Frag =>
          wrappedEnum(m) ? `toNullable(${a}.${mAliases[i]!}) AS ${mAliases[i]!}` : `${a}.${mAliases[i]!} AS ${mAliases[i]!}`,
        ),
        ...(measureCols.length ? [`${a}.${pAlias} AS ${pAlias}`] : []),
      ];
      const orderKeys = [...bAliases.map((ba) => `${ba} ASC NULLS LAST`), `${kOutAlias} ASC WITH FILL STEP 1`].join(", ");
      const interp = measureCols.length ? ` INTERPOLATE (${pAlias} AS toUInt8(0))` : "";
      const filledSql: Frag = ["SELECT ", comma(fillItems), " FROM (", this.#print(aggStage, true), `) AS ${a} ORDER BY ${orderKeys}${interp}`];
      if (measureCols.length === 0 || (fill.policy === "zero" && !cap)) {
        const s = `${RESERVED}s${this.#stages++}`;
        const items: Frag[] = [
          [labelFromIndex(`${s}.${kOutAlias}`), ` AS ${outAliases[0]!}`],
          ...bAliases.map((ba, i): Frag => `${s}.${ba} AS ${outAliases[1 + i]!}`),
          ...measureCols.map((m, i): Frag => {
            const z = m.rt.nullable ? ["toNullable(", this.#zeroLit(m.rt), ")"] : this.#zeroLit(m.rt);
            return [`if(${s}.${pAlias} = 1, ${s}.${mAliases[i]!}, `, z, `) AS ${outAliases[1 + bAliases.length + i]!}`];
          }),
        ];
        fillFrag = ["SELECT ", comma(items), " FROM (", filledSql, `) AS ${s}`];
      } else {
        const s0 = `${RESERVED}g${this.#stages++}`, s = `${RESERVED}s${this.#stages++}`, tAlias = `${RESERVED}t`;
        const innerItems: Frag[] = [
          `${s0}.${kOutAlias} AS ${kOutAlias}`,
          [labelFromIndex(`${s0}.${kOutAlias}`), ` AS ${tAlias}`],
          ...bAliases.map((ba): Frag => `${s0}.${ba} AS ${ba}`),
          `${s0}.${pAlias} AS ${pAlias}`,
          ...measureCols.map((m, i): Frag => `${s0}.${mAliases[i]!} AS ${mAliases[i]!}`),
        ];
        const innerJoin: Frag = ["SELECT ", comma(innerItems), " FROM (", filledSql, `) AS ${s0}`];
        const part = bAliases.length ? `PARTITION BY ${bAliases.map((ba) => `${s}.${ba}`).join(", ")} ` : "";
        const wp = `OVER (${part}ORDER BY ${s}.${kOutAlias} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`;
        const wn = `OVER (${part}ORDER BY ${s}.${kOutAlias} ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)`;
        const present = `${s}.${pAlias} = 1`;
        const withinCap: Frag | undefined = cap ? (() => { const tNs = this.#instantNs(`${s}.${tAlias}`, outRt); return ["(", tNs, " - assumeNotNull(maxIf(", tNs, `, ${present}) ${wp})) <= `, this.#litParam("Int128", cap.ns)]; })() : undefined;

        const outerItems: Frag[] = [
          `${s}.${tAlias} AS ${outAliases[0]!}`,
          ...bAliases.map((ba, i): Frag => `${s}.${ba} AS ${outAliases[1 + i]!}`),
          ...measureCols.map((m, i): Frag => {
            const ref = `${s}.${mAliases[i]!}`, alias = outAliases[1 + bAliases.length + i]!;
            const wrapNull = (expr: Frag): Frag => (m.rt.nullable || wrappedEnum(m) ? expr : ["toNullable(", expr, ")"]);
            const emit = (cur: Frag, filled: Frag, nullableZero = false): Frag =>
              !cap ? [`if(${present}, `, cur, ", ", filled, `) AS ${alias}`] : [`if(${present}, `, wrapNull(cur), ", if(", withinCap!, ", ", nullableZero ? filled : wrapNull(filled), `, NULL)) AS ${alias}`];
            if (fill.policy === "zero") return emit(ref, ["toNullable(", this.#zeroLit(m.rt), ")"], true);
            const unwrap = (expr: string): string => (!m.rt.nullable && !/^(array|map|opaque)$/.test(m.rt.kind) ? `assumeNotNull(${expr})` : expr);
            const pickEdge = (fn: "argMaxIf" | "argMinIf", w: string): string => unwrap(`tupleElement(${fn}(tuple(${ref}), ${s}.${kOutAlias}, ${present}) ${w}, 1)`);
            if (fill.policy === "locf") return emit(!cap && wrappedEnum(m) ? `assumeNotNull(${ref})` : ref, pickEdge("argMaxIf", wp));
            const prevM = `toFloat64(${pickEdge("argMaxIf", wp)})`, nextM = `toFloat64(${pickEdge("argMinIf", wn)})`;
            const prevK = `assumeNotNull(maxIf(${s}.${kOutAlias}, ${present}) ${wp})`, nextK = `assumeNotNull(minIf(${s}.${kOutAlias}, ${present}) ${wn})`;
            return emit(`toFloat64(${ref})`, `(${prevM} + (${nextM} - ${prevM}) * (toFloat64(${s}.${kOutAlias} - ${prevK}) / toFloat64(${nextK} - ${prevK})))`);
          }),
        ];
        fillFrag = ["SELECT ", comma(outerItems), " FROM (", innerJoin, `) AS ${s}`];
      }
    } else {
      const cte = `${RESERVED}r${this.#stages++}`;
      const g = `${RESERVED}g${this.#stages++}`;
      const r = `${RESERVED}j${this.#stages++}`;
      const cteBody: Frag = indexFromBucket
        ? (() => {
            const a = `${RESERVED}a${this.#stages++}`;
            const cols: Frag[] = [
              [indexFromBucket(`${a}.${headAlias}`), ` AS ${kOutAlias}`],
              ...bAliases.map((ba): Frag => `${a}.${ba} AS ${ba}`),
              ...measureCols.map((_, i): Frag => `${a}.${mAliases[i]!} AS ${mAliases[i]!}`),
              `${a}.${pAlias} AS ${pAlias}`,
            ];
            return ["SELECT ", comma(cols), " FROM (", this.#print(aggStage, true), `) AS ${a}`];
          })()
        : this.#print(aggStage, true);
      const gridSql = bAliases.length
        ? `SELECT ${bAliases.join(", ")}, assumeNotNull(min(${kOutAlias})) + toInt64(arrayJoin(range(toUInt64(assumeNotNull(max(${kOutAlias})) - assumeNotNull(min(${kOutAlias})) + 1)))) AS ${kOutAlias} FROM ${cte} GROUP BY ${bAliases.join(", ")}`
        : `SELECT assumeNotNull(min(${kOutAlias})) + toInt64(arrayJoin(range(toUInt64(assumeNotNull(max(${kOutAlias})) - assumeNotNull(min(${kOutAlias})) + 1)))) AS ${kOutAlias} FROM ${cte} HAVING count() > 0`;
      const joinOn = bAliases.length
        ? `(${g}.${kOutAlias} = ${r}.${kOutAlias}) AND (tuple(${bAliases.map((ba) => `${g}.${ba}`).join(", ")}) = tuple(${bAliases.map((ba) => `${r}.${ba}`).join(", ")}))`
        : `(${g}.${kOutAlias} = ${r}.${kOutAlias})`;
      const rawM = (alias: string, rt: RType, qual: string): string =>
        !/^(array|map|opaque)$/.test(rt.kind) && !rt.nullable ? `assumeNotNull(${qual}.${alias})` : `${qual}.${alias}`;
      const ctePrefix: Frag = ["WITH ", cte, " AS (", cteBody, ") SELECT "];
      if (measureCols.length === 0 || (fill.policy === "zero" && !cap)) {
        const items: Frag[] = [
          [labelFromIndex(`${g}.${kOutAlias}`), ` AS ${outAliases[0]!}`],
          ...bAliases.map((ba, i): Frag => `${g}.${ba} AS ${outAliases[1 + i]!}`),
          ...measureCols.map((m, i): Frag => {
            const z = m.rt.nullable ? ["toNullable(", this.#zeroLit(m.rt), ")"] : this.#zeroLit(m.rt);
            return [`if(ifNull(${r}.${pAlias}, 0) = 1, ${rawM(mAliases[i]!, m.rt, r)}, `, z, `) AS ${outAliases[1 + bAliases.length + i]!}`];
          }),
        ];
        fillFrag = [ctePrefix, comma(items), ` FROM (${gridSql}) AS ${g}${measureCols.length ? ` LEFT JOIN ${cte} AS ${r} ON ${joinOn}` : ""}`];
      } else {
        const s = `${RESERVED}s${this.#stages++}`, tAlias = `${RESERVED}t`;
        const innerItems: Frag[] = [
          `${g}.${kOutAlias} AS ${kOutAlias}`,
          [labelFromIndex(`${g}.${kOutAlias}`), ` AS ${tAlias}`],
          ...bAliases.map((ba): Frag => `${g}.${ba} AS ${ba}`),
          `ifNull(${r}.${pAlias}, 0) AS ${pAlias}`,
          ...measureCols.map((m, i): Frag => `${rawM(mAliases[i]!, m.rt, r)} AS ${mAliases[i]!}`),
        ];
        const innerJoin: Frag = ["SELECT ", comma(innerItems), ` FROM (${gridSql}) AS ${g} LEFT JOIN ${cte} AS ${r} ON ${joinOn}`];
        const part = bAliases.length ? `PARTITION BY ${bAliases.map((ba) => `${s}.${ba}`).join(", ")} ` : "";
        const wp = `OVER (${part}ORDER BY ${s}.${kOutAlias} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`;
        const wn = `OVER (${part}ORDER BY ${s}.${kOutAlias} ROWS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING)`;
        const present = `${s}.${pAlias} = 1`;
        const withinCap: Frag | undefined = cap ? (() => { const tNs = this.#instantNs(`${s}.${tAlias}`, outRt); return ["(", tNs, " - assumeNotNull(maxIf(", tNs, `, ${present}) ${wp})) <= `, this.#litParam("Int128", cap.ns)]; })() : undefined;

        const outerItems: Frag[] = [
          `${s}.${tAlias} AS ${outAliases[0]!}`,
          ...bAliases.map((ba, i): Frag => `${s}.${ba} AS ${outAliases[1 + i]!}`),
          ...measureCols.map((m, i): Frag => {
            const ref = `${s}.${mAliases[i]!}`, alias = outAliases[1 + bAliases.length + i]!;
            const wrapNull = (expr: Frag): Frag => (m.rt.nullable ? expr : ["toNullable(", expr, ")"]);
            const emit = (cur: Frag, filled: Frag, nullableZero = false): Frag =>
              !cap ? [`if(${present}, `, cur, ", ", filled, `) AS ${alias}`] : [`if(${present}, `, wrapNull(cur), ", if(", withinCap!, ", ", nullableZero ? filled : wrapNull(filled), `, NULL)) AS ${alias}`];
            if (fill.policy === "zero") return emit(ref, ["toNullable(", this.#zeroLit(m.rt), ")"], true);
            const unwrap = (expr: string): string => (!m.rt.nullable && !/^(array|map|opaque)$/.test(m.rt.kind) ? `assumeNotNull(${expr})` : expr);
            const pickEdge = (fn: "argMaxIf" | "argMinIf", w: string): string => unwrap(`tupleElement(${fn}(tuple(${ref}), ${s}.${kOutAlias}, ${present}) ${w}, 1)`);
            if (fill.policy === "locf") return emit(ref, pickEdge("argMaxIf", wp));
            const prevM = `toFloat64(${pickEdge("argMaxIf", wp)})`, nextM = `toFloat64(${pickEdge("argMinIf", wn)})`;
            const prevK = `assumeNotNull(maxIf(${s}.${kOutAlias}, ${present}) ${wp})`, nextK = `assumeNotNull(minIf(${s}.${kOutAlias}, ${present}) ${wn})`;
            return emit(`toFloat64(${ref})`, `(${prevM} + (${nextM} - ${prevM}) * (toFloat64(${s}.${kOutAlias} - ${prevK}) / toFloat64(${nextK} - ${prevK})))`);
          }),
        ];
        fillFrag = [ctePrefix, comma(outerItems), " FROM (", innerJoin, `) AS ${s}`];
      }
    }

    const next = this.#open(["(", span(at, fillFrag), ")"], outCols, at, (_, i) => outAliases[i]!);
    next.verbs = 1;
    return next;
  }

  /** Shift a `Date`, `Date32`, `DateTime`, or `DateTime64` by a fixed or calendar duration (`plus` / `minus`, §5.1, T5). */
  #shiftTime(hay: Typed, by: Duration, add: boolean): Typed {
    const verb = add ? "plus" : "minus";
    if (hay.rt.kind === "date") {
      if (by.kind === "calendar") {
        return { sql: [`${verb}(`, hay.sql, ", toIntervalMonth(", this.#litParam("Int64", String(by.months)), "))"], rt: hay.rt };
      }
      return { sql: [`${verb}(`, hay.sql, ", toIntervalDay(", this.#litParam("Int64", (BigInt(by.ns) / DAY_NS).toString()), "))"], rt: hay.rt };
    }
    const colTz = zoneOf(hay.rt);
    if (by.kind === "calendar") {
      return { sql: [`${verb}(`, hay.sql, ", toIntervalMonth(", this.#litParam("Int64", String(by.months)), "))"], rt: hay.rt };
    }
    const ns = BigInt(by.ns);
    const digits = 9 - /0*$/.exec(by.ns.slice(-9).padStart(9, "0"))![0].length;
    const inPrec = hay.rt.precision ?? 0;
    const outPrec = Math.max(inPrec, digits);
    const outRt = digits > inPrec ? nullable(t.DateTime64(outPrec, colTz).rt, hay.rt.nullable) : hay.rt;
    const shiftBy = (base: Frag, count: bigint, unit: "Second" | "Millisecond" | "Microsecond" | "Nanosecond"): Frag => [
      `${verb}(`, base, `, toInterval${unit}(`, this.#litParam("Int64", count.toString()), "))",
    ];
    if (digits === 0) return { sql: shiftBy(hay.sql, ns / 1_000_000_000n, "Second"), rt: outRt };
    const [unit, unitPrec, div] =
      digits <= 3
        ? (["Millisecond", 3, 1_000_000n] as const)
        : digits <= 6
          ? (["Microsecond", 6, 1_000n] as const)
          : (["Nanosecond", 9, 1n] as const);
    const total = ns / div;
    const raw: Frag =
      total <= INT64_MAX
        ? shiftBy(hay.sql, total, unit)
        : shiftBy(shiftBy(hay.sql, ns / 1_000_000_000n, "Second"), (ns % 1_000_000_000n) / div, unit);
    const gotPrec = Math.max(inPrec, unitPrec);
    const sql: Frag =
      gotPrec === outPrec
        ? raw
        : colTz !== undefined
          ? ["toDateTime64(", raw, `, ${outPrec}, `, this.#litParam("String", colTz), ")"]
          : ["toDateTime64(", raw, `, ${outPrec})`];
    return { sql, rt: outRt };
  }
}

const DAY_NS = 86_400_000_000_000n;
const INT64_MAX = 9_223_372_036_854_775_807n;

/**
 * An instant where its type is read and not only its value: selected, assigned, passed on. Its slot is typed in UTC
 * (`slotType`), so it is brought back to the type it was given, and no instant moves (pinned in test/engine.test.ts).
 * The only text written is type text and the names of two functions (L8):
 *   - a type that names a zone is a `CAST` to that type;
 *   - a type that names none cannot be cast to from a zoned value, because the server keeps the zone the value has.
 *     It is reached through a number, which has no zone: epoch seconds for a `DateTime`, and a decimal of seconds at
 *     the type's precision for a `DateTime64`.
 * Beside a comparison nothing is converted: the key is compared with the slot itself. A composite that holds
 * instants is left as it is sent, typed in UTC: nothing reads the zone of an element, and no value of one can be bound.
 */
function stated(sql: string, type: string, sent: string, compared: boolean): string {
  // Only an instant is sent as another type than its own. A list of them stands in `isIn` alone, which compares.
  if (compared || type === sent || !type.startsWith("DateTime")) return sql;
  if (type.endsWith("')")) return `CAST(${sql} AS ${typeText(type)})`;
  const precision = /^DateTime64\((\d)\)$/.exec(type)?.[1];
  return precision === undefined ? `CAST(toUnixTimestamp(${sql}) AS ${typeText(type)})` : `CAST(CAST(${sql} AS ${typeText(`Decimal(38, ${precision})`)}) AS ${typeText(type)})`;
}

/**
 * A float as a key, under `distinct` and in `nunique`: every NaN one value and -0 the value 0 (S5). The server keeps a
 * float by its bits, and the bits of NaN depend on the machine and the function. `Nullable` and the type are kept.
 */
function identity(sql: Frag, rt: RType): Frag {
  if (rt.kind !== "float") return sql;
  const key = ["if(isNaN(", sql, "), nan, ", sql, " + 0)"];
  return rt.bits === 32 ? ["toFloat32(", key, ")"] : key;
}

/**
 * The mean of integers is the exact sum over the count (S14): the sum of 32 and 64 bits is taken in 128, and of 128
 * in 256, so it does not wrap. Of 8 and 16 bits the server's own 64-bit sum cannot wrap below 2^48 rows. Of 256 bits
 * there is nothing wider, and the mean is taken over the values as `Float64`: it cannot wrap, and it is not exact (§17).
 */
function exactMean(sql: Frag, rt: RType): Frag {
  const bits = rt.kind === "int" ? (rt.bits ?? 64) : 0;
  if (bits < 32) return sql;
  return bits === 256 ? ["toFloat64(", sql, ")"] : [`to${rt.signed === false ? "U" : ""}Int${bits === 128 ? 256 : 128}(`, sql, ")"];
}

/**
 * The sum of a decimal of 19 to 38 digits is taken in 76 and brought back to 38, so it is exact or the query fails
 * with the server's overflow error (S13); the server's own sum of one would wrap. Of up to 18 digits the server sums
 * in 38, which no table fills. Of more than 38 there is nothing wider, and the sum can wrap (§17).
 */
function exactSum(sql: Frag, rt: RType, fn = "sum"): Frag {
  const digits = rt.kind === "decimal" ? (rt.bits ?? 38) : 0;
  return digits > 18 && digits <= 38 ? ["toDecimal128(", CALL, `${fn}(toDecimal256(`, sql, `, ${u8(rt.scale ?? 0)}))`, OVER, `, ${u8(rt.scale ?? 0)})`] : [CALL, `${fn}(`, sql, ")", OVER];
}

// ---- decimals and whole numbers (S13, S14, S27; decision 0045, experiment E20) ---------------------------------------
//
// What the server's own operators do with a decimal depends on the widths it finds: a product of two decimals of 38 digits wraps
// with no error, a sum of two of different places wraps where one is rescaled, an integer beside a decimal is taken at the
// decimal's width whatever its own, and a comparison rescales one side and, on 26.8, answers wrongly where that leaves the width.
// So every operand is first a decimal of a width in which the operation cannot leave: 128 bits where both have at most 64, and
// otherwise 256, from which a result of at most 38 digits is brought back by a conversion that fails where it does not fit.

export interface Typed { readonly sql: Frag; readonly rt: RType; readonly uint8Bool?: true }
type Comparison = "EQ" | "NEQ" | "LT" | "LTE" | "GT" | "GTE";

/** The variables of a function the printer writes around a lowering that reads a large operand more than once: reserved names (§10). */
const [X, Y] = [`${RESERVED}x`, `${RESERVED}y`];

/**
 * Maximum rendered character length of a pure scalar operand that `let1`/`let2` inlines
 * directly instead of wrapping in `arrayMap(...)[1]` (experiment E21 / #269, decision 0106).
 *
 * Strictly L13-linear: any operand <= INLINE_MAX expands by a small fixed factor at most once
 * before crossing INLINE_MAX, after which enclosing `let1`/`let2` calls emit `arrayMap` (+O(1)).
 * `canInline` short-circuits past INLINE_MAX (O(1) time) and refuses aggregates, windows,
 * lambdas, and subqueries.
 */
const INLINE_MAX = 160;

function canInline(frag: Frag): boolean {
  let size = 0;
  const todo: Frag[] = [frag];
  while (todo.length) {
    const f = todo.pop()!;
    if (typeof f === "string") {
      if (f.includes("->") || /\bSELECT\b/.test(f) || /\bOVER\b/.test(f)) return false;
      size += f.length;
      if (size > INLINE_MAX) return false;
    } else if (f instanceof Ref) {
      size += f.text.length;
      if (size > INLINE_MAX) return false;
    } else if (f instanceof Span) {
      todo.push(f.body);
    } else if (Array.isArray(f)) {
      for (let i = f.length - 1; i >= 0; i--) todo.push(f[i]!);
    } else {
      // Windowed, Over, or Call: never duplicate aggregates or windows.
      return false;
    }
  }
  return true;
}

/** Wrap a non-atomic fragment in parentheses when substituting directly so operator precedence cannot leak. */
const ATOM_RE = /^(?:_chdf_\d+\.`(?:[^`\\]|\\.)*`|[A-Za-z0-9_]+|\{_chdf_p\d+:[^}]+\})$/;
function isAtomic(frag: Frag): boolean {
  let cur: Frag = frag;
  while (true) {
    if (cur instanceof Ref) return true;
    if (typeof cur === "string") return ATOM_RE.test(cur);
    if (cur instanceof Span) { cur = cur.body; continue; }
    if (Array.isArray(cur) && cur.length === 1) { cur = cur[0]!; continue; }
    return false;
  }
}
function atom(frag: Frag): Frag {
  return isAtomic(frag) ? frag : ["(", frag, ")"];
}

/**
 * `body` over two operands: inlines short pure scalar fragments so ClickHouse's ActionsDAG CSE
 * runs vectorized without per-row `ColumnArray` wrapping (24–47% faster on 50M rows, E21),
 * falling back to `arrayMap` past `INLINE_MAX` so nested plans stay linear (L13).
 */
function let2At(depth: number, forceBind: boolean, body: (x: Frag, y: Frag) => Frag, x: Frag, y: Frag): Frag {
  const vx = depth === 0 ? X : `${X}${depth}`;
  const vy = depth === 0 ? Y : `${Y}${depth}`;
  const ix = forceBind ? isAtomic(x) : canInline(x);
  const iy = forceBind ? isAtomic(y) : canInline(y);
  if (ix && iy) return body(atom(x), atom(y));
  if (ix) return [`arrayMap(${vy} -> `, body(atom(x), vy), ", [", y, "])[1]"];
  if (iy) return [`arrayMap(${vx} -> `, body(vx, atom(y)), ", [", x, "])[1]"];
  return [`arrayMap((${vx}, ${vy}) -> `, body(vx, vy), ", [", x, "], [", y, "])[1]"];
}
function let2(body: (x: Frag, y: Frag) => Frag, x: Frag, y: Frag): Frag {
  return let2At(0, false, body, x, y);
}
/** The same over one operand. */
function let1(body: (x: Frag) => Frag, x: Frag): Frag {
  if (canInline(x)) return body(atom(x));
  return [`arrayMap(${X} -> `, body(X), ", [", x, "])[1]"];
}
function letN(xs: readonly Frag[], body: (args: readonly Frag[]) => Frag): Frag {
  const complex: number[] = [];
  const slots: Frag[] = xs.map((x, i) => {
    if (canInline(x)) return atom(x);
    const v = `${RESERVED}l${i}`;
    complex.push(i);
    return v;
  });
  if (complex.length === 0) return body(slots);
  const vars = complex.map((i) => slots[i] as string);
  const inputs = complex.map((i) => ["[", xs[i]!, "]"] as Frag);
  const head = vars.length === 1 ? vars[0]! : `(${vars.join(", ")})`;
  return [`arrayMap(${head} -> `, body(slots), ", ", ...joined(inputs, ", "), ")[1]"];
}
/**
 * Whether any of `tests` holds, written as the function `or`: the operators ` OR ` and ` AND ` in the SQL are the plan's own
 * `or` and `and` (§5.4) and the presence flags (§10), and a guard of a lowering is neither.
 */
const anyOf = (tests: readonly Frag[]): Frag => (tests.length === 1 ? tests[0]! : ["or(", ...tests.flatMap((test, i) => [i ? ", " : "", test]), ")"]);
/**
 * A constant of the printer's whose type matters, a scale or a 0 or 1 that stands in for an integer: unsigned, whatever else the
 * statement holds. On 26.8 under the old analyzer a literal in an aggregate's argument or in a grouping key is bound to the
 * constant of the same text that the WHERE left behind, and a parameter of a signed type leaves a signed one: after
 * `WHERE k < {p:Int16}` with p sent as 2, `sum(toDecimal128(x, 2))` is error 43, and `sum(if(c, 0, u))` over an unsigned `u` is
 * a number nobody stored (experiment E20, `collide.ts`). The conversion is right whichever constant the literal was bound to.
 */
const u8 = (n: number): string => `${U8}${n}${U8}`;
/**
 * The mark of a constant `u8` wrote, which `render` writes `toUInt8(n)`, or `n` under a window outside every aggregate call: on 26.8
 * under the old analyzer what is computed over a window's result has its constants folded only where they are literals, and
 * `toDecimal128(sum(x) OVER (), toUInt8(4))` is error 44 (conformance of #253). There a literal meets no constant the WHERE left,
 * which is computed before the window (experiment E20).
 */
const U8 = "\u0000";
const U8_MARKS = /\u0000(\d+)\u0000/g;

/**
 * Exact Float32/Float64 -> Int128/UInt128/Int256/UInt256 conversion via IEEE-754 bit extraction (decision 0094, #223).
 * Evaluates `x` once via `arrayMap` (L13) and returns NULL for NULL, NaN, ±Inf, fractions, or out-of-range values identically on 26.8 and 26.11.
 */
function wideWhole(to: string, x: Frag): Frag {
  const s = to.startsWith("Int"), b = to.endsWith("256") ? 256 : 128, m = 1023 + (s ? b - 1 : b);
  const mag = (c: string): string => `bitShiftLeft(toUInt256(bitOr(_chdf_f, 4503599627370496)), toUInt16(if(and(_chdf_e >= 1075, ${c}), _chdf_e - 1075, 0)))`;
  const big = s
    ? `if(bitShiftRight(_chdf_u, 63) = 0, if(_chdf_e < ${m}, to${to}(${mag(`_chdf_e < ${m}`)}), NULL), if(or(_chdf_e < ${m}, and(_chdf_e = ${m}, _chdf_f = 0)), -to${to}(${mag(`_chdf_e <= ${m}`)} - 1) - 1, NULL))`
    : `if(and(bitShiftRight(_chdf_u, 63) = 0, _chdf_e < ${m}), ${b === 256 ? mag(`_chdf_e < ${m}`) : `to${to}(${mag(`_chdf_e < ${m}`)})`}, NULL)`;
  return [
    `arrayMap(_chdf_x -> arrayMap(_chdf_u -> arrayMap((_chdf_e, _chdf_f) -> if(or(isNull(_chdf_x), not(isFinite(_chdf_x))), CAST(NULL AS Nullable(${to})), if(_chdf_e < 1075, to${to}(accurateCastOrNull(_chdf_x, '${s ? "Int64" : "UInt64"}')), ${big})), [bitAnd(bitShiftRight(_chdf_u, 52), 2047)], [bitAnd(_chdf_u, 4503599627370495)])[1], [reinterpretAsUInt64(ifNull(_chdf_x, 0.0))])[1], [toFloat64(`,
    x,
    ")])[1]",
  ];
}

/** A key of a join, `x`, in its form (`KeyForm`): what the server compares by its bits as `eq` compares the two keys (S6, S27). */
function keyed(form: KeyForm, x: Frag): Frag {
  switch (form.as) {
    case "it": return x;
    case "cast": return [`to${form.to}(`, x, ")"];
    case "float": return ["if(isNaN(", x, "), NULL, ", x, " + 0)"];
    // Exact on every server: accurateCastOrNull for <=64-bit ints, exact IEEE-754 bit extraction for 128/256-bit ints.
    case "whole": return /^(Int|UInt)(128|256)$/.test(form.to) ? wideWhole(form.to, x) : ["accurateCastOrNull(", x, `, '${form.to}')`];
    case "units": return ["if(trunc(", x, ") = ", x, `, to${form.to}(`, x, "), NULL)"];
    case "decimal": return ["toDecimal256(", x, `, ${u8(form.scale)})`];
    case "date32": return ["toDate32(", x, ")"];
    // The seconds since the epoch, exactly: a DateTime64 is a decimal of its precision, and a DateTime its seconds as a number.
    case "instant": return ["toDecimal128(", form.seconds ? ["toUInt32(", x, ")"] : x, `, ${u8(form.precision)})`];
    case "label": return ["toString(", x, ")"];
    case "trim": return form.label ? ["trimRight(toString(", x, "), char(0))"] : ["trimRight(", x, ", char(0))"];
  }
}

/**
 * A key of an order written so that it sorts the other way, exactly and for every value of its type, where the order's other keys go
 * the other way (#210): an integer, a date, a time, an Enum and an IPv4 by the bits of their number turned over, which no value
 * overflows; a float and a decimal by negation, which keeps NaN and ties the two zeros; a Bool by its negation. A text, a UUID and an
 * IPv6 have no such writing, and refuse by name.
 */
function against(key: Typed, kernel: string): Frag {
  const { kind, text } = key.rt;
  switch (kind) {
    case "int": return ["bitNot(", key.sql, ")"];
    case "float": case "decimal": return ["negate(", key.sql, ")"];
    case "bool": return ["not(", key.sql, ")"];
    case "date": return [text === "Date32" ? "bitNot(toInt32(" : "bitNot(toUInt16(", key.sql, "))"];
    case "time": return [text.startsWith("DateTime64") ? "bitNot(reinterpretAsInt64(" : "bitNot(toUInt32(", key.sql, "))"];
    case "enum": return ["bitNot(toInt16(", key.sql, "))"];
    default:
      if (kind === "ip" && text === "IPv4") return ["bitNot(toUInt32(", key.sql, "))"];
      // Pass 1 refuses it by name (expr.ts, `ordered`): this is the same refusal, where a plan reaches the printer without pass 1.
      return notYet(`Compiling ${kernel}() over an order whose keys go in both directions, with ${text || "a value of no known type"} against the first key's direction`, "Give that key the first key's direction, or reverse every key: first in one order is last in the other.");
  }
}

/** Where a key that can (`meetsNothing`) is a value that meets nothing: false or NULL where it is NULL. */
function voidOf(form: KeyForm, x: Frag): Frag {
  return form.as === "float" ? ["isNaN(", x, ")"] : form.as === "units" ? ["(trunc(", x, ") != ", x, ")"] : ["(isNotNull(", x, ") AND isNull(", keyed(form, x), "))"];
}
/** 0 or 1 as a decimal of a type: a constant of the operand's own type, so that standing in for one changes no type. */
const constant = (value: 0 | 1, rt: RType): string => `toDecimal${magnitude(rt) + 1}(${value}, ${u8(rt.scale ?? 0)})`;
/**
 * `wide`, a decimal of 256 bits and `places` places that can be NULL, brought to `out` bits at `scale`: 0 where it is NULL, with
 * the NULL put back over it. A conversion fails where the value is past its bits, and under a NULL the server computes a value all the same, from
 * whatever is stored under the NULL and the other operand as it stands (a table keeps what `nullIf` and `if` left there). That
 * value is nobody's, and it must not fail the query.
 */
const broughtBack = (wide: Frag, places: number, out: 128 | 256, scale: number): Frag =>
  let1((x) => ["if(isNull(", x, "), NULL, ", `toDecimal${out}(ifNull(`, x, `, toDecimal256(0, ${u8(places)})), ${u8(scale)}))`], wide);

/** An operand as a decimal of `width` bits at its own scale: a conversion that multiplies nothing. One that is that already stands. */
function decimal(x: Typed, width: 128 | 256): Frag {
  return x.rt.kind === "decimal" && magnitude(x.rt) === width - 1 ? x.sql : [`toDecimal${width}(`, x.sql, `, ${u8(x.rt.scale ?? 0)})`];
}

/** `+`, `-` and `*` with a decimal on either side and no float: exact, or the query fails (S13). `rt` is the result's type. */
function exact(symbol: string, a: Typed, b: Typed, rt: RType): Frag {
  const top = Math.max(magnitude(a.rt), magnitude(b.rt));
  // Two operands of at most 64 bits cannot leave 128, whatever they hold.
  if (top <= 64) return ["(", decimal(a, 128), ` ${symbol} `, decimal(b, 128), ")"];
  const wide: Frag = ["(", decimal(a, 256), ` ${symbol} `, decimal(b, 256), ")"];
  const scale = rt.scale ?? 0;
  // Two of at most 128 bits cannot leave 256, and the conversion back fails where the result is past 128 (error 407), whatever
  // `decimal_check_overflow` says. A NULL beside the largest UInt128 is NULL, and not that failure (`broughtBack`).
  if (top <= 128) return a.rt.nullable || b.rt.nullable ? broughtBack(wide, scale, 128, scale) : ["toDecimal128(", wide, `, ${u8(scale)})`];
  // With an operand of more than 128 bits there is nothing above: the result can wrap, or fail on a server that checks (§17).
  // Where one is NULL neither happens: both stand as 0 there, and the result is the NULL.
  if (!a.rt.nullable && !b.rt.nullable) return wide;
  return let2((x, y) => {
    const none = anyOf([...(a.rt.nullable ? [["isNull(", x, ")"] as Frag] : []), ...(b.rt.nullable ? [["isNull(", y, ")"] as Frag] : [])]);
    const still = (arg: Frag, t: Typed): Frag => decimal({ sql: ["if(", none, `, ${t.rt.kind === "decimal" ? constant(0, t.rt) : u8(0)}, `, arg, ")"], rt: t.rt }, 256);
    return ["if(", none, ", NULL, (", still(x, a), ` ${symbol} `, still(y, b), "))"];
  }, a.sql, b.sql);
}

/**
 * A decimal quotient at `scale` (S13): rounded half away from zero, or truncated, NULL on a zero divisor, in `out` bits.
 *
 * The server's own quotient has the places of its dividend, truncated, and refuses a dividend of fewer places than the divisor.
 * So the dividend is given the places of the result and one more, the guard digit, or the divisor's where those are more: the
 * rounding reads the first place past the scale, and further places change nothing. Over `nullIf(divisor, 0)` the server gives
 * NULL and divides nothing. The dividend's units times ten to the places added is the largest number the server holds on the way:
 * where the types say it fits 128 bits, or 256, the server's division is exact. Where they do not, `divideDecimal` carries any
 * dividend, and fails where the quotient with its guard digit is past 76 digits. It fails on a zero divisor too, and on a NULL
 * one, which is a zero underneath, so there the divisor is 1 and the dividend 0, in the branch the server may compute and not take.
 * A NULL dividend is NULL whatever is stored under it: the server's division gives a value there too, which is brought back as
 * 0 where it would have to fit fewer bits (`broughtBack`), and `divideDecimal` is given 0 over 1 wherever there is no quotient.
 */
function quotient(a: Typed, b: Typed, scale: number, truncate: boolean, out: 128 | 256): Frag {
  const guard = truncate ? scale : scale + 1;
  const places = Math.max(guard, b.rt.scale ?? 0);
  const need = magnitude(a.rt) + Math.ceil((places - (a.rt.scale ?? 0) + (b.rt.scale ?? 0)) * Math.log2(10));
  const width = need <= 126 && magnitude(b.rt) <= 127 ? 128 : need <= 254 && magnitude(b.rt) <= 255 ? 256 : 0;
  const rounded = (q: Frag): Frag => (truncate ? q : ["round(", q, `, ${scale})`]);
  if (width) {
    const q = rounded([`(toDecimal${width}(`, a.sql, `, ${u8(places)}) / nullIf(`, decimal(b, width), ", 0))"]);
    // In the width it was computed in, the quotient at one place fewer always fits. Brought from 256 bits to 128 it can fail,
    // and under a NULL dividend it must not.
    return width > out && a.rt.nullable ? broughtBack(q, places, out, scale) : [`toDecimal${out}(`, q, `, ${u8(scale)})`];
  }
  // Where there is no quotient: a NULL on either side, or a zero divisor. There the dividend is 0 and the divisor 1, before either
  // is made a decimal: an integer is one by a conversion, which fails for a UInt256 past 2^255 on the newer servers.
  return let2((x, y) => {
    const none = anyOf([...(a.rt.nullable ? [["isNull(", x, ")"] as Frag] : []), ...(b.rt.nullable ? [["isNull(", y, ")"] as Frag] : []), [y, " = 0"]]);
    const own = (t: Typed, arg: Frag, value: 0 | 1): Frag =>
      t.rt.kind === "decimal" ? ["if(", none, `, ${constant(value, t.rt)}, `, arg, ")"] : [`toDecimal${magnitude(t.rt) <= 127 ? 128 : 256}(if(`, none, `, ${u8(value)}, `, arg, `), ${u8(0)})`];
    // One place more than the scale whichever the rounding, which the conversion truncates away: on 26.8 `divideDecimal` gives 0 for a
    // dividend of one digit that it has no zero to append to, 0.01 over 1 at two places (experiment E20).
    const divided: Frag = ["divideDecimal(", own(a, x, 0), ", ", own(b, y, 1), `, ${u8(scale + 1)})`];
    return ["if(", none, ", NULL, ", [`toDecimal${out}(`, rounded(divided), `, ${u8(scale)})`], ")"];
  }, a.sql, b.sql);
}

/**
 * The exact sum of a decimal, for a quotient that brings its own result back: an input of up to 64 bits as the server sums it,
 * in 38 digits, which no table can fill; one of up to 38 digits in 76; a wider one as the server sums it, which can wrap (S13, §17).
 * Over no value it is NULL, so its type says it can be.
 */
function total(sql: Frag, rt: RType, fn = "sum"): Typed {
  const [bits, scale] = [magnitude(rt), rt.scale ?? 0];
  return { sql: [CALL, `${fn}(`, bits > 64 && bits <= 127 ? ["toDecimal256(", sql, `, ${u8(scale)})`] : sql, ")", OVER], rt: nullable(t.Decimal(bits > 64 ? 76 : 38, scale).rt) };
}

/** Render an exact S13 decimal product expression over two SQL fragments (shared by `src/mv.ts`). */
export function decimalExactMulSql(aSql: string, aRt: RType, bSql: string, bRt: RType, prodRt: RType): string {
  return render(exact("*", { sql: aSql, rt: aRt }, { sql: bSql, rt: bRt }, prodRt)).sql;
}

/** Render an exact S13 decimal quotient expression over two SQL fragments (shared by `src/mv.ts`). */
export function decimalQuotientSql(
  numSql: string,
  numRt: RType,
  denSql: string,
  denRt: RType,
  scale: number,
  out: 128 | 256,
  truncate = false,
): string {
  return render(quotient({ sql: numSql, rt: numRt }, { sql: denSql, rt: denRt }, scale, truncate, out)).sql;
}

/**
 * `floordiv` and `mod` (S14): NULL on a zero divisor, and for the least value of a signed type by -1. Of an integer, by a divisor of
 * its type: the server's quotient rounds toward zero, and is one too many where the remainder is not zero and has not the
 * divisor's sign; the remainder then lacks the divisor. Of a float, by any number: `floor(a / b)`, and `a - b * floor(a / b)`,
 * in Float64, given back in the dividend's width.
 */
function whole(mod: boolean, a: Typed, b: Typed): Frag {
  if (a.rt.kind === "float") {
    const as64 = (x: Typed): Frag => (x.rt.kind === "float" && x.rt.bits !== 32 ? x.sql : ["toFloat64(", x.sql, ")"]);
    const divisor: Frag = ["nullIf(", as64(b), ", 0)"];
    const made: Frag = mod ? let2((x, y) => [x, " - ", y, " * floor(", x, " / ", y, ")"], as64(a), divisor) : ["floor(", as64(a), " / ", divisor, ")"];
    return a.rt.bits === 32 ? ["toFloat32(", made, ")"] : made;
  }
  const type = a.rt.text;
  if (a.rt.signed === false) return mod ? [`to${type}(moduloOrNull(`, a.sql, ", ", b.sql, "))"] : ["intDivOrNull(", a.sql, ", ", b.sql, ")"];
  return let2((x, y) => {
    const down: Frag = ["(sign(moduloOrZero(", x, ", ", y, ")) * sign(", y, ") < 0)"];
    return mod ? [`to${type}(moduloOrNull(`, x, ", ", y, ") + ", y, " * ", down, ")"] : [`to${type}(intDivOrNull(`, x, ", ", y, ") - ", down, ")"];
  }, a.sql, b.sql);
}

/**
 * A comparison with a decimal on one side that the server would rescale (S27, issue #160), or nothing where the two stand as they
 * are. Beside an integer the decimal is compared by its whole parts, the floor or the ceiling, as an Int256, with nothing scaled:
 * d < i is floor(d) < i, d <= i is ceil(d) <= i, and d = i is both at once. They are taken in 76 digits, since the floor of a
 * decimal's least value wraps in its own width. Two decimals of different places, of at most 38 digits each, are compared in 76,
 * where the rescaled side cannot leave. One of more than 38 digits beside other places is left to the server (§17).
 */
function decimalCompared(op: Comparison, left: Typed, right: Typed): Frag | undefined {
  const symbol = { EQ: "=", NEQ: "!=", LT: "<", LTE: "<=", GT: ">", GTE: ">=" } as const;
  if (left.rt.kind === "decimal" && right.rt.kind === "decimal") {
    const through = left.rt.scale !== right.rt.scale && magnitude(left.rt) <= 127 && magnitude(right.rt) <= 127;
    return through ? ["(", decimal(left, 256), ` ${symbol[op]} `, decimal(right, 256), ")"] : undefined;
  }
  const turned = left.rt.kind !== "decimal";
  const [d, i] = turned ? [right, left] : [left, right];
  if (d.rt.kind !== "decimal" || i.rt.kind !== "int") return undefined;
  const as = turned ? ({ EQ: "EQ", NEQ: "NEQ", LT: "GT", LTE: "GTE", GT: "LT", GTE: "LTE" } as const)[op] : op;
  const part = (which: "floor" | "ceil", x: Frag): Frag => [`toInt256(${which}(`, decimal({ sql: x, rt: d.rt }, 256), "))"];
  if (as === "EQ" || as === "NEQ") {
    const [test, join] = as === "EQ" ? [" = ", " AND "] : [" != ", " OR "];
    return let2((x, y) => ["((", part("floor", x), test, y, ")", join, "(", part("ceil", x), test, y, "))"], d.sql, i.sql);
  }
  return ["(", part(as === "LT" || as === "GTE" ? "floor" : "ceil", d.sql), ` ${symbol[as]} `, i.sql, ")"];
}

/**
 * An integer as the Float64 a weighted average takes it as; anything else as it is (decision 0041). A decimal weight beside a
 * value that is none is a Float64 too: the function refuses the pair, and the average computes in Float64 (S11).
 */
function float(sql: Frag, rt: RType): Frag {
  return rt.kind === "int" || rt.kind === "decimal" ? ["toFloat64(", sql, ")"] : sql;
}

/**
 * An integer in 256 bits, for a weighted average under distinct: the pairs are told apart as integers, and the function takes
 * each as a Float64 then, as it takes every integer of more than 64 bits (E19). Anything else as it is.
 */
function wide(sql: Frag, rt: RType): Frag {
  return rt.kind === "int" ? [`to${rt.signed === false ? "U" : ""}Int256(`, sql, ")"] : sql;
}

/** The presence flag of an optional parameter: named by it, a `UInt8` the caller sends as 0 or 1 (spec §10). */
const flagOf = (name: string): string => slot(`${RESERVED}set_${name}`, "UInt8");

/**
 * A guard on the flags alone, from the criteria `#goes` lists. "Every one has gone" is `flag = 0` for each,
 * joined by `AND`; "some one is left" is its negation written out, `flag = 1` for each, joined by `OR`. A
 * criterion behind two flags has gone when either is 0, and is left when both are 1.
 */
function guard(criteria: readonly (readonly string[])[], is: 0 | 1, joined: " AND " | " OR "): string {
  const within = joined === " AND " ? " OR " : " AND ";
  const terms = criteria.map((flags) => (flags.length === 1 ? `${flags[0]} = ${is}` : `(${flags.map((flag) => `${flag} = ${is}`).join(within)})`));
  return terms.length === 1 ? terms[0]! : `(${terms.join(joined)})`;
}

/** Pass 1 lets nothing through that has no lowering here, so this is a defect of the compiler and never of a plan (spec §10). */
const defect = (what: string): never => fail("E-INTERNAL", `Pass 1 let ${what} through to the printer.`);

const formatTupleMember = (name: string): string =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : `\`${name.replace(/`/g, "``")}\``;

/** True when `rt` is `opaque` or `json`, or recursively contains one inside `Array`/`Map`/`Tuple` (H-01, §9.3). */
export function needsWireCast(rt: RType): boolean {
  if (rt.kind === "opaque" || rt.kind === "json") return true;
  if (rt.kind === "array") return rt.item !== undefined && needsWireCast(rt.item);
  if (rt.kind === "map") {
    return (rt.key !== undefined && needsWireCast(rt.key)) || (rt.item !== undefined && needsWireCast(rt.item));
  }
  if (rt.kind === "tuple") return rt.elements !== undefined && rt.elements.some(needsWireCast);
  return false;
}

/** Expected ClickHouse type text after Stage 5 `wireSql` projection (replaces `json`/`opaque` leaves with `String`). */
export function wireTypeText(rt: RType): string | undefined {
  if (rt.kind === "opaque" || rt.kind === "json") return rt.nullable ? "Nullable(String)" : "String";
  if (rt.kind === "array") {
    if (!rt.item) return undefined;
    const inner = wireTypeText(rt.item);
    return inner ? `Array(${inner})` : undefined;
  }
  if (rt.kind === "map") {
    if (!rt.key || !rt.item) return undefined;
    const k = wireTypeText(rt.key);
    const v = wireTypeText(rt.item);
    return k && v ? `Map(${k}, ${v})` : undefined;
  }
  if (rt.kind === "tuple") {
    if (!rt.elements?.length) return undefined;
    const parts: string[] = [];
    for (let i = 0; i < rt.elements.length; i++) {
      const et = wireTypeText(rt.elements[i]!);
      if (!et) return undefined;
      const nm = rt.elementNames?.[i];
      parts.push(nm !== undefined ? `${formatTupleMember(nm)} ${et}` : et);
    }
    const body = `Tuple(${parts.join(", ")})`;
    return rt.nullable ? `Nullable(${body})` : body;
  }
  if (!rt.text) return undefined;
  return rt.nullable ? `Nullable(${rt.text})` : rt.text;
}

function wireProjectExpr(expr: string, rt: RType, depth = 0): string {
  if (!needsWireCast(rt)) return expr;
  if (rt.kind === "opaque" || rt.kind === "json") return `toString(${expr})`;
  if (rt.kind === "array" && rt.item) {
    const v = `${RESERVED}x${depth}`;
    return `arrayMap(${v} -> ${wireProjectExpr(v, rt.item, depth + 1)}, ${expr})`;
  }
  if (rt.kind === "map" && rt.key && rt.item) {
    const k = `${RESERVED}k${depth}`;
    const v = `${RESERVED}v${depth}`;
    const kExpr = needsWireCast(rt.key) ? wireProjectExpr(k, rt.key, depth + 1) : k;
    const vExpr = needsWireCast(rt.item) ? wireProjectExpr(v, rt.item, depth + 1) : v;
    return `mapApply((${k}, ${v}) -> (${kExpr}, ${vExpr}), ${expr})`;
  }
  if (rt.kind === "tuple" && rt.elements?.length) {
    const base = rt.nullable ? `assumeNotNull(${expr})` : expr;
    const elems = rt.elements.map((el, i) => {
      const elemExpr = `tupleElement(${base}, ${i + 1})`;
      return needsWireCast(el) ? wireProjectExpr(elemExpr, el, depth + 1) : elemExpr;
    });
    let built = `tuple(${elems.join(", ")})`;
    if (rt.elementNames?.some((n) => n !== undefined)) {
      const castType = wireTypeText({ ...rt, nullable: false });
      if (castType) {
        const escaped = castType.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
        built = `CAST(${built}, '${escaped}')`;
      }
    }
    return rt.nullable ? `if(isNull(${expr}), NULL, ${built})` : built;
  }
  return expr;
}

/** Internal capture populated by `print()` when caching compiled plan templates (Wave C2, #711). */
export interface PrintCapture {
  printerParams: readonly BoundParam[];
  relativeResolved: readonly BoundParam[];
}

const freezeVal = (v: unknown): unknown => (Array.isArray(v) ? Object.freeze(v.map(freezeVal)) : v);
export const freezeParam = (p: BoundParam): BoundParam =>
  Object.isFrozen(p) && (!Array.isArray(p.value) || Object.isFrozen(p.value))
    ? p
    : Object.freeze({ ...p, value: freezeVal(p.value) as Canonical });

/**
 * Passes 3 to 5, as far as they go: the SQL of a plan that pass 1 has bound. Nothing here refuses a plan. Where pass 2 rewrote
 * it, `written` is the plan as written, as pass 1 bound it: its hash and its ledger are the query's, and the source map speaks of it.
 */
export function print(
  bound: Bound,
  quantize?: FixedDuration,
  written?: { readonly bound: Bound; readonly origin: ReadonlyMap<object, Origin> },
  now?: bigint,
  codec: Codec = "row_binary",
  checks: readonly CompiledCheck[] = [],
  live?: ReadonlyMap<PlanNode, ReadonlySet<string>>,
  pushBounds = true,
  capture?: PrintCapture,
): Compiled {
  const printer = new Printer(bound, written?.bound.root, written?.origin, live, pushBounds);
  const { sql, spans } = render(printer.build(bound.root));
  const root = written?.bound.root ?? bound.root;
  // Stage 5 transport projection (§9.3, H-01): cast opaque and native JSON output columns (including inside Array/Map/Tuple) to text;
  // identical to `sql` when no output column needs projection.
  const hasWireCast = bound.cols.some((c) => needsWireCast(c.rt));
  const wireSql = hasWireCast
    ? `SELECT ${bound.cols.map((c) => {
        const ref = `${RESERVED}w.${quote(c.name)}`;
        return `${wireProjectExpr(ref, c.rt)} AS ${quote(c.name)}`;
      }).join(", ")} FROM (${sql}) AS ${RESERVED}w`
    : sql;
  let map: readonly SourceMapEntry[] | undefined;
  // Ordered by name, so that the bytes depend on the plan and not on the order the printer met its parts in (L15).
  const relative = [...printer.relative.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  const asOf = now === undefined ? undefined : snapped(now, quantize);
  const frozenPrinterParams = capture ? Object.freeze(printer.params.map(freezeParam)) : undefined;
  const frozenRelativeResolved = capture
    ? Object.freeze((asOf === undefined ? [] : relative.map((one) => resolved(one, asOf))).map(freezeParam))
    : undefined;
  if (capture) {
    capture.printerParams = frozenPrinterParams!;
    capture.relativeResolved = frozenRelativeResolved!;
  }
  const sourceSettings = collectSourceSettings(root);
  const externalTables = collectExternalTables(root);
  const hashInput = quantize || sourceSettings.length || externalTables.length
    ? {
        irVersion: IR_VERSION,
        root,
        ...(quantize ? { quantize } : {}),
        ...(sourceSettings.length ? { settings: sourceSettings } : {}),
        ...(externalTables.length ? { externalTables: externalTables.map((e) => [e.name, e.hash]) } : {}),
      }
    : { irVersion: IR_VERSION, root };
  const baseBoundParams = (written?.bound ?? bound).params;
  const out: Compiled = {
    // The hash of the plan as `toIR()` finishes it: a cached frame's grid (spec §11.3) and hoisted source settings (decision 0180) are in it.
    planHash: planHash(hashInput),
    irVersion: IR_VERSION,
    compilerVersion: COMPILER_VERSION,
    sql,
    wireSql,
    codec,
    // The parameters a user named, in the order of the plan as written: pass 2 changes no more than where they stand (`confirm`).
    params: Object.freeze(
      capture
        ? [...frozenPrinterParams!, ...baseBoundParams.map(freezeParam), ...frozenRelativeResolved!]
        : [...printer.params, ...baseBoundParams, ...(asOf === undefined ? [] : relative.map((one) => resolved(one, asOf)))].map(freezeParam),
    ),
    unbound: Object.freeze((written?.bound ?? bound).unbound.map((u) => (Object.isFrozen(u) ? u : Object.freeze(u)))),
    settings: sourceSettings,
    opaque: opaqueIn(root),
    // Made when first read: its paths are as long as the plan is deep (`sourceMap`).
    get map(): readonly SourceMapEntry[] {
      return (map ??= sourceMap(spans));
    },
    ...(asOf === undefined ? {} : { asOf: instantText(asOf) }),
    relative: Object.freeze(asOf === undefined ? relative : []),
    checks: Object.freeze(checks),
    ledger: ledgerOf((written?.bound ?? bound).proof),
    ...(externalTables.length ? { externalTables } : {}),
  };
  attachCompiledDisplay(out);
  return Object.freeze(out);
}

/** Now on the plan's grid: the last instant of the grid at or before it, the grid counted from the epoch (§11.3). */
function snapped(now: bigint, quantize: FixedDuration | undefined): bigint {
  if (!quantize) return now;
  const step = BigInt(quantize.ns);
  const over = ((now % step) + step) % step;
  return now - over;
}

/** A relative time bound: now minus how far back it is, in nanoseconds, held to the range of its type as a literal is (S15). */
function resolved(one: RelativeParam, now: bigint): BoundParam {
  const ticks = now - BigInt(one.back.ns);
  if (ticks < -(1n << 63n)) fail("E-TYPE", `${instantText(now)} minus ${one.back.ns} ns is before the range of ${one.type}, which begins in 1677.`, { suggestion: "Give a shorter length, or compare with a literal." });
  return Object.freeze({ name: one.name, type: one.type, value: ticks.toString() });
}

/** Nanoseconds since the epoch as an instant in UTC with its zone designator, the fraction only where it has one: what `now` reads back as. */
export function instantText(ns: bigint): string {
  const unit = 1_000_000_000n;
  let seconds = ns / unit;
  let fraction = ns % unit;
  if (fraction < 0n) { fraction += unit; seconds -= 1n; }
  const days = (seconds - (((seconds % 86_400n) + 86_400n) % 86_400n)) / 86_400n;
  const rest = seconds - days * 86_400n;
  // The civil date of a day number, in integers (Howard Hinnant's days-to-civil), so no clock and no Date is asked (L10).
  const z = days + 719_468n;
  const era = (z >= 0n ? z : z - 146_096n) / 146_097n;
  const doe = z - era * 146_097n;
  const yoe = (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  const year = yoe + era * 400n + (month <= 2n ? 1n : 0n);
  const two = (n: bigint): string => n.toString().padStart(2, "0");
  const digits = fraction ? `.${fraction.toString().padStart(9, "0").replace(/0+$/, "")}` : "";
  const sign = year < 0n ? "-" : "";
  return `${sign}${(year < 0n ? -year : year).toString().padStart(4, "0")}-${two(month)}-${two(day)}T${two(rest / 3600n)}:${two((rest / 60n) % 60n)}:${two(rest % 60n)}${digits}Z`;
}

/**
 * Where the plan holds a node only the server can type (§6.2): each call of `fn.*` and `aggFn.*`, and each sql fragment, by its path
 * from the root, in the convention of the source map. A loop, with a path made only for what it finds (L13).
 */
function opaqueIn(root: PlanNode): readonly (readonly (string | number)[])[] {
  const found: (readonly (string | number)[])[] = [];
  const todo: [unknown, Place][] = [[root, { up: null, key: "root" }]];
  while (todo.length) {
    const [value, place] = todo.pop()!;
    if (value === null || typeof value !== "object") continue;
    if (/^(call|aggCall|raw|rawQuery)$/.test((value as { kind?: string }).kind ?? "")) {
      const path: (string | number)[] = [];
      for (let at: Place | null = place; at; at = at.up) path.push(at.key);
      found.push(Object.freeze(path.reverse()));
    }
    const entries = Array.isArray(value) ? value.map((part, i) => [i, part] as const) : Object.entries(value);
    for (let i = entries.length; i-- > 0; ) todo.push([entries[i]![1], { up: place, key: entries[i]![0] }]);
  }
  return Object.freeze(found);
}

/** The sides of a join an expression reads (spec §5.1). A loop, so depth costs no stack (L13). */
export function sidesOf(root: Node): ReadonlySet<string> {
  const found = new Set<string>();
  const todo: unknown[] = [root];
  while (todo.length) {
    const value = todo.pop();
    if (value === null || typeof value !== "object") continue;
    const side = (value as { kind?: string; side?: string }).kind === "col" ? (value as { side?: string }).side : undefined;
    if (side) found.add(side);
    for (const part of Object.values(value)) todo.push(part);
  }
  return found;
}

/** Whether `rt` is a float or holds a float (which needs `materialize()` in `UNION ALL` to preserve `-0` vs `0`, #181). */
function hasFloat(rt: RType): boolean {
  if (rt.kind === "float") return true;
  if (rt.kind === "array") return rt.item !== undefined && hasFloat(rt.item);
  if (rt.kind === "map") return (rt.key !== undefined && hasFloat(rt.key)) || (rt.item !== undefined && hasFloat(rt.item));
  if (rt.kind === "tuple") return rt.elements !== undefined && rt.elements.some(hasFloat);
  if (rt.kind === "opaque") return /\bFloat(?:32|64)\b/.test(rt.text);
  return false;
}

/** Whether a positive boolean `AND`/`OR` tree contains an `inSubquery` leaf eligible for 2VL filter lowering (ADR 0235). */
function hasInSubquery(node: Node): boolean {
  if (node.kind === "inSubquery") return true;
  if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) return hasInSubquery(node.lhs) || hasInSubquery(node.rhs);
  return false;
}

/** Whether `rt` is a non-nullable Tuple containing a non-nullable Enum (CH 26.8 `WITH FILL` emits Code 691 on default value `0`, ADR 0235). */
function hasNonNullEnumInTuple(rt: RType): boolean {
  return rt.kind === "tuple" && !rt.nullable && (rt.elements?.some((el) => (el.kind === "enum" && !el.nullable) || hasNonNullEnumInTuple(el)) ?? false);
}

/** The length of a chain: down its sources, down the left side of a join, and down the first input of a union. A loop (L13). */
function lengthOf(root: PlanNode): number {
  let length = 0;
  for (
    let node: PlanNode | undefined = root;
    node;
    node = "source" in node ? node.source : node.kind === "join" || node.kind === "asofJoin" ? node.left : node.kind === "union" ? node.inputs[0]! : undefined
  ) length++;
  return length;
}

