// Declarative semantic model over a chdf catalog (spec §3.2, §4.3, §5.6; decisions 0082, 0097).
//
// Pure, zero run-time dependencies, L10-clean, tree-shakeable when unused. Everything here
// expands to core chdf plan nodes (§3.1 rule 7) so planHash(), canonicalize(), toSource(),
// pass 1/2, roles, and differential tests apply without any new IR node kind.

import type {
  AggRecord,
  AnalyticalRequest,
  AnyFrame,
  Catalog,
  CatalogOfFrames,
  CatalogTypes,
  FixedDuration,
  Frame,
  Measure,
  ModelDescription,
  ModelOverlay,
  NamedDimension,
  NamedMeasure,
  RelationDef,
  RequestPolicy,
  Roles,
  RollupSpec,
  RowValue,
  Schema,
  SemanticCatalogTypes,
  SemanticModel,
  SemanticTable,
  SummarizeSpec,
  TableRelation,
  TableSemanticDef,
  TableSemanticsOverlay,
  WhereClause,
  WhereOp,
} from "../spec/contracts.ts";
import { ident } from "./classify.ts";
import { fail, nearest } from "./errors.ts";
import {
  Ex,
  NOW,
  Placeholder,
  ago,
  count,
  dictGetImpl,
  isEx,
  law,
  param,
  ranking,
  relativeDate,
  resolveDeferred,
  row,
  serverCall,
  when,
  type Node,
} from "./expr.ts";
import { call, type Fr } from "./frame.ts";
import { MAX_DEPTH, typeOf } from "./load.ts";
import type { PlanNode, SortKey } from "./plan.ts";
import { catalogSemantics, framePinned, isFrame } from "./semantics.ts";
import { given, takes } from "./takes.ts";
import { fixedDuration } from "./value.ts";

// ---- helpers -------------------------------------------------------------------------------

function plainEntries(obj: unknown, what: string, code: "E-IR" | "E-TYPE" = "E-TYPE"): [string, unknown][] {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    return fail(code, `${what} must be a plain object.`);
  }
  const proto: unknown = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return fail(code, `${what} must be a plain object with no custom prototype.`);
  }
  return Object.entries(obj);
}

