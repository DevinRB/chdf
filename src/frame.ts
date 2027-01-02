// Frames: immutable plans with a schema. A frame is not thenable (L1), its
// column namespace is a frozen null-prototype object of own data properties
// (L2), and nothing here touches the network, the clock or storage (L10).
//
// Every verb here is a builder: it checks what it was handed against the schema,
// makes its plan node and works out the schema of the result. Pass 1 of the
// compiler (bind.ts) gives a plan to these same verbs again, so what is checked
// here is what a plan from anywhere is held to. Whether `sql()` can lower a node
// yet is the compiler's business, which refuses by name what it cannot.
//
// Nothing here reads the keys of `c` in order: `cols` is the order of the
// columns, and `Object.keys(c)` is not when a column is named like an integer
// (experiments/E1).

import type { Advisory, AdvisoryList, CausalCertificate, Codec, ExecOptions, FixedDuration, FrameInfo, FrameRoles, Law, Ledger, NodePath, Roles, SourceMapEntry, Table as ResultTable, TableRoles } from "../spec/contracts.ts";
import { bind, compile, compileTemplate, instantiateTemplate, isDefaultCompiler, optionalPresenceKey, type CompiledPlanTemplate, type ParamSchema } from "./bind.ts";
import { checkCausalPlan, scanInfoFrom } from "./causal.ts";
import { catalogDictionaries, exprDictionaries, illFormed, scopeDictionaries, type ResolvedDictionary } from "./classify.ts";
import { civilDate, formatDecimal, instantISO, isDateValue, isDecimalValue, isInstantValue } from "./dtype.ts";
import { ChdfError, attachErrorLocation, fail, nearest, notYet } from "./errors.ts";
import { isColSelector, resolveColSelector } from "./cols.ts";
import { Ex, ASOF_JOINS, CARDINALITIES, DIRECTIONS, FILLS, FLAGS, GRANULARITIES, INSTANT, JOINS, LABELS, NOW, Placeholder, RANKED, SCALAR_LIT, ago, bucketRt, buildAfterPredicate, choice, relativeDate, closed, count, isEx, lit, literal, list, natural, nodeType, preserveOmittedOn, resolveDeferred, row, serverCall, sortKey, stringTest, withOrder, type FormulaScope, type Node } from "./expr.ts";
import { JOINED, within } from "./formula.ts";
import { DENO_INSPECT, FRAME_META, INSPECT, JUPYTER_DISPLAY, attachCompiledDisplay, attachInspectHooks, formatAdvisories, formatFrameSummary, jupyterBundle } from "./format.ts";
import { catalogSources, described, frameInfo } from "./info.ts";
import { known, loadPlan, readRoles } from "./load.ts";
import { IR_VERSION, canonicalText, type Bucket, type Named, type Plan, type PlanNode, type SortKey } from "./plan.ts";
import { NONE, finalized, incoherent, named, report, roleDropNote, scanned, step, type Facts } from "./roles.ts";
import { NO_PROOF, boundValFromLaw, compareBoundVals, ledgerOf, meets, parseExpectArgs, prove, refusedNode, registerNodeCols, type Proof } from "./evidence.ts";
import { FRAME_BRAND, isFrame as isFrameBrand, localSubquery, registerFrameData, registerFramePinned, subqueryFrame } from "./semantics.ts";
import { ROOT_PLACE, placePath, quote, rawQuerySourceKey, sourceKey, stepPlace, userName, type Col, type Compiled, type Place } from "./sql.ts";
import { atMost, given, isPlainObject, strict, takes } from "./takes.ts";
import { ANY, castOneSide, comparable, fullKeyType, irTypeText, isNumeric, laterClockType, nullable, outerRt, resolveUnionSchema, t, tzName, unionColType, type RType, type TypeSpecImpl } from "./types.ts";
import { canonical, duration, fixedDuration, parseSample } from "./value.ts";
import { joinLocalImpl } from "./external.ts";

/** Cross-realm Frame brand guard using `Symbol.for("chdf.frame")` alongside `instanceof Fr`. */
export const isFrame = (value: unknown): value is Fr => value instanceof Fr || isFrameBrand(value);

const SQL_CACHE_LIMIT = 8;
const TEMPLATE_NODE_LIMIT = 8;
const TEMPLATE_CACHE_LIMIT = 32;
interface NodeTemplateBucket {
  readonly sources: ReadonlyMap<string, readonly Col[]>;
  readonly dicts: readonly ResolvedDictionary[] | undefined;
  readonly schema: ParamSchema;
  readonly templates: Map<string, CompiledPlanTemplate>;
}
const sqlCache = /* @__PURE__ */ new WeakMap<Fr, Map<string, Compiled>>();
const templateCache = /* @__PURE__ */ new WeakMap<PlanNode, NodeTemplateBucket[]>();
const SETTING_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_SETTING_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_SETTINGS = /* @__PURE__ */ new Set([
  "query", "query_id", "database", "user", "password", "readonly",
  "framing_output_format", "output_format_arrow_compression_method",
  "output_format_arrow_low_cardinality_as_dictionary",
  "http_wait_end_of_query", "wait_end_of_query",
]);

type Namespace = Readonly<Record<string, Ex>>;
type Builder<T> = (...rows: readonly Namespace[]) => T;

function dictsOfSources(sources: ReadonlyMap<string, readonly Col[]>, ...extras: (readonly ResolvedDictionary[] | undefined)[]): readonly ResolvedDictionary[] | undefined {
  let first: readonly ResolvedDictionary[] | undefined;
  let merged: Map<string, ResolvedDictionary> | undefined;
  const add = (list: readonly ResolvedDictionary[] | undefined): void => {
    if (!list?.length) return;
    if (!first) { first = list; return; }
    if (list === first) return;
    if (!merged) { merged = new Map(); for (const d of first) merged.set(d.fullName, d); }
    for (const d of list) merged.set(d.fullName, d);
  };
  for (const cols of sources.values()) add(catalogDictionaries.get(cols));
  for (const extra of extras) add(extra);
  return merged ? Object.freeze([...merged.values()]) : first;
}

/** `side` is for the two rows a join's callback is handed: a reference taken from one carries its side (spec §5.1). */
function namespace(cols: readonly Col[], reuse?: Namespace, side?: "left" | "right", dicts?: readonly ResolvedDictionary[]): Namespace {
  const c = Object.create(null) as Record<string, Ex>;
  // Counted, not `for … of`: the iterator costs one 40-byte object a column on V8 (experiments/E1).
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    // The namespace is the set of names, so it is also where a name that occurs twice is seen.
    if (col.name in c) fail("E-DUPCOL", `Duplicate output column name ${JSON.stringify(col.name)}.`);
    const before = reuse?.[col.name];
    // A column a verb did not change keeps its expression: a reference carries no lineage (spec §5.1).
    let ex: Ex;
    if (before && before.rt === col.rt && before.node.kind === "col") {
      ex = before;
    } else {
      ex = new Ex(Object.freeze(side ? { kind: "col", name: col.name, side } : { kind: "col", name: col.name }), "row", col.rt);
      if (dicts) exprDictionaries.set(ex, dicts);
    }
    c[col.name] = ex;
  }
  const frozen = Object.freeze(c);
  if (dicts) scopeDictionaries.set(frozen, dicts);
  return frozen;
}

/**
 * The entries of a record a user wrote. In an object literal a key written `__proto__` sets the
 * prototype and adds no key, so the column it was meant to name would vanish without a word.
 * Where the value is an object that can be seen, and is refused; write `["__proto__"]`.
 */
function entries(record: unknown, what: string): [string, unknown][] {
  if (LISTED.has(record as object)) return record as [string, unknown][];
  if (record === null || typeof record !== "object") return fail("E-TYPE", `${what} expects a record object.`);
  const proto: unknown = Object.getPrototypeOf(record);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) {
    fail("E-NAME", `${what} requires a plain object without a custom prototype (an unquoted __proto__ key sets the prototype instead of defining a column).`, { suggestion: 'Use a computed property key: { ["__proto__"]: ... }.' });
  }
  return Object.entries(record);
}

const LISTED = /* @__PURE__ */ new WeakSet<object>();
/**
 * A record as the list of its entries, for pass 1: a plan holds its names in an order of its own, which may
 * hold one twice, and a record can say neither.
 */
export const listed = <T extends object>(pairs: T): T => (LISTED.add(pairs), pairs);

function nameMatcher(pattern: unknown, what: string): (name: string) => boolean {
  if (pattern instanceof RegExp) {
    // Strip global/sticky flags so repeated .test() across columns is stateless.
    const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
    return (name) => re.test(name);
  }
  if (typeof pattern === "function") return (name) => Boolean((pattern as (n: string) => unknown)(name));
  return fail("E-TYPE", `${what} expects a RegExp or predicate function (name) => boolean.`);
}

/** Resolve matched column names for `dropMatching(pattern)`. */
export function resolveDropMatching(names: readonly string[], pattern: unknown): string[] {
  const pred = nameMatcher(pattern, "dropMatching()");
  return names.filter((n) => pred(n));
}

/** Resolve matched column names for `selectMatching(pattern)`, failing with `E-TYPE` if zero match. */
export function resolveSelectMatching(names: readonly string[], pattern: unknown): string[] {
  const pred = nameMatcher(pattern, "selectMatching()");
  const matched = names.filter((n) => pred(n));
  if (matched.length === 0) {
    fail("E-TYPE", "selectMatching() matched no columns.", {
      suggestion: "Adjust the regex or predicate so at least one column is selected.",
    });
  }
  return matched;
}

/** Recursively restrict every leaf aggregate reduction inside `expr` with `.where(pred)` (used by `pivot()`, decision 0188). */
export function restrictAgg(expr: Ex, pred: Ex): Ex {
  if (!(expr instanceof Ex) || expr.grain !== "agg") {
    fail("E-COMBO", "pivot() agg must be an aggregate reduction.");
  }
  const predNode = closed(row(pred, "pivot() predicate").node, "pivot() predicate");
  const walk = (node: Node): Node => {
    switch (node.kind) {
      case "agg": {
        if (RANKED.test(node.kernel)) {
          fail("E-COMBO", `${node.kernel}() is a ranking function and cannot be used inside pivot().`);
        }
        const where: Node = node.where
          ? Object.freeze({ kind: "bin" as const, op: "AND" as const, lhs: node.where, rhs: predNode })
          : predNode;
        const nextNode: Node = Object.freeze({ ...node, where });
        preserveOmittedOn(node, nextNode);
        return nextNode;
      }
      case "aggCall":
        return fail("E-COMBO", `pivot() does not support raw aggFn.${node.fn}() reductions; use core reductions instead.`);
      case "unary":
        return Object.freeze({ ...node, arg: walk(node.arg) });
      case "bin":
        return Object.freeze({ ...node, lhs: walk(node.lhs), rhs: walk(node.rhs) });
      case "decimalDiv":
        return Object.freeze({ ...node, num: walk(node.num), den: walk(node.den) });
      case "in":
        return Object.freeze({ ...node, arg: walk(node.arg), values: Object.freeze(node.values.map(walk)) });
      case "inSubquery":
        return Object.freeze({ ...node, arg: walk(node.arg) });
      case "case":
        return Object.freeze({
          ...node,
          branches: Object.freeze(node.branches.map(([w, th]) => Object.freeze([walk(w), walk(th)] as const))),
          ...(node.otherwise ? { otherwise: walk(node.otherwise) } : {}),
        });
      case "cast":
      case "as": {
        const out = Object.freeze({ ...node, arg: walk(node.arg) });
        const rt = nodeType.get(node);
        if (rt) nodeType.set(out, rt);
        return out;
      }
      case "builtin":
      case "geo":
        return Object.freeze({ ...node, args: Object.freeze(node.args.map(walk)) });
      case "dictGet":
        return Object.freeze({
          ...node,
          keys: Object.freeze(node.keys.map(walk)),
          ...(node.default !== undefined ? { default: walk(node.default) } : {}),
        });
      case "lambda":
        return Object.freeze({ ...node, body: walk(node.body) });
      case "call":
        return Object.freeze({ ...node, params: Object.freeze(node.params.map(walk)), args: Object.freeze(node.args.map(walk)) });
      case "at":
        return Object.freeze({ ...node, base: walk(node.base), key: walk(node.key) });
      case "raw":
        return fail("E-COMBO", "pivot() does not support raw sql fragments in agg.");
      default:
        return node;
    }
  };
  return new Ex(walk(expr.node), "agg", expr.rt, false);
}

const rtSpec = (rt: RType, asNullable: boolean): TypeSpecImpl =>
  Object.freeze({ text: asNullable ? `Nullable(${rt.text})` : rt.text, rt: nullable(rt, asNullable) });

function hasWindowNode(node: Node): boolean {
  const todo: unknown[] = [node];
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object") continue;
    const k = (cur as { kind?: unknown }).kind;
    if (k === "window" || k === "shift") return true;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) todo.push(cur[i]);
    } else {
      for (const v of Object.values(cur)) todo.push(v);
    }
  }
  return false;
}

const isGroupByOptions = (v: unknown): boolean => {
  if (v === null || typeof v !== "object" || Array.isArray(v) || isEx(v) || v instanceof Placeholder) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return false;
  const vals = Object.values(v);
  return vals.length === 0 || vals.every((x) => !isEx(x) && typeof x !== "function");
};

interface GroupOrigin {
  readonly preAgg: Fr;
  readonly detail?: Fr;
  readonly keyNames: readonly string[];
  readonly keyExprs: readonly Ex[];
  readonly measures: readonly (readonly [string, Ex])[];
  readonly dropNullKeys: boolean;
  readonly sortKeys?: readonly SortKey[];
}

/** Resolve changed `[from, to]` pairs for `renameWith(fn | pattern, replacement | options)`. */
export function resolveRenameWith(names: readonly string[], fnOrPattern: unknown, replacement?: unknown): [string, string][] {
  let transform: (name: string) => string;
  if (typeof fnOrPattern === "function") {
    if (replacement !== undefined) fail("E-TYPE", "renameWith(fn) takes a single callback function.");
    transform = (name) => {
      const next = (fnOrPattern as (n: string) => unknown)(name);
      if (typeof next !== "string") fail("E-TYPE", `renameWith() callback must return a string for column ${JSON.stringify(name)}.`);
      return next;
    };
  } else if (fnOrPattern instanceof RegExp) {
    if (typeof replacement !== "string") fail("E-TYPE", "renameWith(pattern, replacement) requires a string replacement.");
    const re = new RegExp(fnOrPattern.source, fnOrPattern.flags);
    transform = (name) => {
      re.lastIndex = 0;
      return name.replace(re, replacement);
    };
  } else if (fnOrPattern !== null && typeof fnOrPattern === "object" && !Array.isArray(fnOrPattern)) {
    if (replacement !== undefined) fail("E-TYPE", "renameWith(options) takes a single options object.");
    const opts = given(fnOrPattern, "renameWith", "prefix", "suffix", "match") as { prefix?: unknown; suffix?: unknown; match?: unknown };
    const prefix = opts.prefix === undefined ? "" : typeof opts.prefix === "string" ? opts.prefix : fail("E-TYPE", "renameWith() prefix must be a string.");
    const suffix = opts.suffix === undefined ? "" : typeof opts.suffix === "string" ? opts.suffix : fail("E-TYPE", "renameWith() suffix must be a string.");
    const pred = opts.match === undefined ? undefined : nameMatcher(opts.match, "renameWith() match");
    transform = (name) => (!pred || pred(name) ? `${prefix}${name}${suffix}` : name);
  } else {
    fail("E-TYPE", "renameWith() expects a callback (name) => string, (pattern, replacement), or { prefix?, suffix?, match? }.");
  }
  const pairs: [string, string][] = [];
  for (const name of names) {
    const next = userName(transform(name), "renameWith");
    if (next !== name) pairs.push([name, next]);
  }
  return pairs;
}

/** Criteria, as a callback returns them or as they are passed: each a boolean row expression. */
function criteria(made: unknown, into: Node[], scope?: FormulaScope): void {
  for (const one of Array.isArray(made) ? made : [made]) {
    const ex = row(resolveDeferred(one, scope), "A predicate");
    if (ex.rt.kind !== "bool" && ex.rt.kind !== "any") fail("E-TYPE", `Predicate must be a boolean expression, not ${ex.rt.text || ex.rt.kind}.`);
    into.push(closed(ex.node, "A predicate"));
  }
}

/**
 * Re-run a failed pure callback once with temporary internal spy wrappers to see whether the `TypeError` came from
 * reading a missing column on one of the row namespaces (issue #55, decision 0110). `frame.c` itself stays frozen
 * plain data with no proxy or getter (L2), and the happy path pays zero overhead.
 */
function diagnoseMissingColumn(fn: Builder<unknown>, what: string, rows: readonly Namespace[], original: TypeError): void {
  let missed: { readonly prop: string; readonly columns: readonly string[] } | undefined;
  const spies = rows.map((row) => {
    const columns = Object.keys(row);
    return new Proxy(row, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !(prop in target)) {
          missed = { prop, columns };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  });
  try {
    within(rows, () => fn(...spies));
  } catch (second) {
    if (second instanceof TypeError && missed) {
      if (missed.columns.length === 0) {
        fail("E-NAME", `There is no column ${JSON.stringify(missed.prop)} in ${what}(): this frame has no known schema.`, {
          suggestion: `Use col(${JSON.stringify(missed.prop)}) or pass column types to tableRef().`,
          cause: original,
        });
      }
      const near = nearest(missed.prop, missed.columns);
      const avail =
        missed.columns.length <= 12
          ? missed.columns.join(", ")
          : `${missed.columns.slice(0, 12).join(", ")}, … (${missed.columns.length} columns)`;
      fail("E-NAME", `There is no column ${JSON.stringify(missed.prop)} in ${what}(). Available columns: ${avail}.`, {
        ...(near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {}),
        cause: original,
      });
    }
  }
}

/** A callback, with the names of its frame in scope for a formula written in it (spec §5.4). */
export function call(fn: unknown, what: string, ...rows: readonly Namespace[]): unknown {
  if (typeof fn !== "function") return fail("E-TYPE", `${what} expects a row callback function.`);
  try {
    return within(rows, () => (fn as Builder<unknown>)(...rows));
  } catch (error) {
    if (error instanceof TypeError) diagnoseMissingColumn(fn as Builder<unknown>, what, rows, error);
    throw error;
  }
}

function unique(names: readonly string[], what: string): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) fail("E-DUPCOL", `${what} specifies duplicate column ${JSON.stringify(name)}.`);
    seen.add(name);
  }
}

/** A step of this length or more is a calendar step, and needs a time zone (S15). */
const DAY = 86_400_000_000_000n;

/**
 * What `cached` set, beside the plan (spec §3.1, §11.3): the TTL, and the grid if one was given. A frame made from a
 * plan that carries a grid has that grid and no TTL.
 */
export interface Cache {
  readonly ttl?: FixedDuration;
  readonly quantize?: FixedDuration;
}

/**
 * The grid a finished plan carries (spec §11.3, decisions/0037): the `quantize` that was given, or else the smaller of
 * the TTL and the fixed step of the outermost `resample`, or else the TTL. The outermost is the one nearest the root,
 * and of two at one depth the first in the order the plan holds its inputs.
 */
function grid(root: PlanNode, cache: Cache | undefined): FixedDuration | undefined {
  if (!cache?.ttl || cache.quantize) return cache?.quantize;
  let level: PlanNode[] = [root];
  while (level.length) {
    const resampled = level.find((node) => node.kind === "aggregate" && node.bucket);
    if (resampled) {
      const step = (resampled as Extract<PlanNode, { kind: "aggregate" }>).bucket!.every;
      return step.kind === "fixed" && BigInt(step.ns) < BigInt(cache.ttl.ns) ? step : cache.ttl;
    }
    level = level.flatMap((node) => ("source" in node ? [node.source] : "left" in node ? [node.left, node.right] : "inputs" in node ? node.inputs : []));
  }
  return cache.ttl;
}
const STATUS = /* @__PURE__ */ t.Enum("valid", "invalid", "unmatched").rt;

/**
 * The roles a catalog gives a table, by the columns it made for that table: a scan of those columns starts from them
 * (spec §8). A table nothing declared roles for, and every `tableRef`, starts from none.
 */
export const DECLARED = /* @__PURE__ */ new WeakMap<readonly Col[], Facts>();
/** Declares them, and says why they do not fit the table if they do not: a column it does not have, or roles that do not hold together. */
export function declareRoles(cols: readonly Col[], names: ReadonlySet<string>, table: TableRoles, overlays: readonly Roles[] = []): string | undefined {
  for (const roles of [table.inferred, table.annotated, ...overlays]) {
    const missing = named(roles).find((name) => !names.has(name));
    if (missing !== undefined) return `role references missing column ${JSON.stringify(missing)}`;
  }
  const facts = scanned(table, overlays);
  DECLARED.set(cols, facts);
  return incoherent(facts.roles);
}
/** What a frame knows of its roles, for pass 1 and for a catalog, which make frames of plans. */
export let factsOf: (frame: Fr) => Facts;
/** Execution hook supplied by a Connection when a frame is attached (spec §4.1). */
export interface FrameExecutor {
  readonly collect: (frame: Fr, options?: ExecOptions & { readonly maxRows?: number }) => Promise<ResultTable>;
  readonly terminal?: (name: string, frame: Fr, args: readonly unknown[]) => unknown;
}

/** What a frame proves, and what it relied on: its uniqueness evidence, its laws, its ledger, and a refusal to raise where it compiles. */
export let proofOf: (frame: Fr) => Proof;
/** Look up leaf source columns (`scan`, `view`, `rawQuery`) from a frame's known schemas. */
export interface InsertTargetMeta {
  readonly database?: string;
  readonly table: string;
  readonly targetCols?: readonly Col[];
  readonly insertCols: readonly string[];
  readonly sourceFrame: Fr;
  readonly compileOptions: {
    readonly codec?: unknown;
    readonly now?: unknown;
    readonly rewrites?: boolean;
  };
}

const insertTargets = new WeakMap<object, InsertTargetMeta>();

/** @internal Target database/table recorded by `frame.insertInto(target)` for cache invalidation (ADR 0238). */
export function compiledInsertTarget(compiled: unknown): InsertTargetMeta | undefined {
  return compiled !== null && typeof compiled === "object" ? insertTargets.get(compiled) : undefined;
}

export let sourceColsOf: (frame: Fr) => (node: PlanNode) => readonly Col[] | undefined;
/** The frame `node` makes over `source`, with the columns given: for pass 1, which types the keys and the measures of an aggregation itself. */
export let after: (source: Fr, node: PlanNode, cols: readonly Col[], others?: readonly Fr[]) => Fr;
/** Attach an offline frame to a connection, keeping its bindings, cache, roles and proof (§4.1). */
export let attachFrame: (frame: Fr, exec: FrameExecutor, dicts?: readonly ResolvedDictionary[]) => Fr;
/** Read the attached executor of a frame, if any. */
export let execOf: (frame: Fr) => FrameExecutor | undefined;
/** Read the cache TTL/quantize specification attached to a frame, if any (§11.2, §11.3). */
export let cacheOf: (frame: Fr) => Cache | undefined;
/** Apply a row bound to every leaf source of a frame, under all criteria (decision 0030, §4.5). */
export let boundFrame: (frame: Fr, bound: number) => Fr;
/** Apply an internal discovery row cap to a windowed frame without triggering spurious `A-NONUNIQUE-ORDER` advice (decision 0225). */
export let boundLimitFrame: (frame: Fr, bound: number) => Fr;
/** Construct a frame over `node` carrying `like`'s sources, bindings, cache and executor (`build.frame`, §5.6, #237). */
export let frameFromNode: (node: unknown, like: Fr) => Fr;
/** Construct a frame over `node` combining sources, bindings, dictionaries, cache and executor across `frames` (used by `model` subquery replay). */
export let frameFromPlan: (node: unknown, frames: readonly Fr[]) => Fr;
/** Compute offline advisories for a frame with an optional top-level scan cap (used by capped preview terminals like `head()`). */
export let adviseCapped: (frame: Fr, capped: boolean) => AdvisoryList;
/** Read private `#sources`/`#bindings` and rebuild a Frame with a rewritten PlanNode + bindings (plugins, ADR 0250). */
export let pluginViewOf: (frame: Fr) => {
  readonly sources: ReadonlyMap<string, readonly Col[]>;
  readonly bindings: ReadonlyMap<string, unknown>;
  readonly rebuild: (plan: PlanNode, extraBindings: Readonly<Record<string, unknown>>) => Fr;
};

const INTERNAL_BOUND_LIMITS = /* @__PURE__ */ new WeakSet<PlanNode>();

