// Write-path validation, ArrowStream batch builders, JSONEachRow encoding, and ExecStatement param binding (ADR 0238).
// Zero `node:*` imports (works in browsers, Edge Workers, and Node 22+).

import type {
  ChDtype,
  ColumnInfo,
  ErrorCode,
  ExecStatement,
  InsertCellError,
  InsertCheckRule,
  QuarantinedRow,
  ResultColumn,
  ResultMeta,
  Table as ResultTable,
} from "../spec/contracts.ts";
import { typeText as validateTypeText } from "./classify.ts";
import { civilDate, daysFromCivil, formatDtype, geoWireDtype, instantWire, isGeoKind, isValidUtf8, parseDtype } from "./dtype.ts";
import { ChdfError, errorDetail, fail, nearest } from "./errors.ts";
import { Fr, isFrame } from "./frame.ts";
import type { PlanNode } from "./plan.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl, decodeUtf8Slice, isValidBit, toJsonFriendly, unwrapDtype, type ColumnInit } from "./result.ts";
import { quote, userName } from "./sql.ts";
import { type RType } from "./types.ts";
import { canonical, type Canonical } from "./value.ts";
import { wireParams } from "./wire.ts";

export interface TargetSchemaCol extends ResultColumn {
  readonly hasDefault?: boolean;
}

export interface ResolvedInsertTarget {
  readonly database?: string;
  readonly table: string;
  readonly label: string;
  readonly sqlName: string;
  readonly schemaCols?: readonly TargetSchemaCol[];
  readonly constraints?: readonly InsertCheckRule[];
}

const isDecimalObj = (v: unknown): v is { readonly unscaled: bigint; readonly scale: number } =>
  v !== null && typeof v === "object" && typeof (v as { unscaled?: unknown }).unscaled === "bigint" && typeof (v as { scale?: unknown }).scale === "number";

const isDateObj = (v: unknown): v is { readonly days: number; toISOString(): string } =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { days?: unknown }).days === "number" &&
  typeof (v as { toISOString?: unknown }).toISOString === "function" &&
  !("ticks" in v);

const isInstantObj = (v: unknown): v is { readonly ticks: bigint; readonly precision: number; readonly tz?: string; toISOString(): string } =>
  v !== null &&
  typeof v === "object" &&
  typeof (v as { ticks?: unknown }).ticks === "bigint" &&
  typeof (v as { precision?: unknown }).precision === "number" &&
  typeof (v as { toISOString?: unknown }).toISOString === "function";

export function isResultTable(v: unknown): v is ResultTable {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    typeof (v as ResultTable).col === "function" &&
    Array.isArray((v as ResultTable).columns) &&
    typeof (v as ResultTable).numRows === "number"
  );
}

const isAsyncIterable = (v: unknown): v is AsyncIterable<unknown> =>
  v !== null && typeof v === "object" && typeof (v as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function";

export { isAsyncIterable };

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Convert a `ChDtype` into the minimal `RType` needed for `canonical()` validation. */
function dtypeToSimpleRt(d: ChDtype, typeTextStr: string): RType {
  const nullable = d.kind === "nullable";
  const inner = nullable ? d.inner : d;
  const unwrapped = unwrapDtype(inner);
  const text = nullable ? formatDtype(inner) : typeTextStr;
  switch (unwrapped.kind) {
    case "int":
      return { kind: "int", text, nullable, bits: unwrapped.bits, signed: unwrapped.signed };
    case "float":
      return { kind: "float", text, nullable, bits: unwrapped.bits };
    case "decimal":
      return { kind: "decimal", text, nullable, precision: unwrapped.precision, scale: unwrapped.scale };
    case "bool":
      return { kind: "bool", text, nullable };
    case "string":
      return { kind: "string", text, nullable, ...(unwrapped.fixed !== undefined ? { fixed: unwrapped.fixed } : {}) };
    case "date":
      return { kind: "date", text, nullable };
    case "datetime":
      return { kind: "time", text, nullable, precision: 0 };
    case "datetime64":
      return { kind: "time", text, nullable, precision: unwrapped.precision };
    case "enum":
      return { kind: "enum", text, nullable, bits: unwrapped.bits, labels: Object.freeze(unwrapped.members.map(([l]) => l)) };
    case "uuid":
      return { kind: "uuid", text, nullable };
    case "ipv4":
      return { kind: "ip", text, nullable, bits: 32 };
    case "ipv6":
      return { kind: "ip", text, nullable, bits: 128 };
    case "json":
      return { kind: "json", text, nullable };
    case "geo":
      return { kind: "geo", geo: unwrapped.geo, text: unwrapped.geo, nullable: false };
    default:
      return { kind: "any", text, nullable };
  }
}

export function columnInfosToSchema(cols: readonly ColumnInfo[]): readonly TargetSchemaCol[] {
  return cols.map((c) => {
    const hasDef = Boolean(c.defaultKind && c.defaultKind.length > 0);
    return Object.freeze({
      name: c.name,
      typeText: c.typeText,
      dtype: c.dtype,
      ...(hasDef ? { hasDefault: true } : {}),
    });
  });
}

function frameColsToSchema(frame: Fr): readonly TargetSchemaCol[] {
  return frame.cols.map((c) => {
    const text = c.rt.text ? (c.rt.nullable ? `Nullable(${c.rt.text})` : c.rt.text) : "String";
    return Object.freeze({ name: c.name, typeText: text, dtype: parseDtype(text) });
  });
}

function extractConstraints(obj: unknown): readonly InsertCheckRule[] | undefined {
  if (obj === null || typeof obj !== "object") return undefined;
  const raw = obj as { readonly tableDef?: { readonly constraints?: unknown }; readonly constraints?: unknown };
  const list = Array.isArray(raw.tableDef?.constraints) ? raw.tableDef!.constraints : Array.isArray(raw.constraints) ? raw.constraints : undefined;
  if (!list || list.length === 0) return undefined;
  const out: InsertCheckRule[] = [];
  for (const item of list) {
    if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const c = item as { name: string; kind?: "check" | "assume"; expression?: string; test?: (row: Readonly<Record<string, unknown>>) => boolean };
      if (c.kind === "assume") continue;
      if (typeof c.expression === "string" || typeof c.test === "function") out.push(c);
    }
  }
  return out.length ? out : undefined;
}