function closedKeys(obj: unknown, what: string, allowed: ReadonlySet<string>, code: "E-IR" | "E-TYPE" = "E-IR"): Record<string, unknown> {
  const entries = plainEntries(obj, what, code);
  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of entries) {
    if (!allowed.has(k)) {
      const near = nearest(k, [...allowed]);
      fail(code, `${what} does not recognise ${JSON.stringify(k)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const asTypeSpec = (text: string): { readonly rt: ReturnType<typeof typeOf>; readonly text: string } => ({
  rt: typeOf(text),
  text,
});

// ---- closed IR expression replayer (snapshot -> Ex over frame.c) ---------------------------

const BIN_METHOD: Readonly<Record<string, string>> = {
  ADD: "add",
  SUB: "sub",
  MUL: "mul",
  DIV: "div",
  INT_DIV_OR_NULL: "floordiv",
  MOD_OR_NULL: "mod",
  POW: "pow",
  AND: "and",
  OR: "or",
  EQ: "eq",
  NEQ: "ne",
  LT: "lt",
  LTE: "le",
  GT: "gt",
  GTE: "ge",
};

const UNARY_METHOD: Readonly<Record<string, string>> = {
  NEG: "neg",
  NOT: "not",
  ABS: "abs",
  IS_NULL: "isNull",
  IS_NAN: "isNaN",
  NAN_TO_NULL: "nanToNull",
};

type DynMethods = Record<string, (...args: unknown[]) => Ex>;

/**
 * Replays a validated closed IR expression `Node` (stored in a catalog snapshot) into fluent `Ex`
 * calls against `cols`. Depth is bounded by `MAX_DEPTH` (L13) and raw SQL fragments are refused
 * (L8, L11).
 */
function replayNode(node: Node, cols: Readonly<Record<string, Ex>>, vars: ReadonlyMap<string, Ex> = new Map(), depth = 0): Ex {
  if (depth > MAX_DEPTH) fail("E-IR", `Semantic expression is nested deeper than ${MAX_DEPTH} (L13).`);
  const ex = (n: Node, v = vars): Ex => replayNode(n, cols, v, depth + 1);
  const sortKeys = (keys: readonly SortKey[]) => keys.map((k) => ({ by: ex(k.expr), dir: k.dir, nulls: k.nulls }));
  const durStr = (d: { readonly kind: "fixed"; readonly ns: string } | { readonly kind: "calendar"; readonly months: number }): string =>
    d.kind === "fixed" ? `${d.ns}ns` : `${d.months}mo`;

  switch (node.kind) {
    case "col": {
      if (Object.hasOwn(cols, node.name)) return cols[node.name]!;
      const near = nearest(node.name, Object.keys(cols));
      return fail("E-NAME", `There is no column ${JSON.stringify(node.name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    case "var": {
      const bound = vars.get(node.name);
      return bound ?? fail("E-IR", `Unbound lambda variable ${JSON.stringify(node.name)} in semantic expression.`);
    }
    case "lit":
      return new Ex(node, "row", typeOf(node.type), false);
    case "param":
      if (node.type) return (node.optional ? param.optional(node.name, asTypeSpec(node.type)) : param(node.name, asTypeSpec(node.type))) as unknown as Ex;
      return (node.optional ? param.optional(node.name) : param(node.name)) as unknown as Ex;
    case "relativeTime":
      if (node.date) return relativeDate(node.back, node.date);
      return node.back.ns === "0" ? NOW : ago(`${node.back.ns}ns`);
    case "unary":
      return (ex(node.arg) as unknown as DynMethods)[UNARY_METHOD[node.op]!]!();
    case "bin": {
      let lhs = ex(node.lhs);
      let rhs = ex(node.rhs);
      if (lhs.grain === "agg" && node.rhs.kind === "lit") rhs = new Ex(rhs.node, "agg", rhs.rt, false);
      if (rhs.grain === "agg" && node.lhs.kind === "lit") lhs = new Ex(lhs.node, "agg", lhs.rt, false);
      return (lhs as unknown as DynMethods)[BIN_METHOD[node.op]!]!(rhs);
    }
    case "decimalDiv": {
      let num = ex(node.num);
      let den = ex(node.den);
      if (num.grain === "agg" && node.den.kind === "lit") den = new Ex(den.node, "agg", den.rt, false);
      if (den.grain === "agg" && node.num.kind === "lit") num = new Ex(num.node, "agg", num.rt, false);
      return num.div(den);
    }
    case "in": {
      const arg = ex(node.arg);
      if (node.values.length === 1 && node.values[0]!.kind === "param" && node.values[0]!.many) {
        const p = node.values[0]!;
        return arg.isIn(p.optional ? param.optional(p.name) : param(p.name));
      }
      const vals = node.values.map((v) => {
        if (v.kind === "lit") return v.value;
        return fail("E-IR", "Unsupported non-literal entry in IN list of semantic expression.");
      });
      return arg.isIn(vals);
    }
    case "case": {
      const branches = node.branches.map(([c, v]) => [ex(c), ex(v)] as const);
      return when(branches, node.otherwise === null ? undefined : ex(node.otherwise));
    }
    case "cast":
      return ex(node.arg).cast(asTypeSpec(node.to));
    case "as":
      return ex(node.arg).as(asTypeSpec(node.type));
    case "at": {
      if (node.key.kind !== "lit") return fail("E-IR", "Dynamic key in at() of semantic expression is not supported.");
      const key = node.key.type === "String" ? node.key.value : Number(node.key.value);
      return ex(node.base).at(key);
    }
    case "dictGet": {
      const keys = node.keys.map((k) => ex(k));
      const opts = node.orNull ? { orNull: true as const } : node.default ? { default: ex(node.default) } : undefined;
      return dictGetImpl(node.dictionary, node.attribute, keys.length === 1 ? keys[0]! : keys, opts);
    }
    case "builtin": {
      const [recv, ...rest] = node.args;
      const target = ex(recv!) as unknown as Record<string, DynMethods>;
      const opt = node.options;
      const argVal = (a: Node): unknown => {
        if (a.kind === "lit") {
          if (/^U?Int/.test(a.type)) return Number(a.value);
          return a.value;
        }
        if (a.kind === "lambda") {
          const pName = a.params[0]!;
          return (item: Ex) => {
            const inner = new Map(vars);
            inner.set(pName, item);
            return ex(a.body, inner);
          };
        }
        return ex(a);
      };
      if (node.name === "plus" || node.name === "minus") {
        return (target as unknown as DynMethods)[node.name]!(durStr(opt.length!));
      }
      if (node.name === "keys") return (target as unknown as DynMethods)["keys"]!();
      if (node.name === "round") return (target as unknown as DynMethods)["round"]!(opt.decimals);
      if (node.name === "ln" || node.name === "exp" || node.name === "sqrt" || node.name === "erf" || node.name === "erfc") {
        return (target as unknown as DynMethods)[node.name]!();
      }
      const [ns, method] = node.name.split(".") as [string, string];
      if (node.name === "dt.diff") {
        return target[ns]![method]!(ex(rest[0]!), opt.unit!);
      }
      if (node.name === "str.concat") {
        return target[ns]![method]!(...rest.map((a) => ex(a)));
      }
      const callArgs = rest.map(argVal);
      if (node.name === "dt.floor") {
        return target[ns]![method]!(durStr(opt.every!), opt.tz ? { tz: opt.tz } : undefined);
      }
      if (opt.tz !== undefined) callArgs.push({ tz: opt.tz });
      return target[ns]![method]!(...callArgs);
    }
    case "agg": {
      const whereEx = node.where ? ex(node.where) : undefined;
      const args = node.args.map((a) => ex(a));
      const { p, ddof, minCount, orderBy, halflife, approx } = node.options;
      const orderOpt = orderBy ? { orderBy: sortKeys(orderBy) } : undefined;
      let made: Ex;
      if (node.kernel === "rowNumber" || node.kernel === "rank" || node.kernel === "denseRank") {
        made = ranking(node.kernel, orderOpt);
      } else if (args.length === 0) {
        made = count();
      } else {
        const first = args[0]!;
        switch (node.kernel) {
          case "first":
          case "last":
            made = first[node.kernel](orderOpt);
            break;
          case "ewm":
            made = first.ewm({ halflife: halflife && "rows" in halflife ? { rows: halflife.rows } : `${halflife!.ns}ns`, ...orderOpt });
            break;
          case "quantile":
            made = first.quantile(Number(p), approx !== undefined ? { approx } : undefined);
            break;
          case "sum":
            made = minCount !== undefined ? first.sum({ minCount }) : first.sum();
            break;
          case "nunique":
            made = approx !== undefined ? first.nunique({ approx }) : first.nunique();
            break;
          case "std":
          case "var":
            made = ddof !== undefined ? first[node.kernel]({ ddof }) : first[node.kernel]();
            break;
          case "cov":
            made = ddof !== undefined ? first.cov(args[1]!, { ddof }) : first.cov(args[1]!);
            break;
          case "corr":
          case "wavg":
            made = first[node.kernel](args[1]!);
            break;
          default:
            made = (first as unknown as DynMethods)[node.kernel]!();
        }
      }
      if (whereEx) made = made.where(whereEx);
      if (node.distinct) made = made.distinct();
      return made;
    }
    case "call":
    case "aggCall":
      return serverCall(node.fn, node.args.map((a) => ex(a)), node.kind === "aggCall", node.params.map((p) => ex(p)));
    case "shift":
      return ex(node.arg).shift(node.n, { by: node.by.map((k) => ex(k)), orderBy: sortKeys(node.orderBy) });
    case "window": {
      const body = ex(node.body);
      const { scope } = node;
      const by = scope.by.map((k) => ex(k));
      if (scope.kind === "over") return body.over({ by, support: scope.support });
      if (scope.kind === "cum") return body.cum({ by, orderBy: sortKeys(scope.orderBy), support: scope.support });
      const shape =
        scope.frame.kind === "rows"
          ? { rows: scope.frame.n, orderBy: sortKeys(scope.frame.orderBy) }
          : { window: `${scope.frame.length.ns}ns`, on: ex(scope.frame.on), closed: scope.frame.closed };
      return body.roll({ ...shape, by, minPeriods: scope.minPeriods, support: scope.support });
    }
    case "raw":
      return fail("E-IR", "Raw SQL fragments are not permitted in semantic model expressions (L8, L11).");
    default:
      return fail("E-IR", `Unsupported expression node kind ${(node as { kind?: string }).kind} in semantic model.`);
  }
}

// ---- internal model representation ---------------------------------------------------------

interface StoredMeasure {
  readonly name: string;
  readonly node: Node;
  readonly description?: string;
  readonly unit?: string;
}

interface StoredDimension {
  readonly name: string;
  readonly node: Node;
  readonly description?: string;
}

type StoredRelation =
  | {
      readonly kind: "equi";
      readonly name: string;
      readonly targetDb: string;
      readonly targetTable: string;
      readonly on: readonly (readonly [left: string, right: string])[];
      readonly expect: "1:1" | "m:1";
      readonly how: "left" | "inner";
    }
  | {
      readonly kind: "asof";
      readonly name: string;
      readonly targetDb: string;
      readonly targetTable: string;
      readonly on: readonly (readonly [left: string, right: string])[];
      readonly time: readonly [left: string, right: string];
      readonly direction: "backward" | "forward";
      readonly tolerance?: FixedDuration;
      readonly allowExact: boolean;
      readonly how: "left" | "inner";
      readonly tieBreak?: "unique" | readonly string[];
    };

interface ModelTableEntry {
  readonly database: string;
  readonly table: string;
  readonly frame: Fr;
  readonly measures: ReadonlyMap<string, StoredMeasure>;
  readonly dimensions: ReadonlyMap<string, StoredDimension>;
  readonly relations: ReadonlyMap<string, StoredRelation>;
  readonly roles?: Roles;
}

interface ModelInternals {
  readonly byKey: ReadonlyMap<string, ModelTableEntry>;
  readonly byShort: ReadonlyMap<string, readonly ModelTableEntry[]>;
  readonly ordered: readonly ModelTableEntry[];
}

const MODELS = /* @__PURE__ */ new WeakMap<object, ModelInternals>();
const TABLE_ENTRIES = /* @__PURE__ */ new WeakMap<object, { readonly model: ModelInternals; readonly entry: ModelTableEntry }>();

const tableKey = (database: string, table: string): string => `${database}.${table}`;

function resolveTable(internals: ModelInternals, name: string): ModelTableEntry {
  const direct = internals.byKey.get(name);
  if (direct) return direct;
  const matches = internals.byShort.get(name);
  if (matches && matches.length === 1) return matches[0]!;
  if (matches && matches.length > 1) {
    return fail("E-NAME", `Table name ${JSON.stringify(name)} is ambiguous across databases (${matches.map((m) => tableKey(m.database, m.table)).join(", ")}).`, {
      suggestion: "Qualify the table as database.table.",
    });
  }
  const all = [...internals.byKey.keys()];
  const near = nearest(name, all);
  return fail("E-NAME", `Unknown model table ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
}

function parseRelationOn(
  relName: string,
  rawOn: string | readonly (string | readonly [string, string])[] | Readonly<Record<string, string>> | undefined,
): (readonly [string, string])[] {
  if (rawOn === undefined) return [];
  if (typeof rawOn === "string") return [[ident(rawOn), ident(rawOn)]];
  if (Array.isArray(rawOn)) {
    return rawOn.map((entry) =>
      Array.isArray(entry) ? ([ident(entry[0]), ident(entry[1])] as const) : ([ident(entry), ident(entry)] as const),
    );
  }
  return plainEntries(rawOn, `Relation ${JSON.stringify(relName)} on`).map(([l, r]) => [ident(l), ident(r)] as const);
}

function normalizeRelation(database: string, relName: string, def: RelationDef | TableRelation): StoredRelation {
  ident(relName);
  const to = typeof def.to === "string" ? { database, table: def.to } : { database: def.to.database ?? database, table: def.to.table };
  ident(to.database);
  ident(to.table);
  const how = def.how ?? "left";
  if (how !== "left" && how !== "inner") fail("E-TYPE", `Relation ${JSON.stringify(relName)} has invalid join how ${JSON.stringify(how)}.`);

  if (def.kind === "asof") {
    given(def, `Relation ${JSON.stringify(relName)}`, "kind", "name", "to", "on", "time", "direction", "tolerance", "allowExact", "how", "tieBreak");
    if (!Array.isArray(def.time) || def.time.length !== 2) {
      fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} requires time: [leftCol, rightCol].`);
    }
    const time: readonly [string, string] = Object.freeze([ident(def.time[0]), ident(def.time[1])] as const);
    const direction = def.direction ?? "backward";
    if (direction !== "backward" && direction !== "forward") {
      fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} direction must be "backward" or "forward", got ${JSON.stringify(direction)}.`);
    }
    const allowExact = def.allowExact ?? true;
    if (typeof allowExact !== "boolean") {
      fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} allowExact must be boolean.`);
    }
    let tolerance: FixedDuration | undefined;
    if (def.tolerance !== undefined) {
      tolerance =
        typeof def.tolerance === "object" && def.tolerance !== null && "kind" in def.tolerance && (def.tolerance as FixedDuration).kind === "fixed"
          ? Object.freeze({ kind: "fixed" as const, ns: (def.tolerance as FixedDuration).ns })
          : fixedDuration(def.tolerance);
    }
    let tieBreak: "unique" | readonly string[] | undefined;
    if (def.tieBreak !== undefined) {
      tieBreak =
        def.tieBreak === "unique"
          ? "unique"
          : Array.isArray(def.tieBreak)
            ? Object.freeze(def.tieBreak.map(ident))
            : Object.freeze([ident(def.tieBreak as string)]);
    }
    const on = parseRelationOn(relName, def.on);
    return Object.freeze({
      kind: "asof" as const,
      name: relName,
      targetDb: to.database,
      targetTable: to.table,
      on: Object.freeze(on),
      time,
      direction,
      ...(tolerance !== undefined ? { tolerance } : {}),
      allowExact,
      how,
      ...(tieBreak !== undefined ? { tieBreak } : {}),
    });
  }

  if (def.kind !== undefined && def.kind !== "equi") {
    fail("E-TYPE", `Relation ${JSON.stringify(relName)} has unsupported kind ${JSON.stringify(def.kind)}.`);
  }
  if (def.expect !== "1:1" && def.expect !== "m:1") {
    return fail("E-ROLE", `Relation ${JSON.stringify(relName)} has expect ${JSON.stringify(def.expect)}: declarative relations must be "m:1" or "1:1" to prevent fan-out.`);
  }
  const on = parseRelationOn(relName, def.on);
  if (!on.length) fail("E-TYPE", `Relation ${JSON.stringify(relName)} must name at least one join key.`);
  return Object.freeze({ kind: "equi" as const, name: relName, targetDb: to.database, targetTable: to.table, on: Object.freeze(on), expect: def.expect, how });
}

