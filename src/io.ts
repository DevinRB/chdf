// Pure client-side & browser Table I/O (`@chdf/chdf/io`, #362, decision 0121).
//
// Zero-dependency, synchronous (L10), browser- and Node-compatible readers and writers
// for immutable `chdf` `Table` values:
// - Readers -> `Table`: `fromArrow`, `fromRows`, `fromCsv`, `fromTsv`, `fromJson`, `fromNdjson`
// - Writers <- `Table`: `toCsv`, `toTsv`, `toJson`, `toNdjson`
// - Schema <- Query: `toJsonSchema`
//
// Preserves exact `DecimalValue`, `InstantValue`, `DateValue`, and wide `bigint` values without
// IEEE-754 float precision loss (L5). Every returned `Table` works directly with `toLocal()`,
// `table.toArrow()`, `table.col()`, `table.rows()`, and `table.detach()`.

import type {
  AnyTable,
  ChDtype,
  ColType,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  DynamicSchema,
  InstantValue,
  JsonSchema,
  JsonSchemaInput,
  JsonSchemaObject,
  JsonSchemaOptions,
  QueryJsonSchema,
  ResultColumn,
  ResultMeta,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  TAny,
  Table,
} from "../spec/contracts.ts";
import "./arrow.ts";
import { getArrowCodec } from "./codec.ts";
import { daysFromCivil, parseDtype } from "./dtype.ts";
import { fail, notYet } from "./errors.ts";
import { formatTableMarkdown, type TableMarkdownOptions } from "./format.ts";
import { toJsonSchema } from "./jsonschema.ts";
import { buildColumn } from "./local.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  unwrapDtype,
} from "./result.ts";
import type { TypeSpecImpl } from "./types.ts";

export { toJsonSchema };
export type { JsonSchema, JsonSchemaInput, JsonSchemaObject, JsonSchemaOptions, QueryJsonSchema, TableMarkdownOptions };

// ---- Public option types ----------------------------------------------------

export interface DelimitedReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Field delimiter character (default `","` for `fromCsv`, `"\t"` for `fromTsv`). */
  readonly delimiter?: string;
  /**
   * Column headers:
   * - `true` (default): first row supplies column names,
   * - `false`: auto-generate `c1`, `c2`, ... and treat the first row as data,
   * - `readonly string[]`: use these column names and treat the first row as data.
   */
  readonly header?: boolean | readonly string[];
  /**
   * Unquoted field tokens interpreted as SQL `NULL` (default `["", "NULL", "null", "\\N"]`).
   * Pass `[]` to keep every empty field as `""`.
   */
  readonly nullValues?: readonly string[];
  /** Optional explicit static schema spec (`t.*`); skips inference and types the returned `Table`. */
  readonly columns?: Spec;
  /** Infer ClickHouse scalar types from values when `columns` is omitted (default `true`). */
  readonly infer?: boolean;
  /** Trim leading/trailing ASCII spaces and tabs around unquoted fields (default `false`). */
  readonly trim?: boolean;
}

export interface RowsReadOptions<Spec extends SchemaSpec | undefined = undefined> {
  /** Optional explicit static schema spec (`t.*`); skips inference and types the returned `Table`. */
  readonly columns?: Spec;
}

export interface DelimitedWriteOptions {
  /** Field delimiter character (default `","` for `toCsv`, `"\t"` for `toTsv`). */
  readonly delimiter?: string;
  /** Emit header row first (default `true`). */
  readonly header?: boolean;
  /** Text emitted for `null` cells (default `""`). */
  readonly nullText?: string;
  /** Row line ending (default `"\n"`). */
  readonly lineEnding?: "\n" | "\r\n";
}

export interface JsonWriteOptions {
  /** Pretty-print JSON with `2` spaces (`true`) or a custom indent width (default `false`). */
  readonly pretty?: boolean | number;
  /**
   * How to serialize `bigint` values in JSON (L5):
   * - `"unsafe"` (default): safe integers (`±(2^53 - 1)`) serialize as JSON numbers; wider integers serialize as exact decimal strings.
   * - `"always"`: all `bigint` values serialize as exact decimal strings.
   */
  readonly bigintAsString?: "unsafe" | "always";
}

// ---- Constants & exact parsers ----------------------------------------------

const MAX_SAFE = 9_007_199_254_740_991n;
const MIN_SAFE = -9_007_199_254_740_991n;
const INT32_MIN = -2_147_483_648n;
const INT32_MAX = 2_147_483_647n;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const INT128_MIN = -(1n << 127n);
const INT128_MAX = (1n << 127n) - 1n;

const DEFAULT_NULL_TOKENS: readonly string[] = Object.freeze(["", "NULL", "null", "\\N"]);
const DEFAULT_NULL_TOKEN_SET = new Set<string>(DEFAULT_NULL_TOKENS);