/** Resolve any supported `Connection.insert()` target into validated database/table names and optional schema. */
export function resolveInsertTarget(
  rawTarget: unknown,
  defaultDatabase: string | undefined,
  lookupSnapshotCols: (db: string | undefined, table: string) => readonly TargetSchemaCol[] | undefined,
  lookupSnapshotConstraints?: (db: string | undefined, table: string) => readonly InsertCheckRule[] | undefined,
): ResolvedInsertTarget {
  let db: string | undefined;
  let tbl: string;
  let schemaCols: readonly TargetSchemaCol[] | undefined;
  let constraints: readonly InsertCheckRule[] | undefined = extractConstraints(rawTarget);

  if (isFrame(rawTarget)) {
    let node: PlanNode | undefined = (rawTarget as Fr).node;
    while (node?.kind === "annotate") node = node.source;
    if (!node || node.kind !== "scan" || node.final || node.sample !== undefined) {
      fail("E-TYPE", "insert() frame target must be a base table reference from tableRef() or catalog().");
    }
    db = node.database;
    tbl = node.table;
    schemaCols = (rawTarget as Fr).cols.length > 0 ? frameColsToSchema(rawTarget as Fr) : lookupSnapshotCols(db, tbl);
    constraints ??= lookupSnapshotConstraints?.(db, tbl);
  } else if (typeof rawTarget === "string") {
    const dot = rawTarget.indexOf(".");
    if (dot < 0) {
      if (!rawTarget.length) fail("E-NAME", 'insert() target must be "database.table", [database, table], TableName, or a base table Frame.');
      tbl = userName(rawTarget, "insert() target table");
      db = defaultDatabase;
    } else if (dot === 0 || dot === rawTarget.length - 1 || rawTarget.indexOf(".", dot + 1) >= 0) {
      fail("E-NAME", `insert() target ${JSON.stringify(rawTarget)} must have "database.table" form.`);
    } else {
      db = userName(rawTarget.slice(0, dot), "insert() target database");
      tbl = userName(rawTarget.slice(dot + 1), "insert() target table");
    }
    schemaCols = lookupSnapshotCols(db, tbl);
    constraints ??= lookupSnapshotConstraints?.(db, tbl);
  } else if (Array.isArray(rawTarget)) {
    if (rawTarget.length !== 2) fail("E-TYPE", "insert() tuple target must be [database, table].");
    db = userName(rawTarget[0], "insert() target database");
    tbl = userName(rawTarget[1], "insert() target table");
    schemaCols = lookupSnapshotCols(db, tbl);
    constraints ??= lookupSnapshotConstraints?.(db, tbl);
  } else if (isPlainRecord(rawTarget)) {
    if (rawTarget["table"] === undefined) fail("E-TYPE", "insert() target object requires a 'table' property.");
    tbl = userName(rawTarget["table"], "insert() target table");
    db = rawTarget["database"] === undefined ? defaultDatabase : userName(rawTarget["database"], "insert() target database");
    if (Array.isArray(rawTarget["columns"])) {
      schemaCols = columnInfosToSchema(rawTarget["columns"] as readonly ColumnInfo[]);
    } else {
      schemaCols = lookupSnapshotCols(db, tbl);
    }
    constraints ??= lookupSnapshotConstraints?.(db, tbl);
  } else {
    return fail("E-TYPE", 'insert() target must be "database.table", [database, table], TableName/TableInfo, or a base table Frame.');
  }

  const label = db !== undefined ? `${db}.${tbl}` : tbl;
  const sqlName = db !== undefined ? `${quote(db)}.${quote(tbl)}` : quote(tbl);
  return {
    ...(db !== undefined ? { database: db } : {}),
    table: tbl,
    label,
    sqlName,
    ...(schemaCols ? { schemaCols } : {}),
    ...(constraints ? { constraints } : {}),
  };
}

/** Validate `Enum8`/`Enum16` value strictly against the target column's member domain (E-VALUE, S25). */
function validateEnumValue(
  value: unknown,
  d: Extract<ChDtype, { readonly kind: "enum" }>,
  colName: string,
  rowIdx: number,
): string {
  if (typeof value === "string") {
    for (let i = 0; i < d.members.length; i++) {
      if (d.members[i]![0] === value) return value;
    }
    const allowed = d.members.map(([l]) => JSON.stringify(l)).join(", ");
    fail("E-VALUE", `Row ${rowIdx} column ${JSON.stringify(colName)} value ${JSON.stringify(value)} is outside ${formatDtype(d)} (allowed: ${allowed}).`, {
      suggestion: `Use one of: ${allowed}.`,
    });
  }
  if (typeof value === "number" || typeof value === "bigint") {
    const code = Number(value);
    if (Number.isInteger(code)) {
      for (let i = 0; i < d.members.length; i++) {
        if (d.members[i]![1] === code) return d.members[i]![0];
      }
    }
    const allowed = d.members.map(([l, c]) => `${JSON.stringify(l)}=${c}`).join(", ");
    fail("E-VALUE", `Row ${rowIdx} column ${JSON.stringify(colName)} code ${String(value)} is outside ${formatDtype(d)} (allowed: ${allowed}).`);
  }
  return fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} expected an Enum label or code for ${formatDtype(d)}.`);
}

function parseIsoDateDays(text: string, colName: string, rowIdx: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} invalid date literal ${JSON.stringify(text)} (expected YYYY-MM-DD).`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const da = Number(m[3]);
  const days = Number(daysFromCivil(BigInt(y), BigInt(mo), BigInt(da)));
  if (civilDate(BigInt(days)).text !== text) {
    fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} invalid calendar date ${JSON.stringify(text)}.`);
  }
  return days;
}

function parseDecimalUnscaled(raw: unknown, precision: number, scale: number, colName: string, rowIdx: number): DecimalValueImpl {
  if (isDecimalObj(raw)) {
    if (raw.scale === scale) return new DecimalValueImpl(raw.unscaled, scale);
    if (raw.scale < scale) return new DecimalValueImpl(raw.unscaled * 10n ** BigInt(scale - raw.scale), scale);
    const factor = 10n ** BigInt(raw.scale - scale);
    if (raw.unscaled % factor !== 0n) {
      fail("E-VALUE", `Row ${rowIdx} column ${JSON.stringify(colName)} decimal ${String(raw)} exceeds target scale ${scale}.`);
    }
    return new DecimalValueImpl(raw.unscaled / factor, scale);
  }
  const rt: RType = { kind: "decimal", text: `Decimal(${precision}, ${scale})`, nullable: false, precision, scale };
  const canon = canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
  const text = String(canon);
  const neg = text.startsWith("-");
  const abs = neg ? text.slice(1) : text;
  const dot = abs.indexOf(".");
  const intPart = dot >= 0 ? abs.slice(0, dot) : abs;
  const fracPart = dot >= 0 ? abs.slice(dot + 1) : "";
  if (fracPart.length > scale) {
    fail("E-VALUE", `Row ${rowIdx} column ${JSON.stringify(colName)} decimal ${JSON.stringify(text)} exceeds target scale ${scale}.`);
  }
  const scaled = BigInt(intPart + fracPart.padEnd(scale, "0"));
  return new DecimalValueImpl(neg ? -scaled : scaled, scale);
}

/** Validate and normalize one cell value into the canonical JS representation expected by `encodeFromValues` and `JSONEachRow`. */
function normalizeInsertCell(
  raw: unknown,
  dtype: ChDtype,
  typeTextStr: string,
  colName: string,
  rowIdx: number,
  mode: "strict" | "lax" = "strict",
): unknown {
  const isNullable = dtype.kind === "nullable";
  if (raw === null || raw === undefined) {
    if (!isNullable) {
      fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) is not Nullable.`);
    }
    return null;
  }
  const base = unwrapDtype(dtype);
  if (base.kind === "enum") {
    return validateEnumValue(raw, base, colName, rowIdx);
  }
  if (base.kind === "array") {
    if (!Array.isArray(raw)) {
      fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected an array.`);
    }
    const itemText = formatDtype(base.item);
    return raw.map((el) => normalizeInsertCell(el, base.item, itemText, colName, rowIdx, mode));
  }
  if (base.kind === "map") {
    const entries =
      raw instanceof Map
        ? [...raw.entries()]
        : isPlainRecord(raw)
          ? Object.entries(raw)
          : null;
    if (!entries) fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected a Map or plain object.`);
    const kText = formatDtype(base.key);
    const vText = formatDtype(base.value);
    const out = new Map<unknown, unknown>();
    for (const [k, v] of entries) {
      out.set(
        normalizeInsertCell(k, base.key, kText, colName, rowIdx, mode),
        normalizeInsertCell(v, base.value, vText, colName, rowIdx, mode),
      );
    }
    return out;
  }
  if (base.kind === "tuple") {
    const elems = base.elements;
    const hasAllNames = elems.every((e) => typeof e.name === "string");
    let rawItems: readonly unknown[];
    if (Array.isArray(raw)) {
      if (raw.length !== elems.length) {
        fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected ${elems.length} tuple elements, got ${raw.length}.`);
      }
      rawItems = raw;
    } else if (hasAllNames && isPlainRecord(raw)) {
      const allowed = new Set(elems.map((e) => e.name!));
      for (const k of Object.keys(raw)) {
        if (!allowed.has(k)) {
          fail("E-NAME", `Row ${rowIdx} column ${JSON.stringify(colName)} tuple has unexpected field ${JSON.stringify(k)}.`);
        }
      }
      rawItems = elems.map((el) => {
        if (Object.hasOwn(raw, el.name!)) return raw[el.name!];
        if (el.dtype.kind === "nullable") return null;
        return fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} tuple is missing required field ${JSON.stringify(el.name!)}.`);
      });
    } else {
      return fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected a tuple array${hasAllNames ? " or plain object" : ""}.`);
    }
    return elems.map((el, i) => normalizeInsertCell(rawItems[i], el.dtype, formatDtype(el.dtype), el.name ? `${colName}.${el.name}` : `${colName}[${i}]`, rowIdx, mode));
  }
  if (base.kind === "json") {
    if (typeof raw === "string") return raw;
    return JSON.stringify(toJsonFriendly(raw, "unsafe"));
  }
  if (base.kind === "decimal") {
    const decInput = mode === "lax" && typeof raw === "number" && Number.isFinite(raw) ? String(raw) : mode === "lax" && typeof raw === "string" ? raw.trim() : raw;
    return parseDecimalUnscaled(decInput, base.precision, base.scale, colName, rowIdx);
  }
  if (base.kind === "date") {
    if (isDateObj(raw)) return new DateValueImpl(raw.days);
    if (mode === "lax" && raw instanceof Date && Number.isFinite(raw.getTime())) {
      return new DateValueImpl(parseIsoDateDays(raw.toISOString().slice(0, 10), colName, rowIdx));
    }
    const dateInput = mode === "lax" && typeof raw === "string" ? raw.trim().replace(/^(\d{4}-\d{2}-\d{2})[T ].*$/, "$1") : raw;
    if (typeof dateInput === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateInput)) return new DateValueImpl(parseIsoDateDays(dateInput, colName, rowIdx));
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(dateInput, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    return new DateValueImpl(Number(canon));
  }
  if (base.kind === "datetime" || base.kind === "datetime64") {
    const prec = base.kind === "datetime64" ? base.precision : 0;
    const tz = base.timezone ?? "UTC";
    if (isInstantObj(raw)) {
      if (raw.precision === prec) return new InstantValueImpl(raw.ticks, prec, tz);
      if (raw.precision < prec) return new InstantValueImpl(raw.ticks * 10n ** BigInt(prec - raw.precision), prec, tz);
      const factor = 10n ** BigInt(raw.precision - prec);
      if (mode === "strict" && raw.ticks % factor !== 0n) {
        fail("E-VALUE", `Row ${rowIdx} column ${JSON.stringify(colName)} InstantValue precision ${raw.precision} loses fractional digits in ${typeTextStr}.`, {
          suggestion: `Truncate to precision ${prec} explicitly, widen the target column to DateTime64(${raw.precision}), or pass validate: "lax".`,
        });
      }
      return new InstantValueImpl(raw.ticks / factor, prec, tz);
    }
    let tsInput = raw;
    if (mode === "lax" && typeof raw === "string") {
      const trimmed = raw.trim();
      tsInput = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?$/.test(trimmed) ? `${trimmed}Z` : trimmed;
    }
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(tsInput, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    return new InstantValueImpl(BigInt(String(canon)), prec, tz);
  }
  if (base.kind === "int") {
    let intInput = raw;
    if (mode === "lax" && typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^-?\d+$/.test(trimmed)) intInput = BigInt(trimmed);
    }
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(intInput, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    const bi = BigInt(String(canon));
    return base.bits >= 64 ? bi : Number(bi);
  }
  if (base.kind === "float") {
    if (typeof raw === "number") return raw;
    if (mode === "lax") {
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
          const n = Number(trimmed);
          if (Number.isFinite(n)) return n;
        }
      } else if (typeof raw === "bigint" && raw >= -9_007_199_254_740_991n && raw <= 9_007_199_254_740_991n) {
        return Number(raw);
      }
    }
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    if (canon === "nan") return NaN;
    if (canon === "inf") return Infinity;
    if (canon === "-inf") return -Infinity;
    return Number(canon);
  }
  if (base.kind === "bool") {
    if (typeof raw === "boolean") return raw;
    if (mode === "lax") {
      if (raw === 1 || raw === 1n) return true;
      if (raw === 0 || raw === 0n) return false;
      if (typeof raw === "string") {
        const s = raw.trim().toLowerCase();
        if (s === "true" || s === "1" || s === "yes" || s === "t" || s === "y") return true;
        if (s === "false" || s === "0" || s === "no" || s === "f" || s === "n") return false;
      }
    }
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    return canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`) === "true";
  }
  if (base.kind === "geo") {
    if (base.geo !== "Geometry") {
      const wire = geoWireDtype(base.geo);
      return normalizeInsertCell(raw, wire, formatDtype(wire), colName, rowIdx, mode);
    }
    if (raw === null || raw === undefined) return null;
    if (!isPlainRecord(raw) || typeof raw["type"] !== "string" || !isGeoKind(raw["type"]) || raw["type"] === "Geometry") {
      fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected { type, coordinates } or null.`);
    }
    const wire = geoWireDtype(raw["type"]);
    return Object.freeze({ type: raw["type"], coordinates: normalizeInsertCell(raw["coordinates"], wire, formatDtype(wire), `${colName}.coordinates`, rowIdx, mode) });
  }
  if (base.kind === "string") {
    if (!(raw instanceof Uint8Array) && typeof raw !== "string") {
      fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected a string.`);
    }
    if (base.fixed !== undefined) {
      const blen = raw instanceof Uint8Array ? raw.byteLength : UTF8_ENC.encode(raw).byteLength;
      if (blen > base.fixed) {
        fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) byte length ${blen} exceeds FixedString(${base.fixed}).`);
      }
    }
    return raw;
  }
  if (base.kind === "uuid" || base.kind === "ipv4" || base.kind === "ipv6") {
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    return String(canonical(mode === "lax" && typeof raw === "string" ? raw.trim() : raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`));
  }
  return raw;
}

