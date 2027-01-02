// Declarative semantic model over a chdf catalog (spec §3.2, §4.3, §5.6; decisions 0082, 0097).
//
// Pure, zero run-time dependencies, L10-clean, tree-shakeable when unused. Everything here
// expands to core chdf plan nodes (§3.1 rule 7) so planHash(), canonicalize(), toSource(),
// pass 1/2, roles, and differential tests apply without any new IR node kind.

import type * as C from "../spec/contracts.ts";
import type {
  AggRecord,
  AnalyticalRequest,
  Builtin as CBuiltin,
  ChdfStandardSchema,
  CompareSpec,
  ExprNode,
  FixedDuration,
  Frame,
  JsonSchemaOptions,
  Kernel as CKernel,
  Measure,
  ModelDescription,
  NamedDimension,
  NamedMeasure,
  QueryJsonSchema,
  RelationDef,
  RequestPolicy,
  Roles,
  RollupSpec,
  SafeValidateResult,
  Schema,
  SemanticModel,
  SemanticTable,
  StandardSchemaV1Issue,
  SummarizeSpec,
  TableRelation,
  TableSemanticDef,
  TableSemanticsOverlay,
  TimeRange,
  ValidatedAnalyticalRequest,
  ValidationIssue,
  WhereClause,
  WhereExpr,
  WhereOp,
} from "../spec/contracts.ts";
import { ident } from "./classify.ts";
import { decodeCursor } from "./cursor.ts";
import { isDateValue, isInstantValue, parseDtype } from "./dtype.ts";
import { ChdfError, errorDetail, fail, hasExplicitSuggestion, nearest } from "./errors.ts";
import {
  Ex,
  NOW,
  Placeholder,
  SCALAR_LIT,
  ago,
  bucketRt,
  buildAfterPredicate,
  concat,
  concatWs,
  count,
  dictGetImpl,
  geo,
  isEx,
  law,
  literal,
  multiBuiltin,
  nodeType,
  nthValue,
  param,
  ranking,
  relativeDate,
  resolveDeferred,
  row,
  serverCall,
  stringTest,
  subqueryImpl,
  when,
  windowFunnel,
  zoneOf,
  type Builtin,
  type Kernel,
  type Node,
} from "./expr.ts";
import { call, frameFromPlan, type Fr } from "./frame.ts";
import {
  registerModelSchemaHints,
  semanticModelToJsonSchema,
  type ModelDimSchemaHint,
  type ModelMeasureSchemaHint,
  type ModelRollupSchemaHint,
  type ModelTableSchemaHint,
} from "./jsonschema.ts";
import { MAX_DEPTH, typeOf } from "./load.ts";
import { canonicalText, type PlanNode, type SortKey } from "./plan.ts";
import { roleDropNote } from "./roles.ts";
import { catalogSemantics, framePinned, isFrame, localSubquery, subqueryFrame } from "./semantics.ts";
import { registerRollupOmitted } from "./sql.ts";
import { adaptSchemaForTarget, checkJsonSchemaTarget, makeStandardProps } from "./standard-schema.ts";
import { atMost, given, takes } from "./takes.ts";
import { ANY, isNumeric, nullable, sumType, t, tzName, type RType } from "./types.ts";
import { duration, fixedDuration } from "./value.ts";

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
  EQ_NULL_SAFE: "eqNullSafe",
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
  IS_FINITE: "isFinite",
  IS_INFINITE: "isInfinite",
  FINITE_OR_NULL: "finiteOrNull",
};

type DynMethods = Record<string, (...args: unknown[]) => Ex>;

type ExactUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _EXHAUSTIVE_EXPR_NODE: ExactUnion<Node["kind"], ExprNode["kind"]> = true;
const _EXHAUSTIVE_BUILTIN: ExactUnion<Builtin, CBuiltin> = true;
const _EXHAUSTIVE_KERNEL: ExactUnion<Kernel, CKernel> = true;
void _EXHAUSTIVE_EXPR_NODE;
void _EXHAUSTIVE_BUILTIN;
void _EXHAUSTIVE_KERNEL;

function assertNever(value: never, what: string): never {
  return fail("E-IR", `Unsupported ${what} ${JSON.stringify(value)} in semantic model.`);
}

function hasRawPlanNode(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj["kind"] === "raw" || obj["kind"] === "rawQuery") return true;
    for (const value of Object.values(obj)) if (value !== null && typeof value === "object") stack.push(value);
  }
  return false;
}

function canonicalValToJs(value: unknown, rt: RType): unknown {
  if (value === null) return null;
  if (rt.kind === "array") {
    if (!Array.isArray(value)) return value;
    const itemRt = rt.item;
    return itemRt ? value.map((el) => canonicalValToJs(el, itemRt)) : value;
  }
  if (rt.kind === "tuple") {
    if (!Array.isArray(value)) return value;
    const elems = rt.elements;
    return elems ? value.map((el, i) => (elems[i] ? canonicalValToJs(el, elems[i]!) : el)) : value;
  }
  if (rt.kind === "map") {
    if (!Array.isArray(value)) return value;
    const keyRt = rt.key;
    const valRt = rt.item;
    if (!keyRt || !valRt) return value;
    return new Map(
      value.map((entry) => {
        const pair = entry as readonly [unknown, unknown];
        return [canonicalValToJs(pair[0], keyRt), canonicalValToJs(pair[1], valRt)] as const;
      }),
    );
  }
  const text = String(value);
  if (rt.kind === "int" && /^-?\d{1,78}$/.test(text)) return BigInt(text);
  if (rt.kind === "float") return Number(text);
  if (rt.kind === "bool") return text === "true" ? true : text === "false" ? false : value;
  if (rt.kind === "date" && /^-?\d{1,7}$/.test(text)) {
    return new Date(Number(text) * 86_400_000).toISOString().slice(0, 10);
  }
  if (rt.kind === "time" && /^-?\d{1,19}$/.test(text)) {
    const precision = rt.precision ?? 0;
    const scale = 10n ** BigInt(precision);
    const ticks = BigInt(text);
    const fraction = ((ticks % scale) + scale) % scale;
    return `${new Date(Number((ticks - fraction) / scale) * 1000).toISOString().slice(0, 19)}${precision ? `.${fraction.toString().padStart(precision, "0")}` : ""}Z`;
  }
  return value;
}

function litToJs(node: Extract<Node, { kind: "lit" }>): unknown {
  if (node.value === null) return null;
  return canonicalValToJs(node.value, typeOf(node.type));
}

function litToInt(node: Node): number | bigint {
  if (node.kind !== "lit" || node.value === null) {
    return fail("E-IR", "Expected non-null integer literal in semantic expression.");
  }
  const b = BigInt(String(node.value));
  const n = Number(b);
  return Number.isSafeInteger(n) ? n : b;
}

/**
 * Replays a validated closed IR expression `Node` (stored in a catalog snapshot) into fluent `Ex`
 * calls against `cols`. Depth is bounded by `MAX_DEPTH` (L13) and raw SQL fragments are refused
 * (L8, L11).
 */
function replayNode(
  node: Node,
  cols: Readonly<Record<string, Ex>>,
  frames: readonly Fr[] = [],
  vars: ReadonlyMap<string, Ex> = new Map(),
  depth = 0,
): Ex {
  if (depth > MAX_DEPTH) fail("E-IR", `Semantic expression is nested deeper than ${MAX_DEPTH} (L13).`);
  const ex = (n: Node, v = vars): Ex => replayNode(n, cols, frames, v, depth + 1);
  const sortKeys = (keys: readonly SortKey[]) => keys.map((k) => ({ by: ex(k.expr), dir: k.dir, nulls: k.nulls, ...(k.collate === undefined ? {} : { collate: k.collate }) }));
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
    case "lit": {
      const rt = typeOf(node.type);
      if (!nodeType.has(node)) nodeType.set(node, rt);
      return new Ex(node, "row", rt, false);
    }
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
      if (!isEx(lhs) && isEx(rhs)) {
        if (node.op === "EQ") return rhs.eq(lhs);
        if (node.op === "EQ_NULL_SAFE") return rhs.eqNullSafe(lhs);
        if (node.op === "NEQ") return rhs.ne(lhs);
        if (node.op === "LT") return rhs.gt(lhs);
        if (node.op === "LTE") return rhs.ge(lhs);
        if (node.op === "GT") return rhs.lt(lhs);
        if (node.op === "GTE") return rhs.le(lhs);
      }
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
        if (v.kind === "lit" || v.kind === "relativeTime") return ex(v);
        return fail("E-IR", "Unsupported non-literal entry in IN list of semantic expression.");
      });
      return arg.isIn(vals);
    }
    case "case": {
      if (
        node.branches.length === 1 &&
        node.branches[0]![0].kind === "unary" &&
        node.branches[0]![0].op === "IS_NULL" &&
        node.otherwise !== null &&
        canonicalText(node.branches[0]![0].arg) === canonicalText(node.otherwise)
      ) {
        const base = ex(node.otherwise);
        let fill = ex(node.branches[0]![1]);
        if (isEx(base) && isEx(fill) && (base.rt.text === fill.rt.text || base.rt.kind === "any" || fill.rt.kind === "any")) {
          if (base.grain === "agg" && fill.grain === "row" && node.branches[0]![1].kind === "lit") {
            fill = new Ex(fill.node, "agg", fill.rt, false);
          }
          if (base.grain === fill.grain) return base.fillNull(fill);
        }
      }
      const branches = node.branches.map(([c, v]) => [ex(c), ex(v)] as const);
      return when(branches, node.otherwise === null ? undefined : ex(node.otherwise));
    }
    case "cast":
      return ex(node.arg).cast(asTypeSpec(node.to));
    case "as":
      return ex(node.arg).as(asTypeSpec(node.type));
    case "at": {
      const base = ex(node.base);
      if (node.key.kind === "lit" && !node.key.type) {
        const key = litToJs(node.key);
        return base.rt.kind === "any" && typeof key === "bigint"
          ? base.at(Number.isSafeInteger(Number(key)) ? Number(key) : String(key))
          : base.at(key);
      }
      return base.at(ex(node.key));
    }
    case "dictGet": {
      const keys = node.keys.map((k) => ex(k));
      const opts = node.orNull ? { orNull: true as const } : node.default ? { default: ex(node.default) } : undefined;
      return dictGetImpl(node.dictionary, node.attribute, keys.length === 1 ? keys[0]! : keys, opts);
    }
    case "geo":
      return geo[node.op]!(...node.args.map((a) => ex(a)));
    case "builtin": {
      const bName = node.name;
      if (bName === "coalesce" || bName === "greatest" || bName === "least") {
        const argsEx = node.args.map((a) => ex(a));
        const agg = argsEx.some((a) => a.grain === "agg");
        const aligned = agg
          ? argsEx.map((a, i) => (a.grain === "row" && node.args[i]!.kind === "lit" ? new Ex(a.node, "agg", a.rt, false) : a))
          : argsEx;
        return multiBuiltin(bName, aligned);
      }
      if (bName === "str.concatWs") {
        const sepNode = node.args[0]!;
        const sepVal = sepNode.kind === "lit" ? litToJs(sepNode) : ex(sepNode);
        const partsEx = node.args.slice(1).map((a) => ex(a));
        const agg = partsEx.some((a) => a.grain === "agg");
        const aligned = agg
          ? partsEx.map((a, i) => (a.grain === "row" && node.args[i + 1]!.kind === "lit" ? new Ex(a.node, "agg", a.rt, false) : a))
          : partsEx;
        return concatWs(sepVal, ...aligned);
      }
      const [recv, ...rest] = node.args;
      const recvEx = ex(recv!);
      const opt = node.options;
      const str = recvEx.str as unknown as DynMethods;
      const bytes = recvEx.bytes as unknown as DynMethods;
      const dt = recvEx.dt as unknown as DynMethods;
      const arr = recvEx.arr as unknown as DynMethods;
      const map = recvEx.map as unknown as DynMethods;
      switch (bName) {
        case "str.len":
        case "str.lower":
        case "str.upper":
        case "str.trim":
        case "str.trimLeft":
        case "str.trimRight":
          return str[bName.slice(4)]!();
        case "str.slice":
          return rest.length === 1
            ? str["slice"]!(litToInt(rest[0]!))
            : str["slice"]!(litToInt(rest[0]!), litToInt(rest[1]!));
        case "str.contains":
        case "str.icontains":
        case "str.startsWith":
        case "str.endsWith":
        case "str.like":
        case "str.ilike": {
          const needle = rest[0]!;
          if (needle.kind === "lit" || needle.kind === "param") {
            return str[bName.slice(4)]!(needle.kind === "lit" ? litToJs(needle) : ex(needle));
          }
          return stringTest(bName, recvEx, ex(needle));
        }
        case "str.concat": {
          const allEx = [recvEx, ...rest.map((a) => ex(a))];
          if (allEx.some((a) => a.grain === "agg")) {
            const aligned = allEx.map((a, i) => (a.grain === "row" && node.args[i]!.kind === "lit" ? new Ex(a.node, "agg", a.rt, false) : a));
            return concat(...aligned);
          }
          return str["concat"]!(...rest.map((a) => (a.kind === "lit" ? litToJs(a) : ex(a))));
        }
        case "str.replace":
        case "str.replaceOne":
          return str[bName.slice(4)]!(
            rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!),
            rest[1]!.kind === "lit" ? litToJs(rest[1]!) : ex(rest[1]!),
          );
        case "str.split":
        case "str.match":
        case "str.extract":
        case "str.extractAll":
          return str[bName.slice(4)]!(rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!));
        case "str.replaceRegex":
          return str["replaceRegex"]!(
            rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!),
            rest[1]!.kind === "lit" ? litToJs(rest[1]!) : ex(rest[1]!),
          );
        case "str.padLeft":
        case "str.padRight": {
          const len = litToInt(rest[0]!);
          return rest.length > 1
            ? str[bName.slice(4)]!(len, litToJs(rest[1]! as Extract<Node, { kind: "lit" }>))
            : str[bName.slice(4)]!(len);
        }
        case "str.position":
          return str["position"]!(rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!));
        case "bytes.len":
          return bytes["len"]!();
        case "bytes.slice":
          return rest.length === 1
            ? bytes["slice"]!(litToInt(rest[0]!))
            : bytes["slice"]!(litToInt(rest[0]!), litToInt(rest[1]!));
        case "dt.floor":
          return opt.tz !== undefined
            ? dt["floor"]!(durStr(opt.every!), { tz: opt.tz })
            : dt["floor"]!(durStr(opt.every!));
        case "dt.floorDate":
          return dt["floorDate"]!(durStr(opt.every!));
        case "dt.diff":
          return opt.tz !== undefined
            ? dt["diff"]!(ex(rest[0]!), opt.unit!, { tz: opt.tz })
            : dt["diff"]!(ex(rest[0]!), opt.unit!);
        case "dt.year":
        case "dt.month":
        case "dt.day":
        case "dt.hour":
        case "dt.dayOfWeek":
        case "dt.week":
        case "dt.quarter":
          return opt.tz !== undefined ? dt[bName.slice(3)]!({ tz: opt.tz }) : dt[bName.slice(3)]!();
        case "dt.minute":
        case "dt.second":
          return dt[bName.slice(3)]!();
        case "dt.format": {
          const pat = rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!);
          return opt.tz !== undefined ? dt["format"]!(pat, { tz: opt.tz }) : dt["format"]!(pat);
        }
        case "dt.parse": {
          const parseOpts: Record<string, unknown> = {};
          if (opt.tz !== undefined) parseOpts["tz"] = opt.tz;
          if (opt.format !== undefined) parseOpts["format"] = opt.format;
          if (opt.type !== undefined) parseOpts["type"] = asTypeSpec(opt.type);
          return Object.keys(parseOpts).length ? dt["parse"]!(parseOpts) : dt["parse"]!();
        }
        case "dt.toUnixTimestamp":
          return opt.unit !== undefined ? dt["toUnixTimestamp"]!(opt.unit) : dt["toUnixTimestamp"]!();
        case "arr.len":
        case "arr.distinct":
        case "arr.flatten":
        case "arr.sum":
        case "arr.reverse":
        case "arr.min":
        case "arr.max":
          return arr[bName.slice(4)]!();
        case "arr.sort":
          return opt.dir !== undefined ? arr["sort"]!({ dir: opt.dir }) : arr["sort"]!();
        case "arr.join":
          return rest.length > 0
            ? arr["join"]!(rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!))
            : arr["join"]!();
        case "arr.slice":
          return rest.length > 1
            ? arr["slice"]!(rest[0]!.kind === "lit" ? litToInt(rest[0]!) : ex(rest[0]!), rest[1]!.kind === "lit" ? litToInt(rest[1]!) : ex(rest[1]!))
            : arr["slice"]!(rest[0]!.kind === "lit" ? litToInt(rest[0]!) : ex(rest[0]!));
        case "arr.at":
          return arr["at"]!(rest[0]!.kind === "lit" ? litToInt(rest[0]!) : ex(rest[0]!));
        case "arr.contains":
        case "arr.indexOf":
          return arr[bName.slice(4)]!(rest[0]!.kind === "lit" && !rest[0]!.type ? litToJs(rest[0]!) : ex(rest[0]!));
        case "arr.map":
        case "arr.filter":
        case "arr.exists":
        case "arr.all": {
          const lam = rest[0]!;
          if (lam.kind !== "lambda" || lam.params.length !== 1) {
            return fail("E-IR", `${bName} requires a single-argument lambda.`);
          }
          const pName = lam.params[0]!;
          return arr[bName.slice(4)]!((item: Ex) => {
            const inner = new Map(vars);
            inner.set(pName, item);
            return ex(lam.body, inner);
          });
        }
        case "map.values":
        case "map.len":
          return map[bName.slice(4)]!();
        case "map.contains":
          return map["contains"]!(rest[0]!.kind === "lit" && !rest[0]!.type ? litToJs(rest[0]!) : ex(rest[0]!));
        case "jsonPath":
          return recvEx.jsonPath(opt.path!, asTypeSpec(opt.type!));
        case "jsonHas":
          return recvEx.jsonHas(opt.path!);
        case "jsonKeys":
          return opt.path !== undefined ? recvEx.jsonKeys(opt.path) : recvEx.jsonKeys();
        case "tupleAt":
          return recvEx.tupleAt(opt.index!);
        case "tupleField":
          return recvEx.tupleField(opt.field!);
        case "keys":
          return recvEx.keys();
        case "nullIf":
          return recvEx.nullIf(rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!));
        case "clamp":
          return recvEx.clamp(
            rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!),
            rest[1]!.kind === "lit" ? litToJs(rest[1]!) : ex(rest[1]!),
          );
        case "plus":
          return recvEx.plus(durStr(opt.length!));
        case "minus":
          return recvEx.minus(durStr(opt.length!));
        case "lastDayOfMonth":
          return opt.tz !== undefined ? recvEx.lastDayOfMonth({ tz: opt.tz }) : recvEx.lastDayOfMonth();
        case "isEndOfMonth":
          return opt.tz !== undefined ? recvEx.isEndOfMonth({ tz: opt.tz }) : recvEx.isEndOfMonth();
        case "startOfQuarter":
          return opt.tz !== undefined ? recvEx.startOfQuarter({ tz: opt.tz }) : recvEx.startOfQuarter();
        case "startOfMonth":
          return opt.tz !== undefined ? recvEx.startOfMonth({ tz: opt.tz }) : recvEx.startOfMonth();
        case "startOfYear":
          return opt.tz !== undefined ? recvEx.startOfYear({ tz: opt.tz }) : recvEx.startOfYear();
        case "startOfWeek":
          return opt.tz !== undefined ? recvEx.startOfWeek({ tz: opt.tz }) : recvEx.startOfWeek();
        case "endOfWeek":
          return opt.tz !== undefined ? recvEx.endOfWeek({ tz: opt.tz }) : recvEx.endOfWeek();
        case "endOfQuarter":
          return opt.tz !== undefined ? recvEx.endOfQuarter({ tz: opt.tz }) : recvEx.endOfQuarter();
        case "endOfYear":
          return opt.tz !== undefined ? recvEx.endOfYear({ tz: opt.tz }) : recvEx.endOfYear();
        case "addMonths": {
          const offset = rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!);
          return opt.tz !== undefined ? recvEx.addMonths(offset, { tz: opt.tz }) : recvEx.addMonths(offset);
        }
        case "addDays": {
          const offset = rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!);
          return opt.tz !== undefined ? recvEx.addDays(offset, { tz: opt.tz }) : recvEx.addDays(offset);
        }
        case "addYears": {
          const offset = rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!);
          return opt.tz !== undefined ? recvEx.addYears(offset, { tz: opt.tz }) : recvEx.addYears(offset);
        }
        case "addWeeks": {
          const offset = rest[0]!.kind === "lit" ? litToJs(rest[0]!) : ex(rest[0]!);
          return opt.tz !== undefined ? recvEx.addWeeks(offset, { tz: opt.tz }) : recvEx.addWeeks(offset);
        }
        case "round":
          return opt.decimals !== undefined ? recvEx.round(opt.decimals) : recvEx.round();
        case "tryCast":
          return recvEx.tryCast(asTypeSpec(opt.type!));
        case "floor":
        case "ceil":
        case "sign":
        case "ln":
        case "log2":
        case "log10":
        case "exp":
        case "sqrt":
        case "erf":
        case "erfc":
        case "unbrand":
          return recvEx[bName]();
        default:
          return assertNever(bName, "builtin");
      }
    }
    case "agg": {
      const whereEx = node.where ? ex(node.where) : undefined;
      const args = node.args.map((a) => ex(a));
      const { p, ps, ddof, minCount, orderBy, halflife, approx, n, loadFactor, window: winOpt, mode } = node.options;
      const orderOpt = orderBy ? { orderBy: sortKeys(orderBy) } : undefined;
      const kernel = node.kernel;
      let made: Ex;
      switch (kernel) {
        case "rowNumber":
        case "rank":
        case "denseRank":
        case "percentRank":
        case "cumeDist":
          made = ranking(kernel, orderOpt);
          break;
        case "ntile":
          made = ranking(kernel, orderOpt, n);
          break;
        case "count":
          made = args.length === 0 ? count() : args[0]!.count();
          break;
        case "nthValue":
          made = nthValue(args[0]!, n, orderOpt);
          break;
        case "first":
        case "last":
          made = orderOpt ? args[0]![kernel](orderOpt) : args[0]![kernel]();
          break;
        case "ewm":
          made = args[0]!.ewm({ halflife: halflife && "rows" in halflife ? { rows: halflife.rows } : `${halflife!.ns}ns`, ...orderOpt });
          break;
        case "quantile":
          made = approx !== undefined ? args[0]!.quantile(Number(p), { approx }) : args[0]!.quantile(Number(p));
          break;
        case "quantiles":
          made = approx !== undefined ? args[0]!.quantiles(ps!.map(Number), { approx }) : args[0]!.quantiles(ps!.map(Number));
          break;
        case "topK":
          made = loadFactor !== undefined ? args[0]!.topK(n!, { loadFactor }) : args[0]!.topK(n!);
          break;
        case "windowFunnel":
          made = windowFunnel({
            window: typeof winOpt === "number" ? winOpt : `${winOpt!.ns}ns`,
            on: args[0]!,
            conditions: args.slice(1),
            ...(mode !== undefined ? { mode } : {}),
          });
          break;
        case "sum":
          made = minCount !== undefined ? args[0]!.sum({ minCount }) : args[0]!.sum();
          break;
        case "nunique":
          made = approx !== undefined ? args[0]!.nunique({ approx }) : args[0]!.nunique();
          break;
        case "std":
        case "var":
          made = ddof !== undefined ? args[0]![kernel]({ ddof }) : args[0]![kernel]();
          break;
        case "mean":
        case "min":
        case "max":
        case "groupArray":
        case "groupUniqArray":
        case "any":
        case "anyLast":
          made = args[0]![kernel]();
          break;
        case "stringAgg":
          made = args[0]!.stringAgg(node.options.sep ?? "");
          break;
        case "cov":
          made = ddof !== undefined ? args[0]!.cov(args[1]!, { ddof }) : args[0]!.cov(args[1]!);
          break;
        case "corr":
        case "wavg":
          made = args[0]![kernel](args[1]!);
          break;
        case "argMax":
        case "argMin": {
          if (orderOpt) {
            made = args[0]![kernel](orderOpt.orderBy);
          } else {
            const byKeys = args.slice(1);
            made = args[0]![kernel](byKeys.length === 1 ? byKeys[0]! : byKeys);
          }
          break;
        }
        default:
          return assertNever(kernel, "aggregate kernel");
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
          ? scope.frame.following !== undefined
            ? { preceding: scope.frame.n - 1, following: scope.frame.following, orderBy: sortKeys(scope.frame.orderBy) }
            : { rows: scope.frame.n, orderBy: sortKeys(scope.frame.orderBy) }
          : scope.frame.following !== undefined
            ? { preceding: `${scope.frame.length.ns}ns`, following: `${scope.frame.following.ns}ns`, on: ex(scope.frame.on), closed: scope.frame.closed }
            : { window: `${scope.frame.length.ns}ns`, on: ex(scope.frame.on), closed: scope.frame.closed };
      return body.roll({ ...shape, by, minPeriods: scope.minPeriods, support: scope.support });
    }
    case "subquery": {
      const local = localSubquery(node);
      if (local) return subqueryImpl(local);
      if (hasRawPlanNode(node.plan)) {
        return fail("E-IR", "Raw SQL fragments are not permitted in semantic model expressions (L8, L11).");
      }
      const existing = subqueryFrame(node);
      if (existing) return subqueryImpl(existing);
      return subqueryImpl(frameFromPlan(node.plan, frames));
    }
    case "inSubquery": {
      const arg = ex(node.arg);
      const local = localSubquery(node);
      if (local) return arg.isIn(local);
      if (hasRawPlanNode(node.plan)) {
        return fail("E-IR", "Raw SQL fragments are not permitted in semantic model expressions (L8, L11).");
      }
      const existing = subqueryFrame(node);
      if (existing) return arg.isIn(existing);
      return arg.isIn(frameFromPlan(node.plan, frames));
    }
    case "lambda":
      return fail("E-IR", "Unexpected standalone lambda expression in semantic model.");
    case "raw":
      return fail("E-IR", "Raw SQL fragments are not permitted in semantic model expressions (L8, L11).");
    default:
      return assertNever(node, "expression node kind");
  }
}

// ---- internal model representation ---------------------------------------------------------

interface StoredMeasure {
  readonly name: string;
  readonly kind: "base" | "derived";
  readonly node: Node;
  readonly rt: RType;
  readonly deps?: readonly string[];
  readonly description?: string;
  readonly unit?: string;
  readonly role?: Measure;
}

interface StoredDimension {
  readonly name: string;
  readonly node: Node;
  readonly rt: RType;
  readonly description?: string;
}

type StoredAsofRecordedAt =
  | { readonly left: string; readonly right: string; readonly allowExact: boolean }
  | { readonly right: string; readonly cutoff?: unknown; readonly allowExact: boolean };

type StoredRelation =
  | {
      readonly kind: "equi";
      readonly name: string;
      readonly targetDb: string;
      readonly targetTable: string;
      readonly on: readonly (readonly [left: string, right: string])[];
      readonly expect?: "1:1" | "m:1";
      readonly cardinality?: "1:1" | "m:1" | "1:m" | "m:n";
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
      readonly recordedAt?: StoredAsofRecordedAt;
    };

