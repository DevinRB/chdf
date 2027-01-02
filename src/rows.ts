// Pure client-side row ingestion, type inference, and value coercion shared by
// `toLocal(rows, schema?, options?)` (`src/local.ts`) and `@chdf/chdf/io` (`src/io.ts`)
// (decisions 0121, 0186, 0219).
//
// Zero side-effect imports (no Arrow/CSV/JSON/JsonSchema), zero runtime dependencies,
// pure and synchronous (L10), and preserves exact `DecimalValue`, `InstantValue`,
// `DateValue`, and wide `bigint` values without IEEE-754 float precision loss (L5).

import type {
  ChDtype,
  DateTimePrecision,
  DynamicSchema,
  ResultColumn,
  ResultMeta,
  SchemaSpec,
  Table,
} from "../spec/contracts.ts";
import { daysFromCivil, geoWireDtype, isDateValue, isDecimalValue, isGeoKind, isInstantValue, parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  toJsonFriendly,
  unwrapDtype,
  type ColumnInit,
} from "./result.ts";
import { registerTableRTypes } from "./semantics.ts";
import type { RType, TypeSpecImpl } from "./types.ts";

export type ColumnBuilder = (info: ResultColumn, values: readonly unknown[]) => ColumnInit;

const MAX_SAFE = 9_007_199_254_740_991n;
const MIN_SAFE = -9_007_199_254_740_991n;
const INT32_MIN = -2_147_483_648n;
const INT32_MAX = 2_147_483_647n;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const INT128_MIN = -(1n << 127n);
const INT128_MAX = (1n << 127n) - 1n;
const DATETIME_MAX = 4_294_967_295n;