const INT_RE = /^-?(?:0|[1-9]\d*)$/;
const FLOAT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)$/;
const DATE_RE = /^(-?\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(-?\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/;
const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

const LOCAL_IO_META: ResultMeta = Object.freeze({
  queryId: "io",
  planHash: "io",
  complete: true,
  order: "total",
  approximate: Object.freeze([]),
  cache: "none",
  advice: Object.freeze([]),
  ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
});

function isDecimalValue(v: unknown): v is DecimalValue {
  return (
    v instanceof DecimalValueImpl ||
    (v !== null && typeof v === "object" && typeof (v as DecimalValue).unscaled === "bigint" && typeof (v as DecimalValue).scale === "number")
  );
}

function isDateValue(v: unknown): v is DateValue {
  return (
    v instanceof DateValueImpl ||
    (v !== null && typeof v === "object" && typeof (v as DateValue).days === "number" && typeof (v as DateValue).toISOString === "function" && !("ticks" in v))
  );
}

function isInstantValue(v: unknown): v is InstantValue {
  return (
    v instanceof InstantValueImpl ||
    (v !== null && typeof v === "object" && typeof (v as InstantValue).ticks === "bigint" && typeof (v as InstantValue).precision === "number")
  );
}

function isValidCivil(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  return d <= dim;
}

function parseIsoDateDays(text: string): bigint | undefined {
  const m = DATE_RE.exec(text);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!isValidCivil(y, mo, d)) return undefined;
  return daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
}

function parseIsoDateTime(text: string): { readonly ticks: bigint; readonly precision: DateTimePrecision } | undefined {
  const m = DATETIME_RE.exec(text);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6]);
  if (!isValidCivil(y, mo, d) || hh > 23 || mm > 59 || ss > 59) return undefined;
  const frac = m[7] ?? "";
  let offsetSec = 0n;
  if (m[9]) {
    const oh = Number(m[10]);
    const om = Number(m[11]);
    if (oh > 23 || om > 59) return undefined;
    const sign = m[9] === "+" ? 1n : -1n;
    offsetSec = sign * (BigInt(oh) * 3600n + BigInt(om) * 60n);
  }
  const days = daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
  const epochSec = days * 86_400n + BigInt(hh) * 3600n + BigInt(mm) * 60n + BigInt(ss) - offsetSec;
  const precision = Math.min(9, frac.length) as DateTimePrecision;
  if (precision === 0) return { ticks: epochSec, precision: 0 };
  const scale = 10n ** BigInt(precision);
  const fracVal = BigInt(frac.slice(0, precision).padEnd(precision, "0"));
  return { ticks: epochSec * scale + fracVal, precision };
}

function scaleTicks(ticks: bigint, fromPrec: number, toPrec: number): bigint {
  if (fromPrec === toPrec) return ticks;
  if (toPrec > fromPrec) return ticks * 10n ** BigInt(toPrec - fromPrec);
  const div = 10n ** BigInt(fromPrec - toPrec);
  return ticks / div;
}