interface ModelTableEntry {
  readonly database: string;
  readonly table: string;
  readonly frame: Fr;
  readonly measures: ReadonlyMap<string, StoredMeasure>;
  readonly dimensions: ReadonlyMap<string, StoredDimension>;
  readonly relations: ReadonlyMap<string, StoredRelation>;
  readonly unique?: readonly (readonly string[])[];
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

function normalizeAsofRecordedAt(relName: string, raw: unknown): StoredAsofRecordedAt {
  if (Array.isArray(raw)) {
    if (raw.length !== 2) fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} recordedAt tuple must be [leftCol, rightCol].`);
    return Object.freeze({ left: ident(raw[0]), right: ident(raw[1]), allowExact: true });
  }
  if (raw === null || typeof raw !== "object") {
    fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} recordedAt must be [left, right] or { left?, right, cutoff?, allowExact? }.`);
  }
  const rec = given(raw, `Asof relation ${JSON.stringify(relName)} recordedAt`, "left", "right", "cutoff", "allowExact") as {
    left?: unknown;
    right?: unknown;
    cutoff?: unknown;
    allowExact?: unknown;
  };
  const right = ident(rec.right);
  const allowExact = rec.allowExact ?? true;
  if (typeof allowExact !== "boolean") {
    fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} recordedAt.allowExact must be boolean.`);
  }
  if (rec.left !== undefined && rec.cutoff !== undefined) {
    fail("E-TYPE", `Asof relation ${JSON.stringify(relName)} recordedAt cannot specify both left and cutoff.`);
  }
  if (rec.left !== undefined) {
    return Object.freeze({ left: ident(rec.left), right, allowExact });
  }
  return Object.freeze({
    right,
    ...(rec.cutoff !== undefined ? { cutoff: rec.cutoff } : {}),
    allowExact,
  });
}

const ASOF_ONLY_REL_KEYS = /* @__PURE__ */ new Set(["time", "direction", "tolerance", "allowExact", "tieBreak", "recordedAt"]);

function normalizeRelation(database: string, relName: string, rawDef: unknown, fromSnapshot = false): StoredRelation {
  ident(relName);
  if (!isPlainRecord(rawDef)) {
    fail("E-TYPE", `Relation ${JSON.stringify(relName)} must be a plain object.`, {
      suggestion: 'Pass { to, on, expect: "m:1" | "1:1", how? } for an equi relation, or { kind: "asof", to, time: [left, right], on?, ... } for an as-of relation.',
    });
  }
  const kind = rawDef["kind"];
  if (kind !== undefined && kind !== "equi" && kind !== "asof") {
    fail("E-TYPE", `Relation ${JSON.stringify(relName)} has unsupported kind ${JSON.stringify(kind)}.`, {
      suggestion: 'Use kind: "equi" (default) or kind: "asof".',
    });
  }
  if (kind === "asof") {
    if (fromSnapshot) {
      given(rawDef, `Relation ${JSON.stringify(relName)}`, "kind", "name", "to", "on", "time", "direction", "tolerance", "allowExact", "how", "tieBreak", "recordedAt");
    } else {
      given(rawDef, `Relation ${JSON.stringify(relName)}`, "kind", "to", "on", "time", "direction", "tolerance", "allowExact", "how", "tieBreak", "recordedAt");
    }
  } else {
    for (const k of Object.keys(rawDef)) {
      if (ASOF_ONLY_REL_KEYS.has(k)) {
        fail("E-TYPE", `Relation ${JSON.stringify(relName)} specifies as-of option ${JSON.stringify(k)} without kind: "asof".`, {
          suggestion: `Add kind: "asof" for a point-in-time as-of relation, or remove ${JSON.stringify(k)} for an equi relation.`,
        });
      }
    }
    if (fromSnapshot) {
      given(rawDef, `Relation ${JSON.stringify(relName)}`, "kind", "name", "to", "on", "expect", "cardinality", "how");
    } else {
      given(rawDef, `Relation ${JSON.stringify(relName)}`, "kind", "to", "on", "expect", "cardinality", "how");
    }
  }
  const rawTo = rawDef["to"];
  let to: { database: string; table: string };
  if (typeof rawTo === "string") {
    const dot = rawTo.indexOf(".");
    to = dot > 0 && dot < rawTo.length - 1 && rawTo.indexOf(".", dot + 1) === -1
      ? { database: rawTo.slice(0, dot), table: rawTo.slice(dot + 1) }
      : { database, table: rawTo };
  } else if (isPlainRecord(rawTo)) {
    given(rawTo, `Relation ${JSON.stringify(relName)}.to`, "database", "table");
    if (typeof rawTo["table"] !== "string") {
      fail("E-TYPE", `Relation ${JSON.stringify(relName)}.to requires a string table name.`, {
        suggestion: 'Pass to: "tableName", to: "db.tableName", or to: { database?, table: "tableName" }.',
      });
    }
    if (rawTo["database"] !== undefined && typeof rawTo["database"] !== "string") {
      fail("E-TYPE", `Relation ${JSON.stringify(relName)}.to.database must be a string.`);
    }
    to = { database: (rawTo["database"] as string | undefined) ?? database, table: rawTo["table"] };
  } else {
    return fail("E-TYPE", `Relation ${JSON.stringify(relName)} requires a target table in "to".`, {
      suggestion: 'Pass to: "tableName", to: "db.tableName", or to: { database?, table: "tableName" }.',
    });
  }
  ident(to.database);
  ident(to.table);
  const def = rawDef as unknown as RelationDef | TableRelation;
  const how = def.how ?? "left";
  if (how !== "left" && how !== "inner") {
    fail("E-TYPE", `Relation ${JSON.stringify(relName)} has invalid join how ${JSON.stringify(how)}.`, {
      suggestion: 'Use how: "left" (default) or how: "inner".',
    });
  }

  if (def.kind === "asof") {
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
    const recordedAt = def.recordedAt !== undefined ? normalizeAsofRecordedAt(relName, def.recordedAt) : undefined;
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
      ...(recordedAt !== undefined ? { recordedAt } : {}),
    });
  }

  const rawCard = (def as { readonly cardinality?: unknown }).cardinality;
  if (rawCard !== undefined && rawCard !== "1:1" && rawCard !== "m:1" && rawCard !== "1:m" && rawCard !== "m:n") {
    return fail("E-ROLE", `Relation ${JSON.stringify(relName)} has invalid cardinality ${JSON.stringify(rawCard)}.`, {
      suggestion: 'Use cardinality: "1:1" | "m:1" | "1:m" | "m:n".',
    });
  }
  if (def.expect !== undefined && def.expect !== "1:1" && def.expect !== "m:1") {
    return fail("E-ROLE", `Relation ${JSON.stringify(relName)} has expect ${JSON.stringify(def.expect)}: declarative relations must be "m:1" or "1:1" to prevent fan-out.`, {
      suggestion: 'Use expect: "m:1" or expect: "1:1", or cardinality: "1:m" / "m:n" for pre-aggregated multi-fact lowering.',
    });
  }
  if (def.expect !== undefined && rawCard !== undefined && def.expect !== rawCard) {
    return fail("E-TYPE", `Relation ${JSON.stringify(relName)} specifies conflicting expect (${def.expect}) and cardinality (${rawCard}).`);
  }
  const cardinality = (rawCard ?? def.expect) as "1:1" | "m:1" | "1:m" | "m:n" | undefined;
  if (cardinality === undefined) {
    return fail("E-ROLE", `Relation ${JSON.stringify(relName)} is missing required "expect" or "cardinality".`, {
      suggestion: 'Pass expect: "m:1" | "1:1", or cardinality: "1:1" | "m:1" | "1:m" | "m:n".',
    });
  }
  const on = parseRelationOn(relName, def.on);
  if (!on.length) fail("E-TYPE", `Relation ${JSON.stringify(relName)} must name at least one join key.`);
  return Object.freeze({
    kind: "equi" as const,
    name: relName,
    targetDb: to.database,
    targetTable: to.table,
    on: Object.freeze(on),
    ...(cardinality === "1:1" || cardinality === "m:1" ? { expect: cardinality } : {}),
    ...(rawCard !== undefined ? { cardinality: rawCard } : {}),
    how,
  });
}

const MEASURE_ROLE_KINDS = /* @__PURE__ */ new Set(["additive", "ratio", "snapshot", "nonAdditive", "none"]);

function validateMeasureRole(raw: unknown, what: string): Measure {
  const entries = plainEntries(raw, `${what} role`, "E-TYPE");
  const obj = Object.fromEntries(entries) as Record<string, unknown>;
  if (typeof obj["kind"] !== "string" || !MEASURE_ROLE_KINDS.has(obj["kind"])) {
    fail("E-TYPE", `${what} role.kind must be additive, ratio, snapshot, nonAdditive, or none.`);
  }
  if (obj["kind"] === "ratio" && (typeof obj["numerator"] !== "string" || typeof obj["denominator"] !== "string")) {
    fail("E-TYPE", `${what} ratio role requires string numerator and denominator.`);
  }
  if (obj["kind"] === "snapshot" && (!Array.isArray(obj["entityKey"]) || !obj["entityKey"].length)) {
    fail("E-TYPE", `${what} snapshot role requires a non-empty entityKey list.`);
  }
  return Object.freeze({ ...obj }) as unknown as Measure;
}

const JS_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function formatRowProp(name: string): string {
  return JS_IDENT_RE.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
}

const MAX_MODEL_NS_DEPTH = 4;
const MAX_MODEL_NS_NODES = 256;

/** Build a row namespace combining a table's own columns and reachable dotted relation paths (bounded BFS supporting self-referential & mutual relations). */
function buildModelNamespace(
  byKey: ReadonlyMap<string, { readonly database: string; readonly table: string; readonly frame: Fr; readonly relations: ReadonlyMap<string, StoredRelation>; readonly dimensions: ReadonlyMap<string, StoredDimension> }>,
  entry: { readonly database: string; readonly table: string; readonly frame: Fr; readonly relations: ReadonlyMap<string, StoredRelation> },
  maxDepth = MAX_MODEL_NS_DEPTH,
): Readonly<Record<string, Ex>> {
  const ns: Record<string, Ex> = Object.create(null);
  for (const [k, v] of Object.entries(entry.frame.c)) ns[k] = v;
  let visitedNodes = 0;
  const queue: { readonly cur: typeof entry; readonly prefix: string; readonly throughLeft: boolean; readonly depth: number }[] = [
    { cur: entry, prefix: "", throughLeft: false, depth: 0 },
  ];
  while (queue.length) {
    const item = queue.shift()!;
    if (item.depth >= maxDepth) continue;
    for (const rel of item.cur.relations.values()) {
      if (visitedNodes >= MAX_MODEL_NS_NODES) break;
      const tKey = tableKey(rel.targetDb, rel.targetTable);
      const target = byKey.get(tKey);
      if (!target) continue;
      visitedNodes++;
      const nextPrefix = item.prefix ? `${item.prefix}.${rel.name}` : rel.name;
      const nextLeft = item.throughLeft || rel.how === "left";
      for (const col of target.frame.cols) {
        const dotted = `${nextPrefix}.${col.name}`;
        if (!(dotted in ns)) {
          const rt = nextLeft && SCALAR_LIT.test(col.rt.kind) ? nullable(col.rt, true) : col.rt;
          ns[dotted] = new Ex(Object.freeze({ kind: "col", name: dotted }), "row", rt, false);
        }
      }
      for (const [dName, dim] of target.dimensions) {
        const dotted = `${nextPrefix}.${dName}`;
        if (!(dotted in ns)) {
          const rt = nextLeft && SCALAR_LIT.test(dim.rt.kind) ? nullable(dim.rt, true) : dim.rt;
          ns[dotted] = new Ex(Object.freeze({ kind: "col", name: dotted }), "row", rt, false);
        }
      }
      if (item.depth + 1 < maxDepth) {
        queue.push({ cur: target, prefix: nextPrefix, throughLeft: nextLeft, depth: item.depth + 1 });
      }
    }
  }
  return Object.freeze(ns);
}

/** Collects dotted relation paths inside a stored node (excluding own columns of `baseFrame`). */
function collectDottedFromNode(node: Node, baseCols: Readonly<Record<string, Ex>>, out: Set<string>): void {
  for (const col of nodeCols(node)) {
    if (col.includes(".") && !(col in baseCols)) out.add(col);
  }
}

/** Resolve transitive base & derived measure dependencies for a requested list of named measures. */
function resolveMeasureGraph(
  entry: ModelTableEntry,
  requested: readonly string[],
): { readonly neededBase: Set<string>; readonly derivedOrder: StoredMeasure[] } {
  const neededBase = new Set<string>();
  const derivedOrder: StoredMeasure[] = [];
  const visited = new Set<string>();
  const visit = (name: string): void => {
    if (visited.has(name)) return;
    const def = entry.measures.get(name);
    if (!def) {
      const near = nearest(name, [...entry.measures.keys()]);
      fail("E-NAME", `Table ${tableKey(entry.database, entry.table)} has no declared measure ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    visited.add(name);
    if (def!.kind === "derived") {
      for (const dep of def!.deps ?? []) visit(dep);
      derivedOrder.push(def!);
    } else {
      neededBase.add(name);
    }
  };
  for (const name of requested) visit(name);
  return { neededBase, derivedOrder };
}

/** Infer a safe Measure role for a derived measure (`ratio` when dividing two output columns, else `nonAdditive`). */
function inferDerivedRole(node: Node, outputCols: ReadonlySet<string>): Measure {
  const posScale = (n: Node): number | undefined => {
    if (n.kind !== "lit" || (typeof n.value !== "number" && typeof n.value !== "string") || n.value === "") return undefined;
    const v = Number(n.value);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };
  const isZeroLit = (n: Node): boolean =>
    n.kind === "lit" && (typeof n.value === "number" || (typeof n.value === "string" && n.value !== "")) && Number(n.value) === 0;
  const unwrapSafeDiv = (cur: Node): Node => {
    let n = cur;
    while (true) {
      // divOrZero() / fillNull(0) lowers to `case([[IS_NULL(x), lit(0)]], otherwise: x)`.
      if (
        n.kind === "case" &&
        n.branches.length === 1 &&
        n.otherwise !== null &&
        n.branches[0]![0].kind === "unary" &&
        n.branches[0]![0].op === "IS_NULL" &&
        isZeroLit(n.branches[0]![1]) &&
        canonicalText(n.branches[0]![0].arg) === canonicalText(n.otherwise)
      ) {
        n = n.otherwise;
        continue;
      }
      // divOrNull() lowers float quotients to `FINITE_OR_NULL(DIV(a, b))`.
      if (n.kind === "unary" && n.op === "FINITE_OR_NULL") {
        n = n.arg;
        continue;
      }
      return n;
    }
  };
  let inner = unwrapSafeDiv(node);
  let scale: number | undefined;
  if (inner.kind === "bin" && inner.op === "MUL") {
    const rScale = posScale(inner.rhs);
    const lScale = posScale(inner.lhs);
    if (rScale !== undefined) {
      scale = rScale;
      inner = unwrapSafeDiv(inner.lhs);
    } else if (lScale !== undefined) {
      scale = lScale;
      inner = unwrapSafeDiv(inner.rhs);
    }
  }
  let num = inner.kind === "bin" && inner.op === "DIV" ? inner.lhs : inner.kind === "decimalDiv" ? inner.num : undefined;
  const den = inner.kind === "bin" && inner.op === "DIV" ? inner.rhs : inner.kind === "decimalDiv" ? inner.den : undefined;
  if (scale === undefined && num?.kind === "bin" && num.op === "MUL") {
    const rScale = posScale(num.rhs);
    const lScale = posScale(num.lhs);
    if (rScale !== undefined) {
      scale = rScale;
      num = num.lhs;
    } else if (lScale !== undefined) {
      scale = lScale;
      num = num.rhs;
    }
  }
  if (num?.kind === "col" && den?.kind === "col" && outputCols.has(num.name) && outputCols.has(den.name)) {
    return Object.freeze({ kind: "ratio" as const, numerator: num.name, denominator: den.name, ...(scale !== undefined ? { scale } : {}) });
  }
  return Object.freeze({ kind: "nonAdditive" as const, reason: "derived measure" });
}

/** Adapt a declared Measure role to an output frame's columns, degrading ratio/snapshot safely when companions are absent. */
function adaptRoleForOutput(role: Measure, outputCols: ReadonlySet<string>): Measure | undefined {
  if (role.kind === "none") return undefined;
  const base: Record<string, unknown> = { ...role };
  if (role.currencyColumn !== undefined && !outputCols.has(role.currencyColumn)) delete base["currencyColumn"];
  if (role.unitColumn !== undefined && !outputCols.has(role.unitColumn)) delete base["unitColumn"];
  if (role.qualifiedBy !== undefined) {
    const kept = role.qualifiedBy.filter((c) => outputCols.has(c));
    if (kept.length) base["qualifiedBy"] = Object.freeze(kept);
    else delete base["qualifiedBy"];
  }
  if (role.kind === "ratio" && (!outputCols.has(role.numerator) || !outputCols.has(role.denominator))) {
    return Object.freeze({ kind: "nonAdditive" as const, reason: "ratio without numerator/denominator" });
  }
  if (role.kind === "snapshot" && !role.entityKey.every((k) => outputCols.has(k))) {
    return Object.freeze({ kind: "nonAdditive" as const, reason: "snapshot without entityKey" });
  }
  return Object.freeze(base) as unknown as Measure;
}

/** Pure parser for ISO date/datetime strings and Date instances to UTC epoch nanoseconds (L10-clean). */
function parseInstantNs(raw: unknown): bigint | undefined {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isNaN(ms) ? undefined : BigInt(ms) * 1_000_000n;
  }
  if (isDateValue(raw)) return BigInt(raw.days) * 86_400_000_000_000n;
  if (isInstantValue(raw)) return raw.ticks * 10n ** BigInt(9 - raw.precision);
  if (typeof raw !== "string") return undefined;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (dm) {
    const ms = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]));
    return Number.isNaN(ms) ? undefined : BigInt(ms) * 1_000_000n;
  }
  const tm = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})?$/.exec(raw);
  if (!tm) return undefined;
  let ms = Date.UTC(Number(tm[1]), Number(tm[2]) - 1, Number(tm[3]), Number(tm[4]), Number(tm[5]), Number(tm[6]));
  if (Number.isNaN(ms)) return undefined;
  if (tm[8] && tm[8] !== "Z") {
    const sign = tm[8][0] === "+" ? 1 : -1;
    const offMin = Number(tm[8].slice(1, 3)) * 60 + Number(tm[8].slice(4, 6));
    ms -= sign * offMin * 60_000;
  }
  const fracNs = tm[7] ? BigInt(tm[7].padEnd(9, "0")) : 0n;
  return BigInt(ms) * 1_000_000n + fracNs;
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
    if (n.kind === "subquery") continue;
    if (n.kind === "inSubquery") {
      stack.push(n.arg);
      continue;
    }
    if (n.kind === "col") out.add(n.name);
    else for (const v of Object.values(n)) stack.push(v);
  }
  return out;
}

interface JoinedContext {
  readonly frame: Fr;
  /** Maps dotted path (e.g. "customer.region") or local dimension -> resolved expression on `target` (defaults to `frame`). */
  readonly resolvePath: (path: string, target?: Fr) => Ex;
  /** Maps dotted path -> column name on `frame` when it is a direct column after joins. */
  readonly columnName: (path: string) => string | undefined;
  /** Namespace combining `target.c` with every expanded dotted path so cross-relation measures & dimensions replay cleanly. */
  readonly replayCols: (target?: Fr) => Readonly<Record<string, Ex>>;
}

function resolveRecordedAtOverride(
  prefix: string,
  relName: string,
  overrides: unknown,
): { readonly value: unknown; readonly explicit: boolean } | undefined {
  if (overrides === undefined) return undefined;
  if (isPlainRecord(overrides)) {
    if (Object.hasOwn(overrides, prefix) && overrides[prefix] !== undefined) {
      return { value: overrides[prefix], explicit: true };
    }
    if (Object.hasOwn(overrides, relName) && overrides[relName] !== undefined) {
      return { value: overrides[relName], explicit: true };
    }
    return undefined;
  }
  return { value: overrides, explicit: false };
}

function expandRelations(
  internals: ModelInternals | undefined,
  base: ModelTableEntry | undefined,
  startFrame: Fr,
  dottedPaths: readonly string[],
  recordedAtOverrides?: unknown,
  policy?: RequestPolicy,
  visited?: ReadonlySet<string>,
): JoinedContext {
  const activeVisited: ReadonlySet<string> =
    visited ?? (base ? new Set([tableKey(base.database, base.table)]) : new Set());
  const modelFrames = internals ? [startFrame, ...internals.ordered.map((e) => e.frame)] : [startFrame];
  // Pre-collect referenced leaves and child-relation left keys per hop prefix so each target
  // frame is projected down to only the columns needed before joining (keeps SQL lean and avoids
  // dragging unreferenced Array/Map/Opaque columns across LEFT JOINs under S8).
  const splitPaths: (readonly string[])[] = [];
  const leavesByPrefix = new Map<string, Set<string>>();
  const childrenByPrefix = new Map<string, Set<string>>();
  const seenPaths = new Set<string>();
  const pathQueue: string[] = [...dottedPaths];
  while (pathQueue.length) {
    const path = pathQueue.shift()!;
    if (seenPaths.has(path)) continue;
    if (seenPaths.size >= MAX_DEPTH * 8) fail("E-IR", `Relation path expansion exceeded safety limit (L13).`);
    seenPaths.add(path);
    const parts = path.split(".");
    if (parts.length < 2 || parts.some((p) => !p)) {
      fail("E-NAME", `Invalid relation path ${JSON.stringify(path)}.`);
    }
    splitPaths.push(parts);
    const leafPrefix = parts.slice(0, -1).join(".");
    const leaf = parts[parts.length - 1]!;
    let leaves = leavesByPrefix.get(leafPrefix);
    if (!leaves) leavesByPrefix.set(leafPrefix, (leaves = new Set()));
    leaves.add(leaf);
    for (let i = 1; i < parts.length - 1; i++) {
      const parentPrefix = parts.slice(0, i).join(".");
      let children = childrenByPrefix.get(parentPrefix);
      if (!children) childrenByPrefix.set(parentPrefix, (children = new Set()));
      children.add(parts[i]!);
    }
    // If the leaf is a derived dimension on the target table that itself references further relations,
    // recursively enqueue those prefixed dotted paths so downstream hops are joined and projected too.
    if (internals && base) {
      let cur: ModelTableEntry | undefined = base;
      for (let i = 0; i < parts.length - 1 && cur; i++) {
        const rel = cur.relations.get(parts[i]!);
        cur = rel ? internals.byKey.get(tableKey(rel.targetDb, rel.targetTable)) : undefined;
      }
      const dim = cur?.dimensions.get(leaf);
      if (dim) {
        const nested = new Set<string>();
        collectDottedFromNode(dim.node, cur!.frame.c, nested);
        for (const sub of nested) pathQueue.push(`${leafPrefix}.${sub}`);
      }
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
    const recOverride = rel.kind === "asof" ? resolveRecordedAtOverride(prefix, rel.name, recordedAtOverrides) : undefined;
    const recRightCol =
      rel.kind === "asof"
        ? rel.recordedAt?.right ?? (recOverride !== undefined ? target.frame.roles().roles.recordedAt?.column : undefined)
        : undefined;
    if (rel.kind === "asof") {
      needed.add(rel.time[1]);
      if (Array.isArray(asofTieBreak)) for (const tb of asofTieBreak) needed.add(tb);
      if (recRightCol !== undefined) needed.add(recRightCol);
      else if (recOverride !== undefined) {
        const why = roleDropNote(target.frame.roles().dropped, ["recordedAt"]);
        fail("E-ROLE", `Asof relation ${JSON.stringify(rel.name)} cannot apply recordedAt cutoff because neither the relation nor target table ${tableKey(target.database, target.table)} declares a recordedAt column${why ? ` (${why})` : ""}.`);
      }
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
        if (childRel.kind === "asof") {
          needed.add(childRel.time[0]);
          if (childRel.recordedAt && "left" in childRel.recordedAt) needed.add(childRel.recordedAt.left);
        }
      }
    }
    const targetBaseFrame = applyTargetRequiredFilters(internals, target, policy, recordedAtOverrides, activeVisited);
    const available = new Set(targetBaseFrame.cols.map((c) => c.name));
    const keep = targetBaseFrame.cols.map((c) => c.name).filter((name) => needed.has(name));
    const rightFrame =
      targetBaseFrame.cols.length > 0 && keep.length > 0 && keep.length < targetBaseFrame.cols.length && rel.on.every(([, rk]) => available.has(rk)) && (rel.kind !== "asof" || available.has(rel.time[1]))
        ? targetBaseFrame.select(...keep)
        : targetBaseFrame;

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
      let asofRecordedAt: unknown;
      if (recRightCol !== undefined) {
        const actualRightRec = origToJoinedRight.get(recRightCol) ?? recRightCol;
        const allowExactRec = rel.recordedAt?.allowExact ?? true;
        if (recOverride !== undefined) {
          asofRecordedAt = { right: actualRightRec, cutoff: recOverride.value, allowExact: allowExactRec };
        } else if (rel.recordedAt) {
          if ("left" in rel.recordedAt) {
            const actualLeftRec = parent.colMap ? parent.colMap.get(rel.recordedAt.left) ?? rel.recordedAt.left : rel.recordedAt.left;
            asofRecordedAt = { left: actualLeftRec, right: actualRightRec, allowExact: allowExactRec };
          } else if (rel.recordedAt.cutoff !== undefined) {
            asofRecordedAt = { right: actualRightRec, cutoff: rel.recordedAt.cutoff, allowExact: allowExactRec };
          }
        }
      }
      current = current.asofJoin(asofRight, {
        ...(asofOn.length ? { on: asofOn } : {}),
        time: [actualLeftTime, actualRightTime],
        how: rel.how,
        direction: rel.direction,
        allowExact: rel.allowExact,
        ...(rel.tolerance ? { tolerance: `${rel.tolerance.ns}ns` } : {}),
        tieBreak: actualTieBreak,
        ...(asofRecordedAt !== undefined ? { recordedAt: asofRecordedAt } : {}),
        suffix,
      });
    } else {
      if (rel.cardinality === "1:m" || rel.cardinality === "m:n") {
        return fail("E-ROLE", `Relation ${JSON.stringify(relName)} has cardinality ${JSON.stringify(rel.cardinality)}: row-level expansion is refused to prevent fan-out.`, {
          suggestion: `Aggregate measures from ${relName} via summarize() so chdf pre-aggregates each fact branch before joining.`,
        });
      }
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
      current = current.join(rightFrame, { on: onMap, how: rel.how, expect: rel.expect!, suffix });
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

  const resolveDotted = (path: string, target: Fr, depth = 0): Ex => {
    if (depth > MAX_DEPTH) fail("E-IR", `Relation dimension expansion exceeds depth ${MAX_DEPTH} (L13).`);
    const parts = path.split(".");
    const hopPrefix = parts.slice(0, -1).join(".");
    const rec = joined.get(hopPrefix);
    if (!rec) return fail("E-NAME", `Unresolved relation path ${JSON.stringify(path)}.`);
    const leaf = parts[parts.length - 1]!;
    const dim = rec.entry.dimensions.get(leaf);
    if (dim) {
      const ns: Record<string, Ex> = Object.create(null);
      for (const [orig, actual] of rec.colMap) ns[orig] = target.col(actual);
      const nested = new Set<string>();
      collectDottedFromNode(dim.node, rec.entry.frame.c, nested);
      for (const sub of nested) ns[sub] = resolveDotted(`${hopPrefix}.${sub}`, target, depth + 1);
      return replayNode(dim.node, Object.freeze(ns), modelFrames);
    }
    const actual = rec.colMap.get(leaf);
    if (!actual) return fail("E-NAME", `Related table ${tableKey(rec.entry.database, rec.entry.table)} has no column ${JSON.stringify(leaf)}.`);
    return target.col(actual);
  };

  const replayCols = (target: Fr = current): Readonly<Record<string, Ex>> => {
    if (!dottedPaths.length) return target.c;
    const ns: Record<string, Ex> = Object.create(null);
    for (const [k, v] of Object.entries(target.c)) ns[k] = v;
    for (const p of dottedPaths) ns[p] = resolveDotted(p, target);
    return Object.freeze(ns);
  };

  const resolvePath = (path: string, target: Fr = current): Ex => {
    if (!path.includes(".")) {
      const dim = base?.dimensions.get(path);
      if (dim) return replayNode(dim.node, replayCols(target), modelFrames);
      return target.col(path);
    }
    return resolveDotted(path, target);
  };

  return {
    frame: current,
    columnName: (path: string): string | undefined => {
      if (!path.includes(".")) return path in current.c ? path : undefined;
      const parts = path.split(".");
      const rec = joined.get(parts.slice(0, -1).join("."));
      return rec?.colMap.get(parts[parts.length - 1]!);
    },
    resolvePath,
    replayCols,
  };
}

// ---- summarize() core expansion (§3.1 rule 7) ----------------------------------------------

const WHERE_KEYS = /* @__PURE__ */ new Set(["col", "op", "value", "values", "low", "high"]);
const AND_KEYS = /* @__PURE__ */ new Set(["and"]);
const OR_KEYS = /* @__PURE__ */ new Set(["or"]);
const NOT_KEYS = /* @__PURE__ */ new Set(["not"]);
const WHERE_OPS = /* @__PURE__ */ new Set<WhereOp>(["eq", "ne", "lt", "lte", "gt", "gte", "in", "notIn", "isNull", "notNull", "contains", "icontains", "startsWith", "endsWith", "matches", "like", "ilike", "between"]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v) || isEx(v) || v instanceof Placeholder) return false;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function directColOf(node: Node): string | undefined {
  let cur = node;
  while (cur.kind === "unary" && cur.op === "NAN_TO_NULL") cur = cur.arg;
  return cur.kind === "col" ? cur.name : undefined;
}

function isWhereExprLike(v: unknown): boolean {
  if (!isPlainRecord(v)) return false;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  if (keys.length === 1 && (keys[0] === "and" || keys[0] === "or" || keys[0] === "not")) return true;
  return "col" in v && v["col"] !== undefined && "op" in v && v["op"] !== undefined;
}

function isWhereExprObj(v: unknown, hasCol?: (name: string) => boolean): v is WhereExpr {
  if (!isPlainRecord(v)) return false;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined);
  if (keys.length === 1) {
    const k = keys[0]!;
    if (k === "and" || k === "or") {
      const val = v[k];
      if (hasCol?.(k)) {
        return Array.isArray(val) && val.length > 0 && val.every((el) => isWhereExprLike(el));
      }
      return true;
    }
    if (k === "not") {
      const val = v[k];
      if (hasCol?.(k)) {
        return isWhereExprLike(val);
      }
      return true;
    }
  }
  if ("col" in v && v["col"] !== undefined && "op" in v && v["op"] !== undefined) {
    if (hasCol?.("col") && hasCol?.("op")) {
      const op = v["op"];
      return (
        typeof op === "string" &&
        WHERE_OPS.has(op as WhereOp) &&
        keys.every((k) => WHERE_KEYS.has(k)) &&
        (op === "isNull" || op === "notNull"
          ? keys.length === 2
          : "value" in v || "values" in v || "low" in v || "high" in v)
      );
    }
    return true;
  }
  return false;
}

function collectDottedFromWhereExpr(expr: unknown, entry: ModelTableEntry | undefined, out: Set<string>, depth = 0): void {
  if (depth > MAX_DEPTH) fail("E-IR", `Filter expression is nested deeper than ${MAX_DEPTH} (L13).`);
  if (!isPlainRecord(expr)) return;
  if ("and" in expr) {
    if (Array.isArray(expr["and"])) {
      for (const c of expr["and"]) collectDottedFromWhereExpr(c, entry, out, depth + 1);
    }
  } else if ("or" in expr) {
    if (Array.isArray(expr["or"])) {
      for (const c of expr["or"]) collectDottedFromWhereExpr(c, entry, out, depth + 1);
    }
  } else if ("not" in expr) {
    collectDottedFromWhereExpr(expr["not"], entry, out, depth + 1);
  } else if (typeof expr["col"] === "string") {
    if (expr["col"].includes(".")) {
      out.add(expr["col"]);
    } else if (entry?.dimensions.has(expr["col"])) {
      collectDottedFromNode(entry.dimensions.get(expr["col"])!.node, entry.frame.c, out);
    }
  }
}

function collectDottedFromWhere(where: unknown, frame: Fr, entry: ModelTableEntry | undefined, out: Set<string>): void {
  if (where === undefined) return;
  if (Array.isArray(where)) {
    for (const item of where) collectDottedFromWhere(item, frame, entry, out);
    return;
  }
  const hasCol = (k: string): boolean => k in frame.c || Boolean(entry?.dimensions.has(k));
  if (isWhereExprObj(where, hasCol)) {
    collectDottedFromWhereExpr(where, entry, out);
    return;
  }
  if (isPlainRecord(where)) {
    for (const key of Object.keys(where)) {
      if (key.includes(".")) out.add(key);
      else if (entry?.dimensions.has(key)) collectDottedFromNode(entry.dimensions.get(key)!.node, entry.frame.c, out);
    }
  }
}

function buildWhereClause(col: Ex, clause: WhereClause): Ex {
  switch (clause.op) {
    case "eq":
      if (clause.value === null) {
        return fail("E-TYPE", "NULL is tested with isNull(), never compared.", {
          suggestion: `Use { col: ${JSON.stringify(clause.col)}, op: "isNull" } instead.`,
        });
      }
      return col.eq(clause.value);
    case "ne":
      if (clause.value === null) {
        return fail("E-TYPE", "NULL is tested with isNull(), never compared.", {
          suggestion: `Use { col: ${JSON.stringify(clause.col)}, op: "notNull" } instead.`,
        });
      }
      return col.ne(clause.value);
    case "lt": return col.lt(clause.value);
    case "lte": return col.le(clause.value);
    case "gt": return col.gt(clause.value);
    case "gte": return col.ge(clause.value);
    case "in": return col.isIn(clause.values);
    case "notIn": return col.isIn(clause.values).not();
    case "isNull": return col.isNull();
    case "notNull": return col.notNull();
    case "contains": return (col as unknown as { str: { contains(v: unknown): Ex } }).str.contains(clause.value);
    case "icontains": {
      if (typeof clause.value !== "string") fail("E-TYPE", `Operator "icontains" requires a string value.`);
      return (col as unknown as { str: { icontains(v: string): Ex } }).str.icontains(clause.value);
    }
    case "startsWith": return (col as unknown as { str: { startsWith(v: unknown): Ex } }).str.startsWith(clause.value);
    case "endsWith": return (col as unknown as { str: { endsWith(v: unknown): Ex } }).str.endsWith(clause.value);
    case "matches": {
      if (typeof clause.value !== "string") fail("E-TYPE", `Operator "matches" requires a string pattern.`);
      return (col as unknown as { str: { match(v: string): Ex } }).str.match(clause.value);
    }
    case "like": {
      if (typeof clause.value !== "string") fail("E-TYPE", `Operator "like" requires a string pattern.`);
      return (col as unknown as { str: { like(v: string): Ex } }).str.like(clause.value);
    }
    case "ilike": {
      if (typeof clause.value !== "string") fail("E-TYPE", `Operator "ilike" requires a string pattern.`);
      return (col as unknown as { str: { ilike(v: string): Ex } }).str.ilike(clause.value);
    }
    case "between": return col.between(clause.low, clause.high);
  }
}