/** True for synthetic discovery-cap `limit(discoveryRows)` nodes injected internally by `values()` / `describe()` (decision 0225). */
export const isInternalBoundLimit = (node: PlanNode): boolean => INTERNAL_BOUND_LIMITS.has(node);

function makeBoundLimit(source: PlanNode, bound: number): PlanNode {
  const lim: PlanNode = Object.freeze({ kind: "limit", source, n: bound, offset: 0 });
  INTERNAL_BOUND_LIMITS.add(lim);
  return lim;
}

function boundLeaves(node: PlanNode, bound: number): PlanNode {
  if (node.kind === "scan" || node.kind === "view" || node.kind === "inline" || node.kind === "rawQuery") {
    return makeBoundLimit(node, bound);
  }
  if (node.kind === "limit") {
    const s = node.source;
    if (s.kind === "scan" || s.kind === "view" || s.kind === "inline" || s.kind === "rawQuery") {
      return node.n <= bound && !node.offset
        ? node
        : Object.freeze({ ...node, source: makeBoundLimit(s, bound) });
    }
    return Object.freeze({ ...node, source: boundLeaves(s, bound) });
  }
  if (node.kind === "join" || node.kind === "asofJoin") {
    return Object.freeze({ ...node, left: boundLeaves(node.left, bound), right: boundLeaves(node.right, bound) });
  }
  if (node.kind === "union") {
    return Object.freeze({ ...node, inputs: Object.freeze(node.inputs.map((inp) => boundLeaves(inp, bound))) });
  }
  return Object.freeze({ ...node, source: boundLeaves(node.source, bound) });
}

/** Find the NodePath from `root` to `target` (used to attach `path` when `ledger()` throws a deferred refusal). */
function pathOfNode(root: PlanNode, target: PlanNode | undefined): NodePath {
  if (!target || target === root) return ["root"];
  const todo: (readonly [PlanNode, Place])[] = [[root, ROOT_PLACE]];
  const seen = new WeakSet<PlanNode>();
  while (todo.length) {
    const [cur, place] = todo.pop()!;
    if (cur === target) return placePath(place);
    if (seen.has(cur)) continue;
    seen.add(cur);
    if ("source" in cur) todo.push([cur.source, stepPlace(place, "source")]);
    else if (cur.kind === "join" || cur.kind === "asofJoin") {
      todo.push([cur.right, stepPlace(place, "right")], [cur.left, stepPlace(place, "left")]);
    } else if (cur.kind === "union") {
      const inputsPlace = stepPlace(place, "inputs");
      for (let i = cur.inputs.length - 1; i >= 0; i--) todo.push([cur.inputs[i]!, stepPlace(inputsPlace, i)]);
    }
  }
  return ["root"];
}

let binderActive = 0;
export function runWithBinderLocation<T>(fn: () => T): T {
  binderActive++;
  try {
    return fn();
  } finally {
    binderActive--;
  }
}

export class Fr {
  readonly node: PlanNode;
  readonly cols: readonly Col[];
  readonly c: Namespace;
  readonly #sources: ReadonlyMap<string, readonly Col[]>;
  readonly #bindings: ReadonlyMap<string, unknown>;
  readonly #cache: Cache | undefined;
  readonly #facts: Facts;
  readonly #proof: Proof;
  readonly #exec: FrameExecutor | undefined;
  readonly #dicts: readonly ResolvedDictionary[] | undefined;
  readonly #groupOrigin: GroupOrigin | undefined;

