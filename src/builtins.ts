// Single source of truth for chdf's closed built-in function registry (spec §5.1).
// Every built-in's shape, metadata, type inference rule, Pass 1 binder, SQL lowering,
// and local-execution semantics live here and are exhaustively type-checked
// against `Builtin` (`spec/contracts.ts`).
//
// Each aspect table (`BUILTINS`, `BUILTIN_INFER`, `BUILTIN_BIND`, `BUILTIN_SQL`,
// `BUILTIN_LOCAL`) is wrapped in its own `@__PURE__` IIFE so non-local bundles and
// compiler packs tree-shake out unused tables cleanly.

import type { Builtin, ChDtype, DateTimePrecision, Duration, FixedDuration } from "../spec/contracts.ts";
import { daysFromCivil, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";
import type { Ex, Grain, Node, Placeholder, SortKey } from "./expr.ts";
import type { Frag, Typed } from "./sql.ts";
import {
  ANY,
  BOOL,
  DAY,
  FLOAT,
  SCALAR_LIT,
  UINT64,
  arrayOf,
  bucketRt,
  fullKeyType,
  isCalendarDiffUnit,
  nullable,
  numbers,
  stepPrecision,
  sumType,
  t,
  unionColType,
  zoneOf,
  type FixedTimeDiffUnit,
  type RType,
} from "./types.ts";

/** What a built-in holds in `args` after its receiver, and the options it may carry. */
export interface BuiltinShape {
  /**
   * One entry each, in order, `?` marking one that may be left out: `Int64` or `String`, a literal of that type; `lit`, a
   * literal whose type is the receiver's element type, checked at plan compile; `fn`, a lambda of one variable.
   */
  readonly args: readonly string[];
  /** `!` marks one it always carries. */
  readonly options: readonly string[];
}

export type KeyEffect = "monotonic" | "prefix" | "wrapped";

export type BuiltinNode = Extract<Node, { kind: "builtin" }>;

export interface BuiltinInferCtx {
  expr(node: Node, vars?: ReadonlyMap<string, RType>): RType;
}

export type BuiltinInferFn = (recv: RType, node: BuiltinNode, ctx: BuiltinInferCtx) => RType;

export interface BuiltinSpec extends BuiltinShape {
  readonly expensive?: true;
  readonly keyEffect?: KeyEffect;
  readonly lowered: true;
  readonly localSupported: boolean;
}

export interface BuiltinBindCtx {
  at<T>(segments: readonly (string | number)[], fn: () => T): T;
  bindExpr(node: Node, expected?: RType, preserveCriterion?: boolean): Ex;
  bindParam(node: Extract<Node, { kind: "param" }>, expected: RType): Ex | Placeholder;
  bindUntypedStringParam(node: Extract<Node, { kind: "param" }>): Node;
  withVar<T>(name: string, val: Ex, fn: () => T): T;
  durationText(d: Duration): string;
  typeOf(text: unknown): RType;
  stringTest(name: "str.startsWith" | "str.contains" | "str.icontains" | "str.endsWith" | "str.like" | "str.ilike", hay: Ex, needle: Ex): Ex;
  concat(...parts: readonly unknown[]): Ex;
  concatWs(sep: unknown, ...parts: readonly unknown[]): Ex;
  boolEx(node: Node, grain: Grain): Ex;
  isUntyped(node: Node): node is Extract<Node, { kind: "param" }>;
  isScalarKind(kind: RType["kind"]): boolean;
  nonScalarArrAt(hay: Ex): Ex;
  indivisibleFloor(hay: Ex, step: FixedDuration): Ex;
}

export type BuiltinBindFn = (hay: Ex, node: BuiltinNode, ctx: BuiltinBindCtx) => Ex;

export interface BuiltinSqlCtx {
  readonly hay: Typed;
  readonly text: Frag;
  argAt(i: number): Typed;
  expr(node: Node, ...path: readonly (string | number)[]): Typed;
  litParam(type: string, value: string): Frag;
  zeroLit(rt: RType): Frag;
  floorTime(x: Typed, step: Duration, tz?: string): Typed;
  shiftTime(x: Typed, by: Duration, forward: boolean): Typed;
  withVar<T>(name: string, rt: RType, fn: () => T): T;
  let1(fn: (v: Frag) => Frag, value: Frag): Frag;
  letMany(values: readonly Frag[], fn: (refs: readonly Frag[]) => Frag): Frag;
  castFullKey(val: Frag, from: RType, to: RType, u8b?: true): Frag;
  joined(items: readonly Frag[], between: string): Frag[];
  quoteLabel(label: string): string;
  quote(name: string): string;
  rtFromTypeText(text: string): RType;
  isScalarKind(kind: RType["kind"]): boolean;
  readonly reserved: string;
  readonly unknown: RType;
}

export type BuiltinSqlFn = (node: BuiltinNode, ctx: BuiltinSqlCtx) => Typed;

export interface LocalVal {
  readonly v: unknown;
  readonly base: ChDtype;
}

export interface LocalBuiltinCtx {
  arg(i: number): LocalVal;
  argRt(i: number): RType;
  evalBody(node: Node, varName: string, val: LocalVal): LocalVal;
  inferBodyRt(node: Node, varName: string, itemRt: RType): RType;
  recvRt(): RType;
  rtToDtype(rt: RType): ChDtype;
  unwrapDtype(d: ChDtype): ChDtype;
  isCompositeBase(d: ChDtype): boolean;
  defaultValueForDtype(d: ChDtype): unknown;
  toInternal(raw: unknown, base: ChDtype): unknown;
  fromInternal(v: unknown, base: ChDtype): unknown;
  toFloatValue(v: unknown, base: ChDtype): number;
  evalCast(val: LocalVal, target: ChDtype): LocalVal;
  compareNonNull(a: unknown, ab: ChDtype, b: unknown, bb: ChDtype, forOrder: boolean): number;
  calerf(x: number, mode: 0 | 1): number;
  roundHalfEvenNum(v: number, d: number, bits: number): number;
  roundHalfEvenBig(v: bigint, step: bigint): bigint;
  wrapInt(v: bigint, bits: number, signed: boolean): bigint;
  floorDivBig(a: bigint, b: bigint): bigint;
  ymdFromDays(z: number): { readonly y: number; readonly m: number; readonly d: number };
  instantPrecision(base: ChDtype): number;
  localWallParts(secs: bigint, tz: string): { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number };
  wallToUtc(w: { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number }, tz: string, mode: "midnight" | "shift"): bigint;
  groupKeyIdentity(v: unknown, base?: ChDtype): string;
  compareSortKey(a: unknown, b: unknown, base: ChDtype, key: SortKey): number;
  unsupported(reason: string): never;
}

export type LocalBuiltinHandler =
  | { readonly supported: true; readonly eval: (recv: LocalVal, node: BuiltinNode, ctx: LocalBuiltinCtx) => LocalVal }
  | { readonly supported: false; readonly reason: string };

export interface BuiltinRegistryEntry extends BuiltinSpec {
  readonly name: Builtin;
  readonly localUnsupportedReason?: string;
  readonly infer: BuiltinInferFn;
  readonly bind: BuiltinBindFn;
  readonly lower: BuiltinSqlFn;
  readonly local: LocalBuiltinHandler;
}

const INT64_MAX = 9_223_372_036_854_775_807n;
const INT128_MAX = (1n << 127n) - 1n;

/** Parse ClickHouse type text into `RType`. */
export function rtFromTypeText(text: string): RType {
  const d = parseDtype(text);
  const conv = (dt: ReturnType<typeof parseDtype>, rawText: string): RType => {
    switch (dt.kind) {
      case "nullable": return nullable(conv(dt.inner, rawText.replace(/^Nullable\((.*)\)$/, "$1")), true);
      case "lowCardinality": return conv(dt.inner, rawText.replace(/^LowCardinality\((.*)\)$/, "$1"));
      case "simpleAggregateFunction": return conv(dt.inner, rawText);
      case "bool": return BOOL;
      case "int": return Object.freeze({ kind: "int", nullable: false, text: `${dt.signed ? "Int" : "UInt"}${dt.bits}`, bits: dt.bits, signed: dt.signed });
      case "float": return Object.freeze({ kind: "float", nullable: false, text: `Float${dt.bits}`, bits: dt.bits });
      case "decimal": return Object.freeze({ kind: "decimal", nullable: false, text: `Decimal(${dt.precision}, ${dt.scale})`, bits: dt.precision, scale: dt.scale });
      case "string": return dt.fixed !== undefined ? t.FixedString(dt.fixed).rt : t.String.rt;
      case "date": return dt.wide ? t.Date32.rt : t.Date.rt;
      case "datetime": return t.DateTime(dt.timezone).rt;
      case "datetime64": return t.DateTime64(dt.precision, dt.timezone).rt;
      case "enum": return Object.freeze({ kind: "enum", nullable: false, text: rawText, labels: Object.freeze(dt.members.map(([l]) => l)) });
      case "json": return Object.freeze({ kind: "json", nullable: false, text: dt.text ?? "JSON" });
      case "uuid": return t.UUID.rt;
      case "ipv4": return t.IPv4.rt;
      case "ipv6": return t.IPv6.rt;
      case "array": return arrayOf(conv(dt.item, rawText));
      case "map": return Object.freeze({ kind: "map", nullable: false, text: rawText, key: conv(dt.key, rawText), item: conv(dt.value, rawText) });
      case "tuple":
        return Object.freeze({
          kind: "tuple",
          nullable: false,
          text: rawText,
          elements: Object.freeze(dt.elements.map((e) => conv(e.dtype, rawText))),
          ...(dt.elements.some((e) => e.name !== undefined) ? { elementNames: Object.freeze(dt.elements.map((e) => e.name)) } : {}),
        });
      case "opaque": return dt.text === "JSON" || dt.text.startsWith("JSON(") ? Object.freeze({ kind: "json", nullable: false, text: dt.text }) : Object.freeze({ kind: "opaque", nullable: false, text: dt.text });
    }
  };
  return conv(d, text);
}

/** Resolve target `Date`/`Date32`/`DateTime`/`DateTime64` type + parse timezone for `dt.parse` without pulling `parseDtype`. */
export function resolveDtParseTargetRt(
  targetRt: RType | undefined,
  tzOpt: string | undefined,
): { readonly rt: RType; readonly tz: string } {
  const tz = tzOpt ?? "UTC";
  if (targetRt === undefined) return { rt: t.DateTime64(3, tz).rt, tz };
  const target = nullable(targetRt, false);
  if (target.kind === "date") {
    if (tzOpt !== undefined) fail("E-TYPE", `dt.parse() with Date target ${target.text} cannot take tz (Dates have no time zone; S15).`);
    return { rt: target, tz: "UTC" };
  }
  if (target.kind !== "time") fail("E-TYPE", `dt.parse() target type must be Date, Date32, DateTime, or DateTime64, not ${target.text || target.kind}.`);
  const colTz = zoneOf(target);
  if (colTz !== undefined && tzOpt !== undefined && colTz !== tzOpt) {
    fail("E-TYPE", `dt.parse() tz ${JSON.stringify(tzOpt)} conflicts with type ${target.text}.`);
  }
  const resolvedTz = colTz ?? tzOpt;
  if (target.text.startsWith("DateTime64")) {
    return { rt: t.DateTime64(target.precision ?? 3, resolvedTz).rt, tz: resolvedTz ?? "UTC" };
  }
  return { rt: t.DateTime(resolvedTz).rt, tz: resolvedTz ?? "UTC" };
}

/** Resolve target `Date`/`Date32`/`DateTime`/`DateTime64` type + parse timezone from type text for `dt.parse`. */
export function resolveDtParseTarget(
  typeTextOpt: string | undefined,
  tzOpt: string | undefined,
  resolveType: (text: string) => RType = rtFromTypeText,
): { readonly rt: RType; readonly tz: string } {
  return resolveDtParseTargetRt(typeTextOpt === undefined ? undefined : resolveType(typeTextOpt), tzOpt);
}

export function commonBuiltInType(rts: readonly RType[], unknown: RType): RType {
  let out = unknown;
  for (const rt of rts) {
    if (rt.kind === "any" || rt.text === "") continue;
    const base = nullable(rt, false);
    if (out.kind === "any" || out.text === "") { out = base; continue; }
    if (out.text === base.text) continue;
    const merged = out.kind === "tuple" && base.kind === "tuple" ? unionColType(out, base) : fullKeyType(out, base);
    if (typeof merged === "string") return unknown;
    out = nullable(merged, false);
  }
  return out;
}

/**
 * Authoritative built-in table in exact `spec/contracts.ts` (`Builtin`) and `spec/data/functions.json` key order.
 */
export const BUILTINS: Readonly<Record<Builtin, BuiltinSpec>> = /* @__PURE__ */ (() => {
  const s = (
    args: string,
    options = "",
    extra?: { readonly expensive?: true; readonly keyEffect?: KeyEffect; readonly localSupported?: false },
  ): BuiltinSpec =>
    Object.freeze({
      args: Object.freeze(args ? args.split(" ") : []),
      options: Object.freeze(options ? options.split(" ") : []),
      ...(extra?.expensive ? { expensive: true as const } : {}),
      ...(extra?.keyEffect ? { keyEffect: extra.keyEffect } : {}),
      lowered: true as const,
      localSupported: extra?.localSupported ?? true,
    });
  return Object.freeze({
    "str.len": s(""),
    "str.lower": s(""),
    "str.upper": s(""),
    "str.slice": s("Int64 Int64?"),
    "str.contains": s("expr", "", { keyEffect: "wrapped" }),
    "str.icontains": s("expr", "", { keyEffect: "wrapped" }),
    "str.startsWith": s("expr", "", { keyEffect: "prefix" }),
    "str.endsWith": s("expr", "", { keyEffect: "wrapped" }),
    "str.like": s("expr", "", { keyEffect: "wrapped" }),
    "str.ilike": s("expr", "", { keyEffect: "wrapped" }),
    "str.concat": s("expr expr...?"),
    "str.concatWs": s("expr expr...?"),
    "str.replace": s("expr expr"),
    "str.replaceOne": s("expr expr"),
    "str.trim": s(""),
    "str.trimLeft": s(""),
    "str.trimRight": s(""),
    "str.split": s("String"),
    "str.match": s("expr", "", { keyEffect: "wrapped" }),
    "str.extract": s("String"),
    "str.extractAll": s("String"),
    "str.replaceRegex": s("expr expr"),
    "str.padLeft": s("Int64 String?"),
    "str.padRight": s("Int64 String?"),
    "str.position": s("expr"),
    "bytes.len": s(""),
    "bytes.slice": s("Int64 Int64?"),
    "dt.floor": s("", "every! tz", { keyEffect: "monotonic" }),
    "dt.floorDate": s("", "every!", { keyEffect: "monotonic" }),
    "dt.diff": s("expr", "unit! tz"),
    "dt.year": s("", "tz", { keyEffect: "monotonic" }),
    "dt.month": s("", "tz"),
    "dt.day": s("", "tz"),
    "dt.hour": s("", "tz"),
    "dt.minute": s(""),
    "dt.second": s(""),
    "dt.dayOfWeek": s("", "tz"),
    "dt.week": s("", "tz"),
    "dt.quarter": s("", "tz"),
    "dt.format": s("String", "tz"),
    "dt.parse": s("", "tz format type"),
    "dt.toUnixTimestamp": s("", "unit"),
    "arr.len": s(""),
    "arr.at": s("expr"),
    "arr.contains": s("expr"),
    "arr.map": s("fn", "", { expensive: true }),
    "arr.filter": s("fn", "", { expensive: true }),
    "arr.exists": s("fn", "", { expensive: true }),
    "arr.all": s("fn", "", { expensive: true }),
    "arr.distinct": s("", "", { expensive: true }),
    "arr.sort": s("", "dir", { expensive: true }),
    "arr.flatten": s("", "", { expensive: true }),
    "arr.sum": s("", "", { expensive: true }),
    "arr.join": s("String?"),
    "arr.reverse": s("", "", { expensive: true }),
    "arr.slice": s("expr expr?"),
    "arr.indexOf": s("expr"),
    "arr.min": s("", "", { expensive: true }),
    "arr.max": s("", "", { expensive: true }),
    "map.values": s(""),
    "map.contains": s("expr"),
    "map.len": s(""),
    jsonPath: s("", "path! type!"),
    jsonHas: s("", "path!"),
    jsonKeys: s("", "path"),
    tupleAt: s("", "index!"),
    tupleField: s("", "field!"),
    keys: s(""),
    plus: s("", "length!", { keyEffect: "monotonic" }),
    minus: s("", "length!", { keyEffect: "monotonic" }),
    lastDayOfMonth: s("", "tz"),
    isEndOfMonth: s("", "tz"),
    addMonths: s("expr", "tz"),
    addDays: s("expr", "tz", { keyEffect: "monotonic" }),
    startOfQuarter: s("", "tz", { keyEffect: "monotonic" }),
    startOfMonth: s("", "tz"),
    startOfYear: s("", "tz"),
    startOfWeek: s("", "tz"),
    endOfWeek: s("", "tz"),
    endOfQuarter: s("", "tz"),
    endOfYear: s("", "tz"),
    addYears: s("expr", "tz"),
    addWeeks: s("expr", "tz"),
    round: s("", "decimals"),
    floor: s(""),
    ceil: s(""),
    sign: s(""),
    ln: s("", "", { expensive: true }),
    log2: s("", "", { expensive: true }),
    log10: s("", "", { expensive: true }),
    exp: s("", "", { expensive: true }),
    sqrt: s("", "", { expensive: true }),
    erf: s("", "", { expensive: true }),
    erfc: s("", "", { expensive: true }),
    coalesce: s("expr expr...?"),
    greatest: s("expr expr...?"),
    least: s("expr expr...?"),
    nullIf: s("expr"),
    clamp: s("expr expr"),
    tryCast: s("", "type!"),
    unbrand: s("", "", { keyEffect: "monotonic" }),
  } as const satisfies Record<Builtin, BuiltinSpec>);
})();

/** The built-ins that take a function of the element. */
export const LAMBDAS: readonly string[] = /* @__PURE__ */ Object.freeze(["arr.map", "arr.filter", "arr.exists", "arr.all"]);

export const hasBuiltin = (name: string): name is Builtin => Object.hasOwn(BUILTINS, name);

export const builtinKeyEffect = (name: string): KeyEffect | undefined =>
  hasBuiltin(name) ? BUILTINS[name].keyEffect : undefined;

export const isExpensiveBuiltin = (name: string): boolean =>
  hasBuiltin(name) ? Boolean(BUILTINS[name].expensive) : name === "log10" || name === "arr.any";

// ---- Result type inference rules ------------------------------------------------

export const BUILTIN_INFER: Readonly<Record<Builtin, BuiltinInferFn>> = /* @__PURE__ */ (() => {
  const fixed = (rt: RType): BuiltinInferFn => (recv) => nullable(rt, recv.nullable);
  const strBool: BuiltinInferFn = (recv, node, ctx) => nullable(BOOL, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false));
  const keepRecv: BuiltinInferFn = (recv) => recv;
  const math = (op: string): BuiltinInferFn => (recv) => (numbers(op, recv) ? nullable(FLOAT, recv.nullable) : ANY);
  const move: BuiltinInferFn = (recv, node) => {
    let out = recv;
    const by = node.options.length;
    if (by && recv.kind === "time" && by.kind === "fixed") {
      const digits = stepPrecision(by);
      if (digits > (recv.precision ?? 0)) out = nullable(t.DateTime64(digits, zoneOf(recv)).rt, recv.nullable);
    }
    return out;
  };
  return Object.freeze({
    "str.len": fixed(UINT64),
    "str.lower": fixed(t.String.rt),
    "str.upper": fixed(t.String.rt),
    "str.slice": fixed(t.String.rt),
    "str.contains": strBool,
    "str.icontains": strBool,
    "str.startsWith": strBool,
    "str.endsWith": strBool,
    "str.like": strBool,
    "str.ilike": strBool,
    "str.concat": (recv, node, ctx) => nullable(t.String.rt, recv.nullable || node.args.slice(1).some((a) => ctx.expr(a).nullable)),
    "str.concatWs": () => t.String.rt,
    "str.replace": (recv, node, ctx) => nullable(t.String.rt, recv.nullable || node.args.slice(1).some((a) => ctx.expr(a).nullable)),
    "str.replaceOne": (recv, node, ctx) => nullable(t.String.rt, recv.nullable || node.args.slice(1).some((a) => ctx.expr(a).nullable)),
    "str.trim": fixed(t.String.rt),
    "str.trimLeft": fixed(t.String.rt),
    "str.trimRight": fixed(t.String.rt),
    "str.split": () => arrayOf(t.String.rt),
    "str.match": strBool,
    "str.extract": fixed(t.String.rt),
    "str.extractAll": () => arrayOf(t.String.rt),
    "str.replaceRegex": (recv, node, ctx) => nullable(t.String.rt, recv.nullable || node.args.slice(1).some((a) => ctx.expr(a).nullable)),
    "str.padLeft": fixed(t.String.rt),
    "str.padRight": fixed(t.String.rt),
    "str.position": (recv, node, ctx) => nullable(UINT64, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    "bytes.len": fixed(UINT64),
    "bytes.slice": fixed(t.String.rt),
    "dt.floor": (recv, node) => bucketRt(recv, node.options.every!, node.options.tz, true),
    "dt.floorDate": keepRecv,
    "dt.diff": (recv, node, ctx) => nullable(FLOAT, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    "dt.year": fixed(t.UInt16.rt),
    "dt.month": fixed(t.UInt8.rt),
    "dt.day": fixed(t.UInt8.rt),
    "dt.hour": fixed(t.UInt8.rt),
    "dt.minute": fixed(t.UInt8.rt),
    "dt.second": fixed(t.UInt8.rt),
    "dt.dayOfWeek": fixed(t.UInt8.rt),
    "dt.week": fixed(t.UInt8.rt),
    "dt.quarter": fixed(t.UInt8.rt),
    "dt.format": fixed(t.String.rt),
    "dt.parse": (_recv, node) => nullable(resolveDtParseTarget(node.options.type, node.options.tz).rt, true),
    "dt.toUnixTimestamp": fixed(t.Int64.rt),
    "arr.len": fixed(UINT64),
    "arr.at": (recv) => {
      const item = recv.item ?? ANY;
      return item.kind === "array" || item.kind === "map" ? item : nullable(item);
    },
    "arr.contains": fixed(BOOL),
    "arr.map": (recv, node, ctx) => {
      const lam = node.args[1];
      if (lam && lam.kind === "lambda") {
        const vars = new Map<string, RType>();
        if (lam.params[0]) vars.set(lam.params[0], recv.item ?? ANY);
        return nullable(arrayOf(ctx.expr(lam.body, vars)), recv.nullable);
      }
      return recv;
    },
    "arr.filter": keepRecv,
    "arr.exists": fixed(BOOL),
    "arr.all": fixed(BOOL),
    "arr.distinct": (recv) => (recv.kind === "array" ? arrayOf(nullable(recv.item ?? ANY, false)) : recv),
    "arr.sort": keepRecv,
    "arr.flatten": (recv) => {
      const item = recv.item ?? ANY;
      return nullable(item.kind === "array" ? item : ANY, recv.nullable);
    },
    "arr.sum": (recv) => {
      const item = recv.item ?? ANY;
      return nullable(item.kind === "any" ? ANY : sumType(item), recv.nullable);
    },
    "arr.join": fixed(t.String.rt),
    "arr.reverse": keepRecv,
    "arr.slice": keepRecv,
    "arr.indexOf": fixed(UINT64),
    "arr.min": (recv) => nullable(recv.item ?? ANY, true),
    "arr.max": (recv) => nullable(recv.item ?? ANY, true),
    "map.values": (recv) => nullable(arrayOf(recv.item ?? ANY), recv.nullable),
    "map.contains": (recv, node, ctx) => nullable(BOOL, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    "map.len": fixed(UINT64),
    jsonPath: (_recv, node) => {
      const target = rtFromTypeText(node.options.type ?? "String");
      return SCALAR_LIT.test(target.kind) ? nullable(target, true) : target;
    },
    jsonHas: fixed(BOOL),
    jsonKeys: () => arrayOf(t.String.rt),
    tupleAt: (recv, node) => {
      const idx = (node.options.index ?? 1) - 1;
      const el = recv.kind === "tuple" && recv.elements?.[idx] ? recv.elements[idx]! : ANY;
      return el.kind === "array" || el.kind === "map" ? el : nullable(el, el.nullable || recv.nullable);
    },
    tupleField: (recv, node) => {
      const field = node.options.field ?? "";
      const idx = recv.kind === "tuple" && recv.elementNames ? recv.elementNames.indexOf(field) : -1;
      const el = idx >= 0 && recv.elements?.[idx] ? recv.elements[idx]! : ANY;
      return el.kind === "array" || el.kind === "map" ? el : nullable(el, el.nullable || recv.nullable);
    },
    keys: (recv) => nullable(arrayOf(nullable(recv.key ?? ANY, false)), recv.nullable),
    plus: move,
    minus: move,
    lastDayOfMonth: (recv) => nullable(recv.text === "Date" ? t.Date.rt : t.Date32.rt, recv.nullable),
    isEndOfMonth: fixed(BOOL),
    addMonths: (recv, node, ctx) => nullable(recv, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    addDays: (recv, node, ctx) => nullable(recv, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    startOfQuarter: (recv) => nullable(recv.text === "Date" ? t.Date.rt : t.Date32.rt, recv.nullable),
    startOfMonth: (recv) => nullable(recv.text === "Date" ? t.Date.rt : t.Date32.rt, recv.nullable),
    startOfYear: (recv) => nullable(recv.text === "Date" ? t.Date.rt : t.Date32.rt, recv.nullable),
    startOfWeek: (recv) => nullable(t.Date32.rt, recv.nullable),
    endOfWeek: (recv) => nullable(t.Date32.rt, recv.nullable),
    endOfQuarter: (recv) => nullable(t.Date32.rt, recv.nullable),
    endOfYear: (recv) => nullable(t.Date32.rt, recv.nullable),
    addYears: (recv, node, ctx) => nullable(recv, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    addWeeks: (recv, node, ctx) => nullable(recv, recv.nullable || (node.args[1] ? ctx.expr(node.args[1]).nullable : false)),
    round: keepRecv,
    floor: keepRecv,
    ceil: keepRecv,
    sign: fixed(t.Int8.rt),
    ln: math("ln"),
    log2: math("log2"),
    log10: math("log10"),
    exp: math("exp"),
    sqrt: math("sqrt"),
    erf: math("erf"),
    erfc: math("erfc"),
    coalesce: (recv, node, ctx) => {
      const all = [recv, ...node.args.slice(1).map((a) => ctx.expr(a))];
      return nullable(commonBuiltInType(all, ANY), all.every((r) => r.nullable));
    },
    greatest: (recv, node, ctx) => {
      const all = [recv, ...node.args.slice(1).map((a) => ctx.expr(a))];
      return nullable(commonBuiltInType(all, ANY), all.some((r) => r.nullable));
    },
    least: (recv, node, ctx) => {
      const all = [recv, ...node.args.slice(1).map((a) => ctx.expr(a))];
      return nullable(commonBuiltInType(all, ANY), all.some((r) => r.nullable));
    },
    nullIf: (recv) => nullable(recv, true),
    clamp: (recv, node, ctx) => {
      const all = [recv, ...node.args.slice(1).map((a) => ctx.expr(a))];
      return nullable(commonBuiltInType(all, ANY), all.some((r) => r.nullable));
    },
    tryCast: (_recv, node) => nullable(rtFromTypeText(node.options.type!), true),
    unbrand: (recv) => recv,
  } as const satisfies Record<Builtin, BuiltinInferFn>);
})();

// ---- Pass 1 binding rules (src/bind.ts) ---------------------------------------

type Call = (...args: unknown[]) => Ex;

export const BUILTIN_BIND: Readonly<Record<Builtin, BuiltinBindFn>> = /* @__PURE__ */ (() => {
  const litVal = (node: BuiltinNode, i: number): unknown => (node.args[i] as Extract<Node, { kind: "lit" }>).value;
  const callNs = (hay: Ex, ns: string, method: string, ...args: unknown[]): Ex =>
    (hay as unknown as Record<string, Record<string, Call>>)[ns]![method]!(...args);
  const bindMethod0 = (ns: string, method: string): BuiltinBindFn => (hay) => callNs(hay, ns, method);
  const bindSlice = (ns: "str" | "bytes"): BuiltinBindFn => (hay, node) =>
    callNs(hay, ns, "slice", BigInt(litVal(node, 1) as string), node.args[2] ? BigInt(litVal(node, 2) as string) : undefined);
  const bindStrArg1 = (ctx: BuiltinBindCtx, node: BuiltinNode, i: number): unknown => {
    let part = node.args[i]!;
    if (part.kind === "lit" && part.type === "String") return part.value;
    if (part.kind === "param" && part.type === undefined) part = ctx.bindUntypedStringParam(part);
    return ctx.at(["args", i], () => ctx.bindExpr(part, undefined, true));
  };
  const bindStrTest = (name: "str.startsWith" | "str.contains" | "str.icontains" | "str.endsWith" | "str.like" | "str.ilike"): BuiltinBindFn =>
    (hay, node, ctx) => {
      let needle = node.args[1]!;
      if (needle.kind === "param" && needle.type === undefined) needle = ctx.bindUntypedStringParam(needle);
      return ctx.stringTest(name, hay, ctx.at(["args", 1], () => ctx.bindExpr(needle, undefined, true)));
    };
  const bindDtPart = (method: "year" | "month" | "day" | "hour" | "minute" | "second" | "dayOfWeek" | "week" | "quarter", zoned: boolean): BuiltinBindFn =>
    (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `dt.${method} needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return zoned && node.options.tz !== undefined ? callNs(hay, "dt", method, { tz: node.options.tz }) : callNs(hay, "dt", method);
    };
  const bindArrNoArg = (method: "distinct" | "flatten" | "sum" | "reverse" | "min" | "max"): BuiltinBindFn =>
    (hay, node) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `${node.name} needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      return callNs(hay, "arr", method);
    };
  const bindArrLambda = (method: "map" | "filter" | "exists" | "all"): BuiltinBindFn =>
    (hay, node, ctx) => {
      const lam = node.args[1] as Extract<Node, { kind: "lambda" }>;
      const paramName = lam.params[0]!;
      return callNs(hay, "arr", method, (elem: Ex) =>
        ctx.withVar(paramName, elem, () => ctx.at(["args", 1, "body"], () => ctx.bindExpr(lam.body))),
      );
    };
  const bindMove = (name: "plus" | "minus"): BuiltinBindFn =>
    (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `${name} needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const len = node.options.length!;
      const text = ctx.durationText(len);
      const built = name === "plus" ? hay.plus(text) : hay.minus(text);
      if (len.kind === "fixed" && BigInt(len.ns) / 1_000_000_000n > INT64_MAX) {
        return fail("E-TYPE", `${name}() length ${len.ns}ns exceeds Int64 seconds.`);
      }
      return built;
    };
  const bindMath = (name: "floor" | "ceil" | "sign" | "ln" | "log2" | "log10" | "exp" | "sqrt" | "erf" | "erfc"): BuiltinBindFn =>
    (hay) => (hay as unknown as Record<string, Call>)[name]!();
  const bindMulti = (name: "coalesce" | "greatest" | "least"): BuiltinBindFn =>
    (hay, node, ctx) => {
      const boundNonParam: Array<Ex | undefined> = node.args.slice(1).map((a, i) =>
        ctx.isUntyped(a) ? undefined : ctx.at(["args", i + 1], () => ctx.bindExpr(a, hay.rt)),
      );
      const common = commonBuiltInType([hay.rt, ...boundNonParam.filter((e): e is Ex => e !== undefined).map((e) => e.rt)], hay.rt);
      const paramRt = common.kind === "any" || common.text === "" ? hay.rt : common;
      const rest = node.args.slice(1).map((a, i) =>
        boundNonParam[i] !== undefined ? boundNonParam[i]! : ctx.at(["args", i + 1], () => ctx.bindParam(a as Extract<Node, { kind: "param" }>, paramRt)),
      );
      const isPh = (v: unknown): v is Placeholder => typeof v === "object" && v !== null && "required" in v;
      const exs = [hay, ...rest.filter((v): v is Ex => !isPh(v))];
      if (!exs.some((e) => e.grain === "agg")) {
        return (hay as unknown as Record<string, Call>)[name]!(...rest);
      }
      const MakeEx = hay.constructor as new (n: Node, g: Grain, r: RType, accessors?: boolean) => Ex;
      const align = (v: Ex | Placeholder, n: Node): Ex | Placeholder =>
        !isPh(v) && v.grain === "row" && n.kind === "lit" ? new MakeEx(v.node, "agg", v.rt, false) : v;
      return ((align(hay, node.args[0]!) as Ex) as unknown as Record<string, Call>)[name]!(...rest.map((r, i) => align(r, node.args[i + 1]!)));
    };

  return Object.freeze({
    "str.len": bindMethod0("str", "len"),
    "str.lower": bindMethod0("str", "lower"),
    "str.upper": bindMethod0("str", "upper"),
    "str.slice": bindSlice("str"),
    "str.contains": bindStrTest("str.contains"),
    "str.icontains": bindStrTest("str.icontains"),
    "str.startsWith": bindStrTest("str.startsWith"),
    "str.endsWith": bindStrTest("str.endsWith"),
    "str.like": bindStrTest("str.like"),
    "str.ilike": bindStrTest("str.ilike"),
    "str.concat": (hay, node, ctx) => {
      if (hay.rt.kind !== "string" && hay.rt.kind !== "any") return fail("E-TYPE", `str.concat needs a string, not ${hay.rt.text || hay.rt.kind}.`);
      const rest = node.args.slice(1).map((a, i) => ctx.at(["args", i + 1], () => {
        const part = a.kind === "param" && a.type === undefined ? ctx.bindUntypedStringParam(a) : a;
        return ctx.bindExpr(part, undefined, true);
      }));
      for (const e of rest) {
        if (e.rt.kind !== "string" && e.rt.kind !== "any") return fail("E-TYPE", `str.concat() expects string arguments, not ${e.rt.text || e.rt.kind}.`);
      }
      const all = [hay, ...rest];
      if (!all.some((e) => e.grain === "agg")) {
        return callNs(hay, "str", "concat", ...node.args.slice(1).map((_, i) => bindStrArg1(ctx, node, i + 1)));
      }
      const MakeEx = hay.constructor as new (n: Node, g: Grain, r: RType, accessors?: boolean) => Ex;
      const aligned = all.map((e, i) => (e.grain === "row" && node.args[i]!.kind === "lit" ? new MakeEx(e.node, "agg", e.rt, false) : e));
      return ctx.concat(...aligned);
    },
    "str.concatWs": (hay, node, ctx) => {
      const sepNode = node.args[0]!;
      const sepArg = sepNode.kind === "lit" && sepNode.type === "String" && sepNode.value !== null ? sepNode.value : hay;
      const rest = node.args.slice(1).map((a, i) => ctx.at(["args", i + 1], () => {
        const part = a.kind === "param" && a.type === undefined ? ctx.bindUntypedStringParam(a) : a;
        return ctx.bindExpr(part, undefined, true);
      }));
      for (const e of rest) {
        if (e.rt.kind !== "string" && e.rt.kind !== "any") return fail("E-TYPE", `str.concatWs() expects string arguments, not ${e.rt.text || e.rt.kind}.`);
      }
      if (!rest.some((e) => e.grain === "agg")) {
        return ctx.concatWs(sepArg, ...rest);
      }
      const MakeEx = hay.constructor as new (n: Node, g: Grain, r: RType, accessors?: boolean) => Ex;
      const aligned = rest.map((e, i) => (e.grain === "row" && node.args[i + 1]!.kind === "lit" ? new MakeEx(e.node, "agg", e.rt, false) : e));
      return ctx.concatWs(sepArg, ...aligned);
    },
    "str.replace": (hay, node, ctx) => callNs(hay, "str", "replace", bindStrArg1(ctx, node, 1), bindStrArg1(ctx, node, 2)),
    "str.replaceOne": (hay, node, ctx) => callNs(hay, "str", "replaceOne", bindStrArg1(ctx, node, 1), bindStrArg1(ctx, node, 2)),
    "str.trim": bindMethod0("str", "trim"),
    "str.trimLeft": bindMethod0("str", "trimLeft"),
    "str.trimRight": bindMethod0("str", "trimRight"),
    "str.split": (hay, node, ctx) => callNs(hay, "str", "split", bindStrArg1(ctx, node, 1)),
    "str.match": (hay, node, ctx) => callNs(hay, "str", "match", bindStrArg1(ctx, node, 1)),
    "str.extract": (hay, node, ctx) => callNs(hay, "str", "extract", bindStrArg1(ctx, node, 1)),
    "str.extractAll": (hay, node, ctx) => callNs(hay, "str", "extractAll", bindStrArg1(ctx, node, 1)),
    "str.replaceRegex": (hay, node, ctx) => callNs(hay, "str", "replaceRegex", bindStrArg1(ctx, node, 1), bindStrArg1(ctx, node, 2)),
    "str.padLeft": (hay, node) => callNs(hay, "str", "padLeft", Number(litVal(node, 1) as string), node.args[2] ? litVal(node, 2) : undefined),
    "str.padRight": (hay, node) => callNs(hay, "str", "padRight", Number(litVal(node, 1) as string), node.args[2] ? litVal(node, 2) : undefined),
    "str.position": (hay, node, ctx) => callNs(hay, "str", "position", bindStrArg1(ctx, node, 1)),
    "bytes.len": bindMethod0("bytes", "len"),
    "bytes.slice": bindSlice("bytes"),
    "dt.floor": (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `dt.floor needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const step = node.options.every!;
      const built = node.options.tz !== undefined
        ? callNs(hay, "dt", "floor", ctx.durationText(step), { tz: node.options.tz })
        : callNs(hay, "dt", "floor", ctx.durationText(step));
      if (step.kind === "fixed") {
        const ns = BigInt(step.ns);
        const prec = hay.rt.kind === "date" ? stepPrecision(step) : (hay.rt.precision ?? 0);
        const tickNs = 10n ** BigInt(9 - prec);
        if (hay.rt.kind === "time" && ns % DAY !== 0n && ns % tickNs !== 0n && tickNs % ns !== 0n) {
          return ctx.indivisibleFloor(hay, step);
        }
        if (ns % DAY === 0n && ns / DAY > INT64_MAX) return fail("E-TYPE", `dt.floor() step ${step.ns}ns exceeds Int64 days.`);
        if (ns % DAY !== 0n && ns % tickNs === 0n && ns / tickNs > INT128_MAX) return fail("E-TYPE", `dt.floor() step ${step.ns}ns exceeds Int128 ticks.`);
      }
      return built;
    },
    "dt.floorDate": (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `dt.floorDate needs a known Date or Date32 type; call .as(...) on the expression first (§6.2).`);
      const step = node.options.every!;
      const built = callNs(hay, "dt", "floorDate", ctx.durationText(step));
      if (step.kind === "fixed" && BigInt(step.ns) / DAY > INT64_MAX) {
        return fail("E-TYPE", `dt.floorDate() step ${step.ns}ns exceeds Int64 days.`);
      }
      return built;
    },
    "dt.diff": (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `dt.diff needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const rhs = node.args[1]!;
      const other = ctx.at(["args", 1], () => (ctx.isUntyped(rhs) ? ctx.bindParam(rhs, hay.rt) : ctx.bindExpr(rhs, hay.rt)));
      return node.options.tz !== undefined
        ? callNs(hay, "dt", "diff", other, node.options.unit!, { tz: node.options.tz })
        : callNs(hay, "dt", "diff", other, node.options.unit!);
    },
    "dt.year": bindDtPart("year", true),
    "dt.month": bindDtPart("month", true),
    "dt.day": bindDtPart("day", true),
    "dt.hour": bindDtPart("hour", true),
    "dt.minute": bindDtPart("minute", false),
    "dt.second": bindDtPart("second", false),
    "dt.dayOfWeek": bindDtPart("dayOfWeek", true),
    "dt.week": bindDtPart("week", true),
    "dt.quarter": bindDtPart("quarter", true),
    "dt.format": (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `dt.format needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const pat = bindStrArg1(ctx, node, 1);
      return node.options.tz !== undefined ? callNs(hay, "dt", "format", pat, { tz: node.options.tz }) : callNs(hay, "dt", "format", pat);
    },
    "dt.parse": (hay, node, ctx) => {
      if (hay.rt.kind !== "string" && hay.rt.kind !== "any") fail("E-TYPE", `dt.parse() requires a string expression, not ${hay.rt.text || hay.rt.kind}.`);
      const targetType = node.options.type === undefined ? undefined : ({ text: node.options.type, rt: ctx.typeOf(node.options.type) } as never);
      const opts = {
        ...(node.options.tz === undefined ? {} : { tz: node.options.tz }),
        ...(node.options.format === undefined ? {} : { format: node.options.format }),
        ...(targetType === undefined ? {} : { type: targetType }),
      };
      return Object.keys(opts).length ? callNs(hay, "dt", "parse", opts) : callNs(hay, "dt", "parse");
    },
    "dt.toUnixTimestamp": (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `dt.toUnixTimestamp needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.unit !== undefined ? callNs(hay, "dt", "toUnixTimestamp", node.options.unit) : callNs(hay, "dt", "toUnixTimestamp");
    },
    "arr.len": bindMethod0("arr", "len"),
    "arr.at": (hay, node, ctx) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `arr.at needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      if (
        hay.rt.kind === "array" &&
        hay.rt.item!.kind !== "any" &&
        !ctx.isScalarKind(hay.rt.item!.kind) &&
        hay.rt.item!.kind !== "array" &&
        hay.rt.item!.kind !== "map" &&
        hay.rt.item!.kind !== "tuple"
      ) return ctx.nonScalarArrAt(hay);
      const idxArg = node.args[1]!;
      if (idxArg.kind === "lit" && idxArg.type === "Int64") return callNs(hay, "arr", "at", BigInt(idxArg.value as string));
      return callNs(hay, "arr", "at", ctx.at(["args", 1], () => ctx.bindExpr(idxArg)));
    },
    "arr.contains": (hay, node, ctx) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `arr.contains needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      const item = hay.rt.item ?? ANY;
      const arg = node.args[1]!;
      const val = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, item) : ctx.bindExpr(arg, item)));
      return callNs(hay, "arr", "contains", val);
    },
    "arr.map": bindArrLambda("map"),
    "arr.filter": bindArrLambda("filter"),
    "arr.exists": bindArrLambda("exists"),
    "arr.all": bindArrLambda("all"),
    "arr.distinct": bindArrNoArg("distinct"),
    "arr.sort": (hay, node) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `arr.sort needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      return node.options.dir !== undefined ? callNs(hay, "arr", "sort", { dir: node.options.dir }) : callNs(hay, "arr", "sort");
    },
    "arr.flatten": bindArrNoArg("flatten"),
    "arr.sum": bindArrNoArg("sum"),
    "arr.join": (hay, node, ctx) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `arr.join needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      return node.args.length > 1 ? callNs(hay, "arr", "join", bindStrArg1(ctx, node, 1)) : callNs(hay, "arr", "join");
    },
    "arr.reverse": bindArrNoArg("reverse"),
    "arr.slice": (hay, node, ctx) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `arr.slice needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      const bindIdx = (i: number): unknown => {
        const a = node.args[i]!;
        if (a.kind === "lit" && a.type === "Int64") return BigInt(a.value as string);
        return ctx.at(["args", i], () => ctx.bindExpr(a, ctx.isUntyped(a) ? t.Int64.rt : undefined));
      };
      return node.args.length >= 3 ? callNs(hay, "arr", "slice", bindIdx(1), bindIdx(2)) : callNs(hay, "arr", "slice", bindIdx(1));
    },
    "arr.indexOf": (hay, node, ctx) => {
      if (hay.rt.kind !== "array" && hay.rt.kind !== "any") return fail("E-TYPE", `arr.indexOf needs an array, not ${hay.rt.text || hay.rt.kind}.`);
      const item = hay.rt.item ?? ANY;
      const arg = node.args[1]!;
      const val = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, item) : ctx.bindExpr(arg, item)));
      return callNs(hay, "arr", "indexOf", val);
    },
    "arr.min": bindArrNoArg("min"),
    "arr.max": bindArrNoArg("max"),
    "map.values": bindMethod0("map", "values"),
    "map.contains": (hay, node, ctx) => {
      if (hay.rt.kind !== "map" && hay.rt.kind !== "any") return fail("E-TYPE", `map.contains needs a Map, not ${hay.rt.text || hay.rt.kind}.`);
      const keyRt = hay.rt.key ?? ANY;
      const arg = node.args[1]!;
      const k = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, keyRt) : ctx.bindExpr(arg, keyRt)));
      return callNs(hay, "map", "contains", k);
    },
    "map.len": bindMethod0("map", "len"),
    jsonPath: (hay, node, ctx) => {
      const targetRt = ctx.typeOf(node.options.type);
      return hay.jsonPath(node.options.path, { text: node.options.type!, rt: targetRt } as never);
    },
    jsonHas: (hay, node) => hay.jsonHas(node.options.path),
    jsonKeys: (hay, node) => (node.options.path !== undefined ? hay.jsonKeys(node.options.path) : hay.jsonKeys()),
    tupleAt: (hay, node) => hay.tupleAt(node.options.index),
    tupleField: (hay, node) => hay.tupleField(node.options.field),
    keys: (hay) => hay.keys(),
    plus: bindMove("plus"),
    minus: bindMove("minus"),
    lastDayOfMonth: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `lastDayOfMonth needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.lastDayOfMonth({ tz: node.options.tz }) : hay.lastDayOfMonth();
    },
    isEndOfMonth: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `isEndOfMonth needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.isEndOfMonth({ tz: node.options.tz }) : hay.isEndOfMonth();
    },
    addMonths: (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `addMonths needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const arg = node.args[1]!;
      const off = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, t.Int64.rt) : ctx.bindExpr(arg, t.Int64.rt, true)));
      return node.options.tz !== undefined ? hay.addMonths(off, { tz: node.options.tz }) : hay.addMonths(off);
    },
    addDays: (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `addDays needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const arg = node.args[1]!;
      const off = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, t.Int64.rt) : ctx.bindExpr(arg, t.Int64.rt, true)));
      return node.options.tz !== undefined ? hay.addDays(off, { tz: node.options.tz }) : hay.addDays(off);
    },
    startOfQuarter: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `startOfQuarter needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.startOfQuarter({ tz: node.options.tz }) : hay.startOfQuarter();
    },
    startOfMonth: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `startOfMonth needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.startOfMonth({ tz: node.options.tz }) : hay.startOfMonth();
    },
    startOfYear: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `startOfYear needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.startOfYear({ tz: node.options.tz }) : hay.startOfYear();
    },
    startOfWeek: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `startOfWeek needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.startOfWeek({ tz: node.options.tz }) : hay.startOfWeek();
    },
    endOfWeek: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `endOfWeek needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.endOfWeek({ tz: node.options.tz }) : hay.endOfWeek();
    },
    endOfQuarter: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `endOfQuarter needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.endOfQuarter({ tz: node.options.tz }) : hay.endOfQuarter();
    },
    endOfYear: (hay, node) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `endOfYear needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      return node.options.tz !== undefined ? hay.endOfYear({ tz: node.options.tz }) : hay.endOfYear();
    },
    addYears: (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `addYears needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const arg = node.args[1]!;
      const off = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, t.Int64.rt) : ctx.bindExpr(arg, t.Int64.rt, true)));
      return node.options.tz !== undefined ? hay.addYears(off, { tz: node.options.tz }) : hay.addYears(off);
    },
    addWeeks: (hay, node, ctx) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", `addWeeks needs a known date or time type; call .as(...) on the expression first (§6.2).`);
      const arg = node.args[1]!;
      const off = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, t.Int64.rt) : ctx.bindExpr(arg, t.Int64.rt, true)));
      return node.options.tz !== undefined ? hay.addWeeks(off, { tz: node.options.tz }) : hay.addWeeks(off);
    },
    round: (hay, node) => hay.round(node.options.decimals),
    floor: bindMath("floor"),
    ceil: bindMath("ceil"),
    sign: bindMath("sign"),
    ln: bindMath("ln"),
    log2: bindMath("log2"),
    log10: bindMath("log10"),
    exp: bindMath("exp"),
    sqrt: bindMath("sqrt"),
    erf: bindMath("erf"),
    erfc: bindMath("erfc"),
    coalesce: bindMulti("coalesce"),
    greatest: bindMulti("greatest"),
    least: bindMulti("least"),
    nullIf: (hay, node, ctx) => {
      const arg = node.args[1]!;
      const rhs = ctx.at(["args", 1], () => (ctx.isUntyped(arg) ? ctx.bindParam(arg, hay.rt) : ctx.bindExpr(arg, hay.rt)));
      const isPh = typeof rhs === "object" && rhs !== null && "required" in rhs;
      if (isPh) return hay.nullIf(rhs);
      const rhsEx = rhs as Ex;
      if (hay.grain === rhsEx.grain) return hay.nullIf(rhsEx);
      const MakeEx = hay.constructor as new (n: Node, g: Grain, r: RType, accessors?: boolean) => Ex;
      if (hay.grain === "agg" && arg.kind === "lit") return hay.nullIf(new MakeEx(rhsEx.node, "agg", rhsEx.rt, false));
      if (rhsEx.grain === "agg" && node.args[0]!.kind === "lit") return new MakeEx(hay.node, "agg", hay.rt, false).nullIf(rhsEx);
      return hay.nullIf(rhsEx);
    },
    clamp: (hay, node, ctx) => {
      const a1 = node.args[1]!;
      const a2 = node.args[2]!;
      const lo = ctx.at(["args", 1], () => (ctx.isUntyped(a1) ? ctx.bindParam(a1, hay.rt) : ctx.bindExpr(a1, hay.rt)));
      const hi = ctx.at(["args", 2], () => (ctx.isUntyped(a2) ? ctx.bindParam(a2, hay.rt) : ctx.bindExpr(a2, hay.rt)));
      const isPh = (v: unknown): v is Placeholder => typeof v === "object" && v !== null && "required" in v;
      const exs = [hay, ...[lo, hi].filter((v): v is Ex => !isPh(v))];
      if (!exs.some((e) => e.grain === "agg")) return hay.clamp(lo, hi);
      const MakeEx = hay.constructor as new (n: Node, g: Grain, r: RType, accessors?: boolean) => Ex;
      const align = (v: Ex | Placeholder, n: Node): Ex | Placeholder =>
        !isPh(v) && v.grain === "row" && n.kind === "lit" ? new MakeEx(v.node, "agg", v.rt, false) : v;
      return (align(hay, node.args[0]!) as Ex).clamp(align(lo, a1), align(hi, a2));
    },
    tryCast: (hay, node, ctx) => {
      const targetRt = ctx.typeOf(node.options.type);
      return hay.tryCast({ text: node.options.type!, rt: targetRt } as never);
    },
    unbrand: (hay) => {
      if (hay.rt.kind === "any") return fail("E-TYPE", "unbrand needs a known string type; call .as(...) on the expression first (§6.2).");
      return hay.unbrand();
    },
  } as const satisfies Record<Builtin, BuiltinBindFn>);
})();

