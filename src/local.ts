// Local execution: listed subset of verbs over a fetched Table (§3.2, §5.7; M5 #49, decisions 0097, 0118, 0122, 0129, 0133).
//
// Runs `filter`, `select`, `drop`, `rename`, `assign`, `distinct`, `sortBy`, `limit`, `head`, `show`,
// `pipe`, `tap`, `untyped`, `typed`, `info`, `describe`, `groupBy().agg()` and partition `.over()` windows
// (`count`, `sum`, `min`, `max`, `mean`, `std`, `var`, `cov`, `corr`, `wavg`), built-ins (`str.*`,
// `ln`/`exp`/`sqrt`/`erf`/`erfc`/`round`, `dt.*`, `arr.*`), and `join`/`leftJoin` in memory over a `Table`,
// parity-tested against ClickHouse on the fixtures (S2, S3, S4, S5, S6, S9, S12, S13, S14, S19).
// Anything outside the listed subset throws `ChdfError("E-UNSUPPORTED-LOCAL", ...)`.
//
// Pure & synchronous (L10), immutable & non-thenable (L1, L2), zero runtime dependencies,
// and tree-shakeable when unused by a `chdf` consumer (§3.2, decision 0097).

import type {
  AggRecord,
  CanonicalText,
  ChDtype,
  ColumnStorage,
  ColumnSummary,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  Domain,
  DynamicSchema,
  Field,
  FrameInfo,
  InstantValue,
  LocalFrame,
  Profile,
  ResultColumn,
  ResultMeta,
  RowOf,
  Schema,
  Table,
} from "../spec/contracts.ts";
import { parseDtype } from "./dtype.ts";
import { fail, nearest } from "./errors.ts";
import {
  Ex,
  Placeholder,
  closed,
  isEx,
  list,
  natural,
  resolveDeferred,
  row as assertRow,
  sortKey,
  type FormulaScope,
  type Node,
  type SortKey,
} from "./expr.ts";
import { INSPECT, formatProfile, formatTablePreview } from "./format.ts";
import { within } from "./formula.ts";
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
import type { Col } from "./sql.ts";
import { atMost, given, strict } from "./takes.ts";
import { enumOf, t, type RType, type TypeSpecImpl } from "./types.ts";

export type { LocalFrame };

function assertAgg(value: unknown, what: string): Ex {
  if (!(value instanceof Ex) || value.grain !== "agg") {
    fail("E-TYPE", `${what} must be an aggregate expression (count, sum, min, max, mean, std, var, cov, corr, or wavg).`);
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
  "std",
  "var",
  "cov",
  "corr",
  "wavg",
]);
const ALLOWED_BUILTINS = /* @__PURE__ */ new Set([
  "str.len",
  "str.lower",
  "str.upper",
  "str.contains",
  "str.startsWith",
  "str.endsWith",
  "str.slice",
  "str.concat",
  "ln",
  "exp",
  "sqrt",
  "erf",
  "erfc",
  "round",
  "dt.year",
  "dt.month",
  "dt.day",
  "dt.hour",
  "dt.minute",
  "dt.second",
  "dt.diff",
  "arr.len",
  "arr.at",
  "arr.contains",
  "arr.map",
  "arr.filter",
  "arr.sum",
]);

const unsupported = (detail: string): never =>
  fail(
    "E-UNSUPPORTED-LOCAL",
    `${detail} Local execution covers filter, select, drop, rename, assign, distinct, sortBy, limit, head, show, pipe, tap, untyped, typed, info, describe, groupBy().agg() and partition over() (count, sum, min, max, mean, std, var, cov, corr, wavg), and join/leftJoin.`,
    { suggestion: "Run this operation on the server instead of toLocal()." },
  );