function buildWhereExpr(expr: unknown, resolveCol: (col: string) => Ex, depth = 0): Ex {
  if (depth > MAX_DEPTH) fail("E-IR", `Filter expression is nested deeper than ${MAX_DEPTH} (L13).`);
  if (!isPlainRecord(expr)) fail("E-IR", "Filter expression must be a plain filter object.");
  if ("and" in expr) {
    closedKeys(expr, "Filter expression", AND_KEYS, "E-IR");
    if (!Array.isArray(expr["and"])) {
      fail("E-IR", "Filter `and` group must be a non-empty list of filter expressions.", {
        suggestion: "Pass an array of filter clauses such as { and: [{ col, op, value }, ...] }.",
      });
    }
    if (!expr["and"].length) fail("E-IR", "Filter `and` group must not be empty.");
    return (expr["and"] as unknown[]).map((c) => buildWhereExpr(c, resolveCol, depth + 1)).reduce((a, b) => a.and(b));
  }
  if ("or" in expr) {
    closedKeys(expr, "Filter expression", OR_KEYS, "E-IR");
    if (!Array.isArray(expr["or"])) {
      fail("E-IR", "Filter `or` group must be a non-empty list of filter expressions.", {
        suggestion: "Pass an array of filter clauses such as { or: [{ col, op, value }, ...] }.",
      });
    }
    if (!expr["or"].length) fail("E-IR", "Filter `or` group must not be empty.");
    return (expr["or"] as unknown[]).map((c) => buildWhereExpr(c, resolveCol, depth + 1)).reduce((a, b) => a.or(b));
  }
  if ("not" in expr) {
    closedKeys(expr, "Filter expression", NOT_KEYS, "E-IR");
    if (!isPlainRecord(expr["not"])) {
      fail("E-IR", "Filter `not` expression must be a plain filter object.", {
        suggestion: "Pass a filter clause object such as { not: { col, op, value } }.",
      });
    }
    return buildWhereExpr(expr["not"], resolveCol, depth + 1).not();
  }
  const clause = closedKeys(expr, "Filter clause", WHERE_KEYS, "E-IR");
  if (typeof clause["col"] !== "string" || !clause["col"]) fail("E-IR", "Filter clause `col` must be a non-empty string.");
  if (typeof clause["op"] !== "string" || !WHERE_OPS.has(clause["op"] as WhereOp)) {
    fail("E-IR", `Filter clause operator ${JSON.stringify(clause["op"])} is not a supported filter operator (L8, L11).`);
  }
  const op = clause["op"] as WhereOp;
  if (op === "isNull" || op === "notNull") {
    if (clause["value"] !== undefined || clause["values"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) {
      fail("E-IR", `Filter operator ${JSON.stringify(op)} takes no value.`);
    }
  } else if (op === "in" || op === "notIn") {
    if (!Array.isArray(clause["values"])) fail("E-IR", `Filter operator ${JSON.stringify(op)} requires a values array.`);
    if (clause["value"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) fail("E-IR", `Filter operator ${JSON.stringify(op)} takes only values.`);
  } else if (op === "between") {
    if (clause["low"] === undefined || clause["high"] === undefined) fail("E-IR", `Filter operator "between" requires low and high.`);
    if (clause["value"] !== undefined || clause["values"] !== undefined) fail("E-IR", `Filter operator "between" takes only low and high.`);
  } else {
    if (clause["value"] === undefined) fail("E-IR", `Filter operator ${JSON.stringify(op)} requires value.`);
    if (clause["values"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) fail("E-IR", `Filter operator ${JSON.stringify(op)} takes only value.`);
  }
  return buildWhereClause(resolveCol(clause["col"] as string), clause as unknown as WhereClause);
}

function validateTimeRangeValue(tr: unknown, what: string): TimeRange {
  const obj = closedKeys(tr, what, new Set(["from", "to"]), "E-IR");
  if (typeof obj["from"] !== "string" || !obj["from"] || typeof obj["to"] !== "string" || !obj["to"]) {
    fail("E-IR", `${what} requires non-empty string \`from\` and \`to\`.`);
  }
  const from = obj["from"] as string;
  const to = obj["to"] as string;
  const fNs = parseInstantNs(from);
  const tNs = parseInstantNs(to);
  if (fNs !== undefined && tNs !== undefined && fNs > tNs) {
    fail("E-TYPE", `${what}.from (${JSON.stringify(from)}) must not be after ${what}.to (${JSON.stringify(to)}).`);
  }
  return Object.freeze({ from, to });
}

function stripRelPrefix(node: Node, relName: string): Node {
  const prefix = `${relName}.`;
  const walk = (cur: unknown): unknown => {
    if (!cur || typeof cur !== "object") return cur;
    if (Array.isArray(cur)) return Object.freeze(cur.map(walk));
    const o = cur as Record<string, unknown>;
    if (o["kind"] === "col" && typeof o["name"] === "string" && o["name"].startsWith(prefix)) {
      return Object.freeze({ ...o, name: o["name"].slice(prefix.length) });
    }
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) next[k] = walk(v);
    const frozen = Object.freeze(next);
    const savedRt = nodeType.get(cur as Node);
    if (savedRt) nodeType.set(frozen as Node, savedRt);
    return frozen;
  };
  return walk(node) as Node;
}

const isZeroFilledS4 = (node: Node): boolean =>
  node.kind === "agg" &&
  (node.kernel === "count" ||
    node.kernel === "nunique" ||
    (node.kernel === "sum" && node.options.minCount === undefined));

function summarizeImpl(
  frame: Fr,
  spec: SummarizeSpec<any, any, any>,
  internals?: ModelInternals,
  entry?: ModelTableEntry,
  rollupTargets?: readonly (readonly [string, Measure])[],
  preExpanded?: JoinedContext,
  policy?: RequestPolicy,
): Fr {
  given(spec, "summarize", "by", "measures", "where", "having", "last", "timeRange", "every", "on", "tz", "recordedAt", "orderBy", "limit", "offset", "cursor", "totals", "compare");

  const byItems = spec.by === undefined ? [] : Array.isArray(spec.by) ? spec.by : [spec.by];
  const measureItems = Array.isArray(spec.measures) ? spec.measures : [spec.measures];

  // Detect first-hop 1:m / m:n equi relations so multi-fact measures can be classified upfront.
  const fanoutRels = new Map<string, { readonly rel: Extract<StoredRelation, { kind: "equi" }>; readonly target: ModelTableEntry }>();
  if (internals && entry) {
    for (const [rName, rel] of entry.relations) {
      if (rel.kind === "equi" && (rel.cardinality === "1:m" || rel.cardinality === "m:n")) {
        const target = internals.byKey.get(tableKey(rel.targetDb, rel.targetTable));
        if (target) fanoutRels.set(rName, { rel, target });
      }
    }
  }

  // Parse requested named measures & inline aggregate records upfront so cross-relation & derived dependencies are known before joining.
  const requestedOrder: { readonly name: string; readonly kind: "named" | "inline"; readonly rawVal?: unknown }[] = [];
  const requestedNamed: string[] = [];
  const dottedFanoutMeasures = new Map<string, { readonly rn: string; readonly target: ModelTableEntry; readonly def: StoredMeasure }>();
  const seenRequested = new Set<string>();
  for (const item of measureItems) {
    if (typeof item === "string") {
      if (!entry) fail("E-NAME", `Named measure ${JSON.stringify(item)} requires a SemanticModel.`);
      if (item.includes(".")) {
        const dot = item.indexOf(".");
        const rn = item.slice(0, dot);
        const mn = item.slice(dot + 1);
        const info = !mn.includes(".") ? fanoutRels.get(rn) : undefined;
        if (!info) {
          const near = nearest(item, [...entry!.measures.keys()]);
          fail("E-NAME", `Table ${tableKey(entry!.database, entry!.table)} has no declared measure ${JSON.stringify(item)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
        const mDef = info!.target.measures.get(mn);
        if (!mDef || mDef.kind !== "base") {
          const near = nearest(mn, [...info!.target.measures.keys()]);
          fail("E-NAME", `Related table ${tableKey(info!.target.database, info!.target.table)} has no base measure ${JSON.stringify(mn)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
        if (seenRequested.has(item)) fail("E-DUPCOL", `summarize() names measure ${JSON.stringify(item)} twice.`);
        seenRequested.add(item);
        dottedFanoutMeasures.set(item, { rn, target: info!.target, def: mDef! });
        requestedOrder.push({ name: item, kind: "named" });
        continue;
      }
      if (!entry!.measures.has(item)) {
        const near = nearest(item, [...entry!.measures.keys()]);
        fail("E-NAME", `Table ${tableKey(entry!.database, entry!.table)} has no declared measure ${JSON.stringify(item)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
      }
      if (seenRequested.has(item)) fail("E-DUPCOL", `summarize() names measure ${JSON.stringify(item)} twice.`);
      seenRequested.add(item);
      requestedNamed.push(item);
      requestedOrder.push({ name: item, kind: "named" });
    } else if (isPlainRecord(item)) {
      for (const [name, rawVal] of plainEntries(item, "summarize measures")) {
        ident(name);
        if (seenRequested.has(name)) fail("E-DUPCOL", `summarize() names measure ${JSON.stringify(name)} twice.`);
        seenRequested.add(name);
        requestedOrder.push({ name, kind: "inline", rawVal });
      }
    } else {
      fail("E-TYPE", "summarize() measures must be declared measure names or an aggregate record.");
    }
  }
  if (!requestedOrder.length) fail("E-TYPE", "summarize() requires at least one measure.");

  const graph = entry && requestedNamed.length ? resolveMeasureGraph(entry, requestedNamed) : { neededBase: new Set<string>(), derivedOrder: [] as StoredMeasure[] };
  const modelFrames = internals ? [frame, ...internals.ordered.map((e) => e.frame)] : [frame];

  // Classify 1:m / m:n measures (both declared dotted measures and inline aggregate records) before relation expansion.
  const factMeasures = new Map<string, { readonly name: string; readonly ex: Ex }[]>();
  const fanoutInlineNames = new Set<string>();
  const usedFanoutRels = new Set<string>();
  const inlineDotted = new Set<string>();
  if (fanoutRels.size > 0) {
    for (const [mName, { rn, target, def }] of dottedFanoutMeasures) {
      usedFanoutRels.add(rn);
      const list = factMeasures.get(rn) ?? [];
      list.push({ name: mName, ex: replayNode(def.node, target.frame.c, modelFrames) });
      factMeasures.set(rn, list);
    }
    let probeNs: Record<string, Ex> | undefined;
    for (const req of requestedOrder) {
      if (req.kind !== "inline") continue;
      if (!probeNs) {
        probeNs = Object.create(null) as Record<string, Ex>;
        for (const c of frame.cols) probeNs[c.name] = frame.col(c.name);
        for (const [rName, { target }] of fanoutRels) {
          for (const tc of target.frame.cols) {
            probeNs[`${rName}.${tc.name}`] = new Ex(Object.freeze({ kind: "col", name: `${rName}.${tc.name}` }), "row", tc.rt);
          }
        }
      }
      let resolved: unknown;
      try {
        resolved = resolveDeferred(req.rawVal, probeNs);
      } catch (err) {
        if (err instanceof ChdfError) throw err;
        continue;
      }
      if (!isEx(resolved) || resolved.grain !== "agg") {
        fail("E-COMBO", `The measure ${JSON.stringify(req.name)} is not a reduction.`);
      }
      const cols = nodeCols(resolved.node);
      const hitFanout = new Set<string>();
      for (const c of cols) {
        const dot = c.indexOf(".");
        if (dot > 0 && fanoutRels.has(c.slice(0, dot))) hitFanout.add(c.slice(0, dot));
      }
      if (hitFanout.size > 1 || (hitFanout.size === 1 && [...cols].some((c) => !c.startsWith(`${[...hitFanout][0]!}.`)))) {
        fail("E-ROLE", `Measure ${JSON.stringify(req.name)} mixes columns from multiple tables across a 1:m/m:n relation; split into separate measures so each fact branch pre-aggregates safely.`);
      }
      if (hitFanout.size === 1) {
        const rn = [...hitFanout][0]!;
        usedFanoutRels.add(rn);
        fanoutInlineNames.add(req.name);
        const list = factMeasures.get(rn) ?? [];
        list.push({ name: req.name, ex: new Ex(stripRelPrefix(resolved.node, rn), "agg", resolved.rt, false) });
        factMeasures.set(rn, list);
      } else {
        for (const c of cols) if (c.includes(".")) inlineDotted.add(c);
      }
    }
  }

  // 1. Collect dotted relation paths from `by`, local derived dimensions, `where`, and needed base measures.
  let ctx: JoinedContext;
  if (preExpanded) {
    ctx = preExpanded;
  } else {
    const dotted = new Set<string>(inlineDotted);
    for (const item of byItems) {
      if (typeof item === "string") {
        if (item.includes(".")) dotted.add(item);
        else if (entry?.dimensions.has(item)) collectDottedFromNode(entry.dimensions.get(item)!.node, entry.frame.c, dotted);
      }
    }
    collectDottedFromWhere(spec.where, frame, entry, dotted);
    if (entry) {
      for (const baseName of graph.neededBase) {
        collectDottedFromNode(entry.measures.get(baseName)!.node, entry.frame.c, dotted);
      }
    }
    ctx = expandRelations(internals, entry, frame, [...dotted], spec.recordedAt, policy);
  }
  let current = preExpanded ? frame : ctx.frame;

  const applyWhere = (target: Fr): Fr => {
    if (spec.where === undefined) return target;
    const items = Array.isArray(spec.where) ? spec.where : [spec.where];
    const hasWhereCol = (k: string): boolean => k in target.c || Boolean(entry?.dimensions.has(k));
    const mapped: unknown[] = [];
    for (const item of items) {
      if (isWhereExprObj(item, hasWhereCol)) {
        mapped.push(buildWhereExpr(item, (col) => ctx.resolvePath(col, target)));
      } else if (isPlainRecord(item)) {
        const rec: Record<string, unknown> = Object.create(null);
        for (const [k, v] of Object.entries(item)) {
          if (v === undefined) continue;
          if (v === null) {
            ctx.resolvePath(k, target); // ensure unknown column/path still fails with E-NAME first
            fail("E-TYPE", `NULL is tested with isNull(), never compared (where: { ${JSON.stringify(k)}: null } violates S3).`, {
              suggestion: `Use a structured WhereExpr { col: ${JSON.stringify(k)}, op: "isNull" } or a callback predicate (r) => r${formatRowProp(k)}.isNull().`,
            });
          }
          if (k.includes(".")) {
            const actual = ctx.columnName(k);
            if (actual) {
              rec[actual] = v;
            } else {
              const ex = ctx.resolvePath(k, target);
              mapped.push(Array.isArray(v) ? ex.isIn(v) : ex.eq(v));
            }
          } else if (entry?.dimensions.has(k) && !(k in target.c)) {
            const ex = ctx.resolvePath(k, target);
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
    return mapped.length ? target.filter(...mapped) : target;
  };

  // 2 & 3. Apply `last`, `timeRange`, and `where` (keep `where` before time window when `compare` is used so prior period retains `where`).
  const timeCol = spec.on ?? current.roles().roles.eventTime;
  let validatedTimeRange: TimeRange | undefined;
  let beforeTimeWindow: Fr;
  const applyTimeWindow = (target: Fr): Fr => {
    let out = target;
    if (spec.last !== undefined) {
      const lastOpts: { on?: string; tz?: string } = {};
      if (spec.on !== undefined) lastOpts.on = spec.on;
      if (spec.tz !== undefined && timeCol && out.col(timeCol).rt.kind === "date") lastOpts.tz = spec.tz;
      out = out.last(spec.last, Object.keys(lastOpts).length ? lastOpts : undefined);
    }
    if (spec.timeRange !== undefined) {
      validatedTimeRange = validateTimeRangeValue(spec.timeRange, "summarize() timeRange");
      if (!timeCol) {
        const why = roleDropNote(out.roles().dropped, ["eventTime"]);
        fail("E-ROLE", `summarize() with timeRange requires a time column, but no { on } option was passed and the frame has no eventTime role${why ? ` (${why})` : ""}.`, {
          suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
        });
      }
      out = out.filter(out.col(timeCol).between(validatedTimeRange.from, validatedTimeRange.to));
    }
    return out;
  };
  if (spec.compare !== undefined) {
    current = applyWhere(current);
    beforeTimeWindow = current;
    current = applyTimeWindow(current);
  } else {
    beforeTimeWindow = current;
    current = applyWhere(applyTimeWindow(current));
  }

  // Save pre-aggregation frame for `totals: true`.
  const preAgg = current;

  // 4. Validate companion columns for rollupTargets & explicitly roled model measures (including dotted 1:m measures).
  const byNames: string[] = [];
  const bySourceCols = new Set<string>();
  const curReplayCols = current.cols.length ? ctx.replayCols(current) : undefined;
  for (const item of byItems) {
    if (typeof item === "string") {
      byNames.push(item);
      const dim = entry?.dimensions.get(item);
      if (dim) {
        const src = directColOf(dim.node);
        if (src !== undefined) bySourceCols.add(src);
        if (item in current.c) bySourceCols.add(item);
      } else {
        bySourceCols.add(item);
      }
    } else if (isPlainRecord(item)) {
      for (const [alias, rawVal] of Object.entries(item)) {
        ident(alias);
        byNames.push(alias);
        try {
          const resolved = resolveDeferred(rawVal, curReplayCols);
          if (isEx(resolved)) {
            const src = directColOf(resolved.node);
            if (src !== undefined) bySourceCols.add(src);
          }
        } catch {
          // runAgg will surface any invalid expression cleanly
        }
      }
    } else {
      fail("E-TYPE", "summarize() by entries must be column/dimension names or expression records.");
    }
  }

  const lookupMeasureDef = (name: string): StoredMeasure | undefined =>
    dottedFanoutMeasures.get(name)?.def ?? entry?.measures.get(name);
  const explicitRoledMeasures: (readonly [string, Measure])[] = [];
  if (entry) {
    for (const req of requestedOrder) {
      if (req.kind === "named") {
        const def = lookupMeasureDef(req.name);
        if (def?.role) explicitRoledMeasures.push([req.name, def.role]);
      }
    }
  }
  const companionTargets = [...(rollupTargets ?? []), ...explicitRoledMeasures];
  if (companionTargets.length) {
    const pinned = framePinned(preAgg);
    const allowedCols =
      spec.totals === true
        ? new Set<string>(pinned)
        : new Set<string>([...bySourceCols, ...(spec.every !== undefined && timeCol ? [timeCol] : []), ...pinned]);
    for (const [colName, role] of companionTargets) {
      if (role.kind === "none") continue;
      for (const companion of [...(role.currencyColumn !== undefined ? [role.currencyColumn] : []), ...(role.unitColumn !== undefined ? [role.unitColumn] : []), ...(role.qualifiedBy ?? [])]) {
        if (!allowedCols.has(companion)) {
          fail("E-ROLE", `Measure ${JSON.stringify(colName)} aggregates ${JSON.stringify(colName)}, whose companion column ${JSON.stringify(companion)} is neither a group key nor pinned to a single value.`);
        }
      }
    }
  }

  // Helper to run base aggregation + fanout-safe multi-fact lowering + derived measures over a source frame
  // (reused uniformly for detail, compare prior, and grand total).
  const requestedMeasureNames = requestedOrder.map((r) => r.name);
  const zeroFillS4 = (joined: Fr, mList: readonly { readonly name: string; readonly ex: Ex }[]): Fr => {
    const fills: Record<string, Ex> = Object.create(null);
    for (const fm of mList) {
      if (!isZeroFilledS4(fm.ex.node)) continue;
      const c = joined.col(fm.name);
      if (c.rt.nullable) fills[fm.name] = c.fillNull(c.rt.kind === "decimal" ? "0" : 0);
    }
    return Object.keys(fills).length ? joined.assign(fills) : joined;
  };
  const assertParentUnique = (probeFrame: Fr, rn: string, rel: Extract<StoredRelation, { kind: "equi" }>): void => {
    if (probeFrame.advise().some((a) => a.code === "A-FANOUT")) {
      const lkList = rel.on.map(([lk]) => lk).join(", ");
      fail(
        "E-LAW",
        `1:m relation ${JSON.stringify(rn)} from ${tableKey(entry!.database, entry!.table)} has no parent uniqueness evidence on [${lkList}] (§8.4): summarize() refuses potential fan-out that would multiply child measures.`,
        {
          suggestion: `Declare unique: [${JSON.stringify(rel.on.map(([lk]) => lk))}] on ${entry!.table} in createModel(), annotate entityKeys with uniqueKeys: true, or prove uniqueness with law.unique() / latestBy().`,
        },
      );
    }
  };
  const resolveByExprs = (target: Fr, rCols: Record<string, Ex>): { readonly byExprs: Record<string, Ex>; readonly hasComputedBy: boolean } => {
    const byExprs: Record<string, Ex> = Object.create(null);
    let hasComputedBy = false;
    for (const item of byItems) {
      if (typeof item === "string") {
        if (item.includes(".")) {
          byExprs[item] = ctx.resolvePath(item, target);
          hasComputedBy = true;
        } else if (entry?.dimensions.has(item)) {
          byExprs[item] = replayNode(entry.dimensions.get(item)!.node, rCols, modelFrames);
          hasComputedBy = true;
        } else {
          byExprs[item] = target.col(item);
        }
      } else if (isPlainRecord(item)) {
        for (const [alias, rawVal] of Object.entries(item)) {
          byExprs[alias] = row(resolveDeferred(rawVal, target.cols.length ? rCols : undefined), `The group key ${alias}`);
          hasComputedBy = true;
        }
      }
    }
    return { byExprs, hasComputedBy };
  };
  const resolveBaseRecord = (target: Fr, rCols: Record<string, Ex>, cntName?: string): Record<string, Ex> => {
    const rec: Record<string, Ex> = Object.create(null);
    for (const req of requestedOrder) {
      if (dottedFanoutMeasures.has(req.name) || fanoutInlineNames.has(req.name)) continue;
      if (req.kind === "inline") {
        const resolved = resolveDeferred(req.rawVal, target.cols.length ? rCols : undefined);
        if (!isEx(resolved) || resolved.grain !== "agg") {
          fail("E-COMBO", `The measure ${JSON.stringify(req.name)} is not a reduction.`);
        }
        rec[req.name] = resolved;
      } else if (graph.neededBase.has(req.name)) {
        rec[req.name] = replayNode(entry!.measures.get(req.name)!.node, rCols, modelFrames);
      }
    }
    for (const baseName of graph.neededBase) {
      if (!(baseName in rec)) {
        rec[baseName] = replayNode(entry!.measures.get(baseName)!.node, rCols, modelFrames);
      }
    }
    if (cntName !== undefined) rec[cntName] = count();
    return rec;
  };

  const filteredFanoutTargets = new Map<string, Fr>();
  const getTargetFrame = (target: ModelTableEntry): Fr => {
    const k = tableKey(target.database, target.table);
    let f = filteredFanoutTargets.get(k);
    if (!f) {
      f = applyTargetRequiredFilters(
        internals,
        target,
        policy,
        spec.recordedAt,
        new Set(entry ? [tableKey(entry.database, entry.table)] : []),
      );
      filteredFanoutTargets.set(k, f);
    }
    return f;
  };

  const runAgg = (
    src: Fr,
    wholeFrame: boolean,
    overrideBucket?: (work: Fr) => Ex,
    requireNonEmpty = false,
  ): { readonly frame: Fr; readonly outputKeys: string[] } => {
    let work = src;
    if (!wholeFrame && overrideBucket && timeCol && work.col(timeCol).rt.nullable) {
      work = work.filter(work.col(timeCol).notNull());
    }
    if (usedFanoutRels.size > 0) {
      for (const rn of usedFanoutRels) {
        const { rel, target } = fanoutRels.get(rn)!;
        if (rel.how === "inner") {
          const lToRMap: Record<string, string> = Object.create(null);
          for (const [lk, rk] of rel.on) lToRMap[lk] = rk;
          work = work.semiJoin(getTargetFrame(target), { on: lToRMap });
        }
      }
    }
    const rCols = ctx.replayCols(work);
    const { byExprs, hasComputedBy } = wholeFrame ? { byExprs: Object.create(null) as Record<string, Ex>, hasComputedBy: false } : resolveByExprs(work, rCols);

    let cntName: string | undefined;
    if (wholeFrame && requireNonEmpty) {
      cntName = "__chdf_cnt";
      while (cntName in work.c || requestedMeasureNames.includes(cntName)) cntName += "_";
    }
    const baseRecord = resolveBaseRecord(work, rCols, cntName);

    const runBaseAgg = (
      aggSrc: Fr,
      rec: Record<string, Ex>,
      srcByExprs: Record<string, Ex>,
      srcHasComputedBy: boolean,
    ): { readonly frame: Fr; readonly outputKeys: string[] } => {
      if (wholeFrame) {
        let out = aggSrc.agg(rec);
        if (cntName !== undefined) out = out.filter(out.col(cntName).gt(0));
        return { frame: out, outputKeys: [] };
      }
      if (spec.every !== undefined) {
        if (!timeCol) {
          const why = roleDropNote(aggSrc.roles().dropped, ["eventTime"]);
          fail("E-ROLE", `summarize() with every requires a time column, but no { on } option was passed and the frame has no eventTime role${why ? ` (${why})` : ""}.`, {
            suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
          });
        }
        let out: Fr;
        if (overrideBucket) {
          const groupRecord: Record<string, Ex> = Object.create(null);
          groupRecord[timeCol] = overrideBucket(aggSrc);
          for (const name of byNames) groupRecord[name] = srcByExprs[name]!;
          out = aggSrc.groupBy(groupRecord).agg(rec);
        } else {
          let resWork = aggSrc;
          if (srcHasComputedBy) {
            const assigned: Record<string, Ex> = Object.create(null);
            for (const name of byNames) if (!(name in resWork.c) || srcByExprs[name] !== resWork.c[name]) assigned[name] = srcByExprs[name]!;
            if (Object.keys(assigned).length) resWork = resWork.assign(assigned);
          }
          const resampleOpts: { on: string; by?: readonly string[]; tz?: string } = { on: timeCol };
          if (byNames.length) resampleOpts.by = byNames;
          if (spec.tz !== undefined) resampleOpts.tz = spec.tz;
          out = resWork.resample(spec.every, resampleOpts).agg(rec);
        }
        return { frame: out, outputKeys: [timeCol, ...byNames] };
      }
      if (byNames.length) {
        return {
          frame: (srcHasComputedBy ? aggSrc.groupBy(srcByExprs) : aggSrc.groupBy(byNames)).agg(rec),
          outputKeys: byNames,
        };
      }
      return { frame: aggSrc.agg(rec), outputKeys: [] };
    };

    let aggOut: Fr;
    let outputKeys: string[];
    if (usedFanoutRels.size === 0) {
      const res = runBaseAgg(work, baseRecord, byExprs, hasComputedBy);
      aggOut = res.frame;
      outputKeys = res.outputKeys;
    } else {
      if (!wholeFrame && spec.every !== undefined && !timeCol) {
        const why = roleDropNote(work.roles().dropped, ["eventTime"]);
        fail("E-ROLE", `summarize() with every requires a time column, but no { on } option was passed and the frame has no eventTime role${why ? ` (${why})` : ""}.`, {
          suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
        });
      }
      outputKeys = wholeFrame ? [] : spec.every !== undefined ? [timeCol!, ...byNames] : byNames;
      const hasBaseMeasures = Object.keys(baseRecord).length > 0;
      const makeMarkerName = (): string => {
        let m = "__chdf_base_present";
        while (m in baseRecord || outputKeys.includes(m) || requestedMeasureNames.includes(m)) m += "_";
        return m;
      };

      if (wholeFrame || outputKeys.length === 0) {
        // Path 0: Ungrouped or `totals: true` — scope each child branch via semiJoin(work, rel.on), aggregate, then crossJoin.
        let joined: Fr | undefined = hasBaseMeasures ? runBaseAgg(work, baseRecord, byExprs, hasComputedBy).frame : undefined;
        for (const rn of usedFanoutRels) {
          const { rel, target } = fanoutRels.get(rn)!;
          const mList = factMeasures.get(rn)!;
          const rToL: Record<string, string> = Object.create(null);
          for (const [lk, rk] of rel.on) rToL[rk] = lk;
          const factRec: Record<string, Ex> = Object.create(null);
          for (const fm of mList) factRec[fm.name] = fm.ex;
          const factAgg = getTargetFrame(target).semiJoin(work, { on: rToL }).agg(factRec);
          joined = joined ? joined.crossJoin(factAgg) : factAgg;
        }
        aggOut = joined!;
      } else {
        const allPlainDirectBy =
          spec.every === undefined &&
          byItems.length > 0 &&
          byItems.every((item) => typeof item === "string" && !item.includes(".") && !entry?.dimensions.has(item));
        const isPath1a =
          allPlainDirectBy &&
          [...usedFanoutRels].every((rn) => {
            const leftKeySet = new Set(fanoutRels.get(rn)!.rel.on.map(([lk]) => lk));
            return byNames.every((k) => leftKeySet.has(k));
          });
        const allTargetsHaveOutputKeys =
          !isPath1a &&
          [...usedFanoutRels].every((rn) => {
            const tNames = new Set(fanoutRels.get(rn)!.target.frame.cols.map((c) => c.name));
            return outputKeys.every((k) => tNames.has(k));
          });

        if (isPath1a) {
          // Path 1a: Grouping solely by rel.on left-keys — semiJoin scopes child to filtered parent (safe for both 1:m and m:n).
          const baseRec = hasBaseMeasures ? baseRecord : { [makeMarkerName()]: count() };
          let joined = runBaseAgg(work, baseRec, byExprs, hasComputedBy).frame;
          for (const rn of usedFanoutRels) {
            const { rel, target } = fanoutRels.get(rn)!;
            const mList = factMeasures.get(rn)!;
            const rToL: Record<string, string> = Object.create(null);
            const lToR = new Map<string, string>();
            for (const [lk, rk] of rel.on) {
              rToL[rk] = lk;
              lToR.set(lk, rk);
            }
            const scoped = getTargetFrame(target).semiJoin(work, { on: rToL });
            const childGroupRec: Record<string, Ex> = Object.create(null);
            for (const k of outputKeys) childGroupRec[k] = scoped.col(lToR.get(k)!);
            const factRec: Record<string, Ex> = Object.create(null);
            for (const fm of mList) factRec[fm.name] = fm.ex;
            const factAgg = scoped.groupBy(childGroupRec).agg(factRec);
            const hasNullableKey = outputKeys.some((k) => joined.col(k).rt.nullable || factAgg.col(k).rt.nullable);
            joined = joined.join(factAgg, { on: outputKeys, how: rel.how, expect: "1:1", ...(hasNullableKey ? { nullsEqual: true } : {}) });
            if (rel.how === "left") joined = zeroFillS4(joined, mList);
          }
          aggOut = joined;
        } else if (allTargetsHaveOutputKeys) {
          // Path 1b: Conformed-dimension 1:m — bridge filtered unique parent keys + group keys onto child via rel.on (m:1),
          // so parent filters/timeRange/last/RLS and rel.on are strictly honored while supporting non-additive aggs (e.g. nunique).
          for (const rn of usedFanoutRels) {
            if (fanoutRels.get(rn)!.rel.cardinality === "m:n") {
              fail("E-ROLE", `m:n relation ${JSON.stringify(rn)} cannot be aggregated by parent grain [${outputKeys.join(", ")}] without grouping by its join keys: parent multiplicity would fan out child measures.`);
            }
          }
          const baseRec = hasBaseMeasures ? baseRecord : { [makeMarkerName()]: count() };
          let joined = runBaseAgg(work, baseRec, byExprs, hasComputedBy).frame;
          const bridgeWork =
            spec.every !== undefined && !overrideBucket && work.col(timeCol!).rt.nullable
              ? work.filter(work.col(timeCol!).notNull())
              : work;
          const bCols = ctx.replayCols(bridgeWork);
          const bByExprs = resolveByExprs(bridgeWork, bCols).byExprs;
          for (const rn of usedFanoutRels) {
            const { rel, target } = fanoutRels.get(rn)!;
            const targetFrame = getTargetFrame(target);
            const mList = factMeasures.get(rn)!;
            const rToL: Record<string, string> = Object.create(null);
            const bridgeSel: Record<string, Ex> = Object.create(null);
            for (const [lk, rk] of rel.on) {
              rToL[rk] = lk;
              bridgeSel[lk] = bridgeWork.col(lk);
            }
            const pbAliases: string[] = [];
            for (let i = 0; i < outputKeys.length; i++) {
              const k = outputKeys[i]!;
              let pbName = `__chdf_pb${i}`;
              while (pbName in bridgeSel || pbName in targetFrame.c) pbName += "_";
              pbAliases.push(pbName);
              if (spec.every !== undefined && i === 0) {
                bridgeSel[pbName] = overrideBucket
                  ? overrideBucket(bridgeWork)
                  : (bridgeWork.col(timeCol!) as unknown as { dt: { floor(ev: unknown, opts?: unknown): Ex } }).dt.floor(
                      spec.every,
                      spec.tz !== undefined ? { tz: spec.tz } : undefined,
                    );
              } else {
                bridgeSel[pbName] = bByExprs[k]!;
              }
            }
            const parentBridge = bridgeWork.select(bridgeSel);
            const probeJoin = targetFrame.join(parentBridge, { on: rToL, how: "inner", suffix: "__chdf_pb" });
            assertParentUnique(probeJoin, rn, rel);
            const joinedTarget = targetFrame.join(parentBridge, { on: rToL, how: "inner", expect: "m:1", suffix: "__chdf_pb" });
            const childGroupRec: Record<string, Ex> = Object.create(null);
            for (let i = 0; i < outputKeys.length; i++) childGroupRec[outputKeys[i]!] = joinedTarget.col(pbAliases[i]!);
            const factRec: Record<string, Ex> = Object.create(null);
            for (const fm of mList) factRec[fm.name] = fm.ex;
            const factAgg = joinedTarget.groupBy(childGroupRec).agg(factRec);
            const hasNullableKey = outputKeys.some((k) => joined.col(k).rt.nullable || factAgg.col(k).rt.nullable);
            joined = joined.join(factAgg, { on: outputKeys, how: rel.how, expect: "1:1", ...(hasNullableKey ? { nullsEqual: true } : {}) });
            if (rel.how === "left") joined = zeroFillS4(joined, mList);
          }
          aggOut = joined;
        } else {
          // Path 2: Key-aligned 1:m pre-aggregated subquery join (decomposable aggs only; 1:1 join onto unique parent keys).
          let baseWithFacts = work;
          const tempColsToUse: { readonly outName: string; readonly kind: "sum" | "sumOrNull" | "count" | "min" | "max" | "mean"; readonly colA: string; readonly colB?: string }[] = [];
          let seq = 0;
          const nextTmp = (target: ModelTableEntry): string => {
            let tmp = `__chdf_f${seq++}`;
            while (tmp in baseWithFacts.c || tmp in target.frame.c) tmp = `__chdf_f${seq++}`;
            return tmp;
          };

          for (const rn of usedFanoutRels) {
            const { rel, target } = fanoutRels.get(rn)!;
            if (rel.cardinality === "m:n") {
              fail("E-ROLE", `m:n relation ${JSON.stringify(rn)} cannot be pre-aggregated onto parent grain [${outputKeys.join(", ")}]: parent multiplicity would fan out child measures.`);
            }
            const targetFrame = getTargetFrame(target);
            const mList = factMeasures.get(rn)!;
            const rKeys = rel.on.map(([, rk]) => rk);
            const childAggRec: Record<string, Ex> = Object.create(null);
            for (const fm of mList) {
              const node = fm.ex.node;
              if (node.kind !== "agg" || node.distinct || node.where) {
                fail("E-ROLE", `Measure ${JSON.stringify(fm.name)} over 1:m relation ${JSON.stringify(rn)} cannot be decomposed across parent group keys [${outputKeys.join(", ")}].`, {
                  suggestion: "Group by conformed dimensions present on both tables, or use additive sum()/count()/min()/max()/mean() measures.",
                });
              }
              if (node.kernel === "sum") {
                if (node.options.minCount === undefined) {
                  const tmp = nextTmp(target);
                  childAggRec[tmp] = fm.ex;
                  tempColsToUse.push({ outName: fm.name, kind: "sum", colA: tmp });
                } else if (node.options.minCount === 1) {
                  const tmp = nextTmp(target);
                  childAggRec[tmp] = fm.ex;
                  tempColsToUse.push({ outName: fm.name, kind: "sumOrNull", colA: tmp });
                } else {
                  fail("E-ROLE", `Measure ${JSON.stringify(fm.name)} with minCount ${node.options.minCount} over 1:m relation ${JSON.stringify(rn)} cannot be decomposed across parent group keys [${outputKeys.join(", ")}].`);
                }
              } else if (node.kernel === "min" || node.kernel === "max" || node.kernel === "count") {
                const tmp = nextTmp(target);
                childAggRec[tmp] = fm.ex;
                tempColsToUse.push({ outName: fm.name, kind: node.kernel, colA: tmp });
              } else if (node.kernel === "mean") {
                const argEx = replayNode(node.args[0]!, targetFrame.c, modelFrames);
                const tmpS = nextTmp(target);
                const tmpC = nextTmp(target);
                childAggRec[tmpS] = argEx.sum();
                childAggRec[tmpC] = argEx.count();
                tempColsToUse.push({ outName: fm.name, kind: "mean", colA: tmpS, colB: tmpC });
              } else {
                fail("E-ROLE", `Non-decomposable aggregate ${node.kernel}() over 1:m relation ${JSON.stringify(rn)} cannot be safely pre-aggregated onto parent group keys [${outputKeys.join(", ")}].`, {
                  suggestion: "Group by conformed dimensions present on both tables, or use sum()/count()/min()/max()/mean().",
                });
              }
            }
            const childAgg = targetFrame.groupBy(rKeys).agg(childAggRec);
            const onMap: Record<string, string> = Object.create(null);
            for (const [lk, rk] of rel.on) onMap[lk] = rk;
            const probeJoin = baseWithFacts.join(childAgg, { on: onMap, how: rel.how, expect: "1:m", suffix: `__chdf_r${seq}` });
            assertParentUnique(probeJoin, rn, rel);
            baseWithFacts = baseWithFacts.join(childAgg, { on: onMap, how: rel.how, expect: "1:1", suffix: `__chdf_r${seq}` });
          }

          const bwfCols = ctx.replayCols(baseWithFacts);
          const bwfBy = resolveByExprs(baseWithFacts, bwfCols);
          const outerAggRec = resolveBaseRecord(baseWithFacts, bwfCols, cntName);
          for (const tc of tempColsToUse) {
            if (tc.kind === "sum") {
              outerAggRec[tc.outName] = baseWithFacts.col(tc.colA).sum();
            } else if (tc.kind === "sumOrNull") {
              outerAggRec[tc.outName] = baseWithFacts.col(tc.colA).sum({ minCount: 1 });
            } else if (tc.kind === "count") {
              const cSum = baseWithFacts.col(tc.colA).sum();
              outerAggRec[tc.outName] = cSum.rt.nullable ? cSum.fillNull(0) : cSum;
            } else if (tc.kind === "min") {
              outerAggRec[tc.outName] = baseWithFacts.col(tc.colA).min();
            } else if (tc.kind === "max") {
              outerAggRec[tc.outName] = baseWithFacts.col(tc.colA).max();
            } else {
              outerAggRec[tc.outName] = baseWithFacts.col(tc.colA).sum().cast(t.Float64).div(baseWithFacts.col(tc.colB!).sum().nullIf(0).cast(t.Float64));
            }
          }
          aggOut = runBaseAgg(baseWithFacts, outerAggRec, bwfBy.byExprs, bwfBy.hasComputedBy).frame;
        }
      }
    }

    // Evaluate derived measures in topological order post-aggregation and enforce exact output column order.
    if (graph.derivedOrder.length || cntName !== undefined || usedFanoutRels.size > 0) {
      for (const dm of graph.derivedOrder) {
        aggOut = aggOut.assign({ [dm.name]: replayNode(dm.node, aggOut.c, modelFrames) });
      }
      const desired = [...outputKeys, ...requestedMeasureNames];
      const currentNames = aggOut.cols.map((c) => c.name);
      if (currentNames.length !== desired.length || currentNames.some((n, i) => n !== desired[i])) {
        aggOut = aggOut.select(...desired);
      }
    }
    return { frame: aggOut, outputKeys };
  };

  // 5. Run primary aggregation + derived measures.
  const aggRes = runAgg(preAgg, false);
  current = aggRes.frame;
  const outputKeys = aggRes.outputKeys;

  // 6. Propagate explicit model measure roles & derived measure roles onto output frame (zero overhead when none declared).
  if (entry && (explicitRoledMeasures.length > 0 || graph.derivedOrder.length > 0)) {
    const outColSet = new Set(current.cols.map((c) => c.name));
    const propagated: (readonly [string, Measure])[] = [];
    for (const req of requestedOrder) {
      if (req.kind !== "named") continue;
      const def = lookupMeasureDef(req.name);
      if (!def) continue;
      if (def.role) {
        if (def.role.kind === "none") {
          propagated.push(Object.freeze([req.name, def.role] as const));
        } else {
          const adapted = adaptRoleForOutput(def.role, outColSet);
          if (adapted) propagated.push(Object.freeze([req.name, adapted] as const));
        }
      } else if (def.kind === "derived") {
        propagated.push(Object.freeze([req.name, inferDerivedRole(def.node, outColSet)] as const));
      }
    }
    if (propagated.length) {
      current = current.withRoles({ measures: Object.freeze(propagated) });
    }
  }

  // 7. Period-over-period comparison (`compare`).
  const DAY_NS = 86_400_000_000_000n;
  const attachCompareDeltas = (fr: Fr, suffix: string): Fr => {
    const deltas: Record<string, Ex> = Object.create(null);
    for (const m of requestedMeasureNames) {
      const currCol = fr.col(m);
      const prevCol = fr.col(`${m}${suffix}`);
      if (isNumeric(currCol.rt) && isNumeric(prevCol.rt)) {
        const delta = currCol.sub(prevCol);
        const zeroLit = prevCol.rt.kind === "decimal" ? "0" : 0;
        const safePrev = when([[prevCol.ne(zeroLit), prevCol]]);
        deltas[`${m}_delta`] = delta;
        deltas[`${m}_pct`] =
          delta.rt.kind === "decimal" || safePrev.rt.kind === "decimal"
            ? delta.cast(t.Float64).div(safePrev.cast(t.Float64))
            : delta.div(safePrev);
      }
    }
    return Object.keys(deltas).length ? fr.assign(deltas) : fr;
  };
  let compareInfo: { readonly suffix: string; readonly priorSrc: Fr; readonly bucketCol: string; readonly shiftBucket: (s: Fr) => Ex } | undefined;
  if (spec.compare !== undefined) {
    if (spec.every === undefined) {
      fail("E-TYPE", "summarize() compare requires every (a time bucket).");
    }
    const cmpObj = given(spec.compare as CompareSpec, "compare", "shift", "suffix");
    if (cmpObj.shift === undefined) fail("E-TYPE", "compare requires shift.");
    const shiftDur = duration(cmpObj.shift); // validate shift duration eagerly
    const suffix = cmpObj.suffix ?? "_prev";
    if (typeof suffix !== "string" || !suffix) fail("E-TYPE", "compare.suffix must be a non-empty string.");
    const existingCols = new Set(current.cols.map((c) => c.name));
    const addedCols = new Set<string>();
    for (const m of requestedMeasureNames) {
      const prevName = `${m}${suffix}`;
      ident(prevName);
      if (existingCols.has(prevName) || addedCols.has(prevName)) {
        fail("E-DUPCOL", `compare prior-period column ${JSON.stringify(prevName)} collides with an existing output column.`, {
          suggestion: "Pass a different compare.suffix or rename the colliding measure or group key.",
        });
      }
      addedCols.add(prevName);
      if (isNumeric(current.col(m).rt)) {
        for (const derivedName of [`${m}_delta`, `${m}_pct`]) {
          if (existingCols.has(derivedName) || addedCols.has(derivedName)) {
            fail(
              "E-DUPCOL",
              `compare column ${JSON.stringify(derivedName)} collides with ${derivedName === prevName ? `prior-period column ${JSON.stringify(prevName)}` : "an existing output column"}.`,
              { suggestion: 'Pass a different compare.suffix (not "_delta" or "_pct") or rename the colliding column.' },
            );
          }
          addedCols.add(derivedName);
        }
      }
    }
    const bucketCol = outputKeys[0]!;
    const shiftTimeCol = (col: Ex): Ex => {
      if (col.rt.kind === "time" && shiftDur.kind === "calendar" && spec.tz !== undefined && zoneOf(col.rt) !== spec.tz) {
        const zoned = col.rt.text.startsWith("DateTime64")
          ? t.DateTime64(col.rt.precision ?? 0, spec.tz)
          : t.DateTime(spec.tz);
        return col.cast(zoned).plus(cmpObj.shift);
      }
      return col.plus(cmpObj.shift);
    };
    const shiftBucket = (s: Fr): Ex => {
      const floored = (s.col(bucketCol) as unknown as { dt: { floor(ev: unknown, opts?: unknown): Ex } }).dt.floor(
        spec.every,
        spec.tz !== undefined ? { tz: spec.tz } : undefined,
      );
      return shiftTimeCol(floored);
    };
    let priorSrc = beforeTimeWindow;
    if (spec.last !== undefined) {
      const rawCol = priorSrc.col(bucketCol);
      if (rawCol.rt.kind === "date") {
        const zone = spec.tz ?? "UTC";
        const fromBack = (ago(spec.last).node as Extract<Node, { kind: "relativeTime" }>).back;
        const nowBack = (NOW.node as Extract<Node, { kind: "relativeTime" }>).back;
        if (shiftDur.kind === "fixed" && BigInt(shiftDur.ns) % DAY_NS !== 0n) {
          const moved = (rawCol as unknown as { dt: { floor(ev: unknown, opts?: unknown): Ex } }).dt.floor("1d", { tz: zone }).plus(cmpObj.shift);
          priorSrc = priorSrc.filter(moved.inRange(ago(spec.last), NOW));
        } else {
          const moved = rawCol.plus(cmpObj.shift);
          priorSrc = priorSrc.filter(moved.inRange(relativeDate(fromBack, zone), relativeDate(nowBack, zone)));
        }
      } else {
        const moved = shiftTimeCol(rawCol);
        priorSrc = priorSrc.filter(moved.inRange(ago(spec.last), NOW));
      }
    }
    if (validatedTimeRange !== undefined) {
      const moved = shiftTimeCol(priorSrc.col(bucketCol));
      priorSrc = priorSrc.filter(moved.between(validatedTimeRange.from, validatedTimeRange.to));
    }
    let priorShifted: Fr;
    if (shiftDur.kind === "calendar") {
      // Calendar shifts (e.g. addMonths) are non-injective at month-end (Jan 29/30/31 -> Feb 28):
      // group prior rows by the shifted bucket so keys are strictly unique (no 3x leftJoin fan-out)
      // and derived ratios are computed over the exact combined prior rows.
      const priorAgg = runAgg(priorSrc, false, shiftBucket).frame;
      const priorSel: Record<string, Ex> = Object.create(null);
      priorSel[bucketCol] = priorAgg.col(bucketCol);
      for (const k of byNames) priorSel[k] = priorAgg.col(k);
      for (const m of requestedMeasureNames) priorSel[`${m}${suffix}`] = priorAgg.col(m);
      priorShifted = priorAgg.select(priorSel);
    } else {
      const priorAgg = spec.last !== undefined || validatedTimeRange !== undefined ? runAgg(priorSrc, false).frame : current;
      const priorSel: Record<string, Ex> = Object.create(null);
      priorSel[bucketCol] = shiftTimeCol(priorAgg.col(bucketCol));
      for (const k of byNames) priorSel[k] = priorAgg.col(k);
      for (const m of requestedMeasureNames) priorSel[`${m}${suffix}`] = priorAgg.col(m);
      priorShifted = priorAgg.select(priorSel);
    }
    const joinKeys = [bucketCol, ...byNames];
    const hasNullableKey = joinKeys.some((k) => current.col(k).rt.nullable || priorShifted.col(k).rt.nullable);
    current = current.leftJoin(priorShifted, { on: joinKeys, expect: "1:1", ...(hasNullableKey ? { nullsEqual: true } : {}) });
    current = attachCompareDeltas(current, suffix);
    compareInfo = { suffix, priorSrc, bucketCol, shiftBucket };
  }

  // 8. Post-aggregation `having` filter.
  if (spec.having !== undefined) {
    const items = Array.isArray(spec.having) ? spec.having : [spec.having];
    const hasHavingCol = (k: string): boolean => k in current.c;
    const preds: unknown[] = [];
    for (const item of items) {
      if (isWhereExprObj(item, hasHavingCol)) {
        preds.push(buildWhereExpr(item, (col) => current.col(col)));
      } else {
        if (isPlainRecord(item)) {
          for (const [k, v] of Object.entries(item)) {
            if (v === null) {
              current.col(k); // ensure unknown column still fails with E-NAME first
              fail("E-TYPE", `NULL is tested with isNull(), never compared (having: { ${JSON.stringify(k)}: null } violates S3).`, {
                suggestion: `Use a structured WhereExpr { col: ${JSON.stringify(k)}, op: "isNull" } or a callback predicate (r) => r${formatRowProp(k)}.isNull().`,
              });
            }
          }
        }
        preds.push(item);
      }
    }
    if (preds.length) current = current.filter(...preds);
  }

  // 9. Cursor pagination & Sort.
  if (spec.cursor !== undefined && spec.offset !== undefined) {
    fail("E-TYPE", "summarize() cannot combine cursor pagination with offset.");
  }
  const orderItems: unknown[] =
    spec.orderBy !== undefined
      ? Array.isArray(spec.orderBy)
        ? spec.orderBy
        : [spec.orderBy]
      : [];
  let normalizedSortKeys: readonly SortKey[] = [];
  if (spec.cursor !== undefined) {
    if (!orderItems.length) fail("E-TYPE", "summarize() cursor pagination requires a non-empty orderBy.");
    const sortProbe = current.sortBy(...orderItems);
    normalizedSortKeys = (sortProbe.node as Extract<PlanNode, { kind: "sort" }>).keys;
    const cursorPred = buildAfterPredicate(normalizedSortKeys, (name) => current.col(name), spec.cursor);
    current = current.filter(cursorPred).sortBy(...orderItems);
  } else if (orderItems.length) {
    current = current.sortBy(...orderItems);
    normalizedSortKeys = (current.node as Extract<PlanNode, { kind: "sort" }>).keys;
  } else if (outputKeys.length) {
    current = current.sortBy(...outputKeys);
    normalizedSortKeys = (current.node as Extract<PlanNode, { kind: "sort" }>).keys;
  }

  // 10. Limit / offset.
  if (spec.limit !== undefined) {
    current = current.limit(spec.limit, spec.offset !== undefined ? { offset: spec.offset } : undefined);
  } else if (spec.offset !== undefined) {
    fail("E-TYPE", "summarize() offset requires limit.");
  }

  // 11. Ratio-safe grand totals via pure `union()` (`totals: true`).
  if (spec.totals !== undefined && typeof spec.totals !== "boolean") {
    fail("E-TYPE", "summarize() totals must be a boolean.");
  }
  if (spec.totals === true && outputKeys.length > 0) {
    let grandRaw = runAgg(preAgg, true).frame;
    if (compareInfo) {
      const { suffix, priorSrc, bucketCol, shiftBucket } = compareInfo;
      let priorTotalSrc = priorSrc;
      if (spec.last === undefined && validatedTimeRange === undefined) {
        let tmpKey = "__chdf_tb";
        while (tmpKey in priorTotalSrc.c) tmpKey += "_";
        const currBuckets = aggRes.frame.select({ [tmpKey]: aggRes.frame.col(bucketCol) }).distinct();
        priorTotalSrc = priorTotalSrc.assign({ [tmpKey]: shiftBucket(priorTotalSrc) }).semiJoin(currBuckets, { on: [tmpKey] }).drop(tmpKey);
      }
      const grandPrior = runAgg(priorTotalSrc, true, undefined, true).frame;
      let joinKey = "__chdf_gk";
      while (joinKey in grandRaw.c || joinKey in grandPrior.c || requestedMeasureNames.some((m) => `${m}${suffix}` === joinKey)) joinKey += "_";
      const gCurr = grandRaw.assign({ [joinKey]: literal(1, t.UInt8) });
      const gPriorSel: Record<string, Ex> = Object.create(null);
      gPriorSel[joinKey] = literal(1, t.UInt8);
      for (const m of requestedMeasureNames) gPriorSel[`${m}${suffix}`] = grandPrior.col(m);
      grandRaw = attachCompareDeltas(gCurr.leftJoin(grandPrior.select(gPriorSel), { on: [joinKey], expect: "1:1" }).drop(joinKey), suffix);
    }
    const finalColNames = current.cols.map((c) => c.name);
    const finalColSet = new Set(finalColNames);
    const keySet = new Set(outputKeys);
    const detailSel: Record<string, Ex> = Object.create(null);
    const totalSel: Record<string, Ex> = Object.create(null);
    for (const col of current.cols) {
      const name = col.name;
      if (keySet.has(name)) {
        const dCol = current.col(name);
        if (!SCALAR_LIT.test(dCol.rt.kind) || !dCol.rt.text) {
          fail("E-TYPE", `summarize({ totals: true }) cannot null-fill non-scalar group key ${JSON.stringify(name)} of type ${dCol.rt.text || dCol.rt.kind} (S8).`, {
            suggestion: "Group by scalar columns when using totals: true (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).",
          });
        }
        detailSel[name] = dCol.rt.nullable ? dCol : dCol.cast(asTypeSpec(`Nullable(${dCol.rt.text})`));
        totalSel[name] = literal(null, asTypeSpec(dCol.rt.text));
      } else if (name in grandRaw.c) {
        const dCol = current.col(name);
        const tCol = grandRaw.col(name);
        if (dCol.rt.nullable === tCol.rt.nullable) {
          detailSel[name] = dCol;
          totalSel[name] = tCol;
        } else if (dCol.rt.nullable) {
          detailSel[name] = dCol;
          totalSel[name] = tCol.cast(asTypeSpec(`Nullable(${tCol.rt.text})`));
        } else {
          detailSel[name] = dCol.cast(asTypeSpec(`Nullable(${dCol.rt.text})`));
          totalSel[name] = tCol;
        }
      } else {
        const dCol = current.col(name);
        if (!SCALAR_LIT.test(dCol.rt.kind) || !dCol.rt.text) {
          fail("E-TYPE", `summarize({ totals: true }) cannot null-fill non-scalar column ${JSON.stringify(name)} of type ${dCol.rt.text || dCol.rt.kind} (S8).`);
        }
        detailSel[name] = dCol.rt.nullable ? dCol : dCol.cast(asTypeSpec(`Nullable(${dCol.rt.text})`));
        totalSel[name] = literal(null, asTypeSpec(dCol.rt.text));
      }
    }
    let flagName = "__chdf_is_total";
    while (finalColSet.has(flagName)) flagName += "_";
    detailSel[flagName] = literal(0, t.UInt8);
    totalSel[flagName] = literal(1, t.UInt8);
    let combined = current.select(detailSel).union(grandRaw.select(totalSel));
    const outerSort = [
      flagName,
      ...normalizedSortKeys.map((k) => ({ by: replayNode(k.expr, combined.c, modelFrames), dir: k.dir, nulls: k.nulls, ...(k.collate === undefined ? {} : { collate: k.collate }) })),
    ];
    combined = combined.sortBy(...outerSort).select(...finalColNames);
    return combined;
  }

  return current;
}

// ---- role-driven rollup() (§8.1, #168 Part 3) ----------------------------------------------

function rollupImpl(
  frame: Fr,
  spec: RollupSpec<any> = {},
  internals?: ModelInternals,
  entry?: ModelTableEntry,
  preExpanded?: JoinedContext,
  policy?: RequestPolicy,
): Fr {
  given(spec, "rollup", "by", "every", "on", "tz", "where", "having", "last", "timeRange", "recordedAt", "columns", "orderBy", "limit", "offset", "cursor", "totals", "compare");

  const { roles } = frame.roles();
  const roleMap = new Map<string, Measure>(roles.measures ?? []);
  const byItems = spec.by === undefined ? [] : Array.isArray(spec.by) ? spec.by : [spec.by];
  const byOutputNames = new Set<string>();
  const bySourceCols = new Set<string>();
  for (const item of byItems) {
    if (typeof item === "string") {
      byOutputNames.add(item);
      const dim = entry?.dimensions.get(item);
      if (dim) {
        const src = directColOf(dim.node);
        if (src !== undefined) bySourceCols.add(src);
        if (item in frame.c) bySourceCols.add(item);
      } else {
        bySourceCols.add(item);
      }
    } else if (isPlainRecord(item)) {
      for (const [alias, rawVal] of Object.entries(item)) {
        byOutputNames.add(alias);
        try {
          const resolved = resolveDeferred(rawVal, frame.cols.length ? frame.c : undefined);
          if (isEx(resolved)) {
            const src = directColOf(resolved.node);
            if (src !== undefined) bySourceCols.add(src);
          }
        } catch {
          // ignore unresolvable deferred/relation expressions here; summarizeImpl validates them
        }
      }
    }
  }
  const timeCol = spec.on ?? roles.eventTime;

  const nonMeasureRoleCols = new Set<string>();
  if (roles.eventTime !== undefined) nonMeasureRoleCols.add(roles.eventTime);
  if (roles.tieBreakSeq !== undefined) nonMeasureRoleCols.add(roles.tieBreakSeq);
  if (roles.knownAt !== undefined) nonMeasureRoleCols.add(roles.knownAt.column);
  if (roles.recordedAt !== undefined) nonMeasureRoleCols.add(roles.recordedAt.column);
  if (roles.validInterval !== undefined) {
    if (Array.isArray(roles.validInterval)) {
      nonMeasureRoleCols.add(roles.validInterval[0]);
      nonMeasureRoleCols.add(roles.validInterval[1]);
    } else {
      nonMeasureRoleCols.add((roles.validInterval as { readonly column: string }).column);
    }
  }
  for (const k of roles.entityKeys ?? []) nonMeasureRoleCols.add(k);
  for (const [col, dim] of roles.dimensions ?? []) {
    if (dim.enabled !== false) nonMeasureRoleCols.add(col);
  }
  for (const [col, id] of roles.identifiers ?? []) {
    if (!("enabled" in id) || id.enabled !== false) nonMeasureRoleCols.add(col);
  }

  let targets: readonly (readonly [string, Measure])[];
  let omitted: string[] = [];
  if (spec.columns !== undefined) {
    if (!Array.isArray(spec.columns) || !spec.columns.length) fail("E-TYPE", "rollup() columns must be a non-empty list of column names.");
    const droppedRoles = frame.roles().dropped;
    targets = spec.columns.map((colName) => {
      frame.col(colName); // verifies column exists (E-NAME)
      const role = roleMap.get(colName);
      if (!role) {
        const why = roleDropNote(droppedRoles, ["measures"], colName);
        return fail("E-ROLE", `Column ${JSON.stringify(colName)} has no measure role and cannot be rolled up automatically${why ? ` (${why})` : ""} (spec §8.1).`, {
          suggestion: "Declare its measure role with withRoles({ measures }) or use summarize() with an explicit reduction.",
        });
      }
      return [colName, role] as const;
    });
  } else {
    targets = (roles.measures ?? []).filter(([colName]) => !bySourceCols.has(colName) && !byOutputNames.has(colName) && colName !== timeCol);
    if (!targets.length) {
      const nonKeyNoRole = frame.cols
        .map((c) => c.name)
        .filter((name) => !bySourceCols.has(name) && !byOutputNames.has(name) && name !== timeCol && !roleMap.has(name));
      const unroled = nonKeyNoRole.filter((name) => !nonMeasureRoleCols.has(name));
      const lacking = unroled.length ? unroled : nonKeyNoRole;
      const why = roleDropNote(frame.roles().dropped, ["measures"]);
      const msg = lacking.length
        ? `This frame has no measure roles to roll up; columns without a measure role: ${lacking.map((c) => JSON.stringify(c)).join(", ")}${why ? ` (${why})` : ""} (spec §8.1).`
        : `This frame has no measure roles to roll up${why ? ` (${why})` : ""} (spec §8.1).`;
      return fail("E-ROLE", msg, {
        suggestion: "Declare measure roles with withRoles({ measures }) or catalog annotations.",
      });
    }
    const consumedMeasureCols = new Set<string>();
    for (const [, role] of targets) {
      if (role.kind === "ratio") {
        if (role.numerator in frame.c) consumedMeasureCols.add(role.numerator);
        if (role.denominator in frame.c) consumedMeasureCols.add(role.denominator);
      }
    }
    omitted = frame.cols
      .filter(
        (c) =>
          (c.rt.kind === "int" || c.rt.kind === "float" || c.rt.kind === "decimal") &&
          !bySourceCols.has(c.name) &&
          !byOutputNames.has(c.name) &&
          c.name !== timeCol &&
          !roleMap.has(c.name) &&
          !nonMeasureRoleCols.has(c.name) &&
          !consumedMeasureCols.has(c.name),
      )
      .map((c) => c.name);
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
      const missingKey = role.entityKey.find((k) => !bySourceCols.has(k));
      if (missingKey === undefined) {
        measureRecord[colName] = frame.col(colName).last();
      } else {
        const et = roles.eventTime;
        const hasWhereCol = (k: string): boolean => k in frame.c || Boolean(entry?.dimensions.has(k));
        const isEtRef = (k: string): boolean => {
          if (k === et) return true;
          const dim = entry?.dimensions.get(k);
          return dim !== undefined && directColOf(dim.node) === et;
        };
        const whereExprPinsEt = (expr: unknown, depth = 0): boolean => {
          if (et === undefined || depth > MAX_DEPTH || !isPlainRecord(expr)) return false;
          if ("and" in expr) {
            return Array.isArray(expr["and"]) && expr["and"].some((c) => whereExprPinsEt(c, depth + 1));
          }
          if ("or" in expr || "not" in expr) return false;
          if (typeof expr["col"] !== "string" || !isEtRef(expr["col"])) return false;
          try {
            const pred = buildWhereExpr(expr, () => frame.col(et));
            return framePinned(frame.filter(pred)).has(et);
          } catch {
            return false;
          }
        };
        const wherePinsEt = (): boolean => {
          if (et === undefined || spec.where === undefined) return false;
          const items = Array.isArray(spec.where) ? spec.where : [spec.where];
          for (const item of items) {
            if (isWhereExprObj(item, hasWhereCol)) {
              if (whereExprPinsEt(item)) return true;
            } else if (isPlainRecord(item)) {
              for (const [k, v] of Object.entries(item)) {
                if (v === undefined || !isEtRef(k)) continue;
                try {
                  if (framePinned(frame.filter({ [et]: v })).has(et)) return true;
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
          (bySourceCols.has(et) || framePinned(frame).has(et) || wherePinsEt());
        if (singleInstant) {
          measureRecord[colName] = frame.col(colName).sum();
        } else {
          return fail(
            "E-ROLE",
            `Snapshot measure ${JSON.stringify(colName)} has entityKey [${role.entityKey.join(", ")}], which is not covered by rollup() keys [${[...byOutputNames].join(", ")}]: a snapshot cannot be collapsed across entities without eventTime in by or pinned to a single instant (spec §8.1).`,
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

  const out = summarizeImpl(
    frame,
    {
      ...(spec.by !== undefined ? { by: spec.by } : {}),
      measures: measureRecord as unknown as AggRecord,
      ...(spec.where !== undefined ? { where: spec.where } : {}),
      ...(spec.having !== undefined ? { having: spec.having } : {}),
      ...(spec.last !== undefined ? { last: spec.last } : {}),
      ...(spec.timeRange !== undefined ? { timeRange: spec.timeRange } : {}),
      ...(spec.every !== undefined ? { every: spec.every } : {}),
      ...(spec.on !== undefined ? { on: spec.on } : {}),
      ...(spec.tz !== undefined ? { tz: spec.tz } : {}),
      ...(spec.recordedAt !== undefined ? { recordedAt: spec.recordedAt } : {}),
      ...(spec.orderBy !== undefined ? { orderBy: spec.orderBy } : {}),
      ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
      ...(spec.offset !== undefined ? { offset: spec.offset } : {}),
      ...(spec.cursor !== undefined ? { cursor: spec.cursor } : {}),
      ...(spec.totals !== undefined ? { totals: spec.totals } : {}),
      ...(spec.compare !== undefined ? { compare: spec.compare } : {}),
    },
    internals,
    entry,
    targets,
    preExpanded,
    policy,
  );
  if (omitted.length > 0) registerRollupOmitted(out.node, Object.freeze(omitted));
  return out;
}

// ---- validated JSON request-as-data (L8, L11; #168 Part 5, #421, #538) ----------------------

const REQUEST_KEYS = /* @__PURE__ */ new Set(["from", "select", "by", "measures", "rollup", "where", "having", "last", "timeRange", "every", "on", "tz", "recordedAt", "orderBy", "limit", "offset", "cursor", "totals", "compare"]);
const ORDER_KEYS = /* @__PURE__ */ new Set(["by", "dir", "nulls"]);
const COMPARE_KEYS = /* @__PURE__ */ new Set(["shift", "suffix"]);

function checkStringList(val: unknown, what: string): readonly string[] {
  if (!Array.isArray(val) || !val.every((v) => typeof v === "string" && v.length > 0)) {
    return fail("E-IR", `${what} must be a list of non-empty strings.`);
  }
  return Object.freeze([...val]);
}

function checkNonNegInt(val: unknown, what: string): number {
  if (!Number.isSafeInteger(val) || (val as number) < 0) fail("E-IR", `${what} must be a non-negative integer.`);
  return val as number;
}

/** Validate a column or dotted relation path against model schema & policy, returning its RType. */
function validateColumnOrPath(
  internals: ModelInternals,
  entry: ModelTableEntry,
  col: string,
  policy: RequestPolicy | undefined,
  what: string,
  role: "group" | "filter" | "select" | "none",
  depth = 0,
): RType {
  if (depth > MAX_DEPTH) fail("E-IR", `${what} relation dimension expansion exceeds depth ${MAX_DEPTH} (L13).`);
  let rt: RType;
  let throughLeft = false;
  if (col.includes(".")) {
    const parts = col.split(".");
    if (parts.length < 2 || parts.some((p) => !p)) fail("E-NAME", `${what} has invalid path ${JSON.stringify(col)}.`);
    const hops = parts.slice(0, -1);
    if (policy?.maxHops !== undefined && hops.length > policy.maxHops) {
      fail("E-BUDGET", `Relation path ${JSON.stringify(col)} has ${hops.length} hops, exceeding policy maxHops ${policy.maxHops} (L11).`, {
        suggestion: "Use a shorter relation path or ask to raise policy.maxHops.",
      });
    }
    const leaf = parts[parts.length - 1]!;
    let cur = entry;
    const prefix: string[] = [];
    for (const hop of hops) {
      prefix.push(hop);
      const relPath = prefix.join(".");
      if (policy?.allowRelations && !policy.allowRelations.includes(relPath)) {
        fail("E-IR", `Relation ${JSON.stringify(relPath)} is not permitted by request policy (L11).`);
      }
      const rel = cur.relations.get(hop);
      if (!rel) fail("E-NAME", `Table ${tableKey(cur.database, cur.table)} has no declared relation ${JSON.stringify(hop)}.`);
      if (rel!.kind === "equi" && (rel!.cardinality === "1:m" || rel!.cardinality === "m:n")) {
        fail(
          "E-ROLE",
          `Relation ${JSON.stringify(hop)} on ${tableKey(cur.database, cur.table)} has cardinality ${rel!.cardinality} and cannot be expanded as a row-level dimension path ${JSON.stringify(col)} (fan-out guard).`,
          { suggestion: `Aggregate measures from ${hop} in measures (e.g. "${hop}.<measure>") instead of referencing ${JSON.stringify(col)} as a dimension.` },
        );
      }
      if (rel!.how === "left") throughLeft = true;
      const next = internals.byKey.get(tableKey(rel!.targetDb, rel!.targetTable));
      if (!next) fail("E-NAME", `Relation ${JSON.stringify(hop)} targets unknown table ${JSON.stringify(tableKey(rel!.targetDb, rel!.targetTable))}.`);
      cur = next!;
    }
    const dim = cur.dimensions.get(leaf);
    if (dim) {
      const nested = new Set<string>();
      collectDottedFromNode(dim.node, cur.frame.c, nested);
      const hopPrefix = hops.join(".");
      for (const p of nested) validateColumnOrPath(internals, entry, `${hopPrefix}.${p}`, policy, what, "none", depth + 1);
      rt = dim.rt;
    } else if (leaf in cur.frame.c) {
      rt = cur.frame.c[leaf]!.rt;
    } else {
      return fail("E-NAME", `Related table ${tableKey(cur.database, cur.table)} has no column or dimension ${JSON.stringify(leaf)}.`);
    }
    if (throughLeft && SCALAR_LIT.test(rt.kind)) rt = nullable(rt, true);
  } else {
    const dim = entry.dimensions.get(col);
    if (dim) {
      // Also enforce relation/hop policy for cross-relation derived dimensions.
      const nested = new Set<string>();
      collectDottedFromNode(dim.node, entry.frame.c, nested);
      for (const p of nested) validateColumnOrPath(internals, entry, p, policy, what, "none", depth + 1);
      rt = dim.rt;
    } else if (col in entry.frame.c) {
      rt = entry.frame.c[col]!.rt;
    } else {
      const avail = [...entry.frame.cols.map((c) => c.name), ...entry.dimensions.keys()];
      const near = nearest(col, avail);
      return fail("E-NAME", `Table ${tableKey(entry.database, entry.table)} has no column or dimension ${JSON.stringify(col)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
  }
  if (role !== "none") {
    if (policy?.allowDimensions && !policy.allowDimensions.includes(col)) {
      fail("E-IR", `Dimension ${JSON.stringify(col)} is not permitted by request policy (L11).`);
    }
    if (role === "group" && policy?.allowGroupDimensions && !policy.allowGroupDimensions.includes(col)) {
      fail("E-IR", `Dimension ${JSON.stringify(col)} is not permitted for grouping by request policy (L11).`);
    }
    if (role === "filter" && policy?.allowFilterDimensions && !policy.allowFilterDimensions.includes(col)) {
      fail("E-IR", `Dimension ${JSON.stringify(col)} is not permitted for filtering by request policy (L11).`);
    }
  }
  return rt;
}

function validateWhereExpr(
  raw: unknown,
  what: string,
  resolveColRt: (col: string, at: string) => RType,
  counter: { count: number },
  depth = 0,
  onError?: (path: string, err: unknown) => void,
  pathPrefix = "",
): WhereExpr {
  if (depth > MAX_DEPTH) fail("E-IR", `${what} is nested deeper than ${MAX_DEPTH} (L13).`);
  if (!isPlainRecord(raw)) fail("E-IR", `${what} must be a plain filter object.`);
  if ("and" in raw) {
    const o = closedKeys(raw, what, AND_KEYS, "E-IR");
    if (!Array.isArray(o["and"]) || !o["and"].length) fail("E-IR", `${what}.and must be a non-empty list.`);
    const children: WhereExpr[] = [];
    for (let i = 0; i < o["and"].length; i++) {
      const childPath = pathPrefix ? `${pathPrefix}.and[${i}]` : `and[${i}]`;
      if (onError) {
        try {
          children.push(validateWhereExpr(o["and"][i], `${what}.and[${i}]`, resolveColRt, counter, depth + 1, onError, childPath));
        } catch (err) {
          onError(childPath, err);
        }
      } else {
        children.push(validateWhereExpr(o["and"][i], `${what}.and[${i}]`, resolveColRt, counter, depth + 1));
      }
    }
    return Object.freeze({ and: Object.freeze(children) });
  }
  if ("or" in raw) {
    const o = closedKeys(raw, what, OR_KEYS, "E-IR");
    if (!Array.isArray(o["or"]) || !o["or"].length) fail("E-IR", `${what}.or must be a non-empty list.`);
    const children: WhereExpr[] = [];
    for (let i = 0; i < o["or"].length; i++) {
      const childPath = pathPrefix ? `${pathPrefix}.or[${i}]` : `or[${i}]`;
      if (onError) {
        try {
          children.push(validateWhereExpr(o["or"][i], `${what}.or[${i}]`, resolveColRt, counter, depth + 1, onError, childPath));
        } catch (err) {
          onError(childPath, err);
        }
      } else {
        children.push(validateWhereExpr(o["or"][i], `${what}.or[${i}]`, resolveColRt, counter, depth + 1));
      }
    }
    return Object.freeze({ or: Object.freeze(children) });
  }
  if ("not" in raw) {
    const o = closedKeys(raw, what, NOT_KEYS, "E-IR");
    const childPath = pathPrefix ? `${pathPrefix}.not` : "not";
    return Object.freeze({ not: validateWhereExpr(o["not"], `${what}.not`, resolveColRt, counter, depth + 1, onError, childPath) });
  }
  counter.count++;
  const clause = closedKeys(raw, what, WHERE_KEYS, "E-IR");
  if (typeof clause["col"] !== "string" || !clause["col"]) fail("E-IR", `${what}.col must be a non-empty string.`);
  if (typeof clause["op"] !== "string" || !WHERE_OPS.has(clause["op"] as WhereOp)) {
    fail("E-IR", `${what}.op ${JSON.stringify(clause["op"])} is not a supported filter operator (L8, L11).`);
  }
  const col = clause["col"] as string;
  const op = clause["op"] as WhereOp;
  const rt = resolveColRt(col, `${what}.col`);
  let normalized: WhereClause;
  if (op === "isNull" || op === "notNull") {
    if (clause["value"] !== undefined || clause["values"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) {
      fail("E-IR", `${what} operator ${JSON.stringify(op)} takes no value.`);
    }
    normalized = Object.freeze({ col, op });
  } else if (op === "in" || op === "notIn") {
    if (!Array.isArray(clause["values"])) fail("E-IR", `${what} operator ${JSON.stringify(op)} requires a values array.`);
    if (clause["value"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) fail("E-IR", `${what} operator ${JSON.stringify(op)} takes only values.`);
    normalized = Object.freeze({ col, op, values: Object.freeze([...clause["values"]]) });
  } else if (op === "between") {
    if (clause["low"] === undefined || clause["high"] === undefined) fail("E-IR", `${what} operator "between" requires low and high.`);
    if (clause["value"] !== undefined || clause["values"] !== undefined) fail("E-IR", `${what} operator "between" takes only low and high.`);
    normalized = Object.freeze({ col, op, low: clause["low"], high: clause["high"] });
  } else {
    if (clause["value"] === undefined) fail("E-IR", `${what} operator ${JSON.stringify(op)} requires value.`);
    if (clause["values"] !== undefined || clause["low"] !== undefined || clause["high"] !== undefined) fail("E-IR", `${what} operator ${JSON.stringify(op)} takes only value.`);
    normalized = Object.freeze({ col, op, value: clause["value"] });
  }
  // Upfront dtype check against the resolved column RType so invalid value types fail in validateRequest().
  buildWhereClause(new Ex(Object.freeze({ kind: "col", name: col }), "row", rt, false), normalized);
  return normalized;
}

/** True when every column or dotted path referenced by `raw` resolves on `target` (L11, ADR 0265). */
function whereExprRefsExistOnTable(
  raw: unknown,
  internals: ModelInternals,
  target: ModelTableEntry,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH || !isPlainRecord(raw)) return false;
  if ("and" in raw) {
    return Array.isArray(raw["and"]) && raw["and"].length > 0 && raw["and"].every((c) => whereExprRefsExistOnTable(c, internals, target, depth + 1));
  }
  if ("or" in raw) {
    return Array.isArray(raw["or"]) && raw["or"].length > 0 && raw["or"].every((c) => whereExprRefsExistOnTable(c, internals, target, depth + 1));
  }
  if ("not" in raw) {
    return whereExprRefsExistOnTable(raw["not"], internals, target, depth + 1);
  }
  const col = raw["col"];
  if (typeof col !== "string" || !col) return false;
  if (!col.includes(".")) return col in target.frame.c || target.dimensions.has(col);
  try {
    validateColumnOrPath(internals, target, col, undefined, "RequestPolicy.requiredFilters", "none");
    return true;
  } catch {
    return false;
  }
}

/** Resolve policy.requiredFilters (flat list or per-table map with optional `"*"` global key) for a target table and validate them (L11, ADR 0265). */
function resolveRequiredFilters(
  internals: ModelInternals,
  entry: ModelTableEntry,
  policy: RequestPolicy | undefined,
  isRoot = true,
): readonly WhereExpr[] {
  const rf = policy?.requiredFilters;
  if (rf === undefined) return [];
  const fullName = tableKey(entry.database, entry.table);
  let rawList: unknown[];
  if (Array.isArray(rf)) {
    rawList = isRoot ? rf : rf.filter((c) => whereExprRefsExistOnTable(c, internals, entry));
  } else {
    const map = Object.fromEntries(plainEntries(rf, "RequestPolicy.requiredFilters", "E-IR"));
    const combined: unknown[] = [];
    const appendKey = (key: string, isGlobal: boolean): void => {
      const val = map[key];
      if (val === undefined) return;
      if (!Array.isArray(val)) fail("E-IR", `RequestPolicy.requiredFilters for ${JSON.stringify(key)} must be a list.`);
      if (isGlobal && !isRoot) {
        for (const c of val) {
          if (whereExprRefsExistOnTable(c, internals, entry)) combined.push(c);
        }
      } else {
        combined.push(...val);
      }
    };
    appendKey("*", true);
    if (map[fullName] !== undefined) appendKey(fullName, false);
    else if (map[entry.table] !== undefined) appendKey(entry.table, false);
    if (combined.length === 0) return [];
    rawList = combined;
  }
  if (rawList.length === 0) return [];
  const counter = { count: 0 };
  return Object.freeze(
    rawList.map((c, i) =>
      validateWhereExpr(c, `RequestPolicy.requiredFilters[${i}]`, (col, at) => validateColumnOrPath(internals, entry, col, undefined, at, "none"), counter),
    ),
  );
}

/** Apply applicable `policy.requiredFilters` directly to a related target table before projection or pre-aggregation (L11, ADR 0265). */
function applyTargetRequiredFilters(
  internals: ModelInternals | undefined,
  target: ModelTableEntry,
  policy: RequestPolicy | undefined,
  recordedAtOverrides: unknown,
  visited: ReadonlySet<string>,
): Fr {
  if (!internals || !policy?.requiredFilters) return target.frame;
  const tKey = tableKey(target.database, target.table);
  if (visited.has(tKey)) return target.frame;
  const rfs = resolveRequiredFilters(internals, target, policy, false);
  if (rfs.length === 0) return target.frame;
  const nextVisited = new Set(visited);
  nextVisited.add(tKey);
  const dotted = new Set<string>();
  for (const rf of rfs) collectDottedFromWhereExpr(rf, target, dotted);
  const subCtx = expandRelations(internals, target, target.frame, [...dotted], recordedAtOverrides, policy, nextVisited);
  let filtered = subCtx.frame;
  const preds = rfs.map((expr) => buildWhereExpr(expr, (col) => subCtx.resolvePath(col, filtered)));
  filtered = filtered.filter(...preds);
  if (dotted.size > 0 && filtered.cols.length > target.frame.cols.length) {
    filtered = filtered.select(...target.frame.cols.map((c) => c.name));
  }
  return filtered;
}

/** Extract top-level AND time bounds on `timeCol` from `where` clauses (ignoring `or`/`not`). */
function extractWhereTimeSpan(where: readonly WhereExpr[] | undefined, timeCol: string): bigint | undefined {
  if (!where?.length) return undefined;
  let minNs: bigint | undefined;
  let maxNs: bigint | undefined;
  const scan = (expr: WhereExpr): void => {
    if ("and" in expr) {
      for (const c of expr.and) scan(c);
      return;
    }
    if ("or" in expr || "not" in expr) return;
    if (expr.col !== timeCol) return;
    if (expr.op === "eq") {
      const ns = parseInstantNs(expr.value);
      if (ns !== undefined) {
        minNs = minNs === undefined || ns > minNs ? ns : minNs;
        maxNs = maxNs === undefined || ns < maxNs ? ns : maxNs;
      }
    } else if (expr.op === "between") {
      const lo = parseInstantNs(expr.low);
      const hi = parseInstantNs(expr.high);
      if (lo !== undefined) minNs = minNs === undefined || lo > minNs ? lo : minNs;
      if (hi !== undefined) maxNs = maxNs === undefined || hi < maxNs ? hi : maxNs;
    } else if (expr.op === "gte" || expr.op === "gt") {
      const lo = parseInstantNs(expr.value);
      if (lo !== undefined) minNs = minNs === undefined || lo > minNs ? lo : minNs;
    } else if (expr.op === "lte" || expr.op === "lt") {
      const hi = parseInstantNs(expr.value);
      if (hi !== undefined) maxNs = maxNs === undefined || hi < maxNs ? hi : maxNs;
    }
  };
  for (const w of where) scan(w);
  if (minNs === undefined || maxNs === undefined) return undefined;
  return maxNs > minNs ? maxNs - minNs : 0n;
}

/**
 * Unified request validation engine backing `validateRequest()` (fail-fast) and `safeValidateRequest()` (collect all issues, decision 0192).
 * Normalizes `where` equality-map shorthand (`{ col: scalar | array | null }`) into canonical `WhereExpr[]`.
 */
function validateRequestCore(
  internals: ModelInternals,
  raw: unknown,
  policy: RequestPolicy | undefined,
  collectAll: boolean,
): SafeValidateResult {
  // Policy itself is server-side configuration — programmer mistakes always throw immediately.
  given(
    policy,
    "policy",
    "allowTables",
    "allowMeasures",
    "allowDimensions",
    "allowFilterDimensions",
    "allowGroupDimensions",
    "allowRelations",
    "requiredFilters",
    "requireTimeRange",
    "maxWindow",
    "maxLimit",
    "maxGroupBy",
    "maxHops",
    "maxWhereClauses",
  );
  if (policy?.maxGroupBy !== undefined) checkNonNegInt(policy.maxGroupBy, "RequestPolicy.maxGroupBy");
  if (policy?.maxHops !== undefined) checkNonNegInt(policy.maxHops, "RequestPolicy.maxHops");
  if (policy?.maxWhereClauses !== undefined) checkNonNegInt(policy.maxWhereClauses, "RequestPolicy.maxWhereClauses");
  if (policy?.maxLimit !== undefined) checkNonNegInt(policy.maxLimit, "RequestPolicy.maxLimit");
  const maxWindowNs = policy?.maxWindow !== undefined ? BigInt(fixedDuration(policy.maxWindow).ns) : undefined;

  const REQUEST_E_IR_FIX = "Check the AnalyticalRequest fields against model.describe() or model.toJsonSchema().";
  const issues: ValidationIssue[] = [];
  const recordErr = (path: string, err: unknown): void => {
    if (err instanceof ChdfError) {
      const detail = errorDetail(err);
      const replaceDefaultIr = !hasExplicitSuggestion(err) && err.code === "E-IR";
      const suggestion = replaceDefaultIr ? REQUEST_E_IR_FIX : err.suggestion;
      if (!collectAll) {
        if (replaceDefaultIr) fail(err.code, detail, { suggestion });
        throw err;
      }
      issues.push(
        Object.freeze({
          path,
          code: err.code,
          message: detail,
          ...(suggestion !== undefined ? { suggestion } : {}),
        }),
      );
      return;
    }
    throw err;
  };
  const check = <T>(path: string, fn: () => T): T | undefined => {
    try {
      return fn();
    } catch (err) {
      recordErr(path, err);
      return undefined;
    }
  };
  const failResult = (): SafeValidateResult => Object.freeze({ ok: false as const, errors: Object.freeze(issues) });

  // 1. Validate top-level request object & unknown keys (collecting every unknown key in safe mode).
  const rawEntries = check("", () => plainEntries(raw, "AnalyticalRequest", "E-IR"));
  if (rawEntries === undefined) return failResult();
  const obj: Record<string, unknown> = Object.create(null);
  for (const [k, v] of rawEntries) {
    if (!REQUEST_KEYS.has(k)) {
      const near = nearest(k, [...REQUEST_KEYS]);
      check(k, () =>
        fail("E-IR", `AnalyticalRequest does not recognise ${JSON.stringify(k)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {}),
      );
      continue;
    }
    if (v !== undefined) obj[k] = v;
  }

  // 2. Resolve `from` table & check allowTables policy.
  let entry: ModelTableEntry | undefined;
  let fullName = "";
  check("from", () => {
    if (typeof obj["from"] !== "string" || !obj["from"]) fail("E-IR", "AnalyticalRequest requires a non-empty string `from`.");
    entry = resolveTable(internals, obj["from"] as string);
    fullName = tableKey(entry.database, entry.table);
    if (policy?.allowTables && !policy.allowTables.includes(fullName) && !policy.allowTables.includes(entry.table)) {
      fail("E-IR", `Table ${JSON.stringify(fullName)} is not permitted by request policy (L11).`);
    }
  });

  // Validate server-side policy.requiredFilters eagerly when `entry` resolved.
  const requiredFilters = entry ? resolveRequiredFilters(internals, entry, policy) : [];

  // 3. Mode & top-level scalar field syntax checks (run even if `from` failed so safeValidateRequest surfaces all errors).
  const hasSelect = obj["select"] !== undefined;
  const hasMeasures = obj["measures"] !== undefined;
  const hasRollup = obj["rollup"] !== undefined && obj["rollup"] !== false;
  const modeCount = (hasSelect ? 1 : 0) + (hasMeasures ? 1 : 0) + (hasRollup ? 1 : 0);
  if (modeCount !== 1) {
    check("", () => fail("E-IR", "AnalyticalRequest must specify exactly one of `measures`, `rollup`, or `select`."));
  }
  if (hasSelect) {
    for (const forbidden of ["by", "every", "having", "totals", "compare"] as const) {
      if (obj[forbidden] !== undefined) {
        check(forbidden, () => fail("E-IR", `AnalyticalRequest.select (detail query) cannot be combined with ${JSON.stringify(forbidden)}.`));
      }
    }
  }

  for (const field of ["last", "every", "on", "tz"] as const) {
    if (obj[field] !== undefined && (typeof obj[field] !== "string" || !obj[field])) {
      check(field, () => fail("E-IR", `AnalyticalRequest.${field} must be a non-empty string.`));
    }
  }

  let recordedAt: string | Readonly<Record<string, string>> | undefined;
  if (obj["recordedAt"] !== undefined) {
    const rawRec = obj["recordedAt"];
    if (typeof rawRec === "string") {
      check("recordedAt", () => {
        if (!rawRec || parseInstantNs(rawRec) === undefined) {
          fail("E-IR", `AnalyticalRequest.recordedAt must be a valid ISO date or timestamp string, got ${JSON.stringify(rawRec)}.`);
        }
        recordedAt = rawRec;
      });
    } else if (isPlainRecord(rawRec)) {
      const recMap: Record<string, string> = {};
      const entries = Object.entries(rawRec);
      if (!entries.length) {
        check("recordedAt", () => fail("E-IR", "AnalyticalRequest.recordedAt map must not be empty."));
      } else {
        for (const [rk, rv] of entries) {
          check(`recordedAt.${rk}`, () => {
            if (!rk || typeof rv !== "string" || !rv || parseInstantNs(rv) === undefined) {
              fail("E-IR", `AnalyticalRequest.recordedAt[${JSON.stringify(rk)}] must be a valid ISO date or timestamp string.`);
            }
            if (entry) {
              const hops = rk.split(".");
              if (hops.some((h) => !h)) {
                fail("E-NAME", `AnalyticalRequest.recordedAt has invalid relation path ${JSON.stringify(rk)}.`);
              }
              if (policy?.maxHops !== undefined && hops.length > policy.maxHops) {
                fail("E-BUDGET", `Relation path ${JSON.stringify(rk)} in recordedAt has ${hops.length} hops, exceeding policy maxHops ${policy.maxHops} (L11).`, {
                  suggestion: "Use a shorter relation path in recordedAt or ask to raise policy.maxHops.",
                });
              }
              let cur = entry;
              const prefix: string[] = [];
              for (const hop of hops) {
                prefix.push(hop);
                const relPath = prefix.join(".");
                if (policy?.allowRelations && !policy.allowRelations.includes(relPath)) {
                  fail("E-IR", `Relation ${JSON.stringify(relPath)} in recordedAt is not permitted by request policy (L11).`);
                }
                const rel = cur.relations.get(hop);
                if (!rel) {
                  const near = nearest(hop, [...cur.relations.keys()]);
                  fail(
                    "E-NAME",
                    `Table ${tableKey(cur.database, cur.table)} has no declared relation ${JSON.stringify(hop)} in AnalyticalRequest.recordedAt.`,
                    near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {},
                  );
                }
                const next = internals.byKey.get(tableKey(rel!.targetDb, rel!.targetTable));
                if (!next) {
                  fail("E-NAME", `Relation ${JSON.stringify(hop)} targets unknown table ${JSON.stringify(tableKey(rel!.targetDb, rel!.targetTable))}.`);
                }
                cur = next!;
              }
            } else if (policy?.allowRelations && !policy.allowRelations.includes(rk)) {
              fail("E-IR", `Relation ${JSON.stringify(rk)} in recordedAt is not permitted by request policy (L11).`);
            }
            recMap[rk] = rv;
          });
        }
        if (Object.keys(recMap).length) recordedAt = Object.freeze(recMap);
      }
    } else {
      check("recordedAt", () => fail("E-IR", "AnalyticalRequest.recordedAt must be an ISO date/timestamp string or a relation-to-timestamp map."));
    }
  }

  const outputColRts = new Map<string, RType>();
  const groupColRts = new Map<string, RType>();
  let select: readonly string[] | undefined;
  let by: readonly string[] | undefined;
  let measures: readonly string[] | undefined;
  let rollup: boolean | readonly string[] | undefined;
  let where: readonly WhereExpr[] | undefined;
  let timeRange: TimeRange | undefined;
  let compare: { readonly shift: string; readonly suffix?: string } | undefined;
  let having: readonly WhereExpr[] | undefined;
  let orderBy: AnalyticalRequest["orderBy"];
  let cursor: string | Readonly<Record<string, any>> | undefined;
  let orderByHadError = false;
  const orderColNames: string[] = [];

  if (entry) {
    const tbl = entry;
    if (hasSelect) {
      const list = check("select", () => {
        const l = checkStringList(obj["select"], "AnalyticalRequest.select");
        if (!l.length) fail("E-IR", "AnalyticalRequest.select must not be empty.");
        return l;
      });
      if (list) {
        const seenSel = new Set<string>();
        for (let i = 0; i < list.length; i++) {
          const col = list[i]!;
          check(`select[${i}]`, () => {
            if (seenSel.has(col)) fail("E-IR", `AnalyticalRequest.select lists ${JSON.stringify(col)} twice.`);
            seenSel.add(col);
            const rt = validateColumnOrPath(internals, tbl, col, policy, "AnalyticalRequest.select", "select");
            outputColRts.set(col, rt);
          });
        }
        select = list;
      }
    }

    const bySourceCols = new Set<string>();
    const byOutputNames = new Set<string>();
    if (obj["by"] !== undefined) {
      const list = check("by", () => checkStringList(obj["by"], "AnalyticalRequest.by"));
      if (list) {
        for (let i = 0; i < list.length; i++) {
          const dim = list[i]!;
          check(`by[${i}]`, () => {
            if (byOutputNames.has(dim)) {
              fail("E-DUPCOL", `AnalyticalRequest.by lists ${JSON.stringify(dim)} twice.`);
            }
            const rt = validateColumnOrPath(internals, tbl, dim, policy, "AnalyticalRequest.by", "group");
            byOutputNames.add(dim);
            const dimDef = tbl.dimensions.get(dim);
            if (dimDef) {
              const src = directColOf(dimDef.node);
              if (src !== undefined) bySourceCols.add(src);
              if (dim in tbl.frame.c) bySourceCols.add(dim);
            } else {
              bySourceCols.add(dim);
            }
            groupColRts.set(dim, rt);
            outputColRts.set(dim, rt);
          });
        }
        by = list;
      }
    }
    const groupByCount = (by?.length ?? 0) + (obj["every"] !== undefined ? 1 : 0);
    if (policy?.maxGroupBy !== undefined && groupByCount > policy.maxGroupBy) {
      check("by", () =>
        fail("E-BUDGET", `Requested ${groupByCount} group-by dimensions exceeds policy maxGroupBy ${policy.maxGroupBy} (L11).`, {
          suggestion: "Group by fewer dimensions or ask to raise policy.maxGroupBy.",
        }),
      );
    }

    const eventTime = tbl.frame.roles().roles.eventTime;
    const onCol = typeof obj["on"] === "string" && obj["on"] ? (obj["on"] as string) : undefined;
    const timeCol = onCol ?? eventTime;
    const hasEvery = typeof obj["every"] === "string" && obj["every"].length > 0;
    const usesOnForFilter =
      obj["timeRange"] !== undefined || obj["last"] !== undefined || obj["compare"] !== undefined;
    let onRt: RType | undefined;
    if (onCol !== undefined) {
      check("on", () => {
        if (onCol.includes(".")) {
          fail("E-TYPE", `AnalyticalRequest.on must be a direct date or time column on ${fullName}, not a relation path ${JSON.stringify(onCol)}.`);
        }
        const dim = tbl.dimensions.get(onCol);
        if (dim && (!(onCol in tbl.frame.c) || directColOf(dim.node) !== onCol)) {
          fail("E-TYPE", `AnalyticalRequest.on must be a direct date or time column on ${fullName}, not a derived dimension ${JSON.stringify(onCol)}.`);
        }
        if (!(onCol in tbl.frame.c)) {
          const avail = tbl.frame.cols.map((c) => c.name);
          const near = nearest(onCol, avail);
          fail("E-NAME", `Table ${fullName} has no column ${JSON.stringify(onCol)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
        const resolvedOnRt = tbl.frame.c[onCol]!.rt;
        if (policy?.allowDimensions && !policy.allowDimensions.includes(onCol)) {
          fail("E-IR", `Dimension ${JSON.stringify(onCol)} is not permitted by request policy (L11).`);
        }
        if (obj["every"] !== undefined && policy?.allowGroupDimensions && !policy.allowGroupDimensions.includes(onCol)) {
          fail("E-IR", `Dimension ${JSON.stringify(onCol)} is not permitted for grouping by request policy (L11).`);
        }
        if (usesOnForFilter && policy?.allowFilterDimensions && !policy.allowFilterDimensions.includes(onCol)) {
          fail("E-IR", `Dimension ${JSON.stringify(onCol)} is not permitted for filtering by request policy (L11).`);
        }
        if (resolvedOnRt.kind !== "time" && resolvedOnRt.kind !== "date") {
          fail("E-TYPE", `AnalyticalRequest.on requires a date or time column, not ${resolvedOnRt.text || resolvedOnRt.kind}.`);
        }
        if ((policy?.requireTimeRange || maxWindowNs !== undefined) && eventTime !== undefined && onCol !== eventTime && !policy?.allowDimensions?.includes(onCol)) {
          fail("E-IR", `Time column ${JSON.stringify(onCol)} cannot override table eventTime ${JSON.stringify(eventTime)} under request policy unless explicitly listed in allowDimensions (L11).`);
        }
        onRt = resolvedOnRt;
      });
    }

    const selectedMeasureRts = new Map<string, RType>();
    const pendingCompanions: { readonly path: string; readonly colName: string; readonly role: Measure }[] = [];
    const pendingSnapshots: { readonly path: string; readonly colName: string; readonly role: Extract<Measure, { kind: "snapshot" }> }[] = [];
    const validMeasures: string[] = [];

    if (hasMeasures) {
      const list = check("measures", () => {
        const l = checkStringList(obj["measures"], "AnalyticalRequest.measures");
        if (!l.length) fail("E-IR", "AnalyticalRequest.measures must not be empty.");
        return l;
      });
      if (list) {
        const seenMeasures = new Set<string>();
        const localValidMeasures: string[] = [];
        for (let i = 0; i < list.length; i++) {
          const m = list[i]!;
          check(`measures[${i}]`, () => {
            if (seenMeasures.has(m)) {
              fail("E-DUPCOL", `AnalyticalRequest.measures lists ${JSON.stringify(m)} twice.`);
            }
            let def: StoredMeasure | undefined;
            if (m.includes(".")) {
              const dot = m.indexOf(".");
              const rn = m.slice(0, dot);
              const mn = m.slice(dot + 1);
              if (!rn || !mn || mn.includes(".")) {
                fail("E-NAME", `Table ${fullName} has no declared measure ${JSON.stringify(m)}.`);
              }
              if (policy?.maxHops !== undefined && policy.maxHops < 1) {
                fail("E-BUDGET", `Relation measure ${JSON.stringify(m)} requires 1 hop, exceeding policy maxHops ${policy.maxHops} (L11).`, {
                  suggestion: "Use a local measure or ask to raise policy.maxHops.",
                });
              }
              if (policy?.allowRelations && !policy.allowRelations.includes(rn)) {
                fail("E-IR", `Relation ${JSON.stringify(rn)} is not permitted by request policy (L11).`);
              }
              const rel = tbl.relations.get(rn);
              if (!rel || rel.kind !== "equi" || (rel.cardinality !== "1:m" && rel.cardinality !== "m:n")) {
                const near = nearest(m, [...tbl.measures.keys()]);
                fail("E-NAME", `Table ${fullName} has no declared measure ${JSON.stringify(m)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
              }
              const target = internals.byKey.get(tableKey(rel!.targetDb, rel!.targetTable));
              if (!target) {
                fail("E-NAME", `Relation ${JSON.stringify(rn)} targets unknown table ${JSON.stringify(tableKey(rel!.targetDb, rel!.targetTable))}.`);
              }
              const tDef = target!.measures.get(mn);
              if (!tDef || tDef.kind !== "base") {
                const near = nearest(mn, [...target!.measures.keys()]);
                fail("E-NAME", `Related table ${tableKey(target!.database, target!.table)} has no base measure ${JSON.stringify(mn)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
              }
              def = tDef!;
            } else {
              def = tbl.measures.get(m);
              if (!def) {
                const near = nearest(m, [...tbl.measures.keys()]);
                fail("E-NAME", `Table ${fullName} has no declared measure ${JSON.stringify(m)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
              }
            }
            if (policy?.allowMeasures && !policy.allowMeasures.includes(m)) {
              fail("E-IR", `Measure ${JSON.stringify(m)} is not permitted by request policy (L11).`);
            }
            if (groupColRts.has(m) || (hasEvery && timeCol !== undefined && m === timeCol)) {
              fail("E-DUPCOL", `AnalyticalRequest.measures column ${JSON.stringify(m)} collides with grouping column ${JSON.stringify(m)}.`);
            }
            seenMeasures.add(m);
            const outRt =
              m.includes(".") && SCALAR_LIT.test(def!.rt.kind) && !isZeroFilledS4(def!.node)
                ? nullable(def!.rt, true)
                : def!.rt;
            selectedMeasureRts.set(m, outRt);
            outputColRts.set(m, outRt);
            validMeasures.push(m);
            if (!m.includes(".")) localValidMeasures.push(m);
            if (def!.role) pendingCompanions.push({ path: `measures[${i}]`, colName: m, role: def!.role });
          });
        }
        if (localValidMeasures.length) {
          // Enforce allowRelations / maxHops on any relation paths referenced by requested measures (including derived dependencies),
          // and catch hidden base-measure name collisions with grouping columns before fromRequest().
          check("measures", () => {
            const graph = resolveMeasureGraph(tbl, localValidMeasures);
            const measureDotted = new Set<string>();
            for (const bn of graph.neededBase) {
              if (groupColRts.has(bn) || (hasEvery && timeCol !== undefined && bn === timeCol)) {
                fail("E-DUPCOL", `Measure dependency ${JSON.stringify(bn)} collides with grouping column ${JSON.stringify(bn)}.`);
              }
              collectDottedFromNode(tbl.measures.get(bn)!.node, tbl.frame.c, measureDotted);
            }
            for (const p of measureDotted) validateColumnOrPath(internals, tbl, p, policy, `AnalyticalRequest.measures`, "none");
          });
        }
        measures = list;
      }
    }

    if (hasRollup) {
      const rolesObj = tbl.frame.roles().roles;
      const roleMap = new Map<string, Measure>(rolesObj.measures ?? []);
      const rollupColRt = (colName: string, role?: Measure): RType => {
        const baseRt = tbl.frame.c[colName]!.rt;
        if (role?.kind === "additive" && (isNumeric(baseRt) || baseRt.kind === "bool")) return sumType(baseRt);
        return role && (role.kind === "ratio" || role.kind === "snapshot") ? nullable(baseRt, true) : baseRt;
      };
      const validateRollupRole = (colName: string, role: Measure, path: string): void => {
        if (role.kind === "nonAdditive") {
          fail(
            "E-ROLE",
            `Non-additive measure ${JSON.stringify(colName)} cannot be rolled up automatically${role.reason ? ` (${role.reason})` : ""} (spec §8.1).`,
            { suggestion: `Use summarize() with an explicit reduction such as min(), max(), first(), last(), or count(), or include ${JSON.stringify(colName)} in by.` },
          );
        }
        if (role.kind === "none") {
          const why = roleDropNote(tbl.frame.roles().dropped, ["measures"], colName);
          fail("E-ROLE", `Column ${JSON.stringify(colName)} has no measure role and cannot be rolled up automatically${why ? ` (${why})` : ""} (spec §8.1).`, {
            suggestion: "Declare its measure role with withRoles({ measures }) or use summarize() with an explicit reduction.",
          });
        }
        if (role.kind === "ratio" && !(role.denominator in tbl.frame.c)) {
          fail(
            "E-ROLE",
            `Ratio measure ${JSON.stringify(colName)} cannot be rolled up without its denominator ${JSON.stringify(role.denominator)} (spec §8.1).`,
            { suggestion: `Include ${JSON.stringify(role.denominator)} (and ${JSON.stringify(role.numerator)}) in the frame before calling rollup().` },
          );
        }
        if (role.kind === "additive") {
          const baseRt = tbl.frame.c[colName]!.rt;
          if (!isNumeric(baseRt) && baseRt.kind !== "bool" && baseRt.kind !== "any") {
            fail("E-TYPE", `Additive measure ${JSON.stringify(colName)} has non-numeric type ${baseRt.text || baseRt.kind} and cannot be summed.`);
          }
        }
        if (role.kind === "snapshot") {
          pendingSnapshots.push({ path, colName, role });
        }
        pendingCompanions.push({ path, colName, role });
      };

      if (obj["rollup"] === true) {
        rollup = true;
        const targets = (rolesObj.measures ?? []).filter(
          ([colName]) => !bySourceCols.has(colName) && !byOutputNames.has(colName) && colName !== timeCol,
        );
        if (!targets.length) {
          const why = roleDropNote(tbl.frame.roles().dropped, ["measures"]);
          check("rollup", () =>
            fail("E-ROLE", `This frame has no measure roles to roll up${why ? ` (${why})` : ""} (spec §8.1).`, {
              suggestion: "Declare measure roles with withRoles({ measures }) or catalog annotations.",
            }),
          );
        } else {
          for (const [colName, role] of targets) {
            check("rollup", () => {
              if (policy?.allowMeasures && !policy.allowMeasures.includes(colName)) {
                fail("E-IR", `Measure ${JSON.stringify(colName)} is not permitted by request policy (L11).`);
              }
              if (!(colName in tbl.frame.c)) {
                tbl.frame.col(colName); // throws E-NAME
              }
              validateRollupRole(colName, role, "rollup");
              const rt = rollupColRt(colName, role);
              selectedMeasureRts.set(colName, rt);
              outputColRts.set(colName, rt);
            });
          }
        }
      } else {
        const cols = check("rollup", () => {
          const c = checkStringList(obj["rollup"], "AnalyticalRequest.rollup");
          if (!c.length) fail("E-IR", "AnalyticalRequest.rollup column list must not be empty.");
          return c;
        });
        if (cols) {
          const seenRollup = new Set<string>();
          for (let i = 0; i < cols.length; i++) {
            const c = cols[i]!;
            check(`rollup[${i}]`, () => {
              if (seenRollup.has(c)) {
                fail("E-DUPCOL", `AnalyticalRequest.rollup lists ${JSON.stringify(c)} twice.`);
              }
              if (policy?.allowMeasures && !policy.allowMeasures.includes(c)) fail("E-IR", `Measure ${JSON.stringify(c)} is not permitted by request policy (L11).`);
              if (!(c in tbl.frame.c)) {
                tbl.frame.col(c); // throws E-NAME
              }
              if (groupColRts.has(c) || (hasEvery && timeCol !== undefined && c === timeCol)) {
                fail("E-DUPCOL", `AnalyticalRequest.rollup column ${JSON.stringify(c)} collides with grouping column ${JSON.stringify(c)}.`);
              }
              const role = roleMap.get(c);
              if (!role) {
                const why = roleDropNote(tbl.frame.roles().dropped, ["measures"], c);
                fail("E-ROLE", `Column ${JSON.stringify(c)} has no measure role and cannot be rolled up automatically${why ? ` (${why})` : ""} (spec §8.1).`, {
                  suggestion: "Declare its measure role with withRoles({ measures }) or use summarize() with an explicit reduction.",
                });
              }
              validateRollupRole(c, role!, `rollup[${i}]`);
              seenRollup.add(c);
              const rt = rollupColRt(c, role);
              selectedMeasureRts.set(c, rt);
              outputColRts.set(c, rt);
            });
          }
          rollup = cols;
        }
      }
    }

    const clauseCounter = { count: 0 };
    if (obj["where"] !== undefined) {
      const rawWhere = obj["where"];
      if (Array.isArray(rawWhere)) {
        const validated: WhereExpr[] = [];
        for (let i = 0; i < rawWhere.length; i++) {
          const itemPath = `where[${i}]`;
          const res = check(itemPath, () =>
            validateWhereExpr(
              rawWhere[i],
              `AnalyticalRequest.where[${i}]`,
              (col, at) => validateColumnOrPath(internals, tbl, col, policy, at, "filter"),
              clauseCounter,
              0,
              collectAll ? recordErr : undefined,
              itemPath,
            ),
          );
          if (res !== undefined) validated.push(res);
        }
        where = Object.freeze(validated);
      } else if (isPlainRecord(rawWhere)) {
        // Equality-map shorthand (decision 0192): scalar -> `eq`, array -> `in`, `null` -> `isNull`, `undefined` -> skipped.
        const hasTblCol = (k: string): boolean => k in tbl.frame.c || tbl.dimensions.has(k);
        const looksLikeBareClause = isWhereExprObj(rawWhere, hasTblCol);
        if (looksLikeBareClause) {
          check("where", () =>
            fail("E-IR", "AnalyticalRequest.where filter clauses must be wrapped in an array, or pass a { column: value } equality map.", {
              suggestion: "Wrap clause objects as where: [{ col, op, ... }] or pass a { column: value } equality map.",
            }),
          );
        } else {
          const validated: WhereExpr[] = [];
          for (const [col, val] of Object.entries(rawWhere)) {
            if (val === undefined) continue;
            const synthetic: WhereClause =
              val === null
                ? { col, op: "isNull" }
                : Array.isArray(val)
                  ? { col, op: "in", values: val }
                  : { col, op: "eq", value: val };
            const res = check(`where.${col}`, () =>
              validateWhereExpr(
                synthetic,
                `AnalyticalRequest.where.${col}`,
                (c, at) => validateColumnOrPath(internals, tbl, c, policy, at, "filter"),
                clauseCounter,
              ),
            );
            if (res !== undefined) validated.push(res);
          }
          where = Object.freeze(validated);
        }
      } else {
        check("where", () => fail("E-IR", "AnalyticalRequest.where must be a list of filter clauses or an equality map."));
      }
      if (policy?.maxWhereClauses !== undefined && clauseCounter.count > policy.maxWhereClauses) {
        check("where", () =>
          fail("E-BUDGET", `Request has ${clauseCounter.count} where clauses, exceeding policy maxWhereClauses ${policy.maxWhereClauses} (L11).`, {
            suggestion: "Use fewer filter clauses or ask to raise policy.maxWhereClauses.",
          }),
        );
      }
    }

    if (hasEvery) {
      check("every", () => {
        const everyDur = duration(obj["every"]);
        if (!timeCol) {
          if (onCol === undefined) {
            const why = roleDropNote(tbl.frame.roles().dropped, ["eventTime"]);
            fail("E-ROLE", `AnalyticalRequest.every requires a time column, but no \`on\` field was passed and the table has no eventTime role${why ? ` (${why})` : ""}.`, {
              suggestion: "Pass `on`, or declare the eventTime role with withRoles({ eventTime: column }).",
            });
          }
          return;
        }
        if (onCol !== undefined && onRt === undefined) return;
        const baseTimeRt = onRt ?? (timeCol in tbl.frame.c ? tbl.frame.c[timeCol]!.rt : undefined);
        if (!baseTimeRt) return;
        if (baseTimeRt.kind !== "time" && baseTimeRt.kind !== "date") {
          fail("E-TYPE", `AnalyticalRequest.every requires a date or time column, not ${baseTimeRt.text || baseTimeRt.kind}.`);
        }
        const tzOpt = typeof obj["tz"] === "string" && obj["tz"] ? (obj["tz"] as string) : undefined;
        if (tzOpt !== undefined) tzName(tzOpt);
        const DAY_NS = 86_400_000_000_000n;
        if (tzOpt === undefined && baseTimeRt.kind === "time" && (everyDur.kind === "calendar" || BigInt(everyDur.ns) >= DAY_NS) && !baseTimeRt.text.includes("'")) {
          fail("E-TYPE", `A resample step of 1 day or longer requires a time zone, but ${timeCol} has none (S15).`, {
            suggestion: 'Pass a time zone, such as { tz: "UTC" }.',
          });
        }
        if (groupColRts.has(timeCol)) {
          fail("E-DUPCOL", `AnalyticalRequest.every time bucket column ${JSON.stringify(timeCol)} collides with a column in \`by\`.`);
        }
        const bRt = bucketRt(baseTimeRt, everyDur, tzOpt, false);
        groupColRts.set(timeCol, bRt);
        outputColRts.set(timeCol, bRt);
      });
    }

    // Post-where semantic checks matching rollupImpl / summarizeImpl / expandRelations (H-26, L-06).
    if (pendingSnapshots.length || pendingCompanions.length) {
      const allFilters: readonly WhereExpr[] = [...requiredFilters, ...(where ?? [])];
      const filtersPinCol = (targetCol: string): boolean => {
        if (framePinned(tbl.frame).has(targetCol)) return true;
        if (!allFilters.length || !(targetCol in tbl.frame.c)) return false;
        const isColRef = (k: string): boolean => {
          if (k === targetCol) return true;
          const dim = tbl.dimensions.get(k);
          return dim !== undefined && directColOf(dim.node) === targetCol;
        };
        const exprPins = (expr: WhereExpr, depth = 0): boolean => {
          if (depth > MAX_DEPTH) return false;
          if ("and" in expr) return expr.and.some((c) => exprPins(c, depth + 1));
          if ("or" in expr || "not" in expr) return false;
          if (!isColRef(expr.col)) return false;
          try {
            const pred = buildWhereExpr(expr, () => tbl.frame.col(targetCol));
            return framePinned(tbl.frame.filter(pred)).has(targetCol);
          } catch {
            return false;
          }
        };
        return allFilters.some((f) => exprPins(f));
      };

      for (const snap of pendingSnapshots) {
        check(snap.path, () => {
          const missingKey = snap.role.entityKey.find((k) => !bySourceCols.has(k));
          if (missingKey !== undefined) {
            const singleInstant =
              !hasEvery &&
              eventTime !== undefined &&
              (bySourceCols.has(eventTime) || filtersPinCol(eventTime));
            if (!singleInstant) {
              fail(
                "E-ROLE",
                `Snapshot measure ${JSON.stringify(snap.colName)} has entityKey [${snap.role.entityKey.join(", ")}], which is not covered by rollup() keys [${[...byOutputNames].join(", ")}]: a snapshot cannot be collapsed across entities without eventTime in by or pinned to a single instant (spec §8.1).`,
                { suggestion: `Include ${snap.role.entityKey.map((k) => JSON.stringify(k)).join(", ")} in by, or include eventTime${eventTime ? ` ${JSON.stringify(eventTime)}` : ""} in by (or pin it via where) to sum across entities at a single instant.` },
              );
            }
          }
        });
      }

      const groupedCols = new Set<string>([...bySourceCols, ...(hasEvery && timeCol ? [timeCol] : [])]);
      for (const comp of pendingCompanions) {
        if (comp.role.kind === "none") continue;
        const companions = [
          ...(comp.role.currencyColumn !== undefined ? [comp.role.currencyColumn] : []),
          ...(comp.role.unitColumn !== undefined ? [comp.role.unitColumn] : []),
          ...(comp.role.qualifiedBy ?? []),
        ];
        if (!companions.length) continue;
        check(comp.path, () => {
          for (const companion of companions) {
            if (!groupedCols.has(companion) && !filtersPinCol(companion)) {
              fail(
                "E-ROLE",
                `Measure ${JSON.stringify(comp.colName)} aggregates ${JSON.stringify(comp.colName)}, whose companion column ${JSON.stringify(companion)} is neither a group key nor pinned to a single value.`,
              );
            }
          }
        });
      }
    }

    if (recordedAt !== undefined || policy?.requiredFilters !== undefined) {
      const refDotted = new Set<string>();
      for (const col of select ?? []) {
        if (col.includes(".")) refDotted.add(col);
        else if (tbl.dimensions.has(col)) collectDottedFromNode(tbl.dimensions.get(col)!.node, tbl.frame.c, refDotted);
      }
      for (const dim of by ?? []) {
        if (dim.includes(".")) refDotted.add(dim);
        else if (tbl.dimensions.has(dim)) collectDottedFromNode(tbl.dimensions.get(dim)!.node, tbl.frame.c, refDotted);
      }
      for (const rf of requiredFilters) collectDottedFromWhereExpr(rf, tbl, refDotted);
      for (const w of where ?? []) collectDottedFromWhereExpr(w, tbl, refDotted);
      for (const m of measures ?? []) {
        if (m.includes(".")) refDotted.add(m);
      }
      const localMeasures = validMeasures.filter((m) => !m.includes("."));
      if (localMeasures.length) {
        const graph = resolveMeasureGraph(tbl, localMeasures);
        for (const bn of graph.neededBase) collectDottedFromNode(tbl.measures.get(bn)!.node, tbl.frame.c, refDotted);
      }
      const checkedPrefixes = new Set<string>();
      const checkedTargetRls = new Set<string>([tableKey(tbl.database, tbl.table)]);
      const validateRelatedRls = (targetEntry: ModelTableEntry): void => {
        if (!policy?.requiredFilters) return;
        const tk = tableKey(targetEntry.database, targetEntry.table);
        if (checkedTargetRls.has(tk)) return;
        checkedTargetRls.add(tk);
        const targetRfs = resolveRequiredFilters(internals, targetEntry, policy, false);
        const subDotted = new Set<string>();
        for (const rf of targetRfs) collectDottedFromWhereExpr(rf, targetEntry, subDotted);
        for (const sp of subDotted) {
          const sParts = sp.split(".");
          if (sParts.length < 2 || sParts.some((p) => !p)) continue;
          let sCur: ModelTableEntry | undefined = targetEntry;
          for (let j = 0; j < sParts.length - 1 && sCur; j++) {
            const sRel = sCur.relations.get(sParts[j]!);
            if (!sRel) break;
            const sTarget = internals.byKey.get(tableKey(sRel.targetDb, sRel.targetTable));
            if (!sTarget) break;
            validateRelatedRls(sTarget);
            sCur = sTarget;
          }
        }
      };
      const pathQueue = [...refDotted];
      const seenRef = new Set<string>(pathQueue);
      while (pathQueue.length) {
        const path = pathQueue.shift()!;
        const parts = path.split(".");
        if (parts.length < 2 || parts.some((p) => !p)) continue;
        let cur: ModelTableEntry | undefined = tbl;
        for (let i = 0; i < parts.length - 1 && cur; i++) {
          const hop = parts[i]!;
          const prefix = parts.slice(0, i + 1).join(".");
          const rel = cur.relations.get(hop);
          if (!rel) break;
          const target = internals.byKey.get(tableKey(rel.targetDb, rel.targetTable));
          if (!target) break;
          validateRelatedRls(target);
          if (recordedAt !== undefined && !checkedPrefixes.has(prefix)) {
            checkedPrefixes.add(prefix);
            if (rel.kind === "asof") {
              const recOverride = resolveRecordedAtOverride(prefix, rel.name, recordedAt);
              const recRightCol = rel.recordedAt?.right ?? target.frame.roles().roles.recordedAt?.column;
              if (recOverride !== undefined && recRightCol === undefined) {
                const why = roleDropNote(target.frame.roles().dropped, ["recordedAt"]);
                check("recordedAt", () =>
                  fail(
                    "E-ROLE",
                    `Asof relation ${JSON.stringify(rel.name)} cannot apply recordedAt cutoff because neither the relation nor target table ${tableKey(target.database, target.table)} declares a recordedAt column${why ? ` (${why})` : ""}.`,
                  ),
                );
              }
            }
          }
          cur = target;
        }
        const leaf = parts[parts.length - 1]!;
        const leafDim = cur?.dimensions.get(leaf);
        if (leafDim && cur && seenRef.size < MAX_DEPTH * 8) {
          const nested = new Set<string>();
          collectDottedFromNode(leafDim.node, cur.frame.c, nested);
          const leafPrefix = parts.slice(0, -1).join(".");
          for (const sub of nested) {
            const full = `${leafPrefix}.${sub}`;
            if (!seenRef.has(full)) {
              seenRef.add(full);
              pathQueue.push(full);
            }
          }
        }
      }
    }

    if (obj["timeRange"] !== undefined) {
      check("timeRange", () => {
        const tr = validateTimeRangeValue(obj["timeRange"], "AnalyticalRequest.timeRange");
        if (!timeCol) {
          const why = roleDropNote(tbl.frame.roles().dropped, ["eventTime"]);
          fail("E-ROLE", `AnalyticalRequest.timeRange requires a time column, but no \`on\` field was passed and the table has no eventTime role${why ? ` (${why})` : ""}.`, {
            suggestion: "Pass `on`, or declare the eventTime role with withRoles({ eventTime: column }).",
          });
        }
        if (onCol !== undefined && onRt === undefined) return;
        const timeRt = onRt ?? (timeCol in tbl.frame.c ? tbl.frame.c[timeCol]!.rt : validateColumnOrPath(internals, tbl, timeCol, undefined, "AnalyticalRequest.timeRange", "none"));
        if (timeRt.kind !== "time" && timeRt.kind !== "date") {
          fail("E-TYPE", `AnalyticalRequest.timeRange requires a date or time column, not ${timeRt.text || timeRt.kind}.`);
        }
        // Validate `from` and `to` literals against `timeCol`'s dtype upfront.
        new Ex(Object.freeze({ kind: "col", name: timeCol }), "row", timeRt, false).between(tr.from, tr.to);
        timeRange = tr;
      });
    }

    // Enforce `requireTimeRange` & `maxWindow` across `last`, `timeRange`, and top-level AND `where` bounds.
    let boundedSpanNs: bigint | undefined;
    let windowPath = "timeRange";
    if (typeof obj["last"] === "string" && obj["last"]) {
      const lastNs = check("last", () => {
        const dur = fixedDuration(obj["last"]);
        if (!timeCol) {
          if (onCol === undefined) {
            const why = roleDropNote(tbl.frame.roles().dropped, ["eventTime"]);
            fail("E-ROLE", `AnalyticalRequest.last requires a time column, but no \`on\` field was passed and the table has no eventTime role${why ? ` (${why})` : ""}.`, {
              suggestion: "Pass `on`, or declare the eventTime role with withRoles({ eventTime: column }).",
            });
          }
          return BigInt(dur.ns);
        }
        if (onCol === undefined || onRt !== undefined) {
          const tRt = onRt ?? (timeCol in tbl.frame.c ? tbl.frame.c[timeCol]!.rt : undefined);
          if (tRt) {
            if (tRt.kind !== "date" && tRt.kind !== "time") {
              fail("E-TYPE", `AnalyticalRequest.last requires a date or time column, not ${tRt.text || tRt.kind}.`);
            }
            if (tRt.kind === "date" && typeof obj["tz"] === "string" && obj["tz"]) {
              tzName(obj["tz"]);
            }
          }
        }
        return BigInt(dur.ns);
      });
      if (lastNs !== undefined && (boundedSpanNs === undefined || lastNs < boundedSpanNs)) {
        boundedSpanNs = lastNs;
        windowPath = "last";
      }
    }
    if (timeRange !== undefined) {
      const fNs = parseInstantNs(timeRange.from);
      const tNs = parseInstantNs(timeRange.to);
      if (fNs !== undefined && tNs !== undefined) {
        const span = tNs - fNs;
        if (boundedSpanNs === undefined || span < boundedSpanNs) {
          boundedSpanNs = span;
          windowPath = "timeRange";
        }
      }
    }
    if (timeCol !== undefined) {
      const whereSpan = extractWhereTimeSpan(where, timeCol);
      if (whereSpan !== undefined && (boundedSpanNs === undefined || whereSpan < boundedSpanNs)) {
        boundedSpanNs = whereSpan;
        windowPath = "where";
      }
    }
    if (policy?.requireTimeRange && boundedSpanNs === undefined) {
      check("timeRange", () =>
        fail("E-BUDGET", `Request policy requires a bounded time range${timeCol ? ` on ${JSON.stringify(timeCol)}` : ""} (via last, timeRange, or bounded where predicates) (L11).`, {
          suggestion: "Pass last, timeRange, or both lower and upper where bounds on the time column.",
        }),
      );
    }
    if (maxWindowNs !== undefined && boundedSpanNs !== undefined && boundedSpanNs > maxWindowNs) {
      check(windowPath, () =>
        fail("E-BUDGET", `Requested time window exceeds policy maxWindow ${JSON.stringify(policy!.maxWindow)} (L11).`, {
          suggestion: "Narrow the requested time window or ask to raise policy.maxWindow.",
        }),
      );
    }

    const compareMeasureRts = new Map<string, RType>();
    if (obj["compare"] !== undefined) {
      check("compare", () => {
        if (obj["every"] === undefined) fail("E-TYPE", "AnalyticalRequest.compare requires `every`.");
        const c = closedKeys(obj["compare"], "AnalyticalRequest.compare", COMPARE_KEYS, "E-IR");
        if (typeof c["shift"] !== "string" || !c["shift"]) fail("E-IR", "AnalyticalRequest.compare.shift must be a non-empty duration string.");
        duration(c["shift"]);
        if (c["suffix"] !== undefined && (typeof c["suffix"] !== "string" || !c["suffix"])) {
          fail("E-IR", "AnalyticalRequest.compare.suffix must be a non-empty string.");
        }
        const suffix = (c["suffix"] as string | undefined) ?? "_prev";
        compare = Object.freeze({ shift: c["shift"] as string, ...(c["suffix"] !== undefined ? { suffix } : {}) });
        for (const [m, rt] of selectedMeasureRts) {
          const prevName = `${m}${suffix}`;
          ident(prevName);
          if (outputColRts.has(prevName)) {
            fail("E-DUPCOL", `compare prior-period column ${JSON.stringify(prevName)} collides with an existing output column.`, {
              suggestion: "Pass a different compare.suffix or rename the colliding measure or group key.",
            });
          }
          const prevRt = SCALAR_LIT.test(rt.kind) ? nullable(rt, true) : rt;
          compareMeasureRts.set(prevName, prevRt);
          outputColRts.set(prevName, prevRt);
          if (isNumeric(rt)) {
            const currEx = new Ex(Object.freeze({ kind: "col", name: m }), "row", rt, false);
            const prevEx = new Ex(Object.freeze({ kind: "col", name: prevName }), "row", prevRt, false);
            const deltaEx = currEx.sub(prevEx);
            const pctEx =
              deltaEx.rt.kind === "decimal" || prevEx.rt.kind === "decimal"
                ? deltaEx.cast(t.Float64).div(prevEx.cast(t.Float64))
                : deltaEx.div(prevEx);
            for (const [derivedName, derivedRt] of [[`${m}_delta`, deltaEx.rt], [`${m}_pct`, pctEx.rt]] as const) {
              if (outputColRts.has(derivedName)) {
                fail(
                  "E-DUPCOL",
                  `compare column ${JSON.stringify(derivedName)} collides with ${derivedName === prevName ? `prior-period column ${JSON.stringify(prevName)}` : "an existing output column"}.`,
                  { suggestion: 'Pass a different compare.suffix (not "_delta" or "_pct") or rename the colliding column.' },
                );
              }
              compareMeasureRts.set(derivedName, derivedRt);
              outputColRts.set(derivedName, derivedRt);
            }
          }
        }
      });
    }

    if (obj["having"] !== undefined) {
      if (!Array.isArray(obj["having"])) {
        check("having", () => fail("E-IR", "AnalyticalRequest.having must be a list of filter clauses."));
      } else {
        const validated: WhereExpr[] = [];
        for (let i = 0; i < obj["having"].length; i++) {
          const itemPath = `having[${i}]`;
          const res = check(itemPath, () =>
            validateWhereExpr(
              (obj["having"] as unknown[])[i],
              `AnalyticalRequest.having[${i}]`,
              (col) => {
                const measureRt = selectedMeasureRts.get(col) ?? compareMeasureRts.get(col);
                if (measureRt) return measureRt;
                const groupRt = groupColRts.get(col);
                if (groupRt) {
                  if (policy?.allowDimensions && !policy.allowDimensions.includes(col)) {
                    return fail("E-IR", `Dimension ${JSON.stringify(col)} is not permitted by request policy (L11).`);
                  }
                  if (policy?.allowFilterDimensions && !policy.allowFilterDimensions.includes(col)) {
                    return fail("E-IR", `Dimension ${JSON.stringify(col)} is not permitted for filtering by request policy (L11).`);
                  }
                  return groupRt;
                }
                const avail = [...selectedMeasureRts.keys(), ...compareMeasureRts.keys(), ...groupColRts.keys()];
                const near = nearest(col, avail);
                return fail(
                  "E-NAME",
                  `AnalyticalRequest.having references ${JSON.stringify(col)}, which is not a selected measure or grouping column.`,
                  near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {},
                );
              },
              clauseCounter,
              0,
              collectAll ? recordErr : undefined,
              itemPath,
            ),
          );
          if (res !== undefined) validated.push(res);
        }
        having = Object.freeze(validated);
        if (policy?.maxWhereClauses !== undefined && clauseCounter.count > policy.maxWhereClauses) {
          check("having", () =>
            fail("E-BUDGET", `Request has ${clauseCounter.count} where/having clauses, exceeding policy maxWhereClauses ${policy.maxWhereClauses} (L11).`, {
              suggestion: "Use fewer filter clauses or ask to raise policy.maxWhereClauses.",
            }),
          );
        }
      }
    }

    if (obj["orderBy"] !== undefined) {
      if (!Array.isArray(obj["orderBy"])) {
        orderByHadError = true;
        check("orderBy", () => fail("E-IR", "AnalyticalRequest.orderBy must be a list."));
      } else {
        const items: (string | { readonly by: string; readonly dir?: "asc" | "desc"; readonly nulls?: "first" | "last" })[] = [];
        for (let i = 0; i < obj["orderBy"].length; i++) {
          const item = (obj["orderBy"] as unknown[])[i];
          const res = check(`orderBy[${i}]`, () => {
            if (typeof item === "string") {
              const col = ident(item);
              if (!outputColRts.has(col)) {
                const near = nearest(col, [...outputColRts.keys()]);
                fail("E-NAME", `AnalyticalRequest.orderBy references ${JSON.stringify(col)}, which is not a selected dimension, time bucket, or measure.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
              }
              orderColNames.push(col);
              return col;
            }
            const o = closedKeys(item, `AnalyticalRequest.orderBy[${i}]`, ORDER_KEYS, "E-IR");
            if (typeof o["by"] !== "string" || !o["by"]) fail("E-IR", `orderBy[${i}].by must be a non-empty string.`);
            if (o["dir"] !== undefined && o["dir"] !== "asc" && o["dir"] !== "desc") fail("E-IR", `orderBy[${i}].dir must be "asc" or "desc".`);
            if (o["nulls"] !== undefined && o["nulls"] !== "first" && o["nulls"] !== "last") fail("E-IR", `orderBy[${i}].nulls must be "first" or "last".`);
            const col = ident(o["by"]);
            if (!outputColRts.has(col)) {
              const near = nearest(col, [...outputColRts.keys()]);
              fail("E-NAME", `AnalyticalRequest.orderBy references ${JSON.stringify(col)}, which is not a selected dimension, time bucket, or measure.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
            }
            orderColNames.push(col);
            return Object.freeze({
              by: col,
              ...(o["dir"] !== undefined ? { dir: o["dir"] as "asc" | "desc" } : {}),
              ...(o["nulls"] !== undefined ? { nulls: o["nulls"] as "first" | "last" } : {}),
            });
          });
          if (res === undefined) orderByHadError = true;
          else items.push(res);
        }
        orderBy = Object.freeze(items);
      }
    }

    if (obj["cursor"] !== undefined) {
      if (!orderColNames.length) {
        if (!orderByHadError) {
          check("cursor", () => fail("E-TYPE", "AnalyticalRequest.cursor requires a non-empty orderBy."));
        }
      } else {
        const rawCursor = obj["cursor"];
        const isStringToken = typeof rawCursor === "string";
        const entries = check("cursor", () => {
          if (isStringToken) {
            return Object.entries(decodeCursor(rawCursor));
          }
          return plainEntries(rawCursor, "AnalyticalRequest.cursor", "E-TYPE");
        });
        if (entries) {
          const curObj: Record<string, unknown> = Object.create(null);
          const expected = new Set(orderColNames);
          for (const [k, v] of entries) {
            if (!expected.has(k)) {
              check(`cursor.${k}`, () => fail("E-TYPE", `AnalyticalRequest.cursor contains unexpected key ${JSON.stringify(k)} not present in orderBy.`));
            } else {
              curObj[k] = v;
            }
          }
          for (const k of orderColNames) {
            check(`cursor.${k}`, () => {
              if (!Object.hasOwn(curObj, k)) fail("E-TYPE", `AnalyticalRequest.cursor is missing sort key ${JSON.stringify(k)}.`);
              const val = curObj[k];
              const rt = outputColRts.get(k)!;
              if (val === null) {
                if (!rt.nullable) {
                  fail("E-TYPE", `AnalyticalRequest.cursor key ${JSON.stringify(k)} cannot be null for non-nullable column of type ${rt.text || rt.kind}.`);
                }
              } else if (typeof val === "number" && Number.isNaN(val)) {
                if (rt.kind !== "float" && rt.kind !== "any") {
                  fail("E-TYPE", `AnalyticalRequest.cursor key ${JSON.stringify(k)} cannot be NaN for non-float column of type ${rt.text || rt.kind}.`);
                }
              } else {
                new Ex(Object.freeze({ kind: "col", name: k }), "row", rt, false).eq(val);
              }
            });
          }
          cursor = isStringToken ? rawCursor : Object.freeze({ ...curObj });
        }
      }
    }
  }

  let totals: boolean | undefined;
  if (obj["totals"] !== undefined) {
    check("totals", () => {
      if (typeof obj["totals"] !== "boolean") fail("E-IR", "AnalyticalRequest.totals must be a boolean.");
      totals = obj["totals"] as boolean;
      if (totals === true && groupColRts.size > 0) {
        for (const [name, rt] of groupColRts) {
          if (!SCALAR_LIT.test(rt.kind) || !rt.text) {
            fail("E-TYPE", `AnalyticalRequest.totals cannot null-fill non-scalar group key ${JSON.stringify(name)} of type ${rt.text || rt.kind} (S8).`, {
              suggestion: "Group by scalar columns when using totals: true (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).",
            });
          }
        }
      }
    });
  }

  let limit = obj["limit"] as number | undefined;
  let limitValid = true;
  if (limit !== undefined) {
    if (check("limit", () => checkNonNegInt(limit, "AnalyticalRequest.limit")) === undefined) limitValid = false;
  }
  const offset = obj["offset"] as number | undefined;
  if (offset !== undefined) {
    check("offset", () => checkNonNegInt(offset, "AnalyticalRequest.offset"));
  }
  if ((cursor !== undefined || obj["cursor"] !== undefined) && offset !== undefined) {
    check("offset", () => fail("E-TYPE", "AnalyticalRequest cannot combine cursor pagination with offset."));
  }
  if (offset !== undefined && limit === undefined && policy?.maxLimit === undefined) {
    check("offset", () => fail("E-IR", "AnalyticalRequest.offset requires limit."));
  }
  if (policy?.maxLimit !== undefined) {
    if (limit !== undefined && limitValid && limit > policy.maxLimit) {
      check("limit", () =>
        fail("E-BUDGET", `Requested limit ${limit} exceeds policy maxLimit ${policy.maxLimit} (L11).`, {
          suggestion: `Request at most ${policy.maxLimit} rows.`,
        }),
      );
    }
    if (limit === undefined) limit = policy.maxLimit;
  }

  if (issues.length) return failResult();

  const value: ValidatedAnalyticalRequest = Object.freeze({
    from: fullName,
    ...(select !== undefined ? { select } : {}),
    ...(by !== undefined ? { by } : {}),
    ...(measures !== undefined ? { measures } : {}),
    ...(rollup !== undefined ? { rollup } : {}),
    ...(where !== undefined ? { where } : {}),
    ...(having !== undefined ? { having } : {}),
    ...(obj["last"] !== undefined ? { last: obj["last"] as string } : {}),
    ...(timeRange !== undefined ? { timeRange } : {}),
    ...(obj["every"] !== undefined ? { every: obj["every"] as string } : {}),
    ...(obj["on"] !== undefined ? { on: obj["on"] as string } : {}),
    ...(obj["tz"] !== undefined ? { tz: obj["tz"] as string } : {}),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    ...(orderBy !== undefined ? { orderBy } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(totals !== undefined ? { totals } : {}),
    ...(compare !== undefined ? { compare } : {}),
  });
  return Object.freeze({ ok: true as const, value });
}

function validateRequestImpl(internals: ModelInternals, raw: unknown, policy?: RequestPolicy): ValidatedAnalyticalRequest {
  const res = validateRequestCore(internals, raw, policy, false);
  return (res as { readonly ok: true; readonly value: ValidatedAnalyticalRequest }).value;
}

function safeValidateRequestImpl(internals: ModelInternals, raw: unknown, policy?: RequestPolicy): SafeValidateResult {
  return validateRequestCore(internals, raw, policy, true);
}

function fromRequestImpl(internals: ModelInternals, raw: unknown, policy?: RequestPolicy): Fr {
  const req = validateRequestImpl(internals, raw, policy);
  const entry = resolveTable(internals, req.from);
  const requiredFilters = resolveRequiredFilters(internals, entry, policy);

  // Collect all dotted relation paths across `select`, `by`, `requiredFilters`, `where`, and requested measures.
  const dotted = new Set<string>();
  for (const col of req.select ?? []) {
    if (col.includes(".")) dotted.add(col);
    else if (entry.dimensions.has(col)) collectDottedFromNode(entry.dimensions.get(col)!.node, entry.frame.c, dotted);
  }
  for (const dim of req.by ?? []) {
    if (dim.includes(".")) dotted.add(dim);
    else if (entry.dimensions.has(dim)) collectDottedFromNode(entry.dimensions.get(dim)!.node, entry.frame.c, dotted);
  }
  for (const rf of requiredFilters) collectDottedFromWhereExpr(rf, entry, dotted);
  for (const w of req.where ?? []) collectDottedFromWhereExpr(w, entry, dotted);
  if (req.measures?.length) {
    const localMeasures = req.measures.filter((m) => !m.includes("."));
    if (localMeasures.length) {
      const graph = resolveMeasureGraph(entry, localMeasures);
      for (const bn of graph.neededBase) collectDottedFromNode(entry.measures.get(bn)!.node, entry.frame.c, dotted);
    }
  }

  const ctx = expandRelations(internals, entry, entry.frame, [...dotted], req.recordedAt, policy);
  let filtered = ctx.frame;
  // Server-injected RLS predicates are ALWAYS applied first as top-level AND before user `where` (L11).
  if (requiredFilters.length) {
    const rlsPreds = requiredFilters.map((expr) => buildWhereExpr(expr, (col) => ctx.resolvePath(col, filtered)));
    filtered = filtered.filter(...rlsPreds);
  }
  if (req.where?.length) {
    const userPreds = req.where.map((expr) => buildWhereExpr(expr, (col) => ctx.resolvePath(col, filtered)));
    filtered = filtered.filter(...userPreds);
  }

  // Governed detail / drill-through query (`select` without aggregation, decision 0176).
  if (req.select) {
    const timeCol = req.on ?? filtered.roles().roles.eventTime;
    if (req.last !== undefined) {
      const lastOpts: { on?: string; tz?: string } = {};
      if (req.on !== undefined) lastOpts.on = req.on;
      if (req.tz !== undefined && timeCol && filtered.col(timeCol).rt.kind === "date") lastOpts.tz = req.tz;
      filtered = filtered.last(req.last as any, Object.keys(lastOpts).length ? lastOpts : undefined);
    }
    if (req.timeRange !== undefined) {
      if (!timeCol) {
        const why = roleDropNote(filtered.roles().dropped, ["eventTime"]);
        fail("E-ROLE", `AnalyticalRequest.timeRange requires a time column, but no \`on\` field was passed and the table has no eventTime role${why ? ` (${why})` : ""}.`, {
          suggestion: "Pass `on`, or declare the eventTime role with withRoles({ eventTime: column }).",
        });
      }
      filtered = filtered.filter(filtered.col(timeCol).between(req.timeRange.from, req.timeRange.to));
    }
    const selRecord: Record<string, Ex> = Object.create(null);
    for (const col of req.select) selRecord[col] = ctx.resolvePath(col, filtered);
    let out = filtered.select(selRecord);
    const orderItems: unknown[] = req.orderBy !== undefined ? [...req.orderBy] : [];
    if (req.cursor !== undefined) {
      if (!orderItems.length) fail("E-TYPE", "AnalyticalRequest.cursor requires a non-empty orderBy.");
      const sortProbe = out.sortBy(...orderItems);
      const keys = (sortProbe.node as Extract<PlanNode, { kind: "sort" }>).keys;
      const cursorPred = buildAfterPredicate(keys, (name) => out.col(name), req.cursor);
      out = out.filter(cursorPred).sortBy(...orderItems);
    } else if (orderItems.length) {
      out = out.sortBy(...orderItems);
    }
    if (req.limit !== undefined) {
      out = out.limit(req.limit, req.offset !== undefined ? { offset: req.offset } : undefined);
    }
    return out;
  }

  const shared = {
    ...(req.by !== undefined ? { by: req.by as any } : {}),
    ...(req.having !== undefined ? { having: req.having } : {}),
    ...(req.last !== undefined ? { last: req.last as any } : {}),
    ...(req.timeRange !== undefined ? { timeRange: req.timeRange } : {}),
    ...(req.every !== undefined ? { every: req.every as any } : {}),
    ...(req.on !== undefined ? { on: req.on } : {}),
    ...(req.tz !== undefined ? { tz: req.tz } : {}),
    ...(req.recordedAt !== undefined ? { recordedAt: req.recordedAt } : {}),
    ...(req.orderBy !== undefined ? { orderBy: req.orderBy as any } : {}),
    ...(req.limit !== undefined ? { limit: req.limit } : {}),
    ...(req.offset !== undefined ? { offset: req.offset } : {}),
    ...(req.cursor !== undefined ? { cursor: req.cursor } : {}),
    ...(req.totals !== undefined ? { totals: req.totals } : {}),
    ...(req.compare !== undefined ? { compare: req.compare as any } : {}),
  };

  if (req.rollup) {
    return rollupImpl(
      filtered,
      {
        ...shared,
        ...(Array.isArray(req.rollup) ? { columns: req.rollup } : {}),
      },
      internals,
      entry,
      ctx,
      policy,
    );
  }

  return summarizeImpl(
    filtered,
    {
      ...shared,
      measures: req.measures!,
    },
    internals,
    entry,
    undefined,
    ctx,
    policy,
  );
}

// ---- SemanticTable.select() drill-through with relation expansion (§4.3, §8.4, decisions 0192, 0226) ----

function selectImpl(internals: ModelInternals, entry: ModelTableEntry, args: unknown[]): Fr {
  if (!args.length) fail("E-TYPE", "SemanticTable.select() needs at least one column.");

  const modelFrames = internals.ordered.map((e) => e.frame);
  let cachedSelectNs: Readonly<Record<string, Ex>> | undefined;
  const getSelectNs = (): Readonly<Record<string, Ex>> => {
    if (cachedSelectNs) return cachedSelectNs;
    const base = buildModelNamespace(internals.byKey, entry);
    if (!entry.dimensions.size) {
      cachedSelectNs = base;
      return base;
    }
    const ns: Record<string, Ex> = Object.create(null);
    for (const [k, v] of Object.entries(base)) ns[k] = v;
    for (const [dName, dim] of entry.dimensions) {
      if (!(dName in ns)) ns[dName] = new Ex(Object.freeze({ kind: "col", name: dName }), "row", dim.rt, false);
    }
    cachedSelectNs = Object.freeze(ns);
    return cachedSelectNs;
  };

  const collectDottedFromExNode = (node: Node, out: Set<string>): boolean => {
    let needsReplay = false;
    for (const col of nodeCols(node)) {
      if (col.includes(".") && !(col in entry.frame.c)) {
        out.add(col);
        needsReplay = true;
      } else if (entry.dimensions.has(col) && !(col in entry.frame.c)) {
        collectDottedFromNode(entry.dimensions.get(col)!.node, entry.frame.c, out);
        needsReplay = true;
      }
    }
    return needsReplay;
  };

  const buildFullReplayNs = (ctx: JoinedContext, frame: Fr): Readonly<Record<string, Ex>> => {
    const base = ctx.replayCols(frame);
    if (!entry.dimensions.size) return base;
    const ns: Record<string, Ex> = Object.create(null);
    for (const [k, v] of Object.entries(base)) ns[k] = v;
    for (const [dName, dim] of entry.dimensions) {
      if (!(dName in frame.c)) {
        let cached: Ex | undefined;
        Object.defineProperty(ns, dName, {
          enumerable: true,
          configurable: false,
          get: () => (cached ??= replayNode(dim.node, base, modelFrames)),
        });
      }
    }
    return Object.freeze(ns);
  };

  type PreparedWhereItem =
    | { readonly kind: "ex"; readonly ex: Ex; readonly needsReplay: boolean }
    | { readonly kind: "whereExpr"; readonly expr: unknown }
    | { readonly kind: "eqMap"; readonly map: Record<string, unknown> }
    | { readonly kind: "raw"; readonly item: unknown };

  const parseSelectOptions = (rawOpts: unknown): {
    readonly where?: unknown;
    readonly recordedAt?: unknown;
    readonly orderBy?: unknown;
    readonly limit?: unknown;
  } =>
    rawOpts === undefined
      ? {}
      : (given(rawOpts, "SemanticTable.select", "where", "recordedAt", "orderBy", "limit") as {
          readonly where?: unknown;
          readonly recordedAt?: unknown;
          readonly orderBy?: unknown;
          readonly limit?: unknown;
        });

  const prepareSelectWhere = (rawWhere: unknown, dotted: Set<string>): readonly PreparedWhereItem[] => {
    if (rawWhere === undefined) return [];
    const items = Array.isArray(rawWhere) ? rawWhere : [rawWhere];
    const hasWhereCol = (k: string): boolean => k in entry.frame.c || entry.dimensions.has(k);
    const out: PreparedWhereItem[] = [];
    for (const item of items) {
      if (typeof item === "function") {
        const ns = getSelectNs();
        const res = call(item as (r: unknown) => unknown, "SemanticTable.select({ where })", ns);
        const list = Array.isArray(res) ? res : [res];
        for (const v of list) {
          const resolved = resolveDeferred(v, ns);
          if (!isEx(resolved)) fail("E-TYPE", "SemanticTable.select({ where }) callback must return a boolean expression.");
          if (resolved.grain !== "row") fail("E-COMBO", "SemanticTable.select({ where }) must be a row expression.");
          const needsReplay = collectDottedFromExNode(resolved.node, dotted);
          out.push({ kind: "ex", ex: resolved, needsReplay });
        }
      } else if (isPlainRecord(item)) {
        if (isWhereExprObj(item, hasWhereCol)) {
          collectDottedFromWhereExpr(item, entry, dotted);
          out.push({ kind: "whereExpr", expr: item });
        } else {
          for (const key of Object.keys(item)) {
            if (key.includes(".")) dotted.add(key);
            else if (entry.dimensions.has(key)) collectDottedFromNode(entry.dimensions.get(key)!.node, entry.frame.c, dotted);
          }
          out.push({ kind: "eqMap", map: item });
        }
      } else {
        const ns = getSelectNs();
        const resolved = resolveDeferred(item, ns);
        if (isEx(resolved)) {
          if (resolved.grain !== "row") fail("E-COMBO", "SemanticTable.select({ where }) must be a row expression.");
          const needsReplay = collectDottedFromExNode(resolved.node, dotted);
          out.push({ kind: "ex", ex: resolved, needsReplay });
        } else {
          out.push({ kind: "raw", item });
        }
      }
    }
    return out;
  };

  const applyPreparedWhere = (
    ctx: JoinedContext,
    getReplayNs: () => Readonly<Record<string, Ex>>,
    prepared: readonly PreparedWhereItem[],
  ): Fr => {
    if (!prepared.length) return ctx.frame;
    const preds: unknown[] = [];
    for (const item of prepared) {
      if (item.kind === "ex") {
        preds.push(item.needsReplay ? replayNode(item.ex.node, getReplayNs(), modelFrames) : item.ex);
      } else if (item.kind === "whereExpr") {
        preds.push(buildWhereExpr(item.expr, (col) => ctx.resolvePath(col, ctx.frame)));
      } else if (item.kind === "eqMap") {
        const rec: Record<string, unknown> = Object.create(null);
        for (const [k, v] of Object.entries(item.map)) {
          if (v === undefined) continue;
          if (v === null) {
            ctx.resolvePath(k, ctx.frame); // ensure unknown column/path still fails with E-NAME first
            fail("E-TYPE", `NULL is tested with isNull(), never compared (where: { ${JSON.stringify(k)}: null } violates S3).`, {
              suggestion: `Use a structured WhereExpr { col: ${JSON.stringify(k)}, op: "isNull" } or a callback predicate (r) => r${formatRowProp(k)}.isNull().`,
            });
          }
          if (k.includes(".")) {
            const actual = ctx.columnName(k);
            if (actual) {
              rec[actual] = v;
            } else {
              const ex = ctx.resolvePath(k, ctx.frame);
              preds.push(Array.isArray(v) ? ex.isIn(v) : ex.eq(v));
            }
          } else if (entry.dimensions.has(k) && !(k in ctx.frame.c)) {
            const ex = ctx.resolvePath(k, ctx.frame);
            preds.push(Array.isArray(v) ? ex.isIn(v) : ex.eq(v));
          } else {
            rec[k] = v;
          }
        }
        if (Object.keys(rec).length) preds.push(rec);
      } else {
        preds.push(item.item);
      }
    }
    return preds.length ? ctx.frame.filter(...preds) : ctx.frame;
  };

  const applyPostSelect = (
    frame: Fr,
    opts: { readonly orderBy?: unknown; readonly limit?: unknown },
  ): Fr => {
    let out = frame;
    if (opts.orderBy !== undefined) {
      const orderItems: unknown[] = Array.isArray(opts.orderBy) ? opts.orderBy : [opts.orderBy];
      if (orderItems.length) out = out.sortBy(...orderItems);
    }
    if (opts.limit !== undefined) {
      out = out.limit(opts.limit as number);
    }
    return out;
  };

  // Form 1: Callback `select((r) => ({ alias: expr }), options?)`
  if (typeof args[0] === "function") {
    atMost("SemanticTable.select with a function", 2, args.length);
    const opts = parseSelectOptions(args[1]);
    const ns = getSelectNs();
    const raw = call(args[0] as (r: unknown) => unknown, "SemanticTable.select", ns);
    const rawEntries = plainEntries(raw, "SemanticTable.select");
    if (!rawEntries.length) fail("E-TYPE", "SemanticTable.select() needs at least one column.");
    const parsed: [string, Ex][] = [];
    const dotted = new Set<string>();
    for (const [alias, val] of rawEntries) {
      ident(alias);
      const resolved = resolveDeferred(val, ns);
      if (!isEx(resolved)) fail("E-TYPE", `SemanticTable.select() entry ${JSON.stringify(alias)} must be an expression.`);
      if (resolved.grain !== "row") fail("E-COMBO", `SemanticTable.select() entry ${JSON.stringify(alias)} must be a row expression.`);
      collectDottedFromExNode(resolved.node, dotted);
      parsed.push([alias, resolved]);
    }
    const preparedWhere = prepareSelectWhere(opts.where, dotted);
    const ctx = expandRelations(internals, entry, entry.frame, [...dotted], opts.recordedAt);
    let preFilterNs: Readonly<Record<string, Ex>> | undefined;
    const filtered = applyPreparedWhere(ctx, () => (preFilterNs ??= buildFullReplayNs(ctx, ctx.frame)), preparedWhere);
    const fullNs = filtered === ctx.frame && preFilterNs ? preFilterNs : buildFullReplayNs(ctx, filtered);
    const selRecord: Record<string, Ex> = Object.create(null);
    for (const [alias, ex] of parsed) {
      selRecord[alias] = replayNode(ex.node, fullNs, modelFrames);
    }
    return applyPostSelect(filtered.select(selRecord), opts);
  }

  // Form 2: Record shorthand `select({ alias: "col" | "rel.col" | expr }, options?)`
  if (isPlainRecord(args[0])) {
    atMost("SemanticTable.select with a record", 2, args.length);
    const opts = parseSelectOptions(args[1]);
    const rawEntries = plainEntries(args[0], "SemanticTable.select");
    if (!rawEntries.length) fail("E-TYPE", "SemanticTable.select() needs at least one column.");
    const ns = getSelectNs();
    const parsed: { readonly alias: string; readonly path?: string; readonly ex?: Ex }[] = [];
    const dotted = new Set<string>();
    for (const [alias, val] of rawEntries) {
      ident(alias);
      if (typeof val === "string") {
        if (!val) fail("E-TYPE", `SemanticTable.select() entry ${JSON.stringify(alias)} must be a non-empty column or path name.`);
        if (val.includes(".")) dotted.add(val);
        else if (entry.dimensions.has(val)) collectDottedFromNode(entry.dimensions.get(val)!.node, entry.frame.c, dotted);
        parsed.push({ alias, path: val });
      } else {
        const resolved = resolveDeferred(val, ns);
        if (!isEx(resolved)) fail("E-TYPE", `SemanticTable.select() entry ${JSON.stringify(alias)} must be a column name or row expression.`);
        if (resolved.grain !== "row") fail("E-COMBO", `SemanticTable.select() entry ${JSON.stringify(alias)} must be a row expression.`);
        collectDottedFromExNode(resolved.node, dotted);
        parsed.push({ alias, ex: resolved });
      }
    }
    const preparedWhere = prepareSelectWhere(opts.where, dotted);
    const ctx = expandRelations(internals, entry, entry.frame, [...dotted], opts.recordedAt);
    let preFilterNs: Readonly<Record<string, Ex>> | undefined;
    const filtered = applyPreparedWhere(ctx, () => (preFilterNs ??= buildFullReplayNs(ctx, ctx.frame)), preparedWhere);
    const fullNs = filtered === ctx.frame && preFilterNs ? preFilterNs : buildFullReplayNs(ctx, filtered);
    const selRecord: Record<string, Ex> = Object.create(null);
    for (const item of parsed) {
      selRecord[item.alias] = item.path !== undefined ? ctx.resolvePath(item.path, filtered) : replayNode(item.ex!.node, fullNs, modelFrames);
    }
    return applyPostSelect(filtered.select(selRecord), opts);
  }

  // Form 3 (array) & Form 4 (variadic): `select(["col", ...], options?)` or `select("col", "dim", "rel.col", options?)`
  let nameArgs: unknown[];
  let rawOpts: unknown;
  if (Array.isArray(args[0])) {
    atMost("SemanticTable.select with a column list", 2, args.length);
    nameArgs = args[0];
    rawOpts = args[1];
  } else {
    nameArgs = args;
    if (args.length >= 2) {
      const last = args[args.length - 1];
      if (last === undefined) {
        nameArgs = args.slice(0, -1);
      } else if (isPlainRecord(last)) {
        rawOpts = last;
        nameArgs = args.slice(0, -1);
      }
    }
  }
  const opts = parseSelectOptions(rawOpts);
  if (!nameArgs.length) fail("E-TYPE", "SemanticTable.select() needs at least one column.");

  const names: string[] = [];
  const seen = new Set<string>();
  const dotted = new Set<string>();
  let needsComputed = false;
  for (const rawName of nameArgs) {
    if (typeof rawName !== "string" || !rawName) {
      fail("E-TYPE", "SemanticTable.select() takes column names, a projection record, or a projection callback.");
    }
    if (seen.has(rawName)) fail("E-DUPCOL", `SemanticTable.select() names ${JSON.stringify(rawName)} twice.`);
    seen.add(rawName);
    names.push(rawName);
    if (rawName.includes(".")) {
      dotted.add(rawName);
      needsComputed = true;
    } else if (entry.dimensions.has(rawName)) {
      collectDottedFromNode(entry.dimensions.get(rawName)!.node, entry.frame.c, dotted);
      needsComputed = true;
    }
  }
  const preparedWhere = prepareSelectWhere(opts.where, dotted);
  if (!needsComputed && !dotted.size && !preparedWhere.length) {
    return applyPostSelect(entry.frame.select(...names), opts);
  }
  const ctx = expandRelations(internals, entry, entry.frame, [...dotted], opts.recordedAt);
  let preFilterNs: Readonly<Record<string, Ex>> | undefined;
  const filtered = applyPreparedWhere(ctx, () => (preFilterNs ??= buildFullReplayNs(ctx, ctx.frame)), preparedWhere);
  if (!needsComputed) {
    return applyPostSelect(filtered.select(...names), opts);
  }
  const selRecord: Record<string, Ex> = Object.create(null);
  for (const name of names) selRecord[name] = ctx.resolvePath(name, filtered);
  return applyPostSelect(filtered.select(selRecord), opts);
}

// ---- createModel() & semanticOverlay() -----------------------------------------------------

function isMeasureDefObj(v: unknown): v is Record<string, unknown> {
  return isPlainRecord(v) && "expr" in v;
}

function isDimensionDefObj(v: unknown): v is Record<string, unknown> {
  return isPlainRecord(v) && "expr" in v;
}

const TABLE_DEF_KEYS = /* @__PURE__ */ new Set(["measures", "dimensions", "relations", "unique", "roles"]);

const ROLE_KEYS = [
  "entityKeys",
  "eventTime",
  "tieBreakSeq",
  "validInterval",
  "knownAt",
  "recordedAt",
  "assumedLag",
  "measures",
  "dimensions",
  "identifiers",
  "lateness",
  "appendOnly",
  "uniqueOrder",
  "uniqueKeys",
  "concordance",
  "assumptions",
] as const;
const TIMED_ROLE_KEYS = /* @__PURE__ */ new Set<string>(["tieBreakSeq", "assumedLag", "lateness", "uniqueOrder"]);
const IDENTIFY_ROLE_KEYS = /* @__PURE__ */ new Set<string>(["tieBreakSeq", "uniqueOrder", "uniqueKeys"]);

function mergeDeclaredRoles(base: Roles | undefined, over: Roles): Roles {
  if (!base) return over;
  const out: Record<string, unknown> = {};
  const eventTimeReplaced = over.eventTime !== undefined && base.eventTime !== undefined && over.eventTime !== base.eventTime;
  const entityKeysReplaced =
    over.entityKeys !== undefined &&
    base.entityKeys !== undefined &&
    canonicalText(over.entityKeys) !== canonicalText(base.entityKeys);
  for (const key of ROLE_KEYS) {
    const bv = base[key];
    const ov = over[key];
    if (key === "measures" || key === "dimensions" || key === "identifiers") {
      if (bv === undefined && ov === undefined) continue;
      const merged = new Map<string, unknown>((bv as readonly (readonly [string, unknown])[] | undefined) ?? []);
      for (const [col, val] of (ov as readonly (readonly [string, unknown])[] | undefined) ?? []) {
        merged.set(col, val);
      }
      out[key] = Object.freeze([...merged].map(([c, v]) => Object.freeze([c, v] as const)));
    } else if (key === "assumptions") {
      if (bv === undefined && ov === undefined) continue;
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const claim of [...((bv as readonly string[] | undefined) ?? []), ...((ov as readonly string[] | undefined) ?? [])]) {
        if (!seen.has(claim)) {
          seen.add(claim);
          merged.push(claim);
        }
      }
      out[key] = Object.freeze(merged);
    } else if (ov !== undefined) {
      out[key] = ov;
    } else if (bv !== undefined) {
      if (eventTimeReplaced && TIMED_ROLE_KEYS.has(key)) continue;
      if (entityKeysReplaced && IDENTIFY_ROLE_KEYS.has(key)) continue;
      out[key] = bv;
    }
  }
  return Object.freeze(out) as Roles;
}

function buildInternals(source: unknown, overlay?: unknown): ModelInternals {
  const baseInternals = source !== null && typeof source === "object" ? MODELS.get(source) : undefined;
  const isCatalog = !baseInternals && source !== null && typeof source === "object" && "db" in source && "catalogVersion" in source;
  let effectiveSource = source;
  let effectiveOverlay = overlay;
  if (!baseInternals && !isCatalog && isFrame(source)) {
    effectiveSource = { default: { table: source } };
    if (overlay !== undefined) {
      given(overlay, "createModel(frame, tableDef)", "measures", "dimensions", "relations", "unique", "roles");
      effectiveOverlay = { default: { table: overlay } };
    }
  }
  const dbMap: Record<string, Record<string, unknown>> = baseInternals
    ? (() => {
        const m: Record<string, Record<string, unknown>> = Object.create(null);
        for (const e of baseInternals.ordered) (m[e.database] ??= Object.create(null))[e.table] = e.frame;
        return m;
      })()
    : ((isCatalog ? (effectiveSource as { db: Record<string, Record<string, unknown>> }).db : effectiveSource) as Record<string, Record<string, unknown>>);
  if (dbMap === null || typeof dbMap !== "object" || Array.isArray(dbMap)) {
    fail("E-TYPE", "createModel() takes a Catalog, a SemanticModel, a single Frame, or a { database: { table: Frame } } map.", {
      suggestion: "Pass a catalog from catalog(), a SemanticModel, a Frame, or { [database]: { [table]: frame } }.",
    });
  }
  overlay = effectiveOverlay;

  // Index known databases and tables first so flat overlay/source mistakes get exact actionable hints.
  const knownDbs = new Set<string>();
  const tablesByName = new Map<string, string[]>();
  let exampleDb = "mydb";
  let exampleTable = "mytable";
  let haveExample = false;
  for (const [dbName, tablesObj] of Object.entries(dbMap)) {
    if (isFrame(tablesObj)) {
      fail("E-TYPE", `createModel() source key ${JSON.stringify(dbName)} is a Frame directly instead of a { table: Frame } map.`, {
        suggestion: `Wrap tables under a database key, e.g. createModel({ mydb: { ${dbName}: frame } }).`,
      });
    }
    if (tablesObj === null || typeof tablesObj !== "object") continue;
    knownDbs.add(dbName);
    for (const [tName] of Object.entries(tablesObj)) {
      if (!haveExample) {
        exampleDb = dbName;
        exampleTable = tName;
        haveExample = true;
      }
      const owners = tablesByName.get(tName);
      if (owners) owners.push(dbName);
      else tablesByName.set(tName, [dbName]);
    }
  }

  // Gather snapshot-stored semantics if `source` came from `catalog(snapshot)`.
  const snapByKey = new Map<string, { measures?: readonly NamedMeasure[]; dimensions?: readonly NamedDimension[]; relations?: readonly TableRelation[]; unique?: readonly (readonly string[])[] }>();
  if (!baseInternals) {
    for (const t of catalogSemantics(source) ?? []) snapByKey.set(tableKey(t.database, t.table), t);
  }

  // Normalize overlay: supports { [db]: { [table]: TableSemanticDef } }.
  const overMap = new Map<string, TableSemanticDef<any>>();
  if (overlay !== undefined) {
    for (const [dbName, tablesObj] of plainEntries(overlay, "ModelOverlay")) {
      if (tablesObj === undefined) continue;
      if (!knownDbs.has(dbName)) {
        if (TABLE_DEF_KEYS.has(dbName)) {
          fail("E-TYPE", `ModelOverlay must be nested by { [database]: { [table]: { measures, dimensions, relations, unique, roles } } }, not a flat overlay with top-level key ${JSON.stringify(dbName)}.`, {
            suggestion: `Nest under database and table name, e.g. { ${JSON.stringify(exampleDb)}: { ${JSON.stringify(exampleTable)}: { ${dbName}: ... } } }.`,
          });
        }
        const dot = dbName.indexOf(".");
        if (dot > 0 && dot < dbName.length - 1 && dbName.indexOf(".", dot + 1) === -1) {
          const d = dbName.slice(0, dot);
          const t = dbName.slice(dot + 1);
          if (knownDbs.has(d) && tablesByName.get(t)?.includes(d)) {
            fail("E-TYPE", `ModelOverlay key ${JSON.stringify(dbName)} uses dotted "database.table" syntax instead of nested { [database]: { [table]: ... } }.`, {
              suggestion: `Nest as { ${JSON.stringify(d)}: { ${JSON.stringify(t)}: { ... } } }.`,
            });
          }
        }
        const ownerDbs = tablesByName.get(dbName);
        if (ownerDbs?.length) {
          const hintDb = ownerDbs[0]!;
          fail("E-TYPE", `ModelOverlay must be nested by { [database]: { [table]: ... } }; top-level key ${JSON.stringify(dbName)} is a table in database ${JSON.stringify(hintDb)}, not a database.`, {
            suggestion: `Wrap it under the database key: { ${JSON.stringify(hintDb)}: { ${JSON.stringify(dbName)}: { ... } } }.`,
          });
        }
        if (isPlainRecord(tablesObj)) {
          const innerKeys = Object.keys(tablesObj);
          if (innerKeys.length > 0 && innerKeys.every((k) => TABLE_DEF_KEYS.has(k))) {
            fail("E-TYPE", `ModelOverlay must be nested by { [database]: { [table]: { measures, dimensions, relations, unique, roles } } }; top-level key ${JSON.stringify(dbName)} looks like a table definition rather than a database map.`, {
              suggestion: `Wrap table definitions under their database name, e.g. { ${JSON.stringify(exampleDb)}: { ${JSON.stringify(dbName)}: { ... } } }.`,
            });
          }
        }
      }
      for (const [tName, def] of plainEntries(tablesObj, `ModelOverlay.${dbName}`)) {
        if (def === undefined) continue;
        given(def, `ModelOverlay.${dbName}.${tName}`, "measures", "dimensions", "relations", "unique", "roles");
        overMap.set(tableKey(dbName, tName), def as TableSemanticDef<any>);
      }
    }
  }

  interface DraftEntry {
    readonly database: string;
    readonly table: string;
    readonly key: string;
    readonly frame: Fr;
    readonly measures: Map<string, StoredMeasure>;
    readonly dimensions: Map<string, StoredDimension>;
    readonly relations: Map<string, StoredRelation>;
    readonly unique?: readonly (readonly string[])[];
    readonly roles?: Roles;
    readonly baseEntry?: ModelTableEntry;
    readonly snap?: { measures?: readonly NamedMeasure[]; dimensions?: readonly NamedDimension[]; relations?: readonly TableRelation[]; unique?: readonly (readonly string[])[] };
    readonly over?: TableSemanticDef<any>;
  }

  const draftsByKey = new Map<string, DraftEntry>();
  const draftsOrdered: DraftEntry[] = [];

  // Pass 1: Build frames (roles + unique) and normalize relations across all tables.
  for (const [dbName, tablesObj] of Object.entries(dbMap)) {
    if (tablesObj === null || typeof tablesObj !== "object") continue;
    for (const [tName, rawFrame] of Object.entries(tablesObj)) {
      if (!isFrame(rawFrame)) fail("E-TYPE", `Table ${dbName}.${tName} must be a chdf Frame.`);
      const key = tableKey(dbName, tName);
      const baseEntry = baseInternals?.byKey.get(key);
      const snap = snapByKey.get(key);
      const over = overMap.get(key);

      let frame: Fr = rawFrame as Fr;
      let declaredRoles: Roles | undefined = baseEntry?.roles;
      if (over?.roles !== undefined) {
        frame = frame.withRoles(over.roles);
        const overRoles = (frame.node as Extract<PlanNode, { kind: "annotate" }>).roles;
        declaredRoles = mergeDeclaredRoles(declaredRoles, overRoles);
      }

      const uniqueList: (readonly string[])[] = [];
      const seenUnique = new Set<string>();
      const addUnique = (cols: readonly string[], applyToFrame = true): void => {
        const norm = Object.freeze(cols.map(ident));
        const sig = norm.join("\0");
        if (seenUnique.has(sig)) return;
        seenUnique.add(sig);
        uniqueList.push(norm);
        if (applyToFrame) frame = frame.expect(law.unique(...norm), { assume: true });
      };
      for (const u of baseEntry?.unique ?? []) addUnique(u, false);
      for (const u of snap?.unique ?? []) addUnique(u);
      for (const u of over?.unique ?? []) addUnique(Array.isArray(u) ? u : [u]);

      const relations = new Map<string, StoredRelation>();
      if (baseEntry) {
        for (const [rName, r] of baseEntry.relations) relations.set(rName, r);
      }
      for (const r of snap?.relations ?? []) relations.set(r.name, normalizeRelation(dbName, r.name, r, true));
      if (over?.relations) {
        for (const [rName, rDef] of plainEntries(over.relations, `relations of ${key}`)) {
          relations.set(rName, normalizeRelation(dbName, rName, rDef as RelationDef, false));
        }
      }

      const draft: DraftEntry = {
        database: dbName,
        table: tName,
        key,
        frame,
        measures: new Map(),
        dimensions: new Map(),
        relations,
        ...(uniqueList.length ? { unique: Object.freeze(uniqueList) } : {}),
        ...(declaredRoles !== undefined ? { roles: declaredRoles } : {}),
        ...(baseEntry ? { baseEntry } : {}),
        ...(snap ? { snap } : {}),
        ...(over ? { over } : {}),
      };
      draftsByKey.set(key, draft);
      draftsOrdered.push(draft);
    }
  }

  // Pass 2: Verify every overlay key matched a known table and every relation names valid tables/keys.
  const allKeys = [...draftsByKey.keys()];
  for (const key of overMap.keys()) {
    if (!draftsByKey.has(key)) {
      const near = nearest(key, allKeys);
      fail("E-NAME", `ModelOverlay names unknown table ${JSON.stringify(key)}.`, {
        suggestion: near
          ? `Did you mean ${JSON.stringify(near)}?`
          : allKeys.length
            ? `Available tables: ${allKeys.slice(0, 8).join(", ")}${allKeys.length > 8 ? ", ..." : ""}.`
            : "Check the database and table names in the model source.",
      });
    }
  }
  for (const draft of draftsOrdered) {
    for (const rel of draft.relations.values()) {
      for (const [lk] of rel.on) draft.frame.col(lk);
      const target = draftsByKey.get(tableKey(rel.targetDb, rel.targetTable));
      if (!target) fail("E-NAME", `Relation ${JSON.stringify(rel.name)} on ${draft.key} targets unknown table ${JSON.stringify(tableKey(rel.targetDb, rel.targetTable))}.`);
      for (const [, rk] of rel.on) target!.frame.col(rk);
      if (rel.kind === "asof") {
        draft.frame.col(rel.time[0]);
        target!.frame.col(rel.time[1]);
        if (Array.isArray(rel.tieBreak)) {
          for (const tb of rel.tieBreak) target!.frame.col(tb);
        }
        if (rel.recordedAt) {
          if ("left" in rel.recordedAt) draft.frame.col(rel.recordedAt.left);
          target!.frame.col(rel.recordedAt.right);
        }
      }
    }
  }

  const modelFrames = draftsOrdered.map((d) => d.frame);

  // Pass 3a: Evaluate dimensions across all tables with relation-aware namespaces.
  for (const draft of draftsOrdered) {
    const ns = buildModelNamespace(draftsByKey, draft);
    if (draft.baseEntry) {
      for (const [dName, d] of draft.baseEntry.dimensions) draft.dimensions.set(dName, d);
    }
    for (const d of draft.snap?.dimensions ?? []) {
      const ex = replayNode(d.expr as Node, ns, modelFrames);
      if (ex.grain !== "row") fail("E-COMBO", `Snapshot dimension ${JSON.stringify(d.name)} on ${draft.key} is not a row expression.`);
      draft.dimensions.set(d.name, Object.freeze({ name: d.name, node: ex.node, rt: ex.rt, ...(d.description ? { description: d.description } : {}) }));
    }
    if (draft.over?.dimensions) {
      const what = `dimensions of ${draft.key}`;
      const raw = typeof draft.over.dimensions === "function" ? call(draft.over.dimensions, what, ns) : draft.over.dimensions;
      for (const [name, val] of plainEntries(raw, what)) {
        ident(name);
        let rawExpr: unknown = val;
        let description: string | undefined;
        if (isDimensionDefObj(val)) {
          given(val, `${what}.${name}`, "expr", "description");
          rawExpr = val["expr"];
          if (val["description"] !== undefined) {
            if (typeof val["description"] !== "string") fail("E-TYPE", `${what}.${name}.description must be a string.`);
            description = val["description"] as string;
          }
        }
        let resolved: unknown;
        if (typeof rawExpr === "string") {
          if (rawExpr in ns) {
            resolved = ns[rawExpr];
          } else {
            const near = nearest(rawExpr, Object.keys(ns));
            fail(
              "E-NAME",
              `${what} entry ${JSON.stringify(name)} references unknown column or relation path ${JSON.stringify(rawExpr)}.`,
              near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {},
            );
          }
        } else if (typeof rawExpr === "function") {
          resolved = call(rawExpr as (r: unknown) => unknown, `${what}.${name}`, ns);
        } else {
          resolved = resolveDeferred(rawExpr, draft.frame.cols.length ? ns : undefined);
        }
        if (!isEx(resolved)) fail("E-TYPE", `${what} entry ${JSON.stringify(name)} must be an expression.`);
        if (resolved.grain !== "row") fail("E-COMBO", `${what} entry ${JSON.stringify(name)} must be a row expression.`);
        draft.dimensions.set(
          name,
          Object.freeze({ name, node: resolved.node, rt: resolved.rt, ...(description !== undefined ? { description } : {}) }),
        );
      }
    }
  }

  // Pass 3b: Evaluate base & derived measures across all tables (supporting cross-relation columns, related dimensions, metadata, roles, and cycle detection).
  for (const draft of draftsOrdered) {
    const ns = buildModelNamespace(draftsByKey, draft);
    interface PendingDerived {
      readonly name: string;
      readonly snapNode?: Node;
      readonly rawExpr?: unknown;
      readonly description?: string;
      readonly unit?: string;
      readonly role?: Measure;
      deps?: readonly string[];
    }
    const pendingDerived = new Map<string, PendingDerived>();

    if (draft.baseEntry) {
      for (const [mName, bm] of draft.baseEntry.measures) {
        if (bm.kind === "derived") {
          pendingDerived.set(mName, {
            name: mName,
            snapNode: bm.node,
            ...(bm.description !== undefined ? { description: bm.description } : {}),
            ...(bm.unit !== undefined ? { unit: bm.unit } : {}),
            ...(bm.role !== undefined ? { role: bm.role } : {}),
          });
        } else {
          draft.measures.set(mName, bm);
        }
      }
    }

    for (const m of draft.snap?.measures ?? []) {
      if (m.kind === "derived") {
        pendingDerived.set(m.name, {
          name: m.name,
          snapNode: m.expr as Node,
          ...(m.description ? { description: m.description } : {}),
          ...(m.unit ? { unit: m.unit } : {}),
          ...(m.role ? { role: m.role } : {}),
        });
      } else {
        const ex = replayNode(m.expr as Node, ns, modelFrames);
        if (ex.grain !== "agg") fail("E-COMBO", `Snapshot measure ${JSON.stringify(m.name)} on ${draft.key} is not a reduction.`);
        draft.measures.set(
          m.name,
          Object.freeze({
            name: m.name,
            kind: "base" as const,
            node: ex.node,
            rt: ex.rt,
            ...(m.description ? { description: m.description } : {}),
            ...(m.unit ? { unit: m.unit } : {}),
            ...(m.role ? { role: m.role } : {}),
          }),
        );
      }
    }

    if (draft.over?.measures) {
      const what = `measures of ${draft.key}`;
      const raw = typeof draft.over.measures === "function" ? call(draft.over.measures, what, ns) : draft.over.measures;
      for (const [name, val] of plainEntries(raw, what)) {
        ident(name);
        if (isMeasureDefObj(val)) {
          given(val, `${what}.${name}`, "kind", "expr", "description", "unit", "role");
          const kind = (val["kind"] ?? "base") as string;
          if (kind !== "base" && kind !== "derived") fail("E-TYPE", `${what} entry ${JSON.stringify(name)} has invalid kind ${JSON.stringify(kind)}.`);
          const description = val["description"] !== undefined ? (typeof val["description"] === "string" ? val["description"] : fail("E-TYPE", `${what}.${name}.description must be a string.`)) : undefined;
          const unit = val["unit"] !== undefined ? (typeof val["unit"] === "string" ? val["unit"] : fail("E-TYPE", `${what}.${name}.unit must be a string.`)) : undefined;
          const role = val["role"] !== undefined ? validateMeasureRole(val["role"], `${what}.${name}`) : undefined;
          if (kind === "derived") {
            draft.measures.delete(name); // overlay overrides any snapshot/base measure of same name
            pendingDerived.set(name, {
              name,
              rawExpr: val["expr"],
              ...(description !== undefined ? { description } : {}),
              ...(unit !== undefined ? { unit } : {}),
              ...(role !== undefined ? { role } : {}),
            });
          } else {
            pendingDerived.delete(name);
            const rawBase = val["expr"];
            const resolved =
              typeof rawBase === "function"
                ? call(rawBase as (r: unknown) => unknown, `${what}.${name}`, ns)
                : resolveDeferred(rawBase, draft.frame.cols.length ? ns : undefined);
            if (!isEx(resolved)) fail("E-TYPE", `${what} entry ${JSON.stringify(name)} must be an expression.`);
            if (resolved.grain !== "agg") fail("E-COMBO", `${what} entry ${JSON.stringify(name)} must be a reduction.`);
            draft.measures.set(
              name,
              Object.freeze({
                name,
                kind: "base" as const,
                node: resolved.node,
                rt: resolved.rt,
                ...(description !== undefined ? { description } : {}),
                ...(unit !== undefined ? { unit } : {}),
                ...(role !== undefined ? { role } : {}),
              }),
            );
          }
        } else {
          pendingDerived.delete(name);
          const resolved =
            typeof val === "function"
              ? call(val as (r: unknown) => unknown, `${what}.${name}`, ns)
              : resolveDeferred(val, draft.frame.cols.length ? ns : undefined);
          if (!isEx(resolved)) fail("E-TYPE", `${what} entry ${JSON.stringify(name)} must be an expression.`);
          if (resolved.grain !== "agg") fail("E-COMBO", `${what} entry ${JSON.stringify(name)} must be a reduction.`);
          draft.measures.set(name, Object.freeze({ name, kind: "base" as const, node: resolved.node, rt: resolved.rt }));
        }
      }
    }

    // Resolve derived measures lazily in dependency order with exact computed RTypes and cycle detection (E-TYPE).
    if (pendingDerived.size) {
      const allMeasureNames = new Set<string>([...draft.measures.keys(), ...pendingDerived.keys()]);
      const visiting = new Set<string>();
      const stack: string[] = [];
      const typedM: Record<string, Ex> = Object.create(null);
      for (const [mName, bm] of draft.measures) {
        typedM[mName] = new Ex(Object.freeze({ kind: "col", name: mName }), "row", bm.rt, false);
      }
      const proxyTarget: Record<string, Ex> = Object.create(null);
      for (const mName of allMeasureNames) {
        proxyTarget[mName] = typedM[mName] ?? new Ex(Object.freeze({ kind: "col", name: mName }), "row", ANY, false);
      }
      const resolveDerived = (name: string): StoredMeasure => {
        const existing = draft.measures.get(name);
        if (existing) return existing;
        if (visiting.has(name)) {
          const at = stack.indexOf(name);
          const cycle = [...stack.slice(at), name];
          fail("E-TYPE", `Derived measure ${JSON.stringify(name)} on ${draft.key} has a circular dependency (${cycle.join(" -> ")}).`);
        }
        const d = pendingDerived.get(name)!;
        const what = `derived measure ${JSON.stringify(d.name)} of ${draft.key}`;
        visiting.add(name);
        stack.push(name);
        let res: unknown;
        try {
          if (d.snapNode !== undefined) {
            for (const dep of nodeCols(d.snapNode)) {
              if (!allMeasureNames.has(dep)) {
                const near = nearest(dep, [...allMeasureNames]);
                fail("E-NAME", `Derived measure ${JSON.stringify(d.name)} on ${draft.key} references unknown measure ${JSON.stringify(dep)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
              }
              resolveDerived(dep);
            }
            res = replayNode(d.snapNode, Object.freeze({ ...typedM }), modelFrames);
          } else if (typeof d.rawExpr === "function") {
            res = call(d.rawExpr as (m: any) => unknown, what, lazyM);
          } else {
            res = resolveDeferred(d.rawExpr, lazyM);
          }
        } finally {
          stack.pop();
          visiting.delete(name);
        }
        if (!isEx(res)) fail("E-TYPE", `${what} must evaluate to an expression.`);
        if (res.grain !== "row") fail("E-COMBO", `${what} must be a post-aggregation row expression over measures, not a reduction.`);
        const deps = [...nodeCols(res.node)];
        for (const dep of deps) {
          if (!allMeasureNames.has(dep)) {
            const near = nearest(dep, [...allMeasureNames]);
            fail("E-NAME", `Derived measure ${JSON.stringify(d.name)} on ${draft.key} references unknown measure ${JSON.stringify(dep)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
          }
          if (!draft.measures.has(dep)) resolveDerived(dep);
        }
        const stored: StoredMeasure = Object.freeze({
          name: d.name,
          kind: "derived" as const,
          node: res.node,
          rt: res.rt,
          deps: Object.freeze(deps),
          ...(d.description !== undefined ? { description: d.description } : {}),
          ...(d.unit !== undefined ? { unit: d.unit } : {}),
          ...(d.role !== undefined ? { role: d.role } : {}),
        });
        typedM[d.name] = new Ex(Object.freeze({ kind: "col", name: d.name }), "row", res.rt, false);
        draft.measures.set(d.name, stored);
        return stored;
      };
      const lazyM = new Proxy(proxyTarget, {
        get(_target, prop) {
          if (typeof prop !== "string" || !allMeasureNames.has(prop)) return undefined;
          if (!typedM[prop]) resolveDerived(prop);
          return typedM[prop];
        },
        has(_target, prop) {
          return typeof prop === "string" && allMeasureNames.has(prop);
        },
      });
      for (const name of pendingDerived.keys()) resolveDerived(name);
    }
  }

  const byKey = new Map<string, ModelTableEntry>();
  const byShort = new Map<string, ModelTableEntry[]>();
  const ordered: ModelTableEntry[] = [];
  for (const d of draftsOrdered) {
    const entry: ModelTableEntry = Object.freeze({
      database: d.database,
      table: d.table,
      frame: d.frame,
      measures: d.measures,
      dimensions: d.dimensions,
      relations: d.relations,
      ...(d.unique ? { unique: d.unique } : {}),
      ...(d.roles !== undefined ? { roles: d.roles } : {}),
    });
    byKey.set(d.key, entry);
    const list = byShort.get(d.table) ?? [];
    list.push(entry);
    byShort.set(d.table, list);
    ordered.push(entry);
  }

  return Object.freeze({ byKey, byShort, ordered: Object.freeze(ordered) });
}

function serializeInternals(internals: ModelInternals): readonly TableSemanticsOverlay[] {
  const out: TableSemanticsOverlay[] = [];
  for (const entry of internals.ordered) {
    if (!entry.measures.size && !entry.dimensions.size && !entry.relations.size && !entry.roles && !entry.unique?.length) continue;
    const measures: NamedMeasure[] = [...entry.measures.values()].map((m) =>
      Object.freeze({
        name: m.name,
        expr: m.node,
        ...(m.kind === "derived" ? { kind: "derived" as const, ...(m.deps?.length ? { deps: m.deps } : {}) } : {}),
        ...(m.description ? { description: m.description } : {}),
        ...(m.unit ? { unit: m.unit } : {}),
        ...(m.role ? { role: m.role } : {}),
      }),
    );
    const dimensions: NamedDimension[] = [...entry.dimensions.values()].map((d) =>
      Object.freeze({ name: d.name, expr: d.node, ...(d.description ? { description: d.description } : {}) }),
    );
    const serializeAsofRecordedAt = (rec: StoredAsofRecordedAt) => {
      if ("left" in rec) {
        return Object.freeze({ left: rec.left, right: rec.right, ...(rec.allowExact === false ? { allowExact: false } : {}) });
      }
      if (rec.cutoff !== undefined && typeof rec.cutoff !== "string") {
        return fail("E-IR", "Cannot serialize non-string recordedAt.cutoff into a snapshot overlay (use an ISO timestamp string or pass recordedAt at query time).");
      }
      return Object.freeze({
        right: rec.right,
        ...(rec.cutoff !== undefined ? { cutoff: rec.cutoff } : {}),
        ...(rec.allowExact === false ? { allowExact: false } : {}),
      });
    };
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
            ...(r.recordedAt !== undefined ? { recordedAt: serializeAsofRecordedAt(r.recordedAt) } : {}),
          })
        : Object.freeze({
            name: r.name,
            to: Object.freeze(r.targetDb === entry.database ? { table: r.targetTable } : { database: r.targetDb, table: r.targetTable }),
            on: r.on,
            ...(r.expect ? { expect: r.expect } : {}),
            ...(r.cardinality === "1:m" || r.cardinality === "m:n" ? { cardinality: r.cardinality } : {}),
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
        ...(entry.unique?.length ? { unique: entry.unique } : {}),
        ...(entry.roles ? { roles: entry.roles } : {}),
      }),
    );
  }
  return Object.freeze(out);
}

function hasDomainContent(domain: { readonly list?: unknown; readonly range?: unknown; readonly pattern?: unknown; readonly length?: unknown; readonly labels?: unknown }): boolean {
  return domain.list !== undefined || domain.range !== undefined || domain.pattern !== undefined || domain.length !== undefined || domain.labels !== undefined;
}

function computeCompareDeltaTypeText(rt: RType): string | undefined {
  if (!isNumeric(rt) || !rt.text) return undefined;
  try {
    const currEx = new Ex(Object.freeze({ kind: "col", name: "_c" }), "row", rt, false);
    const prevEx = new Ex(Object.freeze({ kind: "col", name: "_p" }), "row", nullable(rt, true), false);
    return currEx.sub(prevEx).rt.text || undefined;
  } catch {
    return undefined;
  }
}

function deepFreezeDtype<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) deepFreezeDtype(v[i]);
    return Object.freeze(v);
  }
  for (const val of Object.values(v as Record<string, unknown>)) deepFreezeDtype(val);
  return Object.freeze(v);
}

function rtTypeText(rt: RType): string {
  if (!rt.text) return "";
  return rt.nullable && rt.kind !== "opaque" && !rt.text.startsWith("Nullable(") ? `Nullable(${rt.text})` : rt.text;
}

function describeInternals(internals: ModelInternals): ModelDescription {
  const hints = new Map<string, ModelTableSchemaHint>();
  const desc: ModelDescription = Object.freeze({
    tables: Object.freeze(
      internals.ordered.map((e) => {
        const info = e.frame.info();
        const src = info.sources?.find((s) => s.database === e.database && s.table === e.table);
        const frameRoles = e.frame.roles().roles;
        const roleByCol = new Map(frameRoles.measures ?? []);
        const columnMeta = Object.freeze(
          info.fields.map((f) => {
            const colDtype = f.dtype ?? (f.typeText ? deepFreezeDtype(parseDtype(f.typeText)) : undefined);
            const colMeasureRole = roleByCol.get(f.name);
            return Object.freeze({
              name: f.name,
              ...(f.typeText !== undefined ? { typeText: f.typeText } : {}),
              ...(colDtype !== undefined ? { dtype: colDtype } : {}),
              ...(f.nullable !== undefined ? { nullable: f.nullable } : {}),
              ...(f.roles.length ? { roles: f.roles } : {}),
              ...(colMeasureRole && colMeasureRole.kind !== "none" ? { measureRole: colMeasureRole } : {}),
              ...(hasDomainContent(f.domain) ? { domain: f.domain } : {}),
              ...(f.comment !== undefined ? { comment: f.comment } : {}),
              ...(f.identifierScheme !== undefined ? { identifierScheme: f.identifierScheme } : {}),
            });
          }),
        );

        const measureHints = new Map<string, ModelMeasureSchemaHint>();
        for (const m of e.measures.values()) {
          const deltaTypeText = computeCompareDeltaTypeText(m.rt);
          measureHints.set(m.name, {
            typeText: m.rt.text,
            nullable: m.rt.nullable,
            numeric: isNumeric(m.rt),
            ...(deltaTypeText !== undefined ? { deltaTypeText } : {}),
          });
        }
        const dimHints = new Map<string, ModelDimSchemaHint>();
        for (const d of e.dimensions.values()) {
          dimHints.set(d.name, { typeText: d.rt.text, nullable: d.rt.nullable });
        }
        const relHowHints = new Map<string, "left" | "inner">();
        for (const r of e.relations.values()) {
          relHowHints.set(r.name, r.how);
        }
        const rollupRoleHints = new Map<string, ModelRollupSchemaHint>();
        for (const [colName, role] of roleByCol) {
          if (!(colName in e.frame.c)) continue;
          const baseRt = e.frame.c[colName]!.rt;
          if (role.kind === "additive") {
            const rollable = isNumeric(baseRt) || baseRt.kind === "bool" || baseRt.kind === "any";
            const outRt = rollable && baseRt.kind !== "any" ? sumType(baseRt) : baseRt;
            const deltaTypeText = computeCompareDeltaTypeText(outRt);
            rollupRoleHints.set(colName, {
              typeText: outRt.text,
              nullable: outRt.nullable,
              numeric: isNumeric(outRt),
              ...(deltaTypeText !== undefined ? { deltaTypeText } : {}),
              rollable,
            });
          } else if (role.kind === "ratio") {
            const hasDen = role.denominator in e.frame.c;
            const hasNum = role.numerator in e.frame.c;
            let outRt: RType = nullable(t.Float64.rt, true);
            if (hasNum && hasDen) {
              try {
                outRt = e.frame.col(role.numerator).sum().div(e.frame.col(role.denominator).sum()).rt;
              } catch {
                outRt = nullable(t.Float64.rt, true);
              }
            }
            const deltaTypeText = computeCompareDeltaTypeText(outRt);
            rollupRoleHints.set(colName, {
              typeText: outRt.text,
              nullable: true,
              numeric: isNumeric(outRt),
              ...(deltaTypeText !== undefined ? { deltaTypeText } : {}),
              rollable: hasDen,
            });
          } else if (role.kind === "snapshot") {
            const widened = isNumeric(baseRt) ? sumType(baseRt) : baseRt;
            const outRt = nullable(widened, true);
            const deltaTypeText = computeCompareDeltaTypeText(outRt);
            rollupRoleHints.set(colName, {
              typeText: outRt.text,
              nullable: true,
              numeric: isNumeric(outRt),
              ...(deltaTypeText !== undefined ? { deltaTypeText } : {}),
              rollable: true,
            });
          } else {
            rollupRoleHints.set(colName, {
              typeText: baseRt.text,
              nullable: baseRt.nullable,
              numeric: isNumeric(baseRt),
              rollable: false,
            });
          }
        }
        hints.set(tableKey(e.database, e.table), {
          ...(frameRoles.eventTime !== undefined ? { eventTime: frameRoles.eventTime } : {}),
          measures: measureHints,
          dimensions: dimHints,
          relationHow: relHowHints,
          rollupRoles: rollupRoleHints,
        });

        return Object.freeze({
          database: e.database,
          table: e.table,
          columns: Object.freeze(e.frame.cols.map((c) => c.name)),
          columnMeta,
          ...(Object.keys(frameRoles).length ? { roles: frameRoles } : {}),
          ...(src?.isView ? { isView: true } : {}),
          ...(src?.viewKind !== undefined ? { viewKind: src.viewKind } : {}),
          ...(src?.rmvSourceView !== undefined ? { rmvSourceView: src.rmvSourceView } : {}),
          measures: Object.freeze(
            [...e.measures.values()].map((m) => {
              const inferredRole =
                m.role ??
                (m.kind === "base" && m.node.kind === "agg" && m.node.args[0]?.kind === "col"
                  ? roleByCol.get(m.node.args[0].name)
                  : undefined);
              const mTypeText = rtTypeText(m.rt);
              return Object.freeze({
                name: m.name,
                kind: m.kind,
                ...(mTypeText ? { typeText: mTypeText, dtype: deepFreezeDtype(parseDtype(mTypeText)), nullable: m.rt.nullable } : {}),
                ...(m.description ? { description: m.description } : {}),
                ...(m.unit ? { unit: m.unit } : {}),
                ...(inferredRole ? { role: inferredRole } : {}),
              });
            }),
          ),
          dimensions: Object.freeze(
            [...e.dimensions.values()].map((d) => {
              const dTypeText = rtTypeText(d.rt);
              return Object.freeze({
                name: d.name,
                ...(dTypeText ? { typeText: dTypeText, dtype: deepFreezeDtype(parseDtype(dTypeText)), nullable: d.rt.nullable } : {}),
                ...(d.description ? { description: d.description } : {}),
              });
            }),
          ),
          relations: Object.freeze(
            [...e.relations.values()].map((r) =>
              r.kind === "asof"
                ? Object.freeze({ name: r.name, to: tableKey(r.targetDb, r.targetTable), kind: "asof" as const })
                : Object.freeze({
                    name: r.name,
                    to: tableKey(r.targetDb, r.targetTable),
                    ...(r.expect ? { expect: r.expect } : {}),
                    ...(r.cardinality ? { cardinality: r.cardinality } : {}),
                  }),
            ),
          ),
        });
      }),
    ),
  });
  registerModelSchemaHints(desc, hints);
  return desc;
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
      select: ((...args: unknown[]) => selectImpl(internals, entry, args) as unknown as Frame<Schema>) as any,
      summarize: takes("SemanticTable.summarize", 1, (spec: SummarizeSpec<any, any, any>) => summarizeImpl(entry.frame, spec, internals, entry) as unknown as Frame<Schema>) as any,
      rollup: takes("SemanticTable.rollup", 1, (spec?: RollupSpec<any>) => rollupImpl(entry.frame, spec, internals, entry) as unknown as Frame<Schema>) as any,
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
    safeValidateRequest: takes("SemanticModel.safeValidateRequest", 2, (raw: unknown, policy?: RequestPolicy) => safeValidateRequestImpl(internals, raw, policy)),
    toJsonSchema: takes(
      "SemanticModel.toJsonSchema",
      "1 draft bigintAsString additionalProperties policy table",
      (options?: JsonSchemaOptions): QueryJsonSchema => semanticModelToJsonSchema(describeInternals(internals), options),
    ),
    requestSchema: takes(
      "SemanticModel.requestSchema",
      1,
      (policy?: RequestPolicy): ChdfStandardSchema<AnalyticalRequest, ValidatedAnalyticalRequest> => {
        const buildParamsSchema = (opts: { readonly target: string }): Record<string, unknown> => {
          const target = checkJsonSchemaTarget(opts);
          const draft = target === "draft-07" ? "draft-07" : "2020-12";
          const raw = semanticModelToJsonSchema(describeInternals(internals), {
            draft,
            ...(policy !== undefined ? { policy } : {}),
          }).parameters as unknown as Record<string, unknown>;
          return adaptSchemaForTarget(raw, target);
        };
        const std = makeStandardProps<AnalyticalRequest, ValidatedAnalyticalRequest>(
          (raw: unknown) => {
            const res = safeValidateRequestImpl(internals, raw, policy);
            if (res.ok) return { value: res.value };
            const issues: StandardSchemaV1Issue[] = res.errors.map((err) => {
              const parts = err.path
                ? err.path
                    .split(/\.|\[(\d+)\]/)
                    .filter((seg): seg is string => Boolean(seg))
                    .map((seg) => (/^\d+$/.test(seg) ? Number(seg) : seg))
                : [];
              return parts.length ? { message: err.message, path: parts } : { message: err.message };
            });
            return { issues };
          },
          buildParamsSchema,
          buildParamsSchema,
        );
        return Object.freeze({ "~standard": std });
      },
    ),
    describe: takes("SemanticModel.describe", 0, () => describeInternals(internals)),
    toOverlay: takes("SemanticModel.toOverlay", 0, () => serializeInternals(internals)),
    withDerivedMeasures: takes("SemanticModel.withDerivedMeasures", 2, (table: unknown, build: unknown) => {
      if (typeof table !== "string") fail("E-TYPE", "SemanticModel.withDerivedMeasures() table must be a string.");
      if (typeof build !== "function") fail("E-TYPE", "SemanticModel.withDerivedMeasures() expects a callback `(m) => ({ ... })`.");
      const entry = resolveTable(internals, table as string);
      const siblingNs: Record<string, Ex> = Object.create(null);
      for (const [mName, m] of entry.measures) {
        siblingNs[mName] = new Ex(Object.freeze({ kind: "col", name: mName }), "row", m.rt, false);
      }
      const raw = call(build as (m: Record<string, Ex>) => unknown, `withDerivedMeasures(${entry.database}.${entry.table})`, Object.freeze(siblingNs));
      const derivedMeasures: Record<string, unknown> = Object.create(null);
      for (const [name, val] of plainEntries(raw, `withDerivedMeasures(${entry.database}.${entry.table})`)) {
        ident(name);
        if (typeof val === "function") {
          derivedMeasures[name] = { kind: "derived", expr: val };
        } else if (isMeasureDefObj(val)) {
          given(val, `withDerivedMeasures(${entry.database}.${entry.table}).${name}`, "expr", "description", "unit", "role");
          const exprVal = val["expr"];
          derivedMeasures[name] = {
            kind: "derived",
            expr: typeof exprVal === "function" ? exprVal : () => exprVal,
            ...(val["description"] !== undefined ? { description: val["description"] } : {}),
            ...(val["unit"] !== undefined ? { unit: val["unit"] } : {}),
            ...(val["role"] !== undefined ? { role: val["role"] } : {}),
          };
        } else {
          derivedMeasures[name] = { kind: "derived", expr: () => val };
        }
      }
      return createModelImpl(built, {
        [entry.database]: {
          [entry.table]: { measures: derivedMeasures },
        },
      });
    }),
  });
  MODELS.set(built, internals);
  return built;
}

function internalsOf(model: unknown, what: string): ModelInternals {
  const found = model !== null && typeof model === "object" ? MODELS.get(model) : undefined;
  return found ?? fail("E-TYPE", `${what} requires a SemanticModel created by createModel().`);
}

// ---- public semantic model exports (exported from `chdf`, decisions 0097, 0192) ------------

export const createModel = /* @__PURE__ */ takes("createModel", 2, createModelImpl) as unknown as typeof C.createModel;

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
}) as unknown as typeof C.summarize;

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
}) as unknown as typeof C.rollup;

export const validateRequest = /* @__PURE__ */ takes("validateRequest", 3, (model: unknown, raw: unknown, policy?: RequestPolicy): ValidatedAnalyticalRequest =>
  validateRequestImpl(internalsOf(model, "validateRequest()"), raw, policy),
) as unknown as typeof C.validateRequest;

export const safeValidateRequest = /* @__PURE__ */ takes("safeValidateRequest", 3, (model: unknown, raw: unknown, policy?: RequestPolicy): SafeValidateResult =>
  safeValidateRequestImpl(internalsOf(model, "safeValidateRequest()"), raw, policy),
) as unknown as typeof C.safeValidateRequest;

export const fromRequest = /* @__PURE__ */ takes("fromRequest", 3, (model: unknown, raw: unknown, policy?: RequestPolicy): Frame<Schema> =>
  fromRequestImpl(internalsOf(model, "fromRequest()"), raw, policy) as unknown as Frame<Schema>,
) as unknown as typeof C.fromRequest;

export const semanticOverlay = /* @__PURE__ */ takes("semanticOverlay", 2, (source: unknown, overlay: unknown): readonly TableSemanticsOverlay[] =>
  serializeInternals(buildInternals(source, overlay)),
) as unknown as typeof C.semanticOverlay;