// ---- ClickHouse SQL lowerings (src/sql.ts) ------------------------------------

export const BUILTIN_SQL: Readonly<Record<Builtin, BuiltinSqlFn>> = /* @__PURE__ */ (() => {
  const sqlCall1 = (fn: string, a: Frag, rt: RType): Typed => ({ sql: [`${fn}(`, a, ")"], rt });
  const sqlCall2 = (fn: string, a: Frag, b: Frag, rt: RType, uint8Bool?: true): Typed => ({
    sql: [`${fn}(`, a, ", ", b, ")"],
    rt,
    ...(uint8Bool ? { uint8Bool } : {}),
  });
  const sqlSlice = (isStr: boolean): BuiltinSqlFn => (node, ctx) => {
    const len = node.args[2] ? ctx.argAt(2) : undefined;
    const fn = isStr ? "substringUTF8" : "substring";
    return {
      sql: [`${fn}(`, isStr ? ctx.text : ctx.hay.sql, ", ", ctx.argAt(1).sql, ...(len ? [", ", len.sql] : []), ")"],
      rt: nullable(t.String.rt, ctx.hay.rt.nullable),
    };
  };
  const sqlPad = (fn: "leftPadUTF8" | "rightPadUTF8"): BuiltinSqlFn => (node, ctx) => {
    const len = ctx.argAt(1);
    const pad = node.args[2] ? ctx.argAt(2) : undefined;
    return {
      sql: [`${fn}(`, ctx.text, ", ", len.sql, ...(pad ? [", ", pad.sql] : []), ")"],
      rt: nullable(t.String.rt, ctx.hay.rt.nullable),
    };
  };
  const sqlDtPart = (fn: string, partRt: RType, mode?: string): BuiltinSqlFn => (node, ctx) => {
    const { hay } = ctx;
    const n = hay.rt.nullable;
    if (hay.rt.kind === "date") return sqlCall1(fn, hay.sql, nullable(partRt, n));
    const tz = node.options.tz ?? zoneOf(hay.rt) ?? "UTC";
    return { sql: [`${fn}(`, hay.sql, ...(mode ? [`, ${mode}`] : []), ", ", ctx.litParam("String", tz), ")"], rt: nullable(partRt, n) };
  };
  const sqlArrBool = (fnName: "arrayExists" | "arrayAll"): BuiltinSqlFn => (node, ctx) => {
    const lam = node.args[1] as Extract<Node, { kind: "lambda" }>;
    const paramName = lam.params[0]!;
    const body = ctx.withVar(paramName, ctx.hay.rt.item ?? ctx.unknown, () => ctx.expr(lam.body, "args", 1, "body"));
    const lp = `${ctx.reserved}${paramName}`;
    const cond: Frag = body.rt.nullable ? ["ifNull(", body.sql, ", 0)"] : body.sql;
    return { sql: [`${fnName}(`, lp, " -> ", cond, ", ", ctx.hay.sql, ")"], rt: BOOL, uint8Bool: true };
  };
  const sqlMath = (name: "ln" | "log2" | "log10" | "exp" | "sqrt" | "erf" | "erfc"): BuiltinSqlFn => (_node, ctx) => {
    const fn = name === "ln" ? "log" : name;
    const widen = name === "ln" || name === "log2" || name === "log10" || name === "exp";
    const arg: Frag = widen && ctx.hay.rt.text === "Float32" ? ["toFloat64(", ctx.hay.sql, ")"] : ctx.hay.sql;
    return { sql: [`${fn}(`, arg, ")"], rt: nullable(FLOAT, ctx.hay.rt.nullable) };
  };
  const sqlExtreme = (fn: "greatest" | "least"): BuiltinSqlFn => (node, ctx) => {
    const inputs = [ctx.hay, ...node.args.slice(1).map((_, i) => ctx.argAt(i + 1))];
    const common = commonBuiltInType(inputs.map((x) => x.rt), ctx.unknown);
    const unknownCommon = common.kind === "any" || common.text === "";
    const castArgs = inputs.map((x) => {
      if (x.rt.kind === "any" || x.rt.text === "" || unknownCommon) return x.rt.kind === "bool" && x.uint8Bool ? ["toBool(", x.sql, ")"] : x.sql;
      return ctx.castFullKey(x.sql, x.rt, nullable(common, x.rt.nullable), x.uint8Bool);
    });
    const anyNull = inputs.some((x) => x.rt.nullable);
    const isFloat = common.kind === "float";
    const outRt = unknownCommon ? ctx.unknown : nullable(common, anyNull);
    if (!anyNull && !isFloat) return { sql: [`${fn}(`, ...ctx.joined(castArgs, ", "), ")"], rt: outRt };
    const nanLit = common.text === "Float32" ? "CAST(nan AS Float32)" : "CAST(nan AS Float64)";
    const anyOfFrag = (tests: readonly Frag[]): Frag => (tests.length === 1 ? tests[0]! : ["or(", ...ctx.joined(tests, ", "), ")"]);
    const sql = ctx.letMany(castArgs, (refs) => {
      const call: Frag = [`${fn}(`, ...ctx.joined(refs, ", "), ")"];
      const withNan: Frag = isFloat
        ? ["if(", anyOfFrag(refs.map((r): Frag => ["isNaN(", r, ")"])), `, ${nanLit}, `, call, ")"]
        : call;
      if (!anyNull) return withNan;
      const nullTests = refs.flatMap((r, i): Frag[] => (inputs[i]!.rt.nullable ? [["isNull(", r, ")"]] : []));
      return ["if(", anyOfFrag(nullTests), ", NULL, ", withNan, ")"];
    });
    return { sql, rt: outRt };
  };
  const UNIT_NS: Record<FixedTimeDiffUnit, string> = {
    ns: "1",
    us: "1000",
    ms: "1000000",
    s: "1000000000",
    m: "60000000000",
    h: "3600000000000",
    d: "86400000000000",
    w: "604800000000000",
  };
  const sqlCalShift = (
    fnName: "addMonths" | "addDays" | "addYears" | "addWeeks",
    hay: Typed,
    offset: Typed,
    tzOpt: string | undefined,
    litParam: (type: string, value: string) => Frag,
  ): { readonly sql: Frag; readonly rt: RType } => {
    const outRt = nullable(hay.rt, hay.rt.nullable || offset.rt.nullable);
    if (hay.rt.kind === "date") {
      return { sql: [fnName, "(", hay.sql, ", ", offset.sql, ")"], rt: outRt };
    }
    const colTz = zoneOf(hay.rt);
    const tz = tzOpt ?? colTz;
    if (tz === undefined || tz === colTz) {
      return { sql: [fnName, "(", hay.sql, ", ", offset.sql, ")"], rt: outRt };
    }
    const inTz: Frag = [fnName, "(toTimeZone(", hay.sql, ", ", litParam("String", tz), "), ", offset.sql, ")"];
    if (colTz !== undefined) {
      return { sql: ["toTimeZone(", inTz, ", ", litParam("String", colTz), ")"], rt: outRt };
    }
    if (!hay.rt.text.startsWith("DateTime64")) {
      return { sql: ["toDateTime(toInt64(", inTz, "))"], rt: outRt };
    }
    const prec = hay.rt.precision ?? 0;
    return {
      sql: prec === 0
        ? ["toDateTime64(toInt64(", inTz, "), 0)"]
        : ["toDateTime64(toDecimal128(reinterpretAsInt64(", inTz, `), ${prec}) / toDecimal128(${10 ** prec}, 0), ${prec})`],
      rt: outRt,
    };
  };

  const sqlArrExtreme = (fn: "arrayMin" | "arrayMax"): BuiltinSqlFn => (_n, ctx) => {
    const item = ctx.hay.rt.item ?? ctx.unknown;
    const outRt = nullable(item, true);
    if (item.nullable || item.kind === "any" || item.text === "") {
      return sqlCall1(fn, ctx.hay.sql, outRt);
    }
    const nullTarget = `Nullable(${item.text})`;
    return {
      sql: ctx.let1((a) => ["if(empty(", a, `), CAST(NULL AS ${nullTarget}), toNullable(${fn}(`, a, ")))"], ctx.hay.sql),
      rt: outRt,
    };
  };

  const asText = (x: Typed): Frag => (/FixedString\(/.test(x.rt.text) ? ["substring(", x.sql, ", 1)"] : x.sql);

  return Object.freeze({
    "str.len": (_n, ctx) => sqlCall1("lengthUTF8", ctx.text, nullable(UINT64, ctx.hay.rt.nullable)),
    "str.lower": (_n, ctx) => sqlCall1("lowerUTF8", ctx.text, nullable(t.String.rt, ctx.hay.rt.nullable)),
    "str.upper": (_n, ctx) => sqlCall1("upperUTF8", ctx.text, nullable(t.String.rt, ctx.hay.rt.nullable)),
    "str.slice": sqlSlice(true),
    "str.contains": (_n, ctx) => {
      const needle = ctx.argAt(1);
      return {
        sql: ["(position(", ctx.text, ", ", asText(needle), ") > 0)"],
        rt: nullable(BOOL, ctx.hay.rt.nullable || needle.rt.nullable),
        uint8Bool: true,
      };
    },
    "str.icontains": (_n, ctx) => {
      const needle = ctx.argAt(1);
      return {
        sql: ["(positionCaseInsensitiveUTF8(", ctx.text, ", ", asText(needle), ") > 0)"],
        rt: nullable(BOOL, ctx.hay.rt.nullable || needle.rt.nullable),
        uint8Bool: true,
      };
    },
    "str.startsWith": (_n, ctx) => {
      const needle = ctx.argAt(1);
      return sqlCall2("startsWith", ctx.hay.sql, asText(needle), nullable(BOOL, ctx.hay.rt.nullable || needle.rt.nullable), true);
    },
    "str.endsWith": (_n, ctx) => {
      const needle = ctx.argAt(1);
      return sqlCall2("endsWith", ctx.text, asText(needle), nullable(BOOL, ctx.hay.rt.nullable || needle.rt.nullable), true);
    },
    "str.like": (_n, ctx) => {
      const pat = ctx.argAt(1);
      return sqlCall2("like", ctx.text, asText(pat), nullable(BOOL, ctx.hay.rt.nullable || pat.rt.nullable), true);
    },
    "str.ilike": (_n, ctx) => {
      const pat = ctx.argAt(1);
      return sqlCall2("ilike", ctx.text, asText(pat), nullable(BOOL, ctx.hay.rt.nullable || pat.rt.nullable), true);
    },
    "str.concat": (node, ctx) => {
      const rest = node.args.slice(1).map((_, i) => ctx.argAt(i + 1));
      const nulls = ctx.hay.rt.nullable || rest.some((r) => r.rt.nullable);
      return { sql: ["concat(", ...ctx.joined([ctx.text, ...rest.map(asText)], ", "), ")"], rt: nullable(t.String.rt, nulls) };
    },
    "str.concatWs": (node, ctx) => {
      const parts = node.args.slice(1).map((_, i) => ctx.argAt(i + 1));
      const anyNull = parts.some((p) => p.rt.nullable);
      const elems = parts.map((p): Frag => {
        const s = asText(p);
        return anyNull && !p.rt.nullable ? ["toNullable(", s, ")"] : s;
      });
      return { sql: ["arrayStringConcat([", ...ctx.joined(elems, ", "), "], ", ctx.hay.sql, ")"], rt: t.String.rt };
    },
    "str.replace": (_n, ctx) => {
      const find = ctx.argAt(1);
      const rep = ctx.argAt(2);
      return {
        sql: ["replaceAll(", ctx.text, ", ", find.sql, ", ", rep.sql, ")"],
        rt: nullable(t.String.rt, ctx.hay.rt.nullable || find.rt.nullable || rep.rt.nullable),
      };
    },
    "str.replaceOne": (_n, ctx) => {
      const find = ctx.argAt(1);
      const rep = ctx.argAt(2);
      return {
        sql: ["replaceOne(", ctx.text, ", ", find.sql, ", ", rep.sql, ")"],
        rt: nullable(t.String.rt, ctx.hay.rt.nullable || find.rt.nullable || rep.rt.nullable),
      };
    },
    "str.trim": (_n, ctx) => sqlCall1("trimBoth", ctx.text, nullable(t.String.rt, ctx.hay.rt.nullable)),
    "str.trimLeft": (_n, ctx) => sqlCall1("trimLeft", ctx.text, nullable(t.String.rt, ctx.hay.rt.nullable)),
    "str.trimRight": (_n, ctx) => sqlCall1("trimRight", ctx.text, nullable(t.String.rt, ctx.hay.rt.nullable)),
    "str.split": (_n, ctx) => {
      const sep = ctx.argAt(1);
      const out: Frag = ctx.hay.rt.nullable
        ? ctx.let1((x) => ["if(isNull(", x, "), CAST([] AS Array(String)), splitByString(", sep.sql, ", assumeNotNull(", x, ")))"], ctx.text)
        : ["splitByString(", sep.sql, ", ", ctx.text, ")"];
      return { sql: out, rt: arrayOf(t.String.rt) };
    },
    "str.match": (_n, ctx) => {
      const pat = ctx.argAt(1);
      return sqlCall2("match", ctx.text, asText(pat), nullable(BOOL, ctx.hay.rt.nullable || pat.rt.nullable), true);
    },
    "str.extract": (_n, ctx) => sqlCall2("extract", ctx.text, ctx.argAt(1).sql, nullable(t.String.rt, ctx.hay.rt.nullable)),
    "str.extractAll": (_n, ctx) => {
      const pat = ctx.argAt(1);
      const out: Frag = ctx.hay.rt.nullable
        ? ctx.let1((x) => ["if(isNull(", x, "), CAST([] AS Array(String)), extractAll(assumeNotNull(", x, "), ", pat.sql, "))"], ctx.text)
        : ["extractAll(", ctx.text, ", ", pat.sql, ")"];
      return { sql: out, rt: arrayOf(t.String.rt) };
    },
    "str.replaceRegex": (_n, ctx) => {
      const pat = ctx.argAt(1);
      const rep = ctx.argAt(2);
      return {
        sql: ["replaceRegexpAll(", ctx.text, ", ", asText(pat), ", ", asText(rep), ")"],
        rt: nullable(t.String.rt, ctx.hay.rt.nullable || pat.rt.nullable || rep.rt.nullable),
      };
    },
    "str.padLeft": sqlPad("leftPadUTF8"),
    "str.padRight": sqlPad("rightPadUTF8"),
    "str.position": (_n, ctx) => {
      const needle = ctx.argAt(1);
      return {
        sql: ["positionUTF8(", ctx.text, ", ", needle.sql, ")"],
        rt: nullable(UINT64, ctx.hay.rt.nullable || needle.rt.nullable),
      };
    },
    "bytes.len": (_n, ctx) => sqlCall1("length", ctx.hay.sql, nullable(UINT64, ctx.hay.rt.nullable)),
    "bytes.slice": sqlSlice(false),
    "dt.floor": (node, ctx) => ctx.floorTime(ctx.hay, node.options.every!, node.options.tz),
    "dt.floorDate": (node, ctx) => {
      const { hay } = ctx;
      const step = node.options.every!;
      const toOut = (d32Expr: Frag): Frag => (hay.rt.text === "Date32" ? d32Expr : ["toDate(", d32Expr, ")"]);
      const d32: Frag = hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"];
      if (step.kind === "calendar") {
        const m = BigInt(step.months);
        const idx = (x: Frag): Frag => ["((toInt64(toYear(", x, ")) - 1970) * 12 + (toInt64(toMonth(", x, ")) - 1))"];
        const floored = m === 1n
          ? ctx.let1(idx, d32)
          : (() => {
              const mSlot = ctx.litParam("Int64", m.toString());
              return ctx.let1((k) => [k, " - toInt64(positiveModulo(", k, ", ", mSlot, "))"], ctx.let1(idx, d32));
            })();
        return { sql: toOut(["addMonths(toDate32(toInt32(0)), ", floored, ")"]), rt: hay.rt };
      }
      const days = BigInt(step.ns) / DAY;
      if (days === 1n) return { sql: hay.sql, rt: hay.rt };
      const dSlot = ctx.litParam("Int64", days.toString());
      return {
        sql: toOut(ctx.let1((x) => ["toDate32(toInt32(", x, " - toInt64(positiveModulo(", x, ", ", dSlot, "))))"], ["toInt64(", d32, ")"])),
        rt: hay.rt,
      };
    },
    "dt.diff": (node, ctx) => {
      const { hay } = ctx;
      const other = ctx.argAt(1);
      const unit = node.options.unit!;
      const resRt = nullable(FLOAT, hay.rt.nullable || other.rt.nullable);
      if (isCalendarDiffUnit(unit)) {
        const chUnit = unit === "mo" ? "month" : unit === "q" ? "quarter" : "year";
        if (hay.rt.kind === "date") {
          return { sql: [`toFloat64(dateDiff('${chUnit}', `, other.sql, ", ", hay.sql, "))"], rt: resRt };
        }
        const tz = node.options.tz ?? zoneOf(hay.rt)!;
        return {
          sql: [`toFloat64(dateDiff('${chUnit}', `, other.sql, ", ", hay.sql, ", ", ctx.litParam("String", tz), "))"],
          rt: resRt,
        };
      }
      if (hay.rt.kind === "date") {
        const deltaDays: Frag = ["(toInt64(toDate32(", hay.sql, ")) - toInt64(toDate32(", other.sql, ")))"];
        return {
          sql: unit === "d" ? ["toFloat64(", deltaDays, ")"] : ["(toFloat64(", deltaDays, ") / ", ctx.litParam("Float64", "7"), ")"],
          rt: resRt,
        };
      }
      const isDateTime32 = (rt: RType): boolean => !rt.text.startsWith("DateTime64");
      if (isDateTime32(hay.rt) && isDateTime32(other.rt)) {
        const deltaSec: Frag = ["(toInt64(", hay.sql, ") - toInt64(", other.sql, "))"];
        const SEC_DIV: Partial<Record<FixedTimeDiffUnit, string>> = { m: "60", h: "3600", d: "86400", w: "604800" };
        const SEC_MUL: Partial<Record<FixedTimeDiffUnit, string>> = { ms: "1000", us: "1000000", ns: "1000000000" };
        if (unit === "s") return { sql: ["toFloat64(", deltaSec, ")"], rt: resRt };
        if (SEC_DIV[unit]) return { sql: ["(toFloat64(", deltaSec, ") / ", ctx.litParam("Float64", SEC_DIV[unit]!), ")"], rt: resRt };
        return { sql: ["(toFloat64(", deltaSec, ") * ", ctx.litParam("Float64", SEC_MUL[unit]!), ")"], rt: resRt };
      }
      const toNano128 = (x: Typed): Frag => {
        if (!x.rt.text.startsWith("DateTime64")) {
          return ["(toInt128(toInt64(", x.sql, ")) * toInt128(1000000000))"];
        }
        const mult = 10n ** BigInt(9 - (x.rt.precision ?? 0));
        const raw = (v: Frag): Frag => (mult === 1n ? ["toInt128(reinterpretAsInt64(", v, "))"] : ["(toInt128(reinterpretAsInt64(", v, `)) * toInt128(${mult}))`]);
        return x.rt.nullable ? ctx.let1((v) => ["if(isNull(", v, "), NULL, ", raw(["assumeNotNull(", v, ")"]), ")"], x.sql) : raw(x.sql);
      };
      const deltaNs: Frag = ["(", toNano128(hay), " - ", toNano128(other), ")"];
      return {
        sql: unit === "ns" ? ["toFloat64(", deltaNs, ")"] : ["(toFloat64(", deltaNs, ") / ", ctx.litParam("Float64", UNIT_NS[unit as FixedTimeDiffUnit]), ")"],
        rt: resRt,
      };
    },
    "dt.year": sqlDtPart("toYear", t.UInt16.rt),
    "dt.month": sqlDtPart("toMonth", t.UInt8.rt),
    "dt.day": sqlDtPart("toDayOfMonth", t.UInt8.rt),
    "dt.hour": sqlDtPart("toHour", t.UInt8.rt),
    "dt.minute": sqlDtPart("toMinute", t.UInt8.rt),
    "dt.second": sqlDtPart("toSecond", t.UInt8.rt),
    "dt.dayOfWeek": sqlDtPart("toDayOfWeek", t.UInt8.rt, "0"),
    "dt.week": sqlDtPart("toISOWeek", t.UInt8.rt),
    "dt.quarter": sqlDtPart("toQuarter", t.UInt8.rt),
    "dt.format": (node, ctx) => {
      const { hay } = ctx;
      const pat = ctx.argAt(1);
      const n = hay.rt.nullable;
      if (hay.rt.kind === "date") return { sql: ["formatDateTime(", hay.sql, ", ", pat.sql, ")"], rt: nullable(t.String.rt, n) };
      const tz = node.options.tz ?? zoneOf(hay.rt) ?? "UTC";
      return { sql: ["formatDateTime(", hay.sql, ", ", pat.sql, ", ", ctx.litParam("String", tz), ")"], rt: nullable(t.String.rt, n) };
    },
    "dt.parse": (node, ctx) => {
      const { rt: target, tz } = resolveDtParseTarget(node.options.type, node.options.tz, ctx.rtFromTypeText);
      const hasFmt = node.options.format !== undefined;
      const tzSlot = ctx.litParam("String", tz);
      const colTz = zoneOf(target);
      let parsed: Frag;
      if (target.kind === "date") {
        const base: Frag = hasFmt
          ? ["parseDateTimeOrNull(", ctx.text, ", ", ctx.litParam("String", node.options.format!), ", ", tzSlot, ")"]
          : ["parseDateTime64BestEffortOrNull(", ctx.text, ", 3, ", tzSlot, ")"];
        parsed = [target.text === "Date32" ? "toDate32(" : "toDate(", base, ")"];
      } else if (target.text.startsWith("DateTime64")) {
        const p = target.precision ?? 3;
        if (hasFmt) {
          const raw: Frag = ["parseDateTime64OrNull(", ctx.text, ", ", ctx.litParam("String", node.options.format!), ", ", tzSlot, ")"];
          parsed = p === 6 && colTz !== undefined
            ? raw
            : colTz !== undefined
              ? ["toDateTime64(", raw, `, ${p}, `, tzSlot, ")"]
              : ["toDateTime64(", raw, `, ${p})`];
        } else {
          const raw: Frag = ["parseDateTime64BestEffortOrNull(", ctx.text, `, ${p}, `, tzSlot, ")"];
          parsed = colTz !== undefined ? raw : ["toDateTime64(", raw, `, ${p})`];
        }
      } else {
        const raw: Frag = hasFmt
          ? ["parseDateTimeOrNull(", ctx.text, ", ", ctx.litParam("String", node.options.format!), ", ", tzSlot, ")"]
          : ["parseDateTimeBestEffortOrNull(", ctx.text, ", ", tzSlot, ")"];
        parsed = colTz !== undefined ? raw : ["toDateTime(", raw, ")"];
      }
      return { sql: parsed, rt: nullable(target, true) };
    },
    "dt.toUnixTimestamp": (node, ctx) => {
      const { hay } = ctx;
      const unit = (node.options.unit ?? "s") as "s" | "ms" | "us" | "ns";
      const outRt = nullable(t.Int64.rt, hay.rt.nullable);
      if (hay.rt.kind === "date") {
        const d32: Frag = hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"];
        const mul = unit === "s" ? "86400" : unit === "ms" ? "86400000" : unit === "us" ? "86400000000" : "86400000000000";
        return { sql: ["(toInt64(", d32, `) * toInt64(${mul}))`], rt: outRt };
      }
      if (!hay.rt.text.startsWith("DateTime64")) {
        if (unit === "s") return { sql: ["toInt64(", hay.sql, ")"], rt: outRt };
        const mul = unit === "ms" ? "1000" : unit === "us" ? "1000000" : "1000000000";
        return { sql: ["(toInt64(", hay.sql, `) * toInt64(${mul}))`], rt: outRt };
      }
      const fn =
        unit === "s" ? "toUnixTimestamp64Second"
        : unit === "ms" ? "toUnixTimestamp64Milli"
        : unit === "us" ? "toUnixTimestamp64Micro"
        : "toUnixTimestamp64Nano";
      return { sql: [`${fn}(`, hay.sql, ")"], rt: outRt };
    },
    "arr.len": (_n, ctx) => sqlCall1("length", ctx.hay.sql, UINT64),
    "arr.at": (_n, ctx) => {
      const item = ctx.hay.rt.item ?? ctx.unknown;
      return sqlCall2("arrayElementOrNull", ctx.hay.sql, ctx.argAt(1).sql, item.kind === "array" || item.kind === "map" ? item : nullable(item));
    },
    "arr.contains": (_n, ctx) => {
      const needle = ctx.argAt(1);
      const needleSql: Frag = needle.rt.kind === "bool" && needle.uint8Bool ? ["toBool(", needle.sql, ")"] : needle.sql;
      return sqlCall2("has", ctx.hay.sql, needleSql, BOOL, true);
    },
    "arr.map": (node, ctx) => {
      const lam = node.args[1] as Extract<Node, { kind: "lambda" }>;
      const paramName = lam.params[0]!;
      const body = ctx.withVar(paramName, ctx.hay.rt.item ?? ctx.unknown, () => ctx.expr(lam.body, "args", 1, "body"));
      const lp = `${ctx.reserved}${paramName}`;
      const mapped: Frag = body.rt.kind === "bool" && body.uint8Bool ? ["toBool(", body.sql, ")"] : body.sql;
      return { sql: ["arrayMap(", lp, " -> ", mapped, ", ", ctx.hay.sql, ")"], rt: arrayOf(body.rt) };
    },
    "arr.filter": (node, ctx) => {
      const lam = node.args[1] as Extract<Node, { kind: "lambda" }>;
      const paramName = lam.params[0]!;
      const body = ctx.withVar(paramName, ctx.hay.rt.item ?? ctx.unknown, () => ctx.expr(lam.body, "args", 1, "body"));
      const lp = `${ctx.reserved}${paramName}`;
      const cond: Frag = body.rt.nullable ? ["ifNull(", body.sql, ", 0)"] : body.sql;
      return { sql: ["arrayFilter(", lp, " -> ", cond, ", ", ctx.hay.sql, ")"], rt: ctx.hay.rt };
    },
    "arr.exists": sqlArrBool("arrayExists"),
    "arr.all": sqlArrBool("arrayAll"),
    "arr.distinct": (_n, ctx) => sqlCall1("arrayDistinct", ctx.hay.sql, ctx.hay.rt.kind === "array" ? arrayOf(nullable(ctx.hay.rt.item ?? ctx.unknown, false)) : ctx.hay.rt),
    "arr.sort": (node, ctx) => sqlCall1(node.options.dir === "desc" ? "arrayReverseSort" : "arraySort", ctx.hay.sql, ctx.hay.rt),
    "arr.flatten": (_n, ctx) => sqlCall1("arrayFlatten", ctx.hay.sql, ctx.hay.rt.item ?? ctx.unknown),
    "arr.sum": (_n, ctx) => {
      const { hay } = ctx;
      const item = hay.rt.item ?? ctx.unknown;
      const outRt = item.kind === "opaque" || item.kind === "any" ? ctx.unknown : nullable(sumType(item), hay.rt.nullable);
      if (item.nullable && item.kind !== "opaque" && item.kind !== "any") {
        const zero = item.kind === "float" && item.bits === 64 ? "0." : ctx.zeroLit(nullable(item, false));
        return { sql: ["arraySum(_chdf_s -> ifNull(_chdf_s, ", zero, "), ", hay.sql, ")"], rt: outRt };
      }
      return sqlCall1("arraySum", hay.sql, outRt);
    },
    "arr.join": (node, ctx) => {
      const outRt = nullable(t.String.rt, ctx.hay.rt.nullable);
      if (node.args.length > 1) return sqlCall2("arrayStringConcat", ctx.hay.sql, ctx.argAt(1).sql, outRt);
      return sqlCall1("arrayStringConcat", ctx.hay.sql, outRt);
    },
    "arr.reverse": (_n, ctx) => sqlCall1("arrayReverse", ctx.hay.sql, ctx.hay.rt),
    "arr.slice": (node, ctx) => {
      const off = ctx.argAt(1);
      const len = node.args[2] ? ctx.argAt(2) : undefined;
      return {
        sql: ["arraySlice(", ctx.hay.sql, ", ", off.sql, ...(len ? [", ", len.sql] : []), ")"],
        rt: ctx.hay.rt,
      };
    },
    "arr.indexOf": (_n, ctx) => {
      const needle = ctx.argAt(1);
      const needleSql: Frag = needle.rt.kind === "bool" && needle.uint8Bool ? ["toBool(", needle.sql, ")"] : needle.sql;
      return sqlCall2("indexOf", ctx.hay.sql, needleSql, nullable(UINT64, ctx.hay.rt.nullable));
    },
    "arr.min": sqlArrExtreme("arrayMin"),
    "arr.max": sqlArrExtreme("arrayMax"),
    "map.values": (_n, ctx) => sqlCall1("mapValues", ctx.hay.sql, arrayOf(ctx.hay.rt.item ?? ctx.unknown)),
    "map.contains": (_n, ctx) => {
      const k = ctx.argAt(1);
      const outRt = nullable(BOOL, ctx.hay.rt.nullable || k.rt.nullable);
      if (!k.rt.nullable) return sqlCall2("mapContains", ctx.hay.sql, k.sql, outRt, true);
      return {
        sql: ctx.let1((kv) => ["if(isNull(", kv, "), CAST(NULL AS Nullable(Bool)), toNullable(toBool(mapContains(", ctx.hay.sql, ", assumeNotNull(", kv, ")))))"], k.sql),
        rt: outRt,
      };
    },
    "map.len": (_n, ctx) => sqlCall1("length", ctx.hay.sql, UINT64),
    jsonPath: (node, ctx) => {
      const { hay } = ctx;
      const targetRt = ctx.rtFromTypeText(node.options.type!);
      const isScalar = ctx.isScalarKind(targetRt.kind);
      const targetText = isScalar ? `Nullable(${nullable(targetRt, false).text})` : targetRt.text;
      const outRt = isScalar ? nullable(targetRt, true) : targetRt;
      const segs = node.options.path!.split(".");
      const isNativeJson = hay.rt.kind === "json" || hay.rt.text === "JSON" || hay.rt.text.startsWith("JSON(");
      const needsJsonExtract = (rt: RType): boolean =>
        rt.kind === "tuple" || rt.kind === "map" || (rt.kind === "array" && rt.item !== undefined && needsJsonExtract(rt.item));
      if (isNativeJson) {
        if (needsJsonExtract(targetRt)) {
          const pathParams = segs.map((seg) => ctx.litParam("String", seg));
          const extract = (doc: Frag): Frag => [
            "JSONExtract(toJSONString(", doc, "), ", ...ctx.joined(pathParams, ", "), `, ${ctx.quoteLabel(targetText)})`,
          ];
          if (!hay.rt.nullable) {
            return { sql: extract(hay.sql), rt: outRt };
          }
          const empty = targetRt.kind === "array"
            ? `CAST([] AS ${targetText})`
            : targetRt.kind === "map"
              ? `CAST(map() AS ${targetText})`
              : `defaultValueOfTypeName(${ctx.quoteLabel(targetText)})`;
          return {
            sql: ctx.let1((v) => ["if(isNull(", v, "), ", empty, ", ", extract(["assumeNotNull(", v, ")"]), ")"], hay.sql),
            rt: outRt,
          };
        }
        const subSuffix = segs.map((seg) => `.${ctx.quote(seg)}`);
        if (!hay.rt.nullable) {
          const sub: Frag = [hay.sql, ...subSuffix];
          return isScalar
            ? { sql: ["accurateCastOrNull(", sub, `, ${ctx.quoteLabel(targetText)})`], rt: outRt }
            : { sql: ["CAST(", sub, ` AS ${targetText})`], rt: outRt };
        }
        // Nullable(JSON) subcolumn access: CH 26.8 rejects tupleElement(Nullable(JSON), ...), and bare assumeNotNull(x)
        // leaks prior non-null row buffers on NULL rows; evaluate once via let1 and branch on isNull() (L13).
        return {
          sql: ctx.let1((v) => {
            const sub: Frag = ["assumeNotNull(", v, ")", ...subSuffix];
            if (isScalar) {
              return ["if(isNull(", v, "), ", `CAST(NULL AS ${targetText})`, ", accurateCastOrNull(", sub, `, ${ctx.quoteLabel(targetText)}))`];
            }
            const empty = targetRt.kind === "array"
              ? `CAST([] AS ${targetText})`
              : targetRt.kind === "json"
                ? `CAST('{}' AS ${targetText})`
                : `defaultValueOfTypeName(${ctx.quoteLabel(targetText)})`;
            return ["if(isNull(", v, "), ", empty, ", CAST(", sub, ` AS ${targetText}))`];
          }, hay.sql),
          rt: outRt,
        };
      }
      const pathParams = segs.map((seg) => ctx.litParam("String", seg));
      if (hay.rt.nullable && (targetRt.kind === "tuple" || targetRt.kind === "json")) {
        const empty = targetRt.kind === "json" ? `CAST('{}' AS ${targetText})` : `defaultValueOfTypeName(${ctx.quoteLabel(targetText)})`;
        return {
          sql: ctx.let1((v) => ["if(isNull(", v, "), ", empty, ", JSONExtract(assumeNotNull(", v, "), ", ...ctx.joined(pathParams, ", "), `, ${ctx.quoteLabel(targetText)}))`], hay.sql),
          rt: outRt,
        };
      }
      return { sql: ["JSONExtract(", hay.sql, ", ", ...ctx.joined(pathParams, ", "), `, ${ctx.quoteLabel(targetText)})`], rt: outRt };
    },
    jsonHas: (node, ctx) => {
      const { hay } = ctx;
      const segs = node.options.path!.split(".");
      const pathParams = segs.map((seg) => ctx.litParam("String", seg));
      const isNativeJson = hay.rt.kind === "json" || hay.rt.text === "JSON" || hay.rt.text.startsWith("JSON(");
      const outRt = nullable(BOOL, hay.rt.nullable);
      if (isNativeJson) {
        if (!hay.rt.nullable) {
          return { sql: ["JSONHas(toJSONString(", hay.sql, "), ", ...ctx.joined(pathParams, ", "), ")"], rt: outRt, uint8Bool: true };
        }
        return {
          sql: ctx.let1(
            (v) => ["if(isNull(", v, "), CAST(NULL AS Nullable(Bool)), toNullable(toBool(JSONHas(toJSONString(assumeNotNull(", v, ")), ", ...ctx.joined(pathParams, ", "), "))))"],
            hay.sql,
          ),
          rt: outRt,
        };
      }
      return { sql: ["JSONHas(", ctx.text, ", ", ...ctx.joined(pathParams, ", "), ")"], rt: outRt, uint8Bool: true };
    },
    jsonKeys: (node, ctx) => {
      const { hay } = ctx;
      const segs = node.options.path ? node.options.path.split(".") : [];
      const pathParams = segs.map((seg) => ctx.litParam("String", seg));
      const tail: Frag[] = pathParams.length ? [", ", ...ctx.joined(pathParams, ", ")] : [];
      const isNativeJson = hay.rt.kind === "json" || hay.rt.text === "JSON" || hay.rt.text.startsWith("JSON(");
      const src = isNativeJson ? hay.sql : ctx.text;
      const doc = (v: Frag): Frag => (isNativeJson ? ["toJSONString(", v, ")"] : v);
      if (hay.rt.nullable) {
        return {
          sql: ctx.let1((v) => ["if(isNull(", v, "), CAST([] AS Array(String)), JSONExtractKeys(", doc(["assumeNotNull(", v, ")"]), ...tail, "))"], src),
          rt: arrayOf(t.String.rt),
        };
      }
      return { sql: ["JSONExtractKeys(", doc(src), ...tail, ")"], rt: arrayOf(t.String.rt) };
    },
    tupleAt: (node, ctx) => {
      const idx = node.options.index!;
      const elRt = ctx.hay.rt.elements?.[idx - 1] ?? ctx.unknown;
      const resRt = elRt.kind === "array" || elRt.kind === "map" ? elRt : nullable(elRt, elRt.nullable || ctx.hay.rt.nullable);
      return { sql: ["tupleElement(", ctx.hay.sql, `, ${idx})`], rt: resRt };
    },
    tupleField: (node, ctx) => {
      const field = node.options.field!;
      const names = ctx.hay.rt.elementNames;
      const idx = names ? names.indexOf(field) : -1;
      const elRt = idx >= 0 && ctx.hay.rt.elements?.[idx] ? ctx.hay.rt.elements[idx]! : ctx.unknown;
      const byIndex = idx >= 0 && names!.some((n) => n === undefined || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
      const resRt = elRt.kind === "array" || elRt.kind === "map" ? elRt : nullable(elRt, elRt.nullable || ctx.hay.rt.nullable);
      return {
        sql: ["tupleElement(", ctx.hay.sql, `, ${byIndex ? idx + 1 : ctx.quoteLabel(field)})`],
        rt: resRt,
      };
    },
    keys: (_n, ctx) => sqlCall1("mapKeys", ctx.hay.sql, arrayOf(nullable(ctx.hay.rt.key ?? ctx.unknown, false))),
    plus: (node, ctx) => ctx.shiftTime(ctx.hay, node.options.length!, true),
    minus: (node, ctx) => ctx.shiftTime(ctx.hay, node.options.length!, false),
    lastDayOfMonth: (node, ctx) => {
      const { hay } = ctx;
      const n = hay.rt.nullable;
      if (hay.rt.kind === "date" && hay.rt.text === "Date") {
        return sqlCall1("toLastDayOfMonth", hay.sql, nullable(t.Date.rt, n));
      }
      const d32: Frag = hay.rt.kind === "date"
        ? hay.sql
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ctx.let1(
          (v) => ["addDays(addMonths(toDate32(toInt32(0)), (toInt64(toYear(", v, ")) - 1970) * 12 + toInt64(toMonth(", v, "))), -1)"],
          d32,
        ),
        rt: nullable(t.Date32.rt, n),
      };
    },
    isEndOfMonth: (node, ctx) => {
      const { hay } = ctx;
      const d32: Frag = hay.rt.kind === "date"
        ? (hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"])
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ["(toDayOfMonth(addDays(", d32, ", 1)) = 1)"],
        rt: nullable(BOOL, hay.rt.nullable),
        uint8Bool: true,
      };
    },
    addMonths: (node, ctx) => sqlCalShift("addMonths", ctx.hay, ctx.argAt(1), node.options.tz, ctx.litParam),
    addDays: (node, ctx) => {
      const { hay } = ctx;
      const offset = ctx.argAt(1);
      const colTz = zoneOf(hay.rt);
      const tz = node.options.tz ?? colTz;
      if (hay.rt.kind === "time" && tz !== undefined && tz !== colTz) {
        return sqlCalShift("addDays", hay, offset, node.options.tz, ctx.litParam);
      }
      return {
        sql: ["plus(", hay.sql, ", toIntervalDay(", offset.sql, "))"],
        rt: nullable(hay.rt, hay.rt.nullable || offset.rt.nullable),
      };
    },
    startOfQuarter: (node, ctx) => {
      const { hay } = ctx;
      const n = hay.rt.nullable;
      if (hay.rt.kind === "date" && hay.rt.text === "Date") {
        return sqlCall1("toStartOfQuarter", hay.sql, nullable(t.Date.rt, n));
      }
      const d32: Frag = hay.rt.kind === "date"
        ? hay.sql
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ["dateTrunc('quarter', ", d32, ")"],
        rt: nullable(t.Date32.rt, n),
      };
    },
    startOfMonth: (node, ctx) => {
      const { hay } = ctx;
      const n = hay.rt.nullable;
      if (hay.rt.kind === "date" && hay.rt.text === "Date") {
        return sqlCall1("toStartOfMonth", hay.sql, nullable(t.Date.rt, n));
      }
      const d32: Frag = hay.rt.kind === "date"
        ? hay.sql
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ctx.let1((v) => ["addDays(", v, ", 1 - toInt32(toDayOfMonth(", v, ")))"], d32),
        rt: nullable(t.Date32.rt, n),
      };
    },
    startOfYear: (node, ctx) => {
      const { hay } = ctx;
      const n = hay.rt.nullable;
      if (hay.rt.kind === "date" && hay.rt.text === "Date") {
        return sqlCall1("toStartOfYear", hay.sql, nullable(t.Date.rt, n));
      }
      const yr: Frag = hay.rt.kind === "date"
        ? ["toYear(", hay.sql, ")"]
        : ["toYear(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ["makeDate32(", yr, ", 1, 1)"],
        rt: nullable(t.Date32.rt, n),
      };
    },
    startOfWeek: (node, ctx) => {
      const { hay } = ctx;
      const d32: Frag = hay.rt.kind === "date"
        ? (hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"])
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ctx.let1((v) => ["addDays(", v, ", 1 - toInt32(toDayOfWeek(", v, ")))"], d32),
        rt: nullable(t.Date32.rt, hay.rt.nullable),
      };
    },
    endOfWeek: (node, ctx) => {
      const { hay } = ctx;
      const d32: Frag = hay.rt.kind === "date"
        ? (hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"])
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ctx.let1((v) => ["addDays(", v, ", 7 - toInt32(toDayOfWeek(", v, ")))"], d32),
        rt: nullable(t.Date32.rt, hay.rt.nullable),
      };
    },
    endOfQuarter: (node, ctx) => {
      const { hay } = ctx;
      const d32: Frag = hay.rt.kind === "date"
        ? (hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"])
        : ["toDate32(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ctx.let1(
          (v) => ["makeDate32(toYear(", v, "), intDiv(toMonth(", v, ") - 1, 3) * 3 + 3, if(toMonth(", v, ") BETWEEN 4 AND 9, 30, 31))"],
          d32,
        ),
        rt: nullable(t.Date32.rt, hay.rt.nullable),
      };
    },
    endOfYear: (node, ctx) => {
      const { hay } = ctx;
      const yr: Frag = hay.rt.kind === "date"
        ? ["toYear(", hay.sql, ")"]
        : ["toYear(", hay.sql, ", ", ctx.litParam("String", node.options.tz ?? zoneOf(hay.rt) ?? "UTC"), ")"];
      return {
        sql: ["makeDate32(", yr, ", 12, 31)"],
        rt: nullable(t.Date32.rt, hay.rt.nullable),
      };
    },
    addYears: (node, ctx) => sqlCalShift("addYears", ctx.hay, ctx.argAt(1), node.options.tz, ctx.litParam),
    addWeeks: (node, ctx) => sqlCalShift("addWeeks", ctx.hay, ctx.argAt(1), node.options.tz, ctx.litParam),
    round: (node, ctx) => {
      const d = node.options.decimals ?? 0;
      return {
        sql: d === 0 ? ["roundBankers(", ctx.hay.sql, ")"] : ["roundBankers(", ctx.hay.sql, ", ", ctx.litParam("Int8", String(d)), ")"],
        rt: ctx.hay.rt,
      };
    },
    floor: (_n, ctx) => sqlCall1("floor", ctx.hay.sql, ctx.hay.rt),
    ceil: (_n, ctx) => sqlCall1("ceil", ctx.hay.sql, ctx.hay.rt),
    sign: (_n, ctx) => sqlCall1("sign", ctx.hay.sql, nullable(t.Int8.rt, ctx.hay.rt.nullable)),
    ln: sqlMath("ln"),
    log2: sqlMath("log2"),
    log10: sqlMath("log10"),
    exp: sqlMath("exp"),
    sqrt: sqlMath("sqrt"),
    erf: sqlMath("erf"),
    erfc: sqlMath("erfc"),
    coalesce: (node, ctx) => {
      const inputs = [ctx.hay, ...node.args.slice(1).map((_, i) => ctx.argAt(i + 1))];
      const common = commonBuiltInType(inputs.map((x) => x.rt), ctx.unknown);
      const unknownCommon = common.kind === "any" || common.text === "";
      const args = inputs.map((x) => {
        if (x.rt.kind === "any" || x.rt.text === "" || unknownCommon) return x.rt.kind === "bool" && x.uint8Bool ? ["toBool(", x.sql, ")"] : x.sql;
        return ctx.castFullKey(x.sql, x.rt, nullable(common, x.rt.nullable), x.uint8Bool);
      });
      const outRt = unknownCommon ? ctx.unknown : nullable(common, inputs.every((x) => x.rt.nullable));
      return { sql: ["coalesce(", ...ctx.joined(args, ", "), ")"], rt: outRt };
    },
    greatest: sqlExtreme("greatest"),
    least: sqlExtreme("least"),
    nullIf: (_node, ctx) => {
      const lhs: Frag = ctx.hay.rt.kind === "bool" && ctx.hay.uint8Bool ? ["toBool(", ctx.hay.sql, ")"] : ctx.hay.sql;
      const rhs = ctx.argAt(1);
      const rhsSql: Frag = rhs.rt.kind === "bool" && rhs.uint8Bool ? ["toBool(", rhs.sql, ")"] : rhs.sql;
      return { sql: ["nullIf(", lhs, ", ", rhsSql, ")"], rt: nullable(ctx.hay.rt, true) };
    },
    clamp: (_node, ctx) => {
      const lo = ctx.argAt(1);
      const hi = ctx.argAt(2);
      const inputs = [ctx.hay, lo, hi];
      const common = commonBuiltInType(inputs.map((x) => x.rt), ctx.unknown);
      const unknownCommon = common.kind === "any" || common.text === "";
      const castArgs = inputs.map((x) => {
        if (x.rt.kind === "any" || x.rt.text === "" || unknownCommon) return x.sql;
        return ctx.castFullKey(x.sql, x.rt, nullable(common, x.rt.nullable), x.uint8Bool);
      });
      const anyNull = inputs.some((x) => x.rt.nullable);
      const isFloat = common.kind === "float";
      const outRt = unknownCommon ? ctx.unknown : nullable(common, anyNull);
      const nanLit = common.text === "Float32" ? "CAST(nan AS Float32)" : "CAST(nan AS Float64)";
      const anyOfFrag = (tests: readonly Frag[]): Frag => (tests.length === 1 ? tests[0]! : ["or(", ...ctx.joined(tests, ", "), ")"]);
      const sql = ctx.letMany(castArgs, ([vx, vlo, vhi]) => {
        const clamped: Frag = ["if(", vx!, " > ", vhi!, ", if(", vhi!, " < ", vlo!, ", ", vlo!, ", ", vhi!, "), if(", vx!, " < ", vlo!, ", ", vlo!, ", ", vx!, "))"];
        const withNan: Frag = isFloat
          ? ["if(", anyOfFrag([["isNaN(", vx!, ")"], ["isNaN(", vlo!, ")"], ["isNaN(", vhi!, ")"]]), `, ${nanLit}, `, clamped, ")"]
          : clamped;
        if (!anyNull) return withNan;
        const nullTests = [vx!, vlo!, vhi!].flatMap((r, i): Frag[] => (inputs[i]!.rt.nullable ? [["isNull(", r, ")"]] : []));
        return ["if(", anyOfFrag(nullTests), ", NULL, ", withNan, ")"];
      });
      return { sql, rt: outRt };
    },
    tryCast: (node, ctx) => {
      const { hay } = ctx;
      const innerType = node.options.type!.replace(/^Nullable\((.*)\)$/, "$1");
      const target = nullable(ctx.rtFromTypeText(innerType), false);
      const outRt = nullable(target, true);
      const targetText = target.text;
      const nullCast = `CAST(NULL AS Nullable(${targetText}))`;
      const argSql: Frag = hay.rt.kind === "bool" && hay.uint8Bool ? ["toBool(", hay.sql, ")"] : hay.sql;

      if (targetText === "String") {
        if (hay.rt.text === "String") return { sql: hay.rt.nullable ? hay.sql : ["toNullable(", hay.sql, ")"], rt: outRt };
        const strExpr: Frag = /FixedString\(/.test(hay.rt.text) ? ["substring(", hay.sql, ", 1)"] : ["toString(", argSql, ")"];
        return { sql: hay.rt.nullable ? strExpr : ["toNullable(", strExpr, ")"], rt: outRt };
      }
      if (nullable(hay.rt, false).text === targetText) {
        return { sql: hay.rt.nullable ? argSql : ["toNullable(", argSql, ")"], rt: outRt };
      }
      if (target.kind === "enum") {
        const dt = parseDtype(targetText);
        if (dt.kind === "enum" && dt.members.length > 0) {
          if (hay.rt.kind === "string" || hay.rt.kind === "enum") {
            const allowed = dt.members.map(([l]) => ctx.litParam("String", l));
            const firstLabel = ctx.litParam("String", dt.members[0]![0]);
            const src: Frag = hay.rt.kind === "enum" ? ["toString(", hay.sql, ")"] : ctx.text;
            const guard = (v: Frag): Frag => {
              const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
              const inList: Frag = [nn, " IN (", ...ctx.joined(allowed, ", "), ")"];
              const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inList] : inList;
              return ["if(", cond, ", accurateCastOrNull(if(", inList, ", ", nn, ", ", firstLabel, `), ${ctx.quoteLabel(targetText)}), ${nullCast})`];
            };
            return { sql: ctx.let1(guard, src), rt: outRt };
          }
          if (hay.rt.kind === "int") {
            const allowed: Frag[] = dt.members.map(([, code]) => String(code));
            const firstCode = String(dt.members[0]![1]);
            const guard = (v: Frag): Frag => {
              const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
              const inList: Frag = [nn, " IN (", ...ctx.joined(allowed, ", "), ")"];
              const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inList] : inList;
              return ["if(", cond, ", accurateCastOrNull(if(", inList, ", ", nn, ", ", firstCode, `), ${ctx.quoteLabel(targetText)}), ${nullCast})`];
            };
            return { sql: ctx.let1(guard, hay.sql), rt: outRt };
          }
        }
      }
      if (target.kind === "date") {
        if (hay.rt.kind === "string") {
          const parsed: Frag = ["toDate32(accurateCastOrNull(", ctx.text, `, ${ctx.quoteLabel("DateTime64(0, 'UTC')")}))`];
          if (targetText === "Date32") return { sql: parsed, rt: outRt };
          return {
            sql: ctx.let1(
              (v) => {
                const nn: Frag = ["assumeNotNull(", v, ")"];
                const inRange: Frag = ["toInt32(", nn, ") >= 0 AND toInt32(", nn, ") <= 65535"];
                return ["if(isNotNull(", v, ") AND ", inRange, ", toNullable(toDate(if(isNotNull(", v, ") AND ", inRange, ", ", nn, `, toDate32(0)))), ${nullCast})`];
              },
              parsed,
            ),
            rt: outRt,
          };
        }
        if (hay.rt.kind === "date" || hay.rt.kind === "time") {
          const d32: Frag = hay.rt.text === "Date32" ? hay.sql : ["toDate32(", hay.sql, ")"];
          if (targetText === "Date32") return { sql: hay.rt.nullable ? d32 : ["toNullable(", d32, ")"], rt: outRt };
          return {
            sql: ctx.let1(
              (v) => {
                const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
                const inRange: Frag = ["toInt32(", nn, ") >= 0 AND toInt32(", nn, ") <= 65535"];
                const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inRange] : inRange;
                return ["if(", cond, ", toNullable(toDate(if(", cond, ", ", nn, `, toDate32(0)))), ${nullCast})`];
              },
              d32,
            ),
            rt: outRt,
          };
        }
        if (hay.rt.kind === "int") {
          const lo = targetText === "Date32" ? "-25567" : "0";
          const hi = targetText === "Date32" ? "120529" : "65535";
          const fn = targetText === "Date32" ? "toDate32" : "toDate";
          return {
            sql: ctx.let1(
              (v) => {
                const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
                const inRange: Frag = [nn, ` >= ${lo} AND `, nn, ` <= ${hi}`];
                const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inRange] : inRange;
                return ["if(", cond, `, toNullable(${fn}(toInt32(if(`, cond, ", ", nn, `, 0)))), ${nullCast})`];
              },
              hay.sql,
            ),
            rt: outRt,
          };
        }
      }
      if (target.kind === "time") {
        const to64 = targetText.startsWith("DateTime64");
        const toTz = zoneOf(target);
        const tzArgs: Frag[] = toTz !== undefined ? [", ", ctx.litParam("String", toTz)] : [];
        if (!to64) {
          const dt64Type = toTz !== undefined ? `DateTime64(0, '${toTz}')` : "DateTime64(0)";
          if (hay.rt.kind === "string") {
            const parsed: Frag = ["accurateCastOrNull(", ctx.text, `, ${ctx.quoteLabel(dt64Type)})`];
            return {
              sql: ctx.let1(
                (v) => {
                  const s: Frag = ["toInt64(assumeNotNull(", v, "))"];
                  const inRange: Frag = [s, " >= 0 AND ", s, " <= 4294967295"];
                  return ["if(isNotNull(", v, ") AND ", inRange, ", toNullable(toDateTime(if(isNotNull(", v, ") AND ", inRange, ", ", s, ", toInt64(0))", ...tzArgs, `)), ${nullCast})`];
                },
                parsed,
              ),
              rt: outRt,
            };
          }
          if (hay.rt.kind === "date" || hay.rt.kind === "time") {
            const secs: Frag = hay.rt.kind === "date"
              ? ["toInt64(toDateTime64(toDate32(", hay.sql, "), 0", ...tzArgs, "))"]
              : hay.rt.text.startsWith("DateTime64")
                ? ["toUnixTimestamp64Second(", hay.sql, ")"]
                : ["toInt64(", hay.sql, ")"];
            return {
              sql: ctx.let1(
                (v) => {
                  const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
                  const inRange: Frag = [nn, " >= 0 AND ", nn, " <= 4294967295"];
                  const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inRange] : inRange;
                  return ["if(", cond, ", toNullable(toDateTime(if(", cond, ", ", nn, ", toInt64(0))", ...tzArgs, `)), ${nullCast})`];
                },
                secs,
              ),
              rt: outRt,
            };
          }
        } else {
          const tp = target.precision ?? 0;
          if (tp === 9 && hay.rt.kind === "date" && hay.rt.text === "Date32") {
            const tzSlot = ctx.litParam("String", toTz ?? "UTC");
            return {
              sql: ctx.let1(
                (v) => {
                  const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
                  const inRange: Frag = ["toInt64(toDateTime64(", nn, ", 0, ", tzSlot, ")) <= 9223372036"];
                  const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inRange] : inRange;
                  return ["if(", cond, ", toNullable(toDateTime64(if(", cond, ", ", nn, ", toDate32(0)), 9", ...tzArgs, `)), ${nullCast})`];
                },
                hay.sql,
              ),
              rt: outRt,
            };
          }
          if (tp === 9 && hay.rt.kind === "time" && hay.rt.text.startsWith("DateTime64") && (hay.rt.precision ?? 0) < 9) {
            const fp = hay.rt.precision ?? 0;
            const maxTicks = (9223372036854775807n / 10n ** BigInt(9 - fp)).toString();
            const zeroDt = `toDateTime64(0, ${fp})`;
            return {
              sql: ctx.let1(
                (v) => {
                  const nn: Frag = hay.rt.nullable ? ["assumeNotNull(", v, ")"] : v;
                  const inRange: Frag = ["reinterpretAsInt64(", nn, `) <= ${maxTicks}`];
                  const cond: Frag = hay.rt.nullable ? ["isNotNull(", v, ") AND ", inRange] : inRange;
                  return ["if(", cond, ", toNullable(toDateTime64(if(", cond, ", ", nn, `, ${zeroDt}), 9`, ...tzArgs, `)), ${nullCast})`];
                },
                hay.sql,
              ),
              rt: outRt,
            };
          }
        }
      }
      return { sql: ["accurateCastOrNull(", argSql, `, ${ctx.quoteLabel(targetText)})`], rt: outRt };
    },
    unbrand: (_node, ctx) => ctx.hay,
  } as const satisfies Record<Builtin, BuiltinSqlFn>);
})();