const FLOAT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)$/;
const DATE_RE = /^(-?\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(-?\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/;
const DECIMAL_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4_RE = new RegExp(`^${OCTET}\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

let rowsUtf8Encoder: TextEncoder | undefined;
const encodeUtf8 = (s: string): Uint8Array => (rowsUtf8Encoder ??= new TextEncoder()).encode(s);

/** Canonical RFC 5952 IPv6 validation and formatting (matching `src/value.ts` and ClickHouse `toIPv6`). */
function canonicalIpv6(text: string): string | undefined {
  let source = text.toLowerCase();
  const dotted = /^(.*:)([\d.]+)$/.exec(source);
  if (dotted?.[2]?.includes(".")) {
    const quad = IPV4_RE.exec(dotted[2]);
    if (!quad) return undefined;
    source = `${dotted[1]}${((+quad[1]! << 8) | +quad[2]!).toString(16)}:${((+quad[3]! << 8) | +quad[4]!).toString(16)}`;
  }
  const halves = source.split("::");
  const part = (half: string | undefined): string[] => (half ? half.split(":") : []);
  const head = part(halves[0]);
  const tail = part(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length > 2 || (halves.length === 2 ? missing < 1 : missing !== 0)) return undefined;
  const groups = [...head, ...new Array<string>(missing).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  const n = groups.map((g) => parseInt(g, 16));
  let best = -1;
  let length = 1;
  for (let i = 0; i < 8; i++) {
    let j = i;
    while (j < 8 && n[j] === 0) j++;
    if (j - i > length) [best, length] = [i, j - i];
    if (j > i) i = j;
  }
  const out = n.map((g) => g.toString(16));
  if (best === 0 && length === 5 && n[5] === 0xffff) {
    out.splice(6, 2, `${n[6]! >> 8}.${n[6]! & 255}.${n[7]! >> 8}.${n[7]! & 255}`);
  }
  return best < 0 ? out.join(":") : `${out.slice(0, best).join(":")}::${out.slice(best + length).join(":")}`;
}

export const LOCAL_IO_META: ResultMeta = Object.freeze({
  queryId: "io",
  planHash: "io",
  complete: true,
  order: "total",
  approximate: Object.freeze([]),
  cache: "none",
  advice: Object.freeze([]),
  ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
});

/** True when `value` is a chdf `TypeSpec` created by `t.*`. */
export function isTypeSpec(value: unknown): value is TypeSpecImpl {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TypeSpecImpl).text === "string" &&
    typeof (value as TypeSpecImpl).rt === "object" &&
    (value as TypeSpecImpl).rt !== null &&
    typeof (value as TypeSpecImpl).rt.kind === "string"
  );
}

const POW10_NUM: readonly number[] = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000, 100_000_000, 1_000_000_000];
const POW10_BIG: readonly bigint[] = [1n, 10n, 100n, 1_000n, 10_000n, 100_000n, 1_000_000n, 10_000_000n, 100_000_000n, 1_000_000_000n];

let dtScratchTicks = 0n;
let dtScratchPrec: DateTimePrecision = 0;
let dtScratchHasZone = false;

function trimAscii(s: string): string {
  const len = s.length;
  if (len === 0) return s;
  const first = s.charCodeAt(0);
  const last = s.charCodeAt(len - 1);
  if (first > 32 && last > 32) return s;
  return s.trim();
}

function parse2Digits(text: string, pos: number): number {
  const a = text.charCodeAt(pos) - 48;
  const b = text.charCodeAt(pos + 1) - 48;
  if (a < 0 || a > 9 || b < 0 || b > 9) return -1;
  return a * 10 + b;
}

function parse4Digits(text: string, pos: number): number {
  const a = text.charCodeAt(pos) - 48;
  const b = text.charCodeAt(pos + 1) - 48;
  const c = text.charCodeAt(pos + 2) - 48;
  const d = text.charCodeAt(pos + 3) - 48;
  if (a < 0 || a > 9 || b < 0 || b > 9 || c < 0 || c > 9 || d < 0 || d > 9) return -1;
  return a * 1000 + b * 100 + c * 10 + d;
}

function daysFromCivilNum(y: number, m: number, d: number): number {
  const yr = m <= 2 ? y - 1 : y;
  const era = Math.floor(yr / 400);
  const yoe = yr - era * 400;
  const mp = m > 2 ? m - 3 : m + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

/** Exact ASCII integer matching `INT_RE = /^-?(?:0|[1-9]\d*)$/`. Returns parsed `bigint` or `undefined`. */
function parseStrictAsciiInt(text: string): bigint | undefined {
  const len = text.length;
  if (len === 0) return undefined;
  let i = 0;
  let neg = false;
  if (text.charCodeAt(0) === 45) {
    if (len === 1) return undefined;
    neg = true;
    i = 1;
  }
  const first = text.charCodeAt(i) - 48;
  if (first === 0) {
    return i + 1 === len ? 0n : undefined;
  }
  if (first < 1 || first > 9) return undefined;
  const digits = len - i;
  if (digits <= 15) {
    let val = first;
    for (let j = i + 1; j < len; j++) {
      const dg = text.charCodeAt(j) - 48;
      if (dg < 0 || dg > 9) return undefined;
      val = val * 10 + dg;
    }
    return BigInt(neg ? -val : val);
  }
  for (let j = i + 1; j < len; j++) {
    const dg = text.charCodeAt(j) - 48;
    if (dg < 0 || dg > 9) return undefined;
  }
  return BigInt(text);
}

/** Exact ASCII integer matching `/^[+-]?\d+$/` (for explicit integer schema coercion). */
function parseSignedAsciiDigits(text: string): bigint | undefined {
  const len = text.length;
  if (len === 0) return undefined;
  let i = 0;
  let neg = false;
  const c0 = text.charCodeAt(0);
  if (c0 === 45 || c0 === 43) {
    if (len === 1) return undefined;
    neg = c0 === 45;
    i = 1;
  }
  const digits = len - i;
  if (digits <= 15) {
    let val = 0;
    for (let j = i; j < len; j++) {
      const dg = text.charCodeAt(j) - 48;
      if (dg < 0 || dg > 9) return undefined;
      val = val * 10 + dg;
    }
    return BigInt(neg ? -val : val);
  }
  for (let j = i; j < len; j++) {
    const dg = text.charCodeAt(j) - 48;
    if (dg < 0 || dg > 9) return undefined;
  }
  return BigInt(text);
}

function isValidCivil(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  return d <= dim;
}

export function parseIsoDateDays(text: string): bigint | undefined {
  if (text.length === 10 && text.charCodeAt(4) === 45 && text.charCodeAt(7) === 45) {
    const y = parse4Digits(text, 0);
    const mo = parse2Digits(text, 5);
    const d = parse2Digits(text, 8);
    if (y >= 0 && mo >= 0 && d >= 0 && isValidCivil(y, mo, d)) {
      return BigInt(daysFromCivilNum(y, mo, d));
    }
    return undefined;
  }
  if (text.length !== 11 || text.charCodeAt(0) !== 45) return undefined;
  const m = DATE_RE.exec(text);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!isValidCivil(y, mo, d)) return undefined;
  return daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
}

function parseIsoDateTimeFallback(text: string): boolean {
  const m = DATETIME_RE.exec(text);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (!isValidCivil(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return false;
  const frac = m[7] ?? "";
  const hasZone = Boolean(m[8] || m[9]);
  let offsetSec = 0n;
  if (m[9]) {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return false;
    const sign = m[9] === "+" ? 1n : -1n;
    offsetSec = sign * (BigInt(oh) * 3600n + BigInt(om) * 60n);
  }
  const days = daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
  const epochSec = days * 86_400n + BigInt(hh) * 3600n + BigInt(mm) * 60n + BigInt(ss) - offsetSec;
  const precision = Math.min(9, frac.length) as DateTimePrecision;
  dtScratchPrec = precision;
  dtScratchHasZone = hasZone;
  if (precision === 0) {
    dtScratchTicks = epochSec;
    return true;
  }
  const scale = POW10_BIG[precision]!;
  const fracVal = BigInt(frac.slice(0, precision).padEnd(precision, "0"));
  dtScratchTicks = epochSec * scale + fracVal;
  return true;
}

/** Zero-allocation ISO-8601 datetime parser storing result in `dtScratch*` globals (fallback to regex for offsets/negative years). */
function parseIsoDateTimeIntoScratch(text: string): boolean {
  const len = text.length;
  if (
    len >= 19 &&
    text.charCodeAt(4) === 45 &&
    text.charCodeAt(7) === 45 &&
    text.charCodeAt(13) === 58 &&
    text.charCodeAt(16) === 58
  ) {
    const sep = text.charCodeAt(10);
    if (sep !== 84 && sep !== 32) return false;
    const y = parse4Digits(text, 0);
    const mo = parse2Digits(text, 5);
    const d = parse2Digits(text, 8);
    const hh = parse2Digits(text, 11);
    const mm = parse2Digits(text, 14);
    const ss = parse2Digits(text, 17);
    if (y < 0 || mo < 0 || d < 0 || hh < 0 || mm < 0 || ss < 0) return false;
    if (!isValidCivil(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return false;
    let pos = 19;
    let prec = 0;
    let fracVal = 0;
    if (pos < len && text.charCodeAt(pos) === 46) {
      pos++;
      while (pos < len) {
        const dg = text.charCodeAt(pos) - 48;
        if (dg < 0 || dg > 9) break;
        prec++;
        if (prec > 9) return parseIsoDateTimeFallback(text);
        fracVal = fracVal * 10 + dg;
        pos++;
      }
      if (prec === 0) return false;
    }
    let hasZone = false;
    if (pos < len) {
      if (pos === len - 1 && text.charCodeAt(pos) === 90) {
        hasZone = true;
      } else {
        return parseIsoDateTimeFallback(text);
      }
    }
    const epochSec = daysFromCivilNum(y, mo, d) * 86_400 + hh * 3600 + mm * 60 + ss;
    dtScratchPrec = prec as DateTimePrecision;
    dtScratchHasZone = hasZone;
    if (prec === 0) {
      dtScratchTicks = BigInt(epochSec);
    } else if (prec <= 4) {
      dtScratchTicks = BigInt(epochSec * POW10_NUM[prec]! + fracVal);
    } else {
      dtScratchTicks = BigInt(epochSec) * POW10_BIG[prec]! + BigInt(fracVal);
    }
    return true;
  }
  return parseIsoDateTimeFallback(text);
}

export function parseIsoDateTime(
  text: string,
): { readonly ticks: bigint; readonly precision: DateTimePrecision; readonly hasZone: boolean } | undefined {
  if (!parseIsoDateTimeIntoScratch(text)) return undefined;
  return { ticks: dtScratchTicks, precision: dtScratchPrec, hasZone: dtScratchHasZone };
}

function scaleTicks(ticks: bigint, fromPrec: number, toPrec: number): bigint {
  if (fromPrec === toPrec) return ticks;
  if (toPrec > fromPrec) return ticks * POW10_BIG[toPrec - fromPrec]!;
  const div = POW10_BIG[fromPrec - toPrec]!;
  const q = ticks / div;
  return ticks % div < 0n ? q - 1n : q;
}

function parseDecimalUnscaled(text: string, precision: number, scale: number, colName: string): bigint {
  const m = DECIMAL_RE.exec(text.trim());
  if (!m) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Decimal(${precision}, ${scale}) value ${JSON.stringify(text)}.`);
  const neg = m[1] === "-";
  const intPart = m[2] ?? "0";
  const fracPart = m[3] ?? m[4] ?? "";
  const exp = m[5] !== undefined ? Number(m[5]) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 1000) {
    fail("E-TYPE", `Column ${JSON.stringify(colName)}: value ${JSON.stringify(text)} overflows Decimal(${precision}, ${scale}).`);
  }
  const allDigits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  let intOut: string;
  let fracOut: string;
  if (pointPos <= 0) {
    intOut = "0";
    fracOut = "0".repeat(-pointPos) + allDigits;
  } else if (pointPos >= allDigits.length) {
    intOut = allDigits + "0".repeat(pointPos - allDigits.length);
    fracOut = "";
  } else {
    intOut = allDigits.slice(0, pointPos);
    fracOut = allDigits.slice(pointPos);
  }
  const trimmedFrac = fracOut.replace(/0+$/, "");
  if (trimmedFrac.length > scale) {
    fail("E-TYPE", `Column ${JSON.stringify(colName)}: value ${JSON.stringify(text)} has more than ${scale} fractional digits for Decimal(${precision}, ${scale}).`);
  }
  const combined = intOut + trimmedFrac.padEnd(scale, "0");
  const mag = BigInt(combined);
  const maxMag = 10n ** BigInt(precision) - 1n;
  if (mag > maxMag) {
    fail("E-TYPE", `Column ${JSON.stringify(colName)}: value ${JSON.stringify(text)} overflows Decimal(${precision}, ${scale}).`);
  }
  return neg && mag > 0n ? -mag : mag;
}

