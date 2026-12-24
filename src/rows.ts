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
import { daysFromCivil, isDateValue, isDecimalValue, isInstantValue, parseDtype } from "./dtype.ts";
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
import type { TypeSpecImpl } from "./types.ts";

export type ColumnBuilder = (info: ResultColumn, values: readonly unknown[]) => ColumnInit;

const MAX_SAFE = 9_007_199_254_740_991n;
const MIN_SAFE = -9_007_199_254_740_991n;
const INT32_MIN = -2_147_483_648n;
const INT32_MAX = 2_147_483_647n;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const INT128_MIN = -(1n << 127n);
const INT128_MAX = (1n << 127n) - 1n;

const INT_RE = /^-?(?:0|[1-9]\d*)$/;
const FLOAT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)$/;
const DATE_RE = /^(-?\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(-?\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/;
const DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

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

function isValidCivil(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  return d <= dim;
}

export function parseIsoDateDays(text: string): bigint | undefined {
  const m = DATE_RE.exec(text);
  if (!m) return undefined;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!isValidCivil(y, mo, d)) return undefined;
  return daysFromCivil(BigInt(y), BigInt(mo), BigInt(d));
}

export function parseIsoDateTime(text: string): { readonly ticks: bigint; readonly precision: DateTimePrecision } | undefined {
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

function isNullableDtype(dtype: ChDtype): boolean {
  return dtype.kind === "nullable" || ((dtype.kind === "lowCardinality" || dtype.kind === "simpleAggregateFunction") && isNullableDtype(dtype.inner));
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

export function inferColumnType(values: readonly unknown[], parseStrings: boolean): { readonly typeText: string; readonly dtype: ChDtype } {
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

export function buildTableFromRawColumns(
  names: readonly string[],
  rawCols: readonly (readonly unknown[])[],
  numRows: number,
  buildCol: ColumnBuilder,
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
    return buildCol(info, coerced);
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
  if (names.length === 0 && !options.columns) {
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
    ...(options.columns ? { columns: options.columns } : {}),
    parseStrings: false,
    infer: true,
  });
}
