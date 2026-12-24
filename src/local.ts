// Local execution: listed subset of verbs over a fetched Table (§3.2, §5.7; M5 #49, decisions 0097, 0118, 0122, 0129, 0133, 0151, 0159, 0172, 0178, 0179, 0183, 0188).
//
// Runs `.c`/`.col()`, `filter`, `qualify`, `select` (names, rename/callback records, mixed items, computed projections),
// `selectMatching`, `drop`, `dropMatching`, `rename`, `renameWith`, `assign`, `assignEach`, `fillNull`, `dropNull`,
// `cast`, `explode`, `distinct`, `distinctValues`, `valueCounts`, `countBy`, `nanToNull`, `last`, `sortBy`, `limit`,
// `limitBy`, `topN`, `dedup`, `head`, `show`, `one`, `maybeOne`, `scalar`, `toArrow`, `union`, `unionByName`, `latestBy`,
// `pipe`, `tap`, `untyped`, `typed`, `info`, `ledger`, `describe`, `expect` (`unique`/`notNull`/`between`/`in`/`matches`),
// whole-frame `agg()`, `groupBy()` (variadic/mixed computed keys & `{ dropNull }`)`.agg()`/`.count()`/`.withTotals()`,
// `withTotals()`, `pivot()`, `resample().agg()` (`none`/`locf`/`zero`/`linear` + `stalenessCap`), `.over()`/`.cum()`/
// `.roll()`/`shift`/`diff`/`pctChange`, `ewm()`, all 101 core built-ins, `map.at()`, `relativeTime` (`ago()`/
// `now()` with explicit `{ now }`), `join`/`leftJoin`/`semiJoin`/`antiJoin` (`inner`/`left`/`full`/`semi`/
// `anti` + `where`), and `asofJoin` in memory over a `Table`, parity-tested against ClickHouse on the fixtures.
// Anything outside the listed subset throws `ChdfError("E-UNSUPPORTED-LOCAL", ...)`.
//
// Pure & synchronous (L10), immutable & non-thenable (L1, L2), zero runtime dependencies,
// and tree-shakeable when unused by a `chdf` consumer (§3.2, decision 0097).

import type {
  AggRecord,
  AnyTable,
  Builtin,
  CanonicalText,
  ChDtype,
  ColumnStorage,
  ColumnSummary,
  Completeness,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  Domain,
  Duration,
  DynamicSchema,
  Field,
  FixedDuration,
  FrameInfo,
  Ident,
  InstantValue,
  Law,
  LawResult,
  Ledger,
  LedgerEntry,
  LocalFrame,
  LocalFrameOptions,
  Profile,
  ResultColumn,
  ResultMeta,
  RowOf,
  SampleSpec,
  Schema,
  Table,
  WindowFunnelMode,
} from "../spec/contracts.ts";
import { BUILTIN_INFER, BUILTIN_LOCAL, commonBuiltInType } from "./builtins.ts";
import { ident, userName } from "./classify.ts";
import { registerToLocal, type ToLocalFactory } from "./codec.ts";
import { civilDate, daysFromCivil, formatDecimal, instantISO, isDateValue, isDecimalValue, isInstantValue, parseDtype } from "./dtype.ts";
import { ChdfError, fail, nearest, notYet } from "./errors.ts";
import {
  allowedSatisfies,
  boundValFromLaw,
  boundsSatisfy,
  collectPredicateDomainProofs,
  compareBoundVals,
  exprIsApprox,
  lawText,
  parseExpectArgs,
  stripNotNull,
  unionDomainProof,
  type BoundVal,
  type ColumnDomainProof,
} from "./evidence.ts";
import {
  ASOF_JOINS,
  DIRECTIONS,
  Ex,
  FILLS,
  FLAGS,
  INSTANT,
  LABELS,
  NOW,
  Placeholder,
  RANKED,
  SCALAR_LIT,
  ago,
  choice,
  closed,
  count,
  isEx,
  list,
  lit,
  literal,
  natural,
  relativeDate,
  resolveDeferred,
  row as assertRow,
  sortKey,
  stringTest,
  type FormulaScope,
  type Node,
  type SortKey,
} from "./expr.ts";
import { canonicalText } from "./plan.ts";
import { canonical, duration, fixedDuration, parseSample } from "./value.ts";
import { INSPECT, formatProfile, formatTablePreview } from "./format.ts";
import { JOINED, within } from "./formula.ts";
import { said, tabled } from "./info.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  decodeUtf8Slice,
  readWide,
  unwrapDtype,
  type ColumnInit,
} from "./result.ts";
import { walkExpr } from "./rewrite.ts";
import { localFrameData, localSubquery, registerLocalFrameData, registerLocalSubquery, registerSubqueryFrame, subqueryFrame } from "./semantics.ts";
import type { Col } from "./sql.ts";
import { atMost, given, strict } from "./takes.ts";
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
  negatedType,
  nullable,
  powerType,
  quotientType,
  quoteLabel,
  resolveUnionSchema,
  t,
  temporalCastRefusal,
  tzName,
  unionColType,
  type RType,
  type TypeSpecImpl,
} from "./types.ts";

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
    `${detail} Local execution covers .c/.col(), filter, qualify, select, selectMatching, drop, dropMatching, rename, renameWith, assign, assignEach, fillNull, dropNull, cast, explode, unpivot, sample, distinct, distinctValues, valueCounts, countBy, nanToNull, last, sortBy, limit, limitBy, topN, dedup, head, show, one, maybeOne, scalar, exists, count, toArrow, union, unionByName, latestBy, pipe, tap, untyped, typed, info, ledger, describe, expect (unique/notNull/between/in/matches), agg, groupBy().agg()/count()/withTotals()/withRollup()/withCube(), withTotals, pivot, resample().agg(), over/cum/roll/shift windows, ewm, quantiles, topK, windowFunnel, all 101 core built-ins, map.at, relativeTime (with explicit { now }), join/leftJoin/semiJoin/antiJoin (inner, left, full, semi, anti, where), and asofJoin.`,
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
): void {
  switch (node.kind) {
    case "col":
    case "lit":
    case "var":
    case "relativeTime":
      return;
    case "unary":
      validateNode(node.arg, allowAgg, allowWindow, windowKind);
      return;
    case "bin":
      validateNode(node.lhs, allowAgg, allowWindow, windowKind);
      validateNode(node.rhs, allowAgg, allowWindow, windowKind);
      return;
    case "decimalDiv":
      validateNode(node.num, allowAgg, allowWindow, windowKind);
      validateNode(node.den, allowAgg, allowWindow, windowKind);
      return;
    case "in":
      validateNode(node.arg, allowAgg, allowWindow, windowKind);
      for (const v of node.values) validateNode(v, allowAgg, allowWindow, windowKind);
      return;
    case "case":
      for (const [w, th] of node.branches) {
        validateNode(w, allowAgg, allowWindow, windowKind);
        validateNode(th, allowAgg, allowWindow, windowKind);
      }
      if (node.otherwise) validateNode(node.otherwise, allowAgg, allowWindow, windowKind);
      return;
    case "cast":
    case "as":
      validateNode(node.arg, allowAgg, allowWindow, windowKind);
      return;
    case "at":
      validateNode(node.base, allowAgg, allowWindow, windowKind);
      validateNode(node.key, allowAgg, allowWindow, windowKind);
      return;
    case "lambda":
      validateNode(node.body, allowAgg, allowWindow, windowKind);
      return;
    case "builtin": {
      const entry = BUILTIN_LOCAL[node.name as Builtin];
      if (!entry?.supported) unsupported(entry?.reason ?? `Built-in ${JSON.stringify(node.name)} is not supported in toLocal().`);
      for (const arg of node.args) validateNode(arg, allowAgg, allowWindow, windowKind);
      return;
    }
    case "shift":
      if (!allowWindow) unsupported("shift() is only supported inside row expressions in toLocal().");
      if (!node.orderBy.length) fail("E-ORDER", "shift() requires orderBy in toLocal().");
      for (const k of node.orderBy) {
        if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
        validateNode(k.expr, false, false);
      }
      for (const b of node.by) validateNode(b, false, false);
      validateNode(node.arg, false, true);
      return;
    case "window":
      if (!allowWindow) unsupported("Window expressions are only supported inside row positions in toLocal().");
      for (const b of node.scope.by) validateNode(b, false, false);
      if (node.scope.kind === "cum") {
        if (!node.scope.orderBy.length) fail("E-ORDER", "cum() requires orderBy in toLocal().");
        for (const k of node.scope.orderBy) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false);
        }
      } else if (node.scope.kind === "roll") {
        if (node.scope.frame.kind === "rows") {
          if (!node.scope.frame.orderBy.length) fail("E-ORDER", "roll({ rows }) requires orderBy in toLocal().");
          for (const k of node.scope.frame.orderBy) {
            if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
            validateNode(k.expr, false, false);
          }
        } else {
          if (node.scope.frame.on.kind === "col" && node.scope.frame.on.name === "") {
            fail("E-ORDER", "roll({ window }) requires an `on` column in toLocal().");
          }
          validateNode(node.scope.frame.on, false, false);
        }
      } else if (node.scope.kind !== "over") {
        unsupported(`Window scope ${JSON.stringify((node.scope as { kind: string }).kind)} is not supported in toLocal().`);
      }
      validateNode(node.body, true, false, node.scope.kind);
      return;
    case "agg":
      if (!allowAgg) unsupported(`Aggregate ${JSON.stringify(node.kernel)} is only supported inside agg(), groupBy().agg(), or window expressions.`);
      if (!ALLOWED_KERNELS.has(node.kernel)) unsupported(`Reduction ${JSON.stringify(node.kernel)} is not supported in toLocal().`);
      if (RANKED_KERNELS.has(node.kernel)) {
        if (windowKind !== "over" || node.where || node.distinct) {
          fail("E-COMBO", `${node.kernel}() is a ranking function and must be used inside over() without where() or distinct().`);
        }
        if (!node.options.orderBy?.length) fail("E-ORDER", `${node.kernel}() requires orderBy in toLocal().`);
        for (const k of node.options.orderBy) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false);
        }
      } else if (node.kernel === "first" || node.kernel === "last" || node.kernel === "ewm") {
        if (!node.options.orderBy?.length) fail("E-ORDER", `${node.kernel}() requires orderBy in toLocal().`);
        for (const k of node.options.orderBy) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false);
        }
      } else if (node.kernel === "windowFunnel") {
        if (node.args[0]?.kind === "col" && node.args[0].name === "") {
          fail("E-TYPE", "windowFunnel() without { on } requires an annotated eventTime column; pass { on } explicitly.");
        }
      } else if ((node.kernel === "argMax" || node.kernel === "argMin") && node.options.orderBy?.length) {
        for (const k of node.options.orderBy) {
          if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
          validateNode(k.expr, false, false);
        }
      }
      for (const arg of node.args) validateNode(arg, false, false);
      if (node.where) validateNode(node.where, false, false);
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
      validateNode(node.arg, allowAgg, allowWindow, windowKind);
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
    default:
      return v;
  }
}