function parseDecimalUnscaled(text: string, precision: number, scale: number, colName: string): bigint {
  const m = DECIMAL_RE.exec(text.trim());
  if (!m) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Decimal(${precision}, ${scale}) value ${JSON.stringify(text)}.`);
  const neg = m[1] === "-";
  const intPart = m[2]!;
  const fracPart = m[3] ?? "";
  const exp = m[4] !== undefined ? Number(m[4]) : 0;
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

function checkIntRange(value: bigint, bits: number, signed: boolean, colName: string): bigint {
  const min = signed ? -(1n << BigInt(bits - 1)) : 0n;
  const max = signed ? (1n << BigInt(bits - 1)) - 1n : (1n << BigInt(bits)) - 1n;
  if (value < min || value > max) {
    fail("E-TYPE", `Column ${JSON.stringify(colName)}: integer ${value.toString()} is out of range for ${signed ? "Int" : "UInt"}${bits}.`);
  }
  return value;
}

/** Coerce a value inside a nested Array/Map into its public JS runtime representation (`Table.col().get()` shape). */
function coerceNestedValue(raw: unknown, dtype: ChDtype, colName: string): unknown {
  const coerced = coerceValue(raw, dtype, colName);
  if (coerced === null) return null;
  const base = unwrapDtype(dtype);
  switch (base.kind) {
    case "int":
      return base.bits <= 32 ? Number(coerced as bigint) : coerced;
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

function coerceValue(raw: unknown, dtype: ChDtype, colName: string): unknown {
  const isNullable = dtype.kind === "nullable";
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
        const s = raw.trim();
        if (!/^[+-]?\d+$/.test(s)) {
          fail("E-TYPE", `Column ${JSON.stringify(colName)}: cannot parse ${JSON.stringify(raw)} as ${base.signed ? "Int" : "UInt"}${base.bits}.`);
        }
        bi = BigInt(s);
      } else {
        fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected integer value, got ${typeof raw}.`);
      }
      return checkIntRange(bi, base.bits, base.signed, colName);
    }
    case "float": {
      if (typeof raw === "number") return raw;
      if (typeof raw === "bigint") return Number(raw);
      if (typeof raw === "string") {
        const s = raw.trim();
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
        const s = raw.trim().toLowerCase();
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
        days = daysFromCivil(BigInt(raw.getUTCFullYear()), BigInt(raw.getUTCMonth() + 1), BigInt(raw.getUTCDate()));
      } else if (typeof raw === "string") {
        const parsed = parseIsoDateDays(raw.trim());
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
      return days;
    }
    case "datetime": {
      if (isInstantValue(raw)) {
        return scaleTicks(raw.ticks, raw.precision, 0);
      }
      if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Date.`);
        return BigInt(Math.floor(raw.getTime() / 1000));
      }
      if (typeof raw === "string") {
        const parsed = parseIsoDateTime(raw.trim());
        if (!parsed) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid DateTime ${JSON.stringify(raw)}.`);
        return scaleTicks(parsed.ticks, parsed.precision, 0);
      }
      if (typeof raw === "bigint") return raw;
      if (typeof raw === "number" && Number.isInteger(raw)) return BigInt(raw);
      fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected DateTime value, got ${typeof raw}.`);
    }
    case "datetime64": {
      const prec = base.precision;
      if (isInstantValue(raw)) {
        return scaleTicks(raw.ticks, raw.precision, prec);
      }
      if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid Date.`);
        return scaleTicks(BigInt(raw.getTime()), 3, prec);
      }
      if (typeof raw === "string") {
        const parsed = parseIsoDateTime(raw.trim());
        if (!parsed) fail("E-TYPE", `Column ${JSON.stringify(colName)}: invalid DateTime64(${prec}) ${JSON.stringify(raw)}.`);
        return scaleTicks(parsed.ticks, parsed.precision, prec);
      }
      if (typeof raw === "bigint") return raw;
      if (typeof raw === "number" && Number.isInteger(raw)) return BigInt(raw);
      fail("E-TYPE", `Column ${JSON.stringify(colName)}: expected DateTime64 value, got ${typeof raw}.`);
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
    case "string":
    case "uuid":
    case "ipv4":
    case "ipv6": {
      if (typeof raw === "string") return raw;
      if (typeof raw === "object" && raw !== null) {
        if (isDecimalValue(raw)) return raw.toString();
        if (isInstantValue(raw)) return raw.toISOString();
        if (isDateValue(raw)) return raw.toISOString();
        if (raw instanceof Date) return raw.toISOString();
        return JSON.stringify(toJsonFriendly(raw, "unsafe"));
      }
      return String(raw);
    }
    default:
      return raw;
  }
}

// ---- Automatic type inference -----------------------------------------------