function evalDefRecord(
  frame: Fr,
  source: ((r: any) => Record<string, unknown>) | Record<string, unknown>,
  what: string,
  expectedGrain: "agg" | "row",
): Map<string, Ex> {
  const raw = typeof source === "function" ? call(source, what, frame.c) : source;
  const out = new Map<string, Ex>();
  for (const [name, val] of plainEntries(raw, what)) {
    ident(name);
    const resolved = resolveDeferred(val, frame.cols.length ? frame.c : undefined);
    if (!isEx(resolved)) fail("E-TYPE", `${what} entry ${JSON.stringify(name)} must be an expression.`);
    if (resolved.grain !== expectedGrain) {
      fail("E-COMBO", `${what} entry ${JSON.stringify(name)} must be a ${expectedGrain === "agg" ? "reduction" : "row expression"}.`);
    }
    out.set(name, resolved);
  }
  return out;
}

// ---- relation expansion + §8.4 fan-out refusal ---------------------------------------------

/** Collects every column name referenced by a closed IR expression node (iterative, L13-safe). */
function nodeCols(root: Node): Set<string> {
  const out = new Set<string>();
  const stack: unknown[] = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    const n = cur as Node;
    if (n.kind === "col") out.add(n.name);
    else for (const v of Object.values(n)) stack.push(v);
  }
  return out;
}

interface JoinedContext {
  readonly frame: Fr;
  /** Maps dotted path (e.g. "customer.region") -> resolved expression on `frame`. */
  readonly resolvePath: (path: string) => Ex;
  /** Maps dotted path -> column name on `frame` when it is a direct column after joins. */
  readonly columnName: (path: string) => string | undefined;
}

