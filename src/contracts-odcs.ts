// Bidirectional Open Data Contract Standard (ODCS v3.2) converter and
// Pandera-style single-SELECT vectorized data checks (`@chdf/chdf/contracts`; ADR 0251).
//
// Zero runtime dependencies, zero `node:*` imports, zero Arrow/Flechette imports.
// `fromOdcs()`, `toOdcs()`, and `compileDataChecks()` are 100% pure synchronous (L10).
// `runDataChecks()` executes all checks in ONE ClickHouse SELECT with L8 parameterization.

import type {
  AnyFrame,
  BoundParam,
  CatalogSnapshot,
  ChDtype,
  ColumnInfo,
  ModelDescription,
  Roles,
  SchemaSpec,
  TableInfo,
  Transport,
  TypeSpec,
  ValidType,
  WhereClause,
  WhereExpr,
} from "../spec/contracts.ts";
import { ident, illFormed, userName } from "./classify.ts";
import { applyConnectionFramePlugins, connectionTransport, frameTransport, hasStrictTenantRls } from "./connect.ts";
import { parseDtype } from "./dtype.ts";
import { fail } from "./errors.ts";
import { Fr, isFrame } from "./frame.ts";
import { randomQueryId } from "./http-wire.ts";
import { parseTypeSpec } from "./load.ts";
import { inlineSqlParams } from "./mv.ts";
import { IR_VERSION } from "./plan.ts";
import { decodeRowBinaryRaw } from "./rowbinary.ts";
import { COMPILER_VERSION, quote } from "./sql.ts";
import { isPlainObject } from "./takes.ts";
import { enumOf, t, type TypeSpecImpl } from "./types.ts";

// ---- Public ODCS v3.2 Types --------------------------------------------------------------------

export type OdcsLogicalType =
  | "string"
  | "integer"
  | "number"
  | "boolean"
  | "date"
  | "timestamp"
  | "time"
  | "array"
  | "object"
  | "map"
  | "vector";

export interface OdcsDescription {
  readonly purpose?: string;
  readonly usage?: string;
  readonly limitations?: string;
}

export interface OdcsContext {
  readonly instructions?: string;
  readonly verifiedStatements?: readonly string[];
  readonly constraints?: readonly string[];
}

export interface OdcsCustomProperty {
  readonly property: string;
  readonly value: unknown;
  readonly description?: string;
  readonly vendor?: string;
}

export interface OdcsSlaProperty {
  readonly id?: string;
  readonly property: string;
  readonly value: string | number | boolean;
  readonly unit?: string;
  readonly element?: string;
  readonly description?: string;
  readonly driver?: string;
  readonly customProperties?: readonly OdcsCustomProperty[];
}

export interface OdcsQualityRule {
  readonly id?: string;
  readonly type: "library" | "sql" | "text" | "custom";
  readonly description?: string;
  readonly dimension?: string;
  readonly severity?: string;
  readonly businessImpact?: string;
  readonly metric?: string;
  readonly rule?: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly query?: string;
  readonly engine?: string;
  readonly implementation?: unknown;
  readonly unit?: string;
  readonly mustBe?: number | string | boolean;
  readonly mustNotBe?: number | string | boolean;
  readonly mustBeGreaterThan?: number;
  readonly mustBeGreaterOrEqualTo?: number;
  readonly mustBeLessThan?: number;
  readonly mustBeLessOrEqualTo?: number;
  readonly mustBeBetween?: readonly [number, number];
  readonly mustNotBeBetween?: readonly [number, number];
  readonly tags?: readonly string[];
  readonly customProperties?: readonly OdcsCustomProperty[];
}

export interface OdcsEnumEntry {
  readonly value: string | number;
  readonly label?: string;
  readonly description?: string;
}

export interface OdcsSchemaProperty {
  readonly name: string;
  readonly logicalType?: OdcsLogicalType;
  readonly physicalType?: string;
  readonly description?: string;
  readonly required?: boolean;
  readonly unique?: boolean;
  readonly primaryKey?: boolean;
  readonly primaryKeyPosition?: number;
  readonly semanticType?: "column" | "measure" | "dimension";
  readonly synonyms?: readonly string[];
  readonly deprecated?: boolean;
  readonly enum?: readonly (string | number | OdcsEnumEntry)[];
  readonly tags?: readonly string[];
  readonly quality?: readonly OdcsQualityRule[];
  readonly customProperties?: readonly OdcsCustomProperty[];
}

export interface OdcsSchemaObject {
  readonly name: string;
  readonly physicalName?: string;
  readonly physicalType?: string;
  readonly description?: string;
  readonly primaryKey?: readonly string[];
  readonly tags?: readonly string[];
  readonly properties: readonly OdcsSchemaProperty[];
  readonly quality?: readonly OdcsQualityRule[];
  readonly customProperties?: readonly OdcsCustomProperty[];
}

export interface OdcsServer {
  readonly server: string;
  readonly type: string;
  readonly host?: string;
  readonly port?: number | string;
  readonly database?: string;
  readonly schema?: string;
  readonly environment?: string;
  readonly description?: string;
}

export interface OdcsTeamMember {
  readonly username?: string;
  readonly name?: string;
  readonly role?: string;
  readonly description?: string;
}

export interface OdcsDocument {
  readonly apiVersion: string;
  readonly kind: "DataContract";
  readonly id: string;
  readonly version: string;
  readonly status?: string;
  readonly name?: string;
  readonly domain?: string;
  readonly description?: OdcsDescription;
  readonly context?: OdcsContext;
  readonly tags?: readonly string[];
  readonly slaProperties?: readonly OdcsSlaProperty[];
  readonly team?: readonly OdcsTeamMember[] | Readonly<Record<string, unknown>>;
  readonly servers?: readonly OdcsServer[];
  readonly quality?: readonly OdcsQualityRule[];
  readonly customProperties?: readonly OdcsCustomProperty[];
  readonly schema: readonly OdcsSchemaObject[];
}

// ---- Data Check Types --------------------------------------------------------------------------

export interface RowCountCheck {
  readonly kind: "rowCount";
  readonly name?: string;
  readonly min?: number;
  readonly max?: number;
}

export interface NullRateCheck {
  readonly kind: "nullRate";
  readonly name?: string;
  readonly column: string;
  readonly maxRate: number;
  readonly where?: WhereExpr;
}

export interface UniqueCheck {
  readonly kind: "unique";
  readonly name?: string;
  readonly column?: string;
  readonly columns?: readonly string[];
  readonly maxDuplicates?: number;
  readonly maxDuplicateRate?: number;
}

export interface RangeCheck {
  readonly kind: "range";
  readonly name?: string;
  readonly column: string;
  readonly min?: number | string | bigint;
  readonly max?: number | string | bigint;
  readonly minInclusive?: boolean;
  readonly maxInclusive?: boolean;
  readonly allowNulls?: boolean;
  readonly maxViolationRate?: number;
}

export interface RegexCheck {
  readonly kind: "regex";
  readonly name?: string;
  readonly column: string;
  readonly pattern: string;
  readonly allowNulls?: boolean;
  readonly maxViolationRate?: number;
}

export interface QuantileTDigestCheck {
  readonly kind: "quantileTDigest";
  readonly name?: string;
  readonly column: string;
  readonly quantile: number;
  readonly min?: number;
  readonly max?: number;
  readonly onEmpty?: "skip" | "fail";
}

export interface TwoSampleDriftCheck {
  readonly kind: "welchTTest" | "mannWhitneyUTest";
  readonly name?: string;
  readonly column: string;
  readonly baseline: WhereExpr;
  readonly current: WhereExpr;
  readonly alpha?: number;
  readonly minSampleSize?: number;
  readonly onInsufficientData?: "skip" | "fail";
}

export type DataCheck =
  | RowCountCheck
  | NullRateCheck
  | UniqueCheck
  | RangeCheck
  | RegexCheck
  | QuantileTDigestCheck
  | TwoSampleDriftCheck;

export interface CheckResult {
  readonly name: string;
  readonly kind: DataCheck["kind"];
  readonly column?: string;
  readonly columns?: readonly string[];
  readonly passed: boolean;
  readonly status: "pass" | "fail" | "skip" | "error";
  readonly observed?: number | null;
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}

export interface DataCheckReport {
  readonly ok: boolean;
  readonly rowCount: number;
  readonly sql: string;
  readonly params: readonly BoundParam[];
  readonly results: readonly CheckResult[];
  readonly failures: readonly CheckResult[];
}

export interface CompiledDataChecks {
  readonly sql: string;
  readonly params: readonly BoundParam[];
  readonly checks: readonly DataCheck[];
}

export interface DataCheckOptions {
  /** Connection, LocalConnection, Transport, or queryable session (inferred automatically if `target` is a live Frame). */
  readonly connection?: unknown;
  /** Optional parameterized table-level WHERE filter scoping all checks in the single SELECT. */
  readonly where?: WhereExpr;
  /** Throw `E-CONTRACT` / `E-LAW` when any check fails (default `false`, returns report). */
  readonly throwOnFailure?: boolean;
  /** AbortSignal forwarded to transport execution. */
  readonly signal?: AbortSignal;
}

export type DataCheckTarget =
  | AnyFrame
  | string
  | { readonly database: string; readonly table: string };

export interface PlainTableSchemaInput {
  readonly database: string;
  readonly table: string;
  readonly columns: SchemaSpec;
  readonly primaryKey?: readonly string[];
  readonly engine?: string;
  readonly comment?: string;
  readonly roles?: Roles;
}

export type OdcsExportInput =
  | TableInfo
  | CatalogSnapshot
  | ModelDescription
  | PlainTableSchemaInput
  | { readonly toTableInfo: () => TableInfo }
  | { readonly describe: () => ModelDescription };

export interface ToOdcsOptions {
  readonly id?: string;
  readonly version?: string;
  readonly status?: string;
  readonly name?: string;
  readonly domain?: string;
  readonly description?: OdcsDescription;
  readonly context?: OdcsContext;
  readonly tags?: readonly string[];
  readonly slaProperties?: readonly OdcsSlaProperty[];
  readonly team?: OdcsDocument["team"];
  readonly servers?: readonly OdcsServer[];
  readonly customProperties?: readonly OdcsCustomProperty[];
  /** Optional Pandera-style checks attached to ODCS `quality` (round-tripped via `fromOdcs()`). */
  readonly checks?: readonly DataCheck[];
}

export interface FromOdcsOptions {
  /** Default database when `physicalName` omits a database qualifier (defaults to `"default"`). */
  readonly defaultDatabase?: string;
  /** Reject unsupported quality rules or unmapped types with `E-CAPABILITY`. */
  readonly strict?: boolean;
}

export interface OdcsImportedTable {
  readonly database: string;
  readonly table: string;
  readonly name: string;
  readonly physicalName: string;
  readonly physicalType: string;
  readonly description?: string;
  readonly columns: Readonly<Record<string, TypeSpec<ValidType, boolean>>>;
  readonly tableInfo: TableInfo;
  readonly primaryKey: readonly string[];
  readonly tags: readonly string[];
  readonly checks: readonly DataCheck[];
  readonly quality: readonly OdcsQualityRule[];
  readonly customProperties: readonly OdcsCustomProperty[];
  readonly propertyCustomProperties?: Readonly<Record<string, readonly OdcsCustomProperty[]>>;
}