/** Validate explicit `options.columns` against target schema (E-DUPCOL, E-NAME). */
export function resolveInsertColumns(
  explicitColumns: readonly string[] | undefined,
  schemaCols: readonly TargetSchemaCol[] | undefined,
  inferredNames: readonly string[],
  targetLabel: string,
): { readonly names: readonly string[]; readonly targetCols: readonly TargetSchemaCol[] | undefined } {
  let names: readonly string[];
  if (explicitColumns !== undefined) {
    if (!Array.isArray(explicitColumns) || explicitColumns.length === 0) {
      fail("E-TYPE", "insert({ columns }) must be a non-empty array of column names.");
    }
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const c of explicitColumns) {
      const name = userName(c, "insert() column");
      if (seen.has(name)) fail("E-DUPCOL", `insert({ columns }) contains duplicate column ${JSON.stringify(name)}.`);
      seen.add(name);
      clean.push(name);
    }
    names = clean;
  } else {
    names = inferredNames;
  }
  if (names.length === 0) {
    fail("E-TYPE", `insert() into ${targetLabel} requires at least one column.`);
  }
  if (!schemaCols || schemaCols.length === 0) {
    return { names, targetCols: undefined };
  }
  const byName = new Map(schemaCols.map((c) => [c.name, c]));
  const avail = schemaCols.map((c) => c.name);
  const resolved: TargetSchemaCol[] = [];
  for (const name of names) {
    const col = byName.get(name);
    if (!col) {
      const near = nearest(name, avail);
      fail("E-NAME", `Target table ${targetLabel} has no column ${JSON.stringify(name)}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
    }
    resolved.push(col);
  }
  return { names, targetCols: resolved };
}

const SYNTHETIC_META: ResultMeta = Object.freeze({
  queryId: "chdf-insert",
  planHash: "chdf-insert",
  complete: true,
  order: "arbitrary",
  approximate: Object.freeze([]),
  cache: "none",
  advice: Object.freeze([]),
  ledger: Object.freeze({ laws: Object.freeze([]), entries: Object.freeze([]) }),
});

// ---- Pure-JS CHECK constraint evaluator (zero eval / new Function, L10/L11 safe) --------------

type ChkTok = { readonly k: "id" | "num" | "str" | "op" | "kw"; readonly v: string };

function tokenizeCheck(expr: string): ChkTok[] | undefined {
  const out: ChkTok[] = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'") {
      let s = "";
      i++;
      while (i < n) {
        if (expr[i] === "\\" && i + 1 < n) { s += expr[i + 1]!; i += 2; continue; }
        if (expr[i] === "'") {
          if (expr[i + 1] === "'") { s += "'"; i += 2; continue; }
          i++;
          break;
        }
        s += expr[i++]!;
      }
      out.push({ k: "str", v: s });
      continue;
    }
    if (ch === "`") {
      let s = "";
      i++;
      while (i < n && expr[i] !== "`") s += expr[i++]!;
      if (i >= n) return undefined;
      i++;
      out.push({ k: "id", v: s });
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<>" || two === "<=" || two === ">=") {
      out.push({ k: "op", v: two });
      i += 2;
      continue;
    }
    if ("=<>()+-*,.".includes(ch)) {
      out.push({ k: "op", v: ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < n && /[0-9.]/.test(expr[j]!)) j++;
      out.push({ k: "num", v: expr.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_]/.test(expr[j]!)) j++;
      const w = expr.slice(i, j);
      const up = w.toUpperCase();
      if (/^(AND|OR|NOT|IS|NULL|TRUE|FALSE|IN|BETWEEN)$/.test(up)) out.push({ k: "kw", v: up });
      else out.push({ k: "id", v: w });
      i = j;
      continue;
    }
    return undefined;
  }
  return out;
}

function applyOrd(d: number, op: string): boolean | undefined {
  if (op === "=" || op === "==") return d === 0;
  if (op === "!=" || op === "<>") return d !== 0;
  if (op === "<") return d < 0;
  if (op === "<=") return d <= 0;
  if (op === ">") return d > 0;
  if (op === ">=") return d >= 0;
  return undefined;
}

function cmpBiNum(bi: bigint, n: number): number | undefined {
  if (Number.isNaN(n)) return undefined;
  if (!Number.isFinite(n)) return n > 0 ? -1 : 1;
  const fl = Math.floor(n);
  const f = BigInt(fl);
  if (bi < f) return -1;
  if (bi > f) return 1;
  return n === fl ? 0 : -1;
}

function toCmpNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isNaN(v) ? undefined : v;
  if (typeof v === "bigint") return Number(v);
  if (isDecimalObj(v)) return Number(String(v));
  return undefined;
}