function expandRelations(
  internals: ModelInternals | undefined,
  base: ModelTableEntry | undefined,
  startFrame: Fr,
  dottedPaths: readonly string[],
): JoinedContext {
  // Pre-collect referenced leaves and child-relation left keys per hop prefix so each target
  // frame is projected down to only the columns needed before joining (keeps SQL lean and avoids
  // dragging unreferenced Array/Map/Opaque columns across LEFT JOINs under S8).
  const splitPaths: (readonly string[])[] = [];
  const leavesByPrefix = new Map<string, Set<string>>();
  const childrenByPrefix = new Map<string, Set<string>>();
  for (const path of dottedPaths) {
    const parts = path.split(".");
    if (parts.length < 2 || parts.some((p) => !p)) {
      fail("E-NAME", `Invalid relation path ${JSON.stringify(path)}.`);
    }
    splitPaths.push(parts);
    const leafPrefix = parts.slice(0, -1).join(".");
    let leaves = leavesByPrefix.get(leafPrefix);
    if (!leaves) leavesByPrefix.set(leafPrefix, (leaves = new Set()));
    leaves.add(parts[parts.length - 1]!);
    for (let i = 1; i < parts.length - 1; i++) {
      const parentPrefix = parts.slice(0, i).join(".");
      let children = childrenByPrefix.get(parentPrefix);
      if (!children) childrenByPrefix.set(parentPrefix, (children = new Set()));
      children.add(parts[i]!);
    }
  }

  let current = startFrame;
  // Maps relation prefix (e.g. "customer" or "lease.property") -> { entry, colMap: targetCol -> colNameOnCurrent }
  const joined = new Map<string, { readonly entry: ModelTableEntry; readonly colMap: ReadonlyMap<string, string> }>();

  const ensureHop = (hops: readonly string[]): { readonly entry: ModelTableEntry; readonly colMap: ReadonlyMap<string, string> } => {
    const prefix = hops.join(".");
    const existing = joined.get(prefix);
    if (existing) return existing;
    if (!internals || !base) {
      return fail("E-NAME", `Relation path ${JSON.stringify(prefix)} requires a SemanticModel with declared relations.`);
    }
    const relName = hops[hops.length - 1]!;
    const parent = hops.length === 1 ? { entry: base, colMap: undefined as ReadonlyMap<string, string> | undefined } : ensureHop(hops.slice(0, -1));
    const rel = parent.entry.relations.get(relName);
    if (!rel) {
      const near = nearest(relName, [...parent.entry.relations.keys()]);
      return fail("E-NAME", `Table ${tableKey(parent.entry.database, parent.entry.table)} has no declared relation ${JSON.stringify(relName)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    const target = internals.byKey.get(tableKey(rel.targetDb, rel.targetTable));
    if (!target) {
      return fail("E-NAME", `Relation ${JSON.stringify(relName)} targets unknown table ${JSON.stringify(tableKey(rel.targetDb, rel.targetTable))}.`);
    }
    // Determine the minimal column set needed from `target.frame` at this hop.
    const needed = new Set<string>();
    for (const [, rk] of rel.on) needed.add(rk);
    const asofTieBreak =
      rel.kind === "asof"
        ? rel.tieBreak ?? (target.frame.roles().roles.tieBreakSeq ? [target.frame.roles().roles.tieBreakSeq!] : "unique")
        : undefined;
    if (rel.kind === "asof") {
      needed.add(rel.time[1]);
      if (Array.isArray(asofTieBreak)) for (const tb of asofTieBreak) needed.add(tb);
    }
    for (const leaf of leavesByPrefix.get(prefix) ?? []) {
      const dim = target.dimensions.get(leaf);
      if (dim) for (const col of nodeCols(dim.node)) needed.add(col);
      else needed.add(leaf);
    }
    for (const childRelName of childrenByPrefix.get(prefix) ?? []) {
      const childRel = target.relations.get(childRelName);
      if (childRel) {
        for (const [lk] of childRel.on) needed.add(lk);
        if (childRel.kind === "asof") needed.add(childRel.time[0]);
      }
    }
    const available = new Set(target.frame.cols.map((c) => c.name));
    const keep = target.frame.cols.map((c) => c.name).filter((name) => needed.has(name));
    const rightFrame =
      target.frame.cols.length > 0 && keep.length > 0 && keep.length < target.frame.cols.length && rel.on.every(([, rk]) => available.has(rk)) && (rel.kind !== "asof" || available.has(rel.time[1]))
        ? target.frame.select(...keep)
        : target.frame;

    // Build mapped-key join on current frame's column names.
    const onMap: Record<string, string> = Object.create(null);
    const rightKeyToLeft = new Map<string, string>();
    for (const [lk, rk] of rel.on) {
      const actualLeft = parent.colMap ? parent.colMap.get(lk) ?? lk : lk;
      onMap[actualLeft] = rk;
      rightKeyToLeft.set(rk, actualLeft);
    }
    const suffix = `__${prefix.replaceAll(".", "__")}`;
    const leftNames = new Set(current.cols.map((c) => c.name));
    let rightColsOut = rightFrame.cols;
    const origToJoinedRight = new Map<string, string>();
    if (rel.kind === "asof") {
      const actualLeftTime = parent.colMap ? parent.colMap.get(rel.time[0]) ?? rel.time[0] : rel.time[0];
      const asofOn: string[] = [];
      let asofRight = rightFrame;
      let actualRightTime = rel.time[1];
      let actualTieBreak: readonly string[] | "unique" = asofTieBreak!;
      const renameMap: Record<string, string> = Object.create(null);
      const rightNames = new Set(rightFrame.cols.map((c) => c.name));
      const rightKeySet = new Set(rel.on.map(([, rk]) => rk));
      const targetLeftKeys = new Set<string>();
      for (const [lk, rk] of rel.on) {
        const actualLeft = parent.colMap ? parent.colMap.get(lk) ?? lk : lk;
        asofOn.push(actualLeft);
        targetLeftKeys.add(actualLeft);
        if (rk !== actualLeft) {
          renameMap[rk] = actualLeft;
          origToJoinedRight.set(rk, actualLeft);
        }
      }
      // If a non-key right column collides with a renamed key target, move it out of the way first.
      for (const name of rightNames) {
        if (!rightKeySet.has(name) && targetLeftKeys.has(name)) {
          let fresh = `${name}${suffix}_col`;
          while (rightNames.has(fresh) || targetLeftKeys.has(fresh)) fresh += "_";
          renameMap[name] = fresh;
          origToJoinedRight.set(name, fresh);
        }
      }
      if (Object.keys(renameMap).length > 0) {
        asofRight = rightFrame.rename(renameMap);
        actualRightTime = origToJoinedRight.get(actualRightTime) ?? actualRightTime;
        if (Array.isArray(actualTieBreak)) {
          actualTieBreak = actualTieBreak.map((tb) => origToJoinedRight.get(tb) ?? tb);
        }
        rightColsOut = rightFrame.cols;
      }
      current = current.asofJoin(asofRight, {
        ...(asofOn.length ? { on: asofOn } : {}),
        time: [actualLeftTime, actualRightTime],
        how: rel.how,
        direction: rel.direction,
        allowExact: rel.allowExact,
        ...(rel.tolerance ? { tolerance: `${rel.tolerance.ns}ns` } : {}),
        tieBreak: actualTieBreak,
        suffix,
      });
    } else {
      // §8.4 / #168 Part 4: probe without `expect` so bind.ts checks rightFrame's actual uniqueness evidence;
      // refuse any potential fan-out join with E-LAW instead of advising.
      const probe = current.join(rightFrame, { on: onMap, how: rel.how, suffix });
      const fanout = probe.advise().find((a) => a.code === "A-FANOUT");
      if (fanout) {
        const rkList = rel.on.map(([, rk]) => rk).join(", ");
        return fail(
          "E-LAW",
          `Relation ${JSON.stringify(relName)} to ${tableKey(target.database, target.table)} has no uniqueness evidence on [${rkList}] (§8.4): summarize() refuses potential fan-out joins that would multiply measures.`,
          { suggestion: `Annotate ${target.table} with entityKeys and uniqueKeys: true, declare unique: [${JSON.stringify(rel.on.map(([, rk]) => rk))}] in createModel(), or prove it with law.unique() / latestBy().` },
        );
      }
      current = current.join(rightFrame, { on: onMap, how: rel.how, expect: rel.expect, suffix });
    }
    const colMap = new Map<string, string>();
    for (const col of rightColsOut) {
      if (rightKeyToLeft.has(col.name)) {
        colMap.set(col.name, rightKeyToLeft.get(col.name)!);
      } else {
        const rightName = origToJoinedRight.get(col.name) ?? col.name;
        colMap.set(col.name, leftNames.has(rightName) ? `${rightName}${suffix}` : rightName);
      }
    }
    const rec = { entry: target, colMap };
    joined.set(prefix, rec);
    return rec;
  };

  for (const parts of splitPaths) {
    const { entry, colMap } = ensureHop(parts.slice(0, -1));
    const leaf = parts[parts.length - 1]!;
    if (!colMap.has(leaf) && !entry.dimensions.has(leaf)) {
      const avail = [...entry.frame.cols.map((c) => c.name), ...entry.dimensions.keys()];
      const near = nearest(leaf, avail);
      fail("E-NAME", `Related table ${tableKey(entry.database, entry.table)} has no column or dimension ${JSON.stringify(leaf)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
  }

  const mappedNamespace = (colMap: ReadonlyMap<string, string>, frame: Fr): Readonly<Record<string, Ex>> => {
    const ns: Record<string, Ex> = Object.create(null);
    for (const [orig, actual] of colMap) ns[orig] = frame.col(actual);
    return Object.freeze(ns);
  };

  return {
    frame: current,
    columnName: (path: string): string | undefined => {
      if (!path.includes(".")) return path in current.c ? path : undefined;
      const parts = path.split(".");
      const rec = joined.get(parts.slice(0, -1).join("."));
      return rec?.colMap.get(parts[parts.length - 1]!);
    },
    resolvePath: (path: string): Ex => {
      if (!path.includes(".")) {
        const dim = base?.dimensions.get(path);
        if (dim) return replayNode(dim.node, current.c);
        return current.col(path);
      }
      const parts = path.split(".");
      const rec = joined.get(parts.slice(0, -1).join("."));
      if (!rec) return fail("E-NAME", `Unresolved relation path ${JSON.stringify(path)}.`);
      const leaf = parts[parts.length - 1]!;
      const dim = rec.entry.dimensions.get(leaf);
      if (dim) return replayNode(dim.node, mappedNamespace(rec.colMap, current));
      const actual = rec.colMap.get(leaf);
      if (!actual) return fail("E-NAME", `Related table ${tableKey(rec.entry.database, rec.entry.table)} has no column ${JSON.stringify(leaf)}.`);
      return current.col(actual);
    },
  };
}

// ---- summarize() core expansion (§3.1 rule 7) ----------------------------------------------

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v) || isEx(v) || v instanceof Placeholder) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function collectDottedFromWhere(where: unknown, out: Set<string>): void {
  if (where === undefined) return;
  if (Array.isArray(where)) {
    for (const item of where) collectDottedFromWhere(item, out);
    return;
  }
  if (isPlainRecord(where)) {
    for (const key of Object.keys(where)) if (key.includes(".")) out.add(key);
  }
}

function summarizeImpl(
  frame: Fr,
  spec: SummarizeSpec<any, any, any>,
  internals?: ModelInternals,
  entry?: ModelTableEntry,
  rollupTargets?: readonly (readonly [string, Measure])[],
): Fr {
  given(spec, "summarize", "by", "measures", "where", "last", "every", "on", "tz", "orderBy", "limit", "offset");

  const byItems = spec.by === undefined ? [] : Array.isArray(spec.by) ? spec.by : [spec.by];
  const dotted = new Set<string>();
  for (const item of byItems) if (typeof item === "string" && item.includes(".")) dotted.add(item);
  collectDottedFromWhere(spec.where, dotted);

  // 1. Expand any declared m:1 relations referenced in `by` or `where`.
  const ctx = expandRelations(internals, entry, frame, [...dotted]);
  let current = ctx.frame;

  // 2. Apply `last` relative time window if requested.
  if (spec.last !== undefined) {
    const lastOpts: { on?: string; tz?: string } = {};
    if (spec.on !== undefined) lastOpts.on = spec.on;
    if (spec.tz !== undefined) lastOpts.tz = spec.tz;
    current = current.last(spec.last, Object.keys(lastOpts).length ? lastOpts : undefined);
  }

  // 3. Apply `where` filter criteria (supporting dotted relation keys in FilterRecord).
  if (spec.where !== undefined) {
    const items = Array.isArray(spec.where) ? spec.where : [spec.where];
    const mapped: unknown[] = [];
    for (const item of items) {
      if (isPlainRecord(item)) {
        const rec: Record<string, unknown> = Object.create(null);
        for (const [k, v] of Object.entries(item)) {
          if (v === undefined) continue;
          if (k.includes(".")) {
            const actual = ctx.columnName(k);
            if (actual) {
              rec[actual] = v;
            } else {
              // Derived dimension on a related table: build explicit predicate expression.
              const ex = ctx.resolvePath(k);
              mapped.push(Array.isArray(v) ? ex.isIn(v) : ex.eq(v));
            }
          } else if (entry?.dimensions.has(k) && !(k in current.c)) {
            const ex = ctx.resolvePath(k);
            mapped.push(Array.isArray(v) ? ex.isIn(v) : ex.eq(v));
          } else {
            rec[k] = v;
          }
        }
        if (Object.keys(rec).length) mapped.push(rec);
      } else {
        mapped.push(item);
      }
    }
    if (mapped.length) current = current.filter(...mapped);
  }

  // 4. Resolve `by` keys into bare names and/or computed expressions.
  const byNames: string[] = [];
  const byExprs: Record<string, Ex> = Object.create(null);
  let hasComputedBy = false;
  for (const item of byItems) {
    if (typeof item === "string") {
      if (item.includes(".")) {
        byNames.push(item);
        byExprs[item] = ctx.resolvePath(item);
        hasComputedBy = true;
      } else if (entry?.dimensions.has(item)) {
        byNames.push(item);
        byExprs[item] = replayNode(entry.dimensions.get(item)!.node, current.c);
        hasComputedBy = true;
      } else {
        byNames.push(item);
        byExprs[item] = current.col(item);
      }
    } else if (isPlainRecord(item)) {
      for (const [alias, rawVal] of Object.entries(item)) {
        ident(alias);
        byNames.push(alias);
        byExprs[alias] = row(resolveDeferred(rawVal, current.cols.length ? current.c : undefined), `The group key ${alias}`);
        hasComputedBy = true;
      }
    } else {
      fail("E-TYPE", "summarize() by entries must be column/dimension names or expression records.");
    }
  }

  // 5. Resolve `measures` (declared names and/or inline AggRecord).
  const measureRecord: Record<string, Ex> = Object.create(null);
  const addInline = (rec: Record<string, unknown>): void => {
    for (const [name, rawVal] of plainEntries(rec, "summarize measures")) {
      ident(name);
      if (name in measureRecord) fail("E-DUPCOL", `summarize() names measure ${JSON.stringify(name)} twice.`);
      const resolved = resolveDeferred(rawVal, current.cols.length ? current.c : undefined);
      if (!isEx(resolved) || resolved.grain !== "agg") {
        fail("E-COMBO", `The measure ${JSON.stringify(name)} is not a reduction.`);
      }
      measureRecord[name] = resolved;
    }
  };
  const measureItems = Array.isArray(spec.measures) ? spec.measures : [spec.measures];
  for (const item of measureItems) {
    if (typeof item === "string") {
      if (!entry) fail("E-NAME", `Named measure ${JSON.stringify(item)} requires a SemanticModel.`);
      const def = entry!.measures.get(item);
      if (!def) {
        const near = nearest(item, [...entry!.measures.keys()]);
        fail("E-NAME", `Table ${tableKey(entry!.database, entry!.table)} has no declared measure ${JSON.stringify(item)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
      }
      if (item in measureRecord) fail("E-DUPCOL", `summarize() names measure ${JSON.stringify(item)} twice.`);
      measureRecord[item] = replayNode(def!.node, current.c);
    } else if (isPlainRecord(item)) {
      addInline(item);
    } else {
      fail("E-TYPE", "summarize() measures must be declared measure names or an aggregate record.");
    }
  }
  if (!Object.keys(measureRecord).length) fail("E-TYPE", "summarize() requires at least one measure.");

  if (rollupTargets?.length) {
    const allowedCols = new Set<string>([...byNames, ...framePinned(current)]);
    for (const [colName, role] of rollupTargets) {
      if (role.kind === "none") continue;
      for (const companion of [...(role.currencyColumn !== undefined ? [role.currencyColumn] : []), ...(role.unitColumn !== undefined ? [role.unitColumn] : []), ...(role.qualifiedBy ?? [])]) {
        if (!allowedCols.has(companion)) {
          fail("E-ROLE", `Measure ${JSON.stringify(colName)} aggregates ${JSON.stringify(colName)}, whose companion column ${JSON.stringify(companion)} is neither a group key nor pinned to a single value.`);
        }
      }
    }
  }

  // 6. Aggregate via resample() (when `every` given), groupBy(), or whole-frame agg().
  let outputKeys: string[];
  if (spec.every !== undefined) {
    const on = spec.on ?? current.roles().roles.eventTime;
    if (!on) fail("E-TYPE", "summarize() with every needs a time column, and this frame has no eventTime role.", { suggestion: "Pass { on }, or declare the eventTime role." });
    if (hasComputedBy) {
      const assigned: Record<string, Ex> = Object.create(null);
      for (const name of byNames) if (!(name in current.c) || byExprs[name] !== current.c[name]) assigned[name] = byExprs[name]!;
      if (Object.keys(assigned).length) current = current.assign(assigned);
    }
    const resampleOpts: { on: string; by?: readonly string[]; tz?: string } = { on };
    if (byNames.length) resampleOpts.by = byNames;
    if (spec.tz !== undefined) resampleOpts.tz = spec.tz;
    current = current.resample(spec.every, resampleOpts).agg(measureRecord);
    outputKeys = [on, ...byNames];
  } else if (byNames.length) {
    current = (hasComputedBy ? current.groupBy(byExprs) : current.groupBy(byNames)).agg(measureRecord);
    outputKeys = byNames;
  } else {
    current = current.agg(measureRecord);
    outputKeys = [];
  }

  // 7. Sort: explicit `orderBy`, or total ascending order on output keys so order is stated (I2).
  if (spec.orderBy !== undefined) {
    if (Array.isArray(spec.orderBy)) {
      if (spec.orderBy.length) current = current.sortBy(...spec.orderBy);
    } else {
      current = current.sortBy(spec.orderBy);
    }
  } else if (outputKeys.length) {
    current = current.sortBy(...outputKeys);
  }

  // 8. Limit / offset.
  if (spec.limit !== undefined) {
    current = current.limit(spec.limit, spec.offset !== undefined ? { offset: spec.offset } : undefined);
  } else if (spec.offset !== undefined) {
    fail("E-TYPE", "summarize() offset requires limit.");
  }

  return current;
}

// ---- role-driven rollup() (§8.1, #168 Part 3) ----------------------------------------------

function rollupImpl(frame: Fr, spec: RollupSpec<any> = {}, internals?: ModelInternals, entry?: ModelTableEntry): Fr {
  given(spec, "rollup", "by", "every", "on", "tz", "where", "last", "columns", "orderBy", "limit", "offset");

  const { roles } = frame.roles();
  const roleMap = new Map<string, Measure>(roles.measures ?? []);
  const byItems = spec.by === undefined ? [] : Array.isArray(spec.by) ? spec.by : [spec.by];
  const bySet = new Set<string>(byItems);
  const timeCol = spec.on ?? roles.eventTime;

  let targets: readonly (readonly [string, Measure])[];
  if (spec.columns !== undefined) {
    if (!Array.isArray(spec.columns) || !spec.columns.length) fail("E-TYPE", "rollup() columns must be a non-empty list of column names.");
    targets = spec.columns.map((colName) => {
      frame.col(colName); // verifies column exists (E-NAME)
      const role = roleMap.get(colName);
      if (!role) {
        return fail("E-ROLE", `Column ${JSON.stringify(colName)} has no measure role and cannot be rolled up automatically (spec §8.1).`, {
          suggestion: "Declare its measure role with withRoles({ measures }) or use summarize() with an explicit reduction.",
        });
      }
      return [colName, role] as const;
    });
  } else {
    targets = (roles.measures ?? []).filter(([colName]) => !bySet.has(colName) && colName !== timeCol);
    if (!targets.length) {
      return fail("E-ROLE", "This frame has no measure roles to roll up (spec §8.1).", {
        suggestion: "Declare measure roles with withRoles({ measures }) or catalog annotations, or use summarize().",
      });
    }
  }

  const measureRecord: Record<string, Ex> = Object.create(null);
  for (const [colName, role] of targets) {
    if (role.kind === "additive") {
      measureRecord[colName] = frame.col(colName).sum();
    } else if (role.kind === "ratio") {
      const hasNum = role.numerator in frame.c;
      const hasDen = role.denominator in frame.c;
      if (hasNum && hasDen) {
        const quotient = frame.col(role.numerator).sum().div(frame.col(role.denominator).sum());
        measureRecord[colName] = role.scale !== undefined ? quotient.mul(quotient.rt.kind === "decimal" ? String(role.scale) : role.scale) : quotient;
      } else if (hasDen) {
        measureRecord[colName] = frame.col(colName).wavg(frame.col(role.denominator));
      } else {
        return fail(
          "E-ROLE",
          `Ratio measure ${JSON.stringify(colName)} cannot be rolled up without its denominator ${JSON.stringify(role.denominator)} (spec §8.1).`,
          { suggestion: `Include ${JSON.stringify(role.denominator)} (and ${JSON.stringify(role.numerator)}) in the frame before calling rollup().` },
        );
      }
    } else if (role.kind === "snapshot") {
      const missingKey = role.entityKey.find((k) => !bySet.has(k));
      if (missingKey === undefined) {
        measureRecord[colName] = frame.col(colName).last();
      } else {
        const et = roles.eventTime;
        const wherePinsEt = (): boolean => {
          if (et === undefined || spec.where === undefined) return false;
          const items = Array.isArray(spec.where) ? spec.where : [spec.where];
          for (const item of items) {
            if (isPlainRecord(item)) {
              if (et in item && item[et] !== undefined) {
                try {
                  if (framePinned(frame.filter({ [et]: item[et] })).has(et)) return true;
                } catch {
                  // ignore if unresolvable
                }
              }
            } else {
              try {
                if (framePinned(frame.filter(item)).has(et)) return true;
              } catch {
                // ignore if predicate references relation columns
              }
            }
          }
          return false;
        };
        const singleInstant =
          spec.every === undefined &&
          et !== undefined &&
          (bySet.has(et) || framePinned(frame).has(et) || wherePinsEt());
        if (singleInstant) {
          measureRecord[colName] = frame.col(colName).sum();
        } else {
          return fail(
            "E-ROLE",
            `Snapshot measure ${JSON.stringify(colName)} has entityKey [${role.entityKey.join(", ")}], which is not covered by rollup() keys [${byItems.join(", ")}]: a snapshot cannot be collapsed across entities without eventTime in by or pinned to a single instant (spec §8.1).`,
            { suggestion: `Include ${role.entityKey.map((k) => JSON.stringify(k)).join(", ")} in by, or include eventTime${et ? ` ${JSON.stringify(et)}` : ""} in by (or pin it via where) to sum across entities at a single instant.` },
          );
        }
      }
    } else if (role.kind === "nonAdditive") {
      return fail(
        "E-ROLE",
        `Non-additive measure ${JSON.stringify(colName)} cannot be rolled up automatically${role.reason ? ` (${role.reason})` : ""} (spec §8.1).`,
        { suggestion: `Use summarize() with an explicit reduction such as min(), max(), first(), last(), or count(), or include ${JSON.stringify(colName)} in by.` },
      );
    }
  }

  return summarizeImpl(
    frame,
    {
      ...(spec.by !== undefined ? { by: spec.by } : {}),
      measures: measureRecord as unknown as AggRecord,
      ...(spec.where !== undefined ? { where: spec.where } : {}),
      ...(spec.last !== undefined ? { last: spec.last } : {}),
      ...(spec.every !== undefined ? { every: spec.every } : {}),
      ...(spec.on !== undefined ? { on: spec.on } : {}),
      ...(spec.tz !== undefined ? { tz: spec.tz } : {}),
      ...(spec.orderBy !== undefined ? { orderBy: spec.orderBy } : {}),
      ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
      ...(spec.offset !== undefined ? { offset: spec.offset } : {}),
    },
    internals,
    entry,
    targets,
  );
}

// ---- validated JSON request-as-data (L8, L11; #168 Part 5) ---------------------------------

const REQUEST_KEYS = /* @__PURE__ */ new Set(["from", "by", "measures", "rollup", "where", "last", "every", "on", "tz", "orderBy", "limit", "offset"]);
const WHERE_KEYS = /* @__PURE__ */ new Set(["col", "op", "value", "values", "low", "high"]);
const ORDER_KEYS = /* @__PURE__ */ new Set(["by", "dir", "nulls"]);
const WHERE_OPS = /* @__PURE__ */ new Set<WhereOp>(["eq", "ne", "lt", "lte", "gt", "gte", "in", "isNull", "notNull", "contains", "startsWith", "endsWith", "between"]);

function checkStringList(val: unknown, what: string): readonly string[] {
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string" && v.length > 0)) {
    return fail("E-IR", `${what} must be a list of non-empty strings.`);
  }
  return Object.freeze([...val]);
}

function validateColumnOrPath(internals: ModelInternals, entry: ModelTableEntry, col: string, policy: RequestPolicy | undefined, what: string): void {
  if (col.includes(".")) {
    const parts = col.split(".");
    if (parts.length < 2 || parts.some((p) => !p)) fail("E-NAME", `${what} has invalid path ${JSON.stringify(col)}.`);
    const hops = parts.slice(0, -1);
    const leaf = parts[parts.length - 1]!;
    let cur = entry;
    const prefix: string[] = [];
    for (const hop of hops) {
      prefix.push(hop);
      const relPath = prefix.join(".");
      if (policy?.allowRelations && !policy.allowRelations.includes(relPath) && !policy.allowRelations.includes(hop)) {
        fail("E-IR", `Relation ${JSON.stringify(relPath)} is not permitted by request policy (L11).`);
      }
      const rel = cur.relations.get(hop);
      if (!rel) fail("E-NAME", `Table ${tableKey(cur.database, cur.table)} has no declared relation ${JSON.stringify(hop)}.`);
      const next = internals.byKey.get(tableKey(rel!.targetDb, rel!.targetTable));
      if (!next) fail("E-NAME", `Relation ${JSON.stringify(hop)} targets unknown table ${JSON.stringify(tableKey(rel!.targetDb, rel!.targetTable))}.`);
      cur = next!;
    }
    if (!(leaf in cur.frame.c) && !cur.dimensions.has(leaf)) {
      fail("E-NAME", `Related table ${tableKey(cur.database, cur.table)} has no column or dimension ${JSON.stringify(leaf)}.`);
    }
  } else if (!(col in entry.frame.c) && !entry.dimensions.has(col)) {
    const avail = [...entry.frame.cols.map((c) => c.name), ...entry.dimensions.keys()];
    const near = nearest(col, avail);
    fail("E-NAME", `Table ${tableKey(entry.database, entry.table)} has no column or dimension ${JSON.stringify(col)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
  }
  if (policy?.allowDimensions && !policy.allowDimensions.includes(col)) {
    fail("E-IR", `Dimension ${JSON.stringify(col)} is not permitted by request policy (L11).`);
  }
}

function validateRequestImpl(internals: ModelInternals, raw: unknown, policy?: RequestPolicy): AnalyticalRequest {
  given(policy, "policy", "allowTables", "allowMeasures", "allowDimensions", "allowRelations", "maxLimit");
  const obj = closedKeys(raw, "AnalyticalRequest", REQUEST_KEYS, "E-IR");

  if (typeof obj["from"] !== "string" || !obj["from"]) fail("E-IR", "AnalyticalRequest requires a non-empty string `from`.");
  const from = obj["from"] as string;
  const entry = resolveTable(internals, from);
  const fullName = tableKey(entry.database, entry.table);
  if (policy?.allowTables && !policy.allowTables.includes(fullName) && !policy.allowTables.includes(entry.table)) {
    fail("E-IR", `Table ${JSON.stringify(fullName)} is not permitted by request policy (L11).`);
  }

  const hasMeasures = obj["measures"] !== undefined;
  const hasRollup = obj["rollup"] !== undefined && obj["rollup"] !== false;
  if (hasMeasures === hasRollup) {
    fail("E-IR", "AnalyticalRequest must specify either `measures` or `rollup`, and not both.");
  }

  let by: readonly string[] | undefined;
  if (obj["by"] !== undefined) {
    by = checkStringList(obj["by"], "AnalyticalRequest.by");
    for (const dim of by) validateColumnOrPath(internals, entry, dim, policy, "AnalyticalRequest.by");
  }

  let measures: readonly string[] | undefined;
  if (hasMeasures) {
    measures = checkStringList(obj["measures"], "AnalyticalRequest.measures");
    if (!measures.length) fail("E-IR", "AnalyticalRequest.measures must not be empty.");
    for (const m of measures) {
      if (!entry.measures.has(m)) {
        const near = nearest(m, [...entry.measures.keys()]);
        fail("E-NAME", `Table ${fullName} has no declared measure ${JSON.stringify(m)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
      }
      if (policy?.allowMeasures && !policy.allowMeasures.includes(m)) {
        fail("E-IR", `Measure ${JSON.stringify(m)} is not permitted by request policy (L11).`);
      }
    }
  }

  let rollup: boolean | readonly string[] | undefined;
  if (hasRollup) {
    if (obj["rollup"] === true) {
      rollup = true;
    } else {
      const cols = checkStringList(obj["rollup"], "AnalyticalRequest.rollup");
      if (!cols.length) fail("E-IR", "AnalyticalRequest.rollup column list must not be empty.");
      if (policy?.allowMeasures) {
        for (const c of cols) if (!policy.allowMeasures.includes(c)) fail("E-IR", `Measure ${JSON.stringify(c)} is not permitted by request policy (L11).`);
      }
      rollup = cols;
    }
  }

  let where: readonly WhereClause[] | undefined;
  if (obj["where"] !== undefined) {
    if (!Array.isArray(obj["where"])) fail("E-IR", "AnalyticalRequest.where must be a list of filter clauses.");
    where = Object.freeze(
      obj["where"].map((rawClause, i): WhereClause => {
        const clause = closedKeys(rawClause, `AnalyticalRequest.where[${i}]`, WHERE_KEYS, "E-IR");
        if (typeof clause["col"] !== "string" || !clause["col"]) fail("E-IR", `where[${i}].col must be a non-empty string.`);
        if (typeof clause["op"] !== "string" || !WHERE_OPS.has(clause["op"] as WhereOp)) {
          fail("E-IR", `where[${i}].op ${JSON.stringify(clause["op"])} is not a supported filter operator (L8, L11).`);
        }
        const col = clause["col"] as string;
        const op = clause["op"] as WhereOp;
        validateColumnOrPath(internals, entry, col, policy, `where[${i}].col`);
        if (op === "isNull" || op === "notNull") {
          if (clause["value"] !== undefined || clause["values"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) {
            fail("E-IR", `where[${i}] operator ${JSON.stringify(op)} takes no value.`);
          }
          return Object.freeze({ col, op });
        }
        if (op === "in") {
          if (!Array.isArray(clause["values"])) fail("E-IR", `where[${i}] operator "in" requires a values array.`);
          if (clause["value"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) fail("E-IR", `where[${i}] operator "in" takes only values.`);
          return Object.freeze({ col, op, values: Object.freeze([...clause["values"]]) });
        }
        if (op === "between") {
          if (clause["low"] === undefined || clause["high"] === undefined) fail("E-IR", `where[${i}] operator "between" requires low and high.`);
          if (clause["value"] !== undefined || clause["values"] !== undefined) fail("E-IR", `where[${i}] operator "between" takes only low and high.`);
          return Object.freeze({ col, op, low: clause["low"], high: clause["high"] });
        }
        if (clause["value"] === undefined) fail("E-IR", `where[${i}] operator ${JSON.stringify(op)} requires value.`);
        if (clause["values"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) fail("E-IR", `where[${i}] operator ${JSON.stringify(op)} takes only value.`);
        return Object.freeze({ col, op, value: clause["value"] });
      }),
    );
  }

  for (const field of ["last", "every", "on", "tz"] as const) {
    if (obj[field] !== undefined && (typeof obj[field] !== "string" || !obj[field])) {
      fail("E-IR", `AnalyticalRequest.${field} must be a non-empty string.`);
    }
  }
  if (obj["on"] !== undefined) validateColumnOrPath(internals, entry, obj["on"] as string, undefined, "AnalyticalRequest.on");

  let orderBy: AnalyticalRequest["orderBy"];
  if (obj["orderBy"] !== undefined) {
    if (!Array.isArray(obj["orderBy"])) fail("E-IR", "AnalyticalRequest.orderBy must be a list.");
    orderBy = Object.freeze(
      obj["orderBy"].map((item, i) => {
        if (typeof item === "string") return ident(item);
        const o = closedKeys(item, `AnalyticalRequest.orderBy[${i}]`, ORDER_KEYS, "E-IR");
        if (typeof o["by"] !== "string" || !o["by"]) fail("E-IR", `orderBy[${i}].by must be a non-empty string.`);
        if (o["dir"] !== undefined && o["dir"] !== "asc" && o["dir"] !== "desc") fail("E-IR", `orderBy[${i}].dir must be "asc" or "desc".`);
        if (o["nulls"] !== undefined && o["nulls"] !== "first" && o["nulls"] !== "last") fail("E-IR", `orderBy[${i}].nulls must be "first" or "last".`);
        return Object.freeze({
          by: ident(o["by"]),
          ...(o["dir"] !== undefined ? { dir: o["dir"] as "asc" | "desc" } : {}),
          ...(o["nulls"] !== undefined ? { nulls: o["nulls"] as "first" | "last" } : {}),
        });
      }),
    );
  }

  let limit = obj["limit"] as number | undefined;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    fail("E-IR", "AnalyticalRequest.limit must be a non-negative integer.");
  }
  const offset = obj["offset"] as number | undefined;
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
    fail("E-IR", "AnalyticalRequest.offset must be a non-negative integer.");
  }
  if (offset !== undefined && limit === undefined && policy?.maxLimit === undefined) {
    fail("E-IR", "AnalyticalRequest.offset requires limit.");
  }
  if (policy?.maxLimit !== undefined) {
    if (!Number.isSafeInteger(policy.maxLimit) || policy.maxLimit < 0) fail("E-IR", "RequestPolicy.maxLimit must be a non-negative integer.");
    if (limit !== undefined && limit > policy.maxLimit) {
      fail("E-BUDGET", `Requested limit ${limit} exceeds policy maxLimit ${policy.maxLimit} (L11).`, {
        suggestion: `Request at most ${policy.maxLimit} rows.`,
      });
    }
    if (limit === undefined) limit = policy.maxLimit;
  }

  return Object.freeze({
    from: fullName,
    ...(by !== undefined ? { by } : {}),
    ...(measures !== undefined ? { measures } : {}),
    ...(rollup !== undefined ? { rollup } : {}),
    ...(where !== undefined ? { where } : {}),
    ...(obj["last"] !== undefined ? { last: obj["last"] as string } : {}),
    ...(obj["every"] !== undefined ? { every: obj["every"] as string } : {}),
    ...(obj["on"] !== undefined ? { on: obj["on"] as string } : {}),
    ...(obj["tz"] !== undefined ? { tz: obj["tz"] as string } : {}),
    ...(orderBy !== undefined ? { orderBy } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
  });
}

function buildWhereClause(col: Ex, clause: WhereClause): Ex {
  switch (clause.op) {
    case "eq": return col.eq(clause.value);
    case "ne": return col.ne(clause.value);
    case "lt": return col.lt(clause.value);
    case "lte": return col.le(clause.value);
    case "gt": return col.gt(clause.value);
    case "gte": return col.ge(clause.value);
    case "in": return col.isIn(clause.values);
    case "isNull": return col.isNull();
    case "notNull": return col.notNull();
    case "contains": return (col as unknown as { str: { contains(v: unknown): Ex } }).str.contains(clause.value);
    case "startsWith": return (col as unknown as { str: { startsWith(v: unknown): Ex } }).str.startsWith(clause.value);
    case "endsWith": return (col as unknown as { str: { endsWith(v: unknown): Ex } }).str.endsWith(clause.value);
    case "between": return col.between(clause.low, clause.high);
  }
}

function fromRequestImpl(internals: ModelInternals, raw: unknown, policy?: RequestPolicy): Fr {
  const req = validateRequestImpl(internals, raw, policy);
  const entry = resolveTable(internals, req.from);

  // Collect any dotted relation paths in `by` and `where` so `where` clauses resolve on the joined frame.
  const dotted = new Set<string>();
  for (const dim of req.by ?? []) if (dim.includes(".")) dotted.add(dim);
  for (const clause of req.where ?? []) if (clause.col.includes(".")) dotted.add(clause.col);

  const ctx = expandRelations(internals, entry, entry.frame, [...dotted]);
  let filtered = ctx.frame;
  if (req.where?.length) {
    const preds = req.where.map((clause) => buildWhereClause(ctx.resolvePath(clause.col), clause));
    filtered = filtered.filter(...preds);
  }

  // Remaining `by` keys referencing dotted paths already exist on `filtered`; pass non-dotted directly or remap dotted.
  const specBy = req.by?.map((dim) => (dim.includes(".") ? { [dim]: ctx.resolvePath(dim) as unknown as RowValue } : dim));

  if (req.rollup) {
    return rollupImpl(
      filtered,
      {
        ...(specBy !== undefined ? { by: specBy as any } : {}),
        ...(Array.isArray(req.rollup) ? { columns: req.rollup } : {}),
        ...(req.last !== undefined ? { last: req.last as any } : {}),
        ...(req.every !== undefined ? { every: req.every as any } : {}),
        ...(req.on !== undefined ? { on: req.on } : {}),
        ...(req.tz !== undefined ? { tz: req.tz } : {}),
        ...(req.orderBy !== undefined ? { orderBy: req.orderBy as any } : {}),
        ...(req.limit !== undefined ? { limit: req.limit } : {}),
        ...(req.offset !== undefined ? { offset: req.offset } : {}),
      },
      internals,
      entry,
    );
  }

  return summarizeImpl(
    filtered,
    {
      ...(specBy !== undefined ? { by: specBy } : {}),
      measures: req.measures!,
      ...(req.last !== undefined ? { last: req.last as any } : {}),
      ...(req.every !== undefined ? { every: req.every as any } : {}),
      ...(req.on !== undefined ? { on: req.on } : {}),
      ...(req.tz !== undefined ? { tz: req.tz } : {}),
      ...(req.orderBy !== undefined ? { orderBy: req.orderBy as any } : {}),
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
      ...(req.offset !== undefined ? { offset: req.offset } : {}),
    },
    internals,
    entry,
  );
}

// ---- createModel() & semanticOverlay() -----------------------------------------------------

function buildInternals(source: unknown, overlay?: unknown): ModelInternals {
  const isCatalog = source !== null && typeof source === "object" && "db" in source && "catalogVersion" in source;
  const dbMap = (isCatalog ? (source as { db: Record<string, Record<string, unknown>> }).db : source) as Record<string, Record<string, unknown>>;
  if (dbMap === null || typeof dbMap !== "object") fail("E-TYPE", "createModel() takes a Catalog or a { database: { table: Frame } } map.");

  // Gather snapshot-stored semantics if `source` came from `catalog(snapshot)`.
  const snapByKey = new Map<string, { measures?: readonly NamedMeasure[]; dimensions?: readonly NamedDimension[]; relations?: readonly TableRelation[] }>();
  for (const t of catalogSemantics(source) ?? []) snapByKey.set(tableKey(t.database, t.table), t);

  // Normalize overlay: supports { [db]: { [table]: TableSemanticDef } }.
  const overMap = new Map<string, TableSemanticDef<any>>();
  if (overlay !== undefined) {
    for (const [dbName, tablesObj] of plainEntries(overlay, "ModelOverlay")) {
      if (tablesObj === undefined) continue;
      for (const [tName, def] of plainEntries(tablesObj, `ModelOverlay.${dbName}`)) {
        if (def === undefined) continue;
        given(def, `ModelOverlay.${dbName}.${tName}`, "measures", "dimensions", "relations", "unique", "roles");
        overMap.set(tableKey(dbName, tName), def as TableSemanticDef<any>);
      }
    }
  }

  const byKey = new Map<string, ModelTableEntry>();
  const byShort = new Map<string, ModelTableEntry[]>();
  const ordered: ModelTableEntry[] = [];

  for (const [dbName, tablesObj] of Object.entries(dbMap)) {
    if (tablesObj === null || typeof tablesObj !== "object") continue;
    for (const [tName, rawFrame] of Object.entries(tablesObj)) {
      if (!isFrame(rawFrame)) fail("E-TYPE", `Table ${dbName}.${tName} must be a chdf Frame.`);
      const key = tableKey(dbName, tName);
      const snap = snapByKey.get(key);
      const over = overMap.get(key);

      // Apply optional declared roles and uniqueness laws so §8.1/§8.4 recognize them transparently.
      let frame: Fr = rawFrame as Fr;
      let declaredRoles: Roles | undefined;
      if (over?.roles !== undefined) {
        frame = frame.withRoles(over.roles);
        declaredRoles = (frame.node as Extract<PlanNode, { kind: "annotate" }>).roles;
      }
      for (const u of over?.unique ?? []) {
        const cols = Array.isArray(u) ? u : [u];
        frame = frame.expect(law.unique(...cols), { assume: true });
      }

      const measures = new Map<string, StoredMeasure>();
      for (const m of snap?.measures ?? []) {
        // Validate replay eagerly against the table's schema so bad snapshot expressions fail immediately.
        const ex = replayNode(m.expr as Node, frame.c);
        if (ex.grain !== "agg") fail("E-COMBO", `Snapshot measure ${JSON.stringify(m.name)} on ${key} is not a reduction.`);
        measures.set(m.name, Object.freeze({ name: m.name, node: ex.node, ...(m.description ? { description: m.description } : {}), ...(m.unit ? { unit: m.unit } : {}) }));
      }
      if (over?.measures) {
        for (const [name, ex] of evalDefRecord(frame, over.measures as any, `measures of ${key}`, "agg")) {
          measures.set(name, Object.freeze({ name, node: ex.node }));
        }
      }

      const dimensions = new Map<string, StoredDimension>();
      for (const d of snap?.dimensions ?? []) {
        const ex = replayNode(d.expr as Node, frame.c);
        if (ex.grain !== "row") fail("E-COMBO", `Snapshot dimension ${JSON.stringify(d.name)} on ${key} is not a row expression.`);
        dimensions.set(d.name, Object.freeze({ name: d.name, node: ex.node, ...(d.description ? { description: d.description } : {}) }));
      }
      if (over?.dimensions) {
        for (const [name, ex] of evalDefRecord(frame, over.dimensions as any, `dimensions of ${key}`, "row")) {
          dimensions.set(name, Object.freeze({ name, node: ex.node }));
        }
      }

      const relations = new Map<string, StoredRelation>();
      for (const r of snap?.relations ?? []) relations.set(r.name, normalizeRelation(dbName, r.name, r));
      if (over?.relations) {
        for (const [rName, rDef] of plainEntries(over.relations, `relations of ${key}`)) {
          relations.set(rName, normalizeRelation(dbName, rName, rDef as RelationDef));
        }
      }

      const entry: ModelTableEntry = Object.freeze({
        database: dbName,
        table: tName,
        frame,
        measures,
        dimensions,
        relations,
        ...(declaredRoles !== undefined ? { roles: declaredRoles } : {}),
      });
      byKey.set(key, entry);
      const list = byShort.get(tName) ?? [];
      list.push(entry);
      byShort.set(tName, list);
      ordered.push(entry);
    }
  }

  // Verify every overlay key matched a known table and every relation names valid tables/keys.
  for (const key of overMap.keys()) {
    if (!byKey.has(key)) fail("E-NAME", `ModelOverlay names unknown table ${JSON.stringify(key)}.`);
  }
  for (const entry of ordered) {
    for (const rel of entry.relations.values()) {
      for (const [lk] of rel.on) entry.frame.col(lk);
      const target = byKey.get(tableKey(rel.targetDb, rel.targetTable));
      if (!target) fail("E-NAME", `Relation ${JSON.stringify(rel.name)} on ${tableKey(entry.database, entry.table)} targets unknown table ${JSON.stringify(tableKey(rel.targetDb, rel.targetTable))}.`);
      for (const [, rk] of rel.on) target!.frame.col(rk);
      if (rel.kind === "asof") {
        entry.frame.col(rel.time[0]);
        target!.frame.col(rel.time[1]);
        if (Array.isArray(rel.tieBreak)) {
          for (const tb of rel.tieBreak) target!.frame.col(tb);
        }
      }
    }
  }

  return Object.freeze({ byKey, byShort, ordered: Object.freeze(ordered) });
}

function serializeInternals(internals: ModelInternals): readonly TableSemanticsOverlay[] {
  const out: TableSemanticsOverlay[] = [];
  for (const entry of internals.ordered) {
    if (!entry.measures.size && !entry.dimensions.size && !entry.relations.size && !entry.roles) continue;
    const measures: NamedMeasure[] = [...entry.measures.values()].map((m) =>
      Object.freeze({ name: m.name, expr: m.node, ...(m.description ? { description: m.description } : {}), ...(m.unit ? { unit: m.unit } : {}) }),
    );
    const dimensions: NamedDimension[] = [...entry.dimensions.values()].map((d) =>
      Object.freeze({ name: d.name, expr: d.node, ...(d.description ? { description: d.description } : {}) }),
    );
    const relations: TableRelation[] = [...entry.relations.values()].map((r) =>
      r.kind === "asof"
        ? Object.freeze({
            kind: "asof" as const,
            name: r.name,
            to: Object.freeze(r.targetDb === entry.database ? { table: r.targetTable } : { database: r.targetDb, table: r.targetTable }),
            ...(r.on.length ? { on: r.on } : {}),
            time: r.time,
            ...(r.direction !== "backward" ? { direction: r.direction } : {}),
            ...(r.tolerance !== undefined ? { tolerance: r.tolerance } : {}),
            ...(r.allowExact === false ? { allowExact: false } : {}),
            ...(r.how !== "left" ? { how: r.how } : {}),
            ...(r.tieBreak !== undefined ? { tieBreak: r.tieBreak } : {}),
          })
        : Object.freeze({
            name: r.name,
            to: Object.freeze(r.targetDb === entry.database ? { table: r.targetTable } : { database: r.targetDb, table: r.targetTable }),
            on: r.on,
            expect: r.expect,
            ...(r.how !== "left" ? { how: r.how } : {}),
          }),
    );
    out.push(
      Object.freeze({
        database: entry.database,
        table: entry.table,
        ...(measures.length ? { measures: Object.freeze(measures) } : {}),
        ...(dimensions.length ? { dimensions: Object.freeze(dimensions) } : {}),
        ...(relations.length ? { relations: Object.freeze(relations) } : {}),
        ...(entry.roles ? { roles: entry.roles } : {}),
      }),
    );
  }
  return Object.freeze(out);
}

function describeInternals(internals: ModelInternals): ModelDescription {
  return Object.freeze({
    tables: Object.freeze(
      internals.ordered.map((e) =>
        Object.freeze({
          database: e.database,
          table: e.table,
          columns: Object.freeze(e.frame.cols.map((c) => c.name)),
          measures: Object.freeze([...e.measures.values()].map((m) => Object.freeze({ name: m.name, ...(m.description ? { description: m.description } : {}), ...(m.unit ? { unit: m.unit } : {}) }))),
          dimensions: Object.freeze([...e.dimensions.values()].map((d) => Object.freeze({ name: d.name, ...(d.description ? { description: d.description } : {}) }))),
          relations: Object.freeze(
            [...e.relations.values()].map((r) =>
              r.kind === "asof"
                ? Object.freeze({ name: r.name, to: tableKey(r.targetDb, r.targetTable), kind: "asof" as const })
                : Object.freeze({ name: r.name, to: tableKey(r.targetDb, r.targetTable), expect: r.expect }),
            ),
          ),
        }),
      ),
    ),
  });
}

function createModelImpl(source: unknown, overlay?: unknown): SemanticModel<any, any> {
  const internals = buildInternals(source, overlay);
  const db: Record<string, Record<string, SemanticTable<any, any, any>>> = Object.create(null);

  for (const entry of internals.ordered) {
    const handle: SemanticTable<any, any, any> = Object.freeze({
      database: entry.database,
      table: entry.table,
      frame: entry.frame as unknown as Frame<Schema>,
      measures: Object.freeze([...entry.measures.keys()]),
      dimensions: Object.freeze([...entry.dimensions.keys()]),
      relations: Object.freeze([...entry.relations.keys()]),
      summarize: takes("SemanticTable.summarize", 1, (spec: SummarizeSpec<any, any, any>) => summarizeImpl(entry.frame, spec, internals, entry) as unknown as Frame<Schema>),
      rollup: takes("SemanticTable.rollup", 1, (spec?: RollupSpec<any>) => rollupImpl(entry.frame, spec, internals, entry) as unknown as Frame<Schema>),
    });
    TABLE_ENTRIES.set(handle, { model: internals, entry });
    (db[entry.database] ??= Object.create(null))[entry.table] = handle;
  }
  for (const dbName in db) Object.freeze(db[dbName]);

  const built: SemanticModel<any, any> = Object.freeze({
    db: Object.freeze(db),
    summarize: takes("SemanticModel.summarize", 2, (table: unknown, spec: SummarizeSpec<any, any, any>) => {
      if (typeof table !== "string") fail("E-TYPE", "SemanticModel.summarize() table must be a string.");
      const entry = resolveTable(internals, table as string);
      return summarizeImpl(entry.frame, spec, internals, entry) as unknown as Frame<Schema>;
    }),
    rollup: takes("SemanticModel.rollup", 2, (table: unknown, spec?: RollupSpec<any>) => {
      if (typeof table !== "string") fail("E-TYPE", "SemanticModel.rollup() table must be a string.");
      const entry = resolveTable(internals, table as string);
      return rollupImpl(entry.frame, spec, internals, entry) as unknown as Frame<Schema>;
    }),
    request: takes("SemanticModel.request", 2, (raw: unknown, policy?: RequestPolicy) => fromRequestImpl(internals, raw, policy) as unknown as Frame<Schema>),
    validateRequest: takes("SemanticModel.validateRequest", 2, (raw: unknown, policy?: RequestPolicy) => validateRequestImpl(internals, raw, policy)),
    describe: takes("SemanticModel.describe", 0, () => describeInternals(internals)),
    toOverlay: takes("SemanticModel.toOverlay", 0, () => serializeInternals(internals)),
  });
  MODELS.set(built, internals);
  return built;
}

function internalsOf(model: unknown, what: string): ModelInternals {
  const found = model !== null && typeof model === "object" ? MODELS.get(model) : undefined;
  return found ?? fail("E-TYPE", `${what} requires a SemanticModel created by createModel().`);
}

// ---- public semantic model exports (exported from `chdf`, decision 0097) -------------------

type NoInfer<T> = [T][T extends any ? 0 : never];

export const createModel = /* @__PURE__ */ takes("createModel", 2, createModelImpl) as unknown as {
  <C extends CatalogTypes = CatalogTypes, Sem extends SemanticCatalogTypes = SemanticCatalogTypes>(
    source: Catalog<C>,
    overlay?: ModelOverlay<NoInfer<C>>,
  ): SemanticModel<C, Sem>;
  <M extends Readonly<Record<string, Readonly<Record<string, AnyFrame>>>>, Sem extends SemanticCatalogTypes = SemanticCatalogTypes>(
    source: M,
    overlay?: ModelOverlay<NoInfer<CatalogOfFrames<M>>>,
  ): SemanticModel<CatalogOfFrames<M>, Sem>;
};

export const summarize = /* @__PURE__ */ takes("summarize", 2, (first: unknown, second?: unknown): unknown => {
  if (isFrame(first)) return summarizeImpl(first as Fr, second as SummarizeSpec<any, any, any>);
  if (first !== null && typeof first === "object" && TABLE_ENTRIES.has(first)) {
    const { model, entry } = TABLE_ENTRIES.get(first)!;
    return summarizeImpl(entry.frame, second as SummarizeSpec<any, any, any>, model, entry);
  }
  if (second !== undefined) fail("E-TYPE", "summarize(frame, spec) requires a chdf Frame as its first argument.");
  return (frame: unknown) => {
    if (!isFrame(frame)) fail("E-TYPE", "summarize(spec)(frame) requires a chdf Frame.");
    return summarizeImpl(frame as Fr, first as SummarizeSpec<any, any, any>);
  };
}) as {
  <S extends Schema>(frame: Frame<S>, spec: SummarizeSpec<S>): Frame<Schema>;
  <S extends Schema>(spec: SummarizeSpec<S>): (frame: Frame<S>) => Frame<Schema>;
};

export const rollup = /* @__PURE__ */ takes("rollup", 2, (first?: unknown, second?: unknown): unknown => {
  if (isFrame(first)) return rollupImpl(first as Fr, second as RollupSpec<any>);
  if (first !== null && typeof first === "object" && TABLE_ENTRIES.has(first)) {
    const { model, entry } = TABLE_ENTRIES.get(first)!;
    return rollupImpl(entry.frame, second as RollupSpec<any>, model, entry);
  }
  if (second !== undefined) fail("E-TYPE", "rollup(frame, spec?) requires a chdf Frame as its first argument.");
  return (frame: unknown) => {
    if (!isFrame(frame)) fail("E-TYPE", "rollup(spec?)(frame) requires a chdf Frame.");
    return rollupImpl(frame as Fr, first as RollupSpec<any>);
  };
}) as {
  <S extends Schema>(frame: Frame<S>, spec?: RollupSpec<S>): Frame<Schema>;
  <S extends Schema>(spec?: RollupSpec<S>): (frame: Frame<S>) => Frame<Schema>;
};

export const validateRequest = /* @__PURE__ */ takes("validateRequest", 3, (model: unknown, raw: unknown, policy?: RequestPolicy): AnalyticalRequest =>
  validateRequestImpl(internalsOf(model, "validateRequest()"), raw, policy),
) as (model: SemanticModel<any, any>, raw: unknown, policy?: RequestPolicy) => AnalyticalRequest;

export const fromRequest = /* @__PURE__ */ takes("fromRequest", 3, (model: unknown, raw: unknown, policy?: RequestPolicy): Frame<Schema> =>
  fromRequestImpl(internalsOf(model, "fromRequest()"), raw, policy) as unknown as Frame<Schema>,
) as (model: SemanticModel<any, any>, raw: unknown, policy?: RequestPolicy) => Frame<Schema>;

export const semanticOverlay = /* @__PURE__ */ takes("semanticOverlay", 2, (source: unknown, overlay: unknown): readonly TableSemanticsOverlay[] =>
  serializeInternals(buildInternals(source, overlay)),
) as {
  <C extends CatalogTypes>(source: Catalog<C>, overlay: ModelOverlay<NoInfer<C>>): readonly TableSemanticsOverlay[];
  <M extends Readonly<Record<string, Readonly<Record<string, AnyFrame>>>>>(
    source: M,
    overlay: ModelOverlay<NoInfer<CatalogOfFrames<M>>>,
  ): readonly TableSemanticsOverlay[];
};
