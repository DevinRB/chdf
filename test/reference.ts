// The reference interpreter (spec §14, "Property-based"): a second implementation of what a
// plan means, written to be read and not to be fast. It takes a plan as plain data, the form
// `canonicalize` writes and `loadPlan` reads, and tables as canonical text, and returns rows.
//
// What it shares with the library, and nothing else:
//   - the *types* of a plan and of an expression node (`src/plan.ts`, `src/expr.ts`), erased at run time;
//   - `spec/data/types.json`, the normative table of what arithmetic gives (spec §6.1, §14).
// It imports no code from `src/`. It reads type text, canonical values and bound values itself,
// and it never sees SQL. Integers, decimals, dates and instants are `bigint`, so nothing exact
// passes through a double (L5).
//
// Where the spec does not say what a result is, the interpreter does not choose silently. It
// answers as `READINGS` says, or it answers and names the case in `Answer.unspecified`; a case
// whose answer the spec leaves open to more than one result is named in `Answer.indeterminate`.
// The generator draws again when either list is not empty, and the lists are reported, not hidden.
// Where the spec says a query fails, the answer is that failure (`Answer.failure`), and the server
// is held to failing in the same way.

import table from "../spec/data/types.json" with { type: "json" };
import type { Duration, FixedDuration, WindowFunnelMode } from "../spec/contracts.ts";
import type { Node } from "../src/expr.ts";
import type { Plan, PlanNode, SortKey } from "../src/plan.ts";

// ---- what the spec leaves open ------------------------------------------------------

/**
 * Cases the spec does not decide. The interpreter names each one it meets, and the generator excludes them. None
 * stands: the twelve that writing the interpreter found (issue #110) were ruled by the owner (decision 0036). Each
 * left in one of two ways. A result the spec now gives, the interpreter answers and the generator draws: NaN beside
 * NULL in a sort, and passed over by min, max and quantile (S2, S3); every NaN one key and -0 the key 0 (S5); either
 * zero from a reduction (S3); isIn as the or of eq (S27); an Enum, a UUID and an address in the server's order (S2);
 * an exact mean of integers (S14); an exact decimal sum or a failed query (S13). A refusal, no plan holds, so the
 * generator cannot draw it and the interpreter refuses it: NaN written or bound in a comparison, a decimal beside a
 * float, a Date beside a DateTime, and the comparisons, min and max of an Enum, a UUID or an address (S27, S2).
 */
export const UNSPECIFIED: Readonly<Record<never, string>> = {};
export type Unspecified = keyof typeof UNSPECIFIED;

/** The columns an expression reads, each by its name and, in a condition of a join, its side. */
function columnsIn(root: Node): { readonly name: string; readonly side?: string }[] {
  const found: { name: string; side?: string }[] = [];
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(visit);
    const node = value as { kind?: string; name?: string; side?: string };
    if (node.kind === "subquery") return;
    if (node.kind === "col" && typeof node.name === "string") found.push({ name: node.name, ...(node.side ? { side: node.side } : {}) });
    for (const part of Object.values(value)) visit(part);
  };
  visit(root);
  return found;
}
const columnsOf = (root: Node): string[] => columnsIn(root).map((col) => col.name);
/** The sides of a join a condition reads (spec §5.1). */
const sidesOf = (root: Node): ReadonlySet<string> => new Set(columnsIn(root).flatMap((col) => (col.side ? [col.side] : [])));

/** Results the spec allows to differ between two correct runs. */
export const INDETERMINATE = {
  "limit-arbitrary": "A limit that cuts through rows the order does not separate (§5.2: on an unordered frame the result is arbitrary).",
  "float-sum-order": "A float sum or mean whose value depends on the order of addition (§17: no law promises bit-identical floats).",
  "float-statistic-range": "A var, std, cov or corr whose deviations, their products or their sums can pass the range of a Float64, at its top or at its bottom, or a cov of two pairs or more with an infinity among them: the server's algorithm gives 0, NaN or an infinity by what it loses on the way and by the order it meets the values (§17, decision 0041).",
  "decimal-past-256": "Decimal arithmetic with an operand of more than 128 bits, a decimal of more than 38 digits or an integer of 256 bits, at the end of what 256 bits or 76 digits hold: a sum, a difference or a product that leaves 256 bits wraps or fails, a quotient whose guard digit passes 76 digits fails, one by a divisor of 76 digits can be wrong, and a comparison rescales past the width (§17, decision 0045).",
  "float-mod-range": "A float's mod where the whole quotient is past 2^53: the product it is taken from is not exact, and what the multiplication loses decides the result (S14, decision 0045).",
  "float-statistic-step": "A floordiv or a mod of a float made of a var, std, cov or corr: the statistic is the server's own to its last digits (§17, decision 0041), and the whole part of a quotient steps where those digits decide it (S14, decision 0045).",
  "order-ties": "A first, last, ewm, rowNumber or running reduction over rows that tie in its order where it matters: the order rested on an assumption these rows break, and the server takes them in any order (S1).",
  "join-removed-row-fails": "A condition of a join, or a filter right after one, that reads one side and fails on a row of that side the join removes: the server may test it on every row of the side before the join (S13, decision 0064), and fail where the plan's rows would not.",
  "ewm-underflow": "An ewm with an infinite value whose weight is at the bottom of what a Float64 holds, where the server's exp2 and the reference's can give 0 and the smallest double: the infinity times the one is NaN, and times the other an infinity (decision 0058).",
  "time-out-of-range": "A date or time shifted or floored past the range of its type (Date 1970-2149, Date32/DateTime64 1900-2299, DateTime 1970-2106, DateTime64(9) 1900-2262): the server wraps or clamps by the type and the operation (§17).",
} as const;
export type Indeterminate = keyof typeof INDETERMINATE;

/** Where the spec is brief and one reading is evident. The interpreter takes it, and says so here. */
export const READINGS: readonly string[] = [
  "Three-valued logic: a comparison or arithmetic with NULL is NULL, and/or/not are Kleene's, and a filter or a reduction's where keeps a row only when its predicate is true. The contracts type these results Nullable; the prose never states the rule.",
  "sortBy is not stable: rows whose keys tie come in any order, and a later sortBy replaces an earlier one.",
  "filter, select, assign, drop, rename and limit keep the order of their input (§5.2, \"kept\"); distinct and aggregation lose it.",
  "x / 0 is IEEE 754: an infinity, or NaN for 0 / 0. S14 gives NULL on a zero divisor to floordiv and mod only.",
  "pow is IEEE 754 pow: pow(1, NaN) and pow(-1, ±Infinity) are 1, where JavaScript's ** gives NaN.",
  "Integer arithmetic is exact and then wraps to the result type of spec/data/types.json (S14, S24). neg and abs of a float keep its width; a float result of two operands is Float64.",
  "An integer becomes a float by rounding to nearest, ties to even. Integers compare with floats exactly, as numbers.",
  "An Enum compares with a String as its label.",
  "Strings compare, sort, and are reduced by min and max, by their UTF-8 bytes (S19); an Enum equals by label.",
  "quantile(p) is R-7 over the values that are neither NULL nor NaN, as Float64: with h = (n - 1) p, v[floor h] + (h - floor h)(v[floor h + 1] - v[floor h]).",
  "A reduction's where applies before NULLs are skipped: count().where(p) counts the rows where p is true.",
  "dropNull on groupBy drops a row when any key is NULL.",
];

// ---- types ---------------------------------------------------------------------------

export type Kind = "bool" | "int" | "float" | "decimal" | "string" | "enum" | "date" | "time" | "uuid" | "ip" | "array" | "map" | "tuple" | "json";

export interface Ty {
  readonly kind: Kind;
  readonly nullable: boolean;
  /** Integer and float width, decimal precision. */
  readonly bits: number;
  readonly signed: boolean;
  /** Decimal digits after the point, or the digits of a second a tick is. */
  readonly scale: number;
  /** Enum labels in declaration order. */
  readonly labels: readonly string[];
  /** Element type of an Array or value type of a Map. */
  readonly item?: Ty;
  /** Key type of a Map. */
  readonly key?: Ty;
  /** Positional element types of a Tuple. */
  readonly elements?: readonly Ty[];
  /** Optional element field names for a named ClickHouse Tuple. */
  readonly elementNames?: readonly (string | undefined)[];
  /** The type text with Nullable and LowCardinality removed. */
  readonly text: string;
}

/** NULL, or: bigint for integers, decimals (scaled), dates (days) and instants (ticks); number for floats; string for text, labels, UUIDs, addresses, and JSON; array, tuple, or map entries. */
export type Value = null | bigint | number | boolean | string | readonly Value[] | readonly (readonly [Value, Value])[];

/** Something the interpreter does not evaluate: a node it does not know, a parameter left unbound. */
export class Refusal extends Error {}
const refuse = (why: string): never => {
  throw new Refusal(why);
};

/** Splits top-level comma-separated type arguments (e.g. inside `Map(K, V)` or `Tuple(...)`). */
function splitList(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === "'") quoted = false;
    } else if (ch === "'") quoted = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function splitPair(text: string): [string, string] {
  const parts = splitList(text);
  if (parts.length !== 2) return refuse(`malformed pair type: ${text}`);
  return [parts[0]!, parts[1]!];
}

