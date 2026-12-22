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
  AnyFrame,
  AnyTable,
  ChDtype,
  ColType,
  CompiledQuery,
  DateTimePrecision,
  DateValue,
  DecimalValue,
  Domain,
  DynamicSchema,
  EndpointSpec,
  InstantValue,
  ModelDescription,
  ParamInfo,
  RequestPolicy,
  ResultColumn,
  ResultMeta,
  Schema,
  SchemaOfSpec,
  SchemaSpec,
  SealedEntry,
  SemanticModel,
  TAny,
  Table,
} from "../spec/contracts.ts";
import "./arrow.ts";
import { getArrowCodec } from "./codec.ts";
import { daysFromCivil, parseDtype } from "./dtype.ts";
import { fail, notYet } from "./errors.ts";
import { formatTableMarkdown, type TableMarkdownOptions } from "./format.ts";
import { buildColumn } from "./local.ts";
import {
  DateValueImpl,
  DecimalValueImpl,
  InstantValueImpl,
  TableImpl,
  unwrapDtype,
} from "./result.ts";
import type { TypeSpecImpl } from "./types.ts";

export type { TableMarkdownOptions };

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

/** A single JSON Schema object node emitted by `toJsonSchema()`. */
export interface JsonSchemaObject {
  readonly $schema?: string;
  readonly description?: string;
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly items?: boolean | JsonSchema | readonly JsonSchema[];
  readonly prefixItems?: readonly JsonSchema[];
  readonly additionalItems?: boolean | JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
  readonly enum?: readonly unknown[];
  readonly examples?: readonly unknown[];
  readonly anyOf?: readonly JsonSchema[];
}

/** JSON Schema node returned for query parameters and result row columns. */
export type JsonSchema = JsonSchemaObject;

/** Query compilation, sealing, frame, table, or semantic model accepted by `toJsonSchema()` (decision 0176). */
export type JsonSchemaInput =
  | CompiledQuery
  | SealedEntry
  | EndpointSpec
  | AnyFrame
  | AnyTable
  | SemanticModel<any, any>;

/** Options controlling JSON Schema draft, 64-bit integer row encoding, strictness, and `SemanticModel` policy scoping. */
export interface JsonSchemaOptions {
  /** Target JSON Schema dialect (`"2020-12"` default, or `"draft-07"`). */
  readonly draft?: "2020-12" | "draft-07";
  /** Match `toJson(..., { bigintAsString })` for 64/128/256-bit integer row columns (default `"unsafe"`). */
  readonly bigintAsString?: "unsafe" | "always";
  /** Whether object schemas for known parameter/column shapes allow extra properties (default `false`). */
  readonly additionalProperties?: boolean;
  /** Optional `RequestPolicy` constraining `SemanticModel` `AnalyticalRequest` JSON Schemas (decision 0176). */
  readonly policy?: RequestPolicy;
  /** Optional table name (`"db.table"` or `"table"`) to scope a `SemanticModel` JSON Schema to one table (decision 0176). */
  readonly table?: string;
}

/** Deterministic, deeply frozen JSON Schema pair for a query's parameters and result rows. */
export interface QueryJsonSchema {
  readonly $schema: string;
  readonly parameters: JsonSchemaObject;
  readonly row: JsonSchemaObject;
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
      const v = rowObj[k];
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
    for (const [k, v] of value) obj[String(k)] = toJsonFriendly(v, bigintMode);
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
  const lines: string[] = new Array(table.numRows);
  for (let r = 0; r < table.numRows; r++) {
    const obj: Record<string, unknown> = {};
    for (let c = 0; c < names.length; c++) {
      obj[names[c]!] = toJsonFriendly(cols[c]!.get(r), mode);
    }
    lines[r] = JSON.stringify(obj);
  }
  return lines.join("\n");
}

// ---- JSON Schema emission (L5, L10) ----------------------------------------

const SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";
const SCHEMA_DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const SAFE_MIN_NUM = -9_007_199_254_740_991;
const SAFE_MAX_NUM = 9_007_199_254_740_991;