function inferColumnType(values: readonly unknown[], parseStrings: boolean): { readonly typeText: string; readonly dtype: ChDtype } {
  let hasNull = false;
  let nonNullCount = 0;

  let allBool = true;
  let allInt = true;
  let allFloat = true;
  let allDecimal = true;
  let allDate = true;
  let allDateTime = true;
  let allArray = true;
  const arrayElems: unknown[] = [];

  let minInt: bigint | undefined;
  let maxInt: bigint | undefined;
  let decScale: number | undefined;
  let maxDtPrec = 0;
  let dtTz: string | undefined = "UTC";

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) {
      hasNull = true;
      continue;
    }
    nonNullCount++;

    if (Array.isArray(v)) {
      allBool = allInt = allFloat = allDecimal = allDate = allDateTime = false;
      for (let j = 0; j < v.length; j++) arrayElems.push(v[j]);
      continue;
    }
    allArray = false;

    if (typeof v === "boolean") {
      allInt = allFloat = allDecimal = allDate = allDateTime = false;
      continue;
    }
    if (typeof v === "bigint") {
      allBool = allDecimal = allDate = allDateTime = false;
      if (minInt === undefined || v < minInt) minInt = v;
      if (maxInt === undefined || v > maxInt) maxInt = v;
      if (v < MIN_SAFE || v > MAX_SAFE) allFloat = false;
      continue;
    }
    if (typeof v === "number") {
      allBool = allDecimal = allDate = allDateTime = false;
      if (Number.isInteger(v) && Number.isSafeInteger(v)) {
        const bi = BigInt(v);
        if (minInt === undefined || bi < minInt) minInt = bi;
        if (maxInt === undefined || bi > maxInt) maxInt = bi;
      } else {
        allInt = false;
      }
      continue;
    }
    if (isDecimalValue(v)) {
      allBool = allInt = allFloat = allDate = allDateTime = false;
      if (decScale === undefined) decScale = v.scale;
      else if (decScale !== v.scale) allDecimal = false;
      continue;
    }
    if (isDateValue(v)) {
      allBool = allInt = allFloat = allDecimal = allDateTime = false;
      continue;
    }
    if (isInstantValue(v)) {
      allBool = allInt = allFloat = allDecimal = allDate = false;
      if (v.precision > maxDtPrec) maxDtPrec = v.precision;
      dtTz = v.tz ?? dtTz;
      continue;
    }
    if (v instanceof Date) {
      allBool = allInt = allFloat = allDecimal = allDate = false;
      if (3 > maxDtPrec) maxDtPrec = 3;
      continue;
    }
    if (typeof v === "string" && parseStrings) {
      allDecimal = false;
      if (v !== "true" && v !== "false") allBool = false;
      if (allInt || allFloat) {
        if (INT_RE.test(v)) {
          const bi = BigInt(v);
          if (minInt === undefined || bi < minInt) minInt = bi;
          if (maxInt === undefined || bi > maxInt) maxInt = bi;
          if (bi < MIN_SAFE || bi > MAX_SAFE) allFloat = false;
        } else {
          allInt = false;
          if (!FLOAT_RE.test(v)) allFloat = false;
        }
      }
      if (allDate && parseIsoDateDays(v) === undefined) allDate = false;
      if (allDateTime) {
        const parsed = parseIsoDateTime(v);
        if (!parsed) allDateTime = false;
        else if (parsed.precision > maxDtPrec) maxDtPrec = parsed.precision;
      }
      continue;
    }

    // Plain string (with parseStrings = false) or arbitrary value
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
  } else if (allBool) {
    baseText = "Bool";
  } else if (allInt && minInt !== undefined && maxInt !== undefined) {
    const anyBigInt = values.some((v) => typeof v === "bigint");
    if (!anyBigInt && minInt >= INT32_MIN && maxInt <= INT32_MAX) baseText = "Int32";
    else if (minInt >= INT64_MIN && maxInt <= INT64_MAX) baseText = "Int64";
    else if (minInt >= INT128_MIN && maxInt <= INT128_MAX) baseText = "Int128";
    else baseText = "String";
  } else if (allFloat) {
    baseText = "Float64";
  } else if (allDecimal && decScale !== undefined) {
    baseText = `Decimal(38, ${decScale})`;
  } else if (allDate) {
    baseText = "Date32";
  } else if (allDateTime) {
    baseText = dtTz ? `DateTime64(${maxDtPrec}, '${dtTz}')` : `DateTime64(${maxDtPrec})`;
  } else {
    baseText = "String";
  }

  const fullText = hasNull ? `Nullable(${baseText})` : baseText;
  return { typeText: fullText, dtype: parseDtype(fullText) };
}

function resolveSchemaSpec(spec: SchemaSpec): readonly ResultColumn[] {
  const entries = Object.entries(spec);
  if (entries.length === 0) fail("E-TYPE", "Schema spec must declare at least one column.");
  return entries.map(([name, raw]) => {
    const ts = raw as unknown as TypeSpecImpl;
    if (!ts || typeof ts !== "object" || typeof ts.text !== "string" || !("rt" in ts)) {
      fail("E-TYPE", `Column ${JSON.stringify(name)} requires a type spec from t.`);
    }
    return Object.freeze({ name, typeText: ts.text, dtype: parseDtype(ts.text) });
  });
}

function buildTableFromRawColumns(
  names: readonly string[],
  rawCols: readonly (readonly unknown[])[],
  numRows: number,
  options: { readonly columns?: SchemaSpec; readonly parseStrings: boolean; readonly infer: boolean },
): Table<DynamicSchema> {
  let infos: readonly ResultColumn[];
  let alignedCols: readonly (readonly unknown[])[];

  if (options.columns) {
    infos = resolveSchemaSpec(options.columns);
    const byName = new Map<string, readonly unknown[]>();
    for (let i = 0; i < names.length; i++) byName.set(names[i]!, rawCols[i]!);
    alignedCols = infos.map((info) => byName.get(info.name) ?? new Array<unknown>(numRows).fill(null));
  } else {
    infos = names.map((name, idx) => {
      const colVals = rawCols[idx]!;
      if (!options.infer) {
        const hasNull = colVals.some((v) => v === null || v === undefined);
        const typeText = hasNull ? "Nullable(String)" : "String";
        return Object.freeze({ name, typeText, dtype: parseDtype(typeText) });
      }
      const inferred = inferColumnType(colVals, options.parseStrings);
      return Object.freeze({ name, typeText: inferred.typeText, dtype: inferred.dtype });
    });
    alignedCols = rawCols;
  }

  const inits = infos.map((info, idx) => {
    const src = alignedCols[idx]!;
    const coerced = new Array<unknown>(numRows);
    for (let r = 0; r < numRows; r++) {
      coerced[r] = coerceValue(src[r], info.dtype, info.name);
    }
    return buildColumn(info, coerced);
  });

  return new TableImpl(numRows, inits, LOCAL_IO_META) as unknown as Table<DynamicSchema>;
}