export function parseType(text: string): Ty {
  let inner = text;
  let nullable = false;
  for (let m; (m = /^(?:(LowCardinality|Nullable)\((.*)\)|SimpleAggregateFunction\([A-Za-z_][A-Za-z0-9_]*,\s*(.*)\))$/s.exec(inner)); ) {
    if (m[1] === "Nullable") nullable = true;
    inner = m[2] ?? m[3]!;
  }
  const base = { nullable, bits: 0, signed: false, scale: 0, labels: [] as string[], text: inner };
  let m: RegExpExecArray | null;
  if ((m = /^(U?)Int(8|16|32|64|128|256)$/.exec(inner))) return { ...base, kind: "int", bits: Number(m[2]), signed: m[1] === "" };
  if ((m = /^Float(32|64)$/.exec(inner))) return { ...base, kind: "float", bits: Number(m[1]), signed: true };
  if ((m = /^Decimal\((\d+), (\d+)\)$/.exec(inner))) return { ...base, kind: "decimal", bits: Number(m[1]), scale: Number(m[2]), signed: true };
  if (inner === "Bool") return { ...base, kind: "bool" };
  if (inner === "String" || /^FixedString\(\d+\)$/.test(inner)) return { ...base, kind: "string" };
  if (inner === "Date" || inner === "Date32") return { ...base, kind: "date" };
  if (/^DateTime(\('[^']*'\))?$/.test(inner)) return { ...base, kind: "time" };
  if ((m = /^DateTime64\((\d)(, '[^']*')?\)$/.exec(inner))) return { ...base, kind: "time", scale: Number(m[1]) };
  if (inner === "UUID") return { ...base, kind: "uuid" };
  if (inner === "IPv4" || inner === "IPv6") return { ...base, kind: "ip" };
  if (inner === "JSON" || /^JSON\(/.test(inner)) return { ...base, kind: "json" };
  if ((m = /^Enum(?:8|16)\((.*)\)$/s.exec(inner))) {
    const members: [string, number][] = [];
    for (const one of m[1]!.matchAll(/'((?:[^'\\]|\\[^])*)' = (-?\d+)(?:, |$)/gs)) members.push([one[1]!.replace(/\\([^])/g, "$1"), Number(one[2])]);
    return { ...base, kind: "enum", labels: members.sort((a, b) => a[1] - b[1]).map(([label]) => label) };
  }
  if ((m = /^Array\((.*)\)$/s.exec(inner))) return { ...base, kind: "array", item: parseType(m[1]!) };
  if ((m = /^Map\((.*)\)$/s.exec(inner))) {
    const [k, v] = splitPair(m[1]!);
    return { ...base, kind: "map", key: parseType(k), item: parseType(v) };
  }
  if ((m = /^Tuple\((.*)\)$/s.exec(inner))) {
    const elementNames: (string | undefined)[] = [];
    const elements = splitList(m[1]!).map((part) => {
      const quotedNamed = /^`((?:[^`]|``)*)`\s+(.*)$/s.exec(part);
      const bareNamed = !quotedNamed ? /^([A-Za-z_][A-Za-z0-9_]*)\s+(.*)$/s.exec(part) : null;
      if (quotedNamed) {
        elementNames.push(quotedNamed[1]!.replace(/``/g, "`"));
        return parseType(quotedNamed[2]!);
      }
      if (bareNamed) {
        elementNames.push(bareNamed[1]!);
        return parseType(bareNamed[2]!);
      }
      elementNames.push(undefined);
      return parseType(part);
    });
    return {
      ...base,
      kind: "tuple",
      elements,
      ...(elementNames.some((n) => n !== undefined) ? { elementNames } : {}),
    };
  }
  return refuse(`the reference interpreter does not model the type ${text}`);
}

const INT = (bits: number, signed: boolean): Ty => parseType(`${signed ? "" : "U"}Int${bits}`);
const FLOAT64 = parseType("Float64");
const BOOL = parseType("Bool");
const UINT8 = INT(8, false);
const UINT64 = INT(64, false);
const STRING = parseType("String");
const orNull = (ty: Ty, nullable = true): Ty => (ty.nullable === nullable ? ty : { ...ty, nullable });
const isNonScalarOuterTy = (ty: Ty): boolean => ty.kind === "array" || ty.kind === "map" || ty.kind === "tuple" || ty.kind === "json";
const orOuterNull = (ty: Ty): Ty => (isNonScalarOuterTy(ty) ? ty : orNull(ty));

function evalWindowFunnelRef(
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
function outerDefaultVal(ty: Ty): Value {
  if (ty.nullable) return null;
  switch (ty.kind) {
    case "array": case "map": return [];
    case "tuple": return (ty.elements ?? []).map(outerDefaultVal);
    case "json": return "{}";
    case "int": case "decimal": case "date": case "time": return 0n;
    case "float": return 0;
    case "bool": return false;
    case "string": return "";
    case "enum": return ty.labels[0] ?? "";
    case "uuid": return "00000000-0000-0000-0000-000000000000";
    case "ip": return ty.text === "IPv4" ? "0.0.0.0" : "::";
  }
}
const arrayTy = (item: Ty): Ty => ({ nullable: false, bits: 0, signed: false, scale: 0, labels: [], kind: "array", item, text: `Array(${item.nullable ? `Nullable(${item.text})` : item.text})` });

/** A cell of a table or a literal of a plan: canonical text (spec §3.1 rules 3 and 4) to a value. */
export function fromCanonical(text: unknown, ty: Ty): Value {
  if (text === null) return null;
  if (ty.kind === "array") {
    const items = Array.isArray(text) ? text : (JSON.parse(text as string) as unknown[]);
    return items.map((el) => fromCanonical(el, ty.item!));
  }
  if (ty.kind === "map") {
    const entries = Array.isArray(text) ? (text as [unknown, unknown][]) : (JSON.parse(text as string) as [unknown, unknown][]);
    return entries.map(([k, v]) => [fromCanonical(k, ty.key!), fromCanonical(v, ty.item!)] as const);
  }
  if (ty.kind === "tuple") {
    const elems = Array.isArray(text) ? text : (JSON.parse(text as string) as unknown[]);
    return elems.map((el, i) => fromCanonical(el, ty.elements![i]!));
  }
  const s = text as string;
  switch (ty.kind) {
    case "int": case "date": case "time": return BigInt(s);
    case "decimal": {
      const [whole = "0", fraction = ""] = s.split(".");
      return BigInt(whole + fraction.padEnd(ty.scale, "0").slice(0, ty.scale));
    }
    case "float": {
      const x = s === "NaN" ? NaN : Number(s);
      return ty.bits === 32 ? Math.fround(x) : x;
    }
    case "bool": return s === "true";
    default: return s;
  }
}

/** A value as a caller binds it (a number, a bigint, a string, a boolean, a Date, or exact Table value) to a value of the type beside it. */
export function fromBound(value: unknown, ty: Ty): Value {
  switch (ty.kind) {
    case "int": return BigInt(value as number | bigint);
    case "float": return ty.bits === 32 ? Math.fround(value as number) : (value as number);
    case "decimal": return fromCanonical(String(value), ty);
    case "bool": return value === true;
    case "date": {
      if (value && typeof value === "object" && "days" in value && typeof (value as { days: unknown }).days === "number") {
        return BigInt((value as { days: number }).days);
      }
      const s = String(value);
      return /^-?\d+$/.test(s) ? BigInt(s) : BigInt(Date.parse(`${s}T00:00:00Z`) / 86_400_000);
    }
    case "time": {
      if (
        value &&
        typeof value === "object" &&
        "ticks" in value &&
        "precision" in value &&
        typeof (value as { ticks: unknown }).ticks === "bigint" &&
        typeof (value as { precision: unknown }).precision === "number"
      ) {
        const { ticks, precision } = value as { ticks: bigint; precision: number };
        if (precision === ty.scale) return ticks;
        if (precision < ty.scale) return ticks * 10n ** BigInt(ty.scale - precision);
        const factor = 10n ** BigInt(precision - ty.scale);
        if (ticks % factor !== 0n) refuse(`InstantValue has more precision than ${ty.text}`);
        return ticks / factor;
      }
      if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
      // Milliseconds are all a Date holds, and all the generator binds.
      const ms = BigInt(value instanceof Date ? value.getTime() : Date.parse(String(value)));
      return ty.scale >= 3 ? ms * 10n ** BigInt(ty.scale - 3) : ms / 10n ** BigInt(3 - ty.scale);
    }
    case "uuid": return String(value).toLowerCase();
    case "array": return (value as unknown[]).map((el) => (el === null ? null : fromBound(el, ty.item!)));
    case "map": return (value as [unknown, unknown][]).map(([k, v]) => [fromBound(k, ty.key!), v === null ? null : fromBound(v, ty.item!)] as const);
    case "tuple": return (value as unknown[]).map((el, i) => (el === null ? null : fromBound(el, ty.elements![i]!)));
    default: {
      // A FixedString is its full width: a shorter value is padded with NUL bytes, as the server pads it.
      const fixed = /^FixedString\((\d+)\)$/.exec(ty.text);
      const text = String(value);
      return fixed ? text + "\0".repeat(Math.max(0, Number(fixed[1]) - new TextEncoder().encode(text).length)) : text;
    }
  }
}

// ---- numbers ---------------------------------------------------------------------------

const doubleBits = new DataView(new ArrayBuffer(8));
/** A finite double as m × 2^e, exactly. */
function parts(x: number): [m: bigint, e: number] {
  doubleBits.setFloat64(0, x);
  const bits = doubleBits.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const m = exponent === 0 ? fraction : fraction | (1n << 52n);
  return [bits >> 63n ? -m : m, (exponent === 0 ? 1 : exponent) - 1075];
}

/** A finite number of any numeric type as a fraction n / d with d > 0, exactly. */
function fraction(v: bigint | number, ty: Ty): [n: bigint, d: bigint] {
  if (typeof v === "bigint") return [v, ty.kind === "decimal" ? 10n ** BigInt(ty.scale) : 1n];
  const [m, e] = parts(v);
  return e >= 0 ? [m << BigInt(e), 1n] : [m, 1n << BigInt(-e)];
}

const sign = (n: bigint): number => (n < 0n ? -1 : n > 0n ? 1 : 0);

/** Two's complement: what is left of an exact result in a type of that width (S14). */
function wrap(n: bigint, ty: Ty): bigint {
  return ty.signed ? BigInt.asIntN(ty.bits, n) : BigInt.asUintN(ty.bits, n);
}

function toFloat(v: Value, ty: Ty): number | null {
  if (v === null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return ty.kind === "decimal" ? Number(v) / 10 ** ty.scale : Number(v);
  return refuse(`${ty.text} is not a number`);
}

/** IEEE 754 pow. JavaScript's differs in three cells: a base of 1 under NaN or an infinity, and -1 under an infinity. */
function power(x: number, y: number): number {
  if (x === 1) return 1;
  if (x === -1 && (y === Infinity || y === -Infinity)) return 1;
  return Math.pow(x, y);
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

const utf8 = new TextEncoder();
function bytewise(a: string, b: string): number {
  const [x, y] = [utf8.encode(a), utf8.encode(b)];
  for (let i = 0; i < x.length && i < y.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return Math.sign(x.length - y.length);
}

const numeric = (ty: Ty): boolean => ty.kind === "int" || ty.kind === "float" || ty.kind === "decimal";

// ---- decimals (S13, decision 0045) ----------------------------------------------------------------

/** How much a number's storage holds, in bits of its largest magnitude: 31, 63, 127 or 255 for a decimal, and an integer's width, less one where it is signed. */
const magnitude = (ty: Ty): number => (ty.kind === "decimal" ? (ty.bits <= 9 ? 31 : ty.bits <= 18 ? 63 : ty.bits <= 38 ? 127 : 255) : ty.bits - (ty.signed ? 1 : 0));
/** Whether an operand has more than 128 bits: a decimal of more than 38 digits or an integer of 256 bits. Nothing is above it. */
const past128 = (...operands: readonly Ty[]): boolean => operands.some((ty) => magnitude(ty) > 128);
const fitsBits = (units: bigint, bits: number): boolean => units >= -(1n << BigInt(bits - 1)) && units < 1n << BigInt(bits - 1);
const TEN75 = 10n ** 75n;
const TEN76 = 10n ** 76n;
/** Past what 76 digits name: where the server's arithmetic on 256 bits is not held to anything (§17). */
const past76 = (units: bigint): boolean => units >= TEN76 || units <= -TEN76;
/** A decimal at the widest precision of its size: 38 digits, or 76 where an operand has more than 128 bits. Null where the places do not fit. */
function decimalOf(scale: number, ...operands: readonly Ty[]): Ty | null {
  const digits = past128(...operands) ? 76 : 38;
  return scale > digits ? null : parseType(`Decimal(${digits}, ${scale})`);
}
/** n / d at `scale` places, rounded half away from zero or truncated toward it: both are whole numbers of units, and d is not 0. */
function quotientUnits(n: bigint, d: bigint, truncate: boolean): bigint {
  const [an, ad] = [n < 0n ? -n : n, d < 0n ? -d : d];
  const q = truncate ? an / ad : (2n * an + ad) / (2n * ad);
  return (n < 0n) !== (d < 0n) ? -q : q;
}
const typeKey = (ty: Ty): string => (ty.kind === "int" ? `${ty.signed ? "" : "u"}int${ty.bits}` : ty.kind);

/** A cell of spec/data/types.json as a type. `like` gives a float result its width where there is one operand. */
function resultType(key: string | undefined, what: string, like?: Ty): Ty {
  const m = /^(u?)int(\d+)$/.exec(key ?? "");
  if (m) return INT(Number(m[2]), m[1] === "");
  if (key === "float") return like?.kind === "float" ? orNull(like, false) : FLOAT64;
  if (key === "decimal" && like?.kind === "decimal") return orNull(like, false);
  return refuse(`${what} gives ${key ?? "nothing"} in spec/data/types.json, which the interpreter does not evaluate`);
}

// ---- expressions -----------------------------------------------------------------------

type Row = readonly Value[];
/**
 * `reduced`: what a reduction produced, or what is made of it, where either zero may stand (S3). `loose`: what a var, std, cov or
 * corr produced, or what is made of it: a float the server computes by its own algorithm, held to a tolerance (decision 0041).
 */
interface Col { readonly name: string; readonly ty: Ty; readonly reduced?: boolean; readonly loose?: boolean; readonly approx?: boolean; readonly fastMath?: boolean }
/** An expression, ready to run: on one row, or, when it holds a reduction, on the rows of one group. */
interface Prepared { readonly ty: Ty; readonly reduced?: boolean; readonly approx?: boolean; at(row: Row | null, group: readonly Row[] | null): Value }

/** A relation between verbs. `ranks` is the order: rows with the same rank tie, and null is no order at all. */
interface Rel {
  readonly cols: readonly Col[];
  readonly rows: Row[];
  readonly ranks: number[] | null;
  /** Of a join: its two sides, and the side and the column of the side each of its columns is, for a filter that reads one side. */
  readonly joined?: { readonly sides: readonly [Rel, Rel]; readonly from: readonly (readonly [0 | 1, number])[] };
}

export interface Table {
  readonly columns: readonly { readonly name: string; readonly type: string }[];
  /** Canonical text per cell, NULL as null. */
  readonly rows: readonly (readonly (string | null)[])[];
}

export interface Answer {
  /** `reduced`: a reduction produced the column, so which zero it holds is not specified (S3). `approx`: an approximate reduction (S11). `fastMath`: involves `ln`/`exp` (SIMD fast-math on ClickHouse server, decision 0127). */
  readonly columns: readonly { readonly name: string; readonly type: Ty; readonly reduced: boolean; readonly approx?: boolean; readonly fastMath?: boolean }[];
  readonly rows: readonly Row[];
  /** Null when the result has no order. Otherwise one number per row: equal numbers are rows the order does not separate. */
  readonly ranks: readonly number[] | null;
  readonly unspecified: readonly Unspecified[];
  readonly indeterminate: readonly Indeterminate[];
  /**
   * The results of statistical kernels, which a server computes by its own algorithm: `exact` holds those it gives exactly (0,
   * where a side does not vary), compared exactly, and `rounded` the others, each with the size of the deviations it is compared
   * against, within the statistical tolerance (`compare`). A value in both is compared within the tolerance.
   */
  readonly floats?: { readonly exact: ReadonlySet<number>; readonly rounded: ReadonlyMap<number, number> };
  /** Where the spec says the query fails: the server's error code, and why. No rows then. */
  readonly failure?: { readonly code: number; readonly why: string };
}

/** The query fails, as the spec says it does: the server raises `code`. */
export class Failure extends Error {
  readonly code: number;
  constructor(code: number, why: string) {
    super(why);
    this.code = code;
  }
}

/** Told, as each is evaluated, the operands of a pow. A test uses it to stay clear of what a server is known to get wrong. */
export type Watch = (what: "pow", x: number, y: number) => void;

/** Relative error bound for statistical kernels and arithmetic/comparisons over them (decision 0041, #182). */
export const STATISTIC_TOLERANCE = 2e-15;

class Machine {
  readonly unspecified = new Set<Unspecified>();
  readonly indeterminate = new Set<Indeterminate>();
  /** The results of statistical kernels: those that are exactly the double given, and those that are its nearest (`compare`). */
  readonly floats = { exact: new Set<number>(), rounded: new Map<number, number>() };
  readonly #tables: ReadonlyMap<string, Table>;
  readonly #bindings: ReadonlyMap<string, unknown>;

  readonly #watch: Watch | undefined;
  /** Carry a decimal sum exactly past its type, where S13 lets the query fail: what a server that answers must give. */
  readonly #exact: boolean;
  /** The columns of each side of the join whose condition is being prepared, read one after the other (spec §5.1). */
  #sides: { readonly left: readonly Col[]; readonly right: readonly Col[] } | undefined;

  /** The instant relative times are measured from, in nanoseconds since the epoch: none, and a relative time is not evaluated. */
  readonly #now: bigint | undefined;
  /** The rows a projection is over, which a window reads its partition from (S17). */
  #relation: readonly Row[] | null = null;
  /** Lexical lambda variables bound by arr.map / arr.filter. */
  readonly #vars = new Map<string, { readonly ty: Ty; value: Value }>();

  constructor(tables: ReadonlyMap<string, Table>, bindings: ReadonlyMap<string, unknown>, watch?: Watch, exact = false, now?: bigint) {
    this.#tables = tables;
    this.#bindings = bindings;
    this.#watch = watch;
    this.#exact = exact;
    this.#now = now;
  }

  // ---- S26: an omitted optional parameter removes the criterion that mentions it ----

  #omitted(node: Extract<Node, { kind: "param" }>): boolean {
    return node.optional === true && this.#bindings.get(node.name) === undefined;
  }

  #mentionsOmitted(node: Node): boolean {
    switch (node.kind) {
      case "param": return this.#omitted(node);
      case "unary": case "cast": case "as": return this.#mentionsOmitted(node.arg);
      case "bin": return this.#mentionsOmitted(node.lhs) || this.#mentionsOmitted(node.rhs);
      case "decimalDiv": return this.#mentionsOmitted(node.num) || this.#mentionsOmitted(node.den);
      case "in": return this.#mentionsOmitted(node.arg) || node.values.some((value) => this.#mentionsOmitted(value));
      case "inSubquery": return this.#mentionsOmitted(node.arg);
      case "case": return node.branches.some(([c, v]) => this.#mentionsOmitted(c) || this.#mentionsOmitted(v)) || (node.otherwise !== null && this.#mentionsOmitted(node.otherwise));
      case "at": return this.#mentionsOmitted(node.base) || this.#mentionsOmitted(node.key);
      case "dictGet": return node.keys.some((k) => this.#mentionsOmitted(k)) || (node.default !== undefined && this.#mentionsOmitted(node.default));
      case "lambda": return this.#mentionsOmitted(node.body);
      case "agg": return node.args.some((arg) => this.#mentionsOmitted(arg)) || (node.where !== null && this.#mentionsOmitted(node.where));
      case "builtin": return node.args.some((arg) => this.#mentionsOmitted(arg));
      case "window": return this.#mentionsOmitted(node.body) || node.scope.by.some((key) => this.#mentionsOmitted(key));
      case "shift": return this.#mentionsOmitted(node.arg) || node.by.some((key) => this.#mentionsOmitted(key)) || node.orderBy.some((key) => this.#mentionsOmitted(key.expr));
      default: return false;
    }
  }

  /** Whether an expression is made of a var, std, cov or corr, here or in a column a stage before made (`Col.loose`). */
  #loose(node: Node, cols: readonly Col[]): boolean {
    switch (node.kind) {
      case "col": return cols.find((col) => col.name === node.name)?.loose === true;
      case "unary": case "cast": case "as": return this.#loose(node.arg, cols);
      case "bin": return this.#loose(node.lhs, cols) || this.#loose(node.rhs, cols);
      case "decimalDiv": return this.#loose(node.num, cols) || this.#loose(node.den, cols);
      case "in": return this.#loose(node.arg, cols);
      case "inSubquery": return this.#loose(node.arg, cols);
      case "case": return node.branches.some(([c, v]) => this.#loose(c, cols) || this.#loose(v, cols)) || (node.otherwise !== null && this.#loose(node.otherwise, cols));
      case "at": return this.#loose(node.base, cols) || this.#loose(node.key, cols);
      case "dictGet": return node.keys.some((k) => this.#loose(k, cols)) || (node.default !== undefined && this.#loose(node.default, cols));
      case "lambda": return this.#loose(node.body, cols);
      case "builtin": return node.args.some((arg) => this.#loose(arg, cols));
      case "agg": return /^(var|std|cov|corr|ewm)$/.test(node.kernel) || node.args.some((arg) => this.#loose(arg, cols));
      case "window": return this.#loose(node.body, cols);
      case "shift": return this.#loose(node.arg, cols);
      default: return false;
    }
  }

  /** Whether an expression involves `ln` or `exp` (ClickHouse server SIMD fast-math, decision 0127). */
  #fastMath(node: Node, cols: readonly Col[]): boolean {
    switch (node.kind) {
      case "col": return cols.find((col) => col.name === node.name)?.fastMath === true;
      case "unary": case "cast": case "as": return this.#fastMath(node.arg, cols);
      case "bin": return this.#fastMath(node.lhs, cols) || this.#fastMath(node.rhs, cols);
      case "decimalDiv": return this.#fastMath(node.num, cols) || this.#fastMath(node.den, cols);
      case "in": return this.#fastMath(node.arg, cols);
      case "inSubquery": return this.#fastMath(node.arg, cols);
      case "case": return node.branches.some(([c, v]) => this.#fastMath(c, cols) || this.#fastMath(v, cols)) || (node.otherwise !== null && this.#fastMath(node.otherwise, cols));
      case "at": return this.#fastMath(node.base, cols) || this.#fastMath(node.key, cols);
      case "dictGet": return node.keys.some((k) => this.#fastMath(k, cols)) || (node.default !== undefined && this.#fastMath(node.default, cols));
      case "lambda": return this.#fastMath(node.body, cols);
      case "builtin": return node.name === "ln" || node.name === "exp" || node.args.some((arg) => this.#fastMath(arg, cols));
      case "agg": return node.args.some((arg) => this.#fastMath(arg, cols));
      case "window": return this.#fastMath(node.body, cols);
      case "shift": return this.#fastMath(node.arg, cols);
      default: return false;
    }
  }

  /**
   * Whether a comparison between `a` and `b` involves a rounded statistic whose tolerance band spans `b`
   * (so the server's Float64 statistic could land on either side of the boundary; #182).
   */
  #nearStatistic(a: Exclude<Value, null>, ta: Ty, aLoose: boolean, b: Exclude<Value, null>, tb: Ty, bLoose: boolean): boolean {
    if (!aLoose && !bLoose) return false;
    if (!numeric(ta) || !numeric(tb)) return false;
    const sa = aLoose && ta.kind === "float" ? this.floats.rounded.get(a as number) : undefined;
    const sb = bLoose && tb.kind === "float" ? this.floats.rounded.get(b as number) : undefined;
    if (sa === undefined && sb === undefined) return false;
    const x = toFloat(a, ta)!;
    const y = toFloat(b, tb)!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    return Math.abs(x - y) <= STATISTIC_TOLERANCE * ((sa ?? 0) + (sb ?? 0));
  }

  /** The predicate that is left: a tree of and, or and not over criteria, without the criteria that go. Null when nothing is left. */
  #criteria(node: Node): Node | null {
    if (node.kind === "bin" && (node.op === "AND" || node.op === "OR")) {
      const lhs = this.#criteria(node.lhs);
      const rhs = this.#criteria(node.rhs);
      return lhs && rhs ? { ...node, lhs, rhs } : lhs ?? rhs;
    }
    if (node.kind === "unary" && node.op === "NOT") {
      const arg = this.#criteria(node.arg);
      return arg && { ...node, arg };
    }
    return this.#mentionsOmitted(node) ? null : node;
  }

  // ---- values ---------------------------------------------------------------------

  #bound(node: Extract<Node, { kind: "param" }>, ty: Ty): unknown {
    const value = this.#bindings.get(node.name);
    if (value === undefined || value === null) return refuse(`the parameter ${JSON.stringify(node.name)} is not bound`);
    return node.many ? (value as unknown[]).map((item) => fromBound(item, ty)) : fromBound(value, ty);
  }

  /**
   * -1, 0 or 1 for two values that are not NULL and not NaN, across the types that may stand beside each other.
   * `ordered` is a sort, a min or a max, where an Enum, a UUID and an address have the server's order (S2).
   */
  #compare(a: Exclude<Value, null>, ta: Ty, b: Exclude<Value, null>, tb: Ty, ordered: boolean): number {
    if (numeric(ta) && numeric(tb)) {
      if ((ta.kind === "decimal") !== (tb.kind === "decimal") && (ta.kind === "float" || tb.kind === "float")) refuse("a decimal compared with a float, which does not compile (S27)");
      if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
      const infinite = (x: unknown): number => (x === Infinity ? 1 : x === -Infinity ? -1 : 0);
      if (infinite(a) || infinite(b)) return Math.sign(infinite(a) - infinite(b));
      const [n1, d1] = fraction(a as bigint | number, ta);
      const [n2, d2] = fraction(b as bigint | number, tb);
      return sign(n1 * d2 - n2 * d1);
    }
    if (ta.kind === "date" || ta.kind === "time") {
      if (ta.kind !== tb.kind) refuse("a Date compared with a DateTime, which does not compile (S27)");
      // Two instants, each in ticks of its own precision.
      const digits = BigInt(Math.max(ta.scale, tb.scale));
      return sign((a as bigint) * 10n ** (digits - BigInt(ta.scale)) - (b as bigint) * 10n ** (digits - BigInt(tb.scale)));
    }
    if (ta.kind === "bool") return Number(a) - Number(b);
    if (ta.kind === "uuid" || ta.kind === "ip") {
      if (!ordered) {
        if (ta.kind === "ip" && ta.text !== tb.text) {
          const asV6 = (v: string, ty: Ty): bigint => (ty.text === "IPv4" ? (0xffffn << 32n) | ipNumber(v) : ipNumber(v));
          return asV6(a as string, ta) === asV6(b as string, tb) ? 0 : 1;
        }
        return a === b ? 0 : 1;
      }
      // A UUID by its second eight bytes, then its first eight; an address by its number (S2).
      return ta.kind === "uuid" ? Math.sign(bytewise(uuidKey(a as string), uuidKey(b as string))) : sign(ipNumber(a as string) - ipNumber(b as string));
    }
    // An Enum by the numbers of its labels, which `parseType` lists in that order (S2); it equals by label.
    if (ta.kind === "enum" && tb.kind === "enum") return a === b ? 0 : ordered ? Math.sign(ta.labels.indexOf(a as string) - tb.labels.indexOf(b as string)) : 1;
    // A FixedString beside a String, an Enum, or one of another width, as the server compares them: the shorter padded with zero bytes
    // (S27, decisions 0063 & 0094). The smallest byte is zero, so that is the two compared with their trailing zero bytes left off.
    if ((ta.kind === "string" || ta.kind === "enum") && (tb.kind === "string" || tb.kind === "enum") && ta.text !== tb.text && (ta.text.startsWith("FixedString") || tb.text.startsWith("FixedString"))) {
      const bare = (v: string): string => v.replace(/\0+$/, "");
      return bytewise(bare(a as string), bare(b as string));
    }
    return bytewise(a as string, b as string);
  }

  /** The order sortBy, min, max and quantile use, for two values of one type that are neither NULL nor NaN. */
  #order(a: Exclude<Value, null>, b: Exclude<Value, null>, ty: Ty): number {
    return this.#compare(a, ty, b, ty, true);
  }

  /** What makes two values one value: for a group key, distinct and nunique. Every NaN is one, and -0 is 0 (S5). */
  #identity(v: Value): string {
    const one = canonicalKey(v);
    if (one === null) return "null";
    if (Array.isArray(one)) return `[${one.map((el) => (Array.isArray(el) ? `${this.#identity(el[0])}:${this.#identity(el[1])}` : this.#identity(el))).join(",")}]`;
    return `${typeof one} ${String(one)}`;
  }

  // ---- expressions -----------------------------------------------------------------

  /** `peer` is the type beside a parameter that was written without one (S25). */
  prepare(node: Node, cols: readonly Col[], peer?: Ty): Prepared {
    switch (node.kind) {
      case "col": {
        // A reference taken from one side of a join reads that side of the pair of rows (spec §5.1).
        const sides = this.#sides;
        const at = node.side && sides ? (node.side === "left" ? sides.left.findIndex((col) => col.name === node.name) : sides.right.findIndex((col) => col.name === node.name) + sides.left.length) : node.side ? -1 : cols.findIndex((col) => col.name === node.name);
        if (at < 0 || (node.side === "right" && at < sides!.left.length)) return refuse(`there is no column ${JSON.stringify(node.name)}`);
        return { ty: cols[at]!.ty, reduced: cols[at]!.reduced === true, approx: cols[at]!.approx === true, at: (row) => (row ? row[at]! : refuse(`the column ${JSON.stringify(node.name)} stands outside a reduction`)) };
      }
      case "var": {
        const bound = this.#vars.get(node.name);
        if (!bound) return refuse(`unbound lambda variable ${JSON.stringify(node.name)}`);
        const name = node.name;
        return { ty: bound.ty, at: () => this.#vars.get(name)!.value };
      }
      case "lit": {
        const ty = parseType(node.type);
        const value = fromCanonical(node.value as string | null | readonly (string | null)[], ty);
        return { ty, at: () => value };
      }
      case "param": {
        const ty = node.type !== undefined ? parseType(node.type) : peer ? orNull(peer, false) : refuse(`the parameter ${JSON.stringify(node.name)} has no type`);
        const value = this.#bound(node, ty) as Value;
        return { ty, at: () => value };
      }
      case "relativeTime": {
        // Now minus how far back, in nanoseconds in UTC, and never NULL (§11.3, decision 0068). Before 1677 the query cannot be run.
        if (this.#now === undefined) return refuse("a relative time, with no now to measure it from");
        const value = this.#now - BigInt(node.back.ns);
        if (value < -(1n << 63n)) return refuse("a relative time before the range of DateTime64(9)");
        if (node.date === undefined) return { ty: parseType("DateTime64(9, 'UTC')"), at: () => value };
        // As a date: the first that begins at or after the instant, in days since the epoch (decision 0069). The reference has the
        // calendar of UTC alone: another zone is the server's tz database, which the engine tests pin.
        if (node.date !== "UTC") return refuse(`a date in ${node.date}, whose calendar the reference does not keep`);
        const day = 86_400_000_000_000n;
        const before = value - 1n;
        const days = (before >= 0n ? before / day : -((-before + day - 1n) / day)) + 1n;
        return { ty: parseType("Date32"), at: () => days };
      }
      case "unary": return this.#unary(node, cols);
      case "bin": return this.#binary(node, cols);
      case "cast": {
        const arg = this.prepare(node.arg, cols);
        const target = parseType(node.to);
        if ((arg.ty.kind === "date" || arg.ty.kind === "time") && (target.kind === "date" || target.kind === "time") && arg.ty.text !== target.text) {
          const fromTz = zoneOfTy(arg.ty);
          const toTz = zoneOfTy(target);
          if (arg.ty.kind === "date" && target.kind === "date" && !(arg.ty.text === "Date" && target.text === "Date32")) {
            return refuse(`a cast of ${arg.ty.text} to ${target.text}`);
          }
          if (arg.ty.kind === "time" && target.kind === "date" && (target.text !== "Date32" || fromTz === undefined)) {
            return refuse(`a cast of ${arg.ty.text} to ${target.text}`);
          }
          if (arg.ty.kind === "date" && target.kind === "time" && (toTz === undefined || (!target.text.startsWith("DateTime64") && arg.ty.text !== "Date"))) {
            return refuse(`a cast of ${arg.ty.text} to ${target.text}`);
          }
          if (arg.ty.kind === "time" && target.kind === "time") {
            const from64 = arg.ty.text.startsWith("DateTime64");
            const to64 = target.text.startsWith("DateTime64");
            if ((fromTz !== undefined && toTz === undefined) || (from64 && !to64 && arg.ty.scale > 0) || (from64 && to64 && target.scale < arg.ty.scale)) {
              return refuse(`a cast of ${arg.ty.text} to ${target.text}`);
            }
          }
        }
        const ty = orNull(target, arg.ty.nullable || target.nullable);
        return { ty, reduced: arg.reduced === true, approx: arg.approx === true, at: (row, group) => castValue(arg.at(row, group), arg.ty, target) };
      }
      case "case": {
        // Canonical fillNull pattern: when([[x.isNull(), fill]], x) -> non-nullable when fill is non-nullable.
        const fillNull =
          node.branches.length === 1 &&
          node.otherwise !== null &&
          node.branches[0]![0].kind === "unary" &&
          node.branches[0]![0].op === "IS_NULL" &&
          JSON.stringify(node.branches[0]![0].arg) === JSON.stringify(node.otherwise);
        const isUntypedParam = (n: Node): boolean => n.kind === "param" && n.type === undefined;
        const conds = node.branches.map(([c]) => this.prepare(c, cols));
        const preVals: (ReturnType<typeof this.prepare> | undefined)[] = node.branches.map(([, v]) =>
          isUntypedParam(v) ? undefined : this.prepare(v, cols),
        );
        let otherwise = node.otherwise !== null && !isUntypedParam(node.otherwise) ? this.prepare(node.otherwise, cols) : null;
        const knownTys: Ty[] = [
          ...preVals.filter((v): v is NonNullable<typeof v> => v !== undefined).map((v) => v.ty),
          ...(otherwise ? [otherwise.ty] : []),
        ];
        const peerTy = knownTys.length ? commonBuiltInTyRef(knownTys) : undefined;
        const pairs = node.branches.map(([, v], i) => [
          conds[i]!,
          preVals[i] ?? this.prepare(v, cols, peerTy),
        ] as const);
        if (node.otherwise !== null && isUntypedParam(node.otherwise)) {
          otherwise = this.prepare(node.otherwise, cols, peerTy);
        }
        const allTys = [...pairs.map(([, v]) => v.ty), ...(otherwise ? [otherwise.ty] : [])];
        const baseTy = commonBuiltInTyRef(allTys);
        const resNull = fillNull ? pairs[0]![1].ty.nullable : otherwise === null || otherwise.ty.nullable || pairs.some(([, v]) => v.ty.nullable);
        const reduced = pairs.some(([c, v]) => c.reduced || v.reduced) || otherwise?.reduced === true;
        const approx = pairs.some(([c, v]) => c.approx || v.approx) || otherwise?.approx === true;
        const coerce = (v: Value, from: Ty): Value => (v === null || from.text === baseTy.text ? v : castValue(v, from, baseTy));
        return {
          ty: orNull(baseTy, resNull),
          reduced,
          approx,
          at: (row, group) => {
            for (const [cond, val] of pairs) if (cond.at(row, group) === true) return coerce(val.at(row, group), val.ty);
            return otherwise ? coerce(otherwise.at(row, group), otherwise.ty) : null;
          },
        };
      }
      case "at": {
        const base = this.prepare(node.base, cols);
        if (base.ty.kind !== "map") return refuse(`at() on ${base.ty.text}`);
        const key = this.prepare(node.key, cols, base.ty.key);
        const reduced = base.reduced === true || key.reduced === true;
        return {
          ty: orNull(base.ty.item!, true),
          reduced,
          at: (row, group) => {
            const m = base.at(row, group) as readonly (readonly [Value, Value])[] | null;
            const k = key.at(row, group);
            if (m === null || k === null) return null;
            for (const [ek, ev] of m) if (ek !== null && this.#compare(ek, base.ty.key!, k, key.ty, false) === 0) return ev;
            return null;
          },
        };
      }
      case "decimalDiv": {
        const num = this.prepare(node.num, cols);
        const den = this.prepare(node.den, cols);
        const [ta, tb] = [num.ty, den.ty];
        if (!numeric(ta) || !numeric(tb) || ta.kind === "float" || tb.kind === "float" || (ta.kind !== "decimal" && tb.kind !== "decimal")) return refuse(`a decimal quotient of ${ta.text} and ${tb.text}, which does not compile (S13)`);
        // The places of the dividend, or of the divisor where the dividend is an integer: what `div` writes, and no other scale compiles.
        if (node.scale !== (ta.kind === "decimal" ? ta : tb).scale) return refuse(`a decimal quotient at ${node.scale} places, which its operands do not give`);
        const ty = orNull(decimalOf(node.scale, ta, tb) ?? refuse("a quotient whose places do not fit its digits"));
        const wide = past128(ta, tb);
        return {
          ty,
          reduced: num.reduced === true || den.reduced === true,
          at: (row, group) => {
            const [a, b] = [num.at(row, group), den.at(row, group)];
            return a === null || b === null ? null : this.#quotient(a as bigint, ta.scale, b as bigint, tb.scale, node.scale, node.rounding === "truncate", wide);
          },
        };
      }
      case "in": return this.#in(node, cols);
      case "agg": return this.#reduction(node, cols);
      case "window": return this.#window(node, cols);
      case "shift": return this.#shift(node, cols);
      // A type stated is not converted: the values are the argument's, of the stated type, which a generated case states truly (§5.5).
      case "as": {
        const arg = this.prepare(node.arg, cols);
        const ty = parseType(node.type);
        if (ty.kind !== arg.ty.kind || ty.text !== arg.ty.text) return refuse(`${node.type} stated of ${arg.ty.text}, which only the server could say what it means`);
        return { ...arg, ty };
      }
      case "subquery": {
        const prevSides = this.#sides;
        const prevRelation = this.#relation;
        const savedVars = [...this.#vars.entries()];
        this.#sides = undefined;
        this.#relation = null;
        this.#vars.clear();
        let rel: Rel;
        try {
          rel = this.run(node.plan);
        } finally {
          this.#sides = prevSides;
          this.#relation = prevRelation;
          this.#vars.clear();
          for (const [k, v] of savedVars) this.#vars.set(k, v);
        }
        if (rel.cols.length !== 1) return refuse(`scalar subquery with ${rel.cols.length} columns`);
        const col = rel.cols[0]!;
        if (col.ty.kind === "array" || col.ty.kind === "map") {
          return refuse(`scalar subquery returning ${col.ty.text}`);
        }
        if (rel.rows.length > 1) {
          throw new Failure(125, "Scalar subquery returned more than one row.");
        }
        const value = rel.rows.length === 0 ? null : rel.rows[0]![0]!;
        return {
          ty: orNull(col.ty, true),
          reduced: col.reduced === true,
          approx: col.approx === true,
          at: () => value,
        };
      }
      case "inSubquery": {
        const arg = this.prepare(node.arg, cols);
        const prevSides = this.#sides;
        const prevRelation = this.#relation;
        const savedVars = [...this.#vars.entries()];
        this.#sides = undefined;
        this.#relation = null;
        this.#vars.clear();
        let rel: Rel;
        try {
          rel = this.run(node.plan);
        } finally {
          this.#sides = prevSides;
          this.#relation = prevRelation;
          this.#vars.clear();
          for (const [k, v] of savedVars) this.#vars.set(k, v);
        }
        if (rel.cols.length !== 1) return refuse(`isIn(frame) subquery with ${rel.cols.length} columns`);
        const col = rel.cols[0]!;
        if (col.ty.kind === "array" || col.ty.kind === "map") {
          return refuse(`isIn(frame) over ${col.ty.text}`);
        }
        const itemTy = orNull(col.ty, false);
        const items = rel.rows.map((r) => r[0]!).filter((v) => v !== null);
        return {
          ty: orNull(BOOL, arg.ty.nullable),
          reduced: arg.reduced === true,
          at: (row, group) => {
            const v = arg.at(row, group);
            if (items.length === 0) return false;
            if (v === null) return null;
            if (typeof v === "number" && Number.isNaN(v)) return false;
            return items.some((x) => !(typeof x === "number" && Number.isNaN(x)) && this.#compare(v, arg.ty, x, itemTy, false) === 0);
          },
        };
      }
      case "builtin": return this.#builtin(node, cols);
      default: return refuse(`the reference interpreter does not know the expression ${(node as { kind: string }).kind}`);
    }
  }

  #builtin(node: Extract<Node, { kind: "builtin" }>, cols: readonly Col[]): Prepared {
    if (node.name === "coalesce" || node.name === "greatest" || node.name === "least") {
      const isUntyped = (n: Node): boolean => (n.kind === "param" && n.type === undefined) || (n.kind === "lit" && n.value === null && !n.type);
      const typed = node.args.filter((a) => !isUntyped(a)).map((a) => this.prepare(a, cols));
      if (typed.length === 0) return refuse(`${node.name} without any typed argument`);
      const baseTy = commonBuiltInTyRef(typed.map((p) => p.ty));
      const parts = node.args.map((a) => {
        if (a.kind === "lit" && a.value === null && !a.type) return { ty: orNull(baseTy, true), at: () => null } as Prepared;
        return this.prepare(a, cols, isUntyped(a) ? baseTy : undefined);
      });
      const reduced = parts.some((p) => p.reduced === true);
      const approx = parts.some((p) => p.approx === true);
      if (node.name === "coalesce") {
        const outTy = orNull(baseTy, parts.every((p) => p.ty.nullable));
        return {
          ty: outTy,
          reduced,
          approx,
          at: (row, group) => {
            for (const p of parts) {
              const v = p.at(row, group);
              if (v !== null) return p.ty.text === baseTy.text ? v : castValue(v, p.ty, baseTy);
            }
            return null;
          },
        };
      }
      const outTy = orNull(baseTy, parts.some((p) => p.ty.nullable));
      const wantMin = node.name === "least";
      return {
        ty: outTy,
        reduced,
        approx,
        at: (row, group) => {
          const vals: Exclude<Value, null>[] = [];
          for (const p of parts) {
            const raw = p.at(row, group);
            if (raw === null) return null;
            vals.push((p.ty.text === baseTy.text ? raw : castValue(raw, p.ty, baseTy)) as Exclude<Value, null>);
          }
          if (baseTy.kind === "float" && vals.some((v) => typeof v === "number" && Number.isNaN(v))) return NaN;
          let best = vals[0]!;
          for (let i = 1; i < vals.length; i++) {
            const c = this.#compare(vals[i]!, baseTy, best, baseTy, true);
            if (wantMin ? c < 0 : c > 0) best = vals[i]!;
          }
          return best;
        },
      };
    }
    if (node.name === "str.concatWs") {
      const sepP = this.prepare(node.args[0]!, cols, STRING);
      const parts = node.args.slice(1).map((a) => this.prepare(a, cols, STRING));
      const reduced = sepP.reduced === true || parts.some((p) => p.reduced === true);
      return {
        ty: STRING,
        reduced,
        at: (row, group) => {
          const sep = String(sepP.at(row, group) ?? "");
          const out: string[] = [];
          for (const p of parts) {
            const v = p.at(row, group);
            if (v !== null) out.push(String(v));
          }
          return out.join(sep);
        },
      };
    }
    const hay = this.prepare(node.args[0]!, cols);
    switch (node.name) {
      case "str.len":
      case "str.lower":
      case "str.upper":
      case "str.slice":
      case "str.startsWith":
      case "str.endsWith":
      case "str.contains":
      case "str.icontains":
      case "str.like":
      case "str.ilike":
      case "bytes.len":
      case "bytes.slice": {
        if (hay.ty.kind !== "string") return refuse(`${node.name} of ${hay.ty.text}`);
        const rest = node.args.slice(1).map((a) => this.prepare(a, cols, STRING));
        const reduced = hay.reduced === true || rest.some((r) => r.reduced === true);
        const both = (f: (a: string, b: string) => boolean): Prepared => ({
          ty: orNull(BOOL, hay.ty.nullable || rest[0]!.ty.nullable),
          reduced,
          at: (row, group) => {
            const [a, b] = [hay.at(row, group), rest[0]!.at(row, group)];
            return a === null || b === null ? null : f(a as string, b as string);
          },
        });
        switch (node.name) {
          case "str.len": return { ty: orNull(UINT64, hay.ty.nullable), reduced, at: (row, group) => ((v) => (v === null ? null : BigInt([...(v as string)].length)))(hay.at(row, group)) };
          case "str.lower": return { ty: orNull(STRING, hay.ty.nullable), reduced, at: (row, group) => ((v) => (v === null ? null : (v as string).toLowerCase()))(hay.at(row, group)) };
          case "str.upper": return { ty: orNull(STRING, hay.ty.nullable), reduced, at: (row, group) => ((v) => (v === null ? null : (v as string).toUpperCase()))(hay.at(row, group)) };
          case "str.slice": return {
            ty: orNull(STRING, hay.ty.nullable),
            reduced,
            at: (row, group) => {
              const s = hay.at(row, group);
              if (s === null) return null;
              const start = Number(rest[0]!.at(row, group) as bigint);
              const len = rest[1] ? Number(rest[1].at(row, group) as bigint) : undefined;
              return sliceSeq([...(s as string)], start, len).join("");
            },
          };
          case "str.startsWith": return both((a, b) => a.startsWith(b));
          case "str.endsWith": return both((a, b) => a.endsWith(b));
          case "str.contains": return both((a, b) => a.includes(b));
          case "str.icontains": return both((a, b) => a.toLowerCase().includes(b.toLowerCase()));
          case "str.like": return both((a, b) => likeRegex(b, false).test(a));
          case "str.ilike": return both((a, b) => likeRegex(b, true).test(a));
          case "bytes.len": return { ty: orNull(UINT64, hay.ty.nullable), reduced, at: (row, group) => ((v) => (v === null ? null : BigInt(utf8.encode(v as string).length)))(hay.at(row, group)) };
          case "bytes.slice": return {
            ty: orNull(STRING, hay.ty.nullable),
            reduced,
            at: (row, group) => {
              const s = hay.at(row, group);
              if (s === null) return null;
              const start = Number(rest[0]!.at(row, group) as bigint);
              const len = rest[1] ? Number(rest[1].at(row, group) as bigint) : undefined;
              return utf8Dec.decode(new Uint8Array(sliceSeq(Array.from(utf8.encode(s as string)), start, len)));
            },
          };
        }
      }
      case "arr.len":
        if (hay.ty.kind !== "array") return refuse(`arr.len of ${hay.ty.text}`);
        return { ty: UINT64, reduced: hay.reduced === true, at: (row, group) => BigInt((hay.at(row, group) as readonly Value[]).length) };
      case "arr.at": {
        if (hay.ty.kind !== "array") return refuse(`arr.at of ${hay.ty.text}`);
        const idx = this.prepare(node.args[1]!, cols);
        return {
          ty: orNull(hay.ty.item!, true),
          reduced: hay.reduced === true || idx.reduced === true,
          at: (row, group) => {
            const arr = hay.at(row, group) as readonly Value[];
            const rawIdx = idx.at(row, group);
            if (rawIdx === null) return null;
            const i = Number(rawIdx as bigint);
            if (i === 0) return null;
            const at = i > 0 ? i - 1 : arr.length + i;
            return at >= 0 && at < arr.length ? arr[at]! : null;
          },
        };
      }
      case "arr.sum": {
        if (hay.ty.kind !== "array") return refuse(`arr.sum of ${hay.ty.text}`);
        const item = hay.ty.item!;
        if (item.kind === "bool") {
          return {
            ty: UINT64,
            reduced: hay.reduced === true,
            at: (row, group) => BigInt((hay.at(row, group) as readonly Value[]).filter((v) => v === true).length),
          };
        }
        if (item.kind === "decimal") {
          const wide = parseType(`Decimal(${item.bits > 38 ? 76 : 38}, ${item.scale})`);
          return {
            ty: wide,
            reduced: hay.reduced === true,
            at: (row, group) => (hay.at(row, group) as readonly Value[]).reduce<bigint>((s, v) => (v === null ? s : s + (v as bigint)), 0n),
          };
        }
        if (item.kind === "int") {
          const bits = Math.max(item.bits, 64);
          const outTy = parseType(`${item.signed ? "" : "U"}Int${bits}`);
          return {
            ty: outTy,
            reduced: hay.reduced === true,
            at: (row, group) => (hay.at(row, group) as readonly Value[]).reduce<bigint>((s, v) => (v === null ? s : s + (v as bigint)), 0n),
          };
        }
        if (item.kind === "float") {
          return {
            ty: FLOAT64,
            reduced: hay.reduced === true,
            at: (row, group) => (hay.at(row, group) as readonly Value[]).reduce<number>((s, v) => (v === null ? s : s + (v as number)), 0),
          };
        }
        return refuse(`arr.sum of ${hay.ty.text}`);
      }
      case "arr.contains": {
        if (hay.ty.kind !== "array") return refuse(`arr.contains of ${hay.ty.text}`);
        const val = this.prepare(node.args[1]!, cols, hay.ty.item);
        return {
          ty: BOOL,
          reduced: hay.reduced === true || val.reduced === true,
          at: (row, group) => {
            const arr = hay.at(row, group) as readonly Value[];
            const target = val.at(row, group);
            if (target === null) return arr.some((el) => el === null);
            if (typeof target === "number" && Number.isNaN(target)) return false;
            return arr.some((el) => el !== null && !(typeof el === "number" && Number.isNaN(el)) && this.#compare(el, hay.ty.item!, target, val.ty, false) === 0);
          },
        };
      }
      case "arr.map":
      case "arr.filter":
      case "arr.exists":
      case "arr.all": {
        if (hay.ty.kind !== "array") return refuse(`${node.name} of ${hay.ty.text}`);
        const lam = node.args[1] as Extract<Node, { kind: "lambda" }>;
        const paramName = lam.params[0]!;
        const slot = { ty: hay.ty.item!, value: null as Value };
        const prev = this.#vars.get(paramName);
        this.#vars.set(paramName, slot);
        let body: Prepared;
        try {
          body = this.prepare(lam.body, cols);
        } finally {
          if (prev === undefined) this.#vars.delete(paramName);
          else this.#vars.set(paramName, prev);
        }
        const evalBody = (el: Value, row: Row | null, group: readonly Row[] | null): Value => {
          const saved = this.#vars.get(paramName);
          slot.value = el;
          this.#vars.set(paramName, slot);
          try {
            return body.at(row, group);
          } finally {
            if (saved === undefined) this.#vars.delete(paramName);
            else this.#vars.set(paramName, saved);
          }
        };
        if (node.name === "arr.map") {
          return {
            ty: arrayTy(body.ty),
            reduced: hay.reduced === true || body.reduced === true,
            at: (row, group) => (hay.at(row, group) as readonly Value[]).map((el) => evalBody(el, row, group)),
          };
        }
        if (node.name === "arr.exists") {
          return {
            ty: BOOL,
            reduced: hay.reduced === true || body.reduced === true,
            at: (row, group) => (hay.at(row, group) as readonly Value[]).some((el) => evalBody(el, row, group) === true),
          };
        }
        if (node.name === "arr.all") {
          return {
            ty: BOOL,
            reduced: hay.reduced === true || body.reduced === true,
            at: (row, group) => (hay.at(row, group) as readonly Value[]).every((el) => evalBody(el, row, group) === true),
          };
        }
        return {
          ty: hay.ty,
          reduced: hay.reduced === true || body.reduced === true,
          at: (row, group) => (hay.at(row, group) as readonly Value[]).filter((el) => evalBody(el, row, group) === true),
        };
      }
      case "arr.distinct": {
        if (hay.ty.kind !== "array") return refuse(`arr.distinct of ${hay.ty.text}`);
        return {
          ty: arrayTy(orNull(hay.ty.item!, false)),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const seen = new Set<string>();
            const out: Value[] = [];
            for (const el of hay.at(row, group) as readonly Value[]) {
              if (el === null) continue;
              const id = this.#identity(el);
              if (!seen.has(id)) {
                seen.add(id);
                out.push(el);
              }
            }
            return out;
          },
        };
      }
      case "arr.sort": {
        if (hay.ty.kind !== "array") return refuse(`arr.sort of ${hay.ty.text}`);
        const itemTy = hay.ty.item!;
        const spec: SortKey = { expr: node.args[0]!, dir: node.options.dir === "desc" ? "desc" : "asc", nulls: "last" };
        return {
          ty: hay.ty,
          reduced: hay.reduced === true,
          at: (row, group) => [...(hay.at(row, group) as readonly Value[])].sort((a, b) => this.#sortKey(a, b, spec, itemTy)),
        };
      }
      case "arr.flatten": {
        if (hay.ty.kind !== "array" || hay.ty.item?.kind !== "array") return refuse(`arr.flatten of ${hay.ty.text}`);
        return {
          ty: hay.ty.item,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const out: Value[] = [];
            for (const el of hay.at(row, group) as readonly Value[]) {
              if (Array.isArray(el)) for (const inner of el) out.push(inner as Value);
            }
            return out;
          },
        };
      }
      case "keys":
        if (hay.ty.kind !== "map") return refuse(`keys of ${hay.ty.text}`);
        return {
          ty: arrayTy(orNull(hay.ty.key!, false)),
          reduced: hay.reduced === true,
          at: (row, group) => (hay.at(row, group) as readonly (readonly [Value, Value])[]).map(([k]) => k),
        };
      case "dt.year":
      case "dt.month":
      case "dt.day":
      case "dt.hour":
      case "dt.minute":
      case "dt.second": {
        const partTy = orNull(node.name === "dt.year" ? INT(16, false) : INT(8, false), hay.ty.nullable);
        if (hay.ty.kind === "date") {
          if (node.name === "dt.hour" || node.name === "dt.minute" || node.name === "dt.second") return refuse(`${node.name} of ${hay.ty.text}`);
          if (node.options.tz !== undefined) return refuse(`${node.name} of ${hay.ty.text} with tz`);
          return {
            ty: partTy,
            reduced: hay.reduced === true,
            at: (row, group) => {
              const v = hay.at(row, group);
              if (v === null) return null;
              const { y, m, d } = ymdFromDays(Number(v as bigint));
              return BigInt(node.name === "dt.year" ? y : node.name === "dt.month" ? m : d);
            },
          };
        }
        if (hay.ty.kind !== "time") return refuse(`${node.name} of ${hay.ty.text}`);
        const colTz = zoneOfTy(hay.ty);
        const zoned = node.name !== "dt.minute" && node.name !== "dt.second";
        const tz = node.options.tz ?? colTz ?? (zoned ? refuse(`${node.name} of ${hay.ty.text} without a zone`) : "UTC");
        const per = 10n ** BigInt(hay.ty.scale);
        return {
          ty: partTy,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            const secs = floorDiv(v as bigint, per);
            const w = wallParts(secs, tz);
            switch (node.name) {
              case "dt.year": return BigInt(w.y);
              case "dt.month": return BigInt(w.m);
              case "dt.day": return BigInt(w.d);
              case "dt.hour": return BigInt(w.h);
              case "dt.minute": return BigInt(w.mi);
              default: return BigInt(w.s);
            }
          },
        };
      }
      case "dt.floor": {
        if (hay.ty.kind !== "time" && hay.ty.kind !== "date") return refuse(`dt.floor of ${hay.ty.text}`);
        const step = node.options.every!;
        const mapper = bucketMapper(hay.ty, step, node.options.tz, "left", true);
        return {
          ty: mapper.outTy,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            const out = mapper.directFloor(v as bigint);
            if (!inTimeRange(out, mapper.outTy)) this.indeterminate.add("time-out-of-range");
            return out;
          },
        };
      }
      case "plus":
      case "minus": {
        const len = node.options.length!;
        const dir = node.name === "plus" ? 1n : -1n;
        if (hay.ty.kind === "date") {
          if (len.kind === "fixed" && BigInt(len.ns) % DAY_NS !== 0n) return refuse(`${node.name} of ${hay.ty.text} by ${len.ns}ns`);
          return {
            ty: hay.ty,
            reduced: hay.reduced === true,
            at: (row, group) => {
              const v = hay.at(row, group);
              if (v === null) return null;
              const days = v as bigint;
              let out: bigint;
              if (len.kind === "fixed") {
                out = days + dir * (BigInt(len.ns) / DAY_NS);
              } else {
                const { y, m, d } = ymdFromDays(Number(days));
                const moved = addMonthsYMD(y, m, d, Number(dir) * len.months);
                out = BigInt(daysFromYMD(moved.y, moved.m, moved.d));
              }
              if (!inTimeRange(out, hay.ty)) this.indeterminate.add("time-out-of-range");
              return out;
            },
          };
        }
        if (hay.ty.kind !== "time") return refuse(`${node.name} of ${hay.ty.text}`);
        const colTz = zoneOfTy(hay.ty);
        if (len.kind === "calendar") {
          if (colTz === undefined) return refuse(`${node.name} calendar length on unzoned ${hay.ty.text}`);
          const per = 10n ** BigInt(hay.ty.scale);
          return {
            ty: hay.ty,
            reduced: hay.reduced === true,
            at: (row, group) => {
              const v = hay.at(row, group);
              if (v === null) return null;
              const ticks = v as bigint;
              const secs = floorDiv(ticks, per);
              const sub = ticks - secs * per;
              const w = wallParts(secs, colTz);
              const moved = addMonthsYMD(w.y, w.m, w.d, Number(dir) * len.months);
              const out = wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, colTz, "shift") * per + sub;
              if (!inTimeRange(out, hay.ty)) this.indeterminate.add("time-out-of-range");
              return out;
            },
          };
        }
        const ns = BigInt(len.ns);
        const digits = 9 - /0*$/.exec(len.ns.slice(-9).padStart(9, "0"))![0].length;
        const outScale = Math.max(hay.ty.scale, digits);
        const outTy =
          digits > hay.ty.scale
            ? orNull(parseType(`DateTime64(${outScale}${colTz === undefined ? "" : `, '${colTz}'`})`), hay.ty.nullable)
            : hay.ty;
        const up = 10n ** BigInt(outScale - hay.ty.scale);
        const deltaTicks = dir * (ns / 10n ** BigInt(9 - outScale));
        return {
          ty: outTy,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            const out = (v as bigint) * up + deltaTicks;
            if (!inTimeRange(out, outTy)) this.indeterminate.add("time-out-of-range");
            return out;
          },
        };
      }
      case "lastDayOfMonth":
      case "isEndOfMonth":
      case "startOfQuarter":
      case "startOfMonth":
      case "startOfYear":
      case "startOfWeek":
      case "endOfWeek":
      case "endOfQuarter":
      case "endOfYear": {
        const isBool = node.name === "isEndOfMonth";
        const forceDate32 = node.name === "startOfWeek" || node.name === "endOfWeek" || node.name === "endOfQuarter" || node.name === "endOfYear";
        const dateOutTy = !forceDate32 && hay.ty.kind === "date" && hay.ty.text === "Date" ? parseType("Date") : parseType("Date32");
        const outTy = orNull(isBool ? BOOL : dateOutTy, hay.ty.nullable);
        const daysInMonthRef = (y: number, m: number): number =>
          m === 2 ? ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28) : (m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31);
        const evalYmd = (ymd: { readonly y: number; readonly m: number; readonly d: number }): boolean | bigint => {
          if (isBool) return ymd.d === daysInMonthRef(ymd.y, ymd.m);
          let out: bigint;
          if (node.name === "startOfWeek" || node.name === "endOfWeek") {
            const { isoDow } = isoWeekInfo(ymd.y, ymd.m, ymd.d);
            out = node.name === "startOfWeek"
              ? BigInt(daysFromYMD(ymd.y, ymd.m, ymd.d)) - BigInt(isoDow - 1)
              : BigInt(daysFromYMD(ymd.y, ymd.m, ymd.d)) + BigInt(7 - isoDow);
          } else {
            let targetMonth = ymd.m;
            let targetDay = 1;
            if (node.name === "lastDayOfMonth") {
              targetDay = daysInMonthRef(ymd.y, ymd.m);
            } else if (node.name === "startOfQuarter") {
              targetMonth = Math.floor((ymd.m - 1) / 3) * 3 + 1;
            } else if (node.name === "startOfYear") {
              targetMonth = 1;
            } else if (node.name === "endOfQuarter") {
              const q = Math.floor((ymd.m - 1) / 3);
              targetMonth = q * 3 + 3;
              targetDay = q === 1 || q === 2 ? 30 : 31;
            } else if (node.name === "endOfYear") {
              targetMonth = 12;
              targetDay = 31;
            }
            out = BigInt(daysFromYMD(ymd.y, targetMonth, targetDay));
          }
          if (!inTimeRange(out, dateOutTy)) this.indeterminate.add("time-out-of-range");
          return out;
        };
        if (hay.ty.kind === "date") {
          if (node.options.tz !== undefined) return refuse(`${node.name} of ${hay.ty.text} with tz`);
          return {
            ty: outTy,
            reduced: hay.reduced === true,
            at: (row, group) => {
              const v = hay.at(row, group);
              if (v === null) return null;
              return evalYmd(ymdFromDays(Number(v as bigint)));
            },
          };
        }
        if (hay.ty.kind !== "time") return refuse(`${node.name} of ${hay.ty.text}`);
        const colTz = zoneOfTy(hay.ty);
        const tz = node.options.tz ?? colTz ?? refuse(`${node.name} of ${hay.ty.text} without a zone`);
        const per = 10n ** BigInt(hay.ty.scale);
        return {
          ty: outTy,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            return evalYmd(wallParts(floorDiv(v as bigint, per), tz));
          },
        };
      }
      case "addMonths":
      case "addYears":
      case "addDays":
      case "addWeeks": {
        const isMonths = node.name === "addMonths" || node.name === "addYears";
        const monthScale = node.name === "addYears" ? 12 : 1;
        const dayScale = node.name === "addWeeks" ? 7n : 1n;
        const offset = this.prepare(node.args[1]!, cols, INT(64, true));
        if (offset.ty.kind !== "int" || offset.ty.bits > 64) return refuse(`${node.name} offset of ${offset.ty.text}`);
        const outTy = orNull(hay.ty, hay.ty.nullable || offset.ty.nullable);
        const reduced = hay.reduced === true || offset.reduced === true;
        if (hay.ty.kind === "date") {
          if (node.options.tz !== undefined) return refuse(`${node.name} of ${hay.ty.text} with tz`);
          return {
            ty: outTy,
            reduced,
            at: (row, group) => {
              const [v, nVal] = [hay.at(row, group), offset.at(row, group)];
              if (v === null || nVal === null) return null;
              const delta = nVal as bigint;
              let out: bigint;
              if (!isMonths) {
                out = (v as bigint) + delta * dayScale;
              } else {
                const { y, m, d } = ymdFromDays(Number(v as bigint));
                const moved = addMonthsYMD(y, m, d, Number(delta) * monthScale);
                out = BigInt(daysFromYMD(moved.y, moved.m, moved.d));
              }
              if (!inTimeRange(out, hay.ty)) this.indeterminate.add("time-out-of-range");
              return out;
            },
          };
        }
        if (hay.ty.kind !== "time") return refuse(`${node.name} of ${hay.ty.text}`);
        const tz = node.options.tz ?? zoneOfTy(hay.ty);
        if (tz === undefined) return refuse(`${node.name} on unzoned ${hay.ty.text}`);
        const per = 10n ** BigInt(hay.ty.scale);
        return {
          ty: outTy,
          reduced,
          at: (row, group) => {
            const [v, nVal] = [hay.at(row, group), offset.at(row, group)];
            if (v === null || nVal === null) return null;
            const ticks = v as bigint;
            const secs = floorDiv(ticks, per);
            const sub = ticks - secs * per;
            const w = wallParts(secs, tz);
            const moved = isMonths
              ? addMonthsYMD(w.y, w.m, w.d, Number(nVal as bigint) * monthScale)
              : ymdFromDays(Number(BigInt(daysFromYMD(w.y, w.m, w.d)) + (nVal as bigint) * dayScale));
            const out = wallToUtc({ ...moved, h: w.h, mi: w.mi, s: w.s }, tz, "shift") * per + sub;
            if (!inTimeRange(out, hay.ty)) this.indeterminate.add("time-out-of-range");
            return out;
          },
        };
      }
      case "str.concat": {
        if (hay.ty.kind !== "string") return refuse(`str.concat of ${hay.ty.text}`);
        const rest = node.args.slice(1).map((a) => this.prepare(a, cols));
        if (rest.some((r) => r.ty.kind !== "string")) return refuse(`str.concat of non-string`);
        const reduced = hay.reduced === true || rest.some((r) => r.reduced === true);
        const nulls = hay.ty.nullable || rest.some((r) => r.ty.nullable);
        return {
          ty: orNull(STRING, nulls),
          reduced,
          at: (row, group) => {
            const first = hay.at(row, group);
            if (first === null) return null;
            let out = first as string;
            for (const part of rest) {
              const v = part.at(row, group);
              if (v === null) return null;
              out += v as string;
            }
            return out;
          },
        };
      }
      case "dt.diff": {
        const other = this.prepare(node.args[1]!, cols, hay.ty);
        const unit = node.options.unit!;
        const reduced = hay.reduced === true || other.reduced === true;
        const nulls = hay.ty.nullable || other.ty.nullable;
        const isCal = unit === "mo" || unit === "q" || unit === "y";
        if (hay.ty.kind === "date") {
          if (other.ty.kind !== "date") return refuse(`dt.diff of ${hay.ty.text} and ${other.ty.text}`);
          if (node.options.tz !== undefined) return refuse(`dt.diff of ${hay.ty.text} with tz`);
          if (isCal) {
            return {
              ty: orNull(FLOAT64, nulls),
              reduced,
              at: (row, group) => {
                const [a, b] = [hay.at(row, group), other.at(row, group)];
                if (a === null || b === null) return null;
                const wa = ymdFromDays(Number(a as bigint));
                const wb = ymdFromDays(Number(b as bigint));
                return unit === "mo"
                  ? (wa.y * 12 + wa.m) - (wb.y * 12 + wb.m)
                  : unit === "q"
                    ? (wa.y * 4 + Math.floor((wa.m - 1) / 3)) - (wb.y * 4 + Math.floor((wb.m - 1) / 3))
                    : wa.y - wb.y;
              },
            };
          }
          const div = unit === "w" ? 7 : 1;
          return {
            ty: orNull(FLOAT64, nulls),
            reduced,
            at: (row, group) => {
              const [a, b] = [hay.at(row, group), other.at(row, group)];
              if (a === null || b === null) return null;
              return Number((a as bigint) - (b as bigint)) / div;
            },
          };
        }
        if (hay.ty.kind !== "time" || other.ty.kind !== "time") return refuse(`dt.diff of ${hay.ty.text} and ${other.ty.text}`);
        if (isCal) {
          const zA = zoneOfTy(hay.ty);
          const zB = zoneOfTy(other.ty);
          const tz = node.options.tz ?? (zA !== undefined && zA === zB ? zA : undefined);
          if (tz === undefined) return refuse(`dt.diff(${unit}) without matching or explicit time zone`);
          const perA = 10n ** BigInt(hay.ty.scale);
          const perB = 10n ** BigInt(other.ty.scale);
          return {
            ty: orNull(FLOAT64, nulls),
            reduced,
            at: (row, group) => {
              const [a, b] = [hay.at(row, group), other.at(row, group)];
              if (a === null || b === null) return null;
              const wa = wallParts(floorDiv(a as bigint, perA), tz);
              const wb = wallParts(floorDiv(b as bigint, perB), tz);
              return unit === "mo"
                ? (wa.y * 12 + wa.m) - (wb.y * 12 + wb.m)
                : unit === "q"
                  ? (wa.y * 4 + Math.floor((wa.m - 1) / 3)) - (wb.y * 4 + Math.floor((wb.m - 1) / 3))
                  : wa.y - wb.y;
            },
          };
        }
        if (node.options.tz !== undefined) return refuse(`dt.diff(${unit}) with tz`);
        const mulA = 10n ** BigInt(9 - hay.ty.scale);
        const mulB = 10n ** BigInt(9 - other.ty.scale);
        const UNIT_NS: Record<string, number> = { ns: 1, us: 1e3, ms: 1e6, s: 1e9, m: 6e10, h: 3.6e12, d: 8.64e13, w: 6.048e14 };
        const div = UNIT_NS[unit]!;
        return {
          ty: orNull(FLOAT64, nulls),
          reduced,
          at: (row, group) => {
            const [a, b] = [hay.at(row, group), other.at(row, group)];
            if (a === null || b === null) return null;
            const deltaNs = (a as bigint) * mulA - (b as bigint) * mulB;
            return Number(deltaNs) / div;
          },
        };
      }
      case "round": {
        if (!numeric(hay.ty)) return refuse(`round of ${hay.ty.text}`);
        const d = node.options.decimals ?? 0;
        const roundHalfEvenBig = (v: bigint, step: bigint): bigint => {
          const neg = v < 0n;
          const a = neg ? -v : v;
          const q = a / step;
          const r = a % step;
          const twoR = r * 2n;
          const up = twoR > step || (twoR === step && (q & 1n) === 1n);
          const out = (up ? q + 1n : q) * step;
          return neg ? -out : out;
        };
        const roundHalfEvenNum = (v: number): number => {
          if (!Number.isFinite(v)) return v;
          const scale = 10 ** Math.abs(d);
          const scaled = d >= 0 ? v * scale : v / scale;
          if (!Number.isFinite(scaled)) return v;
          const fl = Math.floor(scaled);
          const diff = scaled - fl;
          let rounded = diff > 0.5 ? fl + 1 : diff < 0.5 ? fl : fl % 2 === 0 ? fl : fl + 1;
          if (rounded === 0 && v < 0) rounded = -0;
          const res = d >= 0 ? rounded / scale : rounded * scale;
          return hay.ty.bits === 32 ? Math.fround(res) : res;
        };
        return {
          ty: hay.ty,
          reduced: hay.reduced === true,
          approx: hay.approx === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            if (hay.ty.kind === "float") return roundHalfEvenNum(v as number);
            const drop = (hay.ty.kind === "decimal" ? hay.ty.scale : 0) - d;
            if (drop <= 0) return v;
            const rounded = roundHalfEvenBig(v as bigint, 10n ** BigInt(drop));
            return hay.ty.kind === "int" ? wrap(rounded, hay.ty) : rounded;
          },
        };
      }
      case "str.replace": {
        if (hay.ty.kind !== "string") return refuse(`str.replace of ${hay.ty.text}`);
        const find = this.prepare(node.args[1]!, cols);
        const rep = this.prepare(node.args[2]!, cols);
        if (find.ty.kind !== "string" || rep.ty.kind !== "string") return refuse("str.replace with non-string");
        return {
          ty: orNull(STRING, hay.ty.nullable || find.ty.nullable || rep.ty.nullable),
          reduced: hay.reduced === true || find.reduced === true || rep.reduced === true,
          at: (row, group) => {
            const [s, f, r] = [hay.at(row, group), find.at(row, group), rep.at(row, group)];
            if (s === null || f === null || r === null) return null;
            return (f as string) === "" ? s : (s as string).replaceAll(f as string, () => r as string);
          },
        };
      }
      case "str.trim":
      case "str.trimLeft":
      case "str.trimRight": {
        if (hay.ty.kind !== "string") return refuse(`${node.name} of ${hay.ty.text}`);
        const re = node.name === "str.trim" ? /^ +| +$/g : node.name === "str.trimLeft" ? /^ +/g : / +$/g;
        return {
          ty: orNull(STRING, hay.ty.nullable),
          reduced: hay.reduced === true,
          at: (row, group) => ((v) => (v === null ? null : (v as string).replace(re, "")))(hay.at(row, group)),
        };
      }
      case "str.split": {
        if (hay.ty.kind !== "string") return refuse(`str.split of ${hay.ty.text}`);
        const sep = this.prepare(node.args[1]!, cols);
        if (sep.ty.kind !== "string") return refuse(`str.split with ${sep.ty.text}`);
        return {
          ty: arrayTy(STRING),
          reduced: hay.reduced === true || sep.reduced === true,
          at: (row, group) => {
            const [s, d] = [hay.at(row, group), sep.at(row, group)];
            if (s === null || d === null) return [];
            const delim = d as string;
            if (delim === "") {
              return Array.from(new TextEncoder().encode(s as string), (b) => (b < 128 ? String.fromCharCode(b) : "\ufffd"));
            }
            return (s as string).split(delim);
          },
        };
      }
      case "str.match":
      case "str.extract": {
        if (hay.ty.kind !== "string") return refuse(`${node.name} of ${hay.ty.text}`);
        const pat = this.prepare(node.args[1]!, cols);
        if (pat.ty.kind !== "string") return refuse(`${node.name} with ${pat.ty.text}`);
        const isMatch = node.name === "str.match";
        return {
          ty: orNull(isMatch ? BOOL : STRING, hay.ty.nullable || pat.ty.nullable),
          reduced: hay.reduced === true || pat.reduced === true,
          at: (row, group) => {
            const [s, p] = [hay.at(row, group), pat.at(row, group)];
            if (s === null || p === null) return null;
            const re = new RegExp(p as string, "su");
            if (isMatch) return re.test(s as string);
            const m = re.exec(s as string);
            if (!m) return "";
            return m.length > 1 ? (m[1] ?? "") : m[0]!;
          },
        };
      }
      case "str.replaceRegex": {
        if (hay.ty.kind !== "string") return refuse(`str.replaceRegex of ${hay.ty.text}`);
        const pat = this.prepare(node.args[1]!, cols);
        const rep = this.prepare(node.args[2]!, cols);
        if (pat.ty.kind !== "string" || rep.ty.kind !== "string") return refuse("str.replaceRegex with non-string");
        return {
          ty: orNull(STRING, hay.ty.nullable || pat.ty.nullable || rep.ty.nullable),
          reduced: hay.reduced === true || pat.reduced === true || rep.reduced === true,
          at: (row, group) => {
            const [s, p, r] = [hay.at(row, group), pat.at(row, group), rep.at(row, group)];
            if (s === null || p === null || r === null) return null;
            const pattern = p as string;
            if (pattern === "") return s as string;
            let re: RegExp;
            try {
              re = new RegExp(pattern, "gsu");
            } catch {
              throw new Failure(36, `Invalid regular expression in str.replaceRegex: ${JSON.stringify(pattern)}`);
            }
            const groups = new RegExp(`(?:${pattern})|`, "su").exec("")!.length - 1;
            const repText = r as string;
            const parts: Array<string | number> = [];
            let buf = "";
            for (let i = 0; i < repText.length; i++) {
              const ch = repText[i]!;
              if (ch !== "\\") {
                buf += ch;
                continue;
              }
              if (i + 1 >= repText.length) {
                buf += "\\";
                break;
              }
              const next = repText[++i]!;
              if (next >= "0" && next <= "9") {
                const idx = next.charCodeAt(0) - 48;
                if (idx > groups) {
                  throw new Failure(36, `Substitution '\\${idx}' in replacement argument is invalid, regexp has only ${groups} capturing groups`);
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
            return (s as string).replace(re, (...args) => {
              let out = "";
              for (const part of parts) out += typeof part === "number" ? String(args[part] ?? "") : part;
              return out;
            });
          },
        };
      }
      case "str.padLeft":
      case "str.padRight": {
        if (hay.ty.kind !== "string") return refuse(`${node.name} of ${hay.ty.text}`);
        const lenP = this.prepare(node.args[1]!, cols);
        const padP = node.args[2] ? this.prepare(node.args[2]!, cols) : null;
        const left = node.name === "str.padLeft";
        return {
          ty: orNull(STRING, hay.ty.nullable),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const s = hay.at(row, group);
            if (s === null) return null;
            const len = Number(lenP.at(row, group) as bigint);
            const padStr = padP ? (padP.at(row, group) as string) : " ";
            const chars = [...(s as string)];
            if (chars.length >= len) return chars.slice(0, len).join("");
            const padChars = [...padStr];
            if (padChars.length === 0) return s;
            const need = len - chars.length;
            let fill = "";
            for (let k = 0; k < need; k++) fill += padChars[k % padChars.length]!;
            return left ? `${fill}${s}` : `${s}${fill}`;
          },
        };
      }
      case "str.position": {
        if (hay.ty.kind !== "string") return refuse(`str.position of ${hay.ty.text}`);
        const needle = this.prepare(node.args[1]!, cols);
        if (needle.ty.kind !== "string") return refuse(`str.position with ${needle.ty.text}`);
        return {
          ty: orNull(UINT64, hay.ty.nullable || needle.ty.nullable),
          reduced: hay.reduced === true || needle.reduced === true,
          at: (row, group) => {
            const [s, n] = [hay.at(row, group), needle.at(row, group)];
            if (s === null || n === null) return null;
            const text = s as string;
            const sub = n as string;
            if (sub === "") return 1n;
            const idx = text.indexOf(sub);
            return idx === -1 ? 0n : BigInt([...text.slice(0, idx)].length + 1);
          },
        };
      }
      case "dt.floorDate": {
        if (hay.ty.kind !== "date") return refuse(`dt.floorDate of ${hay.ty.text}`);
        const step = node.options.every!;
        return {
          ty: hay.ty,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            let out: bigint;
            if (step.kind === "fixed") {
              const stepDays = BigInt(step.ns) / 86_400_000_000_000n;
              out = floorDiv(v as bigint, stepDays) * stepDays;
            } else {
              const { y, m } = ymdFromDays(Number(v as bigint));
              const months = (y - 1970) * 12 + (m - 1);
              const snapped = months - (((months % step.months) + step.months) % step.months);
              const target = addMonthsYMD(1970, 1, 1, snapped);
              out = BigInt(daysFromYMD(target.y, target.m, 1));
            }
            if (!inTimeRange(out, hay.ty)) this.indeterminate.add("time-out-of-range");
            return out;
          },
        };
      }
      case "dt.dayOfWeek":
      case "dt.week":
      case "dt.quarter": {
        const partTy = orNull(INT(8, false), hay.ty.nullable);
        if (hay.ty.kind === "date") {
          if (node.options.tz !== undefined) return refuse(`${node.name} of ${hay.ty.text} with tz`);
          return {
            ty: partTy,
            reduced: hay.reduced === true,
            at: (row, group) => {
              const v = hay.at(row, group);
              if (v === null) return null;
              const { y, m, d } = ymdFromDays(Number(v as bigint));
              if (node.name === "dt.quarter") return BigInt(Math.floor((m - 1) / 3) + 1);
              const info = isoWeekInfo(y, m, d);
              return BigInt(node.name === "dt.dayOfWeek" ? info.isoDow : info.isoWeek);
            },
          };
        }
        if (hay.ty.kind !== "time") return refuse(`${node.name} of ${hay.ty.text}`);
        const colTz = /\((?:'([^']*)'|\d+, '([^']*)')\)$/.exec(hay.ty.text);
        const tz = node.options.tz ?? colTz?.[1] ?? colTz?.[2] ?? refuse(`${node.name} of ${hay.ty.text} without a zone`);
        const per = 10n ** BigInt(hay.ty.scale);
        return {
          ty: partTy,
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            const { y, m, d } = wallParts(floorDiv(v as bigint, per), tz);
            if (node.name === "dt.quarter") return BigInt(Math.floor((m - 1) / 3) + 1);
            const info = isoWeekInfo(y, m, d);
            return BigInt(node.name === "dt.dayOfWeek" ? info.isoDow : info.isoWeek);
          },
        };
      }
      case "dt.format": {
        const pat = this.prepare(node.args[1]!, cols);
        if (pat.ty.kind !== "string") return refuse(`dt.format pattern of ${pat.ty.text}`);
        if (hay.ty.kind === "date") {
          if (node.options.tz !== undefined) return refuse(`dt.format of ${hay.ty.text} with tz`);
          return {
            ty: orNull(STRING, hay.ty.nullable || pat.ty.nullable),
            reduced: hay.reduced === true || pat.reduced === true,
            at: (row, group) => {
              const [v, p] = [hay.at(row, group), pat.at(row, group)];
              if (v === null || p === null) return null;
              const { y, m, d } = ymdFromDays(Number(v as bigint));
              return formatDateTimeRef(p as string, { y, m, d, h: 0, mi: 0, s: 0 }, 0n, "UTC");
            },
          };
        }
        if (hay.ty.kind !== "time") return refuse(`dt.format of ${hay.ty.text}`);
        const colTz = /\((?:'([^']*)'|\d+, '([^']*)')\)$/.exec(hay.ty.text);
        const tz = node.options.tz ?? colTz?.[1] ?? colTz?.[2] ?? refuse(`dt.format of ${hay.ty.text} without a zone`);
        const per = 10n ** BigInt(hay.ty.scale);
        const nsMul = 10n ** BigInt(9 - hay.ty.scale);
        return {
          ty: orNull(STRING, hay.ty.nullable || pat.ty.nullable),
          reduced: hay.reduced === true || pat.reduced === true,
          at: (row, group) => {
            const [v, p] = [hay.at(row, group), pat.at(row, group)];
            if (v === null || p === null) return null;
            const ticks = v as bigint;
            const secs = floorDiv(ticks, per);
            const subNs = (ticks - secs * per) * nsMul;
            return formatDateTimeRef(p as string, wallParts(secs, tz), subNs, tz);
          },
        };
      }
      case "dt.parse": {
        if (hay.ty.kind !== "string") return refuse(`dt.parse of ${hay.ty.text}`);
        const target = parseType(node.options.type ?? "DateTime64(3, 'UTC')");
        const colTz = /\((?:'([^']*)'|\d+, '([^']*)')\)$/.exec(target.text);
        const tz = node.options.tz ?? colTz?.[1] ?? colTz?.[2] ?? "UTC";
        return {
          ty: orNull(target, true),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const s = hay.at(row, group);
            if (s === null) return null;
            return parseDateTimeRef(s as string, target, tz, node.options.format);
          },
        };
      }
      case "dt.toUnixTimestamp": {
        if (hay.ty.kind !== "date" && hay.ty.kind !== "time") return refuse(`dt.toUnixTimestamp of ${hay.ty.text}`);
        const unit = (node.options.unit ?? "s") as "s" | "ms" | "us" | "ns";
        const targetScale = unit === "s" ? 0 : unit === "ms" ? 3 : unit === "us" ? 6 : 9;
        return {
          ty: orNull(INT(64, true), hay.ty.nullable),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            if (hay.ty.kind === "date") return (v as bigint) * 86_400n * 10n ** BigInt(targetScale);
            const prec = hay.ty.scale;
            return targetScale >= prec ? (v as bigint) * 10n ** BigInt(targetScale - prec) : (v as bigint) / 10n ** BigInt(prec - targetScale);
          },
        };
      }
      case "floor":
      case "ceil": {
        if (!numeric(hay.ty)) return refuse(`${node.name} of ${hay.ty.text}`);
        const isFloor = node.name === "floor";
        const unit = hay.ty.kind === "decimal" ? 10n ** BigInt(hay.ty.scale) : 1n;
        return {
          ty: hay.ty,
          reduced: hay.reduced === true,
          approx: hay.approx === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            if (hay.ty.kind === "int") return v;
            if (hay.ty.kind === "float") return isFloor ? Math.floor(v as number) : Math.ceil(v as number);
            if (unit === 1n) return v;
            const x = v as bigint;
            const q = x / unit;
            const r = x % unit;
            return isFloor ? (r < 0n ? (q - 1n) * unit : q * unit) : (r > 0n ? (q + 1n) * unit : q * unit);
          },
        };
      }
      case "sign": {
        if (!numeric(hay.ty)) return refuse(`sign of ${hay.ty.text}`);
        return {
          ty: orNull(INT(8, true), hay.ty.nullable),
          reduced: hay.reduced === true,
          approx: hay.approx === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            if (typeof v === "bigint") return v > 0n ? 1n : v < 0n ? -1n : 0n;
            const x = v as number;
            return Number.isNaN(x) || x > 0 ? 1n : x < 0 ? -1n : 0n;
          },
        };
      }
      case "ln":
      case "log2":
      case "log10":
      case "exp":
      case "sqrt":
      case "erf":
      case "erfc": {
        if (!numeric(hay.ty)) return refuse(`${node.name} of ${hay.ty.text}`);
        const fn =
          node.name === "ln" ? Math.log
          : node.name === "log2" ? Math.log2
          : node.name === "log10" ? Math.log10
          : node.name === "exp" ? Math.exp
          : node.name === "sqrt" ? Math.sqrt
          : node.name === "erf" ? (x: number) => calerf(x, 0)
          : (x: number) => calerf(x, 1);
        return {
          ty: orNull(FLOAT64, hay.ty.nullable),
          reduced: hay.reduced === true,
          approx: hay.approx === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            return fn(toFloat(v, hay.ty)!);
          },
        };
      }
      case "str.replaceOne": {
        if (hay.ty.kind !== "string") return refuse(`str.replaceOne of ${hay.ty.text}`);
        const find = this.prepare(node.args[1]!, cols);
        const rep = this.prepare(node.args[2]!, cols);
        if (find.ty.kind !== "string" || rep.ty.kind !== "string") return refuse("str.replaceOne with non-string");
        return {
          ty: orNull(STRING, hay.ty.nullable || find.ty.nullable || rep.ty.nullable),
          reduced: hay.reduced === true || find.reduced === true || rep.reduced === true,
          at: (row, group) => {
            const [s, f, r] = [hay.at(row, group), find.at(row, group), rep.at(row, group)];
            if (s === null || f === null || r === null) return null;
            return (f as string) === "" ? s : (s as string).replace(f as string, () => r as string);
          },
        };
      }
      case "str.extractAll": {
        if (hay.ty.kind !== "string") return refuse(`str.extractAll of ${hay.ty.text}`);
        const pat = this.prepare(node.args[1]!, cols);
        if (pat.ty.kind !== "string") return refuse(`str.extractAll with ${pat.ty.text}`);
        return {
          ty: arrayTy(STRING),
          reduced: hay.reduced === true || pat.reduced === true,
          at: (row, group) => {
            const [s, p] = [hay.at(row, group), pat.at(row, group)];
            if (s === null || p === null || (p as string) === "") return [];
            const re = new RegExp(p as string, "gsu");
            const out: string[] = [];
            for (const m of (s as string).matchAll(re)) {
              out.push(m.length > 1 ? (m[1] ?? "") : m[0]!);
            }
            return out;
          },
        };
      }
      case "arr.join": {
        if (hay.ty.kind !== "array") return refuse(`arr.join of ${hay.ty.text}`);
        const sep = node.args[1] ? this.prepare(node.args[1], cols) : null;
        return {
          ty: orNull(STRING, hay.ty.nullable || sep?.ty.nullable === true),
          reduced: hay.reduced === true || sep?.reduced === true,
          at: (row, group) => {
            const arr = hay.at(row, group) as readonly Value[] | null;
            const d = sep ? sep.at(row, group) : "";
            if (arr === null || d === null) return null;
            const parts: string[] = [];
            for (const el of arr) {
              if (el === null) continue;
              parts.push(typeof el === "boolean" ? (el ? "true" : "false") : String(el));
            }
            return parts.join(d as string);
          },
        };
      }
      case "arr.reverse": {
        if (hay.ty.kind !== "array") return refuse(`arr.reverse of ${hay.ty.text}`);
        return {
          ty: hay.ty,
          reduced: hay.reduced === true,
          at: (row, group) => [...(hay.at(row, group) as readonly Value[])].reverse(),
        };
      }
      case "arr.slice": {
        if (hay.ty.kind !== "array") return refuse(`arr.slice of ${hay.ty.text}`);
        const offP = this.prepare(node.args[1]!, cols);
        const lenP = node.args[2] ? this.prepare(node.args[2], cols) : null;
        return {
          ty: hay.ty,
          reduced: hay.reduced === true || offP.reduced === true || lenP?.reduced === true,
          at: (row, group) => {
            const arr = hay.at(row, group) as readonly Value[];
            const rawOff = offP.at(row, group);
            const off = rawOff === null ? 1 : Number(rawOff as bigint);
            const rawLen = lenP ? lenP.at(row, group) : null;
            const len = rawLen === null ? undefined : Number(rawLen as bigint);
            if (off === 0) return [];
            const from = off > 0 ? off - 1 : arr.length + off;
            if (from < 0 || from >= arr.length) return [];
            if (len === undefined) return arr.slice(from);
            if (len === 0) return [];
            if (len < 0) {
              const end = arr.length + len;
              return end <= from ? [] : arr.slice(from, end);
            }
            return arr.slice(from, from + len);
          },
        };
      }
      case "arr.indexOf": {
        if (hay.ty.kind !== "array") return refuse(`arr.indexOf of ${hay.ty.text}`);
        const val = this.prepare(node.args[1]!, cols, hay.ty.item);
        return {
          ty: UINT64,
          reduced: hay.reduced === true || val.reduced === true,
          at: (row, group) => {
            const arr = hay.at(row, group) as readonly Value[];
            const target = val.at(row, group);
            if (target === null) {
              const idx = arr.findIndex((el) => el === null);
              return idx < 0 ? 0n : BigInt(idx + 1);
            }
            if (typeof target === "number" && Number.isNaN(target)) return 0n;
            for (let idx = 0; idx < arr.length; idx++) {
              const el = arr[idx]!;
              if (el !== null && !(typeof el === "number" && Number.isNaN(el)) && this.#compare(el, hay.ty.item!, target, val.ty, false) === 0) {
                return BigInt(idx + 1);
              }
            }
            return 0n;
          },
        };
      }
      case "arr.min":
      case "arr.max": {
        if (hay.ty.kind !== "array") return refuse(`${node.name} of ${hay.ty.text}`);
        const itemTy = hay.ty.item!;
        const wantMax = node.name === "arr.max";
        return {
          ty: orNull(itemTy, true),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const arr = (hay.at(row, group) as readonly Value[]).filter((el): el is Exclude<Value, null> => el !== null);
            if (!arr.length) return null;
            const nonNan = itemTy.kind === "float" ? arr.filter((el) => !(typeof el === "number" && Number.isNaN(el))) : arr;
            if (!nonNan.length) return NaN;
            let best = nonNan[0]!;
            for (let idx = 1; idx < nonNan.length; idx++) {
              const c = this.#order(nonNan[idx]!, best, itemTy);
              if (wantMax ? c > 0 : c < 0) best = nonNan[idx]!;
            }
            return best;
          },
        };
      }
      case "map.values":
        if (hay.ty.kind !== "map") return refuse(`map.values of ${hay.ty.text}`);
        return {
          ty: arrayTy(hay.ty.item!),
          reduced: hay.reduced === true,
          at: (row, group) => (hay.at(row, group) as readonly (readonly [Value, Value])[]).map(([, v]) => v),
        };
      case "map.contains": {
        if (hay.ty.kind !== "map") return refuse(`map.contains of ${hay.ty.text}`);
        const key = this.prepare(node.args[1]!, cols, hay.ty.key);
        return {
          ty: orNull(BOOL, hay.ty.nullable || key.ty.nullable),
          reduced: hay.reduced === true || key.reduced === true,
          at: (row, group) => {
            const m = hay.at(row, group) as readonly (readonly [Value, Value])[] | null;
            const k = key.at(row, group);
            if (m === null || k === null) return null;
            if (typeof k === "number" && Number.isNaN(k)) return false;
            return m.some(([ek]) => ek !== null && !(typeof ek === "number" && Number.isNaN(ek)) && this.#compare(ek, hay.ty.key!, k, key.ty, false) === 0);
          },
        };
      }
      case "map.len":
        if (hay.ty.kind !== "map") return refuse(`map.len of ${hay.ty.text}`);
        return {
          ty: UINT64,
          reduced: hay.reduced === true,
          at: (row, group) => BigInt((hay.at(row, group) as readonly (readonly [Value, Value])[]).length),
        };
      case "tupleField": {
        if (hay.ty.kind !== "tuple" || !hay.ty.elements || !hay.ty.elementNames) return refuse(`tupleField of ${hay.ty.text}`);
        const idx = hay.ty.elementNames.indexOf(node.options.field!);
        if (idx < 0) return refuse(`tupleField(${JSON.stringify(node.options.field)}) not found on ${hay.ty.text}`);
        const elemTy = hay.ty.elements[idx]!;
        const nonNullContainer = elemTy.kind === "array" || elemTy.kind === "map";
        return {
          ty: nonNullContainer ? elemTy : orNull(elemTy, hay.ty.nullable || elemTy.nullable),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group) as readonly Value[] | null;
            return v === null ? (nonNullContainer ? [] : null) : v[idx]!;
          },
        };
      }
      case "tupleAt": {
        if (hay.ty.kind !== "tuple" || !hay.ty.elements) return refuse(`tupleAt of ${hay.ty.text}`);
        const idx = (node.options.index ?? 0) - 1;
        if (idx < 0 || idx >= hay.ty.elements.length) return refuse(`tupleAt(${String(node.options.index)}) out of bounds for ${hay.ty.text}`);
        const elemTy = hay.ty.elements[idx]!;
        return {
          ty: isNonScalarOuterTy(elemTy) ? elemTy : orNull(elemTy, hay.ty.nullable || elemTy.nullable),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const v = hay.at(row, group) as readonly Value[] | null;
            return v === null ? (isNonScalarOuterTy(elemTy) ? outerDefaultVal(elemTy) : null) : v[idx]!;
          },
        };
      }
      case "jsonHas": {
        if (hay.ty.kind !== "string" && hay.ty.kind !== "json") return refuse(`jsonHas of ${hay.ty.text}`);
        const segs = node.options.path!.split(".");
        return {
          ty: orNull(BOOL, hay.ty.nullable),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const raw = hay.at(row, group);
            if (raw === null) return null;
            let cur: unknown;
            try {
              cur = JSON.parse(raw as string);
            } catch {
              return false;
            }
            for (const seg of segs) {
              if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur as object, seg)) return false;
              cur = (cur as Record<string, unknown>)[seg];
            }
            return true;
          },
        };
      }
      case "jsonKeys": {
        if (hay.ty.kind !== "string" && hay.ty.kind !== "json") return refuse(`jsonKeys of ${hay.ty.text}`);
        const segs = node.options.path ? node.options.path.split(".") : [];
        return {
          ty: arrayTy(STRING),
          reduced: hay.reduced === true,
          at: (row, group) => {
            const raw = hay.at(row, group);
            if (raw === null) return [];
            let cur: unknown;
            try {
              cur = JSON.parse(raw as string);
            } catch {
              return [];
            }
            for (const seg of segs) {
              if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur as object, seg)) return [];
              cur = (cur as Record<string, unknown>)[seg];
            }
            return cur !== null && typeof cur === "object" && !Array.isArray(cur) ? Object.keys(cur as object) : [];
          },
        };
      }
      case "nullIf": {
        const sent = this.prepare(node.args[1]!, cols, hay.ty);
        return {
          ty: orNull(hay.ty, true),
          reduced: hay.reduced === true || sent.reduced === true,
          at: (row, group) => {
            const a = hay.at(row, group);
            if (a === null) return null;
            const b = sent.at(row, group);
            if (b === null) return a;
            if ((typeof a === "number" && Number.isNaN(a)) || (typeof b === "number" && Number.isNaN(b))) return a;
            return this.#compare(a, hay.ty, b, sent.ty, false) === 0 ? null : a;
          },
        };
      }
      case "clamp": {
        const loP = this.prepare(node.args[1]!, cols, hay.ty);
        const hiP = this.prepare(node.args[2]!, cols, hay.ty);
        const outTy = orNull(commonBuiltInTyRef([hay.ty, loP.ty, hiP.ty]), hay.ty.nullable || loP.ty.nullable || hiP.ty.nullable);
        return {
          ty: outTy,
          reduced: hay.reduced === true || loP.reduced === true || hiP.reduced === true,
          at: (row, group) => {
            const [x, lo, hi] = [hay.at(row, group), loP.at(row, group), hiP.at(row, group)];
            if (x === null || lo === null || hi === null) return null;
            const xc = hay.ty.text === outTy.text ? x : castValue(x, hay.ty, outTy);
            const loc = loP.ty.text === outTy.text ? lo : castValue(lo, loP.ty, outTy);
            const hic = hiP.ty.text === outTy.text ? hi : castValue(hi, hiP.ty, outTy);
            if (outTy.kind === "float" && ((typeof xc === "number" && Number.isNaN(xc)) || (typeof loc === "number" && Number.isNaN(loc)) || (typeof hic === "number" && Number.isNaN(hic)))) {
              return NaN;
            }
            if (this.#compare(xc!, outTy, loc!, outTy, false) < 0) return loc;
            if (this.#compare(xc!, outTy, hic!, outTy, false) > 0) return hic;
            return xc;
          },
        };
      }
      case "tryCast": {
        const innerType = node.options.type!.replace(/^Nullable\((.*)\)$/, "$1");
        const target = orNull(parseType(innerType), false);
        return {
          ty: orNull(target, true),
          reduced: hay.reduced === true,
          approx: hay.approx === true,
          at: (row, group) => {
            const v = hay.at(row, group);
            if (v === null) return null;
            if (hay.ty.text === target.text) return v;
            if (target.kind === "enum") {
              if (typeof v === "string") return target.labels.includes(v) ? v : null;
              if (typeof v === "bigint") {
                const pairs = [...target.text.matchAll(/'((?:\\.|[^'\\])*)'\s*=\s*(-?\d+)/g)];
                const found = pairs.find((m) => BigInt(m[2]!) === v);
                return found ? found[1]!.replace(/\\'/g, "'") : null;
              }
              return null;
            }
            if (target.kind === "date") {
              if (typeof v === "string") {
                if (v.trim() !== v) return null;
                return parseDateTimeRef(v, target, "UTC");
              }
              if (hay.ty.kind === "date") return inTimeRange(v as bigint, target) ? v : null;
              if (hay.ty.kind === "int") return inTimeRange(v as bigint, target) ? v : null;
              if (hay.ty.kind === "time") {
                const secs = floorDiv(v as bigint, 10n ** BigInt(hay.ty.scale));
                const w = wallParts(secs, zoneOfTy(hay.ty) ?? "UTC");
                const days = BigInt(daysFromYMD(w.y, w.m, w.d));
                return inTimeRange(days, target) ? days : null;
              }
              return null;
            }
            if (target.kind === "time") {
              const tz = zoneOfTy(target) ?? "UTC";
              if (typeof v === "string") {
                if (v.trim() !== v) return null;
                return parseDateTimeRef(v, target, tz);
              }
              if (hay.ty.kind === "int") {
                const ticks = (v as bigint) * 10n ** BigInt(target.scale);
                return inTimeRange(ticks, target) ? ticks : null;
              }
            }
            if (target.kind === "bool") {
              if (typeof v === "bigint") return v === 0n ? false : v === 1n ? true : null;
              if (typeof v === "number") return v === 0 ? false : v === 1 ? true : null;
              if (typeof v === "string") {
                const s = v.toLowerCase();
                if (s === "true" || s === "1" || s === "t" || s === "y" || s === "yes" || s === "on" || s === "enable" || s === "enabled") return true;
                if (s === "false" || s === "0" || s === "f" || s === "n" || s === "no" || s === "off" || s === "disable" || s === "disabled") return false;
                return null;
              }
            }
            try {
              return castValue(v, hay.ty, target);
            } catch {
              return null;
            }
          },
        };
      }
      case "unbrand": {
        if (hay.ty.kind !== "string") return refuse(`unbrand of ${hay.ty.text}`);
        return hay;
      }
      default: return refuse(`the built-in ${node.name}, which the reference interpreter does not know`);
    }
  }

  #unary(node: Extract<Node, { kind: "unary" }>, cols: readonly Col[]): Prepared {
    const arg = this.prepare(node.arg, cols);
    return { ...this.#unaryOf(node, arg, this.#loose(node.arg, cols)), reduced: arg.reduced === true, approx: arg.approx === true };
  }

  #unaryOf(node: Extract<Node, { kind: "unary" }>, arg: Prepared, argLoose: boolean): Prepared {
    switch (node.op) {
      case "NOT": return { ty: arg.ty, at: (row, group) => ((v) => (v === null ? null : !v))(arg.at(row, group)) };
      case "IS_NULL": return { ty: BOOL, at: (row, group) => arg.at(row, group) === null };
      case "IS_NAN": return { ty: orNull(BOOL, arg.ty.nullable), at: (row, group) => ((v) => (v === null ? null : Number.isNaN(v as number)))(arg.at(row, group)) };
      case "NAN_TO_NULL": return { ty: orNull(arg.ty, true), at: (row, group) => ((v) => (v === null || (typeof v === "number" && Number.isNaN(v)) ? null : v))(arg.at(row, group)) };
      case "IS_FINITE": return { ty: orNull(BOOL, arg.ty.nullable), at: (row, group) => ((v) => (v === null ? null : Number.isFinite(v as number)))(arg.at(row, group)) };
      case "IS_INFINITE": return { ty: orNull(BOOL, arg.ty.nullable), at: (row, group) => ((v) => (v === null ? null : typeof v === "number" && !Number.isFinite(v) && !Number.isNaN(v)))(arg.at(row, group)) };
      case "FINITE_OR_NULL": return { ty: orNull(arg.ty, true), at: (row, group) => ((v) => (v === null || (typeof v === "number" && !Number.isFinite(v)) ? null : v))(arg.at(row, group)) };
      case "NEG": case "ABS": {
        const op = node.op === "NEG" ? "neg" : "abs";
        const ty = orNull(resultType((table.unary[op] as Record<string, string>)[typeKey(arg.ty)], `${op} of ${arg.ty.text}`, arg.ty), arg.ty.nullable);
        return {
          ty,
          at: (row, group) => {
            const v = arg.at(row, group);
            if (v === null) return null;
            if (typeof v === "number") {
              const res = op === "neg" ? -v : Math.abs(v);
              const size = argLoose ? this.floats.rounded.get(v) : undefined;
              return size !== undefined && Number.isFinite(res) ? this.#rounded(res, size) : res;
            }
            const n = op === "neg" || (v as bigint) < 0n ? -(v as bigint) : (v as bigint);
            return ty.kind === "decimal" ? n : wrap(n, ty);
          },
        };
      }
      default: return refuse(`the reference interpreter does not know the operator ${String((node as { op: string }).op)}`);
    }
  }

  #binary(node: Extract<Node, { kind: "bin" }>, cols: readonly Col[]): Prepared {
    const untyped = (side: Node): boolean => side.kind === "param" && side.type === undefined;
    const first = untyped(node.lhs) ? null : this.prepare(node.lhs, cols);
    const rhs = this.prepare(node.rhs, cols, first?.ty);
    const lhs = first ?? this.prepare(node.lhs, cols, rhs.ty);
    const lhsLoose = this.#loose(node.lhs, cols);
    const rhsLoose = this.#loose(node.rhs, cols);
    const made = { ...this.#binaryOf(node, lhs, rhs, lhsLoose, rhsLoose), reduced: lhs.reduced === true || rhs.reduced === true };
    // The whole part of a float's quotient is not continuous: of a statistic, which is held to a tolerance, it is not decided.
    if ((node.op !== "INT_DIV_OR_NULL" && node.op !== "MOD_OR_NULL") || lhs.ty.kind !== "float" || !(lhsLoose || rhsLoose)) return made;
    return { ...made, at: (row, group) => ((v) => (v === null ? v : (this.indeterminate.add("float-statistic-step"), v)))(made.at(row, group)) };
  }

  #binaryOf(node: Extract<Node, { kind: "bin" }>, lhs: Prepared, rhs: Prepared, lhsLoose: boolean, rhsLoose: boolean): Prepared {
    const nullable = lhs.ty.nullable || rhs.ty.nullable;
    const both = (ty: Ty, f: (a: Exclude<Value, null>, b: Exclude<Value, null>) => Value): Prepared => ({
      ty,
      at: (row, group) => {
        const a = lhs.at(row, group);
        const b = rhs.at(row, group);
        return a === null || b === null ? null : f(a, b);
      },
    });
    const roundedSize = (loose: boolean, ty: Ty, v: number): number | undefined =>
      loose && ty.kind === "float" ? this.floats.rounded.get(v) : undefined;
    switch (node.op) {
      case "AND": case "OR": {
        // Kleene: false decides an and, true decides an or, and otherwise a NULL makes the result NULL.
        const decides = node.op === "OR";
        return {
          ty: orNull(BOOL, nullable),
          at: (row, group) => {
            const a = lhs.at(row, group);
            const b = rhs.at(row, group);
            if (a === decides || b === decides) return decides;
            return a === null || b === null ? null : !decides;
          },
        };
      }
      case "ADD": case "SUB": case "MUL": {
        const op = node.op.toLowerCase() as "add" | "sub" | "mul";
        const cell = (table.binary[op] as Record<string, Record<string, string>>)[typeKey(lhs.ty)]?.[typeKey(rhs.ty)];
        if (cell === "decimal") return this.#decimalArithmetic(op, lhs, rhs, both);
        const ty = orNull(resultType(cell, `${lhs.ty.text} ${op} ${rhs.ty.text}`), nullable);
        if (ty.kind === "float") {
          return both(ty, (a, b) => {
            const [x, y] = [toFloat(a, lhs.ty)!, toFloat(b, rhs.ty)!];
            const res = op === "add" ? x + y : op === "sub" ? x - y : x * y;
            const sx = roundedSize(lhsLoose, lhs.ty, x);
            const sy = roundedSize(rhsLoose, rhs.ty, y);
            if ((sx !== undefined || sy !== undefined) && Number.isFinite(res)) {
              const size = op === "mul" ? (sx ?? 0) * Math.abs(y) + (sy ?? 0) * Math.abs(x) : (sx ?? 0) + (sy ?? 0);
              return this.#rounded(res, size);
            }
            return res;
          });
        }
        return both(ty, (a, b) => {
          const [x, y] = [a as bigint, b as bigint];
          return wrap(op === "add" ? x + y : op === "sub" ? x - y : x * y, ty);
        });
      }
      case "DIV": {
        const cell = (table.binary.div as Record<string, Record<string, string>>)[typeKey(lhs.ty)]?.[typeKey(rhs.ty)];
        return both(orNull(resultType(cell, `${lhs.ty.text} div ${rhs.ty.text}`), nullable), (a, b) => {
          const [x, y] = [toFloat(a, lhs.ty)!, toFloat(b, rhs.ty)!];
          const res = x / y;
          const sx = roundedSize(lhsLoose, lhs.ty, x);
          const sy = roundedSize(rhsLoose, rhs.ty, y);
          if (sy !== undefined && y === 0) {
            this.indeterminate.add("float-statistic-step");
            return res;
          }
          if ((sx !== undefined || sy !== undefined) && Number.isFinite(res)) {
            const size = ((sx ?? 0) + Math.abs(res) * (sy ?? 0)) / Math.abs(y);
            return this.#rounded(res, size);
          }
          return res;
        });
      }
      case "POW": {
        resultType((table.unary.pow as Record<string, string>)[typeKey(lhs.ty)], `pow of ${lhs.ty.text}`);
        return both(orNull(FLOAT64, nullable), (a, b) => {
          const [x, y] = [toFloat(a, lhs.ty)!, toFloat(b, rhs.ty)!];
          this.#watch?.("pow", x, y);
          return power(x, y);
        });
      }
      case "INT_DIV_OR_NULL": case "MOD_OR_NULL": {
        // floordiv and mod (S14): the largest whole number not above the quotient, and what it leaves, with the divisor's sign.
        // NULL on a zero divisor, and where the quotient leaves the type: the least value of a signed type by -1.
        const mod = node.op === "MOD_OR_NULL";
        const [ta, tb] = [lhs.ty, rhs.ty];
        if (!numeric(ta) || !numeric(tb)) return refuse(`${mod ? "mod" : "floordiv"} of ${ta.text} by ${tb.text}, which does not compile (S14)`);
        if (ta.kind === "decimal") return refuse(`${mod ? "mod" : "floordiv"} of a Decimal, which has no lowering`);
        if (ta.kind === "int") {
          if (tb.text !== ta.text) return refuse(`${mod ? "mod" : "floordiv"} of ${ta.text} by ${tb.text}, which does not compile (S14)`);
          const least = ta.signed ? -(1n << BigInt(ta.bits - 1)) : 0n;
          return both(orNull(ta), (x, y) => {
            const [a, b] = [x as bigint, y as bigint];
            if (b === 0n || (ta.signed && a === least && b === -1n)) return null;
            let q = a / b;
            if (a % b !== 0n && (a < 0n) !== (b < 0n)) q -= 1n;
            return mod ? a - b * q : q;
          });
        }
        // Of a float, by any number: floor(a / b), and a - b · floor(a / b), in Float64, given back in the dividend's width.
        const back = (v: number): number => (ta.bits === 32 ? Math.fround(v) : v);
        return both(orNull(ta), (x, y) => {
          const [a, b] = [x as number, toFloat(y, tb)!];
          if (b === 0) return null;
          const q = Math.floor(a / b);
          if (!mod) return back(q);
          // Past 2^53 the product b · q is not exact, and the remainder is what the multiplication lost.
          if (Math.abs(q) >= 2 ** 53 && Number.isFinite(q)) this.indeterminate.add("float-mod-range");
          return back(a - b * q);
        });
      }
      case "EQ_NULL_SAFE": {
        for (const side of [node.lhs, node.rhs]) if (side.kind === "lit" && side.value === "NaN" && parseType(side.type).kind === "float") refuse("NaN written in a comparison, which does not compile (S27)");
        const [ta, tb] = [lhs.ty, rhs.ty];
        const wide = (ta.kind === "decimal" || tb.kind === "decimal") && past128(...[ta, tb].filter((ty) => ty.kind === "decimal"));
        const places = ta.kind === "decimal" && tb.kind === "decimal" ? tb.scale - ta.scale : 0;
        return {
          ty: BOOL,
          at: (row, group) => {
            const a = lhs.at(row, group);
            const b = rhs.at(row, group);
            if (a === null && b === null) return true;
            if (a === null || b === null) return false;
            if (wide && ta.kind === "decimal" && tb.kind === "decimal" && places !== 0 && !fitsBits((places > 0 ? (a as bigint) : (b as bigint)) * 10n ** BigInt(Math.abs(places)), 256)) this.indeterminate.add("decimal-past-256");
            if (wide && (ta.kind === "int" || tb.kind === "int") && past76((ta.kind === "decimal" ? a : b) as bigint)) this.indeterminate.add("decimal-past-256");
            if ((typeof a === "number" && Number.isNaN(a)) || (typeof b === "number" && Number.isNaN(b))) return false;
            if (this.#nearStatistic(a, lhs.ty, lhsLoose, b, rhs.ty, rhsLoose)) this.indeterminate.add("float-statistic-step");
            return this.#compare(a, lhs.ty, b, rhs.ty, false) === 0;
          },
        };
      }
      case "EQ": case "NEQ": case "LT": case "LTE": case "GT": case "GTE": {
        const op = node.op;
        const ordered = op !== "EQ" && op !== "NEQ";
        if (ordered && (/^(enum|uuid|ip|bool)$/.test(lhs.ty.kind) || rhs.ty.kind === "enum")) refuse(`${lhs.ty.text} ordered against ${rhs.ty.text}, which does not compile (S2)`);
        // Only a float is NaN: the text "NaN" beside a string, or as an Enum's label, is a value like any other.
        for (const side of [node.lhs, node.rhs]) if (side.kind === "lit" && side.value === "NaN" && parseType(side.type).kind === "float") refuse("NaN written in a comparison, which does not compile (S27)");
        // What a comparison with a decimal of more than 38 digits is not held to (§17, decision 0045). Beside an integer the decimal
        // is compared by its floor and its ceiling, which wrap past 76 digits. Beside a decimal of other places the two are left to
        // the server, which rescales the side of fewer places in 256 bits: where that leaves them, 26.8 answers wrongly.
        const [ta, tb] = [lhs.ty, rhs.ty];
        const wide = (ta.kind === "decimal" || tb.kind === "decimal") && past128(...[ta, tb].filter((ty) => ty.kind === "decimal"));
        const places = ta.kind === "decimal" && tb.kind === "decimal" ? tb.scale - ta.scale : 0;
        return both(orNull(BOOL, nullable), (a, b) => {
          if (wide && ta.kind === "decimal" && tb.kind === "decimal" && places !== 0 && !fitsBits((places > 0 ? (a as bigint) : (b as bigint)) * 10n ** BigInt(Math.abs(places)), 256)) this.indeterminate.add("decimal-past-256");
          if (wide && (ta.kind === "int" || tb.kind === "int") && past76((ta.kind === "decimal" ? a : b) as bigint)) this.indeterminate.add("decimal-past-256");
          // IEEE 754: NaN equals nothing, itself included, and is less and greater than nothing (S27).
          if ((typeof a === "number" && Number.isNaN(a)) || (typeof b === "number" && Number.isNaN(b))) return op === "NEQ";
          if (this.#nearStatistic(a, lhs.ty, lhsLoose, b, rhs.ty, rhsLoose)) this.indeterminate.add("float-statistic-step");
          const c = this.#compare(a, lhs.ty, b, rhs.ty, ordered);
          return op === "EQ" ? c === 0 : op === "NEQ" ? c !== 0 : op === "LT" ? c < 0 : op === "LTE" ? c <= 0 : op === "GT" ? c > 0 : c >= 0;
        });
      }
      default: return refuse(`the reference interpreter does not know the operator ${String((node as { op: string }).op)}`);
    }
  }

  /**
   * `+`, `-` and `*` with a decimal on either side and no float (S13): exact. An integer is a decimal of no places. The result is a
   * decimal at the widest precision of its size, and where every operand has at most 128 bits it is exact or the query fails with
   * the server's overflow error: the result is past the 128 bits of its 38 digits. With an operand of more than 128 bits there
   * is nothing above, and a result past 256 bits wraps or fails (§17).
   */
  #decimalArithmetic(op: "add" | "sub" | "mul", lhs: Prepared, rhs: Prepared, both: (ty: Ty, f: (a: Exclude<Value, null>, b: Exclude<Value, null>) => Value) => Prepared): Prepared {
    const [ta, tb] = [lhs.ty, rhs.ty];
    const scale = op === "mul" ? ta.scale + tb.scale : Math.max(ta.scale, tb.scale);
    const ty = decimalOf(scale, ta, tb) ?? refuse(`${ta.text} ${op} ${tb.text} has more places than digits, which does not compile (S13)`);
    const wide = past128(ta, tb);
    const [up, down] = [10n ** BigInt(scale - ta.scale), 10n ** BigInt(scale - tb.scale)];
    return both(orNull(ty, ta.nullable || tb.nullable), (x, y) => {
      const [a, b] = [x as bigint, y as bigint];
      const units = op === "mul" ? a * b : a * up + (op === "add" ? b : -b) * down;
      if (!wide) {
        if (!this.#exact && !fitsBits(units, 128)) throw new Failure(407, `${ta.text} ${op} ${tb.text} leaves the 128 bits of ${ty.text} (S13)`);
        return units;
      }
      // A UInt256 of 2^255 or more has no decimal of 256 bits: 26.8 wraps it, and the newer engines fail.
      if (!fitsBits(units, 256) || [[a, ta] as const, [b, tb] as const].some(([v, t]) => t.kind === "int" && !fitsBits(v, 256))) this.indeterminate.add("decimal-past-256");
      return units;
    });
  }

  /**
   * A decimal quotient at `scale` places (S13): `a` units of 10^-sa over `b` units of 10^-sb, rounded half away from zero, or
   * truncated. NULL on a zero divisor. Where every operand has at most 128 bits it is exact, or the query fails with the server's
   * overflow error: the quotient is past the 128 bits of its 38 digits. With a wider operand (`wide`) it is exact where the
   * quotient with its guard digit has at most 76 digits, the divisor at most 75 and neither operand more than 76 (§17).
   */
  #quotient(a: bigint, sa: number, b: bigint, sb: number, scale: number, truncate: boolean, wide: boolean): Value {
    if (wide && (past76(a) || past76(b) || b >= TEN75 || b <= -TEN75)) {
      this.indeterminate.add("decimal-past-256");
      return 0n;
    }
    if (b === 0n) return null;
    const q = quotientUnits(a * 10n ** BigInt(scale + sb), b * 10n ** BigInt(sa), truncate);
    if (wide) {
      if (past76(q * 10n)) this.indeterminate.add("decimal-past-256");
    } else if (!this.#exact && !fitsBits(q, 128)) throw new Failure(407, `a quotient leaves the 128 bits of its Decimal(38, ${scale}) (S13)`);
    return q;
  }

  #in(node: Extract<Node, { kind: "in" }>, cols: readonly Col[]): Prepared {
    const arg = this.prepare(node.arg, cols);
    const argLoose = this.#loose(node.arg, cols);
    const first = node.values[0];
    const item = orNull(arg.ty, false);
    const list: readonly { readonly val: Value; readonly ty: Ty }[] =
      first?.kind === "param" && first.many
        ? (this.#bound(first, item) as Value[]).map((val) => ({ val, ty: item }))
        : node.values.map((value) => {
            const p = this.prepare(value, cols, item);
            return { val: p.at(null, null), ty: p.ty };
          });
    if (list.some((x) => typeof x.val === "number" && Number.isNaN(x.val))) refuse("NaN in a list, which does not compile (S27)");
    return {
      ty: orNull(BOOL, arg.ty.nullable),
      reduced: arg.reduced === true,
      // The or of eq over the list (S27): the empty list holds nothing, NULL included; 0 equals -0, and NaN equals nothing.
      at: (row, group) => {
        const v = arg.at(row, group);
        if (list.length === 0) return false;
        if (v === null) return null;
        if (typeof v === "number" && Number.isNaN(v)) return false;
        if (argLoose && list.some((x) => x.val !== null && this.#nearStatistic(v, arg.ty, true, x.val, x.ty, false))) {
          this.indeterminate.add("float-statistic-step");
        }
        return list.some((x) => x.val !== null && this.#compare(v, arg.ty, x.val, x.ty, false) === 0);
      },
    };
  }

  // ---- reductions (S3, S4, S11) -----------------------------------------------------

  /**
   * A window (S17): the body's reductions over the rows of the row's partition in the relation the projection is over, a NULL key one
   * partition and a float key by what it means (S5). Over a composite whose sample is joint, the rows where every argument of every
   * leaf has a value (S21). A running one (`cum`) over the rows of the partition from its first in the order to the row itself, and a
   * rolling one over rows from n − 1 rows back, NULL below minPeriods rows of its joint sample.
   */
  #shift(node: Extract<Node, { kind: "shift" }>, cols: readonly Col[]): Prepared {
    const relation = this.#relation;
    if (!relation) return refuse("a shift outside a projection");
    const arg = this.prepare(node.arg, cols);
    const by = node.by.map((key) => this.prepare(key, cols));
    const order = node.orderBy.map((key) => ({ key, by: this.prepare(key.expr, cols) }));
    const id = (row: Row): string => by.map((key) => this.#identity(key.at(row, null))).join("\u0000");
    const compare = (a: readonly Value[], b: readonly Value[]): number => {
      for (let i = 0; i < order.length; i++) {
        const c = this.#sortKey(a[i]!, b[i]!, order[i]!.key, order[i]!.by.ty);
        if (c !== 0) return c;
      }
      return 0;
    };
    const results = new Map<Row, Value>();
    let computed = false;
    return {
      ty: orNull(arg.ty),
      at: (row) => {
        if (!computed) {
          computed = true;
          const partitions = new Map<string, { row: Row; keys: Value[] }[]>();
          for (const r of relation) {
            const k = id(r);
            let list = partitions.get(k);
            if (!list) partitions.set(k, (list = []));
            list.push({ row: r, keys: order.map(({ by: b }) => b.at(r, null)) });
          }
          for (const entries of partitions.values()) {
            entries.sort((a, b) => compare(a.keys, b.keys));
            for (let i = 1; i < entries.length; i++) {
              if (compare(entries[i - 1]!.keys, entries[i]!.keys) === 0) this.indeterminate.add("order-ties");
            }
            for (let i = 0; i < entries.length; i++) {
              const target = i - node.n;
              results.set(entries[i]!.row, target >= 0 && target < entries.length ? arg.at(entries[target]!.row, null) : null);
            }
          }
        }
        return results.get(row!) ?? null;
      },
    };
  }

  #window(node: Extract<Node, { kind: "window" }>, cols: readonly Col[]): Prepared {
    const { scope } = node;
    const by = scope.by.map((key) => this.prepare(key, cols));
    const body = this.prepare(node.body, cols);
    const leaves: Extract<Node, { kind: "agg" }>[] = [];
    const todo: unknown[] = [node.body];
    while (todo.length) {
      const value = todo.pop();
      if (value === null || typeof value !== "object") continue;
      if ((value as Node).kind === "subquery") continue;
      if ((value as Node).kind === "agg") leaves.push(value as Extract<Node, { kind: "agg" }>);
      else todo.push(...Object.values(value));
    }
    const joint = scope.support === "joint" && leaves.length > 1 ? leaves.flatMap((leaf) => leaf.args.map((arg) => this.prepare(arg, cols))) : [];
    const relation = this.#relation;
    if (!relation) return refuse("a window outside a projection");
    const id = (row: Row): string => by.map((key) => this.#identity(key.at(row, null))).join("\u0000");
    const values = new Map<string, Value>();
    // A rank has a value of each row: its partition is looked up for every row, and nothing is kept between them.
    const ranked = leaves.some((leaf) => /^(rowNumber|rank|denseRank|ntile|percentRank|cumeDist|nthValue)$/.test(leaf.kernel));
    if (scope.kind === "roll" && scope.frame.kind === "time") {
      const { frame } = scope;
      const on = this.prepare(frame.on, cols);
      const tickNs = on.ty.kind === "date" ? 86_400_000_000_000n : 10n ** BigInt(9 - on.ty.scale);
      const backNs = BigInt(frame.length.ns);
      const backOffset = backNs === 0n ? 0n : frame.closed === "both" ? backNs / tickNs : (backNs - 1n) / tickNs;
      const fwdOffset = frame.following ? BigInt(frame.following.ns) / tickNs : 0n;
      const least = scope.minPeriods;
      const sampled = least > 0 ? leaves.flatMap((leaf) => leaf.args.map((arg) => this.prepare(arg, cols))) : [];
      const partitions = new Map<string, { row: Row; t: bigint | null }[]>();
      const rolling = new Map<Row, Value>();
      return {
        ty: orNull(body.ty),
        reduced: true,
        at: (row) => {
          if (rolling.has(row!)) return rolling.get(row!)!;
          const tv = on.at(row!, null);
          if (tv === null) {
            rolling.set(row!, null);
            return null;
          }
          const t = tv as bigint;
          const key = id(row!);
          let part = partitions.get(key);
          if (!part) {
            part = relation
              .filter((other) => id(other) === key)
              .map((other) => {
                const v = on.at(other, null);
                return { row: other, t: v === null ? null : (v as bigint) };
              });
            partitions.set(key, part);
          }
          const lo = t - backOffset;
          const hi = t + fwdOffset;
          const rows = part
            .filter((entry) => entry.t !== null && entry.t >= lo && entry.t <= hi)
            .map((entry) => entry.row);
          const sample = joint.length ? rows.filter((other) => joint.every((arg) => arg.at(other, null) !== null)) : rows;
          const value = least > 0 && rows.filter((other) => sampled.every((arg) => arg.at(other, null) !== null)).length < least ? null : body.at(row, sample);
          rolling.set(row!, value);
          return value;
        },
      };
    }
    if (scope.kind === "cum" || scope.kind === "roll") {
      const frame = scope.kind === "roll" && scope.frame.kind === "rows" ? scope.frame : null;
      const fwd = frame?.following ?? 0;
      const order = (scope.kind === "cum" ? scope.orderBy : frame!.orderBy).map((key) => ({ key, by: this.prepare(key.expr, cols) }));
      // A rolling window is NULL below minPeriods rows of its joint sample in the frame, whatever the support (S21).
      const least = scope.kind === "roll" ? scope.minPeriods : 0;
      const sampled = least > 0 ? leaves.flatMap((leaf) => leaf.args.map((arg) => this.prepare(arg, cols))) : [];
      const compare = (a: readonly Value[], b: readonly Value[]): number => {
        for (let i = 0; i < order.length; i++) {
          const c = this.#sortKey(a[i]!, b[i]!, order[i]!.key, order[i]!.by.ty);
          if (c !== 0) return c;
        }
        return 0;
      };
      const partitions = new Map<string, { row: Row; keys: Value[] }[]>();
      const running = new Map<Row, Value>();
      return {
        ty: scope.kind === "roll" ? orNull(body.ty) : body.ty,
        // What a reduction gives, under a window as without one: which zero comes back is not specified (S3, decision 0036).
        reduced: true,
        at: (row) => {
          if (running.has(row!)) return running.get(row!)!;
          const key = id(row!);
          let sorted = partitions.get(key);
          if (!sorted) {
            sorted = relation.filter((other) => id(other) === key).map((other) => ({ row: other, keys: order.map(({ by }) => by.at(other, null)) })).sort((a, b) => compare(a.keys, b.keys));
            partitions.set(key, sorted);
          }
          const at = sorted.findIndex((entry) => entry.row === row);
          if (at < 0) return refuse("a running reduction over a row its relation does not hold");
          // Rows that tie with this one in the order: which of them the frame holds is the server's to say (S1).
          if ([at - 1, at + 1].some((other) => other >= 0 && other < sorted.length && compare(sorted[other]!.keys, sorted[at]!.keys) === 0)) this.indeterminate.add("order-ties");
          const rows = sorted.slice(frame ? Math.max(0, at - frame.n + 1) : 0, Math.min(sorted.length, at + fwd + 1)).map((entry) => entry.row);
          // Where the frame starts n − 1 rows back or ends fwd rows ahead, a tie at either edge decides which rows it holds too.
          if (frame && at - frame.n >= 0 && compare(sorted[at - frame.n]!.keys, sorted[at - frame.n + 1]!.keys) === 0) this.indeterminate.add("order-ties");
          if (frame && fwd > 0 && at + fwd + 1 < sorted.length && compare(sorted[at + fwd]!.keys, sorted[at + fwd + 1]!.keys) === 0) this.indeterminate.add("order-ties");
          const sample = joint.length ? rows.filter((other) => joint.every((arg) => arg.at(other, null) !== null)) : rows;
          const value = least > 0 && rows.filter((other) => sampled.every((arg) => arg.at(other, null) !== null)).length < least ? null : body.at(row, sample);
          running.set(row!, value);
          return value;
        },
      };
    }
    return {
      ty: body.ty,
      reduced: true,
      at: (row) => {
        const key = id(row!);
        if (ranked) return body.at(row, relation.filter((other) => id(other) === key));
        if (!values.has(key)) {
          const partition = relation.filter((other) => id(other) === key);
          const sample = joint.length ? partition.filter((other) => joint.every((arg) => arg.at(other, null) !== null)) : partition;
          values.set(key, body.at(row, sample));
        }
        return values.get(key)!;
      },
    };
  }

  #reduction(node: Extract<Node, { kind: "agg" }>, cols: readonly Col[]): Prepared {
    const kept = node.where ? this.#criteria(node.where) : null;
    const where = kept ? this.prepare(kept, cols) : null;
    const matching = (group: readonly Row[] | null): readonly Row[] => {
      if (!group) return refuse("a reduction stands outside an aggregation");
      return where ? group.filter((row) => where.at(row, null) === true) : group;
    };
    const made = this.#reductionOf(node, cols, matching);
    return { ...made, reduced: true };
  }

  #reductionOf(node: Extract<Node, { kind: "agg" }>, cols: readonly Col[], matching: (group: readonly Row[] | null) => readonly Row[]): Prepared {
    const first = node.args[0];
    // A rank (decision 0073): the row's place among the rows of its partition, in the order a sort gives them (S2), keys tied where
    // they compare equal. rank counts the rows before it, denseRank the distinct places before it; rowNumber is either where the order
    // is total, and among rows that tie the server numbers them in any order.
    if (
      node.kernel === "rowNumber" || node.kernel === "rank" || node.kernel === "denseRank" ||
      node.kernel === "ntile" || node.kernel === "percentRank" || node.kernel === "cumeDist" || node.kernel === "nthValue"
    ) {
      const order = (node.options.orderBy ?? refuse(`${node.kernel} with no order, which does not compile (spec §5.3)`)).map((key) => ({ key, by: this.prepare(key.expr, cols) }));
      const compare = (a: readonly Value[], b: readonly Value[]): number => {
        for (let i = 0; i < order.length; i++) {
          const c = this.#sortKey(a[i]!, b[i]!, order[i]!.key, order[i]!.by.ty);
          if (c !== 0) return c;
        }
        return 0;
      };
      const arg = node.kernel === "nthValue" ? this.prepare(first ?? refuse("nthValue without an argument"), cols) : null;
      const ty = node.kernel === "percentRank" || node.kernel === "cumeDist" ? FLOAT64 : node.kernel === "nthValue" ? orNull(arg!.ty, true) : UINT64;
      return {
        ty,
        at: (row, group) => {
          if (!row || !group) return refuse("a rank stands outside a window");
          const mine = order.map(({ by }) => by.at(row, null));
          const allKeys = group.map((other) => ({ other, keys: order.map(({ by }) => by.at(other, null)) }));
          const before = allKeys.filter(({ keys }) => compare(keys, mine) < 0).sort((a, b) => compare(a.keys, b.keys));
          const equal = allKeys.filter(({ keys }) => compare(keys, mine) === 0);
          if (node.kernel === "denseRank") return BigInt(1 + before.filter(({ keys }, i) => i === 0 || compare(before[i - 1]!.keys, keys) !== 0).length);
          if (node.kernel === "rank") return BigInt(1 + before.length);
          if (node.kernel === "rowNumber") {
            if (equal.length > 1) this.indeterminate.add("order-ties");
            return BigInt(1 + before.length);
          }
          if (node.kernel === "percentRank") return group.length <= 1 ? 0 : before.length / (group.length - 1);
          if (node.kernel === "cumeDist") return (before.length + equal.length) / group.length;
          if (node.kernel === "ntile") {
            const k = node.options.n!;
            const N = group.length;
            const q = Math.floor(N / k);
            const r = N % k;
            const cutoff = r * (q + 1);
            const bucketAt = (idx: number): number => (idx < cutoff ? Math.floor(idx / (q + 1)) + 1 : r + Math.floor((idx - cutoff) / q) + 1);
            const lo = before.length;
            const hi = lo + equal.length - 1;
            if (equal.length > 1 && bucketAt(lo) !== bucketAt(hi)) this.indeterminate.add("order-ties");
            return BigInt(bucketAt(lo));
          }
          const idx = node.options.n! - 1;
          if (idx >= allKeys.length) return null;
          const sorted = [...allKeys].sort((a, b) => compare(a.keys, b.keys));
          const chosenKeys = sorted[idx]!.keys;
          const tiedAtTarget = sorted.filter((entry) => compare(entry.keys, chosenKeys) === 0);
          if (tiedAtTarget.length > 1) {
            const firstId = this.#identity(arg!.at(tiedAtTarget[0]!.other, null));
            if (tiedAtTarget.some((entry) => this.#identity(arg!.at(entry.other, null)) !== firstId)) {
              this.indeterminate.add("order-ties");
            }
          }
          return arg!.at(sorted[idx]!.other, null);
        },
      };
    }
    if (!first) {
      if (node.kernel !== "count") return refuse(`${node.kernel} without an argument`);
      return { ty: UINT64, at: (_, group) => BigInt(matching(group).length) };
    }
    const arg = this.prepare(first, cols);
    const other = node.args[1] ? this.prepare(node.args[1], cols) : null;
    const ty = arg.ty;
    /**
     * The tuples the reduction sees: a row where any argument is NULL is skipped (S3; the joint sample of S21), and NaN is not.
     * Under distinct, one tuple of each that S5's equality makes one: every NaN one value, and -0 the value 0 (decision 0041).
     */
    const tuples = (group: readonly Row[] | null): Exclude<Value, null>[][] => {
      const seen = matching(group).map((row) => [arg.at(row, null), ...(other ? [other.at(row, null)] : [])]).filter((t): t is Exclude<Value, null>[] => t.every((v) => v !== null));
      if (!node.distinct) return seen;
      const kept = new Map<string, Exclude<Value, null>[]>();
      for (const t of seen) {
        const id = t.map((v) => this.#identity(v)).join("\u0000");
        if (!kept.has(id)) kept.set(id, t);
      }
      return [...kept.values()];
    };
    /** The values the reduction sees: NULL is skipped, and NaN is not (S3). */
    const values = (group: readonly Row[] | null): Exclude<Value, null>[] => tuples(group).map((t) => t[0]!);
    /** What min, max and quantile see: the values that are not NaN, or NaN alone when there is nothing else (S3). */
    const ranked = (group: readonly Row[] | null): Exclude<Value, null>[] => {
      const seen = values(group);
      const numbers = seen.filter((v) => !(typeof v === "number" && Number.isNaN(v)));
      return numbers.length || !seen.length ? numbers : [NaN];
    };
    switch (node.kernel) {
      case "count": return { ty: UINT64, at: (_, group) => BigInt(values(group).length) };
      case "var": case "std": case "cov": case "corr": {
        if (!numeric(ty) || (other && !numeric(other.ty))) return refuse(`${node.kernel} of ${ty.text}`);
        const ddof = node.kernel === "corr" ? 1 : Number(node.options.ddof ?? 1);
        return {
          ty: orNull(FLOAT64),
          at: (_, group) => {
            const seen = tuples(group).map((t) => t.map((v, i) => toFloat(v, i ? other!.ty : ty)!));
            return this.#statistic(node.kernel as "var" | "std" | "cov" | "corr", ddof, seen);
          },
        };
      }
      case "wavg": {
        if (!numeric(ty) || !other || !numeric(other.ty)) return refuse(`wavg of ${ty.text}${other ? ` by ${other.ty.text}` : ""}`);
        const wt = other.ty;
        if (ty.kind === "decimal") {
          // Of a decimal it stays one (S13): the exact sum of the exact products over the exact sum of the weights, as a decimal
          // quotient with the value's places. NULL over no pair, and where the weights sum to zero, which is a zero divisor.
          if (wt.kind === "float") return refuse(`wavg of ${ty.text} by ${wt.text}, which does not compile (S13)`);
          if (node.distinct) return refuse("wavg of a Decimal under distinct, which has no lowering");
          const product = decimalOf(ty.scale + wt.scale, ty, wt) ?? refuse(`wavg of ${ty.text} by ${wt.text} has more places than digits`);
          const wide = past128(ty, wt);
          return {
            ty: orNull(decimalOf(ty.scale, ty, wt)!),
            at: (_, group) => {
              const seen = tuples(group) as bigint[][];
              let [top, bottom] = [0n, 0n];
              for (const [x, w] of seen as [bigint, bigint][]) {
                const units = x * w;
                // Each product is exact or the query fails, as a product is (S13).
                if (!wide && !this.#exact && !fitsBits(units, 128)) throw new Failure(407, `a product of wavg leaves the 128 bits of ${product.text} (S13)`);
                top += units;
                bottom += w;
              }
              if (wide && (!fitsBits(top, 256) || !fitsBits(bottom, 256) || (seen as [bigint, bigint][]).some(([x, w]) => !fitsBits(x * w, 256) || (wt.kind === "int" && !fitsBits(w, 256))))) this.indeterminate.add("decimal-past-256");
              return this.#quotient(top, ty.scale + wt.scale, bottom, wt.scale, ty.scale, false, wide);
            },
          };
        }
        return {
          ty: orNull(FLOAT64),
          at: (_, group) => {
            const seen = tuples(group);
            if (seen.length === 0) return null;
            // Σ(x·w) / Σw as a true division (S14), in Float64 from the values as Float64 (S11): each value and each weight is a
            // Float64 first, an integer too, the products are Float64, and so are the two sums. Nothing wraps, and past 2^53 it
            // is not the quotient of the exact sums (§17, decision 0041). Under distinct the pairs are told apart as they are.
            const top = this.#floatSum(seen.map((t) => toFloat(t[0]!, ty)! * toFloat(t[1]!, wt)!));
            const bottom = this.#floatSum(seen.map((t) => toFloat(t[1]!, wt)!));
            return top / bottom;
          },
        };
      }
      case "nunique": return { ty: UINT64, approx: node.options.approx === true, at: (_, group) => BigInt(new Set(values(group).map((v) => this.#identity(v))).size) };
      case "min": case "max": {
        if (!/^(int|float|decimal|string|date|time)$/.test(ty.kind)) return refuse(`${node.kernel} of ${ty.text}, which does not compile (S2)`);
        const most = node.kernel === "max" ? 1 : -1;
        return {
          ty: orNull(ty),
          at: (_, group) => ranked(group).reduce<Value>((best, v) => (best === null || (typeof v === "number" && Number.isNaN(v)) || this.#order(v, best, ty) * most > 0 ? v : best), null),
        };
      }
      case "sum": {
        // sum({ minCount: k }), and sumOrNull(), which is k = 1: NULL below k values (S4).
        const least = node.options.minCount;
        if (least !== undefined) {
          const plain = this.#reductionOf({ ...node, options: {} }, cols, matching);
          return { ty: orNull(plain.ty), at: (row, group) => (values(group).length < Number(least) ? null : plain.at(row, group)) };
        }
        if (ty.kind === "bool") return { ty: UINT64, at: (_, group) => BigInt(values(group).filter((v) => v === true).length) };
        if (ty.kind === "decimal") {
          const wide = { ...parseType(`Decimal(${ty.bits > 38 ? 76 : 38}, ${ty.scale})`) };
          return {
            ty: wide,
            at: (_, group) => {
              const total = values(group).reduce<bigint>((sum, v) => sum + (v as bigint), 0n);
              // Exact, or the query fails with the server's overflow error, for up to 38 digits (S13). Past them it can wrap.
              if (wide.bits > 38) return total >= 10n ** 76n || total <= -(10n ** 76n) ? refuse("a sum past 76 digits, which wraps, and the interpreter does not model the wrap") : total;
              // What a Decimal(38, S) holds is what its 128 bits hold, a little past 38 digits: the sum is exact as far as that,
              // so it can show 39 digits, and past it the server's conversion back fails.
              if (!this.#exact && (total > 2n ** 127n - 1n || total < -(2n ** 127n))) throw new Failure(407, `the sum leaves the 128 bits of ${wide.text} (S13)`);
              return total;
            },
          };
        }
        const out = resultType((table.unary.sum as Record<string, string>)[typeKey(ty)], `sum of ${ty.text}`);
        if (out.kind === "float") return { ty: out, at: (_, group) => this.#floatSum(values(group) as number[]) };
        return { ty: out, at: (_, group) => wrap(values(group).reduce<bigint>((sum, v) => sum + (v as bigint), 0n), out) };
      }
      case "mean": {
        if (ty.kind === "decimal") {
          // Of a decimal it stays one (S13): the exact sum over the count of the values, as a decimal quotient at its places.
          // Of up to 38 digits the sum is carried in 76, which no table fills, and the mean is within the values, so nothing fails.
          const wide = ty.bits > 38;
          return {
            ty: orNull(parseType(`Decimal(${wide ? 76 : 38}, ${ty.scale})`)),
            at: (_, group) => {
              const seen = values(group) as bigint[];
              const total = seen.reduce((sum, v) => sum + v, 0n);
              if (wide && !fitsBits(total, 256)) this.indeterminate.add("decimal-past-256");
              return this.#quotient(total, ty.scale, BigInt(seen.length), 0, ty.scale, false, wide);
            },
          };
        }
        if (ty.kind !== "bool" && ty.kind !== "int" && ty.kind !== "float") return refuse(`mean of ${ty.text}`);
        return {
          ty: orNull(FLOAT64),
          at: (_, group) => {
            const seen = values(group);
            if (seen.length === 0) return null;
            if (ty.kind === "float") return this.#floatSum(seen as number[]) / seen.length;
            // Of 256 bits there is nothing wider: the mean is taken over the values as Float64, which is not exact (S14, §17).
            if (ty.kind === "int" && ty.bits === 256) return this.#floatSum(seen.map((v) => Number(v))) / seen.length;
            // Otherwise the exact sum over the count, as Float64: it does not wrap (S14).
            const total = seen.reduce<bigint>((sum, v) => sum + (typeof v === "boolean" ? BigInt(v) : (v as bigint)), 0n);
            return Number(total) / seen.length;
          },
        };
      }
      case "quantile": {
        if (!numeric(ty)) return refuse(`quantile of ${ty.text}`);
        const p = Number(node.options.p ?? "0.5");
        return {
          ty: orNull(FLOAT64),
          approx: node.options.approx === true,
          at: (_, group) => {
            const seen = ranked(group).map((v) => toFloat(v, ty)!).sort((a, b) => this.#order(a, b, FLOAT64));
            if (seen.length === 0) return null;
            if (Number.isNaN(seen[0]!)) return NaN;
            const h = (seen.length - 1) * p;
            const low = Math.floor(h);
            return low + 1 >= seen.length ? seen[seen.length - 1]! : seen[low]! + (h - low) * (seen[low + 1]! - seen[low]!);
          },
        };
      }
      case "quantiles": {
        if (!numeric(ty)) return refuse(`quantiles of ${ty.text}`);
        const ps = (node.options.ps ?? ["0.5"]).map(Number);
        return {
          ty: arrayTy(FLOAT64),
          approx: node.options.approx === true,
          at: (_, group) => {
            const seen = ranked(group).map((v) => toFloat(v, ty)!).sort((a, b) => this.#order(a, b, FLOAT64));
            if (seen.length === 0) return [];
            if (Number.isNaN(seen[0]!)) return ps.map(() => NaN);
            return ps.map((p) => {
              const h = (seen.length - 1) * p;
              const low = Math.floor(h);
              return low + 1 >= seen.length ? seen[seen.length - 1]! : seen[low]! + (h - low) * (seen[low + 1]! - seen[low]!);
            });
          },
        };
      }
      case "topK": {
        if (node.distinct) return refuse("topK with distinct, which does not compile (spec §5.3)");
        const k = node.options.n ?? 1;
        const itemTy = orNull(ty, false);
        const arrTy = arrayTy(itemTy);
        return {
          ty: arrTy,
          at: (_, group) => {
            const rows = matching(group);
            const counts = new Map<string, { val: Value; count: number; first: number }>();
            let seq = 0;
            for (const row of rows) {
              const v = arg.at(row, null);
              if (v === null) continue;
              const id = this.#identity(v);
              const entry = counts.get(id);
              if (entry) entry.count++;
              else counts.set(id, { val: ty.kind === "float" && Object.is(v, -0) ? 0 : v, count: 1, first: seq++ });
            }
            const sorted = [...counts.values()].sort((a, b) => (b.count !== a.count ? b.count - a.count : a.first - b.first));
            const top = sorted.slice(0, k);
            for (let i = 1; i < top.length; i++) {
              if (top[i - 1]!.count === top[i]!.count) this.indeterminate.add("order-ties");
            }
            if (sorted.length > k && top.length > 0 && top[top.length - 1]!.count === sorted[k]!.count) {
              this.indeterminate.add("order-ties");
            }
            return top.map((e) => e.val);
          },
        };
      }
      case "windowFunnel": {
        if (node.distinct) return refuse("windowFunnel with distinct, which does not compile (spec §5.3)");
        const winOpt = node.options.window;
        if (winOpt === undefined) return refuse("windowFunnel without window");
        const conds = node.args.slice(1).map((c) => this.prepare(c, cols));
        const windowTicks =
          ty.kind === "date"
            ? BigInt((winOpt as FixedDuration).ns) / 86_400_000_000_000n
            : ty.kind === "time"
              ? BigInt((winOpt as FixedDuration).ns) / (10n ** BigInt(9 - ty.scale))
              : BigInt(winOpt as number);
        return {
          ty: UINT8,
          at: (_, group) => {
            const wfRows: { readonly t: bigint; readonly conds: readonly boolean[] }[] = [];
            for (const row of matching(group)) {
              const tv = arg.at(row, null);
              if (tv === null) continue;
              wfRows.push({
                t: tv as bigint,
                conds: conds.map((c) => c.at(row, null) === true),
              });
            }
            return BigInt(evalWindowFunnelRef(wfRows, windowTicks, node.options.mode));
          },
        };
      }
      case "first": case "last": case "ewm": {
        // The rows with a value, in the order of the reduction (S1, S2): NULL skipped, NaN a value (S3), nothing NULL (S4).
        const order = (node.options.orderBy ?? (node.kernel === "ewm" ? refuse(`${node.kernel} with no order, which does not compile (spec §8.5)`) : [])).map((key) => ({ key, by: this.prepare(key.expr, cols) }));
        const halflife = node.options.halflife;
        const timed = node.kernel === "ewm" && halflife !== undefined && !("rows" in halflife);
        if (node.kernel === "ewm" && !numeric(ty)) return refuse(`ewm of ${ty.text}`);
        const compare = (a: readonly Value[], b: readonly Value[]): number => {
          for (let i = 0; i < order.length; i++) {
            const c = this.#sortKey(a[i]!, b[i]!, order[i]!.key, order[i]!.by.ty);
            if (c !== 0) return c;
          }
          return 0;
        };
        const sorted = (group: readonly Row[] | null): { keys: Value[]; value: Exclude<Value, null> }[] =>
          matching(group)
            .map((row) => ({ keys: order.map(({ by }) => by.at(row, null)), value: arg.at(row, null) }))
            .filter((r): r is { keys: Value[]; value: Exclude<Value, null> } => r.value !== null && !(timed && r.keys[0] === null))
            .sort((a, b) => compare(a.keys, b.keys));
        /** Rows next to each other that tie in the order, with values that differ: which comes first is the server's to say. */
        const ties = (seen: readonly { keys: Value[]; value: Value }[], at: number): boolean =>
          [at - 1, at + 1].some((other) => other >= 0 && other < seen.length && compare(seen[other]!.keys, seen[at]!.keys) === 0 && this.#identity(seen[other]!.value) !== this.#identity(seen[at]!.value));
        if (node.kernel !== "ewm") {
          const nonNullableComposite = ty.kind === "array" || ty.kind === "map";
          return {
            ty: nonNullableComposite ? ty : orNull(ty),
            at: (_, group) => {
              const seen = sorted(group);
              if (!seen.length) return nonNullableComposite ? [] : null;
              const at = node.kernel === "first" ? 0 : seen.length - 1;
              if (ties(seen, at)) this.indeterminate.add("order-ties");
              return seen[at]!.value;
            },
          };
        }
        // Σ wᵢxᵢ / Σ wᵢ in Float64, wᵢ = 2^(−dᵢ / h): dᵢ the rows with a value after row i, or the time from row i to the last of them
        // on the first key of the order, in nanoseconds (decision 0058). Summed in the order of the rows, as the server sums them.
        const scale = timed ? 10n ** BigInt(9 - (order[0]!.by.ty.scale ?? 0)) : 1n;
        return {
          ty: orNull(FLOAT64),
          at: (_, group) => {
            const seen = sorted(group);
            const n = seen.length;
            if (!n) return null;
            // Over a halflife in time rows that tie have one time, and so one weight: their order changes nothing.
            if (!timed && seen.some((_, i) => ties(seen, i))) this.indeterminate.add("order-ties");
            const last = seen[n - 1]!.keys[0] as bigint;
            const exponents = seen.map((r, i) => (timed ? Number((last > (r.keys[0] as bigint) ? last - (r.keys[0] as bigint) : (r.keys[0] as bigint) - last) * scale) / Number(halflife!.ns) : (n - 1 - i) / (halflife as { rows: number }).rows));
            const xs = seen.map((r) => toFloat(r.value, ty)!);
            const ws = exponents.map((e) => 2 ** -e);
            if (xs.some((x, i) => !Number.isFinite(x) && !Number.isNaN(x) && exponents[i]! > 1000)) this.indeterminate.add("ewm-underflow");
            let [top, bottom, size] = [0, 0, 0];
            xs.forEach((x, i) => {
              top += x * ws[i]!;
              bottom += ws[i]!;
              size += Math.abs(x * ws[i]!);
            });
            const v = top / bottom;
            return Number.isFinite(v) ? this.#rounded(v, (n + 1) * (size / bottom)) : v;
          },
        };
      }
      case "argMax": case "argMin": {
        if (node.distinct) return refuse(`${node.kernel} with distinct, which does not compile (spec §5.3)`);
        const ord = node.options.orderBy;
        if (ord?.length) {
          const keys = ord.map((k) => this.prepare(k.expr, cols));
          for (const k of keys) {
            if (/^(array|map|tuple|json|opaque)$/.test(k.ty.kind)) return refuse(`${node.kernel} by ${k.ty.text}`);
          }
          const compareOrd = (a: readonly Value[], b: readonly Value[]): number => {
            for (let i = 0; i < ord.length; i++) {
              const av = a[i]!;
              const bv = b[i]!;
              const kty = keys[i]!.ty;
              const spec = ord[i]!;
              if (av === null || bv === null) {
                if (av === null && bv === null) continue;
                return spec.nulls === "first" ? (av === null ? 1 : -1) : (av !== null ? 1 : -1);
              }
              if (kty.kind === "float") {
                const an = Number.isNaN(av as number);
                const bn = Number.isNaN(bv as number);
                if (an || bn) {
                  if (an && bn) continue;
                  return !an ? 1 : -1;
                }
              }
              const c = this.#order(av, bv, kty);
              if (c !== 0) {
                const wantMax = (node.kernel === "argMax") === (spec.dir === "asc");
                return wantMax ? c : -c;
              }
            }
            return 0;
          };
          return {
            ty: ty.kind === "array" || ty.kind === "map" ? ty : orNull(ty),
            at: (_, group) => {
              const rows = matching(group);
              let best: { readonly val: Exclude<Value, null>; readonly ks: readonly Value[] } | undefined;
              let tiedDiff = false;
              for (const row of rows) {
                const val = arg.at(row, null);
                if (val === null) continue;
                const ks = keys.map((k) => k.at(row, null));
                if (!best) {
                  best = { val, ks };
                  continue;
                }
                const c = compareOrd(ks, best.ks);
                if (c > 0) {
                  best = { val, ks };
                  tiedDiff = false;
                } else if (c === 0 && this.#identity(val) !== this.#identity(best.val)) {
                  tiedDiff = true;
                }
              }
              if (!best) return ty.kind === "array" || ty.kind === "map" ? [] : null;
              if (tiedDiff) this.indeterminate.add("order-ties");
              return best.val;
            },
          };
        }
        const keys = node.args.slice(1).map((k) => this.prepare(k, cols));
        if (!keys.length) return refuse(`${node.kernel} without key arguments`);
        for (const k of keys) {
          if (/^(array|map|tuple|json|opaque)$/.test(k.ty.kind)) return refuse(`${node.kernel} by ${k.ty.text}`);
        }
        const singleKey = keys.length === 1;
        const maximize = node.kernel === "argMax";
        const cmpKey = (a: Value, b: Value, kty: Ty): number => {
          if (a === null || b === null) {
            if (a === null && b === null) return 0;
            return a !== null ? 1 : -1;
          }
          if (kty.kind === "float") {
            const an = Number.isNaN(a as number);
            const bn = Number.isNaN(b as number);
            if (an || bn) {
              if (an && bn) return 0;
              return !an ? 1 : -1;
            }
          }
          const c = this.#order(a, b, kty);
          return maximize ? c : -c;
        };
        const compare = (a: readonly Value[], b: readonly Value[]): number => {
          for (let i = 0; i < keys.length; i++) {
            const c = cmpKey(a[i]!, b[i]!, keys[i]!.ty);
            if (c !== 0) return c;
          }
          return 0;
        };
        return {
          ty: ty.kind === "array" || ty.kind === "map" ? ty : orNull(ty),
          at: (_, group) => {
            const rows = matching(group);
            let best: { readonly val: Exclude<Value, null>; readonly ks: readonly Value[] } | undefined;
            let tiedDiff = false;
            for (const row of rows) {
              const val = arg.at(row, null);
              if (val === null) continue;
              const ks = keys.map((k) => k.at(row, null));
              if (ks.some((k) => k === null)) continue;
              if (singleKey && ks[0] === null) continue;
              if (!best) {
                best = { val, ks };
                continue;
              }
              const c = compare(ks, best.ks);
              if (c > 0) {
                best = { val, ks };
                tiedDiff = false;
              } else if (c === 0 && this.#identity(val) !== this.#identity(best.val)) {
                tiedDiff = true;
              }
            }
            if (!best) return ty.kind === "array" || ty.kind === "map" ? [] : null;
            if (tiedDiff) this.indeterminate.add("order-ties");
            return best.val;
          },
        };
      }
      case "groupArray": case "groupUniqArray": {
        if (node.kernel === "groupUniqArray" && node.distinct) return refuse("groupUniqArray with distinct, which does not compile (spec §5.3)");
        const uniq = node.kernel === "groupUniqArray" || node.distinct;
        const itemTy = orNull(ty, false);
        const arrTy = arrayTy(itemTy);
        return {
          ty: arrTy,
          at: (_, group) => {
            const rows = matching(group);
            const seen = uniq ? new Set<string>() : undefined;
            const out: Value[] = [];
            for (const row of rows) {
              const v = arg.at(row, null);
              if (v === null) continue;
              if (seen) {
                const k = this.#identity(v);
                if (seen.has(k)) continue;
                seen.add(k);
              }
              out.push(ty.kind === "float" && Object.is(v, -0) ? 0 : v);
            }
            return out;
          },
        };
      }
      case "stringAgg": {
        const sep = node.options.sep ?? "";
        return {
          ty: orNull(parseType("String"), true),
          at: (_, group) => {
            const rows = matching(group);
            const seen = node.distinct ? new Set<string>() : undefined;
            const out: string[] = [];
            for (const row of rows) {
              const v = arg.at(row, null);
              if (v === null) continue;
              const s = String(v);
              if (seen) {
                if (seen.has(s)) continue;
                seen.add(s);
              }
              out.push(s);
            }
            return out.length === 0 ? null : out.join(sep);
          },
        };
      }
      case "any": case "anyLast": {
        if (node.distinct) return refuse(`${node.kernel} with distinct, which does not compile (spec §5.3)`);
        return {
          ty: ty.kind === "array" || ty.kind === "map" ? ty : orNull(ty),
          at: (_, group) => {
            const rows = matching(group);
            if (node.kernel === "any") {
              for (const row of rows) {
                const v = arg.at(row, null);
                if (v !== null) return v;
              }
            } else {
              for (let i = rows.length - 1; i >= 0; i--) {
                const v = arg.at(rows[i]!, null);
                if (v !== null) return v;
              }
            }
            return ty.kind === "array" || ty.kind === "map" ? [] : null;
          },
        };
      }
      default: return refuse(`the reference interpreter does not know the kernel ${String(node.kernel)}`);
    }
  }

  /**
   * A float sum. The answer is the same in every order of addition when every partial sum is exact:
   * when the values are whole multiples of one power of two and their magnitudes add up to less than
   * 2^53 of it. Otherwise the order shows, and the case is named. NaN and the infinities do not depend
   * on the order once the finite part cannot overflow.
   */
  /**
   * var, std, cov and corr over values taken as Float64 (S11, decision 0041), in exact arithmetic on those doubles and then
   * rounded once: NULL below ddof + 1 values, or below two pairs for corr (S12); NaN where a value is NaN (S3), or infinite for var,
   * std and corr and for a cov of one pair (a deviation from an infinite mean is inf - inf), while a cov of more pairs with an
   * infinity is not one answer and is named indeterminate; otherwise the formula, where 0/0 is NaN (corr of a side that does not vary). A server computes these by its own algorithm in Float64, and is exact only where a side does not vary, where every
   * deviation is 0: there the result is recorded as exact, and anywhere else with the size of the deviations it is measured
   * against (`floats`), so that a covariance that cancels to nearly 0 is held to that size and not to its own.
   */
  #statistic(kernel: "var" | "std" | "cov" | "corr", ddof: number, seen: readonly number[][]): Value {
    const n = seen.length;
    if (n < (kernel === "corr" ? 2 : ddof + 1)) return null;
    if (seen.some((t) => t.some((v) => !Number.isFinite(v)))) {
      // A NaN among the values is NaN (S3), and an infinity makes var, std and corr NaN, and a covariance of one pair too: it is
      // (x − x)(y − y). A covariance of more pairs with an infinity among them, and no NaN, is NaN or an infinity by the order
      // in which the server meets the rows (experiment E19, infinity.ts).
      if (kernel === "cov" && n >= 2 && !seen.some((t) => t.some((v) => Number.isNaN(v)))) this.indeterminate.add("float-statistic-range");
      return NaN;
    }
    // Where a deviation, a sum of n values or a product of two deviations can pass the largest double, the server's Float64
    // algorithm overflows on the way, to NaN or an infinity by the order it meets the values, and the exact answer is not its.
    const largest = (i: number): number => Math.max(...seen.map((t) => Math.abs(t[i] ?? t[0]!)));
    const [mx, my] = [largest(0), kernel === "cov" || kernel === "corr" ? largest(1) : largest(0)];
    if (n * mx >= Number.MAX_VALUE / 2 || n * my >= Number.MAX_VALUE / 2 || 4 * n * mx * my >= Number.MAX_VALUE) this.indeterminate.add("float-statistic-range");
    const xs = seen.map((t) => rational(t[0]!));
    const ys = kernel === "cov" || kernel === "corr" ? seen.map((t) => rational(t[1]!)) : xs;
    const N = BigInt(n);
    const constant = (values: readonly Rational[]) => values.every((v) => v[0] * values[0]![1] === values[0]![0] * v[1]);
    const still = constant(xs) || constant(ys);
    // n·Σxy − Σx·Σy over a common denominator: the co-moment times n.
    const comoment = (a: readonly Rational[], b: readonly Rational[]): Rational => sub(mul([N, 1n], sumOf(a.map((v, i) => mul(v, b[i]!)))), mul(sumOf(a), sumOf(b)));
    const [xx, yy] = [comoment(xs, xs), comoment(ys, ys)];
    /**
     * The spread of one side, its population standard deviation, as a double: the largest value times √(co-moment / (n·largest)²),
     * a ratio of at most 2, so that nothing passes the range of a double on the way. Asked only of a side that varies.
     */
    const spread = (m: Rational, most: number): number => most * Math.sqrt(toNumber(div(m, mul([N * N, 1n], mul(rational(most), rational(most))))));
    // At the other end of the range: where the square of a side's spread is too small for a Float64 to hold with its digits, the
    // products of deviations the server sums are lost, wholly or in part, and the result is 0, NaN or an infinity by what is left.
    const lost = (m: Rational, most: number): boolean => m[0] !== 0n && spread(m, most) ** 2 < SMALLEST_SQUARE;
    if (lost(xx, mx) || lost(yy, my)) this.indeterminate.add("float-statistic-range");
    if (kernel === "corr") {
      const top = comoment(xs, ys);
      const bottom = mul(xx, yy);
      if (bottom[0] === 0n) return NaN;
      // The square, top² over the product of the two co-moments, is at most 1 and is taken as a rational before it is a double. The
      // product itself can pass the largest double where the answer is plain: of values near 2^255 each co-moment is near 2^512.
      const r = Math.sqrt(toNumber(div(mul(top, top), bottom)));
      return this.#rounded(top[0] < 0n ? -r : r, 1 + n * (mx / spread(xx, mx) + my / spread(yy, my)));
    }
    // The (co)variance: the co-moment over n(n − ddof).
    const over = (m: Rational): Rational => div(m, [N * (N - BigInt(ddof)), 1n]);
    const moment = over(comoment(xs, ys));
    if (still) return this.#exactly(0);
    // The size a statistic is held to (`#rounded`). The server takes each deviation from a mean that is a Float64, so a deviation
    // carries an error of about the last place of the mean, and what is summed from n of them an error of about n times that times
    // the other side's spread. For values near zero that is the size of the deviations; for values far from zero and close to each
    // other it is far more, and the statistic has that many fewer digits (§17, decision 0041).
    const [dx, dy] = [spread(xx, mx), spread(yy, my)];
    if (kernel === "var") return this.#rounded(toNumber(moment), Math.abs(toNumber(moment)) + n * mx * dx);
    if (kernel === "std") {
      const root = Math.sqrt(toNumber(moment));
      return this.#rounded(root, root + n * mx);
    }
    return this.#rounded(toNumber(moment), dx * dy + n * (mx * dy + my * dx));
  }

  #exactly(v: number): number {
    this.floats.exact.add(v);
    return v;
  }
  /** A statistic that is the nearest double to the exact one, and the size it is held to. */
  #rounded(v: number, size: number): number {
    this.floats.rounded.set(v, Math.max(this.floats.rounded.get(v) ?? 0, Math.abs(v), size));
    return v;
  }

  #floatSum(seen: readonly number[]): number {
    // Each value as an odd whole number times a power of two.
    const finite = seen.filter((v) => Number.isFinite(v) && v !== 0).map((v): [bigint, number] => {
      let [m, e] = parts(v);
      for (; m % 2n === 0n; m /= 2n) e++;
      return [m, e];
    });
    if (finite.length) {
      const least = Math.min(...finite.map(([, e]) => e));
      const magnitude = finite.reduce((sum, [m, e]) => sum + ((m < 0n ? -m : m) << BigInt(e - least)), 0n);
      if (magnitude >= 1n << 53n) this.indeterminate.add("float-sum-order");
    }
    return seen.reduce((sum, v) => sum + v, 0);
  }

  // ---- verbs (spec §5.2) -----------------------------------------------------------

  run(node: PlanNode): Rel {
    switch (node.kind) {
      case "scan": {
        const found = this.#tables.get(`${node.database}.${node.table}`);
        if (!found) return refuse(`there is no table ${node.database}.${node.table}`);
        if (node.sample !== undefined) return refuse("sample() requires a MergeTree table with SAMPLE BY (verified directly in engine.test.ts)");
        const cols = found.columns.map(({ name, type }) => ({ name, ty: parseType(type) }));
        return { cols, rows: found.rows.map((row) => row.map((cell, i) => fromCanonical(cell, cols[i]!.ty))), ranks: null };
      }
      case "filter": {
        const source = this.run(node.source);
        // Variadic predicates are ANDed, and a row stays when every one is true: NULL does not pass.
        const criteria = node.predicates.map((predicate) => this.#criteria(predicate)).filter((left) => left !== null);
        const was = this.#relation;
        this.#relation = source.rows;
        let tests: Prepared[];
        try {
          tests = criteria.map((left) => this.prepare(left, source.cols));
        } finally {
          this.#relation = was;
        }
        const keep = source.rows.map((row) => tests.every((test) => test.at(row, null) === true));
        // Right after a join, a predicate that reads one side the server may push into that side, and test on every row of it.
        if (source.joined) {
          const { sides, from } = source.joined;
          criteria.forEach((one, k) => {
            const read = new Set(columnsOf(one).map((name) => source.cols.findIndex((col) => col.name === name)).filter((i) => i >= 0).map((i) => from[i]![0]));
            if (read.size !== 1) return;
            const [mine] = read;
            this.#failsOnAny(sides[mine!].rows.map((row) => from.map(([side, i]) => (side === mine ? row[i]! : null))), tests[k]!);
          });
        }
        return { cols: source.cols, rows: source.rows.filter((_, i) => keep[i]), ranks: source.ranks && source.ranks.filter((_, i) => keep[i]) };
      }
      case "project": {
        const source = this.run(node.source);
        // Every expression reads the input: one assign cannot see what it is itself assigning. A window reads every row of it.
        const was = this.#relation;
        this.#relation = source.rows;
        let made: { name: string; ty: Ty; reduced?: boolean; loose: boolean; approx?: boolean; fastMath: boolean; at: Prepared["at"] }[];
        try {
          made = node.exprs.map(([name, expr]) => ({ name, ...this.prepare(expr, source.cols), loose: this.#loose(expr, source.cols), fastMath: this.#fastMath(expr, source.cols) }));
        } finally {
          this.#relation = was;
        }
        const out: { name: string; ty: Ty; reduced?: boolean; loose?: boolean; approx?: boolean; fastMath?: boolean; at: Prepared["at"] }[] = [];
        if (node.mode === "select") out.push(...made);
        else {
          source.cols.forEach((col, i) => out.push(made.find((m) => m.name === col.name) ?? { name: col.name, ty: col.ty, reduced: col.reduced === true, loose: col.loose === true, approx: col.approx === true, fastMath: col.fastMath === true, at: (row) => row![i]! }));
          out.push(...made.filter((m) => !source.cols.some((col) => col.name === m.name)));
        }
        return { cols: out.map(({ name, ty, reduced, loose, approx, fastMath }) => ({ name, ty, reduced: reduced === true, loose: loose === true, approx: approx === true, fastMath: fastMath === true })), rows: source.rows.map((row) => out.map((col) => col.at(row, null))), ranks: source.ranks };
      }
      case "explode": {
        const source = this.run(node.source);
        const srcIdx = source.cols.findIndex((c) => c.name === node.column);
        if (srcIdx < 0) return refuse(`explode missing column ${node.column}`);
        const srcCol = source.cols[srcIdx]!;
        if (srcCol.ty.kind !== "array" || !srcCol.ty.item) return refuse(`explode non-array ${srcCol.ty.text}`);
        const itemTy = srcCol.ty.item;
        const composite = itemTy.kind === "array" || itemTy.kind === "map";
        const outTy = node.outer && !composite ? orNull(itemTy, true) : itemTy;
        const outCol = { name: node.as, ty: outTy };
        const replaceIdx = source.cols.findIndex((c) => c.name === node.as);
        const cols = replaceIdx >= 0 ? source.cols.map((c, i) => (i === replaceIdx ? outCol : c)) : [...source.cols, outCol];
        const emptyVal: Value = !composite ? null : [];
        const rows: Row[] = [];
        for (const row of source.rows) {
          const arr = row[srcIdx] as readonly Value[];
          if (arr.length === 0) {
            if (node.outer) {
              const outRow = replaceIdx >= 0 ? row.map((v, i) => (i === replaceIdx ? emptyVal : v)) : [...row, emptyVal];
              rows.push(outRow);
            }
            continue;
          }
          for (const el of arr) {
            const outRow = replaceIdx >= 0 ? row.map((v, i) => (i === replaceIdx ? el : v)) : [...row, el];
            rows.push(outRow);
          }
        }
        return { cols, rows, ranks: null };
      }
      case "unpivot": {
        const source = this.run(node.source);
        const srcIdxs = node.columns.map((name) => {
          const i = source.cols.findIndex((c) => c.name === name);
          if (i < 0) return refuse(`unpivot missing column ${name}`);
          return i;
        });
        const unionTy = (a: Ty, b: Ty): Ty => {
          const nulls = a.nullable || b.nullable;
          if (isNonScalarOuterTy(a) && a.text === b.text) return a;
          if (a.text === b.text) return orNull(a, nulls);
          if (a.kind === "array" && b.kind === "array" && a.item && b.item) return arrayTy(unionTy(a.item, b.item));
          if (a.kind === "map" && b.kind === "map" && a.key && b.key && a.item && b.item) {
            const k = unionTy(a.key, b.key);
            const v = unionTy(a.item, b.item);
            return parseType(`Map(${k.text}, ${v.nullable ? `Nullable(${v.text})` : v.text})`);
          }
          if (a.kind === "tuple" && b.kind === "tuple" && a.elements && b.elements && a.elements.length === b.elements.length) {
            const elems = a.elements.map((ea, i) => unionTy(ea, b.elements![i]!));
            const sameNames =
              a.elementNames !== undefined &&
              b.elementNames !== undefined &&
              a.elementNames.length === elems.length &&
              b.elementNames.length === elems.length &&
              a.elementNames.every((n, i) => n !== undefined && n === b.elementNames![i]);
            const body = elems.map((el, i) => {
              const tText = el.nullable ? `Nullable(${el.text})` : el.text;
              return sameNames ? `${a.elementNames![i]!} ${tText}` : tText;
            });
            return parseType(`Tuple(${body.join(", ")})`);
          }
          const kinds = `${a.kind} ${b.kind}`;
          if (kinds === "float float") return parseType(nulls ? "Nullable(Float64)" : "Float64");
          if (kinds === "int int") {
            const bits = Math.max(a.bits, b.bits);
            const to = a.signed === b.signed ? `${a.signed ? "Int" : "UInt"}${bits}` : (() => { const w = Math.max(bits, (a.signed ? b : a).bits * 2); return w <= 256 ? `Int${w}` : undefined; })();
            if (!to) return refuse("no common int type");
            return parseType(nulls ? `Nullable(${to})` : to);
          }
          if (kinds === "int float" || kinds === "float int") {
            const intSide = a.kind === "int" ? a : b;
            if (intSide.bits > 32) return refuse("no lossless int+float unpivot type");
            return parseType(nulls ? "Nullable(Float64)" : "Float64");
          }
          if (kinds === "decimal decimal") {
            const s = Math.max(a.scale, b.scale);
            const p = Math.max(a.bits - a.scale, b.bits - b.scale) + s;
            const w = p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : p <= 76 ? 76 : 0;
            if (!w) return refuse("no common decimal type");
            return parseType(nulls ? `Nullable(Decimal(${w}, ${s}))` : `Decimal(${w}, ${s})`);
          }
          if (kinds === "decimal int" || kinds === "int decimal") {
            const [d, n] = a.kind === "decimal" ? [a, b] : [b, a];
            const digits = n.bits <= 8 ? 3 : n.bits <= 16 ? 5 : n.bits <= 32 ? 10 : n.bits <= 64 ? 20 : n.bits <= 128 ? 39 : 78;
            const p = Math.max(d.bits - d.scale, digits) + d.scale;
            const w = p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : p <= 76 ? 76 : 0;
            if (!w) return refuse("no common decimal+int type");
            return parseType(nulls ? `Nullable(Decimal(${w}, ${d.scale}))` : `Decimal(${w}, ${d.scale})`);
          }
          if (kinds === "string string" || kinds === "enum string" || kinds === "string enum" || kinds === "enum enum") return parseType(nulls ? "Nullable(String)" : "String");
          if (kinds === "ip ip") return parseType(nulls ? "Nullable(IPv6)" : "IPv6");
          if (kinds === "date date") return parseType(nulls ? "Nullable(Date32)" : "Date32");
          if (kinds === "time time") {
            const tzA = /'([^']*)'/.exec(a.text)?.[1];
            const tzB = /'([^']*)'/.exec(b.text)?.[1];
            if (tzA !== tzB) return refuse(`incompatible unpivot timezones ${a.text} and ${b.text}`);
            const p = Math.max(a.scale, b.scale);
            const base = tzA ? `DateTime64(${p}, '${tzA}')` : `DateTime64(${p})`;
            return parseType(nulls ? `Nullable(${base})` : base);
          }
          return refuse(`no unpivot type for ${a.text} and ${b.text}`);
        };
        const castUnion = (v: Value, fromTy: Ty, toTy: Ty): Value => {
          if (v === null) return null;
          if (fromTy.text === toTy.text) return v;
          if (fromTy.text.startsWith("FixedString") && toTy.text === "String") return (v as string).replace(/\0+$/, "");
          if (fromTy.text === "IPv4" && toTy.text === "IPv6") return `::ffff:${v as string}`;
          if (fromTy.kind === "array" && toTy.kind === "array") return (v as readonly Value[]).map((el) => castUnion(el, fromTy.item!, toTy.item!));
          if (fromTy.kind === "map" && toTy.kind === "map") {
            return (v as readonly (readonly [Value, Value])[]).map(([k, mv]) => [castUnion(k, fromTy.key!, toTy.key!), castUnion(mv, fromTy.item!, toTy.item!)] as const);
          }
          return castValue(v, fromTy, toTy);
        };
        let valTy = source.cols[srcIdxs[0]!]!.ty;
        for (let i = 1; i < srcIdxs.length; i++) valTy = unionTy(valTy, source.cols[srcIdxs[i]!]!.ty);
        const unpivoted = new Set(node.columns);
        const keepIdxs: number[] = [];
        const keepCols: Col[] = [];
        source.cols.forEach((c, i) => {
          if (!unpivoted.has(c.name)) {
            keepIdxs.push(i);
            keepCols.push(c);
          }
        });
        const cols: Col[] = [...keepCols, { name: node.nameAs, ty: STRING }, { name: node.valueAs, ty: valTy }];
        const rows: Row[] = [];
        for (const row of source.rows) {
          const base = keepIdxs.map((i) => row[i]!);
          for (let k = 0; k < node.columns.length; k++) {
            const sIdx = srcIdxs[k]!;
            rows.push([...base, node.columns[k]!, castUnion(row[sIdx]!, source.cols[sIdx]!.ty, valTy)]);
          }
        }
        return { cols, rows, ranks: null };
      }
      case "drop": case "rename": {
        const source = this.run(node.source);
        const names = new Map(node.kind === "rename" ? node.pairs : []);
        const gone = new Set(node.kind === "drop" ? node.names : []);
        const kept = source.cols.map((col, i) => ({ col, i })).filter(({ col }) => !gone.has(col.name));
        return { cols: kept.map(({ col }) => ({ ...col, name: names.get(col.name) ?? col.name })), rows: source.rows.map((row) => kept.map(({ i }) => row[i]!)), ranks: source.ranks };
      }
      case "aggregate": {
        const source = this.run(node.source);
        const keys = node.keys.map(([name, expr]) => ({ name, ...this.prepare(expr, source.cols), loose: this.#loose(expr, source.cols), fastMath: this.#fastMath(expr, source.cols) }));
        const measures = node.measures.map(([name, expr]) => ({ name, ...this.prepare(expr, source.cols), loose: this.#loose(expr, source.cols), fastMath: this.#fastMath(expr, source.cols) }));
        if (node.bucket !== null) {
          const b = node.bucket;
          if (b.on.kind !== "col") return refuse("resample bucket.on is not a column");
          const onExpr = this.prepare(b.on, source.cols);
          const mapper = bucketMapper(onExpr.ty, b.every, b.tz, b.label, false);
          const fill = b.fill;
          if ((fill.policy === "zero" || fill.policy === "linear") && measures.some((m) => !numeric(m.ty))) {
            return refuse(`fill: ${fill.policy} on non-numeric measure`);
          }
          const series = new Map<string, { byKey: Value[]; buckets: Map<bigint, Row[]> }>();
          for (const row of source.rows) {
            const onVal = onExpr.at(row, null);
            if (onVal === null) continue;
            const byKey = keys.map((k) => k.at(row, null));
            if (node.dropNullKeys && byKey.some((v) => v === null)) continue;
            const byId = byKey.map((v) => this.#identity(v)).join("\u0000");
            let entry = series.get(byId);
            if (!entry) {
              entry = { byKey: byKey.map(canonicalKey), buckets: new Map() };
              series.set(byId, entry);
            }
            const k = mapper.indexOf(onVal as bigint);
            const list = entry.buckets.get(k) ?? [];
            list.push(row);
            entry.buckets.set(k, list);
          }
          const cap = fill.stalenessCap ? BigInt(fill.stalenessCap.ns) : undefined;
          const outMeasureCols = measures.map(({ name, ty, reduced, loose, approx, fastMath }) => {
            let outTy = ty;
            if (fill.policy === "linear") outTy = parseType(ty.nullable || cap !== undefined ? "Nullable(Float64)" : "Float64");
            else if (cap !== undefined) outTy = orNull(ty, true);
            return { name, ty: outTy, reduced: reduced === true, loose, approx: approx === true, fastMath: fastMath === true };
          });
          const outCols = [
            { name: b.on.name, ty: mapper.outTy, loose: false, approx: false, fastMath: false },
            ...keys.map(({ name, ty, loose, approx, fastMath }) => ({ name, ty, loose, approx: approx === true, fastMath: fastMath === true })),
            ...outMeasureCols,
          ];
          const zeroOf = (ty: Ty): Value => (ty.kind === "float" ? 0 : 0n);
          const rows: Row[] = [];
          for (const { byKey, buckets } of series.values()) {
            const ks = [...buckets.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            const evaluated = new Map<bigint, Value[]>();
            for (const k of ks) evaluated.set(k, measures.map((m) => m.at(null, buckets.get(k)!)));
            if (fill.policy === "none") {
              for (const k of ks) {
                const label = mapper.labelOf(k);
                if (!inTimeRange(label, mapper.outTy)) this.indeterminate.add("time-out-of-range");
                rows.push([label, ...byKey, ...evaluated.get(k)!]);
              }
              continue;
            }
            if (!ks.length) continue;
            const [minK, maxK] = [ks[0]!, ks[ks.length - 1]!];
            let pi = 0;
            for (let k = minK; k <= maxK; k += 1n) {
              while (pi + 1 < ks.length && ks[pi + 1]! <= k) pi++;
              const label = mapper.labelOf(k);
              if (!inTimeRange(label, mapper.outTy)) this.indeterminate.add("time-out-of-range");
              const present = evaluated.get(k);
              if (present !== undefined) {
                const vals = fill.policy === "linear" ? present.map((v, j) => toFloat(v, measures[j]!.ty)) : present;
                rows.push([label, ...byKey, ...vals]);
                continue;
              }
              const prevK = ks[pi]!;
              const prevLabel = mapper.labelOf(prevK);
              if (cap !== undefined && mapper.instantNs(label) - mapper.instantNs(prevLabel) > cap) {
                rows.push([label, ...byKey, ...measures.map(() => null)]);
                continue;
              }
              if (fill.policy === "zero") {
                rows.push([label, ...byKey, ...measures.map((m) => zeroOf(m.ty))]);
              } else if (fill.policy === "locf") {
                rows.push([label, ...byKey, ...evaluated.get(prevK)!]);
              } else {
                const nextK = ks[pi + 1]!;
                const prevVals = evaluated.get(prevK)!;
                const nextVals = evaluated.get(nextK)!;
                const frac = Number(k - prevK) / Number(nextK - prevK);
                const interp = measures.map((m, j): Value => {
                  const pv = toFloat(prevVals[j]!, m.ty);
                  const nv = toFloat(nextVals[j]!, m.ty);
                  if (pv === null || nv === null) return null;
                  return pv + (nv - pv) * frac;
                });
                rows.push([label, ...byKey, ...interp]);
              }
            }
          }
          return { cols: outCols, rows, ranks: null };
        }
        // NULL is a key value and forms a group (S5). With no keys the whole frame is one group, rows or no rows (S4).
        if (node.modifier !== undefined) {
          const keptRows = source.rows.filter((row) => !node.dropNullKeys || keys.every((k) => k.at(row, null) !== null));
          const outCols = [
            ...keys.map(({ name, ty, loose, approx, fastMath }) => ({ name, ty: orNull(ty, true), loose, approx: approx === true, fastMath: fastMath === true })),
            ...measures.map(({ name, ty, reduced, loose, approx, fastMath }) => ({ name, ty, reduced: reduced === true, loose, approx: approx === true, fastMath: fastMath === true })),
          ];
          if (keptRows.length === 0) return { cols: outCols, rows: [], ranks: null };
          const K = keys.length;
          const masks: number[] = [];
          if (node.modifier === "rollup") {
            for (let len = K; len >= 0; len--) {
              let m = 0;
              for (let bit = 0; bit < len; bit++) m |= 1 << bit;
              masks.push(m);
            }
          } else {
            for (let m = (1 << K) - 1; m >= 0; m--) masks.push(m);
          }
          const outRows: Row[] = [];
          for (const mask of masks) {
            const groups = new Map<string, { key: Value[]; rows: Row[] }>();
            for (const row of keptRows) {
              const key: Value[] = [];
              const idParts: string[] = [];
              for (let k = 0; k < K; k++) {
                if ((mask & (1 << k)) !== 0) {
                  const v = keys[k]!.at(row, null);
                  key.push(canonicalKey(v));
                  idParts.push(this.#identity(v));
                } else {
                  key.push(null);
                  idParts.push("\u0002G");
                }
              }
              const id = idParts.join("\u0000");
              const g = groups.get(id) ?? { key, rows: [] };
              g.rows.push(row);
              groups.set(id, g);
            }
            for (const g of groups.values()) {
              outRows.push([...g.key, ...measures.map((m) => m.at(null, g.rows))]);
            }
          }
          return { cols: outCols, rows: outRows, ranks: null };
        }
        const groups = new Map<string, { key: Value[]; rows: Row[] }>();
        if (keys.length === 0) groups.set("", { key: [], rows: [] });
        for (const row of source.rows) {
          const key = keys.map((k) => k.at(row, null));
          if (node.dropNullKeys && key.some((v) => v === null)) continue;
          const id = key.map((v) => this.#identity(v)).join("\u0000");
          // A float key is the value it means: every NaN one, and -0 the value 0 (S5).
          const group = groups.get(id) ?? { key: key.map(canonicalKey), rows: [] };
          group.rows.push(row);
          groups.set(id, group);
        }
        return {
          cols: [...keys.map(({ name, ty, loose, approx, fastMath }) => ({ name, ty, loose, approx: approx === true, fastMath: fastMath === true })), ...measures.map(({ name, ty, reduced, loose, approx, fastMath }) => ({ name, ty, reduced: reduced === true, loose, approx: approx === true, fastMath: fastMath === true }))],
          rows: [...groups.values()].map((group) => [...group.key, ...measures.map((m) => m.at(null, group.rows))]),
          ranks: null,
        };
      }
      // A law writes nothing. One that compiled without a check or an assumption was proved: it holds of these rows, or the
      // proof that let it through is wrong (spec §8.3, §8.4).
      case "expect": {
        const source = this.run(node.source);
        for (const { law, atLeast } of node.laws) {
          if (atLeast !== "proved" || law.kind === "causal") continue;
          let broken = false;
          if (law.kind === "unique" || law.kind === "notNull") {
            const at = (law.kind === "unique" ? law.keys : law.columns).map((name) => source.cols.findIndex((col) => col.name === name));
            const ids = source.rows.map((row) => at.map((i) => this.#identity(row[i]!)).join("\u0000"));
            broken = law.kind === "unique" ? new Set(ids).size !== ids.length : source.rows.some((row) => at.some((i) => row[i] === null));
          } else if (law.kind === "between" || law.kind === "in") {
            const i = source.cols.findIndex((col) => col.name === law.column);
            const ty = source.cols[i]!.ty;
            const boundFraction = (b: number | string | boolean): readonly [bigint, bigint] | undefined => {
              if (typeof b === "number") return fraction(b, FLOAT64);
              if (typeof b === "string") {
                if (/^-?\d+$/.test(b)) return [BigInt(b), 1n];
                if (/^-?\d+\.\d+$/.test(b)) {
                  const [w, f] = b.split(".") as [string, string];
                  return [BigInt(w + f), 10n ** BigInt(f.length)];
                }
                const n = Number(b);
                if (Number.isFinite(n)) return fraction(n, FLOAT64);
              }
              return undefined;
            };
            const parseDateDays = (s: string): bigint | undefined => {
              const m = /^(-?\d{4,6})-(\d{2})-(\d{2})$/.exec(s);
              return m ? BigInt(daysFromYMD(Number(m[1]), Number(m[2]), Number(m[3]))) : undefined;
            };
            const parseTimeNs = (s: string): bigint | undefined => {
              const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/.exec(s);
              if (!m) return undefined;
              const ms = Date.parse(`${m[1]}T${m[2]}${m[4]}`);
              if (!Number.isFinite(ms)) return undefined;
              return BigInt(ms) * 1_000_000n + BigInt((m[3] ?? "").padEnd(9, "0"));
            };
            const cmpVal = (v: Exclude<Value, null>, b: number | string | boolean): number | undefined => {
              if (ty.kind === "int" || ty.kind === "float" || ty.kind === "decimal") {
                if (typeof v === "number" && Number.isNaN(v)) return undefined;
                if (v === Infinity) return 1;
                if (v === -Infinity) return -1;
                const bf = boundFraction(b);
                if (!bf) return undefined;
                const [nv, dv] = fraction(v as bigint | number, ty);
                const diff = nv * bf[1] - bf[0] * dv;
                return diff < 0n ? -1 : diff > 0n ? 1 : 0;
              }
              if (ty.kind === "date") {
                const d = typeof b === "string" ? parseDateDays(b) : undefined;
                if (d === undefined) return undefined;
                return (v as bigint) < d ? -1 : (v as bigint) > d ? 1 : 0;
              }
              if (ty.kind === "time") {
                const ns = typeof b === "string" ? parseTimeNs(b) : undefined;
                if (ns === undefined) return undefined;
                const vNs = (v as bigint) * 10n ** BigInt(9 - ty.scale);
                return vNs < ns ? -1 : vNs > ns ? 1 : 0;
              }
              if (ty.kind === "string" || ty.kind === "enum" || ty.kind === "uuid" || ty.kind === "ip") {
                return typeof b === "string" ? this.#order(v, b, ty) : undefined;
              }
              if (ty.kind === "bool") {
                return typeof b === "boolean" ? (v === b ? 0 : (v ? 1 : -1)) : undefined;
              }
              return undefined;
            };
            if (law.kind === "between") {
              broken = source.rows.some((row) => {
                const v = row[i]!;
                if (v === null) return false;
                if (law.min !== undefined) {
                  const c = cmpVal(v, law.min);
                  if (c === undefined || !(law.minExclusive ? c > 0 : c >= 0)) return true;
                }
                if (law.max !== undefined) {
                  const c = cmpVal(v, law.max);
                  if (c === undefined || !(law.maxExclusive ? c < 0 : c <= 0)) return true;
                }
                return false;
              });
            } else {
              broken = source.rows.some((row) => {
                const v = row[i]!;
                if (v === null) return false;
                return !law.values.some((m) => cmpVal(v, m) === 0);
              });
            }
          } else {
            const i = source.cols.findIndex((col) => col.name === law.column);
            const re = new RegExp(law.pattern, "su");
            broken = source.rows.some((row) => row[i] !== null && !re.test(String(row[i])));
          }
          if (broken) throw new Error(`The law ${JSON.stringify(law)} was proved, and these rows break it.`);
        }
        return source;
      }
      case "distinct": {
        const source = this.run(node.source);
        const seen = new Map<string, Row>();
        for (const row of source.rows) {
          const id = row.map((v) => this.#identity(v)).join("\u0000");
          if (!seen.has(id)) seen.set(id, row.map(canonicalKey));
        }
        return { cols: source.cols, rows: [...seen.values()], ranks: null };
      }
      case "sort": {
        const source = this.run(node.source);
        const was = this.#relation;
        this.#relation = source.rows;
        let keys: { key: SortKey; ty: Ty; reduced?: boolean; at: Prepared["at"]; loose: boolean }[];
        try {
          keys = node.keys.map((key) => ({ key, ...this.prepare(key.expr, source.cols), loose: this.#loose(key.expr, source.cols) }));
        } finally {
          this.#relation = was;
        }
        const keyed = source.rows.map((row) => ({ row, by: keys.map((k) => k.at(row, null)) }));
        const order = (a: Value[], b: Value[]): number => {
          for (const [i, { key, ty }] of keys.entries()) {
            const c = this.#sortKey(a[i]!, b[i]!, key, ty);
            if (c !== 0) return c;
          }
          return 0;
        };
        keyed.sort((a, b) => order(a.by, b.by));
        let rank = 0;
        const ranks = keyed.map((entry, i) => {
          if (i === 0) return rank;
          const prev = keyed[i - 1]!.by;
          const cur = entry.by;
          const diff = order(prev, cur);
          if (diff !== 0) {
            for (const [k, { key, ty, loose }] of keys.entries()) {
              const c = this.#sortKey(prev[k]!, cur[k]!, key, ty);
              if (loose && prev[k] !== null && cur[k] !== null && this.#nearStatistic(prev[k]!, ty, true, cur[k]!, ty, true)) {
                this.indeterminate.add("float-statistic-step");
                break;
              }
              if (c !== 0) break;
            }
            return ++rank;
          }
          return rank;
        });
        return { cols: source.cols, rows: keyed.map((entry) => entry.row), ranks };
      }
      case "limit": {
        const source = this.run(node.source);
        const [from, to] = [node.offset, node.offset + node.n];
        // A cut between two rows the order does not separate takes either, unless they are the same row anyway.
        for (const at of [from, to]) {
          if (node.n === 0 || at <= 0 || at >= source.rows.length) continue;
          const rank = source.ranks ? source.ranks[at] : 0;
          const tied = source.rows.filter((_, i) => (source.ranks ? source.ranks[i] : 0) === rank);
          const before = source.ranks ? source.ranks[at - 1] === rank : true;
          if (before && new Set(tied.map((row) => row.map((v) => (v === null ? "null" : `${typeof v} ${Object.is(v, -0) ? "-0" : String(v)}`)).join("\u0000"))).size > 1) this.indeterminate.add("limit-arbitrary");
        }
        return { cols: source.cols, rows: source.rows.slice(from, to), ranks: source.ranks && source.ranks.slice(from, to) };
      }
      case "limitBy": {
        const source = this.run(node.source);
        const byIdx = node.by.map((name) => source.cols.findIndex((c) => c.name === name));
        const groups = new Map<string, { rows: Row[]; ranks: number[] }>();
        source.rows.forEach((row, idx) => {
          const gid = byIdx.map((i) => this.#identity(row[i]!)).join("\u0000");
          let g = groups.get(gid);
          if (!g) { g = { rows: [], ranks: [] }; groups.set(gid, g); }
          g.rows.push(row);
          g.ranks.push(source.ranks ? source.ranks[idx]! : 0);
        });
        for (const g of groups.values()) {
          for (const at of [node.offset, node.offset + node.n]) {
            if (node.n === 0 || at <= 0 || at >= g.rows.length) continue;
            const rank = g.ranks[at]!;
            if (g.ranks[at - 1] === rank) {
              const tied = g.rows.filter((_, i) => g.ranks[i] === rank);
              if (new Set(tied.map((r) => r.map((v) => (v === null ? "null" : `${typeof v} ${Object.is(v, -0) ? "-0" : String(v)}`)).join("\u0000"))).size > 1) {
                this.indeterminate.add("limit-arbitrary");
              }
            }
          }
        }
        const counts = new Map<string, number>();
        const rows: Row[] = [];
        const ranks: number[] | null = source.ranks ? [] : null;
        source.rows.forEach((row, idx) => {
          const gid = byIdx.map((i) => this.#identity(row[i]!)).join("\u0000");
          const seen = counts.get(gid) ?? 0;
          counts.set(gid, seen + 1);
          if (seen >= node.offset && seen < node.offset + node.n) {
            rows.push(row);
            if (ranks) ranks.push(source.ranks![idx]!);
          }
        });
        return { cols: source.cols, rows, ranks };
      }
      case "join": return this.#join(node);
      case "asofJoin": return this.#asofJoin(node);
      case "union": {
        const inputs = node.inputs.map((inp) => this.run(inp));
        if (node.byName) {
          const unionTy = (a: Ty, b: Ty): Ty => {
            const nulls = a.nullable || b.nullable;
            if (a.text === b.text) return a.kind === "array" || a.kind === "map" ? orNull(a, false) : orNull(a, nulls);
            if (a.kind === "array" && b.kind === "array" && a.item && b.item) return arrayTy(unionTy(a.item, b.item));
            if (a.kind === "map" && b.kind === "map" && a.key && b.key && a.item && b.item) {
              const k = unionTy(a.key, b.key);
              const v = unionTy(a.item, b.item);
              return parseType(`Map(${k.text}, ${v.nullable ? `Nullable(${v.text})` : v.text})`);
            }
            if (a.kind === "tuple" && b.kind === "tuple" && a.elements && b.elements && a.elements.length === b.elements.length) {
              const elems = a.elements.map((ea, i) => unionTy(ea, b.elements![i]!));
              const sameNames =
                a.elementNames !== undefined &&
                b.elementNames !== undefined &&
                a.elementNames.length === elems.length &&
                b.elementNames.length === elems.length &&
                a.elementNames.every((n, i) => n !== undefined && n === b.elementNames![i]);
              const body = elems.map((el, i) => {
                const tText = el.nullable ? `Nullable(${el.text})` : el.text;
                return sameNames ? `${a.elementNames![i]!} ${tText}` : tText;
              });
              const baseText = `Tuple(${body.join(", ")})`;
              return parseType(nulls ? `Nullable(${baseText})` : baseText);
            }
            const kinds = `${a.kind} ${b.kind}`;
            if (kinds === "float float") return parseType(nulls ? "Nullable(Float64)" : "Float64");
            if (kinds === "int int") {
              const bits = Math.max(a.bits, b.bits);
              const to = a.signed === b.signed ? `${a.signed ? "Int" : "UInt"}${bits}` : (() => { const w = Math.max(bits, (a.signed ? b : a).bits * 2); return w <= 256 ? `Int${w}` : undefined; })();
              if (!to) return refuse("no common int type");
              return parseType(nulls ? `Nullable(${to})` : to);
            }
            if (kinds === "int float" || kinds === "float int") {
              const intSide = a.kind === "int" ? a : b;
              if (intSide.bits > 32) return refuse("no lossless int+float union type");
              return parseType(nulls ? "Nullable(Float64)" : "Float64");
            }
            if (kinds === "decimal decimal") {
              const s = Math.max(a.scale, b.scale);
              const p = Math.max(a.bits - a.scale, b.bits - b.scale) + s;
              const w = p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : p <= 76 ? 76 : 0;
              if (!w) return refuse("no common decimal type");
              return parseType(nulls ? `Nullable(Decimal(${w}, ${s}))` : `Decimal(${w}, ${s})`);
            }
            if (kinds === "decimal int" || kinds === "int decimal") {
              const [d, n] = a.kind === "decimal" ? [a, b] : [b, a];
              const digits = n.bits <= 8 ? 3 : n.bits <= 16 ? 5 : n.bits <= 32 ? 10 : n.bits <= 64 ? 20 : n.bits <= 128 ? 39 : 78;
              const p = Math.max(d.bits - d.scale, digits) + d.scale;
              const w = p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : p <= 76 ? 76 : 0;
              if (!w) return refuse("no common decimal+int type");
              return parseType(nulls ? `Nullable(Decimal(${w}, ${d.scale}))` : `Decimal(${w}, ${d.scale})`);
            }
            if (kinds === "string string" || kinds === "enum string" || kinds === "string enum" || kinds === "enum enum") return parseType(nulls ? "Nullable(String)" : "String");
            if (kinds === "ip ip") return parseType(nulls ? "Nullable(IPv6)" : "IPv6");
            if (kinds === "date date") return parseType(nulls ? "Nullable(Date32)" : "Date32");
            if (kinds === "time time") {
              const tzA = /'([^']*)'/.exec(a.text)?.[1];
              const tzB = /'([^']*)'/.exec(b.text)?.[1];
              if (tzA !== tzB) return refuse(`incompatible union timezones ${a.text} and ${b.text}`);
              const p = Math.max(a.scale, b.scale);
              const base = tzA ? `DateTime64(${p}, '${tzA}')` : `DateTime64(${p})`;
              return parseType(nulls ? `Nullable(${base})` : base);
            }
            return refuse(`no unionByName type for ${a.text} and ${b.text}`);
          };
          const castUnion = (v: Value, fromTy: Ty, toTy: Ty): Value => {
            if (v === null) return null;
            if (fromTy.text === toTy.text) return v;
            if (fromTy.text.startsWith("FixedString") && toTy.text === "String") return (v as string).replace(/\0+$/, "");
            if (fromTy.text === "IPv4" && toTy.text === "IPv6") return `::ffff:${v as string}`;
            if (fromTy.kind === "array" && toTy.kind === "array") return (v as readonly Value[]).map((el) => castUnion(el, fromTy.item!, toTy.item!));
            if (fromTy.kind === "map" && toTy.kind === "map") {
              return (v as readonly (readonly [Value, Value])[]).map(([k, mv]) => [castUnion(k, fromTy.key!, toTy.key!), castUnion(mv, fromTy.item!, toTy.item!)] as const);
            }
            if (fromTy.kind === "tuple" && toTy.kind === "tuple" && fromTy.elements && toTy.elements && fromTy.elements.length === toTy.elements.length) {
              return (v as readonly Value[]).map((el, i) => castUnion(el, fromTy.elements![i]!, toTy.elements![i]!));
            }
            return castValue(v, fromTy, toTy);
          };
          const order: string[] = [];
          const maps = inputs.map((inp) => {
            const m = new Map<string, { col: Col; idx: number }>();
            inp.cols.forEach((col, idx) => {
              if (!order.includes(col.name)) order.push(col.name);
              m.set(col.name, { col, idx });
            });
            return m;
          });
          const allowMissing = node.allowMissing ?? true;
          const cols: Col[] = order.map((name) => {
            let ty: Ty | undefined;
            let fastMath = false;
            let missing = false;
            for (const m of maps) {
              const entry = m.get(name);
              if (!entry) {
                if (!allowMissing) refuse(`unionByName missing column ${name}`);
                missing = true;
                continue;
              }
              if (entry.col.fastMath) fastMath = true;
              ty = ty ? unionTy(ty, entry.col.ty) : entry.col.ty;
            }
            const outTy = missing ? orOuterNull(ty!) : ty!;
            return { name, ty: outTy, loose: false, approx: false, fastMath };
          });
          const rows: Row[] = [];
          inputs.forEach((inp, bi) => {
            const m = maps[bi]!;
            for (const row of inp.rows) {
              rows.push(cols.map((c) => {
                const entry = m.get(c.name);
                if (!entry) return isNonScalarOuterTy(c.ty) ? outerDefaultVal(c.ty) : null;
                return castUnion(row[entry.idx]!, entry.col.ty, c.ty);
              }));
            }
          });
          return { cols, rows, ranks: null };
        }
        const cols = inputs[0]!.cols.map((c) => ({ ...c }));
        const rows: Row[] = [...inputs[0]!.rows];
        for (const other of inputs.slice(1)) {
          const order = cols.map((c) => {
            const idx = other.cols.findIndex((o) => o.name === c.name);
            if (idx < 0) refuse(`union input missing column ${c.name}`);
            if (other.cols[idx]!.fastMath) c.fastMath = true;
            return idx;
          });
          for (const row of other.rows) rows.push(order.map((idx) => row[idx]!));
        }
        return { cols, rows, ranks: null };
      }
      case "latestBy": {
        const source = this.run(node.source);
        const keyPreps = node.key.map((k) => this.prepare(k, source.cols));
        const ordPreps = node.orderBy.map((key) => ({ key, ...this.prepare(key.expr, source.cols) }));
        const reversed = node.orderBy[0]!.dir === "desc";
        const beats = (cand: Row, best: Row): boolean => {
          for (const { key, at, ty } of ordPreps) {
            const c = this.#sortKey(cand ? at(cand, null) : null, best ? at(best, null) : null, key, ty);
            if (c !== 0) return c > 0;
          }
          for (let i = 0; i < source.cols.length; i++) {
            const c = this.#beatsVal(cand[i]!, best[i]!, source.cols[i]!.ty, reversed);
            if (c !== 0) return c > 0;
          }
          return false;
        };
        const winners = new Map<string, Row>();
        for (const row of source.rows) {
          const gid = keyPreps.map((k) => this.#identity(k.at(row, null))).join("\u0000");
          const prev = winners.get(gid);
          if (!prev || beats(row, prev)) winners.set(gid, row);
        }
        return { cols: source.cols, rows: [...winners.values()], ranks: null };
      }
      // Roles write no SQL, and change no row.
      case "annotate": return this.run(node.source);
      default: return refuse(`the reference interpreter does not know the verb ${(node as { kind: string }).kind}`);
    }
  }

  /**
   * Returns > 0 if `a` beats `b` in the fallback S10 tie-break direction:
   * finite > NaN > NULL in both argMax (!reversed) and argMin (reversed), matching ClickHouse's nan_direction_hint.
   */
  #beatsVal(a: Value, b: Value, ty: Ty, reversed: boolean): number {
    if (a === null || b === null) return a === null && b === null ? 0 : a === null ? -1 : 1;
    if (ty.kind === "float") {
      const an = Number.isNaN(a as number), bn = Number.isNaN(b as number);
      if (an || bn) return an && bn ? 0 : an ? -1 : 1;
    }
    if (ty.kind === "array") {
      const [aa, bb] = [a as Value[], b as Value[]];
      for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
        const c = this.#beatsVal(aa[i]!, bb[i]!, ty.item!, reversed);
        if (c !== 0) return c;
      }
      const d = aa.length - bb.length;
      return reversed ? -d : d;
    }
    if (ty.kind === "map") {
      const [aa, bb] = [a as [Value, Value][], b as [Value, Value][]];
      for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
        const ck = this.#beatsVal(aa[i]![0], bb[i]![0], ty.key!, reversed);
        if (ck !== 0) return ck;
        const cv = this.#beatsVal(aa[i]![1], bb[i]![1], ty.item!, reversed);
        if (cv !== 0) return cv;
      }
      const d = aa.length - bb.length;
      return reversed ? -d : d;
    }
    const c = this.#order(a, b, ty);
    return reversed ? -c : c;
  }

  /**
   * An as-of join (S20, S10, S8, S9): for each left row, pick the closest right row on `on` keys in `direction`
   * (`backward`: <= or <; `forward`: >= or >), deduplicating equal `(on..., rTime)` right rows by `tieBreak` with
   * deterministic schema-order S10 fallback, then applying inclusive `tolerance` post-match and `validateMatch`.
   */
  #asofJoin(node: Extract<PlanNode, { kind: "asofJoin" }>): Rel {
    const left = this.run(node.left);
    const right = this.run(node.right);
    const at = (cols: readonly Col[], name: string): number => cols.findIndex((col) => col.name === name);
    const lTimeIdx = at(left.cols, node.time[0]);
    const rTimeIdx = at(right.cols, node.time[1]);
    const lTimeTy = left.cols[lTimeIdx]!.ty;
    const rTimeTy = right.cols[rTimeIdx]!.ty;
    const timeNs = (v: Value, ty: Ty): bigint | null =>
      v === null ? null : ty.kind === "date" ? (v as bigint) * 86_400_000_000_000n : (v as bigint) * 10n ** BigInt(9 - ty.scale);

    this.#sides = { left: left.cols, right: right.cols };
    let keyTests: Prepared[];
    let ordPreps: { readonly key: SortKey; readonly at: Prepared["at"]; readonly ty: Ty }[] = [];
    let validPrep: Prepared | null = null;
    try {
      const both = [...left.cols, ...right.cols];
      const keys = node.on.map((key): Node => ({ kind: "bin", op: "EQ", lhs: { kind: "col", name: key, side: "left" }, rhs: { kind: "col", name: key, side: "right" } }) as Node);
      keyTests = keys.map((one) => this.prepare(one, both));
      if (node.tieBreak !== "unique") {
        ordPreps = node.tieBreak.map((key) => ({ key, ...this.prepare(key.expr, both) }));
      }
      if (node.validate) {
        const kept = this.#criteria(node.validate.valid);
        validPrep = kept ? this.prepare(kept, both) : null;
      }
    } finally {
      this.#sides = undefined;
    }

    const recSpec = node.recordedAt;
    const hasCutoff = recSpec !== undefined && "cutoff" in recSpec;
    const hasLeftPair = recSpec !== undefined && "left" in recSpec;
    const cutoffPrep = hasCutoff
      ? this.prepare({ kind: "bin", op: recSpec.allowExact ? "LTE" : "LT", lhs: { kind: "col", name: recSpec.right }, rhs: recSpec.cutoff } as Node, right.cols)
      : null;
    const lRecIdx = hasLeftPair ? at(left.cols, recSpec.left) : -1;
    const rRecIdx = hasLeftPair ? at(right.cols, recSpec.right) : -1;
    const lRecTy = hasLeftPair ? left.cols[lRecIdx]!.ty : undefined;
    const rRecTy = hasLeftPair ? right.cols[rRecIdx]!.ty : undefined;

    const lKeyIdxs = node.on.map((key) => at(left.cols, key));
    const rKeyIdxs = node.on.map((key) => at(right.cols, key));
    const leftFill = left.cols.map((): Value => null);

    // Filter eligible right rows (non-null time/keys/recordedAt and cutoff) and apply S10 dedup when not deferred to per-left-row recordedAt evaluation.
    const eligibleRight: { readonly row: Row; readonly ns: bigint; readonly recNs?: bigint }[] = [];
    for (const r of right.rows) {
      const rNs = timeNs(r[rTimeIdx]!, rTimeTy);
      if (rNs === null) continue;
      if (rKeyIdxs.some((i) => r[i] === null || (typeof r[i] === "number" && Number.isNaN(r[i])))) continue;
      if (cutoffPrep && cutoffPrep.at(r, null) !== true) continue;
      let recNs: bigint | undefined;
      if (hasLeftPair) {
        const parsed = timeNs(r[rRecIdx]!, rRecTy!);
        if (parsed === null) continue;
        recNs = parsed;
      }
      eligibleRight.push({ row: r, ns: rNs, ...(recNs === undefined ? {} : { recNs }) });
    }

    const reversed = node.tieBreak !== "unique" && node.tieBreak[0]!.dir === "desc";
    const beats = (cand: Row, best: Row): boolean => {
      const candPair = [...leftFill, ...cand];
      const bestPair = [...leftFill, ...best];
      for (const { key, at: evalOrd, ty } of ordPreps) {
        const c = this.#sortKey(evalOrd(candPair, null), evalOrd(bestPair, null), key, ty);
        if (c !== 0) return c > 0;
      }
      for (let i = 0; i < right.cols.length; i++) {
        const c = this.#beatsVal(cand[i]!, best[i]!, right.cols[i]!.ty, reversed);
        if (c !== 0) return c > 0;
      }
      return false;
    };

    let candidates: { readonly row: Row; readonly ns: bigint; readonly recNs?: bigint }[];
    if (node.tieBreak === "unique" || hasLeftPair) {
      candidates = eligibleRight;
    } else {
      const winners = new Map<string, { readonly row: Row; readonly ns: bigint }>();
      for (const entry of eligibleRight) {
        const gid = [...rKeyIdxs.map((i) => this.#identity(entry.row[i]!)), entry.ns.toString()].join("\u0000");
        const prev = winners.get(gid);
        if (!prev || beats(entry.row, prev.row)) winners.set(gid, entry);
      }
      candidates = [...winners.values()];
    }

    const added = right.cols.map((col, i) => ({ col, i })).filter(({ col }) => !node.on.includes(col.name));
    const statusCol: Col[] = node.validate
      ? [{ name: node.validate.statusAs, ty: parseType("Enum8('valid' = 1, 'invalid' = 2, 'unmatched' = 3)"), loose: false, approx: false }]
      : [];
    const cols: Col[] = [
      ...left.cols,
      ...added.map(({ col }) => ({
        ...col,
        name: at(left.cols, col.name) >= 0 ? col.name + node.rightSuffix : col.name,
        ty: node.how === "left" ? orOuterNull(col.ty) : col.ty,
      })),
      ...statusCol,
    ];

    const tolNs = node.tolerance !== null ? BigInt(node.tolerance.ns) : null;
    const rows: Row[] = [];
    for (const l of left.rows) {
      const lNs = timeNs(l[lTimeIdx]!, lTimeTy);
      const lRecNs = hasLeftPair ? timeNs(l[lRecIdx]!, lRecTy!) : null;
      const lOk =
        lNs !== null &&
        (!hasLeftPair || lRecNs !== null) &&
        lKeyIdxs.every((i) => l[i] !== null && !(typeof l[i] === "number" && Number.isNaN(l[i])));
      let best: { readonly row: Row; readonly ns: bigint; readonly recNs?: bigint } | undefined;
      let tied = false;
      if (lOk) {
        for (const cand of candidates) {
          const inDir =
            node.direction === "backward"
              ? node.allowExact ? cand.ns <= lNs! : cand.ns < lNs!
              : node.allowExact ? cand.ns >= lNs! : cand.ns > lNs!;
          if (!inDir) continue;
          if (hasLeftPair && !(recSpec.allowExact ? cand.recNs! <= lRecNs! : cand.recNs! < lRecNs!)) continue;
          const pair = [...l, ...cand.row];
          if (!keyTests.every((test) => test.at(pair, null) === true)) continue;
          if (!best) {
            best = cand;
            tied = false;
          } else if (cand.ns === best.ns) {
            if (hasLeftPair && node.tieBreak !== "unique") {
              if (beats(cand.row, best.row)) best = cand;
            } else {
              tied = true;
            }
          } else if (node.direction === "backward" ? cand.ns > best.ns : cand.ns < best.ns) {
            best = cand;
            tied = false;
          }
        }
        if (best && tied) this.indeterminate.add("order-ties");
        if (best && tolNs !== null) {
          const diff = node.direction === "backward" ? lNs! - best.ns : best.ns - lNs!;
          if (diff > tolNs) best = undefined;
        }
      }
      if (best) {
        const status: Value[] = node.validate
          ? [!validPrep || validPrep.at([...l, ...best.row], null) === true ? "valid" : "invalid"]
          : [];
        rows.push([...l, ...added.map(({ i }) => best!.row[i]!), ...status]);
      } else if (node.how === "left") {
        rows.push([...l, ...added.map(({ col }) => (isNonScalarOuterTy(col.ty) ? outerDefaultVal(col.ty) : null)), ...(node.validate ? ["unmatched"] : [])]);
      }
    }
    return { cols, rows, ranks: null };
  }

  /**
   * A join, as S6 to S9 say. A left row meets a right row when each key is equal as `eq` says (S27), NULL meeting nothing
   * unless `nullsEqual` (S6), and every condition holds. Inner: each pair that meets. Left: those, and a left row that met
   * nothing with NULL for each right column (S8). Semi and anti: each left row that met one, or none, once. The keys are one
   * column, the left side's; another right column the left has the name of takes the suffix (S9). No order.
   */
  #join(node: Extract<PlanNode, { kind: "join" }>): Rel {
    const left = this.run(node.left);
    const right = this.run(node.right);
    const conditions = node.where.map((one) => this.#criteria(one)).filter((one) => one !== null);
    this.#sides = { left: left.cols, right: right.cols };
    let tests: Prepared[];
    try {
      const both = [...left.cols, ...right.cols];
      const keys = node.on.map((key): Node => ({ kind: "bin", op: "EQ", lhs: { kind: "col", name: key, side: "left" }, rhs: { kind: "col", name: key, side: "right" } }) as Node);
      tests = [...keys, ...conditions].map((one) => this.prepare(one, both));
    } finally {
      this.#sides = undefined;
    }
    const at = (cols: readonly Col[], name: string): number => cols.findIndex((col) => col.name === name);
    const nulls = node.on.map((key) => [at(left.cols, key), at(right.cols, key)] as const);
    const meets = (l: Row, r: Row): boolean => {
      const pair = [...l, ...r];
      return tests.every((test, i) => test.at(pair, null) === true || (i < nulls.length && node.nullsEqual && l[nulls[i]![0]] === null && r[nulls[i]![1]] === null));
    };
    const added = node.how === "semi" || node.how === "anti" ? [] : right.cols.map((col, i) => ({ col, i })).filter(({ col }) => !node.on.includes(col.name));
    // knownAt/recordedAt: "later": the left side's timestamp column is the later of the two, NULL where either is (§8.1, decisions 0062, 0159).
    const later = node.knownAt ? ([at(left.cols, node.knownAt[0]), at(right.cols, node.knownAt[1])] as const) : undefined;
    const recLater = node.recordedAt ? ([at(left.cols, node.recordedAt[0]), at(right.cols, node.recordedAt[1])] as const) : undefined;
    const onSet = new Set(node.on);
    const laterClockTy = (a: Ty, b: Ty): Ty => {
      const nulls = a.nullable || b.nullable;
      if (a.kind === "date" && b.kind === "date") {
        const base = a.text === "Date" && b.text === "Date" ? "Date" : "Date32";
        return parseType(nulls ? `Nullable(${base})` : base);
      }
      if (a.kind === "time" && b.kind === "time") {
        const tzA = zoneOfTy(a);
        const tzB = zoneOfTy(b);
        if (tzA !== tzB) return refuse(`incompatible later clock timezones ${a.text} and ${b.text}`);
        const is64 = a.text.startsWith("DateTime64") || b.text.startsWith("DateTime64");
        const p = Math.max(a.scale, b.scale);
        const base = is64 ? (tzA ? `DateTime64(${p}, '${tzA}')` : `DateTime64(${p})`) : tzA ? `DateTime('${tzA}')` : "DateTime";
        return parseType(nulls ? `Nullable(${base})` : base);
      }
      return refuse(`incompatible later clock types ${a.text} and ${b.text}`);
    };
    const fullKeyTy = (a: Ty, b: Ty): Ty => {
      const nulls = a.nullable || b.nullable;
      if (a.text === b.text) return orNull(a, nulls);
      const kinds = `${a.kind} ${b.kind}`;
      if (kinds === "float float") return parseType(nulls ? "Nullable(Float64)" : "Float64");
      if (kinds === "int int") {
        const bits = Math.max(a.bits, b.bits);
        const to = a.signed === b.signed ? `${a.signed ? "Int" : "UInt"}${bits}` : (() => { const w = Math.max(bits, (a.signed ? b : a).bits * 2); return w <= 256 ? `Int${w}` : undefined; })();
        if (!to) return refuse("no common int type");
        return parseType(nulls ? `Nullable(${to})` : to);
      }
      if (kinds === "int float" || kinds === "float int") {
        const intSide = a.kind === "int" ? a : b;
        if (intSide.bits > 32) return refuse("no lossless int+float full key type");
        return parseType(nulls ? "Nullable(Float64)" : "Float64");
      }
      if (kinds === "decimal decimal") {
        const s = Math.max(a.scale, b.scale);
        const p = Math.max(a.bits - a.scale, b.bits - b.scale) + s;
        const w = p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : p <= 76 ? 76 : 0;
        if (!w) return refuse("no common decimal type");
        return parseType(nulls ? `Nullable(Decimal(${w}, ${s}))` : `Decimal(${w}, ${s})`);
      }
      if (kinds === "decimal int" || kinds === "int decimal") {
        const [d, n] = a.kind === "decimal" ? [a, b] : [b, a];
        const digits = n.bits <= 8 ? 3 : n.bits <= 16 ? 5 : n.bits <= 32 ? 10 : n.bits <= 64 ? 20 : n.bits <= 128 ? 39 : 78;
        const p = Math.max(d.bits - d.scale, digits) + d.scale;
        const w = p <= 9 ? 9 : p <= 18 ? 18 : p <= 38 ? 38 : p <= 76 ? 76 : 0;
        if (!w) return refuse("no common decimal+int type");
        return parseType(nulls ? `Nullable(Decimal(${w}, ${d.scale}))` : `Decimal(${w}, ${d.scale})`);
      }
      if (kinds === "string string" || kinds === "enum string" || kinds === "string enum" || kinds === "enum enum") return parseType(nulls ? "Nullable(String)" : "String");
      if (kinds === "ip ip") return parseType(nulls ? "Nullable(IPv6)" : "IPv6");
      if (kinds === "date date") return parseType(nulls ? "Nullable(Date32)" : "Date32");
      if (kinds === "time time") {
        const p = Math.max(a.scale, b.scale);
        const tz = /'([^']*)'/.exec(a.text)?.[1] ?? /'([^']*)'/.exec(b.text)?.[1];
        const base = tz ? `DateTime64(${p}, '${tz}')` : `DateTime64(${p})`;
        return parseType(nulls ? `Nullable(${base})` : base);
      }
      return refuse(`no full key type for ${a.text} and ${b.text}`);
    };
    const leftColsOut: readonly Col[] = node.how === "full"
      ? left.cols.map((col) => {
          if (!onSet.has(col.name)) return { ...col, ty: orOuterNull(col.ty) };
          const rCol = right.cols[at(right.cols, col.name)]!;
          return { ...col, ty: fullKeyTy(col.ty, rCol.ty) };
        })
      : later || recLater
        ? left.cols.map((col, i) => {
            let ty = col.ty;
            if (later && i === later[0]) ty = laterClockTy(ty, right.cols[later[1]]!.ty);
            if (recLater && i === recLater[0]) ty = laterClockTy(ty, right.cols[recLater[1]]!.ty);
            return ty === col.ty ? col : { ...col, ty };
          })
        : left.cols;
    const cols: Col[] = [...leftColsOut, ...added.map(({ col }) => ({ ...col, name: at(left.cols, col.name) >= 0 ? col.name + node.rightSuffix : col.name, ty: node.how === "left" || node.how === "full" ? orOuterNull(col.ty) : col.ty }))];
    const castKey = (v: Value, fromTy: Ty, toTy: Ty): Value => {
      if (v === null) return null;
      if (fromTy.text === toTy.text) return v;
      if (fromTy.text.startsWith("FixedString") && toTy.text === "String") return (v as string).replace(/\0+$/, "");
      if (fromTy.text === "IPv4" && toTy.text === "IPv6") return `::ffff:${v as string}`;
      return castValue(v, fromTy, toTy);
    };
    const leftRowOut = (l: Row): Row =>
      node.how === "full"
        ? l.map((v, i) => (onSet.has(left.cols[i]!.name) ? castKey(v, left.cols[i]!.ty, leftColsOut[i]!.ty) : v))
        : later || recLater
          ? l.map((v, i) => ((later && i === later[0]) || (recLater && i === recLater[0]) ? castValue(v, left.cols[i]!.ty, leftColsOut[i]!.ty) : v))
          : l;
    const joinedLeft = (l: Row, r: Row): Row => {
      if (!later && !recLater) return leftRowOut(l);
      const out = [...leftRowOut(l)];
      if (later) {
        const targetTy = leftColsOut[later[0]]!.ty;
        const a = out[later[0]]!;
        const b = castValue(r[later[1]]!, right.cols[later[1]]!.ty, targetTy);
        out[later[0]] = a === null || b === null ? null : this.#order(a, b, targetTy) >= 0 ? a : b;
      }
      if (recLater) {
        const targetTy = leftColsOut[recLater[0]]!.ty;
        const a = out[recLater[0]]!;
        const b = castValue(r[recLater[1]]!, right.cols[recLater[1]]!.ty, targetTy);
        out[recLater[0]] = a === null || b === null ? null : this.#order(a, b, targetTy) >= 0 ? a : b;
      }
      return out;
    };
    const rows: Row[] = [];
    const matchedRight = node.how === "full" ? new Set<number>() : undefined;
    for (const l of left.rows) {
      const met: { r: Row; ri: number }[] = [];
      right.rows.forEach((r, ri) => { if (meets(l, r)) { met.push({ r, ri }); matchedRight?.add(ri); } });
      if (node.how === "semi" || node.how === "anti") {
        if ((met.length > 0) === (node.how === "semi")) rows.push(l);
        continue;
      }
      for (const { r } of met) rows.push([...joinedLeft(l, r), ...added.map(({ i }) => r[i]!)]);
      if (!met.length && (node.how === "left" || node.how === "full")) rows.push([...leftRowOut(l), ...added.map(({ col }) => (isNonScalarOuterTy(col.ty) ? outerDefaultVal(col.ty) : null))]);
    }
    if (node.how === "full") {
      const rKeyAt = new Map(node.on.map((k) => [k, at(right.cols, k)] as const));
      right.rows.forEach((r, ri) => {
        if (matchedRight!.has(ri)) return;
        const leftPart: Value[] = left.cols.map((col, i) => {
          const rki = rKeyAt.get(col.name);
          if (rki !== undefined) return castKey(r[rki]!, right.cols[rki]!.ty, leftColsOut[i]!.ty);
          return isNonScalarOuterTy(col.ty) ? outerDefaultVal(col.ty) : null;
        });
        rows.push([...leftPart, ...added.map(({ i }) => r[i]!)]);
      });
    }
    // A condition that reads one side the server may test on every row of that side, before the join, and fail on one the join
    // removes: the plan's rows do not fail, and the query may (S13, decision 0064).
    const fill = [left.cols.map((): Value => null), right.cols.map((): Value => null)] as const;
    conditions.forEach((one, k) => {
      const sides = sidesOf(one);
      if (sides.size !== 1) return;
      const mine = sides.has("left") ? 0 : 1;
      this.#failsOnAny(mine === 0 ? left.rows.map((row) => [...row, ...fill[1]]) : right.rows.map((row) => [...fill[0], ...row]), tests[nulls.length + k]!);
    });
    const from = [...left.cols.map((_, i) => [0, i] as const), ...added.map(({ i }) => [1, i] as const)];
    return { cols, rows, ranks: null, joined: { sides: [left, right], from } };
  }

  /** Whether `test` fails on one of `rows`: then the case is indeterminate (decision 0064). */
  #failsOnAny(rows: readonly Row[], test: Prepared): void {
    for (const row of rows) {
      try {
        test.at(row, null);
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        this.indeterminate.add("join-removed-row-fails");
        return;
      }
    }
  }

  /**
   * NULL placement is explicit, and does not turn with the direction (S2). NaN stands beside NULL, nearer the values:
   * after every other value with nulls last, and before every other value with nulls first, in both directions.
   */
  #sortKey(a: Value, b: Value, key: SortKey, ty: Ty): number {
    const place = (v: Value): number => {
      const at = v === null ? 2 : typeof v === "number" && Number.isNaN(v) ? 1 : 0;
      return key.nulls === "first" ? 2 - at : at;
    };
    if (place(a) !== place(b)) return place(a) - place(b);
    if (a === null || b === null || (typeof a === "number" && Number.isNaN(a))) return 0;
    return this.#order(a, b!, ty) * (key.dir === "desc" ? -1 : 1);
  }
}

/** The rows a plan means, over these tables and these bound values. */
/**
 * `exact`: where S13 says "exact, or the query fails with the server's overflow error", the exact answer, a sum carried past the
 * 128 bits of its type. A server that answers such a query is held to it; one that fails is held to the error.
 */
export function interpret(plan: Plan, tables: ReadonlyMap<string, Table>, bindings: ReadonlyMap<string, unknown> = new Map(), watch?: Watch, exact = false, now?: bigint): Answer {
  const machine = new Machine(tables, bindings, watch, exact, now);
  let out: Rel;
  try {
    out = machine.run(plan.root);
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    return { columns: [], rows: [], ranks: null, unspecified: [...machine.unspecified].sort(), indeterminate: [...machine.indeterminate].sort(), failure: { code: error.code, why: error.message } };
  }
  return {
    columns: out.cols.map(({ name, ty, reduced, approx, fastMath }) => ({ name, type: ty, reduced: reduced === true, ...(approx ? { approx: true } : {}), ...(fastMath ? { fastMath: true } : {}) })),
    rows: out.rows,
    ranks: out.ranks,
    unspecified: [...machine.unspecified].sort(),
    indeterminate: [...machine.indeterminate].sort(),
    floats: machine.floats,
  };
}

// ---- exact arithmetic on doubles, for the statistical kernels ------------------------------------

/**
 * The least square of a spread the server's statistics are held to: below it a product of two deviations is among the subnormal
 * doubles, which have fewer digits the smaller they are, or is 0. The smallest double with all its digits is 2.2e-308.
 */
const SMALLEST_SQUARE = 1e-290;

/** A rational number, numerator over a positive denominator. Every finite double is one, with a power of two below. */
type Rational = readonly [bigint, bigint];
function rational(v: number): Rational {
  const [m, e] = parts(v);
  return e >= 0 ? [m << BigInt(e), 1n] : [m, 1n << BigInt(-e)];
}
const mul = (a: Rational, b: Rational): Rational => [a[0] * b[0], a[1] * b[1]];
const div = (a: Rational, b: Rational): Rational => (b[0] < 0n ? [-a[0] * b[1], a[1] * -b[0]] : [a[0] * b[1], a[1] * b[0]]);
const sub = (a: Rational, b: Rational): Rational => [a[0] * b[1] - b[0] * a[1], a[1] * b[1]];
/** A sum of dyadic rationals over the largest denominator, which every other divides. */
function sumOf(values: readonly Rational[]): Rational {
  const den = values.reduce((most, [, d]) => (d > most ? d : most), 1n);
  return [values.reduce((sum, [n, d]) => sum + n * (den / d), 0n), den];
}
/** The nearest double: forty significant digits, which JavaScript's parsing rounds correctly. */
function toNumber([n, d]: Rational): number {
  if (n === 0n) return 0;
  const negative = n < 0n;
  const num = negative ? -n : n;
  const e = num.toString().length - d.toString().length;
  const scaled = e > 40 ? num / (d * 10n ** BigInt(e - 40)) : (num * 10n ** BigInt(40 - e)) / d;
  const v = Number(`${scaled}e${e - 40}`);
  return negative ? -v : v;
}

/** A float as a key: every NaN one value, and -0 the value 0 (S5). Any other value as it is. */
function canonicalKey(v: Value): Value {
  return typeof v === "number" && !Number.isNaN(v) ? v + 0 : v;
}

/** A UUID as the server orders it: its second eight bytes, then its first eight (S2). */
const uuidKey = (text: string): string => (text.slice(19) + text.slice(0, 18)).replaceAll("-", "");

/** An address as the number it is: IPv4 in 32 bits, IPv6 in 128 (S2). */
function ipNumber(text: string): bigint {
  if (!text.includes(":")) return text.split(".").reduce((n, octet) => (n << 8n) | BigInt(octet), 0n);
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  const source = dotted ? `${dotted[1]}${((+dotted[2]! << 8) | +dotted[3]!).toString(16)}:${((+dotted[4]! << 8) | +dotted[5]!).toString(16)}` : text;
  const [head = "", tail] = source.split("::");
  const part = (half: string): string[] => (half ? half.split(":") : []);
  const groups = tail === undefined ? part(head) : [...part(head), ...new Array<string>(8 - part(head).length - part(tail).length).fill("0"), ...part(tail)];
  return groups.reduce((n, group) => (n << 16n) | BigInt(parseInt(group, 16)), 0n);
}

// ---- A18 helpers: slicing, LIKE, and checked casts ----------------------------------------------

const utf8Dec = new TextDecoder("utf-8", { fatal: false });

/** ClickHouse 1-based substring / substringUTF8 slicing semantics over code points or bytes. */
function sliceSeq<T>(items: readonly T[], start: number, len?: number): T[] {
  if (start === 0) return [];
  const from = start > 0 ? start - 1 : items.length + start;
  if (from < 0 || from >= items.length) return [];
  if (len === undefined) return items.slice(from);
  if (len <= 0) return [];
  return items.slice(from, from + len);
}

/** SQL LIKE/ILIKE pattern (`%` any sequence, `_` one Unicode code point, `\` escape) as a JS RegExp. */
function likeRegex(pattern: string, ignoreCase = false): RegExp {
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
}

const formatDay = (days: bigint): string => new Date(Number(days) * 86_400_000).toISOString().slice(0, 10);
function formatInstant(ticks: bigint, digits: number): string {
  const per = 10n ** BigInt(digits);
  const seconds = ticks / per - (ticks % per < 0n ? 1n : 0n);
  const whole = new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace("T", " ");
  return digits ? `${whole}.${String(ticks - seconds * per).padStart(digits, "0")}` : whole;
}
function formatDecimal(n: bigint, scale: number): string {
  const digits = (n < 0n ? -n : n).toString().padStart(scale + 1, "0");
  const text = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`.replace(/\.?0+$/, "") : digits;
  return n < 0n ? `-${text}` : text;
}

const intBounds = (ty: Ty): [bigint, bigint] =>
  ty.signed ? [-(1n << BigInt(ty.bits - 1)), (1n << BigInt(ty.bits - 1)) - 1n] : [0n, (1n << BigInt(ty.bits)) - 1n];

function checkIntRange(n: bigint, target: Ty, code = 70): bigint {
  const [min, max] = intBounds(target);
  if (n < min || n > max) throw new Failure(code, `${n} is outside ${target.text}`);
  return n;
}

function checkDecRange(units: bigint, target: Ty): bigint {
  const bits = target.bits <= 9 ? 32 : target.bits <= 18 ? 64 : target.bits <= 38 ? 128 : 256;
  const maxMag = 10n ** BigInt(target.bits);
  if (!fitsBits(units, bits) || units >= maxMag || units <= -maxMag) {
    throw new Failure(407, `${units} overflows ${target.text}`);
  }
  return units;
}

function parseFloatStrict(text: string): number {
  const lower = text.toLowerCase();
  if (lower === "nan" || lower === "+nan" || lower === "-nan") return NaN;
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity") return Infinity;
  if (lower === "-inf" || lower === "-infinity") return -Infinity;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw new Failure(72, `Cannot parse float from ${JSON.stringify(text)}`);
  }
  return Number(text);
}

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Casts a scalar value according to A18 checked cast semantics (accurateCast / toFloat / toString). */
function castValue(v: Value, from: Ty, target: Ty): Value {
  if (v === null) return null;
  if (from.text === target.text) return v;
  if (target.text === "String") {
    switch (from.kind) {
      case "string": case "enum": case "uuid": case "ip": return v as string;
      case "bool": return (v as boolean) ? "true" : "false";
      case "int": return (v as bigint).toString();
      case "decimal": return formatDecimal(v as bigint, from.scale);
      case "date": return formatDay(v as bigint);
      case "time": return formatInstant(v as bigint, from.scale);
      case "float": {
        const x = v as number;
        if (Number.isNaN(x)) return "nan";
        if (x === Infinity) return "inf";
        if (x === -Infinity) return "-inf";
        if (Object.is(x, -0)) return "-0";
        return String(x);
      }
      default: return refuse(`a cast of ${from.text} to String`);
    }
  }
  if (target.kind === "float") {
    const raw = from.kind === "string" ? parseFloatStrict(v as string) : toFloat(v, from)!;
    return target.bits === 32 ? Math.fround(raw) : raw;
  }
  if (target.kind === "int") {
    if (from.kind === "int") return checkIntRange(v as bigint, target);
    if (from.kind === "bool") return checkIntRange(v ? 1n : 0n, target);
    if (from.kind === "decimal") return checkIntRange((v as bigint) / 10n ** BigInt(from.scale), target);
    if (from.kind === "float") {
      const x = v as number;
      if (!Number.isFinite(x) || !Number.isInteger(x)) throw new Failure(70, `Cannot convert ${x} to ${target.text}`);
      const [m, e] = parts(x);
      const exact = e >= 0 ? m << BigInt(e) : m >> BigInt(-e);
      return checkIntRange(exact, target);
    }
    if (from.kind === "string") {
      const s = v as string;
      if (!/^[+-]?\d+$/.test(s)) throw new Failure(6, `Cannot parse ${JSON.stringify(s)} as ${target.text}`);
      return checkIntRange(BigInt(s), target, 6);
    }
    return refuse(`a cast of ${from.text} to ${target.text}`);
  }
  if (target.kind === "decimal") {
    if (from.kind === "decimal") {
      const n = v as bigint;
      const units = target.scale >= from.scale ? n * 10n ** BigInt(target.scale - from.scale) : n / 10n ** BigInt(from.scale - target.scale);
      return checkDecRange(units, target);
    }
    if (from.kind === "int") return checkDecRange((v as bigint) * 10n ** BigInt(target.scale), target);
    if (from.kind === "bool") return checkDecRange((v ? 1n : 0n) * 10n ** BigInt(target.scale), target);
    if (from.kind === "float") {
      const x = v as number;
      if (!Number.isFinite(x)) throw new Failure(407, `Cannot convert ${x} to ${target.text}`);
      const [num, den] = rational(x);
      const units = (num * 10n ** BigInt(target.scale)) / den;
      return checkDecRange(units, target);
    }
    if (from.kind === "string") {
      const s = v as string;
      if (s === "") throw new Failure(32, `Cannot parse "" as ${target.text}`);
      const m = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s);
      if (!m) throw new Failure(6, `Cannot parse ${JSON.stringify(s)} as ${target.text}`);
      const neg = m[1] === "-";
      const frac = (m[3] ?? "").slice(0, target.scale).padEnd(target.scale, "0");
      const mag = BigInt(m[2]! + frac);
      return checkDecRange(neg ? -mag : mag, target);
    }
    return refuse(`a cast of ${from.text} to ${target.text}`);
  }
  if (target.kind === "bool") {
    if (from.kind === "int" || from.kind === "decimal") return (v as bigint) !== 0n;
    if (from.kind === "float") return (v as number) !== 0;
    if (from.kind === "string") {
      const s = (v as string).toLowerCase();
      if (s === "true" || s === "1" || s === "t" || s === "y" || s === "yes" || s === "on" || s === "enable" || s === "enabled") return true;
      if (s === "false" || s === "0" || s === "f" || s === "n" || s === "no" || s === "off" || s === "disable" || s === "disabled") return false;
      throw new Failure(467, `Cannot parse ${JSON.stringify(v)} as Bool`);
    }
    return refuse(`a cast of ${from.text} to Bool`);
  }
  if (target.kind === "date") {
    if (from.kind === "date" && from.text === "Date" && target.text === "Date32") {
      return v as bigint;
    }
    if (from.kind === "time" && target.text === "Date32") {
      const tz = zoneOfTy(from) ?? refuse(`a cast of unzoned ${from.text} to Date32`);
      const secs = floorDiv(v as bigint, 10n ** BigInt(from.scale));
      const w = wallParts(secs, tz);
      return BigInt(daysFromYMD(w.y, w.m, w.d));
    }
    return refuse(`a cast of ${from.text} to ${target.text}`);
  }
  if (target.kind === "time") {
    if (from.kind === "date") {
      const tz = zoneOfTy(target) ?? refuse(`a cast of ${from.text} to unzoned ${target.text}`);
      if (!target.text.startsWith("DateTime64") && from.text !== "Date") return refuse(`a cast of ${from.text} to ${target.text}`);
      const w = ymdFromDays(Number(v as bigint));
      const secs = wallToUtc({ ...w, h: 0, mi: 0, s: 0 }, tz, "midnight");
      const out = secs * 10n ** BigInt(target.scale);
      if (!target.text.startsWith("DateTime64") && (secs < DT_MIN || secs > DT_MAX)) {
        throw new Failure(395, "Timestamp is out of range for DateTime");
      }
      if (target.scale === 9 && out > DT64_9_MAX) {
        throw new Failure(395, "Timestamp is out of range for DateTime64(9)");
      }
      return out;
    }
    if (from.kind === "time") {
      if (zoneOfTy(from) !== undefined && zoneOfTy(target) === undefined) return refuse(`a cast of ${from.text} to unzoned ${target.text}`);
      const from64 = from.text.startsWith("DateTime64");
      const to64 = target.text.startsWith("DateTime64");
      if (from64 && !to64 && from.scale > 0) return refuse(`a cast of ${from.text} to ${target.text}`);
      if (from64 && to64 && target.scale < from.scale) return refuse(`a cast of ${from.text} to ${target.text}`);
      const out = (v as bigint) * 10n ** BigInt(target.scale - from.scale);
      if (!to64 && (out < DT_MIN || out > DT_MAX)) {
        throw new Failure(395, "Timestamp is out of range for DateTime");
      }
      if (target.scale === 9 && from.scale < 9 && out > DT64_9_MAX) {
        throw new Failure(395, "Timestamp is out of range for DateTime64(9)");
      }
      return out;
    }
    return refuse(`a cast of ${from.text} to ${target.text}`);
  }
  if (target.kind === "uuid" && from.kind === "string") {
    const s = v as string;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) throw new Failure(376, `Cannot parse ${JSON.stringify(s)} as UUID`);
    return s.toLowerCase();
  }
  if (target.kind === "ip" && from.kind === "string") {
    const s = v as string;
    if (target.text === "IPv4") {
      if (!IPV4_RE.test(s)) throw new Failure(675, `Cannot parse ${JSON.stringify(s)} as IPv4`);
      return s;
    }
    return s.toLowerCase();
  }
  if (target.kind === "tuple" && from.kind === "tuple" && target.elements && from.elements && target.elements.length === from.elements.length && Array.isArray(v)) {
    return (v as readonly Value[]).map((el, i) => {
      if (el === null) return null;
      const fEl = from.elements![i]!;
      const tEl = target.elements![i]!;
      if (fEl.text === tEl.text) return el;
      if (fEl.text.startsWith("FixedString") && tEl.text === "String") return (el as string).replace(/\0+$/, "");
      if (fEl.text === "IPv4" && tEl.text === "IPv6") return `::ffff:${el as string}`;
      return castValue(el, fEl, tEl);
    });
  }
  return refuse(`a cast of ${from.text} to ${target.text}`);
}

const DAY_NS = 86_400_000_000_000n;
const floorMod = (a: bigint, b: bigint): bigint => ((a % b) + b) % b;
const floorDiv = (a: bigint, b: bigint): bigint => (a - floorMod(a, b)) / b;
const zoneOfTy = (ty: Ty): string | undefined => /'([^']*)'\)$/.exec(ty.text)?.[1];

function daysFromYMD(y: number, m: number, d: number): number {
  const yr = m <= 2 ? y - 1 : y;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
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

const isLeapYear = (y: number): boolean => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const daysInMonth = (y: number, m: number): number => [31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;

function addMonthsYMD(y: number, m: number, d: number, delta: number): { readonly y: number; readonly m: number; readonly d: number } {
  const total = (y - 1970) * 12 + (m - 1) + delta;
  const ny = 1970 + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  return { y: ny, m: nm, d: Math.min(d, daysInMonth(ny, nm)) };
}

interface Wall { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number }

const tzFormatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(tz: string): Intl.DateTimeFormat {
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
  return f;
}

export function wallParts(secs: bigint, tz: string): Wall {
  if (tz === "UTC") {
    const days = floorDiv(secs, 86400n);
    const tod = Number(secs - days * 86400n);
    const { y, m, d } = ymdFromDays(Number(days));
    return { y, m, d, h: Math.floor(tod / 3600), mi: Math.floor((tod % 3600) / 60), s: tod % 60 };
  }
  const parts = formatterFor(tz).formatToParts(new Date(Number(secs) * 1000));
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

const wallSecs = (w: Wall): bigint => BigInt(daysFromYMD(w.y, w.m, w.d)) * 86400n + BigInt(w.h * 3600 + w.mi * 60 + w.s);

function wallToUtc(w: Wall, tz: string, mode: "midnight" | "shift"): bigint {
  const target = wallSecs(w);
  if (tz === "UTC") return target;
  const offsetAt = (utc: bigint): bigint => wallSecs(wallParts(utc, tz)) - utc;
  const off0 = offsetAt(target);
  let cand = target - off0;
  const off1 = offsetAt(cand);
  if (off1 !== off0) cand = target - off1;
  const earlier = cand - 3600n;
  if (wallSecs(wallParts(earlier, tz)) === target) return earlier;
  if (wallSecs(wallParts(cand, tz)) === target) return cand;
  if (mode === "midnight") {
    let lo = cand - 7200n;
    let hi = cand + 7200n;
    while (lo < hi) {
      const mid = lo + (hi - lo) / 2n;
      const wm = wallParts(mid, tz);
      if (daysFromYMD(wm.y, wm.m, wm.d) >= daysFromYMD(w.y, w.m, w.d)) hi = mid;
      else lo = mid + 1n;
    }
    return lo;
  }
  return cand;
}

const DATE_MIN = 0n;
const DATE_MAX = 65535n;
const DATE32_MIN = BigInt(daysFromYMD(1900, 1, 1));
const DATE32_MAX = BigInt(daysFromYMD(2299, 12, 31));
const DT_MIN = 0n;
const DT_MAX = 4_294_967_295n;
const DT64_9_MAX = 9_223_372_036_854_775_807n;

function inTimeRange(val: bigint, ty: Ty): boolean {
  if (ty.kind === "date") return ty.text === "Date" ? val >= DATE_MIN && val <= DATE_MAX : val >= DATE32_MIN && val <= DATE32_MAX;
  if (!ty.text.startsWith("DateTime64")) return val >= DT_MIN && val <= DT_MAX;
  const per = 10n ** BigInt(ty.scale);
  const lo = DATE32_MIN * 86400n * per;
  const hi = ty.scale === 9 ? DT64_9_MAX : (DATE32_MAX + 1n) * 86400n * per - 1n;
  return val >= lo && val <= hi;
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function isoWeekInfo(y: number, m: number, d: number): { readonly isoYear: number; readonly isoWeek: number; readonly isoDow: number } {
  const days = daysFromYMD(y, m, d);
  const isoDow = (((days + 3) % 7) + 7) % 7 + 1;
  const thuDays = days + (4 - isoDow);
  const isoYear = ymdFromDays(thuDays).y;
  const jan1 = daysFromYMD(isoYear, 1, 1);
  return { isoYear, isoWeek: Math.floor((thuDays - jan1) / 7) + 1, isoDow };
}

function formatDateTimeRef(pattern: string, w: Wall, subNs: bigint, tz: string): string {
  const { isoYear, isoWeek, isoDow } = isoWeekInfo(w.y, w.m, w.d);
  const days = daysFromYMD(w.y, w.m, w.d);
  const dow0 = (((days + 4) % 7) + 7) % 7;
  const doy = days - daysFromYMD(w.y, 1, 1) + 1;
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
}

function parseDateTimeRef(text: string, target: Ty, tz: string, format?: string): bigint | null {
  let y = 1970, m = 1, d = 1, h = 0, mi = 0, s = 0, frac = "";
  let explicitOffset: bigint | null = null;
  if (format !== undefined) {
    let pos = 0;
    const readInt = (minD: number, maxD: number): number | null => {
      const slice = text.slice(pos);
      const m = new RegExp(`^\\d{${minD},${maxD}}`).exec(slice);
      if (!m) return null;
      pos += m[0].length;
      return Number(m[0]);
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
        return refuse(`unsupported format specifier %${spec} in dt.parse reference`);
      }
    }
    if (pos !== text.length) return null;
  } else {
    const trimmed = text.trim();
    const dm = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(trimmed);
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
  const utcSecs = explicitOffset !== null ? wallSecs({ y, m, d, h, mi, s }) - explicitOffset : wallToUtc({ y, m, d, h, mi, s }, tz, "shift");
  if (target.kind === "date") {
    const wp = wallParts(utcSecs, tz);
    const days = BigInt(daysFromYMD(wp.y, wp.m, wp.d));
    return inTimeRange(days, target) ? days : null;
  }
  const per = 10n ** BigInt(target.scale);
  const sub = target.scale === 0 ? 0n : BigInt(frac.padEnd(target.scale, "0").slice(0, target.scale));
  const ticks = utcSecs * per + sub;
  return inTimeRange(ticks, target) ? ticks : null;
}

function commonBuiltInTyRef(tys: readonly Ty[]): Ty {
  const uniqueTexts = new Set(tys.map((t) => t.text));
  if (uniqueTexts.size === 1) return orNull(tys[0]!, false);
  const first = tys[0]!;
  if (tys.every((t) => t.kind === "date")) {
    return tys.some((t) => t.text === "Date32") ? parseType("Date32") : parseType("Date");
  }
  if (tys.every((t) => t.kind === "time")) {
    const scale = Math.max(...tys.map((t) => t.scale));
    let tz: string | undefined;
    for (const t of tys) {
      const m = /\((?:'([^']*)'|\d+, '([^']*)')\)$/.exec(t.text);
      if (m) { tz = m[1] ?? m[2]; break; }
    }
    return scale === 0 && !tys.some((t) => t.text.startsWith("DateTime64"))
      ? parseType(tz ? `DateTime('${tz}')` : "DateTime")
      : parseType(`DateTime64(${scale}${tz ? `, '${tz}'` : ""})`);
  }
  if (tys.every((t) => t.kind === "string")) return STRING;
  if (tys.some((t) => t.kind === "float") && tys.every((t) => t.kind === "float" || t.kind === "int")) {
    const f64 = tys.some((t) => (t.kind === "float" && t.bits === 64) || (t.kind === "int" && t.bits >= 32));
    return parseType(f64 ? "Float64" : "Float32");
  }
  if (tys.some((t) => t.kind === "decimal") && tys.every((t) => t.kind === "decimal" || t.kind === "int")) {
    const scale = Math.max(...tys.map((t) => t.scale));
    const hasWide = tys.some((t) => t.bits > 38 || (t.kind === "int" && t.bits >= 64));
    const prec = Math.max(...tys.map((t) => (t.kind === "decimal" ? t.bits : 0)), hasWide ? 38 : 18);
    return parseType(`Decimal(${prec > 38 ? 76 : prec > 18 ? 38 : 18}, ${scale})`);
  }
  if (tys.every((t) => t.kind === "int")) {
    const signed = tys.some((t) => t.signed);
    let maxS = 0, maxU = 0;
    for (const t of tys) {
      if (t.signed) maxS = Math.max(maxS, t.bits);
      else maxU = Math.max(maxU, t.bits);
    }
    if (!signed) return INT(maxU, false);
    const bits = maxU >= maxS ? Math.min(256, maxU * 2) : maxS;
    return INT(Math.max(maxS, bits), true);
  }
  if (tys.every((t) => t.kind === "tuple" && t.elements !== undefined)) {
    const len = first.elements!.length;
    if (tys.every((t) => t.elements!.length === len)) {
      const elems: Ty[] = [];
      for (let i = 0; i < len; i++) {
        const els = tys.map((t) => t.elements![i]!);
        const merged = commonBuiltInTyRef(els);
        elems.push(orNull(merged, els.some((e) => e.nullable)));
      }
      const firstNames = first.elementNames;
      const keepNames =
        firstNames !== undefined &&
        firstNames.length === len &&
        firstNames.every((n) => typeof n === "string" && n.length > 0) &&
        tys.every((t) => t.elementNames !== undefined && t.elementNames.length === len && t.elementNames.every((n, i) => n === firstNames[i]));
      const parts = elems.map((el, i) => {
        const txt = el.nullable ? `Nullable(${el.text})` : el.text;
        return keepNames ? `${firstNames![i]!} ${txt}` : txt;
      });
      return parseType(`Tuple(${parts.join(", ")})`);
    }
  }
  return refuse(`cannot unify types ${tys.map((t) => t.text).join(", ")} in reference interpreter (${first.text})`);
}

function bucketMapper(
  inTy: Ty,
  step: Duration,
  tzOpt: string | undefined,
  label: "left" | "right",
  isFloor: boolean,
): {
  readonly outTy: Ty;
  directFloor(v: bigint): bigint;
  indexOf(v: bigint): bigint;
  labelOf(k: bigint): bigint;
  instantNs(ticks: bigint): bigint;
} {
  const stepDigits = step.kind === "fixed" ? 9 - /0*$/.exec(step.ns.slice(-9).padStart(9, "0"))![0].length : 0;
  let tz: string;
  let outTy: Ty;
  if (inTy.kind === "date") {
    tz = tzOpt ?? "UTC";
    outTy = orNull(parseType(`DateTime64(${stepDigits}, '${tz}')`), isFloor && inTy.nullable);
  } else if (inTy.kind === "time") {
    const colTz = zoneOfTy(inTy);
    const needsZone = step.kind === "calendar" || BigInt(step.ns) >= DAY_NS;
    tz = tzOpt ?? colTz ?? (needsZone ? refuse(`bucket(${step.kind}) of ${inTy.text} without a zone`) : "UTC");
    if (isFloor) {
      outTy = inTy;
    } else if (stepDigits > inTy.scale) {
      outTy = parseType(colTz ? `DateTime64(${stepDigits}, '${colTz}')` : `DateTime64(${stepDigits})`);
    } else {
      outTy = orNull(inTy, false);
    }
  } else {
    return refuse(`bucket of ${inTy.text}`);
  }
  const inPer = inTy.kind === "time" ? 10n ** BigInt(inTy.scale) : 1n;
  const outPer = 10n ** BigInt(outTy.scale);
  const outTickNs = 10n ** BigInt(9 - outTy.scale);
  const instantNs = (ticks: bigint): bigint => ticks * outTickNs;

  if (step.kind === "calendar") {
    const M = BigInt(step.months);
    const indexOf = (v: bigint): bigint => {
      const { y, m } = inTy.kind === "date" ? ymdFromDays(Number(v)) : wallParts(floorDiv(v, inPer), tz);
      return floorDiv(BigInt((y - 1970) * 12 + (m - 1)), M);
    };
    const labelOf = (k: bigint): bigint => {
      const q = Number((label === "left" ? k : k + 1n) * M);
      const ny = 1970 + Math.floor(q / 12);
      const nm = ((q % 12) + 12) % 12 + 1;
      return wallToUtc({ y: ny, m: nm, d: 1, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
    };
    return { outTy, directFloor: (v) => labelOf(indexOf(v)), indexOf, labelOf, instantNs };
  }

  const ns = BigInt(step.ns);
  if (ns % DAY_NS === 0n) {
    const D = ns / DAY_NS;
    const indexOf = (v: bigint): bigint => {
      const dayIdx = inTy.kind === "date" ? v : (() => { const w = wallParts(floorDiv(v, inPer), tz); return BigInt(daysFromYMD(w.y, w.m, w.d)); })();
      return floorDiv(dayIdx, D);
    };
    const labelOf = (k: bigint): bigint => {
      const { y, m, d } = ymdFromDays(Number((label === "left" ? k : k + 1n) * D));
      return wallToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
    };
    return { outTy, directFloor: (v) => labelOf(indexOf(v)), indexOf, labelOf, instantNs };
  }

  if (isFloor && inTy.kind === "time" && ns % outTickNs !== 0n && outTickNs % ns !== 0n) {
    return refuse(`dt.floor(${step.ns}ns) on ${inTy.text}`);
  }
  const toOutTicks = (v: bigint): bigint => {
    if (inTy.kind === "date") {
      const { y, m, d } = ymdFromDays(Number(v));
      return wallToUtc({ y, m, d, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
    }
    return v * 10n ** BigInt(outTy.scale - inTy.scale);
  };
  if (isFloor && outTickNs % ns === 0n) {
    return {
      outTy,
      directFloor: toOutTicks,
      indexOf: () => refuse("sub-tick floor index"),
      labelOf: () => refuse("sub-tick floor label"),
      instantNs,
    };
  }
  const stepTicks = ns / outTickNs;
  const originTicks = wallToUtc({ y: 1970, m: 1, d: 1, h: 0, mi: 0, s: 0 }, tz, "midnight") * outPer;
  const indexOf = (v: bigint): bigint => floorDiv(toOutTicks(v) - originTicks, stepTicks);
  const labelOf = (k: bigint): bigint => originTicks + (label === "left" ? k : k + 1n) * stepTicks;
  return { outTy, directFloor: (v) => labelOf(indexOf(v)), indexOf, labelOf, instantNs };
}