  static {
    Object.defineProperty(Fr.prototype, FRAME_BRAND, { value: true });
    Object.defineProperty(Fr.prototype, FRAME_META, {
      value(this: Fr) {
        return { totalOrder: this.#proof.totalOrder, attached: this.#exec !== undefined };
      },
    });
    factsOf = (frame) => frame.#facts;
    proofOf = (frame) => frame.#proof;
    sourceColsOf = (frame) => (node) => {
      if (node.kind === "scan") return frame.#sources.get(sourceKey(node.database, node.table));
      if (node.kind === "view") return frame.#sources.get(sourceKey(node.database, node.name));
      if (node.kind === "rawQuery") return frame.#sources.get(rawQuerySourceKey(node.parts));
      return undefined;
    };
    after = (source, node, cols, others) => source.#make(node, cols, others);
    attachFrame = (frame, exec, dicts) => {
      const mergedDicts = dicts?.length ? dictsOfSources(frame.#sources, frame.#dicts, dicts) : frame.#dicts;
      const nextC = mergedDicts === scopeDictionaries.get(frame.c) ? frame.c : namespace(frame.cols, frame.c, undefined, mergedDicts);
      const origin = frame.#groupOrigin
        ? Object.freeze({
            ...frame.#groupOrigin,
            preAgg: attachFrame(frame.#groupOrigin.preAgg, exec, dicts),
            ...(frame.#groupOrigin.detail ? { detail: attachFrame(frame.#groupOrigin.detail, exec, dicts) } : {}),
          })
        : undefined;
      return new Fr(frame.node, frame.cols, frame.#sources, frame.#bindings, nextC, frame.#cache, frame.#facts, frame.#proof, exec, mergedDicts, origin);
    };
    execOf = (frame) => frame.#exec;
    cacheOf = (frame) => frame.#cache;
    adviseCapped = (frame, capped) => frame.#advise(capped);
    pluginViewOf = (frame) => ({
      sources: frame.#sources,
      bindings: frame.#bindings,
      rebuild: (plan, extraBindings) => {
        const nextBindings = Object.keys(extraBindings).length
          ? new Map([...frame.#bindings, ...Object.entries(extraBindings)])
          : frame.#bindings;
        return new Fr(plan, frame.cols, frame.#sources, nextBindings, frame.c, frame.#cache, frame.#facts, frame.#proof, frame.#exec, frame.#dicts, frame.#groupOrigin);
      },
    });
    boundFrame = (frame, bound) => new Fr(boundLeaves(frame.node, bound), frame.cols, frame.#sources, frame.#bindings, frame.c, frame.#cache, frame.#facts, frame.#proof, frame.#exec, frame.#dicts);
    boundLimitFrame = (frame, bound) => {
      const next = frame.limit(bound);
      INTERNAL_BOUND_LIMITS.add(next.node);
      return next;
    };
    frameFromNode = (node, like) => {
      const checked = loadPlan({ irVersion: IR_VERSION, root: node }, { mode: "trusted" }).root;
      const bound = bind(checked, like.#sources, like.#bindings, undefined, true, like.#dicts);
      return new Fr(checked, bound.cols, like.#sources, like.#bindings, undefined, like.#cache, bound.facts, bound.proof, like.#exec, like.#dicts);
    };
    frameFromPlan = (node, frames) => {
      const checked = loadPlan({ irVersion: IR_VERSION, root: node }, { mode: "trusted" }).root;
      const sources = new Map<string, readonly Col[]>();
      const bindings = new Map<string, unknown>();
      let cache: Cache | undefined;
      let exec: FrameExecutor | undefined;
      for (const f of frames) {
        for (const [k, v] of f.#sources) sources.set(k, v);
        for (const [k, v] of f.#bindings) bindings.set(k, v);
        cache ??= f.#cache;
        exec ??= f.#exec;
      }
      const dicts = dictsOfSources(sources, ...frames.map((f) => f.#dicts));
      const bound = bind(checked, sources, bindings, undefined, true, dicts);
      return new Fr(checked, bound.cols, sources, bindings, undefined, cache, bound.facts, bound.proof, exec, dicts);
    };
  }

  /** Without `facts` the frame is a scan, and its roles are the ones a catalog declared for its columns, or none. */
  constructor(node: PlanNode, cols: readonly Col[], sources: ReadonlyMap<string, readonly Col[]>, bindings: ReadonlyMap<string, unknown>, c?: Namespace, cache?: Cache, facts?: Facts, proof?: Proof, exec?: FrameExecutor, dicts?: readonly ResolvedDictionary[], groupOrigin?: GroupOrigin) {
    this.node = node;
    this.cols = cols;
    const resolvedDicts = dicts ?? dictsOfSources(sources);
    this.c = c ?? namespace(cols, undefined, undefined, resolvedDicts);
    this.#sources = sources;
    this.#bindings = bindings;
    this.#cache = cache;
    const baseFacts = facts ?? DECLARED.get(cols) ?? NONE;
    this.#facts = facts === undefined && node.kind === "scan" && node.final ? finalized(baseFacts) : baseFacts;
    this.#proof = proof ?? NO_PROOF;
    this.#exec = exec;
    this.#dicts = resolvedDicts;
    this.#groupOrigin = groupOrigin;
    registerFramePinned(this, this.#facts.pinned);
    registerFrameData(this, this.node, this.cols);
    registerNodeCols(this.node, this.cols);
    // A table of a catalog has more to say of itself before it is frozen.
    if (new.target === Fr) Object.freeze(this);
  }

  #atVerb<T>(fn: () => T, verb = this.#facts.verb + 1): T {
    try {
      return fn();
    } catch (err) {
      if (binderActive === 0) attachErrorLocation(err, verb, ["root"]);
      throw err;
    }
  }

  /** Collect every `Frame` referenced via `subquery()` directly inside expressions of `node`. */
  #subqueryFrames(node: PlanNode): Fr[] {
    const out: Fr[] = [];
    const seen = new WeakSet<object>();
    const todo: unknown[] = [];
    for (const [k, v] of Object.entries(node)) {
      if (k !== "kind" && k !== "source" && k !== "left" && k !== "right" && k !== "inputs") todo.push(v);
    }
    while (todo.length) {
      const cur = todo.pop();
      if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
      seen.add(cur);
      const k = (cur as { kind?: unknown }).kind;
      if (k === "subquery" || k === "inSubquery") {
        if (localSubquery(cur)) {
          fail("E-TYPE", `Cannot embed a LocalFrame subquery inside a server Frame; pass a Frame to ${k === "inSubquery" ? "isIn" : "subquery"}().`);
        }
        const sub = subqueryFrame(cur);
        if (sub instanceof Fr) out.push(sub);
        if (k === "inSubquery") todo.push((cur as { arg: unknown }).arg);
        continue;
      }
      if (Array.isArray(cur)) {
        for (let i = 0; i < cur.length; i++) todo.push(cur[i]);
      } else {
        for (const v of Object.values(cur)) todo.push(v);
      }
    }
    return out;
  }

  /**
   * The frame a verb returns. Without `cols` the schema is this one's, and so is the namespace (spec §5.1);
   * with them the namespace is new and shares every expression it can. `others` are the frames a join or a
   * union reads beside this one: their tables and their bindings come along. Its roles are what the node makes
   * of the roles it reads (spec §8.1), unless `facts` says the node stands where this frame's did.
   */
  #make(node: PlanNode, cols: readonly Col[] = this.cols, others: readonly Fr[] = [], facts?: Facts, proofs?: readonly Proof[], groupOrigin?: GroupOrigin): Fr {
    let sources = this.#sources;
    let bindings = this.#bindings;
    // The cache and executor travel as bindings do. Of two frames that meet, this one's, and else the first of the others that has one.
    let cache = this.#cache;
    let exec = this.#exec;
    let extraDicts = this.#dicts;
    const subFrames = this.#subqueryFrames(node);
    const contextOthers = subFrames.length ? [...others, ...subFrames] : others;
    for (const other of contextOthers) {
      cache ??= other.#cache;
      exec ??= other.#exec;
      if (other.#dicts && other.#dicts !== extraDicts) extraDicts = dictsOfSources(sources, extraDicts, other.#dicts);
      for (const [name, value] of other.#bindings) {
        if (bindings.has(name) && !Object.is(bindings.get(name), value)) fail("E-PARAM", `Parameter ${JSON.stringify(name)} is bound to conflicting values on the two inputs.`);
      }
      sources = new Map([...other.#sources, ...sources]);
      bindings = new Map([...other.#bindings, ...bindings]);
    }
    const same = cols === this.cols;
    if (!cols.length && this.cols.length) fail("E-TYPE", "A frame needs at least one column.");
    // Where the right side's keys tell its rows apart, a join repeats no row of its left side (S7, §8.4).
    const once = node.kind === "join" && ((node.validate && node.expect !== "1:m") || meets(node, others[0]!.#proof, others[0]!.#facts) !== undefined);
    const taken = (name: string): boolean => name in this.c;
    facts ??= step(node, others.length ? [this.#facts, ...others.map((other) => other.#facts)] : [this.#facts], taken, once, this.cols);
    // What the frames it reads prove, and what their roles say, is what the node is held to (spec §8.3, §8.4).
    const causalCheck =
      node.kind === "expect" && node.laws.some((r) => r.law.kind === "causal")
        ? (law: Extract<Law, { kind: "causal" }>) =>
            checkCausalPlan(node.source, scanInfoFrom(sources, DECLARED), {
              granularity: law.granularity,
              ...(law.allowLookahead ? { allowLookahead: law.allowLookahead } : {}),
              ...(law.recordedAsOf !== undefined ? { recordedAsOf: law.recordedAsOf } : {}),
              ...(law.vintagePolicy !== undefined ? { vintagePolicy: law.vintagePolicy } : {}),
            }).certificate
        : undefined;
    const baseProofs = proofs ?? [this.#proof, ...others.map((other) => other.#proof)];
    const allProofs = subFrames.length ? [...baseProofs, ...subFrames.map((sub) => sub.#proof)] : baseProofs;
    const proof = prove(node, allProofs, [this.#facts, ...others.map((other) => other.#facts)], cols, facts.verb, causalCheck, taken, this.cols);
    const nextDicts = contextOthers.length ? dictsOfSources(sources, extraDicts) : this.#dicts;
    const nextC = same && nextDicts === scopeDictionaries.get(this.c) ? this.c : namespace(cols, this.c, undefined, nextDicts);
    return new Fr(Object.freeze(node), same ? cols : Object.freeze(cols), sources, bindings, nextC, cache, facts, proof, exec, nextDicts, groupOrigin);
  }

  #has(name: unknown): Col {
    if (this.cols.length === 0) {
      return Object.freeze({ name: userName(name, "A column"), rt: ANY });
    }
    const col = typeof name === "string" ? this.cols.find((c) => c.name === name) : undefined;
    if (!col) {
      const near = typeof name === "string" ? nearest(name, this.cols.map((c) => c.name)) : undefined;
      return fail("E-NAME", `There is no column ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    return col;
  }

  /** Columns of this frame by name, each once. */
  #names(value: unknown, what: string, min = 1): string[] {
    const names = list(value).map((name) => this.#has(name).name);
    if (names.length < min) fail("E-TYPE", `${what} needs at least one column.`);
    unique(names, what);
    return names;
  }

  #scope(): FormulaScope {
    return this.cols.length ? this.c : undefined;
  }

  #record(build: unknown, what: string): [string, Ex][] {
    const raw = typeof build === "function" ? call(build, what, this.c) : build;
    if (isEx(raw) || (Array.isArray(raw) && !LISTED.has(raw))) fail("E-TYPE", `${what} expects a row callback function or a record object.`);
    const scope = this.#scope();
    return entries(raw, what).map(([name, value]) => [userName(name, what), resolveDeferred(value, scope) as Ex]);
  }

  /** Sort keys over this frame's columns. A name is checked here, where the schema is known. */
  #order(keys: readonly unknown[], defaultNulls: "first" | "last" = "last"): readonly SortKey[] {
    const scope = this.#scope();
    return Object.freeze(
      keys.map((key) => {
        const spec = key !== null && typeof key === "object" && !isEx(key) ? (key as { by?: unknown; collate?: unknown }) : undefined;
        return sortKey(key, (by) => {
          if (typeof by === "string") {
            const col = this.#has(by);
            if (spec?.collate !== undefined && col.rt.kind !== "string" && col.rt.kind !== "any") {
              fail("E-TYPE", `collate (${JSON.stringify(spec.collate)}) requires a String sort key, not ${col.rt.text || col.rt.kind} (S19).`);
            }
            return this.col(col.name).node;
          }
          const resolved = row(resolveDeferred(by, scope), "A sort key");
          if (spec?.collate !== undefined && resolved.rt.kind !== "string" && resolved.rt.kind !== "any") {
            fail("E-TYPE", `collate (${JSON.stringify(spec.collate)}) requires a String sort key, not ${resolved.rt.text || resolved.rt.kind} (S19).`);
          }
          return this.#ordered(closed(resolved.node, "A sort key"));
        }, defaultNulls);
      }),
    );
  }

  /** For names that are not identifiers, and for dynamic frames whose schema is not known offline. */
  col(name: string): Ex {
    const col = this.#has(name);
    return this.c[col.name] ?? new Ex(Object.freeze({ kind: "col", name: col.name }), "row", col.rt);
  }

  // ---- verbs -----------------------------------------------------------------
  filter(...predicates: unknown[]): Fr {
    return this.#atVerb(() => {
      const nodes: Node[] = [];
      const scope = this.#scope();
      for (const predicate of predicates) {
        if (typeof predicate === "function") {
          criteria(call(predicate, "filter", this.c), nodes, scope);
        } else if (predicate !== null && typeof predicate === "object" && !Array.isArray(predicate) && !isEx(predicate) && !(predicate instanceof Placeholder)) {
          for (const [name, value] of entries(predicate, "filter")) {
            if (value === undefined) continue;
            const colName = this.#has(name).name;
            if (value === null) {
              const prop = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(colName) ? `.${colName}` : `[${JSON.stringify(colName)}]`;
              fail("E-TYPE", `NULL is tested with isNull(), never compared (filter({ ${JSON.stringify(name)}: null }) violates S3).`, {
                suggestion: `Use a callback predicate: .filter((r) => r${prop}.isNull()).`,
              });
            }
            const col = this.col(colName);
            const isInList =
              Array.isArray(value) &&
              (col.rt.kind !== "array" ||
                (value.length > 0 && value.every((v) => Array.isArray(v) || (v instanceof Ex && v.node.kind === "lit" && v.rt.kind === "array"))));
            const expr = isInList ? col.isIn(value) : col.eq(resolveDeferred(value, scope));
            nodes.push(closed(expr.node, "A predicate"));
          }
        } else {
          criteria(predicate, nodes, scope);
        }
      }
      return nodes.length ? this.#make({ kind: "filter", source: this.node, predicates: Object.freeze(nodes.map((n) => this.#ordered(n))) }) : this;
    });
  }

  /** Filter rows using window (or mixed row/window) predicates without manual staging (sugar for `filter`, decisions 0139, 0178). */
  qualify(...predicates: unknown[]): Fr {
    return this.filter(...predicates);
  }

  select(...args: unknown[]): Fr {
    return this.#atVerb(() => {
      if (args.length === 0) fail("E-TYPE", "select needs at least one name.");
      if (typeof args[0] === "function") {
        // The form with a function takes it alone (contracts: `select(build)`); the form with names/records takes many.
        atMost("select with a function", 1, args.length);
        const made = this.#record(args[0], "select");
        const exprs: Named[] = made.map(([name, ex]) => [name, this.#ordered(closed(row(ex, `The column ${name}`).node, `The column ${name}`))]);
        return this.#make({ kind: "project", source: this.node, mode: "select", exprs: Object.freeze(exprs) }, made.map(([name, ex]) => ({ name, rt: ex.rt })));
      }
      const scope = this.#scope();
      const made: [string, Ex][] = [];
      for (const arg of args) {
        if (typeof arg === "string") {
          const col = this.#has(arg);
          made.push([col.name, this.col(col.name)]);
        } else if (isColSelector(arg)) {
          const matched = resolveColSelector(arg, this.cols, this.roles().roles, "select()");
          for (const name of matched) made.push([name, this.col(name)]);
        } else if (arg !== null && typeof arg === "object" && !Array.isArray(arg) && !isEx(arg) && !(arg instanceof Placeholder)) {
          const raw = entries(arg, "select");
          for (const [rawName, value] of raw) {
            const name = userName(rawName, "select");
            const ex = typeof value === "string"
              ? this.col(this.#has(value).name)
              : typeof value === "function"
                ? row(resolveDeferred(call(value, "select", this.c), scope), `The column ${name}`)
                : row(resolveDeferred(value, scope), `The column ${name}`);
            made.push([name, ex]);
          }
        } else {
          fail("E-TYPE", 'select() expects column names, cols.* selectors, or { alias: "col" | expr | ((r) => expr) } records.');
        }
      }
      if (made.length === 0) fail("E-TYPE", "select needs at least one column.");
      const exprs: Named[] = made.map(([name, ex]) => [name, this.#ordered(closed(ex.node, `The column ${name}`))]);
      return this.#make({ kind: "project", source: this.node, mode: "select", exprs: Object.freeze(exprs) }, made.map(([name, ex]) => ({ name, rt: ex.rt })));
    });
  }

  selectMatching(pattern: unknown): Fr {
    return this.#atVerb(() => {
      if (this.cols.length === 0) fail("E-TYPE", "selectMatching() requires a known schema.");
      const matched = resolveSelectMatching(this.cols.map((c) => c.name), pattern);
      return this.select(...matched);
    });
  }

  drop(...names: unknown[]): Fr {
    return this.#atVerb(() => {
      const gone = new Set<string>();
      for (const item of names) {
        if (isColSelector(item)) {
          for (const n of resolveColSelector(item, this.cols, this.roles().roles, "drop()", true)) gone.add(n);
        } else {
          gone.add(this.#has(item).name);
        }
      }
      if (gone.size === 0) return this;
      return this.#make({ kind: "drop", source: this.node, names: Object.freeze([...gone]) }, this.cols.filter((c) => !gone.has(c.name)));
    });
  }

  dropMatching(pattern: unknown): Fr {
    return this.#atVerb(() => {
      if (this.cols.length === 0) fail("E-TYPE", "dropMatching() requires a known schema.");
      const matched = resolveDropMatching(this.cols.map((c) => c.name), pattern);
      return matched.length ? this.drop(...matched) : this;
    });
  }

  rename(names: Record<string, string>): Fr {
    return this.#atVerb(() => {
      const pairs = entries(names, "rename").map(([from, to]) => [this.#has(from).name, userName(to, "rename")] as const);
      if (pairs.length === 0) return this;
      unique(pairs.map(([from]) => from), "rename");
      const map = new Map(pairs);
      return this.#make({ kind: "rename", source: this.node, pairs: Object.freeze(pairs) }, this.cols.map((c) => (map.has(c.name) ? { name: map.get(c.name)!, rt: c.rt } : c)));
    });
  }

  renameWith(fnOrPattern: unknown, replacement?: unknown): Fr {
    return this.#atVerb(() => {
      if (this.cols.length === 0) fail("E-TYPE", "renameWith() requires a known schema.");
      const pairs = resolveRenameWith(this.cols.map((c) => c.name), fnOrPattern, replacement);
      return pairs.length ? this.rename(listed(pairs) as unknown as Record<string, string>) : this;
    });
  }

  assign(build: unknown): Fr {
    return this.#atVerb(() => this.#assign(this.#record(build, "assign")));
  }

  assignEach(cols: unknown, fn: unknown): Fr {
    return this.#atVerb(() => {
      if (typeof fn !== "function") fail("E-TYPE", "assignEach() requires a callback function (col, name) => expr.");
      let names: string[];
      if (Array.isArray(cols)) {
        names = this.#names(cols, "assignEach", 0);
      } else if (isColSelector(cols)) {
        names = resolveColSelector(cols, this.cols, this.roles().roles, "assignEach()", true);
      } else if (cols instanceof RegExp || typeof cols === "function") {
        if (this.cols.length === 0) fail("E-TYPE", "assignEach() with a regex or predicate requires a known schema.");
        const pred = nameMatcher(cols, "assignEach()");
        names = this.cols.map((c) => c.name).filter((n) => pred(n));
      } else {
        return fail("E-TYPE", "assignEach() expects an array of column names, a cols.* selector, a RegExp, or a predicate function (name) => boolean.");
      }
      if (names.length === 0) return this;
      const scope = this.#scope();
      const pairs: [string, Ex][] = names.map((name) => {
        const out = (fn as (col: Ex, name: string) => unknown)(this.col(name), name);
        return [name, row(resolveDeferred(out, scope), `The column ${name}`)];
      });
      return this.#assign(pairs);
    });
  }

  fillNull(build: unknown): Fr {
    return this.#atVerb(() => {
      const raw = typeof build === "function" ? call(build, "fillNull", this.c) : build;
      if (isEx(raw) || (Array.isArray(raw) && !LISTED.has(raw))) fail("E-TYPE", "fillNull() expects a record object or a callback returning a record.");
      const scope = this.#scope();
      const pairs: [string, Ex][] = [];
      for (const [name, value] of entries(raw, "fillNull")) {
        if (value === undefined) continue;
        const col = this.#has(name);
        pairs.push([col.name, this.col(col.name).fillNull(resolveDeferred(value, scope))]);
      }
      return pairs.length ? this.#assign(pairs) : this;
    });
  }

  dropNull(...cols: unknown[]): Fr {
    return this.#atVerb(() => {
      if (cols.length === 0) {
        if (this.cols.length === 0) fail("E-TYPE", "dropNull() with no arguments requires a known schema.");
        const nullableCols = this.cols.filter((c) => c.rt.nullable).map((c) => c.name);
        return nullableCols.length ? this.filter(...nullableCols.map((name) => this.col(name).notNull())) : this;
      }
      const names = this.#names(cols, "dropNull", 1);
      return this.filter(...names.map((name) => this.col(name).notNull()));
    });
  }

  cast(spec: unknown): Fr {
    return this.#atVerb(() => {
      if (isEx(spec) || (Array.isArray(spec) && !LISTED.has(spec))) fail("E-TYPE", "cast() expects a record mapping column names to type specs from t.");
      const pairs: [string, Ex][] = [];
      for (const [name, to] of entries(spec, "cast")) {
        if (to === undefined) continue;
        const col = this.#has(name);
        pairs.push([col.name, this.col(col.name).cast(to)]);
      }
      return pairs.length ? this.#assign(pairs) : this;
    });
  }

  #assign(made: readonly (readonly [string, Ex])[]): Fr {
    if (made.length === 0) return this;
    unique(made.map(([name]) => name), "assign");
    const exprs: Named[] = made.map(([name, ex]) => [name, this.#ordered(closed(row(ex, `The column ${name}`).node, `The column ${name}`))]);
    const replaced = new Map(made.map(([name, ex]) => [name, ex.rt]));
    const cols = [
      ...this.cols.map((c) => (replaced.has(c.name) ? { name: c.name, rt: replaced.get(c.name)! } : c)),
      ...made.filter(([name]) => !(name in this.c)).map(([name, ex]) => ({ name, rt: ex.rt })),
    ];
    return this.#make({ kind: "project", source: this.node, mode: "assign", exprs: Object.freeze(exprs) }, cols);
  }

  /** NaN to NULL in every float column: one assignment a column, in the order of the columns (S3). It needs the schema (spec §6.2). */
  nanToNull(): Fr {
    return this.#atVerb(() => {
      if (this.cols.some((col) => col.rt.kind === "any")) fail("E-TYPE", "nanToNull() requires known column types to identify float columns, but this frame has an untyped column.");
      return this.#assign(this.cols.filter((col) => col.rt.kind === "float").map((col) => [col.name, this.c[col.name]!.nanToNull()]));
    });
  }

  /**
   * Rows of the last `back` of time on the column `on`: the filter `now − back ≤ t < now`, which is `inRange` with a
   * relative time at each end (S15, S26). Sugar: it expands here, and a plan holds no node of its own for it (spec §3.1
   * rule 7). Without `on` it needs the event-time role. On a `Date`, a date stands for the instant it begins at, 00:00 in
   * `tz` or else UTC: the dates from the first that begins at or after now − back, up to the first that begins at or after
   * now (decision 0069).
   */
  last(back: unknown, options?: { on?: unknown; tz?: unknown }): Fr {
    return this.#atVerb(() => {
      const from = ago(back);
      // The column is written into the plan here, so the plan says which one it used (spec §8.5).
      const name = options?.on ?? this.#facts.roles.eventTime;
      if (name === undefined) {
        const dropNote = roleDropNote(this.#facts, ["eventTime"]);
        return fail("E-ROLE", `last() requires a time column, but no { on } option was passed and the frame has no eventTime role${dropNote ? ` (${dropNote})` : ""}.`, {
          suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
        });
      }
      const on = this.#has(name);
      if (on.rt.kind === "date") {
        // The zone is written into the plan, UTC where none is given, as every default of sugar is (spec §3.1 rule 7).
        const zone = (options?.tz === undefined ? "UTC" : options.tz) as string;
        const begun = (at: Ex) => relativeDate((at.node as Extract<Node, { kind: "relativeTime" }>).back, zone);
        return this.filter(this.c[on.name]!.inRange(begun(from), begun(NOW)));
      }
      if (on.rt.kind !== "time") fail("E-TYPE", `last() requires a date or time column, but ${on.name} has type ${on.rt.text || "unknown"}.`);
      if (options?.tz !== undefined) fail("E-TYPE", `last() on timestamp column ${on.name} (${on.rt.text}) compares exact instants and does not accept a tz option.`, { suggestion: "Remove tz (tz is only used to interpret Date columns as midnight instants)." });
      return this.filter(this.c[on.name]!.inRange(from, NOW));
    });
  }

  sortBy(...keys: unknown[]): Fr {
    return this.#atVerb(() => {
      const flat: unknown[] = [];
      for (const key of keys) {
        if (typeof key === "function") {
          const made = call(key, "sortBy", this.c);
          if (Array.isArray(made)) flat.push(...made);
          else flat.push(made);
        } else {
          flat.push(key);
        }
      }
      if (!flat.length) return this;
      const ordered = this.#order(flat);
      const nextOrigin = this.#groupOrigin && !ordered.some((k) => hasWindowNode(k.expr))
        ? Object.freeze({ ...this.#groupOrigin, detail: this.#groupOrigin.detail ?? this, sortKeys: ordered })
        : undefined;
      return this.#make({ kind: "sort", source: this.node, keys: ordered }, this.cols, [], undefined, undefined, nextOrigin);
    });
  }

  after(cursor: unknown): Fr {
    return this.#atVerb(() => {
      if (this.node.kind !== "sort") {
        fail("E-ORDER", "after() requires an active sortBy() on the frame.", {
          suggestion: "Call .sortBy(...keys) ending with a unique tie-breaking key before .after(cursor).",
        });
      }
      const sortNode = this.node;
      const pred = buildAfterPredicate(sortNode.keys, (name) => this.col(name), cursor);
      const srcOrigin = this.#groupOrigin ? Object.freeze({ ...this.#groupOrigin, sortKeys: undefined }) : undefined;
      const srcFacts = this.#facts.verb > 0 ? Object.freeze({ ...this.#facts, verb: this.#facts.verb - 1 }) : this.#facts;
      const src = new Fr(sortNode.source, this.cols, this.#sources, this.#bindings, this.c, this.#cache, srcFacts, this.#proof, this.#exec, this.#dicts, srcOrigin);
      const filtered = src.filter(pred);
      const nextOrigin = this.#groupOrigin ? Object.freeze({ ...this.#groupOrigin, detail: filtered }) : undefined;
      return filtered.#make({ kind: "sort", source: filtered.node, keys: sortNode.keys }, filtered.cols, [], undefined, undefined, nextOrigin);
    });
  }

  limit(n: number, options: { offset?: number } = {}): Fr {
    return this.#atVerb(() => this.#make({ kind: "limit", source: this.node, n: natural(n, "A limit"), offset: natural(options.offset ?? 0, "An offset") }));
  }

  limitBy(n: number, options: { by?: unknown; offset?: number }): Fr {
    return this.#atVerb(() => {
      const by = this.#names(options?.by, "limitBy", 1);
      return this.#make({ kind: "limitBy", source: this.node, n: natural(n, "A limit"), offset: natural(options.offset ?? 0, "An offset"), by: Object.freeze(by) });
    });
  }

  topN(n: unknown, orderBy: unknown, options: { by?: unknown; ties?: unknown } = {}): Fr {
    return this.#atVerb(() => {
      const k = natural(n as number, "A limit");
      const flat = typeof orderBy === "function"
        ? (() => {
            const made = call(orderBy, "topN", this.c);
            return Array.isArray(made) ? made : [made];
          })()
        : Array.isArray(orderBy)
          ? orderBy
          : orderBy === undefined
            ? []
            : [orderBy];
      if (flat.length === 0) fail("E-TYPE", "topN() requires at least one orderBy key.");
      const sortKeys = this.#order(flat);
      const byNames = options.by === undefined ? undefined : this.#names(options.by, "topN", 1);
      const ties = options.ties === undefined ? false : (choice(options.ties, "topN({ ties })", ...FLAGS) as boolean);
      if (!ties) {
        const sorted = this.sortBy(...flat);
        return byNames ? sorted.limitBy(k, { by: byNames }) : sorted.limit(k);
      }
      const rankEx = new Ex(
        Object.freeze({ kind: "agg", kernel: "rank", args: Object.freeze([]), options: Object.freeze({ orderBy: sortKeys }), where: null, distinct: false }),
        "agg",
        t.UInt64.rt,
        false,
      );
      const pred = (byNames ? rankEx.over({ by: byNames }) : rankEx.over()).le(k);
      return this.qualify(pred);
    });
  }

  distinct(): Fr {
    return this.#atVerb(() => this.#make({ kind: "distinct", source: this.node }));
  }

  countBy(...args: unknown[]): Fr {
    return this.#atVerb(() => {
      if (args.length === 0) fail("E-TYPE", "countBy() needs at least one column.");
      let rest = args;
      let opts: { as?: unknown; sort?: unknown; dropNull?: unknown } = {};
      if (args.length >= 2) {
        const last = args[args.length - 1];
        if (last === undefined) {
          rest = args.slice(0, -1);
        } else if (last !== null && typeof last === "object" && !Array.isArray(last) && !isEx(last) && !(last instanceof Placeholder)) {
          opts = given(last, "countBy", "as", "sort", "dropNull") as { as?: unknown; sort?: unknown; dropNull?: unknown };
          rest = args.slice(0, -1);
        }
      }
      let names: string[];
      if (rest.length === 1 && Array.isArray(rest[0])) {
        names = this.#names(rest[0], "countBy", 1);
      } else {
        for (const item of rest) {
          if (typeof item !== "string") fail("E-TYPE", "countBy() keys must be column names.");
        }
        names = this.#names(rest, "countBy", 1);
      }
      const as = opts.as === undefined ? "count" : userName(opts.as, "countBy");
      const sort = opts.sort === undefined ? true : (choice(opts.sort, "countBy({ sort })", ...FLAGS) as boolean);
      const dropNull = opts.dropNull === undefined ? false : (choice(opts.dropNull, "countBy({ dropNull })", ...FLAGS) as boolean);
      const counted = this.groupBy(names, { dropNull }).count(as);
      if (!sort) return counted;
      const tieKeys = names.filter((n) => {
        const rt = this.#has(n).rt;
        return rt.kind === "any" || SCALAR_LIT.test(rt.kind);
      });
      return counted.sortBy({ by: as, dir: "desc" }, ...tieKeys);
    });
  }

  #groupRecordPairs(raw: unknown): [string, Ex][] {
    if (isEx(raw) || (Array.isArray(raw) && !LISTED.has(raw)) || raw instanceof Placeholder) {
      fail("E-TYPE", "groupBy() expects column names, a callback, or { name: expr | ((r) => expr) } records.");
    }
    const scope = this.#scope();
    return entries(raw, "groupBy").map(([rawName, val]) => {
      const name = userName(rawName, "groupBy");
      const resolved = typeof val === "function" ? resolveDeferred(call(val, "groupBy", this.c), scope) : resolveDeferred(val, scope);
      return [name, row(resolved, `The group key ${name}`)];
    });
  }

  groupBy(...args: unknown[]): {
    agg(build: unknown, options?: { totals?: boolean }): Fr;
    count(as?: string): Fr;
    withTotals(): { agg(build: unknown, options?: { totals?: boolean }): Fr; count(as?: string): Fr; withTotals(): unknown; withRollup(): unknown; withCube(): unknown };
    withRollup(): { agg(build: unknown, options?: { totals?: boolean }): Fr; count(as?: string): Fr; withTotals(): unknown; withRollup(): unknown; withCube(): unknown };
    withCube(): { agg(build: unknown, options?: { totals?: boolean }): Fr; count(as?: string): Fr; withTotals(): unknown; withRollup(): unknown; withCube(): unknown };
  } {
    return this.#atVerb(() => {
      let rest = args;
      let dropNull = false;
      if (args.length >= 2) {
        const last = args[args.length - 1];
        if (last === undefined) {
          rest = args.slice(0, -1);
        } else if (isGroupByOptions(last)) {
          const opts = given(last, "groupBy", "dropNull") as { dropNull?: unknown };
          if (opts.dropNull !== undefined && typeof opts.dropNull !== "boolean") fail("E-TYPE", "groupBy({ dropNull }) takes true or false.");
          dropNull = opts.dropNull === true;
          rest = args.slice(0, -1);
        }
      }
      let keyPairs: [string, Ex][] = [];
      if (rest.length === 0) {
        keyPairs = [];
      } else if (rest.length === 1) {
        const only = rest[0];
        if (typeof only === "function") {
          const made = this.#record(only, "groupBy");
          keyPairs = made.map(([name, ex]) => [name, row(ex, `The group key ${name}`)]);
        } else if (isColSelector(only)) {
          keyPairs = resolveColSelector(only, this.cols, this.roles().roles, "groupBy()").map((name) => [name, this.col(name)]);
        } else if (Array.isArray(only)) {
          keyPairs = this.#names(only, "groupBy", 0).map((name) => [name, this.col(name)]);
        } else if (typeof only === "string") {
          const col = this.#has(only);
          keyPairs = [[col.name, this.col(col.name)]];
        } else if (only === undefined) {
          keyPairs = [];
        } else if (only !== null && typeof only === "object") {
          keyPairs = this.#groupRecordPairs(only);
        } else {
          fail("E-TYPE", "groupBy() expects column names, cols.* selectors, a callback, or { name: expr | ((r) => expr) } records.");
        }
      } else {
        for (const item of rest) {
          if (typeof item === "string") {
            const col = this.#has(item);
            keyPairs.push([col.name, this.col(col.name)]);
          } else if (isColSelector(item)) {
            for (const name of resolveColSelector(item, this.cols, this.roles().roles, "groupBy()")) {
              keyPairs.push([name, this.col(name)]);
            }
          } else if (item !== null && typeof item === "object" && !Array.isArray(item) && !isEx(item) && !(item instanceof Placeholder)) {
            keyPairs.push(...this.#groupRecordPairs(item));
          } else {
            fail("E-TYPE", "groupBy() arguments must be column names, cols.* selectors, or { name: expr | ((r) => expr) } records (with an optional trailing { dropNull } object).");
          }
        }
      }
      unique(keyPairs.map(([name]) => name), "groupBy");
      const checkScalarKeys = (what: "withRollup" | "withCube"): void => {
        for (const [kName, ex] of keyPairs) {
          if (ex.rt.kind !== "any" && (!SCALAR_LIT.test(ex.rt.kind) || !ex.rt.text)) {
            fail("E-TYPE", `${what}() cannot null-fill non-scalar group key ${JSON.stringify(kName)} of type ${ex.rt.text || ex.rt.kind} (S8).`, {
              suggestion: `Group by scalar columns when using ${what}() (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).`,
            });
          }
        }
      };
      const makeGrouped = (mode: "none" | "totals" | "rollup" | "cube"): { agg(build: unknown, options?: { totals?: boolean }): Fr; count(as?: string): Fr; withTotals(): any; withRollup(): any; withCube(): any } =>
        Object.freeze({
          agg: takes("agg", "2 totals", (build: unknown, aggOpts?: { totals?: unknown }) =>
            this.#atVerb(() => {
              if (aggOpts?.totals !== undefined && typeof aggOpts.totals !== "boolean") fail("E-TYPE", "agg({ totals }) takes true or false.");
              if ((mode === "rollup" || mode === "cube") && aggOpts?.totals === true) {
                fail("E-TYPE", `Cannot combine ${mode === "rollup" ? "withRollup" : "withCube"}() with agg({ totals: true }); ${mode === "rollup" ? "withRollup" : "withCube"}() already emits the grand-total row.`);
              }
              const mod = mode === "rollup" || mode === "cube" ? mode : undefined;
              const withTot = aggOpts?.totals === undefined ? mode === "totals" : aggOpts.totals === true;
              const out = this.#aggregate(keyPairs, build, dropNull, null, undefined, mod);
              return withTot ? out.withTotals() : out;
            }),
          ),
          count: takes("count", 1, (as?: unknown) =>
            this.#atVerb(() => {
              const colName = as === undefined ? "count" : userName(as, "count");
              const mod = mode === "rollup" || mode === "cube" ? mode : undefined;
              const out = this.#aggregate(keyPairs, () => listed([[colName, count()]]), dropNull, null, undefined, mod);
              return mode === "totals" ? out.withTotals() : out;
            }),
          ),
          withTotals: takes("withTotals", 0, () =>
            this.#atVerb(() => {
              if (keyPairs.length === 0) fail("E-TYPE", "withTotals() requires at least one group key.");
              if (mode === "rollup" || mode === "cube") {
                fail("E-TYPE", `Cannot combine withTotals() with ${mode === "rollup" ? "withRollup" : "withCube"}(); ${mode === "rollup" ? "withRollup" : "withCube"}() already emits the grand-total row.`);
              }
              return makeGrouped("totals");
            }),
          ),
          withRollup: takes("withRollup", 0, () =>
            this.#atVerb(() => {
              if (keyPairs.length === 0) fail("E-TYPE", "withRollup() requires at least one group key.");
              if (mode === "totals") fail("E-TYPE", "Cannot combine withRollup() with withTotals(); withRollup() already emits the grand-total row.");
              if (mode === "cube") fail("E-TYPE", "Cannot combine withRollup() with withCube().");
              checkScalarKeys("withRollup");
              return makeGrouped("rollup");
            }),
          ),
          withCube: takes("withCube", 0, () =>
            this.#atVerb(() => {
              if (keyPairs.length === 0) fail("E-TYPE", "withCube() requires at least one group key.");
              if (mode === "totals") fail("E-TYPE", "Cannot combine withCube() with withTotals(); withCube() already emits the grand-total row.");
              if (mode === "rollup") fail("E-TYPE", "Cannot combine withCube() with withRollup().");
              checkScalarKeys("withCube");
              return makeGrouped("cube");
            }),
          ),
        });
      return makeGrouped("none");
    });
  }

  /** The whole frame as one group (S4). */
  agg(build: unknown): Fr {
    return this.#atVerb(() => this.#aggregate([], build, false));
  }

  /**
   * Malloy-style `nest(name, spec)` desugaring to `groupBy(...).agg(...)` with
   * `groupArray(accurateCast(tuple(...), 'Tuple(...)'))` in a single `SELECT` (ADR 0250).
   */
  nest(rawName: unknown, rawSpec: unknown): Fr {
    return this.#atVerb(() => {
      const nestName = userName(rawName, "nest");
      const opts = given(rawSpec, "nest", "by", "select", "where", "distinct", "agg") as {
        by?: unknown;
        select?: unknown;
        where?: unknown;
        distinct?: unknown;
        agg?: unknown;
      };
      if (opts.select === undefined) fail("E-TYPE", "nest() requires { select } specifying child fields.");
      if (opts.distinct !== undefined && typeof opts.distinct !== "boolean") {
        fail("E-TYPE", "nest({ distinct }) must be a boolean.");
      }
      const scope = this.#scope();
      let fieldPairs: [string, Ex][];
      if (Array.isArray(opts.select)) {
        fieldPairs = this.#names(opts.select, "nest({ select })", 0).map((n) => [n, this.col(n)]);
      } else if (isColSelector(opts.select)) {
        fieldPairs = resolveColSelector(opts.select, this.cols, this.roles().roles, "nest({ select })").map((n) => [n, this.col(n)]);
      } else if (typeof opts.select === "function") {
        fieldPairs = this.#record(opts.select, "nest({ select })").map(([n, ex]) => [n, row(ex, `nest field ${n}`)]);
      } else if (opts.select !== null && typeof opts.select === "object") {
        fieldPairs = entries(opts.select, "nest({ select })").map(([k, v]) => {
          const fname = userName(k, "nest({ select })");
          const ex = typeof v === "string"
            ? this.col(this.#has(v).name)
            : typeof v === "function"
              ? row(resolveDeferred(call(v, "nest", this.c), scope), `nest field ${fname}`)
              : row(resolveDeferred(v, scope), `nest field ${fname}`);
          return [fname, ex];
        });
      } else {
        return fail("E-TYPE", "nest({ select }) expects column names, a cols.* selector, a record, or a callback.");
      }
      if (fieldPairs.length === 0) fail("E-TYPE", "nest({ select }) requires at least one field.");
      unique(fieldPairs.map(([n]) => n), "nest({ select })");

      const fieldExprs = fieldPairs.map(([, ex]) => ex);
      let tupExpr = serverCall("tuple", fieldExprs, false);
      const allTyped = fieldExprs.every((ex) => ex.rt.kind !== "any" && ex.rt.text.length > 0);
      if (allTyped) {
        const allValidNames = fieldPairs.every(([n]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
        if (allValidNames) {
          const namedSpec: Record<string, TypeSpecImpl> = Object.create(null);
          for (const [n, ex] of fieldPairs) namedSpec[n] = rtSpec(ex.rt, ex.rt.nullable);
          tupExpr = tupExpr.cast(t.Tuple(namedSpec));
        } else {
          tupExpr = tupExpr.cast(t.Tuple(...fieldExprs.map((ex) => rtSpec(ex.rt, ex.rt.nullable))));
        }
      }
      let nestedAgg = opts.distinct ? tupExpr.groupUniqArray() : tupExpr.groupArray();
      if (opts.where !== undefined) {
        const predVal = typeof opts.where === "function"
          ? call(opts.where, "nest({ where })", this.c)
          : opts.where;
        const predEx = row(resolveDeferred(predVal, scope), "nest({ where })");
        nestedAgg = nestedAgg.where(predEx);
      }

      const aggPairs: [string, Ex][] = [];
      if (opts.agg !== undefined) {
        const rawAgg = typeof opts.agg === "function" ? call(opts.agg, "nest({ agg })", this.c) : opts.agg;
        for (const [k, v] of entries(rawAgg, "nest({ agg })")) {
          const aName = userName(k, "nest({ agg })");
          const resolved = resolveDeferred(v, scope);
          if (!(resolved instanceof Ex) || resolved.grain !== "agg") {
            fail("E-COMBO", `nest({ agg }) member ${JSON.stringify(aName)} must be an aggregate reduction.`);
          }
          aggPairs.push([aName, resolved]);
        }
      }
      if (aggPairs.some(([k]) => k === nestName)) {
        fail("E-DUPCOL", `nest() column ${JSON.stringify(nestName)} collides with an agg column of the same name.`);
      }
      aggPairs.push([nestName, nestedAgg]);

      let keyPairs: [string, Ex][] = [];
      if (opts.by !== undefined) {
        if (typeof opts.by === "string") {
          const col = this.#has(opts.by);
          keyPairs = [[col.name, this.col(col.name)]];
        } else if (isColSelector(opts.by)) {
          keyPairs = resolveColSelector(opts.by, this.cols, this.roles().roles, "nest({ by })").map((n) => [n, this.col(n)]);
        } else if (Array.isArray(opts.by)) {
          keyPairs = this.#names(opts.by, "nest({ by })", 0).map((n) => [n, this.col(n)]);
        } else if (typeof opts.by === "function") {
          keyPairs = this.#record(opts.by, "nest({ by })").map(([n, ex]) => [n, row(ex, `nest group key ${n}`)]);
        } else if (opts.by !== null && typeof opts.by === "object") {
          keyPairs = this.#groupRecordPairs(opts.by);
        } else {
          fail("E-TYPE", "nest({ by }) expects column names, a cols.* selector, a record, or a callback.");
        }
      }
      unique(keyPairs.map(([n]) => n), "nest({ by })");
      return this.#aggregate(keyPairs, () => listed(aggPairs), false);
    });
  }

  /** Append a ratio-safe grand-total row with NULL scalar group keys via pure `union()` (decision 0188). */
  withTotals(): Fr {
    return this.#atVerb(() => {
      const origin = this.#groupOrigin;
      if (!origin || origin.keyNames.length === 0) {
        return fail("E-TYPE", "withTotals() can only be called on a grouped frame (after groupBy().agg(), countBy(), pivot({ by }), or sortBy() over one), or via groupBy().withTotals().agg().");
      }
      if (origin.measures.length === 0) {
        return fail("E-TYPE", "withTotals() requires at least one aggregate measure.");
      }
      const detailFrame = origin.detail ?? this;
      const grandSource = origin.dropNullKeys
        ? origin.preAgg.filter(...origin.keyExprs.map((k) => k.notNull()))
        : origin.preAgg;
      const grandRaw = grandSource.#aggregate([], () => listed(origin.measures), false);
      const finalColNames = detailFrame.cols.map((c) => c.name);
      const finalColSet = new Set(finalColNames);
      const keySet = new Set(origin.keyNames);
      const detailPairs: [string, Ex][] = [];
      const totalPairs: [string, Ex][] = [];
      let hasDynamicKey = false;
      for (const col of detailFrame.cols) {
        const name = col.name;
        if (keySet.has(name)) {
          const dCol = detailFrame.col(name);
          if (dCol.rt.kind === "any") {
            hasDynamicKey = true;
            detailPairs.push([name, dCol]);
            continue;
          }
          if (!SCALAR_LIT.test(dCol.rt.kind) || !dCol.rt.text) {
            fail("E-TYPE", `withTotals() cannot null-fill non-scalar group key ${JSON.stringify(name)} of type ${dCol.rt.text || dCol.rt.kind} (S8).`, {
              suggestion: "Group by scalar columns when using withTotals() (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).",
            });
          }
          detailPairs.push([name, dCol.rt.nullable ? dCol : dCol.cast(rtSpec(dCol.rt, true))]);
          totalPairs.push([name, literal(null, rtSpec(dCol.rt, false))]);
        } else {
          const dCol = detailFrame.col(name);
          const tCol = grandRaw.col(name);
          if (dCol.rt.kind === "any" || tCol.rt.kind === "any" || dCol.rt.nullable === tCol.rt.nullable) {
            detailPairs.push([name, dCol]);
            totalPairs.push([name, tCol]);
          } else if (dCol.rt.nullable) {
            detailPairs.push([name, dCol]);
            totalPairs.push([name, tCol.cast(rtSpec(tCol.rt, true))]);
          } else {
            detailPairs.push([name, dCol.cast(rtSpec(dCol.rt, true))]);
            totalPairs.push([name, tCol]);
          }
        }
      }
      let flagName = "__chdf_is_total";
      while (finalColSet.has(flagName)) flagName += "_";
      detailPairs.push([flagName, literal(0, t.UInt8)]);
      totalPairs.push([flagName, literal(1, t.UInt8)]);
      const combined = hasDynamicKey
        ? detailFrame.select(() => listed(detailPairs)).unionByName(grandRaw.select(() => listed(totalPairs)), { allowMissing: true })
        : detailFrame.select(() => listed(detailPairs)).union(grandRaw.select(() => listed(totalPairs)));
      const outerSort: unknown[] = [flagName];
      if (origin.sortKeys) {
        for (const k of origin.sortKeys) {
          const by = k.expr.kind === "col" ? k.expr.name : new Ex(k.expr, "row", ANY);
          outerSort.push({ by, dir: k.dir, nulls: k.nulls, ...(k.collate === undefined ? {} : { collate: k.collate }) });
        }
      }
      return combined.sortBy(...outerSort).select(...finalColNames);
    });
  }

  /** Pivot rows into wide columns using conditional `.where(r[on].eq(val))` aggregations (decision 0188). */
  pivot(options: { by?: unknown; on?: unknown; values?: unknown; agg?: unknown; total?: unknown }): Fr {
    return this.#atVerb(() => {
      const onCol = this.#has(options?.on);
      if (onCol.rt.kind !== "any" && !SCALAR_LIT.test(onCol.rt.kind)) {
        fail("E-TYPE", `pivot() "on" column ${JSON.stringify(onCol.name)} must be a scalar column, not ${onCol.rt.text || onCol.rt.kind}.`);
      }
      const byNames = options.by === undefined ? [] : this.#names(options.by, "pivot", 0);
      let pivotVals: readonly unknown[];
      if (options.values !== undefined) {
        if (!Array.isArray(options.values) || options.values.length === 0) {
          fail("E-TYPE", "pivot() values must be a non-empty array.");
        }
        pivotVals = options.values;
      } else if (onCol.rt.kind === "enum" && onCol.rt.labels && onCol.rt.labels.length > 0) {
        pivotVals = onCol.rt.labels;
      } else {
        return fail("E-TYPE", `pivot() requires explicit { values } when "on" column ${JSON.stringify(onCol.name)} is not a closed Enum (got ${onCol.rt.text || onCol.rt.kind}).`, {
          suggestion: "Pass { values: [...] } explicitly, or pivot on an Enum column.",
        });
      }
      const scope = this.#scope();
      const baseAgg = options.agg === undefined
        ? count()
        : typeof options.agg === "function"
          ? resolveDeferred(call(options.agg, "pivot", this.c), scope)
          : resolveDeferred(options.agg, scope);
      if (!(baseAgg instanceof Ex) || baseAgg.grain !== "agg") {
        fail("E-COMBO", "pivot() agg must be an aggregate reduction.");
      }
      let totalName: string | undefined;
      if (options.total === true) totalName = "total";
      else if (typeof options.total === "string") totalName = userName(options.total, "pivot total");
      else if (options.total !== undefined && options.total !== false) fail("E-TYPE", "pivot({ total }) must be a boolean or column name string.");

      const onExpr = this.col(onCol.name);
      const seenOut = new Set<string>(byNames);
      const pairs: [string, Ex][] = [];
      for (const val of pivotVals) {
        if (val === null || val === undefined) fail("E-TYPE", "pivot() values cannot contain null or undefined.");
        let rawName: string;
        let cmpVal: unknown = val;
        if (typeof val === "string") rawName = val;
        else if (typeof val === "number" || typeof val === "bigint" || typeof val === "boolean") rawName = String(val);
        else if (val instanceof Date) {
          const ms = val.getTime();
          if (!Number.isFinite(ms)) fail("E-TYPE", "pivot() values contain an invalid Date.");
          if (onCol.rt.kind === "date") {
            if (ms % 86_400_000 !== 0) {
              fail("E-TYPE", `pivot() Date value ${val.toISOString()} has a time-of-day component and cannot match ${onCol.rt.text} (S15).`, {
                suggestion: `Pass a calendar date string like ${JSON.stringify(val.toISOString().slice(0, 10))} or UTC midnight Date.`,
              });
            }
            rawName = val.toISOString().slice(0, 10);
            cmpVal = rawName;
          } else {
            rawName = val.toISOString();
          }
        } else if (isDateValue(val)) rawName = civilDate(BigInt(val.days)).text;
        else if (isInstantValue(val)) rawName = instantISO(val.ticks, val.precision);
        else if (isDecimalValue(val)) rawName = formatDecimal(val.unscaled, val.scale);
        else return fail("E-TYPE", "pivot() values must be scalar literals.");
        const colName = userName(rawName, "pivot");
        if (seenOut.has(colName)) fail("E-DUPCOL", `pivot() produces duplicate output column ${JSON.stringify(colName)}.`);
        seenOut.add(colName);
        const pred = onExpr.eq(cmpVal);
        pairs.push([colName, restrictAgg(baseAgg, pred)]);
      }
      if (totalName !== undefined) {
        if (seenOut.has(totalName)) fail("E-DUPCOL", `pivot() total column ${JSON.stringify(totalName)} conflicts with another output column.`);
        seenOut.add(totalName);
        pairs.push([totalName, baseAgg]);
      }
      const keyPairs = byNames.map((name) => [name, this.col(name)] as const);
      return this.#aggregate(keyPairs, () => listed(pairs), false);
    });
  }

  /**
   * One row per bucket of `every` on the date or time column `on`, and per key (S16). The bucket keeps the name
   * of `on`, is never NULL and comes first: bucket, keys, reductions (spec §5.2).
   */
  resample(every: unknown, options: { on?: unknown; by?: unknown; tz?: unknown; label?: unknown; fill?: unknown } = {}): { agg(build: unknown): Fr } {
    return this.#atVerb(() => {
      const step = duration(every);
      const onName = options.on ?? this.#facts.roles.eventTime;
      if (onName === undefined) {
        const dropNote = roleDropNote(this.#facts, ["eventTime"]);
        return fail("E-ROLE", `resample() requires a time column, but no { on } option was passed and the frame has no eventTime role${dropNote ? ` (${dropNote})` : ""}.`, {
          suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
        });
      }
      const on = this.#has(onName);
      if (on.rt.kind !== "time" && on.rt.kind !== "date") fail("E-TYPE", `resample() requires a date or time column, but ${on.name} has type ${on.rt.text || "unknown"}.`);
      if (options.tz === undefined && on.rt.kind === "time" && (step.kind === "calendar" || BigInt(step.ns) >= DAY) && !on.rt.text.includes("'")) {
        fail("E-TYPE", `A resample step of 1 day or longer requires a time zone, but ${on.name} has none (S15).`, { suggestion: 'Pass a time zone, such as { tz: "UTC" }.' });
      }
      const fill = options.fill ?? "none";
      const { policy, stalenessCap } = fill !== null && typeof fill === "object" ? given(fill, "fill", "policy", "stalenessCap") : { policy: fill };
      if (policy === "none" && stalenessCap !== undefined) fail("E-TYPE", 'stalenessCap requires a fill policy other than "none".');
      const bucket: Bucket = Object.freeze({
        on: this.c[on.name]!.node,
        every: step,
        ...(options.tz === undefined ? {} : { tz: tzName(options.tz) }),
        label: choice(options.label ?? "left", "label", ...LABELS),
        fill: Object.freeze({ policy: choice(policy, "fill", ...FILLS), ...(stalenessCap === undefined ? {} : { stalenessCap: fixedDuration(stalenessCap) }) }),
      });
      const keyPairs = this.#names(options.by, "resample", 0).map((name) => [name, this.col(name)] as const);
      return Object.freeze({ agg: takes("agg", 1, (build: unknown) => this.#atVerb(() => this.#aggregate(keyPairs, build, false, bucket, { name: on.name, rt: bucketRt(on.rt, step, bucket.tz, false) }))) });
    });
  }

  /**
   * A first, last or ewm given no order takes the frame's event time and tie-break, written into the plan by the verb that takes
   * it (spec §8.5): an aggregation, and a projection, where it stands under a window. With no event time it has none, which is
   * E-ORDER where the plan compiles (S1).
   */
  #ordered(node: Node): Node {
    const { eventTime, tieBreakSeq, entityKeys } = this.#facts.roles;
    const eventNode = eventTime === undefined ? undefined : this.col(eventTime).node;
    const order = eventNode === undefined ? [] : Object.freeze([eventTime!, ...(tieBreakSeq === undefined ? [] : [tieBreakSeq])].map((name): SortKey => Object.freeze({ expr: this.col(name).node, dir: "asc", nulls: "last" })));
    const by = entityKeys === undefined ? [] : Object.freeze(entityKeys.map((name) => this.col(name).node));
    const eventTimeDrop = eventTime === undefined ? roleDropNote(this.#facts, ["eventTime"]) : undefined;
    return withOrder(node, order, by, eventNode, true, eventTimeDrop);
  }

  #aggregate(keys: readonly (readonly [string, Ex])[], build: unknown, dropNullKeys: boolean, bucket: Bucket | null = null, on?: Col, modifier?: "rollup" | "cube"): Fr {
    const made = this.#record(build, "agg");
    if (made.length === 0 && keys.length === 0 && !on) fail("E-TYPE", "agg needs at least one measure.");
    for (const [name, ex] of made) {
      if (!(ex instanceof Ex) || ex.grain !== "agg") fail("E-COMBO", `Measure ${name} must be an aggregate reduction.`);
    }
    if (modifier !== undefined) {
      for (const [kName, ex] of keys) {
        if (ex.rt.kind !== "any" && (!SCALAR_LIT.test(ex.rt.kind) || !ex.rt.text)) {
          const what = modifier === "rollup" ? "withRollup" : "withCube";
          fail("E-TYPE", `${what}() cannot null-fill non-scalar group key ${JSON.stringify(kName)} of type ${ex.rt.text || ex.rt.kind} (S8).`, {
            suggestion: `Group by scalar columns when using ${what}() (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).`,
          });
        }
      }
    }
    // A first, last or ewm given no order takes the frame's event time and tie-break, written into the plan here (spec §8.5).
    // A windowFunnel with omitted { on } takes the frame's event time role (decision 0193).
    const { eventTime, tieBreakSeq } = this.#facts.roles;
    const eventNode = eventTime === undefined ? undefined : this.col(eventTime).node;
    const eventTimeDrop = eventTime === undefined ? roleDropNote(this.#facts, ["eventTime"]) : undefined;
    const order = eventTime === undefined ? [] : [eventTime, ...(tieBreakSeq === undefined ? [] : [tieBreakSeq])].map((name): SortKey => Object.freeze({ expr: this.col(name).node, dir: "asc", nulls: "last" }));
    const frozenOrder = Object.freeze(order);
    const node: PlanNode = {
      kind: "aggregate",
      source: this.node,
      keys: Object.freeze(keys.map(([name, ex]): Named => [name, this.#ordered(closed(ex.node, `The group key ${name}`))])),
      bucket,
      measures: Object.freeze(made.map(([name, ex]): Named => {
        const measure = closed(ex.node, `The measure ${name}`);
        return [name, withOrder(measure, frozenOrder, [], eventNode, true, eventTimeDrop)];
      })),
      dropNullKeys,
      ...(modifier !== undefined ? { modifier } : {}),
    };
    const fill = bucket?.fill;
    const measureCols = made.map(([name, ex]): Col => {
      let rt = ex.rt;
      if (fill && fill.policy !== "none") {
        if ((fill.policy === "zero" || fill.policy === "linear") && rt.kind !== "any" && !isNumeric(rt)) {
          fail("E-TYPE", `fill: ${JSON.stringify(fill.policy)} needs numeric measures, and ${JSON.stringify(name)} is ${rt.text || rt.kind}.`, { suggestion: 'Use fill: "locf" or fill: "none" for non-numeric measures.' });
        }
        if (fill.policy === "linear") rt = nullable(t.Float64.rt, rt.nullable || fill.stalenessCap !== undefined);
        else if (fill.stalenessCap !== undefined) rt = nullable(rt, true);
      }
      return { name, rt };
    });
    const groupOrigin: GroupOrigin | undefined = bucket === null && keys.length > 0 && modifier === undefined
      ? Object.freeze({
          preAgg: this,
          keyNames: Object.freeze(keys.map(([name]) => name)),
          keyExprs: Object.freeze(keys.map(([, ex]) => ex)),
          measures: Object.freeze(made.map(([name, ex]) => Object.freeze([name, ex] as const))),
          dropNullKeys,
        })
      : undefined;
    const keyCols: Col[] = keys.map(([name, ex]) => ({
      name,
      rt: modifier !== undefined ? nullable(ex.rt, true) : ex.rt,
    }));
    return this.#make(node, [...(on ? [on] : []), ...keyCols, ...measureCols], [], undefined, undefined, groupOrigin);
  }

  /**
   * The rows whose value of `column` has text that matches `search` (spec §4.4): a prefix of it or inside it, in either case
   * by default, by character (S19). A string or an Enum, whose text is its label. A placeholder is matched as text, so it is a
   * `String` with no domain (S25); omitted, it takes the search away (S26). No search, no filter.
   */
  #searched(column: string, options: { search?: unknown; match?: unknown; ignoreCase?: unknown }, what: string): Fr {
    const { search, match = "prefix", ignoreCase = true } = options;
    if (match !== "prefix" && match !== "contains") fail("E-TYPE", `${what}({ match }) must be "prefix" or "contains", not ${String(match)}.`, { suggestion: 'Omit match to default to "prefix".' });
    if (typeof ignoreCase !== "boolean") fail("E-TYPE", `${what}({ ignoreCase }) must be a boolean.`, { suggestion: "Omit ignoreCase to default to case-insensitive matching." });
    if (search === undefined) {
      if (options.match !== undefined || options.ignoreCase !== undefined) {
        const opt = options.match !== undefined ? "match" : "ignoreCase";
        fail("E-TYPE", `${what}({ ${opt} }) only applies alongside search.`, { suggestion: "Pass search alongside match/ignoreCase, or remove the option." });
      }
      return this;
    }
    const value = this.c[this.#has(column).name]!;
    if (value.rt.kind !== "string" && value.rt.kind !== "enum") fail("E-TYPE", `${what}({ search }) requires a String or Enum column, but ${column} has type ${value.rt.text || value.rt.kind}.`, { suggestion: "Search a String or Enum column, or omit search." });
    let needle: Ex;
    if (typeof search === "string") needle = new Ex(lit(search, t.String.rt), "row", t.String.rt, false);
    else if (search instanceof Placeholder) {
      const node: Node = Object.freeze({ kind: "param", name: search.name, type: "String", ...(search.required ? {} : { optional: true as const }) });
      nodeType.set(node, t.String.rt);
      needle = new Ex(node, "row", t.String.rt, false);
    } else return fail("E-TYPE", `${what}({ search }) expects a string or an untyped parameter (S25).`, { suggestion: "Pass a string, param(name), or param.optional(name)." });
    const text = value.rt.kind === "enum" ? value.cast(t.String) : value;
    const lower = (of: Ex): Ex => (of as unknown as { str: { lower(): Ex } }).str.lower();
    return this.filter(stringTest(match === "prefix" ? "str.startsWith" : "str.contains", ignoreCase ? lower(text) : text, ignoreCase ? lower(needle) : needle));
  }

  /** One row per value with its row count, most frequent first (spec §4.4). */
  valueCounts(column: string, options: { order?: "count" | "value"; dropNull?: boolean; search?: unknown; match?: unknown; ignoreCase?: unknown } = {}): Fr {
    return this.#atVerb(() => {
      const key = this.#has(column);
      if (options.dropNull !== undefined && typeof options.dropNull !== "boolean") fail("E-TYPE", "valueCounts({ dropNull }) takes true or false.");
      const order = options.order === undefined ? "count" : choice(options.order, "valueCounts({ order })", "count", "value");
      const counted = this.#searched(column, options, "valueCounts").select(() => ({ value: this.c[key.name]! })).groupBy("value", { dropNull: options.dropNull === true }).agg(() => ({ count: count() }));
      return order === "value"
        ? counted.sortBy("value")
        : counted.sortBy({ by: "count", dir: "desc" }, "value");
    });
  }

  /** One row per distinct value, ordered by value, with no counts (spec §4.4, §12.2). */
  distinctValues(column: string, options: { dropNull?: boolean; search?: unknown; match?: unknown; ignoreCase?: unknown } = {}): Fr {
    return this.#atVerb(() => {
      const key = this.c[this.#has(column).name]!;
      if (options.dropNull !== undefined && typeof options.dropNull !== "boolean") fail("E-TYPE", "distinctValues({ dropNull }) takes true or false.");
      const searched = this.#searched(column, options, "distinctValues");
      const kept = options.dropNull ? searched.filter(key.notNull()) : searched;
      return kept.select(() => ({ value: key })).distinct().sortBy("value");
    });
  }

  // ---- two frames ------------------------------------------------------------
  /**
   * What `join` and `asofJoin` share: the other frame, the keys, and the names of the result (S9). Keys are
   * same-named columns and merge; another right column whose name the left has takes the suffix; a left join
   * makes every right column nullable; a name that still occurs twice is `E-DUPCOL`, where the namespace is made.
   */
  #pair<How extends string>(right: unknown, options: { on?: unknown; how?: unknown; suffix?: unknown } | undefined, what: string, min: number, ...hows: readonly How[]) {
    if (!(right instanceof Fr)) return fail("E-TYPE", `${what} takes a frame.`);
    const on = this.#names(options?.on, what, min);
    for (const key of on) {
      const [mine, theirs] = [this.#has(key).rt, right.#has(key).rt];
      if (!comparable(mine, theirs)) {
        // A pair S27 names cites it, with its fix, as a comparison does.
        const fix = castOneSide(mine, theirs);
        fail("E-TYPE", `Join key ${key} has incompatible types: ${irTypeText(mine)} on the left and ${irTypeText(theirs)} on the right${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
      }
    }
    const how = choice(options?.how ?? hows[0], "how", ...hows);
    const rightSuffix = options?.suffix ?? "_right";
    if (typeof rightSuffix !== "string" || illFormed(rightSuffix)) return fail("E-TYPE", "Join suffix must be a valid UTF-8 string.");
    const leftCols = how === "full"
      ? this.cols.map((c) => {
          if (!on.includes(c.name)) return { name: c.name, rt: outerRt(c.rt) };
          const rCol = right.cols.find((r) => r.name === c.name)!;
          const merged = fullKeyType(c.rt, rCol.rt);
          return { name: c.name, rt: typeof merged === "string" ? nullable(c.rt, c.rt.nullable || rCol.rt.nullable) : merged };
        })
      : this.cols;
    const added = how === "semi" || how === "anti" ? [] : right.cols.filter((c) => !on.includes(c.name)).map((c) => ({ name: c.name in this.c ? c.name + rightSuffix : c.name, rt: how === "left" || how === "full" ? outerRt(c.rt) : c.rt }));
    return { other: right, on: Object.freeze(on), how, rightSuffix, cols: how === "full" || added.length ? [...leftCols, ...added] : this.cols };
  }

  /** Parse single key, key array, `{ leftKey: rightKey }` map, or mixed array `["sym", { venue: "exchange" }]` (decision 0189). */
  #parseJoinOn(right: Fr, rawOn: unknown, what: string, min: number): [string, string][] {
    const mapped: [string, string][] = [];
    const addPair = (lk: unknown, rk: unknown): void => {
      mapped.push([this.#has(lk).name, right.#has(rk).name]);
    };
    if (rawOn === undefined) {
      if (min > 0) fail("E-TYPE", `${what} needs at least one column.`);
      return mapped;
    }
    if (typeof rawOn === "string") {
      addPair(rawOn, rawOn);
    } else if (Array.isArray(rawOn)) {
      for (const item of rawOn) {
        if (typeof item === "string") {
          addPair(item, item);
        } else if (item !== null && typeof item === "object" && !Array.isArray(item)) {
          const pairs = entries(item, what).filter(([, rk]) => rk !== undefined);
          if (pairs.length === 0) fail("E-TYPE", `${what} key map cannot be empty.`);
          for (const [lk, rk] of pairs) addPair(lk, rk);
        } else {
          fail("E-TYPE", `${what} on keys must be column names or { leftKey: rightKey } maps.`);
        }
      }
    } else if (rawOn !== null && typeof rawOn === "object") {
      const pairs = entries(rawOn, what).filter(([, rk]) => rk !== undefined);
      if (pairs.length === 0) fail("E-TYPE", `${what} needs at least one column.`);
      for (const [lk, rk] of pairs) addPair(lk, rk);
    } else {
      fail("E-TYPE", `${what} needs at least one column.`);
    }
    if (mapped.length < min) fail("E-TYPE", `${what} needs at least one column.`);
    unique(mapped.map(([lk]) => lk), what);
    unique(mapped.map(([, rk]) => rk), what);
    for (const [lk, rk] of mapped) {
      const [mine, theirs] = [this.#has(lk).rt, right.#has(rk).rt];
      if (!comparable(mine, theirs)) {
        const fix = castOneSide(mine, theirs);
        fail("E-TYPE", `Join key ${lk}${lk === rk ? "" : ` = ${rk}`} has incompatible types: ${mine.text} on the left and ${theirs.text} on the right${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
      }
    }
    return mapped;
  }

  /** Parse inline join `{ select }` picker into `[outName, rightSrcCol]` pairs (decision 0189). */
  #parseJoinSelect(right: Fr, rawSelect: unknown, what: string): readonly (readonly [string, string])[] {
    if (typeof rawSelect === "string") {
      const c = right.#has(rawSelect).name;
      return [[c, c]];
    }
    if (Array.isArray(rawSelect)) {
      const seen = new Set<string>();
      const out: [string, string][] = [];
      for (const item of rawSelect) {
        if (typeof item !== "string") fail("E-TYPE", `${what}({ select }) list entries must be right-side column names.`);
        const c = right.#has(item).name;
        if (seen.has(c)) fail("E-DUPCOL", `Duplicate column ${JSON.stringify(c)} in ${what}({ select }).`);
        seen.add(c);
        out.push([c, c]);
      }
      if (out.length === 0) fail("E-TYPE", `${what}({ select }) must select at least one right-side column.`);
      return out;
    }
    if (rawSelect !== null && typeof rawSelect === "object") {
      const out: [string, string][] = [];
      for (const [alias, src] of entries(rawSelect, `${what} select`)) {
        if (src === undefined) continue;
        const outName = userName(alias, `${what} select`);
        if (typeof src !== "string") fail("E-TYPE", `${what}({ select }) map values must be right-side column names.`);
        out.push([outName, right.#has(src).name]);
      }
      if (out.length === 0) fail("E-TYPE", `${what}({ select }) must select at least one right-side column.`);
      return out;
    }
    return fail("E-TYPE", `${what}({ select }) must be a column name, list of column names, or { alias: "rightCol" } map.`);
  }

  /** Wrap a `(left, right) => pred` or `(right) => pred` callback when right columns were renamed before joining. */
  #wrapRightCallback(
    right: Fr,
    rightNameToTarget: ReadonlyMap<string, string>,
    fn: unknown,
    what: string,
    twoArg: boolean,
  ): unknown {
    if (fn === undefined || rightNameToTarget.size === 0) return fn;
    const makeMappedRight = (renamedRightRow: Namespace): Namespace => {
      const mappedRight = Object.create(null) as Record<string, Ex>;
      const rightDicts = scopeDictionaries.get(renamedRightRow) ?? dictsOfSources(right.#sources, right.#dicts);
      for (const col of right.cols) {
        const targetName = rightNameToTarget.get(col.name) ?? col.name;
        const ex = new Ex(Object.freeze({ kind: "col", name: targetName, side: "right" }), "row", col.rt);
        if (rightDicts?.length) exprDictionaries.set(ex, rightDicts);
        mappedRight[col.name] = ex;
      }
      if (rightDicts?.length) scopeDictionaries.set(mappedRight, rightDicts);
      return Object.freeze(mappedRight);
    };
    return twoArg
      ? (leftRow: Namespace, renamedRightRow: Namespace) => call(fn, what, leftRow, makeMappedRight(renamedRightRow))
      : (renamedRightRow: Namespace) => call(fn, what, makeMappedRight(renamedRightRow));
  }

  /** Collect every right-side column referenced by a `where` or `validateMatch.valid` callback. */
  #collectRightRefs(right: Fr, fn: unknown, what: string, twoArg: boolean, out: Set<string>): void {
    if (fn === undefined) return;
    const joinSources = new Map(this.#sources);
    for (const [k, v] of right.#sources) joinSources.set(k, v);
    const joinDicts = dictsOfSources(joinSources, this.#dicts, right.#dicts);
    const rNs = namespace(right.cols, undefined, "right", joinDicts);
    const nodes: Node[] = [];
    if (twoArg) {
      const lNs = namespace(this.cols, undefined, "left", joinDicts);
      criteria(call(fn, what, lNs, rNs), nodes, JOINED);
    } else {
      criteria(call(fn, what, rNs), nodes);
    }
    const stack: unknown[] = [...nodes];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === null || typeof cur !== "object") continue;
      if (Array.isArray(cur)) { for (const x of cur) stack.push(x); continue; }
      const obj = cur as Record<string, unknown>;
      if (obj["kind"] === "subquery") continue;
      if (obj["kind"] === "col" && obj["side"] === "right" && typeof obj["name"] === "string") {
        out.add(obj["name"]);
        continue;
      }
      for (const v of Object.values(obj)) stack.push(v);
    }
  }

  /** Pick a fresh column name not colliding with `taken` or `left + suffix`. */
  #freshRightCol(base: string, taken: ReadonlySet<string>, rightSuffix: string): string {
    const clean = base.startsWith("_chdf_") ? `r_${base.slice(6)}` : base;
    let i = 0;
    let cand = `__jsel_${clean}`;
    while (taken.has(cand) || (cand in this.c) || (`${cand}${rightSuffix}` in this.c)) {
      cand = `__jsel_${clean}_${++i}`;
    }
    return cand;
  }

  /**
   * Apply inline `{ select }` right-column picking/aliasing around a join, crossJoin, or asofJoin (decision 0189).
   * Prunes unused right columns before the join (avoiding false opaque/collision failures), copies aliased join keys
   * before joining so outer-join NULL semantics hold (S8), and projects the final output columns cleanly.
   */
  #joinWithSelect(
    right: Fr,
    mapped: readonly (readonly [string, string])[],
    rightSuffix: string,
    rawSelect: unknown,
    what: string,
    extra: {
      readonly where?: unknown;
      readonly extraKeep?: readonly string[];
      readonly validateMatch?: { valid?: unknown; as?: unknown };
      readonly run: (workRight: Fr, preRename: ReadonlyMap<string, string>) => Fr;
    },
  ): Fr {
    const selected = this.#parseJoinSelect(right, rawSelect, what);
    const rightKeySet = new Set(mapped.map(([, rk]) => rk));
    const targetLeftKeys = new Set(mapped.map(([lk]) => lk));
    const leftNames = new Set(this.cols.map((c) => c.name));
    const finalNames = new Set(leftNames);
    const planned: { readonly finalName: string; readonly outName: string; readonly srcCol: string; joinSrc: string }[] = [];
    for (const [outName, srcCol] of selected) {
      const finalName = leftNames.has(outName) ? `${outName}${rightSuffix}` : outName;
      if (finalNames.has(finalName)) fail("E-DUPCOL", `Duplicate output column name ${JSON.stringify(finalName)}.`);
      finalNames.add(finalName);
      planned.push({ finalName, outName, srcCol, joinSrc: srcCol });
    }
    const statusAs = extra.validateMatch?.as;
    if (typeof statusAs === "string" && finalNames.has(statusAs)) {
      fail("E-DUPCOL", `Duplicate output column name ${JSON.stringify(statusAs)}.`);
    }

    const keepCols = new Set<string>();
    for (const [, rk] of mapped) keepCols.add(rk);
    for (const p of planned) keepCols.add(p.srcCol);
    for (const c of extra.extraKeep ?? []) keepCols.add(c);
    this.#collectRightRefs(right, extra.where, "where", true, keepCols);
    if (extra.validateMatch?.valid !== undefined) {
      this.#collectRightRefs(right, extra.validateMatch.valid, "valid", false, keepCols);
    }

    let workRight = right;
    if (right.cols.length > 0 && keepCols.size < right.cols.length) {
      const orderedKeep = keepCols.size > 0
        ? right.cols.map((c) => c.name).filter((n) => keepCols.has(n))
        : [(right.cols.find((c) => c.rt.kind !== "opaque") ?? right.cols[0]!).name];
      if (orderedKeep.length > 0 && orderedKeep.length < right.cols.length) {
        workRight = right.select(...orderedKeep);
      }
    }

    const workTaken = new Set(workRight.cols.map((c) => c.name));
    const assignCopies: Record<string, Ex> = {};
    let hasCopies = false;
    for (const p of planned) {
      if (rightKeySet.has(p.srcCol)) {
        const copyName = this.#freshRightCol(p.outName, workTaken, rightSuffix);
        workTaken.add(copyName);
        assignCopies[copyName] = workRight.col(p.srcCol);
        p.joinSrc = copyName;
        hasCopies = true;
      }
    }
    if (hasCopies) workRight = workRight.assign(assignCopies);

    // Rename any non-key column on workRight that would collide fatally (`col` and `col + suffix` both in left) during intermediate join.
    const preRename = new Map<string, string>();
    const preRenameObj: Record<string, string> = {};
    for (const col of workRight.cols) {
      if (rightKeySet.has(col.name)) continue;
      const effectiveInLeft = (col.name in this.c) || targetLeftKeys.has(col.name);
      if (effectiveInLeft && (`${col.name}${rightSuffix}` in this.c)) {
        const fresh = this.#freshRightCol(col.name, workTaken, rightSuffix);
        workTaken.add(fresh);
        preRename.set(col.name, fresh);
        preRenameObj[col.name] = fresh;
      }
    }
    if (preRename.size > 0) {
      workRight = workRight.rename(preRenameObj);
      for (const p of planned) {
        const moved = preRename.get(p.joinSrc);
        if (moved !== undefined) p.joinSrc = moved;
      }
    }

    const joined = extra.run(workRight, preRename);
    if (this.cols.length === 0) {
      const renameOut: Record<string, string> = {};
      let hasRename = false;
      for (const p of planned) {
        const joinedName = (p.joinSrc in this.c) || targetLeftKeys.has(p.joinSrc) ? `${p.joinSrc}${rightSuffix}` : p.joinSrc;
        if (joinedName !== p.finalName) {
          renameOut[joinedName] = p.finalName;
          hasRename = true;
        }
      }
      return hasRename ? joined.rename(renameOut) : joined;
    }
    const expectedNames = [
      ...this.cols.map((c) => c.name),
      ...planned.map((p) => p.finalName),
      ...(typeof statusAs === "string" ? [statusAs] : []),
    ];
    if (joined.cols.length === expectedNames.length && joined.cols.every((c, i) => c.name === expectedNames[i])) {
      return joined;
    }

    const selRecord: Record<string, string> = {};
    for (const lc of this.cols) selRecord[lc.name] = lc.name;
    for (const p of planned) {
      const joinedName = (p.joinSrc in this.c) || targetLeftKeys.has(p.joinSrc) ? `${p.joinSrc}${rightSuffix}` : p.joinSrc;
      selRecord[p.finalName] = joinedName;
    }
    if (typeof statusAs === "string") selRecord[statusAs] = statusAs;
    return joined.select(selRecord);
  }

  /** Rename right-side mapped join keys to match left-side key names (S9, decisions 0080, 0189). */
  #remapRightForOn(
    right: Fr,
    mapped: readonly (readonly [string, string])[],
    rightSuffix: string,
    filtering: boolean,
  ): { readonly renamedRight: Fr; readonly rightNameToTarget: ReadonlyMap<string, string> } {
    const rightKeySet = new Set(mapped.map(([, rk]) => rk));
    const targetLeftKeys = new Set(mapped.map(([lk]) => lk));
    const renameMap: Record<string, string> = {};
    const rightNameToTarget = new Map<string, string>();
    for (const [lk, rk] of mapped) {
      if (rk !== lk) {
        renameMap[rk] = lk;
        rightNameToTarget.set(rk, lk);
      }
    }
    for (const col of right.cols) {
      if (!rightKeySet.has(col.name) && targetLeftKeys.has(col.name)) {
        let moved = `${col.name}${rightSuffix}`;
        if (filtering) {
          const taken = new Set([...right.cols.map((c) => c.name), ...targetLeftKeys, ...Object.values(renameMap)]);
          while (taken.has(moved)) moved += "_";
        } else if (moved in this.c) {
          fail("E-DUPCOL", `Duplicate output column name ${JSON.stringify(moved)}.`);
        }
        renameMap[col.name] = moved;
        rightNameToTarget.set(col.name, moved);
      }
    }
    const renamedRight = Object.keys(renameMap).length ? right.rename(renameMap) : right;
    return { renamedRight, rightNameToTarget };
  }

  join(right: unknown, options: { on?: unknown; how?: unknown; where?: unknown; suffix?: unknown; nullsEqual?: unknown; expect?: unknown; validate?: unknown; knownAt?: unknown; recordedAt?: unknown; select?: unknown }): Fr {
    return this.#atVerb(() => {
      if (options?.knownAt !== undefined && options.knownAt !== "later") fail("E-TYPE", 'join({ knownAt }) only accepts "later".');
      if (options?.recordedAt !== undefined && options.recordedAt !== "later") fail("E-TYPE", 'join({ recordedAt }) only accepts "later".');
      if (!(right instanceof Fr)) return fail("E-TYPE", "join takes a frame.");
      const how = choice(options?.how ?? JOINS[0], "how", ...JOINS);
      const rightSuffix = options?.suffix ?? "_right";
      if (typeof rightSuffix !== "string" || illFormed(rightSuffix)) return fail("E-TYPE", "Join suffix must be a valid UTF-8 string.");
      if (options?.select !== undefined) {
        if (how === "semi" || how === "anti") {
          fail("E-TYPE", `join({ how: ${JSON.stringify(how)}, select }) is not supported: ${how} joins return only left-side columns.`);
        }
        const mapped = this.#parseJoinOn(right, options.on, "join", 1);
        const extraKeep: string[] = [];
        if (options.knownAt === "later" && right.#facts.roles.knownAt) extraKeep.push(right.#facts.roles.knownAt.column);
        if (options.recordedAt === "later" && right.#facts.roles.recordedAt) extraKeep.push(right.#facts.roles.recordedAt.column);
        return this.#joinWithSelect(right, mapped, rightSuffix, options.select, "join", {
          where: options.where,
          extraKeep,
          run: (workRight, preRename) => {
            const { select: _sel, ...rest } = options;
            return this.join(workRight, { ...rest, where: this.#wrapRightCallback(right, preRename, options.where, "where", true) });
          },
        });
      }
      // Mapped-key or mixed-array join sugar: `{ leftKey: "rightKey" }` / `["sym", { venue: "exchange" }]` (§3.1 rule 7, decisions 0080, 0189).
      const hasMappedOn =
        options !== undefined &&
        options.on !== null &&
        typeof options.on === "object" &&
        (!Array.isArray(options.on) || options.on.some((item) => typeof item !== "string"));
      if (hasMappedOn) {
        const mapped = this.#parseJoinOn(right, options.on, "join", 1);
        const filtering = how === "semi" || how === "anti";
        const { renamedRight, rightNameToTarget } = this.#remapRightForOn(right, mapped, rightSuffix, filtering);
        const wrappedWhere = this.#wrapRightCallback(right, rightNameToTarget, options.where, "where", true);
        return this.join(renamedRight, { ...options, on: mapped.map(([lk]) => lk), where: wrappedWhere });
      }
      const { other, on, cols } = this.#pair(right, options, "join", 1, ...JOINS);
      const kaLater = options.knownAt === "later" ? this.#later(other, how, "knownAt") : undefined;
      const recLater = options.recordedAt === "later"
        ? this.#later(other, how, "recordedAt", kaLater && this.#facts.roles.knownAt!.column === this.#facts.roles.recordedAt?.column ? kaLater.rt : undefined)
        : undefined;
      const knownAt = kaLater?.pair;
      const recordedAt = recLater?.pair;
      const outCols = (kaLater || recLater)
        ? cols.map((c, i) => {
            if (i >= this.cols.length) return c;
            let rt = c.rt;
            if (kaLater && c.name === kaLater.pair[0]) rt = kaLater.rt;
            if (recLater && c.name === recLater.pair[0]) rt = recLater.rt;
            return rt === c.rt ? c : { ...c, rt };
          })
        : cols;
      const where: Node[] = [];
      if (options.where !== undefined) {
        const joinSources = new Map(this.#sources);
        for (const [k, v] of other.#sources) joinSources.set(k, v);
        const joinDicts = dictsOfSources(joinSources, this.#dicts, other.#dicts);
        criteria(call(options.where, "where", namespace(this.cols, undefined, "left", joinDicts), namespace(other.cols, undefined, "right", joinDicts)), where, JOINED);
      }
      const node: PlanNode = {
        kind: "join",
        how,
        left: this.node,
        right: other.node,
        on,
        where: Object.freeze(where),
        nullsEqual: choice(options.nullsEqual ?? false, "nullsEqual", ...FLAGS),
        expect: choice(options.expect ?? "m:m", "expect", ...CARDINALITIES),
        validate: choice(options.validate ?? false, "validate", ...FLAGS),
        rightSuffix,
        ...(knownAt ? { knownAt } : {}),
        ...(recordedAt ? { recordedAt } : {}),
      };
      return this.#make(node, outCols, [other]);
    });
  }

  /** Sugar for `join(right, { ...options, how: "left" })` (§3.1 rule 7, decision 0080). */
  leftJoin(right: unknown, options: Record<string, unknown>): Fr {
    return this.#atVerb(() => this.join(right, { ...given(options, "leftJoin", "on", "where", "suffix", "nullsEqual", "expect", "validate", "knownAt", "recordedAt", "select"), how: "left" }));
  }

  /** Sugar for `join(right, { ...options, how: "full" })` (§3.1 rule 7, decision 0189). */
  fullJoin(right: unknown, options: Record<string, unknown>): Fr {
    return this.#atVerb(() => this.join(right, { ...given(options, "fullJoin", "on", "where", "suffix", "nullsEqual", "expect", "validate", "select"), how: "full" }));
  }

  /** Cartesian product (`CROSS JOIN`) with optional `where`, `suffix`, and inline right-column `select` (decision 0189). */
  crossJoin(right: unknown, options?: { where?: unknown; suffix?: unknown; select?: unknown }): Fr {
    return this.#atVerb(() => {
      if (!(right instanceof Fr)) return fail("E-TYPE", "crossJoin takes a frame.");
      const opts = options === undefined ? {} : given(options, "crossJoin", "where", "suffix", "select");
      const rightSuffix = opts["suffix"] ?? "_right";
      if (typeof rightSuffix !== "string" || illFormed(rightSuffix)) return fail("E-TYPE", "Join suffix must be a valid UTF-8 string.");
      if (opts["select"] !== undefined) {
        return this.#joinWithSelect(right, [], rightSuffix, opts["select"], "crossJoin", {
          where: opts["where"],
          run: (workRight, preRename) =>
            this.crossJoin(workRight, {
              ...(opts["where"] !== undefined ? { where: this.#wrapRightCallback(right, preRename, opts["where"], "where", true) } : {}),
              suffix: rightSuffix,
            }),
        });
      }
      const added = right.cols.map((c) => ({ name: c.name in this.c ? c.name + rightSuffix : c.name, rt: c.rt }));
      const outCols = added.length ? [...this.cols, ...added] : this.cols;
      const where: Node[] = [];
      if (opts["where"] !== undefined) {
        const joinSources = new Map(this.#sources);
        for (const [k, v] of right.#sources) joinSources.set(k, v);
        const joinDicts = dictsOfSources(joinSources, this.#dicts, right.#dicts);
        criteria(call(opts["where"], "where", namespace(this.cols, undefined, "left", joinDicts), namespace(right.cols, undefined, "right", joinDicts)), where, JOINED);
      }
      const node: PlanNode = {
        kind: "join",
        how: "cross",
        left: this.node,
        right: right.node,
        on: Object.freeze([]),
        where: Object.freeze(where),
        nullsEqual: false,
        expect: "m:m",
        validate: false,
        rightSuffix,
      };
      return this.#make(node, outCols, [right]);
    });
  }

  /** Sugar for `join(right, { ...options, how: "semi" })` (§3.1 rule 7, decision 0080). */
  semiJoin(right: unknown, options: Record<string, unknown>): Fr {
    return this.#atVerb(() => this.join(right, { ...given(options, "semiJoin", "on", "where", "nullsEqual", "expect", "validate"), how: "semi" }));
  }

  /** Sugar for `join(right, { ...options, how: "anti" })` (§3.1 rule 7, decision 0080). */
  antiJoin(right: unknown, options: Record<string, unknown>): Fr {
    return this.#atVerb(() => this.join(right, { ...given(options, "antiJoin", "on", "where", "nullsEqual", "expect", "validate"), how: "anti" }));
  }

  /** Join a remote/local frame with in-memory local data via an external temporary table (ADR 0247). */
  joinLocal(localData: unknown, on: unknown, options?: Record<string, unknown>): Fr {
    return this.#atVerb(() => joinLocalImpl(this, localData, on, options));
  }

  /**
   * `join({ knownAt: "later" })` / `join({ recordedAt: "later" })` (§8.1, decisions 0057, 0062, and 0159):
   * the declared timestamp columns of the two sides, which must both be there and of one type, NULL or not alike.
   * A semi join's row is available at its earliest/aggregable match, and an anti join's row has nothing beside it: neither takes it.
   */
  #later(other: Fr, how: string, role: "knownAt" | "recordedAt" = "knownAt", leftRt?: RType): { readonly pair: readonly [string, string]; readonly rt: RType } {
    const meanwhile = `Omit ${role} to drop the role on join (reported in roles().dropped) and re-declare it afterward with withRoles().`;
    if (how !== "inner" && how !== "left") {
      const why =
        how === "semi"
          ? role === "knownAt"
            ? "A semi join row's availability is the earliest matching right row (requires aggregation)"
            : "A semi join row's recording time depends on the matching right rows (requires aggregation)"
          : how === "full"
            ? `An unmatched right row in a full join has no left ${role} timestamp`
            : `An anti join carries no right-side row, so left-side ${role} is already unchanged`;
      fail("E-ROLE", `join({ ${role}: "later" }) only supports inner and left joins. ${why}.`, { suggestion: meanwhile });
    }
    const [mine, theirs] = [this.#facts.roles, other.#facts.roles];
    for (const [side, facts] of [["left", this.#facts], ["right", other.#facts]] as const) {
      const roles = facts.roles;
      const r = roles[role];
      if (!r) {
        const dropNote = roleDropNote(facts, [role]);
        fail("E-ROLE", `join({ ${role}: "later" }) requires a ${role} column on both sides, but the ${side} side has ${role === "knownAt" && roles.assumedLag ? "only an assumedLag (no timestamp column)" : `no ${role} role`}${dropNote ? ` (${dropNote})` : ""}.`, { suggestion: `Declare one on the ${side} side with withRoles({ ${role}: { column } }). ${meanwhile}` });
      }
      if (r.offset) fail("E-ROLE", `join({ ${role}: "later" }) requires a direct timestamp column on each side, but the ${side} side's ${role} is ${JSON.stringify(r.column)} plus a bucket offset.`, { suggestion: `Resample with label: "right", or assign the bucket end timestamp and declare it with withRoles({ ${role}: { column } }). ${meanwhile}` });
    }
    const pair = Object.freeze([mine[role]!.column, theirs[role]!.column] as const);
    const [a, b] = [leftRt ?? this.#has(pair[0]).rt, other.#has(pair[1]).rt];
    const promoted = laterClockType(a, b);
    if (typeof promoted === "string") {
      fail("E-TYPE", `join({ ${role}: "later" }) requires compatible ${role} types: ${promoted}.`, {
        suggestion: `Cast one side's ${role} column to a compatible type in a shared timezone before joining.`,
      });
    }
    return { pair, rt: promoted };
  }

  asofJoin(
    right: unknown,
    options?: { on?: unknown; time?: unknown; how?: unknown; direction?: unknown; allowExact?: unknown; tolerance?: unknown; tieBreak?: unknown; validateMatch?: { valid?: unknown; as?: unknown }; recordedAt?: unknown; suffix?: unknown; select?: unknown },
  ): Fr {
    return this.#atVerb(() => {
      if (!(right instanceof Fr)) return fail("E-TYPE", "asofJoin takes a frame.");
      const opts = options ?? {};
      const rightSuffix = opts.suffix ?? "_right";
      if (typeof rightSuffix !== "string" || illFormed(rightSuffix)) return fail("E-TYPE", "Join suffix must be a valid UTF-8 string.");
      const mapped = this.#parseJoinOn(right, opts.on, "asofJoin", 0);
      let leftTimeArg: unknown;
      let rightTimeArg: unknown;
      if (opts.time === undefined) {
        const lRole = this.#facts.roles.eventTime;
        const rRole = right.#facts.roles.eventTime;
        if (lRole === undefined || rRole === undefined) {
          const which =
            lRole === undefined && rRole === undefined
              ? "neither the left nor the right frame has an eventTime role"
              : lRole === undefined
                ? "the left frame has no eventTime role"
                : "the right frame has no eventTime role";
          const notes = [
            lRole === undefined ? roleDropNote(this.#facts, ["eventTime"]) : undefined,
            rRole === undefined ? roleDropNote(right.#facts, ["eventTime"]) : undefined,
          ].filter((n): n is string => n !== undefined);
          return fail("E-ROLE", `asofJoin() requires time columns on both sides, but no { time } option was passed and ${which}${notes.length ? ` (${notes.join("; ")})` : ""}.`, {
            suggestion: 'Pass time: "col" or time: [leftCol, rightCol], or declare eventTime on both frames with withRoles({ eventTime: column }).',
          });
        }
        leftTimeArg = lRole;
        rightTimeArg = rRole;
      } else if (typeof opts.time === "string") {
        leftTimeArg = opts.time;
        rightTimeArg = opts.time;
      } else if (Array.isArray(opts.time) && opts.time.length === 2) {
        [leftTimeArg, rightTimeArg] = opts.time;
      } else {
        return fail("E-TYPE", 'asofJoin() requires time: "col" or [leftCol, rightCol] with comparable date or time columns (S20).');
      }
      const [minePre, theirsPre] = [this.#has(leftTimeArg), right.#has(rightTimeArg)];
      if (!/time|date|any/.test(minePre.rt.kind) || !comparable(minePre.rt, theirsPre.rt)) {
        return fail("E-TYPE", 'asofJoin() requires time: "col" or [leftCol, rightCol] with comparable date or time columns (S20).');
      }
      // Role- and proof-defaulted tieBreak when omitted (decision 0189, L-07): proved uniqueness, tieBreakSeq, or "unique" if right's uniqueOrder/uniqueKeys covers (on, rightTime).
      let resolvedTieBreak: unknown = opts.tieBreak;
      if (resolvedTieBreak === undefined) {
        const rr = right.#facts.roles;
        const rKeySet = new Set(mapped.map(([, rk]) => rk));
        const rCoverCols = new Set([...rKeySet, theirsPre.name, ...right.#facts.pinned]);
        const rightProvedUnique = right.#proof.unique.some((u) => u.verdict === "proved" && u.keys.every((k) => rCoverCols.has(k)));
        if (rightProvedUnique) {
          resolvedTieBreak = "unique";
        } else if (rr.tieBreakSeq !== undefined) {
          resolvedTieBreak = rr.tieBreakSeq;
        } else if (
          rr.uniqueOrder === true &&
          !right.#facts.inferred.has("uniqueOrder") &&
          rr.eventTime === theirsPre.name &&
          (rr.entityKeys ?? []).every((k) => rKeySet.has(k) || right.#facts.pinned.has(k))
        ) {
          resolvedTieBreak = "unique";
        } else if (
          rr.uniqueKeys === true &&
          !right.#facts.inferred.has("uniqueKeys") &&
          (rr.entityKeys?.length ?? 0) > 0 &&
          rr.entityKeys!.every((k) => rKeySet.has(k) || right.#facts.pinned.has(k))
        ) {
          resolvedTieBreak = "unique";
        } else {
          fail("E-TYPE", "asofJoin() requires tieBreak (or a right frame with proved uniqueness, tieBreakSeq, or matching uniqueOrder role).", {
            suggestion: 'Pass tieBreak: "col" or "unique", or declare tieBreakSeq / uniqueOrder on the right frame.',
          });
        }
      }

      const remapTieBreak = (tb: unknown, map: ReadonlyMap<string, string>): unknown => {
        if (tb === undefined || tb === "unique" || map.size === 0) return tb;
        const remapOne = (item: unknown): unknown => {
          if (typeof item === "string") return map.get(item) ?? item;
          if (item !== null && typeof item === "object" && !isEx(item)) {
            const obj = item as Record<string, unknown>;
            if (typeof obj["by"] === "string") {
              const mv = map.get(obj["by"]);
              if (mv !== undefined) return { ...obj, by: mv };
            }
          }
          return item;
        };
        return Array.isArray(tb) ? tb.map(remapOne) : remapOne(tb);
      };
      const remapRecordedAt = (rec: unknown, map: ReadonlyMap<string, string>): unknown => {
        if (rec === undefined || map.size === 0) return rec;
        if (Array.isArray(rec)) return rec.length === 2 && typeof rec[1] === "string" ? [rec[0], map.get(rec[1]) ?? rec[1]] : rec;
        if (rec !== null && typeof rec === "object") {
          const obj = rec as Record<string, unknown>;
          if (typeof obj["right"] === "string") {
            const mv = map.get(obj["right"]);
            if (mv !== undefined) return { ...obj, right: mv };
          }
        }
        return rec;
      };

      if (opts.select !== undefined) {
        const extraKeep: string[] = [theirsPre.name];
        if (resolvedTieBreak !== "unique") {
          for (const item of list(resolvedTieBreak)) {
            if (typeof item === "string") extraKeep.push(item);
            else if (item !== null && typeof item === "object" && !isEx(item) && typeof (item as { by?: unknown }).by === "string") {
              extraKeep.push((item as { by: string }).by);
            }
          }
        }
        if (opts.recordedAt !== undefined) {
          if (Array.isArray(opts.recordedAt) && typeof opts.recordedAt[1] === "string") extraKeep.push(opts.recordedAt[1]);
          else if (opts.recordedAt !== null && typeof opts.recordedAt === "object" && typeof (opts.recordedAt as { right?: unknown }).right === "string") {
            extraKeep.push((opts.recordedAt as { right: string }).right);
          }
        }
        return this.#joinWithSelect(right, mapped, rightSuffix, opts.select, "asofJoin", {
          extraKeep,
          validateMatch: opts.validateMatch,
          run: (workRight, preRename) => {
            const { select: _sel, ...rest } = opts;
            const nextTime: [string, string] = [minePre.name, preRename.get(theirsPre.name) ?? theirsPre.name];
            const nextVm = opts.validateMatch !== undefined
              ? { ...opts.validateMatch, valid: this.#wrapRightCallback(right, preRename, opts.validateMatch.valid, "valid", false) }
              : undefined;
            return this.asofJoin(workRight, {
              ...rest,
              time: nextTime,
              tieBreak: remapTieBreak(resolvedTieBreak, preRename),
              ...(nextVm !== undefined ? { validateMatch: nextVm } : {}),
              ...(opts.recordedAt !== undefined ? { recordedAt: remapRecordedAt(opts.recordedAt, preRename) } : {}),
            });
          },
        });
      }

      const hasMappedOn =
        opts.on !== undefined &&
        opts.on !== null &&
        typeof opts.on === "object" &&
        (!Array.isArray(opts.on) || opts.on.some((item) => typeof item !== "string"));
      if (hasMappedOn) {
        const { renamedRight, rightNameToTarget } = this.#remapRightForOn(right, mapped, rightSuffix, false);
        const nextTime: [string, string] = [minePre.name, rightNameToTarget.get(theirsPre.name) ?? theirsPre.name];
        const nextVm = opts.validateMatch !== undefined
          ? { ...opts.validateMatch, valid: this.#wrapRightCallback(right, rightNameToTarget, opts.validateMatch.valid, "valid", false) }
          : undefined;
        return this.asofJoin(renamedRight, {
          ...opts,
          on: mapped.map(([lk]) => lk),
          time: nextTime,
          tieBreak: remapTieBreak(resolvedTieBreak, rightNameToTarget),
          ...(nextVm !== undefined ? { validateMatch: nextVm } : {}),
          ...(opts.recordedAt !== undefined ? { recordedAt: remapRecordedAt(opts.recordedAt, rightNameToTarget) } : {}),
        });
      }

      const { other, on, how, cols } = this.#pair(right, opts, "asofJoin", 0, ...ASOF_JOINS);
      const [mine, theirs] = [minePre, theirsPre];
      // The right row as the join sees it: what orders it and what validates it are references to the right side.
      const asofSources = new Map(this.#sources);
      for (const [k, v] of other.#sources) asofSources.set(k, v);
      const sided = namespace(other.cols, undefined, "right", dictsOfSources(asofSources, this.#dicts, other.#dicts));
      let tieBreak: "unique" | readonly SortKey[];
      if (resolvedTieBreak === "unique") {
        tieBreak = "unique";
      } else {
        const rawTb = list(resolvedTieBreak);
        if (!rawTb.length) fail("E-TYPE", "tieBreak needs at least one column.");
        const seenTb = new Set<string>();
        tieBreak = Object.freeze(
          rawTb.map((item) => {
            const spec = item !== null && typeof item === "object" && !isEx(item) ? (item as { by?: unknown; collate?: unknown }) : undefined;
            return sortKey(item, (by) => {
              if (typeof by !== "string") {
                fail("E-TYPE", "asofJoin() tieBreak entries must be right-side column names or sort-key specs.");
              }
              const col = other.#has(by);
              if (seenTb.has(col.name)) fail("E-DUPCOL", `tieBreak names ${JSON.stringify(col.name)} twice.`);
              seenTb.add(col.name);
              if (spec?.collate !== undefined && col.rt.kind !== "string" && col.rt.kind !== "any") {
                fail("E-TYPE", `collate (${JSON.stringify(spec.collate)}) requires a String sort key, not ${col.rt.text || col.rt.kind} (S19).`);
              }
              return sided[col.name]?.node ?? Object.freeze({ kind: "col", name: col.name, side: "right" });
            });
          }),
        );
      }
      const status: Col[] = [];
      let validate: { valid: Node; statusAs: string } | null = null;
      if (opts.validateMatch !== undefined) {
        given(opts.validateMatch, "validateMatch", "valid", "as");
        const valid: Node[] = [];
        criteria(call(opts.validateMatch?.valid, "valid", sided), valid);
        if (valid.length !== 1) fail("E-TYPE", "validateMatch.valid must return a single boolean predicate.");
        validate = Object.freeze({ valid: valid[0]!, statusAs: userName(opts.validateMatch?.as, "validateMatch") });
        status.push({ name: validate.statusAs, rt: STATUS });
      }
      let recordedAt: PlanNode extends infer _P ? Extract<PlanNode, { kind: "asofJoin" }>["recordedAt"] : never;
      if (opts.recordedAt !== undefined) {
        if (Array.isArray(opts.recordedAt)) {
          if (opts.recordedAt.length !== 2) fail("E-TYPE", "asofJoin() recordedAt tuple must be [leftCol, rightCol].");
          const [lRec, rRec] = [this.#has(opts.recordedAt[0]), other.#has(opts.recordedAt[1])];
          if (!/time|date|any/.test(lRec.rt.kind) || !comparable(lRec.rt, rRec.rt)) {
            return fail("E-TYPE", "asofJoin() recordedAt requires comparable date or time columns.");
          }
          recordedAt = Object.freeze({ left: lRec.name, right: rRec.name, allowExact: true });
        } else if (typeof opts.recordedAt === "object" && opts.recordedAt !== null) {
          const spec = given(opts.recordedAt, "asofJoin recordedAt", "left", "right", "cutoff", "allowExact") as {
            left?: unknown;
            right?: unknown;
            cutoff?: unknown;
            allowExact?: unknown;
          };
          const allowExactRec = choice(spec.allowExact ?? true, "recordedAt.allowExact", ...FLAGS);
          const hasLeft = spec.left !== undefined;
          const hasCutoff = spec.cutoff !== undefined;
          if (hasLeft === hasCutoff) fail("E-TYPE", "asofJoin() recordedAt must specify either left or cutoff, not both.");
          const rRec = other.#has(spec.right);
          if (!/time|date|any/.test(rRec.rt.kind)) {
            fail("E-TYPE", `asofJoin() recordedAt column ${JSON.stringify(rRec.name)} must be a date or time column, not ${rRec.rt.text || rRec.rt.kind}.`);
          }
          if (hasLeft) {
            const lRec = this.#has(spec.left);
            if (!/time|date|any/.test(lRec.rt.kind) || !comparable(lRec.rt, rRec.rt)) {
              return fail("E-TYPE", "asofJoin() recordedAt requires comparable date or time columns.");
            }
            recordedAt = Object.freeze({ left: lRec.name, right: rRec.name, allowExact: allowExactRec });
          } else {
            if (spec.cutoff === null || spec.cutoff === undefined) {
              fail("E-TYPE", "asofJoin() recordedAt cutoff cannot be null or undefined.");
            }
            if (spec.cutoff instanceof Placeholder && !spec.cutoff.required) {
              fail("E-PARAM", `Optional parameter ${JSON.stringify(spec.cutoff.name)} can only be used inside a filter predicate that can be omitted (S26).`);
            }
            const cutoffTarget =
              spec.cutoff instanceof Ex || spec.cutoff instanceof Placeholder || rRec.rt.kind !== "any"
                ? spec.cutoff
                : typeof spec.cutoff === "string" && /^\d{4}-\d{2}-\d{2}$/.test(spec.cutoff)
                  ? new Ex(lit(spec.cutoff, t.Date.rt), "row", t.Date.rt)
                  : new Ex(lit(spec.cutoff, INSTANT), "row", INSTANT);
            const rRecExpr = sided[rRec.name] ?? new Ex(Object.freeze({ kind: "col", name: rRec.name, side: "right" }), "row", rRec.rt);
            const cmp = allowExactRec ? rRecExpr.le(cutoffTarget) : rRecExpr.lt(cutoffTarget);
            const cutoffNode = closed((cmp.node as Extract<Node, { kind: "bin" }>).rhs, "asofJoin recordedAt.cutoff");
            const todo: unknown[] = [cutoffNode];
            while (todo.length) {
              const part = todo.pop();
              if (part === null || typeof part !== "object") continue;
              const k = (part as { kind?: unknown }).kind;
              if (k === "lit" && (part as { value?: unknown }).value === null) {
                fail("E-TYPE", "asofJoin() recordedAt cutoff cannot be null.");
              }
              if (k === "param" && (part as { optional?: unknown }).optional) {
                fail("E-PARAM", `Optional parameter ${JSON.stringify((part as { name?: string }).name)} can only be used inside a filter predicate that can be omitted (S26).`);
              }
              if (k === "col" || k === "agg" || k === "window" || k === "shift" || k === "aggCall" || k === "subquery" || k === "var" || k === "lambda") {
                fail("E-TYPE", "asofJoin() recordedAt cutoff must be a constant temporal literal, relative time, or parameter (not a column, aggregate, window, or subquery).");
              }
              for (const inner of Array.isArray(part) ? part : Object.values(part)) todo.push(inner);
            }
            recordedAt = Object.freeze({ right: rRec.name, cutoff: cutoffNode, allowExact: allowExactRec });
          }
        } else {
          fail("E-TYPE", "asofJoin() recordedAt must be [leftCol, rightCol], { left, right, allowExact? }, or { right, cutoff, allowExact? }.");
        }
      }
      const node: PlanNode = {
        kind: "asofJoin",
        how,
        left: this.node,
        right: other.node,
        on,
        time: Object.freeze([mine.name, theirs.name] as const),
        direction: choice(opts.direction ?? "backward", "direction", ...DIRECTIONS),
        allowExact: choice(opts.allowExact ?? true, "allowExact", ...FLAGS),
        tolerance: opts.tolerance === undefined ? null : fixedDuration(opts.tolerance),
        tieBreak,
        validate,
        ...(recordedAt ? { recordedAt } : {}),
        rightSuffix,
      };
      return this.#make(node, status.length ? [...cols, ...status] : cols, [other]);
    });
  }

  /** The rows of every frame. The schemas match by name and type, and the result has this frame's (spec §5.2). */
  union(...others: readonly unknown[]): Fr {
    return this.#atVerb(() => {
      if (!others.length) return this;
      for (const other of others) {
        const same = (col: Col): boolean => {
          const rt = (other as Fr).c[col.name]?.rt;
          return rt !== undefined && rt.kind === col.rt.kind && rt.text === col.rt.text && rt.nullable === col.rt.nullable;
        };
        if (!(other instanceof Fr) || other.cols.length !== this.cols.length || !this.cols.every(same)) fail("E-TYPE", "union() requires frames with matching schemas (same column names, types, and nullability).");
      }
      return this.#make({ kind: "union", inputs: Object.freeze([this.node, ...(others as Fr[]).map((other) => other.node)]) }, this.cols, others as Fr[]);
    });
  }

  /** Schema-widening `UNION ALL` aligning columns by name in first-seen order (`allowMissing` defaults to `true`, decision 0178). */
  unionByName(...args: readonly unknown[]): Fr {
    return this.#atVerb(() => {
      let allowMissing = true;
      let rest = args;
      if (args.length > 0) {
        const last = args[args.length - 1];
        if (last !== null && typeof last === "object" && !Array.isArray(last) && !(last instanceof Fr)) {
          const opts = given(last, "unionByName", "allowMissing");
          if (opts["allowMissing"] !== undefined) allowMissing = choice(opts["allowMissing"], "allowMissing", ...FLAGS) as boolean;
          rest = args.slice(0, -1);
        }
      }
      if (!rest.length) return this;
      for (const other of rest) {
        if (!(other instanceof Fr)) fail("E-TYPE", "unionByName() takes frames.");
      }
      const others = rest as Fr[];
      const cols = resolveUnionSchema([this, ...others].map((f) => f.cols), allowMissing);
      const node: PlanNode = {
        kind: "union",
        inputs: Object.freeze([this.node, ...others.map((other) => other.node)]),
        byName: true,
        ...(allowMissing ? {} : { allowMissing: false }),
      };
      return this.#make(node, cols, others);
    });
  }

  /** Deduplicate rows keeping one whole row per key group (sugar for `limitBy(1, { by: keys })` with optional inline `{ orderBy, tieBreak }` sort, S10, decisions 0178, 0218). */
  dedup(...args: unknown[]): Fr {
    return this.#atVerb(() => {
      if (args.length === 0) fail("E-TYPE", "dedup() needs at least one column.");
      let rest = args;
      let opts: { orderBy?: unknown; tieBreak?: unknown } = {};
      if (args.length >= 2) {
        const last = args[args.length - 1];
        if (last === undefined) {
          rest = args.slice(0, -1);
        } else if (last !== null && typeof last === "object" && !Array.isArray(last) && !isEx(last) && !(last instanceof Placeholder)) {
          opts = given(last, "dedup", "orderBy", "tieBreak") as { orderBy?: unknown; tieBreak?: unknown };
          rest = args.slice(0, -1);
        }
      }
      let names: string[];
      if (rest.length === 1 && Array.isArray(rest[0])) {
        for (const item of rest[0]) {
          if (typeof item !== "string") fail("E-TYPE", "dedup() keys must be column names.");
        }
        names = this.#names(rest[0], "dedup", 1);
      } else {
        for (const item of rest) {
          if (typeof item !== "string") fail("E-TYPE", "dedup() keys must be column names.");
        }
        names = this.#names(rest, "dedup", 1);
      }
      if (opts.tieBreak !== undefined && opts.orderBy === undefined) {
        fail("E-TYPE", "dedup({ tieBreak }) requires orderBy.", {
          suggestion: 'Pass { orderBy, tieBreak } (e.g. dedup("id", { orderBy: desc("ts"), tieBreak: desc("seq") })), or pass all sort keys in { orderBy }.',
        });
      }
      if (opts.orderBy !== undefined) {
        const expandSort = (raw: unknown, label: string): unknown[] => {
          const flat = typeof raw === "function"
            ? (() => {
                const made = call(raw, "dedup", this.c);
                return Array.isArray(made) ? made : [made];
              })()
            : Array.isArray(raw)
              ? raw
              : [raw];
          if (flat.length === 0) fail("E-TYPE", `dedup() ${label} requires at least one sort key.`);
          return flat;
        };
        const sortItems = expandSort(opts.orderBy, "orderBy");
        if (opts.tieBreak !== undefined) sortItems.push(...expandSort(opts.tieBreak, "tieBreak"));
        return this.sortBy(...sortItems).limitBy(1, { by: names });
      }
      return this.limitBy(1, { by: names });
    });
  }

  /** One row per key: the last by `orderBy`, with every column taken from that row (`key` defaults from `entityKeys` and `orderBy` from `[eventTime, tieBreakSeq]`, S10, decision 0218). */
  latestBy(options?: { key?: unknown; orderBy?: unknown }): Fr {
    return this.#atVerb(() => {
      const opts = options ?? {};
      let key: string[];
      if (opts.key !== undefined) {
        key = this.#names(opts.key, "latestBy");
      } else {
        const roleKeys = this.#facts.roles.entityKeys;
        if (!roleKeys || roleKeys.length === 0) {
          const dropNote = roleDropNote(this.#facts, ["entityKeys"]);
          return fail("E-ROLE", `latestBy() requires a key column, but no { key } option was passed and the frame has no entityKeys role${dropNote ? ` (${dropNote})` : ""}.`, {
            suggestion: "Pass { key }, or declare the entityKeys role with withRoles({ entityKeys: [...] }).",
          });
        }
        key = this.#names(roleKeys, "latestBy");
      }
      let orderBy: readonly SortKey[];
      if (opts.orderBy !== undefined) {
        orderBy = this.#order(list(opts.orderBy), "first");
        if (!orderBy.length) fail("E-TYPE", "latestBy() requires at least one orderBy key.");
      } else {
        const { eventTime, tieBreakSeq } = this.#facts.roles;
        if (eventTime === undefined) {
          const dropNote = roleDropNote(this.#facts, ["eventTime"]);
          return fail("E-ROLE", `latestBy() requires an orderBy key, but no { orderBy } option was passed and the frame has no eventTime role${dropNote ? ` (${dropNote})` : ""}.`, {
            suggestion: "Pass { orderBy }, or declare the eventTime role with withRoles({ eventTime: column }).",
          });
        }
        const defaultOrderCols = tieBreakSeq !== undefined && tieBreakSeq !== eventTime ? [eventTime, tieBreakSeq] : [eventTime];
        orderBy = this.#order(defaultOrderCols, "first");
      }
      return this.#make({ kind: "latestBy", source: this.node, key: Object.freeze(key.map((name) => this.col(name).node)), orderBy });
    });
  }

  /** Expands an `Array(T)` column into one row per element (`ARRAY JOIN`, decision 0139). */
  explode(column: unknown, options?: { as?: unknown; outer?: unknown }): Fr {
    return this.#atVerb(() => {
      const col = this.#has(column);
      if (col.rt.kind !== "array" && col.rt.kind !== "any") {
        fail("E-TYPE", `explode() requires an Array column, but ${JSON.stringify(col.name)} is ${col.rt.text || col.rt.kind}.`);
      }
      const opts = (options === undefined ? {} : given(options, "explode", "as", "outer")) as { as?: unknown; outer?: unknown };
      const as = opts.as === undefined ? col.name : userName(opts.as, "explode");
      const outer = opts.outer === undefined ? false : choice(opts.outer, "explode outer", ...FLAGS);
      if (as !== col.name && as in this.c) fail("E-DUPCOL", `explode() output column ${JSON.stringify(as)} already exists.`);
      const item = col.rt.item ?? ANY;
      const outRt = outer && item.kind !== "any" && SCALAR_LIT.test(item.kind) ? nullable(item, true) : item;
      const cols = as === col.name
        ? this.cols.map((c) => (c.name === col.name ? { name: as, rt: outRt } : c))
        : [...this.cols, { name: as, rt: outRt }];
      return this.#make({ kind: "explode", source: this.node, column: col.name, as, outer }, cols);
    });
  }

  /** Unpivots wide columns into long `(nameAs, valueAs)` rows via parallel ClickHouse `ARRAY JOIN` (decision 0193). */
  unpivot(options: { columns?: unknown; nameAs?: unknown; valueAs?: unknown }): Fr {
    return this.#atVerb(() => {
      const opts = given(options, "unpivot", "columns", "nameAs", "valueAs") as { columns?: unknown; nameAs?: unknown; valueAs?: unknown };
      if (!Array.isArray(opts.columns) || opts.columns.length === 0) {
        fail("E-TYPE", "unpivot({ columns }) requires a non-empty array of column names.");
      }
      const colNames = this.#names(opts.columns, "unpivot");
      const colSet = new Set(colNames);
      const nameAs = opts.nameAs === undefined ? "name" : userName(opts.nameAs, "unpivot nameAs");
      const valueAs = opts.valueAs === undefined ? "value" : userName(opts.valueAs, "unpivot valueAs");
      if (nameAs === valueAs) fail("E-DUPCOL", `unpivot() nameAs and valueAs cannot both be ${JSON.stringify(nameAs)}.`);
      const preserved = this.cols.filter((c) => !colSet.has(c.name));
      for (const c of preserved) {
        if (c.name === nameAs) fail("E-DUPCOL", `unpivot() output column nameAs (${JSON.stringify(nameAs)}) collides with preserved column ${JSON.stringify(c.name)}.`);
        if (c.name === valueAs) fail("E-DUPCOL", `unpivot() output column valueAs (${JSON.stringify(valueAs)}) collides with preserved column ${JSON.stringify(c.name)}.`);
      }
      let unified: RType | undefined;
      for (const name of colNames) {
        const col = this.#has(name);
        if (unified === undefined) {
          unified = col.rt;
        } else {
          const merged = unionColType(unified, col.rt);
          if (typeof merged === "string") {
            fail("E-TYPE", `unpivot() cannot unify columns of incompatible types (${unified.text || unified.kind} vs ${col.rt.text || col.rt.kind}): ${merged.replaceAll("unionByName()", "unpivot()")}`, {
              suggestion: "Cast the unpivoted columns to a common type with cast() before calling unpivot().",
            });
          }
          unified = merged;
        }
      }
      const outCols: Col[] = this.cols.length === 0
        ? []
        : [
            ...preserved,
            { name: nameAs, rt: t.String.rt },
            { name: valueAs, rt: unified ?? ANY },
          ];
      return this.#make(
        { kind: "unpivot", source: this.node, columns: Object.freeze(colNames), nameAs, valueAs },
        outCols,
      );
    });
  }

  pipe<Out>(fn: (frame: Fr) => Out): Out {
    return fn(this);
  }

  #rewrapScan(
    nextScan: Extract<PlanNode, { kind: "scan" }>,
    sourceCols: readonly Col[],
    wrappers: readonly Extract<PlanNode, { kind: "annotate" | "expect" }>[],
  ): Fr {
    let next: PlanNode = nextScan;
    let facts = nextScan.final ? finalized(DECLARED.get(sourceCols) ?? NONE) : (DECLARED.get(sourceCols) ?? NONE);
    let proof: Proof = NO_PROOF;
    const taken = (name: string): boolean => name in this.c;
    for (let i = wrappers.length - 1; i >= 0; i--) {
      const w = wrappers[i]!;
      const prevFacts = facts;
      if (w.kind === "annotate") {
        next = Object.freeze({ kind: "annotate" as const, source: next, roles: w.roles });
        facts = step(next, [prevFacts], taken, false, this.cols);
        proof = prove(next, [proof], [prevFacts], this.cols, facts.verb, undefined, taken);
      } else {
        const baseNode: PlanNode = next;
        next = Object.freeze({ kind: "expect" as const, source: baseNode, laws: w.laws });
        facts = step(next, [prevFacts], taken, false, this.cols);
        const causalCheck = w.laws.some((r) => r.law.kind === "causal")
          ? (law: Extract<Law, { kind: "causal" }>) =>
              checkCausalPlan(baseNode, scanInfoFrom(this.#sources, DECLARED), {
                granularity: law.granularity,
                ...(law.allowLookahead ? { allowLookahead: law.allowLookahead } : {}),
                ...(law.recordedAsOf !== undefined ? { recordedAsOf: law.recordedAsOf } : {}),
                ...(law.vintagePolicy !== undefined ? { vintagePolicy: law.vintagePolicy } : {}),
              }).certificate
          : undefined;
        proof = prove(next, [proof], [prevFacts], this.cols, facts.verb, causalCheck, taken);
      }
    }
    return new Fr(next, this.cols, this.#sources, this.#bindings, this.c, this.#cache, facts, proof, this.#exec, this.#dicts);
  }

  final(): Fr {
    return this.#atVerb(() => {
      // Unwrap leading transparent metadata wrappers (withRoles / expect) so tableRef(...).expect(...).final() works cleanly (decision 0224).
      const wrappers: Extract<PlanNode, { kind: "annotate" | "expect" }>[] = [];
      let cur: PlanNode = this.node;
      while (cur.kind === "annotate" || cur.kind === "expect") {
        wrappers.push(cur);
        cur = cur.source;
      }
      if (cur.kind !== "scan") {
        fail("E-TYPE", `final() can only be called directly on a table scan, not after ${cur.kind}().`, {
          suggestion: "Call .final() immediately on the table handle before filter(), select(), join(), etc.",
        });
      }
      const sourceCols = this.#sources.get(sourceKey(cur.database, cur.table)) ?? this.cols;
      const desc = described.get(this.cols) ?? described.get(sourceCols);
      if (desc?.isView) {
        const kindLabel = desc.viewKind === "refreshable" ? "a refreshable materialized view"
          : desc.viewKind === "materialized" ? "a materialized view"
          : desc.viewKind ? `a ${desc.viewKind} view`
          : "a view";
        fail("E-TYPE", `final() cannot be called on ${desc.database}.${desc.table} because it is ${kindLabel} (${desc.engine}), not a MergeTree-family table.`, {
          suggestion: desc.viewMeta?.target
            ? `Call .final() on the underlying target table ${desc.viewMeta.target.database}.${desc.viewMeta.target.table} instead.`
            : "Remove .final() when querying a view, or query the underlying Replacing/CollapsingMergeTree table directly.",
        });
      }
      if (cur.final) return this;
      const nextScan = Object.freeze({
        kind: "scan" as const,
        database: cur.database,
        table: cur.table,
        final: true,
        ...(cur.sample !== undefined ? { sample: cur.sample } : {}),
      });
      return this.#rewrapScan(nextScan, sourceCols, wrappers);
    }, this.node.kind === "scan" ? 0 : this.#facts.verb + 1);
  }

  /** Apply ClickHouse `SAMPLE rateOrRows [OFFSET offset]` to a direct table scan (decisions 0193, 0224). */
  sample(rateOrRows: unknown, options?: unknown): Fr {
    return this.#atVerb(() => {
      // Unwrap leading transparent metadata wrappers (withRoles / expect) so tableRef(...).expect(...).sample() works cleanly (decision 0224).
      const wrappers: Extract<PlanNode, { kind: "annotate" | "expect" }>[] = [];
      let cur: PlanNode = this.node;
      while (cur.kind === "annotate" || cur.kind === "expect") {
        wrappers.push(cur);
        cur = cur.source;
      }
      if (cur.kind !== "scan") {
        fail("E-TYPE", `sample() can only be called directly on a table scan, not after ${cur.kind}().`, {
          suggestion: "Call .sample() immediately on the table handle (or right after .final()) before filter(), select(), join(), etc.",
        });
      }
      if (cur.sample !== undefined) {
        fail("E-TYPE", "sample() was already called on this table scan.");
      }
      const sourceCols = this.#sources.get(sourceKey(cur.database, cur.table)) ?? this.cols;
      const desc = described.get(this.cols) ?? described.get(sourceCols);
      if (desc?.isView) {
        const kindLabel = desc.viewKind === "refreshable" ? "a refreshable materialized view"
          : desc.viewKind === "materialized" ? "a materialized view"
          : desc.viewKind ? `a ${desc.viewKind} view`
          : "a view";
        fail("E-TYPE", `sample() cannot be called on ${desc.database}.${desc.table} because it is ${kindLabel} (${desc.engine}), not a MergeTree-family table with SAMPLE BY.`, {
          suggestion: desc.viewMeta?.target
            ? `Call .sample() on the underlying target table ${desc.viewMeta.target.database}.${desc.viewMeta.target.table} instead.`
            : "Remove .sample() when querying a view, or query the underlying MergeTree table directly.",
        });
      }
      const spec = parseSample(rateOrRows, options);
      const nextScan = Object.freeze({
        kind: "scan" as const,
        database: cur.database,
        table: cur.table,
        final: cur.final,
        sample: spec,
      });
      return this.#rewrapScan(nextScan, sourceCols, wrappers);
    }, this.node.kind === "scan" ? 0 : this.#facts.verb + 1);
  }

  tap(fn: (frame: this) => void): this {
    return this.#atVerb(() => {
      if (typeof fn !== "function") fail("E-TYPE", "tap() takes a function of the frame.");
      fn(this);
      return this;
    });
  }

  /** Static only: erased, so it cannot change a query (spec §5.6). */
  untyped(): Fr { return this; }
  typed(): Fr { return this; }

  // ---- declarations: plan nodes ------------------------------------------------
  /**
   * States one or more laws about this frame, here in the chain (spec §8.3, decision 0191). The laws of one node are in
   * the order of their canonical text, each once, and an `expect` on an `expect` is one node: one spelling (spec §3.1 rule 4).
   */
  expect(...args: unknown[]): Fr {
    return this.#atVerb(() => {
      const { specs, options } = parseExpectArgs(args);
      if (options?.check && options.assume) fail("E-TYPE", "expect takes check or assume, not both.");
      const atLeast = options?.check ? "checked" : options?.assume ? "assumed" : "proved";
      const statedList: { readonly law: Record<string, unknown>; readonly atLeast: string }[] = [];
      for (const spec of specs) {
        const givenLaw = (spec as { law?: Record<string, unknown> } | null | undefined)?.law;
        const kind = choice(givenLaw?.["kind"], "Law kind in expect()", "unique", "notNull", "causal", "between", "in", "matches");
        const columns = (value: unknown): readonly string[] => Object.freeze(this.#names(value, `law.${kind}`));
        let law: Record<string, unknown>;
        if (kind === "causal") {
          let allowLookahead: readonly string[] | undefined;
          let recordedAsOf: string | undefined;
          let vintagePolicy: "allowBackfill" | undefined;
          if (givenLaw?.["allowLookahead"] !== undefined) {
            if (!Array.isArray(givenLaw["allowLookahead"])) fail("E-TYPE", "law.causal allowLookahead must be an array of column names.");
            const cols = this.#names(givenLaw["allowLookahead"], "law.causal allowLookahead", 0);
            if (cols.length) allowLookahead = Object.freeze([...cols].sort());
          }
          if (givenLaw?.["recordedAsOf"] !== undefined) {
            const recCol = this.#has(givenLaw["recordedAsOf"]);
            if (!/time|date|any/.test(recCol.rt.kind)) fail("E-TYPE", `law.causal recordedAsOf column ${JSON.stringify(recCol.name)} must be a date or time column, not ${recCol.rt.text || recCol.rt.kind}.`);
            recordedAsOf = recCol.name;
          }
          if (givenLaw?.["vintagePolicy"] !== undefined) {
            const vp = choice(givenLaw["vintagePolicy"], "law.causal vintagePolicy", "strict", "allowBackfill");
            if (vp === "allowBackfill") vintagePolicy = vp;
          }
          law = {
            kind,
            granularity: choice(givenLaw!["granularity"], "granularity", ...GRANULARITIES),
            ...(allowLookahead ? { allowLookahead } : {}),
            ...(recordedAsOf !== undefined ? { recordedAsOf } : {}),
            ...(vintagePolicy !== undefined ? { vintagePolicy } : {}),
          };
        } else if (kind === "unique") {
          law = { kind, keys: columns(givenLaw!["keys"]) };
        } else if (kind === "notNull") {
          law = { kind, columns: columns(givenLaw!["columns"]) };
        } else if (kind === "between") {
          const col = this.#has(typeof givenLaw?.["column"] === "string" ? givenLaw["column"] : "");
          if (col.rt.kind !== "any" && !/^(int|float|decimal|date|time|string)$/.test(col.rt.kind)) {
            fail("E-TYPE", `law.between(${JSON.stringify(col.name)}) requires an ordered scalar column (Int, Float, Decimal, Date, DateTime, or String), not ${col.rt.text || col.rt.kind}.`);
          }
          const rawMin = givenLaw!["min"];
          const rawMax = givenLaw!["max"];
          if (rawMin === undefined && rawMax === undefined) {
            fail("E-TYPE", "law.between requires at least one of min or max.");
          }
          const checkBound = (raw: unknown, side: "min" | "max"): number | string => {
            if (typeof raw === "number") {
              if (!Number.isFinite(raw)) fail("E-TYPE", `law.between ${side} bound must be finite.`);
              const n = raw + 0;
              if (col.rt.kind !== "any" && boundValFromLaw(n, col.rt) === undefined) {
                fail("E-TYPE", `law.between ${side} bound ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.name)} (${col.rt.text || col.rt.kind}).`);
              }
              return n;
            }
            if (typeof raw === "string") {
              if (col.rt.kind !== "any" && boundValFromLaw(raw, col.rt) === undefined) {
                fail("E-TYPE", `law.between ${side} bound ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.name)} (${col.rt.text || col.rt.kind}).`);
              }
              return raw;
            }
            return fail("E-TYPE", `law.between ${side} bound must be a finite number or string.`);
          };
          const min = rawMin !== undefined ? checkBound(rawMin, "min") : undefined;
          const max = rawMax !== undefined ? checkBound(rawMax, "max") : undefined;
          const minExclusive = min !== undefined && givenLaw!["minExclusive"] === true;
          const maxExclusive = max !== undefined && givenLaw!["maxExclusive"] === true;
          if (min !== undefined && max !== undefined) {
            const minV = boundValFromLaw(min, col.rt);
            const maxV = boundValFromLaw(max, col.rt);
            const cmp = minV && maxV ? compareBoundVals(minV, maxV) : undefined;
            if (cmp === undefined) {
              fail("E-TYPE", `law.between lower bound (${JSON.stringify(min)}) and upper bound (${JSON.stringify(max)}) are not comparable.`);
            }
            if (cmp > 0 || (cmp === 0 && (minExclusive || maxExclusive))) {
              fail("E-TYPE", `law.between lower bound (${min}) must not exceed upper bound (${max}).`);
            }
          }
          law = {
            kind,
            column: col.name,
            ...(min !== undefined ? { min } : {}),
            ...(max !== undefined ? { max } : {}),
            ...(minExclusive ? { minExclusive: true } : {}),
            ...(maxExclusive ? { maxExclusive: true } : {}),
          };
        } else if (kind === "in") {
          const col = this.#has(typeof givenLaw?.["column"] === "string" ? givenLaw["column"] : "");
          if (col.rt.kind !== "any" && !SCALAR_LIT.test(col.rt.kind)) {
            fail("E-TYPE", `law.in(${JSON.stringify(col.name)}) requires a scalar column, not ${col.rt.text || col.rt.kind}.`);
          }
          const rawVals = givenLaw!["values"];
          if (!Array.isArray(rawVals) || rawVals.length === 0) {
            fail("E-TYPE", "law.in values must be a non-empty array.");
          }
          const normVals: (string | number | boolean)[] = [];
          for (const raw of rawVals) {
            if (typeof raw === "number") {
              if (!Number.isFinite(raw)) fail("E-TYPE", "law.in values must be finite numbers, strings, or booleans.");
              const n = raw + 0;
              if (col.rt.kind !== "any" && boundValFromLaw(n, col.rt) === undefined) {
                fail("E-TYPE", `law.in value ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.name)} (${col.rt.text || col.rt.kind}).`);
              }
              normVals.push(n);
            } else if (typeof raw === "string") {
              if (col.rt.kind === "enum" && col.rt.labels && !col.rt.labels.includes(raw)) {
                fail("E-VALUE", `law.in value ${JSON.stringify(raw)} is not a member of ${col.rt.text}.`);
              }
              if (col.rt.kind === "uuid" || col.rt.kind === "ip") {
                canonical(raw, col.rt, `law.in(${JSON.stringify(col.name)})`);
              }
              if (col.rt.kind !== "any" && boundValFromLaw(raw, col.rt) === undefined) {
                fail("E-TYPE", `law.in value ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.name)} (${col.rt.text || col.rt.kind}).`);
              }
              normVals.push(raw);
            } else if (typeof raw === "boolean") {
              if (col.rt.kind !== "any" && boundValFromLaw(raw, col.rt) === undefined) {
                fail("E-TYPE", `law.in value ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.name)} (${col.rt.text || col.rt.kind}).`);
              }
              normVals.push(raw);
            } else {
              fail("E-TYPE", "law.in values must be finite numbers, strings, or booleans.");
            }
          }
          law = { kind, column: col.name, values: Object.freeze(normVals) };
        } else {
          const col = this.#has(typeof givenLaw?.["column"] === "string" ? givenLaw["column"] : "");
          if (col.rt.kind !== "any" && col.rt.kind !== "string") {
            fail("E-TYPE", `law.matches(${JSON.stringify(col.name)}) requires a String column, not ${col.rt.text || col.rt.kind}.`);
          }
          const pattern = givenLaw!["pattern"];
          if (typeof pattern !== "string") fail("E-TYPE", "law.matches pattern must be a string.");
          law = { kind, column: col.name, pattern };
        }
        statedList.push(Object.freeze({ law: Object.freeze(law), atLeast }));
      }
      const before = this.node.kind === "expect" ? this.node : undefined;
      const laws = new Map([...(before?.laws ?? []), ...statedList].map((one) => [canonicalText(one), one]));
      // A law stated on an `expect` joins it, and every law of the node is held to the frame the first was stated on.
      return this.#make({ kind: "expect", source: before?.source ?? this.node, laws: Object.freeze([...laws.keys()].sort().map((text) => laws.get(text)!)) } as PlanNode, this.cols, [], before && this.#facts, before && [this.#proof.before ?? NO_PROOF]);
    }, this.node.kind === "expect" ? this.#facts.verb : this.#facts.verb + 1);
  }

  /**
   * Declares roles from this point on, as an `annotate` node (spec §4.3, §8). They are read against the table
   * `loadPlan` reads them against, every column they name is one of this frame's, and the declared values of a
   * dimension become the suggestions of its string column.
   */
  withRoles(roles: unknown): Fr {
    return this.#atVerb(() => {
      const read = readRoles(roles);
      if (this.cols.length > 0) {
        const colNames = this.cols.map((c) => c.name);
        const colSet = new Set(colNames);
        for (const name of named(read)) {
          if (!colSet.has(name)) {
            const near = nearest(name, colNames);
            const avail = colNames.slice(0, 12).map((n) => JSON.stringify(n)).join(", ") + (colNames.length > 12 ? ", ..." : "");
            fail("E-NAME", `withRoles() references unknown column ${JSON.stringify(name)}. Available columns: ${avail}.`, {
              suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : "Reference a column present in the frame.",
            });
          }
        }
      } else {
        for (const name of named(read)) this.#has(name);
      }
      const hints = new Map((read.dimensions ?? []).map(([column, dimension]) => [column, dimension.values]));
      const hinted = (col: Col): Col => {
        const hint = hints.get(col.name);
        return hint && col.rt.kind === "string" ? { name: col.name, rt: Object.freeze({ ...col.rt, hint }) } : col;
      };
      const made = this.#make({ kind: "annotate", source: this.node, roles: read }, [...hints.values()].some(Boolean) ? this.cols.map(hinted) : this.cols);
      const why = incoherent(made.#facts.roles);
      return why
        ? fail("E-TYPE", `Inconsistent roles: ${why}.`, {
            suggestion: why.startsWith("uniqueKeys")
              ? "Declare an entityKeys role alongside uniqueKeys: true."
              : "Declare an eventTime role alongside it.",
          })
        : made;
    });
  }

  // ---- execution options: beside the plan ------------------------------------
  bind(values: Record<string, unknown>): Fr {
    const next = this.#bindings.size === 0 ? new Map<string, unknown>() : new Map(this.#bindings);
    if (values !== null && typeof values === "object" && !LISTED.has(values)) {
      const proto: unknown = Object.getPrototypeOf(values);
      if (proto === Object.prototype || proto === null) {
        for (const name in values) {
          if (Object.prototype.hasOwnProperty.call(values, name)) next.set(name, values[name]);
        }
      } else {
        for (const [name, value] of entries(values, "bind")) next.set(name, value);
      }
    } else {
      for (const [name, value] of entries(values, "bind")) next.set(name, value);
    }
    const origin = this.#groupOrigin
      ? Object.freeze({
          ...this.#groupOrigin,
          preAgg: this.#groupOrigin.preAgg.bind(values),
          ...(this.#groupOrigin.detail ? { detail: this.#groupOrigin.detail.bind(values) } : {}),
        })
      : undefined;
    return new Fr(this.node, this.cols, this.#sources, next, this.c, this.#cache, this.#facts, this.#proof, this.#exec, this.#dicts, origin);
  }

  /**
   * The server's query cache for `ttl` (spec §11.2). Beside the plan, as bindings are; the grid it implies is written
   * into the plan where the plan is finished (spec §11.3, decisions/0037). A later call replaces an earlier one.
   */
  cached(ttl: unknown, options?: { quantize?: unknown }): Fr {
    const quantize = options?.quantize;
    const cache: Cache = Object.freeze({ ttl: fixedDuration(ttl), ...(quantize === undefined ? {} : { quantize: fixedDuration(quantize) }) });
    const origin = this.#groupOrigin
      ? Object.freeze({
          ...this.#groupOrigin,
          ...(this.#groupOrigin.detail ? { detail: this.#groupOrigin.detail.cached(ttl, options) } : {}),
        })
      : undefined;
    return new Fr(this.node, this.cols, this.#sources, this.#bindings, this.c, cache, this.#facts, this.#proof, this.#exec, this.#dicts, origin);
  }

  // ---- inspection, no network ------------------------------------------------
  /** Pure: the same plan, schema and bindings always give the same bytes (L10, L15). */
  sql(options?: { readonly codec?: unknown; readonly now?: unknown; readonly rewrites?: boolean; readonly params?: Record<string, unknown> }): Compiled {
    if (options?.params !== undefined) {
      const { params, ...rest } = options;
      return this.bind(params).sql(rest);
    }
    // Pass 1 gives the plan to the verbs again, and refuses what they refuse: an order that is not total, a law that is not proved.
    // `rewrites: false` skips pass 2 and nothing else, so that the two forms can be compared (L3).
    if (options?.rewrites !== undefined && typeof options.rewrites !== "boolean") fail("E-TYPE", "sql({ rewrites }) takes true or false.");
    // Now is an instant with a zone designator, as a literal beside a time is (S15); the relative times are resolved to it (§11.3).
    const now = options?.now === undefined ? undefined : BigInt(canonical(options.now, INSTANT, "sql({ now })") as string);
    const codec = options?.codec === undefined
      ? "row_binary"
      : choice(options.codec, "codec", "row_binary", "arrow_uncompressed", "arrow_lz4_worker", "arrow_zstd_worker", "json_compact") as Codec;
    if (codec === "json_compact") notYet('sql({ codec: "json_compact" })', "JSON is not a result codec of chdf (decision 0029); use row_binary or an Arrow codec.");
    const rewrites = options?.rewrites !== false;
    const quantize = grid(this.node, this.#cache);
    const useCache = isDefaultCompiler();
    const baseKey = `${codec}\0${rewrites ? 1 : 0}\0${now === undefined ? "" : now}\0${quantize === undefined ? "" : quantize.ns}`;
    let cache = useCache ? sqlCache.get(this) : undefined;
    if (cache) {
      const hit = cache.get(baseKey);
      if (hit) {
        cache.delete(baseKey);
        cache.set(baseKey, hit);
        return hit;
      }
    }
    if (!useCache) {
      return compile(this.node, this.#sources, this.#bindings, quantize, {
        rewrites,
        ...(now === undefined ? {} : { now }),
        codec,
        ...(this.#dicts ? { dicts: this.#dicts } : {}),
      });
    }
    let bucket: NodeTemplateBucket | undefined;
    const buckets = templateCache.get(this.node);
    if (buckets) {
      for (let i = 0; i < buckets.length; i++) {
        const candidate = buckets[i]!;
        if (candidate.sources === this.#sources && candidate.dicts === this.#dicts) {
          bucket = candidate;
          if (i > 0) {
            buckets.splice(i, 1);
            buckets.unshift(candidate);
          }
          break;
        }
      }
    }
    if (bucket) {
      const tplKey = `${baseKey}\0${optionalPresenceKey(bucket.schema.optionalNames, this.#bindings)}`;
      const tpl = bucket.templates.get(tplKey);
      if (tpl) {
        bucket.templates.delete(tplKey);
        bucket.templates.set(tplKey, tpl);
        return instantiateTemplate(tpl, this.#bindings);
      }
    }
    const { compiled, template } = compileTemplate(this.node, this.#sources, this.#bindings, quantize, {
      rewrites,
      ...(now === undefined ? {} : { now }),
      codec,
      ...(this.#dicts ? { dicts: this.#dicts } : {}),
    });
    if (template) {
      if (!bucket) {
        let list = templateCache.get(this.node);
        if (!list) {
          list = [];
          templateCache.set(this.node, list);
        } else if (list.length >= TEMPLATE_NODE_LIMIT) {
          list.pop();
        }
        bucket = { sources: this.#sources, dicts: this.#dicts, schema: template.schema, templates: new Map() };
        list.unshift(bucket);
      }
      const tplKey = `${baseKey}\0${optionalPresenceKey(bucket.schema.optionalNames, this.#bindings)}`;
      if (bucket.templates.size >= TEMPLATE_CACHE_LIMIT) {
        bucket.templates.delete(bucket.templates.keys().next().value!);
      }
      bucket.templates.set(tplKey, template);
    }
    if (!cache) {
      cache = new Map();
      sqlCache.set(this, cache);
    }
    if (cache.size >= SQL_CACHE_LIMIT) {
      cache.delete(cache.keys().next().value!);
    }
    cache.set(baseKey, compiled);
    return compiled;
  }

  /**
   * Compile-only `INSERT INTO <target> (<columns>) SELECT ...` (§5.2, #464, decision 0150).
   * Pure and L10-compliant: validates target schema & L8 identifiers/settings without executing any write.
   */
  insertInto(target: unknown, options?: unknown): Compiled {
    if (target instanceof UnopenedTable) {
      throw new ChdfError("E-UNOPENED", `${target.database}.${target.table} is outside the eager scope; call await open() before insertInto().`);
    }
    const opts = (options === undefined ? {} : given(options, "insertInto", "columns", "codec", "now", "rewrites", "params", "settings")) as {
      columns?: unknown;
      codec?: unknown;
      now?: unknown;
      rewrites?: unknown;
      params?: unknown;
      settings?: unknown;
    };
    let targetSql: string;
    let targetLabel: string;
    let targetDbName: string | undefined;
    let targetTblName: string;
    let targetCols: readonly Col[] | undefined;
    if (isFrame(target)) {
      let targetNode: PlanNode | undefined = (target as Fr).node;
      while (targetNode?.kind === "annotate") targetNode = targetNode.source;
      if (!targetNode || targetNode.kind !== "scan" || targetNode.final || targetNode.sample !== undefined) {
        fail("E-TYPE", "insertInto() frame target must be a base table reference from tableRef() or catalog().");
      }
      targetDbName = targetNode.database;
      targetTblName = targetNode.table;
      targetLabel = `${targetNode.database}.${targetNode.table}`;
      targetSql = `${quote(targetNode.database)}.${quote(targetNode.table)}`;
      targetCols = (target as Fr).cols;
    } else {
      if (target === null || typeof target !== "object" || Array.isArray(target)) {
        fail("E-TYPE", "insertInto() target must be a base table Frame or { database?, table } object.");
      }
      const proto: unknown = Object.getPrototypeOf(target);
      if (proto !== Object.prototype && proto !== null) {
        fail("E-TYPE", "insertInto() target must be a base table Frame or plain { database?, table } object.");
      }
      const spec = given(target, "insertInto target", "database", "table") as { database?: unknown; table?: unknown };
      if (spec.table === undefined) fail("E-TYPE", "insertInto() target requires a 'table' name.");
      const tbl = userName(spec.table, "insertInto target table");
      const db = spec.database === undefined ? undefined : userName(spec.database, "insertInto target database");
      targetDbName = db;
      targetTblName = tbl;
      targetLabel = db === undefined ? tbl : `${db}.${tbl}`;
      targetSql = db === undefined ? quote(tbl) : `${quote(db)}.${quote(tbl)}`;
    }
    let insertCols: readonly string[];
    if (opts.columns !== undefined) {
      if (!Array.isArray(opts.columns)) fail("E-TYPE", "insertInto({ columns }) expects an array of column names.");
      if (this.cols.length > 0 && opts.columns.length !== this.cols.length) {
        fail("E-TYPE", `insertInto({ columns }) specifies ${opts.columns.length} columns, expected ${this.cols.length} matching the frame output.`);
      }
      if (this.cols.length === 0 && opts.columns.length === 0) {
        fail("E-TYPE", "insertInto({ columns }) must specify at least one target column.");
      }
      const seen = new Set<string>();
      const colsOut: string[] = [];
      for (const col of opts.columns) {
        const name = userName(col, "insertInto column");
        if (seen.has(name)) fail("E-DUPCOL", `insertInto({ columns }) specifies duplicate column ${JSON.stringify(name)}.`);
        seen.add(name);
        colsOut.push(name);
      }
      insertCols = colsOut;
    } else {
      if (this.cols.length === 0) {
        fail("E-TYPE", "insertInto() requires known output columns; project columns with .select() or pass { columns }.");
      }
      insertCols = this.cols.map((c) => c.name);
    }
    if (targetCols && targetCols.length > 0) {
      const targetMap = new Map(targetCols.map((c) => [c.name, c]));
      const targetNames = targetCols.map((c) => c.name);
      for (let i = 0; i < insertCols.length; i++) {
        const targetName = insertCols[i]!;
        const tCol = targetMap.get(targetName);
        if (!tCol) {
          const near = nearest(targetName, targetNames);
          fail("E-NAME", `Target table ${targetLabel} has no column ${JSON.stringify(targetName)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
        const fCol = this.cols[i];
        if (!fCol) continue;
        if (fCol.rt.kind === "opaque" && !fCol.rt.text) {
          fail("E-TYPE", `Column ${JSON.stringify(fCol.name)} has unknown server type; call .as(type) before insertInto().`);
        }
        if (fCol.rt.kind !== "any" && tCol.rt.kind !== "any") {
          if (fCol.rt.nullable && !tCol.rt.nullable) {
            fail("E-TYPE", `Column ${JSON.stringify(fCol.name)} (Nullable(${fCol.rt.text})) cannot be inserted into non-nullable target column ${JSON.stringify(targetName)} (${tCol.rt.text}).`, {
              suggestion: "Filter NULLs with notNull() or replace them with fillNull()/coalesce() first.",
            });
          }
          if (fCol.rt.text !== tCol.rt.text) {
            const fLabel = fCol.rt.nullable ? `Nullable(${fCol.rt.text})` : fCol.rt.text;
            const tLabel = tCol.rt.nullable ? `Nullable(${tCol.rt.text})` : tCol.rt.text;
            fail("E-TYPE", `Column ${JSON.stringify(fCol.name)} (${fLabel}) does not match target column ${JSON.stringify(targetName)} (${tLabel}).`, {
              suggestion: `Cast column ${JSON.stringify(fCol.name)} to ${tCol.rt.text} first.`,
            });
          }
        }
      }
    }
    const settingsPairs: [string, string][] = [];
    if (opts.settings !== undefined) {
      for (const [k, v] of entries(opts.settings, "insertInto({ settings })")) {
        if (v === undefined) continue;
        if (FORBIDDEN_SETTING_KEYS.has(k) || !SETTING_NAME_RE.test(k) || k.startsWith("param_") || RESERVED_SETTINGS.has(k)) {
          fail("E-TYPE", `Invalid or reserved ClickHouse setting name ${JSON.stringify(k)} in insertInto({ settings }).`);
        }
        if (typeof v === "boolean") {
          settingsPairs.push(Object.freeze([k, v ? "1" : "0"] as const) as [string, string]);
        } else if (typeof v === "number") {
          if (!Number.isFinite(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in insertInto({ settings }) must be a finite number.`);
          settingsPairs.push(Object.freeze([k, String(v)] as const) as [string, string]);
        } else if (typeof v === "string") {
          if (/[\0\r\n]/.test(v) || illFormed(v)) fail("E-TYPE", `Setting ${JSON.stringify(k)} in insertInto({ settings }) must be a valid single-line UTF-8 string.`);
          settingsPairs.push(Object.freeze([k, v] as const) as [string, string]);
        } else {
          fail("E-TYPE", `Setting ${JSON.stringify(k)} in insertInto({ settings }) must be a string, number, or boolean.`);
        }
      }
    }
    const boundSource = opts.params !== undefined ? this.bind(opts.params as Record<string, unknown>) : this;
    const compileOptions = Object.freeze({
      ...(opts.codec === undefined ? {} : { codec: opts.codec }),
      ...(opts.now === undefined ? {} : { now: opts.now }),
      ...(opts.rewrites === undefined ? {} : { rewrites: opts.rewrites as boolean }),
    });
    const compiled = boundSource.sql(compileOptions);
    const prefix = `INSERT INTO ${targetSql} (${insertCols.map(quote).join(", ")}) `;
    const insertSql = `${prefix}${compiled.sql}`;
    let shiftedMap: readonly SourceMapEntry[] | undefined;
    const out: Compiled = {
      planHash: compiled.planHash,
      irVersion: compiled.irVersion,
      compilerVersion: compiled.compilerVersion,
      sql: insertSql,
      wireSql: insertSql,
      codec: compiled.codec,
      params: compiled.params,
      unbound: compiled.unbound,
      settings: Object.freeze(settingsPairs),
      opaque: compiled.opaque,
      get map(): readonly SourceMapEntry[] {
        return (shiftedMap ??= Object.freeze(compiled.map.map((e) => Object.freeze({ ...e, range: Object.freeze([e.range[0] + prefix.length, e.range[1] + prefix.length] as const) }))));
      },
      ...(compiled.asOf === undefined ? {} : { asOf: compiled.asOf }),
      relative: compiled.relative,
      checks: compiled.checks,
      ledger: compiled.ledger,
    };
    const insertTargetMeta: InsertTargetMeta = Object.freeze({
      ...(targetDbName !== undefined ? { database: targetDbName } : {}),
      table: targetTblName,
      ...(targetCols !== undefined ? { targetCols } : {}),
      insertCols: Object.freeze([...insertCols]),
      sourceFrame: boundSource,
      compileOptions,
    });
    insertTargets.set(out, insertTargetMeta);
    attachCompiledDisplay(out);
    return Object.freeze(out);
  }

  /** Every law of the plan with its verdict, and everything it relied on without proof (spec §8.3). It refuses what compiling refuses. */
  ledger(): Ledger {
    if (this.#proof.refused) {
      attachErrorLocation(this.#proof.refused, undefined, pathOfNode(this.node, refusedNode.get(this.#proof.refused)));
      throw this.#proof.refused;
    }
    return ledgerOf(this.#proof);
  }

  toIR(): Plan {
    const quantize = grid(this.node, this.#cache);
    return known(Object.freeze(quantize ? { irVersion: IR_VERSION, root: this.node, quantize } : { irVersion: IR_VERSION, root: this.node }));
  }

  #advise(capped: boolean): AdvisoryList {
    const advice: Advisory[] = [];
    bind(this.node, this.#sources, this.#bindings, advice, false, this.#dicts, capped);
    const text = formatAdvisories(advice);
    Object.defineProperty(advice, "text", { value: text, enumerable: false, writable: false, configurable: false });
    attachInspectHooks(advice, () => text);
    return Object.freeze(advice) as unknown as AdvisoryList;
  }

  /**
   * What compiles and is worth a second look. What is built of it is S25: a literal or a bound value
   * outside a declared list (spec §4.2). Pass 1 finds them and no SQL is written, so it refuses what pass 1 refuses.
   */
  advise(): AdvisoryList {
    return this.#advise(false);
  }

  /** What the columns mean here, and every role a verb on the way could not keep (spec §8.1, L12). */
  roles(): FrameRoles {
    return report(this.#facts);
  }

  /** One entry per column, from the plan and the catalog: its type, roles, domain, comment, key flags and origin (spec §4.4). No request. */
  info(): FrameInfo {
    return frameInfo(this.node, this.cols, this.#sources, this.#facts);
  }

  /** Causal check against declared roles across the full plan tree (spec §8.2; R2 #236; decision 0099). Pure, no network (L10). */
  checkCausal(options?: { readonly asOf?: unknown; readonly recordedAsOf?: unknown; readonly granularity?: unknown; readonly vintagePolicy?: unknown; readonly allowLookahead?: unknown }): CausalCertificate {
    const asOf = options?.asOf === undefined ? undefined : this.#has(options.asOf).name;
    const recCol = options?.recordedAsOf === undefined ? undefined : this.#has(options.recordedAsOf);
    if (recCol && !/time|date|any/.test(recCol.rt.kind)) fail("E-TYPE", `checkCausal recordedAsOf column ${JSON.stringify(recCol.name)} must be a date or time column, not ${recCol.rt.text || recCol.rt.kind}.`);
    const recordedAsOf = recCol?.name;
    const granularity = choice(options?.granularity ?? "time", "granularity", ...GRANULARITIES) as "time" | "sequence";
    const vintagePolicy = options?.vintagePolicy === undefined ? undefined : (choice(options.vintagePolicy, "vintagePolicy", "strict", "allowBackfill") as "strict" | "allowBackfill");
    let allowLookahead: readonly string[] | undefined;
    if (options?.allowLookahead !== undefined) {
      if (!Array.isArray(options.allowLookahead)) fail("E-TYPE", "checkCausal allowLookahead must be an array of column names.");
      const cols = this.#names(options.allowLookahead, "checkCausal allowLookahead", 0);
      if (cols.length) allowLookahead = Object.freeze([...cols].sort());
    }
    return checkCausalPlan(this.node, scanInfoFrom(this.#sources, DECLARED), {
      ...(asOf === undefined ? {} : { asOf }),
      ...(recordedAsOf === undefined ? {} : { recordedAsOf }),
      granularity,
      ...(vintagePolicy === undefined ? {} : { vintagePolicy }),
      ...(allowLookahead ? { allowLookahead } : {}),
    }).certificate;
  }

  toString(): string {
    return formatFrameSummary(this);
  }

  [INSPECT](): string {
    return formatFrameSummary(this);
  }

  [DENO_INSPECT](): string {
    return formatFrameSummary(this);
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(formatFrameSummary(this));
  }
}

/** A scan of one table, by its name: what `tableRef` and a catalog both start from. */
function scan(database: string, table: string): PlanNode {
  return Object.freeze({ kind: "scan", database: userName(database, "A database"), table: userName(table, "A table"), final: false });
}

/**
 * A table of a catalog (contracts: `CatalogTable`): a frame that is also its own handle. One that a
 * snapshot describes is always open (spec §4.1), so `open()` has nothing to read.
 */
export class Table extends Fr {
  readonly database: string;
  readonly table: string;
  readonly opened = true;

  constructor(database: string, table: string, cols: readonly Col[], exec?: FrameExecutor) {
    super(scan(database, table), cols, new Map([[sourceKey(database, table), cols]]), new Map(), undefined, undefined, undefined, undefined, exec);
    this.database = database;
    this.table = table;
    Object.freeze(this);
  }

  open(): Promise<Fr> {
    return Promise.resolve(this);
  }
}

/**
 * A name-only handle for a table outside the eager scope (§4.1). Before `open()`, `c` is empty
 * and every verb and terminal throws `E-UNOPENED`. The memoised promise is cleared on rejection.
 */
export class UnopenedTable {
  readonly database: string;
  readonly table: string;
  readonly opened = false;
  readonly c: Namespace = Object.freeze(Object.create(null) as Record<string, Ex>);
  readonly #load: () => Promise<Fr>;
  #pending: Promise<Fr> | undefined;

  constructor(database: string, table: string, load: () => Promise<Fr>) {
    this.database = database;
    this.table = table;
    this.#load = load;
  }

  open(): Promise<Fr> {
    if (!this.#pending) {
      this.#pending = this.#load().catch((err) => {
        this.#pending = undefined;
        throw err;
      });
    }
    return this.#pending;
  }

  [INSPECT](): string {
    return `TableHandle(${this.database}.${this.table} · unopened — call .open())`;
  }

  [DENO_INSPECT](): string {
    return this[INSPECT]();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(this[INSPECT]());
  }
}

for (const name of [
  "col", "filter", "qualify", "select", "selectMatching", "drop", "dropMatching", "rename", "renameWith", "assign", "assignEach", "fillNull", "dropNull", "cast", "explode", "unpivot", "sortBy", "after", "limit", "limitBy", "topN", "distinct", "distinctValues",
  "valueCounts", "countBy", "nanToNull", "last", "groupBy", "agg", "nest", "withTotals", "pivot", "resample", "join", "leftJoin", "fullJoin", "crossJoin", "semiJoin", "antiJoin",
  "asofJoin", "joinLocal", "union", "unionByName", "dedup", "latestBy", "pipe", "final", "sample", "tap", "untyped", "typed", "cached", "bind", "expect", "withRoles",
  "checkCausal", "toString", "sql", "insertInto", "toIR", "advise", "roles", "ledger", "info", "collect", "head", "show", "one", "maybeOne", "scalar", "exists", "count",
  "stream", "toArrow", "schema", "estimate", "explain", "values", "describe",
]) {
  Object.defineProperty(UnopenedTable.prototype, name, {
    value(this: UnopenedTable) {
      throw new ChdfError("E-UNOPENED", `${this.database}.${this.table} is outside the eager scope; call await open() before ${name}().`);
    },
  });
}
strict(UnopenedTable.prototype, { open: 0 });
Object.freeze(UnopenedTable.prototype);

const isPlainObj = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

const isTableRefOpts = (v: unknown): boolean => {
  if (!isPlainObj(v)) return false;
  const keys = Object.keys(v);
  if (keys.length !== 1 || keys[0] !== "roles") return false;
  const val = v["roles"];
  return !(val !== null && typeof val === "object" && "rt" in val);
};

/**
 * An offline frame (L10). Accepts `(database, table, columns?, options?)` or single-string
 * `"database.table"` shorthand (`tableRef("analytics.events", columns?, { roles })`, decision 0191).
 * Without a column spec, returns a dynamic frame whose columns are `TAny` (§6.2).
 */
export function tableRef(...args: unknown[]): Fr {
  if (args.length === 0) {
    fail("E-TYPE", "tableRef() requires a table name.", {
      suggestion: 'Pass tableRef("database.table", columns?, options?) or tableRef("database", "table", columns?, options?).',
    });
  }
  const first = args[0];
  let database: string;
  let table: string;
  let columns: Record<string, TypeSpecImpl> | undefined;
  let options: Record<string, unknown> | undefined;
  if (args.length >= 2 && typeof args[1] === "string") {
    database = first as string;
    table = args[1];
    const third = args[2];
    const fourth = args[3];
    if (fourth !== undefined) {
      columns = third as Record<string, TypeSpecImpl> | undefined;
      options = given(fourth, "tableRef", "roles");
    } else if (third !== undefined) {
      if (isTableRefOpts(third)) options = given(third, "tableRef", "roles");
      else columns = third as Record<string, TypeSpecImpl>;
    }
  } else if (typeof first === "string" && first.includes(".")) {
    atMost('tableRef with "database.table"', 3, args.length);
    const dot = first.indexOf(".");
    if (dot === 0 || dot === first.length - 1 || first.indexOf(".", dot + 1) >= 0) {
      fail("E-NAME", `tableRef() qualified table name ${JSON.stringify(first)} must have exact "database.table" form.`, {
        suggestion: 'Pass database and table as two separate arguments if either name contains a dot.',
      });
    }
    database = first.slice(0, dot);
    table = first.slice(dot + 1);
    const second = args[1];
    const third = args[2];
    if (third !== undefined) {
      columns = second as Record<string, TypeSpecImpl> | undefined;
      options = given(third, "tableRef", "roles");
    } else if (second !== undefined) {
      if (isTableRefOpts(second)) options = given(second, "tableRef", "roles");
      else columns = second as Record<string, TypeSpecImpl>;
    }
  } else if (typeof first === "string" && (args.length === 1 || isPlainObj(args[1]))) {
    return fail("E-NAME", `tableRef() single-string name ${JSON.stringify(first)} must have "database.table" form (or pass database and table as separate arguments).`, {
      suggestion: 'Pass tableRef("database.table", columns?, options?) or tableRef("database", "table", columns?, options?).',
    });
  } else {
    database = first as string;
    table = args[1] as string;
  }
  const node = scan(database, table);
  let frame: Fr;
  if (columns === undefined) {
    const empty = Object.freeze([] as Col[]);
    frame = new Fr(node, empty, new Map([[sourceKey(database, table), empty]]), new Map());
  } else {
    const identifiers: (readonly [string, { readonly scheme: string }])[] = [];
    const cols: Col[] = entries(columns, "A column spec").map(([name, spec]) => {
      if (!spec || typeof spec !== "object" || !("rt" in spec)) fail("E-TYPE", `Column ${JSON.stringify(name)} requires a type spec from t.`);
      const colName = userName(name, "A column");
      const typedSpec = spec as TypeSpecImpl;
      if (typedSpec.brand !== undefined) identifiers.push(Object.freeze([colName, Object.freeze({ scheme: typedSpec.brand })] as const));
      return Object.freeze({ name: colName, rt: typedSpec.rt });
    });
    if (cols.length === 0) fail("E-TYPE", "A table needs at least one column.");
    const frozenCols = Object.freeze(cols);
    if (identifiers.length > 0) {
      DECLARED.set(frozenCols, scanned({ inferred: {}, annotated: { identifiers: Object.freeze(identifiers) } }));
    }
    frame = new Fr(node, frozenCols, new Map([[sourceKey(database, table), frozenCols]]), new Map());
  }
  return options?.["roles"] !== undefined ? frame.withRoles(options["roles"]) : frame;
}

/** Build a source frame for connection.view, connection.inline, or connection.query. */
export function sourceFrame(node: PlanNode, cols: readonly Col[], bindings: ReadonlyMap<string, unknown>, exec?: FrameExecutor, dicts?: readonly ResolvedDictionary[], catSources?: ReadonlyMap<string, readonly Col[]>): Fr {
  const frozenCols = Object.freeze([...cols]);
  let sources: Map<string, readonly Col[]>;
  if (node.kind === "rawQuery" && frozenCols.length > 0) {
    sources = new Map<string, readonly Col[]>([[rawQuerySourceKey(node.parts), frozenCols]]);
  } else if (node.kind === "scan" && frozenCols.length > 0) {
    sources = new Map<string, readonly Col[]>([[sourceKey(node.database, node.table), frozenCols]]);
  } else if (node.kind === "view" && catSources) {
    const vk = sourceKey(node.database, node.name);
    const viewCols = catSources.get(vk);
    if (viewCols) {
      sources = new Map<string, readonly Col[]>([[vk, viewCols]]);
    } else {
      catalogSources.set(frozenCols, catSources);
      sources = new Map<string, readonly Col[]>([[vk, frozenCols]]);
    }
  } else {
    sources = new Map<string, readonly Col[]>();
  }
  return new Fr(Object.freeze(node), frozenCols, sources, bindings, undefined, undefined, undefined, undefined, exec, dicts);
}

const EXEC_OPTS = "signal slot budget skipEstimate verify onProgress headerTimeout timeout logComment headers settings queryId traceparent cache retry params";
export const EXEC_OPT_KEYS: readonly string[] = /* @__PURE__ */ Object.freeze(EXEC_OPTS.split(" "));

// A terminal on a frame with no connection is E-OFFLINE (spec §4.1).
// On an attached frame, built terminals delegate to the connection's FrameExecutor; M3 discovery terminals wait.
for (const name of ["collect", "head", "show", "one", "maybeOne", "scalar", "exists", "count", "stream", "toArrow", "schema", "estimate", "explain", "values", "describe"]) {
  Object.defineProperty(Fr.prototype, name, {
    value(this: Fr, ...args: unknown[]) {
      if (name === "scalar" && args.length >= 1 && isPlainObject(args[0])) {
        if (args[1] !== undefined) {
          fail("E-TYPE", "scalar() cannot take both an options object as the first argument and a second options argument.", {
            suggestion: "Pass scalar(options) for a single-column frame or scalar(column, options).",
          });
        }
        given(args[0], "scalar", ...EXEC_OPT_KEYS, "strict");
      }
      const exec = execOf(this);
      if (!exec) {
        throw new ChdfError("E-OFFLINE", `${name}() requires a live connection, but this frame is offline.`, { suggestion: "Compile with sql(), or attach the frame via connection.attach(frame)." });
      }
      if (name === "collect") return exec.collect(this, args[0] as (ExecOptions & { readonly maxRows?: number }) | undefined);
      if (exec.terminal) return exec.terminal(name, this, args);
      return notYet(`Frame.${name}()`);
    },
    writable: true,
    configurable: true,
  });
}
// What each verb and built terminal takes, as the contracts give it (`Shape` in takes.ts). `filter`, `select`, `drop`,
// `dropNull`, `sortBy`, `countBy`, `groupBy`, `union`, `unionByName`, `dedup`, and `expect` take many: their contracts have a rest parameter.
strict(Fr.prototype, {
  toString: 0, col: 1, selectMatching: 1, dropMatching: 1, rename: 1, renameWith: 2, assign: 1, assignEach: 2, fillNull: 1, cast: 1,
  limit: "2 offset", after: 1, limitBy: "2 by offset", topN: "3 by ties", distinct: 0, distinctValues: "2 search match ignoreCase dropNull",
  valueCounts: "2 search match ignoreCase dropNull order", nanToNull: 0, last: "2 on tz", agg: 1, nest: 2, withTotals: 0,
  pivot: "1 by on values agg total",
  resample: "2 on by tz label fill", join: "2 on how where suffix nullsEqual expect validate knownAt recordedAt select",
  leftJoin: "2 on where suffix nullsEqual expect validate knownAt recordedAt select",
  fullJoin: "2 on where suffix nullsEqual expect validate select",
  crossJoin: "2 where suffix select",
  semiJoin: "2 on where nullsEqual expect validate",
  antiJoin: "2 on where nullsEqual expect validate",
  asofJoin: "2 on time how direction allowExact tolerance tieBreak validateMatch recordedAt suffix select", joinLocal: "3 how kind schema name suffix nullsEqual where select expect validate knownAt recordedAt time direction allowExact tolerance tieBreak validateMatch maxExternalBytes maxExternalRows", latestBy: "1 key orderBy", explode: "2 as outer", unpivot: "1 columns nameAs valueAs", pipe: 1, final: 0, sample: "2 offset", tap: 1,
  untyped: 0, typed: 0, cached: "2 quantize", bind: 1, withRoles: 1, checkCausal: "1 asOf recordedAsOf granularity vintagePolicy allowLookahead", sql: "1 codec now rewrites params", insertInto: "2 columns codec now rewrites params settings", toIR: 0, advise: 0, roles: 0, ledger: 0, info: 0,
  collect: `1 ${EXEC_OPTS} maxRows`, head: `2 ${EXEC_OPTS}`, show: `2 ${EXEC_OPTS}`, one: `1 ${EXEC_OPTS}`, maybeOne: `1 ${EXEC_OPTS}`, scalar: `2 ${EXEC_OPTS} strict`,
  exists: `1 ${EXEC_OPTS}`, count: `1 ${EXEC_OPTS}`,
  stream: `1 ${EXEC_OPTS}`, toArrow: `1 ${EXEC_OPTS}`, schema: `1 ${EXEC_OPTS}`, estimate: `1 ${EXEC_OPTS}`,
  explain: `1 ${EXEC_OPTS} indexes`,
  values: `2 search match ignoreCase dropNull limit scan window counts order ${EXEC_OPTS}`,
  describe: `1 columns top exact scan window ${EXEC_OPTS}`,
});
strict(Table.prototype, { open: 0 });
Object.freeze(Fr.prototype);
Object.freeze(Table.prototype);
