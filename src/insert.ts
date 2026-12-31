// Write-path validation, ArrowStream batch builders, JSONEachRow encoding, and ExecStatement param binding (ADR 0238).
// Zero `node:*` imports (works in browsers, Edge Workers, and Node 22+).

import type {
  ChDtype,
  ColumnInfo,
  ExecStatement,
  ResultColumn,
  ResultMeta,
  Table as ResultTable,
} from "../spec/contracts.ts";
import { typeText as validateTypeText } from "./classify.ts";
import { civilDate, daysFromCivil, formatDtype, instantWire, parseDtype } from "./dtype.ts";
import { fail, nearest } from "./errors.ts";
import { Fr, isFrame } from "./frame.ts";
import type { PlanNode } from "./plan.ts";
import { DateValueImpl, DecimalValueImpl, InstantValueImpl, TableImpl, isValidBit, toJsonFriendly, unwrapDtype, type ColumnInit } from "./result.ts";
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

/** Resolve any supported `Connection.insert()` target into validated database/table names and optional schema. */
export function resolveInsertTarget(
  rawTarget: unknown,
  defaultDatabase: string | undefined,
  lookupSnapshotCols: (db: string | undefined, table: string) => readonly TargetSchemaCol[] | undefined,
): ResolvedInsertTarget {
  let db: string | undefined;
  let tbl: string;
  let schemaCols: readonly TargetSchemaCol[] | undefined;

  if (isFrame(rawTarget)) {
    let node: PlanNode | undefined = (rawTarget as Fr).node;
    while (node?.kind === "annotate") node = node.source;
    if (!node || node.kind !== "scan" || node.final || node.sample !== undefined) {
      fail("E-TYPE", "insert() frame target must be a base table reference from tableRef() or catalog().");
    }
    db = node.database;
    tbl = node.table;
    schemaCols = (rawTarget as Fr).cols.length > 0 ? frameColsToSchema(rawTarget as Fr) : lookupSnapshotCols(db, tbl);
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
  } else if (Array.isArray(rawTarget)) {
    if (rawTarget.length !== 2) fail("E-TYPE", "insert() tuple target must be [database, table].");
    db = userName(rawTarget[0], "insert() target database");
    tbl = userName(rawTarget[1], "insert() target table");
    schemaCols = lookupSnapshotCols(db, tbl);
  } else if (isPlainRecord(rawTarget)) {
    if (rawTarget["table"] === undefined) fail("E-TYPE", "insert() target object requires a 'table' property.");
    tbl = userName(rawTarget["table"], "insert() target table");
    db = rawTarget["database"] === undefined ? defaultDatabase : userName(rawTarget["database"], "insert() target database");
    if (Array.isArray(rawTarget["columns"])) {
      schemaCols = columnInfosToSchema(rawTarget["columns"] as readonly ColumnInfo[]);
    } else {
      schemaCols = lookupSnapshotCols(db, tbl);
    }
  } else {
    return fail("E-TYPE", 'insert() target must be "database.table", [database, table], TableName/TableInfo, or a base table Frame.');
  }

  const label = db !== undefined ? `${db}.${tbl}` : tbl;
  const sqlName = db !== undefined ? `${quote(db)}.${quote(tbl)}` : quote(tbl);
  return { ...(db !== undefined ? { database: db } : {}), table: tbl, label, sqlName, ...(schemaCols ? { schemaCols } : {}) };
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
function normalizeInsertCell(raw: unknown, dtype: ChDtype, typeTextStr: string, colName: string, rowIdx: number): unknown {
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
    return raw.map((el) => normalizeInsertCell(el, base.item, itemText, colName, rowIdx));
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
        normalizeInsertCell(k, base.key, kText, colName, rowIdx),
        normalizeInsertCell(v, base.value, vText, colName, rowIdx),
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
    return elems.map((el, i) => normalizeInsertCell(rawItems[i], el.dtype, formatDtype(el.dtype), el.name ? `${colName}.${el.name}` : `${colName}[${i}]`, rowIdx));
  }
  if (base.kind === "json") {
    if (typeof raw === "string") return raw;
    return JSON.stringify(toJsonFriendly(raw, "unsafe"));
  }
  if (base.kind === "decimal") {
    return parseDecimalUnscaled(raw, base.precision, base.scale, colName, rowIdx);
  }
  if (base.kind === "date") {
    if (isDateObj(raw)) return new DateValueImpl(raw.days);
    if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return new DateValueImpl(parseIsoDateDays(raw, colName, rowIdx));
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    return new DateValueImpl(Number(canon));
  }
  if (base.kind === "datetime" || base.kind === "datetime64") {
    const prec = base.kind === "datetime64" ? base.precision : 0;
    const tz = base.timezone ?? "UTC";
    if (isInstantObj(raw)) {
      if (raw.precision === prec) return new InstantValueImpl(raw.ticks, prec, tz);
      if (raw.precision < prec) return new InstantValueImpl(raw.ticks * 10n ** BigInt(prec - raw.precision), prec, tz);
      return new InstantValueImpl(raw.ticks / 10n ** BigInt(raw.precision - prec), prec, tz);
    }
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    return new InstantValueImpl(BigInt(String(canon)), prec, tz);
  }
  if (base.kind === "int") {
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    const bi = BigInt(String(canon));
    return base.bits >= 64 ? bi : Number(bi);
  }
  if (base.kind === "float") {
    if (typeof raw === "number") return raw;
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    const canon = canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`);
    if (canon === "nan") return NaN;
    if (canon === "inf") return Infinity;
    if (canon === "-inf") return -Infinity;
    return Number(canon);
  }
  if (base.kind === "bool") {
    if (typeof raw === "boolean") return raw;
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    return canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`) === "true";
  }
  if (base.kind === "string") {
    if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
    if (typeof raw !== "string") fail("E-TYPE", `Row ${rowIdx} column ${JSON.stringify(colName)} (${typeTextStr}) expected a string.`);
    return raw;
  }
  if (base.kind === "uuid" || base.kind === "ipv4" || base.kind === "ipv6") {
    const rt = dtypeToSimpleRt(base, formatDtype(base));
    return String(canonical(raw, rt, `insert row ${rowIdx} column ${JSON.stringify(colName)}`));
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

/** Validate a batch of JS row objects against target schema and pack into a `TableImpl` ready for ArrowStream or JSONEachRow encoding. */
export function validateAndPackRows(
  rows: readonly unknown[],
  target: ResolvedInsertTarget,
  explicitColumns: readonly string[] | undefined,
): { readonly table: TableImpl; readonly columns: readonly string[]; readonly normalizedCols: readonly unknown[][] } {
  const rowObjects: Record<string, unknown>[] = [];
  const presentKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (let r = 0; r < rows.length; r++) {
    const item = rows[r];
    if (!isPlainRecord(item)) {
      fail("E-TYPE", `insert() row ${r} must be a plain object.`);
    }
    rowObjects.push(item);
    for (const k of Object.keys(item)) {
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        presentKeys.push(k);
      }
    }
  }

  const { names, targetCols } = resolveInsertColumns(explicitColumns, target.schemaCols, presentKeys, target.label);
  const allowed = new Set(names);

  // Reject any unexpected keys present on any row loudly (E-NAME).
  if (target.schemaCols && target.schemaCols.length > 0) {
    const validTargetNames = target.schemaCols.map((c) => c.name);
    for (let r = 0; r < rowObjects.length; r++) {
      const obj = rowObjects[r]!;
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) {
          const near = nearest(k, explicitColumns ? [...names] : validTargetNames);
          fail("E-NAME", `Row ${r} has unexpected column ${JSON.stringify(k)} for target ${target.label}.`, near ? { suggestion: `Did you mean ${JSON.stringify(near)}?` } : {});
        }
      }
    }
  } else if (explicitColumns !== undefined) {
    for (let r = 0; r < rowObjects.length; r++) {
      const obj = rowObjects[r]!;
      for (const k of Object.keys(obj)) {
        if (!allowed.has(k)) {
          fail("E-NAME", `Row ${r} has column ${JSON.stringify(k)} not listed in insert({ columns }).`);
        }
      }
    }
  }

  const numRows = rowObjects.length;
  const colArrays: unknown[][] = names.map(() => new Array<unknown>(numRows));
  const colInits: ColumnInit[] = [];

  for (let ci = 0; ci < names.length; ci++) {
    const name = names[ci]!;
    const tCol = targetCols?.[ci];
    const arr = colArrays[ci]!;
    let nullCount = 0;
    for (let r = 0; r < numRows; r++) {
      const obj = rowObjects[r]!;
      const hasKey = Object.hasOwn(obj, name);
      const raw = hasKey ? obj[name] : undefined;
      if (tCol) {
        if (!hasKey && !explicitColumns && tCol.hasDefault && tCol.dtype.kind !== "nullable") {
          fail("E-TYPE", `Row ${r} omits column ${JSON.stringify(name)} present in other rows of this batch.`, {
            suggestion: "Pass explicit { columns } omitting defaulted columns, or provide values on every row.",
          });
        }
        const norm = normalizeInsertCell(raw, tCol.dtype, tCol.typeText, name, r);
        arr[r] = norm;
        if (norm === null || norm === undefined) nullCount++;
      } else {
        arr[r] = raw === undefined ? null : raw;
        if (arr[r] === null) nullCount++;
      }
    }
    const colInfo: ResultColumn = tCol
      ? Object.freeze({ name: tCol.name, typeText: tCol.typeText, dtype: tCol.dtype })
      : Object.freeze({ name, typeText: "String", dtype: parseDtype("String") });
    let validity: Uint8Array | undefined;
    if (nullCount > 0) {
      validity = new Uint8Array((numRows + 7) >> 3);
      for (let r = 0; r < numRows; r++) {
        if (arr[r] !== null && arr[r] !== undefined) validity[r >> 3]! |= 1 << (r & 7);
      }
    }
    colInits.push({
      info: colInfo,
      length: numRows,
      nullCount,
      storage: { kind: "nested" },
      ...(validity ? { validity } : {}),
      readValue: (r) => arr[r],
    });
  }

  return { table: new TableImpl(numRows, colInits, SYNTHETIC_META), columns: names, normalizedCols: colArrays };
}