function deepFreezeSchema<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    if (Array.isArray(value)) {
      for (const item of value) deepFreezeSchema(item);
    } else {
      for (const key of Object.keys(value)) {
        deepFreezeSchema((value as Record<string, unknown>)[key]);
      }
    }
    Object.freeze(value);
  }
  return value;
}

function setProp(target: Record<string, JsonSchema>, key: string, schema: JsonSchema): void {
  Object.defineProperty(target, key, { value: schema, enumerable: true, configurable: true, writable: true });
}

function unwrapSchemaWrappers(dtype: ChDtype): ChDtype {
  let cur = dtype;
  while (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
    cur = cur.inner;
  }
  return cur;
}

function dtypeToJsonSchema(
  dtype: ChDtype,
  mode: "param" | "row",
  bigintAsString: "unsafe" | "always",
  draft: "2020-12" | "draft-07",
): JsonSchema {
  const cur = unwrapSchemaWrappers(dtype);
  switch (cur.kind) {
    case "lowCardinality":
    case "simpleAggregateFunction":
      return dtypeToJsonSchema(cur.inner, mode, bigintAsString, draft);
    case "nullable": {
      const inner = dtypeToJsonSchema(cur.inner, mode, bigintAsString, draft);
      if (Object.keys(inner).length === 0) return {};
      if (inner.anyOf) {
        if (inner.anyOf.some((branch) => branch.type === "null")) return inner;
        return { anyOf: [...inner.anyOf, { type: "null" }] };
      }
      return { anyOf: [inner, { type: "null" }] };
    }
    case "bool":
      return mode === "param" ? { type: "boolean", enum: [true, false] } : { type: "boolean" };
    case "int": {
      if (cur.bits === 8) return { type: "integer", minimum: cur.signed ? -128 : 0, maximum: cur.signed ? 127 : 255 };
      if (cur.bits === 16) return { type: "integer", minimum: cur.signed ? -32768 : 0, maximum: cur.signed ? 32767 : 65535 };
      if (cur.bits === 32) {
        return { type: "integer", minimum: cur.signed ? -2147483648 : 0, maximum: cur.signed ? 2147483647 : 4294967295 };
      }
      const pattern = cur.signed ? "^-?\\d+$" : "^\\d+$";
      if (mode === "param" || bigintAsString === "always") {
        return { type: "string", pattern };
      }
      return {
        anyOf: [
          { type: "integer", minimum: cur.signed ? SAFE_MIN_NUM : 0, maximum: SAFE_MAX_NUM },
          { type: "string", pattern },
        ],
      };
    }
    case "decimal":
      return {
        type: "string",
        pattern: cur.scale === 0 ? "^-?\\d+$" : `^-?\\d+(?:\\.\\d{1,${cur.scale}})?$`,
      };
    case "float":
      return { type: "number" };
    case "string":
      return { type: "string" };
    case "date":
      return {
        type: "string",
        pattern: cur.wide ? "^-?\\d{4,6}-\\d{2}-\\d{2}$" : "^\\d{4}-\\d{2}-\\d{2}$",
        format: "date",
      };
    case "datetime":
    case "datetime64":
      return { type: "string", format: "date-time" };
    case "enum":
      return { type: "string", enum: cur.members.map(([label]) => label) };
    case "uuid":
      return { type: "string", format: "uuid" };
    case "ipv4":
      return { type: "string", format: "ipv4" };
    case "ipv6":
      return { type: "string", format: "ipv6" };
    case "array":
      return { type: "array", items: dtypeToJsonSchema(cur.item, mode, bigintAsString, draft) };
    case "map":
      return { type: "object", additionalProperties: dtypeToJsonSchema(cur.value, mode, bigintAsString, draft) };
    case "tuple": {
      const elements = cur.elements.map((el) => dtypeToJsonSchema(el.dtype, mode, bigintAsString, draft));
      if (elements.length === 0) return { type: "array", minItems: 0, maxItems: 0 };
      if (draft === "2020-12") {
        return { type: "array", prefixItems: elements, items: false, minItems: elements.length, maxItems: elements.length };
      }
      return { type: "array", items: elements, additionalItems: false, minItems: elements.length, maxItems: elements.length };
    }
    case "json":
      return { type: "object" };
    case "opaque":
      return cur.text === "JSON" || /^JSON\(/.test(cur.text) ? { type: "object" } : {};
  }
}

function coerceDomainValue(raw: string | null, dtype: ChDtype): unknown {
  if (raw === null) return null;
  const cur = unwrapSchemaWrappers(dtype);
  if (cur.kind === "bool") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    return raw;
  }
  if (cur.kind === "int" && cur.bits <= 32 && INT_RE.test(raw)) {
    const n = Number(raw);
    if (Number.isSafeInteger(n)) return n;
  }
  if (cur.kind === "float" && raw.trim().length > 0) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

function dedupePreserveOrder(values: readonly unknown[]): unknown[] {
  const seen = new Set<unknown>();
  const out: unknown[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

function applyParamDomain(itemDtype: ChDtype, baseSchema: JsonSchema, domain: Domain | undefined): JsonSchema {
  if (!domain) return baseSchema;
  const unwrapped = unwrapSchemaWrappers(itemDtype);
  const isNullable = unwrapped.kind === "nullable";
  const scalarDtype = isNullable ? unwrapSchemaWrappers(unwrapped.inner) : unwrapped;
  let schema: JsonSchema = baseSchema;

  if (domain.list) {
    const coerced = dedupePreserveOrder(domain.list.values.map((v) => coerceDomainValue(v.value, scalarDtype)));
    if (domain.list.standing === "closed") {
      if (scalarDtype.kind !== "enum" && scalarDtype.kind !== "bool") {
        const nonNull = coerced.filter((v) => v !== null);
        const hasNull = coerced.some((v) => v === null);
        if (isNullable && schema.anyOf && schema.anyOf.length >= 2) {
          const inner = schema.anyOf[0]!;
          const nextInner: JsonSchema = nonNull.length > 0 ? { ...inner, enum: nonNull } : inner;
          schema = { anyOf: [nextInner, ...schema.anyOf.slice(1)] };
        } else if (hasNull) {
          schema = nonNull.length > 0
            ? { anyOf: [{ ...schema, enum: nonNull }, { type: "null" }] }
            : { type: "null" };
        } else if (nonNull.length > 0) {
          schema = { ...schema, enum: nonNull };
        }
      }
    } else if (domain.list.standing === "declared" && coerced.length > 0) {
      // Spec §4.2: declared domains suggest values via `examples` (never closed-domain `enum`); observed values never enter schemas (L14).
      schema = { ...schema, examples: coerced };
    }
  } else if (domain.range?.standing === "declared") {
    const rawBounds = [domain.range.min, domain.range.max].filter((v): v is string => v !== undefined);
    const bounds = dedupePreserveOrder(rawBounds.map((v) => coerceDomainValue(v, scalarDtype)));
    if (bounds.length > 0) {
      schema = { ...schema, examples: bounds };
    }
  }

  if (domain.pattern?.regex !== undefined && scalarDtype.kind === "string") {
    const regex = domain.pattern.regex;
    if (isNullable && schema.anyOf && schema.anyOf.length >= 2) {
      const inner = schema.anyOf[0]!;
      schema = { ...schema, anyOf: [{ ...inner, pattern: regex }, ...schema.anyOf.slice(1)] };
    } else {
      schema = { ...schema, pattern: regex };
    }
  }

  if (domain.length && scalarDtype.kind === "string") {
    const lenExtra: { readonly minLength?: number; readonly maxLength?: number } = {
      ...(domain.length.min !== undefined ? { minLength: domain.length.min } : {}),
      ...(domain.length.max !== undefined ? { maxLength: domain.length.max } : {}),
    };
    if (lenExtra.minLength !== undefined || lenExtra.maxLength !== undefined) {
      if (isNullable && schema.anyOf && schema.anyOf.length >= 2) {
        const inner = schema.anyOf[0]!;
        schema = { ...schema, anyOf: [{ ...inner, ...lenExtra }, ...schema.anyOf.slice(1)] };
      } else {
        schema = { ...schema, ...lenExtra };
      }
    }
  }

  return schema;
}

function buildParametersSchema(
  params: readonly {
    readonly name: string;
    readonly type: string;
    readonly required: boolean;
    readonly many?: boolean;
    readonly domain?: Domain;
  }[],
  bigintAsString: "unsafe" | "always",
  draft: "2020-12" | "draft-07",
  additionalProperties: boolean,
): JsonSchemaObject {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const seenRequired = new Set<string>();

  for (const p of params) {
    if (!p || typeof p.name !== "string" || typeof p.type !== "string") {
      fail("E-TYPE", "toJsonSchema() parameter entries require string name and type.");
    }
    const parsed = parseDtype(p.type);
    const many = p.many === true;
    const itemDtype = many && parsed.kind === "array" ? parsed.item : parsed;
    const baseItem = dtypeToJsonSchema(itemDtype, "param", bigintAsString, draft);
    const itemSchema = applyParamDomain(itemDtype, baseItem, p.domain);
    const propSchema: JsonSchema = many ? { type: "array", items: itemSchema } : itemSchema;
    setProp(properties, p.name, propSchema);
    if (p.required && !seenRequired.has(p.name)) {
      seenRequired.add(p.name);
      required.push(p.name);
    }
  }

  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties,
  };
}

function buildRowSchema(
  columns: readonly ResultColumn[] | readonly { readonly name: string; readonly type: string }[] | undefined,
  bigintAsString: "unsafe" | "always",
  draft: "2020-12" | "draft-07",
  additionalProperties: boolean,
): JsonSchemaObject {
  if (columns === undefined) {
    return { type: "object", additionalProperties: true };
  }
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const col of columns) {
    if (!col || typeof col.name !== "string") {
      fail("E-TYPE", "toJsonSchema() column entries require a string name.");
    }
    let dtype: ChDtype;
    if ("type" in col && typeof col.type === "string") {
      dtype = parseDtype(col.type);
    } else {
      const rc = col as {
        readonly name: string;
        readonly typeText?: string;
        readonly dtype?: ChDtype;
        readonly nullable?: boolean;
      };
      dtype =
        rc.dtype !== undefined
          ? rc.dtype
          : rc.typeText !== undefined
            ? parseDtype(rc.typeText)
            : { kind: "opaque", text: "" };
      const unwrapped = unwrapSchemaWrappers(dtype);
      if (rc.nullable && unwrapped.kind !== "nullable" && unwrapped.kind !== "opaque") {
        dtype = { kind: "nullable", inner: dtype };
      }
    }
    const baseColSchema = dtypeToJsonSchema(dtype, "row", bigintAsString, draft);
    const colDomain = typeof col === "object" && col !== null && "domain" in col ? (col as { readonly domain?: Domain }).domain : undefined;
    setProp(properties, col.name, applyParamDomain(dtype, baseColSchema, colDomain));
    required.push(col.name);
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties,
  };
}

const REQUEST_WHERE_OPS: readonly string[] = [
  "eq",
  "ne",
  "lt",
  "lte",
  "gt",
  "gte",
  "in",
  "notIn",
  "isNull",
  "notNull",
  "contains",
  "icontains",
  "startsWith",
  "endsWith",
  "matches",
  "like",
  "ilike",
  "between",
];

function buildSemanticModelJsonSchema(
  desc: ModelDescription,
  options: {
    readonly policy?: RequestPolicy;
    readonly table?: string;
    readonly bigintAsString: "unsafe" | "always";
    readonly draft: "2020-12" | "draft-07";
    readonly additionalProperties: boolean;
  },
): { readonly parameters: JsonSchemaObject; readonly row: JsonSchemaObject } {
  const { policy, table: focusTable, bigintAsString, draft, additionalProperties } = options;
  const byFull = new Map<string, ModelDescription["tables"][number]>();
  for (const tb of desc.tables) byFull.set(`${tb.database}.${tb.table}`, tb);

  let tables = [...desc.tables];
  if (focusTable !== undefined) {
    tables = tables.filter((tb) => `${tb.database}.${tb.table}` === focusTable || tb.table === focusTable);
    if (!tables.length) {
      fail("E-NAME", `toJsonSchema() table ${JSON.stringify(focusTable)} was not found in SemanticModel.`);
    }
  }
  if (policy?.allowTables) {
    const allow = new Set(policy.allowTables);
    tables = tables.filter((tb) => allow.has(`${tb.database}.${tb.table}`) || allow.has(tb.table));
  }

  const allowedTableNames = tables.map((tb) => `${tb.database}.${tb.table}`);
  const allowDimSet = policy?.allowDimensions ? new Set(policy.allowDimensions) : undefined;
  const allowGroupSet = policy?.allowGroupDimensions ? new Set(policy.allowGroupDimensions) : undefined;
  const allowFilterSet = policy?.allowFilterDimensions ? new Set(policy.allowFilterDimensions) : undefined;
  const allowMeasureSet = policy?.allowMeasures ? new Set(policy.allowMeasures) : undefined;
  const allowRelSet = policy?.allowRelations ? new Set(policy.allowRelations) : undefined;
  const maxHops = policy?.maxHops;

  const allDims = new Set<string>();
  const allMeasures = new Set<string>();
  const timeCols = new Set<string>();

  for (const tb of tables) {
    for (const c of tb.columns) allDims.add(c);
    for (const d of tb.dimensions) allDims.add(d.name);
    for (const m of tb.measures) allMeasures.add(m.name);
    for (const cm of tb.columnMeta ?? []) {
      if (cm.roles?.includes("eventTime")) timeCols.add(cm.name);
      else if (cm.typeText && /^(?:Nullable\(|LowCardinality\()*(?:Date(?:32)?|DateTime(?:64)?)/.test(cm.typeText)) {
        timeCols.add(cm.name);
      }
    }
    if (maxHops === undefined || maxHops >= 1) {
      for (const rel of tb.relations) {
        if (allowRelSet && !allowRelSet.has(rel.name)) continue;
        const target = byFull.get(rel.to);
        if (!target) continue;
        for (const tc of target.columns) allDims.add(`${rel.name}.${tc}`);
        for (const td of target.dimensions) allDims.add(`${rel.name}.${td.name}`);
      }
    }
  }

  const filterList = (items: Iterable<string>, ...sets: (ReadonlySet<string> | undefined)[]): string[] => {
    const out: string[] = [];
    for (const item of items) {
      if (sets.every((s) => s === undefined || s.has(item))) out.push(item);
    }
    return out;
  };

  const selectDims = filterList(allDims, allowDimSet);
  const groupDims = filterList(allDims, allowDimSet, allowGroupSet);
  const filterDims = filterList(allDims, allowDimSet, allowFilterSet);
  const allowedMeasures = filterList(allMeasures, allowMeasureSet);
  const allowedTimeCols = filterList(timeCols, allowDimSet);

  const buildFilterClauseSchema = (colChoices: readonly string[]): JsonSchemaObject => ({
    type: "object",
    properties: {
      col: colChoices.length ? { type: "string", enum: colChoices } : { type: "string" },
      op: { type: "string", enum: REQUEST_WHERE_OPS },
      value: {},
      values: { type: "array", items: {} },
      low: {},
      high: {},
    },
    required: ["col", "op"],
    additionalProperties: false,
  });

  const buildFilterTreeSchema = (colChoices: readonly string[]): JsonSchemaObject => {
    const leaf = buildFilterClauseSchema(colChoices);
    return {
      anyOf: [
        leaf,
        { type: "object", properties: { and: { type: "array", items: leaf, minItems: 1 } }, required: ["and"], additionalProperties: false },
        { type: "object", properties: { or: { type: "array", items: leaf, minItems: 1 } }, required: ["or"], additionalProperties: false },
        { type: "object", properties: { not: leaf }, required: ["not"], additionalProperties: false },
      ],
    };
  };

  const orderByColChoices = dedupePreserveOrder([...selectDims, ...groupDims, ...allowedMeasures]) as string[];
  const orderByItemSchema: JsonSchemaObject = {
    anyOf: [
      orderByColChoices.length ? { type: "string", enum: orderByColChoices } : { type: "string" },
      {
        type: "object",
        properties: {
          by: orderByColChoices.length ? { type: "string", enum: orderByColChoices } : { type: "string" },
          dir: { type: "string", enum: ["asc", "desc"] },
          nulls: { type: "string", enum: ["first", "last"] },
        },
        required: ["by"],
        additionalProperties: false,
      },
    ],
  };

  const reqProps: Record<string, JsonSchema> = {};
  setProp(reqProps, "from", {
    type: "string",
    ...(allowedTableNames.length ? { enum: allowedTableNames } : {}),
    description: "Target semantic model table (database.table).",
  });
  setProp(reqProps, "select", {
    type: "array",
    items: selectDims.length ? { type: "string", enum: selectDims } : { type: "string" },
    minItems: 1,
    description: "Detail / drill-through columns (mutually exclusive with measures and rollup).",
  });
  setProp(reqProps, "by", {
    type: "array",
    items: groupDims.length ? { type: "string", enum: groupDims } : { type: "string" },
    ...(policy?.maxGroupBy !== undefined ? { maxItems: policy.maxGroupBy } : {}),
    description: "Grouping dimensions.",
  });
  setProp(reqProps, "measures", {
    type: "array",
    items: allowedMeasures.length ? { type: "string", enum: allowedMeasures } : { type: "string" },
    minItems: 1,
    description: "Declared measures to aggregate.",
  });
  setProp(reqProps, "rollup", {
    anyOf: [
      { type: "boolean" },
      {
        type: "array",
        items: allowedMeasures.length ? { type: "string", enum: allowedMeasures } : { type: "string" },
        minItems: 1,
      },
    ],
    description: "Role-driven safe measure roll-up (boolean or measure column list).",
  });
  setProp(reqProps, "where", {
    type: "array",
    items: buildFilterTreeSchema(filterDims),
    ...(policy?.maxWhereClauses !== undefined ? { maxItems: policy.maxWhereClauses } : {}),
    description: "Pre-aggregation row filter predicates.",
  });
  setProp(reqProps, "having", {
    type: "array",
    items: buildFilterTreeSchema(allowedMeasures),
    description: "Post-aggregation measure filter predicates.",
  });
  setProp(reqProps, "last", { type: "string", description: "Relative lookback duration (e.g. '7d', '24h')." });
  setProp(reqProps, "timeRange", {
    type: "object",
    properties: { from: { type: "string" }, to: { type: "string" } },
    required: ["from", "to"],
    additionalProperties: false,
    description: "Inclusive bounded time range on eventTime / on.",
  });
  setProp(reqProps, "every", { type: "string", description: "Time bucket duration (e.g. '1h', '1d', '1mo')." });
  setProp(
    reqProps,
    "on",
    allowedTimeCols.length
      ? { type: "string", enum: allowedTimeCols, description: "Temporal column for bucketing or timeRange." }
      : { type: "string", description: "Temporal column for bucketing or timeRange." },
  );
  setProp(reqProps, "tz", { type: "string", description: "IANA time zone for calendar bucketing." });
  setProp(reqProps, "recordedAt", {
    anyOf: [
      { type: "string", format: "date-time" },
      { type: "object", additionalProperties: { type: "string", format: "date-time" } },
    ],
    description: "Dual-clock system-recording cutoff forwarded to joined as-of relations.",
  });
  setProp(reqProps, "orderBy", { type: "array", items: orderByItemSchema, description: "Output sort specification." });
  setProp(reqProps, "limit", {
    type: "integer",
    minimum: 0,
    ...(policy?.maxLimit !== undefined ? { maximum: policy.maxLimit } : {}),
    description: "Maximum rows returned.",
  });
  setProp(reqProps, "offset", { type: "integer", minimum: 0 });
  setProp(reqProps, "cursor", { type: "object", additionalProperties: true, description: "Keyset pagination cursor matching orderBy keys." });
  setProp(reqProps, "totals", { type: "boolean", description: "Append ratio-safe grand totals row." });
  setProp(reqProps, "compare", {
    type: "object",
    properties: { shift: { type: "string" }, suffix: { type: "string" } },
    required: ["shift"],
    additionalProperties: false,
    description: "Period-over-period comparison shift.",
  });

  const parameters: JsonSchemaObject = {
    type: "object",
    properties: reqProps,
    required: ["from"],
    additionalProperties,
  };

  // Build output row schema per allowed table from columnMeta + declared dimensions + declared measures.
  const tableRowSchemas: JsonSchemaObject[] = tables.map((tb) => {
    const props: Record<string, JsonSchema> = {};
    const metaByCol = new Map((tb.columnMeta ?? []).map((cm) => [cm.name, cm]));
    for (const colName of tb.columns) {
      if (allowDimSet && !allowDimSet.has(colName) && !(allowMeasureSet?.has(colName))) continue;
      const cm = metaByCol.get(colName);
      let dtype: ChDtype = cm?.typeText ? parseDtype(cm.typeText) : { kind: "opaque", text: "" };
      const unwrapped = unwrapSchemaWrappers(dtype);
      if (cm?.nullable && unwrapped.kind !== "nullable" && unwrapped.kind !== "opaque") {
        dtype = { kind: "nullable", inner: dtype };
      }
      const baseSchema = applyParamDomain(dtype, dtypeToJsonSchema(dtype, "row", bigintAsString, draft), cm?.domain);
      setProp(props, colName, cm?.comment ? { ...baseSchema, description: cm.comment } : baseSchema);
    }
    for (const dim of tb.dimensions) {
      if (allowDimSet && !allowDimSet.has(dim.name)) continue;
      if (!(dim.name in props)) {
        setProp(props, dim.name, dim.description ? { description: dim.description } : {});
      }
    }
    for (const m of tb.measures) {
      if (allowMeasureSet && !allowMeasureSet.has(m.name)) continue;
      const mSchema: JsonSchema = {
        anyOf: [{ type: "number" }, { type: "string" }, { type: "null" }],
        ...(m.description ? { description: m.description } : {}),
      };
      setProp(props, m.name, mSchema);
    }
    return {
      type: "object",
      description: `Output row of ${tb.database}.${tb.table}`,
      properties: props,
      additionalProperties,
    };
  });

  const row: JsonSchemaObject =
    tableRowSchemas.length === 1
      ? tableRowSchemas[0]!
      : tableRowSchemas.length > 1
        ? { anyOf: tableRowSchemas }
        : { type: "object", properties: {}, additionalProperties };

  return { parameters, row };
}

/**
 * Derive deterministic, deeply frozen JSON Schemas for query parameters and result rows (L5, L10).
 * Accepts a `CompiledQuery`, `SealedEntry`, `EndpointSpec`, `Frame`, `Table`, or `SemanticModel` (decision 0176).
 */
export function toJsonSchema(input: JsonSchemaInput, options: JsonSchemaOptions = {}): QueryJsonSchema {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("E-TYPE", "toJsonSchema() expects a CompiledQuery, SealedEntry, EndpointSpec, Frame, Table, or SemanticModel.");
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail("E-TYPE", "toJsonSchema() options must be a plain object.");
  }
  const draft = options.draft ?? "2020-12";
  if (draft !== "2020-12" && draft !== "draft-07") {
    fail("E-TYPE", `toJsonSchema() unsupported draft ${JSON.stringify(draft)}; expected "2020-12" or "draft-07".`);
  }
  const bigintAsString = options.bigintAsString ?? "unsafe";
  if (bigintAsString !== "unsafe" && bigintAsString !== "always") {
    fail("E-TYPE", `toJsonSchema() unsupported bigintAsString ${JSON.stringify(bigintAsString)}; expected "unsafe" or "always".`);
  }
  const additionalProperties = options.additionalProperties ?? false;
  if (typeof additionalProperties !== "boolean") {
    fail("E-TYPE", "toJsonSchema() additionalProperties must be a boolean.");
  }

  const $schema = draft === "2020-12" ? SCHEMA_2020_12 : SCHEMA_DRAFT_07;
  const rec = input as unknown as Record<string, unknown>;

  // SemanticModel -> AnalyticalRequest parameter schema (constrained by optional RequestPolicy) + output row schema.
  if (typeof rec["describe"] === "function" && typeof rec["validateRequest"] === "function" && typeof rec["request"] === "function") {
    const desc = (input as SemanticModel<any, any>).describe();
    const { parameters, row } = buildSemanticModelJsonSchema(desc, {
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.table !== undefined ? { table: options.table } : {}),
      bigintAsString,
      draft,
      additionalProperties,
    });
    return deepFreezeSchema({ $schema, parameters, row });
  }

  let params: readonly ParamInfo[] | readonly { readonly name: string; readonly type: string; readonly required: boolean; readonly many?: true }[];
  let columns: readonly ResultColumn[] | readonly { readonly name: string; readonly type: string }[] | undefined;

  if (typeof rec["sql"] === "function" && typeof rec["toIR"] === "function") {
    // Frame -> compile offline (L10) and enrich row columns with FrameInfo domains when available.
    const compiled = (input as AnyFrame).sql();
    params = compiled.unbound;
    const infoFields = typeof rec["info"] === "function" ? (input as AnyFrame).info().fields : undefined;
    if (compiled.schema) {
      const domainByCol = new Map((infoFields ?? []).map((f) => [f.name, f.domain]));
      columns = compiled.schema.map((col) => {
        const domain = domainByCol.get(col.name);
        return domain ? { ...col, domain } : col;
      }) as readonly ResultColumn[];
    } else if (infoFields) {
      columns = infoFields as unknown as readonly ResultColumn[];
    }
  } else if (Array.isArray(rec["columns"]) && typeof rec["numRows"] === "number" && typeof rec["col"] === "function") {
    // Table -> empty parameters object + column row schema.
    params = [];
    columns = rec["columns"] as readonly ResultColumn[];
  } else if ("unbound" in rec && rec["unbound"] !== undefined) {
    if (!Array.isArray(rec["unbound"])) {
      fail("E-TYPE", "toJsonSchema() expects CompiledQuery.unbound to be an array.");
    }
    if ("schema" in rec && rec["schema"] !== undefined && !Array.isArray(rec["schema"])) {
      fail("E-TYPE", "toJsonSchema() expects CompiledQuery.schema to be an array when provided.");
    }
    params = rec["unbound"] as readonly ParamInfo[];
    columns = rec["schema"] as readonly ResultColumn[] | undefined;
  } else if ("parameters" in rec && rec["parameters"] !== undefined) {
    if (!Array.isArray(rec["parameters"])) {
      fail("E-TYPE", "toJsonSchema() expects SealedEntry/EndpointSpec parameters to be an array.");
    }
    if ("columns" in rec && rec["columns"] !== undefined && !Array.isArray(rec["columns"])) {
      fail("E-TYPE", "toJsonSchema() expects SealedEntry.columns to be an array when provided.");
    }
    params = rec["parameters"] as readonly { readonly name: string; readonly type: string; readonly required: boolean; readonly many?: true }[];
    columns = rec["columns"] as readonly { readonly name: string; readonly type: string }[] | undefined;
  } else {
    fail("E-TYPE", "toJsonSchema() expects a CompiledQuery, SealedEntry, EndpointSpec, Frame, Table, or SemanticModel.");
  }

  const out: QueryJsonSchema = {
    $schema,
    parameters: buildParametersSchema(params, bigintAsString, draft, additionalProperties),
    row: buildRowSchema(columns, bigintAsString, draft, additionalProperties),
  };
  return deepFreezeSchema(out);
}