const SIGNED_INT_MIN: Record<number, bigint> = {
  8: -128n,
  16: -32_768n,
  32: INT32_MIN,
  64: INT64_MIN,
  128: INT128_MIN,
  256: -(1n << 255n),
};
const SIGNED_INT_MAX: Record<number, bigint> = {
  8: 127n,
  16: 32_767n,
  32: INT32_MAX,
  64: INT64_MAX,
  128: INT128_MAX,
  256: (1n << 255n) - 1n,
};
const UNSIGNED_INT_MAX: Record<number, bigint> = {
  8: 255n,
  16: 65_535n,
  32: 4_294_967_295n,
  64: (1n << 64n) - 1n,
  128: (1n << 128n) - 1n,
  256: (1n << 256n) - 1n,
};

function checkIntRange(value: bigint, bits: number, signed: boolean, colName: string): bigint {
  const min = signed ? (SIGNED_INT_MIN[bits] ?? -(1n << BigInt(bits - 1))) : 0n;
  const max = signed
    ? (SIGNED_INT_MAX[bits] ?? (1n << BigInt(bits - 1)) - 1n)
    : (UNSIGNED_INT_MAX[bits] ?? (1n << BigInt(bits)) - 1n);
  if (value < min || value > max) {
    fail("E-TYPE", `Column ${JSON.stringify(colName)}: integer ${value.toString()} is out of range for ${signed ? "Int" : "UInt"}${bits}.`);
  }
  return value;
}

/** Coerce a value inside a nested Array/Map/Tuple into its public JS runtime representation (`Table.col().get()` shape). */
function coerceNestedValue(raw: unknown, dtype: ChDtype, colName: string): unknown {
  const coerced = coerceValue(raw, dtype, colName);
  if (coerced === null) return null;
  const base = unwrapDtype(dtype);
  switch (base.kind) {
    case "int":
      return base.bits <= 32 ? Number(coerced as bigint) : coerced;
    case "float":
      return base.bits === 32 ? Math.fround(coerced as number) : coerced;
    case "decimal":
      return new DecimalValueImpl(coerced as bigint, base.scale);
    case "date":
      return new DateValueImpl(Number(coerced as bigint));
    case "datetime":
      return new InstantValueImpl(coerced as bigint, 0, base.timezone);
    case "datetime64":
      return new InstantValueImpl(coerced as bigint, base.precision as DateTimePrecision, base.timezone);
    default:
      return coerced;
  }
}

function isNullableDtype(dtype: ChDtype): boolean {
  return (
    dtype.kind === "nullable" ||
    (dtype.kind === "geo" && dtype.geo === "Geometry") ||
    ((dtype.kind === "lowCardinality" || dtype.kind === "simpleAggregateFunction") && isNullableDtype(dtype.inner))
  );
}