/** Validate a `Table` batch against target schema (E-NAME, E-DUPCOL, nullability E-TYPE, Enum E-VALUE). */
export function validateTableBatch(
  table: ResultTable,
  target: ResolvedInsertTarget,
  explicitColumns: readonly string[] | undefined,
): { readonly table: ResultTable; readonly columns: readonly string[]; readonly normalizedCols: readonly unknown[][] } {
  const sourceNames = table.columns.map((c) => c.name);
  if (explicitColumns !== undefined && explicitColumns.length !== sourceNames.length) {
    fail("E-TYPE", `insert({ columns }) specifies ${explicitColumns.length} columns, expected ${sourceNames.length} matching the Table.`);
  }
  const { names, targetCols } = resolveInsertColumns(explicitColumns, target.schemaCols, sourceNames, target.label);
  const numRows = table.numRows;
  const colInits: ColumnInit[] = [];
  const colArrays: unknown[][] = [];

  for (let ci = 0; ci < names.length; ci++) {
    const srcColInfo = table.columns[ci]!;
    const colHandle = table.col(srcColInfo.name as never);
    const tCol = targetCols?.[ci];
    const targetName = names[ci]!;
    if (!tCol) {
      const vals = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) vals[r] = colHandle.get(r);
      colArrays.push(vals);
      colInits.push({
        info: Object.freeze({ name: targetName, typeText: srcColInfo.typeText, dtype: srcColInfo.dtype }),
        length: numRows,
        nullCount: colHandle.nullCount,
        storage: colHandle.storage,
        ...(colHandle.validity ? { validity: colHandle.validity } : {}),
        readValue: (r) => colHandle.get(r),
      });
      continue;
    }

    const isNullable = tCol.dtype.kind === "nullable";
    if (!isNullable && colHandle.nullCount > 0) {
      fail("E-TYPE", `Table column ${JSON.stringify(srcColInfo.name)} contains ${colHandle.nullCount} NULL(s), but target column ${JSON.stringify(targetName)} (${tCol.typeText}) is not Nullable.`);
    }
    const base = unwrapDtype(tCol.dtype);
    const srcBase = unwrapDtype(srcColInfo.dtype);
    const needsCellRewrite = base.kind === "enum" || formatDtype(srcBase) !== formatDtype(base);
    if (!needsCellRewrite) {
      const vals = new Array<unknown>(numRows);
      for (let r = 0; r < numRows; r++) vals[r] = colHandle.get(r);
      colArrays.push(vals);
      colInits.push({
        info: Object.freeze({ name: targetName, typeText: tCol.typeText, dtype: tCol.dtype }),
        length: numRows,
        nullCount: colHandle.nullCount,
        storage: colHandle.storage,
        ...(colHandle.validity ? { validity: colHandle.validity } : {}),
        readValue: (r) => colHandle.get(r),
      });
    } else {
      const arr = new Array<unknown>(numRows);
      let nullCount = 0;
      for (let r = 0; r < numRows; r++) {
        const raw = colHandle.validity && !isValidBit(colHandle.validity, r) ? null : colHandle.get(r);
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
      colInits.push({
        info: Object.freeze({ name: targetName, typeText: tCol.typeText, dtype: tCol.dtype }),
        length: numRows,
        nullCount,
        storage: { kind: "nested" },
        ...(validity ? { validity } : {}),
        readValue: (r) => arr[r],
      });
    }
  }

  return { table: new TableImpl(numRows, colInits, SYNTHETIC_META), columns: names, normalizedCols: colArrays };
}

function toJsonCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "nan";
    if (!Number.isFinite(v)) return v > 0 ? "inf" : "-inf";
    return v;
  }
  if (typeof v === "boolean" || typeof v === "string") return v;
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  if (isDecimalObj(v)) return String(v);
  if (isDateObj(v)) return civilDate(BigInt(v.days)).text;
  if (isInstantObj(v)) return instantWire(v.ticks, v.precision);
  if (v instanceof Date) return instantWire(BigInt(v.getTime()), 3);
  if (v instanceof Map) {
    const o: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [k, val] of v.entries()) o[String(toJsonCell(k))] = toJsonCell(val);
    return o;
  }
  if (Array.isArray(v)) return v.map(toJsonCell);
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
      const dt = colDtypes?.[c] ? unwrapDtype(colDtypes[c]!) : undefined;
      if (dt?.kind === "json" && typeof val === "string") {
        try {
          obj[columns[c]!] = JSON.parse(val);
        } catch {
          obj[columns[c]!] = val;
        }
      } else {
        obj[columns[c]!] = toJsonCell(val);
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
