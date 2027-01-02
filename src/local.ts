// Local execution: full local parity over a fetched Table (§3.2, §5.7; M5 #49, decisions 0097, 0118, 0122, 0129, 0133, 0151, 0159, 0172, 0178, 0179, 0183, 0188, 0214).
//
// Runs `.c`/`.col()`, `filter`, `qualify`, `select` (names, rename/callback records, mixed items, computed projections),
// `selectMatching`, `drop`, `dropMatching`, `rename`, `renameWith`, `assign`, `assignEach`, `fillNull`, `dropNull`,
// `cast`, `explode`, `unpivot`, `sample`, `distinct`, `distinctValues`, `valueCounts`, `values`, `countBy`, `nanToNull`,
// `last`, `sortBy`, `limit`, `limitBy`, `topN`, `dedup`, `head`, `show`, `one`, `maybeOne`, `scalar`, `exists`, `count`,
// `toArrow`, `union`, `unionByName`, `latestBy`, `pipe`, `tap`, `untyped`, `typed`, `withRoles`, `roles`, `bind`, `info`,
// `ledger`, `advise`, `checkCausal`, `describe`, `expect` (`unique`/`notNull`/`between`/`in`/`matches`/`causal`),
// whole-frame `agg()`, `groupBy()` (variadic/mixed computed keys & `{ dropNull }`)`.agg()`/`.count()`/`.withTotals()`/`.withRollup()`/`.withCube()`,
// `withTotals()`, `pivot()`, `resample().agg()` (`none`/`locf`/`zero`/`linear` + `stalenessCap`), `.over()`/`.cum()`/
// `.roll()`/`shift`/`diff`/`pctChange`, `ewm()`, all 101 core built-ins, `map.at()`, `param()`/`param.optional()`,
// `relativeTime` (`ago()`/`now()` with explicit `{ now }`), `join`/`leftJoin`/`fullJoin`/`crossJoin`/`semiJoin`/`antiJoin`
// (`inner`/`left`/`full`/`semi`/`anti`/`cross` + `where` + `expect`/`validate`/`knownAt`/`recordedAt`), and `asofJoin`
// in memory over a `Table`, parity-tested against ClickHouse on the fixtures.
// Anything outside the listed subset throws `ChdfError("E-UNSUPPORTED-LOCAL", ...)`.
//
// Pure & synchronous (L10), immutable & non-thenable (L1, L2), zero runtime dependencies,
// and tree-shakeable when unused by a `chdf` consumer (§3.2, decision 0097).

import type {
  Advisory,
  AdvisoryList,
  AggRecord,
  AnyTable,
  Builtin,
  CanonicalText,
  CausalCertificate,
  ChDtype,
  ColumnStorage,
  ColumnSummary,
  Completeness,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  Duration,
  DynamicSchema,
  Field,
  FixedDuration,
  FrameInfo,
  FrameRoles,
  GeoKind,
  Ident,
  InstantValue,
  JoinCardinality,
  Law,
  LawRequirement,
  Ledger,
  LocalFrame,
  LocalFrameOptions,
  NodePath,
  Profile,
  InferredInlineSchema,
  ResultColumn,
  ResultMeta,
  RowOf,
  SampleSpec,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  Table,
  ValueItem,
  ValueList,
  WindowFunnelMode,
} from "../spec/contracts.ts";
import { BUILTIN_INFER, BUILTIN_LOCAL, commonBuiltInType } from "./builtins.ts";
import { checkCausalPlan } from "./causal.ts";
import { ident, userName } from "./classify.ts";
import { registerToLocal, type ToLocalFactory } from "./codec.ts";
import {
  civilDate,
  daysFromCivil,
  formatDecimal,
  formatDtype as dtypeToText,
  formatIpv4,
  formatIpv6Bytes,
  formatUuidBigEndian,
  geoWireDtype,
  instantISO,
  isDateValue,
  isDecimalValue,
  isInstantValue,
  isValidUtf8,
  parseDtype,
  parseIpv4,
  writeIpv6Bytes,
  writeUuidBigEndian,
} from "./dtype.ts";
import { advisoryFixFor } from "./advisory-fixes.ts";
import { ChdfError, fail, nearest, notYet } from "./errors.ts";
import { GEO_OPS, evalGeoLocal } from "./geo-ops.ts";
import {
  NO_PROOF,
  argByNonUnique,
  asofPicksUnique,
  atMostOneRow,
  boundValFromLaw,
  compareBoundVals,
  exprIsApprox,
  lawText,
  ledgerOf,
  limitByTotal,
  limitTotal,
  meets,
  parseExpectArgs,
  picksUnique,
  prove,
  type BoundVal,
  type Proof,
} from "./evidence.ts";
import {
  ASOF_JOINS,
  CARDINALITIES,
  DIRECTIONS,
  Ex,
  FILLS,
  FLAGS,
  GRANULARITIES,
  INSTANT,
  LABELS,
  NOW,
  Placeholder,
  RANKED,
  SCALAR_LIT,
  ago,
  buildAfterPredicate,
  choice,
  closed,
  count,
  isEx,
  list,
  lit,
  literal,
  natural,
  noNaN,
  nodeType,
  relativeDate,
  resolveDeferred,
  row as assertRow,
  serverCall,
  sortKey,
  stringTest,
  withOrder,
  type FormulaScope,
  type Node,
  type SortKey,
} from "./expr.ts";
import { isColSelector, resolveColSelector } from "./cols.ts";
import { DENO_INSPECT, INSPECT, JUPYTER_DISPLAY, branchPathOf, dedupeAdvisories, formatAdvisories, formatProfile, formatTablePreview, formatValueList, jupyterBundle } from "./format.ts";
import { JOINED, within } from "./formula.ts";
import { describeInferred } from "./infer.ts";
import { domainOf, rolesOf, said, tabled } from "./info.ts";
import { parseTypeSpec, readRoles } from "./load.ts";
import { canonicalText, type Bucket, type Named, type PlanNode } from "./plan.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  decodeUtf8Slice,
  isValidBit,
  readWide,
  unwrapDtype,
  type ColumnInit,
} from "./result.ts";
import { walkExpr } from "./rewrite.ts";
import { NONE, derivedRoleAdvisories, incoherent, isWithTotalsUnion, named, report, roleDropNote, step, type Facts } from "./roles.ts";
import { isTypeSpec, resolveSchemaSpec, rowsToTable } from "./rows.ts";
import {
  localFrameData,
  localSubquery,
  registerLocalFrameData,
  registerLocalSubquery,
  registerSubqueryFrame,
  registerTableRTypes,
  registerTableSemantics,
  subqueryFrame,
  tableRTypes,
  tableSemantics,
  unwrapLocalFrame,
} from "./semantics.ts";
import { keep, slotType, sourceKey, type Col } from "./sql.ts";
import { atMost, given, isPlainObject, strict } from "./takes.ts";
import {
  ANY,
  BOOL,
  DAY,
  FLOAT,
  absoluteType,
  arithmeticType,
  bucketRt,
  castOneSide,
  comparable,
  enumOf,
  fullKeyType,
  laterClockType,
  negatedType,
  nullable,
  powerType,
  quotientType,
  resolveUnionSchema,
  t,
  temporalCastRefusal,
  tupleHasNullable,
  tzName,
  unionColType,
  type RType,
  type TypeSpecImpl,
} from "./types.ts";
import { canonical, duration, fixedDuration, parseSample } from "./value.ts";
import { JOIN_LOCAL_OPTS, dispatchJoinLocal, resolveLocalJoinInput } from "./external.ts";

export type { LocalFrame };

function assertAgg(value: unknown, what: string): Ex {
  if (!(value instanceof Ex) || value.grain !== "agg") {
    fail("E-COMBO", `${what} must be an aggregate expression.`);
  }
  return value;
}

function localColName(name: unknown, what: string): string {
  if (typeof name !== "string" || name.length === 0 || name.includes("\0")) {
    fail("E-NAME", `${what} column name must be a non-empty string without NUL bytes.`);
  }
  return name;
}

// ---- Supported subset guards (§5.7) ----------------------------------------

const ALLOWED_KERNELS = /* @__PURE__ */ new Set([
  "count",
  "sum",
  "min",
  "max",
  "mean",
  "nunique",
  "median",
  "quantile",
  "quantiles",
  "topK",
  "windowFunnel",
  "first",
  "last",
  "argMax",
  "argMin",
  "groupArray",
  "groupUniqArray",
  "stringAgg",
  "any",
  "anyLast",
  "std",
  "var",
  "cov",
  "corr",
  "wavg",
  "ewm",
  "rowNumber",
  "rank",
  "denseRank",
  "ntile",
  "percentRank",
  "cumeDist",
  "nthValue",
]);

const RANKED_KERNELS = /* @__PURE__ */ new Set([
  "rowNumber",
  "rank",
  "denseRank",
  "ntile",
  "percentRank",
  "cumeDist",
  "nthValue",
]);

const unsupported = (detail: string): never =>
  fail(
    "E-UNSUPPORTED-LOCAL",
    `${detail} Local execution covers .c/.col(), filter, qualify, select, selectMatching, drop, dropMatching, rename, renameWith, assign, assignEach, fillNull, dropNull, cast, explode, unpivot, sample, distinct, distinctValues, valueCounts, values, countBy, nanToNull, last, sortBy, limit, limitBy, topN, dedup, head, show, one, maybeOne, scalar, exists, count, toArrow, union, unionByName, latestBy, pipe, tap, untyped, typed, withRoles, roles, bind, info, ledger, advise, checkCausal, describe, expect (unique/notNull/between/in/matches/causal), agg, groupBy().agg()/count()/withTotals()/withRollup()/withCube(), withTotals, pivot, resample().agg(), over/cum/roll/shift windows, ewm, quantiles, topK, windowFunnel, all 101 core built-ins, map.at, param/param.optional, relativeTime (with explicit { now }), join/leftJoin/fullJoin/crossJoin/semiJoin/antiJoin (inner, left, full, semi, anti, cross, where, expect, validate, knownAt, recordedAt), and asofJoin.`,
    { suggestion: "Run this operation on the server instead of toLocal()." },
  );

function refuseTemporalCast(fromText: string, toText: string, reason: string): never {
  return notYet(`Compiling a cast to ${toText} from ${fromText}`, reason);
}

function checkTemporalCasts(
  node: Node,
  cols: readonly LocalCol[],
  varRts?: ReadonlyMap<string, RType>,
  rightCols?: readonly LocalCol[],
): void {
  const walk = (n: Node, v?: ReadonlyMap<string, RType>): void => {
    switch (n.kind) {
      case "cast": {
        const argRt = inferNodeRt(n.arg, cols, v, rightCols);
        const targetRt = rtOfTypeText(n.to);
        if ((argRt.kind === "date" || argRt.kind === "time") && (targetRt.kind === "date" || targetRt.kind === "time")) {
          const reason = temporalCastRefusal(argRt, targetRt);
          if (reason) return refuseTemporalCast(argRt.text, n.to, reason);
        }
        walk(n.arg, v);
        return;
      }
      case "unary":
      case "as":
        walk(n.arg, v);
        return;
      case "bin":
        walk(n.lhs, v);
        walk(n.rhs, v);
        return;
      case "decimalDiv":
        walk(n.num, v);
        walk(n.den, v);
        return;
      case "in":
        walk(n.arg, v);
        for (const val of n.values) walk(val, v);
        return;
      case "inSubquery":
        walk(n.arg, v);
        return;
      case "case":
        for (const [w, th] of n.branches) {
          walk(w, v);
          walk(th, v);
        }
        if (n.otherwise) walk(n.otherwise, v);
        return;
      case "at":
        walk(n.base, v);
        walk(n.key, v);
        return;
      case "builtin":
        for (let i = 0; i < n.args.length; i++) {
          const arg = n.args[i]!;
          if (i === 1 && arg.kind === "lambda" && (n.name === "arr.map" || n.name === "arr.filter" || n.name === "arr.exists" || n.name === "arr.all")) {
            const arrRt = inferNodeRt(n.args[0]!, cols, v, rightCols);
            const next = new Map(v);
            if (arg.params[0] !== undefined) next.set(arg.params[0], arrRt.item ?? ANY);
            walk(arg.body, next);
          } else {
            walk(arg, v);
          }
        }
        return;
      case "geo":
        for (const arg of n.args) walk(arg, v);
        return;
      case "lambda":
        walk(n.body, v);
        return;
      case "agg":
        for (const arg of n.args) walk(arg, v);
        if (n.where) walk(n.where, v);
        return;
      case "shift":
        walk(n.arg, v);
        for (const b of n.by) walk(b, v);
        for (const k of n.orderBy) walk(k.expr, v);
        return;
      case "window":
        for (const b of n.scope.by) walk(b, v);
        if (n.scope.kind === "cum") for (const k of n.scope.orderBy) walk(k.expr, v);
        else if (n.scope.kind === "roll") {
          if (n.scope.frame.kind === "rows") for (const k of n.scope.frame.orderBy) walk(k.expr, v);
          else walk(n.scope.frame.on, v);
        }
        walk(n.body, v);
        return;
    }
  };
  walk(node, varRts);
}

function validateNode(
  node: Node,
  allowAgg: boolean,
  allowWindow = false,
  windowKind?: "over" | "cum" | "roll",
  criterion = false,
): void {
  switch (node.kind) {
    case "col":
    case "lit":
    case "var":
    case "relativeTime":
      return;
    case "param":
      if (node.optional && !criterion) {
        fail("E-PARAM", `Optional parameter ${JSON.stringify(node.name)} can only be used inside a filter predicate that can be omitted (S26).`);
      }
      return;
    case "unary":
      validateNode(node.arg, allowAgg, allowWindow, windowKind, criterion);
      return;
    case "bin":
      validateNode(node.lhs, allowAgg, allowWindow, windowKind, criterion);
      validateNode(node.rhs, allowAgg, allowWindow, windowKind, criterion);
      return;
    case "decimalDiv":
      validateNode(node.num, allowAgg, allowWindow, windowKind, criterion);
      validateNode(node.den, allowAgg, allowWindow, windowKind, criterion);
      return;
    case "in":
      validateNode(node.arg, allowAgg, allowWindow, windowKind, criterion);
      for (const v of node.values) validateNode(v, allowAgg, allowWindow, windowKind, criterion);
      return;
    case "case":
      for (const [w, th] of node.branches) {
        validateNode(w, allowAgg, allowWindow, windowKind, false);
        validateNode(th, allowAgg, allowWindow, windowKind, criterion);
      }
      if (node.otherwise) validateNode(node.otherwise, allowAgg, allowWindow, windowKind, criterion);
      return;
    case "cast":
    case "as":
      validateNode(node.arg, allowAgg, allowWindow, windowKind, criterion);
      return;
    case "at":
      validateNode(node.base, allowAgg, allowWindow, windowKind, criterion);
      validateNode(node.key, allowAgg, allowWindow, windowKind, false);
      return;
    case "lambda":
      validateNode(node.body, allowAgg, allowWindow, windowKind, false);
      return;
    case "builtin": {
      const entry = BUILTIN_LOCAL[node.name as Builtin];
      if (!entry?.supported) unsupported(entry?.reason ?? `Built-in ${JSON.stringify(node.name)} is not supported in toLocal().`);
      for (const arg of node.args) validateNode(arg, allowAgg, allowWindow, windowKind, criterion);
      return;
    }
    case "geo":
      for (const arg of node.args) validateNode(arg, allowAgg, allowWindow, windowKind, false);
      return;
    case "call":
      if (node.fn !== "tuple") unsupported(`Expression node "call" (${JSON.stringify(node.fn)}) is not supported in toLocal().`);
      for (const arg of node.args) validateNode(arg, allowAgg, allowWindow, windowKind, false);
      return;
    case "shift":
      if (!allowWindow) unsupported("shift() is only supported inside row expressions in toLocal().");
      for (const k of node.orderBy) {
        if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
        validateNode(k.expr, false, false, undefined, false);
      }
      for (const b of node.by) validateNode(b, false, false, undefined, false);
      validateNode(node.arg, false, true, undefined, false);
      return;
    case "window":
      if (!allowWindow) unsupported("Window expressions are only supported inside row positions in toLocal().");
      for (const b of node.scope.by) validateNode(b, false, false, undefined, false);
      if (node.scope.kind === "cum") {
        for (const k of node.scope.orderBy) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false, undefined, false);
        }
      } else if (node.scope.kind === "roll") {
        if (node.scope.frame.kind === "rows") {
          for (const k of node.scope.frame.orderBy) {
            if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
            validateNode(k.expr, false, false, undefined, false);
          }
        } else {
          if (node.scope.frame.on.kind === "col" && node.scope.frame.on.name === "") {
            fail("E-ROLE", "Time-based roll() requires a time column, but no { on } option was passed and the frame has no eventTime role.", {
              suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
            });
          }
          validateNode(node.scope.frame.on, false, false, undefined, false);
        }
      } else if (node.scope.kind !== "over") {
        unsupported(`Window scope ${JSON.stringify((node.scope as { kind: string }).kind)} is not supported in toLocal().`);
      }
      validateNode(node.body, true, false, node.scope.kind, false);
      return;
    case "agg":
      if (!allowAgg) unsupported(`Aggregate ${JSON.stringify(node.kernel)} is only supported inside agg(), groupBy().agg(), or window expressions.`);
      if (!ALLOWED_KERNELS.has(node.kernel)) unsupported(`Reduction ${JSON.stringify(node.kernel)} is not supported in toLocal().`);
      if (RANKED_KERNELS.has(node.kernel)) {
        if (windowKind !== "over" || node.where || node.distinct) {
          fail("E-COMBO", `${node.kernel}() is a ranking function and must be used inside over() without where() or distinct().`);
        }
        for (const k of node.options.orderBy ?? []) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false, undefined, false);
        }
      } else if (node.kernel === "first" || node.kernel === "last" || node.kernel === "ewm") {
        for (const k of node.options.orderBy ?? []) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false, undefined, false);
        }
      } else if (node.kernel === "windowFunnel") {
        if (node.args[0]?.kind === "col" && node.args[0].name === "") {
          fail("E-ROLE", "windowFunnel() requires a timestamp expression, but no { on } option was passed and the frame has no eventTime role.", {
            suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
          });
        }
      } else if ((node.kernel === "argMax" || node.kernel === "argMin") && node.options.orderBy?.length) {
        for (const k of node.options.orderBy) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false, undefined, false);
        }
      }
      for (const arg of node.args) validateNode(arg, false, false, undefined, false);
      if (node.where) validateNode(node.where, false, false, undefined, true);
      return;
    case "subquery": {
      if (subqueryFrame(node)) {
        unsupported("Server Frame subquery() cannot be mixed with toLocal().");
      }
      const subFrame = localSubquery(node);
      const ld = localFrameData(subFrame);
      if (!ld) fail("E-TYPE", "subquery() requires a single-column Frame or LocalFrame.");
      if (ld.cols.length !== 1) {
        fail("E-TYPE", `subquery() requires a single-column frame, got ${ld.cols.length} columns.`);
      }
      if (!ld.atMostOneRow) {
        fail(
          "E-LAW",
          "Scalar subquery() must be statically proved to return at most one row (e.g. ungrouped agg(), limit(1), or unique key equality).",
        );
      }
      const rt = ld.cols[0]!.rt as RType;
      if (rt.kind === "array" || rt.kind === "map" || rt.kind === "tuple" || rt.kind === "json" || rt.kind === "opaque") {
        notYet(`Compiling subquery() returning non-scalar ${rt.text || rt.kind}`);
      }
      return;
    }
    case "inSubquery": {
      validateNode(node.arg, allowAgg, allowWindow, windowKind, criterion);
      if (subqueryFrame(node)) {
        unsupported("Server Frame isIn(frame) cannot be mixed with toLocal().");
      }
      const subFrame = localSubquery(node);
      const ld = localFrameData(subFrame);
      if (!ld) fail("E-TYPE", "isIn() requires a single-column Frame or LocalFrame.");
      if (ld.cols.length !== 1) {
        fail("E-TYPE", `isIn() requires a single-column frame, got ${ld.cols.length} columns.`);
      }
      const rt = ld.cols[0]!.rt as RType;
      if (rt.kind === "array" || rt.kind === "map" || rt.kind === "tuple" || rt.kind === "json" || rt.kind === "opaque") {
        notYet(`Compiling isIn(frame) over non-scalar ${rt.text || rt.kind}`);
      }
      return;
    }
    default:
      unsupported(`Expression node ${JSON.stringify(node.kind)} is not supported in toLocal().`);
  }
}

// ---- ChDtype <-> RType & column schema helpers -----------------------------

type Make = TypeSpecImpl & ((...args: unknown[]) => TypeSpecImpl);
const PLAIN = { bool: "Bool", uuid: "UUID", ipv4: "IPv4", ipv6: "IPv6" } as const;

function specOfDtype(d: ChDtype): TypeSpecImpl | undefined {
  const make = t as unknown as Record<string, Make>;
  const of = (wrapper: string, ...parts: readonly ChDtype[]): TypeSpecImpl | undefined => {
    const inner = parts.map(specOfDtype);
    return inner.includes(undefined) ? undefined : make[wrapper]!(...inner);
  };
  switch (d.kind) {
    case "int": return make[`${d.signed ? "" : "U"}Int${d.bits}`];
    case "float": return make[`Float${d.bits}`];
    case "decimal": return t.Decimal(d.precision, d.scale);
    case "string": return d.fixed === undefined ? t.String : t.FixedString(d.fixed);
    case "date": return d.wide ? t.Date32 : t.Date;
    case "datetime": return t.DateTime(d.timezone);
    case "datetime64": return t.DateTime64(d.precision, d.timezone);
    case "enum": return enumOf(d.members, d.bits);
    case "nullable": {
      if (d.inner.kind === "tuple" || d.inner.kind === "json" || (d.inner.kind === "opaque" && (d.inner.text === "JSON" || d.inner.text.startsWith("JSON(")))) {
        const inner = specOfDtype(d.inner);
        return inner ? Object.freeze({ text: `Nullable(${inner.text})`, rt: nullable(inner.rt, true) }) : undefined;
      }
      return of("Nullable", d.inner);
    }
    case "lowCardinality": return of("LowCardinality", d.inner);
    case "simpleAggregateFunction": {
      const inner = specOfDtype(d.inner);
      return inner ? Object.freeze({ ...inner, text: `SimpleAggregateFunction(${d.fn}, ${inner.text})` }) : undefined;
    }
    case "array": return of("Array", d.item);
    case "map": return of("Map", d.key, d.value);
    case "tuple": {
      const inner = d.elements.map((e) => specOfDtype(e.dtype));
      if (inner.length === 0 || inner.includes(undefined)) return undefined;
      if (d.elements.every((e) => typeof e.name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name))) {
        const rec: Record<string, TypeSpecImpl> = {};
        for (let i = 0; i < d.elements.length; i++) rec[d.elements[i]!.name!] = inner[i]!;
        return (t.Tuple as unknown as (fields: Record<string, TypeSpecImpl>) => TypeSpecImpl)(rec);
      }
      return t.Tuple(...(inner as TypeSpecImpl[]));
    }
    case "json": return d.text ? Object.freeze({ ...t.JSON, text: d.text, rt: Object.freeze({ ...t.JSON.rt, text: d.text }) }) : t.JSON;
    case "geo": return make[d.geo];
    case "opaque": return d.text === "JSON" || d.text.startsWith("JSON(") ? t.JSON : undefined;
    default: return make[PLAIN[d.kind]];
  }
}

function rtFromResultCol(col: ResultColumn): RType {
  const spec = specOfDtype(col.dtype);
  return spec ? spec.rt : Object.freeze({ kind: "opaque", nullable: false, text: col.typeText });
}

function makeNullableCol(name: string, base: ChDtype, typeText: string): ResultColumn {
  const unwrapped = unwrapDtype(base);
  const innerText = stripWrappers(typeText);
  return Object.freeze({
    name,
    typeText: `Nullable(${innerText})`,
    dtype: { kind: "nullable" as const, inner: unwrapped },
  });
}

function stripWrappers(text: string): string {
  let cur = text.trim();
  for (;;) {
    const m = /^(?:(?:Nullable|LowCardinality)\((.*)\)|SimpleAggregateFunction\(\s*[A-Za-z_][A-Za-z0-9_]*\s*,\s*(.*)\))$/s.exec(cur);
    if (!m) return cur;
    cur = (m[1] ?? m[2]!).trim();
  }
}

interface LocalCol {
  readonly info: ResultColumn;
  readonly rt: RType;
  readonly base: ChDtype;
}

function toLocalCol(info: ResultColumn): LocalCol {
  return Object.freeze({ info, rt: rtFromResultCol(info), base: unwrapDtype(info.dtype) });
}

function toLocalColWithRt(info: ResultColumn, rt: RType): LocalCol {
  return Object.freeze({ info, rt, base: unwrapDtype(info.dtype) });
}

function renameLocalCol(col: LocalCol, name: string): LocalCol {
  return col.info.name === name ? col : Object.freeze({ info: Object.freeze({ ...col.info, name }), rt: col.rt, base: col.base });
}

function hasCustomLocalRt(rt: RType): boolean {
  return rt.kind === "h3" || Boolean(rt.brand) || Boolean(rt.hint) || Boolean(rt.item && hasCustomLocalRt(rt.item)) || Boolean(rt.key && hasCustomLocalRt(rt.key)) || Boolean(rt.elements?.some(hasCustomLocalRt));
}

function applyLocalHints(
  cols: readonly LocalCol[],
  dimensions?: readonly (readonly [string, { readonly values?: readonly string[] }])[],
  identifiers?: readonly (readonly [string, { readonly scheme?: string } | { readonly enabled: false }])[],
  rtypes?: ReadonlyMap<string, unknown>,
): readonly LocalCol[] {
  const hints = new Map<string, readonly string[]>();
  if (dimensions?.length) {
    for (const [col, dim] of dimensions) {
      if (dim.values?.length) hints.set(col, dim.values);
    }
  }
  const schemes = new Map<string, string>();
  if (identifiers?.length) {
    for (const [col, id] of identifiers) {
      if ("scheme" in id && typeof id.scheme === "string") schemes.set(col, id.scheme);
    }
  }
  if (hints.size === 0 && schemes.size === 0 && !rtypes?.size) return cols;
  let changed = false;
  const next = cols.map((c) => {
    let rt = c.rt;
    const custom = rtypes?.get(c.info.name) as RType | undefined;
    if (custom) {
      rt = custom.nullable === c.rt.nullable ? custom : nullable(custom, c.rt.nullable);
    }
    const scheme = schemes.get(c.info.name);
    if (scheme === "h3" && rt.kind === "int" && rt.bits === 64 && rt.signed === false) {
      rt = nullable(t.H3Index.rt, rt.nullable);
    } else if (scheme && rt.kind === "string" && !rt.brand) {
      rt = Object.freeze({ ...rt, brand: scheme });
    }
    const hint = hints.get(c.info.name);
    if (hint && rt.kind === "string") {
      rt = Object.freeze({ ...rt, hint });
    }
    if (rt === c.rt) return c;
    changed = true;
    return Object.freeze({ info: c.info, rt, base: c.base });
  });
  return changed ? next : cols;
}

type Namespace = Readonly<Record<string, Ex>>;

function makeNamespace(cols: readonly LocalCol[], side?: "left" | "right", reuse?: Namespace): Namespace {
  const ns = Object.create(null) as Record<string, Ex>;
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    if (col.info.name in ns) fail("E-DUPCOL", `The result names ${JSON.stringify(col.info.name)} twice.`);
    const before = !side && reuse && col.info.name in reuse ? reuse[col.info.name] : undefined;
    if (before && before.rt === col.rt && before.node.kind === "col") {
      ns[col.info.name] = before;
    } else {
      const colNode = side
        ? Object.freeze({ kind: "col" as const, name: col.info.name, side })
        : Object.freeze({ kind: "col" as const, name: col.info.name });
      ns[col.info.name] = new Ex(colNode, "row", col.rt);
    }
  }
  return Object.freeze(ns);
}

function failMissingLocalColumn(
  missed: { readonly prop: string; readonly columns: readonly string[] },
  what: string,
  cause?: unknown,
): never {
  if (missed.columns.length === 0) {
    fail("E-NAME", `There is no column ${JSON.stringify(missed.prop)} in ${what}(): this table has no columns.`, cause !== undefined ? { cause } : {});
  }
  const near = nearest(missed.prop, missed.columns);
  const avail =
    missed.columns.length <= 12
      ? missed.columns.join(", ")
      : `${missed.columns.slice(0, 12).join(", ")}, … (${missed.columns.length} columns)`;
  fail("E-NAME", `There is no column ${JSON.stringify(missed.prop)} in ${what}(). Available columns: ${avail}.`, {
    ...(near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {}),
    ...(cause !== undefined ? { cause } : {}),
  });
}

/**
 * Re-run a failed pure callback once with temporary internal spy wrappers to see whether the failure came from
 * reading a missing column on one of the row namespaces (L2, decision 0110). `local.c` itself stays frozen plain
 * null-prototype data with no proxy or getter, and the happy path pays zero overhead.
 */
function probeLocalMissing(
  fn: (...rows: Namespace[]) => unknown,
  what: string,
  rows: readonly Namespace[],
  original: unknown,
  onReturn = false,
): void {
  let missed: { readonly prop: string; readonly columns: readonly string[] } | undefined;
  const spies = rows.map((row) => {
    const columns = Object.keys(row);
    return new Proxy(row, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !(prop in target) && prop !== "then" && prop !== "toJSON") {
          missed = { prop, columns };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  });
  try {
    within(rows, () => fn(...spies));
  } catch (second) {
    if (
      missed &&
      (second instanceof TypeError || (second instanceof ChdfError && (second.code === "E-TYPE" || second.code === "E-COMBO")))
    ) {
      failMissingLocalColumn(missed, what, second instanceof TypeError ? original : undefined);
    }
    return;
  }
  if (onReturn && missed) failMissingLocalColumn(missed, what);
}

/** Invoke a row callback with frozen plain namespaces, diagnosing missing columns on `TypeError` or `E-TYPE`/`E-COMBO` (L2, decision 0110). */
function localCall(fn: unknown, what: string, ...rows: readonly Namespace[]): unknown {
  if (typeof fn !== "function") return fail("E-TYPE", `${what} expects a row callback function.`);
  try {
    return within(rows, () => (fn as (...r: Namespace[]) => unknown)(...rows));
  } catch (error) {
    if (error instanceof TypeError || (error instanceof ChdfError && (error.code === "E-TYPE" || error.code === "E-COMBO"))) {
      probeLocalMissing(fn as (...r: Namespace[]) => unknown, what, rows, error, false);
    }
    throw error;
  }
}

/** Invoke a row callback and consume its result, also diagnosing missing columns that returned `undefined` into `E-TYPE`/`E-COMBO`. */
function runLocalCallback<T>(
  fn: unknown,
  what: string,
  rows: readonly Namespace[],
  consume: (made: unknown) => T,
): T {
  const made = localCall(fn, what, ...rows);
  try {
    return consume(made);
  } catch (error) {
    if (error instanceof ChdfError && (error.code === "E-TYPE" || error.code === "E-COMBO")) {
      probeLocalMissing(fn as (...r: Namespace[]) => unknown, what, rows, error, true);
    }
    throw error;
  }
}

// ---- Exact scalar value representation & S2/S5/S14/S19 operations ----------

/**
 * Normalized internal scalar value:
 * - `null`: NULL
 * - `boolean`: Bool
 * - `bigint`: Int / UInt / Decimal (unscaled) / Date (days) / Instant (ticks)
 * - `number`: Float32 / Float64 (preserving NaN, ±Inf, -0)
 * - `string`: String / FixedString / Enum / UUID / IPv4 / IPv6
 * - other: nested array / map / tuple / opaque
 */
interface TypedVal {
  readonly v: unknown;
  readonly base: ChDtype;
}

function toInternal(raw: unknown, base: ChDtype): unknown {
  if (raw === null || raw === undefined) return null;
  switch (base.kind) {
    case "int":
      return typeof raw === "bigint" ? raw : BigInt(raw as number);
    case "float":
      return base.bits === 32 ? Math.fround(raw as number) : (raw as number);
    case "decimal":
      if (typeof raw === "bigint") return raw;
      return (raw as DecimalValue).unscaled;
    case "date":
      if (typeof raw === "bigint") return raw;
      return BigInt((raw as DateValue).days);
    case "datetime":
    case "datetime64":
      if (typeof raw === "bigint") return raw;
      return (raw as InstantValue).ticks;
    default:
      return raw;
  }
}

/** Convert an internal scalar back to its public JavaScript Table representation (e.g. inside Array elements). */
function fromInternal(v: unknown, base: ChDtype): unknown {
  if (v === null || v === undefined) return null;
  switch (base.kind) {
    case "int":
      return base.bits <= 32 ? Number(v as bigint) : (v as bigint);
    case "float":
      return base.bits === 32 ? Math.fround(v as number) : (v as number);
    case "decimal":
      return typeof v === "bigint" ? new DecimalValueImpl(v, base.scale) : v;
    case "date":
      return typeof v === "bigint" ? new DateValueImpl(Number(v)) : v;
    case "datetime":
      return typeof v === "bigint" ? new InstantValueImpl(v, 0, base.timezone) : v;
    case "datetime64":
      return typeof v === "bigint" ? new InstantValueImpl(v, base.precision as DateTimePrecision, base.timezone) : v;
    case "nullable":
      return fromInternal(v, base.inner);
    case "tuple":
      return Array.isArray(v) ? v.map((el, i) => (base.elements[i] ? fromInternal(el, base.elements[i]!.dtype) : el)) : v;
    default:
      return v;
  }
}

function fromLiteral(typeText: string, value: unknown): TypedVal {
  const dtype = parseDtype(typeText);
  const base = unwrapDtype(dtype);
  if (value === null) return { v: null, base };
  if (base.kind === "geo" && base.geo !== "Geometry") {
    const wire = geoWireDtype(base.geo);
    return { v: fromLiteral(dtypeToText(wire), value).v, base };
  }
  if (base.kind === "array" && Array.isArray(value)) {
    const itemBase = unwrapDtype(base.item);
    const itemText = dtypeToText(base.item);
    return { v: value.map((el) => fromInternal(fromLiteral(itemText, el).v, itemBase)), base };
  }
  if (base.kind === "tuple" && Array.isArray(value)) {
    return {
      v: base.elements.map((el, i) => {
        const elBase = unwrapDtype(el.dtype);
        return fromInternal(fromLiteral(dtypeToText(el.dtype), value[i]).v, elBase);
      }),
      base,
    };
  }
  if (base.kind === "map" && Array.isArray(value)) {
    const keyBase = unwrapDtype(base.key);
    const valBase = unwrapDtype(base.value);
    const keyText = dtypeToText(base.key);
    const valText = dtypeToText(base.value);
    const out = new Map<unknown, unknown>();
    for (const pair of value as readonly (readonly [unknown, unknown])[]) {
      const k = fromInternal(fromLiteral(keyText, pair[0]).v, keyBase);
      const v = fromInternal(fromLiteral(valText, pair[1]).v, valBase);
      out.set(k, v);
    }
    return { v: out, base };
  }
  const text = String(value);
  switch (base.kind) {
    case "int":
    case "date":
    case "datetime":
    case "datetime64":
      return { v: BigInt(text), base };
    case "decimal": {
      const [whole = "0", frac = ""] = text.split(".");
      const neg = whole.startsWith("-");
      const absWhole = neg || whole.startsWith("+") ? whole.slice(1) : whole;
      const digits = absWhole + frac.padEnd(base.scale, "0").slice(0, base.scale);
      return { v: neg ? -BigInt(digits) : BigInt(digits), base };
    }
    case "float": {
      const n = text === "NaN" ? Number.NaN : Number(text);
      return { v: base.bits === 32 ? Math.fround(n) : n, base };
    }
    case "bool":
      return { v: text === "true", base };
    default:
      return { v: text, base };
  }
}

let utf8Encoder: TextEncoder | undefined;
let utf8Decoder: TextDecoder | undefined;
const encodeUtf8 = (s: string): Uint8Array => (utf8Encoder ??= new TextEncoder()).encode(s);
const decodeUtf8 = (b: Uint8Array): string => (utf8Decoder ??= new TextDecoder()).decode(b);

/** S19: UTF-8 byte-order string comparison matching ClickHouse. */
function compareUtf8(a: string, b: string): number {
  if (a === b) return 0;
  // Fast path: if both strings are pure ASCII (code points < 128), UTF-16 order === UTF-8 byte order.
  let ascii = true;
  for (let i = 0; i < a.length; i++) if (a.charCodeAt(i) >= 128) { ascii = false; break; }
  if (ascii) for (let i = 0; i < b.length; i++) if (b.charCodeAt(i) >= 128) { ascii = false; break; }
  if (ascii) return a < b ? -1 : 1;
  const ab = encodeUtf8(a);
  const bb = encodeUtf8(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ab[i]! !== bb[i]!) return ab[i]! < bb[i]! ? -1 : 1;
  }
  return ab.length < bb.length ? -1 : ab.length > bb.length ? 1 : 0;
}

const doubleView = /* @__PURE__ */ (() => new DataView(new ArrayBuffer(8)))();
/** Exact IEEE 754 decomposition of a finite non-zero Float64: `fl = sign * mant * 2^shift`. */
function floatParts(fl: number): { readonly sign: 1n | -1n; readonly mant: bigint; readonly shift: number } {
  doubleView.setFloat64(0, fl, false);
  const bits = doubleView.getBigUint64(0, false);
  const sign = bits >> 63n ? -1n : 1n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const mant = exp === 0 ? frac : (1n << 52n) | frac;
  const shift = (exp === 0 ? -1022 : exp - 1023) - 52;
  return { sign, mant, shift };
}

/** Exact BigInt value of a finite integer-valued IEEE 754 Float64, or `undefined` if non-finite or fractional. */
function floatToExactInt(fl: number): bigint | undefined {
  if (!Number.isFinite(fl) || !Number.isInteger(fl)) return undefined;
  if (fl === 0) return 0n;
  const { sign, mant, shift } = floatParts(fl);
  return shift >= 0 ? sign * (mant << BigInt(shift)) : sign * (mant >> BigInt(-shift));
}

/** Exact scaled BigInt units of a finite Float64 truncated toward zero at `scale`, matching ClickHouse `accurateCast`. */
function floatToDecimalUnits(fl: number, scale: number): bigint {
  if (fl === 0) return 0n;
  const { sign, mant, shift } = floatParts(fl);
  const p = 10n ** BigInt(scale);
  return shift >= 0 ? sign * (mant << BigInt(shift)) * p : (sign * mant * p) / (1n << BigInt(-shift));
}

/** Exact comparison of a BigInt against a finite IEEE 754 Float64 (never loses precision past 2^53). */
function compareBigIntFloat(bi: bigint, fl: number): number {
  if (!Number.isFinite(fl)) return fl > 0 ? -1 : 1;
  if (fl === 0) return bi < 0n ? -1 : bi > 0n ? 1 : 0;
  const { sign, mant, shift } = floatParts(fl);
  if (shift >= 0) {
    const fExact = sign * (mant << BigInt(shift));
    return bi < fExact ? -1 : bi > fExact ? 1 : 0;
  }
  const lhs = bi << BigInt(-shift);
  const rhs = sign * mant;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

/** Exact rational BigInt / BigInt -> nearest IEEE 754 Float64 (ties to even), matching S14. */
function exactRatioToFloat64(num: bigint, den: bigint): number {
  if (den === 0n) return num === 0n ? Number.NaN : num > 0n ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  if (num === 0n) return 0;
  const neg = (num < 0n) !== (den < 0n);
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  // Scale so quotient has >= 55 significant bits, then round ties-to-even.
  const bitLen = (x: bigint): number => x.toString(2).length;
  const shift = 55 - (bitLen(a) - bitLen(b));
  let q: bigint;
  let r: bigint;
  if (shift >= 0) {
    const scaled = a << BigInt(shift);
    q = scaled / b;
    r = scaled % b;
  } else {
    const scaledDen = b << BigInt(-shift);
    q = a / scaledDen;
    r = a % scaledDen;
  }
  // If remainder > 0, set sticky lowest bit so Number(q) * 2^-shift rounds accurately.
  if (r !== 0n && (q & 1n) === 0n) q |= 1n;
  const val = Number(q) * Math.pow(2, -shift);
  return neg ? -val : val;
}

function wrapInt(v: bigint, bits: number, signed: boolean): bigint {
  return signed ? BigInt.asIntN(bits, v) : BigInt.asUintN(bits, v);
}

function instantPrecision(base: ChDtype): number {
  return base.kind === "datetime64" ? base.precision : 0;
}

function enumRank(base: Extract<ChDtype, { kind: "enum" }>, label: string): number {
  for (const [k, v] of base.members) if (k === label) return v;
  return 0;
}

/** Compare two non-NULL, non-NaN scalar values matching ClickHouse semantics (S2, S19). */
function compareNonNull(a: unknown, ab: ChDtype, b: unknown, bb: ChDtype, forOrder: boolean): number {
  if (ab.kind === "int" && bb.kind === "int") {
    const x = a as bigint;
    const y = b as bigint;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (ab.kind === "float" && bb.kind === "float") {
    const x = a as number;
    const y = b as number;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (ab.kind === "int" && bb.kind === "float") return compareBigIntFloat(a as bigint, b as number);
  if (ab.kind === "float" && bb.kind === "int") return -compareBigIntFloat(b as bigint, a as number);
  if (ab.kind === "decimal" && bb.kind === "decimal") {
    let x = a as bigint;
    let y = b as bigint;
    if (ab.scale < bb.scale) x *= 10n ** BigInt(bb.scale - ab.scale);
    else if (bb.scale < ab.scale) y *= 10n ** BigInt(ab.scale - bb.scale);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (ab.kind === "decimal" && bb.kind === "int") {
    const x = a as bigint;
    const y = (b as bigint) * 10n ** BigInt(ab.scale);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (ab.kind === "int" && bb.kind === "decimal") {
    const x = (a as bigint) * 10n ** BigInt(bb.scale);
    const y = b as bigint;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (ab.kind === "bool" && bb.kind === "bool") {
    return a === b ? 0 : a ? 1 : -1;
  }
  if (ab.kind === "date" && bb.kind === "date") {
    const x = a as bigint;
    const y = b as bigint;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if ((ab.kind === "datetime" || ab.kind === "datetime64") && (bb.kind === "datetime" || bb.kind === "datetime64")) {
    let x = a as bigint;
    let y = b as bigint;
    const px = instantPrecision(ab);
    const py = instantPrecision(bb);
    if (px < py) x *= 10n ** BigInt(py - px);
    else if (py < px) y *= 10n ** BigInt(px - py);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if ((ab.kind === "ipv4" || ab.kind === "ipv6") && (bb.kind === "ipv4" || bb.kind === "ipv6")) {
    const asNum = (v: string, kind: "ipv4" | "ipv6") => (kind === "ipv4" && ab.kind !== bb.kind ? (0xffffn << 32n) | ipNumber(v) : ipNumber(v));
    const x = asNum(a as string, ab.kind);
    const y = asNum(b as string, bb.kind);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (forOrder && ab.kind === "uuid" && bb.kind === "uuid") {
    return compareUtf8(uuidOrderKey(a as string), uuidOrderKey(b as string));
  }
  if (forOrder && ab.kind === "enum" && bb.kind === "enum") {
    const rx = enumRank(ab, a as string);
    const ry = enumRank(bb, b as string);
    return rx < ry ? -1 : rx > ry ? 1 : 0;
  }
  if (a instanceof Uint8Array || b instanceof Uint8Array) {
    const aFixed = ab.kind === "string" && ab.fixed !== undefined;
    const bFixed = bb.kind === "string" && bb.fixed !== undefined;
    const stripNul = (aFixed || bFixed) && (ab.kind !== bb.kind || (ab.kind === "string" && bb.kind === "string" && ab.fixed !== bb.fixed));
    let abytes = a instanceof Uint8Array ? a : encodeUtf8(String(a));
    let bbytes = b instanceof Uint8Array ? b : encodeUtf8(String(b));
    if (stripNul) {
      let aEnd = abytes.byteLength;
      while (aEnd > 0 && abytes[aEnd - 1] === 0) aEnd--;
      if (aEnd < abytes.byteLength) abytes = abytes.subarray(0, aEnd);
      let bEnd = bbytes.byteLength;
      while (bEnd > 0 && bbytes[bEnd - 1] === 0) bEnd--;
      if (bEnd < bbytes.byteLength) bbytes = bbytes.subarray(0, bEnd);
    }
    const len = Math.min(abytes.byteLength, bbytes.byteLength);
    for (let i = 0; i < len; i++) {
      if (abytes[i]! !== bbytes[i]!) return abytes[i]! < bbytes[i]! ? -1 : 1;
    }
    return abytes.byteLength < bbytes.byteLength ? -1 : abytes.byteLength > bbytes.byteLength ? 1 : 0;
  }
  if (ab.kind === "geo" && bb.kind === "geo") {
    if (ab.geo === "Geometry" && bb.geo === "Geometry") {
      const ga = a as { readonly type: Exclude<GeoKind, "Geometry">; readonly coordinates: unknown };
      const gb = b as { readonly type: Exclude<GeoKind, "Geometry">; readonly coordinates: unknown };
      if (ga.type !== gb.type) return ga.type < gb.type ? -1 : 1;
      const w = geoWireDtype(ga.type);
      return compareNonNull(ga.coordinates, w, gb.coordinates, w, forOrder);
    }
    if (ab.geo === bb.geo && ab.geo !== "Geometry") {
      const w = geoWireDtype(ab.geo);
      return compareNonNull(a, w, b, w, forOrder);
    }
  }
  if (typeof a === "string" && typeof b === "string") {
    const aFixed = ab.kind === "string" && ab.fixed !== undefined;
    const bFixed = bb.kind === "string" && bb.fixed !== undefined;
    if ((aFixed || bFixed) && (ab.kind !== bb.kind || (ab.kind === "string" && bb.kind === "string" && ab.fixed !== bb.fixed))) {
      return compareUtf8(a.replace(/\0+$/, ""), b.replace(/\0+$/, ""));
    }
    return compareUtf8(a, b);
  }
  if (ab.kind === "array" && bb.kind === "array") {
    const xs = a as readonly unknown[];
    const ys = b as readonly unknown[];
    const aEl = unwrapDtype(ab.item);
    const bEl = unwrapDtype(bb.item);
    const len = Math.min(xs.length, ys.length);
    for (let i = 0; i < len; i++) {
      const x = toInternal(xs[i], aEl);
      const y = toInternal(ys[i], bEl);
      if (x === null && y === null) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      const xNaN = typeof x === "number" && Number.isNaN(x);
      const yNaN = typeof y === "number" && Number.isNaN(y);
      if (xNaN && yNaN) continue;
      if (xNaN) return 1;
      if (yNaN) return -1;
      const c = compareNonNull(x, aEl, y, bEl, forOrder);
      if (c !== 0) return c;
    }
    return xs.length < ys.length ? -1 : xs.length > ys.length ? 1 : 0;
  }
  if (ab.kind === "tuple" && bb.kind === "tuple") {
    const xs = a as readonly unknown[];
    const ys = b as readonly unknown[];
    const len = Math.min(ab.elements.length, bb.elements.length);
    for (let i = 0; i < len; i++) {
      const aEl = unwrapDtype(ab.elements[i]!.dtype);
      const bEl = unwrapDtype(bb.elements[i]!.dtype);
      const x = toInternal(xs[i], aEl);
      const y = toInternal(ys[i], bEl);
      if (x === null && y === null) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      const xNaN = typeof x === "number" && Number.isNaN(x);
      const yNaN = typeof y === "number" && Number.isNaN(y);
      if (xNaN && yNaN) continue;
      if (xNaN) return 1;
      if (yNaN) return -1;
      const c = compareNonNull(x, aEl, y, bEl, forOrder);
      if (c !== 0) return c;
    }
    return ab.elements.length < bb.elements.length ? -1 : ab.elements.length > bb.elements.length ? 1 : 0;
  }
  if (ab.kind === "map" && bb.kind === "map") {
    const xs = a instanceof Map ? [...a.entries()] : (a as readonly [unknown, unknown][]);
    const ys = b instanceof Map ? [...b.entries()] : (b as readonly [unknown, unknown][]);
    const aK = unwrapDtype(ab.key);
    const bK = unwrapDtype(bb.key);
    const aV = unwrapDtype(ab.value);
    const bV = unwrapDtype(bb.value);
    const len = Math.min(xs.length, ys.length);
    for (let i = 0; i < len; i++) {
      const ck = compareNonNull(toInternal(xs[i]![0], aK), aK, toInternal(ys[i]![0], bK), bK, forOrder);
      if (ck !== 0) return ck;
      const xv = toInternal(xs[i]![1], aV);
      const yv = toInternal(ys[i]![1], bV);
      if (xv === null && yv === null) continue;
      if (xv === null) return 1;
      if (yv === null) return -1;
      const xNaN = typeof xv === "number" && Number.isNaN(xv);
      const yNaN = typeof yv === "number" && Number.isNaN(yv);
      if (xNaN && yNaN) continue;
      if (xNaN) return 1;
      if (yNaN) return -1;
      const cv = compareNonNull(xv, aV, yv, bV, forOrder);
      if (cv !== 0) return cv;
    }
    return xs.length < ys.length ? -1 : xs.length > ys.length ? 1 : 0;
  }
  return unsupported(`Comparison between ${ab.kind} and ${bb.kind} is not supported in toLocal().`);
}

/**
 * ClickHouse-exact equality for `EQ`, `NEQ`, `EQ_NULL_SAFE`, and `IN` (H-13, H-17, S27):
 * - At `Tuple` level (including nested `Tuple`s), evaluates element-wise with 3-valued SQL `AND`
 *   when `!nullSafe` (propagating `null` from Nullable elements and treating `NaN = NaN` as `false`),
 *   or element-wise null-safe equality when `nullSafe` (always non-null `boolean`, `NaN = NaN` still `false`).
 * - At `Array`/`Map`/scalar level, matches ClickHouse `=` (`-0 == 0`, scalar `NaN != NaN`).
 */
function evalEq(a: unknown, ab: ChDtype, b: unknown, bb: ChDtype, nullSafe: boolean): boolean | null {
  if (a === null && b === null) return nullSafe ? true : null;
  if (a === null || b === null) return nullSafe ? false : null;
  if (ab.kind === "geo" && bb.kind === "geo") {
    if (ab.geo === "Geometry" && bb.geo === "Geometry") {
      const ga = a as { readonly type: Exclude<GeoKind, "Geometry">; readonly coordinates: unknown };
      const gb = b as { readonly type: Exclude<GeoKind, "Geometry">; readonly coordinates: unknown };
      if (ga.type !== gb.type) return false;
      const w = geoWireDtype(ga.type);
      return evalEq(ga.coordinates, w, gb.coordinates, w, nullSafe);
    }
    if (ab.geo === bb.geo && ab.geo !== "Geometry") {
      const w = geoWireDtype(ab.geo);
      return evalEq(a, w, b, w, nullSafe);
    }
  }
  if (ab.kind === "tuple" && bb.kind === "tuple") {
    if (ab.elements.length !== bb.elements.length) return false;
    const xs = a as readonly unknown[];
    const ys = b as readonly unknown[];
    let sawNull = false;
    for (let i = 0; i < ab.elements.length; i++) {
      const aEl = unwrapDtype(ab.elements[i]!.dtype);
      const bEl = unwrapDtype(bb.elements[i]!.dtype);
      const eq = evalEq(toInternal(xs[i], aEl), aEl, toInternal(ys[i], bEl), bEl, nullSafe);
      if (eq === false) return false;
      if (eq === null) sawNull = true;
    }
    return sawNull ? null : true;
  }
  if ((typeof a === "number" && Number.isNaN(a)) || (typeof b === "number" && Number.isNaN(b))) return false;
  return compareNonNull(a, ab, b, bb, false) === 0;
}

function uuidOrderKey(text: string): string {
  return (text.slice(19) + text.slice(0, 18)).replaceAll("-", "").toLowerCase();
}

function ipNumber(text: string): bigint {
  if (!text.includes(":")) return text.split(".").reduce((n, octet) => (n << 8n) | BigInt(octet), 0n);
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  const source = dotted
    ? `${dotted[1]}${((+dotted[2]! << 8) | +dotted[3]!).toString(16)}:${((+dotted[4]! << 8) | +dotted[5]!).toString(16)}`
    : text;
  const [head = "", tail] = source.split("::");
  const part = (half: string): string[] => (half ? half.split(":") : []);
  const groups = tail === undefined
    ? part(head)
    : [...part(head), ...new Array<string>(8 - part(head).length - part(tail).length).fill("0"), ...part(tail)];
  return groups.reduce((n, group) => (n << 16n) | BigInt(parseInt(group, 16)), 0n);
}

/**
 * S2 sort comparator:
 * NULL placement is explicit and independent of direction; NaN stands beside NULL, nearer the values:
 * - nulls: "last":  values (ordered by dir) < NaN < NULL
 * - nulls: "first": NULL < NaN < values (ordered by dir)
 */
function compareSortKey(a: unknown, b: unknown, base: ChDtype, key: SortKey): number {
  const place = (v: unknown): number => {
    const at = v === null ? 2 : typeof v === "number" && Number.isNaN(v) ? 1 : 0;
    return key.nulls === "first" ? 2 - at : at;
  };
  const pa = place(a);
  const pb = place(b);
  if (pa !== pb) return pa - pb;
  if (a === null || b === null || (typeof a === "number" && Number.isNaN(a))) return 0;
  return compareNonNull(a, base, b, base, true) * (key.dir === "desc" ? -1 : 1);
}

function isDecimalObj(v: object): v is DecimalValue {
  return v instanceof DecimalValueImpl || (typeof (v as DecimalValue).unscaled === "bigint" && typeof (v as DecimalValue).scale === "number");
}
function isDateObj(v: object): v is DateValue {
  return v instanceof DateValueImpl || (typeof (v as DateValue).days === "number" && typeof (v as DateValue).toISOString === "function" && !("ticks" in v));
}
function isInstantObj(v: object): v is InstantValue {
  return v instanceof InstantValueImpl || (typeof (v as InstantValue).ticks === "bigint" && typeof (v as InstantValue).precision === "number");
}

/** S5 group key identity: NULL is a key, all NaNs are one key, -0 equals 0, recursive for Map/Array/Tuple/BigInt. */
function groupKeyIdentity(v: unknown, base?: ChDtype): string {
  if (v === null || v === undefined) return "N";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "F:NaN";
    if (Object.is(v, -0)) return "F:0";
    return `F:${v}`;
  }
  if (typeof v === "bigint") return `B:${base?.kind === "decimal" ? `${base.scale}:` : ""}${v.toString()}`;
  if (typeof v === "boolean") return v ? "T:1" : "T:0";
  if (typeof v === "string") return `S:${v.length}:${v}`;
  if (v instanceof Uint8Array) {
    if (v.byteLength === 0 || isValidUtf8(v)) {
      const s = decodeUtf8(v);
      return `S:${s.length}:${s}`;
    }
    let hex = "";
    for (let i = 0; i < v.byteLength; i++) hex += v[i]!.toString(16).padStart(2, "0");
    return `X:${v.byteLength}:${hex}`;
  }
  if (typeof v === "object") {
    if (isDecimalObj(v)) return `B:${v.scale}:${v.unscaled.toString()}`;
    if (isDateObj(v)) return `D:${v.days}`;
    if (isInstantObj(v)) return `I:${v.precision}:${v.ticks.toString()}`;
    if (v instanceof Map) {
      const kb = base?.kind === "map" ? unwrapDtype(base.key) : undefined;
      const vb = base?.kind === "map" ? unwrapDtype(base.value) : undefined;
      const parts: string[] = [];
      for (const [mk, mv] of v) {
        const ks = groupKeyIdentity(mk, kb);
        const vs = groupKeyIdentity(mv, vb);
        parts.push(`${ks.length}:${ks}=${vs.length}:${vs}`);
      }
      return `M[${v.size}:${parts.join(",")}]`;
    }
    if (Array.isArray(v)) {
      const isTuple = base?.kind === "tuple";
      const itemBase = base?.kind === "array" ? unwrapDtype(base.item) : undefined;
      const parts = v.map((el, i) => {
        const eb = isTuple ? (base.elements[i] ? unwrapDtype(base.elements[i]!.dtype) : undefined) : itemBase;
        const s = groupKeyIdentity(el, eb);
        return `${s.length}:${s}`;
      });
      return `${isTuple ? "P" : "A"}[${v.length}:${parts.join(",")}]`;
    }
    const keys = Object.keys(v).sort();
    const parts = keys.map((k) => {
      const vs = groupKeyIdentity((v as Record<string, unknown>)[k]);
      return `${k.length}:${k}=${vs.length}:${vs}`;
    });
    return `O[${keys.length}:${parts.join(",")}]`;
  }
  return `U:${String(v)}`;
}

// ---- Materialized local dataset & columnar TableImpl reconstruction --------

interface RawColRef {
  readonly storage: ColumnStorage;
  readonly validity?: Uint8Array;
  readonly base: ChDtype;
  readonly getAt: (row: number) => unknown;
}

interface LocalData {
  readonly cols: readonly LocalCol[];
  readonly colData: readonly (readonly unknown[])[];
  readonly numRows: number;
  readonly order: "total" | "arbitrary";
  readonly rawCols?: readonly RawColRef[];
  readonly selection?: Int32Array;
}

function makeLazyLocalData(
  cols: readonly LocalCol[],
  rawCols: readonly RawColRef[],
  numRows: number,
  order: "total" | "arbitrary",
  selection?: Int32Array,
): LocalData {
  let materialized: (readonly unknown[])[] | undefined;
  const materialize = (): readonly (readonly unknown[])[] => {
    if (materialized) return materialized;
    materialized = new Array(cols.length);
    for (let c = 0; c < cols.length; c++) {
      const raw = rawCols[c]!;
      const out = new Array<unknown>(numRows);
      if (selection) {
        for (let i = 0; i < numRows; i++) out[i] = toInternal(raw.getAt(selection[i]!), raw.base);
      } else {
        for (let i = 0; i < numRows; i++) out[i] = toInternal(raw.getAt(i), raw.base);
      }
      materialized[c] = out;
    }
    return materialized;
  };
  return {
    cols,
    get colData(): readonly (readonly unknown[])[] {
      return materialize();
    },
    numRows,
    order,
    rawCols,
    ...(selection ? { selection } : {}),
  };
}

function hasNonUtf8Bytes(storage: ColumnStorage, n: number, validity?: Uint8Array): boolean {
  if (n <= 0) return false;
  if (storage.kind === "utf8") {
    const start = Number(storage.offsets[0]!);
    const end = Number(storage.offsets[n]!);
    return end > start && !isValidUtf8(storage.bytes.subarray(start, end));
  }
  if (storage.kind === "dictionary" && storage.dictionary.kind === "utf8") {
    const dOffs = storage.dictionary.offsets;
    const dBytes = storage.dictionary.bytes;
    const seen = new Set<number>();
    for (let r = 0; r < n; r++) {
      if (validity && ((validity[r >> 3]! >>> (r & 7)) & 1) === 0) continue;
      const code = storage.codes[r]!;
      if (seen.has(code)) continue;
      seen.add(code);
      const s0 = Number(dOffs[code]!);
      const s1 = Number(dOffs[code + 1]!);
      if (s1 > s0 && !isValidUtf8(dBytes.subarray(s0, s1))) return true;
    }
    return false;
  }
  return false;
}

function readTableData(table: Table): LocalData {
  // Touching numRows / columns / col() immediately enforces E-DETACHED.
  const n = table.numRows;
  const cols = table.columns.map(toLocalCol);
  const rawCols: RawColRef[] = new Array(cols.length);
  let allHaveStorage = true;
  for (let c = 0; c < cols.length; c++) {
    const lc = cols[c]!;
    const col = table.col(lc.info.name);
    const storage = (col as { readonly storage?: ColumnStorage }).storage;
    if (!storage) {
      allHaveStorage = false;
      break;
    }
    const validity = (col as { readonly validity?: Uint8Array }).validity;
    const rawBinary = lc.base.kind === "string" && hasNonUtf8Bytes(storage, n, validity);
    rawCols[c] = {
      storage,
      ...(validity ? { validity } : {}),
      base: lc.base,
      getAt: rawBinary ? (row: number) => col.getBytes(row) : (row: number) => col.get(row),
    };
  }
  if (allHaveStorage) {
    return makeLazyLocalData(cols, rawCols, n, table.meta.order);
  }
  const colData: unknown[][] = cols.map((c) => {
    const col = table.col(c.info.name);
    const storage = (col as { readonly storage?: ColumnStorage }).storage;
    const validity = (col as { readonly validity?: Uint8Array }).validity;
    const rawBinary = c.base.kind === "string" && storage !== undefined && hasNonUtf8Bytes(storage, n, validity);
    const out = new Array<unknown>(n);
    for (let i = 0; i < n; i++) out[i] = toInternal(rawBinary ? col.getBytes(i) : col.get(i), c.base);
    return out;
  });
  return { cols, colData, numRows: n, order: table.meta.order };
}

type NumericStorage =
  | Extract<ColumnStorage, { kind: "int8" | "int16" | "int32" | "uint8" | "uint16" | "uint32" | "int64" | "uint64" | "float32" | "float64" }>;

function isNumericTypedStorage(st: ColumnStorage, base: ChDtype): st is NumericStorage {
  if (base.kind !== "int" && base.kind !== "float") return false;
  switch (st.kind) {
    case "int8":
    case "int16":
    case "int32":
    case "uint8":
    case "uint16":
    case "uint32":
    case "int64":
    case "uint64":
    case "float32":
    case "float64":
      return true;
    default:
      return false;
  }
}

type VecCmpOp = "LT" | "LTE" | "GT" | "GTE" | "EQ" | "NEQ";

interface VecFilterSpec {
  readonly colIdx: number;
  readonly op: VecCmpOp;
  readonly isBigInt: boolean;
  readonly numVal: number;
  readonly bigVal: bigint;
}

const FLIP_CMP: Record<VecCmpOp, VecCmpOp> = {
  LT: "GT",
  LTE: "GTE",
  GT: "LT",
  GTE: "LTE",
  EQ: "EQ",
  NEQ: "NEQ",
};

function resolveConstScalar(node: Node): TypedVal | undefined {
  if (node.kind === "lit") return fromLiteral(node.type, node.value);
  if (node.kind === "param") return activeParams?.get(node.name);
  return undefined;
}

function compileVecFilterSpec(
  pred: Node,
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
): VecFilterSpec | undefined {
  if (!data.rawCols || pred.kind !== "bin") return undefined;
  const op = pred.op;
  if (op !== "LT" && op !== "LTE" && op !== "GT" && op !== "GTE" && op !== "EQ" && op !== "NEQ") return undefined;
  let colNode: Extract<Node, { kind: "col" }>;
  let constNode: Node;
  let effOp: VecCmpOp;
  if (pred.lhs.kind === "col" && (pred.rhs.kind === "lit" || pred.rhs.kind === "param")) {
    colNode = pred.lhs;
    constNode = pred.rhs;
    effOp = op;
  } else if (pred.rhs.kind === "col" && (pred.lhs.kind === "lit" || pred.lhs.kind === "param")) {
    colNode = pred.rhs;
    constNode = pred.lhs;
    effOp = FLIP_CMP[op];
  } else {
    return undefined;
  }
  const idx = colIndex.get(colNode.name);
  if (idx === undefined) return undefined;
  const raw = data.rawCols[idx]!;
  if (!isNumericTypedStorage(raw.storage, raw.base)) return undefined;
  const rhs = resolveConstScalar(constNode);
  if (!rhs || rhs.v === null) return undefined;
  if (rhs.base.kind !== "int" && rhs.base.kind !== "float") return undefined;

  const isColBig = raw.storage.kind === "int64" || raw.storage.kind === "uint64";
  if (isColBig) {
    if (rhs.base.kind !== "int") return undefined;
    return { colIdx: idx, op: effOp, isBigInt: true, numVal: 0, bigVal: rhs.v as bigint };
  }
  // For int8/16/32, uint8/16/32, float32, float64:
  if (rhs.base.kind === "float") {
    return { colIdx: idx, op: effOp, isBigInt: false, numVal: rhs.v as number, bigVal: 0n };
  }
  // Column is float or 32-bit-or-less int, RHS is bigint: exact whenever RHS fits in safe integer
  // (or for 32-bit-or-less int, any bigint outside safe range compares cleanly via Number).
  if (raw.base.kind === "float") {
    const bi = rhs.v as bigint;
    if (bi < -9_007_199_254_740_991n || bi > 9_007_199_254_740_991n) return undefined;
    return { colIdx: idx, op: effOp, isBigInt: false, numVal: Number(bi), bigVal: 0n };
  }
  return { colIdx: idx, op: effOp, isBigInt: false, numVal: Number(rhs.v as bigint), bigVal: 0n };
}

function testVecCmp(v: number, rhs: number, op: VecCmpOp): boolean {
  switch (op) {
    case "GT": return v > rhs;
    case "GTE": return v >= rhs;
    case "LT": return v < rhs;
    case "LTE": return v <= rhs;
    case "EQ": return v === rhs;
    case "NEQ": return v !== rhs;
  }
}

function testVecCmpBig(v: bigint, rhs: bigint, op: VecCmpOp): boolean {
  switch (op) {
    case "GT": return v > rhs;
    case "GTE": return v >= rhs;
    case "LT": return v < rhs;
    case "LTE": return v <= rhs;
    case "EQ": return v === rhs;
    case "NEQ": return v !== rhs;
  }
}

function tryVectorFilter(
  preds: readonly Node[],
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
): LocalData | undefined {
  if (!data.rawCols) return undefined;
  const specs: VecFilterSpec[] = new Array(preds.length);
  for (let i = 0; i < preds.length; i++) {
    const spec = compileVecFilterSpec(preds[i]!, data, colIndex);
    if (!spec) return undefined;
    specs[i] = spec;
  }
  const n = data.numRows;
  const sel = data.selection;
  const rawCols = data.rawCols;
  const kept = new Int32Array(n);
  let outLen = 0;

  if (specs.length === 1) {
    const sp = specs[0]!;
    const raw = rawCols[sp.colIdx]!;
    const valid = raw.validity;
    const op = sp.op;
    if (sp.isBigInt) {
      const vals = (raw.storage as Extract<ColumnStorage, { kind: "int64" | "uint64" }>).values;
      const rhs = sp.bigVal;
      if (!sel && !valid) {
        for (let r = 0; r < n; r++) if (testVecCmpBig(vals[r]!, rhs, op)) kept[outLen++] = r;
      } else {
        for (let i = 0; i < n; i++) {
          const r = sel ? sel[i]! : i;
          if (isValidBit(valid, r) && testVecCmpBig(vals[r]!, rhs, op)) kept[outLen++] = r;
        }
      }
    } else {
      const vals = (raw.storage as Exclude<NumericStorage, { kind: "int64" | "uint64" }>).values;
      const rhs = sp.numVal;
      if (!sel && !valid) {
        for (let r = 0; r < n; r++) if (testVecCmp(vals[r]!, rhs, op)) kept[outLen++] = r;
      } else {
        for (let i = 0; i < n; i++) {
          const r = sel ? sel[i]! : i;
          if (isValidBit(valid, r) && testVecCmp(vals[r]!, rhs, op)) kept[outLen++] = r;
        }
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      const r = sel ? sel[i]! : i;
      let pass = true;
      for (let p = 0; p < specs.length; p++) {
        const sp = specs[p]!;
        const raw = rawCols[sp.colIdx]!;
        if (!isValidBit(raw.validity, r)) { pass = false; break; }
        if (sp.isBigInt) {
          const vals = (raw.storage as Extract<ColumnStorage, { kind: "int64" | "uint64" }>).values;
          if (!testVecCmpBig(vals[r]!, sp.bigVal, sp.op)) { pass = false; break; }
        } else {
          const vals = (raw.storage as Exclude<NumericStorage, { kind: "int64" | "uint64" }>).values;
          if (!testVecCmp(vals[r]!, sp.numVal, sp.op)) { pass = false; break; }
        }
      }
      if (pass) kept[outLen++] = r;
    }
  }

  return makeLazyLocalData(data.cols, rawCols, outLen, data.order, kept.subarray(0, outLen));
}

function decodeShortAsciiUtf8(bytes: Uint8Array, start: number, end: number): string {
  const len = end - start;
  if (len === 0) return "";
  if (len <= 24) {
    let ascii = true;
    for (let i = start; i < end; i++) {
      if (bytes[i]! >= 0x80) { ascii = false; break; }
    }
    if (ascii) {
      let s = "";
      for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]!);
      return s;
    }
  }
  return decodeUtf8Slice(bytes, start, end);
}

const MAX_EXACT_FLOAT_SUM_ROWS = 2_097_151; // 2_097_151 * (2^32 - 1) < 2^53

interface VecAggMeasurePlan {
  readonly kind: "countAll" | "countCol" | "sum" | "min" | "max" | "mean";
  readonly raw?: RawColRef;
  readonly isBig?: boolean;
  readonly isUnsigned?: boolean;
  readonly isFloat?: boolean;
  readonly useFloatExact?: boolean;
  readonly sumF64?: number[];
  readonly sumBig?: bigint[];
  readonly bestF64?: number[];
  readonly bestBig?: bigint[];
  readonly nn?: number[];
  readonly seenState?: number[];
}

function tryVectorSingleKeyAgg(
  step: Extract<LocalStep, { kind: "agg" }>,
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
): LocalData | undefined {
  if (!data.rawCols || step.modifier !== undefined || step.keys.length !== 1) return undefined;
  const [kName, kNode] = step.keys[0]!;
  if (kNode.kind !== "col") return undefined;
  const kIdx = colIndex.get(kNode.name);
  if (kIdx === undefined) return undefined;
  const kSrcCol = data.cols[kIdx]!;
  const kRaw = data.rawCols[kIdx]!;
  const kSt = kRaw.storage;
  const kBase = kSrcCol.base;
  const isKeyNum = isNumericTypedStorage(kSt, kBase);
  const isKeyUtf8 = kSt.kind === "utf8" && kBase.kind === "string";
  if (!isKeyNum && !isKeyUtf8) return undefined;

  const numMeasures = step.measures.length;
  const plans: VecAggMeasurePlan[] = new Array(numMeasures);
  for (let m = 0; m < numMeasures; m++) {
    const [, mNode] = step.measures[m]!;
    if (
      mNode.kind !== "agg" ||
      mNode.where !== null ||
      mNode.distinct ||
      mNode.options.minCount !== undefined
    ) {
      return undefined;
    }
    const kernel = mNode.kernel;
    if (kernel === "count" && mNode.args.length === 0) {
      plans[m] = { kind: "countAll" };
      continue;
    }
    if (
      (kernel !== "count" && kernel !== "sum" && kernel !== "min" && kernel !== "max" && kernel !== "mean") ||
      mNode.args.length !== 1 ||
      mNode.args[0]!.kind !== "col"
    ) {
      return undefined;
    }
    const mIdx = colIndex.get(mNode.args[0]!.name);
    if (mIdx === undefined) return undefined;
    const mRaw = data.rawCols[mIdx]!;
    if (!isNumericTypedStorage(mRaw.storage, mRaw.base)) return undefined;
    const isFloat = mRaw.base.kind === "float";
    const isBig = mRaw.storage.kind === "int64" || mRaw.storage.kind === "uint64";
    const isUnsigned = mRaw.base.kind === "int" && !mRaw.base.signed;
    const useFloatExact = !isFloat && !isBig && data.numRows <= MAX_EXACT_FLOAT_SUM_ROWS;
    if (!isFloat && !isBig && !useFloatExact && (kernel === "sum" || kernel === "mean")) {
      return undefined;
    }
    if (kernel === "count") {
      plans[m] = { kind: "countCol", raw: mRaw, nn: [] };
    } else if (kernel === "sum") {
      plans[m] = isFloat || useFloatExact
        ? { kind: "sum", raw: mRaw, isFloat, isBig: false, isUnsigned, useFloatExact, sumF64: [] }
        : { kind: "sum", raw: mRaw, isFloat: false, isBig: true, isUnsigned, useFloatExact: false, sumBig: [] };
    } else if (kernel === "mean") {
      plans[m] = isFloat || useFloatExact
        ? { kind: "mean", raw: mRaw, isFloat, isBig: false, useFloatExact, sumF64: [], nn: [] }
        : { kind: "mean", raw: mRaw, isFloat: false, isBig: true, useFloatExact: false, sumBig: [], nn: [] };
    } else {
      plans[m] = isBig
        ? { kind: kernel, raw: mRaw, isFloat: false, isBig: true, bestBig: [], seenState: [] }
        : { kind: kernel, raw: mRaw, isFloat, isBig: false, bestF64: [], seenState: [] };
    }
  }

  const keyOutCol = kName === kSrcCol.info.name ? kSrcCol : toLocalCol(Object.freeze({ ...kSrcCol.info, name: kName }));
  const outCols: LocalCol[] = [
    keyOutCol,
    ...step.measures.map(([, , info]) => toLocalCol(info)),
  ];

  const n = data.numRows;
  if (n === 0) {
    return { cols: outCols, colData: outCols.map(() => []), numRows: 0, order: "arbitrary" };
  }

  const sel = data.selection;
  const kValid = kRaw.validity;
  const kIsBig = isKeyNum && (kSt.kind === "int64" || kSt.kind === "uint64");
  const keyMap = new Map<unknown, number>();
  const groupKeys: unknown[] = [];
  const groupCounts: number[] = [];

  for (let i = 0; i < n; i++) {
    const r = sel ? sel[i]! : i;
    let key: unknown;
    if (!isValidBit(kValid, r)) {
      if (step.dropNull) continue;
      key = null;
    } else if (isKeyUtf8) {
      const u = kSt as Extract<ColumnStorage, { kind: "utf8" }>;
      key = decodeShortAsciiUtf8(u.bytes, Number(u.offsets[r]!), Number(u.offsets[r + 1]!));
    } else if (kIsBig) {
      key = (kSt as Extract<ColumnStorage, { kind: "int64" | "uint64" }>).values[r]!;
    } else {
      const v = (kSt as Exclude<NumericStorage, { kind: "int64" | "uint64" }>).values[r]!;
      // JS Map SameValueZero canonicalizes -0 to +0 and merges all NaNs, matching S5 groupKeyIdentity.
      key = Object.is(v, -0) ? 0 : v;
    }

    let gid = keyMap.get(key);
    if (gid === undefined) {
      gid = groupKeys.length;
      keyMap.set(key, gid);
      groupKeys.push(key === null ? null : kBase.kind === "int" && !kIsBig ? BigInt(key as number) : key);
      groupCounts.push(0);
      for (let m = 0; m < numMeasures; m++) {
        const pl = plans[m]!;
        if (pl.nn) pl.nn.push(0);
        if (pl.sumF64) pl.sumF64.push(0);
        if (pl.sumBig) pl.sumBig.push(0n);
        if (pl.bestF64) pl.bestF64.push(0);
        if (pl.bestBig) pl.bestBig.push(0n);
        if (pl.seenState) pl.seenState.push(0);
      }
    }
    groupCounts[gid] = groupCounts[gid]! + 1;

    for (let m = 0; m < numMeasures; m++) {
      const pl = plans[m]!;
      if (pl.kind === "countAll") continue;
      const mRaw = pl.raw!;
      if (!isValidBit(mRaw.validity, r)) continue;
      if (pl.kind === "countCol") {
        pl.nn![gid] = pl.nn![gid]! + 1;
        continue;
      }
      if (pl.isBig) {
        const v = (mRaw.storage as Extract<ColumnStorage, { kind: "int64" | "uint64" }>).values[r]!;
        if (pl.kind === "sum") {
          pl.sumBig![gid] = pl.sumBig![gid]! + v;
        } else if (pl.kind === "mean") {
          pl.sumBig![gid] = pl.sumBig![gid]! + v;
          pl.nn![gid] = pl.nn![gid]! + 1;
        } else {
          const st = pl.seenState![gid]!;
          if (st === 0 || (pl.kind === "max" ? v > pl.bestBig![gid]! : v < pl.bestBig![gid]!)) {
            pl.seenState![gid] = 1;
            pl.bestBig![gid] = v;
          }
        }
      } else {
        const v = (mRaw.storage as Exclude<NumericStorage, { kind: "int64" | "uint64" }>).values[r]!;
        if (pl.kind === "sum") {
          pl.sumF64![gid] = pl.sumF64![gid]! + v;
        } else if (pl.kind === "mean") {
          pl.sumF64![gid] = pl.sumF64![gid]! + v;
          pl.nn![gid] = pl.nn![gid]! + 1;
        } else {
          if (pl.isFloat && Number.isNaN(v)) {
            if (pl.seenState![gid] === 0) pl.seenState![gid] = 2;
          } else {
            const st = pl.seenState![gid]!;
            if (st !== 1 || (pl.kind === "max" ? v > pl.bestF64![gid]! : v < pl.bestF64![gid]!)) {
              pl.seenState![gid] = 1;
              pl.bestF64![gid] = v;
            }
          }
        }
      }
    }
  }

  const G = groupKeys.length;
  const outData: unknown[][] = new Array(1 + numMeasures);
  outData[0] = groupKeys;
  for (let m = 0; m < numMeasures; m++) {
    const pl = plans[m]!;
    const col = new Array<unknown>(G);
    if (pl.kind === "countAll") {
      for (let g = 0; g < G; g++) col[g] = BigInt(groupCounts[g]!);
    } else if (pl.kind === "countCol") {
      for (let g = 0; g < G; g++) col[g] = BigInt(pl.nn![g]!);
    } else if (pl.kind === "sum") {
      if (pl.isFloat) {
        for (let g = 0; g < G; g++) col[g] = pl.sumF64![g]!;
      } else if (pl.useFloatExact) {
        for (let g = 0; g < G; g++) col[g] = BigInt(pl.sumF64![g]!);
      } else {
        const signed = !pl.isUnsigned;
        for (let g = 0; g < G; g++) col[g] = wrapInt(pl.sumBig![g]!, 64, signed);
      }
    } else if (pl.kind === "mean") {
      if (pl.isFloat) {
        for (let g = 0; g < G; g++) {
          const cnt = pl.nn![g]!;
          col[g] = cnt === 0 ? null : pl.sumF64![g]! / cnt;
        }
      } else if (pl.useFloatExact) {
        for (let g = 0; g < G; g++) {
          const cnt = pl.nn![g]!;
          col[g] = cnt === 0 ? null : exactRatioToFloat64(BigInt(pl.sumF64![g]!), BigInt(cnt));
        }
      } else {
        for (let g = 0; g < G; g++) {
          const cnt = pl.nn![g]!;
          col[g] = cnt === 0 ? null : exactRatioToFloat64(pl.sumBig![g]!, BigInt(cnt));
        }
      }
    } else if (pl.isBig) {
      for (let g = 0; g < G; g++) col[g] = pl.seenState![g] === 0 ? null : pl.bestBig![g]!;
    } else if (pl.isFloat) {
      for (let g = 0; g < G; g++) {
        const st = pl.seenState![g]!;
        col[g] = st === 0 ? null : st === 2 ? Number.NaN : pl.bestF64![g]!;
      }
    } else {
      for (let g = 0; g < G; g++) col[g] = pl.seenState![g] === 0 ? null : BigInt(pl.bestF64![g]!);
    }
    outData[1 + m] = col;
  }

  return { cols: outCols, colData: outData, numRows: G, order: "arbitrary" };
}

function fitsSignedBits(v: bigint, bits: number): boolean {
  const half = 1n << BigInt(bits - 1);
  return v >= -half && v <= half - 1n;
}

function checkDecimalBits(v: bigint, base: Extract<ChDtype, { kind: "decimal" }>, what: string): bigint {
  const bits = base.precision <= 9 ? 32 : base.precision <= 18 ? 64 : base.precision <= 38 ? 128 : 256;
  if (!fitsSignedBits(v, bits)) fail("E-TYPE", `${what} overflows ${bits}-bit ${dtypeToText(base)} (S13).`);
  return v;
}

function writeWide(limbs: BigUint64Array, row: number, limbsPerValue: 2 | 4, value: bigint): void {
  const base = row * limbsPerValue;
  const mask = (1n << 64n) - 1n;
  let cur = BigInt.asUintN(limbsPerValue * 64, value);
  for (let i = 0; i < limbsPerValue; i++) {
    limbs[base + i] = cur & mask;
    cur >>= 64n;
  }
}

function ensureUtf8Capacity(buf: Uint8Array<ArrayBuffer>, needed: number): Uint8Array<ArrayBuffer> {
  if (needed <= buf.length) return buf;
  let nextLen = buf.length > 0 ? buf.length * 2 : 64;
  while (nextLen < needed) nextLen *= 2;
  const grown = new Uint8Array(nextLen);
  grown.set(buf);
  return grown;
}

export function buildColumn(info: ResultColumn, values: readonly unknown[]): ColumnInit {
  const n = values.length;
  const base = unwrapDtype(info.dtype);
  let nullCount = 0;
  let validity: Uint8Array | undefined;
  for (let i = 0; i < n; i++) {
    if (values[i] === null) {
      if (validity === undefined) {
        validity = new Uint8Array((n + 7) >> 3);
        // Backfill all preceding non-null rows [0..i-1] with 1 bits.
        const fullBytes = i >> 3;
        if (fullBytes > 0) validity.fill(0xff, 0, fullBytes);
        const rem = i & 7;
        if (rem > 0) validity[fullBytes] = (1 << rem) - 1;
      }
      nullCount++;
    } else if (validity !== undefined) {
      validity[i >> 3]! |= 1 << (i & 7);
    }
  }

  let storage: ColumnStorage;
  let readValue: (row: number) => unknown;

  switch (base.kind) {
    case "int": {
      if (base.bits === 8) {
        const arr = base.signed ? new Int8Array(n) : new Uint8Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = Number(v as bigint); }
        storage = { kind: base.signed ? "int8" : "uint8", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else if (base.bits === 16) {
        const arr = base.signed ? new Int16Array(n) : new Uint16Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = Number(v as bigint); }
        storage = { kind: base.signed ? "int16" : "uint16", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else if (base.bits === 32) {
        const arr = base.signed ? new Int32Array(n) : new Uint32Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = Number(v as bigint); }
        storage = { kind: base.signed ? "int32" : "uint32", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else if (base.bits === 64) {
        const arr = base.signed ? new BigInt64Array(n) : new BigUint64Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = v as bigint; }
        storage = { kind: base.signed ? "int64" : "uint64", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else {
        const limbsPerValue = base.bits === 128 ? 2 : 4;
        const limbs = new BigUint64Array(n * limbsPerValue);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) writeWide(limbs, i, limbsPerValue, v as bigint); }
        storage = { kind: "wide", limbs, limbsPerValue, signed: base.signed };
        readValue = (r) => readWide(limbs, r, limbsPerValue, base.signed);
      }
      break;
    }
    case "float": {
      const arr = base.bits === 32 ? new Float32Array(n) : new Float64Array(n);
      for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = v as number; }
      storage = { kind: base.bits === 32 ? "float32" : "float64", values: arr } as ColumnStorage;
      readValue = (r) => arr[r]!;
      break;
    }
    case "bool": {
      const bits = new Uint8Array((n + 7) >> 3);
      for (let i = 0; i < n; i++) if (values[i] === true) bits[i >> 3]! |= 1 << (i & 7);
      storage = { kind: "bool", bits };
      readValue = (r) => ((bits[r >> 3]! >> (r & 7)) & 1) === 1;
      break;
    }
    case "decimal": {
      const { precision, scale } = base;
      if (precision <= 9) {
        const arr = new Int32Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = Number(checkDecimalBits(v as bigint, base, "Decimal value")); }
        storage = { kind: "int32", values: arr };
        readValue = (r) => new DecimalValueImpl(BigInt(arr[r]!), scale);
      } else if (precision <= 18) {
        const arr = new BigInt64Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = checkDecimalBits(v as bigint, base, "Decimal value"); }
        storage = { kind: "int64", values: arr };
        readValue = (r) => new DecimalValueImpl(arr[r]!, scale);
      } else {
        const limbsPerValue = precision <= 38 ? 2 : 4;
        const limbs = new BigUint64Array(n * limbsPerValue);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) writeWide(limbs, i, limbsPerValue, checkDecimalBits(v as bigint, base, "Decimal value")); }
        storage = { kind: "wide", limbs, limbsPerValue, signed: true };
        readValue = (r) => new DecimalValueImpl(readWide(limbs, r, limbsPerValue, true), scale);
      }
      break;
    }
    case "date": {
      if (base.wide) {
        const arr = new Int32Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = Number(v as bigint); }
        storage = { kind: "int32", values: arr };
        readValue = (r) => new DateValueImpl(arr[r]!);
      } else {
        const arr = new Uint16Array(n);
        for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = Number(v as bigint); }
        storage = { kind: "uint16", values: arr };
        readValue = (r) => new DateValueImpl(arr[r]!);
      }
      break;
    }
    case "datetime": {
      const arr = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        const v = values[i];
        if (v !== null) {
          const secs = v as bigint;
          if (secs < 0n || secs > 4_294_967_295n) {
            fail("E-TYPE", `Column ${JSON.stringify(info.name)}: DateTime value is outside 1970-01-01T00:00:00Z..2106-02-07T06:28:15Z (use DateTime64 for wider timestamps).`);
          }
          arr[i] = Number(secs);
        }
      }
      storage = { kind: "uint32", values: arr };
      const tz = base.timezone;
      readValue = (r) => new InstantValueImpl(BigInt(arr[r]!), 0, tz);
      break;
    }
    case "datetime64": {
      const arr = new BigInt64Array(n);
      for (let i = 0; i < n; i++) { const v = values[i]; if (v !== null) arr[i] = v as bigint; }
      storage = { kind: "int64", values: arr };
      const prec = base.precision as DateTimePrecision;
      const tz = base.timezone;
      readValue = (r) => new InstantValueImpl(arr[r]!, prec, tz);
      break;
    }
    case "enum": {
      const labelToCode = new Map<string, number>(base.members.map(([l, c]) => [l, c]));
      const codeToLabel = new Map<number, string>(base.members.map(([l, c]) => [c, l]));
      const is8 = base.bits === 8;
      const arr = is8 ? new Int8Array(n) : new Int16Array(n);
      for (let i = 0; i < n; i++) {
        const v = values[i];
        if (v !== null) {
          arr[i] = typeof v === "number" ? v : (labelToCode.get(String(v)) ?? 0);
        }
      }
      storage = { kind: is8 ? "int8" : "int16", values: arr } as ColumnStorage;
      readValue = (r) => codeToLabel.get(arr[r]!) ?? String(arr[r]!);
      break;
    }
    case "ipv4": {
      const arr = new Uint32Array(n);
      for (let i = 0; i < n; i++) {
        const v = values[i];
        if (v !== null) arr[i] = parseIpv4(String(v));
      }
      storage = { kind: "uint32", values: arr };
      readValue = (r) => formatIpv4(arr[r]!);
      break;
    }
    case "ipv6": {
      const data = new Uint8Array(n * 16);
      for (let i = 0; i < n; i++) {
        const v = values[i];
        if (v !== null) writeIpv6Bytes(String(v), data, i * 16);
      }
      const limbs = new BigUint64Array(data.buffer);
      storage = { kind: "wide", limbs, limbsPerValue: 2, signed: false };
      readValue = (r) => formatIpv6Bytes(data, r * 16);
      break;
    }
    case "uuid": {
      const data = new Uint8Array(n * 16);
      for (let i = 0; i < n; i++) {
        const v = values[i];
        if (v !== null) writeUuidBigEndian(String(v), data, i * 16);
      }
      const limbs = new BigUint64Array(data.buffer);
      storage = { kind: "wide", limbs, limbsPerValue: 2, signed: false };
      readValue = (r) => formatUuidBigEndian(data, r * 16);
      break;
    }
    case "string": {
      if (base.fixed !== undefined) {
        const stride = base.fixed;
        const bytes = new Uint8Array(n * stride);
        const offsets = new Int32Array(n + 1);
        for (let i = 0; i < n; i++) {
          const baseOff = i * stride;
          offsets[i + 1] = baseOff + stride;
          const raw = values[i];
          if (raw !== null) {
            if (raw instanceof Uint8Array) {
              bytes.set(raw.byteLength > stride ? raw.subarray(0, stride) : raw, baseOff);
              continue;
            }
            const s = typeof raw === "string" ? raw : String(raw);
            const slen = s.length;
            let ascii = slen <= stride;
            if (ascii) {
              for (let j = 0; j < slen; j++) {
                const c = s.charCodeAt(j);
                if (c >= 0x80) { ascii = false; break; }
                bytes[baseOff + j] = c;
              }
            }
            if (!ascii) {
              const b = encodeUtf8(s);
              bytes.set(b.length > stride ? b.subarray(0, stride) : b, baseOff);
            }
          }
        }
        storage = { kind: "utf8", offsets, bytes };
        readValue = (r) => decodeUtf8Slice(bytes, offsets[r]!, offsets[r + 1]!);
      } else {
        // Single-pass batched UTF-8 encoding: inline ASCII bytes directly into a growing
        // Uint8Array and fall back to TextEncoder.encodeInto() only for non-ASCII tails.
        // Preserve raw Uint8Array payloads losslessly for Column.getBytes() (ADR 0258).
        const offsets = new Int32Array(n + 1);
        let bytes: Uint8Array<ArrayBuffer> = n === 0 ? new Uint8Array(0) : new Uint8Array(Math.max(64, n * 8));
        let total = 0;
        let enc: TextEncoder | undefined;
        for (let i = 0; i < n; i++) {
          offsets[i] = total;
          const raw = values[i];
          if (raw === null) continue;
          if (raw instanceof Uint8Array) {
            const blen = raw.byteLength;
            if (blen > 0) {
              if (total + blen > bytes.length) bytes = ensureUtf8Capacity(bytes, total + blen);
              bytes.set(raw, total);
              total += blen;
            }
            continue;
          }
          const s = typeof raw === "string" ? raw : String(raw);
          const slen = s.length;
          if (slen === 0) continue;
          if (total + slen > bytes.length) bytes = ensureUtf8Capacity(bytes, total + slen * 3);
          let j = 0;
          while (j < slen) {
            const c = s.charCodeAt(j);
            if (c >= 0x80) break;
            bytes[total++] = c;
            j++;
          }
          if (j < slen) {
            const tail = j === 0 ? s : s.slice(j);
            enc ??= new TextEncoder();
            bytes = ensureUtf8Capacity(bytes, total + tail.length * 3);
            const res = enc.encodeInto(tail, bytes.subarray(total));
            total += res.written;
          }
        }
        offsets[n] = total;
        const tight = total === bytes.length ? bytes : total === 0 ? new Uint8Array(0) : bytes.slice(0, total);
        storage = { kind: "utf8", offsets, bytes: tight };
        readValue = (r) => decodeUtf8Slice(tight, offsets[r]!, offsets[r + 1]!);
      }
      break;
    }
    default: {
      const copy = [...values];
      storage = { kind: "nested" };
      readValue = (r) => copy[r]!;
      break;
    }
  }

  return {
    info,
    length: n,
    nullCount,
    storage,
    ...(validity ? { validity } : {}),
    readValue,
  };
}

interface LocalResultMetaInfo {
  readonly complete: Completeness;
  readonly incomplete?: ResultMeta["incomplete"];
  readonly approximate: readonly string[];
}

function buildTable<S extends Schema>(
  data: LocalData,
  metaInfo: LocalResultMetaInfo,
  ledger: Ledger = EMPTY_LEDGER,
  semantics?: { readonly facts: Facts; readonly proof: Proof },
  declaredCols?: readonly LocalCol[],
): Table<S> {
  const inits = data.cols.map((c, i) => buildColumn(c.info, data.colData[i]!));
  const meta: ResultMeta = Object.freeze({
    queryId: "local",
    planHash: "local",
    complete: metaInfo.complete,
    ...(metaInfo.incomplete ? { incomplete: metaInfo.incomplete } : {}),
    order: data.order,
    approximate: metaInfo.approximate,
    cache: "none",
    advice: Object.freeze([]),
    ledger,
  });
  const tbl = new TableImpl(data.numRows, inits, meta) as unknown as Table<S>;
  if (semantics) registerTableSemantics(tbl, semantics);
  const srcCols = declaredCols ?? data.cols;
  let rtypes: Map<string, RType> | undefined;
  for (const c of srcCols) {
    if (hasCustomLocalRt(c.rt)) (rtypes ??= new Map()).set(c.info.name, c.rt);
  }
  if (rtypes) registerTableRTypes(tbl, rtypes);
  return tbl;
}

// ---- Row & aggregate expression evaluator ----------------------------------

const FLOAT64_DTYPE: ChDtype = { kind: "float", bits: 64 };
const BOOL_DTYPE: ChDtype = { kind: "bool" };
const STRING_DTYPE: ChDtype = { kind: "string" };
const UINT8_DTYPE: ChDtype = { kind: "int", bits: 8, signed: false };
const UINT64_DTYPE: ChDtype = { kind: "int", bits: 64, signed: false };

function rtToBase(rt: RType): ChDtype {
  if (rt.kind === "any" || !rt.text) return FLOAT64_DTYPE;
  if (rt.kind === "opaque") return { kind: "opaque", text: rt.text };
  return unwrapDtype(parseDtype(rt.text));
}

function rtToDtype(rt: RType): ChDtype {
  const base = rtToBase(rt);
  return rt.nullable && base.kind !== "array" && base.kind !== "map" ? { kind: "nullable", inner: base } : base;
}

function rtOfBase(d: ChDtype): RType {
  const spec = specOfDtype(d);
  if (spec) return spec.rt;
  return d.kind === "opaque" ? Object.freeze({ kind: "opaque", nullable: false, text: d.text }) : ANY;
}

function rtOfTypeText(text: string): RType {
  if (text.includes("H3Index")) {
    const h3Spec = parseTypeSpec(text);
    if (h3Spec) return h3Spec.rt;
  }
  const parsed = parseDtype(text);
  const spec = specOfDtype(parsed);
  if (spec) return spec.rt;
  return parsed.kind === "opaque" ? Object.freeze({ kind: "opaque", nullable: false, text: parsed.text }) : ANY;
}

function binaryArithBase(
  op: "ADD" | "SUB" | "MUL" | "INT_DIV_OR_NULL" | "MOD_OR_NULL",
  l: ChDtype,
  r: ChDtype,
): ChDtype {
  if (op === "INT_DIV_OR_NULL" || op === "MOD_OR_NULL") {
    if (l.kind === "decimal" || r.kind === "decimal") {
      return unsupported(`${op} on Decimal is not supported in toLocal().`);
    }
    return l.kind === "float" || l.kind === "int" ? l : FLOAT64_DTYPE;
  }
  if (l.kind === "opaque" || r.kind === "opaque") return FLOAT64_DTYPE;
  return rtToBase(arithmeticType(op, rtOfBase(l), rtOfBase(r)));
}

function binaryResultBase(op: Extract<Node, { kind: "bin" }>["op"], l: ChDtype, r: ChDtype): ChDtype {
  if (op === "EQ" || op === "EQ_NULL_SAFE" || op === "NEQ" || op === "LT" || op === "LTE" || op === "GT" || op === "GTE" || op === "AND" || op === "OR") {
    return BOOL_DTYPE;
  }
  if (op === "DIV" || op === "POW") return FLOAT64_DTYPE;
  return binaryArithBase(op, l, r);
}

function inferNodeRt(
  node: Node,
  cols: readonly LocalCol[],
  varRts?: ReadonlyMap<string, RType>,
  rightCols?: readonly LocalCol[],
): RType {
  switch (node.kind) {
    case "col": {
      const list = node.side === "right" && rightCols ? rightCols : cols;
      const c = list.find((x) => x.info.name === node.name);
      return c ? c.rt : ANY;
    }
    case "var":
      return varRts?.get(node.name) ?? FLOAT;
    case "lit":
      return rtOfTypeText(node.type);
    case "param": {
      const active = activeParams?.get(node.name);
      if (active) return rtOfBase(active.base);
      return nodeType.get(node) ?? (node.type ? rtOfTypeText(node.type) : ANY);
    }
    case "unary": {
      if (node.op === "IS_NULL") return BOOL;
      const a = inferNodeRt(node.arg, cols, varRts, rightCols);
      if (node.op === "NOT" || node.op === "IS_NAN" || node.op === "IS_FINITE" || node.op === "IS_INFINITE") return nullable(BOOL, a.nullable);
      if (a.kind === "opaque" || a.kind === "any") return a;
      if (node.op === "NEG") return negatedType(a);
      if (node.op === "ABS") return absoluteType(a);
      if (node.op === "NAN_TO_NULL" || node.op === "FINITE_OR_NULL") return nullable(a, true);
      return a;
    }
    case "bin": {
      if (node.op === "EQ_NULL_SAFE") return BOOL;
      const l = inferNodeRt(node.lhs, cols, varRts, rightCols);
      const r = inferNodeRt(node.rhs, cols, varRts, rightCols);
      if (node.op === "EQ" || node.op === "NEQ") {
        return nullable(BOOL, l.nullable || r.nullable || tupleHasNullable(l) || tupleHasNullable(r));
      }
      if (node.op === "LT" || node.op === "LTE" || node.op === "GT" || node.op === "GTE" || node.op === "AND" || node.op === "OR") {
        return nullable(BOOL, l.nullable || r.nullable);
      }
      if (l.kind === "opaque" || r.kind === "opaque") return FLOAT;
      if (node.op === "DIV") return quotientType(l, r);
      if (node.op === "POW") return powerType(l, r);
      if (node.op === "INT_DIV_OR_NULL" || node.op === "MOD_OR_NULL") return nullable(l.kind === "float" || l.kind === "int" ? l : FLOAT, true);
      return arithmeticType(node.op, l, r);
    }
    case "decimalDiv": {
      const num = inferNodeRt(node.num, cols, varRts, rightCols);
      const den = inferNodeRt(node.den, cols, varRts, rightCols);
      if (num.kind === "opaque" || den.kind === "opaque") return FLOAT;
      const base = quotientType(num, den);
      return base.kind === "decimal" ? t.Nullable(t.Decimal(base.bits ?? 38, node.scale)).rt : base;
    }
    case "in": {
      const argRt = inferNodeRt(node.arg, cols, varRts, rightCols);
      const itemTupNull = node.values.length > 0 && node.values.some((v) => !(v.kind === "param" && v.many) && tupleHasNullable(inferNodeRt(v, cols, varRts, rightCols)));
      return nullable(BOOL, argRt.nullable || (node.values.length > 0 && tupleHasNullable(argRt)) || itemTupNull);
    }
    case "inSubquery":
      return nullable(BOOL, inferNodeRt(node.arg, cols, varRts, rightCols).nullable);
    case "cast": {
      const argRt = inferNodeRt(node.arg, cols, varRts, rightCols);
      const targetRt = rtOfTypeText(node.to);
      if ((argRt.kind === "date" || argRt.kind === "time") && (targetRt.kind === "date" || targetRt.kind === "time")) {
        const reason = temporalCastRefusal(argRt, targetRt);
        if (reason) return refuseTemporalCast(argRt.text, node.to, reason);
      }
      return nullable(targetRt, targetRt.nullable || argRt.nullable);
    }
    case "as":
      return rtOfTypeText(node.type);
    case "at": {
      const base = inferNodeRt(node.base, cols, varRts, rightCols);
      const item = base.item ?? ANY;
      return isCompositeBase(rtToBase(item)) ? item : nullable(item, true);
    }
    case "case": {
      const allRts: RType[] = node.branches.map(([, th]) => inferNodeRt(th, cols, varRts, rightCols));
      if (node.otherwise) allRts.push(inferNodeRt(node.otherwise, cols, varRts, rightCols));
      const concrete = allRts.filter((r) => r.kind !== "any");
      const rts = concrete.length ? concrete : allRts;
      if (!rts.length) return FLOAT;
      const common = commonBuiltInType(rts, rts[0]!);
      const base = common.kind === "any" || common.text === "" ? rts[0]! : common;
      const isFill =
        node.branches.length === 1 &&
        node.otherwise !== null &&
        node.branches[0]![0].kind === "unary" &&
        node.branches[0]![0].op === "IS_NULL" &&
        (node.branches[0]![0].arg === node.otherwise || canonicalText(node.branches[0]![0].arg) === canonicalText(node.otherwise));
      const isNull = isFill ? allRts[0]!.nullable : node.otherwise === null || allRts.some((r) => r.nullable);
      return nullable(base, isNull);
    }
    case "builtin": {
      const inferFn = BUILTIN_INFER[node.name as Builtin];
      if (!inferFn) return t.String.rt;
      const recvRt = inferNodeRt(node.args[0]!, cols, varRts, rightCols);
      if (recvRt.kind === "opaque" && node.name !== "jsonPath") return ANY;
      return inferFn(recvRt, node, {
        expr: (sub, extraVars) => {
          if (!extraVars || extraVars.size === 0) return inferNodeRt(sub, cols, varRts, rightCols);
          const next = new Map(varRts);
          for (const [k, v] of extraVars) next.set(k, v);
          return inferNodeRt(sub, cols, next, rightCols);
        },
      });
    }
    case "geo": {
      const spec = GEO_OPS[node.op];
      const anyNull = node.args.some((a) => inferNodeRt(a, cols, varRts, rightCols).nullable);
      return SCALAR_LIT.test(spec.ret.kind) ? nullable(spec.ret, anyNull) : spec.ret;
    }
    case "shift":
      return nullable(inferNodeRt(node.arg, cols, varRts, rightCols), true);
    case "window": {
      const bodyRt = inferNodeRt(node.body, cols, varRts, rightCols);
      return node.scope.kind === "roll" ? nullable(bodyRt, true) : bodyRt;
    }
    case "agg": {
      const col = inferAggResultCol("__agg__", node, cols);
      return rtFromResultCol(col);
    }
    case "subquery": {
      const ld = localFrameData(localSubquery(node));
      return ld && ld.cols.length === 1 ? nullable(ld.cols[0]!.rt as RType, true) : ANY;
    }
    case "relativeTime":
      return node.date === undefined ? INSTANT : t.Date32.rt;
    case "call":
      if (node.fn === "tuple" && node.args.length > 0) {
        const elems = node.args.map((a) => inferNodeRt(a, cols, varRts, rightCols));
        const text = `Tuple(${elems.map((e) => (e.nullable ? `Nullable(${e.text})` : e.text)).join(", ")})`;
        return { kind: "tuple", text, nullable: false, elements: Object.freeze(elems) };
      }
      return ANY;
    default:
      return FLOAT;
  }
}

function inferNodeBase(node: Node, cols: readonly LocalCol[], varTypes?: ReadonlyMap<string, ChDtype>): ChDtype {
  let varRts: Map<string, RType> | undefined;
  if (varTypes) {
    varRts = new Map();
    for (const [k, d] of varTypes) varRts.set(k, rtOfBase(d));
  }
  return rtToBase(inferNodeRt(node, cols, varRts));
}

function inferMeasureCol(name: string, node: Node, exRt: RType, cols: readonly LocalCol[]): ResultColumn {
  if (node.kind === "agg") return inferAggResultCol(name, node, cols);
  const rt = exRt.kind !== "any" && exRt.text ? exRt : inferNodeRt(node, cols);
  const base = rtToBase(rt);
  const text = rt.text || dtypeToText(base);
  const allowNullable =
    rt.nullable &&
    base.kind !== "array" &&
    base.kind !== "map" &&
    !(base.kind === "opaque" && !base.text.startsWith("JSON"));
  return allowNullable
    ? makeNullableCol(name, base, text)
    : Object.freeze({ name, typeText: text, dtype: base });
}

function inferAggResultCol(name: string, node: Extract<Node, { kind: "agg" }>, cols: readonly LocalCol[]): ResultColumn {
  switch (node.kernel) {
    case "count":
    case "nunique":
    case "rowNumber":
    case "rank":
    case "denseRank":
    case "ntile":
      return Object.freeze({ name, typeText: "UInt64", dtype: UINT64_DTYPE });
    case "percentRank":
    case "cumeDist":
      return Object.freeze({ name, typeText: "Float64", dtype: FLOAT64_DTYPE });
    case "min":
    case "max":
    case "nthValue": {
      const argCol = node.args[0]?.kind === "col" ? cols.find((c) => c.info.name === (node.args[0] as { name: string }).name) : undefined;
      const argBase = argCol ? argCol.base : inferNodeBase(node.args[0]!, cols);
      const argText = argCol ? argCol.info.typeText : dtypeToText(argBase);
      return isCompositeBase(argBase) ? Object.freeze({ name, typeText: argText, dtype: argBase }) : makeNullableCol(name, argBase, argText);
    }
    case "first":
    case "last":
    case "argMax":
    case "argMin":
    case "any":
    case "anyLast": {
      const argCol = node.args[0]?.kind === "col" ? cols.find((c) => c.info.name === (node.args[0] as { name: string }).name) : undefined;
      const argBase = argCol ? argCol.base : inferNodeBase(node.args[0]!, cols);
      const argText = argCol ? argCol.info.typeText : dtypeToText(argBase);
      return argBase.kind === "array" || argBase.kind === "map"
        ? Object.freeze({ name, typeText: argText, dtype: argBase })
        : makeNullableCol(name, argBase, argText);
    }
    case "groupArray":
    case "groupUniqArray":
    case "topK": {
      const argCol = node.args[0]?.kind === "col" ? cols.find((c) => c.info.name === (node.args[0] as { name: string }).name) : undefined;
      const rawBase = argCol ? argCol.base : inferNodeBase(node.args[0]!, cols);
      const itemBase = unwrapDtype(rawBase);
      const arrDtype: ChDtype = { kind: "array", item: itemBase };
      const arrText = `Array(${dtypeToText(itemBase)})`;
      return Object.freeze({ name, typeText: arrText, dtype: arrDtype });
    }
    case "quantiles":
      return Object.freeze({ name, typeText: "Array(Float64)", dtype: { kind: "array" as const, item: FLOAT64_DTYPE } });
    case "windowFunnel":
      return Object.freeze({ name, typeText: "UInt8", dtype: UINT8_DTYPE });
    case "stringAgg":
      return makeNullableCol(name, STRING_DTYPE, "String");
    case "sum": {
      const argBase = inferNodeBase(node.args[0]!, cols);
      let sumDtype: ChDtype;
      let sumText: string;
      if (argBase.kind === "bool") {
        sumDtype = UINT64_DTYPE;
        sumText = "UInt64";
      } else if (argBase.kind === "int") {
        const bits = (argBase.bits < 64 ? 64 : argBase.bits) as 64 | 128 | 256;
        sumDtype = { kind: "int", bits, signed: argBase.signed };
        sumText = `${argBase.signed ? "" : "U"}Int${bits}`;
      } else if (argBase.kind === "float") {
        sumDtype = FLOAT64_DTYPE;
        sumText = "Float64";
      } else if (argBase.kind === "decimal") {
        const p = argBase.precision > 38 ? 76 : 38;
        sumDtype = { kind: "decimal", precision: p, scale: argBase.scale };
        sumText = `Decimal(${p}, ${argBase.scale})`;
      } else {
        return unsupported(`sum() on ${argBase.kind} is not supported in toLocal().`);
      }
      if (node.options.minCount !== undefined) return makeNullableCol(name, sumDtype, sumText);
      return Object.freeze({ name, typeText: sumText, dtype: sumDtype });
    }
    case "mean": {
      const argBase = inferNodeBase(node.args[0]!, cols);
      if (argBase.kind === "decimal") {
        const p = argBase.precision > 38 ? 76 : 38;
        const d: ChDtype = { kind: "decimal", precision: p, scale: argBase.scale };
        return makeNullableCol(name, d, `Decimal(${p}, ${argBase.scale})`);
      }
      if (argBase.kind === "int" || argBase.kind === "float" || argBase.kind === "bool") {
        return makeNullableCol(name, FLOAT64_DTYPE, "Float64");
      }
      return unsupported(`mean() on ${argBase.kind} is not supported in toLocal().`);
    }
    case "quantile":
    case "std":
    case "var":
    case "cov":
    case "corr":
      return makeNullableCol(name, FLOAT64_DTYPE, "Float64");
    case "wavg": {
      const argBase = inferNodeBase(node.args[0]!, cols);
      const wtBase = inferNodeBase(node.args[1]!, cols);
      if (argBase.kind === "decimal") {
        if (wtBase.kind === "float") return unsupported(`wavg() of Decimal by Float is not supported (S13).`);
        const p = argBase.precision > 38 || (wtBase.kind === "decimal" && wtBase.precision > 38) ? 76 : 38;
        const d: ChDtype = { kind: "decimal", precision: p, scale: argBase.scale };
        return makeNullableCol(name, d, `Decimal(${p}, ${argBase.scale})`);
      }
      if (argBase.kind === "int" || argBase.kind === "float" || argBase.kind === "bool") {
        return makeNullableCol(name, FLOAT64_DTYPE, "Float64");
      }
      return unsupported(`wavg() on ${argBase.kind} is not supported in toLocal().`);
    }
    case "ewm": {
      const argBase = inferNodeBase(node.args[0]!, cols);
      if (!isNumericBase(argBase)) {
        fail("E-TYPE", `ewm() requires a numeric expression, not ${argBase.kind}.`);
      }
      const halflife = node.options.halflife;
      if (halflife && !("rows" in halflife) && node.options.orderBy?.length) {
        const key0Base = inferNodeBase(node.options.orderBy[0]!.expr, cols);
        if (key0Base.kind === "date") notYet("ewm() with a halflife in time over a Date");
        if (key0Base.kind !== "datetime" && key0Base.kind !== "datetime64") {
          fail("E-TYPE", `ewm() with a time-based halflife requires the first orderBy key to be a timestamp, not ${key0Base.kind}.`);
        }
      }
      return makeNullableCol(name, FLOAT64_DTYPE, "Float64");
    }
    default:
      return unsupported(`Reduction ${JSON.stringify(node.kernel)} is not supported in toLocal().`);
  }
}

function toFloatValue(v: unknown, base: ChDtype): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") {
    if (base.kind === "decimal") return exactRatioToFloat64(v, 10n ** BigInt(base.scale));
    return Number(v);
  }
  if (typeof v === "boolean") return v ? 1 : 0;
  return Number(v);
}

// Cody (1969) rational Chebyshev approximation for erf(x) (mode=0) and erfc(x) (mode=1), full IEEE 754 Float64 precision.
const ERF_A = [3.1611237438705656, 113.864154151050156, 377.485237685302021, 3209.37758913846947, 0.185777706184603153];
const ERF_B = [23.6012909523441209, 244.024637934444173, 1282.61652607737228, 2844.23683343917062];
const ERF_C = [0.564188496988670089, 8.88314979438837594, 66.1191906371416295, 298.635138197400131, 881.95222124176909, 1712.04761263407058, 2051.07837782607147, 1230.33935479799725, 2.15311535474403846e-8];
const ERF_D = [15.7449261107098347, 117.693950891312499, 537.181101862009858, 1621.38957456669019, 3290.79923573345963, 4362.61909014324716, 3439.36767414372164, 1230.33935480374942];
const ERF_P = [0.305326634961232344, 0.360344899949804439, 0.125781726111229246, 0.0160837851487422766, 6.58749161529837803e-4, 0.0163153871373020978];
const ERF_Q = [2.56852019228982242, 1.87295284992346047, 0.527905102951428412, 0.0605183413124413191, 0.00233520497626869185];
const INV_SQRT_PI = 0.56418958354775628695;

function calerf(x: number, mode: 0 | 1): number {
  if (Number.isNaN(x)) return Number.NaN;
  const ax = Math.abs(x);
  if (ax <= 0.46875) {
    const ysq = ax > 1.1102230246251565e-16 ? ax * ax : 0;
    let num = ERF_A[4]! * ysq;
    let den = ysq;
    for (let i = 0; i < 3; i++) {
      num = (num + ERF_A[i]!) * ysq;
      den = (den + ERF_B[i]!) * ysq;
    }
    const res = (x * (num + ERF_A[3]!)) / (den + ERF_B[3]!);
    return mode === 0 ? res : 1 - res;
  }
  if (ax <= 4.0) {
    let num = ERF_C[8]! * ax;
    let den = ax;
    for (let i = 0; i < 7; i++) {
      num = (num + ERF_C[i]!) * ax;
      den = (den + ERF_D[i]!) * ax;
    }
    let res = (num + ERF_C[7]!) / (den + ERF_D[7]!);
    const ysq = Math.trunc(ax * 16) / 16;
    const del = (ax - ysq) * (ax + ysq);
    res = Math.exp(-ysq * ysq) * Math.exp(-del) * res;
    if (mode === 0) return x < 0 ? res - 1 : 1 - res;
    return x < 0 ? 2 - res : res;
  }
  let res = 0;
  if (ax < 26.543) {
    const ysq = 1 / (ax * ax);
    let num = ERF_P[5]! * ysq;
    let den = ysq;
    for (let i = 0; i < 4; i++) {
      num = (num + ERF_P[i]!) * ysq;
      den = (den + ERF_Q[i]!) * ysq;
    }
    res = (ysq * (num + ERF_P[4]!)) / (den + ERF_Q[4]!);
    res = (INV_SQRT_PI - res) / ax;
    const ysq2 = Math.trunc(ax * 16) / 16;
    const del = (ax - ysq2) * (ax + ysq2);
    res = Math.exp(-ysq2 * ysq2) * Math.exp(-del) * res;
  }
  if (mode === 0) return x < 0 ? res - 1 : 1 - res;
  return x < 0 ? 2 - res : res;
}

function floorDivBig(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b < 0n ? q - 1n : q;
}

function ymdFromDays(z: number): { readonly y: number; readonly m: number; readonly d: number } {
  const s = z + 719468;
  const era = Math.floor(s / 146097);
  const doe = s - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const y0 = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return { y: m <= 2 ? y0 + 1 : y0, m, d };
}

const tzFormatters = /* @__PURE__ */ new Map<string, Intl.DateTimeFormat>();
function localWallParts(secs: bigint, tz: string): { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number } {
  if (tz === "UTC") {
    const days = floorDivBig(secs, 86400n);
    const tod = Number(secs - days * 86400n);
    const { y, m, d } = ymdFromDays(Number(days));
    return { y, m, d, h: Math.floor(tod / 3600), mi: Math.floor((tod % 3600) / 60), s: tod % 60 };
  }
  let f = tzFormatters.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch (err) {
      fail("E-TYPE", `Invalid time zone ${JSON.stringify(tz)}.`, { cause: err });
    }
    tzFormatters.set(tz, f);
  }
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = f.formatToParts(new Date(Number(secs) * 1000));
  } catch (err) {
    fail("E-TYPE", `Timestamp out of range for time zone ${JSON.stringify(tz)}.`, { cause: err });
  }
  let y = 0, m = 0, d = 0, h = 0, mi = 0, s = 0;
  for (const p of parts) {
    if (p.type === "year") y = Number(p.value);
    else if (p.type === "month") m = Number(p.value);
    else if (p.type === "day") d = Number(p.value);
    else if (p.type === "hour") h = Number(p.value) % 24;
    else if (p.type === "minute") mi = Number(p.value);
    else if (p.type === "second") s = Number(p.value);
  }
  return { y, m, d, h, mi, s };
}

const wallSecs = (w: { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number }): bigint =>
  daysFromCivil(BigInt(w.y), BigInt(w.m), BigInt(w.d)) * 86_400n + BigInt(w.h * 3600 + w.mi * 60 + w.s);

function wallToUtc(
  w: { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number },
  tz: string,
  mode: "midnight" | "shift",
): bigint {
  const target = wallSecs(w);
  if (tz === "UTC") return target;
  const offsetAt = (utc: bigint): bigint => wallSecs(localWallParts(utc, tz)) - utc;
  const off0 = offsetAt(target);
  let cand = target - off0;
  const off1 = offsetAt(cand);
  if (off1 !== off0) cand = target - off1;
  const earlier = cand - 3600n;
  if (wallSecs(localWallParts(earlier, tz)) === target) return earlier;
  if (wallSecs(localWallParts(cand, tz)) === target) return cand;
  if (mode === "midnight") {
    let lo = cand - 7200n;
    let hi = cand + 7200n;
    const targetDay = daysFromCivil(BigInt(w.y), BigInt(w.m), BigInt(w.d));
    while (lo < hi) {
      const mid = lo + (hi - lo) / 2n;
      const wm = localWallParts(mid, tz);
      if (daysFromCivil(BigInt(wm.y), BigInt(wm.m), BigInt(wm.d)) >= targetDay) hi = mid;
      else lo = mid + 1n;
    }
    return lo;
  }
  return cand;
}

const DATE_CAST_RE = /^(-?\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_CAST_RE = /^(-?\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/;

function isValidCivil(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= (m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31);
}

function checkIntRange(v: bigint, bits: number, signed: boolean): bigint {
  const min = signed ? -(1n << BigInt(bits - 1)) : 0n;
  const max = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
  if (v < min || v > max) fail("E-TYPE", `Value ${v.toString()} is out of range for ${signed ? "Int" : "UInt"}${bits}.`);
  return v;
}

function checkDecRange(v: bigint, precision: number, scale: number): bigint {
  const maxMag = 10n ** BigInt(precision) - 1n;
  if ((v < 0n ? -v : v) > maxMag) fail("E-TYPE", `Value overflows Decimal(${precision}, ${scale}).`);
  return v;
}

function parseDateString(raw: string, wide: boolean): bigint {
  const m = DATE_CAST_RE.exec(raw.trim());
  if (!m) fail("E-TYPE", `Cannot cast ${JSON.stringify(raw)} to ${wide ? "Date32" : "Date"}.`);
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (!isValidCivil(y, mo, d)) fail("E-TYPE", `Cannot cast invalid date ${JSON.stringify(raw)} to ${wide ? "Date32" : "Date"}.`);
  const days = daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
  if (!wide && (days < 0n || days > 65535n)) fail("E-TYPE", `Date ${JSON.stringify(raw)} is out of range for Date.`);
  return days;
}

function parseDateTimeString(raw: string, prec: number, isDateTime32 = false): bigint {
  const s = raw.trim();
  const label = isDateTime32 ? "DateTime" : `DateTime64(${prec})`;
  if (DATE_CAST_RE.test(s)) {
    const secs = parseDateString(s, true) * 86_400n;
    if (isDateTime32 && (secs < 0n || secs > 4294967295n)) fail("E-TYPE", `Timestamp ${JSON.stringify(raw)} is out of range for DateTime.`);
    return secs * 10n ** BigInt(prec);
  }
  const m = DATETIME_CAST_RE.exec(s);
  if (!m) fail("E-TYPE", `Cannot cast ${JSON.stringify(raw)} to ${label}.`);
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const hh = Number(m[4]), mm = Number(m[5]), ss = Number(m[6]);
  if (!isValidCivil(y, mo, d) || hh > 23 || mm > 59 || ss > 59) fail("E-TYPE", `Cannot cast invalid timestamp ${JSON.stringify(raw)} to ${label}.`);
  let offsetSec = 0n;
  if (m[9]) {
    const oh = Number(m[10]), om = Number(m[11]);
    if (oh > 23 || om > 59) fail("E-TYPE", `Invalid timezone offset in ${JSON.stringify(raw)}.`);
    offsetSec = (m[9] === "+" ? 1n : -1n) * (BigInt(oh) * 3600n + BigInt(om) * 60n);
  }
  const secs = daysFromCivil(BigInt(y), BigInt(mo), BigInt(d)) * 86_400n + BigInt(hh) * 3600n + BigInt(mm) * 60n + BigInt(ss) - offsetSec;
  if (isDateTime32) {
    if (secs < 0n || secs > 4294967295n) fail("E-TYPE", `Timestamp ${JSON.stringify(raw)} is out of range for DateTime.`);
    return secs;
  }
  if (prec === 0) return secs;
  const frac = (m[7] ?? "").slice(0, prec).padEnd(prec, "0");
  return secs * 10n ** BigInt(prec) + BigInt(frac);
}

function evalCast(inner: TypedVal, target: ChDtype): TypedVal {
  if (inner.v === null) return { v: null, base: target };
  switch (target.kind) {
    case "float": {
      if (typeof inner.v === "string") {
        const s = inner.v.trim();
        const sl = s.toLowerCase();
        const n = sl === "nan" ? Number.NaN : sl === "inf" || sl === "+inf" ? Infinity : sl === "-inf" ? -Infinity : s === "" ? Number.NaN : Number(s);
        if (Number.isNaN(n) && sl !== "nan") fail("E-TYPE", `Cannot cast ${JSON.stringify(inner.v)} to ${dtypeToText(target)}.`);
        return { v: target.bits === 32 ? Math.fround(n) : n, base: target };
      }
      const n = toFloatValue(inner.v, inner.base);
      return { v: target.bits === 32 ? Math.fround(n) : n, base: target };
    }
    case "int": {
      let bi: bigint;
      if (inner.base.kind === "float" || typeof inner.v === "number") {
        const exact = floatToExactInt(inner.v as number);
        if (exact === undefined) fail("E-TYPE", `Cannot cast ${String(inner.v)} to ${dtypeToText(target)}.`);
        bi = exact;
      } else if (inner.base.kind === "decimal") {
        bi = (inner.v as bigint) / 10n ** BigInt(inner.base.scale);
      } else if (typeof inner.v === "bigint") {
        bi = inner.v;
      } else if (typeof inner.v === "boolean") {
        bi = inner.v ? 1n : 0n;
      } else if (typeof inner.v === "string") {
        const s = inner.v.trim();
        if (!/^[+-]?\d+$/.test(s)) fail("E-TYPE", `Cannot cast ${JSON.stringify(inner.v)} to ${dtypeToText(target)}.`);
        bi = BigInt(s);
      } else {
        return fail("E-TYPE", `Cannot cast ${inner.base.kind} to ${dtypeToText(target)}.`);
      }
      return { v: checkIntRange(bi, target.bits, target.signed), base: target };
    }
    case "decimal": {
      let units: bigint;
      if (inner.base.kind === "decimal") {
        const n = inner.v as bigint;
        units = target.scale >= inner.base.scale ? n * 10n ** BigInt(target.scale - inner.base.scale) : n / 10n ** BigInt(inner.base.scale - target.scale);
      } else if (inner.base.kind === "int") {
        units = (inner.v as bigint) * 10n ** BigInt(target.scale);
      } else if (inner.base.kind === "bool") {
        units = (inner.v ? 1n : 0n) * 10n ** BigInt(target.scale);
      } else if (inner.base.kind === "float" || typeof inner.v === "number") {
        const x = inner.v as number;
        if (!Number.isFinite(x)) fail("E-TYPE", `Cannot cast ${String(x)} to ${dtypeToText(target)}.`);
        units = floatToDecimalUnits(x, target.scale);
      } else if (typeof inner.v === "string") {
        const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(inner.v.trim());
        if (!m) fail("E-TYPE", `Cannot cast ${JSON.stringify(inner.v)} to ${dtypeToText(target)}.`);
        const frac = (m[3] ?? "").slice(0, target.scale).padEnd(target.scale, "0");
        const mag = BigInt(m[2]! + frac);
        units = m[1] === "-" ? -mag : mag;
      } else {
        return fail("E-TYPE", `Cannot cast ${inner.base.kind} to ${dtypeToText(target)}.`);
      }
      return { v: checkDecRange(units, target.precision, target.scale), base: target };
    }
    case "date": {
      let days: bigint;
      if (inner.base.kind === "date") {
        const fromText = dtypeToText(inner.base);
        const toText = dtypeToText(target);
        const reason = temporalCastRefusal(rtOfTypeText(fromText), rtOfTypeText(toText));
        if (reason) return refuseTemporalCast(fromText, toText, reason);
        days = inner.v as bigint;
      } else if (inner.base.kind === "datetime" || inner.base.kind === "datetime64") {
        const fromText = dtypeToText(inner.base);
        const toText = dtypeToText(target);
        const reason = temporalCastRefusal(rtOfTypeText(fromText), rtOfTypeText(toText));
        if (reason) return refuseTemporalCast(fromText, toText, reason);
        const secs = floorDivBig(inner.v as bigint, 10n ** BigInt(instantPrecision(inner.base)));
        const w = localWallParts(secs, inner.base.timezone!);
        days = daysFromCivil(BigInt(w.y), BigInt(w.m), BigInt(w.d));
      } else if (typeof inner.v === "string") {
        return { v: parseDateString(inner.v, target.wide), base: target };
      } else {
        return fail("E-TYPE", `Cannot cast ${inner.base.kind} to ${dtypeToText(target)}.`);
      }
      if (!target.wide && (days < 0n || days > 65535n)) fail("E-TYPE", `Date value is out of range for Date.`);
      return { v: days, base: target };
    }
    case "datetime":
    case "datetime64": {
      const tp = instantPrecision(target);
      let ticks: bigint;
      if (inner.base.kind === "datetime" || inner.base.kind === "datetime64") {
        const fromText = dtypeToText(inner.base);
        const toText = dtypeToText(target);
        const reason = temporalCastRefusal(rtOfTypeText(fromText), rtOfTypeText(toText));
        if (reason) return refuseTemporalCast(fromText, toText, reason);
        const fp = instantPrecision(inner.base);
        const v = inner.v as bigint;
        ticks = tp >= fp ? v * 10n ** BigInt(tp - fp) : floorDivBig(v, 10n ** BigInt(fp - tp));
      } else if (inner.base.kind === "date") {
        const fromText = dtypeToText(inner.base);
        const toText = dtypeToText(target);
        const reason = temporalCastRefusal(rtOfTypeText(fromText), rtOfTypeText(toText));
        if (reason) return refuseTemporalCast(fromText, toText, reason);
        const w = ymdFromDays(Number(inner.v as bigint));
        ticks = wallToUtc({ y: w.y, m: w.m, d: w.d, h: 0, mi: 0, s: 0 }, target.timezone!, "midnight") * 10n ** BigInt(tp);
      } else if (typeof inner.v === "string") {
        ticks = parseDateTimeString(inner.v, tp, target.kind === "datetime");
      } else {
        return fail("E-TYPE", `Cannot cast ${inner.base.kind} to ${dtypeToText(target)}.`);
      }
      if (target.kind === "datetime" && (ticks < 0n || ticks > 4294967295n)) fail("E-TYPE", `Timestamp is out of range for DateTime.`);
      if (target.kind === "datetime64" && tp === 9 && (ticks < -(1n << 63n) || ticks > (1n << 63n) - 1n)) fail("E-TYPE", `Timestamp is out of range for DateTime64(9).`);
      return { v: ticks, base: target };
    }
    case "string": {
      if (inner.v instanceof Uint8Array) {
        if (target.fixed !== undefined) {
          if (inner.v.byteLength > target.fixed) {
            fail("E-TYPE", `Cannot cast ${inner.v.byteLength}-byte value to ${dtypeToText(target)}.`);
          }
          if (inner.v.byteLength < target.fixed) {
            const padded = new Uint8Array(target.fixed);
            padded.set(inner.v);
            return { v: padded, base: target };
          }
        }
        return { v: inner.v, base: target };
      }
      const padFixed = (s: string): string => {
        if (target.fixed === undefined) return s;
        const room = target.fixed - encodeUtf8(s).byteLength;
        if (room < 0) fail("E-TYPE", `Cannot cast ${JSON.stringify(s)} to ${dtypeToText(target)}.`);
        return room === 0 ? s : s + "\0".repeat(room);
      };
      if (inner.base.kind === "decimal") return { v: padFixed(new DecimalValueImpl(inner.v as bigint, inner.base.scale).toString()), base: target };
      if (inner.base.kind === "date") return { v: padFixed(new DateValueImpl(Number(inner.v as bigint)).toISOString()), base: target };
      if (inner.base.kind === "datetime") return { v: padFixed(new InstantValueImpl(inner.v as bigint, 0, inner.base.timezone).toISOString()), base: target };
      if (inner.base.kind === "datetime64") return { v: padFixed(new InstantValueImpl(inner.v as bigint, inner.base.precision as DateTimePrecision, inner.base.timezone).toISOString()), base: target };
      if (inner.base.kind === "bool") return { v: padFixed(inner.v ? "true" : "false"), base: target };
      if (inner.base.kind === "float") {
        const x = inner.v as number;
        return { v: padFixed(Number.isNaN(x) ? "nan" : x === Infinity ? "inf" : x === -Infinity ? "-inf" : Object.is(x, -0) ? "-0" : String(x)), base: target };
      }
      if (typeof inner.v === "bigint") return { v: padFixed(inner.v.toString()), base: target };
      if (typeof inner.v === "string") return { v: padFixed(inner.v), base: target };
      return { v: padFixed(canonicalLocalValue(inner.v, inner.base) ?? ""), base: target };
    }
    case "bool": {
      if (typeof inner.v === "boolean") return { v: inner.v, base: target };
      if (typeof inner.v === "bigint") return { v: inner.v !== 0n, base: target };
      if (typeof inner.v === "number") return { v: inner.v !== 0, base: target };
      if (typeof inner.v === "string") {
        const s = inner.v.trim().toLowerCase();
        if (s === "true" || s === "1" || s === "t" || s === "y" || s === "yes" || s === "on" || s === "enable" || s === "enabled") return { v: true, base: target };
        if (s === "false" || s === "0" || s === "" || s === "f" || s === "n" || s === "no" || s === "off" || s === "disable" || s === "disabled") return { v: false, base: target };
        fail("E-TYPE", `Cannot cast ${JSON.stringify(inner.v)} to Bool.`);
      }
      return { v: Boolean(inner.v), base: target };
    }
    case "tuple": {
      const srcBase = inner.base;
      if (srcBase.kind === "tuple" && Array.isArray(inner.v) && srcBase.elements.length === target.elements.length) {
        const vals = inner.v as readonly unknown[];
        return {
          v: target.elements.map((tEl, i) => {
            const raw = vals[i];
            if (raw === null || raw === undefined) return null;
            const fBase = unwrapDtype(srcBase.elements[i]!.dtype);
            const tBase = unwrapDtype(tEl.dtype);
            if (dtypeToText(fBase) === dtypeToText(tBase)) return raw;
            return fromInternal(castUnionVal(toInternal(raw, fBase), fBase, tBase), tBase);
          }),
          base: target,
        };
      }
      return { v: inner.v, base: target };
    }
    case "geo": {
      if (target.geo === "Geometry") {
        if (inner.base.kind === "geo") {
          if (inner.base.geo === "Geometry") return { v: inner.v, base: target };
          if (inner.base.geo !== "Ring") {
            return { v: Object.freeze({ type: inner.base.geo, coordinates: inner.v }), base: target };
          }
        }
      }
      return { v: inner.v, base: target };
    }
    default:
      return { v: inner.v, base: target };
  }
}


function roundHalfEvenBig(v: bigint, step: bigint): bigint {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const q = a / step;
  const r = a % step;
  const twoR = r * 2n;
  const up = twoR > step || (twoR === step && (q & 1n) === 1n);
  const out = (up ? q + 1n : q) * step;
  return neg ? -out : out;
}

function roundHalfEvenNum(v: number, d: number, bits: number): number {
  if (!Number.isFinite(v)) return v;
  const scale = 10 ** Math.abs(d);
  const scaled = d >= 0 ? v * scale : v / scale;
  if (!Number.isFinite(scaled)) return v;
  const fl = Math.floor(scaled);
  const diff = scaled - fl;
  let rounded = diff > 0.5 ? fl + 1 : diff < 0.5 ? fl : fl % 2 === 0 ? fl : fl + 1;
  if (rounded === 0 && v < 0) rounded = -0;
  const res = d >= 0 ? rounded / scale : rounded * scale;
  return bits === 32 ? Math.fround(res) : res;
}

type WindowCache = ReadonlyMap<Node, readonly TypedVal[]>;

const INSTANT_BASE: ChDtype = /* @__PURE__ */ Object.freeze({ kind: "datetime64", precision: 9, timezone: "UTC" });
const DATE32_BASE: ChDtype = /* @__PURE__ */ Object.freeze({ kind: "date", wide: true });

let activeSubCache: Map<Node, TypedVal> | undefined;
let activeInSubCache: Map<Node, readonly TypedVal[]> | undefined;
let activeNowNs: bigint | undefined;
let activeDefaultNowNs: bigint | undefined;
let activeExecNowNs: bigint | undefined;
let activeParams: ReadonlyMap<string, TypedVal> | undefined;
let activeParamLists: ReadonlyMap<string, readonly TypedVal[]> | undefined;
let activeOmittedParams: ReadonlySet<string> | undefined;

function parseNowOption(now: unknown, where: string): bigint {
  if (typeof now !== "string") {
    fail("E-TYPE", `${where}({ now }) takes an ISO-8601 instant string with timezone.`);
  }
  return BigInt(canonical(now, INSTANT, `${where}({ now })`) as string);
}

function evalSubquery(node: Extract<Node, { kind: "subquery" }>): TypedVal {
  const cached = activeSubCache?.get(node);
  if (cached) return cached;
  if (subqueryFrame(node)) unsupported("Server Frame subquery() cannot be mixed with toLocal().");
  const subFrame = localSubquery(node);
  const ld = localFrameData(subFrame);
  if (!ld) fail("E-TYPE", "subquery() requires a single-column Frame or LocalFrame.");
  if (ld.cols.length !== 1) fail("E-TYPE", `subquery() requires a single-column frame, got ${ld.cols.length} columns.`);
  if (!ld.atMostOneRow) {
    fail(
      "E-LAW",
      "Scalar subquery() must be statically proved to return at most one row (e.g. ungrouped agg(), limit(1), or unique key equality).",
    );
  }
  const subData = ld.run() as LocalData;
  if (subData.numRows > 1) {
    fail("E-LAW", `Scalar subquery returned ${subData.numRows} rows; expected at most 1.`);
  }
  const col = subData.cols[0]!;
  const rt = col.rt as RType;
  if (isCompositeBase(col.base) || col.base.kind === "json" || col.base.kind === "opaque") {
    notYet(`Compiling subquery() returning non-scalar ${rt.text || rt.kind}`);
  }
  const out: TypedVal = {
    v: subData.numRows === 0 ? null : subData.colData[0]![0]!,
    base: col.base,
  };
  activeSubCache?.set(node, out);
  return out;
}

function evalInSubquery(node: Extract<Node, { kind: "inSubquery" }>): readonly TypedVal[] {
  const cached = activeInSubCache?.get(node);
  if (cached) return cached;
  if (subqueryFrame(node)) unsupported("Server Frame isIn(frame) cannot be mixed with toLocal().");
  const subFrame = localSubquery(node);
  const ld = localFrameData(subFrame);
  if (!ld) fail("E-TYPE", "isIn() requires a single-column Frame or LocalFrame.");
  if (ld.cols.length !== 1) fail("E-TYPE", `isIn() requires a single-column frame, got ${ld.cols.length} columns.`);
  const subData = ld.run() as LocalData;
  const col = subData.cols[0]!;
  const rt = col.rt as RType;
  if (isCompositeBase(col.base) || col.base.kind === "json" || col.base.kind === "opaque") {
    notYet(`Compiling isIn(frame) over non-scalar ${rt.text || rt.kind}`);
  }
  const values = subData.colData[0]!;
  const items: TypedVal[] = [];
  for (let i = 0; i < subData.numRows; i++) {
    const v = values[i]!;
    if (v === null) continue;
    items.push({ v, base: col.base });
  }
  activeInSubCache?.set(node, items);
  return items;
}

function evalRowExpr(
  node: Node,
  rowIdx: number,
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
  env?: ReadonlyMap<string, TypedVal>,
  winCache?: WindowCache,
): TypedVal {
  switch (node.kind) {
    case "subquery":
      return evalSubquery(node);
    case "inSubquery": {
      const target = evalRowExpr(node.arg, rowIdx, data, colIndex, env, winCache);
      const items = evalInSubquery(node);
      if (items.length === 0) return { v: false, base: BOOL_DTYPE };
      if (target.v === null) return { v: null, base: BOOL_DTYPE };
      if (typeof target.v === "number" && Number.isNaN(target.v)) return { v: false, base: BOOL_DTYPE };
      for (const item of items) {
        if (typeof item.v === "number" && Number.isNaN(item.v)) continue;
        if (compareNonNull(target.v, target.base, item.v, item.base, false) === 0) {
          return { v: true, base: BOOL_DTYPE };
        }
      }
      return { v: false, base: BOOL_DTYPE };
    }
    case "col": {
      const idx = colIndex.get(node.name);
      if (idx === undefined) fail("E-NAME", `There is no column ${JSON.stringify(node.name)}.`);
      return { v: data.colData[idx]![rowIdx]!, base: data.cols[idx]!.base };
    }
    case "var": {
      const bound = env?.get(node.name);
      if (!bound) fail("E-NAME", `Unbound lambda variable ${JSON.stringify(node.name)}.`);
      return bound;
    }
    case "window":
    case "shift": {
      const cached = winCache?.get(node);
      if (!cached) return unsupported(`${node.kind === "shift" ? "shift()" : "Window"} expression evaluated outside supported row stage in toLocal().`);
      return cached[rowIdx]!;
    }
    case "lit":
      return fromLiteral(node.type, node.value);
    case "param": {
      const bound = activeParams?.get(node.name);
      if (!bound) fail("E-UNBOUND", `Required parameter not bound: ${node.name} (S26).`);
      return bound;
    }
    case "relativeTime": {
      if (activeNowNs === undefined) {
        fail(
          "E-PARAM",
          "Relative time expression (ago() / now() / last()) in toLocal() requires an explicit { now } ISO timestamp on toLocal(), last(), or collect()/head()/show()/describe() (L10).",
        );
      }
      const instantNs = activeNowNs - BigInt(node.back.ns);
      if (node.date === undefined) return { v: instantNs, base: INSTANT_BASE };
      // Decision 0069: first Date in `node.date` beginning at or after `instantNs`: addDays(toDate32(instantNs - 1ns, zone), 1).
      const secsBefore = floorDivBig(instantNs - 1n, 1_000_000_000n);
      const wp = localWallParts(secsBefore, node.date);
      const dayIdx = daysFromCivil(BigInt(wp.y), BigInt(wp.m), BigInt(wp.d)) + 1n;
      return { v: dayIdx, base: DATE32_BASE };
    }
    case "unary": {
      const a = evalRowExpr(node.arg, rowIdx, data, colIndex, env, winCache);
      switch (node.op) {
        case "IS_NULL": return { v: a.v === null, base: BOOL_DTYPE };
        case "IS_NAN": return { v: a.v === null ? null : typeof a.v === "number" && Number.isNaN(a.v), base: BOOL_DTYPE };
        case "NAN_TO_NULL": return { v: typeof a.v === "number" && Number.isNaN(a.v) ? null : a.v, base: a.base };
        case "IS_FINITE": return { v: a.v === null ? null : typeof a.v === "number" && Number.isFinite(a.v), base: BOOL_DTYPE };
        case "IS_INFINITE": return { v: a.v === null ? null : typeof a.v === "number" && !Number.isFinite(a.v) && !Number.isNaN(a.v), base: BOOL_DTYPE };
        case "FINITE_OR_NULL": return { v: a.v === null || (typeof a.v === "number" && !Number.isFinite(a.v)) ? null : a.v, base: a.base };
        case "NOT": return { v: a.v === null ? null : !(a.v as boolean), base: BOOL_DTYPE };
        case "NEG": {
          const outBase: ChDtype = a.base.kind === "int" && !a.base.signed
            ? { kind: "int", bits: Math.min(a.base.bits * 2, 256) as 16 | 32 | 64 | 128 | 256, signed: true }
            : a.base;
          if (a.v === null) return { v: null, base: outBase };
          if (typeof a.v === "bigint") {
            return { v: outBase.kind === "int" ? wrapInt(-a.v, outBase.bits, true) : -a.v, base: outBase };
          }
          return { v: -(a.v as number), base: outBase };
        }
        case "ABS": {
          const outBase: ChDtype = a.base.kind === "int" ? { kind: "int", bits: a.base.bits, signed: false } : a.base;
          if (a.v === null) return { v: null, base: outBase };
          if (typeof a.v === "bigint") {
            const x = a.v < 0n ? -a.v : a.v;
            return { v: outBase.kind === "int" ? wrapInt(x, outBase.bits, false) : x, base: outBase };
          }
          return { v: Math.abs(a.v as number), base: outBase };
        }
      }
    }
    case "bin": {
      const l = evalRowExpr(node.lhs, rowIdx, data, colIndex, env, winCache);
      const r = evalRowExpr(node.rhs, rowIdx, data, colIndex, env, winCache);
      if (node.op === "AND") {
        if (l.v === false || r.v === false) return { v: false, base: BOOL_DTYPE };
        if (l.v === null || r.v === null) return { v: null, base: BOOL_DTYPE };
        return { v: Boolean(l.v) && Boolean(r.v), base: BOOL_DTYPE };
      }
      if (node.op === "OR") {
        if (l.v === true || r.v === true) return { v: true, base: BOOL_DTYPE };
        if (l.v === null || r.v === null) return { v: null, base: BOOL_DTYPE };
        return { v: Boolean(l.v) || Boolean(r.v), base: BOOL_DTYPE };
      }
      if (node.op === "EQ_NULL_SAFE") {
        return { v: evalEq(l.v, l.base, r.v, r.base, true), base: BOOL_DTYPE };
      }
      if (node.op === "EQ" || node.op === "NEQ") {
        const eq = evalEq(l.v, l.base, r.v, r.base, false);
        return { v: eq === null ? null : node.op === "EQ" ? eq : !eq, base: BOOL_DTYPE };
      }
      if (l.v === null || r.v === null) {
        return { v: null, base: binaryResultBase(node.op, l.base, r.base) };
      }
      if (node.op === "LT" || node.op === "LTE" || node.op === "GT" || node.op === "GTE") {
        const lNaN = typeof l.v === "number" && Number.isNaN(l.v);
        const rNaN = typeof r.v === "number" && Number.isNaN(r.v);
        if (lNaN || rNaN) return { v: false, base: BOOL_DTYPE };
        const c = compareNonNull(l.v, l.base, r.v, r.base, false);
        const res = node.op === "LT" ? c < 0 : node.op === "LTE" ? c <= 0 : node.op === "GT" ? c > 0 : c >= 0;
        return { v: res, base: BOOL_DTYPE };
      }
      if (node.op === "DIV") {
        return { v: toFloatValue(l.v, l.base) / toFloatValue(r.v, r.base), base: FLOAT64_DTYPE };
      }
      if (node.op === "POW") {
        const x = toFloatValue(l.v, l.base);
        const y = toFloatValue(r.v, r.base);
        // IEEE 754 pow rules matching ClickHouse (test/reference.ts): pow(1, NaN) = 1, pow(-1, ±Inf) = 1.
        const p = x === 1 ? 1 : x === -1 && !Number.isFinite(y) && !Number.isNaN(y) ? 1 : Math.pow(x, y);
        return { v: p, base: FLOAT64_DTYPE };
      }
      if (
        (l.base.kind === "decimal" || r.base.kind === "decimal") &&
        (l.base.kind === "decimal" || l.base.kind === "int") &&
        (r.base.kind === "decimal" || r.base.kind === "int")
      ) {
        const outBase = binaryArithBase(node.op, l.base, r.base) as Extract<ChDtype, { kind: "decimal" }>;
        const ls = l.base.kind === "decimal" ? l.base.scale : 0;
        const rs = r.base.kind === "decimal" ? r.base.scale : 0;
        const a = l.v as bigint;
        const b = r.v as bigint;
        const units =
          node.op === "MUL"
            ? a * b
            : a * 10n ** BigInt(outBase.scale - ls) + (node.op === "ADD" ? b : -b) * 10n ** BigInt(outBase.scale - rs);
        return { v: outBase.precision <= 38 ? checkDecimalBits(units, outBase, `Decimal ${node.op}`) : units, base: outBase };
      }
      if (l.base.kind === "int" && r.base.kind === "int") {
        const a = l.v as bigint;
        const b = r.v as bigint;
        const outBase = binaryArithBase(node.op, l.base, r.base) as Extract<ChDtype, { kind: "int" }>;
        if (node.op === "INT_DIV_OR_NULL" || node.op === "MOD_OR_NULL") {
          const least = outBase.signed ? -(1n << BigInt(outBase.bits - 1)) : 0n;
          if (b === 0n || (outBase.signed && a === least && b === -1n)) return { v: null, base: outBase };
          let q = a / b;
          if (a % b !== 0n && (a < 0n) !== (b < 0n)) q -= 1n;
          return { v: wrapInt(node.op === "MOD_OR_NULL" ? a - b * q : q, outBase.bits, outBase.signed), base: outBase };
        }
        const raw = node.op === "ADD" ? a + b : node.op === "SUB" ? a - b : a * b;
        return { v: wrapInt(raw, outBase.bits, outBase.signed), base: outBase };
      }
      const x = toFloatValue(l.v, l.base);
      const y = toFloatValue(r.v, r.base);
      if (node.op === "INT_DIV_OR_NULL" || node.op === "MOD_OR_NULL") {
        const outBase = l.base.kind === "float" ? l.base : FLOAT64_DTYPE;
        if (y === 0) return { v: null, base: outBase };
        const q = Math.floor(x / y);
        const val = node.op === "MOD_OR_NULL" ? x - y * q : q;
        return { v: l.base.kind === "float" && l.base.bits === 32 ? Math.fround(val) : val, base: outBase };
      }
      const res = node.op === "ADD" ? x + y : node.op === "SUB" ? x - y : x * y;
      return { v: res, base: FLOAT64_DTYPE };
    }
    case "in": {
      // S27: isIn is the OR of eq over the list (3-valued logic).
      const target = evalRowExpr(node.arg, rowIdx, data, colIndex, env, winCache);
      if (node.values.length === 0) return { v: false, base: BOOL_DTYPE };
      const firstVal = node.values[0]!;
      if (node.values.length === 1 && firstVal.kind === "param" && firstVal.many) {
        const listVals = activeParamLists?.get(firstVal.name);
        if (!listVals) fail("E-UNBOUND", `Required parameter not bound: ${firstVal.name} (S26).`);
        if (listVals.length === 0) return { v: false, base: BOOL_DTYPE };
        if (target.v === null) return { v: null, base: BOOL_DTYPE };
        let sawNull = false;
        for (const item of listVals) {
          if (item.v === null) continue;
          const eq = evalEq(target.v, target.base, item.v, item.base, false);
          if (eq === true) return { v: true, base: BOOL_DTYPE };
          if (eq === null) sawNull = true;
        }
        return { v: sawNull ? null : false, base: BOOL_DTYPE };
      }
      if (target.v === null) return { v: null, base: BOOL_DTYPE };
      let sawNull = false;
      for (const itemNode of node.values) {
        const item = evalRowExpr(itemNode, rowIdx, data, colIndex, env, winCache);
        const eq = evalEq(target.v, target.base, item.v, item.base, false);
        if (eq === true) return { v: true, base: BOOL_DTYPE };
        if (eq === null) sawNull = true;
      }
      return { v: sawNull ? null : false, base: BOOL_DTYPE };
    }
    case "case": {
      const coerceCase = (res: TypedVal): TypedVal => {
        const target = inferNodeBase(node, data.cols);
        return dtypeToText(res.base) === dtypeToText(target) ? res : evalCast(res, target);
      };
      for (const [w, th] of node.branches) {
        const cond = evalRowExpr(w, rowIdx, data, colIndex, env, winCache);
        if (cond.v === true) return coerceCase(evalRowExpr(th, rowIdx, data, colIndex, env, winCache));
      }
      if (node.otherwise) return coerceCase(evalRowExpr(node.otherwise, rowIdx, data, colIndex, env, winCache));
      return { v: null, base: inferNodeBase(node, data.cols) };
    }
    case "cast":
    case "as": {
      const inner = evalRowExpr(node.arg, rowIdx, data, colIndex, env, winCache);
      const target = unwrapDtype(parseDtype(node.kind === "cast" ? node.to : node.type));
      return evalCast(inner, target);
    }
    case "decimalDiv": {
      const num = evalRowExpr(node.num, rowIdx, data, colIndex, env, winCache);
      const den = evalRowExpr(node.den, rowIdx, data, colIndex, env, winCache);
      const nb = num.base;
      const db = den.base;
      const isWide = (d: ChDtype): boolean => (d.kind === "decimal" && d.precision > 38) || (d.kind === "int" && d.bits > 128);
      const precision = isWide(nb) || isWide(db) ? 76 : 38;
      const outBase: ChDtype = { kind: "decimal", precision, scale: node.scale };
      if (num.v === null || den.v === null) return { v: null, base: outBase };
      const b = den.v as bigint;
      if (b === 0n) return { v: null, base: outBase };
      const sa = nb.kind === "decimal" ? nb.scale : 0;
      const sb = db.kind === "decimal" ? db.scale : 0;
      const numScaled = (num.v as bigint) * 10n ** BigInt(node.scale + sb);
      const denScaled = b * 10n ** BigInt(sa);
      const q = node.rounding === "truncate" ? numScaled / denScaled : divRoundHalfAway(numScaled, denScaled);
      return { v: precision <= 38 ? checkDecimalBits(q, outBase, "decimal division") : q, base: outBase };
    }
    case "at": {
      const mapVal = evalRowExpr(node.base, rowIdx, data, colIndex, env, winCache);
      const keyVal = evalRowExpr(node.key, rowIdx, data, colIndex, env, winCache);
      const keyBase = mapVal.base.kind === "map" ? unwrapDtype(mapVal.base.key) : mapVal.base;
      const valBase = mapVal.base.kind === "map" ? unwrapDtype(mapVal.base.value) : FLOAT64_DTYPE;
      const miss = isCompositeBase(valBase) ? defaultValueForDtype(valBase) : null;
      if (mapVal.v === null || keyVal.v === null) return { v: miss, base: valBase };
      if (typeof keyVal.v === "number" && Number.isNaN(keyVal.v)) return { v: miss, base: valBase };
      if (mapVal.v instanceof Map) {
        for (const [mk, mv] of mapVal.v) {
          if (mk === null || mk === undefined) continue;
          const ik = toInternal(mk, keyBase);
          if (typeof ik === "number" && Number.isNaN(ik)) continue;
          if (compareNonNull(ik, keyBase, keyVal.v, keyVal.base, false) === 0) {
            return { v: toInternal(mv, valBase), base: valBase };
          }
        }
      }
      return { v: miss, base: valBase };
    }
    case "geo": {
      const spec = GEO_OPS[node.op];
      const evArgs = node.args.map((a) => evalRowExpr(a, rowIdx, data, colIndex, env, winCache));
      const argGeoKinds = evArgs.map((a) => (a.base.kind === "geo" ? a.base.geo : undefined));
      const res = evalGeoLocal(node.op, evArgs.map((a) => a.v), argGeoKinds);
      const outBase = rtToBase(spec.ret);
      return { v: res === null ? null : toInternal(res, outBase), base: outBase };
    }
    case "builtin": {
      const handler = BUILTIN_LOCAL[node.name as Builtin];
      if (!handler || !handler.supported) {
        return unsupported(handler?.reason ?? `Built-in ${JSON.stringify(node.name)} is not supported in toLocal().`);
      }
      const recv = evalRowExpr(node.args[0]!, rowIdx, data, colIndex, env, winCache);
      const envRts = (): Map<string, RType> | undefined => {
        if (!env) return undefined;
        const m = new Map<string, RType>();
        for (const [k, tv] of env) m.set(k, rtOfBase(tv.base));
        return m;
      };
      if (
        recv.v === null &&
        node.name !== "coalesce" &&
        node.name !== "str.split" &&
        node.name !== "str.extractAll" &&
        node.name !== "jsonKeys" &&
        node.name !== "jsonPath" &&
        node.name !== "tupleAt" &&
        node.name !== "tupleField"
      ) {
        return { v: null, base: rtToBase(inferNodeRt(node, data.cols, envRts())) };
      }
      return handler.eval(recv, node, {
        arg: (i) => evalRowExpr(node.args[i]!, rowIdx, data, colIndex, env, winCache),
        argRt: (i) => inferNodeRt(node.args[i]!, data.cols, envRts()),
        evalBody: (body, varName, val) => {
          const nextEnv = new Map(env);
          nextEnv.set(varName, val);
          return evalRowExpr(body, rowIdx, data, colIndex, nextEnv, winCache);
        },
        inferBodyRt: (body, varName, itemRt) => {
          const nextVars = envRts() ?? new Map<string, RType>();
          nextVars.set(varName, itemRt);
          return inferNodeRt(body, data.cols, nextVars);
        },
        recvRt: () => inferNodeRt(node.args[0]!, data.cols, envRts()),
        rtToDtype,
        unwrapDtype,
        isCompositeBase,
        defaultValueForDtype,
        toInternal,
        fromInternal,
        toFloatValue,
        evalCast,
        compareNonNull,
        calerf,
        roundHalfEvenNum,
        roundHalfEvenBig,
        wrapInt,
        floorDivBig,
        ymdFromDays,
        instantPrecision,
        localWallParts,
        wallToUtc,
        groupKeyIdentity,
        compareSortKey,
        unsupported,
      });
    }
    case "call": {
      if (node.fn === "tuple" && node.params.length === 0) {
        const items = node.args.map((a) => evalRowExpr(a, rowIdx, data, colIndex, env, winCache));
        const elems = items.map((it, idx) => {
          const isNull = it.v === null;
          const inferred = inferNodeRt(node.args[idx]!, data.cols);
          const dtype = inferred.nullable || isNull ? ({ kind: "nullable" as const, inner: unwrapDtype(it.base) }) : unwrapDtype(it.base);
          return Object.freeze({ dtype });
        });
        return {
          v: items.map((it) => it.v),
          base: { kind: "tuple", elements: Object.freeze(elems) },
        };
      }
      return unsupported(`Server function ${JSON.stringify(node.fn)} is not supported in toLocal().`);
    }
    default:
      return unsupported(`Expression node ${JSON.stringify(node.kind)} is not supported in toLocal().`);
  }
}

/** Round `num / den` half-away-from-zero (S13 decimal mean & wavg). */
function divRoundHalfAway(num: bigint, den: bigint): bigint {
  const neg = (num < 0n) !== (den < 0n);
  const a = num < 0n ? -num : num;
  const b = den < 0n ? -den : den;
  const q = a / b;
  const r = a % b;
  const rounded = r * 2n >= b ? q + 1n : q;
  return neg ? -rounded : rounded;
}

function evalAggNode(
  node: Node,
  rowIndices: readonly number[],
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
  winCache?: WindowCache,
  aggOverrides?: ReadonlyMap<Node, TypedVal>,
): TypedVal {
  if (node.kind === "agg") {
    if (aggOverrides?.has(node)) return aggOverrides.get(node)!;
    const activeWhere = node.where && activeOmittedParams?.size ? keep(node.where, activeOmittedParams) : node.where;
    const baseMatching = activeWhere
      ? rowIndices.filter((r) => evalRowExpr(activeWhere, r, data, colIndex, undefined, winCache).v === true)
      : rowIndices;
    const matching = (() => {
      if (!node.distinct || node.args.length === 0) return baseMatching;
      const seen = new Set<string>();
      const dedup: number[] = [];
      for (const r of baseMatching) {
        const vals = node.args.map((a) => evalRowExpr(a, r, data, colIndex, undefined, winCache));
        if (vals.some((tv) => tv.v === null)) continue;
        const key = vals.map((tv) => groupKeyIdentity(tv.v, tv.base)).join("\u0000");
        if (!seen.has(key)) {
          seen.add(key);
          dedup.push(r);
        }
      }
      return dedup;
    })();

    switch (node.kernel) {
      case "count": {
        if (node.args.length === 0) return { v: BigInt(matching.length), base: UINT64_DTYPE };
        let cnt = 0n;
        for (const r of matching) {
          if (evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v !== null) cnt++;
        }
        return { v: cnt, base: UINT64_DTYPE };
      }
      case "nunique": {
        const seen = new Set<string>();
        for (const r of matching) {
          const tv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (tv.v !== null) seen.add(groupKeyIdentity(tv.v, tv.base));
        }
        return { v: BigInt(seen.size), base: UINT64_DTYPE };
      }
      case "sum": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const minCount = node.options.minCount;
        let countNonNull = 0;
        if (argBase.kind === "bool") {
          let total = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              countNonNull++;
              if (v === true) total++;
            }
          }
          return { v: minCount !== undefined && countNonNull < minCount ? null : total, base: UINT64_DTYPE };
        }
        if (argBase.kind === "int") {
          const bits = (argBase.bits < 64 ? 64 : argBase.bits) as 64 | 128 | 256;
          const outBase: ChDtype = { kind: "int", bits, signed: argBase.signed };
          let total = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              countNonNull++;
              total += v as bigint;
            }
          }
          return { v: minCount !== undefined && countNonNull < minCount ? null : wrapInt(total, bits, argBase.signed), base: outBase };
        }
        if (argBase.kind === "float") {
          let total = 0;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              countNonNull++;
              total += v as number;
            }
          }
          return { v: minCount !== undefined && countNonNull < minCount ? null : total, base: FLOAT64_DTYPE };
        }
        if (argBase.kind === "decimal") {
          const p = argBase.precision > 38 ? 76 : 38;
          const outBase: ChDtype = { kind: "decimal", precision: p, scale: argBase.scale };
          let total = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              countNonNull++;
              total += v as bigint;
            }
          }
          if (minCount !== undefined && countNonNull < minCount) return { v: null, base: outBase };
          return { v: p <= 38 ? checkDecimalBits(total, outBase, "sum()") : total, base: outBase };
        }
        return unsupported(`sum() on ${argBase.kind} is not supported in toLocal().`);
      }
      case "min":
      case "max": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const dir = node.kernel === "max" ? 1 : -1;
        let best: unknown = null;
        let sawNaN = false;
        for (const r of matching) {
          const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (v === null) continue;
          // S3: min and max skip NaN when non-NaN values exist, and return NaN if all non-NULL values are NaN.
          if (typeof v === "number" && Number.isNaN(v)) {
            sawNaN = true;
            continue;
          }
          if (best === null || compareNonNull(v, argBase, best, argBase, true) * dir > 0) best = v;
        }
        return { v: best === null && sawNaN ? Number.NaN : best, base: argBase };
      }
      case "quantile": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const p = Number(node.options.p ?? "0.5");
        const xs: number[] = [];
        let sawNaN = false;
        for (const r of matching) {
          const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (v === null) continue;
          if (typeof v === "number" && Number.isNaN(v)) {
            sawNaN = true;
            continue;
          }
          xs.push(toFloatValue(v, argBase));
        }
        if (xs.length === 0) return { v: sawNaN ? Number.NaN : null, base: FLOAT64_DTYPE };
        xs.sort((a, b) => compareNonNull(a, FLOAT64_DTYPE, b, FLOAT64_DTYPE, true));
        const h = (xs.length - 1) * p;
        const low = Math.floor(h);
        const q = low + 1 >= xs.length ? xs[xs.length - 1]! : xs[low]! + (h - low) * (xs[low + 1]! - xs[low]!);
        return { v: q, base: FLOAT64_DTYPE };
      }
      case "quantiles": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const ps = (node.options.ps ?? ["0.5"]).map(Number);
        const arrBase: ChDtype = { kind: "array", item: FLOAT64_DTYPE };
        const xs: number[] = [];
        let sawNaN = false;
        for (const r of matching) {
          const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (v === null) continue;
          if (typeof v === "number" && Number.isNaN(v)) {
            sawNaN = true;
            continue;
          }
          xs.push(toFloatValue(v, argBase));
        }
        if (xs.length === 0) return { v: sawNaN ? ps.map(() => Number.NaN) : [], base: arrBase };
        xs.sort((a, b) => compareNonNull(a, FLOAT64_DTYPE, b, FLOAT64_DTYPE, true));
        const out = ps.map((p) => {
          const h = (xs.length - 1) * p;
          const low = Math.floor(h);
          return low + 1 >= xs.length ? xs[xs.length - 1]! : xs[low]! + (h - low) * (xs[low + 1]! - xs[low]!);
        });
        return { v: out, base: arrBase };
      }
      case "topK": {
        const rawBase = inferNodeBase(node.args[0]!, data.cols);
        const itemBase = unwrapDtype(rawBase);
        const arrBase: ChDtype = { kind: "array", item: itemBase };
        const k = node.options.n ?? 1;
        const counts = new Map<string, { val: unknown; count: number; first: number }>();
        let seq = 0;
        for (const r of matching) {
          const tv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (tv.v === null) continue;
          const key = groupKeyIdentity(tv.v, tv.base);
          const entry = counts.get(key);
          if (entry) {
            entry.count++;
          } else {
            const rawVal = tv.base.kind === "float" && Object.is(tv.v, -0) ? 0 : tv.v;
            counts.set(key, { val: fromInternal(rawVal, unwrapDtype(tv.base)), count: 1, first: seq++ });
          }
        }
        const sorted = [...counts.values()].sort((a, b) => (b.count !== a.count ? b.count - a.count : a.first - b.first));
        return { v: sorted.slice(0, k).map((e) => e.val), base: arrBase };
      }
      case "windowFunnel": {
        const tsBase = inferNodeBase(node.args[0]!, data.cols);
        const winOpt = node.options.window!;
        const windowTicks =
          tsBase.kind === "date"
            ? BigInt((winOpt as FixedDuration).ns) / 86_400_000_000_000n
            : tsBase.kind === "datetime"
              ? BigInt((winOpt as FixedDuration).ns) / 1_000_000_000n
              : tsBase.kind === "datetime64"
                ? BigInt((winOpt as FixedDuration).ns) / (10n ** BigInt(9 - tsBase.precision))
                : BigInt(winOpt as number);
        const condNodes = node.args.slice(1);
        const wfRows: { readonly t: bigint; readonly conds: readonly boolean[] }[] = [];
        for (const r of matching) {
          const tsVal = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (tsVal === null) continue;
          const t = typeof tsVal === "bigint" ? tsVal : BigInt(tsVal as number);
          const conds = condNodes.map((c) => evalRowExpr(c, r, data, colIndex, undefined, winCache).v === true);
          wfRows.push({ t, conds });
        }
        return { v: BigInt(evalWindowFunnel(wfRows, windowTicks, node.options.mode)), base: UINT8_DTYPE };
      }
      case "first":
      case "last": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const order = node.options.orderBy ?? [];
        const seen: { val: TypedVal; keys: TypedVal[] }[] = [];
        for (const r of matching) {
          const val = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (val.v === null) continue;
          const keys = order.length ? order.map((k) => evalRowExpr(k.expr, r, data, colIndex, undefined, winCache)) : [];
          seen.push({ val, keys });
        }
        if (seen.length === 0) {
          return { v: argBase.kind === "array" || argBase.kind === "map" ? defaultValueForDtype(argBase) : null, base: argBase };
        }
        if (order.length) {
          seen.sort((a, b) => {
            for (let i = 0; i < order.length; i++) {
              const c = compareSortKey(a.keys[i]!.v, b.keys[i]!.v, a.keys[i]!.base, order[i]!);
              if (c !== 0) return c;
            }
            return 0;
          });
        }
        return node.kernel === "first" ? seen[0]!.val : seen[seen.length - 1]!.val;
      }
      case "ewm": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        if (!isNumericBase(argBase)) {
          fail("E-TYPE", `ewm() requires a numeric expression, not ${argBase.kind}.`);
        }
        const order = node.options.orderBy ?? [];
        if (!order.length) fail("E-ORDER", "ewm() requires orderBy in toLocal().");
        const halflife = node.options.halflife!;
        const timed = !("rows" in halflife);
        const seen: { readonly x: number; readonly keys: readonly TypedVal[] }[] = [];
        for (const r of matching) {
          const val = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (val.v === null) continue;
          const keys = order.map((k) => evalRowExpr(k.expr, r, data, colIndex, undefined, winCache));
          if (timed && keys[0]!.v === null) continue;
          seen.push({ x: toFloatValue(val.v, val.base), keys });
        }
        const n = seen.length;
        if (n === 0) return { v: null, base: FLOAT64_DTYPE };
        seen.sort((a, b) => {
          for (let i = 0; i < order.length; i++) {
            const c = compareSortKey(a.keys[i]!.v, b.keys[i]!.v, a.keys[i]!.base, order[i]!);
            if (c !== 0) return c;
          }
          return 0;
        });
        const h = timed ? Number(halflife.ns) : (halflife as { readonly rows: number }).rows;
        let top = 0;
        let bottom = 0;
        if (timed) {
          const k0Base = seen[0]!.keys[0]!.base;
          if (k0Base.kind !== "datetime" && k0Base.kind !== "datetime64") {
            if (k0Base.kind === "date") notYet("ewm() with a halflife in time over a Date");
            fail("E-TYPE", `ewm() with a time-based halflife requires the first orderBy key to be a timestamp, not ${k0Base.kind}.`);
          }
          const scale = 10n ** BigInt(9 - instantPrecision(k0Base));
          const last = seen[n - 1]!.keys[0]!.v as bigint;
          for (let i = 0; i < n; i++) {
            const t = seen[i]!.keys[0]!.v as bigint;
            const diffTicks = last >= t ? last - t : t - last;
            const w = 2 ** -(Number(diffTicks * scale) / h);
            const x = seen[i]!.x;
            top += x * w;
            bottom += w;
          }
        } else {
          for (let i = 0; i < n; i++) {
            const w = 2 ** -((n - 1 - i) / h);
            const x = seen[i]!.x;
            top += x * w;
            bottom += w;
          }
        }
        return { v: top / bottom, base: FLOAT64_DTYPE };
      }
      case "argMax":
      case "argMin": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const ord = node.options.orderBy;
        if (ord?.length) {
          let best: { readonly val: TypedVal; readonly keys: readonly TypedVal[] } | undefined;
          const beatsOrd = (a: readonly TypedVal[], b: readonly TypedVal[]): boolean => {
            for (let i = 0; i < ord.length; i++) {
              const av = a[i]!.v;
              const bv = b[i]!.v;
              const base = a[i]!.base;
              const spec = ord[i]!;
              if (av === null || bv === null) {
                if (av === null && bv === null) continue;
                return spec.nulls === "first" ? av === null : av !== null;
              }
              if (base.kind === "float") {
                const an = Number.isNaN(av as number);
                const bn = Number.isNaN(bv as number);
                if (an || bn) {
                  if (an && bn) continue;
                  return !an;
                }
              }
              const c = compareNonNull(av, base, bv, base, true);
              if (c !== 0) {
                const wantMax = (node.kernel === "argMax") === (spec.dir === "asc");
                return wantMax ? c > 0 : c < 0;
              }
            }
            return false;
          };
          for (const r of matching) {
            const val = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
            if (val.v === null) continue;
            const ks = ord.map((k) => evalRowExpr(k.expr, r, data, colIndex, undefined, winCache));
            if (!best || beatsOrd(ks, best.keys)) best = { val, keys: ks };
          }
          if (!best) {
            return { v: argBase.kind === "array" || argBase.kind === "map" ? defaultValueForDtype(argBase) : null, base: argBase };
          }
          return best.val;
        }
        const keyExprs = node.args.slice(1);
        const singleKey = keyExprs.length === 1;
        const maximize = node.kernel === "argMax";
        let best: { readonly val: TypedVal; readonly keys: readonly TypedVal[] } | undefined;
        const beats = (a: readonly TypedVal[], b: readonly TypedVal[]): boolean => {
          for (let i = 0; i < a.length; i++) {
            const av = a[i]!.v;
            const bv = b[i]!.v;
            const base = a[i]!.base;
            if (av === null || bv === null) {
              if (av === null && bv === null) continue;
              return av !== null;
            }
            if (base.kind === "float") {
              const an = Number.isNaN(av as number);
              const bn = Number.isNaN(bv as number);
              if (an || bn) {
                if (an && bn) continue;
                return !an;
              }
            }
            const c = compareNonNull(av, base, bv, base, true);
            if (c !== 0) return maximize ? c > 0 : c < 0;
          }
          return false;
        };
        for (const r of matching) {
          const val = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (val.v === null) continue;
          const ks = keyExprs.map((kExpr) => evalRowExpr(kExpr, r, data, colIndex, undefined, winCache));
          if (singleKey ? ks[0]!.v === null : ks.some((k) => k.v === null)) continue;
          if (!best || beats(ks, best.keys)) best = { val, keys: ks };
        }
        if (!best) {
          return { v: argBase.kind === "array" || argBase.kind === "map" ? defaultValueForDtype(argBase) : null, base: argBase };
        }
        return best.val;
      }
      case "groupArray":
      case "groupUniqArray": {
        const rawBase = inferNodeBase(node.args[0]!, data.cols);
        const itemBase = unwrapDtype(rawBase);
        const arrBase: ChDtype = { kind: "array", item: itemBase };
        const uniq = node.kernel === "groupUniqArray" || node.distinct;
        const seen = uniq ? new Set<string>() : undefined;
        const out: unknown[] = [];
        for (const r of matching) {
          const tv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (tv.v === null) continue;
          if (seen) {
            const key = groupKeyIdentity(tv.v, tv.base);
            if (seen.has(key)) continue;
            seen.add(key);
          }
          const rawVal = tv.base.kind === "float" && Object.is(tv.v, -0) ? 0 : tv.v;
          out.push(fromInternal(rawVal, unwrapDtype(tv.base)));
        }
        return { v: out, base: arrBase };
      }
      case "stringAgg": {
        const sep = node.options.sep ?? "";
        const seen = node.distinct ? new Set<string>() : undefined;
        const out: string[] = [];
        for (const r of matching) {
          const tv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (tv.v === null) continue;
          const s = String(tv.v);
          if (seen) {
            if (seen.has(s)) continue;
            seen.add(s);
          }
          out.push(s);
        }
        return { v: out.length === 0 ? null : out.join(sep), base: STRING_DTYPE };
      }
      case "any":
      case "anyLast": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        let picked: TypedVal | undefined;
        if (node.kernel === "any") {
          for (const r of matching) {
            const tv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
            if (tv.v !== null) {
              picked = tv;
              break;
            }
          }
        } else {
          for (let i = matching.length - 1; i >= 0; i--) {
            const tv = evalRowExpr(node.args[0]!, matching[i]!, data, colIndex, undefined, winCache);
            if (tv.v !== null) {
              picked = tv;
              break;
            }
          }
        }
        if (!picked) {
          return { v: argBase.kind === "array" || argBase.kind === "map" ? defaultValueForDtype(argBase) : null, base: argBase };
        }
        return picked;
      }
      case "mean": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        if (argBase.kind === "decimal") {
          const p = argBase.precision > 38 ? 76 : 38;
          const outBase: ChDtype = { kind: "decimal", precision: p, scale: argBase.scale };
          let total = 0n;
          let cnt = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              total += v as bigint;
              cnt++;
            }
          }
          return { v: cnt === 0n ? null : divRoundHalfAway(total, cnt), base: outBase };
        }
        if (argBase.kind === "int" || argBase.kind === "bool") {
          let total = 0n;
          let cnt = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              total += typeof v === "boolean" ? (v ? 1n : 0n) : (v as bigint);
              cnt++;
            }
          }
          return { v: cnt === 0n ? null : exactRatioToFloat64(total, cnt), base: FLOAT64_DTYPE };
        }
        if (argBase.kind === "float") {
          let total = 0;
          let cnt = 0;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (v !== null) {
              total += v as number;
              cnt++;
            }
          }
          return { v: cnt === 0 ? null : total / cnt, base: FLOAT64_DTYPE };
        }
        return unsupported(`mean() on ${argBase.kind} is not supported in toLocal().`);
      }
      case "var":
      case "std": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const ddof = node.options.ddof ?? 1;
        const xs: number[] = [];
        for (const r of matching) {
          const v = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (v !== null) xs.push(toFloatValue(v, argBase));
        }
        const n = xs.length;
        // S12: fewer than ddof + 1 values return NULL.
        if (n < ddof + 1) return { v: null, base: FLOAT64_DTYPE };
        // S3 / S12: any NaN or infinite input yields NaN.
        for (let i = 0; i < n; i++) if (!Number.isFinite(xs[i]!)) return { v: Number.NaN, base: FLOAT64_DTYPE };
        let same = true;
        for (let i = 1; i < n; i++) if (xs[i]! !== xs[0]!) { same = false; break; }
        if (same) return { v: 0, base: FLOAT64_DTYPE };
        let sum = 0;
        for (let i = 0; i < n; i++) sum += xs[i]!;
        const mean = sum / n;
        let ss = 0;
        for (let i = 0; i < n; i++) {
          const d = xs[i]! - mean;
          ss += d * d;
        }
        const variance = ss / (n - ddof);
        return { v: node.kernel === "std" ? Math.sqrt(variance) : variance, base: FLOAT64_DTYPE };
      }
      case "cov":
      case "corr": {
        const xBase = inferNodeBase(node.args[0]!, data.cols);
        const yBase = inferNodeBase(node.args[1]!, data.cols);
        const ddof = node.kernel === "corr" ? 1 : (node.options.ddof ?? 1);
        const xs: number[] = [];
        const ys: number[] = [];
        for (const r of matching) {
          const xv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (xv === null) continue;
          const yv = evalRowExpr(node.args[1]!, r, data, colIndex, undefined, winCache).v;
          if (yv === null) continue;
          xs.push(toFloatValue(xv, xBase));
          ys.push(toFloatValue(yv, yBase));
        }
        const n = xs.length;
        // S12 / S21: joint non-NULL pairs; NULL below 2 for corr or below ddof + 1 for cov.
        if (n < (node.kernel === "corr" ? 2 : ddof + 1)) return { v: null, base: FLOAT64_DTYPE };
        for (let i = 0; i < n; i++) {
          if (!Number.isFinite(xs[i]!) || !Number.isFinite(ys[i]!)) return { v: Number.NaN, base: FLOAT64_DTYPE };
        }
        let sx = 0, sy = 0;
        for (let i = 0; i < n; i++) { sx += xs[i]!; sy += ys[i]!; }
        const mx = sx / n;
        const my = sy / n;
        let sxx = 0, syy = 0, sxy = 0;
        for (let i = 0; i < n; i++) {
          const dx = xs[i]! - mx;
          const dy = ys[i]! - my;
          sxx += dx * dx;
          syy += dy * dy;
          sxy += dx * dy;
        }
        if (node.kernel === "corr") {
          // S12: zero variance in either side yields 0/0 (NaN), matching ClickHouse corrStable.
          if (sxx === 0 || syy === 0) return { v: Number.NaN, base: FLOAT64_DTYPE };
          return { v: sxy / Math.sqrt(sxx * syy), base: FLOAT64_DTYPE };
        }
        if (sxx === 0 || syy === 0) return { v: 0, base: FLOAT64_DTYPE };
        return { v: sxy / (n - ddof), base: FLOAT64_DTYPE };
      }
      case "wavg": {
        const xBase = inferNodeBase(node.args[0]!, data.cols);
        const wBase = inferNodeBase(node.args[1]!, data.cols);
        if (xBase.kind === "decimal") {
          if (wBase.kind === "float") return unsupported("wavg() of Decimal by Float is not supported (S13).");
          const p = xBase.precision > 38 || (wBase.kind === "decimal" && wBase.precision > 38) ? 76 : 38;
          const outBase: ChDtype = { kind: "decimal", precision: p, scale: xBase.scale };
          let top = 0n;
          let bottom = 0n;
          let cnt = 0;
          for (const r of matching) {
            const xv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
            if (xv === null) continue;
            const wv = evalRowExpr(node.args[1]!, r, data, colIndex, undefined, winCache).v;
            if (wv === null) continue;
            const wb = typeof wv === "boolean" ? (wv ? 1n : 0n) : (wv as bigint);
            const prod = (xv as bigint) * wb;
            if (p <= 38) checkDecimalBits(prod, outBase, "wavg() product");
            top += prod;
            bottom += wb;
            cnt++;
          }
          if (cnt === 0 || bottom === 0n) return { v: null, base: outBase };
          const q = divRoundHalfAway(top, bottom);
          return { v: p <= 38 ? checkDecimalBits(q, outBase, "wavg()") : q, base: outBase };
        }
        let top = 0;
        let bottom = 0;
        let cnt = 0;
        for (const r of matching) {
          const xv = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache).v;
          if (xv === null) continue;
          const wv = evalRowExpr(node.args[1]!, r, data, colIndex, undefined, winCache).v;
          if (wv === null) continue;
          const xf = toFloatValue(xv, xBase);
          const wf = toFloatValue(wv, wBase);
          top += xf * wf;
          bottom += wf;
          cnt++;
        }
        if (cnt === 0) return { v: null, base: FLOAT64_DTYPE };
        return { v: top / bottom, base: FLOAT64_DTYPE };
      }
      default:
        return unsupported(`Reduction ${JSON.stringify(node.kernel)} is not supported in toLocal().`);
    }
  }

  // Post-agg scalar composition (e.g. `r.x.sum().div(count())`, `qf.sharpe(...).round(2)`, `count().isIn([1, 2])`).
  if (node.kind === "lit") return fromLiteral(node.type, node.value);
  if (node.kind === "param") return evalRowExpr(node, 0, data, colIndex);
  if (node.kind === "relativeTime") return evalRowExpr(node, 0, data, colIndex);
  if (node.kind === "subquery") return evalSubquery(node);
  if (
    node.kind === "unary" ||
    node.kind === "bin" ||
    node.kind === "decimalDiv" ||
    node.kind === "in" ||
    node.kind === "inSubquery" ||
    node.kind === "cast" ||
    node.kind === "as" ||
    node.kind === "at" ||
    node.kind === "case" ||
    node.kind === "builtin"
  ) {
    // Evaluate recursively by substituting sub-agg results into a single-row synthetic dataset.
    const synthCols: LocalCol[] = [];
    const synthData: unknown[][] = [];
    let counter = 0;
    const rewrite = (n: Node): Node => {
      if (n.kind === "agg") {
        const res = evalAggNode(n, rowIndices, data, colIndex, winCache, aggOverrides);
        const name = `__a${counter++}`;
        const info = Object.freeze({ name, typeText: dtypeToText(res.base), dtype: res.base });
        synthCols.push(toLocalCol(info));
        synthData.push([res.v]);
        return { kind: "col", name };
      }
      switch (n.kind) {
        case "unary": return { ...n, arg: rewrite(n.arg) };
        case "bin": return { ...n, lhs: rewrite(n.lhs), rhs: rewrite(n.rhs) };
        case "decimalDiv": return { ...n, num: rewrite(n.num), den: rewrite(n.den) };
        case "in": return { ...n, arg: rewrite(n.arg), values: n.values.map(rewrite) };
        case "inSubquery": {
          const rewrittenArg = rewrite(n.arg);
          const made: Node = { ...n, arg: rewrittenArg };
          const sub = localSubquery(n);
          if (sub) registerLocalSubquery(made, sub);
          const srv = subqueryFrame(n);
          if (srv) registerSubqueryFrame(made, srv);
          return made;
        }
        case "cast": return { ...n, arg: rewrite(n.arg) };
        case "as": return { ...n, arg: rewrite(n.arg) };
        case "at": return { ...n, base: rewrite(n.base), key: rewrite(n.key) };
        case "case": return { ...n, branches: n.branches.map(([w, th]) => [rewrite(w), rewrite(th)] as const), otherwise: n.otherwise ? rewrite(n.otherwise) : null };
        case "builtin":
        case "geo":
          return { ...n, args: n.args.map(rewrite) };
        default: return n;
      }
    };
    const rewritten = rewrite(node);
    const synthMap = new Map(synthCols.map((c, i) => [c.info.name, i]));
    return evalRowExpr(rewritten, 0, { cols: synthCols, colData: synthData, numRows: 1, order: "arbitrary" }, synthMap);
  }
  return unsupported(`Aggregate expression ${JSON.stringify(node.kind)} is not supported in toLocal().`);
}

// ---- Local step execution --------------------------------------------------

type LocalJoinHow = "inner" | "left" | "full" | "semi" | "anti" | "cross";

interface LocalLaterClock {
  readonly leftIdx: number;
  readonly rightIdx: number;
  readonly outBase: ChDtype;
}

interface LocalJoinStep {
  readonly kind: "join";
  readonly right: LocalFrameImpl;
  readonly pairs: readonly (readonly [left: string, right: string])[];
  readonly where: readonly Node[];
  readonly how: LocalJoinHow;
  readonly nullsEqual: boolean;
  readonly expect: JoinCardinality;
  readonly validate: boolean;
  readonly leftUniqueProved: boolean;
  readonly rightUniqueProved: boolean;
  readonly laterClocks: readonly LocalLaterClock[];
  readonly leftOutCols: readonly LocalCol[];
  readonly rightKeep: readonly { readonly srcIdx: number; readonly col: LocalCol }[];
}

interface LocalResampleStep {
  readonly kind: "resample";
  readonly on: string;
  readonly every: Duration;
  readonly tz: string | undefined;
  readonly label: "left" | "right";
  readonly fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCapNs?: bigint };
  readonly bucketCol: LocalCol;
  readonly by: readonly string[];
  readonly measures: readonly (readonly [string, Node, ResultColumn, ChDtype])[];
}

interface LocalAsofStep {
  readonly kind: "asofJoin";
  readonly right: LocalFrameImpl;
  readonly pairs: readonly (readonly [left: string, right: string])[];
  readonly leftTime: string;
  readonly rightTime: string;
  readonly how: "left" | "inner";
  readonly direction: "backward" | "forward";
  readonly allowExact: boolean;
  readonly tolerance: bigint | null;
  readonly tieBreak: "unique" | readonly SortKey[];
  readonly validate: { readonly valid: Node; readonly statusAs: string } | null;
  readonly recordedAt:
    | { readonly kind: "pair"; readonly left: string; readonly right: string; readonly allowExact: boolean }
    | { readonly kind: "cutoff"; readonly pred: Node }
    | null;
  readonly leftOutCols: readonly LocalCol[];
  readonly rightKeep: readonly { readonly srcIdx: number; readonly col: LocalCol }[];
  readonly statusCol: LocalCol | null;
}

const EMPTY_LEDGER: Ledger = /* @__PURE__ */ Object.freeze({ laws: /* @__PURE__ */ Object.freeze([]), entries: /* @__PURE__ */ Object.freeze([]) });
const JOIN_VALIDATE_SUGGESTION = "Deduplicate or filter the violating side before joining, or relax the join expect/validate claim.";
const EMPTY_BINDINGS: ReadonlyMap<string, unknown> = /* @__PURE__ */ new Map();

interface LocalScanMeta {
  readonly cols: readonly Col[];
  readonly facts: Facts;
}

interface LocalNodeState {
  readonly localCols: readonly LocalCol[];
  readonly cols: readonly Col[];
  readonly facts: Facts;
  readonly proof: Proof;
}

const LOCAL_SCAN_META = new WeakMap<PlanNode, LocalScanMeta>();
const LOCAL_NODE_STATE = new WeakMap<PlanNode, LocalNodeState>();

const localListedText = (items: readonly string[]): string => items.map((s) => JSON.stringify(s)).join(", ");
const localDurationText = (d: Duration): string => (d.kind === "calendar" ? `${d.months}mo` : `${d.ns}ns`);

function collectSubqueryLocalFrames(node: PlanNode): readonly LocalFrameImpl[] {
  const out: LocalFrameImpl[] = [];
  const seen = new Set<LocalFrameImpl>();
  const visited = new WeakSet<object>();
  const todo: unknown[] = [];
  for (const [k, v] of Object.entries(node)) {
    if (k !== "kind" && k !== "source" && k !== "left" && k !== "right" && k !== "inputs") todo.push(v);
  }
  while (todo.length) {
    const cur = todo.pop();
    if (cur === null || typeof cur !== "object" || visited.has(cur)) continue;
    visited.add(cur);
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) todo.push(cur[i]);
      continue;
    }
    const kind = (cur as { kind?: unknown }).kind;
    if (kind === "subquery" || kind === "inSubquery") {
      const sub = localSubquery(cur as Node);
      if (sub instanceof LocalFrameImpl && !seen.has(sub)) {
        seen.add(sub);
        out.push(sub);
      }
      if (kind === "inSubquery") todo.push((cur as Extract<Node, { kind: "inSubquery" }>).arg);
      continue;
    }
    for (const v of Object.values(cur)) if (v !== null && typeof v === "object") todo.push(v);
  }
  return out;
}

/** Pure deterministic PlanNode leaf normalization for `checkCausalPlan` (L10). */
function normalizeLocalPlan(root: PlanNode): {
  readonly root: PlanNode;
  readonly scanInfo: (database: string, table: string) => LocalScanMeta;
} {
  let seq = 0;
  const metas = new Map<string, LocalScanMeta>();
  const memo = new Map<PlanNode, PlanNode>();
  const rewriteExpr = (n: Node): Node => {
    switch (n.kind) {
      case "subquery": {
        const sub = localSubquery(n);
        if (sub instanceof LocalFrameImpl) return Object.freeze({ kind: "subquery" as const, plan: walk(sub._plan) });
        return n;
      }
      case "inSubquery": {
        const sub = localSubquery(n);
        const arg = rewriteExpr(n.arg);
        const plan = sub instanceof LocalFrameImpl ? walk(sub._plan) : n.plan;
        return arg === n.arg && plan === n.plan ? n : Object.freeze({ kind: "inSubquery" as const, arg, plan });
      }
      case "unary": {
        const arg = rewriteExpr(n.arg);
        return arg === n.arg ? n : Object.freeze({ ...n, arg });
      }
      case "bin": {
        const lhs = rewriteExpr(n.lhs);
        const rhs = rewriteExpr(n.rhs);
        return lhs === n.lhs && rhs === n.rhs ? n : Object.freeze({ ...n, lhs, rhs });
      }
      case "decimalDiv": {
        const num = rewriteExpr(n.num);
        const den = rewriteExpr(n.den);
        return num === n.num && den === n.den ? n : Object.freeze({ ...n, num, den });
      }
      case "in": {
        const arg = rewriteExpr(n.arg);
        const values = n.values.map(rewriteExpr);
        return arg === n.arg && values.every((v, i) => v === n.values[i]) ? n : Object.freeze({ ...n, arg, values: Object.freeze(values) });
      }
      case "case": {
        const branches = n.branches.map(([w, th]) => Object.freeze([rewriteExpr(w), rewriteExpr(th)] as const));
        const otherwise = n.otherwise ? rewriteExpr(n.otherwise) : null;
        return Object.freeze({ ...n, branches: Object.freeze(branches), otherwise });
      }
      case "cast":
      case "as": {
        const arg = rewriteExpr(n.arg);
        return arg === n.arg ? n : Object.freeze({ ...n, arg });
      }
      case "at": {
        const base = rewriteExpr(n.base);
        const key = rewriteExpr(n.key);
        return base === n.base && key === n.key ? n : Object.freeze({ ...n, base, key });
      }
      case "builtin":
      case "geo": {
        const args = n.args.map(rewriteExpr);
        return args.every((a, i) => a === n.args[i]) ? n : Object.freeze({ ...n, args: Object.freeze(args) });
      }
      case "lambda": {
        const body = rewriteExpr(n.body);
        return body === n.body ? n : Object.freeze({ ...n, body });
      }
      case "agg": {
        const args = n.args.map(rewriteExpr);
        const where = n.where ? rewriteExpr(n.where) : null;
        return Object.freeze({ ...n, args: Object.freeze(args), where });
      }
      case "shift": {
        const arg = rewriteExpr(n.arg);
        return arg === n.arg ? n : Object.freeze({ ...n, arg });
      }
      case "window": {
        const body = rewriteExpr(n.body);
        return body === n.body ? n : Object.freeze({ ...n, body });
      }
      default:
        return n;
    }
  };
  const walk = (node: PlanNode): PlanNode => {
    const hit = memo.get(node);
    if (hit) return hit;
    let out: PlanNode;
    switch (node.kind) {
      case "scan": {
        const table = `local_${seq++}`;
        const meta = LOCAL_SCAN_META.get(node) ?? { cols: Object.freeze([]), facts: NONE };
        metas.set(sourceKey("local", table), meta);
        out = Object.freeze({ ...node, database: "local", table });
        break;
      }
      case "filter":
        out = Object.freeze({ ...node, source: walk(node.source), predicates: Object.freeze(node.predicates.map(rewriteExpr)) });
        break;
      case "project":
        out = Object.freeze({
          ...node,
          source: walk(node.source),
          exprs: Object.freeze(node.exprs.map(([name, expr]): Named => Object.freeze([name, rewriteExpr(expr)] as const))),
        });
        break;
      case "aggregate":
        out = Object.freeze({
          ...node,
          source: walk(node.source),
          keys: Object.freeze(node.keys.map(([name, expr]): Named => Object.freeze([name, rewriteExpr(expr)] as const))),
          measures: Object.freeze(node.measures.map(([name, expr]): Named => Object.freeze([name, rewriteExpr(expr)] as const))),
        });
        break;
      case "join":
        out = Object.freeze({
          ...node,
          left: walk(node.left),
          right: walk(node.right),
          where: Object.freeze(node.where.map(rewriteExpr)),
        });
        break;
      case "asofJoin":
        out = Object.freeze({ ...node, left: walk(node.left), right: walk(node.right) });
        break;
      case "union":
        out = Object.freeze({ ...node, inputs: Object.freeze(node.inputs.map(walk)) });
        break;
      default:
        out = "source" in node ? Object.freeze({ ...node, source: walk(node.source) } as PlanNode) : node;
        break;
    }
    memo.set(node, out);
    return out;
  };
  return {
    root: walk(root),
    scanInfo: (database: string, table: string) => metas.get(sourceKey(database, table)) ?? { cols: Object.freeze([]), facts: NONE },
  };
}

interface LocalResolvedParams {
  readonly params: ReadonlyMap<string, TypedVal>;
  readonly paramLists: ReadonlyMap<string, readonly TypedVal[]>;
  readonly omitted: ReadonlySet<string>;
}

const isUntypedParam = (n: Node): n is Extract<Node, { kind: "param" }> =>
  n.kind === "param" && n.type === undefined && !nodeType.has(n);

function localPlanChildren(node: PlanNode): readonly PlanNode[] {
  if ("source" in node) return [node.source];
  if (node.kind === "join" || node.kind === "asofJoin") return [node.left, node.right];
  if (node.kind === "union") return node.inputs;
  return [];
}

function collectLocalExprSubplans(node: PlanNode, out: PlanNode[]): void {
  const roots: unknown[] = [];
  switch (node.kind) {
    case "filter":
      for (const p of node.predicates) roots.push(p);
      break;
    case "project":
      for (const [, e] of node.exprs) roots.push(e);
      break;
    case "aggregate":
      for (const [, k] of node.keys) roots.push(k);
      for (const [, m] of node.measures) roots.push(m);
      break;
    case "sort":
      for (const k of node.keys) roots.push(k.expr);
      break;
    case "latestBy":
      for (const k of node.key) roots.push(k);
      for (const k of node.orderBy) roots.push(k.expr);
      break;
    case "join":
      for (const w of node.where) roots.push(w);
      break;
    case "asofJoin":
      if (node.validate) roots.push(node.validate.valid);
      if (Array.isArray(node.tieBreak)) for (const k of node.tieBreak) roots.push(k.expr);
      if (node.recordedAt && "cutoff" in node.recordedAt) roots.push(node.recordedAt.cutoff);
      break;
  }
  while (roots.length) {
    const cur = roots.pop();
    if (cur === null || typeof cur !== "object") continue;
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) roots.push(cur[i]);
      continue;
    }
    const obj = cur as Record<string, unknown>;
    if (obj["kind"] === "subquery") {
      const sub = localSubquery(obj as Node);
      if (sub instanceof LocalFrameImpl) out.push(sub._plan);
      continue;
    }
    if (obj["kind"] === "inSubquery") {
      const sub = localSubquery(obj as Node);
      if (sub instanceof LocalFrameImpl) out.push(sub._plan);
      roots.push(obj["arg"]);
      continue;
    }
    for (const v of Object.values(obj)) if (v !== null && typeof v === "object") roots.push(v);
  }
}

function computeLocalStructuralIds(root: PlanNode): ReadonlyMap<PlanNode, string> {
  const ids = new Map<PlanNode, string>();
  const intern = new Map<string, string>();
  const state = new WeakMap<PlanNode, number>();
  const stack: PlanNode[] = [root];
  while (stack.length) {
    const cur = stack[stack.length - 1]!;
    const st = state.get(cur) ?? 0;
    if (st === 2) { stack.pop(); continue; }
    if (st === 0) {
      state.set(cur, 1);
      for (const child of localPlanChildren(cur)) if ((state.get(child) ?? 0) === 0) stack.push(child);
      const subs: PlanNode[] = [];
      collectLocalExprSubplans(cur, subs);
      for (const sp of subs) if ((state.get(sp) ?? 0) === 0) stack.push(sp);
      continue;
    }
    stack.pop();
    state.set(cur, 2);
    const kids = localPlanChildren(cur).map((k) => ids.get(k)!);
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
      if (k !== "source" && k !== "left" && k !== "right" && k !== "inputs") own[k] = v;
    }
    const key = canonicalText([kids, own]);
    let id = intern.get(key);
    if (id === undefined) {
      id = `lp${intern.size}`;
      intern.set(key, id);
    }
    ids.set(cur, id);
  }
  return ids;
}

function adviseHintValue(
  rt: RType | undefined,
  value: unknown,
  advice: Advisory[],
  path?: NodePath,
  originId?: string,
  adviceOrigins?: WeakMap<Advisory, string>,
): void {
  if (!rt?.hint?.length || typeof value !== "string") return;
  if (rt.hint.includes(value)) return;
  const near = nearest(value, rt.hint);
  const bp = branchPathOf(path);
  const frozen: Advisory = Object.freeze({
    code: "A-VALUE-OUTSIDE",
    message: `${JSON.stringify(value)} is not in the column's declared value list (S25).`,
    ...(bp ? { path: bp } : {}),
    suggestion: near ? `Did you mean ${JSON.stringify(near)}?` : advisoryFixFor("A-VALUE-OUTSIDE"),
  });
  if (originId !== undefined && adviceOrigins) adviceOrigins.set(frozen, originId);
  advice.push(frozen);
}

/** Collect, type-infer, validate, and bind all parameters across a LocalFrame DAG (S25, S26). */
function resolveLocalParams(
  rootFrame: LocalFrameImpl,
  requireBound: boolean,
  advice?: Advisory[],
  adviceOrigins?: WeakMap<Advisory, string>,
  structIds?: ReadonlyMap<PlanNode, string>,
): LocalResolvedParams {
  const user = new Map<string, { readonly type: string; readonly rt: RType; readonly many: boolean; readonly optional: boolean }>();
  const compared = new Set<string>();
  const paramHints = new Map<string, { readonly rt: RType; readonly path: NodePath; readonly node?: PlanNode }>();
  const visitedPlans = new Set<PlanNode>();
  let curPlanPath: NodePath = [];
  let curPlanNode: PlanNode | undefined;

  const useParam = (node: Extract<Node, { kind: "param" }>, peer: RType | undefined, criterion: boolean, isList: boolean): void => {
    const what = `Parameter ${JSON.stringify(node.name)}`;
    const rt = nodeType.get(node) ?? (node.type ? rtOfTypeText(node.type) : peer);
    if (!rt || rt.kind === "any" || rt.text === "") {
      fail("E-PARAM", `${what} has no inferred or declared type.`, {
        suggestion: "Compare it against a typed column, or pass an explicit type: param(name, type).",
      });
    }
    if (node.optional && !criterion) {
      fail("E-PARAM", `Optional parameter ${JSON.stringify(node.name)} can only be used inside a filter predicate that can be omitted (S26).`);
    }
    const many = node.many === true;
    if (many !== isList) {
      fail("E-PARAM", `${what} is ${many ? "a list parameter and can only be used in isIn()" : "a scalar parameter, but isIn() requires a list parameter"} (S26).`);
    }
    const base = nullable(rt, false);
    if (base.hint && !paramHints.has(node.name)) paramHints.set(node.name, { rt: base, path: curPlanPath, node: curPlanNode });
    const next = { type: slotType(many ? `Array(${base.text})` : base.text), rt: base, many, optional: node.optional === true };
    const seen = user.get(node.name);
    if (!seen) user.set(node.name, next);
    else if (seen.many !== many) fail("E-PARAM", `${what} is used as both a single value and a list (S26).`);
    else if (seen.optional !== next.optional) fail("E-PARAM", `${what} is used as both required and optional (S26).`);
    else if (seen.type !== next.type) fail("E-TYPE", `${what} is used with conflicting types: ${seen.rt.text} and ${base.text} (S25).`);
  };

  const mergeConcretePeer = (nodes: readonly Node[], cols: readonly LocalCol[], varRts?: ReadonlyMap<string, RType>, rightCols?: readonly LocalCol[]): RType | undefined => {
    let peer: RType | undefined;
    for (const candidate of nodes) {
      if (isUntypedParam(candidate)) continue;
      const rt = inferNodeRt(candidate, cols, varRts, rightCols);
      if (rt.kind === "any" || rt.text === "") continue;
      const base = nullable(rt, false);
      if (!peer) peer = base;
      else if (peer.text !== base.text) {
        const merged = fullKeyType(peer, base);
        if (typeof merged !== "string") peer = nullable(merged, false);
      }
    }
    return peer;
  };

  const walkExprParams = (
    node: Node,
    cols: readonly LocalCol[],
    criterion: boolean,
    peer?: RType,
    rightCols?: readonly LocalCol[],
    varRts?: ReadonlyMap<string, RType>,
  ): void => {
    switch (node.kind) {
      case "param":
        useParam(node, peer, criterion, false);
        return;
      case "unary":
      case "cast":
      case "as":
        walkExprParams(node.arg, cols, criterion, undefined, rightCols, varRts);
        return;
      case "decimalDiv":
        walkExprParams(node.num, cols, criterion, undefined, rightCols, varRts);
        walkExprParams(node.den, cols, criterion, undefined, rightCols, varRts);
        return;
      case "bin": {
        const isCmp = /^(EQ|EQ_NULL_SAFE|NEQ|[LG]TE?)$/.test(node.op);
        if (isCmp) {
          if (node.lhs.kind === "param") compared.add(node.lhs.name);
          if (node.rhs.kind === "param") compared.add(node.rhs.name);
        }
        if (isCmp && isUntypedParam(node.lhs)) {
          walkExprParams(node.rhs, cols, criterion, undefined, rightCols, varRts);
          const rhsRt = inferNodeRt(node.rhs, cols, varRts, rightCols);
          useParam(node.lhs, rhsRt, criterion, false);
          return;
        }
        walkExprParams(node.lhs, cols, criterion, undefined, rightCols, varRts);
        const lhsRt = isCmp ? inferNodeRt(node.lhs, cols, varRts, rightCols) : undefined;
        if (isCmp && isUntypedParam(node.rhs)) {
          useParam(node.rhs, lhsRt, criterion, false);
        } else {
          walkExprParams(node.rhs, cols, criterion, lhsRt, rightCols, varRts);
        }
        return;
      }
      case "in": {
        walkExprParams(node.arg, cols, criterion, undefined, rightCols, varRts);
        const argRt = inferNodeRt(node.arg, cols, varRts, rightCols);
        for (const v of node.values) if (v.kind === "param") compared.add(v.name);
        const [first] = node.values;
        if (first && first.kind === "param" && first.many && node.values.length === 1) {
          useParam(first, argRt, criterion, true);
          return;
        }
        for (const v of node.values) {
          if (isUntypedParam(v)) useParam(v, argRt, criterion, false);
          else walkExprParams(v, cols, criterion, argRt, rightCols, varRts);
        }
        return;
      }
      case "case": {
        if (
          node.branches.length === 1 &&
          node.otherwise !== null &&
          node.branches[0]![0].kind === "unary" &&
          node.branches[0]![0].op === "IS_NULL" &&
          (node.branches[0]![0].arg === node.otherwise || canonicalText(node.branches[0]![0].arg) === canonicalText(node.otherwise))
        ) {
          walkExprParams(node.otherwise, cols, criterion, undefined, rightCols, varRts);
          const baseRt = inferNodeRt(node.otherwise, cols, varRts, rightCols);
          const fillNode = node.branches[0]![1];
          if (isUntypedParam(fillNode)) useParam(fillNode, baseRt, criterion, false);
          else walkExprParams(fillNode, cols, criterion, baseRt, rightCols, varRts);
          return;
        }
        const candidates: Node[] = node.branches.map(([, th]) => th);
        if (node.otherwise) candidates.push(node.otherwise);
        const casePeer = mergeConcretePeer(candidates, cols, varRts, rightCols);
        for (const [w, th] of node.branches) {
          walkExprParams(w, cols, false, undefined, rightCols, varRts);
          if (isUntypedParam(th)) useParam(th, casePeer, criterion, false);
          else walkExprParams(th, cols, criterion, casePeer, rightCols, varRts);
        }
        if (node.otherwise) {
          if (isUntypedParam(node.otherwise)) useParam(node.otherwise, casePeer, criterion, false);
          else walkExprParams(node.otherwise, cols, criterion, casePeer, rightCols, varRts);
        }
        return;
      }
      case "at": {
        walkExprParams(node.base, cols, criterion, undefined, rightCols, varRts);
        const baseRt = inferNodeRt(node.base, cols, varRts, rightCols);
        if (isUntypedParam(node.key)) useParam(node.key, baseRt.key, false, false);
        else walkExprParams(node.key, cols, false, baseRt.key, rightCols, varRts);
        return;
      }
      case "geo": {
        const spec = GEO_OPS[node.op];
        for (let i = 0; i < node.args.length; i++) {
          const a = node.args[i]!;
          const k = spec.argKinds[i]!;
          const exp =
            k === "num" ? t.Float64.rt
            : k === "int" ? t.Int64.rt
            : k === "h3" ? t.H3Index.rt
            : k === "str" ? t.String.rt
            : k === "bool" ? t.Bool.rt
            : k === "point" ? t.Point.rt
            : undefined;
          if (isUntypedParam(a)) useParam(a, exp, false, false);
          else walkExprParams(a, cols, false, exp, rightCols, varRts);
        }
        return;
      }
      case "builtin": {
        const name = node.name;
        const recvRt = node.args[0] && !isUntypedParam(node.args[0]) ? inferNodeRt(node.args[0], cols, varRts, rightCols) : undefined;
        if (name === "coalesce" || name === "greatest" || name === "least") {
          const p = mergeConcretePeer(node.args, cols, varRts, rightCols);
          for (const a of node.args) {
            if (isUntypedParam(a)) useParam(a, p, criterion, false);
            else walkExprParams(a, cols, criterion, p, rightCols, varRts);
          }
          return;
        }
        for (let i = 0; i < node.args.length; i++) {
          const a = node.args[i]!;
          if (i === 1 && a.kind === "lambda" && (name === "arr.map" || name === "arr.filter" || name === "arr.exists" || name === "arr.all")) {
            const next = new Map(varRts);
            if (a.params[0] !== undefined) next.set(a.params[0], recvRt?.item ?? ANY);
            walkExprParams(a.body, cols, false, undefined, rightCols, next);
            continue;
          }
          let expected: RType | undefined;
          if (i === 0 && name === "str.concatWs") expected = t.String.rt;
          else if (
            i >= 1 &&
            /^(str\.(startsWith|endsWith|contains|like|ilike|match|replace|replaceAll|split|extract|concat|concatWs|trim|ltrim|rtrim)|dt\.format|arr\.join|jsonPath|jsonHas|jsonExtract)$/.test(name)
          ) expected = t.String.rt;
          else if (name === "str.padLeft" || name === "str.padRight") expected = i === 1 ? t.UInt64.rt : i === 2 ? t.String.rt : undefined;
          else if ((name === "str.slice" || name === "arr.slice" || name === "addMonths" || name === "addDays" || name === "addYears" || name === "addWeeks") && i >= 1) expected = t.Int64.rt;
          else if ((name === "arr.contains" || name === "arr.indexOf") && i === 1) expected = recvRt?.item;
          else if (name === "arr.at" && i === 1) expected = t.Int64.rt;
          else if (name === "map.contains" && i === 1) expected = recvRt?.key;
          else if ((name === "dt.diff" || name === "nullIf" || name === "clamp") && i >= 1) expected = recvRt;
          if (isUntypedParam(a)) useParam(a, expected, criterion, false);
          else walkExprParams(a, cols, criterion, expected, rightCols, varRts);
        }
        return;
      }
      case "lambda":
        walkExprParams(node.body, cols, false, undefined, rightCols, varRts);
        return;
      case "agg":
        if (node.where) walkExprParams(node.where, cols, true, undefined, rightCols, varRts);
        for (const a of node.args) walkExprParams(a, cols, false, undefined, rightCols, varRts);
        for (const k of node.options.orderBy ?? []) walkExprParams(k.expr, cols, false, undefined, rightCols, varRts);
        return;
      case "shift":
        walkExprParams(node.arg, cols, false, undefined, rightCols, varRts);
        for (const b of node.by) walkExprParams(b, cols, false, undefined, rightCols, varRts);
        for (const k of node.orderBy) walkExprParams(k.expr, cols, false, undefined, rightCols, varRts);
        return;
      case "window":
        for (const b of node.scope.by) walkExprParams(b, cols, false, undefined, rightCols, varRts);
        if (node.scope.kind === "cum") for (const k of node.scope.orderBy) walkExprParams(k.expr, cols, false, undefined, rightCols, varRts);
        else if (node.scope.kind === "roll") {
          if (node.scope.frame.kind === "rows") for (const k of node.scope.frame.orderBy) walkExprParams(k.expr, cols, false, undefined, rightCols, varRts);
          else walkExprParams(node.scope.frame.on, cols, false, undefined, rightCols, varRts);
        }
        walkExprParams(node.body, cols, false, undefined, rightCols, varRts);
        return;
      case "subquery": {
        const sub = localSubquery(node);
        if (sub instanceof LocalFrameImpl) walkPlan(sub._plan);
        return;
      }
      case "inSubquery": {
        walkExprParams(node.arg, cols, criterion, undefined, rightCols, varRts);
        const sub = localSubquery(node);
        if (sub instanceof LocalFrameImpl) walkPlan(sub._plan);
        return;
      }
      default:
        return;
    }
  };

  const walkPlan = (node: PlanNode, path: NodePath = []): void => {
    if (visitedPlans.has(node)) return;
    visitedPlans.add(node);
    const prevPath = curPlanPath;
    const prevNode = curPlanNode;
    curPlanPath = path;
    curPlanNode = node;
    try {
      switch (node.kind) {
        case "filter": {
          walkPlan(node.source, [...path, "source"]);
          curPlanPath = path;
          curPlanNode = node;
          const srcCols = LOCAL_NODE_STATE.get(node.source)?.localCols ?? [];
          for (let i = 0; i < node.predicates.length; i++) {
            curPlanPath = [...path, "predicates", i];
            walkExprParams(node.predicates[i]!, srcCols, true);
          }
          return;
        }
        case "project": {
          walkPlan(node.source, [...path, "source"]);
          curPlanPath = path;
          curPlanNode = node;
          const srcCols = LOCAL_NODE_STATE.get(node.source)?.localCols ?? [];
          for (let i = 0; i < node.exprs.length; i++) {
            curPlanPath = [...path, "exprs", i, 1];
            walkExprParams(node.exprs[i]![1], srcCols, false);
          }
          return;
        }
        case "sort": {
          walkPlan(node.source, [...path, "source"]);
          curPlanPath = path;
          curPlanNode = node;
          const srcCols = LOCAL_NODE_STATE.get(node.source)?.localCols ?? [];
          for (let i = 0; i < node.keys.length; i++) {
            curPlanPath = [...path, "keys", i, "expr"];
            walkExprParams(node.keys[i]!.expr, srcCols, false);
          }
          return;
        }
        case "latestBy": {
          walkPlan(node.source, [...path, "source"]);
          curPlanPath = path;
          curPlanNode = node;
          const srcCols = LOCAL_NODE_STATE.get(node.source)?.localCols ?? [];
          for (let i = 0; i < node.orderBy.length; i++) {
            curPlanPath = [...path, "orderBy", i, "expr"];
            walkExprParams(node.orderBy[i]!.expr, srcCols, false);
          }
          return;
        }
        case "aggregate": {
          walkPlan(node.source, [...path, "source"]);
          curPlanPath = path;
          curPlanNode = node;
          const srcCols = LOCAL_NODE_STATE.get(node.source)?.localCols ?? [];
          for (let i = 0; i < node.keys.length; i++) {
            curPlanPath = [...path, "keys", i, 1];
            walkExprParams(node.keys[i]![1], srcCols, false);
          }
          for (let i = 0; i < node.measures.length; i++) {
            curPlanPath = [...path, "measures", i, 1];
            walkExprParams(node.measures[i]![1], srcCols, false);
          }
          return;
        }
        case "join": {
          walkPlan(node.left, [...path, "left"]);
          walkPlan(node.right, [...path, "right"]);
          curPlanPath = path;
          curPlanNode = node;
          const lCols = LOCAL_NODE_STATE.get(node.left)?.localCols ?? [];
          const rCols = LOCAL_NODE_STATE.get(node.right)?.localCols ?? [];
          for (let i = 0; i < node.where.length; i++) {
            curPlanPath = [...path, "where", i];
            walkExprParams(node.where[i]!, lCols, true, undefined, rCols);
          }
          return;
        }
        case "asofJoin": {
          walkPlan(node.left, [...path, "left"]);
          walkPlan(node.right, [...path, "right"]);
          curPlanPath = path;
          curPlanNode = node;
          const rCols = LOCAL_NODE_STATE.get(node.right)?.localCols ?? [];
          if (node.validate) {
            curPlanPath = [...path, "validate", "valid"];
            walkExprParams(node.validate.valid, rCols, true);
          }
          if (node.recordedAt && "cutoff" in node.recordedAt) {
            curPlanPath = [...path, "recordedAt", "cutoff"];
            const rRec = rCols.find((c) => c.info.name === node.recordedAt!.right);
            if (node.recordedAt.cutoff.kind === "param") compared.add(node.recordedAt.cutoff.name);
            if (isUntypedParam(node.recordedAt.cutoff)) useParam(node.recordedAt.cutoff, rRec?.rt, false, false);
            else walkExprParams(node.recordedAt.cutoff, rCols, false, rRec?.rt);
          }
          return;
        }
        case "union": {
          const transparent = isWithTotalsUnion(node);
          for (let i = 0; i < node.inputs.length; i++) {
            walkPlan(node.inputs[i]!, transparent ? path : [...path, "inputs", i]);
          }
          return;
        }
        default:
          if ("source" in node) walkPlan(node.source, [...path, "source"]);
          return;
      }
    } finally {
      curPlanPath = prevPath;
      curPlanNode = prevNode;
    }
  };

  walkPlan(rootFrame._plan, []);

  const bindings = rootFrame._bindings;
  for (const name of bindings.keys()) {
    if (!user.has(name)) {
      const near = nearest(name, [...user.keys()]);
      fail(
        "E-PARAM",
        `Unknown parameter ${JSON.stringify(name)}: the plan does not reference it (S26).`,
        near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {},
      );
    }
  }

  const params = new Map<string, TypedVal>();
  const paramLists = new Map<string, readonly TypedVal[]>();
  const omitted = new Set<string>();
  const missingReq: string[] = [];

  for (const [name, info] of user) {
    const value = bindings.get(name);
    const what = `Parameter ${JSON.stringify(name)}`;
    if (value === null) {
      fail("E-TYPE", `Cannot bind null to parameter ${JSON.stringify(name)}; test for NULL with isNull() instead (S26).`);
    }
    if (value === undefined) {
      if (info.optional) {
        if (bindings.has(name) || requireBound) omitted.add(name);
      } else if (requireBound) {
        missingReq.push(name);
      }
      continue;
    }
    const hintEntry = paramHints.get(name);
    const hintOrigin = hintEntry?.node ? structIds?.get(hintEntry.node) : undefined;
    if (info.many) {
      if (!Array.isArray(value)) fail("E-TYPE", `${what} expects an array of values.`);
      const items: TypedVal[] = [];
      for (const item of value) {
        const can = canonical(item, info.rt, what);
        noNaN(can, info.rt, `Element of parameter ${JSON.stringify(name)}`);
        if (advice) adviseHintValue(hintEntry?.rt, can, advice, hintEntry?.path, hintOrigin, adviceOrigins);
        items.push(fromLiteral(info.rt.text, can));
      }
      paramLists.set(name, Object.freeze(items));
    } else {
      const can = canonical(value, info.rt, what);
      if (compared.has(name)) noNaN(can, info.rt, what);
      if (advice) adviseHintValue(hintEntry?.rt, can, advice, hintEntry?.path, hintOrigin, adviceOrigins);
      params.set(name, fromLiteral(info.rt.text, can));
    }
  }
  if (missingReq.length > 0) {
    fail("E-UNBOUND", `Required parameter${missingReq.length > 1 ? "s" : ""} not bound: ${missingReq.join(", ")} (S26).`);
  }
  return { params, paramLists, omitted };
}

/** Collect local-applicable static advisories over a LocalFrame plan DAG (L10, decisions 0214, 0226). */
function adviseLocal(rootFrame: LocalFrameImpl): AdvisoryList {
  const advice: Advisory[] = [];
  const adviceOrigins = new WeakMap<Advisory, string>();
  const structIds = computeLocalStructuralIds(rootFrame._plan);
  resolveLocalParams(rootFrame, false, advice, adviceOrigins, structIds);

  const visitedWalk = new Set<string>();

  const emitAdv = (adv: Omit<Advisory, "path">, path: NodePath, originNode?: PlanNode): void => {
    const bp = branchPathOf(path);
    const frozen: Advisory = Object.freeze(bp ? { ...adv, path: bp } : { ...adv });
    const oid = originNode ? structIds.get(originNode) : undefined;
    if (oid !== undefined) adviceOrigins.set(frozen, oid);
    advice.push(frozen);
  };

  const schemeOf = (colName: string, facts: Facts | undefined): { readonly scheme?: string; readonly concordance: boolean } | undefined => {
    if (!facts) return undefined;
    if (facts.roles.concordance) return { concordance: true };
    const id = facts.roles.identifiers?.find(([c]) => c === colName)?.[1];
    return { ...(id && "scheme" in id ? { scheme: id.scheme } : {}), concordance: false };
  };

  const checkKeySchemes = (lFacts: Facts | undefined, rFacts: Facts | undefined, keys: readonly string[], label: string, path: NodePath, originNode: PlanNode): void => {
    if (!lFacts || !rFacts || lFacts.roles.concordance || rFacts.roles.concordance) return;
    for (const key of keys) {
      const ls = schemeOf(key, lFacts)?.scheme;
      const rs = schemeOf(key, rFacts)?.scheme;
      if ((ls !== undefined || rs !== undefined) && ls !== rs) {
        const detail =
          ls !== undefined && rs !== undefined
            ? `differing identifier schemes (${JSON.stringify(ls)} vs ${JSON.stringify(rs)})`
            : `identifier scheme ${JSON.stringify((ls ?? rs)!)} with an unbranded column`;
        emitAdv(
          {
            code: "A-SCHEME-MISMATCH",
            message: `${label} key ${JSON.stringify(key)} pairs ${detail} (§8.1).`,
            suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
          },
          path,
          originNode,
        );
      }
    }
  };

  const inspectExpr = (
    root: Node,
    cols: readonly LocalCol[],
    facts: Facts | undefined,
    exprPath: NodePath,
    originNode: PlanNode,
    rightCols?: readonly LocalCol[],
    rightFacts?: Facts,
  ): void => {
    const originId = structIds.get(originNode);
    const schemeTarget = (n: Node): { readonly scheme?: string; readonly concordance: boolean } | undefined => {
      if (n.kind !== "col") return undefined;
      return n.side === "right" ? schemeOf(n.name, rightFacts) : schemeOf(n.name, facts);
    };
    const walk = (n: Node, curPath: NodePath): void => {
      switch (n.kind) {
        case "bin": {
          walk(n.lhs, [...curPath, "lhs"]);
          walk(n.rhs, [...curPath, "rhs"]);
          const isCmp = /^(EQ|EQ_NULL_SAFE|NEQ|[LG]TE?)$/.test(n.op);
          const isEq = n.op === "EQ" || n.op === "EQ_NULL_SAFE" || n.op === "NEQ";
          if (isCmp) {
            if (n.lhs.kind === "col" && n.rhs.kind === "lit" && n.rhs.value !== null) {
              const lRt = inferNodeRt(n.lhs, cols, undefined, rightCols);
              adviseHintValue(lRt, n.rhs.value, advice, [...curPath, "rhs"], originId, adviceOrigins);
            } else if (n.rhs.kind === "col" && n.lhs.kind === "lit" && n.lhs.value !== null) {
              const rRt = inferNodeRt(n.rhs, cols, undefined, rightCols);
              adviseHintValue(rRt, n.lhs.value, advice, [...curPath, "lhs"], originId, adviceOrigins);
            }
          }
          if (isEq) {
            const lt = schemeTarget(n.lhs);
            const rt = schemeTarget(n.rhs);
            if (lt && rt && !lt.concordance && !rt.concordance && (lt.scheme !== undefined || rt.scheme !== undefined) && lt.scheme !== rt.scheme) {
              const detail =
                lt.scheme !== undefined && rt.scheme !== undefined
                  ? `differing identifier schemes (${JSON.stringify(lt.scheme)} vs ${JSON.stringify(rt.scheme)})`
                  : `identifier scheme ${JSON.stringify((lt.scheme ?? rt.scheme)!)} with an unbranded column`;
              emitAdv(
                {
                  code: "A-SCHEME-MISMATCH",
                  message: `Comparison (${n.op === "EQ" ? "eq" : n.op === "EQ_NULL_SAFE" ? "eqNullSafe" : "ne"}) pairs ${detail} (§8.1).`,
                  suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
                },
                curPath,
                originNode,
              );
            }
          }
          if (n.op === "ADD" || n.op === "SUB" || n.op === "MUL") {
            const lRt = inferNodeRt(n.lhs, cols, undefined, rightCols);
            const rRt = inferNodeRt(n.rhs, cols, undefined, rightCols);
            if (lRt.kind === "int" && rRt.kind === "int" && Math.max(lRt.bits ?? 64, rRt.bits ?? 64) === 64) {
              const sym = n.op === "ADD" ? "+" : n.op === "SUB" ? "-" : "*";
              emitAdv(
                {
                  code: "A-INT-WRAP",
                  message: `64-bit integer ${sym} (${lRt.text || lRt.kind}, ${rRt.text || rRt.kind}) can wrap silently on overflow in ClickHouse (S14).`,
                  suggestion: advisoryFixFor("A-INT-WRAP"),
                },
                curPath,
                originNode,
              );
            }
          }
          return;
        }
        case "decimalDiv": {
          walk(n.num, [...curPath, "num"]);
          walk(n.den, [...curPath, "den"]);
          if (n.den.kind !== "lit" && n.scale < 4) {
            const numRt = inferNodeRt(n.num, cols, undefined, rightCols);
            const denRt = inferNodeRt(n.den, cols, undefined, rightCols);
            if (denRt.kind === "decimal") {
              emitAdv(
                {
                  code: "A-DECIMAL-SCALE",
                  message: `Decimal division (${numRt.text} / ${denRt.text}) keeps only ${n.scale} decimal place${n.scale === 1 ? "" : "s"} (S13), which can round ratios or shares.`,
                  suggestion: advisoryFixFor("A-DECIMAL-SCALE"),
                },
                curPath,
                originNode,
              );
            }
          }
          return;
        }
        case "in": {
          walk(n.arg, [...curPath, "arg"]);
          const argRt = inferNodeRt(n.arg, cols, undefined, rightCols);
          const lt = schemeTarget(n.arg);
          for (let i = 0; i < n.values.length; i++) {
            const v = n.values[i]!;
            walk(v, [...curPath, "values", i]);
            if (v.kind === "lit" && v.value !== null) adviseHintValue(argRt, v.value, advice, [...curPath, "values", i], originId, adviceOrigins);
          }
          if (lt && !lt.concordance) {
            for (const v of n.values) {
              const rt = schemeTarget(v);
              if (rt && !rt.concordance && (lt.scheme !== undefined || rt.scheme !== undefined) && lt.scheme !== rt.scheme) {
                const detail =
                  lt.scheme !== undefined && rt.scheme !== undefined
                    ? `differing identifier schemes (${JSON.stringify(lt.scheme)} vs ${JSON.stringify(rt.scheme)})`
                    : `identifier scheme ${JSON.stringify((lt.scheme ?? rt.scheme)!)} with an unbranded column`;
                emitAdv(
                  {
                    code: "A-SCHEME-MISMATCH",
                    message: `Comparison (isIn) pairs ${detail} (§8.1).`,
                    suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
                  },
                  curPath,
                  originNode,
                );
                break;
              }
            }
          }
          return;
        }
        case "unary":
        case "cast":
        case "as":
          walk(n.arg, [...curPath, "arg"]);
          return;
        case "at":
          walk(n.base, [...curPath, "base"]);
          walk(n.key, [...curPath, "key"]);
          return;
        case "case":
          for (let i = 0; i < n.branches.length; i++) {
            const [w, th] = n.branches[i]!;
            walk(w, [...curPath, "branches", i, 0]);
            walk(th, [...curPath, "branches", i, 1]);
          }
          if (n.otherwise) walk(n.otherwise, [...curPath, "otherwise"]);
          return;
        case "builtin":
        case "geo":
          for (let i = 0; i < n.args.length; i++) walk(n.args[i]!, [...curPath, "args", i]);
          return;
        case "lambda":
          walk(n.body, [...curPath, "body"]);
          return;
        case "agg": {
          if (n.where) walk(n.where, [...curPath, "where"]);
          for (let i = 0; i < n.args.length; i++) walk(n.args[i]!, [...curPath, "args", i]);
          if (n.options.orderBy) {
            for (let i = 0; i < n.options.orderBy.length; i++) walk(n.options.orderBy[i]!.expr, [...curPath, "options", "orderBy", i, "expr"]);
          }
          if (n.kernel === "sum" && n.args[0]) {
            const argRt = inferNodeRt(n.args[0], cols, undefined, rightCols);
            if (argRt.kind === "int" && (argRt.bits ?? 64) === 64) {
              emitAdv(
                {
                  code: "A-INT-WRAP",
                  message: `sum() over 64-bit integer (${argRt.text || argRt.kind}) stays 64-bit and can wrap silently on overflow in ClickHouse (S14).`,
                  suggestion: advisoryFixFor("A-INT-WRAP"),
                },
                curPath,
                originNode,
              );
            }
          }
          return;
        }
        case "shift":
          walk(n.arg, [...curPath, "arg"]);
          for (let i = 0; i < n.by.length; i++) walk(n.by[i]!, [...curPath, "by", i]);
          for (let i = 0; i < n.orderBy.length; i++) walk(n.orderBy[i]!.expr, [...curPath, "orderBy", i, "expr"]);
          return;
        case "window":
          for (let i = 0; i < n.scope.by.length; i++) walk(n.scope.by[i]!, [...curPath, "scope", "by", i]);
          if (n.scope.kind === "cum") {
            for (let i = 0; i < n.scope.orderBy.length; i++) walk(n.scope.orderBy[i]!.expr, [...curPath, "scope", "orderBy", i, "expr"]);
          } else if (n.scope.kind === "roll") {
            if (n.scope.frame.kind === "rows") {
              for (let i = 0; i < n.scope.frame.orderBy.length; i++) walk(n.scope.frame.orderBy[i]!.expr, [...curPath, "scope", "frame", "orderBy", i, "expr"]);
            } else {
              walk(n.scope.frame.on, [...curPath, "scope", "frame", "on"]);
            }
          }
          walk(n.body, [...curPath, "body"]);
          return;
        case "subquery": {
          const sub = localSubquery(n);
          if (sub instanceof LocalFrameImpl) walkPlan(sub._plan, [...curPath, "plan"]);
          return;
        }
        case "inSubquery": {
          walk(n.arg, [...curPath, "arg"]);
          const sub = localSubquery(n);
          if (sub instanceof LocalFrameImpl) walkPlan(sub._plan, [...curPath, "plan"]);
          return;
        }
        default:
          return;
      }
    };
    walk(root, exprPath);
  };

  const walkPlan = (node: PlanNode, path: NodePath): void => {
    const sid = structIds.get(node) ?? "";
    const visitKey = `${branchPathOf(path)?.join(".") ?? ""}\0${sid}`;
    if (visitedWalk.has(visitKey)) return;
    visitedWalk.add(visitKey);
    const srcPath: NodePath = [...path, "source"];
    switch (node.kind) {
      case "filter": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev) {
          for (let i = 0; i < node.predicates.length; i++) inspectExpr(node.predicates[i]!, prev.localCols, prev.facts, [...path, "predicates", i], node);
          for (const message of argByNonUnique(node, prev.proof, prev.facts)) {
            emitAdv({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") }, path, node);
          }
          for (const message of derivedRoleAdvisories(node, prev.facts)) {
            emitAdv({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") }, path, node);
          }
        }
        return;
      }
      case "project": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev) {
          for (let i = 0; i < node.exprs.length; i++) inspectExpr(node.exprs[i]![1], prev.localCols, prev.facts, [...path, "exprs", i, 1], node);
          for (const message of argByNonUnique(node, prev.proof, prev.facts)) {
            emitAdv({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") }, path, node);
          }
          for (const message of derivedRoleAdvisories(node, prev.facts)) {
            emitAdv({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") }, path, node);
          }
        }
        return;
      }
      case "aggregate": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev) {
          for (let i = 0; i < node.keys.length; i++) inspectExpr(node.keys[i]![1], prev.localCols, prev.facts, [...path, "keys", i, 1], node);
          for (let i = 0; i < node.measures.length; i++) inspectExpr(node.measures[i]![1], prev.localCols, prev.facts, [...path, "measures", i, 1], node);
          for (const message of argByNonUnique(node, prev.proof, prev.facts)) {
            emitAdv({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") }, path, node);
          }
          for (const message of derivedRoleAdvisories(node, prev.facts)) {
            emitAdv({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") }, path, node);
          }
        }
        return;
      }
      case "sort": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev) {
          for (let i = 0; i < node.keys.length; i++) inspectExpr(node.keys[i]!.expr, prev.localCols, prev.facts, [...path, "keys", i, "expr"], node);
          for (const message of argByNonUnique(node, prev.proof, prev.facts)) {
            emitAdv({ code: "A-NONUNIQUE-ORDER", message, suggestion: advisoryFixFor("A-NONUNIQUE-ORDER") }, path, node);
          }
          for (const message of derivedRoleAdvisories(node, prev.facts)) {
            emitAdv({ code: "A-ROLE-DERIVED", message, suggestion: advisoryFixFor("A-ROLE-DERIVED") }, path, node);
          }
        }
        return;
      }
      case "limit": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev && !limitTotal(prev.proof, prev.facts)) {
          const sorted = prev.proof.orderCols !== undefined;
          emitAdv(
            {
              code: "A-NONUNIQUE-ORDER",
              message: sorted
                ? "Order before limit() is not proved total; tied rows may be truncated non-deterministically (S1, §8.4)."
                : "limit() has no preceding sortBy(); rows may be truncated in arbitrary order (S1, §8.4).",
              suggestion: sorted
                ? "Add a unique tie-breaking key to .sortBy(...), or declare tieBreakSeq / uniqueOrder / uniqueKeys roles covering the sort keys."
                : "Call .sortBy(...) ending with a unique key before .limit(), or use .topN(n, orderBy).",
            },
            path,
            node,
          );
        }
        return;
      }
      case "limitBy": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev && !limitByTotal(node, prev.proof, prev.facts)) {
          const sorted = prev.proof.orderCols !== undefined;
          const isDedup = node.n === 1 && node.offset === 0;
          emitAdv(
            {
              code: "A-NONUNIQUE-ORDER",
              message: isDedup
                ? sorted
                  ? `Order before dedup() (limitBy(1)) is not proved total within ${localListedText(node.by)}; tied rows may be kept non-deterministically (S1, §8.4).`
                  : `dedup() (limitBy(1)) on ${localListedText(node.by)} has no preceding sortBy(); an arbitrary row per key may be kept (S1, §8.4).`
                : sorted
                  ? `Order before limitBy() is not proved total within ${localListedText(node.by)}; tied rows may be truncated non-deterministically (S1, §8.4).`
                  : `limitBy() within ${localListedText(node.by)} has no preceding sortBy(); rows in each group may be truncated in arbitrary order (S1, §8.4).`,
              suggestion: isDedup
                ? sorted
                  ? "Add a unique tie-breaking key to .sortBy(...), use .latestBy({ key, orderBy }), or declare tieBreakSeq / uniqueOrder roles."
                  : "Call .sortBy(...) before .dedup(), or use .latestBy({ key, orderBy }) to pick a deterministic row per key."
                : sorted
                  ? "Add a unique tie-breaking key to .sortBy(...), or declare tieBreakSeq / uniqueOrder roles covering the group and sort keys."
                  : "Call .sortBy(...) ending with a unique key before .limitBy(), or use .topN(n, orderBy, { by }).",
            },
            path,
            node,
          );
        }
        return;
      }
      case "latestBy": {
        walkPlan(node.source, srcPath);
        const prev = LOCAL_NODE_STATE.get(node.source);
        if (prev && !picksUnique(node, prev.proof, prev.facts)) {
          const keyNames = node.key.map((k) => (k.kind === "col" ? k.name : ""));
          emitAdv(
            {
              code: "A-NONUNIQUE-ORDER",
              message: `latestBy() key ${localListedText(keyNames)} and orderBy have no uniqueness proof; all output columns are appended as a deterministic fallback tie-break (S10).`,
              suggestion: advisoryFixFor("A-NONUNIQUE-ORDER"),
            },
            path,
            node,
          );
        }
        return;
      }
      case "join": {
        walkPlan(node.left, [...path, "left"]);
        walkPlan(node.right, [...path, "right"]);
        const left = LOCAL_NODE_STATE.get(node.left);
        const right = LOCAL_NODE_STATE.get(node.right);
        if (left && right) {
          for (let i = 0; i < node.where.length; i++) inspectExpr(node.where[i]!, left.localCols, left.facts, [...path, "where", i], node, right.localCols, right.facts);
          if (node.how !== "cross") {
            checkKeySchemes(left.facts, right.facts, node.on, "Join", path, node);
            const validatesLeft = node.validate && (node.expect === "1:1" || node.expect === "1:m");
            const validatesRight = node.validate && node.expect !== "1:m";
            if (node.how === "inner" || node.how === "left" || node.how === "full") {
              const rightFanout = node.expect !== "1:1" && node.expect !== "m:1" && !validatesRight && !meets(node, right.proof, right.facts);
              const leftFanout = (node.how === "full" ? node.expect !== "1:1" : node.expect === "1:m") && !validatesLeft && !meets(node, left.proof, left.facts);
              if (rightFanout && leftFanout) {
                emitAdv({ code: "A-FANOUT", message: `Join keys ${localListedText(node.on)} have no uniqueness evidence on either side, so both left- and right-side rows may be duplicated on fan-out (S7).`, suggestion: advisoryFixFor("A-FANOUT") }, path, node);
              } else if (rightFanout) {
                emitAdv({ code: "A-FANOUT", message: `Right-side join keys ${localListedText(node.on)} have no uniqueness evidence, so left-side rows may be duplicated on fan-out (S7).`, suggestion: advisoryFixFor("A-FANOUT") }, path, node);
              } else if (leftFanout) {
                emitAdv({ code: "A-FANOUT", message: `Left-side join keys ${localListedText(node.on)} have no uniqueness evidence, so right-side rows may be duplicated on fan-out (S7).`, suggestion: advisoryFixFor("A-FANOUT") }, path, node);
              }
            }
          }
        }
        return;
      }
      case "asofJoin": {
        walkPlan(node.left, [...path, "left"]);
        walkPlan(node.right, [...path, "right"]);
        const left = LOCAL_NODE_STATE.get(node.left);
        const right = LOCAL_NODE_STATE.get(node.right);
        if (left && right) {
          checkKeySchemes(left.facts, right.facts, node.on, "Asof join", path, node);
          if (node.validate) inspectExpr(node.validate.valid, right.localCols, right.facts, [...path, "validate", "valid"], node);
          if (node.tieBreak !== "unique" && !asofPicksUnique(node, right.proof, right.facts)) {
            emitAdv(
              {
                code: "A-NONUNIQUE-ORDER",
                message: `asofJoin() keys ${localListedText([...node.on, node.time[1]])} and tieBreak have no uniqueness proof on the right side; all right columns are appended as a deterministic fallback tie-break (S10, S20).`,
                suggestion: advisoryFixFor("A-NONUNIQUE-ORDER"),
              },
              path,
              node,
            );
          }
        }
        return;
      }
      case "union": {
        const transparent = isWithTotalsUnion(node);
        for (let i = 0; i < node.inputs.length; i++) {
          walkPlan(node.inputs[i]!, transparent ? path : [...path, "inputs", i]);
        }
        const out = LOCAL_NODE_STATE.get(node);
        const branchStates = node.inputs.map((inp) => LOCAL_NODE_STATE.get(inp));
        if (out && !transparent) {
          for (const col of out.cols) {
            const schemes = new Set<string>();
            let hasUnbranded = false;
            for (const bs of branchStates) {
              if (!bs) continue;
              if (node.byName && !bs.cols.some((c) => c.name === col.name)) continue;
              if (bs.facts.roles.concordance) continue;
              const id = bs.facts.roles.identifiers?.find(([c]) => c === col.name)?.[1];
              if (id && "scheme" in id) schemes.add(id.scheme);
              else hasUnbranded = true;
            }
            if (schemes.size > 1 || (schemes.size === 1 && hasUnbranded)) {
              const detail =
                schemes.size > 1
                  ? `branches with differing identifier schemes (${[...schemes].map((s) => JSON.stringify(s)).join(" vs ")})`
                  : `identifier scheme ${JSON.stringify([...schemes][0]!)} with an unbranded branch`;
              emitAdv(
                {
                  code: "A-SCHEME-MISMATCH",
                  message: `Union column ${JSON.stringify(col.name)} aligns ${detail} (§8.1).`,
                  suggestion: advisoryFixFor("A-SCHEME-MISMATCH"),
                },
                path,
                node,
              );
            }
          }
        }
        return;
      }
      case "expect": {
        walkPlan(node.source, srcPath);
        for (const { law, atLeast } of node.laws) {
          if (law.kind !== "causal") continue;
          const norm = normalizeLocalPlan(node.source);
          const res = checkCausalPlan(norm.root, norm.scanInfo, {
            granularity: law.granularity,
            ...(law.allowLookahead ? { allowLookahead: law.allowLookahead } : {}),
            ...(law.recordedAsOf !== undefined ? { recordedAsOf: law.recordedAsOf } : {}),
            ...(law.vintagePolicy !== undefined ? { vintagePolicy: law.vintagePolicy } : {}),
          });
          for (const lag of res.assumedLags) {
            emitAdv(
              {
                code: "A-ASSUMED-LAG",
                message: `Causal check (${law.granularity}) relies on assumedLag (${localDurationText(lag)}) rather than an explicit knownAt column (§8.2).`,
                suggestion: advisoryFixFor("A-ASSUMED-LAG"),
              },
              path,
              node,
            );
          }
          if (atLeast === "assumed" && !res.certificate.ok) {
            const why = res.certificate.violations[0]?.reason ?? `plan contains ${res.certificate.opaque.length} opaque node(s)`;
            emitAdv(
              {
                code: "A-NONCAUSAL",
                message: `Assumed law.causal(${JSON.stringify(law.granularity)}) bypasses causality finding: ${why}`,
                suggestion: advisoryFixFor("A-NONCAUSAL"),
              },
              path,
              node,
            );
          }
        }
        return;
      }
      default:
        if ("source" in node) walkPlan(node.source, srcPath);
        return;
    }
  };

  walkPlan(rootFrame._plan, []);

  for (const entry of rootFrame._proof.entries) {
    if (entry.source !== "model") continue;
    const bp = branchPathOf(entry.path);
    advice.push(
      Object.freeze({
        code: "A-MODEL-ASSUMPTION",
        message: entry.what,
        ...(bp ? { path: bp } : {}),
        ...(entry.verb !== undefined ? { verb: entry.verb } : {}),
        suggestion: advisoryFixFor("A-MODEL-ASSUMPTION"),
      }),
    );
    if (/\bnon-?causal\b/i.test(entry.what)) {
      advice.push(
        Object.freeze({
          code: "A-NONCAUSAL",
          message: entry.what,
          ...(bp ? { path: bp } : {}),
          ...(entry.verb !== undefined ? { verb: entry.verb } : {}),
          suggestion: advisoryFixFor("A-NONCAUSAL"),
        }),
      );
    }
  }

  dedupeAdvisories(advice, adviceOrigins);
  const text = formatAdvisories(advice);
  Object.defineProperty(advice, "text", { value: text, enumerable: false, writable: false, configurable: false });
  Object.defineProperty(advice, INSPECT, { value: () => text });
  return Object.freeze(advice) as unknown as AdvisoryList;
}

/** Pure ClickHouse-exact windowFunnel evaluator (verified across all 5 modes on 26.8 & latest; decision 0193). */
function evalWindowFunnel(
  rows: readonly { readonly t: bigint; readonly conds: readonly boolean[] }[],
  windowTicks: bigint,
  mode?: WindowFunnelMode,
): number {
  const M = rows.length > 0 ? rows[0]!.conds.length : 0;
  if (M === 0 || rows.length === 0) return 0;
  if (mode === "strict_once") {
    const byTs = new Map<bigint, number[]>();
    for (const r of rows) {
      let mask = 0;
      for (let i = 0; i < M; i++) if (r.conds[i]) mask |= 1 << i;
      if (mask === 0) continue;
      let list = byTs.get(r.t);
      if (!list) {
        list = [];
        byTs.set(r.t, list);
      }
      list.push(mask);
    }
    const times = [...byTs.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    let eventsTs: (bigint | null)[] = new Array<bigint | null>(M).fill(null);
    for (const ts of times) {
      const masks = byTs.get(ts)!;
      const nextTs = eventsTs.slice();
      const starts: (readonly [number, bigint])[] = [[0, ts]];
      for (let b = 1; b < M; b++) {
        if (eventsTs[b - 1] !== null && ts - eventsTs[b - 1]! <= windowTicks) {
          starts.push([b, eventsTs[b - 1]!]);
        }
      }
      for (const [base, startTs] of starts) {
        const matchRow = new Array<number>(masks.length).fill(-1);
        const tryAugment = (step: number, visited: boolean[]): boolean => {
          for (let ri = 0; ri < masks.length; ri++) {
            if ((masks[ri]! & (1 << step)) === 0 || visited[ri]) continue;
            visited[ri] = true;
            if (matchRow[ri] === -1 || tryAugment(matchRow[ri]!, visited)) {
              matchRow[ri] = step;
              return true;
            }
          }
          return false;
        };
        for (let step = base; step < M; step++) {
          const visited = new Array<boolean>(masks.length).fill(false);
          if (!tryAugment(step, visited)) break;
          if (nextTs[step] === null || startTs > nextTs[step]!) nextTs[step] = startTs;
          if (step + 1 === M) return M;
        }
      }
      eventsTs = nextTs;
    }
    for (let i = M - 1; i >= 0; i--) if (eventsTs[i] !== null) return i + 1;
    return 0;
  }
  const strictOrder = mode === "strict_order";
  const strictDedup = mode === "strict_deduplication";
  const strictIncrease = mode === "strict_increase";
  const events: (readonly [bigint, number])[] = [];
  for (const r of rows) {
    let any = false;
    for (let i = 0; i < M; i++) {
      if (r.conds[i]) {
        events.push([r.t, i + 1]);
        any = true;
      }
    }
    if (!any && strictOrder) events.push([r.t, 0]);
  }
  if (events.length === 0) return 0;
  events.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  const eventsTs: ({ readonly first: bigint; readonly prev: bigint } | null)[] = new Array(M).fill(null);
  let firstEvent = false;
  for (const [ts, ev] of events) {
    if (ev === 0) {
      if (strictOrder && firstEvent) break;
      continue;
    }
    const eIdx = ev - 1;
    if (eIdx === 0) {
      eventsTs[0] = { first: ts, prev: ts };
      firstEvent = true;
    } else if (strictDedup && firstEvent && eventsTs[eIdx] !== null) {
      for (let i = M - 1; i >= 0; i--) if (eventsTs[i] !== null) return i + 1;
      return 0;
    } else if (strictOrder && firstEvent && eventsTs[eIdx - 1] === null) {
      break;
    } else if (eventsTs[eIdx - 1] !== null) {
      const prev = eventsTs[eIdx - 1]!;
      const okTime = strictIncrease ? ts > prev.prev : ts >= prev.prev;
      if (okTime && ts - prev.first <= windowTicks) {
        eventsTs[eIdx] = { first: prev.first, prev: ts };
        if (eIdx + 1 === M) return M;
      }
    }
  }
  for (let i = M - 1; i >= 0; i--) if (eventsTs[i] !== null) return i + 1;
  return 0;
}

/** Pure deterministic 32-bit hash for `LocalFrame.sample()` (L10). */
function rowHash32(n: number): number {
  let x = (n + 0x9e3779b9) | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

type LocalStep =
  | { readonly kind: "filter"; readonly predicates: readonly Node[]; readonly nowNs?: bigint }
  | { readonly kind: "select"; readonly names: readonly string[] }
  | { readonly kind: "project"; readonly entries: readonly (readonly [string, Node, ResultColumn])[] }
  | { readonly kind: "rename"; readonly mapping: ReadonlyMap<string, string> }
  | { readonly kind: "assign"; readonly entries: readonly (readonly [string, Node, ResultColumn])[] }
  | { readonly kind: "explode"; readonly col: string; readonly as: string; readonly outer: boolean; readonly outCol: LocalCol }
  | { readonly kind: "unpivot"; readonly columns: readonly string[]; readonly nameCol: LocalCol; readonly valueCol: LocalCol }
  | { readonly kind: "sample"; readonly spec: SampleSpec }
  | { readonly kind: "distinct" }
  | { readonly kind: "sort"; readonly keys: readonly SortKey[] }
  | { readonly kind: "limit"; readonly count: number; readonly offset: number }
  | { readonly kind: "limitBy"; readonly by: readonly string[]; readonly count: number; readonly offset: number }
  | { readonly kind: "union"; readonly others: readonly LocalFrameImpl[]; readonly byName?: true; readonly allowMissing?: boolean; readonly outCols?: readonly LocalCol[] }
  | { readonly kind: "latestBy"; readonly key: readonly string[]; readonly orderBy: readonly SortKey[] }
  | {
      readonly kind: "agg";
      readonly keys: readonly (readonly [string, Node, ResultColumn])[];
      readonly measures: readonly (readonly [string, Node, ResultColumn])[];
      readonly dropNull: boolean;
      readonly modifier?: "rollup" | "cube";
    }
  | LocalResampleStep
  | { readonly kind: "expect"; readonly laws: readonly Law[] }
  | LocalJoinStep
  | LocalAsofStep;

/** Hash key for a single scalar join value; returns `null` when the value cannot match (NULL unless `nullsEqual`, or NaN). */
function joinScalarKey(v: unknown, base: ChDtype, nullsEqual: boolean, fixedNormalized = false): string | null {
  if (v === null || v === undefined) return nullsEqual ? "\u0001N" : null;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return null;
    const exactInt = floatToExactInt(v);
    if (exactInt !== undefined) return `n:${exactInt.toString()}`;
    return `f:${Object.is(v, -0) ? 0 : v}`;
  }
  if (typeof v === "bigint") {
    if (base.kind === "date") return `d:${v.toString()}`;
    if (base.kind === "datetime" || base.kind === "datetime64") {
      const prec = base.kind === "datetime64" ? base.precision : 0;
      // Normalize instants to nanosecond ticks so DateTime and DateTime64(p) join identically.
      const scale = 10n ** BigInt(9 - prec);
      return `t:${(v * scale).toString()}`;
    }
    if (base.kind === "decimal") {
      // Canonical decimal numeric string so different scales with equal value match.
      const sign = v < 0n ? "-" : "";
      const abs = v < 0n ? -v : v;
      if (base.scale === 0) return `n:${sign}${abs.toString()}`;
      const s = abs.toString().padStart(base.scale + 1, "0");
      const intPart = s.slice(0, s.length - base.scale);
      const fracPart = s.slice(s.length - base.scale).replace(/0+$/, "");
      return fracPart ? `n:${sign}${intPart}.${fracPart}` : `n:${sign}${intPart}`;
    }
    return `n:${v.toString()}`;
  }
  if (typeof v === "boolean") return `b:${v ? "1" : "0"}`;
  if (typeof v === "string") {
    if (base.kind === "ipv4") return `ip:${((0xffffn << 32n) | ipNumber(v)).toString()}`;
    if (base.kind === "ipv6") return `ip:${ipNumber(v).toString()}`;
    if (base.kind === "uuid") return `u:${v.toLowerCase()}`;
    const s = fixedNormalized ? v.replace(/\0+$/, "") : v;
    return `s:${s.length}:${s}`;
  }
  if (v instanceof Uint8Array) {
    let b = v;
    if (fixedNormalized) {
      let end = b.byteLength;
      while (end > 0 && b[end - 1] === 0) end--;
      if (end < b.byteLength) b = b.subarray(0, end);
    }
    if (b.byteLength === 0 || isValidUtf8(b)) {
      const s = decodeUtf8(b);
      return `s:${s.length}:${s}`;
    }
    let hex = "";
    for (let i = 0; i < b.byteLength; i++) hex += b[i]!.toString(16).padStart(2, "0");
    return `x:${b.byteLength}:${hex}`;
  }
  return null;
}

const isCompositeBase = (base: ChDtype): boolean =>
  base.kind === "array" || base.kind === "map" || base.kind === "tuple" || base.kind === "geo";

/** ClickHouse default value for non-nullable composite columns on unmatched `leftJoin` rows. */
function defaultValueForDtype(d: ChDtype): unknown {
  if (d.kind === "nullable") return null;
  if (d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") return defaultValueForDtype(d.inner);
  switch (d.kind) {
    case "array": return [];
    case "map": return new Map();
    case "tuple": return Object.freeze(d.elements.map((e) => defaultValueForDtype(e.dtype)));
    case "geo": return d.geo === "Geometry" ? null : d.geo === "Point" ? Object.freeze([0, 0]) : Object.freeze([]);
    case "int": return d.bits <= 32 ? 0 : 0n;
    case "float": return 0;
    case "bool": return false;
    case "string": return "";
    case "decimal": return new DecimalValueImpl(0n, d.scale);
    case "date": return new DateValueImpl(0);
    case "datetime": return new InstantValueImpl(0n, 0, d.timezone);
    case "datetime64": return new InstantValueImpl(0n, d.precision as DateTimePrecision, d.timezone);
    case "enum": return d.members[0]?.[0] ?? "";
    case "uuid": return "00000000-0000-0000-0000-000000000000";
    case "ipv4": return "0.0.0.0";
    case "ipv6": return "::";
    default: return null;
  }
}

const isNonScalarOuterBase = (base: ChDtype): boolean => isCompositeBase(base) || base.kind === "json";

function outerDefaultForDtype(d: ChDtype): unknown {
  if (d.kind === "nullable") return null;
  if (d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") return outerDefaultForDtype(d.inner);
  if (d.kind === "json") return "{}";
  return defaultValueForDtype(d);
}

function makeOuterLocalCol(col: LocalCol, name: string): LocalCol {
  if (col.info.dtype.kind === "nullable" || isNonScalarOuterBase(col.base)) {
    return renameLocalCol(col, name);
  }
  const info = makeNullableCol(name, col.base, col.info.typeText);
  return col.rt.hint ? toLocalColWithRt(info, Object.freeze({ ...nullable(col.rt, true), hint: col.rt.hint })) : toLocalCol(info);
}

/** Rewrite right-side column refs inside an expression for a shadow renamed right plan node. */
function rewriteShadowRightRefs(node: Node, map: ReadonlyMap<string, string>, sidedOnly: boolean): Node {
  if (map.size === 0) return node;
  const walk = (n: Node): Node => {
    switch (n.kind) {
      case "col": {
        if (sidedOnly ? n.side !== "right" : n.side === "left") return n;
        const next = map.get(n.name);
        return next === undefined || next === n.name
          ? n
          : Object.freeze(n.side ? { kind: "col" as const, name: next, side: n.side } : { kind: "col" as const, name: next });
      }
      case "unary":
      case "cast":
      case "as": {
        const arg = walk(n.arg);
        return arg === n.arg ? n : Object.freeze({ ...n, arg });
      }
      case "bin": {
        const lhs = walk(n.lhs);
        const rhs = walk(n.rhs);
        return lhs === n.lhs && rhs === n.rhs ? n : Object.freeze({ ...n, lhs, rhs });
      }
      case "decimalDiv": {
        const num = walk(n.num);
        const den = walk(n.den);
        return num === n.num && den === n.den ? n : Object.freeze({ ...n, num, den });
      }
      case "in": {
        const arg = walk(n.arg);
        const values = n.values.map(walk);
        return arg === n.arg && values.every((v, i) => v === n.values[i]) ? n : Object.freeze({ ...n, arg, values: Object.freeze(values) });
      }
      case "inSubquery": {
        const arg = walk(n.arg);
        if (arg === n.arg) return n;
        const made = Object.freeze({ ...n, arg });
        const sub = localSubquery(n);
        if (sub) registerLocalSubquery(made, sub);
        const srv = subqueryFrame(n);
        if (srv) registerSubqueryFrame(made, srv);
        return made;
      }
      case "case": {
        const branches = n.branches.map(([w, th]) => Object.freeze([walk(w), walk(th)] as const));
        const otherwise = n.otherwise ? walk(n.otherwise) : null;
        return Object.freeze({ ...n, branches: Object.freeze(branches), otherwise });
      }
      case "at": {
        const base = walk(n.base);
        const key = walk(n.key);
        return base === n.base && key === n.key ? n : Object.freeze({ ...n, base, key });
      }
      case "builtin":
      case "geo": {
        const args = n.args.map(walk);
        return args.every((a, i) => a === n.args[i]) ? n : Object.freeze({ ...n, args: Object.freeze(args) });
      }
      case "lambda": {
        const body = walk(n.body);
        return body === n.body ? n : Object.freeze({ ...n, body });
      }
      default:
        return n;
    }
  };
  return walk(node);
}

function collectWindows(node: Node, out: Extract<Node, { kind: "window" | "shift" }>[]): void {
  switch (node.kind) {
    case "window":
      for (const b of node.scope.by) collectWindows(b, out);
      if (node.scope.kind === "cum") {
        for (const k of node.scope.orderBy) collectWindows(k.expr, out);
      } else if (node.scope.kind === "roll") {
        if (node.scope.frame.kind === "rows") for (const k of node.scope.frame.orderBy) collectWindows(k.expr, out);
        else collectWindows(node.scope.frame.on, out);
      }
      collectWindows(node.body, out);
      out.push(node);
      return;
    case "shift":
      collectWindows(node.arg, out);
      for (const b of node.by) collectWindows(b, out);
      for (const k of node.orderBy) collectWindows(k.expr, out);
      out.push(node);
      return;
    case "unary":
    case "cast":
    case "as":
      collectWindows(node.arg, out);
      return;
    case "bin":
      collectWindows(node.lhs, out);
      collectWindows(node.rhs, out);
      return;
    case "decimalDiv":
      collectWindows(node.num, out);
      collectWindows(node.den, out);
      return;
    case "at":
      collectWindows(node.base, out);
      collectWindows(node.key, out);
      return;
    case "in":
      collectWindows(node.arg, out);
      for (const v of node.values) collectWindows(v, out);
      return;
    case "inSubquery":
      collectWindows(node.arg, out);
      return;
    case "case":
      for (const [w, th] of node.branches) {
        collectWindows(w, out);
        collectWindows(th, out);
      }
      if (node.otherwise) collectWindows(node.otherwise, out);
      return;
    case "builtin":
    case "geo":
      for (const arg of node.args) collectWindows(arg, out);
      return;
    case "lambda":
      collectWindows(node.body, out);
      return;
  }
}

function collectAggLeaves(node: Node, out: Extract<Node, { kind: "agg" }>[]): void {
  switch (node.kind) {
    case "agg":
      out.push(node);
      return;
    case "unary":
    case "cast":
    case "as":
      collectAggLeaves(node.arg, out);
      return;
    case "bin":
      collectAggLeaves(node.lhs, out);
      collectAggLeaves(node.rhs, out);
      return;
    case "decimalDiv":
      collectAggLeaves(node.num, out);
      collectAggLeaves(node.den, out);
      return;
    case "at":
      collectAggLeaves(node.base, out);
      collectAggLeaves(node.key, out);
      return;
    case "in":
      collectAggLeaves(node.arg, out);
      for (const v of node.values) collectAggLeaves(v, out);
      return;
    case "inSubquery":
      collectAggLeaves(node.arg, out);
      return;
    case "case":
      for (const [w, th] of node.branches) {
        collectAggLeaves(w, out);
        collectAggLeaves(th, out);
      }
      if (node.otherwise) collectAggLeaves(node.otherwise, out);
      return;
    case "builtin":
    case "geo":
      for (const arg of node.args) collectAggLeaves(arg, out);
      return;
    case "lambda":
      collectAggLeaves(node.body, out);
      return;
  }
}

function partitionBy(
  by: readonly Node[],
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
  cache: Map<Node, readonly TypedVal[]>,
): number[][] {
  if (by.length === 0) {
    return data.numRows > 0 ? [Array.from({ length: data.numRows }, (_, i) => i)] : [];
  }
  const partitions = new Map<string, number[]>();
  for (let r = 0; r < data.numRows; r++) {
    let key = "";
    for (let b = 0; b < by.length; b++) {
      const kv = evalRowExpr(by[b]!, r, data, colIndex, undefined, cache);
      const part = groupKeyIdentity(kv.v, kv.base);
      key += b === 0 ? part : `\u0000${part}`;
    }
    let rows = partitions.get(key);
    if (!rows) {
      rows = [];
      partitions.set(key, rows);
    }
    rows.push(r);
  }
  return [...partitions.values()];
}

function sortPartitionRows(
  rows: readonly number[],
  order: readonly SortKey[],
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
  cache: Map<Node, readonly TypedVal[]>,
): { readonly row: number; readonly keys: TypedVal[] }[] {
  const entries = rows.map((row) => ({
    row,
    keys: order.map((k) => evalRowExpr(k.expr, row, data, colIndex, undefined, cache)),
  }));
  entries.sort((a, b) => {
    for (let i = 0; i < order.length; i++) {
      const c = compareSortKey(a.keys[i]!.v, b.keys[i]!.v, a.keys[i]!.base, order[i]!);
      if (c !== 0) return c;
    }
    return 0;
  });
  return entries;
}

function evalRankedLeafForPartition(
  leaf: Extract<Node, { kind: "agg" }>,
  rows: readonly number[],
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
  cache: Map<Node, readonly TypedVal[]>,
): Map<number, TypedVal> {
  const ord = leaf.options.orderBy!;
  const sorted = sortPartitionRows(rows, ord, data, colIndex, cache);
  const N = sorted.length;
  const out = new Map<number, TypedVal>();
  if (leaf.kernel === "nthValue") {
    const idx = leaf.options.n! - 1;
    const argNode = leaf.args[0]!;
    const argBase = inferNodeBase(argNode, data.cols);
    const val: TypedVal = idx >= 0 && idx < N
      ? evalRowExpr(argNode, sorted[idx]!.row, data, colIndex, undefined, cache)
      : { v: isCompositeBase(argBase) ? defaultValueForDtype(argBase) : null, base: argBase };
    for (const r of rows) out.set(r, val);
    return out;
  }
  const sameKeys = (a: readonly TypedVal[], b: readonly TypedVal[]): boolean => {
    for (let i = 0; i < ord.length; i++) {
      if (compareSortKey(a[i]!.v, b[i]!.v, a[i]!.base, ord[i]!) !== 0) return false;
    }
    return true;
  };
  let runStart = 0;
  let distinctGroup = 0;
  while (runStart < N) {
    let runEnd = runStart;
    while (runEnd + 1 < N && sameKeys(sorted[runStart]!.keys, sorted[runEnd + 1]!.keys)) runEnd++;
    const beforeLen = runStart;
    const cumeFrac = (runEnd + 1) / N;
    for (let i = runStart; i <= runEnd; i++) {
      const row = sorted[i]!.row;
      switch (leaf.kernel) {
        case "rowNumber":
          out.set(row, { v: BigInt(i + 1), base: UINT64_DTYPE });
          break;
        case "rank":
          out.set(row, { v: BigInt(beforeLen + 1), base: UINT64_DTYPE });
          break;
        case "denseRank":
          out.set(row, { v: BigInt(distinctGroup + 1), base: UINT64_DTYPE });
          break;
        case "percentRank":
          out.set(row, { v: N <= 1 ? 0 : beforeLen / (N - 1), base: FLOAT64_DTYPE });
          break;
        case "cumeDist":
          out.set(row, { v: cumeFrac, base: FLOAT64_DTYPE });
          break;
        case "ntile": {
          const k = leaf.options.n!;
          const q = Math.floor(N / k);
          const rem = N % k;
          const cutoff = rem * (q + 1);
          const bucket = i < cutoff ? Math.floor(i / (q + 1)) + 1 : rem + Math.floor((i - cutoff) / q) + 1;
          out.set(row, { v: BigInt(bucket), base: UINT64_DTYPE });
          break;
        }
      }
    }
    distinctGroup++;
    runStart = runEnd + 1;
  }
  return out;
}

function evalWindowsForExpr(
  node: Node,
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
): WindowCache | undefined {
  const wins: Extract<Node, { kind: "window" | "shift" }>[] = [];
  collectWindows(node, wins);
  if (wins.length === 0) return undefined;
  const cache = new Map<Node, readonly TypedVal[]>();
  for (const wNode of wins) {
    if (cache.has(wNode)) continue;
    const perRow = new Array<TypedVal>(data.numRows);
    if (wNode.kind === "shift") {
      if (!wNode.orderBy.length) fail("E-ORDER", "shift() requires orderBy in toLocal().");
      const argBase = inferNodeBase(wNode.arg, data.cols);
      const nullVal: TypedVal = { v: isCompositeBase(argBase) ? defaultValueForDtype(argBase) : null, base: argBase };
      for (const partRows of partitionBy(wNode.by, data, colIndex, cache)) {
        const sorted = sortPartitionRows(partRows, wNode.orderBy, data, colIndex, cache);
        for (let i = 0; i < sorted.length; i++) {
          const target = i - wNode.n;
          perRow[sorted[i]!.row] = target >= 0 && target < sorted.length
            ? evalRowExpr(wNode.arg, sorted[target]!.row, data, colIndex, undefined, cache)
            : nullVal;
        }
      }
      cache.set(wNode, perRow);
      continue;
    }

    const scope = wNode.scope;
    const leaves: Extract<Node, { kind: "agg" }>[] = [];
    collectAggLeaves(wNode.body, leaves);
    const rankedLeaves = leaves.filter((leaf) => RANKED_KERNELS.has(leaf.kernel));
    const jointArgs: Node[] = scope.support === "joint" && leaves.length > 1
      ? leaves.flatMap((leaf) => leaf.args)
      : [];
    const sampleRows = (rows: readonly number[]): readonly number[] =>
      jointArgs.length > 0
        ? rows.filter((r) => jointArgs.every((arg) => evalRowExpr(arg, r, data, colIndex, undefined, cache).v !== null))
        : rows;
    const partitions = partitionBy(scope.by, data, colIndex, cache);

    if (scope.kind === "over") {
      for (const rows of partitions) {
        if (rankedLeaves.length > 0) {
          const leafMaps = new Map<Node, Map<number, TypedVal>>();
          for (const leaf of rankedLeaves) {
            leafMaps.set(leaf, evalRankedLeafForPartition(leaf, rows, data, colIndex, cache));
          }
          if (wNode.body.kind === "agg" && rankedLeaves.length === 1) {
            const m = leafMaps.get(wNode.body)!;
            for (const r of rows) perRow[r] = m.get(r)!;
          } else {
            const sampled = sampleRows(rows);
            for (const r of rows) {
              const overrides = new Map<Node, TypedVal>();
              for (const [leaf, m] of leafMaps) overrides.set(leaf, m.get(r)!);
              perRow[r] = evalAggNode(wNode.body, sampled, data, colIndex, cache, overrides);
            }
          }
        } else {
          const val = evalAggNode(wNode.body, sampleRows(rows), data, colIndex, cache);
          for (const r of rows) perRow[r] = val;
        }
      }
      cache.set(wNode, perRow);
      continue;
    }

    if (scope.kind === "cum") {
      if (!scope.orderBy.length) fail("E-ORDER", "cum() requires orderBy in toLocal().");
      for (const rows of partitions) {
        const sorted = sortPartitionRows(rows, scope.orderBy, data, colIndex, cache);
        for (let at = 0; at < sorted.length; at++) {
          const prefixRows = sorted.slice(0, at + 1).map((e) => e.row);
          perRow[sorted[at]!.row] = evalAggNode(wNode.body, sampleRows(prefixRows), data, colIndex, cache);
        }
      }
      cache.set(wNode, perRow);
      continue;
    }

    if (scope.kind === "roll") {
      const least = scope.minPeriods;
      const sampledNodes = least > 0 ? leaves.flatMap((leaf) => leaf.args) : [];
      const outBase = inferNodeBase(wNode.body, data.cols);
      const nullVal: TypedVal = { v: outBase.kind === "array" || outBase.kind === "map" ? defaultValueForDtype(outBase) : null, base: outBase };
      const meetsMin = (winRows: readonly number[]): boolean => {
        if (least <= 0) return true;
        let ok = 0;
        for (const r of winRows) {
          if (sampledNodes.every((a) => evalRowExpr(a, r, data, colIndex, undefined, cache).v !== null)) ok++;
        }
        return ok >= least;
      };
      if (scope.frame.kind === "rows") {
        const frame = scope.frame;
        if (!frame.orderBy.length) fail("E-ORDER", "roll({ rows }) requires orderBy in toLocal().");
        const fwd = frame.following ?? 0;
        for (const rows of partitions) {
          const sorted = sortPartitionRows(rows, frame.orderBy, data, colIndex, cache);
          for (let at = 0; at < sorted.length; at++) {
            const winRows = sorted.slice(Math.max(0, at - frame.n + 1), Math.min(sorted.length, at + fwd + 1)).map((e) => e.row);
            perRow[sorted[at]!.row] = meetsMin(winRows)
              ? evalAggNode(wNode.body, sampleRows(winRows), data, colIndex, cache)
              : nullVal;
          }
        }
      } else {
        const frame = scope.frame;
        const onBase = inferNodeBase(frame.on, data.cols);
        if (onBase.kind !== "date" && onBase.kind !== "datetime" && onBase.kind !== "datetime64") {
          fail("E-TYPE", `roll() time window requires a date or timestamp column, not ${onBase.kind}.`);
        }
        const tickNs = onBase.kind === "date" ? 86_400_000_000_000n : 10n ** BigInt(9 - instantPrecision(onBase));
        const backNs = BigInt(frame.length.ns);
        const backOffset = backNs === 0n ? 0n : frame.closed === "both" ? backNs / tickNs : (backNs - 1n) / tickNs;
        const fwdOffset = frame.following ? BigInt(frame.following.ns) / tickNs : 0n;
        for (const rows of partitions) {
          const entries = rows.map((r) => {
            const tv = evalRowExpr(frame.on, r, data, colIndex, undefined, cache).v;
            return { row: r, t: tv === null ? null : (tv as bigint) };
          });
          for (const entry of entries) {
            if (entry.t === null) {
              perRow[entry.row] = nullVal;
              continue;
            }
            const lo = entry.t - backOffset;
            const hi = entry.t + fwdOffset;
            const winRows = entries
              .filter((e) => e.t !== null && e.t >= lo && e.t <= hi)
              .map((e) => e.row);
            perRow[entry.row] = meetsMin(winRows)
              ? evalAggNode(wNode.body, sampleRows(winRows), data, colIndex, cache)
              : nullVal;
          }
        }
      }
      cache.set(wNode, perRow);
      continue;
    }

    unsupported(`Window scope ${JSON.stringify((scope as { kind: string }).kind)} is not supported in toLocal().`);
  }
  return cache;
}

function castFullKeyVal(v: unknown, fromBase: ChDtype, toBase: ChDtype): unknown {
  if (v === null || v === undefined) return null;
  if (fromBase.kind === "string" && fromBase.fixed !== undefined && toBase.kind === "string" && toBase.fixed === undefined) {
    if (v instanceof Uint8Array) {
      let end = v.byteLength;
      while (end > 0 && v[end - 1] === 0) end--;
      return end === v.byteLength ? v : v.subarray(0, end);
    }
    return (v as string).replace(/\0+$/, "");
  }
  if (fromBase.kind === "ipv4" && toBase.kind === "ipv6") {
    return `::ffff:${v as string}`;
  }
  if (dtypeToText(fromBase) === dtypeToText(toBase)) return v;
  return evalCast({ v, base: fromBase }, toBase).v;
}

function castUnionVal(v: unknown, fromBase: ChDtype, toBase: ChDtype): unknown {
  if (v === null || v === undefined) return null;
  if (fromBase.kind === "array" && toBase.kind === "array") {
    const fEl = unwrapDtype(fromBase.item);
    const tEl = unwrapDtype(toBase.item);
    if (dtypeToText(fEl) === dtypeToText(tEl)) return v;
    return (v as readonly unknown[]).map((el) => {
      if (el === null || el === undefined) return null;
      return fromInternal(castUnionVal(toInternal(el, fEl), fEl, tEl), tEl);
    });
  }
  if (fromBase.kind === "map" && toBase.kind === "map") {
    const fK = unwrapDtype(fromBase.key);
    const tK = unwrapDtype(toBase.key);
    const fV = unwrapDtype(fromBase.value);
    const tV = unwrapDtype(toBase.value);
    if (dtypeToText(fK) === dtypeToText(tK) && dtypeToText(fV) === dtypeToText(tV)) return v;
    const out = new Map<unknown, unknown>();
    const entries = v instanceof Map ? v.entries() : (v as readonly [unknown, unknown][]);
    for (const [mk, mv] of entries) {
      const nk = dtypeToText(fK) === dtypeToText(tK) ? mk : fromInternal(castUnionVal(toInternal(mk, fK), fK, tK), tK);
      const nv = mv === null || mv === undefined ? null : dtypeToText(fV) === dtypeToText(tV) ? mv : fromInternal(castUnionVal(toInternal(mv, fV), fV, tV), tV);
      out.set(nk, nv);
    }
    return out;
  }
  if (fromBase.kind === "tuple" && toBase.kind === "tuple" && fromBase.elements.length === toBase.elements.length && Array.isArray(v)) {
    const vals = v as readonly unknown[];
    return toBase.elements.map((tEl, i) => {
      const raw = vals[i];
      if (raw === null || raw === undefined) return null;
      const fBase = unwrapDtype(fromBase.elements[i]!.dtype);
      const tBase = unwrapDtype(tEl.dtype);
      if (dtypeToText(fBase) === dtypeToText(tBase)) return raw;
      return fromInternal(castUnionVal(toInternal(raw, fBase), fBase, tBase), tBase);
    });
  }
  return castFullKeyVal(v, fromBase, toBase);
}

function beatsLocalVal(a: unknown, b: unknown, base: ChDtype, reversed: boolean): number {
  if (a === null || a === undefined || b === null || b === undefined) {
    const an = a === null || a === undefined;
    const bn = b === null || b === undefined;
    return an && bn ? 0 : an ? -1 : 1;
  }
  if (base.kind === "float") {
    const an = Number.isNaN(a as number);
    const bn = Number.isNaN(b as number);
    if (an || bn) return an && bn ? 0 : an ? -1 : 1;
  }
  if (base.kind === "array") {
    const aa = a as readonly unknown[];
    const bb = b as readonly unknown[];
    const itemBase = unwrapDtype(base.item);
    for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
      const c = beatsLocalVal(toInternal(aa[i], itemBase), toInternal(bb[i], itemBase), itemBase, reversed);
      if (c !== 0) return c;
    }
    const d = aa.length - bb.length;
    return reversed ? -d : d;
  }
  if (base.kind === "map") {
    const aa = a instanceof Map ? [...a.entries()] : (a as readonly [unknown, unknown][]);
    const bb = b instanceof Map ? [...b.entries()] : (b as readonly [unknown, unknown][]);
    const keyBase = unwrapDtype(base.key);
    const valBase = unwrapDtype(base.value);
    for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
      const ck = beatsLocalVal(toInternal(aa[i]![0], keyBase), toInternal(bb[i]![0], keyBase), keyBase, reversed);
      if (ck !== 0) return ck;
      const cv = beatsLocalVal(toInternal(aa[i]![1], valBase), toInternal(bb[i]![1], valBase), valBase, reversed);
      if (cv !== 0) return cv;
    }
    const d = aa.length - bb.length;
    return reversed ? -d : d;
  }
  if (base.kind === "tuple") {
    const aa = a as readonly unknown[];
    const bb = b as readonly unknown[];
    for (let i = 0; i < base.elements.length; i++) {
      const eb = unwrapDtype(base.elements[i]!.dtype);
      const c = beatsLocalVal(toInternal(aa[i], eb), toInternal(bb[i], eb), eb, reversed);
      if (c !== 0) return c;
    }
    return 0;
  }
  const c = compareNonNull(a, base, b, base, true);
  return reversed ? -c : c;
}

function runStep(data: LocalData, step: LocalStep): LocalData {
  const colIndex = new Map(data.cols.map((c, i) => [c.info.name, i]));

  switch (step.kind) {
    case "filter": {
      const preds = activeOmittedParams?.size
        ? step.predicates.map((p) => keep(p, activeOmittedParams!)).filter((p): p is Node => p !== null)
        : step.predicates;
      if (preds.length === 0) return data;
      const vec = tryVectorFilter(preds, data, colIndex);
      if (vec) return vec;
      const caches = preds.map((pred) => evalWindowsForExpr(pred, data, colIndex));
      const kept: number[] = [];
      for (let r = 0; r < data.numRows; r++) {
        let pass = true;
        for (let p = 0; p < preds.length; p++) {
          if (evalRowExpr(preds[p]!, r, data, colIndex, undefined, caches[p]).v !== true) {
            pass = false;
            break;
          }
        }
        if (pass) kept.push(r);
      }
      const colData = data.colData.map((col) => kept.map((r) => col[r]!));
      return { cols: data.cols, colData, numRows: kept.length, order: data.order };
    }
    case "select": {
      const idxs = step.names.map((name) => colIndex.get(name)!);
      if (data.rawCols) {
        return makeLazyLocalData(
          idxs.map((i) => data.cols[i]!),
          idxs.map((i) => data.rawCols![i]!),
          data.numRows,
          data.order,
          data.selection,
        );
      }
      return {
        cols: idxs.map((i) => data.cols[i]!),
        colData: idxs.map((i) => data.colData[i]!),
        numRows: data.numRows,
        order: data.order,
      };
    }
    case "project": {
      const nextCols: LocalCol[] = [];
      const nextData: (readonly unknown[])[] = [];
      for (const [name, node, info] of step.entries) {
        if (node.kind === "col") {
          const idx = colIndex.get(node.name)!;
          const srcCol = data.cols[idx]!;
          nextCols.push(name === srcCol.info.name ? srcCol : toLocalCol(Object.freeze({ ...srcCol.info, name })));
          nextData.push(data.colData[idx]!);
          continue;
        }
        const winCache = evalWindowsForExpr(node, data, colIndex);
        const vals = new Array<unknown>(data.numRows);
        let sawNull = false;
        for (let r = 0; r < data.numRows; r++) {
          const v = evalRowExpr(node, r, data, colIndex, undefined, winCache).v;
          if (v === null) sawNull = true;
          vals[r] = v;
        }
        const unwrapped = unwrapDtype(info.dtype);
        const finalInfo = sawNull && info.dtype.kind !== "nullable" && unwrapped.kind !== "array" && unwrapped.kind !== "map"
          ? makeNullableCol(name, unwrapped, info.typeText)
          : info;
        nextCols.push(toLocalCol(finalInfo));
        nextData.push(vals);
      }
      return { cols: nextCols, colData: nextData, numRows: data.numRows, order: data.order };
    }
    case "rename": {
      const nextCols = data.cols.map((c) => {
        const nextName = step.mapping.get(c.info.name);
        return nextName === undefined ? c : toLocalCol(Object.freeze({ ...c.info, name: nextName }));
      });
      return { cols: nextCols, colData: data.colData, numRows: data.numRows, order: data.order };
    }
    case "assign": {
      const nextCols = [...data.cols];
      const nextData = [...data.colData];
      const slotMap = new Map(colIndex);
      for (const [name, node, info] of step.entries) {
        const winCache = evalWindowsForExpr(node, data, colIndex);
        const vals = new Array<unknown>(data.numRows);
        let sawNull = false;
        for (let r = 0; r < data.numRows; r++) {
          const v = evalRowExpr(node, r, data, colIndex, undefined, winCache).v;
          if (v === null) sawNull = true;
          vals[r] = v;
        }
        const unwrapped = unwrapDtype(info.dtype);
        const finalInfo = sawNull && info.dtype.kind !== "nullable" && unwrapped.kind !== "array" && unwrapped.kind !== "map"
          ? makeNullableCol(name, unwrapped, info.typeText)
          : info;
        const col = toLocalCol(finalInfo);
        const existing = slotMap.get(name);
        if (existing !== undefined) {
          nextCols[existing] = col;
          nextData[existing] = vals;
        } else {
          slotMap.set(name, nextCols.length);
          nextCols.push(col);
          nextData.push(vals);
        }
      }
      return { cols: nextCols, colData: nextData, numRows: data.numRows, order: data.order };
    }
    case "explode": {
      const srcIdx = colIndex.get(step.col)!;
      const replaceIdx = colIndex.get(step.as);
      const nextCols = [...data.cols];
      let targetIdx: number;
      if (replaceIdx !== undefined) {
        nextCols[replaceIdx] = step.outCol;
        targetIdx = replaceIdx;
      } else {
        targetIdx = nextCols.length;
        nextCols.push(step.outCol);
      }
      const nextData: unknown[][] = nextCols.map(() => []);
      const elBase = step.outCol.base;
      const emptyVal = isCompositeBase(elBase) ? defaultValueForDtype(elBase) : null;
      for (let r = 0; r < data.numRows; r++) {
        const rawArr = data.colData[srcIdx]![r];
        const arr = Array.isArray(rawArr) ? rawArr : [];
        if (arr.length === 0) {
          if (step.outer) {
            for (let c = 0; c < data.cols.length; c++) {
              if (c !== targetIdx) nextData[c]!.push(data.colData[c]![r]!);
            }
            nextData[targetIdx]!.push(emptyVal);
          }
          continue;
        }
        for (let k = 0; k < arr.length; k++) {
          for (let c = 0; c < data.cols.length; c++) {
            if (c !== targetIdx) nextData[c]!.push(data.colData[c]![r]!);
          }
          nextData[targetIdx]!.push(toInternal(arr[k], elBase));
        }
      }
      return { cols: nextCols, colData: nextData, numRows: nextData[0]?.length ?? 0, order: "arbitrary" };
    }
    case "unpivot": {
      const unpivoted = new Set(step.columns);
      const keepIdxs: number[] = [];
      const nextCols: LocalCol[] = [];
      for (let c = 0; c < data.cols.length; c++) {
        if (!unpivoted.has(data.cols[c]!.info.name)) {
          keepIdxs.push(c);
          nextCols.push(data.cols[c]!);
        }
      }
      nextCols.push(step.nameCol, step.valueCol);
      const srcIdxs = step.columns.map((name) => colIndex.get(name)!);
      const nextData: unknown[][] = nextCols.map(() => []);
      const namePos = keepIdxs.length;
      const valPos = keepIdxs.length + 1;
      for (let r = 0; r < data.numRows; r++) {
        for (let k = 0; k < step.columns.length; k++) {
          for (let j = 0; j < keepIdxs.length; j++) {
            nextData[j]!.push(data.colData[keepIdxs[j]!]![r]!);
          }
          nextData[namePos]!.push(step.columns[k]!);
          const sIdx = srcIdxs[k]!;
          nextData[valPos]!.push(castUnionVal(data.colData[sIdx]![r]!, data.cols[sIdx]!.base, step.valueCol.base));
        }
      }
      return { cols: nextCols, colData: nextData, numRows: data.numRows * step.columns.length, order: "arbitrary" };
    }
    case "sample": {
      const { k, offset } = step.spec;
      const kept: number[] = [];
      if (k <= 1) {
        const off = offset === undefined ? 0 : offset < 1 ? offset : data.numRows > 0 ? Math.min(1, offset / data.numRows) : 0;
        const hi = off + k;
        for (let r = 0; r < data.numRows; r++) {
          const u = rowHash32(r) / 4294967296;
          if (u >= off && u < hi) kept.push(r);
        }
      } else {
        const offsetRows = offset === undefined ? 0 : offset < 1 ? Math.floor(offset * data.numRows) : offset;
        if (data.numRows <= k && offsetRows === 0) {
          for (let r = 0; r < data.numRows; r++) kept.push(r);
        } else {
          const order = Array.from({ length: data.numRows }, (_, r) => ({ r, h: rowHash32(r) }));
          order.sort((a, b) => (a.h !== b.h ? a.h - b.h : a.r - b.r));
          const chosen = order.slice(offsetRows, offsetRows + k).map((e) => e.r);
          chosen.sort((a, b) => a - b);
          for (const r of chosen) kept.push(r);
        }
      }
      const colData = data.colData.map((col) => kept.map((r) => col[r]!));
      return { cols: data.cols, colData, numRows: kept.length, order: data.order };
    }
    case "distinct": {
      const seen = new Set<string>();
      const kept: number[] = [];
      for (let r = 0; r < data.numRows; r++) {
        const key = data.cols.map((c, i) => groupKeyIdentity(data.colData[i]![r]!, c.base)).join("\u0000");
        if (!seen.has(key)) {
          seen.add(key);
          kept.push(r);
        }
      }
      const colData = data.colData.map((col, idx) =>
        data.cols[idx]!.base.kind === "float"
          ? kept.map((r) => {
              const v = col[r]!;
              return typeof v === "number" && Object.is(v, -0) ? 0 : v;
            })
          : kept.map((r) => col[r]!),
      );
      return { cols: data.cols, colData, numRows: kept.length, order: data.order };
    }
    case "sort": {
      const caches = step.keys.map((k) => evalWindowsForExpr(k.expr, data, colIndex));
      const keyed = new Array<{ readonly row: number; readonly vals: readonly TypedVal[] }>(data.numRows);
      for (let r = 0; r < data.numRows; r++) {
        keyed[r] = { row: r, vals: step.keys.map((k, i) => evalRowExpr(k.expr, r, data, colIndex, undefined, caches[i])) };
      }
      keyed.sort((a, b) => {
        for (let i = 0; i < step.keys.length; i++) {
          const c = compareSortKey(a.vals[i]!.v, b.vals[i]!.v, a.vals[i]!.base, step.keys[i]!);
          if (c !== 0) return c;
        }
        return 0;
      });
      const colData = data.colData.map((col) => keyed.map((k) => col[k.row]!));
      return { cols: data.cols, colData, numRows: data.numRows, order: "total" };
    }
    case "limit": {
      const start = Math.min(step.offset, data.numRows);
      const end = Math.min(start + step.count, data.numRows);
      const colData = data.colData.map((col) => col.slice(start, end));
      return { cols: data.cols, colData, numRows: end - start, order: data.order };
    }
    case "limitBy": {
      const byIdxs = step.by.map((name) => colIndex.get(name)!);
      const counts = new Map<string, number>();
      const kept: number[] = [];
      for (let r = 0; r < data.numRows; r++) {
        const gid = byIdxs.map((i) => groupKeyIdentity(data.colData[i]![r]!, data.cols[i]!.base)).join("\u0000");
        const seen = counts.get(gid) ?? 0;
        counts.set(gid, seen + 1);
        if (seen >= step.offset && seen < step.offset + step.count) kept.push(r);
      }
      const colData = data.colData.map((col) => kept.map((r) => col[r]!));
      return { cols: data.cols, colData, numRows: kept.length, order: data.order };
    }
    case "union": {
      if (step.byName && step.outCols) {
        const outCols = step.outCols;
        const outData: unknown[][] = outCols.map(() => []);
        let numRows = 0;
        const branches: LocalData[] = [data, ...step.others.map((o) => o._run())];
        for (const bData of branches) {
          const bIndex = new Map(bData.cols.map((c, i) => [c.info.name, i]));
          for (let c = 0; c < outCols.length; c++) {
            const dst = outCols[c]!;
            const srcIdx = bIndex.get(dst.info.name);
            if (srcIdx === undefined) {
              const fill = isNonScalarOuterBase(dst.base) ? outerDefaultForDtype(dst.base) : null;
              for (let r = 0; r < bData.numRows; r++) outData[c]!.push(fill);
            } else {
              const srcCol = bData.cols[srcIdx]!;
              const sameType = dtypeToText(srcCol.base) === dtypeToText(dst.base);
              for (let r = 0; r < bData.numRows; r++) {
                const raw = bData.colData[srcIdx]![r]!;
                outData[c]!.push(sameType ? raw : castUnionVal(raw, srcCol.base, dst.base));
              }
            }
          }
          numRows += bData.numRows;
        }
        return { cols: outCols, colData: outData, numRows, order: "arbitrary" };
      }
      const outData = data.colData.map((col) => [...col]);
      let numRows = data.numRows;
      for (const other of step.others) {
        const oData = other._run();
        const oIndex = new Map(oData.cols.map((c, i) => [c.info.name, i]));
        const remap = data.cols.map((c) => oIndex.get(c.info.name)!);
        for (let r = 0; r < oData.numRows; r++) {
          for (let c = 0; c < data.cols.length; c++) {
            outData[c]!.push(oData.colData[remap[c]!]![r]!);
          }
        }
        numRows += oData.numRows;
      }
      return { cols: data.cols, colData: outData, numRows, order: "arbitrary" };
    }
    case "latestBy": {
      const keyIdxs = step.key.map((name) => colIndex.get(name)!);
      const reversed = step.orderBy[0]!.dir === "desc";
      const winners = new Map<string, { readonly row: number; readonly ordVals: readonly TypedVal[] }>();
      const beats = (candRow: number, candOrd: readonly TypedVal[], best: { readonly row: number; readonly ordVals: readonly TypedVal[] }): boolean => {
        for (let i = 0; i < step.orderBy.length; i++) {
          const c = compareSortKey(candOrd[i]!.v, best.ordVals[i]!.v, candOrd[i]!.base, step.orderBy[i]!);
          if (c !== 0) return c > 0;
        }
        for (let c = 0; c < data.cols.length; c++) {
          const cmp = beatsLocalVal(data.colData[c]![candRow]!, data.colData[c]![best.row]!, data.cols[c]!.base, reversed);
          if (cmp !== 0) return cmp > 0;
        }
        return false;
      };
      for (let r = 0; r < data.numRows; r++) {
        const gid = keyIdxs.map((i) => groupKeyIdentity(data.colData[i]![r]!, data.cols[i]!.base)).join("\u0000");
        const ordVals = step.orderBy.map((k) => evalRowExpr(k.expr, r, data, colIndex));
        const prev = winners.get(gid);
        if (!prev || beats(r, ordVals, prev)) {
          winners.set(gid, { row: r, ordVals });
        }
      }
      const kept = [...winners.values()].map((w) => w.row);
      const colData = data.colData.map((col) => kept.map((r) => col[r]!));
      return { cols: data.cols, colData, numRows: kept.length, order: "arbitrary" };
    }
    case "agg": {
      const vecAgg = tryVectorSingleKeyAgg(step, data, colIndex);
      if (vecAgg) return vecAgg;
      const keyColVals: (readonly unknown[])[] = [];
      const keyColsOut: LocalCol[] = [];
      for (const [kName, kNode, kInfo] of step.keys) {
        if (kNode.kind === "col") {
          const idx = colIndex.get(kNode.name)!;
          const srcCol = data.cols[idx]!;
          const baseCol = kName === srcCol.info.name ? srcCol : toLocalCol(Object.freeze({ ...srcCol.info, name: kName }));
          keyColsOut.push(
            step.modifier !== undefined && baseCol.info.dtype.kind !== "nullable"
              ? toLocalCol(makeNullableCol(kName, baseCol.base, baseCol.info.typeText))
              : baseCol,
          );
          keyColVals.push(data.colData[idx]!);
          continue;
        }
        const winCache = evalWindowsForExpr(kNode, data, colIndex);
        const vals = new Array<unknown>(data.numRows);
        let sawNull = false;
        for (let r = 0; r < data.numRows; r++) {
          const v = evalRowExpr(kNode, r, data, colIndex, undefined, winCache).v;
          if (v === null) sawNull = true;
          vals[r] = v;
        }
        const unwrapped = unwrapDtype(kInfo.dtype);
        const finalInfo = (sawNull || step.modifier !== undefined) && kInfo.dtype.kind !== "nullable" && unwrapped.kind !== "array" && unwrapped.kind !== "map"
          ? makeNullableCol(kName, unwrapped, kInfo.typeText)
          : kInfo;
        keyColsOut.push(toLocalCol(finalInfo));
        keyColVals.push(vals);
      }
      const outCols: LocalCol[] = [
        ...keyColsOut,
        ...step.measures.map(([, , info]) => toLocalCol(info)),
      ];
      if (step.modifier !== undefined) {
        const keptRows: number[] = [];
        for (let r = 0; r < data.numRows; r++) {
          if (step.dropNull && keyColVals.some((vals) => vals[r] === null)) continue;
          keptRows.push(r);
        }
        const outData: unknown[][] = outCols.map(() => []);
        if (keptRows.length === 0) {
          return { cols: outCols, colData: outData, numRows: 0, order: "arbitrary" };
        }
        const K = keyColsOut.length;
        const masks: number[] = [];
        if (step.modifier === "rollup") {
          for (let len = K; len >= 0; len--) {
            let m = 0;
            for (let bit = 0; bit < len; bit++) m |= 1 << bit;
            masks.push(m);
          }
        } else {
          const total = 1 << K;
          for (let m = total - 1; m >= 0; m--) masks.push(m);
        }
        let numRows = 0;
        for (const mask of masks) {
          const groups = new Map<string, { readonly keyVals: unknown[]; readonly rows: number[] }>();
          for (const r of keptRows) {
            const keyVals = new Array<unknown>(K);
            const idParts: string[] = [];
            for (let k = 0; k < K; k++) {
              if ((mask & (1 << k)) !== 0) {
                const raw = keyColVals[k]![r]!;
                keyVals[k] = typeof raw === "number" && Object.is(raw, -0) ? 0 : raw;
                idParts.push(groupKeyIdentity(raw, keyColsOut[k]!.base));
              } else {
                keyVals[k] = null;
                idParts.push("\u0002G");
              }
            }
            const id = idParts.join("\u0000");
            let g = groups.get(id);
            if (!g) {
              g = { keyVals, rows: [] };
              groups.set(id, g);
            }
            g.rows.push(r);
          }
          for (const g of groups.values()) {
            for (let k = 0; k < K; k++) outData[k]!.push(g.keyVals[k]!);
            for (let m = 0; m < step.measures.length; m++) {
              const [, exprNode] = step.measures[m]!;
              outData[K + m]!.push(evalAggNode(exprNode, g.rows, data, colIndex).v);
            }
            numRows++;
          }
        }
        return { cols: outCols, colData: outData, numRows, order: "arbitrary" };
      }
      const groups = new Map<string, { readonly keyVals: unknown[]; readonly rows: number[] }>();
      for (let r = 0; r < data.numRows; r++) {
        const keyVals = keyColVals.map((vals) => vals[r]!);
        if (step.dropNull && keyVals.some((v) => v === null)) continue;
        const id = keyColsOut.map((c, k) => groupKeyIdentity(keyVals[k]!, c.base)).join("\u0000");
        let g = groups.get(id);
        if (!g) {
          // S5: canonicalize -0 key to 0 so the group key matches ClickHouse.
          const canon = keyVals.map((v) => (typeof v === "number" && Object.is(v, -0) ? 0 : v));
          g = { keyVals: canon, rows: [] };
          groups.set(id, g);
        }
        g.rows.push(r);
      }
      // S4: ungrouped aggregation over 0 rows produces 1 row with empty-group reductions;
      // grouped aggregation over 0 rows produces 0 rows.
      if (data.numRows === 0 && step.keys.length === 0) {
        groups.set("", { keyVals: [], rows: [] });
      }
      const outData: unknown[][] = outCols.map(() => []);
      for (const g of groups.values()) {
        for (let k = 0; k < keyColsOut.length; k++) outData[k]!.push(g.keyVals[k]!);
        for (let m = 0; m < step.measures.length; m++) {
          const [, exprNode] = step.measures[m]!;
          outData[keyColsOut.length + m]!.push(evalAggNode(exprNode, g.rows, data, colIndex).v);
        }
      }
      return { cols: outCols, colData: outData, numRows: groups.size, order: "arbitrary" };
    }
    case "resample": {
      const onIdx = colIndex.get(step.on)!;
      const onCol = data.cols[onIdx]!;
      const inBase = onCol.base;
      const outBase = step.bucketCol.base;
      const outPrec = outBase.kind === "datetime64" ? outBase.precision : 0;
      const outPer = 10n ** BigInt(outPrec);
      const outTickNs = 10n ** BigInt(9 - outPrec);
      const inPer = inBase.kind === "datetime64" ? 10n ** BigInt(inBase.precision) : 1n;
      const tz = inBase.kind === "date"
        ? (step.tz ?? "UTC")
        : (step.tz ?? (inBase.kind === "datetime" || inBase.kind === "datetime64" ? inBase.timezone : undefined) ?? "UTC");
      if (tz !== "UTC") localWallParts(0n, tz);

      const DAY_NS = 86_400_000_000_000n;
      const instantNs = (ticks: bigint): bigint => ticks * outTickNs;
      let indexOf: (v: bigint) => bigint;
      let labelOf: (k: bigint) => bigint;
      if (step.every.kind === "calendar") {
        const M = BigInt(step.every.months);
        indexOf = (v: bigint): bigint => {
          const { y, m } = inBase.kind === "date" ? ymdFromDays(Number(v)) : localWallParts(floorDivBig(v, inPer), tz);
          return floorDivBig(BigInt((y - 1970) * 12 + (m - 1)), M);
        };
        labelOf = (k: bigint): bigint => {
          const q = Number((step.label === "left" ? k : k + 1n) * M);
          const ny = 1970 + Math.floor(q / 12);
          const nm = ((q % 12) + 12) % 12 + 1;
          return wallToUtc({ y: ny, m: nm, d: 1, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
        };
      } else {
        const ns = BigInt(step.every.ns);
        if (ns % DAY_NS === 0n) {
          const D = ns / DAY_NS;
          indexOf = (v: bigint): bigint => {
            const dayIdx = inBase.kind === "date"
              ? v
              : (() => {
                  const w = localWallParts(floorDivBig(v, inPer), tz);
                  return daysFromCivil(BigInt(w.y), BigInt(w.m), BigInt(w.d));
                })();
            return floorDivBig(dayIdx, D);
          };
          labelOf = (k: bigint): bigint => {
            const { y, m, d } = ymdFromDays(Number((step.label === "left" ? k : k + 1n) * D));
            return wallToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
          };
        } else {
          const stepTicks = ns / outTickNs;
          const originTicks = wallToUtc({ y: 1970, m: 1, d: 1, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
          const toOutTicks = (v: bigint): bigint => {
            if (inBase.kind === "date") {
              const { y, m, d } = ymdFromDays(Number(v));
              return wallToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
            }
            return v * 10n ** BigInt(outPrec - instantPrecision(inBase));
          };
          indexOf = (v: bigint): bigint => floorDivBig(toOutTicks(v) - originTicks, stepTicks);
          labelOf = (k: bigint): bigint => originTicks + (step.label === "left" ? k : k + 1n) * stepTicks;
        }
      }

      const byIdxs = step.by.map((b) => colIndex.get(b)!);
      const series = new Map<string, { readonly byVals: unknown[]; readonly buckets: Map<bigint, number[]> }>();
      for (let r = 0; r < data.numRows; r++) {
        const onVal = data.colData[onIdx]![r];
        if (onVal === null || onVal === undefined) continue;
        const byVals = byIdxs.map((i) => data.colData[i]![r]!);
        const sid = byIdxs.map((i, k) => groupKeyIdentity(byVals[k]!, data.cols[i]!.base)).join("\u0000");
        let entry = series.get(sid);
        if (!entry) {
          const canonBy = byVals.map((v) => (typeof v === "number" && Object.is(v, -0) ? 0 : v));
          entry = { byVals: canonBy, buckets: new Map() };
          series.set(sid, entry);
        }
        const k = indexOf(onVal as bigint);
        let list = entry.buckets.get(k);
        if (!list) {
          list = [];
          entry.buckets.set(k, list);
        }
        list.push(r);
      }

      const outCols: LocalCol[] = [
        step.bucketCol,
        ...byIdxs.map((i) => data.cols[i]!),
        ...step.measures.map(([, , info]) => toLocalCol(info)),
      ];
      const outData: unknown[][] = outCols.map(() => []);
      const fillPolicy = step.fill.policy;
      const cap = step.fill.stalenessCapNs;
      const zeroOf = (base: ChDtype): unknown => (base.kind === "float" ? 0 : base.kind === "bool" ? false : 0n);

      for (const { byVals, buckets } of series.values()) {
        const ks = [...buckets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (ks.length === 0) continue;
        const evaluated = new Map<bigint, unknown[]>();
        for (const k of ks) {
          const rowsInBucket = buckets.get(k)!;
          evaluated.set(k, step.measures.map(([, mNode]) => evalAggNode(mNode, rowsInBucket, data, colIndex).v));
        }

        const pushRow = (labelTicks: bigint, mVals: readonly unknown[]): void => {
          outData[0]!.push(labelTicks);
          for (let j = 0; j < byVals.length; j++) outData[1 + j]!.push(byVals[j]!);
          for (let m = 0; m < mVals.length; m++) outData[1 + byVals.length + m]!.push(mVals[m]!);
        };

        if (fillPolicy === "none") {
          for (const k of ks) pushRow(labelOf(k), evaluated.get(k)!);
          continue;
        }
        const minK = ks[0]!;
        const maxK = ks[ks.length - 1]!;
        let pi = 0;
        for (let k = minK; k <= maxK; k += 1n) {
          while (pi + 1 < ks.length && ks[pi + 1]! <= k) pi++;
          const labelTicks = labelOf(k);
          const present = evaluated.get(k);
          if (present !== undefined) {
            const vals = fillPolicy === "linear"
              ? present.map((v, j) => (v === null ? null : toFloatValue(v, step.measures[j]![3])))
              : present;
            pushRow(labelTicks, vals);
            continue;
          }
          const prevK = ks[pi]!;
          const prevLabelTicks = labelOf(prevK);
          if (cap !== undefined && instantNs(labelTicks) - instantNs(prevLabelTicks) > cap) {
            pushRow(labelTicks, step.measures.map(() => null));
            continue;
          }
          if (fillPolicy === "zero") {
            pushRow(labelTicks, step.measures.map(([, , , rawBase]) => zeroOf(rawBase)));
          } else if (fillPolicy === "locf") {
            pushRow(labelTicks, evaluated.get(prevK)!);
          } else {
            const nextK = ks[pi + 1]!;
            const prevVals = evaluated.get(prevK)!;
            const nextVals = evaluated.get(nextK)!;
            const frac = Number(k - prevK) / Number(nextK - prevK);
            const interp = step.measures.map(([, , , rawBase], j): unknown => {
              const pRaw = prevVals[j];
              const nRaw = nextVals[j];
              if (pRaw === null || nRaw === null) return null;
              const pv = toFloatValue(pRaw, rawBase);
              const nv = toFloatValue(nRaw, rawBase);
              return pv + (nv - pv) * frac;
            });
            pushRow(labelTicks, interp);
          }
        }
      }
      return { cols: outCols, colData: outData, numRows: outData[0]?.length ?? 0, order: "arbitrary" };
    }
    case "join": {
      const rData = step.right._run();
      const rColIndex = new Map(rData.cols.map((c, i) => [c.info.name, i]));
      const lKeyIdxs = step.pairs.map(([l]) => colIndex.get(l)!);
      const rKeyIdxs = step.pairs.map(([, r]) => rColIndex.get(r)!);
      const lKeyToRKey = new Map<number, number>();
      for (let i = 0; i < lKeyIdxs.length; i++) lKeyToRKey.set(lKeyIdxs[i]!, rKeyIdxs[i]!);
      const fixedPairs = lKeyIdxs.map((li, i) => {
        const lb = data.cols[li]!.base;
        const rb = rData.cols[rKeyIdxs[i]!]!.base;
        return (lb.kind === "string" && lb.fixed !== undefined) || (rb.kind === "string" && rb.fixed !== undefined);
      });

      // Decision 0194 / 0200 / 0214: runtime uniqueness checks on the side(s) named by `expect`, skipping sides statically proved unique.
      if (step.validate && step.how !== "cross") {
        const validatesLeft = step.expect === "1:1" || step.expect === "1:m";
        const validatesRight = step.expect !== "1:m";
        const onKeys = step.pairs.map(([l]) => l);
        const onKeysList = localListedText(onKeys);
        const uniqueLaw: Law = Object.freeze({ kind: "unique" as const, keys: Object.freeze(onKeys.map((k) => ident(k))) });
        const fmtSampleVal = (v: unknown, base: ChDtype): string => {
          if (v === null || v === undefined) return "NULL";
          if (base.kind === "int" || base.kind === "float" || base.kind === "decimal" || base.kind === "bool") {
            return canonicalLocalValue(v, base) ?? "NULL";
          }
          return JSON.stringify(canonicalLocalValue(v, base));
        };
        const checkSideUnique = (side: "left" | "right", d: LocalData, idxs: readonly number[]): void => {
          const seen = new Set<string>();
          for (let r = 0; r < d.numRows; r++) {
            if (!step.nullsEqual) {
              let hasNull = false;
              for (let i = 0; i < idxs.length; i++) {
                if (d.colData[idxs[i]!]![r] === null) { hasNull = true; break; }
              }
              if (hasNull) continue;
            }
            const k = idxs.length === 1
              ? groupKeyIdentity(d.colData[idxs[0]!]![r]!, d.cols[idxs[0]!]!.base)
              : JSON.stringify(idxs.map((i) => groupKeyIdentity(d.colData[i]![r]!, d.cols[i]!.base)));
            if (seen.has(k)) {
              const sample = idxs.length === 1
                ? fmtSampleVal(d.colData[idxs[0]!]![r], d.cols[idxs[0]!]!.base)
                : `(${idxs.map((i) => fmtSampleVal(d.colData[i]![r], d.cols[i]!.base)).join(", ")})`;
              fail(
                "E-LAW",
                `Runtime check failed: the ${side} side of the join on ${onKeysList} has duplicate keys (violates ${lawText(uniqueLaw)}). Sample duplicate key: ${sample}.`,
                { suggestion: JOIN_VALIDATE_SUGGESTION },
              );
            }
            seen.add(k);
          }
        };
        if (validatesLeft && !step.leftUniqueProved) checkSideUnique("left", data, lKeyIdxs);
        if (validatesRight && !step.rightUniqueProved) checkSideUnique("right", rData, rKeyIdxs);
      }

      const compositeKey = (d: LocalData, idxs: readonly number[], row: number): string | null => {
        let out = "";
        for (let i = 0; i < idxs.length; i++) {
          const idx = idxs[i]!;
          const part = joinScalarKey(d.colData[idx]![row]!, d.cols[idx]!.base, step.nullsEqual, fixedPairs[i]!);
          if (part === null) return null;
          out += i === 0 ? part : `\u0000${part}`;
        }
        return out;
      };

      const rIndex = new Map<string, number[]>();
      for (let r = 0; r < rData.numRows; r++) {
        const key = compositeKey(rData, rKeyIdxs, r);
        if (key === null) continue;
        let bucket = rIndex.get(key);
        if (!bucket) {
          bucket = [];
          rIndex.set(key, bucket);
        }
        bucket.push(r);
      }

      const activeWhere = activeOmittedParams?.size
        ? step.where.map((w) => keep(w, activeOmittedParams!)).filter((w): w is Node => w !== null)
        : step.where;

      let whereMatches: ((l: number, r: number) => boolean) | undefined;
      if (activeWhere.length > 0) {
        const rewriteJoinCol = (n: Node): Node => {
          if (n.kind === "col") {
            return { kind: "col", name: `${n.side === "right" ? "\0R:" : "\0L:"}${n.name}` };
          }
          switch (n.kind) {
            case "unary": return { ...n, arg: rewriteJoinCol(n.arg) };
            case "bin": return { ...n, lhs: rewriteJoinCol(n.lhs), rhs: rewriteJoinCol(n.rhs) };
            case "decimalDiv": return { ...n, num: rewriteJoinCol(n.num), den: rewriteJoinCol(n.den) };
            case "in": return { ...n, arg: rewriteJoinCol(n.arg), values: n.values.map(rewriteJoinCol) };
            case "inSubquery": {
              const made: Node = { ...n, arg: rewriteJoinCol(n.arg) };
              const sub = localSubquery(n);
              if (sub) registerLocalSubquery(made, sub);
              const srv = subqueryFrame(n);
              if (srv) registerSubqueryFrame(made, srv);
              return made;
            }
            case "cast": return { ...n, arg: rewriteJoinCol(n.arg) };
            case "as": return { ...n, arg: rewriteJoinCol(n.arg) };
            case "at": return { ...n, base: rewriteJoinCol(n.base), key: rewriteJoinCol(n.key) };
            case "case":
              return {
                ...n,
                branches: n.branches.map(([w, th]) => [rewriteJoinCol(w), rewriteJoinCol(th)] as const),
                otherwise: n.otherwise ? rewriteJoinCol(n.otherwise) : null,
              };
            case "builtin":
            case "geo":
              return { ...n, args: n.args.map(rewriteJoinCol) };
            case "lambda": return { ...n, body: rewriteJoinCol(n.body) };
            default: return n;
          }
        };
        const compiledWhere = activeWhere.map(rewriteJoinCol);
        const pairCols: LocalCol[] = [...data.cols, ...rData.cols];
        const pairMap = new Map<string, number>();
        for (let i = 0; i < data.cols.length; i++) pairMap.set(`\0L:${data.cols[i]!.info.name}`, i);
        for (let j = 0; j < rData.cols.length; j++) pairMap.set(`\0R:${rData.cols[j]!.info.name}`, data.cols.length + j);
        const pairRow = new Array<unknown[]>(pairCols.length);
        for (let k = 0; k < pairCols.length; k++) pairRow[k] = [null];
        const pairData: LocalData = { cols: pairCols, colData: pairRow, numRows: 1, order: "arbitrary" };
        whereMatches = (l: number, r: number): boolean => {
          for (let i = 0; i < data.cols.length; i++) pairRow[i]![0] = data.colData[i]![l]!;
          for (let j = 0; j < rData.cols.length; j++) pairRow[data.cols.length + j]![0] = rData.colData[j]![r]!;
          for (const w of compiledWhere) {
            if (evalRowExpr(w, 0, pairData, pairMap).v !== true) return false;
          }
          return true;
        };
      }

      if (step.how === "cross") {
        const outCols: LocalCol[] = [...step.leftOutCols, ...step.rightKeep.map((k) => k.col)];
        const outData: unknown[][] = outCols.map(() => []);
        const lCount = step.leftOutCols.length;
        for (let l = 0; l < data.numRows; l++) {
          for (let r = 0; r < rData.numRows; r++) {
            if (whereMatches && !whereMatches(l, r)) continue;
            for (let i = 0; i < lCount; i++) outData[i]!.push(data.colData[i]![l]!);
            for (let j = 0; j < step.rightKeep.length; j++) {
              outData[lCount + j]!.push(rData.colData[step.rightKeep[j]!.srcIdx]![r]!);
            }
          }
        }
        return { cols: outCols, colData: outData, numRows: outData[0]?.length ?? 0, order: "arbitrary" };
      }

      if (step.how === "semi" || step.how === "anti") {
        const want = step.how === "semi";
        const kept: number[] = [];
        for (let l = 0; l < data.numRows; l++) {
          const key = compositeKey(data, lKeyIdxs, l);
          const bucket = key !== null ? rIndex.get(key) : undefined;
          const matched = bucket !== undefined && (whereMatches ? bucket.some((r) => whereMatches!(l, r)) : true);
          if (matched === want) kept.push(l);
        }
        return {
          cols: data.cols,
          colData: data.colData.map((col) => kept.map((r) => col[r]!)),
          numRows: kept.length,
          order: "arbitrary",
        };
      }

      const isFull = step.how === "full";
      const outCols: LocalCol[] = [...step.leftOutCols, ...step.rightKeep.map((k) => k.col)];
      const outData: unknown[][] = outCols.map(() => []);
      const lCount = step.leftOutCols.length;
      const matchedRight = isFull ? new Set<number>() : undefined;
      const laterByLeftIdx = new Map<number, LocalLaterClock[]>();
      for (const lc of step.laterClocks) {
        let list = laterByLeftIdx.get(lc.leftIdx);
        if (!list) laterByLeftIdx.set(lc.leftIdx, (list = []));
        list.push(lc);
      }
      const emitLeft = (lRow: number, rRow?: number): void => {
        for (let i = 0; i < lCount; i++) {
          const raw = data.colData[i]![lRow]!;
          const clocks = laterByLeftIdx.get(i);
          if (clocks) {
            let curBase = data.cols[i]!.base;
            let curVal: unknown = raw;
            for (const lc of clocks) {
              const lProm = curVal === null ? null : castFullKeyVal(curVal, curBase, lc.outBase);
              if (rRow === undefined) {
                curVal = lProm;
              } else {
                const rRaw = rData.colData[lc.rightIdx]![rRow]!;
                const rProm = rRaw === null ? null : castFullKeyVal(rRaw, rData.cols[lc.rightIdx]!.base, lc.outBase);
                if (lProm === null || rProm === null) curVal = null;
                else curVal = compareNonNull(lProm, lc.outBase, rProm, lc.outBase, true) >= 0 ? lProm : rProm;
              }
              curBase = lc.outBase;
            }
            outData[i]!.push(curVal);
          } else {
            outData[i]!.push(
              isFull && lKeyToRKey.has(i)
                ? castFullKeyVal(raw, data.cols[i]!.base, step.leftOutCols[i]!.base)
                : raw,
            );
          }
        }
      };

      for (let l = 0; l < data.numRows; l++) {
        const key = compositeKey(data, lKeyIdxs, l);
        const bucket = key !== null ? rIndex.get(key) : undefined;
        const matches = bucket && whereMatches ? bucket.filter((r) => whereMatches!(l, r)) : bucket;
        if (matches && matches.length > 0) {
          for (const r of matches) {
            matchedRight?.add(r);
            emitLeft(l, r);
            for (let j = 0; j < step.rightKeep.length; j++) {
              outData[lCount + j]!.push(rData.colData[step.rightKeep[j]!.srcIdx]![r]!);
            }
          }
        } else if (step.how === "left" || isFull) {
          emitLeft(l);
          for (let j = 0; j < step.rightKeep.length; j++) {
            const rkCol = step.rightKeep[j]!.col;
            outData[lCount + j]!.push(isNonScalarOuterBase(rkCol.base) ? outerDefaultForDtype(rkCol.base) : null);
          }
        }
      }

      if (isFull) {
        for (let r = 0; r < rData.numRows; r++) {
          if (matchedRight!.has(r)) continue;
          for (let i = 0; i < lCount; i++) {
            const rki = lKeyToRKey.get(i);
            const lOutCol = step.leftOutCols[i]!;
            if (rki !== undefined) {
              outData[i]!.push(castFullKeyVal(rData.colData[rki]![r]!, rData.cols[rki]!.base, lOutCol.base));
            } else {
              outData[i]!.push(isNonScalarOuterBase(lOutCol.base) ? outerDefaultForDtype(lOutCol.base) : null);
            }
          }
          for (let j = 0; j < step.rightKeep.length; j++) {
            outData[lCount + j]!.push(rData.colData[step.rightKeep[j]!.srcIdx]![r]!);
          }
        }
      }

      return { cols: outCols, colData: outData, numRows: outData[0]?.length ?? 0, order: "arbitrary" };
    }
    case "asofJoin": {
      const rData = step.right._run();
      const rColIndex = new Map(rData.cols.map((c, i) => [c.info.name, i]));
      const lTimeIdx = colIndex.get(step.leftTime)!;
      const rTimeIdx = rColIndex.get(step.rightTime)!;
      const lTimeBase = data.cols[lTimeIdx]!.base;
      const rTimeBase = rData.cols[rTimeIdx]!.base;
      const localTimeNs = (v: unknown, base: ChDtype): bigint | null =>
        v === null || v === undefined
          ? null
          : base.kind === "date"
            ? (v as bigint) * 86_400_000_000_000n
            : (v as bigint) * 10n ** BigInt(9 - instantPrecision(base));

      const lKeyIdxs = step.pairs.map(([l]) => colIndex.get(l)!);
      const rKeyIdxs = step.pairs.map(([, r]) => rColIndex.get(r)!);
      const fixedPairs = lKeyIdxs.map((li, i) => {
        const lb = data.cols[li]!.base;
        const rb = rData.cols[rKeyIdxs[i]!]!.base;
        return (lb.kind === "string" && lb.fixed !== undefined) || (rb.kind === "string" && rb.fixed !== undefined);
      });
      const compositeKey = (d: LocalData, idxs: readonly number[], row: number): string | null => {
        let out = "";
        for (let i = 0; i < idxs.length; i++) {
          const idx = idxs[i]!;
          const part = joinScalarKey(d.colData[idx]![row]!, d.cols[idx]!.base, false, fixedPairs[i]!);
          if (part === null) return null;
          out += i === 0 ? part : `\u0000${part}`;
        }
        return out;
      };

      const pairRec = step.recordedAt?.kind === "pair" ? step.recordedAt : undefined;
      const cutoffRec = step.recordedAt?.kind === "cutoff" ? step.recordedAt : undefined;
      const lRecIdx = pairRec ? colIndex.get(pairRec.left)! : -1;
      const rRecIdx = pairRec ? rColIndex.get(pairRec.right)! : -1;
      const lRecBase = pairRec ? data.cols[lRecIdx]!.base : undefined;
      const rRecBase = pairRec ? rData.cols[rRecIdx]!.base : undefined;

      interface AsofCand {
        readonly row: number;
        readonly ns: bigint;
        readonly recNs?: bigint;
        readonly ordVals?: readonly TypedVal[];
      }
      const reversed = step.tieBreak !== "unique" && step.tieBreak[0]!.dir === "desc";
      const tbList = step.tieBreak === "unique" ? undefined : step.tieBreak;
      const beats = (cand: AsofCand, best: AsofCand): boolean => {
        if (!tbList) return false;
        for (let i = 0; i < tbList.length; i++) {
          const c = compareSortKey(cand.ordVals![i]!.v, best.ordVals![i]!.v, cand.ordVals![i]!.base, tbList[i]!);
          if (c !== 0) return c > 0;
        }
        for (let c = 0; c < rData.cols.length; c++) {
          const cmp = beatsLocalVal(rData.colData[c]![cand.row]!, rData.colData[c]![best.row]!, rData.cols[c]!.base, reversed);
          if (cmp !== 0) return cmp > 0;
        }
        return false;
      };

      const buckets = new Map<string, AsofCand[]>();
      const winnersByTime = tbList && !pairRec ? new Map<string, AsofCand>() : undefined;
      for (let r = 0; r < rData.numRows; r++) {
        const rNs = localTimeNs(rData.colData[rTimeIdx]![r]!, rTimeBase);
        if (rNs === null) continue;
        const key = compositeKey(rData, rKeyIdxs, r);
        if (key === null) continue;
        if (cutoffRec && evalRowExpr(cutoffRec.pred, r, rData, rColIndex).v !== true) continue;
        let recNs: bigint | undefined;
        if (pairRec) {
          const parsed = localTimeNs(rData.colData[rRecIdx]![r]!, rRecBase!);
          if (parsed === null) continue;
          recNs = parsed;
        }
        const ordVals = tbList ? tbList.map((k) => evalRowExpr(k.expr, r, rData, rColIndex)) : undefined;
        const entry: AsofCand = { row: r, ns: rNs, ...(recNs === undefined ? {} : { recNs }), ...(ordVals === undefined ? {} : { ordVals }) };
        if (winnersByTime) {
          const gid = `${key}\u0000${rNs.toString()}`;
          const prev = winnersByTime.get(gid);
          if (!prev || beats(entry, prev)) winnersByTime.set(gid, entry);
        } else {
          let b = buckets.get(key);
          if (!b) {
            b = [];
            buckets.set(key, b);
          }
          b.push(entry);
        }
      }
      if (winnersByTime) {
        for (const entry of winnersByTime.values()) {
          const key = compositeKey(rData, rKeyIdxs, entry.row)!;
          let b = buckets.get(key);
          if (!b) {
            b = [];
            buckets.set(key, b);
          }
          b.push(entry);
        }
      }

      const outCols: LocalCol[] = [
        ...step.leftOutCols,
        ...step.rightKeep.map((k) => k.col),
        ...(step.statusCol ? [step.statusCol] : []),
      ];
      const outData: unknown[][] = outCols.map(() => []);
      const lCount = step.leftOutCols.length;
      const rCount = step.rightKeep.length;
      const statusSlot = step.statusCol ? lCount + rCount : -1;
      const activeValid = step.validate
        ? activeOmittedParams?.size
          ? keep(step.validate.valid, activeOmittedParams)
          : step.validate.valid
        : undefined;

      for (let l = 0; l < data.numRows; l++) {
        const lNs = localTimeNs(data.colData[lTimeIdx]![l]!, lTimeBase);
        const lRecNs = pairRec ? localTimeNs(data.colData[lRecIdx]![l]!, lRecBase!) : null;
        const key = compositeKey(data, lKeyIdxs, l);
        let best: AsofCand | undefined;
        if (lNs !== null && key !== null && (!pairRec || lRecNs !== null)) {
          const list = buckets.get(key);
          if (list) {
            for (const cand of list) {
              const inDir =
                step.direction === "backward"
                  ? step.allowExact ? cand.ns <= lNs : cand.ns < lNs
                  : step.allowExact ? cand.ns >= lNs : cand.ns > lNs;
              if (!inDir) continue;
              if (pairRec && !(pairRec.allowExact ? cand.recNs! <= lRecNs! : cand.recNs! < lRecNs!)) continue;
              if (!best) {
                best = cand;
              } else if (cand.ns === best.ns) {
                if (pairRec && tbList && beats(cand, best)) best = cand;
              } else if (step.direction === "backward" ? cand.ns > best.ns : cand.ns < best.ns) {
                best = cand;
              }
            }
            if (best && step.tolerance !== null) {
              const diff = step.direction === "backward" ? lNs - best.ns : best.ns - lNs;
              if (diff > step.tolerance) best = undefined;
            }
          }
        }
        if (best) {
          for (let i = 0; i < lCount; i++) outData[i]!.push(data.colData[i]![l]!);
          for (let j = 0; j < rCount; j++) outData[lCount + j]!.push(rData.colData[step.rightKeep[j]!.srcIdx]![best.row]!);
          if (step.validate) {
            outData[statusSlot]!.push(activeValid === null || evalRowExpr(activeValid!, best.row, rData, rColIndex).v === true ? "valid" : "invalid");
          }
        } else if (step.how === "left") {
          for (let i = 0; i < lCount; i++) outData[i]!.push(data.colData[i]![l]!);
          for (let j = 0; j < rCount; j++) {
            const rkCol = step.rightKeep[j]!.col;
            outData[lCount + j]!.push(isNonScalarOuterBase(rkCol.base) ? outerDefaultForDtype(rkCol.base) : null);
          }
          if (step.statusCol) outData[statusSlot]!.push("unmatched");
        }
      }
      return { cols: outCols, colData: outData, numRows: outData[0]?.length ?? 0, order: "arbitrary" };
    }
    case "expect": {
      const suggestion = "Correct or filter the rows that violate the law, or remove the claim if it does not hold on this data.";
      for (const law of step.laws) {
        if (law.kind === "unique") {
          const idxs = law.keys.map((k) => colIndex.get(k)!);
          const seen = new Set<string>();
          for (let r = 0; r < data.numRows; r++) {
            const key = idxs.map((i) => groupKeyIdentity(data.colData[i]![r]!, data.cols[i]!.base)).join("\u0000");
            if (seen.has(key)) fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
            seen.add(key);
          }
        } else if (law.kind === "notNull") {
          const idxs = law.columns.map((c) => colIndex.get(c)!);
          for (const idx of idxs) {
            const col = data.colData[idx]!;
            for (let r = 0; r < data.numRows; r++) {
              if (col[r] === null) fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
            }
          }
        } else if (law.kind === "between" || law.kind === "in") {
          const idx = colIndex.get(law.column)!;
          const col = data.cols[idx]!;
          const dataCol = data.colData[idx]!;
          const base = col.base;
          const toBound = (v: unknown): BoundVal | undefined => {
            switch (base.kind) {
              case "float":
                return typeof v === "number" && !Number.isNaN(v) ? { k: "num", n: v + 0 } : undefined;
              case "int":
                return { k: "big", v: v as bigint };
              case "decimal":
                return { k: "dec", s: new DecimalValueImpl(v as bigint, base.scale).toString() };
              case "date":
                return { k: "date", days: v as bigint };
              case "datetime":
              case "datetime64":
                return { k: "time", ns: (v as bigint) * 10n ** BigInt(9 - instantPrecision(base)) };
              case "string":
              case "enum":
              case "uuid":
              case "ipv4":
              case "ipv6":
                return { k: "str", v: String(v) };
              case "bool":
                return { k: "bool", v: Boolean(v) };
              default:
                return undefined;
            }
          };
          if (law.kind === "between") {
            const minV = law.min !== undefined ? boundValFromLaw(law.min, col.rt) : undefined;
            const maxV = law.max !== undefined ? boundValFromLaw(law.max, col.rt) : undefined;
            for (let r = 0; r < data.numRows; r++) {
              const v = dataCol[r];
              if (v === null) continue;
              const bv = toBound(v);
              if (!bv) fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
              if (minV !== undefined) {
                const cLo = compareBoundVals(bv, minV);
                if (cLo === undefined || !(law.minExclusive ? cLo > 0 : cLo >= 0)) {
                  fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
                }
              }
              if (maxV !== undefined) {
                const cHi = compareBoundVals(bv, maxV);
                if (cHi === undefined || !(law.maxExclusive ? cHi < 0 : cHi <= 0)) {
                  fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
                }
              }
            }
          } else {
            const allowedVals = law.values
              .map((m) => boundValFromLaw(m, col.rt))
              .filter((b): b is BoundVal => b !== undefined);
            for (let r = 0; r < data.numRows; r++) {
              const v = dataCol[r];
              if (v === null) continue;
              const bv = toBound(v);
              if (!bv || !allowedVals.some((a) => compareBoundVals(bv, a) === 0)) {
                fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
              }
            }
          }
        } else if (law.kind === "matches") {
          const idx = colIndex.get(law.column)!;
          const dataCol = data.colData[idx]!;
          let re: RegExp;
          try {
            re = new RegExp(law.pattern, "su");
          } catch (err) {
            return fail("E-TYPE", `Invalid regular expression in law.matches: ${JSON.stringify(law.pattern)}.`, { cause: err });
          }
          for (let r = 0; r < data.numRows; r++) {
            const v = dataCol[r];
            if (v === null) continue;
            if (!re.test(String(v))) fail("E-LAW", `Runtime check failed: data violates ${lawText(law)}.`, { suggestion });
          }
        }
      }
      return data;
    }
  }
}

// ---- LocalFrame & LocalGrouped classes (L1, L2, L10) -----------------------

const LOCAL_LISTED = new WeakSet<object>();
const localListed = <T extends object>(pairs: T): T => (LOCAL_LISTED.add(pairs), pairs);

function localRestrictAgg(expr: Ex, pred: Ex): Ex {
  if (!(expr instanceof Ex) || expr.grain !== "agg") {
    fail("E-COMBO", "pivot() agg must be an aggregate reduction.");
  }
  const predNode = closed(assertRow(pred, "pivot() predicate").node, "pivot() predicate");
  const walk = (node: Node): Node => {
    switch (node.kind) {
      case "agg": {
        if (RANKED.test(node.kernel)) {
          fail("E-COMBO", `${node.kernel}() is a ranking function and cannot be used inside pivot().`);
        }
        const where: Node = node.where
          ? Object.freeze({ kind: "bin" as const, op: "AND" as const, lhs: node.where, rhs: predNode })
          : predNode;
        return Object.freeze({ ...node, where });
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
      case "as":
        return Object.freeze({ ...node, arg: walk(node.arg) });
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

const localRtSpec = (rt: RType, asNullable: boolean): TypeSpecImpl =>
  Object.freeze({ text: asNullable ? `Nullable(${rt.text})` : rt.text, rt: nullable(rt, asNullable) });

function localHasWindowNode(node: Node): boolean {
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

const localIsGroupByOptions = (v: unknown): boolean => {
  if (v === null || typeof v !== "object" || Array.isArray(v) || isEx(v) || v instanceof Placeholder) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return false;
  const vals = Object.values(v);
  return vals.length === 0 || vals.every((x) => !isEx(x) && typeof x !== "function");
};

interface LocalGroupOrigin {
  readonly preAgg: LocalFrameImpl;
  readonly detail?: LocalFrameImpl;
  readonly keyNames: readonly string[];
  readonly keyNodes: readonly Node[];
  readonly measures: readonly (readonly [string, Ex])[];
  readonly dropNullKeys: boolean;
  readonly sortKeys?: readonly SortKey[];
}

function plainEntries(record: unknown, what: string): [string, unknown][] {
  if (record !== null && typeof record === "object" && LOCAL_LISTED.has(record)) {
    return record as [string, unknown][];
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return fail("E-TYPE", `${what} takes a record.`);
  }
  const proto: unknown = Object.getPrototypeOf(record);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) {
    fail("E-NAME", `${what} takes a plain record, not one with a custom prototype.`);
  }
  return Object.entries(record);
}

class LocalGroupedImpl {
  readonly #frame: LocalFrameImpl;
  readonly #keys: readonly (readonly [string, Node, LocalCol])[];
  readonly #dropNull: boolean;
  readonly #mode: "none" | "totals" | "rollup" | "cube";

  constructor(
    frame: LocalFrameImpl,
    keys: readonly (readonly [string, Node, LocalCol])[],
    dropNull: boolean,
    mode: "none" | "totals" | "rollup" | "cube" = "none",
  ) {
    this.#frame = frame;
    this.#keys = keys;
    this.#dropNull = dropNull;
    this.#mode = mode;
    Object.freeze(this);
  }

  agg(build: unknown, options?: unknown): LocalFrame {
    const opts = options === undefined ? {} : given(options, "agg", "totals");
    if (opts["totals"] !== undefined && typeof opts["totals"] !== "boolean") {
      fail("E-TYPE", "agg({ totals }) takes true or false.");
    }
    const mode = this.#mode;
    if (opts["totals"] === true && (mode === "rollup" || mode === "cube")) {
      fail("E-TYPE", `Cannot combine ${mode === "rollup" ? "withRollup" : "withCube"}() with { totals: true }; ${mode === "rollup" ? "withRollup" : "withCube"}() already emits the grand-total row.`);
    }
    const withTot = opts["totals"] === undefined ? mode === "totals" : opts["totals"] === true;
    const modifier = mode === "rollup" || mode === "cube" ? mode : undefined;
    const out = this.#frame._applyAgg(this.#keys, build, this.#dropNull, modifier);
    return withTot ? (out as unknown as LocalFrameImpl).withTotals() : out;
  }

  count(as?: unknown): LocalFrame {
    const colName = as === undefined ? "count" : localColName(as, "count");
    const modifier = this.#mode === "rollup" || this.#mode === "cube" ? this.#mode : undefined;
    const out = this.#frame._applyAgg(this.#keys, () => localListed([[colName, count()]]), this.#dropNull, modifier);
    return this.#mode === "totals" ? (out as unknown as LocalFrameImpl).withTotals() : out;
  }

  withTotals(): LocalGroupedImpl {
    if (this.#keys.length === 0) fail("E-TYPE", "withTotals() requires at least one group key.");
    if (this.#mode === "rollup" || this.#mode === "cube") {
      fail("E-TYPE", `Cannot combine withTotals() with ${this.#mode === "rollup" ? "withRollup" : "withCube"}(); ${this.#mode === "rollup" ? "withRollup" : "withCube"}() already emits the grand-total row.`);
    }
    return new LocalGroupedImpl(this.#frame, this.#keys, this.#dropNull, "totals");
  }

  withRollup(): LocalGroupedImpl {
    if (this.#keys.length === 0) fail("E-TYPE", "withRollup() requires at least one group key.");
    if (this.#mode === "totals") fail("E-TYPE", "Cannot combine withRollup() with withTotals(); withRollup() already emits the grand-total row.");
    if (this.#mode === "cube") fail("E-TYPE", "Cannot combine withRollup() with withCube().");
    return new LocalGroupedImpl(this.#frame, this.#keys, this.#dropNull, "rollup");
  }

  withCube(): LocalGroupedImpl {
    if (this.#keys.length === 0) fail("E-TYPE", "withCube() requires at least one group key.");
    if (this.#mode === "totals") fail("E-TYPE", "Cannot combine withCube() with withTotals(); withCube() already emits the grand-total row.");
    if (this.#mode === "rollup") fail("E-TYPE", "Cannot combine withCube() with withRollup().");
    return new LocalGroupedImpl(this.#frame, this.#keys, this.#dropNull, "cube");
  }
}

class LocalResampledImpl {
  readonly #frame: LocalFrameImpl;
  readonly #on: string;
  readonly #every: Duration;
  readonly #tz: string | undefined;
  readonly #label: "left" | "right";
  readonly #fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCap?: FixedDuration; readonly stalenessCapNs?: bigint };
  readonly #by: readonly string[];
  readonly #bucketCol: LocalCol;

  constructor(
    frame: LocalFrameImpl,
    on: string,
    every: Duration,
    tz: string | undefined,
    label: "left" | "right",
    fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCap?: FixedDuration; readonly stalenessCapNs?: bigint },
    by: readonly string[],
    bucketCol: LocalCol,
  ) {
    this.#frame = frame;
    this.#on = on;
    this.#every = every;
    this.#tz = tz;
    this.#label = label;
    this.#fill = fill;
    this.#by = by;
    this.#bucketCol = bucketCol;
    Object.freeze(this);
  }

  agg(build: unknown): LocalFrame {
    return this.#frame._applyResample(this.#on, this.#every, this.#tz, this.#label, this.#fill, this.#by, this.#bucketCol, build);
  }
}

function isOrderableBase(base: ChDtype): boolean {
  return (
    base.kind === "int" ||
    base.kind === "float" ||
    base.kind === "decimal" ||
    base.kind === "string" ||
    base.kind === "date" ||
    base.kind === "datetime" ||
    base.kind === "datetime64" ||
    base.kind === "bool" ||
    base.kind === "enum" ||
    base.kind === "uuid" ||
    base.kind === "ipv4" ||
    base.kind === "ipv6"
  );
}

function isNumericBase(base: ChDtype): boolean {
  return base.kind === "int" || base.kind === "float" || base.kind === "decimal";
}

function formatNestedCanonical(v: unknown, base?: ChDtype): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "bigint") return canonicalLocalValue(v, base) ?? "null";
  if (typeof v === "number") return Object.is(v, -0) ? "0" : String(v);
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "object") {
    if (isDecimalObj(v)) return v.toString();
    if (isDateObj(v) || isInstantObj(v)) return JSON.stringify(v.toISOString());
    if (v instanceof Map) {
      const kb = base?.kind === "map" ? unwrapDtype(base.key) : undefined;
      const vb = base?.kind === "map" ? unwrapDtype(base.value) : undefined;
      const parts: string[] = [];
      for (const [mk, mv] of v) parts.push(`${formatNestedCanonical(mk, kb)}:${formatNestedCanonical(mv, vb)}`);
      return `{${parts.join(",")}}`;
    }
    if (Array.isArray(v)) {
      const isTuple = base?.kind === "tuple";
      const itemBase = base?.kind === "array" ? unwrapDtype(base.item) : undefined;
      const parts = v.map((el, i) =>
        formatNestedCanonical(el, isTuple ? (base.elements[i] ? unwrapDtype(base.elements[i]!.dtype) : undefined) : itemBase),
      );
      return isTuple ? `(${parts.join(",")})` : `[${parts.join(",")}]`;
    }
    const parts = Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${formatNestedCanonical((v as Record<string, unknown>)[k])}`);
    return `{${parts.join(",")}}`;
  }
  return String(v);
}

function canonicalLocalValue(v: unknown, base?: ChDtype): CanonicalText | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return (v ? "true" : "false") as CanonicalText;
  if (typeof v === "bigint") {
    if (base?.kind === "date") return new DateValueImpl(Number(v)).toISOString() as CanonicalText;
    if (base?.kind === "datetime") return new InstantValueImpl(v, 0, base.timezone).toISOString() as CanonicalText;
    if (base?.kind === "datetime64") return new InstantValueImpl(v, base.precision as DateTimePrecision, base.timezone).toISOString() as CanonicalText;
    if (base?.kind === "decimal") return new DecimalValueImpl(v, base.scale).toString() as CanonicalText;
    return v.toString() as CanonicalText;
  }
  if (typeof v === "number") return (Object.is(v, -0) ? "0" : String(v)) as CanonicalText;
  if (typeof v === "string") return v as CanonicalText;
  if (typeof v === "object") {
    if (isDecimalObj(v)) return v.toString() as CanonicalText;
    if (isDateObj(v) || isInstantObj(v)) return v.toISOString() as CanonicalText;
    return formatNestedCanonical(v, base) as CanonicalText;
  }
  return String(v) as CanonicalText;
}

function asLocalFrame(value: unknown): LocalFrameImpl | undefined {
  const unwrapped = unwrapLocalFrame(value);
  return unwrapped instanceof LocalFrameImpl ? unwrapped : undefined;
}

class LocalFrameImpl {
  readonly #source: Table;
  readonly #cols: readonly LocalCol[];
  readonly #ns: Namespace;
  readonly #steps: readonly LocalStep[];
  readonly #plan: PlanNode;
  readonly #facts: Facts;
  readonly #proof: Proof;
  readonly #bindings: ReadonlyMap<string, unknown>;
  readonly #atMostOneRow: boolean;
  readonly #nowNs: bigint | undefined;
  readonly #groupOrigin: LocalGroupOrigin | undefined;
  /** Frozen, null-prototype column namespace (L2, decision 0183). */
  readonly c: Namespace;
  /** Schema columns matching `Frame.cols` so pack validators (`src/packs/_cols.ts`) work on `LocalFrame`. */
  readonly cols: readonly Col[];

  constructor(
    source: Table,
    cols: readonly LocalCol[],
    steps: readonly LocalStep[],
    plan: PlanNode,
    facts: Facts,
    proof: Proof,
    bindings: ReadonlyMap<string, unknown> = EMPTY_BINDINGS,
    atMostOneRow = false,
    nowNs?: bigint,
    reuseNs?: Namespace,
    groupOrigin?: LocalGroupOrigin,
  ) {
    this.#source = source;
    this.#cols = Object.freeze(cols);
    this.#ns = reuseNs ?? makeNamespace(this.#cols);
    this.c = this.#ns;
    this.#steps = Object.freeze(steps);
    this.#plan = plan;
    this.#facts = facts;
    this.#proof = proof;
    this.#bindings = bindings;
    this.#atMostOneRow = atMostOneRow;
    this.#nowNs = nowNs;
    this.#groupOrigin = groupOrigin;
    this.cols = Object.freeze(this.#cols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
    LOCAL_NODE_STATE.set(plan, { localCols: this.#cols, cols: this.cols, facts, proof });
    registerLocalFrameData(this, { cols: this.cols, atMostOneRow, run: () => this._run(), collect: () => this.collect() });
    Object.freeze(this);
  }

  /** @internal */
  get _cols(): readonly LocalCol[] {
    return this.#cols;
  }

  /** @internal */
  get _plan(): PlanNode {
    return this.#plan;
  }

  /** @internal */
  get _facts(): Facts {
    return this.#facts;
  }

  /** @internal */
  get _proof(): Proof {
    return this.#proof;
  }

  /** @internal */
  get _bindings(): ReadonlyMap<string, unknown> {
    return this.#bindings;
  }

  /** @internal */
  _run(execNowOverride?: bigint): LocalData {
    const prevSub = activeSubCache;
    const prevInSub = activeInSubCache;
    const prevNow = activeNowNs;
    const prevDefaultNow = activeDefaultNowNs;
    const prevExecNow = activeExecNowNs;
    const prevParams = activeParams;
    const prevParamLists = activeParamLists;
    const prevOmitted = activeOmittedParams;
    if (activeParams === undefined) {
      const resolved = resolveLocalParams(this, true);
      activeParams = resolved.params;
      activeParamLists = resolved.paramLists;
      activeOmittedParams = resolved.omitted;
    }
    if (execNowOverride !== undefined) activeExecNowNs = execNowOverride;
    if (activeDefaultNowNs === undefined && this.#nowNs !== undefined) activeDefaultNowNs = this.#nowNs;
    activeSubCache = new Map();
    activeInSubCache = new Map();
    activeNowNs = activeExecNowNs ?? this.#nowNs ?? activeDefaultNowNs ?? prevNow;
    try {
      let data = readTableData(this.#source);
      for (const step of this.#steps) {
        if (step.kind === "filter" && step.nowNs !== undefined && activeExecNowNs === undefined) {
          const savedNow = activeNowNs;
          activeNowNs = step.nowNs;
          try {
            data = runStep(data, step);
          } finally {
            activeNowNs = savedNow;
          }
        } else {
          data = runStep(data, step);
        }
      }
      return data;
    } finally {
      activeSubCache = prevSub;
      activeInSubCache = prevInSub;
      activeNowNs = prevNow;
      activeDefaultNowNs = prevDefaultNow;
      activeExecNowNs = prevExecNow;
      activeParams = prevParams;
      activeParamLists = prevParamLists;
      activeOmittedParams = prevOmitted;
    }
  }

  #ordered(node: Node): Node {
    const { eventTime, tieBreakSeq, entityKeys } = this.#facts.roles;
    const eventNode = eventTime === undefined ? undefined : this.#ns[eventTime]?.node;
    const order = eventNode === undefined
      ? []
      : Object.freeze(
          [eventTime!, ...(tieBreakSeq === undefined ? [] : [tieBreakSeq])]
            .map((name): SortKey => Object.freeze({ expr: this.#ns[name]!.node, dir: "asc", nulls: "last" })),
        );
    const by = entityKeys === undefined ? [] : Object.freeze(entityKeys.map((name) => this.#ns[name]!.node));
    return withOrder(node, order, by, eventNode, true, roleDropNote(this.#facts, ["eventTime"]));
  }

  #orderedAgg(node: Node): Node {
    const { eventTime, tieBreakSeq } = this.#facts.roles;
    const eventNode = eventTime === undefined ? undefined : this.#ns[eventTime]?.node;
    const order = eventNode === undefined
      ? []
      : Object.freeze(
          [eventTime!, ...(tieBreakSeq === undefined ? [] : [tieBreakSeq])]
            .map((name): SortKey => Object.freeze({ expr: this.#ns[name]!.node, dir: "asc", nulls: "last" })),
        );
    return withOrder(node, order, [], eventNode, true, roleDropNote(this.#facts, ["eventTime"]));
  }

  #advance(
    planNode: PlanNode,
    nextCols: readonly LocalCol[],
    nextSteps: readonly LocalStep[],
    others: readonly LocalFrameImpl[] = [],
    opts?: {
      readonly facts?: Facts;
      readonly proofs?: readonly Proof[];
      readonly inputFacts?: readonly Facts[];
      readonly groupOrigin?: LocalGroupOrigin;
      readonly forceAtMostOneRow?: boolean;
      readonly reuseNs?: Namespace;
    },
  ): LocalFrameImpl {
    const frozenNode = Object.freeze(planNode);
    const subFrames = collectSubqueryLocalFrames(frozenNode);
    let bindings = this.#bindings;
    const contextOthers = subFrames.length ? [...others, ...subFrames] : others;
    for (const other of contextOthers) {
      if (other.#bindings.size === 0) continue;
      const merged = new Map(bindings);
      for (const [name, value] of other.#bindings) {
        if (merged.has(name) && !Object.is(merged.get(name), value)) {
          fail("E-PARAM", `Parameter ${JSON.stringify(name)} is bound to conflicting values on the two inputs.`);
        }
        merged.set(name, value);
      }
      bindings = merged;
    }
    const colSpecs: readonly Col[] = nextCols === this.#cols
      ? this.cols
      : Object.freeze(nextCols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
    const inputFacts = opts?.inputFacts ?? (others.length ? [this.#facts, ...others.map((o) => o.#facts)] : [this.#facts]);
    const baseProofs = opts?.proofs ?? [this.#proof, ...others.map((o) => o.#proof)];
    const allProofs = subFrames.length ? [...baseProofs, ...subFrames.map((s) => s.#proof)] : baseProofs;
    const once =
      frozenNode.kind === "join" &&
      ((frozenNode.validate && frozenNode.expect !== "1:m") ||
        (baseProofs[1] !== undefined && inputFacts[1] !== undefined && meets(frozenNode, baseProofs[1], inputFacts[1]) !== undefined));
    const taken = (name: string): boolean => name in this.#ns;
    const nextFacts = opts?.facts ?? step(frozenNode, inputFacts, taken, once, this.cols);
    const causalCheck =
      frozenNode.kind === "expect" && frozenNode.laws.some((r) => r.law.kind === "causal")
        ? (law: Extract<Law, { kind: "causal" }>) => {
            const norm = normalizeLocalPlan(frozenNode.source);
            return checkCausalPlan(norm.root, norm.scanInfo, {
              granularity: law.granularity,
              ...(law.allowLookahead ? { allowLookahead: law.allowLookahead } : {}),
              ...(law.recordedAsOf !== undefined ? { recordedAsOf: law.recordedAsOf } : {}),
              ...(law.vintagePolicy !== undefined ? { vintagePolicy: law.vintagePolicy } : {}),
            }).certificate;
          }
        : undefined;
    const nextProof = prove(frozenNode, allProofs, inputFacts, colSpecs, nextFacts.verb, causalCheck, taken, this.cols);
    if (nextProof.refused) throw nextProof.refused;
    const oneRow = opts?.forceAtMostOneRow ?? atMostOneRow(nextProof, nextFacts);
    const nextNs = opts?.reuseNs ?? (nextCols === this.#cols ? this.#ns : makeNamespace(nextCols, undefined, this.#ns));
    return new LocalFrameImpl(
      this.#source,
      nextCols,
      nextSteps,
      frozenNode,
      nextFacts,
      nextProof,
      bindings,
      oneRow,
      this.#nowNs,
      nextNs,
      opts?.groupOrigin,
    );
  }

  #has(name: unknown): LocalCol {
    const found = typeof name === "string" ? this.#cols.find((c) => c.info.name === name) : undefined;
    if (!found) {
      const near = typeof name === "string" ? nearest(name, this.#cols.map((c) => c.info.name)) : undefined;
      return fail("E-NAME", `There is no column ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    return found;
  }

  /** For names that are not identifiers: `local.col("http.route")` (decision 0183). */
  col(name: unknown): Ex {
    const col = this.#has(name);
    return this.c[col.info.name]!;
  }

  #inferRowCol(name: string, val: unknown, allowStringName = false, what = `The column ${name}`): readonly [Node, LocalCol] {
    let ex: Ex;
    if (allowStringName && typeof val === "string") {
      const src = this.#has(val);
      ex = this.#ns[src.info.name]!;
    } else {
      ex = assertRow(resolveDeferred(val, this.#ns), what);
    }
    const node = this.#ordered(closed(ex.node, what));
    validateNode(node, false, true);
    checkTemporalCasts(node, this.#cols);
    if (node.kind === "window" && node.scope.kind === "roll") {
      const wBase = inferNodeBase(node.body, this.#cols);
      if (wBase.kind === "array" || wBase.kind === "map" || (wBase.kind === "opaque" && !wBase.text.startsWith("JSON"))) {
        notYet(`Compiling roll() on ${wBase.kind}`, "ClickHouse cannot make an Array, Map, or non-nullable opaque type NULL below minPeriods or on a NULL time key; use over() or cum() instead.");
      }
    }
    if (node.kind === "col") {
      const src = this.#cols.find((c) => c.info.name === node.name);
      if (src) {
        return Object.freeze([node, renameLocalCol(src, name)] as const);
      }
    }
    const rt = ex.rt.kind !== "any" && ex.rt.text ? ex.rt : inferNodeRt(node, this.#cols);
    const base = rtToBase(rt);
    const text = rt.text || dtypeToText(base);
    const info: ResultColumn =
      rt.nullable && base.kind !== "array" && base.kind !== "map" && !(base.kind === "opaque" && !base.text.startsWith("JSON"))
        ? makeNullableCol(name, base, text)
        : Object.freeze({ name, typeText: text, dtype: base });
    return Object.freeze([node, hasCustomLocalRt(rt) ? toLocalColWithRt(info, rt) : toLocalCol(info)] as const);
  }

  #criteria(
    made: unknown,
    into: Node[],
    allowWindow = true,
    scope: FormulaScope = this.#ns,
    rightCols?: readonly LocalCol[],
  ): void {
    for (const one of Array.isArray(made) ? made : [made]) {
      const ex = assertRow(resolveDeferred(one, scope), "A predicate");
      const rawNode = closed(ex.node, "A predicate");
      const node = scope === JOINED ? rawNode : this.#ordered(rawNode);
      validateNode(node, false, allowWindow, undefined, true);
      if (scope === JOINED) {
        walkExpr(node, (n) => {
          if (n.kind === "col" && !n.side) {
            fail("E-NAME", `Column ${JSON.stringify(n.name)} in a join where predicate does not specify left or right side (spec §5.1).`, {
              suggestion: "Write where: (l, r) => ... and reference columns through l or r.",
            });
          }
        });
      }
      checkTemporalCasts(node, this.#cols, undefined, rightCols);
      if (ex.rt.kind !== "bool" && ex.rt.kind !== "any") {
        fail("E-TYPE", `A predicate is a boolean, not ${ex.rt.text || ex.rt.kind}.`);
      }
      into.push(node);
    }
  }

  filter(...predicates: readonly unknown[]): LocalFrame {
    const nodes: Node[] = [];
    const scope: FormulaScope = this.#ns;
    for (const pred of predicates) {
      if (typeof pred === "function") {
        runLocalCallback(pred, "filter", [this.#ns], (res) => this.#criteria(res, nodes));
      } else if (pred !== null && typeof pred === "object" && !Array.isArray(pred) && !isEx(pred) && !(pred instanceof Placeholder)) {
        for (const [name, value] of plainEntries(pred, "filter")) {
          if (value === undefined) continue;
          const colName = this.#has(name).info.name;
          if (value === null) {
            const prop = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(colName) ? `.${colName}` : `[${JSON.stringify(colName)}]`;
            fail("E-TYPE", `NULL is tested with isNull(), never compared (filter({ ${JSON.stringify(name)}: null }) violates S3).`, {
              suggestion: `Use a callback predicate: .filter((r) => r${prop}.isNull()).`,
            });
          }
          const col = this.#ns[colName]!;
          const isInList =
            Array.isArray(value) &&
            (col.rt.kind !== "array" ||
              (value.length > 0 && value.every((v) => Array.isArray(v) || (v instanceof Ex && v.node.kind === "lit" && v.rt.kind === "array"))));
          const expr = isInList ? col.isIn(value) : col.eq(resolveDeferred(value, scope));
          const node = this.#ordered(closed(expr.node, "A predicate"));
          validateNode(node, false, true, undefined, true);
          checkTemporalCasts(node, this.#cols);
          nodes.push(node);
        }
      } else {
        this.#criteria(pred, nodes);
      }
    }
    if (nodes.length === 0) return this as unknown as LocalFrame;
    const frozenPreds = Object.freeze(nodes);
    return this.#advance(
      { kind: "filter", source: this.#plan, predicates: frozenPreds },
      this.#cols,
      [...this.#steps, { kind: "filter", predicates: frozenPreds }],
    ) as unknown as LocalFrame;
  }

  qualify(...predicates: readonly unknown[]): LocalFrame {
    return this.filter(...predicates);
  }

  select(...names: readonly unknown[]): LocalFrame {
    if (names.length === 0) fail("E-TYPE", "select() needs at least one column name.");
    const first = names[0];
    if (typeof first === "function") {
      atMost("select with a function", 1, names.length);
      return runLocalCallback(first, "select", [this.#ns], (made) => {
        if (isEx(made) || (Array.isArray(made) && !LOCAL_LISTED.has(made))) {
          fail("E-TYPE", "select() takes a record or a function returning a record of expressions.");
        }
        const rawEntries = plainEntries(made, "select");
        if (rawEntries.length === 0) fail("E-TYPE", "select() needs at least one column.");
        return this.#selectEntries(rawEntries, false);
      });
    }

    let hasRecord = false;
    for (const item of names) {
      if (typeof item !== "string") {
        hasRecord = true;
        break;
      }
    }
    if (!hasRecord) {
      const seen = new Set<string>();
      const nextCols: LocalCol[] = [];
      const nextNames: string[] = [];
      const planExprs: Named[] = [];
      for (const raw of names) {
        const col = this.#has(raw);
        if (seen.has(col.info.name)) fail("E-DUPCOL", `select() names ${JSON.stringify(col.info.name)} twice.`);
        seen.add(col.info.name);
        nextCols.push(col);
        nextNames.push(col.info.name);
        planExprs.push(Object.freeze([col.info.name, Object.freeze({ kind: "col" as const, name: col.info.name })] as const));
      }
      return this.#advance(
        { kind: "project", source: this.#plan, mode: "select", exprs: Object.freeze(planExprs) },
        nextCols,
        [...this.#steps, { kind: "select", names: Object.freeze(nextNames) }],
      ) as unknown as LocalFrame;
    }

    const rawEntries: [string, unknown][] = [];
    for (const item of names) {
      if (typeof item === "string") {
        const col = this.#has(item);
        rawEntries.push([col.info.name, col.info.name]);
      } else if (isColSelector(item)) {
        const matched = resolveColSelector(item, this.#cols.map((c) => ({ name: c.info.name, rt: c.rt })), this.roles().roles, "select()");
        for (const n of matched) rawEntries.push([n, n]);
      } else if (item !== null && typeof item === "object" && !Array.isArray(item) && !isEx(item) && !(item instanceof Placeholder)) {
        for (const [k, v] of plainEntries(item, "select")) {
          if (typeof v === "function") {
            const val = runLocalCallback(v, "select", [this.#ns], (made) => {
              if (made === undefined) fail("E-TYPE", `The column ${k} must be a row expression.`);
              return made;
            });
            rawEntries.push([k, val]);
          } else {
            rawEntries.push([k, v]);
          }
        }
      } else {
        fail("E-TYPE", 'select() expects column names, cols.* selectors, or { alias: "col" | expr | ((r) => expr) } records.');
      }
    }
    if (rawEntries.length === 0) fail("E-TYPE", "select() needs at least one column.");
    return this.#selectEntries(rawEntries, true);
  }

  #selectEntries(rawEntries: readonly [string, unknown][], allowStrings: boolean): LocalFrame {
    const seen = new Set<string>();
    const projEntries: (readonly [string, Node, ResultColumn])[] = [];
    const planExprs: Named[] = [];
    const nextCols: LocalCol[] = [];
    for (const [rawName, val] of rawEntries) {
      const name = localColName(rawName, "select");
      if (seen.has(name)) fail("E-DUPCOL", `select() names ${JSON.stringify(name)} twice.`);
      seen.add(name);
      const [node, localCol] = this.#inferRowCol(name, val, allowStrings);
      projEntries.push(Object.freeze([name, node, localCol.info] as const));
      planExprs.push(Object.freeze([name, node] as const));
      nextCols.push(localCol);
    }
    return this.#advance(
      { kind: "project", source: this.#plan, mode: "select", exprs: Object.freeze(planExprs) },
      nextCols,
      [...this.#steps, { kind: "project", entries: Object.freeze(projEntries) }],
    ) as unknown as LocalFrame;
  }

  selectMatching(pattern: unknown): LocalFrame {
    const matcher =
      pattern instanceof RegExp
        ? (() => {
            const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
            return (name: string) => re.test(name);
          })()
        : typeof pattern === "function"
          ? (name: string) => Boolean((pattern as (n: string) => unknown)(name))
          : fail("E-TYPE", "selectMatching() expects a RegExp or predicate function (name) => boolean.");
    const matched = this.#cols.filter((c) => matcher(c.info.name)).map((c) => c.info.name);
    if (matched.length === 0) {
      fail("E-TYPE", "selectMatching() matched no columns.", {
        suggestion: "Adjust the regex or predicate so at least one column is selected.",
      });
    }
    return this.select(...matched);
  }

  drop(...names: readonly unknown[]): LocalFrame {
    if (names.length === 0) return this as unknown as LocalFrame;
    const dropped = new Set<string>();
    for (const raw of names) {
      if (isColSelector(raw)) {
        for (const n of resolveColSelector(raw, this.#cols.map((c) => ({ name: c.info.name, rt: c.rt })), this.roles().roles, "drop()", true)) {
          dropped.add(n);
        }
        continue;
      }
      if (typeof raw !== "string") fail("E-TYPE", `drop() takes column names or cols.* selectors, not ${typeof raw}.`);
      const col = this.#has(raw);
      if (dropped.has(col.info.name)) fail("E-DUPCOL", `drop() names ${JSON.stringify(col.info.name)} twice.`);
      dropped.add(col.info.name);
    }
    const nextCols = this.#cols.filter((c) => !dropped.has(c.info.name));
    if (nextCols.length === 0) fail("E-TYPE", "drop() cannot remove every column.");
    return this.#advance(
      { kind: "drop", source: this.#plan, names: Object.freeze([...dropped]) },
      nextCols,
      [...this.#steps, { kind: "select", names: Object.freeze(nextCols.map((c) => c.info.name)) }],
    ) as unknown as LocalFrame;
  }

  dropMatching(pattern: unknown): LocalFrame {
    const matcher =
      pattern instanceof RegExp
        ? (() => {
            const re = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
            return (name: string) => re.test(name);
          })()
        : typeof pattern === "function"
          ? (name: string) => Boolean((pattern as (n: string) => unknown)(name))
          : fail("E-TYPE", "dropMatching() expects a RegExp or predicate function (name) => boolean.");
    const matched = this.#cols.filter((c) => matcher(c.info.name)).map((c) => c.info.name);
    return matched.length ? this.drop(...matched) : (this as unknown as LocalFrame);
  }

  rename(names: unknown): LocalFrame {
    const entries = plainEntries(names, "rename");
    const mapping = new Map<string, string>();
    for (const [oldName, newVal] of entries) {
      if (newVal === undefined) continue;
      this.#has(oldName);
      const nextName = localColName(newVal, "rename");
      mapping.set(oldName, nextName);
    }
    if (mapping.size === 0) return this as unknown as LocalFrame;
    const seen = new Set<string>();
    const nextCols: LocalCol[] = [];
    for (const col of this.#cols) {
      const target = mapping.get(col.info.name) ?? col.info.name;
      if (seen.has(target)) fail("E-DUPCOL", `rename() produces duplicate column ${JSON.stringify(target)}.`);
      seen.add(target);
      nextCols.push(renameLocalCol(col, target));
    }
    const pairs = Object.freeze([...mapping.entries()].map(([a, b]) => Object.freeze([a, b] as const)));
    return this.#advance(
      { kind: "rename", source: this.#plan, pairs },
      nextCols,
      [...this.#steps, { kind: "rename", mapping }],
    ) as unknown as LocalFrame;
  }

  renameWith(fnOrPattern: unknown, replacement?: unknown): LocalFrame {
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
      const pred =
        opts.match === undefined
          ? undefined
          : opts.match instanceof RegExp
            ? (() => {
                const re = new RegExp(opts.match.source, opts.match.flags.replace(/[gy]/g, ""));
                return (name: string) => re.test(name);
              })()
            : typeof opts.match === "function"
              ? (name: string) => Boolean((opts.match as (n: string) => unknown)(name))
              : fail("E-TYPE", "renameWith() match expects a RegExp or predicate function (name) => boolean.");
      transform = (name) => (!pred || pred(name) ? `${prefix}${name}${suffix}` : name);
    } else {
      fail("E-TYPE", "renameWith() expects a callback (name) => string, (pattern, replacement), or { prefix?, suffix?, match? }.");
    }
    const rec = Object.create(null) as Record<string, string>;
    let changed = false;
    for (const col of this.#cols) {
      const next = localColName(transform(col.info.name), "renameWith");
      if (next !== col.info.name) {
        rec[col.info.name] = next;
        changed = true;
      }
    }
    return changed ? this.rename(rec) : (this as unknown as LocalFrame);
  }

  assign(build: unknown): LocalFrame {
    const apply = (raw: unknown): LocalFrame => {
      if (isEx(raw) || (Array.isArray(raw) && !LOCAL_LISTED.has(raw))) {
        fail("E-TYPE", "assign() takes a record or a function returning a record of expressions.");
      }
      const entries = plainEntries(raw, "assign");
      if (entries.length === 0) return this as unknown as LocalFrame;

      const assigned: (readonly [string, Node, ResultColumn])[] = [];
      const planExprs: Named[] = [];
      const nextCols = [...this.#cols];
      const indexByName = new Map(this.#cols.map((c, i) => [c.info.name, i]));

      for (const [rawName, val] of entries) {
        const name = localColName(rawName, "assign");
        const ex = assertRow(resolveDeferred(val, this.#ns), `The column ${name}`);
        const node = this.#ordered(closed(ex.node, `The column ${name}`));
        validateNode(node, false, true);
        checkTemporalCasts(node, this.#cols);
        if (node.kind === "window" && node.scope.kind === "roll") {
          const wBase = inferNodeBase(node.body, this.#cols);
          if (wBase.kind === "array" || wBase.kind === "map" || (wBase.kind === "opaque" && !wBase.text.startsWith("JSON"))) {
            notYet(`Compiling roll() on ${wBase.kind}`, "ClickHouse cannot make an Array, Map, or non-nullable opaque type NULL below minPeriods or on a NULL time key; use over() or cum() instead.");
          }
        }
        let localCol: LocalCol;
        const passSrc = node.kind === "col" ? this.#cols.find((c) => c.info.name === node.name) : undefined;
        if (passSrc) {
          localCol = renameLocalCol(passSrc, name);
        } else {
          const rt = ex.rt.kind !== "any" && ex.rt.text ? ex.rt : inferNodeRt(node, this.#cols);
          const base = rtToBase(rt);
          const text = rt.text || dtypeToText(base);
          const info: ResultColumn =
            rt.nullable && base.kind !== "array" && base.kind !== "map" && !(base.kind === "opaque" && !base.text.startsWith("JSON"))
              ? makeNullableCol(name, base, text)
              : Object.freeze({ name, typeText: text, dtype: base });
          localCol = hasCustomLocalRt(rt) ? toLocalColWithRt(info, rt) : toLocalCol(info);
        }
        assigned.push(Object.freeze([name, node, localCol.info] as const));
        planExprs.push(Object.freeze([name, node] as const));
        const idx = indexByName.get(name);
        if (idx !== undefined) nextCols[idx] = localCol;
        else {
          indexByName.set(name, nextCols.length);
          nextCols.push(localCol);
        }
      }

      return this.#advance(
        { kind: "project", source: this.#plan, mode: "assign", exprs: Object.freeze(planExprs) },
        nextCols,
        [...this.#steps, { kind: "assign", entries: Object.freeze(assigned) }],
      ) as unknown as LocalFrame;
    };
    return typeof build === "function"
      ? runLocalCallback(build, "assign", [this.#ns], apply)
      : apply(build);
  }

  assignEach(cols: unknown, fn: unknown): LocalFrame {
    if (typeof fn !== "function") fail("E-TYPE", "assignEach() requires a callback function (col, name) => expr.");
    let names: string[];
    if (Array.isArray(cols)) {
      const seen = new Set<string>();
      names = [];
      for (const raw of cols) {
        if (typeof raw !== "string") fail("E-TYPE", `assignEach() takes column names, not ${typeof raw}.`);
        const col = this.#has(raw);
        if (seen.has(col.info.name)) fail("E-DUPCOL", `assignEach() names ${JSON.stringify(col.info.name)} twice.`);
        seen.add(col.info.name);
        names.push(col.info.name);
      }
    } else if (isColSelector(cols)) {
      names = resolveColSelector(cols, this.#cols.map((c) => ({ name: c.info.name, rt: c.rt })), this.roles().roles, "assignEach()", true);
    } else if (cols instanceof RegExp || typeof cols === "function") {
      const matcher = cols instanceof RegExp
        ? (() => {
            const re = new RegExp(cols.source, cols.flags.replace(/[gy]/g, ""));
            return (name: string) => re.test(name);
          })()
        : (name: string) => Boolean((cols as (n: string) => unknown)(name));
      names = this.#cols.filter((c) => matcher(c.info.name)).map((c) => c.info.name);
    } else {
      return fail("E-TYPE", "assignEach() expects an array of column names, a RegExp, or a predicate function (name) => boolean.");
    }
    if (names.length === 0) return this as unknown as LocalFrame;
    const pairs: [string, unknown][] = names.map((name) => [
      name,
      within([this.#ns], () => (fn as (col: Ex, name: string) => unknown)(this.#ns[name]!, name)),
    ]);
    return this.assign(localListed(pairs));
  }

  fillNull(build: unknown): LocalFrame {
    const apply = (raw: unknown): LocalFrame => {
      if (isEx(raw) || (Array.isArray(raw) && !LOCAL_LISTED.has(raw))) {
        fail("E-TYPE", "fillNull() expects a record object or a callback returning a record.");
      }
      const pairs: [string, Ex][] = [];
      for (const [name, value] of plainEntries(raw, "fillNull")) {
        if (value === undefined) continue;
        const col = this.#has(name);
        pairs.push([col.info.name, this.#ns[col.info.name]!.fillNull(resolveDeferred(value, this.#ns))]);
      }
      return pairs.length ? this.assign(localListed(pairs)) : (this as unknown as LocalFrame);
    };
    return typeof build === "function"
      ? runLocalCallback(build, "fillNull", [this.#ns], apply)
      : apply(build);
  }

  dropNull(...cols: readonly unknown[]): LocalFrame {
    if (cols.length === 0) {
      const nullableCols = this.#cols.filter((c) => c.rt.nullable).map((c) => c.info.name);
      return nullableCols.length
        ? this.filter(...nullableCols.map((name) => this.#ns[name]!.notNull()))
        : (this as unknown as LocalFrame);
    }
    const seen = new Set<string>();
    const names: string[] = [];
    for (const raw of cols) {
      if (typeof raw !== "string") fail("E-TYPE", `dropNull() takes column names, not ${typeof raw}.`);
      const col = this.#has(raw);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `dropNull() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      names.push(col.info.name);
    }
    return this.filter(...names.map((name) => this.#ns[name]!.notNull()));
  }

  cast(spec: unknown): LocalFrame {
    if (isEx(spec) || (Array.isArray(spec) && !LOCAL_LISTED.has(spec))) {
      fail("E-TYPE", "cast() expects a record mapping column names to type specs from t.");
    }
    const pairs: [string, Ex][] = [];
    for (const [name, to] of plainEntries(spec, "cast")) {
      if (to === undefined) continue;
      const col = this.#has(name);
      pairs.push([col.info.name, this.#ns[col.info.name]!.cast(to)]);
    }
    return pairs.length ? this.assign(localListed(pairs)) : (this as unknown as LocalFrame);
  }

  #searched(column: string, options: Record<string, unknown>, what: string): LocalFrameImpl {
    const search = options["search"];
    const match = options["match"] === undefined ? "prefix" : options["match"];
    const ignoreCase = options["ignoreCase"] === undefined ? true : options["ignoreCase"];
    if (match !== "prefix" && match !== "contains") {
      fail("E-TYPE", `${what}({ match }) must be "prefix" or "contains", not ${String(match)}.`, { suggestion: 'Omit match to default to "prefix".' });
    }
    if (typeof ignoreCase !== "boolean") {
      fail("E-TYPE", `${what}({ ignoreCase }) must be a boolean.`, { suggestion: "Omit ignoreCase to default to case-insensitive matching." });
    }
    if (search === undefined) {
      if (options["match"] !== undefined || options["ignoreCase"] !== undefined) {
        const opt = options["match"] !== undefined ? "match" : "ignoreCase";
        fail("E-TYPE", `${what}({ ${opt} }) only applies alongside search.`, { suggestion: "Pass search alongside match/ignoreCase, or remove the option." });
      }
      return this;
    }
    const value = this.#ns[this.#has(column).info.name]!;
    if (value.rt.kind !== "string" && value.rt.kind !== "enum") {
      fail("E-TYPE", `${what}({ search }) requires a String or Enum column, but ${column} has type ${value.rt.text || value.rt.kind}.`, {
        suggestion: "Search a String or Enum column, or omit search.",
      });
    }
    let needle: Ex;
    if (typeof search === "string") {
      needle = new Ex(lit(search, t.String.rt), "row", t.String.rt, false);
    } else if (search instanceof Placeholder) {
      const node: Node = Object.freeze({ kind: "param", name: search.name, type: "String", ...(search.required ? {} : { optional: true as const }) });
      nodeType.set(node, t.String.rt);
      needle = new Ex(node, "row", t.String.rt, false);
    } else {
      return fail("E-TYPE", `${what}({ search }) expects a string or an untyped parameter (S25).`, {
        suggestion: "Pass a string, param(name), or param.optional(name).",
      });
    }
    const text = value.rt.kind === "enum" ? value.cast(t.String) : value;
    const lower = (of: Ex): Ex => (of as unknown as { str: { lower(): Ex } }).str.lower();
    return this.filter(stringTest(match === "prefix" ? "str.startsWith" : "str.contains", ignoreCase ? lower(text) : text, ignoreCase ? lower(needle) : needle)) as unknown as LocalFrameImpl;
  }

  distinctValues(column: unknown, options?: unknown): LocalFrame {
    const opts = options === undefined ? {} : given(options, "distinctValues", "search", "match", "ignoreCase", "dropNull");
    const key = this.#has(column);
    if (opts["dropNull"] !== undefined && typeof opts["dropNull"] !== "boolean") {
      fail("E-TYPE", "distinctValues({ dropNull }) takes true or false.");
    }
    const searched = this.#searched(key.info.name, opts, "distinctValues");
    const keyEx = searched.#ns[key.info.name]!;
    const kept = opts["dropNull"] ? (searched.filter(keyEx.notNull()) as unknown as LocalFrameImpl) : searched;
    return kept.select(() => ({ value: kept.#ns[key.info.name]! })).distinct().sortBy("value");
  }

  valueCounts(column: unknown, options?: unknown): LocalFrame {
    const opts = options === undefined ? {} : given(options, "valueCounts", "search", "match", "ignoreCase", "dropNull", "order");
    const key = this.#has(column);
    if (opts["dropNull"] !== undefined && typeof opts["dropNull"] !== "boolean") {
      fail("E-TYPE", "valueCounts({ dropNull }) takes true or false.");
    }
    const order = opts["order"] === undefined ? "count" : choice(opts["order"], "valueCounts({ order })", "count", "value");
    const searched = this.#searched(key.info.name, opts, "valueCounts");
    const countExpr = new Ex(
      Object.freeze({ kind: "agg", kernel: "count", args: Object.freeze([]), options: Object.freeze({}), where: null, distinct: false }),
      "agg",
      t.UInt64.rt,
      false,
    );
    const counted = (searched.select(() => ({ value: searched.#ns[key.info.name]! })) as unknown as LocalFrameImpl)
      .groupBy("value", { dropNull: opts["dropNull"] === true })
      .agg(() => ({ count: countExpr as never }));
    return order === "value"
      ? counted.sortBy("value")
      : counted.sortBy({ by: "count", dir: "desc" }, "value");
  }

  nanToNull(): LocalFrame {
    if (this.#cols.some((c) => c.base.kind === "opaque" && !c.base.text)) {
      fail("E-TYPE", "nanToNull() requires known column types to identify float columns, but this frame has an untyped column.");
    }
    const entries: Record<string, Ex> = Object.create(null);
    for (const col of this.#cols) {
      if (col.base.kind === "float") entries[col.info.name] = this.#ns[col.info.name]!.nanToNull();
    }
    if (Object.keys(entries).length === 0) return this as unknown as LocalFrame;
    return this.assign(entries);
  }

  last(back: unknown, options?: unknown): LocalFrame {
    const from = ago(back);
    const opts = options === undefined ? {} : given(options, "last", "on", "tz", "now");
    const stepNowNs = opts["now"] === undefined ? undefined : parseNowOption(opts["now"], "last");
    const onName = opts["on"] ?? this.#facts.roles.eventTime;
    if (onName === undefined) {
      const why = roleDropNote(this.#facts, ["eventTime"]);
      return fail("E-ROLE", `last() requires a time column, but no { on } option was passed and the frame has no eventTime role${why ? ` (${why})` : ""}.`, {
        suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
      });
    }
    const on = this.#has(onName);
    const nodes: Node[] = [];
    if (on.rt.kind === "date") {
      const zone = (opts["tz"] === undefined ? "UTC" : opts["tz"]) as string;
      const begun = (at: Ex) => relativeDate((at.node as Extract<Node, { kind: "relativeTime" }>).back, zone);
      this.#criteria(this.#ns[on.info.name]!.inRange(begun(from), begun(NOW)), nodes);
    } else if (on.rt.kind === "time") {
      if (opts["tz"] !== undefined) {
        fail("E-TYPE", `last() on timestamp column ${on.info.name} (${on.rt.text}) compares exact instants and does not accept a tz option.`, {
          suggestion: "Remove tz (tz is only used to interpret Date columns as midnight instants).",
        });
      }
      this.#criteria(this.#ns[on.info.name]!.inRange(from, NOW), nodes);
    } else {
      return fail("E-TYPE", `last() requires a date or time column, but ${on.info.name} has type ${on.info.typeText || "unknown"}.`);
    }
    const frozenPreds = Object.freeze(nodes);
    const step: LocalStep = Object.freeze({
      kind: "filter" as const,
      predicates: frozenPreds,
      ...(stepNowNs === undefined ? {} : { nowNs: stepNowNs }),
    });
    return this.#advance(
      { kind: "filter", source: this.#plan, predicates: frozenPreds },
      this.#cols,
      [...this.#steps, step],
    ) as unknown as LocalFrame;
  }

  explode(column: unknown, options?: unknown): LocalFrame {
    if (typeof column !== "string") fail("E-TYPE", `explode() takes a column name, not ${typeof column}.`);
    const col = this.#has(column);
    if (col.base.kind !== "array") {
      fail("E-TYPE", `explode() requires an Array column, not ${col.info.typeText}.`);
    }
    let asName = col.info.name;
    let outer = false;
    if (options !== undefined) {
      const opts = given(options, "explode", "as", "outer");
      if (opts["as"] !== undefined) asName = localColName(opts["as"], "explode");
      if (opts["outer"] !== undefined) {
        if (typeof opts["outer"] !== "boolean") fail("E-TYPE", "explode() outer must be a boolean.");
        outer = opts["outer"];
      }
    }
    const itemDtype = col.base.item;
    const itemBase = unwrapDtype(itemDtype);
    const itemText = dtypeToText(itemDtype);
    const outInfo: ResultColumn = outer && itemDtype.kind !== "nullable" && !isCompositeBase(itemBase)
      ? makeNullableCol(asName, itemBase, itemText)
      : Object.freeze({ name: asName, typeText: itemText, dtype: itemDtype });
    const itemRt = col.rt.item;
    const outRt = itemRt && hasCustomLocalRt(itemRt)
      ? (outer && SCALAR_LIT.test(itemRt.kind) ? nullable(itemRt, true) : itemRt)
      : undefined;
    const outCol = outRt ? toLocalColWithRt(outInfo, outRt) : toLocalCol(outInfo);
    const replaceIdx = this.#cols.findIndex((c) => c.info.name === asName);
    if (asName !== col.info.name && replaceIdx >= 0) {
      fail("E-DUPCOL", `explode() output column ${JSON.stringify(asName)} already exists.`);
    }
    const nextCols = [...this.#cols];
    if (replaceIdx >= 0) nextCols[replaceIdx] = outCol;
    else nextCols.push(outCol);
    return this.#advance(
      { kind: "explode", source: this.#plan, column: col.info.name, as: asName, outer },
      nextCols,
      [...this.#steps, { kind: "explode", col: col.info.name, as: asName, outer, outCol }],
    ) as unknown as LocalFrame;
  }

  unpivot(options: unknown): LocalFrame {
    const opts = given(options, "unpivot", "columns", "nameAs", "valueAs");
    if (!Array.isArray(opts["columns"]) || opts["columns"].length === 0) {
      fail("E-TYPE", "unpivot() requires a non-empty array of column names for 'columns'.");
    }
    const cols: LocalCol[] = [];
    const seen = new Set<string>();
    for (const raw of opts["columns"]) {
      if (typeof raw !== "string") fail("E-TYPE", `unpivot() columns must be column names, not ${typeof raw}.`);
      const c = this.#has(raw);
      if (seen.has(c.info.name)) fail("E-DUPCOL", `unpivot() lists column ${JSON.stringify(c.info.name)} more than once.`);
      seen.add(c.info.name);
      cols.push(c);
    }
    const nameAs = opts["nameAs"] === undefined ? "name" : localColName(opts["nameAs"], "unpivot");
    const valueAs = opts["valueAs"] === undefined ? "value" : localColName(opts["valueAs"], "unpivot");
    if (nameAs === valueAs) {
      fail("E-DUPCOL", `unpivot() nameAs and valueAs cannot both be ${JSON.stringify(nameAs)}.`);
    }
    const preserved = this.#cols.filter((c) => !seen.has(c.info.name));
    for (const p of preserved) {
      if (p.info.name === nameAs || p.info.name === valueAs) {
        fail("E-DUPCOL", `unpivot() output column ${JSON.stringify(p.info.name)} conflicts with a preserved column.`);
      }
    }
    let valRt = cols[0]!.rt;
    for (let i = 1; i < cols.length; i++) {
      const merged = unionColType(valRt, cols[i]!.rt);
      if (typeof merged === "string") {
        fail("E-TYPE", `unpivot() columns have incompatible types: ${merged}.`, {
          suggestion: "Cast the unpivoted columns to a common type with assign() or cast() before calling unpivot().",
        });
      }
      valRt = merged;
    }
    const nameCol = toLocalCol(Object.freeze({ name: nameAs, typeText: "String", dtype: STRING_DTYPE }));
    const valText = valRt.nullable ? `Nullable(${valRt.text})` : valRt.text;
    const valueCol = toLocalCol(Object.freeze({ name: valueAs, typeText: valText, dtype: parseDtype(valText) }));
    const colNames = Object.freeze(cols.map((c) => c.info.name));
    return this.#advance(
      { kind: "unpivot", source: this.#plan, columns: colNames, nameAs, valueAs },
      [...preserved, nameCol, valueCol],
      [...this.#steps, { kind: "unpivot", columns: colNames, nameCol, valueCol }],
    ) as unknown as LocalFrame;
  }

  sample(rateOrRows: unknown, options?: unknown): LocalFrame {
    const spec = parseSample(rateOrRows, options);
    return new LocalFrameImpl(
      this.#source,
      this.#cols,
      [...this.#steps, { kind: "sample", spec }],
      this.#plan,
      this.#facts,
      this.#proof,
      this.#bindings,
      this.#atMostOneRow,
      this.#nowNs,
      this.#ns,
    ) as unknown as LocalFrame;
  }

  distinct(): LocalFrame {
    return this.#advance(
      { kind: "distinct", source: this.#plan },
      this.#cols,
      [...this.#steps, { kind: "distinct" }],
    ) as unknown as LocalFrame;
  }

  sortBy(...keys: readonly unknown[]): LocalFrame {
    const scope: FormulaScope = this.#ns;
    const parseOne = (key: unknown): SortKey => {
      const k = sortKey(key, (by) =>
        typeof by === "string"
          ? this.#ns[this.#has(by).info.name]!.node
          : this.#ordered(closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key")),
      );
      if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
      validateNode(k.expr, false, true);
      checkTemporalCasts(k.expr, this.#cols);
      return k;
    };
    const parsed: SortKey[] = [];
    for (const rawKey of keys) {
      if (typeof rawKey === "function") {
        runLocalCallback(rawKey, "sortBy", [this.#ns], (made) => {
          for (const one of Array.isArray(made) ? made : [made]) parsed.push(parseOne(one));
        });
      } else {
        parsed.push(parseOne(rawKey));
      }
    }
    if (parsed.length === 0) return this as unknown as LocalFrame;
    const frozenKeys = Object.freeze(parsed);
    const nextOrigin = this.#groupOrigin && !parsed.some((k) => localHasWindowNode(k.expr))
      ? Object.freeze({ ...this.#groupOrigin, detail: this.#groupOrigin.detail ?? this, sortKeys: frozenKeys })
      : undefined;
    return this.#advance(
      { kind: "sort", source: this.#plan, keys: frozenKeys },
      this.#cols,
      [...this.#steps, { kind: "sort", keys: frozenKeys }],
      [],
      { groupOrigin: nextOrigin },
    ) as unknown as LocalFrame;
  }

  after(cursor: unknown): LocalFrame {
    const lastStep = this.#steps[this.#steps.length - 1];
    if (this.#plan.kind !== "sort" || lastStep?.kind !== "sort") {
      fail("E-ORDER", "after() requires an active sortBy() on the frame.", {
        suggestion: "Call .sortBy(...keys) ending with a unique tie-breaking key before .after(cursor).",
      });
    }
    const sortNode = this.#plan;
    const pred = buildAfterPredicate(sortNode.keys, (name) => this.#ns[this.#has(name).info.name]!, cursor);
    const predNode = this.#ordered(closed(pred.node, "A predicate"));
    validateNode(predNode, false, true, undefined, true);
    checkTemporalCasts(predNode, this.#cols);
    const frozenPreds = Object.freeze([predNode]);
    const filterStep: LocalStep = { kind: "filter", predicates: frozenPreds };
    const filterPlan: PlanNode = Object.freeze({ kind: "filter", source: sortNode.source, predicates: frozenPreds });
    const nextPlan: PlanNode = Object.freeze({ kind: "sort", source: filterPlan, keys: sortNode.keys });
    const nextGroupOrigin = this.#groupOrigin
      ? Object.freeze({
          ...this.#groupOrigin,
          detail: new LocalFrameImpl(
            this.#source,
            this.#cols,
            [...this.#steps.slice(0, -1), filterStep],
            filterPlan,
            this.#facts,
            this.#proof,
            this.#bindings,
            this.#atMostOneRow,
            this.#nowNs,
            this.#ns,
          ),
        })
      : undefined;
    return this.#advance(
      nextPlan,
      this.#cols,
      [...this.#steps.slice(0, -1), filterStep, lastStep],
      [],
      { facts: this.#facts, proofs: [this.#proof], groupOrigin: nextGroupOrigin, reuseNs: this.#ns },
    ) as unknown as LocalFrame;
  }

  limit(n: unknown, options?: unknown): LocalFrame {
    const count = natural(n, "limit() count", 0);
    let offset = 0;
    if (options !== undefined) {
      const opts = given(options, "limit", "offset");
      if (opts["offset"] !== undefined) offset = natural(opts["offset"], "limit() offset", 0);
    }
    return this.#advance(
      { kind: "limit", source: this.#plan, n: count, offset },
      this.#cols,
      [...this.#steps, { kind: "limit", count, offset }],
    ) as unknown as LocalFrame;
  }

  limitBy(n: unknown, options: unknown): LocalFrame {
    const count = natural(n, "limitBy() count", 0);
    const opts = given(options, "limitBy", "by", "offset");
    const rawBy = list(opts["by"]);
    if (rawBy.length === 0) fail("E-TYPE", "limitBy() requires at least one column in `by`.");
    const seen = new Set<string>();
    const by: string[] = [];
    for (const k of rawBy) {
      if (typeof k !== "string") fail("E-TYPE", `limitBy() by keys must be column names, not ${typeof k}.`);
      const col = this.#has(k);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `limitBy() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      by.push(col.info.name);
    }
    const offset = opts["offset"] === undefined ? 0 : natural(opts["offset"], "limitBy() offset", 0);
    const frozenBy = Object.freeze(by);
    return this.#advance(
      { kind: "limitBy", source: this.#plan, n: count, offset, by: frozenBy },
      this.#cols,
      [...this.#steps, { kind: "limitBy", by: frozenBy, count, offset }],
    ) as unknown as LocalFrame;
  }

  topN(n: unknown, orderBy: unknown, options?: unknown): LocalFrame {
    const k = natural(n, "topN() count", 0);
    const opts = options === undefined ? {} : given(options, "topN", "by", "ties");
    const scope: FormulaScope = this.#ns;
    const parseKeys = (flat: readonly unknown[]): SortKey[] => {
      if (flat.length === 0) fail("E-TYPE", "topN() requires at least one orderBy key.");
      return flat.map((key) => {
        const sk = sortKey(key, (by) =>
          typeof by === "string"
            ? this.#ns[this.#has(by).info.name]!.node
            : this.#ordered(closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key")),
        );
        if (sk.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(sk.collate)} is not supported in toLocal().`);
        validateNode(sk.expr, false, true);
        checkTemporalCasts(sk.expr, this.#cols);
        return sk;
      });
    };
    const [flat, parsed]: readonly [readonly unknown[], SortKey[]] = typeof orderBy === "function"
      ? runLocalCallback(orderBy, "topN", [this.#ns], (made) => {
          const items = Array.isArray(made) ? made : [made];
          return [items, parseKeys(items)] as const;
        })
      : (() => {
          const items = Array.isArray(orderBy) ? orderBy : orderBy === undefined ? [] : [orderBy];
          return [items, parseKeys(items)] as const;
        })();
    let byNames: string[] | undefined;
    if (opts["by"] !== undefined) {
      const rawBy = list(opts["by"]);
      if (rawBy.length === 0) fail("E-TYPE", "topN() requires at least one column in `by`.");
      const seen = new Set<string>();
      byNames = [];
      for (const bk of rawBy) {
        if (typeof bk !== "string") fail("E-TYPE", `topN() by keys must be column names, not ${typeof bk}.`);
        const col = this.#has(bk);
        if (seen.has(col.info.name)) fail("E-DUPCOL", `topN() names ${JSON.stringify(col.info.name)} twice.`);
        seen.add(col.info.name);
        byNames.push(col.info.name);
      }
    }
    const ties = opts["ties"] === undefined ? false : (choice(opts["ties"], "topN({ ties })", ...FLAGS) as boolean);
    if (!ties) {
      const sorted = this.sortBy(...flat) as unknown as LocalFrameImpl;
      return byNames ? sorted.limitBy(k, { by: byNames }) : sorted.limit(k);
    }
    const rankEx = new Ex(
      Object.freeze({ kind: "agg", kernel: "rank", args: Object.freeze([]), options: Object.freeze({ orderBy: Object.freeze(parsed) }), where: null, distinct: false }),
      "agg",
      t.UInt64.rt,
      false,
    );
    const pred = (byNames ? rankEx.over({ by: byNames }) : rankEx.over()).le(k);
    return this.qualify(pred);
  }

  countBy(...args: readonly unknown[]): LocalFrame {
    if (args.length === 0) fail("E-TYPE", "countBy() needs at least one column.");
    let rest = args;
    let opts: Record<string, unknown> = {};
    if (args.length >= 2) {
      const last = args[args.length - 1];
      if (last === undefined) {
        rest = args.slice(0, -1);
      } else if (last !== null && typeof last === "object" && !Array.isArray(last) && !isEx(last) && !(last instanceof Placeholder)) {
        opts = given(last, "countBy", "as", "sort", "dropNull");
        rest = args.slice(0, -1);
      }
    }
    const rawNames = rest.length === 1 && Array.isArray(rest[0]) ? rest[0] : rest;
    if (rawNames.length === 0) fail("E-TYPE", "countBy() needs at least one column.");
    const seen = new Set<string>();
    const names: string[] = [];
    for (const raw of rawNames) {
      if (typeof raw !== "string") fail("E-TYPE", "countBy() keys must be column names.");
      const col = this.#has(raw);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `countBy() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      names.push(col.info.name);
    }
    const as = opts["as"] === undefined ? "count" : localColName(opts["as"], "countBy");
    const sort = opts["sort"] === undefined ? true : (choice(opts["sort"], "countBy({ sort })", ...FLAGS) as boolean);
    const dropNull = opts["dropNull"] === undefined ? false : (choice(opts["dropNull"], "countBy({ dropNull })", ...FLAGS) as boolean);
    const counted = (this.groupBy(names, { dropNull }) as unknown as LocalGroupedImpl).count(as);
    if (!sort) return counted;
    const tieKeys = names.filter((n) => {
      const rt = this.#has(n).rt;
      return rt.kind === "any" || SCALAR_LIT.test(rt.kind);
    });
    return counted.sortBy({ by: as, dir: "desc" }, ...tieKeys);
  }

  #pushGroupRecord(raw: unknown, seen: Set<string>, into: (readonly [string, Node, LocalCol])[]): void {
    if (isEx(raw) || (Array.isArray(raw) && !LOCAL_LISTED.has(raw)) || raw instanceof Placeholder) {
      fail("E-TYPE", "groupBy() takes a record or a function returning a record of group keys.");
    }
    for (const [rawName, val] of plainEntries(raw, "groupBy")) {
      const name = localColName(rawName, "groupBy");
      if (seen.has(name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(name)} twice.`);
      seen.add(name);
      const [node, localCol] = typeof val === "function"
        ? runLocalCallback(val, "groupBy", [this.#ns], (resolvedVal) => this.#inferRowCol(name, resolvedVal, false, `The group key ${name}`))
        : this.#inferRowCol(name, val, false, `The group key ${name}`);
      into.push(Object.freeze([name, node, localCol] as const));
    }
  }

  groupBy(...args: readonly unknown[]): LocalGroupedImpl {
    let rest = args;
    let dropNull = false;
    if (args.length >= 2) {
      const last = args[args.length - 1];
      if (last === undefined) {
        rest = args.slice(0, -1);
      } else if (localIsGroupByOptions(last)) {
        const opts = given(last, "groupBy", "dropNull");
        if (opts["dropNull"] !== undefined && typeof opts["dropNull"] !== "boolean") {
          fail("E-TYPE", "groupBy({ dropNull }) takes true or false.");
        }
        dropNull = opts["dropNull"] === true;
        rest = args.slice(0, -1);
      }
    }
    const keySpecs: (readonly [string, Node, LocalCol])[] = [];
    const seen = new Set<string>();
    if (rest.length === 0) {
      // 0 group keys
    } else if (rest.length === 1) {
      const only = rest[0];
      if (typeof only === "function") {
        runLocalCallback(only, "groupBy", [this.#ns], (raw) => this.#pushGroupRecord(raw, seen, keySpecs));
      } else if (isColSelector(only)) {
        for (const k of resolveColSelector(only, this.#cols.map((c) => ({ name: c.info.name, rt: c.rt })), this.roles().roles, "groupBy()")) {
          const col = this.#has(k);
          if (seen.has(col.info.name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(col.info.name)} twice.`);
          seen.add(col.info.name);
          keySpecs.push(Object.freeze([col.info.name, Object.freeze({ kind: "col" as const, name: col.info.name }), col] as const));
        }
      } else if (Array.isArray(only)) {
        for (const k of only) {
          if (typeof k !== "string") fail("E-TYPE", `groupBy() keys must be column names, not ${typeof k}.`);
          const col = this.#has(k);
          if (seen.has(col.info.name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(col.info.name)} twice.`);
          seen.add(col.info.name);
          const node = Object.freeze({ kind: "col" as const, name: col.info.name });
          keySpecs.push(Object.freeze([col.info.name, node, col] as const));
        }
      } else if (typeof only === "string") {
        const col = this.#has(only);
        seen.add(col.info.name);
        const node = Object.freeze({ kind: "col" as const, name: col.info.name });
        keySpecs.push(Object.freeze([col.info.name, node, col] as const));
      } else if (only === undefined) {
        // 0 group keys
      } else if (only !== null && typeof only === "object") {
        this.#pushGroupRecord(only, seen, keySpecs);
      } else {
        fail("E-TYPE", "groupBy() expects column names, cols.* selectors, a callback, or { name: expr | ((r) => expr) } records.");
      }
    } else {
      for (const item of rest) {
        if (typeof item === "string") {
          const col = this.#has(item);
          if (seen.has(col.info.name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(col.info.name)} twice.`);
          seen.add(col.info.name);
          const node = Object.freeze({ kind: "col" as const, name: col.info.name });
          keySpecs.push(Object.freeze([col.info.name, node, col] as const));
        } else if (isColSelector(item)) {
          for (const k of resolveColSelector(item, this.#cols.map((c) => ({ name: c.info.name, rt: c.rt })), this.roles().roles, "groupBy()")) {
            const col = this.#has(k);
            if (seen.has(col.info.name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(col.info.name)} twice.`);
            seen.add(col.info.name);
            keySpecs.push(Object.freeze([col.info.name, Object.freeze({ kind: "col" as const, name: col.info.name }), col] as const));
          }
        } else if (item !== null && typeof item === "object" && !Array.isArray(item) && !isEx(item) && !(item instanceof Placeholder)) {
          this.#pushGroupRecord(item, seen, keySpecs);
        } else {
          fail("E-TYPE", "groupBy() arguments must be column names, cols.* selectors, or { name: expr | ((r) => expr) } records (with an optional trailing { dropNull } object).");
        }
      }
    }
    return new LocalGroupedImpl(this, Object.freeze(keySpecs), dropNull);
  }

  agg(build: unknown): LocalFrame {
    return this._applyAgg([], build, false);
  }

  nest(rawName: unknown, rawSpec: unknown): LocalFrame {
    const nestName = userName(rawName, "nest");
    if (!isPlainObject(rawSpec)) fail("E-TYPE", "nest() requires an options object { select, by?, where?, distinct?, agg? }.");
    const allowedKeys = new Set(["by", "select", "where", "distinct", "agg"]);
    for (const k of Object.keys(rawSpec)) {
      if (!allowedKeys.has(k)) fail("E-TYPE", `nest() does not recognise option ${JSON.stringify(k)}.`);
    }
    const opts = rawSpec as { by?: unknown; select?: unknown; where?: unknown; distinct?: unknown; agg?: unknown };
    if (opts.select === undefined) fail("E-TYPE", "nest() requires { select } specifying child fields.");
    if (opts.distinct !== undefined && typeof opts.distinct !== "boolean") fail("E-TYPE", "nest({ distinct }) must be a boolean.");
    const selectorCols = this.#cols.map((c) => ({ name: c.info.name, rt: c.rt }));
    const roleMap = this.roles().roles;

    let fieldPairs: [string, Ex][];
    if (Array.isArray(opts.select)) {
      fieldPairs = opts.select.map((raw) => {
        if (typeof raw !== "string") fail("E-TYPE", "nest({ select }) array entries must be column names.");
        const col = this.#has(raw);
        return [col.info.name, this.#ns[col.info.name]!];
      });
    } else if (isColSelector(opts.select)) {
      fieldPairs = resolveColSelector(opts.select, selectorCols, roleMap, "nest({ select })").map((n) => [n, this.#ns[n]!]);
    } else if (typeof opts.select === "function") {
      fieldPairs = within([this.#ns], () => plainEntries((opts.select as (r: unknown) => unknown)(this.#ns), "nest({ select })")).map(([n, v]) => {
        const fname = userName(n, "nest({ select })");
        return [fname, assertRow(resolveDeferred(v, this.#ns), `nest field ${fname}`)];
      });
    } else if (opts.select !== null && typeof opts.select === "object") {
      fieldPairs = plainEntries(opts.select, "nest({ select })").map(([k, v]) => {
        const fname = userName(k, "nest({ select })");
        const ex = typeof v === "string"
          ? this.#ns[this.#has(v).info.name]!
          : typeof v === "function"
            ? assertRow(resolveDeferred(within([this.#ns], () => (v as (r: unknown) => unknown)(this.#ns)), this.#ns), `nest field ${fname}`)
            : assertRow(resolveDeferred(v, this.#ns), `nest field ${fname}`);
        return [fname, ex];
      });
    } else {
      return fail("E-TYPE", "nest({ select }) expects column names, a cols.* selector, a record, or a callback.");
    }
    if (fieldPairs.length === 0) fail("E-TYPE", "nest({ select }) requires at least one field.");
    const seenFields = new Set<string>();
    for (const [n] of fieldPairs) {
      if (seenFields.has(n)) fail("E-DUPCOL", `nest({ select }) names ${JSON.stringify(n)} twice.`);
      seenFields.add(n);
    }

    const fieldExprs = fieldPairs.map(([, ex]) => ex);
    let tupExpr = serverCall("tuple", fieldExprs, false);
    const allTyped = fieldExprs.every((ex) => ex.rt.kind !== "any" && ex.rt.text.length > 0);
    if (allTyped) {
      const allValidNames = fieldPairs.every(([n]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
      if (allValidNames) {
        const namedSpec: Record<string, TypeSpecImpl> = Object.create(null);
        for (const [n, ex] of fieldPairs) namedSpec[n] = localRtSpec(ex.rt, ex.rt.nullable);
        tupExpr = tupExpr.cast(t.Tuple(namedSpec));
      } else {
        tupExpr = tupExpr.cast(t.Tuple(...fieldExprs.map((ex) => localRtSpec(ex.rt, ex.rt.nullable))));
      }
    }
    let nestedAgg = opts.distinct ? tupExpr.groupUniqArray() : tupExpr.groupArray();
    if (opts.where !== undefined) {
      const predVal = typeof opts.where === "function"
        ? within([this.#ns], () => (opts.where as (r: unknown) => unknown)(this.#ns))
        : opts.where;
      nestedAgg = nestedAgg.where(assertRow(resolveDeferred(predVal, this.#ns), "nest({ where })"));
    }

    const aggPairs: [string, Ex][] = [];
    if (opts.agg !== undefined) {
      const rawAgg = typeof opts.agg === "function"
        ? within([this.#ns], () => (opts.agg as (r: unknown) => unknown)(this.#ns))
        : opts.agg;
      for (const [k, v] of plainEntries(rawAgg, "nest({ agg })")) {
        const aName = userName(k, "nest({ agg })");
        const resolved = resolveDeferred(v, this.#ns);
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

    if (opts.by === undefined) {
      return this._applyAgg([], () => localListed(aggPairs), false);
    }
    return this.groupBy(opts.by as never).agg(() => localListed(aggPairs));
  }

  withTotals(): LocalFrame {
    const origin = this.#groupOrigin;
    if (!origin || origin.keyNames.length === 0) {
      return fail("E-TYPE", "withTotals() can only be called on a grouped frame (after groupBy().agg(), countBy(), pivot({ by }), or sortBy() over one), or via groupBy().withTotals().agg().");
    }
    if (origin.measures.length === 0) {
      return fail("E-TYPE", "withTotals() requires at least one aggregate measure.");
    }
    const detailFrame = origin.detail ?? this;
    const grandSource = origin.dropNullKeys
      ? (origin.preAgg.filter(
          ...origin.keyNodes.map((n) => new Ex(Object.freeze({ kind: "unary", op: "NOT", arg: Object.freeze({ kind: "unary", op: "IS_NULL", arg: n }) }), "row", BOOL)),
        ) as unknown as LocalFrameImpl)
      : origin.preAgg;
    const grandRaw = grandSource._applyAgg([], () => localListed(origin.measures), false) as unknown as LocalFrameImpl;
    const finalColNames = detailFrame.#cols.map((c) => c.info.name);
    const finalColSet = new Set(finalColNames);
    const keySet = new Set(origin.keyNames);
    const detailPairs: [string, Ex][] = [];
    const totalPairs: [string, Ex][] = [];
    for (const col of detailFrame.#cols) {
      const name = col.info.name;
      if (keySet.has(name)) {
        const dCol = detailFrame.#ns[name]!;
        if (!SCALAR_LIT.test(dCol.rt.kind) || !dCol.rt.text) {
          fail("E-TYPE", `withTotals() cannot null-fill non-scalar group key ${JSON.stringify(name)} of type ${dCol.rt.text || dCol.rt.kind} (S8).`, {
            suggestion: "Group by scalar columns when using withTotals() (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).",
          });
        }
        detailPairs.push([name, dCol.rt.nullable ? dCol : dCol.cast(localRtSpec(dCol.rt, true))]);
        totalPairs.push([name, literal(null, localRtSpec(dCol.rt, false))]);
      } else {
        const dCol = detailFrame.#ns[name]!;
        const tCol = grandRaw.#ns[name]!;
        if (dCol.rt.nullable === tCol.rt.nullable) {
          detailPairs.push([name, dCol]);
          totalPairs.push([name, tCol]);
        } else if (dCol.rt.nullable) {
          detailPairs.push([name, dCol]);
          totalPairs.push([name, tCol.cast(localRtSpec(tCol.rt, true))]);
        } else {
          detailPairs.push([name, dCol.cast(localRtSpec(dCol.rt, true))]);
          totalPairs.push([name, tCol]);
        }
      }
    }
    let flagName = "__chdf_is_total";
    while (finalColSet.has(flagName)) flagName += "_";
    detailPairs.push([flagName, literal(0, t.UInt8)]);
    totalPairs.push([flagName, literal(1, t.UInt8)]);
    const combined = (detailFrame.select(() => localListed(detailPairs)) as unknown as LocalFrameImpl)
      .union(grandRaw.select(() => localListed(totalPairs))) as unknown as LocalFrameImpl;
    const outerSort: unknown[] = [flagName];
    if (origin.sortKeys) {
      for (const k of origin.sortKeys) {
        const by = k.expr.kind === "col" ? k.expr.name : new Ex(k.expr, "row", ANY);
        outerSort.push({ by, dir: k.dir, nulls: k.nulls, ...(k.collate === undefined ? {} : { collate: k.collate }) });
      }
    }
    return (combined.sortBy(...outerSort) as unknown as LocalFrameImpl).select(...finalColNames);
  }

  pivot(options: unknown): LocalFrame {
    const opts = given(options, "pivot", "by", "on", "values", "agg", "total");
    const onCol = this.#has(opts["on"]);
    if (onCol.rt.kind !== "any" && !SCALAR_LIT.test(onCol.rt.kind)) {
      fail("E-TYPE", `pivot() "on" column ${JSON.stringify(onCol.info.name)} must be a scalar column, not ${onCol.info.typeText || onCol.rt.kind}.`);
    }
    const rawBy = opts["by"] === undefined ? [] : list(opts["by"]);
    const seenBy = new Set<string>();
    const byCols: LocalCol[] = [];
    for (const bk of rawBy) {
      if (typeof bk !== "string") fail("E-TYPE", `pivot() by keys must be column names, not ${typeof bk}.`);
      const col = this.#has(bk);
      if (seenBy.has(col.info.name)) fail("E-DUPCOL", `pivot() names ${JSON.stringify(col.info.name)} twice.`);
      seenBy.add(col.info.name);
      byCols.push(col);
    }
    let pivotVals: readonly unknown[];
    if (opts["values"] !== undefined) {
      if (!Array.isArray(opts["values"]) || opts["values"].length === 0) {
        fail("E-TYPE", "pivot() values must be a non-empty array.");
      }
      pivotVals = opts["values"];
    } else if (onCol.rt.kind === "enum" && onCol.rt.labels && onCol.rt.labels.length > 0) {
      pivotVals = onCol.rt.labels;
    } else if (onCol.base.kind === "enum" && onCol.base.members.length > 0) {
      pivotVals = onCol.base.members.map(([label]) => label);
    } else {
      return fail("E-TYPE", `pivot() requires explicit { values } when "on" column ${JSON.stringify(onCol.info.name)} is not a closed Enum (got ${onCol.info.typeText || onCol.rt.kind}).`, {
        suggestion: "Pass { values: [...] } explicitly, or pivot on an Enum column.",
      });
    }
    const rawAgg = opts["agg"];
    const resolveBaseAgg = (val: unknown): Ex => {
      const resolved = resolveDeferred(val, this.#ns);
      if (!(resolved instanceof Ex) || resolved.grain !== "agg") {
        fail("E-COMBO", "pivot() agg must be an aggregate reduction.");
      }
      return resolved;
    };
    const baseAgg = rawAgg === undefined
      ? count()
      : typeof rawAgg === "function"
        ? runLocalCallback(rawAgg, "pivot", [this.#ns], resolveBaseAgg)
        : resolveBaseAgg(rawAgg);
    let totalName: string | undefined;
    if (opts["total"] === true) totalName = "total";
    else if (typeof opts["total"] === "string") totalName = localColName(opts["total"], "pivot total");
    else if (opts["total"] !== undefined && opts["total"] !== false) fail("E-TYPE", "pivot({ total }) must be a boolean or column name string.");

    const onExpr = this.#ns[onCol.info.name]!;
    const seenOut = new Set<string>(byCols.map((c) => c.info.name));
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
      const colName = localColName(rawName, "pivot");
      if (seenOut.has(colName)) fail("E-DUPCOL", `pivot() produces duplicate output column ${JSON.stringify(colName)}.`);
      seenOut.add(colName);
      const pred = onExpr.eq(cmpVal);
      pairs.push([colName, localRestrictAgg(baseAgg, pred)]);
    }
    if (totalName !== undefined) {
      if (seenOut.has(totalName)) fail("E-DUPCOL", `pivot() total column ${JSON.stringify(totalName)} conflicts with another output column.`);
      seenOut.add(totalName);
      pairs.push([totalName, baseAgg]);
    }
    const keySpecs = byCols.map((c) => Object.freeze([c.info.name, Object.freeze({ kind: "col" as const, name: c.info.name }), c] as const));
    return this._applyAgg(keySpecs, () => localListed(pairs), false);
  }

  resample(every: unknown, options?: unknown): { agg<R extends AggRecord>(build: ((r: RowOf<DynamicSchema>) => R) | R): LocalFrame } {
    const step = duration(every);
    const opts = options === undefined ? {} : given(options, "resample", "on", "by", "tz", "label", "fill");
    const onName = opts["on"] ?? this.#facts.roles.eventTime;
    if (onName === undefined) {
      const why = roleDropNote(this.#facts, ["eventTime"]);
      return fail("E-ROLE", `resample() requires a time column, but no { on } option was passed and the frame has no eventTime role${why ? ` (${why})` : ""}.`, {
        suggestion: "Pass { on }, or declare the eventTime role with withRoles({ eventTime: column }).",
      });
    }
    const on = this.#has(onName);
    if (on.rt.kind !== "time" && on.rt.kind !== "date") {
      fail("E-TYPE", `resample() requires a date or time column, but ${on.info.name} has type ${on.info.typeText || "unknown"}.`);
    }
    if (opts["tz"] === undefined && on.rt.kind === "time" && (step.kind === "calendar" || BigInt(step.ns) >= DAY) && !on.rt.text.includes("'")) {
      fail("E-TYPE", `A resample step of 1 day or longer requires a time zone, but ${on.info.name} has none (S15).`, {
        suggestion: 'Pass a time zone, such as { tz: "UTC" }.',
      });
    }
    const tz = opts["tz"] === undefined ? undefined : tzName(opts["tz"]);
    const label = choice(opts["label"] ?? "left", "label", ...LABELS) as "left" | "right";
    const rawFill = opts["fill"] ?? "none";
    const fillObj = rawFill !== null && typeof rawFill === "object"
      ? given(rawFill, "fill", "policy", "stalenessCap")
      : { policy: rawFill };
    if (fillObj["policy"] === "none" && fillObj["stalenessCap"] !== undefined) {
      fail("E-TYPE", 'stalenessCap requires a fill policy other than "none".');
    }
    const cap = fillObj["stalenessCap"] === undefined ? undefined : fixedDuration(fillObj["stalenessCap"]);
    const fill = {
      policy: choice(fillObj["policy"], "fill", ...FILLS) as "none" | "locf" | "zero" | "linear",
      ...(cap === undefined ? {} : { stalenessCap: cap, stalenessCapNs: BigInt(cap.ns) }),
    };
    const rawBy = opts["by"] === undefined ? [] : list(opts["by"]);
    const seenBy = new Set<string>();
    const by: string[] = [];
    for (const k of rawBy) {
      if (typeof k !== "string") fail("E-TYPE", `resample() by keys must be column names, not ${typeof k}.`);
      const col = this.#has(k);
      if (seenBy.has(col.info.name)) fail("E-DUPCOL", `resample() names ${JSON.stringify(col.info.name)} twice.`);
      seenBy.add(col.info.name);
      by.push(col.info.name);
    }
    const outRt = bucketRt(on.rt, step, tz, false);
    const outText = outRt.text || dtypeToText(rtToBase(outRt));
    const bucketCol = toLocalCol(Object.freeze({ name: on.info.name, typeText: outText, dtype: rtToBase(outRt) }));
    return new LocalResampledImpl(this, on.info.name, step, tz, label, fill, Object.freeze(by), bucketCol) as unknown as {
      agg<R extends AggRecord>(build: ((r: RowOf<DynamicSchema>) => R) | R): LocalFrame;
    };
  }

  /** @internal */
  _applyResample(
    on: string,
    every: Duration,
    tz: string | undefined,
    label: "left" | "right",
    fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCap?: FixedDuration; readonly stalenessCapNs?: bigint },
    by: readonly string[],
    bucketCol: LocalCol,
    build: unknown,
  ): LocalFrame {
    const apply = (raw: unknown): LocalFrame => {
      if (isEx(raw) || (Array.isArray(raw) && !LOCAL_LISTED.has(raw))) {
        fail("E-TYPE", "agg() takes a record or a function returning a record of aggregates.");
      }
      const entries = plainEntries(raw, "agg");

      const seen = new Set<string>([on]);
      const byCols: LocalCol[] = [];
      for (const bk of by) {
        if (seen.has(bk)) fail("E-DUPCOL", `resample() produces duplicate column ${JSON.stringify(bk)}.`);
        seen.add(bk);
        byCols.push(this.#has(bk));
      }

      const measures: (readonly [string, Node, ResultColumn, ChDtype])[] = [];
      const planMeasures: Named[] = [];
      const nextCols: LocalCol[] = [bucketCol, ...byCols];
      for (const [rawName, val] of entries) {
        const name = localColName(rawName, "agg");
        if (seen.has(name)) fail("E-DUPCOL", `agg() names ${JSON.stringify(name)} twice.`);
        seen.add(name);
        const ex = assertAgg(resolveDeferred(val, this.#ns), `The column ${name}`);
        const node = this.#orderedAgg(closed(ex.node, `The column ${name}`));
        validateNode(node, true);
        checkTemporalCasts(node, this.#cols);
        let info: ResultColumn = inferMeasureCol(name, node, ex.rt, this.#cols);
        const rawBase = unwrapDtype(info.dtype);
        if (fill.policy !== "none") {
          if ((fill.policy === "zero" || fill.policy === "linear") && !isNumericBase(rawBase)) {
            fail("E-TYPE", `fill: ${JSON.stringify(fill.policy)} needs numeric measures, and ${JSON.stringify(name)} is ${info.typeText || rawBase.kind}.`, {
              suggestion: 'Use fill: "locf" or fill: "none" for non-numeric measures.',
            });
          }
          if (fill.policy === "linear") {
            const isNullOut = info.dtype.kind === "nullable" || fill.stalenessCapNs !== undefined;
            info = isNullOut
              ? makeNullableCol(name, FLOAT64_DTYPE, "Float64")
              : Object.freeze({ name, typeText: "Float64", dtype: FLOAT64_DTYPE });
          } else if (fill.stalenessCapNs !== undefined && !isNonScalarOuterBase(rawBase) && info.dtype.kind !== "nullable") {
            info = makeNullableCol(name, rawBase, info.typeText);
          }
        }
        measures.push(Object.freeze([name, node, info, rawBase] as const));
        planMeasures.push(Object.freeze([name, node] as const));
        nextCols.push(toLocalCol(info));
      }

      const bucket: Bucket = Object.freeze({
        on: this.#ns[on]!.node,
        every,
        ...(tz === undefined ? {} : { tz }),
        label,
        fill: Object.freeze({
          policy: fill.policy,
          ...(fill.stalenessCap === undefined ? {} : { stalenessCap: fill.stalenessCap }),
        }),
      });
      const planKeys: readonly Named[] = Object.freeze(by.map((bk): Named => Object.freeze([bk, this.#ns[bk]!.node] as const)));
      const step: LocalResampleStep = Object.freeze({
        kind: "resample",
        on,
        every,
        tz,
        label,
        fill: Object.freeze({ policy: fill.policy, ...(fill.stalenessCapNs === undefined ? {} : { stalenessCapNs: fill.stalenessCapNs }) }),
        bucketCol,
        by,
        measures: Object.freeze(measures),
      });
      return this.#advance(
        { kind: "aggregate", source: this.#plan, keys: planKeys, bucket, measures: Object.freeze(planMeasures), dropNullKeys: false },
        nextCols,
        [...this.#steps, step],
      ) as unknown as LocalFrame;
    };
    return typeof build === "function"
      ? runLocalCallback(build, "agg", [this.#ns], apply)
      : apply(build);
  }

  /** @internal */
  _applyAgg(
    keys: readonly (readonly [string, Node, LocalCol])[],
    build: unknown,
    dropNull = false,
    modifier?: "rollup" | "cube",
  ): LocalFrame {
    const apply = (raw: unknown): LocalFrame => {
      if (isEx(raw) || (Array.isArray(raw) && !LOCAL_LISTED.has(raw))) {
        fail("E-TYPE", "agg() takes a record or a function returning a record of aggregates.");
      }
      const entries = plainEntries(raw, "agg");
      if (entries.length === 0 && keys.length === 0) fail("E-TYPE", "agg() needs at least one aggregate column.");

      const modName = modifier === "rollup" ? "withRollup" : "withCube";
      const keyOutCols: LocalCol[] = keys.map(([name, , col]) => {
        if (modifier !== undefined) {
          if (isNonScalarOuterBase(col.base)) {
            fail("E-TYPE", `${modName}() cannot null-fill non-scalar group key ${JSON.stringify(name)} of type ${col.info.typeText} (S8).`, {
              suggestion: `Group by scalar columns when using ${modName}() (ClickHouse cannot make Array, Map, Tuple, or JSON Nullable).`,
            });
          }
          if (col.info.dtype.kind !== "nullable") {
            return makeOuterLocalCol(col, name);
          }
        }
        return col;
      });

      const seen = new Set<string>(keys.map(([n]) => n));
      const measures: (readonly [string, Node, ResultColumn])[] = [];
      const planMeasures: Named[] = [];
      const measureExs: (readonly [string, Ex])[] = [];
      const nextCols: LocalCol[] = [...keyOutCols];

      for (const [rawName, val] of entries) {
        const name = localColName(rawName, "agg");
        if (seen.has(name)) fail("E-DUPCOL", `agg() names ${JSON.stringify(name)} twice.`);
        seen.add(name);
        const ex = assertAgg(resolveDeferred(val, this.#ns), `The column ${name}`);
        const node = this.#orderedAgg(closed(ex.node, `The column ${name}`));
        validateNode(node, true);
        checkTemporalCasts(node, this.#cols);
        const info = inferMeasureCol(name, node, ex.rt, this.#cols);
        measures.push(Object.freeze([name, node, info] as const));
        planMeasures.push(Object.freeze([name, node] as const));
        measureExs.push(Object.freeze([name, ex] as const));
        nextCols.push(toLocalCol(info));
      }

      const planKeys: readonly Named[] = Object.freeze(keys.map(([n, kNode]): Named => Object.freeze([n, kNode] as const)));
      const keySteps = Object.freeze(keys.map(([n, node], i) => Object.freeze([n, node, keyOutCols[i]!.info] as const)));
      const groupOrigin: LocalGroupOrigin | undefined = keys.length > 0 && modifier === undefined
        ? Object.freeze({
            preAgg: this,
            keyNames: Object.freeze(keys.map(([n]) => n)),
            keyNodes: Object.freeze(keys.map(([, node]) => node)),
            measures: Object.freeze(measureExs),
            dropNullKeys: dropNull,
          })
        : undefined;
      return this.#advance(
        {
          kind: "aggregate",
          source: this.#plan,
          keys: planKeys,
          bucket: null,
          measures: Object.freeze(planMeasures),
          dropNullKeys: dropNull,
          ...(modifier !== undefined ? { modifier } : {}),
        },
        nextCols,
        [...this.#steps, { kind: "agg", keys: keySteps, measures: Object.freeze(measures), dropNull, ...(modifier !== undefined ? { modifier } : {}) }],
        [],
        { groupOrigin },
      ) as unknown as LocalFrame;
    };
    return typeof build === "function"
      ? runLocalCallback(build, "agg", [this.#ns], apply)
      : apply(build);
  }

  /** Build `rightKeep` and `nextCols` honoring optional inline `{ select }` right-column picker (decision 0189). */
  #buildJoinRightKeep(
    rightFrame: LocalFrameImpl,
    leftNames: ReadonlySet<string>,
    seenRight: ReadonlySet<string>,
    suffix: string,
    makeOuter: boolean,
    rawSelect: unknown,
    what: string,
    nextCols: LocalCol[],
  ): { readonly rightKeep: readonly { readonly srcIdx: number; readonly col: LocalCol }[]; readonly outNames: Set<string> } {
    const rightKeep: { readonly srcIdx: number; readonly col: LocalCol }[] = [];
    const outNames = new Set(leftNames);
    const addKeep = (srcIdx: number, rc: LocalCol, baseName: string): void => {
      const outName = leftNames.has(baseName) ? `${baseName}${suffix}` : baseName;
      if (outNames.has(outName)) fail("E-DUPCOL", `Duplicate output column name ${JSON.stringify(outName)}.`);
      outNames.add(outName);
      const col = makeOuter ? makeOuterLocalCol(rc, outName) : renameLocalCol(rc, outName);
      rightKeep.push(Object.freeze({ srcIdx, col }));
      nextCols.push(col);
    };
    if (rawSelect === undefined) {
      for (let i = 0; i < rightFrame._cols.length; i++) {
        const rc = rightFrame._cols[i]!;
        if (seenRight.has(rc.info.name)) continue;
        addKeep(i, rc, rc.info.name);
      }
      return { rightKeep, outNames };
    }
    const rightIdxByName = new Map(rightFrame._cols.map((c, i) => [c.info.name, i]));
    const selected: [string, string][] = [];
    if (typeof rawSelect === "string") {
      const c = rightFrame.#has(rawSelect).info.name;
      selected.push([c, c]);
    } else if (Array.isArray(rawSelect)) {
      const seenSel = new Set<string>();
      for (const item of rawSelect) {
        if (typeof item !== "string") fail("E-TYPE", `${what}({ select }) list entries must be right-side column names.`);
        const c = rightFrame.#has(item).info.name;
        if (seenSel.has(c)) fail("E-DUPCOL", `Duplicate column ${JSON.stringify(c)} in ${what}({ select }).`);
        seenSel.add(c);
        selected.push([c, c]);
      }
    } else if (rawSelect !== null && typeof rawSelect === "object") {
      for (const [alias, src] of plainEntries(rawSelect, `${what} select`)) {
        if (src === undefined) continue;
        const outName = userName(alias, `${what} select`);
        if (typeof src !== "string") fail("E-TYPE", `${what}({ select }) map values must be right-side column names.`);
        selected.push([outName, rightFrame.#has(src).info.name]);
      }
    } else {
      fail("E-TYPE", `${what}({ select }) must be a column name, list of column names, or { alias: "rightCol" } map.`);
    }
    if (selected.length === 0) fail("E-TYPE", `${what}({ select }) must select at least one right-side column.`);
    for (const [outName, srcCol] of selected) {
      const idx = rightIdxByName.get(srcCol)!;
      addKeep(idx, rightFrame._cols[idx]!, outName);
    }
    return { rightKeep, outNames };
  }

  /** `join({ knownAt: "later" })` / `join({ recordedAt: "later" })` validation matching `Frame.#later` (decisions 0062, 0159, 0214). */
  #later(
    other: LocalFrameImpl,
    how: string,
    role: "knownAt" | "recordedAt",
    leftRt?: RType,
  ): { readonly pair: readonly [string, string]; readonly rt: RType } {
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
    for (const [side, roles, facts] of [["left", mine, this.#facts], ["right", theirs, other.#facts]] as const) {
      const r = roles[role];
      if (!r) {
        const why = roleDropNote(facts, [role]);
        fail("E-ROLE", `join({ ${role}: "later" }) requires a ${role} column on both sides, but the ${side} side has ${role === "knownAt" && roles.assumedLag ? "only an assumedLag (no timestamp column)" : `no ${role} role`}${why ? ` (${why})` : ""}.`, {
          suggestion: `Declare one on the ${side} side with withRoles({ ${role}: { column } }). ${meanwhile}`,
        });
      }
      if (r.offset) {
        fail("E-ROLE", `join({ ${role}: "later" }) requires a direct timestamp column on each side, but the ${side} side's ${role} is ${JSON.stringify(r.column)} plus a bucket offset.`, {
          suggestion: `Resample with label: "right", or assign the bucket end timestamp and declare it with withRoles({ ${role}: { column } }). ${meanwhile}`,
        });
      }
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

  /** Prepare shadow right-side PlanNode/Facts/Proof aligned to left key names for `join` / `asofJoin`. */
  #shadowJoinRight(
    rightFrame: LocalFrameImpl,
    pairs: readonly (readonly [string, string])[],
    suffix: string,
    filtering: boolean,
    hasSelect: boolean,
    rightKeep: readonly { readonly srcIdx: number; readonly col: LocalCol }[],
  ): {
    readonly plan: PlanNode;
    readonly cols: readonly LocalCol[];
    readonly facts: Facts;
    readonly proof: Proof;
    readonly rightMap: ReadonlyMap<string, string>;
    readonly copyBySrcIdx: ReadonlyMap<number, string>;
  } {
    const leftNames = new Set(this.#cols.map((c) => c.info.name));
    const rightKeySet = new Set(pairs.map(([, rk]) => rk));
    const targetLeftKeys = new Set(pairs.map(([lk]) => lk));

    let curPlan = rightFrame._plan;
    let curCols = rightFrame._cols;
    let curFacts = rightFrame._facts;
    let curProof = rightFrame._proof;
    const copyBySrcIdx = new Map<number, string>();

    const freshName = (base: string, taken: Set<string>): string => {
      let cand = base;
      while (taken.has(cand) || leftNames.has(cand) || targetLeftKeys.has(cand)) cand += "_";
      taken.add(cand);
      return cand;
    };

    if (hasSelect) {
      const taken = new Set(curCols.map((c) => c.info.name));
      const assignExprs: Named[] = [];
      const extraCols: LocalCol[] = [];
      for (const rk of rightKeep) {
        const orig = rightFrame._cols[rk.srcIdx]!;
        if (rightKeySet.has(orig.info.name) && !copyBySrcIdx.has(rk.srcIdx)) {
          const copyName = freshName(`${orig.info.name}${suffix}`, taken);
          copyBySrcIdx.set(rk.srcIdx, copyName);
          assignExprs.push(Object.freeze([copyName, Object.freeze({ kind: "col" as const, name: orig.info.name })] as const));
          extraCols.push(renameLocalCol(orig, copyName));
        }
      }
      if (assignExprs.length > 0) {
        const assignNode: PlanNode = Object.freeze({ kind: "project", source: curPlan, mode: "assign", exprs: Object.freeze(assignExprs) });
        const nextCols = Object.freeze([...curCols, ...extraCols]);
        const nextColSpecs = Object.freeze(nextCols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
        const nextFacts = step(assignNode, [curFacts]);
        const nextProof = prove(assignNode, [curProof], [curFacts], nextColSpecs, nextFacts.verb);
        LOCAL_NODE_STATE.set(assignNode, { localCols: nextCols, cols: nextColSpecs, facts: nextFacts, proof: nextProof });
        curPlan = assignNode;
        curCols = nextCols;
        curFacts = nextFacts;
        curProof = nextProof;
      }
    }

    const renameMap = new Map<string, string>();
    for (const [lk, rk] of pairs) {
      if (rk !== lk) renameMap.set(rk, lk);
    }
    const taken = new Set([...curCols.map((c) => c.info.name), ...targetLeftKeys, ...renameMap.values()]);
    for (const col of curCols) {
      if (rightKeySet.has(col.info.name)) continue;
      const hitsTargetKey = targetLeftKeys.has(col.info.name);
      const hitsDoubleSuffix = hasSelect && leftNames.has(col.info.name) && leftNames.has(`${col.info.name}${suffix}`);
      if (hitsTargetKey || hitsDoubleSuffix) {
        let moved = `${col.info.name}${suffix}`;
        if (filtering || hasSelect) {
          while (taken.has(moved) || leftNames.has(moved)) moved += "_";
        }
        taken.add(moved);
        renameMap.set(col.info.name, moved);
      }
    }
    if (renameMap.size > 0) {
      const renamePairs = Object.freeze([...renameMap.entries()].map(([a, b]) => Object.freeze([a, b] as const)));
      const renameNode: PlanNode = Object.freeze({ kind: "rename", source: curPlan, pairs: renamePairs });
      const nextCols = Object.freeze(curCols.map((c) => renameLocalCol(c, renameMap.get(c.info.name) ?? c.info.name)));
      const nextColSpecs = Object.freeze(nextCols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
      const nextFacts = step(renameNode, [curFacts]);
      const nextProof = prove(renameNode, [curProof], [curFacts], nextColSpecs, nextFacts.verb);
      LOCAL_NODE_STATE.set(renameNode, { localCols: nextCols, cols: nextColSpecs, facts: nextFacts, proof: nextProof });
      curPlan = renameNode;
      curCols = nextCols;
      curFacts = nextFacts;
      curProof = nextProof;
      for (const [idx, copyName] of copyBySrcIdx) {
        const moved = renameMap.get(copyName);
        if (moved !== undefined) copyBySrcIdx.set(idx, moved);
      }
    }
    return { plan: curPlan, cols: curCols, facts: curFacts, proof: curProof, rightMap: renameMap, copyBySrcIdx };
  }

  /** Step a shadow `join`/`asofJoin` node and optional post-join `select` projection for inline `{ select }`. */
  #finalizeShadowJoin(
    joinNode: PlanNode,
    rightFrame: LocalFrameImpl,
    shadow: {
      readonly cols: readonly LocalCol[];
      readonly facts: Facts;
      readonly proof: Proof;
      readonly rightMap: ReadonlyMap<string, string>;
      readonly copyBySrcIdx: ReadonlyMap<number, string>;
    },
    leftOutCols: readonly LocalCol[],
    rightKeep: readonly { readonly srcIdx: number; readonly col: LocalCol }[],
    nextCols: readonly LocalCol[],
    nextSteps: readonly LocalStep[],
    hasSelect: boolean,
    makeOuter: boolean,
    suffix: string,
    onKeys: readonly string[],
    statusCol: LocalCol | null = null,
  ): LocalFrame {
    if (!hasSelect) {
      return this.#advance(joinNode, nextCols, nextSteps, [rightFrame], {
        proofs: [this.#proof, shadow.proof],
        inputFacts: [this.#facts, shadow.facts],
      }) as unknown as LocalFrame;
    }
    const frozenJoin = Object.freeze(joinNode);
    const onSet = new Set(onKeys);
    const leftNames = new Set(leftOutCols.map((c) => c.info.name));
    const fullLocalCols: LocalCol[] = [...leftOutCols];
    for (const rc of shadow.cols) {
      if (onSet.has(rc.info.name)) continue;
      const outName = leftNames.has(rc.info.name) ? `${rc.info.name}${suffix}` : rc.info.name;
      fullLocalCols.push(makeOuter ? makeOuterLocalCol(rc, outName) : renameLocalCol(rc, outName));
    }
    if (statusCol) fullLocalCols.push(statusCol);
    const fullColSpecs = Object.freeze(fullLocalCols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
    const once =
      frozenJoin.kind === "join" &&
      ((frozenJoin.validate && frozenJoin.expect !== "1:m") || meets(frozenJoin, shadow.proof, shadow.facts) !== undefined);
    const taken = (name: string): boolean => name in this.#ns;
    const joinFacts = step(frozenJoin, [this.#facts, shadow.facts], taken, once);
    const subFrames = collectSubqueryLocalFrames(frozenJoin);
    const joinProof = prove(
      frozenJoin,
      subFrames.length ? [this.#proof, shadow.proof, ...subFrames.map((s) => s.#proof)] : [this.#proof, shadow.proof],
      [this.#facts, shadow.facts],
      fullColSpecs,
      joinFacts.verb,
      undefined,
      taken,
    );
    if (joinProof.refused) throw joinProof.refused;
    LOCAL_NODE_STATE.set(frozenJoin, { localCols: Object.freeze(fullLocalCols), cols: fullColSpecs, facts: joinFacts, proof: joinProof });

    const projExprs: Named[] = [];
    for (const lc of leftOutCols) {
      projExprs.push(Object.freeze([lc.info.name, Object.freeze({ kind: "col" as const, name: lc.info.name })] as const));
    }
    for (const rk of rightKeep) {
      const origName = rightFrame._cols[rk.srcIdx]!.info.name;
      const shadowName = shadow.copyBySrcIdx.get(rk.srcIdx) ?? shadow.rightMap.get(origName) ?? origName;
      const joinedName = leftNames.has(shadowName) ? `${shadowName}${suffix}` : shadowName;
      projExprs.push(Object.freeze([rk.col.info.name, Object.freeze({ kind: "col" as const, name: joinedName })] as const));
    }
    if (statusCol) {
      projExprs.push(Object.freeze([statusCol.info.name, Object.freeze({ kind: "col" as const, name: statusCol.info.name })] as const));
    }
    const projNode: PlanNode = { kind: "project", source: frozenJoin, mode: "select", exprs: Object.freeze(projExprs) };
    return this.#advance(projNode, nextCols, nextSteps, [rightFrame, ...subFrames], {
      proofs: [joinProof],
      inputFacts: [joinFacts],
    }) as unknown as LocalFrame;
  }

  #applyJoin(rightArg: unknown, options: unknown, forcedHow?: LocalJoinHow): LocalFrame {
    const rightFrame = asLocalFrame(rightArg) ?? (toLocal(rightArg as Table) as unknown as LocalFrameImpl);
    const opts = forcedHow === "cross"
      ? (options === undefined ? {} : given(options, "crossJoin", "where", "suffix", "select"))
      : forcedHow === "left"
        ? given(options, "leftJoin", "on", "where", "suffix", "nullsEqual", "expect", "validate", "knownAt", "recordedAt", "select")
        : forcedHow === "full"
          ? given(options, "fullJoin", "on", "where", "suffix", "nullsEqual", "expect", "validate", "select")
          : forcedHow === "semi"
            ? given(options, "semiJoin", "on", "where", "nullsEqual", "expect", "validate")
            : forcedHow === "anti"
              ? given(options, "antiJoin", "on", "where", "nullsEqual", "expect", "validate")
              : given(options, "join", "on", "how", "where", "suffix", "nullsEqual", "expect", "validate", "knownAt", "recordedAt", "select");
    if (opts["knownAt"] !== undefined && opts["knownAt"] !== "later") fail("E-TYPE", 'join({ knownAt }) only accepts "later".');
    if (opts["recordedAt"] !== undefined && opts["recordedAt"] !== "later") fail("E-TYPE", 'join({ recordedAt }) only accepts "later".');
    const rawHow = forcedHow ?? (opts["how"] === undefined ? "inner" : opts["how"]);
    if (rawHow !== "inner" && rawHow !== "left" && rawHow !== "full" && rawHow !== "semi" && rawHow !== "anti" && rawHow !== "cross") {
      fail("E-TYPE", `join() how must be "inner", "left", "full", "semi", or "anti", got ${JSON.stringify(rawHow)}.`);
    }
    const how: LocalJoinHow = rawHow;
    if ((how === "semi" || how === "anti") && opts["select"] !== undefined) {
      fail("E-TYPE", `join({ how: ${JSON.stringify(how)}, select }) is not supported: ${how} joins return only left-side columns.`);
    }
    const nullsEqual = choice(opts["nullsEqual"] ?? false, "nullsEqual", ...FLAGS) as boolean;
    const expect = (how === "cross" ? "m:m" : choice(opts["expect"] ?? "m:m", "expect", ...CARDINALITIES)) as JoinCardinality;
    const validate = (how === "cross" ? false : choice(opts["validate"] ?? false, "validate", ...FLAGS)) as boolean;
    const suffix = opts["suffix"] === undefined ? "_right" : opts["suffix"];
    if (typeof suffix !== "string") fail("E-TYPE", "join() suffix must be a string.");

    const pairs: (readonly [string, string])[] = [];
    const seenLeft = new Set<string>();
    const seenRight = new Set<string>();
    const fullMergedByLeft = new Map<string, LocalCol>();
    if (how !== "cross") {
      const rawOn = opts["on"];
      const addPair = (l: unknown, r: unknown): void => {
        if (typeof l !== "string" || typeof r !== "string") fail("E-TYPE", "join() on keys must be column names.");
        const lc = this.#has(l);
        const rc = rightFrame.#has(r);
        if (isNonScalarOuterBase(lc.base) || lc.base.kind === "opaque" || isNonScalarOuterBase(rc.base) || rc.base.kind === "opaque") {
          fail("E-CAPABILITY", `Composite join key ${JSON.stringify(l)} is not supported (cast or join on scalar keys).`);
        }
        if (!comparable(lc.rt, rc.rt)) {
          const fix = castOneSide(lc.rt, rc.rt);
          fail(
            "E-TYPE",
            `Join key ${lc.info.name}${lc.info.name === rc.info.name ? "" : ` = ${rc.info.name}`} has incompatible types: ${lc.info.typeText} on the left and ${rc.info.typeText} on the right${fix ? " (S27)" : ""}.`,
            fix ? { suggestion: fix } : {},
          );
        }
        if (seenLeft.has(lc.info.name)) fail("E-DUPCOL", `join() names left key ${JSON.stringify(lc.info.name)} twice.`);
        if (seenRight.has(rc.info.name)) fail("E-DUPCOL", `join() names right key ${JSON.stringify(rc.info.name)} twice.`);
        if (how === "full") {
          const merged = fullKeyType(lc.rt, rc.rt);
          if (typeof merged === "string") fail("E-CAPABILITY", merged);
          const typeText = merged.nullable ? `Nullable(${merged.text})` : merged.text;
          fullMergedByLeft.set(lc.info.name, toLocalCol(Object.freeze({ name: lc.info.name, typeText, dtype: parseDtype(typeText) })));
        }
        seenLeft.add(lc.info.name);
        seenRight.add(rc.info.name);
        pairs.push(Object.freeze([lc.info.name, rc.info.name] as const));
      };

      if (typeof rawOn === "string") {
        addPair(rawOn, rawOn);
      } else if (Array.isArray(rawOn)) {
        for (const k of rawOn) {
          if (typeof k === "string") {
            addPair(k, k);
          } else if (k !== null && typeof k === "object" && !Array.isArray(k)) {
            const entries = plainEntries(k, "join on").filter(([, r]) => r !== undefined);
            if (entries.length === 0) fail("E-TYPE", "join() key map cannot be empty.");
            for (const [l, r] of entries) addPair(l, r);
          } else {
            fail("E-TYPE", "join() on keys must be column names or `{ leftKey: rightKey }` maps.");
          }
        }
      } else if (rawOn !== null && typeof rawOn === "object") {
        for (const [l, r] of plainEntries(rawOn, "join on")) {
          if (r !== undefined) addPair(l, r);
        }
      } else {
        fail("E-TYPE", "join() requires an `on` key column, list of keys, or `{ leftKey: rightKey }` map.");
      }
      if (pairs.length === 0) fail("E-TYPE", "join() requires at least one key in `on`.");
    }

    const kaLater = opts["knownAt"] === "later" ? this.#later(rightFrame, how, "knownAt") : undefined;
    const recLater = opts["recordedAt"] === "later"
      ? this.#later(
          rightFrame,
          how,
          "recordedAt",
          kaLater && this.#facts.roles.knownAt!.column === this.#facts.roles.recordedAt?.column ? kaLater.rt : undefined,
        )
      : undefined;

    const whereNodes: Node[] = [];
    if (opts["where"] !== undefined) {
      if (typeof opts["where"] !== "function") {
        fail("E-TYPE", `${how === "cross" ? "crossJoin" : "join"}({ where }) must be a function (left, right) => predicate.`);
      }
      const lNs = makeNamespace(this.#cols, "left");
      const rNs = makeNamespace(rightFrame._cols, "right");
      runLocalCallback(opts["where"], "where", [lNs, rNs], (made) =>
        this.#criteria(made, whereNodes, false, JOINED, rightFrame._cols),
      );
    }

    const promoteClockCol = (col: LocalCol, rt: RType): LocalCol => {
      if (rt === col.rt) return col;
      const base = rtToBase(rt);
      const text = rt.text || dtypeToText(base);
      const info: ResultColumn = rt.nullable ? makeNullableCol(col.info.name, base, text) : Object.freeze({ name: col.info.name, typeText: text, dtype: base });
      return toLocalColWithRt(info, rt);
    };
    const leftOutCols: LocalCol[] = how === "full"
      ? this.#cols.map((lc) => fullMergedByLeft.get(lc.info.name) ?? makeOuterLocalCol(lc, lc.info.name))
      : this.#cols.map((lc) => {
          let next = lc;
          if (kaLater && lc.info.name === kaLater.pair[0]) next = promoteClockCol(next, kaLater.rt);
          if (recLater && lc.info.name === recLater.pair[0]) next = promoteClockCol(next, recLater.rt);
          return next;
        });
    const laterClocks: LocalLaterClock[] = [];
    if (kaLater) {
      const leftIdx = this.#cols.findIndex((c) => c.info.name === kaLater.pair[0]);
      const rightIdx = rightFrame._cols.findIndex((c) => c.info.name === kaLater.pair[1]);
      laterClocks.push(Object.freeze({ leftIdx, rightIdx, outBase: leftOutCols[leftIdx]!.base }));
    }
    if (recLater) {
      const leftIdx = this.#cols.findIndex((c) => c.info.name === recLater.pair[0]);
      const rightIdx = rightFrame._cols.findIndex((c) => c.info.name === recLater.pair[1]);
      laterClocks.push(Object.freeze({ leftIdx, rightIdx, outBase: leftOutCols[leftIdx]!.base }));
    }

    const leftNames = new Set(leftOutCols.map((c) => c.info.name));
    const nextCols: LocalCol[] = [...leftOutCols];
    const filtering = how === "semi" || how === "anti";
    const rightKeep = !filtering
      ? this.#buildJoinRightKeep(
          rightFrame,
          leftNames,
          seenRight,
          suffix,
          how === "left" || how === "full",
          opts["select"],
          how === "cross" ? "crossJoin" : "join",
          nextCols,
        ).rightKeep
      : [];

    const leftUniqueProved =
      this.#atMostOneRow ||
      this.#proof.unique.some((u) => u.verdict === "proved" && u.keys.every((k) => seenLeft.has(k)));
    const rightUniqueProved =
      atMostOneRow(rightFrame._proof, rightFrame._facts) ||
      rightFrame._proof.unique.some((u) => u.verdict === "proved" && u.keys.every((k) => seenRight.has(k)));

    const step: LocalJoinStep = Object.freeze({
      kind: "join",
      right: rightFrame,
      pairs: Object.freeze(pairs),
      where: Object.freeze(whereNodes),
      how,
      nullsEqual,
      expect,
      validate,
      leftUniqueProved,
      rightUniqueProved,
      laterClocks: Object.freeze(laterClocks),
      leftOutCols: Object.freeze(leftOutCols),
      rightKeep: Object.freeze(rightKeep),
    });

    const hasSelect = opts["select"] !== undefined;
    const shadow = this.#shadowJoinRight(rightFrame, pairs, suffix, filtering, hasSelect, rightKeep);
    const onKeys = Object.freeze(pairs.map(([lk]) => lk));
    const shadowWhere = Object.freeze(whereNodes.map((w) => rewriteShadowRightRefs(w, shadow.rightMap, true)));
    const shadowKnownAt = kaLater
      ? Object.freeze([kaLater.pair[0], shadow.rightMap.get(kaLater.pair[1]) ?? kaLater.pair[1]] as const)
      : undefined;
    const shadowRecordedAt = recLater
      ? Object.freeze([recLater.pair[0], shadow.rightMap.get(recLater.pair[1]) ?? recLater.pair[1]] as const)
      : undefined;
    const joinNode: PlanNode = {
      kind: "join",
      how,
      left: this.#plan,
      right: shadow.plan,
      on: onKeys,
      where: shadowWhere,
      nullsEqual,
      expect,
      validate,
      rightSuffix: suffix,
      ...(shadowKnownAt ? { knownAt: shadowKnownAt } : {}),
      ...(shadowRecordedAt ? { recordedAt: shadowRecordedAt } : {}),
    };
    return this.#finalizeShadowJoin(
      joinNode,
      rightFrame,
      shadow,
      leftOutCols,
      rightKeep,
      filtering ? this.#cols : nextCols,
      [...this.#steps, step],
      hasSelect,
      how === "left" || how === "full",
      suffix,
      onKeys,
    );
  }

  join(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options);
  }

  leftJoin(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options, "left");
  }

  fullJoin(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options, "full");
  }

  crossJoin(right: unknown, options?: unknown): LocalFrame {
    return this.#applyJoin(right, options, "cross");
  }

  semiJoin(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options, "semi");
  }

  antiJoin(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options, "anti");
  }

  joinLocal(localData: unknown, on: unknown, options?: unknown): LocalFrame {
    return dispatchJoinLocal(this, localData, on, options, (data, opts) => {
      const existing = asLocalFrame(data);
      const checked = resolveLocalJoinInput(data, opts, existing);
      if (existing) return existing;
      if (checked !== undefined) return toLocal(checked as Table) as unknown as LocalFrameImpl;
      return Array.isArray(data) && opts["schema"] !== undefined
        ? (toLocal(data, opts["schema"] as SchemaSpec) as unknown as LocalFrameImpl)
        : (toLocal(data as Table) as unknown as LocalFrameImpl);
    }) as LocalFrame;
  }

  asofJoin(rightArg: unknown, options?: unknown): LocalFrame {
    const rightFrame = asLocalFrame(rightArg) ?? (toLocal(rightArg as Table) as unknown as LocalFrameImpl);
    const opts = given(options, "asofJoin", "on", "time", "how", "direction", "allowExact", "tolerance", "tieBreak", "validateMatch", "recordedAt", "suffix", "select");
    const how = choice(opts["how"] ?? "left", "how", ...ASOF_JOINS) as "left" | "inner";
    const direction = choice(opts["direction"] ?? "backward", "direction", ...DIRECTIONS) as "backward" | "forward";
    const allowExact = choice(opts["allowExact"] ?? true, "allowExact", ...FLAGS) as boolean;
    const toleranceDur = opts["tolerance"] === undefined ? null : fixedDuration(opts["tolerance"]);
    const tolerance = toleranceDur === null ? null : BigInt(toleranceDur.ns);
    const suffix = opts["suffix"] === undefined ? "_right" : opts["suffix"];
    if (typeof suffix !== "string") fail("E-TYPE", "asofJoin() suffix must be a string.");

    const pairs: (readonly [string, string])[] = [];
    const seenLeft = new Set<string>();
    const seenRight = new Set<string>();
    const addPair = (l: unknown, r: unknown): void => {
      if (typeof l !== "string" || typeof r !== "string") fail("E-TYPE", "asofJoin() on keys must be column names.");
      const lc = this.#has(l);
      const rc = rightFrame.#has(r);
      if (isNonScalarOuterBase(lc.base) || lc.base.kind === "opaque" || isNonScalarOuterBase(rc.base) || rc.base.kind === "opaque") {
        fail("E-CAPABILITY", `Composite join key ${JSON.stringify(l)} is not supported (cast or join on scalar keys).`);
      }
      if (!comparable(lc.rt, rc.rt)) {
        const fix = castOneSide(lc.rt, rc.rt);
        fail("E-TYPE", `Join key ${lc.info.name}${lc.info.name === rc.info.name ? "" : ` = ${rc.info.name}`} has incompatible types: ${lc.info.typeText} on the left and ${rc.info.typeText} on the right${fix ? " (S27)" : ""}.`, fix ? { suggestion: fix } : {});
      }
      if (seenLeft.has(lc.info.name)) fail("E-DUPCOL", `asofJoin() names left key ${JSON.stringify(lc.info.name)} twice.`);
      if (seenRight.has(rc.info.name)) fail("E-DUPCOL", `asofJoin() names right key ${JSON.stringify(rc.info.name)} twice.`);
      seenLeft.add(lc.info.name);
      seenRight.add(rc.info.name);
      pairs.push(Object.freeze([lc.info.name, rc.info.name] as const));
    };
    const rawOn = opts["on"];
    if (rawOn !== undefined) {
      if (typeof rawOn === "string") {
        addPair(rawOn, rawOn);
      } else if (Array.isArray(rawOn)) {
        for (const item of rawOn) {
          if (typeof item === "string") {
            addPair(item, item);
          } else if (item !== null && typeof item === "object" && !Array.isArray(item)) {
            const entries = plainEntries(item, "asofJoin on").filter(([, r]) => r !== undefined);
            if (entries.length === 0) fail("E-TYPE", "asofJoin() key map cannot be empty.");
            for (const [l, r] of entries) addPair(l, r);
          } else {
            fail("E-TYPE", "asofJoin() on keys must be column names or `{ leftKey: rightKey }` maps.");
          }
        }
      } else if (rawOn !== null && typeof rawOn === "object") {
        const entries = plainEntries(rawOn, "asofJoin on").filter(([, r]) => r !== undefined);
        if (entries.length === 0) fail("E-TYPE", "asofJoin() key map cannot be empty.");
        for (const [l, r] of entries) addPair(l, r);
      } else {
        fail("E-TYPE", "asofJoin() on keys must be column names or `{ leftKey: rightKey }` maps.");
      }
    }

    let leftTimeArg: unknown;
    let rightTimeArg: unknown;
    const rawTimeOpt = opts["time"];
    if (rawTimeOpt === undefined) {
      const lRole = this.#facts.roles.eventTime;
      const rRole = rightFrame.#facts.roles.eventTime;
      if (lRole === undefined || rRole === undefined) {
        const which =
          lRole === undefined && rRole === undefined
            ? "neither the left nor the right frame has an eventTime role"
            : lRole === undefined
              ? "the left frame has no eventTime role"
              : "the right frame has no eventTime role";
        const notes: string[] = [];
        if (lRole === undefined) {
          const ln = roleDropNote(this.#facts, ["eventTime"]);
          if (ln) notes.push(`left: ${ln}`);
        }
        if (rRole === undefined) {
          const rn = roleDropNote(rightFrame.#facts, ["eventTime"]);
          if (rn) notes.push(`right: ${rn}`);
        }
        return fail("E-ROLE", `asofJoin() requires time columns on both sides, but no { time } option was passed and ${which}${notes.length ? ` (${notes.join("; ")})` : ""}.`, {
          suggestion: 'Pass time: "col" or time: [leftCol, rightCol], or declare eventTime on both frames with withRoles({ eventTime: column }).',
        });
      }
      leftTimeArg = lRole;
      rightTimeArg = rRole;
    } else if (typeof rawTimeOpt === "string") {
      leftTimeArg = rawTimeOpt;
      rightTimeArg = rawTimeOpt;
    } else if (Array.isArray(rawTimeOpt) && rawTimeOpt.length === 2) {
      [leftTimeArg, rightTimeArg] = rawTimeOpt;
    } else {
      return fail("E-TYPE", 'asofJoin() requires time: "col" or [leftCol, rightCol] with comparable date or time columns (S20).');
    }
    const [lTimeCol, rTimeCol] = [this.#has(leftTimeArg), rightFrame.#has(rightTimeArg)];
    if (!/time|date|any/.test(lTimeCol.rt.kind) || !comparable(lTimeCol.rt, rTimeCol.rt)) {
      return fail("E-TYPE", 'asofJoin() requires time: "col" or [leftCol, rightCol] with comparable date or time columns (S20).');
    }

    // Role- and proof-defaulted tieBreak when omitted (decision 0189, L-07, matching Frame.asofJoin).
    let resolvedTieBreak: unknown = opts["tieBreak"];
    if (resolvedTieBreak === undefined) {
      const rr = rightFrame.#facts.roles;
      const rCoverCols = new Set([...seenRight, rTimeCol.info.name, ...rightFrame.#facts.pinned]);
      const rightProvedUnique = rightFrame.#proof.unique.some((u) => u.verdict === "proved" && u.keys.every((k) => rCoverCols.has(k)));
      if (rightProvedUnique) {
        resolvedTieBreak = "unique";
      } else if (rr.tieBreakSeq !== undefined) {
        resolvedTieBreak = rr.tieBreakSeq;
      } else if (
        rr.uniqueOrder === true &&
        !rightFrame.#facts.inferred.has("uniqueOrder") &&
        rr.eventTime === rTimeCol.info.name &&
        (rr.entityKeys ?? []).every((k) => seenRight.has(k) || rightFrame.#facts.pinned.has(k))
      ) {
        resolvedTieBreak = "unique";
      } else if (
        rr.uniqueKeys === true &&
        !rightFrame.#facts.inferred.has("uniqueKeys") &&
        (rr.entityKeys?.length ?? 0) > 0 &&
        rr.entityKeys!.every((k) => seenRight.has(k) || rightFrame.#facts.pinned.has(k))
      ) {
        resolvedTieBreak = "unique";
      } else {
        fail("E-TYPE", "asofJoin() requires tieBreak (or a right frame with proved uniqueness, tieBreakSeq, or matching uniqueOrder role).", {
          suggestion: 'Pass tieBreak: "col" or "unique", or declare tieBreakSeq / uniqueOrder on the right frame.',
        });
      }
    }

    let tieBreak: "unique" | readonly SortKey[];
    if (resolvedTieBreak === "unique") {
      tieBreak = "unique";
    } else {
      const rawTb = list(resolvedTieBreak);
      if (rawTb.length === 0) fail("E-TYPE", "tieBreak needs at least one column.");
      const tbSeen = new Set<string>();
      tieBreak = Object.freeze(
        rawTb.map((item) => {
          const spec = item !== null && typeof item === "object" && !isEx(item) ? (item as { by?: unknown; collate?: unknown }) : undefined;
          const k = sortKey(item, (by) => {
            if (typeof by !== "string") {
              fail("E-TYPE", "asofJoin() tieBreak entries must be right-side column names or sort-key specs.");
            }
            const col = rightFrame.#has(by);
            if (tbSeen.has(col.info.name)) fail("E-DUPCOL", `tieBreak names ${JSON.stringify(col.info.name)} twice.`);
            tbSeen.add(col.info.name);
            if (spec?.collate !== undefined && col.rt.kind !== "string" && col.rt.kind !== "any") {
              fail("E-TYPE", `collate (${JSON.stringify(spec.collate)}) requires a String sort key, not ${col.rt.text || col.rt.kind} (S19).`);
            }
            return rightFrame.#ns[col.info.name]!.node;
          });
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          return k;
        }),
      );
    }

    let validate: { readonly valid: Node; readonly statusAs: string } | null = null;
    if (opts["validateMatch"] !== undefined) {
      const vm = given(opts["validateMatch"], "validateMatch", "valid", "as");
      if (typeof vm["valid"] !== "function") fail("E-TYPE", "validateMatch.valid must return a single boolean predicate.");
      const validNode = runLocalCallback(vm["valid"], "validateMatch", [rightFrame.#ns], (rawValid) => {
        if (Array.isArray(rawValid) ? rawValid.length !== 1 : rawValid === undefined) {
          fail("E-TYPE", "validateMatch.valid must return a single boolean predicate.");
        }
        const validItem = Array.isArray(rawValid) ? rawValid[0] : rawValid;
        const validEx = assertRow(resolveDeferred(validItem, rightFrame.#ns), "A predicate");
        if (validEx.rt.kind !== "bool" && validEx.rt.kind !== "any") {
          fail("E-TYPE", "validateMatch.valid must return a single boolean predicate.");
        }
        const node = closed(validEx.node, "A predicate");
        validateNode(node, false, true, undefined, true);
        return node;
      });
      validate = Object.freeze({ valid: validNode, statusAs: userName(vm["as"], "validateMatch") });
    }

    let recordedAt: LocalAsofStep["recordedAt"] = null;
    let planRecordedAt: Extract<PlanNode, { kind: "asofJoin" }>["recordedAt"];
    if (opts["recordedAt"] !== undefined) {
      const rawRec = opts["recordedAt"];
      if (Array.isArray(rawRec)) {
        if (rawRec.length !== 2) fail("E-TYPE", "asofJoin() recordedAt tuple must be [leftCol, rightCol].");
        const [lRec, rRec] = [this.#has(rawRec[0]), rightFrame.#has(rawRec[1])];
        if (!/time|date|any/.test(lRec.rt.kind) || !comparable(lRec.rt, rRec.rt)) {
          return fail("E-TYPE", "asofJoin() recordedAt requires comparable date or time columns.");
        }
        recordedAt = Object.freeze({ kind: "pair", left: lRec.info.name, right: rRec.info.name, allowExact: true });
        planRecordedAt = Object.freeze({ left: lRec.info.name, right: rRec.info.name, allowExact: true });
      } else if (typeof rawRec === "object" && rawRec !== null) {
        const spec = given(rawRec, "asofJoin recordedAt", "left", "right", "cutoff", "allowExact");
        const allowExactRec = choice(spec["allowExact"] ?? true, "recordedAt.allowExact", ...FLAGS) as boolean;
        const hasLeft = spec["left"] !== undefined;
        const hasCutoff = spec["cutoff"] !== undefined;
        if (hasLeft === hasCutoff) fail("E-TYPE", "asofJoin() recordedAt must specify either left or cutoff, not both.");
        const rRec = rightFrame.#has(spec["right"]);
        if (!/time|date|any/.test(rRec.rt.kind)) {
          fail("E-TYPE", `asofJoin() recordedAt column ${JSON.stringify(rRec.info.name)} must be a date or time column, not ${rRec.info.typeText}.`);
        }
        if (hasLeft) {
          const lRec = this.#has(spec["left"]);
          if (!/time|date|any/.test(lRec.rt.kind) || !comparable(lRec.rt, rRec.rt)) {
            return fail("E-TYPE", "asofJoin() recordedAt requires comparable date or time columns.");
          }
          recordedAt = Object.freeze({ kind: "pair", left: lRec.info.name, right: rRec.info.name, allowExact: allowExactRec });
          planRecordedAt = Object.freeze({ left: lRec.info.name, right: rRec.info.name, allowExact: allowExactRec });
        } else {
          if (spec["cutoff"] === null || spec["cutoff"] === undefined) {
            fail("E-TYPE", "asofJoin() recordedAt cutoff cannot be null or undefined.");
          }
          if (spec["cutoff"] instanceof Placeholder && !spec["cutoff"].required) {
            fail("E-PARAM", `Optional parameter ${JSON.stringify(spec["cutoff"].name)} can only be used inside a filter predicate that can be omitted (S26).`);
          }
          const cutoffTarget =
            spec["cutoff"] instanceof Ex || spec["cutoff"] instanceof Placeholder || rRec.rt.kind !== "any"
              ? spec["cutoff"]
              : typeof spec["cutoff"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(spec["cutoff"])
                ? new Ex(lit(spec["cutoff"], t.Date.rt), "row", t.Date.rt)
                : new Ex(lit(spec["cutoff"], INSTANT), "row", INSTANT);
          const rRecEx = rightFrame.#ns[rRec.info.name]!;
          const cmp = allowExactRec ? rRecEx.le(cutoffTarget) : rRecEx.lt(cutoffTarget);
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
          validateNode(cutoffNode, false, false);
          const pred = Object.freeze({
            kind: "bin" as const,
            op: allowExactRec ? ("LTE" as const) : ("LT" as const),
            lhs: Object.freeze({ kind: "col" as const, name: rRec.info.name }),
            rhs: cutoffNode,
          });
          recordedAt = Object.freeze({ kind: "cutoff", pred });
          planRecordedAt = Object.freeze({ right: rRec.info.name, cutoff: cutoffNode, allowExact: allowExactRec });
        }
      } else {
        fail("E-TYPE", "asofJoin() recordedAt must be [leftCol, rightCol], { left, right, allowExact? }, or { right, cutoff, allowExact? }.");
      }
    }

    const leftOutCols: LocalCol[] = [...this.#cols];
    const leftNames = new Set(leftOutCols.map((c) => c.info.name));
    const nextCols: LocalCol[] = [...leftOutCols];
    const { rightKeep, outNames } = this.#buildJoinRightKeep(
      rightFrame,
      leftNames,
      seenRight,
      suffix,
      how === "left",
      opts["select"],
      "asofJoin",
      nextCols,
    );

    let statusCol: LocalCol | null = null;
    if (validate) {
      if (outNames.has(validate.statusAs)) fail("E-DUPCOL", `Duplicate output column name ${JSON.stringify(validate.statusAs)}.`);
      const typeText = "Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)";
      statusCol = toLocalCol(Object.freeze({ name: validate.statusAs, typeText, dtype: parseDtype(typeText) }));
      nextCols.push(statusCol);
    }

    const step: LocalAsofStep = Object.freeze({
      kind: "asofJoin",
      right: rightFrame,
      pairs: Object.freeze(pairs),
      leftTime: lTimeCol.info.name,
      rightTime: rTimeCol.info.name,
      how,
      direction,
      allowExact,
      tolerance,
      tieBreak,
      validate,
      recordedAt,
      leftOutCols: Object.freeze(leftOutCols),
      rightKeep: Object.freeze(rightKeep),
      statusCol,
    });

    const hasSelect = opts["select"] !== undefined;
    const shadow = this.#shadowJoinRight(rightFrame, pairs, suffix, false, hasSelect, rightKeep);
    const onKeys = Object.freeze(pairs.map(([lk]) => lk));
    const shadowTime = Object.freeze([lTimeCol.info.name, shadow.rightMap.get(rTimeCol.info.name) ?? rTimeCol.info.name] as const);
    const shadowTieBreak: "unique" | readonly SortKey[] =
      tieBreak === "unique"
        ? "unique"
        : Object.freeze(tieBreak.map((k) => Object.freeze({ ...k, expr: rewriteShadowRightRefs(k.expr, shadow.rightMap, false) })));
    const shadowValidate = validate
      ? Object.freeze({ valid: rewriteShadowRightRefs(validate.valid, shadow.rightMap, false), statusAs: validate.statusAs })
      : null;
    const shadowRec = planRecordedAt
      ? "cutoff" in planRecordedAt
        ? Object.freeze({ ...planRecordedAt, right: shadow.rightMap.get(planRecordedAt.right) ?? planRecordedAt.right })
        : Object.freeze({ ...planRecordedAt, right: shadow.rightMap.get(planRecordedAt.right) ?? planRecordedAt.right })
      : undefined;
    const asofNode: PlanNode = {
      kind: "asofJoin",
      how,
      left: this.#plan,
      right: shadow.plan,
      on: onKeys,
      time: shadowTime,
      direction,
      allowExact,
      tolerance: toleranceDur,
      tieBreak: shadowTieBreak,
      validate: shadowValidate,
      ...(shadowRec ? { recordedAt: shadowRec } : {}),
      rightSuffix: suffix,
    };
    return this.#finalizeShadowJoin(
      asofNode,
      rightFrame,
      shadow,
      leftOutCols,
      rightKeep,
      nextCols,
      [...this.#steps, step],
      hasSelect,
      how === "left",
      suffix,
      onKeys,
      statusCol,
    );
  }

  union(...others: readonly unknown[]): LocalFrame {
    if (others.length === 0) return this as unknown as LocalFrame;
    const frames: LocalFrameImpl[] = [];
    for (const other of others) {
      const f = asLocalFrame(other) ?? (toLocal(other as Table) as unknown as LocalFrameImpl);
      if (f._cols.length !== this.#cols.length) {
        fail("E-TYPE", "union() requires frames with matching schemas (same column names, types, and nullability).");
      }
      for (const col of this.#cols) {
        const match = f._cols.find((c) => c.info.name === col.info.name);
        if (!match || match.rt.text !== col.rt.text || match.rt.nullable !== col.rt.nullable) {
          fail("E-TYPE", "union() requires frames with matching schemas (same column names, types, and nullability).");
        }
      }
      frames.push(f);
    }
    return this.#advance(
      { kind: "union", inputs: Object.freeze([this.#plan, ...frames.map((f) => f._plan)]) },
      this.#cols,
      [...this.#steps, { kind: "union", others: Object.freeze(frames) }],
      frames,
    ) as unknown as LocalFrame;
  }

  unionByName(...args: readonly unknown[]): LocalFrame {
    let allowMissing = true;
    let rest = args;
    if (args.length > 0) {
      const last = args[args.length - 1];
      if (
        last !== null &&
        typeof last === "object" &&
        !Array.isArray(last) &&
        !asLocalFrame(last) &&
        !(last instanceof TableImpl) &&
        !(typeof (last as { col?: unknown }).col === "function" && "numRows" in last)
      ) {
        const opts = given(last, "unionByName", "allowMissing");
        if (opts["allowMissing"] !== undefined) allowMissing = choice(opts["allowMissing"], "allowMissing", ...FLAGS) as boolean;
        rest = args.slice(0, -1);
      }
    }
    if (rest.length === 0) return this as unknown as LocalFrame;
    const frames: LocalFrameImpl[] = rest.map((other) =>
      asLocalFrame(other) ?? (toLocal(other as Table) as unknown as LocalFrameImpl),
    );
    const resolved = resolveUnionSchema(
      [this, ...frames].map((f) => f._cols.map((c) => ({ name: c.info.name, rt: c.rt }))),
      allowMissing,
    );
    const outCols: LocalCol[] = resolved.map((col) => {
      const typeText = col.rt.text
        ? (col.rt.nullable ? `Nullable(${col.rt.text})` : col.rt.text)
        : fail("E-TYPE", `unionByName() cannot determine concrete type for column ${JSON.stringify(col.name)}.`);
      return toLocalCol(Object.freeze({ name: col.name, typeText, dtype: parseDtype(typeText) }));
    });
    return this.#advance(
      {
        kind: "union",
        inputs: Object.freeze([this.#plan, ...frames.map((f) => f._plan)]),
        byName: true,
        ...(allowMissing ? {} : { allowMissing: false }),
      },
      outCols,
      [...this.#steps, { kind: "union", others: Object.freeze(frames), byName: true, ...(allowMissing ? {} : { allowMissing: false }), outCols: Object.freeze(outCols) }],
      frames,
    ) as unknown as LocalFrame;
  }

  dedup(...args: readonly unknown[]): LocalFrame {
    if (args.length === 0) fail("E-TYPE", "dedup() needs at least one column.");
    let rest = args;
    let opts: Record<string, unknown> = {};
    if (args.length >= 2) {
      const last = args[args.length - 1];
      if (last === undefined) {
        rest = args.slice(0, -1);
      } else if (last !== null && typeof last === "object" && !Array.isArray(last) && !isEx(last) && !(last instanceof Placeholder)) {
        opts = given(last, "dedup", "orderBy", "tieBreak");
        rest = args.slice(0, -1);
      }
    }
    const raw = rest.length === 1 && Array.isArray(rest[0]) ? rest[0] : rest;
    if (raw.length === 0) fail("E-TYPE", "dedup() needs at least one column.");
    const names: string[] = [];
    const seen = new Set<string>();
    for (const one of raw) {
      if (typeof one !== "string") fail("E-TYPE", "dedup() keys must be column names.");
      const col = this.#has(one);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `dedup() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      names.push(col.info.name);
    }
    if (opts["tieBreak"] !== undefined && opts["orderBy"] === undefined) {
      fail("E-TYPE", "dedup({ tieBreak }) requires orderBy.", {
        suggestion: 'Pass { orderBy, tieBreak } (e.g. dedup("id", { orderBy: desc("ts"), tieBreak: desc("seq") })), or pass all sort keys in { orderBy }.',
      });
    }
    if (opts["orderBy"] !== undefined) {
      const expandSort = (rawSort: unknown, label: string): unknown[] => {
        const flat = typeof rawSort === "function"
          ? runLocalCallback(rawSort, "dedup", [this.#ns], (made) => (Array.isArray(made) ? made : [made]))
          : Array.isArray(rawSort)
            ? rawSort
            : [rawSort];
        if (flat.length === 0) fail("E-TYPE", `dedup() ${label} requires at least one sort key.`);
        return flat;
      };
      const sortItems = expandSort(opts["orderBy"], "orderBy");
      if (opts["tieBreak"] !== undefined) sortItems.push(...expandSort(opts["tieBreak"], "tieBreak"));
      return (this.sortBy(...sortItems) as unknown as LocalFrameImpl).limitBy(1, { by: names });
    }
    return this.limitBy(1, { by: names });
  }

  latestBy(options?: unknown): LocalFrame {
    const opts = given(options, "latestBy", "key", "orderBy");
    let rawKey: readonly unknown[];
    if (opts["key"] !== undefined) {
      rawKey = list(opts["key"]);
      if (rawKey.length === 0) fail("E-TYPE", "latestBy() requires at least one key column.");
    } else {
      const roleKeys = this.#facts.roles.entityKeys;
      if (!roleKeys || roleKeys.length === 0) {
        const why = roleDropNote(this.#facts, ["entityKeys"]);
        return fail("E-ROLE", `latestBy() requires a key column, but no { key } option was passed and the frame has no entityKeys role${why ? ` (${why})` : ""}.`, {
          suggestion: "Pass { key }, or declare the entityKeys role with withRoles({ entityKeys: [...] }).",
        });
      }
      rawKey = roleKeys;
    }
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const k of rawKey) {
      if (typeof k !== "string") fail("E-TYPE", `latestBy() keys must be column names, not ${typeof k}.`);
      const col = this.#has(k);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `latestBy() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      keys.push(col.info.name);
    }
    const scope: FormulaScope = this.#ns;
    const parseKey = (key: unknown): SortKey => {
      const k = sortKey(key, (by) =>
        typeof by === "string"
          ? this.#ns[this.#has(by).info.name]!.node
          : closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key"),
      "first");
      if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
      validateNode(k.expr, false, false);
      return k;
    };
    let parsed: SortKey[];
    if (opts["orderBy"] !== undefined) {
      const rawOrder = list(opts["orderBy"]);
      parsed = rawOrder.map((rawKeyItem) =>
        typeof rawKeyItem === "function"
          ? runLocalCallback(rawKeyItem, "latestBy", [this.#ns], parseKey)
          : parseKey(rawKeyItem),
      );
      if (parsed.length === 0) fail("E-TYPE", "latestBy() requires at least one orderBy key.");
    } else {
      const { eventTime, tieBreakSeq } = this.#facts.roles;
      if (eventTime === undefined) {
        const why = roleDropNote(this.#facts, ["eventTime"]);
        return fail("E-ROLE", `latestBy() requires an orderBy key, but no { orderBy } option was passed and the frame has no eventTime role${why ? ` (${why})` : ""}.`, {
          suggestion: "Pass { orderBy }, or declare the eventTime role with withRoles({ eventTime: column }).",
        });
      }
      const defaultOrderCols = tieBreakSeq !== undefined && tieBreakSeq !== eventTime ? [eventTime, tieBreakSeq] : [eventTime];
      parsed = defaultOrderCols.map((col) => parseKey(col));
    }
    const frozenOrder = Object.freeze(parsed);
    return this.#advance(
      { kind: "latestBy", source: this.#plan, key: Object.freeze(keys.map((k) => this.#ns[k]!.node)), orderBy: frozenOrder },
      this.#cols,
      [...this.#steps, { kind: "latestBy", key: Object.freeze(keys), orderBy: frozenOrder }],
    ) as unknown as LocalFrame;
  }

  expect(...args: unknown[]): LocalFrame {
    const { specs, options } = parseExpectArgs(args);
    if (options?.check && options.assume) fail("E-TYPE", "expect takes check or assume, not both.");
    const atLeast = options?.check ? "checked" : options?.assume ? "assumed" : "proved";
    const colNames = (raw: unknown, what: string, min = 1): readonly Ident[] => {
      const items = list(raw);
      if (items.length < min) fail("E-TYPE", `${what} needs at least one column.`);
      const seen = new Set<string>();
      const out: Ident[] = [];
      for (const item of items) {
        if (typeof item !== "string") fail("E-TYPE", `${what} takes column names, not ${typeof item}.`);
        const col = this.#has(item);
        if (seen.has(col.info.name)) fail("E-DUPCOL", `${what} names ${JSON.stringify(col.info.name)} twice.`);
        seen.add(col.info.name);
        out.push(ident(col.info.name));
      }
      return Object.freeze(out);
    };
    const statedList: LawRequirement[] = [];
    for (const spec of specs) {
      const givenLaw = (spec as { law?: Record<string, unknown> } | null | undefined)?.law;
      const kind = choice(givenLaw?.["kind"], "Law kind in expect()", "unique", "notNull", "causal", "between", "in", "matches");
      let law: Law;
      if (kind === "causal") {
        let allowLookahead: readonly Ident[] | undefined;
        let recordedAsOf: Ident | undefined;
        let vintagePolicy: "allowBackfill" | undefined;
        if (givenLaw?.["allowLookahead"] !== undefined) {
          if (!Array.isArray(givenLaw["allowLookahead"])) fail("E-TYPE", "law.causal allowLookahead must be an array of column names.");
          const cols = colNames(givenLaw["allowLookahead"], "law.causal allowLookahead", 0);
          if (cols.length) allowLookahead = Object.freeze([...cols].sort());
        }
        if (givenLaw?.["recordedAsOf"] !== undefined) {
          const recCol = this.#has(givenLaw["recordedAsOf"]);
          if (!/time|date|any/.test(recCol.rt.kind)) {
            fail("E-TYPE", `law.causal recordedAsOf column ${JSON.stringify(recCol.info.name)} must be a date or time column, not ${recCol.rt.text || recCol.rt.kind}.`);
          }
          recordedAsOf = ident(recCol.info.name);
        }
        if (givenLaw?.["vintagePolicy"] !== undefined) {
          const vp = choice(givenLaw["vintagePolicy"], "law.causal vintagePolicy", "strict", "allowBackfill");
          if (vp === "allowBackfill") vintagePolicy = vp;
        }
        law = Object.freeze({
          kind,
          granularity: choice(givenLaw!["granularity"], "granularity", ...GRANULARITIES) as "time" | "sequence",
          ...(allowLookahead ? { allowLookahead } : {}),
          ...(recordedAsOf !== undefined ? { recordedAsOf } : {}),
          ...(vintagePolicy !== undefined ? { vintagePolicy } : {}),
        });
      } else if (kind === "unique") {
        law = Object.freeze({ kind, keys: colNames(givenLaw!["keys"], "law.unique") });
      } else if (kind === "notNull") {
        law = Object.freeze({ kind, columns: colNames(givenLaw!["columns"], "law.notNull") });
      } else if (kind === "between") {
        const col = this.#has(typeof givenLaw?.["column"] === "string" ? givenLaw["column"] : "");
        if (col.rt.kind !== "any" && !/^(int|float|decimal|date|time|string)$/.test(col.rt.kind)) {
          fail("E-TYPE", `law.between(${JSON.stringify(col.info.name)}) requires an ordered scalar column (Int, Float, Decimal, Date, DateTime, or String), not ${col.rt.text || col.rt.kind}.`);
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
              fail("E-TYPE", `law.between ${side} bound ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.info.name)} (${col.rt.text || col.rt.kind}).`);
            }
            return n;
          }
          if (typeof raw === "string") {
            if (col.rt.kind !== "any" && boundValFromLaw(raw, col.rt) === undefined) {
              fail("E-TYPE", `law.between ${side} bound ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.info.name)} (${col.rt.text || col.rt.kind}).`);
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
        law = Object.freeze({
          kind,
          column: ident(col.info.name),
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
          ...(minExclusive ? { minExclusive: true } : {}),
          ...(maxExclusive ? { maxExclusive: true } : {}),
        });
      } else if (kind === "in") {
        const col = this.#has(typeof givenLaw?.["column"] === "string" ? givenLaw["column"] : "");
        if (col.rt.kind !== "any" && !SCALAR_LIT.test(col.rt.kind)) {
          fail("E-TYPE", `law.in(${JSON.stringify(col.info.name)}) requires a scalar column, not ${col.rt.text || col.rt.kind}.`);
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
              fail("E-TYPE", `law.in value ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.info.name)} (${col.rt.text || col.rt.kind}).`);
            }
            normVals.push(n);
          } else if (typeof raw === "string") {
            if (col.rt.kind === "enum" && col.rt.labels && !col.rt.labels.includes(raw)) {
              fail("E-VALUE", `law.in value ${JSON.stringify(raw)} is not a member of ${col.rt.text}.`);
            }
            if (col.rt.kind === "uuid" || col.rt.kind === "ip") {
              canonical(raw, col.rt, `law.in(${JSON.stringify(col.info.name)})`);
            }
            if (col.rt.kind !== "any" && boundValFromLaw(raw, col.rt) === undefined) {
              fail("E-TYPE", `law.in value ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.info.name)} (${col.rt.text || col.rt.kind}).`);
            }
            normVals.push(raw);
          } else if (typeof raw === "boolean") {
            if (col.rt.kind !== "any" && boundValFromLaw(raw, col.rt) === undefined) {
              fail("E-TYPE", `law.in value ${JSON.stringify(raw)} is incompatible with column ${JSON.stringify(col.info.name)} (${col.rt.text || col.rt.kind}).`);
            }
            normVals.push(raw);
          } else {
            fail("E-TYPE", "law.in values must be finite numbers, strings, or booleans.");
          }
        }
        law = Object.freeze({ kind, column: ident(col.info.name), values: Object.freeze(normVals) });
      } else {
        const col = this.#has(typeof givenLaw?.["column"] === "string" ? givenLaw["column"] : "");
        if (col.rt.kind !== "any" && col.rt.kind !== "string") {
          fail("E-TYPE", `law.matches(${JSON.stringify(col.info.name)}) requires a String column, not ${col.rt.text || col.rt.kind}.`);
        }
        const pattern = givenLaw!["pattern"];
        if (typeof pattern !== "string") fail("E-TYPE", "law.matches pattern must be a string.");
        law = Object.freeze({ kind, column: ident(col.info.name), pattern });
      }
      statedList.push(Object.freeze({ law, atLeast }));
    }
    const planNode: PlanNode = Object.freeze({ kind: "expect", source: this.#plan, laws: Object.freeze(statedList) });
    const nextFacts = step(planNode, [this.#facts]);
    const causalCheck = statedList.some((r) => r.law.kind === "causal")
      ? (law: Extract<Law, { kind: "causal" }>) => {
          const norm = normalizeLocalPlan(this.#plan);
          return checkCausalPlan(norm.root, norm.scanInfo, {
            granularity: law.granularity,
            ...(law.allowLookahead ? { allowLookahead: law.allowLookahead } : {}),
            ...(law.recordedAsOf !== undefined ? { recordedAsOf: law.recordedAsOf } : {}),
            ...(law.vintagePolicy !== undefined ? { vintagePolicy: law.vintagePolicy } : {}),
          }).certificate;
        }
      : undefined;
    const nextProof = prove(planNode, [this.#proof], [this.#facts], this.cols, nextFacts.verb, causalCheck);
    if (nextProof.refused) throw nextProof.refused;
    const pendingLaws = nextProof.laws.slice(this.#proof.laws.length).filter((l) => l.pending).map((l) => l.law);
    const nextSteps = pendingLaws.length ? [...this.#steps, { kind: "expect" as const, laws: Object.freeze(pendingLaws) }] : this.#steps;
    return new LocalFrameImpl(
      this.#source,
      this.#cols,
      nextSteps,
      planNode,
      nextFacts,
      nextProof,
      this.#bindings,
      atMostOneRow(nextProof, nextFacts),
      this.#nowNs,
      this.#ns,
      this.#groupOrigin,
    ) as unknown as LocalFrame;
  }

  withRoles(roles: unknown): LocalFrame {
    const read = readRoles(roles);
    if (this.#cols.length > 0) {
      const colNames = this.#cols.map((c) => c.info.name);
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
    const nextCols = applyLocalHints(this.#cols, read.dimensions, read.identifiers);
    const made = this.#advance(
      { kind: "annotate", source: this.#plan, roles: read },
      nextCols,
      this.#steps,
      [],
      { groupOrigin: this.#groupOrigin },
    );
    const why = incoherent(made.#facts.roles);
    return (
      why
        ? fail("E-TYPE", `Inconsistent roles: ${why}.`, {
            suggestion: why.startsWith("uniqueKeys")
              ? "Declare an entityKeys role alongside uniqueKeys: true."
              : "Declare an eventTime role alongside it.",
          })
        : made
    ) as unknown as LocalFrame;
  }

  roles(): FrameRoles {
    return report(this.#facts);
  }

  bind(values: unknown): LocalFrame {
    const next = new Map(this.#bindings);
    for (const [name, value] of plainEntries(values, "bind")) next.set(name, value);
    const origin: LocalGroupOrigin | undefined = this.#groupOrigin
      ? Object.freeze({
          ...this.#groupOrigin,
          preAgg: this.#groupOrigin.preAgg.bind(values) as unknown as LocalFrameImpl,
          ...(this.#groupOrigin.detail ? { detail: this.#groupOrigin.detail.bind(values) as unknown as LocalFrameImpl } : {}),
        })
      : undefined;
    return new LocalFrameImpl(
      this.#source,
      this.#cols,
      this.#steps,
      this.#plan,
      this.#facts,
      this.#proof,
      next,
      this.#atMostOneRow,
      this.#nowNs,
      this.#ns,
      origin,
    ) as unknown as LocalFrame;
  }

  pipe(fn: unknown): unknown {
    if (typeof fn !== "function") fail("E-TYPE", "pipe() takes a function of the frame.");
    return (fn as (f: unknown) => unknown)(this);
  }

  tap(fn: unknown): this {
    if (typeof fn !== "function") fail("E-TYPE", "tap() takes a function of the frame.");
    (fn as (f: this) => void)(this);
    return this;
  }

  untyped(): LocalFrame {
    return this as unknown as LocalFrame;
  }

  typed(): LocalFrame {
    return this as unknown as LocalFrame;
  }

  info(): FrameInfo {
    const roles = this.#facts.roles;
    const idSchemes = new Map<string, string>();
    for (const [colName, id] of roles.identifiers ?? []) {
      if ("scheme" in id) idSchemes.set(colName, id.scheme);
    }
    const fields = this.#cols.map((col): Field => {
      const dimLabels = roles.dimensions?.find(([c]) => c === col.info.name)?.[1]?.labels;
      const baseDomain = domainOf(col.rt);
      const domain = dimLabels && !baseDomain.labels ? Object.freeze({ ...baseDomain, labels: dimLabels }) : baseDomain;
      const identifierScheme = idSchemes.get(col.info.name);
      return Object.freeze({
        name: col.info.name,
        typeText: col.info.typeText,
        dtype: col.info.dtype,
        nullable: col.rt.nullable,
        roles: Object.freeze(rolesOf(roles, col.info.name)),
        domain,
        ...(identifierScheme !== undefined ? { identifierScheme } : {}),
      });
    });
    const inferred = this.#facts.inferred.size
      ? describeInferred(roles, this.#facts.inferred, () => undefined, () => undefined)
      : Object.freeze([]);
    const isConcordance = roles.concordance === true;
    const tableText = tabled(
      ["column", "type", "roles", "domain", "from", "comment"],
      fields.map((f) => {
        const roleTags = [...f.roles, ...(f.identifierScheme ? [`identifier(${f.identifierScheme})`] : [])];
        return [f.name, f.typeText ?? "", roleTags.join(", "), said(f.domain), "", ""];
      }),
    );
    const sections = [tableText];
    if (isConcordance) sections.push("concordance: true");
    if (inferred.length) {
      sections.push(`inferred:\n${inferred.map((f) => `  ${f.fact} (${f.columns.join(", ")}): ${f.source}`).join("\n")}`);
    }
    const out: FrameInfo = {
      fields: Object.freeze(fields),
      constraints: Object.freeze([]),
      inferred,
      ...(isConcordance ? { concordance: true } : {}),
      text: sections.join("\n"),
    };
    Object.defineProperty(out, INSPECT, { value: () => out.text });
    return Object.freeze(out);
  }

  advise(): AdvisoryList {
    return adviseLocal(this);
  }

  checkCausal(options?: unknown): CausalCertificate {
    const opts = options === undefined ? {} : given(options, "checkCausal", "asOf", "recordedAsOf", "granularity", "vintagePolicy", "allowLookahead");
    const asOf = opts["asOf"] === undefined ? undefined : this.#has(opts["asOf"]).info.name;
    const recCol = opts["recordedAsOf"] === undefined ? undefined : this.#has(opts["recordedAsOf"]);
    if (recCol && !/time|date|any/.test(recCol.rt.kind)) {
      fail("E-TYPE", `checkCausal recordedAsOf column ${JSON.stringify(recCol.info.name)} must be a date or time column, not ${recCol.rt.text || recCol.rt.kind}.`);
    }
    const recordedAsOf = recCol?.info.name;
    const granularity = choice(opts["granularity"] ?? "time", "granularity", ...GRANULARITIES) as "time" | "sequence";
    const vintagePolicy = opts["vintagePolicy"] === undefined ? undefined : (choice(opts["vintagePolicy"], "vintagePolicy", "strict", "allowBackfill") as "strict" | "allowBackfill");
    let allowLookahead: readonly string[] | undefined;
    if (opts["allowLookahead"] !== undefined) {
      if (!Array.isArray(opts["allowLookahead"])) fail("E-TYPE", "checkCausal allowLookahead must be an array of column names.");
      const seen = new Set<string>();
      const cols: string[] = [];
      for (const item of opts["allowLookahead"]) {
        if (typeof item !== "string") fail("E-TYPE", `checkCausal allowLookahead takes column names, not ${typeof item}.`);
        const col = this.#has(item);
        if (seen.has(col.info.name)) fail("E-DUPCOL", `checkCausal allowLookahead names ${JSON.stringify(col.info.name)} twice.`);
        seen.add(col.info.name);
        cols.push(col.info.name);
      }
      if (cols.length) allowLookahead = Object.freeze([...cols].sort());
    }
    const norm = normalizeLocalPlan(this.#plan);
    return checkCausalPlan(norm.root, norm.scanInfo, {
      ...(asOf === undefined ? {} : { asOf }),
      ...(recordedAsOf === undefined ? {} : { recordedAsOf }),
      granularity,
      ...(vintagePolicy === undefined ? {} : { vintagePolicy }),
      ...(allowLookahead ? { allowLookahead } : {}),
    }).certificate;
  }

  #readAt(nowNs?: bigint): string {
    const effective = nowNs ?? this.#nowNs;
    if (effective !== undefined) {
      return effective % 1_000_000n === 0n
        ? instantISO(effective / 1_000_000n, 3)
        : instantISO(effective, 9);
    }
    const asOf = this.#source.meta.asOf;
    return typeof asOf === "string" && asOf.length > 0 ? asOf : "";
  }

  values(column: unknown, options?: unknown): ValueList {
    if (typeof column !== "string" || !column) {
      fail("E-TYPE", `values() takes a column name string, not ${typeof column}.`);
    }
    const opts = options === undefined ? {} : given(options, "values", "search", "match", "ignoreCase", "dropNull", "limit", "window", "counts", "order", "now");
    const counts = opts["counts"] === undefined ? true : typeof opts["counts"] === "boolean" ? opts["counts"] : fail("E-TYPE", "values({ counts }) must be true or false.");
    const order = opts["order"] === undefined
      ? (counts ? "count" : "value")
      : opts["order"] === "count" || opts["order"] === "value"
        ? opts["order"]
        : fail("E-TYPE", `values({ order }) must be "count" or "value", not ${String(opts["order"])}.`);
    if (!counts && order === "count") {
      fail("E-TYPE", 'values({ counts: false, order: "count" }) cannot order by count without counts.');
    }
    const limit = opts["limit"] === undefined ? 100 : natural(opts["limit"], "values({ limit })", 0);
    const nowNs = opts["now"] === undefined ? undefined : parseNowOption(opts["now"], "values");
    const col = this.#has(column);
    const hasWindow = opts["window"] !== undefined;
    const windowed = hasWindow ? (this.last(opts["window"]) as unknown as LocalFrameImpl) : this;
    const searchOpts = {
      ...(opts["search"] !== undefined ? { search: opts["search"] } : {}),
      ...(opts["match"] !== undefined ? { match: opts["match"] } : {}),
      ...(opts["ignoreCase"] !== undefined ? { ignoreCase: opts["ignoreCase"] } : {}),
      ...(opts["dropNull"] !== undefined ? { dropNull: opts["dropNull"] } : {}),
    };
    const queryFrame = (
      counts
        ? windowed.valueCounts(col.info.name, { ...searchOpts, order })
        : windowed.distinctValues(col.info.name, searchOpts)
    ).limit(limit + 1) as unknown as LocalFrameImpl;

    const data = queryFrame._run(nowNs);
    const tbl = buildTable(data, queryFrame.#resultMetaInfo(), queryFrame.#resolvedLedger());
    const limitHit = tbl.numRows > limit;
    const valCol = tbl.col("value" as never);
    const cntCol = counts ? tbl.col("count" as never) : undefined;
    const items: ValueItem<unknown>[] = Array.from({ length: Math.min(tbl.numRows, limit) }, (_, r) =>
      Object.freeze({
        value: valCol.get(r),
        ...(cntCol ? { count: BigInt(cntCol.get(r) as bigint | number) } : {}),
      }),
    );
    const searchParam = opts["search"] instanceof Placeholder ? opts["search"] : undefined;
    const searchOmitted = Boolean(searchParam && !searchParam.required && queryFrame._bindings.get(searchParam.name) === undefined);
    const hasActiveSearch = opts["search"] !== undefined && !searchOmitted;
    const baseMeta = tbl.meta;
    const complete: Completeness =
      baseMeta.complete === false || limitHit || hasActiveSearch || hasWindow
        ? false
        : baseMeta.complete;
    const incomplete =
      limitHit && !baseMeta.incomplete
        ? Object.freeze({ reason: "limit" as const })
        : baseMeta.incomplete;
    const meta: ResultMeta = Object.freeze({
      ...baseMeta,
      complete,
      ...(incomplete ? { incomplete } : {}),
    });
    const out: ValueList = {
      column: col.info.name,
      domain: domainOf(col.rt),
      values: Object.freeze(items),
      complete,
      readAt: this.#readAt(nowNs),
      meta,
    };
    Object.defineProperty(out, INSPECT, { value: () => formatValueList(out) });
    return Object.freeze(out);
  }

  describe(options?: unknown): Profile {
    let top = 5;
    let targetNames: readonly string[] | undefined;
    let nowNs: bigint | undefined;
    if (options !== undefined) {
      const opts = given(options, "describe", "columns", "top", "now");
      if (opts["top"] !== undefined) top = natural(opts["top"], "describe({ top })", 0);
      if (opts["now"] !== undefined) nowNs = parseNowOption(opts["now"], "describe");
      if (opts["columns"] !== undefined) {
        const rawCols = opts["columns"];
        if (!Array.isArray(rawCols) || rawCols.length === 0) {
          fail("E-TYPE", "describe({ columns }) must be a non-empty array of column names.");
        }
        targetNames = rawCols.map((name) => {
          if (typeof name !== "string") fail("E-TYPE", "describe({ columns }) entries must be strings.");
          return this.#has(name).info.name;
        });
      }
    }

    const data = this._run(nowNs);
    const colIndex = new Map(data.cols.map((c, i) => [c.info.name, i]));
    const selectedIdxs = targetNames
      ? targetNames.map((n) => colIndex.get(n)!)
      : data.cols.map((_, i) => i);

    const summaries: ColumnSummary[] = selectedIdxs.map((idx) => {
      const col = data.cols[idx]!;
      const vals = data.colData[idx]!;
      const base = col.base;
      let nulls = 0n;
      let nans = 0n;
      const distinct = new Set<string>();
      const counts = new Map<string, { readonly value: CanonicalText | null; count: bigint }>();
      let minVal: unknown = null;
      let maxVal: unknown = null;
      const orderable = isOrderableBase(base);
      const numeric = isNumericBase(base);
      let floatSum = 0;
      let intSum = 0n;
      let numCount = 0;

      for (let r = 0; r < data.numRows; r++) {
        const v = vals[r]!;
        if (v === null) {
          nulls++;
          continue;
        }
        const isNan = typeof v === "number" && Number.isNaN(v);
        if (isNan) nans++;
        const id = groupKeyIdentity(v, base);
        distinct.add(id);
        if (top > 0 && base.kind !== "opaque") {
          const entry = counts.get(id);
          if (entry) entry.count++;
          else counts.set(id, { value: canonicalLocalValue(v, base), count: 1n });
        }
        if (orderable && !isNan) {
          if (minVal === null || compareNonNull(v, base, minVal, base, true) < 0) minVal = v;
          if (maxVal === null || compareNonNull(v, base, maxVal, base, true) > 0) maxVal = v;
        }
        if (numeric) {
          numCount++;
          if (base.kind === "float") floatSum += v as number;
          else intSum += v as bigint;
        }
      }

      let mean: number | undefined;
      if (numeric && numCount > 0) {
        if (base.kind === "float") mean = floatSum / numCount;
        else if (base.kind === "decimal") mean = exactRatioToFloat64(intSum, BigInt(numCount) * 10n ** BigInt(base.scale));
        else mean = exactRatioToFloat64(intSum, BigInt(numCount));
      }

      const topItems: { readonly value: CanonicalText | null; readonly count: CanonicalText; readonly _n: bigint }[] = [];
      if (top > 0 && base.kind !== "opaque") {
        for (const item of counts.values()) {
          topItems.push({ value: item.value, count: String(item.count) as CanonicalText, _n: item.count });
        }
        if (nulls > 0n) topItems.push({ value: null, count: String(nulls) as CanonicalText, _n: nulls });
        topItems.sort((a, b) =>
          b._n !== a._n
            ? b._n > a._n ? 1 : -1
            : a.value === b.value ? 0 : a.value === null ? 1 : b.value === null ? -1 : a.value < b.value ? -1 : 1,
        );
      }

      const minText = minVal !== null ? canonicalLocalValue(minVal, base) : null;
      const maxText = maxVal !== null ? canonicalLocalValue(maxVal, base) : null;

      return Object.freeze({
        column: col.info.name,
        typeText: col.info.typeText,
        nulls,
        ...(base.kind === "float" ? { nans } : {}),
        distinct: Object.freeze({ count: BigInt(distinct.size), exact: true }),
        ...(minText !== null ? { min: minText } : {}),
        ...(maxText !== null ? { max: maxText } : {}),
        ...(mean !== undefined ? { mean } : {}),
        top: Object.freeze(topItems.slice(0, top).map(({ value, count }) => Object.freeze({ value, count }))),
      });
    });

    const metaInfo = this.#resultMetaInfo();
    const meta: ResultMeta = Object.freeze({
      queryId: "local",
      planHash: "local",
      complete: metaInfo.complete,
      ...(metaInfo.incomplete ? { incomplete: metaInfo.incomplete } : {}),
      order: data.order,
      approximate: metaInfo.approximate,
      cache: "none" as const,
      advice: Object.freeze([]),
      ledger: this.#resolvedLedger(),
    });
    const profile: Profile = {
      rows: BigInt(data.numRows),
      columns: Object.freeze(summaries),
      complete: metaInfo.complete,
      approximate: Object.freeze([]),
      readAt: this.#readAt(nowNs),
      meta,
    };
    Object.defineProperty(profile, INSPECT, { value: () => formatProfile(profile) });
    return Object.freeze(profile);
  }

  /** @internal */
  _approximateSet(): ReadonlySet<string> {
    const isApproxExpr = (root: Node, approxInput: ReadonlySet<string>): boolean =>
      exprIsApprox(root, approxInput) ||
      walkExpr(root, (n) => {
        if (n.kind !== "subquery") return false;
        const sub = localSubquery(n as Node);
        return sub instanceof LocalFrameImpl && sub._approximateSet().size > 0;
      });
    let approx = new Set<string>(this.#source.meta.approximate ?? []);
    for (const step of this.#steps) {
      switch (step.kind) {
        case "select":
          approx = new Set(step.names.filter((n) => approx.has(n)));
          break;
        case "project":
          approx = new Set(step.entries.filter(([, expr]) => isApproxExpr(expr, approx)).map(([n]) => n));
          break;
        case "rename":
          approx = new Set([...approx].map((n) => step.mapping.get(n) ?? n));
          break;
        case "assign": {
          const next = new Set(approx);
          for (const [name, expr] of step.entries) {
            if (isApproxExpr(expr, approx)) next.add(name);
            else next.delete(name);
          }
          approx = next;
          break;
        }
        case "explode":
          if (step.as !== step.col && approx.has(step.col)) approx.add(step.as);
          break;
        case "unpivot": {
          const anyApprox = step.columns.some((c) => approx.has(c));
          for (const c of step.columns) approx.delete(c);
          if (anyApprox) approx.add(step.valueCol.info.name);
          break;
        }
        case "agg": {
          const next = new Set<string>();
          for (const [name, expr] of step.keys) if (isApproxExpr(expr, approx)) next.add(name);
          for (const [name, expr] of step.measures) if (isApproxExpr(expr, approx)) next.add(name);
          approx = next;
          break;
        }
        case "resample": {
          const next = new Set<string>();
          if (approx.has(step.on)) next.add(step.bucketCol.info.name);
          for (const bk of step.by) if (approx.has(bk)) next.add(bk);
          for (const [name, expr] of step.measures) if (isApproxExpr(expr, approx)) next.add(name);
          approx = next;
          break;
        }
        case "join": {
          const rightApprox = step.right._approximateSet();
          const next = new Set<string>();
          for (const lc of step.leftOutCols) {
            if (approx.has(lc.info.name)) next.add(lc.info.name);
          }
          if (step.how === "full") {
            for (const [lk, rk] of step.pairs) {
              if (approx.has(lk) || rightApprox.has(rk)) next.add(lk);
            }
          }
          for (const rk of step.rightKeep) {
            const srcName = step.right._cols[rk.srcIdx]!.info.name;
            if (rightApprox.has(srcName)) next.add(rk.col.info.name);
          }
          approx = next;
          break;
        }
        case "asofJoin": {
          const rightApprox = step.right._approximateSet();
          const next = new Set<string>();
          for (const lc of step.leftOutCols) {
            if (approx.has(lc.info.name)) next.add(lc.info.name);
          }
          for (const rk of step.rightKeep) {
            const srcName = step.right._cols[rk.srcIdx]!.info.name;
            if (rightApprox.has(srcName)) next.add(rk.col.info.name);
          }
          if (step.statusCol && step.validate && isApproxExpr(step.validate.valid, rightApprox)) {
            next.add(step.statusCol.info.name);
          }
          approx = next;
          break;
        }
        case "union": {
          const next = new Set<string>(approx);
          for (const other of step.others) {
            for (const n of other._approximateSet()) next.add(n);
          }
          approx = next;
          break;
        }
        default:
          break;
      }
    }
    return approx;
  }

  /** @internal */
  _completeness(): { readonly complete: Completeness; readonly incomplete?: ResultMeta["incomplete"] } {
    let complete: Completeness = this.#source.meta.complete;
    let incomplete: ResultMeta["incomplete"] = this.#source.meta.incomplete;
    const merge = (other: { readonly complete: Completeness; readonly incomplete?: ResultMeta["incomplete"] }): void => {
      if (complete === false) {
        if (!incomplete && other.complete === false && other.incomplete) incomplete = other.incomplete;
      } else if (other.complete === false) {
        complete = false;
        incomplete = other.incomplete;
      } else if (complete === "unknown") {
        if (!incomplete && other.complete === "unknown" && other.incomplete) incomplete = other.incomplete;
      } else if (other.complete === "unknown") {
        complete = "unknown";
        incomplete = other.incomplete;
      }
    };
    for (const step of this.#steps) {
      if (step.kind === "sample") {
        if (complete !== false) {
          complete = false;
          incomplete = undefined;
        }
      } else if (step.kind === "join" || step.kind === "asofJoin") {
        merge(step.right._completeness());
      } else if (step.kind === "union") {
        for (const other of step.others) merge(other._completeness());
      }
    }
    return incomplete ? { complete, incomplete } : { complete };
  }

  #resultMetaInfo(): LocalResultMetaInfo {
    const { complete, incomplete } = this._completeness();
    const approx = this._approximateSet();
    const approximate = Object.freeze(
      approx.size ? this.#cols.map((c) => c.info.name).filter((n) => approx.has(n)) : [],
    );
    return incomplete ? { complete, incomplete, approximate } : { complete, approximate };
  }

  ledger(): Ledger {
    if (!this.#proof.laws.length && !this.#proof.entries.length) return EMPTY_LEDGER;
    return ledgerOf(this.#proof);
  }

  #resolvedLedger(): Ledger {
    if (!this.#proof.laws.length && !this.#proof.entries.length) return EMPTY_LEDGER;
    const raw = ledgerOf(this.#proof);
    return Object.freeze({
      laws: Object.freeze(
        raw.laws.map((l) => (l.pending ? (() => { const { pending: _p, ...rest } = l; return Object.freeze(rest); })() : l)),
      ),
      entries: raw.entries,
    });
  }

  #nowOption(options: unknown, what: string): bigint | undefined {
    if (options === undefined) return undefined;
    const opts = given(options, what, "now");
    return opts["now"] === undefined ? undefined : parseNowOption(opts["now"], what);
  }

  collect(options?: unknown): Table {
    const nowNs = this.#nowOption(options, "collect");
    const data = this._run(nowNs);
    return buildTable(data, this.#resultMetaInfo(), this.#resolvedLedger(), { facts: this.#facts, proof: this.#proof }, this.#cols);
  }

  toArrow(options?: unknown): Uint8Array {
    const nowNs = this.#nowOption(options, "toArrow");
    const data = this._run(nowNs);
    return buildTable(data, this.#resultMetaInfo(), this.#resolvedLedger(), undefined, this.#cols).toArrow();
  }

  #head(limit: number, nowNs: bigint | undefined): Table {
    const data = this._run(nowNs);
    const cut = Math.min(limit, data.numRows);
    const base = this.#resultMetaInfo();
    const metaInfo: LocalResultMetaInfo = data.numRows > limit
      ? {
          complete: false,
          incomplete: base.complete === false && base.incomplete ? base.incomplete : Object.freeze({ reason: "limit" as const }),
          approximate: base.approximate,
        }
      : base;
    const sliced: LocalData = {
      cols: data.cols,
      colData: data.colData.map((col) => col.slice(0, cut)),
      numRows: cut,
      order: data.order,
    };
    return buildTable(sliced, metaInfo, this.#resolvedLedger(), { facts: this.#facts, proof: this.#proof }, this.#cols);
  }

  head(n?: number, options?: unknown): Table {
    const limit = n === undefined ? 10 : natural(n, "head() count", 0);
    const nowNs = this.#nowOption(options, "head");
    return this.#head(limit, nowNs);
  }

  tail(n?: number, options?: unknown): Table {
    const limit = n === undefined ? 10 : natural(n, "tail() count", 0);
    const nowNs = this.#nowOption(options, "tail");
    const data = this._run(nowNs);
    const cut = Math.min(limit, data.numRows);
    const from = data.numRows - cut;
    const base = this.#resultMetaInfo();
    const metaInfo: LocalResultMetaInfo = data.numRows > limit
      ? {
          complete: false,
          incomplete: base.complete === false && base.incomplete ? base.incomplete : Object.freeze({ reason: "limit" as const }),
          approximate: base.approximate,
        }
      : base;
    const sliced: LocalData = {
      cols: data.cols,
      colData: data.colData.map((col) => col.slice(from)),
      numRows: cut,
      order: data.order,
    };
    return buildTable(sliced, metaInfo, this.#resolvedLedger(), { facts: this.#facts, proof: this.#proof }, this.#cols);
  }

  show(n?: number, options?: unknown): Table {
    const limit = n === undefined ? 20 : natural(n, "show() count", 0);
    const nowNs = this.#nowOption(options, "show");
    const tbl = this.#head(limit, nowNs);
    console.log(formatTablePreview(tbl as never, { maxRows: tbl.numRows }));
    return tbl;
  }

  one(options?: unknown): Record<string, unknown> {
    const nowNs = this.#nowOption(options, "one");
    const data = this._run(nowNs);
    if (data.numRows === 0) fail("E-LAW", "one() expected exactly 1 row, got 0 rows.");
    if (data.numRows > 1) fail("E-LAW", `one() expected 1 row, got ${data.numRows} rows.`);
    return buildTable(data, this.#resultMetaInfo(), this.#resolvedLedger()).toObjects()[0]!;
  }

  maybeOne(options?: unknown): Record<string, unknown> | undefined {
    const nowNs = this.#nowOption(options, "maybeOne");
    const data = this._run(nowNs);
    if (data.numRows === 0) return undefined;
    if (data.numRows > 1) fail("E-LAW", `maybeOne() expected at most 1 row, got ${data.numRows} rows.`);
    return buildTable(data, this.#resultMetaInfo(), this.#resolvedLedger()).toObjects()[0]!;
  }

  scalar(columnOrOptions?: unknown, maybeOptions?: unknown): unknown {
    let column: string | undefined;
    let options: unknown;
    if (isPlainObject(columnOrOptions)) {
      if (maybeOptions !== undefined) {
        fail("E-TYPE", "scalar() cannot take both an options object as the first argument and a second options argument.", {
          suggestion: "Pass scalar(options) for a single-column frame or scalar(column, options).",
        });
      }
      column = undefined;
      options = columnOrOptions;
    } else {
      if (columnOrOptions !== undefined && typeof columnOrOptions !== "string") {
        fail("E-TYPE", `scalar() takes a column name string or an options object, not ${columnOrOptions === null ? "null" : Array.isArray(columnOrOptions) ? "array" : typeof columnOrOptions}.`);
      }
      column = columnOrOptions;
      options = maybeOptions;
    }
    let strictMode: boolean | undefined;
    let nowNs: bigint | undefined;
    if (options !== undefined) {
      const opts = given(options, "scalar", "strict", "now");
      if (opts["strict"] !== undefined) {
        if (typeof opts["strict"] !== "boolean") {
          fail("E-TYPE", `scalar() strict option must be a boolean, not ${typeof opts["strict"]}.`);
        }
        strictMode = opts["strict"];
      }
      if (opts["now"] !== undefined) nowNs = parseNowOption(opts["now"], "scalar");
    }
    if (this.cols.length > 0) {
      if (column === undefined && this.cols.length !== 1) {
        fail("E-TYPE", `scalar() requires a single-column frame or an explicit column name (frame has ${this.cols.length} columns).`);
      }
      if (column !== undefined && !this.cols.some((c) => c.name === column)) {
        fail("E-NAME", `Frame has no column ${JSON.stringify(column)}.`, {
          suggestion: `Available columns: ${this.cols.map((c) => c.name).join(", ")}.`,
        });
      }
    }
    const t = this.#head(strictMode ? 2 : 1, nowNs);
    if (column === undefined && t.columns.length !== 1) {
      fail("E-TYPE", `scalar() requires a single-column result or an explicit column name (result has ${t.columns.length} columns).`);
    }
    const target = column !== undefined ? t.col(column as never) : t.col(t.columns[0]!.name as never);
    if (strictMode) {
      if (t.numRows === 0) {
        fail("E-LAW", "scalar({ strict: true }) expected exactly 1 row, got 0 rows.", {
          suggestion: "Ensure the query produces a row, or call scalar() without { strict: true } to return null when empty.",
        });
      }
      if (t.numRows > 1) {
        fail("E-LAW", "scalar({ strict: true }) expected 1 row, got multiple rows.", {
          suggestion: "Filter to a single row, aggregate with .agg(...), call .limit(1), or call scalar() without { strict: true } to take the first row.",
        });
      }
    }
    return t.numRows === 0 ? null : target.get(0);
  }

  exists(options?: unknown): boolean {
    const nowNs = this.#nowOption(options, "exists");
    return this._run(nowNs).numRows > 0;
  }

  count(options?: unknown): bigint {
    const nowNs = this.#nowOption(options, "count");
    return BigInt(this._run(nowNs).numRows);
  }

  #formatSummary(): string {
    const stepLabels = this.#steps.map((s) => {
      switch (s.kind) {
        case "filter": return "filter";
        case "select": return `select(${s.names.length <= 3 ? s.names.join(", ") : `${s.names.length} cols`})`;
        case "project": return `select(${s.entries.length <= 3 ? s.entries.map(([n]) => n).join(", ") : `${s.entries.length} cols`})`;
        case "rename": return `rename(${s.mapping.size})`;
        case "assign": return `assign(${s.entries.length <= 3 ? s.entries.map(([n]) => n).join(", ") : `${s.entries.length} cols`})`;
        case "explode": return `explode(${s.col}${s.as !== s.col ? ` as ${s.as}` : ""}${s.outer ? ", outer" : ""})`;
        case "unpivot": return `unpivot(${s.columns.length <= 3 ? s.columns.join(", ") : `${s.columns.length} cols`})`;
        case "sample": return `sample(${s.spec.k}${s.spec.offset !== undefined ? `, offset: ${s.spec.offset}` : ""})`;
        case "distinct": return "distinct";
        case "sort": return "sortBy";
        case "limit": return `limit(${s.count}${s.offset ? `, offset: ${s.offset}` : ""})`;
        case "limitBy": return `limitBy(${s.count}, by: ${s.by.join(", ")}${s.offset ? `, offset: ${s.offset}` : ""})`;
        case "union": return `${s.byName ? "unionByName" : "union"}(+${s.others.length})`;
        case "latestBy": return `latestBy(${s.key.join(", ")})`;
        case "agg": return s.keys.length ? `groupBy(${s.keys.map(([k]) => k).join(", ")})${s.modifier === "rollup" ? " -> withRollup" : s.modifier === "cube" ? " -> withCube" : ""} -> agg` : "agg";
        case "resample": return `resample(${s.on}) -> agg`;
        case "join": return s.how === "cross" ? "crossJoin" : s.how === "full" ? "fullJoin" : s.how === "left" ? "leftJoin" : `join(${s.how})`;
        case "asofJoin": return `asofJoin(${s.how})`;
        case "expect": return "expect";
      }
    });
    const c = this.#cols.length;
    const r = this.#source.numRows;
    const st = this.#steps.length;
    const tags = [
      `${c} col${c === 1 ? "" : "s"}`,
      `${r} source row${r === 1 ? "" : "s"}`,
      ...(st ? [`${st} step${st === 1 ? "" : "s"}`] : []),
    ];
    const lines = [
      `LocalFrame (${tags.join(" · ")})`,
      `  ${["table", ...stepLabels].join(" -> ")}`,
    ];
    if (c > 0) {
      const shown = this.#cols.slice(0, 8).map((col) => `${col.info.name}: ${col.info.typeText}`);
      if (c > 8) shown.push(`… (+${c - 8} more)`);
      lines.push(`  cols: ${shown.join(", ")}`);
    }
    return lines.join("\n");
  }

  [INSPECT](): string {
    return this.#formatSummary();
  }

  [DENO_INSPECT](): string {
    return this.#formatSummary();
  }

  [JUPYTER_DISPLAY](): { readonly "text/plain": string; readonly "text/html": string } {
    return jupyterBundle(this.#formatSummary());
  }

  toString(): string {
    return this.#formatSummary();
  }
}

let localPrototypesSealed = false;
function sealLocalPrototypes(): void {
  if (localPrototypesSealed) return;
  strict(LocalGroupedImpl.prototype, { agg: "2 totals", count: 1, withTotals: 0, withRollup: 0, withCube: 0 });
  Object.freeze(LocalGroupedImpl.prototype);
  strict(LocalResampledImpl.prototype, { agg: 1 });
  Object.freeze(LocalResampledImpl.prototype);
  strict(LocalFrameImpl.prototype, {
    col: 1,
    selectMatching: 1,
    dropMatching: 1,
    rename: 1,
    renameWith: 2,
    assign: 1,
    assignEach: 2,
    fillNull: 1,
    cast: 1,
    distinct: 0,
    distinctValues: "2 search match ignoreCase dropNull",
    valueCounts: "2 search match ignoreCase dropNull order",
    nanToNull: 0,
    last: "2 on tz now",
    explode: "2 as outer",
    unpivot: "1 columns nameAs valueAs",
    sample: "2 offset",
    limit: "2 offset",
    after: 1,
    limitBy: "2 by offset",
    topN: "3 by ties",
    head: "2 now",
    tail: "2 now",
    show: "2 now",
    one: "1 now",
    maybeOne: "1 now",
    scalar: "2 strict now",
    exists: "1 now",
    count: "1 now",
    agg: 1,
    nest: 2,
    withTotals: 0,
    pivot: "1 by on values agg total",
    resample: "2 on by tz label fill",
    join: "2 on how where suffix nullsEqual expect validate knownAt recordedAt select",
    leftJoin: "2 on where suffix nullsEqual expect validate knownAt recordedAt select",
    fullJoin: "2 on where suffix nullsEqual expect validate select",
    crossJoin: "2 where suffix select",
    semiJoin: "2 on where nullsEqual expect validate",
    antiJoin: "2 on where nullsEqual expect validate",
    joinLocal: `3 ${JOIN_LOCAL_OPTS}`,
    asofJoin: "2 on time how direction allowExact tolerance tieBreak validateMatch recordedAt suffix select",
    latestBy: "1 key orderBy",
    withRoles: 1,
    roles: 0,
    bind: 1,
    pipe: 1,
    tap: 1,
    untyped: 0,
    typed: 0,
    info: 0,
    ledger: 0,
    advise: 0,
    checkCausal: "1 asOf recordedAsOf granularity vintagePolicy allowLookahead",
    values: "2 search match ignoreCase dropNull limit window counts order now",
    describe: "1 columns top now",
    collect: "1 now",
    toArrow: "1 now",
  });
  Object.freeze(LocalFrameImpl.prototype);
  localPrototypesSealed = true;
}

/**
 * Wrap a fetched `Table` in a `LocalFrame` for in-memory `.c`/`.col()`, `filter`, `qualify`,
 * `select` (names, rename/callback records, mixed items, computed expressions), `selectMatching`,
 * `drop`, `dropMatching`, `rename`, `renameWith`, `assign`, `assignEach`, `fillNull`, `dropNull`,
 * `cast`, `explode`, `distinct`, `distinctValues`, `valueCounts`, `values`, `countBy`, `nanToNull`,
 * `last`, `sortBy`, `limit`, `limitBy`, `topN`, `dedup`, `head`, `show`, `one`, `maybeOne`, `scalar`,
 * `exists`, `count`, `toArrow`, `union`, `unionByName`, `latestBy`, `pipe`, `tap`, `untyped`, `typed`,
 * `withRoles`, `roles`, `bind`, `info`, `ledger`, `advise`, `checkCausal`, `describe`,
 * `expect` (`unique`/`notNull`/`between`/`in`/`matches`/`causal`), `agg`,
 * `groupBy()` (variadic/mixed computed keys & `{ dropNull }`)`.agg()`/`.count()`/`.withTotals()`,
 * `withTotals`, `pivot`, `resample().agg()`, `.over()`/`shift()`/`.cum()`/`.roll()`,
 * `ewm()`, all 101 core built-ins, `map.at()`, `param()`/`param.optional()`,
 * `relativeTime` (`ago()`/`agoDate()`/`now()` with explicit `{ now }`),
 * `join`/`leftJoin`/`fullJoin`/`crossJoin`/`semiJoin`/`antiJoin` (`expect`/`validate`/`knownAt`/`recordedAt`/`where`),
 * and `asofJoin` (§5.7, decisions 0118, 0122, 0129, 0133, 0151, 0159, 0172, 0178, 0179, 0183, 0186, 0188, 0214).
 */
export function toLocal<S extends Schema>(table: Table<S>, options?: LocalFrameOptions): LocalFrame<S>;
export function toLocal(table: AnyTable, options?: LocalFrameOptions): LocalFrame<DynamicSchema>;
export function toLocal<Row extends object>(rows: readonly Row[], options?: LocalFrameOptions): LocalFrame<InferredInlineSchema<Row>>;
export function toLocal<Spec extends SchemaSpec>(
  rows: readonly object[],
  schema: Spec,
  options?: LocalFrameOptions,
): LocalFrame<SchemaOfSpec<Spec>>;
export function toLocal(tableOrRows: unknown, schemaOrOptions?: unknown, maybeOptions?: unknown): LocalFrame<any> {
  sealLocalPrototypes();
  atMost("toLocal", 3, arguments.length);

  let table: AnyTable;
  let optionsArg: unknown;

  if (Array.isArray(tableOrRows)) {
    let schema: SchemaSpec | undefined;
    if (maybeOptions !== undefined) {
      optionsArg = maybeOptions;
      if (schemaOrOptions !== undefined) {
        if (!isPlainObject(schemaOrOptions)) {
          fail("E-TYPE", "toLocal() schema must be a plain object mapping column names to type specs from t.");
        }
        schema = schemaOrOptions as SchemaSpec;
      }
    } else if (schemaOrOptions !== undefined) {
      if (!isPlainObject(schemaOrOptions)) {
        fail("E-TYPE", "toLocal() second argument must be a schema spec (using t.*) or a LocalFrameOptions record ({ now }).");
      }
      const keys = Object.keys(schemaOrOptions);
      if (keys.length === 0) {
        optionsArg = schemaOrOptions;
      } else if (keys.every((k) => isTypeSpec(schemaOrOptions[k]))) {
        schema = schemaOrOptions as SchemaSpec;
      } else if (keys.some((k) => isTypeSpec(schemaOrOptions[k]))) {
        if ("now" in schemaOrOptions && !isTypeSpec(schemaOrOptions["now"])) {
          fail("E-TYPE", "toLocal() cannot mix schema columns and LocalFrameOptions ({ now }) in the same object.", {
            suggestion: "Pass options as the 3rd argument: toLocal(rows, schema, { now }).",
          });
        }
        resolveSchemaSpec(schemaOrOptions as SchemaSpec);
      } else {
        optionsArg = schemaOrOptions;
      }
    }
    let nowNs: bigint | undefined;
    if (optionsArg !== undefined) {
      const opts = given(optionsArg, "toLocal", "now");
      if (opts["now"] !== undefined) nowNs = parseNowOption(opts["now"], "toLocal");
    }
    table = rowsToTable(tableOrRows, buildColumn, {
      ...(schema ? { columns: schema } : {}),
      what: "toLocal()",
      requireColumnsWhenInferred: true,
    }) as unknown as AnyTable;
    const rawCols = table.columns.map(toLocalCol);
    const cols = applyLocalHints(rawCols, undefined, undefined, tableRTypes(table as unknown as object));
    const scanPlan: PlanNode = Object.freeze({ kind: "scan", database: "local", table: "local", final: false });
    const initColSpecs: readonly Col[] = Object.freeze(cols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
    LOCAL_SCAN_META.set(scanPlan, { cols: initColSpecs, facts: NONE });
    return new LocalFrameImpl(
      table as unknown as Table,
      cols,
      [],
      scanPlan,
      NONE,
      NO_PROOF,
      EMPTY_BINDINGS,
      false,
      nowNs,
    ) as unknown as LocalFrame<any>;
  }

  if (
    tableOrRows !== null &&
    typeof tableOrRows === "object" &&
    !(unwrapLocalFrame(tableOrRows) instanceof LocalFrameImpl && unwrapLocalFrame(tableOrRows) === tableOrRows)
  ) {
    const lfd = localFrameData(tableOrRows);
    if (lfd) return toLocal((lfd.collect ? lfd.collect() : lfd.run()) as Table, schemaOrOptions as LocalFrameOptions);
  }

  const tbl = tableOrRows as unknown as Partial<Table>;
  if (
    !tbl ||
    typeof tbl !== "object" ||
    typeof tbl.col !== "function" ||
    !Array.isArray(tbl.columns) ||
    typeof tbl.numRows !== "number"
  ) {
    fail("E-TYPE", "toLocal() takes a fetched Table or an array of row objects.");
  }
  if (maybeOptions !== undefined) {
    fail("E-TYPE", "toLocal() with a Table takes at most 2 arguments (table, options?); a Table already has a schema.", {
      suggestion: "Pass toLocal(table) or toLocal(table, { now }).",
    });
  }
  let nowNs: bigint | undefined;
  if (schemaOrOptions !== undefined) {
    const opts = given(schemaOrOptions, "toLocal", "now");
    if (opts["now"] !== undefined) nowNs = parseNowOption(opts["now"], "toLocal");
  }
  table = tableOrRows as AnyTable;
  // Eagerly check detached state and read columns so errors surface immediately.
  void table.numRows;
  const rawCols = table.columns.map(toLocalCol);
  const sem = tableSemantics(tbl as unknown as object) as { readonly facts: Facts; readonly proof: Proof } | undefined;
  const colNameSet = new Set(rawCols.map((c) => c.info.name));
  const validSem = sem && named(sem.facts.roles).every((n) => colNameSet.has(n)) ? sem : undefined;
  const cols = applyLocalHints(
    rawCols,
    validSem?.facts.roles.dimensions,
    validSem?.facts.roles.identifiers,
    tableRTypes(tbl as unknown as object),
  );
  const scanPlan: PlanNode = Object.freeze({ kind: "scan", database: "local", table: "local", final: false });
  const initFacts: Facts = validSem ? { ...validSem.facts, dropped: null, verb: 0 } : NONE;
  const initProof: Proof = validSem
    ? Object.freeze({
        unique: validSem.proof.unique,
        laws: Object.freeze([]),
        entries: Object.freeze([]),
        refused: undefined,
        ...(validSem.proof.domainProofs ? { domainProofs: validSem.proof.domainProofs } : {}),
        ...(validSem.proof.totalOrder ? { totalOrder: true } : {}),
        ...(validSem.proof.orderCols ? { orderCols: validSem.proof.orderCols } : {}),
      })
    : NO_PROOF;
  const initColSpecs: readonly Col[] = Object.freeze(cols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
  LOCAL_SCAN_META.set(scanPlan, { cols: initColSpecs, facts: initFacts });
  return new LocalFrameImpl(
    table as unknown as Table,
    cols,
    [],
    scanPlan,
    initFacts,
    initProof,
    EMPTY_BINDINGS,
    atMostOneRow(initProof, initFacts),
    nowNs,
  ) as unknown as LocalFrame<any>;
}

registerToLocal(toLocal as unknown as ToLocalFactory);