function validateNode(node: Node, allowAgg: boolean, allowWindow = false): void {
  switch (node.kind) {
    case "col":
    case "lit":
    case "var":
      return;
    case "unary":
      validateNode(node.arg, allowAgg, allowWindow);
      return;
    case "bin":
      validateNode(node.lhs, allowAgg, allowWindow);
      validateNode(node.rhs, allowAgg, allowWindow);
      return;
    case "in":
      validateNode(node.arg, allowAgg, allowWindow);
      for (const v of node.values) validateNode(v, allowAgg, allowWindow);
      return;
    case "case":
      for (const [w, th] of node.branches) {
        validateNode(w, allowAgg, allowWindow);
        validateNode(th, allowAgg, allowWindow);
      }
      if (node.otherwise) validateNode(node.otherwise, allowAgg, allowWindow);
      return;
    case "cast":
    case "as":
      validateNode(node.arg, allowAgg, allowWindow);
      return;
    case "lambda":
      validateNode(node.body, allowAgg, allowWindow);
      return;
    case "builtin":
      if (!ALLOWED_BUILTINS.has(node.name)) unsupported(`Built-in ${JSON.stringify(node.name)} is not supported in toLocal().`);
      for (const arg of node.args) validateNode(arg, allowAgg, allowWindow);
      return;
    case "window":
      if (!allowWindow) unsupported("Window expressions are only supported inside assign() in toLocal().");
      if (node.scope.kind !== "over") unsupported(`Window scope ${JSON.stringify(node.scope.kind)} is not supported in toLocal() (only partition over()).`);
      for (const b of node.scope.by) validateNode(b, false, false);
      validateNode(node.body, true, false);
      return;
    case "agg":
      if (!allowAgg) unsupported(`Aggregate ${JSON.stringify(node.kernel)} is only supported inside groupBy().agg() or partition over().`);
      if (!ALLOWED_KERNELS.has(node.kernel)) unsupported(`Reduction ${JSON.stringify(node.kernel)} is not supported in toLocal().`);
      if (node.distinct) unsupported(`distinct() on ${JSON.stringify(node.kernel)} is not supported in toLocal().`);
      for (const arg of node.args) validateNode(arg, false, false);
      if (node.where) validateNode(node.where, false, false);
      return;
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
    case "nullable": return of("Nullable", d.inner);
    case "lowCardinality": return of("LowCardinality", d.inner);
    case "simpleAggregateFunction": {
      const inner = specOfDtype(d.inner);
      return inner ? Object.freeze({ ...inner, text: `SimpleAggregateFunction(${d.fn}, ${inner.text})` }) : undefined;
    }
    case "array": return of("Array", d.item);
    case "map": return of("Map", d.key, d.value);
    case "tuple": case "opaque": return undefined;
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

function makeNamespace(cols: readonly LocalCol[]): Namespace {
  const ns = Object.create(null) as Record<string, Ex>;
  for (let i = 0; i < cols.length; i++) {
    const col = cols[i]!;
    if (col.info.name in ns) fail("E-DUPCOL", `The result names ${JSON.stringify(col.info.name)} twice.`);
    ns[col.info.name] = new Ex(Object.freeze({ kind: "col", name: col.info.name }), "row", col.rt);
  }
  return Object.freeze(ns);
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

function fromLiteral(typeText: string, value: unknown): TypedVal {
  const dtype = parseDtype(typeText);
  const base = unwrapDtype(dtype);
  if (value === null) return { v: null, base };
  if (base.kind === "array" && Array.isArray(value)) {
    const itemText = dtypeToText(base.item);
    return { v: value.map((el) => fromLiteral(itemText, el).v), base };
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
      const absWhole = neg ? whole.slice(1) : whole;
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
/** Exact comparison of a BigInt against a finite IEEE 754 Float64 (never loses precision past 2^53). */
function compareBigIntFloat(bi: bigint, fl: number): number {
  if (!Number.isFinite(fl)) return fl > 0 ? -1 : 1;
  if (fl === 0) return bi < 0n ? -1 : bi > 0n ? 1 : 0;
  doubleView.setFloat64(0, fl, false);
  const bits = doubleView.getBigUint64(0, false);
  const sign = bits >> 63n ? -1n : 1n;
  const exp = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  const mant = exp === 0 ? frac : (1n << 52n) | frac;
  const shift = (exp === 0 ? -1022 : exp - 1023) - 52;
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
  if (forOrder && ab.kind === "enum" && bb.kind === "enum") {
    const rx = enumRank(ab, a as string);
    const ry = enumRank(bb, b as string);
    return rx < ry ? -1 : rx > ry ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") return compareUtf8(a, b);
  return unsupported(`Comparison between ${ab.kind} and ${bb.kind} is not supported in toLocal().`);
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

/** S5 group key identity: NULL is a key, all NaNs are one key, -0 equals 0. */
function groupKeyIdentity(v: unknown, base: ChDtype): string {
  if (v === null) return "N";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "F:NaN";
    if (Object.is(v, -0)) return "F:0";
    return `F:${v}`;
  }
  if (typeof v === "bigint") return `B:${base.kind === "decimal" ? `${base.scale}:` : ""}${v.toString()}`;
  if (typeof v === "boolean") return v ? "T:1" : "T:0";
  if (typeof v === "string") return `S:${v.length}:${v}`;
  return `J:${JSON.stringify(v)}`;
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
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = Number(values[i] as bigint);
        storage = { kind: "int32", values: arr };
        readValue = (r) => new DecimalValueImpl(BigInt(arr[r]!), scale);
      } else if (precision <= 18) {
        const arr = new BigInt64Array(n);
        for (let i = 0; i < n; i++) if (values[i] !== null) arr[i] = values[i] as bigint;
        storage = { kind: "int64", values: arr };
        readValue = (r) => new DecimalValueImpl(arr[r]!, scale);
      } else {
        const limbsPerValue = precision <= 38 ? 2 : 4;
        const limbs = new BigUint64Array(n * limbsPerValue);
        for (let i = 0; i < n; i++) if (values[i] !== null) writeWide(limbs, i, limbsPerValue, values[i] as bigint);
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

function buildTable<S extends Schema>(data: LocalData, sourceMeta: ResultMeta): Table<S> {
  const inits = data.cols.map((c, i) => buildColumn(c.info, data.colData[i]!));
  const meta: ResultMeta = {
    queryId: "local",
    planHash: "local",
    complete: sourceMeta.complete,
    order: data.order,
    approximate: [],
    cache: "none",
    advice: [],
    ledger: { laws: [], entries: [] },
  };
  return new TableImpl(data.numRows, inits, meta) as unknown as Table<S>;
}

// ---- Row & aggregate expression evaluator ----------------------------------

const FLOAT64_DTYPE: ChDtype = { kind: "float", bits: 64 };
const BOOL_DTYPE: ChDtype = { kind: "bool" };
const UINT8_DTYPE: ChDtype = { kind: "int", bits: 8, signed: false };
const UINT16_DTYPE: ChDtype = { kind: "int", bits: 16, signed: false };
const UINT64_DTYPE: ChDtype = { kind: "int", bits: 64, signed: false };
const STRING_DTYPE: ChDtype = { kind: "string" };

function inferNodeBase(node: Node, cols: readonly LocalCol[], varTypes?: ReadonlyMap<string, ChDtype>): ChDtype {
  switch (node.kind) {
    case "col": {
      const c = cols.find((x) => x.info.name === node.name);
      return c ? c.base : { kind: "opaque", text: "Any" };
    }
    case "var":
      return varTypes?.get(node.name) ?? FLOAT64_DTYPE;
    case "lit":
      return unwrapDtype(parseDtype(node.type));
    case "unary": {
      if (node.op === "NOT" || node.op === "IS_NULL" || node.op === "IS_NAN") return BOOL_DTYPE;
      const a = inferNodeBase(node.arg, cols, varTypes);
      if (node.op === "NEG" && a.kind === "int" && !a.signed) {
        return { kind: "int", bits: a.bits < 64 ? ((a.bits * 2) as 16 | 32 | 64) : a.bits, signed: true };
      }
      return a;
    }
    case "bin": {
      if (["EQ", "NEQ", "LT", "LTE", "GT", "GTE", "AND", "OR"].includes(node.op)) return BOOL_DTYPE;
      if (node.op === "DIV" || node.op === "POW") return FLOAT64_DTYPE;
      const l = inferNodeBase(node.lhs, cols, varTypes);
      const r = inferNodeBase(node.rhs, cols, varTypes);
      if (l.kind === "float" || r.kind === "float") return FLOAT64_DTYPE;
      if (l.kind === "decimal") return l;
      if (r.kind === "decimal") return r;
      if (l.kind === "int" && r.kind === "int") {
        const signed = l.signed || r.signed || node.op === "SUB";
        const bits = Math.max(l.bits, r.bits) as 8 | 16 | 32 | 64 | 128 | 256;
        return { kind: "int", bits, signed };
      }
      return FLOAT64_DTYPE;
    }
    case "in":
      return BOOL_DTYPE;
    case "cast":
      return unwrapDtype(parseDtype(node.to));
    case "as":
      return unwrapDtype(parseDtype(node.type));
    case "case":
      return node.branches.length
        ? inferNodeBase(node.branches[0]![1], cols, varTypes)
        : node.otherwise
          ? inferNodeBase(node.otherwise, cols, varTypes)
          : FLOAT64_DTYPE;
    case "builtin": {
      switch (node.name) {
        case "str.len":
        case "arr.len":
          return UINT64_DTYPE;
        case "str.contains":
        case "str.startsWith":
        case "str.endsWith":
        case "arr.contains":
          return BOOL_DTYPE;
        case "ln":
        case "exp":
        case "sqrt":
        case "erf":
        case "erfc":
        case "dt.diff":
          return FLOAT64_DTYPE;
        case "round":
          return inferNodeBase(node.args[0]!, cols, varTypes);
        case "dt.year":
          return UINT16_DTYPE;
        case "dt.month":
        case "dt.day":
        case "dt.hour":
        case "dt.minute":
        case "dt.second":
          return UINT8_DTYPE;
        case "arr.at": {
          const recvBase = inferNodeBase(node.args[0]!, cols, varTypes);
          return recvBase.kind === "array" ? unwrapDtype(recvBase.item) : FLOAT64_DTYPE;
        }
        case "arr.filter":
          return inferNodeBase(node.args[0]!, cols, varTypes);
        case "arr.map": {
          const recvBase = inferNodeBase(node.args[0]!, cols, varTypes);
          const itemBase = recvBase.kind === "array" ? unwrapDtype(recvBase.item) : FLOAT64_DTYPE;
          const lam = node.args[1];
          if (lam && lam.kind === "lambda") {
            const nextVars = new Map(varTypes);
            if (lam.params[0]) nextVars.set(lam.params[0], itemBase);
            return { kind: "array", item: inferNodeBase(lam.body, cols, nextVars) };
          }
          return recvBase;
        }
        case "arr.sum": {
          const recvBase = inferNodeBase(node.args[0]!, cols, varTypes);
          const el = recvBase.kind === "array" ? unwrapDtype(recvBase.item) : FLOAT64_DTYPE;
          if (el.kind === "bool") return UINT64_DTYPE;
          if (el.kind === "int") return { kind: "int", bits: (el.bits < 64 ? 64 : el.bits) as 64 | 128 | 256, signed: el.signed };
          if (el.kind === "decimal") return { kind: "decimal", precision: el.precision > 38 ? 76 : 38, scale: el.scale };
          return FLOAT64_DTYPE;
        }
        default:
          return STRING_DTYPE;
      }
    }
    case "window":
      return inferNodeBase(node.body, cols, varTypes);
    case "agg": {
      const col = inferAggResultCol("__agg__", node, cols);
      return col.dtype.kind === "nullable" ? unwrapDtype(col.dtype) : col.dtype;
    }
    default:
      return FLOAT64_DTYPE;
  }
}

function inferAggResultCol(name: string, node: Extract<Node, { kind: "agg" }>, cols: readonly LocalCol[]): ResultColumn {
  switch (node.kernel) {
    case "count":
      return Object.freeze({ name, typeText: "UInt64", dtype: UINT64_DTYPE });
    case "min":
    case "max": {
      const argCol = node.args[0]?.kind === "col" ? cols.find((c) => c.info.name === (node.args[0] as { name: string }).name) : undefined;
      const argBase = argCol ? argCol.base : inferNodeBase(node.args[0]!, cols);
      const argText = argCol ? argCol.info.typeText : dtypeToText(argBase);
      return makeNullableCol(name, argBase, argText);
    }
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
    case "uuid": return "UUID";
    case "ipv4": return "IPv4";
    case "ipv6": return "IPv6";
    case "array": return `Array(${dtypeToText(d.item)})`;
    case "nullable": return `Nullable(${dtypeToText(d.inner)})`;
    case "lowCardinality": return `LowCardinality(${dtypeToText(d.inner)})`;
    case "simpleAggregateFunction": return `SimpleAggregateFunction(${d.fn}, ${dtypeToText(d.inner)})`;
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
    tzFormatters.set(tz, f);
  }
  const parts = f.formatToParts(new Date(Number(secs) * 1000));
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

function evalRowExpr(
  node: Node,
  rowIdx: number,
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
  env?: ReadonlyMap<string, TypedVal>,
  winCache?: WindowCache,
): TypedVal {
  switch (node.kind) {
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
    case "window": {
      const cached = winCache?.get(node);
      if (!cached) return unsupported("Window expression evaluated outside assign() in toLocal().");
      return cached[rowIdx]!;
    }
    case "lit":
      return fromLiteral(node.type, node.value);
    case "unary": {
      const a = evalRowExpr(node.arg, rowIdx, data, colIndex, env, winCache);
      switch (node.op) {
        case "IS_NULL": return { v: a.v === null, base: BOOL_DTYPE };
        case "IS_NAN": return { v: a.v === null ? null : typeof a.v === "number" && Number.isNaN(a.v), base: BOOL_DTYPE };
        case "NAN_TO_NULL": return { v: typeof a.v === "number" && Number.isNaN(a.v) ? null : a.v, base: a.base };
        case "NOT": return { v: a.v === null ? null : !(a.v as boolean), base: BOOL_DTYPE };
        case "NEG": {
          if (a.v === null) return a;
          if (typeof a.v === "bigint") {
            const outBase = a.base.kind === "int" && !a.base.signed
              ? ({ kind: "int", bits: a.base.bits < 64 ? ((a.base.bits * 2) as 16 | 32 | 64) : a.base.bits, signed: true } as const)
              : a.base;
            return { v: outBase.kind === "int" ? wrapInt(-a.v, outBase.bits, true) : -a.v, base: outBase };
          }
          return { v: -(a.v as number), base: a.base };
        }
        case "ABS": {
          if (a.v === null) return a;
          if (typeof a.v === "bigint") {
            const x = a.v < 0n ? -a.v : a.v;
            return { v: a.base.kind === "int" ? wrapInt(x, a.base.bits, a.base.signed) : x, base: a.base };
          }
          return { v: Math.abs(a.v as number), base: a.base };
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
      if (l.v === null || r.v === null) {
        return { v: null, base: inferNodeBase(node, data.cols) };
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
      if (l.base.kind === "int" && r.base.kind === "int") {
        const a = l.v as bigint;
        const b = r.v as bigint;
        const signed = l.base.signed || r.base.signed || node.op === "SUB";
        const bits = Math.max(l.base.bits, r.base.bits) as 8 | 16 | 32 | 64 | 128 | 256;
        const outBase: ChDtype = { kind: "int", bits, signed };
        if (node.op === "INT_DIV_OR_NULL") return b === 0n ? { v: null, base: outBase } : { v: wrapInt(a / b, bits, signed), base: outBase };
        if (node.op === "MOD_OR_NULL") return b === 0n ? { v: null, base: outBase } : { v: wrapInt(a % b, bits, signed), base: outBase };
        const raw = node.op === "ADD" ? a + b : node.op === "SUB" ? a - b : a * b;
        return { v: wrapInt(raw, bits, signed), base: outBase };
      }
      const x = toFloatValue(l.v, l.base);
      const y = toFloatValue(r.v, r.base);
      if (node.op === "INT_DIV_OR_NULL") return y === 0 ? { v: null, base: FLOAT64_DTYPE } : { v: Math.trunc(x / y), base: FLOAT64_DTYPE };
      if (node.op === "MOD_OR_NULL") return y === 0 ? { v: null, base: FLOAT64_DTYPE } : { v: x % y, base: FLOAT64_DTYPE };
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
      for (const [w, th] of node.branches) {
        const cond = evalRowExpr(w, rowIdx, data, colIndex, env, winCache);
        if (cond.v === true) return evalRowExpr(th, rowIdx, data, colIndex, env, winCache);
      }
      if (node.otherwise) return evalRowExpr(node.otherwise, rowIdx, data, colIndex, env, winCache);
      return { v: null, base: inferNodeBase(node, data.cols) };
    }
    case "cast":
    case "as": {
      const inner = evalRowExpr(node.arg, rowIdx, data, colIndex, env, winCache);
      const target = unwrapDtype(parseDtype(node.kind === "cast" ? node.to : node.type));
      if (inner.v === null) return { v: null, base: target };
      switch (target.kind) {
        case "float": {
          const n = toFloatValue(inner.v, inner.base);
          return { v: target.bits === 32 ? Math.fround(n) : n, base: target };
        }
        case "int": {
          const bi = typeof inner.v === "bigint"
            ? inner.base.kind === "decimal" ? inner.v / 10n ** BigInt(inner.base.scale) : inner.v
            : typeof inner.v === "boolean" ? (inner.v ? 1n : 0n) : BigInt(Math.trunc(Number(inner.v)));
          return { v: wrapInt(bi, target.bits, target.signed), base: target };
        }
        case "string":
          return { v: String(inner.v), base: target };
        case "bool":
          return { v: Boolean(inner.v), base: target };
        default:
          return { v: inner.v, base: target };
      }
    }
    case "builtin": {
      const recv = evalRowExpr(node.args[0]!, rowIdx, data, colIndex, env, winCache);
      if (recv.v === null) return { v: null, base: inferNodeBase(node, data.cols) };
      if (node.name === "ln") return { v: Math.log(toFloatValue(recv.v, recv.base)), base: FLOAT64_DTYPE };
      if (node.name === "exp") return { v: Math.exp(toFloatValue(recv.v, recv.base)), base: FLOAT64_DTYPE };
      if (node.name === "sqrt") return { v: Math.sqrt(toFloatValue(recv.v, recv.base)), base: FLOAT64_DTYPE };
      if (node.name === "erf") return { v: calerf(toFloatValue(recv.v, recv.base), 0), base: FLOAT64_DTYPE };
      if (node.name === "erfc") return { v: calerf(toFloatValue(recv.v, recv.base), 1), base: FLOAT64_DTYPE };
      if (node.name === "round") {
        const d = node.options.decimals ?? 0;
        if (recv.base.kind === "float") {
          return { v: roundHalfEvenNum(recv.v as number, d, recv.base.bits), base: recv.base };
        }
        if (recv.base.kind === "int" || recv.base.kind === "decimal") {
          const drop = (recv.base.kind === "decimal" ? recv.base.scale : 0) - d;
          if (drop <= 0) return recv;
          const rounded = roundHalfEvenBig(recv.v as bigint, 10n ** BigInt(drop));
          return {
            v: recv.base.kind === "int" ? wrapInt(rounded, recv.base.bits, recv.base.signed) : rounded,
            base: recv.base,
          };
        }
        return unsupported(`round() on ${recv.base.kind} is not supported in toLocal().`);
      }
      if (
        node.name === "dt.year" ||
        node.name === "dt.month" ||
        node.name === "dt.day" ||
        node.name === "dt.hour" ||
        node.name === "dt.minute" ||
        node.name === "dt.second"
      ) {
        const outBase = node.name === "dt.year" ? UINT16_DTYPE : UINT8_DTYPE;
        if (recv.base.kind === "date") {
          const { y, m, d } = ymdFromDays(Number(recv.v as bigint));
          if (node.name === "dt.year") return { v: BigInt(y), base: outBase };
          if (node.name === "dt.month") return { v: BigInt(m), base: outBase };
          if (node.name === "dt.day") return { v: BigInt(d), base: outBase };
          return unsupported(`${node.name}() on Date is not supported.`);
        }
        if (recv.base.kind === "datetime" || recv.base.kind === "datetime64") {
          const per = 10n ** BigInt(instantPrecision(recv.base));
          const secs = floorDivBig(recv.v as bigint, per);
          const tz = node.options.tz ?? recv.base.timezone ?? "UTC";
          const w = localWallParts(secs, tz);
          const part =
            node.name === "dt.year" ? w.y
            : node.name === "dt.month" ? w.m
            : node.name === "dt.day" ? w.d
            : node.name === "dt.hour" ? w.h
            : node.name === "dt.minute" ? w.mi
            : w.s;
          return { v: BigInt(part), base: outBase };
        }
        return unsupported(`${node.name}() on ${recv.base.kind} is not supported in toLocal().`);
      }
      if (node.name === "dt.diff") {
        const other = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
        if (other.v === null) return { v: null, base: FLOAT64_DTYPE };
        const unit = node.options.unit ?? "s";
        if (recv.base.kind === "date" && other.base.kind === "date") {
          const div = unit === "w" ? 7 : 1;
          return { v: Number((recv.v as bigint) - (other.v as bigint)) / div, base: FLOAT64_DTYPE };
        }
        if (
          (recv.base.kind === "datetime" || recv.base.kind === "datetime64") &&
          (other.base.kind === "datetime" || other.base.kind === "datetime64")
        ) {
          const mulA = 10n ** BigInt(9 - instantPrecision(recv.base));
          const mulB = 10n ** BigInt(9 - instantPrecision(other.base));
          const deltaNs = (recv.v as bigint) * mulA - (other.v as bigint) * mulB;
          return { v: Number(deltaNs) / (TIME_DIFF_UNIT_NS[unit] ?? 1e9), base: FLOAT64_DTYPE };
        }
        return unsupported(`dt.diff() between ${recv.base.kind} and ${other.base.kind} is not supported in toLocal().`);
      }
      if (node.name.startsWith("arr.")) {
        const arr = recv.v as readonly unknown[];
        const itemBase = recv.base.kind === "array" ? unwrapDtype(recv.base.item) : FLOAT64_DTYPE;
        switch (node.name) {
          case "arr.len":
            return { v: BigInt(arr.length), base: UINT64_DTYPE };
          case "arr.at": {
            const idxVal = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
            if (idxVal.v === null) return { v: null, base: itemBase };
            const rawIdx = typeof idxVal.v === "bigint" ? Number(idxVal.v) : Math.trunc(Number(idxVal.v));
            const pos = rawIdx > 0 ? rawIdx - 1 : rawIdx < 0 ? arr.length + rawIdx : -1;
            if (pos < 0 || pos >= arr.length) return { v: null, base: itemBase };
            return { v: toInternal(arr[pos], itemBase), base: itemBase };
          }
          case "arr.contains": {
            const needle = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
            const targetKey = groupKeyIdentity(needle.v, itemBase);
            for (const el of arr) {
              if (groupKeyIdentity(toInternal(el, itemBase), itemBase) === targetKey) return { v: true, base: BOOL_DTYPE };
            }
            return { v: false, base: BOOL_DTYPE };
          }
          case "arr.sum": {
            if (itemBase.kind === "bool") {
              let total = 0n;
              for (const el of arr) if (el === true) total++;
              return { v: total, base: UINT64_DTYPE };
            }
            if (itemBase.kind === "int") {
              const bits = (itemBase.bits < 64 ? 64 : itemBase.bits) as 64 | 128 | 256;
              let total = 0n;
              for (const el of arr) {
                const v = toInternal(el, itemBase);
                if (v !== null) total += v as bigint;
              }
              return { v: wrapInt(total, bits, itemBase.signed), base: { kind: "int", bits, signed: itemBase.signed } };
            }
            if (itemBase.kind === "decimal") {
              const p = itemBase.precision > 38 ? 76 : 38;
              let total = 0n;
              for (const el of arr) {
                const v = toInternal(el, itemBase);
                if (v !== null) total += v as bigint;
              }
              return { v: total, base: { kind: "decimal", precision: p, scale: itemBase.scale } };
            }
            let total = 0;
            for (const el of arr) {
              const v = toInternal(el, itemBase);
              if (v !== null) total += toFloatValue(v, itemBase);
            }
            return { v: total, base: FLOAT64_DTYPE };
          }
          case "arr.map": {
            const lam = node.args[1];
            if (!lam || lam.kind !== "lambda") return unsupported("arr.map() requires a lambda in toLocal().");
            const paramName = lam.params[0]!;
            const out: unknown[] = new Array(arr.length);
            let outItemBase: ChDtype | undefined;
            for (let i = 0; i < arr.length; i++) {
              const nextEnv = new Map(env);
              nextEnv.set(paramName, { v: toInternal(arr[i], itemBase), base: itemBase });
              const res = evalRowExpr(lam.body, rowIdx, data, colIndex, nextEnv, winCache);
              out[i] = res.v;
              if (outItemBase === undefined) outItemBase = res.base;
            }
            return { v: out, base: { kind: "array", item: outItemBase ?? FLOAT64_DTYPE } };
          }
          case "arr.filter": {
            const lam = node.args[1];
            if (!lam || lam.kind !== "lambda") return unsupported("arr.filter() requires a lambda in toLocal().");
            const paramName = lam.params[0]!;
            const out: unknown[] = [];
            for (let i = 0; i < arr.length; i++) {
              const nextEnv = new Map(env);
              const val = toInternal(arr[i], itemBase);
              nextEnv.set(paramName, { v: val, base: itemBase });
              if (evalRowExpr(lam.body, rowIdx, data, colIndex, nextEnv, winCache).v === true) out.push(val);
            }
            return { v: out, base: recv.base };
          }
        }
      }
      const s = String(recv.v);
      switch (node.name) {
        case "str.len": return { v: BigInt([...s].length), base: UINT64_DTYPE };
        case "str.lower": return { v: s.toLowerCase(), base: STRING_DTYPE };
        case "str.upper": return { v: s.toUpperCase(), base: STRING_DTYPE };
        case "str.contains": {
          const sub = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
          return { v: sub.v === null ? null : s.includes(String(sub.v)), base: BOOL_DTYPE };
        }
        case "str.startsWith": {
          const sub = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
          return { v: sub.v === null ? null : s.startsWith(String(sub.v)), base: BOOL_DTYPE };
        }
        case "str.endsWith": {
          const sub = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
          return { v: sub.v === null ? null : s.endsWith(String(sub.v)), base: BOOL_DTYPE };
        }
        case "str.slice": {
          const startVal = evalRowExpr(node.args[1]!, rowIdx, data, colIndex, env, winCache);
          if (startVal.v === null) return { v: null, base: STRING_DTYPE };
          const chars = [...s];
          const rawStart = Number(startVal.v as bigint);
          const start = rawStart > 0 ? rawStart - 1 : rawStart < 0 ? Math.max(0, chars.length + rawStart) : 0;
          if (node.args.length >= 3) {
            const lenVal = evalRowExpr(node.args[2]!, rowIdx, data, colIndex, env, winCache);
            if (lenVal.v === null) return { v: null, base: STRING_DTYPE };
            const len = Math.max(0, Number(lenVal.v as bigint));
            return { v: chars.slice(start, start + len).join(""), base: STRING_DTYPE };
          }
          return { v: chars.slice(start).join(""), base: STRING_DTYPE };
        }
        case "str.concat": {
          let out = s;
          for (let j = 1; j < node.args.length; j++) {
            const part = evalRowExpr(node.args[j]!, rowIdx, data, colIndex, env, winCache);
            if (part.v === null) return { v: null, base: STRING_DTYPE };
            out += String(part.v);
          }
          return { v: out, base: STRING_DTYPE };
        }
        default:
          return unsupported(`Built-in ${JSON.stringify(node.name)} is not supported in toLocal().`);
      }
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
): TypedVal {
  if (node.kind === "agg") {
    const matching = node.where
      ? rowIndices.filter((r) => evalRowExpr(node.where!, r, data, colIndex).v === true)
      : rowIndices;

    switch (node.kernel) {
      case "count": {
        if (node.args.length === 0) return { v: BigInt(matching.length), base: UINT64_DTYPE };
        let cnt = 0n;
        for (const r of matching) {
          if (evalRowExpr(node.args[0]!, r, data, colIndex).v !== null) cnt++;
        }
        return { v: cnt, base: UINT64_DTYPE };
      }
      case "sum": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        const minCount = node.options.minCount;
        let countNonNull = 0;
        if (argBase.kind === "bool") {
          let total = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
            if (v !== null) {
              countNonNull++;
              total += v as bigint;
            }
          }
          return { v: minCount !== undefined && countNonNull < minCount ? null : total, base: outBase };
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
          const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
      case "mean": {
        const argBase = inferNodeBase(node.args[0]!, data.cols);
        if (argBase.kind === "decimal") {
          const p = argBase.precision > 38 ? 76 : 38;
          const outBase: ChDtype = { kind: "decimal", precision: p, scale: argBase.scale };
          let total = 0n;
          let cnt = 0n;
          for (const r of matching) {
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
            const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
          const v = evalRowExpr(node.args[0]!, r, data, colIndex).v;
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
          const xv = evalRowExpr(node.args[0]!, r, data, colIndex).v;
          if (xv === null) continue;
          const yv = evalRowExpr(node.args[1]!, r, data, colIndex).v;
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
            const xv = evalRowExpr(node.args[0]!, r, data, colIndex).v;
            if (xv === null) continue;
            const wv = evalRowExpr(node.args[1]!, r, data, colIndex).v;
            if (wv === null) continue;
            const wb = typeof wv === "boolean" ? (wv ? 1n : 0n) : (wv as bigint);
            top += (xv as bigint) * wb;
            bottom += wb;
            cnt++;
          }
          if (cnt === 0 || bottom === 0n) return { v: null, base: outBase };
          return { v: divRoundHalfAway(top, bottom), base: outBase };
        }
        let top = 0;
        let bottom = 0;
        let cnt = 0;
        for (const r of matching) {
          const xv = evalRowExpr(node.args[0]!, r, data, colIndex).v;
          if (xv === null) continue;
          const wv = evalRowExpr(node.args[1]!, r, data, colIndex).v;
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

  // Post-agg scalar composition (e.g. `r.x.sum().div(count())`, `qf.sharpe(...).round(2)`).
  if (node.kind === "lit") return fromLiteral(node.type, node.value);
  if (
    node.kind === "unary" ||
    node.kind === "bin" ||
    node.kind === "cast" ||
    node.kind === "as" ||
    node.kind === "case" ||
    node.kind === "builtin"
  ) {
    // Evaluate recursively by substituting sub-agg results into a single-row synthetic dataset.
    const synthCols: LocalCol[] = [];
    const synthData: unknown[][] = [];
    let counter = 0;
    const rewrite = (n: Node): Node => {
      if (n.kind === "agg") {
        const res = evalAggNode(n, rowIndices, data, colIndex);
        const name = `__a${counter++}`;
        const info = Object.freeze({ name, typeText: dtypeToText(res.base), dtype: res.base });
        synthCols.push(toLocalCol(info));
        synthData.push([res.v]);
        return { kind: "col", name };
      }
      switch (n.kind) {
        case "unary": return { ...n, arg: rewrite(n.arg) };
        case "bin": return { ...n, lhs: rewrite(n.lhs), rhs: rewrite(n.rhs) };
        case "cast": return { ...n, arg: rewrite(n.arg) };
        case "as": return { ...n, arg: rewrite(n.arg) };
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

type LocalJoinHow = "inner" | "left" | "semi" | "anti";

interface LocalJoinStep {
  readonly kind: "join";
  readonly right: LocalFrameImpl;
  readonly pairs: readonly (readonly [left: string, right: string])[];
  readonly how: LocalJoinHow;
  readonly nullsEqual: boolean;
  readonly rightKeep: readonly { readonly srcIdx: number; readonly col: LocalCol }[];
}

type LocalStep =
  | { readonly kind: "filter"; readonly predicates: readonly Node[] }
  | { readonly kind: "select"; readonly names: readonly string[] }
  | { readonly kind: "rename"; readonly mapping: ReadonlyMap<string, string> }
  | { readonly kind: "assign"; readonly entries: readonly (readonly [string, Node, ResultColumn])[] }
  | { readonly kind: "distinct" }
  | { readonly kind: "sort"; readonly keys: readonly SortKey[] }
  | { readonly kind: "limit"; readonly count: number; readonly offset: number }
  | { readonly kind: "agg"; readonly keys: readonly string[]; readonly measures: readonly (readonly [string, Node, ResultColumn])[] }
  | LocalJoinStep;

/** Hash key for a single scalar join value; returns `null` when the value cannot match (NULL unless `nullsEqual`, or NaN). */
function joinScalarKey(v: unknown, base: ChDtype, nullsEqual: boolean): string | null {
  if (v === null || v === undefined) return nullsEqual ? "\u0001N" : null;
  if (typeof v === "number") {
    if (Number.isNaN(v)) return null;
    const canon = Object.is(v, -0) ? 0 : v;
    return `f:${canon}`;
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
  if (typeof v === "string") return `s:${v}`;
  return null;
}

function makeNullableLocalCol(col: LocalCol, name: string): LocalCol {
  if (col.info.dtype.kind === "nullable") {
    return col.info.name === name ? col : toLocalCol(Object.freeze({ ...col.info, name }));
  }
  return toLocalCol(makeNullableCol(name, col.base, col.info.typeText));
}

function collectWindows(node: Node, out: Extract<Node, { kind: "window" }>[]): void {
  switch (node.kind) {
    case "window":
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
    case "in":
      collectWindows(node.arg, out);
      for (const v of node.values) collectWindows(v, out);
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

function evalWindowsForExpr(
  node: Node,
  data: LocalData,
  colIndex: ReadonlyMap<string, number>,
): WindowCache | undefined {
  const wins: Extract<Node, { kind: "window" }>[] = [];
  collectWindows(node, wins);
  if (wins.length === 0) return undefined;
  const cache = new Map<Node, readonly TypedVal[]>();
  for (const win of wins) {
    if (cache.has(win)) continue;
    if (win.scope.kind !== "over") {
      unsupported(`Window scope ${JSON.stringify(win.scope.kind)} is not supported in toLocal() (only partition over()).`);
    }
    const perRow = new Array<TypedVal>(data.numRows);
    if (win.scope.by.length === 0) {
      const allRows = Array.from({ length: data.numRows }, (_, i) => i);
      if (allRows.length > 0) {
        const val = evalAggNode(win.body, allRows, data, colIndex);
        for (let r = 0; r < data.numRows; r++) perRow[r] = val;
      }
    } else {
      const partitions = new Map<string, number[]>();
      for (let r = 0; r < data.numRows; r++) {
        let key = "";
        for (let b = 0; b < win.scope.by.length; b++) {
          const kv = evalRowExpr(win.scope.by[b]!, r, data, colIndex);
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
      for (const rows of partitions.values()) {
        const val = evalAggNode(win.body, rows, data, colIndex);
        for (const r of rows) perRow[r] = val;
      }
    }
    cache.set(win, perRow);
  }
  return cache;
}

function runStep(data: LocalData, step: LocalStep): LocalData {
  const colIndex = new Map(data.cols.map((c, i) => [c.info.name, i]));

  switch (step.kind) {
    case "filter": {
      const kept: number[] = [];
      for (let r = 0; r < data.numRows; r++) {
        let pass = true;
        for (const pred of step.predicates) {
          if (evalRowExpr(pred, r, data, colIndex).v !== true) {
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
        const finalInfo = sawNull && info.dtype.kind !== "nullable"
          ? makeNullableCol(name, unwrapDtype(info.dtype), info.typeText)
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
      const colData = data.colData.map((col) => kept.map((r) => col[r]!));
      return { cols: data.cols, colData, numRows: kept.length, order: data.order };
    }
    case "sort": {
      const keyed = new Array<{ readonly row: number; readonly vals: readonly TypedVal[] }>(data.numRows);
      for (let r = 0; r < data.numRows; r++) {
        keyed[r] = { row: r, vals: step.keys.map((k) => evalRowExpr(k.expr, r, data, colIndex)) };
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
    case "agg": {
      const keyIdxs = step.keys.map((k) => colIndex.get(k)!);
      const outCols: LocalCol[] = [
        ...keyIdxs.map((i) => data.cols[i]!),
        ...step.measures.map(([, , info]) => toLocalCol(info)),
      ];
      const groups = new Map<string, { readonly keyVals: unknown[]; readonly rows: number[] }>();
      for (let r = 0; r < data.numRows; r++) {
        const keyVals = keyIdxs.map((i) => data.colData[i]![r]!);
        const id = keyIdxs.map((i, k) => groupKeyIdentity(keyVals[k]!, data.cols[i]!.base)).join("\u0000");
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
        for (let k = 0; k < keyIdxs.length; k++) outData[k]!.push(g.keyVals[k]!);
        for (let m = 0; m < step.measures.length; m++) {
          const [, exprNode] = step.measures[m]!;
          outData[keyIdxs.length + m]!.push(evalAggNode(exprNode, g.rows, data, colIndex).v);
        }
      }
      return { cols: outCols, colData: outData, numRows: groups.size, order: "arbitrary" };
    }
    case "join": {
      const rData = step.right._run();
      const rColIndex = new Map(rData.cols.map((c, i) => [c.info.name, i]));
      const lKeyIdxs = step.pairs.map(([l]) => colIndex.get(l)!);
      const rKeyIdxs = step.pairs.map(([, r]) => rColIndex.get(r)!);

      const compositeKey = (d: LocalData, idxs: readonly number[], row: number): string | null => {
        let out = "";
        for (let i = 0; i < idxs.length; i++) {
          const idx = idxs[i]!;
          const part = joinScalarKey(d.colData[idx]![row]!, d.cols[idx]!.base, step.nullsEqual);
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

      if (step.how === "semi" || step.how === "anti") {
        const want = step.how === "semi";
        const kept: number[] = [];
        for (let l = 0; l < data.numRows; l++) {
          const key = compositeKey(data, lKeyIdxs, l);
          const matched = key !== null && rIndex.has(key);
          if (matched === want) kept.push(l);
        }
        return {
          cols: data.cols,
          colData: data.colData.map((col) => kept.map((r) => col[r]!)),
          numRows: kept.length,
          order: "arbitrary",
        };
      }

      const outCols: LocalCol[] = [...data.cols, ...step.rightKeep.map((k) => k.col)];
      const outData: unknown[][] = outCols.map(() => []);
      const lCount = data.cols.length;

      for (let l = 0; l < data.numRows; l++) {
        const key = compositeKey(data, lKeyIdxs, l);
        const matches = key !== null ? rIndex.get(key) : undefined;
        if (matches && matches.length > 0) {
          for (const r of matches) {
            for (let i = 0; i < lCount; i++) outData[i]!.push(data.colData[i]![l]!);
            for (let j = 0; j < step.rightKeep.length; j++) {
              outData[lCount + j]!.push(rData.colData[step.rightKeep[j]!.srcIdx]![r]!);
            }
          }
        } else if (step.how === "left") {
          for (let i = 0; i < lCount; i++) outData[i]!.push(data.colData[i]![l]!);
          for (let j = 0; j < step.rightKeep.length; j++) outData[lCount + j]!.push(null);
        }
      }

      return { cols: outCols, colData: outData, numRows: outData[0]?.length ?? 0, order: "arbitrary" };
    }
  }
}

// ---- LocalFrame & LocalGrouped classes (L1, L2, L10) -----------------------

function plainEntries(record: unknown, what: string): [string, unknown][] {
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
  readonly #keys: readonly string[];

  constructor(frame: LocalFrameImpl, keys: readonly string[]) {
    this.#frame = frame;
    this.#keys = keys;
    Object.freeze(this);
  }

  agg(build: unknown): LocalFrame {
    return this.#frame._applyAgg(this.#keys, build);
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

function canonicalLocalValue(v: unknown, base: ChDtype): CanonicalText | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return (v ? "true" : "false") as CanonicalText;
  if (typeof v === "bigint") {
    if (base.kind === "date") return new DateValueImpl(Number(v)).toISOString() as CanonicalText;
    if (base.kind === "datetime") return new InstantValueImpl(v, 0, base.timezone).toISOString() as CanonicalText;
    if (base.kind === "datetime64") return new InstantValueImpl(v, base.precision as DateTimePrecision, base.timezone).toISOString() as CanonicalText;
    if (base.kind === "decimal") return new DecimalValueImpl(v, base.scale).toString() as CanonicalText;
    return v.toString() as CanonicalText;
  }
  if (typeof v === "number") return (Object.is(v, -0) ? "0" : String(v)) as CanonicalText;
  if (typeof v === "string") return v as CanonicalText;
  return JSON.stringify(v) as CanonicalText;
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
  /** Schema columns matching `Frame.cols` so pack validators (`src/packs/_cols.ts`) work on `LocalFrame`. */
  readonly cols: readonly Col[];

  constructor(source: Table, cols: readonly LocalCol[], steps: readonly LocalStep[]) {
    this.#source = source;
    this.#cols = Object.freeze(cols);
    this.#ns = makeNamespace(this.#cols);
    this.#steps = Object.freeze(steps);
    this.cols = Object.freeze(this.#cols.map((c) => Object.freeze({ name: c.info.name, rt: c.rt })));
    Object.freeze(this);
  }

  /** @internal */
  get _cols(): readonly LocalCol[] {
    return this.#cols;
  }

  /** @internal */
  _run(): LocalData {
    let data = readTableData(this.#source);
    for (const step of this.#steps) data = runStep(data, step);
    return data;
  }

  #has(name: unknown): LocalCol {
    const found = typeof name === "string" ? this.#cols.find((c) => c.info.name === name) : undefined;
    if (!found) {
      const near = typeof name === "string" ? nearest(name, this.#cols.map((c) => c.info.name)) : undefined;
      return fail("E-NAME", `There is no column ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    return found;
  }

  #criteria(made: unknown, into: Node[]): void {
    const scope: FormulaScope = this.#ns;
    for (const one of Array.isArray(made) ? made : [made]) {
      const ex = assertRow(resolveDeferred(one, scope), "A predicate");
      const node = closed(ex.node, "A predicate");
      validateNode(node, false);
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
        const res = within([this.#ns], () => (pred as (r: Namespace) => unknown)(this.#ns));
        this.#criteria(res, nodes);
      } else if (pred !== null && typeof pred === "object" && !Array.isArray(pred) && !isEx(pred) && !(pred instanceof Placeholder)) {
        for (const [name, value] of plainEntries(pred, "filter")) {
          if (value === undefined) continue;
          const col = this.#ns[this.#has(name).info.name]!;
          const expr = Array.isArray(value) ? col.isIn(value) : col.eq(resolveDeferred(value, scope));
          const node = closed(expr.node, "A predicate");
          validateNode(node, false);
          nodes.push(node);
        }
      } else {
        this.#criteria(pred, nodes);
      }
    }
    if (nodes.length === 0) return this as unknown as LocalFrame;
    return new LocalFrameImpl(this.#source, this.#cols, [...this.#steps, { kind: "filter", predicates: Object.freeze(nodes) }]) as unknown as LocalFrame;
  }

  select(...names: readonly unknown[]): LocalFrame {
    if (names.length === 0) fail("E-TYPE", "select() needs at least one column name.");
    if (typeof names[0] === "function" || (names[0] !== null && typeof names[0] === "object")) {
      return unsupported("Computed select() expressions are not supported in toLocal() (use assign() + select() with column names).");
    }
    const seen = new Set<string>();
    const nextCols: LocalCol[] = [];
    const nextNames: string[] = [];
    for (const raw of names) {
      if (typeof raw !== "string") fail("E-TYPE", `select() takes column names, not ${typeof raw}.`);
      const col = this.#has(raw);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `select() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      nextCols.push(col);
      nextNames.push(col.info.name);
    }
    return new LocalFrameImpl(this.#source, nextCols, [...this.#steps, { kind: "select", names: Object.freeze(nextNames) }]) as unknown as LocalFrame;
  }

  drop(...names: readonly unknown[]): LocalFrame {
    if (names.length === 0) fail("E-TYPE", "drop() needs at least one column name.");
    const dropped = new Set<string>();
    for (const raw of names) {
      if (typeof raw !== "string") fail("E-TYPE", `drop() takes column names, not ${typeof raw}.`);
      const col = this.#has(raw);
      if (dropped.has(col.info.name)) fail("E-DUPCOL", `drop() names ${JSON.stringify(col.info.name)} twice.`);
      dropped.add(col.info.name);
    }
    const nextCols = this.#cols.filter((c) => !dropped.has(c.info.name));
    if (nextCols.length === 0) fail("E-TYPE", "drop() cannot remove every column.");
    return new LocalFrameImpl(
      this.#source,
      nextCols,
      [...this.#steps, { kind: "select", names: Object.freeze(nextCols.map((c) => c.info.name)) }],
    ) as unknown as LocalFrame;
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
    return new LocalFrameImpl(this.#source, nextCols, [...this.#steps, { kind: "rename", mapping }]) as unknown as LocalFrame;
  }

  assign(build: unknown): LocalFrame {
    const raw = typeof build === "function"
      ? within([this.#ns], () => (build as (r: Namespace) => unknown)(this.#ns))
      : build;
    if (isEx(raw) || Array.isArray(raw)) fail("E-TYPE", "assign() takes a record or a function returning a record of expressions.");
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
      const base = inferNodeBase(node, this.#cols);
      const text = dtypeToText(base);
      const info: ResultColumn = ex.rt.nullable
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

    return new LocalFrameImpl(
      this.#source,
      nextCols,
      [...this.#steps, { kind: "assign", entries: Object.freeze(assigned) }],
    ) as unknown as LocalFrame;
  }

  distinct(): LocalFrame {
    return new LocalFrameImpl(this.#source, this.#cols, [...this.#steps, { kind: "distinct" }]) as unknown as LocalFrame;
  }

  sortBy(...keys: readonly unknown[]): LocalFrame {
    const scope: FormulaScope = this.#ns;
    const parsed: SortKey[] = keys.map((rawKey) => {
      const key = typeof rawKey === "function"
        ? within([this.#ns], () => (rawKey as (r: Namespace) => unknown)(this.#ns))
        : rawKey;
      const k = sortKey(key, (by) =>
        typeof by === "string"
          ? this.#ns[this.#has(by).info.name]!.node
          : closed(assertRow(resolveDeferred(by, scope), "A sort key").node, "A sort key"),
      );
      validateNode(k.expr, false);
      return k;
    });
    if (parsed.length === 0) return this as unknown as LocalFrame;
    return new LocalFrameImpl(this.#source, this.#cols, [...this.#steps, { kind: "sort", keys: Object.freeze(parsed) }]) as unknown as LocalFrame;
  }

  limit(n: unknown, options?: unknown): LocalFrame {
    const count = natural(n, "limit() count", 0);
    let offset = 0;
    if (options !== undefined) {
      const opts = given(options, "limit", "offset");
      if (opts["offset"] !== undefined) offset = natural(opts["offset"], "limit() offset", 0);
    }
    return new LocalFrameImpl(this.#source, this.#cols, [...this.#steps, { kind: "limit", count, offset }]) as unknown as LocalFrame;
  }

  groupBy(keys: unknown): { agg<R extends AggRecord>(build: (r: RowOf<DynamicSchema>) => R): LocalFrame } {
    const rawKeys = list(keys);
    const seen = new Set<string>();
    const names: string[] = [];
    for (const k of rawKeys) {
      if (typeof k !== "string") fail("E-TYPE", `groupBy() keys must be column names, not ${typeof k}.`);
      const col = this.#has(k);
      if (seen.has(col.info.name)) fail("E-DUPCOL", `groupBy() names ${JSON.stringify(col.info.name)} twice.`);
      seen.add(col.info.name);
      names.push(col.info.name);
    }
    return new LocalGroupedImpl(this, Object.freeze(names)) as unknown as { agg<R extends AggRecord>(build: (r: RowOf<DynamicSchema>) => R): LocalFrame };
  }

  /** @internal */
  _applyAgg(keys: readonly string[], build: unknown): LocalFrame {
    if (typeof build !== "function") fail("E-TYPE", "agg() takes a function of the row.");
    const raw = within([this.#ns], () => (build as (r: Namespace) => unknown)(this.#ns));
    if (isEx(raw) || Array.isArray(raw)) fail("E-TYPE", "agg() callback must return a record of aggregates.");
    const entries = plainEntries(raw, "agg");
    if (entries.length === 0) fail("E-TYPE", "agg() needs at least one aggregate column.");

    const seen = new Set<string>(keys);
    const measures: (readonly [string, Node, ResultColumn])[] = [];
    const nextCols: LocalCol[] = keys.map((k) => this.#has(k));

    for (const [rawName, val] of entries) {
      const name = localColName(rawName, "agg");
      if (seen.has(name)) fail("E-DUPCOL", `agg() names ${JSON.stringify(name)} twice.`);
      seen.add(name);
      const ex = assertAgg(resolveDeferred(val, this.#ns), `The column ${name}`);
      const node = closed(ex.node, `The column ${name}`);
      validateNode(node, true);
      const info = node.kind === "agg"
        ? inferAggResultCol(name, node, this.#cols)
        : makeNullableCol(name, inferNodeBase(node, this.#cols), dtypeToText(inferNodeBase(node, this.#cols)));
      measures.push(Object.freeze([name, node, info] as const));
      nextCols.push(toLocalCol(info));
    }

    return new LocalFrameImpl(
      this.#source,
      nextCols,
      [...this.#steps, { kind: "agg", keys, measures: Object.freeze(measures) }],
    ) as unknown as LocalFrame;
  }

  #applyJoin(rightArg: unknown, options: unknown, forcedHow?: LocalJoinHow): LocalFrame {
    const rightFrame = rightArg instanceof LocalFrameImpl ? rightArg : (toLocal(rightArg as Table) as unknown as LocalFrameImpl);
    const opts = forcedHow
      ? given(options, "leftJoin", "on", "nullsEqual", "suffix")
      : given(options, "join", "on", "how", "nullsEqual", "suffix");
    const rawHow = forcedHow ?? (opts["how"] === undefined ? "inner" : opts["how"]);
    if (rawHow === "full") return unsupported('Full outer join is not supported in toLocal() (use "inner", "left", "semi", or "anti").');
    if (rawHow !== "inner" && rawHow !== "left" && rawHow !== "semi" && rawHow !== "anti") {
      fail("E-TYPE", `join() how must be "inner", "left", "semi", or "anti", got ${JSON.stringify(rawHow)}.`);
    }
    const how: LocalJoinHow = rawHow;
    const nullsEqual = opts["nullsEqual"] === true;
    if (opts["nullsEqual"] !== undefined && typeof opts["nullsEqual"] !== "boolean") {
      fail("E-TYPE", "join() nullsEqual must be a boolean.");
    }
    const suffix = opts["suffix"] === undefined ? "_right" : opts["suffix"];
    if (typeof suffix !== "string") fail("E-TYPE", "join() suffix must be a string.");

    const rawOn = opts["on"];
    const pairs: (readonly [string, string])[] = [];
    const seenLeft = new Set<string>();
    const seenRight = new Set<string>();
    const addPair = (l: unknown, r: unknown): void => {
      if (typeof l !== "string" || typeof r !== "string") fail("E-TYPE", "join() on keys must be column names.");
      const lc = this.#has(l);
      const rc = rightFrame.#has(r);
      if (lc.base.kind === "array" || lc.base.kind === "map" || lc.base.kind === "tuple" || rc.base.kind === "array" || rc.base.kind === "map" || rc.base.kind === "tuple") {
        fail("E-CAPABILITY", `Composite join key ${JSON.stringify(l)} is not supported (cast or join on scalar keys).`);
      }
      if (seenLeft.has(lc.info.name)) fail("E-DUPCOL", `join() names left key ${JSON.stringify(lc.info.name)} twice.`);
      if (seenRight.has(rc.info.name)) fail("E-DUPCOL", `join() names right key ${JSON.stringify(rc.info.name)} twice.`);
      seenLeft.add(lc.info.name);
      seenRight.add(rc.info.name);
      pairs.push(Object.freeze([lc.info.name, rc.info.name] as const));
    };

    if (typeof rawOn === "string") {
      addPair(rawOn, rawOn);
    } else if (Array.isArray(rawOn)) {
      for (const k of rawOn) addPair(k, k);
    } else if (rawOn !== null && typeof rawOn === "object") {
      for (const [l, r] of plainEntries(rawOn, "join on")) {
        if (r !== undefined) addPair(l, r);
      }
    } else {
      fail("E-TYPE", "join() requires an `on` key column, list of keys, or `{ leftKey: rightKey }` map.");
    }
    if (pairs.length === 0) fail("E-TYPE", "join() requires at least one key in `on`.");

    const leftNames = new Set(this.#cols.map((c) => c.info.name));
    const rightKeep: { readonly srcIdx: number; readonly col: LocalCol }[] = [];
    const outNames = new Set(leftNames);
    const nextCols: LocalCol[] = [...this.#cols];

    if (how === "inner" || how === "left") {
      for (let i = 0; i < rightFrame._cols.length; i++) {
        const rc = rightFrame._cols[i]!;
        if (seenRight.has(rc.info.name)) continue;
        const outName = leftNames.has(rc.info.name) ? `${rc.info.name}${suffix}` : rc.info.name;
        if (outNames.has(outName)) fail("E-DUPCOL", `join() produces duplicate column ${JSON.stringify(outName)}.`);
        outNames.add(outName);
        const col = how === "left"
          ? makeNullableLocalCol(rc, outName)
          : outName === rc.info.name ? rc : toLocalCol(Object.freeze({ ...rc.info, name: outName }));
        rightKeep.push(Object.freeze({ srcIdx: i, col }));
        nextCols.push(col);
      }
    }

    const step: LocalJoinStep = Object.freeze({
      kind: "join",
      right: rightFrame,
      pairs: Object.freeze(pairs),
      how,
      nullsEqual,
      rightKeep: Object.freeze(rightKeep),
    });
    return new LocalFrameImpl(this.#source, nextCols, [...this.#steps, step]) as unknown as LocalFrame;
  }

  join(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options);
  }

  leftJoin(right: unknown, options: unknown): LocalFrame {
    return this.#applyJoin(right, options, "left");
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
    if (options !== undefined) {
      const opts = given(options, "describe", "columns", "top");
      if (opts["top"] !== undefined) top = natural(opts["top"], "describe({ top })", 0);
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

    const data = this._run();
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

    const meta: ResultMeta = Object.freeze({
      queryId: "local",
      planHash: "local",
      complete: this.#source.meta.complete,
      order: data.order,
      approximate: Object.freeze([]),
      cache: "none" as const,
      advice: Object.freeze([]),
      ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
    });
    const profile: Profile = {
      rows: BigInt(data.numRows),
      columns: Object.freeze(summaries),
      complete: this.#source.meta.complete,
      approximate: Object.freeze([]),
      readAt: "",
      meta,
    };
    Object.defineProperty(profile, INSPECT, { value: () => formatProfile(profile) });
    return Object.freeze(profile);
  }

  collect(): Table {
    const data = this._run();
    return buildTable(data, this.#source.meta);
  }

  head(n?: number): Table {
    const limit = n === undefined ? 10 : natural(n, "head() count", 0);
    const data = this._run();
    const cut = Math.min(limit, data.numRows);
    const sliced: LocalData = {
      cols: data.cols,
      colData: data.colData.map((col) => col.slice(0, cut)),
      numRows: cut,
      order: data.order,
    };
    return buildTable(sliced, this.#source.meta);
  }

  show(n?: number): Table {
    const t = this.head(n === undefined ? 20 : n);
    console.log(formatTablePreview(t as never, { maxRows: t.numRows }));
    return t;
  }

  #formatSummary(): string {
    const stepLabels = this.#steps.map((s) => {
      switch (s.kind) {
        case "filter": return "filter";
        case "select": return `select(${s.names.length <= 3 ? s.names.join(", ") : `${s.names.length} cols`})`;
        case "rename": return `rename(${s.mapping.size})`;
        case "assign": return `assign(${s.entries.length <= 3 ? s.entries.map(([n]) => n).join(", ") : `${s.entries.length} cols`})`;
        case "distinct": return "distinct";
        case "sort": return "sortBy";
        case "limit": return `limit(${s.count}${s.offset ? `, offset: ${s.offset}` : ""})`;
        case "agg": return s.keys.length ? `groupBy(${s.keys.join(", ")}) -> agg` : "agg";
        case "join": return s.how === "left" ? "leftJoin" : `join(${s.how})`;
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
  strict(LocalGroupedImpl.prototype, { agg: 1 });
  Object.freeze(LocalGroupedImpl.prototype);
  strict(LocalFrameImpl.prototype, {
    rename: 1,
    assign: 1,
    distinct: 0,
    limit: "2 offset",
    head: 1,
    show: 1,
    groupBy: 1,
    join: "2 on how nullsEqual suffix",
    leftJoin: "2 on nullsEqual suffix",
    pipe: 1,
    tap: 1,
    untyped: 0,
    typed: 0,
    info: 0,
    describe: "1 columns top",
    collect: 0,
  });
  Object.freeze(LocalFrameImpl.prototype);
  localPrototypesSealed = true;
}

/**
 * Wrap a fetched `Table` in a `LocalFrame` for in-memory `filter`, `select`, `drop`,
 * `rename`, `assign`, `distinct`, `sortBy`, `limit`, `head`, `show`, `pipe`, `tap`, `untyped`,
 * `typed`, `info`, `describe`, `groupBy().agg()` / partition `.over()` (`count`, `sum`,
 * `min`, `max`, `mean`, `std`, `var`, `cov`, `corr`, `wavg`), and `join`/`leftJoin`
 * (§5.7, decisions 0118, 0122, 0129, 0133).
 */
export function toLocal<S extends Schema>(table: Table<S>): LocalFrame<S> {
  sealLocalPrototypes();
  atMost("toLocal", 1, arguments.length);
  if (
    !table ||
    typeof table !== "object" ||
    typeof (table as Table).col !== "function" ||
    !Array.isArray((table as Table).columns) ||
    typeof (table as Table).numRows !== "number"
  ) {
    fail("E-TYPE", "toLocal() takes a fetched Table.");
  }
  // Eagerly check detached state and read columns so errors surface immediately.
  void table.numRows;
  const cols = table.columns.map(toLocalCol);
  return new LocalFrameImpl(table as unknown as Table, cols, []) as unknown as LocalFrame<S>;
}