export function coerceValue(raw: unknown, dtype: ChDtype, colName: string): unknown {
  const isNullable = isNullableDtype(dtype);
  if (raw === null || raw === undefined) {
    if (!isNullable) {
      fail("E-TYPE", `Column ${JSON.stringify(colName)} is non-nullable, but received ${String(raw)}.`, {
        suggestion: `Wrap the column type in t.Nullable(...) if NULL values are expected.`,
      });
    }
    return null;
  }
  const base = unwrapDtype(dtype);
  switch (base.kind) {
    case "int": {
      let bi: bigint;
      if (typeof raw === "bigint") {
        bi = raw;
      } else if (typeof raw === "number") {
        if (!Number.isInteger(raw)) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected an integer, got ${String(raw)}.`);
        }
        bi = BigInt(raw);
      } else if (typeof raw === "string") {
        const s = trimAscii(raw);
        const parsed = parseSignedAsciiDigits(s);
        if (parsed === undefined) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as ${base.signed ? "Int" : "UInt"}${base.bits}.`);
        }
        bi = parsed;
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected integer value, got ${typeof raw}.`);
      }
      return checkIntRange(bi, base.bits, base.signed, colName);
    }
    case "float": {
      if (typeof raw === "number") return raw;
      if (typeof raw === "bigint") return Number(raw);
      if (typeof raw === "string") {
        const s = trimAscii(raw);
        if (s === "NaN" || s === "nan") return Number.NaN;
        if (s === "Infinity" || s === "inf" || s === "+inf" || s === "+Infinity") return Number.POSITIVE_INFINITY;
        if (s === "-Infinity" || s === "-inf") return Number.NEGATIVE_INFINITY;
        const n = Number(s);
        if (s === "" || Number.isNaN(n)) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as Float${base.bits}.`);
        }
        return n;
      }
      fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected number value, got ${typeof raw}.`);
    }
    case "bool": {
      if (typeof raw === "boolean") return raw;
      if (raw === 1 || raw === 1n) return true;
      if (raw === 0 || raw === 0n) return false;
      if (typeof raw === "string") {
        const s = trimAscii(raw).toLowerCase();
        if (s === "true" || s === "1") return true;
        if (s === "false" || s === "0") return false;
      }
      fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as Bool.`);
    }
    case "decimal": {
      if (isDecimalValue(raw)) {
        return parseDecimalUnscaled(raw.toString(), base.precision, base.scale, colName);
      }
      if (typeof raw === "bigint") {
        return parseDecimalUnscaled(raw.toString(), base.precision, base.scale, colName);
      }
      if (typeof raw === "number") {
        if (!Number.isFinite(raw)) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: Decimal cannot represent ${String(raw)}.`);
        }
        return parseDecimalUnscaled(String(raw), base.precision, base.scale, colName);
      }
      if (typeof raw === "string") {
        return parseDecimalUnscaled(raw, base.precision, base.scale, colName);
      }
      fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Decimal value, got ${typeof raw}.`);
    }
    case "date": {
      let days: bigint;
      if (isDateValue(raw)) {
        days = BigInt(raw.days);
      } else if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Date.`);
        days = BigInt(daysFromCivilNum(raw.getUTCFullYear(), raw.getUTCMonth() + 1, raw.getUTCDate()));
      } else if (typeof raw === "string") {
        const parsed = parseIsoDateDays(trimAscii(raw));
        if (parsed === undefined) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Date ${JSON.stringify(raw)} (expected YYYY-MM-DD).`);
        days = parsed;
      } else if (typeof raw === "number" && Number.isInteger(raw)) {
        days = BigInt(raw);
      } else if (typeof raw === "bigint") {
        days = raw;
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Date value, got ${typeof raw}.`);
      }
      if (!base.wide && (days < 0n || days > 65_535n)) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: Date value is outside 1970-01-01..2149-06-06 (use t.Date32 for wider dates).`);
      }
      if (base.wide && (days < INT32_MIN || days > INT32_MAX)) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: Date32 value overflows Int32 days.`);
      }
      return days;
    }
    case "datetime": {
      let secs: bigint;
      if (isInstantValue(raw)) {
        secs = scaleTicks(raw.ticks, raw.precision, 0);
      } else if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Date.`);
        secs = BigInt(Math.floor(raw.getTime() / 1000));
      } else if (typeof raw === "string") {
        if (!parseIsoDateTimeIntoScratch(trimAscii(raw))) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid DateTime ${JSON.stringify(raw)}.`);
        }
        secs = scaleTicks(dtScratchTicks, dtScratchPrec, 0);
      } else if (typeof raw === "bigint") {
        secs = raw;
      } else if (typeof raw === "number" && Number.isInteger(raw)) {
        secs = BigInt(raw);
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected DateTime value, got ${typeof raw}.`);
      }
      if (secs < 0n || secs > DATETIME_MAX) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: DateTime value is outside 1970-01-01T00:00:00Z..2106-02-07T06:28:15Z (use t.DateTime64 for wider timestamps).`);
      }
      return secs;
    }
    case "datetime64": {
      const prec = base.precision;
      let ticks: bigint;
      if (isInstantValue(raw)) {
        ticks = scaleTicks(raw.ticks, raw.precision, prec);
      } else if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Date.`);
        ticks = scaleTicks(BigInt(raw.getTime()), 3, prec);
      } else if (typeof raw === "string") {
        if (!parseIsoDateTimeIntoScratch(trimAscii(raw))) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid DateTime64(${prec}) ${JSON.stringify(raw)}.`);
        }
        ticks = scaleTicks(dtScratchTicks, dtScratchPrec, prec);
      } else if (typeof raw === "bigint") {
        ticks = raw;
      } else if (typeof raw === "number" && Number.isInteger(raw)) {
        ticks = BigInt(raw);
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected DateTime64 value, got ${typeof raw}.`);
      }
      if (ticks < INT64_MIN || ticks > INT64_MAX) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: DateTime64(${prec}) value overflows Int64 ticks.`);
      }
      return ticks;
    }
    case "enum": {
      const s = String(raw);
      if (!base.members.some(([label]) => label === s)) {
        fail("E-VALUE", `Column ${JSON.stringify(colName)}: value ${JSON.stringify(s)} is not a member of Enum.`);
      }
      return s;
    }
    case "array": {
      let arr: unknown;
      if (Array.isArray(raw)) {
        arr = raw;
      } else if (typeof raw === "string") {
        try {
          arr = JSON.parse(raw.trim());
        } catch {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as Array.`);
        }
        if (!Array.isArray(arr)) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected JSON array, got ${JSON.stringify(raw)}.`);
        }
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Array value, got ${typeof raw}.`);
      }
      return (arr as readonly unknown[]).map((el) => coerceNestedValue(el, base.item, colName));
    }
    case "map": {
      let entries: readonly (readonly [unknown, unknown])[];
      if (raw instanceof Map) {
        entries = [...raw.entries()];
      } else if (typeof raw === "string") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.trim());
        } catch {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as Map.`);
        }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected JSON object for Map, got ${JSON.stringify(raw)}.`);
        }
        entries = Object.entries(parsed as Record<string, unknown>);
      } else if (typeof raw === "object" && !Array.isArray(raw)) {
        entries = Object.entries(raw as Record<string, unknown>);
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Map or plain object, got ${typeof raw}.`);
      }
      const out = new Map<unknown, unknown>();
      for (const [k, v] of entries) {
        out.set(coerceNestedValue(k, base.key, colName), coerceNestedValue(v, base.value, colName));
      }
      return out;
    }
    case "tuple": {
      let val: unknown = raw;
      if (typeof raw === "string") {
        try {
          val = JSON.parse(raw.trim());
        } catch {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as Tuple.`);
        }
      }
      const elems = base.elements;
      const hasAllNames = elems.length > 0 && elems.every((el) => el.name !== undefined);
      if (Array.isArray(val)) {
        if (val.length !== elems.length) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: Tuple expects ${elems.length} element(s), got ${val.length}.`);
        }
        return Object.freeze(
          elems.map((el, idx) => coerceNestedValue(val[idx], el.dtype, `${colName}[${el.name ?? idx}]`)),
        );
      }
      if (hasAllNames && val !== null && typeof val === "object") {
        const proto = Object.getPrototypeOf(val);
        if (proto !== Object.prototype && proto !== null) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Tuple array or plain object.`);
        }
        const rec = val as Record<string, unknown>;
        const fieldNames = elems.map((el) => el.name!);
        const allowed = new Set(fieldNames);
        for (const k of Object.keys(rec)) {
          if (!allowed.has(k)) {
            fail("E-TYPE", `Column ${JSON.stringify(colName)}: unexpected Tuple field ${JSON.stringify(k)} (expected ${fieldNames.join(", ")}).`);
          }
        }
        return Object.freeze(
          elems.map((el) =>
            coerceNestedValue(Object.hasOwn(rec, el.name!) ? rec[el.name!] : undefined, el.dtype, `${colName}.${el.name!}`),
          ),
        );
      }
      fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Tuple array${hasAllNames ? " or plain object" : ""}, got ${typeof val}.`);
    }
    case "geo": {
      if (base.geo !== "Geometry") {
        return coerceNestedValue(raw, geoWireDtype(base.geo), colName);
      }
      if (raw === null || raw === undefined) return null;
      let objVal: unknown = raw;
      if (typeof raw === "string") {
        const s = raw.trim();
        if (s === "" || s === "null") return null;
        try {
          objVal = JSON.parse(s);
        } catch {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid JSON for Geometry ${JSON.stringify(raw)}.`);
        }
        if (objVal === null) return null;
      }
      if (typeof objVal !== "object" || objVal === null || Array.isArray(objVal)) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected Geometry object { type, coordinates } or null.`);
      }
      const g = objVal as { readonly type?: unknown; readonly coordinates?: unknown };
      if (typeof g.type !== "string" || !isGeoKind(g.type) || g.type === "Geometry") {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Geometry type tag ${JSON.stringify(g.type)}.`);
      }
      return Object.freeze({ type: g.type, coordinates: coerceNestedValue(g.coordinates, geoWireDtype(g.type), `${colName}.coordinates`) });
    }
    case "string": {
      if (base.fixed !== undefined) {
        if (raw instanceof Uint8Array) {
          if (raw.byteLength > base.fixed) {
            fail("E-TYPE", `Column ${JSON.stringify(colName)}: value (${raw.byteLength} bytes) exceeds FixedString(${base.fixed}).`);
          }
          if (raw.byteLength === base.fixed) return raw;
          const padded = new Uint8Array(base.fixed);
          padded.set(raw);
          return padded;
        }
        if (typeof raw !== "string") {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected string or Uint8Array for FixedString(${base.fixed}), got ${typeof raw}.`);
        }
        const byteLen = encodeUtf8(raw).length;
        if (byteLen > base.fixed) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: value ${JSON.stringify(raw)} (${byteLen} bytes) exceeds FixedString(${base.fixed}).`);
        }
        return byteLen < base.fixed ? raw + "\0".repeat(base.fixed - byteLen) : raw;
      }
      if (typeof raw === "string" || raw instanceof Uint8Array) return raw;
      if (typeof raw === "object" && raw !== null) {
        if (isDecimalValue(raw)) return raw.toString();
        if (isInstantValue(raw)) return raw.toISOString();
        if (isDateValue(raw)) return raw.toISOString();
        if (raw instanceof Date) return raw.toISOString();
        return JSON.stringify(toJsonFriendly(raw, "unsafe"));
      }
      return String(raw);
    }
    case "uuid": {
      if (typeof raw !== "string" || !UUID_RE.test(raw)) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid UUID value ${JSON.stringify(raw)}.`);
      }
      return raw.toLowerCase();
    }
    case "ipv4": {
      if (typeof raw !== "string" || !IPV4_RE.test(raw)) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid IPv4 value ${JSON.stringify(raw)}.`);
      }
      return raw;
    }
    case "ipv6": {
      const canon = typeof raw === "string" ? canonicalIpv6(raw) : undefined;
      if (canon === undefined) {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid IPv6 value ${JSON.stringify(raw)}.`);
      }
      return canon;
    }
    default:
      return raw;
  }
}

interface InferCache {
  ints?: (bigint | null)[];
  dates?: (bigint | null)[];
  dtTicks?: (bigint | null)[];
  dtPrecs?: Uint8Array;
  sawUndefined: boolean;
}

function inferColumnTypeInternal(
  values: readonly unknown[],
  parseStrings: boolean,
  cache?: InferCache,
): { readonly typeText: string; readonly dtype: ChDtype; readonly maxDtPrec: number } {
  const n = values.length;
  let hasNull = false;
  let nonNullCount = 0;
  let anyBigInt = false;

  let allBool = true;
  let allInt = true;
  let allFloat = true;
  let allDecimal = true;
  let allDate = true;
  let allDateTime = true;
  let allArray = true;
  let allMap = true;
  const arrayElems: unknown[] = [];
  const mapKeys: unknown[] = [];
  const mapVals: unknown[] = [];

  let minInt: bigint | undefined;
  let maxInt: bigint | undefined;
  let maxDecScale: number | undefined;
  let maxDecIntDigits = 0;
  let maxDtPrec = 0;
  let sawDateTime = false;
  let dtTz: string | undefined;
  let dtTzConflict = false;
  const recordTz = (tz: string | undefined): void => {
    if (!sawDateTime) {
      sawDateTime = true;
      dtTz = tz;
    } else if (dtTz !== tz) {
      dtTzConflict = true;
    }
  };

  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v === null || v === undefined) {
      if (v === undefined && cache) cache.sawUndefined = true;
      hasNull = true;
      continue;
    }
    nonNullCount++;

    if (typeof v === "string") {
      allArray = false;
      allMap = false;
      if (parseStrings) {
        allDecimal = false;
        if (allBool && v !== "true" && v !== "false") allBool = false;
        if (allInt || allFloat) {
          const parsedInt = parseStrictAsciiInt(v);
          if (parsedInt !== undefined) {
            if (minInt === undefined || parsedInt < minInt) minInt = parsedInt;
            if (maxInt === undefined || parsedInt > maxInt) maxInt = parsedInt;
            if (parsedInt < MIN_SAFE || parsedInt > MAX_SAFE) allFloat = false;
            if (allInt && cache) {
              (cache.ints ??= new Array<bigint | null>(n))[i] = parsedInt;
            }
          } else {
            allInt = false;
            if (allFloat && !FLOAT_RE.test(v)) allFloat = false;
          }
        }
        if (allDate) {
          const d = parseIsoDateDays(v);
          if (d === undefined) allDate = false;
          else if (cache) (cache.dates ??= new Array<bigint | null>(n))[i] = d;
        }
        if (allDateTime) {
          if (!parseIsoDateTimeIntoScratch(v)) {
            allDateTime = false;
          } else {
            if (dtScratchPrec > maxDtPrec) maxDtPrec = dtScratchPrec;
            recordTz(dtScratchHasZone ? "UTC" : undefined);
            if (cache) {
              (cache.dtTicks ??= new Array<bigint | null>(n))[i] = dtScratchTicks;
              (cache.dtPrecs ??= new Uint8Array(n))[i] = dtScratchPrec;
            }
          }
        }
      } else {
        allBool = allInt = allFloat = allDecimal = allDate = allDateTime = false;
      }
      continue;
    }

    if (Array.isArray(v)) {
      allBool = allInt = allFloat = allDecimal = allDate = allDateTime = allMap = false;
      for (let j = 0; j < v.length; j++) arrayElems.push(v[j]);
      continue;
    }
    allArray = false;

    if (v instanceof Map) {
      allBool = allInt = allFloat = allDecimal = allDate = allDateTime = false;
      for (const [mk, mv] of v) {
        mapKeys.push(mk);
        mapVals.push(mv);
      }
      continue;
    }
    allMap = false;

    if (typeof v === "boolean") {
      allInt = allFloat = allDecimal = allDate = allDateTime = false;
      continue;
    }
    if (typeof v === "bigint") {
      anyBigInt = true;
      allBool = allDecimal = allDate = allDateTime = false;
      if (minInt === undefined || v < minInt) minInt = v;
      if (maxInt === undefined || v > maxInt) maxInt = v;
      if (v < MIN_SAFE || v > MAX_SAFE) allFloat = false;
      if (allInt && cache) (cache.ints ??= new Array<bigint | null>(n))[i] = v;
      continue;
    }
    if (typeof v === "number") {
      allBool = allDecimal = allDate = allDateTime = false;
      if (Number.isInteger(v) && Number.isSafeInteger(v)) {
        const bi = BigInt(v);
        if (minInt === undefined || bi < minInt) minInt = bi;
        if (maxInt === undefined || bi > maxInt) maxInt = bi;
        if (allInt && cache) (cache.ints ??= new Array<bigint | null>(n))[i] = bi;
      } else {
        allInt = false;
      }
      continue;
    }
    if (isDecimalValue(v)) {
      allBool = allInt = allFloat = allDate = allDateTime = false;
      if (maxDecScale === undefined || v.scale > maxDecScale) maxDecScale = v.scale;
      if (v.unscaled !== 0n) {
        const absLen = (v.unscaled < 0n ? -v.unscaled : v.unscaled).toString().length;
        const intDigits = Math.max(0, absLen - v.scale);
        if (intDigits > maxDecIntDigits) maxDecIntDigits = intDigits;
      }
      continue;
    }
    if (isDateValue(v)) {
      allBool = allInt = allFloat = allDecimal = allDateTime = false;
      if (allDate && cache) (cache.dates ??= new Array<bigint | null>(n))[i] = BigInt(v.days);
      continue;
    }
    if (isInstantValue(v)) {
      allBool = allInt = allFloat = allDecimal = allDate = false;
      if (v.precision > maxDtPrec) maxDtPrec = v.precision;
      recordTz(v.tz);
      if (allDateTime && cache) {
        (cache.dtTicks ??= new Array<bigint | null>(n))[i] = v.ticks;
        (cache.dtPrecs ??= new Uint8Array(n))[i] = v.precision;
      }
      continue;
    }
    if (v instanceof Date) {
      allBool = allInt = allFloat = allDecimal = allDate = false;
      if (3 > maxDtPrec) maxDtPrec = 3;
      recordTz("UTC");
      if (allDateTime && cache) {
        (cache.dtTicks ??= new Array<bigint | null>(n))[i] = BigInt(v.getTime());
        (cache.dtPrecs ??= new Uint8Array(n))[i] = 3;
      }
      continue;
    }

    allBool = allInt = allFloat = allDecimal = allDate = allDateTime = false;
  }

  let baseText: string;
  if (nonNullCount === 0) {
    baseText = "String";
    hasNull = true;
  } else if (allArray && !hasNull) {
    // ClickHouse forbids Nullable(Array(T)); only infer Array(T) when top-level rows are non-null arrays.
    const elemTypeText = arrayElems.length === 0 ? "String" : inferColumnType(arrayElems, false).typeText;
    baseText = `Array(${elemTypeText})`;
  } else if (allMap && !hasNull) {
    // ClickHouse forbids Nullable(Map(K, V)); only infer Map(K, V) when top-level rows are non-null Maps with valid non-nullable keys.
    if (mapKeys.length === 0) {
      baseText = "Map(String, String)";
    } else {
      const keyInferred = inferColumnType(mapKeys, false);
      const valInferred = inferColumnType(mapVals, false);
      const k = keyInferred.dtype;
      const validKey =
        k.kind === "string" ||
        k.kind === "int" ||
        k.kind === "bool" ||
        k.kind === "date" ||
        k.kind === "datetime" ||
        k.kind === "datetime64" ||
        k.kind === "uuid" ||
        k.kind === "ipv4" ||
        k.kind === "ipv6" ||
        k.kind === "enum";
      baseText = validKey ? `Map(${keyInferred.typeText}, ${valInferred.typeText})` : "String";
    }
  } else if (allBool) {
    baseText = "Bool";
  } else if (allInt && minInt !== undefined && maxInt !== undefined) {
    if (!anyBigInt && minInt >= INT32_MIN && maxInt <= INT32_MAX) baseText = "Int32";
    else if (minInt >= INT64_MIN && maxInt <= INT64_MAX) baseText = "Int64";
    else if (minInt >= INT128_MIN && maxInt <= INT128_MAX) baseText = "Int128";
    else baseText = "String";
  } else if (allFloat) {
    baseText = "Float64";
  } else if (allDecimal && maxDecScale !== undefined) {
    const needed = maxDecIntDigits + maxDecScale;
    if (needed <= 38) baseText = `Decimal(38, ${maxDecScale})`;
    else if (needed <= 76) baseText = `Decimal(76, ${maxDecScale})`;
    else baseText = "String";
  } else if (allDate) {
    baseText = "Date32";
  } else if (allDateTime) {
    const resolvedTz = dtTzConflict ? undefined : dtTz;
    baseText = resolvedTz ? `DateTime64(${maxDtPrec}, '${resolvedTz}')` : `DateTime64(${maxDtPrec})`;
  } else {
    baseText = "String";
  }

  const fullText = hasNull ? `Nullable(${baseText})` : baseText;
  return { typeText: fullText, dtype: parseDtype(fullText), maxDtPrec };
}

export function inferColumnType(values: readonly unknown[], parseStrings: boolean): { readonly typeText: string; readonly dtype: ChDtype } {
  const { typeText, dtype } = inferColumnTypeInternal(values, parseStrings);
  return { typeText, dtype };
}

function inferAndCoerceColumn(
  name: string,
  values: readonly unknown[],
  numRows: number,
  parseStrings: boolean,
  buildCol: ColumnBuilder,
): ColumnInit {
  const cache: InferCache = { sawUndefined: false };
  const inferred = inferColumnTypeInternal(values, parseStrings, cache);
  const info: ResultColumn = Object.freeze({ name, typeText: inferred.typeText, dtype: inferred.dtype });
  const base = unwrapDtype(inferred.dtype);

  // Reuse single-pass cached values whenever inference already parsed every non-null cell.
  if (parseStrings) {
    if (base.kind === "int" && cache.ints) {
      const coerced = new Array<unknown>(numRows);
      const ints = cache.ints;
      for (let r = 0; r < numRows; r++) {
        const v = values[r];
        if (v === null || v === undefined) {
          coerced[r] = null;
        } else {
          coerced[r] = checkIntRange(ints[r]!, base.bits, base.signed, name);
        }
      }
      return buildCol(info, coerced);
    }
    if (base.kind === "float") {
      const coerced = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) {
        const v = values[r];
        if (v === null || v === undefined) coerced[r] = null;
        else if (typeof v === "number") coerced[r] = v;
        else coerced[r] = Number(v);
      }
      return buildCol(info, coerced);
    }
    if (base.kind === "bool") {
      const coerced = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) {
        const v = values[r];
        if (v === null || v === undefined) coerced[r] = null;
        else if (typeof v === "boolean") coerced[r] = v;
        else coerced[r] = v === "true";
      }
      return buildCol(info, coerced);
    }
    if (base.kind === "date" && cache.dates) {
      const coerced = new Array<unknown>(numRows);
      const dates = cache.dates;
      for (let r = 0; r < numRows; r++) {
        const v = values[r];
        if (v === null || v === undefined) {
          coerced[r] = null;
        } else {
          const days = dates[r]!;
          if (days < INT32_MIN || days > INT32_MAX) {
            fail("E-TYPE", `Column ${JSON.stringify(name)}: Date32 value overflows Int32 days.`);
          }
          coerced[r] = days;
        }
      }
      return buildCol(info, coerced);
    }
    if (base.kind === "datetime64" && cache.dtTicks && cache.dtPrecs) {
      const prec = base.precision;
      const ticksArr = cache.dtTicks;
      const precsArr = cache.dtPrecs;
      const coerced = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) {
        const v = values[r];
        if (v === null || v === undefined) {
          coerced[r] = null;
        } else {
          const ticks = scaleTicks(ticksArr[r]!, precsArr[r]!, prec);
          if (ticks < INT64_MIN || ticks > INT64_MAX) {
            fail("E-TYPE", `Column ${JSON.stringify(name)}: DateTime64(${prec}) value overflows Int64 ticks.`);
          }
          coerced[r] = ticks;
        }
      }
      return buildCol(info, coerced);
    }
    if (base.kind === "string" && base.fixed === undefined && !cache.sawUndefined) {
      let allStrOrNull = true;
      for (let r = 0; r < numRows; r++) {
        const v = values[r];
        if (v !== null && typeof v !== "string" && !(v instanceof Uint8Array)) {
          allStrOrNull = false;
          break;
        }
      }
      if (allStrOrNull) return buildCol(info, values);
    }
  }

  const coerced = new Array<unknown>(numRows);
  for (let r = 0; r < numRows; r++) {
    coerced[r] = coerceValue(values[r], info.dtype, info.name);
  }
  return buildCol(info, coerced);
}

export function resolveSchemaSpec(spec: SchemaSpec): readonly ResultColumn[] {
  const entries = Object.entries(spec);
  if (entries.length === 0) fail("E-TYPE", "Schema spec must declare at least one column.");
  return entries.map(([name, raw]) => {
    if (!isTypeSpec(raw)) {
      fail("E-TYPE", `Column ${JSON.stringify(name)} requires a type spec from t.`);
    }
    return Object.freeze({ name, typeText: raw.text, dtype: parseDtype(raw.text) });
  });
}

function hasCustomRType(rt: RType): boolean {
  if (rt.kind === "h3" || Boolean(rt.brand)) return true;
  if (rt.item && hasCustomRType(rt.item)) return true;
  if (rt.key && hasCustomRType(rt.key)) return true;
  if (rt.elements?.some(hasCustomRType)) return true;
  return false;
}

function attachSchemaRTypes(tbl: Table<DynamicSchema>, spec: SchemaSpec): Table<DynamicSchema> {
  let map: Map<string, RType> | undefined;
  for (const [name, raw] of Object.entries(spec)) {
    if (isTypeSpec(raw) && hasCustomRType(raw.rt)) {
      (map ??= new Map()).set(name, raw.rt);
    }
  }
  if (map) registerTableRTypes(tbl, map);
  return tbl;
}

export function buildTableFromRawColumns(
  names: readonly string[],
  rawCols: readonly (readonly unknown[])[],
  numRows: number,
  buildCol: ColumnBuilder,
  options: { readonly columns?: SchemaSpec; readonly parseStrings: boolean; readonly infer: boolean },
): Table<DynamicSchema> {
  if (options.columns) {
    const infos = resolveSchemaSpec(options.columns);
    const byName = new Map<string, readonly unknown[]>();
    for (let i = 0; i < names.length; i++) byName.set(names[i]!, rawCols[i]!);
    const inits = infos.map((info) => {
      const src = byName.get(info.name);
      const coerced = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) {
        coerced[r] = coerceValue(src ? src[r] : null, info.dtype, info.name);
      }
      return buildCol(info, coerced);
    });
    return attachSchemaRTypes(new TableImpl(numRows, inits, LOCAL_IO_META) as unknown as Table<DynamicSchema>, options.columns);
  }

  const inits = names.map((name, idx) => {
    const colVals = rawCols[idx]!;
    if (!options.infer) {
      const hasNull = colVals.some((v) => v === null || v === undefined);
      const typeText = hasNull ? "Nullable(String)" : "String";
      const info = Object.freeze({ name, typeText, dtype: parseDtype(typeText) });
      const coerced = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) {
        coerced[r] = coerceValue(colVals[r], info.dtype, info.name);
      }
      return buildCol(info, coerced);
    }
    return inferAndCoerceColumn(name, colVals, numRows, options.parseStrings, buildCol);
  });

  return new TableImpl(numRows, inits, LOCAL_IO_META) as unknown as Table<DynamicSchema>;
}

/** Build an immutable `Table` from JS row objects with automatic or explicit schema. */
export function rowsToTable(
  rows: readonly object[],
  buildCol: ColumnBuilder,
  options: {
    readonly columns?: SchemaSpec;
    readonly what: string;
    readonly requireColumnsWhenInferred?: boolean;
  },
): Table<DynamicSchema> {
  if (!Array.isArray(rows)) fail("E-TYPE", `${options.what} expects an array of row objects.`);
  const n = rows.length;
  if (n === 0 && !options.columns && options.requireColumnsWhenInferred) {
    fail("E-TYPE", `${options.what} requires a non-empty row array when schema is omitted.`, {
      suggestion: `Pass an explicit column schema, e.g. ${options.what.replace(/\(\)$/, "")}([], { id: t.Int32 }).`,
    });
  }

  // Fast path: explicit schema iterates schema column names directly without scanning Object.keys(row).
  if (options.columns) {
    const infos = resolveSchemaSpec(options.columns);
    const numCols = infos.length;
    const colNames = new Array<string>(numCols);
    const colDtypes = new Array<ChDtype>(numCols);
    const coerced: unknown[][] = new Array(numCols);
    for (let c = 0; c < numCols; c++) {
      const info = infos[c]!;
      colNames[c] = info.name;
      colDtypes[c] = info.dtype;
      coerced[c] = new Array<unknown>(n);
    }
    for (let r = 0; r < n; r++) {
      const row = rows[r];
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        fail("E-TYPE", `${options.what} row ${r} must be a plain object.`);
      }
      const rowObj = row as Record<string, unknown>;
      for (let c = 0; c < numCols; c++) {
        const k = colNames[c]!;
        const v = Object.hasOwn(rowObj, k) ? rowObj[k] : undefined;
        coerced[c]![r] = coerceValue(v === undefined ? null : v, colDtypes[c]!, k);
      }
    }
    const inits = new Array<ColumnInit>(numCols);
    for (let c = 0; c < numCols; c++) {
      inits[c] = buildCol(infos[c]!, coerced[c]!);
    }
    return attachSchemaRTypes(new TableImpl(n, inits, LOCAL_IO_META) as unknown as Table<DynamicSchema>, options.columns);
  }

  const names: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    if (r === null || typeof r !== "object" || Array.isArray(r)) {
      fail("E-TYPE", `${options.what} row ${i} must be a plain object.`);
    }
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        names.push(k);
      }
    }
  }
  if (names.length === 0) {
    if (options.requireColumnsWhenInferred) {
      fail("E-TYPE", `${options.what} requires at least one column when schema is omitted.`, {
        suggestion: "Pass rows with at least one property, or pass an explicit column schema.",
      });
    }
    return new TableImpl(0, [], LOCAL_IO_META) as unknown as Table<DynamicSchema>;
  }
  const rawCols: unknown[][] = names.map(() => new Array<unknown>(n));
  for (let r = 0; r < n; r++) {
    const rowObj = rows[r] as Record<string, unknown>;
    for (let c = 0; c < names.length; c++) {
      const k = names[c]!;
      const v = Object.hasOwn(rowObj, k) ? rowObj[k] : undefined;
      rawCols[c]![r] = v === undefined ? null : v;
    }
  }
  return buildTableFromRawColumns(names, rawCols, n, buildCol, {
    parseStrings: false,
    infer: true,
  });
}