function cmpCheckVals(a: unknown, b: unknown, op: string): boolean | undefined {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === "bigint" && typeof b === "bigint") {
    return applyOrd(a < b ? -1 : a > b ? 1 : 0, op);
  }
  if (typeof a === "bigint" && typeof b === "number") {
    const d = cmpBiNum(a, b);
    return d === undefined ? undefined : applyOrd(d, op);
  }
  if (typeof a === "number" && typeof b === "bigint") {
    const d = cmpBiNum(b, a);
    return d === undefined ? undefined : applyOrd(-d, op);
  }
  if (typeof a === "bigint" && isDecimalObj(b)) {
    const lhs = a * (10n ** BigInt(b.scale));
    return applyOrd(lhs < b.unscaled ? -1 : lhs > b.unscaled ? 1 : 0, op);
  }
  if (isDecimalObj(a) && typeof b === "bigint") {
    const rhs = b * (10n ** BigInt(a.scale));
    return applyOrd(a.unscaled < rhs ? -1 : a.unscaled > rhs ? 1 : 0, op);
  }
  const na = toCmpNum(a);
  const nb = toCmpNum(b);
  if (na !== undefined && nb !== undefined) {
    return applyOrd(na < nb ? -1 : na > nb ? 1 : 0, op);
  }
  const sa = isDateObj(a) ? civilDate(BigInt(a.days)).text : isInstantObj(a) ? instantWire(a.ticks, a.precision) : String(a);
  const sb = isDateObj(b) ? civilDate(BigInt(b.days)).text : isInstantObj(b) ? instantWire(b.ticks, b.precision) : String(b);
  return applyOrd(sa < sb ? -1 : sa > sb ? 1 : 0, op);
}

/**
 * Evaluate a ClickHouse CHECK expression purely in JS (zero `eval`/`new Function`, L10/L11 safe).
 * Returns `true`/`false`, or `undefined` if the expression uses syntax outside the pure subset.
 */
export function evaluateCheckExpression(expression: string, row: Readonly<Record<string, unknown>>): boolean | undefined {
  const toks = tokenizeCheck(expression);
  if (!toks || toks.length === 0) return undefined;
  let pos = 0;
  let unsupported = false;
  const peek = (): ChkTok | undefined => toks[pos];
  const next = (): ChkTok | undefined => toks[pos++];
  const eatKw = (kw: string): boolean => { if (peek()?.k === "kw" && peek()!.v === kw) { pos++; return true; } return false; };
  const eatOp = (op: string): boolean => { if (peek()?.k === "op" && peek()!.v === op) { pos++; return true; } return false; };
  const evalBinNum = (left: unknown, right: unknown, op: string): unknown => {
    if (typeof left === "bigint" && typeof right === "bigint") {
      return op === "*" ? left * right : op === "+" ? left + right : left - right;
    }
    if (typeof left === "bigint" || typeof right === "bigint") {
      const other = typeof left === "bigint" ? right : left;
      if (typeof other === "number" && Number.isSafeInteger(other)) {
        const biL = typeof left === "bigint" ? left : BigInt(left as number);
        const biR = typeof right === "bigint" ? right : BigInt(right as number);
        return op === "*" ? biL * biR : op === "+" ? biL + biR : biL - biR;
      }
      const bi = (typeof left === "bigint" ? left : right) as bigint;
      if (bi < -9007199254740991n || bi > 9007199254740991n) { unsupported = true; return undefined; }
    }
    const a = toCmpNum(left), b = toCmpNum(right);
    if (a === undefined || b === undefined) { unsupported = true; return undefined; }
    return op === "*" ? a * b : op === "+" ? a + b : a - b;
  };

  const parsePrimary = (): unknown => {
    const tk = peek();
    if (!tk) { unsupported = true; return undefined; }
    if (tk.k === "num") { next(); return tk.v.includes(".") ? Number(tk.v) : BigInt(tk.v); }
    if (tk.k === "str") { next(); return tk.v; }
    if (tk.k === "kw" && tk.v === "TRUE") { next(); return true; }
    if (tk.k === "kw" && tk.v === "FALSE") { next(); return false; }
    if (tk.k === "kw" && tk.v === "NULL") { next(); return null; }
    if (tk.k === "op" && tk.v === "(") {
      next();
      const v = parseOr();
      if (!eatOp(")")) unsupported = true;
      return v;
    }
    if (tk.k === "op" && tk.v === "-") {
      next();
      const v = parsePrimary();
      if (typeof v === "bigint") return -v;
      const n = toCmpNum(v);
      if (n === undefined) { unsupported = true; return undefined; }
      return -n;
    }
    if (tk.k === "id") {
      next();
      if (eatOp("(")) {
        const fn = tk.v.toLowerCase();
        const args: unknown[] = [];
        if (!eatOp(")")) {
          do { args.push(parseOr()); } while (eatOp(","));
          if (!eatOp(")")) { unsupported = true; return undefined; }
        }
        if (args.length !== 1) { unsupported = true; return undefined; }
        const a0 = args[0];
        if (fn === "length") {
          return typeof a0 === "string" ? UTF8_ENC.encode(a0).byteLength
            : a0 instanceof Uint8Array ? a0.byteLength
            : Array.isArray(a0) ? a0.length
            : (a0 === null || a0 === undefined ? 0 : (unsupported = true, undefined));
        }
        const isEmpty = a0 === null || a0 === undefined || a0 === "" || (a0 instanceof Uint8Array && a0.byteLength === 0) || (Array.isArray(a0) && a0.length === 0);
        if (fn === "empty") return isEmpty;
        if (fn === "notempty") return !isEmpty;
        if (fn === "lower") return typeof a0 === "string" ? a0.toLowerCase() : (unsupported = true, undefined);
        if (fn === "upper") return typeof a0 === "string" ? a0.toUpperCase() : (unsupported = true, undefined);
        if (fn === "abs") {
          if (typeof a0 === "bigint") return a0 < 0n ? -a0 : a0;
          const n = toCmpNum(a0);
          return n === undefined ? (unsupported = true, undefined) : Math.abs(n);
        }
        unsupported = true;
        return undefined;
      }
      if (!Object.hasOwn(row, tk.v)) {
        unsupported = true;
        return undefined;
      }
      return row[tk.v];
    }
    unsupported = true;
    return undefined;
  };

  const parseMul = (): unknown => {
    let left = parsePrimary();
    while (peek()?.k === "op" && peek()!.v === "*") {
      next();
      left = evalBinNum(left, parsePrimary(), "*");
    }
    return left;
  };

  const parseAdd = (): unknown => {
    let left = parseMul();
    while (peek()?.k === "op" && (peek()!.v === "+" || peek()!.v === "-")) {
      const op = next()!.v;
      left = evalBinNum(left, parseMul(), op);
    }
    return left;
  };

  const parseCmp = (): unknown => {
    const left = parseAdd();
    if (eatKw("IS")) {
      const neg = eatKw("NOT");
      if (!eatKw("NULL")) { unsupported = true; return undefined; }
      const isNull = left === null || left === undefined;
      return neg ? !isNull : isNull;
    }
    let neg = false;
    const saved = pos;
    if (eatKw("NOT")) {
      if (peek()?.k === "kw" && (peek()!.v === "IN" || peek()!.v === "BETWEEN")) neg = true;
      else pos = saved;
    }
    if (eatKw("IN")) {
      if (!eatOp("(")) { unsupported = true; return undefined; }
      const vals: unknown[] = [];
      if (!eatOp(")")) {
        do { vals.push(parseAdd()); } while (eatOp(","));
        if (!eatOp(")")) { unsupported = true; return undefined; }
      }
      const hit = vals.some((v) => cmpCheckVals(left, v, "=") === true);
      return neg ? !hit : hit;
    }
    if (eatKw("BETWEEN")) {
      const lo = parseAdd();
      if (!eatKw("AND")) { unsupported = true; return undefined; }
      const hi = parseAdd();
      const ok = cmpCheckVals(left, lo, ">=") === true && cmpCheckVals(left, hi, "<=") === true;
      return neg ? !ok : ok;
    }
    const tk = peek();
    if (tk?.k === "op" && /^(?:=|==|!=|<>|<|<=|>|>=)$/.test(tk.v)) {
      next();
      const right = parseAdd();
      const res = cmpCheckVals(left, right, tk.v);
      if (res === undefined) unsupported = true;
      return res;
    }
    return left;
  };

  const parseNot = (): unknown => {
    if (eatKw("NOT")) return !Boolean(parseNot());
    return parseCmp();
  };
  const parseAnd = (): unknown => {
    let left = parseNot();
    if (!eatKw("AND")) return left;
    let acc = Boolean(left);
    do {
      const r = Boolean(parseNot());
      acc = acc && r;
    } while (eatKw("AND"));
    return acc;
  };
  const parseOr = (): unknown => {
    let left = parseAnd();
    if (!eatKw("OR")) return left;
    let acc = Boolean(left);
    do {
      const r = Boolean(parseAnd());
      acc = acc || r;
    } while (eatKw("OR"));
    return acc;
  };

  const result = parseOr();
  if (unsupported || pos !== toks.length) return undefined;
  return Boolean(result);
}