export interface OdcsImportResult {
  readonly apiVersion: string;
  readonly id: string;
  readonly version: string;
  readonly status?: string;
  readonly name?: string;
  readonly domain?: string;
  readonly description?: OdcsDescription;
  readonly context?: OdcsContext;
  readonly tags: readonly string[];
  readonly slaProperties: readonly OdcsSlaProperty[];
  readonly team?: OdcsDocument["team"];
  readonly servers: readonly OdcsServer[];
  readonly customProperties: readonly OdcsCustomProperty[];
  readonly tables: readonly OdcsImportedTable[];
  readonly checks: readonly DataCheck[];
  readonly warnings: readonly string[];
}

// ---- Helpers -----------------------------------------------------------------------------------

const F = Object.freeze;
const FORBIDDEN_KEYS = /* @__PURE__ */ new Set(["__proto__", "constructor", "prototype"]);
const CHECK_KINDS = new Set<string>(["rowCount", "nullRate", "unique", "range", "regex", "quantileTDigest", "welchTTest", "mannWhitneyUTest"]);
const LOGICAL_TYPES = new Set<string>(["string", "integer", "number", "boolean", "date", "timestamp", "time", "array", "object", "map", "vector"]);
const QUANTILE_DIGITS_RE = /^(?:0(?:\.\d{1,12})?|1(?:\.0{1,12})?)$/;

function assertStr(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || illFormed(value)) {
    fail("E-TYPE", `${label} must be a non-empty valid UTF-8 string.`);
  }
  return value;
}

function isPlainRecord(x: unknown): x is Record<string, unknown> {
  return isPlainObject(x);
}

function isNullableDtype(dtype: ChDtype | undefined, typeText: string): boolean {
  let cur = dtype ?? parseDtype(typeText);
  while (cur.kind === "lowCardinality" || cur.kind === "simpleAggregateFunction") {
    cur = cur.inner;
  }
  return cur.kind === "nullable";
}