function fromLiteral(typeText: string, value: unknown): TypedVal {
  const dtype = parseDtype(typeText);
  const base = unwrapDtype(dtype);
  if (value === null) return { v: null, base };
  if (base.kind === "array" && Array.isArray(value)) {
    const itemBase = unwrapDtype(base.item);
    const itemText = dtypeToText(base.item);
    return { v: value.map((el) => fromInternal(fromLiteral(itemText, el).v, itemBase)), base };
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
const encodeUtf8 = (s: string): Uint8Array => (utf8Encoder ??= new TextEncoder()).encode(s);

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
  return unsupported(`Comparison between ${ab.kind} and ${bb.kind} is not supported in toLocal().`);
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

interface LocalData {
  readonly cols: readonly LocalCol[];
  readonly colData: readonly (readonly unknown[])[];
  readonly numRows: number;
  readonly order: "total" | "arbitrary";
}

function readTableData(table: Table): LocalData {
  // Touching numRows / columns / col() immediately enforces E-DETACHED.
  const n = table.numRows;
  const cols = table.columns.map(toLocalCol);
  const colData: unknown[][] = cols.map((c) => {
    const col = table.col(c.info.name);
    const out = new Array<unknown>(n);
    for (let i = 0; i < n; i++) out[i] = toInternal(col.get(i), c.base);
    return out;
  });
  return { cols, colData, numRows: n, order: table.meta.order };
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

export function buildColumn(info: ResultColumn, values: readonly unknown[]): ColumnInit {
  const n = values.length;
  const base = unwrapDtype(info.dtype);
  let nullCount = 0;
  let validity: Uint8Array | undefined;
  for (let i = 0; i < n; i++) {
    if (values[i] === null) nullCount++;
  }
  if (nullCount > 0) {
    validity = new Uint8Array((n + 7) >> 3);
    for (let i = 0; i < n; i++) {
      if (values[i] !== null) validity[i >> 3]! |= 1 << (i & 7);
    }
  }

  let storage: ColumnStorage;
  let readValue: (row: number) => unknown;

  switch (base.kind) {
    case "int": {
      if (base.bits === 8) {
        const arr = base.signed ? new Int8Array(n) : new Uint8Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
        storage = { kind: base.signed ? "int8" : "uint8", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else if (base.bits === 16) {
        const arr = base.signed ? new Int16Array(n) : new Uint16Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
        storage = { kind: base.signed ? "int16" : "uint16", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else if (base.bits === 32) {
        const arr = base.signed ? new Int32Array(n) : new Uint32Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
        storage = { kind: base.signed ? "int32" : "uint32", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else if (base.bits === 64) {
        const arr = base.signed ? new BigInt64Array(n) : new BigUint64Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as bigint;
        storage = { kind: base.signed ? "int64" : "uint64", values: arr } as ColumnStorage;
        readValue = (r) => arr[r]!;
      } else {
        const limbsPerValue = base.bits === 128 ? 2 : 4;
        const limbs = new BigUint64Array(n * limbsPerValue);
        for (let i = 0; i < n; i++) if (values[i] !== null) writeWide(limbs, i, limbsPerValue, values[i] as bigint);
        storage = { kind: "wide", limbs, limbsPerValue, signed: base.signed };
        readValue = (r) => readWide(limbs, r, limbsPerValue, base.signed);
      }
      break;
    }
    case "float": {
      const arr = base.bits === 32 ? new Float32Array(n) : new Float64Array(n);
      for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as number;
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
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(checkDecimalBits(values[i] as bigint, base, "Decimal value"));
        storage = { kind: "int32", values: arr };
        readValue = (r) => new DecimalValueImpl(BigInt(arr[r]!), scale);
      } else if (precision <= 18) {
        const arr = new BigInt64Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = checkDecimalBits(values[i] as bigint, base, "Decimal value");
        storage = { kind: "int64", values: arr };
        readValue = (r) => new DecimalValueImpl(arr[r]!, scale);
      } else {
        const limbsPerValue = precision <= 38 ? 2 : 4;
        const limbs = new BigUint64Array(n * limbsPerValue);
        for (let i = 0; i < n; i++) if (values[i] !== null) writeWide(limbs, i, limbsPerValue, checkDecimalBits(values[i] as bigint, base, "Decimal value"));
        storage = { kind: "wide", limbs, limbsPerValue, signed: true };
        readValue = (r) => new DecimalValueImpl(readWide(limbs, r, limbsPerValue, true), scale);
      }
      break;
    }
    case "date": {
      if (base.wide) {
        const arr = new Int32Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
        storage = { kind: "int32", values: arr };
        readValue = (r) => new DateValueImpl(arr[r]!);
      } else {
        const arr = new Uint16Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
        storage = { kind: "uint16", values: arr };
        readValue = (r) => new DateValueImpl(arr[r]!);
      }
      break;
    }
    case "datetime": {
      const arr = new Uint32Array(n);
      for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
      storage = { kind: "uint32", values: arr };
      const tz = base.timezone;
      readValue = (r) => new InstantValueImpl(BigInt(arr[r]!), 0, tz);
      break;
    }
    case "datetime64": {
      const arr = new BigInt64Array(n);
      for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as bigint;
      storage = { kind: "int64", values: arr };
      const prec = base.precision as DateTimePrecision;
      const tz = base.timezone;
      readValue = (r) => new InstantValueImpl(arr[r]!, prec, tz);
      break;
    }
    case "string":
    case "enum":
    case "uuid":
    case "ipv4":
    case "ipv6": {
      const encoded: Uint8Array[] = new Array(n);
      let total = 0;
      const offsets = new Int32Array(n + 1);
      for (let i = 0; i < n; i++) {
        const s = values[i] === null ? "" : String(values[i]);
        const b = encodeUtf8(s);
        encoded[i] = b;
        offsets[i] = total;
        total += b.length;
      }
      offsets[n] = total;
      const bytes = new Uint8Array(total);
      for (let i = 0; i < n; i++) bytes.set(encoded[i]!, offsets[i]!);
      storage = { kind: "utf8", offsets, bytes };
      readValue = (r) => decodeUtf8Slice(bytes, offsets[r]!, offsets[r + 1]!);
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

function buildTable<S extends Schema>(data: LocalData, metaInfo: LocalResultMetaInfo, ledger: Ledger = EMPTY_LEDGER): Table<S> {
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
  return new TableImpl(data.numRows, inits, meta) as unknown as Table<S>;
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
      if (node.op === "EQ" || node.op === "NEQ" || node.op === "LT" || node.op === "LTE" || node.op === "GT" || node.op === "GTE" || node.op === "AND" || node.op === "OR") {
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
    case "in":
      return nullable(BOOL, inferNodeRt(node.arg, cols, varRts, rightCols).nullable);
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
      const rts: RType[] = node.branches.map(([, th]) => inferNodeRt(th, cols, varRts, rightCols));
      if (node.otherwise) rts.push(inferNodeRt(node.otherwise, cols, varRts, rightCols));
      if (!rts.length) return FLOAT;
      const common = commonBuiltInType(rts, rts[0]!);
      const base = common.kind === "any" || common.text === "" ? rts[0]! : common;
      const isFill =
        node.branches.length === 1 &&
        node.otherwise !== null &&
        node.branches[0]![0].kind === "unary" &&
        node.branches[0]![0].op === "IS_NULL" &&
        (node.branches[0]![0].arg === node.otherwise || canonicalText(node.branches[0]![0].arg) === canonicalText(node.otherwise));
      const isNull = isFill ? rts[0]!.nullable : node.otherwise === null || rts.some((r) => r.nullable);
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

function dtypeToText(d: ChDtype): string {
  switch (d.kind) {
    case "bool": return "Bool";
    case "int": return `${d.signed ? "" : "U"}Int${d.bits}`;
    case "float": return `Float${d.bits}`;
    case "decimal": return `Decimal(${d.precision}, ${d.scale})`;
    case "string": return d.fixed === undefined ? "String" : `FixedString(${d.fixed})`;
    case "date": return d.wide ? "Date32" : "Date";
    case "datetime": return d.timezone ? `DateTime('${d.timezone}')` : "DateTime";
    case "datetime64": return d.timezone ? `DateTime64(${d.precision}, '${d.timezone}')` : `DateTime64(${d.precision})`;
    case "enum": return `Enum${d.bits}(${d.members.map(([l, v]) => `${quoteLabel(l)} = ${v}`).join(", ")})`;
    case "uuid": return "UUID";
    case "ipv4": return "IPv4";
    case "ipv6": return "IPv6";
    case "array": return `Array(${dtypeToText(d.item)})`;
    case "map": return `Map(${dtypeToText(d.key)}, ${dtypeToText(d.value)})`;
    case "tuple": return `Tuple(${d.elements.map((e) => (e.name ? `${e.name} ${dtypeToText(e.dtype)}` : dtypeToText(e.dtype))).join(", ")})`;
    case "nullable": return `Nullable(${dtypeToText(d.inner)})`;
    case "lowCardinality": return `LowCardinality(${dtypeToText(d.inner)})`;
    case "simpleAggregateFunction": return `SimpleAggregateFunction(${d.fn}, ${dtypeToText(d.inner)})`;
    case "json": return d.text ?? "JSON";
    case "opaque": return d.text;
    default: return "String";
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

function parseDateTimeString(raw: string, prec: number): bigint {
  const s = raw.trim();
  const label = prec === 0 ? "DateTime" : `DateTime64(${prec})`;
  if (DATE_CAST_RE.test(s)) {
    const secs = parseDateString(s, true) * 86_400n;
    if (prec === 0 && (secs < 0n || secs > 4294967295n)) fail("E-TYPE", `Timestamp ${JSON.stringify(raw)} is out of range for DateTime.`);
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
  if (prec === 0) {
    if (secs < 0n || secs > 4294967295n) fail("E-TYPE", `Timestamp ${JSON.stringify(raw)} is out of range for DateTime.`);
    return secs;
  }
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
        ticks = parseDateTimeString(inner.v, tp);
      } else {
        return fail("E-TYPE", `Cannot cast ${inner.base.kind} to ${dtypeToText(target)}.`);
      }
      if (target.kind === "datetime" && (ticks < 0n || ticks > 4294967295n)) fail("E-TYPE", `Timestamp is out of range for DateTime.`);
      if (target.kind === "datetime64" && tp === 9 && (ticks < -(1n << 63n) || ticks > (1n << 63n) - 1n)) fail("E-TYPE", `Timestamp is out of range for DateTime64(9).`);
      return { v: ticks, base: target };
    }
    case "string": {
      if (inner.base.kind === "decimal") return { v: new DecimalValueImpl(inner.v as bigint, inner.base.scale).toString(), base: target };
      if (inner.base.kind === "date") return { v: new DateValueImpl(Number(inner.v as bigint)).toISOString(), base: target };
      if (inner.base.kind === "datetime") return { v: new InstantValueImpl(inner.v as bigint, 0, inner.base.timezone).toISOString(), base: target };
      if (inner.base.kind === "datetime64") return { v: new InstantValueImpl(inner.v as bigint, inner.base.precision as DateTimePrecision, inner.base.timezone).toISOString(), base: target };
      if (inner.base.kind === "bool") return { v: inner.v ? "true" : "false", base: target };
      if (inner.base.kind === "float") {
        const x = inner.v as number;
        return { v: Number.isNaN(x) ? "nan" : x === Infinity ? "inf" : x === -Infinity ? "-inf" : Object.is(x, -0) ? "-0" : String(x), base: target };
      }
      if (typeof inner.v === "bigint") return { v: inner.v.toString(), base: target };
      if (typeof inner.v === "string") return { v: inner.v, base: target };
      return { v: canonicalLocalValue(inner.v, inner.base) ?? "", base: target };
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
    if (typeof v === "number" && Number.isNaN(v)) continue;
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
      if (target.v === null) return { v: null, base: BOOL_DTYPE };
      if (typeof target.v === "number" && Number.isNaN(target.v)) return { v: false, base: BOOL_DTYPE };
      for (const item of items) {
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
        if (l.v === null && r.v === null) return { v: true, base: BOOL_DTYPE };
        if (l.v === null || r.v === null) return { v: false, base: BOOL_DTYPE };
        if ((typeof l.v === "number" && Number.isNaN(l.v)) || (typeof r.v === "number" && Number.isNaN(r.v))) {
          return { v: false, base: BOOL_DTYPE };
        }
        return { v: compareNonNull(l.v, l.base, r.v, r.base, false) === 0, base: BOOL_DTYPE };
      }
      if (l.v === null || r.v === null) {
        return { v: null, base: binaryResultBase(node.op, l.base, r.base) };
      }
      if (node.op === "EQ" || node.op === "NEQ" || node.op === "LT" || node.op === "LTE" || node.op === "GT" || node.op === "GTE") {
        const lNaN = typeof l.v === "number" && Number.isNaN(l.v);
        const rNaN = typeof r.v === "number" && Number.isNaN(r.v);
        if (lNaN || rNaN) return { v: node.op === "NEQ", base: BOOL_DTYPE };
        const c = compareNonNull(l.v, l.base, r.v, r.base, false);
        const res = node.op === "EQ" ? c === 0 : node.op === "NEQ" ? c !== 0 : node.op === "LT" ? c < 0 : node.op === "LTE" ? c <= 0 : node.op === "GT" ? c > 0 : c >= 0;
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
      if (target.v === null) return { v: null, base: BOOL_DTYPE };
      let sawNull = false;
      for (const itemNode of node.values) {
        const item = evalRowExpr(itemNode, rowIdx, data, colIndex, env, winCache);
        if (item.v === null) {
          sawNull = true;
          continue;
        }
        const tNaN = typeof target.v === "number" && Number.isNaN(target.v);
        const iNaN = typeof item.v === "number" && Number.isNaN(item.v);
        if (!tNaN && !iNaN && compareNonNull(target.v, target.base, item.v, item.base, false) === 0) {
          return { v: true, base: BOOL_DTYPE };
        }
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
      if (recv.v === null && node.name !== "coalesce" && node.name !== "str.split" && node.name !== "str.extractAll" && node.name !== "jsonKeys") {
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
    const baseMatching = node.where
      ? rowIndices.filter((r) => evalRowExpr(node.where!, r, data, colIndex, undefined, winCache).v === true)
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
            const val = tv.base.kind === "float" && Object.is(tv.v, -0) ? 0 : tv.v;
            counts.set(key, { val, count: 1, first: seq++ });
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
        if (!order.length) fail("E-ORDER", `${node.kernel}() requires orderBy in toLocal().`);
        const seen: { val: TypedVal; keys: TypedVal[] }[] = [];
        for (const r of matching) {
          const val = evalRowExpr(node.args[0]!, r, data, colIndex, undefined, winCache);
          if (val.v === null) continue;
          const keys = order.map((k) => evalRowExpr(k.expr, r, data, colIndex, undefined, winCache));
          seen.push({ val, keys });
        }
        if (seen.length === 0) {
          return { v: argBase.kind === "array" || argBase.kind === "map" ? defaultValueForDtype(argBase) : null, base: argBase };
        }
        seen.sort((a, b) => {
          for (let i = 0; i < order.length; i++) {
            const c = compareSortKey(a.keys[i]!.v, b.keys[i]!.v, a.keys[i]!.base, order[i]!);
            if (c !== 0) return c;
          }
          return 0;
        });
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
          out.push(tv.base.kind === "float" && Object.is(tv.v, -0) ? 0 : tv.v);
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
        case "builtin": return { ...n, args: n.args.map(rewrite) };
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

interface LocalJoinStep {
  readonly kind: "join";
  readonly right: LocalFrameImpl;
  readonly pairs: readonly (readonly [left: string, right: string])[];
  readonly where: readonly Node[];
  readonly how: LocalJoinHow;
  readonly nullsEqual: boolean;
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

interface LocalProof {
  readonly unique: readonly (readonly string[])[];
  readonly domainProofs: ReadonlyMap<string, ColumnDomainProof>;
  readonly laws: readonly LawResult[];
  readonly entries: readonly LedgerEntry[];
}

const EMPTY_LEDGER: Ledger = /* @__PURE__ */ Object.freeze({ laws: /* @__PURE__ */ Object.freeze([]), entries: /* @__PURE__ */ Object.freeze([]) });
const EMPTY_LOCAL_PROOF: LocalProof = /* @__PURE__ */ Object.freeze({
  unique: /* @__PURE__ */ Object.freeze([]),
  domainProofs: /* @__PURE__ */ new Map(),
  laws: /* @__PURE__ */ Object.freeze([]),
  entries: /* @__PURE__ */ Object.freeze([]),
});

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
  return null;
}

const isCompositeBase = (base: ChDtype): boolean =>
  base.kind === "array" || base.kind === "map" || base.kind === "tuple";

/** ClickHouse default value for non-nullable composite columns on unmatched `leftJoin` rows. */
function defaultValueForDtype(d: ChDtype): unknown {
  if (d.kind === "nullable") return null;
  if (d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") return defaultValueForDtype(d.inner);
  switch (d.kind) {
    case "array": return [];
    case "map": return new Map();
    case "tuple": return Object.freeze(d.elements.map((e) => defaultValueForDtype(e.dtype)));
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
    return col.info.name === name ? col : toLocalCol(Object.freeze({ ...col.info, name }));
  }
  return toLocalCol(makeNullableCol(name, col.base, col.info.typeText));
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
      const caches = step.predicates.map((pred) => evalWindowsForExpr(pred, data, colIndex));
      const kept: number[] = [];
      for (let r = 0; r < data.numRows; r++) {
        let pass = true;
        for (let p = 0; p < step.predicates.length; p++) {
          if (evalRowExpr(step.predicates[p]!, r, data, colIndex, undefined, caches[p]).v !== true) {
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

      let whereMatches: ((l: number, r: number) => boolean) | undefined;
      if (step.where.length > 0) {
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
            case "builtin": return { ...n, args: n.args.map(rewriteJoinCol) };
            case "lambda": return { ...n, body: rewriteJoinCol(n.body) };
            default: return n;
          }
        };
        const compiledWhere = step.where.map(rewriteJoinCol);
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
      const emitLeft = (lRow: number): void => {
        for (let i = 0; i < lCount; i++) {
          const raw = data.colData[i]![lRow]!;
          outData[i]!.push(
            isFull && lKeyToRKey.has(i)
              ? castFullKeyVal(raw, data.cols[i]!.base, step.leftOutCols[i]!.base)
              : raw,
          );
        }
      };

      for (let l = 0; l < data.numRows; l++) {
        const key = compositeKey(data, lKeyIdxs, l);
        const bucket = key !== null ? rIndex.get(key) : undefined;
        const matches = bucket && whereMatches ? bucket.filter((r) => whereMatches!(l, r)) : bucket;
        if (matches && matches.length > 0) {
          for (const r of matches) {
            matchedRight?.add(r);
            emitLeft(l);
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
            outData[statusSlot]!.push(evalRowExpr(step.validate.valid, best.row, rData, rColIndex).v === true ? "valid" : "invalid");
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
  readonly #fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCapNs?: bigint };
  readonly #by: readonly string[];
  readonly #bucketCol: LocalCol;

  constructor(
    frame: LocalFrameImpl,
    on: string,
    every: Duration,
    tz: string | undefined,
    label: "left" | "right",
    fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCapNs?: bigint },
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

function localDomainOf(rt: RType): Domain {
  if (rt.kind === "enum" || rt.kind === "bool") {
    return Object.freeze({
      list: Object.freeze({
        standing: "closed" as const,
        sources: Object.freeze(["type" as const]),
        values: Object.freeze((rt.labels ?? ["true", "false"]).map((value) => Object.freeze({ value }))),
      }),
    });
  }
  return Object.freeze({});
}

class LocalFrameImpl {
  readonly #source: Table;
  readonly #cols: readonly LocalCol[];
  readonly #ns: Namespace;
  readonly #steps: readonly LocalStep[];
  readonly #atMostOneRow: boolean;
  readonly #proof: LocalProof;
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
    atMostOneRow = false,
    proof: LocalProof = EMPTY_LOCAL_PROOF,
    nowNs?: bigint,
    reuseNs?: Namespace,
    groupOrigin?: LocalGroupOrigin,
  ) {
    this.#source = source;
    this.#cols = Object.freeze(cols);
    this.#ns = reuseNs ?? makeNamespace(this.#cols);
    this.c = this.#ns;
    this.#steps = Object.freeze(steps);
    this.#atMostOneRow = atMostOneRow;
    this.#proof = proof;
    this.#nowNs = nowNs;
    this.#groupOrigin = groupOrigin;
    this.cols = Object.freeze(this.#cols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
    registerLocalFrameData(this, { cols: this.cols, atMostOneRow, run: () => this._run() });
    Object.freeze(this);
  }

  /** @internal */
  get _cols(): readonly LocalCol[] {
    return this.#cols;
  }

  /** @internal */
  get _proof(): LocalProof {
    return this.#proof;
  }

  /** @internal */
  _run(execNowOverride?: bigint): LocalData {
    const prevSub = activeSubCache;
    const prevInSub = activeInSubCache;
    const prevNow = activeNowNs;
    const prevDefaultNow = activeDefaultNowNs;
    const prevExecNow = activeExecNowNs;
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
    }
  }

  #derive(
    cols: readonly LocalCol[],
    steps: readonly LocalStep[],
    atMostOneRow = this.#atMostOneRow,
    proof = this.#proof,
    groupOrigin?: LocalGroupOrigin,
  ): LocalFrame {
    const nextNs = cols === this.#cols ? this.#ns : makeNamespace(cols, undefined, this.#ns);
    return new LocalFrameImpl(this.#source, cols, steps, atMostOneRow, proof, this.#nowNs, nextNs, groupOrigin) as unknown as LocalFrame;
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
    const node = closed(ex.node, what);
    validateNode(node, false, true);
    if (node.kind === "window" && node.scope.kind === "roll") {
      const wBase = inferNodeBase(node.body, this.#cols);
      if (wBase.kind === "array" || wBase.kind === "map" || (wBase.kind === "opaque" && !wBase.text.startsWith("JSON"))) {
        notYet(`Compiling roll() on ${wBase.kind}`, "ClickHouse cannot make an Array, Map, or non-nullable opaque type NULL below minPeriods or on a NULL time key; use over() or cum() instead.");
      }
    }
    if (node.kind === "col") {
      const src = this.#cols.find((c) => c.info.name === node.name);
      if (src) {
        const localCol = name === src.info.name ? src : toLocalCol(Object.freeze({ ...src.info, name }));
        return Object.freeze([node, localCol] as const);
      }
    }
    const rt = ex.rt.kind !== "any" && ex.rt.text ? ex.rt : inferNodeRt(node, this.#cols);
    const base = rtToBase(rt);
    const text = rt.text || dtypeToText(base);
    const info: ResultColumn =
      rt.nullable && base.kind !== "array" && base.kind !== "map" && !(base.kind === "opaque" && !base.text.startsWith("JSON"))
        ? makeNullableCol(name, base, text)
        : Object.freeze({ name, typeText: text, dtype: base });
    return Object.freeze([node, toLocalCol(info)] as const);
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
      const node = closed(ex.node, "A predicate");
      validateNode(node, false, allowWindow);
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
          const isInList = Array.isArray(value) && (col.rt.kind !== "array" || (value.length > 0 && value.every(Array.isArray)));
          const expr = isInList ? col.isIn(value) : col.eq(resolveDeferred(value, scope));
          const node = closed(expr.node, "A predicate");
          validateNode(node, false, true);
          checkTemporalCasts(node, this.#cols);
          nodes.push(node);
        }
      } else {
        this.#criteria(pred, nodes);
      }
    }
    if (nodes.length === 0) return this as unknown as LocalFrame;
    const domainProofs = new Map(this.#proof.domainProofs);
    collectPredicateDomainProofs(nodes, domainProofs);
    const nextProof: LocalProof = { ...this.#proof, domainProofs };
    return this.#derive(this.#cols, [...this.#steps, { kind: "filter", predicates: Object.freeze(nodes) }], this.#atMostOneRow, nextProof);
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
      for (const raw of names) {
        const col = this.#has(raw);
        if (seen.has(col.info.name)) fail("E-DUPCOL", `select() names ${JSON.stringify(col.info.name)} twice.`);
        seen.add(col.info.name);
        nextCols.push(col);
        nextNames.push(col.info.name);
      }
      const domainProofs = new Map([...this.#proof.domainProofs].filter(([k]) => seen.has(k)));
      const unique = Object.freeze(this.#proof.unique.filter((u) => u.every((k) => seen.has(k))));
      const nextProof: LocalProof = { ...this.#proof, domainProofs, unique };
      return this.#derive(nextCols, [...this.#steps, { kind: "select", names: Object.freeze(nextNames) }], this.#atMostOneRow, nextProof);
    }

    const rawEntries: [string, unknown][] = [];
    for (const item of names) {
      if (typeof item === "string") {
        const col = this.#has(item);
        rawEntries.push([col.info.name, col.info.name]);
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
        fail("E-TYPE", 'select() expects column names or { alias: "col" | expr | ((r) => expr) } records.');
      }
    }
    if (rawEntries.length === 0) fail("E-TYPE", "select() needs at least one column.");
    return this.#selectEntries(rawEntries, true);
  }

  #selectEntries(rawEntries: readonly [string, unknown][], allowStrings: boolean): LocalFrame {
    const seen = new Set<string>();
    const projEntries: (readonly [string, Node, ResultColumn])[] = [];
    const nextCols: LocalCol[] = [];
    const passMap = new Map<string, readonly string[]>();
    for (const [rawName, val] of rawEntries) {
      const name = localColName(rawName, "select");
      if (seen.has(name)) fail("E-DUPCOL", `select() names ${JSON.stringify(name)} twice.`);
      seen.add(name);
      const [node, localCol] = this.#inferRowCol(name, val, allowStrings);
      if (node.kind === "col") {
        const prev = passMap.get(node.name);
        passMap.set(node.name, prev ? [...prev, name] : [name]);
      }
      projEntries.push(Object.freeze([name, node, localCol.info] as const));
      nextCols.push(localCol);
    }

    const domainProofs = new Map<string, ColumnDomainProof>();
    for (const [src, targets] of passMap) {
      const p = this.#proof.domainProofs.get(src);
      if (p) for (const target of targets) domainProofs.set(target, p);
    }
    const unique: (readonly string[])[] = [];
    for (const u of this.#proof.unique) {
      if (u.every((k) => passMap.has(k))) {
        unique.push(Object.freeze(u.map((k) => passMap.get(k)![0]!)));
      }
    }
    const nextProof: LocalProof = { ...this.#proof, domainProofs, unique: Object.freeze(unique) };
    return this.#derive(
      nextCols,
      [...this.#steps, { kind: "project", entries: Object.freeze(projEntries) }],
      this.#atMostOneRow,
      nextProof,
    );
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
      if (typeof raw !== "string") fail("E-TYPE", `drop() takes column names, not ${typeof raw}.`);
      const col = this.#has(raw);
      if (dropped.has(col.info.name)) fail("E-DUPCOL", `drop() names ${JSON.stringify(col.info.name)} twice.`);
      dropped.add(col.info.name);
    }
    const nextCols = this.#cols.filter((c) => !dropped.has(c.info.name));
    if (nextCols.length === 0) fail("E-TYPE", "drop() cannot remove every column.");
    const kept = new Set(nextCols.map((c) => c.info.name));
    const domainProofs = new Map([...this.#proof.domainProofs].filter(([k]) => kept.has(k)));
    const unique = Object.freeze(this.#proof.unique.filter((u) => u.every((k) => kept.has(k))));
    const nextProof: LocalProof = { ...this.#proof, domainProofs, unique };
    return this.#derive(nextCols, [...this.#steps, { kind: "select", names: Object.freeze(nextCols.map((c) => c.info.name)) }], this.#atMostOneRow, nextProof);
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
      nextCols.push(target === col.info.name ? col : toLocalCol(Object.freeze({ ...col.info, name: target })));
    }
    const domainProofs = new Map([...this.#proof.domainProofs].map(([k, v]) => [mapping.get(k) ?? k, v]));
    const unique = Object.freeze(this.#proof.unique.map((u) => Object.freeze(u.map((k) => mapping.get(k) ?? k))));
    const nextProof: LocalProof = { ...this.#proof, domainProofs, unique };
    return this.#derive(nextCols, [...this.#steps, { kind: "rename", mapping }], this.#atMostOneRow, nextProof);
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
      const nextCols = [...this.#cols];
      const indexByName = new Map(this.#cols.map((c, i) => [c.info.name, i]));

      for (const [rawName, val] of entries) {
        const name = localColName(rawName, "assign");
        const ex = assertRow(resolveDeferred(val, this.#ns), `The column ${name}`);
        const node = closed(ex.node, `The column ${name}`);
        validateNode(node, false, true);
        checkTemporalCasts(node, this.#cols);
        if (node.kind === "window" && node.scope.kind === "roll") {
          const wBase = inferNodeBase(node.body, this.#cols);
          if (wBase.kind === "array" || wBase.kind === "map" || (wBase.kind === "opaque" && !wBase.text.startsWith("JSON"))) {
            notYet(`Compiling roll() on ${wBase.kind}`, "ClickHouse cannot make an Array, Map, or non-nullable opaque type NULL below minPeriods or on a NULL time key; use over() or cum() instead.");
          }
        }
        const rt = ex.rt.kind !== "any" && ex.rt.text ? ex.rt : inferNodeRt(node, this.#cols);
        const base = rtToBase(rt);
        const text = rt.text || dtypeToText(base);
        const info: ResultColumn =
          rt.nullable && base.kind !== "array" && base.kind !== "map" && !(base.kind === "opaque" && !base.text.startsWith("JSON"))
            ? makeNullableCol(name, base, text)
            : Object.freeze({ name, typeText: text, dtype: base });
        assigned.push(Object.freeze([name, node, info] as const));
        const localCol = toLocalCol(info);
        const idx = indexByName.get(name);
        if (idx !== undefined) nextCols[idx] = localCol;
        else {
          indexByName.set(name, nextCols.length);
          nextCols.push(localCol);
        }
      }

      const replaced = new Set(assigned.map(([n]) => n));
      const domainProofs = new Map(this.#proof.domainProofs);
      for (const n of replaced) domainProofs.delete(n);
      const unique = Object.freeze(this.#proof.unique.filter((u) => u.every((k) => !replaced.has(k))));
      const nextProof: LocalProof = { ...this.#proof, domainProofs, unique };
      return this.#derive(nextCols, [...this.#steps, { kind: "assign", entries: Object.freeze(assigned) }], this.#atMostOneRow, nextProof);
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
    if (search instanceof Placeholder) {
      return unsupported(`Placeholder search in ${what}() is not supported in toLocal().`);
    }
    if (typeof search !== "string") {
      return fail("E-TYPE", `${what}({ search }) expects a string or an untyped parameter (S25).`, {
        suggestion: "Pass a string, param(name), or param.optional(name).",
      });
    }
    const needle = new Ex(lit(search, t.String.rt), "row", t.String.rt, false);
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
    if (opts["on"] === undefined) {
      return fail("E-TYPE", "last() requires a time column, but no { on } option was passed and a LocalFrame has no eventTime role.", {
        suggestion: "Pass { on } naming the Date or timestamp column.",
      });
    }
    const on = this.#has(opts["on"]);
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
    const domainProofs = new Map(this.#proof.domainProofs);
    collectPredicateDomainProofs(nodes, domainProofs);
    const nextProof: LocalProof = { ...this.#proof, domainProofs };
    const step: LocalStep = Object.freeze({
      kind: "filter" as const,
      predicates: Object.freeze(nodes),
      ...(stepNowNs === undefined ? {} : { nowNs: stepNowNs }),
    });
    return this.#derive(this.#cols, [...this.#steps, step], this.#atMostOneRow, nextProof);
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
    const outCol = toLocalCol(outInfo);
    const replaceIdx = this.#cols.findIndex((c) => c.info.name === asName);
    if (asName !== col.info.name && replaceIdx >= 0) {
      fail("E-DUPCOL", `explode() output column ${JSON.stringify(asName)} already exists.`);
    }
    const nextCols = [...this.#cols];
    if (replaceIdx >= 0) nextCols[replaceIdx] = outCol;
    else nextCols.push(outCol);
    const domainProofs = new Map(this.#proof.domainProofs);
    domainProofs.delete(col.info.name);
    domainProofs.delete(asName);
    const nextProof: LocalProof = { ...this.#proof, domainProofs, unique: Object.freeze([]) };
    return this.#derive(nextCols, [...this.#steps, { kind: "explode", col: col.info.name, as: asName, outer, outCol }], false, nextProof);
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
    const domainProofs = new Map(this.#proof.domainProofs);
    for (const col of cols) domainProofs.delete(col.info.name);
    domainProofs.delete(nameAs);
    domainProofs.delete(valueAs);
    const nextProof: LocalProof = { ...this.#proof, domainProofs, unique: Object.freeze([]) };
    return this.#derive(
      [...preserved, nameCol, valueCol],
      [...this.#steps, { kind: "unpivot", columns: Object.freeze(cols.map((c) => c.info.name)), nameCol, valueCol }],
      false,
      nextProof,
    );
  }

  sample(rateOrRows: unknown, options?: unknown): LocalFrame {
    const spec = parseSample(rateOrRows, options);
    return this.#derive(this.#cols, [...this.#steps, { kind: "sample", spec }], this.#atMostOneRow, this.#proof);
  }

  distinct(): LocalFrame {
    const nextProof: LocalProof = {
      ...this.#proof,
      unique: Object.freeze([...this.#proof.unique, Object.freeze(this.#cols.map((c) => c.info.name))]),
    };
    return this.#derive(this.#cols, [...this.#steps, { kind: "distinct" }], this.#atMostOneRow, nextProof);
  }

  sortBy(...keys: readonly unknown[]): LocalFrame {
    const scope: FormulaScope = this.#ns;
    const parseOne = (key: unknown): SortKey => {
      const k = sortKey(key, (by) =>
        typeof by === "string"
          ? this.#ns[this.#has(by).info.name]!.node
          : closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key"),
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
    const nextOrigin = this.#groupOrigin && !parsed.some((k) => localHasWindowNode(k.expr))
      ? Object.freeze({ ...this.#groupOrigin, detail: this.#groupOrigin.detail ?? this, sortKeys: Object.freeze(parsed) })
      : undefined;
    return this.#derive(this.#cols, [...this.#steps, { kind: "sort", keys: Object.freeze(parsed) }], this.#atMostOneRow, this.#proof, nextOrigin);
  }

  limit(n: unknown, options?: unknown): LocalFrame {
    const count = natural(n, "limit() count", 0);
    let offset = 0;
    if (options !== undefined) {
      const opts = given(options, "limit", "offset");
      if (opts["offset"] !== undefined) offset = natural(opts["offset"], "limit() offset", 0);
    }
    return this.#derive(this.#cols, [...this.#steps, { kind: "limit", count, offset }], this.#atMostOneRow || count <= 1);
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
    return this.#derive(this.#cols, [...this.#steps, { kind: "limitBy", by: Object.freeze(by), count, offset }]);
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
            : closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key"),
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
        fail("E-TYPE", "groupBy() expects column names, a callback, or { name: expr | ((r) => expr) } records.");
      }
    } else {
      for (const item of rest) {
        if (typeof item === "string") {
          const col = this.#has(item);
          if (seen.has(col.info.name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(col.info.name)} twice.`);
          seen.add(col.info.name);
          const node = Object.freeze({ kind: "col" as const, name: col.info.name });
          keySpecs.push(Object.freeze([col.info.name, node, col] as const));
        } else if (item !== null && typeof item === "object" && !Array.isArray(item) && !isEx(item) && !(item instanceof Placeholder)) {
          this.#pushGroupRecord(item, seen, keySpecs);
        } else {
          fail("E-TYPE", "groupBy() arguments must be column names or { name: expr | ((r) => expr) } records (with an optional trailing { dropNull } object).");
        }
      }
    }
    return new LocalGroupedImpl(this, Object.freeze(keySpecs), dropNull);
  }

  agg(build: unknown): LocalFrame {
    return this._applyAgg([], build, false);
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
    if (opts["on"] === undefined) {
      return fail("E-ROLE", "resample() requires a time column, but no { on } option was passed and a LocalFrame has no eventTime role.", {
        suggestion: "Pass { on } naming the Date or timestamp column.",
      });
    }
    const on = this.#has(opts["on"]);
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
    const fill = {
      policy: choice(fillObj["policy"], "fill", ...FILLS) as "none" | "locf" | "zero" | "linear",
      ...(fillObj["stalenessCap"] === undefined ? {} : { stalenessCapNs: BigInt(fixedDuration(fillObj["stalenessCap"]).ns) }),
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
    fill: { readonly policy: "none" | "locf" | "zero" | "linear"; readonly stalenessCapNs?: bigint },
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
      const nextCols: LocalCol[] = [bucketCol, ...byCols];
      for (const [rawName, val] of entries) {
        const name = localColName(rawName, "agg");
        if (seen.has(name)) fail("E-DUPCOL", `agg() names ${JSON.stringify(name)} twice.`);
        seen.add(name);
        const ex = assertAgg(resolveDeferred(val, this.#ns), `The column ${name}`);
        const node = closed(ex.node, `The column ${name}`);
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
        nextCols.push(toLocalCol(info));
      }

      const resDomains = new Map([...this.#proof.domainProofs].filter(([k]) => by.includes(k)));
      const nextProof: LocalProof = {
        ...this.#proof,
        domainProofs: resDomains,
        unique: Object.freeze([Object.freeze([on, ...by])]),
      };
      const step: LocalResampleStep = Object.freeze({
        kind: "resample",
        on,
        every,
        tz,
        label,
        fill: Object.freeze({ ...fill }),
        bucketCol,
        by,
        measures: Object.freeze(measures),
      });
      return this.#derive(nextCols, [...this.#steps, step], false, nextProof);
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
            return toLocalCol(makeNullableCol(name, col.base, col.info.typeText));
          }
        }
        return col;
      });

      const seen = new Set<string>(keys.map(([n]) => n));
      const measures: (readonly [string, Node, ResultColumn])[] = [];
      const measureExs: (readonly [string, Ex])[] = [];
      const nextCols: LocalCol[] = [...keyOutCols];
      const keyPassThrough = new Map<string, string>();
      for (const [kName, kNode] of keys) {
        if (kNode.kind === "col") keyPassThrough.set(kNode.name, kName);
      }

      for (const [rawName, val] of entries) {
        const name = localColName(rawName, "agg");
        if (seen.has(name)) fail("E-DUPCOL", `agg() names ${JSON.stringify(name)} twice.`);
        seen.add(name);
        const ex = assertAgg(resolveDeferred(val, this.#ns), `The column ${name}`);
        const node = closed(ex.node, `The column ${name}`);
        validateNode(node, true);
        checkTemporalCasts(node, this.#cols);
        const info = inferMeasureCol(name, node, ex.rt, this.#cols);
        measures.push(Object.freeze([name, node, info] as const));
        measureExs.push(Object.freeze([name, ex] as const));
        nextCols.push(toLocalCol(info));
      }

      const aggDomains = new Map<string, ColumnDomainProof>();
      for (const [src, target] of keyPassThrough) {
        const p = this.#proof.domainProofs.get(src);
        const kept = p ? (modifier !== undefined ? stripNotNull(p) : p) : undefined;
        if (kept) aggDomains.set(target, kept);
      }
      const nextProof: LocalProof = {
        ...this.#proof,
        domainProofs: aggDomains,
        unique: modifier !== undefined ? Object.freeze([]) : Object.freeze([Object.freeze(keys.map(([n]) => n))]),
      };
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
      return this.#derive(
        nextCols,
        [...this.#steps, { kind: "agg", keys: keySteps, measures: Object.freeze(measures), dropNull, ...(modifier !== undefined ? { modifier } : {}) }],
        keys.length === 0 ? true : modifier !== undefined ? false : this.#atMostOneRow,
        nextProof,
        groupOrigin,
      );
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
      const col = makeOuter
        ? makeOuterLocalCol(rc, outName)
        : outName === rc.info.name ? rc : toLocalCol(Object.freeze({ ...rc.info, name: outName }));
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

  #applyJoin(rightArg: unknown, options: unknown, forcedHow?: LocalJoinHow): LocalFrame {
    const rightFrame = rightArg instanceof LocalFrameImpl ? rightArg : (toLocal(rightArg as Table) as unknown as LocalFrameImpl);
    const opts = forcedHow === "cross"
      ? (options === undefined ? {} : given(options, "crossJoin", "where", "suffix", "select"))
      : forcedHow === "left"
        ? given(options, "leftJoin", "on", "where", "nullsEqual", "suffix", "select")
        : forcedHow === "full"
          ? given(options, "fullJoin", "on", "where", "nullsEqual", "suffix", "select")
          : forcedHow === "semi"
            ? given(options, "semiJoin", "on", "where", "nullsEqual")
            : forcedHow === "anti"
              ? given(options, "antiJoin", "on", "where", "nullsEqual")
              : given(options, "join", "on", "where", "how", "nullsEqual", "suffix", "select");
    const rawHow = forcedHow ?? (opts["how"] === undefined ? "inner" : opts["how"]);
    if (rawHow !== "inner" && rawHow !== "left" && rawHow !== "full" && rawHow !== "semi" && rawHow !== "anti" && rawHow !== "cross") {
      fail("E-TYPE", `join() how must be "inner", "left", "full", "semi", or "anti", got ${JSON.stringify(rawHow)}.`);
    }
    const how: LocalJoinHow = rawHow;
    if ((how === "semi" || how === "anti") && opts["select"] !== undefined) {
      fail("E-TYPE", `join({ how: ${JSON.stringify(how)}, select }) is not supported: ${how} joins return only left-side columns.`);
    }
    const nullsEqual = opts["nullsEqual"] === true;
    if (opts["nullsEqual"] !== undefined && typeof opts["nullsEqual"] !== "boolean") {
      fail("E-TYPE", "join() nullsEqual must be a boolean.");
    }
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
        if (lc.base.kind === "array" || lc.base.kind === "map" || lc.base.kind === "tuple" || rc.base.kind === "array" || rc.base.kind === "map" || rc.base.kind === "tuple") {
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

    const leftOutCols: LocalCol[] = how === "full"
      ? this.#cols.map((lc) => fullMergedByLeft.get(lc.info.name) ?? makeOuterLocalCol(lc, lc.info.name))
      : [...this.#cols];
    const leftNames = new Set(leftOutCols.map((c) => c.info.name));
    const nextCols: LocalCol[] = [...leftOutCols];
    const rightKeep = (how === "inner" || how === "left" || how === "full" || how === "cross")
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

    const step: LocalJoinStep = Object.freeze({
      kind: "join",
      right: rightFrame,
      pairs: Object.freeze(pairs),
      where: Object.freeze(whereNodes),
      how,
      nullsEqual,
      leftOutCols: Object.freeze(leftOutCols),
      rightKeep: Object.freeze(rightKeep),
    });
    const filtering = how === "semi" || how === "anti";
    const joinDomainProofs =
      how === "full"
        ? new Map<string, ColumnDomainProof>()
        : this.#proof.domainProofs;
    const laws = rightFrame._proof.laws.length
      ? Object.freeze([...this.#proof.laws, ...rightFrame._proof.laws])
      : this.#proof.laws;
    const entries = rightFrame._proof.entries.length
      ? Object.freeze([...this.#proof.entries, ...rightFrame._proof.entries])
      : this.#proof.entries;
    const joinProof: LocalProof = {
      unique: filtering ? this.#proof.unique : Object.freeze([]),
      domainProofs: joinDomainProofs,
      laws,
      entries,
    };
    return this.#derive(filtering ? this.#cols : nextCols, [...this.#steps, step], filtering ? this.#atMostOneRow : false, joinProof);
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

  asofJoin(rightArg: unknown, options: unknown): LocalFrame {
    const rightFrame = rightArg instanceof LocalFrameImpl ? rightArg : (toLocal(rightArg as Table) as unknown as LocalFrameImpl);
    const opts = given(options, "asofJoin", "on", "time", "how", "direction", "allowExact", "tolerance", "tieBreak", "validateMatch", "recordedAt", "suffix", "select");
    const how = choice(opts["how"] ?? "left", "how", ...ASOF_JOINS) as "left" | "inner";
    const direction = choice(opts["direction"] ?? "backward", "direction", ...DIRECTIONS) as "backward" | "forward";
    const allowExact = choice(opts["allowExact"] ?? true, "allowExact", ...FLAGS) as boolean;
    const tolerance = opts["tolerance"] === undefined ? null : BigInt(fixedDuration(opts["tolerance"]).ns);
    const suffix = opts["suffix"] === undefined ? "_right" : opts["suffix"];
    if (typeof suffix !== "string") fail("E-TYPE", "asofJoin() suffix must be a string.");

    const pairs: (readonly [string, string])[] = [];
    const seenLeft = new Set<string>();
    const seenRight = new Set<string>();
    const addPair = (l: unknown, r: unknown): void => {
      if (typeof l !== "string" || typeof r !== "string") fail("E-TYPE", "asofJoin() on keys must be column names.");
      const lc = this.#has(l);
      const rc = rightFrame.#has(r);
      if (lc.base.kind === "array" || lc.base.kind === "map" || lc.base.kind === "tuple" || rc.base.kind === "array" || rc.base.kind === "map" || rc.base.kind === "tuple") {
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

    const rawTime = list(opts["time"]);
    if (rawTime.length !== 2) {
      return fail("E-TYPE", "asofJoin() requires time: [leftCol, rightCol] with comparable date or time columns (S20).");
    }
    const [lTimeCol, rTimeCol] = [this.#has(rawTime[0]), rightFrame.#has(rawTime[1])];
    if (!/time|date|any/.test(lTimeCol.rt.kind) || !comparable(lTimeCol.rt, rTimeCol.rt)) {
      return fail("E-TYPE", "asofJoin() requires time: [leftCol, rightCol] with comparable date or time columns (S20).");
    }

    let tieBreak: "unique" | readonly SortKey[];
    if (opts["tieBreak"] === undefined) {
      fail("E-TYPE", "asofJoin() requires tieBreak (LocalFrame carries no roles).", {
        suggestion: 'Pass tieBreak: "col" or "unique" explicitly.',
      });
    } else if (opts["tieBreak"] === "unique") {
      tieBreak = "unique";
    } else {
      const rawTb = list(opts["tieBreak"]);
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
        validateNode(node, false, true);
        return node;
      });
      validate = Object.freeze({ valid: validNode, statusAs: userName(vm["as"], "validateMatch") });
    }

    let recordedAt: LocalAsofStep["recordedAt"] = null;
    if (opts["recordedAt"] !== undefined) {
      const rawRec = opts["recordedAt"];
      if (Array.isArray(rawRec)) {
        if (rawRec.length !== 2) fail("E-TYPE", "asofJoin() recordedAt tuple must be [leftCol, rightCol].");
        const [lRec, rRec] = [this.#has(rawRec[0]), rightFrame.#has(rawRec[1])];
        if (!/time|date|any/.test(lRec.rt.kind) || !comparable(lRec.rt, rRec.rt)) {
          return fail("E-TYPE", "asofJoin() recordedAt requires comparable date or time columns.");
        }
        recordedAt = Object.freeze({ kind: "pair", left: lRec.info.name, right: rRec.info.name, allowExact: true });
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
    const asofProof: LocalProof =
      rightFrame._proof.laws.length || rightFrame._proof.entries.length
        ? {
            ...this.#proof,
            laws: rightFrame._proof.laws.length ? Object.freeze([...this.#proof.laws, ...rightFrame._proof.laws]) : this.#proof.laws,
            entries: rightFrame._proof.entries.length ? Object.freeze([...this.#proof.entries, ...rightFrame._proof.entries]) : this.#proof.entries,
          }
        : this.#proof;
    return this.#derive(nextCols, [...this.#steps, step], this.#atMostOneRow, asofProof);
  }

  union(...others: readonly unknown[]): LocalFrame {
    if (others.length === 0) return this as unknown as LocalFrame;
    const frames: LocalFrameImpl[] = [];
    for (const other of others) {
      const f = other instanceof LocalFrameImpl ? other : (toLocal(other as Table) as unknown as LocalFrameImpl);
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
    const unionDomains = new Map<string, ColumnDomainProof>();
    for (const [col, p] of this.#proof.domainProofs) {
      let merged: ColumnDomainProof | undefined = p;
      for (const f of frames) {
        merged = unionDomainProof(merged, f._proof.domainProofs.get(col));
        if (!merged) break;
      }
      if (merged) unionDomains.set(col, merged);
    }
    const allLaws = frames.some((f) => f._proof.laws.length)
      ? Object.freeze([...this.#proof.laws, ...frames.flatMap((f) => f._proof.laws)])
      : this.#proof.laws;
    const allEntries = frames.some((f) => f._proof.entries.length)
      ? Object.freeze([...this.#proof.entries, ...frames.flatMap((f) => f._proof.entries)])
      : this.#proof.entries;
    const unionProof: LocalProof = {
      unique: Object.freeze([]),
      domainProofs: unionDomains,
      laws: allLaws,
      entries: allEntries,
    };
    return this.#derive(this.#cols, [...this.#steps, { kind: "union", others: Object.freeze(frames) }], false, unionProof);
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
        !(last instanceof LocalFrameImpl) &&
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
      other instanceof LocalFrameImpl ? other : (toLocal(other as Table) as unknown as LocalFrameImpl),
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
    const unionDomains = new Map<string, ColumnDomainProof>();
    for (const [col, p] of this.#proof.domainProofs) {
      let merged: ColumnDomainProof | undefined = p;
      for (const f of frames) {
        merged = unionDomainProof(merged, f._proof.domainProofs.get(col));
        if (!merged) break;
      }
      if (merged) unionDomains.set(col, merged);
    }
    const allLaws = frames.some((f) => f._proof.laws.length)
      ? Object.freeze([...this.#proof.laws, ...frames.flatMap((f) => f._proof.laws)])
      : this.#proof.laws;
    const allEntries = frames.some((f) => f._proof.entries.length)
      ? Object.freeze([...this.#proof.entries, ...frames.flatMap((f) => f._proof.entries)])
      : this.#proof.entries;
    const unionProof: LocalProof = {
      unique: Object.freeze([]),
      domainProofs: unionDomains,
      laws: allLaws,
      entries: allEntries,
    };
    return this.#derive(
      outCols,
      [...this.#steps, { kind: "union", others: Object.freeze(frames), byName: true, ...(allowMissing ? {} : { allowMissing: false }), outCols: Object.freeze(outCols) }],
      false,
      unionProof,
    );
  }

  dedup(keys: unknown): LocalFrame {
    const raw = list(keys);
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
    return this.limitBy(1, { by: names });
  }

  latestBy(options: unknown): LocalFrame {
    const opts = given(options, "latestBy", "key", "orderBy");
    const rawKey = list(opts["key"]);
    if (rawKey.length === 0) fail("E-TYPE", "latestBy() requires at least one key column.");
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const k of rawKey) {
      if (typeof k !== "string") fail("E-TYPE", `latestBy() keys must be column names, not ${typeof k}.`);
      const col = this.#has(k);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `latestBy() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      keys.push(col.info.name);
    }
    const rawOrder = list(opts["orderBy"]);
    const scope: FormulaScope = this.#ns;
    const parseKey = (key: unknown): SortKey => {
      const k = sortKey(key, (by) =>
        typeof by === "string"
          ? this.#ns[this.#has(by).info.name]!.node
          : closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key"),
      );
      if (k.collate !== undefined) unsupported(`Sort collation ${JSON.stringify(k.collate)} is not supported in toLocal().`);
      validateNode(k.expr, false, false);
      return k;
    };
    const parsed: SortKey[] = rawOrder.map((rawKeyItem) =>
      typeof rawKeyItem === "function"
        ? runLocalCallback(rawKeyItem, "latestBy", [this.#ns], parseKey)
        : parseKey(rawKeyItem),
    );
    if (parsed.length === 0) fail("E-TYPE", "latestBy() requires at least one orderBy key.");
    const nextProof: LocalProof = {
      ...this.#proof,
      unique: Object.freeze([...this.#proof.unique, Object.freeze(keys)]),
    };
    return this.#derive(this.#cols, [...this.#steps, { kind: "latestBy", key: Object.freeze(keys), orderBy: Object.freeze(parsed) }], this.#atMostOneRow, nextProof);
  }

  expect(...args: unknown[]): LocalFrame {
    const { specs, options } = parseExpectArgs(args);
    if (options?.check && options.assume) fail("E-TYPE", "expect takes check or assume, not both.");
    let cur: LocalFrameImpl = this;
    for (const spec of specs) {
      cur = cur.#expectOne(spec, options);
    }
    return cur as unknown as LocalFrame;
  }

  #expectOne(spec: unknown, options?: { readonly check?: unknown; readonly assume?: unknown }): LocalFrameImpl {
    const givenLaw = (spec as { law?: Record<string, unknown> } | null | undefined)?.law;
    const kind = choice(givenLaw?.["kind"], "Law kind in expect()", "unique", "notNull", "causal", "between", "in", "matches");
    if (kind === "causal") {
      return unsupported("law.causal() is not supported on LocalFrame (use a catalog-attached Frame).");
    }
    const colNames = (raw: unknown, what: string): readonly Ident[] => {
      const items = list(raw);
      if (items.length === 0) fail("E-TYPE", `${what} needs at least one column.`);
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
    let law: Law;
    if (kind === "unique") {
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
    if (options?.check && options.assume) fail("E-TYPE", "expect takes check or assume, not both.");

    let proved = false;
    let why = "";
    if (law.kind === "unique") {
      proved = this.#atMostOneRow || this.#proof.unique.some((uk) => uk.every((k) => (law.keys as readonly string[]).includes(k)));
      why = "no uniqueness proof covers these keys (aggregation, distinct(), or latestBy() establish uniqueness; joins or unions that can duplicate rows lose it)";
    } else if (law.kind === "notNull") {
      const nullCols = law.columns.filter(
        (n) => this.#cols.find((c) => c.info.name === n)?.rt.nullable !== false && this.#proof.domainProofs.get(n)?.notNull !== true,
      );
      proved = nullCols.length === 0;
      why = `${nullCols.map((n) => JSON.stringify(n)).join(", ")} can be NULL`;
    } else if (law.kind === "between") {
      const col = this.#cols.find((c) => c.info.name === law.column);
      proved = boundsSatisfy(this.#proof.domainProofs.get(law.column)?.bounds, law, col?.rt);
      why = `no filter enforces bounds ${law.min === undefined ? "(-Inf" : `${law.minExclusive ? "(" : "["}${law.min}`}, ${law.max === undefined ? "+Inf)" : `${law.max}${law.maxExclusive ? ")" : "]"}`} on ${JSON.stringify(law.column)}`;
    } else if (law.kind === "in") {
      const col = this.#cols.find((c) => c.info.name === law.column);
      proved = allowedSatisfies(this.#proof.domainProofs.get(law.column)?.allowed, law.values, col?.rt);
      why = `no filter or closed domain restricts ${JSON.stringify(law.column)} to [${law.values.map((v) => JSON.stringify(v)).join(", ")}]`;
    } else if (law.kind === "matches") {
      proved = this.#proof.domainProofs.get(law.column)?.patterns?.has(law.pattern) === true;
      why = `no filter enforces pattern ${JSON.stringify(law.pattern)} on ${JSON.stringify(law.column)}`;
    }

    const verb = this.#steps.length + 1;
    const text = lawText(law);
    if (proved) {
      const unique = law.kind === "unique" ? Object.freeze([...this.#proof.unique, law.keys]) : this.#proof.unique;
      const nextProof: LocalProof = {
        ...this.#proof,
        unique,
        laws: Object.freeze([...this.#proof.laws, Object.freeze({ law, verdict: "proved" as const })]),
      };
      return this.#derive(this.#cols, this.#steps, this.#atMostOneRow, nextProof) as unknown as LocalFrameImpl;
    }
    if (!options?.check && !options?.assume) {
      return fail("E-LAW", `Law ${text} is not proved: ${why}.`, {
        suggestion: "Pass { check: true } to verify it at runtime, or { assume: true } to rely on it unverified (recorded in the ledger).",
      });
    }
    if (options.assume) {
      const unique = law.kind === "unique" ? Object.freeze([...this.#proof.unique, law.keys]) : this.#proof.unique;
      const nextProof: LocalProof = {
        ...this.#proof,
        unique,
        laws: Object.freeze([...this.#proof.laws, Object.freeze({ law, verdict: "assumed" as const })]),
        entries: Object.freeze([...this.#proof.entries, Object.freeze({ verdict: "assumed" as const, source: "law" as const, what: text, verb })]),
      };
      return this.#derive(this.#cols, this.#steps, this.#atMostOneRow, nextProof) as unknown as LocalFrameImpl;
    }
    const unique = law.kind === "unique" ? Object.freeze([...this.#proof.unique, law.keys]) : this.#proof.unique;
    const nextProof: LocalProof = {
      ...this.#proof,
      unique,
      laws: Object.freeze([...this.#proof.laws, Object.freeze({ law, verdict: "checked" as const, pending: true })]),
    };
    return this.#derive(this.#cols, [...this.#steps, { kind: "expect", laws: Object.freeze([law]) }], this.#atMostOneRow, nextProof) as unknown as LocalFrameImpl;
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
    const fields = this.#cols.map((col): Field => {
      const domain = localDomainOf(col.rt);
      return Object.freeze({
        name: col.info.name,
        typeText: col.info.typeText,
        dtype: col.info.dtype,
        nullable: col.rt.nullable,
        roles: Object.freeze([]),
        domain,
      });
    });
    const text = tabled(
      ["column", "type", "roles", "domain", "from", "comment"],
      fields.map((f) => [f.name, f.typeText ?? "", "", said(f.domain), "", ""]),
    );
    const out: FrameInfo = {
      fields: Object.freeze(fields),
      constraints: Object.freeze([]),
      inferred: Object.freeze([]),
      text,
    };
    Object.defineProperty(out, INSPECT, { value: () => out.text });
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
      readAt: "",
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
    return Object.freeze({
      laws: this.#proof.laws,
      entries: this.#proof.entries,
    });
  }

  #resolvedLedger(): Ledger {
    if (!this.#proof.laws.length && !this.#proof.entries.length) return EMPTY_LEDGER;
    return Object.freeze({
      laws: Object.freeze(
        this.#proof.laws.map((l) => (l.pending ? (() => { const { pending: _p, ...rest } = l; return Object.freeze(rest); })() : l)),
      ),
      entries: this.#proof.entries,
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
    return buildTable(data, this.#resultMetaInfo(), this.#resolvedLedger());
  }

  toArrow(options?: unknown): Uint8Array {
    const nowNs = this.#nowOption(options, "toArrow");
    const data = this._run(nowNs);
    return buildTable(data, this.#resultMetaInfo(), this.#resolvedLedger()).toArrow();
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
    return buildTable(sliced, metaInfo, this.#resolvedLedger());
  }

  head(n?: number, options?: unknown): Table {
    const limit = n === undefined ? 10 : natural(n, "head() count", 0);
    const nowNs = this.#nowOption(options, "head");
    return this.#head(limit, nowNs);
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

  scalar(column?: unknown, options?: unknown): unknown {
    if (column !== undefined && typeof column !== "string") {
      fail("E-TYPE", `scalar() takes a column name string, not ${typeof column}.`);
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
      if (t.numRows === 0) fail("E-LAW", "scalar({ strict: true }) expected exactly 1 row, got 0 rows.");
      if (t.numRows > 1) fail("E-LAW", "scalar({ strict: true }) expected 1 row, got multiple rows.");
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
    limitBy: "2 by offset",
    topN: "3 by ties",
    head: "2 now",
    show: "2 now",
    one: "1 now",
    maybeOne: "1 now",
    scalar: "2 strict now",
    exists: "1 now",
    count: "1 now",
    agg: 1,
    withTotals: 0,
    pivot: "1 by on values agg total",
    resample: "2 on by tz label fill",
    join: "2 on where how nullsEqual suffix select",
    leftJoin: "2 on where nullsEqual suffix select",
    fullJoin: "2 on where nullsEqual suffix select",
    crossJoin: "2 where suffix select",
    semiJoin: "2 on where nullsEqual",
    antiJoin: "2 on where nullsEqual",
    asofJoin: "2 on time how direction allowExact tolerance tieBreak validateMatch recordedAt suffix select",
    dedup: 1,
    latestBy: "1 key orderBy",
    pipe: 1,
    tap: 1,
    untyped: 0,
    typed: 0,
    info: 0,
    ledger: 0,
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
 * `cast`, `explode`, `distinct`, `distinctValues`, `valueCounts`, `countBy`, `nanToNull`,
 * `last`, `sortBy`, `limit`, `limitBy`, `topN`, `dedup`, `head`, `show`, `one`, `maybeOne`, `scalar`,
 * `exists`, `count`, `toArrow`, `union`, `unionByName`, `latestBy`, `pipe`, `tap`, `untyped`, `typed`, `info`,
 * `ledger`, `describe`, `expect` (`unique`/`notNull`/`between`/`in`/`matches`), `agg`,
 * `groupBy()` (variadic/mixed computed keys & `{ dropNull }`)`.agg()`/`.count()`/`.withTotals()`,
 * `withTotals`, `pivot`, `resample().agg()`, `.over()`/`shift()`/`.cum()`/`.roll()`,
 * `ewm()`, all 101 core built-ins, `map.at()`, `relativeTime` (`ago()`/`agoDate()`/`now()` with explicit `{ now }`),
 * `join`/`leftJoin`/`semiJoin`/`antiJoin` (`inner`, `left`, `full`, `semi`, `anti`, `where`), and `asofJoin`
 * (§5.7, decisions 0118, 0122, 0129, 0133, 0151, 0159, 0172, 0178, 0179, 0183, 0186, 0188).
 */
export function toLocal<S extends Schema>(table: Table<S>, options?: LocalFrameOptions): LocalFrame<S>;
export function toLocal(table: AnyTable, options?: LocalFrameOptions): LocalFrame<DynamicSchema>;
export function toLocal(table: AnyTable, options?: LocalFrameOptions): LocalFrame<any> {
  sealLocalPrototypes();
  atMost("toLocal", 2, arguments.length);
  let nowNs: bigint | undefined;
  if (options !== undefined) {
    const opts = given(options, "toLocal", "now");
    if (opts["now"] !== undefined) nowNs = parseNowOption(opts["now"], "toLocal");
  }
  const tbl = table as unknown as Partial<Table>;
  if (
    !tbl ||
    typeof tbl !== "object" ||
    typeof tbl.col !== "function" ||
    !Array.isArray(tbl.columns) ||
    typeof tbl.numRows !== "number"
  ) {
    fail("E-TYPE", "toLocal() takes a fetched Table.");
  }
  // Eagerly check detached state and read columns so errors surface immediately.
  void table.numRows;
  const cols = table.columns.map(toLocalCol);
  return new LocalFrameImpl(table as unknown as Table, cols, [], false, EMPTY_LOCAL_PROOF, nowNs) as unknown as LocalFrame<any>;
}

registerToLocal(toLocal as unknown as ToLocalFactory);