function classifyRule(code: ErrorCode, msg: string): InsertCellError["rule"] {
  if (code === "E-DUPCOL") return "dupcol";
  if (code === "E-NAME") return "name";
  if (/precision/i.test(msg)) return "precision";
  if (/Enum|outside.*Enum/i.test(msg)) return "enum";
  if (/not Nullable/i.test(msg)) return "null";
  if (/default/i.test(msg)) return "default";
  if (/range|fit|exceeds|scale/i.test(msg)) return "range";
  if (code === "E-VALUE") return "value";
  return "type";
}

function validateAliasesMap(aliases: Readonly<Record<string, string>> | undefined): ReadonlyMap<string, string> | undefined {
  if (aliases === undefined) return undefined;
  if (!isPlainRecord(aliases)) fail("E-TYPE", "insert({ aliases }) must be a plain object mapping input key -> column name.");
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(aliases)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") fail("E-NAME", `insert({ aliases }) contains forbidden key ${JSON.stringify(k)}.`);
    if (typeof v !== "string" || !v.length) fail("E-TYPE", `insert({ aliases }) target for ${JSON.stringify(k)} must be a non-empty column name string.`);
    out.set(k, userName(v, "insert({ aliases }) target column"));
  }
  return out;
}

export interface ValidateRowsOptions {
  readonly explicitColumns?: readonly string[];
  readonly validate?: "strict" | "lax";
  readonly aliases?: Readonly<Record<string, string>>;
  readonly onInvalidRow?: "throw" | "skip" | "quarantine";
  readonly checks?: readonly InsertCheckRule[];
  readonly enforceChecks?: boolean;
  readonly rowOffset?: number;
}

export interface ValidatedRowsPack {
  readonly table: TableImpl;
  readonly columns: readonly string[];
  readonly normalizedCols: readonly unknown[][];
  readonly validCount: number;
  readonly skippedCount: number;
  readonly quarantined: readonly QuarantinedRow[];
  readonly errors: readonly InsertCellError[];
}