// ---- RFC-4180 CSV / TSV parser ----------------------------------------------

interface ParsedCell {
  readonly value: string;
  readonly quoted: boolean;
}

function parseDelimitedRecords(input: string, delimiter: string): ParsedCell[][] {
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    fail("E-TYPE", `Delimiter must be a single character other than quote or newline, got ${JSON.stringify(delimiter)}.`);
  }
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (text.length === 0) return [];

  const records: ParsedCell[][] = [];
  let row: ParsedCell[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    if (text[i] === '"') {
      // Quoted field
      i++;
      let field = "";
      let closed = false;
      while (i < len) {
        const ch = text[i]!;
        if (ch === '"') {
          if (i + 1 < len && text[i + 1] === '"') {
            field += '"';
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          field += ch;
          i++;
        }
      }
      if (!closed) {
        fail("E-TYPE", `Malformed delimited input: unclosed quoted field on record ${records.length + 1}.`);
      }
      row.push({ value: field, quoted: true });
      if (i < len) {
        const next = text[i]!;
        if (next === delimiter) {
          i++;
          if (i === len) {
            row.push({ value: "", quoted: false });
            records.push(row);
            row = [];
          }
        } else if (next === "\r" || next === "\n") {
          if (next === "\r" && i + 1 < len && text[i + 1] === "\n") i += 2;
          else i++;
          records.push(row);
          row = [];
        } else {
          fail("E-TYPE", `Malformed delimited input: unexpected character ${JSON.stringify(next)} after closing quote on record ${records.length + 1}.`);
        }
      } else {
        records.push(row);
        row = [];
      }
    } else {
      // Unquoted field
      const start = i;
      while (i < len) {
        const ch = text[i]!;
        if (ch === delimiter || ch === "\r" || ch === "\n") break;
        i++;
      }
      row.push({ value: text.slice(start, i), quoted: false });
      if (i < len) {
        const next = text[i]!;
        if (next === delimiter) {
          i++;
          if (i === len) {
            row.push({ value: "", quoted: false });
            records.push(row);
            row = [];
          }
        } else {
          if (next === "\r" && i + 1 < len && text[i + 1] === "\n") i += 2;
          else i++;
          records.push(row);
          row = [];
        }
      } else {
        records.push(row);
        row = [];
      }
    }
  }

  return records;
}

// ---- Readers -> Table -------------------------------------------------------

/**
 * Decode an Apache Arrow IPC stream (`ArrowStream`) or Arrow IPC File (`.arrow` / `.feather`, `ARROW1` magic)
 * into an immutable `chdf` `Table`. Pure and synchronous (L10).
 */
export function fromArrow<S extends Schema = DynamicSchema>(bytes: Uint8Array | ArrayBuffer): Table<S> {
  const u8 = bytes instanceof Uint8Array ? bytes : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : fail("E-TYPE", "fromArrow() expects a Uint8Array or ArrayBuffer.");
  const codec = getArrowCodec();
  if (!codec) notYet("fromArrow()", 'Import "@chdf/chdf/arrow" to enable ArrowStream decoding.');
  const isArrowFile =
    u8.byteLength >= 6 &&
    u8[0] === 0x41 &&
    u8[1] === 0x52 &&
    u8[2] === 0x52 &&
    u8[3] === 0x4f &&
    u8[4] === 0x57 &&
    u8[5] === 0x31;
  if (isArrowFile) {
    if (!codec.decodeFile) {
      fail("E-CAPABILITY", "Arrow IPC File (.arrow/.feather) decoding is not supported by the registered Arrow codec.", {
        suggestion: 'Import "@chdf/chdf/arrow" or pass an Arrow IPC Stream (ArrowStream) buffer.',
      });
    }
    return codec.decodeFile(u8, LOCAL_IO_META) as unknown as Table<S>;
  }
  const err = codec.checkFraming(u8);
  if (err) fail("E-STREAM-TRUNCATED", err);
  return codec.decode(u8, LOCAL_IO_META) as unknown as Table<S>;
}