function chTypeToLogical(typeText: string | undefined, dtype?: ChDtype): OdcsLogicalType {
  if (dtype) {
    switch (dtype.kind) {
      case "nullable":
      case "lowCardinality":
      case "simpleAggregateFunction":
        return chTypeToLogical(undefined, dtype.inner);
      case "bool":
        return "boolean";
      case "int":
        return "integer";
      case "float":
      case "decimal":
        return "number";
      case "date":
        return "date";
      case "datetime":
      case "datetime64":
        return "timestamp";
      case "array":
        return "array";
      case "map":
        return "map";
      case "json":
        return "object";
      default:
        return "string";
    }
  }
  if (!typeText) return "string";
  let inner = typeText.trim();
  while (/^(?:Nullable|LowCardinality)\((.+)\)$/s.test(inner)) {
    inner = inner.replace(/^(?:Nullable|LowCardinality)\((.+)\)$/s, "$1").trim();
  }
  if (/^Bool$/i.test(inner)) return "boolean";
  if (/^U?Int(?:8|16|32|64|128|256)$/i.test(inner)) return "integer";
  if (/^(?:Float(?:32|64)|Decimal)/i.test(inner)) return "number";
  if (/^Date(?:32)?$/i.test(inner)) return "date";
  if (/^DateTime/i.test(inner)) return "timestamp";
  if (/^Array\(/i.test(inner)) return "array";
  if (/^Map\(/i.test(inner)) return "map";
  if (/^JSON/i.test(inner)) return "object";
  return "string";
}

function isNonNullableComposite(spec: TypeSpecImpl): boolean {
  return (
    spec.rt.kind === "array" ||
    spec.rt.kind === "map" ||
    spec.rt.kind === "tuple" ||
    spec.rt.kind === "json" ||
    spec.rt.kind === "geo" ||
    spec.rt.kind === "opaque"
  );
}

/** Make a ClickHouse TypeSpec optional safely: `LowCardinality(T)` -> `LowCardinality(Nullable(T))`, skip non-nullable composites. */
function wrapOptionalSpec(spec: TypeSpecImpl): TypeSpecImpl {
  if (spec.rt.nullable || isNonNullableComposite(spec)) return spec;
  const lcMatch = /^LowCardinality\((.+)\)$/s.exec(spec.text);
  if (lcMatch) {
    const innerText = lcMatch[1]!.trim();
    const inner = parseTypeSpec(innerText);
    if (!inner || inner.rt.nullable || isNonNullableComposite(inner)) return spec;
    const branded = spec.brand !== undefined && inner.rt.kind === "string"
      ? t.Brand(spec.brand)
      : spec.rt.kind === "h3"
        ? t.H3Index
        : inner;
    return t.LowCardinality(t.Nullable(branded));
  }
  return t.Nullable(spec);
}

function logicalToChTypeSpec(logical: OdcsLogicalType | undefined, required: boolean): TypeSpecImpl {
  let base: TypeSpecImpl;
  switch (logical) {
    case "boolean":
      base = t.Bool;
      break;
    case "integer":
      base = t.Int64;
      break;
    case "number":
      base = t.Float64;
      break;
    case "date":
      base = t.Date32;
      break;
    case "timestamp":
      base = t.DateTime64(3, "UTC");
      break;
    case "array":
      base = t.Array(t.String);
      break;
    case "map":
      base = t.Map(t.String, t.String);
      break;
    case "object":
      base = t.JSON;
      break;
    case "vector":
      base = t.Array(t.Float32);
      break;
    case "time":
    case "string":
    default:
      base = t.String;
      break;
  }
  return !required ? wrapOptionalSpec(base) : base;
}

function splitPhysicalName(raw: string, fallbackName: string, defaultDb: string): { readonly database: string; readonly table: string } {
  const clean = raw.trim() || fallbackName;
  const parts = clean.split(".");
  if (parts.length === 1) {
    return { database: userName(defaultDb, "defaultDatabase"), table: userName(parts[0]!, "physicalName") };
  }
  if (parts.length === 2) {
    return { database: userName(parts[0]!, "physicalName database"), table: userName(parts[1]!, "physicalName table") };
  }
  if (parts.length === 3) {
    return { database: userName(parts[1]!, "physicalName database"), table: userName(parts[2]!, "physicalName table") };
  }
  return fail("E-NAME", `ODCS physicalName ${JSON.stringify(raw)} must be "table", "database.table", or "catalog.database.table".`);
}

function readCustomProps(raw: unknown, label: string): readonly OdcsCustomProperty[] {
  if (raw === undefined) return F([]);
  if (!Array.isArray(raw)) fail("E-TYPE", `${label}.customProperties must be an array.`);
  return F(
    raw.map((item, idx) => {
      if (!isPlainRecord(item)) fail("E-TYPE", `${label}.customProperties[${idx}] must be an object.`);
      const property = assertStr(item["property"], `${label}.customProperties[${idx}].property`);
      return F({
        property,
        value: item["value"],
        ...(typeof item["description"] === "string" ? { description: item["description"] } : {}),
        ...(typeof item["vendor"] === "string" ? { vendor: item["vendor"] } : {}),
      });
    }),
  );
}

function findCustomProp(props: readonly OdcsCustomProperty[], key: string): unknown {
  return props.find((p) => p.property === key)?.value;
}

function extractEnumLabels(typeText: string | undefined): readonly string[] | undefined {
  if (!typeText) return undefined;
  let inner = typeText.trim();
  while (/^(?:Nullable|LowCardinality)\((.+)\)$/s.test(inner)) {
    inner = inner.replace(/^(?:Nullable|LowCardinality)\((.+)\)$/s, "$1").trim();
  }
  const m = /^Enum(?:8|16)\((.+)\)$/s.exec(inner);
  if (!m) return undefined;
  const labels: string[] = [];
  const itemRe = /'((?:\\'|\\\\|[^'])*)'\s*=\s*-?\d+/g;
  for (const hit of m[1]!.matchAll(itemRe)) {
    labels.push(hit[1]!.replace(/\\'/g, "'").replace(/\\\\/g, "\\"));
  }
  return labels.length > 0 ? F(labels) : undefined;
}

function checkToOdcsQualityRule(check: DataCheck): OdcsQualityRule {
  switch (check.kind) {
    case "rowCount":
      return F({
        ...(check.name ? { id: check.name } : {}),
        type: "library",
        metric: "rowCount",
        ...(check.min !== undefined && check.max !== undefined
          ? { mustBeBetween: F([check.min, check.max] as const) }
          : check.min !== undefined
            ? { mustBeGreaterOrEqualTo: check.min }
            : check.max !== undefined
              ? { mustBeLessOrEqualTo: check.max }
              : { mustBeGreaterOrEqualTo: 0 }),
      });
    case "nullRate":
      if (check.where === undefined) {
        return F({
          ...(check.name ? { id: check.name } : {}),
          type: "library",
          metric: "nullValues",
          unit: "percent",
          mustBeLessOrEqualTo: check.maxRate * 100,
          customProperties: F([F({ property: "chdf.check", value: check, vendor: "chdf" })]),
        });
      }
      return F({
        ...(check.name ? { id: check.name } : {}),
        type: "custom",
        engine: "chdf",
        implementation: check,
      });
    case "unique":
      return F({
        ...(check.name ? { id: check.name } : {}),
        type: "library",
        metric: "duplicateValues",
        ...(check.columns && check.columns.length > 0 ? { arguments: F({ properties: F([...check.columns]) }) } : {}),
        ...(check.maxDuplicateRate !== undefined
          ? { unit: "percent", mustBeLessOrEqualTo: check.maxDuplicateRate * 100 }
          : { mustBeLessOrEqualTo: check.maxDuplicates ?? 0 }),
        customProperties: F([F({ property: "chdf.check", value: check, vendor: "chdf" })]),
      });
    case "range":
    case "regex":
    case "quantileTDigest":
    case "welchTTest":
    case "mannWhitneyUTest":
      return F({
        ...(check.name ? { id: check.name } : {}),
        type: "custom",
        engine: "chdf",
        dimension: check.kind === "range" || check.kind === "regex" ? "validity" : "consistency",
        implementation: check,
      });
  }
}

function qualityRuleToCheck(
  raw: OdcsQualityRule,
  colName: string | undefined,
  warnings: string[],
  strict: boolean,
  label: string,
): DataCheck | undefined {
  // Prefer exact chdf round-trip payload when present.
  const embedded = raw.customProperties ? findCustomProp(raw.customProperties, "chdf.check") : undefined;
  if (isPlainRecord(embedded) && typeof embedded["kind"] === "string" && CHECK_KINDS.has(embedded["kind"])) {
    return validateCheck(embedded as unknown as DataCheck, label);
  }
  if (raw.type === "custom" && raw.engine === "chdf" && isPlainRecord(raw.implementation)) {
    return validateCheck(raw.implementation as unknown as DataCheck, label);
  }
  if (raw.type === "library") {
    const metric = raw.metric ?? raw.rule;
    if (metric === "rowCount") {
      const check: RowCountCheck = {
        kind: "rowCount",
        ...(raw.id ? { name: raw.id } : {}),
        ...(raw.mustBeBetween ? { min: raw.mustBeBetween[0], max: raw.mustBeBetween[1] } : {}),
        ...(typeof raw.mustBe === "number" ? { min: raw.mustBe, max: raw.mustBe } : {}),
        ...(raw.mustBeGreaterOrEqualTo !== undefined ? { min: raw.mustBeGreaterOrEqualTo } : {}),
        ...(raw.mustBeGreaterThan !== undefined ? { min: raw.mustBeGreaterThan + 1 } : {}),
        ...(raw.mustBeLessOrEqualTo !== undefined ? { max: raw.mustBeLessOrEqualTo } : {}),
        ...(raw.mustBeLessThan !== undefined ? { max: raw.mustBeLessThan - 1 } : {}),
      };
      return F(check);
    }
    if ((metric === "nullValues" || metric === "missingValues") && colName) {
      const isPercent = raw.unit === "percent";
      const limit = raw.mustBe === 0 ? 0 : raw.mustBeLessOrEqualTo ?? (typeof raw.mustBe === "number" ? raw.mustBe : 0);
      if (isPercent || limit === 0) {
        return F({
          kind: "nullRate",
          ...(raw.id ? { name: raw.id } : {}),
          column: colName,
          maxRate: isPercent ? limit / 100 : 0,
        });
      }
      warnings.push(`${label}: absolute row-count threshold for ${metric} approximated as maxRate: 0 (use unit: "percent" for rate thresholds).`);
      return F({
        kind: "nullRate",
        ...(raw.id ? { name: raw.id } : {}),
        column: colName,
        maxRate: 0,
      });
    }
    if (metric === "duplicateValues") {
      const propsArg = raw.arguments && Array.isArray(raw.arguments["properties"])
        ? raw.arguments["properties"].filter((p): p is string => typeof p === "string")
        : undefined;
      const isPercent = raw.unit === "percent";
      const limit = raw.mustBe === 0 ? 0 : raw.mustBeLessOrEqualTo ?? (typeof raw.mustBe === "number" ? raw.mustBe : 0);
      const cols = propsArg && propsArg.length > 0 ? propsArg : colName ? [colName] : [];
      if (cols.length > 0) {
        return F({
          kind: "unique",
          ...(raw.id ? { name: raw.id } : {}),
          ...(cols.length === 1 ? { column: cols[0]! } : { columns: F(cols) }),
          ...(isPercent ? { maxDuplicateRate: limit / 100 } : { maxDuplicates: limit }),
        });
      }
    }
    if (strict) {
      fail("E-CAPABILITY", `${label}: unsupported ODCS library quality metric ${JSON.stringify(metric)}.`);
    }
    warnings.push(`${label}: library quality metric ${JSON.stringify(metric)} retained in quality[] (not compiled).`);
    return undefined;
  }
  if (strict && raw.type === "sql") {
    fail("E-CAPABILITY", `${label}: arbitrary ODCS SQL quality rules are not auto-compiled in strict mode.`);
  }
  warnings.push(`${label}: ${raw.type} quality rule retained in quality[] (not compiled).`);
  return undefined;
}

function readQualityArray(raw: unknown, label: string): readonly OdcsQualityRule[] {
  if (raw === undefined) return F([]);
  if (!Array.isArray(raw)) fail("E-TYPE", `${label}.quality must be an array.`);
  return F(
    raw.map((q, idx) => {
      if (!isPlainRecord(q)) fail("E-TYPE", `${label}.quality[${idx}] must be an object.`);
      const qType = assertStr(q["type"], `${label}.quality[${idx}].type`);
      if (qType !== "library" && qType !== "sql" && qType !== "text" && qType !== "custom") {
        fail("E-TYPE", `${label}.quality[${idx}].type must be "library", "sql", "text", or "custom".`);
      }
      const customProperties = q["customProperties"] !== undefined ? readCustomProps(q["customProperties"], `${label}.quality[${idx}]`) : undefined;
      return F({
        ...q,
        type: qType,
        ...(customProperties !== undefined ? { customProperties } : {}),
      } as OdcsQualityRule);
    }),
  );
}

// ---- toOdcs() ----------------------------------------------------------------------------------

interface ExportTableNormalized {
  readonly database: string;
  readonly table: string;
  readonly engine?: string;
  readonly comment?: string;
  readonly primaryKey: readonly string[];
  readonly sortingKey: readonly string[];
  readonly partitionKey?: string;
  readonly samplingKey?: string;
  readonly roles?: Roles;
  readonly isView?: boolean;
  readonly columns: readonly {
    readonly name: string;
    readonly typeText: string;
    readonly dtype?: ChDtype;
    readonly nullable: boolean;
    readonly comment?: string;
    readonly semanticType?: "column" | "measure" | "dimension";
    readonly h3?: boolean;
    readonly brand?: string;
  }[];
}

function normalizeExportInput(input: OdcsExportInput): readonly ExportTableNormalized[] {
  if (!isPlainRecord(input) && typeof input !== "object") {
    fail("E-TYPE", "toOdcs() requires a DefinedTable, TableInfo, CatalogSnapshot, ModelDescription, SemanticModel, or schema spec.");
  }
  if (input === null) fail("E-TYPE", "toOdcs() input cannot be null.");

  // DefinedTable duck-type (preserve H3Index / Brand metadata from `.columns` alongside `toTableInfo()`)
  if (typeof (input as { toTableInfo?: unknown }).toTableInfo === "function") {
    const tables = normalizeExportInput((input as { toTableInfo: () => TableInfo }).toTableInfo());
    const rawCols = (input as { readonly columns?: unknown }).columns;
    if (isPlainRecord(rawCols) && tables.length === 1) {
      const tbl = tables[0]!;
      return [
        {
          ...tbl,
          columns: tbl.columns.map((col) => {
            const spec = rawCols[col.name] as TypeSpecImpl | undefined;
            if (!spec || typeof spec !== "object" || !("rt" in spec)) return col;
            const isH3 = spec.rt.kind === "h3";
            const brand = !isH3 ? (spec.brand ?? spec.rt.brand) : undefined;
            return {
              ...col,
              ...(isH3 ? { h3: true } : {}),
              ...(brand !== undefined ? { brand } : {}),
            };
          }),
        },
      ];
    }
    return tables;
  }
  // SemanticModel duck-type
  if (typeof (input as { describe?: unknown }).describe === "function") {
    return normalizeExportInput((input as { describe: () => ModelDescription }).describe());
  }
  // CatalogSnapshot or ModelDescription (both carry `.tables[]`)
  const rec = input as unknown as Record<string, unknown>;
  if (Array.isArray(rec["tables"])) {
    return (rec["tables"] as unknown[]).map((tbl) => normalizeExportInput(tbl as OdcsExportInput)[0]!);
  }
  // Plain schema spec `{ database, table, columns: Record<string, TypeSpec> }`
  if (typeof rec["database"] === "string" && typeof rec["table"] === "string" && isPlainRecord(rec["columns"])) {
    const database = userName(rec["database"], "database");
    const table = userName(rec["table"], "table");
    const colEntries = Object.entries(rec["columns"]);
    if (colEntries.length === 0) fail("E-TYPE", "toOdcs() requires at least one column.");
    const cols = colEntries.map(([name, rawSpec]) => {
      userName(name, "column");
      if (!isPlainRecord(rawSpec) || !("rt" in rawSpec)) {
        fail("E-TYPE", `Column ${JSON.stringify(name)} must be a TypeSpec from t.`);
      }
      const impl = rawSpec as unknown as TypeSpecImpl;
      const typeText = typeof impl.text === "string" ? impl.text : impl.rt.text;
      const dtype = parseDtype(typeText);
      const isH3 = impl.rt.kind === "h3";
      const brand = !isH3 ? (impl.brand ?? impl.rt.brand) : undefined;
      return {
        name,
        typeText,
        dtype,
        nullable: impl.rt.nullable || isNullableDtype(dtype, typeText),
        ...(isH3 ? { h3: true } : {}),
        ...(brand !== undefined ? { brand } : {}),
      };
    });
    const pk = Array.isArray(rec["primaryKey"]) ? (rec["primaryKey"] as string[]) : [];
    return [
      {
        database,
        table,
        ...(typeof rec["engine"] === "string" ? { engine: rec["engine"] } : {}),
        ...(typeof rec["comment"] === "string" ? { comment: rec["comment"] } : {}),
        primaryKey: pk,
        sortingKey: pk,
        ...(isPlainRecord(rec["roles"]) ? { roles: rec["roles"] as Roles } : {}),
        columns: cols,
      },
    ];
  }
  // TableInfo or ModelDescription["tables"][number]
  if (typeof rec["database"] === "string" && typeof rec["table"] === "string" && Array.isArray(rec["columns"])) {
    const database = userName(rec["database"], "database");
    const table = userName(rec["table"], "table");
    const rawCols = rec["columns"] as unknown[];
    const colMeta = Array.isArray(rec["columnMeta"]) ? (rec["columnMeta"] as readonly Record<string, unknown>[]) : [];
    const metaByName = new Map(colMeta.map((m) => [String(m["name"]), m]));
    const rawRoles = isPlainRecord(rec["roles"]) ? (rec["roles"] as Record<string, unknown>) : undefined;
    const roles: Roles | undefined = rawRoles
      ? isPlainRecord(rawRoles["inferred"]) || isPlainRecord(rawRoles["annotated"])
        ? ({
            ...(isPlainRecord(rawRoles["inferred"]) ? rawRoles["inferred"] : {}),
            ...(isPlainRecord(rawRoles["annotated"]) ? rawRoles["annotated"] : {}),
          } as Roles)
        : (rawRoles as Roles)
      : undefined;
    const measureNames = new Set((roles?.measures ?? []).map(([name]) => name));
    const dimNames = new Set((roles?.dimensions ?? []).map(([name]) => name));
    const idSchemeByCol = new Map<string, string>();
    for (const entry of roles?.identifiers ?? []) {
      const [cName, spec] = entry;
      if (spec && typeof spec === "object" && "scheme" in spec && typeof spec.scheme === "string") {
        idSchemeByCol.set(cName, spec.scheme);
      }
    }

    const unwrapBaseKind = (dtype: ChDtype): ChDtype => {
      let cur = dtype;
      while (cur.kind === "lowCardinality" || cur.kind === "nullable" || cur.kind === "simpleAggregateFunction") {
        cur = cur.inner;
      }
      return cur;
    };

    const cols = rawCols.map((c) => {
      if (typeof c === "string") {
        const meta = metaByName.get(c);
        const typeText = typeof meta?.["typeText"] === "string" ? meta["typeText"] : "String";
        const dtype = (meta?.["dtype"] as ChDtype | undefined) ?? parseDtype(typeText);
        const nullable = meta?.["nullable"] === true || isNullableDtype(dtype, typeText);
        const scheme = idSchemeByCol.get(c);
        const base = unwrapBaseKind(dtype);
        const isH3 = scheme === "h3" && base.kind === "int" && base.bits === 64 && !base.signed;
        const brand = !isH3 && scheme && base.kind === "string" ? scheme : undefined;
        return {
          name: c,
          typeText,
          dtype,
          nullable,
          ...(isH3 ? { h3: true } : {}),
          ...(brand !== undefined ? { brand } : {}),
          ...(typeof meta?.["comment"] === "string" ? { comment: meta["comment"] } : {}),
          semanticType: measureNames.has(c)
            ? ("measure" as const)
            : dimNames.has(c) || c === roles?.eventTime
              ? ("dimension" as const)
              : undefined,
        };
      }
      const ci = c as ColumnInfo;
      const typeText = ci.typeText;
      const dtype = parseDtype(typeText);
      const nullable = isNullableDtype(dtype, typeText);
      const scheme = idSchemeByCol.get(ci.name);
      const base = unwrapBaseKind(dtype);
      const isH3 = scheme === "h3" && base.kind === "int" && base.bits === 64 && !base.signed;
      const brand = !isH3 && scheme && base.kind === "string" ? scheme : undefined;
      return {
        name: ci.name,
        typeText,
        dtype,
        nullable,
        ...(isH3 ? { h3: true } : {}),
        ...(brand !== undefined ? { brand } : {}),
        ...(ci.comment !== undefined ? { comment: ci.comment } : {}),
        semanticType: measureNames.has(ci.name)
          ? ("measure" as const)
          : dimNames.has(ci.name) || ci.name === roles?.eventTime
            ? ("dimension" as const)
            : undefined,
      };
    });

    const primaryKey = Array.isArray(rec["primaryKey"]) ? (rec["primaryKey"] as string[]) : [];
    const sortingKey = Array.isArray(rec["sortingKey"]) ? (rec["sortingKey"] as string[]) : [];
    return [
      {
        database,
        table,
        ...(typeof rec["engine"] === "string" ? { engine: rec["engine"] } : {}),
        ...(typeof rec["comment"] === "string" ? { comment: rec["comment"] } : {}),
        primaryKey,
        sortingKey,
        ...(typeof rec["partitionKey"] === "string" ? { partitionKey: rec["partitionKey"] } : {}),
        ...(typeof rec["samplingKey"] === "string" ? { samplingKey: rec["samplingKey"] } : {}),
        ...(roles ? { roles } : {}),
        ...(rec["isView"] === true ? { isView: true } : {}),
        columns: cols,
      },
    ];
  }
  return fail("E-TYPE", "toOdcs() could not read schema from input; expected DefinedTable, TableInfo, CatalogSnapshot, ModelDescription, or { database, table, columns }.");
}

/**
 * Export a `DefinedTable`, `TableInfo`, `CatalogSnapshot`, `ModelDescription`, `SemanticModel`, or plain schema spec
 * as an Open Data Contract Standard (ODCS v3.2.0) document (L10, zero runtime deps, ADR 0251).
 */
export function toOdcs(input: OdcsExportInput, options: ToOdcsOptions = {}): OdcsDocument {
  if (!isPlainRecord(options as unknown)) fail("E-TYPE", "toOdcs() options must be a plain object.");
  const tables = normalizeExportInput(input);
  if (tables.length === 0) fail("E-TYPE", "toOdcs() requires at least one table.");

  const tableColSets = tables.map((tbl) => new Set(tbl.columns.map((c) => c.name)));
  const checksByTableCol = tables.map(() => new Map<string, OdcsQualityRule[]>());
  const tableChecksByIdx = tables.map(() => [] as OdcsQualityRule[]);

  for (const chk of options.checks ?? []) {
    validateCheck(chk, "toOdcs().options.checks");
    const rule = checkToOdcsQualityRule(chk);
    const singleCol =
      (chk.kind === "nullRate" || chk.kind === "range" || chk.kind === "regex" || chk.kind === "quantileTDigest" || chk.kind === "welchTTest" || chk.kind === "mannWhitneyUTest") && chk.column
        ? chk.column
        : chk.kind === "unique" && chk.column && !chk.columns
          ? chk.column
          : undefined;
    const reqCols = singleCol ? [singleCol] : chk.kind === "unique" && chk.columns ? chk.columns : [];
    const rawTable = (chk as unknown as { readonly table?: unknown }).table;
    const explicitTable = typeof rawTable === "string" ? rawTable : undefined;
    let targetIdx = 0;
    if (explicitTable !== undefined) {
      const found = tables.findIndex((t) => t.table === explicitTable || `${t.database}.${t.table}` === explicitTable);
      if (found < 0) fail("E-NAME", `toOdcs() check references unknown table ${JSON.stringify(explicitTable)}.`);
      targetIdx = found;
    } else if (reqCols.length > 0) {
      const found = tableColSets.findIndex((set) => reqCols.every((c) => set.has(c)));
      if (found >= 0) targetIdx = found;
    }

    if (singleCol && tableColSets[targetIdx]!.has(singleCol)) {
      const byCol = checksByTableCol[targetIdx]!;
      const list = byCol.get(singleCol) ?? [];
      list.push(rule);
      byCol.set(singleCol, list);
    } else {
      tableChecksByIdx[targetIdx]!.push(rule);
    }
  }

  const schema: OdcsSchemaObject[] = tables.map((tbl, idx) => {
    const pkIndex = new Map(tbl.primaryKey.map((col, i) => [col, i + 1]));
    const byCol = checksByTableCol[idx]!;
    const properties: OdcsSchemaProperty[] = tbl.columns.map((col) => {
      const pkPos = pkIndex.get(col.name);
      const enumLabels = extractEnumLabels(col.typeText);
      const colQuality = byCol.get(col.name);
      const propCustom: OdcsCustomProperty[] = [];
      if (col.h3) propCustom.push(F({ property: "chdf.h3", value: true, vendor: "chdf" }));
      else if (col.brand !== undefined) propCustom.push(F({ property: "chdf.brand", value: col.brand, vendor: "chdf" }));
      return F({
        name: col.name,
        logicalType: chTypeToLogical(col.typeText, col.dtype),
        physicalType: col.typeText,
        required: !col.nullable,
        ...(pkPos !== undefined ? { primaryKey: true, primaryKeyPosition: pkPos } : {}),
        ...(col.comment !== undefined ? { description: col.comment } : {}),
        ...(col.semanticType !== undefined ? { semanticType: col.semanticType } : {}),
        ...(enumLabels ? { enum: enumLabels } : {}),
        ...(colQuality && colQuality.length > 0 ? { quality: F(colQuality) } : {}),
        ...(propCustom.length > 0 ? { customProperties: F(propCustom) } : {}),
      });
    });

    const customProps: OdcsCustomProperty[] = [
      F({ property: "chdf.database", value: tbl.database, vendor: "chdf" }),
      F({ property: "chdf.table", value: tbl.table, vendor: "chdf" }),
    ];
    if (tbl.engine) customProps.push(F({ property: "clickhouse.engine", value: tbl.engine, vendor: "chdf" }));
    if (tbl.sortingKey.length > 0) customProps.push(F({ property: "clickhouse.sortingKey", value: F([...tbl.sortingKey]), vendor: "chdf" }));
    if (tbl.partitionKey) customProps.push(F({ property: "clickhouse.partitionKey", value: tbl.partitionKey, vendor: "chdf" }));
    if (tbl.samplingKey) customProps.push(F({ property: "clickhouse.samplingKey", value: tbl.samplingKey, vendor: "chdf" }));
    if (tbl.roles && Object.keys(tbl.roles).length > 0) customProps.push(F({ property: "chdf.roles", value: tbl.roles, vendor: "chdf" }));

    const objQuality = tableChecksByIdx[idx]!.length > 0 ? tableChecksByIdx[idx]! : undefined;
    return F({
      name: tbl.table,
      physicalName: `${tbl.database}.${tbl.table}`,
      physicalType: tbl.isView ? "view" : "table",
      ...(tbl.comment !== undefined ? { description: tbl.comment } : {}),
      ...(tbl.primaryKey.length > 0 ? { primaryKey: F([...tbl.primaryKey]) } : {}),
      properties: F(properties),
      ...(objQuality ? { quality: F(objQuality) } : {}),
      customProperties: F(customProps),
    });
  });

  const first = tables[0]!;
  return F({
    apiVersion: "v3.2.0",
    kind: "DataContract",
    id: options.id ?? `${first.database}.${first.table}`,
    version: options.version ?? "1.0.0",
    status: options.status ?? "active",
    name: options.name ?? `${first.database}.${first.table}`,
    ...(options.domain !== undefined ? { domain: options.domain } : {}),
    ...(options.description !== undefined ? { description: F({ ...options.description }) } : {}),
    ...(options.context !== undefined ? { context: F({ ...options.context }) } : {}),
    ...(options.tags !== undefined ? { tags: F([...options.tags]) } : {}),
    ...(options.slaProperties !== undefined ? { slaProperties: F(options.slaProperties.map((s) => F({ ...s }))) } : {}),
    ...(options.team !== undefined ? { team: options.team } : {}),
    ...(options.servers !== undefined ? { servers: F(options.servers.map((s) => F({ ...s }))) } : {}),
    ...(options.customProperties !== undefined ? { customProperties: F(options.customProperties.map((p) => F({ ...p }))) } : {}),
    schema: F(schema),
  });
}

// ---- fromOdcs() --------------------------------------------------------------------------------

/**
 * Import and validate an Open Data Contract Standard (ODCS v3.x / v3.2.0) document into chdf
 * `TableInfo`, typed `t.*` column specs, metadata, and executable `DataCheck[]` (L10, zero runtime deps, ADR 0251).
 */
export function fromOdcs(doc: unknown, options: FromOdcsOptions = {}): OdcsImportResult {
  if (!isPlainRecord(doc)) fail("E-TYPE", "fromOdcs() requires an ODCS document object.");
  if (!isPlainRecord(options as unknown)) fail("E-TYPE", "fromOdcs() options must be a plain object.");
  const defaultDatabase = options.defaultDatabase ?? "default";
  const strict = options.strict === true;

  const apiVersion = assertStr(doc["apiVersion"], "odcs.apiVersion");
  if (!/^v3\.\d+\.\d+$/.test(apiVersion)) {
    fail("E-CAPABILITY", `Unsupported ODCS apiVersion ${JSON.stringify(apiVersion)}.`, {
      suggestion: "Supported ODCS versions are v3.x.y (canonical output: \"v3.2.0\").",
    });
  }
  if (doc["kind"] !== "DataContract") {
    fail("E-TYPE", `ODCS kind must be "DataContract", got ${JSON.stringify(doc["kind"])}.`);
  }
  const id = assertStr(doc["id"], "odcs.id");
  const version = assertStr(doc["version"], "odcs.version");
  const status = typeof doc["status"] === "string" ? doc["status"] : undefined;
  const name = typeof doc["name"] === "string" ? doc["name"] : undefined;
  const domain = typeof doc["domain"] === "string" ? doc["domain"] : undefined;
  const description = isPlainRecord(doc["description"]) ? (F({ ...doc["description"] }) as OdcsDescription) : undefined;
  const context = isPlainRecord(doc["context"]) ? (F({ ...doc["context"] }) as OdcsContext) : undefined;
  const tags = Array.isArray(doc["tags"]) ? F(doc["tags"].map((tag) => assertStr(tag, "odcs.tags[]"))) : F([]);
  const slaProperties = Array.isArray(doc["slaProperties"])
    ? F(doc["slaProperties"].map((s, idx) => {
        if (!isPlainRecord(s)) fail("E-TYPE", `odcs.slaProperties[${idx}] must be an object.`);
        assertStr(s["property"], `odcs.slaProperties[${idx}].property`);
        return F({ ...s }) as unknown as OdcsSlaProperty;
      }))
    : F([]);
  const team = doc["team"] as OdcsDocument["team"];
  const servers = Array.isArray(doc["servers"])
    ? F(doc["servers"].map((s) => F({ ...(s as object) }) as OdcsServer))
    : F([]);
  const customProperties = readCustomProps(doc["customProperties"], "odcs");
  const rootQuality = readQualityArray(doc["quality"], "odcs");

  const rawSchema = doc["schema"];
  if (!Array.isArray(rawSchema) || rawSchema.length === 0) {
    fail("E-TYPE", "fromOdcs() requires a non-empty schema array.");
  }

  const warnings: string[] = [];
  const tables: OdcsImportedTable[] = [];
  const allChecks: DataCheck[] = [];
  const seenTables = new Set<string>();

  for (let i = 0; i < rawSchema.length; i++) {
    const obj = rawSchema[i];
    const objLabel = `odcs.schema[${i}]`;
    if (!isPlainRecord(obj)) fail("E-TYPE", `${objLabel} must be an object.`);
    const objName = assertStr(obj["name"], `${objLabel}.name`);
    const objCustom = readCustomProps(obj["customProperties"], objLabel);
    const physicalName = typeof obj["physicalName"] === "string" ? obj["physicalName"] : objName;
    const { database, table } = splitPhysicalName(physicalName, objName, defaultDatabase);
    const tableKey = `${database}.${table}`;
    if (seenTables.has(tableKey)) {
      fail("E-DUPCOL", `Duplicate ODCS schema table ${JSON.stringify(tableKey)}.`);
    }
    seenTables.add(tableKey);
    const physicalType = typeof obj["physicalType"] === "string" ? obj["physicalType"] : "table";
    const objDesc = typeof obj["description"] === "string" ? obj["description"] : undefined;
    const objTags = Array.isArray(obj["tags"]) ? F(obj["tags"].map((tag) => assertStr(tag, `${objLabel}.tags[]`))) : F([]);
    const objQuality = readQualityArray(obj["quality"], objLabel);

    const rawProps = obj["properties"];
    if (!Array.isArray(rawProps) || rawProps.length === 0) {
      fail("E-TYPE", `${objLabel}.properties must be a non-empty array.`);
    }

    const columnsRec: Record<string, TypeSpec<ValidType, boolean>> = Object.create(null) as Record<string, TypeSpec<ValidType, boolean>>;
    const propCustomByCol: Record<string, readonly OdcsCustomProperty[]> = Object.create(null) as Record<string, readonly OdcsCustomProperty[]>;
    let hasPropCustom = false;
    const colInfos: ColumnInfo[] = [];
    const seenCols = new Set<string>();
    const pkWithPos: { readonly name: string; readonly pos: number }[] = [];
    const tableChecks: DataCheck[] = [];
    const tableQuality: OdcsQualityRule[] = [...rootQuality, ...objQuality];

    if (i === 0) {
      for (let qIdx = 0; qIdx < rootQuality.length; qIdx++) {
        const chk = qualityRuleToCheck(rootQuality[qIdx]!, undefined, warnings, strict, `odcs.quality[${qIdx}]`);
        if (chk) tableChecks.push(chk);
      }
    }
    for (let qIdx = 0; qIdx < objQuality.length; qIdx++) {
      const chk = qualityRuleToCheck(objQuality[qIdx]!, undefined, warnings, strict, `${objLabel}.quality[${qIdx}]`);
      if (chk) tableChecks.push(chk);
    }

    for (let j = 0; j < rawProps.length; j++) {
      const prop = rawProps[j];
      const pLabel = `${objLabel}.properties[${j}]`;
      if (!isPlainRecord(prop)) fail("E-TYPE", `${pLabel} must be an object.`);
      const colName = userName(prop["name"], pLabel);
      if (FORBIDDEN_KEYS.has(colName)) {
        fail("E-NAME", `Forbidden column name ${JSON.stringify(colName)} in ODCS table ${JSON.stringify(tableKey)}.`);
      }
      if (seenCols.has(colName)) {
        fail("E-DUPCOL", `Duplicate column ${JSON.stringify(colName)} in ODCS table ${JSON.stringify(tableKey)}.`);
      }
      seenCols.add(colName);
      // ODCS v3 spec: omitted `required` defaults to `false`.
      const required = prop["required"] === true;
      const logicalRaw = typeof prop["logicalType"] === "string" ? prop["logicalType"] : undefined;
      if (logicalRaw !== undefined && !LOGICAL_TYPES.has(logicalRaw)) {
        if (strict) fail("E-CAPABILITY", `${pLabel}.logicalType ${JSON.stringify(logicalRaw)} is not supported.`);
        warnings.push(`${pLabel}: unknown logicalType ${JSON.stringify(logicalRaw)}; falling back to physicalType or String.`);
      }
      const logical = logicalRaw && LOGICAL_TYPES.has(logicalRaw) ? (logicalRaw as OdcsLogicalType) : undefined;
      const physTypeRaw = typeof prop["physicalType"] === "string" ? prop["physicalType"].trim() : undefined;
      const propCustom = readCustomProps(prop["customProperties"], pLabel);
      if (propCustom.length > 0) {
        propCustomByCol[colName] = propCustom;
        hasPropCustom = true;
      }

      const isH3Prop = findCustomProp(propCustom, "chdf.h3") === true;
      const chdfBrandRaw = findCustomProp(propCustom, "chdf.brand");
      const chdfBrand = typeof chdfBrandRaw === "string" && chdfBrandRaw.trim().length > 0 ? chdfBrandRaw : undefined;

      let spec: TypeSpecImpl | undefined;
      if (physTypeRaw) {
        spec = parseTypeSpec(physTypeRaw);
        if (!spec && strict) {
          fail("E-CAPABILITY", `${pLabel}.physicalType ${JSON.stringify(physTypeRaw)} is not a recognized ClickHouse type.`);
        }
        if (!spec) {
          warnings.push(`${pLabel}: physicalType ${JSON.stringify(physTypeRaw)} mapped via logicalType fallback.`);
        }
      }
      if (!spec && Array.isArray(prop["enum"]) && prop["enum"].length > 0) {
        const enumLabels: string[] = [];
        let allStrings = true;
        for (const entry of prop["enum"]) {
          if (typeof entry === "string") {
            enumLabels.push(entry);
          } else if (isPlainRecord(entry) && typeof entry["value"] === "string") {
            enumLabels.push(entry["value"]);
          } else {
            allStrings = false;
            break;
          }
        }
        if (allStrings && enumLabels.length > 0) {
          const uniqueLabels = [...new Set(enumLabels)];
          const bits: 8 | 16 = uniqueLabels.length <= 127 ? 8 : 16;
          spec = enumOf(uniqueLabels.map((l, idx) => [l, idx + 1] as const), bits);
        }
      }
      if (!spec) {
        spec = logicalToChTypeSpec(logical, required);
      } else if (!required && !spec.rt.nullable) {
        spec = wrapOptionalSpec(spec);
      }

      // Restore nominal H3Index / Brand metadata when tagged via customProperties.
      if (isH3Prop && spec.rt.kind === "int" && spec.rt.bits === 64 && !spec.rt.signed) {
        const lcWrap = /^LowCardinality\(/.test(spec.text);
        let h3Spec: TypeSpecImpl = t.H3Index;
        if (spec.rt.nullable) h3Spec = t.Nullable(h3Spec);
        if (lcWrap) h3Spec = t.LowCardinality(h3Spec);
        spec = h3Spec;
      } else if (chdfBrand !== undefined && spec.rt.kind === "string") {
        const lcWrap = /^LowCardinality\(/.test(spec.text);
        let bSpec: TypeSpecImpl = t.Brand(chdfBrand);
        if (spec.rt.nullable) bSpec = t.Nullable(bSpec);
        if (lcWrap) bSpec = t.LowCardinality(bSpec);
        spec = bSpec;
      }

      columnsRec[colName] = spec as unknown as TypeSpec<ValidType, boolean>;
      const isPk = prop["primaryKey"] === true || (Array.isArray(obj["primaryKey"]) && obj["primaryKey"].includes(colName));
      colInfos.push(
        F({
          name: colName,
          position: j + 1,
          typeText: spec.text,
          dtype: parseDtype(spec.text),
          keys: F({ sorting: isPk, primary: isPk, partition: false, sampling: false }),
          domain: F({}),
          ...(typeof prop["description"] === "string" ? { comment: prop["description"] } : {}),
        }),
      );

      if (prop["primaryKey"] === true) {
        const pos = typeof prop["primaryKeyPosition"] === "number" && Number.isInteger(prop["primaryKeyPosition"])
          ? prop["primaryKeyPosition"]
          : j + 1;
        pkWithPos.push({ name: colName, pos });
      }

      const propQuality = readQualityArray(prop["quality"], pLabel);
      let hasUniqueCheck = false;
      for (let qIdx = 0; qIdx < propQuality.length; qIdx++) {
        tableQuality.push(propQuality[qIdx]!);
        const chk = qualityRuleToCheck(propQuality[qIdx]!, colName, warnings, strict, `${pLabel}.quality[${qIdx}]`);
        if (chk) {
          if (chk.kind === "unique" && chk.column === colName && !chk.columns) hasUniqueCheck = true;
          tableChecks.push(chk);
        }
      }
      if (prop["unique"] === true && !hasUniqueCheck) {
        tableChecks.push(F({ kind: "unique" as const, name: `unique:${colName}`, column: colName, maxDuplicates: 0 }));
      }
    }

    const objPk = Array.isArray(obj["primaryKey"])
      ? obj["primaryKey"].map((k) => userName(k, `${objLabel}.primaryKey`))
      : [];
    const primaryKey = objPk.length > 0
      ? F(objPk)
      : F([...pkWithPos].sort((a, b) => a.pos - b.pos).map((p) => p.name));

    const extEngine = findCustomProp(objCustom, "clickhouse.engine");
    const extSortKey = findCustomProp(objCustom, "clickhouse.sortingKey");
    const extPartKey = findCustomProp(objCustom, "clickhouse.partitionKey");
    const extSampleKey = findCustomProp(objCustom, "clickhouse.samplingKey");
    const extRoles = findCustomProp(objCustom, "chdf.roles");

    const sortingKey = Array.isArray(extSortKey) && extSortKey.every((k) => typeof k === "string")
      ? F([...extSortKey])
      : primaryKey;
    const tableInfo: TableInfo = F({
      database,
      table,
      engine: typeof extEngine === "string" ? extEngine : physicalType === "view" ? "View" : "MergeTree",
      ...(objDesc !== undefined ? { comment: objDesc } : {}),
      sortingKey,
      primaryKey,
      ...(typeof extPartKey === "string" ? { partitionKey: extPartKey } : {}),
      ...(typeof extSampleKey === "string" ? { samplingKey: extSampleKey } : {}),
      columns: F(colInfos),
      constraints: F([]),
      roles: isPlainRecord(extRoles)
        ? (isPlainRecord(extRoles["inferred"]) || isPlainRecord(extRoles["annotated"])
            ? (F({ ...extRoles }) as unknown as TableInfo["roles"])
            : (F({ inferred: F({}), annotated: F({ ...extRoles }) }) as unknown as TableInfo["roles"]))
        : (F({ inferred: F({}) }) as unknown as TableInfo["roles"]),
      ...(physicalType === "view" ? { isView: true, viewKind: "view" as const } : {}),
    });

    allChecks.push(...tableChecks);
    tables.push(
      F({
        database,
        table,
        name: objName,
        physicalName,
        physicalType,
        ...(objDesc !== undefined ? { description: objDesc } : {}),
        columns: F(columnsRec),
        tableInfo,
        primaryKey,
        tags: objTags,
        checks: F(tableChecks),
        quality: F(tableQuality),
        customProperties: objCustom,
        ...(hasPropCustom ? { propertyCustomProperties: F(propCustomByCol) } : {}),
      }),
    );
  }

  return F({
    apiVersion,
    id,
    version,
    ...(status !== undefined ? { status } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(domain !== undefined ? { domain } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(context !== undefined ? { context } : {}),
    tags,
    slaProperties,
    ...(team !== undefined ? { team } : {}),
    servers,
    customProperties,
    tables: F(tables),
    checks: F(allChecks),
    warnings: F(warnings),
  });
}

// ---- Vectorized Data Check Compiler (L8, L10) --------------------------------------------------

function validateCheck(check: unknown, label: string): DataCheck {
  if (!isPlainRecord(check) || typeof check["kind"] !== "string" || !CHECK_KINDS.has(check["kind"])) {
    fail("E-TYPE", `${label} must be a valid DataCheck object with kind in [${[...CHECK_KINDS].join(", ")}].`);
  }
  const kind = check["kind"] as DataCheck["kind"];
  if (kind === "nullRate") {
    userName(check["column"], `${label}.column`);
    const maxRate = check["maxRate"];
    if (typeof maxRate !== "number" || !Number.isFinite(maxRate) || maxRate < 0 || maxRate > 1) {
      fail("E-TYPE", `${label}.maxRate must be a number in [0, 1].`);
    }
  } else if (kind === "unique") {
    const hasCol = typeof check["column"] === "string";
    const hasCols = Array.isArray(check["columns"]) && check["columns"].length > 0;
    if (!hasCol && !hasCols) fail("E-TYPE", `${label} requires column or non-empty columns.`);
    if (hasCol) userName(check["column"], `${label}.column`);
    if (hasCols) {
      for (const c of check["columns"] as unknown[]) userName(c, `${label}.columns[]`);
    }
  } else if (kind === "range") {
    userName(check["column"], `${label}.column`);
    if (check["min"] === undefined && check["max"] === undefined) {
      fail("E-TYPE", `${label} requires min and/or max.`);
    }
  } else if (kind === "regex") {
    userName(check["column"], `${label}.column`);
    if (typeof check["pattern"] !== "string" || check["pattern"].length === 0 || illFormed(check["pattern"]) || check["pattern"].includes("\0")) {
      fail("E-TYPE", `${label}.pattern must be a non-empty valid UTF-8 regex string.`);
    }
  } else if (kind === "quantileTDigest") {
    userName(check["column"], `${label}.column`);
    const q = check["quantile"];
    if (typeof q !== "number" || !Number.isFinite(q) || q < 0 || q > 1) {
      fail("E-TYPE", `${label}.quantile must be a finite number in [0, 1].`);
    }
  } else if (kind === "welchTTest" || kind === "mannWhitneyUTest") {
    userName(check["column"], `${label}.column`);
    if (!isPlainRecord(check["baseline"]) || !isPlainRecord(check["current"])) {
      fail("E-TYPE", `${label} requires structured WhereExpr objects for baseline and current.`);
    }
    const alpha = check["alpha"];
    if (alpha !== undefined && (typeof alpha !== "number" || !Number.isFinite(alpha) || alpha <= 0 || alpha >= 1)) {
      fail("E-TYPE", `${label}.alpha must be a finite number strictly between 0 and 1.`);
    }
  }
  return check as unknown as DataCheck;
}

class ParamBinder {
  readonly params: BoundParam[] = [];
  add(value: unknown, forcedType?: string): string {
    const idx = this.params.length;
    const name = `_chdf_dc_${idx}`;
    let type: string;
    let wireVal: BoundParam["value"];
    if (Array.isArray(value)) {
      const allStr = value.every((v) => typeof v === "string");
      const allBool = value.every((v) => typeof v === "boolean");
      const allInt = value.every((v) => typeof v === "bigint" || (typeof v === "number" && Number.isSafeInteger(v)));
      type = forcedType ?? (allBool ? "Array(Bool)" : allInt ? "Array(Int64)" : allStr ? "Array(String)" : "Array(Float64)");
      wireVal = F(value.map((v) => (typeof v === "boolean" ? (v ? "true" : "false") : String(v))));
    } else if (typeof value === "boolean") {
      type = forcedType ?? "Bool";
      wireVal = value ? "true" : "false";
    } else if (typeof value === "bigint") {
      type = forcedType ?? "Int64";
      wireVal = String(value);
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) fail("E-TYPE", `Parameter value must be finite, got ${String(value)}.`);
      type = forcedType ?? (Number.isSafeInteger(value) ? "Int64" : "Float64");
      wireVal = String(value);
    } else if (typeof value === "string") {
      if (illFormed(value)) fail("E-TYPE", "Parameter string must be valid UTF-8.");
      type = forcedType ?? "String";
      wireVal = value;
    } else {
      return fail("E-TYPE", `Unsupported parameter value type: ${typeof value}.`);
    }
    this.params.push(F({ name, type, value: wireVal }) as BoundParam);
    return `{${name}:${type}}`;
  }
}

function compileWhereExpr(expr: WhereExpr, binder: ParamBinder): string {
  if (!isPlainRecord(expr)) fail("E-IR", "WhereExpr must be a plain object.");
  if ("and" in expr) {
    if (!Array.isArray(expr.and) || expr.and.length === 0) return "1";
    return `(${expr.and.map((sub) => compileWhereExpr(sub, binder)).join(" AND ")})`;
  }
  if ("or" in expr) {
    if (!Array.isArray(expr.or) || expr.or.length === 0) return "0";
    return `(${expr.or.map((sub) => compileWhereExpr(sub, binder)).join(" OR ")})`;
  }
  if ("not" in expr) {
    return `(NOT coalesce(${compileWhereExpr(expr.not, binder)}, 0))`;
  }
  const clause = expr as WhereClause;
  const col = quote(userName(clause.col, "where.col"));
  switch (clause.op) {
    case "isNull":
      return `isNull(${col})`;
    case "notNull":
      return `isNotNull(${col})`;
    case "eq":
      return clause.value === null ? `isNull(${col})` : `(${col} = ${binder.add(clause.value)})`;
    case "ne":
      return clause.value === null ? `isNotNull(${col})` : `coalesce(${col} != ${binder.add(clause.value)}, 0)`;
    case "lt":
      return `coalesce(${col} < ${binder.add(clause.value)}, 0)`;
    case "lte":
      return `coalesce(${col} <= ${binder.add(clause.value)}, 0)`;
    case "gt":
      return `coalesce(${col} > ${binder.add(clause.value)}, 0)`;
    case "gte":
      return `coalesce(${col} >= ${binder.add(clause.value)}, 0)`;
    case "between":
      return `coalesce((${col} >= ${binder.add(clause.low)}) AND (${col} <= ${binder.add(clause.high)}), 0)`;
    case "in":
      if (!Array.isArray(clause.values)) fail("E-TYPE", "where op 'in' requires a values array.");
      if (clause.values.length === 0) return "0";
      return `coalesce(${col} IN ${binder.add(clause.values)}, 0)`;
    case "notIn":
      if (!Array.isArray(clause.values)) fail("E-TYPE", "where op 'notIn' requires a values array.");
      if (clause.values.length === 0) return "1";
      return `coalesce(${col} NOT IN ${binder.add(clause.values)}, 0)`;
    case "contains":
      return `coalesce(positionUTF8(toString(${col}), ${binder.add(clause.value, "String")}) > 0, 0)`;
    case "icontains":
      return `coalesce(positionCaseInsensitiveUTF8(toString(${col}), ${binder.add(clause.value, "String")}) > 0, 0)`;
    case "startsWith":
      return `coalesce(startsWith(toString(${col}), ${binder.add(clause.value, "String")}), 0)`;
    case "endsWith":
      return `coalesce(endsWith(toString(${col}), ${binder.add(clause.value, "String")}), 0)`;
    case "matches":
      return `coalesce(isNotNull(${col}) AND match(ifNull(toString(${col}), ''), ${binder.add(clause.value, "String")}), 0)`;
    case "like":
      return `coalesce(like(toString(${col}), ${binder.add(clause.value, "String")}), 0)`;
    case "ilike":
      return `coalesce(ilike(toString(${col}), ${binder.add(clause.value, "String")}), 0)`;
    default:
      return fail("E-IR", `Unsupported where operator ${JSON.stringify((clause as { op?: unknown }).op)}.`);
  }
}

function resolveTargetFromSql(target: DataCheckTarget, binder: ParamBinder): string {
  if (isFrame(target)) {
    const compiled = (target as Fr).sql();
    if (compiled.unbound.length > 0) {
      fail("E-PARAM", `runDataChecks() frame has unbound parameter(s): ${compiled.unbound.map((p) => p.name).join(", ")}.`);
    }
    const querySql = inlineSqlParams(compiled.sql, compiled.params);
    void binder;
    return `(${querySql}) AS \`_chdf_chk\``;
  }
  if (typeof target === "string") {
    const trimmed = target.trim();
    const dot = trimmed.indexOf(".");
    if (dot < 0) return quote(ident(trimmed));
    if (dot === 0 || dot === trimmed.length - 1 || trimmed.indexOf(".", dot + 1) >= 0) {
      fail("E-NAME", `runDataChecks() target ${JSON.stringify(target)} must be "table" or "database.table".`);
    }
    return `${quote(ident(trimmed.slice(0, dot)))}.${quote(ident(trimmed.slice(dot + 1)))}`;
  }
  if (isPlainRecord(target) && typeof target["database"] === "string" && typeof target["table"] === "string") {
    return `${quote(ident(target["database"]))}.${quote(ident(target["table"]))}`;
  }
  return fail("E-TYPE", "runDataChecks() target must be a Frame, DefinedTable, table string, or { database, table }.");
}

function formatQuantileLevel(q: number): string {
  const s = String(q);
  if (!QUANTILE_DIGITS_RE.test(s)) {
    const fixed = q.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
    if (!QUANTILE_DIGITS_RE.test(fixed)) {
      fail("E-TYPE", `Invalid quantile level ${String(q)}.`);
    }
    return fixed;
  }
  return s;
}

/**
 * Compile all Pandera-style column/table data quality checks (null-rate, uniqueness, range,
 * parameterized regex, `quantileTDigest`, `welchTTest`, `mannWhitneyUTest`) into ONE
 * L8-parameterized ClickHouse `SELECT` statement (L8, L10, ADR 0251).
 */
export function compileDataChecks(
  target: DataCheckTarget,
  checks: readonly DataCheck[],
  options: Pick<DataCheckOptions, "where"> = {},
): CompiledDataChecks {
  if (!Array.isArray(checks) || checks.length === 0) {
    fail("E-TYPE", "compileDataChecks() requires a non-empty array of DataCheck rules.");
  }
  const validated = checks.map((chk, idx) => validateCheck(chk, `checks[${idx}]`));
  const binder = new ParamBinder();
  const fromSql = resolveTargetFromSql(target, binder);
  const whereSql = options.where ? `\nWHERE ${compileWhereExpr(options.where, binder)}` : "";

  const exprs: string[] = ["toFloat64(count()) AS `_chdf_total`"];

  for (let i = 0; i < validated.length; i++) {
    const chk = validated[i]!;
    const p = `_chdf_c${i}`;

    if (chk.kind === "rowCount") {
      // Total count is already projected as `_chdf_total`.
      continue;
    }

    if (chk.kind === "nullRate") {
      const col = quote(userName(chk.column, `checks[${i}].column`));
      if (chk.where) {
        const pred = compileWhereExpr(chk.where, binder);
        exprs.push(`toFloat64(countIf(${pred})) AS \`${p}_den\``);
        exprs.push(`toFloat64(countIf((${pred}) AND isNull(${col}))) AS \`${p}_nulls\``);
      } else {
        exprs.push(`toFloat64(countIf(isNull(${col}))) AS \`${p}_nulls\``);
      }
      continue;
    }

    if (chk.kind === "unique") {
      const cols = chk.columns && chk.columns.length > 0 ? chk.columns : [chk.column!];
      if (cols.length === 1) {
        const qCol = quote(userName(cols[0]!, `checks[${i}].column`));
        // Per SQL standard, NULL values are not duplicates: count(col) & uniqExact(col) both skip NULLs.
        exprs.push(`toFloat64(count(${qCol})) AS \`${p}_nn\``);
        exprs.push(`toFloat64(uniqExact(${qCol})) AS \`${p}_uniq\``);
      } else {
        const qCols = cols.map((c) => quote(userName(c, `checks[${i}].columns[]`)));
        const allNotNull = qCols.map((q) => `isNotNull(${q})`).join(" AND ");
        exprs.push(`toFloat64(countIf(${allNotNull})) AS \`${p}_nn\``);
        exprs.push(`toFloat64(uniqExactIf(tuple(${qCols.join(", ")}), ${allNotNull})) AS \`${p}_uniq\``);
      }
      continue;
    }

    if (chk.kind === "range") {
      const col = quote(userName(chk.column, `checks[${i}].column`));
      const conds: string[] = [];
      if (chk.min !== undefined) {
        const op = chk.minInclusive === false ? "<=" : "<";
        conds.push(`(${col} ${op} ${binder.add(chk.min)})`);
      }
      if (chk.max !== undefined) {
        const op = chk.maxInclusive === false ? ">=" : ">";
        conds.push(`(${col} ${op} ${binder.add(chk.max)})`);
      }
      const outOfRange = conds.length === 1 ? conds[0]! : `(${conds.join(" OR ")})`;
      const badExpr = chk.allowNulls === false
        ? `(isNull(${col}) OR coalesce(${outOfRange}, 0))`
        : `(isNotNull(${col}) AND coalesce(${outOfRange}, 0))`;
      exprs.push(`toFloat64(countIf(${badExpr})) AS \`${p}_bad\``);
      exprs.push(`if(countIf(isNotNull(${col})) > 0, toString(minIf(${col}, isNotNull(${col}))), CAST(NULL AS Nullable(String))) AS \`${p}_min\``);
      exprs.push(`if(countIf(isNotNull(${col})) > 0, toString(maxIf(${col}, isNotNull(${col}))), CAST(NULL AS Nullable(String))) AS \`${p}_max\``);
      continue;
    }

    if (chk.kind === "regex") {
      const col = quote(userName(chk.column, `checks[${i}].column`));
      const patSlot = binder.add(chk.pattern, "String");
      const strCol = `ifNull(toString(${col}), '')`;
      const badExpr = chk.allowNulls === false
        ? `(isNull(${col}) OR NOT match(${strCol}, ${patSlot}))`
        : `(isNotNull(${col}) AND NOT match(${strCol}, ${patSlot}))`;
      exprs.push(`toFloat64(countIf(${badExpr})) AS \`${p}_bad\``);
      continue;
    }

    if (chk.kind === "quantileTDigest") {
      const col = quote(userName(chk.column, `checks[${i}].column`));
      const qLit = formatQuantileLevel(chk.quantile);
      // Avoid assumeNotNull vectorized UB: NULL maps to nan and isFinite(nan) is 0.
      const xv = `ifNull(toFloat64(${col}), nan)`;
      const ok = `isFinite(${xv})`;
      exprs.push(`toFloat64(countIf(${ok})) AS \`${p}_n\``);
      exprs.push(
        `if(countIf(${ok}) > 0, toFloat64(quantileTDigestIf(${qLit})(${xv}, ${ok})), CAST(NULL AS Nullable(Float64))) AS \`${p}_q\``,
      );
      continue;
    }

    if (chk.kind === "welchTTest" || chk.kind === "mannWhitneyUTest") {
      const col = quote(userName(chk.column, `checks[${i}].column`));
      // Avoid assumeNotNull vectorized UB: NULL maps to nan and isFinite(nan) is 0.
      const xv = `ifNull(toFloat64(${col}), nan)`;
      const ok = `isFinite(${xv})`;
      const b = `coalesce(${compileWhereExpr(chk.baseline, binder)}, 0)`;
      const c = `coalesce(${compileWhereExpr(chk.current, binder)}, 0)`;
      const n0Expr = `countIf(${ok} AND ${b} AND NOT ${c})`;
      const n1Expr = `countIf(${ok} AND ${c} AND NOT ${b})`;
      const ovExpr = `countIf(${ok} AND ${b} AND ${c})`;
      const gExpr = `toUInt8(${c})`;
      const keepExpr = `(${ok} AND (${b} != ${c}))`;

      exprs.push(`toFloat64(${n0Expr}) AS \`${p}_n0\``);
      exprs.push(`toFloat64(${n1Expr}) AS \`${p}_n1\``);
      exprs.push(`toFloat64(${ovExpr}) AS \`${p}_ov\``);
      exprs.push(`if(${n0Expr} > 0, avgIf(${xv}, ${ok} AND ${b} AND NOT ${c}), CAST(NULL AS Nullable(Float64))) AS \`${p}_m0\``);
      exprs.push(`if(${n1Expr} > 0, avgIf(${xv}, ${ok} AND ${c} AND NOT ${b}), CAST(NULL AS Nullable(Float64))) AS \`${p}_m1\``);

      if (chk.kind === "welchTTest") {
        // Guard with n0 >= 2 && n1 >= 2; normalize NaN (zero variance) to NULL identically on CH 26.8 and 26.12.
        const wt = `welchTTestIf(${xv}, ${gExpr}, ${keepExpr})`;
        exprs.push(`if(${n0Expr} >= 2 AND ${n1Expr} >= 2 AND isFinite(tupleElement(${wt}, 1)), tupleElement(${wt}, 1), CAST(NULL AS Nullable(Float64))) AS \`${p}_stat\``);
        exprs.push(`if(${n0Expr} >= 2 AND ${n1Expr} >= 2 AND isFinite(tupleElement(${wt}, 2)), tupleElement(${wt}, 2), CAST(NULL AS Nullable(Float64))) AS \`${p}_pval\``);
      } else {
        // ClickHouse mannWhitneyUTest / mannWhitneyUTestOrNullIf throw Code 36 when either slice is empty.
        // Using -IfState + finalizeAggregation(if(...)) keeps streaming aggregation and never throws on empty slices.
        const stateExpr = `finalizeAggregation(if(${n0Expr} >= 1 AND ${n1Expr} >= 1, mannWhitneyUTestIfState(${xv}, ${gExpr}, ${keepExpr}), arrayReduce('mannWhitneyUTestState', [toFloat64(0), toFloat64(1)], [toUInt8(0), toUInt8(1)])))`;
        exprs.push(`if(${n0Expr} >= 1 AND ${n1Expr} >= 1 AND isFinite(tupleElement(${stateExpr}, 1)), tupleElement(${stateExpr}, 1), CAST(NULL AS Nullable(Float64))) AS \`${p}_stat\``);
        exprs.push(`if(${n0Expr} >= 1 AND ${n1Expr} >= 1 AND isFinite(tupleElement(${stateExpr}, 2)), tupleElement(${stateExpr}, 2), CAST(NULL AS Nullable(Float64))) AS \`${p}_pval\``);
      }
    }
  }

  const sql = `SELECT\n  ${exprs.join(",\n  ")}\nFROM ${fromSql}${whereSql}`;
  return F({
    sql,
    params: F(binder.params),
    checks: F(validated),
  });
}

// ---- Query Execution & Report Evaluation -------------------------------------------------------

function isTransportLike(value: unknown): value is Transport {
  return value !== null && typeof value === "object" && typeof (value as Transport).execute === "function";
}

async function readAllBytes(batches: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of batches) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const chunk of chunks) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return out;
}

function inlineParams(sql: string, params: readonly BoundParam[]): string {
  return inlineSqlParams(sql, params);
}

async function executeSingleSelect(
  conn: unknown,
  compiled: CompiledDataChecks,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, unknown>>> {
  if (conn === null || typeof conn !== "object") {
    fail("E-CAPABILITY", "runDataChecks() requires a live Connection, LocalConnection, Transport, or queryable session (pass options.connection if target is a table name).");
  }
  const transport = isTransportLike(conn) ? conn : (connectionTransport(conn) ?? frameTransport(conn));
  if (transport) {
    const wireSql = `${compiled.sql}\nFORMAT RowBinaryWithNamesAndTypes`;
    const resp = await transport.execute({
      queryId: randomQueryId("chdf-checks"),
      small: true,
      ...(signal ? { signal } : {}),
      query: {
        sql: compiled.sql,
        wireSql,
        params: compiled.params,
        unbound: [],
        schema: [],
        codec: "row_binary",
        settings: [],
        planHash: "dataChecks",
        compilerVersion: COMPILER_VERSION,
        irVersion: IR_VERSION,
        opaque: [],
        map: [],
        relative: [],
        checks: [],
        ledger: { laws: [], entries: [] },
        format: () => compiled.sql,
      } as never,
    });
    const decoded = decodeRowBinaryRaw(await readAllBytes(resp.batches));
    const row: Record<string, unknown> = Object.create(null);
    if (decoded.rows > 0) {
      for (const col of decoded.columns) {
        row[col.info.name] = col.validity && (col.validity[0]! & 1) === 0 ? null : col.readValue(0);
      }
    }
    return row;
  }
  const obj = conn as {
    queryAsync?(sql: string, opts?: { readonly format?: string; readonly signal?: AbortSignal }): Promise<unknown>;
    query?(sql: string, format?: string): unknown;
  };
  const finalSql = inlineParams(compiled.sql, compiled.params);
  const extractRow = async (res: unknown): Promise<Readonly<Record<string, unknown>>> => {
    let val: unknown = res;
    if (val !== null && typeof val === "object") {
      const maybe = val as { json?: unknown; text?: unknown };
      if (typeof maybe.json === "function") val = await (maybe.json as () => unknown)();
      else if (typeof maybe.text === "function") val = await (maybe.text as () => unknown)();
    }
    const parsed = typeof val === "string"
      ? (val.trim().length > 0 ? (JSON.parse(val) as { data?: Record<string, unknown>[] }) : {})
      : (val as { data?: Record<string, unknown>[] });
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.data)) return parsed.data[0] ?? {};
    if (Array.isArray(val)) return (val[0] as Record<string, unknown>) ?? {};
    return {};
  };
  if (typeof obj.queryAsync === "function") {
    const res = await obj.queryAsync(finalSql, signal ? { format: "JSON", signal } : { format: "JSON" });
    return extractRow(res);
  }
  if (typeof obj.query === "function") {
    const res = await obj.query(finalSql, "JSON");
    return extractRow(res);
  }
  return fail("E-CAPABILITY", "runDataChecks() requires a live Connection, LocalConnection, Transport, or queryable session.");
}

function finiteOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function numOrZero(value: unknown): number {
  const n = finiteOrNull(value);
  return n ?? 0;
}

function resolveConnTargetFrame(conn: unknown, target: DataCheckTarget): Fr | undefined {
  if (conn === null || typeof conn !== "object") return undefined;
  const dbMap = (conn as { readonly db?: Record<string, Record<string, unknown>> }).db;
  if (!dbMap || typeof dbMap !== "object") return undefined;
  if (typeof target === "string") {
    const trimmed = target.trim();
    const dot = trimmed.indexOf(".");
    if (dot >= 0) {
      const db = trimmed.slice(0, dot);
      const tbl = trimmed.slice(dot + 1);
      const candidate = Object.hasOwn(dbMap, db) && dbMap[db] && Object.hasOwn(dbMap[db]!, tbl) ? dbMap[db]![tbl] : undefined;
      return isFrame(candidate) ? (candidate as Fr) : undefined;
    }
    const matches: Fr[] = [];
    for (const dbObj of Object.values(dbMap)) {
      if (dbObj && typeof dbObj === "object" && Object.hasOwn(dbObj, trimmed) && isFrame(dbObj[trimmed])) {
        matches.push(dbObj[trimmed] as Fr);
      }
    }
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (isPlainRecord(target) && typeof target["database"] === "string" && typeof target["table"] === "string") {
    const db = target["database"];
    const tbl = target["table"];
    const candidate = Object.hasOwn(dbMap, db) && dbMap[db] && Object.hasOwn(dbMap[db]!, tbl) ? dbMap[db]![tbl] : undefined;
    return isFrame(candidate) ? (candidate as Fr) : undefined;
  }
  return undefined;
}

/**
 * Execute all Pandera-style vectorized data quality checks against ClickHouse in a **single `SELECT`**
 * (L8-parameterized, live-verified on ClickHouse 26.8 and 26.12; ADR 0251).
 */
export async function runDataChecks(
  target: DataCheckTarget,
  checks: readonly DataCheck[],
  options: DataCheckOptions = {},
): Promise<DataCheckReport> {
  if (!isPlainRecord(options as unknown)) fail("E-TYPE", "runDataChecks() options must be a plain object.");
  const conn = options.connection ?? (isFrame(target) ? target : undefined);
  let effectiveTarget: DataCheckTarget = target;
  if (isFrame(target)) {
    effectiveTarget = applyConnectionFramePlugins(options.connection ?? target, target as Fr) as unknown as DataCheckTarget;
  } else if (options.connection && hasStrictTenantRls(options.connection)) {
    const resolved = resolveConnTargetFrame(options.connection, target);
    if (!resolved) {
      fail("E-ROLE", `tenantRlsPlugin: runDataChecks() cannot verify unknown target ${JSON.stringify(target)} under mandatory tenant isolation.`, {
        suggestion: "Pass a catalog table handle from conn.db.<database>.<table> or add the table to exemptTables.",
      });
    }
    effectiveTarget = applyConnectionFramePlugins(options.connection, resolved) as unknown as DataCheckTarget;
  }
  const compiled = compileDataChecks(effectiveTarget, checks, { where: options.where });
  const row = await executeSingleSelect(conn, compiled, options.signal);
  const totalCount = numOrZero(row["_chdf_total"]);

  const results: CheckResult[] = [];
  for (let i = 0; i < compiled.checks.length; i++) {
    const chk = compiled.checks[i]!;
    const p = `_chdf_c${i}`;

    if (chk.kind === "rowCount") {
      const name = chk.name ?? "rowCount";
      const tooLow = chk.min !== undefined && totalCount < chk.min;
      const tooHigh = chk.max !== undefined && totalCount > chk.max;
      const passed = !tooLow && !tooHigh;
      results.push(
        F({
          name,
          kind: chk.kind,
          passed,
          status: passed ? "pass" : "fail",
          observed: totalCount,
          message: passed
            ? `Row count ${totalCount} satisfies bounds.`
            : `Row count ${totalCount} violates bounds [${chk.min ?? "-inf"}, ${chk.max ?? "+inf"}].`,
          details: F({ totalCount, ...(chk.min !== undefined ? { min: chk.min } : {}), ...(chk.max !== undefined ? { max: chk.max } : {}) }),
        }),
      );
      continue;
    }

    if (chk.kind === "nullRate") {
      const name = chk.name ?? `nullRate:${chk.column}`;
      const den = chk.where ? numOrZero(row[`${p}_den`]) : totalCount;
      const nulls = numOrZero(row[`${p}_nulls`]);
      const rate = den === 0 ? 0 : nulls / den;
      const passed = rate <= chk.maxRate;
      results.push(
        F({
          name,
          kind: chk.kind,
          column: chk.column,
          passed,
          status: passed ? "pass" : "fail",
          observed: rate,
          message: passed
            ? `${chk.column} null rate ${(rate * 100).toFixed(2)}% <= ${(chk.maxRate * 100).toFixed(2)}%.`
            : `${chk.column} null rate ${(rate * 100).toFixed(2)}% exceeds maxRate ${(chk.maxRate * 100).toFixed(2)}%.`,
          details: F({ nullCount: nulls, totalCount: den, maxRate: chk.maxRate }),
        }),
      );
      continue;
    }

    if (chk.kind === "unique") {
      const cols = chk.columns && chk.columns.length > 0 ? chk.columns : [chk.column!];
      const name = chk.name ?? `unique:${cols.join(",")}`;
      const nonNullCount = row[`${p}_nn`] !== undefined ? numOrZero(row[`${p}_nn`]) : totalCount;
      const distinctCount = numOrZero(row[`${p}_uniq`]);
      const duplicateCount = Math.max(0, nonNullCount - distinctCount);
      const duplicateRate = nonNullCount === 0 ? 0 : duplicateCount / nonNullCount;
      const passed = chk.maxDuplicateRate !== undefined
        ? duplicateRate <= chk.maxDuplicateRate
        : duplicateCount <= (chk.maxDuplicates ?? 0);
      results.push(
        F({
          name,
          kind: chk.kind,
          ...(cols.length === 1 ? { column: cols[0]! } : { columns: F([...cols]) }),
          passed,
          status: passed ? "pass" : "fail",
          observed: chk.maxDuplicateRate !== undefined ? duplicateRate : duplicateCount,
          message: passed
            ? `${cols.join(", ")} has ${duplicateCount} duplicate row(s).`
            : `${cols.join(", ")} has ${duplicateCount} duplicate row(s) (${(duplicateRate * 100).toFixed(2)}%).`,
          details: F({ totalCount, nonNullCount, distinctCount, duplicateCount, duplicateRate }),
        }),
      );
      continue;
    }

    if (chk.kind === "range") {
      const name = chk.name ?? `range:${chk.column}`;
      const badCount = numOrZero(row[`${p}_bad`]);
      const rawMin = row[`${p}_min`];
      const rawMax = row[`${p}_max`];
      const minVal = rawMin === null || rawMin === undefined ? null : (typeof chk.min === "number" || typeof chk.max === "number" ? finiteOrNull(rawMin) : String(rawMin));
      const maxVal = rawMax === null || rawMax === undefined ? null : (typeof chk.min === "number" || typeof chk.max === "number" ? finiteOrNull(rawMax) : String(rawMax));
      const violationRate = totalCount === 0 ? 0 : badCount / totalCount;
      const passed = chk.maxViolationRate !== undefined ? violationRate <= chk.maxViolationRate : badCount === 0;
      results.push(
        F({
          name,
          kind: chk.kind,
          column: chk.column,
          passed,
          status: passed ? "pass" : "fail",
          observed: violationRate,
          message: passed
            ? `${chk.column} range check passed (${badCount} violations).`
            : `${chk.column} has ${badCount} out-of-range row(s) (${(violationRate * 100).toFixed(2)}%).`,
          details: F({ violationCount: badCount, violationRate, totalCount, min: minVal, max: maxVal }),
        }),
      );
      continue;
    }

    if (chk.kind === "regex") {
      const name = chk.name ?? `regex:${chk.column}`;
      const badCount = numOrZero(row[`${p}_bad`]);
      const violationRate = totalCount === 0 ? 0 : badCount / totalCount;
      const passed = chk.maxViolationRate !== undefined ? violationRate <= chk.maxViolationRate : badCount === 0;
      results.push(
        F({
          name,
          kind: chk.kind,
          column: chk.column,
          passed,
          status: passed ? "pass" : "fail",
          observed: violationRate,
          message: passed
            ? `${chk.column} regex check passed (${badCount} violations).`
            : `${chk.column} has ${badCount} row(s) failing pattern ${JSON.stringify(chk.pattern)}.`,
          details: F({ violationCount: badCount, violationRate, totalCount, pattern: chk.pattern }),
        }),
      );
      continue;
    }

    if (chk.kind === "quantileTDigest") {
      const name = chk.name ?? `quantileTDigest:${chk.column}@${chk.quantile}`;
      const sampleCount = numOrZero(row[`${p}_n`]);
      const value = finiteOrNull(row[`${p}_q`]);
      if (sampleCount === 0 || value === null) {
        const failOnEmpty = chk.onEmpty === "fail";
        results.push(
          F({
            name,
            kind: chk.kind,
            column: chk.column,
            passed: !failOnEmpty,
            status: failOnEmpty ? "fail" : "skip",
            observed: null,
            message: failOnEmpty
              ? `${chk.column} has no finite non-null values for quantileTDigest(${chk.quantile}).`
              : `${chk.column} skipped: no finite non-null values for quantileTDigest(${chk.quantile}).`,
            details: F({ quantile: chk.quantile, sampleCount }),
          }),
        );
        continue;
      }
      const tooLow = chk.min !== undefined && value < chk.min;
      const tooHigh = chk.max !== undefined && value > chk.max;
      const passed = !tooLow && !tooHigh;
      results.push(
        F({
          name,
          kind: chk.kind,
          column: chk.column,
          passed,
          status: passed ? "pass" : "fail",
          observed: value,
          message: passed
            ? `${chk.column} p${chk.quantile * 100} = ${value} within bounds.`
            : `${chk.column} p${chk.quantile * 100} = ${value} outside [${chk.min ?? "-inf"}, ${chk.max ?? "+inf"}].`,
          details: F({ quantile: chk.quantile, sampleCount, ...(chk.min !== undefined ? { min: chk.min } : {}), ...(chk.max !== undefined ? { max: chk.max } : {}) }),
        }),
      );
      continue;
    }

    if (chk.kind === "welchTTest" || chk.kind === "mannWhitneyUTest") {
      const name = chk.name ?? `${chk.kind}:${chk.column}`;
      const alpha = chk.alpha ?? 0.05;
      const minN = chk.minSampleSize ?? (chk.kind === "welchTTest" ? 2 : 1);
      const n0 = numOrZero(row[`${p}_n0`]);
      const n1 = numOrZero(row[`${p}_n1`]);
      const overlapCount = numOrZero(row[`${p}_ov`]);
      const baselineMean = finiteOrNull(row[`${p}_m0`]);
      const currentMean = finiteOrNull(row[`${p}_m1`]);
      const statistic = finiteOrNull(row[`${p}_stat`]);
      const pValue = finiteOrNull(row[`${p}_pval`]);

      const details = F({
        alpha,
        baselineCount: n0,
        currentCount: n1,
        overlapCount,
        baselineMean,
        currentMean,
        statistic,
        pValue,
      });

      if (overlapCount > 0) {
        results.push(
          F({
            name,
            kind: chk.kind,
            column: chk.column,
            passed: false,
            status: "error",
            observed: pValue,
            message: `${chk.kind} baseline and current predicates overlap on ${overlapCount} row(s); supply disjoint predicates.`,
            details,
          }),
        );
        continue;
      }

      if (n0 < minN || n1 < minN || pValue === null) {
        const failOnInsuff = chk.onInsufficientData === "fail";
        const reason = n0 < minN || n1 < minN
          ? `insufficient sample size (baseline=${n0}, current=${n1}, min=${minN})`
          : `undefined test statistic (e.g., zero variance across baseline=${n0}, current=${n1})`;
        results.push(
          F({
            name,
            kind: chk.kind,
            column: chk.column,
            passed: !failOnInsuff,
            status: failOnInsuff ? "fail" : "skip",
            observed: null,
            message: `${chk.kind} on ${chk.column} ${failOnInsuff ? "failed" : "skipped"}: ${reason}.`,
            details,
          }),
        );
        continue;
      }

      const passed = pValue >= alpha;
      results.push(
        F({
          name,
          kind: chk.kind,
          column: chk.column,
          passed,
          status: passed ? "pass" : "fail",
          observed: pValue,
          message: passed
            ? `${chk.kind} on ${chk.column} found no significant drift (p=${pValue.toFixed(6)} >= alpha=${alpha}).`
            : `${chk.kind} on ${chk.column} detected significant drift (p=${pValue.toFixed(6)} < alpha=${alpha}).`,
          details,
        }),
      );
    }
  }

  const failures = F(results.filter((r) => !r.passed));
  const report: DataCheckReport = F({
    ok: failures.length === 0,
    rowCount: totalCount,
    sql: compiled.sql,
    params: compiled.params,
    results: F(results),
    failures,
  });

  if (options.throwOnFailure && !report.ok) {
    fail("E-LAW", `Data contract checks failed (${failures.length}/${results.length}): ${failures.map((f) => `${f.name}: ${f.message}`).join("; ")}`, {
      suggestion: "Inspect report.failures or adjust contract quality thresholds.",
    });
  }
  return report;
}