/** Validate a batch of JS row objects with multi-cell error collection, aliases, CHECK rules, and skip/quarantine support (ADR 0250). */
export function validateAndPackRowsWithOptions(
  rows: readonly unknown[],
  target: ResolvedInsertTarget,
  opts: ValidateRowsOptions = {},
): ValidatedRowsPack {
  const mode = opts.validate ?? "strict";
  const policy = opts.onInvalidRow ?? "throw";
  const rowOffset = opts.rowOffset ?? 0;
  const aliasMap = validateAliasesMap(opts.aliases);
  const activeChecks: InsertCheckRule[] = [
    ...(opts.enforceChecks === false ? [] : (target.constraints ?? []).filter((c) => c.kind !== "assume")),
    ...(opts.checks ?? []).filter((c) => c.kind !== "assume"),
  ];

  const allErrors: InsertCellError[] = [];
  const rowErrors = new Map<number, InsertCellError[]>();
  const addErr = (r: number, err: InsertCellError): void => {
    allErrors.push(err);
    let list = rowErrors.get(r);
    if (!list) { list = []; rowErrors.set(r, list); }
    list.push(err);
  };

  const mappedObjects: (Record<string, unknown> | null)[] = new Array(rows.length);
  const presentKeys: string[] = [];
  const seenKeys = new Set<string>();
  const targetSchemaNames = target.schemaCols ? new Set(target.schemaCols.map((c) => c.name)) : undefined;

  for (let r = 0; r < rows.length; r++) {
    const absRow = rowOffset + r;
    const item = rows[r];
    if (!isPlainRecord(item)) {
      mappedObjects[r] = null;
      addErr(r, { rowIndex: absRow, column: "", rule: "type", code: "E-TYPE", message: `insert() row ${absRow} must be a plain object.`, value: item });
      continue;
    }
    const obj: Record<string, unknown> = Object.create(null);
    for (const rawKey of Object.keys(item)) {
      const mappedKey = aliasMap?.get(rawKey) ?? rawKey;
      if (Object.hasOwn(obj, mappedKey)) {
        addErr(r, {
          rowIndex: absRow,
          column: mappedKey,
          rule: "dupcol",
          code: "E-DUPCOL",
          message: `Row ${absRow} supplies duplicate target column ${JSON.stringify(mappedKey)} (via alias ${JSON.stringify(rawKey)}).`,
          value: item[rawKey],
        });
        continue;
      }
      obj[mappedKey] = item[rawKey];
      const validCol = !targetSchemaNames || targetSchemaNames.has(mappedKey);
      if (!seenKeys.has(mappedKey) && (opts.explicitColumns !== undefined || validCol || policy === "throw")) {
        seenKeys.add(mappedKey);
        presentKeys.push(mappedKey);
      }
    }
    mappedObjects[r] = obj;
  }

  let names: readonly string[];
  let targetCols: readonly TargetSchemaCol[] | undefined;
  if (policy === "throw" && presentKeys.length === 0 && opts.explicitColumns === undefined && allErrors.length > 0) {
    throwValidationErrors(allErrors);
  }
  const inferred = presentKeys.length > 0 || opts.explicitColumns !== undefined
    ? resolveInsertColumns(opts.explicitColumns, target.schemaCols, presentKeys, target.label)
    : { names: (target.schemaCols ?? []).map((c) => c.name), targetCols: target.schemaCols };
  names = inferred.names;
  targetCols = inferred.targetCols;
  const allowed = new Set(names);
  const validTargetNames = target.schemaCols ? target.schemaCols.map((c) => c.name) : [];

  // Check unexpected keys per row (collect ALL failing cells, don't abort on first!).
  for (let r = 0; r < mappedObjects.length; r++) {
    const obj = mappedObjects[r];
    if (!obj) continue;
    const absRow = rowOffset + r;
    for (const k of Object.keys(obj)) {
      if (!allowed.has(k)) {
        if (target.schemaCols && target.schemaCols.length > 0) {
          const near = nearest(k, opts.explicitColumns ? [...names] : validTargetNames);
          addErr(r, {
            rowIndex: absRow,
            column: k,
            rule: "name",
            code: "E-NAME",
            message: `Row ${absRow} has unexpected column ${JSON.stringify(k)} for target ${target.label}.${near ? ` Did you mean ${JSON.stringify(near)}?` : ""}`,
            value: obj[k],
          });
        } else if (opts.explicitColumns !== undefined) {
          addErr(r, {
            rowIndex: absRow,
            column: k,
            rule: "name",
            code: "E-NAME",
            message: `Row ${absRow} has column ${JSON.stringify(k)} not listed in insert({ columns }).`,
            value: obj[k],
          });
        }
      }
    }
  }

  // Validate every cell of every row and evaluate CHECK rules.
  const validRowNorms: unknown[][] = [];
  const quarantined: QuarantinedRow[] = [];
  let skippedCount = 0;

  for (let r = 0; r < mappedObjects.length; r++) {
    const obj = mappedObjects[r];
    const absRow = rowOffset + r;
    const rowNorm: unknown[] = new Array(names.length);
    const checkScope: Record<string, unknown> = Object.create(null);

    if (obj) {
      for (let ci = 0; ci < names.length; ci++) {
        const name = names[ci]!;
        const tCol = targetCols?.[ci];
        const hasKey = Object.hasOwn(obj, name);
        const raw = hasKey ? obj[name] : undefined;
        if (tCol) {
          if (!hasKey && !opts.explicitColumns && tCol.hasDefault && tCol.dtype.kind !== "nullable") {
            addErr(r, {
              rowIndex: absRow,
              column: name,
              rule: "default",
              code: "E-TYPE",
              message: `Row ${absRow} omits column ${JSON.stringify(name)} present in other rows of this batch.`,
            });
            continue;
          }
          try {
            const norm = normalizeInsertCell(raw, tCol.dtype, tCol.typeText, name, absRow, mode);
            rowNorm[ci] = norm;
            checkScope[name] = norm;
          } catch (err) {
            if (err instanceof ChdfError) {
              const detail = errorDetail(err);
              addErr(r, {
                rowIndex: absRow,
                column: name,
                rule: classifyRule(err.code, detail),
                code: err.code,
                message: detail,
                value: raw,
              });
            } else {
              throw err;
            }
          }
        } else {
          const val = raw === undefined ? null : raw;
          rowNorm[ci] = val;
          checkScope[name] = val;
        }
      }

      // Evaluate CHECK constraints against normalized cells (even when another cell failed, report ALL issues).
      for (const chk of activeChecks) {
        let passed: boolean | undefined;
        if (typeof chk.test === "function") {
          try {
            passed = Boolean(chk.test(checkScope));
          } catch (err) {
            addErr(r, {
              rowIndex: absRow,
              column: chk.name,
              rule: "check",
              code: err instanceof ChdfError ? err.code : "E-VALUE",
              message: `Row ${absRow} CHECK constraint ${JSON.stringify(chk.name)} threw: ${err instanceof ChdfError ? errorDetail(err) : err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }
        } else if (typeof chk.expression === "string") {
          passed = evaluateCheckExpression(chk.expression, checkScope);
        }
        if (passed === false) {
          addErr(r, {
            rowIndex: absRow,
            column: chk.name,
            rule: "check",
            code: "E-VALUE",
            message: `Row ${absRow} violated CHECK constraint ${JSON.stringify(chk.name)}${chk.expression ? ` (${chk.expression})` : ""}.`,
          });
        }
      }
    }

    const errsForRow = rowErrors.get(r);
    if (errsForRow && errsForRow.length > 0) {
      if (policy === "skip") {
        skippedCount++;
      } else if (policy === "quarantine") {
        const rawRec = isPlainRecord(rows[r]) ? (rows[r] as Record<string, unknown>) : { _raw: rows[r] };
        quarantined.push(Object.freeze({
          rowIndex: absRow,
          row: Object.freeze({ ...rawRec }),
          errors: Object.freeze([...errsForRow]),
        }));
      }
    } else {
      validRowNorms.push(rowNorm);
    }
  }

  if (allErrors.length > 0 && policy === "throw") {
    throwValidationErrors(allErrors);
  }

  const validCount = validRowNorms.length;
  const colArrays: unknown[][] = names.map(() => new Array<unknown>(validCount));
  const colInits: ColumnInit[] = [];
  for (let ci = 0; ci < names.length; ci++) {
    const name = names[ci]!;
    const tCol = targetCols?.[ci];
    const arr = colArrays[ci]!;
    let nullCount = 0;
    for (let r = 0; r < validCount; r++) {
      const val = validRowNorms[r]![ci];
      arr[r] = val;
      if (val === null || val === undefined) nullCount++;
    }
    const colInfo: ResultColumn = tCol
      ? Object.freeze({ name: tCol.name, typeText: tCol.typeText, dtype: tCol.dtype })
      : Object.freeze({ name, typeText: "String", dtype: parseDtype("String") });
    let validity: Uint8Array | undefined;
    if (nullCount > 0) {
      validity = new Uint8Array((validCount + 7) >> 3);
      for (let r = 0; r < validCount; r++) {
        if (arr[r] !== null && arr[r] !== undefined) validity[r >> 3]! |= 1 << (r & 7);
      }
    }
    colInits.push(packInsertCol(colInfo, arr, validCount, nullCount, validity));
  }

  return {
    table: new TableImpl(validCount, colInits, SYNTHETIC_META),
    columns: names,
    normalizedCols: colArrays,
    validCount,
    skippedCount,
    quarantined,
    errors: allErrors,
  };
}

function packInsertCol(
  info: ResultColumn,
  arr: readonly unknown[],
  length: number,
  nullCount: number,
  validity: Uint8Array | undefined,
): ColumnInit {
  const base = unwrapDtype(info.dtype);
  if (base.kind === "string") {
    const offsets = new Int32Array(length + 1);
    if (base.fixed !== undefined) {
      const stride = base.fixed;
      const bytes = new Uint8Array(length * stride);
      for (let r = 0; r < length; r++) {
        offsets[r] = r * stride;
        const v = arr[r];
        if (v === null || v === undefined) continue;
        const b = v instanceof Uint8Array ? v : UTF8_ENC.encode(String(v));
        bytes.set(b.length > stride ? b.subarray(0, stride) : b, r * stride);
      }
      offsets[length] = length * stride;
      return {
        info,
        length,
        nullCount,
        storage: { kind: "utf8", offsets, bytes },
        ...(validity ? { validity } : {}),
        readValue: (r) => decodeUtf8Slice(bytes, offsets[r]!, offsets[r + 1]!),
        readBytes: (r) => bytes.subarray(offsets[r]!, offsets[r + 1]!),
      };
    }
    const parts: Uint8Array[] = new Array(length);
    let total = 0;
    for (let r = 0; r < length; r++) {
      offsets[r] = total;
      const v = arr[r];
      const b = v === null || v === undefined ? EMPTY_BYTES : v instanceof Uint8Array ? v : UTF8_ENC.encode(String(v));
      parts[r] = b;
      total += b.byteLength;
    }
    offsets[length] = total;
    const bytes = new Uint8Array(total);
    let off = 0;
    for (let r = 0; r < length; r++) {
      const b = parts[r]!;
      if (b.byteLength > 0) {
        bytes.set(b, off);
        off += b.byteLength;
      }
    }
    return {
      info,
      length,
      nullCount,
      storage: { kind: "utf8", offsets, bytes },
      ...(validity ? { validity } : {}),
      readValue: (r) => decodeUtf8Slice(bytes, offsets[r]!, offsets[r + 1]!),
      readBytes: (r) => bytes.subarray(offsets[r]!, offsets[r + 1]!),
    };
  }
  return {
    info,
    length,
    nullCount,
    storage: { kind: "nested" },
    ...(validity ? { validity } : {}),
    readValue: (r) => arr[r],
  };
}

const EMPTY_BYTES = new Uint8Array(0);
const UTF8_DEC = new TextDecoder();

function throwValidationErrors(errors: readonly InsertCellError[]): never {
  const first = errors[0]!;
  const summary =
    errors.length === 1
      ? first.message
      : `insert() validation failed with ${errors.length} error(s): ${errors.map((e) => e.message).join(" | ")}`;
  return fail(first.code, summary, { issues: errors });
}

/** Validate a batch of JS row objects against target schema (strict / throw defaults). */
export function validateAndPackRows(
  rows: readonly unknown[],
  target: ResolvedInsertTarget,
  explicitColumns: readonly string[] | undefined,
): { readonly table: TableImpl; readonly columns: readonly string[]; readonly normalizedCols: readonly unknown[][] } {
  const res = validateAndPackRowsWithOptions(rows, target, { explicitColumns, validate: "strict", onInvalidRow: "throw" });
  return { table: res.table, columns: res.columns, normalizedCols: res.normalizedCols };
}

/** Encode quarantined rows into canonical L8-safe `JSONEachRow` bytes for a dead-letter table sink. */
export function buildDeadLetterJsonEachRow(sourceTable: string, rows: readonly QuarantinedRow[]): Uint8Array {
  if (rows.length === 0) return new Uint8Array(0);
  const lines = rows.map((q) =>
    JSON.stringify({
      source_table: sourceTable,
      row_index: String(q.rowIndex),
      raw_row: JSON.stringify(toJsonFriendly(q.row, "unsafe")),
      errors: JSON.stringify(toJsonFriendly(q.errors, "unsafe")),
    }),
  );
  return UTF8_ENC.encode(`${lines.join("\n")}\n`);
}

/** Validate a `Table` batch against target schema (E-NAME, E-DUPCOL, nullability E-TYPE, Enum E-VALUE). */
export function validateTableBatch(
  table: ResultTable,
  target: ResolvedInsertTarget,
  explicitColumns: readonly string[] | undefined,
): { readonly table: ResultTable; readonly columns: readonly string[]; readonly normalizedCols: readonly unknown[][] } {
  const sourceNames = table.columns.map((c) => c.name);
  const srcByName = new Map(table.columns.map((c) => [c.name, c]));
  const { names, targetCols } = resolveInsertColumns(explicitColumns, target.schemaCols, sourceNames, target.label);
  const allByName = names.every((n) => srcByName.has(n));
  if (!allByName) {
    if (names.length !== sourceNames.length) {
      fail("E-TYPE", `insert({ columns }) specifies ${names.length} columns, expected ${sourceNames.length} matching the Table.`);
    }
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      if (srcByName.has(n) && sourceNames[i] !== n) {
        fail("E-NAME", `insert({ columns }) mixes Table column ${JSON.stringify(n)} at a different position with renamed columns; specify columns matching Table names or all positional target names.`);
      }
    }
  }
  const numRows = table.numRows;
  const colInits: ColumnInit[] = [];
  const colArrays: unknown[][] = [];

  for (let ci = 0; ci < names.length; ci++) {
    const targetName = names[ci]!;
    const srcColInfo = allByName ? srcByName.get(targetName)! : table.columns[ci]!;
    const colHandle = table.col(srcColInfo.name as never);
    const tCol = targetCols?.[ci];
    const srcBase = unwrapDtype(srcColInfo.dtype);
    const readSrcCell = (r: number): unknown => {
      if (colHandle.validity && !isValidBit(colHandle.validity, r)) return null;
      if (srcBase.kind === "string") {
        const b = colHandle.getBytes(r);
        if (b && b.byteLength > 0 && !isValidUtf8(b)) return b;
      }
      return colHandle.get(r);
    };
    if (!tCol) {
      const vals = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) vals[r] = readSrcCell(r);
      colArrays.push(vals);
      colInits.push({
        info: Object.freeze({ name: targetName, typeText: srcColInfo.typeText, dtype: srcColInfo.dtype }),
        length: numRows,
        nullCount: colHandle.nullCount,
        storage: colHandle.storage,
        ...(colHandle.validity ? { validity: colHandle.validity } : {}),
        readValue: (r) => colHandle.get(r),
        ...(srcBase.kind === "string" ? { readBytes: (r: number) => colHandle.getBytes(r) ?? EMPTY_BYTES } : {}),
      });
      continue;
    }

    const isNullable = tCol.dtype.kind === "nullable";
    if (!isNullable && colHandle.nullCount > 0) {
      fail("E-TYPE", `Table column ${JSON.stringify(srcColInfo.name)} contains ${colHandle.nullCount} NULL(s), but target column ${JSON.stringify(targetName)} (${tCol.typeText}) is not Nullable.`);
    }
    const base = unwrapDtype(tCol.dtype);
    const needsCellRewrite = base.kind === "enum" || formatDtype(srcBase) !== formatDtype(base);
    if (!needsCellRewrite) {
      const vals = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) vals[r] = readSrcCell(r);
      colArrays.push(vals);
      colInits.push({
        info: Object.freeze({ name: targetName, typeText: tCol.typeText, dtype: tCol.dtype }),
        length: numRows,
        nullCount: colHandle.nullCount,
        storage: colHandle.storage,
        ...(colHandle.validity ? { validity: colHandle.validity } : {}),
        readValue: (r) => colHandle.get(r),
        ...(srcBase.kind === "string" ? { readBytes: (r: number) => colHandle.getBytes(r) ?? EMPTY_BYTES } : {}),
      });
    } else {
      const arr = new Array<unknown>(numRows);
      let nullCount = 0;
      for (let r = 0; r < numRows; r++) {
        const raw = readSrcCell(r);
        const norm = normalizeInsertCell(raw, tCol.dtype, tCol.typeText, targetName, r);
        arr[r] = norm;
        if (norm === null || norm === undefined) nullCount++;
      }
      colArrays.push(arr);
      let validity: Uint8Array | undefined;
      if (nullCount > 0) {
        validity = new Uint8Array((numRows + 7) >> 3);
        for (let r = 0; r < numRows; r++) {
          if (arr[r] !== null && arr[r] !== undefined) validity[r >> 3]! |= 1 << (r & 7);
        }
      }
      const info = Object.freeze({ name: targetName, typeText: tCol.typeText, dtype: tCol.dtype });
      colInits.push(packInsertCol(info, arr, numRows, nullCount, validity));
    }
  }

  return { table: new TableImpl(numRows, colInits, SYNTHETIC_META), columns: names, normalizedCols: colArrays };
}

function toJsonCell(v: unknown, dt?: ChDtype): unknown {
  if (v === null || v === undefined) return null;
  const base = dt ? unwrapDtype(dt) : undefined;
  if (base?.kind === "geo" && base.geo === "Geometry" && typeof v === "object" && !Array.isArray(v) && "type" in v && "coordinates" in v) {
    const g = v as { readonly type: string; readonly coordinates: unknown };
    if (g.type === "MultiPoint") {
      fail("E-TYPE", 'JSONEachRow cannot disambiguate Geometry MultiPoint from LineString; use insert({ format: "arrow" }) for Geometry columns.');
    }
    return toJsonCell(g.coordinates);
  }
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "nan";
    if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
    return v;
  }
  if (typeof v === "boolean" || typeof v === "string") return v;
  if (v instanceof Uint8Array) {
    if (v.byteLength > 0 && !isValidUtf8(v)) {
      fail("E-TYPE", 'JSONEachRow cannot losslessly encode non-UTF-8 binary Uint8Array bytes; use insert({ format: "arrow" }) or encode as hex/base64.');
    }
    return UTF8_DEC.decode(v);
  }
  if (isDecimalObj(v)) return String(v);
  if (isDateObj(v)) return civilDate(BigInt(v.days)).text;
  if (isInstantObj(v)) return instantWire(v.ticks, v.precision);
  if (v instanceof Date) return instantWire(BigInt(v.getTime()), 3);
  if (v instanceof Map) {
    const o: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const kDt = base?.kind === "map" ? base.key : undefined;
    const vDt = base?.kind === "map" ? base.value : undefined;
    for (const [k, val] of v.entries()) o[String(toJsonCell(k, kDt))] = toJsonCell(val, vDt);
    return o;
  }
  if (Array.isArray(v)) {
    if (base?.kind === "array") return v.map((el) => toJsonCell(el, base.item));
    if (base?.kind === "tuple") return v.map((el, idx) => toJsonCell(el, base.elements[idx]?.dtype));
    return v.map((el) => toJsonCell(el));
  }
  return toJsonFriendly(v, "unsafe");
}

const UTF8_ENC = new TextEncoder();

/** Encode validated columnar values as lossless UTF-8 `JSONEachRow` bytes. */
export function encodeJsonEachRow(columns: readonly string[], normalizedCols: readonly unknown[][], numRows: number, colDtypes?: readonly ChDtype[]): Uint8Array {
  if (numRows === 0) return new Uint8Array(0);
  const lines: string[] = new Array(numRows);
  for (let r = 0; r < numRows; r++) {
    const obj: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (let c = 0; c < columns.length; c++) {
      const val = normalizedCols[c]![r];
      const rawDt = colDtypes?.[c];
      const dt = rawDt ? unwrapDtype(rawDt) : undefined;
      if (dt?.kind === "json" && typeof val === "string") {
        try {
          obj[columns[c]!] = JSON.parse(val);
        } catch {
          obj[columns[c]!] = val;
        }
      } else {
        obj[columns[c]!] = toJsonCell(val, rawDt);
      }
    }
    lines[r] = JSON.stringify(obj);
  }
  return UTF8_ENC.encode(`${lines.join("\n")}\n`);
}

/** Extract `{name:Type}` parameter placeholders from SQL outside strings, backticks, and comments (L8). */
export function parseSqlPlaceholders(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const ch = sql[i]!;
    if (ch === "'") {
      i++;
      while (i < n) {
        if (sql[i] === "\\") { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < n) {
        if (sql[i] === "`") {
          if (sql[i + 1] === "`") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "{") {
      const start = i + 1;
      let depth = 1;
      let j = start;
      while (j < n && depth > 0) {
        if (sql[j] === "{") depth++;
        else if (sql[j] === "}") depth--;
        j++;
      }
      if (depth === 0) {
        const inner = sql.slice(start, j - 1);
        const colon = inner.indexOf(":");
        if (colon > 0) {
          const name = inner.slice(0, colon);
          const rawType = inner.slice(colon + 1);
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            const cleanType = validateTypeText(rawType);
            const prev = out.get(name);
            if (prev !== undefined && prev !== cleanType) {
              fail("E-PARAM", `Parameter ${JSON.stringify(name)} declared with conflicting types ${prev} and ${cleanType}.`);
            }
            out.set(name, cleanType);
          }
        }
        i = j;
        continue;
      }
    }
    i++;
  }
  return out;
}

/** Validate and encode `ExecStatement` `{ sql, params }` strictly using L8 canonical binding. */
export function bindExecStatement(stmt: ExecStatement): { readonly sql: string; readonly wireParams: Readonly<Record<string, unknown>> } {
  if (typeof stmt.sql !== "string" || !stmt.sql.trim()) {
    fail("E-TYPE", "exec({ sql }) requires a non-empty SQL string.");
  }
  const cleanSql = stmt.sql.trim().replace(/;\s*$/, "");
  const placeholders = parseSqlPlaceholders(cleanSql);
  const rawParams = stmt.params;
  if (rawParams !== undefined && !isPlainRecord(rawParams)) {
    fail("E-TYPE", "exec({ params }) must be a plain record.");
  }
  const bound: { name: string; type: string; value: Canonical }[] = [];
  if (rawParams) {
    for (const key of Object.keys(rawParams)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        fail("E-PARAM", `Invalid exec() parameter name ${JSON.stringify(key)}.`);
      }
      if (!placeholders.has(key)) {
        fail("E-PARAM", `exec() parameter ${JSON.stringify(key)} is not declared in the SQL statement.`);
      }
    }
  }
  for (const [name, typeStr] of placeholders) {
    if (!rawParams || !Object.hasOwn(rawParams, name) || rawParams[name] === undefined) {
      fail("E-UNBOUND", `Required parameter ${JSON.stringify(name)} (${typeStr}) is not bound in exec().`);
    }
    const val = rawParams[name];
    const rt = dtypeToSimpleRt(parseDtype(typeStr), typeStr);
    let canon: Canonical;
    if (rt.kind === "array" || typeStr.startsWith("Array(") || rt.kind === "any") {
      // Composite parameter (Array/Map/Tuple): validate recursively via canonical helper.
      const parsed = parseDtype(typeStr);
      canon = canonicalizeComposite(val, parsed, `exec parameter ${JSON.stringify(name)}`);
    } else {
      let coerced = val;
      if (rt.kind === "decimal" && isDecimalObj(val)) coerced = String(val);
      else if (rt.kind === "date" && isDateObj(val)) coerced = val.toISOString();
      else if (rt.kind === "time" && isInstantObj(val)) coerced = val.toISOString();
      else if (rt.kind === "string" && val instanceof Uint8Array) coerced = new TextDecoder().decode(val);
      canon = canonical(coerced, rt, `exec parameter ${JSON.stringify(name)}`);
    }
    bound.push({ name, type: typeStr, value: canon });
  }
  return { sql: cleanSql, wireParams: wireParams({ params: bound }) };
}

function canonicalizeComposite(val: unknown, d: ChDtype, label: string): Canonical {
  if (val === null || val === undefined) {
    if (d.kind !== "nullable") fail("E-TYPE", `${label} (${formatDtype(d)}) is not Nullable.`);
    return null;
  }
  const base = unwrapDtype(d);
  if (base.kind === "array") {
    if (!Array.isArray(val)) fail("E-TYPE", `${label} (${formatDtype(d)}) expected an array.`);
    return val.map((el) => canonicalizeComposite(el, base.item, label));
  }
  if (base.kind === "tuple") {
    if (!Array.isArray(val) || val.length !== base.elements.length) {
      fail("E-TYPE", `${label} (${formatDtype(d)}) expected a ${base.elements.length}-element array.`);
    }
    return base.elements.map((el, i) => canonicalizeComposite(val[i], el.dtype, label));
  }
  if (base.kind === "map") {
    const entries = val instanceof Map ? [...val.entries()] : isPlainRecord(val) ? Object.entries(val) : null;
    if (!entries) fail("E-TYPE", `${label} (${formatDtype(d)}) expected a Map or plain object.`);
    return entries.map(([k, v]) => [canonicalizeComposite(k, base.key, label), canonicalizeComposite(v, base.value, label)] as const);
  }
  const rt = dtypeToSimpleRt(base, formatDtype(base));
  let coerced = val;
  if (rt.kind === "decimal" && isDecimalObj(val)) coerced = String(val);
  else if (rt.kind === "date" && isDateObj(val)) coerced = val.toISOString();
  else if (rt.kind === "time" && isInstantObj(val)) coerced = val.toISOString();
  else if (rt.kind === "string" && val instanceof Uint8Array) coerced = new TextDecoder().decode(val);
  return canonical(coerced, rt, label);
}

/** Build the L8-quoted `INSERT INTO ... (...) FORMAT ...` SQL header. */
export function buildInsertSql(sqlName: string, columns: readonly string[], format: "ArrowStream" | "JSONEachRow"): string {
  const colList = columns.length > 0 ? ` (${columns.map(quote).join(", ")})` : "";
  return `INSERT INTO ${sqlName}${colList} FORMAT ${format}`;
}