// ---- Local engine execution semantics (src/local.ts) ---------------------------

export const BUILTIN_LOCAL: Readonly<Record<Builtin, LocalBuiltinHandler>> = /* @__PURE__ */ (() => {
  const L_BOOL: ChDtype = { kind: "bool" };
  const L_INT8: ChDtype = { kind: "int", bits: 8, signed: true };
  const L_UINT8: ChDtype = { kind: "int", bits: 8, signed: false };
  const L_UINT16: ChDtype = { kind: "int", bits: 16, signed: false };
  const L_INT64: ChDtype = { kind: "int", bits: 64, signed: true };
  const L_UINT64: ChDtype = { kind: "int", bits: 64, signed: false };
  const L_FLOAT64: ChDtype = { kind: "float", bits: 64 };
  const L_STRING: ChDtype = { kind: "string" };
  const L_DAY_NS = 86_400_000_000_000n;
  const daysYMD = (y: number, m: number, d: number): number => Number(daysFromCivil(BigInt(y), BigInt(m), BigInt(d)));
  const DATE32_MIN = daysFromCivil(1900n, 1n, 1n);
  const DATE32_MAX = daysFromCivil(2299n, 12n, 31n);
  const DT64_9_MAX = 9_223_372_036_854_775_807n;
  const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
  const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
  const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
  const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
  let utf8Enc: TextEncoder | undefined;
  let utf8Dec: TextDecoder | undefined;
  const encUtf8 = (): TextEncoder => (utf8Enc ??= new TextEncoder());
  const decUtf8 = (): TextDecoder => (utf8Dec ??= new TextDecoder());

  const TIME_DIFF_UNIT_NS: Readonly<Record<string, number>> = {
    ns: 1,
    us: 1e3,
    ms: 1e6,
    s: 1e9,
    m: 6e10,
    h: 3.6e12,
    d: 8.64e13,
    w: 6.048e14,
  };

  const localSupported = (
    fn: (recv: LocalVal, node: BuiltinNode, ctx: LocalBuiltinCtx) => LocalVal,
  ): LocalBuiltinHandler => Object.freeze({ supported: true as const, eval: fn });

  const localStrPred = (op: (hay: string, needle: string) => boolean): LocalBuiltinHandler =>
    localSupported((recv, _node, ctx) => {
      const sub = ctx.arg(1);
      return { v: sub.v === null ? null : op(String(recv.v), String(sub.v)), base: L_BOOL };
    });

  const likeRegex = (pattern: string, ignoreCase = false): RegExp => {
    let out = "^";
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!;
      if (ch === "\\") {
        const next = pattern[++i];
        out += next === undefined ? "\\\\" : next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      } else if (ch === "%") out += ".*";
      else if (ch === "_") out += ".";
      else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    return new RegExp(`${out}$`, ignoreCase ? "sui" : "su");
  };

  const localArrExtreme = (sign: 1 | -1): LocalBuiltinHandler =>
    localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      let best: unknown = null;
      let sawNan = false;
      for (const el of arr) {
        const v = ctx.toInternal(el, itemBase);
        if (v === null) continue;
        if (typeof v === "number" && Number.isNaN(v)) {
          sawNan = true;
          continue;
        }
        if (best === null || ctx.compareNonNull(v, itemBase, best, itemBase, true) * sign > 0) best = v;
      }
      return { v: best !== null ? best : sawNan ? Number.NaN : null, base: itemBase };
    });

  const compileRe = (pattern: string, what: string, flags = "su"): RegExp => {
    try {
      return new RegExp(pattern, flags);
    } catch (err) {
      return fail("E-TYPE", `Invalid regular expression in ${what}: ${JSON.stringify(pattern)}.`, { cause: err });
    }
  };
  const applyRegexReplace = (text: string, re: RegExp, groups: number, rep: string): string => {
    const parts: Array<string | number> = [];
    let buf = "";
    for (let i = 0; i < rep.length; i++) {
      const ch = rep[i]!;
      if (ch !== "\\") {
        buf += ch;
        continue;
      }
      if (i + 1 >= rep.length) {
        buf += "\\";
        break;
      }
      const next = rep[++i]!;
      if (next >= "0" && next <= "9") {
        const idx = next.charCodeAt(0) - 48;
        if (idx > groups) {
          fail("E-TYPE", `Invalid substitution '\\${idx}' in str.replaceRegex(): pattern has only ${groups} capturing group(s).`);
        }
        if (buf) {
          parts.push(buf);
          buf = "";
        }
        parts.push(idx);
      } else {
        buf += next;
      }
    }
    if (buf) parts.push(buf);
    return text.replace(re, (...args) => {
      let out = "";
      for (const part of parts) out += typeof part === "number" ? String(args[part] ?? "") : part;
      return out;
    });
  };

  const sliceSeq = <T>(items: readonly T[], start: number, len?: number): T[] => {
    if (start === 0) return [];
    const from = start > 0 ? start - 1 : items.length + start;
    if (from < 0 || from >= items.length) return [];
    if (len === undefined) return items.slice(from);
    if (len <= 0) return [];
    return items.slice(from, from + len);
  };

  const daysInMonth = (y: number, m: number): number => {
    if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
    return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  };

  const addMonthsYMD = (y: number, m: number, d: number, delta: number): { readonly y: number; readonly m: number; readonly d: number } => {
    const total = (y - 1970) * 12 + (m - 1) + delta;
    const ny = 1970 + Math.floor(total / 12);
    const nm = ((total % 12) + 12) % 12 + 1;
    return { y: ny, m: nm, d: Math.min(d, daysInMonth(ny, nm)) };
  };

  const isoWeekExact = (
    y: number,
    m: number,
    d: number,
    ymdFromDays: (days: number) => { readonly y: number; readonly m: number; readonly d: number },
  ): { readonly isoYear: number; readonly isoWeek: number; readonly isoDow: number } => {
    const days = daysYMD(y, m, d);
    const isoDow = (((days + 3) % 7) + 7) % 7 + 1;
    const thuDays = days + (4 - isoDow);
    const isoYear = ymdFromDays(thuDays).y;
    const jan1 = daysYMD(isoYear, 1, 1);
    return { isoYear, isoWeek: Math.floor((thuDays - jan1) / 7) + 1, isoDow };
  };

  const formatDateTimeLocal = (
    pattern: string,
    w: { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number },
    subNs: bigint,
    tz: string,
    ymdFromDays: (days: number) => { readonly y: number; readonly m: number; readonly d: number },
  ): string => {
    const { isoYear, isoWeek, isoDow } = isoWeekExact(w.y, w.m, w.d, ymdFromDays);
    const days = daysYMD(w.y, w.m, w.d);
    const dow0 = (((days + 4) % 7) + 7) % 7;
    const doy = days - daysYMD(w.y, 1, 1) + 1;
    const h12 = w.h % 12 === 0 ? 12 : w.h % 12;
    const p2 = (n: number): string => String(n).padStart(2, "0");
    let out = "";
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i]!;
      if (ch !== "%" || i + 1 >= pattern.length) { out += ch; continue; }
      const spec = pattern[++i]!;
      switch (spec) {
        case "%": out += "%"; break;
        case "Y": out += w.y < 0 ? `-${String(-w.y).padStart(4, "0")}` : String(w.y).padStart(4, "0"); break;
        case "y": out += p2(Math.abs(w.y) % 100); break;
        case "m": out += p2(w.m); break;
        case "M": out += MONTH_NAMES[w.m - 1]!; break;
        case "b": case "h": out += MONTH_SHORT[w.m - 1]!; break;
        case "d": out += p2(w.d); break;
        case "e": out += String(w.d); break;
        case "H": out += p2(w.h); break;
        case "k": out += String(w.h).padStart(2, " "); break;
        case "I": out += p2(h12); break;
        case "l": out += String(h12).padStart(2, " "); break;
        case "p": out += w.h < 12 ? "AM" : "PM"; break;
        case "i": out += p2(w.mi); break;
        case "S": case "s": out += p2(w.s); break;
        case "f": out += String(subNs / 1000n).padStart(6, "0"); break;
        case "Q": out += String(Math.floor((w.m - 1) / 3) + 1); break;
        case "u": out += String(isoDow); break;
        case "w": out += String(dow0); break;
        case "V": out += p2(isoWeek); break;
        case "G": out += String(isoYear).padStart(4, "0"); break;
        case "a": out += DAY_SHORT[dow0]!; break;
        case "W": out += DAY_NAMES[dow0]!; break;
        case "j": out += String(doy).padStart(3, "0"); break;
        case "F": out += `${w.y < 0 ? `-${String(-w.y).padStart(4, "0")}` : String(w.y).padStart(4, "0")}-${p2(w.m)}-${p2(w.d)}`; break;
        case "T": out += `${p2(w.h)}:${p2(w.mi)}:${p2(w.s)}`; break;
        case "R": out += `${p2(w.h)}:${p2(w.mi)}`; break;
        case "Z": out += tz === "UTC" ? "UTC" : tz; break;
        default: out += `%${spec}`; break;
      }
    }
    return out;
  };

  const inTimeRangeLocal = (val: bigint, target: ChDtype): boolean => {
    if (target.kind === "date") return target.wide ? val >= DATE32_MIN && val <= DATE32_MAX : val >= 0n && val <= 65535n;
    if (target.kind === "datetime") return val >= 0n && val <= 4_294_967_295n;
    if (target.kind === "datetime64") {
      const per = 10n ** BigInt(target.precision);
      const lo = DATE32_MIN * 86_400n * per;
      const hi = target.precision === 9 ? DT64_9_MAX : (DATE32_MAX + 1n) * 86_400n * per - 1n;
      return val >= lo && val <= hi;
    }
    return false;
  };

  const parseDateTimeLocal = (
    text: string,
    target: ChDtype,
    tz: string,
    format: string | undefined,
    ctx: LocalBuiltinCtx,
  ): bigint | null => {
    let y = 1970, m = 1, d = 1, h = 0, mi = 0, s = 0, frac = "";
    let explicitOffset: bigint | null = null;
    if (format !== undefined) {
      let pos = 0;
      const readInt = (minD: number, maxD: number): number | null => {
        const match = new RegExp(`^\\d{${minD},${maxD}}`).exec(text.slice(pos));
        if (!match) return null;
        pos += match[0].length;
        return Number(match[0]);
      };
      for (let i = 0; i < format.length; i++) {
        const ch = format[i]!;
        if (ch !== "%" || i + 1 >= format.length) {
          if (text[pos] !== ch) return null;
          pos++;
          continue;
        }
        const spec = format[++i]!;
        if (spec === "%") { if (text[pos] !== "%") return null; pos++; continue; }
        if (spec === "Y") { const v = readInt(4, 4); if (v === null) return null; y = v; }
        else if (spec === "y") { const v = readInt(2, 2); if (v === null) return null; y = v >= 70 ? 1900 + v : 2000 + v; }
        else if (spec === "m") { const v = readInt(1, 2); if (v === null) return null; m = v; }
        else if (spec === "d" || spec === "e") { const v = readInt(1, 2); if (v === null) return null; d = v; }
        else if (spec === "H") { const v = readInt(1, 2); if (v === null) return null; h = v; }
        else if (spec === "i") { const v = readInt(1, 2); if (v === null) return null; mi = v; }
        else if (spec === "S" || spec === "s") { const v = readInt(1, 2); if (v === null) return null; s = v; }
        else if (spec === "f") {
          const fm = /^\d{1,9}/.exec(text.slice(pos));
          if (!fm) return null;
          frac = fm[0];
          pos += fm[0].length;
        } else {
          return ctx.unsupported(`dt.parse() format specifier %${spec} is not supported in toLocal().`);
        }
      }
      if (pos !== text.length) return null;
    } else {
      const dm = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(text.trim());
      if (!dm) return null;
      y = Number(dm[1]); m = Number(dm[2]); d = Number(dm[3]);
      h = dm[4] !== undefined ? Number(dm[4]) : 0;
      mi = dm[5] !== undefined ? Number(dm[5]) : 0;
      s = dm[6] !== undefined ? Number(dm[6]) : 0;
      frac = dm[7] ?? "";
      if (dm[8]) {
        if (dm[8] === "Z") explicitOffset = 0n;
        else {
          const sign = dm[8].startsWith("-") ? -1n : 1n;
          const clean = dm[8].slice(1).replace(":", "");
          const oh = BigInt(clean.slice(0, 2));
          const om = BigInt(clean.slice(2, 4) || "0");
          if (oh > 23n || om > 59n) return null;
          explicitOffset = sign * (oh * 3600n + om * 60n);
        }
      }
    }
    if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m) || h > 23 || mi > 59 || s > 59) return null;
    const wallSec = daysFromCivil(BigInt(y), BigInt(m), BigInt(d)) * 86_400n + BigInt(h * 3600 + mi * 60 + s);
    const utcSecs = explicitOffset !== null
      ? wallSec - explicitOffset
      : ctx.wallToUtc({ y, m, d, h, mi, s }, tz, "shift");
    if (target.kind === "date") {
      const wp = ctx.localWallParts(utcSecs, tz);
      const days = daysFromCivil(BigInt(wp.y), BigInt(wp.m), BigInt(wp.d));
      return inTimeRangeLocal(days, target) ? days : null;
    }
    const scale = target.kind === "datetime64" ? target.precision : 0;
    const per = 10n ** BigInt(scale);
    const sub = scale === 0 ? 0n : BigInt(frac.padEnd(scale, "0").slice(0, scale));
    const ticks = utcSecs * per + sub;
    return inTimeRangeLocal(ticks, target) ? ticks : null;
  };

  const localDtPart = (
    name: "dt.year" | "dt.month" | "dt.day" | "dt.hour" | "dt.minute" | "dt.second" | "dt.dayOfWeek" | "dt.week" | "dt.quarter",
  ): LocalBuiltinHandler =>
    localSupported((recv, node, ctx) => {
      const outBase = name === "dt.year" ? L_UINT16 : L_UINT8;
      if (recv.base.kind === "date") {
        if (node.options.tz !== undefined && (name === "dt.dayOfWeek" || name === "dt.week" || name === "dt.quarter")) {
          fail("E-TYPE", `${name}() on Date cannot take tz.`);
        }
        const { y, m, d } = ctx.ymdFromDays(Number(recv.v as bigint));
        if (name === "dt.year") return { v: BigInt(y), base: outBase };
        if (name === "dt.month") return { v: BigInt(m), base: outBase };
        if (name === "dt.day") return { v: BigInt(d), base: outBase };
        if (name === "dt.quarter") return { v: BigInt(Math.floor((m - 1) / 3) + 1), base: outBase };
        if (name === "dt.dayOfWeek" || name === "dt.week") {
          const info = isoWeekExact(y, m, d, ctx.ymdFromDays);
          return { v: BigInt(name === "dt.dayOfWeek" ? info.isoDow : info.isoWeek), base: outBase };
        }
        return ctx.unsupported(`${name}() on Date is not supported.`);
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
        const secs = ctx.floorDivBig(recv.v as bigint, per);
        const tz = node.options.tz ?? recv.base.timezone ?? "UTC";
        const w = ctx.localWallParts(secs, tz);
        let part: number;
        if (name === "dt.year") part = w.y;
        else if (name === "dt.month") part = w.m;
        else if (name === "dt.day") part = w.d;
        else if (name === "dt.hour") part = w.h;
        else if (name === "dt.minute") part = w.mi;
        else if (name === "dt.second") part = w.s;
        else if (name === "dt.quarter") part = Math.floor((w.m - 1) / 3) + 1;
        else {
          const info = isoWeekExact(w.y, w.m, w.d, ctx.ymdFromDays);
          part = name === "dt.dayOfWeek" ? info.isoDow : info.isoWeek;
        }
        return { v: BigInt(part), base: outBase };
      }
      return ctx.unsupported(`${name}() on ${recv.base.kind} is not supported in toLocal().`);
    });

  const localMoveTime = (dir: 1n | -1n): LocalBuiltinHandler =>
    localSupported((recv, node, ctx) => {
      const len = node.options.length!;
      if (recv.base.kind === "date") {
        let out: bigint;
        if (len.kind === "fixed") {
          const ns = BigInt(len.ns);
          if (ns % L_DAY_NS !== 0n) fail("E-TYPE", `${dir > 0n ? "plus" : "minus"}() on Date requires a whole-day duration.`);
          out = (recv.v as bigint) + dir * (ns / L_DAY_NS);
        } else {
          const { y, m, d } = ctx.ymdFromDays(Number(recv.v as bigint));
          const moved = addMonthsYMD(y, m, d, Number(dir) * len.months);
          out = daysFromCivil(BigInt(moved.y), BigInt(moved.m), BigInt(moved.d));
        }
        return { v: out, base: recv.base };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const colTz = recv.base.timezone;
        const inPrec = ctx.instantPrecision(recv.base);
        if (len.kind === "calendar") {
          if (colTz === undefined) return fail("E-TYPE", `${dir > 0n ? "plus" : "minus"}() calendar duration requires a time zone.`);
          const per = 10n ** BigInt(inPrec);
          const ticks = recv.v as bigint;
          const secs = ctx.floorDivBig(ticks, per);
          const sub = ticks - secs * per;
          const w = ctx.localWallParts(secs, colTz);
          const moved = addMonthsYMD(w.y, w.m, w.d, Number(dir) * len.months);
          const out = ctx.wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, colTz, "shift") * per + sub;
          return { v: out, base: recv.base };
        }
        const digits = stepPrecision(len);
        const outPrec = Math.max(inPrec, digits) as DateTimePrecision;
        const outBase: ChDtype = outPrec > inPrec
          ? { kind: "datetime64", precision: outPrec, ...(colTz ? { timezone: colTz } : {}) }
          : recv.base;
        const up = 10n ** BigInt(outPrec - inPrec);
        const deltaTicks = dir * (BigInt(len.ns) / 10n ** BigInt(9 - outPrec));
        return { v: (recv.v as bigint) * up + deltaTicks, base: outBase };
      }
      return ctx.unsupported(`${dir > 0n ? "plus" : "minus"}() on ${recv.base.kind} is not supported in toLocal().`);
    });

  const sameScalarBase = (a: ChDtype, b: ChDtype): boolean =>
    a.kind === b.kind &&
    (a.kind !== "int" || (a.bits === (b as typeof a).bits && a.signed === (b as typeof a).signed)) &&
    (a.kind !== "float" || a.bits === (b as typeof a).bits) &&
    (a.kind !== "decimal" || (a.precision === (b as typeof a).precision && a.scale === (b as typeof a).scale)) &&
    (a.kind !== "string" || a.fixed === (b as typeof a).fixed) &&
    (a.kind !== "date" || a.wide === (b as typeof a).wide) &&
    (a.kind !== "datetime" || a.timezone === (b as typeof a).timezone) &&
    (a.kind !== "datetime64" || (a.precision === (b as typeof a).precision && a.timezone === (b as typeof a).timezone));

  const commonMultiBase = (recv: LocalVal, node: BuiltinNode, ctx: LocalBuiltinCtx): ChDtype => {
    const rts = [ctx.recvRt(), ...node.args.slice(1).map((_, i) => ctx.argRt(i + 1))].filter(
      (r) => r.kind !== "any" && r.text !== "" && r.text !== "Nothing",
    );
    const common = commonBuiltInType(rts, ANY);
    return common.kind === "any" || common.text === "" ? recv.base : ctx.unwrapDtype(ctx.rtToDtype(common));
  };

  return Object.freeze({
    "str.len": localSupported((recv) => ({ v: BigInt([...String(recv.v)].length), base: L_UINT64 })),
    "str.lower": localSupported((recv) => ({ v: String(recv.v).toLowerCase(), base: L_STRING })),
    "str.upper": localSupported((recv) => ({ v: String(recv.v).toUpperCase(), base: L_STRING })),
    "str.slice": localSupported((recv, node, ctx) => {
      const startVal = ctx.arg(1);
      if (startVal.v === null) return { v: null, base: L_STRING };
      const chars = [...String(recv.v)];
      const rawStart = Number(startVal.v as bigint);
      const start = rawStart > 0 ? rawStart - 1 : rawStart < 0 ? Math.max(0, chars.length + rawStart) : 0;
      if (node.args.length >= 3) {
        const lenVal = ctx.arg(2);
        if (lenVal.v === null) return { v: null, base: L_STRING };
        const len = Math.max(0, Number(lenVal.v as bigint));
        return { v: chars.slice(start, start + len).join(""), base: L_STRING };
      }
      return { v: chars.slice(start).join(""), base: L_STRING };
    }),
    "str.contains": localStrPred((a, b) => a.includes(b)),
    "str.icontains": localStrPred((a, b) => a.toLowerCase().includes(b.toLowerCase())),
    "str.startsWith": localStrPred((a, b) => a.startsWith(b)),
    "str.endsWith": localStrPred((a, b) => a.endsWith(b)),
    "str.like": localStrPred((a, b) => likeRegex(b).test(a)),
    "str.ilike": localStrPred((a, b) => likeRegex(b, true).test(a)),
    "str.concat": localSupported((recv, node, ctx) => {
      let out = String(recv.v);
      for (let j = 1; j < node.args.length; j++) {
        const part = ctx.arg(j);
        if (part.v === null) return { v: null, base: L_STRING };
        out += String(part.v);
      }
      return { v: out, base: L_STRING };
    }),
    "str.concatWs": localSupported((recv, node, ctx) => {
      const sep = String(recv.v);
      const parts: string[] = [];
      for (let j = 1; j < node.args.length; j++) {
        const part = ctx.arg(j);
        if (part.v === null) continue;
        parts.push(String(part.v));
      }
      return { v: parts.join(sep), base: L_STRING };
    }),
    "str.replace": localSupported((recv, _node, ctx) => {
      const find = ctx.arg(1);
      const rep = ctx.arg(2);
      if (find.v === null || rep.v === null) return { v: null, base: L_STRING };
      const needle = String(find.v);
      const text = String(recv.v);
      return { v: needle === "" ? text : text.replaceAll(needle, () => String(rep.v)), base: L_STRING };
    }),
    "str.replaceOne": localSupported((recv, _node, ctx) => {
      const find = ctx.arg(1);
      const rep = ctx.arg(2);
      if (find.v === null || rep.v === null) return { v: null, base: L_STRING };
      const needle = String(find.v);
      const text = String(recv.v);
      return { v: needle === "" ? text : text.replace(needle, () => String(rep.v)), base: L_STRING };
    }),
    "str.trim": localSupported((recv) => ({ v: String(recv.v).replace(/^ +| +$/g, ""), base: L_STRING })),
    "str.trimLeft": localSupported((recv) => ({ v: String(recv.v).replace(/^ +/g, ""), base: L_STRING })),
    "str.trimRight": localSupported((recv) => ({ v: String(recv.v).replace(/ +$/g, ""), base: L_STRING })),
    "str.split": localSupported((recv, _node, ctx) => {
      const outBase: ChDtype = { kind: "array", item: L_STRING };
      if (recv.v === null) return { v: [], base: outBase };
      const sep = ctx.arg(1);
      if (sep.v === null) return { v: [], base: outBase };
      const delim = String(sep.v);
      const s = String(recv.v);
      if (delim === "") {
        return {
          v: Array.from(encUtf8().encode(s), (b) => (b < 128 ? String.fromCharCode(b) : "\ufffd")),
          base: outBase,
        };
      }
      return { v: s.split(delim), base: outBase };
    }),
    "str.match": localSupported((recv, _node, ctx) => {
      const pat = ctx.arg(1);
      if (pat.v === null) return { v: null, base: L_BOOL };
      return { v: compileRe(String(pat.v), "str.match").test(String(recv.v)), base: L_BOOL };
    }),
    "str.extract": localSupported((recv, _node, ctx) => {
      const pat = ctx.arg(1);
      if (pat.v === null) return { v: null, base: L_STRING };
      const m = compileRe(String(pat.v), "str.extract").exec(String(recv.v));
      return { v: !m ? "" : m.length > 1 ? (m[1] ?? "") : m[0]!, base: L_STRING };
    }),
    "str.extractAll": localSupported((recv, _node, ctx) => {
      const outBase: ChDtype = { kind: "array", item: L_STRING };
      if (recv.v === null) return { v: [], base: outBase };
      const pat = ctx.arg(1);
      if (pat.v === null) return { v: [], base: outBase };
      const pattern = String(pat.v);
      if (pattern === "") return { v: [], base: outBase };
      const re = compileRe(pattern, "str.extractAll", "gsu");
      const out: string[] = [];
      for (const m of String(recv.v).matchAll(re)) {
        out.push(m.length > 1 ? (m[1] ?? "") : (m[0] ?? ""));
      }
      return { v: out, base: outBase };
    }),
    "str.replaceRegex": localSupported((recv, _node, ctx) => {
      const pat = ctx.arg(1);
      const rep = ctx.arg(2);
      if (pat.v === null || rep.v === null) return { v: null, base: L_STRING };
      const pattern = String(pat.v);
      const text = String(recv.v);
      if (pattern === "") return { v: text, base: L_STRING };
      const re = compileRe(pattern, "str.replaceRegex", "gsu");
      const groups = new RegExp(`(?:${pattern})|`, "su").exec("")!.length - 1;
      return { v: applyRegexReplace(text, re, groups, String(rep.v)), base: L_STRING };
    }),
    "str.padLeft": localSupported((recv, node, ctx) => {
      const lenVal = ctx.arg(1);
      if (lenVal.v === null) return { v: null, base: L_STRING };
      const padVal = node.args.length >= 3 ? ctx.arg(2) : null;
      if (padVal && padVal.v === null) return { v: null, base: L_STRING };
      const len = Math.max(0, Number(lenVal.v as bigint));
      const text = String(recv.v);
      const chars = [...text];
      if (chars.length >= len) return { v: chars.slice(0, len).join(""), base: L_STRING };
      const padChars = [...(padVal ? String(padVal.v) : " ")];
      if (padChars.length === 0) return { v: text, base: L_STRING };
      const need = len - chars.length;
      let fill = "";
      for (let k = 0; k < need; k++) fill += padChars[k % padChars.length]!;
      return { v: `${fill}${text}`, base: L_STRING };
    }),
    "str.padRight": localSupported((recv, node, ctx) => {
      const lenVal = ctx.arg(1);
      if (lenVal.v === null) return { v: null, base: L_STRING };
      const padVal = node.args.length >= 3 ? ctx.arg(2) : null;
      if (padVal && padVal.v === null) return { v: null, base: L_STRING };
      const len = Math.max(0, Number(lenVal.v as bigint));
      const text = String(recv.v);
      const chars = [...text];
      if (chars.length >= len) return { v: chars.slice(0, len).join(""), base: L_STRING };
      const padChars = [...(padVal ? String(padVal.v) : " ")];
      if (padChars.length === 0) return { v: text, base: L_STRING };
      const need = len - chars.length;
      let fill = "";
      for (let k = 0; k < need; k++) fill += padChars[k % padChars.length]!;
      return { v: `${text}${fill}`, base: L_STRING };
    }),
    "str.position": localSupported((recv, _node, ctx) => {
      const needle = ctx.arg(1);
      if (needle.v === null) return { v: null, base: L_UINT64 };
      const text = String(recv.v);
      const sub = String(needle.v);
      if (sub === "") return { v: 1n, base: L_UINT64 };
      const idx = text.indexOf(sub);
      return { v: idx === -1 ? 0n : BigInt([...text.slice(0, idx)].length + 1), base: L_UINT64 };
    }),
    "bytes.len": localSupported((recv) => ({ v: BigInt(encUtf8().encode(String(recv.v)).length), base: L_UINT64 })),
    "bytes.slice": localSupported((recv, node, ctx) => {
      const startVal = ctx.arg(1);
      if (startVal.v === null) return { v: null, base: L_STRING };
      const lenVal = node.args.length >= 3 ? ctx.arg(2) : null;
      if (lenVal && lenVal.v === null) return { v: null, base: L_STRING };
      const bytes = Array.from(encUtf8().encode(String(recv.v)));
      const sliced = sliceSeq(bytes, Number(startVal.v as bigint), lenVal ? Number(lenVal.v as bigint) : undefined);
      return { v: decUtf8().decode(new Uint8Array(sliced)), base: L_STRING };
    }),
    "dt.floor": localSupported((recv, node, ctx) => {
      if (recv.base.kind !== "date" && recv.base.kind !== "datetime" && recv.base.kind !== "datetime64") {
        return ctx.unsupported(`dt.floor() on ${recv.base.kind} is not supported in toLocal().`);
      }
      const step = node.options.every!;
      const outRt = bucketRt(ctx.recvRt(), step, node.options.tz, true);
      const outBase = ctx.unwrapDtype(ctx.rtToDtype(outRt));
      const tz = recv.base.kind === "date"
        ? (node.options.tz ?? "UTC")
        : (node.options.tz ?? recv.base.timezone ?? (step.kind === "calendar" || BigInt(step.ns) >= L_DAY_NS
            ? fail("E-TYPE", `dt.floor(${step.kind}) requires a time zone on ${recv.base.kind}.`)
            : "UTC"));
      const inPer = recv.base.kind === "date" ? 1n : 10n ** BigInt(ctx.instantPrecision(recv.base));
      const outScale = outBase.kind === "datetime64" ? outBase.precision : 0;
      const outPer = 10n ** BigInt(outScale);
      const outTickNs = 10n ** BigInt(9 - outScale);
      const v = recv.v as bigint;
      if (step.kind === "calendar") {
        const M = BigInt(step.months);
        const { y, m } = recv.base.kind === "date" ? ctx.ymdFromDays(Number(v)) : ctx.localWallParts(ctx.floorDivBig(v, inPer), tz);
        const k = ctx.floorDivBig(BigInt((y - 1970) * 12 + (m - 1)), M);
        const q = Number(k * M);
        const ny = 1970 + Math.floor(q / 12);
        const nm = ((q % 12) + 12) % 12 + 1;
        return { v: ctx.wallToUtc({ y: ny, m: nm, d: 1, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer, base: outBase };
      }
      const ns = BigInt(step.ns);
      if (ns % L_DAY_NS === 0n) {
        const D = ns / L_DAY_NS;
        const dayIdx = recv.base.kind === "date"
          ? v
          : (() => {
              const w = ctx.localWallParts(ctx.floorDivBig(v, inPer), tz);
              return daysFromCivil(BigInt(w.y), BigInt(w.m), BigInt(w.d));
            })();
        const k = ctx.floorDivBig(dayIdx, D);
        const { y, m, d } = ctx.ymdFromDays(Number(k * D));
        return { v: ctx.wallToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer, base: outBase };
      }
      if (recv.base.kind !== "date" && ns % outTickNs !== 0n && outTickNs % ns !== 0n) {
        fail("E-CAPABILITY", `dt.floor() step ${step.ns}ns does not divide ${recv.base.kind}.`);
      }
      const toOutTicks = (val: bigint): bigint => {
        if (recv.base.kind === "date") {
          const { y, m, d } = ctx.ymdFromDays(Number(val));
          return ctx.wallToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
        }
        return val * 10n ** BigInt(outScale - ctx.instantPrecision(recv.base));
      };
      if (outTickNs % ns === 0n) return { v: toOutTicks(v), base: outBase };
      const stepTicks = ns / outTickNs;
      const originTicks = ctx.wallToUtc({ y: 1970, m: 1, d: 1, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
      const k = ctx.floorDivBig(toOutTicks(v) - originTicks, stepTicks);
      return { v: originTicks + k * stepTicks, base: outBase };
    }),
    "dt.floorDate": localSupported((recv, node, ctx) => {
      if (recv.base.kind !== "date") return ctx.unsupported(`dt.floorDate() on ${recv.base.kind} is not supported in toLocal().`);
      const step = node.options.every!;
      const v = recv.v as bigint;
      if (step.kind === "fixed") {
        const stepDays = BigInt(step.ns) / L_DAY_NS;
        return { v: ctx.floorDivBig(v, stepDays) * stepDays, base: recv.base };
      }
      const { y, m } = ctx.ymdFromDays(Number(v));
      const months = (y - 1970) * 12 + (m - 1);
      const snapped = months - (((months % step.months) + step.months) % step.months);
      const target = addMonthsYMD(1970, 1, 1, snapped);
      return { v: daysFromCivil(BigInt(target.y), BigInt(target.m), 1n), base: recv.base };
    }),
    "dt.diff": localSupported((recv, node, ctx) => {
      const other = ctx.arg(1);
      const unit = node.options.unit ?? "s";
      if (isCalendarDiffUnit(unit)) {
        if (recv.base.kind === "date" && other.base.kind === "date") {
          if (node.options.tz !== undefined) fail("E-TYPE", "dt.diff() on Date cannot take tz.");
          if (other.v === null) return { v: null, base: L_FLOAT64 };
          const a = ctx.ymdFromDays(Number(recv.v as bigint));
          const b = ctx.ymdFromDays(Number(other.v as bigint));
          const diff =
            unit === "mo"
              ? (a.y * 12 + a.m) - (b.y * 12 + b.m)
              : unit === "q"
                ? (a.y * 4 + Math.floor((a.m - 1) / 3)) - (b.y * 4 + Math.floor((b.m - 1) / 3))
                : a.y - b.y;
          return { v: diff, base: L_FLOAT64 };
        }
        if (
          (recv.base.kind === "datetime" || recv.base.kind === "datetime64") &&
          (other.base.kind === "datetime" || other.base.kind === "datetime64")
        ) {
          const zA = recv.base.timezone;
          const zB = other.base.timezone;
          const tz = node.options.tz ?? (zA !== undefined && zA === zB ? zA : undefined);
          if (tz === undefined) {
            return fail(
              "E-TYPE",
              zA !== undefined && zB !== undefined && zA !== zB
                ? `dt.diff() with unit ${JSON.stringify(unit)} across differing time zones (${zA} vs ${zB}) requires { tz } (S15).`
                : `dt.diff() with unit ${JSON.stringify(unit)} requires an explicit time zone (S15).`,
            );
          }
          if (other.v === null) return { v: null, base: L_FLOAT64 };
          const perA = 10n ** BigInt(ctx.instantPrecision(recv.base));
          const perB = 10n ** BigInt(ctx.instantPrecision(other.base));
          const a = ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, perA), tz);
          const b = ctx.localWallParts(ctx.floorDivBig(other.v as bigint, perB), tz);
          const diff =
            unit === "mo"
              ? (a.y * 12 + a.m) - (b.y * 12 + b.m)
              : unit === "q"
                ? (a.y * 4 + Math.floor((a.m - 1) / 3)) - (b.y * 4 + Math.floor((b.m - 1) / 3))
                : a.y - b.y;
          return { v: diff, base: L_FLOAT64 };
        }
        return ctx.unsupported(`dt.diff() between ${recv.base.kind} and ${other.base.kind} is not supported in toLocal().`);
      }
      if (node.options.tz !== undefined) fail("E-TYPE", `dt.diff() only accepts { tz } with calendar units ('mo', 'q', 'y'), not ${JSON.stringify(unit)}.`);
      if (other.v === null) return { v: null, base: L_FLOAT64 };
      if (recv.base.kind === "date" && other.base.kind === "date") {
        const div = unit === "w" ? 7 : 1;
        return { v: Number((recv.v as bigint) - (other.v as bigint)) / div, base: L_FLOAT64 };
      }
      if (
        (recv.base.kind === "datetime" || recv.base.kind === "datetime64") &&
        (other.base.kind === "datetime" || other.base.kind === "datetime64")
      ) {
        const mulA = 10n ** BigInt(9 - ctx.instantPrecision(recv.base));
        const mulB = 10n ** BigInt(9 - ctx.instantPrecision(other.base));
        const deltaNs = (recv.v as bigint) * mulA - (other.v as bigint) * mulB;
        return { v: Number(deltaNs) / (TIME_DIFF_UNIT_NS[unit] ?? 1e9), base: L_FLOAT64 };
      }
      return ctx.unsupported(`dt.diff() between ${recv.base.kind} and ${other.base.kind} is not supported in toLocal().`);
    }),
    "dt.year": localDtPart("dt.year"),
    "dt.month": localDtPart("dt.month"),
    "dt.day": localDtPart("dt.day"),
    "dt.hour": localDtPart("dt.hour"),
    "dt.minute": localDtPart("dt.minute"),
    "dt.second": localDtPart("dt.second"),
    "dt.dayOfWeek": localDtPart("dt.dayOfWeek"),
    "dt.week": localDtPart("dt.week"),
    "dt.quarter": localDtPart("dt.quarter"),
    "dt.format": localSupported((recv, node, ctx) => {
      const pat = ctx.arg(1);
      if (pat.v === null) return { v: null, base: L_STRING };
      const pattern = String(pat.v);
      if (recv.base.kind === "date") {
        if (node.options.tz !== undefined) fail("E-TYPE", "dt.format() on Date cannot take tz.");
        const { y, m, d } = ctx.ymdFromDays(Number(recv.v as bigint));
        return { v: formatDateTimeLocal(pattern, { y, m, d, h: 0, mi: 0, s: 0 }, 0n, "UTC", ctx.ymdFromDays), base: L_STRING };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const tz = node.options.tz ?? recv.base.timezone ?? "UTC";
        const prec = ctx.instantPrecision(recv.base);
        const per = 10n ** BigInt(prec);
        const nsMul = 10n ** BigInt(9 - prec);
        const ticks = recv.v as bigint;
        const secs = ctx.floorDivBig(ticks, per);
        const subNs = (ticks - secs * per) * nsMul;
        return { v: formatDateTimeLocal(pattern, ctx.localWallParts(secs, tz), subNs, tz, ctx.ymdFromDays), base: L_STRING };
      }
      return ctx.unsupported(`dt.format() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    "dt.parse": localSupported((recv, node, ctx) => {
      const resolved = resolveDtParseTarget(node.options.type, node.options.tz);
      const targetBase = ctx.unwrapDtype(ctx.rtToDtype(resolved.rt));
      return { v: parseDateTimeLocal(String(recv.v), targetBase, resolved.tz, node.options.format, ctx), base: targetBase };
    }),
    "dt.toUnixTimestamp": localSupported((recv, node, ctx) => {
      const unit = (node.options.unit ?? "s") as "s" | "ms" | "us" | "ns";
      const targetScale = unit === "s" ? 0 : unit === "ms" ? 3 : unit === "us" ? 6 : 9;
      if (recv.base.kind === "date") {
        const secs = (recv.v as bigint) * 86_400n;
        return { v: secs * 10n ** BigInt(targetScale), base: L_INT64 };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const prec = ctx.instantPrecision(recv.base);
        const v = recv.v as bigint;
        const out = targetScale >= prec ? v * 10n ** BigInt(targetScale - prec) : v / 10n ** BigInt(prec - targetScale);
        return { v: out, base: L_INT64 };
      }
      return ctx.unsupported(`dt.toUnixTimestamp() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    "arr.len": localSupported((recv) => ({ v: BigInt((recv.v as readonly unknown[]).length), base: L_UINT64 })),
    "arr.at": localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const miss = itemBase.kind === "array" || itemBase.kind === "map" ? ctx.defaultValueForDtype(itemBase) : null;
      const idxVal = ctx.arg(1);
      if (idxVal.v === null) return { v: miss, base: itemBase };
      const rawIdx = typeof idxVal.v === "bigint" ? Number(idxVal.v) : Math.trunc(Number(idxVal.v));
      const pos = rawIdx > 0 ? rawIdx - 1 : rawIdx < 0 ? arr.length + rawIdx : -1;
      if (pos < 0 || pos >= arr.length) return { v: miss, base: itemBase };
      return { v: ctx.toInternal(arr[pos], itemBase), base: itemBase };
    }),
    "arr.contains": localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const needle = ctx.arg(1);
      if (typeof needle.v === "number" && Number.isNaN(needle.v)) return { v: false, base: L_BOOL };
      for (const el of arr) {
        const v = ctx.toInternal(el, itemBase);
        if (needle.v === null) {
          if (v === null) return { v: true, base: L_BOOL };
        } else if (v !== null && !(typeof v === "number" && Number.isNaN(v))) {
          if (ctx.compareNonNull(v, itemBase, needle.v, needle.base, false) === 0) return { v: true, base: L_BOOL };
        }
      }
      return { v: false, base: L_BOOL };
    }),
    "arr.map": localSupported((recv, node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const recvRt = ctx.recvRt();
      const itemRt = recvRt.item ?? ANY;
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const lam = node.args[1];
      if (!lam || lam.kind !== "lambda") return ctx.unsupported("arr.map() requires a lambda in toLocal().");
      const paramName = lam.params[0]!;
      const inferredItemRt = ctx.inferBodyRt(lam.body, paramName, itemRt);
      const inferredItemDtype = ctx.rtToDtype(inferredItemRt);
      const out: unknown[] = new Array(arr.length);
      let outItemBase: ChDtype | undefined;
      for (let i = 0; i < arr.length; i++) {
        const res = ctx.evalBody(lam.body, paramName, { v: ctx.toInternal(arr[i], itemBase), base: itemBase });
        out[i] = ctx.fromInternal(res.v, res.base);
        if (outItemBase === undefined) outItemBase = res.base;
      }
      const finalItem = inferredItemDtype.kind === "nullable"
        ? { kind: "nullable" as const, inner: outItemBase ?? ctx.unwrapDtype(inferredItemDtype) }
        : (outItemBase ?? inferredItemDtype);
      return { v: out, base: { kind: "array", item: finalItem } };
    }),
    "arr.filter": localSupported((recv, node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const lam = node.args[1];
      if (!lam || lam.kind !== "lambda") return ctx.unsupported("arr.filter() requires a lambda in toLocal().");
      const paramName = lam.params[0]!;
      const out: unknown[] = [];
      for (let i = 0; i < arr.length; i++) {
        const val = ctx.toInternal(arr[i], itemBase);
        if (ctx.evalBody(lam.body, paramName, { v: val, base: itemBase }).v === true) out.push(ctx.fromInternal(val, itemBase));
      }
      return { v: out, base: recv.base };
    }),
    "arr.exists": localSupported((recv, node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const lam = node.args[1];
      if (!lam || lam.kind !== "lambda") return ctx.unsupported("arr.exists() requires a lambda in toLocal().");
      const paramName = lam.params[0]!;
      for (let i = 0; i < arr.length; i++) {
        if (ctx.evalBody(lam.body, paramName, { v: ctx.toInternal(arr[i], itemBase), base: itemBase }).v === true) return { v: true, base: L_BOOL };
      }
      return { v: false, base: L_BOOL };
    }),
    "arr.all": localSupported((recv, node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const lam = node.args[1];
      if (!lam || lam.kind !== "lambda") return ctx.unsupported("arr.all() requires a lambda in toLocal().");
      const paramName = lam.params[0]!;
      for (let i = 0; i < arr.length; i++) {
        if (ctx.evalBody(lam.body, paramName, { v: ctx.toInternal(arr[i], itemBase), base: itemBase }).v !== true) return { v: false, base: L_BOOL };
      }
      return { v: true, base: L_BOOL };
    }),
    "arr.distinct": localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const seen = new Set<string>();
      const out: unknown[] = [];
      for (const el of arr) {
        if (el === null || el === undefined) continue;
        const key = ctx.groupKeyIdentity(ctx.toInternal(el, itemBase), itemBase);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(el);
        }
      }
      return { v: out, base: { kind: "array", item: itemBase } };
    }),
    "arr.sort": localSupported((recv, node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const sortSpec: SortKey = { expr: node.args[0]!, dir: node.options.dir ?? "asc", nulls: "last" };
      const copy = arr.map((el) => ({ raw: el, val: ctx.toInternal(el, itemBase) }));
      copy.sort((a, b) => ctx.compareSortKey(a.val, b.val, itemBase, sortSpec));
      return { v: copy.map((c) => c.raw), base: recv.base };
    }),
    "arr.flatten": localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const flatBase = itemBase.kind === "array" ? itemBase : recv.base;
      const out: unknown[] = [];
      for (const el of arr) {
        if (Array.isArray(el)) for (const inner of el) out.push(inner);
        else out.push(el);
      }
      return { v: out, base: flatBase };
    }),
    "arr.sum": localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      if (itemBase.kind === "bool") {
        let total = 0n;
        for (const el of arr) if (el === true) total++;
        return { v: total, base: L_UINT64 };
      }
      if (itemBase.kind === "int") {
        const bits = (itemBase.bits < 64 ? 64 : itemBase.bits) as 64 | 128 | 256;
        let total = 0n;
        for (const el of arr) {
          const v = ctx.toInternal(el, itemBase);
          if (v !== null) total += v as bigint;
        }
        return { v: ctx.wrapInt(total, bits, itemBase.signed), base: { kind: "int", bits, signed: itemBase.signed } };
      }
      if (itemBase.kind === "decimal") {
        const p = itemBase.precision > 38 ? 76 : 38;
        let total = 0n;
        for (const el of arr) {
          const v = ctx.toInternal(el, itemBase);
          if (v !== null) total += v as bigint;
        }
        return { v: total, base: { kind: "decimal", precision: p, scale: itemBase.scale } };
      }
      let total = 0;
      for (const el of arr) {
        const v = ctx.toInternal(el, itemBase);
        if (v !== null) total += ctx.toFloatValue(v, itemBase);
      }
      return { v: total, base: L_FLOAT64 };
    }),
    "arr.join": localSupported((recv, node, ctx) => {
      const sepVal = node.args.length > 1 ? ctx.arg(1) : null;
      if (sepVal && sepVal.v === null) return { v: null, base: L_STRING };
      const sep = sepVal ? String(sepVal.v) : "";
      const arr = recv.v as readonly unknown[];
      const parts: string[] = [];
      for (const el of arr) {
        if (el === null || el === undefined) continue;
        parts.push(typeof el === "boolean" ? (el ? "true" : "false") : String(el));
      }
      return { v: parts.join(sep), base: L_STRING };
    }),
    "arr.reverse": localSupported((recv) => ({ v: [...(recv.v as readonly unknown[])].reverse(), base: recv.base })),
    "arr.slice": localSupported((recv, node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const offVal = ctx.arg(1);
      const offset = offVal.v === null ? 1 : typeof offVal.v === "bigint" ? Number(offVal.v) : Math.trunc(Number(offVal.v));
      if (offset === 0) return { v: [], base: recv.base };
      const from = offset > 0 ? offset - 1 : arr.length + offset;
      if (from < 0 || from >= arr.length) return { v: [], base: recv.base };
      if (node.args.length < 3) return { v: arr.slice(from), base: recv.base };
      const lenVal = ctx.arg(2);
      if (lenVal.v === null) return { v: arr.slice(from), base: recv.base };
      const len = typeof lenVal.v === "bigint" ? Number(lenVal.v) : Math.trunc(Number(lenVal.v));
      if (len === 0) return { v: [], base: recv.base };
      if (len > 0) return { v: arr.slice(from, from + len), base: recv.base };
      const end = arr.length + len;
      return { v: end <= from ? [] : arr.slice(from, end), base: recv.base };
    }),
    "arr.indexOf": localSupported((recv, _node, ctx) => {
      const arr = recv.v as readonly unknown[];
      const itemBase = recv.base.kind === "array" ? ctx.unwrapDtype(recv.base.item) : L_FLOAT64;
      const needle = ctx.arg(1);
      if (typeof needle.v === "number" && Number.isNaN(needle.v)) return { v: 0n, base: L_UINT64 };
      for (let i = 0; i < arr.length; i++) {
        const el = ctx.toInternal(arr[i], itemBase);
        if (needle.v === null) {
          if (el === null) return { v: BigInt(i + 1), base: L_UINT64 };
        } else if (el !== null && !(typeof el === "number" && Number.isNaN(el))) {
          if (ctx.compareNonNull(el, itemBase, needle.v, needle.base, false) === 0) return { v: BigInt(i + 1), base: L_UINT64 };
        }
      }
      return { v: 0n, base: L_UINT64 };
    }),
    "arr.min": localArrExtreme(-1),
    "arr.max": localArrExtreme(1),
    "map.values": localSupported((recv) => {
      const valDtype = recv.base.kind === "map" ? recv.base.value : L_STRING;
      const listVals = recv.v instanceof Map ? [...recv.v.values()] : Array.isArray(recv.v) ? recv.v.map((p) => (Array.isArray(p) ? p[1] : p)) : [];
      return { v: listVals, base: { kind: "array", item: valDtype } };
    }),
    "map.contains": localSupported((recv, _node, ctx) => {
      const keyBase = recv.base.kind === "map" ? ctx.unwrapDtype(recv.base.key) : L_STRING;
      const needle = ctx.arg(1);
      if (needle.v === null) return { v: null, base: L_BOOL };
      if (typeof needle.v === "number" && Number.isNaN(needle.v)) return { v: false, base: L_BOOL };
      if (recv.v instanceof Map) {
        for (const mk of recv.v.keys()) {
          if (mk === null || mk === undefined) continue;
          const ik = ctx.toInternal(mk, keyBase);
          if (typeof ik === "number" && Number.isNaN(ik)) continue;
          if (ctx.compareNonNull(ik, keyBase, needle.v, needle.base, false) === 0) return { v: true, base: L_BOOL };
        }
      }
      return { v: false, base: L_BOOL };
    }),
    "map.len": localSupported((recv) => ({
      v: BigInt(recv.v instanceof Map ? recv.v.size : Array.isArray(recv.v) ? recv.v.length : 0),
      base: L_UINT64,
    })),
    jsonPath: localSupported((recv, node, ctx) => {
      const targetDtype = parseDtype(node.options.type ?? "String");
      const targetBase = ctx.unwrapDtype(targetDtype);
      const missing = (): { v: unknown; base: ChDtype } => ({
        v: targetBase.kind === "json" ? "{}" : ctx.isCompositeBase(targetBase) ? ctx.defaultValueForDtype(targetBase) : null,
        base: targetBase,
      });
      if (recv.v === null || recv.v === undefined) return missing();
      let cur: unknown = recv.v;
      if (typeof cur === "string") {
        try {
          cur = JSON.parse(cur);
        } catch {
          return missing();
        }
      }
      for (const seg of (node.options.path ?? "").split(".")) {
        if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, seg)) {
          cur = undefined;
          break;
        }
        cur = (cur as Record<string, unknown>)[seg];
      }
      if (cur === null || cur === undefined) return missing();
      const coerceComposite = (val: unknown, d: ChDtype): unknown => {
        if (d.kind === "nullable") return val === null || val === undefined ? null : coerceComposite(val, d.inner);
        if (d.kind === "lowCardinality" || d.kind === "simpleAggregateFunction") return coerceComposite(val, d.inner);
        if (val === null || val === undefined) return d.kind === "json" ? "{}" : ctx.defaultValueForDtype(d);
        switch (d.kind) {
          case "string": return typeof val === "string" ? val : JSON.stringify(val);
          case "bool":
            if (typeof val === "boolean") return val;
            if (val === 1 || val === "true") return true;
            if (val === 0 || val === "false") return false;
            return false;
          case "int": {
            let n: bigint | undefined;
            if (typeof val === "number" && Number.isInteger(val)) n = BigInt(val);
            else if (typeof val === "string" && /^-?\d+$/.test(val.trim())) n = BigInt(val.trim());
            if (n === undefined) return ctx.defaultValueForDtype(d);
            return d.bits <= 32 ? Number(n) : n;
          }
          case "float": {
            const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" && Number.isFinite(Number(val)) ? Number(val) : 0;
            return d.bits === 32 ? Math.fround(n) : n;
          }
          case "array":
            return Array.isArray(val) ? val.map((el) => coerceComposite(el, d.item)) : [];
          case "map":
            if (typeof val === "object" && !Array.isArray(val)) {
              const out = new Map<unknown, unknown>();
              for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
                out.set(coerceComposite(k, d.key), coerceComposite(v, d.value));
              }
              return out;
            }
            return new Map();
          case "tuple":
            if (Array.isArray(val)) {
              return Object.freeze(d.elements.map((el, i) => coerceComposite(i < val.length ? val[i] : undefined, el.dtype)));
            }
            if (typeof val === "object") {
              const rec = val as Record<string, unknown>;
              const hasNames = d.elements.some((el) => el.name !== undefined);
              if (hasNames) {
                return Object.freeze(d.elements.map((el) => coerceComposite(el.name !== undefined && Object.hasOwn(rec, el.name) ? rec[el.name] : undefined, el.dtype)));
              }
              const vals = Object.values(rec);
              return Object.freeze(d.elements.map((el, i) => coerceComposite(i < vals.length ? vals[i] : undefined, el.dtype)));
            }
            return ctx.defaultValueForDtype(d);
          case "json":
            return typeof val === "string" ? val : JSON.stringify(val);
          default:
            return val;
        }
      };
      if (targetBase.kind === "json") return { v: typeof cur === "string" ? cur : JSON.stringify(cur), base: targetBase };
      if (targetBase.kind === "string") return { v: typeof cur === "string" ? cur : JSON.stringify(cur), base: targetBase };
      if (targetBase.kind === "bool") {
        if (typeof cur === "boolean") return { v: cur, base: targetBase };
        if (cur === 1 || cur === "true") return { v: true, base: targetBase };
        if (cur === 0 || cur === "false") return { v: false, base: targetBase };
        return { v: null, base: targetBase };
      }
      if (targetBase.kind === "int") {
        if (typeof cur === "number" && Number.isInteger(cur)) return { v: BigInt(cur), base: targetBase };
        if (typeof cur === "string" && /^-?\d+$/.test(cur.trim())) return { v: BigInt(cur.trim()), base: targetBase };
        return { v: null, base: targetBase };
      }
      if (targetBase.kind === "float") {
        if (typeof cur === "number") return { v: targetBase.bits === 32 ? Math.fround(cur) : cur, base: targetBase };
        if (typeof cur === "string" && cur.trim() !== "" && Number.isFinite(Number(cur))) {
          const n = Number(cur);
          return { v: targetBase.bits === 32 ? Math.fround(n) : n, base: targetBase };
        }
        return { v: null, base: targetBase };
      }
      if (targetBase.kind === "array" || targetBase.kind === "map" || targetBase.kind === "tuple") {
        return { v: coerceComposite(cur, targetBase), base: targetBase };
      }
      return { v: ctx.toInternal(cur, targetBase), base: targetBase };
    }),
    jsonHas: localSupported((recv, node) => {
      let cur: unknown = recv.v;
      if (typeof cur === "string") {
        try {
          cur = JSON.parse(cur);
        } catch {
          return { v: false, base: L_BOOL };
        }
      }
      for (const seg of (node.options.path ?? "").split(".")) {
        if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, seg)) {
          return { v: false, base: L_BOOL };
        }
        cur = (cur as Record<string, unknown>)[seg];
      }
      return { v: true, base: L_BOOL };
    }),
    jsonKeys: localSupported((recv, node) => {
      const outBase: ChDtype = { kind: "array", item: L_STRING };
      if (recv.v === null) return { v: [], base: outBase };
      let cur: unknown = recv.v;
      if (typeof cur === "string") {
        try {
          cur = JSON.parse(cur);
        } catch {
          return { v: [], base: outBase };
        }
      }
      if (node.options.path) {
        for (const seg of node.options.path.split(".")) {
          if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, seg)) {
            return { v: [], base: outBase };
          }
          cur = (cur as Record<string, unknown>)[seg];
        }
      }
      if (cur === null || cur === undefined || typeof cur !== "object" || Array.isArray(cur)) {
        return { v: [], base: outBase };
      }
      return { v: Object.keys(cur as Record<string, unknown>), base: outBase };
    }),
    tupleAt: localSupported((recv, node, ctx) => {
      const idx = (node.options.index ?? 1) - 1;
      const elBase = recv.base.kind === "tuple" && recv.base.elements[idx] ? ctx.unwrapDtype(recv.base.elements[idx]!.dtype) : L_FLOAT64;
      if (!Array.isArray(recv.v) || idx < 0 || idx >= recv.v.length) {
        return { v: elBase.kind === "array" || elBase.kind === "map" ? ctx.defaultValueForDtype(elBase) : null, base: elBase };
      }
      return { v: ctx.toInternal(recv.v[idx], elBase), base: elBase };
    }),
    tupleField: localSupported((recv, node, ctx) => {
      const field = node.options.field ?? "";
      if (recv.base.kind === "tuple") {
        const idx = recv.base.elements.findIndex((el) => el.name === field);
        if (idx >= 0) {
          const elBase = ctx.unwrapDtype(recv.base.elements[idx]!.dtype);
          if (Array.isArray(recv.v) && idx < recv.v.length) return { v: ctx.toInternal(recv.v[idx], elBase), base: elBase };
          if (recv.v !== null && typeof recv.v === "object" && Object.hasOwn(recv.v, field)) {
            return { v: ctx.toInternal((recv.v as Record<string, unknown>)[field], elBase), base: elBase };
          }
          return { v: elBase.kind === "array" || elBase.kind === "map" ? ctx.defaultValueForDtype(elBase) : null, base: elBase };
        }
      }
      if (recv.v !== null && typeof recv.v === "object" && !Array.isArray(recv.v) && Object.hasOwn(recv.v, field)) {
        return { v: (recv.v as Record<string, unknown>)[field], base: L_FLOAT64 };
      }
      return { v: null, base: L_FLOAT64 };
    }),
    keys: localSupported((recv, _node, ctx) => {
      const keyBase = recv.base.kind === "map" ? ctx.unwrapDtype(recv.base.key) : L_STRING;
      const listKeys = recv.v instanceof Map ? [...recv.v.keys()] : Array.isArray(recv.v) ? recv.v.map((p) => (Array.isArray(p) ? p[0] : p)) : [];
      return { v: listKeys, base: { kind: "array", item: keyBase } };
    }),
    plus: localMoveTime(1n),
    minus: localMoveTime(-1n),
    lastDayOfMonth: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "lastDayOfMonth() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "lastDayOfMonth() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`lastDayOfMonth() on ${recv.base.kind} is not supported in toLocal().`);
      const d = daysInMonth(ymd.y, ymd.m);
      const base: ChDtype = { kind: "date", wide: !(recv.base.kind === "date" && !recv.base.wide) };
      return { v: daysFromCivil(BigInt(ymd.y), BigInt(ymd.m), BigInt(d)), base };
    }),
    isEndOfMonth: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "isEndOfMonth() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "isEndOfMonth() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`isEndOfMonth() on ${recv.base.kind} is not supported in toLocal().`);
      return { v: ymd.d === daysInMonth(ymd.y, ymd.m), base: L_BOOL };
    }),
    addMonths: localSupported((recv, node, ctx) => {
      const arg = ctx.arg(1);
      if (arg.v === null) return { v: null, base: recv.base };
      const delta = Number(arg.v as bigint);
      if (recv.base.kind === "date") {
        if (node.options.tz !== undefined) fail("E-TYPE", "addMonths() on Date cannot take tz.");
        const { y, m, d } = ctx.ymdFromDays(Number(recv.v as bigint));
        const moved = addMonthsYMD(y, m, d, delta);
        let days = daysFromCivil(BigInt(moved.y), BigInt(moved.m), BigInt(moved.d));
        if (!recv.base.wide) {
          if (days < 0n) days = 0n;
          else if (days > 65535n) days = days & 0xffffn;
        }
        return { v: days, base: recv.base };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const tz = node.options.tz ?? recv.base.timezone;
        if (tz === undefined) return fail("E-TYPE", "addMonths() requires a time zone (S15).");
        const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
        const ticks = recv.v as bigint;
        const secs = ctx.floorDivBig(ticks, per);
        const sub = ticks - secs * per;
        const w = ctx.localWallParts(secs, tz);
        const moved = addMonthsYMD(w.y, w.m, w.d, delta);
        return { v: ctx.wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, tz, "shift") * per + sub, base: recv.base };
      }
      return ctx.unsupported(`addMonths() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    addDays: localSupported((recv, node, ctx) => {
      const arg = ctx.arg(1);
      if (arg.v === null) return { v: null, base: recv.base };
      const delta = arg.v as bigint;
      if (recv.base.kind === "date") {
        if (node.options.tz !== undefined) fail("E-TYPE", "addDays() on Date cannot take tz.");
        return { v: (recv.v as bigint) + delta, base: recv.base };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const tz = node.options.tz ?? recv.base.timezone;
        if (tz === undefined) return fail("E-TYPE", "addDays() requires a time zone (S15).");
        const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
        const ticks = recv.v as bigint;
        const secs = ctx.floorDivBig(ticks, per);
        const sub = ticks - secs * per;
        const w = ctx.localWallParts(secs, tz);
        const moved = ctx.ymdFromDays(Number(BigInt(daysYMD(w.y, w.m, w.d)) + delta));
        return { v: ctx.wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, tz, "shift") * per + sub, base: recv.base };
      }
      return ctx.unsupported(`addDays() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    startOfQuarter: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "startOfQuarter() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "startOfQuarter() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`startOfQuarter() on ${recv.base.kind} is not supported in toLocal().`);
      const qm = Math.floor((ymd.m - 1) / 3) * 3 + 1;
      const base: ChDtype = { kind: "date", wide: !(recv.base.kind === "date" && !recv.base.wide) };
      return { v: daysFromCivil(BigInt(ymd.y), BigInt(qm), 1n), base };
    }),
    startOfMonth: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "startOfMonth() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "startOfMonth() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`startOfMonth() on ${recv.base.kind} is not supported in toLocal().`);
      const base: ChDtype = { kind: "date", wide: !(recv.base.kind === "date" && !recv.base.wide) };
      return { v: daysFromCivil(BigInt(ymd.y), BigInt(ymd.m), 1n), base };
    }),
    startOfYear: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "startOfYear() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "startOfYear() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`startOfYear() on ${recv.base.kind} is not supported in toLocal().`);
      const base: ChDtype = { kind: "date", wide: !(recv.base.kind === "date" && !recv.base.wide) };
      return { v: daysFromCivil(BigInt(ymd.y), 1n, 1n), base };
    }),
    startOfWeek: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "startOfWeek() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "startOfWeek() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`startOfWeek() on ${recv.base.kind} is not supported in toLocal().`);
      const { isoDow } = isoWeekExact(ymd.y, ymd.m, ymd.d, ctx.ymdFromDays);
      const base: ChDtype = { kind: "date", wide: true };
      return { v: daysFromCivil(BigInt(ymd.y), BigInt(ymd.m), BigInt(ymd.d)) - BigInt(isoDow - 1), base };
    }),
    endOfWeek: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "endOfWeek() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "endOfWeek() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`endOfWeek() on ${recv.base.kind} is not supported in toLocal().`);
      const { isoDow } = isoWeekExact(ymd.y, ymd.m, ymd.d, ctx.ymdFromDays);
      const base: ChDtype = { kind: "date", wide: true };
      return { v: daysFromCivil(BigInt(ymd.y), BigInt(ymd.m), BigInt(ymd.d)) + BigInt(7 - isoDow), base };
    }),
    endOfQuarter: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "endOfQuarter() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "endOfQuarter() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`endOfQuarter() on ${recv.base.kind} is not supported in toLocal().`);
      const q = Math.floor((ymd.m - 1) / 3);
      const em = q * 3 + 3;
      const ed = q === 1 || q === 2 ? 30 : 31;
      const base: ChDtype = { kind: "date", wide: true };
      return { v: daysFromCivil(BigInt(ymd.y), BigInt(em), BigInt(ed)), base };
    }),
    endOfYear: localSupported((recv, node, ctx) => {
      const ymd = recv.base.kind === "date"
        ? (node.options.tz !== undefined ? fail("E-TYPE", "endOfYear() on Date cannot take tz.") : ctx.ymdFromDays(Number(recv.v as bigint)))
        : recv.base.kind === "datetime" || recv.base.kind === "datetime64"
          ? (() => {
              const tz = node.options.tz ?? recv.base.timezone;
              if (tz === undefined) return fail("E-TYPE", "endOfYear() requires a time zone (S15).");
              const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
              return ctx.localWallParts(ctx.floorDivBig(recv.v as bigint, per), tz);
            })()
          : ctx.unsupported(`endOfYear() on ${recv.base.kind} is not supported in toLocal().`);
      const base: ChDtype = { kind: "date", wide: true };
      return { v: daysFromCivil(BigInt(ymd.y), 12n, 31n), base };
    }),
    addYears: localSupported((recv, node, ctx) => {
      const arg = ctx.arg(1);
      if (arg.v === null) return { v: null, base: recv.base };
      const delta = Number(arg.v as bigint) * 12;
      if (recv.base.kind === "date") {
        if (node.options.tz !== undefined) fail("E-TYPE", "addYears() on Date cannot take tz.");
        const { y, m, d } = ctx.ymdFromDays(Number(recv.v as bigint));
        const moved = addMonthsYMD(y, m, d, delta);
        let days = daysFromCivil(BigInt(moved.y), BigInt(moved.m), BigInt(moved.d));
        if (!recv.base.wide) {
          if (days < 0n) days = 0n;
          else if (days > 65535n) days = days & 0xffffn;
        }
        return { v: days, base: recv.base };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const tz = node.options.tz ?? recv.base.timezone;
        if (tz === undefined) return fail("E-TYPE", "addYears() requires a time zone (S15).");
        const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
        const ticks = recv.v as bigint;
        const secs = ctx.floorDivBig(ticks, per);
        const sub = ticks - secs * per;
        const w = ctx.localWallParts(secs, tz);
        const moved = addMonthsYMD(w.y, w.m, w.d, delta);
        return { v: ctx.wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, tz, "shift") * per + sub, base: recv.base };
      }
      return ctx.unsupported(`addYears() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    addWeeks: localSupported((recv, node, ctx) => {
      const arg = ctx.arg(1);
      if (arg.v === null) return { v: null, base: recv.base };
      const deltaDays = (arg.v as bigint) * 7n;
      if (recv.base.kind === "date") {
        if (node.options.tz !== undefined) fail("E-TYPE", "addWeeks() on Date cannot take tz.");
        return { v: (recv.v as bigint) + deltaDays, base: recv.base };
      }
      if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
        const tz = node.options.tz ?? recv.base.timezone;
        if (tz === undefined) return fail("E-TYPE", "addWeeks() requires a time zone (S15).");
        const per = 10n ** BigInt(ctx.instantPrecision(recv.base));
        const ticks = recv.v as bigint;
        const secs = ctx.floorDivBig(ticks, per);
        const sub = ticks - secs * per;
        const w = ctx.localWallParts(secs, tz);
        const moved = ctx.ymdFromDays(Number(BigInt(daysYMD(w.y, w.m, w.d)) + deltaDays));
        return { v: ctx.wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, tz, "shift") * per + sub, base: recv.base };
      }
      return ctx.unsupported(`addWeeks() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    round: localSupported((recv, node, ctx) => {
      const d = node.options.decimals ?? 0;
      if (recv.base.kind === "float") {
        return { v: ctx.roundHalfEvenNum(recv.v as number, d, recv.base.bits), base: recv.base };
      }
      if (recv.base.kind === "int" || recv.base.kind === "decimal") {
        const drop = (recv.base.kind === "decimal" ? recv.base.scale : 0) - d;
        if (drop <= 0) return recv;
        const rounded = ctx.roundHalfEvenBig(recv.v as bigint, 10n ** BigInt(drop));
        return {
          v: recv.base.kind === "int" ? ctx.wrapInt(rounded, recv.base.bits, recv.base.signed) : rounded,
          base: recv.base,
        };
      }
      return ctx.unsupported(`round() on ${recv.base.kind} is not supported in toLocal().`);
    }),
    floor: localSupported((recv) => {
      if (recv.base.kind === "int") return recv;
      if (recv.base.kind === "float") {
        const fl = Math.floor(recv.v as number);
        return { v: recv.base.bits === 32 ? Math.fround(fl) : fl, base: recv.base };
      }
      if (recv.base.kind === "decimal") {
        if (recv.base.scale === 0) return recv;
        const unit = 10n ** BigInt(recv.base.scale);
        const x = recv.v as bigint;
        const q = x / unit;
        const r = x % unit;
        return { v: r < 0n ? (q - 1n) * unit : q * unit, base: recv.base };
      }
      return recv;
    }),
    ceil: localSupported((recv) => {
      if (recv.base.kind === "int") return recv;
      if (recv.base.kind === "float") {
        const cl = Math.ceil(recv.v as number);
        return { v: recv.base.bits === 32 ? Math.fround(cl) : cl, base: recv.base };
      }
      if (recv.base.kind === "decimal") {
        if (recv.base.scale === 0) return recv;
        const unit = 10n ** BigInt(recv.base.scale);
        const x = recv.v as bigint;
        const q = x / unit;
        const r = x % unit;
        return { v: r > 0n ? (q + 1n) * unit : q * unit, base: recv.base };
      }
      return recv;
    }),
    sign: localSupported((recv) => {
      if (typeof recv.v === "bigint") return { v: recv.v > 0n ? 1n : recv.v < 0n ? -1n : 0n, base: L_INT8 };
      const x = recv.v as number;
      return { v: Number.isNaN(x) || x > 0 ? 1n : x < 0 ? -1n : 0n, base: L_INT8 };
    }),
    ln: localSupported((recv, _n, ctx) => ({ v: Math.log(ctx.toFloatValue(recv.v, recv.base)), base: L_FLOAT64 })),
    log2: localSupported((recv, _n, ctx) => ({ v: Math.log2(ctx.toFloatValue(recv.v, recv.base)), base: L_FLOAT64 })),
    log10: localSupported((recv, _n, ctx) => ({ v: Math.log10(ctx.toFloatValue(recv.v, recv.base)), base: L_FLOAT64 })),
    exp: localSupported((recv, _n, ctx) => ({ v: Math.exp(ctx.toFloatValue(recv.v, recv.base)), base: L_FLOAT64 })),
    sqrt: localSupported((recv, _n, ctx) => ({ v: Math.sqrt(ctx.toFloatValue(recv.v, recv.base)), base: L_FLOAT64 })),
    erf: localSupported((recv, _n, ctx) => ({ v: ctx.calerf(ctx.toFloatValue(recv.v, recv.base), 0), base: L_FLOAT64 })),
    erfc: localSupported((recv, _n, ctx) => ({ v: ctx.calerf(ctx.toFloatValue(recv.v, recv.base), 1), base: L_FLOAT64 })),
    coalesce: localSupported((recv, node, ctx) => {
      const commonBase = commonMultiBase(recv, node, ctx);
      for (let i = 0; i < node.args.length; i++) {
        const val = i === 0 ? recv : ctx.arg(i);
        if (val.v !== null) {
          return sameScalarBase(val.base, commonBase) ? val : ctx.evalCast(val, commonBase);
        }
      }
      return { v: null, base: commonBase };
    }),
    greatest: localSupported((recv, node, ctx) => {
      const commonBase = commonMultiBase(recv, node, ctx);
      const vals: LocalVal[] = [];
      for (let i = 0; i < node.args.length; i++) {
        const raw = i === 0 ? recv : ctx.arg(i);
        if (raw.v === null) return { v: null, base: commonBase };
        vals.push(sameScalarBase(raw.base, commonBase) ? raw : ctx.evalCast(raw, commonBase));
      }
      if (commonBase.kind === "float" && vals.some((x) => typeof x.v === "number" && Number.isNaN(x.v))) {
        return { v: Number.NaN, base: commonBase };
      }
      let best = vals[0]!;
      for (let i = 1; i < vals.length; i++) {
        if (ctx.compareNonNull(vals[i]!.v, commonBase, best.v, commonBase, true) > 0) best = vals[i]!;
      }
      return best;
    }),
    least: localSupported((recv, node, ctx) => {
      const commonBase = commonMultiBase(recv, node, ctx);
      const vals: LocalVal[] = [];
      for (let i = 0; i < node.args.length; i++) {
        const raw = i === 0 ? recv : ctx.arg(i);
        if (raw.v === null) return { v: null, base: commonBase };
        vals.push(sameScalarBase(raw.base, commonBase) ? raw : ctx.evalCast(raw, commonBase));
      }
      if (commonBase.kind === "float" && vals.some((x) => typeof x.v === "number" && Number.isNaN(x.v))) {
        return { v: Number.NaN, base: commonBase };
      }
      let best = vals[0]!;
      for (let i = 1; i < vals.length; i++) {
        if (ctx.compareNonNull(vals[i]!.v, commonBase, best.v, commonBase, true) < 0) best = vals[i]!;
      }
      return best;
    }),
    nullIf: localSupported((recv, _node, ctx) => {
      const sentinel = ctx.arg(1);
      if (sentinel.v === null) return recv;
      if (typeof recv.v === "number" && Number.isNaN(recv.v)) return recv;
      if (typeof sentinel.v === "number" && Number.isNaN(sentinel.v)) return recv;
      return ctx.compareNonNull(recv.v, recv.base, sentinel.v, sentinel.base, false) === 0
        ? { v: null, base: recv.base }
        : recv;
    }),
    clamp: localSupported((recv, node, ctx) => {
      const commonBase = commonMultiBase(recv, node, ctx);
      const rawLo = ctx.arg(1);
      const rawHi = ctx.arg(2);
      if (rawLo.v === null || rawHi.v === null) return { v: null, base: commonBase };
      const x = sameScalarBase(recv.base, commonBase) ? recv : ctx.evalCast(recv, commonBase);
      const lo = sameScalarBase(rawLo.base, commonBase) ? rawLo : ctx.evalCast(rawLo, commonBase);
      const hi = sameScalarBase(rawHi.base, commonBase) ? rawHi : ctx.evalCast(rawHi, commonBase);
      if (
        commonBase.kind === "float" &&
        ((typeof x.v === "number" && Number.isNaN(x.v)) ||
          (typeof lo.v === "number" && Number.isNaN(lo.v)) ||
          (typeof hi.v === "number" && Number.isNaN(hi.v)))
      ) {
        return { v: Number.NaN, base: commonBase };
      }
      if (ctx.compareNonNull(x.v, commonBase, hi.v, commonBase, true) > 0) {
        return ctx.compareNonNull(hi.v, commonBase, lo.v, commonBase, true) < 0 ? lo : hi;
      }
      return ctx.compareNonNull(x.v, commonBase, lo.v, commonBase, true) < 0 ? lo : x;
    }),
    tryCast: localSupported((recv, node, ctx) => {
      const innerType = node.options.type!.replace(/^Nullable\((.*)\)$/, "$1");
      const targetBase = ctx.unwrapDtype(parseDtype(innerType));
      if (sameScalarBase(recv.base, targetBase)) return { v: recv.v, base: targetBase };
      const nul: LocalVal = { v: null, base: targetBase };
      switch (targetBase.kind) {
        case "string": {
          const out = ctx.evalCast(recv, targetBase);
          if (targetBase.fixed !== undefined && encUtf8().encode(String(out.v)).length > targetBase.fixed) return nul;
          return out;
        }
        case "bool": {
          if (typeof recv.v === "boolean") return { v: recv.v, base: targetBase };
          if (typeof recv.v === "bigint") return recv.v === 0n ? { v: false, base: targetBase } : recv.v === 1n ? { v: true, base: targetBase } : nul;
          if (typeof recv.v === "number") return recv.v === 0 ? { v: false, base: targetBase } : recv.v === 1 ? { v: true, base: targetBase } : nul;
          if (typeof recv.v === "string") {
            const s = recv.v.toLowerCase();
            if (s === "true" || s === "1" || s === "t" || s === "y" || s === "yes" || s === "on" || s === "enable" || s === "enabled") return { v: true, base: targetBase };
            if (s === "false" || s === "0" || s === "f" || s === "n" || s === "no" || s === "off" || s === "disable" || s === "disabled") return { v: false, base: targetBase };
            return nul;
          }
          return nul;
        }
        case "float": {
          if (typeof recv.v === "string") {
            if (recv.v === "" || recv.v.trim() !== recv.v) return nul;
            const sl = recv.v.toLowerCase();
            let n: number;
            if (sl === "nan") n = Number.NaN;
            else if (sl === "inf" || sl === "+inf") n = Infinity;
            else if (sl === "-inf") n = -Infinity;
            else if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(recv.v)) n = Number(recv.v);
            else return nul;
            return { v: targetBase.bits === 32 ? Math.fround(n) : n, base: targetBase };
          }
          try { return ctx.evalCast(recv, targetBase); } catch { return nul; }
        }
        case "int": {
          if (typeof recv.v === "string") {
            if (!/^[+-]?\d+$/.test(recv.v)) return nul;
          } else if (recv.base.kind === "float" || typeof recv.v === "number") {
            const x = recv.v as number;
            if (!Number.isFinite(x) || Math.trunc(x) !== x) return nul;
          }
          try { return ctx.evalCast(recv, targetBase); } catch { return nul; }
        }
        case "decimal": {
          if (typeof recv.v === "string" && !/^[+-]?\d+(?:\.\d+)?$/.test(recv.v)) return nul;
          try { return ctx.evalCast(recv, targetBase); } catch { return nul; }
        }
        case "date": {
          if (typeof recv.v === "string") {
            if (recv.v.trim() !== recv.v) return nul;
            return { v: parseDateTimeLocal(recv.v, targetBase, "UTC", undefined, ctx), base: targetBase };
          }
          if (recv.base.kind === "date") {
            const days = recv.v as bigint;
            return inTimeRangeLocal(days, targetBase) ? { v: days, base: targetBase } : nul;
          }
          if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
            const secs = ctx.floorDivBig(recv.v as bigint, 10n ** BigInt(ctx.instantPrecision(recv.base)));
            const w = ctx.localWallParts(secs, recv.base.timezone ?? "UTC");
            const days = daysFromCivil(BigInt(w.y), BigInt(w.m), BigInt(w.d));
            return inTimeRangeLocal(days, targetBase) ? { v: days, base: targetBase } : nul;
          }
          if (recv.base.kind === "int") {
            const days = recv.v as bigint;
            return inTimeRangeLocal(days, targetBase) ? { v: days, base: targetBase } : nul;
          }
          return nul;
        }
        case "datetime":
        case "datetime64": {
          const tp = ctx.instantPrecision(targetBase);
          const per = 10n ** BigInt(tp);
          if (typeof recv.v === "string") {
            if (recv.v.trim() !== recv.v) return nul;
            return { v: parseDateTimeLocal(recv.v, targetBase, targetBase.timezone ?? "UTC", undefined, ctx), base: targetBase };
          }
          if (recv.base.kind === "date") {
            const w = ctx.ymdFromDays(Number(recv.v as bigint));
            const ticks = ctx.wallToUtc({ y: w.y, m: w.m, d: w.d, h: 0, mi: 0, s: 0 }, targetBase.timezone ?? "UTC", "midnight") * per;
            return inTimeRangeLocal(ticks, targetBase) ? { v: ticks, base: targetBase } : nul;
          }
          if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
            const fp = ctx.instantPrecision(recv.base);
            const v = recv.v as bigint;
            const ticks = tp >= fp ? v * 10n ** BigInt(tp - fp) : ctx.floorDivBig(v, 10n ** BigInt(fp - tp));
            return inTimeRangeLocal(ticks, targetBase) ? { v: ticks, base: targetBase } : nul;
          }
          if (recv.base.kind === "int") {
            const ticks = (recv.v as bigint) * per;
            return inTimeRangeLocal(ticks, targetBase) ? { v: ticks, base: targetBase } : nul;
          }
          return nul;
        }
        case "enum": {
          if (typeof recv.v === "string") {
            return targetBase.members.some(([l]) => l === recv.v) ? { v: recv.v, base: targetBase } : nul;
          }
          if (typeof recv.v === "bigint") {
            const found = targetBase.members.find(([, code]) => BigInt(code) === recv.v);
            return found ? { v: found[0], base: targetBase } : nul;
          }
          return nul;
        }
        case "uuid": {
          if (typeof recv.v === "string" && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(recv.v)) {
            return { v: recv.v.toLowerCase(), base: targetBase };
          }
          return nul;
        }
        case "ipv4": {
          if (typeof recv.v === "string") {
            const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(recv.v);
            if (m && m.slice(1).every((p) => Number(p) <= 255 && (p.length === 1 || !p.startsWith("0")))) {
              return { v: recv.v, base: targetBase };
            }
          }
          return nul;
        }
        case "ipv6": {
          if (typeof recv.v === "string" && /^[0-9a-fA-F:]+(?:\.[0-9a-fA-F.]+)?$/.test(recv.v) && recv.v.includes(":")) {
            return { v: recv.v, base: targetBase };
          }
          return nul;
        }
        default:
          return nul;
      }
    }),
    unbrand: localSupported((recv) => recv),
  } as const satisfies Record<Builtin, LocalBuiltinHandler>);
})();

/**
 * Unified read-only view combining every aspect of the built-in registry for introspection and completeness verification.
 * Kept pure so tree-shaken builds only retain the aspects they import.
 */
export function buildBuiltinRegistry(): Readonly<Record<Builtin, BuiltinRegistryEntry>> {
  const out = {} as Record<Builtin, BuiltinRegistryEntry>;
  for (const name of Object.keys(BUILTINS) as Builtin[]) {
    const local = BUILTIN_LOCAL[name];
    out[name] = Object.freeze({
      name,
      ...BUILTINS[name],
      ...(local.supported ? {} : { localUnsupportedReason: local.reason }),
      infer: BUILTIN_INFER[name],
      bind: BUILTIN_BIND[name],
      lower: BUILTIN_SQL[name],
      local,
    });
  }
  return Object.freeze(out);
}