/** Build an immutable `chdf` `Table` from JavaScript row objects with automatic or explicit schema. */
export function fromRows<Spec extends SchemaSpec>(
  rows: readonly object[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromRows<Row extends object>(
  rows: readonly Row[],
  options?: RowsReadOptions<undefined>,
): Table<
  [Row] extends [never]
    ? DynamicSchema
    : Row extends Schema
      ? Row
      : string extends keyof Row
        ? DynamicSchema
        : { readonly [K in keyof Row & string]: ColType<TAny, boolean> }
>;
export function fromRows<S extends Schema = DynamicSchema>(
  rows: readonly object[],
  options?: RowsReadOptions<undefined>,
): Table<S>;
export function fromRows(
  rows: readonly object[],
  options: RowsReadOptions<SchemaSpec | undefined> = {},
): unknown {
  if (!Array.isArray(rows)) fail("E-TYPE", "fromRows() expects an array of row objects.");
  const names: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r === null || typeof r !== "object" || Array.isArray(r)) {
      fail("E-TYPE", `fromRows() row ${i} must be a plain object.`);
    }
    for (const k of Object.keys(r)) {
      if (!seen.has(k)) {
        seen.add(k);
        names.push(k);
      }
    }
  }
  const n = rows.length;
  if (names.length === 0 && !options.columns) {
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
  return buildTableFromRawColumns(names, rawCols, n, {
    ...(options.columns ? { columns: options.columns } : {}),
    parseStrings: false,
    infer: true,
  });
}

function readDelimited(
  text: string,
  defaultDelimiter: string,
  options: DelimitedReadOptions<SchemaSpec | undefined> = {},
): Table<DynamicSchema> {
  if (typeof text !== "string") fail("E-TYPE", "Expected a string input.");
  const delimiter = options.delimiter ?? defaultDelimiter;
  const headerOpt = options.header ?? true;
  const nullSet = new Set(options.nullValues ?? DEFAULT_NULL_TOKENS);
  const infer = options.infer ?? true;
  const trim = options.trim ?? false;

  const records = parseDelimitedRecords(text, delimiter);
  if (records.length === 0) {
    if (options.columns) {
      return buildTableFromRawColumns([], [], 0, { columns: options.columns, parseStrings: true, infer });
    }
    if (Array.isArray(headerOpt)) {
      return buildTableFromRawColumns(headerOpt, headerOpt.map(() => []), 0, { parseStrings: true, infer: false });
    }
    return new TableImpl(0, [], LOCAL_IO_META) as unknown as Table<DynamicSchema>;
  }

  let names: string[];
  let dataStart: number;
  if (headerOpt === true) {
    names = records[0]!.map((cell, idx) => {
      const n = trim ? cell.value.trim() : cell.value;
      return n.length > 0 ? n : `c${idx + 1}`;
    });
    dataStart = 1;
  } else if (headerOpt === false) {
    const width = records.reduce((max, r) => Math.max(max, r.length), 0);
    names = Array.from({ length: width }, (_, idx) => `c${idx + 1}`);
    dataStart = 0;
  } else {
    names = [...headerOpt];
    dataStart = 0;
  }

  // Ensure unique column names
  const usedNames = new Set<string>();
  for (let i = 0; i < names.length; i++) {
    let candidate = names[i]!;
    if (usedNames.has(candidate)) {
      let suffix = 2;
      while (usedNames.has(`${candidate}_${suffix}`)) suffix++;
      candidate = `${candidate}_${suffix}`;
      names[i] = candidate;
    }
    usedNames.add(candidate);
  }

  const numRows = records.length - dataStart;
  const rawCols: unknown[][] = names.map(() => new Array<unknown>(numRows));

  for (let r = 0; r < numRows; r++) {
    const rec = records[dataStart + r]!;
    for (let c = 0; c < names.length; c++) {
      const cell = rec[c];
      if (!cell) {
        rawCols[c]![r] = null;
        continue;
      }
      const rawText = !cell.quoted && trim ? cell.value.trim() : cell.value;
      if (!cell.quoted && nullSet.has(rawText)) {
        rawCols[c]![r] = null;
      } else {
        rawCols[c]![r] = rawText;
      }
    }
  }

  return buildTableFromRawColumns(names, rawCols, numRows, {
    ...(options.columns ? { columns: options.columns } : {}),
    parseStrings: true,
    infer,
  });
}

/** Parse RFC-4180 CSV text into an immutable `chdf` `Table`. */
export function fromCsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromCsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;
export function fromCsv(
  text: string,
  options: DelimitedReadOptions<SchemaSpec | undefined> = {},
): unknown {
  return readDelimited(text, ",", options);
}

/** Parse tab-separated (TSV) text into an immutable `chdf` `Table`. */
export function fromTsv<Spec extends SchemaSpec>(
  text: string,
  options: DelimitedReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromTsv<S extends Schema = DynamicSchema>(
  text: string,
  options?: DelimitedReadOptions<undefined>,
): Table<S>;
export function fromTsv(
  text: string,
  options: DelimitedReadOptions<SchemaSpec | undefined> = {},
): unknown {
  return readDelimited(text, "\t", options);
}

/** Parse a JSON array of row objects (string or already parsed array) into an immutable `chdf` `Table`. */
export function fromJson<Spec extends SchemaSpec>(
  input: string | readonly Record<string, unknown>[],
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromJson<S extends Schema = DynamicSchema>(
  input: string | readonly Record<string, unknown>[],
  options?: RowsReadOptions<undefined>,
): Table<S>;
export function fromJson(
  input: string | readonly Record<string, unknown>[],
  options: RowsReadOptions<SchemaSpec | undefined> = {},
): unknown {
  let parsed: unknown;
  if (typeof input === "string") {
    const trimmed = input.startsWith("\uFEFF") ? input.slice(1).trim() : input.trim();
    if (trimmed === "") return fromRows([], options as never);
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      fail("E-TYPE", `fromJson() failed to parse JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    parsed = input;
  }
  if (!Array.isArray(parsed)) {
    fail("E-TYPE", "fromJson() expects a JSON array of row objects (use fromNdjson() for newline-delimited JSON).");
  }
  return fromRows(parsed as readonly Record<string, unknown>[], options as never);
}

/** Parse newline-delimited JSON (NDJSON / JSONEachRow) into an immutable `chdf` `Table`. */
export function fromNdjson<Spec extends SchemaSpec>(
  text: string,
  options: RowsReadOptions<Spec> & { readonly columns: Spec },
): Table<SchemaOfSpec<Spec>>;
export function fromNdjson<S extends Schema = DynamicSchema>(
  text: string,
  options?: RowsReadOptions<undefined>,
): Table<S>;
export function fromNdjson(
  text: string,
  options: RowsReadOptions<SchemaSpec | undefined> = {},
): unknown {
  if (typeof text !== "string") fail("E-TYPE", "fromNdjson() expects a string.");
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch (err) {
      fail("E-TYPE", `fromNdjson() invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      fail("E-TYPE", `fromNdjson() line ${i + 1} must be a JSON object.`);
    }
    rows.push(obj as Record<string, unknown>);
  }
  return fromRows(rows, options as never);
}

// ---- Writers <- Table -------------------------------------------------------

function toJsonFriendly(value: unknown, bigintMode: "unsafe" | "always"): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    if (bigintMode === "always" || value < MIN_SAFE || value > MAX_SAFE) return value.toString();
    return Number(value);
  }
  if (typeof value === "number") {
    return Object.is(value, -0) ? 0 : value;
  }
  if (isDecimalValue(value)) return value.toString();
  if (isInstantValue(value)) return value.toISOString();
  if (isDateValue(value)) return value.toISOString();
  if (value instanceof Uint8Array) return Array.from(value);
  if (Array.isArray(value)) return value.map((item) => toJsonFriendly(item, bigintMode));
  if (value instanceof Map) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of value) {
      Object.defineProperty(obj, String(k), {
        value: toJsonFriendly(v, bigintMode),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return obj;
  }
  return value;
}

function formatDelimitedCell(value: unknown, nullText: string): string {
  if (value === null || value === undefined) return nullText;
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Object.is(value, -0) ? "0" : String(value);
  if (isDecimalValue(value)) return value.toString();
  if (isInstantValue(value)) return value.toISOString();
  if (isDateValue(value)) return value.toISOString();
  return JSON.stringify(toJsonFriendly(value, "unsafe"));
}

function quoteDelimitedField(text: string, delimiter: string): string {
  if (text.includes(delimiter) || text.includes('"') || text.includes("\n") || text.includes("\r")) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function writeDelimited(table: AnyTable, defaultDelimiter: string, options: DelimitedWriteOptions = {}): string {
  const delimiter = options.delimiter ?? defaultDelimiter;
  if (delimiter.length !== 1 || delimiter === '"' || delimiter === "\r" || delimiter === "\n") {
    fail("E-TYPE", `Delimiter must be a single character other than quote or newline, got ${JSON.stringify(delimiter)}.`);
  }
  const includeHeader = options.header ?? true;
  const nullText = options.nullText ?? "";
  const lineEnding = options.lineEnding ?? "\n";

  const cols = table.columns.map((c) => table.col(c.name));
  const lines: string[] = [];
  if (includeHeader) {
    lines.push(table.columns.map((c) => quoteDelimitedField(c.name, delimiter)).join(delimiter));
  }
  const n = table.numRows;
  for (let r = 0; r < n; r++) {
    const cells = new Array<string>(cols.length);
    for (let c = 0; c < cols.length; c++) {
      const val = cols[c]!.get(r);
      const formatted = formatDelimitedCell(val, nullText);
      cells[c] =
        val === null
          ? formatted
          : formatted === "" || formatted === nullText || DEFAULT_NULL_TOKEN_SET.has(formatted)
            ? `"${formatted.replace(/"/g, '""')}"`
            : quoteDelimitedField(formatted, delimiter);
    }
    lines.push(cells.join(delimiter));
  }
  const out = lines.join(lineEnding);
  // A 1-column CSV whose final row is empty (unquoted nullText === "") needs a trailing lineEnding
  // so RFC-4180 parsers distinguish the final null record from a trailing POSIX newline at EOF.
  if (cols.length === 1 && n > 0 && lines[lines.length - 1] === "") {
    return out + lineEnding;
  }
  return out;
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to RFC-4180 CSV text without float precision loss (L5, L10). */
export function toCsv(table: AnyTable, options?: DelimitedWriteOptions): string {
  return writeDelimited(table, ",", options);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to TSV text without float precision loss (L5, L10). */
export function toTsv(table: AnyTable, options?: DelimitedWriteOptions): string {
  return writeDelimited(table, "\t", options);
}

/** Options controlling JSON-friendly row materialization (`toSerializableRows()`). */
export type SerializableRowsOptions = Omit<JsonWriteOptions, "pretty">;

/** Convert a `chdf` `Table` or `AnyTable` into plain JSON-safe row objects suitable for `Response.json(...)` or `JSON.stringify(...)` (L5, L10). */
export function toSerializableRows(table: AnyTable, options: SerializableRowsOptions = {}): Record<string, unknown>[] {
  if (table === null || typeof table !== "object" || !Array.isArray(table.columns) || typeof table.numRows !== "number" || typeof table.col !== "function") {
    fail("E-TYPE", "toSerializableRows() expects a chdf Table.");
  }
  const mode = options.bigintAsString ?? "unsafe";
  if (mode !== "unsafe" && mode !== "always") {
    fail("E-TYPE", `toSerializableRows() bigintAsString must be "unsafe" or "always", got ${JSON.stringify(mode)}.`);
  }
  const names = table.columns.map((c) => c.name);
  const cols = names.map((name) => table.col(name));
  if (cols.length > 0) void cols[0]!.length;
  const out: Record<string, unknown>[] = new Array(table.numRows);
  for (let r = 0; r < table.numRows; r++) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      Object.defineProperty(obj, names[c]!, {
        value: toJsonFriendly(cols[c]!.get(r), mode),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    out[r] = obj;
  }
  return out;
}

/** Format an immutable `chdf` `Table` or `AnyTable` as a GitHub-Flavored Markdown table (L10). */
export function toMarkdown(table: AnyTable, options?: TableMarkdownOptions): string {
  if (table === null || typeof table !== "object" || !Array.isArray(table.columns) || typeof table.numRows !== "number" || typeof table.col !== "function") {
    fail("E-TYPE", "toMarkdown() expects a chdf Table.");
  }
  if (options?.maxRows !== undefined) {
    if (typeof options.maxRows !== "number" || !Number.isInteger(options.maxRows) || options.maxRows < 0) {
      fail("E-TYPE", "toMarkdown() maxRows must be a non-negative integer.");
    }
  }
  if (typeof table.toMarkdown === "function") return table.toMarkdown(options);
  return formatTableMarkdown(table as never, options);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to a JSON array string without precision loss (L5, L10). */
export function toJson(table: AnyTable, options: JsonWriteOptions = {}): string {
  const indent = options.pretty === true ? 2 : typeof options.pretty === "number" ? options.pretty : undefined;
  return JSON.stringify(toSerializableRows(table, options), null, indent);
}

/** Serialize an immutable `chdf` `Table` or `AnyTable` to newline-delimited JSON (NDJSON / JSONEachRow) (L5, L10). */
export function toNdjson(table: AnyTable, options: Omit<JsonWriteOptions, "pretty"> = {}): string {
  const mode = options.bigintAsString ?? "unsafe";
  const names = table.columns.map((c) => c.name);
  const cols = names.map((name) => table.col(name));
  if (cols.length > 0) void cols[0]!.length;
  const lines: string[] = new Array(table.numRows);
  for (let r = 0; r < table.numRows; r++) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      Object.defineProperty(obj, names[c]!, {
        value: toJsonFriendly(cols[c]!.get(r), mode),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    lines[r] = JSON.stringify(obj);
  }
  return lines.join("\n");
}

